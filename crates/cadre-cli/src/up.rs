//! `cadre up` — the foreground daemon, and the process a detached start actually runs.
//!
//! A port of `cli.ts`'s `runUp`. It owns the state-dir lock (§7.6), the file log (§8) and the
//! one-shot `daemon.error.json` (§8.4), because a detached daemon has no other way to report why it
//! never came up.
//!
//! Composition is `cadred::start_daemon`, which is `daemon.ts`'s `startDaemon`. This file adds only
//! what the *verb* owns: the flags, the log sink, the failure report and the shutdown race.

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

/// `CADRE_REQUIRE_TOKEN`, matching `requireLoopbackToken()`.
///
/// Env rather than a flag, and opt-in rather than default, for the reason
/// `TransportServerOptions::require_token` documents: the token is a capability protected by file
/// permissions, so it excludes a browser page and another user on a shared machine — not an
/// attacker already running as this user, who can read `daemon.lock`. Turning it on by default
/// would lock out every client built before the token existed.
fn require_loopback_token() -> bool {
    matches!(std::env::var("CADRE_REQUIRE_TOKEN").as_deref(), Ok("1") | Ok("true"))
}

pub async fn run_up(args: &UpArgs) -> u8 {
    let state_dir = args.state_dir.clone().unwrap_or_else(cadred::paths::default_config_dir);
    if let Err(err) = cadred::paths::ensure_state_dir(&state_dir) {
        // Before the log sink exists, so there is nowhere to write this but the terminal.
        eprintln!("error: the state directory {} could not be created: {err}", state_dir.display());
        return crate::errors::EXIT_OTHER;
    }
    let mut sink = match FileLogSink::open(&state_dir) {
        Ok(sink) => sink,
        Err(err) => {
            eprintln!("error: the daemon log under {} could not be opened: {err}", state_dir.display());
            return crate::errors::EXIT_OTHER;
        }
    };

    let options = cadred::DaemonOptions {
        port: args.port,
        // --no-mirror > config.json mirror.enabled > default on. See DESIGN.md §6.2.
        mirror: !args.no_mirror,
        relay: true,
        state_dir: Some(state_dir.clone()),
        lock: true,
        require_token: require_loopback_token(),
        started_by: resolve_started_by(),
    };

    let handle = match cadred::start_daemon(options).await {
        Ok(handle) => handle,
        Err(err) => {
            let failure = classify_start_failure(&err);
            let kind = failure_kind(&failure);
            sink.write(
                LogLevel::Error,
                "cadred",
                &format!("start failed ({}): {}", failure.kind, failure.message),
            );
            // The **only** channel a detached daemon has back to whoever tried to start it (§8.4).
            // A failure to write it must not mask the failure being reported.
            if let Some(kind) = kind {
                if let Err(write_err) = crate::error_file::write_daemon_error_file(
                    &state_dir,
                    kind,
                    &failure.message,
                    &failure.hint,
                    sink.tail(ERROR_LOG_TAIL_LINES),
                ) {
                    sink.write(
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
    sink.banner(&info);
    // What the start-time hardening of `~/.cadre` changed (#755) -- here, because this sink is the
    // only route to `daemon.log` a detached daemon has.
    for line in handle.hardening_log() {
        let level = if line.warning { LogLevel::Warn } else { LogLevel::Info };
        sink.write(level, "cadred", &line.message);
    }
    // This start succeeded, so an earlier failure's report must not be left for the next reader.
    crate::error_file::clear_daemon_error_file(&state_dir);
    println!("cadre daemon listening on {}", info.url);

    // Either a signal (§7.5) or a client's `daemon.shutdown`; both run the real shutdown path.
    // `Ok(())`, not `_`: `ctrl_c()` resolves `Err` when the handler cannot be *installed*, and a
    // wildcard arm would read that as "the user pressed Ctrl-C" and exit 0 immediately — a daemon
    // that starts, prints its URL and vanishes, reporting success.
    let reason = tokio::select! {
        () = handle.shutdown_requested() => "daemon.shutdown",
        Ok(()) = tokio::signal::ctrl_c() => "signal",
        () = terminating() => "signal",
    };
    sink.write(LogLevel::Info, "cadred", &format!("shutting down ({reason})"));
    handle.stop().await;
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
/// Windows has no counterpart and needs none: `shutdown.ts` records that Node "synthesises
/// SIGINT/SIGBREAK for console events and never delivers SIGTERM", so `ctrl_c` above is the whole
/// surface there. This future is therefore never-ready on Windows rather than absent, so the
/// `select!` arm stays in one place for both platforms.
async fn terminating() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let (Ok(mut term), Ok(mut hup)) = (signal(SignalKind::terminate()), signal(SignalKind::hangup()))
        else {
            // Installation failed. Pending rather than ready, for the reason the `Ok(())` above
            // gives: a ready arm would read as "the user asked to stop" and exit 0 immediately.
            return std::future::pending().await;
        };
        tokio::select! {
            _ = term.recv() => {},
            _ = hup.recv() => {},
        }
    }
    #[cfg(not(unix))]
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
        let _guard = LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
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
}
