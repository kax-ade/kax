//! Where plugins come from: package directories, under two roots.
//!
//! A **package** is a directory with a `manifest.json` at its root and the files the manifest
//! names beside it (`frame/<contribution>.html`, `service/<entry>.mjs`) plus an optional `icon.svg`
//! or `icon.png` at its root, which nothing declares and the loader probes for. The **bundled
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
    MachinePluginBroken, PluginContribution, PluginIconFile, PluginManifest, PluginServiceRuntime,
    PluginUnreadableReason, ProviderDriverKind, ProviderDriverRuntime,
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
    /// Whether the roster carries the built-in provider plugins (`cadre.claude`, `cadre.codex`,
    /// `cadre.gemini`), and the directory they are reported under. They load from the binary as
    /// `bundled` packages; nothing is read or written here. See [`super::builtin_providers`].
    ///
    /// Set by [`Self::discover`], so every daemon has them whatever shipped beside it. `None` in a
    /// test that builds its own roots, whose roster then holds exactly what the test put there.
    pub builtin: Option<PathBuf>,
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
        let state_dir = state_dir.into();
        Self {
            bundled: bundled_root(
                std::env::var_os("CADRE_PLUGIN_ROOT")
                    .map(PathBuf::from)
                    .as_deref(),
                &std::env::current_exe().unwrap_or_default(),
                &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            ),
            builtin: Some(crate::paths::builtin_plugins_dir(&state_dir)),
            state_dir,
        }
    }

    /// The roots a daemon has on a machine with nothing shipped beside it: no bundled root, and the
    /// built-in providers under `state_dir`. What [`Self::discover`] returns there, without the
    /// environment and executable it would otherwise read.
    #[cfg(test)]
    #[must_use]
    pub fn discover_for_tests(state_dir: &Path) -> Self {
        Self {
            bundled: None,
            builtin: Some(crate::paths::builtin_plugins_dir(state_dir)),
            state_dir: state_dir.to_path_buf(),
        }
    }
}

fn bundled_root(explicit: Option<&Path>, exe: &Path, cwd: &Path) -> Option<PathBuf> {
    if let Some(root) = explicit {
        return Some(root.to_path_buf());
    }
    if let Some(bin) = exe.parent() {
        for root in [
            bin.join("../Resources/plugin-bundles"),
            bin.join("plugin-bundles"),
        ] {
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
    /// The icon file **seen at the package root**, `icon.svg` before `icon.png`, or `None`.
    ///
    /// Discovered rather than declared. A manifest's `icon` is a glyph and a tone the client draws
    /// from art it bundles (`PluginIcon`); the file is a separate, optional thing that only exists
    /// if it is on disk, so a third-party manifest cannot claim one that is not — the daemon reports
    /// what it found, and `readable_paths` serves exactly that.
    pub icon_file: Option<PluginIconFile>,
}

/// Whether `entry` satisfies the `ProviderDriverEntry` grammar (`bin/<name>` with a single safe
/// filename segment).
#[must_use]
pub fn is_native_driver_entry(entry: &str) -> bool {
    let Some(name) = entry.strip_prefix("bin/") else {
        return false;
    };
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Resolve a manifest's native provider driver `entry` (`bin/<name>`) to the platform executable
/// path inside `dir` (appending `.exe` on Windows when absent).
#[must_use]
pub fn native_driver_path(dir: &Path, entry: &str) -> PathBuf {
    let mut path = package_file(dir, entry);
    if cfg!(windows) && !entry.ends_with(".exe") {
        let mut os = path.into_os_string();
        os.push(".exe");
        path = PathBuf::from(os);
    }
    path
}

/// Resolve and containment-check a native driver binary on disk, refusing missing files and
/// symlinks / reparse points whose canonical target escapes `dir`.
fn contained_native_driver_path(dir: &Path, entry: &str) -> Result<PathBuf, PackageRefusal> {
    if !is_native_driver_entry(entry) || !stays_inside(entry) {
        return Err(PackageRefusal::malformed(format!(
            "{entry:?} is not a valid native driver path under bin/"
        )));
    }
    let bin = native_driver_path(dir, entry);
    if !bin.is_file() {
        return Err(PackageRefusal::new(
            PluginUnreadableReason::MissingFile,
            format!("{entry} is missing from the package"),
        ));
    }
    let root = std::fs::canonicalize(dir).map_err(|err| {
        PackageRefusal::new(
            PluginUnreadableReason::Other,
            format!("package root could not be resolved: {err}"),
        )
    })?;
    let resolved = std::fs::canonicalize(&bin).map_err(|err| {
        PackageRefusal::new(
            PluginUnreadableReason::MissingFile,
            format!("{entry} could not be resolved: {err}"),
        )
    })?;
    if !resolved.starts_with(&root) {
        return Err(PackageRefusal::malformed(format!(
            "{entry} resolves outside the package"
        )));
    }
    Ok(resolved)
}

/// Whether `manifest` declares an `agentProvider` contribution with at least one enabled `native`
/// driver (carrying a standalone executable under `bin/`).
#[must_use]
pub fn has_native_agent_provider(manifest: &PluginManifest) -> bool {
    manifest
        .contributions
        .iter()
        .any(|contribution| match contribution {
            PluginContribution::PluginContributionAgentProvider(provider) => {
                provider.provider.drivers.iter().any(|driver| {
                    driver.enabled
                        && driver.runtime == Some(ProviderDriverRuntime::Native)
                        && driver.entry.is_some()
                })
            }
            _ => false,
        })
}

/// Whether `manifest` carries the canonical native `session` driver(s) required to shadow the
/// built-in provider plugin named by `manifest.id` (`cadre.claude`, `cadre.codex`, `cadre.gemini`).
#[must_use]
pub fn satisfies_builtin_native_provider(manifest: &PluginManifest) -> bool {
    let Some(vendor) = super::builtin_providers::builtin_vendor(&manifest.id) else {
        return false;
    };
    let expected_provider_id = cadre_protocol::binding::vendor_wire_name(vendor);
    let compiled = cadre_protocol::providers::descriptor(vendor);
    let required_drivers: Vec<&str> = compiled
        .drivers
        .iter()
        .filter(|d| {
            d.kind == cadre_protocol::providers::DriverKind::Session
                && d.enabled
                && d.runtime == Some(ProviderDriverRuntime::Native)
        })
        .map(|d| d.id)
        .collect();
    if required_drivers.is_empty() {
        return false;
    }
    manifest.contributions.iter().any(|contribution| {
        let PluginContribution::PluginContributionAgentProvider(provider) = contribution else {
            return false;
        };
        if provider.provider.provider_id != expected_provider_id {
            return false;
        }
        required_drivers.iter().all(|req_id| {
            provider.provider.drivers.iter().any(|driver| {
                driver.id == *req_id
                    && driver.kind == ProviderDriverKind::Session
                    && driver.enabled
                    && driver.runtime == Some(ProviderDriverRuntime::Native)
                    && driver.entry.as_deref().is_some_and(is_native_driver_entry)
            })
        })
    })
}

impl LoadedPackage {
    /// Resolve the on-disk executable for a `native` provider driver `driver_id`, if this package
    /// declares it and ships the binary file inside its directory (refusing symlinks escaping the
    /// package root).
    #[must_use]
    pub fn native_driver_executable(&self, driver_id: &str) -> Option<PathBuf> {
        let entry = self
            .manifest
            .contributions
            .iter()
            .find_map(|contribution| {
                let PluginContribution::PluginContributionAgentProvider(provider) = contribution
                else {
                    return None;
                };
                provider.provider.drivers.iter().find_map(|driver| {
                    (driver.id == driver_id
                        && driver.enabled
                        && driver.runtime == Some(ProviderDriverRuntime::Native))
                    .then_some(driver.entry.as_deref())
                    .flatten()
                })
            })?;
        contained_native_driver_path(&self.dir, entry).ok()
    }

    /// A package with a bundled record and no icon, for tests that build a roster by hand.
    #[cfg(test)]
    #[must_use]
    pub fn for_tests(manifest: PluginManifest, dir: PathBuf) -> Self {
        Self {
            installed: bundled_record(&manifest),
            manifest,
            dir,
            shadowed: None,
            icon_file: None,
        }
    }

    /// The native service contribution's `(package_dir, entry)` when the package declares a
    /// `runtime: "native"` service.
    #[must_use]
    pub fn native_service_entry(&self) -> Option<(PathBuf, String)> {
        self.manifest
            .contributions
            .iter()
            .find_map(|contribution| match contribution {
                PluginContribution::PluginContributionService(service)
                    if service.runtime == Some(PluginServiceRuntime::Native) =>
                {
                    let entry = service.entry.clone()?;
                    Some((self.dir.clone(), entry))
                }
                _ => None,
            })
    }

    /// The service contribution's script, when the package has one that names an entry.
    ///
    /// A `daemon` service may name an entry too (its compiled-in router supervises a Node child),
    /// so this is "the entry, if any" rather than "the node service's entry".
    #[must_use]
    pub fn service_entry(&self) -> Option<ServiceEntry> {
        self.manifest
            .contributions
            .iter()
            .find_map(|contribution| match contribution {
                PluginContribution::PluginContributionService(service) => {
                    let script = package_file(&self.dir, service.entry.as_deref()?);
                    let cwd = script
                        .parent()
                        .map_or_else(|| self.dir.clone(), Path::to_path_buf);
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
        let mut paths: Vec<String> = self
            .icon_file
            .map(icon_file_name)
            .map(str::to_string)
            .into_iter()
            .collect();
        for contribution in &self.manifest.contributions {
            match contribution {
                PluginContribution::PluginContributionEditor(editor) => {
                    paths.push(editor.entry.clone())
                }
                PluginContribution::PluginContributionWidget(widget) => {
                    paths.push(widget.entry.clone())
                }
                // A panel section and a panel view are frames too, so their documents are as
                // readable as an editor's -- `asset.read` is what the host hands a frame, and a
                // section whose document this refused would be a section that never loads.
                PluginContribution::PluginContributionPanelSection(section) => {
                    paths.push(section.entry.clone())
                }
                PluginContribution::PluginContributionPanelView(view) => {
                    paths.push(view.entry.clone())
                }
                PluginContribution::PluginContributionTheme(_)
                | PluginContribution::PluginContributionService(_)
                | PluginContribution::PluginContributionExtensionPoint(_)
                | PluginContribution::PluginContributionExtension(_)
                | PluginContribution::PluginContributionAgentProvider(_) => {}
            }
        }
        paths
    }
}

/// Everything both roots hold, by id, plus every directory that refused to load.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Roster {
    pub packages: BTreeMap<String, LoadedPackage>,
    /// Each entry's `directory` is **root-relative** and `/`-joined -- see [`broken`]. `packages`
    /// carries real absolute paths because the daemon opens files with them; this list is only ever
    /// read out loud, so it carries names instead.
    pub broken: Vec<MachinePluginBroken>,
}

/// The most a `manifest.json` may be. The seven bundled ones are under 4 KiB; a manifest is a
/// description, and one a thousand times that size is not a manifest but a file the loader would
/// otherwise read whole and hand to the JSON parser -- from a package directory the daemon did not
/// write (an explicit `CADRE_PLUGIN_ROOT`, or plan 2's unpacked archive).
pub const MANIFEST_MAX_BYTES: u64 = 1024 * 1024;

/// Parse one `manifest.json` through the generated type.
///
/// # Errors
///
/// The file could not be read, is over [`MANIFEST_MAX_BYTES`], or is not a `PluginManifest`. All
/// name the file, because the sentence ends up beside a directory path in a `broken` entry and
/// "expected `,` at line 3" on its own does not say which file.
pub fn read_manifest(path: &Path) -> Result<PluginManifest, String> {
    use std::io::Read as _;
    let could_not = |err: std::io::Error| format!("manifest.json could not be read: {err}");
    let file = std::fs::File::open(path).map_err(could_not)?;
    // The size from the open handle, then a read bounded at the cap plus one byte: the file checked
    // is the file read, and a length that grows under the handle still cannot exceed the bound.
    if file.metadata().map_err(could_not)?.len() > MANIFEST_MAX_BYTES {
        return Err(format!(
            "manifest.json is larger than {MANIFEST_MAX_BYTES} bytes"
        ));
    }
    let mut raw = String::new();
    file.take(MANIFEST_MAX_BYTES + 1)
        .read_to_string(&mut raw)
        .map_err(could_not)?;
    if raw.len() as u64 > MANIFEST_MAX_BYTES {
        return Err(format!(
            "manifest.json is larger than {MANIFEST_MAX_BYTES} bytes"
        ));
    }
    serde_json::from_str(&raw)
        .map_err(|err| format!("manifest.json is not a plugin manifest: {err}"))
}

/// The rules a parsed manifest still has to meet against the directory it sits in.
///
/// 0. The `id` is one plain name in the Zod grammar (`PluginId`: lower-case, digits, `-`, at most
///    one `.`). The generated type carries it as a bare `String`, and the id becomes a **path
///    segment** on this side -- `<state_dir>/<id>.json` for its settings and secrets,
///    `<state_dir>/plugins/<id>/` for an install -- so an id the schema would refuse is refused
///    here before it can name a file outside the plugin's own.
/// 1. A `node` service (the default when `runtime` is absent) names its `entry` and lists its
///    `methods`. This is the rule
///    `packages/protocol/src/plugins.ts::validatePluginManifest` states; it lives here as well
///    because the wire schema keeps both fields optional (a plain object, for the codegen's sake),
///    so the generated type cannot refuse a manifest that would leave the generic router with
///    nothing to launch or nothing to admit. And there is at most **one** service contribution:
///    routers are attached by plugin id (`PluginsShared::set_service`), so a second service would
///    have no router to reach, and [`LoadedPackage::service_entry`] and
///    `node_service::ServiceSpec::from_manifest` could otherwise pick different ones.
/// 2. Every file the manifest names exists, and is *inside* the package. A missing frame document
///    is the package's defect, found now rather than as a blank pane later; a path with `..` in it
///    would let a manifest name a file the daemon then serves from outside its directory. The
///    path is held to the Zod grammar segment by segment (`[A-Za-z0-9._-]+`, joined by `/`),
///    which is stricter than "no parent component": it also refuses a `\` or a `:` inside a
///    segment, which `Path::components` reads as an ordinary name but a Windows `join` reads as a
///    separator or a drive -- so the path checked here is the path [`package_file`] builds. This
///    checks the *path*, not what it resolves to: a symlink planted inside the package is the
///    unpacker's job to refuse (plan 2 rejects symlink entries), since by the time a directory is
///    loaded here it is either the app's own bundle or something that unpacker admitted, and
///    `asset.read` canonicalizes what it serves in any case.
///
/// # Errors
///
/// The first rule broken, as a sentence for the `broken` list. The node-service sentences are
/// `validatePluginManifest`'s own, word for word, so a person who meets one in the Plugin Store and
/// again in a client-side check is reading one rule, not two.
pub fn validate_package(dir: &Path, manifest: &PluginManifest) -> Result<(), String> {
    check_package(dir, manifest).map_err(|refusal| refusal.reason)
}

/// Why a package directory was refused: the sentence a person reads, and the class of failure a
/// reader in another language labels it with.
///
/// Both, because the two are read by different consumers (`MachinePluginBroken`'s own comment):
/// only the daemon can write the sentence, and a Store that has to say "made for a newer CADRE" in
/// Chinese needs a category it can translate rather than an English sentence it would have to parse.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackageRefusal {
    pub category: PluginUnreadableReason,
    pub reason: String,
}

impl PackageRefusal {
    fn new(category: PluginUnreadableReason, reason: String) -> Self {
        Self { category, reason }
    }

    fn malformed(reason: String) -> Self {
        Self::new(PluginUnreadableReason::MalformedManifest, reason)
    }
}

/// [`validate_package`], keeping which rule broke.
///
/// A named file that is not on disk is `missing-file`. Every other rule here is
/// `malformed-manifest`: an id outside the grammar, a second service, a node service without an
/// `entry` or `methods` *field*, and a named path that leaves the package. The last one is a
/// manifest defect rather than a missing file even though it is about a path -- the path is refused
/// by its grammar before anything looks on disk, and "the package does not carry this file" would
/// send a person looking for a file that must never be there.
fn check_package(dir: &Path, manifest: &PluginManifest) -> Result<(), PackageRefusal> {
    check_package_with(dir, manifest, true)
}

fn check_package_in_memory(dir: &Path, manifest: &PluginManifest) -> Result<(), PackageRefusal> {
    check_package_with(dir, manifest, false)
}

fn check_package_with(
    dir: &Path,
    manifest: &PluginManifest,
    verify_native_bins: bool,
) -> Result<(), PackageRefusal> {
    if !is_plugin_id(&manifest.id) {
        return Err(PackageRefusal::malformed(format!(
            "id {:?} is not a plugin id",
            manifest.id
        )));
    }
    // The icon is not in this list: nothing declares it any more. It is probed off the directory
    // (`discovered_icon_file`), so it exists by construction and a package without one is fine --
    // the client falls back to the manifest's glyph, then to the contribution kind.
    let mut named: Vec<&str> = Vec::new();
    let mut services = 0;
    let mut providers = 0;
    for (name, range) in manifest.requires.iter().flatten() {
        if !is_plugin_id(name) || name == &manifest.id {
            return Err(PackageRefusal::malformed(format!(
                "requires {name:?} is not another plugin's id"
            )));
        }
        if semver::VersionReq::parse(range).is_err() {
            return Err(PackageRefusal::malformed(format!(
                "requires {name:?}: {range:?} is not a semver range"
            )));
        }
    }
    let service_methods: Vec<&str> = manifest
        .contributions
        .iter()
        .find_map(|contribution| match contribution {
            PluginContribution::PluginContributionService(service) => service.methods.as_ref(),
            _ => None,
        })
        .map(|methods| methods.iter().map(|method| method.name.as_str()).collect())
        .unwrap_or_default();
    for (index, contribution) in manifest.contributions.iter().enumerate() {
        match contribution {
            // A point is named under its owner, so no package can declare one in another's
            // namespace and claim to own it.
            PluginContribution::PluginContributionExtensionPoint(point) => {
                if !crate::plugins::extensions::owned_by(&point.id, &manifest.id) {
                    return Err(PackageRefusal::malformed(format!(
                        "contributions[{index}] ({}): an extension point must be named under {}",
                        point.id, manifest.id
                    )));
                }
            }
            // A handler is one of this package's own service methods -- never another
            // package's, never an executable -- and its range must parse.
            PluginContribution::PluginContributionExtension(extension) => {
                let place = format!("contributions[{index}] ({})", extension.id);
                if crate::plugins::extensions::owned_by(&extension.target, &manifest.id) {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: a plugin cannot extend its own point {}",
                        extension.target
                    )));
                }
                if semver::VersionReq::parse(&extension.version).is_err() {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: {:?} is not a semver range",
                        extension.version
                    )));
                }
                if !service_methods.contains(&extension.handler.as_str()) {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: handler {:?} is not a method of this package's service",
                        extension.handler
                    )));
                }
            }
            PluginContribution::PluginContributionEditor(editor) => named.push(&editor.entry),
            PluginContribution::PluginContributionWidget(widget) => named.push(&widget.entry),
            PluginContribution::PluginContributionPanelSection(section) => {
                named.push(&section.entry)
            }
            PluginContribution::PluginContributionPanelView(view) => named.push(&view.entry),
            PluginContribution::PluginContributionTheme(_) => {}
            PluginContribution::PluginContributionAgentProvider(provider) => {
                providers += 1;
                check_agent_provider(
                    index,
                    provider,
                    &manifest.id,
                    providers,
                    dir,
                    verify_native_bins,
                )?;
            }
            PluginContribution::PluginContributionService(service) => {
                services += 1;
                if services > 1 {
                    return Err(PackageRefusal::malformed(format!(
                        "contributions[{index}] ({}): a package declares at most one service",
                        service.id
                    )));
                }
                if matches!(service.runtime, None | Some(PluginServiceRuntime::Node)) {
                    let place = format!("contributions[{index}] ({})", service.id);
                    if !service
                        .entry
                        .as_deref()
                        .is_some_and(|e| e.starts_with("service/"))
                    {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: a node service must name its entry under service/"
                        )));
                    }
                    if service.methods.is_none() {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: a node service must list the methods the router may admit"
                        )));
                    }
                    if let Some(entry) = service.entry.as_deref() {
                        named.push(entry);
                    }
                } else if service.runtime == Some(PluginServiceRuntime::Native) {
                    let place = format!("contributions[{index}] ({})", service.id);
                    let Some(entry) = service.entry.as_deref().filter(|e| e.starts_with("bin/"))
                    else {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: a native service must name its executable under bin/"
                        )));
                    };
                    if service.methods.is_none() {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: a native service must list the methods the router may admit"
                        )));
                    }
                    if verify_native_bins {
                        // Containment and existence check only — cryptographic SHA-256 pinning
                        // runs lazily in `native_service::Router::ensure_running` at spawn time
                        // so listing the plugin roster never hashes tens of MiB per binary.
                        let _ = contained_native_driver_path(dir, entry).map_err(|mut err| {
                            err.reason = format!("{place}: {}", err.reason);
                            err
                        })?;
                    } else if !is_native_driver_entry(entry) || !stays_inside(entry) {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: {entry:?} is not a valid native service path under bin/"
                        )));
                    }
                } else if let Some(entry) = service.entry.as_deref() {
                    named.push(entry);
                }
                check_agent_tools(index, service)?;
            }
        }
    }
    for relative in named {
        if !stays_inside(relative) {
            return Err(PackageRefusal::malformed(format!(
                "{relative:?} is not a path inside the package"
            )));
        }
        if !package_file(dir, relative).is_file() {
            return Err(PackageRefusal::new(
                PluginUnreadableReason::MissingFile,
                format!("{relative} is missing from the package"),
            ));
        }
    }
    // Skills and prompts name their files by convention, and the rules are about what the files hold
    // -- so they are read here, which is the one place that has them. See `crate::agent_skills`.
    crate::agent_skills::check_package(dir, manifest).map_err(|refusal| {
        let category = if refusal.missing {
            PluginUnreadableReason::MissingFile
        } else {
            PluginUnreadableReason::MalformedManifest
        };
        PackageRefusal::new(category, refusal.reason)
    })
}

/// The agent-tool rules, in the words `validatePluginManifest` (`plugins.ts`) uses: a name used once
/// in the service (one service per package, so once in the package), an input schema with
/// `"type": "object"`, and -- for a `node` service, which declares its methods -- a method that
/// exists with the access the tool claims. A `daemon` service declares no methods; its router
/// refuses a method it does not have, and the access a write method needs, on every call.
fn check_agent_tools(
    index: usize,
    service: &cadre_protocol::generated::PluginContributionService,
) -> Result<(), PackageRefusal> {
    let Some(tools) = &service.tools else {
        return Ok(());
    };
    let declared = matches!(
        service.runtime,
        None | Some(PluginServiceRuntime::Node | PluginServiceRuntime::Native)
    )
    .then(|| service.methods.clone().unwrap_or_default());
    let mut seen = std::collections::BTreeSet::new();
    for tool in tools {
        let place = format!("contributions[{index}] ({}) tool {}", service.id, tool.name);
        if !seen.insert(tool.name.as_str()) {
            return Err(PackageRefusal::malformed(format!(
                "{place}: a tool name is used twice in this package"
            )));
        }
        if tool
            .input_schema
            .get("type")
            .and_then(serde_json::Value::as_str)
            != Some("object")
        {
            return Err(PackageRefusal::malformed(format!(
                "{place}: inputSchema must be a JSON Schema with \"type\": \"object\""
            )));
        }
        if let Some(declared) = &declared {
            let Some(method) = declared.iter().find(|method| method.name == tool.method) else {
                return Err(PackageRefusal::malformed(format!(
                    "{place}: {} is not a method of this service",
                    tool.method
                )));
            };
            if method.access != tool.access {
                return Err(PackageRefusal::malformed(format!(
                    "{place}: {} is a {} method, not {}",
                    tool.method,
                    access_word(&method.access),
                    access_word(&tool.access)
                )));
            }
        }
    }
    Ok(())
}

fn access_word(access: &cadre_protocol::generated::PluginServiceAccess) -> &'static str {
    match access {
        cadre_protocol::generated::PluginServiceAccess::Read => "read",
        _ => "write",
    }
}

/// The `agentProvider` rules, in the words `validatePluginManifest` (`plugins.ts`) and the registry
/// use, plus file verification for `native` worker binaries on disk.
fn check_agent_provider(
    index: usize,
    contribution: &cadre_protocol::generated::PluginContributionAgentProvider,
    plugin_id: &str,
    seen: usize,
    dir: &Path,
    verify_native_bins: bool,
) -> Result<(), PackageRefusal> {
    if seen > 1 {
        return Err(PackageRefusal::malformed(
            "a package provides at most one agentProvider".to_string(),
        ));
    }
    let place = format!("contributions[{index}] ({})", contribution.id);
    let provider_id = contribution.provider.provider_id.as_str();
    let builtin = cadre_protocol::providers::builtin_vendor(provider_id);
    if builtin.is_some() {
        if plugin_id != format!("cadre.{provider_id}") {
            return Err(PackageRefusal::malformed(format!(
                "{place}: the built-in provider {provider_id} can only be declared by cadre.{provider_id}"
            )));
        }
    } else if !provider_id.starts_with(&format!("{plugin_id}.")) {
        return Err(PackageRefusal::malformed(format!(
            "{place}: a provider id must be namespaced under its plugin, as {plugin_id}.<name>"
        )));
    }
    if !agent_provider_range_admits(&contribution.version) {
        return Err(PackageRefusal::malformed(format!(
            "{place}: {} does not admit cadre.agentProvider {}.{}.{}",
            contribution.version,
            AGENT_PROVIDER_CONTRACT_VERSION.0,
            AGENT_PROVIDER_CONTRACT_VERSION.1,
            AGENT_PROVIDER_CONTRACT_VERSION.2
        )));
    }
    for driver in &contribution.provider.drivers {
        match driver.runtime.unwrap_or(ProviderDriverRuntime::Daemon) {
            ProviderDriverRuntime::Native => {
                let Some(entry) = driver.entry.as_deref() else {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: native driver {:?} must name its entry under bin/",
                        driver.id
                    )));
                };
                if !is_native_driver_entry(entry) || !stays_inside(entry) {
                    return Err(PackageRefusal::malformed(format!(
                        "{entry:?} is not a valid native driver path under bin/"
                    )));
                }
                if verify_native_bins {
                    let _ = contained_native_driver_path(dir, entry)?;
                }
            }
            ProviderDriverRuntime::Daemon => {
                if driver.entry.is_some() {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: daemon driver {:?} must not name a native entry",
                        driver.id
                    )));
                }
                if let Some(vendor) = builtin {
                    let compiled = cadre_protocol::providers::descriptor(vendor);
                    if !compiled.drivers.iter().any(|known| known.id == driver.id) {
                        return Err(PackageRefusal::malformed(format!(
                            "{place}: driver {:?} is not built into this CADRE for {provider_id}",
                            driver.id
                        )));
                    }
                } else if driver.kind == ProviderDriverKind::Session && driver.enabled {
                    return Err(PackageRefusal::malformed(format!(
                        "{place}: third-party session driver {:?} must use runtime \"native\"",
                        driver.id
                    )));
                }
            }
        }
    }
    Ok(())
}

/// The `cadre.agentProvider` contract version this daemon implements (`AGENT_PROVIDER_CONTRACT`).
pub(crate) const AGENT_PROVIDER_CONTRACT_VERSION: (u64, u64, u64) = (1, 0, 0);

/// Whether a contract range admits [`AGENT_PROVIDER_CONTRACT_VERSION`]. Exactly `^X.Y.Z` and
/// `>=X.Y.Z` are read, as `contractRangeAdmits` in `plugins.ts` reads them, and nothing else:
/// `semver::VersionReq` would read a bare `1.0.0` as `^1.0.0` where npm reads it as exact, and a
/// manifest the client and the daemon read differently is one of them refusing it for no reason it
/// can show.
fn agent_provider_range_admits(range: &str) -> bool {
    // One to fifteen digits, as `\d{1,15}` in the TypeScript: `u64::from_str` alone would also take
    // a leading `+`, an inner space is refused on both sides rather than trimmed on one, and the cap
    // keeps every accepted number exact in a JavaScript `number` -- beyond it the two sides would
    // read the same digits as different values.
    fn number(part: &str) -> Option<u64> {
        if part.is_empty() || part.len() > 15 || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    }
    fn parse(text: &str) -> Option<(u64, u64, u64)> {
        let mut parts = text.split('.');
        let triple = (
            number(parts.next()?)?,
            number(parts.next()?)?,
            number(parts.next()?)?,
        );
        parts.next().is_none().then_some(triple)
    }
    let target = AGENT_PROVIDER_CONTRACT_VERSION;
    let range = range.trim();
    if let Some(floor) = range.strip_prefix('^').and_then(parse) {
        // Checked: a floor of `u64::MAX` parses, and its ceiling has nowhere to go. Such a floor is
        // above any version this daemon implements, so it admits nothing rather than overflowing.
        let ceiling = match floor {
            (0, 0, patch) => patch.checked_add(1).map(|patch| (0, 0, patch)),
            (0, minor, _) => minor.checked_add(1).map(|minor| (0, minor, 0)),
            (major, _, _) => major.checked_add(1).map(|major| (major, 0, 0)),
        };
        return ceiling.is_some_and(|ceiling| target >= floor && target < ceiling);
    }
    if let Some(floor) = range.strip_prefix(">=").and_then(parse) {
        return target >= floor;
    }
    false
}

/// Does `engines.cadre` admit this daemon?
///
/// Matched against the daemon's **release** version -- `pre` and `build` cleared -- because
/// `engines.cadre` is a compatibility floor, not a pin. Under semver's own rule a prerelease
/// satisfies a range only when the range names the same prerelease, so `0.3.0-beta.1` would fail
/// `>=0.2.0` and even `*`, and every plugin would vanish from a beta build the moment the tag went
/// on. The accepted consequence is that `0.2.0-beta.1` admits `>=0.2.0` too: a beta of the floor
/// release is treated as the floor. That is the direction a floor should err in -- a package that
/// truly needs `0.2.0` final can say `>=0.2.0` and know the beta is near enough to test against,
/// which is what a beta is for.
///
/// # Errors
///
/// The range does not parse, or does not include `daemon`. The second names both sides, because
/// the person reading it is deciding whether to update the app or drop the package.
pub fn engine_admits(manifest: &PluginManifest, daemon: &semver::Version) -> Result<(), String> {
    check_engines(manifest, daemon).map_err(|refusal| refusal.reason)
}

/// [`engine_admits`], keeping which of its two refusals it was.
///
/// Only a range that parses and excludes this daemon is `incompatible-engines`. A range that does
/// not parse is `malformed-manifest`: "made for another CADRE" would send a person looking for an
/// update, and no build satisfies a range that is not one -- the same reason the roster reader calls
/// a contribution with no `kind` malformed rather than from the future.
fn check_engines(
    manifest: &PluginManifest,
    daemon: &semver::Version,
) -> Result<(), PackageRefusal> {
    let range = &manifest.engines.cadre;
    let requirement = semver::VersionReq::parse(range).map_err(|err| {
        PackageRefusal::malformed(format!(
            "engines.cadre {range:?} is not a semver range: {err}"
        ))
    })?;
    let release = semver::Version::new(daemon.major, daemon.minor, daemon.patch);
    if requirement.matches(&release) {
        Ok(())
    } else {
        Err(PackageRefusal::new(
            PluginUnreadableReason::IncompatibleEngines,
            format!("needs CADRE {range} and this daemon is {daemon}"),
        ))
    }
}

/// The package directories under a bundled root, sorted.
///
/// Two layouts, told apart per child: the app ships `plugin-bundles/<id>/manifest.json`, while the
/// checkout has `plugins/<dir>/manifest.json` **and** the built package at `plugins/<dir>/dist/`.
/// `dist/` wins when it has a manifest, because the source directory's frame documents do not
/// exist until the plugin is built and the source manifest names them anyway. A child with a
/// manifest in neither place (`frame-runtime/`, say) is not a package and is skipped, not reported.
///
/// # Errors
///
/// The root itself cannot be listed -- it is missing, a file, or unreadable. Left to the caller
/// rather than folded into an empty list, because an explicit `CADRE_PLUGIN_ROOT` that points at
/// nothing should show up as *that*, not as an app that shipped no plugins.
pub fn bundled_package_dirs(root: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(root)?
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
    Ok(dirs)
}

/// The built-in provider plugins, loaded as `bundled` packages **straight from the bytes compiled
/// into this binary**, through the same engine and package checks [`load_one`] applies to a shipped
/// package. A bundled-root package with the same id was loaded first and keeps the name.
///
/// Nothing is read from or written to disk, deliberately: these packages name no file, so a
/// directory would add only ways to fail -- an unwritable state dir, two roster reads racing a write
/// -- and a failure here turns a provider off. `dir` is `<root>/<id>`, the place they are reported
/// under, and nothing exists there.
fn load_builtin_providers(root: &Path, daemon: &semver::Version, roster: &mut Roster) {
    for (id, bytes) in super::builtin_providers::MANIFESTS {
        if roster.packages.contains_key(id) {
            continue;
        }
        let dir = root.join(id);
        let loaded = serde_json::from_str::<PluginManifest>(bytes)
            .map_err(|err| PackageRefusal::malformed(format!("the built-in {id} manifest: {err}")))
            .and_then(|manifest| {
                check_engines(&manifest, daemon)?;
                check_package_in_memory(&dir, &manifest)?;
                Ok(manifest)
            });
        match loaded {
            Ok(manifest) => {
                let installed = bundled_record(&manifest);
                roster.packages.insert(
                    manifest.id.clone(),
                    LoadedPackage {
                        manifest,
                        icon_file: None,
                        dir,
                        installed,
                        shadowed: None,
                    },
                );
            }
            Err(refusal) => roster.broken.push(refused(root, &dir, refusal)),
        }
    }
}

/// Read both roots into one roster.
///
/// The bundled root first, then `installed.json`, so an installed id lands on top of the bundled
/// one and records what it hid. An installed record whose directory holds a different id or
/// version than the index says is broken rather than trusted: the index is what the store will
/// remove by, and a mismatch means the two have already disagreed once. A broken installed
/// package leaves the bundled one it would have shadowed in place -- the person still has *a*
/// working copy, and the `broken` entry says why it is not the one they chose.
///
/// The installed root is read as a *directory* as well as an index: a `<id>/<version>/` that
/// holds a manifest but that `installed.json` does not name is reported, not ignored, because
/// it is disk the store cannot account for and the person cannot see any other way. An index that
/// exists but does not parse is one `broken` entry on the `plugins/` directory itself, and the
/// installed root is then left alone -- listing every package under it as unrecorded would be
/// blaming the packages for the index's defect.
#[must_use]
pub fn load_roster(roots: &PackageRoots, daemon: &semver::Version) -> Roster {
    let mut roster = Roster::default();
    if let Some(bundled) = &roots.bundled {
        match bundled_package_dirs(bundled) {
            Ok(dirs) => {
                for dir in dirs {
                    match load_one(&dir, daemon) {
                        Ok(manifest) => {
                            if let Some(first) = roster.packages.get(&manifest.id) {
                                // Two bundled directories claiming one id would make every by-id
                                // answer (enable, settings, a service call) ambiguous; the first
                                // keeps the name. The sentence names the **winner**, because which
                                // copy is the one being served is the first thing a person needs --
                                // by its root-relative directory, under the same rule as the
                                // `directory` field, so a reason a relay caller reads carries no
                                // absolute path either.
                                let reason = format!(
                                    "id {:?} is already provided by {}",
                                    manifest.id,
                                    root_relative(bundled, &first.dir)
                                );
                                roster.broken.push(broken(
                                    bundled,
                                    &dir,
                                    PluginUnreadableReason::Other,
                                    reason,
                                ));
                                continue;
                            }
                            let installed = bundled_record(&manifest);
                            let icon_file = discovered_icon_file(&dir);
                            roster.packages.insert(
                                manifest.id.clone(),
                                LoadedPackage {
                                    manifest,
                                    dir,
                                    installed,
                                    shadowed: None,
                                    icon_file,
                                },
                            );
                        }
                        Err(refusal) => roster.broken.push(refused(bundled, &dir, refusal)),
                    }
                }
            }
            Err(err) => {
                roster.broken.push(broken(
                    bundled,
                    bundled,
                    PluginUnreadableReason::Other,
                    format!("the bundled plugin root cannot be read: {err}"),
                ));
            }
        }
    }

    if let Some(builtin) = &roots.builtin {
        load_builtin_providers(builtin, daemon, &mut roster);
    }

    let plugins_dir = crate::paths::plugins_dir(&roots.state_dir);
    let index = match read_index(&roots.state_dir) {
        Ok(index) => index,
        Err(reason) => {
            roster.broken.push(broken(
                &plugins_dir,
                &plugins_dir,
                PluginUnreadableReason::Other,
                reason,
            ));
            return roster;
        }
    };
    for (id, record) in &index.plugins {
        // The index names the directory, so a record is a path before it is a package: an id or
        // version that is not one plain segment would have `plugin_package_dir` join `..` into the
        // state dir. Refused by name, and nothing is read from wherever it would have pointed.
        //
        // The id is held to the whole `PluginId` grammar, the one an install already held it to,
        // rather than to "one segment": that is the same answer on every host, where a segment
        // test is not -- `C:` is a drive prefix on Windows and an ordinary directory name elsewhere.
        if !is_single_segment(id) || !is_plugin_id(id) {
            roster.broken.push(broken(
                &plugins_dir,
                &plugins_dir,
                PluginUnreadableReason::Other,
                format!("installed.json names a plugin id {id:?} that is not a directory name"),
            ));
            continue;
        }
        if !is_single_segment(&record.version) {
            roster.broken.push(broken(
                &plugins_dir,
                &plugins_dir.join(id),
                PluginUnreadableReason::Other,
                format!(
                    "installed.json names a version {:?} for {id} that is not a directory name",
                    record.version
                ),
            ));
            continue;
        }
        let dir = crate::paths::plugin_package_dir(&roots.state_dir, id, &record.version);
        let loaded = load_one(&dir, daemon).and_then(|manifest| {
            if &manifest.id == id && manifest.version == record.version {
                // An installed copy of a built-in provider (`cadre.claude`, `cadre.codex`,
                // `cadre.gemini`) shadows the bundled/embedded copy when it carries a real native
                // driver executable (`bin/...`). A legacy manifest-only install without a native
                // driver cannot replace the provider and stays rejected under Broken.
                if roots.builtin.is_some()
                    && super::builtin_providers::is_builtin_provider_plugin(id)
                    && !satisfies_builtin_native_provider(&manifest)
                {
                    return Err(PackageRefusal::new(
                        PluginUnreadableReason::Other,
                        format!(
                            "{id} is built into CADRE, so this installed copy is not used because it does not provide the canonical native session driver"
                        ),
                    ));
                }
                Ok(manifest)
            } else {
                // The index and the directory disagree: neither is unreadable, so this is `other`
                // and the sentence says which two things do not match.
                Err(PackageRefusal::new(
                    PluginUnreadableReason::Other,
                    format!(
                        "installed.json says {id} {} but the package is {} {}",
                        record.version, manifest.id, manifest.version
                    ),
                ))
            }
        });
        match loaded {
            Ok(manifest) => {
                let shadowed = roster
                    .packages
                    .get(id)
                    .map(|bundled| bundled.manifest.version.clone());
                let icon_file = discovered_icon_file(&dir);
                roster.packages.insert(
                    id.clone(),
                    LoadedPackage {
                        manifest,
                        dir,
                        installed: record.clone(),
                        shadowed,
                        icon_file,
                    },
                );
            }
            Err(refusal) => roster.broken.push(refused(&plugins_dir, &dir, refusal)),
        }
    }
    for dir in unrecorded_package_dirs(&plugins_dir, &index) {
        roster.broken.push(broken(
            &plugins_dir,
            &dir,
            PluginUnreadableReason::Other,
            "not recorded in installed.json".to_string(),
        ));
    }
    roster
}

/// `installed.json` as written, or why it cannot be trusted.
///
/// Strict where [`crate::paths::read_installed_plugins`] is tolerant, on purpose: that reader
/// serves callers for whom a broken optional file must not stop the daemon, and this one serves
/// the roster, whose whole job is to *say* what is broken. A missing file is an empty index.
fn read_index(state_dir: &Path) -> Result<crate::paths::InstalledPlugins, String> {
    let path = crate::paths::installed_plugins_index_path(state_dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(err) => return Err(format!("installed.json could not be read: {err}")),
    };
    serde_json::from_str(&raw)
        .map_err(|err| format!("installed.json is not an index of installed plugins: {err}"))
}

/// Every `<plugins_dir>/<id>/<version>/` holding a `manifest.json` that `index` does not name.
///
/// Only directories with a manifest count: a half-unpacked scratch directory is the unpacker's to
/// finish or remove, and a `<id>/` left behind after its last version was removed is empty, not a
/// package. Sorted, so two reads of one disk report the same list in the same order.
fn unrecorded_package_dirs(
    plugins_dir: &Path,
    index: &crate::paths::InstalledPlugins,
) -> Vec<PathBuf> {
    let Ok(ids) = std::fs::read_dir(plugins_dir) else {
        return Vec::new();
    };
    let mut orphans = Vec::new();
    for id_dir in ids
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
    {
        let Ok(versions) = std::fs::read_dir(&id_dir) else {
            continue;
        };
        let recorded = id_dir
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|id| index.plugins.get(id))
            .map(|record| record.version.as_str());
        for version_dir in versions
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
        {
            if !version_dir.join("manifest.json").is_file() {
                continue;
            }
            let version = version_dir.file_name().and_then(|name| name.to_str());
            if version.is_some() && version == recorded {
                continue;
            }
            orphans.push(version_dir);
        }
    }
    orphans.sort();
    orphans
}

/// One directory name and nothing else: no separator, no `..`, no drive, not empty.
fn is_single_segment(name: &str) -> bool {
    let mut components = Path::new(name).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    ) && !name.contains(['/', '\\'])
}

/// One `broken` entry, naming `dir` **relative to the root it was found under**.
///
/// Never the absolute path. The roster goes to every caller a machine has -- including a read-only
/// collaborator over a relay -- and a daemon's own package path spells out the person's user name and
/// the shape of their checkout. A root-relative name says everything the reader needs (`<id>/<version>`
/// under the plugins root; the package's directory name under a bundled root) and is also the shape
/// `machine.plugins.uninstall`'s `directory` takes, so what the Store lists is what may be sent back.
///
/// Every entry carries a `category`, always `Some`: `None` is what an *older* daemon sends, and a
/// reader treats it as `other`, so a daemon that knows the class of a failure has no reason to leave
/// it for the reader to guess.
fn broken(
    root: &Path,
    dir: &Path,
    category: PluginUnreadableReason,
    reason: String,
) -> MachinePluginBroken {
    MachinePluginBroken {
        directory: root_relative(root, dir),
        reason: bounded_reason(reason),
        category: Some(category),
    }
}

/// The most a `broken` reason may be: `MachinePluginBroken.reason`'s `.max(2000)`, which zod counts
/// in UTF-16 code units.
const BROKEN_REASON_MAX: usize = 2000;

/// `reason`, cut to the bound the schema holds it to.
///
/// A reason quotes the manifest's own words -- an id, a range, a file name -- and a manifest may be up
/// to [`MANIFEST_MAX_BYTES`], so nothing about the sentence itself keeps it short. Sent unbounded, one
/// over-long reason is a `broken` entry a client's schema refuses, and a client that read the roster
/// strictly would lose every plugin on the machine over the one package it was trying to report.
/// The clamp is here, at the producer, so the roster this daemon sends is one its own schema admits.
fn bounded_reason(reason: String) -> String {
    if reason.encode_utf16().count() <= BROKEN_REASON_MAX {
        return reason;
    }
    let mut units = 0;
    let mut end = 0;
    for (index, ch) in reason.char_indices() {
        units += ch.len_utf16();
        if units > BROKEN_REASON_MAX {
            break;
        }
        end = index + ch.len_utf8();
    }
    reason[..end].to_string()
}

/// [`broken`] for a [`PackageRefusal`], which already knows its category.
fn refused(root: &Path, dir: &Path, refusal: PackageRefusal) -> MachinePluginBroken {
    broken(root, dir, refusal.category, refusal.reason)
}

/// `dir` under `root`, `/`-joined, with the platform's separator and any drive prefix gone.
///
/// The two entries that name a *root* -- an unreadable bundled root, the plugins directory whose
/// index will not parse -- have no name relative to themselves, and so are reported by their own last
/// segment: one word (`plugins`, `plugin-bundles`) rather than the path that would say where the app
/// and the state dir live. A `dir` that is somehow not under `root` takes the same fallback, so this
/// cannot degrade into printing an absolute path by accident.
fn root_relative(root: &Path, dir: &Path) -> String {
    let segments: Vec<String> = dir
        .strip_prefix(root)
        .unwrap_or(Path::new(""))
        .components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if segments.is_empty() {
        return dir.file_name().map_or_else(
            || "plugins".to_string(),
            |name| name.to_string_lossy().into_owned(),
        );
    }
    segments.join("/")
}

/// This build's own version, the one every `engines.cadre` is matched against.
#[must_use]
pub fn daemon_version() -> semver::Version {
    semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("CARGO_PKG_VERSION is a semver")
}

/// Everything one directory has to pass, in the order a person would want to hear about it:
/// unreadable, then built for another CADRE, then incomplete.
///
/// The refusal keeps its category rather than flattening to a sentence, because by the time the
/// caller pushes it the only thing left to tell a missing file from a bad manifest would be the
/// prose. Every [`read_manifest`] failure -- an I/O error, a file over the cap, text that is not
/// JSON, JSON that is not a `PluginManifest` -- is `malformed-manifest`: in each case the package
/// cannot be read as a manifest, and the vocabulary is deliberately no finer than that.
fn load_one(dir: &Path, daemon: &semver::Version) -> Result<PluginManifest, PackageRefusal> {
    let manifest = read_manifest(&dir.join("manifest.json")).map_err(PackageRefusal::malformed)?;
    check_engines(&manifest, daemon)?;
    check_package(dir, &manifest)?;
    Ok(manifest)
}

/// The record a bundled package reports as. `installed_at` is left empty because a bundled
/// package was not installed at a moment this loader knows; the store stamps what it shows.
///
/// **The permissions are read from the manifest**, which matters more than the other fields here.
/// An installed id shadows a bundled one, so this record is what `package.installed` answers with
/// for a bundled plugin that nothing has been sideloaded over — and the widening rule compares an
/// incoming declaration against it. Recording `None` would make collecting the first sideloaded
/// update of a bundled plugin look like a comparison against nothing, which the rule reads as
/// "cannot tell" and does not raise: a declaration could grow on a bundled id and never be shown.
fn bundled_record(manifest: &PluginManifest) -> InstalledPluginRecord {
    InstalledPluginRecord {
        version: manifest.version.clone(),
        source: "bundled".to_string(),
        url: None,
        sha256: None,
        installed_at: String::new(),
        platform: "any".to_string(),
        permissions: Some(
            manifest
                .permissions
                .iter()
                .map(|permission| {
                    cadre_protocol::plugin_roster::permission_wire_name(*permission).to_string()
                })
                .collect(),
        ),
    }
}

/// Which icon file a package directory actually holds, `icon.svg` before `icon.png`.
///
/// A probe, not a lookup: nothing declares this name. `icon.svg` wins because it is the one the
/// bundled packages ship and the one that scales, and the client's package build probes in the same
/// order (`packages/client/scripts/build-plugin-packages.mjs::packageIconFile`), so the file the
/// daemon reports is the file the build copied.
#[must_use]
pub fn discovered_icon_file(dir: &Path) -> Option<PluginIconFile> {
    [PluginIconFile::IconSvg, PluginIconFile::IconPng]
        .into_iter()
        .find(|icon| dir.join(icon_file_name(*icon)).is_file())
}

/// The name of a discovered icon file, at the package root.
pub(crate) fn icon_file_name(icon: PluginIconFile) -> &'static str {
    match icon {
        PluginIconFile::IconPng => "icon.png",
        PluginIconFile::IconSvg => "icon.svg",
    }
}

/// A manifest path is `/`-separated whatever the host; joined a segment at a time so the result
/// compares equal to a path built with the host separator.
fn package_file(dir: &Path, relative: &str) -> PathBuf {
    relative
        .split('/')
        .fold(dir.to_path_buf(), |path, segment| path.join(segment))
}

/// `/`-joined segments of `[A-Za-z0-9._-]+`, none of them `.` or `..` -- the character class the
/// Zod `PluginEntry` / `PluginServiceEntry` / `PluginIcon` grammars admit, applied per segment so
/// the check agrees with [`package_file`]'s split. Deliberately **not** `Path::components`: on
/// Windows that reads `frame/C:\x.html` as three ordinary names, while `join("C:\x.html")` would
/// restart the path at the drive.
///
/// Crate-visible because an uninstall by `directory` joins a caller's string onto the plugins root
/// and then **deletes** what it reaches: the wire grammar (`PluginPackageDirectory`) already admits
/// only this shape, and the daemon holds its own API to the same one rather than trusting that the
/// only caller is the one that was validated.
pub(crate) fn stays_inside(relative: &str) -> bool {
    !relative.is_empty()
        && relative.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
}

/// The Zod `PluginId` grammar: `^[a-z0-9][a-z0-9-]{0,63}(\.[a-z0-9][a-z0-9-]{0,63})?$`, and
/// therefore one plain path segment with no separator, no `..`, no drive.
///
/// Public because the installer checks it too, and earlier: [`validate_package`] applies it as one
/// rule among several, while an install has to know the id is a directory name *before* it makes a
/// directory out of it. The grammar itself lives in `cadre-protocol`, where the roster reader that
/// repairs a client's view of this same roster holds a scraped id to it too -- one grammar, not two.
#[must_use]
pub fn is_plugin_id(id: &str) -> bool {
    cadre_protocol::plugin_roster::is_plugin_id(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The contract-range grammar `contractRangeAdmits` in `plugins.ts` reads, case for case: the
    /// same two forms, digits only, no space inside, and a floor too large to have a ceiling admits
    /// nothing rather than overflowing.
    #[test]
    fn the_agent_provider_range_grammar_matches_the_typescript() {
        for admitted in ["^1.0.0", ">=1.0.0", " ^1.0.0 ", ">=0.9.0", "^1.0.0"] {
            assert!(agent_provider_range_admits(admitted), "{admitted:?}");
        }
        for refused in [
            "^2.0.0",
            "^1.0",
            "~1.0.0",
            "^0.9.0",
            "1.0.0",
            ">=1.1.0",
            "^ 1.0.0",
            ">= 1.0.0",
            "^+1.0.0",
            "^1.0.0.0",
            "^18446744073709551615.0.0",
            "^0.18446744073709551615.0",
            "^0.0.18446744073709551615",
            // Sixteen digits: past the shared cap, so refused on both sides, rather than admitted by
            // the TypeScript's float reading and refused by the daemon's integer one.
            ">=0.1000000000000000.0",
            ">=0.18446744073709551616.0",
        ] {
            assert!(!agent_provider_range_admits(refused), "{refused:?}");
        }
    }

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadred-packages-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A minimal editor package: manifest, an `icon.svg` the manifest does not mention, one frame
    /// document. The icon is on disk only -- `discovered_icon_file` is what finds it.
    fn write_package(dir: &Path, id: &str, version: &str, engines: &str, with_frame: bool) {
        std::fs::create_dir_all(dir.join("frame")).unwrap();
        std::fs::write(dir.join("manifest.json"), format!(r#"{{
            "id": "{id}", "name": "Pkg {id}", "version": "{version}", "engines": {{ "cadre": "{engines}" }},
            "permissions": [],
            "contributions": [{{ "kind": "editor", "id": "{id}.editor", "title": "E", "entry": "frame/{id}.editor.html",
                "scope": {{ "min": "project", "max": "session" }} }}]
        }}"#)).unwrap();
        std::fs::write(dir.join("icon.svg"), "<svg/>").unwrap();
        if with_frame {
            std::fs::write(
                dir.join("frame").join(format!("{id}.editor.html")),
                "<html><script type=\"module\">1</script></html>",
            )
            .unwrap();
        }
    }

    fn version() -> semver::Version {
        semver::Version::parse("0.2.0").unwrap()
    }

    fn record(version: &str) -> crate::paths::InstalledPluginRecord {
        crate::paths::InstalledPluginRecord {
            version: version.into(),
            source: "path".into(),
            url: None,
            sha256: None,
            installed_at: "2026-09-08T00:00:00Z".into(),
            platform: "any".into(),
            permissions: Some(Vec::new()),
        }
    }

    #[test]
    fn bundled_and_installed_roots_are_both_loaded_and_installed_shadows_bundled() {
        let root = temp("shadow");
        let bundled = root.join("bundled");
        let state = root.join("state");
        write_package(&bundled.join("a"), "a", "1.0.0", ">=0.1.0", true);
        write_package(&bundled.join("b"), "b", "1.0.0", ">=0.1.0", true);
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "2.0.0"),
            "a",
            "2.0.0",
            ">=0.1.0",
            true,
        );
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.insert("a".into(), record("2.0.0"));
            true
        })
        .unwrap();

        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled.clone()),
                state_dir: state.clone(),
            },
            &version(),
        );
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
        let a = roster.packages.get("a").unwrap();
        assert_eq!(a.manifest.version, "2.0.0");
        assert_eq!(a.installed.source, "path");
        assert_eq!(a.shadowed.as_deref(), Some("1.0.0"));
        assert_eq!(
            a.dir,
            crate::paths::plugin_package_dir(&state, "a", "2.0.0")
        );
        let b = roster.packages.get("b").unwrap();
        assert_eq!(b.installed.source, "bundled");
        assert!(b.shadowed.is_none());
        assert_eq!(b.dir, bundled.join("b"));
    }

    #[test]
    fn a_missing_named_file_a_bad_manifest_and_an_unmet_engine_are_reported_not_dropped() {
        let root = temp("broken");
        let bundled = root.join("bundled");
        write_package(
            &bundled.join("noframe"),
            "noframe",
            "1.0.0",
            ">=0.1.0",
            false,
        );
        write_package(&bundled.join("future"), "future", "1.0.0", ">=9.0.0", true);
        std::fs::create_dir_all(bundled.join("garbage")).unwrap();
        std::fs::write(bundled.join("garbage").join("manifest.json"), "{ not json").unwrap();
        std::fs::create_dir_all(bundled.join("nomanifest")).unwrap();
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled.clone()),
                state_dir: root.join("state"),
            },
            &version(),
        );
        assert!(roster.packages.is_empty());
        let reasons: std::collections::BTreeMap<String, String> = roster
            .broken
            .iter()
            .map(|b| {
                (
                    Path::new(&b.directory)
                        .file_name()
                        .unwrap()
                        .to_string_lossy()
                        .into_owned(),
                    b.reason.clone(),
                )
            })
            .collect();
        assert!(
            reasons["noframe"].contains("frame/noframe.editor.html"),
            "{reasons:?}"
        );
        assert!(reasons["future"].contains(">=9.0.0"), "{reasons:?}");
        assert!(reasons["garbage"].contains("manifest.json"), "{reasons:?}");
        assert!(
            !reasons.contains_key("nomanifest"),
            "a directory with no manifest is not a package and not an error"
        );
    }

    #[test]
    fn a_node_service_needs_its_entry_file_and_its_method_list() {
        let root = temp("services");
        let bundled = root.join("bundled");
        let dir = bundled.join("svc");
        std::fs::create_dir_all(dir.join("service")).unwrap();
        let manifest = |runtime: &str, methods: &str| {
            format!(
                r#"{{
            "id": "svc", "name": "S", "version": "1.0.0", "engines": {{ "cadre": "*" }}, "permissions": [],
            "contributions": [{{ "kind": "service", "id": "svc.service", "name": "S", "scope": {{ "min": "project", "max": "session" }},{runtime}
                "entry": "service/service.mjs"{methods} }}]
        }}"#
            )
        };
        let methods = r#", "methods": [{ "name": "status", "access": "read" }]"#;
        std::fs::write(
            dir.join("manifest.json"),
            manifest(r#" "runtime": "node","#, methods),
        )
        .unwrap();
        let roots = PackageRoots {
            builtin: None,
            bundled: Some(bundled.clone()),
            state_dir: root.join("state"),
        };
        let missing = load_roster(&roots, &version());
        assert!(
            missing.broken[0].reason.contains("service/service.mjs"),
            "{:?}",
            missing.broken
        );
        std::fs::write(dir.join("service").join("service.mjs"), "").unwrap();
        let loaded = load_roster(&roots, &version());
        let entry = loaded.packages["svc"].service_entry().unwrap();
        assert_eq!(entry.script, dir.join("service").join("service.mjs"));
        assert_eq!(entry.cwd, dir.join("service"));
        // The wire schema cannot express "a node service needs entry and methods" (it is a plain object
        // for the codegen's sake); the loader is where that rule is enforced on the daemon.
        std::fs::write(
            dir.join("manifest.json"),
            manifest(r#" "runtime": "node","#, ""),
        )
        .unwrap();
        let no_methods = load_roster(&roots, &version());
        assert!(no_methods.packages.is_empty());
        // `validatePluginManifest`'s sentence, word for word: one rule, read in two places.
        assert_eq!(
            no_methods.broken[0].reason,
            "contributions[0] (svc.service): a node service must list the methods the router may admit"
        );
        // An absent `runtime` is a node service, so the same rule applies to it.
        std::fs::write(dir.join("manifest.json"), manifest("", "")).unwrap();
        let absent_runtime = load_roster(&roots, &version());
        assert!(absent_runtime.packages.is_empty());
        assert!(
            absent_runtime.broken[0].reason.contains("methods"),
            "{:?}",
            absent_runtime.broken
        );
        std::fs::write(dir.join("manifest.json"), manifest("", methods)).unwrap();
        assert!(load_roster(&roots, &version()).packages.contains_key("svc"));
        // A `daemon` service is bound to a router compiled into the daemon; it may name an entry
        // (a router that supervises a Node child) and needs no method list.
        std::fs::write(
            dir.join("manifest.json"),
            manifest(r#" "runtime": "daemon","#, ""),
        )
        .unwrap();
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
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled.clone()),
                state_dir: root.join("state"),
            },
            &version(),
        );
        let reasons: std::collections::BTreeMap<String, String> = roster
            .broken
            .iter()
            .map(|b| {
                (
                    Path::new(&b.directory)
                        .file_name()
                        .unwrap()
                        .to_string_lossy()
                        .into_owned(),
                    b.reason.clone(),
                )
            })
            .collect();
        assert!(reasons["escape"].contains("../secret.html"), "{reasons:?}");
        // The reason names the **winner**, by its root-relative directory: which of the two twins is
        // the one being served is the first thing a person needs, and `twin-1` says it without saying
        // where the app is installed. The same rule as the `directory` field, applied to prose.
        assert_eq!(
            reasons["twin-2"],
            "id \"twin\" is already provided by twin-1"
        );
        assert_no_leaked_paths(&roster.broken, &[root.as_path()]);
        assert_eq!(roster.packages.keys().collect::<Vec<_>>(), ["twin"]);
        assert_eq!(roster.packages["twin"].dir, bundled.join("twin-1"));
        assert_eq!(
            roster.packages["twin"].readable_paths(),
            ["icon.svg", "frame/twin.editor.html"]
        );
    }

    /// The icon is what the loader **saw**, never what a manifest said: nothing declares it, so a
    /// package with no icon file loads and simply has none to serve, and `icon.svg` wins over
    /// `icon.png` the way the client's package build picks one.
    #[test]
    fn the_icon_file_is_probed_off_the_directory_and_svg_wins() {
        let root = temp("icons");
        let bundled = root.join("bundled");
        write_package(&bundled.join("bare"), "bare", "1.0.0", "*", true);
        std::fs::remove_file(bundled.join("bare").join("icon.svg")).unwrap();
        write_package(&bundled.join("png"), "png", "1.0.0", "*", true);
        std::fs::remove_file(bundled.join("png").join("icon.svg")).unwrap();
        std::fs::write(bundled.join("png").join("icon.png"), "PNG").unwrap();
        write_package(&bundled.join("both"), "both", "1.0.0", "*", true);
        std::fs::write(bundled.join("both").join("icon.png"), "PNG").unwrap();

        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: root.join("state"),
            },
            &version(),
        );
        assert!(
            roster.broken.is_empty(),
            "a package with no icon file still loads: {:?}",
            roster.broken
        );
        assert_eq!(roster.packages["bare"].icon_file, None);
        assert_eq!(
            roster.packages["bare"].readable_paths(),
            ["frame/bare.editor.html"]
        );
        assert_eq!(
            roster.packages["png"].icon_file,
            Some(PluginIconFile::IconPng)
        );
        assert_eq!(
            roster.packages["png"].readable_paths(),
            ["icon.png", "frame/png.editor.html"]
        );
        assert_eq!(
            roster.packages["both"].icon_file,
            Some(PluginIconFile::IconSvg)
        );
    }

    /// A manifest with `id` and one editor entry as given, the frame file present at the path a
    /// naive join would reach, so that only the *check* can refuse it.
    fn write_manifest_with(dir: &Path, id: &str, entry: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("manifest.json"), format!(r#"{{
            "id": "{}", "name": "P", "version": "1.0.0", "engines": {{ "cadre": "*" }}, "permissions": [],
            "contributions": [{{ "kind": "editor", "id": "p.editor", "title": "E", "entry": "{}",
                "scope": {{ "min": "project", "max": "session" }} }}]
        }}"#, id.replace('\\', "\\\\"), entry.replace('\\', "\\\\"))).unwrap();
    }

    /// `stays_inside` and `package_file` must read a path the same way. `Path::components` calls
    /// `C:` inside `frame/C:\x.html` an ordinary name on every platform, while a Windows `join` of
    /// that segment restarts at the drive -- so the grammar is checked per `/`-segment, and a `\`
    /// or `:` is refused everywhere rather than only where it happens to be a separator.
    #[test]
    fn a_segment_a_windows_join_would_read_as_a_drive_or_separator_is_refused_on_every_platform() {
        let root = temp("segments");
        for entry in [
            "frame/C:\\outside.html",
            "frame\\x.html",
            "frame/x:y.html",
            "frame//x.html",
            "frame/./x.html",
            "/frame/x.html",
        ] {
            let dir = root.join("pkg");
            let _ = std::fs::remove_dir_all(&dir);
            write_manifest_with(&dir, "p", entry);
            // The file a naive join might reach exists, so only the grammar can be what refuses it.
            std::fs::create_dir_all(dir.join("frame")).unwrap();
            std::fs::write(dir.join("frame").join("x.html"), "<html/>").unwrap();
            let manifest = read_manifest(&dir.join("manifest.json")).unwrap();
            let refused = validate_package(&dir, &manifest).unwrap_err();
            assert!(
                refused.contains("not a path inside the package"),
                "{entry}: {refused}"
            );
        }
        // The grammar admits what the Zod schema admits: letters, digits, `.`, `_`, `-`.
        assert!(stays_inside("frame/asset-studio.editor_v2.html"));
        assert!(stays_inside("icon.svg"));
        assert!(!stays_inside("frame/../x.html"));
        assert!(!stays_inside(""));
    }

    /// The generated type carries `id` as a bare string, and the id is joined into the state dir
    /// for settings, secrets and installs -- so the loader holds it to the Zod grammar itself.
    #[test]
    fn an_id_outside_the_plugin_id_grammar_is_refused_before_it_can_name_a_path() {
        let root = temp("ids");
        for id in [
            "../x", "a/b", "Evil", "a.b.c", "-a", ".a", "a..b", "a b", "", "C:",
        ] {
            let dir = root.join("pkg");
            let _ = std::fs::remove_dir_all(&dir);
            write_manifest_with(&dir, id, "frame/x.html");
            std::fs::create_dir_all(dir.join("frame")).unwrap();
            std::fs::write(dir.join("frame").join("x.html"), "<html/>").unwrap();
            let manifest = read_manifest(&dir.join("manifest.json")).unwrap();
            let refused = validate_package(&dir, &manifest).unwrap_err();
            assert!(refused.contains("is not a plugin id"), "{id:?}: {refused}");
        }
        for id in [
            "asset-studio",
            "cadre.asset-studio",
            "3d-previewer",
            "a",
            "a0.b1",
        ] {
            assert!(is_plugin_id(id), "{id}");
        }
        assert!(!is_plugin_id(&"a".repeat(65)));
        assert!(is_plugin_id(&"a".repeat(64)));
    }

    /// Routers attach by plugin id, so a second service could never be reached -- and the launcher
    /// (`service_entry`) and the router (`ServiceSpec::from_manifest`) could otherwise choose
    /// different contributions. One service per package, refused at load.
    #[test]
    fn a_package_declaring_two_services_is_refused() {
        let root = temp("two-services");
        let dir = root.join("pkg");
        std::fs::create_dir_all(dir.join("service")).unwrap();
        std::fs::write(dir.join("service").join("a.mjs"), "").unwrap();
        std::fs::write(dir.join("service").join("b.mjs"), "").unwrap();
        std::fs::write(dir.join("manifest.json"), r#"{
            "id": "two", "name": "Two", "version": "1.0.0", "engines": { "cadre": "*" }, "permissions": [],
            "contributions": [
                { "kind": "service", "id": "two.daemon", "name": "D", "runtime": "daemon", "entry": "service/a.mjs", "scope": { "min": "project", "max": "session" } },
                { "kind": "service", "id": "two.node", "name": "N", "entry": "service/b.mjs", "methods": [{ "name": "x", "access": "read" }], "scope": { "min": "project", "max": "session" } }
            ]
        }"#).unwrap();
        let manifest = read_manifest(&dir.join("manifest.json")).unwrap();
        assert_eq!(
            validate_package(&dir, &manifest).unwrap_err(),
            "contributions[1] (two.node): a package declares at most one service"
        );
    }

    /// Composition rules hold at load: a point is owned only under the package's id, an extension
    /// names one of its own service methods and not its own point, and `requires` is ids and ranges.
    #[test]
    fn composition_declarations_are_held_to_their_owner_and_their_own_service() {
        let root = temp("composition");
        let dir = root.join("pkg");
        std::fs::create_dir_all(&dir).unwrap();
        let check = |extra: &str| {
            std::fs::write(dir.join("manifest.json"), format!(r#"{{
                "id": "acme.forge", "name": "Forge", "version": "1.0.0", "engines": {{ "cadre": "*" }}, "permissions": [],
                {extra}
            }}"#)).unwrap();
            let manifest = read_manifest(&dir.join("manifest.json")).unwrap();
            validate_package(&dir, &manifest)
        };
        let service = r#"{ "kind": "service", "id": "acme.forge.s", "name": "S", "runtime": "daemon", "methods": [{ "name": "reviews", "access": "read" }], "scope": { "min": "session", "max": "session" } }"#;
        assert!(check(&format!(r#""requires": {{ "cadre.git-panel": ">=0.2.0" }}, "contributions": [{service},
            {{ "kind": "extension", "id": "acme.forge.r", "target": "cadre.git-panel.reviewRequests", "version": "^1.0.0", "handler": "reviews" }}]"#)).is_ok());
        assert!(check(r#""contributions": [{ "kind": "extensionPoint", "id": "cadre.git-panel.reviewRequests", "version": "1.0.0", "mode": "collection" }]"#)
            .unwrap_err().contains("must be named under acme.forge"));
        assert!(check(&format!(r#""contributions": [{service},
            {{ "kind": "extension", "id": "acme.forge.r", "target": "cadre.git-panel.reviewRequests", "version": "^1.0.0", "handler": "other" }}]"#))
            .unwrap_err().contains("is not a method of this package's service"));
        assert!(check(&format!(r#""contributions": [{service},
            {{ "kind": "extension", "id": "acme.forge.r", "target": "acme.forge.points", "version": "^1.0.0", "handler": "reviews" }}]"#))
            .unwrap_err().contains("cannot extend its own point"));
        assert!(
            check(r#""requires": { "acme.forge": "*" }, "contributions": []"#)
                .unwrap_err()
                .contains("not another plugin's id")
        );
        assert!(
            check(r#""requires": { "cadre.git-panel": "soon" }, "contributions": []"#)
                .unwrap_err()
                .contains("not a semver range")
        );
    }

    /// A manifest is a few kilobytes; one over the cap is refused from its size, before it is read
    /// whole or parsed.
    #[test]
    fn a_manifest_over_the_size_cap_is_refused_before_it_is_parsed() {
        let root = temp("huge-manifest");
        let dir = root.join("pkg");
        std::fs::create_dir_all(&dir).unwrap();
        let padding = " ".repeat(MANIFEST_MAX_BYTES as usize + 1);
        std::fs::write(dir.join("manifest.json"), format!("{padding}{{}}")).unwrap();
        let refused = read_manifest(&dir.join("manifest.json")).unwrap_err();
        assert!(refused.contains("larger than"), "{refused}");
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(root.clone()),
                state_dir: root.join("state"),
            },
            &version(),
        );
        assert!(roster.packages.is_empty());
        assert!(
            roster.broken[0].reason.contains("larger than"),
            "{:?}",
            roster.broken
        );
    }

    fn manifest_needing(range: &str) -> PluginManifest {
        serde_json::from_value(serde_json::json!({
            "id": "p", "name": "P", "version": "1.0.0", "engines": { "cadre": range },
            "permissions": [], "contributions": []
        }))
        .unwrap()
    }

    fn v(text: &str) -> semver::Version {
        semver::Version::parse(text).unwrap()
    }

    /// `engines.cadre` is a floor, so a beta daemon is admitted by the range its release would be.
    /// Without the release projection semver refuses every prerelease -- even against `*` -- and a
    /// beta build would ship with an empty Plugin Store.
    #[test]
    fn a_prerelease_daemon_is_admitted_by_the_range_its_release_would_satisfy() {
        assert_eq!(
            engine_admits(&manifest_needing(">=0.2.0"), &v("0.3.0-beta.1")),
            Ok(())
        );
        assert_eq!(
            engine_admits(&manifest_needing("*"), &v("0.3.0-beta.1")),
            Ok(())
        );
        // The accepted consequence: a beta *of* the floor counts as the floor.
        assert_eq!(
            engine_admits(&manifest_needing(">=0.2.0"), &v("0.2.0-beta.1")),
            Ok(())
        );
        // The floor still holds below it, and the reason quotes the real (prerelease) version.
        let refused = engine_admits(&manifest_needing(">=0.3.0"), &v("0.2.0-beta.1")).unwrap_err();
        assert_eq!(
            refused,
            "needs CADRE >=0.3.0 and this daemon is 0.2.0-beta.1"
        );
        assert!(engine_admits(&manifest_needing("not a range"), &v("0.2.0"))
            .unwrap_err()
            .contains("not a semver range"));
    }

    /// The bundled copy is what the person still has when the one they installed is broken, so
    /// it stays in the roster -- unshadowed, since nothing loaded over it -- and the `broken`
    /// entry says what the index and the directory disagree about.
    #[test]
    fn a_broken_installed_package_leaves_the_bundled_one_in_place_and_names_the_mismatch() {
        let root = temp("mismatch");
        let bundled = root.join("bundled");
        let state = root.join("state");
        write_package(&bundled.join("a"), "a", "1.0.0", "*", true);
        // The index says 2.0.0; the directory it names holds 2.0.1.
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "2.0.0"),
            "a",
            "2.0.1",
            "*",
            true,
        );
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.insert("a".into(), record("2.0.0"));
            true
        })
        .unwrap();
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled.clone()),
                state_dir: state.clone(),
            },
            &version(),
        );
        let a = &roster.packages["a"];
        assert_eq!(
            (
                a.manifest.version.as_str(),
                a.installed.source.as_str(),
                a.shadowed.as_deref()
            ),
            ("1.0.0", "bundled", None)
        );
        assert_eq!(a.dir, bundled.join("a"));
        let [broken] = roster.broken.as_slice() else {
            panic!("{:?}", roster.broken)
        };
        assert_eq!(broken.directory, "a/2.0.0");
        assert_eq!(
            broken.reason,
            "installed.json says a 2.0.0 but the package is a 2.0.1"
        );
    }

    /// Env, then beside the exe, then the checkout walk-up with its marker, then nothing.
    #[test]
    fn bundled_root_prefers_the_explicit_root_then_beside_the_exe_then_the_marked_checkout() {
        let root = temp("roots");
        let checkout = root.join("checkout");
        let exe = checkout
            .join("crates")
            .join("target")
            .join("debug")
            .join("cadre.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();

        // Nothing anywhere: None, not a guess.
        assert_eq!(bundled_root(None, &exe, &elsewhere), None);

        // A `plugins/` without the marker is some other folder of that name, and is walked past;
        // the one with `frame-runtime/` is the checkout's.
        std::fs::create_dir_all(checkout.join("crates").join("target").join("plugins")).unwrap();
        std::fs::create_dir_all(checkout.join("plugins").join("frame-runtime")).unwrap();
        assert_eq!(
            bundled_root(None, &exe, &elsewhere),
            Some(checkout.join("plugins"))
        );

        // The cwd's ancestors are searched too, for a daemon run from a checkout it was not built in.
        let far_exe = root.join("other").join("bin").join("cadre.exe");
        std::fs::create_dir_all(far_exe.parent().unwrap()).unwrap();
        let deep_cwd = checkout.join("sub");
        std::fs::create_dir_all(&deep_cwd).unwrap();
        assert_eq!(
            bundled_root(None, &far_exe, &deep_cwd),
            Some(checkout.join("plugins"))
        );
        assert_eq!(bundled_root(None, &far_exe, &elsewhere), None);

        // Resources shipped beside the executable beat the walk-up, `../Resources` first.
        let beside = exe.parent().unwrap().join("plugin-bundles");
        std::fs::create_dir_all(&beside).unwrap();
        assert_eq!(bundled_root(None, &exe, &elsewhere), Some(beside.clone()));
        let resources = exe.parent().unwrap().join("../Resources/plugin-bundles");
        std::fs::create_dir_all(&resources).unwrap();
        assert_eq!(bundled_root(None, &exe, &elsewhere), Some(resources));

        // An explicit root is taken as given, even when nothing is there: the loader reports it.
        let explicit = root.join("explicit-but-missing");
        assert_eq!(
            bundled_root(Some(&explicit), &exe, &elsewhere),
            Some(explicit)
        );
    }

    /// An explicit root that is not a directory is a misconfiguration the person can fix; an empty
    /// roster would have them looking for the plugins instead.
    ///
    /// The root is the one thing that has no name *relative to* itself, so it is reported by its own
    /// last segment -- not the absolute path, which would say where the app is installed.
    #[test]
    fn a_bundled_root_that_cannot_be_read_is_one_broken_entry_naming_it() {
        let root = temp("unreadable-root");
        for missing in [root.join("absent"), root.join("a-file")] {
            if missing.ends_with("a-file") {
                std::fs::write(&missing, "not a directory").unwrap();
            }
            let roster = load_roster(
                &PackageRoots {
                    builtin: None,
                    bundled: Some(missing.clone()),
                    state_dir: root.join("state"),
                },
                &version(),
            );
            assert!(roster.packages.is_empty());
            let [broken] = roster.broken.as_slice() else {
                panic!("{:?}", roster.broken)
            };
            assert_eq!(
                broken.directory,
                missing.file_name().unwrap().to_string_lossy()
            );
            assert!(
                broken
                    .reason
                    .starts_with("the bundled plugin root cannot be read:"),
                "{}",
                broken.reason
            );
        }
    }

    /// Disk the index does not account for is reported -- an old version left behind, a package
    /// copied in by hand -- but a version directory with no manifest is not a package.
    #[test]
    fn an_installed_directory_the_index_does_not_name_is_reported_as_unrecorded() {
        let root = temp("orphans");
        let state = root.join("state");
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "1.0.0"),
            "a",
            "1.0.0",
            "*",
            true,
        );
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "0.9.0"),
            "a",
            "0.9.0",
            "*",
            true,
        );
        write_package(
            &crate::paths::plugin_package_dir(&state, "b", "1.0.0"),
            "b",
            "1.0.0",
            "*",
            true,
        );
        std::fs::create_dir_all(crate::paths::plugin_package_dir(&state, "c", "1.0.0")).unwrap();
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.insert("a".into(), record("1.0.0"));
            true
        })
        .unwrap();
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: None,
                state_dir: state.clone(),
            },
            &version(),
        );
        assert_eq!(roster.packages.keys().collect::<Vec<_>>(), ["a"]);
        assert_eq!(roster.packages["a"].manifest.version, "1.0.0");
        let unrecorded: Vec<(String, String)> = roster
            .broken
            .iter()
            .map(|b| (b.directory.clone(), b.reason.clone()))
            .collect();
        assert_eq!(
            unrecorded,
            [
                (
                    "a/0.9.0".to_string(),
                    "not recorded in installed.json".to_string()
                ),
                (
                    "b/1.0.0".to_string(),
                    "not recorded in installed.json".to_string()
                ),
            ]
        );
    }

    /// No `broken` entry may carry a path the daemon chose -- **in either field**.
    ///
    /// Asserted over the whole list rather than per case on purpose: the leak this replaces was one
    /// field on one code path out of eight, so the fence has to be the sweep. And over the `reason` as
    /// well as the `directory`, because a reason is a whole sentence about a package and is exactly
    /// where a path would sneak back in -- the duplicate-id one did.
    ///
    /// Two different checks, because the two fields can bear different rules. A `directory` is a
    /// root-relative name, so it can hold no `:` (a Windows drive, or a UNC `\\?\C:`), no leading `/`
    /// and no `\` at all. A reason is prose and legitimately contains a colon ("could not be read:
    /// ..."), so what it is held to is that **no root path appears in it** -- which is the property
    /// actually at stake, checked with the host separator and with `/`, since a leak could arrive
    /// either way.
    fn assert_no_leaked_paths(broken: &[MachinePluginBroken], roots: &[&Path]) {
        for entry in broken {
            assert!(
                !entry.directory.contains(':'),
                "a drive letter reached the wire: {entry:?}"
            );
            assert!(
                !entry.directory.starts_with('/'),
                "an absolute path reached the wire: {entry:?}"
            );
            assert!(
                !entry.directory.contains('\\'),
                "a host separator reached the wire: {entry:?}"
            );
            for root in roots {
                let native = root.display().to_string();
                for path in [native.clone(), native.replace('\\', "/")] {
                    assert!(
                        !entry.directory.contains(&path),
                        "a daemon path reached the wire: {entry:?}"
                    );
                    assert!(
                        !entry.reason.contains(&path),
                        "a daemon path reached a reason: {entry:?}"
                    );
                }
            }
        }
    }

    /// A broken directory is named **relative to the root it was found under**, `/`-joined: the
    /// roster is read by a relay collaborator with no rights on this machine, and the daemon's own
    /// paths spell out the person's username and the shape of their checkout. `<id>/<version>` for
    /// an installed package, the directory's own name for a bundled one -- and that is also exactly
    /// the shape `machine.plugins.uninstall`'s `directory` takes, so what the Store shows is what a
    /// caller may send back.
    #[test]
    fn a_broken_directory_is_named_relative_to_its_root_and_never_absolutely() {
        let root = temp("relative-broken");
        let bundled = root.join("bundled");
        let state = root.join("state");
        // An installed package nothing recorded: the orphan a half-finished install leaves.
        write_package(
            &crate::paths::plugin_package_dir(&state, "hello-frame", "1.0.0"),
            "hello-frame",
            "1.0.0",
            "*",
            true,
        );
        // And a bundled package that will not load, for the other root.
        write_package(&bundled.join("noframe"), "noframe", "1.0.0", "*", false);

        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: state,
            },
            &version(),
        );

        let named: Vec<&str> = roster
            .broken
            .iter()
            .map(|entry| entry.directory.as_str())
            .collect();
        assert_eq!(
            named,
            ["noframe", "hello-frame/1.0.0"],
            "{:?}",
            roster.broken
        );
        assert_no_leaked_paths(&roster.broken, &[root.as_path()]);
    }

    /// The tolerant reader treats a corrupt index as empty so the daemon starts; the roster says
    /// so instead, once, on the directory -- and does not then call every package under it an orphan.
    #[test]
    fn a_corrupt_index_is_one_broken_entry_on_the_plugins_directory() {
        let root = temp("corrupt-index");
        let bundled = root.join("bundled");
        let state = root.join("state");
        write_package(&bundled.join("b"), "b", "1.0.0", "*", true);
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "1.0.0"),
            "a",
            "1.0.0",
            "*",
            true,
        );
        std::fs::write(
            crate::paths::installed_plugins_index_path(&state),
            "{ not json",
        )
        .unwrap();
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: state.clone(),
            },
            &version(),
        );
        assert_eq!(roster.packages.keys().collect::<Vec<_>>(), ["b"]);
        let [broken] = roster.broken.as_slice() else {
            panic!("{:?}", roster.broken)
        };
        // The plugins root has no name relative to itself either: its own last segment, never the
        // state dir it sits in.
        assert_eq!(broken.directory, "plugins");
        assert!(
            broken
                .reason
                .starts_with("installed.json is not an index of installed plugins:"),
            "{}",
            broken.reason
        );
    }

    /// An index entry is a path before it is a package. `plugin_package_dir` joins the id and the
    /// version, so `"../x"` would read -- and later remove -- a directory above `plugins/`.
    #[test]
    fn an_index_id_or_version_that_is_not_a_directory_name_is_refused_before_it_is_joined() {
        let root = temp("index-segments");
        let state = root.join("state");
        // Where the naive join would land, each holding a package that must not be loaded.
        write_package(&state.join("x").join("1.0.0"), "x", "1.0.0", "*", true);
        write_package(&state.join("evil"), "ok", "../../evil", "*", true);
        std::fs::create_dir_all(crate::paths::plugins_dir(&state)).unwrap();
        std::fs::write(
            crate::paths::installed_plugins_index_path(&state),
            serde_json::json!({ "plugins": {
                "../x": { "version": "1.0.0", "source": "path", "installedAt": "", "platform": "any" },
                "ok": { "version": "../../evil", "source": "path", "installedAt": "", "platform": "any" },
                "C:": { "version": "1.0.0", "source": "path", "installedAt": "", "platform": "any" },
            } }).to_string(),
        ).unwrap();
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: None,
                state_dir: state.clone(),
            },
            &version(),
        );
        assert!(
            roster.packages.is_empty(),
            "{:?}",
            roster.packages.keys().collect::<Vec<_>>()
        );
        let reasons: Vec<&str> = roster.broken.iter().map(|b| b.reason.as_str()).collect();
        assert_eq!(reasons.len(), 3, "{reasons:?}");
        assert!(
            reasons
                .iter()
                .any(|r| r.contains("\"../x\"") && r.contains("plugin id")),
            "{reasons:?}"
        );
        assert!(
            reasons
                .iter()
                .any(|r| r.contains("\"../../evil\"") && r.contains("version")),
            "{reasons:?}"
        );
        // A drive prefix is refused on every host, not only where drives exist: the index holds its
        // ids to the `PluginId` grammar, which has no `:` in it.
        assert!(
            reasons
                .iter()
                .any(|r| r.contains("\"C:\"") && r.contains("plugin id")),
            "{reasons:?}"
        );
        // Refused by name, not by lookup: every entry names the plugins directory itself or the id
        // under it, never the place the join would have reached -- and each is **root-relative**,
        // which is what keeps the daemon's own layout out of a sentence a relay caller reads. (This
        // replaces plan 1's assertion that a broken directory *starts with* the plugins dir: that
        // was the leak, so the fence has to be the opposite one.)
        let named: BTreeMap<&str, ()> = roster
            .broken
            .iter()
            .map(|b| (b.directory.as_str(), ()))
            .collect();
        assert_eq!(
            named.keys().copied().collect::<Vec<_>>(),
            ["ok", "plugins"],
            "{:?}",
            roster.broken
        );
        // The reasons here quote what the *index* said (`"../x"`, `"C:"`), which is the caller's own
        // text and not a path this daemon chose -- so the sweep is against the roots, not against a
        // character class.
        assert_no_leaked_paths(&roster.broken, &[root.as_path()]);
    }

    /// `directory -> category` over a roster's `broken` list, `None` shown as a failure of its own:
    /// a daemon that knows the class of a refusal must say it.
    fn categories(roster: &Roster) -> BTreeMap<String, PluginUnreadableReason> {
        roster
            .broken
            .iter()
            .map(|b| {
                (
                    b.directory.clone(),
                    b.category
                        .clone()
                        .unwrap_or_else(|| panic!("no category on {b:?}")),
                )
            })
            .collect()
    }

    /// Each of `load_one`'s refusals keeps the class of failure it was, so a Store can say "made for
    /// a newer CADRE" or "missing a file" in its own language rather than parsing English.
    ///
    /// The four the vocabulary names, one package each, beside the rules that fall under
    /// `malformed-manifest` although they are not a parse failure: a range that is not a range, a node
    /// service with no `methods` field, and a named path that leaves the package.
    #[test]
    fn every_bundled_refusal_carries_the_category_of_its_failure() {
        use PluginUnreadableReason::{IncompatibleEngines, MalformedManifest, MissingFile, Other};
        let root = temp("categories");
        let bundled = root.join("bundled");
        // A named frame document that is not on disk.
        write_package(&bundled.join("noframe"), "noframe", "1.0.0", "*", false);
        // Not JSON at all.
        std::fs::create_dir_all(bundled.join("garbage")).unwrap();
        std::fs::write(bundled.join("garbage").join("manifest.json"), "{ not json").unwrap();
        // JSON, but not a `PluginManifest`: `engines` is required.
        std::fs::create_dir_all(bundled.join("shapeless")).unwrap();
        std::fs::write(
            bundled.join("shapeless").join("manifest.json"),
            r#"{ "id": "shapeless", "name": "S", "version": "1.0.0", "permissions": [], "contributions": [] }"#,
        )
        .unwrap();
        // A real range this daemon is not in.
        write_package(&bundled.join("future"), "future", "1.0.0", ">=9.0.0", true);
        // Not a range at all: no build satisfies it, so "update CADRE" is not the answer.
        write_package(
            &bundled.join("norange"),
            "norange",
            "1.0.0",
            "not a range",
            true,
        );
        // A named path that leaves the package: refused by grammar, before anything looks on disk.
        write_manifest_with(&bundled.join("escape"), "escape", "../secret.html");
        // An id outside the grammar.
        write_manifest_with(&bundled.join("badid"), "Bad", "frame/x.html");
        std::fs::create_dir_all(bundled.join("badid").join("frame")).unwrap();
        std::fs::write(bundled.join("badid").join("frame").join("x.html"), "").unwrap();
        // A node service with no `methods` field.
        std::fs::create_dir_all(bundled.join("nomethods").join("service")).unwrap();
        std::fs::write(bundled.join("nomethods").join("service").join("s.mjs"), "").unwrap();
        std::fs::write(bundled.join("nomethods").join("manifest.json"), r#"{
            "id": "nomethods", "name": "N", "version": "1.0.0", "engines": { "cadre": "*" }, "permissions": [],
            "contributions": [{ "kind": "service", "id": "n.s", "name": "N", "entry": "service/s.mjs",
                "scope": { "min": "project", "max": "session" } }]
        }"#).unwrap();
        // Two directories claiming one id: the second is `other`, not a manifest defect.
        write_package(&bundled.join("twin-1"), "twin", "1.0.0", "*", true);
        write_package(&bundled.join("twin-2"), "twin", "1.0.0", "*", true);

        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: root.join("state"),
            },
            &version(),
        );
        assert_eq!(
            categories(&roster),
            BTreeMap::from([
                ("badid".to_string(), MalformedManifest),
                ("escape".to_string(), MalformedManifest),
                ("future".to_string(), IncompatibleEngines),
                ("garbage".to_string(), MalformedManifest),
                ("noframe".to_string(), MissingFile),
                ("nomethods".to_string(), MalformedManifest),
                ("norange".to_string(), MalformedManifest),
                ("shapeless".to_string(), MalformedManifest),
                ("twin-2".to_string(), Other),
            ]),
            "{:?}",
            roster.broken
        );
        // The sentence is unchanged by the category beside it: the public validators still answer
        // with exactly the prose they did, which is what `cadre plugin pack` and the installer print.
        let noframe = roster
            .broken
            .iter()
            .find(|b| b.directory == "noframe")
            .unwrap();
        assert_eq!(
            noframe.reason,
            "frame/noframe.editor.html is missing from the package"
        );
    }

    /// The installed root's refusals that are about the *index*, not about a package's contents,
    /// are `other`: an unrecorded directory, an index that disagrees with its directory, an index
    /// entry whose id is not a directory name, and an index that will not parse. And a package under
    /// the installed root that is itself broken keeps its own category, as a bundled one does.
    #[test]
    fn installed_root_refusals_are_categorized_by_what_went_wrong() {
        use PluginUnreadableReason::{IncompatibleEngines, Other};
        let root = temp("installed-categories");
        let state = root.join("state");
        // Recorded as 2.0.0, holds 2.0.1: the index and the disk disagree.
        write_package(
            &crate::paths::plugin_package_dir(&state, "a", "2.0.0"),
            "a",
            "2.0.1",
            "*",
            true,
        );
        // Recorded and self-consistent, but built for another CADRE.
        write_package(
            &crate::paths::plugin_package_dir(&state, "b", "1.0.0"),
            "b",
            "1.0.0",
            ">=9.0.0",
            true,
        );
        // On disk, recorded nowhere.
        write_package(
            &crate::paths::plugin_package_dir(&state, "c", "1.0.0"),
            "c",
            "1.0.0",
            "*",
            true,
        );
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.insert("a".into(), record("2.0.0"));
            index.plugins.insert("b".into(), record("1.0.0"));
            index.plugins.insert("../x".into(), record("1.0.0"));
            true
        })
        .unwrap();
        let roots = PackageRoots {
            builtin: None,
            bundled: None,
            state_dir: state.clone(),
        };
        assert_eq!(
            categories(&load_roster(&roots, &version())),
            BTreeMap::from([
                ("a/2.0.0".to_string(), Other),
                ("b/1.0.0".to_string(), IncompatibleEngines),
                ("c/1.0.0".to_string(), Other),
                ("plugins".to_string(), Other),
            ])
        );

        // An index that will not parse is one entry on the directory, and `other`.
        std::fs::write(
            crate::paths::installed_plugins_index_path(&state),
            "{ not json",
        )
        .unwrap();
        assert_eq!(
            categories(&load_roster(&roots, &version())),
            BTreeMap::from([("plugins".to_string(), Other)])
        );
    }

    /// A bundled root that cannot be listed is `other`: nothing about any package was read.
    #[test]
    fn an_unreadable_bundled_root_is_categorized_other() {
        let root = temp("unreadable-root-category");
        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(root.join("absent")),
                state_dir: root.join("state"),
            },
            &version(),
        );
        assert_eq!(
            categories(&roster),
            BTreeMap::from([("absent".to_string(), PluginUnreadableReason::Other)])
        );
    }

    #[test]
    fn the_checkout_layout_prefers_dist_over_the_source_directory() {
        let root = temp("checkout");
        let plugins = root.join("plugins");
        write_package(&plugins.join("x"), "x", "1.0.0", "*", false);
        write_package(&plugins.join("x").join("dist"), "x", "1.0.0", "*", true);
        let dirs = bundled_package_dirs(&plugins).unwrap();
        assert_eq!(dirs, vec![plugins.join("x").join("dist")]);
    }

    #[test]
    fn the_real_bundled_manifests_load_through_the_generated_type() {
        let Some(plugins) = crate::plugins::test_support::plugins_checkout(
            "the_real_bundled_manifests_load_through_the_generated_type",
        ) else {
            return;
        };
        let mut ids = Vec::new();
        for entry in std::fs::read_dir(&plugins).unwrap().flatten() {
            let manifest = entry.path().join("manifest.json");
            if !manifest.is_file() {
                continue;
            }
            let parsed =
                read_manifest(&manifest).unwrap_or_else(|e| panic!("{}: {e}", manifest.display()));
            ids.push(parsed.id);
        }
        ids.sort();
        assert_eq!(
            ids,
            [
                "cadre.3d-previewer",
                "cadre.asset-studio",
                "cadre.claude",
                "cadre.codex",
                "cadre.computer-use",
                "cadre.core",
                "cadre.desktop-pet",
                "cadre.game-build",
                "cadre.game-design",
                "cadre.game-export",
                "cadre.game-ideas",
                "cadre.game-library",
                "cadre.game-preview",
                "cadre.gear-zero-assets",
                "cadre.gear-zero-help",
                "cadre.gear-zero-sync",
                "cadre.gemini",
                "cadre.git-panel",
                "cadre.github",
                "cadre.gitlab",
                "cadre.godot-play",
                "cadre.perforce",
                "cadre.phone-check",
                "cadre.project-coordinator",
                "cadre.prompt-enhance",
                "cadre.remote-file-manager",
                "cadre.tripo",
                "cadre.ui-studio",
                "cadre.unreal-assets",
                "cadre.unreal-build",
                "cadre.unreal-content-audit",
                "cadre.unreal-crash-triage",
                "cadre.unreal-datatable",
                "cadre.unreal-farm",
                "cadre.unreal-insights",
                "cadre.unreal-live",
                "cadre.unreal-project",
                "cadre.unreal-test",
                "cadre.zero-theme"
            ]
        );
    }

    /// A refusal is bounded the way the schema bounds it, at the producer.
    ///
    /// A reason quotes the manifest's own words, so a package whose id is two thousand characters
    /// long produces a sentence longer than `MachinePluginBroken.reason`'s `.max(2000)`. Sent as is,
    /// that one `broken` entry is one a client's schema refuses -- and a client reading the roster
    /// strictly loses every plugin on the machine over the package it was trying to report. The
    /// directory is still reported, under its own name, with a reason that fits.
    #[test]
    fn a_refusal_quoting_an_over_long_id_is_cut_to_the_schema_bound() {
        let root = temp("long-reason");
        let bundled = root.join("bundled");
        let long_id = "x".repeat(2_100);
        // No frame on disk: its file name would be the id, past any filesystem's limit, and the id is
        // refused before any named file is looked for.
        write_package(&bundled.join("long"), &long_id, "1.0.0", ">=0.1.0", false);
        write_package(&bundled.join("fine"), "fine", "1.0.0", ">=0.1.0", true);

        let roster = load_roster(
            &PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: root.join("state"),
            },
            &version(),
        );

        assert!(roster.packages.contains_key("fine"), "{:?}", roster.broken);
        let [refusal] = roster.broken.as_slice() else {
            panic!("one refusal, got {:?}", roster.broken);
        };
        assert_eq!(refusal.directory, "long");
        assert_eq!(refusal.reason.encode_utf16().count(), BROKEN_REASON_MAX);
        assert_eq!(
            refusal.category,
            Some(PluginUnreadableReason::MalformedManifest)
        );
    }
}
