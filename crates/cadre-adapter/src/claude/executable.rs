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
//! So CADRE resolves the executable itself, and since the Node host replaced the Rust driver it is
//! the only resolution there is: `packages/claude-host/src/session.mjs` passes the path it is given
//! as `pathToClaudeCodeExecutable` and never searches. This module is the search the two halves of
//! the repo share, and `CADRE_CLAUDE_PATH` is deliberately the same variable
//! `packages/claude-host/test/live.test.mjs` reads, so a developer configures the path once.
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
    configured_override, find_executable_on_path, find_refused_shim, is_absolute, OverrideSource,
    PathSearchDeps, Platform, SpawnVia,
};

/// The override. Same spelling as `packages/adapter/src/claude/executable.ts` and as
/// `packages/claude-host/test/live.test.mjs`, on purpose.
pub const CLAUDE_PATH_ENV: &str = "CADRE_CLAUDE_PATH";

/// Resolution order, most explicit first:
///
/// 1. `CADRE_CLAUDE_PATH` — an explicit instruction, so a bad value is **fatal rather than
///    skipped**. Silently ignoring an override is what makes overrides untrustworthy.
/// 2. `claude` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), minus whatever
///    `via` cannot start safely. Claude Code is installable from npm too, so on Windows the only
///    `claude` may well be a `.cmd` shim — an `sdk`-mode spawn runs one and a `pty`-mode spawn must
///    not, which is why this takes a [`SpawnVia`] rather than assuming one. A shim a terminal
///    binding refused is remembered only so the failure can name it.
/// 3. The native install in `~/.local/bin`, which desktop launches may not have on `PATH`.
/// 4. A failure that names the problem and the fix.
///
/// # Errors
///
/// The message is the user-facing one; it is what [`crate::availability::AdapterAvailability`]
/// carries verbatim and what a failed spawn reports.
pub fn resolve_claude_executable(deps: &PathSearchDeps, via: SpawnVia) -> Result<String, String> {
    if let Some((override_path, source)) =
        configured_override(CLAUDE_PATH_ENV, "Claude Code", deps)?
    {
        return check_override(&override_path, source, deps, via);
    }

    if let Some(on_path) = find_executable_on_path("claude", deps, via) {
        return Ok(on_path);
    }

    let (home_key, relative) = if deps.platform == Platform::Windows {
        ("USERPROFILE", r".local\bin\claude.exe")
    } else {
        ("HOME", ".local/bin/claude")
    };
    if let Some(home) = deps
        .env
        .get(home_key)
        .filter(|home| is_absolute(home, deps.platform))
    {
        let separator = if deps.platform == Platform::Windows {
            '\\'
        } else {
            '/'
        };
        let candidate = format!(
            "{}{separator}{relative}",
            home.trim_end_matches(['/', '\\'])
        );
        if !via.refuses_path(&candidate, deps.platform) && (deps.is_executable)(&candidate) {
            return Ok(candidate);
        }
    }

    // Nothing this spawn can launch. If a batch shim is what it refused, say so: "not found" would
    // send someone to reinstall the thing they have already installed.
    if let Some(shim) = find_refused_shim("claude", deps, via) {
        let ext = shim
            .rfind('.')
            .map_or_else(String::new, |i| shim[i..].to_string());
        return Err(format!(
            "The only Claude Code on PATH is {shim}, and a terminal binding runs it through a \
             pseudo-terminal. Windows starts a {ext} by handing the command line to cmd.exe, which \
             re-parses the quoting, so an argument could be read as a second command \
             (CVE-2024-24576) — CADRE will not spawn a batch shim that way. Install the native \
             build (https://docs.claude.com/en/docs/claude-code/setup), set {CLAUDE_PATH_ENV} to \
             the executable the shim invokes, or use sdk mode, which escapes for cmd.exe correctly \
             and can run the shim."
        ));
    }

    let exe = if deps.platform == Platform::Windows {
        "claude.exe"
    } else {
        "claude"
    };
    Err(format!(
        "Claude Code was not found on PATH (looked for {exe}). Install Claude Code \
         (https://docs.claude.com/en/docs/claude-code/setup), or set {CLAUDE_PATH_ENV} to the full \
         path of the executable."
    ))
}

/// The override is held to the same two rules the search enforces, because it ends up in the same
/// spawn: **absolute** (it is resolved against a session's `cwd`, not ours) and **not something
/// this spawn method refuses**.
fn check_override(
    override_path: &str,
    source: OverrideSource,
    deps: &PathSearchDeps,
    via: SpawnVia,
) -> Result<String, String> {
    let subject = source.subject(CLAUDE_PATH_ENV);
    if !is_absolute(override_path, deps.platform) {
        return Err(format!(
            "{subject} must be an absolute path to the Claude Code executable (got \
             {override_path})."
        ));
    }
    if via.refuses_path(override_path, deps.platform) {
        return Err(format!(
            "{subject} points at {override_path}; a batch shim cannot be spawned into a \
             terminal safely — Windows runs it through cmd.exe, which re-parses the arguments \
             (CVE-2024-24576). Point it at the executable the shim invokes, or use sdk mode."
        ));
    }
    if !(deps.is_executable)(override_path) {
        return Err(format!(
            "{subject} points at {override_path}, which is not an executable file. Correct \
             it, or {}.",
            source.undo(CLAUDE_PATH_ENV)
        ));
    }
    Ok(override_path.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_search::testing::fake;
    use crate::path_search::ConfiguredExecutable;

    fn with_override(mut deps: PathSearchDeps, value: &str) -> PathSearchDeps {
        deps.env
            .insert(CLAUDE_PATH_ENV.to_string(), value.to_string());
        deps
    }

    #[test]
    fn a_native_install_is_detected_with_a_desktop_path() {
        for (platform, home, installed) in [
            (
                Platform::Posix,
                "/home/alice",
                "/home/alice/.local/bin/claude",
            ),
            (
                Platform::Windows,
                r"C:\Users\Alice Smith",
                r"C:\Users\Alice Smith\.local\bin\claude.exe",
            ),
        ] {
            let mut deps = fake(platform, "/usr/bin", &[installed]);
            deps.env.insert(
                if platform == Platform::Windows {
                    "USERPROFILE"
                } else {
                    "HOME"
                }
                .into(),
                home.into(),
            );
            assert_eq!(
                resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
                installed
            );
        }
    }

    #[test]
    fn path_and_explicit_choices_outrank_the_native_install() {
        let mut deps = fake(
            Platform::Posix,
            "/opt/bin",
            &["/opt/bin/claude", "/home/alice/.local/bin/claude"],
        );
        deps.env.insert("HOME".into(), "/home/alice".into());
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            "/opt/bin/claude"
        );
        let deps = with_override(deps, "/missing/claude");
        assert!(resolve_claude_executable(&deps, SpawnVia::StdProcess)
            .unwrap_err()
            .contains("not an executable"));
    }

    #[test]
    fn a_missing_native_install_or_relative_home_is_not_a_match() {
        let mut deps = fake(Platform::Posix, "/usr/bin", &[]);
        deps.env.insert("HOME".into(), "/home/alice".into());
        assert!(resolve_claude_executable(&deps, SpawnVia::StdProcess).is_err());
        let mut deps = fake(Platform::Posix, "/usr/bin", &["alice/.local/bin/claude"]);
        deps.env.insert("HOME".into(), "alice".into());
        assert!(resolve_claude_executable(&deps, SpawnVia::StdProcess).is_err());
    }

    #[test]
    fn the_override_outranks_a_perfectly_good_path_entry() {
        let deps = with_override(
            fake(
                Platform::Windows,
                r"C:\a",
                &[r"C:\a\claude.exe", r"C:\custom\claude.exe"],
            ),
            r"C:\custom\claude.exe",
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            r"C:\custom\claude.exe"
        );
    }

    fn configured(mut deps: PathSearchDeps, choice: ConfiguredExecutable) -> PathSearchDeps {
        deps.configured.insert(CLAUDE_PATH_ENV.to_string(), choice);
        deps
    }

    /// Auto-detect means `PATH` even when the variable is set: the person chose to search.
    #[test]
    fn auto_detect_ignores_the_variable() {
        let deps = configured(
            with_override(
                fake(Platform::Posix, "/a", &["/a/claude", "/custom/claude"]),
                "/custom/claude",
            ),
            ConfiguredExecutable::Search,
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            "/a/claude"
        );
    }

    /// A chosen path outranks both the variable and `PATH`, and a wrong one names the setting —
    /// not a variable the person never set — as the thing to fix.
    #[test]
    fn a_chosen_path_wins_and_a_wrong_one_names_the_setting() {
        let files = ["/a/claude", "/custom/claude", "/picked/claude"];
        let deps = configured(
            with_override(fake(Platform::Posix, "/a", &files), "/custom/claude"),
            ConfiguredExecutable::Path("/picked/claude".into()),
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            "/picked/claude"
        );
        let deps = configured(
            fake(Platform::Posix, "/a", &files),
            ConfiguredExecutable::Path("/nope/claude".into()),
        );
        let err = resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap_err();
        assert!(err.contains("Executable / CLI"), "{err}");
        assert!(err.contains("auto-detect"), "{err}");
        assert!(!err.contains(CLAUDE_PATH_ENV), "{err}");
    }

    /// The variable method with the variable unset finds nothing and says so — it does not fall
    /// back to a `PATH` search the person did not ask for.
    #[test]
    fn the_variable_method_does_not_fall_back_to_path() {
        let deps = configured(
            fake(Platform::Posix, "/a", &["/a/claude"]),
            ConfiguredExecutable::Env,
        );
        let err = resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap_err();
        assert!(err.contains(CLAUDE_PATH_ENV), "{err}");
        assert!(err.contains("not set"), "{err}");
        let deps = configured(
            with_override(
                fake(Platform::Posix, "/a", &["/a/claude", "/v/claude"]),
                "/v/claude",
            ),
            ConfiguredExecutable::Env,
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            "/v/claude"
        );
    }

    /// Claude Code is installable from npm too (`npm i -g @anthropic-ai/claude-code`), which on
    /// Windows leaves a `.cmd` and no executable image. `sdk` mode spawns through
    /// `tokio::process::Command`, whose batch escaper is the CVE-2024-24576 fix, so that install is
    /// launchable and must resolve.
    #[test]
    fn an_npm_installed_claude_resolves_for_sdk_mode() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\claude.cmd"]);
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            r"C:\npm\claude.cmd"
        );
    }

    /// …and the same install is refused for a terminal binding, because `portable_pty` quotes by
    /// the ordinary `argv` rules and `cmd.exe` re-parses what it is handed. Measured, not reasoned:
    /// see [`crate::path_search::SpawnVia`].
    #[test]
    fn the_same_install_is_refused_for_a_terminal_binding_and_says_why() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\claude.cmd"]);
        let err = resolve_claude_executable(&deps, SpawnVia::PortablePty).unwrap_err();
        assert!(err.contains(r"C:\npm\claude.cmd"), "{err}");
        assert!(err.contains("cmd.exe"), "{err}");
        assert!(err.contains("CVE-2024-24576"), "{err}");
        assert!(err.contains(CLAUDE_PATH_ENV), "{err}");
        assert!(!err.contains("was not found on PATH"), "{err}");
    }

    /// A native install is unaffected by any of this — the no-regression fence for the two vendors
    /// that ship an executable image today.
    #[test]
    fn a_native_install_resolves_the_same_for_both_spawns() {
        let windows = fake(Platform::Windows, r"C:\p", &[r"C:\p\claude.exe"]);
        let posix = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]);
        for via in [SpawnVia::StdProcess, SpawnVia::PortablePty] {
            assert_eq!(
                resolve_claude_executable(&windows, via).unwrap(),
                r"C:\p\claude.exe",
                "{via:?}"
            );
            let found = resolve_claude_executable(&posix, via).unwrap();
            assert_eq!(found, "/usr/bin/claude", "{via:?}");
        }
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
        let err = resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap_err();
        assert!(err.contains("is not an executable file"), "{err}");
        assert!(
            !err.contains(r"C:\a\claude.exe"),
            "the search must not have run: {err}"
        );
    }

    #[test]
    fn a_relative_override_is_refused_by_the_target_platforms_rules() {
        let deps = with_override(fake(Platform::Windows, r"C:\a", &[]), r"bin\claude.exe");
        assert!(resolve_claude_executable(&deps, SpawnVia::StdProcess)
            .unwrap_err()
            .contains("must be an absolute path"));
    }

    /// An override at a shim follows the spawn method in both directions: a `pty` binding refuses
    /// it with the reason, and `sdk` mode honours it — pointing `CADRE_CLAUDE_PATH` at the shim npm
    /// installed is a reasonable thing to do, and it works.
    #[test]
    fn an_override_pointing_at_a_shim_follows_the_spawn_method() {
        let deps = with_override(
            fake(Platform::Windows, r"C:\a", &[r"C:\npm\claude.cmd"]),
            r"C:\npm\claude.cmd",
        );
        let err = resolve_claude_executable(&deps, SpawnVia::PortablePty).unwrap_err();
        assert!(err.contains("batch shim"), "{err}");
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            r"C:\npm\claude.cmd"
        );
    }

    #[test]
    fn nothing_anywhere_names_the_platforms_executable_and_the_fix() {
        let deps = fake(Platform::Posix, "/usr/bin", &[]);
        let err = resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap_err();
        assert!(err.contains("looked for claude)"), "{err}");
        assert!(err.contains(CLAUDE_PATH_ENV), "{err}");
    }

    #[test]
    fn an_empty_override_falls_through_to_the_search() {
        // `?.trim()` plus a length check on the TypeScript side. An exported-but-empty variable is
        // how a shell unsets one by accident, and treating it as "an explicit instruction to use
        // the empty path" would refuse every spawn on that machine.
        let deps = with_override(
            fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]),
            "   ",
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            "/usr/bin/claude"
        );
    }
}
