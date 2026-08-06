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

fn home_dir() -> Option<PathBuf> {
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
