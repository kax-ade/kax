//! `packages/daemon/src/pty/bridge.test.ts`.
//!
//! In `src/` and included by `bridge.rs` for the reason [`crate::session_tests`] is included by
//! `session.rs`: the pacing, the pressure poll and the pending batch are internal, and widening the
//! API so an integration test could reach them would make the tests the reason for the surface.
//!
//! **The shell half of `bridge.test.ts` is not here**, and that is a scope statement rather than an
//! omission: this crate carries no `shell.*` subsystem, so a kinded target whose second kind nothing
//! can construct would be exactly the stub `lib.rs` refuses. What the shell half fences — that a
//! shell frame carries a `terminalId` and never a `sessionId` — belongs with `shell/` when it lands.

use super::*;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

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
                _ => "other",
            })
            .map(str::to_string)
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
    options.on_activity = Some(Arc::new(move |activity: PtyActivity| {
        seen.lock().unwrap().push(activity.idle);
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
    let bridge = PtyBridge::new("s-1", Arc::clone(&channel) as Arc<dyn PtyChannel>, options);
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
    let activity = h.bridge.activity();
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
