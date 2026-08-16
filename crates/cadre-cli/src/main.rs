//! `cadred` — the daemon process, and the approval shim it dispatches to.
//!
//! # The first two lines are a security control
//!
//! `cadre-adapter`'s PTY approval gate builds every gated session's `PreToolUse` hook as
//! `"<current_exe>" --approve-hook` and hands it to Claude Code through `--settings`. So **this
//! binary is the hook**. If `main` did not dispatch, every gated `pty` session would install a hook
//! command that starts a *daemon* on stdin, which never answers, which means the CLI kills it at its
//! timeout and falls through to its own permission logic — under `bypassPermissions`, running the
//! tool. A missing dispatch is not a missing feature; it is a gate that silently opens.
//!
//! The dispatch is first, before argument parsing, before the tokio runtime, before any logging,
//! because the shim's contract is a clean stdout carrying one JSON decision. A banner, a warning
//! about a config file, or a runtime's panic message on that stream is a reply the CLI cannot
//! parse — which is a hook that failed, which is fail-open.
//!
//! `src/bin/cadre-approve-hook.rs` in `cadre-adapter` exists so that crate's live tests have an
//! executable to put on a real hook command line; its own header says it becomes a test fixture the
//! day `cadred` gains these lines. That day is this file.
//!
//! # The flags
//!
//! `cadre up`'s three, parsed by hand (see the manifest for why there is no `clap`):
//!
//! ```text
//! cadred [--port <n>] [--no-mirror] [--state-dir <path>]
//! ```

use std::process::ExitCode;

/// `cadre up`'s exit codes, for the two outcomes this binary has.
const EXIT_OK: u8 = 0;
const EXIT_START_FAILED: u8 = 1;
const EXIT_BAD_USAGE: u8 = 2;

fn main() -> ExitCode {
    // The approval shim. Never returns.
    if cadre_adapter::pty::should_run_approval_shim(std::env::args()) {
        cadre_adapter::pty::run_approval_shim();
    }

    let options = match parse_args(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("error: {message}");
            eprintln!("usage: cadred [--port <n>] [--no-mirror] [--state-dir <path>]");
            return ExitCode::from(EXIT_BAD_USAGE);
        }
    };

    // The runtime is built *after* the shim dispatch and the argument parse, so neither pays for
    // it: a hook invocation starts no scheduler and no worker threads.
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("error: the daemon could not start its runtime: {err}");
            return ExitCode::from(EXIT_START_FAILED);
        }
    };
    runtime.block_on(run(options))
}

async fn run(options: cadred::DaemonOptions) -> ExitCode {
    let handle = match cadred::start_daemon(options).await {
        Ok(handle) => handle,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::from(EXIT_START_FAILED);
        }
    };
    let info = handle.info();
    println!("cadre daemon listening on {}", info.url);
    // Either a signal (§7.5) or a client's `daemon.shutdown`; both run the real shutdown path.
    // `Ok(())`, not `_`: `ctrl_c()` resolves `Err` when the handler cannot be *installed*, and a
    // wildcard arm would read that as "the user pressed Ctrl-C" and exit 0 immediately — a daemon
    // that starts, prints its URL and vanishes, reporting success.
    tokio::select! {
        () = handle.shutdown_requested() => {}
        Ok(()) = tokio::signal::ctrl_c() => {}
    }
    handle.stop().await;
    ExitCode::from(EXIT_OK)
}

/// `node:util`'s `parseArgs` for the three flags `cadre up` takes.
///
/// Unknown flags are an **error** rather than being ignored, which is `parseArgs`'s behaviour with
/// `strict: true` (its default) and the right one here: a mistyped `--no-mirrors` that is silently
/// dropped starts a daemon doing the opposite of what was asked.
fn parse_args(args: impl Iterator<Item = String>) -> Result<cadred::DaemonOptions, String> {
    let mut options = cadred::DaemonOptions {
        relay: true,
        lock: true,
        // `CADRE_REQUIRE_TOKEN`, matching `requireLoopbackToken()`. Env rather than a flag, and
        // opt-in rather than default, for the reason `TransportServerOptions::require_token`
        // documents: the token is a capability protected by file permissions, so it excludes a
        // browser page and another user on a shared machine — not an attacker already running as
        // this user, who can read `daemon.lock`. Turning it on by default would lock out every
        // client built before the token existed.
        require_token: matches!(
            std::env::var("CADRE_REQUIRE_TOKEN").as_deref(),
            Ok("1") | Ok("true")
        ),
        ..Default::default()
    };
    let mut args = args.peekable();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                let value = args.next().ok_or("--port needs a number")?;
                options.port = value.parse().map_err(|_| format!("--port {value} is not a port"))?;
            }
            "--no-mirror" => options.mirror = false,
            "--state-dir" => {
                // The argv spelling of `CADRE_CONFIG_DIR`. It exists for OS-login registration
                // (§11): Windows Task Scheduler cannot carry environment variables, so a login
                // entry that must pin a state dir has argv as its only channel.
                options.state_dir =
                    Some(args.next().ok_or("--state-dir needs a path")?.into());
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(options)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<cadred::DaemonOptions, String> {
        parse_args(args.iter().map(|s| (*s).to_string()))
    }

    #[test]
    fn the_defaults_are_cadre_ups_defaults() {
        let options = parse(&[]).expect("no flags");
        assert_eq!(options.port, 7878);
        assert!(options.mirror, "mirroring is on by default, as it is in the TypeScript");
        assert!(options.relay);
        assert!(options.lock);
    }

    #[test]
    fn a_mistyped_flag_is_refused_rather_than_ignored() {
        // The whole reason the parser is strict: `--no-mirrors` silently ignored starts a daemon
        // that scans the user's home directory after being told not to.
        assert!(parse(&["--no-mirrors"]).is_err());
        assert!(parse(&["--port"]).is_err());
        assert!(parse(&["--port", "not-a-number"]).is_err());
    }

    #[test]
    fn the_three_flags_are_read() {
        let options = parse(&["--port", "0", "--no-mirror", "--state-dir", "/tmp/x"]).expect("flags");
        assert_eq!(options.port, 0);
        assert!(!options.mirror);
        assert_eq!(options.state_dir, Some(std::path::PathBuf::from("/tmp/x")));
    }
}
