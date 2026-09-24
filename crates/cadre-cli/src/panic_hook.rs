//! What a panic prints, so a crash reaches the reporter as a request to report it (#750).
//!
//! Without this hook a panic inside any verb prints Rust's own `thread 'main' panicked at …` and
//! a `RUST_BACKTRACE` note, which reads to an end user as the program's internals rather than as a
//! bug they can tell someone about. The replacement keeps the facts the default hook gave — the
//! thread, the payload and the source location — and adds what a report needs: that it *is* a bug
//! worth reporting, the exact build (the `--version` line), and where the local daemon log lives.
//!
//! A panic on the main thread unwinds out of `main`, so the process still exits **101**, Rust's
//! panic code, which sits outside §7.9's table on purpose: it means "a bug", not a daemon state.
//! The hook does not call `exit` itself, because that would skip the unwinding destructors — the
//! terminal raw-mode restore in `cadre run` among them.
//!
//! # Installed after the approval shim, not before
//!
//! `main` dispatches the `--approve-hook` shim before anything else (see `main.rs`), and that path
//! stays untouched: its contract is one JSON decision on stdout, and it has its own `catch_unwind`.
//! Everything after the shim — argument parsing included — runs under this hook.
//!
//! # Main thread versus everything else
//!
//! The hook is process-wide, so it also runs for a panic inside a tokio worker, which tokio catches
//! and survives, and for panics code catches deliberately. The default hook printed those too; this
//! one still does, but headlines them as an internal error rather than a crash, because the process
//! may well carry on and "cadre crashed" would be false.
//!
//! # The daemon: stderr goes nowhere, so the log gets the record
//!
//! A detached `cadre up` has its stdio sent to null (`control::spawn_detached`), and `daemon.log`
//! does not capture stderr (see `log_sink`). So when the process is the daemon,
//! [`log_panics_to_daemon_log`] makes the hook also append the report to `daemon.log` as a
//! `FATAL panic` record — otherwise the one process most likely to panic would leave no trace.
//!
//! # The test trigger
//!
//! [`TEST_PANIC_ENV`] makes verb dispatch panic on purpose, so the integration test can drive a
//! real panic through the real binary. It is honoured only when `debug_assertions` is on — the same
//! compile-time gate as `cadred`'s fake adapter — so a `--release` build (what ships) cannot be
//! made to crash by an environment variable. A debug sidecar (`pack-sidecar.mjs --debug`) can, which
//! is fine for a development build.

use std::fmt::Write as _;
use std::panic::PanicHookInfo;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The first line when the main thread panics, which ends the process. The issue quotes it.
///
/// No URL: the source repository is private, and where alpha testers report is #756's feedback
/// channel, not yet settled. A link a tester cannot open is worse than none.
pub const HEADLINE: &str = "cadre crashed — please report this, with the lines below.";

/// The first line when any other thread panics: the process may survive, so it did not "crash".
pub const HEADLINE_NON_FATAL: &str =
    "cadre hit an internal error and may still be running — please report this, with the lines below.";

/// Set to any value in a **debug** build to make verb dispatch panic. Ignored in release builds.
pub const TEST_PANIC_ENV: &str = "CADRE_TEST_PANIC";

/// Whether [`TEST_PANIC_ENV`] can take effect in this build.
pub const TEST_PANIC_PERMITTED: bool = cfg!(debug_assertions);

/// Where the hook appends its report besides stderr, once this process has become the daemon.
static DAEMON_LOG: OnceLock<PathBuf> = OnceLock::new();

/// Replace the default panic hook with [`report`]'s output on stderr.
pub fn install() {
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        let thread_name = thread.name().unwrap_or("<unnamed>");
        let log = cadred::paths::log_path(&cadred::paths::default_config_dir());
        let text = report(
            thread_name == "main",
            thread_name,
            &crate::cli::version_line(),
            &payload_text(info),
            info.location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .as_deref(),
            &log,
            backtrace_requested().then(|| std::backtrace::Backtrace::force_capture().to_string()),
        );
        // `eprint!` itself panics if stderr is gone, and a panic inside the hook aborts. A crash
        // report that cannot be written is simply lost; it must not turn into a second failure.
        use std::io::Write as _;
        let _ = std::io::stderr().write_all(text.as_bytes());
        if let Some(path) = DAEMON_LOG.get() {
            append_to_log(path, &text);
        }
    }));
}

/// From here on, also record every panic in the daemon log under the current state directory.
///
/// Called by verb dispatch for `cadre up` only: a CLI verb's panic belongs on the terminal that ran
/// it, not in a daemon's log.
pub fn log_panics_to_daemon_log() {
    let _ = DAEMON_LOG.set(cadred::paths::log_path(&cadred::paths::default_config_dir()));
}

/// Append `text` as one `FATAL panic` record. Best-effort: every failure is swallowed.
pub fn append_to_log(path: &Path, text: &str) {
    if let Ok(mut sink) = crate::log_sink::FileLogSink::open_at(
        path.to_path_buf(),
        crate::log_sink::DEFAULT_MAX_BYTES,
        crate::log_sink::DEFAULT_GENERATIONS,
        false,
    ) {
        sink.write(crate::log_sink::LogLevel::Fatal, "panic", text.trim_end());
    }
}

/// Panic on purpose when [`TEST_PANIC_ENV`] is set and this build permits it.
pub fn maybe_test_panic() {
    if TEST_PANIC_PERMITTED && std::env::var_os(TEST_PANIC_ENV).is_some() {
        panic!("deliberate panic requested by {TEST_PANIC_ENV}");
    }
}

/// The text the hook prints. Pure, so its shape is unit-tested without panicking.
#[must_use]
pub fn report(
    fatal: bool,
    thread: &str,
    version: &str,
    message: &str,
    location: Option<&str>,
    log_file: &Path,
    backtrace: Option<String>,
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "{}", if fatal { HEADLINE } else { HEADLINE_NON_FATAL });
    let _ = writeln!(out, "  version:    cadre {version}");
    let _ = writeln!(out, "  thread:     {thread}");
    match location {
        Some(location) => {
            let _ = writeln!(out, "  panic:      {message} ({location})");
        }
        None => {
            let _ = writeln!(out, "  panic:      {message}");
        }
    }
    let _ = writeln!(
        out,
        "  daemon log: {} (if a local daemon has run)",
        log_file.display()
    );
    if let Some(backtrace) = backtrace {
        let _ = writeln!(out, "backtrace:\n{backtrace}");
    }
    out
}

fn payload_text(info: &PanicHookInfo<'_>) -> String {
    let payload = info.payload();
    if let Some(text) = payload.downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else {
        "(a panic with a non-text payload)".to_string()
    }
}

fn backtrace_requested() -> bool {
    std::env::var("RUST_BACKTRACE").is_ok_and(|value| value != "0")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_names_the_crash_the_build_the_thread_the_panic_and_the_log() {
        let text = report(
            true,
            "main",
            "0.1.0 (protocol 3, macos native)",
            "boom",
            Some("src/x.rs:1:2"),
            Path::new("/state/logs/daemon.log"),
            None,
        );
        assert!(text.starts_with(HEADLINE), "{text}");
        assert!(
            text.contains("cadre 0.1.0 (protocol 3, macos native)"),
            "{text}"
        );
        assert!(text.contains("thread:     main"), "{text}");
        assert!(text.contains("boom (src/x.rs:1:2)"), "{text}");
        assert!(text.contains("/state/logs/daemon.log"), "{text}");
        assert!(!text.contains("backtrace"), "{text}");
    }

    #[test]
    fn a_panic_off_the_main_thread_is_not_called_a_crash() {
        let text = report(
            false,
            "tokio-runtime-worker",
            "v",
            "boom",
            None,
            Path::new("/l"),
            None,
        );
        assert!(text.starts_with(HEADLINE_NON_FATAL), "{text}");
        assert!(!text.contains("crashed"), "{text}");
        assert!(text.contains("panic:      boom\n"), "{text}");
    }

    #[test]
    fn report_includes_a_backtrace_when_one_was_captured() {
        let text = report(
            true,
            "main",
            "v",
            "boom",
            None,
            Path::new("/l"),
            Some("frame 0".into()),
        );
        assert!(text.contains("backtrace:\nframe 0"), "{text}");
    }

    #[test]
    fn append_to_log_writes_one_fatal_record() {
        let dir = std::env::temp_dir().join(format!("cadre-panic-log-{}", std::process::id()));
        let path = dir.join("logs").join("daemon.log");
        append_to_log(&path, "line one\n  line two\n");
        let text = std::fs::read_to_string(&path).expect("log written");
        let _ = std::fs::remove_dir_all(&dir);
        let mut lines = text.lines();
        let head = lines.next().expect("a record");
        assert!(head.contains(" FATAL panic line one"), "{text}");
        assert_eq!(lines.next(), Some("  line two"), "{text}");
    }
}
