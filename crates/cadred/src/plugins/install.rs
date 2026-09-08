//! Installing one plugin package: fetch, verify, unpack, validate, publish.
//!
//! Spec: docs/superpowers/specs/2026-09-08-plugin-packages-design.md §2.2.
//!
//! # The order, and why it is this order
//!
//! Everything an install does happens in a **staging directory** under the plugins root, and the
//! only step that touches the place a roster reads from is a `rename` of that directory once every
//! check has passed. So a refused install leaves nothing: no half-unpacked package for the loader to
//! report as broken, no record in `installed.json` for a directory that is not there, and no version
//! directory the person then has to find and delete. The staging directory is removed by a guard
//! rather than at each `return`, so a panic cleans up too.
//!
//! The checks run in the order a person would want to hear about them, and each one is cheaper than
//! the next is dangerous: the manifest parses, its `id` is a plugin id (it becomes a **path
//! segment**, so this is a containment check before it is a grammar check), its `version` is one too,
//! `engines.cadre` admits this daemon, every file the manifest names is present and inside the
//! package, and a `daemon`-runtime service has a router compiled into *this* build -- a package
//! whose service could never be reached is refused at install rather than answered "this machine
//! cannot run it" forever after.
//!
//! An archive's `manifest.json` is at its **root**, not under a wrapping directory: what is unpacked
//! is the package directory itself, which is what `packages::bundled_package_dirs` reads and what the
//! client's own package build (`scripts/build-plugin-packages.mjs`) produces. An archive with a
//! `package/` prefix is refused as a package with no manifest, which is what it is here.
//!
//! # What a refusal may say
//!
//! Every sentence here reaches the caller, and a caller may be a collaborator over a relay. So a
//! refusal names the plugin and what was wrong with it, and **never a path the daemon chose** --
//! the staging directory, the package directory, the state dir. The one path a refusal may echo is
//! the one the caller sent (`InstallSource::Path`), which is theirs already.
//!
//! # Coalescing
//!
//! Two installs of the same thing at once -- a double click, two windows -- must not race each other
//! into one directory. Each install claims a key for its whole run ([`PluginsShared::install`]) and a
//! second caller with the same key **waits for the first to finish and then does its own work**,
//! rather than interleaving a `rename` with the other's `remove_dir_all`. The key is the source for
//! the fetch (an identical URL or path is one install twice) and the plugin id from the moment the
//! manifest is read, so two *different* URLs that turn out to carry one plugin are serialised too.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{PluginContribution, PluginManifest, PluginServiceRuntime};

use super::packages;
use super::unpack::{unpack_archive, ArchiveKind};
use super::PluginsShared;
use crate::node_runtime::{Downloader, NodeRuntimeStore};
use crate::paths::{self, InstalledPluginRecord};

/// Tells one staging directory from another within this process. See [`Staging`].
static NEXT_STAGING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// The most a package archive may be, downloaded or read off disk, and the most it may unpack to.
///
/// A parameter on [`InstallDeps`] rather than a constant read here, so a test can inject a small cap
/// instead of building a fixture at this size: a suite that writes 64 MiB per case writes 64 MiB per
/// case on every developer's disk, and this repository has already paid that once.
pub const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;

/// Where a package is being installed from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallSource {
    /// Resolve an id and version against a registry. **Refused in this release**: there is no
    /// registry service yet. The variant exists so nothing has to change shape when there is one --
    /// the wire already carries it (`PluginInstallSourceRegistry`).
    Registry { registry: String, plugin_id: String, version: String },
    /// Download an archive from a URL a person pasted.
    Url(String),
    /// An archive **or an unpacked package directory** already on this machine's disk. A directory is
    /// copied, never moved: the caller's build tree is not the daemon's to consume.
    Path(PathBuf),
}

/// What an install did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallOutcome {
    pub plugin_id: String,
    pub version: String,
    /// The version that was installed before, when this replaced one.
    pub replaced: Option<String>,
}

/// Builds the `StudioAuthorizer` a freshly installed `node` service's router needs.
///
/// A factory rather than an authorizer, for [`PluginsShared::attach_node_services`]'s reason: every
/// router owns its own, and the daemon's is built from locals this module does not hold.
pub type AuthorizerFactory = Arc<dyn Fn() -> crate::asset_studio::StudioAuthorizer + Send + Sync>;

/// What an install needs from the daemon around it.
pub struct InstallDeps {
    pub downloader: Arc<dyn Downloader>,
    pub authorizer: AuthorizerFactory,
    pub node_runtime: Arc<NodeRuntimeStore>,
    /// What is recorded as the platform this package was installed for: `<os>-<cpu>` in the wire's
    /// `PluginPlatform` grammar, or `any`. See [`current_platform`].
    pub platform: String,
    /// The archive cap, [`MAX_ARCHIVE_BYTES`] in anger.
    pub max_archive_bytes: u64,
}

/// `<os>-<cpu>` as the wire spells it (`win32-x64`, `darwin-arm64`, `linux-x64`), or `any` on a
/// platform the `PluginPlatform` grammar has no name for -- which is the truthful answer there, not
/// a made-up pair the client would refuse to parse.
#[must_use]
pub fn current_platform() -> String {
    let os = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        _ => return "any".to_string(),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return "any".to_string(),
    };
    format!("{os}-{arch}")
}

/// One install in flight, and what a second caller for the same key waits on.
///
/// `plugin_id` is `None` until the install knows one: a URL or a path names an archive, and nothing
/// -- not the daemon, not the client -- knows which plugin is inside it until its manifest has been
/// read. [`PluginsShared::installing`] reports what is known, which is what the wire's
/// `installing: PluginId[]` can carry.
#[derive(Default, Debug)]
pub(crate) struct InFlight {
    finished: tokio::sync::Notify,
    plugin_id: std::sync::Mutex<Option<String>>,
}

/// One install's claim on a key, released when it is dropped -- on the way out of `install`, whether
/// that is a return, a `?` or a panic.
struct InstallClaim {
    shared: Arc<PluginsShared>,
    key: String,
}

impl Drop for InstallClaim {
    fn drop(&mut self) {
        let entry = {
            let mut installs = self.shared.installs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            installs.remove(&self.key)
        };
        if let Some(entry) = entry {
            entry.finished.notify_waiters();
        }
    }
}

impl PluginsShared {
    /// The plugin ids with an install in flight, sorted.
    ///
    /// **Only the ids that are known.** A registry install names its id up front; a URL or a path
    /// install does not have one until its archive has been unpacked and its manifest read, so it is
    /// absent from this list while it downloads. That is the honest answer rather than a placeholder:
    /// the field this feeds (`MachinePluginsResult.installing`) is a list of `PluginId`s, and a
    /// client showing "installing…" for a URL it pasted knows that from its own request.
    #[must_use]
    pub fn installing(&self) -> Vec<String> {
        let installs = self.installs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut ids: Vec<String> = installs
            .values()
            .filter_map(|entry| entry.plugin_id.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// Install one package: fetch it, check it, put it in place, and publish the new roster.
    ///
    /// # Errors
    ///
    /// One sentence naming the plugin (once it is known) and what was wrong, for a person to read.
    /// Nothing is left behind by a refusal -- see the module docs for the order that guarantees it.
    pub async fn install(self: &Arc<Self>, source: InstallSource, deps: &InstallDeps) -> Result<InstallOutcome, String> {
        // Before anything is claimed or fetched: there is nothing to resolve an id and a version
        // against yet, and a half-answer here would read as a registry that is merely offline.
        if let InstallSource::Registry { plugin_id, .. } = &source {
            return Err(format!(
                "{plugin_id} cannot be installed from a registry yet -- registry installs arrive with the plugin catalog; \
                 install it from a URL or from a file on this machine for now"
            ));
        }
        let claim = self.claim(format!("source:{}", source_key(&source)), None).await;

        let cap = deps.max_archive_bytes;
        let fetched = self.fetch(&source, deps).await?;
        let plugins_dir = paths::plugins_dir(self.state_dir());
        std::fs::create_dir_all(&plugins_dir)
            .map_err(|err| format!("this machine's plugin directory could not be created: {err}"))?;
        let staging = Staging(plugins_dir.join(format!(
            ".staging-{}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis(),
            // Two installs of *different* sources are not coalesced, and two started in the same
            // millisecond would otherwise unpack into one directory. A counter, because a clock is
            // not an identity.
            NEXT_STAGING.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        )));

        let daemon = packages::daemon_version();
        // Taken before the bytes are handed to the staging thread, which consumes them.
        let sha256 = fetched.sha256();
        let manifest = {
            let into = staging.0.clone();
            tokio::task::spawn_blocking(move || stage_and_validate(&fetched, &into, cap, &daemon))
                .await
                .map_err(|err| format!("this package could not be unpacked: {err}"))??
        };
        let plugin_id = manifest.id.clone();
        let version = manifest.version.clone();

        // A `daemon` service is bound to a router compiled into this binary; a package declaring one
        // that this build has no router for would install and then refuse every call it is sent.
        if declares_daemon_service(&manifest) && self.service(&plugin_id).is_none() {
            return Err(format!(
                "{plugin_id} needs a service built into CADRE itself, and this build has none for it"
            ));
        }

        // From here the id is known, so a second install of the same plugin from a different source
        // waits rather than interleaving its publish with this one's. Always claimed *after* the
        // source key and never the other way round, so two installs cannot wait on each other.
        let by_id = self.claim(format!("plugin:{plugin_id}"), Some(plugin_id.clone())).await;

        let record = InstalledPluginRecord {
            version: version.clone(),
            source: source_name(&source).to_string(),
            url: fetched_url(&source),
            sha256,
            installed_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            platform: deps.platform.clone(),
        };
        let replaced = {
            let state_dir = self.state_dir().to_path_buf();
            let from = staging.0.clone();
            let (id, version) = (plugin_id.clone(), version.clone());
            tokio::task::spawn_blocking(move || publish(&state_dir, &from, &id, &version, record))
                .await
                .map_err(|err| format!("{plugin_id} could not be installed: {err}"))??
        };

        // The `node` service's router, for the package as it is on disk *now*. A **replace**, not
        // `attach_node_services`: that pass is additive and first-wins (right at boot, where nothing
        // has a router yet), so an upgrade over a package that already had one would keep the old
        // router -- whose supervisor is running a child out of the directory this install has just
        // replaced, with nothing left to settle it. `replace_service` settles what it displaces.
        // Only this package's id: what else the roster holds did not change here.
        if let Some(package) = self.package(&plugin_id) {
            if let Some(router) = self.node_router(&package, &|| (deps.authorizer)(), Arc::clone(&deps.node_runtime)) {
                self.replace_service(plugin_id.clone(), router);
            }
        }
        // Released before the broadcast, so the roster every window receives says this install is no
        // longer in flight -- which is what it is, by the time anything can read it.
        drop(by_id);
        drop(claim);
        self.publish_roster();
        Ok(InstallOutcome { plugin_id, version, replaced })
    }

    /// Claim `key` for the caller, waiting for whoever holds it first.
    async fn claim(self: &Arc<Self>, key: String, plugin_id: Option<String>) -> InstallClaim {
        loop {
            let held = {
                let mut installs = self.installs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                match installs.get(&key) {
                    Some(entry) => Some(Arc::clone(entry)),
                    None => {
                        let entry = Arc::new(InFlight::default());
                        *entry.plugin_id.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = plugin_id.clone();
                        installs.insert(key.clone(), entry);
                        None
                    }
                }
            };
            let Some(entry) = held else {
                return InstallClaim { shared: Arc::clone(self), key };
            };
            // `notify_waiters` wakes only waiters already registered, and `Notified` registers on its
            // first poll -- so the waiter is enabled first and the map re-read afterwards. Without
            // that second read a claim released in between would be a wait that never ends.
            let notified = entry.finished.notified();
            let mut notified = std::pin::pin!(notified);
            notified.as_mut().enable();
            let still_held = {
                let installs = self.installs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                installs.get(&key).is_some_and(|current| Arc::ptr_eq(current, &entry))
            };
            if still_held {
                notified.await;
            }
        }
    }

    /// The archive's bytes (or the directory to copy), and the format it is in.
    async fn fetch(&self, source: &InstallSource, deps: &InstallDeps) -> Result<Fetched, String> {
        let cap = deps.max_archive_bytes;
        match source {
            InstallSource::Registry { .. } => unreachable!("a registry source is refused before it is fetched"),
            InstallSource::Url(url) => {
                let bytes = deps
                    .downloader
                    .fetch(url, usize::try_from(cap).unwrap_or(usize::MAX))
                    .await
                    .map_err(|err| format!("this package could not be downloaded: {err}"))?;
                if bytes.len() as u64 > cap {
                    return Err(over_cap(cap));
                }
                let named = Path::new(url_path(url));
                let kind = ArchiveKind::detect(named, &bytes).ok_or_else(not_an_archive)?;
                Ok(Fetched::Archive { bytes, kind })
            }
            InstallSource::Path(path) => {
                let path = path.clone();
                tokio::task::spawn_blocking(move || read_local(&path, cap))
                    .await
                    .map_err(|err| format!("this package could not be read: {err}"))?
            }
        }
    }
}

/// What the fetch produced: an archive in memory, or a package directory to copy.
enum Fetched {
    Archive { bytes: Vec<u8>, kind: ArchiveKind },
    Directory(PathBuf),
}

impl Fetched {
    /// The digest of the archive this came from, for `installed.json`: provenance a person can check
    /// a re-download against. A directory has none -- it is not a published artefact.
    fn sha256(&self) -> Option<String> {
        match self {
            Self::Archive { bytes, .. } => Some(crate::node_runtime::sha256_hex(bytes)),
            Self::Directory(_) => None,
        }
    }
}

/// Read what a `path` source names: a directory as itself, a file as archive bytes.
fn read_local(path: &Path, cap: u64) -> Result<Fetched, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|_| format!("there is no plugin package at \"{}\" on this machine", path.display()))?;
    if metadata.is_dir() {
        return Ok(Fetched::Directory(path.to_path_buf()));
    }
    if metadata.len() > cap {
        return Err(over_cap(cap));
    }
    let bytes = std::fs::read(path).map_err(|err| format!("\"{}\" could not be read: {err}", path.display()))?;
    let kind = ArchiveKind::detect(path, &bytes).ok_or_else(not_an_archive)?;
    Ok(Fetched::Archive { bytes, kind })
}

/// Put the package in `staging` and check everything about it that does not need the daemon.
///
/// Blocking: unpacks or copies a tree and parses a manifest. See the module docs for why this order.
fn stage_and_validate(fetched: &Fetched, staging: &Path, cap: u64, daemon: &semver::Version) -> Result<PluginManifest, String> {
    match fetched {
        Fetched::Archive { bytes, kind } => {
            unpack_archive(bytes, *kind, staging, cap)?;
        }
        Fetched::Directory(from) => {
            std::fs::create_dir_all(staging).map_err(|err| format!("this package could not be staged: {err}"))?;
            copy_tree(from, staging, cap, &mut 0)?;
        }
    }
    let manifest = packages::read_manifest(&staging.join("manifest.json"))?;
    // The id and the version are **path segments** before they are metadata:
    // `plugin_package_dir` joins both, so one that is not a plain name would name a directory
    // outside the plugins root -- and would be written to, not merely read.
    if !packages::is_plugin_id(&manifest.id) {
        return Err(format!("this package's id {:?} is not a plugin id", manifest.id));
    }
    if !is_version(&manifest.version) {
        return Err(format!("{}'s version {:?} is not a version", manifest.id, manifest.version));
    }
    packages::engine_admits(&manifest, daemon).map_err(|reason| format!("{}: {reason}", manifest.id))?;
    packages::validate_package(staging, &manifest).map_err(|reason| format!("{}: {reason}", manifest.id))?;
    Ok(manifest)
}

/// Copy one package directory into the staging directory, under the same cap an archive gets.
///
/// Files and directories only, and the cap counted as it goes: a `path` source is as unvetted as a
/// URL -- a person pastes both -- and a symlink farm under the named directory is the same hole the
/// unpacker refuses in an archive.
fn copy_tree(from: &Path, into: &Path, cap: u64, written: &mut u64) -> Result<(), String> {
    let entries = std::fs::read_dir(from).map_err(|err| format!("this package's files could not be read: {err}"))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("this package's files could not be read: {err}"))?;
        let name = entry.file_name();
        let kind = entry
            .file_type()
            .map_err(|err| format!("this package's files could not be read: {err}"))?;
        let target = into.join(&name);
        if kind.is_dir() {
            std::fs::create_dir_all(&target).map_err(|err| format!("this package could not be staged: {err}"))?;
            copy_tree(&entry.path(), &target, cap, written)?;
        } else if kind.is_file() {
            let size = entry.metadata().map(|data| data.len()).unwrap_or_default();
            *written = written.saturating_add(size);
            if *written > cap {
                return Err(over_cap(cap));
            }
            std::fs::copy(entry.path(), &target).map_err(|err| format!("this package could not be staged: {err}"))?;
        } else {
            return Err(format!(
                "refusing {:?}: a package holds only files and directories",
                name.to_string_lossy()
            ));
        }
    }
    Ok(())
}

/// Move the staged package into place, record it, drop the version it replaced, and switch it on.
///
/// The `rename` is the moment the package becomes real, and everything before it was in a scratch
/// directory. The index write comes after: an index naming a directory that is not there is what a
/// roster reports as broken, and the reverse -- a directory nothing names -- it reports as
/// unrecorded, which is the recoverable one. If the index write fails the rename is undone, so a
/// failure here still leaves nothing.
///
/// Returns the version this replaced, when it replaced one.
fn publish(
    state_dir: &Path,
    from: &Path,
    plugin_id: &str,
    version: &str,
    record: InstalledPluginRecord,
) -> Result<Option<String>, String> {
    let target = paths::plugin_package_dir(state_dir, plugin_id, version);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("{plugin_id} could not be installed: {err}"))?;
    }
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|err| format!("the copy of {plugin_id} {version} already installed could not be replaced: {err}"))?;
    }
    std::fs::rename(from, &target).map_err(|err| format!("{plugin_id} could not be installed: {err}"))?;

    let mut replaced = None;
    let recorded = paths::update_installed_plugins(state_dir, |index| {
        replaced = index.plugins.insert(plugin_id.to_string(), record).map(|previous| previous.version);
        true
    });
    if let Err(err) = recorded {
        // Undo the rename rather than leave a package no index names.
        let _ = std::fs::remove_dir_all(&target);
        return Err(format!("{plugin_id} was installed but could not be recorded, so it was removed again: {err}"));
    }
    if let Some(previous) = replaced.as_deref().filter(|previous| *previous != version) {
        let _ = std::fs::remove_dir_all(paths::plugin_package_dir(state_dir, plugin_id, previous));
    }
    // A person installing a plugin means to use it. Not fatal: the package is installed either way,
    // and a refusal here would be a lie about what happened.
    if let Err(err) = paths::set_plugin_enabled(state_dir, plugin_id, true) {
        eprintln!("[cadre] {plugin_id} was installed but could not be enabled: {err}");
    }
    Ok(replaced)
}

/// The staging directory, removed when this goes out of scope.
///
/// A guard rather than a cleanup at each `return`: an install has a dozen ways to fail and the rule
/// is that *none* of them leaves a directory behind. After a successful publish the `rename` has
/// already moved it, and removing what is no longer there is a no-op.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Does this package declare a service whose runtime is the daemon itself?
fn declares_daemon_service(manifest: &PluginManifest) -> bool {
    manifest.contributions.iter().any(|contribution| match contribution {
        PluginContribution::PluginContributionService(service) => service.runtime == Some(PluginServiceRuntime::Daemon),
        _ => false,
    })
}

/// The wire's `source` word for this install.
fn source_name(source: &InstallSource) -> &'static str {
    match source {
        InstallSource::Registry { .. } => "registry",
        InstallSource::Url(_) => "url",
        InstallSource::Path(_) => "path",
    }
}

/// What `installed.json` records as the URL: **scrubbed of userinfo and query**.
///
/// A credential guard, not tidiness. `installed.json` is a file a person pastes into a bug report,
/// and a signed download URL carries its authorisation in the query string while a private registry
/// carries it in `user:password@`. Neither is needed to say where a package came from.
fn fetched_url(source: &InstallSource) -> Option<String> {
    match source {
        InstallSource::Url(url) => Some(scrub_url(url)),
        _ => None,
    }
}

/// `https://user:pw@host/p.tgz?sig=1#frag` -> `https://host/p.tgz`.
///
/// Deliberately textual and conservative: it drops the query and the fragment and everything before
/// an `@` in the authority. A URL this cannot make sense of keeps only its scheme and path, which
/// errs towards recording less than was sent rather than more.
fn scrub_url(url: &str) -> String {
    let without_fragment = url.split('#').next().unwrap_or_default();
    let without_query = without_fragment.split('?').next().unwrap_or_default();
    let Some((scheme, rest)) = without_query.split_once("://") else {
        return without_query.to_string();
    };
    let (authority, path) = match rest.find('/') {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, ""),
    };
    let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    format!("{scheme}://{host}{path}")
}

/// The path part of a URL, for [`ArchiveKind::detect`]'s look at the extension.
fn url_path(url: &str) -> &str {
    let without_query = url.split(['?', '#']).next().unwrap_or_default();
    without_query.rsplit_once('/').map_or(without_query, |(_, name)| name)
}

/// What two installs are "the same install" by: an identical URL or an identical path is one thing
/// asked for twice.
fn source_key(source: &InstallSource) -> String {
    match source {
        InstallSource::Registry { registry, plugin_id, version } => format!("{registry}|{plugin_id}|{version}"),
        InstallSource::Url(url) => url.to_string(),
        InstallSource::Path(path) => path.display().to_string(),
    }
}

/// Semver with no build metadata -- the wire's `PluginVersion` -- and therefore one plain path
/// segment. Both halves matter: the version is joined into the package directory, and the range in
/// `engines.cadre` is compared by the same crate that parses this.
fn is_version(version: &str) -> bool {
    version.len() <= 64
        && !version.contains(['/', '\\'])
        && semver::Version::parse(version).is_ok_and(|parsed| parsed.build.is_empty())
}

fn over_cap(cap: u64) -> String {
    format!("this package is larger than the {cap} bytes a plugin package may be")
}

fn not_an_archive() -> String {
    "this package is neither a .tar.gz nor a .zip".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::BTreeSet;
    use std::io::Write as _;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use crate::plugins::test_support::fixture;

    /// The fixture package: the smallest real one, a manifest and one editor frame.
    fn fixture_package() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("plugin-packages")
            .join("hello-frame")
    }

    /// Every file of the fixture package, `/`-separated, in a stable order.
    fn fixture_files() -> Vec<(String, Vec<u8>)> {
        fn walk(dir: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().map(Result::unwrap).collect();
            entries.sort_by_key(std::fs::DirEntry::file_name);
            for entry in entries {
                let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
                if entry.file_type().unwrap().is_dir() {
                    walk(&entry.path(), &format!("{name}/"), out);
                } else {
                    out.push((name, std::fs::read(entry.path()).unwrap()));
                }
            }
        }
        let mut out = Vec::new();
        walk(&fixture_package(), "", &mut out);
        assert!(out.iter().any(|(name, _)| name == "manifest.json"), "the fixture package has a manifest");
        out
    }

    /// The fixture's manifest as JSON, for a case that needs one field changed.
    fn fixture_manifest() -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(fixture_package().join("manifest.json")).unwrap()).unwrap()
    }

    /// The fixture's files with `manifest.json` replaced and any of `without` dropped.
    fn files(manifest: Option<&serde_json::Value>, without: &[&str]) -> Vec<(String, Vec<u8>)> {
        fixture_files()
            .into_iter()
            .filter(|(name, _)| !without.contains(&name.as_str()))
            .map(|(name, contents)| match manifest {
                Some(value) if name == "manifest.json" => (name, value.to_string().into_bytes()),
                _ => (name, contents),
            })
            .collect()
    }

    /// The `service` contribution ui-studio's real manifest declares, in miniature: a `node` runtime,
    /// an entry under `service/`, and the method list the generic router admits calls from.
    fn node_service_contribution() -> serde_json::Value {
        serde_json::json!({
            "kind": "service", "id": "hello-frame.service", "name": "Hello Frame Service",
            "runtime": "node", "entry": "service/service.mjs",
            "methods": [{ "name": "status", "access": "read" }],
            "scope": { "min": "project", "max": "session" }
        })
    }

    /// The fixture's files with `manifest` in place of its own and a stand-in service script beside
    /// them -- the script is never launched here, but `validate_package` requires it to exist.
    fn node_service_files(manifest: &serde_json::Value) -> Vec<(String, Vec<u8>)> {
        let mut out = files(Some(manifest), &[]);
        out.push(("service/service.mjs".to_string(), b"export default {};\n".to_vec()));
        out
    }

    fn tar_gz(files: &[(String, Vec<u8>)]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, contents) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(contents.len() as u64);
            header.set_mode(0o644);
            builder.append_data(&mut header, name, contents.as_slice()).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_bytes(files: &[(String, Vec<u8>)]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, contents) in files {
            writer.start_file(name.as_str(), zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(contents).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    /// Neither a Node nor a download: what the store these tests build is allowed to find.
    struct NoNode;

    impl crate::node_runtime::Prober for NoNode {
        fn probe(&self, _path: &Path) -> Result<String, String> {
            Err("no node here".to_string())
        }
    }

    #[async_trait::async_trait]
    impl Downloader for NoNode {
        async fn fetch(&self, url: &str, _max_bytes: usize) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other(format!("{url} is not reachable from this test")))
        }
    }

    /// Serves one body for every URL and records what was asked for, optionally behind a gate the
    /// test holds -- which is how an install is parked mid-fetch without a sleep.
    struct FakeDownloader {
        body: Vec<u8>,
        asked: std::sync::Mutex<Vec<String>>,
        /// Held by the test: a fetch waits for it, so the install is parked exactly where the test
        /// wants it. `None` for the cases that only need the bytes.
        gate: Option<Arc<tokio::sync::Mutex<()>>>,
        /// A line per fetch, so a test can wait for one to have *started* rather than sleep.
        started: Option<tokio::sync::mpsc::UnboundedSender<String>>,
        in_flight: AtomicUsize,
        most_in_flight: AtomicUsize,
    }

    impl FakeDownloader {
        fn new(body: Vec<u8>) -> Arc<Self> {
            Arc::new(Self {
                body,
                asked: std::sync::Mutex::new(Vec::new()),
                gate: None,
                started: None,
                in_flight: AtomicUsize::new(0),
                most_in_flight: AtomicUsize::new(0),
            })
        }

        fn gated(
            body: Vec<u8>,
            gate: Arc<tokio::sync::Mutex<()>>,
            started: tokio::sync::mpsc::UnboundedSender<String>,
        ) -> Arc<Self> {
            Arc::new(Self {
                body,
                asked: std::sync::Mutex::new(Vec::new()),
                gate: Some(gate),
                started: Some(started),
                in_flight: AtomicUsize::new(0),
                most_in_flight: AtomicUsize::new(0),
            })
        }

        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl Downloader for FakeDownloader {
        async fn fetch(&self, url: &str, max_bytes: usize) -> std::io::Result<Vec<u8>> {
            self.asked.lock().unwrap().push(url.to_string());
            if let Some(started) = &self.started {
                let _ = started.send(url.to_string());
            }
            let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.most_in_flight.fetch_max(now, Ordering::SeqCst);
            if let Some(gate) = &self.gate {
                drop(gate.lock().await);
            }
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            if self.body.len() > max_bytes {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "too large"));
            }
            Ok(self.body.clone())
        }
    }

    /// A shared half over a fresh fixture: the seven bundled manifests and an empty state dir.
    fn shared_for(name: &str) -> (PathBuf, Arc<PluginsShared>) {
        let (state, roots) = fixture(name);
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        (state, Arc::new(PluginsShared::with_roots(roots, manager)))
    }

    fn install_deps(downloader: Arc<dyn Downloader>, state: &Path, cap: u64) -> InstallDeps {
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let node_runtime =
            Arc::new(NodeRuntimeStore::with_parts(state, Arc::new(NoNode), Arc::new(NoNode), None, Arc::new(Vec::new)));
        InstallDeps {
            downloader,
            authorizer: Arc::new(move || {
                let fs = Arc::new(cadre_fs::FsAuthorizer::new(
                    cadre_fs::FsRootSources::new().build(),
                    Arc::new(|_: &cadre_fs::FsRequester| None),
                ));
                crate::asset_studio::StudioAuthorizer::new(
                    Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                    fs,
                )
            }),
            node_runtime,
            platform: current_platform(),
            max_archive_bytes: cap,
        }
    }

    /// A temp directory of its own, for the archives a `path` install reads.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-install-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Everything a refused install must leave exactly as it was: the index file, what the plugins
    /// root holds (so a staging directory shows up), and the roster.
    ///
    /// The roster as a line per package rather than the `Roster` itself, so a failure prints the
    /// difference instead of seven whole manifests.
    fn world(state: &Path, shared: &PluginsShared) -> (Option<String>, BTreeSet<String>, Vec<String>) {
        let index = std::fs::read_to_string(paths::installed_plugins_index_path(state)).ok();
        let entries = std::fs::read_dir(paths::plugins_dir(state))
            .map(|dir| dir.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        let roster = shared.roster();
        let mut summary: Vec<String> = roster
            .packages
            .values()
            .map(|package| format!("{} {} ({})", package.manifest.id, package.manifest.version, package.installed.source))
            .collect();
        summary.extend(roster.broken.iter().map(|entry| format!("broken: {}", entry.reason)));
        (index, entries, summary)
    }

    /// The version directories under `plugins/<id>/`.
    fn versions_on_disk(state: &Path, plugin_id: &str) -> Vec<String> {
        let mut found: Vec<String> = std::fs::read_dir(paths::plugins_dir(state).join(plugin_id))
            .map(|dir| dir.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        found.sort();
        found
    }

    fn staging_left(state: &Path) -> Vec<String> {
        std::fs::read_dir(paths::plugins_dir(state))
            .map(|dir| {
                dir.flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| name.starts_with(".staging"))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Everything an install has to have done, asserted once for whichever source produced it.
    fn assert_installed(state: &Path, shared: &PluginsShared, source: &str, url: Option<&str>) {
        let dir = paths::plugin_package_dir(state, "hello-frame", "1.0.0");
        assert!(dir.join("manifest.json").is_file(), "the manifest landed in the package directory");
        assert!(dir.join("frame").join("hello-frame.editor.html").is_file(), "and the frame document beside it");
        assert!(dir.join("icon.svg").is_file(), "and the icon the loader probes for");

        let record = paths::read_installed_plugins(state).plugins.remove("hello-frame").expect("recorded");
        assert_eq!((record.version.as_str(), record.source.as_str()), ("1.0.0", source));
        assert_eq!(record.platform, current_platform());
        assert_eq!(record.url.as_deref(), url, "the recorded URL");
        assert!(
            chrono::DateTime::parse_from_rfc3339(&record.installed_at).is_ok(),
            "installedAt is a timestamp: {}",
            record.installed_at
        );

        assert!(crate::plugins::is_enabled(state, "hello-frame"), "an installed plugin is switched on");
        assert_eq!(staging_left(state), Vec::<String>::new(), "no staging directory is left behind");
        let roster = shared.roster();
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
        assert_eq!(roster.packages["hello-frame"].manifest.version, "1.0.0");
        assert!(shared.installing().is_empty(), "nothing is installing once the install returned");
    }

    #[tokio::test]
    async fn a_tgz_on_this_machine_is_unpacked_recorded_enabled_and_in_the_roster() {
        let (state, shared) = shared_for("install-tgz");
        let archive = scratch("tgz").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state,MAX_ARCHIVE_BYTES);

        let outcome = shared.install(InstallSource::Path(archive), &deps).await.expect("installed");

        assert_eq!(outcome, InstallOutcome { plugin_id: "hello-frame".into(), version: "1.0.0".into(), replaced: None });
        assert_installed(&state, &shared, "path", None);
    }

    #[tokio::test]
    async fn a_zip_installs_the_same_way_and_a_directory_is_copied_rather_than_moved() {
        let (state, shared) = shared_for("install-zip");
        let archive = scratch("zip").join("hello-frame-1.0.0.zip");
        std::fs::write(&archive, zip_bytes(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state,MAX_ARCHIVE_BYTES);
        shared.install(InstallSource::Path(archive), &deps).await.expect("installed from a zip");
        assert_installed(&state, &shared, "path", None);

        // And an unpacked directory: the caller's build tree, which must still be there afterwards.
        let (state, shared) = shared_for("install-directory");
        let from_directory = install_deps(FakeDownloader::new(Vec::new()), &state,MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(fixture_package()), &from_directory)
            .await
            .expect("installed from a directory");
        assert_installed(&state, &shared, "path", None);
        assert!(fixture_package().join("manifest.json").is_file(), "the source directory was copied, not consumed");
    }

    /// The recorded URL is scrubbed: `installed.json` is a file a person pastes into a bug report,
    /// and a signed URL's query and a private registry's `user:password@` are credentials.
    #[tokio::test]
    async fn a_url_install_records_the_url_without_its_userinfo_or_query() {
        let (state, shared) = shared_for("install-url");
        let downloader = FakeDownloader::new(tar_gz(&files(None, &[])));
        let deps = install_deps(Arc::clone(&downloader) as Arc<dyn Downloader>, &state, MAX_ARCHIVE_BYTES);
        let url = "https://user:pw@h/p.tgz?sig=1";

        shared.install(InstallSource::Url(url.to_string()), &deps).await.expect("installed");

        assert_eq!(downloader.asked(), [url], "the full URL is what was fetched");
        assert_installed(&state, &shared, "url", Some("https://h/p.tgz"));
        let record = paths::read_installed_plugins(&state).plugins.remove("hello-frame").unwrap();
        assert_eq!(record.sha256, Some(crate::node_runtime::sha256_hex(&tar_gz(&files(None, &[])))));
        let raw = std::fs::read_to_string(paths::installed_plugins_index_path(&state)).unwrap();
        assert!(!raw.contains("pw") && !raw.contains("sig=1"), "no credential reaches the index: {raw}");
    }

    #[tokio::test]
    async fn installing_a_newer_version_replaces_the_record_and_removes_the_old_directory() {
        let (state, shared) = shared_for("install-upgrade");
        let dir = scratch("upgrade");
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(None, &[]))).unwrap();
        let mut newer = fixture_manifest();
        newer["version"] = serde_json::json!("1.1.0");
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&newer), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state,MAX_ARCHIVE_BYTES);

        shared.install(InstallSource::Path(dir.join("v1.tgz")), &deps).await.expect("1.0.0");
        let upgraded = shared.install(InstallSource::Path(dir.join("v11.tgz")), &deps).await.expect("1.1.0");

        assert_eq!(upgraded.replaced.as_deref(), Some("1.0.0"));
        assert_eq!(versions_on_disk(&state, "hello-frame"), ["1.1.0"], "exactly one version stays on disk");
        assert_eq!(paths::read_installed_plugins(&state).plugins["hello-frame"].version, "1.1.0");
        assert_eq!(shared.roster().packages["hello-frame"].manifest.version, "1.1.0");
        assert_eq!(staging_left(&state), Vec::<String>::new());
    }

    /// A `node` service is routable the moment it is installed, and an **upgrade swaps the router**.
    ///
    /// The swap is the point. `attach_node_services` is additive and first-wins -- right for boot,
    /// wrong for an install -- so an upgrade over a package that already had a router would keep the
    /// old one: a supervisor whose child is running against a directory this install has just
    /// replaced, for the rest of the daemon's life. The displaced router is settled off (its
    /// generation bumps, which is what `Supervisor::disable` does), and the new one launches out of
    /// the version that is on disk now.
    #[tokio::test]
    async fn a_node_service_is_routed_on_install_and_its_router_is_swapped_by_an_upgrade() {
        let (state, shared) = shared_for("install-node-service");
        let dir = scratch("node-service");
        let mut with_service = fixture_manifest();
        with_service["contributions"].as_array_mut().unwrap().push(node_service_contribution());
        std::fs::write(dir.join("v1.tgz"), tar_gz(&node_service_files(&with_service))).unwrap();
        let mut newer = with_service.clone();
        newer["version"] = serde_json::json!("1.1.0");
        std::fs::write(dir.join("v11.tgz"), tar_gz(&node_service_files(&newer))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared.install(InstallSource::Path(dir.join("v1.tgz")), &deps).await.expect("1.0.0");
        let first = shared.service("hello-frame").expect("a node service gets a generic router on install");
        assert_eq!(first.generation(), 0, "nothing has stopped it");

        shared.install(InstallSource::Path(dir.join("v11.tgz")), &deps).await.expect("1.1.0");

        let second = shared.service("hello-frame").expect("still routed after the upgrade");
        assert!(!Arc::ptr_eq(&first, &second), "the upgrade swapped the router rather than keeping the stale one");
        assert_eq!(first.generation(), 1, "and settled the one it displaced");
        assert_eq!(
            shared.service_entry("hello-frame").expect("an entry").script,
            paths::plugin_package_dir(&state, "hello-frame", "1.1.0").join("service").join("service.mjs"),
            "and what the router launches is the version on disk"
        );
    }

    /// A package with no service at all is installed without a router: the registry answers a
    /// `plugin.call` for it as a plugin this machine cannot run, which is what it is.
    #[tokio::test]
    async fn a_package_with_no_service_is_installed_without_a_router() {
        let (state, shared) = shared_for("install-no-service");
        let archive = scratch("no-service").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared.install(InstallSource::Path(archive), &deps).await.expect("installed");
        assert!(shared.service("hello-frame").is_none());
    }

    /// Every way an install is refused, and for each one: it refused, and the machine is as it was.
    #[tokio::test]
    async fn every_refusal_leaves_no_staging_directory_no_record_and_the_roster_it_found() {
        let dir = scratch("refusals");
        let mut wrong_engine = fixture_manifest();
        wrong_engine["engines"] = serde_json::json!({ "cadre": ">=99.0.0" });
        let mut wrong_id = fixture_manifest();
        wrong_id["id"] = serde_json::json!("Hello_Frame");
        let mut daemon_service = fixture_manifest();
        daemon_service["contributions"].as_array_mut().unwrap().push(serde_json::json!({
            "kind": "service", "id": "hello-frame.service", "name": "Hello", "runtime": "daemon",
            "scope": { "min": "project", "max": "session" }
        }));

        // Each case: the file it is offered as, the bytes, the cap, and what the refusal must name.
        let archives: Vec<(&str, Vec<u8>, u64, &str)> = vec![
            {
                let frame = "frame/hello-frame.editor.html";
                ("missing-file.tgz", tar_gz(&files(None, &[frame])), MAX_ARCHIVE_BYTES, frame)
            },
            ("engine.tgz", tar_gz(&files(Some(&wrong_engine), &[])), MAX_ARCHIVE_BYTES, ">=99.0.0"),
            ("daemon-service.tgz", tar_gz(&files(Some(&daemon_service), &[])), MAX_ARCHIVE_BYTES, "hello-frame"),
            ("bad-id.tgz", tar_gz(&files(Some(&wrong_id), &[])), MAX_ARCHIVE_BYTES, "Hello_Frame"),
            // A small cap rather than a 64 MiB fixture: the cap is a parameter for this reason.
            ("too-large.tgz", tar_gz(&files(None, &[])), 64, "64 bytes"),
            // Bytes that are neither format, under a name that claims neither: refused before any
            // decoder sees them.
            ("junk.bin", b"this is not an archive".to_vec(), MAX_ARCHIVE_BYTES, "neither a .tar.gz nor a .zip"),
            // And the same bytes under a name that *does* claim one: `detect` believes the bytes over
            // the name, has nothing to go on, falls back to the extension, and the decoder refuses it.
            ("mislabelled.tgz", b"this is not an archive".to_vec(), MAX_ARCHIVE_BYTES, "could not read the archive"),
        ];
        for (case, bytes, cap, names) in archives {
            let (state, shared) = shared_for(&format!("refuse-{case}"));
            let path = dir.join(case);
            std::fs::write(&path, &bytes).unwrap();
            let deps = install_deps(FakeDownloader::new(Vec::new()), &state,cap);
            let before = world(&state, &shared);

            let refused = shared.install(InstallSource::Path(path), &deps).await.expect_err(case);

            assert!(refused.contains(names), "{case}: the refusal names what was wrong: {refused}");
            assert!(!refused.contains(&state.display().to_string()), "{case}: no daemon path in it: {refused}");
            assert_eq!(world(&state, &shared), before, "{case}: nothing changed");
            assert!(!crate::plugins::is_enabled(&state, "hello-frame"), "{case}: nothing was enabled");
        }

        // A path that is not there at all, and a registry source this release cannot resolve.
        let (state, shared) = shared_for("refuse-missing-path");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state,MAX_ARCHIVE_BYTES);
        let before = world(&state, &shared);
        let absent = dir.join("no-such-package.tgz");
        let refused = shared.install(InstallSource::Path(absent.clone()), &deps).await.expect_err("absent");
        assert!(refused.contains(&absent.display().to_string()), "the refusal echoes the path asked for: {refused}");
        let registry = shared
            .install(
                InstallSource::Registry {
                    registry: "https://registry.example".into(),
                    plugin_id: "hello-frame".into(),
                    version: "1.0.0".into(),
                },
                &deps,
            )
            .await
            .expect_err("no registry yet");
        assert!(registry.contains("hello-frame") && registry.contains("catalog"), "{registry}");
        assert_eq!(world(&state, &shared), before, "neither refusal changed anything");
    }

    /// Two installs of one package at once: the second waits for the first rather than racing it
    /// into the same directory.
    ///
    /// Deterministic without a sleep: the test holds the downloader's gate, so the first install is
    /// parked inside its fetch and cannot proceed until the gate is dropped, and the channel says
    /// when that fetch began. The downloader records the most fetches it ever had at once -- **one**,
    /// because the second install never reached it while the first was parked.
    ///
    /// `installing()` reports nothing while a URL install downloads, and that is not an oversight:
    /// nothing knows which plugin an archive holds until its manifest has been read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_second_install_of_the_same_source_waits_for_the_first() {
        let (state, shared) = shared_for("install-coalesce");
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let downloader = FakeDownloader::gated(tar_gz(&files(None, &[])), Arc::clone(&gate), started);
        let deps = Arc::new(install_deps(Arc::clone(&downloader) as Arc<dyn Downloader>, &state, MAX_ARCHIVE_BYTES));
        let url = "https://h/p.tgz".to_string();

        let held = gate.lock().await;
        let first = tokio::spawn({
            let (shared, deps, url) = (Arc::clone(&shared), Arc::clone(&deps), url.clone());
            async move { shared.install(InstallSource::Url(url), &deps).await }
        });
        starts.recv().await.expect("the first install reached the downloader");
        assert!(shared.installing().is_empty(), "a URL install has no id to report until its manifest is read");

        let second = tokio::spawn({
            let (shared, deps, url) = (Arc::clone(&shared), Arc::clone(&deps), url.clone());
            async move { shared.install(InstallSource::Url(url), &deps).await }
        });
        drop(held);

        let first = first.await.unwrap().expect("the first install");
        let second = second.await.unwrap().expect("the second install");
        assert_eq!(first.version, "1.0.0");
        assert_eq!((second.version.as_str(), second.replaced.as_deref()), ("1.0.0", Some("1.0.0")));
        assert_eq!(
            downloader.most_in_flight.load(Ordering::SeqCst),
            1,
            "the second install waited for the first rather than fetching beside it"
        );
        assert_eq!(downloader.asked().len(), 2, "and then did its own work");
        assert_eq!(versions_on_disk(&state, "hello-frame"), ["1.0.0"]);
        assert_eq!(staging_left(&state), Vec::<String>::new());
        assert!(shared.installing().is_empty(), "and nothing is installing afterwards");
    }

    #[test]
    fn a_url_keeps_only_its_scheme_host_and_path() {
        assert_eq!(scrub_url("https://user:pw@h/p.tgz?sig=1"), "https://h/p.tgz");
        assert_eq!(scrub_url("https://h/p.tgz"), "https://h/p.tgz");
        assert_eq!(scrub_url("https://h:8443/a/b.zip#frag"), "https://h:8443/a/b.zip");
        assert_eq!(scrub_url("https://token@h"), "https://h");
        assert_eq!(url_path("https://h/a/p.tgz?x=1"), "p.tgz");
    }

    /// The version is joined into the package directory, so it is checked as a path segment as well
    /// as a version -- and the wire's grammar has no build metadata, which semver would admit.
    #[test]
    fn a_version_that_is_not_one_plain_semver_segment_is_refused() {
        for good in ["1.0.0", "0.0.1", "1.2.3-beta.1"] {
            assert!(is_version(good), "{good}");
        }
        for bad in ["", "1.0", "../../evil", "1.0.0/x", "1.0.0+build", "01.0.0", &"1".repeat(65)] {
            assert!(!is_version(bad), "{bad}");
        }
    }
}
