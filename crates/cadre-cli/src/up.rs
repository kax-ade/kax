//! `cadre up` — the foreground daemon, and the process a detached start actually runs.
//!
//! A port of `cli.ts`'s `runUp`. It owns the state-dir lock (§7.6), the file log (§8) and the
//! one-shot `daemon.error.json` (§8.4), because a detached daemon has no other way to report why it
//! never came up.
//!
//! Composition is `cadred::start_daemon`, which is `daemon.ts`'s `startDaemon`. This file adds only
//! what the *verb* owns: the flags, the log sink, the failure report and the shutdown race.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::DaemonInfoResultStartedBy;

use crate::cli::UpArgs;
use crate::errors::{classify_start_failure, EXIT_OK};
use crate::log_sink::{FileLogSink, LogLevel, ERROR_LOG_TAIL_LINES};

/// `CADRE_STARTED_BY`, defaulting to `foreground` so a hand-run `cadre up` labels itself (§7.3).
///
/// An unrepresentable value narrows to `foreground` rather than failing: the variable is set by
/// whatever started this process, the label is diagnostic, and refusing to boot over a typo in it
/// would be a daemon that will not start because it could not describe how it was started. The
/// narrowing direction is the safe one — `foreground` is refused by the stop gate unconditionally.
#[must_use]
pub fn resolve_started_by() -> DaemonInfoResultStartedBy {
    match std::env::var("CADRE_STARTED_BY").as_deref() {
        Ok("app") => DaemonInfoResultStartedBy::App,
        Ok("cli") => DaemonInfoResultStartedBy::Cli,
        Ok("login") => DaemonInfoResultStartedBy::Login,
        _ => DaemonInfoResultStartedBy::Foreground,
    }
}

/// `CADRE_REQUIRE_TOKEN`: the loopback capability token is **required unless this says `0` or
/// `false`** (#746).
///
/// The token is a capability protected by file permissions — it lives in `daemon.lock`, readable
/// only by this user — so it excludes another user on a shared machine and anything that can reach
/// a loopback port without reading local files. It is not a boundary against a process already
/// running as this user, which can read the lock. Every client CADRE ships sends it: the CLI reads
/// the lock, and the desktop app is handed it by the Tauri shell.
///
/// The escape hatch stays for a client that cannot, and it is an explicit trade: with it off,
/// **any local user can drive this daemon as its owner.** [`run_up`] logs it on every start.
/// Anything other than `0`/`false` — unset, `1`, a typo — keeps the token on, because a
/// misspelled opt-out must not silently become one.
#[must_use]
pub fn require_loopback_token(value: Option<&str>) -> bool {
    !matches!(value.map(str::trim), Some("0") | Some("false"))
}

/// What `run_up` logs when the token has been switched off.
pub const TOKEN_OFF_WARNING: &str = "CADRE_REQUIRE_TOKEN=0: the loopback token is NOT required, so any local user on this machine can connect to this daemon and drive it as its owner. Unset CADRE_REQUIRE_TOKEN to turn it back on.";

pub async fn run_up(args: &UpArgs) -> u8 {
    let state_dir = args
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    if let Err(err) = cadred::paths::ensure_state_dir(&state_dir) {
        // Before the log sink exists, so there is nowhere to write this but the terminal.
        eprintln!(
            "error: the state directory {} could not be created: {err}",
            state_dir.display()
        );
        return crate::errors::EXIT_OTHER;
    }
    let opened = match FileLogSink::open(&state_dir) {
        Ok(sink) => sink,
        Err(err) => {
            eprintln!(
                "error: the daemon log under {} could not be opened: {err}",
                state_dir.display()
            );
            return crate::errors::EXIT_OTHER;
        }
    };
    // One sink shared behind a lock: this function writes to it, and so does the refusal hook the
    // server keeps for the life of the daemon. Locked per write, never held across an await, so the
    // hook can never wait on this function.
    let sink: Arc<Mutex<FileLogSink>> = Arc::new(Mutex::new(opened));
    let hook_sink = Arc::clone(&sink);

    let require_token =
        require_loopback_token(std::env::var("CADRE_REQUIRE_TOKEN").ok().as_deref());
    if !require_token {
        sink.lock()
            .expect("log sink")
            .write(LogLevel::Warn, "cadred", TOKEN_OFF_WARNING);
        eprintln!("warning: {TOKEN_OFF_WARNING}");
    }
    // Every entry is a web origin that may now drive this daemon, so it is recorded where a user
    // asking "why is something connecting" will find it. The log file, not just stderr: a daemon the
    // app started has no stderr.
    let origin_policy = cadred::origin_policy_from_env();
    if !origin_policy.extra.is_empty() {
        sink.lock().expect("log sink").write(
            LogLevel::Warn,
            "cadred",
            &format!(
                "{} allows these extra origins on the loopback socket: {}",
                cadre_transport::ALLOWED_ORIGINS_ENV,
                origin_policy.extra.join(", ")
            ),
        );
    }

    let boot = cadred::boot::BootProgress::new();
    let options = cadred::DaemonOptions {
        port: args.port,
        // --no-mirror > config.json mirror.enabled > default on. See DESIGN.md §6.2.
        mirror: !args.no_mirror,
        relay: true,
        state_dir: Some(state_dir.clone()),
        lock: true,
        require_token,
        origin_policy,
        log: Some(cadred::DaemonLogHook(Arc::new(move |line: &str| {
            // A *refused page* is a warning rather than an error: it is the check working, and the
            // person reading this needs to know something on their machine tried.
            hook_sink
                .lock()
                .expect("log sink")
                .write(LogLevel::Warn, "cadred", line);
        }))),
        started_by: resolve_started_by(),
        boot: Some(boot.clone()),
        profile: args.profile.clone().or_else(|| {
            std::env::var("CADRE_PROFILE")
                .ok()
                .filter(|v| !v.is_empty())
        }),
    };

    // A boot that stalls before the port opens says which step it is in (#1546). From an OS thread,
    // like the stall watch below, because a step that blocks the runtime would silence anything
    // the runtime itself was to write.
    let boot_sink = Arc::clone(&sink);
    let boot_watch = crate::boot_watch::spawn(boot.clone(), move |line| {
        boot_sink
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .write(LogLevel::Warn, "cadred", line);
    })
    .ok();
    let started = cadred::start_daemon(options).await;
    boot.finish();
    drop(boot_watch);
    if let Some(line) = crate::boot_watch::summary(&boot, started.is_ok()) {
        sink.lock()
            .expect("log sink")
            .write(LogLevel::Warn, "cadred", &line);
    }

    let handle = match started {
        Ok(handle) => handle,
        Err(err) => {
            let failure = classify_start_failure(&err);
            let kind = failure_kind(&failure);
            sink.lock().expect("log sink").write(
                LogLevel::Error,
                "cadred",
                &format!("start failed ({}): {}", failure.kind, failure.message),
            );
            // The **only** channel a detached daemon has back to whoever tried to start it (§8.4).
            // A failure to write it must not mask the failure being reported.
            if let Some(kind) = kind {
                // Read into a local first: a guard taken inside the `if let` scrutinee would live
                // through the block below, which locks the sink again.
                let tail = sink.lock().expect("log sink").tail(ERROR_LOG_TAIL_LINES);
                if let Err(write_err) = crate::error_file::write_daemon_error_file(
                    &state_dir,
                    kind,
                    &failure.message,
                    &failure.hint,
                    tail,
                ) {
                    sink.lock().expect("log sink").write(
                        LogLevel::Warn,
                        "cadred",
                        &format!("the failure report could not be written: {write_err}"),
                    );
                }
            }
            eprintln!("error: {}", failure.message);
            eprintln!("hint: {}", failure.hint);
            return failure.exit_code;
        }
    };

    let info = handle.info();
    sink.lock().expect("log sink").banner(&info);
    // What the start-time hardening of `~/.cadre` changed (#755) -- here, because this sink is the
    // only route to `daemon.log` a detached daemon has.
    for line in handle.hardening_log() {
        let level = if line.warning {
            LogLevel::Warn
        } else {
            LogLevel::Info
        };
        sink.lock()
            .expect("log sink")
            .write(level, "cadred", &line.message);
    }
    // The daemon before this one, if it ended without a word of its own (#1369): a hard kill or a
    // native crash cannot write here, so this is the first and only line that records it.
    if let Some(line) = handle.predecessor_log() {
        sink.lock()
            .expect("log sink")
            .write(LogLevel::Warn, "cadred", &line);
    }
    // This start succeeded, so an earlier failure's report must not be left for the next reader.
    crate::error_file::clear_daemon_error_file(&state_dir);
    println!("cadre daemon listening on {}", info.url);

    // A wedged runtime cannot log that it is wedged; a thread outside it can (#1368, #1370).
    let watch_sink = Arc::clone(&sink);
    let _stall_watch = crate::stall_watch::spawn(
        tokio::runtime::Handle::current(),
        crate::stall_watch::DEFAULT_STALL_THRESHOLD,
        move |event| {
            let level = match event {
                crate::stall_watch::StallEvent::Stalled(_) => LogLevel::Error,
                crate::stall_watch::StallEvent::Recovered(_) => LogLevel::Warn,
            };
            watch_sink
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .write(level, "cadred", &event.log_line());
        },
    )
    .map_err(|err| {
        sink.lock().expect("log sink").write(
            LogLevel::Warn,
            "cadred",
            &format!("the stall watch could not start: {err}"),
        );
    })
    .ok();

    // Either a signal (§7.5) or a client's `daemon.shutdown`; both run the real shutdown path.
    // `Ok(())`, not `_`: `ctrl_c()` resolves `Err` when the handler cannot be *installed*, and a
    // wildcard arm would read that as "the user pressed Ctrl-C" and exit 0 immediately — a daemon
    // that starts, prints its URL and vanishes, reporting success.
    let reason = tokio::select! {
        () = handle.shutdown_requested() => "daemon.shutdown",
        Ok(()) = tokio::signal::ctrl_c() => "signal: ctrl-c",
        reason = terminating() => reason,
    };
    sink.lock().expect("log sink").write(
        LogLevel::Info,
        "cadred",
        &format!("shutting down ({reason})"),
    );
    handle.stop().await;
    // The bookend (#1369). Without it a log that ends at "shutting down" cannot tell a clean exit
    // from a shutdown that hung and was then killed.
    sink.lock().expect("log sink").write(
        LogLevel::Info,
        "cadred",
        &format!("stopped ({reason}), exiting with code {EXIT_OK}"),
    );
    EXIT_OK
}

/// The signals `shutdown.ts` treats as "shut down cleanly", minus the one `ctrl_c` already covers.
///
/// `SHUTDOWN_SIGNALS` there is `["SIGINT", "SIGTERM", "SIGHUP"]`, and this port had only the first
/// of the three: `kill <pid>` against a foreground `cadre up` shut down cleanly under the
/// TypeScript and killed it outright here, leaving the lock and the state files a clean stop
/// removes. `SIGHUP` matters for the same reason it is in that list — a closing terminal sends it,
/// and a foreground daemon is exactly the thing running in one.
///
/// Windows has no SIGTERM: `shutdown.ts` records that Node "synthesises SIGINT/SIGBREAK for console
/// events and never delivers SIGTERM". It does have console events beyond Ctrl-C, and before
/// #1369 none of them was handled: a `cadre up` whose console window was closed, or that was
/// running at logoff or shutdown, was terminated by the OS without a line in `daemon.log`. They are listened for now and named in the
/// log. A daemon the app or `cadre daemon start` launched is detached and has no console, so these
/// never reach it; the next daemon's start records that case instead (`lock::Predecessor`).
async fn terminating() -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let (Ok(mut term), Ok(mut hup)) = (
            signal(SignalKind::terminate()),
            signal(SignalKind::hangup()),
        ) else {
            // Installation failed. Pending rather than ready, for the reason the `Ok(())` above
            // gives: a ready arm would read as "the user asked to stop" and exit 0 immediately.
            return std::future::pending().await;
        };
        tokio::select! {
            _ = term.recv() => "signal: SIGTERM",
            _ = hup.recv() => "signal: SIGHUP",
        }
    }
    #[cfg(windows)]
    {
        use tokio::signal::windows::{ctrl_break, ctrl_close, ctrl_logoff, ctrl_shutdown};
        let (Ok(mut brk), Ok(mut close), Ok(mut logoff), Ok(mut shutdown)) =
            (ctrl_break(), ctrl_close(), ctrl_logoff(), ctrl_shutdown())
        else {
            return std::future::pending().await;
        };
        tokio::select! {
            _ = brk.recv() => "signal: ctrl-break",
            _ = close.recv() => "signal: console closed",
            _ = logoff.recv() => "signal: user logoff",
            _ = shutdown.recv() => "signal: system shutdown",
        }
    }
    #[cfg(not(any(unix, windows)))]
    std::future::pending().await
}

/// The `DaemonErrorKind` behind a classified failure, for the report file.
///
/// `Failure::kind` is a `String` because it also carries the *control*-verb kinds, which are not
/// members of the closed set `daemon.error.json` records. Every failure `classify_start_failure`
/// produces is a member, so this only ever returns `None` for a failure that has no business in
/// that file.
fn failure_kind(failure: &crate::errors::Failure) -> Option<crate::errors::DaemonErrorKind> {
    serde_json::from_value(serde_json::Value::String(failure.kind.clone())).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The variable is process-wide, so these cases share one lock rather than racing each other
    /// across parallel test threads.
    fn with_started_by(value: Option<&str>, check: impl FnOnce()) {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let previous = std::env::var("CADRE_STARTED_BY").ok();
        match value {
            Some(value) => std::env::set_var("CADRE_STARTED_BY", value),
            None => std::env::remove_var("CADRE_STARTED_BY"),
        }
        check();
        match previous {
            Some(value) => std::env::set_var("CADRE_STARTED_BY", value),
            None => std::env::remove_var("CADRE_STARTED_BY"),
        }
    }

    #[test]
    fn a_hand_run_daemon_labels_itself_foreground() {
        with_started_by(None, || {
            assert_eq!(resolve_started_by(), DaemonInfoResultStartedBy::Foreground);
        });
    }

    #[test]
    fn the_label_travels_as_itself_including_login() {
        // `login` says *why* a client must not offer Stop: an OS supervisor puts the daemon
        // straight back. It used to narrow to `foreground`, which is refused for a different
        // reason and therefore reports the wrong remedy.
        with_started_by(Some("login"), || {
            assert_eq!(resolve_started_by(), DaemonInfoResultStartedBy::Login);
        });
        with_started_by(Some("app"), || {
            assert_eq!(resolve_started_by(), DaemonInfoResultStartedBy::App);
        });
        with_started_by(Some("cli"), || {
            assert_eq!(resolve_started_by(), DaemonInfoResultStartedBy::Cli);
        });
    }

    #[test]
    fn an_unrepresentable_label_narrows_rather_than_stopping_the_daemon_from_starting() {
        with_started_by(Some("systemd"), || {
            assert_eq!(resolve_started_by(), DaemonInfoResultStartedBy::Foreground);
        });
    }

    #[test]
    fn every_classified_start_failure_maps_back_onto_the_reportable_set() {
        // The report file's `kind` is the closed set, so a failure this verb can produce and the
        // file cannot record would be a diagnosis silently dropped.
        for kind in [
            crate::errors::DaemonErrorKind::StateDirLocked,
            crate::errors::DaemonErrorKind::PortInUse,
            crate::errors::DaemonErrorKind::CrashOnStart,
        ] {
            let failure = crate::errors::Failure::start(kind, "m");
            assert_eq!(failure_kind(&failure), Some(kind));
        }
        assert_eq!(failure_kind(&crate::errors::Failure::unknown("m")), None);
    }

    /// #746: the token is on unless the operator says, exactly, that it is off.
    #[test]
    fn the_loopback_token_is_required_unless_explicitly_switched_off() {
        for on in [
            None,
            Some("1"),
            Some("true"),
            Some(""),
            Some("no"),
            Some("False"),
            Some("off"),
        ] {
            assert!(require_loopback_token(on), "{on:?} switched the token off");
        }
        for off in [Some("0"), Some("false"), Some(" 0 ")] {
            assert!(
                !require_loopback_token(off),
                "{off:?} did not switch the token off"
            );
        }
    }
}
