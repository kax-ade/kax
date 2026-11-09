//! Dev-vs-bundled path resolution (bundled-daemon design §13.1) and the `cadre_paths` command.
//!
//! Both layouts must work: `pnpm tauri dev` for a contributor running their own `cargo build`, and
//! the installed app finding its packaged `cadre` sidecar. The decision is `cfg!(debug_assertions)`
//! — the same flag `main.rs` already uses to pick `windows_subsystem` — and the path logic is a pure
//! function over `(exe_dir, resource_dir, exists)` so §13.3 can test it without a running app.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// What the webview is told about where things are. `isDev` is what makes the two `cli-missing`
/// messages in `main.rs` differ: "run `cargo build`" for a checkout, "reinstall CADRE" for an
/// install.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paths {
    /// The native CLI — the only executable this app runs. Non-null in every packaged build and in
    /// any checkout that has run `cargo build`; `null` means there is nothing to run at all, which
    /// `cadre_exec` reports rather than works around.
    pub native_cli: Option<String>,
    pub state_dir: String,
    pub is_dev: bool,
    /// The packaged plugin bundles (one package directory per bundled plugin under
    /// `plugin-bundles/`, each with its `manifest.json`), handed to the daemon as
    /// `CADRE_PLUGIN_ROOT`. `null` in dev, where the daemon reads the checkout's
    /// `plugins/*/dist` itself.
    ///
    /// No Node runtime rides with it: the daemon finds one on the machine, or the person chooses or
    /// downloads one from Settings (`crates/cadred/src/node_runtime.rs`). The 30 MB sidecar this
    /// used to pair with was the wrong shape as well as too large -- Node has to exist where the
    /// *daemon* runs, which is not always where the app is installed.
    pub plugin_root: Option<String>,
    /// The bundled Claude host's resource directory, handed to the daemon as `CADRE_CLAUDE_HOST`.
    /// `null` in dev (the daemon finds the checkout's `packages/claude-host/src/host.mjs` itself)
    /// and in a local build packed with `CADRE_BUNDLE_CLAUDE_HOST=0` — see
    /// [`resolve_claude_host_bundle`].
    pub claude_host: Option<String>,
    /// The bundled Anthropic sandbox runtime entry point, or `null` in dev where the checkout's
    /// `packages/claude-host/node_modules` is used.
    pub sandbox_runtime: Option<String>,
    /// The OS login name (`$USER`, or `$USERNAME` on Windows), which the app uses as the person's
    /// display name until they have one. `null` when neither is set.
    pub os_user: Option<String>,
}

/// The OS login name, trimmed, or `None` when the environment names nobody.
#[must_use]
pub fn os_user() -> Option<String> {
    first_named(["USER", "USERNAME"].map(|key| std::env::var(key).ok()))
}

/// The first value that names somebody: a blank `USER` falls through to `USERNAME`.
fn first_named<const N: usize>(values: [Option<String>; N]) -> Option<String> {
    values
        .into_iter()
        .flatten()
        .map(|name| name.trim().to_string())
        .find(|name| !name.is_empty())
}

#[cfg(test)]
mod os_user_tests {
    use super::first_named;

    #[test]
    fn a_blank_user_falls_through_to_username() {
        assert_eq!(
            first_named([Some(" ".into()), Some("alice".into())]),
            Some("alice".into())
        );
        assert_eq!(
            first_named([Some("liu".into()), Some("other".into())]),
            Some("liu".into())
        );
        assert_eq!(first_named([None, None]), None);
    }
}

/// §7.1: one state root, `CADRE_CONFIG_DIR ?? ~/.cadre` — the *same* directory a contributor's
/// `cadre up` uses, which is what makes adoption work with no configuration (§13.1).
///
/// Kept byte-for-byte equivalent to `default_config_dir()` in `crates/cadred/src/paths.rs`; the two
/// disagreeing would mean the app reveals one folder and the daemon locks another.
pub fn state_dir_from(
    config_dir: Option<String>,
    home: Option<PathBuf>,
) -> Result<PathBuf, String> {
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

/// The native CLI's binary name — `[[bin]] name = "cadre"` in `crates/cadre-cli/Cargo.toml`.
///
/// Distinct from the app's own binary (`cadre-desktop`), which is what makes the sidecar lookup
/// below safe: a bundled `cadre` beside the executable can never resolve to the GUI itself.
const NATIVE_CLI_STEM: &str = "cadre";

/// Where a contributor's `cargo build` leaves the native CLI, relative to the repository root.
///
/// `debug` is tried first because it is what an ordinary build produces (`cargo build`, and the
/// `cargo test` CI runs), whereas `release` is a packaging step a contributor need not run. The
/// order is **unconditional** — a contributor holding both gets
/// `debug` even if `release` is newer. Freshness is deliberately not consulted: this resolver is
/// pure over an `exists` predicate so it stays testable without a filesystem, and a modification
/// time is exactly the kind of ambient state that would cost that.
const DEV_NATIVE_CLI_DIRS: [[&str; 3]; 2] = [
    ["crates", "target", "debug"],
    ["crates", "target", "release"],
];

/// Proves an ancestor really is the repository root before anything under it is run.
///
/// Without it the walk tests `<ancestor>/crates/target/debug/cadre` at *every* level up to the
/// drive root, so a `C:\crates\target\debug\cadre.exe` planted above the checkout would be executed
/// as though it were the project's own build. The workspace manifest has to sit beside the target
/// directory for that to be a real Cargo layout, which a decoy would have to reproduce wholesale.
const CRATES_MANIFEST: [&str; 2] = ["crates", "Cargo.toml"];

/// The native CLI, if this installation has one — which it normally does, and must.
///
/// The Rust port **is** packaged: `bundle.externalBin` in `tauri.conf.json` declares
/// `binaries/cadre` as a Tauri sidecar, filled by `pnpm --filter @cadre/client build:sidecar` and
/// installed beside the app executable with the target triple stripped off — which is precisely the
/// first place the bundled branch below looks. `None` therefore means something went wrong with
/// packaging, or that this is a checkout where nobody has run `cargo build`. There is no longer a
/// Node engine behind it, so the caller reports that as a failure rather than taking a second path.
///
/// The cost of that declaration is the one the earlier, opt-in version of this function refused to
/// pay: `tauri-build` copies every declared sidecar on *every* cargo build and hard-errors on a
/// missing one, so `build.rs` now has to keep a placeholder in place for dev builds and fail a
/// release build that would ship it. That is where the loud failure lives; see `check_external_bin`.
///
/// Pure over `(exe_dir, is_dev, resource_dir, exists)`, so the dev-vs-bundled decision is testable
/// with no filesystem and no app (§13.3).
pub fn resolve_native_cli(
    exe_dir: &Path,
    is_dev: bool,
    resource_dir: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    // `.exe` on Windows, empty elsewhere — the suffix the same `cargo build` just wrote.
    let file = format!("{NATIVE_CLI_STEM}{}", std::env::consts::EXE_SUFFIX);
    if is_dev {
        // Walked upward rather than counted: the app's own exe sits under `target/debug` or
        // `target/debug/deps` depending on the build, and any change to the target layout would
        // break arithmetic over `..` segments.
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

/// Where the plugin bundles were installed, relative to the resource directory. One package
/// directory per bundled plugin sits under it (`scripts/pack-sidecar.mjs` copies each
/// `plugins/<dir>/dist/` there as `<id>/`), each holding that plugin's `manifest.json`, its frame
/// documents, its icon and -- for a service -- `service/` with its `node_modules`; the daemon reads
/// the manifests itself.
pub const PLUGIN_BUNDLES_DIR: &str = "plugin-bundles";

/// The bundled Claude host's own resource directory. See [`resolve_claude_host_bundle`].
pub const CLAUDE_HOST_DIR: &str = "claude-host";

/// The host script inside [`CLAUDE_HOST_DIR`], the path the daemon's `discover` looks for.
pub const CLAUDE_HOST_SCRIPT: &str = "host.mjs";
pub const SANDBOX_RUNTIME_DIR: &str = "sandbox-runtime";

/// The packaged plugin bundles: `<resources>/plugin-bundles`, when at least one package's
/// `manifest.json` is there -- which is what proves the directory is a real bundle rather than the
/// empty placeholder `build.rs` creates for a debug build. `None` in dev (the daemon reads the
/// checkout's `plugins/*/dist`) and when no package is present -- the daemon then reports the
/// plugins unavailable rather than running a checkout's copy from an installed app.
///
/// `has_manifest` is asked of the *root*, not of a list of ids: which plugins are bundled is decided
/// by what the packer copied, and a compiled roster here would be a second list to keep in step.
pub fn resolve_plugin_bundle(
    is_dev: bool,
    resource_dir: Option<&Path>,
    has_manifest: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if is_dev {
        return None;
    }
    let root = without_verbatim_prefix(resource_dir?).join(PLUGIN_BUNDLES_DIR);
    has_manifest(&root).then_some(root)
}

/// The bundled Claude host, or `None` when this build did not ship one.
///
/// **Its own resource directory, not `plugin-bundles/`.** Three reasons, and each is load-bearing:
/// `plugin-bundles/` is a third-party roster that `pack-sidecar.mjs` wipes and rebuilds from what
/// the plugin registry lists; the host is CADRE's own code and must not be replaceable by an
/// installed plugin id; and the host wants a non-empty check of its own on a release build.
///
/// **Every installer ships it.** Shipping the vendor's SDK inside an installer was a
/// redistribution decision — `@anthropic-ai/claude-agent-sdk` is (c) Anthropic PBC under its
/// Commercial Terms — and the owner approved it (#1366). The opt-in switch that stood in for the
/// decision is why 0.2.20 to 0.2.22 shipped without the host; it is now an opt-out
/// (`CADRE_BUNDLE_CLAUDE_HOST=0`) for local builds only. This still returns `None` when the file is
/// absent, so the daemon reports a missing host rather than being pointed at a directory that does
/// not hold one.
///
/// `is_dev` returns `None` for [`resolve_plugin_bundle`]'s reason: in a checkout the daemon finds
/// `packages/claude-host/src/host.mjs` itself and a stale bundle beside the binary would shadow it.
#[must_use]
pub fn resolve_claude_host_bundle(is_dev: bool, resource_dir: Option<&Path>) -> Option<PathBuf> {
    if is_dev {
        return None;
    }
    let root = without_verbatim_prefix(resource_dir?).join(CLAUDE_HOST_DIR);
    root.join(CLAUDE_HOST_SCRIPT).is_file().then_some(root)
}

/// The bundled sandbox runtime entry point. Its sibling `vendor/` directory is copied with it,
/// which is how the runtime finds the Windows `srt-win.exe` helper.
#[must_use]
pub fn resolve_sandbox_runtime(
    is_dev: bool,
    resource_dir: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let root = if is_dev {
        let relative = Path::new("packages")
            .join("claude-host")
            .join("node_modules")
            .join("@anthropic-ai")
            .join("sandbox-runtime")
            .join("dist")
            .join("cli.js");
        std::env::current_exe().ok().and_then(|exe| {
            exe.ancestors().find_map(|ancestor| {
                let candidate = ancestor.join(&relative);
                exists(&candidate).then_some(candidate)
            })
        })
    } else {
        resource_dir.map(|resource| {
            without_verbatim_prefix(resource)
                .join(SANDBOX_RUNTIME_DIR)
                .join("dist")
                .join("cli.js")
        })
    }?;
    exists(&root).then_some(root)
}

/// Whether any immediate child of `root` is a package: a directory with a `manifest.json` in it.
/// The predicate `main.rs` hands to [`resolve_plugin_bundle`]; an unreadable root is no bundle.
pub fn any_child_has_manifest(root: &Path) -> bool {
    std::fs::read_dir(root)
        .map(|entries| {
            entries
                .flatten()
                .any(|entry| entry.path().join("manifest.json").is_file())
        })
        .unwrap_or(false)
}

/// Strip Windows' **verbatim** prefix (`\\?\`) from a path, leaving one that can be spawned.
///
/// This is not tidying. `AppHandle::path().resource_dir()` canonicalises, and on Windows a
/// canonicalised path comes back verbatim — `\\?\C:\Users\…\Gear Cadre`. The prefix was first found
/// through the packaged engine, which Node could not run at all: it parses `\\?\C:` as a UNC *host
/// and share*, so `node \\?\C:\…\engine\cadre.js` died before it evaluated a byte, with
/// `EISDIR: illegal operation on a directory, lstat 'C:'` from `resolveMainPath`. Measured against
/// the installed 0.1.0 app: the same arguments succeeded (`cadre 0.1.0 …`) the moment the prefix was
/// gone. The engine is now retired and the sidecar has taken its place, which changes who is
/// mangled and not whether — `bundled_strips_the_windows_verbatim_prefix` holds the same line for
/// the `cadre` binary resolved out of the resource directory.
///
/// It is a **packaging-only** failure, which is why nothing caught it. A dev build resolves the
/// repository's own `crates/target/<profile>/cadre` by walking up from `target/`, never touches
/// `resource_dir()` and so never sees a verbatim path; only an installed app does.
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
/// path with such a component is therefore returned as it came: the app then reports no CLI found,
/// which is a legible failure, rather than running whatever `C:\install\cadre.exe` happens to be —
/// which would be an execution primitive for anyone able to create that sibling.
///
/// Trailing and repeated separators *are* dropped, because `components()` normalises them and
/// `C:\dir\` and `C:\dir` name the same directory in both namespaces.
///
/// The prefix exists to lift the 260-character `MAX_PATH` limit, so removing it costs that lift for
/// an install path long enough to need it. Accepted: a path that cannot be opened at all is worth
/// less than a long one that can, and `%LOCALAPPDATA%\<product>` is nowhere near the limit.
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
    RESERVED
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

#[cfg(test)]
mod tests {
    use super::{
        any_child_has_manifest, resolve_native_cli, resolve_plugin_bundle, resolve_sandbox_runtime,
        state_dir_from, DEV_NATIVE_CLI_DIRS, NATIVE_CLI_STEM,
    };
    // Only the `cfg(windows)` tests below call it: `\\?\` is a prefix on Windows alone.
    #[cfg(windows)]
    use super::without_verbatim_prefix;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn only(present: &[&str]) -> impl Fn(&Path) -> bool {
        let present: Vec<String> = present.iter().map(|path| path.replace('\\', "/")).collect();
        move |path: &Path| present.contains(&path.to_string_lossy().replace('\\', "/"))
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
        assert_eq!(
            without_verbatim_prefix(Path::new(guid)),
            PathBuf::from(guid)
        );
    }

    #[cfg(windows)]
    #[test]
    fn an_ordinary_path_is_returned_unchanged() {
        for path in [
            r"C:\Program Files\Gear Cadre",
            r"\\server\share\Gear Cadre",
            r"relative\dir",
        ] {
            assert_eq!(
                without_verbatim_prefix(Path::new(path)),
                PathBuf::from(path)
            );
        }
    }

    /// `\\?\C:rel` is drive-*relative*, and `Path` reports it as an opaque `Prefix::Verbatim` rather
    /// than a `VerbatimDisk` — so it takes the catch-all arm. Asserted because the alternative would
    /// be to invent a root it never had and turn a relative path into an absolute one.
    #[cfg(windows)]
    #[test]
    fn a_drive_relative_verbatim_path_is_not_rooted() {
        let relative = r"\\?\C:relative";
        assert_eq!(
            without_verbatim_prefix(Path::new(relative)),
            PathBuf::from(relative)
        );
    }

    /// The namespaces disagree about these, so rewriting would name a different file. `install.` is
    /// the realistic one: Win32 trims the trailing dot, the verbatim namespace does not, so a
    /// rewrite would silently redirect the app to `C:\install\cadre.exe` — a file anyone able to
    /// create that sibling directory controls.
    #[cfg(windows)]
    #[test]
    fn a_component_win32_would_reinterpret_blocks_the_rewrite() {
        for path in [
            r"\\?\C:\install.\resources",
            r"\\?\C:\install \resources",
            r"\\?\C:\CON\resources",
            r"\\?\C:\nul.txt\resources",
            r"\\?\UNC\server\share\aux\resources",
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
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\dir\")),
            PathBuf::from(r"C:\dir")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\C:\")),
            PathBuf::from(r"C:\")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share")),
            PathBuf::from(r"\\server\share"),
        );
    }

    #[test]
    fn state_dir_prefers_cadre_config_dir_over_home() {
        assert_eq!(
            state_dir_from(
                Some("/tmp/cadre-test".into()),
                Some(PathBuf::from("/home/me"))
            )
            .unwrap(),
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
        assert_eq!(
            resolve_native_cli(exe_dir, true, None, &only(&[&decoy])),
            None
        );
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

    /// What an installation whose sidecar did not make it answers: nothing, which `cadre_exec` now
    /// reports as `cli-missing` because there is no second implementation to fall back to.
    /// `build.rs` exists to keep this case out of a release build in the first place.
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
        assert_eq!(
            resolve_native_cli(Path::new("/app"), false, None, &only(&[&app])),
            None
        );
    }

    /// Windows canonicalisation returns `\\?\C:\…`, and a verbatim path is not one `Command` can
    /// spawn — the defect `without_verbatim_prefix` exists to prevent, first found through the
    /// packaged engine and now guarded here for the sidecar that replaced it.
    #[test]
    #[cfg(windows)]
    fn bundled_strips_the_windows_verbatim_prefix() {
        let resource = PathBuf::from(r"\\?\C:\Program Files\Gear Cadre\resources");
        let placed = native_at("C:/Program Files/Gear Cadre/resources");
        let resolved =
            resolve_native_cli(Path::new("/app"), false, Some(&resource), &only(&[&placed]))
                .expect("resolves once the verbatim prefix is stripped");
        assert!(
            !resolved.to_string_lossy().starts_with(r"\\?\"),
            "resolved path still carries the verbatim prefix: {}",
            resolved.display(),
        );
    }

    /// The packaged **CLI** is a three-way contract, and every party to it can move on its own:
    ///
    /// 1. `tauri.conf.json`'s `bundle.externalBin` decides *what is bundled, and under what name*;
    /// 2. `packages/client/scripts/pack-sidecar.mjs`, run from `beforeBuildCommand`, decides *what
    ///    fills that name* — and `src-tauri/build.rs` decides that a release build with nothing
    ///    there fails rather than ships;
    /// 3. `NATIVE_CLI_STEM` and the bundled branch of `resolve_native_cli` decide *where the running
    ///    app looks*.
    ///
    /// A break in any of them produces an installed app that starts and then does nothing — the
    /// exact symptom the retired engine's own version of this contract produced (#24) — and none of
    /// them produces a build error. So the three are read here and cross-checked, each expectation
    /// derived from its neighbour rather than restated.
    ///
    /// The engine had one escape from this: an app whose sidecar was missing quietly ran `node
    /// <engine>` instead, which was slower but worked. That escape is gone, so these guards are now
    /// the only thing between a packaging slip and an app with nothing to run.
    const TAURI_CONF: &str = include_str!("../tauri.conf.json");

    /// `TAURI_ENV_TARGET_TRIPLE` is `tauri-build`'s own `cargo:rustc-env` re-export of cargo's
    /// `TARGET`, which is the exact string the sidecar's file name has to carry.
    const TARGET_TRIPLE: &str = env!("TAURI_ENV_TARGET_TRIPLE");

    /// The `build:sidecar` script's entry point, named once for the two assertions that read it.
    const PACK_SIDECAR_SCRIPT: &str = "scripts/pack-sidecar.mjs";

    /// The one `bundle.externalBin` entry naming the native CLI, relative to the directory holding
    /// `tauri.conf.json`. Panicking here is the drift being caught: no entry means an installer that
    /// ships no `cadre` binary at all.
    fn external_bin_entry() -> String {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let declared = conf["bundle"]["externalBin"].as_array().unwrap_or_else(|| {
            panic!(
                "tauri.conf.json has no `bundle.externalBin`, so an installer would ship no \
                 `{NATIVE_CLI_STEM}` binary and the app would have nothing to run on any machine. \
                 Expected [\"binaries/{NATIVE_CLI_STEM}\"]."
            )
        });
        let named: Vec<&str> = declared
            .iter()
            .filter_map(|value| value.as_str())
            .filter(|entry| {
                Path::new(entry).file_name().and_then(|name| name.to_str()) == Some(NATIVE_CLI_STEM)
            })
            .collect();
        assert_eq!(
            named.len(),
            1,
            "expected exactly one `bundle.externalBin` entry named `{NATIVE_CLI_STEM}`, the name \
             `resolve_native_cli` looks for; found {declared:?}",
        );
        named[0].to_string()
    }

    /// Resource sources and sidecar paths are both resolved against the directory holding
    /// `tauri.conf.json`, and only relatively — `tauri_utils`' normalisation strips the `C:` from an
    /// absolute Windows path, which then resolves against whatever drive the bundler was run from.
    #[test]
    fn the_external_bin_entry_is_relative_to_the_config() {
        let entry = external_bin_entry();
        assert!(
            !Path::new(&entry).is_absolute() && !entry.contains(':'),
            "`bundle.externalBin` entry `{entry}` must be relative to the directory holding \
             tauri.conf.json",
        );
    }

    #[test]
    fn the_primary_window_matches_gear_zero_desktop_defaults() {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let window = conf["app"]["windows"]
            .as_array()
            .and_then(|windows| windows.iter().find(|window| window["label"] == "main"))
            .expect("tauri.conf.json declares a main window");

        assert_eq!(window["width"], 1440);
        assert_eq!(window["height"], 900);
        assert_eq!(window["minWidth"], 1080);
        assert_eq!(window["minHeight"], 680);
    }

    /// The claim the whole sidecar arrangement rests on, proven against Tauri's own naming rather
    /// than restated: a source file suffixed with the target triple installs beside the app
    /// executable with the suffix *stripped*, which is exactly the first place the bundled branch of
    /// `resolve_native_cli` looks.
    ///
    /// Both halves are derived. `external_binaries` is the function `tauri-build` calls to find the
    /// source, and the strip below is what its `copy_binaries` does to name the copy; feeding the
    /// result into the resolver closes the loop from `tauri.conf.json` to the running app.
    #[test]
    fn tauris_sidecar_naming_lands_the_cli_where_the_app_looks_for_it() {
        let entry = external_bin_entry();
        let named = tauri_utils::resources::external_binaries(
            std::slice::from_ref(&entry),
            TARGET_TRIPLE,
            &tauri_utils::platform::Target::current(),
        );
        let [source] = named.as_slice() else {
            panic!("one declared sidecar should name one source file, got {named:?}");
        };
        let installed = Path::new(source)
            .file_name()
            .expect("the sidecar source names a file")
            .to_string_lossy()
            .replace(&format!("-{TARGET_TRIPLE}"), "");
        assert_eq!(
            installed,
            format!("{NATIVE_CLI_STEM}{}", std::env::consts::EXE_SUFFIX),
            "`{source}` installs as `{installed}`, but `resolve_native_cli` looks beside the \
             executable for `{NATIVE_CLI_STEM}`",
        );

        // …and the app, given exactly that layout, finds it.
        let exe_dir = Path::new("/Applications/Gear Cadre");
        let sidecar = format!("/Applications/Gear Cadre/{installed}");
        assert_eq!(
            resolve_native_cli(exe_dir, false, None, &only(&[&sidecar])),
            Some(PathBuf::from(&sidecar)),
        );
    }

    /// Declaring the sidecar is not shipping it. `build.rs` leaves an **empty placeholder** in a dev
    /// build so `cargo test` works in a checkout that never built the CLI, which means packaging has
    /// to overwrite that placeholder with a real binary — and only `beforeBuildCommand` does.
    #[test]
    fn packaging_fills_the_sidecar_it_declares() {
        let entry = external_bin_entry();
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let before_build = conf["build"]["beforeBuildCommand"].as_str().unwrap_or("");
        assert!(
            before_build.contains("build:sidecar"),
            "`beforeBuildCommand` (`{before_build}`) does not run `build:sidecar`, so `tauri build` \
             would bundle whatever happens to be at `{entry}-<triple>` — in a fresh checkout, the \
             zero-byte placeholder build.rs leaves there",
        );

        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let client = manifest
            .parent()
            .expect("src-tauri sits inside the client package");
        let package_json = client.join("package.json");
        let package: serde_json::Value = fs::read_to_string(&package_json)
            .map_err(|err| err.to_string())
            .and_then(|text| serde_json::from_str(&text).map_err(|err| err.to_string()))
            .unwrap_or_else(|err| panic!("{} is unreadable ({err})", package_json.display()));
        let script = package["scripts"]["build:sidecar"]
            .as_str()
            .unwrap_or_else(|| {
                panic!(
                "{} has no `build:sidecar` script, so `beforeBuildCommand` names a command that \
                 does not exist",
                package_json.display(),
            )
            });
        assert!(
            script.contains(PACK_SIDECAR_SCRIPT),
            "`build:sidecar` (`{script}`) no longer runs {PACK_SIDECAR_SCRIPT}",
        );

        // And the script still names the config it derives its destination from, which is what keeps
        // this test from being a check on two copies of the same string.
        //
        // A **necessary** condition and not a sufficient one, stated plainly because the message a
        // failure prints should not claim more than the check makes: the two names surviving in a
        // comment while the code hardcodes a path would pass. It catches the rewrite that drops the
        // config read outright, which is the way this drifts in practice — proving the stronger
        // claim would mean running the packer from a Rust test, and it needs cargo and a Node.
        let source = fs::read_to_string(client.join(PACK_SIDECAR_SCRIPT)).unwrap_or_else(|err| {
            panic!("packages/client/{PACK_SIDECAR_SCRIPT} is unreadable ({err})")
        });
        assert!(
            source.contains("externalBin") && source.contains("tauri.conf.json"),
            "packages/client/{PACK_SIDECAR_SCRIPT} no longer so much as mentions \
             `bundle.externalBin` in `tauri.conf.json`, so it has certainly stopped deriving its \
             destination from the one place that decides it",
        );
    }

    // ---------------------------------------------------------------- the updater's packaging

    /// The NSIS hook that moves a running `cadre.exe` aside must be *named by the config* and must
    /// *exist on disk*.
    ///
    /// This is the same class of drift `bundle.externalBin` has a guard for, and it fails the same
    /// silent way: a hook the config has stopped naming is not an error, it is simply never run, and
    /// the consequence — an installer that dies with "Access is denied" partway through replacing
    /// `cadre.exe` — only appears on a machine that has a daemon running, which no CI job does. The
    /// installer workflow is Windows-only and manual-dispatch, so nothing else in the tree would
    /// notice for a release or two.
    #[test]
    fn the_installer_hook_is_named_by_the_config_and_exists() {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let hook = conf["bundle"]["windows"]["nsis"]["installerHooks"]
            .as_str()
            .unwrap_or_else(|| {
                panic!(
                "tauri.conf.json no longer sets `bundle.windows.nsis.installerHooks`, so nothing \
                 moves a running `{NATIVE_CLI_STEM}.exe` out of the way and a Windows update will \
                 fail to replace it while a daemon is running"
            )
            });
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(hook);
        assert!(
            path.is_file(),
            "`installerHooks` names {hook}, which does not exist at {path:?}"
        );

        // Naming a file that exists is not enough: an empty one would satisfy that and do nothing.
        // The rename is the entire purpose, so assert the hook still performs one.
        let source = fs::read_to_string(&path).expect("the installer hook is readable");
        assert!(
            source.contains("NSIS_HOOK_PREINSTALL"),
            "{hook} defines no pre-install hook, so nothing runs before files are written",
        );
        assert!(
            source.contains("Rename") && source.contains(&format!("{NATIVE_CLI_STEM}.exe")),
            "{hook} no longer renames `{NATIVE_CLI_STEM}.exe`, which is the one thing it exists to \
             do — Windows cannot overwrite a running executable",
        );

        // #750: uninstalling offers to run `cadre uninstall` — and must never do so on an upgrade,
        // silently, or with `--purge`, each of which would destroy running sessions or keys.
        let uninstall = source
            .split("!macro NSIS_HOOK_PREUNINSTALL")
            .nth(1)
            .and_then(|rest| rest.split("!macroend").next())
            .unwrap_or_else(|| panic!("{hook} defines no pre-uninstall hook"));
        assert!(
            uninstall.contains(&format!("{NATIVE_CLI_STEM}.exe\" uninstall'")),
            "{hook}'s pre-uninstall hook no longer offers `cadre uninstall`",
        );
        for guard in [
            "$UpdateMode <> 1",
            "$PassiveMode <> 1",
            "/SD IDNO",
            "MB_YESNO",
            "MB_DEFBUTTON2",
        ] {
            assert!(
                uninstall.contains(guard),
                "{hook}'s pre-uninstall hook lost `{guard}`"
            );
        }
        assert!(
            !uninstall.contains("uninstall --purge'"),
            "{hook} must never purge on its own"
        );
        assert!(
            !uninstall.contains("--yes"),
            "{hook} must never answer the purge prompt"
        );
    }

    /// **The committed config must carry no feed and no key.**
    ///
    /// Both arrive from the release workflow's environment (`update.rs`), and this file is what a
    /// fork builds from. A URL or key landing here by a well-meaning edit would point every fork's
    /// users at our update server — the boundary `CADRE_OFFICIAL_RELAY_URL` draws for sign-in, which
    /// is deliberately drawn in the workflow rather than in a committed file.
    #[test]
    fn the_committed_config_ships_no_update_feed() {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let updater = &conf["plugins"]["updater"];
        assert_eq!(
            updater["pubkey"].as_str(),
            Some(""),
            "a signing key is committed in tauri.conf.json; it belongs in the release workflow",
        );
        assert_eq!(
            updater["endpoints"].as_array().map(Vec::len),
            Some(0),
            "an update endpoint is committed in tauri.conf.json; it belongs in the release workflow",
        );
    }

    /// The dev branch against this checkout's real filesystem rather than a stand-in `exists`.
    ///
    /// The walk it performs is arithmetic over the *repository's* layout — up from
    /// `src-tauri/target/debug`, past `packages/client`, to the `crates/Cargo.toml` marker — and a
    /// hand-written `exists` set cannot be wrong about that layout the way the real one can.
    ///
    /// Both outcomes assert something: with `cargo build -p cadre-cli` run, the resolver must return
    /// that exact binary; without it, `None` rather than anything picked up on the way to the drive
    /// root. Only the first is a strong claim, so this test is worth as much as the tree it runs in.
    #[test]
    fn the_dev_walk_agrees_with_this_checkout() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo = manifest
            .ancestors()
            .nth(3)
            .expect("src-tauri sits three levels below the repository root");
        assert!(
            repo.join("crates").join("Cargo.toml").is_file(),
            "{} is not the repository root; the ancestor arithmetic in this test is stale",
            repo.display(),
        );
        let built: Option<PathBuf> = DEV_NATIVE_CLI_DIRS
            .iter()
            .map(|dir| {
                dir.iter()
                    .fold(repo.to_path_buf(), |path, part| path.join(part))
                    .join(format!("{NATIVE_CLI_STEM}{}", std::env::consts::EXE_SUFFIX))
            })
            .find(|path| path.is_file());
        assert_eq!(
            resolve_native_cli(
                &manifest.join("target").join("debug"),
                true,
                None,
                &|path| { path.is_file() }
            ),
            built,
            "the resolver and this checkout's `crates/target` disagree about the native CLI",
        );
    }

    // ---- the product version -------------------------------------------------------------------

    /// The Cargo workspace under `crates/`, read as text because this crate has no TOML parser and
    /// the two workspaces cannot see each other's manifests any other way.
    ///
    /// `include_str!` and not a runtime read: the file becomes an input to *this* crate's build, so
    /// editing the version there recompiles the test that checks it.
    const CRATES_WORKSPACE_MANIFEST: &str = include_str!("../../../../crates/Cargo.toml");

    /// `[workspace.package] version` out of a Cargo manifest.
    ///
    /// Hand-parsed — one key in one section — and every step **panics** rather than returning
    /// `None`. A guard that silently matches nothing is worse than no guard: it passes forever,
    /// including through the rename that broke it. Takes the text rather than reading the constant
    /// so the parser itself can be tested against a manifest built to fool it.
    ///
    /// It tracks the section it is inside rather than slicing at `"\n["`, which could not see a
    /// `[workspace.package]` on the manifest's first line, and it **refuses** a manifest containing
    /// a multiline string, whose contents can spell a section header the scan would believe. Those
    /// are the shapes a line-oriented scan gets wrong while still returning a plausible string; the
    /// refusal is loud, and the answer to it is a TOML parser, not a cleverer scan.
    fn workspace_package_version(manifest: &str) -> &str {
        assert!(
            !manifest.contains("\"\"\"") && !manifest.contains("'''"),
            "crates/Cargo.toml contains a multiline string, which this scan cannot tell from a \
             section header; parse the TOML properly instead of extending it",
        );
        let mut inside = false;
        let mut declared: Option<&str> = None;
        for line in manifest.lines() {
            let line = line.trim();
            if line.starts_with('[') {
                inside = line == "[workspace.package]";
                continue;
            }
            if !inside {
                continue;
            }
            let Some(value) = line.strip_prefix("version") else {
                continue;
            };
            let Some(value) = value.trim_start().strip_prefix('=') else {
                continue;
            };
            let value = value.trim();
            // Quoted, or it is not the literal this test thinks it is reading — a bare
            // `version = 1` or a trailing `# comment` fails here instead of comparing rubbish.
            let value = value
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .unwrap_or_else(|| panic!("`{value}` is not a quoted version string"));
            assert!(
                declared.is_none(),
                "`[workspace.package]` declares more than one `version`; a scan that took the \
                 first would report a number cargo may not use",
            );
            declared = Some(value);
        }
        declared.expect("`[workspace.package]` in crates/Cargo.toml declares a `version`")
    }

    /// The version `crates/` actually pins, which is what `cadre --version` prints.
    fn crates_workspace_version() -> &'static str {
        workspace_package_version(CRATES_WORKSPACE_MANIFEST)
    }

    /// The product version is declared in three files, and no two of those toolchains can read each
    /// other: `tauri.conf.json`'s `version` is what the bundler stamps on the installer and what
    /// `getVersion()` returns to Settings → About; this crate's `[package] version` is what cargo
    /// sees and what Tauri falls back to if the config ever loses its key; and
    /// `crates/Cargo.toml`'s `[workspace.package] version` is what every Rust crate inherits, which
    /// is what `cadre --version` and `daemon.info` report through `CADRE_VERSION`.
    ///
    /// The three used to be held together by `packages/cli/src/version.test.ts`. That package is
    /// deleted; the pair that survived moved here, and the third came back when `crates/` stopped
    /// reporting `0.0.0` (#179) — to this test rather than to a second one of its own, because two
    /// guards over overlapping sets are how a file ends up checked by neither.
    ///
    /// A drift is not cosmetic: the About box, the installer and the binary a bug report quotes
    /// would name different builds, and the report would point at the wrong code.
    #[test]
    fn the_product_version_is_the_same_in_every_file_that_declares_it() {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let declared = conf["version"]
            .as_str()
            .expect("tauri.conf.json declares a `version`");
        assert_eq!(
            declared,
            env!("CARGO_PKG_VERSION"),
            "tauri.conf.json says `{declared}` and src-tauri/Cargo.toml says `{}`; the installer \
             and the About box would name different builds",
            env!("CARGO_PKG_VERSION"),
        );
        assert_eq!(
            declared,
            crates_workspace_version(),
            "tauri.conf.json says `{declared}` and crates/Cargo.toml says `{}`; `cadre --version` \
             would name a different build from the app it ships with",
            crates_workspace_version(),
        );
    }

    /// The parser, against a manifest arranged to fool it — because the way a hand-written scan
    /// fails is by matching the wrong thing while still returning *a* string, and the guard above
    /// cannot tell that from agreement.
    ///
    /// The decoys are the ones `crates/Cargo.toml` actually contains: a `[workspace]` section
    /// before the one wanted, a commented-out version, and `[workspace.dependencies]` full of
    /// `version = "…"` pins after it.
    #[test]
    fn the_workspace_version_parser_reads_the_package_section_and_not_a_neighbour() {
        let manifest = concat!(
            "[workspace]\n",
            "resolver = \"2\"\n",
            "members = [\"cadre-*\"]\n",
            "\n",
            "[workspace.package]\n",
            "# version = \"9.9.9\"\n",
            "version = \"1.2.3\"\n",
            "edition = \"2021\"\n",
            "\n",
            "[workspace.dependencies]\n",
            "serde = { version = \"1\" }\n",
            "version = \"7.7.7\"\n",
        );
        assert_eq!(workspace_package_version(manifest), "1.2.3");
        // ...and the real file is parsed by the same code, so the guard above compared a version
        // rather than whatever the first `version =` line in the manifest happens to say.
        assert!(
            CRATES_WORKSPACE_MANIFEST.contains("[workspace.package]"),
            "crates/Cargo.toml is the file this test thinks it is",
        );
        // A manifest whose first line is the wanted section — no preceding newline to anchor on.
        assert_eq!(
            workspace_package_version("[workspace.package]\nversion = \"4.5.6\"\n"),
            "4.5.6",
        );
    }

    /// A multiline string can contain anything, including a line that reads exactly like a section
    /// header — so a line-oriented scan can be walked into quoting a **string's** version and
    /// reporting agreement while cargo reads a different number.
    ///
    /// The scan refuses that manifest instead of guessing at it. A drift guard that can be fooled
    /// into passing is worse than one that stops the build and asks for a real TOML parser.
    #[test]
    #[should_panic(expected = "multiline string")]
    fn a_multiline_string_that_impersonates_a_section_is_refused_rather_than_believed() {
        workspace_package_version(concat!(
            "[workspace.metadata.release]\n",
            "template = \"\"\"\n",
            "[workspace.package]\n",
            "version = \"9.9.9\"\n",
            "\"\"\"\n",
            "\n",
            "[workspace.package]\n",
            "version = \"1.2.3\"\n",
        ));
    }

    /// The shape `tauri build` can actually package on Windows, asserted here because the
    /// alternative is finding out from a failed release build.
    ///
    /// `tauri-bundler`'s `convert_version` rejects any pre-release identifier that is not a bare
    /// number, so `-preview.N` fails the Windows build outright; a numeric `-1` is accepted but
    /// becomes `0.1.0.1` in the installer while the About box still says `0.1.0-1`, which is two
    /// numbers for one build. Preview iterations bump the patch instead. `validate_wix_version`
    /// then caps the fields, which is where the bounds below come from.
    ///
    /// Carried over from the deleted `version.test.ts`, and it applies unchanged: it was always a
    /// constraint on the number the *bundler* stamps, which is the one still in `tauri.conf.json`.
    #[test]
    fn the_product_version_has_a_shape_the_windows_msi_bundler_will_accept() {
        let conf: serde_json::Value =
            serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON");
        let version = conf["version"]
            .as_str()
            .expect("tauri.conf.json declares a `version`");

        let fields: Vec<&str> = version.split('.').collect();
        let [major, minor, patch] = fields.as_slice() else {
            panic!(
                "`{version}` is not `major.minor.patch`; a pre-release or build-metadata suffix \
                 fails the Windows bundler outright",
            );
        };
        // Caps from `validate_wix_version`, and `u8`/`u16` are exactly those bounds. A field that
        // is not all digits — a `-1` suffix, a `+build` — fails to parse and is refused here.
        for (name, field) in [("major", major), ("minor", minor)] {
            field.parse::<u8>().unwrap_or_else(|_| {
                panic!("`{version}`'s {name} field `{field}` is not a number in 0..=255")
            });
        }
        patch.parse::<u16>().unwrap_or_else(|_| {
            panic!("`{version}`'s patch field `{patch}` is not a number in 0..=65535")
        });
        // `01.2.3` parses fine and is not semver at all; the bundler and cargo would disagree.
        for field in [major, minor, patch] {
            assert!(
                field.len() == 1 || !field.starts_with('0'),
                "`{version}` has a leading zero in `{field}`, which is not a valid semver field",
            );
        }
    }

    /// The bundle root is handed down when the predicate finds a package in it, and only then: the
    /// resolver asks about the *root* (so which plugins are bundled is the packer's decision, not a
    /// compiled list), never resolves in dev, and needs a resource directory to look under.
    #[test]
    fn the_plugin_bundle_needs_a_package_manifest_and_never_resolves_in_dev() {
        let resource = if cfg!(windows) {
            Path::new(r"C:\Program Files\Gear Cadre\resources")
        } else {
            Path::new("/Applications/Gear Cadre.app/Contents/Resources")
        };
        let root = resource.join("plugin-bundles");
        let root_text = root.to_string_lossy().into_owned();
        let asked = std::cell::RefCell::new(Vec::<PathBuf>::new());
        let has_manifest = |path: &Path| {
            asked.borrow_mut().push(path.to_path_buf());
            only(&[&root_text])(path)
        };
        assert_eq!(
            resolve_plugin_bundle(false, Some(resource), &has_manifest),
            Some(root.clone())
        );
        assert_eq!(
            asked.borrow().as_slice(),
            std::slice::from_ref(&root),
            "the predicate is asked of the bundle root"
        );
        assert_eq!(
            resolve_plugin_bundle(true, Some(resource), &has_manifest),
            None
        );
        assert_eq!(
            resolve_plugin_bundle(false, Some(resource), &only(&[])),
            None
        );
        assert_eq!(resolve_plugin_bundle(false, None, &has_manifest), None);
    }

    #[test]
    fn the_packaged_sandbox_runtime_resolves_inside_resources() {
        let resource = Path::new("resources");
        let entry = resource.join("sandbox-runtime").join("dist").join("cli.js");
        assert_eq!(
            resolve_sandbox_runtime(false, Some(resource), &only(&[&entry.to_string_lossy()])),
            Some(entry),
        );
        assert_eq!(resolve_sandbox_runtime(false, None, &only(&[])), None);
    }

    /// The real predicate against a real directory: a package is a child with a `manifest.json`; a
    /// child without one, a bare file, an empty root and a missing root are not.
    #[test]
    fn a_bundle_root_is_recognised_by_a_child_package_manifest() {
        let root =
            std::env::temp_dir().join(format!("cadre-plugin-bundles-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert!(
            !any_child_has_manifest(&root),
            "a missing root holds no package"
        );
        fs::create_dir_all(root.join("leftover")).unwrap();
        fs::write(root.join("manifest.json"), "{}").unwrap();
        assert!(
            !any_child_has_manifest(&root),
            "a manifest at the root itself is not a package"
        );
        fs::create_dir_all(root.join("cadre.asset-studio")).unwrap();
        fs::write(root.join("cadre.asset-studio").join("manifest.json"), "{}").unwrap();
        assert!(any_child_has_manifest(&root));
        fs::remove_dir_all(&root).unwrap();
    }
}
