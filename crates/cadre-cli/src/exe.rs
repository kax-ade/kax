//! **The executable-path decision**, which the port design (§"The failure mode this introduces")
//! required PR 1 to settle rather than inherit.
//!
//! # The problem
//!
//! Two mechanisms want an absolute path to *this program*:
//!
//! 1. **The approval hook.** `cadre-adapter`'s PTY gate writes `"<exe>" --approve-hook` into every
//!    gated session's `--settings` file. Claude Code then runs that string for every tool call.
//! 2. **Autostart** (PR 5). A launchd plist, a systemd unit or a Scheduled Task holds a command
//!    line that the OS runs at login, months after it was written.
//! 3. **`cadre daemon start`**, here, which re-executes this binary as `cadre up`.
//!
//! With one binary, all three name the same file, and the file can move. It moves for ordinary
//! reasons: npm installs into a versioned directory, a Windows upgrade must **rename-then-replace**
//! because a running `.exe` cannot be deleted (measured: `delete a running .exe: Access is denied` /
//! `rename a running .exe: ok`), and a developer rebuilds into `target/debug` or `target/release`.
//!
//! # The decision
//!
//! **Re-resolve `std::env::current_exe()` on every invocation. Never read back a path this program
//! wrote down.** [`current_exe`] is the single place that resolves it, and nothing in this crate
//! persists its result.
//!
//! What that buys, stated as the failure it prevents in each case:
//!
//! - `daemon start` spawns *the build that was asked to spawn it*. A recorded path would let a
//!   freshly installed `cadre` start last month's daemon, which is exactly the skew the single
//!   binary was meant to remove.
//! - Autostart's stored path is written by `enable` and is therefore **derived, not authoritative**:
//!   PR 5 re-writes it on every `enable` and validates it on `status`, rather than trusting it.
//!   That rule is stated here because this is the file the rule is about.
//! - The approval hook already re-resolves per session (the settings file lives exactly as long as
//!   the session does), so it needs nothing new — but it is the reason a *stale* path is a security
//!   problem and not merely an inconvenience: a hook command pointing at a deleted file is a hook
//!   that fails, and a failed `PreToolUse` hook hands the decision back to the CLI, which under
//!   `bypassPermissions` runs the tool.
//!
//! # What is deliberately *not* done
//!
//! - **No canonicalisation.** `current_exe()` already reports the resolved image path on both
//!   platforms this ships to (`/proc/self/exe`; `GetModuleFileNameW`). Calling
//!   `std::fs::canonicalize` on Windows additionally rewrites the result into a `\\?\` extended
//!   path, which is a fine argument to `CreateProcess` and a *bad* string to put in a JSON settings
//!   file another program parses — so the one place it would have helped is the one place it hurts.
//! - **No `PATH` lookup for "cadre".** Resolving by name would pick whichever `cadre` the
//!   environment prefers, which on a developer machine is routinely not the one running.
//! - **No env override.** The TypeScript has `CADRE_ENGINE` and `CADRE_NODE`, and its tests lean on
//!   them heavily. Both exist because the engine is a *separate artifact* that has to be located;
//!   this binary is not separate from itself. Adding a variable that redirects what `daemon start`
//!   executes would create an injection point that has no counterpart in the thing being ported,
//!   and the tests do not need it: they run the real `cadre` binary, which is what production does.

use std::path::PathBuf;

use crate::errors::{DaemonErrorKind, Failure};

/// This program's own absolute path, resolved fresh.
///
/// # Errors
///
/// [`DaemonErrorKind::EngineMissing`] when the OS will not name the running image. That is close to
/// impossible on Windows and possible on Unix (the executable was unlinked while running), and it
/// is classified rather than panicked because the caller is a verb that has to report and exit.
pub fn current_exe() -> Result<PathBuf, Failure> {
    std::env::current_exe().map_err(|err| {
        Failure::start(
            DaemonErrorKind::EngineMissing,
            format!("this cadre executable could not locate itself ({err})"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_running_image_resolves_to_an_absolute_path_that_exists() {
        // Weak on its face and load-bearing in fact: every `daemon start` in this crate spawns
        // whatever this returns, so a relative or non-existent answer would be a verb that starts
        // nothing and reports success.
        let exe = current_exe().expect("a running test binary can name itself");
        assert!(exe.is_absolute(), "{exe:?}");
        assert!(exe.exists(), "{exe:?}");
    }
}
