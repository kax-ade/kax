//! The WebRTC data path as an outbound preference: the openness mirror, the per-user queue, and
//! every boundary where a frame could be lost between the two paths.
//!
//! # What each test is *for*
//!
//! The property under test throughout is **no frame is lost at a boundary**. A channel that is
//! closed, that closes while a frame is queued, that refuses one as oversized, or that is simply
//! slower than the daemon must each end with the frame delivered by *some* path. The second
//! property is **ordering**: everything targeted at one user goes through one FIFO — one per *user*,
//! not per channel, so it spans a re-offer — and a frame that fell back to the relay cannot
//! overtake one still waiting for the channel. The one exception is a full queue, where delivery
//! deliberately beats order; `an_overflowing_queue_falls_back_to_the_relay_rather_than_dropping`
//! is that case and the log line says so.
//!
//! # Every test here was watched failing first
//!
//! Each mutation below was applied to the source, the suite was run, and the named test was
//! observed red before the source was put back. The *observed* column is what the run printed, not
//! what it was expected to print.
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `a_targeted_reply_rides_an_open_channel_instead_of_the_relay` | `send_event`'s `channel` lookup replaced by `None`: the floor always | red — "timed out waiting for the reply on the channel" (8 of 11 tests fell with it) |
//! | `a_reply_takes_the_floor_until_the_channel_opens` | same | red — "timed out waiting for the post-open reply on the channel" |
//! | `a_frame_queued_for_a_channel_that_closes_mid_flight_still_reaches_the_relay` | the pump drops the `PeerChannel::send` error, exactly as `data-path.ts` does | red — the frame reached neither path; "timed out waiting for the refused frame on the floor" |
//! | `a_frame_the_channel_refuses_is_delivered_over_the_relay_instead` | same | red — same shape |
//! | `a_frame_is_not_offered_to_a_channel_the_uplink_already_knows_is_closed` | the pump stops re-reading the mirror and offers every eligible frame | red — send attempts `left: 2, right: 1` |
//! | `frames_for_one_user_keep_their_order_across_a_path_switch` | `send_event` bypasses the queue when the mirror says closed | red — "the second frame must wait behind the first rather than overtaking it on the floor" |
//! | `an_overflowing_queue_falls_back_to_the_relay_rather_than_dropping` | `Enqueued::Overflowed` drops the frame instead of handing it back | red — "timed out waiting for the overflow on the floor" |
//! | `a_reply_too_large_for_the_channel_is_split_against_the_channels_ceiling` | `send_chunked` goes back to `ChunkOptions::default()` (262144) | red — nothing reached the channel: the unsplit frame was refused and floored |
//! | `a_large_reply_to_a_closed_channel_is_not_split_against_the_channels_ceiling` | `send_event` reads the mirror as `channel.is_some()` — openness ignored | red — relay frames `left: 4, right: 1` |
//! | `on_daemon_event_neither_awaits_nor_spawns` | one `tokio::spawn(async {})` at the top of `on_daemon_event` | red — the worker thread panicked, "must not need a runtime" |
//! | `a_frame_arriving_on_a_channel_is_attributed_to_the_channel_bound_user` | `dispatch_channel_frame` prefers `frame.sender_user_id` | red — `left: ["relay:m-inbound:u-evil"]` |
//! | `a_channel_frame_for_another_machine_is_dropped` | `dispatch_frame`'s machine filter deleted | red |
//! | `an_offer_is_answered_and_the_resulting_channel_carries_the_next_reply` | `on_signal` always hands the offer to the host instead of driving a path | red — "timed out waiting for the answer signal" |
//! | `a_second_channel_for_one_user_replaces_and_closes_the_first` | `attach_channel` leaves the replaced channel open | red — "timed out waiting for the replaced channel to be closed" |
//! | `a_channel_swap_keeps_a_users_frames_in_one_queue` | `attach_channel` builds a fresh queue and pump per channel instead of swapping (the design before review) | red — "a reply queued after the swap must wait behind the two before it, not ride a second pump" |
//! | `an_offer_is_answered_and_the_resulting_channel_carries_the_next_reply` (its ICE half) | the non-offer branch of `on_signal` drops the signal instead of pushing it to the bus | red — "timed out waiting for the candidate to reach the peer" |
//! | `an_offer_superseded_during_its_ice_fetch_does_not_take_over` | the supersede check in `on_signal` deleted | red — peers built `left: 2, right: 1` |
//!
//! **Two mutants survived and were answered rather than left standing.** Reading the mirror in
//! `send_event` survived everything: the pump re-reads it, so the *delivery* is identical either
//! way — only the split budget differs, which is what
//! `a_large_reply_to_a_closed_channel_is_not_split_against_the_channels_ceiling` now pins. And a
//! `machineId` filter inside `dispatch_channel_frame` survived its own deletion, because
//! `dispatch_frame` already filters; the duplicate was **removed** rather than kept with a comment,
//! and the test now fences the check that actually runs.
//!
//! # These tests run on a **current-thread** runtime, and that is load-bearing
//!
//! `#[tokio::test]` builds `new_current_thread`. Several tests below deliberately block the pump
//! task and then push more frames from the test's own thread; if the push were anything but
//! non-blocking — a `block_on`, a lock held across an await, a bounded `send().await` — the whole
//! runtime would deadlock rather than fail an assertion. `on_daemon_event_neither_awaits_nor_spawns`
//! closes the remaining hole by running the synchronous path with **no runtime at all**.

mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use cadre_forwarder::channel::{ChannelError, PeerChannel, CHANNEL_QUEUE_DEPTH};
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, RelayFrame, SessionLifecycle, SessionLifecycleChange,
    SessionListResult, SessionRoundsResult, SignalBody, SignalIce, SignalMessage, SignalOffer,
};
use cadre_webrtc::chunking::{
    exceeds_message_limit, text_from_frame, BinaryChunkReassembler, ChunkReassemblerLimits,
    TRANSPORT_CHUNK,
};
use cadre_webrtc::types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, RtcDataPeer,
};

use common::{deliver, deliver_sealed, harness, machine_key, open_frame, summary, Harness};

#[tokio::test]
async fn direct_live_events_keep_the_room_only_when_its_audience_is_not_covered() {
    use serde_json::json;
    let machine = "m-live-peer";
    let session = "s-live-peer";
    let user = "u-owner";
    let h = harness(machine, vec![summary(session)], |_| {}).await;
    h.relay.wait_for("hello", |r| r.hello().is_some()).await;
    let key = h.keys.ensure(session);
    let channel = StubChannel::new(true, 65_535);
    h.forwarder.attach_channel(user, channel.clone());
    deliver_sealed(
        &h,
        machine,
        "session",
        Some(session),
        &key,
        &json!({"type":"session.attach","sessionId":session,"fromSeq":0,"peerLive":true})
            .to_string(),
        Some(user),
    );
    wait_until("admission on the data channel", || {
        !channel.sent().is_empty()
    })
    .await;
    let publish_audience = |revision: u64, count: usize| {
        h.relay.push(
            "presence",
            json!({
                "type":"presence","sessionId":session,"viewers":[],
                "relayAudience":{"revision":revision,"viewers":{user: count}}
            }),
        );
    };
    // Fenced by a relay command reply submitted after the presence event.
    let snapshot_barrier = || {
        deliver_sealed(
            &h,
            machine,
            "session",
            Some(session),
            &key,
            &json!({"type":"session.attach","sessionId":session,"fromSeq":0,"peerLive":true})
                .to_string(),
            Some(user),
        );
    };
    let event = |seq| {
        serde_json::from_value::<DaemonEvent>(json!({
            "type":"session.event","sessionId":session,"seq":seq,"ts":"2026-12-02T00:00:00Z",
            "event":{"kind":"assistant_text","data":{"text":"live"}}
        }))
        .unwrap()
    };
    publish_audience(1, 1);
    snapshot_barrier();
    wait_until("first snapshot processed", || channel.sent().len() >= 2).await;
    h.host.broadcast(&event(1));
    wait_until("first live event on the data channel", || {
        channel.sent().len() >= 3
    })
    .await;
    assert!(h.relay.recorded().frames().is_empty());

    publish_audience(2, 2); // another tab for this same account has no individual channel
    snapshot_barrier();
    wait_until("second snapshot processed", || channel.sent().len() >= 4).await;
    h.host.broadcast(&event(2));
    let relayed = h
        .relay
        .wait_for("the duplicate-account room fallback", |r| {
            !r.frames().is_empty()
        })
        .await;
    assert_eq!(open_frame(&relayed.frames()[0], &key)["seq"], 2);
    wait_until("second live event on the data channel", || {
        channel.sent().len() >= 5
    })
    .await;
}

/// The far end is a real TCP/WebSocket peer. Only bootstrap and session admission go via the
/// relay stub; after those steps neither a machine request nor its reply should appear there.
#[tokio::test]
async fn scoped_loopback_reuses_relay_identity_and_refuses_unadmitted_sessions() {
    use cadre_crypto::{secretbox_open, secretbox_seal, Sealed};
    use futures::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio_tungstenite::tungstenite::Message;

    let machine = "m-loopback";
    let user = "u-owner";
    let session = "s-loopback";
    let h = harness(machine, vec![summary(session)], |_| {}).await;
    let recorded = h.relay.wait_for("hello", |r| r.hello().is_some()).await;
    let machine_key = machine_key(&recorded, &h.rest.owner.secret_key);
    let session_key = h.keys.ensure(session);
    *h.host.echo.lock().unwrap() = Some(marked_result("s-reply"));
    let mut relay_samples = Vec::new();
    for index in 0..30 {
        let start = std::time::Instant::now();
        deliver(&h, machine, &machine_key, session_list(), Some(user));
        let seen = h
            .relay
            .wait_for("relay-path reply", |r| r.frames().len() > index)
            .await;
        assert_eq!(
            marker_of(&open_frame(&seen.frames()[index], &machine_key)),
            "s-reply"
        );
        relay_samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    relay_samples.sort_by(f64::total_cmp);
    let start = std::time::Instant::now();
    deliver(
        &h,
        machine,
        &machine_key,
        json!({
            "type": "binary.frame", "payloadB64": "",
            "header": { "type": "transport.loopback.offer", "requestId": uuid::Uuid::new_v4().to_string() }
        }),
        Some(user),
    );
    let offer = h
        .relay
        .wait_for("loopback offer", |r| r.frames().len() > 30)
        .await;
    let reply = open_frame(&offer.frames()[30], &machine_key);
    let envelope = serde_json::from_value(reply).unwrap();
    let binary = cadre_transport::from_binary_envelope(envelope).unwrap();
    assert_eq!(binary.header.r#type, "transport.loopback.result");
    let info: Value = serde_json::from_slice(&binary.payload).unwrap();
    let secret = info["secret"].as_str().unwrap();
    let url = format!("ws://127.0.0.1:{}", info["port"]);
    let (mut invalid, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    invalid.next().await.unwrap().unwrap();
    invalid
        .send(Message::Text("invalid proof".into()))
        .await
        .unwrap();
    drop(invalid);
    let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    let challenge: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    let challenge = Sealed {
        nonce: challenge["nonce"].as_str().unwrap().into(),
        ciphertext: challenge["ciphertext"].as_str().unwrap().into(),
    };
    assert_eq!(
        secretbox_open(&challenge, secret).as_deref(),
        Some("cadre-loopback:hello:v1")
    );
    let proof = secretbox_seal("cadre-loopback:accept:v1", secret).unwrap();
    socket
        .send(Message::Text(
            json!({ "nonce": proof.nonce, "ciphertext": proof.ciphertext })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().to_text().unwrap(),
        "ready"
    );
    let setup = start.elapsed();

    let wire = |session_id: Option<&str>, key: &str, body: Value| -> Message {
        let sealed = secretbox_seal(&body.to_string(), key).unwrap();
        let mut frame = json!({
            "type": "relay.frame", "machineId": machine,
            "scope": if session_id.is_some() { "session" } else { "machine" },
            "senderUserId": "not-the-bound-user",
            "nonce": sealed.nonce, "ciphertext": sealed.ciphertext,
        });
        if let Some(id) = session_id {
            frame["sessionId"] = json!(id);
        }
        Message::Text(frame.to_string().into())
    };
    *h.host.echo.lock().unwrap() = Some(marked_result("s-reply"));
    // Both forged scope and a valid session key without a relay-admitted room must fail.
    let rounds = || json!({"type":"session.rounds","machineId":machine,"sessionId":session,"requestId":"rounds"});
    socket
        .send(wire(Some(session), &session_key, rounds()))
        .await
        .unwrap();
    socket
        .send(wire(None, &machine_key, rounds()))
        .await
        .unwrap();
    let mut samples = Vec::new();
    for _ in 0..30 {
        let started = std::time::Instant::now();
        socket
            .send(wire(None, &machine_key, session_list()))
            .await
            .unwrap();
        let reply = socket.next().await.unwrap().unwrap();
        let frame: RelayFrame = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert_eq!(marker_of(&open_frame(&frame, &machine_key)), "s-reply");
        assert_eq!(frame.target_user_id.as_deref(), Some(user));
        samples.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    let state = h.host.log.lock().unwrap();
    assert_eq!(state.commands.len(), 60);
    assert!(state.commands.iter().all(|(_, connection, identity)| {
        connection == "relay:m-loopback:u-owner"
            && identity
                .as_ref()
                .is_some_and(|identity| identity.user_id == user)
    }));
    drop(state);
    assert_eq!(h.relay.recorded().frames().len(), 31);
    samples.sort_by(f64::total_cmp);
    println!(
        "relay stub: n=30 request/reply p50 {:.3} ms p95 {:.3} ms",
        relay_samples[14], relay_samples[28]
    );
    println!("scoped loopback: bootstrap {:.3} ms; n=30 request/reply p50 {:.3} ms p95 {:.3} ms; 0 payload frames over relay",
        setup.as_secs_f64() * 1000.0, samples[14], samples[28]);
}

#[tokio::test]
async fn oversized_history_is_reassembled_over_the_relay_without_a_peer() {
    use serde_json::{json, Value};
    let machine = "m-history-floor";
    let session = "s-history-floor";
    let h = harness(machine, vec![summary(session)], |_| {}).await;
    h.relay.wait_for("hello", |r| r.hello().is_some()).await;
    let key = h.keys.ensure(session);
    let response: SessionRoundsResult = serde_json::from_value(json!({
        "type":"session.rounds.result","machineId":machine,"sessionId":session,
        "requestId":"r","roundId":"round","count":1,"rounds":[],"hasMore":false,
        "events":[{"seq":1,"ts":"2026-12-02T00:00:00Z",
        "event":{"kind":"tool_result","data":{"output":"x".repeat(2 * 1024 * 1024)}}}]
    }))
    .unwrap();
    let expected = serde_json::to_value(&response).unwrap();
    *h.host.echo.lock().unwrap() = Some(DaemonEvent::SessionRoundsResult(response));
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut received = 0;
    let start = std::time::Instant::now();
    for _ in 0..3 {
        deliver_sealed(
            &h,
            machine,
            "session",
            Some(session),
            &key,
            &json!({"type":"session.rounds","machineId":machine,"sessionId":session,
            "requestId":"r","roundId":"round","cursor":"forward:"})
            .to_string(),
            Some("u-owner"),
        );
        loop {
            let seen = h
                .relay
                .wait_for("history chunk", |r| r.frames().len() > received)
                .await;
            let frame = &seen.frames()[received];
            assert_eq!(frame.session_id.as_deref(), Some(session));
            let envelope = serde_json::from_value(open_frame(frame, &key)).unwrap();
            let chunk = cadre_transport::from_binary_envelope(envelope).unwrap();
            received += 1;
            if let Some(whole) = reassembler.accept(chunk) {
                let rebuilt: Value =
                    serde_json::from_str(&text_from_frame(&whole).unwrap()).unwrap();
                assert_eq!(rebuilt, expected);
                break;
            }
        }
    }
    println!(
        "6 MiB synthetic relay history: {:.1} ms, {received} frames",
        start.elapsed().as_secs_f64() * 1000.0
    );
}

// ---------------------------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------------------------

/// A [`PeerChannel`] a test can open, close, stall and make refuse.
///
/// A stub rather than a real `WebRtcDataPath` for the boundary tests, because what is under test
/// here is the *queue* — what happens to a frame when the channel says no, and in what order. A
/// real path would answer those questions with a UDP socket and an SDP parser in the loop. The path
/// itself is driven for real in `an_offer_is_answered_and_the_resulting_channel_carries_the_next_reply`.
struct StubChannel {
    open: AtomicBool,
    /// What [`PeerChannel::message_limit`] reports — what `send_event` sizes against.
    limit: usize,
    /// What the channel will actually accept. Set *below* `limit` to model the case the port must
    /// survive: a channel that refuses a message the sender had every reason to think would fit
    /// (a renegotiated ceiling, or `webrtc-rs`'s refusal at exactly the maximum).
    accepts_up_to: usize,
    sent: Mutex<Vec<String>>,
    /// Locked by the test to stall the pump mid-send.
    gate: tokio::sync::Mutex<()>,
    /// Raised before the gate is taken, so a test can wait for "the pump is inside `send`" rather
    /// than sleeping and hoping.
    entered: AtomicUsize,
    closed: AtomicBool,
}

impl std::fmt::Debug for StubChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StubChannel")
            .field("open", &self.open.load(Ordering::SeqCst))
            .field("sent", &self.sent.lock().expect("sent mutex").len())
            .finish_non_exhaustive()
    }
}

impl StubChannel {
    fn new(open: bool, limit: usize) -> Arc<Self> {
        Arc::new(Self {
            open: AtomicBool::new(open),
            limit,
            accepts_up_to: limit,
            sent: Mutex::new(Vec::new()),
            gate: tokio::sync::Mutex::new(()),
            entered: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
        })
    }

    /// A channel whose real ceiling is below what it advertises.
    fn lying(limit: usize, accepts_up_to: usize) -> Arc<Self> {
        Arc::new(Self {
            open: AtomicBool::new(true),
            limit,
            accepts_up_to,
            sent: Mutex::new(Vec::new()),
            gate: tokio::sync::Mutex::new(()),
            entered: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
        })
    }

    fn set_open(&self, open: bool) {
        self.open.store(open, Ordering::SeqCst);
    }

    fn sent(&self) -> Vec<String> {
        self.sent.lock().expect("sent mutex").clone()
    }
}

#[async_trait::async_trait]
impl PeerChannel for StubChannel {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    fn message_limit(&self) -> usize {
        self.limit
    }

    async fn send(&self, wire: &str) -> Result<(), ChannelError> {
        self.entered.fetch_add(1, Ordering::SeqCst);
        let _gate = self.gate.lock().await;
        if !self.open.load(Ordering::SeqCst) {
            return Err(ChannelError::Closed);
        }
        if wire.len() > self.accepts_up_to {
            return Err(ChannelError::TooLarge {
                bytes: wire.len(),
                limit: self.accepts_up_to,
            });
        }
        self.sent.lock().expect("sent mutex").push(wire.to_owned());
        Ok(())
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.open.store(false, Ordering::SeqCst);
    }
}

/// A `session.list.result` carrying one session id, so replies are distinguishable in order.
fn marked_result(session_id: &str) -> DaemonEvent {
    DaemonEvent::SessionListResult(SessionListResult {
        r#type: SessionListResult::TYPE.to_owned(),
        sessions: vec![summary(session_id)],
    })
}

fn session_list() -> serde_json::Value {
    serde_json::json!({ "type": "session.list" })
}

/// The session ids carried by a recorded reply, as an ordering marker.
fn marker_of(value: &serde_json::Value) -> String {
    value["sessions"][0]["sessionId"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

/// Poll until `predicate`, or fail loudly. The same discipline `StubRelay::wait_for` uses: a fixed
/// sleep either makes the suite slow or turns a race into a rare failure blamed on something else.
async fn wait_until(what: &str, predicate: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while !predicate() {
        if tokio::time::Instant::now() > deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

/// Ask the daemon for a reply addressed to `user`, with `marker` in it.
fn ask(h: &Harness, machine_id: &str, key: &str, user: &str, marker: &str) {
    *h.host.echo.lock().expect("echo") = Some(marked_result(marker));
    deliver(h, machine_id, key, session_list(), Some(user));
}

// ---------------------------------------------------------------------------------------------
// The preference itself
// ---------------------------------------------------------------------------------------------

/// A reply to a user with an open channel rides the channel, and the relay never sees it.
///
/// This is the whole point of 4b: the relay hop is what the data path exists to skip. Without it
/// every reply crosses the relay, which is correct but is the reliability *floor*.
#[tokio::test]
async fn a_targeted_reply_rides_an_open_channel_instead_of_the_relay() {
    let h = harness("m-ride", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    ask(&h, "m-ride", &key, "u-a", "s-ride");

    wait_until("the reply on the channel", || !channel.sent().is_empty()).await;
    let frame: RelayFrame =
        serde_json::from_str(&channel.sent()[0]).expect("the channel carries a relay.frame");
    assert_eq!(
        frame.target_user_id.as_deref(),
        Some("u-a"),
        "still addressed, as on the floor"
    );
    assert_eq!(marker_of(&open_frame(&frame, &key)), "s-ride");
    assert!(
        h.relay.recorded().frames().is_empty(),
        "a frame that rode the channel must not also cross the relay"
    );
}

/// While the channel is not open the reply takes the floor; once it opens the next one rides it.
///
/// The "opens mid-flight" boundary. Nothing is queued waiting for an open that may never come —
/// the floor is available *now*, and a path that never opens must not swallow traffic.
#[tokio::test]
async fn a_reply_takes_the_floor_until_the_channel_opens() {
    let h = harness("m-open", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(false, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    ask(&h, "m-open", &key, "u-a", "s-before");
    let recorded = h
        .relay
        .wait_for("the pre-open reply on the floor", |r| {
            !r.frames().is_empty()
        })
        .await;
    assert_eq!(
        marker_of(&open_frame(&recorded.frames()[0], &key)),
        "s-before"
    );
    assert!(
        channel.sent().is_empty(),
        "a closed channel carries nothing"
    );

    channel.set_open(true);
    ask(&h, "m-open", &key, "u-a", "s-after");
    wait_until("the post-open reply on the channel", || {
        !channel.sent().is_empty()
    })
    .await;
    let frame: RelayFrame = serde_json::from_str(&channel.sent()[0]).expect("a relay.frame");
    assert_eq!(marker_of(&open_frame(&frame, &key)), "s-after");
    assert_eq!(
        h.relay.recorded().frames().len(),
        1,
        "only the pre-open reply crossed the relay"
    );
}

// ---------------------------------------------------------------------------------------------
// Boundaries: a frame must never be lost between the two paths
// ---------------------------------------------------------------------------------------------

/// A frame handed to a channel that closes while it is in flight comes back and takes the floor.
///
/// `data-path.ts` writes `peer.send(data)` and drops the error, so this frame would be lost with
/// nothing logged. The pump reports the refusal and re-sends on the relay, which is the divergence
/// this port makes deliberately.
#[tokio::test]
async fn a_frame_queued_for_a_channel_that_closes_mid_flight_still_reaches_the_relay() {
    let h = harness("m-close", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    // Stall the pump *inside* `send`, so the frame is committed to the channel before it dies.
    let gate = channel.gate.lock().await;
    ask(&h, "m-close", &key, "u-a", "s-inflight");
    wait_until("the pump to reach the channel", || {
        channel.entered.load(Ordering::SeqCst) == 1
    })
    .await;

    channel.set_open(false); // the peer went away mid-send
    drop(gate);

    let recorded = h
        .relay
        .wait_for("the refused frame on the floor", |r| !r.frames().is_empty())
        .await;
    assert_eq!(
        marker_of(&open_frame(&recorded.frames()[0], &key)),
        "s-inflight",
        "the frame the channel refused is the frame the relay carried"
    );
    assert!(channel.sent().is_empty());
    assert!(
        h.logs
            .lock()
            .expect("logs")
            .iter()
            .any(|line| line.contains("falling back to the relay socket")),
        "the fallback is reported, not silent: {:?}",
        h.logs.lock().expect("logs")
    );
}

/// A frame the channel refuses as oversized takes the floor rather than disappearing.
///
/// The channel here advertises a ceiling it will not honour, which is not a contrived double: on
/// `webrtc-rs` a send of *exactly* the negotiated maximum returns `Ok`, delivers nothing and kills
/// the association, so `cadre_webrtc::peer` refuses at `>= max` — a refusal for a frame the sender
/// measured as fitting. Whatever the reason, the answer must be the floor.
#[tokio::test]
async fn a_frame_the_channel_refuses_is_delivered_over_the_relay_instead() {
    let h = harness("m-refuse", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    // Advertises 65535, accepts 8 bytes: every frame is refused.
    let channel = StubChannel::lying(65_535, 8);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    ask(&h, "m-refuse", &key, "u-a", "s-refused");

    let recorded = h
        .relay
        .wait_for("the refused frame on the floor", |r| !r.frames().is_empty())
        .await;
    assert_eq!(
        marker_of(&open_frame(&recorded.frames()[0], &key)),
        "s-refused"
    );
    assert!(channel.sent().is_empty(), "the channel took nothing");
    assert!(
        h.logs
            .lock()
            .expect("logs")
            .iter()
            .any(|line| line.contains("ceiling") && line.contains("falling back")),
        "the refusal names its reason: {:?}",
        h.logs.lock().expect("logs")
    );
}

/// A frame that fell back to the relay does not overtake one still waiting for the channel.
///
/// The reorder this rules out is the reason every targeted frame goes through the user's queue
/// rather than only the ones that ride the channel: without it, frame B — sent after the channel
/// closed and therefore straight to the floor — arrives before frame A, which was still queued.
#[tokio::test]
async fn frames_for_one_user_keep_their_order_across_a_path_switch() {
    let h = harness("m-order", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    let gate = channel.gate.lock().await;
    ask(&h, "m-order", &key, "u-a", "s-first");
    wait_until("the pump to reach the channel", || {
        channel.entered.load(Ordering::SeqCst) == 1
    })
    .await;

    // The channel dies, and a *later* reply is produced while the first is still in flight.
    channel.set_open(false);
    ask(&h, "m-order", &key, "u-a", "s-second");
    // The second reply must be sitting in the same queue behind the first, not already at the relay.
    wait_until("the second command to be handled", || {
        h.host.commands().len() == 2
    })
    .await;
    assert!(
        h.relay.recorded().frames().is_empty(),
        "the second frame must wait behind the first rather than overtaking it on the floor"
    );

    drop(gate);
    let recorded = h
        .relay
        .wait_for("both frames on the floor", |r| r.frames().len() == 2)
        .await;
    let markers: Vec<String> = recorded
        .frames()
        .iter()
        .map(|frame| marker_of(&open_frame(frame, &key)))
        .collect();
    assert_eq!(markers, vec!["s-first".to_owned(), "s-second".to_owned()]);
}

/// A stalled channel costs a bounded queue and then the relay — never a dropped frame.
///
/// This is the back-pressure decision made observable: the pump awaits, so a slow channel fills the
/// queue, and a full queue answers with the floor plus a log line saying ordering was traded for
/// delivery. The count is what matters: every frame arrives somewhere.
#[tokio::test]
async fn an_overflowing_queue_falls_back_to_the_relay_rather_than_dropping() {
    let h = harness("m-flood", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    let total = CHANNEL_QUEUE_DEPTH + 44;
    let gate = channel.gate.lock().await;
    *h.host.echo.lock().expect("echo") = Some(marked_result("s-flood"));
    for _ in 0..total {
        deliver(&h, "m-flood", &key, session_list(), Some("u-a"));
    }
    wait_until("every command to be handled", || {
        h.host.commands().len() == total
    })
    .await;

    // The overflow reaches the floor while the channel is still stalled on the first frame — a
    // bounded wait rather than an instantaneous read, because `send_frame` is a queue push and the
    // socket flush is a task away.
    h.relay
        .wait_for("the overflow on the floor", |r| !r.frames().is_empty())
        .await;
    assert!(
        channel.sent().is_empty(),
        "the channel is still stalled: everything at the relay overflowed rather than raced ahead"
    );
    assert!(
        h.logs
            .lock()
            .expect("logs")
            .iter()
            .any(|line| line.contains("queue is full")),
        "the overflow is reported"
    );

    drop(gate);
    wait_until("the queue to drain to the channel", || {
        channel.sent().len() + h.relay.recorded().frames().len() == total
    })
    .await;
    assert_eq!(
        channel.sent().len() + h.relay.recorded().frames().len(),
        total,
        "every frame arrived by one path or the other"
    );
}

// ---------------------------------------------------------------------------------------------
// §7.13 against the *channel's* ceiling
// ---------------------------------------------------------------------------------------------

/// A reply that fits the relay but not the channel is split against the **channel's** ceiling.
///
/// The measured incompatibility this exists for: `MAX_DATACHANNEL_MESSAGE_BYTES` is 262144 — what
/// libdatachannel and Chrome negotiate — while a `webrtc-rs` peer never emits `a=max-message-size`
/// and ends up at 65536. A 128 KB reply is therefore "not oversized" by §7.13 and still twice too
/// large for the channel it was about to ride. Sizing the split against the channel is what
/// `ChunkOptions::message_limit` exists for.
#[tokio::test]
async fn a_reply_too_large_for_the_channel_is_split_against_the_channels_ceiling() {
    let h = harness("m-split", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let limit = 65_535;
    let channel = StubChannel::new(true, limit);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    // 120 KiB, chosen against the two budgets rather than picked round: the default 262144 ceiling
    // leaves a 131072-byte chunk width, so an encoded frame under that is *one* message there;
    // 65535 leaves ~36 KB, so the same frame is four. A 128 KiB payload would already be two
    // chunks at the default and the test would prove nothing about the channel's ceiling.
    let payload: Vec<u8> = (0..120u32 * 1024)
        .map(|i| u8::try_from(i.wrapping_mul(31) % 256).unwrap_or(0))
        .collect();
    let header = BinaryFrameHeader {
        cols: None,
        content_type: None,
        error: None,
        r#final: Some(true),
        machine_id: None,
        request_id: "r-split".to_owned(),
        rows: None,
        seq: Some(0),
        session_id: None,
        truncated: None,
        r#type: "fs.readFile.chunk".to_owned(),
    };
    // Computed rather than guessed, for the reason `uplink.rs` computes it: waiting for "more than
    // one" returns before the `final` chunk and reassembles nothing.
    let expected = cadre_webrtc::chunking::chunk_binary_frame(
        &header,
        &payload,
        &cadre_webrtc::chunking::ChunkOptions {
            message_limit: Some(limit),
            ..cadre_webrtc::chunking::ChunkOptions::default()
        },
    )
    .expect("a 128 KiB frame splits against a 64 KiB ceiling")
    .len();
    assert!(
        expected > 1,
        "the fixture must be oversized *for the channel*"
    );
    // ...and not for the relay, which is what makes this test about the channel's ceiling.
    assert_eq!(
        cadre_webrtc::chunking::chunk_binary_frame(
            &header,
            &payload,
            &cadre_webrtc::chunking::ChunkOptions::default(),
        )
        .expect("it splits at the default too")
        .len(),
        1,
        "at the 262144 default this frame is a single message: the split is the channel's doing"
    );

    *h.host.echo_binary.lock().expect("echo") = Some((header, payload.clone()));
    deliver(&h, "m-split", &key, session_list(), Some("u-a"));

    wait_until("every chunk on the channel", || {
        channel.sent().len() >= expected
    })
    .await;
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut restored = Vec::new();
    for wire in channel.sent() {
        assert!(
            !exceeds_message_limit(&wire, limit),
            "a chunk of {} bytes would be refused by a {limit}-byte channel",
            wire.len()
        );
        let frame: RelayFrame = serde_json::from_str(&wire).expect("a relay.frame");
        let body = open_frame(&frame, &key);
        assert_eq!(body["header"]["type"], TRANSPORT_CHUNK);
        let envelope: cadre_protocol::generated::BinaryEnvelope =
            serde_json::from_value(body).expect("a binary envelope");
        let chunk = cadre_transport::from_binary_envelope(envelope).expect("a decodable chunk");
        if let Some(whole) = reassembler.accept(chunk) {
            restored.push(whole);
        }
    }
    assert_eq!(
        restored.len(),
        1,
        "the group reassembles into exactly one frame"
    );
    assert_eq!(restored[0].payload.as_ref(), payload.as_slice());
    assert!(
        h.relay.recorded().frames().is_empty(),
        "no chunk needed the floor"
    );
}

#[tokio::test]
async fn oversized_round_index_stays_on_p2p_for_an_opted_in_reader() {
    let machine = "m-rounds";
    let session = "s-rounds";
    let h = harness(machine, vec![summary(session)], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = h.keys.ensure(session);
    let limit = 65_535;
    let channel = StubChannel::new(true, limit);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    let reply = SessionRoundsResult {
        r#type: SessionRoundsResult::TYPE.to_owned(),
        request_id: "r-rounds".into(),
        machine_id: machine.into(),
        session_id: session.into(),
        round_id: None,
        cursor: None,
        has_more: false,
        count: 0,
        rounds: Vec::new(),
        events: Vec::new(),
        // The transport treats the JSON as opaque, so use a large string to exercise the ceiling.
        error: Some("x".repeat(120 * 1024)),
    };
    *h.host.echo.lock().expect("echo") = Some(DaemonEvent::SessionRoundsResult(reply.clone()));
    let request = |cursor: Option<&str>| {
        let mut command = serde_json::json!({
            "type": "session.rounds", "machineId": machine, "sessionId": session,
            "requestId": reply.request_id,
        });
        if let Some(cursor) = cursor {
            command["cursor"] = serde_json::json!(cursor);
        }
        deliver_sealed(
            &h,
            machine,
            "session",
            Some(session),
            &key,
            &command.to_string(),
            Some("u-a"),
        );
    };

    request(None);
    let relay = h
        .relay
        .wait_for("the legacy reply", |r| !r.frames().is_empty())
        .await;
    let expected = serde_json::to_value(&reply).unwrap();
    assert_eq!(open_frame(&relay.frames()[0], &key), expected);
    assert!(channel.sent().is_empty());

    request(Some("recent:"));
    wait_until("the final round index chunk", || {
        channel.sent().last().is_some_and(|wire| {
            let frame = serde_json::from_str(wire).unwrap();
            open_frame(&frame, &key)["header"]["final"] == true
        })
    })
    .await;
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let wires = channel.sent();
    assert!(wires.len() > 1);
    let mut restored = Vec::new();
    for wire in wires {
        assert!(!exceeds_message_limit(&wire, limit));
        let frame: RelayFrame = serde_json::from_str(&wire).unwrap();
        assert_eq!(frame.target_user_id.as_deref(), Some("u-a"));
        assert_eq!(frame.session_id.as_deref(), Some(session));
        let envelope = serde_json::from_value(open_frame(&frame, &key)).unwrap();
        let chunk = cadre_transport::from_binary_envelope(envelope).unwrap();
        if let Some(whole) = reassembler.accept(chunk) {
            restored.push(
                serde_json::from_str::<serde_json::Value>(&text_from_frame(&whole).unwrap())
                    .unwrap(),
            );
        }
    }
    assert_eq!(restored, vec![expected]);
    assert_eq!(h.relay.recorded().frames().len(), 1);
}

/// A reply to a user whose channel is **closed** is not split against that channel's ceiling.
///
/// This is what the openness read in `send_event` is *for*, and it was found by mutation: making
/// that read unconditionally `true` left the whole suite green, because the pump re-checks openness
/// and floors the frame either way. What it does not re-do is the split — so a dead channel would
/// have gone on chopping every large reply into four relay frames instead of one, for as long as it
/// stayed attached. One frame, not four, is the assertion.
#[tokio::test]
async fn a_large_reply_to_a_closed_channel_is_not_split_against_the_channels_ceiling() {
    let h = harness("m-nosplit", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(false, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    let payload: Vec<u8> = (0..120u32 * 1024)
        .map(|i| u8::try_from(i.wrapping_mul(31) % 256).unwrap_or(0))
        .collect();
    let header = BinaryFrameHeader {
        cols: None,
        content_type: None,
        error: None,
        r#final: Some(true),
        machine_id: None,
        request_id: "r-nosplit".to_owned(),
        rows: None,
        seq: Some(0),
        session_id: None,
        truncated: None,
        r#type: "fs.readFile.chunk".to_owned(),
    };
    *h.host.echo_binary.lock().expect("echo") = Some((header, payload));
    deliver(&h, "m-nosplit", &key, session_list(), Some("u-a"));

    let recorded = h
        .relay
        .wait_for("the reply on the floor", |r| !r.frames().is_empty())
        .await;
    // A settling wait: if a split had happened, the other three chunks would arrive right behind
    // this one, and asserting immediately would pass by racing them.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let frames = h.relay.recorded().frames();
    assert_eq!(
        frames.len(),
        1,
        "the closed channel's ceiling must not shrink the floor's frames"
    );
    assert_eq!(
        open_frame(&frames[0], &key)["header"]["requestId"],
        "r-nosplit",
        "and it is the whole frame, not a chunk of one"
    );
    let _ = recorded;
}

/// A frame is never offered to a channel the uplink already knows is closed.
///
/// The pump re-reads the mirror because the channel can die while a frame waits in the queue, and
/// "offer it anyway and see" is not a safe substitute: `WebRtcDataPath::send` on a closed path
/// **succeeds silently**, parking the frame in a pre-open queue that a single-use path never
/// drains. So the assertion is on the *count of send attempts*, not just on delivery — one, for the
/// frame that was in flight when the channel died, and none for the frame behind it.
#[tokio::test]
async fn a_frame_is_not_offered_to_a_channel_the_uplink_already_knows_is_closed() {
    let h = harness("m-noffer", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let channel = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&channel) as Arc<dyn PeerChannel>);

    let gate = channel.gate.lock().await;
    ask(&h, "m-noffer", &key, "u-a", "s-inflight");
    wait_until("the pump to reach the channel", || {
        channel.entered.load(Ordering::SeqCst) == 1
    })
    .await;
    // Queued behind it while the channel is still believed open, so `allow_channel` is set.
    ask(&h, "m-noffer", &key, "u-a", "s-behind");
    wait_until("the second reply to be queued", || {
        h.host.commands().len() == 2
    })
    .await;

    channel.set_open(false);
    drop(gate);

    let recorded = h
        .relay
        .wait_for("both frames on the floor", |r| r.frames().len() == 2)
        .await;
    let markers: Vec<String> = recorded
        .frames()
        .iter()
        .map(|frame| marker_of(&open_frame(frame, &key)))
        .collect();
    assert_eq!(
        markers,
        vec!["s-inflight".to_owned(), "s-behind".to_owned()]
    );
    assert_eq!(
        channel.entered.load(Ordering::SeqCst),
        1,
        "the frame behind was never handed to the closed channel"
    );
}

/// A second channel for the same user replaces the first, and the first is closed.
///
/// 4b §4: a fresh offer means a fresh peer, and the old path is not repaired but replaced (a
/// node-datachannel rule that holds for `webrtc-rs` too — a peer that has reached `Failed`/`Closed`
/// will not gather again). Leaving the old one attached would send this user's replies into a path
/// their client has already torn down.
#[tokio::test]
async fn a_second_channel_for_one_user_replaces_and_closes_the_first() {
    let h = harness("m-replace", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let first = StubChannel::new(true, 65_535);
    let second = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&first) as Arc<dyn PeerChannel>);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&second) as Arc<dyn PeerChannel>);

    ask(&h, "m-replace", &key, "u-a", "s-second-path");
    wait_until("the reply on the replacement channel", || {
        !second.sent().is_empty()
    })
    .await;
    assert!(
        first.sent().is_empty(),
        "the replaced channel carries nothing more"
    );
    wait_until("the replaced channel to be closed", || {
        first.closed.load(Ordering::SeqCst)
    })
    .await;
}

/// Replacing a user's channel does not give them a second queue.
///
/// Found by review, and it is the ordering claim's last hole: with a queue *per channel* instead of
/// per user, the replaced channel's pump goes on draining its backlog while the replacement's pump
/// is already carrying fresh frames — so a reply queued before the swap can arrive after one queued
/// after it. The assertion is made while the first frame is still stalled: nothing may have left by
/// the new channel yet.
#[tokio::test]
async fn a_channel_swap_keeps_a_users_frames_in_one_queue() {
    let h = harness("m-swap", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let first = StubChannel::new(true, 65_535);
    let second = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-a", Arc::clone(&first) as Arc<dyn PeerChannel>);

    let gate = first.gate.lock().await;
    ask(&h, "m-swap", &key, "u-a", "s-before-swap");
    wait_until("the pump to reach the first channel", || {
        first.entered.load(Ordering::SeqCst) == 1
    })
    .await;
    ask(&h, "m-swap", &key, "u-a", "s-after-swap");
    wait_until("the second reply to be queued", || {
        h.host.commands().len() == 2
    })
    .await;

    // The re-offer lands while the first frame is still in flight.
    h.forwarder
        .attach_channel("u-a", Arc::clone(&second) as Arc<dyn PeerChannel>);
    // ...and a reply produced *after* the swap is the one that would overtake: with a queue per
    // channel it goes onto the replacement's empty queue and leaves at once, ahead of both frames
    // still stuck on the old one.
    ask(&h, "m-swap", &key, "u-a", "s-after-attach");
    wait_until("the third reply to be queued", || {
        h.host.commands().len() == 3
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        second.sent().is_empty(),
        "a reply queued after the swap must wait behind the two before it, not ride a second pump"
    );

    drop(gate);
    wait_until("all three frames to leave", || {
        first.sent().len() + second.sent().len() + h.relay.recorded().frames().len() == 3
    })
    .await;
    // The frames that waited through the swap leave by the channel the user has *now*, in order.
    assert_eq!(
        second
            .sent()
            .iter()
            .map(|wire| marker_of(&open_frame(
                &serde_json::from_str::<RelayFrame>(wire).expect("a relay.frame"),
                &key
            )))
            .collect::<Vec<_>>(),
        vec!["s-after-swap".to_owned(), "s-after-attach".to_owned()]
    );
}

/// An offer that finishes late does not overwrite the exchange that replaced it.
///
/// Found by review. `on_signal` awaits an ICE-server fetch between accepting an offer and attaching
/// the channel it produces; a second offer from the same user can complete entirely inside that
/// await. Whoever attaches *last* wins the user's channel — so the first offer, resuming with a
/// stale `WebRtcDataPath`, would take over from the exchange the client is actually using, and
/// every reply would be handed to a peer that is answering nothing. The test gates the first fetch
/// so that interleaving is stated rather than raced for.
///
/// **What this does not fence, stated rather than implied.** The supersede check and the attach are
/// performed under one `signal_buses` lock, and *that* is a guard against a different interleaving:
/// the superseded task passing the check and being descheduled before its attach while the winner
/// completes. It is unreachable here — `#[tokio::test]` is a current-thread runtime and there is no
/// await between the check and the attach, so no other task can run in that gap — and reachable in
/// production, which is multi-threaded. Mutation-checked both ways: moving the attach out of the
/// lock leaves this test **green** (the window it closes is not expressible on one thread), while
/// deleting the check entirely turns it red with `left: 2, right: 1` peers. So the atomicity is
/// argued, and only the supersede rule itself is tested.
#[tokio::test]
async fn an_offer_superseded_during_its_ice_fetch_does_not_take_over() {
    let factory = Arc::new(FakeFactory::default());
    let peers = Arc::clone(&factory);
    let h = harness("m-race", vec![], |options| {
        options.peer_factory = Some(factory as Arc<dyn PeerFactory>);
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    h.rest.gate_first_ice.store(true, Ordering::SeqCst);

    let offer = |peer_id: &str| SignalMessage {
        r#type: SignalMessage::TYPE.to_owned(),
        machine_id: "m-race".to_owned(),
        peer_id: peer_id.to_owned(),
        relay_only: None,
        sender_user_id: Some("u-a".to_owned()),
        target_user_id: None,
        body: SignalBody::SignalOffer(SignalOffer {
            kind: SignalOffer::KIND.to_owned(),
            sdp: "v=0 offer".to_owned(),
        }),
    };

    // The first offer stalls in the ICE fetch...
    h.relay.push(
        "signal",
        serde_json::to_value(offer("p-1")).expect("serializes"),
    );
    wait_until("the first exchange to reach the ICE fetch", || {
        h.rest.ice_calls.load(Ordering::SeqCst) == 1
    })
    .await;
    // ...and the second runs to completion behind its back.
    h.relay.push(
        "signal",
        serde_json::to_value(offer("p-2")).expect("serializes"),
    );
    wait_until("the second exchange to build its peer", || {
        peers.made.lock().expect("made mutex").len() == 1
    })
    .await;
    let second = peers.made.lock().expect("made mutex")[0].clone();
    second
        .events
        .send(PeerEvent::ChannelOpen)
        .expect("the path is listening");

    // Now let the superseded exchange finish.
    h.rest.ice_gate.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(
        peers.made.lock().expect("made mutex").len(),
        1,
        "the superseded exchange must not build a peer at all"
    );

    // The user's channel is still the surviving exchange's.
    ask(&h, "m-race", &key, "u-a", "s-survivor");
    wait_until("the reply on the surviving channel", || {
        !second.sent.lock().expect("sent mutex").is_empty()
    })
    .await;
    assert!(
        h.relay.recorded().frames().is_empty(),
        "the reply did not fall back to the relay"
    );
}

// ---------------------------------------------------------------------------------------------
// The constraint the whole design is shaped by
// ---------------------------------------------------------------------------------------------

/// `on_daemon_event` runs to completion on a thread with **no tokio runtime**.
///
/// The constraint is not style. `cadre-daemon` calls this from inside its own event dispatch, and
/// `tests/manager.rs` records what an `.await` there costs: with delivery moved inside the state
/// lock, that test hangs and has to be killed at 120 s. A deadlock is not a visible bug, so the
/// property is fenced from both sides — there, by driving a real `SessionManager`; here, by running
/// the path where a `tokio::spawn` or a reactor-parked `.await` **panics** rather than merely being
/// slow. (`send_event` not being `async` makes a bare `.await` a compile error; this is what catches
/// the two ways around that.)
///
/// A channel is attached first so that the version of this path with a channel in it is the one
/// under test, and a session-scoped event is used so the key store, the grant publish and the
/// registry upsert all run too.
#[tokio::test]
async fn on_daemon_event_neither_awaits_nor_spawns() {
    let h = harness("m-sync", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    h.forwarder.attach_channel(
        "u-a",
        StubChannel::new(true, 65_535) as Arc<dyn PeerChannel>,
    );

    let forwarder = h.forwarder.clone();
    // A lifecycle change, because it is the heaviest synchronous path there is: it mints a session
    // key, publishes a grant to every grantee, seals the registry meta, uplinks an upsert, and
    // *then* seals and sends the event itself.
    let event = DaemonEvent::SessionLifecycle(SessionLifecycle {
        change: SessionLifecycleChange::Created,
        request_id: None,
        session_id: "s-1".to_owned(),
        summary: summary("s-1"),
        r#type: SessionLifecycle::TYPE.to_owned(),
    });
    // A plain OS thread: no reactor, no task budget, no `Handle::current()`.
    let finished = std::thread::spawn(move || {
        forwarder.on_daemon_event(&event);
    })
    .join();
    assert!(
        finished.is_ok(),
        "on_daemon_event must not need a runtime: it runs inside the daemon's own broadcast"
    );

    // ...and it really did the work, rather than bailing out early on some unrelated guard.
    h.relay
        .wait_for("the upsert and the sealed event", |r| {
            !r.uplinks("uplink.session.upsert").is_empty() && !r.frames().is_empty()
        })
        .await;
}

// ---------------------------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------------------------

/// A command arriving on the channel is attributed to the user the channel was bound to.
///
/// The relay stamps `senderUserId` on the floor and cannot on a P2P channel — nothing of the relay
/// is in the path. The binding made at signaling time is therefore the only identity available, and
/// the frame's own field must be ignored: honouring it would make impersonation a one-line client
/// change, over a path the relay never sees.
#[tokio::test]
async fn a_frame_arriving_on_a_channel_is_attributed_to_the_channel_bound_user() {
    let h = harness("m-inbound", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let sealed = cadre_crypto::secretbox_seal(&session_list().to_string(), &key).expect("seal");
    let wire = serde_json::json!({
        "type": "relay.frame",
        "scope": "machine",
        "machineId": "m-inbound",
        "senderUserId": "u-evil",
        "nonce": sealed.nonce,
        "ciphertext": sealed.ciphertext,
    })
    .to_string();

    h.forwarder.dispatch_channel_frame("u-bound", &wire).await;

    assert_eq!(
        h.host.connection_ids(),
        vec!["relay:m-inbound:u-bound".to_owned()]
    );
    assert_eq!(
        h.host.identities()[0].clone().expect("an identity").user_id,
        "u-bound",
        "the channel binding wins over anything inside the frame"
    );
}

/// A frame for another machine on this channel is dropped rather than dispatched.
#[tokio::test]
async fn a_channel_frame_for_another_machine_is_dropped() {
    let h = harness("m-inbound2", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let sealed = cadre_crypto::secretbox_seal(&session_list().to_string(), &key).expect("seal");
    let wire = serde_json::json!({
        "type": "relay.frame",
        "scope": "machine",
        "machineId": "m-somebody-else",
        "nonce": sealed.nonce,
        "ciphertext": sealed.ciphertext,
    })
    .to_string();

    h.forwarder.dispatch_channel_frame("u-bound", &wire).await;
    assert!(h.host.commands().is_empty());
}

// ---------------------------------------------------------------------------------------------
// The signaling half, against the real `WebRtcDataPath`
// ---------------------------------------------------------------------------------------------

/// A fake peer: enough to drive the real state machine without a UDP socket.
struct FakePeer {
    sent: Mutex<Vec<String>>,
    events: tokio::sync::mpsc::UnboundedSender<PeerEvent>,
    accepted: Mutex<Vec<(String, DescriptionKind)>>,
    candidates: Mutex<Vec<String>>,
    /// Raised to make `send` answer `NotOpen` — a data channel that has gone while the path still
    /// believes it is open, which is what a raced close looks like from underneath.
    gone: AtomicBool,
}

impl std::fmt::Debug for FakePeer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakePeer").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl RtcDataPeer for FakePeer {
    async fn start(&self) -> Result<(), PeerError> {
        Ok(())
    }
    async fn accept_remote_description(
        &self,
        sdp: &str,
        kind: DescriptionKind,
    ) -> Result<(), PeerError> {
        self.accepted
            .lock()
            .expect("accepted mutex")
            .push((sdp.to_owned(), kind));
        // The real answerer emits its answer here; `webrtc-rs` needs an explicit `create_answer`
        // and libdatachannel does it on its own, so the fake stands in for both.
        let _ = self.events.send(PeerEvent::LocalDescription {
            sdp: "v=0 answer".to_owned(),
            kind: DescriptionKind::Answer,
        });
        Ok(())
    }
    async fn add_remote_candidate(
        &self,
        candidate: &str,
        _sdp_mid: Option<&str>,
    ) -> Result<(), PeerError> {
        self.candidates
            .lock()
            .expect("candidates mutex")
            .push(candidate.to_owned());
        Ok(())
    }
    async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        None
    }
    async fn send(&self, data: &str) -> Result<(), PeerError> {
        // Exactly what `WebRtcRsPeer::send` does when the channel has been taken out from under it:
        // `self.channel.lock().await.clone().ok_or(PeerError::NotOpen)?`.
        if self.gone.load(Ordering::SeqCst) {
            return Err(PeerError::NotOpen);
        }
        self.sent.lock().expect("sent mutex").push(data.to_owned());
        Ok(())
    }
    async fn close(&self) {}
}

#[derive(Default)]
struct FakeFactory {
    made: Mutex<Vec<Arc<FakePeer>>>,
}

impl std::fmt::Debug for FakeFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeFactory").finish_non_exhaustive()
    }
}

impl PeerFactory for FakeFactory {
    fn create(
        &self,
        _options: PeerOptions,
    ) -> (
        Arc<dyn RtcDataPeer>,
        tokio::sync::mpsc::UnboundedReceiver<PeerEvent>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let peer = Arc::new(FakePeer {
            sent: Mutex::new(Vec::new()),
            events: tx,
            accepted: Mutex::new(Vec::new()),
            candidates: Mutex::new(Vec::new()),
            gone: AtomicBool::new(false),
        });
        self.made
            .lock()
            .expect("made mutex")
            .push(Arc::clone(&peer));
        (peer, rx)
    }
}

/// The whole exchange: an offer over the relay is answered, and the channel it produces carries the
/// next reply.
///
/// This is `forwarder.ts`'s `onSignal` end to end — the piece that turns a signal (a relay message)
/// into a path (which is not). It uses the real `WebRtcDataPath` over a fake peer, so the offer
/// filtering, the answer, the openness mirror and the outbound preference are all the production
/// code; only the SCTP association is stubbed.
#[tokio::test]
async fn an_offer_is_answered_and_the_resulting_channel_carries_the_next_reply() {
    let factory = Arc::new(FakeFactory::default());
    let peers = Arc::clone(&factory);
    let h = harness("m-signal", vec![], |options| {
        options.peer_factory = Some(factory as Arc<dyn PeerFactory>);
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let offer = SignalMessage {
        r#type: SignalMessage::TYPE.to_owned(),
        machine_id: "m-signal".to_owned(),
        peer_id: "p-1".to_owned(),
        relay_only: None,
        sender_user_id: Some("u-a".to_owned()),
        target_user_id: None,
        body: SignalBody::SignalOffer(SignalOffer {
            kind: SignalOffer::KIND.to_owned(),
            sdp: "v=0 offer".to_owned(),
        }),
    };
    h.relay.push(
        "signal",
        serde_json::to_value(&offer).expect("a signal serializes"),
    );

    // The answer goes back over the relay, addressed to the offerer the relay stamped.
    let recorded = h
        .relay
        .wait_for("the answer signal", |r| {
            r.envelopes.iter().any(|envelope| envelope.name == "signal")
        })
        .await;
    let answer = recorded
        .envelopes
        .iter()
        .find(|envelope| envelope.name == "signal")
        .and_then(|envelope| envelope.data.clone())
        .expect("a signal payload");
    assert_eq!(answer["body"]["kind"], "answer");
    assert_eq!(answer["peerId"], "p-1");
    assert_eq!(
        answer["targetUserId"], "u-a",
        "an answerer addresses the relay-verified offerer, not the machine room"
    );

    // The host was **not** asked to handle this signal: with a factory configured, two answerers
    // for one peerId would answer one offer twice.
    assert!(h.host.log.lock().expect("log").signals.is_empty());

    let peer = peers.made.lock().expect("made mutex")[0].clone();
    assert_eq!(
        peer.accepted.lock().expect("accepted")[0].1,
        DescriptionKind::Offer
    );

    // A candidate for the same exchange reaches the path it belongs to. This is the `signalBuses`
    // half of `onSignal` — everything that is not an offer is routed to the bus of the exchange in
    // progress — and it is the branch a review found could be skipped entirely if the bus were
    // installed after an `.await` rather than before one.
    let ice = SignalMessage {
        r#type: SignalMessage::TYPE.to_owned(),
        machine_id: "m-signal".to_owned(),
        peer_id: "p-1".to_owned(),
        relay_only: None,
        sender_user_id: Some("u-a".to_owned()),
        target_user_id: None,
        body: SignalBody::SignalIce(SignalIce {
            kind: SignalIce::KIND.to_owned(),
            candidate: "candidate:1 1 udp 2130706431 10.0.0.1 5000 typ host".to_owned(),
            sdp_mid: Some("0".to_owned()),
            sdp_m_line_index: None,
        }),
    };
    h.relay.push(
        "signal",
        serde_json::to_value(&ice).expect("a signal serializes"),
    );
    wait_until("the candidate to reach the peer", || {
        !peer.candidates.lock().expect("candidates").is_empty()
    })
    .await;

    // Before the channel opens, replies are on the floor.
    ask(&h, "m-signal", &key, "u-a", "s-before-open");
    h.relay
        .wait_for("the pre-open reply", |r| !r.frames().is_empty())
        .await;

    // ...and after it opens they ride the channel.
    peer.events
        .send(PeerEvent::ChannelOpen)
        .expect("the path is listening");
    ask(&h, "m-signal", &key, "u-a", "s-after-open");
    wait_until("the reply on the data channel", || {
        !peer.sent.lock().expect("sent mutex").is_empty()
    })
    .await;
    let wire = peer.sent.lock().expect("sent mutex")[0].clone();
    let frame: RelayFrame = serde_json::from_str(&wire).expect("a relay.frame");
    assert_eq!(marker_of(&open_frame(&frame, &key)), "s-after-open");
    assert_eq!(
        h.relay.recorded().frames().len(),
        1,
        "only the pre-open reply took the floor"
    );

    // A command arriving on the channel is dispatched, attributed to the bound user.
    let sealed = cadre_crypto::secretbox_seal(&session_list().to_string(), &key).expect("seal");
    let inbound = serde_json::json!({
        "type": "relay.frame",
        "scope": "machine",
        "machineId": "m-signal",
        "nonce": sealed.nonce,
        "ciphertext": sealed.ciphertext,
    })
    .to_string();
    peer.events
        .send(PeerEvent::Message(inbound))
        .expect("the path is listening");
    wait_until("the channel command to be dispatched", || {
        h.host.commands().len() == 3
    })
    .await;
    assert_eq!(
        h.host.connection_ids().last().map(String::as_str),
        Some("relay:m-signal:u-a"),
        "a channel command is attributed to the user the channel was bound to"
    );
}

/// **Issue #247.** A send that raced the channel closing reaches the socket.io floor.
///
/// This is the race `WebRtcChannel`'s own doc comment used to describe as unclosable from this
/// crate, and it is shaped the way it actually happens rather than the way it is easiest to stage:
/// the `ChannelClose` event has not been drained yet, so the path's own `is_open()` still says `true`
/// and both of `WebRtcChannel::send`'s openness checks pass — and the backend answers `NotOpen`,
/// because the data channel underneath is already gone.
///
/// Before the fix, `WebRtcDataPath::send` discarded that refusal, so the frame was parked on a
/// pre-open queue a single-use path never drains again *and* the uplink reported success. The frame
/// reached neither path, and the floor DESIGN.md keeps for exactly this (Phase 4: socket.io frame
/// forwarding is the reliability floor, WebRTC only a preference) was never asked.
///
/// The real path, the real `WebRtcChannel`, the real queue and the real fallback; only the SCTP
/// association is a double.
#[tokio::test]
async fn a_send_that_races_the_channel_closing_falls_back_to_the_relay_floor() {
    let factory = Arc::new(FakeFactory::default());
    let peers = Arc::clone(&factory);
    let h = harness("m-raced", vec![], |options| {
        options.peer_factory = Some(factory as Arc<dyn PeerFactory>);
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    h.relay.push(
        "signal",
        serde_json::to_value(SignalMessage {
            r#type: SignalMessage::TYPE.to_owned(),
            machine_id: "m-raced".to_owned(),
            peer_id: "p-1".to_owned(),
            relay_only: None,
            sender_user_id: Some("u-a".to_owned()),
            target_user_id: None,
            body: SignalBody::SignalOffer(SignalOffer {
                kind: SignalOffer::KIND.to_owned(),
                sdp: "v=0 offer".to_owned(),
            }),
        })
        .expect("a signal serializes"),
    );
    wait_until("the peer to be built", || {
        !peers.made.lock().expect("made mutex").is_empty()
    })
    .await;
    let peer = peers.made.lock().expect("made mutex")[0].clone();
    peer.events
        .send(PeerEvent::ChannelOpen)
        .expect("the path is listening");

    // A frame that really rides the channel first, so the assertion below cannot pass merely because
    // the openness mirror had not come up yet — a different bug with the same symptom.
    ask(&h, "m-raced", &key, "u-a", "s-live");
    wait_until("the live reply on the data channel", || {
        !peer.sent.lock().expect("sent mutex").is_empty()
    })
    .await;
    let floor_before = h.relay.recorded().frames().len();

    // The channel dies. Nothing fires `ChannelClose`, so the path still believes it is open — this is
    // the window itself, not a tidy already-closed case.
    peer.gone.store(true, Ordering::SeqCst);
    ask(&h, "m-raced", &key, "u-a", "s-raced");

    let recorded = h
        .relay
        .wait_for("the raced frame on the floor", |r| {
            r.frames().len() > floor_before
        })
        .await;
    let frame = recorded.frames().last().cloned().expect("a floored frame");
    assert_eq!(
        marker_of(&open_frame(&frame, &key)),
        "s-raced",
        "the frame the channel lost is the one the relay carried"
    );
    assert_eq!(
        peer.sent.lock().expect("sent mutex").len(),
        1,
        "and the backend never took it — only the pre-race frame is there"
    );
}

// ---------------------------------------------------------------------------------------------
// Issue #870: revocation reaches the data channel
// ---------------------------------------------------------------------------------------------

/// **Exploit case.** The relay's room re-check stops a revoked user's relay-routed frames, but an
/// open WebRTC channel does not pass through the relay at all. Before the fix `share.revoked` left
/// the channel up, so the revoked user kept a direct path to the daemon for its whole lifetime.
#[tokio::test]
async fn a_revocation_closes_the_revoked_users_channel() {
    let h = harness("m-revoke-channel", vec![], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let revoked = StubChannel::new(true, 65_535);
    let kept = StubChannel::new(true, 65_535);
    h.forwarder
        .attach_channel("u-revoked", Arc::clone(&revoked) as Arc<dyn PeerChannel>);
    h.forwarder
        .attach_channel("u-kept", Arc::clone(&kept) as Arc<dyn PeerChannel>);

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-revoke-channel", "userId": "u-revoked" }),
    );
    wait_until("the revoked user's channel to close", || {
        revoked.closed.load(Ordering::SeqCst)
    })
    .await;
    assert!(
        !kept.closed.load(Ordering::SeqCst),
        "a revocation closed somebody else's channel"
    );
}

/// **Exploit case.** An offer from a user this daemon has revoked builds no peer, so a signal that
/// was in flight when the revocation landed cannot open a fresh channel. A second user's offer
/// behind it is the barrier that proves the first was processed rather than merely slow.
#[tokio::test]
async fn an_offer_from_a_revoked_user_builds_no_peer() {
    let factory = Arc::new(FakeFactory::default());
    let peers = Arc::clone(&factory);
    let h = harness("m-revoke-offer", vec![], |options| {
        options.peer_factory = Some(factory as Arc<dyn PeerFactory>);
    })
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let offer = |user: &str, peer_id: &str| SignalMessage {
        r#type: SignalMessage::TYPE.to_owned(),
        machine_id: "m-revoke-offer".to_owned(),
        peer_id: peer_id.to_owned(),
        relay_only: None,
        sender_user_id: Some(user.to_owned()),
        target_user_id: None,
        body: SignalBody::SignalOffer(SignalOffer {
            kind: SignalOffer::KIND.to_owned(),
            sdp: "v=0 offer".to_owned(),
        }),
    };

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-revoke-offer", "userId": "u-revoked" }),
    );
    h.relay.push(
        "signal",
        serde_json::to_value(offer("u-revoked", "p-revoked")).expect("serializes"),
    );
    h.relay.push(
        "signal",
        serde_json::to_value(offer("u-other", "p-other")).expect("serializes"),
    );
    wait_until("the other user's peer", || {
        !peers.made.lock().expect("made mutex").is_empty()
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(
        peers.made.lock().expect("made mutex").len(),
        1,
        "the revoked user's offer built a peer"
    );

    // A re-grant lifts the refusal: the same user may offer again.
    let pair = cadre_crypto::generate_signing_key_pair();
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-revoke-offer", "userId": "u-revoked", "role": "collaborator",
            "publicKey": pair.public_key, "displayName": "Back",
        }),
    );
    h.relay.push(
        "signal",
        serde_json::to_value(offer("u-revoked", "p-again")).expect("serializes"),
    );
    wait_until("the re-granted user's peer", || {
        peers.made.lock().expect("made mutex").len() == 2
    })
    .await;
}
