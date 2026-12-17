//! The fence: this crate driven against the **real Go relay binary**, end to end.
//!
//! # What only this test can establish
//!
//! `tests/uplink.rs` proves what the forwarder *does*: which key it seals under, whose identity it
//! attributes a frame to, which grantees it publishes to. It proves all of that against a stub that
//! carries bytes, so it cannot establish that the relay agrees — that `uplink.key.grant` is stored
//! and delivered to the grantee's room and nowhere else, that `senderUserId` really is stamped over
//! whatever a client set, that `targetUserId` really is honoured as a unicast, and that the relay
//! does not reject the machine's hello.
//!
//! So this test runs the binary and puts a **second, independent client** on the other side of it,
//! as a *user* principal. Nothing here reads the forwarder's internals: the user client is handed
//! only what the relay gives it, and everything it learns it learns by opening a `KeyGrant` with the
//! owner's own secret key.
//!
//! # What crosses the wire
//!
//! ```text
//!   forwarder  --uplink.key.grant(machine)-->  relay  --key.grant-->  user (u-owner)
//!   forwarder  --uplink.key.grant(session)-->  relay  --key.grant-->  user
//!   forwarder  --uplink.hello(s-1, lease)--->  relay
//!   user       --frame{sealed session.list}->  relay  --frame{+senderUserId}-->  forwarder
//!   forwarder  --frame{sealed reply, targetUserId=u-owner}-->  relay  --frame-->  user
//! ```
//!
//! # The REST surface is not the Go relay's
//!
//! `/auth/challenge`, `/auth/verify`, `/machines/:id/owner` and `/machines/:id/shares` are **not
//! served by `cmd/kax-relay`** — its own doc says "§9's REST work is a later slice". So those four
//! are answered by an injected [`kax_archive::HttpTransport`] here, which mints the same EdDSA
//! token the relay's own verifier accepts. That is a stated gap rather than a hidden one: the
//! WebSocket seam, the sealing, the grants and the routing are all real; the credential *issuance*
//! is not.
//!
//! # Running it
//!
//! ```text
//! go build -o $TEMP/kax-relay.exe ./cmd/kax-relay      # from services/api
//! KAX_GO_RELAY_BIN=$TEMP/kax-relay.exe cargo test -p kax-forwarder
//! ```
//!
//! Without `KAX_GO_RELAY_BIN` this test **fails loudly** rather than skipping. Not running is not
//! a pass: this repository has already had a live suite report "17 passed" in 0.00s having never
//! started the server it was named after. `KAX_LIVE_RELAY=skip` is the explicit opt-out, and it
//! has to be asked for.

mod common;

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use ed25519_dalek::{Signer as _, SigningKey};
use kax_archive::{HttpRequest, HttpResponse, HttpTransport, SessionKeyStore};
use kax_crypto::{generate_signing_key_pair, SigningKeyPairB64};
use kax_daemon::{AdapterRegistry, Deps, SessionManager};
use kax_forwarder::host::ForwarderHost;
use kax_forwarder::{MachineIdentity, RelayForwarder, RelayForwarderOptions};
use kax_protocol::generated::{DaemonEvent, FrameScope, KeyGrant, RelayFrame, SessionListResult};
use kax_relay_client::{RelayClient, RelayClientOptions, RelayEvent, RelayEvents, StaticToken};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncBufReadExt as _, BufReader};

use common::{summary, TestHost};

const ISSUER: &str = "kax-forwarder-test";
const USER_AUDIENCE: &str = "kax-relay";
const MACHINE_AUDIENCE: &str = "kax-relay-uplink";
const MACHINE: &str = "m-1";
const SESSION: &str = "s-1";
const OWNER: &str = "u-owner";
/// A second human entitled to see the machine. Present for one reason: with a single client,
/// "delivered to the requesting user" and "broadcast to the machine room" are the same observation,
/// which is how a routing claim passes a test without being true.
const SECOND: &str = "u-second";
/// The owner's first `kax login`, as the directory names it. Only the multi-device case reads it.
const OWNER_FIRST_DEVICE: &str = "d-laptop";
/// Their second, on another machine.
const OWNER_SECOND_DEVICE: &str = "d-desktop";

/// The world every case here runs against: one machine, one session on it, and one sharee.
///
/// `"shared": true` is **load-bearing and must stay**. The relay's sharing switch defaults to false
/// and gates the machine layer of the role lattice above everything else in it, so on a machine
/// nobody has switched on, `u-second`'s `collaborator` row grants nothing — the machine is reachable
/// by its owner alone. Dropping this member does not make a case skip or error: it makes
/// `join_machine` answer *false* for the sharee, and
/// `a_machine_and_a_user_exchange_sealed_traffic_through_the_real_relay` says so in the one
/// assertion whose job is to notice ("the sharee really is entitled to the machine room, or the
/// negative below proves nothing"). That assertion is what caught the switch landing; it is worth
/// the line it costs.
///
/// The ownership cases need nothing: ownership is resolved before the gate, so `u-owner` reaches
/// `m-1` whatever this says. Only the *share* depends on it.
const FIXTURE: &str = r#"{
  "machines": [{ "id": "m-1", "ownerUserId": "u-owner", "shared": true }],
  "sessions": [{ "id": "s-1", "machineId": "m-1" }],
  "shares": [{ "machineId": "m-1", "userId": "u-second", "role": "collaborator" }],
  "users": [
    { "id": "u-owner", "displayName": "Owner" },
    { "id": "u-second", "displayName": "Second" }
  ]
}"#;

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

/// A fixed seed rather than a random one, so a failure reproduces. It signs nothing outside this
/// test binary.
fn signing_key() -> SigningKey {
    let seed: [u8; 32] = Sha256::digest(b"kax-forwarder live fence seed").into();
    SigningKey::from_bytes(&seed)
}

fn b64(raw: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
}

/// The JWKS the relay verifies against, with an RFC 7638 thumbprint for the `kid`.
///
/// Built by hand because the thumbprint is a hash of the *canonical* form — required members only,
/// lexicographically ordered, no whitespace — which a `serde_json` object would have to be trusted
/// to reproduce.
fn jwks(key: &SigningKey) -> (String, String) {
    let x = b64(key.verifying_key().as_bytes());
    let canonical = format!(r#"{{"crv":"Ed25519","kty":"OKP","x":"{x}"}}"#);
    let kid = b64(&Sha256::digest(canonical.as_bytes()));
    let document = format!(
        r#"{{"keys":[{{"crv":"Ed25519","kty":"OKP","x":"{x}","alg":"EdDSA","kid":"{kid}","use":"sig"}}]}}"#
    );
    (kid, document)
}

/// The RFC 7638 thumbprint of a machine's enrolment key — `cnf.jkt` (#153).
///
/// The input is the key as `public."Machine"."publicKey"` stores it: **standard, padded** base64,
/// which is what `@kax/crypto` writes and what the forwarder is configured with. The output is
/// base64url without padding, as a JWT claim carries. Written out here rather than imported,
/// because the point of this fence is that the Go relay agrees with a value produced independently
/// of `internal/tokens`.
fn key_thumbprint(public_key_b64_std: &str) -> String {
    let raw = kax_crypto::b64_decode(public_key_b64_std).expect("the machine key is base64");
    let canonical = format!(r#"{{"crv":"Ed25519","kty":"OKP","x":"{}"}}"#, b64(&raw));
    b64(&Sha256::digest(canonical.as_bytes()))
}

/// A machine token as `POST /auth/verify` now mints one: the uplink audience and `cnf.jkt`.
fn machine_token(key: &SigningKey, kid: &str, subject: &str, machine_public_key: &str) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("the clock is after 1970")
        .as_secs();
    let header = b64(format!(r#"{{"alg":"EdDSA","typ":"JWT","kid":"{kid}"}}"#).as_bytes());
    let claims = b64(
        format!(
            r#"{{"iss":"{ISSUER}","sub":"{subject}","aud":"{MACHINE_AUDIENCE}","kind":"machine","iat":{now},"exp":{},"cnf":{{"jkt":"{}"}}}}"#,
            now + 3600,
            key_thumbprint(machine_public_key),
        )
        .as_bytes(),
    );
    let signing_input = format!("{header}.{claims}");
    let signature = key.sign(signing_input.as_bytes());
    format!("{signing_input}.{}", b64(&signature.to_bytes()))
}

fn token(key: &SigningKey, kid: &str, kind: &str, subject: &str) -> String {
    let audience = if kind == "machine" {
        MACHINE_AUDIENCE
    } else {
        USER_AUDIENCE
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("the clock is after 1970")
        .as_secs();
    let header = b64(format!(r#"{{"alg":"EdDSA","typ":"JWT","kid":"{kid}"}}"#).as_bytes());
    let claims = b64(
        format!(
            r#"{{"iss":"{ISSUER}","sub":"{subject}","aud":"{audience}","kind":"{kind}","iat":{now},"exp":{}}}"#,
            now + 3600
        )
        .as_bytes(),
    );
    let signing_input = format!("{header}.{claims}");
    let signature = key.sign(signing_input.as_bytes());
    format!("{signing_input}.{}", b64(&signature.to_bytes()))
}

// ---------------------------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------------------------

/// The port in the relay's `listening on 127.0.0.1:<port> path=...` startup line.
fn announced_port(line: &str) -> Option<u16> {
    let (_, rest) = line.split_once("listening on ")?;
    let address = rest.split_whitespace().next()?;
    address.rsplit_once(':')?.1.parse().ok()
}

#[test]
fn the_startup_line_names_the_bound_port() {
    assert_eq!(
        announced_port(
            "2026/10/27 07:49:31 listening on 127.0.0.1:60405 path=/relay/v1 health=/health"
        ),
        Some(60405)
    );
    assert_eq!(announced_port("listening on [::1]:0x"), None);
    assert_eq!(announced_port("relay: starting"), None);
}

fn relay_binary() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("KAX_GO_RELAY_BIN")?);
    path.is_file().then_some(path)
}

/// The relay binary, or a **failure**. See the module docs for why this is not a skip.
macro_rules! relay_or_skip {
    ($name:literal) => {
        match relay_binary() {
            Some(path) => path,
            None if std::env::var("KAX_LIVE_RELAY").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED {} by KAX_LIVE_RELAY=skip. Nothing was checked against the Go relay.",
                    $name
                );
                return;
            }
            None => panic!(
                "{} needs the Go relay and KAX_GO_RELAY_BIN is unset, so nothing would be \
                 checked against it. Build it with `go build -o $TEMP/kax-relay.exe \
                 ./cmd/kax-relay` from services/api and point the variable at it, or set \
                 KAX_LIVE_RELAY=skip to opt out deliberately.",
                $name
            ),
        }
    };
}

struct Relay {
    workdir: common::TempDir,
    port: u16,
    child: Option<tokio::process::Child>,
    key: SigningKey,
    kid: String,
}

impl Relay {
    /// [`Self::start_with_fixture`] with the single-machine [`FIXTURE`] every other case uses.
    async fn start(binary: &PathBuf, tag: &str) -> Self {
        Self::start_with_fixture(binary, tag, FIXTURE).await
    }

    /// The same relay, seeded from `fixture` instead.
    ///
    /// Separate rather than widening [`FIXTURE`], because a machine added to the shared fixture is
    /// added to every case in this file — including the ones whose whole point is that a stranger
    /// sees nothing.
    async fn start_with_fixture(binary: &PathBuf, tag: &str, fixture_json: &str) -> Self {
        let workdir = common::TempDir::new_public(tag);
        let key = signing_key();
        let (kid, document) = jwks(&key);
        let fixture = workdir.0.join("fixture.json");
        let jwks_path = workdir.0.join("jwks.json");
        std::fs::write(&fixture, fixture_json).expect("write the fixture");
        std::fs::write(&jwks_path, document).expect("write the jwks");

        // **Port 0: the relay binds and reports its own port.** This used to claim a port by
        // binding and releasing it, and between that release and the relay's bind any socket could
        // take it - this file runs a dozen relays concurrently, and every client they serve dials
        // out from an ephemeral port in the same range (`bind: address already in use` on macOS,
        // #754; Go words it "Only one usage of each socket address" on Windows, #1512). Nothing
        // here needs a *particular* port - no case restarts this relay - so the relay picks one
        // and the race is gone rather than retried.
        let mut child = kax_process::tokio_command(binary)
            .env("KAX_RELAY_ADDR", "127.0.0.1:0")
            .env("KAX_API_ISSUER", ISSUER)
            .env("KAX_API_JWKS_FILE", &jwks_path)
            .env("KAX_RELAY_FIXTURE", &fixture)
            .env("RELAY_TOKEN_AUDIENCE", USER_AUDIENCE)
            .env("RELAY_UPLINK_AUDIENCE", MACHINE_AUDIENCE)
            // Not inherited: `DATABASE_URL` on this machine points at a live database, and the
            // relay refuses to start with both a fixture and a DSN. Cleared rather than hoped
            // about.
            .env_remove("DATABASE_URL")
            .env_remove("KAX_RELAY_EPOCH_URL")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn kax-relay");

        let stderr = child.stderr.take().expect("piped stderr");
        let mut lines = BufReader::new(stderr).lines();
        let announced = tokio::time::timeout(Duration::from_secs(15), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if line.contains("listening on") {
                    return Some(line);
                }
                eprintln!("kax-relay: {line}");
            }
            None
        })
        .await
        .expect("the relay printed its startup line within 15s")
        .expect("the relay printed a listening line");
        let port = announced_port(&announced)
            .unwrap_or_else(|| panic!("no port in the relay's startup line: {announced}"));
        // Everything after the startup line goes to the test's own stderr, so a relay-side warning
        // is visible when a test fails instead of being swallowed with the pipe.
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("kax-relay: {line}");
            }
        });

        Self {
            workdir,
            port,
            child: Some(child),
            key,
            kid,
        }
    }

    fn http_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn ws_url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.start_kill();
        }
        let _ = &self.workdir;
    }
}

/// The REST surface the Go relay does not serve. Mints real EdDSA machine tokens.
struct LiveRest {
    key: SigningKey,
    kid: String,
    /// Which machine this transport authenticates as.
    ///
    /// Was the `MACHINE` constant until a case needed **two** uplinks against one relay: the token
    /// `/auth/verify` mints is what the relay files the connection under, so a second forwarder
    /// sharing the first's token would be the *same* machine wearing a different name, and every
    /// routing assertion over it would pass without routing anything.
    machine: String,
    /// The machine's **enrolment** public key, which the minted token is bound to through `cnf.jkt`
    /// (#153). Stands in for `public."Machine"."publicKey"`: this fake is the identity service, so
    /// it is the thing that decides what a machine token is bound to, and binding it to anything
    /// but the key the forwarder was configured with would make every handshake fail 4403.
    machine_public_key: String,
    owner: SigningKeyPairB64,
    /// The owner's **second** signed-in machine, when the case has one.
    ///
    /// `GET /machines/{id}/owner` answers with `devices` only when this is set, so every case that
    /// predates issue #180 still receives the pre-#180 shape -- a bare `publicKey` -- and the
    /// fallback that keeps a daemon working against an older relay stays exercised here too.
    second_device: Option<(String, String)>,
}

impl std::fmt::Debug for LiveRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveRest").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl HttpTransport for LiveRest {
    async fn send(&self, request: HttpRequest) -> kax_archive::Result<HttpResponse> {
        let json = |value: serde_json::Value| {
            Ok(HttpResponse {
                status: 200,
                body: value.to_string().into_bytes(),
            })
        };
        if request.url.ends_with("/ice-servers") {
            return json(serde_json::json!({"iceServers":[]}));
        }
        if request.url.ends_with("/auth/challenge") {
            return json(serde_json::json!({
                "challengeId": "c-1",
                "nonce": kax_crypto::b64_encode(&[3u8; 32]),
            }));
        }
        if request.url.ends_with("/auth/verify") {
            return json(serde_json::json!({
                "token": machine_token(&self.key, &self.kid, &self.machine, &self.machine_public_key),
            }));
        }
        if request.url.ends_with("/owner") {
            let Some((device_id, public_key)) = self.second_device.as_ref() else {
                return json(serde_json::json!({
                    "userId": OWNER,
                    "publicKey": self.owner.public_key,
                    "displayName": "Owner",
                }));
            };
            return json(serde_json::json!({
                "userId": OWNER,
                "publicKey": self.owner.public_key,
                "devices": [
                    {"deviceId": OWNER_FIRST_DEVICE, "publicKey": self.owner.public_key},
                    {"deviceId": device_id, "publicKey": public_key},
                ],
                "displayName": "Owner",
            }));
        }
        if request.url.ends_with("/shares") {
            return json(serde_json::json!([]));
        }
        panic!("unexpected REST request {} {}", request.method, request.url);
    }
}

/// Wait for the first relay event satisfying `pick`, or fail loudly.
async fn next_matching<T>(
    events: &mut RelayEvents,
    what: &str,
    mut pick: impl FnMut(&RelayEvent) -> Option<T>,
) -> T {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let event = tokio::time::timeout_at(deadline, events.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
            .unwrap_or_else(|| panic!("the relay client closed while waiting for {what}"));
        if let Some(found) = pick(&event) {
            return found;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------------------------

/// One machine and one human on either side of a real relay: grants out, a command in, a targeted
/// reply back.
///
/// Every assertion is made from the **user's** side, on bytes the relay handed it. In particular
/// the reply is opened with a key the user learned only by decrypting a `KeyGrant` the relay
/// delivered — so a passing run means the seal, the grant and the routing all agree across two
/// independent implementations.
#[tokio::test]
async fn a_machine_and_a_user_exchange_sealed_traffic_through_the_real_relay() {
    let binary =
        relay_or_skip!("a_machine_and_a_user_exchange_sealed_traffic_through_the_real_relay");
    let relay = Relay::start(&binary, "live").await;

    // ---- the human's side: an ordinary relay client, holding nothing but its own keypair.
    let owner = generate_signing_key_pair();
    let (user, principal, mut user_events) = RelayClient::connect(
        RelayClientOptions::new(relay.ws_url()),
        StaticToken(token(&relay.key, &relay.kid, "user", OWNER)),
    )
    .await
    .expect("the user connects to the real relay");
    assert_eq!(principal.id, OWNER);
    assert!(user
        .join_machine(MACHINE)
        .await
        .expect("the room request is acked"));

    // A second entitled human in the same room, who must **not** receive the first one's reply.
    let (second, second_principal, mut second_events) = RelayClient::connect(
        RelayClientOptions::new(relay.ws_url()),
        StaticToken(token(&relay.key, &relay.kid, "user", SECOND)),
    )
    .await
    .expect("the second user connects");
    assert_eq!(second_principal.id, SECOND);
    assert!(
        second
            .join_machine(MACHINE)
            .await
            .expect("the room request is acked"),
        "the sharee really is entitled to the machine room, or the negative below proves nothing"
    );

    // ---- the machine's side: the forwarder under test.
    let host = TestHost::new(vec![summary(SESSION)]);
    // The reply carries a marker session, and the broadcast at the end carries none. The two must
    // be told apart by *content*: a check on `targetUserId` alone would pass under a mutation that
    // simply stopped setting it, because then the reply and the broadcast look identical.
    *host.echo.lock().expect("echo") = Some(
        kax_protocol::generated::DaemonEvent::SessionListResult(SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: vec![summary("s-only-for-the-owner")],
        }),
    );
    let machine = generate_signing_key_pair();
    let fence_dir = common::TempDir::new_public("live-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&logs);

    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live".to_owned()),
    });
    options.log = Some(Arc::new(move |line: &str| {
        eprintln!("forwarder: {line}");
        sink.lock().expect("log mutex").push(line.to_owned());
    }));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // ---- 1. The relay stored the grants and delivered them to the owner's room, and only there.
    let mut grants: Vec<KeyGrant> = Vec::new();
    let machine_key = next_matching(&mut user_events, "the machine key grant", |event| {
        let RelayEvent::Event { name, data } = event else {
            return None;
        };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant = serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
        assert_eq!(grant.grantee_user_id, OWNER);
        assert_eq!(grant.machine_id, MACHINE);
        grants.push(grant.clone());
        (grant.scope == FrameScope::Machine)
            .then(|| common::open_grant(&grant, &owner.secret_key))
            .flatten()
    })
    .await;

    // The session grant too, with the epoch stamped on it. Waited for separately because the relay
    // delivers them in whatever order it stored them.
    let session_grant = next_matching(&mut user_events, "the session key grant", |event| {
        let RelayEvent::Event { name, data } = event else {
            return None;
        };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant = serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
        (grant.scope == FrameScope::Session).then_some(grant)
    })
    .await;
    assert_eq!(session_grant.session_id.as_deref(), Some(SESSION));
    assert_eq!(
        session_grant.key_id,
        Some(0),
        "a fresh session's key is epoch 0"
    );
    assert_eq!(session_grant.sender_public_key, machine.public_key);
    let session_key = common::open_grant(&session_grant, &owner.secret_key)
        .expect("the owner opens the session grant the relay delivered");
    assert_eq!(
        session_key,
        keys.get(SESSION).expect("the daemon holds the same key")
    );

    // ---- 2. A command from the human, sealed under the machine key. The relay stamps the sender.
    let hello = kax_crypto::secretbox_seal(
        &serde_json::json!({ "type": "client.hello", "userId": "someone-else", "name": "Owner" })
            .to_string(),
        &machine_key,
    )
    .expect("seal");
    user.send_frame(&RelayFrame {
        ciphertext: hello.ciphertext,
        machine_id: MACHINE.to_owned(),
        nonce: hello.nonce,
        scope: FrameScope::Machine,
        // Deliberately a lie. The relay overwrites it, which is the property being checked.
        sender_user_id: Some("u-impostor".to_owned()),
        session_id: None,
        target_user_id: None,
        r#type: RelayFrame::TYPE.to_owned(),
    })
    .expect("the hello frame is queued");

    let list = kax_crypto::secretbox_seal(
        &serde_json::json!({ "type": "session.list" }).to_string(),
        &machine_key,
    )
    .expect("seal");
    user.send_frame(&RelayFrame {
        ciphertext: list.ciphertext,
        machine_id: MACHINE.to_owned(),
        nonce: list.nonce,
        scope: FrameScope::Machine,
        sender_user_id: None,
        session_id: None,
        target_user_id: None,
        r#type: RelayFrame::TYPE.to_owned(),
    })
    .expect("the list frame is queued");

    // ---- 3. The targeted reply comes back, and only the requesting user's room sees it.
    let reply = next_matching(&mut user_events, "the daemon's reply frame", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        Some((**frame).clone())
    })
    .await;
    assert_eq!(reply.machine_id, MACHINE);
    let plain = kax_crypto::secretbox_open(
        &kax_crypto::Sealed {
            nonce: reply.nonce.clone(),
            ciphertext: reply.ciphertext.clone(),
        },
        &machine_key,
    )
    .expect("the machine key the grant carried opens the reply");
    let body: serde_json::Value = serde_json::from_str(&plain).expect("JSON");
    assert_eq!(body["type"], "session.list.result");
    assert_eq!(body["sessions"][0]["sessionId"], "s-only-for-the-owner");
    assert_eq!(reply.target_user_id.as_deref(), Some(OWNER));

    // ---- 4. The relay's stamp beat the client's claim, all the way into the daemon.
    let connection_ids = host.connection_ids();
    assert_eq!(
        connection_ids,
        vec![format!("relay:{MACHINE}:{OWNER}")],
        "the relay stamped the real sender over `u-impostor`, and the daemon demuxed on it"
    );
    let identity = host.identities()[0].clone().expect("an identity");
    assert_eq!(
        identity.user_id, OWNER,
        "the hello's claimed userId was discarded"
    );

    // ---- 5. The reply was a **unicast**: the other entitled human in the same room never saw it.
    //
    // Established positively rather than by waiting: the daemon now emits an *untargeted*
    // machine-scoped event, and the second client's first frame must be that one. A bare "nothing
    // arrived yet" would only mean the test asked too early.
    forwarder.on_daemon_event(&kax_protocol::generated::DaemonEvent::SessionListResult(
        SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: Vec::new(),
        },
    ));
    let broadcast = next_matching(&mut second_events, "the untargeted broadcast", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        Some((**frame).clone())
    })
    .await;
    let seen = kax_crypto::secretbox_open(
        &kax_crypto::Sealed {
            nonce: broadcast.nonce.clone(),
            ciphertext: broadcast.ciphertext.clone(),
        },
        &machine_key,
    )
    .expect("the machine key opens the broadcast");
    let seen: serde_json::Value = serde_json::from_str(&seen).expect("JSON");
    assert_eq!(
        seen["sessions"].as_array().map(Vec::len),
        Some(0),
        "the second user's first frame is the broadcast, not the marker-carrying reply the relay          was told to deliver to the owner alone"
    );

    forwarder.stop().await;
    user.close().await;
    second.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

// ---------------------------------------------------------------------------------------------
// `fs.*` over a binding
// ---------------------------------------------------------------------------------------------

/// A [`ForwarderHost`] that answers `fs.*`, built exactly as the composition root's
/// `kaxd::fs::RelayFsHost` is.
///
/// Reproduced here rather than imported because the production decorator lives in `kaxd`, which is
/// *above* this crate — and what needs fencing against the real relay is this crate's half of the
/// seam: that a host handed a borrowed [`Caller`] can build an owned `Arc<dyn kax_fs::ReplyContext>`
/// whose text **and bulk** directions both reach the uplink and both address the same principal.
struct FsHost {
    fs: kax_fs::FsManager,
    /// Where `set_machine_owner` lands, for the case that has one.
    ///
    /// `None` in the collaborator case below, which pins its role with a closure and has no manager
    /// to consult -- and whose point is precisely that a *share* is what grants access there. The
    /// owner case wires the real `SessionManager`, because the fact under test is that the relay's
    /// answer to `GET /machines/{id}/owner` reaches it and becomes a role.
    roles: Option<SessionManager>,
}

/// The owned reply context. `kaxd::fs::RelayFsContext`, in twelve lines.
struct FsCallerContext {
    connection_id: String,
    identity: Option<kax_fs::CallerIdentity>,
    caller: kax_forwarder::Caller,
}

impl kax_fs::ReplyContext for FsCallerContext {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }
    fn identity(&self) -> Option<&kax_fs::CallerIdentity> {
        self.identity.as_ref()
    }
    fn reply(&self, event: kax_protocol::generated::DaemonEvent) {
        self.caller.reply(event);
    }
    fn supports_binary(&self) -> bool {
        true
    }
    fn reply_binary(&self, header: kax_protocol::generated::BinaryFrameHeader, payload: &[u8]) {
        self.caller.reply_binary(&header, payload);
    }
}

fn fs_context(caller: &kax_forwarder::Caller) -> Arc<dyn kax_fs::ReplyContext> {
    Arc::new(FsCallerContext {
        connection_id: caller.connection_id().to_owned(),
        identity: caller.identity().map(|id| kax_fs::CallerIdentity {
            user_id: id.user_id.clone(),
            name: id.name.clone(),
        }),
        // The whole fix, in one call: the caller is *lent* for this dispatch and this copy outlives
        // it. `fs.writeFile` needs that literally — its bytes are still on the wire when `handle`
        // returns — and `fs.readFile` needs it because `FsManager::handle` takes ownership.
        caller: caller.clone(),
    })
}

impl ForwarderHost for FsHost {
    fn list_sessions(&self) -> Vec<kax_protocol::generated::SessionSummary> {
        vec![summary(SESSION)]
    }

    /// The production wrapper chain (`RelayFsHost` -> `SharedMachineHost` -> `ManagerHost`) does
    /// exactly this at its innermost hop. Forwarding it is not optional: the trait's default body is
    /// a no-op, so a host that omits this compiles, connects, and denies the owner their own disk.
    fn set_machine_owner(&self, user_id: &str) {
        if let Some(roles) = self.roles.as_ref() {
            roles.set_machine_owner(user_id);
        }
    }

    /// No broadcast: every `fs.*` answer here goes back down the requesting caller's channel, and
    /// this test drives `on_daemon_event` by hand where it wants one.
    fn subscribe_events(
        &self,
        _handler: kax_transport::host::EventHandler,
    ) -> kax_transport::host::Subscription {
        kax_transport::host::Subscription::noop()
    }

    fn handle<'a>(
        &'a self,
        command: kax_protocol::generated::ClientCommand,
        caller: &'a kax_forwarder::Caller,
    ) -> kax_forwarder::host::BoxFuture<'a, ()> {
        Box::pin(async move {
            match kax_fs::FsCommand::from_client(command) {
                Ok(fs_command) => self.fs.handle(fs_command, fs_context(caller)).await,
                // The `Err` arm is `from_client`'s new signature earning its keep: the command comes
                // back unmoved, so routing costs a `match` rather than a `ClientCommand` clone.
                Err(_other) => {}
            }
        })
    }

    fn handles_binary(&self) -> bool {
        true
    }

    fn handle_binary<'a>(
        &'a self,
        frame: kax_transport::BinaryFrameMessage,
        caller: &'a kax_forwarder::Caller,
    ) -> kax_forwarder::host::BoxFuture<'a, ()> {
        Box::pin(async move {
            // A move, not a copy: both `payload`s are the same `Bytes`.
            let frame = kax_fs::BinaryFrame {
                header: frame.header,
                payload: frame.payload,
            };
            self.fs.handle_binary(&frame, fs_context(caller)).await;
        })
    }
}

/// Seal one client → machine command and put it on the wire.
fn send_command(user: &RelayClient, key: &str, body: serde_json::Value) {
    let sealed = kax_crypto::secretbox_seal(&body.to_string(), key).expect("seal");
    user.send_frame(&RelayFrame {
        ciphertext: sealed.ciphertext,
        machine_id: MACHINE.to_owned(),
        nonce: sealed.nonce,
        scope: FrameScope::Machine,
        sender_user_id: None,
        session_id: None,
        target_user_id: None,
        r#type: RelayFrame::TYPE.to_owned(),
    })
    .expect("the frame is queued");
}

/// **The `fs.*` fix, end to end over the real relay.** A remote collaborator reads a granted file,
/// is refused one outside every grant, and writes a file back.
///
/// # Why this test and not a unit test
///
/// The unit-level fence (`uplink.rs::a_host_can_own_its_caller_and_answer_after_handle_returned`)
/// proves the retained caller answers on both directions. It cannot prove the thing this is named
/// for, because until now `fs.readFile` over a binding would not have failed — it would have been
/// *refused*, with `no-binary-channel`, by a reply context that had no route to the bulk replier.
/// A refusal is a successful-looking reply, so only reading the bytes back through the relay
/// distinguishes "works" from "answers".
///
/// Every assertion is made on the **user's** side, from frames the Go relay handed it, opened with a
/// key the user learned only by decrypting a `KeyGrant`.
///
/// The reader is a `collaborator`, not the owner, and that is deliberate: it is the role a real
/// shared machine hands a remote human, it is root-scoped (so the refusal below is the authorizer
/// doing its job rather than an absent policy), and it is the one that can still write.
#[tokio::test]
async fn a_relay_collaborator_reads_and_writes_a_granted_file_through_the_real_relay() {
    let binary = relay_or_skip!(
        "a_relay_collaborator_reads_and_writes_a_granted_file_through_the_real_relay"
    );
    let relay = Relay::start(&binary, "live-fs").await;

    // ---- the granted tree, and one file bigger than a single chunk.
    let project = common::TempDir::new_public("live-fs-project");
    let outside = common::TempDir::new_public("live-fs-outside");
    let content: Vec<u8> = (0..200u32)
        .map(|i| u8::try_from((i * 7) % 251).unwrap_or(0))
        .collect();
    std::fs::write(project.0.join("read-me.bin"), &content).expect("write the fixture");
    std::fs::write(outside.0.join("secret.txt"), b"nope").expect("write the secret");
    let granted = project.0.to_string_lossy().into_owned();

    let fs = {
        let roots = kax_fs::FsRootSources::new()
            .projects(move || vec![kax_fs::RootSource::new("p-1", granted.clone())])
            .build();
        kax_fs::FsManager::builder()
            // 64 bytes, so a 200-byte file is four frames: a single-frame read would leave `seq`
            // and `final` untested, and those are what a reassembler on the far side depends on.
            .chunk_bytes(64)
            .authorizer(Arc::new(kax_fs::FsAuthorizer::new(
                roots,
                Arc::new(|requester: &kax_fs::FsRequester| {
                    // A share, spelled out: only the relay-stamped owner id has a role here, and it
                    // is `collaborator`. Anyone else — including a caller with no identity — has
                    // none, and `FsAuthorizer` refuses before consulting a single root.
                    (requester.identity.as_ref().map(|id| id.user_id.as_str()) == Some(OWNER))
                        .then_some(kax_protocol::generated::Role::Collaborator)
                }),
            )))
            .build()
    };

    // ---- the human's side.
    let owner = generate_signing_key_pair();
    let (user, principal, mut user_events) = RelayClient::connect(
        RelayClientOptions::new(relay.ws_url()),
        StaticToken(token(&relay.key, &relay.kid, "user", OWNER)),
    )
    .await
    .expect("the user connects to the real relay");
    assert_eq!(principal.id, OWNER);
    assert!(user
        .join_machine(MACHINE)
        .await
        .expect("the room request is acked"));

    // ---- the machine's side.
    let machine = generate_signing_key_pair();
    let fence_dir = common::TempDir::new_public("live-fs-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-fs",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::new(FsHost { fs, roles: None }) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-fs".to_owned()),
    });
    options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    let machine_key = next_matching(&mut user_events, "the machine key grant", |event| {
        let RelayEvent::Event { name, data } = event else {
            return None;
        };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant = serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
        (grant.scope == FrameScope::Machine)
            .then(|| common::open_grant(&grant, &owner.secret_key))
            .flatten()
    })
    .await;

    // ---- 1. A read of a granted file: four bulk frames, then the terminal text result.
    //
    // No `client.hello` is sent first, on purpose. The identity a role check reads comes from the
    // id the **relay** stamped on the frame, not from anything the client said, so a read must
    // succeed for a caller who has introduced itself to nobody.
    send_command(
        &user,
        &machine_key,
        serde_json::json!({
            "type": "fs.readFile",
            "requestId": "r-read",
            "machineId": MACHINE,
            "path": project.0.join("read-me.bin").to_string_lossy(),
        }),
    );

    let mut chunks: Vec<(i64, Vec<u8>)> = Vec::new();
    let read_result = next_matching(&mut user_events, "the fs.readFile result", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        assert_eq!(
            frame.target_user_id.as_deref(),
            Some(OWNER),
            "every fs reply is a unicast to the caller, content included"
        );
        let body = open_body(frame, &machine_key);
        match body["type"].as_str() {
            Some("binary.frame") => {
                assert_eq!(body["header"]["type"], "fs.readFile.chunk");
                assert_eq!(body["header"]["requestId"], "r-read");
                chunks.push((
                    body["header"]["seq"].as_i64().expect("a seq"),
                    kax_transport::base64_decode(body["payloadB64"].as_str().expect("payloadB64"))
                        .expect("the payload is base64"),
                ));
                None
            }
            Some("fs.readFile.result") => Some(body),
            _ => None,
        }
    })
    .await;

    assert_eq!(
        read_result["error"],
        serde_json::Value::Null,
        "the read was refused rather than answered: {read_result}"
    );
    assert_eq!(read_result["bytes"], 200.0);
    assert_eq!(read_result["chunks"], 4);
    chunks.sort_by_key(|(seq, _)| *seq);
    assert_eq!(
        chunks.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(),
        vec![0, 1, 2, 3],
        "the frames are seq-numbered from zero"
    );
    let received: Vec<u8> = chunks.iter().flat_map(|(_, body)| body.clone()).collect();
    assert_eq!(
        received, content,
        "the file came back byte for byte through the relay"
    );

    // ---- 2. A read outside every grant: refused, with **no** content on the wire.
    //
    // The positive case above cannot establish this on its own — a manager that had lost its
    // authorizer would pass every assertion in it.
    send_command(
        &user,
        &machine_key,
        serde_json::json!({
            "type": "fs.readFile",
            "requestId": "r-denied",
            "machineId": MACHINE,
            "path": outside.0.join("secret.txt").to_string_lossy(),
        }),
    );
    let denied = next_matching(&mut user_events, "the refusal", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        let body = open_body(frame, &machine_key);
        assert_ne!(
            body["type"], "binary.frame",
            "a refused read must put no bytes on the wire at all: {body}"
        );
        (body["type"] == "fs.readFile.result").then_some(body)
    })
    .await;
    assert_eq!(denied["requestId"], "r-denied");
    assert_eq!(denied["errorDetail"]["denied"], "outside-roots");
    assert_eq!(
        denied["errorDetail"]["code"], "EACCES",
        "a refusal, not a `no-binary-channel` — which is what this path answered before the fix"
    );

    // ---- 3. A write: the command, then its bytes as a separate frame.
    //
    // This is the case the *owned* context exists for. `handle` returns having written nothing —
    // the payload has not arrived — so the reply context is parked in the pending-write table and
    // used minutes later. A borrowed caller cannot be parked anywhere.
    let target = project.0.join("written.txt");
    send_command(
        &user,
        &machine_key,
        serde_json::json!({
            "type": "fs.writeFile",
            "requestId": "r-write",
            "machineId": MACHINE,
            "path": target.to_string_lossy(),
            "bytes": 11.0,
        }),
    );
    let envelope = kax_transport::to_binary_envelope(
        kax_protocol::generated::BinaryFrameHeader {
            cols: None,
            content_type: None,
            error: None,
            r#final: Some(true),
            machine_id: Some(MACHINE.to_owned()),
            request_id: "r-write".to_owned(),
            rows: None,
            seq: Some(0),
            session_id: None,
            truncated: None,
            r#type: "fs.writeFile.chunk".to_owned(),
        },
        b"hello relay",
    );
    send_command(
        &user,
        &machine_key,
        serde_json::to_value(&envelope).expect("the envelope serializes"),
    );

    let written = next_matching(&mut user_events, "the fs.writeFile result", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        let body = open_body(frame, &machine_key);
        (body["type"] == "fs.writeFile.result").then_some(body)
    })
    .await;
    assert_eq!(
        written["error"],
        serde_json::Value::Null,
        "the write was refused: {written}"
    );
    assert_eq!(written["bytes"], 11.0);
    assert_eq!(
        std::fs::read(&target).expect("the file the relay caller wrote"),
        b"hello relay",
        "the bytes on disk are the ones that crossed the relay"
    );

    forwarder.stop().await;
    user.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

/// **The machine's own owner browsing it over the real relay** -- the empty Browse dialog, fenced.
///
/// # What this covers that the unit tests cannot
///
/// The unit tests establish the rule (`kax-daemon/tests/roles.rs`) and that the wrapper chain
/// forwards it (`kaxd::fs`, `kaxd::daemon`). Neither can establish the *premise*: that the
/// forwarder asks the relay who the owner is, that the answer arrives as a role before any frame
/// does, and that the id it carries is the same id the **relay stamps** on an inbound frame. Those
/// three are one fact, and it is only true across two independent implementations -- so it is only
/// testable against the real Go relay.
///
/// The setup is the production one, deliberately impoverished:
///
/// - **no grants at all.** `FsRootSources` is empty, exactly as a freshly enrolled machine is. A
///   granted project would hide the bug, because a scoped root list is non-empty then.
/// - **no shares.** `LiveRest` answers `GET /machines/{id}/shares` with `[]`, which is what the real
///   relay answers for a machine nobody has shared -- `computeMachineShares` skips the owner on
///   purpose (`services/api/internal/relay/shares.go:88`), so this is not a gap in the fake.
///
/// The one thing that makes the owner an owner, therefore, is `GET /machines/{id}/owner`.
#[tokio::test]
async fn the_machines_owner_browses_it_over_the_real_relay() {
    let binary = relay_or_skip!("the_machines_owner_browses_it_over_the_real_relay");
    let relay = Relay::start(&binary, "live-owner-fs").await;

    // A directory that is granted to nobody. Listing it is the assertion: a scoped caller cannot,
    // and an owner does not need a grant to read their own disk.
    let mine = common::TempDir::new_public("live-owner-mine");
    std::fs::write(mine.0.join("mine.txt"), b"my own file").expect("write the fixture");

    let manager = SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
    let fs = {
        let roles = manager.clone();
        kax_fs::FsManager::builder()
            .authorizer(Arc::new(kax_fs::FsAuthorizer::new(
                kax_fs::FsRootSources::new().build(),
                // The production resolver, not a test double. Over a relay connection it consults
                // `machine_role_for` and nothing else, which is why an owner with no share was
                // indistinguishable from a stranger.
                kax_fs::local_owner_role_resolver(move |user_id| roles.machine_role_for(user_id)),
            )))
            .build()
    };

    // ---- the human's side. The relay stamps this id on every frame it forwards.
    let owner = generate_signing_key_pair();
    let (user, principal, mut user_events) = RelayClient::connect(
        RelayClientOptions::new(relay.ws_url()),
        StaticToken(token(&relay.key, &relay.kid, "user", OWNER)),
    )
    .await
    .expect("the user connects to the real relay");
    assert_eq!(principal.id, OWNER);
    assert!(user
        .join_machine(MACHINE)
        .await
        .expect("the room request is acked"));

    // ---- the machine's side.
    assert_eq!(
        manager.machine_role_for(OWNER),
        None,
        "before the uplink runs, nothing on this machine has any reason to know who owns it"
    );

    let machine = generate_signing_key_pair();
    let fence_dir = common::TempDir::new_public("live-owner-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-owner",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::new(FsHost {
            fs,
            roles: Some(manager.clone()),
        }) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-owner".to_owned()),
    });
    options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    assert_eq!(
        manager.machine_role_for(OWNER),
        Some(kax_protocol::generated::Role::Owner),
        "starting the uplink is what teaches the machine who owns it -- and it learned it from the \
         relay, over the same REST surface the key sealing already used"
    );

    let machine_key = next_matching(&mut user_events, "the machine key grant", |event| {
        let RelayEvent::Event { name, data } = event else {
            return None;
        };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant = serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
        (grant.scope == FrameScope::Machine)
            .then(|| common::open_grant(&grant, &owner.secret_key))
            .flatten()
    })
    .await;

    // ---- 1. `fs.roots`: the call the Browse dialog makes first, and the one that came back empty.
    send_command(
        &user,
        &machine_key,
        serde_json::json!({
            "type": "fs.roots",
            "requestId": "r-roots",
            "machineId": MACHINE,
        }),
    );
    let roots = next_matching(&mut user_events, "the fs.roots result", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        let body = open_body(frame, &machine_key);
        (body["type"] == "fs.roots.result").then_some(body)
    })
    .await;

    assert_eq!(
        roots["error"],
        serde_json::Value::Null,
        "the roots call failed: {roots}"
    );
    assert_eq!(
        roots["scoped"],
        serde_json::Value::Null,
        "`scoped` is the flag the picker reads as 'you may only see what was shared with you', and \
         the owner of the machine is not such a caller: {roots}"
    );
    assert!(
        roots["roots"]
            .as_array()
            .is_some_and(|list| !list.is_empty()),
        "the empty list behind the empty Browse dialog: {roots}"
    );
    assert!(
        roots["home"].as_str().is_some_and(|home| !home.is_empty()),
        "the picker opens on `home`, so an absent one is an empty dialog even with roots: {roots}"
    );

    // ---- 2. `fs.listDir` of a directory nobody granted. Roots alone would not prove this: a root
    // list is a menu, and the bug was that every entry behind it answered `no-role`.
    send_command(
        &user,
        &machine_key,
        serde_json::json!({
            "type": "fs.listDir",
            "requestId": "r-list",
            "machineId": MACHINE,
            "path": mine.0.to_string_lossy(),
        }),
    );
    let listed = next_matching(&mut user_events, "the fs.listDir result", |event| {
        let RelayEvent::Frame(frame) = event else {
            return None;
        };
        let body = open_body(frame, &machine_key);
        (body["type"] == "fs.listDir.result").then_some(body)
    })
    .await;
    assert_eq!(
        listed["error"],
        serde_json::Value::Null,
        "the listing was refused: {listed}"
    );
    assert!(
        listed["entries"]
            .as_array()
            .is_some_and(|entries| entries.iter().any(|entry| entry["name"] == "mine.txt")),
        "the owner listed their own directory and did not see what is in it: {listed}"
    );

    forwarder.stop().await;
    user.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

/// Open one sealed machine → client frame as JSON.
fn open_body(frame: &RelayFrame, key: &str) -> serde_json::Value {
    let plain = kax_crypto::secretbox_open(
        &kax_crypto::Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        },
        key,
    )
    .expect("the machine key the grant carried opens the frame");
    serde_json::from_str(&plain).expect("the plaintext is JSON")
}

// ---------------------------------------------------------------------------------------------
// The `ps` round trip: `RelayTransportClient` on the human's side
// ---------------------------------------------------------------------------------------------

/// The client's REST surface: a minted **user** token, and a grant list read from the real relay.
///
/// `/auth/challenge` and `/auth/verify` are the two routes `cmd/kax-relay` does not serve, so
/// those are answered here — the same gap `LiveRest` above records for the machine's side.
/// **`GET /machines/:id/keys` is not one of them**: a fixture relay serves it from its in-memory
/// registry (`main.go`: "on a fixture relay it is the in-memory registry — so the machine plane
/// serves ten routes in both deployments"), so this forwards it to the relay rather than answering
/// it, and the keys this client unwraps are the rows the relay really stored.
///
/// **Nor is `GET /machines/:id/relay-key`** (issue #980): every grant fetch reads it beside the
/// batch, and the real relay's machine plane serves it in both deployments. It is forwarded too,
/// so the answer is the relay's own -- `{"held":false}` here, since the test relay is started
/// without a grant key -- rather than one this fake would have to keep in step with `machines.go`.
struct ClientRest {
    key: SigningKey,
    kid: String,
    /// `http://127.0.0.1:<port>`, for the one route that is proxied rather than answered.
    origin: String,
    /// Who `/auth/verify` says this client is. `OWNER` everywhere but the golden path, whose second
    /// human must authenticate as themselves - a second `OWNER` connection would share the owner's
    /// grants and prove nothing about a sharee.
    user: &'static str,
}

/// The smallest HTTP/1.1 GET that will do, over loopback plaintext.
///
/// Hand-written rather than reached for from a crate because the only real `HttpTransport` in this
/// workspace lives in `kaxd`, which depends on **this** crate — a dev-dependency on it would be a
/// cycle. `Connection: close` so the body ends at EOF and no chunked or keep-alive framing has to be
/// understood; the peer is a Go `net/http` server on 127.0.0.1 in the same test.
async fn loopback_get(url: &str, bearer: &str) -> std::io::Result<HttpResponse> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let (authority, path) = url
        .strip_prefix("http://")
        .and_then(|rest| rest.split_once('/'))
        .map(|(authority, path)| (authority.to_owned(), format!("/{path}")))
        .expect("a plaintext loopback URL with a path");
    let mut socket = tokio::net::TcpStream::connect(&authority).await?;
    socket
        .write_all(
            format!(
                "GET {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {bearer}\r\n\
                 Connection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await?;
    let mut raw = Vec::new();
    socket.read_to_end(&mut raw).await?;
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("the response has a header/body boundary");
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .expect("a status line");
    Ok(HttpResponse {
        status,
        body: raw[split + 4..].to_vec(),
    })
}

impl std::fmt::Debug for ClientRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientRest").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl HttpTransport for ClientRest {
    async fn send(&self, request: HttpRequest) -> kax_archive::Result<HttpResponse> {
        let json = |value: serde_json::Value| {
            Ok(HttpResponse {
                status: 200,
                body: value.to_string().into_bytes(),
            })
        };
        if request.url.ends_with("/ice-servers") {
            return json(serde_json::json!({"iceServers":[]}));
        }
        if request.url.ends_with("/auth/challenge") {
            return json(serde_json::json!({
                "challengeId": "c-client",
                "nonce": kax_crypto::b64_encode(&[9u8; 32]),
            }));
        }
        if request.url.ends_with("/auth/verify") {
            return json(serde_json::json!({
                "token": token(&self.key, &self.kid, "user", self.user),
            }));
        }
        // GET only: `loopback_get` sends a GET whatever it is handed, so a client that used another
        // method on one of these routes would otherwise be answered as if the relay accepted it.
        if request.method == "GET"
            && (request.url.ends_with("/keys")
                || request.url.ends_with("/relay-key")
                || request.url.ends_with("/machines"))
        {
            let bearer = request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .map(|(_, value)| value.trim_start_matches("Bearer ").to_owned())
                .expect("the read carries a bearer");
            let url = format!("{}{}", self.origin, &request.url[self.origin.len()..]);
            return loopback_get(&url, &bearer)
                .await
                .map_err(|err| kax_archive::ArchiveError::Transport(err.to_string()));
        }
        panic!("unexpected REST request {} {}", request.method, request.url);
    }
}

/// The shape `kax ps` needs, end to end, against the real relay binary.
///
/// This is the demonstration the port owes. `MultiMachineTransport` asks its `client_factory` for a
/// `RelayTransportClient` per machine and sends `session.list` to each; what comes back is the
/// `session.list.result` its caller prints. Nothing in `kax-cli` is wired to it yet -- that is
/// PR 2c -- so this test stands in for the verb, and it exercises every layer the verb would:
///
/// ```text
///   machine  --uplink.key.grant-->          relay        (stored in the relay's registry)
///   client   --hello(user token)-->         relay        (real handshake, section 3)
///   client   --room{machine.join}-->        relay        (real room authorization, section 4.1)
///   client   --GET /machines/m-1/keys-->    relay        (real route; the pin checks each row)
///   client   --frame{sealed session.list}-->relay  --frame{+senderUserId}--> machine
///   machine  --frame{sealed result, targetUserId}--> relay --frame--> client
/// ```
///
/// The client is **pinned** to the machine's real public key, so a passing run also establishes
/// that the pin admits the genuine machine. The negative half is fenced in
/// `tests/relay_transport.rs`, where an impostor can be manufactured.
#[tokio::test]
async fn a_relay_transport_client_lists_a_machines_sessions_through_the_real_relay() {
    list_over_transport(false, false).await;
}

#[tokio::test]
async fn desktop_client_lists_sessions_over_webrtc() {
    list_over_transport(true, false).await;
}

#[tokio::test]
async fn desktop_client_relay_only_without_turn_uses_socket() {
    list_over_transport(true, true).await;
}

// Observe messages at the receiving SCTP peer, before the socket and channel
// paths converge. A socket fallback must not pass for a data-channel test.
#[derive(Clone, Default)]
struct ObservedPeer {
    peers: Arc<Mutex<Vec<Arc<dyn kax_webrtc::RtcDataPeer>>>>,
    messages: Arc<std::sync::atomic::AtomicUsize>,
}

impl kax_webrtc::PeerFactory for ObservedPeer {
    fn create(
        &self,
        options: kax_webrtc::PeerOptions,
    ) -> (
        Arc<dyn kax_webrtc::RtcDataPeer>,
        tokio::sync::mpsc::UnboundedReceiver<kax_webrtc::PeerEvent>,
    ) {
        let (peer, mut events) = kax_webrtc::WebRtcRsPeerFactory.create(options);
        self.peers.lock().unwrap().push(peer.clone());
        let messages = self.messages.clone();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                if matches!(event, kax_webrtc::PeerEvent::Message(_)) {
                    messages.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                if tx.send(event).is_err() {
                    break;
                }
            }
        });
        (peer, rx)
    }
}

async fn list_over_transport(desktop: bool, relay_only: bool) {
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_transport::session_transport::SessionTransport as _;

    let binary =
        relay_or_skip!("a_relay_transport_client_lists_a_machines_sessions_through_the_real_relay");
    let relay = Relay::start(
        &binary,
        if !desktop {
            "live-ps"
        } else if relay_only {
            "privacy"
        } else {
            "webrtc"
        },
    )
    .await;

    let owner = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    // ---- the machine's side, started **first**, which is the order `kax ps` meets: a daemon
    // that has been up for a while, and a CLI that starts, authenticates and asks. Starting it
    // first is also what makes the grant fetch below a real one — the grants are already rows in
    // the relay's registry when the client asks for them, rather than arriving as a live push the
    // client happened to be in the room for.
    let host = TestHost::new(vec![summary(SESSION)]);
    *host.echo.lock().expect("echo") = Some(
        kax_protocol::generated::DaemonEvent::SessionListResult(SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: vec![summary("s-listed-over-the-real-relay")],
        }),
    );
    let fence_dir = common::TempDir::new_public("live-ps-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-ps",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-ps".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let receiver = ObservedPeer::default();
    if desktop {
        forwarder_options.peer_factory = Some(Arc::new(receiver.clone()));
    }
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // ---- the human's side: the transport under test, pinned to the machine's real key.
    let mut options = RelayTransportClientOptions::new(
        relay.http_url(),
        MACHINE,
        RelayIdentity {
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
    );
    options.pinned_machine_public_key = Some(machine.public_key.clone());
    options.log = Some(Arc::new(|line: &str| eprintln!("client: {line}")));
    options.relay_only = relay_only;
    let sender = ObservedPeer::default();
    if desktop {
        options.peer_factory = Some(Arc::new(sender.clone()));
    }
    let client = RelayTransportClient::new(options);
    let events: Arc<Mutex<Vec<kax_protocol::generated::DaemonEvent>>> =
        Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&events);
    let _subscription = client.on_event(Arc::new(move |event| {
        seen.lock().expect("events mutex").push(event.clone());
    }));
    client
        .connect()
        .await
        .expect("the transport connects to the real relay");

    // The machine key crossed the relay — as a row this client read back from
    // `GET /machines/m-1/keys`, boxed to its own identity — and survived the pin. Waited for rather
    // than asserted outright because the uplink publishes its grants asynchronously after `start`,
    // and a `session.list` sent before the key lands is dropped by design.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !client.has_machine_key() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine key grant never reached this client through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    if desktop {
        use kax_transport::session_transport::TransportMode;
        assert_eq!(client.transport_info().relay_only, relay_only);
        if relay_only {
            tokio::time::sleep(Duration::from_secs(2)).await;
            assert_eq!(client.transport_info().mode, TransportMode::Relay);
        } else {
            tokio::time::timeout(Duration::from_secs(12), async {
                while client.transport_info().mode != TransportMode::P2p {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("the desktop client negotiated the local data channel");
        }
    }
    // ---- what `kax ps` sends, and what it prints.
    client.send(&kax_protocol::generated::ClientCommand::SessionList(
        kax_protocol::generated::SessionList {
            r#type: kax_protocol::generated::SessionList::TYPE.to_owned(),
        },
    ));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let listed = loop {
        let found = events
            .lock()
            .expect("events mutex")
            .iter()
            .find_map(|event| match event {
                kax_protocol::generated::DaemonEvent::SessionListResult(result) => {
                    Some(result.clone())
                }
                _ => None,
            });
        if let Some(found) = found {
            break found;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no session.list.result arrived; {} events so far",
            events.lock().expect("events mutex").len()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(
        listed
            .sessions
            .iter()
            .map(|s| s.session_id.clone())
            .collect::<Vec<_>>(),
        vec!["s-listed-over-the-real-relay".to_owned()],
        "the reply this client decrypted is the one the daemon sent"
    );
    // The daemon saw it as the relay-stamped owner, which is what a share role would be enforced
    // against.
    assert_eq!(
        host.connection_ids(),
        vec![format!("relay:{MACHINE}:{OWNER}")]
    );

    if desktop {
        use kax_transport::session_transport::TransportMode;
        assert_eq!(
            receiver.messages.load(std::sync::atomic::Ordering::SeqCst),
            usize::from(!relay_only)
        );
        if relay_only {
            assert!(
                sender.peers.lock().unwrap().is_empty(),
                "no host ICE without TURN"
            );
        } else {
            let old = receiver.peers.lock().unwrap()[0].clone();
            old.close().await;
            tokio::time::timeout(Duration::from_secs(15), async {
                while receiver.peers.lock().unwrap().len() < 2
                    || client.transport_info().mode != TransportMode::P2p
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("a new offer after the answerer closes");
            use kax_protocol::generated::{ClientCommand, SessionAttach, SessionRoundsCmd};
            client.send(&ClientCommand::SessionAttach(SessionAttach {
                from_seq: 0,
                session_id: SESSION.into(),
                r#type: SessionAttach::TYPE.into(),
            }));
            tokio::time::timeout(Duration::from_secs(6), async {
                while !host
                    .commands()
                    .iter()
                    .any(|cmd| matches!(cmd, ClientCommand::SessionAttach(_)))
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("relay-stamped attach");
            assert_eq!(
                receiver.messages.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "attach used the socket"
            );
            // The relay-stamped attach unlocks read requests over the new peer
            // only once the daemon's encrypted admission has reached the client.
            tokio::time::timeout(Duration::from_secs(6), async {
                while receiver.messages.load(std::sync::atomic::Ordering::SeqCst) == 1 {
                    client.send(&ClientCommand::SessionRoundsCmd(SessionRoundsCmd {
                        session_id: SESSION.into(),
                        machine_id: MACHINE.into(),
                        cursor: None,
                        round_id: None,
                        request_id: uuid::Uuid::new_v4().to_string(),
                        r#type: SessionRoundsCmd::TYPE.into(),
                    }));
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .expect("session read on the reopened channel");
        }
    }
    forwarder.stop().await;
    client.close().await;
    assert_eq!(
        client.transport_info().mode,
        kax_transport::session_transport::TransportMode::Relay
    );
    kax_archive::revoke_writer_lease(MACHINE);
}

// ---------------------------------------------------------------------------------------------
// One human, two machines: issue #180, against the real relay
// ---------------------------------------------------------------------------------------------

/// **The two-device case end to end: the relay stores one grant per device and both open.**
///
/// The stub-relay cases in `tests/grants.rs` establish what the forwarder *emits*. They cannot
/// establish that the relay keeps the two boxes apart, and that is exactly where the bug could
/// reappear: `KeyGrant`'s primary key carries `granteeDeviceId`, and until PR #182 nothing wrote
/// it — so two per-device grants for one user would have landed on one row, the second silently
/// replacing the first, and one of the human's two machines would be dark again with nothing
/// anywhere saying so.
///
/// So this reads `GET /machines/{id}/keys` off the running binary and asserts on the rows it
/// serves: two per scope, each stamped with the device it is addressed to, each opened by that
/// device's own secret key and by no other. The grant fetch is the same route a real client uses,
/// and the relay answers it for the *user* — it cannot tell which device is asking — which is why
/// finding one's own is a matter of trying the box rather than of naming oneself.
#[tokio::test]
async fn both_of_an_owners_devices_get_an_openable_grant_from_the_real_relay() {
    let binary =
        relay_or_skip!("both_of_an_owners_devices_get_an_openable_grant_from_the_real_relay");
    let relay = Relay::start(&binary, "live-devices").await;

    // Two `kax login`s by one person, each with a keypair the other has never seen.
    let laptop = generate_signing_key_pair();
    let desktop = generate_signing_key_pair();

    let host = TestHost::new(vec![summary(SESSION)]);
    let machine = generate_signing_key_pair();
    let fence_dir = common::TempDir::new_public("live-devices-fence");
    let keys = Arc::new(SessionKeyStore::new());

    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-devices",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: laptop.public_key.clone(),
                secret_key: laptop.secret_key.clone(),
            },
            second_device: Some((OWNER_SECOND_DEVICE.to_owned(), desktop.public_key.clone())),
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-devices".to_owned()),
    });
    options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // The grants cross the socket after `start` returns, so poll the relay's own view of them
    // rather than sleeping. Four is the whole set: two scopes times two devices.
    //
    // A *bounded* number of polls, spaced, rather than a tight loop against a deadline. The route
    // is rate limited, and a tight loop that never reaches four spends its budget and then fails
    // with `429` — which is a real failure reported as the wrong one, and would have made the
    // mutation check for this test read as a rate-limit bug rather than as a missing grant.
    let bearer = token(&relay.key, &relay.kid, "user", OWNER);
    let url = format!("{}/machines/{MACHINE}/keys", relay.http_url());
    let mut stored: Vec<KeyGrant> = Vec::new();
    for _ in 0..24 {
        let response = loopback_get(&url, &bearer)
            .await
            .expect("the grant route answers");
        assert_eq!(response.status, 200, "GET /machines/{MACHINE}/keys");
        stored = serde_json::from_slice(&response.body).expect("the relay serves a grant list");
        if stored.len() >= 4 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    for scope in [FrameScope::Machine, FrameScope::Session] {
        let mut addressed: Vec<&KeyGrant> =
            stored.iter().filter(|grant| grant.scope == scope).collect();
        addressed.sort_by(|a, b| a.grantee_device_id.cmp(&b.grantee_device_id));
        let devices: Vec<Option<&str>> = addressed
            .iter()
            .map(|grant| grant.grantee_device_id.as_deref())
            .collect();
        assert_eq!(
            devices,
            vec![Some(OWNER_SECOND_DEVICE), Some(OWNER_FIRST_DEVICE)],
            "the relay must hold one {scope:?} grant per live device, sorted here by device id. \
             One row means the second write replaced the first and one of this human's machines \
             can decrypt nothing -- issue #180."
        );
        // Sorted by device id, and "d-desktop" < "d-laptop".
        let (desktop_grant, laptop_grant) = (addressed[0], addressed[1]);
        assert_eq!(laptop_grant.grantee_user_id, OWNER);
        assert_eq!(laptop_grant.sender_public_key, machine.public_key);

        let by_laptop = common::open_grant(laptop_grant, &laptop.secret_key)
            .expect("the first machine opens the grant addressed to its device");
        let by_desktop =
            common::open_grant(desktop_grant, &desktop.secret_key).unwrap_or_else(|| {
                panic!("the second machine could not open the {scope:?} grant addressed to it")
            });
        assert_eq!(
            by_laptop, by_desktop,
            "both devices recover the same scope key"
        );
        if scope == FrameScope::Session {
            assert_eq!(
                by_laptop,
                keys.get(SESSION).expect("the daemon holds the session key"),
                "and it is the key the daemon actually sealed the session with"
            );
        }

        // The negative half: two genuinely distinct boxes, not one readable by both.
        assert!(
            common::open_grant(laptop_grant, &desktop.secret_key).is_none(),
            "the second machine opened the first's {scope:?} grant"
        );
        assert!(
            common::open_grant(desktop_grant, &laptop.secret_key).is_none(),
            "the first machine opened the second's {scope:?} grant"
        );
    }

    forwarder.stop().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

// ---------------------------------------------------------------------------------------------
// #183: `kax attach`, then the first `session.input`
// ---------------------------------------------------------------------------------------------

/// **The reproduction for issue #183**, with the real relay in the loop because the drop is the
/// relay's.
///
/// `kax attach` sends, in this order and with nothing awaited between them: `client.hello`,
/// `session.attach`, then whatever the user types as `session.input`. The last two are
/// **session-scoped**, and the relay forwards a session-scoped frame only from a client that is in
/// that session's room (`server.go`'s `onUserFrame`: `if !s.hub.in(conn, frame.Room(…)) return`).
/// The room is joined inside the task `send(SessionAttach)` spawns — so a session-scoped command
/// sent before that join completes is discarded by the relay with no line anywhere: not on the
/// client, which believes it sent, and not on the daemon, which never saw it.
///
/// The test asserts the property the user is entitled to — *the first input reaches the daemon* —
/// rather than the mechanism, so it stays honest if the fix moves.
#[tokio::test]
async fn the_first_input_after_an_attach_reaches_the_daemon() {
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{ClientCommand, ClientHello, SessionAttach, SessionInput};
    use kax_transport::session_transport::SessionTransport as _;

    let binary = relay_or_skip!("the_first_input_after_an_attach_reaches_the_daemon");
    let relay = Relay::start(&binary, "live-attach").await;

    let owner = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    // ---- the machine's side: a daemon that has been up a while, holding the session.
    let host = TestHost::new(vec![summary(SESSION)]);
    let fence_dir = common::TempDir::new_public("live-attach-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-attach",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            // One device: this case is about a room join, and the pre-#180 owner shape keeps it
            // that way.
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-attach".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // The daemon "has been up a while" only once it has minted the session key and published its
    // grant, so wait for that before the human connects. See the note on the next wait for why the
    // order matters.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while keys.get(SESSION).is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine never minted the session key"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // ---- the human's side: exactly what `kax attach` builds.
    let mut options = RelayTransportClientOptions::new(
        relay.http_url(),
        MACHINE,
        RelayIdentity {
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
    );
    options.log = Some(Arc::new(|line: &str| eprintln!("client: {line}")));
    let client = RelayTransportClient::new(options);
    client
        .connect()
        .await
        .expect("the transport connects to the real relay");

    // The session key really is in hand before a byte of input is sent, which is what makes this a
    // test of the *room* race and not of a key still in flight: `session_client.rs` sends the attach
    // the moment `connect()` returns, and `connect()` awaits the grant fetch.
    //
    // **The client's** copy of it, and that is only guaranteed by the ordering above: the machine
    // created and published the session grant before the client connected, so `connect()`'s
    // `GET /machines/:id/keys` returns it. Connecting first - as this test once did - races the
    // publish: the grant is pushed to the client's user room, a push that lands before the client
    // joined that room reaches nobody (the relay logs "a targeted payload found no recipient"),
    // and the client drops the input for want of a key. That is a different failure from #183's,
    // and it turned this test red on Windows (run 36038672254). That race is a product bug in its
    // own right, tracked as #798.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !client.has_machine_key() || !client.has_session_key(SESSION) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the grants never reached this client through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // ---- `session_client.rs::drive`, in its order, with nothing awaited between the sends.
    client.send(&ClientCommand::ClientHello(ClientHello {
        name: "cli".to_owned(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
        r#type: ClientHello::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
    }));
    client.send(&ClientCommand::SessionAttach(SessionAttach {
        from_seq: 0,
        session_id: SESSION.to_owned(),
        r#type: SessionAttach::TYPE.to_owned(),
    }));
    client.send(&ClientCommand::SessionInput(SessionInput {
        client_msg_id: format!("{OWNER}-0"),
        session_id: SESSION.to_owned(),
        text: "the first thing the user types".to_owned(),
        r#type: SessionInput::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    }));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let commands = host.commands();
        if commands
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionInput(_)))
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the first session.input after an attach never reached the daemon; it saw {:?}",
            commands
                .iter()
                .map(|command| serde_json::to_value(command)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("type")
                            .and_then(|kind| kind.as_str())
                            .map(str::to_owned)
                    })
                    .unwrap_or_default())
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    forwarder.stop().await;
    client.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

/// **The reproduction for issue #181**, against the real relay, because every part of the failure
/// is the relay's: the room it will not let an unattached client into, the frames it drops from
/// outside that room, and the registry it authorizes a `session.join` against.
///
/// `kax spawn --machine other` sends `session.spawn` under the **machine** scope, which works,
/// and then types into a session whose id it was never told and whose room it therefore never
/// joined. The relay discards every one of those `session.input` frames — `onUserFrame` is
/// `if !s.hub.in(conn, frame.Room(…)) { return }`, a bare drop with no ack and no log — so the
/// terminal looked like it was driving a session while delivering nothing.
///
/// What crosses the wire here:
///
/// ```text
///   client  --frame{sealed session.spawn, machine scope}--> relay --frame{+senderUserId}--> machine
///   machine --uplink.session.upsert-->                      relay  (so the join below is authorizable)
///   machine --uplink.key.grant(session)-->                  relay --key.grant--> client
///   machine --frame{sealed lifecycle, targetUserId}-->      relay --frame--> client   (#181)
///   client  --room{session.join}-->                         relay  (real authorization)
///   client  --frame{sealed session.input}-->                relay --frame--> machine
/// ```
///
/// The assertion is the property the user is entitled to — **what the spawning terminal types
/// reaches the daemon** — rather than the mechanism, so it stays honest if the design moves. Its
/// own negative control is in the same run: the input has to name the session the *daemon* created,
/// an id nothing but the mirrored lifecycle could have told this client.
///
/// The client's few lines of policy are hand-rolled here for the reason
/// `the_first_input_after_an_attach_reaches_the_daemon` hand-rolls `kax attach`'s: `run_session`
/// lives in `kax-cli`, which depends on this crate, so a test here cannot call it. Those lines
/// are fenced separately in `kax-cli/src/verbs/session_client.rs`.
#[tokio::test]
async fn what_the_spawning_terminal_types_reaches_the_daemon() {
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, SessionAttach, SessionInput, SessionLifecycle,
        SessionLifecycleChange, SessionSpawn, SpawnArgs, Vendor,
    };
    use kax_transport::session_transport::SessionTransport as _;

    /// The session the "daemon" below creates in answer to the spawn. Deliberately **not** the
    /// fixture's `s-1`: a client that adopted an id it already knew would still be able to type
    /// into it, and the test would pass on a fix that does not exist.
    const SPAWNED: &str = "s-spawned-over-the-real-relay";
    const REQUEST: &str = "spawn-live-181";

    let binary = relay_or_skip!("what_the_spawning_terminal_types_reaches_the_daemon");
    let relay = Relay::start(&binary, "live-spawn").await;

    let owner = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    // ---- the machine's side. It starts with no sessions at all, which is what makes the id below
    // learnable only from the spawn's answer.
    let host = TestHost::new(vec![]);
    let fence_dir = common::TempDir::new_public("live-spawn-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-spawn",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-spawn".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // ---- the human's side: the transport `kax spawn --machine` builds.
    let mut options = RelayTransportClientOptions::new(
        relay.http_url(),
        MACHINE,
        RelayIdentity {
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
    );
    options.log = Some(Arc::new(|line: &str| eprintln!("client: {line}")));
    let client = RelayTransportClient::new(options);

    // `session_client::run_session`'s handler, in the lines that matter: adopt the session this
    // run's `requestId` names, attach to it, and only then send what the user typed.
    let driver = Arc::clone(&client);
    let attached: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let adopted = Arc::clone(&attached);
    let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
        let DaemonEvent::SessionLifecycle(lifecycle) = event else {
            return;
        };
        if lifecycle.change != SessionLifecycleChange::Created
            || lifecycle.request_id.as_deref() != Some(REQUEST)
        {
            return;
        }
        let mut seen = adopted.lock().expect("adopted mutex");
        if seen.is_some() {
            return;
        }
        *seen = Some(lifecycle.session_id.clone());
        driver.send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: lifecycle.session_id.clone(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
        driver.send(&ClientCommand::SessionInput(SessionInput {
            client_msg_id: format!("{OWNER}-0"),
            session_id: lifecycle.session_id.clone(),
            text: "what the spawning terminal typed".to_owned(),
            r#type: SessionInput::TYPE.to_owned(),
            user_id: OWNER.to_owned(),
            mentions: vec![],
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        }));
    }));
    client
        .connect()
        .await
        .expect("the transport connects to the real relay");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !client.has_machine_key() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine key grant never reached this client through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    client.send(&ClientCommand::ClientHello(ClientHello {
        name: "cli".to_owned(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
        r#type: ClientHello::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
    }));
    client.send(&ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some("C:/work".to_owned()),
        machine_id: "cli".to_owned(),
        request_id: Some(REQUEST.to_owned()),
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: Vendor::Claude,
    }));

    // ---- the daemon's half of a spawn: the session exists, and its creation is broadcast with the
    // `requestId` the caller asked under. `SessionManager::spawn` → `emit_lifecycle`.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if host
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionSpawn(_)))
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the session.spawn never reached the daemon through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    host.sessions
        .lock()
        .expect("sessions mutex")
        .push(summary(SPAWNED));
    host.broadcast(&DaemonEvent::SessionLifecycle(SessionLifecycle {
        change: SessionLifecycleChange::Created,
        request_id: Some(REQUEST.to_owned()),
        session_id: SPAWNED.to_owned(),
        summary: summary(SPAWNED),
        r#type: SessionLifecycle::TYPE.to_owned(),
    }));

    // ---- the property.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let delivered = host
            .commands()
            .into_iter()
            .find_map(|command| match command {
                ClientCommand::SessionInput(input) => Some(input),
                _ => None,
            });
        if let Some(input) = delivered {
            assert_eq!(
                input.session_id, SPAWNED,
                "the input must name the session the daemon created, which nothing but the \
                 spawn's own answer could have told this client"
            );
            assert_eq!(input.text, "what the spawning terminal typed");
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the spawning terminal's input never reached the daemon. It adopted {:?}; the daemon \
             saw {:?}",
            attached.lock().expect("adopted mutex").clone(),
            host.commands()
                .iter()
                .map(|command| serde_json::to_value(command)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("type")
                            .and_then(|kind| kind.as_str())
                            .map(str::to_owned)
                    })
                    .unwrap_or_default())
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    forwarder.stop().await;
    client.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

/// **A spawn that closes the moment it adopts still delivers what it was given.**
///
/// The measured case, from a real two-machine relay: `echo prompt | kax spawn --machine other`.
/// stdin is already at EOF by the time the session exists, so the run adopts, flushes the prompt and
/// returns inside the same millisecond — and `run_session`'s `finally` closes the transport. The
/// prompt is in the join gate at that moment, because `session.attach` opens the gate synchronously
/// and only the spawned join task can drain it, so a close that tore the connection down discarded
/// it. The run then exited **0**, having delivered nothing: a false success, which is worse than the
/// refusal it replaced.
///
/// The same property as `what_the_spawning_terminal_types_reaches_the_daemon`, then, but with the
/// close racing the join instead of a terminal politely staying open. The close is issued from inside
/// the event handler, immediately after the two sends, so it is queued before the join can settle —
/// which is precisely the ordering a piped run produces.
#[tokio::test]
async fn a_spawn_that_closes_as_soon_as_it_adopts_still_delivers_its_prompt() {
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, SessionAttach, SessionInput, SessionLifecycle,
        SessionLifecycleChange, SessionSpawn, SpawnArgs, Vendor,
    };
    use kax_transport::session_transport::SessionTransport as _;

    const SPAWNED: &str = "s-spawned-then-closed";
    const REQUEST: &str = "spawn-live-pipe";

    let binary =
        relay_or_skip!("a_spawn_that_closes_as_soon_as_it_adopts_still_delivers_its_prompt");
    let relay = Relay::start(&binary, "live-spawn-pipe").await;

    let owner = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    let host = TestHost::new(vec![]);
    let fence_dir = common::TempDir::new_public("live-spawn-pipe-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-spawn-pipe",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-spawn-pipe".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    let mut options = RelayTransportClientOptions::new(
        relay.http_url(),
        MACHINE,
        RelayIdentity {
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
    );
    options.log = Some(Arc::new(|line: &str| eprintln!("client: {line}")));
    let client = RelayTransportClient::new(options);

    // `run_session`'s closed-pipe path: adopt, attach, flush the buffered line — and then return,
    // which closes the transport. The close is spawned rather than awaited because the handler is
    // synchronous, and queued from here it lands ahead of the join's own completion.
    let driver = Arc::clone(&client);
    // `notify_one`, not `notify_waiters`: the waiter below is constructed after the lifecycle is
    // broadcast, so a close that finishes first must leave a permit behind rather than shout into an
    // empty room. (Raised by an independent review.)
    let closed = Arc::new(tokio::sync::Notify::new());
    let closed_signal = Arc::clone(&closed);
    let attached: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let adopted = Arc::clone(&attached);
    let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
        let DaemonEvent::SessionLifecycle(lifecycle) = event else {
            return;
        };
        if lifecycle.change != SessionLifecycleChange::Created
            || lifecycle.request_id.as_deref() != Some(REQUEST)
        {
            return;
        }
        let mut seen = adopted.lock().expect("adopted mutex");
        if seen.is_some() {
            return;
        }
        *seen = Some(lifecycle.session_id.clone());
        driver.send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: lifecycle.session_id.clone(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
        driver.send(&ClientCommand::SessionInput(SessionInput {
            client_msg_id: format!("{OWNER}-0"),
            session_id: lifecycle.session_id.clone(),
            text: "what the piped terminal typed".to_owned(),
            r#type: SessionInput::TYPE.to_owned(),
            user_id: OWNER.to_owned(),
            mentions: vec![],
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        }));
        // **The precondition, asserted rather than hoped for.** `send(SessionAttach)` opens the gate
        // synchronously and the `session.input` above was put into it on this same stack, with no
        // await in between — so the prompt is held *now*, and the close spawned below is therefore
        // racing a join that has not settled. Without this the test could pass on a relay that acked
        // the join first, which would make it pass against the old code too. (Raised by an
        // independent review.)
        assert!(
            driver.held_frame_count() > 0,
            "the join gate must still be holding the prompt when close is issued, or this test is \
             not exercising the drain"
        );
        let closer = Arc::clone(&driver);
        let done = Arc::clone(&closed_signal);
        tokio::spawn(async move {
            closer.close().await;
            done.notify_one();
        });
    }));
    client
        .connect()
        .await
        .expect("the transport connects to the real relay");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !client.has_machine_key() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine key grant never reached this client through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    client.send(&ClientCommand::ClientHello(ClientHello {
        name: "cli".to_owned(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
        r#type: ClientHello::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
    }));
    client.send(&ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some("C:/work".to_owned()),
        machine_id: "cli".to_owned(),
        request_id: Some(REQUEST.to_owned()),
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: Vendor::Claude,
    }));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if host
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionSpawn(_)))
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the session.spawn never reached the daemon through the real relay"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    host.sessions
        .lock()
        .expect("sessions mutex")
        .push(summary(SPAWNED));
    host.broadcast(&DaemonEvent::SessionLifecycle(SessionLifecycle {
        change: SessionLifecycleChange::Created,
        request_id: Some(REQUEST.to_owned()),
        session_id: SPAWNED.to_owned(),
        summary: summary(SPAWNED),
        r#type: SessionLifecycle::TYPE.to_owned(),
    }));

    // The close has to have happened for this to be a test of anything: without it the input would
    // be delivered by the ordinary path and the gate would never be asked to survive a teardown.
    tokio::time::timeout(Duration::from_secs(20), closed.notified())
        .await
        .expect("the transport must actually close");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let delivered = host
            .commands()
            .into_iter()
            .find_map(|command| match command {
                ClientCommand::SessionInput(input) => Some(input),
                _ => None,
            });
        if let Some(input) = delivered {
            assert_eq!(input.session_id, SPAWNED);
            assert_eq!(input.text, "what the piped terminal typed");
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the piped prompt never reached the daemon: the close discarded what the join gate was \
             holding. It adopted {:?}; the daemon saw {:?}",
            attached.lock().expect("adopted mutex").clone(),
            host.commands()
                .iter()
                .map(|command| serde_json::to_value(command)
                    .ok()
                    .and_then(|value| {
                        value.get("type").and_then(|kind| kind.as_str()).map(str::to_owned)
                    })
                    .unwrap_or_default())
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    forwarder.stop().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

// ------------------------------------------------------------------ two machines, one client (5b)

/// This case's own two machines. **Not** the shared `MACHINE`: `revoke_writer_lease` is keyed by
/// machine id and this binary runs its tests concurrently, so borrowing `m-1` would let this case
/// revoke another's lease. (Raised by an independent review.)
const MM_A: &str = "mm-a";
const MM_B: &str = "mm-b";
const SESSION_A: &str = "s-on-machine-a";
const SESSION_B: &str = "s-on-machine-b";

/// Two machines owned by the same human. Its own fixture rather than a wider [`FIXTURE`], because a
/// machine added to the shared one is added to every case in this file — including those whose whole
/// point is that a stranger sees nothing.
const TWO_MACHINE_FIXTURE: &str = r#"{
  "machines": [
    { "id": "mm-a", "ownerUserId": "u-owner" },
    { "id": "mm-b", "ownerUserId": "u-owner" }
  ],
  "sessions": [
    { "id": "s-on-machine-a", "machineId": "mm-a" },
    { "id": "s-on-machine-b", "machineId": "mm-b" }
  ],
  "shares": [],
  "users": [{ "id": "u-owner", "displayName": "Owner" }]
}"#;

/// One pooled client, with every command the pool hands it recorded first.
///
/// The routing claims are about **hand-off**, and a receive-side assertion cannot see it: the relay
/// refuses a session-scoped frame from a client that is not in that room, so a pool that broadcast
/// instead of routing would leave the wrong daemon empty-handed anyway and a receive-only test would
/// pass. Measured — mutating the routing arm to broadcast left the first draft of this test green.
///
/// A log-scraping assertion replaced that and was no better: logging is not a behavioural contract,
/// and an implementation that enqueued the frame without naming it would slip through. This records
/// the command itself, synchronously, on the way past. (Both raised by an independent review.)
struct Recording {
    inner: Arc<dyn kax_transport::session_transport::SessionTransport>,
    machine: String,
    handed: Arc<Mutex<Vec<(String, kax_protocol::generated::ClientCommand)>>>,
}

impl kax_transport::session_transport::SessionTransport for Recording {
    fn try_send_spawn(&self, command: &kax_protocol::generated::ClientCommand) -> bool {
        self.handed
            .lock()
            .expect("handed mutex")
            .push((self.machine.clone(), command.clone()));
        self.inner.try_send_spawn(command)
    }

    fn connect(
        &self,
    ) -> kax_transport::session_transport::BoxFuture<'_, Result<(), kax_transport::ClientError>>
    {
        self.inner.connect()
    }

    fn send(&self, command: &kax_protocol::generated::ClientCommand) {
        self.handed
            .lock()
            .expect("handed mutex")
            .push((self.machine.clone(), command.clone()));
        self.inner.send(command);
    }

    fn on_event(
        &self,
        handler: kax_transport::host::EventHandler,
    ) -> kax_transport::host::Subscription {
        self.inner.on_event(handler)
    }

    fn close(&self) -> kax_transport::session_transport::BoxFuture<'_, ()> {
        self.inner.close()
    }

    fn on_close(
        &self,
        handler: kax_transport::session_transport::CloseHandler,
    ) -> kax_transport::host::Subscription {
        self.inner.on_close(handler)
    }

    fn transport_info(&self) -> kax_transport::session_transport::TransportInfo {
        self.inner.transport_info()
    }

    fn send_binary(
        &self,
        header: &kax_protocol::generated::BinaryFrameHeader,
        payload: &[u8],
    ) -> bool {
        self.inner.send_binary(header, payload)
    }

    fn on_binary(
        &self,
        handler: kax_transport::session_transport::BinaryHandler,
    ) -> Option<kax_transport::host::Subscription> {
        self.inner.on_binary(handler)
    }

    /// Delegated rather than defaulted: the pool reads this to decide whether adopting a session must
    /// be followed by an attach, and a decorator that answered `false` for the relay would quietly
    /// switch off the very behaviour #181 added.
    fn session_events_require_attach(&self) -> bool {
        self.inner.session_events_require_attach()
    }

    /// Delegated for the same reason: a decorator that answered this differently from its inner
    /// transport would tell a caller a session scope was ready when the thing that has to seal the
    /// frame says otherwise.
    fn session_scope_ready(&self, session_id: &str) -> bool {
        self.inner.session_scope_ready(session_id)
    }

    fn can_receive_binary(&self) -> Option<bool> {
        self.inner.can_receive_binary()
    }
}

/// One machine's uplink against the live relay: a `TestHost` that answers `session.list` with the one
/// session it owns, and a `RelayForwarder` authenticating as `machine_id`.
async fn start_machine(
    relay: &Relay,
    machine_id: &str,
    session_id: &str,
    owner: &SigningKeyPairB64,
) -> (
    RelayForwarder,
    Arc<TestHost>,
    SigningKeyPairB64,
    common::TempDir,
) {
    let identity = generate_signing_key_pair();
    // Both machines use C:/work, with distinct daemon folder registrations.
    let mut row = summary(session_id);
    row.machine_id = machine_id.to_owned();
    row.project_id = Some(format!("folder-{machine_id}"));
    let host = TestHost::new(vec![row.clone()]);
    *host.echo.lock().expect("echo") = Some(
        kax_protocol::generated::DaemonEvent::SessionListResult(SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: vec![row],
        }),
    );
    let fence_dir = common::TempDir::new_public(&format!("live-two-{machine_id}-fence"));
    let keys = Arc::new(SessionKeyStore::new());
    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        format!("binding-live-two-{machine_id}"),
        MachineIdentity {
            machine_id: machine_id.to_owned(),
            public_key: identity.public_key.clone(),
            secret_key: identity.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: machine_id.to_owned(),
            machine_public_key: identity.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some(format!("w-live-two-{machine_id}")),
    });
    let tag = machine_id.to_owned();
    options.log = Some(Arc::new(move |line: &str| {
        eprintln!("forwarder[{tag}]: {line}")
    }));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");
    (forwarder, host, identity, fence_dir)
}

/// **The two-machine end-to-end `DESIGN.md` §5b claims and this repo did not have.**
///
/// The claim was "a two-machine in-process relay e2e proves merged rosters, per-machine command
/// routing, and machine removal/prune". The plan specified it as `multi-machine.e2e.test.ts`; that
/// file died with `packages/cli/` and nothing replaced it, so every "multi-machine" test in the
/// workspace simulated N machines inside one process — `MultiMachineTransport`'s own suite pools two
/// `FakeTransport`s that never open a socket. What was left unproven is exactly the part fakes cannot
/// reach: that a *relay* files two uplinks separately and hands each one only its own traffic.
///
/// So: one real relay binary, **two** real `RelayForwarder`s under different machine identities, and
/// one `MultiMachineTransport` pooling a real `RelayTransportClient` per machine. The four assertions
/// are the plan's, in its order.
///
/// Attribution is read from [`MultiMachineTransport::on_machine_event`]'s first argument and never
/// from a summary's own `machineId`, because `kax spawn` puts the literal `"cli"` in that field —
/// reading it is issue #177's empty roster.
#[tokio::test]
async fn one_client_drives_two_machines_through_the_real_relay() {
    use kax_forwarder::multi_machine::{MultiMachineTransport, MultiMachineTransportOptions};
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, SessionAttach, SessionInput, SessionList,
        SessionSpawn, SpawnArgs, Vendor,
    };
    use kax_transport::session_transport::SessionTransport as _;
    use std::collections::HashMap;

    let binary = relay_or_skip!("one_client_drives_two_machines_through_the_real_relay");
    let relay = Relay::start_with_fixture(&binary, "live-two", TWO_MACHINE_FIXTURE).await;
    let owner = generate_signing_key_pair();

    // ---- both daemons, up before the client, which is the order a client meets them in.
    let (forwarder_a, host_a, machine_a, _fence_a) =
        start_machine(&relay, MM_A, SESSION_A, &owner).await;
    let (forwarder_b, host_b, machine_b, _fence_b) =
        start_machine(&relay, MM_B, SESSION_B, &owner).await;

    // ---- one client, one pool. The factory is required rather than defaulted: a default would have
    // to invent a relay URL, an identity and an HTTP transport.
    let pinned: HashMap<String, String> = HashMap::from([
        (MM_A.to_owned(), machine_a.public_key.clone()),
        (MM_B.to_owned(), machine_b.public_key.clone()),
    ]);
    // Kept so the test can wait for each member's machine-key grant: a `session.list` sent before it
    // lands is dropped by design, and the pool exposes no per-member handle.
    let clients: Arc<Mutex<HashMap<String, Arc<RelayTransportClient>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let made = Arc::clone(&clients);
    // Every command the pool hands to any member, in order, with the member it was handed to. This is
    // the observable the routing assertions are made against — see [`Recording`].
    let handed: Arc<Mutex<Vec<(String, ClientCommand)>>> = Arc::new(Mutex::new(Vec::new()));
    let handed_sink = Arc::clone(&handed);
    let relay_url = relay.http_url();
    let owner_identity = RelayIdentity {
        user_id: OWNER.to_owned(),
        public_key: owner.public_key.clone(),
        secret_key: owner.secret_key.clone(),
    };
    let rest_key = relay.key.clone();
    let rest_kid = relay.kid.clone();
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions {
        client_factory: Arc::new(move |machine_id: &str| {
            let mut options = RelayTransportClientOptions::new(
                relay_url.clone(),
                machine_id,
                owner_identity.clone(),
                Arc::new(ClientRest {
                    key: rest_key.clone(),
                    kid: rest_kid.clone(),
                    origin: relay_url.clone(),
                    user: OWNER,
                }) as Arc<dyn HttpTransport>,
            );
            options.pinned_machine_public_key = pinned.get(machine_id).cloned();
            let tag = machine_id.to_owned();
            options.log = Some(Arc::new(move |line: &str| {
                eprintln!("client[{tag}]: {line}")
            }));
            let client = RelayTransportClient::new(options);
            made.lock()
                .expect("clients mutex")
                .insert(machine_id.to_owned(), Arc::clone(&client));
            Arc::new(Recording {
                inner: client as Arc<dyn kax_transport::session_transport::SessionTransport>,
                machine: machine_id.to_owned(),
                handed: Arc::clone(&handed_sink),
            }) as Arc<dyn kax_transport::session_transport::SessionTransport>
        }),
        client_hello: Some(ClientHello {
            name: "two-machine-e2e".to_owned(),
            protocol_version: None,
            supported_contribution_kinds: None,
            token: None,
            r#type: ClientHello::TYPE.to_owned(),
            user_id: OWNER.to_owned(),
        }),
        relay_only: false,
        dial_backoff: None,
        now: None,
    });

    // Attribution as the pool reports it, not as any payload claims it.
    let attributed: Arc<Mutex<Vec<(String, DaemonEvent)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&attributed);
    let _subscription = pool.on_machine_event({
        let seen = Arc::clone(&seen);
        move |machine_id: &str, event: &DaemonEvent| {
            seen.lock()
                .expect("events mutex")
                .push((machine_id.to_owned(), event.clone()));
        }
    });

    MultiMachineTransport::add_machine(&pool, MM_A).await;
    MultiMachineTransport::add_machine(&pool, MM_B).await;
    assert_eq!(
        pool.connected_machines(),
        vec![MM_A.to_owned(), MM_B.to_owned()],
        "both machines joined the pool, sorted"
    );
    assert!(
        pool.machine_dial_failures().is_empty(),
        "neither dial failed: {:?}",
        pool.machine_dial_failures()
    );

    // Both grants have to land before a machine-scoped command means anything.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let ready = {
            let held = clients.lock().expect("clients mutex");
            held.len() == 2 && held.values().all(|client| client.has_machine_key())
        };
        if ready {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine key grants never both reached this client"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // ---- 1. the roster merges, and each session is filed under the machine that answered.
    pool.send(&ClientCommand::SessionList(SessionList {
        r#type: SessionList::TYPE.to_owned(),
    }));
    // **Deduplicated inside the wait, not after it.** `add_machine` sends a `session.list` of its own
    // the moment a member's dial completes — the only moment it can, and what `kax ps` depends on —
    // so a machine answers once for that and once for the list above. Waiting on the raw count could
    // therefore finish on two answers from the *same* machine and then fail with B still in flight.
    // (Raised by an independent review.)
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let roster = loop {
        let mut found: Vec<_> = attributed
            .lock()
            .expect("events mutex")
            .iter()
            .filter_map(|(machine, event)| match event {
                DaemonEvent::SessionListResult(result) => Some(
                    result
                        .sessions
                        .iter()
                        .map(|s| {
                            (
                                machine.clone(),
                                s.session_id.clone(),
                                s.cwd.clone(),
                                s.project_id.clone(),
                            )
                        })
                        .collect::<Vec<_>>(),
                ),
                _ => None,
            })
            .flatten()
            .collect();
        found.sort();
        found.dedup();
        if found.len() >= 2 {
            break found;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "only {found:?} arrived; the roster never merged"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(
        roster,
        vec![
            (
                MM_A.into(),
                SESSION_A.into(),
                "C:/work".into(),
                Some("folder-mm-a".into())
            ),
            (
                MM_B.into(),
                SESSION_B.into(),
                "C:/work".into(),
                Some("folder-mm-b".into())
            )
        ],
        "each session must be filed under the machine whose uplink answered for it"
    );

    // ---- 2. a spawn naming B lands on B, and nowhere else.
    let spawn_on_b = ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some("/work".to_owned()),
        machine_id: MM_B.to_owned(),
        request_id: Some("spawn-two-machine".to_owned()),
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: Vendor::Claude,
    });
    pool.send(&spawn_on_b);
    // **Read off the hand-off, which `send` completed before it returned.** Waiting for B to receive
    // it and *then* checking A establishes no ordering between two sockets: under a broadcast, B can
    // arrive first and A a moment later, after the check has already passed. `session.spawn` is
    // machine-scoped, so a broadcast really does reach the wrong host — the receive-side check below
    // is not useless, it is merely racy.
    //
    // This was meant to land with #267 and did not: the script that applied that review aborted
    // between edits, so the helper it added sat unused and the PR described an assertion the diff did
    // not contain. Caught by the resulting dead-code warning.
    assert_eq!(
        handed_to(&handed, MM_B, "session.spawn"),
        1,
        "the spawn must be handed to machine B: {:?}",
        handed_types(&handed)
    );
    assert_eq!(
        handed_to(&handed, MM_A, "session.spawn"),
        0,
        "and never to machine A: {:?}",
        handed_types(&handed)
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let on_b = host_b
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionSpawn(_)));
        if on_b {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the spawn never reached machine B; B saw {:?}",
            command_types(&host_b)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        !host_a
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionSpawn(_))),
        "and machine A must not have seen it: {:?}",
        command_types(&host_a)
    );

    // ---- 3. input for a session on B is handled by B. The attach comes first because the relay
    // forwards a session-scoped frame only from a member of that session's room, which is #181.
    pool.send(&ClientCommand::SessionAttach(SessionAttach {
        from_seq: 0,
        session_id: SESSION_B.to_owned(),
        r#type: SessionAttach::TYPE.to_owned(),
    }));
    pool.send(&ClientCommand::SessionInput(SessionInput {
        client_msg_id: format!("{OWNER}-0"),
        session_id: SESSION_B.to_owned(),
        text: "typed at the machine that is not here".to_owned(),
        r#type: SessionInput::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    }));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let delivered = loop {
        let found = host_b
            .commands()
            .into_iter()
            .find_map(|command| match command {
                ClientCommand::SessionInput(input) => Some(input),
                _ => None,
            });
        if let Some(found) = found {
            break found;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the input never reached machine B; B saw {:?}",
            command_types(&host_b)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(delivered.session_id, SESSION_B);
    assert_eq!(delivered.text, "typed at the machine that is not here");
    assert!(
        !host_a
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionInput(_))),
        "machine A must not have received another machine's input: {:?}",
        command_types(&host_a)
    );
    // **And the pool must not have *tried*.** The assertion above passes even when the pool
    // broadcasts, because the relay refuses a session-scoped frame from a client that is not in that
    // room — measured, by mutating the routing arm to broadcast and watching this test stay green. So
    // the routing claim is read off the sending side, and from the command itself rather than from a
    // log line: logging is not a behavioural contract. (Both raised by an independent review.)
    assert_eq!(
        for_session(&handed, MM_A, SESSION_B),
        Vec::<String>::new(),
        "machine A was handed commands for machine B's session"
    );
    assert!(
        for_session(&handed, MM_B, SESSION_B)
            .iter()
            .any(|kind| kind == "session.input"),
        "and B was handed the input: {:?}",
        for_session(&handed, MM_B, SESSION_B)
    );

    // ---- 4. removing a machine takes its traffic with it. The pool drops a session-scoped command
    // whose owner it no longer pools rather than broadcasting it — a broadcast here would deliver one
    // machine's input to another, which is the failure the routing table exists to prevent.
    let before = host_b
        .commands()
        .iter()
        .filter(|command| matches!(command, ClientCommand::SessionInput(_)))
        .count();
    pool.remove_machine(MM_B);
    assert_eq!(
        pool.connected_machines(),
        vec![MM_A.to_owned()],
        "only machine A is left in the pool"
    );
    let handed_before = handed.lock().expect("handed mutex").len();
    pool.send(&ClientCommand::SessionInput(SessionInput {
        client_msg_id: format!("{OWNER}-1"),
        session_id: SESSION_B.to_owned(),
        text: "sent after the machine was removed".to_owned(),
        r#type: SessionInput::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    }));
    // **Handed to nobody at all.** A receive-side check cannot tell "dropped" from "broadcast and
    // refused by the relay", so it would pass against a pool that kept a broadcast fallback for a
    // machine it had just removed. `send` is synchronous, so this needs no sleep. (Raised by an
    // independent review.)
    assert_eq!(
        handed.lock().expect("handed mutex").len(),
        handed_before,
        "a command for a removed machine must be handed to no member: {:?}",
        handed_types(&handed)
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        host_b
            .commands()
            .iter()
            .filter(|command| matches!(command, ClientCommand::SessionInput(_)))
            .count(),
        before,
        "a removed machine must receive nothing more"
    );
    assert!(
        !host_a
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionInput(_))),
        "and it must not have been broadcast to the machine that is still pooled: {:?}",
        command_types(&host_a)
    );

    // ---- 5. Retry a project draft after re-adding B to the client pool.
    // No cwd or session id identifies the destination. The project belongs
    // to B, even though A still advertises the very same working directory.
    let (machine, _, _, project) = &roster[1];
    let draft: ClientCommand = serde_json::from_value(serde_json::json!({
        "type":"session.spawn", "requestId":"retry-project", "machineId":machine,
        "vendor":"codex", "target":{"kind":"project","projectId":project},
        "args":{"orgProjectId":"org","checkoutId":"second"}
    }))
    .unwrap();
    let before_a = handed_to(&handed, MM_A, "session.spawn");
    let before_b = handed_to(&handed, MM_B, "session.spawn");
    assert!(!pool.dispatch_spawn(&draft));
    assert_eq!(handed_to(&handed, MM_A, "session.spawn"), before_a);
    assert_eq!(handed_to(&handed, MM_B, "session.spawn"), before_b);
    clients.lock().unwrap().remove(MM_B);
    pool.add_machine(MM_B).await;
    assert!(pool.machine_dial_failures().is_empty());
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !clients.lock().unwrap()[MM_B].has_machine_key() {
        assert!(tokio::time::Instant::now() < deadline, "missing B grant");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(pool.dispatch_spawn(&draft));
    assert_eq!(handed_to(&handed, MM_A, "session.spawn"), before_a);
    assert_eq!(handed_to(&handed, MM_B, "session.spawn"), before_b + 1);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !host_b.commands().contains(&draft) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "B did not receive the complete project target: {:?}",
            host_b.commands()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!host_a.commands().contains(&draft));

    pool.close().await;
    forwarder_a.stop().await;
    forwarder_b.stop().await;
    kax_archive::revoke_writer_lease(MM_A);
    kax_archive::revoke_writer_lease(MM_B);
}

/// How many commands of one type the pool handed to one member.
fn handed_to(
    handed: &Arc<Mutex<Vec<(String, kax_protocol::generated::ClientCommand)>>>,
    machine: &str,
    kind: &str,
) -> usize {
    handed
        .lock()
        .expect("handed mutex")
        .iter()
        .filter(|(to, command)| to == machine && type_of(command) == kind)
        .count()
}

/// The types of every command handed to a member naming `session_id` — the observable both routing
/// assertions are made against.
fn for_session(
    handed: &Arc<Mutex<Vec<(String, kax_protocol::generated::ClientCommand)>>>,
    machine: &str,
    session_id: &str,
) -> Vec<String> {
    handed
        .lock()
        .expect("handed mutex")
        .iter()
        .filter(|(to, _)| to == machine)
        .filter_map(|(_, command)| {
            let value = serde_json::to_value(command).ok()?;
            (value.get("sessionId").and_then(|v| v.as_str()) == Some(session_id))
                .then(|| type_of(command))
        })
        .collect()
}

/// Every hand-off, for a failure message that says what actually happened.
fn handed_types(
    handed: &Arc<Mutex<Vec<(String, kax_protocol::generated::ClientCommand)>>>,
) -> Vec<(String, String)> {
    handed
        .lock()
        .expect("handed mutex")
        .iter()
        .map(|(to, command)| (to.clone(), type_of(command)))
        .collect()
}

fn type_of(command: &kax_protocol::generated::ClientCommand) -> String {
    serde_json::to_value(command)
        .ok()
        .and_then(|value| {
            value
                .get("type")
                .and_then(|k| k.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

/// The command types one host saw, for a failure message that says what did arrive.
fn command_types(host: &Arc<TestHost>) -> Vec<String> {
    host.commands()
        .iter()
        .map(|command| {
            serde_json::to_value(command)
                .ok()
                .and_then(|value| {
                    value
                        .get("type")
                        .and_then(|k| k.as_str())
                        .map(str::to_owned)
                })
                .unwrap_or_default()
        })
        .collect()
}

/// **Can a machine's refusal about a session it does not have reach the client that asked?**
///
/// The far end of a silence measured over the real relay: `kax attach` on a session id the relay's
/// registry still lists, but whose machine no longer has it, wrote nothing to either stream and
/// exited 0. The daemon's half is pinned in `kax-daemon`'s `lifecycle` suite — it replies `unknown
/// session <id>` to the asker and broadcasts nothing — so what is left is this leg.
///
/// The fixture lists `s-1` on `m-1` while the host here holds **no** sessions, which is that stale
/// row exactly. The host answers the attach with a session-scoped error, the way `reply_error` does.
///
/// # It does now, and this is what it took
///
/// It used to fail, and the client's own log said the whole thing:
///
/// ```text
/// [kax:relay] dropped a session.attach command for machine=m-1 session=s-1: this client
/// holds no session key yet.
/// ```
///
/// The client discarded its own attach for want of a session key, and the machine publishes a
/// session key only for a session it *has*. So the attach never arrived, the machine never got to
/// say "unknown session", and nothing was ever sent that would produce the grant the client was
/// waiting for. `emit_frame_now` calls a missing key "a race, not a refusal", and for every other
/// command it is right; `session.attach` is the exception twice over, being the request that would
/// *cause* the grant, and the drop was unrecoverable even once a key arrived because `refetch_once`
/// re-fetches grants without resending what it discarded.
///
/// The fix is option 1 of the two this comment used to weigh: `session.attach` falls back to the
/// **machine** key when no session key is held (`relay_transport.rs`'s
/// `MACHINE_KEY_FALLBACK_COMMAND`). A fallback rather than a replacement, so every frame that can
/// still be sealed under the session key is, and encryption scope only - the frame keeps its
/// session scope and `sessionId`, so it routes to the session room and the relay's authorization is
/// untouched.
///
/// What this fixture does **not** establish: `host.echo` supplies one synthetic event with no
/// `request_id` to a single listening client, so it says nothing about whether a real daemon's
/// *targeted* reply survives the forwarder path. (Raised by an independent review of the original.)
#[tokio::test]
async fn a_refusal_about_a_session_the_machine_lacks_still_reaches_the_asker() {
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, EventKind, SessionAttach, SessionEvent,
        SessionEventEvent,
    };
    use kax_transport::session_transport::SessionTransport as _;

    let binary =
        relay_or_skip!("a_refusal_about_a_session_the_machine_lacks_still_reaches_the_asker");
    let relay = Relay::start(&binary, "live-unknown").await;

    let owner = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    // No sessions: the registry row for `s-1` is stale, which is the case under test.
    let host = TestHost::new(vec![]);
    *host.echo.lock().expect("echo") = Some(DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_owned(),
        session_id: SESSION.to_owned(),
        seq: -1,
        ts: "T".to_owned(),
        event: SessionEventEvent {
            kind: EventKind::Error,
            data: Some(serde_json::json!({ "message": format!("unknown session {SESSION}") })),
        },
        request_id: None,
    }));
    let fence_dir = common::TempDir::new_public("live-unknown-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-unknown",
        MachineIdentity {
            machine_id: MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MACHINE.to_owned(),
            machine_public_key: machine.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-unknown".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    let mut options = RelayTransportClientOptions::new(
        relay.http_url(),
        MACHINE,
        RelayIdentity {
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
    );
    options.pinned_machine_public_key = Some(machine.public_key.clone());
    options.log = Some(Arc::new(|line: &str| eprintln!("client: {line}")));
    let client = RelayTransportClient::new(options);
    let seen: Arc<Mutex<Vec<DaemonEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let heard = Arc::clone(&seen);
    let _subscription = client.on_event(Arc::new(move |event| {
        heard.lock().expect("events mutex").push(event.clone());
    }));
    client
        .connect()
        .await
        .expect("the transport connects to the real relay");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !client.has_machine_key() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the machine key grant never arrived"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    client.send(&ClientCommand::ClientHello(ClientHello {
        name: "cli".to_owned(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
        r#type: ClientHello::TYPE.to_owned(),
        user_id: OWNER.to_owned(),
    }));
    client.send(&ClientCommand::SessionAttach(SessionAttach {
        from_seq: 0,
        session_id: SESSION.to_owned(),
        r#type: SessionAttach::TYPE.to_owned(),
    }));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let refusal = seen
            .lock()
            .expect("events mutex")
            .iter()
            .any(|event| match event {
                DaemonEvent::SessionEvent(session_event) => {
                    session_event.event.kind == EventKind::Error
                        && session_event
                            .event
                            .data
                            .as_ref()
                            .and_then(|data| data.get("message"))
                            .and_then(|message| message.as_str())
                            .is_some_and(|message| message.contains("unknown session"))
                }
                _ => false,
            });
        if refusal {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            // **Cleaned up before the assertion, not after it.** Every other case in this file tears
            // down on its way out, which is fine for one that passes; this one is expected to fail
            // when it is run, and a panic here would skip `revoke_writer_lease` and leave a
            // process-global lease registered for `MACHINE` — which the other cases share. (Raised
            // by an independent review.)
            let saw = seen
                .lock()
                .expect("events mutex")
                .iter()
                .map(|event| {
                    serde_json::to_value(event)
                        .ok()
                        .and_then(|v| v.get("type").and_then(|k| k.as_str()).map(str::to_owned))
                        .unwrap_or_default()
                })
                .collect::<Vec<_>>();
            forwarder.stop().await;
            client.close().await;
            kax_archive::revoke_writer_lease(MACHINE);
            panic!("the machine's refusal never reached the asker; it saw {saw:?}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    forwarder.stop().await;
    client.close().await;
    kax_archive::revoke_writer_lease(MACHINE);
}

// ---------------------------------------------------------------------------------------------
// The alpha golden path, as much of it as runs without an account or a vendor (#754)
// ---------------------------------------------------------------------------------------------

/// The golden path's own machine, so that its `revoke_writer_lease` at the end cannot revoke the
/// lease of a concurrently running case on `m-1` (the lease is process-global).
const GOLDEN_MACHINE: &str = "m-golden";

/// The relay's half of the share. **Must agree with [`SharingRest`]**, which is the forwarder's
/// half: the relay admits `u-second` to the machine's rooms from this, and the daemon grants them a
/// role from that. A test that demoted only one of them would be testing a disagreement.
const GOLDEN_FIXTURE: &str = r#"{
  "machines": [{ "id": "m-golden", "ownerUserId": "u-owner", "shared": true }],
  "sessions": [],
  "shares": [{ "machineId": "m-golden", "userId": "u-second", "role": "collaborator" }],
  "users": [
    { "id": "u-owner", "displayName": "Owner" },
    { "id": "u-second", "displayName": "Second" }
  ]
}"#;

/// [`LiveRest`], plus a share: the second human is a `collaborator` on this machine, with a real
/// public key the forwarder can seal their grants to. Everything else is delegated, so this is the
/// same identity service every other case runs against, with one row added.
struct SharingRest {
    inner: LiveRest,
    second_public_key: String,
}

impl std::fmt::Debug for SharingRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharingRest").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl HttpTransport for SharingRest {
    async fn send(&self, request: HttpRequest) -> kax_archive::Result<HttpResponse> {
        if request.url.ends_with("/shares") {
            // The wire type itself, serialised, so this cannot drift from what the relay sends.
            let share = kax_protocol::generated::MachineShareInfo {
                devices: None,
                display_name: "Second".to_owned(),
                machine_id: GOLDEN_MACHINE.to_owned(),
                public_key: self.second_public_key.clone(),
                role: kax_protocol::generated::ShareRole::Collaborator,
                user_id: SECOND.to_owned(),
                upk: None,
            };
            let body = serde_json::to_vec(&[share]).expect("shares serialize");
            return Ok(HttpResponse { status: 200, body });
        }
        self.inner.send(request).await
    }
}

/// **The automated half of the alpha golden path** (EPIC #757 §8; the manual half is
/// `docs/golden-path.md`).
///
/// Everything here is real except the vendor and the identity service: the Go relay, the Rust
/// forwarder, the daemon's `SessionManager` behind the production `ManagerHost`, and on the human
/// side the `RelayTransportClient` that `kax attach` and the desktop app use. The vendor is the
/// daemon's scripted `FakeAdapter`, which raises one real permission request, so the approval path
/// is the manager's own rather than a stub's.
///
/// In order, as the checklist has them:
///
/// - step 8, **spawn**: the owner spawns a Claude session over the relay and learns its id only
///   from the daemon's answer;
/// - steps 11-12, **a second human joins and presence says so**: a collaborator the relay knows
///   about through a share attaches, and the owner receives a `presence` naming them;
/// - step 12, both ways: the daemon lists the collaborator as a viewer, and each human's presence
///   names the other;
/// - step 13, **they send a message**: it reaches the agent, and the owner sees it attributed to
///   them;
/// - step 14, **they approve a tool call**: the agent's permission request reaches the collaborator
///   (by the attach's replay, since it was raised before they joined), exactly their `allow once`
///   reaches the agent with them as the decider, and the owner sees it resolved by them.
///
/// Every attribution is checked against a **forged** `userId` in the collaborator's own commands,
/// so what is proven is that the relay's sender stamp wins, not that the client told the truth.
///
/// Not here, and why: registration, email verification and sign-in need `kax-api` and Postgres
/// (`packages/web/e2e` covers them); enrolment needs the device flow; the invite link is minted and
/// consumed by `kax-api` (its Go tests cover it) - here the share it produces is stated directly;
/// and a daemon restart with a reattach needs a vendor that can resume, which the fake cannot.
#[tokio::test]
async fn golden_path_two_humans_share_one_session_over_the_real_relay() {
    use kax_daemon::testing::{FakeAdapter, FakeAdapterOptions};
    use kax_daemon::NormalizedEvent;
    use kax_forwarder::host::ManagerHost;
    use kax_forwarder::relay_transport::{
        RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
    };
    use kax_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, EventKind, PermissionDecision,
        PermissionDecisionDecision, PermissionDecisionScope, SessionAttach, SessionInput,
        SessionLifecycleChange, SessionSpawn, SpawnArgs, Vendor,
    };
    use kax_transport::session_transport::SessionTransport as _;

    const REQUEST: &str = "spawn-golden-path";
    const TOOL_REQUEST: &str = "r-golden-write";

    let binary = relay_or_skip!("golden_path_two_humans_share_one_session_over_the_real_relay");
    let relay = Relay::start_with_fixture(&binary, "live-golden", GOLDEN_FIXTURE).await;
    // What the second human *claims* to be in every command they send. The relay stamps the real
    // sender over it, and every attribution below must name `SECOND` regardless: a forwarder or
    // daemon that believed the command body would attribute the message and the approval to this.
    const FORGED: &str = "u-forged";

    let owner = generate_signing_key_pair();
    let second = generate_signing_key_pair();
    let machine = generate_signing_key_pair();

    // ---- the machine: a real session manager with the scripted vendor registered as `claude`.
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_owned(),
        scripted: vec![NormalizedEvent::new(
            EventKind::PermissionRequest,
            serde_json::json!({ "requestId": TOOL_REQUEST, "tool": "Write" }),
        )],
        // An agent that closed its stream would have its open question withdrawn before anyone
        // could answer it. See `FakeAdapterOptions::keep_open`.
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<dyn kax_daemon::AgentAdapter>);
    let manager = SessionManager::new(Deps::new(Arc::new(registry)));
    let host = Arc::new(ManagerHost::new(manager.clone(), "binding-live-golden"));

    let workdir = common::TempDir::new_public("live-golden-project");
    let fence_dir = common::TempDir::new_public("live-golden-fence");
    let keys = Arc::new(SessionKeyStore::new());
    let mut forwarder_options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-golden",
        MachineIdentity {
            machine_id: GOLDEN_MACHINE.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::new(SharingRest {
            inner: LiveRest {
                key: relay.key.clone(),
                kid: relay.kid.clone(),
                machine: GOLDEN_MACHINE.to_owned(),
                machine_public_key: machine.public_key.clone(),
                owner: SigningKeyPairB64 {
                    public_key: owner.public_key.clone(),
                    secret_key: owner.secret_key.clone(),
                },
                second_device: None,
            },
            second_public_key: second.public_key.clone(),
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    forwarder_options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-golden".to_owned()),
    });
    forwarder_options.log = Some(Arc::new(|line: &str| eprintln!("forwarder: {line}")));
    let forwarder = RelayForwarder::new(forwarder_options);
    forwarder
        .start()
        .await
        .expect("the uplink starts against the real relay");

    // ---- one human: a relay transport and everything it hears.
    type Heard = Arc<Mutex<Vec<DaemonEvent>>>;
    let human = |user_id: &'static str, keys: &SigningKeyPairB64| {
        let mut options = RelayTransportClientOptions::new(
            relay.http_url(),
            GOLDEN_MACHINE,
            RelayIdentity {
                user_id: user_id.to_owned(),
                public_key: keys.public_key.clone(),
                secret_key: keys.secret_key.clone(),
            },
            Arc::new(ClientRest {
                key: relay.key.clone(),
                kid: relay.kid.clone(),
                origin: relay.http_url(),
                user: user_id,
            }) as Arc<dyn HttpTransport>,
        );
        let tag = user_id.to_owned();
        options.log = Some(Arc::new(move |line: &str| eprintln!("{tag}: {line}")));
        let client = RelayTransportClient::new(options);
        let heard: Heard = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&heard);
        let subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
            sink.lock().expect("heard mutex").push(event.clone());
        }));
        (client, heard, subscription)
    };
    async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let hello = |user_id: &str| {
        ClientCommand::ClientHello(ClientHello {
            name: user_id.to_owned(),
            protocol_version: None,
            supported_contribution_kinds: None,
            token: None,
            r#type: ClientHello::TYPE.to_owned(),
            user_id: user_id.to_owned(),
        })
    };
    let attach = |session_id: &str| {
        ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: session_id.to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        })
    };

    // ---- step 8: the owner spawns a session, and learns its id only from the daemon's answer.
    let owner_keys = SigningKeyPairB64 {
        public_key: owner.public_key.clone(),
        secret_key: owner.secret_key.clone(),
    };
    let (owner_client, owner_heard, _owner_subscription) = human(OWNER, &owner_keys);
    owner_client
        .connect()
        .await
        .expect("the owner connects to the real relay");
    wait_until("the owner's machine key", || owner_client.has_machine_key()).await;
    owner_client.send(&hello(OWNER));
    owner_client.send(&ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some(workdir.0.to_string_lossy().into_owned()),
        machine_id: GOLDEN_MACHINE.to_owned(),
        request_id: Some(REQUEST.to_owned()),
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: Vendor::Claude,
    }));
    let created = |heard: &Heard| {
        heard
            .lock()
            .expect("heard mutex")
            .iter()
            .find_map(|event| match event {
                DaemonEvent::SessionLifecycle(lifecycle)
                    if lifecycle.change == SessionLifecycleChange::Created
                        && lifecycle.request_id.as_deref() == Some(REQUEST) =>
                {
                    Some(lifecycle.session_id.clone())
                }
                _ => None,
            })
    };
    wait_until("the spawn's session.lifecycle created", || {
        created(&owner_heard).is_some()
    })
    .await;
    let session_id = created(&owner_heard).expect("created");
    assert_eq!(
        adapter.starts().len(),
        1,
        "the spawn reached the scripted vendor exactly once"
    );
    wait_until("the owner's session key", || {
        owner_client.has_session_key(&session_id)
    })
    .await;
    owner_client.send(&attach(&session_id));

    // ---- steps 11-12: the collaborator joins, and the owner's presence names them.
    let second_keys = SigningKeyPairB64 {
        public_key: second.public_key.clone(),
        secret_key: second.secret_key.clone(),
    };
    let (second_client, second_heard, _second_subscription) = human(SECOND, &second_keys);
    second_client
        .connect()
        .await
        .expect("the collaborator connects to the real relay");
    wait_until("the collaborator's machine key", || {
        second_client.has_machine_key()
    })
    .await;
    wait_until("the collaborator's session key", || {
        second_client.has_session_key(&session_id)
    })
    .await;
    second_client.send(&hello(FORGED));
    second_client.send(&attach(&session_id));
    let sees_second = |heard: &Heard| {
        heard
            .lock()
            .expect("heard mutex")
            .iter()
            .any(|event| match event {
                DaemonEvent::Presence(presence) => {
                    presence.session_id == session_id
                        && presence
                            .viewers
                            .iter()
                            .any(|viewer| viewer.user_id == SECOND)
                }
                _ => false,
            })
    };
    wait_until(
        "a presence naming the collaborator, on the owner's side",
        || sees_second(&owner_heard),
    )
    .await;
    // That presence may be the *relay's* roster, which it keeps from its own fixture. The daemon's
    // own is the claim that the collaborator's attach reached the session, so check it directly.
    wait_until("the daemon listing the collaborator as a viewer", || {
        manager.list_local_presence().iter().any(|presence| {
            presence.session_id == session_id
                && presence
                    .viewers
                    .iter()
                    .any(|viewer| viewer.user_id == SECOND)
        })
    })
    .await;
    // Step 12's other half: B sees A.
    wait_until(
        "a presence naming the owner, on the collaborator's side",
        || {
            second_heard
                .lock()
                .expect("heard mutex")
                .iter()
                .any(|event| match event {
                    DaemonEvent::Presence(presence) => {
                        presence.session_id == session_id
                            && presence
                                .viewers
                                .iter()
                                .any(|viewer| viewer.user_id == OWNER)
                    }
                    _ => false,
                })
        },
    )
    .await;

    // ---- step 13: the collaborator's message reaches the agent.
    second_client.send(&ClientCommand::SessionInput(SessionInput {
        client_msg_id: format!("{SECOND}-0"),
        session_id: session_id.clone(),
        text: "a message from the second human".to_owned(),
        r#type: SessionInput::TYPE.to_owned(),
        user_id: FORGED.to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    }));
    wait_until("the collaborator's input at the agent", || {
        adapter.last_session().is_some_and(|session| {
            session
                .sent()
                .iter()
                .any(|t| t == "a message from the second human")
        })
    })
    .await;
    // Step 13's other half: the owner sees the message, attributed to the collaborator by the
    // relay's stamp rather than by the `userId` the command claimed.
    wait_until(
        "the owner seeing the message attributed to the collaborator",
        || {
            owner_heard
                .lock()
                .expect("heard mutex")
                .iter()
                .any(|event| match event {
                    DaemonEvent::SessionEvent(event) => {
                        event.session_id == session_id
                            && event.event.kind == EventKind::UserMessage
                            && event.event.data.as_ref().is_some_and(|d| {
                                d.get("text")
                                    == Some(&serde_json::json!("a message from the second human"))
                                    && d.get("userId") == Some(&serde_json::json!(SECOND))
                            })
                    }
                    _ => false,
                })
        },
    )
    .await;

    // ---- step 14: the agent's permission request reaches the collaborator, who approves it.
    let asked = |heard: &Heard| {
        heard
            .lock()
            .expect("heard mutex")
            .iter()
            .any(|event| match event {
                DaemonEvent::SessionEvent(event) => {
                    event.session_id == session_id
                        && event.event.kind == EventKind::PermissionRequest
                        && event.event.data.as_ref().and_then(|d| d.get("requestId"))
                            == Some(&serde_json::json!(TOOL_REQUEST))
                }
                _ => false,
            })
    };
    wait_until("the permission request at the collaborator", || {
        asked(&second_heard)
    })
    .await;
    second_client.send(&ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: session_id.clone(),
        request_id: TOOL_REQUEST.to_owned(),
        user_id: FORGED.to_owned(),
        decision: PermissionDecisionDecision::Allow,
        scope: PermissionDecisionScope::Once,
    }));
    wait_until("the decision at the agent", || {
        !adapter.decisions().is_empty()
    })
    .await;
    let decisions = adapter.decisions();
    assert_eq!(
        decisions.len(),
        1,
        "exactly one answer reached the agent: {decisions:?}"
    );
    let decision = &decisions[0];
    assert_eq!(decision.request_id, TOOL_REQUEST);
    assert_eq!(decision.decision, PermissionDecisionDecision::Allow);
    assert_eq!(decision.scope, PermissionDecisionScope::Once);
    assert_eq!(
        decision.by.as_ref().map(|by| by.user_id.as_str()),
        Some(SECOND),
        "the agent was told the collaborator decided, not the id their command claimed"
    );
    let resolved_by_second = |heard: &Heard| {
        heard
            .lock()
            .expect("heard mutex")
            .iter()
            .any(|event| match event {
                DaemonEvent::SessionEvent(event) => {
                    event.session_id == session_id
                        && event.event.kind == EventKind::ApprovalResolved
                        && event.event.data.as_ref().is_some_and(|d| {
                            d.get("userId") == Some(&serde_json::json!(SECOND))
                                && d.get("requestId") == Some(&serde_json::json!(TOOL_REQUEST))
                                && d.get("decision") == Some(&serde_json::json!("allow"))
                        })
                }
                _ => false,
            })
    };
    wait_until(
        "the owner seeing the approval resolved by the collaborator",
        || resolved_by_second(&owner_heard),
    )
    .await;

    forwarder.stop().await;
    owner_client.close().await;
    second_client.close().await;
    manager.stop_all().await;
    kax_archive::revoke_writer_lease(GOLDEN_MACHINE);
}

// ------------------------------------------------------- peer calls (the farm's bridge, 5b deferred)

/// A [`ForwarderHost`] that answers one `plugin.call`.
///
/// [`TestHost`] cannot: its `echo` replays a **fixed** event, so it would answer a peer call with a
/// `session.list.result` and no `requestId` at all — which the bridge discards, leaving the call to
/// time out. This host answers with the id the call carries, the way
/// `asset_studio::router::reply` does, and records each call so the test can assert what arrived.
/// `(machineId, method, workspacePath, sender the relay stamped)` for one call.
type SeenCall = (String, String, Option<String>, Option<String>);

struct PeerServiceHost {
    /// Every call that arrived, in order.
    seen: Mutex<Vec<SeenCall>>,
    /// The answer body, or `None` to answer with `plugin.error` instead.
    answer: Mutex<Option<serde_json::Value>>,
}

impl PeerServiceHost {
    fn new(answer: serde_json::Value) -> Arc<Self> {
        Arc::new(Self {
            seen: Mutex::new(Vec::new()),
            answer: Mutex::new(Some(answer)),
        })
    }
}

impl ForwarderHost for PeerServiceHost {
    fn list_sessions(&self) -> Vec<kax_protocol::generated::SessionSummary> {
        Vec::new()
    }

    fn subscribe_events(
        &self,
        _handler: kax_transport::host::EventHandler,
    ) -> kax_transport::host::Subscription {
        kax_transport::host::Subscription::noop()
    }

    fn handle<'a>(
        &'a self,
        command: kax_protocol::generated::ClientCommand,
        caller: &'a kax_forwarder::Caller,
    ) -> kax_forwarder::host::BoxFuture<'a, ()> {
        Box::pin(async move {
            let kax_protocol::generated::ClientCommand::PluginCall(call) = command else {
                return;
            };
            self.seen.lock().expect("seen mutex").push((
                call.context.machine_id.clone(),
                call.method.clone(),
                call.context.workspace_path.clone(),
                // **The relay's stamp**, not what the payload claimed: this is the identity the peer
                // would resolve a role for.
                caller.identity().map(|id| id.user_id.clone()),
            ));
            match self.answer.lock().expect("answer mutex").clone() {
                Some(value) => caller.reply(DaemonEvent::PluginResult(
                    kax_protocol::generated::PluginResult {
                        r#type: kax_protocol::generated::PluginResult::TYPE.to_owned(),
                        request_id: call.request_id.clone(),
                        context: call.context.clone(),
                        plugin_id: call.plugin_id.clone(),
                        contribution_id: call.contribution_id.clone(),
                        instance_id: call.instance_id.clone(),
                        result: Some(value),
                    },
                )),
                None => caller.reply(DaemonEvent::PluginError(
                    kax_protocol::generated::PluginError {
                        r#type: kax_protocol::generated::PluginError::TYPE.to_owned(),
                        request_id: call.request_id.clone(),
                        context: call.context.clone(),
                        plugin_id: call.plugin_id.clone(),
                        contribution_id: call.contribution_id.clone(),
                        instance_id: call.instance_id.clone(),
                        message: "that machine has no such service".to_owned(),
                    },
                )),
            }
        })
    }
}

/// **One machine's daemon calling a service on another, through the real relay.**
///
/// This is the whole of Phase 5b's deferred half, and every part of it is a claim only a real relay
/// can settle:
///
/// ```text
///   mm-b      --uplink.key.grant-->              relay     (a real machine publishes a grant)
///   bridge    --hello(user token)-->             relay
///   bridge    --room{machine.join mm-b}-->       relay     --CanRead(u-owner on mm-b)--> admitted
///   bridge    --frame{sealed machine, plugin.call}-->relay --+senderUserId--> uplink:mm-b
///   mm-b      --frame{sealed, targetUserId}-->   relay     --machineMayReach--> user:u-owner
/// ```
///
/// The middle hops are what the farm rests on and what no fake can prove: that the relay admits a
/// **user principal** to a machine room, forwards its frame to that machine's uplink, and delivers
/// the machine's **targeted** reply back to the same connection rather than to the daemon's own
/// uplink. A bridge that received nothing would have looked exactly like an offline machine.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_machine_calls_a_service_on_another_through_the_real_relay() {
    use kax_forwarder::peer::{PeerBridge, PeerIdentity, PeerRequest};

    let binary = relay_or_skip!("a_machine_calls_a_service_on_another_through_the_real_relay");
    let relay = Relay::start_with_fixture(&binary, "live-peer", TWO_MACHINE_FIXTURE).await;
    let owner = generate_signing_key_pair();

    // ---- the answering machine: mm-b, owned by u-owner, up before the caller (the order a farm
    // meets it in — the build box has been running all along).
    let service = PeerServiceHost::new(serde_json::json!({
        "ok": true,
        "value": { "run": { "runId": "run-from-b", "state": "running" } },
    }));
    let machine_identity = generate_signing_key_pair();
    let fence_dir = common::TempDir::new_public("live-peer-mm-b-fence");
    let mut options = RelayForwarderOptions::new(
        relay.http_url(),
        "binding-live-peer-mm-b",
        MachineIdentity {
            machine_id: MM_B.to_owned(),
            public_key: machine_identity.public_key.clone(),
            secret_key: machine_identity.secret_key.clone(),
        },
        Arc::clone(&service) as Arc<dyn ForwarderHost>,
        Arc::new(LiveRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            machine: MM_B.to_owned(),
            machine_public_key: machine_identity.public_key.clone(),
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
            second_device: None,
        }) as Arc<dyn HttpTransport>,
        Arc::new(SessionKeyStore::new()),
    );
    options.fence = Some(kax_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live-peer-mm-b".to_owned()),
    });
    options.log = Some(Arc::new(|line: &str| eprintln!("forwarder[mm-b]: {line}")));
    let forwarder = RelayForwarder::new(options);
    forwarder
        .start()
        .await
        .expect("the build box's uplink starts against the real relay");

    // ---- the calling machine, as the **user** its daemon is signed in as.
    let bridge = Arc::new(PeerBridge::new(
        PeerIdentity {
            relay_url: relay.http_url(),
            user_id: OWNER.to_owned(),
            public_key: owner.public_key.clone(),
            secret_key: owner.secret_key.clone(),
        },
        Arc::new(ClientRest {
            key: relay.key.clone(),
            kid: relay.kid.clone(),
            origin: relay.http_url(),
            user: OWNER,
        }) as Arc<dyn HttpTransport>,
        None,
    ));

    let workspace = "D:/build/Game";
    let request = || {
        PeerRequest::new(
            MM_B,
            "kax.unreal-build",
            "kax.unreal-build.service",
            "cook.start",
            serde_json::json!({"projectId": "Game", "platform": "Linux"}),
        )
        .in_workspace(workspace)
    };
    let first = tokio::spawn({
        let bridge = Arc::clone(&bridge);
        let request = request();
        async move { bridge.call(request).await }
    });
    let second = bridge.call(request()).await;
    for result in [first.await.expect("the first call task ran"), second] {
        let answer = result.expect("the build box answered");
        assert_eq!(answer["run"]["runId"], serde_json::json!("run-from-b"));
    }

    // What arrived, as the answering side saw it — not as the caller believes it sent it.
    let seen = service.seen.lock().expect("seen mutex").clone();
    assert_eq!(seen.len(), 2, "both calls reached the build box: {seen:?}");
    for (machine_id, method, workspace_path, sender) in &seen {
        assert_eq!(machine_id, MM_B, "the context names the answering machine");
        assert_eq!(method, "cook.start");
        assert_eq!(workspace_path.as_deref(), Some(workspace));
        assert_eq!(
            sender.as_deref(),
            Some(OWNER),
            "the peer sees the relay's stamp, which is the identity it resolves a role for"
        );
    }

    // ---- and the roster, off the real `GET /machines` the relay serves from its fixture.
    let machines = bridge.machines().await.expect("the roster reads");
    let mut ids: Vec<String> = machines
        .into_iter()
        .map(|machine| machine.machine_id)
        .collect();
    ids.sort();
    assert_eq!(ids, vec![MM_A.to_owned(), MM_B.to_owned()]);

    bridge.close().await;
    forwarder.stop().await;
}
