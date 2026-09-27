//! The seam between the signaling state machine and whatever actually speaks WebRTC.
//!
//! Port of `packages/transport/src/webrtc/types.ts`. The TypeScript interface exists so that one
//! `WebRTCDataPath` drives either backend — `node-datachannel` in the daemon, the webview's native
//! `RTCPeerConnection` in the client. Here there is only ever one implementation ([`crate::peer`]),
//! so the trait's job is narrower and worth stating: it is what lets `data_path`'s tests drive the
//! whole state machine without a UDP socket, an SDP parser or a 9-minute build in the loop.
//!
//! # Callbacks became channels, and that is a real change
//!
//! The TypeScript peer takes six `on*(cb)` setters, each holding **one** callback, set once by
//! `WebRTCDataPath.createPeer`. Reproducing that shape in Rust means six
//! `Mutex<Option<Box<dyn FnMut(..) + Send>>>` fields on a type that `webrtc-rs` already forces
//! behind an `Arc`, and every callback would fire on a `webrtc-rs` task while the state it mutates
//! lives on ours.
//!
//! So the events are one [`PeerEvent`] stream instead. What that buys, beyond ergonomics: the
//! ordering between an `open` and the first `message` is guaranteed by the channel rather than by
//! JavaScript's single thread, which is the guarantee the TypeScript was silently relying on. What
//! it costs: an unbounded `mpsc`, because dropping a `LocalDescription` under back-pressure would
//! wedge the handshake, and the events are O(handshake) in number rather than O(traffic) — the
//! `Message` variant is the exception and is bounded in practice by the channel's own receive
//! loop. This is the one place in the crate where the Rust shape is not a transcription.

use cadre_protocol::generated::{IceServer, SignalMessage};
use tokio::sync::mpsc;

/// Which end of the offer/answer exchange this peer is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeerRole {
    /// Creates the data channel, which is what makes the offer get generated.
    Offerer,
    /// Waits for an offer; the channel arrives with it.
    Answerer,
}

/// An SDP description's kind. The protocol spells these `offer` and `answer` on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DescriptionKind {
    /// The offerer's description.
    Offer,
    /// The answerer's description.
    Answer,
}

impl DescriptionKind {
    /// The wire spelling, as `SignalBody`'s `kind` discriminator uses it.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Offer => "offer",
            Self::Answer => "answer",
        }
    }
}

/// A selected ICE candidate pair, as text. Used only to classify the active path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CandidatePair {
    /// The local candidate's SDP line.
    pub local: String,
    /// The remote candidate's SDP line.
    pub remote: String,
}

/// Everything a peer tells the state machine. See the module comment for why this is a stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PeerEvent {
    /// Our own SDP is ready to be signaled.
    LocalDescription {
        /// The SDP text.
        sdp: String,
        /// Whether it is our offer or our answer.
        kind: DescriptionKind,
    },
    /// One of our ICE candidates is ready to be signaled.
    LocalCandidate {
        /// The candidate line.
        candidate: String,
        /// The media id it belongs to, when the backend reports one.
        sdp_mid: Option<String>,
    },
    /// The data channel is usable.
    ChannelOpen,
    /// The data channel is gone.
    ChannelClose,
    /// An inbound message. Text only: everything CADRE puts on this channel is a JSON
    /// `relay.frame`, and the binary path rides inside it as base64.
    Message(String),
    /// A connection-state transition, forwarded verbatim for telemetry.
    StateChange(String),
}

/// What a peer can fail at. Deliberately coarse: every caller's response is the same — give up on
/// this path and let the owner fall back to the socket floor.
#[derive(Debug, thiserror::Error)]
pub enum PeerError {
    /// The channel was not open when a send was attempted.
    #[error("data channel not open")]
    NotOpen,
    /// The backend refused. Carries its message, because the *text* is load-bearing: an SCTP
    /// oversize refusal is the case `chunking` exists to prevent and has to be distinguishable
    /// from a dead connection in a log.
    #[error("webrtc backend: {0}")]
    Backend(String),
}

/// How a data path ships and receives `relay.signal` messages.
///
/// socket.io in production, an in-memory pair in tests — the same split the TypeScript has.
/// `subscribe` returns a receiver rather than taking a callback plus an unsubscribe closure:
/// dropping the receiver *is* the unsubscribe, which removes the leak the TypeScript's
/// `unsubscribeSignals?.()` has to remember to call.
pub trait SignalingChannel: Send + Sync {
    /// Ship one signal toward the peer. Fire-and-forget, as in the TypeScript.
    fn send_signal(&self, msg: SignalMessage);
    /// A stream of inbound signals. **Unfiltered** — the data path drops signals for other
    /// peers/machines itself, exactly as `handleSignal` does.
    fn subscribe(&self) -> mpsc::UnboundedReceiver<SignalMessage>;
}

/// What a peer needs to be built.
#[derive(Clone, Debug)]
pub struct PeerOptions {
    /// Which end of the exchange.
    pub role: PeerRole,
    /// STUN/TURN servers, in the protocol's `RTCIceServer` shape.
    pub ice_servers: Vec<IceServer>,
    /// Phase 4c: `iceTransportPolicy: "relay"` — only TURN candidates are gathered, so the peer's
    /// own addresses never reach the far end.
    pub relay_only: bool,
}

/// The minimal peer surface the state machine drives.
///
/// `&self` throughout rather than `&mut self`: `webrtc-rs` hands its objects out behind `Arc` and
/// fires callbacks from its own tasks, so a `&mut` receiver would force a lock the implementation
/// then has to take again internally.
#[async_trait::async_trait]
pub trait RtcDataPeer: Send + Sync {
    /// Offerer: create the data channel, which triggers offer generation. Answerer: a no-op.
    ///
    /// # Errors
    /// [`PeerError::Backend`] if the channel cannot be created.
    async fn start(&self) -> Result<(), PeerError>;

    /// Apply the far end's description.
    ///
    /// # Errors
    /// [`PeerError::Backend`] for malformed SDP or a peer in the wrong state.
    async fn accept_remote_description(
        &self,
        sdp: &str,
        kind: DescriptionKind,
    ) -> Result<(), PeerError>;

    /// Add one of the far end's ICE candidates.
    ///
    /// # Errors
    /// [`PeerError::Backend`] if the candidate is unparseable or arrives before a remote
    /// description (which the state machine is responsible for not doing).
    async fn add_remote_candidate(
        &self,
        candidate: &str,
        sdp_mid: Option<&str>,
    ) -> Result<(), PeerError>;

    /// Telemetry; `None` until a pair is selected, or when the backend cannot report one.
    async fn selected_candidate_pair(&self) -> Option<CandidatePair>;

    /// Send one text message.
    ///
    /// # Errors
    /// [`PeerError::NotOpen`] before the channel opens, [`PeerError::Backend`] when the backend
    /// refuses — notably when the message is over the SCTP ceiling, which is the refusal
    /// [`crate::chunking`] exists to keep from happening.
    async fn send(&self, data: &str) -> Result<(), PeerError>;

    /// Tear down. Idempotent.
    async fn close(&self);
}

/// Builds a peer and the stream it reports on.
///
/// A trait rather than a `fn` alias because the test factory captures the peers it makes, which a
/// plain function pointer cannot do.
pub trait PeerFactory: Send + Sync {
    /// Build one peer. The receiver carries everything that peer will ever report.
    fn create(
        &self,
        options: PeerOptions,
    ) -> (
        std::sync::Arc<dyn RtcDataPeer>,
        mpsc::UnboundedReceiver<PeerEvent>,
    );
}
