//! Failures this layer can produce, and the one distinction the TypeScript could not make.
//!
//! `packages/daemon/src/vcs/run.ts` collapses *every* way a `git` invocation can go wrong into
//! an exit code, and gets the collapse backwards:
//!
//! ```js
//! const code = error && typeof error.code === "number" ? error.code : 0;
//! ```
//!
//! Node reports a failure to *start* the process as `error.code === "ENOENT"` — a string — so
//! the ternary falls through to **0**, i.e. success, with empty stdout. A machine with no `git`
//! on `PATH` therefore reports: every repo is clean, every repo has zero worktrees, and
//! `assertGitOk` never fires because the code it checks is zero. The same is true of a `git`
//! killed by a signal (`error.code === null`, `error.signal === "SIGKILL"`).
//!
//! `p4-run.ts` maps the same case to 1 instead, so the two runners in one directory disagree
//! about what "could not run the program" means. Here it is neither: it is [`VcsError::Spawn`],
//! which no exit-code comparison can swallow.
//!
//! The one place that distinction is deliberately *re-*softened is [`crate::VcsRegistry::detect`]
//! — a machine without `git` should still fall back to the `none` provider rather than fail
//! every project — but it is softened by recording the error, not by mistaking it for success.

use std::path::PathBuf;

/// The crate's result alias.
pub type Result<T> = std::result::Result<T, VcsError>;

/// Everything a provider call can fail with.
///
/// `#[non_exhaustive]` because the daemon matches on the spawn case to decide whether a machine
/// simply lacks the tool, and a future variant must not silently take an arm away from it.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum VcsError {
    /// The program could not be started at all — not installed, not executable, cwd gone.
    #[error("failed to run `{program}` in {}: {source}", cwd.display())]
    Spawn {
        program: &'static str,
        cwd: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// The child died from a signal, so there is no exit code to interpret. Unreachable on
    /// Windows (`ExitStatus::code()` is always `Some`), which is exactly why it needs naming:
    /// on Unix the alternative is `unwrap_or(0)`, and that is the TypeScript bug again.
    #[error("`{program}` was killed by a signal before it reported an exit code")]
    Signalled { program: &'static str },

    /// The program ran and reported failure. `command` is the human label the TypeScript used
    /// (`"git worktree add"`), `message` is stderr-then-stdout, trimmed and joined.
    #[error("{command} failed: {message}")]
    Command { command: String, message: String },

    /// A provider was asked for something its capabilities say it does not have.
    #[error("{operation}: {reason}")]
    Unsupported {
        operation: &'static str,
        reason: &'static str,
    },

    /// An argument was refused before it reached a command line. See [`crate::git::validate_ref`]
    /// — this is the guard the TypeScript does not have.
    #[error("refusing to pass {value:?} to {program} as {what}: {reason}")]
    Rejected {
        program: &'static str,
        what: &'static str,
        value: String,
        reason: &'static str,
    },

    /// Filesystem work done by the provider itself (creating a worktree's parent directory).
    #[error("{context}: {source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },

    /// Everything with no better home; carries the TypeScript's message verbatim where one exists.
    #[error("{0}")]
    Message(String),
}

impl VcsError {
    /// True when the tool itself could not be started — the "this machine has no `git`" case.
    ///
    /// Exists so callers can branch on it without matching a `#[non_exhaustive]` enum, and
    /// because that branch is the whole reason the variant is distinguished from an exit code.
    #[must_use]
    pub fn is_spawn_failure(&self) -> bool {
        matches!(self, VcsError::Spawn { .. })
    }
}
