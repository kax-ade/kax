//! `cadre run claude` — the verb body, and the argument parsing that is most of it.
//!
//! The body itself is eighteen lines (`cli.ts:1215-1241`): get a terminal or refuse, call
//! [`super::run_wrapper::run_wrapped`], print the sentence the outcome carries and exit with its
//! code. The parsing is where the decisions are, and there are four.
//!
//! # 1. The `--` split happens before this command's own parse
//!
//! The wrapped CLI has its own flags and several of them (`--model`, `--resume`) are spelled the
//! same as this command's: folding both sets into one parse would make `cadre run claude --model
//! x` ambiguous about who the model is for, and the answer differs — this one records a binding,
//! that one is passthrough. `cli.ts:494-497` cuts the argv at the first `--` before `parseArgs`
//! sees it; here that is `clap`'s `last = true`, which means an argument reachable **only** after
//! `--`. Same rule, expressed to the parser instead of ahead of it.
//!
//! # 2. `--version` after `--` belongs to the wrapped CLI
//!
//! `cadre run claude -- --version` asks *claude* for its version. `clap` stops interpreting at
//! `--`, so the root command's `--version` never sees it, which is the behaviour `cli.test.ts`
//! pins with "leaves a wrapped CLI's own --version alone".
//!
//! # 3. Vendor before flags, and the vendor check before the reserved-flag check
//!
//! The order is `cli.ts:517-546` and it follows from the reservation being **per vendor**: `-c` is
//! `--continue` for claude and `--config` for codex, so there is no reserved set to consult until
//! the vendor is known — and "we do not wrap this vendor at all" is the more useful answer to
//! `cadre run codex -- -c model=o3` than a flag complaint.
//!
//! # 4. The reserved-flag table is read, never copied
//!
//! [`cadre_protocol::binding::reserved_cli_flag`] is the same table the daemon enforces for every
//! caller, so this check is no longer the fence — it is the early, local half of one, kept because
//! a refusal before the socket is dialled names the argument the user typed and costs no round
//! trip. `cli.ts:530-535` warns that a second copy of the list is exactly how it drifts, and names
//! `--from-pr` as a flag the old hand-written copy had already missed.

use std::sync::Arc;

use cadre_protocol::binding::{reserved_cli_flag, ArgsRecord};
use cadre_protocol::generated::{SessionMode, Vendor};
use cadre_transport::{TransportClient, TransportClientOptions};
use serde_json::Value;

use super::run_wrapper::{describe_outcome, run_wrapped, RunWrappedOptions};
use super::spawn_verb::{resolve_cwd, usage_refusal, DEFAULT_DAEMON_URL};
use super::terminal::process_terminal;
use crate::cli::RunArgs;

/// `cli.ts:524`, byte for byte.
const USAGE: &str = "usage: cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]";

/// `cli.ts:525`, byte for byte — a finding rather than an omission.
///
/// codex-cli 0.147.0 has no way to pin a session id for an interactive TUI, so wrapping it would
/// reintroduce the discovery race §3.1 exists to remove. See §5.3 of the design spec for the flags
/// and channels checked.
const CODEX_REFUSAL: &str = "cadre run does not support codex: its CLI cannot pin a session id for an interactive session, so the wrapper would have to guess which transcript is ours (design §5.3). Use `cadre spawn --vendor codex`.";

/// `cli.ts:1221`, byte for byte.
///
/// Refused rather than degraded: a wrapper without a terminal is a `cadre spawn` with extra steps,
/// and the vendor TUIs behave differently enough on a pipe that pretending otherwise produces a
/// session nobody can read.
const NO_TERMINAL: &str = "error: cadre run needs an interactive terminal (stdin/stdout are not a TTY here). Use `cadre spawn` instead.";

/// Why `cadre run <vendor>` cannot work in a build that registers no terminal driver.
///
/// Not a port of anything: the TypeScript had no reason for it, because this is the refusal the
/// *daemon* would give, arriving too late to be useful. `cadred` deliberately registers no `pty`
/// driver in Preview (design D9, pinned by `no_terminal_driver_is_registered_for_preview`), so a
/// spawn asking for [`SessionMode::Pty`] is answered `no adapter for vendor claude in mode pty
/// (this daemon has: sdk)` — after the wrapper has already demanded an interactive terminal and
/// connected to a daemon.
///
/// That order made [`NO_TERMINAL`] actively misleading: it says to come back from a real terminal,
/// and coming back from one does not help. Whether any vendor can run a terminal session is a fact
/// about the build, so it is answered before anything environmental is asked about.
fn no_terminal_driver_refusal(vendor: Vendor) -> String {
    // The enum's spelling on the wire, through serde rather than a second hand-written table —
    // the same reason `ps.rs` renders its enums this way.
    let vendor = serde_json::to_value(vendor)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "that vendor".to_owned());
    format!(
        "cadre run cannot run {vendor} in a terminal: this build registers no terminal driver, so \
         the daemon would refuse the session after you found a terminal for it (design D9). Use \
         `cadre spawn --vendor {vendor}` instead — same conversation, no terminal."
    )
}

/// The refusal `cadre run` owes before it connects to anything, or `None` to go ahead.
///
/// **The order is the whole point, which is why this is a function rather than two `if`s inside
/// [`run_run`].** A build with no terminal driver cannot serve this command from *any* terminal, so
/// asking about the build first is the difference between one accurate refusal and a wasted trip to
/// a real console. Written as a pure decision over `(build, environment)` so that order is a thing a
/// test can state: the driver refusal has to win even when `has_terminal` is `true`, and that is the
/// case no assertion about the sentences alone can reach.
fn startup_refusal(vendor: Vendor, has_terminal: bool) -> Option<String> {
    if !cadre_protocol::binding::vendor_can_run_mode(vendor, SessionMode::Pty) {
        return Some(no_terminal_driver_refusal(vendor));
    }
    if !has_terminal {
        return Some(NO_TERMINAL.to_owned());
    }
    None
}

/// `cli.ts:539-545` — one sentence assembled from five template fragments.
fn reserved_flag_refusal(flag: &str) -> String {
    format!(
        "{flag} is the daemon's to pass, not yours: cadre run mints the session id itself \
         (design §3.1) and the passthrough is appended after it, so this would silently point the \
         CLI at a different transcript than the one CADRE is tracking — and past the check that \
         refuses to run two CLIs on one transcript. To continue an existing conversation, use \
         `cadre attach`; to branch one, fork it."
    )
}

/// `cli.ts:508` — the message for a positional the parser had no slot for.
fn unexpected_argument(extra: &str) -> String {
    format!("unexpected argument {extra} — flags for the wrapped CLI go after `--`")
}

/// Everything the verb needs, once the argv has been judged.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRun {
    pub vendor: Vendor,
    pub cwd: String,
    pub url: String,
    pub cli_args: Vec<String>,
    pub model: Option<String>,
    pub endpoint: Option<String>,
    pub name: Option<String>,
}

/// The parse, as a function so its four refusals are testable without a terminal.
///
/// # Errors
///
/// The message the TypeScript's `{ cmd: "error", message }` carries, verbatim.
pub fn parse_run(args: &RunArgs) -> Result<ParsedRun, String> {
    // `if (extra !== undefined)` comes **before** the vendor check: a second positional is a
    // mistyped passthrough far more often than it is a vendor problem, and the message says where
    // the flags go.
    if let Some(extra) = args.extra.first() {
        return Err(unexpected_argument(extra));
    }
    // Not a `clap` `ValueEnum`: see `spawn_verb`'s module docs. Here the difference is sharper
    // still, because the refusal for `codex` is a paragraph rather than a list of possible values.
    let vendor = match args.vendor.as_deref() {
        Some("claude") => Vendor::Claude,
        Some("codex") => return Err(CODEX_REFUSAL.to_string()),
        _ => return Err(USAGE.to_string()),
    };
    // The shared table, read rather than copied. It takes the *record* a spawn would carry, so
    // `cliArgs` is wrapped exactly as `run.ts:381` puts it into `args`.
    let mut record = ArgsRecord::new();
    record.insert(
        "cliArgs".to_string(),
        Value::Array(
            args.cli_args
                .iter()
                .map(|arg| Value::String(arg.clone()))
                .collect(),
        ),
    );
    if let Some(smuggled) = reserved_cli_flag(vendor, &record) {
        return Err(reserved_flag_refusal(smuggled));
    }
    Ok(ParsedRun {
        vendor,
        cwd: resolve_cwd(args.cwd.as_deref()),
        url: args
            .url
            .clone()
            .unwrap_or_else(|| DEFAULT_DAEMON_URL.to_string()),
        cli_args: args.cli_args.clone(),
        model: args.model.clone(),
        endpoint: args.endpoint.clone(),
        name: args.name.clone(),
    })
}

pub async fn run_run(args: &RunArgs) -> u8 {
    let parsed = match parse_run(args) {
        Ok(parsed) => parsed,
        Err(message) => return usage_refusal(&message),
    };
    // The build question before the environment question — see `startup_refusal`.
    let terminal = process_terminal();
    if let Some(refusal) = startup_refusal(parsed.vendor, terminal.is_some()) {
        eprintln!("{refusal}");
        return 1;
    }
    // `startup_refusal` returned `None`, which it only does when a terminal was found.
    let Some(terminal) = terminal else {
        eprintln!("{NO_TERMINAL}");
        return 1;
    };
    let identity = super::default_identity();
    // Local only. The wrapped terminal is *this* one, so there is no sense in which a CLI on
    // another machine could be attached to it; `cadre spawn --machine` remains the remote path.
    let client = Arc::new(TransportClient::new(
        parsed.url.clone(),
        TransportClientOptions::default(),
    ));
    let outcome = run_wrapped(RunWrappedOptions {
        client,
        vendor: parsed.vendor,
        cwd: parsed.cwd,
        terminal,
        user_id: identity.clone(),
        name: parsed.name.unwrap_or(identity),
        // Required by default (#746), and only ever sent to the daemon `daemon.lock` describes.
        loopback: crate::probe::loopback_dial_for(
            &cadred::paths::default_config_dir(),
            &parsed.url,
        ),
        cli_args: parsed.cli_args,
        model: parsed.model,
        endpoint: parsed.endpoint,
        stderr: Arc::new(|line: &str| eprintln!("{line}")),
    })
    .await;
    let described = describe_outcome(&outcome);
    if let Some(message) = described.message {
        eprintln!("{message}");
    }
    exit_code(described.exit_code)
}

/// The wrapped CLI's exit code, as this process can report it.
///
/// `bin.ts` assigns it to `process.exitCode` and Node hands the platform whatever it was given;
/// this crate's `main` returns an `ExitCode`, which is a byte. The low eight bits are what a Unix
/// parent observes either way (`process.exitCode = -1` is 255 there, and so is this), so the
/// divergence is confined to Windows, where Node would report a code above 255 in full and this
/// truncates it. No vendor CLI exits outside 0..=255; recorded rather than engineered around,
/// because widening `Command::run`'s return type for an unreachable case would touch every verb.
fn exit_code(code: i64) -> u8 {
    u8::try_from(code).unwrap_or_else(|_| u8::try_from(code & 0xff).unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(vendor: Option<&str>, cli_args: &[&str]) -> RunArgs {
        RunArgs {
            vendor: vendor.map(str::to_string),
            extra: Vec::new(),
            cwd: None,
            url: None,
            name: None,
            model: None,
            endpoint: None,
            cli_args: cli_args.iter().map(|arg| (*arg).to_string()).collect(),
        }
    }

    /// `cli.test.ts`: "parses run, keeping the wrapped CLI's own flags out of its own parse".
    #[test]
    fn a_bare_run_claude_takes_this_processs_cwd_and_the_loopback_daemon() {
        let parsed = parse_run(&args(Some("claude"), &[])).expect("claude");
        assert_eq!(parsed.vendor, Vendor::Claude);
        assert_eq!(parsed.url, "ws://127.0.0.1:7878");
        assert_eq!(
            parsed.cwd,
            std::env::current_dir()
                .expect("a cwd")
                .to_string_lossy()
                .into_owned()
        );
        assert_eq!(parsed.cli_args, Vec::<String>::new());
        assert_eq!(parsed.model, None);
    }

    /// The same test's second half: `--model` **before** `--` is the binding's, and after it is
    /// passthrough. Both may be present at once and they mean different things.
    #[test]
    fn a_model_before_the_separator_is_the_bindings_and_after_it_is_passthrough() {
        let parsed = parse_run(&RunArgs {
            vendor: Some("claude".to_string()),
            extra: Vec::new(),
            cwd: Some("/w".to_string()),
            url: Some("ws://h:1".to_string()),
            name: None,
            model: Some("opus".to_string()),
            endpoint: None,
            cli_args: vec![
                "--model".to_string(),
                "sonnet".to_string(),
                "--dangerously-skip-permissions".to_string(),
            ],
        })
        .expect("claude");
        assert_eq!(parsed.cwd, "/w");
        assert_eq!(parsed.url, "ws://h:1");
        assert_eq!(parsed.model.as_deref(), Some("opus"));
        assert_eq!(
            parsed.cli_args,
            vec!["--model", "sonnet", "--dangerously-skip-permissions"]
        );
    }

    /// `cli.test.ts`: "refuses passthrough flags that would decouple the CLI from the session
    /// CADRE is tracking" — every flag in the shared table, named in its own refusal.
    #[test]
    fn every_reserved_passthrough_flag_is_refused_and_named() {
        for flag in [
            "--session-id",
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--fork-session",
            "--from-pr",
        ] {
            let refusal = parse_run(&args(Some("claude"), &[flag, "x"])).expect_err(flag);
            assert!(refusal.contains(flag), "{flag}: {refusal}");
            assert!(refusal.contains("cadre attach"), "{flag}: {refusal}");
        }
        // `--flag=value` is the same flag.
        assert!(parse_run(&args(Some("claude"), &["--resume=abc"])).is_err());
        // Anything else passes through untouched.
        let parsed = parse_run(&args(Some("claude"), &["--verbose", "--add-dir", "/x"]))
            .expect("unreserved flags");
        assert_eq!(parsed.cli_args, vec!["--verbose", "--add-dir", "/x"]);
        // `cadre run claude -- --version` asks *claude* for its version.
        let version = parse_run(&args(Some("claude"), &["--version"])).expect("--version");
        assert_eq!(version.cli_args, vec!["--version"]);
    }

    /// `cli.test.ts`: "refuses run for codex, naming why rather than failing later".
    #[test]
    fn codex_is_refused_by_name_and_a_missing_vendor_gets_the_usage_line() {
        let refusal = parse_run(&args(Some("codex"), &[])).expect_err("codex");
        assert!(refusal.contains("cannot pin a session id"), "{refusal}");
        assert_eq!(refusal, CODEX_REFUSAL);
        assert_eq!(parse_run(&args(None, &[])).expect_err("no vendor"), USAGE);
        assert_eq!(
            parse_run(&args(Some("gemini"), &[])).expect_err("gemini"),
            USAGE
        );
    }

    /// The same test's last case: a stray positional names where the flags go. And it is checked
    /// **before** the vendor, so `cadre run codex extra` complains about the positional.
    #[test]
    fn a_stray_positional_says_where_the_wrapped_clis_flags_go() {
        let mut with_extra = args(Some("claude"), &[]);
        with_extra.extra = vec!["extra".to_string()];
        let refusal = parse_run(&with_extra).expect_err("extra");
        assert!(refusal.contains("go after `--`"), "{refusal}");
        assert_eq!(
            refusal,
            "unexpected argument extra — flags for the wrapped CLI go after `--`"
        );

        let mut codex_with_extra = args(Some("codex"), &[]);
        codex_with_extra.extra = vec!["extra".to_string()];
        assert!(
            parse_run(&codex_with_extra)
                .expect_err("order")
                .contains("go after `--`"),
            "the positional check runs before the vendor check"
        );
    }

    /// The build says whether a terminal session is possible, so the refusal must not send the
    /// user looking for a terminal that cannot help.
    ///
    /// Reads [`cadre_protocol::binding::vendor_can_run_mode`] rather than asserting a fixed answer:
    /// while Preview registers no `pty` driver this is the path every `cadre run` takes, and when a
    /// driver ships the assertion follows the protocol instead of having to be found and deleted.
    #[test]
    fn a_build_with_no_terminal_driver_says_so_instead_of_asking_for_a_terminal() {
        let terminal_possible =
            cadre_protocol::binding::vendor_can_run_mode(Vendor::Claude, SessionMode::Pty);
        assert!(
            !terminal_possible,
            "a pty driver ships now — this test has become the other case, and `run_run` should \
             reach the terminal check"
        );

        // **With a terminal in hand.** This is the case the old sentence got wrong and the one an
        // assertion about wording alone cannot reach: finding a console does not help, so the build
        // refusal has to win here rather than deferring to the environment check.
        let refusal = startup_refusal(Vendor::Claude, true).expect("a driverless build refuses");
        assert!(refusal.contains("claude"), "{refusal}");
        assert!(
            refusal.contains("cadre spawn --vendor claude"),
            "it has to name the thing that does work: {refusal}"
        );
        assert!(
            !refusal.contains("not a TTY"),
            "this is the wrong reason, and the one that wastes a trip to a console: {refusal}"
        );

        // And without one, the same refusal rather than the TTY sentence — the ordering, stated.
        assert_eq!(
            startup_refusal(Vendor::Claude, false).as_deref(),
            Some(refusal.as_str()),
            "a missing terminal must not shadow the reason a terminal would not help"
        );

        // The sentence a user greps for stays available for the case it is actually about.
        assert!(NO_TERMINAL.contains("not a TTY"));
    }

    /// The three sentences a user greps for, pinned against the TypeScript's spelling.
    #[test]
    fn the_refusal_sentences_are_the_typescripts_byte_for_byte() {
        assert_eq!(
            USAGE,
            "usage: cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]"
        );
        assert_eq!(
            NO_TERMINAL,
            "error: cadre run needs an interactive terminal (stdin/stdout are not a TTY here). Use `cadre spawn` instead."
        );
        assert_eq!(
            reserved_flag_refusal("--resume"),
            "--resume is the daemon's to pass, not yours: cadre run mints the session id itself \
             (design §3.1) and the passthrough is appended after it, so this would silently point \
             the CLI at a different transcript than the one CADRE is tracking — and past the check \
             that refuses to run two CLIs on one transcript. To continue an existing conversation, \
             use `cadre attach`; to branch one, fork it."
        );
    }

    /// The wrapped CLI's code reaches the process, including the two edges a byte cannot hold.
    #[test]
    fn an_exit_code_is_reported_as_the_low_byte_the_way_a_unix_parent_sees_it() {
        assert_eq!(exit_code(0), 0);
        assert_eq!(exit_code(7), 7);
        assert_eq!(exit_code(255), 255);
        assert_eq!(exit_code(-1), 255);
        assert_eq!(exit_code(300), 44);
    }
}
