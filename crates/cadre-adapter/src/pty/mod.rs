//! `pty/` — the daemon-owned terminal binding (design §3.1) and the approval gate that makes it
//! reviewable.
//!
//! # Reading order
//!
//! 1. [`approval_hook`] — *why* the gate is a `PreToolUse` command hook, why the shim is the daemon
//!    binary dispatching to itself, and the three ordered deadlines. Everything else here obeys it.
//! 2. [`approval_gate`] — the loopback endpoint, and an explicit account of what its token can and
//!    cannot do.
//! 3. [`session_approvals`] — the bridge from a blocked hook to CADRE's `permission_request` round
//!    trip, and why expiry denies.
//! 4. [`adapter`] — the binding itself, and §3.2's turn-granularity cost.
//! 5. [`process`], [`shell`] — the PTY, and the plain shell whose rules are deliberately different.
//!
//! # `conpty-noise.ts` has no counterpart here
//!
//! That file patches `child_process.fork` for the duration of one synchronous call so node-pty's
//! `conpty_console_list_agent.js` helper cannot write `Error: AttachConsole failed` onto the
//! daemon's stderr. The helper exists because node-pty asks which processes are attached to the
//! pseudoconsole before tearing it down, and that question can only be answered from a process with
//! no console of its own — so node-pty forks a Node script to ask it, with inherited stdio.
//!
//! `portable-pty` closes its ConPTY without forking a helper. There is no second process writing to
//! our stderr, so there is nothing to intercept, and the interception point the TypeScript had to
//! use (the `fork` call itself, because the writer is a *different process* and no stream wrapper
//! in the daemon can see it) does not exist either. The absence is a consequence of leaving
//! node-pty behind rather than an unported file.

pub mod adapter;
pub mod approval_gate;
pub mod approval_hook;
pub mod process;
mod reply_shell;
pub mod session_approvals;
pub mod shell;

pub use adapter::{
    claude_pty_argv, pty_child_env, ClaudePtyAdapter, ClaudePtyDeps, DEFAULT_PTY_COLS,
    DEFAULT_PTY_ROWS, DEFAULT_SUBMIT_DELAY_MS, DEFAULT_TRANSCRIPT_SILENCE_MS, MAX_QUEUED_SENDS,
    STRIPPED_CHILD_ENV,
};
pub use approval_gate::{
    hook_output, read_hook_payload, ApprovalTarget, HookDecision, HookRequest, PtyApprovalGate,
    Registered, APPROVAL_PATH, APPROVAL_TOKEN_HEADER, MAX_APPROVAL_BODY_BYTES,
    MAX_INFLIGHT_PER_SESSION,
};
pub use approval_hook::{
    approval_hook_command, approval_hook_settings, ask_gate, block, run_approval_shim,
    ApprovalHookSettings, ShimEnv, ShimOutcome, APPROVAL_TIMEOUT_ENV, APPROVAL_TOKEN_ENV,
    APPROVAL_URL_ENV, APPROVE_HOOK_FLAG, DEFAULT_APPROVAL_DEADLINE_MS, DEFAULT_APPROVAL_MATCHER,
    DEFAULT_HOOK_TIMEOUT_S, DEFAULT_SHIM_DEADLINE_MS, MIN_DEADLINE_MARGIN_MS,
};
pub use process::{
    spawn_pty, PtyExit, PtyHandle, PtyProcess, ReaderEnd, ReaderEndSink, SpawnPtyOptions,
};
pub use session_approvals::{describe_decider, SessionApprovals, MAX_DECIDER_CHARS};
pub use shell::{
    default_shell_for, is_elevated, kill_process_tree, shell_child_env, spawn_shell, ShellHandle,
    SpawnShellOptions, SHELL_ENV_ALLOWLIST, SHELL_KILL_GRACE_MS,
};

/// Should this process run as the approval shim instead of as a daemon?
///
/// The daemon's `main` calls this **first**, before any argument parsing, any runtime, and any
/// logging. Early because the shim's contract is a clean stdout carrying one JSON decision: a log
/// line, a banner, or a config warning on that stream is a reply the CLI cannot parse, which is a
/// hook that failed, which is fail-open.
///
/// ```no_run
/// // …the first thing `cadred`'s `main` does:
/// if cadre_adapter::pty::should_run_approval_shim(std::env::args()) {
///     cadre_adapter::pty::run_approval_shim(); // never returns
/// }
/// // …the daemon, as usual
/// ```
#[must_use]
pub fn should_run_approval_shim(mut args: impl Iterator<Item = String>) -> bool {
    // `nth(1)` rather than `any`: the flag is only meaningful as the *first* argument, which is how
    // CADRE writes the hook command. Accepting it anywhere would let a stray `--approve-hook` in a
    // user's own daemon arguments silently turn a daemon launch into a shim that reads stdin
    // forever.
    args.nth(1).as_deref() == Some(APPROVE_HOOK_FLAG)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shim_flag_is_only_honoured_as_the_first_argument() {
        let argv = |args: &[&str]| args.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        assert!(should_run_approval_shim(
            argv(&["cadred", "--approve-hook"]).into_iter()
        ));
        assert!(!should_run_approval_shim(
            argv(&["cadred", "up", "--approve-hook"]).into_iter()
        ));
        assert!(!should_run_approval_shim(argv(&["cadred"]).into_iter()));
    }
}
