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
    /// Start a session and drive it from this terminal, line by line.
    Spawn(SpawnArgs),
    /// Join a session that already exists, wherever it is running.
    Attach(AttachArgs),
    /// Launch the real CLI under a daemon-owned terminal and attach this one to it.
    ///
    /// The session is shared from its first byte — no discovery, no take-over. Ctrl-] detaches and
    /// leaves it running; only the CLI exiting ends it.
    Run(RunArgs),
    /// Restart the background daemon. Alias for `cadre daemon restart`.
    Restart(RestartArgs),
}

/// `cadre spawn` — every flag a free string, checked against a literal list rather than declared
/// to `clap` as a `ValueEnum`. See [`crate::verbs::spawn_verb`] for why the refusal *sentence* is
/// the thing being preserved.
#[derive(Debug, Args)]
pub struct SpawnArgs {
    #[arg(long)]
    pub vendor: Option<String>,
    #[arg(long)]
    pub cwd: Option<String>,
    #[arg(long)]
    pub adapter: Option<String>,
    /// The daemon socket. Ignored by a `--machine` spawn, which goes over the relay.
    #[arg(long)]
    pub url: Option<String>,
    /// Spawn on another machine, through the relay.
    #[arg(long)]
    pub machine: Option<String>,
    #[arg(long)]
    pub permissions: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    /// Take the turn lease for this run, and report every change to it.
    #[arg(long)]
    pub lock: bool,
    /// Pin the connection to the relay for IP privacy.
    #[arg(long = "relay-only")]
    pub relay_only: bool,
    /// The binding's model and endpoint (design §2), not adapter passthrough.
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub endpoint: Option<String>,
}

/// `cadre attach <sessionId>` — relay-wide, so its `--url` is a relay URL.
#[derive(Debug, Args)]
pub struct AttachArgs {
    pub session_id: Option<String>,
    /// A second positional, which the TypeScript refuses with the usage line rather than with the
    /// parser's own words. Declared so it can be refused *here*, in that sentence.
    #[arg(hide = true)]
    pub extra: Vec<String>,
    #[arg(long)]
    pub url: Option<String>,
    #[arg(long)]
    pub permissions: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long = "relay-only")]
    pub relay_only: bool,
}

/// `cadre run claude [flags] [-- <claude args>]`.
///
/// `cli_args` is `last = true`: reachable **only** after `--`, which is `cli.ts:494-497`'s split
/// expressed to the parser instead of ahead of it. `allow_hyphen_values` is what lets the wrapped
/// CLI's own `--version` through to it.
#[derive(Debug, Args)]
pub struct RunArgs {
    pub vendor: Option<String>,
    #[arg(hide = true)]
    pub extra: Vec<String>,
    #[arg(long)]
    pub cwd: Option<String>,
    #[arg(long)]
    pub url: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub endpoint: Option<String>,
    #[arg(last = true, allow_hyphen_values = true)]
    pub cli_args: Vec<String>,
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
            // These four read the relay or a daemon socket, never a state dir: there is nothing
            // local for them to point at.
            Self::Ps(_) | Self::Spawn(_) | Self::Attach(_) | Self::Run(_) => None,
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
        Command::Spawn(args) => crate::verbs::spawn_verb::run_spawn(&args).await,
        Command::Attach(args) => crate::verbs::attach_verb::run_attach(&args).await,
        Command::Run(args) => crate::verbs::run_verb::run_run(&args).await,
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

    /// `cli.test.ts`: "parses run, keeping the wrapped CLI's own flags out of its own parse".
    ///
    /// The TypeScript cuts the argv at the first `--` *before* `parseArgs` sees it; `clap`'s
    /// `last = true` is the same rule stated to the parser. What matters is the consequence:
    /// `--model` on the left of the separator is the binding's and on the right is passthrough,
    /// and the same spelling must not collapse into one meaning.
    #[test]
    fn the_separator_keeps_the_wrapped_clis_flags_out_of_this_commands_parse() {
        let Command::Run(bare) = parse(&["run", "claude"]).expect("run claude").command else {
            panic!("not run")
        };
        assert_eq!(bare.vendor.as_deref(), Some("claude"));
        assert!(bare.cli_args.is_empty());
        assert!(bare.extra.is_empty());

        let Command::Run(split) = parse(&[
            "run", "claude", "--cwd", "/w", "--model", "opus", "--url", "ws://h:1",
            "--", "--model", "sonnet", "--dangerously-skip-permissions",
        ])
        .expect("run with a passthrough")
        .command
        else {
            panic!("not run")
        };
        assert_eq!(split.cwd.as_deref(), Some("/w"));
        assert_eq!(split.url.as_deref(), Some("ws://h:1"));
        assert_eq!(split.model.as_deref(), Some("opus"), "the binding's model");
        assert_eq!(
            split.cli_args,
            vec!["--model", "sonnet", "--dangerously-skip-permissions"],
            "and claude's, untouched"
        );
    }

    /// `cli.test.ts`: "leaves a wrapped CLI's own --version alone".
    ///
    /// `cadre run claude -- --version` asks *claude* for its version. Matching the flag anywhere
    /// in argv instead of in the subcommand slot would answer for CADRE and never launch anything
    /// — and `clap` has a real `--version` on the root command, so this is not hypothetical.
    #[test]
    fn a_wrapped_clis_own_version_flag_is_not_this_binarys() {
        let Command::Run(args) =
            parse(&["run", "claude", "--", "--version"]).expect("run -- --version").command
        else {
            panic!("not run")
        };
        assert_eq!(args.vendor.as_deref(), Some("claude"));
        assert_eq!(args.cli_args, vec!["--version"]);
        // ...while `cadre --version` still answers for CADRE.
        assert!(matches!(
            parse(&["--version"]).expect_err("version exits").kind(),
            clap::error::ErrorKind::DisplayVersion
        ));
    }

    /// A second positional reaches the verb rather than `clap`'s "unexpected argument", because
    /// the TypeScript answers it with a sentence that names where the flags go
    /// (`cli.ts:508`) and `clap`'s own words do not.
    #[test]
    fn a_stray_positional_reaches_the_verb_so_it_can_answer_in_the_typescripts_words() {
        let Command::Run(args) = parse(&["run", "claude", "extra"]).expect("extra").command else {
            panic!("not run")
        };
        assert_eq!(args.extra, vec!["extra"]);

        let Command::Attach(args) = parse(&["attach", "s-1", "extra"]).expect("extra").command
        else {
            panic!("not attach")
        };
        assert_eq!(args.session_id.as_deref(), Some("s-1"));
        assert_eq!(args.extra, vec!["extra"]);
    }

    /// `cli.test.ts`: "parses spawn with defaults and flags", "parses the binding's model and
    /// endpoint, and omits them when unset", and "parses --relay-only for relay-mode spawns".
    #[test]
    fn spawn_carries_every_flag_the_typescript_parses_and_defaults_the_rest() {
        let Command::Spawn(args) = parse(&[
            "spawn", "--vendor", "codex", "--adapter", "codex-sdk", "--permissions", "allow",
            "--url", "ws://h:1",
        ])
        .expect("spawn")
        .command
        else {
            panic!("not spawn")
        };
        assert_eq!(args.vendor.as_deref(), Some("codex"));
        assert_eq!(args.adapter.as_deref(), Some("codex-sdk"));
        assert_eq!(args.permissions.as_deref(), Some("allow"));
        assert_eq!(args.url.as_deref(), Some("ws://h:1"));
        assert!(!args.lock);
        assert!(!args.relay_only);
        assert_eq!(args.model, None, "absent rather than a default the daemon would record");

        let Command::Spawn(binding) =
            parse(&["spawn", "--vendor", "claude", "--model", "opus", "--endpoint", "https://p.test"])
                .expect("spawn")
                .command
        else {
            panic!("not spawn")
        };
        assert_eq!(binding.model.as_deref(), Some("opus"));
        assert_eq!(binding.endpoint.as_deref(), Some("https://p.test"));

        let Command::Spawn(relay) =
            parse(&["spawn", "--vendor", "claude", "--machine", "m-1", "--relay-only"])
                .expect("spawn")
                .command
        else {
            panic!("not spawn")
        };
        assert_eq!(relay.machine.as_deref(), Some("m-1"));
        assert!(relay.relay_only);
    }

    /// `cli.test.ts`: "parses attach with options and errors without a session id".
    #[test]
    fn attach_carries_its_five_options_and_leaves_a_missing_id_to_the_verb() {
        let Command::Attach(args) = parse(&[
            "attach", "s-1", "--url", "http://relay.test", "--permissions", "deny",
            "--relay-only", "--name", "Alice",
        ])
        .expect("attach")
        .command
        else {
            panic!("not attach")
        };
        assert_eq!(args.session_id.as_deref(), Some("s-1"));
        assert_eq!(args.url.as_deref(), Some("http://relay.test"));
        assert_eq!(args.permissions.as_deref(), Some("deny"));
        assert!(args.relay_only);
        assert_eq!(args.name.as_deref(), Some("Alice"));

        // A missing session id parses and is refused by the verb, in the usage sentence the
        // TypeScript prints. `clap` would have said "the following required arguments were not
        // provided", which is a different message for the same mistake.
        let Command::Attach(bare) = parse(&["attach"]).expect("bare attach").command else {
            panic!("not attach")
        };
        assert_eq!(bare.session_id, None);
    }

    /// An invalid `--vendor` or `--permissions` must reach the verb, not `clap`. This is the
    /// third trap the port's notes name, asserted rather than described: a `ValueEnum` here would
    /// make `cadre spawn --vendor gemini` refuse with a different sentence than the other CLI.
    #[test]
    fn a_bad_enum_like_value_parses_so_the_verb_can_refuse_it_in_the_typescripts_words() {
        assert!(parse(&["spawn", "--vendor", "gemini"]).is_ok());
        assert!(parse(&["spawn", "--vendor", "claude", "--permissions", "maybe"]).is_ok());
        assert!(parse(&["attach", "s-1", "--permissions", "maybe"]).is_ok());
        assert!(parse(&["run", "codex"]).is_ok());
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
