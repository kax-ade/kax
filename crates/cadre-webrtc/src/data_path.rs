//! One offer/answer/ICE exchange, and the data channel that comes out of it.
//!
//! Port of `packages/transport/src/webrtc/data-path.ts`.
//!
//! **Single-use.** A failed or closed path is replaced, never restarted. That is a
//! node-datachannel rule the TypeScript records, and it holds for `webrtc-rs` too — an
//! `RTCPeerConnection` that has reached `Failed`/`Closed` will not gather again — so the rule
//! survives the backend swap rather than being inherited on faith. It is enforced here in the same
//! place the TypeScript enforces it: `handle_signal` refuses a second offer, because a re-offer
//! means the far end wants a new path, not a repair of this one.
//!
//! # Shape differences from the TypeScript, and why
//!
//! The TypeScript is synchronous callback plumbing on one thread. Here the peer reports on a
//! channel ([`crate::types::PeerEvent`]) and signals arrive on another, so the state machine is a
//! `select!` loop in one task with the state behind an `Arc<Mutex<..>>`. Two consequences worth
//! being explicit about:
//!
//! - **`send` before `start`** queues, as it does in the TypeScript, and the queue is drained on
//!   open by the driver task rather than inline in the open callback. The observable order is the
//!   same (queue first, then anything sent after open) because both go through the same lock.
//! - **`send` reports, where the TypeScript's discards.** `data-path.ts` writes
//!   `peer.send(data)` bare, and its owner wraps the call in `try { … } catch`; the first version of
//!   this module transcribed the *inside* of that and dropped the error, which left
//!   `cadre-forwarder`'s owner with nothing to catch. See [`WebRtcDataPath::send`] and
//!   [`SendError`].
//! - **`close()` is not async** even though `RtcDataPeer::close` is, because every caller of the
//!   TypeScript's `close()` is a synchronous teardown path. It signals the driver task, which does
//!   the awaiting. A `close()` that returns before the peer is torn down is the same guarantee the
//!   TypeScript gives (`this.peer?.close()` is itself fire-and-forget over a native call).
//!
//! # There is no back-pressure on an open channel, in either implementation
//!
//! Searched rather than assumed: `bufferedAmount` appears **nowhere** in
//! `packages/transport/src/webrtc/`. The TypeScript's `send` is
//! `if (this.open && peer) { peer.send(data); return; }` — an unconditional handoff to the
//! backend, with no `bufferedAmountLowThreshold`, no pause, and no drop. [`MAX_QUEUE`] bounds only
//! the **pre-open** queue, which is a different thing: it holds what was written between `start()`
//! and the channel opening, and the owner is on the socket floor for all of it anyway.
//!
//! So there is nothing to port, and this module reproduces that faithfully. What it must not do is
//! let the absence read as an oversight in the *port*, because it is a real gap in the design and
//! it is documented as such elsewhere: `packages/daemon/src/pty/bridge.ts:133` states that the
//! relay reply channel "does not answer it at all, so a relay-attached terminal viewer is neither
//! paused for nor cut off", and `packages/transport/src/host.ts:59` calls a channel that cannot
//! report buffered bytes "the one thing a fan-out over a byte stream cannot do without".
//!
//! The consequence for a Rust daemon is the same as for the Node one, with one addition: `webrtc-rs`
//! exposes `RTCDataChannel::buffered_amount()` and `set_buffered_amount_low_threshold`, so the
//! signal the TypeScript path lacks **is available on this backend**. Wiring it up would be a
//! behaviour change rather than a port, so it is not done here — it is written down as the defect
//! it is, with the note that the material to fix it now exists.

use std::sync::Arc;

use cadre_protocol::generated::{
    IceServer, SignalAnswer, SignalBody, SignalIce, SignalMessage, SignalOffer,
};
use tokio::sync::{broadcast, mpsc, Mutex};

use crate::types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, PeerRole,
    RtcDataPeer, SignalingChannel,
};

/// Why a [`WebRtcDataPath::send`] did not put a frame on the data channel.
///
/// Every variant means **this path will not carry that frame**, which is what the owner needs in
/// order to engage the socket.io floor (DESIGN.md §Phase 4 keeps relay frame forwarding as the
/// reliability floor; the P2P channel is only a preference). The variants are kept apart because the
/// responses differ in kind: [`Self::Closed`] is "try the other path", while a
/// [`PeerError::Backend`] refusal is a property of the *message* and would be refused again.
#[derive(Debug, thiserror::Error)]
pub enum SendError {
    /// The channel is not open and cannot become open again — either [`WebRtcDataPath::close`] has
    /// run, or the channel opened and has since closed.
    ///
    /// **This is the close-race**, and it is why the variant exists rather than the frame going
    /// quietly onto the pre-open queue: a path is single-use and `PeerEvent::ChannelOpen` fires at
    /// most once, so a queue that has already been drained will never be drained again and anything
    /// parked in it afterwards is lost.
    #[error("the data path is closed")]
    Closed,
    /// The channel has not opened yet and the pre-open queue is full at [`MAX_QUEUE`] frames.
    ///
    /// Dropping past the cap is the intended behaviour for a path that may never open (see
    /// [`MAX_QUEUE`]); reporting it is what changed, because "dropped" and "queued" are not the same
    /// answer to the caller.
    #[error("the pre-open queue is full at {MAX_QUEUE} frames")]
    QueueFull,
    /// The channel was open and the backend refused the message. Carries the peer's own error,
    /// because the text is the only thing that separates an oversize refusal from a dead
    /// association in a log.
    #[error(transparent)]
    Peer(#[from] PeerError),
}

/// Where session frames currently flow. Phase 4c telemetry; the preference order is
/// direct → TURN → the socket floor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActiveDataPath {
    /// P2P: a host or server-reflexive pair. `srflx` counts as direct — it is still peer to peer.
    Direct,
    /// WebRTC, but through a TURN relay candidate.
    RelayTurn,
    /// The channel is not open; the owner is on the socket.io floor.
    RelaySocket,
}

/// The most sends a closed path will hold before it starts dropping them.
///
/// 256, from the TypeScript. The owner falls back to the socket floor while `is_open` is false, so
/// this queue only ever holds what was written in the window between `start()` and the channel
/// opening — and dropping past the cap is the correct behaviour for a path that may never open.
const MAX_QUEUE: usize = 256;

/// Bound the ICE candidates waiting for the remote description, matching the TypeScript path.
const MAX_PENDING_CANDIDATES: usize = 256;

/// How a data path is configured. One-to-one with `WebRTCDataPathOptions`.
pub struct WebRtcDataPathOptions {
    /// Which end of the exchange this is.
    pub role: PeerRole,
    /// The machine this path belongs to; signals for any other machine are ignored.
    pub machine_id: String,
    /// Per-connection id chosen by the offerer; both ends filter signals by it.
    pub peer_id: String,
    /// STUN/TURN servers to gather against.
    pub ice_servers: Vec<IceServer>,
    /// Phase 4c IP-privacy mode: gather only TURN candidates.
    pub relay_only: bool,
    /// Builds the peer.
    pub peer_factory: Arc<dyn PeerFactory>,
    /// Ships and receives `relay.signal`.
    pub signaling: Arc<dyn SignalingChannel>,
    /// Answerer only: the relay-verified offerer. Stamped onto outbound signals as `targetUserId`
    /// and bound to every frame received on this channel.
    pub user_id: Option<String>,
}

/// Hand-written: `peer_factory` and `signaling` are trait objects with no `Debug` bound, and
/// adding one would push it onto every test double for no benefit. The fields printed are the ones
/// that identify *which* path a log line is about.
impl std::fmt::Debug for WebRtcDataPathOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebRtcDataPathOptions")
            .field("role", &self.role)
            .field("machine_id", &self.machine_id)
            .field("peer_id", &self.peer_id)
            .field("ice_servers", &self.ice_servers.len())
            .field("relay_only", &self.relay_only)
            .field("user_id", &self.user_id)
            .finish_non_exhaustive()
    }
}

#[derive(Default)]
struct State {
    peer: Option<Arc<dyn RtcDataPeer>>,
    open: bool,
    closed: bool,
    /// The data channel has closed, whether or not it ever opened. **Distinct from `closed`**, which
    /// means `close()` was called: this one is set by `PeerEvent::ChannelClose` and must not make
    /// `close()` early-return, or the peer would never be torn down.
    ///
    /// It exists so that [`WebRtcDataPath::send`] can answer [`SendError::Closed`] instead of
    /// parking the frame. `!open` on its own cannot tell "not open yet" (queue, legitimately) from
    /// "not open any more" (a lost frame, because `ChannelOpen` fires at most once per path and a
    /// path is single-use) — and "closed before it ever opened" belongs with the second, not the
    /// first, because a single-use path that has closed will not open afterwards.
    channel_closed: bool,
    remote_described: bool,
    pending_candidates: Vec<(String, Option<String>)>,
    queue: Vec<String>,
}

/// Drives one offer/answer/ICE exchange and exposes the resulting data channel.
pub struct WebRtcDataPath {
    options: Arc<WebRtcDataPathOptions>,
    state: Arc<Mutex<State>>,
    frames: broadcast::Sender<String>,
    states: broadcast::Sender<String>,
    /// Dropped on `close()`, which is how the driver task learns to stop.
    shutdown: Mutex<Option<mpsc::Sender<()>>>,
}

impl std::fmt::Debug for WebRtcDataPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebRtcDataPath")
            .field("peer_id", &self.options.peer_id)
            .field("machine_id", &self.options.machine_id)
            .finish_non_exhaustive()
    }
}

impl WebRtcDataPath {
    /// Build a path. Nothing happens until [`Self::start`].
    #[must_use]
    pub fn new(options: WebRtcDataPathOptions) -> Arc<Self> {
        Arc::new(Self {
            options: Arc::new(options),
            state: Arc::new(Mutex::new(State::default())),
            // 256: the same depth as the pre-open send queue, for the same reason — a subscriber
            // that stops reading must not be able to stall the driver task. `broadcast` drops the
            // oldest for a lagging receiver, which is the right failure for telemetry and for
            // frames alike (a frame the owner never read is a frame the socket floor will resend).
            frames: broadcast::channel(MAX_QUEUE).0,
            states: broadcast::channel(MAX_QUEUE).0,
            shutdown: Mutex::new(None),
        })
    }

    /// The per-connection id both ends filter signals by.
    #[must_use]
    pub fn peer_id(&self) -> &str {
        &self.options.peer_id
    }

    /// The relay-verified offerer, on an answerer path.
    #[must_use]
    pub fn user_id(&self) -> Option<&str> {
        self.options.user_id.as_deref()
    }

    /// Whether the data channel is usable right now.
    pub async fn is_open(&self) -> bool {
        self.state.lock().await.open
    }

    /// Inbound frames. Dropping the receiver unsubscribes.
    #[must_use]
    pub fn subscribe_frames(&self) -> broadcast::Receiver<String> {
        self.frames.subscribe()
    }

    /// Connection-state transitions, plus the synthetic `open`/`closed` the TypeScript emits.
    #[must_use]
    pub fn subscribe_states(&self) -> broadcast::Receiver<String> {
        self.states.subscribe()
    }

    /// Subscribe to signals, create the peer if we are the offerer, and start the driver.
    ///
    /// # Errors
    /// Whatever the peer's `start` returns — for the offerer, a failure to create the channel.
    pub async fn start(self: &Arc<Self>) -> Result<(), crate::types::PeerError> {
        let signals = self.options.signaling.subscribe();
        let (shutdown_tx, shutdown_rx) = mpsc::channel(1);
        *self.shutdown.lock().await = Some(shutdown_tx);

        let events = if self.options.role == PeerRole::Offerer {
            let (peer, events) = self.create_peer().await;
            peer.start().await?;
            Some(events)
        } else {
            // The answerer's peer is created when the offer arrives, so there is nothing to listen
            // to yet. The driver handles a `None` here by waiting for `handle_signal` to hand it a
            // receiver.
            None
        };

        let driver = Arc::clone(self);
        tokio::spawn(async move { driver.run(signals, events, shutdown_rx).await });
        Ok(())
    }

    /// Hand one frame to the data channel, or queue it until the channel opens.
    ///
    /// A refused send does not close the path — it stays open, exactly as libdatachannel's channel
    /// survives an oversize refusal. What the refusal *does* is reach the owner, so that the owner
    /// can put the frame on the socket.io floor.
    ///
    /// # What `Ok` means, and what it does not
    ///
    /// `Ok(())` means **this path accepted the frame**: either the backend took it, or it is on the
    /// pre-open queue of a path that has not opened yet. It is *not* a delivery receipt, and nothing
    /// on a data channel can be one — `RTCDataChannel::send` is an enqueue onto the SCTP
    /// association, so the far end's receipt is only ever reported by the far end.
    ///
    /// # Errors
    ///
    /// [`SendError`]. An error means this path did not take the frame, so the caller must send it
    /// over the socket floor rather than treat it as delivered.
    ///
    /// **`Err` means "not confirmed", not "nothing arrived"** — the same care #219 needed for
    /// `PtyChannel::write`. There is no *partial* case to worry about, and that is a property of the
    /// medium rather than an assumption: a data channel is message-framed, so `send_text` either
    /// writes the whole message to the association or writes none of it (`webrtc-sctp` returns the
    /// full length on success), which is exactly what a PTY byte stream cannot promise. What `Err`
    /// still cannot rule out is a failure reported from below the point where bytes had already been
    /// handed on, so a caller falling back to the floor may deliver the frame twice. That trade is
    /// deliberate and is the one the floor already makes: a relay socket's queue survives a
    /// reconnect, so a frame stream is at-least-once on both paths and every consumer is already
    /// written for a repeat. Losing a frame is not recoverable; seeing one twice is.
    pub async fn send(&self, data: &str) -> Result<(), SendError> {
        let mut state = self.state.lock().await;
        // Checked before `open`, because both of these mean the pre-open queue below can never
        // drain again — see `State::channel_closed`.
        if state.closed || state.channel_closed {
            return Err(SendError::Closed);
        }
        if state.open {
            // `open` is only ever set with a peer in place, so the `else` is unreachable; it answers
            // `Closed` rather than falling through to the queue because a frame parked on a path
            // whose peer has vanished is a lost frame, which is the whole defect this signature
            // fixes.
            let Some(peer) = state.peer.clone() else {
                return Err(SendError::Closed);
            };
            drop(state);
            return peer.send(data).await.map_err(SendError::Peer);
        }
        if state.queue.len() >= MAX_QUEUE {
            return Err(SendError::QueueFull);
        }
        state.queue.push(data.to_owned());
        Ok(())
    }

    /// The selected pair, when the backend can report one.
    pub async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        let peer = self.state.lock().await.peer.clone()?;
        peer.selected_candidate_pair().await
    }

    /// Where frames flow right now. See [`ActiveDataPath`].
    pub async fn active_path(&self) -> ActiveDataPath {
        if !self.is_open().await {
            return ActiveDataPath::RelaySocket;
        }
        let Some(pair) = self.selected_candidate_pair().await else {
            return ActiveDataPath::Direct; // open, but the backend cannot report a pair
        };
        // `" typ relay"` with the leading space, as the TypeScript's regex has it: a candidate
        // whose *foundation* happens to contain "typ relay" as a substring would otherwise
        // misclassify, and SDP puts a space before every attribute.
        if pair.local.contains(" typ relay") || pair.remote.contains(" typ relay") {
            ActiveDataPath::RelayTurn
        } else {
            ActiveDataPath::Direct
        }
    }

    /// Tear the path down. Idempotent; the driver task exits and the peer is closed.
    pub async fn close(&self) {
        let mut state = self.state.lock().await;
        if state.closed {
            return;
        }
        state.closed = true;
        state.open = false;
        let peer = state.peer.clone();
        drop(state);
        // Dropping the sender is what wakes the driver's `recv()` with `None`.
        self.shutdown.lock().await.take();
        if let Some(peer) = peer {
            peer.close().await;
        }
    }

    async fn create_peer(&self) -> (Arc<dyn RtcDataPeer>, mpsc::UnboundedReceiver<PeerEvent>) {
        let (peer, events) = self.options.peer_factory.create(PeerOptions {
            role: self.options.role,
            ice_servers: self.options.ice_servers.clone(),
            relay_only: self.options.relay_only,
        });
        self.state.lock().await.peer = Some(Arc::clone(&peer));
        (peer, events)
    }

    /// The one task that owns both streams.
    async fn run(
        self: Arc<Self>,
        mut signals: mpsc::UnboundedReceiver<SignalMessage>,
        events: Option<mpsc::UnboundedReceiver<PeerEvent>>,
        mut shutdown: mpsc::Receiver<()>,
    ) {
        let mut events = events;
        loop {
            // `events` may be `None` for an answerer that has not seen an offer yet. `select!`
            // needs a future either way, so an absent stream becomes one that never resolves.
            let next_event = async {
                match events.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                _ = shutdown.recv() => return,
                signal = signals.recv() => {
                    let Some(signal) = signal else { return };
                    if let Some(new_events) = self.handle_signal(signal).await {
                        events = Some(new_events);
                    }
                }
                event = next_event => {
                    let Some(event) = event else {
                        // The peer's sender was dropped: nothing more will ever arrive from it.
                        events = None;
                        continue;
                    };
                    self.handle_peer_event(event).await;
                }
            }
        }
    }

    async fn handle_peer_event(&self, event: PeerEvent) {
        match event {
            PeerEvent::LocalDescription { sdp, kind } => {
                self.emit_signal(match kind {
                    DescriptionKind::Offer => SignalBody::SignalOffer(SignalOffer {
                        kind: SignalOffer::KIND.to_owned(),
                        sdp,
                    }),
                    DescriptionKind::Answer => SignalBody::SignalAnswer(SignalAnswer {
                        kind: SignalAnswer::KIND.to_owned(),
                        sdp,
                    }),
                });
            }
            PeerEvent::LocalCandidate { candidate, sdp_mid } => {
                self.emit_signal(SignalBody::SignalIce(SignalIce {
                    kind: SignalIce::KIND.to_owned(),
                    candidate,
                    sdp_mid,
                    sdp_m_line_index: None,
                }));
            }
            PeerEvent::ChannelOpen => {
                let mut state = self.state.lock().await;
                if state.open || state.closed {
                    return;
                }
                state.open = true;
                let queued = std::mem::take(&mut state.queue);
                let peer = state.peer.clone();
                drop(state);
                if let Some(peer) = peer {
                    for data in queued {
                        // Dropped here and nowhere else, because there is nobody left to report to:
                        // this runs on the driver task, the caller that queued the frame was already
                        // answered `Ok` (see [`Self::send`] on what `Ok` promises), and this crate
                        // has no log sink. The frames at stake are only those written between
                        // `start()` and the channel opening, which for CADRE's own owner is none —
                        // `cadre_forwarder::channel` sends only while its openness mirror is true.
                        let _ = peer.send(&data).await;
                    }
                }
                let _ = self.states.send("open".to_owned());
            }
            PeerEvent::ChannelClose => {
                let mut state = self.state.lock().await;
                // **Set before the `open` check, not after.** A close can arrive for a channel that
                // never opened — a connection that fails during the handshake — and a path is
                // single-use, so that path will never open either. Recording it only for a channel
                // that *had* opened left the dead-before-open case queueing frames as though the
                // channel were still on its way, which is the very confusion between "not open yet"
                // and "not open any more" this flag exists to remove. Found by review.
                state.channel_closed = true;
                if !state.open {
                    // Nothing to announce: the mirror was never raised, so lowering it would be a
                    // transition no subscriber saw the other half of.
                    return;
                }
                state.open = false;
                drop(state);
                let _ = self.states.send("closed".to_owned());
            }
            PeerEvent::Message(data) => {
                let _ = self.frames.send(data);
            }
            PeerEvent::StateChange(state) => {
                let _ = self.states.send(state);
            }
        }
    }

    /// Returns the new peer's event stream when this signal caused a peer to be created.
    async fn handle_signal(
        &self,
        msg: SignalMessage,
    ) -> Option<mpsc::UnboundedReceiver<PeerEvent>> {
        {
            let state = self.state.lock().await;
            if state.closed {
                return None;
            }
        }
        if msg.machine_id != self.options.machine_id || msg.peer_id != self.options.peer_id {
            return None;
        }
        match msg.body {
            SignalBody::SignalOffer(offer) => {
                // Single-use: a re-offer means the far end wants a new path, not a repair of this
                // one, so a second offer on a live path is ignored rather than applied.
                //
                // The role half of this condition is **redundant in every reachable state**, and
                // that is recorded rather than cleaned up. `handle_signal` only runs from the
                // driver task, which only exists after `start()`, and `start()` on an offerer has
                // already created the peer — so `peer.is_some()` alone rejects every offer an
                // offerer could ever see. Mutation-checked: removing `role != Answerer` leaves the
                // whole suite green, which makes it the one surviving mutant in this crate and an
                // equivalent one rather than a hole. It is kept because it states the intent
                // ("only an answerer answers") at the point a reader looks for it, and because a
                // future lazily-started offerer would make it load-bearing again.
                {
                    let state = self.state.lock().await;
                    if self.options.role != PeerRole::Answerer || state.peer.is_some() {
                        return None;
                    }
                }
                let (peer, events) = self.create_peer().await;
                if peer.start().await.is_err() {
                    return Some(events);
                }
                if peer
                    .accept_remote_description(&offer.sdp, DescriptionKind::Offer)
                    .await
                    .is_err()
                {
                    return Some(events);
                }
                self.state.lock().await.remote_described = true;
                self.flush_candidates().await;
                Some(events)
            }
            SignalBody::SignalAnswer(answer) => {
                let peer = {
                    let state = self.state.lock().await;
                    if self.options.role != PeerRole::Offerer || state.remote_described {
                        return None;
                    }
                    state.peer.clone()?
                };
                if peer
                    .accept_remote_description(&answer.sdp, DescriptionKind::Answer)
                    .await
                    .is_ok()
                {
                    self.state.lock().await.remote_described = true;
                    self.flush_candidates().await;
                }
                None
            }
            SignalBody::SignalIce(ice) => {
                // End-of-candidates: nothing to apply.
                if ice.candidate.is_empty() {
                    return None;
                }
                let peer = {
                    let mut state = self.state.lock().await;
                    if state.peer.is_none() || !state.remote_described {
                        if state.pending_candidates.len() < MAX_PENDING_CANDIDATES {
                            state.pending_candidates.push((ice.candidate, ice.sdp_mid));
                        }
                        return None;
                    }
                    state.peer.clone()?
                };
                let _ = peer
                    .add_remote_candidate(&ice.candidate, ice.sdp_mid.as_deref())
                    .await;
                None
            }
        }
    }

    async fn flush_candidates(&self) {
        let (peer, pending) = {
            let mut state = self.state.lock().await;
            let pending = std::mem::take(&mut state.pending_candidates);
            (state.peer.clone(), pending)
        };
        let Some(peer) = peer else { return };
        for (candidate, sdp_mid) in pending {
            let _ = peer
                .add_remote_candidate(&candidate, sdp_mid.as_deref())
                .await;
        }
    }

    fn emit_signal(&self, body: SignalBody) {
        let o = &self.options;
        self.options.signaling.send_signal(SignalMessage {
            r#type: SignalMessage::TYPE.to_owned(),
            machine_id: o.machine_id.clone(),
            peer_id: o.peer_id.clone(),
            // Only the answerer stamps a target: it is replying to a specific relay-verified
            // offerer, whereas the offerer's signals are addressed by machine.
            target_user_id: match (o.role, o.user_id.as_ref()) {
                (PeerRole::Answerer, Some(user)) => Some(user.clone()),
                _ => None,
            },
            relay_only: if o.relay_only { Some(true) } else { None },
            sender_user_id: None,
            body,
        });
    }
}
