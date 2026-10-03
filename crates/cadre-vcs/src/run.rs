//! The `git` process boundary — a trait, so it can be faked, and a real implementation that
//! pins the child's environment.
//!
//! # Why this is a trait when `run.ts` is a free function
//!
//! `run.ts` exports `runGit(cwd, args)` and `git-provider.ts` imports it directly. There is no
//! seam: every test of the git provider in `packages/daemon` is an integration test against a
//! real `git` in a real temp repo, and the *parsers* — which is where the risk in this layer
//! actually lives — can only be exercised through whatever output the locally installed `git`
//! happens to produce. That is why no TypeScript test covers a quoted path, a non-ASCII path,
//! an `AU` conflict or a missing `git`: producing that output on demand is exactly what the
//! missing seam would have allowed. `p4-run.ts` *does* define a `P4Runner` interface, so the
//! Perforce parsers are the well-tested half of a directory whose git half is the risky one.
//!
//! [`GitRunner`] closes that asymmetry. `RealGitRunner` is the default and the daemon never sees
//! the difference.
//!
//! # What the real runner pins, and why each one is a bug fix
//!
//! [`GIT_ENV`] is applied to every child. The TypeScript passes no environment at all, so the
//! child inherits the daemon's, and three inherited things change parsed output:
//!
//! * **Locale.** `git-provider.ts:98` decides whether a failed merge was a conflict with
//!   `message.includes("CONFLICT")`. That string comes from `_("CONFLICT (%s): Merge conflict in
//!   %s")` in git's `merge-ort.c` — it is marked for translation, so a `git` with message
//!   catalogs and a non-English `LANG` prints something else, the branch is not taken, and the
//!   provider returns `{ok: false}` **without running `git merge --abort`**, leaving the user's
//!   worktree mid-merge. (Not reproducible on this machine: Git for Windows 2.53.0 here ships no
//!   `share/locale`, so it prints English regardless of `LC_ALL`. The reasoning is from git's
//!   source, and the port additionally stops depending on the string at all — see
//!   `git_provider::GitProvider::merge`.)
//! * **`GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`.** These override `-C`. A daemon started
//!   from a git hook, or from a shell where someone exported them, inherits them and then
//!   reports another repository's status for every project on the machine. Unsetting them is the
//!   only way `-C <cwd>` means what the code assumes it means.
//! * **`GIT_TERMINAL_PROMPT`.** A prompt in a daemon's child is an infinite hang, not an error.
//!   Paired with a closed stdin, which is the half that also covers `git`'s non-terminal prompts.
//!
//! `GIT_OPTIONAL_LOCKS=0` is the one addition that is not a correctness fix: `git status`
//! normally rewrites the index to cache its `lstat` results, which makes a polling daemon fight
//! the user's own `git` for `index.lock`. The reported status is identical either way; only the
//! writeback is suppressed.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::error::{Result, VcsError};

/// A finished process: what the TypeScript's `RunResult` carries, with the exit code no longer
/// able to lie about a failed spawn (see [`crate::error`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunResult {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl RunResult {
    /// Convenience constructor for tests and fakes.
    #[must_use]
    pub fn new(stdout: impl Into<String>, stderr: impl Into<String>, code: i32) -> Self {
        Self {
            stdout: stdout.into(),
            stderr: stderr.into(),
            code,
        }
    }

    /// A successful run.
    #[must_use]
    pub fn ok(stdout: impl Into<String>) -> Self {
        Self::new(stdout, "", 0)
    }

    /// A failed run.
    #[must_use]
    pub fn fail(stderr: impl Into<String>, code: i32) -> Self {
        Self::new("", stderr, code)
    }

    #[must_use]
    pub fn succeeded(&self) -> bool {
        self.code == 0
    }

    /// stderr first, then stdout, each trimmed, empty parts dropped, joined by a newline —
    /// `gitMessage`/`p4Message` in the TypeScript, which are identical functions in two files.
    #[must_use]
    pub fn message(&self) -> String {
        [self.stderr.as_str(), self.stdout.as_str()]
            .iter()
            .map(|part| part.trim())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// `assertGitOk` / `assertP4Ok`: turn a non-zero exit into the TypeScript's error message.
    pub fn assert_ok(&self, command: &str) -> Result<()> {
        if self.succeeded() {
            return Ok(());
        }
        Err(VcsError::Command {
            command: command.to_string(),
            message: self.message(),
        })
    }
}

/// The `git` execution seam.
#[async_trait::async_trait]
pub trait GitRunner: Send + Sync + std::fmt::Debug {
    /// Run `git -C <cwd> <args...>`.
    ///
    /// `Err` means the program could not be run or could not report an exit code. A `git` that
    /// ran and failed is `Ok` with a non-zero `code`, because every caller in the provider has
    /// to distinguish those two and the TypeScript's single channel cannot.
    async fn run(&self, cwd: &Path, args: &[&str]) -> Result<RunResult>;
}

/// Environment applied to every `git` child: `Some` sets, `None` removes.
///
/// Public and inspectable because the alternative — asserting on it through a real `git` — is
/// not possible for the entries that matter. `LC_ALL` has no observable effect on a build with
/// no message catalogs (this machine), and proving `GIT_DIR` was unset requires arranging a
/// second repository *and* a poisoned parent environment. A table plus a test that reads it is
/// an honest fence; a test that spawns `git` and concludes nothing is not.
pub const GIT_ENV: &[(&str, Option<&str>)] = &[
    // Parsed English. See the module docs.
    ("LC_ALL", Some("C")),
    ("LANG", Some("C")),
    // gettext consults LANGUAGE *before* LC_ALL, so setting LC_ALL alone does not pin messages.
    ("LANGUAGE", Some("")),
    // These four override `-C <cwd>` when inherited.
    ("GIT_DIR", None),
    ("GIT_WORK_TREE", None),
    ("GIT_INDEX_FILE", None),
    ("GIT_COMMON_DIR", None),
    // A daemon has no terminal to prompt on; a prompt would hang the call forever.
    ("GIT_TERMINAL_PROMPT", Some("0")),
    // Read-only status polling should not fight the user's `git` for index.lock.
    ("GIT_OPTIONAL_LOCKS", Some("0")),
];

/// Runs the real `git`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealGitRunner;

#[async_trait::async_trait]
impl GitRunner for RealGitRunner {
    async fn run(&self, cwd: &Path, args: &[&str]) -> Result<RunResult> {
        let mut command = tokio::process::Command::new("git");
        command.arg("-C").arg(cwd).args(args);
        apply_env(&mut command);
        // Closed, not inherited: an inherited stdin lets a credential helper or a pager read
        // from the daemon's own stdin, which in a service context is either a hang or a
        // stolen keystroke.
        command.stdin(Stdio::null());
        #[cfg(windows)]
        {
            /*
                CREATE_NO_WINDOW. Without it a GUI-launched daemon flashes a console window per
                spawn, and this is the spawn that runs most: detection, the health probe, the
                default ref, every worktree list and every status poll. A daemon restart with one
                project registered is a burst of them, which is how it was reported.

                `tokio::process::Command` has its own inherent `creation_flags` on Windows, so the
                `CommandExt` import a `std::process::Command` needs is not merely unnecessary here
                -- it warns as unused. The same flag, for the same reason, is on the vendor spawns
                that are still live: `claude_host/adapter.rs`'s `spawn_host` and
                `codex_app_server/adapter.rs`'s.
            */
            command.creation_flags(0x0800_0000);
        }
        // Deliberately **not** `kill_on_drop(true)`. Dropping this future — a cancelled request,
        // a timed-out caller — then leaves `git` running to completion, which is exactly what
        // the TypeScript's uncancellable `execFile` promise does, so the port introduces no new
        // behaviour. Killing instead would signal `git` mid-write: an interrupted `worktree add`
        // or `merge` leaves `index.lock` behind and the next call fails on a lock nobody owns.
        // An orphaned child that finishes its work is the smaller of those two, but it *is* a
        // hazard: a caller that cancels and immediately retries races its own abandoned command.
        // Serialising per repository belongs to the daemon that owns the worktree, not here.
        let output = command.output().await.map_err(|source| VcsError::Spawn {
            program: "git",
            cwd: cwd.to_path_buf(),
            source,
        })?;
        Ok(RunResult {
            // Lossy, matching `execFile`'s `encoding: "utf8"`, which also substitutes U+FFFD.
            // Paths that are not valid UTF-8 exist on Linux, and neither implementation can
            // round-trip them; this at least fails at the path level rather than the call level.
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            code: output
                .status
                .code()
                .ok_or(VcsError::Signalled { program: "git" })?,
        })
    }
}

/// Shared by both real runners; `p4` wants the same locale and terminal treatment.
pub(crate) fn apply_env(command: &mut tokio::process::Command) {
    for (key, value) in GIT_ENV {
        match value {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
}

/// Where a runner should run when the caller gave no cwd (`p4` only; `git` always has one).
pub(crate) fn cwd_or_current(cwd: Option<&Path>) -> PathBuf {
    cwd.map_or_else(
        || std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        Path::to_path_buf,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_is_stderr_then_stdout_trimmed() {
        assert_eq!(
            RunResult::new(" out \n", " err \n", 1).message(),
            "err\nout"
        );
        assert_eq!(RunResult::new("only out\n", "  ", 1).message(), "only out");
        assert_eq!(RunResult::new("", "", 1).message(), "");
    }

    #[test]
    fn assert_ok_reports_the_command_label() {
        let error = RunResult::fail("boom", 128)
            .assert_ok("git worktree add")
            .unwrap_err();
        assert_eq!(error.to_string(), "git worktree add failed: boom");
    }

    #[test]
    fn the_child_environment_pins_locale_and_clears_repo_overrides() {
        // A table test, but the table is the fix: every entry here is a way an inherited
        // environment changes what the parsers downstream see.
        let lookup = |key: &str| {
            GIT_ENV
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, v)| *v)
        };
        assert_eq!(lookup("LC_ALL"), Some(Some("C")));
        assert_eq!(lookup("LANGUAGE"), Some(Some("")));
        assert_eq!(lookup("GIT_DIR"), Some(None));
        assert_eq!(lookup("GIT_WORK_TREE"), Some(None));
        assert_eq!(lookup("GIT_TERMINAL_PROMPT"), Some(Some("0")));
    }
}
