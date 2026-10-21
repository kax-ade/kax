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
    /// How each vendor's program is to be found, keyed by its `CADRE_*_PATH` variable. A vendor
    /// absent from the map keeps the original rule (the variable if set, else `PATH`). See
    /// [`ConfiguredExecutable`] and [`configured_override`].
    pub configured: std::collections::BTreeMap<String, ConfiguredExecutable>,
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
            configured: configured_executables(),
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

/// The extensions Windows runs by handing the command line to `cmd.exe`.
///
/// Whether that is launchable depends entirely on **who does the spawning**, which is what
/// [`SpawnVia`] exists to say. Nothing here is excluded unconditionally.
pub const BATCH_SHIM_EXTENSIONS: [&str; 2] = [".cmd", ".bat"];

/// How the caller will start the path this search hands back.
///
/// # Why the search has to know
///
/// An npm global install puts a `.cmd` shim on a Windows `PATH` and **no executable image** —
/// `npm i -g @google/gemini-cli` leaves `gemini`, `gemini.cmd` and `gemini.ps1`, none of them a
/// PE. Whether that shim is a usable answer is not a property of the file; it is a property of the
/// spawn, and the two spawns this repository performs disagree. So the caller names its spawn and
/// the search answers for that spawn, rather than every caller getting the strictest answer and
/// every npm-distributed agent being unlaunchable.
///
/// # Measured on this machine — Windows 11, rustc 1.96, portable-pty 0.9
///
/// Windows itself runs a `.bat`/`.cmd` from `CreateProcess` by starting `cmd.exe` on it. That
/// implicit hand-off *is* CVE-2024-24576 ("BatBadBut"): `cmd.exe` then re-parses a command line
/// that was quoted for `argv`. Both spawns below therefore reach `cmd.exe`; only one of them
/// quotes for it.
///
/// Both ran `C:\nvm4w\nodejs\gemini.cmd --version` to exit 0 printing `0.55.1`. They differ on
/// the argument `a"&echo INJECTED&"b`, passed to a batch file that echoes `%1`:
///
/// - [`std::process::Command`] delivers it as **data** — the shim received
///   `a""&echo INJECTED&""b`, `cmd.exe`'s own escaping — and refuses outright what it cannot
///   escape: an argument containing a newline fails with `InvalidInput: batch file arguments are
///   invalid` rather than being mangled.
/// - `portable_pty` 0.9 **executed it**: `INJECTED` was printed by `cmd.exe` and the shim exited 1
///   instead of its own 7.
///
/// So the exclusion this replaces rested on a claim that measures false — `std::process::Command`
/// runs a `.cmd` perfectly well, having gained a batch-specific escaper in the 1.77.2 CVE fix —
/// while the *reason* it was written down survives in one of the two cases:
/// `portable_pty::CommandBuilder` quotes by the ordinary `argv` rules (`cmdbuilder.rs`'s
/// `append_quoted`, which escapes only space, tab, newline and `"`), so a quote in any argument
/// closes the quoting and what follows is read by `cmd.exe` as a command.
///
/// (The extensionless `gemini` sh script is not launchable by either: `CreateProcess` reports
/// `os error 193`. It is never a candidate anyway, because `PATHEXT` does not contain the empty
/// extension.)
///
/// # What a resolved shim still costs, and what escaping cannot buy
///
/// Two constraints come with the `cmd.exe` hop and are **loud** rather than silent, which is why
/// they are a note and not a reason to keep refusing: an argument containing CR or LF is rejected
/// at spawn (`InvalidInput: batch file arguments are invalid`) instead of being mangled, and the
/// command line passes through `cmd.exe`'s ~8191-character limit rather than `CreateProcess`'s
/// 32767 — so a very large single argument (`--mcp-config <json>`) can fail against a shim where
/// an executable image would have taken it. Since the search stays directory-major, this applies
/// whenever the shim is what the user's own `PATH` puts first, which is also what their shell
/// would run.
///
/// And one thing no argument escaping can fix, recorded so the CVE note above is not read as
/// "a batch shim is safe": **the shim's own environment expansion**. npm's generated shim expands
/// `%COMSPEC%` and `%PATHEXT%` into batch source, so a child environment carrying
/// `COMSPEC=x&echo INJECTED` makes the shim run `echo INJECTED` — measured on this machine, with
/// both variables. That is the batch file's code, not our command line. It moves no boundary:
/// `packages/protocol/src/binding.ts` already states that `SpawnArgs.env` reaches the child and
/// that a caller who can set it "has already pointed the agent at a model of their choosing", and
/// the same caller can set `PATH` or declare an MCP server, both of which are execution outright.
/// The gate is against the *agent*, not against the human who started the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpawnVia {
    /// [`std::process::Command`] — and so also `tokio::process::Command` and `async_process`,
    /// which are both built on it and inherit its batch escaping. `codex app-server`, the ACP
    /// agent, and the `node` that runs the Claude host are started this way — but **not** the
    /// `claude` that host starts, which is [`Self::NodeChildProcess`].
    StdProcess,
    /// `portable_pty::CommandBuilder` — `pty` mode and the shell subsystem.
    PortablePty,
    /// Node's `child_process.spawn` **without a shell** — how `@anthropic-ai/claude-agent-sdk`
    /// starts `pathToClaudeCodeExecutable`, and so how the Claude host (`packages/claude-host`)
    /// starts the path this search hands back. The Rust side only starts `node`; the program it
    /// resolves here is spawned by Node.
    ///
    /// Node's CVE-2024-27980 fix (18.20.2, 20.12.2, 21.7.3 and every later line) makes that call
    /// refuse a `.bat`/`.cmd` on Windows outright: it throws `spawn EINVAL` before any process
    /// exists. The SDK exposes no `shell` option to opt back in, and opting in would reintroduce
    /// the re-parse `PortablePty` is refused for. So a shim is as unusable here as in a terminal,
    /// for a different reason — and an npm-installed Claude Code resolving to `claude.cmd` was
    /// #1367 (GC-21): every Claude session on such a machine died with a bare `spawn EINVAL`.
    NodeChildProcess,
}

impl SpawnVia {
    /// The extensions this spawn method must not be handed on `platform`.
    ///
    /// Empty off Windows, and that is the fact rather than a simplification: a `.cmd` suffix means
    /// nothing to `execve`, so a POSIX file carrying one is an ordinary program.
    #[must_use]
    pub fn refuses(self, platform: Platform) -> &'static [&'static str] {
        match (self, platform) {
            (Self::PortablePty | Self::NodeChildProcess, Platform::Windows) => {
                &BATCH_SHIM_EXTENSIONS
            }
            // Safe: `std`'s batch escaper *is* the CVE-2024-24576 fix, and it refuses an argument
            // it cannot escape rather than mis-escaping it.
            (Self::StdProcess, _) | (_, Platform::Posix) => &[],
        }
    }

    /// Would this spawn refuse `path` on `platform`?
    ///
    /// **Trailing spaces and dots are trimmed before the extension is read**, because Win32
    /// ignores them: `x.cmd ` opens, and runs, the file called `x.cmd`. Measured — `fs::metadata`
    /// resolves the spelling and both spawns started the batch through it. Comparing the literal
    /// suffix would therefore let one space walk past this, which for an override or a
    /// caller-supplied executable path is the whole refusal.
    #[must_use]
    pub fn refuses_path(self, path: &str, platform: Platform) -> bool {
        let lower = path.trim_end_matches([' ', '.']).to_lowercase();
        self.refuses(platform)
            .iter()
            .any(|ext| lower.ends_with(ext))
    }
}

/// Normalized, de-duplicated `PATHEXT` entries — leading dot added, order preserved.
#[must_use]
pub fn path_extensions(deps: &PathSearchDeps) -> Vec<String> {
    let raw = deps
        .env_any(&["PATHEXT", "PathExt", "pathext"])
        .unwrap_or(DEFAULT_PATHEXT);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in raw.split(';') {
        let ext = entry.trim();
        if ext.is_empty() {
            continue;
        }
        let normalized = if ext.starts_with('.') {
            ext.to_string()
        } else {
            format!(".{ext}")
        };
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
    if extensions
        .iter()
        .any(|ext| !ext.is_empty() && lower.ends_with(&ext.to_lowercase()))
    {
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

/// The first executable named `name` on `PATH` that `via` can start, or `None`.
///
/// **`via` is not advice.** It is the only public way to run this search, precisely so a call site
/// cannot ask for "any hit at all" and hand a `portable-pty` spawn something `cmd.exe` would
/// re-parse. The diagnostic lookup that *does* want the refused hit is [`find_refused_shim`],
/// which is crate-private and returns only what `via` rejected.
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
pub fn find_executable_on_path(name: &str, deps: &PathSearchDeps, via: SpawnVia) -> Option<String> {
    search(name, deps, via.refuses(deps.platform))
}

/// What [`find_executable_on_path`] would have found if `via` refused nothing — but **only when it
/// is something `via` refuses**, which is exactly the case a diagnosis has to name.
///
/// Crate-private on purpose. It is the one lookup that ignores the spawn method, so its only
/// callers are the two error messages and no consumer of this crate can reach it to spawn with.
/// For a `via` that refuses nothing it is always `None`, which is what makes a stdio resolver's
/// shim wording unreachable rather than merely unused.
pub(crate) fn find_refused_shim(
    name: &str,
    deps: &PathSearchDeps,
    via: SpawnVia,
) -> Option<String> {
    let found = search(name, deps, &[])?;
    via.refuses_path(&found, deps.platform).then_some(found)
}

fn search(name: &str, deps: &PathSearchDeps, exclude: &[&str]) -> Option<String> {
    search_with(name, deps, exclude, Some)
}

/// Walk `PATH` hits for `name` in the order [`find_executable_on_path`] considers them —
/// directory-major, `PATHEXT`-minor — **including** what any spawn method refuses, and stop at the
/// first one `pick` maps to `Some`. Lazy on purpose: a later `PATH` entry can be a disconnected
/// share whose `stat` takes seconds, and an early answer must not wait for it.
///
/// Crate-private for [`find_refused_shim`]'s reason: it ignores the spawn method, so only a
/// resolver that re-applies `via` to every hit may use it. The Claude resolver does, to expand
/// npm's shim *at its position* on `PATH` rather than after every other directory.
pub(crate) fn find_first_on_path<T>(
    name: &str,
    deps: &PathSearchDeps,
    pick: impl FnMut(String) -> Option<T>,
) -> Option<T> {
    search_with(name, deps, &[], pick)
}

fn search_with<T>(
    name: &str,
    deps: &PathSearchDeps,
    exclude: &[&str],
    mut pick: impl FnMut(String) -> Option<T>,
) -> Option<T> {
    let raw = deps
        .env_any(&["PATH", "Path", "path"])
        .unwrap_or("")
        .to_string();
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
            let key = if windows {
                full.to_lowercase()
            } else {
                full.clone()
            };
            if !seen.insert(key) {
                continue;
            }
            if (deps.is_executable)(&full) {
                if let Some(picked) = pick(full) {
                    return Some(picked);
                }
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
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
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

// ------------------------------------------------ resolving one vendor's program

/// **How the machine's owner chose to find one vendor's program** — the Providers page's
/// "Executable / CLI" section, as the resolvers see it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfiguredExecutable {
    /// Search `PATH`, and **ignore** the `CADRE_*_PATH` variable even when it is set: a person who
    /// picked "auto-detect" and still got the variable's program would have no way to see why.
    Search,
    /// Launch exactly this path. Held to the rules an override is held to.
    Path(String),
    /// Launch what the `CADRE_*_PATH` variable names, and **only** that — an unset variable is a
    /// failure that says so, not a quiet fall back to `PATH`.
    Env,
}

type ConfiguredTable = std::sync::RwLock<std::collections::BTreeMap<String, ConfiguredExecutable>>;

/// The process-wide choices.
///
/// Process-wide because the resolvers are reached from a dozen call sites that each build their
/// own [`PathSearchDeps::host`], and the owner's choice has to reach every one of them — a spawn
/// that ignored it while the settings page honoured it would be worse than having no setting.
/// Set by the daemon from its `config.json` at boot and after every write. Not by a test of the
/// resolvers themselves, which build their deps by hand: in this crate's tests exactly one writes
/// it, `availability::tests::a_changed_method_drops_a_path_that_is_still_on_disk`, on a key no
/// resolver reads. Writing it also moves [`configured_generation`] for every probe in the process,
/// so a test that needs a stable generation pins its own (`AvailabilityProbe::with_generation`)
/// rather than adding a second writer here.
fn configured_table() -> &'static ConfiguredTable {
    static TABLE: std::sync::OnceLock<ConfiguredTable> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| std::sync::RwLock::new(std::collections::BTreeMap::new()))
}

/// Moves whenever the table does. See [`configured_generation`].
static CONFIGURED_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Record how `override_env`'s vendor is to be found; `None` restores the original rule.
///
/// Bumps [`configured_generation`] only when the choice actually changes, which is what makes a
/// memoised path ([`crate::availability::AvailabilityProbe`]) drop itself exactly when it must.
pub fn set_configured_executable(override_env: &str, choice: Option<ConfiguredExecutable>) {
    let mut table = configured_table()
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let changed = match &choice {
        Some(choice) => {
            table
                .insert(override_env.to_string(), choice.clone())
                .as_ref()
                != Some(choice)
        }
        None => table.remove(override_env).is_some(),
    };
    if changed {
        CONFIGURED_GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// A snapshot of every configured choice, for [`PathSearchDeps::host`].
#[must_use]
pub fn configured_executables() -> std::collections::BTreeMap<String, ConfiguredExecutable> {
    configured_table()
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
}

/// Moves whenever [`set_configured_executable`] changes anything.
#[must_use]
pub fn configured_generation() -> u64 {
    CONFIGURED_GENERATION.load(std::sync::atomic::Ordering::SeqCst)
}

/// Where an explicit program came from, so a refusal names the thing the reader can change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverrideSource {
    /// The `CADRE_*_PATH` variable.
    Env,
    /// The path chosen on the Providers page.
    Configured,
}

impl OverrideSource {
    /// The subject of a sentence about the value: the variable's name, or the setting's.
    #[must_use]
    pub fn subject(self, override_env: &str) -> String {
        match self {
            Self::Env => override_env.to_string(),
            Self::Configured => "The path chosen in Providers › Executable / CLI".to_string(),
        }
    }

    /// How to go back to searching, phrased for where the value lives.
    #[must_use]
    pub fn undo(self, override_env: &str) -> String {
        match self {
            Self::Env => format!("unset {override_env} to search PATH instead"),
            Self::Configured => "choose auto-detect to search PATH instead".to_string(),
        }
    }
}

/// **The explicit program to launch for a vendor, if the chosen method names one.**
///
/// `Ok(None)` means *search `PATH`*; `Ok(Some(..))` is a value to hold to the override rules;
/// `Err` is a method that cannot find anything by construction, said in a sentence rather than
/// papered over by a search the person did not ask for. The one place the three methods are
/// interpreted, so claude's resolver and the generic one cannot drift apart.
///
/// # Errors
///
/// [`ConfiguredExecutable::Env`] with the variable unset or blank, and
/// [`ConfiguredExecutable::Path`] with no path.
pub fn configured_override(
    override_env: &str,
    label: &str,
    deps: &PathSearchDeps,
) -> Result<Option<(String, OverrideSource)>, String> {
    let from_env = || {
        deps.env
            .get(override_env)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    match deps.configured.get(override_env) {
        Some(ConfiguredExecutable::Search) => Ok(None),
        Some(ConfiguredExecutable::Path(path)) if !path.trim().is_empty() => {
            Ok(Some((path.trim().to_string(), OverrideSource::Configured)))
        }
        Some(ConfiguredExecutable::Path(_)) => Err(format!(
            "No path has been chosen for the {label} executable. Enter one in Providers › \
             Executable / CLI, or choose auto-detect."
        )),
        Some(ConfiguredExecutable::Env) => from_env()
            .map(|value| Some((value, OverrideSource::Env)))
            .ok_or_else(|| {
                format!(
                    "{override_env} is not set in the CADRE daemon's environment, so there is no \
                     {label} executable to launch. Set it and restart the daemon, or choose \
                     another method in Providers › Executable / CLI."
                )
            }),
        None => Ok(from_env().map(|value| (value, OverrideSource::Env))),
    }
}

/// The three facts that distinguish one vendor's executable lookup from another's.
///
/// Everything else about the search — the override, the shim exclusion, the bare-spawn last
/// resort, the wording of each diagnosis — is identical for every vendor, which is why
/// [`resolve_vendor_command`] exists and why a second resolver should not.
#[derive(Clone, Copy, Debug)]
pub struct VendorCommand {
    /// The command name, as the user installed it: `codex`, `gemini`.
    pub command: &'static str,
    /// The `CADRE_*_PATH` variable that overrides the search.
    pub override_env: &'static str,
    /// How the program is named to a person: `Codex CLI`, `Gemini CLI`.
    pub label: &'static str,
    /// Where to install it, for the "not found" message.
    pub install_url: &'static str,
}

/// A resolved command plus the diagnosis to raise if the spawn fails anyway.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedCommand {
    /// `argv[0]`: an absolute path when one was found, otherwise the bare command name.
    pub command: String,
    /// The message to raise if the spawn cannot start [`ResolvedCommand::command`], or `None` when
    /// a real executable was resolved and a failure therefore is not a lookup problem.
    ///
    /// It exists because the last resort is a *bare* spawn: resolution itself cannot fail there,
    /// so the "nothing was found" diagnosis has to be prepared now and delivered when the OS
    /// agrees.
    pub lookup_failure: Option<String>,
}

/// Resolution order, most explicit first:
///
/// 1. The `CADRE_*_PATH` override — checked by the same rules the search enforces, so a bad value
///    is fatal rather than skipped.
/// 2. The command on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), minus whatever
///    `via` cannot start safely. For a stdio spawn that is nothing, so an npm-distributed agent —
///    which on Windows installs a `.cmd` shim and no executable image — resolves to its shim and
///    runs. For a `portable-pty` spawn it is the batch shims, and *that* case gets its own
///    sentence rather than "not found".
/// 3. A bare command name, letting the OS resolve it. The OS's own lookup sees things this walk
///    deliberately does not (relative `PATH` entries, Windows app-execution aliases), so refusing
///    here would regress an install that works.
///
/// # Errors
///
/// Only from the override branch, which is the only one that can be *wrong* rather than empty.
pub fn resolve_vendor_command(
    spec: VendorCommand,
    deps: &PathSearchDeps,
    via: SpawnVia,
) -> std::result::Result<ResolvedCommand, String> {
    if let Some((override_path, source)) = configured_override(spec.override_env, spec.label, deps)?
    {
        return check_override(spec, &override_path, source, deps, via).map(|command| {
            ResolvedCommand {
                command,
                lookup_failure: None,
            }
        });
    }
    if let Some(on_path) = find_executable_on_path(spec.command, deps, via) {
        return Ok(ResolvedCommand {
            command: on_path,
            lookup_failure: None,
        });
    }
    Ok(ResolvedCommand {
        command: spec.command.to_string(),
        lookup_failure: Some(not_found_message(spec, deps, via)),
    })
}

/// The diagnosis for a bare spawn the OS could not satisfy either, naming the problem and both
/// fixes.
///
/// A `PATH` whose only hit is one `via` refuses gets its own wording: "not found" would send
/// someone to reinstall the thing they have already installed.
fn not_found_message(spec: VendorCommand, deps: &PathSearchDeps, via: SpawnVia) -> String {
    let VendorCommand {
        command,
        override_env,
        label,
        install_url,
    } = spec;
    if let Some(shim) = find_refused_shim(command, deps, via) {
        let ext = shim
            .rfind('.')
            .map_or_else(String::new, |i| shim[i..].to_string());
        return format!(
            "The only {label} on PATH is {shim}, and this session runs its program in a terminal. \
             Windows starts a {ext} by handing the command line to cmd.exe, which re-parses the \
             quoting, so an argument could be read as a second command (CVE-2024-24576) — CADRE \
             will not spawn a batch shim that way. Install the native build ({install_url}), set \
             {override_env} to the executable the shim invokes, or use a non-terminal mode, which \
             escapes for cmd.exe correctly and can run the shim."
        );
    }
    let exe = if deps.platform == Platform::Windows {
        format!("{command}.exe")
    } else {
        command.to_string()
    };
    format!(
        "{label} was not found on PATH (looked for {exe}). Install it ({install_url}), or set \
         {override_env} to the full path of the executable."
    )
}

/// The same two rules the search enforces, because the result reaches the same spawn.
fn check_override(
    spec: VendorCommand,
    override_path: &str,
    source: OverrideSource,
    deps: &PathSearchDeps,
    via: SpawnVia,
) -> std::result::Result<String, String> {
    let VendorCommand {
        override_env,
        label,
        ..
    } = spec;
    let subject = source.subject(override_env);
    if !is_absolute(override_path, deps.platform) {
        return Err(format!(
            "{subject} must be an absolute path to the {label} executable (got {override_path})."
        ));
    }
    if via.refuses_path(override_path, deps.platform) {
        return Err(format!(
            "{subject} points at {override_path}; a batch shim cannot be spawned into a \
             terminal safely — Windows runs it through cmd.exe, which re-parses the arguments \
             (CVE-2024-24576). Point it at the executable the shim invokes."
        ));
    }
    if !(deps.is_executable)(override_path) {
        return Err(format!(
            "{subject} points at {override_path}, which is not an executable file. Correct it, \
             or {}.",
            source.undo(override_env)
        ));
    }
    Ok(override_path.to_string())
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Deps over a fixed set of "files that exist", so a Windows walk is assertable from anywhere.
    pub fn fake(platform: Platform, path_var: &str, files: &[&str]) -> PathSearchDeps {
        let owned: HashSet<String> = files
            .iter()
            .map(|f| {
                if platform == Platform::Windows {
                    f.to_lowercase()
                } else {
                    (*f).to_string()
                }
            })
            .collect();
        let mut env = std::collections::BTreeMap::new();
        env.insert("PATH".to_string(), path_var.to_string());
        PathSearchDeps {
            platform,
            env,
            is_executable: Box::new(move |p| {
                let key = if platform == Platform::Windows {
                    p.to_lowercase()
                } else {
                    p.to_string()
                };
                owned.contains(&key)
            }),
            configured: std::collections::BTreeMap::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::fake;
    use super::*;

    /// The vendor spec the resolver tests share; the strings are Gemini's because it is the
    /// npm-distributed case this all turns on.
    const NPM_VENDOR: VendorCommand = VendorCommand {
        command: "gemini",
        override_env: "CADRE_GEMINI_PATH",
        label: "Gemini CLI",
        install_url: "https://example.invalid/install",
    };

    #[test]
    fn an_earlier_path_entry_wins_over_a_better_extension_later() {
        // Directory-major: `/a/claude` beats `/b/claude.exe` even though `.exe` sorts first in
        // PATHEXT, because `/a` comes first in PATH.
        let deps = fake(
            Platform::Windows,
            r"C:\a;C:\b",
            &[r"C:\a\claude.cmd", r"C:\b\claude.exe"],
        );
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            Some(r"C:\a\claude.cmd".into())
        );
    }

    #[test]
    fn within_one_directory_a_real_exe_beats_a_shim() {
        let deps = fake(
            Platform::Windows,
            r"C:\a",
            &[r"C:\a\claude.exe", r"C:\a\claude.cmd"],
        );
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            Some(r"C:\a\claude.exe".into())
        );
    }

    /// **The defect.** An npm global install leaves a `.cmd` and no executable image, and a stdio
    /// spawn runs it — `std::process::Command` gained a batch-specific escaper in the
    /// CVE-2024-24576 fix. Refusing it here made every npm-distributed agent unlaunchable on
    /// Windows.
    #[test]
    fn a_stdio_spawn_takes_an_npm_shim_because_it_can_run_one() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        assert_eq!(
            find_executable_on_path("gemini", &deps, SpawnVia::StdProcess),
            Some(r"C:\npm\gemini.cmd".into())
        );
    }

    /// …and the other half of the same measurement: `portable_pty` quotes by the ordinary `argv`
    /// rules, so an argument containing a quote reaches `cmd.exe` as a command. The walk therefore
    /// reports nothing, and the resolver gets to say why.
    #[test]
    fn a_pty_spawn_still_refuses_an_npm_shim() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        assert_eq!(
            find_executable_on_path("gemini", &deps, SpawnVia::PortablePty),
            None
        );
        assert_eq!(
            find_refused_shim("gemini", &deps, SpawnVia::PortablePty),
            Some(r"C:\npm\gemini.cmd".into())
        );
    }

    /// The refusal is a Windows fact — `CreateProcess` routing `.bat`/`.cmd` through `cmd.exe`. A
    /// POSIX file that happens to end in `.cmd` is an ordinary program and `execve` runs it, so
    /// neither spawn refuses one there.
    #[test]
    fn nothing_is_refused_off_windows() {
        for via in [SpawnVia::StdProcess, SpawnVia::PortablePty] {
            assert!(via.refuses(Platform::Posix).is_empty(), "{via:?}");
            assert!(
                !via.refuses_path("/opt/agent/gemini.cmd", Platform::Posix),
                "{via:?}"
            );
        }
    }

    /// **Win32 ignores trailing spaces and dots in a path component**, so `x.cmd ` names the same
    /// file as `x.cmd`. Measured: `fs::metadata` resolves both, and `…\hello.cmd ` spawned by name
    /// ran the batch and returned its exit code — through `portable_pty` as well. A refusal that
    /// looked only at the literal suffix could therefore be walked past by appending one space.
    /// (Raised by an independent review.)
    #[test]
    fn a_trailing_space_or_dot_cannot_hide_a_batch_shim() {
        for spelling in [
            r"C:\npm\gemini.cmd ",
            r"C:\npm\gemini.cmd.",
            r"C:\npm\gemini.cmd. ",
            r"C:\npm\gemini.CMD..  ",
        ] {
            assert!(
                SpawnVia::PortablePty.refuses_path(spelling, Platform::Windows),
                "{spelling:?} names a batch shim"
            );
        }
        // …and the trimming must not start refusing an executable image.
        assert!(!SpawnVia::PortablePty.refuses_path(r"C:\p\claude.exe ", Platform::Windows));
    }

    /// A stdio caller refuses nothing, so the shim diagnosis is unreachable for it rather than
    /// merely unused — which is what stops a stdio resolver ever saying "CADRE will not spawn a
    /// batch shim" about a shim it just resolved.
    #[test]
    fn a_stdio_spawn_has_no_refused_shim_to_report() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        assert_eq!(
            find_refused_shim("gemini", &deps, SpawnVia::StdProcess),
            None
        );
    }

    #[test]
    fn relative_and_current_directory_entries_are_never_searched() {
        // `.` and `node_modules\.bin` are both relative, and the result is handed to a spawn with
        // a *different* cwd. Searching them is the classic path hijack.
        let deps = fake(
            Platform::Windows,
            r".;node_modules\.bin;C:\real",
            &[
                r".\claude.exe",
                r"node_modules\.bin\claude.exe",
                r"C:\real\claude.exe",
            ],
        );
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            Some(r"C:\real\claude.exe".into())
        );
    }

    #[test]
    fn a_name_that_already_has_an_extension_is_not_extended_again() {
        let deps = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe"]);
        assert_eq!(
            find_executable_on_path("claude.exe", &deps, SpawnVia::StdProcess),
            Some(r"C:\a\claude.exe".into())
        );
        // …and the pathological `claude.exe.com` is never tried, which a naive append would.
        let deps2 = fake(Platform::Windows, r"C:\a", &[r"C:\a\claude.exe.com"]);
        assert_eq!(
            find_executable_on_path("claude.exe", &deps2, SpawnVia::StdProcess),
            None
        );
    }

    /// A name that already carries `.cmd` is used verbatim — and a PTY caller must still not get
    /// it, or the whole distinction could be walked around by asking for `gemini.cmd`.
    #[test]
    fn an_explicit_cmd_name_is_still_refused_for_a_pty_spawn() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        assert_eq!(
            find_executable_on_path("gemini.cmd", &deps, SpawnVia::StdProcess),
            Some(r"C:\npm\gemini.cmd".into())
        );
        assert_eq!(
            find_executable_on_path("gemini.cmd", &deps, SpawnVia::PortablePty),
            None
        );
    }

    #[test]
    fn posix_does_not_apply_pathext() {
        let deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude.exe"]);
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            None
        );
        let deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/claude"]);
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            Some("/usr/bin/claude".into())
        );
    }

    #[test]
    fn quoted_windows_path_entries_lose_their_quotes() {
        let deps = fake(Platform::Windows, "\"C:\\a\"", &[r"C:\a\claude.exe"]);
        assert_eq!(
            find_executable_on_path("claude", &deps, SpawnVia::StdProcess),
            Some(r"C:\a\claude.exe".into())
        );
    }

    /// End to end through the shared chain: the npm case that used to be reported unavailable is
    /// now a resolved path with no prepared diagnosis.
    #[test]
    fn the_shared_chain_resolves_an_npm_shim_for_a_stdio_vendor() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        let resolved = resolve_vendor_command(NPM_VENDOR, &deps, SpawnVia::StdProcess).unwrap();
        assert_eq!(resolved.command, r"C:\npm\gemini.cmd");
        assert_eq!(resolved.lookup_failure, None);
    }

    /// …and for a terminal binding it is still the bare-name last resort, with a sentence naming
    /// the shim, the mechanism and both fixes — never "not found".
    #[test]
    fn the_shared_chain_refuses_an_npm_shim_for_a_pty_vendor_and_says_why() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        let resolved = resolve_vendor_command(NPM_VENDOR, &deps, SpawnVia::PortablePty).unwrap();
        assert_eq!(resolved.command, "gemini");
        let reason = resolved
            .lookup_failure
            .expect("a refused shim is a prepared diagnosis");
        assert!(reason.contains(r"C:\npm\gemini.cmd"), "{reason}");
        assert!(reason.contains(".cmd"), "{reason}");
        assert!(reason.contains("cmd.exe"), "{reason}");
        assert!(reason.contains("CADRE_GEMINI_PATH"), "{reason}");
        assert!(!reason.contains("was not found on PATH"), "{reason}");
    }

    /// The override is held to the spawn's rules too, in both directions: a stdio vendor may be
    /// pointed at the shim npm installed, and a terminal one may not.
    #[test]
    fn an_override_at_a_shim_follows_the_spawn_method() {
        let mut deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        deps.env.insert(
            "CADRE_GEMINI_PATH".to_string(),
            r"C:\npm\gemini.cmd".to_string(),
        );
        assert_eq!(
            resolve_vendor_command(NPM_VENDOR, &deps, SpawnVia::StdProcess)
                .unwrap()
                .command,
            r"C:\npm\gemini.cmd"
        );
        let error = resolve_vendor_command(NPM_VENDOR, &deps, SpawnVia::PortablePty).unwrap_err();
        assert!(error.contains("batch shim"), "{error}");
        assert!(error.contains("CVE-2024-24576"), "{error}");
    }

    #[test]
    fn pathext_is_deduplicated_and_dotted() {
        let mut env = std::collections::BTreeMap::new();
        env.insert("PATHEXT".to_string(), ".EXE;exe;;.CMD".to_string());
        let deps = PathSearchDeps {
            platform: Platform::Windows,
            env,
            is_executable: Box::new(|_| false),
            configured: std::collections::BTreeMap::new(),
        };
        assert_eq!(
            path_extensions(&deps),
            vec![".EXE".to_string(), ".CMD".to_string()]
        );
    }

    #[test]
    fn dirname_and_basename_follow_the_named_platform_not_the_host() {
        // The whole reason these exist: `Path::new(r"C:\a\b").parent()` is `None` on Linux.
        assert_eq!(
            dirname(r"C:\a\bin\codex.exe", Platform::Windows),
            r"C:\a\bin"
        );
        assert_eq!(basename(r"C:\a\bin", Platform::Windows), "bin");
        assert_eq!(dirname("/a/bin/codex", Platform::Posix), "/a/bin");
        assert_eq!(basename("/a/bin/", Platform::Posix), "bin");
    }
}
