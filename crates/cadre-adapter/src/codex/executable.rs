//! Resolving the `codex` binary that `codex app-server` runs.

use std::collections::BTreeMap;

use crate::availability::AvailabilityProbe;
use crate::path_search::{
    basename, dirname, find_executable_on_path, is_absolute, PathSearchDeps, Platform,
    BATCH_SHIM_EXTENSIONS,
};

/// The override. Same variable the `codex-sdk` driver honoured, so an override set because `codex`
/// is *not* on `PATH` works for the default driver too.
pub const CODEX_PATH_ENV: &str = "CADRE_CODEX_PATH";
/// The command this driver has always spawned, and still spawns when nothing else resolves.
pub const CODEX_COMMAND: &str = "codex";

/// The triple directory names the vendored layout uses, and the only thing that distinguishes it
/// from an ordinary `…/bin/codex` install — see [`sidecar_path_dirs`].
const TARGET_TRIPLES: &[&str] = &[
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc",
    "aarch64-pc-windows-msvc",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexAppServerCommand {
    /// `argv[0]` for the spawn: an absolute path when one was found, otherwise the bare
    /// [`CODEX_COMMAND`] — see [`resolve_codex_app_server_command`] for why the bare name is a
    /// legitimate answer rather than a failure.
    pub command: String,
    /// Sidecar directories to prepend to the child's `PATH`; empty for a system install.
    pub path_dirs: Vec<String>,
    /// The message to raise if the spawn cannot start [`CodexAppServerCommand::command`], or `None`
    /// when a real executable was resolved and a failure therefore is not a lookup problem.
    ///
    /// It exists because the last resort is a *bare* spawn: resolution itself cannot fail there, so
    /// the "nothing was found" diagnosis has to be prepared now and delivered when the OS agrees.
    pub lookup_failure: Option<String>,
}

/// Resolution order, most explicit first:
///
/// 1. `CADRE_CODEX_PATH` — checked by the same rules the search enforces, so a bad value is fatal
///    rather than skipped.
/// 2. `codex` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), **excluding
///    `.cmd`/`.bat` shims**: this path is spawned without a shell, and a batch file is not
///    launchable that way.
/// 3. A bare `codex`, letting the OS resolve it — **today's behaviour, kept as the last resort.**
///
/// Step 3 is where this chain deliberately differs from the SDK driver's. `codex-app-server` spawns
/// a binary rather than resolving one from a package, so there is no vendored copy to defer to and
/// nothing an override could switch off. What is left is the OS's own lookup, which sees things this
/// walk deliberately does not (relative `PATH` entries, Windows app-execution aliases) — and, being
/// exactly what ships today, cannot regress a working install. So it stays, and the diagnosis is
/// deferred to the spawn.
///
/// # Errors
///
/// Only from the override branch, which is the only one that can be *wrong* rather than empty.
pub fn resolve_codex_app_server_command(
    deps: &PathSearchDeps,
) -> Result<CodexAppServerCommand, String> {
    if let Some(override_path) = deps.env.get(CODEX_PATH_ENV).map(|v| v.trim()) {
        if !override_path.is_empty() {
            let command = check_codex_override(override_path, deps)?;
            let path_dirs = sidecar_path_dirs(&command, deps);
            return Ok(CodexAppServerCommand { command, path_dirs, lookup_failure: None });
        }
    }

    if let Some(on_path) = find_executable_on_path(CODEX_COMMAND, deps, &BATCH_SHIM_EXTENSIONS) {
        let path_dirs = sidecar_path_dirs(&on_path, deps);
        return Ok(CodexAppServerCommand {
            command: on_path,
            path_dirs,
            lookup_failure: None,
        });
    }

    Ok(CodexAppServerCommand {
        command: CODEX_COMMAND.to_string(),
        path_dirs: Vec::new(),
        lookup_failure: Some(not_found_message(deps)),
    })
}

/// The diagnosis for a bare spawn that the OS could not satisfy either — the counterpart of the
/// error the Claude resolver returns, naming the problem and both fixes.
///
/// A shim-only `PATH` gets its own wording: "not found" would send someone to reinstall the thing
/// they have already installed, and a bare spawn fails on a `.cmd` just as directly as on nothing at
/// all.
fn not_found_message(deps: &PathSearchDeps) -> String {
    if let Some(shim) = find_executable_on_path(CODEX_COMMAND, deps, &[]) {
        let ext = shim.rfind('.').map_or_else(String::new, |i| shim[i..].to_string());
        return format!(
            "The only Codex CLI on PATH is {shim}, a shim CADRE cannot launch directly (a {ext} is \
             not an executable image, so it cannot be spawned without a shell). Install the native \
             build (https://developers.openai.com/codex/cli/), or set {CODEX_PATH_ENV} to the \
             executable the shim invokes."
        );
    }
    let exe = if deps.platform == Platform::Windows { "codex.exe" } else { "codex" };
    format!(
        "Codex CLI was not found on PATH (looked for {exe}). Install Codex \
         (https://developers.openai.com/codex/cli/), or set {CODEX_PATH_ENV} to the full path of \
         the executable."
    )
}

/// Same two rules the search enforces, because the result reaches the same spawn.
fn check_codex_override(override_path: &str, deps: &PathSearchDeps) -> Result<String, String> {
    if !is_absolute(override_path, deps.platform) {
        return Err(format!(
            "{CODEX_PATH_ENV} must be an absolute path to the Codex CLI executable (got \
             {override_path})."
        ));
    }
    let lower = override_path.to_lowercase();
    if BATCH_SHIM_EXTENSIONS.iter().any(|ext| lower.ends_with(ext)) {
        return Err(format!(
            "{CODEX_PATH_ENV} points at {override_path}; a batch shim cannot be spawned without a \
             shell. Set it to the executable the shim invokes."
        ));
    }
    if !(deps.is_executable)(override_path) {
        return Err(format!(
            "{CODEX_PATH_ENV} points at {override_path}, which is not an executable file. Correct \
             it, or unset {CODEX_PATH_ENV} to search PATH instead."
        ));
    }
    Ok(override_path.to_string())
}

/// The sidecar directory belonging to a binary we picked ourselves, in the two vendored layouts:
/// `<triple>/bin/codex` pairs with `<triple>/codex-path`, and the legacy `<triple>/codex/codex`
/// pairs with `<triple>/path`. Both sit one level above the binary's own directory, under a
/// directory named after the target triple.
#[must_use]
pub fn sidecar_path_dirs(executable_path: &str, deps: &PathSearchDeps) -> Vec<String> {
    let bin_dir = dirname(executable_path, deps.platform);
    let root = dirname(&bin_dir, deps.platform);
    // Lower-cased: Windows paths are case-insensitive, so `…\X86_64-PC-WINDOWS-MSVC\bin\codex.exe`
    // is the same vendored install and must not fall through to "no sidecars".
    if !TARGET_TRIPLES.contains(&basename(&root, deps.platform).to_lowercase().as_str()) {
        return Vec::new();
    }
    let candidate = match basename(&bin_dir, deps.platform).to_lowercase().as_str() {
        "bin" => "codex-path",
        "codex" => "path",
        _ => return Vec::new(),
    };
    let sep = if deps.platform == Platform::Windows { '\\' } else { '/' };
    let dir = format!("{root}{sep}{candidate}");
    if crate::path_search::is_directory(&dir) {
        vec![dir]
    } else {
        Vec::new()
    }
}

/// The `env` for the child, or **`None` meaning "pass none"** — which is what lets the child inherit
/// this process's environment untouched.
///
/// An environment is built only when there is something to carry: sidecars, or the binding's own
/// overrides. Per-session overrides are applied **last**, so a conversation's endpoint beats the
/// daemon's own, and they force an environment to be built even with no sidecars — that is the whole
/// point of per-conversation endpoint switching (§11).
#[must_use]
pub fn codex_app_server_env(
    path_dirs: &[String],
    env: &BTreeMap<String, String>,
    platform: Platform,
    overrides: &BTreeMap<String, String>,
) -> Option<BTreeMap<String, String>> {
    if path_dirs.is_empty() && overrides.is_empty() {
        return None;
    }
    let mut out = env_with_path_dirs(env, path_dirs, platform);
    out.extend(overrides.iter().map(|(k, v)| (k.clone(), v.clone())));
    Some(out)
}

/// `env` with `path_dirs` prepended to its `PATH`.
///
/// Mirrors the SDK's own `prependPathDirs`, including the Windows quirk it handles: an environment
/// block can carry several case-variant `PATH` keys, process creation uses only one, and the losing
/// ones would shadow the edit — so they are dropped. `Path` is preferred when present because that
/// is the spelling Windows itself uses.
fn env_with_path_dirs(
    env: &BTreeMap<String, String>,
    path_dirs: &[String],
    platform: Platform,
) -> BTreeMap<String, String> {
    let mut out = env.clone();
    if path_dirs.is_empty() {
        return out;
    }
    let separator = if platform == Platform::Windows { ';' } else { ':' };
    let keys: Vec<String> =
        out.keys().filter(|k| k.eq_ignore_ascii_case("path")).cloned().collect();
    let path_key = if platform != Platform::Windows {
        "PATH".to_string()
    } else if keys.iter().any(|k| k == "Path") {
        "Path".to_string()
    } else {
        keys.last().cloned().unwrap_or_else(|| "PATH".to_string())
    };
    if platform == Platform::Windows {
        for key in &keys {
            if key != &path_key {
                out.remove(key);
            }
        }
    }
    let existing = out.get(&path_key).cloned().unwrap_or_default();
    let kept: Vec<&str> = existing
        .split(separator)
        .filter(|entry| !entry.is_empty() && !path_dirs.iter().any(|d| d == entry))
        .collect();
    let mut joined: Vec<String> = path_dirs.to_vec();
    joined.extend(kept.into_iter().map(str::to_string));
    out.insert(path_key, joined.join(&separator.to_string()));
    out
}

/// The process-wide `codex` probe, shared by every adapter that spawns it.
///
/// **This is `codex-app-server`'s resolution, and that choice is deliberate.** `codex-app-server` is
/// the adapter an unpinned `session.spawn --vendor codex` uses, so it is what "can this machine run
/// codex?" has to mean. Its own last resort — a bare `codex` spawn — is reported as **unavailable**
/// with the prepared reason, because a bare spawn on a machine where the walk found nothing is
/// overwhelmingly a "no such program" and the alternative is to claim an install that is not there.
#[must_use]
pub fn codex_availability() -> &'static AvailabilityProbe {
    static PROBE: std::sync::OnceLock<AvailabilityProbe> = std::sync::OnceLock::new();
    PROBE.get_or_init(|| {
        AvailabilityProbe::new(|| {
            let resolved = resolve_codex_app_server_command(&PathSearchDeps::host())?;
            // `lookup_failure` is exactly this message, prepared at resolution time precisely
            // because the bare-spawn last resort cannot fail at resolution.
            match resolved.lookup_failure {
                Some(reason) => Err(reason),
                None => Ok(resolved.command),
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_search::testing::fake;

    #[test]
    fn a_missing_codex_still_resolves_to_a_bare_spawn_with_a_prepared_diagnosis() {
        // The last resort is a legitimate answer, not a failure: the OS sees things this walk
        // deliberately does not, and refusing here would regress a working install.
        let deps = fake(Platform::Posix, "/usr/bin", &[]);
        let resolved = resolve_codex_app_server_command(&deps).unwrap();
        assert_eq!(resolved.command, "codex");
        assert!(resolved.lookup_failure.unwrap().contains("was not found on PATH"));
    }

    #[test]
    fn a_shim_only_path_prepares_the_shim_wording_rather_than_not_found() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\codex.cmd"]);
        let resolved = resolve_codex_app_server_command(&deps).unwrap();
        assert_eq!(resolved.command, "codex");
        let reason = resolved.lookup_failure.unwrap();
        assert!(reason.contains(r"C:\npm\codex.cmd"), "{reason}");
        assert!(reason.contains(".cmd"), "{reason}");
    }

    #[test]
    fn a_bad_override_is_fatal_rather_than_falling_through_to_the_bare_spawn() {
        let mut deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/codex"]);
        deps.env.insert(CODEX_PATH_ENV.to_string(), "/nope/codex".to_string());
        assert!(resolve_codex_app_server_command(&deps)
            .unwrap_err()
            .contains("is not an executable file"));
    }

    #[test]
    fn sidecars_are_found_only_under_a_target_triple_directory() {
        // Without the triple check, any stray `/usr/local/codex-path` would be prepended to a
        // system install's PATH.
        let deps = fake(Platform::Posix, "", &[]);
        assert!(sidecar_path_dirs("/usr/local/bin/codex", &deps).is_empty());
        // A vendored layout whose sidecar directory does not exist on disk also yields nothing —
        // this is asserted through the real filesystem check, so the negative is the honest one.
        assert!(sidecar_path_dirs(
            "/pkg/vendor/x86_64-apple-darwin/bin/codex",
            &deps
        )
        .is_empty());
    }

    #[test]
    fn a_vendored_layout_is_recognised_and_its_sidecar_directory_returned() {
        // Driven against the real filesystem, because the existence check is the half a fake
        // cannot exercise — and `Platform::host()` so the path separators the `dirname`/`basename`
        // pair splits on are the ones the temp directory actually uses.
        let dir = tempfile::tempdir().unwrap();
        // Upper-cased on purpose: Windows paths are case-insensitive, and
        // `…\X86_64-PC-WINDOWS-MSVC\bin\codex.exe` is the same vendored install.
        let root = dir.path().join("X86_64-PC-WINDOWS-MSVC");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join("codex-path")).unwrap();
        let deps = fake(Platform::host(), "", &[]);
        let exe = root.join("bin").join("codex").to_string_lossy().into_owned();
        let found = sidecar_path_dirs(&exe, &deps);
        assert_eq!(found, vec![root.join("codex-path").to_string_lossy().into_owned()]);
    }

    #[test]
    fn no_sidecars_and_no_overrides_means_the_child_inherits_the_environment_untouched() {
        // `None` is not an empty map: an empty environment on Windows is a guaranteed spawn failure.
        let env: BTreeMap<String, String> = BTreeMap::new();
        assert!(codex_app_server_env(&[], &env, Platform::Posix, &BTreeMap::new()).is_none());
    }

    #[test]
    fn a_binding_override_forces_an_environment_and_beats_the_daemons_own() {
        // §11's per-conversation endpoint switching, which had no channel here before.
        let env: BTreeMap<String, String> =
            [("OPENAI_BASE_URL".to_string(), "http://daemon".to_string())].into_iter().collect();
        let overrides: BTreeMap<String, String> =
            [("OPENAI_BASE_URL".to_string(), "http://binding".to_string())].into_iter().collect();
        let built = codex_app_server_env(&[], &env, Platform::Posix, &overrides).unwrap();
        assert_eq!(built.get("OPENAI_BASE_URL").map(String::as_str), Some("http://binding"));
    }

    #[test]
    fn sidecars_are_prepended_and_windows_case_variant_path_keys_are_collapsed() {
        // An environment block can carry several case-variant PATH keys; process creation uses one,
        // and the losing ones would shadow the edit.
        let env: BTreeMap<String, String> = [
            ("Path".to_string(), r"C:\Windows".to_string()),
            ("PATH".to_string(), r"C:\Other".to_string()),
        ]
        .into_iter()
        .collect();
        let built = codex_app_server_env(
            &[r"C:\pkg\codex-path".to_string()],
            &env,
            Platform::Windows,
            &BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(built.keys().filter(|k| k.eq_ignore_ascii_case("path")).count(), 1);
        assert_eq!(built.get("Path").map(String::as_str), Some(r"C:\pkg\codex-path;C:\Windows"));
    }
}
