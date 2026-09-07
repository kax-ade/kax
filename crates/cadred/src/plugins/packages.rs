//! Where plugins come from: package directories, under two roots.
//!
//! A **package** is a directory with a `manifest.json` at its root and the files the manifest
//! names beside it (`frame/<contribution>.html`, `service/<entry>.mjs`, `icon.*`). The **bundled
//! root** is what the app ships (`CADRE_PLUGIN_ROOT`, or the checkout's `plugins/*/dist`); the
//! **installed root** is `<state_dir>/plugins/<id>/<version>/` (`crate::paths::plugins_dir`). One
//! loader reads both, so the seven bundled plugins exercise the same code as a download.
//!
//! An installed id **shadows** a bundled one whatever the versions: the person chose it. A
//! directory that fails to load is reported in the roster's `broken` list with its reason rather
//! than dropped, so a person can see why a plugin is missing and remove it.
//!
//! Spec: docs/superpowers/specs/2026-09-08-plugin-packages-design.md §2.1.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use cadre_protocol::generated::{
    MachinePluginBroken, PluginContribution, PluginIcon, PluginManifest, PluginServiceRuntime,
};

use crate::paths::InstalledPluginRecord;

/// The two places packages are read from.
///
/// `bundled` is `None` when nothing shipped beside this binary and no checkout is in reach -- a
/// bare `cadre` on a server, say -- and that is not an error: the installed root still loads, and
/// a roster with nothing in it is the truthful answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackageRoots {
    pub bundled: Option<PathBuf>,
    pub state_dir: PathBuf,
}

impl PackageRoots {
    /// The bundled root this process was started with, or the nearest one it can see.
    ///
    /// `CADRE_PLUGIN_ROOT` wins outright: the desktop app sets it to the `plugin-bundles/` it
    /// installed, and an explicit answer is not second-guessed. A daemon started directly (or
    /// before the desktop) does not inherit that environment, so the resources shipped beside this
    /// executable are tried next -- never another installed app's. Last, the checkout: the
    /// generalisation of `asset_studio::supervisor`'s walk-up from `crates/target/<profile>/cadre`
    /// and from the cwd, looking for the `plugins/` directory whose `frame-runtime/` marks it as
    /// the source tree's rather than some unrelated folder of the same name.
    #[must_use]
    pub fn discover(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            bundled: bundled_root(
                std::env::var_os("CADRE_PLUGIN_ROOT").map(PathBuf::from).as_deref(),
                &std::env::current_exe().unwrap_or_default(),
                &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            ),
            state_dir: state_dir.into(),
        }
    }
}

fn bundled_root(explicit: Option<&Path>, exe: &Path, cwd: &Path) -> Option<PathBuf> {
    if let Some(root) = explicit {
        return Some(root.to_path_buf());
    }
    if let Some(bin) = exe.parent() {
        for root in [bin.join("../Resources/plugin-bundles"), bin.join("plugin-bundles")] {
            if root.is_dir() {
                return Some(root);
            }
        }
    }
    exe.ancestors()
        .skip(1)
        .take(6)
        .chain(cwd.ancestors().take(3))
        .map(|root| root.join("plugins"))
        .find(|candidate| candidate.join("frame-runtime").is_dir())
}

/// What a Node service is launched as: the script, and the directory it runs in.
///
/// The cwd is the script's own directory rather than the package root so a service's relative
/// imports and any `node_modules` it was packed with resolve from where it lives, which is what
/// the checkout layout (`plugins/<id>/service.mjs`) gave the supervised children before packages.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceEntry {
    pub script: PathBuf,
    pub cwd: PathBuf,
}

/// One package that loaded: the manifest, where it is, and where it came from.
#[derive(Clone, Debug, PartialEq)]
pub struct LoadedPackage {
    pub manifest: PluginManifest,
    pub dir: PathBuf,
    /// A bundled package carries a synthesised record (`source: "bundled"`) so a consumer reads
    /// one shape whichever root it came from.
    pub installed: InstalledPluginRecord,
    /// The bundled version this installed package hides, when it hides one.
    pub shadowed: Option<String>,
}

impl LoadedPackage {
    /// The service contribution's script, when the package has one that names an entry.
    ///
    /// A `daemon` service may name an entry too (its compiled-in router supervises a Node child),
    /// so this is "the entry, if any" rather than "the node service's entry".
    #[must_use]
    pub fn service_entry(&self) -> Option<ServiceEntry> {
        self.manifest.contributions.iter().find_map(|contribution| match contribution {
            PluginContribution::PluginContributionService(service) => {
                let script = package_file(&self.dir, service.entry.as_deref()?);
                let cwd = script.parent().map_or_else(|| self.dir.clone(), Path::to_path_buf);
                Some(ServiceEntry { script, cwd })
            }
            _ => None,
        })
    }

    /// Every file a frame may be handed: the editor and widget documents, and the icon.
    ///
    /// Deliberately **not** the service script -- what `asset.read` serves is what the page shows,
    /// and the daemon-side code a service runs is not that.
    #[must_use]
    pub fn readable_paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = self.manifest.icon.map(icon_file_name).map(str::to_string).into_iter().collect();
        for contribution in &self.manifest.contributions {
            match contribution {
                PluginContribution::PluginContributionEditor(editor) => paths.push(editor.entry.clone()),
                PluginContribution::PluginContributionWidget(widget) => paths.push(widget.entry.clone()),
                PluginContribution::PluginContributionTheme(_) | PluginContribution::PluginContributionService(_) => {}
            }
        }
        paths
    }
}

/// Everything both roots hold, by id, plus every directory that refused to load.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Roster {
    pub packages: BTreeMap<String, LoadedPackage>,
    pub broken: Vec<MachinePluginBroken>,
}

/// Parse one `manifest.json` through the generated type.
///
/// # Errors
///
/// The file could not be read, or is not a `PluginManifest`. Both name the file, because the
/// sentence ends up beside a directory path in a `broken` entry and "expected `,` at line 3" on
/// its own does not say which file.
pub fn read_manifest(path: &Path) -> Result<PluginManifest, String> {
    let raw = std::fs::read_to_string(path).map_err(|err| format!("manifest.json could not be read: {err}"))?;
    serde_json::from_str(&raw).map_err(|err| format!("manifest.json is not a plugin manifest: {err}"))
}

/// The rules a parsed manifest still has to meet against the directory it sits in.
///
/// 1. A `node` service (the default when `runtime` is absent) names its `entry` and lists its
///    `methods`. This is the rule
///    `packages/protocol/src/plugins.ts::validatePluginManifest` states; it lives here as well
///    because the wire schema keeps both fields optional (a plain object, for the codegen's sake),
///    so the generated type cannot refuse a manifest that would leave the generic router with
///    nothing to launch or nothing to admit.
/// 2. Every file the manifest names exists, and is *inside* the package. A missing frame document
///    is the package's defect, found now rather than as a blank pane later; a path with `..` in it
///    would let a manifest name a file the daemon then serves from outside its directory.
///
/// # Errors
///
/// The first rule broken, as a sentence for the `broken` list.
pub fn validate_package(dir: &Path, manifest: &PluginManifest) -> Result<(), String> {
    let mut named: Vec<&str> = manifest.icon.map(icon_file_name).into_iter().collect();
    for (index, contribution) in manifest.contributions.iter().enumerate() {
        match contribution {
            PluginContribution::PluginContributionEditor(editor) => named.push(&editor.entry),
            PluginContribution::PluginContributionWidget(widget) => named.push(&widget.entry),
            PluginContribution::PluginContributionTheme(_) => {}
            PluginContribution::PluginContributionService(service) => {
                if matches!(service.runtime, None | Some(PluginServiceRuntime::Node)) {
                    let place = format!("contributions[{index}] ({})", service.id);
                    if service.entry.is_none() {
                        return Err(format!("{place}: a node service names its entry under service/"));
                    }
                    if service.methods.is_none() {
                        return Err(format!("{place}: a node service lists the methods the router may admit"));
                    }
                }
                if let Some(entry) = service.entry.as_deref() {
                    named.push(entry);
                }
            }
        }
    }
    for relative in named {
        if !stays_inside(relative) {
            return Err(format!("{relative} is not a path inside the package"));
        }
        if !package_file(dir, relative).is_file() {
            return Err(format!("{relative} is missing from the package"));
        }
    }
    Ok(())
}

/// Does `engines.cadre` admit this daemon?
///
/// # Errors
///
/// The range does not parse, or does not include `daemon`. The second names both sides, because
/// the person reading it is deciding whether to update the app or drop the package.
pub fn engine_admits(manifest: &PluginManifest, daemon: &semver::Version) -> Result<(), String> {
    let range = &manifest.engines.cadre;
    let requirement =
        semver::VersionReq::parse(range).map_err(|err| format!("engines.cadre {range:?} is not a semver range: {err}"))?;
    if requirement.matches(daemon) {
        Ok(())
    } else {
        Err(format!("needs CADRE {range} and this daemon is {daemon}"))
    }
}

/// The package directories under a bundled root, sorted.
///
/// Two layouts, told apart per child: the app ships `plugin-bundles/<id>/manifest.json`, while the
/// checkout has `plugins/<dir>/manifest.json` **and** the built package at `plugins/<dir>/dist/`.
/// `dist/` wins when it has a manifest, because the source directory's frame documents do not
/// exist until the plugin is built and the source manifest names them anyway. A child with a
/// manifest in neither place (`frame-runtime/`, say) is not a package and is skipped, not reported.
#[must_use]
pub fn bundled_package_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|child| child.is_dir())
        .filter_map(|child| {
            let dist = child.join("dist");
            if dist.join("manifest.json").is_file() {
                Some(dist)
            } else if child.join("manifest.json").is_file() {
                Some(child)
            } else {
                None
            }
        })
        .collect();
    dirs.sort();
    dirs
}

/// Read both roots into one roster.
///
/// The bundled root first, then `installed.json`, so an installed id lands on top of the bundled
/// one and records what it hid. An installed record whose directory holds a different id or
/// version than the index says is broken rather than trusted: the index is what the store will
/// remove by, and a mismatch means the two have already disagreed once. A broken installed
/// package leaves the bundled one it would have shadowed in place -- the person still has *a*
/// working copy, and the `broken` entry says why it is not the one they chose.
#[must_use]
pub fn load_roster(roots: &PackageRoots, daemon: &semver::Version) -> Roster {
    let mut roster = Roster::default();
    if let Some(bundled) = &roots.bundled {
        for dir in bundled_package_dirs(bundled) {
            match load_one(&dir, daemon) {
                Ok(manifest) => {
                    if let Some(first) = roster.packages.get(&manifest.id) {
                        // Two bundled directories claiming one id would make every by-id answer
                        // (enable, settings, a service call) ambiguous; the first keeps the name.
                        let reason = format!("id {:?} is already provided by {}", manifest.id, first.dir.display());
                        roster.broken.push(broken(&dir, reason));
                        continue;
                    }
                    let installed = bundled_record(&manifest);
                    roster.packages.insert(manifest.id.clone(), LoadedPackage { manifest, dir, installed, shadowed: None });
                }
                Err(reason) => roster.broken.push(broken(&dir, reason)),
            }
        }
    }
    for (id, record) in crate::paths::read_installed_plugins(&roots.state_dir).plugins {
        let dir = crate::paths::plugin_package_dir(&roots.state_dir, &id, &record.version);
        let loaded = load_one(&dir, daemon).and_then(|manifest| {
            if manifest.id == id && manifest.version == record.version {
                Ok(manifest)
            } else {
                Err(format!(
                    "installed.json says {id} {} but the package is {} {}",
                    record.version, manifest.id, manifest.version
                ))
            }
        });
        match loaded {
            Ok(manifest) => {
                let shadowed = roster.packages.get(&id).map(|bundled| bundled.manifest.version.clone());
                roster.packages.insert(id, LoadedPackage { manifest, dir, installed: record, shadowed });
            }
            Err(reason) => roster.broken.push(broken(&dir, reason)),
        }
    }
    roster
}

fn broken(dir: &Path, reason: String) -> MachinePluginBroken {
    MachinePluginBroken { directory: dir.display().to_string(), reason }
}

/// This build's own version, the one every `engines.cadre` is matched against.
#[must_use]
pub fn daemon_version() -> semver::Version {
    semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("CARGO_PKG_VERSION is a semver")
}

/// Everything one directory has to pass, in the order a person would want to hear about it:
/// unreadable, then built for another CADRE, then incomplete.
fn load_one(dir: &Path, daemon: &semver::Version) -> Result<PluginManifest, String> {
    let manifest = read_manifest(&dir.join("manifest.json"))?;
    engine_admits(&manifest, daemon)?;
    validate_package(dir, &manifest)?;
    Ok(manifest)
}

/// The record a bundled package reports as. `installed_at` is left empty because a bundled
/// package was not installed at a moment this loader knows; the store stamps what it shows.
fn bundled_record(manifest: &PluginManifest) -> InstalledPluginRecord {
    InstalledPluginRecord {
        version: manifest.version.clone(),
        source: "bundled".to_string(),
        url: None,
        sha256: None,
        installed_at: String::new(),
        platform: "any".to_string(),
    }
}

fn icon_file_name(icon: PluginIcon) -> &'static str {
    match icon {
        PluginIcon::IconPng => "icon.png",
        PluginIcon::IconSvg => "icon.svg",
    }
}

/// A manifest path is `/`-separated whatever the host; joined a segment at a time so the result
/// compares equal to a path built with the host separator.
fn package_file(dir: &Path, relative: &str) -> PathBuf {
    relative.split('/').fold(dir.to_path_buf(), |path, segment| path.join(segment))
}

/// Only plain segments: no root, no prefix, no `..`, no `.`.
fn stays_inside(relative: &str) -> bool {
    !relative.is_empty() && Path::new(relative).components().all(|component| matches!(component, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-packages-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A minimal editor package: manifest, icon, one frame document.
    fn write_package(dir: &Path, id: &str, version: &str, engines: &str, with_frame: bool) {
        std::fs::create_dir_all(dir.join("frame")).unwrap();
        std::fs::write(dir.join("manifest.json"), format!(r#"{{
            "id": "{id}", "name": "Pkg {id}", "version": "{version}", "engines": {{ "cadre": "{engines}" }},
            "icon": "icon.svg", "permissions": [],
            "contributions": [{{ "kind": "editor", "id": "{id}.editor", "title": "E", "entry": "frame/{id}.editor.html",
                "scope": {{ "min": "project", "max": "session" }} }}]
        }}"#)).unwrap();
        std::fs::write(dir.join("icon.svg"), "<svg/>").unwrap();
        if with_frame {
            std::fs::write(dir.join("frame").join(format!("{id}.editor.html")), "<html><script type=\"module\">1</script></html>").unwrap();
        }
    }

    fn version() -> semver::Version { semver::Version::parse("0.2.0").unwrap() }

    fn record(version: &str) -> crate::paths::InstalledPluginRecord {
        crate::paths::InstalledPluginRecord {
            version: version.into(), source: "path".into(), url: None, sha256: None,
            installed_at: "2026-09-08T00:00:00Z".into(), platform: "any".into(),
        }
    }

    #[test]
    fn bundled_and_installed_roots_are_both_loaded_and_installed_shadows_bundled() {
        let root = temp("shadow");
        let bundled = root.join("bundled");
        let state = root.join("state");
        write_package(&bundled.join("a"), "a", "1.0.0", ">=0.1.0", true);
        write_package(&bundled.join("b"), "b", "1.0.0", ">=0.1.0", true);
        write_package(&crate::paths::plugin_package_dir(&state, "a", "2.0.0"), "a", "2.0.0", ">=0.1.0", true);
        crate::paths::update_installed_plugins(&state, |index| { index.plugins.insert("a".into(), record("2.0.0")); true }).unwrap();

        let roster = load_roster(&PackageRoots { bundled: Some(bundled.clone()), state_dir: state.clone() }, &version());
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
        let a = roster.packages.get("a").unwrap();
        assert_eq!(a.manifest.version, "2.0.0");
        assert_eq!(a.installed.source, "path");
        assert_eq!(a.shadowed.as_deref(), Some("1.0.0"));
        assert_eq!(a.dir, crate::paths::plugin_package_dir(&state, "a", "2.0.0"));
        let b = roster.packages.get("b").unwrap();
        assert_eq!(b.installed.source, "bundled");
        assert!(b.shadowed.is_none());
        assert_eq!(b.dir, bundled.join("b"));
    }

    #[test]
    fn a_missing_named_file_a_bad_manifest_and_an_unmet_engine_are_reported_not_dropped() {
        let root = temp("broken");
        let bundled = root.join("bundled");
        write_package(&bundled.join("noframe"), "noframe", "1.0.0", ">=0.1.0", false);
        write_package(&bundled.join("future"), "future", "1.0.0", ">=9.0.0", true);
        std::fs::create_dir_all(bundled.join("garbage")).unwrap();
        std::fs::write(bundled.join("garbage").join("manifest.json"), "{ not json").unwrap();
        std::fs::create_dir_all(bundled.join("nomanifest")).unwrap();
        let roster = load_roster(&PackageRoots { bundled: Some(bundled.clone()), state_dir: root.join("state") }, &version());
        assert!(roster.packages.is_empty());
        let reasons: std::collections::BTreeMap<String, String> = roster.broken.iter()
            .map(|b| (Path::new(&b.directory).file_name().unwrap().to_string_lossy().into_owned(), b.reason.clone())).collect();
        assert!(reasons["noframe"].contains("frame/noframe.editor.html"), "{reasons:?}");
        assert!(reasons["future"].contains(">=9.0.0"), "{reasons:?}");
        assert!(reasons["garbage"].contains("manifest.json"), "{reasons:?}");
        assert!(!reasons.contains_key("nomanifest"), "a directory with no manifest is not a package and not an error");
    }

    #[test]
    fn a_node_service_needs_its_entry_file_and_its_method_list() {
        let root = temp("services");
        let bundled = root.join("bundled");
        let dir = bundled.join("svc");
        std::fs::create_dir_all(dir.join("service")).unwrap();
        let manifest = |runtime: &str, methods: &str| format!(r#"{{
            "id": "svc", "name": "S", "version": "1.0.0", "engines": {{ "cadre": "*" }}, "permissions": [],
            "contributions": [{{ "kind": "service", "id": "svc.service", "name": "S", "scope": {{ "min": "project", "max": "session" }},{runtime}
                "entry": "service/service.mjs"{methods} }}]
        }}"#);
        let methods = r#", "methods": [{ "name": "status", "access": "read" }]"#;
        std::fs::write(dir.join("manifest.json"), manifest(r#" "runtime": "node","#, methods)).unwrap();
        let roots = PackageRoots { bundled: Some(bundled.clone()), state_dir: root.join("state") };
        let missing = load_roster(&roots, &version());
        assert!(missing.broken[0].reason.contains("service/service.mjs"), "{:?}", missing.broken);
        std::fs::write(dir.join("service").join("service.mjs"), "").unwrap();
        let loaded = load_roster(&roots, &version());
        let entry = loaded.packages["svc"].service_entry().unwrap();
        assert_eq!(entry.script, dir.join("service").join("service.mjs"));
        assert_eq!(entry.cwd, dir.join("service"));
        // The wire schema cannot express "a node service needs entry and methods" (it is a plain object
        // for the codegen's sake); the loader is where that rule is enforced on the daemon.
        std::fs::write(dir.join("manifest.json"), manifest(r#" "runtime": "node","#, "")).unwrap();
        let no_methods = load_roster(&roots, &version());
        assert!(no_methods.packages.is_empty());
        assert!(no_methods.broken[0].reason.contains("methods"), "{:?}", no_methods.broken);
        // An absent `runtime` is a node service, so the same rule applies to it.
        std::fs::write(dir.join("manifest.json"), manifest("", "")).unwrap();
        let absent_runtime = load_roster(&roots, &version());
        assert!(absent_runtime.packages.is_empty());
        assert!(absent_runtime.broken[0].reason.contains("methods"), "{:?}", absent_runtime.broken);
        std::fs::write(dir.join("manifest.json"), manifest("", methods)).unwrap();
        assert!(load_roster(&roots, &version()).packages.contains_key("svc"));
        // A `daemon` service is bound to a router compiled into the daemon; it may name an entry
        // (a router that supervises a Node child) and needs no method list.
        std::fs::write(dir.join("manifest.json"), manifest(r#" "runtime": "daemon","#, "")).unwrap();
        let daemon = load_roster(&roots, &version());
        assert!(daemon.broken.is_empty(), "{:?}", daemon.broken);
        assert!(daemon.packages["svc"].service_entry().is_some());
    }

    /// What `asset.read` will serve is whatever `readable_paths` names, so a manifest that names a
    /// file above its own directory is a package reading the state dir -- refused on load, not at
    /// the moment of serving. And two bundled directories with one id are one id too many.
    #[test]
    fn a_path_outside_the_package_and_a_duplicate_bundled_id_are_both_refused() {
        let root = temp("escape");
        let bundled = root.join("bundled");
        std::fs::create_dir_all(bundled.join("escape")).unwrap();
        std::fs::write(bundled.join("escape").join("manifest.json"), r#"{
            "id": "escape", "name": "E", "version": "1.0.0", "engines": { "cadre": "*" }, "permissions": [],
            "contributions": [{ "kind": "editor", "id": "escape.editor", "title": "E", "entry": "../secret.html", "scope": { "min": "project", "max": "session" } }]
        }"#).unwrap();
        std::fs::write(bundled.join("secret.html"), "<html/>").unwrap();
        write_package(&bundled.join("twin-1"), "twin", "1.0.0", "*", true);
        write_package(&bundled.join("twin-2"), "twin", "1.0.0", "*", true);
        let roster = load_roster(&PackageRoots { bundled: Some(bundled.clone()), state_dir: root.join("state") }, &version());
        let reasons: std::collections::BTreeMap<String, String> = roster.broken.iter()
            .map(|b| (Path::new(&b.directory).file_name().unwrap().to_string_lossy().into_owned(), b.reason.clone())).collect();
        assert!(reasons["escape"].contains("../secret.html"), "{reasons:?}");
        assert!(reasons["twin-2"].contains("twin-1"), "{reasons:?}");
        assert_eq!(roster.packages.keys().collect::<Vec<_>>(), ["twin"]);
        assert_eq!(roster.packages["twin"].dir, bundled.join("twin-1"));
        assert_eq!(roster.packages["twin"].readable_paths(), ["icon.svg", "frame/twin.editor.html"]);
    }

    #[test]
    fn the_checkout_layout_prefers_dist_over_the_source_directory() {
        let root = temp("checkout");
        let plugins = root.join("plugins");
        write_package(&plugins.join("x"), "x", "1.0.0", "*", false);
        write_package(&plugins.join("x").join("dist"), "x", "1.0.0", "*", true);
        let dirs = bundled_package_dirs(&plugins);
        assert_eq!(dirs, vec![plugins.join("x").join("dist")]);
    }

    #[test]
    fn the_real_bundled_manifests_load_through_the_generated_type() {
        let plugins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
        let mut ids = Vec::new();
        for entry in std::fs::read_dir(&plugins).unwrap().flatten() {
            let manifest = entry.path().join("manifest.json");
            if !manifest.is_file() { continue; }
            let parsed = read_manifest(&manifest).unwrap_or_else(|e| panic!("{}: {e}", manifest.display()));
            ids.push(parsed.id);
        }
        ids.sort();
        assert_eq!(ids, ["3d-previewer", "asset-studio", "desktop-pet", "gear-zero-sync", "godot-play", "ui-studio", "zero-theme"]);
    }
}
