//! `pty/node-pty.ts` — the one native dependency of `pty` mode (design §8.3), behind
//! [`portable_pty`].
//!
//! # What changes when node-pty is replaced
//!
//! Four of `node-pty.ts`'s decisions were about node-pty rather than about PTYs, and they do not
//! survive the swap. Recorded because their disappearance is a *result*, not an oversight:
//!
//! - **`createRequire` instead of `import`.** node-pty is CommonJS and reaches its addon through a
//!   dynamic `require` that bundlers rewrite into a shim which throws — and throws only from the
//!   *built* artifact. `portable-pty` is statically linked into the binary; there is no loader, no
//!   bundle, and no build in which the addon is missing.
//! - **`PtyUnavailableError`, and the lazy load behind it.** node-pty ships prebuilds for
//!   darwin/win32 only, so on Linux it is compiled at install time and a machine without a
//!   toolchain has none — hence "a daemon that never opens a terminal must not pay for a native
//!   addon, and must still *start* where the addon is missing". `portable-pty` compiles with the
//!   daemon, so `pty` mode is available exactly when the daemon is. There is no unavailable case
//!   left to model. (The *vendor CLI* can still be missing; that is
//!   [`crate::availability`]'s question, not this module's.)
//! - **The `encoding: null` coercion.** node-pty's `windowsPtyAgent` calls `setEncoding('utf8')` on
//!   its output socket unconditionally, so on win32 a "byte" channel is handed a `string` whatever
//!   the spawn options said — and the TypeScript re-encodes, losing byte-exactness for invalid
//!   UTF-8. `portable_pty::MasterPty::try_clone_reader` is a `Read`; the bytes here are the bytes
//!   the child wrote, on every platform. **This port is strictly more correct than the original**
//!   for a TUI that emits a non-UTF-8 sequence.
//! - **`conpty-noise.ts`.** node-pty's win32 `kill` forks `conpty_console_list_agent.js` with
//!   inherited stdio, and that helper prints `Error: AttachConsole failed` onto the daemon's stderr
//!   when the console has already gone. `portable-pty` closes its ConPTY without forking a helper,
//!   so there is nothing to filter. See [`crate::pty`] for the full note.
//!
//! # What is preserved exactly
//!
//! - **`cols`/`rows` are read back from the process, not captured at spawn.** They follow a
//!   resize, so a consumer that cached them would letterbox every viewer against a geometry the
//!   child no longer has.
//! - **A default environment rather than an empty one.** On Windows an *empty* environment makes
//!   process creation fail with error 87 (`ERROR_INVALID_PARAMETER`) because it has no
//!   `SystemRoot`, so "no env" is a guaranteed spawn failure and not a neutral default.
//! - **`pause`/`resume` are real backpressure.** Stopping the read of the master fills the pipe and
//!   the child blocks on its next write. That is the only honest answer to a slow consumer on a
//!   byte stream: there is no `seq` to re-request, so the alternative is buffering without bound or
//!   dropping bytes that can never be replaced.
//! - **A `kill` of a process that already exited is a no-op, not a failure.** Stopping a session
//!   that ended on its own is the ordinary path.
//!
//! # One thing `portable-pty` needs that `node-pty` did not: [`ANSWER_STARTUP_DSR`]
//!
//! Measured on this machine while porting, with `examples/`-style probe code: a `cmd.exe /c echo`
//! spawned under `portable-pty` **never started**. The first thing to come out of the master was
//! `ESC[6n` — a Device Status Report, "where is the cursor?" — and `try_wait` reported the child
//! still running three seconds later. Answering that one query with `ESC[1;1R` made the same child
//! run and exit in **250 ms**.
//!
//! The cause is a flag. `portable-pty` creates its pseudoconsole with
//! `PSEUDOCONSOLE_INHERIT_CURSOR` unconditionally (`src/win/psuedocon.rs`), and ConPTY then asks the
//! terminal where the cursor is and **waits for the answer** before letting the client proceed.
//! `node-pty` makes that flag opt-in (`conptyInheritCursor`, off by default —
//! `src/win/conpty.cc:292`), which is why nothing in the TypeScript adapter ever had to answer it.
//!
//! This is not a test-only problem, and that is the point. A `pty` session with **no viewer
//! attached** is the case KAX's whole remote-approval design exists for; if the only thing that
//! can answer the query is an attached xterm.js, then every unattended Windows terminal binding
//! hangs before the CLI prints a byte — silently, with a healthy-looking process and an empty
//! transcript. So the PTY layer answers it itself, exactly once.

/// Answer ConPTY's start-up cursor-position query, once per PTY. See the module header.
///
/// **Once**, and only for the query that arrives before anything else: a later `ESC[6n` comes from
/// the *application* (a TUI measuring the terminal), and the honest answer to that one is the
/// attached viewer's real cursor position, not a fabricated `1;1`. Answering every DSR would put a
/// wrong position into a TUI's layout maths; answering none hangs the session before it starts.
#[cfg(windows)]
pub const ANSWER_STARTUP_DSR: bool = true;
/// Not needed off Windows: `openpty` has no cursor-inherit handshake.
#[cfg(not(windows))]
pub const ANSWER_STARTUP_DSR: bool = false;

/// The query ConPTY sends and the reply it waits for.
const DSR_QUERY: &[u8] = b"\x1b[6n";
const DSR_REPLY: &[u8] = b"\x1b[1;1R";

use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use portable_pty::{CommandBuilder, PtySize};

use crate::path_search::{Platform, SpawnVia};
use crate::types::{DataListener, PtyChannel, Subscription};

/// Serialize Windows ConPTY allocation + child spawn across threads in one process so concurrent
/// `portable-pty` spawns never race on Windows ConPTY startup or inheritable pipe handles.
#[cfg(windows)]
static WIN_PTY_SPAWN_LOCK: Mutex<()> = Mutex::new(());

/// One subscriber to the byte stream. Aliased because the type appears in three places and
/// spelling it out obscures what each of them is doing.
type Listener = Arc<dyn Fn(&[u8]) + Send + Sync>;
/// Subscribers, by the id `on_data` hands back through its [`Subscription`].
type Listeners = Arc<Mutex<Vec<(u64, Listener)>>>;

/// The most a terminal holds for a subscriber that has not arrived yet. See [`Backlog`].
///
/// The gap it covers is the one between `spawn_pty` returning and its caller's first `on_data` —
/// normally microseconds in the daemon — so this is sized to be generous for a burst of start-up
/// output rather than to be scrollback. When it overflows the **oldest** bytes go, because what a
/// late viewer needs is the current screen rather than the first line. The cut is at a byte offset,
/// so after an overflow the first bytes delivered can begin mid-sequence; a terminal emulator
/// resynchronises on the next escape, and an overflow means the subscriber was already very late.
const BACKLOG_LIMIT: usize = 64 * 1024;

/// Bytes read before anybody subscribed, held for the **first** subscriber (issue #735).
///
/// The reader thread starts inside [`spawn_pty`], so a child that writes at once — `echo`, a shell
/// prompt, a CLI that fails on start-up — can be read before the caller has had a chance to call
/// `on_data`. Dispatching those bytes to an empty listener list dropped them, and every caller in
/// the tree subscribes after the spawn returns (the daemon's `PtyBridge` included), so the loss was
/// a product bug that CI saw as a flaky test.
///
/// `Some` until the first [`PtyChannel::on_data`] and `None` for ever after: once somebody has
/// listened, replay to later viewers is the daemon ring's job, and holding a second copy here would
/// double it. [`PtyChannel::on_live_data`] does not claim it — a byte counter is not a viewer.
///
/// **The lock is also the dispatch turn.** The reader holds it across a whole chunk's dispatch, and
/// the first `on_data` holds it while it hands the backlog over, so a chunk is either in the backlog
/// or dispatched live — never both, never neither, never ahead of the backlog.
type Backlog = Arc<Mutex<Option<Vec<u8>>>>;

/// What to launch, and in what terminal.
#[derive(Clone, Debug)]
pub struct SpawnPtyOptions {
    pub file: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// The child's complete environment when `Some` — this is handed to the PTY verbatim. `None`
    /// inherits the daemon's own. See the module header for why `Some(empty)` is not a neutral
    /// default on Windows.
    pub env: Option<std::collections::BTreeMap<String, String>>,
    /// Overrides `TERM` for the child. `xterm-256color` is what every vendor TUI expects.
    pub term: Option<String>,
    /// Told **once**, the moment this terminal's byte stream ends. See [`ReaderEndSink`].
    ///
    /// `None` is legal and means nobody is listening, which is what a caller with no session behind
    /// the terminal wants — but a caller that *does* have one and passes `None` is choosing the
    /// state issue #222 is about, so the absence is worth a moment's thought rather than a default.
    pub on_reader_end: Option<ReaderEndSink>,
}

/// Why a PTY's byte stream ended.
///
/// **Not a health verdict, and the `Error` variant especially is not.** On Linux a `read` of a
/// master whose slave has closed reports `EIO` rather than `Ok(0)`, so the *ordinary* end of a
/// terminal arrives here as an error on one platform and as EOF on another. What separates the
/// ordinary end from issue #187's is not this value: it is whether the child has been reaped, which
/// only the reaper knows. See [`ReaderEndSink`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReaderEnd {
    /// `read` returned 0.
    Eof,
    /// `read` failed, with this error.
    Error(String),
}

impl ReaderEnd {
    /// The clause a report puts inside its sentence.
    #[must_use]
    pub fn describe(&self) -> String {
        match self {
            Self::Eof => "end of stream".to_string(),
            Self::Error(error) => format!("the read failed: {error}"),
        }
    }
}

/// Told once, from the reader thread, when the terminal's byte stream ends.
///
/// # Why this exists at all: issue #222
///
/// The read loop used to end on `Ok(0) | Err(_) => return`. A bare `return` is a **latching, silent**
/// exit: no output can ever arrive on that terminal again, so KAX is blind to everything the child
/// does from then on — yet nothing was told, so the session went on reporting `running` while every
/// message typed into it disappeared as far as anybody could tell. That is #187's shape exactly —
/// "the user keeps typing into something that looks healthy, and nothing anywhere says otherwise".
///
/// **This is the output half only, and the distinction matters when reading the refusals it causes.**
/// The reader reads the master; a write goes the other way, through the master to the child's slave.
/// So a dead reader does not prove the child has stopped *receiving* input — it may well act on
/// everything typed after this. What it does prove is that nothing will ever come back: no echo, no
/// reply, no transcript-adjacent byte. Refusing input from that point is a choice rather than a
/// mechanical consequence, and it is the right one, because §7.2 R2 forbids an optimistic echo — a
/// message KAX cannot show the result of is worse than one it declined to send. (Corrected after an
/// independent review pointed out the earlier wording claimed the child had stopped reading.)
///
/// # Called from the reader thread, synchronously, and that is the point
///
/// Not a channel send the caller polls for: the one thing a caller most needs to do here is refuse
/// further writes, and doing it on the reader's own thread means it is true as early as it can be —
/// before the read loop has even returned. It is *not* a barrier against a `send` already past its
/// own check: nothing makes check-and-write atomic, so a send admitted a moment earlier can still
/// complete. Narrowing that window is all a flag can do; #219's write refusal is what covers the
/// rest.
///
/// A callback that wants to await something should set its flag here and hand the reason to a task.
/// It must not block: this thread is on its way out, but a callback that parks keeps the OS thread
/// alive for as long as it parks.
///
/// # It says nothing about *why*, deliberately
///
/// See [`ReaderEnd`]: a terminal ending because its child exited and a terminal whose reader died
/// under a live child arrive here identically. The discriminator is [`PtyHandle::exit_watch`] —
/// which is also why this is a report to the layer that owns the session rather than a `status`
/// event emitted from here, since only that layer can wait for the exit that would explain it.
#[derive(Clone)]
pub struct ReaderEndSink(Arc<dyn Fn(ReaderEnd) + Send + Sync>);

impl ReaderEndSink {
    #[must_use]
    pub fn new(report: impl Fn(ReaderEnd) + Send + Sync + 'static) -> Self {
        Self(Arc::new(report))
    }

    pub fn report(&self, end: ReaderEnd) {
        (self.0)(end);
    }
}

impl std::fmt::Debug for ReaderEndSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ReaderEndSink")
    }
}

/// The exit of a PTY child.
///
/// # `synthetic` — issue #222's second silent exit
///
/// The reaper used to report `child.wait().map_or(1, …)`: a `waitpid` that *itself* failed became an
/// exit code of 1, indistinguishable from a child that really exited 1. So did a reaper thread that
/// vanished without publishing. Both are KAX inventing a number, and a number KAX invented must
/// not be readable as the process's own — a `1` is how a CLI reports a crash, and the difference
/// between "your agent crashed" and "we lost track of your agent" is the difference between looking
/// at the transcript and looking at the machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PtyExit {
    pub exit_code: u32,
    /// `None` when [`Self::exit_code`] is the child's own. `Some(reason)` when it is KAX's stand-in
    /// because the real one could not be obtained.
    pub synthetic: Option<String>,
}

impl PtyExit {
    /// The child's own status.
    #[must_use]
    pub fn child(exit_code: u32) -> Self {
        Self {
            exit_code,
            synthetic: None,
        }
    }

    /// A stand-in, because the child's own status could not be obtained.
    ///
    /// Non-zero on purpose: an unknown end is not a clean one, and a caller that only looks at the
    /// code must not read this as success.
    #[must_use]
    pub fn unknown(reason: impl Into<String>) -> Self {
        Self {
            exit_code: 1,
            synthetic: Some(reason.into()),
        }
    }

    /// True when [`Self::exit_code`] is KAX's invention rather than the child's.
    #[must_use]
    pub fn is_synthetic(&self) -> bool {
        self.synthetic.is_some()
    }
}

/// The live PTY: a [`PtyChannel`] plus the lifecycle hooks the adapter needs.
#[derive(Debug)]
pub struct PtyHandle {
    channel: Arc<PtyProcess>,
    killer: Mutex<PtyKiller>,
    exit: tokio::sync::watch::Receiver<Option<PtyExit>>,
    exited: Arc<AtomicBool>,
    reap_gate: Arc<Mutex<()>>,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    retain_pid_until_reader: bool,
}

enum PtyKiller {
    Portable(Box<dyn portable_pty::ChildKiller + Send + Sync>),
    #[cfg(windows)]
    Sandbox(kax_process::sandbox::ProcessKiller),
}

impl std::fmt::Debug for PtyKiller {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Portable(_) => f.write_str("PtyKiller::Portable"),
            #[cfg(windows)]
            Self::Sandbox(_) => f.write_str("PtyKiller::Sandbox"),
        }
    }
}

impl PtyKiller {
    fn kill(&mut self) {
        match self {
            Self::Portable(killer) => {
                // A dead PTY's kill errors on some platforms, and stopping a session that already
                // ended is the normal path, not a failure.
                let _ = killer.kill();
            }
            #[cfg(windows)]
            Self::Sandbox(killer) => killer.kill(),
        }
    }
}

impl PtyHandle {
    #[must_use]
    pub fn channel(&self) -> Arc<dyn PtyChannel> {
        Arc::clone(&self.channel) as Arc<dyn PtyChannel>
    }

    /// Resolves when the child exits. Returns immediately if it already has.
    pub async fn wait(&self) -> PtyExit {
        let mut rx = self.exit.clone();
        loop {
            if let Some(exit) = rx.borrow().clone() {
                return exit;
            }
            if rx.changed().await.is_err() {
                // The reaper thread went away without publishing. Report a non-zero status rather
                // than pretending the child succeeded: an unknown end is not a clean one — and mark
                // it as KAX's, because a caller told "exit 1" and nothing else cannot tell this
                // apart from a CLI that crashed. See [`PtyExit::synthetic`].
                return PtyExit::unknown(
                    "the thread waiting on this child ended without publishing an exit status, so \
                     this code is KAX's stand-in and not the process's",
                );
            }
        }
    }

    /// A receiver that fires when the child exits. For a caller that wants to race the exit
    /// against a timer — `ShellHandle::close`'s escalation is exactly that, and scheduling a kill
    /// that cannot be cancelled is how a timer outlives the process it was for.
    #[must_use]
    pub fn exit_watch(&self) -> tokio::sync::watch::Receiver<Option<PtyExit>> {
        self.exit.clone()
    }

    /// Signal a command group while the child PID is still owned and cannot be recycled.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn kill_command_group(&self) {
        let _reap = self
            .reap_gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !self.retain_pid_until_reader || self.exited.load(Ordering::SeqCst) {
            return;
        }
        if let Some(pid) = i32::try_from(self.channel.pid())
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        {
            // spawn_command creates a new session/group. The unreaped child reserves its PID;
            // waitid(NOWAIT) and this gate prevent the reaper freeing it before killpg returns.
            let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
        }
    }

    /// Kill the child. Idempotent, and a no-op once it has exited.
    pub fn kill(&self) {
        let _reap = self
            .reap_gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        let mut killer = self
            .killer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        killer.kill();
    }

    /// Give the adapter child a chance to clean up before forcing it to exit.
    pub(super) async fn stop_child(&self) {
        self.kill();
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            struct ForceOnDrop<'a>(&'a PtyHandle);

            impl Drop for ForceOnDrop<'_> {
                fn drop(&mut self) {
                    self.0.force_kill();
                }
            }

            // Once SIGHUP has been sent, cancellation must still terminate the disarmed child.
            let _escalation = ForceOnDrop(self);
            let _ = tokio::time::timeout(std::time::Duration::from_millis(200), self.wait()).await;
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(super) fn force_kill(&self) {
        let _reap = self
            .reap_gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        if let Some(pid) = i32::try_from(self.channel.pid())
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
        }
    }
}

/// The channel half: what the daemon hands to viewers.
pub struct PtyProcess {
    master: Mutex<Option<Box<dyn portable_pty::MasterPty + Send>>>,
    /// Shared with the reader thread, which needs it for [`ANSWER_STARTUP_DSR`].
    writer: Arc<Mutex<Box<dyn std::io::Write + Send>>>,
    listeners: Listeners,
    next_listener: AtomicU64,
    /// See [`Backlog`].
    backlog: Backlog,
    /// `true` while [`Self::backlog`] may still be `Some`. Read before the backlog lock is taken
    /// so that a subscription made from inside a listener — on the reader thread, which is holding
    /// that lock for the dispatch — never tries to take it: a listener can only be running once the
    /// backlog has been handed over, and this is cleared in the same critical section as the
    /// handover.
    backlog_open: AtomicBool,
    /// Published size, updated by `resize` and read by `cols`/`rows`.
    ///
    /// Read back through `MasterPty::get_size` would be the more faithful "ask the process"; it is
    /// a syscall per read on a value a viewer polls, and `resize` is the only thing that changes
    /// it. So the cell is written *after* the kernel accepted the change, which keeps the
    /// invariant that matters — these never report a size the child was not told about.
    cols: AtomicU16,
    rows: AtomicU16,
    paused: Arc<(Mutex<bool>, Condvar)>,
    exited: Arc<AtomicBool>,
    /// Closing the console must drain even when wait failed and the child is still killable.
    reader_closing: AtomicBool,
    /// When `true`, writes and resizes are framed over the Windows sandbox broker pipe for the
    /// in-sandbox ConPTY executor rather than sent directly to a `portable_pty::MasterPty`.
    framed_input: bool,
    pid: u32,
}

impl std::fmt::Debug for PtyProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtyProcess")
            .field("pid", &self.pid)
            .field("cols", &self.cols.load(Ordering::Relaxed))
            .field("rows", &self.rows.load(Ordering::Relaxed))
            .field("exited", &self.exited.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

impl PtyProcess {
    #[cfg(any(windows, test))]
    fn resume_for_close(&self) {
        self.reader_closing.store(true, Ordering::SeqCst);
        self.resume();
    }

    /// Register a listener for live output only.
    fn on_live_data_arc(&self, id: u64, listener: Listener) -> Subscription {
        self.listeners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((id, listener));
        self.subscription(id)
    }

    /// The guard `on_data` hands back: dropping it removes listener `id`.
    fn subscription(&self, id: u64) -> Subscription {
        let for_drop = Arc::clone(&self.listeners);
        Subscription::new(move || {
            for_drop
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .retain(|(other, _)| *other != id);
        })
    }
}

impl PtyChannel for PtyProcess {
    fn cols(&self) -> u16 {
        self.cols.load(Ordering::Relaxed)
    }

    fn rows(&self) -> u16 {
        self.rows.load(Ordering::Relaxed)
    }

    fn pid(&self) -> u32 {
        self.pid
    }

    fn on_data(&self, listener: DataListener) -> Subscription {
        let id = self.next_listener.fetch_add(1, Ordering::SeqCst);
        let listener: Listener = Arc::from(listener);
        // The first subscriber takes what the reader has held for it (see [`Backlog`]). The backlog
        // lock is held from the take until the backlog has been delivered, so the reader cannot
        // dispatch a newer chunk to this listener ahead of the older bytes.
        if self.backlog_open.load(Ordering::SeqCst) {
            let mut backlog = self
                .backlog
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(held) = backlog.take() {
                self.backlog_open.store(false, Ordering::SeqCst);
                // Delivered **before** the listener is registered, still under the lock: the reader
                // is waiting on it, so nothing newer can reach the listener first either way, and a
                // listener that panics here was never registered — rather than registered with no
                // `Subscription` anywhere to remove it.
                if !held.is_empty() {
                    listener(&held);
                }
                self.listeners
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push((id, listener));
                drop(backlog);
                return self.subscription(id);
            }
        }
        self.on_live_data_arc(id, listener)
    }

    fn on_live_data(&self, listener: DataListener) -> Subscription {
        let id = self.next_listener.fetch_add(1, Ordering::SeqCst);
        self.on_live_data_arc(id, Arc::from(listener))
    }

    fn write(&self, data: &[u8]) -> bool {
        let mut writer = self
            .writer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // **Answered, not swallowed, and issue #187 is why.** This used to discard both results on
        // the grounds that "the session is ending, and the exit event is already on its way" — which
        // is true of the ordinary case and is exactly what made the *other* case invisible: the
        // slave can be closed while the child is alive, and then every write fails with `EIO`, no
        // exit event is ever due, `stopped` stays false and the session goes on reporting `running`
        // while nothing typed into it arrives. Whether that is worth an error is the caller's
        // decision to take; it cannot take it without being told.
        //
        // **Flushed even when the write failed**, which is why this is not one `and_then` chain:
        // `write_all` can accept a prefix before failing, and skipping the flush would leave those
        // bytes in a buffered writer to be delivered by somebody else's later write. The answer is
        // the conjunction, so a flush failure is a failure too — see [`PtyChannel::write`] for what
        // `false` does and does not claim. (Raised by an independent review.)
        let written = if self.framed_input {
            let mut framed = Vec::with_capacity(data.len().saturating_add(5));
            kax_process::sandbox::encode_pty_data(data, &mut framed);
            writer.write_all(&framed)
        } else {
            writer.write_all(data)
        };
        let flushed = writer.flush();
        written.is_ok() && flushed.is_ok()
    }

    fn pause(&self) -> bool {
        let (lock, _) = &*self.paused;
        let mut paused = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.exited.load(Ordering::SeqCst) || self.reader_closing.load(Ordering::SeqCst) {
            return false;
        }
        *paused = true;
        true
    }

    fn resume(&self) -> bool {
        let (lock, notify) = &*self.paused;
        *lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = false;
        notify.notify_all();
        true
    }

    fn resize(&self, cols: u16, rows: u16) -> bool {
        if self.exited.load(Ordering::SeqCst) {
            return false;
        }
        if self.framed_input {
            let frame = kax_process::sandbox::encode_pty_resize(cols, rows);
            let mut writer = self
                .writer
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let written = writer.write_all(&frame);
            let flushed = writer.flush();
            if written.is_err() || flushed.is_err() {
                return false;
            }
            self.cols.store(cols, Ordering::Relaxed);
            self.rows.store(rows, Ordering::Relaxed);
            return true;
        }
        let master = self
            .master
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(master) = master.as_ref() else {
            return false;
        };
        // A resize of a PTY whose child has just gone fails on some platforms. The terminal is
        // ending either way, and a failed resize is not a reason to take the caller down with it.
        if master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .is_err()
        {
            return false;
        }
        self.cols.store(cols, Ordering::Relaxed);
        self.rows.store(rows, Ordering::Relaxed);
        true
    }
}

/// The refusal a batch shim gets here, or `None` when `file` is fine to launch on `platform`.
///
/// # Why this is checked at the spawn and not only at the resolver
///
/// [`crate::path_search::SpawnVia`] already keeps a `.cmd` away from this function by refusing to
/// resolve one for a `portable-pty` caller — but that is a value a call site passes, and a call
/// site can pass the wrong one. The consequence of getting it wrong is not a failed spawn: it is
/// `cmd.exe` executing part of an argument (CVE-2024-24576), because
/// `portable_pty::CommandBuilder` quotes by the ordinary `argv` rules while Windows starts a
/// `.bat`/`.cmd` by handing the whole command line to `cmd.exe`. A hazard whose failure mode is
/// silent execution belongs at the layer that owns it, so this is the fence and the resolver is the
/// good error message.
///
/// Takes `platform` rather than reading the host's, so both answers are assertable from either box
/// — the same reason [`crate::path_search`] injects everything it reads.
#[must_use]
pub fn batch_shim_refusal(file: &str, platform: Platform) -> Option<String> {
    SpawnVia::PortablePty.refuses_path(file, platform).then(|| {
        format!(
            "{file} is a batch shim, and a PTY spawn cannot start one safely: Windows runs a \
             .cmd/.bat by handing the command line to cmd.exe, which re-parses the quoting \
             (CVE-2024-24576). Resolve the executable it invokes instead."
        )
    })
}

/// `haystack` with the first occurrence of `needle` cut out, or `None` when it has none.
///
/// For the start-up DSR, which arrives inside whatever read the OS produced — possibly with output
/// on either side of it that does belong to the viewer.
fn without_first(haystack: &[u8], needle: &[u8]) -> Option<Vec<u8>> {
    let at = haystack.windows(needle.len()).position(|w| w == needle)?;
    let mut rest = Vec::with_capacity(haystack.len() - needle.len());
    rest.extend_from_slice(&haystack[..at]);
    rest.extend_from_slice(&haystack[at + needle.len()..]);
    Some(rest)
}

/// Launch a program under a PTY.
///
/// Two background threads come with it, and both now answer for themselves (issue #222): the reader
/// tells [`SpawnPtyOptions::on_reader_end`] when the byte stream ends, and the reaper marks an exit
/// code it had to invent as [`PtyExit::synthetic`].
///
/// # Errors
///
/// A PTY that could not be allocated, a program that could not be started, or a
/// [`batch_shim_refusal`]. All must reach the caller before a session exists:
/// [`crate::pty::ClaudePtyAdapter::start`] has an approval token live at this point and retires it
/// on failure.
pub fn spawn_pty(options: &SpawnPtyOptions) -> Result<PtyHandle, std::io::Error> {
    spawn_pty_inner(options, false, None)
}

/// Reply commands retain the child identity until all terminal output has drained.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn spawn_command_pty(options: &SpawnPtyOptions) -> Result<PtyHandle, std::io::Error> {
    spawn_pty_inner(options, true, None)
}

/// Reply commands on Windows may explicitly supply the native `kax` executable path to act as
/// the sandbox broker (needed by embedders and integration test binaries whose `current_exe()` is
/// not `kax.exe`).
#[cfg(windows)]
pub(crate) fn spawn_command_pty_with_broker(
    options: &SpawnPtyOptions,
    broker: Option<&std::path::Path>,
) -> Result<PtyHandle, std::io::Error> {
    spawn_pty_inner(options, true, broker)
}

fn spawn_pty_inner(
    options: &SpawnPtyOptions,
    retain_pid_until_reader: bool,
    broker_override: Option<&std::path::Path>,
) -> Result<PtyHandle, std::io::Error> {
    if let Some(refusal) = batch_shim_refusal(&options.file, Platform::host()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            refusal,
        ));
    }
    #[cfg(windows)]
    if kax_process::sandbox::enabled() {
        return spawn_sandboxed_windows_pty(options, retain_pid_until_reader, broker_override);
    }
    #[cfg(not(windows))]
    let _ = broker_override;
    #[cfg(windows)]
    let _win_spawn_guard = WIN_PTY_SPAWN_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let system = portable_pty::native_pty_system();
    let size = PtySize {
        rows: options.rows,
        cols: options.cols,
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = system
        .openpty(size)
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    let cwd = (!options.cwd.is_empty()).then(|| std::path::Path::new(&options.cwd));
    let mut policy = kax_process::sandbox::Policy::for_cwd(cwd);
    if let Some(env) = &options.env {
        policy.allow_managed_homes_from_env(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
    policy.forward_env = options
        .env
        .as_ref()
        .map(|env| env.keys().cloned().collect())
        .unwrap_or_default();
    let parts = kax_process::sandbox::command_parts(&options.file, policy)
        .map_err(std::io::Error::other)?;
    let mut cmd = CommandBuilder::new(&parts.program);
    for arg in parts.args {
        cmd.arg(arg);
    }
    for arg in &options.args {
        cmd.arg(arg);
    }
    cmd.cwd(&options.cwd);
    if let Some(env) = &options.env {
        // Verbatim: the caller built this block deliberately (see `pty_child_env` and
        // `shell_child_env`), and leaving the inherited base under it would defeat both.
        cmd.env_clear();
        for (key, value) in env {
            cmd.env(key, value);
        }
    }
    cmd.env(
        "TERM",
        options
            .term
            .clone()
            .unwrap_or_else(|| "xterm-256color".to_string()),
    );

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    // Dropped as soon as the child holds it. On Unix a retained slave fd keeps the master readable
    // forever, so the reader thread would never see EOF and a session's exit would be reported only
    // by the reaper — which is the one path a test cannot make deterministic.
    drop(pair.slave);
    #[cfg(windows)]
    drop(_win_spawn_guard);

    let pid = child.process_id().unwrap_or(0);
    let killer = child.clone_killer();
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    let listeners: Listeners = Arc::new(Mutex::new(Vec::new()));
    let backlog: Backlog = Arc::new(Mutex::new(Some(Vec::new())));
    let paused = Arc::new((Mutex::new(false), Condvar::new()));
    let exited = Arc::new(AtomicBool::new(false));

    let writer = Arc::new(Mutex::new(writer));
    let answering = Arc::clone(&writer);
    let process = Arc::new(PtyProcess {
        master: Mutex::new(Some(pair.master)),
        writer: Arc::clone(&writer),
        listeners: Arc::clone(&listeners),
        next_listener: AtomicU64::new(0),
        backlog: Arc::clone(&backlog),
        backlog_open: AtomicBool::new(true),
        cols: AtomicU16::new(options.cols),
        rows: AtomicU16::new(options.rows),
        paused: Arc::clone(&paused),
        exited: Arc::clone(&exited),
        reader_closing: AtomicBool::new(false),
        framed_input: false,
        pid,
    });

    // The read loop. A dedicated OS thread rather than a tokio task because the reader is a
    // blocking `Read` with no async form on either platform — `spawn_blocking` would occupy a
    // runtime worker for the whole life of the terminal, which is the one thing that pool must not
    // be used for.
    let reader_done = Arc::new((Mutex::new(false), Condvar::new()));
    let read_finished = Arc::clone(&reader_done);
    let on_reader_end = options.on_reader_end.clone();
    std::thread::Builder::new()
        .name(format!("kax-pty-read-{pid}"))
        .spawn(move || {
            use std::io::Read as _;
            let mut reader = reader;
            let mut buf = [0u8; 8192];
            let mut answered_startup_dsr = !ANSWER_STARTUP_DSR;
            // **Reported rather than returned from, and issue #222 is why.** Every path out of this
            // loop is permanent: the master will not become readable again, so from here the
            // terminal produces nothing and anything written into it is written for nobody. The
            // report is the only thing that can turn that into a state the session agrees with;
            // without it `stopped` stayed false and `ps` went on saying `running`. See
            // [`ReaderEndSink`].
            let end = loop {
                {
                    // The pause. Holding here is what stops the master being read, which fills the
                    // pipe, which blocks the child's next write — real backpressure, not a courtesy.
                    let (lock, notify) = &*paused;
                    let mut is_paused = lock
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    while *is_paused {
                        is_paused = notify
                            .wait(is_paused)
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                    }
                }
                match reader.read(&mut buf) {
                    Ok(0) => break ReaderEnd::Eof,
                    Err(error) => break ReaderEnd::Error(error.to_string()),
                    Ok(n) => {
                        // The start-up handshake, before anything else looks at the bytes: until
                        // it is answered the child has not run, so there is nothing else to do
                        // with them. See `ANSWER_STARTUP_DSR`.
                        let mut answered: Option<Vec<u8>> = None;
                        if !answered_startup_dsr {
                            if let Some(rest) = without_first(&buf[..n], DSR_QUERY) {
                                answered_startup_dsr = true;
                                let mut writer = answering
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                let _ = writer.write_all(DSR_REPLY);
                                let _ = writer.flush();
                                // **Not passed on.** This layer answered it, so no viewer may: the
                                // daemon licenses a viewer to answer every query its snapshot still
                                // contains, and holding this one for the first subscriber (issue
                                // #735) would otherwise put it in the ring, where a later viewer's
                                // emulator answers it again — into the child, as typed input.
                                answered = Some(rest);
                            }
                        }
                        let chunk: &[u8] = answered.as_deref().unwrap_or(&buf[..n]);
                        if chunk.is_empty() {
                            continue;
                        }
                        // The dispatch turn (see [`Backlog`]): held across the whole chunk, so the
                        // first subscriber's backlog handover cannot interleave with it. Until then
                        // the chunk is held rather than handed to an empty list (issue #735).
                        let mut turn = backlog
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if let Some(held) = turn.as_mut() {
                            held.extend_from_slice(chunk);
                            if held.len() > BACKLOG_LIMIT {
                                let excess = held.len() - BACKLOG_LIMIT;
                                held.drain(..excess);
                            }
                            continue;
                        }
                        // Cloned out of the lock before dispatch: a listener that re-subscribes (or
                        // unsubscribes) from inside its own callback would otherwise deadlock, and
                        // the daemon's ring does exactly that when it drops a viewer mid-chunk.
                        let snapshot: Vec<Listener> = listeners
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .iter()
                            .map(|(_, f)| Arc::clone(f))
                            .collect();
                        for listener in snapshot {
                            listener(chunk);
                        }
                        drop(turn);
                    }
                }
            };
            {
                let (done, changed) = &*read_finished;
                *done
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
                changed.notify_all();
            }
            if let Some(sink) = on_reader_end {
                sink.report(end);
            }
        })
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    let (exit_tx, exit_rx) = tokio::sync::watch::channel(None);
    let reaped = Arc::clone(&exited);
    let reap_gate = Arc::new(Mutex::new(()));
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let reaper_gate = Arc::clone(&reap_gate);
    #[cfg(windows)]
    let command_terminal = retain_pid_until_reader.then(|| Arc::clone(&process));
    std::thread::Builder::new()
        .name(format!("kax-pty-wait-{pid}"))
        .spawn(move || {
            // **Not `map_or(1, …)`, and issue #222 is why.** A `waitpid` that failed used to become
            // an exit code of 1, which is exactly what a crashing CLI reports — so the one case
            // where KAX has *lost track of the process* was indistinguishable from the ordinary
            // one where it knows precisely what happened.
            //
            // Windows keeps a native handle and may still signal it when waiting fails. On Unix,
            // waitid confirms exit or leaves PID ownership uncertain. In both cases, retire the
            // numeric PID under the same gate used by the signal paths.
            // Keep a reply command's PID reserved while descendants still hold its terminal open.
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            if retain_pid_until_reader {
                let (done, changed) = &*reader_done;
                let mut finished = done
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                while !*finished {
                    finished = changed
                        .wait(finished)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
            }
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            let owned_pid = i32::try_from(pid)
                .ok()
                .and_then(rustix::process::Pid::from_raw);
            // Wait for exit without releasing the PID. Stop needs the gate while the child
            // runs, and no signal may race with child.wait() freeing the PID for reuse.
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            let _reap = if let Some(pid) = owned_pid {
                let status = loop {
                    match rustix::process::waitid(
                        rustix::process::WaitId::Pid(pid),
                        rustix::process::WaitIdOptions::EXITED
                            | rustix::process::WaitIdOptions::NOWAIT,
                    ) {
                        Err(rustix::io::Errno::INTR) => continue,
                        result => break result,
                    }
                };
                let guard = reaper_gate
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Err(error) = status {
                    // A failed identity-preserving wait must not license another signal.
                    reaped.store(true, Ordering::SeqCst);
                    let _ = exit_tx.send(Some(PtyExit::unknown(format!(
                        "waiting for terminal child identity failed: {error}"
                    ))));
                    return;
                }
                if retain_pid_until_reader && !reaped.load(Ordering::SeqCst) {
                    // The shell exited and its output drained; don't leave same-group jobs that
                    // redirected their terminal descriptors running after the command completes.
                    let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
                }
                reaped.store(true, Ordering::SeqCst);
                Some(guard)
            } else {
                None
            };
            let status = child.wait();
            if status.is_ok() {
                reaped.store(true, Ordering::SeqCst);
            }
            #[cfg(windows)]
            if let Some(terminal) = &command_terminal {
                if status.is_err() {
                    let _ = child.kill();
                }
                // ClosePseudoConsole must run while another thread drains its output;
                // keeping the master alive until after reader EOF deadlocks on Windows.
                // Resume backpressure before closing, and drop outside the resize lock.
                terminal.resume_for_close();
                let master = terminal
                    .master
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take();
                drop(master);
            }
            match status {
                Ok(status) => {
                    let _ = exit_tx.send(Some(PtyExit::child(status.exit_code())));
                }
                Err(error) => {
                    let _ = exit_tx.send(Some(PtyExit::unknown(format!(
                        "waiting on this terminal's child failed ({error}), so this exit code is \
                         KAX's stand-in and not the process's"
                    ))));
                }
            }
        })
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    Ok(PtyHandle {
        channel: process,
        killer: Mutex::new(PtyKiller::Portable(killer)),
        exit: exit_rx,
        exited,
        reap_gate,
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        retain_pid_until_reader,
    })
}

/// Minimal Windows environment variables the outer sandbox broker (`node.exe` + `srt-win.exe`)
/// needs to launch when the caller supplied an explicit `options.env` allowlist. Secrets held by
/// the daemon are never included here.
#[cfg(windows)]
const WINDOWS_BROKER_BOOTSTRAP_ENV: &[&str] = &[
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "PATH",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "COMPUTERNAME",
    "USERNAME",
];

#[cfg(windows)]
fn dispatch_pty_chunk(chunk: &[u8], backlog: &Backlog, listeners: &Listeners) {
    if chunk.is_empty() {
        return;
    }
    let mut turn = backlog
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(held) = turn.as_mut() {
        held.extend_from_slice(chunk);
        if held.len() > BACKLOG_LIMIT {
            let excess = held.len() - BACKLOG_LIMIT;
            held.drain(..excess);
        }
        return;
    }
    let snapshot: Vec<Listener> = listeners
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .map(|(_, f)| Arc::clone(f))
        .collect();
    for listener in snapshot {
        listener(chunk);
    }
    drop(turn);
}

#[cfg(windows)]
fn spawn_sandboxed_windows_pty(
    options: &SpawnPtyOptions,
    watch_parent: bool,
    broker_override: Option<&std::path::Path>,
) -> Result<PtyHandle, std::io::Error> {
    use std::os::windows::process::CommandExt as _;
    use std::process::Stdio;
    use std::sync::atomic::AtomicUsize;

    let cwd = (!options.cwd.is_empty()).then(|| std::path::Path::new(&options.cwd));
    let mut policy = kax_process::sandbox::Policy::for_cwd(cwd);
    if let Some(env) = &options.env {
        policy.allow_managed_homes_from_env(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
    policy.forward_env = options
        .env
        .as_ref()
        .map(|env| env.keys().cloned().collect())
        .unwrap_or_default();
    if !policy
        .forward_env
        .iter()
        .any(|key| key.eq_ignore_ascii_case("TERM"))
    {
        policy.forward_env.push("TERM".to_string());
    }

    let parts = kax_process::sandbox::command_parts_pty(
        &options.file,
        policy,
        options.cols,
        options.rows,
        watch_parent,
        broker_override,
    )
    .map_err(std::io::Error::other)?;

    let mut cmd = kax_process::command(&parts.program);
    cmd.creation_flags(0x0800_0000);
    cmd.args(parts.args);
    cmd.args(&options.args);
    if !options.cwd.is_empty() {
        cmd.current_dir(&options.cwd);
    }
    if let Some(env) = &options.env {
        cmd.env_clear();
        for (key, value) in std::env::vars_os() {
            if key.to_str().is_some_and(|name| {
                WINDOWS_BROKER_BOOTSTRAP_ENV
                    .iter()
                    .any(|allowed| name.eq_ignore_ascii_case(allowed))
            }) {
                cmd.env(key, value);
            }
        }
        for (key, value) in env {
            cmd.env(key, value);
        }
    }
    let has_term = options
        .env
        .as_ref()
        .is_some_and(|env| env.keys().any(|k| k.eq_ignore_ascii_case("TERM")));
    if options.term.is_some() || !has_term {
        cmd.env(
            "TERM",
            options
                .term
                .clone()
                .unwrap_or_else(|| "xterm-256color".to_string()),
        );
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    let pid = child.id();
    let killer = match kax_process::sandbox::ProcessKiller::from_child(&child) {
        Ok(killer) => killer,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        killer.kill();
        let _ = child.wait();
        return Err(std::io::Error::other(
            "sandboxed Windows PTY broker stdio could not be captured",
        ));
    };

    let listeners: Listeners = Arc::new(Mutex::new(Vec::new()));
    let backlog: Backlog = Arc::new(Mutex::new(Some(Vec::new())));
    let paused = Arc::new((Mutex::new(false), Condvar::new()));
    let exited = Arc::new(AtomicBool::new(false));
    let writer: Arc<Mutex<Box<dyn std::io::Write + Send>>> = Arc::new(Mutex::new(Box::new(stdin)));

    let process = Arc::new(PtyProcess {
        master: Mutex::new(None),
        writer,
        listeners: Arc::clone(&listeners),
        next_listener: AtomicU64::new(0),
        backlog: Arc::clone(&backlog),
        backlog_open: AtomicBool::new(true),
        cols: AtomicU16::new(options.cols.max(1)),
        rows: AtomicU16::new(options.rows.max(1)),
        paused: Arc::clone(&paused),
        exited: Arc::clone(&exited),
        reader_closing: AtomicBool::new(false),
        framed_input: true,
        pid,
    });

    // Forward both ConPTY stdout and broker/runtime stderr into the same PTY byte stream, and
    // fire `on_reader_end` exactly once after both pipes have drained.
    let remaining_readers = Arc::new(AtomicUsize::new(2));
    let first_error: Arc<Mutex<Option<ReaderEnd>>> = Arc::new(Mutex::new(None));

    let spawn_pump = |name: String,
                      mut reader: Box<dyn std::io::Read + Send>,
                      listeners: Listeners,
                      backlog: Backlog,
                      paused: Arc<(Mutex<bool>, Condvar)>,
                      remaining: Arc<AtomicUsize>,
                      first_error: Arc<Mutex<Option<ReaderEnd>>>,
                      on_reader_end: Option<ReaderEndSink>|
     -> Result<(), std::io::Error> {
        std::thread::Builder::new()
            .name(name)
            .spawn(move || {
                let mut buf = [0u8; 8192];
                let end = loop {
                    {
                        let (lock, notify) = &*paused;
                        let mut is_paused = lock
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        while *is_paused {
                            is_paused = notify
                                .wait(is_paused)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                    }
                    match reader.read(&mut buf) {
                        Ok(0) => break ReaderEnd::Eof,
                        Err(error) => break ReaderEnd::Error(error.to_string()),
                        Ok(n) => dispatch_pty_chunk(&buf[..n], &backlog, &listeners),
                    }
                };
                if matches!(end, ReaderEnd::Error(_)) {
                    let mut slot = first_error
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if slot.is_none() {
                        *slot = Some(end.clone());
                    }
                }
                if remaining.fetch_sub(1, Ordering::SeqCst) == 1 {
                    if let Some(sink) = on_reader_end {
                        let reported = first_error
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .take()
                            .unwrap_or(end);
                        sink.report(reported);
                    }
                }
            })
            .map(|_| ())
            .map_err(|e| std::io::Error::other(e.to_string()))
    };

    if let Err(error) = spawn_pump(
        format!("kax-pty-read-{pid}"),
        Box::new(stdout),
        Arc::clone(&listeners),
        Arc::clone(&backlog),
        Arc::clone(&paused),
        Arc::clone(&remaining_readers),
        Arc::clone(&first_error),
        options.on_reader_end.clone(),
    )
    .and_then(|()| {
        spawn_pump(
            format!("kax-pty-err-{pid}"),
            Box::new(stderr),
            listeners,
            backlog,
            paused,
            remaining_readers,
            first_error,
            options.on_reader_end.clone(),
        )
    }) {
        killer.kill();
        let _ = child.wait();
        return Err(error);
    }

    let (exit_tx, exit_rx) = tokio::sync::watch::channel(None);
    let reaped = Arc::clone(&exited);
    let reap_gate = Arc::new(Mutex::new(()));
    let command_terminal = watch_parent.then(|| Arc::clone(&process));
    std::thread::Builder::new()
        .name(format!("kax-pty-wait-{pid}"))
        .spawn(move || {
            let status = child.wait();
            if status.is_ok() {
                reaped.store(true, Ordering::SeqCst);
            }
            if let Some(terminal) = &command_terminal {
                if status.is_err() {
                    let _ = child.kill();
                }
                terminal.resume_for_close();
            }
            match status {
                Ok(status) => {
                    let code = status
                        .code()
                        .and_then(|c| u32::try_from(c).ok())
                        .unwrap_or(1);
                    let _ = exit_tx.send(Some(PtyExit::child(code)));
                }
                Err(error) => {
                    let _ = exit_tx.send(Some(PtyExit::unknown(format!(
                        "waiting on this sandboxed terminal's broker failed ({error}), so this \
                         exit code is KAX's stand-in and not the process's"
                    ))));
                }
            }
        })
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    Ok(PtyHandle {
        channel: process,
        killer: Mutex::new(PtyKiller::Sandbox(killer)),
        exit: exit_rx,
        exited,
        reap_gate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn a_sandboxed_windows_pty_fails_closed_when_the_runtime_is_missing() {
        const PROBE: &str = "KAX_TEST_SANDBOX_PTY";
        if std::env::var_os(PROBE).is_none() {
            use std::os::windows::process::CommandExt as _;
            let mut command = kax_process::command(std::env::current_exe().unwrap());
            command.creation_flags(0x0800_0000);
            let missing = std::env::temp_dir().join("kax-missing-sandbox-runtime-cli.js");
            let output = command
                .args([
                    "--exact",
                    "pty::process::tests::a_sandboxed_windows_pty_fails_closed_when_the_runtime_is_missing",
                    "--nocapture",
                ])
                .env(PROBE, "1")
                .env("KAX_SANDBOX", "on")
                .env("KAX_SANDBOX_RUNTIME", &missing)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let error = spawn_pty(&echo()).expect_err("sandboxed Windows PTY must fail closed");
        assert!(error.to_string().contains("sandbox runtime"), "{error}");
    }

    /// The fence, asserted for **both** platforms from whichever one is running the suite: a
    /// `.cmd` handed to a PTY spawn on Windows is refused with the reason, and the same name on
    /// POSIX is an ordinary program with no `cmd.exe` anywhere to re-parse it.
    #[test]
    fn a_batch_shim_is_refused_at_the_pty_spawn_on_windows_only() {
        let refusal = batch_shim_refusal(r"C:\npm\gemini.cmd", Platform::Windows)
            .expect("a Windows PTY spawn refuses a shim");
        assert!(refusal.contains(r"C:\npm\gemini.cmd"), "{refusal}");
        assert!(refusal.contains("cmd.exe"), "{refusal}");
        assert!(refusal.contains("CVE-2024-24576"), "{refusal}");
        assert_eq!(
            batch_shim_refusal(r"C:\p\claude.exe", Platform::Windows),
            None
        );
        assert_eq!(
            batch_shim_refusal("/opt/agent/gemini.cmd", Platform::Posix),
            None
        );
    }

    /// …and the fence is wired into the spawn rather than only tested as a function. Windows-gated
    /// deliberately: on POSIX there is nothing to refuse, which the test above already asserts.
    #[cfg(windows)]
    #[test]
    fn spawn_pty_refuses_a_shim_before_it_reaches_portable_pty() {
        let mut options = echo();
        options.file = r"C:\npm\gemini.cmd".to_string();
        let err = spawn_pty(&options).expect_err("the fence must fire");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert!(err.to_string().contains("CVE-2024-24576"), "{err}");
    }

    /// [`echo`], but only after `delay_ms` — for a test that must subscribe before the output exists.
    fn echo_after(delay_ms: u64) -> SpawnPtyOptions {
        let args = if cfg!(windows) {
            // `ping -n N` waits about N-1 seconds; `cmd` has no sub-second sleep.
            let pings = delay_ms.div_ceil(1000) + 1;
            vec![
                "/c".to_string(),
                format!("ping -n {pings} 127.0.0.1 >NUL & echo kax-pty-ok"),
            ]
        } else {
            vec![
                "-c".to_string(),
                format!("sleep {}; echo kax-pty-ok", delay_ms as f64 / 1000.0),
            ]
        };
        SpawnPtyOptions { args, ..echo() }
    }

    /// A program every platform has, that writes something and exits.
    fn echo() -> SpawnPtyOptions {
        let (file, args) = if cfg!(windows) {
            (
                "cmd.exe".to_string(),
                vec!["/c".to_string(), "echo kax-pty-ok".to_string()],
            )
        } else {
            (
                "/bin/sh".to_string(),
                vec!["-c".to_string(), "echo kax-pty-ok".to_string()],
            )
        };
        SpawnPtyOptions {
            file,
            args,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
            env: None,
            term: None,
            on_reader_end: None,
        }
    }

    #[tokio::test]
    async fn a_child_writes_bytes_to_every_subscriber_and_then_exits() {
        let handle = spawn_pty(&echo()).expect("a PTY and a shell");
        let seen = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&seen);
        let channel = handle.channel();
        let _sub = channel.on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        // Ten seconds is thirty times the measured 250 ms for this child *once the start-up DSR is
        // answered*, and this assertion is the regression fence for that: with the answer removed,
        // the same child had not run at all after three seconds and never would.
        let exit = tokio::time::timeout(std::time::Duration::from_secs(10), handle.wait())
            .await
            .expect("the child must exit");
        assert_eq!(exit.exit_code, 0);
        // Give the reader thread a moment to drain what the child wrote before it closed.
        for _ in 0..100 {
            if String::from_utf8_lossy(&seen.lock().unwrap()).contains("kax-pty-ok") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let text = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
        assert!(text.contains("kax-pty-ok"), "the PTY produced {text:?}");
    }

    /// **Issue #735.** Bytes the child wrote before anybody subscribed reach the first subscriber.
    ///
    /// The test above subscribes a few microseconds after `spawn_pty` returns, and on Linux the
    /// child regularly won that race: `echo` wrote, the reader thread read it, dispatched it to an
    /// empty listener list, and the marker was gone before `on_data` attached. The daemon's own
    /// `PtyBridge` subscribes in the same order, so a fast child's first output — a shell prompt, a
    /// CLI that fails on start-up — was lost there too.
    ///
    /// Here the race is not left to chance: the subscription is taken only after the child has
    /// exited **and** the reader has reported the end of the stream, so every byte the child wrote
    /// has already been read by the time anybody listens. Without the pre-subscription backlog this
    /// is red on every run off Windows (established on macOS by running it against the unfixed
    /// reader). On Windows the read ends only with the pseudoconsole, so a settle delay stands in
    /// for that barrier and the test is a strong likelihood there rather than a certainty.
    #[tokio::test]
    async fn bytes_written_before_the_first_subscription_reach_the_first_subscriber() {
        let (ended_tx, ended_rx) = std::sync::mpsc::channel::<()>();
        let ended_tx = Mutex::new(ended_tx);
        let mut options = echo();
        options.on_reader_end = Some(ReaderEndSink::new(move |_| {
            let _ = ended_tx.lock().expect("sender").send(());
        }));
        let handle = spawn_pty(&options).expect("a PTY and a shell");
        let exit = tokio::time::timeout(std::time::Duration::from_secs(10), handle.wait())
            .await
            .expect("the child must exit");
        assert_eq!(exit.exit_code, 0);
        // On Unix the child's exit closes the last slave descriptor, so the read loop ends on its
        // own and says so; waiting for that proves the bytes were read before the subscription.
        // On Windows the read ends only with the pseudoconsole (see the #222 test below), so a
        // settle delay stands in for it — see the doc comment for what that costs.
        if cfg!(windows) {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        } else {
            tokio::task::spawn_blocking(move || {
                ended_rx.recv_timeout(std::time::Duration::from_secs(10))
            })
            .await
            .expect("join")
            .expect("the reader must report the end of the stream");
        }

        let seen = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&seen);
        let _sub = handle.channel().on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        let text = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
        assert!(
            text.contains("kax-pty-ok"),
            "output written before the first subscription was dropped; the subscriber got {text:?}"
        );

        // …and exactly once: a second subscriber is a later viewer, not a replay target. Replay to
        // late viewers is the daemon ring's job, and a second copy here would double it.
        let again = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&again);
        let _second = handle.channel().on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        assert!(
            again.lock().unwrap().is_empty(),
            "the backlog was delivered twice"
        );
    }

    /// **`on_live_data` does not take the backlog** — a byte counter subscribed before the
    /// daemon's bridge must not leave the bridge with nothing (issue #735, raised by an independent
    /// review of the first version, which let any first subscriber claim it).
    #[tokio::test]
    async fn a_live_only_subscriber_leaves_the_backlog_for_the_first_real_one() {
        let (ended_tx, ended_rx) = std::sync::mpsc::channel::<()>();
        let ended_tx = Mutex::new(ended_tx);
        let mut options = echo();
        options.on_reader_end = Some(ReaderEndSink::new(move |_| {
            let _ = ended_tx.lock().expect("sender").send(());
        }));
        let handle = spawn_pty(&options).expect("a PTY and a shell");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), handle.wait()).await;
        if cfg!(windows) {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        } else {
            tokio::task::spawn_blocking(move || {
                ended_rx.recv_timeout(std::time::Duration::from_secs(10))
            })
            .await
            .expect("join")
            .expect("the reader must report the end of the stream");
        }
        let counted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let tally = Arc::clone(&counted);
        let _counter = handle.channel().on_live_data(Box::new(move |chunk| {
            tally.fetch_add(chunk.len(), Ordering::SeqCst);
        }));
        assert_eq!(
            counted.load(Ordering::SeqCst),
            0,
            "a live-only subscriber was handed the backlog"
        );
        let seen = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&seen);
        let _viewer = handle.channel().on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        let text = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
        assert!(
            text.contains("kax-pty-ok"),
            "the first real subscriber lost the backlog: {text:?}"
        );
    }

    /// The start-up DSR is cut out of the chunk it arrived in, and nothing else is.
    #[test]
    fn the_answered_startup_query_is_cut_out_of_its_chunk_and_the_rest_is_kept() {
        assert_eq!(
            without_first(b"ab\x1b[6ncd", DSR_QUERY),
            Some(b"abcd".to_vec())
        );
        assert_eq!(without_first(b"\x1b[6n", DSR_QUERY), Some(Vec::new()));
        // Only the first: a second query in the same read is the application's, not ConPTY's.
        assert_eq!(
            without_first(b"\x1b[6nx\x1b[6n", DSR_QUERY),
            Some(b"x\x1b[6n".to_vec())
        );
        assert_eq!(without_first(b"no query here", DSR_QUERY), None);
    }

    /// An **interactive** shell, which reads its commands from the PTY rather than from argv.
    fn interactive_shell() -> SpawnPtyOptions {
        let (file, args) = if cfg!(windows) {
            ("cmd.exe".to_string(), Vec::new())
        } else {
            ("/bin/sh".to_string(), vec!["-i".to_string()])
        };
        SpawnPtyOptions {
            file,
            args,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
            env: None,
            term: None,
            on_reader_end: None,
        }
    }

    #[tokio::test]
    async fn a_keystroke_written_to_the_master_reaches_the_child() {
        // **The write half had no test at all** until a live `pty.attach` run found bytes coming out
        // and nothing going in. Every other test here reads; `PtyChannel::write` is the other
        // direction and it is what `pty.input` ultimately calls, so a fake that recorded a `Vec<u8>`
        // could never have caught a master whose writer went nowhere.
        let handle = spawn_pty(&interactive_shell()).expect("a PTY and a shell");
        let seen = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&seen);
        let channel = handle.channel();
        let _sub = channel.on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        // Let the shell draw its banner and prompt before typing into it.
        tokio::time::sleep(std::time::Duration::from_millis(750)).await;
        channel.write(
            b"echo kax-write-ok
",
        );
        let mut text = String::new();
        for _ in 0..150 {
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            text = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
            if text.contains("kax-write-ok") {
                break;
            }
        }
        handle.kill();
        assert!(
            text.contains("kax-write-ok"),
            "nothing typed into the master reached the child; the terminal produced {text:?}"
        );
    }

    #[tokio::test]
    async fn dropping_a_subscription_stops_delivery() {
        // A child that has not written yet, and a control subscriber that stays — it takes the
        // pre-subscription backlog (issue #735), and it proves the output really did arrive live
        // after the drop. Without both, this passes whenever the child is quick enough that
        // everything it wrote was already in the backlog, whether or not a drop does anything.
        let handle = spawn_pty(&echo_after(500)).expect("a PTY and a shell");
        let channel = handle.channel();
        let control = Arc::new(Mutex::new(Vec::<u8>::new()));
        let sink = Arc::clone(&control);
        let _control = channel.on_data(Box::new(move |chunk| {
            sink.lock().unwrap().extend_from_slice(chunk);
        }));
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = Arc::clone(&count);
        let sub = channel.on_data(Box::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
        }));
        drop(sub);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(30), handle.wait()).await;
        for _ in 0..100 {
            if String::from_utf8_lossy(&control.lock().unwrap()).contains("kax-pty-ok") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let text = String::from_utf8_lossy(&control.lock().unwrap()).into_owned();
        assert!(
            text.contains("kax-pty-ok"),
            "the output never arrived, so nothing was tested: {text:?}"
        );
        assert_eq!(
            count.load(Ordering::SeqCst),
            0,
            "an unsubscribed listener still fired"
        );
    }

    #[tokio::test]
    async fn resize_moves_the_reported_geometry_and_never_reports_one_the_child_was_not_told() {
        // The property `cols`/`rows` being getters exists for: a consumer that cached them would
        // letterbox every viewer against a geometry the child no longer has.
        let handle = spawn_pty(&echo()).expect("a PTY and a shell");
        let channel = handle.channel();
        assert_eq!((channel.cols(), channel.rows()), (80, 24));
        assert!(channel.resize(120, 40));
        assert_eq!((channel.cols(), channel.rows()), (120, 40));
        handle.kill();
    }

    #[tokio::test]
    async fn killing_twice_and_killing_an_exited_child_are_both_no_ops() {
        let handle = spawn_pty(&echo()).expect("a PTY and a shell");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(30), handle.wait()).await;
        handle.kill();
        handle.kill();
    }

    /// **Issue #222.** The read loop's exit is reported, not returned from.
    ///
    /// Two things are deliberately *not* asserted here, and both are platform facts rather than
    /// properties of this code:
    ///
    /// - **Which reason.** The same ordinary end is `Ok(0)` on one platform and `EIO` on another (see
    ///   [`ReaderEnd`]), so pinning one would test the host. What must hold everywhere is that
    ///   somebody is told *at all* — before this the loop's only exit was a bare `return`.
    /// - **That a child exiting is enough to end the read.** It is on Unix, where the last slave
    ///   descriptor closing makes the master unreadable; it is not on Windows, where the read ends
    ///   when the *pseudoconsole* does. So the master is dropped here as well, which ends the loop on
    ///   both — and is what daemon shutdown does to every terminal it still owns.
    #[tokio::test]
    async fn the_reader_reports_the_end_of_the_byte_stream_instead_of_returning_in_silence() {
        let told: Arc<Mutex<Vec<ReaderEnd>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&told);
        let mut options = echo();
        options.on_reader_end = Some(ReaderEndSink::new(move |end| {
            sink.lock().expect("told").push(end);
        }));
        let handle = spawn_pty(&options).expect("a PTY and a shell");
        let exit = tokio::time::timeout(std::time::Duration::from_secs(30), handle.wait())
            .await
            .expect("the child must exit");
        // A real exit, so the code is the child's and nothing is standing in for it.
        assert_eq!(exit.synthetic, None, "a reaped child's status is its own");
        drop(handle);
        for _ in 0..250 {
            if !told.lock().expect("told").is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let told = told.lock().expect("told").clone();
        assert_eq!(
            told.len(),
            1,
            "the end is reported exactly once, got {told:?}"
        );
        // Whichever it was, it has to *say* something a reader can put in a sentence.
        assert!(!told[0].describe().is_empty());
    }

    /// **Issue #222.** A code KAX invented must not read as the child's own.
    ///
    /// `waitpid` cannot be made to fail from a test — which is exactly why the old
    /// `child.wait().map_or(1, …)` survived so long — so what is asserted here is the property that
    /// made it a defect: a real exit 1 and a stand-in 1 are different values. With `PtyExit` back to
    /// a bare code these two are `==`, and no test anywhere can tell them apart.
    #[test]
    fn a_status_kax_had_to_invent_is_not_equal_to_the_same_code_from_a_child() {
        let crashed = PtyExit::child(1);
        let lost = PtyExit::unknown("waiting on this terminal's child failed (EINVAL)");
        assert_eq!(
            crashed.exit_code, lost.exit_code,
            "the codes are the same; that is the trap"
        );
        assert_ne!(crashed, lost);
        assert!(!crashed.is_synthetic());
        assert!(lost.is_synthetic());
        assert!(lost
            .synthetic
            .as_deref()
            .unwrap_or_default()
            .contains("EINVAL"));
    }

    #[tokio::test]
    async fn pause_and_resume_are_offered_by_a_real_channel() {
        // Presence is the capability: a daemon that finds `pause` absent bounds its own buffer
        // instead. A real PTY has to answer yes, or every viewer falls back to buffering.
        let handle = spawn_pty(&waiting_for_input()).expect("a PTY and a shell");
        let channel = handle.channel();
        assert!(channel.pause());
        assert!(channel.resume());
        handle.kill();
    }

    fn waiting_for_input() -> SpawnPtyOptions {
        let args = if cfg!(windows) {
            vec!["/c".into(), "set /p kax=".into()]
        } else {
            vec!["-c".into(), "read kax".into()]
        };
        SpawnPtyOptions { args, ..echo() }
    }

    #[tokio::test]
    async fn closing_a_console_rejects_new_pauses_without_retiring_a_live_child() {
        let handle = spawn_pty(&waiting_for_input()).expect("a PTY and a shell");
        assert!(handle.channel.pause());
        // A wait failure starts console closure without proving the child has exited.
        handle.channel.resume_for_close();
        assert!(!handle.exited.load(Ordering::SeqCst));
        assert!(
            !handle.channel.pause(),
            "ClosePseudoConsole must keep draining"
        );
        assert!(!*handle.channel.paused.0.lock().unwrap());
        handle.kill();
        tokio::time::timeout(std::time::Duration::from_secs(10), handle.wait())
            .await
            .expect("closure must leave a live child's held killer usable");
    }
}
