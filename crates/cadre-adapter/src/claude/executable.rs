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
    basename, configured_override, dirname, find_first_on_path, is_absolute, OverrideSource,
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
///    `via` cannot start. Claude Code is installable from npm too, so on Windows the only `claude`
///    may well be a `.cmd` shim — which neither the Claude host ([`SpawnVia::NodeChildProcess`])
///    nor a terminal binding ([`SpawnVia::PortablePty`]) can start.
/// 3. When that is the case, **the executable the npm shim runs**: `npm i -g
///    @anthropic-ai/claude-code` puts a native `claude.exe` at [`NPM_SHIM_TARGET`] beside the shim,
///    and that image starts by either route. This is the zero-configuration answer for an npm-only
///    machine (#1367); before it, the shim was handed to the SDK and every session died with
///    `spawn EINVAL`.
/// 4. The native install in `~/.local/bin`, which desktop launches may not have on `PATH`.
/// 5. A failure that names the problem and the fix — for a refused shim, the shim, the reason,
///    and the path where its executable was expected.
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

    // `PATH` in order, each hit taken if this spawn can start it — and npm's shim, which it cannot
    // on Windows, taken as the executable it runs, *at the shim's position*: an earlier npm
    // install keeps outranking a later native one, exactly as when the shim itself was launched.
    let mut refused = None;
    let usable = find_first_on_path("claude", deps, |hit| {
        if !via.refuses_path(&hit, deps.platform) {
            return Some(hit);
        }
        let target = npm_shim_target(&hit, deps);
        refused.get_or_insert(hit);
        target
    });
    if let Some(usable) = usable {
        return Ok(usable);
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
    if let Some(shim) = refused {
        return Err(format!(
            "The only Claude Code on PATH is {shim}. {} The executable an npm install of Claude \
             Code runs was not at {}. Choose claude.exe in Providers › Executable / CLI, set \
             {CLAUDE_PATH_ENV} to it, or install the native build \
             (https://docs.claude.com/en/docs/claude-code/setup).",
            shim_refusal(via, &shim),
            npm_shim_target_path(&shim),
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
    // A shim that is not there falls through to "not an executable file" below: a bad override
    // stays fatal, even when a Claude Code happens to sit where that shim's target would be.
    if via.refuses_path(override_path, deps.platform) && (deps.is_executable)(override_path) {
        // Choosing npm's `claude.cmd` is a reasonable thing to do — it is what `where claude`
        // prints — so the choice is honoured by starting the program that shim would start.
        if let Some(target) = npm_shim_target(override_path, deps) {
            return Ok(target);
        }
        return Err(format!(
            "{subject} points at {override_path}. {} Point it at the executable the shim runs \
             instead (for an npm install of Claude Code, {}).",
            shim_refusal(via, override_path),
            npm_shim_target_path(override_path),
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

/// Where `npm i -g @anthropic-ai/claude-code` puts the native executable its `claude.cmd` runs,
/// relative to the directory holding that shim. The shim is one line that execs this file, so
/// starting it directly is starting the same program without the `cmd.exe` hop.
pub const NPM_SHIM_TARGET: &str = r"node_modules\@anthropic-ai\claude-code\bin\claude.exe";

/// [`NPM_SHIM_TARGET`] beside `shim`, whether or not it exists — for an error message.
fn npm_shim_target_path(shim: &str) -> String {
    let dir = dirname(shim, Platform::Windows);
    format!("{}\\{NPM_SHIM_TARGET}", dir.trim_end_matches(['\\', '/']))
}

/// The executable npm's Claude Code shim runs, **if `shim` is that shim and the file is there**.
///
/// Windows only: a `.cmd` is an ordinary file name elsewhere and is never refused there. The name
/// is checked as well as the layout so an override at some unrelated `foo.cmd` is not quietly
/// swapped for a Claude Code that happens to sit beside it.
fn npm_shim_target(shim: &str, deps: &PathSearchDeps) -> Option<String> {
    if deps.platform != Platform::Windows {
        return None;
    }
    let name = basename(shim, Platform::Windows)
        .trim_end_matches([' ', '.'])
        .to_lowercase();
    if name != "claude.cmd" && name != "claude.bat" {
        return None;
    }
    let target = npm_shim_target_path(shim);
    (deps.is_executable)(&target).then_some(target)
}

/// Why `via` will not start the batch shim at `shim` — one sentence, for both error messages.
fn shim_refusal(via: SpawnVia, shim: &str) -> String {
    let lower = shim.trim_end_matches([' ', '.']).to_lowercase();
    let ext = lower.rfind('.').map_or("", |i| &lower[i..]);
    match via {
        SpawnVia::NodeChildProcess => format!(
            "The Claude engine starts Claude Code from Node, and Node refuses to start a {ext} \
             file without a shell (spawn EINVAL, its CVE-2024-27980 fix)."
        ),
        // `StdProcess` refuses nothing, so this arm is reached only by a terminal binding.
        SpawnVia::PortablePty | SpawnVia::StdProcess => format!(
            "A terminal binding cannot start a {ext} safely: Windows hands it to cmd.exe, which \
             re-parses the quoting, so an argument could be read as a second command \
             (CVE-2024-24576)."
        ),
    }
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
            (Platform::Posix, "/home/ada", "/home/ada/.local/bin/claude"),
            (
                Platform::Windows,
                r"C:\Users\ada smith",
                r"C:\Users\ada smith\.local\bin\claude.exe",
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
            &["/opt/bin/claude", "/home/ada/.local/bin/claude"],
        );
        deps.env.insert("HOME".into(), "/home/ada".into());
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
        deps.env.insert("HOME".into(), "/home/ada".into());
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

    const NPM_SHIM: &str = r"C:\Users\ada\AppData\Roaming\npm\claude.cmd";
    const NPM_EXE: &str =
        r"C:\Users\ada\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe";
    const NPM_DIR: &str = r"C:\Users\ada\AppData\Roaming\npm";

    /// **#1367.** `npm i -g @anthropic-ai/claude-code` leaves `claude.cmd` on `PATH` and the
    /// native image under `node_modules`. The Claude host hands the resolved path to the Agent SDK,
    /// which starts it with Node's `child_process.spawn` and no shell — and Node answers a `.cmd`
    /// with `spawn EINVAL`. So the host must be given the `claude.exe` the shim runs, never the shim.
    #[test]
    fn an_npm_installed_claude_resolves_to_the_executable_the_shim_runs() {
        let deps = fake(Platform::Windows, NPM_DIR, &[NPM_SHIM, NPM_EXE]);
        for via in [SpawnVia::NodeChildProcess, SpawnVia::PortablePty] {
            assert_eq!(
                resolve_claude_executable(&deps, via).unwrap(),
                NPM_EXE,
                "{via:?}"
            );
        }
    }

    /// The host's spawn method refuses a shim on Windows, by spelling as well as by extension —
    /// and refuses nothing on POSIX, where `.cmd` is just part of a name.
    #[test]
    fn the_host_spawn_never_receives_a_batch_shim() {
        for shim in [
            NPM_SHIM,
            r"C:\npm\CLAUDE.CMD",
            r"C:\npm\claude.bat",
            r"C:\npm\claude.cmd. ",
        ] {
            assert!(
                SpawnVia::NodeChildProcess.refuses_path(shim, Platform::Windows),
                "{shim}"
            );
        }
        assert!(!SpawnVia::NodeChildProcess.refuses_path(NPM_EXE, Platform::Windows));
        assert!(!SpawnVia::NodeChildProcess.refuses_path("/opt/claude.cmd", Platform::Posix));
    }

    /// A shim whose executable is missing — an older npm layout, or a broken install — fails with
    /// the reason and the way out, not a bare `spawn EINVAL` and not "not found".
    #[test]
    fn an_npm_shim_without_its_executable_explains_itself() {
        let deps = fake(Platform::Windows, NPM_DIR, &[NPM_SHIM]);
        let err = resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap_err();
        for needle in [
            NPM_SHIM,
            NPM_EXE,
            "spawn EINVAL",
            "CVE-2024-27980",
            "Providers › Executable / CLI",
            CLAUDE_PATH_ENV,
        ] {
            assert!(err.contains(needle), "missing {needle:?} in {err}");
        }
        assert!(!err.contains("was not found on PATH"), "{err}");
    }

    /// `PATH` order is kept: npm's shim is expanded *where it sits*, so an earlier npm install still
    /// outranks a later native one (what launching the shim itself did), and a later npm install
    /// does not outrank an earlier native one. A native install in `~/.local/bin` is still found
    /// when there is no npm executable to reach.
    #[test]
    fn the_npm_executable_keeps_its_shims_place_on_path() {
        let files = [NPM_SHIM, NPM_EXE, r"C:\tools\claude.exe"];
        let deps = fake(Platform::Windows, &format!(r"{NPM_DIR};C:\tools"), &files);
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            NPM_EXE
        );
        let deps = fake(Platform::Windows, &format!(r"C:\tools;{NPM_DIR}"), &files);
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            r"C:\tools\claude.exe"
        );
        let mut deps = fake(
            Platform::Windows,
            NPM_DIR,
            &[NPM_SHIM, r"C:\Users\ada\.local\bin\claude.exe"],
        );
        deps.env
            .insert("USERPROFILE".into(), r"C:\Users\ada".into());
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            r"C:\Users\ada\.local\bin\claude.exe"
        );
    }

    /// Two npm prefixes on `PATH`, the first one broken (shim left behind, package gone): the
    /// second one's executable is found rather than the search stopping at the first shim.
    #[test]
    fn a_broken_npm_prefix_does_not_hide_a_working_one() {
        let deps = fake(
            Platform::Windows,
            r"C:\old-npm;C:\nvm\node",
            &[
                r"C:\old-npm\claude.cmd",
                r"C:\nvm\node\claude.cmd",
                r"C:\nvm\node\node_modules\@anthropic-ai\claude-code\bin\claude.exe",
            ],
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            r"C:\nvm\node\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
        );
        // And with neither working, the message names the first shim — the one `where` prints.
        let deps = fake(
            Platform::Windows,
            r"C:\old-npm;C:\nvm\node",
            &[r"C:\old-npm\claude.cmd", r"C:\nvm\node\claude.cmd"],
        );
        let err = resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap_err();
        assert!(
            err.contains(r"The only Claude Code on PATH is C:\old-npm\claude.cmd"),
            "{err}"
        );
    }

    /// The target is built beside the shim however the shim's directory is spelled: a UNC share,
    /// forward slashes, a drive root, a trailing separator in `PATH`, and the trailing dot/space
    /// Win32 ignores.
    #[test]
    fn the_shims_target_is_built_beside_it_for_every_spelling() {
        const TAIL: &str = r"node_modules\@anthropic-ai\claude-code\bin\claude.exe";
        for (shim, dir) in [
            (r"\\srv\tools\npm\claude.cmd", r"\\srv\tools\npm"),
            ("C:/Users/ada/npm/claude.cmd", "C:/Users/ada/npm"),
            (r"C:\claude.cmd", "C:"),
            (r"C:\npm\claude.cmd. ", r"C:\npm"),
            (r"C:\npm\Claude.BAT", r"C:\npm"),
        ] {
            let target = format!(r"{dir}\{TAIL}");
            assert_eq!(npm_shim_target_path(shim), target, "{shim}");
            let deps = fake(Platform::Windows, r"C:\x", &[shim, &target]);
            assert_eq!(npm_shim_target(shim, &deps), Some(target), "{shim}");
        }
        let deps = fake(
            Platform::Windows,
            r"C:\npm\",
            &[r"C:\npm\claude.cmd", &format!(r"C:\npm\{TAIL}")],
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            format!(r"C:\npm\{TAIL}")
        );
        // POSIX never swaps: a `.cmd` there is an ordinary program and is not refused.
        let deps = fake(Platform::Posix, "/x", &["/x/claude.cmd"]);
        assert_eq!(npm_shim_target("/x/claude.cmd", &deps), None);
    }

    /// The walk stops at its answer: a later `PATH` entry (a disconnected share, whose `stat` can
    /// take seconds) is never probed once an earlier directory — directly or through npm's shim —
    /// has produced one.
    #[test]
    fn the_search_never_probes_past_its_answer() {
        use std::sync::{Arc, Mutex};
        for (first, files) in [
            (r"C:\tools", vec![r"C:\tools\claude.exe"]),
            (NPM_DIR, vec![NPM_SHIM, NPM_EXE]),
        ] {
            let probed = Arc::new(Mutex::new(Vec::<String>::new()));
            let mut deps = fake(Platform::Windows, &format!(r"{first};\\dead\share"), &files);
            let inner = std::mem::replace(&mut deps.is_executable, Box::new(|_| false));
            let log = Arc::clone(&probed);
            deps.is_executable = Box::new(move |p| {
                log.lock().unwrap().push(p.to_string());
                inner(p)
            });
            assert!(resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).is_ok());
            let probed = probed.lock().unwrap();
            assert!(
                !probed.iter().any(|p| p.starts_with(r"\\dead")),
                "{first}: {probed:?}"
            );
        }
    }

    /// `std::process::Command` itself still runs a shim (its batch escaper is the CVE-2024-24576
    /// fix), so the generic search keeps answering with one for that spawn method.
    #[test]
    fn a_std_process_spawn_still_takes_the_shim() {
        let deps = fake(Platform::Windows, NPM_DIR, &[NPM_SHIM, NPM_EXE]);
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            NPM_SHIM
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
    fn a_native_install_resolves_the_same_for_every_spawn() {
        let windows = fake(Platform::Windows, r"C:\p", &[r"C:\p\claude.exe"]);
        let posix = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]);
        for via in [
            SpawnVia::StdProcess,
            SpawnVia::PortablePty,
            SpawnVia::NodeChildProcess,
        ] {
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

    /// An override at npm's shim — what `where claude` prints, so a reasonable thing to pick — is
    /// honoured by starting the executable it runs. Without that executable it is refused with the
    /// spawn's own reason and the path to choose instead.
    #[test]
    fn an_override_pointing_at_a_shim_follows_the_spawn_method() {
        let deps = with_override(
            fake(Platform::Windows, r"C:\a", &[NPM_SHIM, NPM_EXE]),
            NPM_SHIM,
        );
        for via in [SpawnVia::NodeChildProcess, SpawnVia::PortablePty] {
            assert_eq!(
                resolve_claude_executable(&deps, via).unwrap(),
                NPM_EXE,
                "{via:?}"
            );
        }
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::StdProcess).unwrap(),
            NPM_SHIM
        );

        let deps = with_override(fake(Platform::Windows, r"C:\a", &[NPM_SHIM]), NPM_SHIM);
        let err = resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap_err();
        assert!(err.contains("spawn EINVAL"), "{err}");
        assert!(err.contains(NPM_EXE), "{err}");
        let err = resolve_claude_executable(&deps, SpawnVia::PortablePty).unwrap_err();
        assert!(err.contains("CVE-2024-24576"), "{err}");

        // An override at a shim that is not there stays fatal, even though a Claude Code sits
        // exactly where that shim's target would be.
        let deps = with_override(fake(Platform::Windows, r"C:\a", &[NPM_EXE]), NPM_SHIM);
        let err = resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap_err();
        assert!(err.contains("not an executable file"), "{err}");
    }

    /// The Providers page's chosen path gets the same treatment, and the swap is limited to a shim
    /// actually *named* `claude`: an unrelated `.cmd` is refused, not quietly replaced by whatever
    /// Claude Code happens to sit beside it.
    #[test]
    fn a_chosen_shim_is_followed_only_when_it_is_claudes() {
        let deps = configured(
            fake(Platform::Windows, r"C:\a", &[NPM_SHIM, NPM_EXE]),
            ConfiguredExecutable::Path(NPM_SHIM.into()),
        );
        assert_eq!(
            resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap(),
            NPM_EXE
        );
        let other = format!(r"{NPM_DIR}\wrapper.cmd");
        let deps = configured(
            fake(Platform::Windows, r"C:\a", &[&other, NPM_EXE]),
            ConfiguredExecutable::Path(other.clone()),
        );
        let err = resolve_claude_executable(&deps, SpawnVia::NodeChildProcess).unwrap_err();
        assert!(err.contains("Providers › Executable / CLI"), "{err}");
        assert!(err.contains("spawn EINVAL"), "{err}");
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
