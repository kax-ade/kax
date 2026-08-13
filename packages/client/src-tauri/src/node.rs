//! Which Node runs the engine, and the gate it has to pass (bundled-daemon design §4.2, D7).
//!
//! **Nothing here bundles a runtime.** D7 chose "require system Node ≥ 22, spawn it" over shipping
//! one, and §4.1 records why: a bundled `node` is ~94 MiB per platform against a ~115 MB install, it
//! buys no ABI safety (`node-datachannel` declares `napi_versions: [8]`, so the addon is
//! Node-API-stable across majors), and Node SEA cannot resolve that addon at runtime anyway. What
//! D7 owes in exchange is *this file*: a version gate with an actionable failure, so "no Node" is a
//! sentence the user reads rather than a window that does nothing.
//!
//! Before this existed the app spawned bare `"node"` and let `PATH` decide. Two failures followed
//! from that, and both were invisible:
//!
//! - **No Node at all** — `CreateProcess` fails and the webview is handed
//!   `could not run the engine (node): …(os error 2)`, which names neither Node nor a version nor a
//!   thing to do about it.
//! - **A Node that is too old** — the spawn *succeeds*, the engine is parsed by a runtime it was
//!   never built for, and whatever the interpreter says about it lands in the failure panel. §8.4 is
//!   explicit that a user must never be shown that.
//!
//! So the resolution order, the 3 s probe and the `major ≥ 22` gate from §4.2 are implemented here
//! rather than deferred to the engine: the engine cannot report that it could not be started.
//! `packages/cli/src/daemon-control/engine.ts` holds the same algorithm for the CLI's own spawns —
//! its `resolveNode()` even documents that "the desktop app resolves Node in Rust before this code
//! runs", which until now it did not. The two are kept from drifting by the tests at the bottom,
//! which read the TypeScript.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::exec;

/// §4.2's gate, and root `package.json`'s `engines.node`. Held to both by
/// `min_node_major_matches_the_engines_field_and_the_cli_gate`.
pub const MIN_NODE_MAJOR: u32 = 22;

/// §4.2: "a version-manager shim that hangs must not hang the app".
pub const NODE_VERSION_TIMEOUT: Duration = Duration::from_secs(3);

/// The hint copy is the engine's, not a second edition of it: whichever half of CADRE fails first,
/// the user reads the same sentence. `hints_match_the_engines_copy` reads `errors.ts` and fails if
/// these drift.
pub const NODE_MISSING_HINT: &str =
    "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.";
pub const NODE_TOO_OLD_HINT: &str =
    "Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable.";

/// The `runtime.json` schema version this code understands (`RUNTIME_SCHEMA` in `engine.ts`).
const RUNTIME_SCHEMA: u64 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Macos,
    Linux,
}

impl Platform {
    pub fn host() -> Self {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Macos
        } else {
            Platform::Linux
        }
    }

    fn exe(self) -> &'static str {
        match self {
            Platform::Windows => "node.exe",
            _ => "node",
        }
    }

    fn path_delimiter(self) -> char {
        match self {
            Platform::Windows => ';',
            _ => ':',
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeVersion {
    /// As printed, e.g. `v26.2.0` — the string the failure copy quotes back.
    pub version: String,
    pub major: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedNode {
    pub path: PathBuf,
    pub version: String,
    pub major: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeErrorKind {
    Missing,
    TooOld,
}

impl NodeErrorKind {
    /// The two `DaemonErrorKind` values the GUI already has copy and a scenario for (§8.4).
    pub fn as_str(self) -> &'static str {
        match self {
            NodeErrorKind::Missing => "node-missing",
            NodeErrorKind::TooOld => "node-too-old",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeError {
    pub kind: NodeErrorKind,
    pub message: String,
    pub hint: &'static str,
}

impl NodeError {
    fn missing(message: String) -> Self {
        NodeError { kind: NodeErrorKind::Missing, message, hint: NODE_MISSING_HINT }
    }

    fn too_old(path: &Path, found: &NodeVersion) -> Self {
        NodeError {
            kind: NodeErrorKind::TooOld,
            message: format!(
                "Found Node {} at {} — CADRE needs Node.js {MIN_NODE_MAJOR} or newer.",
                found.version,
                path.display(),
            ),
            hint: NODE_TOO_OLD_HINT,
        }
    }

    /// The `{ "error": { kind, message, hint } }` body every failing `cadre daemon` verb prints to
    /// stderr (§7.9). Returning it from `cadre_exec` is what makes this failure render as the
    /// panel's `node-missing` copy instead of as an unclassified string: `daemonStatusFromError`
    /// (`packages/client/src/daemon/status.ts`) parses exactly this shape out of a rejection.
    pub fn to_json(&self) -> String {
        serde_json::json!({
            "error": { "kind": self.kind.as_str(), "message": self.message, "hint": self.hint }
        })
        .to_string()
    }
}

/// The environment §4.2 reads, as data — so the search can be tested for a platform this machine is
/// not.
#[derive(Debug, Clone, Default)]
pub struct Environment {
    pub cadre_node: Option<String>,
    pub path: Option<String>,
    pub program_files: Option<String>,
    pub local_app_data: Option<String>,
    pub home: Option<PathBuf>,
}

impl Environment {
    pub fn from_process() -> Self {
        Environment {
            cadre_node: std::env::var("CADRE_NODE").ok(),
            // `Path` as well as `PATH`: Windows' own casing, and `std::env::var` is case-sensitive
            // even where the OS is not.
            path: std::env::var("PATH").ok().or_else(|| std::env::var("Path").ok()),
            program_files: std::env::var("ProgramFiles")
                .ok()
                .or_else(|| std::env::var("PROGRAMFILES").ok()),
            local_app_data: std::env::var("LOCALAPPDATA").ok(),
            home: crate::paths::home_dir(),
        }
    }
}

/// The filesystem and subprocess seams, so §4.2's order is a pure function in tests.
pub struct Probes<'a> {
    pub is_file: &'a dyn Fn(&Path) -> bool,
    /// Directory entry *names*, or empty when the directory cannot be read.
    pub entries: &'a dyn Fn(&Path) -> Vec<String>,
    /// `<candidate> --version`, parsed. `None` for "not a usable Node".
    pub validate: &'a dyn Fn(&Path) -> Option<NodeVersion>,
    /// Step 2: the path `runtime.json` recorded, already read off disk. Re-validated like any other
    /// candidate — a recorded path may now point at a different version (the nvm-shim case).
    pub recorded: Option<PathBuf>,
}

/// `^v(\d+)\.(\d+)\.(\d+)` over `node --version`, matching `engine.ts`'s parse including its
/// tolerance for a suffix (`v23.0.0-nightly…`) and for anything the shell printed around it.
pub fn parse_node_version(raw: &str) -> Option<NodeVersion> {
    let text = raw.trim();
    let rest = text.strip_prefix('v')?;
    let bytes = rest.as_bytes();
    let mut at = 0usize;
    let mut major: Option<u32> = None;
    for group in 0..3 {
        let start = at;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at == start {
            return None;
        }
        if group == 0 {
            // `Number` in the TypeScript, so a major too large for a `u32` must not become "not a
            // Node" here — that would turn a runtime the CLI accepts into `node-missing`. Digits
            // that overflow are, whatever else they are, comfortably past the gate.
            major = Some(rest[start..at].parse::<u32>().unwrap_or(u32::MAX));
        }
        if group < 2 {
            if at >= bytes.len() || bytes[at] != b'.' {
                return None;
            }
            at += 1;
        }
    }
    Some(NodeVersion { version: format!("v{}", &rest[..at]), major: major? })
}

/// §4.2, first hit wins: `CADRE_NODE` → `runtime.json` → `node` on `PATH` → platform well-known
/// locations. The gate is `major >= MIN_NODE_MAJOR` and there is **no** silent fallback to an
/// unsupported runtime — an old Node is remembered only so the failure can name a real path and
/// version rather than "not found".
///
/// `CADRE_NODE` is the one candidate whose failure is fatal rather than skipped, for the reason
/// `engine.ts` gives: quietly ignoring an explicit instruction makes the override untrustworthy.
pub fn resolve_node(
    platform: Platform,
    env: &Environment,
    probes: &Probes,
) -> Result<ResolvedNode, NodeError> {
    if let Some(raw) = env.cadre_node.as_deref().filter(|value| !value.is_empty()) {
        let path = Path::new(raw);
        if !is_absolute_on(platform, raw) {
            return Err(NodeError::missing(format!(
                "CADRE_NODE must be an absolute path to a node executable (got {raw})",
            )));
        }
        let Some(found) = (probes.validate)(path) else {
            return Err(NodeError::missing(format!(
                "CADRE_NODE points at {raw}, which did not answer `--version`",
            )));
        };
        if found.major < MIN_NODE_MAJOR {
            return Err(NodeError::too_old(path, &found));
        }
        return Ok(ResolvedNode { path: path.to_path_buf(), version: found.version, major: found.major });
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    candidates.extend(probes.recorded.clone());
    candidates.extend(path_candidates(platform, env, probes));
    candidates.extend(well_known(platform, env, probes));

    let mut tried: Vec<String> = Vec::new();
    let mut best_below_gate: Option<(PathBuf, NodeVersion)> = None;
    for candidate in candidates {
        tried.push(candidate.display().to_string());
        let Some(found) = (probes.validate)(&candidate) else { continue };
        if found.major < MIN_NODE_MAJOR {
            if best_below_gate.is_none() {
                best_below_gate = Some((candidate, found));
            }
            continue;
        }
        return Ok(ResolvedNode { path: candidate, version: found.version, major: found.major });
    }

    if let Some((path, found)) = best_below_gate {
        return Err(NodeError::too_old(&path, &found));
    }
    let list = if tried.is_empty() { "(no candidates)".to_string() } else { tried.join(", ") };
    Err(NodeError::missing(format!(
        "CADRE needs Node.js {MIN_NODE_MAJOR} or newer to run the local engine, and could not find \
         it. Tried: {list}",
    )))
}

/// `node` on `PATH`, existing files only. On Windows that means `node.exe` and nothing else:
/// `CreateProcess` cannot execute a `.cmd` shim (§5), so a shim on `PATH` is not a candidate even
/// though a shell would happily run it.
fn path_candidates(platform: Platform, env: &Environment, probes: &Probes) -> Vec<PathBuf> {
    let raw = env.path.clone().unwrap_or_default();
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut out: Vec<PathBuf> = Vec::new();
    for entry in raw.split(platform.path_delimiter()) {
        let dir = entry.trim().trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(platform.exe());
        if seen.contains(&candidate) {
            continue;
        }
        // Marked seen *before* the check, as `pathCandidates()` does: a repeated entry that is not
        // a file must not be re-`stat`ed, and a PATH holding the same slow network share twice
        // should cost one probe rather than two.
        seen.push(candidate.clone());
        if (probes.is_file)(&candidate) {
            out.push(candidate);
        }
    }
    out
}

/// §4.2 step 4. Deliberately data, not logic: a new version manager is one line — and the same one
/// line as in `wellKnownNodePaths()`, which this mirrors entry for entry.
fn well_known(platform: Platform, env: &Environment, probes: &Probes) -> Vec<PathBuf> {
    let home = env.home.clone();
    match platform {
        Platform::Windows => {
            let mut out = Vec::new();
            if let Some(program_files) = env.program_files.as_deref() {
                out.push(Path::new(program_files).join("nodejs").join("node.exe"));
            }
            if let Some(local) = env.local_app_data.as_deref() {
                out.extend(expand2(&Path::new(local).join("nvs").join("node"), &["node.exe"], probes));
                out.extend(expand(
                    &Path::new(local).join("Volta").join("tools").join("image").join("node"),
                    &["node.exe"],
                    probes,
                ));
            }
            out
        }
        Platform::Macos => {
            let mut out = vec![PathBuf::from("/opt/homebrew/bin/node"), PathBuf::from("/usr/local/bin/node")];
            if let Some(home) = home {
                out.push(home.join(".volta").join("bin").join("node"));
                out.extend(expand(&home.join(".nvm").join("versions").join("node"), &["bin", "node"], probes));
            }
            out
        }
        Platform::Linux => {
            let mut out = vec![PathBuf::from("/usr/bin/node"), PathBuf::from("/usr/local/bin/node")];
            if let Some(home) = home {
                out.push(home.join(".volta").join("bin").join("node"));
                out.extend(expand(&home.join(".nvm").join("versions").join("node"), &["bin", "node"], probes));
                out.extend(expand(
                    &home.join(".local").join("share").join("fnm").join("node-versions"),
                    &["installation", "bin", "node"],
                    probes,
                ));
            }
            out
        }
    }
}

/// One level of `*` expansion, newest-looking first — enough for every layout in §4.2 step 4.
fn expand(dir: &Path, tail: &[&str], probes: &Probes) -> Vec<PathBuf> {
    let mut entries = (probes.entries)(dir);
    entries.sort_by(|a, b| natural_cmp(b, a));
    entries
        .into_iter()
        .map(|entry| tail.iter().fold(dir.join(entry), |path, part| path.join(part)))
        .collect()
}

/// `nvs` nests one level deeper than the rest (`nvs\node\<version>\<arch>\node.exe`).
fn expand2(dir: &Path, tail: &[&str], probes: &Probes) -> Vec<PathBuf> {
    let mut entries = (probes.entries)(dir);
    entries.sort_by(|a, b| natural_cmp(b, a));
    entries.into_iter().flat_map(|entry| expand(&dir.join(entry), tail, probes)).collect()
}

/// Digit runs by value, everything else by ASCII-folded byte — the property of
/// `localeCompare(…, { numeric: true })` that `wellKnownNodePaths()` actually depends on, which is
/// that `v9` sorts below `v22`. Plain byte order would invert that and hand the "too old" message
/// the wrong install.
///
/// Deliberately *not* a locale collator: names differing only in case or in non-ASCII characters
/// may order differently here than in the CLI. That costs which of two supported installs is
/// preferred and which path a failure names — every candidate is still probed and gated the same,
/// so no runtime is accepted by one half and refused by the other. Pulling in ICU to close it
/// would be a dependency bought for nothing.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let (left, next_i) = digits(a, i);
            let (right, next_j) = digits(b, j);
            match left.len().cmp(&right.len()).then_with(|| left.cmp(right)) {
                Ordering::Equal => {
                    i = next_i;
                    j = next_j;
                }
                other => return other,
            }
        } else {
            match a[i].to_ascii_lowercase().cmp(&b[j].to_ascii_lowercase()) {
                Ordering::Equal => {
                    i += 1;
                    j += 1;
                }
                other => return other,
            }
        }
    }
    (a.len() - i).cmp(&(b.len() - j))
}

/// The digit run at `from`, with leading zeros dropped so `007` and `7` compare equal by length.
fn digits(bytes: &[u8], from: usize) -> (&[u8], usize) {
    let mut end = from;
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    let mut start = from;
    while start + 1 < end && bytes[start] == b'0' {
        start += 1;
    }
    (&bytes[start..end], end)
}

/// `path.isAbsolute` for the *named* platform rather than the host's, so the `CADRE_NODE` rule can
/// be tested for both from either — and so it can be the *same* rule as `engine.ts`'s, which calls
/// `node:path`'s. Windows: a leading separator (rooted or UNC), or a drive letter followed by one —
/// `C:node.exe` is drive-*relative* and is not absolute. Elsewhere: a leading `/`.
///
/// Not `Path::is_absolute`: that answers for the host, so a Unix path would be judged by Windows'
/// rules in a test run here, and — worse — a rule stricter than `node:path`'s would let the app
/// refuse a `CADRE_NODE` the CLI accepts.
fn is_absolute_on(platform: Platform, raw: &str) -> bool {
    match platform {
        Platform::Windows => {
            let bytes = raw.as_bytes();
            let separator = |byte: u8| byte == b'\\' || byte == b'/';
            match bytes {
                [] => false,
                [first, ..] if separator(*first) => true,
                [drive, b':', third, ..] if drive.is_ascii_alphabetic() && separator(*third) => true,
                _ => false,
            }
        }
        _ => raw.starts_with('/'),
    }
}

/// `<stateDir>/runtime.json`, read the way `readRuntimeRecord()` reads it: absent, unparseable or a
/// schema from another version are all "no recorded runtime", never an error.
pub fn recorded_runtime_path(state_dir: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(state_dir.join("runtime.json")).ok()?;
    recorded_path_from(&text)
}

/// The parse alone. Every field `RuntimeRecordSchema` requires is required here too: a record this
/// half accepts and the engine's half rejects would put the two on different runtimes.
pub fn recorded_path_from(text: &str) -> Option<PathBuf> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("schema").and_then(serde_json::Value::as_u64) != Some(RUNTIME_SCHEMA) {
        return None;
    }
    let non_empty = |key: &str| {
        value.get(key).and_then(serde_json::Value::as_str).filter(|text| !text.is_empty())
    };
    non_empty("version")?;
    non_empty("validatedAt")?;
    non_empty("path").map(PathBuf::from)
}

/// `<candidate> --version`, bounded (§4.2). Every "no" is the same `None`: missing, not executable,
/// hung past the ceiling, non-zero, or output we cannot read.
pub fn validate_node(path: &Path) -> Option<NodeVersion> {
    let probe = exec::run_engine(path, &["--version".to_string()], &[], NODE_VERSION_TIMEOUT).ok()?;
    if probe.timed_out || probe.code != Some(0) {
        return None;
    }
    parse_node_version(&probe.stdout)
}

/// The path this process last resolved. Re-validated on every use and dropped the moment it stops
/// answering, so it is a cache in exactly the sense `runtime.json` is — never an assertion that the
/// machine has not changed.
static MEMO: Mutex<Option<PathBuf>> = Mutex::new(None);

/// §4.2 with the previous answer tried first.
///
/// This runs on **every** `cadre_exec`, which the app polls every 10 s, and the full search is
/// worth a probe per candidate — a machine whose only Node lives in a version-manager directory
/// would walk that directory ten times a minute. So the last good path is kept and re-probed, which
/// costs one `--version` in the steady state and degrades to the full search the moment that path
/// stops answering (a `nvm use`, an uninstall, an upgrade that moved it).
///
/// Taking the lock around the whole thing also makes concurrent calls single-flight: two `cadre_exec`
/// invocations cannot both walk the search at once, and the second gets the first's answer.
///
/// Separated from {@link resolve_node_now} only so the memo's behaviour is testable without a
/// process-global.
pub fn resolve_cached(
    memo: &mut Option<PathBuf>,
    platform: Platform,
    env: &Environment,
    probes: &Probes,
) -> Result<ResolvedNode, NodeError> {
    // Never for an explicit override: `CADRE_NODE` is an instruction, and its failures are fatal
    // rather than skipped, so a remembered path must not stand in for one.
    if env.cadre_node.as_deref().filter(|value| !value.is_empty()).is_none() {
        if let Some(path) = memo.clone() {
            match (probes.validate)(&path) {
                Some(found) if found.major >= MIN_NODE_MAJOR => {
                    return Ok(ResolvedNode { path, version: found.version, major: found.major });
                }
                _ => *memo = None,
            }
        }
    }
    let resolved = resolve_node(platform, env, probes)?;
    *memo = Some(resolved.path.clone());
    Ok(resolved)
}

/// §4.2 against the real machine. `state_dir` is where `runtime.json` lives; `None` when the state
/// root itself could not be worked out, which costs a cache hit and nothing else.
pub fn resolve_node_now(state_dir: Option<&Path>) -> Result<ResolvedNode, NodeError> {
    let probes = Probes {
        is_file: &|path| std::fs::metadata(path).map(|meta| meta.is_file()).unwrap_or(false),
        entries: &|dir| {
            std::fs::read_dir(dir)
                .map(|entries| {
                    entries
                        .filter_map(|entry| entry.ok())
                        .map(|entry| entry.file_name().to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default()
        },
        validate: &validate_node,
        recorded: state_dir.and_then(recorded_runtime_path),
    };
    // A poisoned lock means some earlier call panicked mid-resolution; the value behind it is a
    // path, so recovering it is strictly better than making every later spawn panic too.
    let mut memo = MEMO.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    resolve_cached(&mut memo, Platform::host(), &Environment::from_process(), &probes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn slash(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    /// A machine: which paths are files, what each directory contains, and what each Node answers.
    #[derive(Default)]
    struct Machine {
        files: Vec<String>,
        dirs: HashMap<String, Vec<String>>,
        versions: HashMap<String, &'static str>,
    }

    impl Machine {
        fn with_node(mut self, path: &str, version: &'static str) -> Self {
            self.files.push(path.replace('\\', "/"));
            self.versions.insert(path.replace('\\', "/"), version);
            self
        }

        /// A file that is not a Node: on `PATH`, but answers nothing.
        fn with_file(mut self, path: &str) -> Self {
            self.files.push(path.replace('\\', "/"));
            self
        }

        fn with_dir(mut self, dir: &str, entries: &[&str]) -> Self {
            self.dirs.insert(
                dir.replace('\\', "/"),
                entries.iter().map(|entry| (*entry).to_string()).collect(),
            );
            self
        }

        fn resolve(&self, platform: Platform, env: &Environment) -> Result<ResolvedNode, NodeError> {
            self.resolve_with(platform, env, None)
        }

        fn resolve_with(
            &self,
            platform: Platform,
            env: &Environment,
            recorded: Option<PathBuf>,
        ) -> Result<ResolvedNode, NodeError> {
            let probes = Probes {
                is_file: &|path| self.files.contains(&slash(path)),
                entries: &|dir| self.dirs.get(&slash(dir)).cloned().unwrap_or_default(),
                validate: &|path| {
                    self.versions.get(&slash(path)).and_then(|raw| parse_node_version(raw))
                },
                recorded,
            };
            resolve_node(platform, env, &probes)
        }
    }

    fn windows_env(path: &str) -> Environment {
        Environment {
            path: Some(path.to_string()),
            program_files: Some("C:\\Program Files".into()),
            local_app_data: Some("C:\\Users\\dev\\AppData\\Local".into()),
            home: Some(PathBuf::from("C:\\Users\\dev")),
            ..Environment::default()
        }
    }

    fn linux_env(path: &str) -> Environment {
        Environment {
            path: Some(path.to_string()),
            home: Some(PathBuf::from("/home/dev")),
            ..Environment::default()
        }
    }

    // ---- the two failures the app used to swallow ----------------------------------------------

    #[test]
    fn a_machine_with_no_node_is_refused_by_name_rather_than_spawned_blindly() {
        let err = Machine::default()
            .resolve(Platform::Windows, &windows_env("C:\\Windows\\System32"))
            .unwrap_err();

        assert_eq!(err.kind, NodeErrorKind::Missing);
        assert!(err.message.contains("Node.js 22"), "does not name the version: {}", err.message);
        assert!(err.hint.contains("CADRE_NODE"), "does not name the override: {}", err.hint);
        // The candidates it looked at, so the user can see *where* it looked.
        assert!(
            err.message.contains("C:/Program Files/nodejs/node.exe")
                || err.message.contains("C:\\Program Files\\nodejs\\node.exe"),
            "does not list what it tried: {}",
            err.message,
        );
    }

    #[test]
    fn a_node_below_the_gate_is_refused_instead_of_being_handed_the_engine() {
        let err = Machine::default()
            .with_node("C:\\Program Files\\nodejs\\node.exe", "v18.20.4")
            .resolve(Platform::Windows, &windows_env("C:\\Program Files\\nodejs"))
            .unwrap_err();

        assert_eq!(err.kind, NodeErrorKind::TooOld);
        assert!(err.message.contains("v18.20.4"), "does not name the version found: {}", err.message);
        assert!(err.message.contains("nodejs"), "does not name where it found it: {}", err.message);
        assert!(err.message.contains("22"), "does not name what is required: {}", err.message);
        assert_eq!(err.hint, NODE_TOO_OLD_HINT);
    }

    #[test]
    fn both_failures_reach_the_gui_as_the_error_shape_the_panel_renders() {
        for err in [
            NodeError::missing("nothing here".into()),
            NodeError::too_old(Path::new("/usr/bin/node"), &NodeVersion { version: "v18.20.4".into(), major: 18 }),
        ] {
            let parsed: serde_json::Value = serde_json::from_str(&err.to_json()).expect("valid JSON");
            let error = &parsed["error"];
            assert_eq!(error["kind"], err.kind.as_str());
            assert_eq!(error["message"], err.message);
            assert_eq!(error["hint"], err.hint);
            // `daemonStatusFromError` parses from the first `{` of the rejection text.
            assert!(err.to_json().starts_with('{'));
        }
        assert_eq!(NodeErrorKind::Missing.as_str(), "node-missing");
        assert_eq!(NodeErrorKind::TooOld.as_str(), "node-too-old");
    }

    // ---- §4.2's order --------------------------------------------------------------------------

    #[test]
    fn a_supported_node_further_down_path_beats_an_older_one_at_the_front() {
        let resolved = Machine::default()
            .with_node("C:\\old\\node.exe", "v18.20.4")
            .with_node("C:\\new\\node.exe", "v22.11.0")
            .resolve(Platform::Windows, &windows_env("C:\\old;C:\\new"))
            .unwrap();
        assert_eq!(slash(&resolved.path), "C:/new/node.exe");
        assert_eq!(resolved.major, 22);
        assert_eq!(resolved.version, "v22.11.0");
    }

    #[test]
    fn cadre_node_wins_over_everything_on_path() {
        let env = Environment {
            cadre_node: Some("C:\\pinned\\node.exe".into()),
            ..windows_env("C:\\new")
        };
        let resolved = Machine::default()
            .with_node("C:\\new\\node.exe", "v26.2.0")
            .with_node("C:\\pinned\\node.exe", "v24.0.0")
            .resolve(Platform::Windows, &env)
            .unwrap();
        assert_eq!(slash(&resolved.path), "C:/pinned/node.exe");
    }

    #[test]
    fn a_cadre_node_that_is_wrong_is_fatal_rather_than_skipped() {
        let machine = Machine::default().with_node("C:\\new\\node.exe", "v26.2.0");

        let relative = Environment { cadre_node: Some("node".into()), ..windows_env("C:\\new") };
        let err = machine.resolve(Platform::Windows, &relative).unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::Missing);
        assert!(err.message.contains("absolute"), "unexpected: {}", err.message);

        let silent = Environment { cadre_node: Some("C:\\gone\\node.exe".into()), ..windows_env("C:\\new") };
        let err = machine.resolve(Platform::Windows, &silent).unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::Missing);
        assert!(err.message.contains("--version"), "unexpected: {}", err.message);

        let old = Environment { cadre_node: Some("C:\\old\\node.exe".into()), ..windows_env("C:\\new") };
        let err = machine
            .with_node("C:\\old\\node.exe", "v20.9.0")
            .resolve(Platform::Windows, &old)
            .unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::TooOld);
        assert!(err.message.contains("v20.9.0"), "unexpected: {}", err.message);
    }

    #[test]
    fn an_empty_cadre_node_is_not_an_override() {
        let env = Environment { cadre_node: Some(String::new()), ..windows_env("C:\\new") };
        let resolved = Machine::default()
            .with_node("C:\\new\\node.exe", "v26.2.0")
            .resolve(Platform::Windows, &env)
            .unwrap();
        assert_eq!(slash(&resolved.path), "C:/new/node.exe");
    }

    #[test]
    fn the_recorded_runtime_is_tried_first_but_re_validated() {
        let machine = Machine::default()
            .with_node("C:\\nvm\\v26\\node.exe", "v26.2.0")
            .with_node("C:\\nvm\\shim\\node.exe", "v18.20.4");

        let fresh = machine
            .resolve_with(
                Platform::Windows,
                &windows_env("C:\\nvm\\v26"),
                Some(PathBuf::from("C:\\nvm\\v26\\node.exe")),
            )
            .unwrap();
        assert_eq!(slash(&fresh.path), "C:/nvm/v26/node.exe");

        // A stale record is a *cache*, not an instruction: it is discarded and the search continues.
        let stale = machine
            .resolve_with(
                Platform::Windows,
                &windows_env("C:\\nvm\\v26"),
                Some(PathBuf::from("C:\\nvm\\shim\\node.exe")),
            )
            .unwrap();
        assert_eq!(slash(&stale.path), "C:/nvm/v26/node.exe");
    }

    #[test]
    fn a_windows_cmd_shim_on_path_is_not_a_candidate() {
        // `CreateProcess` cannot run it, so a `node.cmd` beside no `node.exe` is no Node at all.
        let err = Machine::default()
            .with_file("C:\\shim\\node.cmd")
            .resolve(Platform::Windows, &windows_env("C:\\shim"))
            .unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::Missing);
    }

    #[test]
    fn a_volta_node_that_is_not_on_path_is_still_found() {
        let resolved = Machine::default()
            .with_dir("C:\\Users\\dev\\AppData\\Local\\Volta\\tools\\image\\node", &["20.11.0", "22.14.0"])
            .with_node(
                "C:\\Users\\dev\\AppData\\Local\\Volta\\tools\\image\\node\\22.14.0\\node.exe",
                "v22.14.0",
            )
            .resolve(Platform::Windows, &windows_env(""))
            .unwrap();
        assert_eq!(
            slash(&resolved.path),
            "C:/Users/dev/AppData/Local/Volta/tools/image/node/22.14.0/node.exe",
        );
    }

    #[test]
    fn an_nvs_node_two_directories_deep_is_still_found() {
        let resolved = Machine::default()
            .with_dir("C:\\Users\\dev\\AppData\\Local\\nvs\\node", &["24.3.0"])
            .with_dir("C:\\Users\\dev\\AppData\\Local\\nvs\\node\\24.3.0", &["x64"])
            .with_node("C:\\Users\\dev\\AppData\\Local\\nvs\\node\\24.3.0\\x64\\node.exe", "v24.3.0")
            .resolve(Platform::Windows, &windows_env(""))
            .unwrap();
        assert_eq!(slash(&resolved.path), "C:/Users/dev/AppData/Local/nvs/node/24.3.0/x64/node.exe");
    }

    #[test]
    fn an_nvm_install_is_searched_newest_first_not_alphabetically() {
        // Byte order would put `v9.11.2` above `v22.14.0`; §4.2's list is numeric-aware.
        let machine = Machine::default()
            .with_dir("/home/dev/.nvm/versions/node", &["v9.11.2", "v22.14.0", "v20.11.0"])
            .with_node("/home/dev/.nvm/versions/node/v22.14.0/bin/node", "v22.14.0")
            .with_node("/home/dev/.nvm/versions/node/v20.11.0/bin/node", "v20.11.0")
            .with_node("/home/dev/.nvm/versions/node/v9.11.2/bin/node", "v9.11.2");
        let resolved = machine.resolve(Platform::Linux, &linux_env("")).unwrap();
        assert_eq!(slash(&resolved.path), "/home/dev/.nvm/versions/node/v22.14.0/bin/node");

        // …and with every install below the gate, the one it names is the newest, not the first read.
        let old = Machine::default()
            .with_dir("/home/dev/.nvm/versions/node", &["v9.11.2", "v20.11.0"])
            .with_node("/home/dev/.nvm/versions/node/v20.11.0/bin/node", "v20.11.0")
            .with_node("/home/dev/.nvm/versions/node/v9.11.2/bin/node", "v9.11.2")
            .resolve(Platform::Linux, &linux_env(""))
            .unwrap_err();
        assert_eq!(old.kind, NodeErrorKind::TooOld);
        assert!(old.message.contains("v20.11.0"), "named the wrong install: {}", old.message);
    }

    #[test]
    fn an_fnm_install_is_found_on_linux_and_homebrew_on_macos() {
        let fnm = Machine::default()
            .with_dir("/home/dev/.local/share/fnm/node-versions", &["v26.2.0"])
            .with_node("/home/dev/.local/share/fnm/node-versions/v26.2.0/installation/bin/node", "v26.2.0")
            .resolve(Platform::Linux, &linux_env(""))
            .unwrap();
        assert_eq!(slash(&fnm.path), "/home/dev/.local/share/fnm/node-versions/v26.2.0/installation/bin/node");

        let brew = Machine::default()
            .with_node("/opt/homebrew/bin/node", "v24.1.0")
            .resolve(Platform::Macos, &Environment { home: Some(PathBuf::from("/Users/dev")), ..Environment::default() })
            .unwrap();
        assert_eq!(slash(&brew.path), "/opt/homebrew/bin/node");
    }

    #[test]
    fn a_path_entry_is_only_looked_at_once_however_it_is_written() {
        let machine = Machine::default().with_node("C:\\new\\node.exe", "v26.2.0");
        let resolved = machine
            .resolve(Platform::Windows, &windows_env("\"C:\\new\" ; C:\\new;;C:\\new"))
            .unwrap();
        assert_eq!(slash(&resolved.path), "C:/new/node.exe");

        // …and *looked at* means the filesystem too, not merely "not returned twice". A PATH with
        // the same unreadable network share on it three times must cost one probe, not three, and
        // returning early on the first hit would hide that.
        let looks = std::cell::Cell::new(0usize);
        let probes = Probes {
            is_file: &|_: &Path| {
                looks.set(looks.get() + 1);
                false
            },
            entries: &|_: &Path| Vec::new(),
            validate: &|_: &Path| None,
            recorded: None,
        };
        let env = Environment {
            path: Some("\\\\share\\bin;\\\\share\\bin;\\\\share\\bin".into()),
            ..Environment::default()
        };
        assert!(resolve_node(Platform::Windows, &env, &probes).is_err());
        assert_eq!(looks.get(), 1, "the same PATH entry was probed more than once");
    }

    // ---- the pieces ----------------------------------------------------------------------------

    #[test]
    fn parses_what_node_prints_and_refuses_what_it_does_not() {
        assert_eq!(
            parse_node_version("v26.2.0\n"),
            Some(NodeVersion { version: "v26.2.0".into(), major: 26 }),
        );
        assert_eq!(parse_node_version("  v22.11.0  ").unwrap().major, 22);
        assert_eq!(parse_node_version("v23.0.0-nightly20250101").unwrap().version, "v23.0.0");
        for refused in ["", "node", "22.11.0", "v22", "v22.11", "vx.y.z", "version v22.11.0"] {
            assert_eq!(parse_node_version(refused), None, "should not parse {refused:?}");
        }
    }

    #[test]
    fn reads_only_the_runtime_record_the_engine_would_also_accept() {
        let good = r#"{"schema":1,"path":"C:\\n\\node.exe","version":"v26.2.0","validatedAt":"2026-08-13T00:00:00.000Z"}"#;
        assert_eq!(recorded_path_from(good), Some(PathBuf::from("C:\\n\\node.exe")));

        for rejected in [
            "",
            "not json",
            r#"{"path":"/usr/bin/node","version":"v26.2.0","validatedAt":"x"}"#,
            r#"{"schema":2,"path":"/usr/bin/node","version":"v26.2.0","validatedAt":"x"}"#,
            r#"{"schema":1,"path":"","version":"v26.2.0","validatedAt":"x"}"#,
            r#"{"schema":1,"path":"/usr/bin/node","validatedAt":"x"}"#,
            r#"{"schema":1,"path":"/usr/bin/node","version":"v26.2.0"}"#,
        ] {
            assert_eq!(recorded_path_from(rejected), None, "should not accept {rejected:?}");
        }
    }

    #[test]
    fn absoluteness_is_judged_by_the_target_platforms_rules() {
        // The same answers `node:path`'s `isAbsolute` gives, which is what `engine.ts` uses: a
        // stricter rule here would let the app refuse a `CADRE_NODE` the CLI accepts.
        for absolute in [
            "C:\\node\\node.exe",
            "c:/node/node.exe",
            "\\\\host\\share\\node.exe",
            "\\node\\node.exe",
            "/node/node.exe",
        ] {
            assert!(is_absolute_on(Platform::Windows, absolute), "{absolute} is absolute on Windows");
        }
        for relative in ["", "node", "node.exe", ".\\node.exe", "C:node.exe", "C:"] {
            assert!(!is_absolute_on(Platform::Windows, relative), "{relative} is not absolute on Windows");
        }
        assert!(is_absolute_on(Platform::Linux, "/usr/bin/node"));
        assert!(!is_absolute_on(Platform::Linux, "usr/bin/node"));
        assert!(!is_absolute_on(Platform::Macos, "C:\\node.exe"));
    }

    /// The memo is what keeps the 10 s poll from re-walking a version manager's directory ten times
    /// a minute, and it must not become an assertion that the machine has not changed.
    #[test]
    fn the_remembered_runtime_is_re_probed_every_time_and_dropped_when_it_stops_answering() {
        let walks = std::cell::Cell::new(0usize);
        let node_is_there = std::cell::Cell::new(true);
        let probes = Probes {
            is_file: &|_: &Path| false,
            entries: &|dir: &Path| {
                if dir.to_string_lossy().replace('\\', "/").ends_with("Volta/tools/image/node") {
                    walks.set(walks.get() + 1);
                    vec!["26.2.0".to_string()]
                } else {
                    Vec::new()
                }
            },
            validate: &|path: &Path| {
                if node_is_there.get() && path.to_string_lossy().contains("26.2.0") {
                    parse_node_version("v26.2.0")
                } else {
                    None
                }
            },
            recorded: None,
        };
        let env = windows_env("");
        let mut memo = None;

        let first = resolve_cached(&mut memo, Platform::Windows, &env, &probes).unwrap();
        assert_eq!(first.version, "v26.2.0");
        assert_eq!(walks.get(), 1);

        // Second call: the remembered path answers, so nothing is searched again.
        let second = resolve_cached(&mut memo, Platform::Windows, &env, &probes).unwrap();
        assert_eq!(second.path, first.path);
        assert_eq!(walks.get(), 1, "a remembered runtime should not trigger the search again");

        // …but it *is* re-probed, so a runtime that goes away is noticed rather than spawned.
        node_is_there.set(false);
        let err = resolve_cached(&mut memo, Platform::Windows, &env, &probes).unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::Missing);
        assert_eq!(walks.get(), 2, "losing the remembered runtime should fall back to the search");
        assert_eq!(memo, None, "a runtime that stopped answering must not stay remembered");
    }

    #[test]
    fn an_explicit_cadre_node_is_never_served_from_the_memo() {
        let probes = Probes {
            is_file: &|_: &Path| true,
            entries: &|_: &Path| Vec::new(),
            validate: &|path: &Path| {
                parse_node_version(if path.to_string_lossy().contains("pinned") { "v18.0.0" } else { "v26.2.0" })
            },
            recorded: None,
        };
        let mut memo = None;
        let found = resolve_cached(&mut memo, Platform::Windows, &windows_env("C:\\new"), &probes).unwrap();
        assert_eq!(slash(&found.path), "C:/new/node.exe");

        // The override is an instruction, and its failures are fatal: a remembered path must not
        // quietly satisfy it.
        let pinned = Environment {
            cadre_node: Some("C:\\pinned\\node.exe".into()),
            ..windows_env("C:\\new")
        };
        let err = resolve_cached(&mut memo, Platform::Windows, &pinned, &probes).unwrap_err();
        assert_eq!(err.kind, NodeErrorKind::TooOld);
        assert!(err.message.contains("pinned"), "answered from the memo instead: {}", err.message);
    }

    #[test]
    fn a_major_too_large_for_the_parser_is_still_a_supported_node() {
        // `Number` on the TypeScript side, so overflow must not become "not a Node" here.
        assert_eq!(parse_node_version("v4294967296.0.0").unwrap().major, u32::MAX);
    }

    #[test]
    fn probing_something_that_is_not_a_node_answers_no_rather_than_panicking() {
        assert_eq!(validate_node(Path::new("definitely-not-a-node-cadre-test")), None);
    }

    /// The real machine, whichever it is. Both outcomes are asserted because a build host without
    /// Node is a legitimate one — what must never happen is a *third* outcome.
    #[test]
    fn resolving_against_this_machine_either_gates_or_explains() {
        match resolve_node_now(None) {
            Ok(resolved) => {
                assert!(resolved.major >= MIN_NODE_MAJOR, "gate let through {}", resolved.version);
                assert!(resolved.path.is_file(), "resolved a path that is not a file: {:?}", resolved.path);
            }
            Err(err) => {
                let parsed: serde_json::Value = serde_json::from_str(&err.to_json()).unwrap();
                assert!(matches!(
                    parsed["error"]["kind"].as_str(),
                    Some("node-missing") | Some("node-too-old"),
                ));
            }
        }
    }

    // ---- drift guards --------------------------------------------------------------------------

    /// The gate is written down in three places and the app is the only one that cannot be told it
    /// is wrong: `engines.node` describes the workspace, `MIN_NODE_MAJOR` gates the CLI's own
    /// spawns, and this crate gates the app's. A user reading "needs 22" from one and being refused
    /// by another is exactly the confusion this failure path exists to end.
    const ROOT_PACKAGE_JSON: &str = include_str!("../../../../package.json");
    const CLI_ENGINE_TS: &str = include_str!("../../../cli/src/daemon-control/engine.ts");
    const CLI_ERRORS_TS: &str = include_str!("../../../cli/src/daemon-control/errors.ts");

    #[test]
    fn min_node_major_matches_the_engines_field_and_the_cli_gate() {
        let package: serde_json::Value =
            serde_json::from_str(ROOT_PACKAGE_JSON).expect("the root package.json is valid JSON");
        let engines = package["engines"]["node"]
            .as_str()
            .expect("the root package.json declares engines.node");
        assert_eq!(
            engines,
            format!(">={MIN_NODE_MAJOR}"),
            "engines.node is `{engines}` but the app refuses anything below {MIN_NODE_MAJOR}",
        );

        let declared = CLI_ENGINE_TS
            .split_once("export const MIN_NODE_MAJOR = ")
            .expect("packages/cli/src/daemon-control/engine.ts declares MIN_NODE_MAJOR")
            .1
            .split(';')
            .next()
            .and_then(|value| value.trim().parse::<u32>().ok())
            .expect("MIN_NODE_MAJOR is a number");
        assert_eq!(
            declared, MIN_NODE_MAJOR,
            "the CLI gates at {declared} and the app at {MIN_NODE_MAJOR}, so one of them would \
             accept a runtime the other refuses",
        );
    }

    #[test]
    fn hints_match_the_engines_copy() {
        for (kind, hint) in
            [("node-missing", NODE_MISSING_HINT), ("node-too-old", NODE_TOO_OLD_HINT)]
        {
            let declared = ts_hint(kind);
            assert_eq!(
                declared, hint,
                "`{kind}` reads differently depending on which half of CADRE noticed",
            );
            assert!(
                hint.contains(&MIN_NODE_MAJOR.to_string()),
                "the `{kind}` hint does not name the version it requires: {hint}",
            );
        }
    }

    /// `"node-missing": "…"` out of `errors.ts`'s `HINTS` table, which is TypeScript, not data.
    fn ts_hint(kind: &str) -> String {
        let after = CLI_ERRORS_TS
            .split_once("const HINTS")
            .expect("packages/cli/src/daemon-control/errors.ts declares HINTS")
            .1
            .split_once(&format!("\"{kind}\": \""))
            .unwrap_or_else(|| panic!("HINTS has no `{kind}` entry"))
            .1;
        after.split('"').next().expect("the hint string is terminated").to_string()
    }
}
