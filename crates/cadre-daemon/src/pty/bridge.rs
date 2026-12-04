//! `packages/daemon/src/pty/bridge.ts` — one PTY binding's terminal channel, as the daemon exposes
//! it (design §7.2, §7.4).
//!
//! Four jobs, and deliberately no fifth:
//!
//! - **Fan out** terminal bytes to the connections that asked for them, and only those. `pty.output`
//!   is not broadcast like `session.event`: a chat-only view would receive several hundred kilobytes
//!   of escape sequences it will never render, at the rate an agent redraws a TUI. `pty.attach` is
//!   what makes a connection a subscriber.
//! - **Retain** a bounded window, so a late joiner gets a coherent screen ([`super::PtyRing`]).
//! - **Pace** the fan-out: coalesce a burst into one frame ([`PtyBridgeOptions::coalesce_ms`]),
//!   report the terminal's *activity* to everyone whether they subscribed or not
//!   ([`PtyBridgeOptions::idle_debounce_ms`]), and keep a slow subscriber from turning an unbounded
//!   byte stream into unbounded memory ([`PtyBridgeOptions::high_water_bytes`]).
//! - **Write** bytes to the PTY master. It does *not* decide who may: authorization is the
//!   [`crate::SessionManager`]'s, because §7.2 R3 puts lease enforcement in `cadred` and a component
//!   that both holds the write handle and judges the writer is one refactor away from doing neither.
//!
//! ## The ordering rule that makes coalescing safe
//!
//! A pending batch is **not** in the ring, and [`PtyBridge::attach`] flushes before it snapshots.
//! Those two facts together are what close the double-delivery hazard: the snapshot and the deltas
//! are built from the same ring, so a batch that were in the ring *and* still queued would reach a
//! joiner twice — once inside its snapshot and once as the delta that follows. Every path that reads
//! the ring therefore flushes first, and `flush` is the only writer.
//!
//! # The lock discipline, which is this crate's and not a new one
//!
//! This type has its **own** `std::sync::Mutex`, and it obeys the same two rules `lib.rs` states for
//! the manager's, for the same measured reason:
//!
//! 1. **Nothing is delivered while it is held.** Every mutation pushes onto an outbox; the public
//!    method drops the guard and *then* delivers. A subscriber's `send` is a reply channel, and over
//!    the relay that channel re-enters the manager — so delivering under a lock is a deadlock rather
//!    than a re-entrancy bug you can see.
//! 2. **The bridge lock and the manager's state lock are never held together, in either order.**
//!    Bytes arrive on the PTY reader *thread* and take this lock, then broadcast activity through
//!    the manager (which takes the state lock); a command path takes the state lock to authorize and
//!    then calls in here. Holding both in opposite orders on those two paths is the classic cycle,
//!    so bridge installation and disposal ride the manager's own outbox (`crate::state::Outgoing`)
//!    rather than happening under `with_state`.
//!
//! # Two TypeScript behaviours that have no Rust counterpart, stated rather than silently dropped
//!
//! - **"A send that throws drops that subscriber."** A `Fn(DaemonEvent)` cannot throw, so there is
//!   nothing to catch and no subscriber to drop on that path. A connection that has really gone is
//!   retired by `SessionManager::on_disconnect`, which the transport already calls; the TypeScript's
//!   catch is a second, weaker route to the same place.
//! - **"Survives a backlog probe that throws."** Likewise: `Fn() -> u64` is infallible by type. The
//!   *policy* the TypeScript's catch encodes — a broken probe costs a subscriber its backpressure,
//!   never its subscription — survives as the meaning of [`PtySubscriber::buffered_bytes`] being
//!   `None`, which is tested.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, EventKind, PtyActivity, PtyOutput, PtySnapshot, SessionEvent,
    SessionEventEvent, ShellActivity, ShellError, ShellOutput, ShellSnapshot,
};
use serde_json::json;

use super::ring::{PtyRing, PtyRingOptions, RingClock};
use super::{
    PtyTarget, PTY_OUTPUT_BINARY_TYPE, PTY_SNAPSHOT_BINARY_TYPE, SHELL_OUTPUT_BINARY_TYPE,
    SHELL_SNAPSHOT_BINARY_TYPE,
};
use crate::adapter::PtyChannel;
use crate::manager::{Cancel, Timers};
use crate::state::OUT_OF_BAND_SEQ;

/// How long a burst is allowed to accumulate before it is sent as one `pty.output`.
///
/// 8 ms, chosen against the two cadences that bracket the choice. Above: a TUI redraw at 60 fps is
/// 16.7 ms apart, and a PTY delivers one redraw as however many reads the OS pipe happened to split
/// it into — routinely dozens — so a window shorter than a frame still collapses a redraw into one
/// frame. Below: added latency has to be invisible to a typist, and 8 ms is an order of magnitude
/// under the ~50-100 ms at which keystroke echo starts to feel detached.
///
/// The window is also *trailing only*: the first chunk after a quiet stretch goes out immediately,
/// so an isolated keystroke echo pays nothing at all and the window exists only while output is
/// already flowing.
pub const DEFAULT_PTY_COALESCE_MS: u64 = 8;

/// How long the terminal must produce nothing before it is called idle.
///
/// 750 ms, chosen to sit above every *animation* cadence a TUI has and below human patience. A
/// working Claude Code or Codex TUI redraws its spinner every ~100-150 ms and a blinking cursor line
/// redraws at ~500 ms; a debounce shorter than those would flap between working and idle while the
/// agent is plainly working, which is the one failure this signal cannot have.
pub const DEFAULT_PTY_IDLE_DEBOUNCE_MS: u64 = 750;

/// Aggregate backlog at which the PTY is paused, per binding.
///
/// 1 MiB is four full ring-loads of retained screen: a subscriber that far behind is not
/// experiencing a hiccup. Pausing here is not a performance tactic, it is the policy — see
/// [`PtyChannel::pause`]. Resume happens at an eighth of it (`RESUME_FRACTION`) so a borderline
/// consumer does not toggle the child between blocked and running on every frame.
pub const DEFAULT_PTY_HIGH_WATER_BYTES: u64 = 1024 * 1024;

/// Resume at 1/8 of the high-water mark: hysteresis, so pause/resume is not a per-frame flip-flop.
const RESUME_FRACTION: u64 = 8;

/// How often a paused channel re-checks whether its subscribers have drained.
const PRESSURE_POLL_MS: u64 = 20;

/// Backlog at which one subscriber is cut loose instead of being waited for.
///
/// 8 MiB — eight times the pause threshold, so it is only ever reached by a connection that stayed
/// stuck while the whole binding was already paused on its behalf. Without this, the policy above
/// has a hole: pausing the PTY protects memory but lets the *slowest* viewer dictate the frame rate
/// of every other viewer and of the agent itself, which is head-of-line blocking by whoever has the
/// worst link. Cutting the subscription is bounded and legible — the connection keeps its chat
/// channel, is told why, and gets a coherent screen back by re-attaching. Cutting *bytes* would not
/// be: there is no re-request on this stream, so a hole in it is permanent.
pub const DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES: u64 = 8 * 1024 * 1024;

/// How long the PTY may stay paused for a slow subscriber before that subscriber is cut instead.
///
/// 5 s, and this is the bound that actually holds. The byte ceiling above cannot be reached while
/// paused — it is evaluated when a frame is sent, and a pause is exactly the absence of frames — so
/// a connection stuck *between* the two thresholds would block the child indefinitely and every
/// other viewer would see a hung session. A terminal 5 s behind is already unusable to the person
/// watching it, so ending its subscription costs them nothing they still had, and it puts a stated
/// ceiling on how long one bad link can stop the agent.
pub const DEFAULT_PTY_MAX_PAUSE_MS: u64 = 5_000;

/// How long a cursor-position query licenses one answer.
///
/// 5 s, and the number is the same one [`DEFAULT_PTY_MAX_PAUSE_MS`] is: a viewer 5 s behind on this
/// channel is already unusable to the person watching it, and this window is a bound on exactly that
/// round trip — query out through the fan-out (coalesced by at most
/// [`DEFAULT_PTY_COALESCE_MS`]), across the wire, through xterm.js's automatic reply, and back as
/// `pty.input`. Locally that is sub-millisecond and over the relay it is tens to hundreds; 5 s is
/// orders of magnitude of headroom on a link that is still worth answering on.
///
/// **What the bound is protecting against is the other direction.** A query the emulator never
/// answers — no terminal view attached, a client that dropped the reply — must not sit there
/// licensing a lease-free keypress an hour later, because the keypress it would license is modified
/// F3. Unbounded, one unanswered query would silently disarm that key for the life of the session.
/// So the licence expires, and a modified-F3 press is only ever swallowed if it lands within 5 s of
/// a TUI asking where the cursor is.
pub const CURSOR_REQUEST_TTL_MS: u64 = 5_000;

/// The most unanswered cursor queries one binding tracks at a time.
///
/// The child process decides how often it asks, so the count needs a ceiling that does not depend on
/// its manners: `ESC[6n` is four bytes, and a TUI that wrote nothing else would otherwise mint
/// hundreds of thousands of licences per second of output. 32 is far above the handful a real TUI
/// has outstanding at once (`claude` asks twice while drawing its first screen) and small enough to
/// be uninteresting.
///
/// **Saturating here can only restore the old behaviour, never widen it**: an answer that finds no
/// credit claims the turn, which is what every answer did before #295.
const MAX_OUTSTANDING_CURSOR_REQUESTS: u32 = 32;

/// Ceiling on a pending batch, so the window is not the only thing bounding it.
///
/// The window bounds the batch while timers run on time. Under a runtime whose workers are all busy
/// the timer does not fire while the reader thread still calls `on_data`, and the pending list would
/// grow for as long as that lasted. 256 KiB matches the ring: past that point the batch already
/// contains more than a snapshot would replay.
pub const MAX_PENDING_BATCH_BYTES: usize = 256 * 1024;

/// The size reported for a channel that will not answer. 80x24 is the terminal default
/// `cadre_adapter::pty` allocates, and `PtySnapshot.cols` is required to be positive — so a channel
/// with no size to report is described by the size it would have had, never by `0`.
const FALLBACK_COLS: i64 = 80;
const FALLBACK_ROWS: i64 = 24;

/// A connection's text reply channel — the fallback path every subscriber has.
pub type EventSender = Arc<dyn Fn(DaemonEvent) + Send + Sync>;
/// A connection's raw byte path, where it has one that is genuinely raw.
pub type BinarySender = Arc<dyn Fn(BinaryFrameHeader, Vec<u8>) + Send + Sync>;
/// How far behind a connection is, in bytes it has queued but not yet put on the wire.
pub type BacklogProbe = Arc<dyn Fn() -> u64 + Send + Sync>;

/// A connection that asked for terminal bytes, and how it wants them.
#[derive(Clone)]
pub struct PtySubscriber {
    /// The text path: a `pty.output` event, base64. Always present — it is the fallback.
    pub send: EventSender,
    /// The byte path, when this reply channel has one that is genuinely raw.
    pub send_binary: Option<BinarySender>,
    /// Bytes queued toward this connection but not yet on the wire, if it can say.
    ///
    /// **Where it is absent, none of the backpressure policy applies to that subscriber**, and that
    /// is worth knowing precisely rather than discovering: a direct WebSocket answers it from the
    /// socket's buffered amount, and a relay reply channel does not answer it at all, so a
    /// relay-attached terminal viewer is neither paused for nor cut off. Its bytes queue inside the
    /// relay client, whose buffer this process has no supported way to measure — and even measured,
    /// the queue that matters for a relay viewer is the relay's own, on the far side of a hop this
    /// daemon cannot see. Bounding that is a relay-side change, not one this type can make honestly.
    pub buffered_bytes: Option<BacklogProbe>,
}

impl std::fmt::Debug for PtySubscriber {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtySubscriber")
            .field("binary", &self.send_binary.is_some())
            .field("reports_backlog", &self.buffered_bytes.is_some())
            .finish_non_exhaustive()
    }
}

impl PtySubscriber {
    /// A text-only subscriber that cannot report its backlog — the shape a reply channel with no
    /// registered capabilities has.
    #[must_use]
    pub fn text(send: EventSender) -> Self {
        Self {
            send,
            send_binary: None,
            buffered_bytes: None,
        }
    }
}

/// Everything injected into a bridge.
#[derive(Clone)]
pub struct PtyBridgeOptions {
    pub ring_bytes: Option<usize>,
    /// Retained *age*, for a target whose ring holds secrets rather than a screen. See
    /// [`super::ring::DEFAULT_SHELL_RING_AGE_MS`]. `None` means no age bound, which is what an agent
    /// binding wants: its ring is the only description of a TUI that may not redraw for minutes.
    pub ring_max_age_ms: Option<i64>,
    pub ring_now: Option<RingClock>,
    /// Trailing coalescing window. `0` disables batching.
    pub coalesce_ms: u64,
    pub idle_debounce_ms: u64,
    pub high_water_bytes: u64,
    pub subscriber_limit_bytes: u64,
    pub max_pause_ms: u64,
    /// The manager's own injected scheduler, so a test drives this channel with the clock it already
    /// drives turn leases with.
    pub timers: Arc<dyn Timers>,
    /// Clock for the one event this bridge stamps itself — see `cut_loose`.
    pub now: Arc<dyn Fn() -> String + Send + Sync>,
    /// Where the activity edge goes. Broadcast by the daemon, *not* fanned out to subscribers: the
    /// whole point of the signal is to serve a view that never subscribed.
    ///
    /// A [`DaemonEvent`] rather than a `PtyActivity` because the edge is kinded like everything else
    /// on this channel: a shell's arrives here as a `shell.activity`, never as a `pty.activity` with
    /// a terminal id in its `sessionId` field.
    pub on_activity: Option<Arc<dyn Fn(DaemonEvent) + Send + Sync>>,
}

impl std::fmt::Debug for PtyBridgeOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtyBridgeOptions")
            .field("coalesce_ms", &self.coalesce_ms)
            .field("idle_debounce_ms", &self.idle_debounce_ms)
            .field("high_water_bytes", &self.high_water_bytes)
            .finish_non_exhaustive()
    }
}

impl PtyBridgeOptions {
    /// Defaults, over the scheduler the manager is already using.
    #[must_use]
    pub fn new(timers: Arc<dyn Timers>) -> Self {
        Self {
            ring_bytes: None,
            ring_max_age_ms: None,
            ring_now: None,
            coalesce_ms: DEFAULT_PTY_COALESCE_MS,
            idle_debounce_ms: DEFAULT_PTY_IDLE_DEBOUNCE_MS,
            high_water_bytes: DEFAULT_PTY_HIGH_WATER_BYTES,
            subscriber_limit_bytes: DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES,
            max_pause_ms: DEFAULT_PTY_MAX_PAUSE_MS,
            timers,
            now: Arc::new(|| {
                cadre_daemon_support::timestamps::format_utc_millis(time::UtcDateTime::now())
            }),
            on_activity: None,
        }
    }
}

/// Something to hand out once the bridge lock is gone. See the module header.
enum Delivery {
    /// The event is boxed because it is by far the largest thing in this enum, and every other
    /// variant would otherwise be padded up to its size — on a queue that holds one entry per
    /// subscriber per frame.
    Text(EventSender, Box<DaemonEvent>),
    Binary(BinarySender, Box<BinaryFrameHeader>, Vec<u8>),
    Activity(Box<DaemonEvent>),
    Pause,
    Resume,
}

struct BridgeState {
    ring: PtyRing,
    /// Insertion-ordered, for the reason [`crate::state::OrderedMap`] is: the fan-out order is the
    /// order connections attached, and a hash map would make it arbitrary between runs.
    subscribers: Vec<(String, PtySubscriber)>,
    disposed: bool,
    /// Chunks received since the last flush. Never in the ring — see the module header.
    pending: VecDeque<Vec<u8>>,
    pending_bytes: usize,
    /// Cancels the open coalescing window, or `None` when none is open.
    close_window: Option<Cancel>,
    /// Cancels the pending idle transition. Its presence means "bytes arrived recently".
    cancel_idle: Option<Cancel>,
    idle: bool,
    paused: bool,
    /// Poll ticks accumulated in the current pause, in milliseconds. Reset on pause and on resume.
    paused_for_ms: u64,
    cancel_pressure_poll: Option<Cancel>,
    /// Cursor-position queries **each connection** has been handed and not yet answered, in the
    /// insertion order `subscribers` uses. See [`PtyBridge::admit_cursor_reports`].
    cursor_requests: Vec<(String, u32)>,
    /// Zeroes [`Self::cursor_requests`] when the licence lapses, or `None` when none is outstanding.
    cancel_cursor_expiry: Option<Cancel>,
    /// The partial query the previous PTY read ended in, at most three bytes. See
    /// [`super::partial_cursor_request`].
    cursor_scan_tail: Vec<u8>,
    out: Vec<Delivery>,
}

pub struct PtyBridge {
    /// A handle to itself, for the timer callbacks.
    ///
    /// `Weak` and not `Arc`: a bridge's own coalescing window must not be the reason its binding
    /// stays alive after the manager has dropped it. Minted by `Arc::new_cyclic`, which is safe
    /// here only because nothing upgrades it during construction — the byte-stream subscription is
    /// registered *after* the `Arc` exists, for exactly that reason.
    me: Weak<Self>,
    /// What this bridge is a terminal *of*, kinded. See [`PtyTarget`]: it decides the `type` of
    /// every message, the field the id goes in, and whether a binary frame carries a `sessionId`.
    target: PtyTarget,
    channel: Arc<dyn PtyChannel>,
    state: Mutex<BridgeState>,
    /// Dropped on dispose, which unsubscribes. Held in an `Option` because construction registers it
    /// *after* the `Arc` exists — a listener minted inside `Arc::new_cyclic` cannot upgrade until the
    /// closure returns, so bytes written in that window would be silently lost.
    subscription: Mutex<Option<crate::adapter::PtySubscription>>,
    coalesce_ms: u64,
    idle_debounce_ms: u64,
    high_water_bytes: u64,
    subscriber_limit_bytes: u64,
    max_pause_ms: u64,
    timers: Arc<dyn Timers>,
    now: Arc<dyn Fn() -> String + Send + Sync>,
    on_activity: Option<Arc<dyn Fn(DaemonEvent) + Send + Sync>>,
    /// The runtime a timer must be scheduled on.
    ///
    /// Captured at construction, which happens on the manager's task, because scheduling happens on
    /// the **PTY reader thread**: `on_data` opens the coalescing window, and `tokio::spawn` from a
    /// plain OS thread panics with "there is no reactor running". Entering the captured handle around
    /// each `schedule` call is the smallest fix that leaves `Timers` an injected seam — a hand-driven
    /// scheduler in a test needs no runtime and gets none.
    runtime: Option<tokio::runtime::Handle>,
}

impl std::fmt::Debug for PtyBridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtyBridge")
            .field("target", &self.target)
            .field("subscribers", &self.subscriber_count())
            .field("paused", &self.paused_for_pressure())
            .finish_non_exhaustive()
    }
}

impl PtyBridge {
    /// Build a bridge over `channel` for `target`.
    ///
    /// `target` accepts a bare session id as well as a [`PtyTarget`], exactly as the TypeScript's
    /// constructor does and for the same reason: every caller in this crate names an agent binding,
    /// and rewriting them all would be churn that hides the one thing that matters — a *shell* must
    /// arrive kinded and can never be spelled as a bare id.
    #[must_use]
    pub fn new(
        target: impl Into<PtyTarget>,
        channel: Arc<dyn PtyChannel>,
        options: PtyBridgeOptions,
    ) -> Arc<Self> {
        let ring = PtyRing::new(PtyRingOptions {
            limit_bytes: options
                .ring_bytes
                .unwrap_or(super::ring::DEFAULT_PTY_RING_BYTES),
            max_age_ms: options.ring_max_age_ms,
            ..PtyRingOptions::default()
        });
        let ring = match options.ring_now {
            Some(now) => PtyRing::new(PtyRingOptions {
                limit_bytes: options
                    .ring_bytes
                    .unwrap_or(super::ring::DEFAULT_PTY_RING_BYTES),
                max_age_ms: options.ring_max_age_ms,
                now,
            }),
            None => ring,
        };
        let target = target.into();
        let bridge = Arc::new_cyclic(|me: &Weak<Self>| Self {
            me: me.clone(),
            target,
            channel: Arc::clone(&channel),
            state: Mutex::new(BridgeState {
                ring,
                subscribers: Vec::new(),
                disposed: false,
                pending: VecDeque::new(),
                pending_bytes: 0,
                close_window: None,
                cancel_idle: None,
                idle: true,
                paused: false,
                paused_for_ms: 0,
                cancel_pressure_poll: None,
                cursor_requests: Vec::new(),
                cancel_cursor_expiry: None,
                cursor_scan_tail: Vec::new(),
                out: Vec::new(),
            }),
            subscription: Mutex::new(None),
            coalesce_ms: options.coalesce_ms,
            idle_debounce_ms: options.idle_debounce_ms,
            high_water_bytes: options.high_water_bytes,
            subscriber_limit_bytes: options.subscriber_limit_bytes,
            max_pause_ms: options.max_pause_ms,
            timers: options.timers,
            now: options.now,
            on_activity: options.on_activity,
            runtime: tokio::runtime::Handle::try_current().ok(),
        });
        let weak: Weak<Self> = Arc::downgrade(&bridge);
        let subscription = channel.on_data(Box::new(move |chunk| {
            if let Some(bridge) = weak.upgrade() {
                bridge.on_data(chunk);
            }
        }));
        *bridge.subscription.lock().unwrap() = Some(subscription);
        bridge
    }

    // ------------------------------------------------------------- accessors

    #[must_use]
    pub fn target(&self) -> &PtyTarget {
        &self.target
    }

    #[must_use]
    pub fn cols(&self) -> i64 {
        self.channel
            .cols()
            .filter(|c| *c > 0)
            .unwrap_or(FALLBACK_COLS)
    }

    #[must_use]
    pub fn rows(&self) -> i64 {
        self.channel
            .rows()
            .filter(|r| *r > 0)
            .unwrap_or(FALLBACK_ROWS)
    }

    /// The PTY child's pid, so the daemon can record the process it owns (§2.2).
    #[must_use]
    pub fn pid(&self) -> i64 {
        self.channel.pid()
    }

    #[must_use]
    pub fn subscriber_count(&self) -> usize {
        self.state.lock().unwrap().subscribers.len()
    }

    /// Whether the PTY is currently paused for backpressure. Exposed for tests and diagnostics.
    #[must_use]
    pub fn paused_for_pressure(&self) -> bool {
        self.state.lock().unwrap().paused
    }

    /// Bytes the ring is still holding.
    ///
    /// Exposed because "the ring was cleared" is otherwise a statement about this process's heap that
    /// nothing above can check — and for a shell that statement is a requirement (spec §7), not an
    /// implementation detail.
    #[must_use]
    pub fn retained_bytes(&self) -> usize {
        self.state.lock().unwrap().ring.bytes_retained()
    }

    /// The current edge state, for replay to a connection that just attached.
    #[must_use]
    pub fn activity(&self) -> DaemonEvent {
        let idle = self.state.lock().unwrap().idle;
        self.activity_msg(idle)
    }

    fn activity_msg(&self, idle: bool) -> DaemonEvent {
        match &self.target {
            PtyTarget::Agent { session_id } => DaemonEvent::PtyActivity(PtyActivity {
                r#type: PtyActivity::TYPE.to_string(),
                session_id: session_id.clone(),
                idle,
            }),
            PtyTarget::Shell { terminal_id } => DaemonEvent::ShellActivity(ShellActivity {
                r#type: ShellActivity::TYPE.to_string(),
                terminal_id: terminal_id.clone(),
                idle,
            }),
        }
    }

    // -------------------------------------------------------------- the wire

    /// Subscribe a connection and hand it the snapshot.
    ///
    /// **The flush is load-bearing, and its position is the whole invariant.** A pending batch is not
    /// in the ring, so a snapshot taken with one outstanding would show a screen missing the most
    /// recent bytes — every other viewer has already seen them — and the joiner would then receive
    /// them as a delta on top of a screen that was stale by exactly that much. Flushing first puts
    /// them in the ring and delivers them to the subscribers that exist *now*; the snapshot then
    /// contains them, and this connection, added afterwards, receives them exactly once. Reversing
    /// any two of the three steps produces either a stale screen or a double delivery.
    pub fn attach(&self, connection_id: &str, subscriber: PtySubscriber) {
        let out = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            self.flush(&mut state);
            self.push_snapshot(&mut state, connection_id, &subscriber);
            // The current activity state, immediately and per-connection: the signal is
            // edge-triggered, so a viewer that attached mid-burst would otherwise render "idle"
            // until the burst ended. Not folded into the snapshot — see `PtyActivity`.
            let idle = state.idle;
            state.out.push(Delivery::Text(
                Arc::clone(&subscriber.send),
                Box::new(self.activity_msg(idle)),
            ));
            set_subscriber(&mut state.subscribers, connection_id, subscriber);
            std::mem::take(&mut state.out)
        };
        self.deliver(out);
    }

    pub fn detach(&self, connection_id: &str) {
        let out = {
            let mut state = self.state.lock().unwrap();
            state.subscribers.retain(|(id, _)| id != connection_id);
            // A terminal that is gone answers nothing, so its unanswered questions go with it.
            self.forget_cursor_requests(&mut state, connection_id);
            // One fewer place for pressure to hide: the departing connection may have been the only
            // one over the high-water mark, and nothing else would re-check until the next chunk.
            if state.paused {
                self.apply_pressure(&mut state);
            }
            std::mem::take(&mut state.out)
        };
        self.deliver(out);
    }

    /// The screen as a text message. Deliberately does **not** flush: the two callers that must
    /// (attach, and the post-resize broadcast) do it themselves, and a refused `pty.resize` answers
    /// with the screen as it is rather than forcing a frame out of the coalescer.
    ///
    /// A caller that *does* need the pending batch in the answer asks for it — see
    /// [`Self::flush_pending`].
    ///
    /// **Credits nobody**, unlike [`Self::snapshot_for`]: this is the accessor a shell uses, and a
    /// shell arbitrates no turn, so there is no lease for a replayed query to bypass. Handing this
    /// screen to a *session* viewer wants the other one.
    pub fn snapshot(&self) -> DaemonEvent {
        let mut state = self.state.lock().unwrap();
        let screen = state.ring.snapshot();
        self.snapshot_msg(&screen)
    }

    /// [`Self::snapshot`], for a screen that is about to be handed to one connection.
    ///
    /// The difference is the licence: this screen may still contain the `ESC[6n` the child wrote, and
    /// the emulator that renders it will answer. Two methods rather than a flag because the
    /// distinction is *who the screen is for*, and a caller that has no connection to name genuinely
    /// has nobody to credit.
    pub fn snapshot_for(&self, connection_id: &str) -> DaemonEvent {
        let mut state = self.state.lock().unwrap();
        let screen = state.ring.snapshot();
        self.license_replayed_queries(&mut state, connection_id, &screen.bytes);
        self.snapshot_msg(&screen)
    }

    /// Send whatever the coalescing window is holding, now.
    ///
    /// Public because [`Self::attach`] and [`Self::broadcast_snapshot`] are not the only two callers
    /// that need the ring current: `cadre_shell::ShellBytes::snapshot` reads the screen and
    /// broadcasts it after a resize, and a batch still in the window is not in the ring — so that
    /// snapshot would be stale by exactly those bytes and every viewer would render one frame behind
    /// until the delta landed on top of it.
    ///
    /// **Not folded into [`Self::snapshot`]**, which was the obvious alternative and is wrong for
    /// the agent path: `pty.resize` answers a *refusal* with `snapshot()`, and forcing a frame out
    /// of the coalescer to answer a request that changed nothing would make the reply itself move
    /// the stream on. Two methods, one for each question.
    ///
    /// The double-delivery hazard the module header names is not reopened: `flush` puts the batch in
    /// the ring *and* delivers it to the subscribers that exist now, so a snapshot taken afterwards
    /// repeats a screen they have already seen rather than adding bytes they have not.
    pub fn flush_pending(&self) {
        let out = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            self.flush(&mut state);
            std::mem::take(&mut state.out)
        };
        self.deliver(out);
    }

    /// The snapshot as a binary frame: the screen in the payload, its geometry in the header.
    ///
    /// The **largest single frame in the channel** — a whole ring-load where an output frame is one
    /// redraw — so it is where base64's third costs most. Rides the *same* `requestId` as the deltas,
    /// because it is the head of the same stream: `seq` continues into the frames that follow.
    #[must_use]
    /// Credits nobody, for [`Self::snapshot`]'s reason: it names no connection to credit.
    pub fn snapshot_frame(&self) -> (BinaryFrameHeader, Vec<u8>) {
        let snapshot = self.state.lock().unwrap().ring.snapshot();
        let header = self.snapshot_header(snapshot.seq, snapshot.truncated);
        (header, snapshot.bytes)
    }

    /// Hand **every** subscriber a fresh screen, in the encoding each of them negotiated.
    ///
    /// Exists for one caller: a resize. The geometry lives in the snapshot and nowhere else on this
    /// channel, so a viewer that is not the one who resized has no way to learn the screen changed
    /// shape — it would go on letterboxing against the old grid and drawing the new bytes into it.
    ///
    /// The flush is the same invariant [`Self::attach`] depends on and for the same reason: a batch
    /// held by the coalescing window is not in the ring, so a snapshot taken with one outstanding
    /// would be stale by exactly those bytes and every subscriber would then receive them again as
    /// the delta that follows.
    pub fn broadcast_snapshot(&self) {
        let out = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            self.flush(&mut state);
            let subscribers: Vec<(String, PtySubscriber)> = state.subscribers.clone();
            for (connection_id, subscriber) in &subscribers {
                self.push_snapshot(&mut state, connection_id, subscriber);
            }
            std::mem::take(&mut state.out)
        };
        self.deliver(out);
    }

    /// Write keystrokes to the PTY master. The caller has already decided this writer may.
    pub fn write(&self, data: &[u8]) {
        if self.state.lock().unwrap().disposed {
            return;
        }
        self.channel.write(data);
    }

    /// "Was **this connection** asked for `count` cursor positions?" — and if so, spend them.
    ///
    /// # Why this lives on the bridge
    ///
    /// The query travels **out** (`ESC[6n` in the PTY's output, on the reader thread) and the answer
    /// comes **back** (`pty.input`, on a command task). Those are different directions through
    /// different code, and this type is the one object that sits on both: [`Self::on_data`] reads
    /// every byte the child writes and [`Self::write`] carries every byte a client sends. Put in
    /// [`crate::SessionManager`] the state would have to be fed by a channel that exists only to
    /// copy output the bridge already has; put in the client it would be unenforceable, since §7.2
    /// R3 is a daemon rule precisely because a client's word about its own keystrokes is worth
    /// nothing.
    ///
    /// It is **not** a layering violation of "the bridge does not decide who may write" (see the
    /// module header). This records a fact about the byte stream and answers a question about it.
    /// The manager still decides: it asks, and it is the one that claims the turn or refuses.
    ///
    /// # Per connection, and that is not bookkeeping neatness
    ///
    /// One query fanned out to three terminal views produces **three** answers, because each
    /// emulator answers the copy it was handed. A single shared count would credit that query once
    /// and let two of the three claim the turn — issue #295 surviving for everybody except whoever
    /// opened the terminal first, which is the ordinary case in a tool built for several people
    /// watching one session. So the ledger is keyed by connection and credited per *delivery*: the
    /// live fan-out credits every subscriber the frame went to, and a snapshot credits the one
    /// connection it was built for.
    ///
    /// It closes two other things at the same time. A connection that never subscribed to the byte
    /// stream was never asked anything, so its cursor report is unsolicited by construction. And one
    /// participant can no longer spend another's licence — an answer forged by a second writer buys
    /// nothing that was not already theirs, which is what lets the role check and the turn claim stay
    /// in one lock acquisition (see [`crate::SessionManager::pty_input`]).
    ///
    /// # Exactly one answer per question
    ///
    /// A count, decremented. Two queries admit two answers; one query admits one, and a **second,
    /// unrequested answer finds nothing left and is ordinary input** — it claims the turn like any
    /// keystroke, which is the point rather than a shortcoming: with no question outstanding, `CSI
    /// 1;2R` is far likelier to be the modified F3 it also spells.
    ///
    /// **All or nothing per chunk**, on the same principle as the whole-chunk classification: a
    /// chunk carrying three answers to two questions is input in its entirety, and spends nothing,
    /// so the question that *was* asked is still there for the answer that really answers it.
    #[must_use]
    pub fn admit_cursor_reports(&self, connection_id: &str, count: u32) -> bool {
        if count == 0 {
            return true;
        }
        let mut state = self.state.lock().unwrap();
        let Some(slot) = state
            .cursor_requests
            .iter_mut()
            .find(|(id, _)| id == connection_id)
        else {
            return false;
        };
        if slot.1 < count {
            return false;
        }
        slot.1 -= count;
        state
            .cursor_requests
            .retain(|(_, outstanding)| *outstanding > 0);
        if state.cursor_requests.is_empty() {
            cancel(&mut state.cancel_cursor_expiry);
        }
        true
    }

    /// Change the terminal's size, if this one has a size to change.
    ///
    /// Answers whether it did, rather than assuming: a channel is free not to offer `resize` (a fake,
    /// a replay), and a caller asking is told no rather than believing a resize happened and
    /// broadcasting a geometry nothing moved to.
    pub fn resize(&self, cols: i64, rows: i64) -> bool {
        if self.state.lock().unwrap().disposed {
            return false;
        }
        self.channel.resize(cols, rows)
    }

    /// Forget the retained bytes, keeping the subscribers and the sequence numbering (spec §7).
    pub fn clear_ring(&self) {
        self.state.lock().unwrap().ring.clear();
    }

    pub fn dispose(&self) {
        let out = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            // Before the flag, so the flush is not refused by its own guard: a batch held by the
            // window when the CLI exits is usually the most important output of the session — the
            // error it died of, or the last frame of the TUI — and swallowing it would make the
            // coalescer lose data the un-batched path delivered.
            self.flush(&mut state);
            state.disposed = true;
            cancel(&mut state.close_window);
            cancel(&mut state.cancel_idle);
            cancel(&mut state.cancel_pressure_poll);
            // A question a dead terminal asked licenses nothing: the child that would have read the
            // answer is gone, so an incoming CPR is a keystroke or it is nothing.
            cancel(&mut state.cancel_cursor_expiry);
            state.cursor_requests.clear();
            // A terminal that is gone is not working. Without this, a client that saw `idle: false`
            // would animate a spinner for a session that has ended and nothing would contradict it.
            if !state.idle {
                state.idle = true;
                state
                    .out
                    .push(Delivery::Activity(Box::new(self.activity_msg(true))));
            }
            if state.paused {
                state.paused = false;
                state.out.push(Delivery::Resume);
            }
            state.subscribers.clear();
            std::mem::take(&mut state.out)
        };
        // Dropping the subscription unsubscribes. Outside the lock, because the channel takes its
        // own listener lock and a PTY read in flight is holding it while calling back into `on_data`
        // — which wants the lock we would still be holding.
        let subscription = self.subscription.lock().unwrap().take();
        drop(subscription);
        self.deliver(out);
    }

    // --------------------------------------------------------- the data path

    fn on_data(&self, chunk: &[u8]) {
        let out = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            // An empty write is not output: it would consume a sequence number, cost a ring entry
            // that no byte cap can reclaim, and put an empty frame on every subscriber's wire.
            if chunk.is_empty() {
                return;
            }
            self.note_cursor_requests(&mut state, chunk);
            self.mark_busy(&mut state);
            if state.close_window.is_none() {
                // Nothing is in flight: send now and open the window behind it. This is what keeps
                // the coalescer free — an isolated write (a keystroke echo, a one-line answer) is
                // never delayed, and batching only engages once output is already flowing.
                self.emit(&mut state, chunk.to_vec());
                self.open_window(&mut state);
            } else {
                state.pending.push_back(chunk.to_vec());
                state.pending_bytes += chunk.len();
                if state.pending_bytes >= MAX_PENDING_BATCH_BYTES {
                    self.flush(&mut state);
                }
            }
            std::mem::take(&mut state.out)
        };
        self.deliver(out);
    }

    /// Count the cursor-position queries this output chunk carries, so the answers can be told from
    /// keystrokes when they come back. See [`Self::admit_cursor_reports`].
    ///
    /// Runs on every chunk the child writes, which is why it is a four-byte substring count and not
    /// a parse. The carried tail is what makes it whole-stream rather than per-read: a PTY read
    /// splits wherever the OS pipe filled, and a query cut in half by one would otherwise go unseen
    /// and its answer would claim the lease — the defect back, intermittently.
    fn note_cursor_requests(&self, state: &mut BridgeState, chunk: &[u8]) {
        let mut scan = std::mem::take(&mut state.cursor_scan_tail);
        scan.extend_from_slice(chunk);
        let found = super::count_cursor_requests(&scan);
        state.cursor_scan_tail = super::partial_cursor_request(&scan).to_vec();
        if found == 0 {
            return;
        }
        // Every subscriber this chunk is about to reach — and only those. A connection that is not
        // watching the byte stream is not being asked anything, and one that attaches afterwards is
        // asked by its *snapshot* instead ([`Self::license_replayed_queries`]), which is why the two
        // paths cannot double-credit the same viewer: `attach` adds the subscriber after taking the
        // screen.
        let watching: Vec<String> = state.subscribers.iter().map(|(id, _)| id.clone()).collect();
        for connection_id in watching {
            self.license(state, &connection_id, found);
        }
    }

    /// A snapshot **re-asks** every question its bytes still contain, so it licenses the answers.
    ///
    /// A snapshot is "every retained byte since the last full-screen clear", so an `ESC[6n` the child
    /// wrote after that boundary is *in* it — and the daemon then hands that query to a joining
    /// viewer, whose emulator answers it exactly as it would a live one. Without this the viewer's
    /// answer would take the turn lease, which is #295 for everybody who opens the terminal after the
    /// query went past.
    fn license_replayed_queries(
        &self,
        state: &mut BridgeState,
        connection_id: &str,
        screen: &[u8],
    ) {
        self.license(state, connection_id, super::count_cursor_requests(screen));
    }

    /// Add `found` licences to one connection's ledger and restart the clock, capped. Shared so the
    /// cap and the expiry cannot come apart between the live path and the replayed one.
    fn license(&self, state: &mut BridgeState, connection_id: &str, found: u32) {
        if found == 0 {
            return;
        }
        match state
            .cursor_requests
            .iter_mut()
            .find(|(id, _)| id == connection_id)
        {
            Some(slot) => {
                slot.1 = slot
                    .1
                    .saturating_add(found)
                    .min(MAX_OUTSTANDING_CURSOR_REQUESTS)
            }
            None => state.cursor_requests.push((
                connection_id.to_string(),
                found.min(MAX_OUTSTANDING_CURSOR_REQUESTS),
            )),
        }
        self.arm_cursor_expiry(state);
    }

    /// Forget a connection's outstanding questions — it is not there to answer them any more.
    fn forget_cursor_requests(&self, state: &mut BridgeState, connection_id: &str) {
        state.cursor_requests.retain(|(id, _)| id != connection_id);
        if state.cursor_requests.is_empty() {
            cancel(&mut state.cancel_cursor_expiry);
        }
    }

    /// Start the licence's clock over. See [`CURSOR_REQUEST_TTL_MS`].
    ///
    /// One timer for the whole count rather than one per query, re-armed by each new query: an
    /// answer is fungible against any outstanding question, so per-query deadlines would buy
    /// precision the correlation cannot use — and would put an allocation per query on the reader
    /// thread. The visible consequence is that a TUI which keeps asking keeps its unanswered
    /// licences alive, which is the right way round: a program repeatedly asking where the cursor is
    /// makes an incoming CPR *more* likely to be its answer, not less — and a TUI polling that fast
    /// has a fresh question outstanding at every instant anyway, so a per-licence deadline would
    /// swallow the same modified-F3 press.
    ///
    /// **There is no generation guard, and the omission is deliberate.** `Cancel` stops a callback
    /// that has not started; one already past that point runs anyway and clears a ledger that was
    /// re-credited in between. That costs the *fix* — an answer then claims the turn, which is what
    /// every answer did before #295 — and can never grant a licence, so the race resolves in the
    /// safe direction. It is also the convention every other timer in this type already follows
    /// (`cancel_idle`, `close_window`, `cancel_pressure_poll` are all re-armed the same way), and
    /// those resolve the *unsafe* direction: a stale idle callback announces a quiet terminal that
    /// is working. Fixing this one alone would be machinery on the least harmful of the four.
    fn arm_cursor_expiry(&self, state: &mut BridgeState) {
        cancel(&mut state.cancel_cursor_expiry);
        let me: Weak<Self> = self.weak();
        state.cancel_cursor_expiry = Some(self.schedule(CURSOR_REQUEST_TTL_MS, move || {
            let Some(bridge) = me.upgrade() else { return };
            // Nothing is delivered here, so the lock is held to the end of the callback rather than
            // through an outbox — the module header's rule is about deliveries, and this has none.
            let mut state = bridge.state.lock().unwrap();
            state.cancel_cursor_expiry = None;
            state.cursor_requests.clear();
        }));
    }

    fn open_window(&self, state: &mut BridgeState) {
        if self.coalesce_ms == 0 {
            return;
        }
        let me: Weak<Self> = self.weak();
        state.close_window = Some(self.schedule(self.coalesce_ms, move || {
            let Some(bridge) = me.upgrade() else { return };
            let out = {
                let mut state = bridge.state.lock().unwrap();
                state.close_window = None;
                if state.pending.is_empty() {
                    // quiet: the next chunk goes out immediately
                    return;
                }
                bridge.flush(&mut state);
                // still flowing: keep the batch rate at one frame per window
                bridge.open_window(&mut state);
                std::mem::take(&mut state.out)
            };
            bridge.deliver(out);
        }));
    }

    /// Send everything accumulated as **one** chunk, or do nothing.
    ///
    /// Concatenating before [`PtyRing::append`] rather than appending each chunk is what keeps `seq`
    /// contiguous: a batch that consumed N sequence numbers and shipped one frame would look to every
    /// client like N-1 dropped frames, and `seq` is exactly how a client decides it must re-attach.
    fn flush(&self, state: &mut BridgeState) {
        if state.pending.is_empty() {
            return;
        }
        let mut batch = Vec::with_capacity(state.pending_bytes);
        while let Some(part) = state.pending.pop_front() {
            batch.extend_from_slice(&part);
        }
        state.pending_bytes = 0;
        self.emit(state, batch);
    }

    /// Append to the ring and fan out, in the encoding each subscriber negotiated.
    fn emit(&self, state: &mut BridgeState, bytes: Vec<u8>) {
        let seq = state.ring.append(&bytes);
        // Both built lazily: a fan-out that is all-binary must not pay for base64, which is the
        // entire point of the byte path, and one that is all-text must not build a frame nobody
        // reads.
        let mut text: Option<DaemonEvent> = None;
        let mut header: Option<BinaryFrameHeader> = None;
        let listed: Vec<(String, PtySubscriber)> = state.subscribers.clone();
        for (connection_id, subscriber) in listed {
            let buffered = backlog_of(&subscriber);
            if buffered > self.subscriber_limit_bytes {
                self.cut_loose(state, &connection_id, &subscriber, buffered);
                continue;
            }
            match &subscriber.send_binary {
                Some(send_binary) => {
                    let frame = header.get_or_insert_with(|| self.output_header(seq));
                    state.out.push(Delivery::Binary(
                        Arc::clone(send_binary),
                        Box::new(frame.clone()),
                        bytes.clone(),
                    ));
                }
                None => {
                    let msg = text.get_or_insert_with(|| self.output_msg(seq, &bytes));
                    state.out.push(Delivery::Text(
                        Arc::clone(&subscriber.send),
                        Box::new(msg.clone()),
                    ));
                }
            }
        }
        self.apply_pressure(state);
    }

    fn push_snapshot(
        &self,
        state: &mut BridgeState,
        connection_id: &str,
        subscriber: &PtySubscriber,
    ) {
        let snapshot = state.ring.snapshot();
        self.license_replayed_queries(state, connection_id, &snapshot.bytes);
        match &subscriber.send_binary {
            None => {
                let msg = self.snapshot_msg(&snapshot);
                state
                    .out
                    .push(Delivery::Text(Arc::clone(&subscriber.send), Box::new(msg)));
            }
            Some(send_binary) => {
                let header = self.snapshot_header(snapshot.seq, snapshot.truncated);
                state.out.push(Delivery::Binary(
                    Arc::clone(send_binary),
                    Box::new(header),
                    snapshot.bytes,
                ));
            }
        }
    }

    // ------------------------------------------------ the four kinded builders
    //
    // Every outbound shape is built here and nowhere else, so the target decides all of them
    // together. Spread across their call sites, the *binary* pair is where they would drift: a
    // `shell.`-typed frame that kept a `sessionId` is refused by `BinaryFrameHeader`'s own schema
    // and dropped by the decoder at the far end, which is a terminal that renders nothing with
    // nothing logged anywhere.

    fn output_msg(&self, seq: i64, bytes: &[u8]) -> DaemonEvent {
        match &self.target {
            PtyTarget::Agent { session_id } => DaemonEvent::PtyOutput(PtyOutput {
                r#type: PtyOutput::TYPE.to_string(),
                session_id: session_id.clone(),
                seq,
                data_b64: b64(bytes),
            }),
            PtyTarget::Shell { terminal_id } => DaemonEvent::ShellOutput(ShellOutput {
                r#type: ShellOutput::TYPE.to_string(),
                terminal_id: terminal_id.clone(),
                seq,
                data_b64: b64(bytes),
            }),
        }
    }

    fn snapshot_msg(&self, snapshot: &super::PtySnapshotBytes) -> DaemonEvent {
        match &self.target {
            PtyTarget::Agent { session_id } => DaemonEvent::PtySnapshot(PtySnapshot {
                r#type: PtySnapshot::TYPE.to_string(),
                session_id: session_id.clone(),
                cols: self.cols(),
                rows: self.rows(),
                seq: snapshot.seq,
                data_b64: b64(&snapshot.bytes),
                truncated: snapshot.truncated,
            }),
            PtyTarget::Shell { terminal_id } => DaemonEvent::ShellSnapshot(ShellSnapshot {
                r#type: ShellSnapshot::TYPE.to_string(),
                terminal_id: terminal_id.clone(),
                cols: self.cols(),
                rows: self.rows(),
                seq: snapshot.seq,
                data_b64: b64(&snapshot.bytes),
                truncated: snapshot.truncated,
            }),
        }
    }

    /// **Bound to the target it was negotiated for** (spec §3). A shell frame carries no `sessionId`
    /// at all: that field is the relay's routing scope, so a shell borrowing one would be a
    /// sessionless stream routed by somebody else's session membership.
    fn output_header(&self, seq: i64) -> BinaryFrameHeader {
        BinaryFrameHeader {
            r#type: match self.target {
                PtyTarget::Agent { .. } => PTY_OUTPUT_BINARY_TYPE,
                PtyTarget::Shell { .. } => SHELL_OUTPUT_BINARY_TYPE,
            }
            .to_string(),
            request_id: self.target.stream_request_id(),
            session_id: self.session_id_for_frame(),
            seq: Some(seq),
            cols: None,
            rows: None,
            truncated: None,
            content_type: None,
            error: None,
            r#final: None,
            machine_id: None,
        }
    }

    /// The snapshot frame: the screen in the payload, its geometry in the header. Rides the *same*
    /// `requestId` as the deltas, because it is the head of the same stream.
    fn snapshot_header(&self, seq: i64, truncated: bool) -> BinaryFrameHeader {
        BinaryFrameHeader {
            r#type: match self.target {
                PtyTarget::Agent { .. } => PTY_SNAPSHOT_BINARY_TYPE,
                PtyTarget::Shell { .. } => SHELL_SNAPSHOT_BINARY_TYPE,
            }
            .to_string(),
            request_id: self.target.stream_request_id(),
            session_id: self.session_id_for_frame(),
            seq: Some(seq),
            cols: Some(self.cols()),
            rows: Some(self.rows()),
            truncated: truncated.then_some(true),
            content_type: None,
            error: None,
            r#final: None,
            machine_id: None,
        }
    }

    /// `None` for a shell, and that is a protocol rule rather than an omission — see
    /// [`Self::output_header`].
    fn session_id_for_frame(&self) -> Option<String> {
        match &self.target {
            PtyTarget::Agent { session_id } => Some(session_id.clone()),
            PtyTarget::Shell { .. } => None,
        }
    }

    // ------------------------------------------------------------- pressure

    /// Pause or resume the PTY according to the worst subscriber's backlog.
    ///
    /// Read from the *maximum* rather than the sum: the question is whether any one consumer is
    /// falling behind, and summing would pause a binding with ten healthy viewers for the same reason
    /// it pauses one with a stuck one.
    fn apply_pressure(&self, state: &mut BridgeState) {
        if state.disposed {
            return;
        }
        let worst = state
            .subscribers
            .iter()
            .map(|(_, s)| backlog_of(s))
            .max()
            .unwrap_or(0);
        if !state.paused {
            if worst <= self.high_water_bytes {
                return;
            }
            // A channel with no `pause` cannot be paused; say so by staying unpaused rather than by
            // recording a pause that never happened, or this would poll forever.
            if !self.channel.can_pause() {
                return;
            }
            state.paused = true;
            state.paused_for_ms = 0;
            state.out.push(Delivery::Pause);
            self.poll_pressure(state);
            return;
        }
        if worst > self.resume_bytes() {
            return;
        }
        state.paused = false;
        state.paused_for_ms = 0;
        cancel(&mut state.cancel_pressure_poll);
        state.out.push(Delivery::Resume);
    }

    /// Backlog a subscriber must fall under before the PTY is un-paused. See [`RESUME_FRACTION`].
    fn resume_bytes(&self) -> u64 {
        self.high_water_bytes / RESUME_FRACTION
    }

    /// While paused, nothing arrives to re-check the backlog — so the check has to come from a timer.
    ///
    /// This loop exists only for as long as the pause does. Without it a pause is permanent:
    /// `on_data` is the only other caller of `apply_pressure`, and pausing is precisely what stops
    /// it.
    ///
    /// **It is also where the pause is bounded, and that is not a refinement of the byte limit but
    /// the case the byte limit cannot reach.** A connection stalled *between* the two thresholds —
    /// over the high-water mark, under the per-subscriber ceiling — is never re-measured against the
    /// ceiling, because the ceiling is checked while emitting a frame and pausing is precisely what
    /// stops frames being emitted.
    fn poll_pressure(&self, state: &mut BridgeState) {
        let me: Weak<Self> = self.weak();
        state.cancel_pressure_poll = Some(self.schedule(PRESSURE_POLL_MS, move || {
            let Some(bridge) = me.upgrade() else { return };
            let out = {
                let mut state = bridge.state.lock().unwrap();
                state.cancel_pressure_poll = None;
                if !state.paused || state.disposed {
                    return;
                }
                state.paused_for_ms += PRESSURE_POLL_MS;
                if state.paused_for_ms >= bridge.max_pause_ms {
                    bridge.cut_laggards(&mut state);
                }
                bridge.apply_pressure(&mut state);
                if state.paused {
                    bridge.poll_pressure(&mut state);
                }
                std::mem::take(&mut state.out)
            };
            bridge.deliver(out);
        }));
    }

    /// End the subscription of every connection still behind, so the pause can. Counted in poll ticks
    /// rather than from a clock: the loop is the only thing running while paused, so its own period
    /// is the most accurate measure of the pause available.
    fn cut_laggards(&self, state: &mut BridgeState) {
        let limit = self.resume_bytes();
        let listed: Vec<(String, PtySubscriber)> = state.subscribers.clone();
        for (connection_id, subscriber) in listed {
            let buffered = backlog_of(&subscriber);
            if buffered > limit {
                self.cut_loose(state, &connection_id, &subscriber, buffered);
            }
        }
    }

    /// End one subscription that has stopped draining, and say why.
    ///
    /// The error goes through the connection's own reply channel, which is backed up — so it lands
    /// when the socket drains, which is exactly when the client can act on it. Nothing else is torn
    /// down: the connection's chat channel, presence and turn lease are untouched, because a slow
    /// link is not a reason to eject somebody from a session.
    fn cut_loose(
        &self,
        state: &mut BridgeState,
        connection_id: &str,
        subscriber: &PtySubscriber,
        buffered: u64,
    ) {
        state.subscribers.retain(|(id, _)| id != connection_id);
        // Its subscription is over, so nothing further will be handed to it to answer.
        self.forget_cursor_requests(state, connection_id);
        let message = format!(
            "terminal subscription dropped: this connection is {buffered} bytes behind. \
             Re-attach to resync from a fresh snapshot."
        );
        // A shell says so on its **own** channel. Routing it through `session.event` would mean
        // inventing a session id for a terminal that has none, and every consumer of that stream
        // would then have to know that some of its session ids are not sessions.
        let event = match &self.target {
            PtyTarget::Agent { session_id } => DaemonEvent::SessionEvent(SessionEvent {
                vendor_timestamp: None,
                r#type: SessionEvent::TYPE.to_string(),
                session_id: session_id.clone(),
                // #149 bridge C8. `OUT_OF_BAND_SEQ`, not 0: this refusal never enters the replay
                // ring, so claiming position 0 asserts a place in the session's numbered stream
                // that it does not hold — and 0 is a real position, belonging to the session's
                // first event. Two consumers read the number rather than ignoring it:
                // `cadre_protocol::acp::project` drops an out-of-band event on sight, so a `0` here
                // is projected into an ACP peer's `session/update` stream as though it had been in
                // the transcript; and a client that tracks `seq` to detect gaps sees the stream go
                // backwards. Every other per-connection refusal (see `state.rs`) already uses it.
                seq: OUT_OF_BAND_SEQ,
                ts: (self.now)(),
                event: SessionEventEvent {
                    kind: EventKind::Error,
                    data: Some(json!({ "message": message })),
                },
                request_id: None,
            }),
            PtyTarget::Shell { terminal_id } => DaemonEvent::ShellError(ShellError {
                r#type: ShellError::TYPE.to_string(),
                terminal_id: Some(terminal_id.clone()),
                // No request correlates with a stream nobody requested — `shell.attach` carries no
                // `requestId` and the bytes keep coming long after it.
                request_id: None,
                message,
            }),
        };
        state.out.push(Delivery::Text(
            Arc::clone(&subscriber.send),
            Box::new(event),
        ));
    }

    // -------------------------------------------------------------- activity

    /// Note that bytes arrived, and report the *edge* if this is one.
    ///
    /// Driven by arrival rather than by `flush`, so the "working" edge is not delayed by the
    /// coalescing window: the two paces are independent and the activity signal is the one a human is
    /// watching. Re-arming the debounce on every chunk is what makes the idle edge trailing.
    fn mark_busy(&self, state: &mut BridgeState) {
        cancel(&mut state.cancel_idle);
        if state.idle {
            state.idle = false;
            state
                .out
                .push(Delivery::Activity(Box::new(self.activity_msg(false))));
        }
        self.arm_idle(state);
    }

    /// Arm the trailing idle edge, or re-arm it if output is still being held.
    ///
    /// The pending check is what keeps the two paces from contradicting each other. They are
    /// configured independently, and a coalescing window longer than the debounce would otherwise
    /// announce `idle` while a batch was still sitting in `pending` — so a client would be told the
    /// terminal went quiet and *then* receive its output, which is the one statement this signal must
    /// never make. "Idle" means nothing left to deliver, not merely nothing new arriving.
    fn arm_idle(&self, state: &mut BridgeState) {
        let me: Weak<Self> = self.weak();
        state.cancel_idle = Some(self.schedule(self.idle_debounce_ms, move || {
            let Some(bridge) = me.upgrade() else { return };
            let out = {
                let mut state = bridge.state.lock().unwrap();
                state.cancel_idle = None;
                if state.disposed || state.idle {
                    return;
                }
                if !state.pending.is_empty() {
                    bridge.arm_idle(&mut state);
                    return;
                }
                state.idle = true;
                state
                    .out
                    .push(Delivery::Activity(Box::new(bridge.activity_msg(true))));
                std::mem::take(&mut state.out)
            };
            bridge.deliver(out);
        }));
    }

    // ------------------------------------------------------------- plumbing

    fn weak(&self) -> Weak<Self> {
        self.me.clone()
    }

    /// Schedule a callback on the injected scheduler, inside the captured runtime. See
    /// [`Self::runtime`].
    fn schedule(&self, ms: u64, cb: impl FnOnce() + Send + 'static) -> Cancel {
        let _guard = self.runtime.as_ref().map(tokio::runtime::Handle::enter);
        self.timers
            .schedule(Duration::from_millis(ms), Box::new(cb))
    }

    fn deliver(&self, out: Vec<Delivery>) {
        for item in out {
            match item {
                Delivery::Text(send, event) => send(*event),
                Delivery::Binary(send, header, payload) => send(*header, payload),
                Delivery::Activity(activity) => {
                    if let Some(on_activity) = &self.on_activity {
                        on_activity(*activity);
                    }
                }
                Delivery::Pause => {
                    self.channel.pause();
                }
                Delivery::Resume => {
                    self.channel.resume();
                }
            }
        }
    }
}

fn set_subscriber(
    subscribers: &mut Vec<(String, PtySubscriber)>,
    connection_id: &str,
    subscriber: PtySubscriber,
) {
    match subscribers.iter_mut().find(|(id, _)| id == connection_id) {
        Some(slot) => slot.1 = subscriber,
        None => subscribers.push((connection_id.to_string(), subscriber)),
    }
}

/// One subscriber's backlog, or 0 when it cannot say.
///
/// 0 rather than "infinite", so a connection that does not report its buffer costs itself
/// backpressure rather than its subscription — the same verdict the TypeScript reaches through a
/// `try/catch` it needs and this does not.
fn backlog_of(subscriber: &PtySubscriber) -> u64 {
    subscriber
        .buffered_bytes
        .as_ref()
        .map_or(0, |probe| probe())
}

fn cancel(slot: &mut Option<Cancel>) {
    if let Some(cancel) = slot.take() {
        cancel();
    }
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(test)]
#[path = "bridge_tests.rs"]
mod tests;
