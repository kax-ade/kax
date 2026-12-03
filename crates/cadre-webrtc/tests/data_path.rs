//! The signaling state machine, driven against a fake peer.
//!
//! Port of `packages/transport/src/webrtc/data-path.test.ts`, case for case. A fake peer rather
//! than a real one is the point: everything here is ordering and filtering, and a real
//! `RTCPeerConnection` would add a UDP socket, an SDP parser and non-determinism to tests about
//! none of those. The real peer is exercised separately in `loopback.rs`.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{SignalAnswer, SignalBody, SignalIce, SignalMessage, SignalOffer};
use cadre_webrtc::data_path::{ActiveDataPath, WebRtcDataPath, WebRtcDataPathOptions};
use cadre_webrtc::types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, PeerRole,
    RtcDataPeer, SignalingChannel,
};
use tokio::sync::mpsc;

/* ------------------------------------------------------------------ *
 * Doubles
 * ------------------------------------------------------------------ */

#[derive(Default)]
struct FakePeerState {
    sent: Vec<String>,
    /// What `send` answers instead of accepting. `Some` models a real backend refusal — an oversize
    /// message, or a data channel that has gone while the path still believes it is open.
    refuse: Option<PeerError>,
    closed: bool,
    started: bool,
    accepted: Vec<(String, DescriptionKind)>,
    candidates: Vec<(String, Option<String>)>,
    pair: Option<CandidatePair>,
}

struct FakePeer {
    options: PeerOptions,
    state: Mutex<FakePeerState>,
    events: mpsc::UnboundedSender<PeerEvent>,
}

impl std::fmt::Debug for FakePeer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakePeer").finish_non_exhaustive()
    }
}

impl FakePeer {
    fn fire(&self, event: PeerEvent) {
        self.events.send(event).expect("the data path is listening");
    }
    fn sent(&self) -> Vec<String> {
        self.state.lock().unwrap().sent.clone()
    }
    /// Make every later `send` refuse. Nothing is recorded in `sent`, so a test can prove the frame
    /// went nowhere as well as that the refusal was reported.
    fn refuse_with(&self, err: PeerError) {
        self.state.lock().unwrap().refuse = Some(err);
    }
}

#[async_trait::async_trait]
impl RtcDataPeer for FakePeer {
    async fn start(&self) -> Result<(), PeerError> {
        self.state.lock().unwrap().started = true;
        Ok(())
    }
    async fn accept_remote_description(
        &self,
        sdp: &str,
        kind: DescriptionKind,
    ) -> Result<(), PeerError> {
        self.state
            .lock()
            .unwrap()
            .accepted
            .push((sdp.to_owned(), kind));
        Ok(())
    }
    async fn add_remote_candidate(
        &self,
        candidate: &str,
        sdp_mid: Option<&str>,
    ) -> Result<(), PeerError> {
        self.state
            .lock()
            .unwrap()
            .candidates
            .push((candidate.to_owned(), sdp_mid.map(str::to_owned)));
        Ok(())
    }
    async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        self.state.lock().unwrap().pair.clone()
    }
    async fn send(&self, data: &str) -> Result<(), PeerError> {
        let mut state = self.state.lock().unwrap();
        if let Some(refusal) = &state.refuse {
            return Err(match refusal {
                PeerError::NotOpen => PeerError::NotOpen,
                PeerError::Backend(text) => PeerError::Backend(text.clone()),
            });
        }
        state.sent.push(data.to_owned());
        Ok(())
    }
    async fn close(&self) {
        self.state.lock().unwrap().closed = true;
    }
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

impl FakeFactory {
    fn peers(&self) -> Vec<Arc<FakePeer>> {
        self.made.lock().unwrap().clone()
    }
}

impl PeerFactory for FakeFactory {
    fn create(
        &self,
        options: PeerOptions,
    ) -> (Arc<dyn RtcDataPeer>, mpsc::UnboundedReceiver<PeerEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let peer = Arc::new(FakePeer {
            options,
            state: Mutex::new(FakePeerState::default()),
            events: tx,
        });
        self.made.lock().unwrap().push(Arc::clone(&peer));
        (peer, rx)
    }
}

#[derive(Default)]
struct FakeSignaling {
    sent: Mutex<Vec<SignalMessage>>,
    inbound: Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>,
}

impl std::fmt::Debug for FakeSignaling {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeSignaling").finish_non_exhaustive()
    }
}

impl FakeSignaling {
    fn push(&self, msg: SignalMessage) {
        for tx in self.inbound.lock().unwrap().iter() {
            let _ = tx.send(msg.clone());
        }
    }
    fn sent(&self) -> Vec<SignalMessage> {
        self.sent.lock().unwrap().clone()
    }
}

impl SignalingChannel for FakeSignaling {
    fn send_signal(&self, msg: SignalMessage) {
        self.sent.lock().unwrap().push(msg);
    }
    fn subscribe(&self) -> mpsc::UnboundedReceiver<SignalMessage> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.inbound.lock().unwrap().push(tx);
        rx
    }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/// Let the driver task run. The TypeScript's `settle()` is `setTimeout(0)` for the same reason:
/// signals are handled on a different turn from the one that pushed them.
async fn settle() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
}

fn signal(machine: &str, peer: &str, body: SignalBody) -> SignalMessage {
    SignalMessage {
        r#type: SignalMessage::TYPE.to_owned(),
        machine_id: machine.to_owned(),
        peer_id: peer.to_owned(),
        target_user_id: None,
        sender_user_id: None,
        relay_only: None,
        body,
    }
}

fn offer(sdp: &str) -> SignalBody {
    SignalBody::SignalOffer(SignalOffer {
        kind: SignalOffer::KIND.to_owned(),
        sdp: sdp.to_owned(),
    })
}
fn answer(sdp: &str) -> SignalBody {
    SignalBody::SignalAnswer(SignalAnswer {
        kind: SignalAnswer::KIND.to_owned(),
        sdp: sdp.to_owned(),
    })
}
fn ice(candidate: &str, mid: Option<&str>) -> SignalBody {
    SignalBody::SignalIce(SignalIce {
        kind: SignalIce::KIND.to_owned(),
        candidate: candidate.to_owned(),
        sdp_mid: mid.map(str::to_owned),
        sdp_m_line_index: None,
    })
}

struct Harness {
    path: Arc<WebRtcDataPath>,
    factory: Arc<FakeFactory>,
    signaling: Arc<FakeSignaling>,
}

fn harness(role: PeerRole, user_id: Option<&str>, relay_only: bool) -> Harness {
    let factory = Arc::new(FakeFactory::default());
    let signaling = Arc::new(FakeSignaling::default());
    let path = WebRtcDataPath::new(WebRtcDataPathOptions {
        role,
        machine_id: "m-1".to_owned(),
        peer_id: "p-1".to_owned(),
        ice_servers: vec![],
        relay_only,
        peer_factory: Arc::clone(&factory) as Arc<dyn PeerFactory>,
        signaling: Arc::clone(&signaling) as Arc<dyn SignalingChannel>,
        user_id: user_id.map(str::to_owned),
    });
    Harness {
        path,
        factory,
        signaling,
    }
}

/* ------------------------------------------------------------------ *
 * Cases
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn offerer_signals_its_description_and_candidates_and_applies_the_answer() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;

    let peers = h.factory.peers();
    assert_eq!(peers.len(), 1, "the offerer creates its peer eagerly");
    assert!(peers[0].state.lock().unwrap().started);

    peers[0].fire(PeerEvent::LocalDescription {
        sdp: "v=0-offer".to_owned(),
        kind: DescriptionKind::Offer,
    });
    peers[0].fire(PeerEvent::LocalCandidate {
        candidate: "candidate:1".to_owned(),
        sdp_mid: Some("0".to_owned()),
    });
    settle().await;

    let sent = h.signaling.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].machine_id, "m-1");
    assert_eq!(sent[0].peer_id, "p-1");
    assert!(matches!(&sent[0].body, SignalBody::SignalOffer(o) if o.sdp == "v=0-offer"));
    assert!(matches!(&sent[1].body, SignalBody::SignalIce(i) if i.candidate == "candidate:1"));
    // Only the answerer stamps a target; the offerer addresses by machine.
    assert!(sent.iter().all(|m| m.target_user_id.is_none()));

    // ICE before the answer is queued, not applied.
    h.signaling
        .push(signal("m-1", "p-1", ice("candidate:early", Some("0"))));
    settle().await;
    assert!(peers[0].state.lock().unwrap().candidates.is_empty());

    h.signaling.push(signal("m-1", "p-1", answer("v=0-answer")));
    settle().await;
    assert_eq!(
        peers[0].state.lock().unwrap().accepted,
        vec![("v=0-answer".to_owned(), DescriptionKind::Answer)]
    );
    assert_eq!(
        peers[0].state.lock().unwrap().candidates,
        vec![("candidate:early".to_owned(), Some("0".to_owned()))],
        "the queued candidate is flushed once the remote description lands"
    );

    h.signaling
        .push(signal("m-1", "p-1", ice("candidate:late", Some("0"))));
    settle().await;
    assert_eq!(peers[0].state.lock().unwrap().candidates.len(), 2);
}

#[tokio::test]
async fn pending_ice_candidates_are_bounded_before_remote_description() {
    let h = harness(PeerRole::Answerer, Some("u-1"), false);
    h.path.start().await.expect("starts");
    for index in 0..300 {
        h.signaling.push(signal(
            "m-1",
            "p-1",
            ice(&format!("candidate:{index}"), Some("0")),
        ));
    }
    settle().await;
    h.signaling.push(signal("m-1", "p-1", offer("v=0-offer")));
    settle().await;
    assert_eq!(
        h.factory.peers()[0].state.lock().unwrap().candidates.len(),
        256
    );
}

#[tokio::test]
async fn signals_for_another_peer_or_machine_are_ignored() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;

    h.signaling.push(signal("m-1", "p-other", answer("x")));
    h.signaling.push(signal("m-other", "p-1", answer("x")));
    settle().await;

    assert!(h.factory.peers()[0]
        .state
        .lock()
        .unwrap()
        .accepted
        .is_empty());
}

#[tokio::test]
async fn sends_queue_until_open_then_flush_in_order() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();

    assert!(!h.path.is_open().await);
    h.path
        .send("a")
        .await
        .expect("queued for a path that has not opened yet");
    h.path
        .send("b")
        .await
        .expect("queued for a path that has not opened yet");
    assert!(
        peer.sent().is_empty(),
        "nothing goes out before the channel opens"
    );

    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    assert!(h.path.is_open().await);
    assert_eq!(peer.sent(), vec!["a".to_owned(), "b".to_owned()]);

    h.path.send("c").await.expect("handed to the open channel");
    settle().await;
    assert_eq!(
        peer.sent(),
        vec!["a".to_owned(), "b".to_owned(), "c".to_owned()]
    );

    peer.fire(PeerEvent::ChannelClose);
    settle().await;
    assert!(!h.path.is_open().await);
}

/// **Issue #247.** A send that lost the race with the channel closing must be *reported*, not parked.
///
/// `ChannelOpen` fires at most once per path and a path is single-use, so the pre-open queue has
/// already had its one drain by the time this runs: anything pushed onto it here leaves on no path
/// ever. The owner (`cadre_forwarder::channel`) answers `SendError::Closed` by putting the frame on
/// the socket.io floor, which is the reason DESIGN.md keeps that floor — and it can only do that if
/// the refusal reaches it.
#[tokio::test]
async fn a_send_after_the_channel_closed_is_refused_rather_than_parked() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    peer.fire(PeerEvent::ChannelClose);
    settle().await;

    let err = h
        .path
        .send("lost")
        .await
        .expect_err("a closed path takes nothing");

    assert!(
        matches!(err, cadre_webrtc::data_path::SendError::Closed),
        "{err:?}"
    );
    assert!(
        peer.sent().is_empty(),
        "and it did not reach the backend either"
    );
    // Not on the queue: a frame the caller has been told about must not also be sitting somewhere
    // pretending it might still go out.
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    assert!(
        peer.sent().is_empty(),
        "a reopened channel does not resurrect it"
    );
}

/// The same, for a channel that died **before** it ever opened — a handshake that failed.
///
/// Found by review: `channel_closed` was originally set only after the `open` check, so this case
/// kept queueing frames as though the channel were still on its way. A path is single-use, so it is
/// not: nothing queued here would ever leave.
#[tokio::test]
async fn a_send_after_a_channel_that_closed_before_opening_is_refused() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();
    // No `ChannelOpen` at all.
    peer.fire(PeerEvent::ChannelClose);
    settle().await;

    let err = h
        .path
        .send("lost")
        .await
        .expect_err("a dead path takes nothing");

    assert!(
        matches!(err, cadre_webrtc::data_path::SendError::Closed),
        "{err:?}"
    );
    // And specifically *not* `QueueFull` after 256 more: the answer must be "closed" on the first
    // frame, not after a queue the caller was told nothing about has filled up.
    for _ in 0..300 {
        assert!(matches!(
            h.path.send("lost").await,
            Err(cadre_webrtc::data_path::SendError::Closed)
        ));
    }
}

/// `close()` and a `ChannelClose` are different states in this struct (see `State::channel_closed`),
/// so both are checked — an explicit teardown refuses a send too.
#[tokio::test]
async fn a_send_after_close_is_refused() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    h.path.close().await;

    let err = h
        .path
        .send("lost")
        .await
        .expect_err("a closed path takes nothing");
    assert!(
        matches!(err, cadre_webrtc::data_path::SendError::Closed),
        "{err:?}"
    );
}

/// A backend refusal is the *other* thing the old signature swallowed, and it is not the same answer:
/// a close is retryable on another path, while an oversize refusal would be refused again. The peer's
/// own text is carried because it is the only thing separating the two in a log.
#[tokio::test]
async fn a_backend_refusal_reaches_the_caller_with_its_reason() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    peer.refuse_with(PeerError::Backend(
        "outbound packet larger than maximum".to_owned(),
    ));

    let err = h
        .path
        .send("too big")
        .await
        .expect_err("the backend said no");

    assert!(
        err.to_string()
            .contains("outbound packet larger than maximum"),
        "the reason survives: {err}"
    );
    assert!(
        matches!(
            err,
            cadre_webrtc::data_path::SendError::Peer(PeerError::Backend(_))
        ),
        "and it is not relabelled as a close: {err:?}"
    );
}

#[tokio::test]
async fn inbound_messages_reach_frame_subscribers() {
    let h = harness(PeerRole::Offerer, None, false);
    let mut frames = h.path.subscribe_frames();
    h.path.start().await.expect("starts");
    settle().await;

    h.factory.peers()[0].fire(PeerEvent::Message("hello".to_owned()));
    let got = tokio::time::timeout(std::time::Duration::from_secs(2), frames.recv())
        .await
        .expect("a frame arrives")
        .expect("the channel is live");
    assert_eq!(got, "hello");
}

#[tokio::test]
async fn the_active_path_is_classified_from_the_selected_pair() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();

    assert_eq!(
        h.path.active_path().await,
        ActiveDataPath::RelaySocket,
        "not open yet"
    );
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    assert_eq!(
        h.path.active_path().await,
        ActiveDataPath::Direct,
        "open but the backend reports no pair: assume direct"
    );

    let set = |local: &str, remote: &str| {
        peer.state.lock().unwrap().pair = Some(CandidatePair {
            local: local.to_owned(),
            remote: remote.to_owned(),
        });
    };
    set(
        "candidate:1 1 UDP 999 10.0.0.2 50000 typ host",
        "candidate:2 1 UDP 999 93.184.216.34 3478 typ relay raddr ...",
    );
    assert_eq!(h.path.active_path().await, ActiveDataPath::RelayTurn);
    set(
        "candidate:1 1 UDP 999 10.0.0.2 50000 typ host",
        "candidate:2 1 UDP 999 10.0.0.3 50001 typ host",
    );
    assert_eq!(h.path.active_path().await, ActiveDataPath::Direct);
    // srflx is still peer to peer: a NAT rewrote the address, nothing relayed the bytes.
    set(
        "candidate:1 1 UDP 999 1.2.3.4 60000 typ srflx raddr 10.0.0.2",
        "candidate:2 1 UDP 999 5.6.7.8 60001 typ srflx",
    );
    assert_eq!(h.path.active_path().await, ActiveDataPath::Direct);
    // The word "relay" appearing anywhere else in the line is not a relayed pair. A foundation is
    // an opaque string and a TURN server's own hostname routinely contains it, so a substring match
    // on "relay" rather than on " typ relay" classifies a direct host pair as TURN — and 4c
    // telemetry would then report the P2P path as relayed for exactly the deployments that named
    // their TURN box sensibly.
    set(
        "candidate:relay1 1 UDP 999 10.0.0.2 50000 typ host",
        "candidate:2 1 UDP 999 10.0.0.3 50001 typ host raddr relay.example.com",
    );
    assert_eq!(h.path.active_path().await, ActiveDataPath::Direct);

    peer.fire(PeerEvent::ChannelClose);
    settle().await;
    assert_eq!(h.path.active_path().await, ActiveDataPath::RelaySocket);
}

#[tokio::test]
async fn answerer_creates_its_peer_on_the_offer_and_stamps_the_target() {
    let h = harness(PeerRole::Answerer, Some("u-1"), true);
    h.path.start().await.expect("starts");
    settle().await;
    assert!(
        h.factory.peers().is_empty(),
        "lazy: no peer until the offer arrives"
    );

    h.signaling.push(signal("m-1", "p-1", offer("v=0-offer")));
    settle().await;

    let peers = h.factory.peers();
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0].options.role, PeerRole::Answerer);
    assert!(peers[0].options.relay_only);
    assert_eq!(
        peers[0].state.lock().unwrap().accepted,
        vec![("v=0-offer".to_owned(), DescriptionKind::Offer)]
    );
    assert_eq!(h.path.user_id(), Some("u-1"));

    peers[0].fire(PeerEvent::LocalDescription {
        sdp: "v=0-answer".to_owned(),
        kind: DescriptionKind::Answer,
    });
    settle().await;
    let sent = h.signaling.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].target_user_id.as_deref(), Some("u-1"));
    assert_eq!(sent[0].relay_only, Some(true));
    assert!(matches!(&sent[0].body, SignalBody::SignalAnswer(a) if a.sdp == "v=0-answer"));
}

/// Single-use, which is the node-datachannel rule the TypeScript records and which holds for
/// `webrtc-rs` too: a connection that has reached Failed/Closed will not gather again.
#[tokio::test]
async fn a_second_offer_does_not_replace_a_live_peer() {
    let h = harness(PeerRole::Answerer, Some("u-1"), false);
    h.path.start().await.expect("starts");
    settle().await;

    h.signaling.push(signal("m-1", "p-1", offer("v=0-first")));
    settle().await;
    h.signaling.push(signal("m-1", "p-1", offer("v=0-second")));
    settle().await;

    let peers = h.factory.peers();
    assert_eq!(
        peers.len(),
        1,
        "a re-offer means a new path, not a repair of this one"
    );
    assert_eq!(peers[0].state.lock().unwrap().accepted.len(), 1);
}

/// The offerer must not apply an offer, and the answerer must not apply an answer. Without this
/// the two ends could both try to be the offerer over a relay that reflects a signal back.
#[tokio::test]
async fn a_description_meant_for_the_other_role_is_ignored() {
    let offerer = harness(PeerRole::Offerer, None, false);
    offerer.path.start().await.expect("starts");
    settle().await;
    offerer
        .signaling
        .push(signal("m-1", "p-1", offer("v=0-offer")));
    settle().await;
    assert!(offerer.factory.peers()[0]
        .state
        .lock()
        .unwrap()
        .accepted
        .is_empty());

    let answerer = harness(PeerRole::Answerer, Some("u-1"), false);
    answerer.path.start().await.expect("starts");
    settle().await;
    answerer
        .signaling
        .push(signal("m-1", "p-1", answer("v=0-answer")));
    settle().await;
    assert!(
        answerer.factory.peers().is_empty(),
        "an answer creates nothing on an answerer"
    );
}

/// A second answer after `remoteDescribed` is ignored, so a duplicated relay signal cannot reset
/// the connection.
#[tokio::test]
async fn a_second_answer_is_ignored() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    h.signaling.push(signal("m-1", "p-1", answer("v=0-a")));
    settle().await;
    h.signaling.push(signal("m-1", "p-1", answer("v=0-b")));
    settle().await;
    assert_eq!(h.factory.peers()[0].state.lock().unwrap().accepted.len(), 1);
}

/// An empty candidate is the end-of-candidates marker. Applying it would be an error at the
/// backend, and queueing it would leave a permanent no-op in the pending list.
#[tokio::test]
async fn end_of_candidates_is_dropped_rather_than_queued() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    h.signaling.push(signal("m-1", "p-1", ice("", Some("0"))));
    h.signaling.push(signal("m-1", "p-1", answer("v=0-a")));
    settle().await;
    assert!(
        h.factory.peers()[0]
            .state
            .lock()
            .unwrap()
            .candidates
            .is_empty(),
        "the empty candidate must not have been queued and then flushed"
    );
}

#[tokio::test]
async fn close_tears_down_the_peer_and_stops_applying_signals() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;

    h.path.close().await;
    assert!(peer.state.lock().unwrap().closed);
    assert!(!h.path.is_open().await);

    h.signaling.push(signal("m-1", "p-1", answer("x")));
    settle().await;
    assert!(peer.state.lock().unwrap().accepted.is_empty());
}

/// `close()` twice is not an error, and does not close the peer twice.
#[tokio::test]
async fn close_is_idempotent() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    h.path.close().await;
    h.path.close().await;
    assert!(h.factory.peers()[0].state.lock().unwrap().closed);
}

/// The pre-open queue is bounded. A path that never opens must not grow without limit while the
/// owner keeps writing to it — the owner is on the socket floor for all of those writes anyway.
#[tokio::test]
async fn the_pre_open_queue_is_bounded() {
    let h = harness(PeerRole::Offerer, None, false);
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();

    let mut refused = 0;
    for i in 0..1000 {
        if h.path.send(&format!("frame-{i}")).await.is_err() {
            refused += 1;
        }
    }
    // **Reported, not silently dropped.** Bounding the queue is the intended behaviour; telling the
    // caller which of its frames the bound ate is what issue #247 added, and it is what lets an owner
    // put those on the floor instead of believing them sent.
    assert_eq!(
        refused,
        1000 - 256,
        "every frame past the cap was refused, not swallowed"
    );
    peer.fire(PeerEvent::ChannelOpen);
    settle().await;
    let sent = peer.sent();
    assert_eq!(sent.len(), 256, "MAX_QUEUE, not 1000");
    // The *first* 256, not the last: a path that dropped the head would deliver a suffix of a
    // stream whose prefix the far end never saw.
    assert_eq!(sent[0], "frame-0");
    assert_eq!(sent[255], "frame-255");
}

/// Connection-state transitions are forwarded verbatim for telemetry, alongside the synthetic
/// `open`/`closed` the path emits itself.
#[tokio::test]
async fn state_changes_are_forwarded() {
    let h = harness(PeerRole::Offerer, None, false);
    let mut states = h.path.subscribe_states();
    h.path.start().await.expect("starts");
    settle().await;
    let peer = h.factory.peers()[0].clone();

    peer.fire(PeerEvent::StateChange("connecting".to_owned()));
    peer.fire(PeerEvent::ChannelOpen);
    peer.fire(PeerEvent::StateChange("connected".to_owned()));
    settle().await;

    let mut seen = Vec::new();
    while let Ok(state) = states.try_recv() {
        seen.push(state);
    }
    assert_eq!(seen, vec!["connecting", "open", "connected"]);
}

/// An **offerer** never stamps `targetUserId`, even when it knows a user id.
///
/// The TypeScript's condition is `role === "answerer" && userId`, and the role half of it is easy
/// to lose in a port because every test that supplies a `userId` happens to be an answerer. It is
/// load-bearing: a relay routes a targeted signal to one user, and an offerer that addressed its
/// own offer to itself would never reach the daemon.
#[tokio::test]
async fn an_offerer_does_not_stamp_a_target_user() {
    let h = harness(PeerRole::Offerer, Some("u-1"), false);
    h.path.start().await.expect("starts");
    settle().await;
    h.factory.peers()[0].fire(PeerEvent::LocalDescription {
        sdp: "v=0-offer".to_owned(),
        kind: DescriptionKind::Offer,
    });
    settle().await;
    let sent = h.signaling.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].target_user_id, None,
        "only the answerer addresses a specific user"
    );
}

/// `close()` must stop the driver task, not merely mark the path closed.
///
/// The difference is invisible to every other assertion here — a closed path ignores signals
/// because of its `closed` flag either way — and it is a **task and memory leak per path**, which
/// on a daemon that re-establishes a P2P path per session is the shape of a slow death rather than
/// a bug report. It is observable because the driver task owns an `Arc<WebRtcDataPath>`: if the
/// task is still alive, the path cannot be dropped.
#[tokio::test]
async fn close_lets_the_path_be_dropped() {
    let weak = {
        let h = harness(PeerRole::Offerer, None, false);
        h.path.start().await.expect("starts");
        settle().await;
        h.path.close().await;
        settle().await;
        Arc::downgrade(&h.path)
    };
    // Give the driver a few turns to notice the closed shutdown channel and return.
    for _ in 0..64 {
        if weak.upgrade().is_none() {
            return;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        weak.upgrade().is_none(),
        "the driver task is still holding the path: close() did not stop it"
    );
}

/* ------------------------------------------------------------------ *
 * usable_ice_servers — ported from node-peer.test.ts
 * ------------------------------------------------------------------ */

/// The four `toNdcIceServers` cases, re-aimed at what survives the backend swap.
///
/// `webrtc-rs` takes the WHATWG `RTCIceServer` shape directly, so the TypeScript's decomposition
/// into `{hostname, port, relayType}` has nothing to port — but its **accept/reject boundary**
/// does, and that is behaviour: a server this filter drops is a server the peer never gathers
/// against.
#[test]
fn ice_servers_keep_stun_and_credentialed_turn() {
    let servers = vec![
        server(&["stun:relay.example:3478"], None, None),
        server(
            &[
                "turn:relay.example:3478",
                "turns:relay.example:5349",
                "turn:relay.example:3478?transport=tcp",
            ],
            Some("1700000000:u-1"),
            Some("c2VjcmV0"),
        ),
    ];
    let out = cadre_webrtc::peer::usable_ice_servers(&servers);
    assert_eq!(out.len(), 2);
    assert_eq!(out[0].urls, vec!["stun:relay.example:3478".to_owned()]);
    assert_eq!(out[0].username, "");
    assert_eq!(
        out[1].urls.len(),
        3,
        "every scheme and both transports survive"
    );
    // The coturn username contains a colon (`expiry:principal`), which is exactly why the
    // TypeScript could not use the `turn:user:pass@host` string form. Here it is a plain field.
    assert_eq!(out[1].username, "1700000000:u-1");
    assert_eq!(out[1].credential, "c2VjcmV0");
}

#[test]
fn ice_servers_drop_credential_less_turn_and_unparseable_urls() {
    // TURN without credentials is unusable: handing it to the backend anyway turns a config
    // problem into a gathering timeout, which is much harder to diagnose than a missing server.
    let out = cadre_webrtc::peer::usable_ice_servers(&[
        server(&["turn:relay.example:3478"], None, None),
        server(&["not-a-url"], None, None),
        server(&["ftp://relay.example"], None, None),
        server(&["stun:"], None, None),
        server(&["turn:relay.example:3478"], Some("u"), None),
        server(&["turn:relay.example:notaport"], Some("u"), Some("p")),
        server(&["stun:relay.example:3478?transport=sctp"], None, None),
    ]);
    assert!(
        out.is_empty(),
        "every one of these is unusable, got {out:?}"
    );
}

#[test]
fn ice_servers_keep_the_usable_urls_of_a_partly_unusable_server() {
    // A server with one good url and one bad one keeps the good one rather than being dropped
    // whole: the TypeScript filters per *url*, not per server.
    let out = cadre_webrtc::peer::usable_ice_servers(&[server(
        &[
            "not-a-url",
            "stun:relay.example:3478",
            "turn:relay.example:3478",
        ],
        None,
        None,
    )]);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].urls, vec!["stun:relay.example:3478".to_owned()]);
}

fn server(
    urls: &[&str],
    username: Option<&str>,
    credential: Option<&str>,
) -> cadre_protocol::generated::IceServer {
    cadre_protocol::generated::IceServer {
        urls: urls.iter().map(|u| (*u).to_owned()).collect(),
        username: username.map(str::to_owned),
        credential: credential.map(str::to_owned),
    }
}
