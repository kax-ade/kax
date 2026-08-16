//! The verb surface — a port of `packages/cli/src/cli.ts`'s daemon half.
//!
//! # What is here and what is not
//!
//! PR 1 of the port carries the daemon lifecycle only: `up`, `daemon start|stop|restart|status|
//! logs`, and the two new top-level aliases. `ps`, `attach`, `spawn`, `run`, `login`, `pair`,
//! `invite`, `workspaces`, `users`, `share` and `daemon enable|disable` are later PRs and are
//! **absent rather than stubbed**, because a stub reads as done. The TypeScript CLI still ships and
//! still answers all of them.
//!
//! # `cadre daemon …` may not change
//!
//! `packages/client/src-tauri/src/argv.rs` is a security boundary: it allowlists exactly
//! `daemon start|stop|logs|status` with a fixed flag table per verb, and **rejects bare verbs**. So
//! the nested spellings here are not a style choice — the desktop app drives the whole daemon
//! lifecycle through them, and a rename would be a GUI that can no longer start a daemon. The new
//! top-level `stop` and `restart` are additions for humans; they do not replace anything.
//!
//! # Where this diverges from `parseArgs`, deliberately
//!
//! The TypeScript parses every daemon flag in one `parseArgs` call and lets each verb ignore what
//! it does not use, so `cadre daemon status --force` is silently accepted. `clap` binds flags to
//! the verb that owns them, which matches what `argv.rs` already enforces on the app's side and
//! turns a flag with no meaning into an error rather than a no-op.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand};

use crate::control::{
    self, DaemonStatus, DaemonTarget, RestartOptions, StartOptions, StatusOptions, StopGate,
    StopOptions, DEFAULT_LOG_LINES,
};
use crate::errors::{Failure, EXIT_OK};
use crate::format::format_daemon_status;

/// The one line a bug report can quote.
///
/// Three numbers, because each answers a different question: the product version says *which
/// build*, the protocol version says *what it can talk to* (the skew gate refuses on exactly this),
/// and the third says which runtime is under it. The TypeScript prints `node <version>` there
/// because it runs on whatever `node` the reporter's PATH found. This binary carries its own
/// runtime, so the honest third field names the target it was built for — and saying `node …` at
/// all would send a reporter looking for an installation that is not involved.
#[must_use]
pub fn version_line() -> String {
    format!(
        "cadre {} (protocol {}, {} native)",
        cadred::CADRE_VERSION,
        cadre_transport::PROTOCOL_VERSION,
        std::env::consts::OS
    )
}

/// The same string with a `'static` lifetime, which is what `clap` stores.
///
/// Computed once rather than `const`-folded because two of its three parts are `&'static str`
/// *constants* rather than literals, and `concat!` only takes literals.
fn version_line_static() -> &'static str {
    static LINE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LINE.get_or_init(version_line).as_str()
}

#[derive(Debug, Parser)]
#[command(
    name = "cadre",
    // Pinned, because clap otherwise infers it from `argv[0]` and renders `cadre.exe daemon
    // <COMMAND>` on Windows. The usage line has to name the command a reader types — and on the
    // machine where the file has a suffix, that is exactly where the difference shows.
    bin_name = "cadre",
    about = "CADRE — a control plane for Claude Code and Codex sessions.",
    version = version_line_static(),
    disable_help_subcommand = true,
    arg_required_else_help = true
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Run the daemon in the foreground until it is stopped.
    Up(UpArgs),
    /// Start, stop or inspect the background daemon.
    Daemon {
        #[command(subcommand)]
        verb: DaemonVerb,
    },
    /// Stop the background daemon. Alias for `cadre daemon stop`.
    Stop(StopArgs),
    /// List every machine on the relay and the sessions each is running.
    Ps(PsArgs),
    /// Restart the background daemon. Alias for `cadre daemon restart`.
    Restart(RestartArgs),
}

#[derive(Debug, Args)]
pub struct UpArgs {
    #[arg(long, default_value_t = crate::probe::DEFAULT_DAEMON_PORT)]
    pub port: u16,
    /// Do not adopt conversations started outside CADRE.
    #[arg(long = "no-mirror")]
    pub no_mirror: bool,
    /// The argv spelling of `CADRE_CONFIG_DIR`.
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
}

/// `cadre ps` — relay-wide, so it takes a relay URL rather than a daemon one.
#[derive(Debug, Args)]
pub struct PsArgs {
    /// Override the relay recorded in `user.json`.
    #[arg(long)]
    pub url: Option<String>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Subcommand)]
pub enum DaemonVerb {
    /// Start a daemon that outlives this command.
    ///
    /// Nothing supervises it: if it dies, it stays dead until someone starts another one — unless
    /// login auto-start is enabled.
    Start(StartArgs),
    Stop(StopArgs),
    Restart(RestartArgs),
    /// Report what is (or is not) listening.
    Status(StatusArgs),
    /// Print the daemon's log.
    Logs(LogsArgs),
    /// Register the daemon to start when you log in to this machine.
    Enable(crate::autostart::EnableArgs),
    /// Remove the OS-login registration. A daemon already running keeps running.
    Disable(crate::autostart::DisableArgs),
}

#[derive(Debug, Args)]
pub struct StartArgs {
    #[arg(long)]
    pub port: Option<u16>,
    /// How long to wait for the daemon to answer before reporting `starting`.
    #[arg(long, value_name = "MS")]
    pub wait: Option<u64>,
    #[arg(long = "no-mirror")]
    pub no_mirror: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct StopArgs {
    #[arg(long)]
    pub port: Option<u16>,
    /// How long the graceful `daemon.shutdown` is given before the force fallback.
    #[arg(long, value_name = "MS")]
    pub timeout: Option<u64>,
    /// Skip the graceful path entirely.
    #[arg(long)]
    pub force: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct RestartArgs {
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long, value_name = "MS")]
    pub wait: Option<u64>,
    #[arg(long, value_name = "MS")]
    pub timeout: Option<u64>,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct StatusArgs {
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct LogsArgs {
    #[arg(long, value_name = "N")]
    pub lines: Option<i64>,
    /// Keep printing as the daemon writes.
    #[arg(long)]
    pub follow: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

impl Command {
    /// `--state-dir`, whichever verb carried it.
    ///
    /// Setting `CADRE_CONFIG_DIR` from it is the whole implementation, exactly as in the
    /// TypeScript: every reader already goes through `default_config_dir()`, so there is nothing to
    /// thread through and no second way for the two to disagree. It exists because an OS-login
    /// entry may have no other channel — Windows Task Scheduler cannot set environment variables.
    #[must_use]
    pub fn state_dir(&self) -> Option<&PathBuf> {
        match self {
            Self::Up(args) => args.state_dir.as_ref(),
            // `ps` reads the relay, never a state dir: there is nothing local for it to point at.
            Self::Ps(_) => None,
            Self::Stop(args) => args.state_dir.as_ref(),
            Self::Restart(args) => args.state_dir.as_ref(),
            Self::Daemon { verb } => match verb {
                DaemonVerb::Start(args) => args.state_dir.as_ref(),
                DaemonVerb::Stop(args) => args.state_dir.as_ref(),
                DaemonVerb::Restart(args) => args.state_dir.as_ref(),
                DaemonVerb::Status(args) => args.state_dir.as_ref(),
                DaemonVerb::Logs(args) => args.state_dir.as_ref(),
                DaemonVerb::Enable(args) => args.state_dir.as_ref(),
                DaemonVerb::Disable(args) => args.state_dir.as_ref(),
            },
        }
    }
}

fn target(state_dir: Option<&PathBuf>, port: Option<u16>) -> DaemonTarget {
    DaemonTarget { state_dir: state_dir.cloned(), url: None, port }
}

/// `cadre daemon stop` and `cadre daemon restart` are **unrestricted** (§7.5): a user standing in a
/// terminal issuing an explicit order may stop a daemon they did not start, including a foreground
/// one. The adopt-never-kill gate binds the *app*, and lives in `can_stop_daemon`.
fn terminal_order() -> StopGate {
    StopGate { observed_nonces: None, unrestricted: true }
}

/// Dispatch. Returns the process exit code.
pub async fn run(command: Command) -> u8 {
    match command {
        Command::Up(args) => crate::up::run_up(&args).await,
        Command::Daemon { verb } => match verb {
            DaemonVerb::Start(args) => run_start(&args).await,
            DaemonVerb::Stop(args) => run_stop(&args).await,
            DaemonVerb::Restart(args) => run_restart(&args).await,
            DaemonVerb::Status(args) => run_status(&args).await,
            DaemonVerb::Logs(args) => run_logs(&args).await,
            DaemonVerb::Enable(args) => crate::autostart::run_enable(&args).await,
            DaemonVerb::Disable(args) => crate::autostart::run_disable(&args).await,
        },
        Command::Ps(args) => crate::verbs::ps_verb::run_ps(args.url.as_deref(), args.json).await,
        Command::Stop(args) => run_stop(&args).await,
        Command::Restart(args) => run_restart(&args).await,
    }
}

async fn run_status(args: &StatusArgs) -> u8 {
    let status = match control::daemon_status(&StatusOptions {
        target: target(args.state_dir.as_ref(), args.port),
        // Unrestricted is **not** used here: `canStop` exists for a UI deciding whether to offer a
        // Stop button (§10.1), not for this process deciding what it may do. Reporting `true`
        // because a terminal could stop it would make the field useless to its only reader.
        gate: StopGate::default(),
        ..Default::default()
    })
    .await
    {
        Ok(status) => status,
        Err(failure) => return report_failure(&failure, args.json),
    };
    // A `failed` status is a failure, reported through the one shape every verb owes (§7.9) — the
    // TypeScript routes it through `reportDaemonFailure` for the same reason.
    if let Some(failure) = status.as_failure() {
        return report_failure(&failure, args.json);
    }
    // Whether the OS starts a daemon at logon is reported on every status, because it is a fact
    // about the *machine* rather than about the running process — worth reporting even when nothing
    // is listening, which is exactly the case a user enabled auto-start to fix. The TypeScript reads
    // it one line earlier, before the `failed` check, and then discards it on that path; reading it
    // here instead removes a shell-out nothing looks at and changes no output.
    let autostart = crate::autostart::autostart_state(
        &crate::autostart::RealHost::detect(),
        &crate::autostart::AutostartOptions {
            state_dir: args.state_dir.as_ref().map(|dir| dir.to_string_lossy().into_owned()),
            port: args.port,
            ..Default::default()
        },
    )
    .await;
    if args.json {
        // `{ ...status, autostart }`, which is the shape `packages/client` parses.
        let mut payload = serde_json::to_value(&status).unwrap_or_default();
        if let Some(object) = payload.as_object_mut() {
            object.insert("autostart".into(), serde_json::to_value(&autostart).unwrap_or_default());
        }
        println!("{}", pretty(&payload));
    } else {
        for line in format_daemon_status(&status) {
            println!("{line}");
        }
        for line in crate::autostart::format_autostart_line(&autostart) {
            println!("{line}");
        }
    }
    EXIT_OK
}

async fn run_start(args: &StartArgs) -> u8 {
    let options = StartOptions {
        target: target(args.state_dir.as_ref(), args.port),
        mirror: args.no_mirror.then_some(false),
        started_by: Some(cadre_protocol::generated::DaemonInfoResultStartedBy::Cli),
        wait_ms: args.wait,
        poll_interval_ms: None,
        info_timeout_ms: None,
    };
    match control::start_daemon_detached(&options).await {
        Ok(result) => {
            emit_status(&result.status, args.json);
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_stop(args: &StopArgs) -> u8 {
    let result = control::stop_daemon(&StopOptions {
        target: target(args.state_dir.as_ref(), args.port),
        timeout_ms: args.timeout,
        force: args.force,
        gate: terminal_order(),
        info_timeout_ms: None,
    })
    .await;
    match result {
        Ok(result) => {
            if args.json {
                println!("{}", pretty(&result));
            } else if result.stopped {
                println!(
                    "stopped the daemon (pid {}, {})",
                    result.pid.map_or_else(|| "unknown".to_string(), |pid| pid.to_string()),
                    serde_json::to_value(result.method)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_string))
                        .unwrap_or_default()
                );
            } else {
                println!("no daemon is running");
            }
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_restart(args: &RestartArgs) -> u8 {
    let options = RestartOptions {
        start: StartOptions {
            target: target(args.state_dir.as_ref(), args.port),
            mirror: None,
            started_by: Some(cadre_protocol::generated::DaemonInfoResultStartedBy::Cli),
            wait_ms: args.wait,
            poll_interval_ms: None,
            info_timeout_ms: None,
        },
        timeout_ms: args.timeout,
        gate: terminal_order(),
        force: false,
    };
    match control::restart_daemon(&options).await {
        Ok(result) => {
            emit_status(&result.status, args.json);
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_logs(args: &LogsArgs) -> u8 {
    let resolved = match control::resolve_target(&target(args.state_dir.as_ref(), None)) {
        Ok(resolved) => resolved,
        Err(message) => return report_failure(&Failure::unknown(message), args.json),
    };
    let (file, lines) =
        control::read_daemon_logs(&resolved.state_dir, Some(args.lines.unwrap_or(DEFAULT_LOG_LINES)));
    if args.json {
        println!("{}", pretty(&serde_json::json!({ "file": file, "lines": lines })));
    } else {
        for line in lines {
            println!("{line}");
        }
    }
    if !args.follow {
        return EXIT_OK;
    }
    // `--follow` ends on the signal, not on a condition: the log is a stream. `Ok(())` rather than
    // a wildcard, because `ctrl_c()` resolves `Err` when the handler cannot be *installed*, and
    // treating that as a keypress would exit immediately and silently.
    tokio::select! {
        () = control::follow_daemon_logs(&resolved.state_dir, |line| println!("{line}")) => {}
        Ok(()) = tokio::signal::ctrl_c() => {}
    }
    EXIT_OK
}

fn emit_status(status: &DaemonStatus, json: bool) {
    if json {
        println!("{}", pretty(status));
        return;
    }
    for line in format_daemon_status(status) {
        println!("{line}");
    }
}

/// The one failure shape every verb owes (§7.9), on **stderr**, with the documented exit code.
pub(crate) fn report_failure(failure: &Failure, json: bool) -> u8 {
    if json {
        eprintln!("{}", pretty(&failure.to_json()));
        return failure.exit_code;
    }
    eprintln!("error: {}", failure.message);
    if !failure.hint.is_empty() {
        eprintln!("hint: {}", failure.hint);
    }
    // `conflict` is not printed separately: the offender is already interpolated into the message,
    // and it stays in the `--json` payload as the structured escape a UI needs (§10.1).
    if let Some(tail) = failure.log_tail.as_ref().filter(|tail| !tail.is_empty()) {
        eprintln!("last {} log line{}:", tail.len(), if tail.len() == 1 { "" } else { "s" });
        for line in tail {
            eprintln!("  {line}");
        }
    }
    failure.exit_code
}

/// Two-space JSON, matching `JSON.stringify(x, null, 2)` — the shape the desktop app parses.
fn pretty<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|err| format!("{{\"error\":\"{err}\"}}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory as _;

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("cadre").chain(args.iter().copied()))
    }

    #[test]
    fn the_grammar_itself_is_well_formed() {
        // clap's own assertions: duplicate long flags, a subcommand with no name, an argument that
        // both takes a value and is a flag. They are debug-only, so without this they fire on a
        // user's first run instead of here.
        Cli::command().debug_assert();
    }

    #[test]
    fn the_five_nested_daemon_verbs_still_parse_because_the_gui_speaks_only_those() {
        // `packages/client/src-tauri/src/argv.rs` allowlists exactly these five and rejects bare
        // verbs. This test is the other half of that boundary: the allowlist is only meaningful if
        // what it lets through still exists here.
        for verb in ["start", "stop", "restart", "status", "logs"] {
            assert!(parse(&["daemon", verb]).is_ok(), "daemon {verb}");
            assert!(parse(&["daemon", verb, "--json"]).is_ok(), "daemon {verb} --json");
        }
    }

    #[test]
    fn the_exact_argv_the_gui_sends_is_accepted() {
        // Copied from `argv.rs`'s own acceptance tests, so the two cannot drift apart silently.
        assert!(parse(&["daemon", "start", "--port", "7878", "--wait", "15000", "--json"]).is_ok());
        assert!(parse(&["daemon", "stop", "--timeout", "10000", "--force", "--json"]).is_ok());
        assert!(parse(&["daemon", "logs", "--lines", "200", "--json"]).is_ok());
        assert!(parse(&["daemon", "start", "--no-mirror"]).is_ok());
        assert!(parse(&["daemon", "status"]).is_ok());
    }

    #[test]
    fn the_new_top_level_aliases_exist_and_do_not_replace_the_nested_forms() {
        assert!(matches!(parse(&["stop"]).expect("stop").command, Command::Stop(_)));
        assert!(matches!(parse(&["restart"]).expect("restart").command, Command::Restart(_)));
        assert!(matches!(
            parse(&["daemon", "stop"]).expect("daemon stop").command,
            Command::Daemon { verb: DaemonVerb::Stop(_) }
        ));
    }

    #[test]
    fn up_defaults_to_port_7878_with_mirroring_on() {
        let Command::Up(args) = parse(&["up"]).expect("up").command else { panic!("not up") };
        assert_eq!(args.port, crate::probe::DEFAULT_DAEMON_PORT);
        assert!(!args.no_mirror, "mirroring is on by default, as it is in the TypeScript");
        assert!(args.state_dir.is_none());
    }

    #[test]
    fn state_dir_is_accepted_by_up_and_by_the_daemon_verbs() {
        // The Windows login task runs `daemon start` and cannot carry environment variables, so
        // argv is the only channel it has to pin a state directory.
        let up = parse(&["up", "--state-dir", "/srv/cadre", "--port", "7900"]).expect("up");
        assert_eq!(up.command.state_dir(), Some(&PathBuf::from("/srv/cadre")));
        let start = parse(&["daemon", "start", "--state-dir", "/srv/cadre", "--wait", "3000"])
            .expect("daemon start");
        assert_eq!(start.command.state_dir(), Some(&PathBuf::from("/srv/cadre")));
        let logs = parse(&["daemon", "logs", "--state-dir", "/srv/cadre"]).expect("daemon logs");
        assert_eq!(logs.command.state_dir(), Some(&PathBuf::from("/srv/cadre")));
    }

    #[test]
    fn an_unknown_verb_or_flag_is_refused_rather_than_ignored() {
        assert!(parse(&["daemon"]).is_err(), "`daemon` alone needs a subcommand");
        assert!(parse(&["daemon", "frobnicate"]).is_err());
        assert!(parse(&["daemon", "status", "--nope"]).is_err());
        assert!(parse(&[]).is_err());
        // A mistyped `--no-mirrors` silently dropped would start a daemon doing the opposite of
        // what was asked.
        assert!(parse(&["up", "--no-mirrors"]).is_err());
        assert!(parse(&["up", "--port"]).is_err());
        assert!(parse(&["up", "--port", "not-a-number"]).is_err());
    }

    #[test]
    fn a_flag_that_means_nothing_to_the_verb_is_an_error_rather_than_a_no_op() {
        // Stricter than `parseArgs`, and the same table `argv.rs` enforces: accepting
        // `daemon status --force` teaches a caller that it does something.
        assert!(parse(&["daemon", "status", "--force"]).is_err());
        assert!(parse(&["daemon", "logs", "--port", "7878"]).is_err());
        assert!(parse(&["daemon", "stop", "--no-mirror"]).is_err());
    }

    #[test]
    fn the_version_line_names_the_build_the_protocol_and_the_runtime() {
        let line = version_line();
        assert!(line.starts_with("cadre "), "{line}");
        assert!(line.contains(cadre_transport::PROTOCOL_VERSION), "{line}");
        // Never "node": there is none under this binary, and naming one would send a reporter to
        // an installation that is not involved.
        assert!(!line.contains("node"), "{line}");
    }
}
