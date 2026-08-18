//! `packages/daemon/src/pty/bridge.test.ts`.
//!
//! In `src/` and included by `bridge.rs` for the reason [`crate::session_tests`] is included by
//! `session.rs`: the pacing, the pressure poll and the pending batch are internal, and widening the
//! API so an integration test could reach them would make the tests the reason for the surface.
//!
//! **The shell half of `bridge.test.ts` is here too**, at the bottom: [`PtyTarget`] is the kinded
//! target the TypeScript has, so the one thing that half fences — that a shell message carries a
//! `terminalId` and a shell *frame* carries no `sessionId` at all — is a property of this type
//! rather than of a translation somewhere above it.

use super::*;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

const ESC: &str = "\u{1b}";

// -------------------------------------------------------------------- harness

/// Deterministic timers: nothing here depends on wall-clock scheduling.
///
/// [`crate::testing::ManualTimers`] fires everything armed at once, which cannot express "advance
/// 199 ms of a 200 ms pause bound" — and that assertion is the whole point of the bound. So this is
/// the TypeScript's own `fakeClock`, with the one property that matters reproduced exactly: a
/// callback schedules the next timer from inside `advance`, so no lock is held while one runs.
#[derive(Default)]
struct FakeClock {
    inner: Mutex<ClockState>,
}

#[derive(Default)]
struct ClockState {
    now: u64,
    timers: Vec<Timer>,
}

struct Timer {
    at: u64,
    cb: Option<Box<dyn FnOnce() + Send>>,
    dead: Arc<Mutex<bool>>,
}

impl FakeClock {
    fn advance(&self, ms: u64) {
        let target = self.inner.lock().unwrap().now + ms;
        loop {
            let due = {
                let mut state = self.inner.lock().unwrap();
                let mut best: Option<(usize, u64)> = None;
                for (index, timer) in state.timers.iter().enumerate() {
                    if timer.cb.is_none() || *timer.dead.lock().unwrap() || timer.at > target {
                        continue;
                    }
                    if best.is_none_or(|(_, best_at)| timer.at < best_at) {
                        best = Some((index, timer.at));
                    }
                }
                match best {
                    None => None,
                    Some((index, at)) => {
                        state.now = at;
                        state.timers[index].cb.take()
                    }
                }
            };
            let Some(cb) = due else { break };
            cb();
        }
        self.inner.lock().unwrap().now = target;
    }
}

impl Timers for FakeClock {
    fn schedule(&self, delay: Duration, cb: Box<dyn FnOnce() + Send>) -> Cancel {
        let dead = Arc::new(Mutex::new(false));
        let mut state = self.inner.lock().unwrap();
        let at = state.now + delay.as_millis() as u64;
        state.timers.push(Timer { at, cb: Some(cb), dead: Arc::clone(&dead) });
        Arc::new(move || {
            *dead.lock().unwrap() = true;
        })
    }
}

type Listener = Arc<dyn Fn(&[u8]) + Send + Sync>;
type Listeners = Mutex<Vec<(u64, Listener)>>;

#[derive(Default)]
struct FakeChannel {
    listeners: Arc<Listeners>,
    next_id: AtomicI64,
    pauses: AtomicUsize,
    resumes: AtomicUsize,
    pausable: bool,
    resizable: bool,
    cols: AtomicI64,
    rows: AtomicI64,
    written: Mutex<Vec<u8>>,
}

impl FakeChannel {
    fn new(pausable: bool, resizable: bool) -> Arc<Self> {
        Arc::new(Self {
            pausable,
            resizable,
            cols: AtomicI64::new(80),
            rows: AtomicI64::new(24),
            ..Self::default()
        })
    }

    fn emit(&self, text: &str) {
        let listeners: Vec<Listener> =
            self.listeners.lock().unwrap().iter().map(|(_, l)| Arc::clone(l)).collect();
        for listener in listeners {
            listener(text.as_bytes());
        }
    }

    fn listener_count(&self) -> usize {
        self.listeners.lock().unwrap().len()
    }
}

impl PtyChannel for FakeChannel {
    fn cols(&self) -> Option<i64> {
        Some(self.cols.load(Ordering::SeqCst))
    }
    fn rows(&self) -> Option<i64> {
        Some(self.rows.load(Ordering::SeqCst))
    }
    fn pid(&self) -> i64 {
        7
    }
    fn on_data(
        &self,
        listener: crate::adapter::PtyDataListener,
    ) -> crate::adapter::PtySubscription {
        let id = u64::try_from(self.next_id.fetch_add(1, Ordering::SeqCst)).unwrap_or(0);
        self.listeners.lock().unwrap().push((id, Arc::from(listener)));
        // A real canceller that removes exactly this entry. An inert one would make
        // `drops_every_subscriber_on_dispose_...` pass for the wrong reason.
        let listeners = Arc::clone(&self.listeners);
        crate::adapter::PtySubscription::new(move || {
            listeners.lock().unwrap().retain(|(other, _)| *other != id);
        })
    }
    fn write(&self, data: &[u8]) {
        self.written.lock().unwrap().extend_from_slice(data);
    }
    fn can_pause(&self) -> bool {
        self.pausable
    }
    fn pause(&self) -> bool {
        self.pauses.fetch_add(1, Ordering::SeqCst);
        self.pausable
    }
    fn resume(&self) -> bool {
        self.resumes.fetch_add(1, Ordering::SeqCst);
        self.pausable
    }
    fn resize(&self, cols: i64, rows: i64) -> bool {
        if !self.resizable {
            return false;
        }
        self.cols.store(cols, Ordering::SeqCst);
        self.rows.store(rows, Ordering::SeqCst);
        true
    }
}

/// A connection's inbox, and the backlog it reports.
#[derive(Default)]
struct Sink {
    frames: Mutex<Vec<DaemonEvent>>,
    binary: Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>,
    backlog: Arc<AtomicI64>,
}

impl Sink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn subscriber(self: &Arc<Self>, binary: bool, reports_backlog: bool) -> PtySubscriber {
        let frames = Arc::clone(self);
        let bin = Arc::clone(self);
        let backlog = Arc::clone(&self.backlog);
        PtySubscriber {
            send: Arc::new(move |event| frames.frames.lock().unwrap().push(event)),
            send_binary: binary.then(|| {
                Arc::new(move |header: BinaryFrameHeader, payload: Vec<u8>| {
                    bin.binary.lock().unwrap().push((header, payload));
                }) as BinarySender
            }),
            buffered_bytes: reports_backlog.then(|| {
                Arc::new(move || u64::try_from(backlog.load(Ordering::SeqCst)).unwrap_or(0))
                    as BacklogProbe
            }),
        }
    }

    fn behind(&self, bytes: i64) {
        self.backlog.store(bytes, Ordering::SeqCst);
    }

    fn outputs(&self) -> Vec<(i64, String)> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::PtyOutput(o) => Some((o.seq, from_b64(&o.data_b64))),
                _ => None,
            })
            .collect()
    }

    fn snapshots(&self) -> Vec<PtySnapshot> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::PtySnapshot(s) => Some(s.clone()),
                _ => None,
            })
            .collect()
    }

    fn errors(&self) -> Vec<String> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionEvent(s) if s.event.kind == EventKind::Error => Some(
                    s.event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("message"))
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                ),
                _ => None,
            })
            .collect()
    }

    /// The `seq` each error event claims. Its own accessor because `errors()` reads the message and
    /// the position is a separate assertion — see
    /// `stamps_a_cut_loose_refusal_out_of_band_rather_than_at_position_zero`.
    fn error_seqs(&self) -> Vec<i64> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionEvent(s) if s.event.kind == EventKind::Error => Some(s.seq),
                _ => None,
            })
            .collect()
    }

    fn types(&self) -> Vec<String> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .map(|e| match e {
                DaemonEvent::PtySnapshot(_) => "pty.snapshot",
                DaemonEvent::PtyOutput(_) => "pty.output",
                DaemonEvent::PtyActivity(_) => "pty.activity",
                DaemonEvent::SessionEvent(_) => "session.event",
                DaemonEvent::ShellSnapshot(_) => "shell.snapshot",
                DaemonEvent::ShellOutput(_) => "shell.output",
                DaemonEvent::ShellActivity(_) => "shell.activity",
                DaemonEvent::ShellError(_) => "shell.error",
                _ => "other",
            })
            .map(str::to_string)
            .collect()
    }

    /// Every frame's *addressing*, as `(kind, id)` — the pair the kinded target decides.
    ///
    /// Read out of the message rather than asserted field by field, because the defect this fences
    /// is a message going out under the wrong spelling *and* the wrong id together.
    fn addressing(&self) -> Vec<(String, String)> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::PtySnapshot(s) => Some(("pty.snapshot", s.session_id.clone())),
                DaemonEvent::PtyOutput(o) => Some(("pty.output", o.session_id.clone())),
                DaemonEvent::PtyActivity(a) => Some(("pty.activity", a.session_id.clone())),
                DaemonEvent::ShellSnapshot(s) => Some(("shell.snapshot", s.terminal_id.clone())),
                DaemonEvent::ShellOutput(o) => Some(("shell.output", o.terminal_id.clone())),
                DaemonEvent::ShellActivity(a) => Some(("shell.activity", a.terminal_id.clone())),
                DaemonEvent::ShellError(e) => {
                    Some(("shell.error", e.terminal_id.clone().unwrap_or_default()))
                }
                _ => None,
            })
            .map(|(kind, id)| (kind.to_string(), id))
            .collect()
    }
}

fn from_b64(data: &str) -> String {
    use base64::Engine as _;
    String::from_utf8_lossy(
        &base64::engine::general_purpose::STANDARD.decode(data).expect("valid base64"),
    )
    .into_owned()
}

struct Harness {
    bridge: Arc<PtyBridge>,
    channel: Arc<FakeChannel>,
    clock: Arc<FakeClock>,
    broadcast: Arc<Mutex<Vec<bool>>>,
}

struct Opts {
    /// Agent by default, because that is what every test here but the shell block drives.
    target: PtyTarget,
    coalesce_ms: Option<u64>,
    idle_debounce_ms: Option<u64>,
    high_water_bytes: Option<u64>,
    subscriber_limit_bytes: Option<u64>,
    max_pause_ms: Option<u64>,
    ring_bytes: Option<usize>,
    pausable: bool,
    resizable: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Self {
            target: PtyTarget::agent("s-1"),
            coalesce_ms: None,
            idle_debounce_ms: None,
            high_water_bytes: None,
            subscriber_limit_bytes: None,
            max_pause_ms: None,
            ring_bytes: None,
            pausable: true,
            resizable: true,
        }
    }
}

fn harness(opts: Opts) -> Harness {
    let clock = Arc::new(FakeClock::default());
    let channel = FakeChannel::new(opts.pausable, opts.resizable);
    let broadcast = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&broadcast);
    let mut options = PtyBridgeOptions::new(Arc::clone(&clock) as Arc<dyn Timers>);
    options.now = Arc::new(|| "T".to_string());
    // The broadcast edge is kinded too, so the harness reads `idle` out of whichever spelling this
    // bridge's target produces rather than assuming the agent one.
    options.on_activity = Some(Arc::new(move |activity: DaemonEvent| {
        seen.lock().unwrap().push(match activity {
            DaemonEvent::PtyActivity(a) => a.idle,
            DaemonEvent::ShellActivity(a) => a.idle,
            other => panic!("a bridge broadcast something that is not an activity edge: {other:?}"),
        });
    }));
    if let Some(ms) = opts.coalesce_ms {
        options.coalesce_ms = ms;
    }
    if let Some(ms) = opts.idle_debounce_ms {
        options.idle_debounce_ms = ms;
    }
    if let Some(bytes) = opts.high_water_bytes {
        options.high_water_bytes = bytes;
    }
    if let Some(bytes) = opts.subscriber_limit_bytes {
        options.subscriber_limit_bytes = bytes;
    }
    if let Some(ms) = opts.max_pause_ms {
        options.max_pause_ms = ms;
    }
    options.ring_bytes = opts.ring_bytes;
    let bridge = PtyBridge::new(opts.target, Arc::clone(&channel) as Arc<dyn PtyChannel>, options);
    Harness { bridge, channel, clock, broadcast }
}

// ------------------------------------ pty.output is paced, not emitted per read

#[test]
fn sends_the_first_chunk_immediately_and_coalesces_the_burst_behind_it_into_one_frame() {
    // A busy TUI's redraw arrives as however many reads the pipe split it into. One frame per read
    // is what the coalescer exists to stop; delaying the *first* one would be a latency regression.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("first");
    h.channel.emit("a");
    h.channel.emit("b");
    h.channel.emit("c");
    assert_eq!(sink.outputs(), vec![(0, "first".to_string())]);
    h.clock.advance(DEFAULT_PTY_COALESCE_MS);
    assert_eq!(
        sink.outputs(),
        vec![(0, "first".to_string()), (1, "abc".to_string())],
        "the burst behind the first chunk must arrive as one frame"
    );
}

#[test]
fn spends_one_sequence_number_per_frame_so_a_batch_is_not_seen_as_dropped_frames() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("1");
    for chunk in ["2", "3", "4", "5"] {
        h.channel.emit(chunk);
    }
    h.clock.advance(DEFAULT_PTY_COALESCE_MS); // flushes "2345", and re-opens the window behind it
    h.clock.advance(DEFAULT_PTY_COALESCE_MS); // nothing pending, so the window closes
    h.channel.emit("6");
    assert_eq!(
        sink.outputs(),
        vec![(0, "1".into()), (1, "2345".into()), (2, "6".into())],
        "a batch that consumed N seqs would look like N-1 dropped frames to every client"
    );
}

#[test]
fn keeps_batching_for_as_long_as_output_keeps_flowing_at_one_frame_per_window() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("x"); // immediate, opens the window
    for _ in 0..3 {
        h.channel.emit("a");
        h.channel.emit("b");
        h.clock.advance(DEFAULT_PTY_COALESCE_MS);
    }
    assert_eq!(
        sink.outputs(),
        vec![(0, "x".into()), (1, "ab".into()), (2, "ab".into()), (3, "ab".into())]
    );
}

#[test]
fn goes_back_to_immediate_delivery_once_the_terminal_has_been_quiet_for_a_window() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("one");
    h.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    h.channel.emit("two");
    assert_eq!(sink.outputs(), vec![(0, "one".into()), (1, "two".into())]);
}

#[test]
fn flushes_on_size_when_the_windows_timer_cannot_run() {
    // The window bounds the batch while timers run on time. Under a runtime whose workers are all
    // busy it does not, and the pending list would grow for as long as that lasted.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("open the window");
    let block = "x".repeat(MAX_PENDING_BATCH_BYTES / 4);
    for _ in 0..4 {
        h.channel.emit(&block);
    }
    // No `advance`: the timer never ran, and the batch went out on its size alone.
    assert_eq!(sink.outputs().len(), 2);
    assert_eq!(sink.outputs()[1].1.len(), MAX_PENDING_BATCH_BYTES);
}

#[test]
fn ignores_an_empty_write_instead_of_spending_a_sequence_number_on_it() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("");
    h.channel.emit("real");
    assert_eq!(sink.outputs(), vec![(0, "real".into())]);
}

// -------------------------------------------------- the double-delivery hazard

#[test]
fn delivers_pending_bytes_to_a_mid_burst_joiner_exactly_once_snapshot_first() {
    let h = harness(Opts::default());
    let first = Sink::new();
    h.bridge.attach("first", first.subscriber(false, false));
    h.channel.emit("A");
    h.channel.emit("PENDING");
    let joiner = Sink::new();
    h.bridge.attach("joiner", joiner.subscriber(false, false));
    // The joiner's screen contains the held bytes...
    let snapshot = joiner.snapshots().pop().expect("a snapshot");
    assert_eq!(from_b64(&snapshot.data_b64), "APENDING");
    // ...and it does not also receive them as a delta.
    assert_eq!(joiner.outputs(), vec![]);
    // The subscriber that already existed got them once, as the flush.
    assert_eq!(first.outputs(), vec![(0, "A".into()), (1, "PENDING".into())]);
    // And the next delta continues from the snapshot's seq with no gap.
    h.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    h.channel.emit("next");
    assert_eq!(joiner.outputs(), vec![(snapshot.seq + 1, "next".into())]);
}

#[test]
fn does_not_swallow_the_last_output_when_the_session_ends_inside_a_window() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("goodbye");
    h.channel.emit(" cruel world");
    h.bridge.dispose();
    assert_eq!(
        sink.outputs(),
        vec![(0, "goodbye".into()), (1, " cruel world".into())],
        "a batch held by the window when the CLI exits is usually the most important output"
    );
}

// ------------------------------------------------------ pty.activity is an edge

#[test]
fn reports_busy_on_the_first_byte_after_quiet_and_idle_after_the_debounce() {
    let h = harness(Opts { idle_debounce_ms: Some(100), ..Opts::default() });
    h.channel.emit("working");
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false]);
    h.clock.advance(99);
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false]);
    h.clock.advance(1);
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
}

#[test]
fn costs_nothing_at_typing_speed_one_edge_for_a_hundred_chunks() {
    let h = harness(Opts { idle_debounce_ms: Some(100), ..Opts::default() });
    for _ in 0..100 {
        h.channel.emit("x");
    }
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false]);
}

#[test]
fn re_arms_the_debounce_on_every_chunk_so_a_slow_spinner_never_flaps() {
    let h = harness(Opts { idle_debounce_ms: Some(100), ..Opts::default() });
    for _ in 0..5 {
        h.channel.emit(".");
        h.clock.advance(80);
    }
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false]);
    h.clock.advance(100);
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
}

#[test]
fn never_says_idle_while_output_is_still_being_held_for_a_window() {
    // The two paces are configured independently, and a coalescing window longer than the debounce
    // would otherwise announce `idle` while a batch was still pending — so a client would be told
    // the terminal went quiet and *then* receive its output.
    let h = harness(Opts {
        coalesce_ms: Some(400),
        idle_debounce_ms: Some(100),
        ..Opts::default()
    });
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("first");
    h.channel.emit("held");
    h.clock.advance(300);
    assert_eq!(
        *h.broadcast.lock().unwrap(),
        vec![false],
        "idle was announced while a batch was still pending"
    );
    h.clock.advance(200);
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
    assert_eq!(sink.outputs().len(), 2);
}

#[test]
fn says_idle_when_the_terminal_is_gone_so_no_client_animates_a_dead_session() {
    let h = harness(Opts { idle_debounce_ms: Some(10_000), ..Opts::default() });
    h.channel.emit("working");
    h.bridge.dispose();
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
}

#[test]
fn emits_no_idle_transition_on_dispose_when_it_was_already_idle() {
    let h = harness(Opts { idle_debounce_ms: Some(10), ..Opts::default() });
    h.channel.emit("working");
    h.clock.advance(10);
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
    h.bridge.dispose();
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false, true]);
}

#[test]
fn tells_a_mid_burst_joiner_the_current_state_instead_of_leaving_it_to_assume_idle() {
    let h = harness(Opts { idle_debounce_ms: Some(10_000), ..Opts::default() });
    h.channel.emit("already working");
    let sink = Sink::new();
    h.bridge.attach("late", sink.subscriber(false, false));
    assert_eq!(sink.types(), vec!["pty.snapshot", "pty.activity"]);
    let DaemonEvent::PtyActivity(activity) = h.bridge.activity() else {
        panic!("an agent binding's edge is a pty.activity")
    };
    assert!(!activity.idle);
}

// ----------------------------------------------------------------- backpressure

#[test]
fn pauses_the_pty_when_a_subscriber_falls_past_the_high_water_mark() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    h.channel.emit("fine");
    assert_eq!(h.channel.pauses.load(Ordering::SeqCst), 0);
    slow.behind(1001);
    h.channel.emit("now behind");
    // Pressure is read when a frame is actually sent, so it lands with the flush at the end of the
    // window rather than on arrival — at most one window late, which is 8 ms.
    h.clock.advance(DEFAULT_PTY_COALESCE_MS);
    assert_eq!(h.channel.pauses.load(Ordering::SeqCst), 1);
    assert!(h.bridge.paused_for_pressure());
    h.bridge.dispose();
}

#[test]
fn resumes_from_a_timer_because_a_paused_channel_delivers_nothing_to_re_check_on() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    assert!(h.bridge.paused_for_pressure());
    slow.behind(0);
    h.clock.advance(100);
    assert_eq!(h.channel.resumes.load(Ordering::SeqCst), 1);
    assert!(!h.bridge.paused_for_pressure());
    h.bridge.dispose();
}

#[test]
fn keeps_the_pause_until_the_backlog_is_well_clear_rather_than_flipping_per_frame() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    slow.behind(900); // under the high-water mark, but not under the resume mark
    h.clock.advance(100);
    assert!(h.bridge.paused_for_pressure());
    assert_eq!(h.channel.resumes.load(Ordering::SeqCst), 0);
    slow.behind(100); // under high_water / 8
    h.clock.advance(100);
    assert!(!h.bridge.paused_for_pressure());
    h.bridge.dispose();
}

#[test]
fn reads_pressure_from_the_worst_subscriber_not_from_their_sum() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let a = Sink::new();
    let b = Sink::new();
    h.bridge.attach("a", a.subscriber(false, true));
    h.bridge.attach("b", b.subscriber(false, true));
    a.behind(600);
    b.behind(600); // 1200 summed, but nobody is actually behind
    h.channel.emit("x");
    assert_eq!(h.channel.pauses.load(Ordering::SeqCst), 0);
    h.bridge.dispose();
}

#[test]
fn resumes_when_the_connection_that_was_holding_it_back_detaches() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    assert!(h.bridge.paused_for_pressure());
    h.bridge.detach("slow");
    assert!(!h.bridge.paused_for_pressure());
    assert_eq!(h.channel.resumes.load(Ordering::SeqCst), 1);
    h.bridge.dispose();
}

#[test]
fn does_not_claim_to_have_paused_a_channel_that_cannot_be_paused() {
    // A recorded pause that never happened would leave the poll loop running forever, waiting to
    // resume something that was never stopped.
    let h = harness(Opts { high_water_bytes: Some(1000), pausable: false, ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    assert!(!h.bridge.paused_for_pressure());
    assert_eq!(h.channel.pauses.load(Ordering::SeqCst), 0);
    h.bridge.dispose();
}

#[test]
fn cuts_one_hopeless_subscriber_loose_instead_of_letting_it_pace_everyone_else() {
    let h = harness(Opts {
        high_water_bytes: Some(1000),
        subscriber_limit_bytes: Some(4000),
        ..Opts::default()
    });
    let stuck = Sink::new();
    let healthy = Sink::new();
    h.bridge.attach("stuck", stuck.subscriber(false, true));
    h.bridge.attach("healthy", healthy.subscriber(false, true));
    stuck.behind(4001);
    h.channel.emit("first");
    h.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    h.channel.emit("second");
    assert_eq!(h.bridge.subscriber_count(), 1);
    // Told why, on its own channel, so it can re-attach and resync from a fresh snapshot. **Bytes
    // are never silently dropped**: a hole in this stream is permanent, so the subscription goes
    // and says so instead.
    assert!(
        stuck
            .errors()
            .join("")
            .contains("terminal subscription dropped: this connection is 4001 bytes behind"),
        "a dropped subscription must say so on the wire: {:?}",
        stuck.errors()
    );
    assert_eq!(stuck.outputs(), vec![]);
    // And the other viewer keeps its stream at full rate.
    assert_eq!(healthy.outputs(), vec![(0, "first".into()), (1, "second".into())]);
    h.bridge.dispose();
}

/// #149 bridge C8 — a cut-loose refusal is not at position 0, because position 0 is taken.
///
/// The refusal is per-connection and never enters the replay ring, so it has no place in the
/// session's numbered stream. Claiming `0` claims the place of the session's *first* event, and two
/// consumers read the number rather than ignoring it: `cadre_protocol::acp::project` drops an
/// out-of-band event on sight, so a `0` here reaches an ACP peer's `session/update` stream as though
/// it had been in the transcript; and a client tracking `seq` for gaps sees the stream go backwards.
///
/// Asserted against the healthy subscriber's own frames in the same run, which is what makes the
/// number meaningful: `0` is a real position that a real `pty.output` is occupying right here.
#[test]
fn stamps_a_cut_loose_refusal_out_of_band_rather_than_at_position_zero() {
    let h = harness(Opts {
        high_water_bytes: Some(1000),
        subscriber_limit_bytes: Some(4000),
        ..Opts::default()
    });
    let stuck = Sink::new();
    let healthy = Sink::new();
    h.bridge.attach("stuck", stuck.subscriber(false, true));
    h.bridge.attach("healthy", healthy.subscriber(false, true));
    stuck.behind(4001);
    h.channel.emit("first");
    h.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    h.channel.emit("second");
    assert_eq!(h.bridge.subscriber_count(), 1, "the stuck subscriber was cut loose");
    assert_eq!(
        stuck.error_seqs(),
        vec![crate::state::OUT_OF_BAND_SEQ],
        "a refusal outside the replay ring must not claim a position inside it"
    );
    assert_eq!(
        healthy.outputs().first().map(|(seq, _)| *seq),
        Some(0),
        "position 0 belongs to the first real frame, which is why the refusal cannot have it"
    );
    h.bridge.dispose();
}

#[test]
fn ends_the_pause_by_cutting_whoever_is_behind_even_below_the_per_subscriber_ceiling() {
    // The hole the byte ceiling cannot close: it is evaluated when a frame is sent, and a pause is
    // exactly the absence of frames.
    let h = harness(Opts {
        high_water_bytes: Some(1000),
        subscriber_limit_bytes: Some(1_000_000),
        max_pause_ms: Some(200),
        ..Opts::default()
    });
    let stuck = Sink::new();
    let healthy = Sink::new();
    h.bridge.attach("stuck", stuck.subscriber(false, true));
    h.bridge.attach("healthy", healthy.subscriber(false, true));
    stuck.behind(5000); // over high water, nowhere near the 1 MB ceiling
    h.channel.emit("behind");
    assert!(h.bridge.paused_for_pressure());
    h.clock.advance(199);
    assert!(h.bridge.paused_for_pressure(), "still waiting for it to drain");
    h.clock.advance(1);
    assert!(!h.bridge.paused_for_pressure());
    assert_eq!(h.channel.resumes.load(Ordering::SeqCst), 1);
    assert_eq!(h.bridge.subscriber_count(), 1);
    assert!(stuck.errors().join("").contains("terminal subscription dropped"));
    // The viewer that was keeping up is not collateral damage.
    assert_eq!(healthy.errors(), Vec::<String>::new());
    h.bridge.dispose();
}

#[test]
fn does_not_cut_a_subscriber_that_drained_inside_the_pause_window() {
    let h = harness(Opts {
        high_water_bytes: Some(1000),
        max_pause_ms: Some(200),
        ..Opts::default()
    });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    slow.behind(0);
    h.clock.advance(1000);
    assert!(!h.bridge.paused_for_pressure());
    assert_eq!(h.bridge.subscriber_count(), 1);
    assert_eq!(slow.errors(), Vec::<String>::new());
    h.bridge.dispose();
}

#[test]
fn never_pauses_for_a_subscriber_that_cannot_report_its_backlog() {
    // The policy the TypeScript's `try/catch` encodes, expressed here as the meaning of an absent
    // probe: a connection that will not say how far behind it is costs itself backpressure, never
    // its subscription. This is the relay path.
    let h = harness(Opts { high_water_bytes: Some(1), ..Opts::default() });
    let blind = Sink::new();
    blind.behind(1_000_000);
    h.bridge.attach("blind", blind.subscriber(false, false));
    h.channel.emit("a lot of output");
    assert_eq!(h.channel.pauses.load(Ordering::SeqCst), 0);
    assert_eq!(h.bridge.subscriber_count(), 1);
    h.bridge.dispose();
}

// ------------------------------------------------------ the negotiated encoding

#[test]
fn sends_a_binary_frame_and_no_base64_to_a_subscriber_with_a_byte_path() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(true, false));
    h.channel.emit("hello terminal");
    let binary = sink.binary.lock().unwrap();
    // The snapshot and then the output, on one requestId and one seq space.
    assert_eq!(binary.len(), 2);
    assert_eq!(binary[0].0.r#type, PTY_SNAPSHOT_BINARY_TYPE);
    assert_eq!(binary[0].0.request_id, "pty:s-1");
    assert_eq!(binary[0].0.cols, Some(80));
    assert_eq!(binary[1].0.r#type, PTY_OUTPUT_BINARY_TYPE);
    assert_eq!(binary[1].0.request_id, "pty:s-1");
    assert_eq!(binary[1].0.seq, Some(0));
    assert_eq!(String::from_utf8_lossy(&binary[1].1), "hello terminal");
    // Nothing on the text path — paying for both is exactly what the byte path avoids.
    assert_eq!(sink.outputs(), vec![]);
    assert_eq!(sink.snapshots(), vec![]);
}

#[test]
fn serves_a_mixed_fan_out_from_one_batch_same_bytes_same_seq_two_encodings() {
    let h = harness(Opts::default());
    let bytes = Sink::new();
    let text = Sink::new();
    h.bridge.attach("bytes", bytes.subscriber(true, false));
    h.bridge.attach("text", text.subscriber(false, false));
    h.channel.emit("shared");
    assert_eq!(text.outputs(), vec![(0, "shared".into())]);
    let binary = bytes.binary.lock().unwrap();
    let last = binary.last().expect("an output frame");
    assert_eq!(last.0.seq, Some(0));
    assert_eq!(String::from_utf8_lossy(&last.1), "shared");
}

#[test]
fn carries_truncated_in_the_header_and_omits_it_when_the_screen_is_exact() {
    let exact = harness(Opts { ring_bytes: Some(1024), ..Opts::default() });
    exact.channel.emit("short");
    assert_eq!(exact.bridge.snapshot_frame().0.truncated, None);

    let tiny = harness(Opts { ring_bytes: Some(8), ..Opts::default() });
    tiny.channel.emit("a much longer screen than the ring can hold");
    tiny.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    tiny.channel.emit("and the newest write on top of it");
    assert_eq!(tiny.bridge.snapshot_frame().0.truncated, Some(true));
}
// ------------------------------------------ the outstanding cursor query (#295)
//
// The correlation this bridge exists to make possible: `CSI 1;2R` is a cursor report *and* modified
// F3, so the only thing that tells them apart is whether the child asked *this viewer*. The question
// is visible here, on the output side, and nowhere else in the process.

#[test]
fn admits_one_cursor_report_per_query_the_child_actually_asked() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    // Nothing asked yet: an answer is a keystroke as far as this bridge is concerned.
    assert!(!h.bridge.admit_cursor_reports("v", 1));

    h.channel.emit(&format!("{ESC}[6n"));

    assert!(h.bridge.admit_cursor_reports("v", 1), "the child asked and the answer was refused");
    // **Exactly one.** The second answer has no question behind it, so it is input again — which is
    // what makes a genuine modified-F3 press still claim the turn.
    assert!(!h.bridge.admit_cursor_reports("v", 1));
}

#[test]
fn credits_every_viewer_the_query_was_fanned_out_to() {
    // One query, two terminal views, **two** answers: each emulator answers the copy it was handed.
    // A single shared count would credit that query once and let the second viewer's answer take the
    // turn lease — #295 surviving for everybody but whoever opened the terminal first, which in a
    // tool built for several people watching one session is the ordinary case.
    let h = harness(Opts::default());
    let a = Sink::new();
    let b = Sink::new();
    h.bridge.attach("a", a.subscriber(false, false));
    h.bridge.attach("b", b.subscriber(false, false));

    h.channel.emit(&format!("{ESC}[6n"));

    assert!(h.bridge.admit_cursor_reports("a", 1));
    assert!(h.bridge.admit_cursor_reports("b", 1), "the second viewer would have taken the lease");
    assert!(!h.bridge.admit_cursor_reports("a", 1));
}

#[test]
fn a_connection_that_never_subscribed_was_never_asked_anything() {
    // The query goes to the byte stream, so a connection that is not reading it cannot have been
    // asked — and its cursor report is unsolicited by construction rather than by policy.
    let h = harness(Opts::default());
    let watcher = Sink::new();
    h.bridge.attach("watching", watcher.subscriber(false, false));

    h.channel.emit(&format!("{ESC}[6n"));

    assert!(!h.bridge.admit_cursor_reports("never-attached", 1));
    assert!(h.bridge.admit_cursor_reports("watching", 1));
}

#[test]
fn admits_two_answers_only_when_two_questions_were_asked() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("drawing{ESC}[6n more{ESC}[6n"));

    // All or nothing per chunk, and a chunk claiming more answers than there are questions spends
    // nothing — so the questions are still there for the answers that really answer them.
    assert!(!h.bridge.admit_cursor_reports("v", 3));
    assert!(h.bridge.admit_cursor_reports("v", 2));
    assert!(!h.bridge.admit_cursor_reports("v", 1));
}

#[test]
fn sees_a_query_split_across_two_pty_reads() {
    // A read ends wherever the OS pipe filled. Missing the query would put the defect back
    // intermittently, which is worse than putting it back at all.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("redraw{ESC}["));
    h.channel.emit("6n");

    assert!(h.bridge.admit_cursor_reports("v", 1));
}

#[test]
fn does_not_take_a_neighbouring_query_for_a_cursor_one() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    // DECXCPR (`CSI ? 6 n`) is a different question whose reply carries a `?` this daemon refuses
    // outright, and `CSI 16 n` asks about the printer. Neither licenses a cursor report.
    h.channel.emit(&format!("{ESC}[?6n{ESC}[16n"));

    assert!(!h.bridge.admit_cursor_reports("v", 1));
}

#[test]
fn lets_an_unanswered_query_lapse_rather_than_licensing_a_keypress_forever() {
    // The bound that matters: an emulator that never answers must not disarm modified F3 for the
    // life of the session.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("{ESC}[6n"));

    h.clock.advance(CURSOR_REQUEST_TTL_MS - 1);
    assert!(h.bridge.admit_cursor_reports("v", 1), "the licence lapsed a millisecond early");

    h.channel.emit(&format!("{ESC}[6n"));
    h.clock.advance(CURSOR_REQUEST_TTL_MS);
    assert!(!h.bridge.admit_cursor_reports("v", 1), "an expired query still licensed an answer");
}

#[test]
fn a_later_query_starts_the_clock_over_for_everything_outstanding() {
    // One timer for the whole ledger, re-armed by each new question. Stated as a test because it is
    // the visible consequence of that choice: a TUI that keeps asking keeps its licences alive.
    // Harmless where it shows — a program asking repeatedly makes an incoming CPR *more* likely to be
    // its answer, and a TUI polling that fast has a fresh question outstanding anyway.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("{ESC}[6n"));
    h.clock.advance(CURSOR_REQUEST_TTL_MS - 1);
    h.channel.emit(&format!("{ESC}[6n"));
    h.clock.advance(CURSOR_REQUEST_TTL_MS - 1);

    assert!(h.bridge.admit_cursor_reports("v", 2));
}

#[test]
fn caps_what_a_chatty_child_can_mint() {
    // The count is the child's to grow, so it needs a ceiling that does not depend on its manners.
    // Saturating can only restore the pre-#295 behaviour — an answer with no credit claims the turn.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    let asks = MAX_OUTSTANDING_CURSOR_REQUESTS as usize + 10;
    h.channel.emit(&format!("{ESC}[6n").repeat(asks));

    assert!(!h.bridge.admit_cursor_reports("v", MAX_OUTSTANDING_CURSOR_REQUESTS + 1));
    assert!(h.bridge.admit_cursor_reports("v", MAX_OUTSTANDING_CURSOR_REQUESTS));
}

#[test]
fn a_snapshot_re_asks_the_question_it_still_carries_so_each_joiner_may_answer() {
    // The other half of "per delivery": a snapshot is every retained byte since the last screen
    // clear, so the query is *in* it and each joining emulator answers a copy. Nobody was watching
    // when the child asked, so the live path credited nobody at all.
    let h = harness(Opts::default());
    h.channel.emit(&format!("{ESC}[2Jdrawing{ESC}[6n"));

    let a = Sink::new();
    let b = Sink::new();
    h.bridge.attach("a", a.subscriber(false, false));
    h.bridge.attach("b", b.subscriber(false, false));

    // The query really is in the screen both of them were handed — otherwise this test would pass
    // for a reason that has nothing to do with the replay.
    let screen = a.snapshots().pop().expect("a screen");
    assert!(from_b64(&screen.data_b64).contains(&format!("{ESC}[6n")));
    assert!(h.bridge.admit_cursor_reports("a", 1));
    assert!(h.bridge.admit_cursor_reports("b", 1), "the second joiner would have taken the lease");
    assert!(!h.bridge.admit_cursor_reports("a", 1), "a second answer had no question behind it");
}

#[test]
fn a_binary_snapshot_licenses_the_same_query_a_text_one_does() {
    // The encoding a viewer negotiated must not decide whether its terminal may answer.
    let h = harness(Opts::default());
    h.channel.emit(&format!("{ESC}[2Jdrawing{ESC}[6n"));

    let sink = Sink::new();
    h.bridge.attach("bin", sink.subscriber(true, false));

    assert!(h.bridge.admit_cursor_reports("bin", 1));
}

#[test]
fn a_resize_broadcast_re_asks_it_too() {
    // Everybody is handed a fresh screen after a resize, and each of those screens re-asks whatever
    // it still carries.
    let h = harness(Opts::default());
    let a = Sink::new();
    h.bridge.attach("a", a.subscriber(false, false));
    h.channel.emit(&format!("{ESC}[2Jdrawing{ESC}[6n"));
    assert!(h.bridge.admit_cursor_reports("a", 1)); // the live copy

    assert!(h.bridge.resize(120, 40));
    h.bridge.broadcast_snapshot();

    assert!(h.bridge.admit_cursor_reports("a", 1), "the re-broadcast screen re-asked and was refused");
}

#[test]
fn a_departed_viewer_takes_its_questions_with_it() {
    // Nothing further will be handed to it to answer, so leaving its ledger behind would only leave
    // a licence lying around for a reconnecting connection of the same id to spend.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("{ESC}[6n"));

    h.bridge.detach("v");

    assert!(!h.bridge.admit_cursor_reports("v", 1));
}

#[test]
fn a_disposed_terminal_licenses_nothing() {
    // The child that would have read the answer is gone, so an incoming CPR is a keystroke or it is
    // nothing at all.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit(&format!("{ESC}[6n"));
    h.bridge.dispose();

    assert!(!h.bridge.admit_cursor_reports("v", 1));
}

// ------------------------------------------------------------------- teardown

#[test]
fn drops_every_subscriber_and_the_channel_subscription_on_dispose() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    assert_eq!(h.channel.listener_count(), 1);
    h.bridge.dispose();
    assert_eq!(h.bridge.subscriber_count(), 0);
    assert_eq!(h.channel.listener_count(), 0, "the channel subscription outlived the bridge");
    let before = sink.types().len();
    h.channel.emit("after");
    let late = Sink::new();
    h.bridge.attach("late", late.subscriber(false, false));
    assert_eq!(sink.types().len(), before, "a disposed bridge still fanned bytes out");
    assert_eq!(late.types(), Vec::<String>::new());
    assert_eq!(h.bridge.subscriber_count(), 0);
}

#[test]
fn resumes_a_paused_channel_on_the_way_out_so_nothing_is_left_blocked() {
    let h = harness(Opts { high_water_bytes: Some(1000), ..Opts::default() });
    let slow = Sink::new();
    h.bridge.attach("slow", slow.subscriber(false, true));
    slow.behind(5000);
    h.channel.emit("behind");
    assert!(h.bridge.paused_for_pressure());
    h.bridge.dispose();
    assert_eq!(h.channel.resumes.load(Ordering::SeqCst), 1);
    assert!(!h.bridge.paused_for_pressure());
}

#[test]
fn forgets_its_retained_bytes_on_demand_keeping_its_subscribers() {
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("export TOKEN=sk-secret");
    assert!(h.bridge.retained_bytes() > 0);
    h.bridge.clear_ring();
    assert_eq!(h.bridge.retained_bytes(), 0);
    assert_eq!(h.bridge.subscriber_count(), 1);
    h.clock.advance(DEFAULT_PTY_COALESCE_MS * 2);
    h.channel.emit("after");
    // The numbering continues, so a subscriber cannot mistake a post-clear frame for one it already
    // rendered.
    assert_eq!(sink.outputs().last(), Some(&(1, "after".to_string())));
}

#[test]
fn resize_reports_whether_the_channel_had_a_size_to_change() {
    let movable = harness(Opts::default());
    assert!(movable.bridge.resize(120, 40));
    assert_eq!((movable.bridge.cols(), movable.bridge.rows()), (120, 40));
    let fixed = harness(Opts { resizable: false, ..Opts::default() });
    assert!(!fixed.bridge.resize(120, 40));
    assert_eq!((fixed.bridge.cols(), fixed.bridge.rows()), (80, 24));
}

#[test]
fn a_resize_broadcast_hands_every_subscriber_the_new_geometry() {
    let h = harness(Opts::default());
    let a = Sink::new();
    let b = Sink::new();
    h.bridge.attach("a", a.subscriber(false, false));
    h.bridge.attach("b", b.subscriber(false, false));
    assert!(h.bridge.resize(120, 40));
    h.bridge.broadcast_snapshot();
    for sink in [&a, &b] {
        let last = sink.snapshots().pop().expect("a fresh screen");
        assert_eq!((last.cols, last.rows), (120, 40));
    }
}

#[test]
fn writes_reach_the_master_and_stop_at_dispose() {
    let h = harness(Opts::default());
    h.bridge.write(b"ls\r");
    h.bridge.dispose();
    h.bridge.write(b"after");
    assert_eq!(String::from_utf8_lossy(&h.channel.written.lock().unwrap()), "ls\r");
}

// ------------------------------------------- the shell half of `bridge.test.ts`
//
// One bridge, two spellings. Everything above drives the agent kind; these drive the shell kind
// through the *same* type, which is the point — the coalescing window, the ring, the backpressure
// policy and the activity debounce are shared, and only the addressing differs.

#[test]
fn a_shell_target_spells_every_text_message_shell_and_addresses_it_to_the_terminal() {
    // A client branches on `type` before it reads anything else, so a `pty.output` on a shell's
    // stream is a terminal that renders nothing at all — and a `shell.output` carrying somebody's
    // session id is a message addressed to the wrong namespace.
    let h = harness(Opts { target: PtyTarget::shell("t-1"), ..Opts::default() });
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("hello");
    assert_eq!(
        sink.addressing(),
        vec![
            ("shell.snapshot".to_string(), "t-1".to_string()),
            ("shell.activity".to_string(), "t-1".to_string()),
            ("shell.output".to_string(), "t-1".to_string()),
        ]
    );
    // …and the standalone accessors agree with the fan-out, because `ShellManager` reads them
    // directly (`shell.snapshot` answers `shell.snapshot`, and the activity replay on attach).
    let DaemonEvent::ShellSnapshot(snapshot) = h.bridge.snapshot() else {
        panic!("a shell's snapshot is a shell.snapshot")
    };
    assert_eq!(snapshot.terminal_id, "t-1");
    let DaemonEvent::ShellActivity(activity) = h.bridge.activity() else {
        panic!("a shell's edge is a shell.activity")
    };
    assert_eq!(activity.terminal_id, "t-1");
    assert!(!activity.idle);
    // The broadcast edge is the same message, so a view that never subscribed is told about the
    // terminal it is watching rather than about a session that does not exist.
    assert_eq!(*h.broadcast.lock().unwrap(), vec![false]);
}

#[test]
fn a_shell_binary_frame_takes_the_shell_stream_id_and_carries_no_session_id() {
    // The `sessionId` clearing is the load-bearing half: `BinaryFrameHeader` refuses a session id on
    // any `shell.`-typed frame, so a frame that kept one is dropped by the decoder at the far end —
    // a terminal that renders nothing, with nothing logged anywhere. (`cadred::shell` fences the
    // rewritten header against the transport's own schema check; this crate links no transport.)
    let h = harness(Opts { target: PtyTarget::shell("t-2"), ..Opts::default() });
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(true, false));
    h.channel.emit("bytes");
    let binary = sink.binary.lock().unwrap();
    assert_eq!(binary.len(), 2, "the snapshot and then the output, on one stream");
    assert_eq!(binary[0].0.r#type, SHELL_SNAPSHOT_BINARY_TYPE);
    assert_eq!(binary[0].0.request_id, "shell:t-2");
    assert_eq!(binary[0].0.session_id, None);
    assert_eq!(binary[0].0.cols, Some(80));
    assert_eq!(binary[1].0.r#type, SHELL_OUTPUT_BINARY_TYPE);
    assert_eq!(binary[1].0.request_id, "shell:t-2");
    assert_eq!(binary[1].0.session_id, None);
    assert_eq!(binary[1].0.seq, Some(0));
    assert_eq!(String::from_utf8_lossy(&binary[1].1), "bytes");
    drop(binary);
    // Nothing *encoded* on the text path — paying for both is exactly what the byte path avoids.
    // The activity edge still rides it, because it is a state change rather than terminal bytes and
    // there is no binary spelling of it.
    assert_eq!(sink.types(), vec!["shell.activity"]);
    // …and `snapshot_frame`, the standalone accessor, is bound the same way.
    let (header, _) = h.bridge.snapshot_frame();
    assert_eq!(header.r#type, SHELL_SNAPSHOT_BINARY_TYPE);
    assert_eq!(header.request_id, "shell:t-2");
    assert_eq!(header.session_id, None);
}

#[test]
fn a_shell_subscriber_cut_loose_is_told_on_its_own_channel_not_through_a_session_event() {
    // The cut-loose is what tells a viewer *why* its terminal went quiet. Routing it through
    // `session.event` would mean inventing a session id for a terminal that has none, and every
    // consumer of that stream would then have to know some of its session ids are not sessions.
    let h = harness(Opts {
        target: PtyTarget::shell("t-3"),
        subscriber_limit_bytes: Some(100),
        ..Opts::default()
    });
    let stuck = Sink::new();
    h.bridge.attach("stuck", stuck.subscriber(false, true));
    stuck.behind(101);
    h.channel.emit("more output");
    assert_eq!(h.bridge.subscriber_count(), 0, "the subscription must actually end");
    let last = stuck.addressing().pop().expect("a reason");
    assert_eq!(last, ("shell.error".to_string(), "t-3".to_string()));
    let DaemonEvent::ShellError(error) = stuck.frames.lock().unwrap().pop().expect("a reason")
    else {
        panic!("a shell's cut-loose is a shell.error")
    };
    assert!(error.message.contains("101 bytes behind"), "{}", error.message);
}

#[test]
fn a_snapshot_flushes_the_coalescing_window_so_a_resize_cannot_show_a_stale_screen() {
    // `ShellManager::resize` reads `snapshot()` and broadcasts it. Without the flush a batch held by
    // the window is not in the ring, so that snapshot is stale by exactly those bytes and the viewer
    // renders one frame behind until the delta lands on top of it.
    //
    // Separate from `snapshot()` on purpose: the agent path's `pty.resize` answers a *refusal* with
    // `snapshot()`, and forcing a frame out of the coalescer to answer a request that changed
    // nothing would be a behaviour change nobody asked for.
    let h = harness(Opts::default());
    let sink = Sink::new();
    h.bridge.attach("v", sink.subscriber(false, false));
    h.channel.emit("first"); // sent immediately, and opens the window
    h.channel.emit("held by the window");
    assert!(
        !from_b64(&snapshot_of(&h.bridge).data_b64).contains("held by the window"),
        "the pending batch is not in the ring until something flushes it"
    );
    h.bridge.flush_pending();
    assert!(from_b64(&snapshot_of(&h.bridge).data_b64).contains("held by the window"));
    // The flush *delivered* as well as retained: the subscribers that exist now have already seen
    // the batch, which is why the snapshot may contain it without double-delivering.
    assert_eq!(sink.outputs(), vec![(0, "first".into()), (1, "held by the window".into())]);
}

fn snapshot_of(bridge: &PtyBridge) -> PtySnapshot {
    match bridge.snapshot() {
        DaemonEvent::PtySnapshot(s) => s,
        other => panic!("{other:?}"),
    }
}
