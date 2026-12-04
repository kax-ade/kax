//! The fence: this crate driven against the **real Go relay binary**, not a mock.
//!
//! # Why a mock would have been worthless here
//!
//! Every interesting rule on this seam is a rule of the *server*: which close code a refusal
//! carries, whether an unknown envelope type is ignored or fatal, whether a machine's `room`
//! request is answered, whether room membership survives a restart. A mock relay is a second
//! reading of the same document by the same author, so it agrees with the client wherever the
//! author misread — which is precisely where the bugs are. `services/api` already set the
//! precedent in the other direction (`16abc61 test(relay): prove revocation with a typescript
//! client`); this is the same idea with the languages swapped.
//!
//! # Running it
//!
//! ```text
//! go build -o $TEMP/cadre-relay.exe ./cmd/cadre-relay      # from services/api
//! CADRE_GO_RELAY_BIN=$TEMP/cadre-relay.exe cargo test -p cadre-relay-client
//! ```
//!
//! Without `CADRE_GO_RELAY_BIN` every test here **skips loudly**. That is a deliberate hole and
//! it is why `tests/transcript.rs` exists: the bytes these tests exchanged with a real relay are
//! recorded to `tests/transcripts/go-relay-transcript.json` (set `CADRE_RELAY_RECORD=1`), and
//! that file is replayed by a test that always runs. So a machine with no Go toolchain still
//! checks the codec against real relay output — it just cannot check the *behaviour*.
//!
//! # The relay needs no Postgres and no Redis
//!
//! `CADRE_RELAY_FIXTURE` points it at a JSON authorization document
//! (`internal/relay/fixture_store.go`), and `CADRE_RELAY_EPOCH_URL` then defaults to the empty
//! `DATABASE_URL`, so it starts with `floor=NONE - revocation is not enforced`. For §4.3's
//! `revoked` event, see `TestRustClientStopsAfterLifecycleRevocation` in
//! `services/api/internal/relay/revocation_test.go`. Its Postgres fixture drives this binary's
//! ignored `lifecycle_revocation_is_terminal` test.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use base64::Engine as _;
use cadre_protocol::generated::{FrameScope, RelayFrame};
use cadre_relay_client::{
    decode_envelope, encode_envelope, event, possession_transcript, CloseCause, ConnectError,
    Envelope, PrincipalKind, Proof, RelayClient, RelayClientOptions, RelayEvent, RelayEvents,
    RevokedEvent, StaticToken, TokenSource,
};
use ed25519_dalek::{Signer as _, SigningKey};
use futures::{SinkExt as _, StreamExt as _};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncBufReadExt as _, BufReader};
use tokio_tungstenite::tungstenite::Message;

// ---------------------------------------------------------------------------------------------
// The fixture the relay is started against, and the identities in it.
// ---------------------------------------------------------------------------------------------

const ISSUER: &str = "cadre-relay-client-test";
const USER_AUDIENCE: &str = "cadre-relay";
const MACHINE_AUDIENCE: &str = "cadre-relay-uplink";
const MACHINE: &str = "m-1";
const SESSION: &str = "s-1";
/// A second session on the same machine, joined by nobody. The negative control for the
/// reconnect test: without it, "the frame arrived" could mean the relay broadcasts everything.
const OTHER_SESSION: &str = "s-2";
const OWNER: &str = "u-owner";
const STRANGER: &str = "u-stranger";

const FIXTURE: &str = r#"{
  "machines": [{ "id": "m-1", "ownerUserId": "u-owner" }],
  "sessions": [
    { "id": "s-1", "machineId": "m-1" },
    { "id": "s-2", "machineId": "m-1" }
  ],
  "users": [{ "id": "u-owner", "displayName": "Owner" }]
}"#;

/// The signing key. A fixed seed rather than a random one so a failure is reproducible and the
/// recorded transcript is stable; it signs nothing outside this test binary.
fn signing_key() -> SigningKey {
    let seed: [u8; 32] = Sha256::digest(b"cadre-relay-client live fence seed").into();
    SigningKey::from_bytes(&seed)
}

fn b64(raw: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
}

/// The JWKS document `cadre-relay` verifies against, with an RFC 7638 thumbprint for the `kid`.
///
/// Built by hand rather than by serializing a struct because the thumbprint is a hash of the
/// *canonical* form — the required members only, lexicographically ordered, no whitespace — and a
/// `serde_json` object would have to be trusted to reproduce that ordering. `internal/tokens`
/// makes the same choice and its comment says the field order is load-bearing.
fn jwks(key: &SigningKey) -> (String, String) {
    let x = b64(key.verifying_key().as_bytes());
    let canonical = format!(r#"{{"crv":"Ed25519","kty":"OKP","x":"{x}"}}"#);
    let kid = b64(&Sha256::digest(canonical.as_bytes()));
    let document = format!(
        r#"{{"keys":[{{"crv":"Ed25519","kty":"OKP","x":"{x}","alg":"EdDSA","kid":"{kid}","use":"sig"}}]}}"#
    );
    (kid, document)
}

/// The machine's **enrolment** key: the one a machine token is bound to through `cnf.jkt`, and the
/// one this crate must sign the relay's challenge with (issue #153).
///
/// Distinct from the token-signing key above and fixed for the same reason: a failure reproduces.
/// In production this is `public."Machine"."publicKey"` and the daemon's own secret; here the test
/// plays both the identity service that mints the binding and the daemon that proves it, which is
/// what makes a disagreement between the two languages' transcripts visible as a 4403.
fn machine_key() -> SigningKey {
    let seed: [u8; 32] = Sha256::digest(b"cadre-relay-client live fence machine key").into();
    SigningKey::from_bytes(&seed)
}

/// Standard, **padded** base64 - the alphabet `@cadre/crypto` writes and the relay's proof reads.
/// Distinct from [`b64`], which is the base64url a JWS uses; sending one where the other is
/// expected is a key that does not match its own thumbprint.
fn b64_std(raw: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(raw)
}

/// `cnf.jkt`: the RFC 7638 thumbprint of the machine's enrolment key.
fn machine_jkt() -> String {
    let x = b64(machine_key().verifying_key().as_bytes());
    b64(&Sha256::digest(
        format!(r#"{{"crv":"Ed25519","kty":"OKP","x":"{x}"}}"#).as_bytes(),
    ))
}

/// A [`TokenSource`] for a machine: a fixed token, plus the possession proof the relay demands
/// before it admits the uplink.
///
/// This is the daemon's half of #153 in miniature. `cadre-forwarder`'s real implementation signs
/// with the key it authenticated to `POST /auth/verify` with; this signs with the key the token
/// above was bound to, which is the same relationship.
#[derive(Clone, Debug)]
struct MachineCredential {
    token: String,
    machine_id: String,
}

#[async_trait::async_trait]
impl TokenSource for MachineCredential {
    async fn token(&self) -> Result<String, String> {
        Ok(self.token.clone())
    }

    async fn prove_possession(&self, nonce: &str) -> Result<Proof, String> {
        // The machine id comes from this struct, never from the relay: see the trait's docs.
        let transcript = possession_transcript(&self.machine_id, nonce);
        Ok(Proof {
            public_key: b64_std(machine_key().verifying_key().as_bytes()),
            signature: b64_std(&machine_key().sign(&transcript).to_bytes()),
        })
    }
}

/// One EdDSA access token, in the shape `internal/tokens` mints and `internal/auth` verifies.
///
/// **This is itself a cross-language check.** The Go relay's verifier is hand-rolled (see
/// `internal/auth`'s package doc on why), and every token it sees in its own test suite was
/// minted by its own signer. These are minted by a Rust one, so a disagreement about base64url
/// padding, the signing input, or the claim set shows up as a 4401 here.
fn token(key: &SigningKey, kid: &str, kind: &str, subject: &str) -> String {
    let audience = if kind == "machine" {
        MACHINE_AUDIENCE
    } else {
        USER_AUDIENCE
    };
    // A machine token carries the binding; a user token must not (#153).
    let confirmation = if kind == "machine" {
        format!(r#","cnf":{{"jkt":"{}"}}"#, machine_jkt())
    } else {
        String::new()
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("the clock is after 1970")
        .as_secs();
    let header = b64(format!(r#"{{"alg":"EdDSA","typ":"JWT","kid":"{kid}"}}"#).as_bytes());
    let claims = b64(
        format!(
            r#"{{"iss":"{ISSUER}","sub":"{subject}","aud":"{audience}","kind":"{kind}","iat":{now},"exp":{}{confirmation}}}"#,
            now + 3600
        )
        .as_bytes(),
    );
    let signing_input = format!("{header}.{claims}");
    let signature = key.sign(signing_input.as_bytes());
    format!("{signing_input}.{}", b64(&signature.to_bytes()))
}

// ---------------------------------------------------------------------------------------------
// The harness.
// ---------------------------------------------------------------------------------------------

/// The relay binary, or `None` when this machine has no Go build of it.
fn relay_binary() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("CADRE_GO_RELAY_BIN")?);
    path.is_file().then_some(path)
}

/// Bind the harness, or fail.
///
/// This used to print `SKIPPED` and `return`, which still reports `ok`. Measured on this
/// machine: with no binary the suite reported **17 passed in 0.00s**; with one, the same 17
/// take **10.42s**, because one of them waits out the relay's real 10-second auth deadline. A
/// reader of the first result has no way to tell it proved nothing — and this repository has
/// already been bitten by that shape four separate times in one night (the SDK's live tests, a
/// Perforce fixture whose body throws behind a gate nothing sets, five Windows link tests that
/// `catch { return; }`, and three vacuous concurrency tests).
///
/// So not running is now a failure to run, not a pass. `CADRE_LIVE_RELAY=skip` is the explicit
/// opt-out for a sweep on a machine with no Go toolchain; it has to be *asked for*, which is
/// the point — the quiet path is the one that fails.
macro_rules! relay_or_skip {
    ($name:literal) => {
        match relay_binary() {
            Some(path) => path,
            None if std::env::var("CADRE_LIVE_RELAY").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED {} by CADRE_LIVE_RELAY=skip. Nothing was checked against \
                           the Go relay.",
                    $name
                );
                return;
            }
            None => panic!(
                "{} needs the Go relay and CADRE_GO_RELAY_BIN is unset, so nothing would be \
                 checked against it. Build it with `go build -o $TEMP/cadre-relay.exe \
                 ./cmd/cadre-relay` from services/api and point the variable at it, or set \
                 CADRE_LIVE_RELAY=skip to opt out deliberately.",
                $name
            ),
        }
    };
}

struct Harness {
    _workdir: tempdir::TempDir,
    fixture: PathBuf,
    jwks: PathBuf,
    binary: PathBuf,
    port: u16,
    child: Option<tokio::process::Child>,
    key: SigningKey,
    kid: String,
}

/// A minimal scoped temp directory. `tempfile` is not a dependency of this workspace and adding
/// one for four files would be the largest thing in the dev-dependency list.
mod tempdir {
    use std::path::{Path, PathBuf};

    #[derive(Debug)]
    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn new(tag: &str) -> std::io::Result<Self> {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or_default();
            let path = std::env::temp_dir().join(format!("cadre-relay-client-{tag}-{unique}"));
            std::fs::create_dir_all(&path)?;
            Ok(Self(path))
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            // Best effort: a leftover directory in TEMP is not worth failing a test over, and on
            // Windows a just-killed child can still hold a handle for a moment.
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

impl Harness {
    async fn start(binary: PathBuf, tag: &str) -> Self {
        let workdir = tempdir::TempDir::new(tag).expect("a temp directory");
        let key = signing_key();
        let (kid, document) = jwks(&key);
        let fixture = workdir.path().join("fixture.json");
        let jwks_path = workdir.path().join("jwks.json");
        std::fs::write(&fixture, FIXTURE).expect("write the fixture");
        std::fs::write(&jwks_path, document).expect("write the jwks");

        // **Port 0 on the first boot: the relay binds and reports its own port.** This used to
        // claim a port by binding and releasing it, and between that release and the relay's bind
        // any socket could take it - this file runs eighteen relays concurrently, every client
        // they serve dials out from the same ephemeral range, and on Windows the relay then died
        // with "Only one usage of each socket address" (nightly run 40459843827, #1512). A restart
        // reuses the port read back here, which the reconnect test needs because the client's URL
        // must stay valid across a relay it did not choose the address of.
        let mut harness = Self {
            _workdir: workdir,
            fixture,
            jwks: jwks_path,
            binary,
            port: 0,
            child: None,
            key,
            kid,
        };
        harness.spawn().await;
        harness
    }

    /// One relay process on [`Self::port`] (any free port while that is still 0), with its stderr
    /// ready to read.
    fn launch(
        &self,
    ) -> (
        tokio::process::Child,
        tokio::io::Lines<BufReader<tokio::process::ChildStderr>>,
    ) {
        let mut child = cadre_process::tokio_command(&self.binary)
            .env("CADRE_RELAY_ADDR", format!("127.0.0.1:{}", self.port))
            .env("CADRE_API_ISSUER", ISSUER)
            .env("CADRE_API_JWKS_FILE", &self.jwks)
            .env("CADRE_RELAY_FIXTURE", &self.fixture)
            .env("RELAY_TOKEN_AUDIENCE", USER_AUDIENCE)
            .env("RELAY_UPLINK_AUDIENCE", MACHINE_AUDIENCE)
            // Not inherited: `DATABASE_URL` on this machine points at a live database, and
            // `LoadConfig` refuses a relay with both a fixture and a DSN. Cleared rather than
            // hoped about.
            .env_remove("DATABASE_URL")
            .env_remove("CADRE_RELAY_EPOCH_URL")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn cadre-relay");
        let stderr = child.stderr.take().expect("piped stderr");
        (child, BufReader::new(stderr).lines())
    }

    /// Start the relay and wait for the line that says it is listening.
    ///
    /// **Retried, briefly, when the bind fails with "address already in use".** A restart must take
    /// the *same* port (see [`Self::start`]), and between the kill and the rebind that port is
    /// unowned. It sits in the ephemeral range (49152-65535), so an outgoing socket - on a busy
    /// shared runner, anyone's, including this client's own reconnect dial self-connecting to a
    /// port with no listener - can hold it for a moment. Seen once on the self-hosted Mac mini
    /// (`a_denied_rejoin_is_reported_and_the_room_is_kept`, nightly run 36048843840, #754). A few
    /// seconds of retry outlasts that; a port that stays taken still fails, and says so. Both of
    /// Go's wordings of the error are recognised - see [`is_address_in_use`].
    async fn spawn(&mut self) {
        let mut attempt = 0;
        let (child, mut lines, announced) = loop {
            attempt += 1;
            let (child, mut lines) = self.launch();
            let mut in_use = false;
            let announced = tokio::time::timeout(Duration::from_secs(10), async {
                while let Ok(Some(line)) = lines.next_line().await {
                    if line.contains("listening on") {
                        return Some(line);
                    }
                    if is_address_in_use(&line) {
                        in_use = true;
                    }
                    eprintln!("cadre-relay: {line}");
                }
                None
            })
            .await
            .expect("the relay printed its startup line within 10s");
            match announced {
                Some(line) => break (child, lines, line),
                None if in_use && attempt < 10 => {
                    eprintln!(
                        "cadre-relay: port {} is briefly taken; retrying ({attempt}/10)",
                        self.port
                    );
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                None if in_use => panic!(
                    "port {} stayed in use across 10 attempts after the relay was killed; something else holds it",
                    self.port
                ),
                None => panic!("the relay printed a listening line"),
            }
        };
        let bound = announced_port(&announced)
            .unwrap_or_else(|| panic!("no port in the relay's startup line: {announced}"));
        if self.port == 0 {
            self.port = bound;
        }
        assert_eq!(
            bound, self.port,
            "the relay bound a different port: {announced}"
        );
        // Everything after the startup line goes to the test's own stderr, so a relay-side
        // warning is visible when a test fails instead of being swallowed with the pipe.
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("cadre-relay: {line}");
            }
        });
        self.child = Some(child);
    }

    fn url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }

    fn user_token(&self, id: &str) -> String {
        token(&self.key, &self.kid, "user", id)
    }

    fn machine_token(&self, id: &str) -> String {
        token(&self.key, &self.kid, "machine", id)
    }

    /// Replace the authorization document the *next* relay process will read.
    ///
    /// The relay loads it once at startup, so this only takes effect across a [`Self::restart`] —
    /// which is exactly the shape needed to test what a client does when its access changes while
    /// it is disconnected.
    fn rewrite_fixture(&self, document: &str) {
        std::fs::write(&self.fixture, document).expect("rewrite the fixture");
    }

    /// Kill the relay and wait for the socket to actually be gone.
    async fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    /// Kill and start again on the same port. This is the relay restart the reconnect test is
    /// about — a fresh process with an empty hub, which is what makes stale membership
    /// unrecoverable without a re-join.
    async fn restart(&mut self) {
        self.kill().await;
        self.spawn().await;
    }

    /// Connect as a machine: the bound token, and a source that can answer the challenge (#153).
    async fn connect_machine(&self, id: &str) -> Result<(RelayClient, RelayEvents), ConnectError> {
        self.connect_with(MachineCredential {
            token: self.machine_token(id),
            machine_id: id.to_owned(),
        })
        .await
    }

    async fn connect(&self, token: String) -> Result<(RelayClient, RelayEvents), ConnectError> {
        self.connect_with(StaticToken(token)).await
    }

    async fn connect_with<T: TokenSource>(
        &self,
        tokens: T,
    ) -> Result<(RelayClient, RelayEvents), ConnectError> {
        let mut options = RelayClientOptions::new(self.url());
        // Fast enough that a test does not sit through the production schedule, and still a real
        // backoff rather than a spin.
        options.reconnect.base = Duration::from_millis(50);
        options.reconnect.max = Duration::from_millis(200);
        options.ack_timeout = Duration::from_secs(5);
        RelayClient::connect(options, tokens)
            .await
            .map(|(client, _principal, events)| (client, events))
    }
}

/// The port in the relay's `listening on 127.0.0.1:<port> path=...` startup line.
fn announced_port(line: &str) -> Option<u16> {
    let (_, rest) = line.split_once("listening on ")?;
    let address = rest.split_whitespace().next()?;
    address.rsplit_once(':')?.1.parse().ok()
}

/// Whether a relay's stderr line is Go's failure to bind a taken port, in either platform's words:
/// `bind: address already in use` on Unix, and on Windows the `WSAEADDRINUSE` text
/// `bind: Only one usage of each socket address (protocol/network address/port) is normally
/// permitted.` Matching the Unix wording alone left a Windows restart that lost the race with no
/// retry at all (#1512).
fn is_address_in_use(line: &str) -> bool {
    line.contains("address already in use")
        || line.contains("Only one usage of each socket address")
}

#[test]
fn the_startup_line_and_both_bind_failures_are_read() {
    assert_eq!(
        announced_port(
            "2026/10/27 15:41:19 listening on 127.0.0.1:58558 path=/relay/v1 health=/health (iss=\"x\")"
        ),
        Some(58558)
    );
    assert_eq!(announced_port("relay: starting"), None);
    assert!(is_address_in_use(
        r#"{"level":"ERROR","msg":"fatal","error":"listen tcp 127.0.0.1:58558: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted."}"#
    ));
    assert!(is_address_in_use(
        "listen tcp 127.0.0.1:58558: bind: address already in use"
    ));
    assert!(!is_address_in_use("listening on 127.0.0.1:58558"));
}

impl Drop for Harness {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            // `kill_on_drop` covers the tokio side; this is for the case where the runtime is
            // already gone by the time the harness drops.
            let _ = child.start_kill();
        }
    }
}

/// Wait for the first event `pick` accepts, failing the test if none arrives in time.
async fn wait_for<T>(
    events: &mut RelayEvents,
    what: &str,
    mut pick: impl FnMut(&RelayEvent) -> Option<T>,
) -> T {
    let deadline = Duration::from_secs(10);
    let found = tokio::time::timeout(deadline, async {
        while let Some(event) = events.recv().await {
            if let Some(found) = pick(&event) {
                return Some(found);
            }
            eprintln!("(waiting for {what}) {event:?}");
        }
        None
    })
    .await;
    match found {
        Ok(Some(found)) => found,
        Ok(None) => panic!("the event stream ended while waiting for {what}"),
        Err(_) => panic!("no {what} within {deadline:?}"),
    }
}

/// Run by the Go Postgres fixture, which commits the epoch bump after the session join.
#[tokio::test]
#[ignore = "driven by TestRustClientStopsAfterLifecycleRevocation"]
async fn lifecycle_revocation_is_terminal() {
    let url = std::env::var("CADRE_RELAY_TEST_URL").expect("the Go fixture's relay URL");
    let token = std::env::var("CADRE_RELAY_TEST_TOKEN").expect("the Go fixture's user token");
    let mut options = RelayClientOptions::new(url);
    options.reconnect.enabled = true;
    options.ack_timeout = Duration::from_secs(5);
    let (client, _, mut events) = tokio::time::timeout(
        Duration::from_secs(10),
        RelayClient::connect(options, StaticToken(token)),
    )
    .await
    .expect("authenticate within 10s")
    .expect("authenticate before the epoch bump");
    assert!(client
        .join_session(SESSION)
        .await
        .expect("session join ack"));
    println!("\ncadre revocation client ready");

    // A different transaction can briefly hold the Postgres commit watermark back.
    tokio::time::timeout(Duration::from_secs(30), async {
        let notice = loop {
            match events.recv().await {
                Some(RelayEvent::Event { .. }) => continue,
                Some(RelayEvent::Terminal { name, data }) if name == event::REVOKED => {
                    let notice: RevokedEvent =
                        serde_json::from_value(data.expect("revoked payload"))
                            .expect("the Go relay's revoked payload");
                    break notice;
                }
                other => panic!("expected a revocation before disconnect, got {other:?}"),
            }
        };
        assert_eq!(notice.kind, "authorization.revoked");
        assert_eq!(notice.principal_kind, "user");
        assert_eq!(notice.principal_id, OWNER);
        assert_eq!(notice.epoch, 1);
        assert_eq!(notice.reason, "share.revoked");
        let disconnect = events.recv().await;
        assert!(
            matches!(
                disconnect,
                Some(RelayEvent::Disconnected {
                    cause: CloseCause::Revoked,
                    retrying: false,
                    ..
                })
            ),
            "expected a terminal revocation without redial, got {disconnect:?}"
        );
        assert_eq!(
            events.recv().await,
            Some(RelayEvent::Closed(CloseCause::Revoked))
        );
        assert_eq!(
            events.recv().await,
            None,
            "the driver stopped after revocation"
        );
    })
    .await
    .expect("the outbox revocation reached the connected client within 30s");
}

fn machine_frame(session: Option<&str>, ciphertext: &str) -> RelayFrame {
    RelayFrame {
        ciphertext: ciphertext.to_owned(),
        machine_id: MACHINE.to_owned(),
        nonce: "bm9uY2U".to_owned(),
        scope: if session.is_some() {
            FrameScope::Session
        } else {
            FrameScope::Machine
        },
        sender_user_id: None,
        session_id: session.map(ToOwned::to_owned),
        target_user_id: None,
        r#type: RelayFrame::TYPE.to_owned(),
    }
}

// ---------------------------------------------------------------------------------------------
// The handshake (§3).
// ---------------------------------------------------------------------------------------------

/// A Rust-minted EdDSA token verifies, and `ready` carries the principal the relay authenticated.
#[tokio::test]
async fn the_handshake_returns_the_authenticated_principal() {
    let binary = relay_or_skip!("the_handshake_returns_the_authenticated_principal");
    let harness = Harness::start(binary, "handshake").await;

    let mut options = RelayClientOptions::new(harness.url());
    options.ack_timeout = Duration::from_secs(5);
    let (client, principal, _events) =
        RelayClient::connect(options, StaticToken(harness.user_token(OWNER)))
            .await
            .expect("the relay accepted the token");
    assert_eq!(principal.kind, PrincipalKind::User);
    assert_eq!(principal.id, OWNER);
    client.close().await;
}

/// §3: a token the relay cannot verify is close `4401`, and nothing else. Signed by a *different*
/// key, so the failure is the signature — which is the case a client can produce without help.
#[tokio::test]
async fn a_refused_token_is_reported_as_unauthorized() {
    let binary = relay_or_skip!("a_refused_token_is_reported_as_unauthorized");
    let harness = Harness::start(binary, "refused").await;

    let impostor = SigningKey::from_bytes(&[7u8; 32]);
    let refused = token(&impostor, &harness.kid, "user", OWNER);
    let outcome = harness.connect(refused).await;
    assert_eq!(
        outcome.err(),
        Some(ConnectError::Refused(CloseCause::Unauthorized))
    );
}

/// #153, end to end and against the real relay binary: a machine token is not enough on its own.
///
/// The credential here is *genuine* — minted by this harness, correctly signed, correctly
/// audienced, bound to the real machine key — and the connection is still refused, because the
/// proof is signed with a different key. That is the whole of what the issue closes: holding the
/// token no longer means being the machine.
///
/// It is reported as [`CloseCause::ProofFailed`] and not `Unauthorized`, which is what stops a
/// daemon with a wrong key file redialling forever: `ProofFailed` is terminal and no
/// `retry_unauthorized` escape applies to it.
#[tokio::test]
async fn a_machine_token_without_the_key_is_refused_for_the_proof() {
    let binary = relay_or_skip!("a_machine_token_without_the_key_is_refused_for_the_proof");
    let harness = Harness::start(binary, "noproof").await;

    /// A machine credential whose proof is signed by somebody else's key.
    #[derive(Debug)]
    struct Stolen(String);

    #[async_trait::async_trait]
    impl TokenSource for Stolen {
        async fn token(&self) -> Result<String, String> {
            Ok(self.0.clone())
        }
        async fn prove_possession(&self, nonce: &str) -> Result<Proof, String> {
            let thief = SigningKey::from_bytes(&[11u8; 32]);
            Ok(Proof {
                public_key: b64_std(thief.verifying_key().as_bytes()),
                signature: b64_std(
                    &thief
                        .sign(&possession_transcript(MACHINE, nonce))
                        .to_bytes(),
                ),
            })
        }
    }

    let outcome = harness
        .connect_with(Stolen(harness.machine_token(MACHINE)))
        .await;
    assert_eq!(
        outcome.err(),
        Some(ConnectError::Refused(CloseCause::ProofFailed))
    );

    // And a source that cannot answer at all -- every relay client built before #153 -- is
    // reported as the misconfiguration it is rather than as a silent hang. `ProofUnavailable`, not
    // `TokenUnavailable`: the authenticator is not down, this process has no key, and the two want
    // opposite retry behaviour.
    let outcome = harness.connect(harness.machine_token(MACHINE)).await;
    assert!(
        matches!(
            outcome.err(),
            Some(ConnectError::Refused(CloseCause::ProofUnavailable(_)))
        ),
        "a token source with no machine key must say so"
    );
}

/// §3: the correlation id on `hello` is echoed on `ready`. Driven raw, because the client picks
/// its own id — and this is the property that lets a client pipeline a `hello` and know which
/// answer is its own.
#[tokio::test]
async fn a_correlated_hello_is_echoed_on_ready() {
    let binary = relay_or_skip!("a_correlated_hello_is_echoed_on_ready");
    let harness = Harness::start(binary, "correlated").await;

    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{}/relay/v1", harness.url()))
        .await
        .expect("upgrade");
    let hello = Envelope::correlated(
        event::HELLO,
        "h1",
        serde_json::json!({ "token": harness.user_token(OWNER) }),
    );
    socket
        .send(Message::Text(encode_envelope(&hello).into()))
        .await
        .expect("send hello");

    let Some(Ok(Message::Text(text))) = socket.next().await else {
        panic!("no reply")
    };
    let envelope = decode_envelope(&text).expect("ready decodes");
    assert_eq!(envelope.name, event::READY);
    assert_eq!(envelope.id.as_deref(), Some("h1"));
}

/// §3: a first message that is not a well-formed `hello` is close `4400`, not `4401`. The two are
/// different answers to different questions — "this is not the protocol" versus "this credential
/// is refused" — and a client that conflated them would retry the wrong one.
#[tokio::test]
async fn a_first_message_that_is_not_hello_closes_with_4400() {
    let binary = relay_or_skip!("a_first_message_that_is_not_hello_closes_with_4400");
    let harness = Harness::start(binary, "nohello").await;

    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{}/relay/v1", harness.url()))
        .await
        .expect("upgrade");
    socket
        .send(Message::Text(
            encode_envelope(&Envelope::new("room", serde_json::json!({}))).into(),
        ))
        .await
        .expect("send");

    let Some(Ok(Message::Close(Some(frame)))) = socket.next().await else {
        panic!("expected a coded close")
    };
    assert_eq!(u16::from(frame.code), 4400, "reason: {}", frame.reason);
}

/// §7: "there is no binary". The relay refuses one outright rather than dropping it, so an
/// implementer finds out immediately — and this client classifies that as terminal, because
/// redialling to send another binary frame is a loop.
#[tokio::test]
async fn a_binary_message_is_refused_with_4400() {
    let binary = relay_or_skip!("a_binary_message_is_refused_with_4400");
    let harness = Harness::start(binary, "binary").await;

    let (client, mut events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("connect");
    client
        .send_raw_binary(b"CDR1 would go here".to_vec())
        .expect("queued");

    let cause = wait_for(&mut events, "the close", |event| match event {
        RelayEvent::Closed(cause) => Some(cause.clone()),
        _ => None,
    })
    .await;
    assert!(
        matches!(&cause, CloseCause::Protocol(reason) if reason.contains("binary")),
        "{cause:?}"
    );
}

/// §3: no `hello` within ten seconds is close `4408`.
///
/// The slowest test here by an order of magnitude, and kept anyway: the deadline is not
/// configurable through the environment, so the only way to observe it is to wait it out. It is
/// also the one close code a client can meet without doing anything wrong — a slow token mint is
/// enough — so a client that mapped it to "unauthorized" would report a broken authenticator as
/// a permissions problem and stop retrying.
#[tokio::test]
async fn no_hello_within_the_deadline_closes_with_4408() {
    let binary = relay_or_skip!("no_hello_within_the_deadline_closes_with_4408");
    let harness = Harness::start(binary, "deadline").await;

    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{}/relay/v1", harness.url()))
        .await
        .expect("upgrade");
    let closed = tokio::time::timeout(Duration::from_secs(20), socket.next())
        .await
        .expect("the relay closed the connection within 20s");
    let Some(Ok(Message::Close(Some(frame)))) = closed else {
        panic!("expected a coded close, got {closed:?}")
    };
    assert_eq!(u16::from(frame.code), 4408, "reason: {}", frame.reason);
}

/// §6: a message past the 1 MiB ceiling is answered with `1009` by the WebSocket layer.
///
/// Sent raw on purpose. [`RelayClient::send_frame`] refuses an oversized *frame* before it
/// reaches the socket — that refusal is what keeps this path unreachable in practice — so
/// proving the ceiling means going around it, and proving the refusal means the test above it.
#[tokio::test]
async fn a_message_over_the_ceiling_is_answered_with_1009() {
    let binary = relay_or_skip!("a_message_over_the_ceiling_is_answered_with_1009");
    let harness = Harness::start(binary, "ceiling").await;

    let (client, mut events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("connect");
    // One byte over, so this is the ceiling and not merely "something very large".
    let padding = "x".repeat(cadre_relay_client::MAX_SOCKET_MESSAGE_BYTES);
    client
        .send_raw_text(format!(
            r#"{{"type":"from-the-future","data":"{padding}"}}"#
        ))
        .expect("queued");

    // ...and the connection comes *back*: a 1009 is the peer's verdict on one message, not on
    // this client, so it is retryable where a 4400 is not. Asserted here rather than only in the
    // unit table, because the two look identical from the outside — both are "the relay hung up"
    // — and only the code tells them apart.
    let (code, cause, retrying) = wait_for(&mut events, "the disconnect", |event| match event {
        RelayEvent::Disconnected {
            code,
            cause,
            retrying,
        } => Some((*code, cause.clone(), *retrying)),
        _ => None,
    })
    .await;
    assert_eq!(code, Some(1009));
    assert_eq!(cause, CloseCause::TooLarge);
    assert!(retrying);
    wait_for(&mut events, "the reconnect", |event| match event {
        RelayEvent::Reconnected { attempt, .. } => Some(*attempt),
        _ => None,
    })
    .await;
    client.close().await;
}

// ---------------------------------------------------------------------------------------------
// Envelopes and rooms (§2, §4.1, §5).
// ---------------------------------------------------------------------------------------------

/// §2: an unknown `type` and a malformed envelope are **ignored**, never fatal. Proved by the
/// connection still working afterwards — which is the only way to tell "ignored" from "the relay
/// quietly stopped listening".
#[tokio::test]
async fn unknown_and_malformed_messages_do_not_close_the_connection() {
    let binary = relay_or_skip!("unknown_and_malformed_messages_do_not_close_the_connection");
    let harness = Harness::start(binary, "ignored").await;

    let (client, _events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("connect");
    client
        .send_raw_text(r#"{"type":"from-the-future","data":{"anything":true}}"#)
        .expect("q");
    client.send_raw_text("not json at all").expect("q");
    client.send_raw_text(r#"["type","hello"]"#).expect("q");
    client
        .send_raw_text(r#"{"type":"room","id":null}"#)
        .expect("q");

    assert!(client
        .join_machine(MACHINE)
        .await
        .expect("the connection still works"));
    client.close().await;
}

/// §4.1 and §5: an owner is granted, a stranger is denied, and the denial is uniform — a machine
/// that does not exist reads exactly like one you may not see.
#[tokio::test]
async fn room_verdicts_are_the_lattices_and_denials_are_uniform() {
    let binary = relay_or_skip!("room_verdicts_are_the_lattices_and_denials_are_uniform");
    let harness = Harness::start(binary, "rooms").await;

    let (owner, _owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(owner.join_machine(MACHINE).await.expect("ack"));
    assert!(owner.join_session(SESSION).await.expect("ack"));
    assert!(
        owner.leave_session(SESSION).await.expect("ack"),
        "leaving always succeeds"
    );
    assert!(
        owner.leave_session("s-never-existed").await.expect("ack"),
        "leaving a room you are not in is a no-op, not a denial"
    );

    let (stranger, _stranger_events) = harness
        .connect(harness.user_token(STRANGER))
        .await
        .expect("stranger");
    assert!(
        !stranger.join_machine(MACHINE).await.expect("ack"),
        "not on the lattice"
    );
    assert!(
        !stranger.join_machine("m-never-existed").await.expect("ack"),
        "uniform deny"
    );
    assert!(!stranger.join_session(SESSION).await.expect("ack"));

    owner.close().await;
    stranger.close().await;
}

/// §5's one deliberate divergence from socket.io: a **machine** principal that sends `room` is
/// answered `{"ok":false}` rather than left waiting forever.
///
/// This is the case a client cannot discover by reading the socket.io implementation, because
/// there the ack callback simply never fires.
#[tokio::test]
async fn a_machine_principal_is_answered_false_for_a_room_request() {
    let binary = relay_or_skip!("a_machine_principal_is_answered_false_for_a_room_request");
    let harness = Harness::start(binary, "machineroom").await;

    let (machine, _events) = harness.connect_machine(MACHINE).await.expect("uplink");
    assert!(!machine
        .join_machine(MACHINE)
        .await
        .expect("the relay answered"));
    machine.close().await;
}

// ---------------------------------------------------------------------------------------------
// Forwarding (§4.1, §4.2) — including 3R's sender identity.
// ---------------------------------------------------------------------------------------------

/// A client's frame reaches the machine's uplink with `senderUserId` **relay-stamped** and
/// `targetUserId` stripped. Both fields are set by the client to lies here, which is the point:
/// neither is trusted from a client, and these two lines are what 3R's sender identity rests on.
#[tokio::test]
async fn a_client_frame_reaches_the_uplink_with_a_relay_stamped_sender() {
    let binary = relay_or_skip!("a_client_frame_reaches_the_uplink_with_a_relay_stamped_sender");
    let harness = Harness::start(binary, "forward").await;

    let (uplink, mut uplink_events) = harness.connect_machine(MACHINE).await.expect("uplink");
    let (owner, _owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(owner.join_machine(MACHINE).await.expect("ack"));

    let mut frame = machine_frame(None, "Y2lwaGVy");
    frame.sender_user_id = Some("u-somebody-else".to_owned());
    frame.target_user_id = Some("u-somebody-else".to_owned());
    owner.send_frame(&frame).expect("queued");

    let forwarded = wait_for(
        &mut uplink_events,
        "the forwarded frame",
        |event| match event {
            RelayEvent::Frame(frame) => Some(frame.clone()),
            _ => None,
        },
    )
    .await;
    assert_eq!(
        forwarded.sender_user_id.as_deref(),
        Some(OWNER),
        "the relay overwrites it"
    );
    assert_eq!(forwarded.target_user_id, None, "the relay strips it");
    assert_eq!(
        forwarded.ciphertext, "Y2lwaGVy",
        "the payload is carried, not read"
    );

    owner.close().await;
    uplink.close().await;
}

/// A frame for a room this connection does not hold is **dropped in silence**. Asserted by a
/// second frame that *is* authorized arriving afterwards: without an ordering witness, "dropped"
/// and "slow" are the same observation.
#[tokio::test]
async fn a_frame_for_an_unheld_room_is_dropped() {
    let binary = relay_or_skip!("a_frame_for_an_unheld_room_is_dropped");
    let harness = Harness::start(binary, "unheld").await;

    let (uplink, mut uplink_events) = harness.connect_machine(MACHINE).await.expect("uplink");
    let (owner, _owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");

    // No `machine.join` yet: this frame must go nowhere.
    owner
        .send_frame(&machine_frame(None, "ZHJvcHBlZA"))
        .expect("queued");
    assert!(owner.join_machine(MACHINE).await.expect("ack"));
    owner
        .send_frame(&machine_frame(None, "YWxsb3dlZA"))
        .expect("queued");

    let first = wait_for(
        &mut uplink_events,
        "a forwarded frame",
        |event| match event {
            RelayEvent::Frame(frame) => Some(frame.ciphertext.clone()),
            _ => None,
        },
    )
    .await;
    assert_eq!(
        first, "YWxsb3dlZA",
        "the unauthorized frame must not have been forwarded"
    );

    owner.close().await;
    uplink.close().await;
}

// ---------------------------------------------------------------------------------------------
// The one this crate exists to get right.
// ---------------------------------------------------------------------------------------------

/// **Room membership is re-established after a relay restart.**
///
/// The failure this guards against passes every unit test: a client reconnects, authenticates,
/// looks healthy, and receives nothing, because the room it thought it held died with the
/// previous process's hub. So the proof has to be delivery through a *new* relay process:
///
/// 1. the owner joins `session:s-1` on relay A;
/// 2. relay A is killed and relay B starts on the same port with an empty hub;
/// 3. the uplink — which reconnects too — sends a frame scoped to `s-1` and one scoped to `s-2`;
/// 4. the owner must receive the `s-1` frame and **not** the `s-2` one.
///
/// Step 4's negative half is what makes step 3's positive half mean something: it shows the
/// delivery followed membership rather than the relay broadcasting to everyone.
#[tokio::test]
async fn room_membership_survives_a_relay_restart() {
    let binary = relay_or_skip!("room_membership_survives_a_relay_restart");
    let mut harness = Harness::start(binary, "restart").await;

    let (owner, mut owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(
        owner.join_session(SESSION).await.expect("ack"),
        "joined on relay A"
    );

    let (uplink, mut uplink_events) = harness.connect_machine(MACHINE).await.expect("uplink");

    harness.restart().await;

    // Both connections come back on their own. The owner's `Reconnected` is the client saying it
    // replayed its membership; the assertion below is the *relay* agreeing.
    let (attempt, rejoined, denied) = wait_for(
        &mut owner_events,
        "the owner's reconnect",
        |event| match event {
            RelayEvent::Reconnected {
                attempt,
                rejoined,
                denied,
            } => Some((*attempt, rejoined.clone(), denied.clone())),
            _ => None,
        },
    )
    .await;
    assert!(attempt >= 1);
    assert_eq!(rejoined, vec![format!("session:{SESSION}")]);
    assert!(denied.is_empty(), "{denied:?}");

    wait_for(
        &mut uplink_events,
        "the uplink's reconnect",
        |event| match event {
            RelayEvent::Ready(principal) => Some(principal.id.clone()),
            _ => None,
        },
    )
    .await;

    // Order matters: the control goes out first, so if membership had *not* been re-established
    // the test would fail by receiving the wrong frame rather than by timing out on the right one.
    uplink
        .send_frame(&machine_frame(Some(OTHER_SESSION), "Y29udHJvbA"))
        .expect("queued");
    uplink
        .send_frame(&machine_frame(Some(SESSION), "YWZ0ZXItcmVzdGFydA"))
        .expect("queued");

    let delivered = wait_for(
        &mut owner_events,
        "a frame after the restart",
        |event| match event {
            RelayEvent::Frame(frame) => Some(frame.clone()),
            _ => None,
        },
    )
    .await;
    assert_eq!(
        delivered.ciphertext, "YWZ0ZXItcmVzdGFydA",
        "the s-2 frame reached a connection that never joined session:s-2"
    );
    assert_eq!(delivered.session_id.as_deref(), Some(SESSION));

    owner.close().await;
    uplink.close().await;
}

#[tokio::test]
async fn a_new_relay_outage_starts_at_the_first_redial() {
    struct RestartToken {
        token: String,
        ready: std::sync::Arc<tokio::sync::Semaphore>,
    }

    #[async_trait::async_trait]
    impl TokenSource for RestartToken {
        async fn token(&self) -> Result<String, String> {
            self.ready
                .acquire()
                .await
                .expect("token gate open")
                .forget();
            Ok(self.token.clone())
        }
    }

    let binary = relay_or_skip!("a_new_relay_outage_starts_at_the_first_redial");
    let mut harness = Harness::start(binary, "backoff-reset").await;
    // Allow one token per live relay, so process startup time cannot cause extra dial failures.
    let ready = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
    let (owner, mut events) = harness
        .connect_with(RestartToken {
            token: harness.user_token(OWNER),
            ready: std::sync::Arc::clone(&ready),
        })
        .await
        .expect("owner");
    assert!(owner.join_session(SESSION).await.expect("ack"));

    for _ in 0..2 {
        harness.restart().await;
        ready.add_permits(1);
        let attempt = wait_for(
            &mut events,
            "room replay after restart",
            |event| match event {
                RelayEvent::Reconnected {
                    attempt, rejoined, ..
                } if rejoined == &[format!("session:{SESSION}")] => Some(*attempt),
                _ => None,
            },
        )
        .await;
        assert_eq!(attempt, 1);
    }
    owner.close().await;
}

/// A **denied** re-join is reported and the room is **kept**, so a later reconnect recovers it.
///
/// This is the module's most contestable decision, so it is the one with a test. §4.1's denials
/// are uniform: "you may not see this machine" and "the relay could not read its database" are
/// the same `{"ok":false}`. A client that forgot the room on the first denial would turn a
/// transient outage into a session that silently stops delivering, with nothing anywhere saying
/// why. Here the room survives the denial and comes back when access does.
#[tokio::test]
async fn a_denied_rejoin_is_reported_and_the_room_is_kept() {
    let binary = relay_or_skip!("a_denied_rejoin_is_reported_and_the_room_is_kept");
    let mut harness = Harness::start(binary, "denied").await;

    let (owner, mut owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(owner.join_session(SESSION).await.expect("ack"));

    // The machine changes hands while the client is disconnected — the same shape as a share
    // being revoked, and (indistinguishably, by design) as the relay failing to read its store.
    harness.rewrite_fixture(
        r#"{ "machines": [{ "id": "m-1", "ownerUserId": "u-somebody-else" }],
             "sessions": [{ "id": "s-1", "machineId": "m-1" }] }"#,
    );
    harness.restart().await;

    let denied = wait_for(
        &mut owner_events,
        "the denied reconnect",
        |event| match event {
            RelayEvent::Reconnected {
                rejoined, denied, ..
            } => Some((rejoined.clone(), denied.clone())),
            _ => None,
        },
    )
    .await;
    assert_eq!(denied, (vec![], vec![format!("session:{SESSION}")]));

    harness.rewrite_fixture(FIXTURE);
    harness.restart().await;

    let recovered = wait_for(
        &mut owner_events,
        "the recovered reconnect",
        |event| match event {
            RelayEvent::Reconnected {
                rejoined, denied, ..
            } => Some((rejoined.clone(), denied.clone())),
            _ => None,
        },
    )
    .await;
    assert_eq!(
        recovered,
        (vec![format!("session:{SESSION}")], vec![]),
        "the room was kept through the denial, so access returning is enough to restore it"
    );

    owner.close().await;
}

/// A `session.leave` that overtakes its own `session.join` still wins.
///
/// The bug this pins was found by an independent review, not by a test, and it is invisible
/// through the ordinary API: `join_session` awaits its ack, so a caller cannot normally have both
/// requests in flight. Issue them concurrently and the join's ack lands *after* the leave has
/// already removed the session from the membership set — which used to put it back, so the next
/// reconnect re-joined a room the caller had left and the caller silently received its traffic
/// again.
#[tokio::test]
async fn a_leave_that_races_its_join_is_not_rejoined() {
    let binary = relay_or_skip!("a_leave_that_races_its_join_is_not_rejoined");
    let mut harness = Harness::start(binary, "race").await;

    let (owner, mut owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(
        owner.join_session(OTHER_SESSION).await.expect("ack"),
        "a room to survive"
    );

    // Queued in call order — `join!` polls its first future first, and both commands are sent
    // before either ack can be read.
    let (joined, left) = tokio::join!(owner.join_session(SESSION), owner.leave_session(SESSION));
    assert!(joined.expect("ack"), "the relay really did grant the join");
    assert!(left.expect("ack"));

    harness.restart().await;

    let rejoined = wait_for(&mut owner_events, "the reconnect", |event| match event {
        RelayEvent::Reconnected { rejoined, .. } => Some(rejoined.clone()),
        _ => None,
    })
    .await;
    assert_eq!(
        rejoined,
        vec![format!("session:{OTHER_SESSION}")],
        "the raced leave must win: s-1 was left"
    );

    owner.close().await;
}

/// A room the caller *left* is not resurrected by a reconnect.
///
/// The mirror image of the test above, and the reason the membership set is authoritative rather
/// than append-only: a client that re-joined everything it had ever joined would silently rejoin
/// sessions the user closed, and keep receiving their traffic.
#[tokio::test]
async fn a_left_room_is_not_rejoined_after_a_restart() {
    let binary = relay_or_skip!("a_left_room_is_not_rejoined_after_a_restart");
    let mut harness = Harness::start(binary, "left").await;

    let (owner, mut owner_events) = harness
        .connect(harness.user_token(OWNER))
        .await
        .expect("owner");
    assert!(owner.join_session(SESSION).await.expect("ack"));
    assert!(owner.join_session(OTHER_SESSION).await.expect("ack"));
    assert!(owner.leave_session(SESSION).await.expect("ack"));

    harness.restart().await;

    let rejoined = wait_for(&mut owner_events, "the reconnect", |event| match event {
        RelayEvent::Reconnected { rejoined, .. } => Some(rejoined.clone()),
        _ => None,
    })
    .await;
    assert_eq!(
        rejoined,
        vec![format!("session:{OTHER_SESSION}")],
        "s-1 was left, not rejoined"
    );

    owner.close().await;
}

// ---------------------------------------------------------------------------------------------
// The transcript recorder.
// ---------------------------------------------------------------------------------------------

/// Record one full raw session's bytes to `tests/transcripts/go-relay-transcript.json`.
///
/// Not an assertion — a *corpus builder*, and it only writes when `CADRE_RELAY_RECORD=1`. What it
/// records is every text message a real Go relay sent this client, so `tests/transcript.rs` can
/// check the decoder against real relay output on a machine with no Go toolchain. Without this,
/// "skipped because CADRE_GO_RELAY_BIN is unset" would mean the codec is checked against nothing
/// but its author's reading of the document.
#[tokio::test]
async fn record_the_wire_transcript() {
    if std::env::var_os("CADRE_RELAY_RECORD").is_none() {
        eprintln!("SKIPPED record_the_wire_transcript: set CADRE_RELAY_RECORD=1 to re-record");
        return;
    }
    let binary = relay_or_skip!("record_the_wire_transcript");
    let harness = Harness::start(binary, "record").await;

    let mut sent: Vec<String> = Vec::new();
    let mut received: Vec<String> = Vec::new();

    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{}/relay/v1", harness.url()))
        .await
        .expect("upgrade");

    for envelope in [
        Envelope::correlated(
            event::HELLO,
            "1",
            serde_json::json!({ "token": harness.user_token(OWNER) }),
        ),
        Envelope::correlated(
            event::ROOM,
            "2",
            serde_json::to_value(cadre_relay_client::machine_join(MACHINE)).expect("json"),
        ),
        Envelope::correlated(
            event::ROOM,
            "3",
            serde_json::to_value(cadre_relay_client::session_join(SESSION)).expect("json"),
        ),
        // A denial, so the corpus carries `{"ok":false}` as well as `{"ok":true}`.
        Envelope::correlated(
            event::ROOM,
            "4",
            serde_json::to_value(cadre_relay_client::session_join("s-never-existed"))
                .expect("json"),
        ),
    ] {
        let text = encode_envelope(&envelope);
        socket
            .send(Message::Text(text.clone().into()))
            .await
            .expect("send");
        sent.push(text);
    }

    // A machine uplink on a second connection, so the recording contains a relay-forwarded
    // `frame` and the `registry` events an uplink coming online produces.
    let (uplink, _uplink_events) = harness.connect_machine(MACHINE).await.expect("uplink");
    uplink
        .send_frame(&machine_frame(Some(SESSION), "cmVjb3JkZWQ"))
        .expect("queued");

    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Text(text) = message {
                received.push(text.to_string());
            }
        }
    })
    .await;
    uplink.close().await;

    // The one edit made to the recording, stated in the file itself: the `hello`'s bearer token
    // is replaced. It is a throwaway credential for a test issuer signed by a hard-coded seed and
    // is useless anywhere, but a committed JWT trips secret scanners and teaches the wrong habit.
    // Nothing downstream reads it — `tests/transcript.rs` round-trips the envelope, not the claim.
    let redacted: Vec<String> = sent
        .iter()
        .map(|line| match line.find("\"token\":\"") {
            Some(start) => {
                let from = start + "\"token\":\"".len();
                let end = from + line[from..].find('"').expect("a closing quote");
                format!(
                    "{}{}{}",
                    &line[..from],
                    "redacted-by-the-recorder",
                    &line[end..]
                )
            }
            None => line.clone(),
        })
        .collect();

    let document = serde_json::json!({
        "note": "Recorded from a live `go build ./cmd/cadre-relay` binary by \
                 tests/live_relay.rs::record_the_wire_transcript. Do not hand-edit. \
                 The only alteration is the hello's `token`, replaced with \
                 `redacted-by-the-recorder`; every other byte is what crossed the wire.",
        "clientToRelay": redacted,
        "relayToClient": received,
    });
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/transcripts/go-relay-transcript.json");
    std::fs::create_dir_all(path.parent().expect("a parent")).expect("mkdir");
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&document).expect("json"),
    )
    .expect("write the transcript");
    eprintln!(
        "recorded {} sent and {} received lines",
        sent.len(),
        received.len()
    );
}
