//! A **real** `webrtc-rs` connection between two in-process peers, driven by the real state
//! machine over an in-memory signaling pair.
//!
//! Port of the parts of `packages/transport/src/webrtc/loopback.test.ts` that are about the data
//! channel rather than about node-datachannel's process-wide backend. Its `nodeDataChannel.cleanup()`
//! comment ("one file, one backend, one cleanup") has no counterpart here: `webrtc-rs` has no
//! global backend to tear down, so these can be ordinary parallel tests.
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

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{BinaryFrameHeader, SignalMessage};
use cadre_transport::binary_frame::{from_binary_envelope, BinaryFrame};
use cadre_webrtc::chunking::{
    chunk_binary_frame, exceeds_message_limit, BinaryChunkReassembler, ChunkOptions,
    ChunkReassemblerLimits, MAX_DATACHANNEL_MESSAGE_BYTES,
};
use cadre_webrtc::data_path::{WebRtcDataPath, WebRtcDataPathOptions};
use cadre_webrtc::peer::WebRtcRsPeerFactory;
use cadre_webrtc::types::{PeerFactory, PeerRole, SignalingChannel};
use tokio::sync::mpsc;

/// One half of an in-memory signaling pair: what this side sends goes to the other's subscribers.
struct Wire {
    outbound: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>>,
    inbound: Arc<Mutex<Vec<mpsc::UnboundedSender<SignalMessage>>>>,
}

impl std::fmt::Debug for Wire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Wire").finish_non_exhaustive()
    }
}

impl SignalingChannel for Wire {
    fn send_signal(&self, msg: SignalMessage) {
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
        }),
        Arc::new(Wire {
            outbound: a,
            inbound: b,
        }),
    )
}

struct Pair {
    offerer: Arc<WebRtcDataPath>,
    answerer: Arc<WebRtcDataPath>,
}

impl Pair {
    async fn close(&self) {
        self.offerer.close().await;
        self.answerer.close().await;
    }
}

/// Bring up an open pair, or fail with what state it reached.
///
/// 30 seconds because ICE on a machine with many interfaces can take several seconds to settle,
/// and a flaky timeout in a test that owns a real network stack is worse than a slow one.
async fn open_pair(id: &str) -> Pair {
    let (client, daemon) = signaling_pair();
    let factory: Arc<dyn PeerFactory> = Arc::new(WebRtcRsPeerFactory);

    let offerer = WebRtcDataPath::new(WebRtcDataPathOptions {
        role: PeerRole::Offerer,
        machine_id: id.to_owned(),
        peer_id: format!("p-{id}"),
        ice_servers: vec![],
        relay_only: false,
        peer_factory: Arc::clone(&factory),
        signaling: client as Arc<dyn SignalingChannel>,
        user_id: None,
    });
    let answerer = WebRtcDataPath::new(WebRtcDataPathOptions {
        role: PeerRole::Answerer,
        machine_id: id.to_owned(),
        peer_id: format!("p-{id}"),
        ice_servers: vec![],
        relay_only: false,
        peer_factory: factory,
        signaling: daemon as Arc<dyn SignalingChannel>,
        user_id: Some("u-1".to_owned()),
    });

    // The answerer subscribes first, or it misses the offer the offerer emits during `start`.
    answerer.start().await.expect("the answerer starts");
    offerer.start().await.expect("the offerer starts");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        if offerer.is_open().await && answerer.is_open().await {
            return Pair { offerer, answerer };
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the channel never opened (offerer open: {}, answerer open: {})",
            offerer.is_open().await,
            answerer.is_open().await
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn header(request_id: &str) -> BinaryFrameHeader {
    serde_json::from_value(serde_json::json!({
        "type": "fs.readFile.chunk", "requestId": request_id, "seq": 0, "final": true
    }))
    .expect("a valid header")
}

/// The ceiling a `webrtc-rs` pair actually negotiates, measured by
/// `the_sctp_message_ceiling_is_measured_not_assumed` below and explained in `crate::peer`.
///
/// **Not** `MAX_DATACHANNEL_MESSAGE_BYTES`. Neither peer emits `a=max-message-size`, so both fall
/// back to RFC 8841's 64 KiB - a quarter of what libdatachannel and Chrome negotiate, and the
/// reason `ChunkOptions::message_limit` exists at all.
const WEBRTC_RS_CEILING: usize = 65_536;

/// Chunk options sized for a channel that will not carry a 128 KiB payload.
///
/// One below the negotiated ceiling, because a send of *exactly* the ceiling kills the channel on
/// this backend (measured below). `chunking`'s own budget leaves ~28 KiB of headroom under
/// whatever limit it is given, so this is belt and braces rather than the operative bound.
fn options() -> ChunkOptions {
    ChunkOptions {
        message_limit: Some(WEBRTC_RS_CEILING - 1),
        ..ChunkOptions::default()
    }
}

fn ramp(length: usize, offset: usize) -> Vec<u8> {
    (0..length)
        .map(|i| u8::try_from((i + offset) % 251).unwrap())
        .collect()
}

/// Collect frames off a path until `want` complete messages have reassembled, or time out.
async fn collect(path: &Arc<WebRtcDataPath>, want: usize, timeout: Duration) -> Vec<BinaryFrame> {
    let mut frames = path.subscribe_frames();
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
    let collector = tokio::spawn({
        let answerer = Arc::clone(&pair.answerer);
        async move { collect(&answerer, 1, Duration::from_secs(20)).await }
    });
    // A beat, so the subscription is in place before the first send. `broadcast` drops what it has
    // no receiver for, which would otherwise make this race.
    tokio::time::sleep(Duration::from_millis(200)).await;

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
    let collector = tokio::spawn({
        let answerer = Arc::clone(&pair.answerer);
        async move { collect(&answerer, 1, Duration::from_secs(30)).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;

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
        assert!(!exceeds_message_limit(&wire, WEBRTC_RS_CEILING - 1));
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
    let collector = tokio::spawn({
        let answerer = Arc::clone(&pair.answerer);
        async move { collect(&answerer, 2, Duration::from_secs(30)).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;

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

/// **The measurement**, and the most consequential finding in this port.
///
/// `chunking`'s 262144 was measured by the TypeScript against `node-datachannel@0.27.0`
/// (libdatachannel). It is **not inherited here**. This is what `webrtc-rs` 0.17.2 does with the
/// same numbers, on a *fresh channel per size* so that one failure cannot mask the next:
///
/// | bytes | `send` returns | delivered | channel afterwards |
/// |---|---|---|---|
/// | 16384 | `Ok` | 16384 | alive |
/// | 32768 | `Ok` | 32768 | alive |
/// | 65535 | `Ok` | 65535 | alive |
/// | **65536** | **`Ok`** | **nothing** | **dead** |
/// | 65537 | `Err(outbound packet larger than maximum message size)` | nothing | alive |
/// | 131072 | `Err(...)` | nothing | alive |
///
/// Two separate facts, and they compound:
///
/// 1. **The ceiling is 65536, not 262144.** `webrtc-rs` never writes `a=max-message-size` into its
///    own SDP, so each end reads nothing from the other and falls back to RFC 8841's 64 KiB. A
///    128 KiB-payload chunk is ~233 KB on the wire, so nothing this crate's chunker produces at
///    the TypeScript's default settings can cross this crate's own backend.
/// 2. **Exactly the ceiling kills the association**, and reports `Ok` while doing it. That is an
///    off-by-one in the library's own guard (`p.len() > max` lets `max` through to a receive path
///    that cannot take it), and `WebRtcRsPeer::send` refuses `>= max` so it is never reachable -
///    which this test also checks.
#[tokio::test(flavor = "multi_thread")]
async fn the_sctp_message_ceiling_is_measured_not_assumed() {
    let pair = open_pair("m-limit").await;
    let mut frames = pair.answerer.subscribe_frames();
    tokio::time::sleep(Duration::from_millis(200)).await;

    // The ceiling is a quarter of what the TypeScript sizes against. If that ever stops being true
    // - a `webrtc-rs` release that emits the attribute - the crate should be re-measured, so the
    // assertion is on the exact relationship rather than on "at most".
    assert_eq!(
        WEBRTC_RS_CEILING * 4,
        MAX_DATACHANNEL_MESSAGE_BYTES,
        "the two ceilings have moved relative to each other; re-measure before trusting either"
    );

    // One below the ceiling crosses intact.
    let just_under = "x".repeat(WEBRTC_RS_CEILING - 1);
    pair.offerer
        .send(&just_under)
        .await
        .expect("65535 bytes is under the ceiling");
    let got = tokio::time::timeout(Duration::from_secs(20), frames.recv())
        .await
        .expect("65535 bytes must cross")
        .expect("the channel is live");
    assert_eq!(got.len(), WEBRTC_RS_CEILING - 1);

    // Exactly the ceiling is refused by our own guard rather than reaching the library, and the
    // channel is still usable afterwards. Without the guard this send returns `Ok` and every send
    // after it fails with "DataChannel is not opened", for the life of the session.
    let refused = pair.offerer.send(&"y".repeat(WEBRTC_RS_CEILING)).await;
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

/// The full table in the doc comment above, re-measured. `#[ignore]`d because it builds six
/// separate connections and takes ~20 seconds; run it with
/// `cargo test -p cadre-webrtc --test loopback -- --ignored --nocapture` when the `webrtc` pin
/// moves, which is exactly when these numbers can change underneath the crate.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "slow: one connection per size. Run when the webrtc pin moves."]
async fn probe_the_message_size_boundary() {
    for n in [16 * 1024_usize, 32 * 1024, 65_535, 65_536, 65_537, 131_072] {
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
