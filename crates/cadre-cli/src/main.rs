//! `cadre` — the entry point, and the order of its first three decisions.
//!
//! # 1. The approval shim, before anything else
//!
//! `cadre-adapter`'s PTY approval gate builds every gated session's `PreToolUse` hook as
//! `"<current_exe>" --approve-hook` and hands it to Claude Code through `--settings`. So **this
//! binary is the hook**. If `main` did not dispatch, every gated `pty` session would install a hook
//! command that starts a *daemon* on stdin, which never answers, which means the CLI kills it at
//! its timeout and falls through to its own permission logic — under `bypassPermissions`, running
//! the tool. A missing dispatch is not a missing feature; it is a gate that silently opens.
//!
//! The dispatch is first: before argument parsing, before the tokio runtime, before any logging,
//! because the shim's contract is a clean stdout carrying one JSON decision. See
//! [`cadre_cli::approve`] for why the check here is stricter than the adapter's own helper.
//!
//! # 2. `--state-dir`, before the runtime
//!
//! It is the argv spelling of `CADRE_CONFIG_DIR`, and setting the variable is the whole
//! implementation — every reader already goes through `default_config_dir()`. Done here, on one
//! thread, before anything else can read it or spawn.
//!
//! # 3. The runtime, last
//!
//! Built after the shim dispatch and the argument parse, so neither pays for it: a hook invocation
//! starts no scheduler and no worker threads.

use std::process::ExitCode;

use clap::Parser as _;

fn main() -> ExitCode {
    #[cfg(windows)]
    cadre_process::reply_command::dispatch_helper();
    #[cfg(windows)]
    cadre_process::sandbox::dispatch_helper();
    // The approval shim. Never returns.
    if cadre_cli::approve::is_exact_approval_shim_invocation(std::env::args()) {
        cadre_adapter::pty::run_approval_shim();
    }

    if let Some(code) = cadre_cli::plugin_job::dispatch(std::env::args_os()) {
        return code;
    }

    // Every panic from here on prints a request to report it rather than Rust's raw message.
    cadre_cli::panic_hook::install();

    // `parse` rather than `try_parse`: clap prints its own usage and exits 2, which is §7.9's usage
    // code, and its message names the argument that was wrong — which a re-render here could only
    // make worse.
    let cli = cadre_cli::cli::Cli::parse();

    if let Some(state_dir) = cli.command.state_dir() {
        std::env::set_var("CADRE_CONFIG_DIR", state_dir);
    }

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("error: cadre could not start its runtime: {err}");
            return ExitCode::from(cadre_cli::errors::EXIT_OTHER);
        }
    };
    ExitCode::from(runtime.block_on(cadre_cli::cli::run(cli.command)))
}
