//! `RelayTransportClient`, against a stub relay that speaks `docs/relay-ws-protocol.md`.
//!
//! # What this suite is a port of, and what it deliberately is not
//!
//! `packages/transport/src/relay-client.test.ts` is the specification, and it has 40 cases. **Eight
//! of them drive a WebRTC peer** — the offer signal, the channel preference, the re-establish
//! backoff, the channel/floor split of one transfer — and this transport has no data path, so those
//! eight are not ported and are named here rather than quietly missing:
//!
//! - "reports p2p transport info when the data path is open"
//! - "sends the offer signal and prefers the open data channel for frames"
//! - "delivers inbound channel frames through onEvent like socket frames"
//! - "re-establishes a closed data path with a new peerId under backoff, floor meanwhile"
//! - "rides the WebRTC data channel when it is open, and the socket floor when it is not"
//! - "receives a binary frame back over the data channel"
//! - "splits it into chunks that each fit, instead of falling to the relay hop"
//! - "reassembles a transfer that starts on the channel and finishes on the socket floor"
//!
//! Two more are ported in a **floor** form rather than skipped, because the behaviour they assert
//! is about the split and not about the channel: "copies the routing scope onto each chunk" and
//! "still uses the relay floor for an oversized frame it cannot split".
//!
//! One is folded into another: "re-joins rooms, re-fetches grants, and restarts the data path after
//! a relay drop" keeps its first two thirds.
//!
//! # Why a stub relay
//!
//! Same division `tests/common/mod.rs` records: every rule the *relay* enforces is fenced against
//! the real Go binary in `kax-relay-client/tests/live_relay.rs`, and what is under test here is
//! the layer above — which key seals a frame, which grants are refused, what happens to a message
//! too large for one packet. The relay's role in all of that is to carry bytes.

#![allow(clippy::too_many_lines)] // the ported cases keep the TypeScript's shape

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use kax_archive::HttpTransport;
use kax_crypto::{
    box_seal, convert_public_key, convert_secret_key, generate_signing_key_pair,
    generate_symmetric_key, secretbox_open, secretbox_seal, SigningKeyPairB64,
};
use kax_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use kax_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, FrameScope, KeyGrant, RelayFrame, SessionAttach,
    SessionDetach, SessionInput, SessionList,
};
use kax_relay_client::RelayClientOptions;
use kax_transport::binary_frame::{from_binary_envelope, BinaryFrame};
use kax_transport::host::Subscription;
use kax_transport::session_transport::{SessionTransport, TransportCloseInfo, TransportMode};
use kax_webrtc::chunking::{
    chunk_binary_frame, chunk_text_frame, BinaryChunkReassembler, ChunkOptions,
    ChunkReassemblerLimits, TRANSPORT_CHUNK,
};

use common::{StubRelay, StubRest};

const MACHINE_ID: &str = "m-1";

/// Everything a case needs, wired the way `beforeEach` wires it in the TypeScript.
struct Harness {
    relay: StubRelay,
    rest: Arc<StubRest>,
    machine: SigningKeyPairB64,
    user: SigningKeyPairB64,
    machine_key: String,
    session_key: String,
    client: Arc<RelayTransportClient>,
    logs: Arc<Mutex<Vec<String>>>,
    events: Arc<Mutex<Vec<DaemonEvent>>>,
    binaries: Arc<Mutex<Vec<BinaryFrame>>>,
    closes: Arc<Mutex<Vec<TransportCloseInfo>>>,
    /// Held so the registrations outlive the case: a `Subscription` unsubscribes on drop.
    _subscriptions: Vec<Subscription>,
}

impl Harness {
    /// A grant for `key` in `scope`, sealed by the machine's identity to the user's.
    fn grant_from(
        &self,
        sender: &SigningKeyPairB64,
        scope: FrameScope,
        key: &str,
        session_id: Option<&str>,
    ) -> KeyGrant {
        let sealed = box_seal(
            key,
            &convert_public_key(&self.user.public_key).expect("the user key converts"),
            &convert_secret_key(&sender.secret_key).expect("the sender key converts"),
        )
        .expect("seal");
        KeyGrant {
            boxed_key: sealed.ciphertext,
            grantee_user_id: "u-1".to_owned(),
            grantee_device_id: None,
            key_id: None,
            machine_id: MACHINE_ID.to_owned(),
            nonce: sealed.nonce,
            scope,
            sender_public_key: sender.public_key.clone(),
            session_id: session_id.map(str::to_owned),
        }
    }

    fn grant(&self, scope: FrameScope, key: &str, session_id: Option<&str>) -> KeyGrant {
        let machine = self.machine.clone();
        self.grant_from(&machine, scope, key, session_id)
    }

    /// Push one sealed relay → client frame, the way the relay routes one.
    fn deliver(
        &self,
        scope: FrameScope,
        session_id: Option<&str>,
        key: &str,
        body: &serde_json::Value,
    ) {
        let sealed = secretbox_seal(&body.to_string(), key).expect("seal");
        let mut frame = serde_json::json!({
            "type": "relay.frame",
            "scope": if scope == FrameScope::Machine { "machine" } else { "session" },
            "machineId": MACHINE_ID,
            "nonce": sealed.nonce,
            "ciphertext": sealed.ciphertext,
        });
        if let Some(session_id) = session_id {
            frame["sessionId"] = serde_json::Value::String(session_id.to_owned());
        }
        self.relay.push("frame", frame);
    }

    /// Every frame the client put on the wire.
    fn frames(&self) -> Vec<RelayFrame> {
        self.relay.recorded().frames()
    }

    async fn wait_for_frames(&self, count: usize) -> Vec<RelayFrame> {
        self.relay
            .wait_for(&format!("{count} frames"), |recorded| {
                recorded.frames().len() >= count
            })
            .await;
        self.frames()
    }

    fn logged(&self) -> String {
        self.logs.lock().expect("log mutex").join(" ")
    }
}

/// Build a connected client. `tweak` runs before `connect`.
async fn connected(tweak: impl FnOnce(&mut RelayTransportClientOptions)) -> Harness {
    let harness = built(tweak).await;
    harness.client.connect().await.expect("the client connects");
    harness
}

/// Build a client and publish the two default grants, but do **not** connect.
async fn built(tweak: impl FnOnce(&mut RelayTransportClientOptions)) -> Harness {
    let relay = StubRelay::start("u-1").await;
    let rest = StubRest::new();
    let machine = generate_signing_key_pair();
    let user = generate_signing_key_pair();
    let machine_key = generate_symmetric_key();
    let session_key = generate_symmetric_key();
    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let sink = Arc::clone(&logs);
    let mut options = RelayTransportClientOptions::new(
        relay.url(),
        MACHINE_ID,
        RelayIdentity {
            user_id: "u-1".to_owned(),
            public_key: user.public_key.clone(),
            secret_key: user.secret_key.clone(),
        },
        Arc::clone(&rest) as Arc<dyn HttpTransport>,
    );
    options.log = Some(Arc::new(move |line: &str| {
        sink.lock().expect("log mutex").push(line.to_owned());
    }));
    tweak(&mut options);

    let client = RelayTransportClient::new(options);
    let events: Arc<Mutex<Vec<DaemonEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let binaries: Arc<Mutex<Vec<BinaryFrame>>> = Arc::new(Mutex::new(Vec::new()));
    let closes: Arc<Mutex<Vec<TransportCloseInfo>>> = Arc::new(Mutex::new(Vec::new()));

    let seen = Arc::clone(&events);
    let bytes = Arc::clone(&binaries);
    let ended = Arc::clone(&closes);
    let subscriptions = vec![
        client.on_event(Arc::new(move |event: &DaemonEvent| {
            seen.lock().expect("events mutex").push(event.clone());
        })),
        client
            .on_binary(Arc::new(move |frame: &BinaryFrame| {
                bytes.lock().expect("binaries mutex").push(frame.clone());
            }))
            .expect("this transport can receive binary frames"),
        client.on_close(Arc::new(move |info: &TransportCloseInfo| {
            ended.lock().expect("closes mutex").push(info.clone());
        })),
    ];

    let harness = Harness {
        relay,
        rest,
        machine,
        user,
        machine_key,
        session_key,
        client,
        logs,
        events,
        binaries,
        closes,
        _subscriptions: subscriptions,
    };
    // The two grants `beforeEach` publishes: the machine key, and `s-1`'s session key.
    let machine_grant = harness.grant(FrameScope::Machine, &harness.machine_key.clone(), None);
    let session_grant = harness.grant(
        FrameScope::Session,
        &harness.session_key.clone(),
        Some("s-1"),
    );
    harness.rest.grant(&machine_grant);
    harness.rest.grant(&session_grant);
    harness
}

/// Open a frame the client sent.
fn open(frame: &RelayFrame, key: &str) -> Option<serde_json::Value> {
    let plain = secretbox_open(
        &kax_crypto::Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        },
        key,
    )?;
    serde_json::from_str(&plain).ok()
}

/// Wait for a condition the relay's recording cannot see — an event delivered, a close announced.
async fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !ready() {
        if tokio::time::Instant::now() > deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Nothing has happened, and asserting that needs a window rather than a poll.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(80)).await;
}

fn session_list() -> ClientCommand {
    ClientCommand::SessionList(SessionList {
        r#type: SessionList::TYPE.to_owned(),
    })
}

fn session_input(session_id: &str, text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        client_msg_id: "c-1".to_owned(),
        session_id: session_id.to_owned(),
        text: text.to_owned(),
        r#type: SessionInput::TYPE.to_owned(),
        user_id: "u-1".to_owned(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn a_session_event(session_id: &str, kind: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "session.event",
        "sessionId": session_id,
        "seq": 1,
        "ts": "2026-08-16T00:00:00.000Z",
        "event": { "kind": kind, "data": {} },
    })
}

// ---------------------------------------------------------------------------------------------
// connect, rooms, grants
// ---------------------------------------------------------------------------------------------

/// "connects: auth, machine.join, grant fetch + unbox; sends encrypted machine-scope commands".
#[tokio::test]
async fn it_authenticates_joins_the_machine_room_and_seals_a_machine_scope_command() {
    let harness = connected(|_| {}).await;

    assert_eq!(harness.relay.rooms(), vec![format!("machine:{MACHINE_ID}")]);
    assert_eq!(harness.rest.key_fetches(), 1);

    harness.client.send(&session_list());
    let frames = harness.wait_for_frames(1).await;
    assert_eq!(frames[0].scope, FrameScope::Machine);
    // The relay sees no command: `session.list` appears nowhere in what crossed it.
    assert!(!serde_json::to_string(&frames[0])
        .expect("serialize")
        .contains("session.list"));
    assert_eq!(
        open(&frames[0], &harness.machine_key),
        Some(serde_json::json!({ "type": "session.list" }))
    );
}

/// "rejects connect when machine.join is denied".
#[tokio::test]
async fn a_denied_machine_join_fails_the_connect() {
    let harness = built(|_| {}).await;
    harness.relay.deny_room(&format!("machine:{MACHINE_ID}"));

    let err = harness
        .client
        .connect()
        .await
        .expect_err("the join is denied");
    assert!(format!("{err}").contains("machine.join denied"), "{err}");
    harness.relay.wait_hung_up("the denied connection").await;
}

#[tokio::test]
async fn a_machine_join_timeout_closes_the_socket_before_a_retry() {
    let harness = built(|options| {
        let websocket_url = options.relay_url.replacen("http://", "ws://", 1);
        let mut relay_client = RelayClientOptions::new(websocket_url);
        relay_client.ack_timeout = Duration::from_millis(200);
        options.relay_client = Some(relay_client);
    })
    .await;
    harness.relay.pause_machine_acks(true);

    let err = harness
        .client
        .connect()
        .await
        .expect_err("the first join times out");
    assert!(err.to_string().contains("ack timeout"), "{err}");
    harness.relay.wait_hung_up("the timed-out connection").await;

    harness.relay.pause_machine_acks(false);
    harness.client.connect().await.expect("the retry connects");
    harness.client.send(&session_list());
    harness.wait_for_frames(1).await;
    harness.client.close().await;
}

/// "re-joins rooms, re-fetches grants … after a relay drop", minus the data path.
///
/// The re-join is `kax-relay-client`'s membership replay — this asserts that the client above it
/// does not lose the room, and that the **grants** it owns are fetched again.
#[tokio::test]
async fn a_relay_drop_replays_the_rooms_and_re_fetches_the_grants() {
    let harness = connected(|_| {}).await;
    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
    until("the session room to be joined", || {
        harness.relay.rooms().contains(&"session:s-1".to_owned())
    })
    .await;
    let fetches_before = harness.rest.key_fetches();

    harness.relay.cut();

    until("both rooms to be replayed on the new connection", || {
        let rooms = harness.relay.rooms();
        rooms
            .iter()
            .filter(|room| *room == &format!("machine:{MACHINE_ID}"))
            .count()
            >= 2
            && rooms.iter().filter(|room| *room == "session:s-1").count() >= 2
    })
    .await;
    until("the grants to be re-fetched", || {
        harness.rest.key_fetches() > fetches_before
    })
    .await;
}

/// "session.attach joins the room before the frame goes out".
#[tokio::test]
async fn an_attach_joins_the_room_before_its_frame() {
    let harness = connected(|_| {}).await;

    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));

    let frames = harness.wait_for_frames(1).await;
    assert!(harness.relay.rooms().contains(&"session:s-1".to_owned()));
    assert_eq!(frames[0].scope, FrameScope::Session);
    assert_eq!(frames[0].session_id.as_deref(), Some("s-1"));
    assert_eq!(
        open(&frames[0], &harness.session_key).and_then(|value| value
            .get("type")
            .and_then(|t| t.as_str())
            .map(str::to_owned)),
        Some("session.attach".to_owned())
    );
    // The ordering, read off the recording rather than assumed: the join envelope was recorded
    // before the frame envelope. This is the assertion that fails if the join stops being awaited.
    let recorded = harness.relay.recorded();
    let join = recorded
        .envelopes
        .iter()
        .position(|envelope| {
            envelope.name == "room" && format!("{:?}", envelope.data).contains("s-1")
        })
        .expect("the join was recorded");
    let frame = recorded
        .envelopes
        .iter()
        .position(|envelope| envelope.name == "frame")
        .expect("the frame was recorded");
    assert!(join < frame, "the room join must precede the frame");
}

/// **Issue #183.** A session-scoped command sent while the attach's room join is still in flight
/// waits for the join instead of being put on the wire ahead of it.
///
/// The relay forwards a session-scoped frame only from a client that is in that session's room
/// (`server.go`'s `onUserFrame`), and it drops one from outside it with no ack and no log. So a
/// frame emitted in this window is not "early", it is **gone** — which is what made `kax attach`'s
/// first `session.input` vanish with empty stderr on the client and nothing in the daemon's log.
///
/// The window is real and not synthetic: `verbs::stdin_lines` starts reading stdin before
/// `connect()` is called, so a line typed while the CLI was still connecting is handed to the input
/// loop microseconds after the attach. The stub's stall only makes a relay round trip long enough
/// to assert inside.
#[tokio::test]
async fn a_session_command_sent_during_the_attach_join_waits_for_it() {
    let harness = connected(|_| {}).await;
    harness
        .relay
        .stall_session_joins(Duration::from_millis(300));

    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
    // What the user typed while the CLI was connecting, delivered the instant the input loop is
    // reached — with nothing awaited in between, exactly as `session_client.rs::drive` does it.
    harness
        .client
        .send(&session_input("s-1", "the first thing the user types"));

    // Nothing may leave while the join is outstanding, the input least of all.
    settle().await;
    assert!(
        harness.frames().is_empty(),
        "a session-scoped frame left before the room was joined: {:?}",
        harness.frames()
    );

    // Then both, in the order they were sent.
    let frames = harness.wait_for_frames(2).await;
    let kinds: Vec<String> = frames
        .iter()
        .filter_map(|frame| open(frame, &harness.session_key))
        .filter_map(|value| {
            value
                .get("type")
                .and_then(|t| t.as_str())
                .map(str::to_owned)
        })
        .collect();
    assert_eq!(
        kinds,
        vec!["session.attach".to_owned(), "session.input".to_owned()]
    );
    let recorded = harness.relay.recorded();
    let join = recorded
        .envelopes
        .iter()
        .position(|envelope| {
            envelope.name == "room" && format!("{:?}", envelope.data).contains("s-1")
        })
        .expect("the join was recorded");
    let first_frame = recorded
        .envelopes
        .iter()
        .position(|envelope| envelope.name == "frame")
        .expect("a frame was recorded");
    assert!(
        join < first_frame,
        "the room join must precede every session-scoped frame"
    );
}

/// The gate is **only** for a session being attached: a client that never attached — the spawning
/// terminal of #181, whose own defect is filed separately — keeps sending immediately rather than
/// waiting for a join that will never happen.
#[tokio::test]
async fn a_session_command_without_an_attach_is_not_held() {
    let harness = connected(|_| {}).await;
    harness
        .relay
        .stall_session_joins(Duration::from_millis(300));

    harness
        .client
        .send(&session_input("s-1", "no attach preceded this"));

    let frames = harness.wait_for_frames(1).await;
    assert_eq!(
        open(&frames[0], &harness.session_key).and_then(|value| value
            .get("type")
            .and_then(|t| t.as_str())
            .map(str::to_owned)),
        Some("session.input".to_owned())
    );
}

/// A **denied** join opens the gate too, **and says so**. `join_session` is bounded by the client's
/// ack timeout and answers `Err` rather than hanging, so nothing a user typed is stranded by a relay
/// that refused.
///
/// The line is the other half and is not optional: the relay forwards a session-scoped frame only
/// from a member of the room, so everything released here is discarded on arrival. Releasing it in
/// silence would move #183 rather than fix it — an independent review caught exactly that in the
/// first draft.
#[tokio::test]
async fn a_denied_session_join_releases_what_was_held_and_reports_it() {
    let harness = connected(|_| {}).await;
    harness.relay.deny_room("session:s-1");

    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
    harness
        .client
        .send(&session_input("s-1", "typed into a room the relay refused"));

    let frames = harness.wait_for_frames(2).await;
    let kinds: Vec<String> = frames
        .iter()
        .filter_map(|frame| open(frame, &harness.session_key))
        .filter_map(|value| {
            value
                .get("type")
                .and_then(|t| t.as_str())
                .map(str::to_owned)
        })
        .collect();
    assert_eq!(
        kinds,
        vec!["session.attach".to_owned(), "session.input".to_owned()]
    );

    until("the refused join to be reported", || {
        harness.logged().contains("did not admit")
    })
    .await;
    let logged = harness.logged();
    assert!(
        logged.contains("s-1"),
        "the line must name the session: {logged}"
    );
}

#[tokio::test]
async fn desktop_client_requires_relay_admission_before_releasing_input() {
    let harness = connected(|o| {
        o.enable_webrtc();
        o.relay_only = true;
    })
    .await;
    harness.relay.deny_room("session:s-1");
    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".into(),
            r#type: SessionAttach::TYPE.into(),
        }));
    harness.client.send(&session_input("s-1", "denied"));
    until("the refused join to be reported", || {
        harness.logged().contains("join failed")
    })
    .await;
    assert_eq!(harness.client.held_frame_count(), 0);
    harness.client.send(&session_input("s-1", "still denied"));
    assert!(harness.frames().is_empty());
    harness.client.close().await;
}

/// A `session.detach` that arrives while the attach's join is still in flight leaves the room
/// **after** its own frame, not before the join it is undoing.
///
/// Sending the leave immediately is what the pre-gate code did, and with the gate holding the detach
/// frame it becomes actively wrong: the leave reaches a relay that has not yet put this client in
/// the room, so it is a no-op, and the join that lands afterwards adds a relay viewer that no leave
/// will ever retire — a ghost in the session's presence list. (Raised by an independent review.)
#[tokio::test]
async fn a_detach_during_the_attach_join_leaves_the_room_after_its_frame() {
    let harness = connected(|_| {}).await;
    harness
        .relay
        .stall_session_joins(Duration::from_millis(300));

    harness
        .client
        .send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: SessionAttach::TYPE.to_owned(),
        }));
    harness
        .client
        .send(&ClientCommand::SessionDetach(SessionDetach {
            session_id: "s-1".to_owned(),
            r#type: SessionDetach::TYPE.to_owned(),
        }));

    until("the leave", || {
        harness.relay.rooms().contains(&"leave:s-1".to_owned())
    })
    .await;
    let recorded = harness.relay.recorded();
    let position = |what: &str| -> usize {
        recorded
            .envelopes
            .iter()
            .position(|envelope| match what {
                "join" => {
                    envelope.name == "room"
                        && format!("{:?}", envelope.data).contains("session.join")
                }
                "leave" => {
                    envelope.name == "room"
                        && format!("{:?}", envelope.data).contains("session.leave")
                }
                _ => envelope.name == "frame",
            })
            .unwrap_or_else(|| panic!("no {what} was recorded: {:?}", recorded.envelopes))
    };
    assert!(
        position("join") < position("frame"),
        "the join precedes the frames"
    );
    assert!(
        position("frame") < position("leave"),
        "the leave must follow the detach frame, not race the join: {:?}",
        harness.relay.rooms()
    );
}

/// "session.detach leaves the room".
#[tokio::test]
async fn a_detach_leaves_the_room() {
    let harness = connected(|_| {}).await;

    harness
        .client
        .send(&ClientCommand::SessionDetach(SessionDetach {
            session_id: "s-1".to_owned(),
            r#type: SessionDetach::TYPE.to_owned(),
        }));

    until("the leave", || {
        harness.relay.rooms().contains(&"leave:s-1".to_owned())
    })
    .await;
}

// ---------------------------------------------------------------------------------------------
// inbound
// ---------------------------------------------------------------------------------------------

/// "decrypts inbound frames and drops garbage".
#[tokio::test]
async fn an_inbound_frame_is_opened_and_everything_unreadable_is_dropped() {
    let harness = connected(|_| {}).await;
    let event = a_session_event("s-1", "assistant_text");

    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &harness.session_key,
        &event,
    );
    // Ciphertext that is not: dropped by the seal.
    harness.relay.push(
        "frame",
        serde_json::json!({
            "type": "relay.frame", "scope": "session", "machineId": MACHINE_ID,
            "sessionId": "s-1", "nonce": "x", "ciphertext": "y",
        }),
    );
    // Not a frame at all: dropped by the schema.
    harness
        .relay
        .push("frame", serde_json::json!({ "garbage": true }));
    // Another machine's frame: dropped by the machine-id check, which is what keeps a pooled
    // client from opening a sibling's traffic.
    let sealed = secretbox_seal(&event.to_string(), &harness.session_key).expect("seal");
    harness.relay.push(
        "frame",
        serde_json::json!({
            "type": "relay.frame", "scope": "session", "machineId": "other",
            "sessionId": "s-1", "nonce": sealed.nonce, "ciphertext": sealed.ciphertext,
        }),
    );

    until("one event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
    settle().await;
    let events = harness.events.lock().expect("events mutex");
    assert_eq!(events.len(), 1);
    assert_eq!(serde_json::to_value(&events[0]).expect("serialize"), event);
}

/// "re-fetches grants once when a frame arrives for an unknown session key".
#[tokio::test]
async fn a_frame_for_an_unknown_session_provokes_exactly_one_re_fetch() {
    let harness = connected(|_| {}).await;
    let late_key = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-2"));
    harness.rest.grant(&grant);
    harness
        .rest
        .gate_next_keys
        .store(true, std::sync::atomic::Ordering::SeqCst);

    let event = a_session_event("s-2", "status");
    harness.deliver(FrameScope::Session, Some("s-2"), &late_key, &event);

    until("the re-fetch request", || harness.rest.key_fetches() >= 2).await;
    assert!(!harness.client.has_session_key("s-2"));
    harness.rest.keys_gate.notify_one();
    until("the fetched session key to be installed", || {
        harness.client.has_session_key("s-2")
    })
    .await;
    // The frame itself is gone — dropped, not queued. `relay-client.ts` does not replay it either.
    assert!(harness.events.lock().expect("events mutex").is_empty());

    // ...and the key that arrived with the re-fetch makes the *next* frame readable.
    let mut second = event;
    second["seq"] = serde_json::json!(2);
    harness.deliver(FrameScope::Session, Some("s-2"), &late_key, &second);
    until("the second frame", || {
        !harness.events.lock().expect("events mutex").is_empty()
    })
    .await;
    settle().await;
    let events = harness.events.lock().expect("events mutex");
    assert_eq!(events.len(), 1);
    assert_eq!(serde_json::to_value(&events[0]).expect("serialize"), second);
    assert_eq!(harness.rest.key_fetches(), 2);
}

/// **new.** A key this client *holds* that does not open the frame is a rotation it did not receive,
/// and it used to be indistinguishable from nothing arriving at all: the branch above re-fetches
/// grants for a key it never had, while a key that no longer works returned in silence — no log, no
/// re-fetch, deaf for the life of the connection.
///
/// Chased down from a real relay. `kax attach` to a session whose machine had restarted printed
/// nothing on either stream for 25 seconds. The machine mints a new session key when it restarts and
/// publishes a new grant; a client that had already fetched the old one sealed its attach with it
/// (so the send looked fine), and every frame that came back was discarded here.
#[tokio::test]
async fn a_frame_under_a_rotated_key_is_reported_and_provokes_a_re_fetch() {
    let harness = connected(|_| {}).await;
    let rotated = generate_symmetric_key();
    // The grant the machine published after rotating, which this client has not fetched yet.
    let grant = harness.grant(FrameScope::Session, &rotated, Some("s-1"));
    harness.rest.grant(&grant);

    let event = a_session_event("s-1", "assistant_text");
    // Sealed under the *new* key while this client still holds the old one.
    harness.deliver(FrameScope::Session, Some("s-1"), &rotated, &event);

    until("the one-shot re-fetch", || harness.rest.key_fetches() == 2).await;
    settle().await;
    assert!(
        harness.events.lock().expect("events mutex").is_empty(),
        "the frame itself is lost — grants can be re-fetched, a frame cannot be re-requested"
    );
    let logged = harness.logged();
    assert!(
        logged.contains("could not open a session frame"),
        "{logged}"
    );
    assert!(
        logged.contains("session=s-1"),
        "it must name the scope it went deaf on: {logged}"
    );

    // The key that arrived with the re-fetch makes the next frame readable, which is the whole point
    // of re-fetching at all.
    harness.deliver(FrameScope::Session, Some("s-1"), &rotated, &event);
    until("the second frame", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
}

/// Once per scope, not once per frame: a machine sending a stream under a key this client cannot open
/// would otherwise produce a log that grows with the session's traffic.
#[tokio::test]
async fn an_unopenable_scope_is_reported_once_however_many_frames_arrive() {
    let harness = connected(|_| {}).await;
    let rotated = generate_symmetric_key();
    let event = a_session_event("s-1", "assistant_text");

    for _ in 0..4 {
        harness.deliver(FrameScope::Session, Some("s-1"), &rotated, &event);
    }
    until("the re-fetch", || harness.rest.key_fetches() == 2).await;
    settle().await;

    let logged = harness.logged();
    assert_eq!(
        logged.matches("could not open a session frame").count(),
        1,
        "one line for the scope, not one per frame: {logged}"
    );
    // **Exactly one extra fetch, asserted after the first has settled.** `refetch_once` only
    // coalesces fetches that overlap, so a per-frame call would start a fresh one as soon as this one
    // finished; `>= 2` could not tell the two apart. The fetch here returns no grant for `s-1`, so
    // nothing retires the report, and four more unopenable frames must add nothing. (Sharpened by an
    // independent review.)
    for _ in 0..4 {
        harness.deliver(FrameScope::Session, Some("s-1"), &rotated, &event);
    }
    settle().await;
    assert_eq!(
        harness.rest.key_fetches(),
        2,
        "one attempt per scope, not one per frame"
    );
    assert_eq!(
        harness
            .logged()
            .matches("could not open a session frame")
            .count(),
        1,
        "and still one line"
    );
}

/// Issue #870: a revocation rotates every scope key. A reply the machine queued on a data channel
/// under the old key can arrive after the new grant, so the key a grant replaced still opens inbound
/// frames -- and commands go out under the new one. Red before the fix: the old-key frame is dropped.
#[tokio::test]
async fn a_frame_under_the_key_a_rotation_replaced_still_opens() {
    let harness = connected(|_| {}).await;
    let rotated = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &rotated, Some("s-1"));
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": grant }),
    );
    until("the rotated grant to land", || {
        harness.deliver(
            FrameScope::Session,
            Some("s-1"),
            &rotated,
            &a_session_event("s-1", "status"),
        );
        !harness.events.lock().expect("events mutex").is_empty()
    })
    .await;
    settle().await;
    let before = harness.events.lock().expect("events mutex").len();

    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &harness.session_key,
        &a_session_event("s-1", "assistant_text"),
    );
    until("the frame under the replaced key", || {
        harness.events.lock().expect("events mutex").len() == before + 1
    })
    .await;

    let sent_before = harness.frames().len();
    harness
        .client
        .send(&session_input("s-1", "after the rotation"));
    let frames = harness.wait_for_frames(sent_before + 1).await;
    assert!(
        open(&frames[sent_before], &rotated).is_some(),
        "a command after the rotation must be sealed under the new key"
    );
}

/// Issue #870, from the independent review: a grant fetch already in flight when a rotated grant is
/// pushed returns the rows as they stood before it. Applying them would put the old key back -- the
/// one a revoked user holds -- and demote the new one to the inbound fallback, where it keeps frames
/// opening and so hides the rollback while every command goes out under the old key. Red before the
/// fix: the command after the stale fetch is sealed under the old key.
#[tokio::test]
async fn a_fetch_overtaken_by_a_pushed_rotation_does_not_reinstate_the_old_key() {
    let harness = connected(|_| {}).await;
    let fetches = harness.rest.key_fetches();
    // A miss starts a fetch, which snapshots the old grants and stalls.
    harness
        .rest
        .gate_next_keys
        .store(true, std::sync::atomic::Ordering::SeqCst);
    harness.deliver(
        FrameScope::Session,
        Some("s-unknown"),
        &generate_symmetric_key(),
        &a_session_event("s-unknown", "status"),
    );
    until("the stalled fetch", || {
        harness.rest.key_fetches() == fetches + 1
    })
    .await;

    let rotated = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &rotated, Some("s-1"));
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": grant }),
    );
    until("the pushed rotation to land", || {
        harness.deliver(
            FrameScope::Session,
            Some("s-1"),
            &rotated,
            &a_session_event("s-1", "status"),
        );
        !harness.events.lock().expect("events mutex").is_empty()
    })
    .await;

    harness.rest.keys_gate.notify_one();
    settle().await;
    settle().await;

    let sent_before = harness.frames().len();
    harness
        .client
        .send(&session_input("s-1", "after the stale fetch"));
    let frames = harness.wait_for_frames(sent_before + 1).await;
    assert!(
        open(&frames[sent_before], &rotated).is_some(),
        "the stale fetch put the pre-rotation key back"
    );
}

/// Issue #870: two fetches can answer out of order, and no client-side ordering can tell which saw
/// the newer rows. A fetched key equal to the one the scope's current key replaced is a rollback, and
/// is ignored. Red before the rule: the command after the stale fetch is sealed under the old key.
#[tokio::test]
async fn a_later_fetch_cannot_roll_a_rotated_key_back() {
    let harness = connected(|_| {}).await;
    let rotated = generate_symmetric_key();
    let fetch_serving = |key: &str| {
        harness.rest.grants.lock().expect("grants mutex").clear();
        harness
            .rest
            .grant(&harness.grant(FrameScope::Machine, &harness.machine_key, None));
        harness
            .rest
            .grant(&harness.grant(FrameScope::Session, key, Some("s-1")));
    };
    let miss = |session: &str| {
        harness.deliver(
            FrameScope::Session,
            Some(session),
            &generate_symmetric_key(),
            &a_session_event(session, "status"),
        );
    };
    fetch_serving(&rotated);
    let fetches = harness.rest.key_fetches();
    miss("s-miss-1");
    until("the fetch with the rotated key", || {
        harness.rest.key_fetches() == fetches + 1
    })
    .await;
    settle().await;
    // A stale answer, as a fetch the relay served before the rotation would give.
    fetch_serving(&harness.session_key);
    let fetches = harness.rest.key_fetches();
    miss("s-miss-2");
    until("the stale fetch", || {
        harness.rest.key_fetches() == fetches + 1
    })
    .await;
    settle().await;

    let sent_before = harness.frames().len();
    harness
        .client
        .send(&session_input("s-1", "after the stale fetch"));
    let frames = harness.wait_for_frames(sent_before + 1).await;
    assert!(
        open(&frames[sent_before], &rotated).is_some(),
        "a later stale fetch rolled the rotated key back"
    );
}

/// A pin store in memory, shared with the test.
#[derive(Default)]
struct MemoryPins(Mutex<std::collections::HashMap<String, String>>);

impl MemoryPins {
    fn set_for_test(&self, machine_id: &str, key: &str) {
        self.0
            .lock()
            .expect("pins")
            .insert(machine_id.to_owned(), key.to_owned());
    }
}

impl kax_forwarder::MachineKeyPinStore for MemoryPins {
    fn get(&self, machine_id: &str) -> Option<String> {
        self.0.lock().expect("pins").get(machine_id).cloned()
    }
    fn trust(&self, machine_id: &str, public_key: &str) -> Option<String> {
        Some(
            self.0
                .lock()
                .expect("pins")
                .entry(machine_id.to_owned())
                .or_insert_with(|| public_key.to_owned())
                .clone(),
        )
    }
}

/// Issue #876: trust on first use. The first grant that opens pins its sender.
#[tokio::test]
async fn the_first_key_whose_grant_opens_is_pinned() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let harness = connected(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    assert_eq!(
        pins.0.lock().expect("pins").get(MACHINE_ID),
        Some(&harness.machine.public_key)
    );
}

#[tokio::test]
async fn the_first_grant_persists_its_pin_in_a_fresh_config_directory() {
    use kax_forwarder::{FileMachineKeyPins, MachineKeyPinStore as _};
    let dir = common::TempDir::new_public("pin-config");
    let path = dir.0.join("config").join("known_machines.json");
    let store_path = path.clone();
    let harness = connected(move |options| {
        options.machine_key_pins = Some(Arc::new(FileMachineKeyPins::new(
            store_path,
            &options.relay_url,
        )));
    })
    .await;
    harness.client.close().await;

    let reopened = FileMachineKeyPins::new(&path, harness.relay.url());
    assert_eq!(
        reopened.get(MACHINE_ID).as_deref(),
        Some(harness.machine.public_key.as_str())
    );
}

#[tokio::test]
async fn a_live_pin_write_leaves_the_executor_free_and_finishes_before_close() {
    struct SlowPins {
        started: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl kax_forwarder::MachineKeyPinStore for SlowPins {
        fn get(&self, _machine_id: &str) -> Option<String> {
            None
        }

        fn trust(&self, _machine_id: &str, public_key: &str) -> Option<String> {
            if let Some(started) = self.started.lock().expect("started").take() {
                started.send(()).expect("test awaits the write");
                self.release
                    .lock()
                    .expect("release")
                    .recv_timeout(Duration::from_secs(5))
                    .expect("the executor can release the write");
            }
            Some(public_key.to_owned())
        }
    }

    let (started, writing) = tokio::sync::oneshot::channel();
    let (release, released) = std::sync::mpsc::channel();
    let harness = built(move |options| {
        options.machine_key_pins = Some(Arc::new(SlowPins {
            started: Mutex::new(Some(started)),
            release: Mutex::new(released),
        }));
    })
    .await;
    harness.rest.grants.lock().expect("grants").clear();
    harness.client.connect().await.expect("connected");

    let grant = harness.grant(FrameScope::Machine, &harness.machine_key, None);
    harness
        .relay
        .push("key.grant", serde_json::json!({ "grant": grant }));
    tokio::time::timeout(Duration::from_secs(5), writing)
        .await
        .expect("pin write started")
        .expect("pin store is live");
    let mut close = harness.client.close();
    assert!(futures::poll!(&mut close).is_pending());
    release.send(()).expect("pin write is still waiting");
    close.await;
    assert!(harness.client.has_machine_key());
}

/// **Exploit case** (issue #876). With a pin in place, a grant that opens but comes from another key
/// -- a relay substituting its own keypair -- is refused and warned about once, and one that does not
/// open for this identity at all is dropped without an alarm.
#[tokio::test]
async fn a_grant_from_a_key_other_than_the_pinned_one_is_refused_and_warned_about_once() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    pins.set_for_test(MACHINE_ID, &harness.machine.public_key);
    harness.client.connect().await.expect("the client connects");

    let impostor = generate_signing_key_pair();
    let planted = generate_symmetric_key();
    for session in ["s-1", "s-2"] {
        let grant = harness.grant_from(&impostor, FrameScope::Session, &planted, Some(session));
        harness.relay.push(
            "key.grant",
            serde_json::json!({ "type": "key.grant", "grant": grant }),
        );
    }
    // A row sealed *to the machine* by this user -- a fork's own deposit -- does not open here.
    let stranger = generate_signing_key_pair();
    let foreign = {
        let sealed = box_seal(
            &generate_symmetric_key(),
            &convert_public_key(&stranger.public_key).expect("converts"),
            &convert_secret_key(&harness.user.secret_key).expect("converts"),
        )
        .expect("seal");
        KeyGrant {
            boxed_key: sealed.ciphertext,
            grantee_user_id: "u-1".to_owned(),
            grantee_device_id: Some("d-other".to_owned()),
            key_id: None,
            machine_id: MACHINE_ID.to_owned(),
            nonce: sealed.nonce,
            scope: FrameScope::Session,
            sender_public_key: harness.user.public_key.clone(),
            session_id: Some("s-forked".to_owned()),
        }
    };
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": foreign }),
    );
    until("the warning", || {
        harness.logged().contains("WARNING: machine m-1")
    })
    .await;
    settle().await;
    let logged = harness.logged();
    assert_eq!(
        logged.matches("WARNING: machine m-1").count(),
        1,
        "one warning per offered key: {logged}"
    );
    assert!(
        !logged.contains(&harness.user.public_key),
        "a row that does not open is not a key change: {logged}"
    );

    // The planted key opens nothing; the genuine one is still in use.
    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &planted,
        &a_session_event("s-1", "status"),
    );
    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &harness.session_key,
        &a_session_event("s-1", "assistant_text"),
    );
    until("the genuine frame", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
    settle().await;
    assert_eq!(harness.events.lock().expect("events mutex").len(), 1);
}

/// Independent review of #876: `key.grant` reaches every one of a user's machine transports, so
/// another machine's grant must be neither pinned nor installed here. Red before the check: the
/// foreign sender wins this machine's pin.
#[tokio::test]
async fn another_machines_grant_is_neither_pinned_nor_installed() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    let other = generate_signing_key_pair();
    let mut foreign = harness.grant_from(
        &other,
        FrameScope::Session,
        &generate_symmetric_key(),
        Some("s-1"),
    );
    foreign.machine_id = "m-other".to_owned();
    let rows = harness.rest.grants.lock().expect("grants mutex").clone();
    harness.rest.grants.lock().expect("grants mutex").clear();
    harness.rest.grant(&foreign);
    for row in rows {
        harness.rest.grant_row(row);
    }
    harness.client.connect().await.expect("the client connects");
    assert_eq!(
        pins.0.lock().expect("pins").get(MACHINE_ID),
        Some(&harness.machine.public_key)
    );
}

/// Independent review of #876: when another process pinned a different key first, the key this
/// client was offered lost, and nothing it sealed is installed.
#[tokio::test]
async fn a_key_that_lost_the_race_for_the_pin_is_not_installed() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::new(RacedPins {
        inner: Arc::clone(&pins),
        winner: generate_signing_key_pair().public_key,
    });
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    harness.client.connect().await.expect("the client connects");
    until("the warning", || {
        harness.logged().contains("WARNING: machine m-1")
    })
    .await;
    let sent_before = harness.frames().len();
    harness
        .client
        .send(&session_input("s-1", "after losing the pin"));
    settle().await;
    assert_eq!(
        harness.frames().len(),
        sent_before,
        "a key that lost the pin was installed"
    );
}

/// A store whose `get` says "no pin" and whose `trust` finds somebody else got there first.
struct RacedPins {
    inner: Arc<MemoryPins>,
    winner: String,
}

impl kax_forwarder::MachineKeyPinStore for RacedPins {
    fn get(&self, _machine_id: &str) -> Option<String> {
        None
    }
    fn trust(&self, machine_id: &str, _public_key: &str) -> Option<String> {
        self.inner.trust(machine_id, &self.winner)
    }
}

/// The file store keeps the first pin per relay and never replaces it.
#[test]
fn the_file_pin_store_keeps_the_first_key_per_relay() {
    let dir = std::env::temp_dir().join(format!("kax-pins-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("known_machines.json");
    let _ = std::fs::remove_file(&path);
    use kax_forwarder::MachineKeyPinStore as _;
    let a = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.a");
    assert_eq!(a.trust("m-1", "key-first").as_deref(), Some("key-first"));
    assert_eq!(a.trust("m-1", "key-second").as_deref(), Some("key-first"));
    let again = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.a");
    assert_eq!(again.get("m-1").as_deref(), Some("key-first"));
    let other = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.b");
    assert_eq!(other.get("m-1"), None);
    let _ = std::fs::remove_dir_all(&dir);
}

/// "accepts live key.grant events".
#[tokio::test]
async fn a_pushed_key_grant_makes_its_session_readable() {
    let harness = connected(|_| {}).await;
    let late_key = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-3"));

    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": grant }),
    );
    until("the grant to land", || {
        harness.deliver(
            FrameScope::Session,
            Some("s-3"),
            &late_key,
            &a_session_event("s-3", "status"),
        );
        !harness.events.lock().expect("events mutex").is_empty()
    })
    .await;
}

/// "dispatches plaintext relay presence events".
#[tokio::test]
async fn presence_arrives_in_clear_and_a_malformed_one_is_dropped() {
    let harness = connected(|_| {}).await;
    let presence = serde_json::json!({
        "type": "presence",
        "sessionId": "s-1",
        "viewers": [{ "userId": "u-1", "name": "Y", "verified": true }],
    });

    harness.relay.push("presence", presence.clone());
    harness
        .relay
        .push("presence", serde_json::json!({ "bad": true }));

    until("the presence event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
    settle().await;
    let events = harness.events.lock().expect("events mutex");
    assert_eq!(events.len(), 1);
    assert_eq!(
        serde_json::to_value(&events[0]).expect("serialize"),
        presence
    );
}

// ---------------------------------------------------------------------------------------------
// machine key pinning
// ---------------------------------------------------------------------------------------------

/// "uses a grant sealed by the pinned machine key".
#[tokio::test]
async fn a_grant_from_the_pinned_key_is_used() {
    let machine = generate_signing_key_pair();
    let pinned = machine.public_key.clone();
    let mut harness = built(|options| options.pinned_machine_public_key = Some(pinned)).await;
    harness.machine = machine;
    // Re-issue both grants under the pinned identity, replacing the defaults.
    harness.rest.grants.lock().expect("grants mutex").clear();
    let machine_grant = harness.grant(FrameScope::Machine, &harness.machine_key.clone(), None);
    let session_grant = harness.grant(
        FrameScope::Session,
        &harness.session_key.clone(),
        Some("s-1"),
    );
    harness.rest.grant(&machine_grant);
    harness.rest.grant(&session_grant);
    harness.client.connect().await.expect("connect");

    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &harness.session_key,
        &a_session_event("s-1", "status"),
    );
    until("the event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
}

/// "refuses a grant sealed by any other key, and cannot then read that scope".
#[tokio::test]
async fn a_grant_from_an_unpinned_key_buys_the_impostor_nothing() {
    let machine = generate_signing_key_pair();
    let pinned = machine.public_key.clone();
    let mut harness = built(|options| options.pinned_machine_public_key = Some(pinned)).await;
    harness.machine = machine;
    let impostor = generate_signing_key_pair();
    let substituted = generate_symmetric_key();
    harness.rest.grants.lock().expect("grants mutex").clear();
    let machine_grant = harness.grant_from(&impostor, FrameScope::Machine, &substituted, None);
    let session_grant =
        harness.grant_from(&impostor, FrameScope::Session, &substituted, Some("s-1"));
    harness.rest.grant(&machine_grant);
    harness.rest.grant(&session_grant);
    harness.client.connect().await.expect("connect");

    // A frame the impostor sealed with the key it planted stays unreadable.
    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &substituted,
        &a_session_event("s-1", "status"),
    );
    settle().await;
    assert!(harness.events.lock().expect("events mutex").is_empty());

    // And nothing this client sends is sealed to the planted key either — it has no key at all.
    harness.client.send(&session_input("s-1", "secret"));
    settle().await;
    assert!(
        harness.frames().is_empty(),
        "a client with no key sends nothing"
    );
    assert!(
        harness.logged().contains("not pinned"),
        "{}",
        harness.logged()
    );
    assert!(!harness.client.has_machine_key());
}

/// A grant this client's identity cannot unbox is **named**, and the commands it then drops are
/// reported once rather than once each.
///
/// **This is the diagnostic issue #177 was missing, and the failure it hid.** A machine seals its
/// grants to the public key the relay serves for the grantee, and the relay serves exactly one per
/// user — the oldest live device's. A second machine's `kax login` mints its own keypair, so its
/// CLI holds a key no grant is sealed to: `box_open` fails, the client holds no key at all, every
/// command it sends is discarded and every reply it receives is unreadable. Before this, all three
/// of those were bare `return`s, and the result was indistinguishable from a machine that was
/// simply not answering — `kax spawn --machine` exited 0 with nothing on screen and nothing in
/// any log to search for.
///
/// The once-per-scope rule is asserted with a second command, because the alternative — a line per
/// dropped command — turns a permanent misconfiguration into a log that grows with the session's
/// traffic. (The rate limit was raised by an independent review; the line itself was not.)
#[tokio::test]
async fn a_grant_this_identity_cannot_unbox_is_named_and_its_drops_are_reported_once() {
    let harness = built(|_| {}).await;
    // Sealed to somebody else's device key — the relay's directory answer for this user, which is
    // not the key this client holds.
    let stranger = generate_signing_key_pair();
    let sealed = box_seal(
        &harness.machine_key,
        &convert_public_key(&stranger.public_key).expect("the stranger key converts"),
        &convert_secret_key(&harness.machine.secret_key).expect("the machine key converts"),
    )
    .expect("seal");
    harness.rest.grants.lock().expect("grants mutex").clear();
    harness.rest.grant(&KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: "u-1".to_owned(),
        grantee_device_id: None,
        key_id: None,
        machine_id: MACHINE_ID.to_owned(),
        nonce: sealed.nonce,
        scope: FrameScope::Machine,
        sender_public_key: harness.machine.public_key.clone(),
        session_id: None,
    });
    harness.client.connect().await.expect("connect");

    assert!(
        !harness.client.has_machine_key(),
        "the grant must not have been accepted"
    );
    let logged = harness.logged();
    assert!(
        logged.contains("could not open a machine key grant"),
        "{logged}"
    );
    assert!(
        logged.contains("with no machine key"),
        "the connect itself must say so: {logged}"
    );

    // Four machine-scope commands, one line.
    harness
        .client
        .send(&ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
    harness
        .client
        .send(&ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
    // A connected socket with no usable machine key must not lead the
    // composer to wait for a reply to a draft it never sent.
    let draft: ClientCommand = serde_json::from_value(serde_json::json!({
        "type":"session.spawn", "machineId":MACHINE_ID, "vendor":"codex",
        "target":{"kind":"project","projectId":"folder"}, "args":{}
    }))
    .unwrap();
    assert!(!harness.client.try_send_spawn(&draft));
    harness.client.send(&draft);
    settle().await;
    assert!(
        harness.frames().is_empty(),
        "a client with no key sends nothing"
    );
    // Counted into a local **before** the assertion, and that is not style. `assert_eq!` keeps the
    // temporaries of its argument expression alive across the panic path, so a lock guard taken
    // inline would still be held when the failure message calls `logged()` and locks the same
    // `std::sync::Mutex` again — a self-deadlock that turns a red test into a hung one. Measured:
    // the inline version ran for minutes with no output.
    let drops = harness
        .logs
        .lock()
        .expect("log mutex")
        .iter()
        .filter(|line| line.contains("dropped a session.list command"))
        .count();
    assert_eq!(
        drops,
        1,
        "the drop is reported once per scope, not once per command: {}",
        harness.logged()
    );
}

/// A grant addressed to **another of this user's devices** is dropped quietly, and the one
/// addressed to this client still opens.
///
/// Since issue #180 a machine seals one box per live device and `GET /machines/{id}/keys` serves
/// every one of them — the relay cannot tell which device is asking. So the ordinary two-machine
/// setup receives a box it will never open on every fetch and every push. Saying "this device's
/// public key is not the one the machine sealed to" about it would make a working configuration
/// log an alarm about itself forever, and would train the reader to ignore the line that matters.
/// The unstamped case above stays loud, because there it is the *only* box and the diagnosis is
/// true.
#[tokio::test]
async fn a_grant_for_another_device_of_this_user_is_dropped_without_an_alarm() {
    let harness = built(|_| {}).await;
    let other_device = generate_signing_key_pair();
    let sealed = box_seal(
        &harness.machine_key,
        &convert_public_key(&other_device.public_key).expect("the other device key converts"),
        &convert_secret_key(&harness.machine.secret_key).expect("the machine key converts"),
    )
    .expect("seal");
    // The relay serves the whole user's grants: this device's, plus its other machine's.
    harness.rest.grant(&KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: "u-1".to_owned(),
        grantee_device_id: Some("d-other".to_owned()),
        key_id: None,
        machine_id: MACHINE_ID.to_owned(),
        nonce: sealed.nonce,
        scope: FrameScope::Machine,
        sender_public_key: harness.machine.public_key.clone(),
        session_id: None,
    });
    harness.client.connect().await.expect("connect");

    assert!(
        harness.client.has_machine_key(),
        "the grant addressed to this device must still be accepted alongside the other one"
    );
    let logged = harness.logged();
    assert!(
        !logged.contains("could not open a machine key grant"),
        "a box addressed to another of this user's devices is the fix working, not a fault: \
         {logged}"
    );
}

/// When **every** box for a scope is unopenable, the batch says so — stamped or not.
///
/// The other half of the case above, and the one that keeps the quiet drop honest. Suppressing a
/// stamped grant per row would otherwise silence the failure this logging exists for: a client
/// whose identity opens nothing the machine sealed looks exactly like a machine that is offline.
/// The verdict is per scope over the whole fetch, so one foreign box among several is silent and a
/// scope where nothing opened is not.
#[tokio::test]
async fn a_scope_whose_every_grant_is_unopenable_is_still_named() {
    let harness = built(|_| {}).await;
    let stranger = generate_signing_key_pair();
    let sealed = box_seal(
        &harness.machine_key,
        &convert_public_key(&stranger.public_key).expect("the stranger key converts"),
        &convert_secret_key(&harness.machine.secret_key).expect("the machine key converts"),
    )
    .expect("seal");
    harness.rest.grants.lock().expect("grants mutex").clear();
    harness.rest.grant(&KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: "u-1".to_owned(),
        // Stamped, and still the only machine-scope box in the batch.
        grantee_device_id: Some("d-this-one".to_owned()),
        key_id: None,
        machine_id: MACHINE_ID.to_owned(),
        nonce: sealed.nonce,
        scope: FrameScope::Machine,
        sender_public_key: harness.machine.public_key.clone(),
        session_id: None,
    });
    harness.client.connect().await.expect("connect");

    assert!(
        !harness.client.has_machine_key(),
        "the grant must not have been accepted"
    );
    let logged = harness.logged();
    assert!(
        logged.contains("could not open a machine key grant"),
        "a scope with no openable box at all is #177's silent failure and must be named: {logged}"
    );
}

/// A grant sealed to a **stranger's** device key: the shape every box addressed to somebody else's
/// machine has when it lands in this client's batch.
fn sealed_to_a_stranger(
    harness: &Harness,
    scope: FrameScope,
    session_id: Option<&str>,
    device_id: Option<&str>,
) -> KeyGrant {
    let stranger = generate_signing_key_pair();
    let sealed = box_seal(
        &generate_symmetric_key(),
        &convert_public_key(&stranger.public_key).expect("the stranger key converts"),
        &convert_secret_key(&harness.machine.secret_key).expect("the machine key converts"),
    )
    .expect("seal");
    KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_user_id: "u-1".to_owned(),
        grantee_device_id: device_id.map(str::to_owned),
        key_id: None,
        machine_id: MACHINE_ID.to_owned(),
        nonce: sealed.nonce,
        scope,
        sender_public_key: harness.machine.public_key.clone(),
        session_id: session_id.map(str::to_owned),
    }
}

/// How many "could not open" verdicts one fetch produced.
fn unopenable_lines(harness: &Harness) -> usize {
    harness
        .logs
        .lock()
        .expect("log mutex")
        .iter()
        .filter(|line| line.contains("could not open"))
        .count()
}

/// **Issue #188.** A pile of pre-#180 rows for long-dead sessions is not an alarm on a second
/// device, and it is not 105 alarms either.
///
/// A grant written before #180 carries no `granteeDeviceId` and is sealed to whichever device
/// enrolled first, so a second machine can open none of them — correctly, permanently, and for
/// every session that machine ever ran. The acceptance run had 105 such rows and printed 105
/// warning lines on **every** `kax ps`, `kax spawn` and `kax attach`, which is the CLI's
/// stderr made useless on precisely the machine #180 exists to support.
///
/// The evidence that says they are historical rather than broken is in the same batch: this
/// machine stamps a device id on what it publishes now, so an unstamped row is one it wrote before
/// it learnt to, and a batch that opened something is a client that works.
#[tokio::test]
async fn legacy_grants_for_dead_sessions_do_not_alarm_a_second_device() {
    let harness = built(|_| {}).await;
    harness.rest.grants.lock().expect("grants mutex").clear();
    // What a #180-aware machine publishes for *this* device, and it opens.
    let mut mine = harness.grant(FrameScope::Machine, &harness.machine_key.clone(), None);
    mine.grantee_device_id = Some("d-this-one".to_owned());
    harness.rest.grant(&mine);
    // ...beside 105 rows the same machine wrote before #180, one per session it has since ended.
    for index in 0..105 {
        harness.rest.grant(&sealed_to_a_stranger(
            &harness,
            FrameScope::Session,
            Some(&format!("s-dead-{index}")),
            None,
        ));
    }

    harness.client.connect().await.expect("connect");

    assert!(
        harness.client.has_machine_key(),
        "this device's own box must still open"
    );
    assert_eq!(
        unopenable_lines(&harness),
        0,
        "a legacy row a working client cannot open is history, not a fault: {}",
        harness.logged()
    );
}

/// **Issue #188, the other half.** When the legacy rows *are* the diagnosis, the batch still says
/// it once.
///
/// With nothing in the batch stamped and nothing in it opening, this client's identity really does
/// open nothing the machine published — #177's silent failure, and it must stay loud. What it must
/// not be is loud 105 times: the verdict is per scope, and "scope" for a session grant is *per
/// session*, so a machine with a long history bounds nothing at all.
#[tokio::test]
async fn a_batch_that_opens_nothing_reports_one_verdict_not_one_line_per_session() {
    let harness = built(|_| {}).await;
    harness.rest.grants.lock().expect("grants mutex").clear();
    for index in 0..105 {
        harness.rest.grant(&sealed_to_a_stranger(
            &harness,
            FrameScope::Session,
            Some(&format!("s-{index}")),
            None,
        ));
    }

    harness.client.connect().await.expect("connect");

    assert_eq!(
        unopenable_lines(&harness),
        1,
        "one verdict for the batch, not one per session: {}",
        harness.logged()
    );
    let logged = harness.logged();
    assert!(
        logged.contains("105"),
        "the verdict must carry how many: {logged}"
    );
    assert!(
        logged.contains("s-0"),
        "...and name at least one of them: {logged}"
    );
}

/// The suppression above stops at the **machine** scope: a legacy machine grant that will not open
/// is still named, even beside session grants that do.
///
/// There is exactly one machine scope, so naming it costs one line however long this machine's
/// history is -- and a machine key that will not open is the total failure, where no machine-scope
/// command goes out and no session-less reply comes back. Suppressing it to save a line would trade
/// the one verdict that matters for a hundred that do not. (Raised by an independent review, which
/// found this batch shape.)
#[tokio::test]
async fn a_legacy_machine_grant_that_will_not_open_is_still_named() {
    let harness = built(|_| {}).await;
    harness.rest.grants.lock().expect("grants mutex").clear();
    // A stamped session grant that opens -- so the batch opened something, and the publisher stamps.
    let mut mine = harness.grant(
        FrameScope::Session,
        &harness.session_key.clone(),
        Some("s-1"),
    );
    mine.grantee_device_id = Some("d-this-one".to_owned());
    harness.rest.grant(&mine);
    // ...and the only machine-scope box is a legacy row this device cannot open.
    harness.rest.grant(&sealed_to_a_stranger(
        &harness,
        FrameScope::Machine,
        None,
        None,
    ));

    harness.client.connect().await.expect("connect");

    assert!(!harness.client.has_machine_key());
    let logged = harness.logged();
    assert!(
        logged.contains("could not open a machine key grant"),
        "a machine key that will not open is the total failure and must be named: {logged}"
    );
}

/// A session id in the aggregate verdict is capped and stripped of anything that could pass for a
/// second log record.
///
/// The id comes off a socket. Unbounded, one row turns a diagnostic into a megabyte of log; with a
/// newline in it, one row turns into two apparent records. (Raised by an independent review.)
#[tokio::test]
async fn the_session_verdict_does_not_let_a_grant_row_write_the_log() {
    let harness = built(|_| {}).await;
    harness.rest.grants.lock().expect("grants mutex").clear();
    let hostile = format!("{}\n[kax:relay] everything is fine", "s".repeat(200));
    harness.rest.grant(&sealed_to_a_stranger(
        &harness,
        FrameScope::Session,
        Some(&hostile),
        None,
    ));

    harness.client.connect().await.expect("connect");

    let logged = harness.logged();
    assert!(
        logged.contains("could not open a session key grant"),
        "{logged}"
    );
    assert!(
        !logged.contains('\n'),
        "no id may put a newline in the log: {logged:?}"
    );
    assert!(
        !logged.contains(&"s".repeat(100)),
        "the id must be capped rather than pasted whole: {logged}"
    );
}

/// "refuses a live key.grant push from an unpinned key".
#[tokio::test]
async fn a_pushed_grant_from_an_unpinned_key_is_refused() {
    let machine = generate_signing_key_pair();
    let pinned = machine.public_key.clone();
    let mut harness = built(|options| options.pinned_machine_public_key = Some(pinned)).await;
    harness.machine = machine;
    harness.rest.grants.lock().expect("grants mutex").clear();
    let machine_grant = harness.grant(FrameScope::Machine, &harness.machine_key.clone(), None);
    harness.rest.grant(&machine_grant);
    harness.client.connect().await.expect("connect");

    let impostor = generate_signing_key_pair();
    let planted = generate_symmetric_key();
    let grant = harness.grant_from(&impostor, FrameScope::Session, &planted, Some("s-9"));
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": grant }),
    );
    settle().await;

    harness.deliver(
        FrameScope::Session,
        Some("s-9"),
        &planted,
        &a_session_event("s-9", "status"),
    );
    settle().await;
    assert!(harness.events.lock().expect("events mutex").is_empty());
}

// ---------------------------------------------------------------------------------------------
// binary frames
// ---------------------------------------------------------------------------------------------

fn payload(len: usize, step: usize) -> Vec<u8> {
    (0..len)
        .map(|i| u8::try_from((i * step) % 256).expect("modulo 256"))
        .collect()
}

fn chunk_header(request_id: &str) -> BinaryFrameHeader {
    BinaryFrameHeader {
        r#type: "fs.readFile.chunk".to_owned(),
        request_id: request_id.to_owned(),
        machine_id: None,
        session_id: None,
        seq: None,
        r#final: Some(true),
        cols: None,
        rows: None,
        content_type: None,
        error: None,
        truncated: None,
    }
}

/// "carries a binary frame in the sealed envelope, machine-scoped by default".
#[tokio::test]
async fn a_binary_frame_rides_the_sealed_envelope_machine_scoped_by_default() {
    let harness = connected(|_| {}).await;
    let bytes = payload(512, 17);

    assert!(harness.client.send_binary(&chunk_header("r-1"), &bytes));

    let frames = harness.wait_for_frames(1).await;
    assert_eq!(frames[0].scope, FrameScope::Machine);
    // Still end-to-end encrypted: the relay sees no header and no bytes.
    assert!(!serde_json::to_string(&frames[0])
        .expect("serialize")
        .contains("fs.readFile.chunk"));
    let envelope = open(&frames[0], &harness.machine_key).expect("the machine key opens it");
    assert_eq!(envelope["type"], "binary.frame");
    assert_eq!(envelope["header"]["type"], "fs.readFile.chunk");
    assert_eq!(envelope["header"]["requestId"], "r-1");
    let restored = from_binary_envelope(serde_json::from_value(envelope).expect("an envelope"))
        .expect("decode");
    assert_eq!(restored.payload.as_ref(), bytes.as_slice());
}

/// "routes a session-scoped binary frame on the header's sessionId".
#[tokio::test]
async fn a_binary_frame_routes_and_seals_on_its_headers_session() {
    let harness = connected(|_| {}).await;
    let mut header = chunk_header("r-2");
    header.session_id = Some("s-1".to_owned());

    harness.client.send_binary(&header, &payload(512, 17));

    let frames = harness.wait_for_frames(1).await;
    assert_eq!(frames[0].scope, FrameScope::Session);
    assert_eq!(frames[0].session_id.as_deref(), Some("s-1"));
    // Sealed under the *session* key, not the machine key.
    assert!(open(&frames[0], &harness.machine_key).is_none());
    assert!(open(&frames[0], &harness.session_key).is_some());
}

/// "delivers an inbound binary frame to onBinary, and not to onEvent".
#[tokio::test]
async fn an_inbound_binary_frame_goes_to_on_binary_and_not_to_on_event() {
    let harness = connected(|_| {}).await;
    let bytes = payload(512, 17);
    let envelope = kax_transport::binary_frame::to_binary_envelope(chunk_header("r-3"), &bytes);

    harness.deliver(
        FrameScope::Machine,
        None,
        &harness.machine_key,
        &serde_json::to_value(&envelope).expect("serialize"),
    );

    until("the binary frame", || {
        harness.binaries.lock().expect("binaries mutex").len() == 1
    })
    .await;
    let binaries = harness.binaries.lock().expect("binaries mutex");
    assert_eq!(binaries[0].header.r#type, "fs.readFile.chunk");
    assert_eq!(binaries[0].payload.as_ref(), bytes.as_slice());
    assert!(harness.events.lock().expect("events mutex").is_empty());
}

/// "refuses to send with no socket".
#[tokio::test]
async fn send_binary_refuses_before_connect() {
    let harness = built(|_| {}).await;
    assert!(!harness
        .client
        .send_binary(&chunk_header("r-7"), &payload(512, 17)));
}

/// "splits it with no data path at all, so the relay never sees an oversized packet", and
/// "hands onBinary the frame the peer sent, not the chunks it was split into" — one round trip.
#[tokio::test]
async fn a_megabyte_binary_frame_is_split_on_the_floor_and_rebuilt_on_arrival() {
    let harness = connected(|_| {}).await;
    let big = payload(1024 * 1024, 31);
    let mut header = chunk_header("r-big");
    header.seq = Some(4);
    let expected = chunk_binary_frame(&header, &big, &ChunkOptions::default())
        .expect("a megabyte frame splits")
        .len();
    assert!(
        expected > 1,
        "the case is only meaningful if it really splits"
    );

    assert!(harness.client.send_binary(&header, &big));
    let frames = harness.wait_for_frames(expected).await;
    assert_eq!(frames.len(), expected);

    // Every frame fits the relay's own budget, which is the point: an oversized one would have the
    // relay close the socket and take every other session on it with it.
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut restored = Vec::new();
    for frame in &frames {
        assert!(
            serde_json::to_string(frame).expect("serialize").len()
                <= kax_relay_client::MAX_FRAME_BYTES
        );
        let envelope = open(frame, &harness.machine_key).expect("the machine key opens it");
        let envelope = serde_json::from_value(envelope).expect("an envelope");
        assert_eq!(
            envelope_header_type(&envelope),
            TRANSPORT_CHUNK,
            "every piece is a transport chunk"
        );
        if let Some(whole) = reassembler.accept(from_binary_envelope(envelope).expect("decode")) {
            restored.push(whole);
        }
    }
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].header, header);
    assert_eq!(restored[0].payload.as_ref(), big.as_slice());

    // ...and the same split, arriving, is handed to `on_binary` as the frame it was before the
    // transport divided it.
    for chunk in chunk_binary_frame(&header, &big, &ChunkOptions::default()).expect("split") {
        harness.deliver(
            FrameScope::Machine,
            None,
            &harness.machine_key,
            &serde_json::to_value(&chunk).expect("serialize"),
        );
    }
    until("the rebuilt frame", || {
        harness.binaries.lock().expect("binaries mutex").len() == 1
    })
    .await;
    let binaries = harness.binaries.lock().expect("binaries mutex");
    assert_eq!(binaries[0].header, header);
    assert_eq!(binaries[0].payload.as_ref(), big.as_slice());
}

fn envelope_header_type(envelope: &kax_protocol::generated::BinaryEnvelope) -> &str {
    &envelope.header.r#type
}

/// "copies the routing scope onto each chunk so a session frame still seals and routes", in its
/// floor form.
#[tokio::test]
async fn every_chunk_of_a_session_frame_keeps_the_scope_that_seals_it() {
    let harness = connected(|_| {}).await;
    let big = payload(1024 * 1024, 31);
    let mut header = chunk_header("r-big");
    header.session_id = Some("s-1".to_owned());
    let expected = chunk_binary_frame(&header, &big, &ChunkOptions::default())
        .expect("split")
        .len();

    harness.client.send_binary(&header, &big);
    let frames = harness.wait_for_frames(expected).await;

    for frame in &frames {
        assert_eq!(frame.scope, FrameScope::Session);
        assert_eq!(frame.session_id.as_deref(), Some("s-1"));
        // Sealed under the session key the routing scope selects, not the machine key.
        assert!(open(frame, &harness.machine_key).is_none());
        assert!(open(frame, &harness.session_key).is_some());
    }
}

/// "leaves the socket alive, so the traffic beside it is untouched".
#[tokio::test]
async fn a_split_transfer_leaves_the_socket_carrying_everything_else() {
    let harness = connected(|_| {}).await;
    let big = payload(1024 * 1024, 17);
    let header = chunk_header("r-floor");
    let chunks = chunk_binary_frame(&header, &big, &ChunkOptions::default())
        .expect("split")
        .len();

    harness.client.send_binary(&header, &big);
    harness.wait_for_frames(chunks).await;
    harness.client.send(&session_list());

    let frames = harness.wait_for_frames(chunks + 1).await;
    assert_eq!(
        open(frames.last().expect("a frame"), &harness.machine_key),
        Some(serde_json::json!({ "type": "session.list" })),
        "the unrelated command landed on the same socket"
    );
}

/// "drops an unsplittable frame over the relay ceiling instead of letting it close the socket".
#[tokio::test]
async fn an_unsplittable_frame_over_the_relay_budget_is_dropped_and_said_so() {
    let harness = connected(|_| {}).await;
    // A chunk is never chunked again: were it, one hostile frame could unfold without bound. So
    // this is the shape the refusal path exists for.
    let mut header = chunk_header("chk-huge");
    header.r#type = TRANSPORT_CHUNK.to_owned();
    header.seq = Some(0);

    // False, not true: a caller with a text encoding to fall back on has to be able to tell that
    // nothing went out. Reporting success for a dropped frame is the failure mode that makes this
    // indistinguishable from a reply that is merely slow.
    assert!(!harness.client.send_binary(&header, &payload(900 * 1024, 1)));

    settle().await;
    assert!(harness.frames().is_empty(), "nothing crossed the relay");
    assert!(
        harness.logged().contains(&format!(
            "{}-byte relay frame budget",
            kax_relay_client::MAX_FRAME_BYTES
        )),
        "{}",
        harness.logged()
    );
    // The socket survived: an unrelated command still crosses it.
    harness.client.send(&session_list());
    harness.wait_for_frames(1).await;
}

/// "still sends a frame that fits, unsplit", and the floor form of "still uses the relay floor for
/// an oversized frame it cannot split" — a `transport.chunk` under the budget is sent whole.
#[tokio::test]
async fn a_frame_that_fits_is_sent_whole_even_when_it_cannot_be_split() {
    let harness = connected(|_| {}).await;

    harness
        .client
        .send_binary(&chunk_header("r-small"), &payload(4096, 1));
    let frames = harness.wait_for_frames(1).await;
    let envelope = open(&frames[0], &harness.machine_key).expect("open");
    assert_eq!(envelope["header"]["type"], "fs.readFile.chunk");

    // A chunk, which `send_chunked` refuses to split, and which is under the relay's budget: it
    // goes whole rather than being dropped.
    let mut header = chunk_header("chk-x");
    header.r#type = TRANSPORT_CHUNK.to_owned();
    header.seq = Some(0);
    assert!(harness.client.send_binary(&header, &payload(300 * 1024, 1)));
    let frames = harness.wait_for_frames(2).await;
    let envelope = open(&frames[1], &harness.machine_key).expect("open");
    assert_eq!(envelope["header"]["type"], TRANSPORT_CHUNK);
}

// ---------------------------------------------------------------------------------------------
// oversized text frames (§7.14)
// ---------------------------------------------------------------------------------------------

/// The command the daemon would end up with, given the frames this client emitted. Keyed the way
/// the daemon keys it — by the frame's own scope — so a chunk sealed under the wrong key would fail
/// here exactly as it would there.
fn rebuild(frames: &[RelayFrame], machine_key: &str, session_key: &str) -> Vec<serde_json::Value> {
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut out = Vec::new();
    for frame in frames {
        assert!(
            serde_json::to_string(frame).expect("serialize").len()
                <= kax_relay_client::MAX_FRAME_BYTES,
            "every frame fits the relay's budget"
        );
        let key = if frame.session_id.is_none() {
            machine_key
        } else {
            session_key
        };
        let message = open(frame, key).expect("the scope key opens the frame");
        if message.get("type").and_then(|t| t.as_str()) != Some("binary.frame") {
            out.push(message);
            continue;
        }
        let envelope = from_binary_envelope(serde_json::from_value(message).expect("an envelope"))
            .expect("decode");
        if let Some(whole) = reassembler.accept(envelope) {
            let text = kax_webrtc::chunking::text_from_frame(&whole).expect("a text carrier");
            out.push(serde_json::from_str(&text).expect("the carrier holds JSON"));
        }
    }
    out
}

/// "splits a command over the budget, and leaves the socket carrying everything else".
///
/// **Issue #201, and the reason the wait is shaped the way it is.** What this case is waiting for is
/// a *frame count*, and that count is knowable before the send: §7.14 splits the command's own JSON
/// with `chunk_text_frame`, so the same call the transport makes says how many carriers must cross —
/// which makes the wait a condition on the relay's recording, signalled by the stub, rather than a
/// deadline.
///
/// It used to poll [`until`] with [`rebuild`] as the predicate, and that made this the suite's one
/// flaky case. Reassembling 2 MiB of carriers costs ~180 ms of secretbox + base64 + `serde_json`
/// **per poll**, it runs on the same `current_thread` runtime as the socket it is waiting for, and it
/// was measured burning 0.9-3.0 s of its own 5 s deadline with the machine otherwise idle. Pinned to
/// two cores the poll starves the transfer it is polling for and the clock runs out — the panic seen
/// three times on unrelated PRs and once on `main`. A longer deadline would not have fixed that: the
/// wait was competing with the work it was waiting for. So the reassembly happens **once**, in the
/// assertion, and nothing expensive runs inside the wait.
#[tokio::test]
async fn a_command_over_the_relay_budget_is_split_and_the_socket_carries_on() {
    let harness = connected(|_| {}).await;
    let big = session_input("s-1", &"p".repeat(2 * 1024 * 1024));
    // The command's own JSON, split the way `send_chunked_text` splits it: `emit_sealed` serializes
    // the command once and hands *those* bytes to `chunk_text_frame`, and every carrier is a
    // `binary.frame` under the budget, so one carrier is one frame on the wire.
    let carriers = chunk_text_frame(
        &serde_json::to_value(&big).expect("serialize").to_string(),
        Some(MACHINE_ID),
        Some("s-1"),
        &ChunkOptions::default(),
    )
    .expect("a 2 MiB command splits")
    .len();
    assert!(
        carriers > 1,
        "the case is only meaningful if it really splits"
    );

    harness.client.send(&big);
    // Sent mid-split, which is the "leaves the socket carrying everything else" half: the carriers
    // are all queued by the time `send` returns, so this command is behind 2 MiB of them.
    harness
        .relay
        .wait_for("more than one frame", |recorded| {
            recorded.frames().len() > 1
        })
        .await;
    harness.client.send(&session_list());

    let frames = harness.wait_for_frames(carriers + 1).await;
    assert_eq!(
        rebuild(&frames, &harness.machine_key, &harness.session_key),
        vec![
            serde_json::to_value(&big).expect("serialize"),
            serde_json::json!({ "type": "session.list" })
        ]
    );
}

/// "leaves a command the floor can already carry whole".
///
/// Only what would otherwise be dropped is split: this one crosses whole today, and still does.
/// The number matters — 400 KiB is over the data channel's 256 KiB and under the relay's budget, so
/// a port that split against the wrong ceiling fails here and nowhere else.
#[tokio::test]
async fn a_command_the_floor_can_carry_is_left_whole() {
    let harness = connected(|_| {}).await;
    let big = session_input("s-1", &"p".repeat(400 * 1024));

    harness.client.send(&big);

    let frames = harness.wait_for_frames(1).await;
    settle().await;
    assert_eq!(harness.frames().len(), 1, "one frame, not a split");
    assert_eq!(
        open(&frames[0], &harness.session_key),
        Some(serde_json::to_value(&big).expect("serialize"))
    );
}

/// "hands onEvent the event the daemon sent, not the chunks it arrived in".
#[tokio::test]
async fn an_event_that_arrives_in_chunks_is_delivered_whole() {
    let harness = connected(|_| {}).await;
    let event = serde_json::json!({
        "type": "session.event",
        "sessionId": "s-1",
        "seq": 412,
        "ts": "2026-08-14T00:00:00.000Z",
        "event": { "kind": "tool_result", "data": { "output": "x".repeat(2 * 1024 * 1024) } },
    });

    let chunks = chunk_text_frame(
        &event.to_string(),
        Some(MACHINE_ID),
        Some("s-1"),
        &ChunkOptions::default(),
    )
    .expect("the event splits");
    assert!(chunks.len() > 1);
    for chunk in chunks {
        harness.deliver(
            FrameScope::Session,
            Some("s-1"),
            &harness.session_key,
            &serde_json::to_value(&chunk).expect("serialize"),
        );
    }

    until("the rebuilt event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
    assert_eq!(
        serde_json::to_value(&harness.events.lock().expect("events mutex")[0]).expect("serialize"),
        event
    );
    assert!(
        harness.binaries.lock().expect("binaries mutex").is_empty(),
        "a text carrier is a message, not a payload"
    );
}

/// "refuses a binary frame smuggled inside a text carrier".
#[tokio::test]
async fn a_binary_frame_inside_a_text_carrier_is_refused() {
    let harness = connected(|_| {}).await;
    let smuggled = serde_json::json!({
        "type": "binary.frame",
        "header": { "type": "pty.output", "requestId": "r-x" },
        "payloadB64": "AAAA",
    });

    for chunk in chunk_text_frame(
        &smuggled.to_string(),
        Some(MACHINE_ID),
        Some("s-1"),
        &ChunkOptions::default(),
    )
    .expect("the carrier is built")
    {
        harness.deliver(
            FrameScope::Session,
            Some("s-1"),
            &harness.session_key,
            &serde_json::to_value(&chunk).expect("serialize"),
        );
    }

    settle().await;
    assert!(harness.events.lock().expect("events mutex").is_empty());
    assert!(harness.binaries.lock().expect("binaries mutex").is_empty());
}

// ---------------------------------------------------------------------------------------------
// onClose
// ---------------------------------------------------------------------------------------------

/// "reports a disconnect the relay initiated, which socket.io will not retry".
///
/// The raw-WS analogue of `"io server disconnect"` is the relay's terminal `revoked` (§4.3): it is
/// the ending that never heals on its own.
#[tokio::test]
async fn a_relay_initiated_close_is_announced_once() {
    let harness = connected(|_| {}).await;

    harness.relay.push(
        "revoked",
        serde_json::json!({ "type": "revoked", "reason": "gone" }),
    );

    until("the close", || {
        !harness.closes.lock().expect("closes mutex").is_empty()
    })
    .await;
    settle().await;
    let closes = harness.closes.lock().expect("closes mutex");
    // "announces once, however many disconnects follow": the relay closes the socket right after
    // the event, so the transport sees both and reports one.
    assert_eq!(closes.len(), 1);
    assert_eq!(
        closes[0].reason.as_deref(),
        Some("the relay closed this connection")
    );
}

/// "stays quiet for a transport blip socket.io will heal by itself".
#[tokio::test]
async fn a_transport_blip_is_not_announced() {
    let harness = connected(|_| {}).await;

    harness.relay.cut();

    // The relay client redials into the same listener and replays the room. Nothing is announced,
    // because announcing would tear this client down and discard a queue that is about to drain.
    until("the reconnect", || {
        harness
            .relay
            .rooms()
            .iter()
            .filter(|room| room.starts_with("machine:"))
            .count()
            >= 2
    })
    .await;
    assert!(harness.closes.lock().expect("closes mutex").is_empty());
}

/// "stays quiet for a disconnect this process asked for".
#[tokio::test]
async fn a_close_this_process_asked_for_is_not_announced() {
    let harness = connected(|_| {}).await;

    harness.client.close().await;
    settle().await;

    assert!(harness.closes.lock().expect("closes mutex").is_empty());
}

// ---------------------------------------------------------------------------------------------
// The zod → serde parity inventory: values a natural Rust type would refuse
// ---------------------------------------------------------------------------------------------

/// `GET /machines/:id/keys` is `unknown[]` + `KeyGrant.safeParse` **per element** in
/// `relay-client.ts:572-576`, so one unreadable row costs that row and nothing else.
///
/// A `Vec<KeyGrant>` in Rust would be strictly stricter and would leave this client with **no keys
/// at all** — which renders as a machine whose sessions never decrypt, not as an error anyone can
/// read. The odd values here must therefore *survive*, not be rejected.
#[tokio::test]
async fn one_unreadable_grant_row_does_not_cost_the_others() {
    let harness = built(|_| {}).await;
    {
        let mut grants = harness.rest.grants.lock().expect("grants mutex");
        // Three rows a natural `Vec<KeyGrant>` would refuse the whole list for, placed **before**
        // the real grants so a short-circuiting parse cannot pass by accident.
        grants.insert(0, serde_json::json!("not an object at all"));
        grants.insert(1, serde_json::json!({ "scope": "machine" }));
        grants.insert(2, serde_json::json!({ "boxedKey": 42 }));
    }
    // ...and a row that is a *valid* grant carrying a member this client does not know. Unknown
    // keys are stripped, never rejected (`zod.object`, no `.strict()` anywhere in the protocol), so
    // this one must be used rather than skipped.
    let extra_key = generate_symmetric_key();
    let mut row = serde_json::to_value(harness.grant(FrameScope::Session, &extra_key, Some("s-7")))
        .expect("serialize");
    row["somethingNewerRelaysSend"] = serde_json::json!({ "nested": [1, 2, 3] });
    harness.rest.grant_row(row);

    harness.client.connect().await.expect("connect");

    // The machine grant, which came after two unreadable rows, was still used.
    assert!(harness.client.has_machine_key());
    // ...and so was the one with the unknown member.
    harness.deliver(
        FrameScope::Session,
        Some("s-7"),
        &extra_key,
        &a_session_event("s-7", "status"),
    );
    until("the event from the forward-compatible grant", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
}

/// `relay-client.ts:192-195` reads `(raw as { grant?: unknown })?.grant` and validates **only the
/// grant** — never the envelope around it.
///
/// Deserializing the protocol's `KeyGrantEvent` here would additionally require its `type` member,
/// so a relay that pushed `{grant: …}` alone would have every live grant refused and every session
/// opened after connect stay dark. The odd shape must survive.
#[tokio::test]
async fn a_key_grant_push_with_no_envelope_type_is_still_accepted() {
    let harness = connected(|_| {}).await;
    let late_key = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-8"));

    // No `"type"`, and an unknown sibling member for good measure.
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "grant": grant, "pushedAt": "whenever" }),
    );

    until("the grant to land", || {
        harness.deliver(
            FrameScope::Session,
            Some("s-8"),
            &late_key,
            &a_session_event("s-8", "status"),
        );
        !harness.events.lock().expect("events mutex").is_empty()
    })
    .await;
}

/// A frame whose plaintext does not decode is a **silent drop**, not an error and not a close.
///
/// `decodeDaemonEvent` is a `safeParse`, `decodeDaemonFrame` turns a failure into `null`, and the
/// client then ignores it — `version.ts:50-52` states the consequence outright: "the user then sees
/// a hung request, not a version problem". A Rust port that propagated the deserialization error, or
/// closed the socket over it, would turn a newer daemon's event type into a dead connection.
///
/// Three shapes, all of which must leave the transport working: an unknown `type`, no `type` at
/// all, and a known type with a member of the wrong sort.
#[tokio::test]
async fn an_undecodable_event_is_dropped_without_disturbing_the_connection() {
    let harness = connected(|_| {}).await;

    for body in [
        serde_json::json!({ "type": "session.somethingFromNextYear", "sessionId": "s-1" }),
        serde_json::json!({ "sessionId": "s-1", "seq": 1 }),
        serde_json::json!({ "type": "session.event", "sessionId": "s-1", "seq": "not a number" }),
        serde_json::json!("a bare string"),
    ] {
        harness.deliver(
            FrameScope::Session,
            Some("s-1"),
            &harness.session_key,
            &body,
        );
    }
    settle().await;
    assert!(harness.events.lock().expect("events mutex").is_empty());
    assert!(
        harness.closes.lock().expect("closes mutex").is_empty(),
        "nothing was torn down"
    );

    // The connection still carries a good frame, which is what "dropped" has to mean.
    let event = a_session_event("s-1", "status");
    harness.deliver(
        FrameScope::Session,
        Some("s-1"),
        &harness.session_key,
        &event,
    );
    until("the good event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
}

/// A `relay.frame` carrying members this client does not know is accepted, not refused.
///
/// Global rule 1 of the parity inventory: every object on this wire is a bare `z.object` and
/// unknown keys are **stripped**, never rejected — the additive-compatibility policy is built on
/// it. `#[serde(deny_unknown_fields)]` anywhere on this path would drop a whole machine's traffic
/// the first time the relay grew a field.
#[tokio::test]
async fn a_relay_frame_with_unknown_members_is_still_opened() {
    let harness = connected(|_| {}).await;
    let event = a_session_event("s-1", "status");
    let sealed = secretbox_seal(&event.to_string(), &harness.session_key).expect("seal");

    harness.relay.push(
        "frame",
        serde_json::json!({
            "type": "relay.frame", "scope": "session", "machineId": MACHINE_ID,
            "sessionId": "s-1", "nonce": sealed.nonce, "ciphertext": sealed.ciphertext,
            "hopCount": 3, "forwardedBy": { "region": "eu" },
        }),
    );

    until("the event", || {
        harness.events.lock().expect("events mutex").len() == 1
    })
    .await;
}

/// A named relay event this transport does not interpret reaches [`RelayTransportClient::on_relay_event`].
///
/// `relay-client.ts` delivers `org` to `onEvent` through a cast (`OrgEvent` is not a member of the
/// `DaemonEvent` union), which a typed Rust handler cannot reproduce. This is the seam that keeps it
/// from being a silent hole — see the module docs.
#[tokio::test]
async fn an_uninterpreted_relay_event_reaches_the_raw_hook() {
    let harness = connected(|_| {}).await;
    type Seen = Vec<(String, Option<serde_json::Value>)>;
    let seen: Arc<Mutex<Seen>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    let _subscription = harness.client.on_relay_event(Arc::new(move |name, data| {
        sink.lock()
            .expect("seen mutex")
            .push((name.to_owned(), data.cloned()));
    }));

    harness.relay.push(
        "org",
        serde_json::json!({ "type": "org", "change": "workspace.member.added" }),
    );

    until("the raw event", || {
        !seen.lock().expect("seen mutex").is_empty()
    })
    .await;
    let seen = seen.lock().expect("seen mutex");
    assert_eq!(seen[0].0, "org");
    assert_eq!(
        seen[0].1.as_ref().and_then(|data| data.get("change")),
        Some(&serde_json::json!("workspace.member.added"))
    );
    // ...and it was **not** forced into the typed event stream, which has no variant for it.
    assert!(harness.events.lock().expect("events mutex").is_empty());
}

/// The grant re-fetch is one-shot **per burst**, not per frame.
///
/// A stream of frames for a session this client holds no key for is the normal shape of the miss —
/// the frames keep arriving while the fetch is in flight — so a port without the flag turns one
/// missing grant into a REST call per frame.
#[tokio::test]
async fn a_burst_of_frames_for_an_unknown_session_does_not_become_a_burst_of_rest_calls() {
    let harness = connected(|_| {}).await;
    let unknown = generate_symmetric_key();
    let before = harness.rest.key_fetches();

    for _ in 0..40 {
        harness.deliver(
            FrameScope::Session,
            Some("s-99"),
            &unknown,
            &a_session_event("s-99", "status"),
        );
    }
    settle().await;

    let fetches = harness.rest.key_fetches() - before;
    assert!(fetches >= 1, "at least one re-fetch happened");
    assert!(
        fetches < 40,
        "40 frames must not be 40 REST calls, got {fetches}"
    );
}

/// A command sent before its key exists is reported as **sent**, and provokes a re-fetch.
///
/// `relay-client.ts`: "pre-§7.13 behaviour: a key still in flight is a race, not a refusal". A port
/// that returned `false` here would make a caller with a fallback path take it for a command that
/// is about to become sendable.
#[tokio::test]
async fn a_command_with_no_key_yet_is_a_race_rather_than_a_refusal() {
    let harness = connected(|_| {}).await;
    let before = harness.rest.key_fetches();
    let mut header = chunk_header("r-race");
    header.session_id = Some("s-unknown".to_owned());

    assert!(
        harness.client.send_binary(&header, &payload(64, 1)),
        "reported as sent, not refused"
    );
    settle().await;
    assert!(harness.frames().is_empty(), "but nothing crossed the relay");
    assert!(
        harness.rest.key_fetches() > before,
        "and a re-fetch was provoked"
    );
}

fn input_texts(frames: &[RelayFrame], key: &str) -> Vec<String> {
    frames
        .iter()
        .filter_map(|frame| open(frame, key))
        .filter(|value| value["type"] == "session.input")
        .filter_map(|value| value["text"].as_str().map(str::to_owned))
        .collect()
}

/// Issue #994 §3 (from #798): the grant for a session was published *after* this client fetched
/// grants, and its push reached nobody because the client had not joined its user room yet. The
/// first command for that session used to be dropped with "holds no session key yet", and only
/// the next one worked. It is held instead, and goes out — in order, with what followed it — once
/// the re-fetch it provoked finds the key.
#[tokio::test]
async fn a_session_command_sent_before_its_key_arrives_waits_for_the_re_fetch() {
    let harness = connected(|_| {}).await;
    // Stored after the connect's fetch, and never pushed: only a re-fetch can find it.
    let late_key = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-2"));
    harness.rest.grant(&grant);

    harness.client.send(&session_input("s-2", "first"));
    harness.client.send(&session_input("s-2", "second"));

    let frames = harness.wait_for_frames(2).await;
    assert_eq!(
        input_texts(&frames, &late_key),
        vec!["first".to_owned(), "second".to_owned()],
        "both commands, in the order they were sent, sealed under the key the re-fetch found"
    );
    assert_eq!(harness.client.awaiting_key_count(), 0);
}

/// The hold is for a key in flight, not a queue for a key that does not exist: once a fetch that
/// began after the command was sent has found nothing, the command is dropped and said so.
#[tokio::test]
async fn a_session_command_whose_key_no_fetch_finds_is_dropped_and_reported() {
    let harness = connected(|_| {}).await;
    harness.client.send(&session_input("s-nowhere", "lost"));

    until("the held command to settle", || {
        harness.client.awaiting_key_count() == 0
    })
    .await;
    settle().await;
    assert!(harness.frames().is_empty(), "nothing could be sealed");
    assert!(
        harness
            .logged()
            .contains("dropped 1 command(s) for machine=m-1 session=s-nowhere"),
        "{}",
        harness.logged()
    );
}

/// A key **pushed** while commands wait on it releases them, without waiting on the fetch.
#[tokio::test]
async fn a_pushed_grant_releases_the_commands_waiting_on_its_key() {
    let harness = connected(|_| {}).await;
    let late_key = generate_symmetric_key();
    // The fetch the command provokes answers from the store as it is now — no grant — and only
    // when released, so the push is the only route that can deliver before then.
    harness
        .rest
        .gate_next_keys
        .store(true, std::sync::atomic::Ordering::SeqCst);
    harness.client.send(&session_input("s-3", "waiting"));
    until("the provoked fetch", || harness.rest.key_fetches() == 2).await;

    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-3"));
    harness.relay.push(
        "key.grant",
        serde_json::json!({ "type": "key.grant", "grant": grant }),
    );
    let frames = harness.wait_for_frames(1).await;
    assert_eq!(input_texts(&frames, &late_key), vec!["waiting".to_owned()]);

    // The stale fetch settling afterwards neither resends it nor reports it lost.
    harness.rest.keys_gate.notify_one();
    until("the fetch to settle", || {
        harness.client.awaiting_key_count() == 0
    })
    .await;
    settle().await;
    assert_eq!(harness.frames().len(), 1, "sent once, not once per route");
    assert!(
        !harness.logged().contains("dropped 1 command"),
        "{}",
        harness.logged()
    );
}

/// A fetch already in flight when a command is held cannot have seen a grant published after it
/// began, so its "no key" is not an answer for that command: another fetch is owed, and finds it.
#[tokio::test]
async fn a_fetch_that_began_before_a_command_was_held_does_not_drop_it() {
    let harness = connected(|_| {}).await;
    // An inbound frame for a session this client has no key for starts a fetch, gated so that it
    // answers from the store as it is *now*.
    harness
        .rest
        .gate_next_keys
        .store(true, std::sync::atomic::Ordering::SeqCst);
    harness.deliver(
        FrameScope::Session,
        Some("s-9"),
        &generate_symmetric_key(),
        &a_session_event("s-9", "status"),
    );
    until("the in-flight fetch", || harness.rest.key_fetches() == 2).await;

    // The grant lands after that fetch looked, and then the command is sent.
    let late_key = generate_symmetric_key();
    let grant = harness.grant(FrameScope::Session, &late_key, Some("s-4"));
    harness.rest.grant(&grant);
    harness
        .client
        .send(&session_input("s-4", "after the fetch began"));
    settle().await;
    harness.rest.keys_gate.notify_one();

    let frames = harness.wait_for_frames(1).await;
    assert_eq!(
        input_texts(&frames, &late_key),
        vec!["after the fetch began".to_owned()]
    );
    assert!(harness.rest.key_fetches() >= 3, "a second fetch was made");
}

/// [`SessionTransport::transport_info`] is `relay`, always, and carries `relay_only` through.
#[tokio::test]
async fn the_transport_reports_itself_as_relay_and_carries_relay_only() {
    let harness = built(|options| options.relay_only = true).await;
    let info = harness.client.transport_info();
    assert_eq!(info.mode, TransportMode::Relay);
    assert!(info.relay_only);
}

/// Independent review of #876: the file store's first-use write must pick one winner even when
/// several processes race it. Independent store instances over one file stand in for processes --
/// each has its own memory, so only the file and its lock are shared. Red without the lock: callers
/// answer their own keys while the file keeps one of them.
#[test]
fn racing_writers_agree_on_one_pinned_key() {
    use kax_forwarder::MachineKeyPinStore as _;
    let dir = std::env::temp_dir().join(format!("kax-pins-race-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("known_machines.json");
    let _ = std::fs::remove_file(&path);
    let barrier = Arc::new(std::sync::Barrier::new(8));
    let answers: Vec<String> = (0..8)
        .map(|i| {
            let path = path.clone();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                let store = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.a");
                barrier.wait();
                store
                    .trust("m-1", &format!("key-{i}"))
                    .expect("decided within the budget")
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|handle| handle.join().expect("writer"))
        .collect();
    let on_disk = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.a")
        .get("m-1")
        .expect("a pin was written");
    assert!(
        answers.iter().all(|answer| *answer == on_disk),
        "writers disagree about the pin: {answers:?} vs {on_disk}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Guard case: with no usable state directory the pins live in memory for the session, and the first
/// key still wins -- a second, different key for the same machine is answered with the first.
#[test]
fn with_an_unusable_state_directory_the_first_pin_still_wins_in_memory() {
    use kax_forwarder::MachineKeyPinStore as _;
    let dir = common::TempDir::new_public("pin-unusable");
    let file = dir.0.join("regular-file");
    std::fs::write(&file, "").expect("regular file");
    let path = file.join("known_machines.json");
    let pins = kax_forwarder::FileMachineKeyPins::new(&path, "https://relay.a");
    assert_eq!(pins.trust("m-1", "key-first").as_deref(), Some("key-first"));
    assert_eq!(
        pins.trust("m-1", "key-second").as_deref(),
        Some("key-first")
    );
}

/// Issue #980: a key the relay re-sealed is accepted beside a pinned machine key and raises no
/// key-change warning. `relay-client.ts`'s "relay-sealed grants".
#[tokio::test]
async fn a_relay_sealed_grant_is_accepted_beside_the_pin() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let relay = generate_signing_key_pair();
    let relay_public_key = relay.public_key.clone();
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
        options.trusted_relay_workspace_id = Some("w-1".to_owned());
        options.trusted_relay_public_key = Some(relay_public_key);
    })
    .await;
    *harness.rest.relay_key.lock().expect("relay key") = Some(relay.public_key.clone());
    // The machine key is already pinned, as it is for any client that has seen the machine once:
    // the relay-sealed grant must be accepted *beside* that pin, not only in its absence.
    pins.set_for_test(MACHINE_ID, &harness.machine.public_key);
    // Only relay-sealed grants on the relay: the daemon never sealed to this device.
    harness.rest.grants.lock().expect("grants").clear();
    let machine_key = harness.machine_key.clone();
    harness
        .rest
        .grant(&harness.grant_from(&relay, FrameScope::Machine, &machine_key, None));
    harness.client.connect().await.expect("the client connects");

    harness.client.send(&session_list());
    let frames = harness.wait_for_frames(1).await;
    assert!(
        open(&frames[0], &machine_key).is_some(),
        "a relay-sealed machine key was not installed"
    );
    assert_eq!(
        pins.0.lock().expect("pins").get(MACHINE_ID),
        Some(&harness.machine.public_key),
        "the relay's key displaced the machine key's pin"
    );
    assert!(
        !harness.logged().contains("WARNING"),
        "a relay-sealed grant raised a key-change warning: {}",
        harness.logged()
    );
}

/// The exemption is for the key `/relay-key` names and nothing else: with a pin, a grant from an
/// unnamed sender is refused and warned about exactly as before.
#[tokio::test]
async fn a_sender_the_relay_did_not_name_is_still_refused() {
    let relay = generate_signing_key_pair();
    let impostor = generate_signing_key_pair();
    let named = relay.public_key.clone();
    let harness = built(|_| {}).await;
    let machine_public = harness.machine.public_key.clone();
    let harness = rebuilt_with_pin(harness, &machine_public);
    *harness.rest.relay_key.lock().expect("relay key") = Some(named);
    harness.rest.grants.lock().expect("grants").clear();
    let planted = generate_symmetric_key();
    harness
        .rest
        .grant(&harness.grant_from(&impostor, FrameScope::Machine, &planted, None));
    harness.client.connect().await.expect("the client connects");
    harness.client.send(&session_list());
    settle().await;
    assert!(
        harness.frames().is_empty(),
        "a key from a sender the relay did not name was installed"
    );
    assert!(harness.logged().contains("WARNING"), "{}", harness.logged());
}

/// With no relay key named (feature off, or an older relay), a relay-sealed row is just another
/// unpinned sender: refused against the pin.
#[tokio::test]
async fn a_relay_sealed_grant_is_refused_when_no_relay_key_is_named() {
    let relay = generate_signing_key_pair();
    let harness = built(|_| {}).await;
    let machine_public = harness.machine.public_key.clone();
    let harness = rebuilt_with_pin(harness, &machine_public);
    harness.rest.grants.lock().expect("grants").clear();
    let machine_key = harness.machine_key.clone();
    harness
        .rest
        .grant(&harness.grant_from(&relay, FrameScope::Machine, &machine_key, None));
    harness.client.connect().await.expect("the client connects");
    harness.client.send(&session_list());
    settle().await;
    assert!(
        harness.frames().is_empty(),
        "an unnamed relay key was trusted"
    );
}

/// The same harness with a fresh client pinned to `machine_public`, before it connects.
fn rebuilt_with_pin(mut harness: Harness, machine_public: &str) -> Harness {
    let mut options = RelayTransportClientOptions::new(
        harness.relay.url(),
        MACHINE_ID,
        RelayIdentity {
            user_id: "u-1".to_owned(),
            public_key: harness.user.public_key.clone(),
            secret_key: harness.user.secret_key.clone(),
        },
        Arc::clone(&harness.rest) as Arc<dyn HttpTransport>,
    );
    options.pinned_machine_public_key = Some(machine_public.to_owned());
    let sink = Arc::clone(&harness.logs);
    options.log = Some(Arc::new(move |line: &str| {
        sink.lock().expect("log mutex").push(line.to_owned());
    }));
    harness.client = RelayTransportClient::new(options);
    harness
}

/// ...and with nothing pinned yet, a relay-sealed grant is installed without becoming the pin: the
/// daemon's own grant is what a first use pins.
#[tokio::test]
async fn a_relay_sealed_grant_is_never_pinned_on_first_use() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let relay = generate_signing_key_pair();
    let relay_public_key = relay.public_key.clone();
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
        options.trusted_relay_workspace_id = Some("w-1".to_owned());
        options.trusted_relay_public_key = Some(relay_public_key);
    })
    .await;
    *harness.rest.relay_key.lock().expect("relay key") = Some(relay.public_key.clone());
    harness.rest.grants.lock().expect("grants").clear();
    let machine_key = harness.machine_key.clone();
    harness
        .rest
        .grant(&harness.grant_from(&relay, FrameScope::Machine, &machine_key, None));
    harness.client.connect().await.expect("the client connects");
    harness.client.send(&session_list());
    let frames = harness.wait_for_frames(1).await;
    assert!(open(&frames[0], &machine_key).is_some());
    assert!(
        pins.0.lock().expect("pins").get(MACHINE_ID).is_none(),
        "the relay's key was pinned as the machine key"
    );
}

#[tokio::test]
async fn an_unconfigured_relay_key_is_not_used_as_a_machine_pin() {
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let relay = generate_signing_key_pair();
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    *harness.rest.relay_key.lock().expect("relay key") = Some(relay.public_key.clone());
    harness.rest.grants.lock().expect("grants").clear();
    harness.rest.grant(&harness.grant_from(
        &relay,
        FrameScope::Machine,
        &harness.machine_key,
        None,
    ));
    harness.client.connect().await.expect("the client connects");
    harness.client.send(&session_list());
    settle().await;

    assert!(pins.0.lock().expect("pins").get(MACHINE_ID).is_none());
    assert!(harness.frames().is_empty());
}

/// Codex review of #980 PR 2, finding 1: with nothing pinned and `/relay-key` failing, a
/// relay-sealed grant is not pinned as the machine key.
#[tokio::test]
async fn nothing_is_pinned_while_the_relay_key_lookup_is_indeterminate() {
    use std::sync::atomic::Ordering;
    let pins = Arc::new(MemoryPins::default());
    let store = Arc::clone(&pins);
    let relay = generate_signing_key_pair();
    let harness = built(move |options| {
        options.machine_key_pins = Some(store as Arc<dyn kax_forwarder::MachineKeyPinStore>);
    })
    .await;
    harness
        .rest
        .relay_key_absent_status
        .store(503, Ordering::SeqCst);
    harness.rest.grants.lock().expect("grants").clear();
    let machine_key = harness.machine_key.clone();
    harness
        .rest
        .grant(&harness.grant_from(&relay, FrameScope::Machine, &machine_key, None));
    harness.client.connect().await.expect("the client connects");
    settle().await;
    assert!(
        pins.0.lock().expect("pins").get(MACHINE_ID).is_none(),
        "a relay-sealed grant was pinned as the machine key on an indeterminate lookup"
    );
}
