//! Installing one plugin package: fetch, verify, unpack, validate, publish. And removing one again
//! ([`PluginsShared::uninstall`]), which lives here because it undoes exactly what this file does and
//! shares the claim that keeps two commands for one plugin from interleaving.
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
//! # The three sources, and the one extra thing a registry install checks
//!
//! A `path` and a `url` source name the bytes; a `registry` source names a *plugin*, and has to
//! resolve it -- read §4.3's version document, pick the asset for this platform (or `any`), follow
//! the `302` the download route answers, and only then hand the bytes to the same path the other two
//! take. [`fetch_from_registry`] is that, and the step it exists for is the **sha256 the registry
//! published**: the archive comes from an object store, which is a different system with its own
//! credentials, so a daemon that unpacked whatever arrived would run code on the strength of a
//! bucket nobody here controls. Nothing is staged before the digest agrees.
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

/// The most a package **archive** may be, downloaded or read off disk.
///
/// 256 MiB, the number spec §2.2 sets and §4.3 makes the registry's own publish limit. The two have
/// to be the same number, in this direction: a daemon that refused at less than the registry accepts
/// would let a plugin be published and then not installed, and nothing in between would say so.
///
/// This is **not** the unpacked ceiling -- an archive is compressed, and the tree it becomes is
/// capped separately by [`InstallDeps::max_unpacked_bytes`]. One number for both made the unpacked
/// limit the *archive* limit by accident, which is four times tighter than
/// [`super::unpack::MAX_UNPACKED_BYTES`] and left the largest bundled package (37 MiB unpacked) inside a
/// cap it was never measured against.
///
/// Both are parameters on [`InstallDeps`] rather than constants read here, so a test can inject a
/// small cap instead of building a fixture at this size: a suite that writes 256 MiB per case writes
/// 256 MiB per case on every developer's disk, and this repository has already paid that once.
pub const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;

/// Where a package is being installed from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallSource {
    /// Resolve an id and version against a registry: read the version document, pick the asset for
    /// this platform, download it and **verify the digest the registry published** before anything
    /// is unpacked. See [`fetch_from_registry`].
    Registry {
        registry: String,
        plugin_id: String,
        version: String,
    },
    /// Download an archive from a URL a person pasted.
    Url(String),
    /// An archive **or an unpacked package directory** already on this machine's disk. A directory is
    /// copied, never moved: the caller's build tree is not the daemon's to consume.
    Path(PathBuf),
}

/// Which package an uninstall names.
///
/// Two ways, because a package that will not load has no id to be named by. The wire carries exactly
/// this pair (`machine.plugins.uninstall` takes one of `pluginId` / `directory`, `validateUninstall`
/// refuses both and neither).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UninstallTarget {
    /// Whatever provides this plugin id: the installed package, or -- when only the app's own copy
    /// does -- the bundled one, which is switched off rather than deleted.
    Id(String),
    /// One directory **relative to the plugins root**, `/`-joined, as the roster reported it
    /// (`<id>/<version>`): how a caller removes a package too broken to read an id out of, or a
    /// version directory `installed.json` does not account for.
    Directory(String),
}

/// What an install did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallOutcome {
    pub plugin_id: String,
    pub version: String,
    /// The version that was installed before, when this replaced one.
    pub replaced: Option<String>,
    /// The declaration changed, so the install screen has to be raised again before this plugin
    /// runs. See [`permissions_wide_enough_to_raise_the_screen`].
    pub permissions_changed: bool,
    /// What the incoming declaration **added**, for the screen to list.
    ///
    /// Three states, and the screen says something different about each: `Some(nonempty)` names the
    /// additions; `Some(empty)` is a set that changed by **removal**; `None` is "there is no delta to
    /// report against what the person was asked about", which is a reinstall of the version that
    /// raised the question, and a read that could not establish either. The screen cannot tell the
    /// last two apart from the data alone — which is why `None` exists rather than an empty vector.
    pub added_permissions: Option<Vec<String>>,
    /// The id of the question this install raised, present exactly when `permissions_changed` is.
    /// The answer has to echo it; see `paths::AwaitingAnswer` for why an id.
    pub question: Option<String>,
}

/// Whether an install has to re-raise the install screen because the declaration moved.
///
/// # The rule
///
/// Spec 2026-09-30 §5.3: *"the install screen is shown again, as a confirmation and not a prompt,
/// whenever the incoming version's `permissions` set is not a subset of the installed version's —
/// and the plugin is left disabled on the machine until the person answers."*
///
/// # The reading, which the spec leaves ambiguous in one case
///
/// The section states the rule twice and the two sentences part company on exactly one case. The
/// rule proper is `A ⊄ B`, under which a **removal** is a subset and does not re-raise. The
/// section's own paragraph on withdrawal says the opposite in as many words: removing
/// `data:sessions` "changes the declaration and re-raises the install screen", so that what the
/// person agreed to is refreshed rather than left standing.
///
/// **This implements the second reading — the screen re-raises whenever the set changed**
/// (`A ≠ B`), which is `A ⊄ B` plus removal — because it is the only one under which both of the
/// section's sentences are true. The readings agree on everything else: an identical set does not
/// re-raise (this is the "a subset does not re-raise" case that is uncontroversially a subset), a
/// reinstall of the same version does not re-raise, and an **addition** — the case the rule was
/// written for — re-raises under both.
///
/// §5.3's justification is that the declaration *is* the disclosure, so the conservative branch is
/// the right one where the two disagree: re-reading an install screen costs a click, and a
/// declaration that changed under the person is exactly the defect the rule exists to prevent.
///
/// # What it deliberately does not do
///
/// **Nothing here revokes a capability.** §5.3 is explicit that no permission is enforced, so a
/// removal cannot take one away: the plugin is left disabled pending an answer, which is the
/// control a person already has (disabling it on the machine), and answering restores it. A caller
/// must not read `changed` as "the old grant was withdrawn".
///
/// # Comparison
///
/// By the **wire string**, not by a typed set, and case-sensitively. Both sides' permissions are
/// written by [`permission_wire_name`] or decoded from a manifest that the schema has already held
/// to the same closed enum, so a value can only differ from another by being a different value.
/// Comparing by string rather than by the decoded enum is what lets a permission this build does
/// not know — carried through by a newer daemon, or written into the index by one — participate:
/// it is a member of the set on both sides, so it neither becomes an "added" entry nor vanishes
/// into a subset. A typed comparison would have to drop it, which is the one direction that
/// silently weakens the rule.
///
/// # Absence is the caller's question, not this one
///
/// This takes the two sets and nothing else. Whether there *is* a previous declaration — and what to
/// do when there is a package but no record of what it declared — is [`PluginsShared::install`]'s
/// decision, because those are two different facts that a single `None` would merge. See the note
/// there: a first install raises nothing, and a package whose declaration cannot be established
/// raises. Taking the slice keeps this function a pure comparison, which is what makes it testable
/// on its own.
#[must_use]
pub fn permissions_wide_enough_to_raise_the_screen(
    previous: &[String],
    incoming: &[String],
) -> (bool, Vec<String>) {
    // A set changed if either direction moved. `added` is only the additions, because that is what
    // the screen lists; a withdrawal re-raises with an empty list, and the screen says "changed"
    // rather than showing an empty list of additions.
    let added: Vec<String> = incoming
        .iter()
        .filter(|permission| !previous.contains(permission))
        .cloned()
        .collect();
    let withdrawn = previous
        .iter()
        .any(|permission| !incoming.contains(permission));
    (!added.is_empty() || withdrawn, added)
}

/// Records one installed package in `installed.json`, answering with the version it replaced.
///
/// A parameter on [`InstallDeps`] rather than a direct call to [`paths::update_installed_plugins`],
/// for [`InstallDeps::max_archive_bytes`]'s reason: the rollback in [`publish`] is reachable *only*
/// when this write fails -- a full volume, a permission, a file another process holds -- and nothing
/// can produce that on demand without a seam. It is not a hypothetical failure: this machine's disk
/// has hit zero free several times in a week, and the state the old code left behind (a directory the
/// index disagrees with) is one a person cannot get out of from the Store.
///
/// [`record_installed`] is the one in anger.
///
/// # What an implementation must guarantee
///
/// **An `Err` leaves `installed.json` exactly as it was.** [`publish`]'s rollback restores the
/// directory the *old* record names, so a writer that could fail after changing the file would have
/// the index naming the new install and the disk holding the old package -- the very disagreement
/// this is all here to prevent. [`record_installed`] satisfies it because
/// [`paths::update_installed_plugins`] publishes through a scratch file and one `rename`: the rename
/// is the only mutation, it is atomic, and every earlier failure removes the scratch and touches
/// nothing else. A future writer that batches, appends or edits in place does not qualify.
pub type IndexWriter =
    Arc<dyn Fn(&Path, &str, InstalledPluginRecord) -> Result<Option<String>, String> + Send + Sync>;

/// The production [`IndexWriter`]: a read-modify-write under the plugin lock, which is the only
/// correct way to touch `installed.json`.
///
/// Unchanged-on-error, which is [`IndexWriter`]'s standing requirement rather than a happy accident:
/// `update_installed_plugins` writes a scratch file and renames it over the index, so the one
/// mutation is atomic and every failure before it leaves the file alone.
///
/// # Errors
///
/// Whatever the read or the write refused, as a sentence -- it reaches a caller who may be a
/// collaborator over a relay, so [`publish`] wraps it with the plugin's name and no path.
pub fn record_installed(
    state_dir: &Path,
    plugin_id: &str,
    record: InstalledPluginRecord,
) -> Result<Option<String>, String> {
    let mut replaced = None;
    paths::update_installed_plugins(state_dir, |index| {
        replaced = index
            .plugins
            .insert(plugin_id.to_string(), record)
            .map(|previous| previous.version);
        true
    })
    .map_err(|err| err.to_string())?;
    Ok(replaced)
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
    /// The archive cap, [`MAX_ARCHIVE_BYTES`] in anger: how many bytes may be downloaded or read
    /// off disk.
    pub max_archive_bytes: u64,
    /// The unpacked cap, [`super::unpack::MAX_UNPACKED_BYTES`] in anger: how many bytes the archive (or the
    /// copied directory) may become on disk. A separate number because an archive is compressed and
    /// its tree is what fills the volume -- the pair is also what makes a decompression bomb a
    /// refusal at the second cap rather than a pass at the first.
    pub max_unpacked_bytes: u64,
    /// How `installed.json` is written. [`record_installed`] in anger; see [`IndexWriter`] for why
    /// it is a parameter.
    pub write_index: IndexWriter,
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
            let mut installs = self
                .shared
                .installs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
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
        let installs = self
            .installs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut ids: Vec<String> = installs
            .values()
            .filter_map(|entry| {
                entry
                    .plugin_id
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
            })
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
    pub async fn install(
        self: &Arc<Self>,
        source: InstallSource,
        deps: &InstallDeps,
    ) -> Result<InstallOutcome, String> {
        // A registry source is the one shape that names its plugin before anything is fetched, so
        // the claim carries the id and `installing()` can report it -- which is what that method's
        // doc comment already promised. A URL and a path have nothing to report until a manifest
        // has been read.
        let announced = match &source {
            InstallSource::Registry { plugin_id, .. } => Some(plugin_id.clone()),
            _ => None,
        };
        let claim = self
            .claim(format!("source:{}", source_key(&source)), announced)
            .await;

        let cap = deps.max_unpacked_bytes;
        let fetched = self.fetch(&source, deps).await?;
        let plugins_dir = paths::plugins_dir(self.state_dir());
        std::fs::create_dir_all(&plugins_dir).map_err(|err| {
            format!("this machine's plugin directory could not be created: {err}")
        })?;
        let staging = Staging(plugins_dir.join(format!(
            ".staging-{}-{}-{}",
            std::process::id(),
            cadre_daemon_support::timestamps::now_ms(),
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

        // A registry install asked for one plugin at one version, and **the archive's own manifest
        // is what this package is** -- the document [`fetch_from_registry`] read is only the
        // registry's account of it. So the two are compared once more here, against the bytes that
        // were actually unpacked: a registry that answers an honest document and serves a different
        // archive would otherwise land some other plugin under the id the caller asked for, with a
        // `registry` provenance record saying it came from there. Both values are grammar-checked
        // above, so echoing them is safe.
        if let InstallSource::Registry {
            plugin_id: asked,
            version: asked_version,
            ..
        } = &source
        {
            if &plugin_id != asked || &version != asked_version {
                return Err(format!(
                    "this registry served {plugin_id} {version} when {asked} {asked_version} was asked for"
                ));
            }
        }

        // Built-in providers (`cadre.claude`, `cadre.codex`, `cadre.gemini`) can be installed or
        // updated when the incoming package ships the canonical native session driver binary
        // (`bin/...`, verified above by `packages::validate_package`). A manifest-only copy or one
        // with mismatched driver IDs cannot replace a built-in provider.
        if super::builtin_providers::is_builtin_provider_plugin(&plugin_id)
            && !packages::satisfies_builtin_native_provider(&manifest)
        {
            return Err(format!(
                "{plugin_id} requires the canonical native session driver binary under bin/ to install over the built-in provider"
            ));
        }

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
        let by_id = self
            .claim(format!("plugin:{plugin_id}"), Some(plugin_id.clone()))
            .await;

        // **Read the outgoing declaration before `publish` deletes it.** `publish` removes the
        // version directory it replaces, so this is the last moment the previous manifest exists on
        // disk -- but the manifest is not what is read here. The index is: it carries the
        // permissions recorded when that version was installed, which is the only form that
        // survives a manifest that has since been edited by hand or a record from a build that did
        // not write a manifest this one can parse. `None` when nothing is recorded, which is a first
        // install and also an index from before the field existed; the rule treats both as "nothing
        // to compare" and does not raise.
        let incoming_permissions: Vec<String> = manifest
            .permissions
            .iter()
            .map(|permission| {
                cadre_protocol::plugin_roster::permission_wire_name(*permission).to_string()
            })
            .collect();
        /*
          **The decision, in one place.** Four inputs: whether a package is installed under this id
          at all, what it declared (when the index recorded it), whether a question about it is still
          open, and whether that question could be read. Every earlier form of this block that split
          the decision across several matches produced a combination an independent review could
          defeat, so it is one table.

          | installed? | declared on file | open question       | changed | delta                    |
          |------------|------------------|---------------------|---------|--------------------------|
          | no         | -                | (any; stale, retired)| no     | -                        |
          | yes        | unrecorded       | -                   | yes     | `None` (cannot tell)     |
          | yes        | recorded         | none                | A != B  | the additions            |
          | yes        | recorded         | open, about V       | yes     | additions **vs V**, `None` if V's set is this set |
          | yes        | -                | unreadable          | yes     | `None` (cannot tell)     |

          - **A first install raises nothing**, and a question left over from an uninstalled package
            is retired rather than inherited (`retire` below) — the new package was never asked about.
          - **An unrecorded declaration is "cannot tell", never "nothing"**: an index from a build that
            predates the field would otherwise let an upgrade add permissions and run unasked.
          - **An open question is compared against what it was asked about**, not against the
            declaration on file, which the install that raised it overwrote. Only an addition *relative
            to that* is reported; a removal is reported as `Some([])` only when the comparison is real.
          - **Every "cannot tell" is `None`**, which the screen renders neutrally — it never claims a
            removal or an addition it did not establish.
        */
        let previous_package = self.package(&plugin_id);
        let open_question = self.awaiting_permission_answer(&plugin_id);
        let mut retire = false;
        let (permissions_changed, added_permissions) = match &previous_package {
            None => {
                // A first install: no question, and **no delta** — `Some([])` on this wire means a
                // set that changed by removal, which this is not. Found by an independent review.
                retire = matches!(open_question, Some(Some(_)));
                (false, None)
            }
            Some(package) => {
                // What to compare against: **the declaration the open question was asked about**,
                // or — when nothing is open — the one this install is about to replace. The first is
                // what matters, because the install that raised the question overwrote the record,
                // so the record no longer describes what the person was shown.
                let against = open_question
                    .as_ref()
                    .and_then(|question| question.as_ref().map(|asked| asked.permissions.clone()))
                    .or_else(|| package.installed.permissions.clone());
                match against {
                    // No open question and nothing recorded: this build cannot tell what it
                    // replaces, so it does not claim there is nothing to ask.
                    None => (true, None),
                    Some(against) => {
                        let (moved, added) = permissions_wide_enough_to_raise_the_screen(
                            &against,
                            &incoming_permissions,
                        );
                        // **An open question is re-raised even if nothing moved** — it has not been
                        // answered. `added_permissions` is `None` when nothing moved, because
                        // `Some([])` on this wire means a set that changed by removal. Both found
                        // by independent reviews.
                        // **`Some(Some(_))`, not `is_some()`**: the outer `Option` is the *file
                        // read* and `None` inside it is "nothing outstanding for this plugin". The
                        // first form re-raised on every install on any machine with a readable
                        // `plugins.json`, which is every machine.
                        let open = matches!(open_question, Some(Some(_)));
                        (moved || open, moved.then_some(added))
                    }
                }
            }
        };
        if retire {
            // Best-effort: a failure leaves a stale question, which the table above already ignores
            // for as long as this id has no package, and which the next answer or install replaces.
            if let Err(err) = paths::retire_permission_question(self.state_dir(), &plugin_id) {
                eprintln!("[cadre] a stale permission question for {plugin_id} could not be retired: {err}");
            }
        }
        // A fresh id per raised question: what the answer must echo (see `AwaitingAnswer`).
        let question = permissions_changed.then(|| uuid::Uuid::new_v4().to_string());

        let record = InstalledPluginRecord {
            version: version.clone(),
            source: source_name(&source).to_string(),
            url: fetched_url(&source),
            sha256: sha256.clone(),
            installed_at: crate::timestamps::now_utc_millis(),
            platform: deps.platform.clone(),
            permissions: Some(incoming_permissions.clone()),
        };
        // **The enable bit is the third thing the widening rule touches, and it is a parameter
        // rather than a correction afterwards.** `publish` normally ends by turning the package on --
        // "a person installing a plugin means to use it" -- and that is right for every install
        // except this one: a declaration the person has not seen yet must not start running (§5.3),
        // so the bit is written **false** instead.
        //
        // Written, not merely left alone, which is the half that is easy to get wrong and the half
        // that matters on an *update*: the plugin being replaced was almost certainly enabled, so its
        // bit is already `true`, and "do not enable it" would leave it running exactly as before. The
        // rule says the plugin is **left disabled on the machine until the person answers**, which is
        // a state the daemon has to establish, not one it already happens to be in.
        let enable = !permissions_changed;
        let replaced = {
            let state_dir = self.state_dir().to_path_buf();
            let from = staging.0.clone();
            let (id, version) = (plugin_id.clone(), version.clone());
            let write_index = Arc::clone(&deps.write_index);
            let pending = question.clone().map(|id| paths::AwaitingAnswer {
                id,
                version: version.clone(),
                permissions: incoming_permissions.clone(),
            });
            tokio::task::spawn_blocking(move || {
                publish(
                    &state_dir,
                    &from,
                    &id,
                    &version,
                    record,
                    &write_index,
                    pending,
                )
            })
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
            if let Some(router) = self
                .native_router(&package, &|| (deps.authorizer)())
                .or_else(|| {
                    self.node_router(
                        &package,
                        &|| (deps.authorizer)(),
                        Arc::clone(&deps.node_runtime),
                    )
                })
            {
                self.replace_service(plugin_id.clone(), router);
            }
        }
        // **A service this install has just left disabled has to be stopped now, not on its next
        // call.** The bit written above is read per call, so an already-spawned child would answer
        // nothing -- but it would still be *running*, out of the package directory this install has
        // just replaced, which is precisely the state §5.3 forbids: the new declaration has not been
        // shown to anyone and the plugin is live. `replace_service` settles the router it installs
        // against the bit, so the ordinary path is already covered; this covers the package that has
        // a service **and no router in this build** (`node_router` answers `None` for one whose
        // runtime this binary cannot supervise), where nothing else would read the bit at all.
        //
        // Unconditional and cheap in the ordinary case -- `settle_services` re-reads every attached
        // router's bit and writes back what it already reads -- rather than conditioned on
        // `permissions_changed`, because a condition here would be a second place that has to stay
        // in agreement with which installs disable anything.
        if !enable {
            self.settle_services();
        }
        // Released before the broadcast, so the roster every window receives says this install is no
        // longer in flight -- which is what it is, by the time anything can read it.
        drop(by_id);
        drop(claim);
        self.publish_roster();
        Ok(InstallOutcome {
            plugin_id,
            version,
            replaced,
            permissions_changed,
            added_permissions,
            question,
        })
    }

    /// Remove one package, and publish the roster that is left.
    ///
    /// # What each target does
    ///
    /// An **installed** id is undone in the order that leaves nothing half-done: the router is
    /// detached (a package that is gone has nothing to route to, and its supervisor's child would
    /// otherwise answer out of a directory that no longer exists until it idled out), the enable bit
    /// is cleared, the record leaves `installed.json` through [`paths::update_installed_plugins`] --
    /// read-modify-write under the plugin lock, the only correct way to touch that file -- and the
    /// files go last. Every version directory under `plugins/<id>/` goes, not only the recorded one:
    /// the person asked for this plugin to be gone, and an unrecorded sibling left behind is what the
    /// roster would then report as broken. `Directory` is the target for removing *one* version.
    ///
    /// A **bundled** id clears the enable bit and stops. Those files are the application's, not the
    /// daemon's -- deleting them would vandalise the app bundle and break the next enable, since a
    /// bundled plugin must come back the moment it is switched on again.
    ///
    /// A **directory** is joined onto the plugins root, canonicalized, and required to stay inside the
    /// canonicalized root. Both halves are load-bearing: the grammar refuses `..` and an absolute path
    /// lexically, and the canonical check refuses what the grammar cannot see -- a planted directory
    /// **symlink**, whose segments are as plain as any package's. Only what the canonical check
    /// admitted is removed, so the path deleted is the path checked.
    ///
    /// A `Directory` never writes `installed.json`, and therefore **refuses a directory the index
    /// names** rather than orphaning its record: this target is for disk the index does not account
    /// for, and removing what it does account for would leave a record pointing at nothing, which the
    /// roster reports as broken from then on. The refusal names the id to uninstall instead -- taken
    /// from the index key, so it is there even when the package's manifest is too corrupt to yield one.
    ///
    /// # Errors
    ///
    /// One sentence for a person, naming the plugin or the relative directory and **never a path the
    /// daemon chose**: this reaches whoever asked, who may be a collaborator over a relay. Nothing is
    /// removed by a refusal.
    pub async fn uninstall(self: &Arc<Self>, target: UninstallTarget) -> Result<(), String> {
        // Serialised against an install of the same plugin -- a double click on Uninstall behind a
        // slow download must not have one command's `rename` land inside the other's
        // `remove_dir_all`. The id is the first segment of a directory by construction of the layout.
        // Claimed with `None`, so an uninstall never shows up in `installing()`.
        let key = match &target {
            UninstallTarget::Id(plugin_id) => plugin_id.clone(),
            UninstallTarget::Directory(relative) => {
                relative.split('/').next().unwrap_or_default().to_string()
            }
        };
        let claim = self.claim(format!("plugin:{key}"), None).await;

        let state_dir = self.state_dir().to_path_buf();
        match &target {
            UninstallTarget::Id(plugin_id) => {
                // The id becomes two path segments (`plugins/<id>/<version>`) on the way to a
                // `remove_dir_all`, so it is held to the grammar before it is joined -- and a
                // refusal here has read nothing and removed nothing.
                if !packages::is_plugin_id(plugin_id) {
                    return Err(format!("{plugin_id:?} is not a plugin id"));
                }
                let installed = paths::read_installed_plugins(&state_dir)
                    .plugins
                    .contains_key(plugin_id);
                if !installed && self.package(plugin_id).is_none() {
                    return Err(format!("{plugin_id} is not installed on this machine"));
                }
                if installed {
                    self.detach_service(plugin_id);
                }
                // **The question is retired here, and the ordering is the fix for two findings at
                // once.** It cannot be cleared *before* the removal (an earlier form did, and an
                // independent review found the crash window: flag gone, record still there, and the
                // reinstall enables the unanswered package), and it cannot be left in place either
                // (a later review found that one: this id may resolve to a **bundled** copy once the
                // sideloaded package is gone, and the question raised about the sideloaded
                // declaration would then be answered against the bundled one).
                //
                // So it is retired **after** the record is removed, in the same statement that turns
                // the plugin off. Every interleaving is then safe: a crash before this leaves
                // (record + flag), which still raises; a crash after leaves neither, which is a first
                // install; and there is no moment at which a flag outlives its package.
                paths::set_plugin_enabled(&state_dir, plugin_id, false)
                    .map_err(|err| format!("{plugin_id} could not be turned off: {err}"))?;
                if installed {
                    let (id, state_dir) = (plugin_id.clone(), state_dir.clone());
                    tokio::task::spawn_blocking(move || remove_installed(&state_dir, &id))
                        .await
                        .map_err(|err| format!("{plugin_id} could not be removed: {err}"))??;
                    // After the removal, never before: see above.
                    paths::retire_permission_question(self.state_dir(), plugin_id)
                        .map_err(|err| format!("{plugin_id} was removed but its open question could not be cleared: {err}"))?;
                }
            }
            UninstallTarget::Directory(relative) => {
                let relative = relative.clone();
                tokio::task::spawn_blocking(move || {
                    remove_package_directory(&state_dir, &relative)
                })
                .await
                .map_err(|err| format!("this package directory could not be removed: {err}"))??;
            }
        }

        // Released before the broadcast, as an install's is: the roster every window receives is the
        // one this machine has now, with nothing of this command still in flight.
        drop(claim);
        self.publish_roster();
        Ok(())
    }

    /// Claim `key` for the caller, waiting for whoever holds it first.
    async fn claim(self: &Arc<Self>, key: String, plugin_id: Option<String>) -> InstallClaim {
        loop {
            let held = {
                let mut installs = self
                    .installs
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match installs.get(&key) {
                    Some(entry) => Some(Arc::clone(entry)),
                    None => {
                        let entry = Arc::new(InFlight::default());
                        *entry
                            .plugin_id
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = plugin_id.clone();
                        installs.insert(key.clone(), entry);
                        None
                    }
                }
            };
            let Some(entry) = held else {
                return InstallClaim {
                    shared: Arc::clone(self),
                    key,
                };
            };
            // `notify_waiters` wakes only waiters already registered, and `Notified` registers on its
            // first poll -- so the waiter is enabled first and the map re-read afterwards. Without
            // that second read a claim released in between would be a wait that never ends.
            let notified = entry.finished.notified();
            let mut notified = std::pin::pin!(notified);
            notified.as_mut().enable();
            let still_held = {
                let installs = self
                    .installs
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                installs
                    .get(&key)
                    .is_some_and(|current| Arc::ptr_eq(current, &entry))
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
            InstallSource::Registry {
                registry,
                plugin_id,
                version,
            } => fetch_from_registry(registry, plugin_id, version, deps).await,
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

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

/// Where §4.3's routes live under a registry's base URL.
///
/// A third copy of one string -- the client holds `PLUGIN_REGISTRY_ROUTE_PREFIX` and the service
/// holds `registry.RoutePrefix` -- because it is a *route table* rather than a payload, and nothing
/// in the generated protocol carries one. The three are pinned to each other by the end-to-end run
/// in plan 3 Task 13, which is the only thing that can compare them.
const REGISTRY_ROUTE_PREFIX: &str = "/registry/v1";

/// The most a version document may be.
///
/// The manifest is nearly all of it and the manifest schema bounds nothing, so this is generous --
/// and it is still three orders of magnitude below [`MAX_ARCHIVE_BYTES`], which matters: this
/// response is read *before* anything about the registry has been verified, so it is the one place
/// an unauthenticated server could ask this daemon to allocate.
const MAX_VERSION_DOCUMENT_BYTES: usize = 1024 * 1024;

/// `GET /registry/v1/plugins/{id}/versions/{version}` as this module reads it.
///
/// Deliberately a *narrow* view of §4.3's document: the fields the install decides on, and nothing
/// else. Unknown keys are ignored, which is the additive-compatibility policy the whole protocol
/// rests on -- a registry that adds a field must not break every daemon in the field.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryVersion {
    id: String,
    version: String,
    /// The manifest **as the registry describes it**, which is not the one that gets installed --
    /// the archive carries that. Read only to catch a registry answering about a different package
    /// than the one asked for; see [`PluginsShared::install`] for the check on the real one.
    #[serde(default)]
    manifest: RegistryManifestHead,
    #[serde(default)]
    assets: Vec<RegistryAsset>,
}

/// The two fields of a published manifest this module compares against the request.
#[derive(Default, serde::Deserialize)]
struct RegistryManifestHead {
    #[serde(default)]
    id: String,
    #[serde(default)]
    version: String,
}

/// One platform's archive, as the version document lists it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryAsset {
    platform: String,
    sha256: String,
    /// **The download route, not a presigned URL** -- root-relative, and answered with a `302` to
    /// the object store. §4.3 puts the route here on purpose: a presigned URL expires, and this
    /// document is cacheable for five minutes, so a document carrying one would hand out links that
    /// had already died. [`registry_download_url`] is what turns it into something to fetch.
    url: String,
}

/// Resolve a plugin id and version against a registry, and bring back an archive that **matches the
/// digest the registry published for it**.
///
/// # The order, and why each step is where it is
///
/// 1. The id and the version are held to their grammars *before* a URL is built: both become path
///    segments in the request, and one of them becomes a directory name later.
/// 2. The base URL is normalised and refused if it is not `http(s)` with a host -- the client's own
///    `normalizeBase` rule, so a registry setting that works in the Store works here.
/// 3. The version document is read under [`MAX_VERSION_DOCUMENT_BYTES`], not the archive cap.
/// 4. **The document is compared to the request.** A registry that answers about a different plugin
///    or a different version is refused rather than trusted to be honest about what it then serves.
/// 5. The asset for this platform, else the `any` one. The *daemon* falls back, never the server:
///    only this side knows whether a package with no native build is installable here, and a
///    server-side fallback would hand a `win32-x64` caller a generic archive it never asked for.
/// 6. The asset URL is required to be root-relative under [`REGISTRY_ROUTE_PREFIX`], so the fetch
///    stays on the registry the caller configured. The `302` it answers may leave that host -- it
///    must, the object store is elsewhere -- and that is safe because the request carries no
///    credential and because of step 7.
/// 7. **The digest is verified before the bytes go anywhere.** This is the whole point of the
///    exercise: the object store is a separate system with its own credentials and its own blast
///    radius, and without this check a compromised bucket runs code with the daemon's authority.
///    The bytes are hashed here and dropped on a mismatch -- nothing is written, staged or recorded,
///    because nothing has happened yet.
///
/// # Errors
///
/// One sentence for a person, naming the plugin. It may echo the **registry URL the caller sent**
/// (theirs already, exactly as `InstallSource::Path` echoes their path) and the id and version they
/// asked for, but nothing the registry said is repeated back untruncated -- a refusal travels to
/// whoever asked, and a remote server does not get to choose what it says.
async fn fetch_from_registry(
    registry: &str,
    plugin_id: &str,
    version: &str,
    deps: &InstallDeps,
) -> Result<Fetched, String> {
    if !packages::is_plugin_id(plugin_id) {
        return Err(format!("{plugin_id:?} is not a plugin id"));
    }
    if !is_version(version) {
        return Err(format!(
            "{plugin_id}'s version {version:?} is not a version"
        ));
    }
    let base = registry_base(registry)?;
    let document_url =
        format!("{base}{REGISTRY_ROUTE_PREFIX}/plugins/{plugin_id}/versions/{version}");
    let raw = deps
        .downloader
        .fetch(&document_url, MAX_VERSION_DOCUMENT_BYTES)
        .await
        .map_err(|err| {
            format!("{plugin_id} {version} could not be resolved against {base}: {err}")
        })?;
    let document: RegistryVersion = serde_json::from_slice(&raw).map_err(|err| {
        format!("{base} answered something about {plugin_id} this daemon cannot read: {err}")
    })?;

    // Step 4. Both halves: the document's own id/version, and the manifest it carries. A registry
    // that has one of the two right and the other wrong is a registry to stop talking to.
    if document.id != plugin_id
        || document.version != version
        || document.manifest.id != plugin_id
        || document.manifest.version != version
    {
        return Err(format!(
            "{base} answered with {} {} when {plugin_id} {version} was asked for",
            quoted(&document.id),
            quoted(&document.version)
        ));
    }

    let asset = document
        .assets
        .iter()
        .find(|asset| asset.platform == deps.platform)
        .or_else(|| document.assets.iter().find(|asset| asset.platform == "any"))
        .ok_or_else(|| {
            format!(
                "{plugin_id} {version} has no build for {} and none for any platform",
                deps.platform
            )
        })?;
    if !is_sha256_hex(&asset.sha256) {
        return Err(format!(
            "{base} published no usable digest for {plugin_id} {version}"
        ));
    }
    let download_url = registry_download_url(&base, &asset.url).ok_or_else(|| {
        format!("{base} answered with a download link for {plugin_id} this daemon will not follow")
    })?;

    let bytes = deps
        .downloader
        .fetch_following_redirects(
            &download_url,
            usize::try_from(deps.max_archive_bytes).unwrap_or(usize::MAX),
        )
        .await
        .map_err(|err| {
            format!("{plugin_id} {version} could not be downloaded from {base}: {err}")
        })?;
    // On the bytes actually read, as the URL and path sources do: a downloader is asked for a cap
    // and a cap is not a promise.
    if bytes.len() as u64 > deps.max_archive_bytes {
        return Err(over_cap(deps.max_archive_bytes));
    }

    // Step 7, before `bytes` is handed to anything at all.
    let digest = crate::node_runtime::sha256_hex(&bytes);
    if !digest.eq_ignore_ascii_case(&asset.sha256) {
        return Err(format!(
            "{plugin_id} {version} does not match the sha256 {base} published for it \
             ({} was published, {digest} arrived), so nothing was installed",
            asset.sha256.to_ascii_lowercase()
        ));
    }

    let named = Path::new(url_path(&download_url));
    let kind = ArchiveKind::detect(named, &bytes).ok_or_else(not_an_archive)?;
    Ok(Fetched::Archive { bytes, kind })
}

/// `https://host[:port][/prefix]` with trailing slashes removed, or why this is not a registry URL.
///
/// The client's `normalizeBase` (`packages/client/src/plugins/registryClient.ts`) in Rust, and
/// deliberately the same rule: a registry URL a person typed into Settings › Connection is accepted
/// by the Store and then sent here, so a base one half admits and the other refuses is a setting
/// that browses and will not install.
///
/// A query or a fragment is refused rather than dropped, because a base carrying either would put
/// the route path *after* it and address something nobody meant.
///
/// # `user:password@` is refused, and the refusal does not repeat it
///
/// An independent review found this: a base is interpolated into **every** refusal below -- a
/// timeout, a `404`, a malformed document, a digest mismatch -- and those sentences travel to
/// whoever asked, who over a relay may be a collaborator who never typed the URL. `installed.json`
/// already scrubs a credential out of a recorded URL ([`scrub_url`]) for exactly that reason, and a
/// refusal is if anything more widely read than the index.
///
/// So userinfo is refused outright rather than scrubbed, and there is nothing lost by that:
/// `crate::http`'s `parse` never strips userinfo, so `https://user:pw@host` is handed to
/// `TcpStream::connect` verbatim and does not resolve. A registry URL carrying a credential has
/// never worked here; this says so at the point a person can fix it. The refusal prints the
/// **scrubbed** URL, because a message about a credential must not be where the credential ends up.
fn registry_base(registry: &str) -> Result<String, String> {
    let refused = || {
        format!(
            "{:?} is not an http(s) registry URL",
            scrub_url(registry.trim())
        )
    };
    let trimmed = registry.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .ok_or_else(refused)?;
    // A host, and nothing in the whole URL that would make the join address something else.
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if host_end == 0
        || trimmed.contains(['?', '#'])
        || trimmed.chars().any(char::is_whitespace)
        || trimmed.contains("..")
        // Userinfo, in the authority: see the doc comment.
        || rest[..host_end].contains('@')
    {
        return Err(refused());
    }
    Ok(trimmed.to_string())
}

/// The URL to fetch an asset from, or `None` if this is not a link this daemon will follow.
///
/// The registry answers a **root-relative** path under [`REGISTRY_ROUTE_PREFIX`] (`catalog.go`'s
/// `downloadURL`), and that is the only shape accepted -- so the request goes to the registry the
/// caller configured and nowhere else. Everything else is refused rather than followed: an absolute
/// URL to another origin, a scheme-relative `//host/...`, a `\` (which some URL parsers read as a
/// separator and some do not), and any `..` that would climb out of the route prefix.
///
/// This is not the same question as the redirect the download then follows. That one *may* leave the
/// host, because the object store is a different service; what must not happen is this daemon
/// choosing a different **origin** on the strength of a JSON field, which is a server-side request
/// forgery seam in anything that reaches a private network.
fn registry_download_url(base: &str, asset_url: &str) -> Option<String> {
    let prefix = format!("{REGISTRY_ROUTE_PREFIX}/");
    if !asset_url.starts_with(&prefix)
        || asset_url.contains("..")
        || asset_url.contains('\\')
        || asset_url.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(format!("{base}{asset_url}"))
}

/// 64 lower- or upper-case hex digits: the shape of the digest §4.3 publishes.
///
/// Checked as a shape before it is compared, so a registry answering `""` or `"unknown"` is a
/// refusal rather than a comparison that could never match -- the two are different diagnoses and
/// only one of them is the publisher's fault.
fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// A remote string on its way into a refusal a person reads: quoted, and clipped to 64 characters.
///
/// A registry is not trusted to be brief or to be text. The clip is on `char_indices` rather than
/// on bytes so a multi-byte character cannot be cut in half.
fn quoted(value: &str) -> String {
    match value.char_indices().nth(64) {
        Some((at, _)) => format!("{:?}...", &value[..at]),
        None => format!("{value:?}"),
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
    let metadata = std::fs::metadata(path).map_err(|_| {
        format!(
            "there is no plugin package at \"{}\" on this machine",
            path.display()
        )
    })?;
    if metadata.is_dir() {
        return Ok(Fetched::Directory(path.to_path_buf()));
    }
    if metadata.len() > cap {
        return Err(over_cap(cap));
    }
    let bytes = std::fs::read(path)
        .map_err(|err| format!("\"{}\" could not be read: {err}", path.display()))?;
    // Again, on the bytes actually read. The check above is on a `metadata` taken a moment earlier,
    // and a file can be appended to or replaced in between -- so the cap that holds is this one, the
    // same reason the unpacker counts what it writes rather than what a header declared.
    if bytes.len() as u64 > cap {
        return Err(over_cap(cap));
    }
    let kind = ArchiveKind::detect(path, &bytes).ok_or_else(not_an_archive)?;
    Ok(Fetched::Archive { bytes, kind })
}

/// Put the package in `staging` and check everything about it that does not need the daemon.
///
/// Blocking: unpacks or copies a tree and parses a manifest. See the module docs for why this order.
fn stage_and_validate(
    fetched: &Fetched,
    staging: &Path,
    cap: u64,
    daemon: &semver::Version,
) -> Result<PluginManifest, String> {
    match fetched {
        Fetched::Archive { bytes, kind } => {
            unpack_archive(bytes, *kind, staging, cap)?;
        }
        Fetched::Directory(from) => {
            std::fs::create_dir_all(staging)
                .map_err(|err| format!("this package could not be staged: {err}"))?;
            copy_tree(from, staging, cap, &mut 0)?;
        }
    }
    let manifest = packages::read_manifest(&staging.join("manifest.json"))?;
    // The id and the version are **path segments** before they are metadata:
    // `plugin_package_dir` joins both, so one that is not a plain name would name a directory
    // outside the plugins root -- and would be written to, not merely read.
    if !packages::is_plugin_id(&manifest.id) {
        return Err(format!(
            "this package's id {:?} is not a plugin id",
            manifest.id
        ));
    }
    if !is_version(&manifest.version) {
        return Err(format!(
            "{}'s version {:?} is not a version",
            manifest.id, manifest.version
        ));
    }
    packages::engine_admits(&manifest, daemon)
        .map_err(|reason| format!("{}: {reason}", manifest.id))?;
    packages::validate_package(staging, &manifest)
        .map_err(|reason| format!("{}: {reason}", manifest.id))?;
    Ok(manifest)
}

/// Copy one package directory into the staging directory, under the same cap an archive gets.
///
/// Files and directories only, and the cap counted as it goes: a `path` source is as unvetted as a
/// URL -- a person pastes both -- and a symlink farm under the named directory is the same hole the
/// unpacker refuses in an archive.
fn copy_tree(from: &Path, into: &Path, cap: u64, written: &mut u64) -> Result<(), String> {
    let entries = std::fs::read_dir(from)
        .map_err(|err| format!("this package's files could not be read: {err}"))?;
    for entry in entries {
        let entry =
            entry.map_err(|err| format!("this package's files could not be read: {err}"))?;
        let name = entry.file_name();
        let kind = entry
            .file_type()
            .map_err(|err| format!("this package's files could not be read: {err}"))?;
        let target = into.join(&name);
        if kind.is_dir() {
            std::fs::create_dir_all(&target)
                .map_err(|err| format!("this package could not be staged: {err}"))?;
            copy_tree(&entry.path(), &target, cap, written)?;
        } else if kind.is_file() {
            let size = entry.metadata().map(|data| data.len()).unwrap_or_default();
            *written = written.saturating_add(size);
            if *written > cap {
                return Err(over_cap(cap));
            }
            std::fs::copy(entry.path(), &target)
                .map_err(|err| format!("this package could not be staged: {err}"))?;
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
/// unrecorded, which is the recoverable one.
///
/// # What a failed index write leaves
///
/// **The world exactly as it was**: the copy that was there and the record that named it, or nothing
/// at all -- never a directory the index disagrees with. That is [`Publishing`]'s whole job, and it
/// is not the same guarantee this had.
///
/// A *same-version* reinstall used to `remove_dir_all` the installed copy before renaming the new
/// one over it, so a failed index write removed the new directory and left the **old record** naming
/// a directory that no longer existed. The roster then reported the plugin broken for the rest of
/// the machine's life -- strictly worse than either succeeding or refusing, and unreachable from the
/// Store, whose `directory` uninstall refuses exactly the directories the index names. Any other
/// version was already safe, since the previous version's directory is dropped only *after* the
/// write lands.
///
/// Of the two states the property admits, this restores the old copy rather than removing
/// everything, for two reasons. The write that failed is the one that would have changed the record,
/// so the record that survives is the old one -- and the only way to make the pair agree again is to
/// put back the directory it names. And removing everything would uninstall a working plugin over a
/// failure the person did not cause and did not ask to be resolved that way.
///
/// Returns the version this replaced, when it replaced one.
///
/// `enable` is the machine's enable bit to leave behind: `true` for an ordinary install -- a person
/// installing a plugin means to use it -- and `false` when the declaration changed under them, which
/// §5.3 requires the plugin to be **left disabled** for. The caller owns the last word on which,
/// because it is the caller that compares the declarations; this function's job is only to write
/// the answer it was given rather than the one it assumed.
fn publish(
    state_dir: &Path,
    from: &Path,
    plugin_id: &str,
    version: &str,
    record: InstalledPluginRecord,
    write_index: &IndexWriter,
    question: Option<paths::AwaitingAnswer>,
) -> Result<Option<String>, String> {
    let target = paths::plugin_package_dir(state_dir, plugin_id, version);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("{plugin_id} could not be installed: {err}"))?;
    }
    /*
      **The disabled state is written FIRST, before anything is exposed, and a failure aborts.**

      §5.3 says the plugin is *left disabled on the machine until the person answers*, and the whole
      value of that sentence is that there is no window in which the new declaration is live. Writing
      the bit at the end instead -- which is where the enable write has always lived -- gets that
      wrong in two ways an independent review of this change found, and neither is hypothetical on a
      disk that has been full on this machine more than once:

      - **A failed write left the plugin running.** The package directory, the index and the roster
        have all moved to the new version by then, so the only trace was a line on the log, and the
        plugin carried on with a declaration nobody had been shown.
      - **A crash between the two landed the same way.** The rename and the index write are the
        install; the enable bit was a trailing step that a restart could simply not reach. The new
        package was on disk, recorded, and enabled.

      Written here, the failure is on the *safe* side of the rename: nothing has been exposed, `?`
      returns, and [`Publishing`]'s guard restores the copy it displaced. The cost of a double failure
      is that the old package comes back **disabled** -- the person's plugin is off, which they can
      see and undo -- where the cost of the old order was a live plugin with an unseen declaration,
      which they cannot.
    */
    // Whether this install leaves the plugin waiting, read before `question` is consumed below.
    let awaiting = question.is_some();
    if let Some(question) = question {
        paths::mark_awaiting_permission_answer(state_dir, plugin_id, question).map_err(|err| {
            format!("{plugin_id} could not be recorded as waiting for an answer, so it was not installed: {err}")
        })?;
    }
    // Everything from here to `commit` is undone by the guard, on a `?`, an early return or a panic.
    let mut publishing = Publishing {
        target: target.clone(),
        aside: None,
        rollback: true,
    };
    if target.exists() {
        // Moved aside, not deleted: this is the copy that has to come back if the index write below
        // fails. Beside the staging directories rather than under `plugins/<id>/`, so a concurrent
        // roster read cannot see it as an unrecorded version of this plugin -- the scan looks for
        // `<id>/<version>/manifest.json`, and a package directory sitting one level up has no
        // version subdirectory holding one.
        let aside = paths::plugins_dir(state_dir).join(format!(
            ".replaced-{}-{}-{}",
            std::process::id(),
            cadre_daemon_support::timestamps::now_ms(),
            NEXT_STAGING.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::rename(&target, &aside).map_err(|err| {
            format!(
                "the copy of {plugin_id} {version} already installed could not be replaced: {err}"
            )
        })?;
        publishing.aside = Some(aside);
    }
    std::fs::rename(from, &target)
        .map_err(|err| format!("{plugin_id} could not be installed: {err}"))?;

    // Unchanged-on-error is [`IndexWriter`]'s contract, and the rollback below depends on it: the
    // record that survives an `Err` is the old one, which is the record the restore is for.
    //
    // "was rolled back" rather than "was left exactly as it was", deliberately. The guard's steps
    // are best-effort -- it runs because this disk already refused something -- so a sentence
    // promising the outcome would be a promise this cannot keep. A rollback that itself fails says
    // so on the daemon's log, and the roster then reports whatever is actually there.
    let replaced = write_index(state_dir, plugin_id, record).map_err(|err| {
        format!("{plugin_id} could not be recorded on this machine, so the install was rolled back: {err}")
    })?;
    publishing.commit();

    if let Some(previous) = replaced.as_deref().filter(|previous| *previous != version) {
        let _ = std::fs::remove_dir_all(paths::plugin_package_dir(state_dir, plugin_id, previous));
    }
    // A person installing a plugin means to use it -- **unless the declaration moved under them**,
    // which is `enable`. That case was handled *before* the package was exposed, deliberately: see
    // the note at the top of this function for why the disabled state cannot be a trailing write.
    // Not fatal: the package is installed either way, and a refusal here would be a lie about what
    // happened.
    if !awaiting {
        if let Err(err) = paths::set_plugin_enabled(state_dir, plugin_id, true) {
            eprintln!("[cadre] {plugin_id} was installed but could not be enabled: {err}");
        }
    }
    Ok(replaced)
}

/// The half-published package directory, put back the way it was unless [`Self::commit`] is called.
///
/// A guard rather than an undo at each failure, for [`Staging`]'s reason and one more: the window
/// between the two renames has no correct state in it at all -- the package directory the index
/// names is not there -- so the restore has to happen on a panic too, not only on the paths a
/// `return` can see.
///
/// # What makes the removal in [`Drop`] safe
///
/// It removes `target` outright, which would be a race against anything else writing that
/// directory. Nothing in this daemon is: [`PluginsShared::install`] holds the `plugin:<id>` claim
/// across [`publish`], and [`PluginsShared::uninstall`] takes the same key, so no second install or
/// uninstall of this plugin can be between its own two renames at the same time. A *second daemon*
/// on one state directory, or a person deleting package directories by hand while an install runs,
/// is outside what this subsystem arbitrates -- as it was before this guard existed, since the code
/// it replaces removed the same directory just as unconditionally.
///
/// # What it cannot promise
///
/// Every step is best-effort, because it runs precisely when this disk has already refused
/// something and a `Drop` has nowhere to return a second failure to. So each failure is *reported*
/// on the daemon's log rather than swallowed: a restore that did not happen, and an aside copy that
/// could not be cleaned up, are both states a person may have to act on, and neither is visible in
/// the roster -- a `.replaced-*` directory is deliberately invisible to it. Reported rather than
/// swept, because a sweeper would have to tell a stale aside from one a concurrent install is
/// holding right now, and getting that wrong deletes a live package.
struct Publishing {
    /// `plugins/<id>/<version>`: where the package is being published to.
    target: PathBuf,
    /// Where the copy this install displaced is being held, when there was one to displace.
    aside: Option<PathBuf>,
    /// Cleared by [`Self::commit`] once the index write has landed.
    rollback: bool,
}

impl Publishing {
    /// The index write landed: the displaced copy is not coming back, so its directory goes.
    fn commit(mut self) {
        self.rollback = false;
    }
}

impl Drop for Publishing {
    fn drop(&mut self) {
        if !self.rollback {
            // The install landed, so the displaced copy is dead weight. A failure here leaks one
            // directory the roster cannot see, which is worth a line on the log: on Windows the old
            // package's own service child may still be holding a file under it, since the router is
            // settled after `publish` returns rather than before.
            if let Some(aside) = &self.aside {
                if let Err(err) = std::fs::remove_dir_all(aside) {
                    eprintln!(
                        "[cadre] the replaced copy of {} could not be cleaned up and is still on disk at {}: {err}",
                        self.target.display(),
                        aside.display()
                    );
                }
            }
            return;
        }
        // The new tree first -- `rename` will not replace a directory -- and then the old one back
        // into the place the surviving record names.
        if let Err(err) = std::fs::remove_dir_all(&self.target) {
            // Not `NotFound`: the first rename may never have happened, and there is nothing to
            // report about a directory that was never created.
            if err.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "[cadre] {} could not be rolled back: {err}",
                    self.target.display()
                );
            }
        }
        if let Some(aside) = &self.aside {
            // The one failure that leaves the index naming a directory that is not there -- the
            // exact state this guard exists to prevent -- so it is said out loud with both paths,
            // which is what a person needs to put it back by hand.
            if let Err(err) = std::fs::rename(aside, &self.target) {
                eprintln!(
                    "[cadre] the copy of {} that was replaced could not be put back and is at {}: {err}",
                    self.target.display(),
                    aside.display()
                );
            }
        }
        // And `plugins/<id>/`, when this install was the thing that created it. `remove_dir` rather
        // than `remove_dir_all` *is* the check: it refuses a directory that still holds a restored
        // copy or another version, so nothing has to be remembered about who made it -- and its
        // refusal is the ordinary case, so it is the one step that is not reported.
        if let Some(parent) = self.target.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

/// Drop one installed plugin's record and then every version directory it has.
///
/// The record first: an index naming a directory that is not there is what a roster reports as broken,
/// while a directory nothing names it reports as unrecorded -- and if the removal below fails halfway
/// (a file locked by a running child, on Windows), unrecorded is the state a person can act on.
///
/// Blocking: a read-modify-write under the plugin lock, and a tree removal.
fn remove_installed(state_dir: &Path, plugin_id: &str) -> Result<(), String> {
    paths::update_installed_plugins(state_dir, |index| index.plugins.remove(plugin_id).is_some())
        .map_err(|err| {
        format!("{plugin_id} could not be removed from this machine's plugin index: {err}")
    })?;
    let dir = paths::plugins_dir(state_dir).join(plugin_id);
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        // Already gone is the outcome asked for: a record whose directory a person deleted by hand.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("{plugin_id}'s files could not be removed: {err}")),
    }
}

/// The plugin id whose recorded package directory `relative` would take with it, if any.
///
/// Matched on the **name**, not on disk: `<id>/<version>` as the index spells it, or any directory
/// above it (`<id>`), because removing that takes the recorded version too. The tolerant reader is the
/// right one here -- an index this daemon cannot parse records nothing, and the roster already reports
/// *that* as broken, so a directory removal must not be blocked by it.
fn recorded_by(state_dir: &Path, relative: &str) -> Option<String> {
    paths::read_installed_plugins(state_dir)
        .plugins
        .into_iter()
        .find_map(|(id, record)| {
            let recorded = format!("{id}/{}", record.version);
            (recorded == relative || recorded.starts_with(&format!("{relative}/"))).then_some(id)
        })
}

/// Remove one directory under the plugins root, named relative to it.
///
/// Three checks, and each one catches something the others cannot:
///
/// 1. **The grammar** ([`packages::stays_inside`]): plain `/`-joined segments, no `.` or `..`, no `\`
///    or `:` inside one. Lexical, so it refuses `../x` and `C:/Windows` before anything is joined.
/// 2. **Existence**, as a directory. A refusal here has removed nothing and names only what the caller
///    sent.
/// 3. **The resolved path is the path named, exactly**: `canonicalize` of the joined path must equal
///    the canonical root with the same segments joined onto it. This is the check the grammar cannot
///    make -- a directory *symlink* or a Windows *junction* under the root has segments as plain as
///    any package's, and joining `escape` onto the root reaches wherever it points.
///
///    Equality rather than `starts_with(root)`, and that is the whole of it. Containment alone lets a
///    link *inside* the root redirect the removal to a different package under it: plant
///    `plugins/alias -> plugins/<id>/<version>`, ask to remove `alias`, and the index check in step
///    2 sees `"alias"` (which it does not record) while `remove_dir_all` takes the recorded package
///    -- leaving a record naming nothing, which is the exact state this command refuses to create.
///    Requiring the resolved path to *be* the named one refuses the link instead, and subsumes the
///    escaping case, since a link out of the root cannot equal a path under it either.
///
/// Blocking: `canonicalize` and a tree removal.
fn remove_package_directory(state_dir: &Path, relative: &str) -> Result<(), String> {
    let outside =
        || format!("{relative:?} is not a package directory inside this machine's plugins root");
    if !packages::stays_inside(relative) {
        return Err(outside());
    }
    // Before anything is joined or read: a directory `installed.json` names is not this target's to
    // remove. Taking it would leave a record pointing at nothing, which the roster then reports as
    // broken for the rest of the machine's life -- a worse state than a refusal, and not what the
    // caller asked for. There is a proper verb for it, and the id to use is the index *key*, so the
    // advice holds even when the package's own manifest is too corrupt to read an id out of.
    if let Some(id) = recorded_by(state_dir, relative) {
        return Err(format!(
            "{relative:?} holds the copy of {id} that installed.json records -- uninstall {id} instead, \
             so its record goes with its files"
        ));
    }
    let root = paths::plugins_dir(state_dir);
    let dir = relative
        .split('/')
        .fold(root.clone(), |path, segment| path.join(segment));
    if !dir.is_dir() {
        return Err(format!(
            "there is no plugin package directory {relative:?} on this machine"
        ));
    }
    let root = std::fs::canonicalize(&root).map_err(|_| outside())?;
    let resolved = std::fs::canonicalize(&dir).map_err(|_| outside())?;
    // The named place and the resolved place must be the same place: see the doc comment. A link
    // anywhere in the path -- out of the root, or across to another package under it -- makes these
    // differ, and every such path is refused rather than followed.
    let named = relative
        .split('/')
        .fold(root.clone(), |path, segment| path.join(segment));
    if resolved != named || resolved == root {
        return Err(outside());
    }
    std::fs::remove_dir_all(&resolved)
        .map_err(|err| format!("{relative:?} could not be removed: {err}"))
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
    manifest
        .contributions
        .iter()
        .any(|contribution| match contribution {
            PluginContribution::PluginContributionService(service) => {
                service.runtime == Some(PluginServiceRuntime::Daemon)
            }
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
        // The **registry**, not the download link. That is the provenance a person can act on -- it
        // is what an update check re-reads and what "where did this come from" means for a package
        // resolved by id and version -- while the link is a route derived from the two fields
        // beside it in the same record. Scrubbed for [`scrub_url`]'s reason: a private registry
        // carries its credential in `user:password@`.
        InstallSource::Registry { registry, .. } => Some(scrub_url(registry)),
        InstallSource::Path(_) => None,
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
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    format!("{scheme}://{host}{path}")
}

/// The path part of a URL, for [`ArchiveKind::detect`]'s look at the extension.
fn url_path(url: &str) -> &str {
    let without_query = url.split(['?', '#']).next().unwrap_or_default();
    without_query
        .rsplit_once('/')
        .map_or(without_query, |(_, name)| name)
}

/// What two installs are "the same install" by: an identical URL or an identical path is one thing
/// asked for twice.
fn source_key(source: &InstallSource) -> String {
    match source {
        InstallSource::Registry {
            registry,
            plugin_id,
            version,
        } => format!("{registry}|{plugin_id}|{version}"),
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

/// The archive builders, the fake downloader and the `InstallDeps` factory are `pub(crate)` because
/// `super::tests` drives the **commands** that call [`PluginsShared::install`] and needs the same
/// fixtures: a second tar builder and a second deps factory over there would be two answers to
/// "what does a plugin package look like", and the one that drifts is the one nothing compares.
/// (`crate::asset_studio::supervisor::tests::echo_supervisor` is shared for the same reason.)
#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    use std::collections::BTreeSet;
    use std::io::Write as _;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use crate::plugins::test_support::fixture;
    use crate::plugins::unpack;

    /// Remove a link to a directory, not what it points at: a Unix symlink is a file to `unlink`,
    /// while a Windows directory symlink or junction is removed as a directory.
    fn remove_directory_link(link: &std::path::Path) {
        if cfg!(windows) {
            std::fs::remove_dir(link).unwrap();
        } else {
            std::fs::remove_file(link).unwrap();
        }
    }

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
            let mut entries: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(Result::unwrap)
                .collect();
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
        assert!(
            out.iter().any(|(name, _)| name == "manifest.json"),
            "the fixture package has a manifest"
        );
        out
    }

    /// The fixture's manifest as JSON, for a case that needs one field changed.
    fn fixture_manifest() -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(fixture_package().join("manifest.json")).unwrap())
            .unwrap()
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

    /// The fixture package as a `.tar.gz`: what a `path` or `url` install is handed.
    pub(crate) fn hello_frame_tgz() -> Vec<u8> {
        tar_gz(&files(None, &[]))
    }

    /// The same package at another version, for a case that needs an upgrade rather than an install.
    /// `pub(crate)` for [`hello_frame_tgz`]'s reason: `super::tests` drives the *commands*, and a
    /// second manifest-rewriting helper over there is a second answer to what a package looks like.
    pub(crate) fn hello_frame_version_tgz(version: &str) -> Vec<u8> {
        let mut manifest = fixture_manifest();
        manifest["version"] = serde_json::json!(version);
        tar_gz(&files(Some(&manifest), &[]))
    }

    /// The same package **declaring a `node` service**, so an install of it builds a router -- which
    /// is the one moment an install holds its id-keyed claim with the id known. See
    /// `super::tests`' `installing` case, which parks there.
    pub(crate) fn hello_frame_with_node_service_tgz() -> Vec<u8> {
        let mut manifest = fixture_manifest();
        manifest["contributions"]
            .as_array_mut()
            .unwrap()
            .push(node_service_contribution());
        tar_gz(&node_service_files(&manifest))
    }

    /// The `service` contribution cadre.ui-studio's real manifest declares, in miniature: a `node` runtime,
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
        out.push((
            "service/service.mjs".to_string(),
            b"export default {};\n".to_vec(),
        ));
        out
    }

    fn tar_gz(files: &[(String, Vec<u8>)]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (name, contents) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(contents.len() as u64);
            header.set_mode(0o644);
            builder
                .append_data(&mut header, name, contents.as_slice())
                .unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_bytes(files: &[(String, Vec<u8>)]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, contents) in files {
            writer
                .start_file(name.as_str(), zip::write::SimpleFileOptions::default())
                .unwrap();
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
            Err(std::io::Error::other(format!(
                "{url} is not reachable from this test"
            )))
        }
    }

    /// Serves one body for every URL and records what was asked for, optionally behind a gate the
    /// test holds -- which is how an install is parked mid-fetch without a sleep.
    pub(crate) struct FakeDownloader {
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
        pub(crate) fn new(body: Vec<u8>) -> Arc<Self> {
            Arc::new(Self {
                body,
                asked: std::sync::Mutex::new(Vec::new()),
                gate: None,
                started: None,
                in_flight: AtomicUsize::new(0),
                most_in_flight: AtomicUsize::new(0),
            })
        }

        pub(crate) fn gated(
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
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "too large",
                ));
            }
            Ok(self.body.clone())
        }
    }

    /// Serves a body **per URL**, and a 404-shaped refusal for anything it was not given.
    ///
    /// The registry path is two requests to two URLs -- the version document, then the download
    /// route -- so [`FakeDownloader`]'s one-body-for-everything is no use to it: a fake that
    /// answered the archive to the document read would test nothing about resolution. Keyed on the
    /// exact URL, which makes the URLs themselves part of what the cases assert.
    pub(crate) struct ScriptedDownloader {
        routes: std::collections::HashMap<String, Vec<u8>>,
        asked: std::sync::Mutex<Vec<String>>,
    }

    impl ScriptedDownloader {
        fn new(routes: Vec<(String, Vec<u8>)>) -> Arc<Self> {
            Arc::new(Self {
                routes: routes.into_iter().collect(),
                asked: std::sync::Mutex::new(Vec::new()),
            })
        }

        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl Downloader for ScriptedDownloader {
        async fn fetch(&self, url: &str, max_bytes: usize) -> std::io::Result<Vec<u8>> {
            self.asked.lock().unwrap().push(url.to_string());
            let Some(body) = self.routes.get(url) else {
                // The shape `DaemonHttpTransport::download` reports a 404 with, so a case asserting
                // on the sentence is asserting on the real one.
                return Err(std::io::Error::other(format!("{url} answered HTTP 404")));
            };
            if body.len() > max_bytes {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "too large",
                ));
            }
            Ok(body.clone())
        }
    }

    /// `http://registry.test` -- a base with no trailing slash, which is the shape the client's
    /// `normalizeBase` hands over.
    const REGISTRY: &str = "http://registry.test";

    fn version_document_url(plugin_id: &str, version: &str) -> String {
        format!("{REGISTRY}{REGISTRY_ROUTE_PREFIX}/plugins/{plugin_id}/versions/{version}")
    }

    fn download_route(plugin_id: &str, version: &str, platform: &str) -> String {
        format!("{REGISTRY_ROUTE_PREFIX}/plugins/{plugin_id}/versions/{version}/download?platform={platform}")
    }

    /// §4.3's version document for the fixture package, with the assets a case wants.
    ///
    /// `(platform, sha256, url)` per asset, spelled out rather than derived, so a case can publish a
    /// digest that is deliberately wrong.
    fn version_document(
        plugin_id: &str,
        version: &str,
        assets: &[(&str, String, String)],
    ) -> Vec<u8> {
        let mut manifest = fixture_manifest();
        manifest["id"] = serde_json::json!(plugin_id);
        manifest["version"] = serde_json::json!(version);
        serde_json::json!({
            "id": plugin_id,
            "version": version,
            "manifest": manifest,
            "assets": assets.iter().map(|(platform, sha256, url)| serde_json::json!({
                "platform": platform, "sha256": sha256, "sizeBytes": 1, "url": url,
            })).collect::<Vec<_>>(),
            "yanked": false,
            "publishedAt": "2026-09-08T00:00:00Z",
        })
        .to_string()
        .into_bytes()
    }

    /// The registry source for the fixture at 1.0.0.
    fn registry_source() -> InstallSource {
        InstallSource::Registry {
            registry: REGISTRY.to_string(),
            plugin_id: "hello-frame".to_string(),
            version: "1.0.0".to_string(),
        }
    }

    /// A registry install: two requests, the digest the registry published, and the provenance the
    /// record keeps.
    ///
    /// Both assets are offered -- this platform's and `any` -- carrying **different archives**, so
    /// the assertion that the platform-specific one was taken cannot pass by accident. The `any`
    /// archive is a different version of the same package, which is the only difference an installed
    /// tree can be read back for.
    #[tokio::test]
    async fn a_registry_source_resolves_downloads_verifies_the_digest_and_records_its_provenance() {
        let Some((state, shared)) = shared_for("install-registry") else {
            return;
        };
        let mine = tar_gz(&files(None, &[]));
        let generic = hello_frame_version_tgz("9.9.9");
        let platform = current_platform();
        let downloader = ScriptedDownloader::new(vec![
            (
                version_document_url("hello-frame", "1.0.0"),
                version_document(
                    "hello-frame",
                    "1.0.0",
                    &[
                        (
                            "any",
                            crate::node_runtime::sha256_hex(&generic),
                            download_route("hello-frame", "1.0.0", "any"),
                        ),
                        (
                            platform.as_str(),
                            crate::node_runtime::sha256_hex(&mine),
                            download_route("hello-frame", "1.0.0", &platform),
                        ),
                    ],
                ),
            ),
            (
                format!(
                    "{REGISTRY}{}",
                    download_route("hello-frame", "1.0.0", "any")
                ),
                generic,
            ),
            (
                format!(
                    "{REGISTRY}{}",
                    download_route("hello-frame", "1.0.0", &platform)
                ),
                mine.clone(),
            ),
        ]);
        let deps = install_deps(
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            &state,
            MAX_ARCHIVE_BYTES,
        );

        let outcome = shared
            .install(registry_source(), &deps)
            .await
            .expect("installed");

        assert_eq!(
            outcome,
            InstallOutcome {
                plugin_id: "hello-frame".into(),
                version: "1.0.0".into(),
                replaced: None,
                permissions_changed: false,
                added_permissions: None,
                question: None
            }
        );
        // `assert_installed` insists on 1.0.0, so taking the `any` asset (9.9.9) fails here.
        assert_installed(&state, &shared, "registry", Some(REGISTRY));
        let record = paths::read_installed_plugins(&state)
            .plugins
            .remove("hello-frame")
            .expect("recorded");
        assert_eq!(
            record.sha256.as_deref(),
            Some(crate::node_runtime::sha256_hex(&mine).as_str())
        );
        assert_eq!(
            downloader.asked(),
            [
                version_document_url("hello-frame", "1.0.0"),
                format!(
                    "{REGISTRY}{}",
                    download_route("hello-frame", "1.0.0", &platform)
                ),
            ],
            "the version document, then this platform's asset -- and nothing else"
        );
    }

    /// No build for this platform: the `any` asset is what an install falls back to, and the
    /// **daemon** is what falls back. The registry's own `download` route answers 404 for a platform
    /// it has no asset for rather than substituting one.
    #[tokio::test]
    async fn a_registry_version_with_only_an_any_asset_falls_back_to_it() {
        let Some((state, shared)) = shared_for("install-registry-any") else {
            return;
        };
        let archive = tar_gz(&files(None, &[]));
        let downloader = ScriptedDownloader::new(vec![
            (
                version_document_url("hello-frame", "1.0.0"),
                version_document(
                    "hello-frame",
                    "1.0.0",
                    &[(
                        "any",
                        crate::node_runtime::sha256_hex(&archive),
                        download_route("hello-frame", "1.0.0", "any"),
                    )],
                ),
            ),
            (
                format!(
                    "{REGISTRY}{}",
                    download_route("hello-frame", "1.0.0", "any")
                ),
                archive,
            ),
        ]);
        let deps = install_deps(downloader as Arc<dyn Downloader>, &state, MAX_ARCHIVE_BYTES);

        shared
            .install(registry_source(), &deps)
            .await
            .expect("installed from the any asset");

        assert_installed(&state, &shared, "registry", Some(REGISTRY));
    }

    /// **The digest is the whole of the trust.** A registry says what the bytes are; an object store
    /// serves them, with its own credentials and its own blast radius. Without this check a
    /// compromised bucket runs code with the daemon's authority, so the refusal has to leave
    /// *nothing* -- no package directory, no `installed.json` row, no staging directory, no enable
    /// bit.
    ///
    /// The mismatch is a real archive under a wrong digest rather than junk, so the only thing that
    /// can refuse it is the comparison: the bytes would otherwise unpack, validate and install.
    #[tokio::test]
    async fn a_registry_archive_that_does_not_match_the_published_digest_installs_nothing() {
        let Some((state, shared)) = shared_for("install-registry-digest") else {
            return;
        };
        let archive = tar_gz(&files(None, &[]));
        let lie = "0".repeat(64);
        let downloader = ScriptedDownloader::new(vec![
            (
                version_document_url("hello-frame", "1.0.0"),
                version_document(
                    "hello-frame",
                    "1.0.0",
                    &[(
                        "any",
                        lie.clone(),
                        download_route("hello-frame", "1.0.0", "any"),
                    )],
                ),
            ),
            (
                format!(
                    "{REGISTRY}{}",
                    download_route("hello-frame", "1.0.0", "any")
                ),
                archive.clone(),
            ),
        ]);
        let deps = install_deps(downloader as Arc<dyn Downloader>, &state, MAX_ARCHIVE_BYTES);
        let before = world(&state, &shared);

        let refused = shared
            .install(registry_source(), &deps)
            .await
            .expect_err("the digest disagreed");

        assert!(
            refused.contains("hello-frame") && refused.contains("sha256"),
            "{refused}"
        );
        assert!(
            refused.contains(&crate::node_runtime::sha256_hex(&archive)),
            "it says what arrived: {refused}"
        );
        assert!(
            !refused.contains(&state.display().to_string()),
            "no daemon path in it: {refused}"
        );
        assert!(
            !paths::plugin_package_dir(&state, "hello-frame", "1.0.0").exists(),
            "no package directory"
        );
        assert!(
            !paths::read_installed_plugins(&state)
                .plugins
                .contains_key("hello-frame"),
            "and no installed.json row"
        );
        assert_eq!(staging_left(&state), Vec::<String>::new());
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "and nothing was enabled"
        );
        assert_eq!(world(&state, &shared), before, "nothing changed at all");
    }

    /// A version the registry does not have: refused by name, and nothing was downloaded.
    #[tokio::test]
    async fn a_registry_that_answers_404_refuses_by_name() {
        let Some((state, shared)) = shared_for("install-registry-404") else {
            return;
        };
        // Nothing is served, so the document read is the 404.
        let downloader = ScriptedDownloader::new(Vec::new());
        let deps = install_deps(
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            &state,
            MAX_ARCHIVE_BYTES,
        );
        let before = world(&state, &shared);

        let refused = shared
            .install(registry_source(), &deps)
            .await
            .expect_err("no such version");

        assert!(
            refused.contains("hello-frame") && refused.contains("1.0.0"),
            "{refused}"
        );
        assert!(
            refused.contains("404"),
            "the refusal keeps what the registry said: {refused}"
        );
        assert_eq!(
            downloader.asked(),
            [version_document_url("hello-frame", "1.0.0")],
            "it stopped there"
        );
        assert_eq!(world(&state, &shared), before);
    }

    /// **The client is not the only thing that can be wrong.** A registry that answers a document
    /// about a different plugin, or a different version, is refused -- rather than trusted to be
    /// honest about the archive it would then serve. Every field the document repeats is checked:
    /// its own `id` and `version`, and the ones inside the manifest it carries.
    #[tokio::test]
    async fn a_registry_that_answers_about_another_id_or_version_is_refused() {
        let archive = tar_gz(&files(None, &[]));
        let digest = crate::node_runtime::sha256_hex(&archive);
        let route = download_route("hello-frame", "1.0.0", "any");
        // Each case: what the document claims, and the manifest's own two fields.
        let cases: Vec<(&str, serde_json::Value)> = vec![
            (
                "document-id",
                serde_json::json!({ "id": "other-plugin", "version": "1.0.0", "mid": "hello-frame", "mversion": "1.0.0" }),
            ),
            (
                "document-version",
                serde_json::json!({ "id": "hello-frame", "version": "2.0.0", "mid": "hello-frame", "mversion": "1.0.0" }),
            ),
            (
                "manifest-id",
                serde_json::json!({ "id": "hello-frame", "version": "1.0.0", "mid": "other-plugin", "mversion": "1.0.0" }),
            ),
            (
                "manifest-version",
                serde_json::json!({ "id": "hello-frame", "version": "1.0.0", "mid": "hello-frame", "mversion": "2.0.0" }),
            ),
        ];
        for (case, claim) in cases {
            let Some((state, shared)) = shared_for(&format!("install-registry-{case}")) else {
                return;
            };
            let mut manifest = fixture_manifest();
            manifest["id"] = claim["mid"].clone();
            manifest["version"] = claim["mversion"].clone();
            let document = serde_json::json!({
                "id": claim["id"], "version": claim["version"], "manifest": manifest,
                "assets": [{ "platform": "any", "sha256": digest, "sizeBytes": 1, "url": route }],
                "yanked": false, "publishedAt": "2026-09-08T00:00:00Z",
            });
            let downloader = ScriptedDownloader::new(vec![
                (
                    version_document_url("hello-frame", "1.0.0"),
                    document.to_string().into_bytes(),
                ),
                (format!("{REGISTRY}{route}"), archive.clone()),
            ]);
            let deps = install_deps(
                Arc::clone(&downloader) as Arc<dyn Downloader>,
                &state,
                MAX_ARCHIVE_BYTES,
            );
            let before = world(&state, &shared);

            let refused = shared
                .install(registry_source(), &deps)
                .await
                .expect_err(case);

            assert!(
                refused.contains("hello-frame") && refused.contains("1.0.0"),
                "{case}: {refused}"
            );
            assert!(refused.contains("asked for"), "{case}: {refused}");
            assert_eq!(
                downloader.asked(),
                [version_document_url("hello-frame", "1.0.0")],
                "{case}: the archive was never fetched"
            );
            assert_eq!(world(&state, &shared), before, "{case}: nothing changed");
        }
    }

    /// An honest document over a **different archive** is refused too, and nothing is published.
    ///
    /// The document names `hello-frame 1.0.0` and publishes the digest of what it really serves, so
    /// neither the document check nor the digest check can catch this -- the digest agrees, because
    /// the registry is telling the truth about bytes that are the wrong package. What refuses it is
    /// the comparison against the **archive's own manifest** after staging, and without that this
    /// install would land some other plugin under the id the caller asked for.
    #[tokio::test]
    async fn a_registry_that_serves_a_different_package_than_it_described_publishes_nothing() {
        let Some((state, shared)) = shared_for("install-registry-swapped") else {
            return;
        };
        let other = hello_frame_version_tgz("9.9.9");
        let route = download_route("hello-frame", "1.0.0", "any");
        let downloader = ScriptedDownloader::new(vec![
            (
                version_document_url("hello-frame", "1.0.0"),
                version_document(
                    "hello-frame",
                    "1.0.0",
                    &[(
                        "any",
                        crate::node_runtime::sha256_hex(&other),
                        route.clone(),
                    )],
                ),
            ),
            (format!("{REGISTRY}{route}"), other),
        ]);
        let deps = install_deps(downloader as Arc<dyn Downloader>, &state, MAX_ARCHIVE_BYTES);
        let before = world(&state, &shared);

        let refused = shared
            .install(registry_source(), &deps)
            .await
            .expect_err("the archive is another version");

        assert!(
            refused.contains("9.9.9") && refused.contains("1.0.0"),
            "{refused}"
        );
        assert!(refused.contains("asked for"), "{refused}");
        assert!(
            !paths::plugins_dir(&state).join("hello-frame").exists(),
            "nothing was published"
        );
        assert_eq!(staging_left(&state), Vec::<String>::new());
        assert_eq!(world(&state, &shared), before);
    }

    /// A version with no asset for this machine and no `any` either: refused by name, naming the
    /// platform, before anything is downloaded.
    #[tokio::test]
    async fn a_registry_version_with_no_asset_for_this_platform_is_refused() {
        let Some((state, shared)) = shared_for("install-registry-platform") else {
            return;
        };
        // A platform that is in the grammar and is not this machine's, whichever machine this is.
        let elsewhere = if current_platform() == "linux-arm64" {
            "darwin-x64"
        } else {
            "linux-arm64"
        };
        let downloader = ScriptedDownloader::new(vec![(
            version_document_url("hello-frame", "1.0.0"),
            version_document(
                "hello-frame",
                "1.0.0",
                &[(
                    elsewhere,
                    "a".repeat(64),
                    download_route("hello-frame", "1.0.0", elsewhere),
                )],
            ),
        )]);
        let deps = install_deps(
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            &state,
            MAX_ARCHIVE_BYTES,
        );
        let before = world(&state, &shared);

        let refused = shared
            .install(registry_source(), &deps)
            .await
            .expect_err("no asset here");

        assert!(
            refused.contains("hello-frame") && refused.contains(&current_platform()),
            "{refused}"
        );
        assert_eq!(downloader.asked().len(), 1, "nothing was downloaded");
        assert_eq!(world(&state, &shared), before);
    }

    /// The two remote-controlled strings in the whole flow -- the base URL and the asset link -- and
    /// what each of them is allowed to be.
    ///
    /// The link matters more than it looks: it arrives inside a JSON document from a server, and a
    /// daemon that followed an *absolute* one would let a registry point this process at any origin
    /// it liked, including one only this machine can reach. Requiring the route prefix keeps the
    /// fetch on the registry the person configured; the `302` that route answers is what is allowed
    /// to leave, and the digest check is what makes that safe.
    #[test]
    fn a_registry_base_and_an_asset_link_are_each_held_to_a_shape() {
        for good in [
            "http://h",
            "https://h",
            "https://h:8792",
            "https://h/prefix",
            "https://h/prefix/",
        ] {
            assert!(registry_base(good).is_ok(), "{good}");
        }
        assert_eq!(
            registry_base("https://h/prefix/").expect("base"),
            "https://h/prefix"
        );
        assert_eq!(registry_base(" https://h ").expect("base"), "https://h");
        for bad in [
            "",
            "h",
            "ftp://h",
            "file:///etc",
            "https://",
            "https://h?x=1",
            "https://h#f",
            "https://h/../x",
            "http://h /x",
        ] {
            assert!(registry_base(bad).is_err(), "{bad}");
        }

        // **A credential in the base is refused, and the refusal does not repeat it.** Found by an
        // independent review: the base is interpolated into every refusal below, and those travel
        // to whoever asked -- over a relay, someone who never typed the URL.
        let refused = registry_base("https://user:hunter2@h/prefix").expect_err("userinfo");
        assert!(
            !refused.contains("hunter2"),
            "the refusal carries the password: {refused}"
        );
        assert!(
            refused.contains("https://h/prefix"),
            "and says which URL it was about: {refused}"
        );

        let base = "https://h";
        assert_eq!(
            registry_download_url(
                base,
                "/registry/v1/plugins/p/versions/1.0.0/download?platform=any"
            ),
            Some(
                "https://h/registry/v1/plugins/p/versions/1.0.0/download?platform=any".to_string()
            )
        );
        for bad in [
            "https://evil.test/x.tgz",
            "//evil.test/x.tgz",
            "/x.tgz",
            "/registry/v1",
            "/registry/v1/../../x",
            "/registry/v1/a b",
            "/registry/v1\\x",
            "registry/v1/x",
        ] {
            assert!(registry_download_url(base, bad).is_none(), "{bad}");
        }
    }

    /// A digest is checked for *shape* before it is compared, so a registry answering nothing usable
    /// is a different diagnosis from one answering the wrong thing.
    #[test]
    fn a_published_digest_has_to_be_sixty_four_hex_digits() {
        assert!(is_sha256_hex(&"a".repeat(64)));
        assert!(is_sha256_hex(&"A0".repeat(32)));
        for bad in [
            "",
            "unknown",
            &"a".repeat(63),
            &"a".repeat(65),
            &"g".repeat(64),
        ] {
            assert!(!is_sha256_hex(bad), "{bad}");
        }
    }

    /// A manifest-only copy of a built-in provider cannot be installed over it, while a native
    /// package carrying its `bin/cadre-provider-claude` binary installs and shadows the bundled copy.
    #[tokio::test]
    async fn a_built_in_provider_requires_a_native_binary_to_install() {
        let Some((state, shared)) = shared_for("install-builtin-provider") else {
            return;
        };
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        // Legacy manifest-only (daemon runtime) is refused before staging.
        let legacy_src = tempfile::tempdir().expect("tempdir");
        let mut legacy: serde_json::Value =
            serde_json::from_str(crate::plugins::builtin_providers::MANIFESTS[0].1)
                .expect("manifest");
        legacy["contributions"][0]["provider"]["drivers"][0]["runtime"] = "daemon".into();
        legacy["contributions"][0]["provider"]["drivers"][0]
            .as_object_mut()
            .unwrap()
            .remove("entry");
        std::fs::write(legacy_src.path().join("manifest.json"), legacy.to_string())
            .expect("manifest");
        let before = world(&state, &shared);
        let refused = shared
            .install(InstallSource::Path(legacy_src.path().to_path_buf()), &deps)
            .await
            .expect_err("a manifest-only built-in provider");
        assert!(
            refused.contains("canonical native session driver binary under bin/"),
            "{refused}"
        );
        assert_eq!(world(&state, &shared), before);

        // Native package with its worker binary under `bin/` installs cleanly and shadows bundled.
        let native_src = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(native_src.path().join("bin")).expect("bin dir");
        let native_manifest = crate::plugins::builtin_providers::MANIFESTS[0]
            .1
            .replace("\"1.0.0\",\n  \"engines\"", "\"2.0.0\",\n  \"engines\"");
        std::fs::write(native_src.path().join("manifest.json"), native_manifest).expect("manifest");
        let bin = crate::plugins::packages::native_driver_path(
            native_src.path(),
            "bin/cadre-provider-claude",
        );
        std::fs::write(bin, b"native-worker-2.0.0").expect("bin");
        let outcome = shared
            .install(InstallSource::Path(native_src.path().to_path_buf()), &deps)
            .await
            .expect("native provider package installs");
        assert_eq!(outcome.plugin_id, "cadre.claude");
        assert_eq!(outcome.version, "2.0.0");
    }

    /// `None` without plugins/ (#740): see `test_support::plugins_checkout`.
    fn shared_for(name: &str) -> Option<(PathBuf, Arc<PluginsShared>)> {
        let (state, roots) = fixture(name)?;
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        Some((state, Arc::new(PluginsShared::with_roots(roots, manager))))
    }

    /// Deps with one cap standing for both, which is what every case that does not care about the
    /// distinction wants. [`install_deps_with`] is for the one that does.
    pub(crate) fn install_deps(
        downloader: Arc<dyn Downloader>,
        state: &Path,
        cap: u64,
    ) -> InstallDeps {
        install_deps_with(downloader, state, cap, cap)
    }

    pub(crate) fn install_deps_with(
        downloader: Arc<dyn Downloader>,
        state: &Path,
        archive_cap: u64,
        unpacked_cap: u64,
    ) -> InstallDeps {
        install_deps_parts(
            downloader,
            state,
            archive_cap,
            unpacked_cap,
            Arc::new(record_installed),
        )
    }

    /// The same, with the index writer chosen by the caller: how the one case that needs an
    /// unwritable `installed.json` gets one. See [`IndexWriter`].
    pub(crate) fn install_deps_parts(
        downloader: Arc<dyn Downloader>,
        state: &Path,
        archive_cap: u64,
        unpacked_cap: u64,
        write_index: IndexWriter,
    ) -> InstallDeps {
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let node_runtime = Arc::new(NodeRuntimeStore::with_parts(
            state,
            Arc::new(NoNode),
            Arc::new(NoNode),
            None,
            Arc::new(Vec::new),
        ));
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
            max_archive_bytes: archive_cap,
            max_unpacked_bytes: unpacked_cap,
            write_index,
        }
    }

    /// A temp directory of its own, for the archives a `path` install reads.
    pub(crate) fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadred-install-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Everything a refused install must leave exactly as it was: the index file, what the plugins
    /// root holds (so a staging directory shows up), and the roster.
    ///
    /// The roster as a line per package rather than the `Roster` itself, so a failure prints the
    /// difference instead of seven whole manifests.
    fn world(
        state: &Path,
        shared: &PluginsShared,
    ) -> (Option<String>, BTreeSet<String>, Vec<String>) {
        let index = std::fs::read_to_string(paths::installed_plugins_index_path(state)).ok();
        let entries = std::fs::read_dir(paths::plugins_dir(state))
            .map(|dir| {
                dir.flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        let roster = shared.roster();
        let mut summary: Vec<String> = roster
            .packages
            .values()
            .map(|package| {
                format!(
                    "{} {} ({})",
                    package.manifest.id, package.manifest.version, package.installed.source
                )
            })
            .collect();
        summary.extend(
            roster
                .broken
                .iter()
                .map(|entry| format!("broken: {}", entry.reason)),
        );
        (index, entries, summary)
    }

    /// The version directories under `plugins/<id>/`.
    fn versions_on_disk(state: &Path, plugin_id: &str) -> Vec<String> {
        let mut found: Vec<String> = std::fs::read_dir(paths::plugins_dir(state).join(plugin_id))
            .map(|dir| {
                dir.flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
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
        assert!(
            dir.join("manifest.json").is_file(),
            "the manifest landed in the package directory"
        );
        assert!(
            dir.join("frame").join("hello-frame.editor.html").is_file(),
            "and the frame document beside it"
        );
        assert!(
            dir.join("icon.svg").is_file(),
            "and the icon the loader probes for"
        );

        let record = paths::read_installed_plugins(state)
            .plugins
            .remove("hello-frame")
            .expect("recorded");
        assert_eq!(
            (record.version.as_str(), record.source.as_str()),
            ("1.0.0", source)
        );
        assert_eq!(record.platform, current_platform());
        assert_eq!(record.url.as_deref(), url, "the recorded URL");
        assert!(
            cadre_daemon_support::timestamps::parse_rfc3339(&record.installed_at).is_some(),
            "installedAt is a timestamp: {}",
            record.installed_at
        );

        assert!(
            crate::plugins::is_enabled(state, "hello-frame"),
            "an installed plugin is switched on"
        );
        assert_eq!(
            staging_left(state),
            Vec::<String>::new(),
            "no staging directory is left behind"
        );
        let roster = shared.roster();
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
        assert_eq!(roster.packages["hello-frame"].manifest.version, "1.0.0");
        assert!(
            shared.installing().is_empty(),
            "nothing is installing once the install returned"
        );
    }

    #[tokio::test]
    async fn a_tgz_on_this_machine_is_unpacked_recorded_enabled_and_in_the_roster() {
        let Some((state, shared)) = shared_for("install-tgz") else {
            return;
        };
        let archive = scratch("tgz").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        let outcome = shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect("installed");

        assert_eq!(
            outcome,
            InstallOutcome {
                plugin_id: "hello-frame".into(),
                version: "1.0.0".into(),
                replaced: None,
                permissions_changed: false,
                added_permissions: None,
                question: None
            }
        );
        assert_installed(&state, &shared, "path", None);
    }

    #[tokio::test]
    async fn a_zip_installs_the_same_way_and_a_directory_is_copied_rather_than_moved() {
        let Some((state, shared)) = shared_for("install-zip") else {
            return;
        };
        let archive = scratch("zip").join("hello-frame-1.0.0.zip");
        std::fs::write(&archive, zip_bytes(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect("installed from a zip");
        assert_installed(&state, &shared, "path", None);

        // And an unpacked directory: the caller's build tree, which must still be there afterwards.
        let Some((state, shared)) = shared_for("install-directory") else {
            return;
        };
        let from_directory =
            install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(fixture_package()), &from_directory)
            .await
            .expect("installed from a directory");
        assert_installed(&state, &shared, "path", None);
        assert!(
            fixture_package().join("manifest.json").is_file(),
            "the source directory was copied, not consumed"
        );
    }

    /// The recorded URL is scrubbed: `installed.json` is a file a person pastes into a bug report,
    /// and a signed URL's query and a private registry's `user:password@` are credentials.
    #[tokio::test]
    async fn a_url_install_records_the_url_without_its_userinfo_or_query() {
        let Some((state, shared)) = shared_for("install-url") else {
            return;
        };
        let downloader = FakeDownloader::new(tar_gz(&files(None, &[])));
        let deps = install_deps(
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            &state,
            MAX_ARCHIVE_BYTES,
        );
        let url = "https://user:pw@h/p.tgz?sig=1";

        shared
            .install(InstallSource::Url(url.to_string()), &deps)
            .await
            .expect("installed");

        assert_eq!(
            downloader.asked(),
            [url],
            "the full URL is what was fetched"
        );
        assert_installed(&state, &shared, "url", Some("https://h/p.tgz"));
        let record = paths::read_installed_plugins(&state)
            .plugins
            .remove("hello-frame")
            .unwrap();
        assert_eq!(
            record.sha256,
            Some(crate::node_runtime::sha256_hex(&tar_gz(&files(None, &[]))))
        );
        let raw = std::fs::read_to_string(paths::installed_plugins_index_path(&state)).unwrap();
        assert!(
            !raw.contains("pw") && !raw.contains("sig=1"),
            "no credential reaches the index: {raw}"
        );
    }

    #[tokio::test]
    async fn installing_a_newer_version_replaces_the_record_and_removes_the_old_directory() {
        let Some((state, shared)) = shared_for("install-upgrade") else {
            return;
        };
        let dir = scratch("upgrade");
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(None, &[]))).unwrap();
        let mut newer = fixture_manifest();
        newer["version"] = serde_json::json!("1.1.0");
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&newer), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        let upgraded = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        assert_eq!(upgraded.replaced.as_deref(), Some("1.0.0"));
        assert_eq!(
            versions_on_disk(&state, "hello-frame"),
            ["1.1.0"],
            "exactly one version stays on disk"
        );
        assert_eq!(
            paths::read_installed_plugins(&state).plugins["hello-frame"].version,
            "1.1.0"
        );
        assert_eq!(
            shared.roster().packages["hello-frame"].manifest.version,
            "1.1.0"
        );
        assert_eq!(staging_left(&state), Vec::<String>::new());
    }

    // ---------------------------------------------------------------------------------------
    // The widening rule (spec 2026-09-30 §5.3)
    // ---------------------------------------------------------------------------------------

    /// The comparison on its own, exhaustively -- every case the rule has to get right, before any
    /// of them is exercised through a real install.
    ///
    /// The cases that matter and are easy to get wrong: **case** (a permission is a fixed string,
    /// and the comparison is a string one, so a value differing only in case is a *different*
    /// permission rather than the same one); **ordering** (the sets are compared as sets, never as
    /// sequences, so a manifest that reorders its `permissions` array must not re-raise); **an
    /// unknown string** (a value a newer daemon wrote into the index, which must participate rather
    /// than vanish into a subset); and the **downgrade** (the incoming version declares *fewer*,
    /// which under this reading re-raises -- see the function's doc for why).
    #[test]
    fn the_widening_rule_compares_sets_and_not_sequences() {
        let set = |names: &[&str]| names.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        // --- A first install: nothing to compare, so nothing to raise. ---
        assert_eq!(
            permissions_wide_enough_to_raise_the_screen(&set(&["network"]), &set(&["network"])),
            (false, Vec::new()),
            "a first install is the ordinary screen, and this rule adds no second one"
        );

        // --- The same set, in a different order: not a change. ---
        // The case a sequence comparison gets wrong.
        assert_eq!(
            permissions_wide_enough_to_raise_the_screen(
                &set(&["network", "data:git"]),
                &set(&["data:git", "network"])
            ),
            (false, Vec::new()),
            "reordering is not a change"
        );

        // --- Duplicates on either side must not read as a change. ---
        assert_eq!(
            permissions_wide_enough_to_raise_the_screen(
                &set(&["network", "network"]),
                &set(&["network"])
            ),
            (false, Vec::new()),
            "a duplicate is not a second permission, either way round"
        );

        // --- An addition: THE case the rule was written for. ---
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network"]),
            &set(&["network", "data:sessions"]),
        );
        assert!(changed, "an added permission re-raises the screen");
        assert_eq!(
            added,
            set(&["data:sessions"]),
            "and names exactly the delta"
        );

        // --- Several additions: the delta is exactly the new ones, not the whole set. ---
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "storage"]),
            &set(&["network", "storage", "panel", "data:git"]),
        );
        assert!(changed);
        assert_eq!(
            added,
            set(&["panel", "data:git"]),
            "the list is the delta, never the incoming set"
        );

        // --- A removal: the reading this implements, and the one the spec states twice. ---
        // §5.3's rule proper (`A ⊄ B`) would not raise here; §5.3's withdrawal paragraph says it
        // does. This implements the second -- see `permissions_wide_enough_to_raise_the_screen`.
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "data:sessions"]),
            &set(&["network"]),
        );
        assert!(
            changed,
            "a withdrawal re-raises: the declaration the person saw is not the one in force"
        );
        assert_eq!(
            added,
            Vec::<String>::new(),
            "nothing was added, so the screen lists nothing -- the boolean is what it reads"
        );

        // --- A swap: one out, one in. The delta is the addition only. ---
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "storage"]),
            &set(&["network", "data:git"]),
        );
        assert!(changed);
        assert_eq!(added, set(&["data:git"]));

        // --- Case is significant, because a permission is a fixed string and not a word. ---
        // `"NETWORK"` is not `"network"`: it is a value the enum has no member for, so it reads as
        // an addition rather than as the same permission spelled differently. That is the safe
        // direction -- a typo widens and is shown rather than silently matching.
        let (changed, added) =
            permissions_wide_enough_to_raise_the_screen(&set(&["network"]), &set(&["NETWORK"]));
        assert!(changed, "case is not folded");
        assert_eq!(added, set(&["NETWORK"]));

        // --- An unknown permission already in the index participates in the set. ---
        // Written by a newer daemon, kept by this one because the index holds strings. It must not
        // vanish: a subset check that dropped it would report the state as unchanged when the
        // incoming build has quietly stopped declaring something this one cannot name.
        assert_eq!(
            permissions_wide_enough_to_raise_the_screen(
                &set(&["network", "telemetry"]),
                &set(&["network", "telemetry"])
            ),
            (false, Vec::new()),
            "an unknown value in both sets is not a change"
        );
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network"]),
            &set(&["network", "telemetry"]),
        );
        assert!(changed, "an unknown value that is new still re-raises");
        assert_eq!(added, set(&["telemetry"]));
        let (changed, _) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "telemetry"]),
            &set(&["network"]),
        );
        assert!(
            changed,
            "and one that is dropped is a withdrawal like any other"
        );

        // --- A downgrade that adds a permission: still an addition. ---
        // Version numbers are irrelevant to this rule. A "downgrade" is an install like any other;
        // what matters is the declaration, and this asserts that nothing here reads the version.
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "storage", "panel"]),
            &set(&["network", "data:files"]),
        );
        assert!(changed);
        assert_eq!(added, set(&["data:files"]));

        // --- A full set replaced by a signed subset: a withdrawal, so it raises. ---
        let (changed, added) = permissions_wide_enough_to_raise_the_screen(
            &set(&["network", "storage"]),
            &set(&["network"]),
        );
        assert!(changed);
        assert_eq!(added, Vec::<String>::new());
    }

    /// **An update that adds a permission re-raises the screen and leaves the plugin disabled on
    /// the machine until the person answers.** The headline case of §5.3, end to end through a real
    /// install.
    ///
    /// The enable bit is the half that matters and the half a "do not enable it" implementation
    /// would pass by accident on a fresh install and fail on an update: this starts from an
    /// **enabled** v1, so the bit is already `true` when the widening install lands, and the
    /// assertion is that it was turned *off*.
    #[tokio::test]
    async fn an_update_that_adds_a_permission_leaves_the_plugin_disabled_until_it_is_answered() {
        let Some((state, shared)) = shared_for("install-widening") else {
            return;
        };
        let dir = scratch("widening");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["network", "data:sessions", "data:git"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        let first = shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        assert!(
            !first.permissions_changed,
            "a first install compares against nothing and does not raise"
        );
        assert_eq!(
            first.added_permissions, None,
            "a first install reports no delta, not an empty set"
        );
        assert!(
            crate::plugins::is_enabled(&state, "hello-frame"),
            "an ordinary install leaves the plugin on"
        );

        let widened = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        assert!(
            widened.permissions_changed,
            "adding data:sessions and data:git re-raises the screen"
        );
        assert_eq!(
            widened.added_permissions,
            Some(vec!["data:sessions".to_string(), "data:git".to_string()]),
            "and the list is exactly what was added, in the order the manifest declares it"
        );
        assert_eq!(widened.replaced.as_deref(), Some("1.0.0"));
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "**the plugin is left disabled on the machine until the person answers** -- and the bit \
             had to be cleared, not merely left unset: v1 was enabled"
        );
        // The package itself landed: this is a disabled plugin, not a refused install.
        assert_eq!(
            shared.roster().packages["hello-frame"].manifest.version,
            "1.1.0"
        );

        // Answering enables it. That is an ordinary `machine.plugins.setEnabled`, and this is the
        // assertion that the rule left the daemon able to serve one.
        paths::set_plugin_enabled(&state, "hello-frame", true).unwrap();
        assert!(
            crate::plugins::is_enabled(&state, "hello-frame"),
            "answering turns it on"
        );
    }

    /// **An update with the same or fewer permissions does not re-raise it, and leaves the plugin
    /// running.** The "same" half: a subset that is the whole set.
    #[tokio::test]
    async fn an_update_that_does_not_change_the_declaration_is_an_ordinary_install() {
        let Some((state, shared)) = shared_for("install-no-widening") else {
            return;
        };
        let dir = scratch("no-widening");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network", "data:sessions", "data:git"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        // Same set, listed in another order -- the sequence-vs-set case, through a real install.
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["data:git", "network", "data:sessions"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        let same = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        assert!(
            !same.permissions_changed,
            "the same set in another order is the same declaration"
        );
        assert_eq!(
            same.added_permissions, None,
            "nothing moved, so no delta is claimed"
        );
        assert!(
            crate::plugins::is_enabled(&state, "hello-frame"),
            "an upgrade that changed nothing stays on -- no second screen, no disable"
        );
    }

    /// A **first** install is unaffected by the rule whatever it declares: there is no installed
    /// version to compare against, so the ordinary install screen is the whole answer.
    #[tokio::test]
    async fn a_first_install_raises_nothing_whatever_it_declares() {
        let Some((state, shared)) = shared_for("install-first") else {
            return;
        };
        let dir = scratch("first");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network", "data:sessions", "data:files"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        let first = shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");

        assert!(!first.permissions_changed);
        assert_eq!(
            first.added_permissions, None,
            "a first install reports no delta, not an empty set"
        );
        assert!(
            crate::plugins::is_enabled(&state, "hello-frame"),
            "a first install is enabled the way it always was"
        );
    }

    /// **The declaration is recorded in the index**, which is what makes the *next* install able to
    /// compare at all -- the version directory it would otherwise have read has been deleted.
    #[tokio::test]
    async fn an_install_records_the_declaration_it_installed() {
        let Some((state, shared)) = shared_for("install-records-permissions") else {
            return;
        };
        let dir = scratch("records-permissions");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network", "data:git"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("installed");

        let record = paths::read_installed_plugins(&state)
            .plugins
            .remove("hello-frame")
            .unwrap();
        assert_eq!(
            record.permissions,
            Some(vec!["network".to_string(), "data:git".to_string()]),
            "the declaration is recorded as the wire strings a manifest uses"
        );
    }

    /// A **withdrawal** re-raises and leaves the plugin disabled -- and, because nothing enforces a
    /// permission, takes nothing away.
    ///
    /// The second half is worth a test rather than only a paragraph: an install that drops
    /// `data:sessions` must leave the daemon able to serve that plugin a session read the moment it
    /// is re-enabled, because §5.3 is explicit that the declaration is a disclosure and not a gate.
    /// What the removal costs is a re-confirmation, not a capability.
    #[tokio::test]
    async fn a_withdrawal_re_raises_the_screen_and_revokes_nothing() {
        let Some((state, shared)) = shared_for("install-withdrawal") else {
            return;
        };
        let dir = scratch("withdrawal");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network", "data:sessions"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["network"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        let withdrawn = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        assert!(
            withdrawn.permissions_changed,
            "the declaration changed, so the screen is raised so the person re-reads it"
        );
        assert_eq!(
            withdrawn.added_permissions,
            Some(Vec::<String>::new()),
            "nothing was added, and the reply says so rather than inventing a delta"
        );
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "and the plugin is left disabled until the person answers"
        );

        // Nothing was revoked: the package is on disk, loads, and the roster reports its *new*
        // declaration. A re-enable is all that stands between it and running again.
        assert_eq!(
            shared.roster().packages["hello-frame"]
                .manifest
                .permissions
                .len(),
            1
        );
        paths::set_plugin_enabled(&state, "hello-frame", true).unwrap();
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **A reinstall of the version that raised the question does not answer it.**
    ///
    /// Found by an independent review of this change, and demonstrated before it was fixed: the
    /// comparison alone compares the *recorded* declaration against the incoming one, and a widening
    /// install records the incoming declaration the moment it lands. So reinstalling that same
    /// version compared two identical sets, computed "nothing changed", and enabled the plugin --
    /// answering, for the person, the question the first install had just asked. The plugin was live
    /// with permissions nobody had been shown.
    ///
    /// The fix is the recorded pending flag, and this is the case that fails without it. Falsify:
    /// drop the `|| awaiting` in `PluginsShared::install` and this goes red.
    #[tokio::test]
    async fn a_reinstall_of_the_widened_version_does_not_answer_the_question() {
        let Some((state, shared)) = shared_for("install-reinstall-no-answer") else {
            return;
        };
        let dir = scratch("reinstall-no-answer");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["network", "data:sessions"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        let widened = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");
        assert!(widened.permissions_changed);
        assert!(!crate::plugins::is_enabled(&state, "hello-frame"));

        // **Nobody answered.** Reinstall the very same widened version.
        let again = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0 again");

        assert!(
            again.permissions_changed,
            "the question is still open, so the screen is raised again"
        );
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "**and the plugin is still off** -- a reinstall is not an answer"
        );
        assert_eq!(
            again.added_permissions,
            None,
            "there is no new delta against the version that raised the question, and the boolean is \
             what the screen reads"
        );
    }

    /// **Answering is what clears the pending state**, in either direction -- and once answered, the
    /// same install is an ordinary one again.
    ///
    /// This is the other half of the fix: without `answer_plugin_permission` the flag would stay set
    /// forever, and every later reinstall of that package would raise a screen for a question the
    /// person had already dealt with.
    ///
    /// Both answers are exercised, because §5.3 leaves both available: "turn it on" enables the
    /// plugin, and "leave it off" leaves it off -- and *both* end the waiting, which is the part a
    /// naive implementation gets wrong by only clearing the flag when the answer is yes.
    #[tokio::test]
    async fn answering_clears_the_pending_state_either_way() {
        for (accept, expected_enabled) in [(true, true), (false, false)] {
            let Some((state, shared)) = shared_for(&format!("install-answer-{accept}")) else {
                return;
            };
            let dir = scratch(&format!("answer-{accept}"));
            let mut v1 = fixture_manifest();
            v1["permissions"] = serde_json::json!(["network"]);
            std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
            let mut v11 = fixture_manifest();
            v11["version"] = serde_json::json!("1.1.0");
            v11["permissions"] = serde_json::json!(["network", "data:sessions"]);
            std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
            let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

            shared
                .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
                .await
                .expect("1.0.0");
            shared
                .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
                .await
                .expect("1.1.0");
            assert!(shared.permission_answer_outstanding("hello-frame"));

            // The person answers. **A bare toggle is refused while a question is open** -- that is
            // the finding-1 rule: an ordinary Enable from a stale window must not resolve a
            // declaration it never showed -- so the answer names the question the install reported.
            let question = shared
                .awaiting_permission_answer("hello-frame")
                .flatten()
                .expect("a question is open");
            let store = crate::plugins::PluginsStore::already_migrated(shared.roots().clone());
            store
                .set_enabled_answering("hello-frame", accept, Some(&question.id))
                .unwrap_or_else(|err| panic!("answer {accept}: {err}"));

            assert!(
                !shared.permission_answer_outstanding("hello-frame"),
                "answer {accept}: the question is settled"
            );
            assert_eq!(
                crate::plugins::is_enabled(&state, "hello-frame"),
                expected_enabled,
                "answer {accept}: the bit is what the person chose"
            );

            // And a reinstall of the same declaration is now an ordinary install.
            let after = shared
                .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
                .await
                .expect("1.1.0 again");
            assert!(
                !after.permissions_changed,
                "answer {accept}: nothing changed and nothing is pending, so no screen"
            );
        }
    }

    /// **A disabled plugin survives a *failed* answer write as disabled**, which is the direction
    /// §5.3 requires when the write cannot go through.
    ///
    /// Found by an independent review of an earlier form of this change, where the disable was a
    /// trailing best-effort write: it ran after the package directory, the index and the roster had
    /// all moved, so a failure (or a crash before it) left the **new** declaration live with only a
    /// line on the log to show for it. The write moved ahead of the rename, where `?` aborts with
    /// nothing exposed and the `Publishing` guard puts the displaced copy back.
    ///
    /// Falsify: move the `mark_awaiting_permission_answer` call back below the index write and let it
    /// fail -- the package then lands and the plugin is on.
    #[tokio::test]
    async fn a_failed_disable_write_installs_nothing_rather_than_installing_it_enabled() {
        let Some((state, shared)) = shared_for("install-disable-refused") else {
            return;
        };
        let dir = scratch("disable-refused");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["network", "data:sessions"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));

        // Make the state directory unwritable to the *pending* write alone. The cleanest seam is the
        // file itself: a directory where `plugins.json` should be makes every read-modify-write fail,
        // and `mark_awaiting_permission_answer` is the first one this install attempts.
        let plugins_json = paths::plugins_path(&state);
        std::fs::remove_file(&plugins_json).unwrap();
        std::fs::create_dir(&plugins_json).unwrap();

        let refused = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await;
        std::fs::remove_dir(&plugins_json).unwrap();

        assert!(
            refused.is_err(),
            "the install is refused rather than landing with the new declaration live"
        );
        assert_eq!(
            versions_on_disk(&state, "hello-frame"),
            ["1.0.0"],
            "and nothing of the new version was exposed"
        );
    }

    /// Install `manifest` from a fresh archive in `dir`, named `name`.
    async fn install_manifest(
        shared: &Arc<PluginsShared>,
        deps: &InstallDeps,
        dir: &Path,
        name: &str,
        manifest: &serde_json::Value,
    ) -> InstallOutcome {
        let archive = dir.join(format!("{name}.tgz"));
        std::fs::write(&archive, tar_gz(&files(Some(manifest), &[]))).unwrap();
        shared
            .install(InstallSource::Path(archive), deps)
            .await
            .unwrap_or_else(|err| panic!("{name}: {err}"))
    }

    fn manifest_with(version: &str, permissions: &[&str]) -> serde_json::Value {
        let mut manifest = fixture_manifest();
        manifest["version"] = serde_json::json!(version);
        manifest["permissions"] = serde_json::json!(permissions);
        manifest
    }

    /// **An answer to a question that has since been replaced is refused, not honoured.**
    ///
    /// An install can land while the re-raised screen is up, and the answer must not enable a
    /// declaration the person never saw. The answer echoes the id the install reported; any later
    /// install that raises a question mints a new one, so the old id no longer names the open
    /// question. The refusal is a sentence rather than a silent drop.
    #[tokio::test]
    async fn an_answer_to_a_replaced_question_is_refused() {
        let Some((state, shared)) = shared_for("install-stale-answer") else {
            return;
        };
        let dir = scratch("stale-answer");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        let shown = install_manifest(
            &shared,
            &deps,
            &dir,
            "v2",
            &manifest_with("2.0.0", &["network", "data:sessions"]),
        )
        .await;
        let shown_question = shown
            .question
            .expect("the widening install raised a question");
        // Another window installs again before the first answer arrives.
        let newer = install_manifest(
            &shared,
            &deps,
            &dir,
            "v3",
            &manifest_with("3.0.0", &["network", "data:sessions", "data:git"]),
        )
        .await;
        assert_ne!(newer.question.as_deref(), Some(shown_question.as_str()));

        let store = crate::plugins::PluginsStore::already_migrated(shared.roots().clone());
        let refused = store
            .set_enabled_answering("hello-frame", true, Some(&shown_question))
            .expect_err("an answer to a replaced question is refused");
        assert!(
            refused
                .to_string()
                .contains("has changed since that screen was shown"),
            "{refused}"
        );
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "nothing was enabled by it"
        );
        assert!(
            shared.permission_answer_outstanding("hello-frame"),
            "and the open question was not settled either"
        );

        // The answer to the question on file goes through.
        store
            .set_enabled_answering("hello-frame", true, newer.question.as_deref())
            .expect("the current question's answer is accepted");
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));
        assert!(!shared.permission_answer_outstanding("hello-frame"));
    }

    /// **The version round trip an independent review constructed does not let an old answer through.**
    ///
    /// Show a question for v2 declaring A; install v3 declaring B; install a *different* v2 declaring
    /// C. Every version- or declaration-based check defeats itself here: the version matches again,
    /// and the record the answer would be compared against was rewritten by the last install. The
    /// question id does not come back.
    #[tokio::test]
    async fn a_version_round_trip_does_not_revive_an_old_answer() {
        let Some((state, shared)) = shared_for("install-round-trip") else {
            return;
        };
        let dir = scratch("round-trip");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        let shown = install_manifest(
            &shared,
            &deps,
            &dir,
            "v2-a",
            &manifest_with("2.0.0", &["network", "data:sessions"]),
        )
        .await;
        install_manifest(
            &shared,
            &deps,
            &dir,
            "v3-b",
            &manifest_with("3.0.0", &["network", "data:git"]),
        )
        .await;
        let back = install_manifest(
            &shared,
            &deps,
            &dir,
            "v2-c",
            &manifest_with("2.0.0", &["network", "data:files"]),
        )
        .await;
        assert!(back.permissions_changed);

        let store = crate::plugins::PluginsStore::already_migrated(shared.roots().clone());
        store
            .set_enabled_answering("hello-frame", true, shown.question.as_deref())
            .expect_err("the v2/A answer does not apply to v2/C");
        assert!(!crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **A substitute archive reusing the version is installable, and raises its own question.**
    ///
    /// The earlier fix refused it outright while a question was open, which an independent review
    /// noted could wedge a person behind a question they no longer cared about. With question ids it
    /// does not need to: the substitute installs, mints a new question, and the old answer is spent on
    /// nothing. The delta is reported against what the person was *asked about*, so it names exactly
    /// the permission they have not seen.
    #[tokio::test]
    async fn the_same_version_with_a_different_declaration_raises_its_own_question() {
        let Some((state, shared)) = shared_for("install-same-version-different-decl") else {
            return;
        };
        let dir = scratch("same-version-different-decl");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        let shown = install_manifest(
            &shared,
            &deps,
            &dir,
            "wide",
            &manifest_with("1.1.0", &["network", "data:sessions"]),
        )
        .await;
        let swapped = install_manifest(
            &shared,
            &deps,
            &dir,
            "swapped",
            &manifest_with("1.1.0", &["network", "data:files"]),
        )
        .await;

        assert!(swapped.permissions_changed);
        assert_eq!(
            swapped.added_permissions,
            Some(vec!["data:files".to_string()]),
            "the delta is against the question, not the record"
        );
        assert_ne!(
            swapped.question, shown.question,
            "a new question, so the old answer cannot apply"
        );
        let store = crate::plugins::PluginsStore::already_migrated(shared.roots().clone());
        store
            .set_enabled_answering("hello-frame", true, shown.question.as_deref())
            .expect_err("the answer about data:sessions is not an answer about data:files");
        assert!(!crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **A different pending version with the same permissions is not a removal.** The delta is
    /// computed against what was asked, and nothing moved, so the screen gets `None` (neutral), not
    /// `Some([])` (removal) — found by an independent review.
    #[tokio::test]
    async fn an_unchanged_declaration_under_a_new_version_is_not_a_removal() {
        let Some((state, shared)) = shared_for("install-same-perms-new-version") else {
            return;
        };
        let dir = scratch("same-perms-new-version");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        install_manifest(
            &shared,
            &deps,
            &dir,
            "v2",
            &manifest_with("2.0.0", &["network", "data:sessions"]),
        )
        .await;
        let v3 = install_manifest(
            &shared,
            &deps,
            &dir,
            "v3",
            &manifest_with("3.0.0", &["network", "data:sessions"]),
        )
        .await;

        assert!(v3.permissions_changed, "the question is still open");
        assert_eq!(
            v3.added_permissions, None,
            "and nothing moved relative to it, so no direction is claimed"
        );
        assert!(!crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **An unrecorded declaration is "cannot tell", reported as `None`**, never `Some([])` — which
    /// would claim a removal of permissions nobody knows the previous set of. Found by an independent
    /// review.
    #[tokio::test]
    async fn an_unrecorded_declaration_reports_no_direction() {
        let Some((state, shared)) = shared_for("install-unrecorded-no-direction") else {
            return;
        };
        let dir = scratch("unrecorded-no-direction");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        paths::update_installed_plugins(&state, |index| {
            index.plugins.get_mut("hello-frame").unwrap().permissions = None;
            true
        })
        .unwrap();
        let upgraded = install_manifest(
            &shared,
            &deps,
            &dir,
            "v2",
            &manifest_with("2.0.0", &["network", "data:sessions"]),
        )
        .await;

        assert!(upgraded.permissions_changed);
        assert_eq!(upgraded.added_permissions, None);
        assert!(!crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **An ordinary install on a machine whose `plugins.json` is readable does not raise a screen.**
    ///
    /// The regression this guards is the shape of `awaiting_permission_answer`'s return: an
    /// `Option<Option<AwaitingAnswer>>` where the *outer* `None` is "the file could not be read" and
    /// the inner is "nothing outstanding for this plugin". Reading the whole thing with `is_some()`
    /// made every install on every machine raise — the state file is readable everywhere — and the
    /// wider tests did not catch it because they all asserted the *raising* cases. Found by an
    /// independent review pointing at a sequence, and reproduced here as the plainest case there is.
    #[tokio::test]
    async fn an_ordinary_install_raises_nothing_on_a_machine_with_a_readable_state_file() {
        let Some((state, shared)) = shared_for("install-ordinary-no-raise") else {
            return;
        };
        let dir = scratch("ordinary-no-raise");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        // The state file now exists (the install wrote the enable bit), and nothing is outstanding.
        assert!(paths::plugins_path(&state).is_file());
        let second = install_manifest(
            &shared,
            &deps,
            &dir,
            "v1b",
            &manifest_with("1.1.0", &["network"]),
        )
        .await;

        assert!(
            !second.permissions_changed,
            "the declaration is the same, so no screen and no question"
        );
        assert_eq!(second.question, None);
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **A question left by an uninstalled package is retired, not inherited.** After the uninstall,
    /// a different package under the same id installs as a first install (no screen, enabled), and
    /// its *next* reinstall is an ordinary one — the stale question does not reattach. Found by an
    /// independent review: the earlier form left the stale flag in place for the new package.
    #[tokio::test]
    async fn a_question_from_an_uninstalled_package_is_not_inherited() {
        let Some((state, shared)) = shared_for("install-orphan-question") else {
            return;
        };
        let dir = scratch("orphan-question");
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        install_manifest(
            &shared,
            &deps,
            &dir,
            "v1",
            &manifest_with("1.0.0", &["network"]),
        )
        .await;
        install_manifest(
            &shared,
            &deps,
            &dir,
            "v2",
            &manifest_with("2.0.0", &["network", "data:sessions"]),
        )
        .await;
        shared
            .uninstall(UninstallTarget::Id("hello-frame".into()))
            .await
            .expect("uninstalled");

        let fresh = install_manifest(
            &shared,
            &deps,
            &dir,
            "other-v2",
            &manifest_with("2.0.0", &["network", "data:git"]),
        )
        .await;
        assert!(!fresh.permissions_changed, "a first install of the id");
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));
        let again = install_manifest(
            &shared,
            &deps,
            &dir,
            "other-v2-again",
            &manifest_with("2.0.0", &["network", "data:git"]),
        )
        .await;
        assert!(
            !again.permissions_changed,
            "and the old question did not reattach to it"
        );
        assert!(crate::plugins::is_enabled(&state, "hello-frame"));
    }

    /// **A package whose declaration this build cannot establish raises the screen** — the fix for
    /// a bypass an independent review found in the first version of this test.
    ///
    /// The original read `previous == None` as "a first install, nothing to compare", and asserted
    /// that such an install enables the plugin. That is right for a *genuinely absent* package and
    /// wrong for a **present** one whose record predates the field: an upgrade could add
    /// `data:sessions` and the plugin would run with it, unasked. The two cases are now told apart by
    /// asking the package's presence separately from its declaration.
    ///
    /// The side effect is deliberate and worth naming: a machine that upgrades from a build which
    /// never wrote declarations re-raises the screen **once** for every package it updates, and
    /// answering records the declaration, after which its upgrades are ordinary again.
    #[tokio::test]
    async fn a_present_package_with_no_recorded_declaration_raises_the_screen() {
        let Some((state, shared)) = shared_for("install-unrecorded") else {
            return;
        };
        let dir = scratch("unrecorded");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let mut v11 = fixture_manifest();
        v11["version"] = serde_json::json!("1.1.0");
        v11["permissions"] = serde_json::json!(["network", "data:sessions"]);
        std::fs::write(dir.join("v11.tgz"), tar_gz(&files(Some(&v11), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        // Rewrite the index the way an older daemon would have: the record is there, the declaration
        // is not.
        paths::update_installed_plugins(&state, |index| {
            index.plugins.get_mut("hello-frame").unwrap().permissions = None;
            true
        })
        .unwrap();

        let upgraded = shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        assert!(
            upgraded.permissions_changed,
            "a present package whose declaration cannot be established is a change, not a first install"
        );
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "so the plugin is left off until somebody answers -- the bypass this test used to assert"
        );
    }

    /// A **genuinely first** install still raises nothing, which is the case the test above is easy
    /// to over-correct into. No package, nothing to compare, so the ordinary install screen is the
    /// whole exchange.
    #[tokio::test]
    async fn a_first_install_is_still_ordinary() {
        let Some((state, shared)) = shared_for("install-first-ordinary") else {
            return;
        };
        let dir = scratch("first-ordinary");
        let mut v1 = fixture_manifest();
        v1["permissions"] = serde_json::json!(["network", "data:sessions"]);
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(Some(&v1), &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        let first = shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");

        assert!(!first.permissions_changed, "nothing to compare against");
        assert!(
            crate::plugins::is_enabled(&state, "hello-frame"),
            "and no second screen for a package that was not there"
        );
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
        let Some((state, shared)) = shared_for("install-node-service") else {
            return;
        };
        let dir = scratch("node-service");
        let mut with_service = fixture_manifest();
        with_service["contributions"]
            .as_array_mut()
            .unwrap()
            .push(node_service_contribution());
        std::fs::write(
            dir.join("v1.tgz"),
            tar_gz(&node_service_files(&with_service)),
        )
        .unwrap();
        let mut newer = with_service.clone();
        newer["version"] = serde_json::json!("1.1.0");
        std::fs::write(dir.join("v11.tgz"), tar_gz(&node_service_files(&newer))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);

        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect("1.0.0");
        let first = shared
            .service("hello-frame")
            .expect("a node service gets a generic router on install");
        assert_eq!(first.generation(), 0, "nothing has stopped it");

        shared
            .install(InstallSource::Path(dir.join("v11.tgz")), &deps)
            .await
            .expect("1.1.0");

        let second = shared
            .service("hello-frame")
            .expect("still routed after the upgrade");
        assert!(
            !Arc::ptr_eq(&first, &second),
            "the upgrade swapped the router rather than keeping the stale one"
        );
        assert_eq!(first.generation(), 1, "and settled the one it displaced");
        assert_eq!(
            shared
                .service_entry("hello-frame")
                .expect("an entry")
                .script,
            paths::plugin_package_dir(&state, "hello-frame", "1.1.0")
                .join("service")
                .join("service.mjs"),
            "and what the router launches is the version on disk"
        );
    }

    /// A package with no service at all is installed without a router: the registry answers a
    /// `plugin.call` for it as a plugin this machine cannot run, which is what it is.
    #[tokio::test]
    async fn a_package_with_no_service_is_installed_without_a_router() {
        let Some((state, shared)) = shared_for("install-no-service") else {
            return;
        };
        let archive = scratch("no-service").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect("installed");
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
                (
                    "missing-file.tgz",
                    tar_gz(&files(None, &[frame])),
                    MAX_ARCHIVE_BYTES,
                    frame,
                )
            },
            (
                "engine.tgz",
                tar_gz(&files(Some(&wrong_engine), &[])),
                MAX_ARCHIVE_BYTES,
                ">=99.0.0",
            ),
            (
                "daemon-service.tgz",
                tar_gz(&files(Some(&daemon_service), &[])),
                MAX_ARCHIVE_BYTES,
                "hello-frame",
            ),
            (
                "bad-id.tgz",
                tar_gz(&files(Some(&wrong_id), &[])),
                MAX_ARCHIVE_BYTES,
                "Hello_Frame",
            ),
            // A small cap rather than a 64 MiB fixture: the cap is a parameter for this reason.
            ("too-large.tgz", tar_gz(&files(None, &[])), 64, "64 bytes"),
            // Bytes that are neither format, under a name that claims neither: refused before any
            // decoder sees them.
            (
                "junk.bin",
                b"this is not an archive".to_vec(),
                MAX_ARCHIVE_BYTES,
                "neither a .tar.gz nor a .zip",
            ),
            // And the same bytes under a name that *does* claim one: `detect` believes the bytes over
            // the name, has nothing to go on, falls back to the extension, and the decoder refuses it.
            (
                "mislabelled.tgz",
                b"this is not an archive".to_vec(),
                MAX_ARCHIVE_BYTES,
                "could not read the archive",
            ),
        ];
        for (case, bytes, cap, names) in archives {
            let Some((state, shared)) = shared_for(&format!("refuse-{case}")) else {
                return;
            };
            let path = dir.join(case);
            std::fs::write(&path, &bytes).unwrap();
            let deps = install_deps(FakeDownloader::new(Vec::new()), &state, cap);
            let before = world(&state, &shared);

            let refused = shared
                .install(InstallSource::Path(path), &deps)
                .await
                .expect_err(case);

            assert!(
                refused.contains(names),
                "{case}: the refusal names what was wrong: {refused}"
            );
            assert!(
                !refused.contains(&state.display().to_string()),
                "{case}: no daemon path in it: {refused}"
            );
            assert_eq!(world(&state, &shared), before, "{case}: nothing changed");
            assert!(
                !crate::plugins::is_enabled(&state, "hello-frame"),
                "{case}: nothing was enabled"
            );
        }

        // A path that is not there at all, and a registry source whose base URL is not one.
        let Some((state, shared)) = shared_for("refuse-missing-path") else {
            return;
        };
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        let before = world(&state, &shared);
        let absent = dir.join("no-such-package.tgz");
        let refused = shared
            .install(InstallSource::Path(absent.clone()), &deps)
            .await
            .expect_err("absent");
        assert!(
            refused.contains(&absent.display().to_string()),
            "the refusal echoes the path asked for: {refused}"
        );
        let registry = shared
            .install(
                InstallSource::Registry {
                    registry: "ftp://registry.example".into(),
                    plugin_id: "hello-frame".into(),
                    version: "1.0.0".into(),
                },
                &deps,
            )
            .await
            .expect_err("not an http registry");
        assert!(
            registry.contains("registry.example"),
            "the refusal echoes the URL asked for: {registry}"
        );
        assert_eq!(
            world(&state, &shared),
            before,
            "neither refusal changed anything"
        );
    }

    /// **A failed index write leaves the world as it was**, for the reinstall that used to break it.
    ///
    /// A same-version reinstall displaces the copy on disk. When the `installed.json` write then
    /// fails, the record that survives is the *old* one -- so the old directory has to be the one
    /// that survives too. The code this replaces removed the new directory and stopped there, which
    /// left the old record naming a directory that was gone: the roster reported the plugin broken
    /// from then on, and the Store could not clear it, since a `directory` uninstall refuses exactly
    /// the directories the index names.
    ///
    /// Injected rather than provoked, because the trigger is a disk or a permission refusing a write
    /// ([`IndexWriter`]). Asserted as a property -- the whole world before against the whole world
    /// after, plus the *contents* of the package directory, since a restore that put back an empty
    /// directory would satisfy every listing.
    #[tokio::test]
    async fn a_failed_index_write_leaves_the_installed_copy_and_its_record_exactly_as_they_were() {
        let Some((state, shared)) = shared_for("install-index-write-fails") else {
            return;
        };
        let dir = scratch("index-write-fails");
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(None, &[]))).unwrap();
        let ok = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &ok)
            .await
            .expect("the first install");

        let installed = paths::plugin_package_dir(&state, "hello-frame", "1.0.0");
        // A file the reinstall's own archive does not carry, so "the old directory came back" is
        // distinguishable from "the new one was left in place".
        std::fs::write(installed.join("only-in-the-old-copy.txt"), b"kept").unwrap();
        let before = world(&state, &shared);

        // The same version again, against an index that refuses to be written.
        let refusing: IndexWriter = Arc::new(|_, _, _| Err("no space left on device".to_string()));
        let broken_index = install_deps_parts(
            FakeDownloader::new(Vec::new()),
            &state,
            MAX_ARCHIVE_BYTES,
            MAX_ARCHIVE_BYTES,
            refusing,
        );
        let refused = shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &broken_index)
            .await
            .expect_err("the index write failed");

        assert!(
            refused.contains("hello-frame") && refused.contains("no space left"),
            "{refused}"
        );
        assert!(
            !refused.contains(&state.display().to_string()),
            "no daemon path in it: {refused}"
        );
        assert_eq!(
            world(&state, &shared),
            before,
            "the index, the disk and the roster are as they were"
        );
        assert!(
            installed.join("only-in-the-old-copy.txt").is_file(),
            "the copy that was installed came back"
        );
        assert!(
            installed.join("manifest.json").is_file(),
            "with its own files, not an empty directory"
        );
        assert_eq!(
            versions_on_disk(&state, "hello-frame"),
            ["1.0.0"],
            "and no second version was left"
        );
        assert_eq!(staging_left(&state), Vec::<String>::new());
        assert!(
            std::fs::read_dir(paths::plugins_dir(&state))
                .unwrap()
                .flatten()
                .all(|entry| !entry.file_name().to_string_lossy().starts_with(".replaced")),
            "and nothing is held aside"
        );
        // The roster still serves it, which is the whole point of restoring rather than removing.
        assert!(
            shared.roster().broken.is_empty(),
            "{:?}",
            shared.roster().broken
        );
        assert_eq!(
            shared.roster().packages["hello-frame"].manifest.version,
            "1.0.0"
        );
    }

    /// A **first** install whose index write fails leaves nothing -- the other state the property
    /// admits, reached when there was no copy to put back.
    #[tokio::test]
    async fn a_failed_index_write_with_nothing_to_restore_leaves_no_package_directory() {
        let Some((state, shared)) = shared_for("install-index-write-fails-first") else {
            return;
        };
        let dir = scratch("index-write-fails-first");
        std::fs::write(dir.join("v1.tgz"), tar_gz(&files(None, &[]))).unwrap();
        let before = world(&state, &shared);
        let refusing: IndexWriter = Arc::new(|_, _, _| Err("access is denied".to_string()));
        let deps = install_deps_parts(
            FakeDownloader::new(Vec::new()),
            &state,
            MAX_ARCHIVE_BYTES,
            MAX_ARCHIVE_BYTES,
            refusing,
        );

        let refused = shared
            .install(InstallSource::Path(dir.join("v1.tgz")), &deps)
            .await
            .expect_err("refused");

        assert!(refused.contains("hello-frame"), "{refused}");
        assert!(
            !paths::plugin_package_dir(&state, "hello-frame", "1.0.0").exists(),
            "no package was left"
        );
        assert_eq!(world(&state, &shared), before, "nothing changed at all");
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "and nothing was enabled"
        );
    }

    /// The archive cap and the unpacked cap are **two** numbers, and each one refuses on its own.
    ///
    /// They were one number, and the number was the archive's -- so the tree an archive became was
    /// held to a *compressed* size, four times tighter than [`super::unpack::MAX_UNPACKED_BYTES`] says it
    /// should be, and 64 MiB rather than the 256 MiB spec §2.2 sets and §4.3 makes the registry's
    /// publish limit. A daemon capping below what the registry accepts lets a plugin be published and
    /// then not installed.
    ///
    /// Each half of the assertion falsifies a different thing: the first that the archive cap still
    /// binds, the second that the *unpacked* cap does -- collapse the two back into one and the
    /// second install succeeds, because the bytes on the wire were tiny either way.
    #[tokio::test]
    async fn the_archive_cap_and_the_unpacked_cap_are_separate_and_both_refuse() {
        let dir = scratch("two-caps");
        let archive = dir.join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let unpacked: u64 = fixture_files()
            .iter()
            .map(|(_, bytes)| bytes.len() as u64)
            .sum();
        let compressed = std::fs::metadata(&archive).unwrap().len();
        assert!(
            compressed < unpacked,
            "the fixture has to compress for this test to say anything"
        );

        // Room to unpack, none to download: refused for the archive's own size.
        let Some((state, shared)) = shared_for("two-caps-archive") else {
            return;
        };
        let deps = install_deps_with(
            FakeDownloader::new(Vec::new()),
            &state,
            compressed - 1,
            MAX_ARCHIVE_BYTES,
        );
        let refused = shared
            .install(InstallSource::Path(archive.clone()), &deps)
            .await
            .expect_err("archive cap");
        assert!(
            refused.contains(&format!("{} bytes", compressed - 1)),
            "{refused}"
        );

        // Room to download, none to unpack: refused for what it *becomes*, which is the half a
        // single shared cap could never express.
        let Some((state, shared)) = shared_for("two-caps-unpacked") else {
            return;
        };
        let deps = install_deps_with(
            FakeDownloader::new(Vec::new()),
            &state,
            MAX_ARCHIVE_BYTES,
            unpacked - 1,
        );
        let before = world(&state, &shared);
        let refused = shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect_err("unpacked cap");
        assert!(
            refused.contains(&format!("{} bytes", unpacked - 1)),
            "{refused}"
        );
        assert_eq!(world(&state, &shared), before, "and it left nothing behind");
        assert_eq!(staging_left(&state), Vec::<String>::new());
    }

    /// The archive cap is the registry's publish limit, and the unpacked cap is not below it.
    ///
    /// Pinned rather than left to drift: spec §4.3 lets the registry accept 256 MiB, so a daemon
    /// under that number refuses a package the official registry served -- a failure a person can do
    /// nothing about and nothing in between would report.
    #[test]
    fn the_archive_cap_matches_what_the_registry_will_publish() {
        assert_eq!(
            MAX_ARCHIVE_BYTES,
            256 * 1024 * 1024,
            "spec 4.3's publish limit"
        );
        const {
            assert!(
                unpack::MAX_UNPACKED_BYTES >= MAX_ARCHIVE_BYTES,
                "an archive that fits must be allowed to unpack"
            )
        };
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
        let Some((state, shared)) = shared_for("install-coalesce") else {
            return;
        };
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let downloader =
            FakeDownloader::gated(tar_gz(&files(None, &[])), Arc::clone(&gate), started);
        let deps = Arc::new(install_deps(
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            &state,
            MAX_ARCHIVE_BYTES,
        ));
        let url = "https://h/p.tgz".to_string();

        let held = gate.lock().await;
        let first = tokio::spawn({
            let (shared, deps, url) = (Arc::clone(&shared), Arc::clone(&deps), url.clone());
            async move { shared.install(InstallSource::Url(url), &deps).await }
        });
        starts
            .recv()
            .await
            .expect("the first install reached the downloader");
        assert!(
            shared.installing().is_empty(),
            "a URL install has no id to report until its manifest is read"
        );

        let second = tokio::spawn({
            let (shared, deps, url) = (Arc::clone(&shared), Arc::clone(&deps), url.clone());
            async move { shared.install(InstallSource::Url(url), &deps).await }
        });
        drop(held);

        let first = first.await.unwrap().expect("the first install");
        let second = second.await.unwrap().expect("the second install");
        assert_eq!(first.version, "1.0.0");
        assert_eq!(
            (second.version.as_str(), second.replaced.as_deref()),
            ("1.0.0", Some("1.0.0"))
        );
        assert_eq!(
            downloader.most_in_flight.load(Ordering::SeqCst),
            1,
            "the second install waited for the first rather than fetching beside it"
        );
        assert_eq!(downloader.asked().len(), 2, "and then did its own work");
        assert_eq!(versions_on_disk(&state, "hello-frame"), ["1.0.0"]);
        assert_eq!(staging_left(&state), Vec::<String>::new());
        assert!(
            shared.installing().is_empty(),
            "and nothing is installing afterwards"
        );
    }

    /// A directory symlink, or `None` on a platform (or an account) that cannot plant one.
    ///
    /// Windows needs `SeCreateSymbolicLinkPrivilege`, which a normal account does not have: the call
    /// fails with raw OS error 1314, whose `ErrorKind` is `Uncategorized` -- **not**
    /// `PermissionDenied` -- so it cannot be matched on and the only honest thing is to try it.
    fn plant_directory_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_dir(target, link) {
                Ok(()) => Ok(()),
                // A **junction** is the unprivileged way to plant a directory reparse point on
                // Windows, and `canonicalize` resolves one exactly as it resolves a symlink -- so the
                // escape this case exists for is reachable here after all, without the privilege.
                Err(err) => {
                    use std::os::windows::process::CommandExt as _;
                    let mut mklink = cadre_process::command("cmd");
                    mklink.args(["/c", "mklink", "/J"]).arg(link).arg(target);
                    // `CREATE_NO_WINDOW`, the rule `tests/no_console_flash.rs` holds every spawn in
                    // this tree to: a test has no more business flashing a console than the daemon.
                    mklink.creation_flags(0x0800_0000);
                    let made = mklink.output().map_err(|_| err)?;
                    if made.status.success() && link.exists() {
                        Ok(())
                    } else {
                        Err(std::io::Error::other(format!(
                            "neither a symlink ({}) nor a junction ({}) could be planted",
                            std::os::windows::fs::symlink_dir(target, link).unwrap_err(),
                            String::from_utf8_lossy(&made.stderr).trim()
                        )))
                    }
                }
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link)
        }
        #[cfg(not(any(windows, unix)))]
        {
            Err(std::io::Error::other("no symlinks on this platform"))
        }
    }

    /// Uninstalling what was installed: the router goes, the bit goes, the record goes, the files go.
    ///
    /// The router first and by name (`detach_service`), because a package that is gone has nothing to
    /// route to -- and its supervisor's child would otherwise go on answering out of a directory that
    /// no longer exists until it idled out.
    #[tokio::test]
    async fn uninstalling_an_installed_package_removes_its_router_bit_record_and_files() {
        let Some((state, shared)) = shared_for("uninstall-installed") else {
            return;
        };
        let dir = scratch("uninstall-installed");
        let mut with_service = fixture_manifest();
        with_service["contributions"]
            .as_array_mut()
            .unwrap()
            .push(node_service_contribution());
        std::fs::write(
            dir.join("p.tgz"),
            tar_gz(&node_service_files(&with_service)),
        )
        .unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(dir.join("p.tgz")), &deps)
            .await
            .expect("installed");
        let router = shared.service("hello-frame").expect("routed");

        shared
            .uninstall(UninstallTarget::Id("hello-frame".into()))
            .await
            .expect("uninstalled");

        assert!(
            shared.service("hello-frame").is_none(),
            "the router is gone"
        );
        assert_eq!(router.generation(), 1, "and was settled off on the way out");
        assert!(
            !paths::plugins_dir(&state).join("hello-frame").exists(),
            "and every version directory with it"
        );
        assert!(
            !paths::read_installed_plugins(&state)
                .plugins
                .contains_key("hello-frame"),
            "installed.json no longer holds it"
        );
        assert!(
            !crate::plugins::is_enabled(&state, "hello-frame"),
            "and the enable bit is cleared"
        );
        let roster = shared.roster();
        assert!(
            !roster.packages.contains_key("hello-frame"),
            "the roster no longer lists it"
        );
        assert!(
            roster.broken.is_empty(),
            "and nothing is left behind to report: {:?}",
            roster.broken
        );
    }

    /// A **bundled** package is not the daemon's to delete: uninstall clears its enable bit and stops
    /// there. The files belong to the app's own install tree, and the plugin has to come back the
    /// moment it is switched on again -- deleting them would break the next enable and, on the desktop,
    /// vandalise the application bundle.
    #[tokio::test]
    async fn uninstalling_a_bundled_package_only_turns_it_off_and_leaves_its_files_alone() {
        let Some((state, shared)) = shared_for("uninstall-bundled") else {
            return;
        };
        let bundled = shared.roots().bundled.clone().expect("a bundled root");
        paths::set_plugin_enabled(&state, "cadre.desktop-pet", true).unwrap();

        shared
            .uninstall(UninstallTarget::Id("cadre.desktop-pet".into()))
            .await
            .expect("switched off");

        assert!(
            !crate::plugins::is_enabled(&state, "cadre.desktop-pet"),
            "the enable bit is cleared"
        );
        assert!(
            bundled
                .join("cadre.desktop-pet")
                .join("manifest.json")
                .is_file(),
            "the package directory is untouched"
        );
        let roster = shared.roster();
        assert!(
            roster.packages.contains_key("cadre.desktop-pet"),
            "and the roster still lists it, disabled"
        );
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
    }

    /// By directory: how a package too broken to read an id out of is removed, and the two ways that
    /// is refused.
    ///
    /// The grammar (`PluginPackageDirectory`, re-checked here) stops `..` and an absolute path. It
    /// cannot stop a **symlink**, whose segments are as plain as any other's -- that is what the
    /// canonical containment check is for, and it is the check a reviewer should try deleting.
    #[tokio::test]
    async fn uninstalling_by_directory_removes_a_planted_package_and_refuses_anything_outside_the_root(
    ) {
        let Some((state, shared)) = shared_for("uninstall-directory") else {
            return;
        };
        // An orphan: a directory under the plugins root that `installed.json` does not name, which is
        // exactly what the roster reports as broken and what this target exists to clear.
        let planted = paths::plugin_package_dir(&state, "hello-frame", "1.0.0");
        std::fs::create_dir_all(planted.join("frame")).unwrap();
        for (name, contents) in files(None, &[]) {
            let path = name
                .split('/')
                .fold(planted.clone(), |path, segment| path.join(segment));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, contents).unwrap();
        }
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

        shared
            .uninstall(UninstallTarget::Directory("hello-frame/1.0.0".into()))
            .await
            .expect("removed");
        assert!(!planted.exists());
        assert!(shared.roster().broken.is_empty());

        // A directory that is not there: refused by name, and the refusal carries no absolute path.
        let before = world(&state, &shared);
        let absent = shared
            .uninstall(UninstallTarget::Directory("hello-frame/9.9.9".into()))
            .await
            .expect_err("nothing to remove");
        assert!(absent.contains("hello-frame/9.9.9"), "{absent}");
        assert!(
            !absent.contains(&state.display().to_string()),
            "no daemon path in it: {absent}"
        );
        assert_eq!(world(&state, &shared), before, "nothing was removed");

        // A traversal, which the wire grammar refuses and this refuses again: the daemon is not the
        // only caller of its own API, and this one joins the string onto a path it then deletes.
        let outside = scratch("uninstall-outside");
        std::fs::write(outside.join("secret.txt"), "not the daemon's").unwrap();
        for escape in ["../../secret.txt", "/etc", "a/../../b", "C:/Windows"] {
            let refused = shared
                .uninstall(UninstallTarget::Directory(escape.into()))
                .await
                .expect_err(escape);
            assert!(
                refused.contains("plugins root") || refused.contains("not a package directory"),
                "{escape}: {refused}"
            );
            assert_eq!(
                world(&state, &shared),
                before,
                "{escape}: nothing was removed"
            );
        }
        assert!(outside.join("secret.txt").is_file());

        // And the case only the *canonical* check can catch: a directory symlink out of the root.
        let link = paths::plugins_dir(&state).join("escape");
        match plant_directory_symlink(&outside, &link) {
            Ok(()) => {
                // Taken with the link in place, so the only difference a failure can show is what the
                // uninstall did -- the link itself is expected to be there in both snapshots.
                let planted_world = world(&state, &shared);
                let refused = shared
                    .uninstall(UninstallTarget::Directory("escape".into()))
                    .await
                    .expect_err("symlink");
                assert!(
                    refused.contains("plugins root") || refused.contains("not a package directory"),
                    "{refused}"
                );
                assert!(
                    outside.join("secret.txt").is_file(),
                    "and what it pointed at is still there"
                );
                assert_eq!(
                    world(&state, &shared),
                    planted_world,
                    "and nothing under the root was removed either"
                );
                remove_directory_link(&link);
            }
            // Skipped out loud, not silently passed: on Windows a symlink needs
            // SeCreateSymbolicLinkPrivilege (raw OS error 1314, whose `ErrorKind` is `Uncategorized`
            // rather than `PermissionDenied`, so it cannot be matched on), which a normal account does
            // not have. The assertion above runs wherever one *can* be planted -- CI's Linux runner.
            Err(err) => eprintln!("[test] symlink escape not exercised here: {err}"),
        }
    }

    /// A link **inside** the root that redirects to another package is refused too.
    ///
    /// The escape case above is the obvious one; this is the one a containment check cannot see. Plant
    /// `plugins/alias` pointing at the installed `hello-frame/1.0.0` and ask to remove `alias`: the
    /// index check reads `"alias"`, which nothing records, and a `remove_dir_all` of the *canonical*
    /// path would take the recorded package -- leaving `installed.json` naming a directory that is
    /// gone, which is precisely the state this command exists not to create. Requiring the resolved
    /// path to *be* the named one is what refuses it; relax that back to `starts_with(root)` and this
    /// case goes red.
    #[tokio::test]
    async fn uninstalling_by_directory_refuses_a_link_that_redirects_to_another_package() {
        let Some((state, shared)) = shared_for("uninstall-directory-alias") else {
            return;
        };
        let archive = scratch("uninstall-alias").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect("installed");
        let real = paths::plugin_package_dir(&state, "hello-frame", "1.0.0");
        let alias = paths::plugins_dir(&state).join("alias");

        match plant_directory_symlink(&real, &alias) {
            Ok(()) => {
                let refused = shared
                    .uninstall(UninstallTarget::Directory("alias".into()))
                    .await
                    .expect_err("alias");
                assert!(
                    refused.contains("plugins root") || refused.contains("not a package directory"),
                    "{refused}"
                );
                assert!(
                    real.join("manifest.json").is_file(),
                    "the recorded package is still there"
                );
                assert!(
                    paths::read_installed_plugins(&state)
                        .plugins
                        .contains_key("hello-frame"),
                    "and its record still names a directory that exists"
                );
                remove_directory_link(&alias);
            }
            // Out loud, never silently passed: see `plant_directory_symlink`. A junction covers
            // Windows without the privilege, so this is reached only on a platform with neither.
            Err(err) => eprintln!("[test] in-root link redirect not exercised here: {err}"),
        }
    }

    /// A directory the **index names** is refused, and the refusal says which id to uninstall instead.
    ///
    /// `Directory` exists for disk `installed.json` does not account for -- an orphan, a tree too
    /// broken to read an id out of. Letting it take the recorded package would leave a record pointing
    /// at nothing, which the roster then reports as broken for the rest of the machine's life: a worse
    /// state than a refusal, and one the caller did not ask for. The advice is actionable because the id
    /// is the index *key*, so it is there even when the manifest is too corrupt to parse one out of.
    ///
    /// Both spellings are refused: the recorded `<id>/<version>`, and the `<id>` above it -- removing
    /// that directory would take the recorded version with it.
    #[tokio::test]
    async fn uninstalling_by_directory_refuses_the_one_the_index_names_and_says_which_id_to_use() {
        let Some((state, shared)) = shared_for("uninstall-directory-recorded") else {
            return;
        };
        let archive = scratch("uninstall-recorded").join("hello-frame-1.0.0.tgz");
        std::fs::write(&archive, tar_gz(&files(None, &[]))).unwrap();
        let deps = install_deps(FakeDownloader::new(Vec::new()), &state, MAX_ARCHIVE_BYTES);
        shared
            .install(InstallSource::Path(archive), &deps)
            .await
            .expect("installed");
        // Corrupt the manifest, so the id under test can only have come from the index.
        std::fs::write(
            paths::plugin_package_dir(&state, "hello-frame", "1.0.0").join("manifest.json"),
            "{ not json",
        )
        .unwrap();
        let before = world(&state, &shared);

        for named in ["hello-frame/1.0.0", "hello-frame"] {
            let refused = shared
                .uninstall(UninstallTarget::Directory(named.into()))
                .await
                .expect_err(named);
            assert!(
                refused.contains("hello-frame"),
                "{named}: the refusal names the id to use: {refused}"
            );
            assert!(
                !refused.contains(&state.display().to_string()),
                "{named}: no daemon path in it: {refused}"
            );
            assert_eq!(
                world(&state, &shared),
                before,
                "{named}: nothing was removed"
            );
        }

        // And the verb it pointed at works on exactly this: record, files and all.
        shared
            .uninstall(UninstallTarget::Id("hello-frame".into()))
            .await
            .expect("by id");
        assert!(!paths::plugins_dir(&state).join("hello-frame").exists());
        assert!(!paths::read_installed_plugins(&state)
            .plugins
            .contains_key("hello-frame"));
    }

    /// An id nothing on this machine provides: refused by name, and nothing else happens. The
    /// sentence names the plugin, never a path, because it travels to whoever asked.
    #[tokio::test]
    async fn uninstalling_a_plugin_that_is_not_here_refuses_by_name_and_changes_nothing() {
        let Some((state, shared)) = shared_for("uninstall-absent") else {
            return;
        };
        let before = world(&state, &shared);
        for id in ["sprite-tools", "../evil", "Hello_Frame"] {
            let refused = shared
                .uninstall(UninstallTarget::Id(id.into()))
                .await
                .expect_err(id);
            assert!(refused.contains(id), "{id}: {refused}");
            assert!(
                !refused.contains(&state.display().to_string()),
                "{id}: no daemon path in it: {refused}"
            );
            assert_eq!(world(&state, &shared), before, "{id}: nothing changed");
        }
    }

    #[test]
    fn a_url_keeps_only_its_scheme_host_and_path() {
        assert_eq!(
            scrub_url("https://user:pw@h/p.tgz?sig=1"),
            "https://h/p.tgz"
        );
        assert_eq!(scrub_url("https://h/p.tgz"), "https://h/p.tgz");
        assert_eq!(
            scrub_url("https://h:8443/a/b.zip#frag"),
            "https://h:8443/a/b.zip"
        );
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
        for bad in [
            "",
            "1.0",
            "../../evil",
            "1.0.0/x",
            "1.0.0+build",
            "01.0.0",
            &"1".repeat(65),
        ] {
            assert!(!is_version(bad), "{bad}");
        }
    }
}
