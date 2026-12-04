//! A **real** `webrtc-rs` connection between two in-process peers, driven by the real state
//! machine over an in-memory signaling pair.
//!
//! Port of the parts of `packages/transport/src/webrtc/loopback.test.ts` that are about the data
//! channel rather than about node-datachannel's process-wide backend. `webrtc-rs` has no global
//! backend to tear down, but each test runs a real ICE gather across every host interface, so
//! [`LOOPBACK_GATE`] serialises active pairs to avoid multi-pair candidate storms on hosts with
//! many virtual/container interfaces.
//!
//! # What this establishes, and what it does not
//!
//! It establishes that a `webrtc-rs` peer pair completes ICE, DTLS and SCTP on this machine, and
//! that [`cadre_webrtc::chunking`]'s output crosses a real data channel and reassembles byte for
//! byte. It **does not** establish interop with a browser or with `node-datachannel` — no other
//! implementation is in the loop. See the crate root for the full list.
//!
//! # Why loopback here is host candidates only
//!
//! `ice_servers` is empty, exactly as the TypeScript's loopback tests have it. Both peers are on
//! the same host, so host candidates suffice and no STUN server is contacted. That is also the
//! limit of what this proves: NAT traversal and TURN allocation are not exercised.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{BinaryFrameHeader, SignalBody, SignalMessage};
use cadre_transport::binary_frame::{from_binary_envelope, BinaryFrame};
use cadre_webrtc::chunking::{
    chunk_binary_frame, exceeds_message_limit, BinaryChunkReassembler, ChunkOptions,
    ChunkReassemblerLimits,
};
use cadre_webrtc::data_path::{WebRtcDataPath, WebRtcDataPathOptions};
use cadre_webrtc::peer::WebRtcRsPeerFactory;
use cadre_webrtc::types::{PeerFactory, PeerRole, SignalingChannel};
use tokio::sync::{broadcast, mpsc};

#[derive(Debug, Default)]
struct SignalCounts {
    offers: AtomicUsize,
    answers: AtomicUsize,
    candidates: AtomicUsize,
}

/// One half of an in-memory signaling pair: what this side sends goes to the other's subscribers.
struct Wire {
    outbound: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>>,
    inbound: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>>,
    sent: SignalCounts,
}

impl std::fmt::Debug for Wire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Wire").finish_non_exhaustive()
    }
}

impl SignalingChannel for Wire {
    fn send_signal(&self, msg: SignalMessage) {
        let count = match &msg.body {
            SignalBody::SignalOffer(_) => &self.sent.offers,
            SignalBody::SignalAnswer(_) => &self.sent.answers,
            SignalBody::SignalIce(_) => &self.sent.candidates,
        };
        count.fetch_add(1, Ordering::Relaxed);
        for tx in self.outbound.lock().unwrap().iter() {
            let _ = tx.send(msg.clone());
        }
    }
    fn subscribe(&self) -> mpsc::UnboundedReceiver<SignalMessage> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.inbound.lock().unwrap().push(tx);
        rx
    }
}

fn signaling_pair() -> (Arc<Wire>, Arc<Wire>) {
    let a: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>> = Arc::default();
    let b: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>> = Arc::default();
    (
        Arc::new(Wire {
            outbound: Arc::clone(&b),
            inbound: Arc::clone(&a),
            sent: SignalCounts::default(),
        }),
        Arc::new(Wire {
            outbound: a,
            inbound: b,
            sent: SignalCounts::default(),
        }),
    )
}

/// Serialize active loopback pairs within this test binary.
///
/// On hosts with many virtual/Docker interfaces (dozens of local addresses), running five real ICE
/// gathers concurrently multiplies candidate-pair checks into tens of thousands and pushes the
/// slowest pairs past the 30-second open deadline. Serialising one active pair at a time lets each
/// test gather cleanly without spending its deadline waiting behind sibling pairs.
static LOOPBACK_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Pair {
    offerer: Arc<WebRtcDataPath>,
    answerer: Arc<WebRtcDataPath>,
    _guard: tokio::sync::MutexGuard<'static, ()>,
}

impl Pair {
    async fn close(self) {
        self.offerer.close().await;
        self.answerer.close().await;
    }
}

fn state_history(mut rx: broadcast::Receiver<String>) -> Vec<String> {
    let mut states = Vec::new();
    loop {
        match rx.try_recv() {
            Ok(state) => states.push(state),
            Err(broadcast::error::TryRecvError::Lagged(count)) => {
                states.push(format!("{count} earlier state transitions missed"));
            }
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed) => {
                return states;
            }
        }
    }
}

#[test]
fn timeout_history_reports_lag_and_keeps_the_latest_state() {
    let (tx, rx) = broadcast::channel(1);
    tx.send("new".to_owned()).unwrap();
    tx.send("connecting".to_owned()).unwrap();
    assert_eq!(
        state_history(rx),
        ["1 earlier state transitions missed", "connecting"],
    );
}

/// Bring up an open pair, or fail with what state it reached.
///
/// 30 seconds because ICE on a machine with many interfaces can take several seconds to settle,
/// and a flaky timeout in a test that owns a real network stack is worse than a slow one.
async fn open_pair(id: &str) -> Pair {
    let _guard = LOOPBACK_GATE.lock().await;
    let (client, daemon) = signaling_pair();
    let factory: Arc<dyn PeerFactory> = Arc::new(WebRtcRsPeerFactory);

    let offerer = WebRtcDataPath::new(WebRtcDataPathOptions {
        role: PeerRole::Offerer,
        machine_id: id.to_owned(),
        peer_id: format!("p-{id}"),
        ice_servers: vec![],
        relay_only: false,
        peer_factory: Arc::clone(&factory),
        signaling: Arc::clone(&client) as Arc<dyn SignalingChannel>,
        user_id: None,
    });
    let answerer = WebRtcDataPath::new(WebRtcDataPathOptions {
        role: PeerRole::Answerer,
        machine_id: id.to_owned(),
        peer_id: format!("p-{id}"),
        ice_servers: vec![],
        relay_only: false,
        peer_factory: factory,
        signaling: Arc::clone(&daemon) as Arc<dyn SignalingChannel>,
        user_id: Some("u-1".to_owned()),
    });

    let offerer_states = offerer.subscribe_states();
    let answerer_states = answerer.subscribe_states();
    // The answerer subscribes first, or it misses the offer the offerer emits during `start`.
    answerer.start().await.expect("the answerer starts");
    offerer.start().await.expect("the offerer starts");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let offerer_open = offerer.is_open().await;
        let answerer_open = answerer.is_open().await;
        if offerer_open && answerer_open {
            return Pair {
                offerer,
                answerer,
                _guard,
            };
        }
        if tokio::time::Instant::now() >= deadline {
            let offerer_states = state_history(offerer_states);
            let answerer_states = state_history(answerer_states);
            let sent_offer = format!("{:?}", client.sent);
            let sent_answer = format!("{:?}", daemon.sent);
            let _ = tokio::time::timeout(Duration::from_secs(5), offerer.close()).await;
            let _ = tokio::time::timeout(Duration::from_secs(5), answerer.close()).await;
            panic!(
                "{id}: the channel never opened; offerer open={offerer_open}, \
                 states={offerer_states:?}, sent={sent_offer}; answerer open={answerer_open}, \
                 states={answerer_states:?}, sent={sent_answer}"
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn header(request_id: &str) -> BinaryFrameHeader {
    serde_json::from_value(serde_json::json!({
        "type": "fs.readFile.chunk", "requestId": request_id, "seq": 0, "final": true
    }))
    .expect("a valid header")
}

const LEGACY_RECEIVE_LIMIT: usize = 65_536;

fn options() -> ChunkOptions {
    ChunkOptions {
        message_limit: Some(LEGACY_RECEIVE_LIMIT - 1),
        ..ChunkOptions::default()
    }
}

fn ramp(length: usize, offset: usize) -> Vec<u8> {
    (0..length)
        .map(|i| u8::try_from((i + offset) % 251).unwrap())
        .collect()
}

/// Collect frames off a path until `want` complete messages have reassembled, or time out.
async fn collect(
    mut frames: broadcast::Receiver<String>,
    want: usize,
    timeout: Duration,
) -> Vec<BinaryFrame> {
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut done = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    while done.len() < want {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out with {} of {want} messages",
            done.len()
        );
        let Ok(Ok(text)) = tokio::time::timeout(remaining, frames.recv()).await else {
            continue;
        };
        let envelope = serde_json::from_str(&text).expect("the far end sent a binary envelope");
        let frame = from_binary_envelope(envelope).expect("a decodable envelope");
        if let Some(complete) = reassembler.accept(frame) {
            done.push(complete);
        }
    }
    assert_eq!(reassembler.pending_groups(), 0, "nothing left assembling");
    assert_eq!(reassembler.pending_bytes(), 0, "the accounting balanced");
    done
}

/// The handshake itself, and a single small message across it.
#[tokio::test(flavor = "multi_thread")]
async fn a_webrtc_rs_pair_opens_a_data_channel_and_carries_a_message() {
    let pair = open_pair("m-open").await;
    let collector = tokio::spawn(collect(
        pair.answerer.subscribe_frames(),
        1,
        Duration::from_secs(20),
    ));

    let payload = ramp(64, 0);
    let envelopes = chunk_binary_frame(&header("r-1"), &payload, &options())
        .expect("a 64-byte frame splits into one chunk");
    assert_eq!(envelopes.len(), 1);
    for envelope in envelopes {
        pair.offerer
            .send(&serde_json::to_string(&envelope).unwrap())
            .await
            .expect("the chunk crosses");
    }

    let got = collector.await.expect("the collector task");
    assert_eq!(got[0].payload.as_ref(), payload.as_slice());
    assert_eq!(got[0].header.request_id, "r-1");
    pair.close().await;
}

/// The whole point of `chunking`: a payload SCTP will not carry in one message, carried in pieces.
#[tokio::test(flavor = "multi_thread")]
async fn a_1_mib_frame_crosses_the_channel_as_chunks() {
    let pair = open_pair("m-chunk").await;
    let collector = tokio::spawn(collect(
        pair.answerer.subscribe_frames(),
        1,
        Duration::from_secs(30),
    ));

    // 1 MiB: `FsManager`'s default read frame, four times the whole SCTP message ceiling.
    let payload = ramp(1024 * 1024, 0);
    let envelopes = chunk_binary_frame(&header("r-big"), &payload, &options()).expect("splits");
    assert!(
        envelopes.len() > 4,
        "a 1 MiB frame is more than four chunks"
    );
    for envelope in envelopes {
        let wire = serde_json::to_string(&envelope).unwrap();
        // Each piece is under the ceiling the chunker was sized against, before it is sent - and
        // that ceiling is this backend's, not the TypeScript's.
        assert!(!exceeds_message_limit(&wire, LEGACY_RECEIVE_LIMIT - 1));
        pair.offerer
            .send(&wire)
            .await
            .expect("each chunk is under the ceiling");
    }

    let got = collector.await.expect("the collector task");
    assert_eq!(got[0].payload.len(), payload.len());
    assert_eq!(got[0].payload.as_ref(), payload.as_slice());
    pair.close().await;
}

/// Two oversized transfers interleaved on one channel, neither contiguous.
#[tokio::test(flavor = "multi_thread")]
async fn two_interleaved_transfers_stay_apart() {
    let pair = open_pair("m-inter").await;
    let collector = tokio::spawn(collect(
        pair.answerer.subscribe_frames(),
        2,
        Duration::from_secs(30),
    ));

    let a = ramp(600 * 1024, 1);
    let b = ramp(600 * 1024, 2);
    let chunks_a = chunk_binary_frame(&header("r-a"), &a, &options()).expect("splits");
    let chunks_b = chunk_binary_frame(&header("r-b"), &b, &options()).expect("splits");
    for i in 0..chunks_a.len().max(chunks_b.len()) {
        // B first on odd rounds, so neither transfer is contiguous.
        let round: Vec<_> = if i % 2 == 0 {
            vec![chunks_a.get(i), chunks_b.get(i)]
        } else {
            vec![chunks_b.get(i), chunks_a.get(i)]
        };
        for envelope in round.into_iter().flatten() {
            pair.offerer
                .send(&serde_json::to_string(envelope).unwrap())
                .await
                .expect("the chunk crosses");
        }
    }

    let got = collector.await.expect("the collector task");
    let find = |id: &str| {
        got.iter()
            .find(|f| f.header.request_id == id)
            .unwrap_or_else(|| panic!("{id} arrived"))
    };
    assert_eq!(find("r-a").payload.as_ref(), a.as_slice());
    assert_eq!(find("r-b").payload.as_ref(), b.as_slice());
    pair.close().await;
}

/// A pair running the current backend accepts a message just below the offer's receive limit.
/// The adapter refuses a message at the ceiling and the channel stays usable.
#[tokio::test(flavor = "multi_thread")]
async fn the_sctp_message_ceiling_is_measured_not_assumed() {
    let pair = open_pair("m-limit").await;
    let mut frames = pair.answerer.subscribe_frames();
    tokio::time::sleep(Duration::from_millis(200)).await;

    // One below the ceiling crosses intact.
    let just_under = "x".repeat(LEGACY_RECEIVE_LIMIT - 1);
    pair.offerer
        .send(&just_under)
        .await
        .expect("the message is under the ceiling");
    let got = tokio::time::timeout(Duration::from_secs(20), frames.recv())
        .await
        .expect("a message under the ceiling must cross")
        .expect("the channel is live");
    assert_eq!(got, just_under);

    // A refused send leaves the channel usable and allows the caller to use the relay.
    let refused = pair.offerer.send(&"y".repeat(LEGACY_RECEIVE_LIMIT)).await;
    // Reported, since #247: this refusal used to be swallowed by `send`, so the owner had no way to
    // put the frame on the socket floor and it was simply lost.
    assert!(refused.is_err(), "the guard's refusal reaches the caller");
    tokio::time::sleep(Duration::from_millis(300)).await;

    let after = "z".repeat(1024);
    pair.offerer
        .send(&after)
        .await
        .expect("the channel survived the refusal");
    let survived = tokio::time::timeout(Duration::from_secs(20), frames.recv())
        .await
        .expect("the channel must survive a refused send")
        .expect("the channel is live");
    assert_eq!(
        survived, after,
        "the message after the refused one did not arrive intact"
    );
    pair.close().await;
}

/// Measure the boundary on separate connections. Run it with
/// `cargo test -p cadre-webrtc --test loopback -- --ignored --nocapture` when the `webrtc` pin
/// moves, which is exactly when these numbers can change underneath the crate.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "slow: one connection per size. Run when the webrtc pin moves."]
async fn probe_the_message_size_boundary() {
    for n in [16_384, 32_768, 65_535, 65_536, 65_537, 131_072] {
        let pair = open_pair(&format!("m-probe-{n}")).await;
        let mut frames = pair.answerer.subscribe_frames();
        tokio::time::sleep(Duration::from_millis(150)).await;

        let accepted = pair.offerer.send(&"x".repeat(n)).await;
        let delivered = tokio::time::timeout(Duration::from_secs(4), frames.recv()).await;
        let _ = pair.offerer.send("ping").await;
        let alive = tokio::time::timeout(Duration::from_secs(4), frames.recv())
            .await
            .is_ok();
        println!(
            "{n:>7} | send: {:<58} | delivered: {:<12} | channel alive after: {alive}",
            match &accepted {
                Ok(()) => "Ok".to_owned(),
                Err(err) => format!("Err({err})"),
            },
            match &delivered {
                Ok(Ok(s)) => format!("{} bytes", s.len()),
                _ => "NOTHING".to_owned(),
            }
        );
        pair.close().await;
    }
}

/// Close semantics, the last of the four places the two backends could disagree.
///
/// `node-datachannel` closes the channel and then the peer connection; `webrtc-rs`'s
/// `RTCPeerConnection::close` tears down the SCTP association, which surfaces on the far end. What
/// matters to the port is only that the far end *notices*, because that is what makes the owning
/// transport reset its reassembler and fall back to the floor rather than waiting forever on a
/// tail that will never arrive.
#[tokio::test(flavor = "multi_thread")]
async fn closing_one_end_is_observed_by_the_other() {
    let pair = open_pair("m-close").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(pair.answerer.is_open().await);

    pair.offerer.close().await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while pair.answerer.is_open().await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the answerer never saw the offerer go away"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    pair.close().await;
}
