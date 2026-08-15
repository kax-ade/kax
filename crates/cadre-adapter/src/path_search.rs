//! `internal/executable.ts` — finding a program on `PATH` the way the OS would, without shelling
//! out to `where`/`which`.
//!
//! Every input the search depends on is injected ([`PathSearchDeps`]), so a Windows `PATHEXT` walk
//! can be asserted from a Linux CI box and vice versa, with no filesystem and no subprocess
//! involved. That is not test convenience: the two platform behaviours below (batch shims,
//! `PATHEXT` ordering) are the ones the resolvers' error messages are written against, and a
//! platform-conditional test is a test that runs on one platform.
//!
//! # Why not the `which` crate
//!
//! It searches the current directory on Windows, offers no way to *exclude* an extension, and
//! resolves `PATHEXT` with its own ordering. All three are the things this module exists to get
//! right — see [`find_executable_on_path`] — so adopting it would mean re-implementing the
//! interesting half anyway and taking a dependency for the rest.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Which platform's rules to apply. Named rather than `cfg!`'d so a single test binary can assert
/// both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Posix,
}

impl Platform {
    /// The platform this process is actually running on.
    #[must_use]
    pub fn host() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Posix
        }
    }

    fn separator(self) -> char {
        match self {
            Self::Windows => ';',
            Self::Posix => ':',
        }
    }

    fn is_absolute(self, dir: &str) -> bool {
        match self {
            // `Path::is_absolute` follows the *host*, so a Windows path tested on Linux would be
            // called relative and skipped — which would make every cross-platform assertion below
            // vacuously pass. Spelled out instead: a drive letter, or a UNC/rooted path.
            Self::Windows => {
                let bytes = dir.as_bytes();
                (bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && (bytes[2] == b'\\' || bytes[2] == b'/'))
                    || dir.starts_with("\\\\")
                    || dir.starts_with('\\')
                    || dir.starts_with('/')
            }
            Self::Posix => dir.starts_with('/'),
        }
    }

    fn join(self, dir: &str, name: &str) -> String {
        let sep = match self {
            Self::Windows => '\\',
            Self::Posix => '/',
        };
        let trimmed = dir.trim_end_matches(['\\', '/']);
        format!("{trimmed}{sep}{name}")
    }
}

/// Everything the search reads from the world.
pub struct PathSearchDeps {
    pub platform: Platform,
    /// The environment, already lower-cased-key-indexed by the caller? **No** — kept verbatim,
    /// because `PATH` vs `Path` vs `path` is a real Windows difference the lookup handles itself.
    pub env: std::collections::BTreeMap<String, String>,
    /// True when `path` names an existing file this process could execute.
    pub is_executable: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

impl std::fmt::Debug for PathSearchDeps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PathSearchDeps")
            .field("platform", &self.platform)
            .field("env_keys", &self.env.len())
            .finish_non_exhaustive()
    }
}

impl PathSearchDeps {
    /// The deps for the process we are actually running in.
    #[must_use]
    pub fn host() -> Self {
        Self {
            platform: Platform::host(),
            env: std::env::vars().collect(),
            is_executable: Box::new(is_executable_file),
        }
    }

    /// A case-insensitive environment read. Windows environment names fold; POSIX ones do not, but
    /// every name this module looks up (`PATH`, `PATHEXT`) is conventionally upper-case there, so
    /// folding costs nothing and buys the `Path`/`PATH` case for free.
    fn env_any(&self, names: &[&str]) -> Option<&str> {
        for name in names {
            if let Some(value) = self.env.get(*name) {
                return Some(value.as_str());
            }
        }
        None
    }
}

/// `cmd.exe`'s built-in value, used when `PATHEXT` is unset.
pub const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/// The extensions `CreateProcess` cannot run.
///
/// Measured on the TypeScript side: `spawnSync("x.cmd")` fails `EINVAL` on Node >= 18.20 (the
/// CVE-2024-27980 fix). **The measurement does not transfer to Rust** — `std::process::Command`
/// on Windows goes through `CreateProcess` too and cannot run a `.cmd` either, but it fails with
/// a different error and `portable-pty` wraps it again. The exclusion is kept for the reason it
/// was introduced rather than for the error code: an npm global install puts exactly such a shim
/// on `PATH`, the caller hands the resolved path to something that spawns it *without a shell*, and
/// a shim is not that. The resolvers report it with wording that names the shim, so a user is not
/// sent to reinstall the thing they already installed.
pub const BATCH_SHIM_EXTENSIONS: [&str; 2] = [".cmd", ".bat"];

/// Normalized, de-duplicated `PATHEXT` entries — leading dot added, order preserved.
#[must_use]
pub fn path_extensions(deps: &PathSearchDeps) -> Vec<String> {
    let raw = deps.env_any(&["PATHEXT", "PathExt", "pathext"]).unwrap_or(DEFAULT_PATHEXT);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in raw.split(';') {
        let ext = entry.trim();
        if ext.is_empty() {
            continue;
        }
        let normalized = if ext.starts_with('.') { ext.to_string() } else { format!(".{ext}") };
        if seen.insert(normalized.to_lowercase()) {
            out.push(normalized);
        }
    }
    if out.is_empty() {
        // A `PATHEXT` of `;;;` leaves nothing to try; the bare name is still a candidate, and
        // returning an empty vec here would silently make every lookup fail.
        out.push(String::new());
    }
    out
}

/// The names to try in each directory: `claude` on POSIX, `claude.exe`/`claude.cmd`/… on Windows.
fn candidate_names(name: &str, deps: &PathSearchDeps, exclude: &[&str]) -> Vec<String> {
    let lower = name.to_lowercase();
    let excluded: Vec<String> = exclude.iter().map(|e| e.to_lowercase()).collect();
    if deps.platform != Platform::Windows {
        return if excluded.iter().any(|ext| lower.ends_with(ext)) {
            Vec::new()
        } else {
            vec![name.to_string()]
        };
    }
    let extensions = path_extensions(deps);
    // A name that already carries one of the extensions is used verbatim, exactly as `cmd.exe`
    // does — `claude.exe` must not become `claude.exe.com`.
    if extensions.iter().any(|ext| !ext.is_empty() && lower.ends_with(&ext.to_lowercase())) {
        return if excluded.iter().any(|ext| lower.ends_with(ext)) {
            Vec::new()
        } else {
            vec![name.to_string()]
        };
    }
    extensions
        .into_iter()
        .filter(|ext| !excluded.contains(&ext.to_lowercase()))
        // Lower-cased because `PATHEXT` is conventionally upper-case while the files on disk are
        // not, and the resolved path ends up in log lines and error messages. Windows matches
        // either way.
        .map(|ext| format!("{name}{}", ext.to_lowercase()))
        .collect()
}

/// The first executable named `name` on `PATH`, or `None`.
///
/// Directory-major, extension-minor: an earlier `PATH` entry wins outright, and within one
/// directory `PATHEXT` decides — so a real `claude.exe` beats a `claude.cmd` shim beside it.
///
/// Two deliberate departures from what a shell would do, both because this locates an *installed
/// program* rather than resolving a command someone typed:
///
/// - **the current directory is never searched**, unlike `cmd.exe` and `where`. Executing whatever
///   sits in a session's working directory is the classic path hijack, and Windows itself moved
///   away from it (`NoDefaultCurrentDirectoryInExePath`).
/// - **relative `PATH` entries are skipped.** The result is handed to a spawn with a *different*
///   `cwd`, so a relative hit would name a different file there — or no file at all.
#[must_use]
pub fn find_executable_on_path(
    name: &str,
    deps: &PathSearchDeps,
    exclude: &[&str],
) -> Option<String> {
    let raw = deps.env_any(&["PATH", "Path", "path"]).unwrap_or("").to_string();
    let names = candidate_names(name, deps, exclude);
    if names.is_empty() {
        return None;
    }
    let windows = deps.platform == Platform::Windows;
    let mut seen = HashSet::new();
    for entry in raw.split(deps.platform.separator()) {
        // Windows lets a `PATH` entry be quoted; the quotes are not part of the directory name.
        let dir = entry.trim().trim_matches('"');
        if dir.is_empty() || !deps.platform.is_absolute(dir) {
            continue;
        }
        for candidate in &names {
            let full = deps.platform.join(dir, candidate);
            let key = if windows { full.to_lowercase() } else { full.clone() };
            if !seen.insert(key) {
                continue;
            }
            if (deps.is_executable)(&full) {
                return Some(full);
            }
        }
    }
    None
}

/// The real-filesystem [`PathSearchDeps::is_executable`].
///
/// # One accepted deviation from `isExecutableFile`
///
/// The TypeScript asks `accessSync(path, X_OK)` — "could **this** process execute it", which
/// ownership decides. There is no `access(2)` in `std`, and this crate is `#![forbid(unsafe_code)]`,
/// so reaching one would mean either an `unsafe` block or a new dependency (`rustix`/`nix`) whose
/// entire justification would be this one call. Instead the mode is read: any execute bit at all.
///
/// The deviation is *permissive*, and the direction matters. A file with `0o700` owned by another
/// user is reported executable here and is not; the caller then spawns it and gets the OS's own
/// `EACCES`. That is the same sentence a stricter probe would have produced, one step later. The
/// opposite error — refusing a program that would in fact have run — is the one that would cost a
/// user their session, and this cannot make it.
#[must_use]
pub fn is_executable_file(path: &str) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        // On Windows the extension already decided: `candidate_names` only ever offers a name that
        // carries a `PATHEXT` entry, so an existing file with one of those names is launchable.
        true
    }
}

/// True when `path` names an existing directory. Only sidecar discovery needs it.
#[must_use]
pub fn is_directory(path: &str) -> bool {
    Path::new(path).is_dir()
}

/// `dirname`, on the *named* platform rather than the host's.
///
/// `std::path` follows the host: `Path::new(r"C:\a\b").parent()` on Linux is `None`, because a
/// backslash is an ordinary character there. Sidecar discovery compares three path components of a
/// Windows install, so a host-following `dirname` would make every cross-platform assertion about
/// it vacuous.
#[must_use]
pub fn dirname(path: &str, platform: Platform) -> String {
    let sep: &[char] = match platform {
        Platform::Windows => &['\\', '/'],
        Platform::Posix => &['/'],
    };
    match path.trim_end_matches(sep).rfind(sep) {
        Some(0) => path[..1].to_string(),
        Some(i) => path[..i].to_string(),
        None => String::new(),
    }
}

/// `basename`, on the *named* platform. See [`dirname`].
#[must_use]
pub fn basename(path: &str, platform: Platform) -> String {
    let sep: &[char] = match platform {
        Platform::Windows => &['\\', '/'],
        Platform::Posix => &['/'],
    };
    let trimmed = path.trim_end_matches(sep);
    match trimmed.rfind(sep) {
        Some(i) => trimmed[i + 1..].to_string(),
        None => trimmed.to_string(),
    }
}

/// Is this an absolute path on `platform`? Exposed because the two override checks refuse a
/// relative one, and they must refuse it by the *target* platform's rules.
#[must_use]
pub fn is_absolute(path: &str, platform: Platform) -> bool {
    platform.is_absolute(path)
}

/// `PathBuf` for a resolved string, for callers handing it to a spawn.
#[must_use]
pub fn to_path(path: &str) -> PathBuf {
    PathBuf::from(path)
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Deps over a fixed set of "files that exist", so a Windows walk is assertable from anywhere.
    pub fn fake(platform: Platform, path_var: &str, files: &[&str]) -> PathSearchDeps {
        let owned: HashSet<String> = files
            .iter()
            .map(|f| if platform == Platform::Windows { f.to_lowercase() } else { (*f).to_string() })
            .collect();
        let mut env = std::collections::BTreeMap::new();
        env.insert("PATH".to_string(), path_var.to_string());
        PathSearchDeps {
            platform,
            env,
            is_executable: Box::new(move |p| {
                let key =
                    if platform == Platform::Windows { p.to_lowercase() } else { p.to_string() };
                owned.contains(&key)
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::fake;
    use super::*;

    #[test]
    fn an_earlier_path_entry_wins_over_a_better_extension_later() {
        // Directory-major: `/a/claude` beats `/b/claude.exe` even though `.exe` sorts first in
        // PATHEXT, because `/a` comes first in PATH.
        let deps = fake(
            Platform::Windows,
            r"C:\a;C:\b",
            &[r"C:\a\claude.cmd", r"C:\b\claude.exe"],
        );
        assert_eq!(find_executable_on_path("claude", &deps, &[]), Some(r"C:\a\claude.cmd".into()));
    }

    #[test]
    fn within_one_directory_a_real_exe_beats_a_shim() {
        let deps = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe", r"C:\a\claude.cmd"]);
        assert_eq!(find_executable_on_path("claude", &deps, &[]), Some(r"C:\a\claude.exe".into()));
    }

    #[test]
    fn excluding_batch_shims_skips_them_entirely() {
        // The case the exclusion exists for: the only `claude` is an npm shim. With the exclusion
        // the walk reports nothing, so the resolver can say "this is a shim" instead of
        // handing a path to a spawn that cannot run it.
        let deps = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.cmd"]);
        assert_eq!(find_executable_on_path("claude", &deps, &BATCH_SHIM_EXTENSIONS), None);
        assert_eq!(find_executable_on_path("claude", &deps, &[]), Some(r"C:\a\claude.cmd".into()));
    }

    #[test]
    fn relative_and_current_directory_entries_are_never_searched() {
        // `.` and `node_modules\.bin` are both relative, and the result is handed to a spawn with
        // a *different* cwd. Searching them is the classic path hijack.
        let deps = fake(
            Platform::Windows,
            r".;node_modules\.bin;C:\real",
            &[r".\claude.exe", r"node_modules\.bin\claude.exe", r"C:\real\claude.exe"],
        );
        assert_eq!(
            find_executable_on_path("claude", &deps, &[]),
            Some(r"C:\real\claude.exe".into())
        );
    }

    #[test]
    fn a_name_that_already_has_an_extension_is_not_extended_again() {
        let deps = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe"]);
        assert_eq!(
            find_executable_on_path("claude.exe", &deps, &[]),
            Some(r"C:\a\claude.exe".into())
        );
        // …and the pathological `claude.exe.com` is never tried, which a naive append would.
        let deps2 = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe.com"]);
        assert_eq!(find_executable_on_path("claude.exe", &deps2, &[]), None);
    }

    #[test]
    fn posix_does_not_apply_pathext() {
        let deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude.exe"]);
        assert_eq!(find_executable_on_path("claude", &deps, &[]), None);
        let deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]);
        assert_eq!(find_executable_on_path("claude", &deps, &[]), Some("/usr/bin/claude".into()));
    }

    #[test]
    fn quoted_windows_path_entries_lose_their_quotes() {
        let deps = fake(Platform::Windows, "\"C:\\a\"", &[r"C:\a\claude.exe"]);
        assert_eq!(find_executable_on_path("claude", &deps, &[]), Some(r"C:\a\claude.exe".into()));
    }

    #[test]
    fn pathext_is_deduplicated_and_dotted() {
        let mut env = std::collections::BTreeMap::new();
        env.insert("PATHEXT".to_string(), ".EXE;exe;;.CMD".to_string());
        let deps =
            PathSearchDeps { platform: Platform::Windows, env, is_executable: Box::new(|_| false) };
        assert_eq!(path_extensions(&deps), vec![".EXE".to_string(), ".CMD".to_string()]);
    }

    #[test]
    fn dirname_and_basename_follow_the_named_platform_not_the_host() {
        // The whole reason these exist: `Path::new(r"C:\a\b").parent()` is `None` on Linux.
        assert_eq!(dirname(r"C:\a\bin\codex.exe", Platform::Windows), r"C:\a\bin");
        assert_eq!(basename(r"C:\a\bin", Platform::Windows), "bin");
        assert_eq!(dirname("/a/bin/codex", Platform::Posix), "/a/bin");
        assert_eq!(basename("/a/bin/", Platform::Posix), "bin");
    }
}
