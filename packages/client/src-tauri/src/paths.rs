//! Dev-vs-bundled path resolution (bundled-daemon design §13.1) and the `cadre_paths` command.
//!
//! Both layouts must work: `pnpm tauri dev` for a contributor running their own `cadre up`, and the
//! installed app finding its packaged engine. The decision is `cfg!(debug_assertions)` — the same
//! flag `main.rs` already uses to pick `windows_subsystem` — and the path logic is a pure function
//! over `(exe_dir, resource_dir, exists)` so §13.3 can test it without a running app.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// What the webview is told about where things are. `isDev` is what makes the two `engine-missing`
/// messages in §13.1 differ: "run `pnpm -r build`" for a checkout, "reinstall CADRE" for an install.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paths {
    /// The directory holding the engine entry, or `null` when it could not be found.
    pub engine_dir: Option<String>,
    /// The engine script itself — what `CADRE_ENGINE` is set to for every spawn.
    pub engine_entry: Option<String>,
    /// The native CLI, when this installation has one. `null` in every shipping build today; the
    /// webview surfaces it so a contributor can see *which* implementation their clicks are driving.
    pub native_cli: Option<String>,
    pub state_dir: String,
    pub is_dev: bool,
}

/// §7.1: one state root, `CADRE_CONFIG_DIR ?? ~/.cadre` — the *same* directory a contributor's
/// `cadre up` uses, which is what makes adoption work with no configuration (§13.1).
///
/// Kept byte-for-byte equivalent to `defaultConfigDir()` in `packages/cli/src/pair.ts`; the two
/// disagreeing would mean the app reveals one folder and the daemon locks another.
pub fn state_dir_from(config_dir: Option<String>, home: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(dir) = config_dir.filter(|dir| !dir.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    home.map(|home| home.join(".cadre"))
        .ok_or_else(|| "no home directory and no CADRE_CONFIG_DIR".to_string())
}

pub fn state_dir() -> Result<PathBuf, String> {
    state_dir_from(std::env::var("CADRE_CONFIG_DIR").ok(), home_dir())
}

pub fn home_dir() -> Option<PathBuf> {
    // `USERPROFILE` on Windows, `HOME` elsewhere — the same pair Node's `os.homedir()` consults
    // first, so the two implementations agree on a machine where both are set.
    let primary = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var(primary)
        .ok()
        .or_else(|| std::env::var("HOME").ok())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Where the packaged engine sits inside the resource directory (§6). `bundle.resources` maps
/// `../../cli/dist-engine` → `engine`, and `resolveEngineEntry()` finds `cadre.js` beside itself.
///
/// That mapping is the other half of this constant, and for a while it existed *only* in this
/// sentence: `tauri.conf.json` carried no `resources` key, so an installer shipped an app whose
/// engine was nowhere on disk and which therefore did nothing. Nothing failed at build time. The
/// `bundle_resources_*` tests below now read `tauri.conf.json` and the engine's build config and
/// fail if the three ever disagree again.
pub const BUNDLED_ENGINE_ENTRY: &str = "engine/cadre.js";

/// The dev entry, relative to the repository root (§13.1). Built by `pnpm -r build`.
const DEV_ENGINE_ENTRY: [&str; 4] = ["packages", "cli", "dist", "bin.js"];

/// The packaged bundle, when a contributor has also run `pnpm --filter cadre build:engine`.
const DEV_BUNDLED_ENTRY: [&str; 4] = ["packages", "cli", "dist-engine", "cadre.js"];

/// The native CLI's binary name — `[[bin]] name = "cadre"` in `crates/cadre-cli/Cargo.toml`.
///
/// Distinct from the app's own binary (`cadre-desktop`), which is what makes the sidecar lookup
/// below safe: a bundled `cadre` beside the executable can never resolve to the GUI itself.
const NATIVE_CLI_STEM: &str = "cadre";

/// Where a contributor's `cargo build` leaves the native CLI, relative to the repository root.
///
/// `debug` is tried first for the same reason `dist/bin.js` beats `dist-engine/cadre.js`: it is what
/// an ordinary build produces (`cargo build`, and the `cargo test` CI runs), whereas `release` is a
/// packaging step nobody need run. The order is **unconditional** — a contributor holding both gets
/// `debug` even if `release` is newer. Freshness is deliberately not consulted: this resolver is
/// pure over an `exists` predicate so it stays testable without a filesystem, and a modification
/// time is exactly the kind of ambient state that would cost that.
const DEV_NATIVE_CLI_DIRS: [[&str; 3]; 2] =
    [["crates", "target", "debug"], ["crates", "target", "release"]];

/// Proves an ancestor really is the repository root before anything under it is run.
///
/// Without it the walk tests `<ancestor>/crates/target/debug/cadre` at *every* level up to the
/// drive root, so a `C:\crates\target\debug\cadre.exe` planted above the checkout would be executed
/// as though it were the project's own build. The workspace manifest has to sit beside the target
/// directory for that to be a real Cargo layout, which a decoy would have to reproduce wholesale.
const CRATES_MANIFEST: [&str; 2] = ["crates", "Cargo.toml"];

/// The native CLI, if this installation has one — `None` is the normal answer today.
///
/// The Rust port is **not packaged**: no installer ships it, so in a real install this returns
/// `None` and the caller falls back to `node <engine>`. It resolves in a checkout where the
/// contributor has run `cargo build`, which is what makes the two implementations differentially
/// testable through the same GUI. Adding a Tauri `externalBin` entry to bundle it is deliberately
/// *not* part of this change: Tauri fails the bundle when a declared sidecar is absent, so
/// declaring one would make packaging depend on a `cargo build` the packaging job does not run.
///
/// Pure over `(exe_dir, is_dev, resource_dir, exists)`, like [`resolve_engine_entry`], so the
/// dev-vs-bundled decision is testable with no filesystem and no app.
pub fn resolve_native_cli(
    exe_dir: &Path,
    is_dev: bool,
    resource_dir: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    // `.exe` on Windows, empty elsewhere — the suffix the same `cargo build` just wrote.
    let file = format!("{NATIVE_CLI_STEM}{}", std::env::consts::EXE_SUFFIX);
    if is_dev {
        // Walked upward rather than counted, for the reason `resolve_engine_entry` documents: the
        // app's own exe sits under `target/debug` or `target/debug/deps` depending on the build.
        for ancestor in exe_dir.ancestors() {
            let manifest = CRATES_MANIFEST
                .iter()
                .fold(ancestor.to_path_buf(), |path, part| path.join(part));
            // Checked before the binaries, so an ancestor that is not the repository root is
            // skipped rather than searched.
            if !exists(&manifest) {
                continue;
            }
            for dir in DEV_NATIVE_CLI_DIRS {
                let candidate = dir
                    .iter()
                    .fold(ancestor.to_path_buf(), |path, part| path.join(part))
                    .join(&file);
                if exists(&candidate) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }
    // Beside the executable first: that is where Tauri installs an `externalBin` sidecar. The
    // resource directory is checked second so a hand-placed binary works too.
    let beside = without_verbatim_prefix(exe_dir).join(&file);
    if exists(&beside) {
        return Some(beside);
    }
    let resource = without_verbatim_prefix(resource_dir?).join(&file);
    exists(&resource).then_some(resource)
}

/// Strip Windows' **verbatim** prefix (`\\?\`) from a path, leaving one `Command` can hand to Node.
///
/// This is not tidying. `AppHandle::path().resource_dir()` canonicalises, and on Windows a
/// canonicalised path comes back verbatim — `\\?\C:\Users\…\Gear Cadre`. Node cannot run a script
/// named that way: it parses `\\?\C:` as a UNC *host and share*, so
/// `node \\?\C:\…\engine\cadre.js` dies before it evaluates a byte, with
/// `EISDIR: illegal operation on a directory, lstat 'C:'` from `resolveMainPath`. Measured against
/// the installed 0.1.0 app: the same engine, the same Node, the same arguments, succeeds
/// (`cadre 0.1.0 …`) the moment the prefix is gone.
///
/// It is a **packaging-only** failure, which is why nothing caught it. A dev build resolves the
/// repository's own `dist/bin.js` by walking up from `target/`, never touches `resource_dir()` and
/// so never sees a verbatim path; only an installed app does, and until this file was exercised
/// through one, no test ran the engine the installer ships.
///
/// Only the two prefixes that *have* a plain equivalent are rewritten — `\\?\C:\…` → `C:\…` and
/// `\\?\UNC\server\share\…` → `\\server\share\…`. `\\?\Volume{…}` and device paths are returned
/// unchanged rather than mangled into something that names a different file, and so is `\\?\C:rel`,
/// which `Path` reports as an opaque `Prefix::Verbatim` rather than a disk.
///
/// **The two namespaces are not merely different spellings**, which is why `unrepresentable_in_win32`
/// exists. Win32 normalises a path before it reaches the filesystem — it trims trailing dots and
/// spaces from each component and maps reserved DOS device names (`CON`, `NUL`, `COM1`…) onto
/// devices — where the verbatim namespace passes the bytes through untouched. So a directory
/// genuinely named `install.` is `\\?\C:\install.` and *also* `C:\install`, two different places. A
/// path with such a component is therefore returned as it came: the app then reports no engine
/// found, which is a legible failure, rather than opening whatever `C:\install\engine\cadre.js`
/// happens to be — which would be an execution primitive for anyone able to create that sibling.
///
/// Trailing and repeated separators *are* dropped, because `components()` normalises them and
/// `C:\dir\` and `C:\dir` name the same directory in both namespaces.
///
/// The prefix exists to lift the 260-character `MAX_PATH` limit, so removing it costs that lift for
/// an install path long enough to need it. Accepted: a path Node cannot open at all is worth less
/// than a long one it can, and `%LOCALAPPDATA%\<product>` is nowhere near the limit.
///
/// Parsed through `Path::components()` rather than by string surgery, so a path that is not valid
/// UTF-16-to-UTF-8 round-trippable survives untouched instead of being rebuilt lossily.
pub fn without_verbatim_prefix(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return path.to_path_buf();
    };
    // What follows the prefix, with the root separator dropped: it is reintroduced by the roots
    // built below, and `PathBuf::push`ing an absolute component would otherwise replace them.
    let rest: Vec<Component> = components
        .filter(|component| !matches!(component, Component::RootDir))
        .collect();
    if rest.iter().any(unrepresentable_in_win32) {
        return path.to_path_buf();
    }
    let mut plain = match prefix.kind() {
        Prefix::VerbatimDisk(drive) => PathBuf::from(format!("{}:\\", drive as char)),
        Prefix::VerbatimUNC(server, share) => {
            let mut root = PathBuf::from(r"\\");
            root.push(server);
            root.push(share);
            root
        }
        _ => return path.to_path_buf(),
    };
    plain.extend(rest);
    plain
}

/// A path component the Win32 namespace would not deliver verbatim to the filesystem.
///
/// Two rules, both from Windows' own path normalisation: a trailing `.` or space is trimmed, and a
/// reserved DOS device name (with or without an extension, case-insensitively) is reinterpreted as
/// the device. Either makes `\\?\…\<component>` and `…\<component>` name different things, so
/// `without_verbatim_prefix` refuses to rewrite a path containing one.
fn unrepresentable_in_win32(component: &std::path::Component<'_>) -> bool {
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let Some(name) = component.as_os_str().to_str() else {
        // Not representable as UTF-8, so these rules cannot be evaluated. Refuse rather than guess.
        return true;
    };
    if name.ends_with('.') || name.ends_with(' ') {
        return true;
    }
    let stem = name.split('.').next().unwrap_or(name);
    RESERVED.iter().any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

/// §13.3: pure over `(exe_dir, is_dev, resource_dir, exists)`, so the dev-vs-bundled decision is
/// testable with no filesystem and no app.
///
/// In dev the executable lives somewhere under `target/` — `target/debug`, or `target/debug/deps`
/// when `cargo test` builds it — so the repository root is found by walking *up* and testing for the
/// engine rather than by counting `..` segments, which any change to the target layout would break.
/// `dist/bin.js` is preferred over `dist-engine/cadre.js` because `pnpm -r build` produces it and
/// `build:engine` is a packaging step a contributor need not run.
pub fn resolve_engine_entry(
    exe_dir: &Path,
    is_dev: bool,
    resource_dir: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if is_dev {
        for ancestor in exe_dir.ancestors() {
            for entry in [DEV_ENGINE_ENTRY, DEV_BUNDLED_ENTRY] {
                let candidate = entry.iter().fold(ancestor.to_path_buf(), |path, part| path.join(part));
                if exists(&candidate) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }
    // Normalised here rather than at the call site, because this is the one branch whose input is a
    // canonicalised path and the returned entry is what `cadre_exec` hands to Node as argv[1].
    let candidate = without_verbatim_prefix(resource_dir?).join(BUNDLED_ENGINE_ENTRY);
    exists(&candidate).then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::{
        resolve_engine_entry, resolve_native_cli, state_dir_from, without_verbatim_prefix,
        BUNDLED_ENGINE_ENTRY,
    };
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn only(present: &[&str]) -> impl Fn(&Path) -> bool {
        let present: Vec<String> = present
            .iter()
            .map(|path| path.replace('\\', "/"))
            .collect();
        move |path: &Path| present.contains(&path.to_string_lossy().replace('\\', "/"))
    }

    #[test]
    fn dev_finds_the_repo_build_by_walking_up_from_the_target_dir() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let exists = only(&["/repo/packages/cli/dist/bin.js"]);
        assert_eq!(
            resolve_engine_entry(exe_dir, true, None, &exists),
            Some(PathBuf::from("/repo/packages/cli/dist/bin.js")),
        );
    }

    #[test]
    fn dev_works_from_the_deps_dir_cargo_test_builds_into() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug/deps");
        let exists = only(&["/repo/packages/cli/dist/bin.js"]);
        assert!(resolve_engine_entry(exe_dir, true, None, &exists).is_some());
    }

    #[test]
    fn dev_prefers_the_library_build_over_the_packaged_bundle() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let exists = only(&[
            "/repo/packages/cli/dist/bin.js",
            "/repo/packages/cli/dist-engine/cadre.js",
        ]);
        assert_eq!(
            resolve_engine_entry(exe_dir, true, None, &exists),
            Some(PathBuf::from("/repo/packages/cli/dist/bin.js")),
        );
    }

    #[test]
    fn dev_falls_back_to_the_packaged_bundle() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let exists = only(&["/repo/packages/cli/dist-engine/cadre.js"]);
        assert_eq!(
            resolve_engine_entry(exe_dir, true, None, &exists),
            Some(PathBuf::from("/repo/packages/cli/dist-engine/cadre.js")),
        );
    }

    #[test]
    fn dev_reports_nothing_when_the_repo_was_never_built() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        assert_eq!(resolve_engine_entry(exe_dir, true, None, &only(&[])), None);
    }

    #[test]
    fn bundled_uses_the_resource_dir_and_never_the_repo_layout() {
        let exe_dir = Path::new("/Program Files/CADRE");
        let resource = PathBuf::from("/Program Files/CADRE/resources");
        let exists = only(&[
            "/Program Files/CADRE/resources/engine/cadre.js",
            // A repo build sitting next to an installed app must not be picked up.
            "/Program Files/CADRE/packages/cli/dist/bin.js",
        ]);
        assert_eq!(
            resolve_engine_entry(exe_dir, false, Some(&resource), &exists),
            Some(resource.join(BUNDLED_ENGINE_ENTRY)),
        );
    }

    /// The path an installed app actually gets from `resource_dir()`, and the one Node refuses.
    ///
    /// `\\?\` is only *parsed* as a prefix on Windows — everywhere else `Path` sees one opaque
    /// component — so these are `cfg(windows)`. CI runs `cargo test` on windows-latest precisely so
    /// that the Windows-only half of this file is not silently skipped.
    #[cfg(windows)]
    #[test]
    fn a_verbatim_drive_path_loses_the_prefix() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\Users\me\AppData\Local\Gear Cadre")),
            PathBuf::from(r"C:\Users\me\AppData\Local\Gear Cadre"),
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_verbatim_unc_path_becomes_an_ordinary_unc_path() {
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Gear Cadre")),
            PathBuf::from(r"\\server\share\Gear Cadre"),
        );
    }

    /// A GUID volume path has no drive-letter form, so rewriting it would name a different file (or
    /// nothing). Left alone deliberately.
    #[cfg(windows)]
    #[test]
    fn a_verbatim_volume_path_is_left_alone() {
        let guid = r"\\?\Volume{b75e2c83-0000-0000-0000-602f00000000}\Gear Cadre";
        assert_eq!(without_verbatim_prefix(Path::new(guid)), PathBuf::from(guid));
    }

    #[cfg(windows)]
    #[test]
    fn an_ordinary_path_is_returned_unchanged() {
        for path in [r"C:\Program Files\Gear Cadre", r"\\server\share\Gear Cadre", r"relative\dir"] {
            assert_eq!(without_verbatim_prefix(Path::new(path)), PathBuf::from(path));
        }
    }

    /// `\\?\C:rel` is drive-*relative*, and `Path` reports it as an opaque `Prefix::Verbatim` rather
    /// than a `VerbatimDisk` — so it takes the catch-all arm. Asserted because the alternative would
    /// be to invent a root it never had and turn a relative path into an absolute one.
    #[cfg(windows)]
    #[test]
    fn a_drive_relative_verbatim_path_is_not_rooted() {
        let relative = r"\\?\C:relative";
        assert_eq!(without_verbatim_prefix(Path::new(relative)), PathBuf::from(relative));
    }

    /// The namespaces disagree about these, so rewriting would name a different file. `install.` is
    /// the realistic one: Win32 trims the trailing dot, the verbatim namespace does not, so a
    /// rewrite would silently redirect the engine to `C:\install\engine\cadre.js` — a file anyone
    /// able to create that sibling directory controls.
    #[cfg(windows)]
    #[test]
    fn a_component_win32_would_reinterpret_blocks_the_rewrite() {
        for path in [
            r"\\?\C:\install.\engine",
            r"\\?\C:\install \engine",
            r"\\?\C:\CON\engine",
            r"\\?\C:\nul.txt\engine",
            r"\\?\UNC\server\share\aux\engine",
        ] {
            assert_eq!(
                without_verbatim_prefix(Path::new(path)),
                PathBuf::from(path),
                "{path} must not be rewritten: Win32 and verbatim disagree about what it names",
            );
        }
    }

    /// The guard must not be so eager that it refuses ordinary directories. `Context.` is caught
    /// (trailing dot), but `console`, `common` and a file called `connect.js` are not devices.
    #[cfg(windows)]
    #[test]
    fn the_guard_does_not_refuse_names_that_merely_look_reserved() {
        let path = r"\\?\C:\Users\me\console\common\connect.js";
        assert_eq!(
            without_verbatim_prefix(Path::new(path)),
            PathBuf::from(r"C:\Users\me\console\common\connect.js"),
        );
    }

    /// `components()` normalises trailing and doubled separators, and that is fine: both namespaces
    /// resolve `C:\dir\` and `C:\dir` to the same directory.
    #[cfg(windows)]
    #[test]
    fn redundant_separators_are_normalised_away() {
        assert_eq!(without_verbatim_prefix(Path::new(r"\\?\C:\dir\")), PathBuf::from(r"C:\dir"));
        assert_eq!(without_verbatim_prefix(Path::new(r"\\?\C:\")), PathBuf::from(r"C:\"));
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share")),
            PathBuf::from(r"\\server\share"),
        );
    }

    /// The whole point, stated where the engine entry is produced: what `cadre_exec` passes to Node
    /// must never carry the prefix, because Node cannot open a script named that way.
    #[cfg(windows)]
    #[test]
    fn the_bundled_entry_is_a_path_node_can_run() {
        let resource = PathBuf::from(r"\\?\C:\Users\me\AppData\Local\Gear Cadre");
        let plain = PathBuf::from(r"C:\Users\me\AppData\Local\Gear Cadre").join(BUNDLED_ENGINE_ENTRY);
        let exists = only(&[&plain.to_string_lossy()]);
        let entry = resolve_engine_entry(Path::new(r"C:\x"), false, Some(&resource), &exists);
        assert_eq!(entry, Some(plain));
        assert!(
            !entry.unwrap().to_string_lossy().starts_with(r"\\?\"),
            "a verbatim entry reaches Node as argv[1] and fails with EISDIR before the engine runs",
        );
    }

    #[test]
    fn bundled_reports_nothing_when_the_resource_is_missing() {
        let resource = PathBuf::from("/Applications/CADRE.app/Contents/Resources");
        assert_eq!(
            resolve_engine_entry(Path::new("/Applications"), false, Some(&resource), &only(&[])),
            None,
        );
        assert_eq!(
            resolve_engine_entry(Path::new("/Applications"), false, None, &only(&[])),
            None,
        );
    }

    /// The packaged engine is a three-way contract, and until this file's history caught up with
    /// it only two of the three were written down anywhere a compiler could see:
    ///
    /// 1. `packages/cli/tsup.bundle.config.ts` decides *what is built and where* — the `cadre`
    ///    entry emitted into `dist-engine`.
    /// 2. `tauri.conf.json`'s `bundle.resources` decides *where the installer puts it*.
    /// 3. `BUNDLED_ENGINE_ENTRY` decides *where the running app looks for it*.
    ///
    /// Every disagreement between them produces the same symptom — an installed app that starts,
    /// finds no engine and does nothing — and none of them produces a build error. So the three
    /// are read here and cross-checked, deriving each expectation from its neighbour rather than
    /// restating it, so that moving any one of them fails a test instead of shipping a dead app.
    const TAURI_CONF: &str = include_str!("../tauri.conf.json");
    const ENGINE_BUILD_CONFIG_FILE: &str = "tsup.bundle.config.ts";
    const ENGINE_BUILD_CONFIG: &str = include_str!("../../../cli/tsup.bundle.config.ts");

    /// The directory `BUNDLED_ENGINE_ENTRY` expects the engine to be unpacked into (`engine`), and
    /// the file it expects to find there (`cadre.js`).
    fn bundled_engine_dir_and_file() -> (String, String) {
        let entry = Path::new(BUNDLED_ENGINE_ENTRY);
        let dir = entry
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .expect("BUNDLED_ENGINE_ENTRY names a directory to unpack into")
            .to_string_lossy()
            .replace('\\', "/");
        let file = entry.file_name().expect("BUNDLED_ENGINE_ENTRY names a file");
        (dir, file.to_string_lossy().into_owned())
    }

    /// The directory the one `bundle.resources` entry that unpacks into the engine directory is
    /// bundled *from*. Panicking here is the drift being caught: no map, or no entry aimed at the
    /// place `BUNDLED_ENGINE_ENTRY` reads from, means an installed app with no engine.
    ///
    /// `resources` must be the **map** form. In the array form Tauri derives each target with
    /// `resource_relpath`, which rewrites `..` to `_up_`: `["../../cli/dist-engine"]` would unpack
    /// the engine to `_up_/_up_/cli/dist-engine/cadre.js` and the app would never look there.
    fn engine_resource_source() -> String {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let (engine_dir, _) = bundled_engine_dir_and_file();
        let resources = conf["bundle"]["resources"].as_object().unwrap_or_else(|| {
            panic!(
                "tauri.conf.json has no `bundle.resources` map, so an installer would ship no \
                 engine at all and the app would find nothing at `{BUNDLED_ENGINE_ENTRY}` in its \
                 resource directory. Expected the map form \
                 {{ \"../../cli/dist-engine\": \"{engine_dir}\" }}."
            )
        });
        let mut carrying_engine = resources
            .iter()
            .filter(|(_, target)| target.as_str() == Some(engine_dir.as_str()));
        let (source, _) = carrying_engine.next().unwrap_or_else(|| {
            panic!(
                "no `bundle.resources` entry unpacks into `{engine_dir}`, which is where \
                 BUNDLED_ENGINE_ENTRY (`{BUNDLED_ENGINE_ENTRY}`) makes the app look. Present \
                 targets: {:?}",
                resources.values().collect::<Vec<_>>()
            )
        });
        assert!(
            carrying_engine.next().is_none(),
            "two `bundle.resources` entries unpack into `{engine_dir}`; which one supplies \
             `{BUNDLED_ENGINE_ENTRY}` would depend on iteration order",
        );
        source.clone()
    }

    /// The engine's tsup config from `defineConfig(` onwards. That file's leading doc comment
    /// discusses the very keys read below, so the settings are looked for in the exported object
    /// rather than anywhere in the text.
    fn engine_build_config_body() -> &'static str {
        ENGINE_BUILD_CONFIG
            .split_once("defineConfig(")
            .expect("packages/cli/tsup.bundle.config.ts exports a defineConfig object")
            .1
    }

    /// `key: "value"` out of the engine's tsup config, which is TypeScript rather than data.
    fn engine_build_setting(key: &str) -> String {
        let after = engine_build_config_body()
            .split_once(&format!("{key}:"))
            .unwrap_or_else(|| panic!("packages/cli/tsup.bundle.config.ts no longer sets `{key}`"))
            .1;
        let quote = after
            .chars()
            .find(|c| *c == '"' || *c == '\'')
            .unwrap_or_else(|| panic!("`{key}` in packages/cli/tsup.bundle.config.ts is not a string"));
        after
            .split(quote)
            .nth(1)
            .unwrap_or_else(|| panic!("`{key}` in packages/cli/tsup.bundle.config.ts is unterminated"))
            .to_string()
    }

    #[test]
    fn bundle_resources_unpack_what_build_engine_produces_where_the_app_looks_for_it() {
        let source = engine_resource_source();
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let source_dir = manifest.join(&source);

        // Resource sources are resolved against this directory, and only relatively: Tauri's
        // `normalize()` strips the `C:` from an absolute Windows path, which then resolves against
        // whatever drive the bundler happens to be run from.
        assert!(
            !Path::new(&source).is_absolute() && !source.contains(':'),
            "`bundle.resources` source `{source}` must be relative to the directory holding \
             tauri.conf.json",
        );

        // The engine's own build config, not a second copy of these names.
        let out_dir = engine_build_setting("outDir");
        assert_eq!(
            source_dir.file_name().map(|name| name.to_string_lossy().into_owned()),
            Some(out_dir.clone()),
            "`bundle.resources` bundles `{source}`, but `build:engine` writes to `{out_dir}`",
        );

        // …and it is the CLI package's build config: `dist-engine` is not committed, so the only
        // thing on disk to anchor against is the package that produces it.
        let package_json = source_dir
            .parent()
            .expect("the engine output directory sits inside a package")
            .join("package.json");
        let package: serde_json::Value = fs::read_to_string(&package_json)
            .map_err(|err| err.to_string())
            .and_then(|text| serde_json::from_str(&text).map_err(|err| err.to_string()))
            .unwrap_or_else(|err| {
                panic!(
                    "`bundle.resources` maps `{source}`, which is not inside a package: {} is \
                     unreadable ({err})",
                    package_json.display(),
                )
            });
        let build_engine = package["scripts"]["build:engine"].as_str().unwrap_or_else(|| {
            panic!(
                "{} has no `build:engine` script, so nothing fills the directory \
                 `bundle.resources` ships",
                package_json.display(),
            )
        });
        assert!(
            build_engine.contains(ENGINE_BUILD_CONFIG_FILE),
            "`build:engine` (`{build_engine}`) no longer runs {ENGINE_BUILD_CONFIG_FILE}, which is \
             the config these assertions read",
        );

        // Packaging has to *run* that script: `tauri build` fills the resource directory through
        // `beforeBuildCommand` and nothing else does.
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let before_build = conf["build"]["beforeBuildCommand"].as_str().unwrap_or("");
        assert!(
            before_build.contains("build:engine"),
            "`beforeBuildCommand` (`{before_build}`) does not run `build:engine`, so \
             `tauri build` would bundle whatever happens to be in `{source}`",
        );

        // tsup names each output after its entry key, so the entry key is the engine's file stem.
        let (_, engine_file) = bundled_engine_dir_and_file();
        let stem = Path::new(&engine_file)
            .file_stem()
            .expect("the engine entry has a file name")
            .to_string_lossy()
            .into_owned();
        assert!(
            engine_build_config_body().contains(&format!("{stem}: \"src/bin.ts\"")),
            "the app opens `{engine_file}`, but packages/cli/{ENGINE_BUILD_CONFIG_FILE} has no \
             `{stem}` entry emitting it",
        );
    }

    /// The one claim the test above takes on trust: that Tauri's map form, given a *directory*
    /// source, unpacks that directory's contents under the target rather than beside it or as a
    /// single file. Proven against Tauri's own resolver rather than restated — with a stand-in tree
    /// shaped like `dist-engine`, since that directory is a build artifact and may not exist here,
    /// and with the target taken from `BUNDLED_ENGINE_ENTRY`, which the test above pins to the one
    /// in `tauri.conf.json`.
    #[test]
    fn tauris_resource_mapping_lands_the_engine_entry_at_the_bundled_path() {
        let (engine_dir, engine_file) = bundled_engine_dir_and_file();

        // Relative, and relative to the directory holding tauri.conf.json: that is how the bundler
        // resolves resource sources, and `tauri_utils`' own normalisation drops the `C:` from an
        // absolute Windows path, so an absolute source would not be found here at all. Cargo
        // already runs tests from the package root; setting it makes that a fact rather than an
        // assumption, and no other test in this crate reads the working directory. The process id
        // keeps two concurrent `cargo test` runs out of each other's tree.
        let scratch = Path::new("target").join(format!("bundle-resource-check-{}", std::process::id()));
        let stand_in = scratch.join("dist-engine");
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        std::env::set_current_dir(manifest).expect("cargo runs tests from the package root");
        let _ = fs::remove_dir_all(&scratch);
        let addon = stand_in.join("node_modules/node-datachannel/build/Release");
        fs::create_dir_all(&addon).expect("create the stand-in engine tree");
        for file in [stand_in.join(&engine_file), stand_in.join("version.json"), addon.join("x.node")] {
            fs::write(&file, "").expect("write the stand-in engine file");
        }

        let map = HashMap::from([(stand_in.to_string_lossy().into_owned(), engine_dir.clone())]);
        let unpacked: Vec<String> = tauri_utils::resources::ResourcePaths::from_map(&map, true)
            .iter()
            .map(|resource| {
                resource
                    .expect("the stand-in tree resolves")
                    .target()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();

        assert!(
            unpacked.contains(&BUNDLED_ENGINE_ENTRY.to_string()),
            "`bundle.resources` unpacks {unpacked:?}, which does not include the \
             `{BUNDLED_ENGINE_ENTRY}` the app opens",
        );
        assert!(
            unpacked.contains(&format!("{engine_dir}/node_modules/node-datachannel/build/Release/x.node")),
            "the native addons beside the engine lost their directory structure: {unpacked:?}",
        );
        // The app, run against exactly that layout, finds the engine.
        let resource_dir = PathBuf::from("/Applications/CADRE.app/Contents/Resources");
        let installed: Vec<String> = unpacked
            .iter()
            .map(|target| format!("/Applications/CADRE.app/Contents/Resources/{target}"))
            .collect();
        let exists = only(&installed.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(
            resolve_engine_entry(Path::new("/Applications"), false, Some(&resource_dir), &exists),
            Some(resource_dir.join(BUNDLED_ENGINE_ENTRY)),
        );

        let _ = fs::remove_dir_all(&scratch);
    }

    #[test]
    fn state_dir_prefers_cadre_config_dir_over_home() {
        assert_eq!(
            state_dir_from(Some("/tmp/cadre-test".into()), Some(PathBuf::from("/home/me"))).unwrap(),
            PathBuf::from("/tmp/cadre-test"),
        );
        assert_eq!(
            state_dir_from(Some(String::new()), Some(PathBuf::from("/home/me"))).unwrap(),
            PathBuf::from("/home/me/.cadre"),
        );
        assert_eq!(
            state_dir_from(None, Some(PathBuf::from("/home/me"))).unwrap(),
            PathBuf::from("/home/me/.cadre"),
        );
        assert!(state_dir_from(None, None).is_err());
    }

    /// The CLI as it lands on *this* platform — `cadre.exe` on Windows, `cadre` elsewhere. Built
    /// from the same constant the resolver uses, so these tests assert the resolution rather than
    /// re-asserting the suffix.
    fn native_at(dir: &str) -> String {
        format!("{dir}/cadre{}", std::env::consts::EXE_SUFFIX)
    }

    /// What marks `/repo` as the repository root, and therefore the only level the walk will search.
    const MANIFEST: &str = "/repo/crates/Cargo.toml";

    #[test]
    fn dev_finds_the_native_cli_by_walking_up_to_the_crates_target_dir() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let built = native_at("/repo/crates/target/debug");
        assert_eq!(
            resolve_native_cli(exe_dir, true, None, &only(&[MANIFEST, &built])),
            Some(PathBuf::from(&built)),
        );
    }

    #[test]
    fn dev_prefers_the_debug_build_a_plain_cargo_build_produces() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let debug = native_at("/repo/crates/target/debug");
        let release = native_at("/repo/crates/target/release");
        assert_eq!(
            resolve_native_cli(exe_dir, true, None, &only(&[MANIFEST, &debug, &release])),
            Some(PathBuf::from(&debug)),
        );
    }

    #[test]
    fn dev_falls_back_to_release_when_that_is_the_only_build() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let release = native_at("/repo/crates/target/release");
        assert_eq!(
            resolve_native_cli(exe_dir, true, None, &only(&[MANIFEST, &release])),
            Some(PathBuf::from(&release)),
        );
    }

    /// `ancestors()` runs to the drive root, so without the manifest check a binary planted in any
    /// directory *above* the checkout would be executed as though the project had built it. Here
    /// `/crates/target/debug/cadre` exists and `/repo`'s real build does not; the decoy must lose.
    #[test]
    fn a_binary_planted_above_the_checkout_is_not_run() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        let decoy = native_at("/crates/target/debug");
        assert_eq!(resolve_native_cli(exe_dir, true, None, &only(&[&decoy])), None);
        // Even with a manifest of its own at that level, the walk stops at the nearer root, so the
        // repository's own build is what runs.
        let ours = native_at("/repo/crates/target/debug");
        assert_eq!(
            resolve_native_cli(
                exe_dir,
                true,
                None,
                &only(&[MANIFEST, &ours, "/crates/Cargo.toml", &decoy]),
            ),
            Some(PathBuf::from(&ours)),
        );
    }

    /// The normal answer in a checkout where nobody has run `cargo build`, and what sends
    /// `cadre_exec` down the Node path.
    #[test]
    fn dev_without_a_cargo_build_resolves_nothing() {
        let exe_dir = Path::new("/repo/packages/client/src-tauri/target/debug");
        assert_eq!(resolve_native_cli(exe_dir, true, None, &only(&[])), None);
    }

    #[test]
    fn bundled_finds_the_sidecar_beside_the_executable() {
        let sidecar = native_at("/Applications/Gear Cadre.app/Contents/MacOS");
        assert_eq!(
            resolve_native_cli(
                Path::new("/Applications/Gear Cadre.app/Contents/MacOS"),
                false,
                None,
                &only(&[&sidecar]),
            ),
            Some(PathBuf::from(&sidecar)),
        );
    }

    #[test]
    fn bundled_falls_back_to_the_resource_dir() {
        let resource = PathBuf::from("/Applications/Gear Cadre.app/Contents/Resources");
        let placed = native_at("/Applications/Gear Cadre.app/Contents/Resources");
        assert_eq!(
            resolve_native_cli(Path::new("/app"), false, Some(&resource), &only(&[&placed])),
            Some(PathBuf::from(&placed)),
        );
    }

    /// What every shipping install answers today: the port is not packaged, so `cadre_exec` keeps
    /// running `node <engine>` and this change is inert there.
    #[test]
    fn bundled_without_a_packaged_cli_resolves_nothing() {
        let resource = PathBuf::from("/app/resources");
        assert_eq!(
            resolve_native_cli(Path::new("/app"), false, Some(&resource), &only(&[])),
            None,
        );
    }

    /// The hazard that makes the "beside the executable" lookup safe to have at all. The app binary
    /// is `cadre-desktop`, and a prefix match on `cadre` would resolve the GUI as its own CLI —
    /// `cadre_exec` would then spawn a second copy of the app on every status poll.
    #[test]
    fn the_apps_own_binary_is_never_mistaken_for_the_cli() {
        let app = format!("/app/cadre-desktop{}", std::env::consts::EXE_SUFFIX);
        assert_eq!(resolve_native_cli(Path::new("/app"), false, None, &only(&[&app])), None);
    }

    /// Windows canonicalisation returns `\\?\C:\…`, and a verbatim path is not one `Command` can
    /// spawn — the same defect `without_verbatim_prefix` exists to prevent for the engine entry.
    #[test]
    fn bundled_strips_the_windows_verbatim_prefix() {
        let resource = PathBuf::from(r"\\?\C:\Program Files\Gear Cadre\resources");
        let placed = native_at("C:/Program Files/Gear Cadre/resources");
        let resolved = resolve_native_cli(Path::new("/app"), false, Some(&resource), &only(&[&placed]))
            .expect("resolves once the verbatim prefix is stripped");
        assert!(
            !resolved.to_string_lossy().starts_with(r"\\?\"),
            "resolved path still carries the verbatim prefix: {}",
            resolved.display(),
        );
    }
}
