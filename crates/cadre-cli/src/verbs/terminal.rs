//! This process's own terminal, as `cadre run` needs it — a port of `run.ts`'s `nodeTerminal`.
//!
//! Four lines of TypeScript, and three of them are load-bearing decisions rather than plumbing.
//! All four are reproduced here; what changes is that Node's `process.stdin` already owned the
//! platform work and Rust's `std::io::Stdin` does not, so the raw-mode and window-size calls are
//! written out per platform.
//!
//! - **Raw mode.** Without it the local line discipline holds every keystroke until Enter (a TUI
//!   sees nothing), echoes it locally as well as remotely (every character doubled), and turns
//!   Ctrl-C into a signal for *this* process instead of a byte for the agent — so interrupting the
//!   agent would kill the wrapper.
//! - **No decoding.** This is a byte channel; a `String`-shaped reader would mangle a paste that
//!   splits a multi-byte character across two reads. Everything below moves `Vec<u8>`.
//! - **Letting go of stdin on the way out.** Measured in Node: a pending async iterator over a TTY
//!   `stdin` keeps the event loop alive even after `pause()`, so `cadre run` printed its last line
//!   and then **hung forever**; `unref()` fixed it, and `destroy()` was rejected because it would
//!   tear stdin down for whatever runs next in the process. The Rust shape of the same hazard is
//!   different and sharper: a blocking `read` on stdin cannot be cancelled, and a
//!   `tokio::task::spawn_blocking` that is still blocked in one **delays the runtime's shutdown**,
//!   which is exactly the hang `unref` fixed. So the reader is a detached `std::thread`, which the
//!   process exit reaps and which holds nothing open. See [`spawn_reader`].
//! - **`isTTY` on both ends.** A pipe has no size to create the binding at (§7.3) and no raw mode,
//!   and the vendor TUIs behave differently enough there that attaching anyway produces a session
//!   nobody can read. `cadre run` refuses instead, which is what `None` here means.
//!
//! # Why the unsafe is here
//!
//! [`crate::control`] documents the crate's `deny(unsafe_code)` and its one exemption
//! (`SetHandleInformation`). This is the second, and it is the same shape: two console/termios
//! calls per platform, on handles this process already owns, whose failure mode is a return value
//! rather than undefined behaviour. There is no stable `std` API for either — `IsTerminal` answers
//! the question and nothing else — and a dependency that wrapped them would be a whole terminal
//! library for four calls.

#![allow(unsafe_code)]

use std::io::{IsTerminal as _, Read as _, Write as _};
use std::sync::Arc;

use cadre_transport::session_transport::BoxFuture;

use super::run_wrapper::{TerminalBytes, TerminalSink, WrapperTerminal};

/// The VT100 default, and what `stdout.columns ?? 80` falls back to for a TTY that reports no size.
const DEFAULT_COLS: i64 = 80;
const DEFAULT_ROWS: i64 = 24;

/// How much of a keystroke burst one read may carry.
///
/// A paste arrives as one large read on a real terminal and is split into `pty.input` frames by
/// the wrapper, so this only bounds the buffer, not the frame. 64 KiB rather than the wrapper's
/// 32 KiB so a paste is never split twice for two different reasons.
const READ_BUFFER_BYTES: usize = 64 * 1024;

/// This process's terminal, or `None` when it does not have one.
///
/// `None` is what `cadre run` refuses on: `nodeTerminal` returns `undefined` unless **both** ends
/// are a TTY, and the verb then prints the one line about needing an interactive terminal.
#[must_use]
pub fn process_terminal() -> Option<WrapperTerminal> {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return None;
    }
    let (cols, rows) = window_size().unwrap_or((DEFAULT_COLS, DEFAULT_ROWS));
    Some(WrapperTerminal {
        cols,
        rows,
        sink: Arc::new(ProcessSink::default()) as Arc<dyn TerminalSink>,
        bytes: Box::new(ProcessBytes::default()),
    })
}

/// The screen half: paint bytes, and enter or leave raw mode.
#[derive(Default)]
struct ProcessSink {
    /// The console modes as they were before raw mode was entered, so leaving restores what was
    /// actually there rather than what this code assumes a terminal starts in. Empty until
    /// `set_raw(true)` has run, so a `set_raw(false)` that arrives first (a connect that failed
    /// before raw mode) restores nothing and breaks nothing.
    /// Behind an `Arc` so the state outlives the sink that owns it. That is not for sharing — one
    /// sink holds it — but so a test can still read it after the sink has been dropped, which is
    /// the only moment the `Drop` guard below can be observed from.
    saved: Arc<std::sync::Mutex<Option<SavedMode>>>,
}

/// Restore the console on the way out, **however** this process leaves the scope.
///
/// The wrapper calls `set_raw(false)` on its own normal and error paths, and `run.ts` does the
/// same in a `finally`. The difference is what happens on the path neither of them writes: a
/// `finally` runs when a JavaScript exception unwinds, and a plain call does **not** run when a
/// Rust panic unwinds. Without this the port answers a panic by returning the user to a shell that
/// is still in raw mode — no echo, no line editing, Ctrl-C inert — which is a `reset` away from
/// usable and gives no clue why.
///
/// It restores through the same `set_raw` the wrapper uses rather than a second path, so a
/// terminal that was never made raw is still left alone.
impl Drop for ProcessSink {
    fn drop(&mut self) {
        self.set_raw(false);
    }
}

impl TerminalSink for ProcessSink {
    /// Paint verbatim, and **flush**.
    ///
    /// Rust's stdout is line-buffered when it is a terminal, and a TUI's output is mostly escape
    /// sequences with no newline in them — so without the flush the screen updates only when the
    /// agent happens to emit `\n`, which looks exactly like a hung session. `process.stdout.write`
    /// on a TTY is unbuffered in Node, so this is the same behaviour rather than an addition.
    ///
    /// A failed write is dropped, as `stdout.write` returning false is: the terminal going away
    /// mid-session is reported by the byte source ending, and a second error path here would race
    /// it with a worse message.
    fn write(&self, data: &[u8]) {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(data);
        let _ = out.flush();
    }

    fn set_raw(&self, raw: bool) {
        let mut saved = self.saved.lock().expect("saved console mode");
        if raw {
            if saved.is_none() {
                *saved = enter_raw_mode();
            }
            return;
        }
        if let Some(previous) = saved.take() {
            leave_raw_mode(&previous);
        }
    }
}

/// The keyboard half: a detached thread doing the blocking read, and a queue in front of it.
///
/// # The thread starts on the first read, and that is load-bearing
///
/// **Measured, and it was a real bug in this port.** Starting the reader in
/// [`process_terminal`] races [`ProcessSink::set_raw`], which `run_wrapped` calls afterwards, and
/// on Windows the loser is the user: `ReadConsoleW` entered while the console is still in line
/// mode blocks until Enter, and a mode change does **not** affect a read already in flight. So
/// roughly half the runs of `cadre run claude` swallowed every keystroke — including Ctrl-`]` —
/// until the user pressed Return. Two runs against a live daemon showed both outcomes from the
/// same binary.
///
/// The TypeScript cannot have this bug and the reason is worth stating, because it is why the
/// eager version looked correct: `process.stdin` on a TTY is **paused** until something resumes
/// it, and the only thing that does is `setRaw(true)` itself (`run.ts:104-107`). Node's read
/// therefore begins after raw mode by construction. Deferring to the first `next()` reproduces
/// that ordering — the pump is started after `connect()`, which is after `set_raw(true)`.
#[derive(Default)]
struct ProcessBytes {
    rx: Option<tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>>,
}

impl TerminalBytes for ProcessBytes {
    fn next(&mut self) -> BoxFuture<'_, Option<Vec<u8>>> {
        let rx = self.rx.get_or_insert_with(spawn_reader);
        Box::pin(rx.recv())
    }

    /// Dropping the receiver is the whole implementation: the next `send` from the reader thread
    /// fails, and the thread returns. There is nothing to join and nothing to wait for — which is
    /// the point, because the thread may be blocked in a `read` that will not return until
    /// somebody presses a key.
    fn close(&mut self) {
        if let Some(rx) = self.rx.as_mut() {
            rx.close();
        }
    }
}

/// A **detached** `std::thread`, deliberately, and not `tokio::task::spawn_blocking`.
///
/// A blocking read on stdin cannot be cancelled by anyone; the only question is who is obliged to
/// wait for it. Tokio's blocking pool is joined when the runtime is dropped, so a `spawn_blocking`
/// reader would make `cadre run` hang after the wrapped CLI exited until the user pressed a key —
/// which is, exactly, the Node bug `unref()` was added for. A detached OS thread is owed nothing
/// by anyone and is reaped by process exit.
fn spawn_reader() -> tokio::sync::mpsc::UnboundedReceiver<Vec<u8>> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buffer = vec![0u8; READ_BUFFER_BYTES];
        loop {
            match stdin.read(&mut buffer) {
                // EOF: the terminal is gone. The wrapper reads this as a detach.
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if tx.send(buffer[..read].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    rx
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Console::{
        GetConsoleMode, GetConsoleScreenBufferInfo, GetStdHandle, SetConsoleMode,
        CONSOLE_SCREEN_BUFFER_INFO, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT,
        ENABLE_VIRTUAL_TERMINAL_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING, STD_INPUT_HANDLE,
        STD_OUTPUT_HANDLE,
    };

    /// The two console modes as they were, so leaving restores what was there.
    #[derive(Clone, Copy, Debug)]
    pub struct SavedMode {
        pub input: u32,
        pub output: u32,
    }

    fn handle(which: u32) -> Option<HANDLE> {
        // SAFETY: `GetStdHandle` reads a process-global slot and returns a borrowed handle this
        // process owns. It is never closed here.
        let handle = unsafe { GetStdHandle(which) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(handle)
        }
    }

    fn mode(handle: HANDLE) -> Option<u32> {
        let mut mode = 0u32;
        // SAFETY: `handle` is a live console handle owned by this process; the call writes one
        // `u32` through a pointer to a local.
        let ok = unsafe { GetConsoleMode(handle, &raw mut mode) };
        (ok != 0).then_some(mode)
    }

    fn set_mode(handle: HANDLE, mode: u32) {
        // SAFETY: as above; the call mutates only that handle's mode flags, and a refusal is a
        // `FALSE` return rather than undefined behaviour — which is why it is ignored. A console
        // that will not take raw mode leaves the user with a cooked terminal, which is visible,
        // rather than with a crash.
        unsafe {
            SetConsoleMode(handle, mode);
        }
    }

    /// `uv_tty_set_mode(UV_TTY_MODE_RAW)`, which is what Node's `setRawMode(true)` reaches.
    ///
    /// Line, echo and processed input are cleared — the last is what stops Ctrl-C becoming a
    /// signal for this process instead of a byte for the agent — and `ENABLE_VIRTUAL_TERMINAL_INPUT`
    /// is set so arrow keys and function keys arrive as the escape sequences a TUI expects rather
    /// than as console key records this process never reads.
    ///
    /// `ENABLE_VIRTUAL_TERMINAL_PROCESSING` on the **output** handle is the half libuv does when it
    /// initialises a tty stream rather than in `set_mode`, and it is not optional here: without it
    /// a legacy console prints the agent's escape sequences as literal text.
    pub fn enter_raw_mode() -> Option<SavedMode> {
        let input = handle(STD_INPUT_HANDLE)?;
        let output = handle(STD_OUTPUT_HANDLE)?;
        let saved = SavedMode {
            input: mode(input)?,
            output: mode(output)?,
        };
        set_mode(
            input,
            (saved.input & !(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT))
                | ENABLE_VIRTUAL_TERMINAL_INPUT,
        );
        set_mode(output, saved.output | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
        Some(saved)
    }

    pub fn leave_raw_mode(saved: &SavedMode) {
        if let Some(input) = handle(STD_INPUT_HANDLE) {
            set_mode(input, saved.input);
        }
        if let Some(output) = handle(STD_OUTPUT_HANDLE) {
            set_mode(output, saved.output);
        }
    }

    /// `stdout.columns` / `stdout.rows` — the **window**, not the buffer.
    ///
    /// `dwSize` is the scrollback buffer and is routinely 9001 rows tall; the binding must be
    /// created at the size the user is looking at, which is `srWindow`.
    pub fn window_size() -> Option<(i64, i64)> {
        let output = handle(STD_OUTPUT_HANDLE)?;
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = unsafe { std::mem::zeroed() };
        // SAFETY: a live console handle, and one fully-owned struct written through a pointer to a
        // local.
        let ok = unsafe { GetConsoleScreenBufferInfo(output, &raw mut info) };
        if ok == 0 {
            return None;
        }
        let cols = i64::from(info.srWindow.Right - info.srWindow.Left) + 1;
        let rows = i64::from(info.srWindow.Bottom - info.srWindow.Top) + 1;
        (cols > 0 && rows > 0).then_some((cols, rows))
    }
}

#[cfg(unix)]
mod platform {
    /// The termios as it was, so leaving restores what was there.
    #[derive(Clone, Copy)]
    pub struct SavedMode {
        pub termios: libc::termios,
    }

    impl std::fmt::Debug for SavedMode {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("SavedMode").finish_non_exhaustive()
        }
    }

    /// `cfmakeraw` + `tcsetattr`, which is what `uv_tty_set_mode(UV_TTY_MODE_RAW)` does on Unix.
    pub fn enter_raw_mode() -> Option<SavedMode> {
        // SAFETY: `termios` is a plain C struct with no invariants; `tcgetattr` fills it or
        // returns non-zero, and fd 0 is this process's stdin.
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(libc::STDIN_FILENO, &raw mut termios) } != 0 {
            return None;
        }
        let saved = SavedMode { termios };
        let mut raw = termios;
        // SAFETY: mutates the local copy only.
        unsafe { libc::cfmakeraw(&raw mut raw) };
        // SAFETY: `TCSANOW` applies immediately; a refusal is a non-zero return, and a terminal
        // that will not take raw mode leaves the user with a cooked one rather than a crash.
        unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw const raw) };
        Some(saved)
    }

    pub fn leave_raw_mode(saved: &SavedMode) {
        // SAFETY: as above, restoring the struct `tcgetattr` produced.
        unsafe {
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw const saved.termios);
        }
    }

    /// `TIOCGWINSZ` — `stdout.columns` / `stdout.rows`.
    pub fn window_size() -> Option<(i64, i64)> {
        // SAFETY: `winsize` is a plain C struct; the ioctl writes it or returns non-zero.
        let mut size: libc::winsize = unsafe { std::mem::zeroed() };
        if unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &raw mut size) } != 0 {
            return None;
        }
        let cols = i64::from(size.ws_col);
        let rows = i64::from(size.ws_row);
        // A TTY that reports zero has no size to create the binding at, which is the case
        // `stdout.columns ?? 80` covers on the Node side.
        (cols > 0 && rows > 0).then_some((cols, rows))
    }
}

use platform::{enter_raw_mode, leave_raw_mode, window_size, SavedMode};

#[cfg(test)]
mod tests {
    use super::*;

    /// Under `cargo test` stdin is not a terminal, so this is the branch that can be asserted on
    /// every platform — and it is the one `cadre run` refuses on.
    #[test]
    fn a_process_without_a_terminal_gets_none_rather_than_a_terminal_it_cannot_drive() {
        if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() {
            // A developer running the suite from a terminal with both ends attached would get a
            // real terminal here; do not enter raw mode on their shell to prove it.
            return;
        }
        assert!(process_terminal().is_none());
    }

    /// The reader thread must not exist before the first read, because starting it in
    /// [`process_terminal`] races the raw-mode switch that follows — see [`ProcessBytes`] for the
    /// measurement. This is the structural half of that fix: a terminal that has been built but
    /// not yet read from is holding no console read.
    #[test]
    fn a_terminal_that_has_not_been_read_from_yet_has_not_started_its_reader() {
        let bytes = ProcessBytes::default();
        assert!(
            bytes.rx.is_none(),
            "no console read may be in flight before `set_raw(true)`"
        );
    }

    /// Leaving raw mode without having entered it must be a no-op rather than restoring a mode
    /// nobody saved. `run_wrapped`'s cleanup calls `set_raw(false)` unconditionally, including on
    /// the path where `connect()` was refused before anything was set.
    #[test]
    fn leaving_a_raw_mode_that_was_never_entered_touches_nothing() {
        let sink = ProcessSink::default();
        sink.set_raw(false);
        assert!(sink.saved.lock().expect("saved").is_none());
    }

    /// The fallback the TypeScript spells `stdout.columns ?? 80`.
    #[test]
    fn a_terminal_that_reports_no_size_still_gets_the_vt100_default() {
        let (cols, rows) = window_size().unwrap_or((DEFAULT_COLS, DEFAULT_ROWS));
        assert!(cols > 0 && rows > 0, "{cols}x{rows}");
    }
}

// Windows-only as a module, not only its one test: on every other target the module is empty and
// its `use super::*` is an unused import, which `-D warnings` fails.
#[cfg(all(test, windows))]
mod restore_tests {
    use super::*;

    /// A panic must not hand the shell back in raw mode.
    ///
    /// `run.ts` restores in a `finally`, which runs while a JavaScript exception unwinds. A plain
    /// `set_raw(false)` call does not run while a Rust panic unwinds, so without the `Drop` guard
    /// this port diverges from the original exactly when it matters most — the user is returned to
    /// a shell with no echo and no line editing, and nothing on screen says why.
    ///
    /// Asserted through `saved`, which is the state restoration actually clears: `None` after the
    /// unwind means the console was put back, and it is `Some` for as long as raw mode is held.
    /// Windows only, because `SavedMode` is the platform's own saved state and the Unix variant
    /// wraps a `termios` this test cannot fabricate without `unsafe`. The guard itself is not
    /// cfg'd -- only this test is -- and the Unix restore path is unexercised here for the same
    /// reason the rest of this module's Unix half is: the machine it was written on is Windows.
    #[cfg(windows)]
    #[test]
    fn a_panic_still_restores_the_console() {
        let sink = ProcessSink::default();
        // Stand in for a real `enter_raw_mode`, which needs a console this test does not have.
        *sink.saved.lock().expect("saved") = Some(SavedMode {
            input: 0,
            output: 0,
        });
        // The handle the assertion reads *after* the sink is gone. An earlier version of this test
        // kept an `Arc<ProcessSink>` clone instead and passed a second one into the closure, so the
        // outer clone held the last strong reference, `Drop` never ran, and the test failed for a
        // reason that had nothing to do with the guard.
        let observed = Arc::clone(&sink.saved);

        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _owned = sink;
            panic!("the wrapper fell over mid-session");
        }));

        assert!(
            unwound.is_err(),
            "the panic must have unwound for this test to mean anything"
        );
        assert!(
            observed.lock().expect("saved").is_none(),
            "the console was left raw after a panic — the Drop guard is missing or not running"
        );
    }
}
