//! The harness the unit-level tests share: a stub relay that speaks §2's envelope, a stub REST
//! surface, and a recording host.
//!
//! # Why a stub relay here, when `cadre-relay-client` is fenced against the real one
//!
//! The two are answering different questions and neither substitutes for the other. Every rule the
//! *relay* enforces — close codes, room authorization, which principal may send `uplink`, whether
//! membership survives a restart — is verified in `cadre-relay-client/tests/live_relay.rs` by
//! running the Go binary, because a mock relay is a second reading of the same document by the same
//! author and agrees with the client wherever the author misread.
//!
//! What is under test *here* is the layer above: which key a frame is sealed under, whose identity a
//! command is attributed to, which grantees a rotation reaches. Those are decisions of this crate,
//! and the relay's only role in them is to carry bytes and hand back a `senderUserId`. A stub that
//! carries bytes is therefore an honest double — and `tests/live_relay.rs` in this crate closes the
//! loop by driving the whole path against the real relay, so nothing here is the *only* evidence.
//!
//! The stub deliberately does **not** validate what the machine sends it. A test that asserts on a
//! recorded `uplink.hello` should fail on the assertion, not on a mock's opinion.

#![allow(dead_code)] // each test file uses a subset

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use cadre_archive::{HttpRequest, HttpResponse, HttpTransport};
use cadre_crypto::{generate_signing_key_pair, SigningKeyPairB64};
use cadre_daemon::registry::AdapterAdvertisement;
use cadre_forwarder::forwarder::Caller;
use cadre_forwarder::host::{BoxFuture, ForwarderHost};
use cadre_protocol::generated::{
    ClientCommand, DeviceKey, KeyGrant, MachineShareInfo, Presence, RegistrySession, RelayFrame,
    SessionState, SessionStatus, SessionSummary, ShareRole, SignalMessage, Vendor,
};
use cadre_relay_client::{decode_envelope, encode_envelope, event, Envelope};
use cadre_transport::BinaryFrameMessage;
use futures::{SinkExt as _, StreamExt as _};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

// ---------------------------------------------------------------------------------------------
// The stub relay
// ---------------------------------------------------------------------------------------------

/// Everything the machine put on the wire, in order.
#[derive(Clone, Debug, Default)]
pub struct Recorded {
    pub envelopes: Vec<Envelope>,
}

impl Recorded {
    /// Every `uplink` payload whose `type` matches.
    pub fn uplinks(&self, kind: &str) -> Vec<serde_json::Value> {
        self.envelopes
            .iter()
            .filter(|envelope| envelope.name == event::UPLINK)
            .filter_map(|envelope| envelope.data.clone())
            .filter(|data| data.get("type").and_then(|t| t.as_str()) == Some(kind))
            .collect()
    }

    /// Every published key grant, in order.
    pub fn grants(&self) -> Vec<KeyGrant> {
        self.uplinks("uplink.key.grant")
            .into_iter()
            .filter_map(|data| serde_json::from_value(data.get("grant")?.clone()).ok())
            .collect()
    }

    /// Every sealed frame the machine sent.
    pub fn frames(&self) -> Vec<RelayFrame> {
        self.envelopes
            .iter()
            .filter(|envelope| envelope.name == event::FRAME)
            .filter_map(|envelope| serde_json::from_value(envelope.data.clone()?).ok())
            .collect()
    }

    /// The most recent `uplink.hello`.
    pub fn hello(&self) -> Option<serde_json::Value> {
        self.uplinks("uplink.hello").pop()
    }
}

/// The room a `room` payload names, spelled the way the relay spells it in its hub — plus a
/// `leave:` form, because a join and a leave of the same session are the same room and a test
/// asserting the order of the two has to tell them apart.
fn room_label(payload: &serde_json::Value) -> String {
    let kind = payload
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let machine = payload
        .get("machineId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let session = payload
        .get("sessionId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    match kind {
        "machine.join" => format!("machine:{machine}"),
        "session.join" => format!("session:{session}"),
        "session.leave" => format!("leave:{session}"),
        other => format!("{other}:?"),
    }
}

/// Whether this `room` request names a room the test has denied. A leave is never denied — §4.1
/// makes it unconditional.
fn room_is_denied(envelope: &Envelope, denied: &Arc<Mutex<Vec<String>>>) -> bool {
    let Some(payload) = envelope.data.as_ref() else {
        return false;
    };
    let label = room_label(payload);
    if label.starts_with("leave:") {
        return false;
    }
    denied.lock().expect("denied rooms mutex").contains(&label)
}

/// A WebSocket endpoint that answers `hello` with `ready` and records everything after it.
pub struct StubRelay {
    pub addr: SocketAddr,
    recorded: Arc<Mutex<Recorded>>,
    outbound: mpsc::UnboundedSender<Message>,
    /// Fires whenever a new envelope is recorded, so a test can wait for one instead of sleeping.
    progress: Arc<tokio::sync::Notify>,
    /// Set when the machine's socket goes away. The one observable proof that the relay client
    /// treated something as terminal, which a test asserting a *negative* about the fence needs.
    hung_up: Arc<std::sync::atomic::AtomicBool>,
    /// Fires the live connection's shutdown, for a test that needs a reconnect.
    disconnect: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    /// Room ids (`machine:<id>` / `session:<id>`) this relay answers `{"ok":false}` for.
    ///
    /// The stub acks every `room` request §5-style, because the *client* side of this seam cannot
    /// get past `connect` without one — `RelayClient::join_machine` awaits the ack. Nothing the
    /// forwarder sends is a `room`, so this is inert for every test that predates it.
    denied_rooms: Arc<Mutex<Vec<String>>>,
    pause_machine_acks: Arc<AtomicBool>,
    /// How long a session-join ack is withheld. **The race window of issue #183, made a duration a
    /// test can steer**: the real one is a relay round trip, and asserting what a client does inside
    /// it needs it to be longer than a scheduler hiccup rather than shorter.
    ///
    /// Machine joins have a separate control for the initial connection deadline.
    room_ack_delay: Arc<Mutex<std::time::Duration>>,
}

impl std::fmt::Debug for StubRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StubRelay")
            .field("addr", &self.addr)
            .finish_non_exhaustive()
    }
}

impl StubRelay {
    /// Bind and serve connections until the test drops this.
    ///
    /// **Serial connections, not one**, because a reconnect is a behaviour under test: the forwarder
    /// republishes its grants and its hello on every `ready`, and a stub that accepted one socket
    /// would make that path unreachable — the reconnect would hang on a listener nobody was calling
    /// `accept` on, and the test would time out for a reason unrelated to what it was checking.
    pub async fn start(principal_id: &str) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let recorded = Arc::new(Mutex::new(Recorded::default()));
        let progress = Arc::new(tokio::sync::Notify::new());
        let (outbound, outbound_rx) = mpsc::unbounded_channel::<Message>();
        // One receiver shared by every connection in turn: an envelope pushed while nothing is
        // connected waits for the next socket rather than being dropped, which is what a caller
        // reading `push` would expect.
        let outbound_rx = Arc::new(tokio::sync::Mutex::new(outbound_rx));
        let hung_up = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let disconnect: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>> =
            Arc::new(Mutex::new(None));
        let denied_rooms: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let pause_machine_acks = Arc::new(AtomicBool::new(false));
        let room_ack_delay = Arc::new(Mutex::new(std::time::Duration::ZERO));

        let paused = Arc::clone(&pause_machine_acks);
        let delays = Arc::clone(&room_ack_delay);
        let delayed_acks = outbound.clone();
        let served = Arc::clone(&recorded);
        let notify = Arc::clone(&progress);
        let closed = Arc::clone(&hung_up);
        let cut = Arc::clone(&disconnect);
        let denials = Arc::clone(&denied_rooms);
        let principal_id = principal_id.to_owned();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(socket) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let (mut write, mut read) = socket.split();
                closed.store(false, std::sync::atomic::Ordering::SeqCst);

                // The handshake: the first message must be a `hello`, and the answer echoes its
                // correlation id. Both are §3, and both are what `RelayClient::connect` waits for.
                let Some(Ok(Message::Text(first))) = read.next().await else {
                    continue;
                };
                let hello = decode_envelope(&first).expect("the first message is a hello envelope");
                assert_eq!(
                    hello.name,
                    event::HELLO,
                    "the first message must be a hello"
                );
                let ready = Envelope {
                    name: event::READY.to_owned(),
                    id: hello.id.clone(),
                    data: Some(serde_json::json!({
                        "principal": { "kind": "machine", "id": principal_id }
                    })),
                };
                if write
                    .send(Message::Text(encode_envelope(&ready).into()))
                    .await
                    .is_err()
                {
                    continue;
                }

                let (cut_tx, mut cut_rx) = tokio::sync::oneshot::channel::<()>();
                *cut.lock().expect("disconnect mutex") = Some(cut_tx);
                let mut outbound_rx = outbound_rx.lock().await;
                loop {
                    tokio::select! {
                        _ = &mut cut_rx => break,
                        incoming = read.next() => match incoming {
                            Some(Ok(Message::Text(text))) => {
                                let Ok(envelope) = decode_envelope(&text) else { continue };
                                // §5: a `room` request is answered with a correlated `ack`. Nothing
                                // else on this seam is acked, and nothing the uplink sends is a
                                // `room`, so this arm is reached only by a client-side test.
                                if envelope.name == event::ROOM {
                                    let ok = !room_is_denied(&envelope, &denials);
                                    let ack = Envelope {
                                        name: event::ACK.to_owned(),
                                        id: envelope.id.clone(),
                                        data: Some(serde_json::json!({ "ok": ok })),
                                    };
                                    let label = envelope
                                        .data
                                        .as_ref()
                                        .map(room_label)
                                        .unwrap_or_default();
                                    if label.starts_with("machine:") && paused.load(Ordering::Relaxed) {
                                        served.lock().expect("recorded mutex").envelopes.push(envelope);
                                        notify.notify_waiters();
                                        continue;
                                    }
                                    let delay = if label.starts_with("session:") {
                                        *delays.lock().expect("room ack delay mutex")
                                    } else {
                                        std::time::Duration::ZERO
                                    };
                                    if delay.is_zero() {
                                        if write
                                            .send(Message::Text(encode_envelope(&ack).into()))
                                            .await
                                            .is_err()
                                        {
                                            break;
                                        }
                                    } else {
                                        // Through the outbound queue rather than by sleeping here:
                                        // this loop is also what *records* the frames the client
                                        // sends during the stall, and blocking it would hide the
                                        // ordering the stall exists to expose.
                                        let queued = delayed_acks.clone();
                                        tokio::spawn(async move {
                                            tokio::time::sleep(delay).await;
                                            let _ = queued.send(Message::Text(
                                                encode_envelope(&ack).into(),
                                            ));
                                        });
                                    }
                                }
                                served.lock().expect("recorded mutex").envelopes.push(envelope);
                                notify.notify_waiters();
                            }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                        outgoing = outbound_rx.recv() => match outgoing {
                            Some(message) => {
                                if write.send(message).await.is_err() { break }
                            }
                            None => break,
                        },
                    }
                }
                drop(outbound_rx);
                let _ = write.close().await;
                closed.store(true, std::sync::atomic::Ordering::SeqCst);
                notify.notify_waiters();
            }
        });

        Self {
            addr,
            recorded,
            outbound,
            progress,
            hung_up,
            disconnect,
            denied_rooms,
            pause_machine_acks,
            room_ack_delay,
        }
    }

    /// Answer `{"ok":false}` for this room from now on. §4.1's denials are uniform, so this is
    /// every reason the relay has for refusing one.
    pub fn deny_room(&self, room: &str) {
        self.denied_rooms
            .lock()
            .expect("denied rooms mutex")
            .push(room.to_owned());
    }

    /// Withhold every **session**-join ack for `delay`. See [`StubRelay::room_ack_delay`].
    pub fn stall_session_joins(&self, delay: std::time::Duration) {
        *self.room_ack_delay.lock().expect("room ack delay mutex") = delay;
    }

    /// Control whether machine joins receive an acknowledgment.
    pub fn pause_machine_acks(&self, pause: bool) {
        self.pause_machine_acks.store(pause, Ordering::Relaxed);
    }

    /// Every `room` request the client made, in order, as `machine:<id>` / `session:<id>` /
    /// `leave:<id>`.
    pub fn rooms(&self) -> Vec<String> {
        self.recorded()
            .envelopes
            .iter()
            .filter(|envelope| envelope.name == event::ROOM)
            .filter_map(|envelope| envelope.data.as_ref().map(room_label))
            .collect()
    }

    /// Drop the live connection, so the forwarder's client redials into the same listener.
    pub fn cut(&self) {
        if let Some(cut) = self.disconnect.lock().expect("disconnect mutex").take() {
            let _ = cut.send(());
        }
    }

    /// The `http://` origin a forwarder is pointed at.
    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Push one relay → machine envelope.
    pub fn push(&self, name: &str, data: serde_json::Value) {
        let envelope = Envelope::new(name, data);
        let _ = self
            .outbound
            .send(Message::Text(encode_envelope(&envelope).into()));
    }

    /// Whether the machine's socket has gone away.
    pub fn hung_up(&self) -> bool {
        self.hung_up.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Block until the machine's socket goes away, or fail loudly.
    pub async fn wait_hung_up(&self, what: &str) {
        self.awaiting(what, || self.hung_up()).await;
    }

    /// Everything recorded so far.
    pub fn recorded(&self) -> Recorded {
        self.recorded.lock().expect("recorded mutex").clone()
    }

    /// Wait until `predicate` holds of the recording, or fail loudly.
    ///
    /// A signal rather than a fixed sleep, because "the assertion ran before the socket did" is a
    /// flake that looks exactly like a real failure, and a fixed sleep either makes the suite slow
    /// or makes that flake rare enough to be blamed on something else.
    pub async fn wait_for(&self, what: &str, predicate: impl Fn(&Recorded) -> bool) -> Recorded {
        let mut seen = Recorded::default();
        self.awaiting(what, || {
            seen = self.recorded();
            predicate(&seen)
        })
        .await;
        seen
    }

    /// The one wait every signal-driven helper above is built from: re-test `predicate` each time the
    /// stub records something, and bound the wait by **silence** rather than by elapsed time.
    ///
    /// # Why the bound is idleness and not a deadline (issue #201)
    ///
    /// A total deadline measures the runner, not the transport. Every one of these waits is for work
    /// that is already queued — frames in the client's outbound channel, an ack the stub has been
    /// told to send — so the only thing a wall clock adds is a failure when the machine is busy, on
    /// whichever pull request happened to be building at the time. Bounding on "nothing has been
    /// recorded for `IDLE`" fails for the thing that actually goes wrong (a transfer that stopped)
    /// and tolerates the thing that does not (a transfer that is merely slow to be scheduled).
    ///
    /// `CAP` is still a clock, and deliberately: it is not the assertion, it is the guarantee that a
    /// notification storm cannot turn a red test into a job that hangs until the runner's timeout. It
    /// is set far above any wait this suite performs, so tripping it means a bug in the loop and not
    /// a slow machine.
    async fn awaiting(&self, what: &str, mut ready: impl FnMut() -> bool) {
        const IDLE: std::time::Duration = std::time::Duration::from_secs(5);
        const CAP: std::time::Duration = std::time::Duration::from_secs(120);

        let capped = tokio::time::timeout(CAP, async {
            loop {
                // Enrolled **before** the state is sampled, and that ordering is the point:
                // `notify_waiters` wakes only waiters already enrolled, so a `notified()` created
                // after a predicate that just missed would drop the very notification it needs and
                // then wait out the bound for a condition that had already come true. `enable()` is
                // what enrols it without awaiting it. (The old shape had this window; with a total
                // deadline it read as "timed out", which is the same flake by another route.)
                let notified = self.progress.notified();
                let mut notified = std::pin::pin!(notified);
                notified.as_mut().enable();
                if ready() {
                    return;
                }
                if tokio::time::timeout(IDLE, notified.as_mut()).await.is_err() {
                    // The wording keeps "timed out waiting for {what}" verbatim: `channel.rs`'s
                    // mutation-testing table quotes these lines as the evidence that each mutant was
                    // caught, so the phrase is part of a record and not just a message.
                    panic!(
                        "timed out waiting for {what}: nothing was recorded for {IDLE:?}, so this \
                         is a stall rather than a slow machine. Recorded so far: {:?}",
                        self.recorded()
                    );
                }
            }
        })
        .await;
        assert!(
            capped.is_ok(),
            "timed out waiting for {what}: still going after the {CAP:?} cap, which means something \
             kept notifying without ever satisfying the condition — a defect in the wait rather \
             than a slow machine. Recorded so far: {:?}",
            self.recorded()
        );
    }
}

// ---------------------------------------------------------------------------------------------
// The stub REST surface
// ---------------------------------------------------------------------------------------------

/// The five routes `forwarder.ts` calls, answered from memory.
pub struct StubRest {
    pub owner: SigningKeyPairB64,
    pub owner_user_id: String,
    /// The owner's **second** signed-in machine, when the test has one.
    ///
    /// `GET /machines/:id/owner` serves `devices` only when this is set, so every test that
    /// predates issue #180 still gets the pre-#180 answer — a bare `publicKey` — which is what
    /// keeps the fallback in `grants::devices_of` under test rather than dead.
    pub owner_second_device: Arc<Mutex<Option<(String, String)>>>,
    /// When set, `GET /machines/:id/owner` answers exactly this, in place of the default shapes --
    /// for a test about what the owner answer carries (a root, certificates).
    pub owner_answer: Arc<Mutex<Option<serde_json::Value>>>,
    /// What `GET /machines/:id/relay-key` names (issue #980). `None` answers 404, which is every
    /// test that predates relay-held keys.
    pub relay_key: Arc<Mutex<Option<String>>>,
    /// The status `GET /machines/:id/relay-key` answers when `relay_key` is `None`: 404 by default
    /// (a relay too old for the route), 200 for the explicit `{"held":false}`, 503 for an outage.
    pub relay_key_absent_status: Arc<std::sync::atomic::AtomicU16>,
    /// When set, `GET /machines/:id/owner` answers 401, as the relay does for an owner with no
    /// live device (design §7 of the relay-held keys note).
    pub owner_concealed: Arc<std::sync::atomic::AtomicBool>,
    /// The workspace a `held` `/relay-key` answer names.
    pub relay_key_workspace: Arc<Mutex<String>>,
    pub shares: Arc<Mutex<Vec<MachineShareInfo>>>,
    /// Every request, so a test can assert the bearer really was attached.
    pub requests: Arc<Mutex<Vec<HttpRequest>>>,
    /// `false` makes `/machines/:id/shares` answer 404 — an older relay with no sharing.
    pub serves_shares: Arc<std::sync::atomic::AtomicBool>,
    /// Stalls the **first** `/ice-servers` call until the test releases it.
    ///
    /// A gate rather than a sleep, and only the first call rather than all of them, because what it
    /// exists for is one specific interleaving: two offers from one user where the *second*
    /// overtakes the first inside `on_signal`. A timed delay would make that test a race with the
    /// scheduler; a gate makes it an ordering the test states.
    pub ice_gate: Arc<tokio::sync::Notify>,
    pub ice_calls: Arc<std::sync::atomic::AtomicUsize>,
    pub gate_first_ice: Arc<std::sync::atomic::AtomicBool>,
    /// What `GET /machines/:id/keys` answers with — the **client** side's grant fetch.
    ///
    /// Raw `Value`s rather than `KeyGrant`s, deliberately: the row-level tolerance the client is
    /// required to have (one unreadable grant must not cost it the others) can only be tested by
    /// serving a row that is not a grant at all.
    pub grants: Arc<Mutex<Vec<serde_json::Value>>>,
    /// How many times `/machines/:id/keys` has been asked. The one-shot re-fetch is counted, not
    /// timed.
    pub key_fetches: Arc<std::sync::atomic::AtomicUsize>,
    /// When set, the next `/keys` call snapshots the grant list **as it is then**, and answers with
    /// that snapshot only once the test notifies `keys_gate`: a fetch overtaken by a pushed grant.
    pub gate_next_keys: Arc<std::sync::atomic::AtomicBool>,
    pub keys_gate: Arc<tokio::sync::Notify>,
    /// When set, every token is unique and **expires this long after it was issued**: a bearer
    /// route shown an expired one answers `401`, as the Go relay does. `None` (the default) issues
    /// the single never-expiring `jwt-token` every other test expects.
    pub token_ttl: Arc<Mutex<Option<std::time::Duration>>>,
    /// Tokens issued under `token_ttl`, and when.
    pub issued: Arc<Mutex<Vec<(String, std::time::Instant)>>>,
    /// How many times `/auth/verify` has issued a token.
    pub verifies: Arc<std::sync::atomic::AtomicUsize>,
    /// When set, every bearer route answers `401` whatever it is shown -- a refusal no new token
    /// fixes, like the relay's for an owner with no live devices.
    pub refuse_bearer: Arc<std::sync::atomic::AtomicBool>,
    /// How many `401`s the bearer routes have answered.
    pub unauthorized: Arc<std::sync::atomic::AtomicUsize>,
    /// What `GET /machines/:id/share-manifest` serves (`None` answers 404).
    pub share_manifest: Arc<Mutex<Option<serde_json::Value>>>,
    /// Tokens [`StubRest::expire_tokens`] has expired, whatever their age.
    pub expired: Arc<Mutex<std::collections::HashSet<String>>>,
}

impl std::fmt::Debug for StubRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StubRest")
            .field("owner_user_id", &self.owner_user_id)
            .finish_non_exhaustive()
    }
}

impl StubRest {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            owner: generate_signing_key_pair(),
            owner_user_id: "u-owner".to_owned(),
            owner_second_device: Arc::new(Mutex::new(None)),
            owner_answer: Arc::new(Mutex::new(None)),
            relay_key: Arc::new(Mutex::new(None)),
            relay_key_absent_status: Arc::new(std::sync::atomic::AtomicU16::new(404)),
            owner_concealed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            relay_key_workspace: Arc::new(Mutex::new("w-1".to_owned())),
            shares: Arc::new(Mutex::new(Vec::new())),
            requests: Arc::new(Mutex::new(Vec::new())),
            serves_shares: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            ice_gate: Arc::new(tokio::sync::Notify::new()),
            ice_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            gate_first_ice: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            grants: Arc::new(Mutex::new(Vec::new())),
            key_fetches: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            gate_next_keys: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            keys_gate: Arc::new(tokio::sync::Notify::new()),
            token_ttl: Arc::new(Mutex::new(None)),
            issued: Arc::new(Mutex::new(Vec::new())),
            verifies: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            refuse_bearer: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            unauthorized: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            share_manifest: Arc::new(Mutex::new(None)),
            expired: Arc::new(Mutex::new(std::collections::HashSet::new())),
        })
    }

    /// Expire every token issued so far, now -- the moment a `token_ttl` would have, but chosen by
    /// the test instead of by the scheduler. Only meaningful with `token_ttl` set.
    pub fn expire_tokens(&self) {
        let issued = self.issued.lock().expect("issued mutex");
        self.expired
            .lock()
            .expect("expired mutex")
            .extend(issued.iter().map(|(token, _)| token.clone()));
    }

    pub fn verifies(&self) -> usize {
        self.verifies.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn unauthorized(&self) -> usize {
        self.unauthorized.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Requests to `suffix` so far.
    pub fn calls_to(&self, suffix: &str) -> usize {
        self.requests
            .lock()
            .expect("requests mutex")
            .iter()
            .filter(|request| request.url.ends_with(suffix))
            .count()
    }

    /// Whether a bearer route should answer `request` at all. Panics with `what` when there is no
    /// bearer, and, without `token_ttl`, when it is not the one token this stub issues.
    fn admits(&self, request: &HttpRequest, what: &str) -> bool {
        let bearer = request
            .headers
            .iter()
            .find(|(name, _)| name == "authorization")
            .map(|(_, v)| v.as_str());
        let Some(ttl) = *self.token_ttl.lock().expect("token ttl mutex") else {
            assert_eq!(
                bearer,
                Some("Bearer jwt-token"),
                "{what} must carry the bearer"
            );
            return !self.refuse_bearer.load(std::sync::atomic::Ordering::SeqCst);
        };
        let bearer = bearer
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_else(|| panic!("{what} must carry the bearer"));
        let live = self
            .issued
            .lock()
            .expect("issued mutex")
            .iter()
            .any(|(token, at)| token == bearer && at.elapsed() < ttl)
            && !self.expired.lock().expect("expired mutex").contains(bearer);
        live && !self.refuse_bearer.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Publish one grant on `GET /machines/:id/keys`.
    pub fn grant(&self, grant: &KeyGrant) {
        self.grants
            .lock()
            .expect("grants mutex")
            .push(serde_json::to_value(grant).expect("a grant serializes"));
    }

    /// Publish an arbitrary row on `GET /machines/:id/keys`, grant-shaped or not.
    pub fn grant_row(&self, row: serde_json::Value) {
        self.grants.lock().expect("grants mutex").push(row);
    }

    /// How many times the grant list has been fetched.
    pub fn key_fetches(&self) -> usize {
        self.key_fetches.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn share(&self, user_id: &str, public_key: &str, machine_id: &str, role: ShareRole) {
        self.shares
            .lock()
            .expect("shares mutex")
            .push(MachineShareInfo {
                devices: None,
                display_name: user_id.to_owned(),
                machine_id: machine_id.to_owned(),
                public_key: public_key.to_owned(),
                role,
                user_id: user_id.to_owned(),
                upk: None,
            });
    }

    /// A share described the way a relay that has issue #180's fix describes it: `publicKey` is the
    /// oldest live device and `devices` is the whole set, oldest first.
    pub fn share_devices(
        &self,
        user_id: &str,
        devices: &[(&str, &str)],
        machine_id: &str,
        role: ShareRole,
    ) {
        self.shares
            .lock()
            .expect("shares mutex")
            .push(MachineShareInfo {
                devices: Some(
                    devices
                        .iter()
                        .map(|(id, key)| DeviceKey {
                            device_id: Some((*id).to_owned()),
                            public_key: (*key).to_owned(),
                            // Uncertified, which is what every device looks like today and what these
                            // fixtures are about -- the grantee set, not certificate verification.
                            cert: None,
                            sig: None,
                        })
                        .collect(),
                ),
                display_name: user_id.to_owned(),
                machine_id: machine_id.to_owned(),
                public_key: devices
                    .first()
                    .map_or_else(String::new, |(_, key)| (*key).to_owned()),
                role,
                user_id: user_id.to_owned(),
                upk: None,
            });
    }
}

#[async_trait::async_trait]
impl HttpTransport for StubRest {
    async fn send(&self, request: HttpRequest) -> cadre_archive::Result<HttpResponse> {
        self.requests
            .lock()
            .expect("requests mutex")
            .push(request.clone());
        let json = |value: serde_json::Value| {
            Ok(HttpResponse {
                status: 200,
                body: value.to_string().into_bytes(),
            })
        };
        if request.url.ends_with("/auth/challenge") {
            // A base64 nonce, because `sign_detached` signs a base64 *message*.
            return json(serde_json::json!({
                "challengeId": "c-1",
                "nonce": cadre_crypto::b64_encode(&[7u8; 32]),
            }));
        }
        if request.url.ends_with("/auth/verify") {
            let n = self
                .verifies
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.token_ttl.lock().expect("token ttl mutex").is_none() {
                return json(serde_json::json!({ "token": "jwt-token" }));
            }
            // Opaque, so the forwarder cannot read a lifetime and schedule a refresh: the only
            // thing that can replace an expired one is the `401` path, which is what this mode
            // exists to exercise end to end.
            let token = format!("jwt-token-{n}");
            self.issued
                .lock()
                .expect("issued mutex")
                .push((token.clone(), std::time::Instant::now()));
            return json(serde_json::json!({ "token": token }));
        }
        let unauthorized = || {
            self.unauthorized
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(HttpResponse {
                status: 401,
                body: br#"{"error":"unauthorized"}"#.to_vec(),
            })
        };
        if request.url.ends_with("/owner") {
            if !self.admits(&request, "the owner lookup") {
                return unauthorized();
            }
            if self
                .owner_concealed
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                return Ok(HttpResponse {
                    status: 401,
                    body: br#"{"error":"unauthorized"}"#.to_vec(),
                });
            }
            if let Some(answer) = self
                .owner_answer
                .lock()
                .expect("owner answer mutex")
                .clone()
            {
                return json(answer);
            }
            let second = self
                .owner_second_device
                .lock()
                .expect("owner device mutex")
                .clone();
            let Some((device_id, public_key)) = second else {
                return json(serde_json::json!({
                    "userId": self.owner_user_id,
                    "publicKey": self.owner.public_key,
                    "displayName": "Owner",
                }));
            };
            // The shape a #180-aware relay serves: `publicKey` is still the oldest device, so an
            // unaware daemon reads exactly what it always did, and `devices` carries both.
            return json(serde_json::json!({
                "userId": self.owner_user_id,
                "publicKey": self.owner.public_key,
                "devices": [
                    {"deviceId": "d-first", "publicKey": self.owner.public_key},
                    {"deviceId": device_id, "publicKey": public_key},
                ],
                "displayName": "Owner",
            }));
        }
        if request.url.ends_with("/share-manifest") {
            if !self.admits(&request, "the share-manifest read") {
                return unauthorized();
            }
            if let Some(manifest) = self
                .share_manifest
                .lock()
                .expect("share manifest mutex")
                .clone()
            {
                return json(manifest);
            }
            return Ok(HttpResponse {
                status: 404,
                body: br#"{"error":"no share manifest"}"#.to_vec(),
            });
        }
        if request.url.ends_with("/relay-key") {
            if !self.admits(&request, "the relay-key read") {
                return unauthorized();
            }
            let Some(key) = self.relay_key.lock().expect("relay key mutex").clone() else {
                let status = self
                    .relay_key_absent_status
                    .load(std::sync::atomic::Ordering::SeqCst);
                if status == 200 {
                    return json(serde_json::json!({ "held": false }));
                }
                return Ok(HttpResponse {
                    status,
                    body: br#"{"error":"not found"}"#.to_vec(),
                });
            };
            let workspace = self
                .relay_key_workspace
                .lock()
                .expect("relay key workspace mutex")
                .clone();
            return json(serde_json::json!({
                "held": true, "publicKey": key, "deviceId": "relay:0123456789abcdef",
                "workspaceId": workspace,
            }));
        }
        if request.url.ends_with("/keys") {
            self.key_fetches
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if !self.admits(&request, "the grant fetch") {
                return unauthorized();
            }
            let grants = self.grants.lock().expect("grants mutex").clone();
            if self
                .gate_next_keys
                .swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                self.keys_gate.notified().await;
            }
            return json(serde_json::Value::Array(grants));
        }
        if request.url.ends_with("/shares") {
            if !self.admits(&request, "the share list") {
                return unauthorized();
            }
            if !self.serves_shares.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(HttpResponse {
                    status: 404,
                    body: Vec::new(),
                });
            }
            let shares = self.shares.lock().expect("shares mutex").clone();
            return json(serde_json::to_value(shares).expect("shares serialize"));
        }
        if request.url.ends_with("/ice-servers") {
            let nth = self
                .ice_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if nth == 0
                && self
                    .gate_first_ice
                    .load(std::sync::atomic::Ordering::SeqCst)
            {
                self.ice_gate.notified().await;
            }
            return json(serde_json::json!({ "iceServers": [], "ttlSeconds": 3600 }));
        }
        panic!("unexpected request {} {}", request.method, request.url);
    }
}

// ---------------------------------------------------------------------------------------------
// The recording host
// ---------------------------------------------------------------------------------------------

/// What a [`TestHost`] saw.
#[derive(Default)]
pub struct HostLog {
    pub commands: Vec<(
        ClientCommand,
        String,
        Option<cadre_protocol::generated::Viewer>,
    )>,
    pub binaries: Vec<(BinaryFrameMessage, String)>,
    pub roles: Vec<(String, ShareRole)>,
    /// Users whose machine-level role the uplink retracted (issue #103's `revokeDefaultRole`).
    pub revoked_roles: Vec<String>,
    pub released: Vec<(String, String)>,
    pub external_presence: Vec<Presence>,
    pub signals: Vec<SignalMessage>,
    pub forks: Vec<cadre_protocol::generated::SessionForkEvent>,
    pub rotations: Vec<cadre_protocol::generated::SessionRotateKeyEvent>,
    /// `refresh_archive_relay_wraps(rotate)` calls, in order (#980).
    pub archive_relay_refreshes: Vec<bool>,
}

impl std::fmt::Debug for HostLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostLog")
            .field("commands", &self.commands.len())
            .field("binaries", &self.binaries.len())
            .finish_non_exhaustive()
    }
}

/// A [`ForwarderHost`] that records rather than acts.
pub struct TestHost {
    pub sessions: Mutex<Vec<SessionSummary>>,
    pub presence: Mutex<Vec<Presence>>,
    pub advertisement: Mutex<AdapterAdvertisement>,
    pub log: Mutex<HostLog>,
    pub binary: bool,
    /// Set to hand every inbound command's caller a canned reply, so a test can watch the reply
    /// come back out sealed and addressed.
    pub echo: Mutex<Option<cadre_protocol::generated::DaemonEvent>>,
    /// The same, on the bulk path.
    pub echo_binary: Mutex<Option<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)>>,
    /// An **owned** copy of every caller `handle` was given, kept past the end of the borrow.
    ///
    /// This is not bookkeeping: it is the capability `fs.writeFile` needs. Its bytes arrive as
    /// binary frames *after* the command, so `FsManager` stores the reply context in its pending
    /// table and answers minutes later — which a `&Caller` cannot express.
    pub retained: Mutex<Vec<Caller>>,
    /// Whoever `subscribe_events` handed a handler to — the uplink itself, once it has started.
    ///
    /// A real list rather than `Subscription::noop()`, so [`TestHost::broadcast`] can drive the
    /// daemon-broadcast path a composition root drives in production. A `noop` here would make
    /// every test in this crate pass whether or not the uplink subscribes at all, which is exactly
    /// how issue #177 survived a green suite.
    pub subscribers: Arc<Mutex<Vec<(u64, cadre_transport::host::EventHandler)>>>,
    pub next_subscriber: Mutex<u64>,
    /// How many times the whole roster was built. The forwarder must not build it per event.
    pub list_calls: std::sync::atomic::AtomicUsize,
}

impl std::fmt::Debug for TestHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TestHost").finish_non_exhaustive()
    }
}

impl TestHost {
    pub fn new(sessions: Vec<SessionSummary>) -> Arc<Self> {
        Arc::new(Self {
            sessions: Mutex::new(sessions),
            presence: Mutex::new(Vec::new()),
            advertisement: Mutex::new(AdapterAdvertisement::default()),
            log: Mutex::new(HostLog::default()),
            binary: true,
            echo: Mutex::new(None),
            echo_binary: Mutex::new(None),
            retained: Mutex::new(Vec::new()),
            subscribers: Arc::new(Mutex::new(Vec::new())),
            next_subscriber: Mutex::new(0),
            list_calls: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// Emit one event on the daemon's broadcast, as `SessionManager::on_event` would.
    ///
    /// Returns how many subscribers heard it, so a test can assert on the wiring itself and not
    /// only on what came out of the relay.
    pub fn broadcast(&self, event: &cadre_protocol::generated::DaemonEvent) -> usize {
        let handlers: Vec<cadre_transport::host::EventHandler> = self
            .subscribers
            .lock()
            .expect("subscribers mutex")
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in &handlers {
            handler(event);
        }
        handlers.len()
    }

    /// The owned callers `handle` kept, in arrival order.
    pub fn retained(&self) -> Vec<Caller> {
        self.retained.lock().expect("retained mutex").clone()
    }

    pub fn commands(&self) -> Vec<ClientCommand> {
        self.log
            .lock()
            .expect("log mutex")
            .commands
            .iter()
            .map(|(c, _, _)| c.clone())
            .collect()
    }

    pub fn connection_ids(&self) -> Vec<String> {
        self.log
            .lock()
            .expect("log mutex")
            .commands
            .iter()
            .map(|(_, id, _)| id.clone())
            .collect()
    }

    pub fn identities(&self) -> Vec<Option<cadre_protocol::generated::Viewer>> {
        self.log
            .lock()
            .expect("log mutex")
            .commands
            .iter()
            .map(|(_, _, v)| v.clone())
            .collect()
    }
}

impl ForwarderHost for TestHost {
    fn list_sessions(&self) -> Vec<SessionSummary> {
        self.list_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.sessions.lock().expect("sessions mutex").clone()
    }

    /// Answered without building the roster, as `ManagerHost` does.
    fn owns_session(&self, session_id: &str) -> bool {
        self.sessions
            .lock()
            .expect("sessions mutex")
            .iter()
            .any(|summary| summary.session_id == session_id)
    }

    fn subscribe_events(
        &self,
        handler: cadre_transport::host::EventHandler,
    ) -> cadre_transport::host::Subscription {
        let id = {
            let mut next = self.next_subscriber.lock().expect("next subscriber mutex");
            *next += 1;
            *next
        };
        self.subscribers
            .lock()
            .expect("subscribers mutex")
            .push((id, handler));
        // Unsubscribing has to really unsubscribe: `stop()` drops this, and a test that then
        // broadcasts must find nobody listening.
        let subscribers = Arc::clone(&self.subscribers);
        cadre_transport::host::Subscription::new(move || {
            subscribers
                .lock()
                .expect("subscribers mutex")
                .retain(|(held, _)| *held != id);
        })
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.retained
                .lock()
                .expect("retained mutex")
                .push(caller.clone());
            self.log.lock().expect("log mutex").commands.push((
                command,
                caller.connection_id().to_owned(),
                caller.identity().cloned(),
            ));
            let echo = self.echo.lock().expect("echo mutex").clone();
            if let Some(echo) = echo {
                caller.reply(echo);
            }
            let echo_binary = self.echo_binary.lock().expect("echo mutex").clone();
            if let Some((header, payload)) = echo_binary {
                caller.reply_binary(&header, &payload);
            }
        })
    }

    fn handles_binary(&self) -> bool {
        self.binary
    }

    fn handle_binary<'a>(
        &'a self,
        frame: BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.log
                .lock()
                .expect("log mutex")
                .binaries
                .push((frame, caller.connection_id().to_owned()));
        })
    }

    fn list_local_presence(&self) -> Vec<Presence> {
        self.presence.lock().expect("presence mutex").clone()
    }

    fn advertisement(&self) -> AdapterAdvertisement {
        self.advertisement
            .lock()
            .expect("advertisement mutex")
            .clone()
    }

    fn emit_external_presence(&self, presence: Presence) {
        self.log
            .lock()
            .expect("log mutex")
            .external_presence
            .push(presence);
    }

    fn set_default_role(&self, user_id: &str, role: ShareRole) {
        self.log
            .lock()
            .expect("log mutex")
            .roles
            .push((user_id.to_owned(), role));
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.log
            .lock()
            .expect("log mutex")
            .revoked_roles
            .push(user_id.to_owned());
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.log
            .lock()
            .expect("log mutex")
            .released
            .push((connection_id.to_owned(), session_id.to_owned()));
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.log.lock().expect("log mutex").forks.push(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.log.lock().expect("log mutex").rotations.push(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.log
            .lock()
            .expect("log mutex")
            .archive_relay_refreshes
            .push(rotate);
    }

    fn handle_signal(&self, signal: SignalMessage) {
        self.log.lock().expect("log mutex").signals.push(signal);
    }
}

// ---------------------------------------------------------------------------------------------
// Small builders
// ---------------------------------------------------------------------------------------------

/// One running session on `m-relay`.
pub fn summary(session_id: &str) -> SessionSummary {
    SessionSummary {
        repo_root: None,
        permission_mode: None,
        conversation_id: None,
        cwd: "C:/work".to_owned(),
        // Nothing in this crate derives or reads a title either; it forwards the row.
        title: None,
        title_pending: None,
        // Absent means not done: nothing in this crate reads the flag, it only forwards the row.
        done: None,
        user_named: None,
        cleanup_threat: None,
        parent_session_id: None,
        parent_tool_call_id: None,
        subagent_path: None,
        endpoint: None,
        last_seq: 4,
        machine_id: "m-local".to_owned(),
        mode: None,
        model: None,
        profile_id: None,
        pending_model: None,
        model_switch_defers: None,
        modified_at: None,
        name: "work".to_owned(),
        occupant: None,
        project_id: None,
        session_id: session_id.to_owned(),
        started_at: "2026-01-01T00:00:00.000Z".to_owned(),
        state: SessionState::Alive,
        status: SessionStatus::Running,
        tracked: None,
        vendor: Vendor::Claude,
        worktree_id: None,
        automated: None,
        branched_from: None,
        suspension: None,
        spawn_source: None,
        spawn_source_detail: None,
    }
}

/// A throwaway directory, removed when the test drops it.
///
/// Hand-rolled rather than pulling `tempfile` in: this crate's manifest argues about every
/// dependency, and one `create_dir_all` plus one `remove_dir_all` is not worth a transitive tree in
/// a workspace whose stated purpose is footprint.
pub struct TempDir(pub std::path::PathBuf);

impl TempDir {
    /// The same, for a test file that builds its own harness.
    pub fn new_public(tag: &str) -> Self {
        Self::new(tag)
    }

    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "cadre-forwarder-{tag}-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&path).expect("temp dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl std::fmt::Debug for TempDir {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("TempDir").field(&self.0).finish()
    }
}

/// A started forwarder, its stub relay, and everything a test needs to read what crossed.
pub struct Harness {
    pub relay: StubRelay,
    pub rest: Arc<StubRest>,
    pub host: Arc<TestHost>,
    pub keys: Arc<cadre_archive::SessionKeyStore>,
    pub forwarder: cadre_forwarder::RelayForwarder,
    pub machine: SigningKeyPairB64,
    pub logs: Arc<Mutex<Vec<String>>>,
    pub fence_dir: TempDir,
}

impl std::fmt::Debug for Harness {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Harness")
            .field("relay", &self.relay)
            .finish_non_exhaustive()
    }
}

/// Build and start a forwarder against a stub relay. `tweak` sets whatever the test is about.
///
/// The fence counter is pointed at a per-test temporary file, and that is not tidiness: the fence
/// path defaults to `~/.cadre`, and a test that exercised a relay fence would otherwise raise this
/// user's real counter — silently ordering their next real daemon start behind a number a test
/// invented.
pub async fn harness(
    machine_id: &str,
    sessions: Vec<SessionSummary>,
    tweak: impl FnOnce(&mut cadre_forwarder::RelayForwarderOptions),
) -> Harness {
    harness_with_rest(machine_id, sessions, |_| {}, tweak).await
}

/// The same, with a hook that runs against the stub REST surface **before** the forwarder starts.
///
/// `harness` starts the uplink, and `start` reads `/machines/:id/owner` immediately — so a test
/// about what the directory answers has no moment to arrange it afterwards.
pub async fn harness_with_rest(
    machine_id: &str,
    sessions: Vec<SessionSummary>,
    arrange: impl FnOnce(&Arc<StubRest>),
    tweak: impl FnOnce(&mut cadre_forwarder::RelayForwarderOptions),
) -> Harness {
    use cadre_forwarder::{MachineIdentity, RelayForwarder, RelayForwarderOptions};

    let relay = StubRelay::start(machine_id).await;
    let rest = StubRest::new();
    arrange(&rest);
    let host = TestHost::new(sessions);
    let keys = Arc::new(cadre_archive::SessionKeyStore::new());
    let machine = generate_signing_key_pair();
    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let fence_dir = TempDir::new(machine_id);

    let sink = Arc::clone(&logs);
    let mut options = RelayForwarderOptions::new(
        relay.url(),
        "binding-1",
        MachineIdentity {
            machine_id: machine_id.to_owned(),
            public_key: machine.public_key.clone(),
            secret_key: machine.secret_key.clone(),
        },
        Arc::clone(&host) as Arc<dyn ForwarderHost>,
        Arc::clone(&rest) as Arc<dyn HttpTransport>,
        Arc::clone(&keys),
    );
    options.log = Some(Arc::new(move |line: &str| {
        sink.lock().expect("log mutex").push(line.to_owned());
    }));
    options.fence = Some(cadre_archive::ClaimOptions {
        path: Some(fence_dir.0.join("fence-counter")),
        writer_id: Some(format!("w-{machine_id}")),
    });
    tweak(&mut options);

    let forwarder = RelayForwarder::new(options);
    forwarder.start().await.expect("the uplink starts");
    Harness {
        relay,
        rest,
        host,
        keys,
        forwarder,
        machine,
        logs,
        fence_dir,
    }
}

/// Deliver one client → machine frame the way the relay does: sealed, and **sender-stamped**.
pub fn deliver(
    harness: &Harness,
    machine_id: &str,
    key: &str,
    command: serde_json::Value,
    sender: Option<&str>,
) {
    let sealed = cadre_crypto::secretbox_seal(&command.to_string(), key).expect("seal");
    let mut frame = serde_json::json!({
        "type": "relay.frame",
        "scope": "machine",
        "machineId": machine_id,
        "nonce": sealed.nonce,
        "ciphertext": sealed.ciphertext,
    });
    if let Some(sender) = sender {
        frame["senderUserId"] = serde_json::Value::String(sender.to_owned());
    }
    harness.relay.push("frame", frame);
}

/// Deliver one frame with the scope, session id and **plaintext** a test chooses.
///
/// [`deliver`] cannot express any of the three: it is machine-scoped, and it serialises a JSON
/// value, so a payload that is not JSON at all — one of the inbound drops issue #183 is about — has
/// no way to reach the daemon through it.
pub fn deliver_sealed(
    harness: &Harness,
    machine_id: &str,
    scope: &str,
    session_id: Option<&str>,
    key: &str,
    plaintext: &str,
    sender: Option<&str>,
) {
    let sealed = cadre_crypto::secretbox_seal(plaintext, key).expect("seal");
    let mut frame = serde_json::json!({
        "type": "relay.frame",
        "scope": scope,
        "machineId": machine_id,
        "nonce": sealed.nonce,
        "ciphertext": sealed.ciphertext,
    });
    if let Some(session_id) = session_id {
        frame["sessionId"] = serde_json::Value::String(session_id.to_owned());
    }
    if let Some(sender) = sender {
        frame["senderUserId"] = serde_json::Value::String(sender.to_owned());
    }
    harness.relay.push("frame", frame);
}

/// Block until a log line matching `matches` is recorded, or fail loudly with everything that was.
pub async fn wait_for_log(harness: &Harness, what: &str, matches: impl Fn(&str) -> bool) -> String {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if let Some(line) = harness
            .logs
            .lock()
            .expect("log mutex")
            .iter()
            .find(|line| matches(line))
            .cloned()
        {
            return line;
        }
        if tokio::time::Instant::now() >= deadline {
            let seen = harness.logs.lock().expect("log mutex").join("\n  ");
            panic!("timed out waiting for {what}; the daemon logged:\n  {seen}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// Open a sealed frame the machine sent.
pub fn open_frame(frame: &RelayFrame, key: &str) -> serde_json::Value {
    let plain = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        },
        key,
    )
    .expect("the scope key opens the frame");
    serde_json::from_str(&plain).expect("the plaintext is JSON")
}

/// Open a grant with the grantee's own secret key — what a real client does on receipt.
pub fn open_grant(grant: &KeyGrant, grantee_secret_key: &str) -> Option<String> {
    let sender = cadre_crypto::convert_public_key(&grant.sender_public_key)?;
    let recipient = cadre_crypto::convert_secret_key(grantee_secret_key).ok()?;
    cadre_crypto::box_open(
        &cadre_crypto::Sealed {
            nonce: grant.nonce.clone(),
            ciphertext: grant.boxed_key.clone(),
        },
        &sender,
        &recipient,
    )
}

/// The machine key from a recording, opened as the owner.
pub fn machine_key(recorded: &Recorded, owner_secret_key: &str) -> String {
    let grant = recorded
        .grants()
        .into_iter()
        .find(|grant| grant.scope == cadre_protocol::generated::FrameScope::Machine)
        .expect("a machine-scope grant was published");
    open_grant(&grant, owner_secret_key).expect("the owner can open the machine grant")
}

/// Decode a registry session's `encryptedMeta` under `key`.
pub fn open_meta(session: &RegistrySession, key: &str) -> serde_json::Value {
    let sealed: HashMap<String, String> =
        serde_json::from_str(&session.encrypted_meta).expect("encryptedMeta is JSON");
    let plain = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
            nonce: sealed["nonce"].clone(),
            ciphertext: sealed["ciphertext"].clone(),
        },
        key,
    )
    .expect("the session key opens its own meta");
    serde_json::from_str(&plain).expect("meta is JSON")
}
