//! `claude/executable.ts` — where the `claude` executable comes from.
//!
//! # Why CADRE resolves it at all
//!
//! `@anthropic-ai/claude-agent-sdk` resolves the CLI from its own exactly-pinned optional
//! dependency (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]`) and has **no
//! `PATH` fallback**: when that specifier does not resolve it throws `Native CLI binary for
//! <platform>-<arch> not found …`. That was fatal for the packaged engine —
//! `packages/cli/dist-engine/cadre.js` inlines the SDK, `dist-engine/node_modules/` holds only
//! `node-datachannel`, and every Claude spawn died with that message before a session existed. The
//! platform package cannot be the answer either: its `claude.exe` is **272 MiB**, three times the
//! bundled `node.exe`, for a program CADRE exists to *drive* and the user installs themselves.
//!
//! So CADRE resolves the executable itself. In this port that is not merely still true, it is the
//! only possibility: [`cadre_claude_sdk::ClaudeOptions::new`] takes the path as a **mandatory**
//! argument and that crate never searches (`src/options.rs`). This module is the search the two
//! halves of the repo share, and `CADRE_CLAUDE_PATH` is deliberately the same variable
//! `cadre-claude-sdk`'s live tests honour, so a developer configures the path once.
//!
//! # What did not port, and why that is a *reduction* in surface
//!
//! Step 3 of the TypeScript chain is "the SDK's own bundled platform binary", found by a two-step
//! `createRequire` through `@anthropic-ai/claude-agent-sdk`'s package layout, with a musl-vs-glibc
//! probe and a table of platform-package specifiers. **None of that exists here and none of it
//! can**: there is no npm package graph to resolve through from a Rust binary, and a daemon that
//! does not ship the SDK has no bundled binary to find. Removing it removes the two hard-coded
//! platform tables `claude/executable.ts` calls out as the cost of replaying somebody else's
//! lookup.
//!
//! The consequence is stated rather than hidden: on a machine whose *only* Claude Code is the one
//! npm installed beside the SDK, and which has none on `PATH`, this resolver reports unavailable
//! where the TypeScript would have found it. The fix is one environment variable, and it is named
//! in the failure message.

use crate::path_search::{
    find_executable_on_path, is_absolute, PathSearchDeps, Platform, BATCH_SHIM_EXTENSIONS,
};

/// The override. Same spelling as `packages/adapter/src/claude/executable.ts` and as
/// `cadre-claude-sdk`'s live tests, on purpose.
pub const CLAUDE_PATH_ENV: &str = "CADRE_CLAUDE_PATH";

/// Resolution order, most explicit first:
///
/// 1. `CADRE_CLAUDE_PATH` — an explicit instruction, so a bad value is **fatal rather than
///    skipped**. Silently ignoring an override is what makes overrides untrustworthy.
/// 2. `claude` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), **excluding
///    `.cmd`/`.bat` shims**: the path is handed to a spawn without a shell, and a batch file is not
///    launchable that way. A shim is remembered only so the failure can name it.
/// 3. A failure that names the problem and the fix.
///
/// # Errors
///
/// The message is the user-facing one; it is what [`crate::availability::AdapterAvailability`]
/// carries verbatim and what a failed spawn reports.
pub fn resolve_claude_executable(deps: &PathSearchDeps) -> Result<String, String> {
    if let Some(override_path) = deps.env.get(CLAUDE_PATH_ENV).map(|v| v.trim()) {
        if !override_path.is_empty() {
            return check_override(override_path, deps);
        }
    }

    if let Some(on_path) = find_executable_on_path("claude", deps, &BATCH_SHIM_EXTENSIONS) {
        return Ok(on_path);
    }

    // Nothing launchable anywhere. If the only `claude` on `PATH` is a batch shim, say so: "not
    // found" would send someone to reinstall the thing they have already installed.
    if let Some(shim) = find_executable_on_path("claude", deps, &[]) {
        let ext = shim.rfind('.').map_or_else(String::new, |i| shim[i..].to_string());
        return Err(format!(
            "The only Claude Code on PATH is {shim}, a shim CADRE cannot launch directly (a {ext} \
             is not an executable image, so it cannot be spawned without a shell). Install the \
             native build (https://docs.claude.com/en/docs/claude-code/setup), or set \
             {CLAUDE_PATH_ENV} to the executable the shim invokes."
        ));
    }

    let exe = if deps.platform == Platform::Windows { "claude.exe" } else { "claude" };
    Err(format!(
        "Claude Code was not found on PATH (looked for {exe}). Install Claude Code \
         (https://docs.claude.com/en/docs/claude-code/setup), or set {CLAUDE_PATH_ENV} to the full \
         path of the executable."
    ))
}

/// The override is held to the same two rules the search enforces, because it ends up in the same
/// spawn: **absolute** (it is resolved against a session's `cwd`, not ours) and **not a batch
/// shim**.
fn check_override(override_path: &str, deps: &PathSearchDeps) -> Result<String, String> {
    if !is_absolute(override_path, deps.platform) {
        return Err(format!(
            "{CLAUDE_PATH_ENV} must be an absolute path to the Claude Code executable (got \
             {override_path})."
        ));
    }
    let lower = override_path.to_lowercase();
    if BATCH_SHIM_EXTENSIONS.iter().any(|ext| lower.ends_with(ext)) {
        return Err(format!(
            "{CLAUDE_PATH_ENV} points at {override_path}; a batch shim cannot be spawned without a \
             shell. Set it to the executable the shim invokes."
        ));
    }
    if !(deps.is_executable)(override_path) {
        return Err(format!(
            "{CLAUDE_PATH_ENV} points at {override_path}, which is not an executable file. Correct \
             it, or unset {CLAUDE_PATH_ENV} to search PATH instead."
        ));
    }
    Ok(override_path.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_search::testing::fake;

    fn with_override(mut deps: PathSearchDeps, value: &str) -> PathSearchDeps {
        deps.env.insert(CLAUDE_PATH_ENV.to_string(), value.to_string());
        deps
    }

    #[test]
    fn the_override_outranks_a_perfectly_good_path_entry() {
        let deps = with_override(
            fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe", r"C:\custom\claude.exe"]),
            r"C:\custom\claude.exe",
        );
        assert_eq!(resolve_claude_executable(&deps).unwrap(), r"C:\custom\claude.exe");
    }

    #[test]
    fn a_bad_override_is_fatal_rather_than_skipped() {
        // The property the whole first branch exists for: silently falling through to the search
        // is what makes an override untrustworthy — the user would get *a* claude and never learn
        // it was not theirs.
        let deps = with_override(
            fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe"]),
            r"C:\gone\claude.exe",
        );
        let err = resolve_claude_executable(&deps).unwrap_err();
        assert!(err.contains("is not an executable file"), "{err}");
        assert!(!err.contains(r"C:\a\claude.exe"), "the search must not have run: {err}");
    }

    #[test]
    fn a_relative_override_is_refused_by_the_target_platforms_rules() {
        let deps = with_override(fake(Platform::Windows, r"C:\a", &[]), r"bin\claude.exe");
        assert!(resolve_claude_executable(&deps).unwrap_err().contains("must be an absolute path"));
    }

    #[test]
    fn an_override_pointing_at_a_shim_names_the_shell_problem() {
        let deps = with_override(
            fake(Platform::Windows, r"C:\a", &[r"C:\npm\claude.cmd"]),
            r"C:\npm\claude.cmd",
        );
        let err = resolve_claude_executable(&deps).unwrap_err();
        assert!(err.contains("batch shim"), "{err}");
    }

    #[test]
    fn a_shim_only_path_is_reported_as_a_shim_not_as_missing() {
        // "not found" would send someone to reinstall what they have installed. The wording is the
        // whole value of this branch, so it is asserted rather than the mere fact of failure.
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\claude.cmd"]);
        let err = resolve_claude_executable(&deps).unwrap_err();
        assert!(err.contains(r"C:\npm\claude.cmd"), "{err}");
        assert!(err.contains(".cmd"), "{err}");
        assert!(err.contains(CLAUDE_PATH_ENV), "{err}");
    }

    #[test]
    fn nothing_anywhere_names_the_platforms_executable_and_the_fix() {
        let deps = fake(Platform::Posix, "/usr/bin", &[]);
        let err = resolve_claude_executable(&deps).unwrap_err();
        assert!(err.contains("looked for claude)"), "{err}");
        assert!(err.contains(CLAUDE_PATH_ENV), "{err}");
    }

    #[test]
    fn an_empty_override_falls_through_to_the_search() {
        // `?.trim()` plus a length check on the TypeScript side. An exported-but-empty variable is
        // how a shell unsets one by accident, and treating it as "an explicit instruction to use
        // the empty path" would refuse every spawn on that machine.
        let deps = with_override(fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]), "   ");
        assert_eq!(resolve_claude_executable(&deps).unwrap(), "/usr/bin/claude");
    }
}
