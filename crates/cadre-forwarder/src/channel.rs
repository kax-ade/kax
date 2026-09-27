//! The WebRTC data path as an *outbound preference*: a per-user queue, a synchronous openness
//! mirror, and an explicit fall back to the socket floor.
//!
//! This is the half of `packages/daemon/src/forwarder.ts` that `lib.rs` used to record as absent —
//! `sendEvent`'s
//!
//! ```text
//! const path = targetUserId === undefined ? undefined : this.dataPaths.get(targetUserId);
//! const pathOpen = path?.isOpen === true;
//! …
//! } else if (pathOpen) {
//!   try { path.send(wire); return; } catch { /* raced send: fall through to the floor */ }
//! }
//! socket.emit("frame", frame);
//! ```
//!
//! and the reason it was absent is the reason this module exists. `WebRtcDataPath::send` and
//! `is_open` are `async`; [`crate::forwarder::RelayForwarder::send_event`] is reached from
//! `on_daemon_event`, which runs **inside the daemon's own event broadcast** and may not await or
//! spawn (see this crate's `lib.rs`: `cadre-daemon` calls back into the forwarder from inside its
//! dispatch, and an `.await` there is a deadlock rather than a slow call — measured, at 120 s, by
//! `tests/manager.rs`). So the two async operations are moved off that path:
//!
//! | async in `WebRtcDataPath` | synchronous here |
//! |---|---|
//! | `is_open().await` | [`PeerChannel::is_open`], an `AtomicBool` mirror fed by the path's state stream |
//! | `send(..).await` | [`OutboundChannel::try_enqueue`], a non-blocking push onto a bounded queue |
//!
//! and one **pump task per user** does the awaiting.
//!
//! Note what that `catch` in the TypeScript needs in order to mean anything: a `send` that *throws*.
//! The port's first version of `WebRtcDataPath::send` returned `()`, which left this module's
//! fallback unreachable for the very case the TypeScript wrote it for — issue #247, fixed by giving
//! the path a `Result` ([`cadre_webrtc::data_path::SendError`]).
//!
//! # Why every targeted frame goes through the queue, not only the ones that ride the channel
//!
//! The obvious design — queue when the channel is open, send straight to the floor when it is not —
//! reorders a session's own traffic. Frame A is queued while the channel is open; the channel closes
//! before the pump reaches it; frame B is sent, sees a closed channel, and goes straight to the
//! floor while A is still in the queue. B overtakes A, and the client sees a reply to a later
//! request before the reply to an earlier one.
//!
//! So once a user has a channel *entry*, everything targeted at that user is pushed onto that one
//! FIFO, and the pump decides per frame which path it takes. Ordering within a user's targeted
//! stream is then total across both paths, because there is exactly one queue and one consumer.
//! The cost is a task hop for a user whose channel has died — deliberately paid, because retiring
//! the entry on close would reintroduce exactly the race the queue exists to remove. The queue is
//! per **user** and not per channel, so it survives a re-offer (see [`OutboundChannel`]'s
//! `channel` field); it is dropped only when the uplink stops.
//!
//! **The one exception, and it is deliberate: a full queue.** When [`OutboundChannel::try_enqueue`]
//! answers `Overflowed`, the caller puts that frame on the floor immediately, ahead of everything
//! still queued. That is the back-pressure decision below choosing delivery over order, it is
//! logged as such at the moment it happens, and it is the only path by which a targeted frame
//! reaches the socket without passing through the queue.
//!
//! **What is *not* ordered, and why that is acceptable.** A broadcast frame (`targetUserId`
//! absent — every `session.event`, every `session.lifecycle`) cannot ride a per-user channel and
//! always takes the floor. So the ordering guarantee is: *total within one user's targeted stream,
//! total within the broadcast stream, and undefined between the two.* That is acceptable because
//! the two streams carry disjoint, independently-correlated content — a broadcast is a transcript
//! event carrying `seq`, a targeted frame is a reply carrying `requestId`, and no client
//! interprets one relative to the other's arrival. It is also exactly the property the TypeScript
//! has; the port neither improves nor worsens it, and the alternative (routing broadcasts through
//! every user's queue, duplicating them per grantee) would cost a copy of every transcript line
//! per attached viewer to fix an ordering nobody reads.
//!
//! # Back-pressure: the decision, and its reasoning
//!
//! `data-path.ts` has none on an open channel — its `MAX_QUEUE` bounds only the *pre-open* queue —
//! and `packages/daemon/src/pty/bridge.ts:133` and `packages/transport/src/host.ts:59` already
//! record what that costs. `webrtc-rs` *does* expose `RTCDataChannel::buffered_amount` and
//! `set_buffered_amount_low_threshold`, so the signal is newly available.
//!
//! **Decision: not wired to `buffered_amount` here; bounded by this queue instead.** Three reasons,
//! in order of weight:
//!
//! 1. `buffered_amount` lives on the `RTCDataChannel` inside `cadre_webrtc::peer`, and neither
//!    `RtcDataPeer` nor `WebRtcDataPath` exposes it. Reaching it means widening that trait — a
//!    change to `cadre-webrtc`, which this change may not make. A version that guessed at the
//!    buffer from this side would be back-pressure in name only.
//! 2. What this module *does* add is already strictly more than the TypeScript has: the pump
//!    **awaits** each `PeerChannel::send`, so a slow channel stops the pump, the queue fills, and a
//!    full queue is [`OutboundChannel::try_enqueue`] returning `Full` — which the caller answers by
//!    putting the frame on the floor and logging that it did. A slow channel therefore costs a
//!    bounded 256 frames of memory and then degrades to the relay, rather than growing an unbounded
//!    write buffer inside the SCTP stack. The TypeScript's `peer.send(data)` returns immediately
//!    and buffers without limit.
//! 3. The seam is drawn where a real fix plugs in without touching this module: an implementation
//!    of [`PeerChannel::send`] that waits for `bufferedAmountLow` before returning is
//!    indistinguishable from a slow channel here, and produces true pause-and-resume for free. The
//!    follow-up is therefore "add a drain signal to `RtcDataPeer`", and it is named rather than
//!    implied.
//!
//! The one thing that is **not** acceptable and is not done: dropping a frame because a queue is
//! full. Overflow degrades the path, never the delivery.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use cadre_protocol::generated::RelayFrame;
use cadre_webrtc::data_path::{SendError, WebRtcDataPath};
use cadre_webrtc::types::PeerError;
use tokio::sync::mpsc;

/// How many frames one user's outbound queue holds before overflow.
///
/// 256, the same depth as `data-path.ts`'s `MAX_QUEUE` and for a related reason: it is a bound on
/// what a *stalled* path may cost in memory, and the floor is available for everything past it. The
/// numbers are deliberately the same so that an operator reading a stall in one place is not asked
/// to hold two capacities in their head.
pub const CHANNEL_QUEUE_DEPTH: usize = 256;

/// The SCTP message ceiling a `webrtc-rs` peer actually ends up with.
///
/// **Not [`cadre_webrtc::chunking::MAX_DATACHANNEL_MESSAGE_BYTES`] (262144), and this is measured
/// rather than assumed**: `webrtc-rs` 0.17.2 never emits `a=max-message-size`, so both ends fall
/// back to RFC 8841's absent-attribute default of 64 KiB. `cadre-webrtc`'s `lib.rs` records the
/// measurement and `crates/cadre-webrtc/tests/loopback.rs` performs it.
pub const WEBRTC_RS_MESSAGE_CEILING: usize = 65_536;

/// The largest message this crate will hand a data channel, by default.
///
/// One byte under [`WEBRTC_RS_MESSAGE_CEILING`], and the byte is load-bearing. A send of
/// **exactly** the negotiated maximum on `webrtc-rs` 0.17.2 returns `Ok`, delivers nothing, and
/// kills the association — an off-by-one in `webrtc-sctp`'s `p.len() > max` guard, measured in
/// `crates/cadre-webrtc/tests/loopback.rs` and worked around in `cadre_webrtc::peer` by refusing
/// `>= max`. This crate's own comparison is `>` ([`cadre_webrtc::chunking::exceeds_message_limit`]),
/// so sizing against the ceiling itself would let a frame of exactly 65536 bytes past this check
/// and into that refusal. Sizing against 65535 keeps the two guards agreeing.
pub const DEFAULT_CHANNEL_MESSAGE_LIMIT: usize = WEBRTC_RS_MESSAGE_CEILING - 1;

/// Why a channel did not carry a frame. Every variant means the caller must put the frame on the
/// socket floor.
///
/// # What an error claims, precisely
///
/// **Not confirmed delivered**, which is weaker than "nothing arrived" and deliberately so — the
/// same distinction #219 had to draw for `PtyChannel::write`. Two of the three variants are decided
/// *before* anything is handed to a backend, so for those the stronger claim does hold:
/// [`Self::TooLarge`] is a measurement and [`Self::Closed`] is read off the path's own state. Only
/// [`Self::Backend`] can come back from a write that already began, and a fallback for one of those
/// may therefore deliver the frame twice.
///
/// That is the right trade and not a new hazard: the floor is at-least-once anyway (a relay socket's
/// send queue survives a reconnect), so every consumer of a `relay.frame` is already written for a
/// repeat, while a frame dropped on the assumption that it *probably* arrived is unrecoverable.
#[derive(Debug, thiserror::Error)]
pub enum ChannelError {
    /// The channel was not open at the moment of the send.
    #[error("the data channel is not open")]
    Closed,
    /// Over the channel's per-message ceiling. See [`DEFAULT_CHANNEL_MESSAGE_LIMIT`] for why this
    /// is refused here rather than discovered inside the SCTP stack.
    #[error("the message is {bytes} bytes, over this channel's {limit}-byte ceiling")]
    TooLarge {
        /// The wire size that was refused.
        bytes: usize,
        /// The ceiling it was measured against.
        limit: usize,
    },
    /// The backend refused for its own reason. The text is carried because it is the only thing
    /// that distinguishes an oversize refusal from a dead association in a log.
    #[error("the data channel refused the message: {0}")]
    Backend(String),
}

/// One user's P2P channel, as the uplink needs to see it.
///
/// A trait rather than a concrete `WebRtcDataPath` wrapper for two reasons, one of them structural:
///
/// - `ForwarderHost::handle_signal` already lets an embedder own the peer connection itself. Before
///   this trait existed there was no way for such an embedder to make replies *use* the channel it
///   had built, which made that seam half a feature. [`crate::RelayForwarder::attach_channel`] is
///   the other half.
/// - It is where a `buffered_amount`-aware implementation plugs in without changing the queue above
///   it. See the module docs' back-pressure decision.
#[async_trait::async_trait]
pub trait PeerChannel: Send + Sync + std::fmt::Debug {
    /// **Readable synchronously**, because it is read from inside the daemon's event broadcast
    /// where nothing may await. Implementations mirror the real channel state into an `AtomicBool`
    /// (or equivalent) rather than asking the backend.
    ///
    /// A stale `true` is safe and a stale `false` is safe: the first ends in
    /// [`ChannelError::Closed`] from [`Self::send`] and the frame takes the floor, the second sends
    /// a frame over the floor that could have ridden the channel.
    fn is_open(&self) -> bool;

    /// The largest message this channel will carry. Frames are split against this rather than
    /// against `MAX_DATACHANNEL_MESSAGE_BYTES`, which is 4× larger than what a `webrtc-rs` peer
    /// negotiates.
    fn message_limit(&self) -> usize {
        DEFAULT_CHANNEL_MESSAGE_LIMIT
    }

    /// Ship one serialized `relay.frame`.
    ///
    /// # Errors
    ///
    /// [`ChannelError`] — see there for exactly how much an error claims. An error means the frame
    /// is **not confirmed delivered** and the caller will put it on the socket floor, so an
    /// implementation that cannot tell must report the failure rather than swallow it:
    /// `data-path.ts` drops `peer.send` failures silently and that is the defect this signature
    /// exists to prevent.
    async fn send(&self, wire: &str) -> Result<(), ChannelError>;

    /// Tear the channel down. Idempotent.
    async fn close(&self) {}
}

/// Where a frame goes when the channel will not take it.
///
/// A seam rather than a direct call into `RelayForwarder` so that this module does not need the
/// forwarder's internals, and so that the pump's fallback is testable in isolation.
pub(crate) trait Floor: Send + Sync + std::fmt::Debug {
    /// Deliver over the relay socket, reporting rather than dropping if even that fails.
    fn send(&self, frame: &RelayFrame);
}

/// One frame on its way to a user.
#[derive(Clone, Debug)]
pub(crate) struct Queued {
    /// The sealed frame, already addressed. Kept as a `RelayFrame` rather than as its wire string
    /// so that the floor fallback re-uses the very bytes the channel would have carried — no
    /// second seal, and no chance of the two paths disagreeing about the payload.
    pub frame: RelayFrame,
    /// Whether this frame is *eligible* for the channel. `false` for a frame that was measured
    /// over the channel's ceiling and under the relay's: it still goes through the queue so it
    /// cannot overtake what is already waiting there, but it can only leave on the floor.
    pub allow_channel: bool,
}

/// The synchronous handle [`crate::forwarder::RelayForwarder::send_event`] holds per user.
#[derive(Clone, Debug)]
pub(crate) struct OutboundChannel {
    /// **Swappable, and the queue outlives every swap.** A new offer replaces a user's channel
    /// (4b §4), and the first version of this took the obvious route: drop the old entry, build a
    /// new queue and a new pump. That reorders — the old pump goes on draining its backlog while
    /// the new one is already carrying fresh frames, so a reply queued before the swap can arrive
    /// after one queued afterwards. Keeping one queue per *user* and swapping only the channel
    /// inside it makes the FIFO span the swap, which is the only way the ordering claim above
    /// survives a re-offer. Found by review.
    ///
    /// A `std::sync::Mutex` because [`Self::is_open`] is read from the synchronous send path.
    channel: Arc<std::sync::Mutex<Arc<dyn PeerChannel>>>,
    queue: mpsc::Sender<Queued>,
}

/// What a push did, so the caller can log the interesting cases.
#[derive(Debug)]
pub(crate) enum Enqueued {
    /// Accepted onto the queue.
    Queued,
    /// The queue was full, or the pump was gone. The frame is handed back so the caller can put it
    /// on the floor: overflow degrades the path, never the delivery.
    Overflowed(RelayFrame),
}

impl OutboundChannel {
    /// Whether the channel reports itself usable right now.
    pub fn is_open(&self) -> bool {
        self.channel().is_open()
    }

    /// The channel's per-message ceiling.
    pub fn message_limit(&self) -> usize {
        self.channel().message_limit()
    }

    /// The channel in use right now. Cloned out of the lock rather than called under it, so a
    /// `PeerChannel` implementation cannot stall this user's send path from inside a lock the
    /// synchronous caller is holding.
    pub fn channel(&self) -> Arc<dyn PeerChannel> {
        Arc::clone(&self.channel.lock().expect("channel mutex poisoned"))
    }

    /// Put `channel` in place and hand back the one it replaced, for the caller to close.
    ///
    /// The queue, the pump and everything already waiting in it are untouched — see the field's
    /// comment for why that is the point rather than an optimisation.
    pub fn swap(&self, channel: Arc<dyn PeerChannel>) -> Arc<dyn PeerChannel> {
        std::mem::replace(
            &mut self.channel.lock().expect("channel mutex poisoned"),
            channel,
        )
    }

    /// **Non-blocking**, and that is the whole contract: this is called from
    /// `on_daemon_event`'s synchronous path. `tokio::sync::mpsc::Sender::try_send` neither awaits
    /// nor needs a reactor.
    pub fn try_enqueue(&self, frame: RelayFrame, allow_channel: bool) -> Enqueued {
        match self.queue.try_send(Queued {
            frame,
            allow_channel,
        }) {
            Ok(()) => Enqueued::Queued,
            Err(
                mpsc::error::TrySendError::Full(item) | mpsc::error::TrySendError::Closed(item),
            ) => Enqueued::Overflowed(item.frame),
        }
    }
}

/// Build a channel handle and the pump that drains it.
///
/// The pump is returned as a future rather than spawned here so that the caller owns the task —
/// `RelayForwarder` spawns it, which keeps every `tokio::spawn` in this crate in one file.
pub(crate) fn attach(
    channel: Arc<dyn PeerChannel>,
    floor: Arc<dyn Floor>,
    log: crate::forwarder::LogSink,
    user_id: String,
) -> (
    OutboundChannel,
    impl std::future::Future<Output = ()> + Send + 'static,
) {
    let (tx, rx) = mpsc::channel(CHANNEL_QUEUE_DEPTH);
    let current = Arc::new(std::sync::Mutex::new(channel));
    let handle = OutboundChannel {
        channel: Arc::clone(&current),
        queue: tx,
    };
    (handle, pump(rx, current, floor, log, user_id))
}

/// A stand-in for "this user has no channel any more".
///
/// [`crate::RelayForwarder::detach_channel`] swaps this in rather than removing the map entry,
/// which keeps the user's FIFO — and therefore the ordering guarantee — alive across a detach.
/// Removing the entry would send every subsequent frame straight to the floor while the pump was
/// still draining the ones before it.
#[derive(Debug)]
pub(crate) struct NoChannel;

#[async_trait::async_trait]
impl PeerChannel for NoChannel {
    fn is_open(&self) -> bool {
        false
    }

    async fn send(&self, _wire: &str) -> Result<(), ChannelError> {
        Err(ChannelError::Closed)
    }
}

/// One user's outbound frames, in order, over whichever path can carry each.
///
/// Exits when the sender is dropped — which happens when the entry is replaced or the uplink stops
/// — and **only after draining what is already queued**, because `tokio`'s channel yields buffered
/// items before it yields `None`. A replaced channel's backlog therefore still leaves, on the floor,
/// rather than dying with the path it was queued for.
async fn pump(
    mut queue: mpsc::Receiver<Queued>,
    current: Arc<std::sync::Mutex<Arc<dyn PeerChannel>>>,
    floor: Arc<dyn Floor>,
    log: crate::forwarder::LogSink,
    user_id: String,
) {
    while let Some(item) = queue.recv().await {
        // Re-read per frame, not once at the top: the channel can be swapped underneath this pump
        // by a new offer, and a frame that waited through the swap belongs on the path the user
        // has *now*.
        let channel = Arc::clone(&current.lock().expect("channel mutex poisoned"));
        // The openness mirror again, read here rather than only at the push: the channel may have
        // closed while this frame waited, and the floor is the correct answer for it now.
        if !item.allow_channel || !channel.is_open() {
            floor.send(&item.frame);
            continue;
        }
        let wire = match serde_json::to_string(&item.frame) {
            Ok(wire) => wire,
            // Unreachable for a `RelayFrame` (plain strings and enums), and handled rather than
            // `expect`ed because a panic in this task would silently strand the user's queue.
            Err(_) => {
                floor.send(&item.frame);
                continue;
            }
        };
        if let Err(err) = channel.send(&wire).await {
            // **The explicit fallback, and the point at which DESIGN.md's reliability floor
            // engages.** `data-path.ts` writes `peer.send(data)` with the error dropped, so an
            // oversize refusal or a raced close loses the frame with nothing said. Here the frame
            // goes to the relay and the refusal is logged with its reason. Issue #247 was that half
            // of this branch was unreachable — `WebRtcDataPath::send` returned `()`, so a frame the
            // channel lost still read as sent and the floor was never asked.
            log(&format!(
                "[cadred:webrtc] data channel refused a {} byte frame for {user_id} ({err}); \
                 falling back to the relay socket for this frame",
                wire.len()
            ));
            floor.send(&item.frame);
        }
    }
}

/// [`PeerChannel`] over a real [`WebRtcDataPath`].
///
/// # Two things this wrapper must do that the path cannot
///
/// 1. **Refuse an oversize frame early.** The size check below reproduces `WebRtcRsPeer::send`'s own
///    `>= max` guard one byte lower (see [`DEFAULT_CHANNEL_MESSAGE_LIMIT`]), so a frame that would
///    kill the association never reaches it.
/// 2. **Mirror openness synchronously.** [`mirror_openness`] feeds the `AtomicBool` from the
///    path's own state stream, because `WebRtcDataPath::is_open` is `async` and the send path that
///    reads it may not await.
///
/// # The close-race, and how it is now closed (issue #247)
///
/// Between `path.is_open().await` returning `true` and `path.send(..)` taking the same lock, the
/// channel can close. This used to be unfixable from here: `WebRtcDataPath::send` returned `()`, so
/// the path parked the frame on its pre-open queue — which, a path being single-use, never drains
/// again — and this wrapper reported success. The frame was lost and the socket floor never engaged,
/// which is the whole point of having a floor.
///
/// `WebRtcDataPath::send` now returns `Result<(), cadre_webrtc::data_path::SendError>` and
/// distinguishes "not open **yet**" from "not open **any more**", so the raced frame comes back as
/// [`ChannelError::Closed`] and [`pump`]'s existing fallback carries it over the relay. The two
/// openness checks below are kept even so: they are cheaper than a lock plus a backend round trip on
/// a path everything is already known to be wrong with, and the mirror is the only one of the three
/// readable without awaiting.
pub struct WebRtcChannel {
    path: Arc<WebRtcDataPath>,
    open: Arc<AtomicBool>,
    limit: usize,
}

impl std::fmt::Debug for WebRtcChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebRtcChannel")
            .field("peer_id", &self.path.peer_id())
            .field("open", &self.open.load(Ordering::SeqCst))
            .field("limit", &self.limit)
            .finish_non_exhaustive()
    }
}

impl WebRtcChannel {
    /// Wrap a path. `limit` is the negotiated ceiling to size against; see
    /// [`DEFAULT_CHANNEL_MESSAGE_LIMIT`].
    #[must_use]
    pub fn new(path: Arc<WebRtcDataPath>, open: Arc<AtomicBool>, limit: usize) -> Self {
        Self { path, open, limit }
    }

    /// The path underneath, for telemetry (`active_path`, the selected pair).
    #[must_use]
    pub fn path(&self) -> &Arc<WebRtcDataPath> {
        &self.path
    }
}

#[async_trait::async_trait]
impl PeerChannel for WebRtcChannel {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    fn message_limit(&self) -> usize {
        self.limit
    }

    async fn send(&self, wire: &str) -> Result<(), ChannelError> {
        if wire.len() > self.limit {
            return Err(ChannelError::TooLarge {
                bytes: wire.len(),
                limit: self.limit,
            });
        }
        if !self.open.load(Ordering::SeqCst) {
            return Err(ChannelError::Closed);
        }
        // The narrowest check available: the path's *own* state, read immediately before the
        // handoff rather than trusting the mirror, because the mirror is one broadcast hop behind.
        if !self.path.is_open().await {
            return Err(ChannelError::Closed);
        }
        self.path.send(wire).await.map_err(|err| match err {
            // The raced close, and the reason this method is not `Ok(())` any more. `NotOpen` from
            // the peer is the same event seen one layer down, so it answers the same way: the frame
            // is retryable on another path, which is what the floor is.
            SendError::Closed | SendError::Peer(PeerError::NotOpen) => ChannelError::Closed,
            // Unreachable from here: a path only queues while it has never opened, and the checks
            // above have established that it has. Reported as a backend refusal rather than
            // relabelled `Closed`, because `Closed` says "the other path will do" and a full
            // pre-open queue on an open path would say "this state machine is wrong".
            SendError::QueueFull => ChannelError::Backend(err.to_string()),
            SendError::Peer(PeerError::Backend(text)) => ChannelError::Backend(text),
        })
    }

    async fn close(&self) {
        self.open.store(false, Ordering::SeqCst);
        self.path.close().await;
    }
}

/// Feed an `AtomicBool` from a path's state stream, so openness is readable without awaiting.
///
/// Public because [`WebRtcChannel`] is: an embedder that owns its own signaling builds the channel
/// and therefore needs the thing that keeps its mirror true. Returns a future rather than spawning
/// one, so the caller owns the task and can drop it with the path.
///
/// **Only `open` and `closed`/`failed` move the flag.** `disconnected` is deliberately *not*
/// treated as closed: `RTCPeerConnectionState::Disconnected` can recover to `connected`, while
/// `PeerEvent::ChannelOpen` fires **once** per path — so a flag lowered on `disconnected` could
/// never be raised again, and a recovered connection would spend the rest of its life on the floor
/// with the channel sitting open beside it.
pub async fn mirror_openness(
    mut states: tokio::sync::broadcast::Receiver<String>,
    open: Arc<AtomicBool>,
) {
    loop {
        match states.recv().await {
            Ok(state) => match state.as_str() {
                "open" => open.store(true, Ordering::SeqCst),
                "closed" | "failed" => open.store(false, Ordering::SeqCst),
                _ => {}
            },
            // Lagged: some state transitions were dropped. The *current* state is whatever the
            // next message says, so continuing is right — but a lag that swallowed the only
            // `closed` would leave the flag high, which is the safe direction (a send then fails
            // and takes the floor).
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
            // The path is gone.
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                open.store(false, Ordering::SeqCst);
                return;
            }
        }
    }
}
