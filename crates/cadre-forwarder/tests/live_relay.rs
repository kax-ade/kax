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
//! served by `cmd/cadre-relay`** — its own doc says "§9's REST work is a later slice". So those four
//! are answered by an injected [`cadre_archive::HttpTransport`] here, which mints the same EdDSA
//! token the relay's own verifier accepts. That is a stated gap rather than a hidden one: the
//! WebSocket seam, the sealing, the grants and the routing are all real; the credential *issuance*
//! is not.
//!
//! # Running it
//!
//! ```text
//! go build -o $TEMP/cadre-relay.exe ./cmd/cadre-relay      # from packages/api
//! CADRE_GO_RELAY_BIN=$TEMP/cadre-relay.exe cargo test -p cadre-forwarder
//! ```
//!
//! Without `CADRE_GO_RELAY_BIN` this test **fails loudly** rather than skipping. Not running is not
//! a pass: this repository has already had a live suite report "17 passed" in 0.00s having never
//! started the server it was named after. `CADRE_LIVE_RELAY=skip` is the explicit opt-out, and it
//! has to be asked for.

mod common;

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use cadre_archive::{HttpRequest, HttpResponse, HttpTransport, SessionKeyStore};
use cadre_crypto::{generate_signing_key_pair, SigningKeyPairB64};
use cadre_forwarder::host::ForwarderHost;
use cadre_forwarder::{MachineIdentity, RelayForwarder, RelayForwarderOptions};
use cadre_protocol::generated::{FrameScope, KeyGrant, RelayFrame, SessionListResult};
use cadre_relay_client::{RelayClient, RelayClientOptions, RelayEvent, RelayEvents, StaticToken};
use ed25519_dalek::{Signer as _, SigningKey};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncBufReadExt as _, BufReader};

use common::{summary, TestHost};

const ISSUER: &str = "cadre-forwarder-test";
const USER_AUDIENCE: &str = "cadre-relay";
const MACHINE_AUDIENCE: &str = "cadre-relay-uplink";
const MACHINE: &str = "m-1";
const SESSION: &str = "s-1";
const OWNER: &str = "u-owner";
/// A second human entitled to see the machine. Present for one reason: with a single client,
/// "delivered to the requesting user" and "broadcast to the machine room" are the same observation,
/// which is how a routing claim passes a test without being true.
const SECOND: &str = "u-second";

const FIXTURE: &str = r#"{
  "machines": [{ "id": "m-1", "ownerUserId": "u-owner" }],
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
    let seed: [u8; 32] = Sha256::digest(b"cadre-forwarder live fence seed").into();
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

fn token(key: &SigningKey, kid: &str, kind: &str, subject: &str) -> String {
    let audience = if kind == "machine" { MACHINE_AUDIENCE } else { USER_AUDIENCE };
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

fn relay_binary() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("CADRE_GO_RELAY_BIN")?);
    path.is_file().then_some(path)
}

/// The relay binary, or a **failure**. See the module docs for why this is not a skip.
macro_rules! relay_or_skip {
    ($name:literal) => {
        match relay_binary() {
            Some(path) => path,
            None if std::env::var("CADRE_LIVE_RELAY").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED {} by CADRE_LIVE_RELAY=skip. Nothing was checked against the Go relay.",
                    $name
                );
                return;
            }
            None => panic!(
                "{} needs the Go relay and CADRE_GO_RELAY_BIN is unset, so nothing would be \
                 checked against it. Build it with `go build -o $TEMP/cadre-relay.exe \
                 ./cmd/cadre-relay` from packages/api and point the variable at it, or set \
                 CADRE_LIVE_RELAY=skip to opt out deliberately.",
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
    async fn start(binary: &PathBuf, tag: &str) -> Self {
        let workdir = common::TempDir::new_public(tag);
        let key = signing_key();
        let (kid, document) = jwks(&key);
        let fixture = workdir.0.join("fixture.json");
        let jwks_path = workdir.0.join("jwks.json");
        std::fs::write(&fixture, FIXTURE).expect("write the fixture");
        std::fs::write(&jwks_path, document).expect("write the jwks");

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind an ephemeral port")
            .local_addr()
            .expect("its address")
            .port();

        let mut child = tokio::process::Command::new(binary)
            .env("CADRE_RELAY_ADDR", format!("127.0.0.1:{port}"))
            .env("CADRE_API_ISSUER", ISSUER)
            .env("CADRE_API_JWKS_FILE", &jwks_path)
            .env("CADRE_RELAY_FIXTURE", &fixture)
            .env("RELAY_TOKEN_AUDIENCE", USER_AUDIENCE)
            .env("RELAY_UPLINK_AUDIENCE", MACHINE_AUDIENCE)
            // Not inherited: `DATABASE_URL` on this machine points at a live database, and the
            // relay refuses to start with both a fixture and a DSN. Cleared rather than hoped about.
            .env_remove("DATABASE_URL")
            .env_remove("CADRE_RELAY_EPOCH_URL")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn cadre-relay");

        let stderr = child.stderr.take().expect("piped stderr");
        let mut lines = BufReader::new(stderr).lines();
        let announced = tokio::time::timeout(Duration::from_secs(15), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if line.contains("listening on") {
                    return Some(line);
                }
                eprintln!("cadre-relay: {line}");
            }
            None
        })
        .await
        .expect("the relay printed its startup line within 15s")
        .expect("the relay printed a listening line");
        assert!(
            announced.contains(&format!("127.0.0.1:{port}")),
            "the relay bound a different port: {announced}"
        );
        // Everything after the startup line goes to the test's own stderr, so a relay-side warning
        // is visible when a test fails instead of being swallowed with the pipe.
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("cadre-relay: {line}");
            }
        });

        Self { workdir, port, child: Some(child), key, kid }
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
    owner: SigningKeyPairB64,
}

impl std::fmt::Debug for LiveRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveRest").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl HttpTransport for LiveRest {
    async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
        let json = |value: serde_json::Value| {
            Ok(HttpResponse { status: 200, body: value.to_string().into_bytes() })
        };
        if request.url.ends_with("/auth/challenge") {
            return json(serde_json::json!({
                "challengeId": "c-1",
                "nonce": cadre_crypto::b64_encode(&[3u8; 32]),
            }));
        }
        if request.url.ends_with("/auth/verify") {
            return json(serde_json::json!({
                "token": token(&self.key, &self.kid, "machine", MACHINE),
            }));
        }
        if request.url.ends_with("/owner") {
            return json(serde_json::json!({
                "userId": OWNER,
                "publicKey": self.owner.public_key,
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
    let binary = relay_or_skip!("a_machine_and_a_user_exchange_sealed_traffic_through_the_real_relay");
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
    assert!(user.join_machine(MACHINE).await.expect("the room request is acked"));

    // A second entitled human in the same room, who must **not** receive the first one's reply.
    let (second, second_principal, mut second_events) = RelayClient::connect(
        RelayClientOptions::new(relay.ws_url()),
        StaticToken(token(&relay.key, &relay.kid, "user", SECOND)),
    )
    .await
    .expect("the second user connects");
    assert_eq!(second_principal.id, SECOND);
    assert!(
        second.join_machine(MACHINE).await.expect("the room request is acked"),
        "the sharee really is entitled to the machine room, or the negative below proves nothing"
    );

    // ---- the machine's side: the forwarder under test.
    let host = TestHost::new(vec![summary(SESSION)]);
    // The reply carries a marker session, and the broadcast at the end carries none. The two must
    // be told apart by *content*: a check on `targetUserId` alone would pass under a mutation that
    // simply stopped setting it, because then the reply and the broadcast look identical.
    *host.echo.lock().expect("echo") = Some(cadre_protocol::generated::DaemonEvent::SessionListResult(
        SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: vec![summary("s-only-for-the-owner")],
        },
    ));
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
            owner: SigningKeyPairB64 {
                public_key: owner.public_key.clone(),
                secret_key: owner.secret_key.clone(),
            },
        }) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.fence = Some(cadre_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some("w-live".to_owned()),
    });
    options.log = Some(Arc::new(move |line: &str| {
        eprintln!("forwarder: {line}");
        sink.lock().expect("log mutex").push(line.to_owned());
    }));
    let forwarder = RelayForwarder::new(options);
    forwarder.start().await.expect("the uplink starts against the real relay");

    // ---- 1. The relay stored the grants and delivered them to the owner's room, and only there.
    let mut grants: Vec<KeyGrant> = Vec::new();
    let machine_key = next_matching(&mut user_events, "the machine key grant", |event| {
        let RelayEvent::Event { name, data } = event else { return None };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant =
            serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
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
        let RelayEvent::Event { name, data } = event else { return None };
        if name != "key.grant" {
            return None;
        }
        let grant: KeyGrant = serde_json::from_value(data.clone()?.get("grant")?.clone()).ok()?;
        (grant.scope == FrameScope::Session).then_some(grant)
    })
    .await;
    assert_eq!(session_grant.session_id.as_deref(), Some(SESSION));
    assert_eq!(session_grant.key_id, Some(0), "a fresh session's key is epoch 0");
    assert_eq!(session_grant.sender_public_key, machine.public_key);
    let session_key = common::open_grant(&session_grant, &owner.secret_key)
        .expect("the owner opens the session grant the relay delivered");
    assert_eq!(session_key, keys.get(SESSION).expect("the daemon holds the same key"));

    // ---- 2. A command from the human, sealed under the machine key. The relay stamps the sender.
    let hello = cadre_crypto::secretbox_seal(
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

    let list = cadre_crypto::secretbox_seal(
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
        let RelayEvent::Frame(frame) = event else { return None };
        Some((**frame).clone())
    })
    .await;
    assert_eq!(reply.machine_id, MACHINE);
    let plain = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed { nonce: reply.nonce.clone(), ciphertext: reply.ciphertext.clone() },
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
    assert_eq!(identity.user_id, OWNER, "the hello's claimed userId was discarded");

    // ---- 5. The reply was a **unicast**: the other entitled human in the same room never saw it.
    //
    // Established positively rather than by waiting: the daemon now emits an *untargeted*
    // machine-scoped event, and the second client's first frame must be that one. A bare "nothing
    // arrived yet" would only mean the test asked too early.
    forwarder.on_daemon_event(&cadre_protocol::generated::DaemonEvent::SessionListResult(
        SessionListResult { r#type: SessionListResult::TYPE.to_owned(), sessions: Vec::new() },
    ));
    let broadcast = next_matching(&mut second_events, "the untargeted broadcast", |event| {
        let RelayEvent::Frame(frame) = event else { return None };
        Some((**frame).clone())
    })
    .await;
    let seen = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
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
    cadre_archive::revoke_writer_lease(MACHINE);
}
