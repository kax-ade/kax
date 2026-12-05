//! The plugin registry and enable-state store.
//!
//! # What a plugin is here
//!
//! A plugin is a **package directory** ([`packages`]): a `manifest.json` describing what it
//! contributes and what it needs, beside the files the manifest names. The daemon reads them from
//! two roots -- the packages the app ships and the ones installed under the state dir -- and what
//! *this* module owns is the other half: whether each one is switched on for one machine, persisted
//! in `~/.cadre/plugins.json` (`crate::paths::set_plugin_enabled`). Core, Git, GitHub and the
//! built-in providers start enabled. Optional plugins start disabled.
//!
//! # Why a command at all, mirroring `crate::models`
//!
//! Both `plugins.json` and the package roots are read fresh on every ask rather than cached -- so a
//! toggle, or an install, lands on the next read rather than the next daemon -- and answered
//! through a command rather than edited by the GUI directly.
//!
//! [`answer`] has the same shape as [`crate::models::answer`] on purpose — a pure function of a
//! store, a write permit and a command, returning the event to send rather than sending it — so it
//! is used by the local `SessionHost` and, through [`PluginsShared`] and [`RelayPluginsHost`], by
//! every relay binding -- one revision counter and one studio settlement for both surfaces.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, EventKind, MachinePluginBroken,
    MachinePluginState, MachinePluginsAssetReadCmd, MachinePluginsConfigResult,
    MachinePluginsInstallCmd, MachinePluginsResult, MachinePluginsUninstallCmd,
    PluginAgentSkillState, PluginCall, PluginInstallOutcome, PluginInstallRequest,
    PluginInstallSource, PluginInstalled, PluginManifest, PluginScopeLevel, PluginSettingField,
    PluginSettingFieldKind, PluginShadowed, SessionEvent, SessionEventEvent,
};

use crate::host::VCS_SESSION_ID;

pub mod builtin_providers;
pub mod extensions;
pub mod install;
pub mod kernel_bridge;
pub mod native_service;
pub mod node_service;
pub mod packages;
pub mod unpack;
pub mod vcs_status;

use packages::{LoadedPackage, PackageRoots};

/// The `BinaryFrameHeader.type` of an asset read's chunks. Mirrors `PLUGIN_ASSET_CHUNK` in
/// `packages/protocol/src/plugins.ts`.
pub const PLUGIN_ASSET_CHUNK: &str = "plugin.asset.chunk";
/// The largest package file the daemon will stream. Mirrors `PLUGIN_ASSET_MAX_BYTES` in
/// `packages/protocol/src/plugins.ts`.
const PLUGIN_ASSET_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Chunk size, the filesystem's (`fs.readFile.chunk`): one shape for every reassembler.
const ASSET_CHUNK_BYTES: usize = 256 * 1024;

/// The MIME type of a package file the manifest can name, by extension. The Zod schema
/// (`PluginAssetPath`) admits exactly these three extensions, but the generated Rust type is a
/// plain `String` and the daemon does not re-check the regex -- `readable_paths` is the gate -- so
/// a hand-written manifest naming `frame/x.htm` reaches the fallback and is typed as opaque bytes.
fn asset_content_type(path: &str) -> &'static str {
    match path.rsplit_once('.').map(|(_, ext)| ext) {
        Some("html") => "text/html",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    }
}

/// Read one of `package`'s files, blocking, with the two checks the manifest cannot make for it.
/// `Err` is the sentence the caller is refused with, led by the plugin's display name.
///
/// - **Containment after resolution.** `readable_paths` authorizes the *lexical* path, and the
///   loader refuses one that names a parent -- but a package entry that is a symlink resolves
///   wherever it points, and a package this daemon did not ship is a stranger's archive. So the
///   file and the package directory are both canonicalized and the one must lie under the other;
///   a frame document that is really `~/.cadre/user.json` is refused here, not served.
/// - **The cap before the read**, from the open handle's metadata, so a file over it costs a
///   `stat` and not a 65 MiB allocation. One handle for the stat and the read, as `fs.readFile`
///   does, so the file checked is the file read; and the read itself is bounded at the cap plus
///   one byte, since the length can still grow under the handle.
fn read_asset(package: &LoadedPackage, path: &str) -> Result<Vec<u8>, String> {
    use std::io::Read as _;
    let name = &package.manifest.name;
    let could_not = |err: std::io::Error| format!("{name}: {path} could not be read: {err}");
    let resolved = std::fs::canonicalize(package.dir.join(path)).map_err(could_not)?;
    let root = std::fs::canonicalize(&package.dir).map_err(could_not)?;
    if !resolved.starts_with(&root) {
        return Err(format!("{name}: {path} resolves outside the package"));
    }
    let too_large = || format!("{name}: {path} is larger than a plugin asset may be");
    let file = std::fs::File::open(&resolved).map_err(could_not)?;
    let declared = file.metadata().map_err(could_not)?.len();
    if declared > PLUGIN_ASSET_MAX_BYTES as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(declared as usize);
    file.take(PLUGIN_ASSET_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(could_not)?;
    if bytes.len() > PLUGIN_ASSET_MAX_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// Evaluate the Cordis-style `provides` / `inject` capability graph for a roster snapshot.
fn evaluate_service_graph(
    roster: &packages::Roster,
    enabled: &std::collections::BTreeSet<String>,
) -> cadre_plugin_host::GraphEvaluation {
    let mut graph = cadre_plugin_host::ServiceGraph::with_default_kernel_services();
    for (id, package) in &roster.packages {
        let provides = package
            .manifest
            .provides
            .iter()
            .flatten()
            .filter_map(|p| {
                Some(cadre_plugin_host::ServiceProvision {
                    service: p.service.clone(),
                    version: semver::Version::parse(&p.version).ok()?,
                })
            })
            .collect();
        let inject = package
            .manifest
            .inject
            .iter()
            .flatten()
            .map(|i| cadre_plugin_host::ServiceInjection {
                service: i.service.clone(),
                version_req: i.version.clone(),
                optional: i.optional.unwrap_or(false),
            })
            .collect();
        graph.upsert_plugin(cadre_plugin_host::PluginNodeSpec {
            plugin_id: id.clone(),
            enabled: enabled.contains(id),
            provides,
            inject,
        });
    }
    graph.evaluate()
}

/// The roster and the enable bits, read from disk at every ask.
#[derive(Debug)]
pub struct PluginsStore {
    roots: PackageRoots,
    daemon_version: semver::Version,
    /// Stamped on bundled entries' `installedAt`: they were "installed" when this daemon started.
    /// The wire schema wants a timestamp and the loader has none for a package the app shipped.
    started_at: String,
}

impl PluginsStore {
    /// A store over the roots this process can see (`PackageRoots::discover`) and `state_dir`.
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self::with_roots(PackageRoots::discover(state_dir))
    }

    /// A store over exactly these roots -- what the tests build. Runs the one-off enablement
    /// migration on the state dir first, as every constructor path does.
    #[must_use]
    pub fn with_roots(roots: PackageRoots) -> Self {
        migrate_roots(&roots);
        Self::already_migrated(roots)
    }

    /// A store over roots whose state dir the caller has already migrated -- [`PluginsShared`]
    /// builds one of these per ask, and a read must not write.
    #[must_use]
    pub(crate) fn already_migrated(roots: PackageRoots) -> Self {
        Self {
            roots,
            daemon_version: packages::daemon_version(),
            started_at: now_rfc3339(),
        }
    }

    /// Report bundled entries as installed at `started_at` rather than at this store's construction.
    ///
    /// `PluginsShared` builds a store per ask; without this every read would stamp a fresh moment on
    /// the same bundled package, and a client comparing two answers would see an install that moves.
    #[must_use]
    pub fn installed_since(mut self, started_at: impl Into<String>) -> Self {
        self.started_at = started_at.into();
        self
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.roots.state_dir
    }

    #[must_use]
    pub fn roots(&self) -> &PackageRoots {
        &self.roots
    }

    /// Read both roots now. Per call, not cached: an install must land on the next read.
    #[must_use]
    pub fn roster(&self) -> packages::Roster {
        packages::load_roster(&self.roots, &self.daemon_version)
    }

    /// One package by id, when either root holds it.
    #[must_use]
    pub fn package(&self, plugin_id: &str) -> Option<LoadedPackage> {
        self.roster().packages.remove(plugin_id)
    }

    /// Every package that loaded, each joined with whether this machine has it enabled and where it
    /// came from, beside every directory that did not load.
    #[must_use]
    pub fn list(&self) -> RosterView {
        let enabled = crate::paths::read_enabled_plugins(&self.roots.state_dir);
        // Read once for the whole roster: a plugin held for an answer is reported with the question's
        // id, which is what a client needs to answer it (see `MachinePluginState.question`). An
        // unreadable file reports **no** question rather than an invented one -- the install path is
        // where "cannot tell" has to be conservative, because it is deciding whether to *enable*
        // something; here the worst a missing id does is leave an Enable refused with its reason on
        // screen, and the next install or answer settles it.
        let pending = crate::paths::read_awaiting_permission_answer(&self.roots.state_dir)
            .unwrap_or_default();
        let roster = self.roster();
        let mut blocked = extensions::blocked_reasons(&roster, &enabled);
        let graph_eval = evaluate_service_graph(&roster, &enabled);
        for (id, status) in &graph_eval.statuses {
            if !status.reasons.is_empty() {
                blocked
                    .entry(id.clone())
                    .or_default()
                    .extend(status.reasons.iter().cloned());
            }
        }
        let disabled_skills = crate::paths::read_disabled_skills(&self.roots.state_dir);
        let plugins = roster
            .packages
            .into_values()
            .map(|package| {
                let mut installed = package.installed;
                if installed.installed_at.is_empty() {
                    installed.installed_at = self.started_at.clone();
                }
                let lifecycle_state = graph_eval
                    .statuses
                    .get(&package.manifest.id)
                    .map(|st| st.state);
                MachinePluginState {
                    agent_skills: Some(
                        package
                            .manifest
                            .skills
                            .iter()
                            .flatten()
                            .map(|skill| PluginAgentSkillState {
                                name: skill.name.clone(),
                                enabled: disabled_skills.as_ref().is_ok_and(|disabled| {
                                    !disabled.contains(&format!(
                                        "{}/{}",
                                        package.manifest.id, skill.name
                                    ))
                                }),
                            })
                            .collect(),
                    ),
                    enabled: enabled.contains(&package.manifest.id),
                    installed: Some(PluginInstalled {
                        version: installed.version,
                        source: install_source(&package.manifest.id, &installed.source),
                        url: installed.url,
                        sha256: installed.sha256,
                        installed_at: installed.installed_at,
                        platform: installed.platform,
                    }),
                    question: pending.get(&package.manifest.id).map(|q| q.id.clone()),
                    shadowed: package.shadowed.map(|version| PluginShadowed { version }),
                    // What the loader saw at the package root, never what the manifest claimed:
                    // the client draws it only when it is here, so a package with no file falls
                    // back to the manifest's glyph rather than asking for bytes that do not exist.
                    icon_file: package.icon_file,
                    blocked: blocked.remove(&package.manifest.id),
                    lifecycle_state,
                    manifest: package.manifest,
                }
            })
            .collect();
        RosterView {
            plugins,
            broken: roster.broken,
        }
    }

    /// Turn one plugin on or off.
    ///
    /// # Errors
    ///
    /// [`UnknownPlugin`] when `plugin_id` names no package in either root — a roster entry for a
    /// plugin this daemon cannot join against anything is not a state worth storing, and a client
    /// toggling a stale id from a page that has not refreshed deserves to be told rather than have
    /// the toggle silently accepted and then never show up. Otherwise whatever
    /// `crate::paths::set_plugin_enabled` reports.
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> std::io::Result<()> {
        self.set_enabled_answering(plugin_id, enabled, None)
    }

    /// [`Self::set_enabled`], answering §5.3's re-raised screen.
    ///
    /// `answering` is the id the install reported as `installed.question`. **A mismatch is refused,
    /// and the refusal is the point**: an install can land while the screen is up, and an answer about
    /// a question that has since been replaced must not enable a declaration the person never saw.
    /// Refused rather than ignored, because silently dropping an answer would leave the plugin off with
    /// no explanation — the caller is told what happened, and re-reading the roster shows what is
    /// there now.
    ///
    /// An id rather than the version or the declaration: see [`crate::paths::AwaitingAnswer`] for
    /// the sequences that defeat each of those. `None` is an ordinary Enable/Disable with no question
    /// behind it, and is never checked.
    ///
    /// # Errors
    ///
    /// [`StalePermissionAnswer`] when `answering` names a question that is no longer the open one —
    /// including when no question is open, or the state file cannot be read ("cannot tell" refuses).
    /// Otherwise as [`Self::set_enabled`].
    pub fn set_enabled_answering(
        &self,
        plugin_id: &str,
        enabled: bool,
        answering: Option<&str>,
    ) -> std::io::Result<()> {
        if self.package(plugin_id).is_none() {
            return Err(std::io::Error::other(UnknownPlugin(plugin_id.to_string())));
        }
        /*
          **An install that raised a question can only be resolved by the answer to it.**

          The check is not "does the id match, when one was supplied" — that lets a plain *Enable*
          from a stale window resolve the question for a declaration it never showed, which an
          independent review found. So when a question is open and the command does not name it, the
          command is refused: the two things that clear a question are an answer naming it, or an
          uninstall. `answering` present but stale is refused for the same reason.
        */
        let open = crate::paths::read_awaiting_permission_answer(&self.roots.state_dir)
            .and_then(|pending| pending.get(plugin_id).map(|question| question.id.clone()));
        if open.is_some() && open.as_deref() != answering {
            return Err(std::io::Error::other(StalePermissionAnswer {
                plugin_id: plugin_id.to_string(),
            }));
        }
        // **`answer_plugin_permission`, not `set_plugin_enabled`.** A toggle is the person answering
        // — "turn it on" and "leave it off" are the two choices the screen offers, and this is the
        // command both go through — so it clears the open question in the same write that sets the
        // bit. Routing it through the plain setter would leave the question open after it was
        // answered, and every later install would raise it again.
        crate::paths::answer_plugin_permission(&self.roots.state_dir, plugin_id, enabled)?;
        Ok(())
    }

    fn settings_of(&self, plugin_id: &str) -> std::io::Result<Vec<PluginSettingField>> {
        self.package(plugin_id)
            .map(|package| package.manifest.settings.unwrap_or_default())
            .ok_or_else(|| std::io::Error::other(UnknownPlugin(plugin_id.to_string())))
    }

    /// One plugin's configured values (declared non-secret settings only) and the names of the
    /// secret settings that are set. A secret's value never leaves this function.
    pub fn read_config(&self, plugin_id: &str) -> std::io::Result<PluginConfigView> {
        let fields = self.settings_of(plugin_id)?;
        let stored = crate::paths::read_plugin_config(&self.roots.state_dir, plugin_id);
        let secrets = crate::paths::read_plugin_secrets(&self.roots.state_dir, plugin_id);
        let mut view = PluginConfigView {
            detected: detected_values(&fields, crate::godot_discovery::detect),
            ..PluginConfigView::default()
        };
        for field in fields {
            if field.kind == PluginSettingFieldKind::Secret {
                if secrets
                    .get(&field.key)
                    .is_some_and(|value| !value.is_empty())
                {
                    view.secrets_set.push(field.key);
                }
            } else if let Some(value) = stored.get(&field.key) {
                let text = match value {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                view.values.insert(field.key, text);
            }
        }
        Ok(view)
    }

    /// Write declared settings. Every key is checked against the manifest first -- an undeclared
    /// key, a secret sent as a value, or a `select` value outside its options is refused before
    /// anything is written -- so the files only ever hold what the GUI can show.
    pub fn write_config(
        &self,
        plugin_id: &str,
        values: &BTreeMap<String, String>,
        secrets: Option<&BTreeMap<String, Option<String>>>,
    ) -> std::io::Result<()> {
        let fields = self.settings_of(plugin_id)?;
        let invalid =
            |message: String| std::io::Error::new(std::io::ErrorKind::InvalidInput, message);
        for (key, value) in values {
            let Some(field) = fields.iter().find(|field| &field.key == key) else {
                return Err(invalid(format!(
                    "{plugin_id} declares no setting \"{key}\""
                )));
            };
            if field.kind == PluginSettingFieldKind::Secret {
                return Err(invalid(format!(
                    "\"{key}\" is a secret setting and is written as one"
                )));
            }
            if field.kind == PluginSettingFieldKind::Select && !value.is_empty() {
                let allowed = field.options.as_deref().unwrap_or_default();
                if !allowed.iter().any(|option| &option.value == value) {
                    return Err(invalid(format!(
                        "\"{value}\" is not one of the choices for \"{key}\""
                    )));
                }
            }
        }
        for key in secrets.into_iter().flat_map(BTreeMap::keys) {
            let Some(field) = fields.iter().find(|field| &field.key == key) else {
                return Err(invalid(format!(
                    "{plugin_id} declares no setting \"{key}\""
                )));
            };
            if field.kind != PluginSettingFieldKind::Secret {
                return Err(invalid(format!("\"{key}\" is not a secret setting")));
            }
        }
        crate::paths::write_plugin_config(&self.roots.state_dir, plugin_id, values)?;
        if let Some(secrets) = secrets {
            crate::paths::write_plugin_secrets(&self.roots.state_dir, plugin_id, secrets)?;
        }
        Ok(())
    }
}

/// What `machine.plugins.config.result` carries: see [`PluginsStore::read_config`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginConfigView {
    pub values: BTreeMap<String, String>,
    pub secrets_set: Vec<String>,
    /// What this machine has for a setting the daemon knows how to look for. See
    /// [`detected_values`].
    pub detected: BTreeMap<String, Vec<String>>,
}

/// The setting key whose value the daemon can find on its own machine: a Godot program (#1384).
/// Every Godot-using plugin names its setting this, so the convention is the declaration.
pub const GODOT_PATH_SETTING: &str = "godotPath";

/// The values found on this machine for each declared text setting the daemon knows how to look
/// for -- only `godotPath` today, searched by [`crate::godot_discovery`]. `godot` runs only when
/// such a setting is declared, so a plugin with none costs no filesystem walk. A setting with
/// nothing found is left out rather than sent as an empty list.
pub fn detected_values(
    fields: &[PluginSettingField],
    godot: impl FnOnce() -> Vec<String>,
) -> BTreeMap<String, Vec<String>> {
    let mut detected = BTreeMap::new();
    if fields
        .iter()
        .any(|field| field.key == GODOT_PATH_SETTING && field.kind == PluginSettingFieldKind::Text)
    {
        let found = godot();
        if !found.is_empty() {
            detected.insert(GODOT_PATH_SETTING.to_owned(), found);
        }
    }
    detected
}

/// What [`PluginsStore::list`] answers: the packages that loaded, and the directories that did not.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RosterView {
    pub plugins: Vec<MachinePluginState>,
    pub broken: Vec<MachinePluginBroken>,
}

fn now_rfc3339() -> String {
    crate::timestamps::now_utc_millis()
}

/// The one-off renames of a machine's plugin state, run by every constructor path once rather than
/// by every read: a store built per ask must not write.
///
/// Order matters only in that none depends on another: `migrate_pixel_studio` writes the
/// namespaced id directly, and `migrate_zero_plugins` splits under whichever id form it finds, so
/// it does not matter whether the id migration has already run.
fn migrate_state_dir(state_dir: &Path) {
    if let Err(error) = crate::paths::migrate_pixel_studio(state_dir) {
        eprintln!(
            "[cadre] Pixel Studio enablement migration failed; original settings retained: {error}"
        );
    }
    if let Err(error) = crate::paths::migrate_zero_plugins(state_dir) {
        eprintln!("[cadre] Zero plugin migration failed; original settings retained: {error}");
    }
    if let Err(error) = crate::paths::migrate_plugin_ids(state_dir) {
        eprintln!("[cadre] the plugin id migration failed; original settings retained: {error}");
    }
    // After the id migration, so a flat-id `git-panel` has already become `cadre.git-panel`.
    if let Err(error) = crate::paths::migrate_forge_split(state_dir) {
        eprintln!(
            "[cadre] the GitHub plugin migration failed; original settings retained: {error}"
        );
    }
}

/// [`migrate_state_dir`], plus enabling Core, Git and the built-in providers once for real
/// daemon roots. Synthetic roots without `PackageRoots::builtin` keep their fixture state.
fn migrate_roots(roots: &PackageRoots) {
    migrate_state_dir(&roots.state_dir);
    if roots.builtin.is_some() {
        if let Err(error) = crate::paths::migrate_provider_split(&roots.state_dir) {
            eprintln!(
                "[cadre] the provider plugin migration failed; original settings retained: {error}"
            );
        }
        if let Err(error) = crate::paths::migrate_git_default(&roots.state_dir) {
            eprintln!(
                "[cadre] the Git plugin default migration failed; original settings retained: {error}"
            );
        }
        if let Err(error) = crate::paths::migrate_core_default(&roots.state_dir) {
            eprintln!(
                "[cadre] the Core plugin default migration failed; original settings retained: {error}"
            );
        }
    }
}

/// The wire's `source` enum from the record's string.
///
/// `installed.json` keeps `source` as a `String` so an index written by a newer build, naming a
/// source this one does not know, still loads (see `crate::paths::InstalledPluginRecord`). The wire
/// enum has no "unknown" member, so such a record is reported as `path` -- the source that claims
/// the least: no registry, no URL, nothing the app shipped -- and the substitution is logged once
/// per plugin per daemon rather than once per read, since every roster answer would otherwise
/// repeat it.
fn install_source(plugin_id: &str, source: &str) -> PluginInstallSource {
    serde_json::from_value(serde_json::Value::String(source.to_string())).unwrap_or_else(|_| {
        static WARNED: std::sync::Mutex<std::collections::BTreeSet<String>> = std::sync::Mutex::new(std::collections::BTreeSet::new());
        let first_time = WARNED.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(plugin_id.to_string());
        if first_time {
            eprintln!("[cadre] {plugin_id}: installed.json names a source this build does not know ({source:?}); reported as \"path\"");
        }
        PluginInstallSource::Path
    })
}

/// Is one plugin turned on for this machine, right now?
///
/// The **one** reading of `plugins.json` every gate goes through — the local host's plugin branch,
/// and the Asset Studio router. A second transcription
/// of `read_enabled_plugins(..).contains(..)` is a second answer to "is this plugin on", and the
/// failure it produces is the silent one: a surface that refuses a call while still handing the
/// plugin's secret to every process it launches.
///
/// Read per call rather than cached, which is [`PluginsStore`]'s own rule, and **fail-closed** for
/// a file that cannot be read or parsed — that is `read_enabled_plugins`' direction, inherited here
/// rather than restated.
#[must_use]
pub fn is_enabled(state_dir: &Path, plugin_id: &str) -> bool {
    crate::paths::read_enabled_plugins(state_dir).contains(plugin_id)
}

/// The refusal [`PluginsStore::set_enabled`] makes for an id no package in either root has.
///
/// A payload on the `io::Error` rather than an `ErrorKind`, the same reason `StaleModelList` and
/// `StaleProviderConfig` are: this is a refusal a caller can act on (stop offering the toggle),
/// and folding it into a generic "could not save" would erase that.
#[derive(Debug)]
pub struct UnknownPlugin(pub String);

/// The refusal [`PluginsStore::set_enabled_answering`] makes for an answer to a question about a
/// version that is no longer installed.
///
/// A payload rather than an `ErrorKind`, for [`UnknownPlugin`]'s reason: a caller can act on this
/// (re-read the roster, ask again), and folding it into a generic "could not save" would erase that.
#[derive(Debug)]
pub struct StalePermissionAnswer {
    pub plugin_id: String,
}

impl std::error::Error for StalePermissionAnswer {}

impl std::fmt::Display for StalePermissionAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} has changed since that screen was shown, so the answer was not applied. Reopen the Plugin Store to see what it asks for now.",
            self.plugin_id
        )
    }
}

impl std::fmt::Display for UnknownPlugin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "\"{}\" is not a plugin this machine has", self.0)
    }
}

impl std::error::Error for UnknownPlugin {}

/// Is this the refusal [`PluginsStore::set_enabled`] makes for an id it does not recognise?
#[must_use]
pub fn is_unknown_plugin(err: &std::io::Error) -> bool {
    err.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync + 'static>::is::<UnknownPlugin>)
}

/// Whether this is [`StalePermissionAnswer`] — an answer about a version that is no longer
/// installed. The caller is told, rather than having the answer silently dropped.
#[must_use]
pub fn is_stale_permission_answer(err: &std::io::Error) -> bool {
    err.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync + 'static>::is::<StalePermissionAnswer>)
}

/// The answer to one `machine.plugins.*` command, or `None` when it is not one of them.
///
/// Same shape as [`crate::models::answer`], used by the local [`DaemonHost`].
///
/// **A refused or failed write is answered, never dropped** — the same rule `crate::models::answer`
/// states, for the identical failure mode: a refusal the caller cannot see reads as a daemon that
/// does not know the command, and the client sits on its deadline instead of learning why.
///
/// [`DaemonHost`]: crate::host::DaemonHost
#[must_use]
pub fn answer(
    store: &PluginsStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachinePluginsReadCmd(cmd) => Some(result(
            store,
            Some(cmd.machine_id.clone()),
            cmd.request_id.clone(),
        )),
        ClientCommand::MachinePluginsConfigReadCmd(cmd) => Some(config_result(
            store,
            &cmd.machine_id,
            &cmd.plugin_id,
            cmd.request_id.clone(),
            now,
        )),
        ClientCommand::MachinePluginsConfigWriteCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can change a plugin's settings",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.write_config(&cmd.plugin_id, &cmd.values, cmd.secrets.as_ref()) {
                Ok(()) => Some(config_result(
                    store,
                    &cmd.machine_id,
                    &cmd.plugin_id,
                    cmd.request_id.clone(),
                    now,
                )),
                Err(err)
                    if is_unknown_plugin(&err)
                        || err.kind() == std::io::ErrorKind::InvalidInput =>
                {
                    Some(error(&err.to_string(), cmd.request_id.clone(), now))
                }
                Err(err) => Some(error(
                    &format!("this plugin's settings could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        ClientCommand::MachinePluginsSetEnabledCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can turn a plugin on or off",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            let changed = if let Some(skill) = &cmd.skill {
                if cmd.answering.is_some()
                    || !crate::agent_skills::is_agent_name(skill)
                    || !store.package(&cmd.plugin_id).is_some_and(|package| {
                        package
                            .manifest
                            .skills
                            .iter()
                            .flatten()
                            .any(|entry| entry.name == *skill)
                    })
                {
                    return Some(error(
                        "this package does not provide that skill",
                        cmd.request_id.clone(),
                        now,
                    ));
                }
                crate::paths::set_skill_enabled(
                    store.state_dir(),
                    &cmd.plugin_id,
                    skill,
                    cmd.enabled,
                )
            } else {
                store.set_enabled_answering(&cmd.plugin_id, cmd.enabled, cmd.answering.as_deref())
            };
            match changed {
                // The state *after* the write, so a client never has to re-read to learn what it
                // now has -- the same guarantee `machine.models.result` gives after a write.
                Ok(()) => Some(result(
                    store,
                    Some(cmd.machine_id.clone()),
                    cmd.request_id.clone(),
                )),
                // Both refusals a caller can act on: an id this machine has no package for, and an
                // answer about a version that has since been replaced. Each carries its own sentence
                // -- `Display` on the payload -- so the reader is told which one happened rather than
                // being handed a generic failure.
                Err(err) if is_unknown_plugin(&err) || is_stale_permission_answer(&err) => {
                    Some(error(&err.to_string(), cmd.request_id.clone(), now))
                }
                Err(err) => Some(error(
                    &format!("this machine's plugin state could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

fn config_result(
    store: &PluginsStore,
    machine_id: &str,
    plugin_id: &str,
    request_id: Option<String>,
    now: &dyn Fn() -> String,
) -> DaemonEvent {
    match store.read_config(plugin_id) {
        Ok(view) => DaemonEvent::MachinePluginsConfigResult(MachinePluginsConfigResult {
            r#type: MachinePluginsConfigResult::TYPE.to_string(),
            machine_id: machine_id.to_string(),
            plugin_id: plugin_id.to_string(),
            request_id,
            values: view.values,
            secrets_set: view.secrets_set,
            detected: (!view.detected.is_empty()).then_some(view.detected),
        }),
        Err(err) => error(&err.to_string(), request_id, now),
    }
}

/// One roster snapshot. `machine_id` is absent only for a snapshot no command asked for -- an
/// install's broadcast -- which is the case the wire's optional field exists for.
fn result(
    store: &PluginsStore,
    machine_id: Option<String>,
    request_id: Option<String>,
) -> DaemonEvent {
    let view = store.list();
    DaemonEvent::MachinePluginsResult(MachinePluginsResult {
        supports_project_context: Some(true),
        // Every level a call can name on the wire. `App` is not a level a daemon serves: an
        // app-level contribution has no service to call.
        supported_levels: Some(vec![
            PluginScopeLevel::Machine,
            PluginScopeLevel::Project,
            PluginScopeLevel::Session,
        ]),
        r#type: MachinePluginsResult::TYPE.to_string(),
        machine_id,
        request_id,
        revision: None,
        plugins: view.plugins,
        broken: Some(view.broken),
        // Never filled by a daemon: `unreadable` is what a *reader* reports about entries it could
        // not read. The daemon refuses a package up front and says so in `broken`, with a category.
        unreadable: None,
        // Empty here and filled in by whoever knows: a `PluginsStore` is one read of two directories
        // and holds no installs, while `PluginsShared` owns them (`PluginsShared::installing`) and
        // stamps this on every answer it makes. `Some(empty)` rather than `None` so a client reading
        // a store-only answer sees "no installs in flight" and not "a daemon that does not report them".
        installing: Some(Vec::new()),
        // Absent unless an install's own reply fills it in ([`PluginsShared::roster_snapshot`]): a
        // `PluginsStore` read installed nothing, and this field names the package one install put
        // there. `None` rather than a placeholder, since absent is what the wire means by "not an
        // install's answer".
        installed: None,
    })
}

/// See `crate::models::error` — the same out-of-band `session.event{kind: error}` channel, reused
/// here rather than copied into a second sentinel: `"vcs"` is already the id every client
/// recognises as "not a session you can attach to", and a second one for plugins would be a second
/// thing every client has to learn.
fn error(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent {
            kind: EventKind::Error,
            data: Some(serde_json::json!({ "message": message })),
        },
    })
}

/// A plugin whose `plugin.call`s the daemon routes to a service. Godot Play runs its
/// service in Rust; Asset Studio supervises its own Node child; every other `node` service goes
/// through the one generic [`node_service::Router`].
///
/// Both routers already have exactly this shape; naming it is what lets one dispatch serve them on
/// the local socket *and* over a relay binding. Without it each surface carries one twenty-line
/// block per service plugin -- which is how the local host came to hold two identical ones -- and
/// the two surfaces drift the first time a third plugin is added to one of them.
pub trait ServicePlugin: Send + Sync {
    /// Real supervised background activity, used by the keep-awake monitor.
    fn has_active_work(&self) -> bool {
        false
    }
    /// A local connection disappeared. Most stateless plugins have nothing to release.
    fn on_disconnect(&self, _connection_id: &str) {}
    /// See `asset_studio::Router::generation`: read beside the enabled check, then carried into the
    /// call, so a disable landing in between is caught rather than borrowed from.
    fn generation(&self) -> u64;

    /// Bring the admission gate into line with the persisted roster. A disable revokes every live
    /// capability and stops the child now, not on the next call.
    fn set_enabled(&self, enabled: bool);

    /// Answer one call under the generation its caller read.
    ///
    /// An **owned** future, because every caller spawns it: the routers are `Clone` and hold their
    /// own state behind an `Arc`, so the work must not borrow the registry it was looked up in.
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()>;

    /// Handle a plugin-owned `plugin.message` custom frame (`#120`). Non-native routers refuse it.
    fn handle_message(
        &self,
        msg: cadre_protocol::generated::PluginMessage,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        _generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let synthetic = PluginCall {
            r#type: PluginCall::TYPE.to_owned(),
            context: msg.context,
            plugin_id: msg.plugin_id,
            contribution_id: msg.contribution_id,
            instance_id: msg.instance_id,
            method: format!("message:{}", msg.topic),
            params: msg.payload,
            request_id: msg.request_id,
        };
        self.refuse(
            ctx.as_ref(),
            &synthetic,
            "This plugin service does not accept custom plugin.message frames.",
        );
        Box::pin(async {})
    }

    /// [`Self::handle_authorized`], with a signal the caller notifies when it stops waiting (a
    /// timeout). A router that can stop the work it started does; the default ignores the signal,
    /// which is what every router that predates cancellation does.
    fn handle_cancellable(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        generation: u64,
        _cancel: Arc<tokio::sync::Notify>,
    ) -> futures::future::BoxFuture<'static, ()> {
        self.handle_authorized(call, ctx, generation)
    }

    /// Handle cancellation only after the router verifies ownership of the pending operation.
    /// Routers without owner-scoped cancellation leave the call on the normal admission path.
    fn handle_owned_cancellation(
        &self,
        _call: &PluginCall,
        _ctx: &dyn cadre_fs::ReplyContext,
    ) -> bool {
        false
    }

    /// The `plugin.error` a call gets when it is not routed at all -- the plugin is off, or the call
    /// named another machine. Per plugin because each router builds its own envelope.
    fn refuse(&self, ctx: &dyn cadre_fs::ReplyContext, call: &PluginCall, message: &str);

    /// Whether `method` changes something, by this router's own classification -- `Some(false)`
    /// only for a method it knows is a read.
    ///
    /// What decides whether an agent's tool call asks a person first (`crate::agent_tools`): a
    /// manifest's word that a tool only reads is not trusted for a method the router itself calls a
    /// write, so a package cannot label a write `read` to skip the approval. `None` -- a router that
    /// has not classified its methods -- asks.
    fn writes(&self, _method: &str) -> Option<bool> {
        None
    }
}

impl ServicePlugin for crate::asset_studio::Router {
    fn has_active_work(&self) -> bool {
        self.supervisor().has_active_work()
    }

    fn generation(&self) -> u64 {
        crate::asset_studio::Router::generation(self)
    }

    fn set_enabled(&self, enabled: bool) {
        crate::asset_studio::Router::set_enabled(self, enabled);
    }

    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move { router.handle_authorized(call, ctx, generation).await })
    }

    fn refuse(&self, ctx: &dyn cadre_fs::ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }

    /// The router's own write list (`access_of`), for a method it routes at all.
    fn writes(&self, method: &str) -> Option<bool> {
        crate::asset_studio::router::METHODS
            .contains(&method)
            .then(|| crate::asset_studio::router::access_of(method) == cadre_fs::FsAccess::Write)
    }
}

impl ServicePlugin for node_service::Router {
    fn has_active_work(&self) -> bool {
        self.supervisor().has_active_work()
    }

    fn generation(&self) -> u64 {
        node_service::Router::generation(self)
    }

    fn set_enabled(&self, enabled: bool) {
        node_service::Router::set_enabled(self, enabled);
    }

    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move { router.handle_authorized(call, ctx, generation).await })
    }

    fn handle_cancellable(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        generation: u64,
        cancel: Arc<tokio::sync::Notify>,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            router
                .handle_cancellable(call, ctx, generation, cancel)
                .await
        })
    }

    fn refuse(&self, ctx: &dyn cadre_fs::ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }

    /// The manifest's own method list, which is what this router admits and authorizes by.
    fn writes(&self, method: &str) -> Option<bool> {
        if let Some(write) = crate::move_films::Manager::writes(&self.spec().plugin_id, method) {
            return Some(write);
        }
        self.spec()
            .methods
            .iter()
            .find(|candidate| candidate.name == method)
            .map(|candidate| candidate.write)
    }
}

/// The sentence a call below its contribution's `scope.min` is refused with, or `None` to admit it.
///
/// Checked after the enabled bit and before any service sees the call, on both surfaces: a
/// contribution declares the shallowest level it works at (a directory, a chat), and a client
/// cannot call a project service with bare machine anchors, whatever else it may do. A
/// contribution the manifest does not declare is admitted here -- the router decides whether it
/// exists. `manifest` is the roster's entry for `call.plugin_id`, read by the caller
/// ([`PluginsShared::scope_refusal`]) so the name in the sentence and the scope it is refused by
/// come from one snapshot of the package. **The fence therefore depends on the roster**: a plugin
/// the roster does not hold gets no fence at all, and only the router's own authorization answers.
#[must_use]
pub fn scope_refusal(manifest: &PluginManifest, call: &PluginCall) -> Option<String> {
    use cadre_protocol::plugin_anchors::{contribution_scope, level_at_least, plugin_level_of};
    let scope = contribution_scope(manifest, &call.contribution_id)?;
    if level_at_least(plugin_level_of(&call.context), scope.min) {
        return None;
    }
    let needs = match scope.min {
        PluginScopeLevel::Session => "a chat",
        PluginScopeLevel::Project => "a project directory or a chat",
        PluginScopeLevel::Machine | PluginScopeLevel::App => "a machine",
    };
    Some(format!("{} needs {needs} for this call.", manifest.name))
}

/// The wire's install source as [`install::InstallSource`].
///
/// A total mapping rather than a fallible one: every arm the schema has is a source this daemon
/// understands. All three resolve in [`PluginsShared::install`], which is also where each one's
/// refusals are worded -- a `registry` source's base URL, id and version are held to their shapes
/// there, beside the archive's, rather than half-checked here.
fn requested_source(source: &PluginInstallRequest) -> install::InstallSource {
    match source {
        PluginInstallRequest::PluginInstallSourceRegistry(from) => {
            install::InstallSource::Registry {
                registry: from.registry.clone(),
                plugin_id: from.plugin_id.clone(),
                version: from.version.clone(),
            }
        }
        PluginInstallRequest::PluginInstallSourceUrl(from) => {
            install::InstallSource::Url(from.url.clone())
        }
        PluginInstallRequest::PluginInstallSourcePath(from) => {
            install::InstallSource::Path(PathBuf::from(&from.path))
        }
    }
}

/// The two sentences a `plugin.call` nothing routed is refused with: `manifest` is the roster's
/// entry for `plugin_id` when it has one. See [`PluginsShared::unrouted_refusal`] for when each
/// applies; this is the wording, in one place, so a host with no roster can say the second.
#[must_use]
pub fn unrouted_refusal(manifest: Option<&PluginManifest>, plugin_id: &str) -> String {
    match manifest {
        Some(manifest) => format!("This machine cannot run {}.", manifest.name),
        None => format!("This machine has no plugin \"{plugin_id}\"."),
    }
}

/// What the local socket and every relay binding share about this machine's plugins, so a roster
/// write on one surface is the same write on the other: one revision counter, one studio to
/// settle, one Node runtime store, one state directory.
///
/// The local `SessionHost` used to own the counter and the settlement inline; that was fine while
/// nothing else answered the roster, and it stopped being fine the moment a relay collaborator
/// could. Two counters would number two windows' snapshots in the reverse order of their writes,
/// and a disable over a relay that did not settle the studio would leave the service running and
/// every download token live for a plugin the roster says is off.
type FileStamp = Option<(Option<std::time::SystemTime>, u64)>;

#[derive(Clone, Debug, PartialEq, Eq)]
struct RosterStamp {
    installed_index: FileStamp,
    plugins_dir: FileStamp,
    bundled_dir: FileStamp,
    manifests: Vec<(PathBuf, FileStamp)>,
}

struct CachedRoster {
    stamp: RosterStamp,
    roster: std::sync::Arc<packages::Roster>,
}

fn path_stamp(path: &Path) -> FileStamp {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

fn is_valid_plugin_topic(topic: &str) -> bool {
    !topic.is_empty()
        && topic.len() <= 128
        && topic.as_bytes()[0].is_ascii_alphanumeric()
        && topic
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub struct PluginsShared {
    roots: PackageRoots,
    /// When this shared half was built -- the daemon's start, in practice -- which is what every
    /// store built from it stamps on a bundled package's `installedAt`.
    started_at: String,
    /// Monotonic per daemon lifetime, stamped on every roster answer and bumped by every write.
    revision: std::sync::Mutex<i64>,
    /// The service plugins this daemon can route to, by id. Attached by whichever host is built
    /// first -- a registry rather than builder fields, so the local host can attach a router to a
    /// `PluginsShared` the relay chain already holds, and so adding a third service plugin is one
    /// line in the composition rather than a field, a match arm and a settle call in two files.
    services: std::sync::Mutex<BTreeMap<String, Arc<dyn ServicePlugin>>>,
    /// The installs in flight, by key -- what makes a second install of one package wait for the
    /// first rather than race it into the same directory. See [`install`].
    installs: std::sync::Mutex<BTreeMap<String, Arc<install::InFlight>>>,
    /// Cached roster validated on every lookup by the mtimes of the package roots, `installed.json`,
    /// and each loaded package's `manifest.json`. Skips full directory walks on every `plugin.call`
    /// while remaining fresh across installs, uninstalls, and in-place manifest edits.
    roster_cache: std::sync::Mutex<Option<CachedRoster>>,
    node: Arc<std::sync::OnceLock<Arc<crate::node_runtime::NodeRuntimeStore>>>,
    /// Answers `machine.computerUse.*`, attached like [`Self::node`] and for its reason: both
    /// surfaces -- the local socket and every relay binding -- answer from this one store.
    computer_use: std::sync::OnceLock<Arc<crate::computer_use::ComputerUseStore>>,
    /// What an install needs from the daemon around it -- the downloader, the authorizer factory, the
    /// Node runtime, the platform, the cap. Attached like [`Self::node`] rather than taken as a
    /// constructor argument, and for the same reason: `PluginsShared` is built at boot **before** the
    /// routers and the authorizer chain it would need exist, and a required argument would make every
    /// caller that only reads a roster (`with_models`, and a dozen tests) build an installer first.
    /// Absent means this daemon cannot install, which [`Self::answer_install`] says out loud rather
    /// than leaving the caller to a timeout.
    install_deps: std::sync::OnceLock<Arc<install::InstallDeps>>,
    /// Where a write's uncorrelated copy goes, so every *local* window updates; relay viewers hear
    /// through the same broadcast, which the forwarders subscribe to.
    manager: cadre_daemon::SessionManager,
    /// Which providers the plugins have turned off, pushed to the adapter registry whenever the
    /// services settle (`crate::provider_gate`). Unset everywhere but the daemon's own composition.
    provider_gate: std::sync::OnceLock<Arc<crate::provider_gate::ProviderGate>>,
    /// Shared microkernel Service Bus pre-seeded with built-in kernel services (`cadre.fs`,
    /// `cadre.kv`, `cadre.tools`, `cadre.history`, `cadre.sessions`, `cadre.peer`,
    /// `cadre.credentials`, `cadre.settings`) and mediating all native plugin services & hooks.
    service_bus: cadre_plugin_host::ServiceBus,
    /// Owned anchor for the weak reference held by the `SessionManager::on_event` bridge;
    /// dropping `PluginsShared` automatically silences the bridge without an `Arc` cycle.
    _session_events_bus: Arc<cadre_plugin_host::ServiceBus>,
    /// Dynamic tool registry exposed as `cadre.tools` on [`Self::service_bus`].
    kernel_tools: Arc<cadre_plugin_host::KernelToolsService>,
    /// Kernel `cadre.sessions` bridge, held so native plugin disposal immediately releases leases.
    kernel_sessions: Arc<kernel_bridge::KernelSessionsService>,
    /// Late-bound kernel cells backing `cadre.history`, `cadre.peer`, `cadre.credentials`,
    /// `cadre.runtime`, `cadre.authz`, `cadre.inference`, and `CADRE_MACHINE_ID` /
    /// `CADRE_CONFIG_DIR` on spawned native plugin workers.
    history_cell: Arc<std::sync::OnceLock<Arc<crate::history::HistoryService>>>,
    peer_cell: Arc<std::sync::OnceLock<Arc<dyn crate::peer::PeerCalls>>>,
    machine_id_cell: Arc<std::sync::OnceLock<String>>,
    config_dir_cell: Arc<std::sync::OnceLock<PathBuf>>,
    providers_cell: Arc<std::sync::OnceLock<Arc<crate::providers::ProvidersStore>>>,
    authorizer_cell: Arc<std::sync::OnceLock<crate::asset_studio::StudioAuthorizer>>,
    registry_cell: Arc<std::sync::OnceLock<Arc<cadre_daemon::AdapterRegistry>>>,
    advertised_models_cell: Arc<std::sync::OnceLock<crate::models::AdvertisedModels>>,
    /// Callback invoked on every roster mutation so `AgentTools` pushes live
    /// `notifications/tools/list_changed` SSE updates to connected MCP sessions.
    on_tools_changed: std::sync::OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

impl std::fmt::Debug for PluginsShared {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginsShared")
            .field("roots", &self.roots)
            .finish_non_exhaustive()
    }
}

/// What a roster or Node answer asks its caller to do with it.
pub struct Answered {
    pub event: DaemonEvent,
    /// A write: the uncorrelated copy has already been broadcast to every local window.
    pub changed: bool,
}

impl PluginsShared {
    /// Over the roots this process can see (`PackageRoots::discover`) and `state_dir`.
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>, manager: cadre_daemon::SessionManager) -> Self {
        Self::with_roots(PackageRoots::discover(state_dir), manager)
    }

    /// Over exactly these roots. The state dir's one-off migration runs here, once, so the store
    /// built for every later ask has nothing to write.
    #[must_use]
    pub fn with_roots(roots: PackageRoots, manager: cadre_daemon::SessionManager) -> Self {
        migrate_roots(&roots);
        let service_bus = cadre_plugin_host::ServiceBus::new();
        service_bus
            .register_kernel_service("cadre.fs", Arc::new(cadre_plugin_host::KernelFsService));
        service_bus.register_kernel_service(
            "cadre.kv",
            Arc::new(cadre_plugin_host::KernelKvService::new(&roots.state_dir)),
        );
        let kernel_tools = Arc::new(cadre_plugin_host::KernelToolsService::default());
        service_bus.register_kernel_service(
            "cadre.tools",
            Arc::clone(&kernel_tools) as Arc<dyn cadre_plugin_host::ServiceHandler>,
        );
        let node_cell = Arc::new(std::sync::OnceLock::new());
        let history_cell = Arc::new(std::sync::OnceLock::new());
        let peer_cell = Arc::new(std::sync::OnceLock::new());
        let machine_id_cell = Arc::new(std::sync::OnceLock::new());
        let config_dir_cell = Arc::new(std::sync::OnceLock::new());
        let providers_cell = Arc::new(std::sync::OnceLock::new());
        let authorizer_cell = Arc::new(std::sync::OnceLock::new());
        let registry_cell = Arc::new(std::sync::OnceLock::new());
        let advertised_models_cell = Arc::new(std::sync::OnceLock::new());
        service_bus.register_kernel_service(
            "cadre.history",
            Arc::new(kernel_bridge::KernelHistoryService::new(Arc::clone(
                &history_cell,
            ))),
        );
        let kernel_sessions = Arc::new(kernel_bridge::KernelSessionsService::new(
            manager.clone(),
            Arc::clone(&config_dir_cell),
            Arc::clone(&machine_id_cell),
        ));
        service_bus.register_kernel_service(
            "cadre.sessions",
            Arc::clone(&kernel_sessions) as Arc<dyn cadre_plugin_host::ServiceHandler>,
        );
        service_bus.register_kernel_service(
            "cadre.peer",
            Arc::new(kernel_bridge::KernelPeerService::new(
                Arc::clone(&peer_cell),
                Arc::clone(&machine_id_cell),
            )),
        );
        service_bus.register_kernel_service(
            "cadre.credentials",
            Arc::new(kernel_bridge::KernelCredentialsService::new(
                roots.state_dir.clone(),
                Arc::clone(&providers_cell),
            )),
        );
        service_bus.register_kernel_service(
            "cadre.settings",
            Arc::new(kernel_bridge::KernelSettingsService::new(
                roots.state_dir.clone(),
            )),
        );
        service_bus.register_kernel_service(
            "cadre.runtime",
            Arc::new(kernel_bridge::KernelRuntimeService::new(Arc::clone(
                &node_cell,
            ))),
        );
        service_bus.register_kernel_service(
            "cadre.authz",
            Arc::new(kernel_bridge::KernelAuthzService::new(Arc::clone(
                &authorizer_cell,
            ))),
        );
        service_bus.register_kernel_service(
            "cadre.inference",
            Arc::new(kernel_bridge::KernelInferenceService::new(
                Arc::clone(&registry_cell),
                Arc::clone(&advertised_models_cell),
            )),
        );
        // Relay plugin-emitted `client.event` pushes onto `SessionManager::broadcast` as
        // `DaemonEvent::PluginEvent` (#120), stamping the kernel-authenticated plugin & machine id.
        {
            let broadcast_manager = manager.clone();
            let broadcast_machine = Arc::clone(&machine_id_cell);
            service_bus.subscribe_kernel_event(
                "client.event",
                Arc::new(move |_bus_topic, source_plugin, envelope| {
                    if source_plugin.is_empty() || source_plugin == "cadre.kernel" {
                        return;
                    }
                    let Some(topic) = envelope
                        .get("topic")
                        .and_then(serde_json::Value::as_str)
                        .filter(|t| is_valid_plugin_topic(t))
                    else {
                        return;
                    };
                    let mut context: cadre_protocol::generated::PluginContextRef = envelope
                        .get("context")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or(cadre_protocol::generated::PluginContextRef {
                            machine_id: String::new(),
                            session_id: None,
                            workspace_path: None,
                        });
                    // Stamp this daemon's authenticated machine id so a plugin cannot spoof another.
                    if let Some(mid) = broadcast_machine.get() {
                        context.machine_id = mid.clone();
                    } else if context.machine_id.is_empty() {
                        context.machine_id = "local".into();
                    }
                    let payload = envelope.get("payload").cloned();
                    // Deliver `plugin.event` only to local loopback subscribers so arbitrary
                    // plugin push payloads cannot leak across relay uplinks to remote viewers.
                    broadcast_manager.broadcast_local(DaemonEvent::PluginEvent(
                        cadre_protocol::generated::PluginEvent {
                            r#type: cadre_protocol::generated::PluginEvent::TYPE.to_owned(),
                            context,
                            plugin_id: source_plugin.to_owned(),
                            topic: topic.to_owned(),
                            payload,
                        },
                    ));
                }),
            );
        }
        // Forward compact session lifecycle & state transitions onto `ServiceBus` so extracted
        // native orchestrator plugins (`project-coordinator`, `game-build`) can track managed
        // worker activity without reading transcript payloads.
        let session_events_bus = Arc::new(service_bus.clone());
        {
            let weak_bus = Arc::downgrade(&session_events_bus);
            let _unsubscribe = manager.on_event(move |event| {
                let Some(bus) = weak_bus.upgrade() else {
                    return;
                };
                match event {
                    DaemonEvent::SessionLifecycle(ev) => {
                        let payload = serde_json::json!({
                            "sessionId": ev.session_id,
                            "change": ev.change,
                        });
                        bus.publish_event("session.lifecycle", "cadre.kernel", &payload);
                    }
                    DaemonEvent::SessionEvent(ev) => match ev.event.kind {
                        cadre_protocol::generated::EventKind::StateUpdate => {
                            let state = ev
                                .event
                                .data
                                .as_ref()
                                .and_then(|d| d.get("state"))
                                .and_then(serde_json::Value::as_str);
                            let payload = serde_json::json!({
                                "sessionId": ev.session_id,
                                "kind": "state_update",
                                "state": state,
                            });
                            bus.publish_event("session.state", "cadre.kernel", &payload);
                        }
                        cadre_protocol::generated::EventKind::Error => {
                            let payload = serde_json::json!({
                                "sessionId": ev.session_id,
                                "kind": "error",
                            });
                            bus.publish_event("session.state", "cadre.kernel", &payload);
                        }
                        _ => {}
                    },
                    _ => {}
                }
            });
        }
        Self {
            roots,
            started_at: now_rfc3339(),
            revision: std::sync::Mutex::new(0),
            services: std::sync::Mutex::new(BTreeMap::new()),
            installs: std::sync::Mutex::new(BTreeMap::new()),
            roster_cache: std::sync::Mutex::new(None),
            node: node_cell,
            computer_use: std::sync::OnceLock::new(),
            install_deps: std::sync::OnceLock::new(),
            manager,
            provider_gate: std::sync::OnceLock::new(),
            service_bus,
            _session_events_bus: session_events_bus,
            kernel_tools,
            kernel_sessions,
            history_cell,
            peer_cell,
            machine_id_cell,
            config_dir_cell,
            providers_cell,
            authorizer_cell,
            registry_cell,
            advertised_models_cell,
            on_tools_changed: std::sync::OnceLock::new(),
        }
    }

    /// Register a callback invoked whenever the plugin roster changes (enable/disable/install/uninstall).
    pub fn set_on_tools_changed(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.on_tools_changed.set(cb);
    }

    /// Drive `gate` from this machine's plugins, starting now. See [`crate::provider_gate`].
    #[must_use]
    pub fn with_provider_gate(self, gate: Arc<crate::provider_gate::ProviderGate>) -> Self {
        let _ = self.provider_gate.set(gate);
        self.settle_provider_gate();
        self
    }

    /// Recompute which providers are turned off. Only where the roots carry the built-in provider
    /// packages: over roots without them every provider would read as missing, which is a fact
    /// about the roots a test chose, not about the machine.
    fn settle_provider_gate(&self) {
        let Some(gate) = self.provider_gate.get() else {
            return;
        };
        if self.roots.builtin.is_none() {
            return;
        }
        let enabled = match crate::paths::provider_split_recorded(&self.roots.state_dir) {
            Some(true) => crate::paths::read_enabled_plugins(&self.roots.state_dir),
            // **Fail open until the migration is on record.** Its write never landed -- an
            // unwritable state dir -- so the providers are missing from the set because of a disk
            // problem, not because somebody turned them off, and that must not stop Claude.
            Some(false) => {
                let mut enabled = crate::paths::read_enabled_plugins(&self.roots.state_dir);
                for (id, _) in builtin_providers::MANIFESTS {
                    enabled.insert(id.to_string());
                }
                enabled
            }
            // An unreadable `plugins.json` says nothing about what was decided. A gate that has an
            // answer keeps it -- a provider somebody turned off stays off -- and only a gate that
            // has never had one (this daemon's first read) opens, as an unmigrated machine would.
            None if gate.has_answer() => return,
            None => builtin_providers::MANIFESTS
                .iter()
                .map(|(id, _)| (*id).to_string())
                .collect(),
        };
        let roster = self.roster();
        let blocked = extensions::blocked_reasons(&roster, &enabled);
        gate.set(crate::provider_gate::compute(&roster, &enabled, &blocked));
    }

    /// A store over this half's roots, stamping bundled entries with this half's start. A pure
    /// read: the migration ran in the constructor, and nothing here writes.
    fn store(&self) -> PluginsStore {
        PluginsStore::already_migrated(self.roots.clone()).installed_since(self.started_at.clone())
    }

    fn roster_cached(&self) -> Arc<packages::Roster> {
        let installed_index_path =
            crate::paths::installed_plugins_index_path(&self.roots.state_dir);
        let plugins_dir_path = crate::paths::plugins_dir(&self.roots.state_dir);
        let installed_index = path_stamp(&installed_index_path);
        let plugins_dir = path_stamp(&plugins_dir_path);
        let bundled_dir = self.roots.bundled.as_deref().and_then(path_stamp);
        {
            let cache = self
                .roster_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = cache.as_ref() {
                if cached.stamp.installed_index == installed_index
                    && cached.stamp.plugins_dir == plugins_dir
                    && cached.stamp.bundled_dir == bundled_dir
                    && cached
                        .stamp
                        .manifests
                        .iter()
                        .all(|(path, stamp)| path_stamp(path) == *stamp)
                {
                    return Arc::clone(&cached.roster);
                }
            }
        }
        let before_parse = std::time::SystemTime::now();
        let roster = Arc::new(self.store().roster());
        // Only cache clean rosters when no watched root or manifest changed during the parse and
        // none has a "racy clean" mtime within 2 seconds of `before_parse` (preventing pairing an
        // old parse with a same-second or mid-parse in-place edit).
        if roster.broken.is_empty() {
            let after_installed = path_stamp(&installed_index_path);
            let after_plugins = path_stamp(&plugins_dir_path);
            let after_bundled = self.roots.bundled.as_deref().and_then(path_stamp);
            let is_settled = |stamp: &FileStamp| match stamp {
                Some((Some(mtime), _)) => before_parse
                    .duration_since(*mtime)
                    .is_ok_and(|age| age >= std::time::Duration::from_secs(2)),
                Some((None, _)) => false,
                None => true,
            };
            let manifests: Vec<(PathBuf, FileStamp)> = roster
                .packages
                .values()
                .filter(|pkg| pkg.installed.source != "builtin")
                .map(|pkg| {
                    let manifest = pkg.dir.join("manifest.json");
                    let stamp = path_stamp(&manifest);
                    (manifest, stamp)
                })
                .collect();
            let roots_unchanged = after_installed == installed_index
                && after_plugins == plugins_dir
                && after_bundled == bundled_dir;
            let all_settled = is_settled(&installed_index)
                && is_settled(&plugins_dir)
                && is_settled(&bundled_dir)
                && manifests.iter().all(|(_, stamp)| is_settled(stamp));
            if roots_unchanged && all_settled {
                let stamp = RosterStamp {
                    installed_index,
                    plugins_dir,
                    bundled_dir,
                    manifests,
                };
                *self
                    .roster_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(CachedRoster {
                    stamp,
                    roster: Arc::clone(&roster),
                });
            }
        }
        roster
    }

    /// The roster's entry for `plugin_id`, read from the mtime-validated roster cache.
    #[must_use]
    pub fn package(&self, plugin_id: &str) -> Option<LoadedPackage> {
        self.roster_cached().packages.get(plugin_id).cloned()
    }

    /// A plugin's display name for a sentence a person reads; the id when the roster has no such
    /// plugin, which is what a plugin this daemon cannot see would have to be called anyway.
    #[must_use]
    pub fn plugin_name(&self, plugin_id: &str) -> String {
        self.package(plugin_id)
            .map_or_else(|| plugin_id.to_string(), |package| package.manifest.name)
    }

    /// Where `plugin_id`'s service child runs, read from the roster at every ask so a reinstalled
    /// package's new directory is what the next spawn runs.
    #[must_use]
    pub fn service_entry(&self, plugin_id: &str) -> Option<packages::ServiceEntry> {
        self.package(plugin_id)
            .and_then(|package| package.service_entry())
    }

    /// The sentence a `plugin.call` that **nothing routed** is refused with -- on both surfaces, so
    /// the local socket and a relay binding say the same thing about the same machine.
    ///
    /// A `plugin.call` is always addressed to a daemon service, so silence is never the right
    /// answer to one: a caller with no reply waits out its own deadline instead of being told no.
    /// Two cases, told apart because a person fixes them differently. The roster holds the plugin
    /// and no router was attached for it -- a plugin with no service at all, a `daemon` service this
    /// build does not compile in, a `node` package attached before its router existed: "This machine
    /// cannot run X." The roster does not hold it -- never installed, or a package that failed to
    /// load and so sits in `broken` rather than `packages` (the unbuilt-`dist/` checkout): "This
    /// machine has no plugin". The daemon's boot log names each broken entry and why.
    #[must_use]
    pub fn unrouted_refusal(&self, plugin_id: &str) -> String {
        unrouted_refusal(
            self.package(plugin_id)
                .as_ref()
                .map(|package| &package.manifest),
            plugin_id,
        )
    }

    /// [`scope_refusal`] against the roster's manifest for the call's plugin; a plugin the roster
    /// does not hold is admitted here, for the router to answer.
    #[must_use]
    pub fn scope_refusal(&self, call: &PluginCall) -> Option<String> {
        self.package(&call.plugin_id)
            .and_then(|package| scope_refusal(&package.manifest, call))
    }

    /// The sentence a call to a **blocked** plugin is refused with (see [`extensions`]), or `None`
    /// when it may run. Read from one roster snapshot and the persisted enabled set, per call, so
    /// installing or enabling a requirement takes effect on the next call.
    #[must_use]
    pub fn blocked_refusal(&self, plugin_id: &str) -> Option<String> {
        let roster = self.roster_cached();
        let name = roster.packages.get(plugin_id)?.manifest.name.clone();
        let enabled = crate::paths::read_enabled_plugins(&self.roots.state_dir);
        let reasons = extensions::blocked_reasons(&roster, &enabled).remove(plugin_id)?;
        Some(format!("{name} cannot run here: {}", reasons.join(" ")))
    }

    /// Attach one service plugin's router under its id.
    ///
    /// **First wins.** Nothing in the daemon attaches twice -- `daemon.rs` builds one router per
    /// plugin and hands each to this once -- and a composition that did would be answering calls
    /// from one router while settling another, which is the disagreement this whole type exists to
    /// prevent rather than one it could resolve by taking the later value.
    pub fn set_service(&self, plugin_id: impl Into<String>, service: Arc<dyn ServicePlugin>) {
        let plugin_id = plugin_id.into();
        {
            let mut services = self
                .services
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            services.entry(plugin_id).or_insert(service);
        }
        self.settle_services();
    }

    /// Sample service activity without holding the registry lock during plugin work.
    pub(crate) fn has_active_work(&self) -> bool {
        let services: Vec<_> = self
            .services
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        services.iter().any(|service| service.has_active_work())
    }

    /// Attach `service` under `plugin_id`, **settling whatever router was there**.
    ///
    /// [`Self::set_service`] is first-wins because nothing at boot attaches twice; an *install* does,
    /// and the router it displaces is the one thing first-wins cannot handle. A package upgraded in
    /// place keeps its id, so without this the registry would answer out of the old router -- whose
    /// `node` child is running against a directory the install has already replaced -- for the rest of
    /// the daemon's life, and nothing would ever settle it, because the registry no longer holds it.
    ///
    /// "Settle" is `ServicePlugin::set_enabled(false)`, the same call [`Self::settle_services`] makes
    /// on a disable: it stops the child and revokes every live capability. Forced to `false` rather
    /// than read from the roster, because the displaced router must stop whether or not the plugin
    /// stays enabled. Made **outside** the registry lock, for `settle_services`' reason: holding this
    /// lock across a supervisor's is how two locks become one deadlock.
    pub fn replace_service(&self, plugin_id: impl Into<String>, service: Arc<dyn ServicePlugin>) {
        let displaced = {
            let mut services = self
                .services
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            services.insert(plugin_id.into(), service)
        };
        if let Some(displaced) = displaced {
            displaced.set_enabled(false);
        }
        self.settle_services();
    }

    /// Settle `plugin_id`'s router and forget it -- what an uninstall does, since a package that is
    /// gone has nothing left to route to.
    ///
    /// A no-op for an id nothing routed, which is most uninstalls: a package with no service at all.
    pub fn detach_service(&self, plugin_id: &str) {
        let removed = {
            let mut services = self
                .services
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            services.remove(plugin_id)
        };
        if let Some(removed) = removed {
            removed.set_enabled(false);
        }
    }

    pub fn set_node_runtime(&self, node: Arc<crate::node_runtime::NodeRuntimeStore>) {
        let _ = self.node.set(node);
    }

    /// Attach the daemon's [`HistoryService`] to the `cadre.history` kernel bus service.
    pub fn set_history(&self, history: Arc<crate::history::HistoryService>) {
        let _ = self.history_cell.set(history);
    }

    /// Attach the daemon's peer bridge to the `cadre.peer` kernel bus service.
    pub fn set_peer(&self, peer: Arc<dyn crate::peer::PeerCalls>) {
        let _ = self.peer_cell.set(peer);
    }

    /// Stamp the local machine identifier for `cadre.peer` and `CADRE_MACHINE_ID`.
    pub fn set_machine_id(&self, machine_id: impl Into<String>) {
        let _ = self.machine_id_cell.set(machine_id.into());
    }

    /// Attach the daemon's [`ProvidersStore`] to the `cadre.credentials` kernel bus service.
    pub fn set_providers(&self, providers: Arc<crate::providers::ProvidersStore>) {
        let _ = self.providers_cell.set(providers);
    }

    /// Attach the daemon's `config_dir` for `CADRE_CONFIG_DIR` on spawned native plugin workers.
    pub fn set_config_dir(&self, config_dir: PathBuf) {
        let _ = self.config_dir_cell.set(config_dir);
    }

    /// Attach the daemon's [`StudioAuthorizer`] to the `cadre.authz` kernel bus service.
    pub fn set_authorizer(&self, authorizer: crate::asset_studio::StudioAuthorizer) {
        let _ = self.authorizer_cell.set(authorizer);
    }

    /// Attach the daemon's [`cadre_daemon::AdapterRegistry`] to `cadre.inference`.
    pub fn set_registry(&self, registry: Arc<cadre_daemon::AdapterRegistry>) {
        let _ = self.registry_cell.set(registry);
    }

    /// Attach the daemon's [`crate::models::AdvertisedModels`] callback to `cadre.inference`.
    pub fn set_advertised_models(&self, advertised: crate::models::AdvertisedModels) {
        let _ = self.advertised_models_cell.set(advertised);
    }

    /// Apply a declarative profile (`--profile minimal|dev|game-studio|gear-zero` or path to a
    /// `cadre.profile.toml`) plus optional `<state_dir>/profile.patch.toml` overlay to the
    /// persisted plugin enablement state.
    pub fn apply_profile(&self, profile_spec: Option<&str>) -> Result<Option<String>, String> {
        let patch_path = self.roots.state_dir.join("profile.patch.toml");
        if profile_spec.is_none() && !patch_path.is_file() {
            return Ok(None);
        }
        let mut base = cadre_plugin_host::BuiltinProfile::Dev;
        let mut patches = Vec::new();
        if let Some(spec) = profile_spec {
            let candidate = Path::new(spec);
            if candidate.is_file() {
                let patch = cadre_plugin_host::ResolvedProfile::load_patch_file(candidate)
                    .map_err(|err| format!("invalid profile `{spec}`: {err}"))?;
                patches.push(patch);
            } else {
                base = cadre_plugin_host::BuiltinProfile::parse(spec).ok_or_else(|| {
                    format!(
                        "unknown profile `{spec}` (expected minimal, dev, game-studio, gear-zero, or a TOML file)"
                    )
                })?;
            }
        }
        if patch_path.is_file() {
            patches.push(
                cadre_plugin_host::ResolvedProfile::load_patch_file(&patch_path)
                    .map_err(|err| format!("invalid profile.patch.toml: {err}"))?,
            );
        }
        let resolved = cadre_plugin_host::ResolvedProfile::compose(base, &patches)
            .map_err(|err| format!("failed to compose plugin profile: {err}"))?;
        let roster = self.roster_cached();
        for id in roster.packages.keys() {
            if resolved.enabled_plugins.contains(id) {
                let _ = crate::paths::set_plugin_enabled(&self.roots.state_dir, id, true);
            } else if profile_spec.is_some() {
                let _ = crate::paths::set_plugin_enabled(&self.roots.state_dir, id, false);
            }
        }
        self.settle_services();
        Ok(Some(resolved.name))
    }

    /// Answer `machine.computerUse.*` from `store`. First wins, as [`Self::set_node_runtime`] does.
    pub fn set_computer_use(&self, store: Arc<crate::computer_use::ComputerUseStore>) {
        let _ = self.computer_use.set(store);
    }

    #[must_use]
    pub fn computer_use(&self) -> Option<&Arc<crate::computer_use::ComputerUseStore>> {
        self.computer_use.get()
    }

    /// Answer one `machine.computerUse.*` command under `may_write`, or `None` when it is not one
    /// or this daemon has no store -- [`Self::answer_node`]'s shape, broadcast included.
    pub async fn answer_computer_use(
        &self,
        may_write: bool,
        now: &(dyn Fn() -> String + Send + Sync),
        command: &ClientCommand,
    ) -> Option<Answered> {
        let store = self.computer_use.get()?;
        let (event, changed) = crate::computer_use::answer(store, may_write, now, command).await?;
        if changed {
            if let DaemonEvent::MachineComputerUseResult(mut copy) = event.clone() {
                copy.request_id = None;
                self.manager
                    .broadcast(DaemonEvent::MachineComputerUseResult(copy));
            }
        }
        Some(Answered { event, changed })
    }

    /// Let this daemon install packages. **First wins**, as [`Self::set_node_runtime`] is: the daemon
    /// attaches one set at boot, and two installers over one plugins root would be two downloaders,
    /// two caps and two platforms writing the same `installed.json`.
    pub fn set_install_deps(&self, deps: Arc<install::InstallDeps>) {
        let _ = self.install_deps.set(deps);
    }

    #[must_use]
    pub fn with_service(
        self,
        plugin_id: impl Into<String>,
        service: Arc<dyn ServicePlugin>,
    ) -> Self {
        self.set_service(plugin_id, service);
        self
    }

    #[must_use]
    pub fn with_node_runtime(self, node: Arc<crate::node_runtime::NodeRuntimeStore>) -> Self {
        self.set_node_runtime(node);
        self
    }

    /// The daemon's own authenticated machine id, once known.
    #[must_use]
    pub fn machine_id(&self) -> Option<String> {
        self.machine_id_cell.get().cloned()
    }

    /// The shared microkernel [`cadre_plugin_host::ServiceBus`].
    #[must_use]
    pub fn service_bus(&self) -> &cadre_plugin_host::ServiceBus {
        &self.service_bus
    }

    /// The dynamic tool registry mounted on [`Self::service_bus`] as `cadre.tools`.
    #[must_use]
    pub fn kernel_tools(&self) -> &Arc<cadre_plugin_host::KernelToolsService> {
        &self.kernel_tools
    }

    /// The generic router for one package's `native` service (`runtime: "native"`), or `None` when
    /// it declares no native service.
    pub(crate) fn native_router(
        self: &Arc<Self>,
        package: &LoadedPackage,
        authorizer: &dyn Fn() -> crate::asset_studio::StudioAuthorizer,
    ) -> Option<Arc<dyn ServicePlugin>> {
        let spec = native_service::NativeServiceSpec::from_manifest(&package.manifest)?;
        let locate: native_service::NativeServiceLocator = {
            let weak = Arc::downgrade(self);
            let id = package.manifest.id.clone();
            Arc::new(move || weak.upgrade()?.package(&id)?.native_service_entry())
        };
        let resolve_grants: native_service::NativeGrantsResolver = {
            let weak = Arc::downgrade(self);
            let id = package.manifest.id.clone();
            Arc::new(move || {
                let shared = weak
                    .upgrade()
                    .ok_or_else(|| "plugin host is shutting down".to_owned())?;
                let roster = shared.roster_cached();
                let enabled = crate::paths::read_enabled_plugins(&shared.roots.state_dir);
                let eval = evaluate_service_graph(&roster, &enabled);
                let Some(status) = eval.statuses.get(&id) else {
                    return Err(format!("{id} is not present in the plugin roster."));
                };
                if !status.reasons.is_empty() {
                    return Err(status.reasons.join(" "));
                }
                Ok(status.resolved_services.iter().cloned().collect())
            })
        };
        let sessions_for_cleanup = Arc::clone(&self.kernel_sessions);
        let router = native_service::Router::with_runtime_and_cleanup(
            spec,
            authorizer(),
            self.roots.state_dir.clone(),
            Arc::clone(&self.config_dir_cell),
            Arc::clone(&self.machine_id_cell),
            self.service_bus.clone(),
            locate,
            resolve_grants,
            Some(Arc::new(move |plugin_id: &str| {
                sessions_for_cleanup.release_plugin_leases(plugin_id);
            })),
        );
        Some(Arc::new(router))
    }

    /// Attach a generic native-service router for every `runtime: "native"` package in the roster
    /// that has none yet, returning the attached plugin ids in roster order.
    pub fn attach_native_services(
        self: &Arc<Self>,
        authorizer: impl Fn() -> crate::asset_studio::StudioAuthorizer,
    ) -> Vec<String> {
        let mut attached = Vec::new();
        let roster = self.roster_cached();
        for (id, package) in &roster.packages {
            if self.service(id).is_some() {
                continue;
            }
            let Some(router) = self.native_router(package, &authorizer) else {
                continue;
            };
            self.set_service(id.clone(), router);
            attached.push(id.clone());
        }
        attached
    }

    /// The generic router for one package's `node` service, or `None` when it declares no service or
    /// declares a `daemon` one -- whose router is compiled into this binary and attached by name.
    ///
    /// Shared by [`Self::attach_node_services`] (at boot: attach what has none) and by an install
    /// (swap the router an upgrade displaced), so the two build the same thing. Including the
    /// **`Weak` locator**, which is why a router survives a reinstall at all: it re-reads the roster
    /// per spawn, so the child launches out of whichever directory is installed now. `Weak`, not
    /// `Arc`: this shared half holds the router, so a strong reference back would be a cycle keeping
    /// the supervisor -- and a `kill_on_drop` child -- alive past the daemon's teardown. The hosts
    /// hold it strongly for as long as a spawn can be asked for.
    pub(crate) fn node_router(
        self: &Arc<Self>,
        package: &LoadedPackage,
        authorizer: &dyn Fn() -> crate::asset_studio::StudioAuthorizer,
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
    ) -> Option<Arc<dyn ServicePlugin>> {
        // Before the authorizer, so nothing is built for a package that gets no router.
        let spec = node_service::ServiceSpec::from_manifest(&package.manifest)?;
        let locate: crate::asset_studio::supervisor::ServiceLocator = {
            let weak = Arc::downgrade(self);
            let id = package.manifest.id.clone();
            Arc::new(move || weak.upgrade()?.service_entry(&id))
        };
        let router = node_service::Router::new(
            spec,
            authorizer(),
            self.roots.state_dir.clone(),
            node_runtime,
            locate,
        );
        Some(Arc::new(router))
    }

    /// Build a generic router for every `node` service the roster holds that has none yet, and
    /// attach it. **Boot's pass**, and only that.
    ///
    /// **Additive only, and honestly so.** A plugin that already has a router is skipped before an
    /// authorizer or a supervisor is built for it, and [`Self::set_service`] keeps the first in any
    /// case -- so a second pass attaches the packages the first did not see, and nothing else. It
    /// does **not** swap a router when a package is upgraded in place, and does not remove one when a
    /// package's directory goes away. Neither is a gap any more, because neither is this method's job:
    /// an install swaps its own package's router ([`Self::replace_service`], from `install`) and an
    /// uninstall removes it ([`Self::detach_service`]). What is left for a caller to know is the
    /// *third* case, which nothing repairs: a package directory that disappears without an uninstall.
    /// The hosts look the router up by id and check only the enable bit, so the call reaches the
    /// router, whose locator re-reads the roster per spawn (`service_entry`) and refuses the launch as
    /// a missing service -- refused, but by the launcher, not by the roster, and a child already
    /// running keeps answering until it idles out or the plugin is disabled.
    ///
    /// `authorizer` is a factory because every router owns its `StudioAuthorizer`, and the daemon's
    /// is built from locals (`ManagerSessions`, `create_fs_authorizer`) this type does not hold; the
    /// caller must therefore keep both the factory and the Node runtime store for as long as it
    /// intends to call this again.
    ///
    /// **Against whatever the roster holds now.** A package that does not load -- in a checkout
    /// without a built `dist/`, cadre.ui-studio's is `broken` because its entry files are missing -- is
    /// not in `packages` and gets no router; both surfaces then answer a `plugin.call` for it as a
    /// plugin this machine does not have, rather than dropping it. That is the design: the roster is
    /// the one source of what this daemon can run, and a router for a package that cannot launch
    /// would only move the same refusal one layer deeper. The daemon logs each broken entry at boot.
    ///
    /// Returns the ids attached by **this** call, in roster order, for that log line.
    pub fn attach_node_services(
        self: &Arc<Self>,
        authorizer: impl Fn() -> crate::asset_studio::StudioAuthorizer,
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
    ) -> Vec<String> {
        let mut attached = Vec::new();
        for (id, package) in self.store().roster().packages {
            if self.service(&id).is_some() {
                continue;
            }
            let Some(router) = self.node_router(&package, &authorizer, Arc::clone(&node_runtime))
            else {
                continue;
            };
            self.set_service(id.clone(), router);
            attached.push(id);
        }
        attached
    }

    /// Both roots, read now: the packages that loaded and the directories that did not. What the
    /// daemon's boot log reads, so a developer in an unbuilt checkout can see *why* a bundled
    /// plugin is missing rather than only that it is.
    #[must_use]
    pub fn roster(&self) -> packages::Roster {
        (*self.roster_cached()).clone()
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.roots.state_dir
    }

    #[must_use]
    pub fn roots(&self) -> &PackageRoots {
        &self.roots
    }

    /// The router for `plugin_id`, when this daemon attached one.
    #[must_use]
    pub fn service(&self, plugin_id: &str) -> Option<Arc<dyn ServicePlugin>> {
        self.services
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(plugin_id)
            .map(Arc::clone)
    }

    pub fn on_disconnect(&self, connection_id: &str) {
        let services: Vec<_> = self
            .services
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        for service in services {
            service.on_disconnect(connection_id);
        }
    }

    #[must_use]
    pub fn node_runtime(&self) -> Option<&Arc<crate::node_runtime::NodeRuntimeStore>> {
        self.node.get()
    }

    /// Read from `plugins.json` per call rather than cached, so turning a plugin off lands on the
    /// next call rather than the next daemon.
    #[must_use]
    pub fn plugin_enabled(&self, plugin_id: &str) -> bool {
        is_enabled(&self.roots.state_dir, plugin_id)
    }

    /// Whether `plugin_id` is waiting for an answer to §5.3's re-raised permission screen.
    ///
    /// Read per call, as [`Self::plugin_enabled`] is and for its reason: an answer must land on the
    /// next install rather than on the next daemon.
    /// `None` when the state file could not be read — "cannot tell", which a caller deciding whether
    /// to enable something must treat as "yes, there may be a question outstanding". See
    /// [`crate::paths::read_awaiting_permission_answer`].
    #[must_use]
    pub fn awaiting_permission_answer(
        &self,
        plugin_id: &str,
    ) -> Option<Option<crate::paths::AwaitingAnswer>> {
        crate::paths::read_awaiting_permission_answer(&self.roots.state_dir)
            .map(|pending| pending.get(plugin_id).cloned())
    }

    /// Whether `plugin_id` is waiting for an answer, counting "cannot tell" as **yes**.
    ///
    /// The predicate for a caller that is about to *do* something with the answer — an install
    /// deciding whether it may enable a plugin. The tri-state is the honest reading and
    /// [`Self::awaiting_permission_answer`] is what a caller that has to say *which* version asked
    /// uses; this is the same fact collapsed the safe way, so nobody has to remember which way that
    /// is at the call site.
    #[must_use]
    pub fn permission_answer_outstanding(&self, plugin_id: &str) -> bool {
        !matches!(self.awaiting_permission_answer(plugin_id), Some(None))
    }

    /// Apply the roster's enable bit to every attached service: a disable revokes that plugin's live
    /// capabilities and stops its child now, not on the next call.
    pub fn settle_services(&self) {
        let services: Vec<(String, Arc<dyn ServicePlugin>)> = {
            let services = self
                .services
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            services
                .iter()
                .map(|(id, service)| (id.clone(), Arc::clone(service)))
                .collect()
        };
        // Outside the lock: `set_enabled` reaches a supervisor, and holding a registry lock across
        // another subsystem's is how two locks become one deadlock.
        for (plugin_id, service) in services {
            service.set_enabled(self.plugin_enabled(&plugin_id));
        }
        // Providers are not services, but they settle on the same occasions: an enable, a disable,
        // an install. One call site rather than a second list of them to keep in step.
        self.settle_provider_gate();
    }

    /// The roster's revision as it stands: moved by every enable, disable, install and uninstall.
    /// What tells a session's `/` menu that the plugin prompts on offer may have changed.
    #[must_use]
    pub fn roster_revision(&self) -> u64 {
        let revision = *self
            .revision
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        u64::try_from(revision).unwrap_or_default()
    }

    /// Answer one `machine.plugins.*` command under `may_write`, or `None` when it is not one.
    ///
    /// One critical section owns the file write, its snapshot and the revision stamped on it, so
    /// two callers -- two windows, or a window and a relay collaborator -- cannot number their
    /// snapshots in the reverse order of their writes. A settings write is not a roster write: it
    /// bumps no revision and broadcasts nothing, since the roster every window shows did not change.
    #[must_use]
    pub fn answer_roster(
        &self,
        may_write: bool,
        now: &dyn Fn() -> String,
        command: &ClientCommand,
    ) -> Option<Answered> {
        let store = self.store();
        let is_write = matches!(command, ClientCommand::MachinePluginsSetEnabledCmd(_));
        let event = {
            let mut revision = self
                .revision
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut event = answer(&store, may_write, now, command)?;
            if let DaemonEvent::MachinePluginsResult(result) = &mut event {
                if is_write {
                    *revision += 1;
                }
                result.revision = Some(*revision);
                result.installing = Some(self.installing());
            }
            // After the write, of the same predicate that gates a call.
            self.settle_services();
            event
        };
        // A write changes state every window shows; the uncorrelated copy tells the others to update
        // (and, on disable, close their plugin pane). Reads are not broadcast, and a refusal is not
        // a change.
        let changed = is_write && matches!(event, DaemonEvent::MachinePluginsResult(_));
        if changed {
            self.broadcast_roster(&event);
        }
        Some(Answered { event, changed })
    }

    /// The uncorrelated copy of a roster write: what tells every *other* local window to update, and
    /// what the relay forwarders' subscription carries to every viewer.
    ///
    /// Factored out of [`Self::answer_roster`] rather than written a second time in the installer: two
    /// broadcasts of the same change are two shapes of it, and the one a client did not expect is the
    /// one it drops.
    fn broadcast_roster(&self, event: &DaemonEvent) {
        if let Some(cb) = self.on_tools_changed.get() {
            cb();
        }
        if let DaemonEvent::MachinePluginsResult(mut copy) = event.clone() {
            copy.request_id = None;
            self.manager
                .broadcast(DaemonEvent::MachinePluginsResult(copy));
        }
    }

    /// Publish a roster change that no `machine.plugins.*` command made -- an install.
    ///
    /// The same critical section [`Self::answer_roster`] holds for a set-enabled write, and for the
    /// same reason: the revision is bumped, the snapshot is taken under it, the services are settled
    /// against what is now on disk, and the uncorrelated copy goes out. `machineId` is absent because
    /// nothing about an install names one -- a client reads a machine from the binding it arrived on --
    /// and the event is returned so a caller answering a command can reply with the same snapshot it
    /// broadcast rather than take a second one.
    pub fn publish_roster(&self) -> DaemonEvent {
        let event = {
            let mut revision = self
                .revision
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *revision += 1;
            let mut event = result(&self.store(), None, None);
            if let DaemonEvent::MachinePluginsResult(result) = &mut event {
                result.revision = Some(*revision);
                result.installing = Some(self.installing());
            }
            self.settle_services();
            event
        };
        self.broadcast_roster(&event);
        event
    }

    /// Answer one `machine.node.*` command under `may_write`, or `None` when it is not one or this
    /// daemon has no runtime store. Async because an install downloads; callers spawn it.
    pub async fn answer_node(
        &self,
        may_write: bool,
        now: &(dyn Fn() -> String + Send + Sync),
        command: &ClientCommand,
    ) -> Option<Answered> {
        let store = self.node.get()?;
        let (event, changed) = match command {
            ClientCommand::MachineNodeInstallCmd(cmd) => {
                if !may_write {
                    return Some(Answered {
                        event: crate::models::refusal(
                            "only the machine's owner can install its Node runtime",
                            cmd.request_id.clone(),
                            now,
                        ),
                        changed: false,
                    });
                }
                match store.install().await {
                    Ok(_) => (
                        crate::node_runtime::result(store, &cmd.machine_id, cmd.request_id.clone()),
                        true,
                    ),
                    Err(err) => (
                        crate::models::refusal(
                            &format!("Node.js could not be installed: {err}"),
                            cmd.request_id.clone(),
                            now,
                        ),
                        false,
                    ),
                }
            }
            ClientCommand::MachineNodeReadCmd(_) | ClientCommand::MachineNodeWriteCmd(_) => {
                let is_write = matches!(command, ClientCommand::MachineNodeWriteCmd(_));
                let store = Arc::clone(store);
                let command = command.clone();
                let now_value = now();
                // The probes run processes; off the async executor's threads.
                let answered = tokio::task::spawn_blocking(move || {
                    crate::node_runtime::answer(
                        &store,
                        may_write,
                        &move || now_value.clone(),
                        &command,
                    )
                })
                .await
                .ok()
                .flatten()?;
                let is_result = matches!(answered, DaemonEvent::MachineNodeResult(_));
                (answered, is_write && is_result)
            }
            _ => return None,
        };
        if changed {
            if let DaemonEvent::MachineNodeResult(mut copy) = event.clone() {
                copy.request_id = None;
                self.manager.broadcast(DaemonEvent::MachineNodeResult(copy));
            }
        }
        Some(Answered { event, changed })
    }

    /// Answer `machine.plugins.install` or `machine.plugins.uninstall` under `may_write`, or `None`
    /// when the command is neither.
    ///
    /// The pair [`Self::answer_node`] is to `machine.node.*`: async because the work is a download and
    /// an unpack, `Option` because both surfaces hand it whatever command arrived, and one `Answered`
    /// so a caller cannot forget that the uncorrelated copy has already gone out.
    pub async fn answer_packages(
        self: &Arc<Self>,
        may_write: bool,
        now: &(dyn Fn() -> String + Send + Sync),
        command: &ClientCommand,
    ) -> Option<Answered> {
        match command {
            ClientCommand::MachinePluginsInstallCmd(cmd) => {
                Some(self.answer_install(may_write, now, cmd).await)
            }
            ClientCommand::MachinePluginsUninstallCmd(cmd) => {
                Some(self.answer_uninstall(may_write, now, cmd).await)
            }
            _ => None,
        }
    }

    /// Install one package and answer with the roster it produced.
    ///
    /// **`may_write` is `owner` on a relay and unconditional on the local socket**, the rule every
    /// write on this surface follows -- and the one it matters most for: an install puts code of the
    /// asker's choosing on this disk, and a `node` service then runs with the same access the daemon
    /// has. A collaborator with a share is told so; see [`RelayPluginsHost`] for what a caller with no
    /// role gets, which is not this method's business.
    ///
    /// **Every outcome is answered, correlated by `requestId`** -- the rule [`answer`] states, for the
    /// same failure: a refusal the caller cannot see is indistinguishable from a daemon that does not
    /// know the command, and the client sits on its deadline instead of learning that the archive was
    /// not an archive. `Answered::changed` is the successful install, whose uncorrelated copy
    /// [`PluginsShared::install`] has already broadcast through [`Self::publish_roster`]: the reply is
    /// a second copy of *that* snapshot rather than a fresh one, so the two carry one revision.
    ///
    /// **An install can outlive the connection that asked for it, and that is deliberate.** Both
    /// surfaces spawn this (an install is a download plus an unpack, and neither belongs on a
    /// connection's read loop), holding an owned reply channel. If the window closes first the
    /// correlated reply is written into a dead channel and dropped -- but the install itself finishes,
    /// the record and the files land, and the broadcast reaches every window that *is* still there.
    /// So the person sees the package appear rather than an install that half-happened; what they lose
    /// is only the "done" for a request they are no longer waiting on.
    pub async fn answer_install(
        self: &Arc<Self>,
        may_write: bool,
        now: &(dyn Fn() -> String + Send + Sync),
        cmd: &MachinePluginsInstallCmd,
    ) -> Answered {
        let refuse = |message: &str| Answered {
            event: error(message, Some(cmd.request_id.clone()), now),
            changed: false,
        };
        if !may_write {
            return refuse("only the machine's owner can install a plugin");
        }
        let Some(deps) = self.install_deps.get() else {
            // Said rather than fallen through: a daemon built without an installer cannot answer this
            // command, and silence would leave the caller to its own deadline (see `answer`).
            return refuse("this machine cannot install plugin packages");
        };
        match self.install(requested_source(&cmd.source), deps).await {
            // The outcome is put **on the reply** rather than left for the caller to work out. The
            // roster is the whole machine's, so an id in it is not an answer to "what did this
            // install put there"; both clients used to reconstruct one by difference, and both were
            // wrong for a reinstall of a version that was already recorded. The daemon knew.
            Ok(outcome) => Answered {
                event: self.roster_snapshot(
                    Some(cmd.machine_id.clone()),
                    Some(cmd.request_id.clone()),
                    Some(outcome),
                ),
                changed: true,
            },
            Err(message) => refuse(&message),
        }
    }

    /// Remove one package and answer with the roster that is left. Gated and answered exactly as
    /// [`Self::answer_install`] is, and needing no [`install::InstallDeps`]: an uninstall downloads
    /// nothing, so a daemon that cannot install can still undo one.
    ///
    /// The wire carries `pluginId` **or** `directory` and cannot express "exactly one" in a schema, so
    /// the daemon is what refuses both and neither. Both is a caller that cannot say what it meant, and
    /// guessing would pick between removing one version and removing a whole plugin.
    pub async fn answer_uninstall(
        self: &Arc<Self>,
        may_write: bool,
        now: &(dyn Fn() -> String + Send + Sync),
        cmd: &MachinePluginsUninstallCmd,
    ) -> Answered {
        let refuse = |message: &str| Answered {
            event: error(message, Some(cmd.request_id.clone()), now),
            changed: false,
        };
        if !may_write {
            return refuse("only the machine's owner can uninstall a plugin");
        }
        let target = match (&cmd.plugin_id, &cmd.directory) {
            (Some(plugin_id), None) => install::UninstallTarget::Id(plugin_id.clone()),
            (None, Some(directory)) => install::UninstallTarget::Directory(directory.clone()),
            (Some(_), Some(_)) => {
                return refuse(
                    "an uninstall names either a plugin or a package directory, not both",
                )
            }
            (None, None) => return refuse("an uninstall names a plugin or a package directory"),
        };
        match self.uninstall(target).await {
            // `None`: an uninstall installed nothing, and the wire's `installed` says which package
            // an install put there. Naming the one just removed would read as the opposite.
            Ok(()) => Answered {
                event: self.roster_snapshot(
                    Some(cmd.machine_id.clone()),
                    Some(cmd.request_id.clone()),
                    None,
                ),
                changed: true,
            },
            Err(message) => refuse(&message),
        }
    }

    /// One correlated roster snapshot at the revision that is current -- what a caller answers with
    /// after an install or an uninstall has already published its own copy.
    ///
    /// **It does not bump the revision**, and that is the point: [`Self::publish_roster`] bumped it and
    /// broadcast the uncorrelated copy, so this reads that number back rather than numbering the reply
    /// *after* the broadcast every other window already received -- which a client comparing the two
    /// would read as the broadcast being the older state.
    ///
    /// `installed` is the package an install put there, and it is on the **correlated reply only**:
    /// the uncorrelated broadcast [`Self::publish_roster`] sends carries none, because a window that
    /// did not ask for the install has no request to attribute it to and must not read another
    /// window's install as its own answer.
    ///
    /// **The same critical section [`Self::answer_roster`] holds, and for its reason**: the revision and
    /// the roster read under it are one moment. Taking the snapshot outside the lock would stamp a
    /// number from after a concurrent write onto a list from before it -- a reply that says "this is
    /// revision 4" while describing revision 3, which is worse than either. With no other write in
    /// between this is exactly the snapshot that was broadcast; if another one did land, the reply is
    /// *newer* than the broadcast rather than older, which is the direction a client can absorb.
    fn roster_snapshot(
        &self,
        machine_id: Option<String>,
        request_id: Option<String>,
        installed: Option<install::InstallOutcome>,
    ) -> DaemonEvent {
        let revision = self
            .revision
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut event = result(&self.store(), machine_id, request_id);
        if let DaemonEvent::MachinePluginsResult(result) = &mut event {
            result.revision = Some(*revision);
            result.installing = Some(self.installing());
            result.installed = installed.map(|outcome| PluginInstallOutcome {
                plugin_id: outcome.plugin_id,
                version: outcome.version,
                replaced: outcome.replaced,
                permissions_changed: Some(outcome.permissions_changed),
                // An unknown permission is **dropped here rather than failing the reply**, which is
                // the one thing this conversion can get wrong. The comparison behind
                // `permissions_changed` runs on strings precisely so a value this build has no word
                // for still counts (see `permissions_wide_enough_to_raise_the_screen`); the wire
                // type is the closed enum, so the *list* cannot carry it. Dropping it costs a row on
                // the screen for a permission this build could not name anyway, and the boolean
                // beside it still re-raises the screen, which is the part that matters. Failing the
                // map would refuse the whole reply over a word in a list.
                // `None` stays `None` — that is the neutral case the screen renders rather than
                // asserting a removal. An unknown permission is dropped here rather than failing the
                // reply: the comparison behind `permissions_changed` runs on strings precisely so a
                // value this build has no word for still counts, and the wire type is the closed
                // enum. Dropping one costs a row for a permission this build could not name anyway.
                question: outcome.question.clone(),
                added_permissions: outcome.added_permissions.as_ref().map(|added| {
                    added
                        .iter()
                        .filter_map(|name| {
                            cadre_protocol::plugin_roster::permission_from_wire_name(name)
                        })
                        .collect::<Vec<_>>()
                }),
            });
        }
        event
    }

    /// Stream one package file the manifest names, as [`PLUGIN_ASSET_CHUNK`] frames on `ctx`'s
    /// bulk channel -- `fs.readFile`'s shape: 256 KiB each, `seq`-numbered, the last marked
    /// `final`, and an empty file still one `seq 0 / final` frame so a reassembler has one shape.
    ///
    /// **Any role, and not gated on the enable bit.** A frame document and an icon are what the
    /// Store and the pane show -- a collaborator's Store shows the same cards as the owner's, and a
    /// disabled plugin's card still has its icon -- and the daemon enforces every write elsewhere.
    /// Checked skill Markdown is inert inspection too; enabling the native loader is separate.
    /// Paths must be named by [`LoadedPackage::readable_paths`] or returned by the checked skill
    /// reader, confined to the package directory. A package directory is not a file server.
    ///
    /// Every refusal is answered on `ctx.reply` as the out-of-band error, correlated by
    /// `request_id`, for the rule [`answer`] states: a caller with no reply waits out its deadline
    /// instead of learning why. The roster scan and the read both run off the executor -- a roster
    /// read is two directory walks and a manifest parse per package -- and callers spawn this.
    pub async fn answer_asset_read(
        &self,
        cmd: &MachinePluginsAssetReadCmd,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        now: &(dyn Fn() -> String + Send + Sync),
    ) {
        let refuse =
            |message: String| ctx.reply(error(&message, Some(cmd.request_id.clone()), now));
        let store = self.store();
        let plugin_id = cmd.plugin_id.clone();
        let path = cmd.path.clone();
        let supports_binary = ctx.supports_binary();
        let read = tokio::task::spawn_blocking(move || {
            let package = store
                .package(&plugin_id)
                .ok_or_else(|| UnknownPlugin(plugin_id.clone()).to_string())?;
            if !path.starts_with("skills/")
                && !package.readable_paths().iter().any(|named| named == &path)
            {
                return Err(format!("{} does not provide {path}", package.manifest.name));
            }
            // Before the read, as `fs.readFile` refuses `no-binary-channel` before it opens the
            // file: content a transport cannot carry is refused up front, never silently dropped.
            if !supports_binary {
                return Err("this connection cannot carry a plugin asset".to_string());
            }
            if path.starts_with("skills/") {
                crate::agent_skills::read_asset(&package, &path)
            } else {
                read_asset(&package, &path)
            }
        })
        .await;
        let bytes = match read {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(message)) => return refuse(message),
            Err(err) => return refuse(format!("{} could not be read: {err}", cmd.path)),
        };
        let total = bytes.len();
        let content_type = asset_content_type(&cmd.path);
        let mut seq: i64 = 0;
        let mut offset = 0;
        // `loop`, not `while offset < total`: the empty file sends exactly one frame.
        loop {
            let end = (offset + ASSET_CHUNK_BYTES).min(total);
            ctx.reply_binary(
                BinaryFrameHeader {
                    r#type: PLUGIN_ASSET_CHUNK.to_string(),
                    request_id: cmd.request_id.clone(),
                    machine_id: Some(cmd.machine_id.clone()),
                    seq: Some(seq),
                    r#final: Some(end >= total),
                    content_type: Some(content_type.to_string()),
                    cols: None,
                    error: None,
                    rows: None,
                    session_id: None,
                    truncated: None,
                },
                &bytes[offset..end],
            );
            seq += 1;
            offset = end;
            if offset >= total {
                break;
            }
        }
    }
}

/// The plugin system over a relay binding: a [`ForwarderHost`] decorator answering the roster, the
/// plugin settings, a package's files (`machine.plugins.asset.read`), the Node runtime and an
/// Asset Studio `plugin.call`.
///
/// **A read needs any role and a write needs `owner`**, the rule `RelayModelsHost` states for the
/// models, name and providers: the roster is no more sensitive than the capabilities every
/// participant already receives -- and a package's frame document or icon no more than the roster
/// that names it -- while turning a plugin on, changing its settings or installing a
/// runtime changes what every other viewer of this machine is offered. A studio call is not gated
/// here at all -- the router resolves the caller's role itself (`asset_studio/authz.rs`), which is
/// the gate the client's own presence check defers to.
///
/// It replaces `RelayAssetStudioHost`, which refused every studio call on this transport while the
/// plugin system was local-only.
pub struct RelayPluginsHost {
    inner: Arc<dyn cadre_forwarder::ForwarderHost>,
    shared: Arc<PluginsShared>,
    /// The machine id **this binding** is known by on its relay. Every command here names the
    /// machine it is about, and one that names another is refused rather than answered from this
    /// daemon's state under that name -- which is what every client would then file it as.
    machine_id: String,
    role_for: crate::projects::ProjectRoleResolver,
    now: cadre_daemon_support::projects::Clock,
}

impl std::fmt::Debug for RelayPluginsHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayPluginsHost").finish_non_exhaustive()
    }
}

impl RelayPluginsHost {
    #[must_use]
    pub fn new(
        inner: Arc<dyn cadre_forwarder::ForwarderHost>,
        shared: Arc<PluginsShared>,
        machine_id: impl Into<String>,
        role_for: crate::projects::ProjectRoleResolver,
        now: cadre_daemon_support::projects::Clock,
    ) -> Self {
        Self {
            inner,
            shared,
            machine_id: machine_id.into(),
            role_for,
            now,
        }
    }

    /// The machine a plugin-system command says it is about, when it is one of ours.
    fn addressed_machine(command: &ClientCommand) -> Option<(&str, Option<String>)> {
        match command {
            ClientCommand::MachinePluginsReadCmd(c) => Some((&c.machine_id, c.request_id.clone())),
            ClientCommand::MachinePluginsSetEnabledCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachinePluginsConfigReadCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachinePluginsConfigWriteCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachinePluginsAssetReadCmd(c) => {
                Some((&c.machine_id, Some(c.request_id.clone())))
            }
            ClientCommand::MachinePluginsInstallCmd(c) => {
                Some((&c.machine_id, Some(c.request_id.clone())))
            }
            ClientCommand::MachinePluginsUninstallCmd(c) => {
                Some((&c.machine_id, Some(c.request_id.clone())))
            }
            ClientCommand::MachineNodeReadCmd(c) => Some((&c.machine_id, c.request_id.clone())),
            ClientCommand::MachineNodeWriteCmd(c) => Some((&c.machine_id, c.request_id.clone())),
            ClientCommand::MachineNodeInstallCmd(c) => Some((&c.machine_id, c.request_id.clone())),
            ClientCommand::MachineComputerUseReadCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachineComputerUseWriteCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachineComputerUseInstallCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            ClientCommand::MachineComputerUseGrantCmd(c) => {
                Some((&c.machine_id, c.request_id.clone()))
            }
            _ => None,
        }
    }
}

impl cadre_forwarder::ForwarderHost for RelayPluginsHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    fn subscribe_events(
        &self,
        handler: cadre_transport::host::EventHandler,
    ) -> cadre_transport::host::Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(
        &'a self,
        command: ClientCommand,
        caller: &'a cadre_forwarder::Caller,
    ) -> cadre_forwarder::host::BoxFuture<'a, ()> {
        Box::pin(async move {
            // Addressed to some other machine: refused, whatever the role. The pool routes by
            // machine so this never happens by accident; a client that does it on purpose would
            // otherwise have this daemon's state answered -- and broadcast -- under another's name.
            if let Some((machine_id, request_id)) = Self::addressed_machine(&command) {
                if machine_id != self.machine_id {
                    caller.reply(crate::models::refusal(
                        &format!(
                            "this command is addressed to machine {machine_id}, and this is {}",
                            self.machine_id
                        ),
                        request_id,
                        &*self.now,
                    ));
                    return;
                }
            }
            // A service plugin's call first, and **spawned**: it can hold the service lock for two
            // minutes, and `ForwarderHost::handle` is awaited so one connection's commands stay in
            // order -- an order a `requestId`-correlated call does not need and every other command
            // on the connection must not wait behind. The `Caller` is cloned, which its own docs say
            // answers the same caller, so an owned copy cannot become a broadcast.
            //
            // Not role-gated here: the router resolves the caller's own role (`asset_studio/authz`),
            // which is the gate the client's presence check defers to, and it distinguishes a read
            // verb from a write one -- which this layer could not.
            if let ClientCommand::PluginCall(call) = &command {
                // The machine check first, and outside the router lookup: a call naming another
                // machine is answered the same way whether or not this daemon happens to run -- or
                // hold -- that plugin, and one that fell through to the refusals below would have
                // this daemon speaking about a machine it is not.
                if call.context.machine_id != self.machine_id {
                    crate::asset_studio::router::reply_unroutable(
                        crate::fs::RelayFsContext::of(caller).as_ref(),
                        call,
                        &format!(
                            "This call is for machine {}, and this is {}.",
                            call.context.machine_id, self.machine_id
                        ),
                    );
                    return;
                }
                if let Some(service) = self.shared.service(&call.plugin_id) {
                    let ctx = crate::fs::RelayFsContext::of(caller);
                    // Read fresh and the generation captured in the same stretch, as on the local
                    // socket: a disable that lands between here and the task is caught, not borrowed from.
                    let generation = service.generation();
                    if !self.shared.plugin_enabled(&call.plugin_id) {
                        service.refuse(
                            ctx.as_ref(),
                            call,
                            &format!(
                                "{} is turned off on this machine.",
                                self.shared.plugin_name(&call.plugin_id)
                            ),
                        );
                        return;
                    }
                    if let Some(message) = self
                        .shared
                        .blocked_refusal(&call.plugin_id)
                        .or_else(|| self.shared.scope_refusal(call))
                    {
                        service.refuse(ctx.as_ref(), call, &message);
                        return;
                    }
                    let call = call.clone();
                    let work = service.handle_authorized(call, ctx, generation);
                    tokio::spawn(work);
                    return;
                }
                // Nothing routed it. Answered -- for any role, or none -- rather than passed to a
                // catch-all that says nothing, for the reason the whole relay-decorator family
                // exists; see `PluginsShared::unrouted_refusal` for the two sentences.
                crate::asset_studio::router::reply_unroutable(
                    crate::fs::RelayFsContext::of(caller).as_ref(),
                    call,
                    &self.shared.unrouted_refusal(&call.plugin_id),
                );
                return;
            }
            if let ClientCommand::PluginMessage(msg) = &command {
                let synthetic = PluginCall {
                    r#type: PluginCall::TYPE.to_owned(),
                    context: msg.context.clone(),
                    plugin_id: msg.plugin_id.clone(),
                    contribution_id: msg.contribution_id.clone(),
                    instance_id: msg.instance_id.clone(),
                    method: format!("message:{}", msg.topic),
                    params: msg.payload.clone(),
                    request_id: msg.request_id.clone(),
                };
                if msg.context.machine_id != self.machine_id {
                    crate::asset_studio::router::reply_unroutable(
                        crate::fs::RelayFsContext::of(caller).as_ref(),
                        &synthetic,
                        &format!(
                            "This message is for machine {}, and this is {}.",
                            msg.context.machine_id, self.machine_id
                        ),
                    );
                    return;
                }
                if let Some(service) = self.shared.service(&msg.plugin_id) {
                    let ctx = crate::fs::RelayFsContext::of(caller);
                    let generation = service.generation();
                    if !self.shared.plugin_enabled(&msg.plugin_id) {
                        service.refuse(
                            ctx.as_ref(),
                            &synthetic,
                            &format!(
                                "{} is turned off on this machine.",
                                self.shared.plugin_name(&msg.plugin_id)
                            ),
                        );
                        return;
                    }
                    if let Some(message) = self
                        .shared
                        .blocked_refusal(&msg.plugin_id)
                        .or_else(|| self.shared.scope_refusal(&synthetic))
                    {
                        service.refuse(ctx.as_ref(), &synthetic, &message);
                        return;
                    }
                    let msg = msg.clone();
                    tokio::spawn(service.handle_message(msg, ctx, generation));
                    return;
                }
                crate::asset_studio::router::reply_unroutable(
                    crate::fs::RelayFsContext::of(caller).as_ref(),
                    &synthetic,
                    &self.shared.unrouted_refusal(&msg.plugin_id),
                );
                return;
            }
            let role = (self.role_for)(caller);
            if role.is_some() {
                let may_write = role == Some(cadre_protocol::generated::Role::Owner);
                // A package file, for any role: what the Store and the pane show. Spawned, and on
                // the caller's *owned* relay context (the `fs.readFile` route), because the frames
                // go out on the bulk channel after a blocking read this connection's other commands
                // should not wait behind. The trade is the one the Node arm below makes: the frames
                // may land after the answers to commands sent later on this connection, which a
                // `requestId`-correlated stream tolerates and an ordered command would not.
                if let ClientCommand::MachinePluginsAssetReadCmd(cmd) = &command {
                    let shared = Arc::clone(&self.shared);
                    let ctx = crate::fs::RelayFsContext::of(caller);
                    let cmd = cmd.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move { shared.answer_asset_read(&cmd, ctx, &*now).await });
                    return;
                }
                if let Some(answered) = self.shared.answer_roster(may_write, &*self.now, &command) {
                    caller.reply(answered.event);
                    return;
                }
                // Installing and uninstalling a package. **Spawned**, for the Node install's reason and
                // more of it: this downloads an archive and unpacks it, and `ForwarderHost::handle` is
                // awaited, so answering inline would hold every other command on this connection behind
                // somebody else's server. `answer_install` broadcasts the new roster itself; only the
                // correlated copy is this caller's, and the `Caller` is cloned (its own docs say a clone
                // answers the same caller) so an owned copy cannot become a broadcast.
                //
                // Claimed for **any** role rather than only for `owner`, and then refused inside: a
                // collaborator who fell through here would reach the inner host's silence and wait out
                // its own deadline, which is the one outcome this whole family of hosts exists to
                // prevent. A caller with *no* role still falls through, as the roster commands above do.
                //
                // What the spawn gives up is arrival order between two package commands on one
                // connection, which nothing here needs: both are `requestId`-correlated, and two
                // commands about the *same* plugin are serialised by the install claim rather than by
                // the order they were read in (`PluginsShared::claim`). Awaiting instead would hold
                // every other command on this connection behind a multi-minute download.
                if matches!(
                    command,
                    ClientCommand::MachinePluginsInstallCmd(_)
                        | ClientCommand::MachinePluginsUninstallCmd(_)
                ) {
                    let shared = Arc::clone(&self.shared);
                    let caller = caller.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(answered) =
                            shared.answer_packages(may_write, &*now, &command).await
                        {
                            caller.reply(answered.event);
                        }
                    });
                    return;
                }
                // Claimed only when there is a store to answer from -- the filter the local socket
                // applies for the same reason. Without it a daemon with no Node runtime would
                // `return` here and then answer nothing at all, leaving the caller to its own
                // deadline: the silence every host in this family exists to prevent.
                if matches!(
                    command,
                    ClientCommand::MachineNodeReadCmd(_)
                        | ClientCommand::MachineNodeWriteCmd(_)
                        | ClientCommand::MachineNodeInstallCmd(_)
                ) && self.shared.node_runtime().is_some()
                {
                    // Spawned for the discovery command's reason: a read probes executables and an
                    // install downloads, neither of which the connection's other commands should wait on.
                    let shared = Arc::clone(&self.shared);
                    let caller = caller.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(answered) = shared.answer_node(may_write, &*now, &command).await
                        {
                            caller.reply(answered.event);
                        }
                    });
                    return;
                }
                // Computer use, under the Node commands' rule and for their reasons: claimed only
                // with a store to answer from, and spawned because a read probes and an install
                // downloads. Writes are refused inside for anyone but the owner.
                if matches!(
                    command,
                    ClientCommand::MachineComputerUseReadCmd(_)
                        | ClientCommand::MachineComputerUseWriteCmd(_)
                        | ClientCommand::MachineComputerUseInstallCmd(_)
                        | ClientCommand::MachineComputerUseGrantCmd(_)
                ) && self.shared.computer_use().is_some()
                {
                    let shared = Arc::clone(&self.shared);
                    let caller = caller.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(answered) =
                            shared.answer_computer_use(may_write, &*now, &command).await
                        {
                            caller.reply(answered.event);
                        }
                    });
                    return;
                }
            }
            self.inner.handle(command, caller).await;
        })
    }

    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: cadre_transport::BinaryFrameMessage,
        caller: &'a cadre_forwarder::Caller,
    ) -> cadre_forwarder::host::BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    // Every defaulted method below is **forwarded**, not inherited -- see `RelayFsHost`'s note.
    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn seed_mentions(&self, session_id: &str, pending: BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

/// The skip in `test_support::plugins_checkout` must never fire where plugins/ is present or
/// required (#740): a broken check would turn every plugin-reading test into a silent `ok`.
#[cfg(test)]
mod plugins_checkout_tests {
    use super::test_support::plugins_checkout_at;

    #[test]
    fn a_checkout_with_a_manifest_is_used() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("x")).unwrap();
        std::fs::write(dir.path().join("x/manifest.json"), "{}").unwrap();
        for required in [false, true] {
            assert_eq!(
                plugins_checkout_at("t", dir.path().to_path_buf(), required).as_deref(),
                Some(dir.path())
            );
        }
    }

    #[test]
    fn an_empty_checkout_skips_only_when_not_required() {
        let dir = tempfile::tempdir().unwrap();
        // A package with no manifest is not a checkout of the plugins either.
        std::fs::create_dir(dir.path().join("frame-runtime")).unwrap();
        std::fs::write(dir.path().join("frame-runtime/package.json"), "{}").unwrap();
        assert_eq!(
            plugins_checkout_at("t", dir.path().to_path_buf(), false),
            None
        );
        let refused =
            std::panic::catch_unwind(|| plugins_checkout_at("t", dir.path().to_path_buf(), true));
        assert!(
            refused.is_err(),
            "a required, missing plugins/ must panic, not skip"
        );
    }

    /// Where this checkout has plugins/, the real tests must run rather than skip.
    #[test]
    fn this_checkouts_plugins_are_found_when_present() {
        let real = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
        let has_manifest = std::fs::read_dir(&real).is_ok_and(|entries| {
            entries
                .flatten()
                .any(|e| e.path().join("manifest.json").is_file())
        });
        if has_manifest || std::env::var("CADRE_REQUIRE_PLUGINS").as_deref() == Ok("1") {
            assert!(super::test_support::plugins_checkout(
                "this_checkouts_plugins_are_found_when_present"
            )
            .is_some());
        }
    }
}

/// The roster the crate's tests read: the seven real manifests, in a bundled root built for one test.
#[cfg(test)]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};

    use cadre_protocol::generated::PluginContribution;

    use super::packages::{self, PackageRoots};

    /// The checkout's `plugins/` directory, for a test that reads the real bundled manifests.
    ///
    /// `plugins/` is a private submodule (#740). In a checkout without it this prints a SKIPPED
    /// line naming the test and the fetch command and returns `None`, and the caller returns early:
    /// cargo then reports the test `ok` although **nothing was checked**, which is the same
    /// declared opt-out shape as `CADRE_LIVE_RELAY=skip`. Where `CADRE_REQUIRE_PLUGINS=1` -- every
    /// workflow that fetches the submodule -- a missing `plugins/` panics instead, so CI can never
    /// take that path.
    pub(crate) fn plugins_checkout(test: &str) -> Option<PathBuf> {
        plugins_checkout_at(
            test,
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins"),
            std::env::var("CADRE_REQUIRE_PLUGINS").as_deref() == Ok("1"),
        )
    }

    /// [`plugins_checkout`]'s decision, over a given directory and requirement, so it is testable.
    pub(crate) fn plugins_checkout_at(
        test: &str,
        source: PathBuf,
        required: bool,
    ) -> Option<PathBuf> {
        let populated = std::fs::read_dir(&source).is_ok_and(|entries| {
            entries
                .flatten()
                .any(|entry| entry.path().join("manifest.json").is_file())
        });
        if populated {
            return Some(source);
        }
        assert!(
            !required,
            "CADRE_REQUIRE_PLUGINS=1 and plugins/ is not checked out. Run: git submodule update --init plugins"
        );
        eprintln!(
            "SKIPPED {test}: plugins/ is not checked out, so nothing was checked. It is the private \
             submodule DASHUIBOJI/gear-cadre-plugins; with access, run: git submodule update --init plugins"
        );
        None
    }

    /// A state dir and a bundled root holding copies of the pinned manifests with stand-in
    /// files for everything each one names (icon, frame documents, service scripts), so the tests
    /// exercise the loader and the shipped manifests together without needing the packages built.
    ///
    /// Copies, not the checkout's own `plugins/` root: what the roster holds must not depend on
    /// whether `plugins/*/dist/` happens to exist on the machine running the suite.
    ///
    /// `None` -- and a printed SKIPPED line -- in a checkout without the private `plugins/`
    /// submodule (#740); see [`plugins_checkout`].
    pub(crate) fn fixture(name: &str) -> Option<(PathBuf, PackageRoots)> {
        let source = plugins_checkout(name)?;
        let dir =
            std::env::temp_dir().join(format!("cadred-plugins-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let bundled = dir.join("bundled");
        for entry in std::fs::read_dir(&source)
            .expect("the checkout's plugins/ directory")
            .flatten()
        {
            let manifest_path = entry.path().join("manifest.json");
            if !manifest_path.is_file() {
                continue;
            }
            let manifest = packages::read_manifest(&manifest_path)
                .unwrap_or_else(|err| panic!("{}: {err}", manifest_path.display()));
            let out = bundled.join(&manifest.id);
            std::fs::create_dir_all(&out).expect("package dir");
            std::fs::copy(&manifest_path, out.join("manifest.json")).expect("copy manifest");
            // Probed off the source directory, the way the loader probes the package it reads: the
            // manifest's `icon` is a glyph and a tone, and names no file at all.
            if let Some(icon) = packages::discovered_icon_file(&entry.path()) {
                std::fs::write(out.join(packages::icon_file_name(icon)), "<svg/>")
                    .expect("icon file");
            }
            for contribution in &manifest.contributions {
                let entry = match contribution {
                    PluginContribution::PluginContributionEditor(editor) => {
                        Some(editor.entry.clone())
                    }
                    PluginContribution::PluginContributionWidget(widget) => {
                        Some(widget.entry.clone())
                    }
                    PluginContribution::PluginContributionService(service) => {
                        service.entry.clone().map(|entry| {
                            if cfg!(windows)
                                && service.runtime
                                    == Some(cadre_protocol::generated::PluginServiceRuntime::Native)
                                && !entry.to_ascii_lowercase().ends_with(".exe")
                            {
                                format!("{entry}.exe")
                            } else {
                                entry
                            }
                        })
                    }
                    // The two panel arms name a frame document the same way an editor does, so this
                    // fixture materialises it the same way -- otherwise a bundled package that
                    // declares one would be written out without its document and fail validation.
                    PluginContribution::PluginContributionPanelSection(section) => {
                        Some(section.entry.clone())
                    }
                    PluginContribution::PluginContributionPanelView(view) => {
                        Some(view.entry.clone())
                    }
                    PluginContribution::PluginContributionTheme(_)
                    | PluginContribution::PluginContributionExtensionPoint(_)
                    | PluginContribution::PluginContributionExtension(_) => None,
                    PluginContribution::PluginContributionAgentProvider(provider) => {
                        for driver in &provider.provider.drivers {
                            if driver.runtime
                                == Some(cadre_protocol::generated::ProviderDriverRuntime::Native)
                            {
                                if let Some(entry) = driver.entry.as_deref() {
                                    let path = packages::native_driver_path(&out, entry);
                                    if let Some(parent) = path.parent() {
                                        std::fs::create_dir_all(parent).expect("native bin parent");
                                    }
                                    std::fs::write(&path, b"stub").expect("native bin stub");
                                }
                            }
                        }
                        None
                    }
                };
                if let Some(entry) = entry {
                    let path = entry
                        .split('/')
                        .fold(out.clone(), |path, segment| path.join(segment));
                    std::fs::create_dir_all(path.parent().expect("entry parent"))
                        .expect("entry dir");
                    std::fs::write(path, "").expect("entry file");
                }
            }
            // Skills and prompts are copied **as they are**, not stood in for: the loader reads what
            // they hold (`crate::agent_skills::check_package`), so an empty file would be refused.
            for skill in manifest.skills.iter().flatten() {
                let files = crate::agent_skills::read_skill(&entry.path(), &skill.name)
                    .unwrap_or_else(|refusal| panic!("{}: {}", manifest.id, refusal.reason));
                for (path, body) in files {
                    let target = path
                        .split('/')
                        .fold(out.join("skills").join(&skill.name), |at, part| {
                            at.join(part)
                        });
                    std::fs::create_dir_all(target.parent().expect("skill file parent"))
                        .expect("skill dir");
                    std::fs::write(target, body).expect("skill file");
                }
            }
            for prompt in manifest.prompts.iter().flatten() {
                let template = crate::agent_skills::read_prompt(&entry.path(), &prompt.name)
                    .unwrap_or_else(|refusal| panic!("{}: {}", manifest.id, refusal.reason));
                std::fs::create_dir_all(out.join("prompts")).expect("prompts dir");
                std::fs::write(
                    out.join("prompts").join(format!("{}.md", prompt.name)),
                    template,
                )
                .expect("prompt file");
            }
        }
        let state = dir.join("state");
        std::fs::create_dir_all(&state).expect("state dir");
        Some((
            state.clone(),
            PackageRoots {
                builtin: None,
                bundled: Some(bundled),
                state_dir: state,
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::fixture;
    use super::*;
    use cadre_protocol::generated::PluginContribution;

    fn now() -> String {
        "2026-09-02T00:00:00.000Z".to_string()
    }

    /// A store over a fresh fixture, for the cases that never look at the state dir directly.
    /// `None` without plugins/ (#740): see `test_support::plugins_checkout`.
    fn store_for(name: &str) -> Option<PluginsStore> {
        Some(PluginsStore::with_roots(fixture(name)?.1))
    }

    fn read_cmd(machine_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsReadCmd(cadre_protocol::generated::MachinePluginsReadCmd {
            r#type: cadre_protocol::generated::MachinePluginsReadCmd::TYPE.to_string(),
            machine_id: machine_id.to_string(),
            request_id: Some("r-1".to_string()),
        })
    }

    fn set_enabled_cmd(machine_id: &str, plugin_id: &str, enabled: bool) -> ClientCommand {
        ClientCommand::MachinePluginsSetEnabledCmd(
            cadre_protocol::generated::MachinePluginsSetEnabledCmd {
                skill: None,
                r#type: cadre_protocol::generated::MachinePluginsSetEnabledCmd::TYPE.to_string(),
                machine_id: machine_id.to_string(),
                plugin_id: plugin_id.to_string(),
                enabled,
                answering: None,
                request_id: Some("r-1".to_string()),
            },
        )
    }

    #[test]
    fn pixel_studio_enablement_moves_once_and_can_be_disabled_afterward() {
        let Some((state, roots)) = fixture("pixel-migration") else {
            return;
        };
        crate::paths::set_plugin_enabled(&state, "aseprite", true).unwrap();
        let store = PluginsStore::with_roots(roots.clone());
        assert!(!store
            .list()
            .plugins
            .iter()
            .any(|item| item.manifest.id == "aseprite"));
        assert!(store
            .list()
            .plugins
            .iter()
            .any(|item| item.manifest.id == "cadre.asset-studio" && item.enabled));
        store.set_enabled("cadre.asset-studio", false).unwrap();
        let reopened = PluginsStore::with_roots(roots);
        assert!(!reopened.list().plugins.iter().any(|item| item.enabled));
    }

    /// The one-time rename of the built-ins onto their `cadre.` namespace (spec §1.3). Every case
    /// below drives `crate::paths::migrate_plugin_ids` directly rather than through a constructor,
    /// because what is under test is the migration's own discipline -- what it moves, what it
    /// refuses to clobber, and that it runs exactly once.
    fn migration_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadred-id-migration-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("state dir");
        dir
    }

    #[test]
    fn the_plugins_id_migration_renames_the_enabled_set_and_each_plugins_state_files() {
        let dir = migration_dir("rename");
        crate::paths::set_plugin_enabled(&dir, "asset-studio", true).expect("enable");
        crate::paths::set_plugin_enabled(&dir, "gear-zero-sync", true).expect("enable");
        crate::paths::set_plugin_enabled(&dir, "third-party.thing", true).expect("enable");
        std::fs::write(
            crate::paths::plugin_config_path(&dir, "asset-studio"),
            r#"{"model":"m"}"#,
        )
        .expect("config");
        std::fs::write(
            crate::paths::plugin_secrets_path(&dir, "asset-studio"),
            r#"{"apiKey":"sk"}"#,
        )
        .expect("secrets");
        // Gear Zero Sync keeps per-project sync state in `<state_dir>/<id>/`, so the directory
        // moves with the two files or every project re-syncs from nothing.
        std::fs::create_dir_all(dir.join("gear-zero-sync").join("abc")).expect("sync dir");
        std::fs::write(
            dir.join("gear-zero-sync").join("abc").join("state.json"),
            "{}",
        )
        .expect("sync state");

        crate::paths::migrate_plugin_ids(&dir).expect("migrates");

        let enabled = crate::paths::read_enabled_plugins(&dir);
        assert!(enabled.contains("cadre.asset-studio"), "{enabled:?}");
        assert!(enabled.contains("cadre.gear-zero-sync"), "{enabled:?}");
        assert!(
            !enabled.contains("asset-studio"),
            "the flat id is gone: {enabled:?}"
        );
        assert!(
            enabled.contains("third-party.thing"),
            "an id that is not a built-in is left alone: {enabled:?}"
        );
        assert!(!crate::paths::plugin_config_path(&dir, "asset-studio").exists());
        assert!(!crate::paths::plugin_secrets_path(&dir, "asset-studio").exists());
        assert_eq!(
            std::fs::read_to_string(crate::paths::plugin_config_path(&dir, "cadre.asset-studio"))
                .expect("config moved"),
            r#"{"model":"m"}"#,
        );
        assert_eq!(
            std::fs::read_to_string(crate::paths::plugin_secrets_path(
                &dir,
                "cadre.asset-studio"
            ))
            .expect("secrets moved"),
            r#"{"apiKey":"sk"}"#,
        );
        assert!(!dir.join("gear-zero-sync").exists());
        assert_eq!(
            std::fs::read_to_string(
                dir.join("cadre.gear-zero-sync")
                    .join("abc")
                    .join("state.json")
            )
            .expect("sync state moved"),
            "{}",
        );
    }

    #[test]
    fn the_plugins_id_migration_leaves_a_pre_existing_new_name_file_untouched() {
        let dir = migration_dir("pre-existing");
        std::fs::write(
            crate::paths::plugin_config_path(&dir, "ui-studio"),
            r#"{"from":"old"}"#,
        )
        .expect("old");
        std::fs::write(
            crate::paths::plugin_config_path(&dir, "cadre.ui-studio"),
            r#"{"from":"new"}"#,
        )
        .expect("new");

        crate::paths::migrate_plugin_ids(&dir).expect("migrates");

        assert_eq!(
            std::fs::read_to_string(crate::paths::plugin_config_path(&dir, "cadre.ui-studio"))
                .expect("new kept"),
            r#"{"from":"new"}"#,
            "the new name wins",
        );
        assert_eq!(
            std::fs::read_to_string(crate::paths::plugin_config_path(&dir, "ui-studio"))
                .expect("old kept"),
            r#"{"from":"old"}"#,
            "and the old one is left beside it rather than clobbered or discarded",
        );
    }

    #[test]
    fn the_plugins_id_migration_runs_once_and_does_not_resurrect_a_deleted_file() {
        let dir = migration_dir("once");
        std::fs::write(
            crate::paths::plugin_config_path(&dir, "ui-studio"),
            r#"{"from":"old"}"#,
        )
        .expect("old");
        std::fs::write(
            crate::paths::plugin_config_path(&dir, "cadre.ui-studio"),
            r#"{"from":"new"}"#,
        )
        .expect("new");
        crate::paths::migrate_plugin_ids(&dir).expect("migrates");
        // The flat file is still on disk (the case above), so a migration that ran a second time
        // would move it into the name the person has since cleared.
        std::fs::remove_file(crate::paths::plugin_config_path(&dir, "cadre.ui-studio"))
            .expect("the person deletes it");

        crate::paths::migrate_plugin_ids(&dir).expect("second call");

        assert!(
            !crate::paths::plugin_config_path(&dir, "cadre.ui-studio").exists(),
            "a deleted file must stay deleted -- the migration runs once, not on every boot",
        );
        assert!(
            crate::paths::plugin_config_path(&dir, "ui-studio").exists(),
            "and nothing else moved either"
        );
    }

    #[test]
    fn the_plugins_id_migration_touches_nothing_a_project_keyed_by_name_owns() {
        let dir = migration_dir("dsh");
        // `.dsh/<name>/` and `.cadre/<name>/` are the plugin's *project* data, keyed by the
        // package's name rather than its id, and no id rename may reach them.
        let dsh = dir.join(".dsh").join("asset-studio");
        std::fs::create_dir_all(&dsh).expect("dsh dir");
        std::fs::write(dsh.join("index.json"), r#"{"formatVersion":1}"#).expect("index");
        assert!(
            dsh.join("index.json").exists(),
            "the project store exists before"
        );

        crate::paths::migrate_plugin_ids(&dir).expect("migrates");

        assert_eq!(
            std::fs::read_to_string(dsh.join("index.json"))
                .expect("the project store exists after"),
            r#"{"formatVersion":1}"#,
        );
        assert!(
            !dir.join(".dsh").join("cadre.asset-studio").exists(),
            "nothing under .dsh/ was renamed"
        );
    }

    #[test]
    fn a_fresh_machine_reports_every_bundled_plugin_disabled() {
        let Some((_, roots)) = fixture("fresh") else {
            return;
        };
        let store = PluginsStore::with_roots(roots);
        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        assert!(
            !result.plugins.is_empty(),
            "the bundled registry is not empty"
        );
        assert!(result.plugins.iter().all(|state| !state.enabled));
        assert!(result
            .plugins
            .iter()
            .any(|state| state.manifest.id == "cadre.asset-studio"));
    }

    /// The real daemon's startup migrations enable the bundled Summary and Git surfaces.
    #[test]
    fn real_roots_enable_core_and_preserve_an_explicit_disable() {
        let Some((state, mut roots)) = fixture("core-default") else {
            return;
        };
        roots.builtin = Some(crate::paths::builtin_plugins_dir(&state));
        let store = PluginsStore::with_roots(roots.clone());
        let plugins = store.list().plugins;
        for id in ["cadre.core", "cadre.git-panel", "cadre.github"] {
            assert!(
                plugins
                    .iter()
                    .any(|item| item.manifest.id == id && item.enabled),
                "{id} is on"
            );
        }
        assert!(!plugins
            .iter()
            .any(|item| item.manifest.id == "cadre.asset-studio" && item.enabled));
        store.set_enabled("cadre.core", false).unwrap();
        let reopened = PluginsStore::with_roots(roots);
        assert!(reopened
            .list()
            .plugins
            .iter()
            .any(|item| item.manifest.id == "cadre.core" && !item.enabled));
    }

    fn config_read_cmd(plugin_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsConfigReadCmd(
            cadre_protocol::generated::MachinePluginsConfigReadCmd {
                r#type: cadre_protocol::generated::MachinePluginsConfigReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: plugin_id.to_string(),
                request_id: Some("r-c".to_string()),
            },
        )
    }

    fn config_write_cmd(
        plugin_id: &str,
        values: &[(&str, &str)],
        secrets: Option<&[(&str, Option<&str>)]>,
    ) -> ClientCommand {
        ClientCommand::MachinePluginsConfigWriteCmd(
            cadre_protocol::generated::MachinePluginsConfigWriteCmd {
                r#type: cadre_protocol::generated::MachinePluginsConfigWriteCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: plugin_id.to_string(),
                request_id: Some("r-w".to_string()),
                values: values
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                    .collect(),
                secrets: secrets.map(|pairs| {
                    pairs
                        .iter()
                        .map(|(k, v)| ((*k).to_string(), v.map(str::to_string)))
                        .collect()
                }),
            },
        )
    }

    fn config_of(event: DaemonEvent) -> cadre_protocol::generated::MachinePluginsConfigResult {
        match event {
            DaemonEvent::MachinePluginsConfigResult(result) => result,
            other => panic!("expected a config result, got {other:?}"),
        }
    }

    fn error_message(event: DaemonEvent) -> String {
        match event {
            DaemonEvent::SessionEvent(event) => event.event.data.expect("data")["message"]
                .as_str()
                .expect("message")
                .to_string(),
            other => panic!("expected an error, got {other:?}"),
        }
    }

    #[test]
    fn config_write_then_read_reports_values_and_secret_names_but_never_the_secret() {
        let Some((dir, roots)) = fixture("config-round-trip") else {
            return;
        };
        let store = PluginsStore::with_roots(roots);
        let written = config_of(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd(
                    "cadre.asset-studio",
                    &[
                        ("provider", "openai-compatible"),
                        ("baseUrl", "https://api.example/v1"),
                        ("model", "gpt-image-1"),
                    ],
                    Some(&[("apiKey", Some("sk-secret"))]),
                ),
            )
            .expect("answered"),
        );
        assert_eq!(written.values["provider"], "openai-compatible");
        assert_eq!(written.values["model"], "gpt-image-1");
        assert_eq!(written.secrets_set, vec!["apiKey".to_string()]);
        assert!(!serde_json::to_string(&written)
            .expect("json")
            .contains("sk-secret"));

        // A read (no permit needed) reports the same state; only the correlation id differs.
        let read = config_of(
            answer(&store, false, &now, &config_read_cmd("cadre.asset-studio")).expect("answered"),
        );
        assert_eq!(
            (read.values, read.secrets_set),
            (written.values.clone(), written.secrets_set.clone())
        );
        // On disk: the values file the service reads, and the secret apart from it.
        let values_file =
            std::fs::read_to_string(dir.join("cadre.asset-studio.json")).expect("values file");
        assert!(values_file.contains("gpt-image-1") && !values_file.contains("sk-secret"));
        assert_eq!(
            crate::paths::plugin_secret(&dir, "cadre.asset-studio", "apiKey").as_deref(),
            Some("sk-secret")
        );

        // Clearing: an empty value drops the key, a null secret drops the secret; unmentioned keys stay.
        let cleared = config_of(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd(
                    "cadre.asset-studio",
                    &[("model", "")],
                    Some(&[("apiKey", None)]),
                ),
            )
            .expect("answered"),
        );
        assert!(!cleared.values.contains_key("model"));
        assert_eq!(cleared.values["provider"], "openai-compatible");
        assert!(cleared.secrets_set.is_empty());
        assert_eq!(
            crate::paths::plugin_secret(&dir, "cadre.asset-studio", "apiKey"),
            None
        );
    }

    #[test]
    fn config_write_refuses_undeclared_keys_secrets_as_values_and_unknown_choices() {
        let Some(store) = store_for("config-refusals") else {
            return;
        };
        let undeclared = error_message(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd("cadre.asset-studio", &[("bogus", "x")], None),
            )
            .expect("answered"),
        );
        assert!(undeclared.contains("bogus"), "{undeclared}");
        let leaked = error_message(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd("cadre.asset-studio", &[("apiKey", "sk")], None),
            )
            .expect("answered"),
        );
        assert!(leaked.contains("secret"), "{leaked}");
        let choice = error_message(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd("cadre.asset-studio", &[("provider", "dall-e")], None),
            )
            .expect("answered"),
        );
        assert!(choice.contains("dall-e"), "{choice}");
        let unknown = error_message(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd("no-such-plugin", &[], None),
            )
            .expect("answered"),
        );
        assert!(unknown.contains("no-such-plugin"), "{unknown}");
        assert!(!store.state_dir().join("cadre.asset-studio.json").exists());
    }

    #[test]
    fn config_write_without_permit_is_refused_and_nothing_is_stored() {
        let Some(store) = store_for("config-no-permit") else {
            return;
        };
        let message = error_message(
            answer(
                &store,
                false,
                &now,
                &config_write_cmd("cadre.asset-studio", &[("model", "m")], None),
            )
            .expect("answered"),
        );
        assert!(message.contains("owner"), "{message}");
        assert!(!store.state_dir().join("cadre.asset-studio.json").exists());
    }

    #[test]
    fn set_enabled_true_then_a_read_reports_it_enabled() {
        let Some(store) = store_for("enable-then-read") else {
            return;
        };
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "cadre.asset-studio", true),
        )
        .expect("answered");
        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        let asset_studio = result
            .plugins
            .iter()
            .find(|s| s.manifest.id == "cadre.asset-studio")
            .unwrap();
        assert!(asset_studio.enabled);
    }

    /// Disabling must not remove the plugin from the roster the next read reports -- only flip its
    /// bit -- which is the "disabling retains data" requirement made concrete for the one piece of
    /// data this module holds: the manifest itself, still advertised and still `enabled: false`.
    #[test]
    fn disabling_a_plugin_still_advertises_its_manifest() {
        let Some(store) = store_for("disable-retains") else {
            return;
        };
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "cadre.asset-studio", true),
        )
        .expect("enable");
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "cadre.asset-studio", false),
        )
        .expect("disable");

        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        let asset_studio = result
            .plugins
            .iter()
            .find(|s| s.manifest.id == "cadre.asset-studio")
            .unwrap();
        assert!(!asset_studio.enabled);
        assert_eq!(asset_studio.manifest.contributions.len(), 2);
    }

    /// The pet ships beside Asset Studio, off by default like everything else, and with the one
    /// contribution the client hosts for it. A duplicate id would make `set_enabled` ambiguous.
    #[test]
    fn the_desktop_pet_is_bundled_disabled_and_every_bundled_id_is_distinct() {
        let Some(store) = store_for("pet-bundled") else {
            return;
        };
        let listed = store.list();
        assert!(listed.broken.is_empty(), "{:?}", listed.broken);
        let ids: std::collections::BTreeSet<&str> = listed
            .plugins
            .iter()
            .map(|p| p.manifest.id.as_str())
            .collect();
        assert_eq!(ids.len(), listed.plugins.len(), "bundled plugin ids repeat");
        let pet = listed
            .plugins
            .into_iter()
            .find(|s| s.manifest.id == "cadre.desktop-pet")
            .expect("cadre.desktop-pet is bundled");
        assert!(!pet.enabled);
        assert!(pet.manifest.permissions.is_empty());
        assert_eq!(pet.manifest.contributions.len(), 1);
        store
            .set_enabled("cadre.desktop-pet", true)
            .expect("enable the pet");
        assert!(is_enabled(store.state_dir(), "cadre.desktop-pet"));
    }

    #[test]
    fn godot_play_is_bundled_disabled_with_native_service_and_engine_setting() {
        let Some(store) = store_for("godot-play-bundled") else {
            return;
        };
        let game = store
            .list()
            .plugins
            .into_iter()
            .find(|s| s.manifest.id == "cadre.godot-play")
            .expect("Godot Play must be discoverable in the plugin store");
        assert!(!game.enabled);
        assert_eq!(game.manifest.contributions.len(), 2);
        assert!(game
            .manifest
            .settings
            .unwrap()
            .iter()
            .any(|setting| setting.key == "godotPath"));
        store.set_enabled("cadre.godot-play", true).unwrap();
        assert!(is_enabled(store.state_dir(), "cadre.godot-play"));
    }

    /// The Zero theme is the third bundled plugin and the first `theme` contribution. Deserialising
    /// its manifest through the generated `PluginContributionTheme` is the daemon's whole part in it,
    /// and this is where that is proved: a manifest field the schema does not know, or a colour that
    /// is not a hex literal, fails here rather than in a client that never sees the roster.
    #[test]
    fn the_zero_theme_is_bundled_disabled_and_declares_one_theme_contribution() {
        let Some(store) = store_for("zero-theme-bundled") else {
            return;
        };
        let zero = store
            .list()
            .plugins
            .into_iter()
            .find(|s| s.manifest.id == "cadre.zero-theme")
            .expect("cadre.zero-theme is bundled");
        assert!(!zero.enabled);
        assert!(zero.manifest.permissions.is_empty());
        assert_eq!(zero.manifest.contributions.len(), 1);
        let PluginContribution::PluginContributionTheme(theme) = &zero.manifest.contributions[0]
        else {
            panic!("the Zero theme's one contribution is a theme");
        };
        assert_eq!(theme.id, "cadre.zero-theme.zero");
        assert_eq!(theme.light.bg, "#f0eee9");
        assert_eq!(theme.dark.bg, "#1a1a1a");
        assert_eq!(theme.radius, "12px");
        let surface = theme
            .surface
            .as_ref()
            .expect("the Zero theme opts into pop surfaces");
        assert_eq!(surface.border_width.as_deref(), Some("2px"));
        assert_eq!(surface.pop_shadow.as_deref(), Some("4px"));
        assert_eq!(
            theme.fonts.as_ref().and_then(|f| f.body.as_deref()),
            Some("Space Grotesk")
        );
        store
            .set_enabled("cadre.zero-theme", true)
            .expect("enable the theme");
        assert!(is_enabled(store.state_dir(), "cadre.zero-theme"));
    }

    /// UI Studio is the fifth bundled plugin and the second with a `service`: an editor tab whose
    /// calls the daemon routes to a supervised Node child (the generic `node_service::Router`,
    /// specced from this manifest). Its two settings
    /// are what the Plugin Store renders and what the service is handed as `config`.
    /// #1384: a declared `godotPath` text setting is offered what this machine has installed, and
    /// the search runs for nothing else -- a plugin without the setting never walks the disk.
    #[test]
    fn detected_values_offer_installed_godot_for_a_godot_path_setting_only() {
        let field = |key: &str, kind: &str| -> PluginSettingField {
            serde_json::from_value(serde_json::json!({"key": key, "kind": kind, "label": key}))
                .unwrap()
        };
        let found = || {
            vec![
                r"C:\Godot\Godot_v4.7-stable_win64.exe".to_owned(),
                "/usr/bin/godot".to_owned(),
            ]
        };
        let detected =
            detected_values(&[field("godotPath", "text"), field("other", "text")], found);
        assert_eq!(detected.len(), 1);
        assert_eq!(detected["godotPath"], found());
        assert!(detected_values(&[field("godotPath", "text")], Vec::new).is_empty());
        let never =
            || -> Vec<String> { panic!("searched for a plugin that declares no godotPath") };
        assert!(detected_values(&[field("other", "text")], never).is_empty());
        assert!(detected_values(&[field("godotPath", "secret")], never).is_empty());
    }

    #[test]
    fn ui_studio_is_bundled_disabled_with_an_editor_a_service_and_two_settings() {
        let Some(store) = store_for("ui-studio-bundled") else {
            return;
        };
        let ui_studio = store
            .list()
            .plugins
            .into_iter()
            .find(|s| s.manifest.id == "cadre.ui-studio")
            .expect("cadre.ui-studio is bundled");
        assert!(!ui_studio.enabled);
        assert_eq!(ui_studio.manifest.contributions.len(), 2);
        let keys: Vec<&str> = ui_studio
            .manifest
            .settings
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|f| f.key.as_str())
            .collect();
        assert_eq!(keys, ["godotPath", "renderTimeoutMs"]);
        store
            .write_config(
                "cadre.ui-studio",
                &[("godotPath".to_string(), "/opt/godot".to_string())]
                    .into_iter()
                    .collect(),
                None,
            )
            .expect("a declared text setting is accepted");
        assert_eq!(
            crate::paths::read_plugin_config(store.state_dir(), "cadre.ui-studio")["godotPath"],
            serde_json::Value::String("/opt/godot".into())
        );
        store
            .set_enabled("cadre.ui-studio", true)
            .expect("enable the plugin");
        assert!(is_enabled(store.state_dir(), "cadre.ui-studio"));
    }

    #[test]
    fn three_d_previewer_is_bundled_disabled_with_one_read_only_editor() {
        let Some(store) = store_for("3d-previewer-bundled") else {
            return;
        };
        let pbr = store
            .list()
            .plugins
            .into_iter()
            .find(|s| s.manifest.id == "cadre.3d-previewer")
            .expect("cadre.3d-previewer is bundled");
        assert!(!pbr.enabled);
        assert_eq!(pbr.manifest.name, "3D Asset Studio");
        assert!(pbr.manifest.permissions.is_empty());
        assert_eq!(pbr.manifest.contributions.len(), 2);
        let PluginContribution::PluginContributionEditor(editor) = &pbr.manifest.contributions[0]
        else {
            panic!("cadre.3d-previewer contributes an editor");
        };
        assert_eq!(editor.id, "cadre.3d-previewer.editor");
        assert_eq!(editor.title, "3D Asset Studio");
        assert_eq!(editor.entry, "frame/3d-previewer.editor.html");
        let PluginContribution::PluginContributionService(service) = &pbr.manifest.contributions[1]
        else {
            panic!("scene assets contribute a service");
        };
        assert_eq!(service.id, "cadre.3d-previewer.service");
    }

    #[test]
    fn an_unknown_plugin_id_is_answered_with_an_error_rather_than_silently_accepted() {
        let Some(store) = store_for("unknown-id") else {
            return;
        };
        let event = answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "no-such-plugin", true),
        )
        .expect("answered");
        let DaemonEvent::SessionEvent(event) = event else {
            panic!("wrong event")
        };
        assert_eq!(event.event.kind, EventKind::Error);
    }

    #[test]
    fn without_write_permit_a_set_enabled_is_refused_and_nothing_is_stored() {
        let Some(store) = store_for("no-write-permit") else {
            return;
        };
        let event = answer(
            &store,
            false,
            &now,
            &set_enabled_cmd("m-1", "cadre.asset-studio", true),
        )
        .expect("answered");
        let DaemonEvent::SessionEvent(event) = event else {
            panic!("wrong event")
        };
        assert_eq!(event.event.kind, EventKind::Error);

        let read = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = read else {
            panic!("wrong event")
        };
        assert!(
            result.plugins.iter().all(|state| !state.enabled),
            "the refused write must not land"
        );
    }

    /// Asset Studio v1 declares exactly its visible editor and supervised service.
    #[test]
    fn the_asset_studio_manifest_declares_only_editor_and_service() {
        let Some(store) = store_for("asset-studio-manifest") else {
            return;
        };
        let manifest = store
            .package(crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID)
            .expect("cadre.asset-studio is bundled")
            .manifest;
        assert_eq!(
            manifest.id,
            crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID
        );
        let ids: Vec<&str> = manifest
            .contributions
            .iter()
            .map(|contribution| match contribution {
                PluginContribution::PluginContributionEditor(c) => c.id.as_str(),
                PluginContribution::PluginContributionService(c) => c.id.as_str(),
                other => panic!("unexpected contribution {other:?}"),
            })
            .collect();
        assert_eq!(
            ids,
            crate::asset_studio::router::CONTRIBUTIONS
                .iter()
                .rev()
                .copied()
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn an_unrelated_command_is_not_answered() {
        let Some(store) = store_for("unrelated") else {
            return;
        };
        let cmd = ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        });
        assert!(answer(&store, true, &now, &cmd).is_none());
    }

    /// What the roster says about *where a plugin came from* and *what failed to load*: a bundled
    /// entry reports itself as such with the daemon's start for its install moment (the wire needs a
    /// timestamp and the loader has none), and a directory that would not load is listed, not dropped.
    #[test]
    fn the_roster_reports_installed_provenance_and_broken_directories() {
        let Some((_, roots)) = fixture("provenance") else {
            return;
        };
        let bundled = roots.bundled.as_ref().unwrap();
        let expected_plugins = std::fs::read_dir(bundled).unwrap().count();
        let bad = bundled.join("broken-one");
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::write(bad.join("manifest.json"), "nope").unwrap();
        let store = PluginsStore::with_roots(roots);
        let listed = store.list();
        let studio = listed
            .plugins
            .iter()
            .find(|p| p.manifest.id == "cadre.asset-studio")
            .unwrap();
        let installed = studio.installed.as_ref().expect("provenance");
        assert_eq!(
            installed.source,
            cadre_protocol::generated::PluginInstallSource::Bundled
        );
        assert_eq!(installed.version, studio.manifest.version);
        assert!(!installed.installed_at.is_empty());
        assert!(studio.shadowed.is_none());
        assert_eq!(listed.broken.len(), 1, "{:?}", listed.broken);
        assert!(
            listed.broken[0].directory.ends_with("broken-one"),
            "{}",
            listed.broken[0].directory
        );
        // And the wire event carries both lists, with nothing installing yet.
        let DaemonEvent::MachinePluginsResult(result) =
            answer(&store, true, &now, &read_cmd("m-1")).unwrap()
        else {
            panic!()
        };
        assert_eq!(result.broken.as_deref().map(<[_]>::len), Some(1));
        assert_eq!(result.installing.as_deref(), Some(&[][..]));
        assert_eq!(result.plugins.len(), expected_plugins);
    }

    #[test]
    fn set_enabled_refuses_an_id_the_roster_does_not_hold_and_accepts_one_it_does() {
        let Some((_, roots)) = fixture("known-ids") else {
            return;
        };
        let store = PluginsStore::with_roots(roots);
        assert!(is_unknown_plugin(
            &store.set_enabled("no-such-plugin", true).unwrap_err()
        ));
        store.set_enabled("cadre.desktop-pet", true).unwrap();
        assert!(is_enabled(store.state_dir(), "cadre.desktop-pet"));
    }

    /// An `installed.json` record whose `source` this build does not know is still listed -- as
    /// `path`, the source that claims the least -- rather than dropped or panicked over.
    #[test]
    fn an_installed_record_with_an_unknown_source_is_listed_as_path() {
        let Some((state, roots)) = fixture("unknown-source") else {
            return;
        };
        let dir = crate::paths::plugin_package_dir(&state, "cadre.zero-theme", "9.9.9");
        std::fs::create_dir_all(&dir).unwrap();
        let bundled = roots
            .bundled
            .clone()
            .unwrap()
            .join("cadre.zero-theme")
            .join("manifest.json");
        let mut manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(bundled).unwrap()).unwrap();
        manifest["version"] = "9.9.9".into();
        std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        std::fs::write(dir.join("icon.svg"), "<svg/>").unwrap();
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.insert(
                "cadre.zero-theme".into(),
                crate::paths::InstalledPluginRecord {
                    version: "9.9.9".into(),
                    source: "teleported".into(),
                    url: None,
                    sha256: None,
                    installed_at: "2026-09-08T00:00:00Z".into(),
                    platform: "any".into(),
                    permissions: None,
                },
            );
            true
        })
        .unwrap();
        let listed = PluginsStore::with_roots(roots).list();
        assert!(listed.broken.is_empty(), "{:?}", listed.broken);
        let zero = listed
            .plugins
            .iter()
            .find(|p| p.manifest.id == "cadre.zero-theme")
            .unwrap();
        let installed = zero.installed.as_ref().unwrap();
        assert_eq!(
            installed.source,
            cadre_protocol::generated::PluginInstallSource::Path
        );
        assert_eq!(installed.installed_at, "2026-09-08T00:00:00Z");
        assert_eq!(
            zero.shadowed.as_ref().map(|s| s.version.as_str()),
            Some("0.1.0")
        );
    }

    // ------------------------------------------------------------------------------------------
    // The relay decorator: the same shared state, under the caller's share role.
    // ------------------------------------------------------------------------------------------

    /// Everything one relay caller was sent, on both channels: the text events and the bulk
    /// frames `Caller::reply_binary` carries (a `RelayFsContext` forwards to the second closure).
    #[derive(Default)]
    struct RelayWire {
        events: std::sync::Mutex<Vec<DaemonEvent>>,
        frames: std::sync::Mutex<Vec<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)>>,
        binary_finished: tokio::sync::Notify,
    }

    impl RelayWire {
        fn caller(self: &Arc<Self>, user_id: &str) -> cadre_forwarder::Caller {
            let events = Arc::clone(self);
            let frames = Arc::clone(self);
            cadre_forwarder::Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: format!("relay:b1:{user_id}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: user_id.to_string(),
                        name: user_id.to_string(),
                        avatar: None,
                    }),
                    binding_id: Some("b1".to_string()),
                    local: false,
                    reply: Arc::new(move |event| {
                        events.events.lock().unwrap().push(event);
                        events.binary_finished.notify_one();
                    }),
                },
                Arc::new(
                    move |header: &cadre_protocol::generated::BinaryFrameHeader, payload: &[u8]| {
                        frames
                            .frames
                            .lock()
                            .unwrap()
                            .push((header.clone(), payload.to_vec()));
                        if header.r#final == Some(true) {
                            frames.binary_finished.notify_one();
                        }
                    },
                ),
            )
        }

        fn events(&self) -> Vec<DaemonEvent> {
            self.events.lock().unwrap().clone()
        }

        async fn settled(&self) -> Vec<DaemonEvent> {
            // Spawned answers land a tick or two later.
            for _ in 0..50 {
                if !self.events.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            self.events()
        }

        /// Wait for the final binary frame or a refusal on the text channel.
        async fn binary_settled(
            &self,
        ) -> Vec<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)> {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                self.binary_finished.notified(),
            )
            .await
            .expect("relay asset read did not finish");
            self.frames.lock().unwrap().clone()
        }
    }

    #[derive(Default)]
    struct Passthrough {
        seen: std::sync::Mutex<Vec<String>>,
    }

    impl std::fmt::Debug for Passthrough {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("Passthrough").finish_non_exhaustive()
        }
    }

    impl cadre_forwarder::ForwarderHost for Passthrough {
        fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
            Vec::new()
        }

        fn subscribe_events(
            &self,
            _: cadre_transport::host::EventHandler,
        ) -> cadre_transport::host::Subscription {
            cadre_transport::host::Subscription::noop()
        }

        fn handle<'a>(
            &'a self,
            command: ClientCommand,
            _: &'a cadre_forwarder::Caller,
        ) -> cadre_forwarder::host::BoxFuture<'a, ()> {
            Box::pin(async move {
                let kind = serde_json::to_value(&command)
                    .ok()
                    .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_string));
                self.seen.lock().unwrap().push(kind.unwrap_or_default());
            })
        }
    }

    /// `owner` owns the machine, `mate` collaborates, anyone else has no role here.
    fn roles() -> crate::projects::ProjectRoleResolver {
        Arc::new(|caller: &cadre_forwarder::Caller| {
            match caller.identity().map(|id| id.user_id.as_str()) {
                Some("owner") => Some(cadre_protocol::generated::Role::Owner),
                Some("mate") => Some(cadre_protocol::generated::Role::Collaborator),
                _ => None,
            }
        })
    }

    fn relay_host(
        roots: packages::PackageRoots,
        services: Vec<(&str, Arc<dyn ServicePlugin>)>,
    ) -> (RelayPluginsHost, Arc<Passthrough>, Arc<PluginsShared>) {
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let shared = Arc::new(PluginsShared::with_roots(roots, manager));
        for (plugin_id, service) in services {
            shared.set_service(plugin_id, service);
        }
        let inner = Arc::new(Passthrough::default());
        let host = RelayPluginsHost::new(
            Arc::clone(&inner) as Arc<dyn cadre_forwarder::ForwarderHost>,
            Arc::clone(&shared),
            "m-1",
            roles(),
            Arc::new(|| "2026-09-04T00:00:00Z".to_string()),
        );
        (host, inner, shared)
    }

    /// A `ServicePlugin` that records what it was asked to do and answers nothing.
    ///
    /// The right double for this host: routing is what `RelayPluginsHost` decides, and the router's
    /// own authorization is `asset_studio::authz`'s business and tested there. Against a real router
    /// every relay call in this file stops at `resolve`'s `no-role` -- which proves the call arrived
    /// and *nothing* about the generation carried with it or the enable bit read before it.
    #[derive(Default)]
    struct Recorder {
        generation: std::sync::atomic::AtomicU64,
        /// Every `set_enabled`, in order: what a roster write settles.
        enabled: std::sync::Mutex<Vec<bool>>,
        /// Every routed call, as `(method, generation)`.
        routed: std::sync::Mutex<Vec<(String, u64)>>,
        /// Every refusal this host produced instead of routing.
        refused: std::sync::Mutex<Vec<String>>,
    }

    impl ServicePlugin for Arc<Recorder> {
        fn generation(&self) -> u64 {
            self.generation.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn set_enabled(&self, enabled: bool) {
            self.enabled.lock().unwrap().push(enabled);
        }

        fn handle_authorized(
            &self,
            call: PluginCall,
            _ctx: Arc<dyn cadre_fs::ReplyContext>,
            generation: u64,
        ) -> futures::future::BoxFuture<'static, ()> {
            self.routed
                .lock()
                .unwrap()
                .push((call.method.clone(), generation));
            Box::pin(async {})
        }

        fn refuse(&self, _ctx: &dyn cadre_fs::ReplyContext, _call: &PluginCall, message: &str) {
            self.refused.lock().unwrap().push(message.to_string());
        }
    }

    impl Recorder {
        fn routed(&self) -> Vec<(String, u64)> {
            self.routed.lock().unwrap().clone()
        }

        /// The routed calls once the spawned task has run. A routed call is deliberately *not*
        /// awaited by `handle` -- that is the property the spawn exists for -- so reading the
        /// recorder in the same breath would read it before the task exists.
        async fn routed_settled(&self) -> Vec<(String, u64)> {
            for _ in 0..50 {
                if !self.routed.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            self.routed()
        }

        fn refused(&self) -> Vec<String> {
            self.refused.lock().unwrap().clone()
        }

        fn enabled(&self) -> Vec<bool> {
            self.enabled.lock().unwrap().clone()
        }
    }

    /// A machine with no Node and no way to fetch one -- see the case that uses it.
    struct NoNode;

    impl crate::node_runtime::Prober for NoNode {
        fn probe(&self, _path: &Path) -> Result<String, String> {
            Err("no node here".to_string())
        }
    }

    #[async_trait::async_trait]
    impl crate::node_runtime::Downloader for NoNode {
        async fn fetch(&self, url: &str, _max_bytes: usize) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other(format!(
                "{url} is not reachable from this test"
            )))
        }
    }

    /// An Asset Studio router over the echo supervisor, and the generic node router over its own,
    /// specced from the fixture's cadre.ui-studio manifest -- what a daemon attaches, so a call routed
    /// here reaches a real router rather than a stand-in for one.
    fn routers(
        dir: &Path,
        roots: &packages::PackageRoots,
    ) -> (crate::asset_studio::Router, node_service::Router) {
        let manifest = packages::read_manifest(
            &roots
                .bundled
                .clone()
                .expect("a bundled root")
                .join("cadre.ui-studio")
                .join("manifest.json"),
        )
        .expect("the fixture's cadre.ui-studio manifest");
        let spec = node_service::ServiceSpec::from_manifest(&manifest)
            .expect("cadre.ui-studio declares a node service");
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let projects = Arc::new(cadre_daemon_support::projects::ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::new(cadre_vcs::VcsRegistry::new()),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    dir.join("projects.json"),
                )),
                worktree_root: Some(dir.join("worktrees")),
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ));
        let authorizer = || {
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                crate::fs::create_fs_authorizer(&projects, &manager, dir),
            )
        };
        (
            crate::asset_studio::Router::with_supervisor(
                authorizer(),
                dir.to_path_buf(),
                crate::asset_studio::supervisor::tests::echo_supervisor(),
            ),
            node_service::Router::with_supervisor(
                spec,
                authorizer(),
                dir.to_path_buf(),
                crate::asset_studio::supervisor::tests::echo_supervisor(),
            ),
        )
    }

    fn set_enabled(plugin_id: &str, enabled: bool, request_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsSetEnabledCmd(
            cadre_protocol::generated::MachinePluginsSetEnabledCmd {
                skill: None,
                r#type: "machine.plugins.setEnabled".to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: plugin_id.to_string(),
                enabled,
                answering: None,
                request_id: Some(request_id.to_string()),
            },
        )
    }

    fn read_roster(request_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsReadCmd(cadre_protocol::generated::MachinePluginsReadCmd {
            r#type: "machine.plugins.read".to_string(),
            machine_id: "m-1".to_string(),
            request_id: Some(request_id.to_string()),
        })
    }

    fn plugin_call(plugin_id: &str, contribution_id: &str, method: &str) -> ClientCommand {
        ClientCommand::PluginCall(cadre_protocol::generated::PluginCall {
            r#type: "plugin.call".to_string(),
            context: cadre_protocol::generated::PluginContextRef {
                workspace_path: None,
                machine_id: "m-1".to_string(),
                session_id: Some("sess-a".to_string()),
            },
            plugin_id: plugin_id.to_string(),
            contribution_id: contribution_id.to_string(),
            instance_id: Some("tab-1".to_string()),
            method: method.to_string(),
            params: Some(serde_json::json!({})),
            request_id: Some("req-1".to_string()),
        })
    }

    fn studio_call(method: &str) -> ClientCommand {
        plugin_call("cadre.asset-studio", "cadre.asset-studio.editor", method)
    }

    fn message_of(event: &DaemonEvent) -> String {
        match event {
            DaemonEvent::SessionEvent(e) => e
                .event
                .data
                .as_ref()
                .and_then(|d| d["message"].as_str())
                .unwrap_or_default()
                .to_string(),
            DaemonEvent::PluginError(e) => e.message.clone(),
            other => format!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn over_a_relay_the_owner_turns_a_plugin_on_and_the_snapshot_is_numbered_by_the_shared_counter(
    ) {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-owner-write") else {
            return;
        };
        let (host, inner, shared) = relay_host(roots, Vec::new());
        let wire = Arc::new(RelayWire::default());

        host.handle(
            set_enabled("cadre.asset-studio", true, "w-1"),
            &wire.caller("owner"),
        )
        .await;
        let events = wire.events();
        let [DaemonEvent::MachinePluginsResult(reply)] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(
            (reply.request_id.as_deref(), reply.revision),
            (Some("w-1"), Some(1))
        );
        assert!(reply
            .plugins
            .iter()
            .any(|p| p.manifest.id == "cadre.asset-studio" && p.enabled));
        assert!(is_enabled(&dir, "cadre.asset-studio"));
        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "answered here, never passed through"
        );

        // The local socket answering next sees the same counter: one write, one number.
        let local = shared
            .answer_roster(true, &now, &set_enabled("cadre.desktop-pet", true, "w-2"))
            .expect("answered");
        let DaemonEvent::MachinePluginsResult(local) = local.event else {
            panic!()
        };
        assert_eq!(local.revision, Some(2));
    }

    /// A bundled package's `installedAt` is the daemon's start, not the moment of the read: two
    /// answers from one shared half agree, so a client comparing them never sees an install move.
    #[test]
    fn two_roster_reads_through_one_shared_half_stamp_the_same_install_moment_on_bundled_entries() {
        let Some((_, roots)) = fixture("stable-installed-at") else {
            return;
        };
        let (_, _, shared) = relay_host(roots, Vec::new());
        let installed_at = |answered: Answered| {
            let DaemonEvent::MachinePluginsResult(result) = answered.event else {
                panic!()
            };
            let studio = result
                .plugins
                .into_iter()
                .find(|p| p.manifest.id == "cadre.asset-studio")
                .expect("cadre.asset-studio");
            studio.installed.expect("provenance").installed_at
        };
        let first = installed_at(
            shared
                .answer_roster(false, &now, &read_roster("r-1"))
                .expect("answered"),
        );
        // Past the millisecond the stamp is written at, so a per-read stamp would differ.
        std::thread::sleep(std::time::Duration::from_millis(5));
        let second = installed_at(
            shared
                .answer_roster(false, &now, &read_roster("r-2"))
                .expect("answered"),
        );
        assert_eq!(first, second);
    }

    /// The enablement migration runs when the shared half is built, and never on a read: a roster
    /// read, a name lookup or a scope check must leave `plugins.json` exactly as it found it.
    #[test]
    fn reads_through_the_shared_half_do_not_rewrite_the_enablement_file() {
        let Some((state, roots)) = fixture("reads-are-pure") else {
            return;
        };
        let (_, _, shared) = relay_host(roots, Vec::new());
        // Written *after* construction, so only a read could move it.
        crate::paths::set_plugin_enabled(&state, "aseprite", true).unwrap();
        let before = std::fs::read_to_string(crate::paths::plugins_path(&state)).unwrap();
        let _ = shared
            .answer_roster(false, &now, &read_roster("r-1"))
            .expect("answered");
        let _ = shared.plugin_name("cadre.asset-studio");
        let _ = shared.unrouted_refusal("cadre.asset-studio");
        let ClientCommand::PluginCall(call) = studio_call("listProjects") else {
            panic!()
        };
        let _ = shared.scope_refusal(&call);
        assert_eq!(
            std::fs::read_to_string(crate::paths::plugins_path(&state)).unwrap(),
            before
        );
        assert!(crate::paths::read_enabled_plugins(&state).contains("aseprite"));
    }

    #[tokio::test]
    async fn over_a_relay_a_collaborator_reads_the_roster_but_may_not_change_it() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-mate") else {
            return;
        };
        let (host, inner, _) = relay_host(roots, Vec::new());
        let wire = Arc::new(RelayWire::default());

        host.handle(read_roster("r-1"), &wire.caller("mate")).await;
        assert!(
            matches!(wire.events().as_slice(), [DaemonEvent::MachinePluginsResult(r)] if r.request_id.as_deref() == Some("r-1"))
        );

        host.handle(
            set_enabled("cadre.asset-studio", true, "w-1"),
            &wire.caller("mate"),
        )
        .await;
        let refused = wire.events().into_iter().nth(1).expect("a refusal");
        assert!(
            message_of(&refused).contains("owner"),
            "{}",
            message_of(&refused)
        );
        assert!(
            !is_enabled(&dir, "cadre.asset-studio"),
            "nothing was written"
        );
        assert!(inner.seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn over_a_relay_a_stranger_with_no_role_falls_through_to_the_inner_host() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((_, roots)) = fixture("relay-stranger") else {
            return;
        };
        let (host, inner, _) = relay_host(roots, Vec::new());
        let wire = Arc::new(RelayWire::default());
        host.handle(read_roster("r-1"), &wire.caller("nobody"))
            .await;
        assert!(wire.events().is_empty());
        assert_eq!(
            inner.seen.lock().unwrap().as_slice(),
            ["machine.plugins.read"]
        );
    }

    /// **Every** service plugin, not just the first one: the relay decorator this replaced refused
    /// Asset Studio *and* UI Studio by id, so a merge that routed one and forgot the other would
    /// leave the second silently unreachable over a relay -- and its Plugin Store card offering an
    /// editor whose every call times out.
    #[tokio::test]
    async fn over_a_relay_each_service_plugin_is_refused_while_off_and_routed_to_its_own_router_once_on(
    ) {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-service-call") else {
            return;
        };
        let (studio, ui_studio) = routers(&dir, &roots);
        let (host, inner, shared) = relay_host(
            roots,
            vec![
                (
                    crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                    Arc::new(studio) as Arc<dyn ServicePlugin>,
                ),
                (
                    "cadre.ui-studio",
                    Arc::new(ui_studio) as Arc<dyn ServicePlugin>,
                ),
            ],
        );
        let calls = [
            (
                "cadre.asset-studio",
                studio_call("listProjects"),
                "2D Asset Studio is turned off on this machine.",
            ),
            (
                "cadre.ui-studio",
                plugin_call("cadre.ui-studio", "cadre.ui-studio.editor", "status"),
                "UI Studio is turned off on this machine.",
            ),
        ];

        for (plugin_id, call, off_message) in calls {
            // Off: refused here, with the local socket's sentence, and nothing reaches the router.
            let wire = Arc::new(RelayWire::default());
            host.handle(call.clone(), &wire.caller("mate")).await;
            let events = wire.events();
            let [refused] = events.as_slice() else {
                panic!("{plugin_id}: {events:?}")
            };
            assert_eq!(message_of(refused), off_message);
            assert!(inner.seen.lock().unwrap().is_empty());

            // On: not refused at this layer -- the router answers, applying its own authorization.
            shared
                .answer_roster(true, &now, &set_enabled(plugin_id, true, "w-1"))
                .expect("enabled");
            let wire = Arc::new(RelayWire::default());
            host.handle(call, &wire.caller("mate")).await;
            let answered = wire.settled().await;
            let [event] = answered.as_slice() else {
                panic!("{plugin_id}: {answered:?}")
            };
            // The router's own gate spoke -- a typed denial, because this caller has no fs role on
            // the machine yet -- rather than this layer's refusal or the inner host's silence.
            let DaemonEvent::PluginResult(result) = event else {
                panic!("{plugin_id}: {event:?}")
            };
            let error = result
                .result
                .as_ref()
                .and_then(|r| r.get("error"))
                .cloned()
                .unwrap_or_default();
            assert_eq!(error["denial"], "no-role", "{plugin_id}: {error}");
            assert!(
                inner.seen.lock().unwrap().is_empty(),
                "{plugin_id}: a service call is its router's, never the inner host's"
            );
        }
    }

    /// **Every** `plugin.call` nothing routed is answered, not dropped -- and for **any** caller,
    /// role or no role, since a `plugin.call` is always addressed to a daemon service and the
    /// role-gated commands come after it. The decorator this replaced refused both bundled ids
    /// without consulting any router, so a caller always heard something; falling through to the
    /// session manager's catch-all would have left it waiting out its own deadline instead.
    ///
    /// Three ways to go unrouted, two sentences: a roster plugin with a service and no router (this
    /// fixture attaches none) and a roster plugin with no service at all both get "cannot run"; a
    /// plugin the roster does not hold gets "no plugin" -- and that is where a package that failed
    /// to load lands (`broken`, not `packages`), so it is the case an unbuilt checkout's cadre.ui-studio
    /// actually hits.
    #[tokio::test]
    async fn over_a_relay_every_call_nothing_routed_is_refused_rather_than_dropped() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((_, roots)) = fixture("relay-no-router") else {
            return;
        };
        let (host, inner, _) = relay_host(roots, Vec::new());
        let refusal = |command: ClientCommand, user: &'static str| {
            let wire = Arc::new(RelayWire::default());
            let host = &host;
            async move {
                host.handle(command, &wire.caller(user)).await;
                let events = wire.events();
                let [refused] = events.as_slice() else {
                    panic!("{user}: {events:?}")
                };
                message_of(refused)
            }
        };
        assert_eq!(
            refusal(studio_call("listProjects"), "mate").await,
            "This machine cannot run 2D Asset Studio."
        );
        assert_eq!(
            refusal(
                plugin_call("cadre.desktop-pet", "cadre.desktop-pet.widget", "pet.state"),
                "mate"
            )
            .await,
            "This machine cannot run Desktop Pet."
        );
        assert_eq!(
            refusal(
                plugin_call("no-such-plugin", "no-such-plugin.editor", "status"),
                "mate"
            )
            .await,
            "This machine has no plugin \"no-such-plugin\"."
        );
        // A stranger with no role on this machine is told the same, rather than having the call
        // passed to the inner host: the roster commands below are role-gated, a `plugin.call` is not.
        assert_eq!(
            refusal(
                plugin_call("no-such-plugin", "no-such-plugin.editor", "status"),
                "nobody"
            )
            .await,
            "This machine has no plugin \"no-such-plugin\"."
        );
        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "none of the four reached the inner host"
        );
    }

    /// **The scope fence.** A contribution declares the shallowest level it works at, and a call
    /// below it is refused before any router sees it: a client cannot call a project service with
    /// bare machine anchors, whatever else it is allowed to do. A call at or above `min` passes this
    /// layer and meets the router's own authorization instead.
    #[tokio::test]
    async fn over_a_relay_a_call_below_the_contributions_scope_is_refused_before_the_router() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-scope-fence") else {
            return;
        };
        let (studio, _) = routers(&dir, &roots);
        let (host, inner, shared) = relay_host(
            roots,
            vec![(
                crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                Arc::new(studio) as Arc<dyn ServicePlugin>,
            )],
        );
        shared
            .answer_roster(true, &now, &set_enabled("cadre.asset-studio", true, "w-1"))
            .expect("enabled");

        // Machine level: the studio is `project..session`, so this names too little.
        let ClientCommand::PluginCall(mut call) = studio_call("listProjects") else {
            panic!()
        };
        call.context.session_id = None;
        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::PluginCall(call.clone()),
            &wire.caller("mate"),
        )
        .await;
        let events = wire.events();
        let [refused] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(
            message_of(refused),
            "2D Asset Studio needs a project directory or a chat for this call."
        );
        assert!(inner.seen.lock().unwrap().is_empty());

        // Project level: past this fence; the router's own gate answers (no fs role yet).
        call.context.workspace_path = Some(dir.to_string_lossy().into_owned());
        let wire = Arc::new(RelayWire::default());
        host.handle(ClientCommand::PluginCall(call), &wire.caller("mate"))
            .await;
        let answered = wire.settled().await;
        let [event] = answered.as_slice() else {
            panic!("{answered:?}")
        };
        let DaemonEvent::PluginResult(result) = event else {
            panic!("{event:?}")
        };
        let error = result
            .result
            .as_ref()
            .and_then(|r| r.get("error"))
            .cloned()
            .unwrap_or_default();
        assert_eq!(error["denial"], "no-role", "{error}");
    }

    /// **The machine fence.** Every command here names the machine it is about, and this daemon
    /// answers only for its own: a mislabelled one would have this box's state read or written and
    /// then broadcast under a name that belongs to another machine, which every client would file
    /// as that machine's.
    ///
    /// Covers all three legs -- a `machine.*` command, a call for a plugin this daemon runs, and a
    /// call for one it does not (held by the roster or not) -- because they refuse in different
    /// places, and the fence must come before every one of them.
    #[tokio::test]
    async fn over_a_relay_anything_addressed_to_another_machine_is_refused_by_name() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-other-machine") else {
            return;
        };
        let recorder = Arc::new(Recorder::default());
        let (host, inner, _) = relay_host(
            roots,
            vec![(
                crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                Arc::new(Arc::clone(&recorder)) as Arc<dyn ServicePlugin>,
            )],
        );

        // A roster write for another machine, by this machine's owner: refused, and nothing written.
        let ClientCommand::MachinePluginsSetEnabledCmd(mut cmd) =
            set_enabled("cadre.asset-studio", true, "w-1")
        else {
            panic!()
        };
        cmd.machine_id = "m-other".to_string();
        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::MachinePluginsSetEnabledCmd(cmd),
            &wire.caller("owner"),
        )
        .await;
        let events = wire.events();
        let [refused] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert!(
            message_of(refused).contains("addressed to machine m-other"),
            "{}",
            message_of(refused)
        );
        assert!(
            !is_enabled(&dir, "cadre.asset-studio"),
            "this daemon's roster did not move under another machine's name"
        );

        // A Node read for another machine: the same refusal, from the same fence.
        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::MachineNodeReadCmd(cadre_protocol::generated::MachineNodeReadCmd {
                r#type: "machine.node.read".to_string(),
                machine_id: "m-other".to_string(),
                request_id: Some("n-1".to_string()),
            }),
            &wire.caller("owner"),
        )
        .await;
        let events = wire.events();
        let [refused] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert!(
            message_of(refused).contains("addressed to machine m-other"),
            "{}",
            message_of(refused)
        );

        // An install and an uninstall for another machine, by this machine's owner: the same refusal
        // from the same fence, and neither reaches the installer. A misaddressed install is the worst
        // of the three to answer: it would put a stranger's package on *this* disk and then broadcast
        // the new roster under a name that belongs to somebody else's box.
        for (command, request) in [
            (
                from_path(Path::new("/tmp/whatever.tgz"), "i-other"),
                "install",
            ),
            (
                uninstall_cmd(Some("cadre.asset-studio"), None, "u-other"),
                "uninstall",
            ),
        ] {
            let elsewhere = match command {
                ClientCommand::MachinePluginsInstallCmd(mut cmd) => {
                    cmd.machine_id = "m-other".to_string();
                    ClientCommand::MachinePluginsInstallCmd(cmd)
                }
                ClientCommand::MachinePluginsUninstallCmd(mut cmd) => {
                    cmd.machine_id = "m-other".to_string();
                    ClientCommand::MachinePluginsUninstallCmd(cmd)
                }
                other => panic!("{other:?}"),
            };
            let wire = Arc::new(RelayWire::default());
            host.handle(elsewhere, &wire.caller("owner")).await;
            let events = wire.settled().await;
            let [refused] = events.as_slice() else {
                panic!("{request}: {events:?}")
            };
            assert!(
                message_of(refused).contains("addressed to machine m-other"),
                "{request}: {}",
                message_of(refused)
            );
        }
        assert!(
            !crate::paths::installed_plugins_index_path(&dir).exists(),
            "and this machine's plugin index was never written under another machine's name"
        );

        // A call for a plugin this daemon *does* run, naming another machine: refused, not routed.
        let ClientCommand::PluginCall(mut call) = studio_call("listProjects") else {
            panic!()
        };
        call.context.machine_id = "m-other".to_string();
        host.handle(ClientCommand::PluginCall(call), &wire.caller("mate"))
            .await;
        assert!(
            recorder.routed_settled().await.is_empty(),
            "a call for another machine never reaches a router"
        );
        assert!(
            recorder.refused().is_empty(),
            "and the fence answers before the router is consulted, so its own refusal is not used",
        );

        // And one for a bundled plugin this daemon runs *no* router for, and one for a plugin the
        // roster does not hold at all: both refused by the same fence rather than by the unrouted
        // arm, whose either sentence would have this box speaking about m-other.
        for (plugin_id, contribution_id) in [
            ("cadre.ui-studio", "cadre.ui-studio.editor"),
            ("no-such-plugin", "no-such-plugin.editor"),
        ] {
            let ClientCommand::PluginCall(mut call) =
                plugin_call(plugin_id, contribution_id, "status")
            else {
                panic!()
            };
            call.context.machine_id = "m-other".to_string();
            let wire = Arc::new(RelayWire::default());
            host.handle(ClientCommand::PluginCall(call), &wire.caller("mate"))
                .await;
            let events = wire.events();
            let [refused] = events.as_slice() else {
                panic!("{plugin_id}: {events:?}")
            };
            assert!(
                message_of(refused).contains("for machine m-other"),
                "{plugin_id}: {}",
                message_of(refused)
            );
        }
        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "none of the five reached the inner host"
        );
    }

    /// What the enable bit and the generation actually do to a routed call.
    ///
    /// Against a real router this cannot be seen: `Router::resolve` denies at the authorizer before
    /// `Supervisor::admits` reads either, so a test that asserts "the router answered" proves the
    /// call arrived and nothing more. The recorder is where the routing decision itself is visible.
    #[tokio::test]
    async fn over_a_relay_a_disabled_plugin_is_not_routed_and_an_enabled_one_carries_its_generation(
    ) {
        use cadre_forwarder::ForwarderHost as _;
        let Some((_, roots)) = fixture("relay-routing-gate") else {
            return;
        };
        let recorder = Arc::new(Recorder::default());
        let (host, _inner, shared) = relay_host(
            roots,
            vec![(
                crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                Arc::new(Arc::clone(&recorder)) as Arc<dyn ServicePlugin>,
            )],
        );

        // Off: refused with the local socket's sentence, and the router never sees the call.
        let wire = Arc::new(RelayWire::default());
        host.handle(studio_call("listProjects"), &wire.caller("mate"))
            .await;
        assert_eq!(
            recorder.refused(),
            ["2D Asset Studio is turned off on this machine."]
        );
        assert!(recorder.routed().is_empty());

        // On: routed, carrying the generation read in the same stretch as the enabled check -- which
        // is what lets a `disable` landing behind this call be caught rather than borrowed from.
        recorder
            .generation
            .store(7, std::sync::atomic::Ordering::SeqCst);
        shared
            .answer_roster(true, &now, &set_enabled("cadre.asset-studio", true, "w-1"))
            .expect("enabled");
        host.handle(studio_call("listProjects"), &wire.caller("mate"))
            .await;
        assert_eq!(
            recorder.routed_settled().await,
            [("listProjects".to_string(), 7)]
        );
        assert_eq!(
            recorder.refused().len(),
            1,
            "the enabled call was routed rather than refused"
        );
    }

    /// Attach a generic router for each bundled Node service. A second call keeps each existing
    /// router under `set_service`'s first-wins rule.
    #[test]
    fn attach_node_services_attaches_a_router_for_each_node_service_in_the_roster_and_nothing_else()
    {
        let Some((dir, roots)) = fixture("attach-node-services") else {
            return;
        };
        let (_, _, shared) = relay_host(roots, Vec::new());
        let node = Arc::new(crate::node_runtime::NodeRuntimeStore::with_parts(
            &dir,
            Arc::new(NoNode),
            Arc::new(NoNode),
            None,
            Arc::new(Vec::new),
        ));
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let built = std::sync::atomic::AtomicUsize::new(0);
        let authorizer = || {
            built.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let fs = Arc::new(cadre_fs::FsAuthorizer::new(
                cadre_fs::FsRootSources::new().build(),
                Arc::new(|_: &cadre_fs::FsRequester| None),
            ));
            crate::asset_studio::StudioAuthorizer::new(
                Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
                fs,
            )
        };
        shared.attach_node_services(authorizer, Arc::clone(&node));
        // The bundled packages whose service is `node`: each gets the generic router, and nothing
        // else in the roster does.
        const NODE_SERVICES: [&str; 13] = [
            "cadre.ui-studio",
            "cadre.game-design",
            "cadre.perforce",
            // Its file-status service for `cadre.vcsStatusProvider@1` (owner, 2026-10-21).
            "cadre.git-panel",
            "cadre.unreal-project",
            "cadre.unreal-build",
            "cadre.unreal-test",
            "cadre.unreal-crash-triage",
            "cadre.unreal-content-audit",
            "cadre.unreal-datatable",
            "cadre.unreal-insights",
            "cadre.unreal-assets",
            "cadre.unreal-live",
        ];
        for node_service in NODE_SERVICES {
            assert!(
                shared.service(node_service).is_some(),
                "{node_service} is a bundled node service and gets a generic router"
            );
        }
        for daemon_or_none in [
            "cadre.asset-studio",
            "cadre.godot-play",
            "cadre.3d-previewer",
            "cadre.gear-zero-sync",
            "cadre.desktop-pet",
            "cadre.zero-theme",
            // A `daemon` service with its own router (`crate::unreal_farm`), not a node one.
            "cadre.unreal-farm",
        ] {
            assert!(
                shared.service(daemon_or_none).is_none(),
                "{daemon_or_none} gets no generic router"
            );
        }
        assert_eq!(
            built.load(std::sync::atomic::Ordering::SeqCst),
            NODE_SERVICES.len(),
            "one authorizer per attached router"
        );
        let first = shared.service("cadre.ui-studio").unwrap();
        shared.attach_node_services(authorizer, node);
        assert!(
            Arc::ptr_eq(&first, &shared.service("cadre.ui-studio").unwrap()),
            "a second pass keeps the first router"
        );
        assert_eq!(
            built.load(std::sync::atomic::Ordering::SeqCst),
            NODE_SERVICES.len(),
            "and builds nothing for a plugin already attached"
        );
    }

    /// An upgrade swaps a router; an uninstall removes one. Both **settle the router they displace**,
    /// which is the one thing `set_service`'s first-wins rule cannot do.
    ///
    /// `set_enabled(false)` is the same call a disable makes through `settle_services`, and it is what
    /// stops the service's child and revokes its live capabilities. A swap that skipped it would leave
    /// the *old* package's `node` child running against a directory the install has already replaced,
    /// answering calls out of a version nothing on disk has any more -- and nothing else would ever
    /// stop it, because the registry no longer holds that router to settle.
    #[test]
    fn replace_service_settles_the_router_it_displaces_and_detach_service_removes_it() {
        let Some((state, roots)) = fixture("swap-services") else {
            return;
        };
        let shared = shared_for(roots);
        let first = Arc::new(Recorder::default());
        let second = Arc::new(Recorder::default());
        let first_router: Arc<dyn ServicePlugin> = Arc::new(Arc::clone(&first));
        let second_router: Arc<dyn ServicePlugin> = Arc::new(Arc::clone(&second));
        shared.set_service("cadre.ui-studio", Arc::clone(&first_router));
        assert_eq!(
            first.enabled(),
            [false],
            "attaching settles the new router from the roster on disk"
        );

        // The plugin is *on*, which is the case that matters: the router being replaced must be
        // stopped whether or not its plugin stays enabled, because nothing will settle it again.
        crate::paths::set_plugin_enabled(&state, "cadre.ui-studio", true).unwrap();
        shared.replace_service("cadre.ui-studio", Arc::clone(&second_router));
        assert_eq!(
            first.enabled(),
            [false, false],
            "the displaced router was settled off"
        );
        assert_eq!(
            second.enabled(),
            [true],
            "and the new one against the roster, which says on"
        );
        assert!(
            Arc::ptr_eq(&shared.service("cadre.ui-studio").unwrap(), &second_router),
            "the registry holds the new router, not the one it displaced"
        );

        // A later roster write reaches the new router and never the old one.
        shared.settle_services();
        assert_eq!(first.enabled(), [false, false]);
        assert_eq!(second.enabled(), [true, true]);

        shared.detach_service("cadre.ui-studio");
        assert!(
            shared.service("cadre.ui-studio").is_none(),
            "detach leaves the id unrouted"
        );
        assert_eq!(
            second.enabled(),
            [true, true, false],
            "and settles what it removed"
        );
        shared.settle_services();
        assert_eq!(
            second.enabled(),
            [true, true, false],
            "a removed router hears nothing more"
        );
        // Detaching an id nothing routed is not an error: an uninstall of a package with no service.
        shared.detach_service("no-such-plugin");
    }

    /// A roster write settles **every** attached service, on whichever surface answered it.
    ///
    /// This is the reason `PluginsShared` exists: a disable that did not reach a router would leave
    /// its child running and its capabilities live for a plugin the roster says is off. Nothing else
    /// in the suite reads `set_enabled`, so without this the whole settlement could be deleted.
    #[tokio::test]
    async fn a_roster_write_settles_every_attached_service_whichever_surface_answered_it() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((_, roots)) = fixture("relay-settle") else {
            return;
        };
        let studio = Arc::new(Recorder::default());
        let ui_studio = Arc::new(Recorder::default());
        let (host, _inner, shared) = relay_host(
            roots,
            vec![
                (
                    crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                    Arc::new(Arc::clone(&studio)) as Arc<dyn ServicePlugin>,
                ),
                (
                    "cadre.ui-studio",
                    Arc::new(Arc::clone(&ui_studio)) as Arc<dyn ServicePlugin>,
                ),
            ],
        );
        // Attaching settles the whole registry from the roster on disk, so the first router is
        // settled again when the second arrives: both off, neither ever left unsettled.
        assert_eq!(
            (studio.enabled(), ui_studio.enabled()),
            (vec![false, false], vec![false])
        );

        // A write over the relay settles both -- the one that changed and the one that did not, so a
        // plugin disabled by somebody else's window is stopped by this answer too.
        let wire = Arc::new(RelayWire::default());
        host.handle(
            set_enabled("cadre.asset-studio", true, "w-1"),
            &wire.caller("owner"),
        )
        .await;
        assert_eq!(studio.enabled(), [false, false, true]);
        assert_eq!(ui_studio.enabled(), [false, false]);

        // And a write over the local socket, through the same shared half, settles them again.
        shared
            .answer_roster(true, &now, &set_enabled("cadre.asset-studio", false, "w-2"))
            .expect("answered");
        assert_eq!(studio.enabled(), [false, false, true, false]);
        assert_eq!(ui_studio.enabled(), [false, false, false]);
    }

    /// The Node runtime's role rule over a relay: **any role reads, `Owner` writes and installs.**
    ///
    /// The gate is one `may_write` argument threaded into `node_runtime::answer`; passing `true`
    /// there -- which is what the local socket does one file over -- would let a read-only
    /// collaborator point the owner's machine at any executable, which is what every plugin service
    /// is then launched with.
    #[tokio::test]
    async fn over_a_relay_a_collaborator_reads_the_node_runtime_but_may_not_change_or_install_it() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((dir, roots)) = fixture("relay-node-role") else {
            return;
        };
        let (host, _inner, shared) = relay_host(roots, Vec::new());
        // A store that finds no Node and can download none: this case is about *who may ask*, and a
        // real prober would make the answer depend on the machine the suite runs on.
        shared.set_node_runtime(Arc::new(crate::node_runtime::NodeRuntimeStore::with_parts(
            &dir,
            Arc::new(NoNode),
            Arc::new(NoNode),
            None,
            Arc::new(Vec::new),
        )));

        let read =
            ClientCommand::MachineNodeReadCmd(cadre_protocol::generated::MachineNodeReadCmd {
                r#type: "machine.node.read".to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("n-read".to_string()),
            });
        let write = |request_id: &str| {
            ClientCommand::MachineNodeWriteCmd(cadre_protocol::generated::MachineNodeWriteCmd {
                r#type: "machine.node.write".to_string(),
                machine_id: "m-1".to_string(),
                path: Some("/tmp/not-node".to_string()),
                expected_version: None,
                request_id: Some(request_id.to_string()),
            })
        };
        let install = ClientCommand::MachineNodeInstallCmd(
            cadre_protocol::generated::MachineNodeInstallCmd {
                r#type: "machine.node.install".to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("n-install".to_string()),
            },
        );

        // A collaborator reads.
        let wire = Arc::new(RelayWire::default());
        host.handle(read, &wire.caller("mate")).await;
        let answered = wire.settled().await;
        assert!(
            matches!(answered.as_slice(), [DaemonEvent::MachineNodeResult(_)]),
            "{answered:?}"
        );

        // ...and is refused a write, and an install, with nothing stored either time.
        for (command, request) in [(write("n-write"), "write"), (install, "install")] {
            let wire = Arc::new(RelayWire::default());
            host.handle(command, &wire.caller("mate")).await;
            let answered = wire.settled().await;
            let [refused] = answered.as_slice() else {
                panic!("{request}: {answered:?}")
            };
            assert!(
                message_of(refused).contains("owner"),
                "{request}: {}",
                message_of(refused)
            );
            assert_eq!(
                crate::paths::read_node_path(&dir),
                None,
                "{request} stored nothing"
            );
        }

        // The owner's write is taken.
        let wire = Arc::new(RelayWire::default());
        host.handle(write("n-owner"), &wire.caller("owner")).await;
        let answered = wire.settled().await;
        assert!(
            matches!(answered.as_slice(), [DaemonEvent::MachineNodeResult(_)]),
            "{answered:?}"
        );
        assert_eq!(
            crate::paths::read_node_path(&dir).as_deref(),
            Some("/tmp/not-node")
        );
    }

    // ------------------------------------------------------------------------------------------
    // `machine.plugins.asset.read`: a package file, streamed as `plugin.asset.chunk` frames.
    // ------------------------------------------------------------------------------------------

    /// A reply context with a bulk channel, recording what it was sent on each.
    #[derive(Default)]
    struct BinaryWire {
        events: std::sync::Mutex<Vec<DaemonEvent>>,
        frames: std::sync::Mutex<Vec<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)>>,
    }

    impl cadre_fs::ReplyContext for BinaryWire {
        fn connection_id(&self) -> &str {
            "c1"
        }

        fn reply(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
        }

        fn supports_binary(&self) -> bool {
            true
        }

        fn reply_binary(
            &self,
            header: cadre_protocol::generated::BinaryFrameHeader,
            payload: &[u8],
        ) {
            self.frames.lock().unwrap().push((header, payload.to_vec()));
        }
    }

    /// A reply context with **no** bulk channel: the trait's defaults, which is what a text-only
    /// transport presents.
    #[derive(Default)]
    struct TextWire {
        events: std::sync::Mutex<Vec<DaemonEvent>>,
    }

    impl cadre_fs::ReplyContext for TextWire {
        fn connection_id(&self) -> &str {
            "c-text"
        }

        fn reply(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    fn asset_read(
        plugin_id: &str,
        path: &str,
    ) -> cadre_protocol::generated::MachinePluginsAssetReadCmd {
        cadre_protocol::generated::MachinePluginsAssetReadCmd {
            r#type: cadre_protocol::generated::MachinePluginsAssetReadCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            plugin_id: plugin_id.to_string(),
            path: path.to_string(),
            request_id: "a-1".to_string(),
        }
    }

    fn shared_for(roots: packages::PackageRoots) -> Arc<PluginsShared> {
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        Arc::new(PluginsShared::with_roots(
            roots,
            cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry)),
        ))
    }

    /// A frame document comes back in 256 KiB `seq`-numbered frames, the last marked `final`, typed
    /// by extension; a file the manifest does not name, or a plugin the roster does not hold, is one
    /// refusal and **no bytes** -- a package directory is not a file server. The enable bit is not
    /// consulted: the Store shows a disabled plugin's icon.
    #[tokio::test]
    async fn an_asset_read_streams_a_named_file_in_chunks_and_refuses_an_unnamed_path() {
        let Some((_, roots)) = fixture("asset-read") else {
            return;
        };
        let frame = roots
            .bundled
            .clone()
            .unwrap()
            .join("cadre.desktop-pet")
            .join("frame")
            .join("desktop-pet.widget.html");
        // A pattern, not a constant: the reassembled bytes are compared, so a chunker that got the
        // lengths right and the offsets wrong would be caught.
        let content: Vec<u8> = (0..300 * 1024u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&frame, &content).unwrap();
        let shared = shared_for(roots);
        assert!(
            !shared.plugin_enabled("cadre.desktop-pet"),
            "the fixture starts with every plugin off"
        );
        let wire = Arc::new(BinaryWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "frame/desktop-pet.widget.html"),
                wire.clone(),
                &now,
            )
            .await;
        let frames = wire.frames.lock().unwrap().clone();
        assert_eq!(frames.len(), 2);
        for (header, _) in &frames {
            assert_eq!(header.r#type, PLUGIN_ASSET_CHUNK);
            assert_eq!(header.request_id, "a-1");
            assert_eq!(header.machine_id.as_deref(), Some("m-1"));
            assert_eq!(header.content_type.as_deref(), Some("text/html"));
        }
        assert_eq!(
            (frames[0].0.seq, frames[0].0.r#final),
            (Some(0), Some(false))
        );
        assert_eq!(
            (frames[1].0.seq, frames[1].0.r#final),
            (Some(1), Some(true))
        );
        assert_eq!(frames[0].1.len(), 256 * 1024);
        let reassembled: Vec<u8> = frames
            .iter()
            .flat_map(|(_, body)| body.iter().copied())
            .collect();
        assert_eq!(reassembled, content);
        assert!(wire.events.lock().unwrap().is_empty());

        for (plugin, path) in [
            ("cadre.desktop-pet", "frame/other.html"),
            ("cadre.desktop-pet", "icon.png"),
            ("no-such", "icon.svg"),
        ] {
            let wire = Arc::new(BinaryWire::default());
            shared
                .answer_asset_read(&asset_read(plugin, path), wire.clone(), &now)
                .await;
            assert!(wire.frames.lock().unwrap().is_empty(), "{plugin}/{path}");
            let events = wire.events.lock().unwrap().clone();
            assert_eq!(events.len(), 1, "{plugin}/{path}: one refusal");
            let DaemonEvent::SessionEvent(refusal) = &events[0] else {
                panic!("{plugin}/{path}: {:?}", events[0])
            };
            assert_eq!(
                (refusal.event.kind, refusal.request_id.as_deref()),
                (EventKind::Error, Some("a-1")),
                "{plugin}/{path}: an error, correlated"
            );
            assert!(
                message_of(&events[0]).contains(path) || message_of(&events[0]).contains(plugin),
                "{}",
                message_of(&events[0])
            );
        }

        // A disabled plugin's icon still reads: the Store shows it.
        let disabled = Arc::new(BinaryWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "icon.svg"),
                disabled.clone(),
                &now,
            )
            .await;
        let frames = disabled.frames.lock().unwrap().clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(
            (frames[0].0.seq, frames[0].0.r#final),
            (Some(0), Some(true))
        );
        assert_eq!(frames[0].0.content_type.as_deref(), Some("image/svg+xml"));
        assert_eq!(frames[0].1, b"<svg/>");
    }

    /// An empty file is one `seq 0 / final true` frame with no payload -- a reassembler waiting for
    /// `final` must hear it, and zero frames would be indistinguishable from a dropped read.
    #[tokio::test]
    async fn an_empty_asset_is_one_final_frame_with_no_payload() {
        let Some((_, roots)) = fixture("asset-read-empty") else {
            return;
        };
        // The fixture writes every entry file empty; the pet's frame is one of them.
        let shared = shared_for(roots);
        let wire = Arc::new(BinaryWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "frame/desktop-pet.widget.html"),
                wire.clone(),
                &now,
            )
            .await;
        let frames = wire.frames.lock().unwrap().clone();
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(
            (frames[0].0.seq, frames[0].0.r#final),
            (Some(0), Some(true))
        );
        assert!(frames[0].1.is_empty());
        assert!(wire.events.lock().unwrap().is_empty());
    }

    /// A transport with no bulk channel is told so, not left waiting: `fs.readFile`'s
    /// `no-binary-channel` rule, for the same reason.
    #[tokio::test]
    async fn an_asset_read_on_a_text_only_connection_is_refused_not_dropped() {
        let Some((_, roots)) = fixture("asset-read-text") else {
            return;
        };
        let shared = shared_for(roots);
        let wire = Arc::new(TextWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "icon.svg"),
                wire.clone(),
                &now,
            )
            .await;
        let events = wire.events.lock().unwrap().clone();
        let [DaemonEvent::SessionEvent(refusal)] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("a-1"))
        );
        assert!(
            message_of(&events[0]).contains("cannot carry"),
            "{}",
            message_of(&events[0])
        );
    }

    // ------------------------------------------------------------------------------------------
    // `machine.plugins.install` / `machine.plugins.uninstall`: the two commands, on both surfaces.
    //
    // The archives, the fake downloader and the `InstallDeps` factory come from `install`'s own
    // tests: what an install *does* is proved there, and what is proved here is the plumbing --
    // who may ask, what the asker is told, and what every other window hears.
    // ------------------------------------------------------------------------------------------

    use super::install::tests::{
        hello_frame_tgz, hello_frame_version_tgz, hello_frame_with_node_service_tgz, install_deps,
        scratch, FakeDownloader,
    };
    use crate::node_runtime::Downloader;

    fn install_cmd(
        source: cadre_protocol::generated::PluginInstallRequest,
        request_id: &str,
    ) -> ClientCommand {
        ClientCommand::MachinePluginsInstallCmd(
            cadre_protocol::generated::MachinePluginsInstallCmd {
                r#type: cadre_protocol::generated::MachinePluginsInstallCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: request_id.to_string(),
                source,
            },
        )
    }

    fn from_path(archive: &Path, request_id: &str) -> ClientCommand {
        install_cmd(
            cadre_protocol::generated::PluginInstallRequest::PluginInstallSourcePath(
                cadre_protocol::generated::PluginInstallSourcePath {
                    kind: cadre_protocol::generated::PluginInstallSourcePath::KIND.to_string(),
                    path: archive.to_string_lossy().into_owned(),
                },
            ),
            request_id,
        )
    }

    fn from_url(url: &str, request_id: &str) -> ClientCommand {
        install_cmd(
            cadre_protocol::generated::PluginInstallRequest::PluginInstallSourceUrl(
                cadre_protocol::generated::PluginInstallSourceUrl {
                    kind: cadre_protocol::generated::PluginInstallSourceUrl::KIND.to_string(),
                    url: url.to_string(),
                },
            ),
            request_id,
        )
    }

    fn uninstall_cmd(
        plugin_id: Option<&str>,
        directory: Option<&str>,
        request_id: &str,
    ) -> ClientCommand {
        ClientCommand::MachinePluginsUninstallCmd(
            cadre_protocol::generated::MachinePluginsUninstallCmd {
                r#type: cadre_protocol::generated::MachinePluginsUninstallCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: plugin_id.map(str::to_string),
                directory: directory.map(str::to_string),
                request_id: request_id.to_string(),
            },
        )
    }

    fn roster_of(event: DaemonEvent) -> MachinePluginsResult {
        match event {
            DaemonEvent::MachinePluginsResult(result) => result,
            other => panic!("expected a roster result, got {other:?}"),
        }
    }

    /// One archive on disk, in a scratch directory of this case's own.
    fn archive_for(case: &str, bytes: Vec<u8>) -> PathBuf {
        let path = scratch(case).join("hello-frame-1.0.0.tgz");
        std::fs::write(&path, bytes).expect("write the archive");
        path
    }

    /// Deps that can install from a `path` and download nothing: the cases below hand over an
    /// archive already on disk, which is the source the local socket's file picker produces.
    fn deps_for(state: &Path) -> Arc<install::InstallDeps> {
        Arc::new(install_deps(
            FakeDownloader::new(Vec::new()) as Arc<dyn Downloader>,
            state,
            install::MAX_ARCHIVE_BYTES,
        ))
    }

    /// A state dir, the shared plugin state over it, and every event the daemon broadcast.
    type SharedAndBroadcasts = (
        PathBuf,
        Arc<PluginsShared>,
        Arc<std::sync::Mutex<Vec<DaemonEvent>>>,
    );

    /// A shared half whose broadcasts are recorded -- `manager.broadcast` is where the uncorrelated
    /// copy of a roster write goes, so this is how the local socket's second copy is observed.
    fn shared_and_broadcasts(name: &str) -> Option<SharedAndBroadcasts> {
        let (state, roots) = fixture(name)?;
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let broadcasts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&broadcasts);
        // The returned unsubscribe is a closure that has to be *called*; dropping it keeps the
        // handler, which is what this wants for the length of a test.
        let _unsubscribe = manager.on_event(move |event| seen.lock().unwrap().push(event));
        let shared = Arc::new(PluginsShared::with_roots(roots, manager));
        shared.set_install_deps(deps_for(&state));
        Some((state, shared, broadcasts))
    }

    /// The local socket's install: the caller gets the roster the install produced, **and** every
    /// other window gets an uncorrelated copy of the same snapshot.
    ///
    /// Only the reply carries the `requestId`. A broadcast that carried one would be filed by every
    /// other window as the answer to a request it never made -- and by the correlator in the client
    /// as a reply it can resolve, which is how one window's install would settle another's pending
    /// promise.
    #[tokio::test]
    async fn a_local_install_replies_with_the_new_roster_and_broadcasts_an_uncorrelated_copy() {
        let Some((state, shared, broadcasts)) = shared_and_broadcasts("packages-local-install")
        else {
            return;
        };
        let archive = archive_for("answer-install", hello_frame_tgz());

        let answered = shared
            .answer_packages(true, &now, &from_path(&archive, "i-1"))
            .await
            .expect("answered");

        assert!(answered.changed, "an install is a roster write");
        let reply = roster_of(answered.event);
        assert_eq!(
            (reply.request_id.as_deref(), reply.machine_id.as_deref()),
            (Some("i-1"), Some("m-1"))
        );
        assert!(
            reply.plugins.iter().any(|p| p.manifest.id == "hello-frame"),
            "the reply carries the new package"
        );
        assert_eq!(
            reply.installing.as_deref(),
            Some(&[][..]),
            "and nothing is still in flight"
        );
        assert!(
            is_enabled(&state, "hello-frame"),
            "an installed plugin is switched on"
        );
        // The whole roster says *what this machine has*; `installed` says what this command did.
        // Without it both clients had to work the second out of the first by difference.
        assert_eq!(
            reply.installed,
            Some(PluginInstallOutcome {
                plugin_id: "hello-frame".into(),
                version: "1.0.0".into(),
                replaced: None,
                permissions_changed: Some(false),
                added_permissions: None,
                question: None,
            }),
            "the reply names the package it installed"
        );

        let broadcast = broadcasts.lock().unwrap().clone();
        let [copy] = broadcast.as_slice() else {
            panic!("expected one uncorrelated broadcast, got {broadcast:?}")
        };
        let copy = roster_of(copy.clone());
        assert_eq!(copy.request_id, None, "the broadcast is uncorrelated");
        assert_eq!(
            copy.revision, reply.revision,
            "one write, one number -- both copies of one snapshot"
        );
        assert!(copy.plugins.iter().any(|p| p.manifest.id == "hello-frame"));
        assert_eq!(
            copy.installed, None,
            "and it names no installed package: a window that did not ask has no request to attribute one to"
        );
    }

    /// `installed` is on an install's reply and **nowhere else**: an upgrade names the version it
    /// replaced, and a read and an uninstall -- which answer with this same message type -- carry
    /// none. A client that read it off any snapshot would report another window's install, or an
    /// uninstall, as a package it had just added.
    #[tokio::test]
    async fn only_an_installs_reply_names_a_package_and_an_upgrade_names_the_one_it_replaced() {
        let Some((state, shared, _)) = shared_and_broadcasts("packages-installed-field") else {
            return;
        };
        let first = archive_for("installed-field-v1", hello_frame_tgz());
        let newer = archive_for("installed-field-v11", hello_frame_version_tgz("1.1.0"));

        // A read, before anything: the same message type, and no installed package to name.
        let read = roster_of(
            shared
                .answer_roster(false, &now, &read_roster("r-0"))
                .expect("answered")
                .event,
        );
        assert_eq!(read.installed, None, "a read installed nothing");

        shared
            .answer_packages(true, &now, &from_path(&first, "i-1"))
            .await
            .expect("answered");
        let upgraded = shared
            .answer_packages(true, &now, &from_path(&newer, "i-2"))
            .await
            .expect("answered");
        assert_eq!(
            roster_of(upgraded.event).installed,
            Some(PluginInstallOutcome {
                plugin_id: "hello-frame".into(),
                version: "1.1.0".into(),
                replaced: Some("1.0.0".into()),
                permissions_changed: Some(false),
                added_permissions: None,
                question: None,
            }),
            "an upgrade names both versions"
        );

        // A *reinstall* of the version already recorded: the case the client's difference and the
        // CLI's `(version, installedAt, source)` key were both there to paper over. The id and the
        // version are the same in both rosters, so nothing about the roster says what happened --
        // and this field says it exactly.
        let again = shared
            .answer_packages(true, &now, &from_path(&newer, "i-3"))
            .await
            .expect("answered");
        assert_eq!(
            roster_of(again.event).installed,
            Some(PluginInstallOutcome {
                plugin_id: "hello-frame".into(),
                version: "1.1.0".into(),
                replaced: Some("1.1.0".into()),
                permissions_changed: Some(false),
                added_permissions: None,
                question: None,
            })
        );

        let removed = shared
            .answer_packages(true, &now, &uninstall_cmd(Some("hello-frame"), None, "u-1"))
            .await
            .expect("answered");
        assert_eq!(
            roster_of(removed.event).installed,
            None,
            "an uninstall installed nothing"
        );
        assert!(!crate::paths::read_installed_plugins(&state)
            .plugins
            .contains_key("hello-frame"));
    }

    /// **Every refusal is answered**, correlated, with the reason -- the rule [`answer`] states, for
    /// the failure it exists to prevent: a caller with no reply waits out its own deadline instead of
    /// learning why. And nothing is broadcast, because nothing changed.
    #[tokio::test]
    async fn a_local_install_that_cannot_be_done_is_answered_out_of_band_rather_than_dropped() {
        let Some((_, shared, broadcasts)) = shared_and_broadcasts("packages-local-refusal") else {
            return;
        };
        let absent = scratch("answer-install-absent").join("no-such-package.tgz");

        let answered = shared
            .answer_packages(true, &now, &from_path(&absent, "i-2"))
            .await
            .expect("answered");

        assert!(!answered.changed);
        let DaemonEvent::SessionEvent(refusal) = &answered.event else {
            panic!("{:?}", answered.event)
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("i-2"))
        );
        assert!(
            message_of(&answered.event).contains("no-such-package"),
            "{}",
            message_of(&answered.event)
        );

        // An uninstall that names neither a plugin nor a directory is answered the same way: the wire
        // admits the shape, so the daemon is the one that has to say no.
        let neither = shared
            .answer_packages(true, &now, &uninstall_cmd(None, None, "u-1"))
            .await
            .expect("answered");
        let DaemonEvent::SessionEvent(refusal) = &neither.event else {
            panic!("{:?}", neither.event)
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("u-1"))
        );
        // ...and so is one that names both, which is a caller that cannot say what it meant.
        let both = shared
            .answer_packages(
                true,
                &now,
                &uninstall_cmd(Some("hello-frame"), Some("hello-frame/1.0.0"), "u-2"),
            )
            .await
            .expect("answered");
        let DaemonEvent::SessionEvent(refusal) = &both.event else {
            panic!("{:?}", both.event)
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("u-2"))
        );

        assert!(
            broadcasts.lock().unwrap().is_empty(),
            "a refusal changes nothing and broadcasts nothing"
        );
    }

    /// **Who may install.** The machine's owner may; a collaborator with a share may not, and is told
    /// so rather than left waiting; a stranger with no role falls through to the inner host, exactly
    /// as every other role-gated `machine.plugins.*` command does for them.
    ///
    /// An install runs code of the asker's choosing on this machine, with a service that is launched
    /// with the daemon's own access. It is the most consequential write on this surface, so it takes
    /// the strongest role the surface has.
    #[tokio::test]
    async fn over_a_relay_the_owner_installs_a_package_a_mate_is_refused_and_a_stranger_falls_through(
    ) {
        use cadre_forwarder::ForwarderHost as _;
        let Some((state, roots)) = fixture("relay-install") else {
            return;
        };
        let (host, inner, shared) = relay_host(roots, Vec::new());
        shared.set_install_deps(deps_for(&state));
        let archive = archive_for("relay-install", hello_frame_tgz());

        let wire = Arc::new(RelayWire::default());
        host.handle(from_path(&archive, "i-mate"), &wire.caller("mate"))
            .await;
        let answered = wire.settled().await;
        let [refused] = answered.as_slice() else {
            panic!("{answered:?}")
        };
        assert!(
            message_of(refused).contains("owner"),
            "{}",
            message_of(refused)
        );
        assert!(
            !shared.roster().packages.contains_key("hello-frame"),
            "nothing was installed"
        );
        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "a refusal is answered here, never passed through"
        );

        let wire = Arc::new(RelayWire::default());
        host.handle(from_path(&archive, "i-nobody"), &wire.caller("nobody"))
            .await;
        assert!(wire.events().is_empty(), "a stranger is not answered here");
        assert_eq!(
            inner.seen.lock().unwrap().as_slice(),
            ["machine.plugins.install"]
        );

        let wire = Arc::new(RelayWire::default());
        host.handle(from_path(&archive, "i-owner"), &wire.caller("owner"))
            .await;
        let answered = wire.settled().await;
        let [event] = answered.as_slice() else {
            panic!("{answered:?}")
        };
        let reply = roster_of(event.clone());
        assert_eq!(reply.request_id.as_deref(), Some("i-owner"));
        assert!(reply.plugins.iter().any(|p| p.manifest.id == "hello-frame"));
        assert!(is_enabled(&state, "hello-frame"));
        assert_eq!(
            inner.seen.lock().unwrap().len(),
            1,
            "only the stranger's command reached the inner host"
        );
    }

    /// Uninstall over a relay, by the owner, **both ways the wire spells a target**: by id (the
    /// installed package, record and files) and by directory (a version directory the index does not
    /// account for, which is what the roster reports as broken). A collaborator may do neither.
    #[tokio::test]
    async fn over_a_relay_the_owner_uninstalls_by_id_and_by_directory_and_a_mate_may_not() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((state, roots)) = fixture("relay-uninstall") else {
            return;
        };
        let (host, inner, shared) = relay_host(roots, Vec::new());
        shared.set_install_deps(deps_for(&state));
        let archive = archive_for("relay-uninstall", hello_frame_tgz());
        let install = |request_id: &'static str| {
            let (host, archive) = (&host, archive.clone());
            async move {
                let wire = Arc::new(RelayWire::default());
                host.handle(from_path(&archive, request_id), &wire.caller("owner"))
                    .await;
                roster_of(
                    wire.settled()
                        .await
                        .into_iter()
                        .next()
                        .expect("an install answer"),
                );
            }
        };
        install("i-1").await;

        // A collaborator may not remove it.
        let wire = Arc::new(RelayWire::default());
        host.handle(
            uninstall_cmd(Some("hello-frame"), None, "u-mate"),
            &wire.caller("mate"),
        )
        .await;
        let answered = wire.settled().await;
        let [refused] = answered.as_slice() else {
            panic!("{answered:?}")
        };
        assert!(
            message_of(refused).contains("owner"),
            "{}",
            message_of(refused)
        );
        assert!(
            shared.roster().packages.contains_key("hello-frame"),
            "and it is still installed"
        );

        // By id: the record, the files and the roster entry go.
        let wire = Arc::new(RelayWire::default());
        host.handle(
            uninstall_cmd(Some("hello-frame"), None, "u-id"),
            &wire.caller("owner"),
        )
        .await;
        let reply = roster_of(
            wire.settled()
                .await
                .into_iter()
                .next()
                .expect("an uninstall answer"),
        );
        assert_eq!(reply.request_id.as_deref(), Some("u-id"));
        assert!(!reply.plugins.iter().any(|p| p.manifest.id == "hello-frame"));
        assert!(!crate::paths::read_installed_plugins(&state)
            .plugins
            .contains_key("hello-frame"));
        assert!(!crate::paths::plugins_dir(&state)
            .join("hello-frame")
            .exists());

        // By directory: install again and drop only the record, which leaves exactly the orphan this
        // target exists for -- a directory on disk that `installed.json` does not name.
        install("i-2").await;
        crate::paths::update_installed_plugins(&state, |index| {
            index.plugins.remove("hello-frame").is_some()
        })
        .expect("drop the record");
        assert_eq!(
            shared
                .roster()
                .broken
                .iter()
                .map(|entry| entry.directory.clone())
                .collect::<Vec<_>>(),
            ["hello-frame/1.0.0"],
            "the roster names it the way this command takes it"
        );
        let wire = Arc::new(RelayWire::default());
        host.handle(
            uninstall_cmd(None, Some("hello-frame/1.0.0"), "u-dir"),
            &wire.caller("owner"),
        )
        .await;
        let reply = roster_of(
            wire.settled()
                .await
                .into_iter()
                .next()
                .expect("an uninstall answer"),
        );
        assert_eq!(reply.request_id.as_deref(), Some("u-dir"));
        assert!(
            reply.broken.as_deref().unwrap_or_default().is_empty(),
            "{:?}",
            reply.broken
        );
        // The version directory named, and only that: `Directory` removes one version, so the empty
        // `<id>/` above it stays. `Id` is the target that takes the whole plugin, as the leg above did.
        assert!(!crate::paths::plugin_package_dir(&state, "hello-frame", "1.0.0").exists());
        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "every one of these was answered here"
        );
    }

    /// **What `installing` can honestly say, at both moments an install has.**
    ///
    /// Parked twice, deterministically, with no sleep: first inside its download (the test holds the
    /// downloader's gate), then inside the router swap that follows its publish (the test's authorizer
    /// factory blocks, and an install only builds a router while it still holds its id-keyed claim).
    ///
    /// While it downloads the list is **present and empty**, and that is not an oversight: a URL names
    /// an archive, and nothing -- not the daemon, not the client -- knows which plugin is inside it
    /// until its manifest has been read. Once the manifest is read the id is claimed, and *then* the
    /// list names it. Asserting the id during the download would only be asserting a race.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_roster_read_during_an_install_names_the_ids_that_are_known_and_no_others() {
        let Some((state, roots)) = fixture("packages-installing") else {
            return;
        };
        let shared = shared_for(roots);
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let downloader = FakeDownloader::gated(
            hello_frame_with_node_service_tgz(),
            Arc::clone(&gate),
            started,
        );
        let mut deps = install_deps(
            downloader as Arc<dyn Downloader>,
            &state,
            install::MAX_ARCHIVE_BYTES,
        );
        // The second park: the router swap's authorizer, which runs after the publish and before the
        // id-keyed claim is released.
        let (arrived, mut arrivals) = tokio::sync::mpsc::unbounded_channel();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let wait = std::sync::Mutex::new(wait);
        let authorizer = Arc::clone(&deps.authorizer);
        deps.authorizer = Arc::new(move || {
            let _ = arrived.send(());
            let _ = wait
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .recv();
            authorizer()
        });
        shared.set_install_deps(Arc::new(deps));

        let held = gate.lock().await;
        let installing = tokio::spawn({
            let shared = Arc::clone(&shared);
            async move {
                shared
                    .answer_packages(true, &now, &from_url("https://h/p.tgz", "i-1"))
                    .await
            }
        });
        starts
            .recv()
            .await
            .expect("the install reached the downloader");
        let mid = roster_of(
            shared
                .answer_roster(false, &now, &read_roster("r-mid"))
                .expect("answered")
                .event,
        );
        assert_eq!(
            mid.installing.as_deref(),
            Some(&[][..]),
            "a URL install has no id to name until its manifest is read"
        );
        assert!(
            !mid.plugins.iter().any(|p| p.manifest.id == "hello-frame"),
            "and nothing is in place yet"
        );
        drop(held);

        arrivals
            .recv()
            .await
            .expect("the install reached its router swap, past its manifest");
        let known = roster_of(
            shared
                .answer_roster(false, &now, &read_roster("r-known"))
                .expect("answered")
                .event,
        );
        assert_eq!(
            known.installing.as_deref(),
            Some(&["hello-frame".to_string()][..]),
            "an install past its manifest is reported by the id it claimed"
        );
        release.send(()).expect("release the install");

        let answered = installing
            .await
            .expect("the install task")
            .expect("answered");
        let after = roster_of(answered.event);
        assert_eq!(
            after.installing.as_deref(),
            Some(&[][..]),
            "and nothing is in flight once it returned"
        );
        assert!(after.plugins.iter().any(|p| p.manifest.id == "hello-frame"));
    }

    // ------------------------------------------------------------------------------------------
    // `machine.plugins.asset.read`, continued: containment, the cap, and the relay's role rule.
    // ------------------------------------------------------------------------------------------

    /// A package entry that is a symlink resolves wherever it points, and `readable_paths` only
    /// vouches for the lexical path. The read is contained after resolution: a frame document that
    /// is really a file outside the package is refused, and nothing of it reaches the wire.
    ///
    /// Unix only because creating a symlink on Windows needs a privilege the CI runners and most
    /// developer accounts do not hold; the containment check itself runs on every platform, and the
    /// happy-path cases above pass through it.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_asset_that_is_a_symlink_out_of_the_package_is_refused() {
        let Some((state, roots)) = fixture("asset-read-symlink") else {
            return;
        };
        let secret = state.join("user.json");
        std::fs::write(&secret, b"{\"signing_key\":\"hunter2\"}").unwrap();
        let frame = roots
            .bundled
            .clone()
            .unwrap()
            .join("cadre.desktop-pet")
            .join("frame")
            .join("desktop-pet.widget.html");
        std::fs::remove_file(&frame).unwrap();
        std::os::unix::fs::symlink(&secret, &frame).unwrap();
        let shared = shared_for(roots);
        let wire = Arc::new(BinaryWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "frame/desktop-pet.widget.html"),
                wire.clone(),
                &now,
            )
            .await;
        assert!(
            wire.frames.lock().unwrap().is_empty(),
            "no byte of the target was served"
        );
        let events = wire.events.lock().unwrap().clone();
        let [DaemonEvent::SessionEvent(refusal)] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("a-1"))
        );
        assert!(
            message_of(&events[0]).contains("outside the package"),
            "{}",
            message_of(&events[0])
        );
    }

    /// Removes a fixture's whole directory when dropped -- on the way out of the test and on the
    /// way out of a panic alike. `fixture()` clears only its *own* previous run (the name carries
    /// the pid), so a test that sizes a file the cap's worth must not leave it for the next run.
    struct RemoveOnDrop(PathBuf);

    impl Drop for RemoveOnDrop {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An oversized package file is one refusal and no frames. (`read_asset` checks the size from
    /// the open handle's metadata before reading, so this costs a `stat` rather than the
    /// allocation the cap exists to prevent -- a property this test cannot observe, only the refusal.)
    #[tokio::test]
    async fn an_asset_over_the_cap_is_refused() {
        let Some((state, roots)) = fixture("asset-read-cap") else {
            return;
        };
        let _fixture = RemoveOnDrop(state.parent().expect("the fixture root").to_path_buf());
        let frame = roots
            .bundled
            .clone()
            .unwrap()
            .join("cadre.desktop-pet")
            .join("frame")
            .join("desktop-pet.widget.html");
        // Sized by `set_len` rather than written, since nothing reads past the `stat`. Not free on
        // every filesystem -- NTFS allocates the length rather than leaving it sparse -- which is
        // why the guard above takes the whole fixture with it. Seven leaked copies were 455 MB.
        let file = std::fs::File::create(&frame).unwrap();
        file.set_len(PLUGIN_ASSET_MAX_BYTES as u64 + 1).unwrap();
        drop(file);
        let shared = shared_for(roots);
        let wire = Arc::new(BinaryWire::default());
        shared
            .answer_asset_read(
                &asset_read("cadre.desktop-pet", "frame/desktop-pet.widget.html"),
                wire.clone(),
                &now,
            )
            .await;
        assert!(wire.frames.lock().unwrap().is_empty());
        let events = wire.events.lock().unwrap().clone();
        let [DaemonEvent::SessionEvent(refusal)] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(
            (refusal.event.kind, refusal.request_id.as_deref()),
            (EventKind::Error, Some("a-1"))
        );
        assert_eq!(
            message_of(&events[0]),
            "Desktop Pet: frame/desktop-pet.widget.html is larger than a plugin asset may be"
        );
    }

    /// Over a relay **any role** reads an asset -- a collaborator's Store shows the same icons and
    /// opens the same panes as the owner's -- and the frames go out on the caller's own bulk channel
    /// (`RelayFsContext`, the `fs.readFile` route). A stranger with no role falls through, as every
    /// other `machine.plugins.*` command does for them.
    #[tokio::test]
    async fn over_a_relay_any_role_reads_an_asset_and_a_stranger_falls_through() {
        use cadre_forwarder::ForwarderHost as _;
        let Some((_, roots)) = fixture("relay-asset") else {
            return;
        };
        let (host, inner, _) = relay_host(roots, Vec::new());
        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::MachinePluginsAssetReadCmd(asset_read("cadre.desktop-pet", "icon.svg")),
            &wire.caller("mate"),
        )
        .await;
        let frames = wire.binary_settled().await;
        assert_eq!(
            frames.len(),
            1,
            "{frames:?}; text events: {:?}",
            wire.events()
        );
        assert_eq!(frames[0].0.r#type, PLUGIN_ASSET_CHUNK);
        assert_eq!(frames[0].1, b"<svg/>");
        assert!(wire.events().is_empty(), "no refusal beside the frames");
        assert!(inner.seen.lock().unwrap().is_empty());

        // A read for another machine is refused by the machine fence, like every command here.
        let mut elsewhere = asset_read("cadre.desktop-pet", "icon.svg");
        elsewhere.machine_id = "m-other".to_string();
        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::MachinePluginsAssetReadCmd(elsewhere),
            &wire.caller("mate"),
        )
        .await;
        let events = wire.events();
        let [refused] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert!(
            message_of(refused).contains("addressed to machine m-other"),
            "{}",
            message_of(refused)
        );
        assert!(wire.frames.lock().unwrap().is_empty());

        let wire = Arc::new(RelayWire::default());
        host.handle(
            ClientCommand::MachinePluginsAssetReadCmd(asset_read("cadre.desktop-pet", "icon.svg")),
            &wire.caller("nobody"),
        )
        .await;
        assert!(wire.events().is_empty());
        assert!(wire.frames.lock().unwrap().is_empty());
        assert_eq!(
            inner.seen.lock().unwrap().as_slice(),
            ["machine.plugins.asset.read"]
        );
    }
}

#[cfg(test)]
mod individual_skill_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_owner_toggle_changes_one_skill_and_never_turns_its_plugin_off() {
        let root = tempfile::tempdir().unwrap();
        let bundled = root.path().join("bundled");
        let package = bundled.join("skills");
        std::fs::create_dir_all(package.join("skills/art")).unwrap();
        std::fs::write(package.join("manifest.json"), json!({
            "id": "acme.skills", "name": "Skills", "version": "1.0.0", "engines": {"cadre": "*"},
            "permissions": [], "contributions": [], "skills": [{"name": "art"}]
        }).to_string()).unwrap();
        std::fs::write(
            package.join("skills/art/SKILL.md"),
            "---\ndescription: Art checks\n---\nInspect art.\n",
        )
        .unwrap();
        let store = PluginsStore::with_roots(PackageRoots {
            builtin: None,
            bundled: Some(bundled),
            state_dir: root.path().join("state"),
        });
        store.set_enabled("acme.skills", true).unwrap();
        let command: ClientCommand = serde_json::from_value(json!({ "type": "machine.plugins.setEnabled", "machineId": "m", "pluginId": "acme.skills", "skill": "art", "enabled": false, "requestId": "r" })).unwrap();
        let now = || "2026-11-06T00:00:00Z".to_owned();
        let refused = answer(&store, false, &now, &command).unwrap();
        assert!(!matches!(refused, DaemonEvent::MachinePluginsResult(_)));
        assert!(crate::paths::read_disabled_skills(store.state_dir())
            .unwrap()
            .is_empty());
        let DaemonEvent::MachinePluginsResult(result) =
            answer(&store, true, &now, &command).unwrap()
        else {
            panic!("owner toggle refused")
        };
        let package = result
            .plugins
            .iter()
            .find(|package| package.manifest.id == "acme.skills")
            .unwrap();
        assert!(package.enabled);
        assert!(!package.agent_skills.as_ref().unwrap()[0].enabled);
        assert!(crate::paths::read_disabled_skills(store.state_dir())
            .unwrap()
            .contains("acme.skills/art"));
        let invalid: ClientCommand = serde_json::from_value(json!({ "type": "machine.plugins.setEnabled", "machineId": "m", "pluginId": "acme.skills", "skill": "unknown", "enabled": false })).unwrap();
        assert!(!matches!(
            answer(&store, true, &now, &invalid).unwrap(),
            DaemonEvent::MachinePluginsResult(_)
        ));
        assert!(
            store
                .list()
                .plugins
                .iter()
                .find(|package| package.manifest.id == "acme.skills")
                .unwrap()
                .enabled
        );
    }
}
