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
    let candidate = resource_dir?.join(BUNDLED_ENGINE_ENTRY);
    exists(&candidate).then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::{resolve_engine_entry, state_dir_from, BUNDLED_ENGINE_ENTRY};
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
}
