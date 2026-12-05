//! `controlHost` + `compositeHost` — the one object the transport server dispatches into.
//!
//! Three routing layers in the TypeScript, one type here, because the layering bought nothing: a
//! `SessionHost` wrapping a `SessionHost` wrapping a `SessionManager` is three `handle` methods
//! that all begin with the same `if (command.type === …)` chain, and the wrapping order is a fourth
//! thing to get right. [`DaemonHost`] is that chain, once, with the sub-managers as fields.
//!
//! # The one shape that had to change: `handle` is sync here and async there
//!
//! `cadre_transport::SessionHost::handle` is synchronous *by design* — its own docs say a host that
//! needs to await must spawn, because blocking there blocks the connection's read loop and
//! therefore every later command on it, including the `request.cancel` for this one.
//! `cadre_daemon::SessionManager::handle` is `async` (also by design: every path a command starts is
//! awaited before it returns, which is more deterministic than the TypeScript's mix of sync handlers
//! and `void`ed promises).
//!
//! So this file spawns. That is exactly what the TypeScript does — `void projectManager.handle(…)`
//! is a spawn with no name — and it has the same consequence, stated here because it is the kind of
//! thing that gets rediscovered as a bug: **two commands on one connection can interleave**. The
//! relay path does not have this property (`cadre-forwarder` awaits, keeping a connection's commands
//! in arrival order), and the difference is a real one: over the local socket a `session.input` can
//! overtake the `turn.acquire` that authorises it if a client sends both without waiting. The
//! TypeScript has the same hole, so this is a *ported* behaviour rather than an introduced one —
//! recorded rather than silently reproduced.
//!
//! # What is routed, and what falls through to nobody
//!
//! - `daemon.info`, `daemon.shutdown` — answered here. They are the two commands the composition
//!   root is the only party that can answer: the state dir, the log path, the boot nonce and the
//!   bindings all live at this level, and `TransportServer` only exempts `daemon.info` from the
//!   token requirement rather than answering it.
//! - the nine `project.*` / `worktree.*` commands — [`cadre_daemon_support::projects`].
//! - the eight `fs.*` commands — [`cadre_fs::FsManager`], plus `request.cancel` (see below) and
//!   every inbound binary frame, which is where `fs.writeFile`'s bytes arrive.
//! - the nine `shell.*` commands — [`cadre_shell::ShellManager`]. Routed here rather than into the
//!   session manager because a shell has **no session**: every lookup there is keyed by one, and
//!   `None` is a key — which is how two terminals end up sharing an entry.
//! - everything else — [`cadre_daemon::SessionManager`].
//!
//! `request.cancel` goes to the filesystem manager, and that is not a filesystem decision:
//! cancellation is registry-wide, and `FsManager` happens to own the `RequestRegistry` because it is
//! the only thing registering work in it today. The session manager does not handle
//! `request.cancel` at all, so there is nothing here to arbitrate between.
//!
//! # Where the relay path stops, which is not here
//!
//! The uplink in `daemon.rs` drives `cadre_forwarder::ManagerHost`, which routes to the
//! `SessionManager` alone — so `fs.*` and `project.*` over a relay binding are still unanswered.
//! That is the state this file inherited for `project.*` and does not change.
//!
//! For `fs.*` the **blocker** is gone, and the difference is worth being precise about because the
//! two are easy to confuse. What used to be impossible: `ForwarderHost::handle` receives a
//! *borrowed* `&Caller`, `FsManager::handle` requires an owned `Arc<dyn cadre_fs::ReplyContext>`,
//! and `Caller`'s binary reply channel was reachable only through that borrow — so an `fs.readFile`
//! routed over the relay would have had to declare itself binary-less and refuse **every read**.
//! `cadre_forwarder::Caller` is now `Clone`, so a `ForwarderHost` builds an owned context
//! ([`crate::fs::RelayFsContext`]) that answers the same caller on both directions, and
//! [`crate::fs::RelayFsHost`] is that routing — the relay-side twin of the `fs` branch below,
//! fenced against the real Go relay in `cadre-forwarder/tests/live_relay.rs`, and wired into
//! `start_forwarders` as the outermost layer of
//! `RelayFsHost(RelayProjectHost(SharedMachineHost(ManagerHost)))`. The `project`/`worktree` branch
//! below has a relay twin too, for the same reason and against the same silence:
//! [`crate::projects::RelayProjectHost`].
//!
//! `shell.*` over the relay is a different matter and needs no fix at all — checked rather than
//! assumed, and it fails closed twice over. `ShellManager::handle` takes an
//! `&Arc<cadre_transport::ReplyContext>`, a type the relay path never produces, so it cannot be
//! routed there at all; and if it could, `cadre_shell::authorize_shell` refuses any requester whose
//! server-measured `local` is false, which every relay caller's is.

use std::sync::Arc;

use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::{ProjectCommand, ProjectEvent, ProjectManager, Reply};
use cadre_fs::FsManager;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, DaemonInfoResult, DaemonShutdownAck, EventKind, ProjectListResult,
    SessionEvent, SessionEventEvent, Viewer, WorktreeListResult,
};
use cadre_shell::ShellManager;
use cadre_transport::{BinaryFrameMessage, EventHandler, ReplyContext, SessionHost, Subscription};

use crate::fs::FsContext;

/// Builds the `daemon.info` payload. A closure because every field but the port is known before the
/// server binds, and the port is known only after — see [`crate::daemon::start_daemon`].
pub type InfoFn = Arc<dyn Fn() -> DaemonInfoResult + Send + Sync>;

/// The daemon's session id for a VCS reply, matching the TypeScript's `sessionId: "vcs"`.
///
/// A project command has no session, but the only reply channel the protocol gives an arbitrary
/// failure is `session.event{kind: error}`, which requires one. `"vcs"` is a sentinel a client
/// recognises rather than a session it could attach to.
pub(crate) const VCS_SESSION_ID: &str = "vcs";

/// Which relay binding a session started over the **local socket** belongs to (issue #184), as a
/// cell rather than a value.
///
/// It has to be shared and mutable for one reason: bindings are picked up while the daemon runs
/// ([`crate::bindings`]), so a daemon that boots with no relay at all and is enrolled a minute later
/// must start attributing local spawns to the binding that arrived. Left as a plain `Option<String>`
/// read at construction, the enrolment would bring the uplink up and every session started from the
/// app would still be recorded with **no** binding — which is precisely the state issue #184
/// describes: `cadre ps` lists a session `cadre attach` then says does not exist.
#[derive(Clone, Debug, Default)]
pub struct DefaultBinding(Arc<std::sync::RwLock<Option<String>>>);

impl DefaultBinding {
    /// A daemon with no relay binding — which is a supported configuration, not a degraded one.
    #[must_use]
    pub fn unset() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn get(&self) -> Option<String> {
        self.0
            .read()
            .expect("default binding lock poisoned")
            .clone()
    }

    /// Adopt `binding_id` **only if nothing has been adopted yet**, and report whether it was.
    ///
    /// "Only if unset" is the whole rule, and it is not laziness. A session belongs to one uplink,
    /// and which relay a local spawn belongs to is a question `cadre spawn` does not ask — so the
    /// answer is "the first binding this daemon had", exactly as it was when the list was read once
    /// at boot. Letting a later binding take the slot would leave sessions recorded before it
    /// attributed to one relay and sessions after it to another, with nothing on screen to explain
    /// the change.
    pub fn claim_if_unset(&self, binding_id: &str) -> bool {
        let mut slot = self.0.write().expect("default binding lock poisoned");
        if slot.is_some() {
            return false;
        }
        *slot = Some(binding_id.to_owned());
        true
    }
}

/// The whole daemon, as the transport sees it.
pub struct DaemonHost {
    manager: SessionManager,
    projects: Option<Arc<ProjectManager>>,
    fs: Option<FsManager>,
    shells: Option<Arc<ShellManager>>,
    info: InfoFn,
    request_shutdown: Arc<dyn Fn() + Send + Sync>,
    now: Arc<dyn Fn() -> String + Send + Sync>,
    /// Which relay binding a session started over the **local** socket belongs to. See
    /// [`DaemonHost::with_default_binding`] — issue #184 — and [`DefaultBinding`] for why it is a
    /// cell rather than an `Option<String>`.
    default_binding: DefaultBinding,
    /// Per-folder attribution (#203 SD). When set, a local spawn goes to the binding owning its cwd
    /// and every other local command to the default binding only while that is unambiguous; unset,
    /// [`Self::default_binding`] answers alone, as before.
    attribution: Option<Arc<crate::attribution::Attribution>>,
    /// Answers the `machine.models.*` pair when set. Optional for the same reason `projects` is:
    /// the tests that only exercise `daemon.info` build a host with nothing else attached.
    models: Option<Arc<crate::models::ModelsStore>>,
    /// Answers the `machine.name.*` pair when set. Optional like `models`, and absent means the
    /// command falls through rather than being answered wrongly -- a daemon built without one
    /// cannot say what this box is called, and its caller's timeout is what says so.
    machine_name: Option<Arc<crate::machine_name::MachineNameStore>>,
    /// Answers the `machine.node.*` triple when set. Optional for the same reason `machine_name`
    /// is, with the same fall-through when absent.
    node_runtime: Option<Arc<crate::node_runtime::NodeRuntimeStore>>,
    /// Re-harvests the vendor model lists for `machine.models.refresh`. Optional like `models`, and
    /// absent means the command is *refused* rather than answered from the memo — a refresh that
    /// silently returned the stale list would be indistinguishable from one that worked.
    refresh_models: Option<crate::models::RefreshModels>,
    /// Names the program each vendor would be launched with, for the Providers page. Optional like
    /// `models`, and absent simply omits the field — which on the wire is "this daemon does not
    /// report it", the state an older build leaves and the one every test that does not care about
    /// the host's `PATH` wants.
    ///
    /// **A closure and not a value**, matching `advertised_models`: the paths and the dated versions
    /// behind it both move while a daemon runs (a CLI installed, a `claude` that upgraded itself),
    /// so a value captured at construction would be a snapshot of boot. Synchronous, because
    /// `crate::providers::read_executables` starts no process — see there for why that matters.
    provider_executables: Option<crate::models::ProviderExecutables>,
    /// Spends a turn per vendor for `machine.providers.probe`. Optional like `refresh_models`, and
    /// absent means the command is **unanswered** rather than answered from the cache — a probe that
    /// replied without having probed would report a verdict nothing reached, and the client's
    /// timeout is the honest signal that this daemon cannot do it.
    ///
    /// A closure for the reason `provider_executables` is one: the registry lives in `daemon.rs`.
    provider_probe: Option<crate::provider_probe::ProbeProviders>,
    /// Answers `machine.providerCli.plan` and `machine.providerCli.update`. Optional like
    /// `provider_probe`, and absent means both are unanswered. The same instance on every surface.
    provider_cli: Option<Arc<crate::provider_cli::ProviderCliUpdater>>,
    /// Answers `machine.promptEnhancement.*`, `prompt.enhance` and `prompt.enhance.cancel` (#1001).
    /// The **same instance** every relay binding holds, so the in-flight cap counts every
    /// enhancement on the machine. Absent means those commands are unanswered.
    prompt_enhancer: Option<Arc<crate::prompt_enhance::PromptEnhancer>>,
    /// Answers `session.search` when set. Optional like `projects` and for the same reason, and the
    /// same instance the relay chain holds -- see [`crate::search`], whose header records why one
    /// service serves both surfaces.
    /// The service **and the id hits from this surface are stamped with**, as one field.
    ///
    /// A pair rather than two `Option`/`String` fields, so "a search is wired" and "we know what to
    /// stamp" cannot come apart. They were separate for one revision, with a comment explaining what
    /// a bare `search_machine_id` would mean — which was describing a state the public API cannot
    /// reach, since `with_search` sets both. Encoding the invariant is better than documenting the
    /// thing that cannot happen. (Raised by an independent review.)
    search: Option<(Arc<crate::search::SearchService>, String)>,
    /// Answers `session.history` when set. Optional and shared exactly as `search` is, and for the
    /// same reason -- see [`crate::history`].
    history: Option<Arc<crate::history::HistoryService>>,
    /// Answers an Asset Studio `plugin.call` when set. Optional like every other subsystem here:
    /// the tests that only exercise `daemon.info` build a host with nothing attached.
    asset_studio: Option<crate::asset_studio::Router>,
    /// What a `machine.models.read` should report, which is the whole advertisement — vendor
    /// harvests and custom ids together — and therefore not something this host can compute.
    ///
    /// A closure over the same `AdapterRegistry` and `ModelsStore` `daemon.info` reads, so the two
    /// answers cannot disagree. An empty advertisement by default rather than a panic: a host built
    /// without it answers "no models, nothing attempted", which is what a daemon with no registry
    /// attached honestly has.
    ///
    /// **The whole advertisement rather than its `models`**, because the reply also carries the
    /// harvest outcomes and the two have to be one reading of one moment — see
    /// [`crate::models::AdvertisedModels`].
    advertised_models: crate::models::AdvertisedModels,
    /// The plugin system's shared half -- the roster revision, the studio settlement, the Node
    /// runtime -- which every relay binding's `RelayPluginsHost` holds too, so a write on either
    /// surface is one write. Built by `with_models` when nothing injected one (`with_plugins`), so
    /// a host assembled for a test answers the roster exactly as the daemon's does.
    plugins: Option<Arc<crate::plugins::PluginsShared>>,
    /// Hands a checked path to the OS for `fs.openNative`. The real one unless a test swapped it,
    /// so a test proves what would have been opened without opening it.
    native_launcher: Arc<dyn crate::native_open::Launcher>,
}

impl std::fmt::Debug for DaemonHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DaemonHost")
            .field("projects", &self.projects.is_some())
            .field("fs", &self.fs.is_some())
            .field("shells", &self.shells.is_some())
            .field("asset_studio", &self.asset_studio.is_some())
            .finish_non_exhaustive()
    }
}

impl DaemonHost {
    /// Compose. `projects` is optional so a daemon can be built without a VCS registry (the tests
    /// that only exercise `daemon.info` do exactly that, as `startDaemon`'s `options.host` embedders
    /// do).
    ///
    /// The filesystem and shell managers are supplied afterwards rather than as two more positional
    /// arguments, for one reason: a six-argument constructor of same-shaped `Option`s is a
    /// constructor whose arguments can be swapped silently, and this one is called from exactly two
    /// places.
    #[must_use]
    pub fn new(
        manager: SessionManager,
        projects: Option<Arc<ProjectManager>>,
        info: InfoFn,
        request_shutdown: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            manager,
            projects,
            fs: None,
            shells: None,
            info,
            request_shutdown,
            now: Arc::new(crate::timestamps::now_utc_millis),
            default_binding: DefaultBinding::unset(),
            attribution: None,
            models: None,
            machine_name: None,
            node_runtime: None,
            search: None,
            history: None,
            asset_studio: None,
            advertised_models: Arc::new(cadre_daemon::registry::AdapterAdvertisement::default),
            plugins: None,
            refresh_models: None,
            provider_executables: None,
            provider_probe: None,
            provider_cli: None,
            prompt_enhancer: None,
            native_launcher: Arc::new(crate::native_open::SystemLauncher),
        }
    }

    /// Swap what `fs.openNative` hands its checked path to. Tests only, in practice.
    #[must_use]
    pub fn with_native_launcher(mut self, launcher: Arc<dyn crate::native_open::Launcher>) -> Self {
        self.native_launcher = launcher;
        self
    }

    /// Answer `machine.models.read` / `machine.models.write` from this store.
    ///
    /// `advertised` is passed beside it rather than derived from it, because the answer is the
    /// *whole* list — the vendors' own harvests plus the custom ids — and this host has no registry
    /// to ask. Handing in the same closure `daemon.info` uses is what keeps one machine from
    /// describing its models two ways.
    #[must_use]
    pub fn with_models(
        mut self,
        store: Arc<crate::models::ModelsStore>,
        advertised: crate::models::AdvertisedModels,
    ) -> Self {
        if self.plugins.is_none() {
            // Built late, so whatever the earlier builders attached is carried across: a host
            // assembled as `.with_node_runtime(..).with_models(..)` must answer `machine.node.*`
            // exactly as one assembled the other way round.
            let shared =
                crate::plugins::PluginsShared::new(store.state_dir(), self.manager.clone());
            if let Some(studio) = &self.asset_studio {
                shared.set_service(
                    crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                    Arc::new(studio.clone()),
                );
            }
            if let Some(node) = &self.node_runtime {
                shared.set_node_runtime(Arc::clone(node));
            }
            self.plugins = Some(Arc::new(shared));
        }
        self.models = Some(store);
        self.advertised_models = advertised;
        self
    }

    /// Answer `machine.name.read` / `machine.name.write` from this store.
    ///
    /// The store carries the uplink broadcast with it, so a write over the local socket reaches
    /// every relay this daemon is bound to without this host knowing any of them exist.
    #[must_use]
    pub fn with_machine_name(mut self, store: Arc<crate::machine_name::MachineNameStore>) -> Self {
        self.machine_name = Some(store);
        self
    }

    /// Answer `machine.node.read` / `.write` / `.install` from this store -- the same store the
    /// Asset Studio supervisor resolves its Node from, so what Settings shows is what a spawn runs.
    #[must_use]
    pub fn with_node_runtime(mut self, store: Arc<crate::node_runtime::NodeRuntimeStore>) -> Self {
        if let Some(shared) = &self.plugins {
            shared.set_node_runtime(Arc::clone(&store));
        }
        self.node_runtime = Some(store);
        self
    }

    /// Share the plugin system's state with the relay chain. Call **before** `with_models`, which
    /// otherwise builds a private one -- and a private one is exactly the two-counters defect
    /// `PluginsShared` exists to prevent.
    #[must_use]
    pub fn with_plugins(mut self, shared: Arc<crate::plugins::PluginsShared>) -> Self {
        // Adopts whatever the earlier builders attached, exactly as `with_models` does when it has
        // to build one: a host assembled `.with_asset_studio(r).with_plugins(shared)` would
        // otherwise route local calls through its own field while settling an empty registry, so a
        // disable would leave that child running and its capabilities live.
        if let Some(studio) = &self.asset_studio {
            shared.set_service(
                crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                Arc::new(studio.clone()),
            );
        }
        if let Some(node) = &self.node_runtime {
            shared.set_node_runtime(Arc::clone(node));
        }
        self.plugins = Some(shared);
        self
    }

    /// Let `machine.models.refresh` re-harvest. Without it the command is refused rather than
    /// silently answered from the memo it exists to bypass.
    #[must_use]
    pub fn with_model_refresh(mut self, refresh: crate::models::RefreshModels) -> Self {
        self.refresh_models = Some(refresh);
        self
    }

    /// Report which program each vendor would be launched with on the Providers page.
    ///
    /// Without it the field is simply absent, which is what an older daemon sends and what every
    /// test that does not care about the host's `PATH` wants — never a wrong answer.
    #[must_use]
    pub fn with_provider_executables(
        mut self,
        executables: crate::models::ProviderExecutables,
    ) -> Self {
        self.provider_executables = Some(executables);
        self
    }

    /// Answer `machine.providers.probe` by actually spending a turn — see
    /// [`crate::provider_probe::ProbeProviders`] for why this arrives as a closure.
    #[must_use]
    pub fn with_provider_probe(mut self, probe: crate::provider_probe::ProbeProviders) -> Self {
        self.provider_probe = Some(probe);
        self
    }

    /// Answer the provider CLI update pair from this updater -- see [`crate::provider_cli`].
    #[must_use]
    pub fn with_provider_cli(
        mut self,
        updater: Arc<crate::provider_cli::ProviderCliUpdater>,
    ) -> Self {
        self.provider_cli = Some(updater);
        self
    }

    /// Answer prompt enhancement's commands from this service — see
    /// [`crate::prompt_enhance::PromptEnhancer`].
    #[must_use]
    pub fn with_prompt_enhancer(
        mut self,
        enhancer: Arc<crate::prompt_enhance::PromptEnhancer>,
    ) -> Self {
        self.prompt_enhancer = Some(enhancer);
        self
    }

    /// Attribute sessions spawned over the **local socket** to this relay binding.
    ///
    /// **Issue #184 is this method.** A local socket belongs to no relay binding, so every session
    /// started by `cadre spawn` without `--machine` or by `cadre run` was recorded with no binding
    /// at all — and [`cadre_forwarder::ManagerHost::list_sessions`] lists only the sessions bound to
    /// *its* binding. So no uplink owned the session: it was absent from the hello snapshot, its
    /// `session.lifecycle` was dropped by the forwarder's ownership filter instead of becoming a
    /// registry upsert, and the relay therefore had no row for it. `cadre ps` showed it anyway,
    /// because `session.list` is answered from the manager's *whole* summary table — so `ps` listed
    /// a session `cadre attach` then said did not exist.
    ///
    /// Registering it is the fix rather than teaching `attach` to fall back on `session.list`,
    /// because the registry row is not only how `attach` finds the machine: the relay resolves a
    /// `session.join` through `FindSession` (`server.go`'s `onRoom`), and a client that cannot join
    /// the room has every session-scoped frame dropped. A CLI-side fallback would have found the
    /// machine and then failed silently at the room — which is the class of defect #183 was.
    ///
    /// **The default binding, not every binding.** A session belongs to one uplink; publishing it
    /// from all of them would have two daemons' worth of grants and upserts for one session. The
    /// first binding is the same choice mirror discovery already makes for a *discovered* session
    /// (`crate::daemon`), so a locally spawned session and a discovered one land in the same place.
    /// With more than one binding configured the other relays still do not see it, and that is a
    /// stated limit: which relay a local spawn belongs to is a question `cadre spawn` does not ask.
    ///
    /// **And "the first binding" now means the first one this daemon *ever* had, not the first one
    /// it booted with.** Bindings arrive while the daemon runs, so the answer is held in a shared
    /// [`DefaultBinding`] that [`crate::bindings::BindingUplinks::reconcile`] fills in the moment a
    /// daemon with no relay gains one. Take the cell with [`Self::with_default_binding_cell`] when
    /// you have one to share; this convenience seeds a fresh cell and is what the tests use.
    #[must_use]
    pub fn with_default_binding(self, binding_id: Option<String>) -> Self {
        let cell = DefaultBinding::unset();
        if let Some(id) = binding_id {
            cell.claim_if_unset(&id);
        }
        self.with_default_binding_cell(cell)
    }

    /// Share the daemon's own [`DefaultBinding`], so a binding picked up at runtime is attributed to
    /// from the next command onwards.
    #[must_use]
    pub fn with_default_binding_cell(mut self, default_binding: DefaultBinding) -> Self {
        self.default_binding = default_binding;
        self
    }

    /// The registered folder a spawn target names: the project's, and for a worktree its project's
    /// -- a worktree lives under the state directory, but it belongs to whoever owns its project.
    fn target_folder(&self, target: &cadre_protocol::generated::SpawnTarget) -> Option<String> {
        use cadre_protocol::generated::SpawnTarget;
        let projects = self.projects.as_ref()?;
        let project_id = match target {
            SpawnTarget::SpawnTargetProject(t) => t.project_id.clone(),
            SpawnTarget::SpawnTargetWorktreeNew(t) => t.project_id.clone(),
            SpawnTarget::SpawnTargetWorktreeExisting(t) => {
                projects
                    .known_worktrees()
                    .into_iter()
                    .find(|worktree| worktree.worktree_id == t.worktree_id)?
                    .project_id
            }
        };
        projects
            .list_projects()
            .into_iter()
            .find(|project| project.project_id == project_id)
            .map(|project| project.path)
    }

    /// The folder ownership is decided by: a managed worktree's project, else `cwd` itself. A
    /// worktree lives under the state directory, outside the project root its owner recorded.
    fn owning_folder(&self, cwd: String) -> String {
        let Some(projects) = self.projects.as_ref() else {
            return cwd;
        };
        let at = crate::attribution::key(&cwd);
        let worktree = projects.known_worktrees().into_iter().find(|worktree| {
            let root = crate::attribution::key(&worktree.path);
            !root.is_empty() && at.starts_with(&root)
        });
        worktree
            .and_then(|worktree| {
                projects
                    .list_projects()
                    .into_iter()
                    .find(|project| project.project_id == worktree.project_id)
            })
            .map_or(cwd, |project| project.path)
    }

    /// Route local sessions by folder rather than to the first binding. See [`crate::attribution`].
    #[must_use]
    pub fn with_attribution(mut self, attribution: Arc<crate::attribution::Attribution>) -> Self {
        self.attribution = Some(attribution);
        self
    }

    /// Answer `fs.*`, `request.cancel` and inbound binary frames.
    ///
    /// Absent means those commands reach the session manager and are not answered — which is what a
    /// host built for a `daemon.info` test wants, and what a real daemon must never ship.
    #[must_use]
    pub fn with_fs(mut self, fs: FsManager) -> Self {
        self.fs = Some(fs);
        self
    }

    /// Bring every service plugin's admission gate into line with the persisted roster. Called
    /// wherever a `machine.plugins.*` command was just answered — a read too, so a client that reads
    /// the roster after *somebody else* disabled a plugin also settles its service.
    pub fn settle_asset_studio(&self) {
        // Through the shared registry when there is one -- the same settlement a relay binding
        // performs, so a plugin disabled over one surface stops its child for both. Without one
        // (a host built for a test with no models store) the fields are the whole roster.
        if let Some(shared) = &self.plugins {
            shared.settle_services();
            return;
        }
        if let Some(studio) = &self.asset_studio {
            studio.set_enabled(
                self.plugin_enabled(crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID),
            );
        }
    }

    /// The router for one service plugin, as the dispatch below needs to see it.
    ///
    /// Prefer the shared registry, retaining the field fallback because
    /// a host may hold a router and no shared state at all -- `with_asset_studio` without
    /// `with_models` is what half the tests in this file build -- and a lookup that missed there
    /// would answer such a host's calls with silence instead of the refusal it gives today.
    fn service_for(&self, plugin_id: &str) -> Option<Arc<dyn crate::plugins::ServicePlugin>> {
        if let Some(service) = self
            .plugins
            .as_ref()
            .and_then(|shared| shared.service(plugin_id))
        {
            return Some(service);
        }
        if plugin_id == crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID {
            return self
                .asset_studio
                .clone()
                .map(|router| Arc::new(router) as Arc<dyn crate::plugins::ServicePlugin>);
        }
        None
    }

    /// Read from `plugins.json` per call rather than cached, so turning a plugin off lands on the
    /// next call rather than the next daemon. No models store means no state directory: **false**.
    fn plugin_enabled(&self, plugin_id: &str) -> bool {
        if let Some(shared) = &self.plugins {
            return shared.plugin_enabled(plugin_id);
        }
        self.models
            .as_ref()
            .is_some_and(|store| crate::plugins::is_enabled(store.state_dir(), plugin_id))
    }

    /// Answer an Asset Studio `plugin.call`. Absent, the call reaches the session manager's
    /// `_ => {}` and is never answered — same shape and hazard as [`Self::with_fs`].
    #[must_use]
    pub fn with_asset_studio(mut self, studio: crate::asset_studio::Router) -> Self {
        if let Some(shared) = &self.plugins {
            shared.set_service(
                crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID,
                Arc::new(studio.clone()),
            );
        }
        self.asset_studio = Some(studio);
        self.settle_asset_studio();
        self
    }

    /// Answer `session.search`.
    ///
    /// Without this the command reaches `SessionManager::handle`, whose `match` ends in `_ => {}` —
    /// so the symptom of forgetting it is not a refusal but a client that reports this machine as
    /// having timed out. The relay chain wires the same service in `crate::daemon::binding_host`;
    /// both are needed, because neither surface routes the other's commands.
    #[must_use]
    /// `machine_id` is what a hit from this surface is stamped with, and it is worth naming exactly
    /// what it is: `daemon.rs`'s `stamped_machine_id`, which is `bindings.first()` — **a choice**
    /// among ids that may differ, made so `daemon.info` has one answer to give. It is not "the
    /// daemon's id", because a multi-binding daemon has no such thing (see
    /// `crate::search::SearchService`).
    ///
    /// It is still the right value here, and for a reason that does not depend on the choice being
    /// canonical: a local caller is talking to *this* daemon over its own socket, so any id this
    /// daemon answers to is a correct label for the hit, while the caller's assertion may be a wrong
    /// one. A relay caller gets its own binding's id, which is exact.
    pub fn with_search(
        mut self,
        search: Arc<crate::search::SearchService>,
        machine_id: String,
    ) -> Self {
        self.search = Some((search, machine_id));
        self
    }

    /// Answer `session.history`.
    ///
    /// Needed for the same reason [`Self::with_search`] is, with the same silent failure when it is
    /// forgotten: the command falls through to `SessionManager::handle`'s `_ => {}` and the client
    /// reports a machine that is answering fine as having timed out. The relay chain wires the same
    /// service in `crate::daemon::binding_host`; both surfaces are needed.
    #[must_use]
    pub fn with_history(mut self, history: Arc<crate::history::HistoryService>) -> Self {
        self.history = Some(history);
        self
    }

    /// Answer `shell.*`.
    #[must_use]
    pub fn with_shells(mut self, shells: Arc<ShellManager>) -> Self {
        self.shells = Some(shells);
        self
    }

    /// The manager, for the relay uplink and for `stop`.
    #[must_use]
    pub fn manager(&self) -> &SessionManager {
        &self.manager
    }
}

/// The transport's caller context, as the session manager's.
///
/// `identity` is *self-asserted* on this transport and the daemon knows it (design §3a): the relay
/// stamps its own, and `ReplyContext::identity` here is whatever `client.hello` claimed.
///
/// `binding_id` is the daemon's **default** binding rather than `None`. A local socket belongs to no
/// relay binding, and carrying that literally is what made a locally-spawned session invisible to
/// every uplink's roster — and therefore absent from the relay registry that `cadre attach` resolves
/// through, while `cadre ps` listed it (issue #184). It is `None` only when no binding is
/// configured, which is a daemon with no relay at all. See [`DaemonHost::with_default_binding`].
///
/// Read from the cell **per command**, not captured once: a binding that arrives while the daemon
/// runs has to be attributed to from the next command onwards, and a value snapshotted at
/// construction could not be.
/// The binding a command arriving over the local socket is attributed to (#203 SD).
///
/// A spawn goes to the binding owning the folder it runs in; any other command, and a spawn with no
/// cwd, to the default binding -- which, with an attribution, is only answered while every enrolled
/// binding is one account's. Without an attribution this is the default binding, as before.
///
/// * **A spawn** is routed by the folder it will run in: its target's project when it names one --
///   the cwd the manager will actually use, so a `cwd` pointing elsewhere cannot pick the binding --
///   else its `cwd`, else the unambiguous default.
/// * **A branch** by its own `cwd`, else its source session's.
/// * **A command naming a session** by that session's folder. It can wake the session (`ops`'
///   awaken prefers the context's binding), so this keeps a session in an owned folder on its
///   owner, keeps one whose owner left local, and -- on a single-account machine -- gives an unbound
///   session the default as before, so it stays attachable over the relay (#184).
/// * **Anything else carries no binding.** (The last two raised by an independent review.)
fn local_binding_for(
    attribution: Option<&crate::attribution::Attribution>,
    default_binding: &DefaultBinding,
    command: &ClientCommand,
    target_folder: &dyn Fn(&cadre_protocol::generated::SpawnTarget) -> Option<String>,
    session_cwd: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let Some(attribution) = attribution else {
        return default_binding.get();
    };
    let named_session = || cadre_protocol::serde_support::extract_top_level_session_id(command);
    let folder = match command {
        ClientCommand::SessionSpawn(spawn) => spawn
            .target
            .as_ref()
            .and_then(target_folder)
            .or_else(|| spawn.cwd.clone()),
        ClientCommand::SessionBranch(branch) => branch
            .cwd
            .clone()
            .or_else(|| session_cwd(&branch.source_session_id)),
        _ => {
            return named_session()
                .and_then(|session_id| session_cwd(&session_id))
                .and_then(|folder| attribution.route(&folder));
        }
    };
    match folder {
        Some(folder) => attribution.route(&folder),
        None => attribution.unambiguous_default(),
    }
}

#[cfg(test)]
fn daemon_context(
    ctx: &Arc<ReplyContext>,
    default_binding: &DefaultBinding,
) -> cadre_daemon::ReplyContext {
    daemon_context_bound(ctx, default_binding.get())
}

/// [`daemon_context`] with the binding already decided -- by [`crate::attribution`] when the host
/// has one.
fn daemon_context_bound(
    ctx: &Arc<ReplyContext>,
    binding_id: Option<String>,
) -> cadre_daemon::ReplyContext {
    let for_reply = Arc::clone(ctx);
    cadre_daemon::ReplyContext {
        connection_id: ctx.connection_id().to_string(),
        identity: ctx.identity().map(|id| Viewer {
            user_id: id.user_id,
            name: id.name,
            // `CallerIdentity` is what the connection *claimed*; an avatar is a relay-minted
            // token, so there is nothing here to carry and nothing that could be trusted if
            // there were. Relay viewers get theirs stamped on the relay's own roster rows.
            avatar: None,
        }),
        binding_id,
        // Every connection on this transport is self-asserted, loopback or not: `client.hello` is
        // the whole of its identity. So this is `true` whatever `ctx.local()` measured: a
        // non-loopback peer is no *more* verified than a loopback one (#893).
        local: true,
        reply: Arc::new(move |event: DaemonEvent| for_reply.reply(&event)),
    }
}

/// The nine commands `ProjectManager` answers, as it spells them. `None` means "not a VCS command".
///
/// A `match` rather than a name-set membership test plus a downcast: the TypeScript needs
/// `VCS_COMMAND_TYPES` because its command union is one flat type, and it pays for that with a set
/// and a cast that can disagree. Here a missing arm is a compile error the day a tenth command is
/// added to the protocol.
pub(crate) fn project_command(command: &ClientCommand) -> Option<ProjectCommand> {
    Some(match command {
        ClientCommand::ProjectListCmd(_) => ProjectCommand::ProjectList,
        ClientCommand::ProjectAddCmd(cmd) => ProjectCommand::ProjectAdd {
            machine_id: cmd.machine_id.clone(),
            path: cmd.path.clone(),
            request_id: cmd.request_id.clone(),
            parent_project_id: cmd.parent_project_id.clone(),
        },
        ClientCommand::ProjectRemoveCmd(cmd) => ProjectCommand::ProjectRemove {
            project_id: cmd.project_id.clone(),
        },
        ClientCommand::ProjectReconnectCmd(cmd) => ProjectCommand::ProjectReconnect {
            project_id: cmd.project_id.clone(),
        },
        ClientCommand::WorktreeListCmd(cmd) => ProjectCommand::WorktreeList {
            project_id: cmd.project_id.clone(),
            sizes: cmd.sizes.unwrap_or(false),
        },
        ClientCommand::WorktreeCreateCmd(cmd) => ProjectCommand::WorktreeCreate {
            project_id: cmd.project_id.clone(),
            git_ref: cmd.r#ref.clone(),
            base: cmd.base.clone(),
            request_id: cmd.request_id.clone(),
        },
        ClientCommand::WorktreeRemoveCmd(cmd) => ProjectCommand::WorktreeRemove {
            worktree_id: cmd.worktree_id.clone(),
            // Absent means "keep the ref": the protocol's optional flag defaults to the
            // non-destructive answer, and `unwrap_or(true)` would delete a branch nobody asked to
            // delete.
            delete_ref: cmd.delete_ref.unwrap_or(false),
            // The same rule for the same reason: absent lets git refuse a dirty checkout.
            force: cmd.force.unwrap_or(false),
            only_if_idle: cmd.only_if_idle.unwrap_or(false),
            request_id: cmd.request_id.clone(),
        },
        ClientCommand::WorktreeMergeCmd(cmd) => ProjectCommand::WorktreeMerge {
            worktree_id: cmd.worktree_id.clone(),
            into: cmd.into.clone(),
        },
        ClientCommand::WorktreeOpenReviewCmd(cmd) => ProjectCommand::WorktreeOpenReview {
            worktree_id: cmd.worktree_id.clone(),
        },
        _ => return None,
    })
}

/// The three closures `ProjectManager` answers through, over one transport connection.
fn project_reply(ctx: &Arc<ReplyContext>, now: &Arc<dyn Fn() -> String + Send + Sync>) -> Reply {
    let for_projects = Arc::clone(ctx);
    let for_worktrees = Arc::clone(ctx);
    let for_error = Arc::clone(ctx);
    let now = Arc::clone(now);
    Reply {
        projects: Box::new(move |projects| {
            for_projects.reply(&DaemonEvent::ProjectListResult(ProjectListResult {
                r#type: ProjectListResult::TYPE.to_string(),
                projects,
            }));
        }),
        worktrees: Box::new(move |project_id, worktrees| {
            for_worktrees.reply(&DaemonEvent::WorktreeListResult(WorktreeListResult {
                r#type: WorktreeListResult::TYPE.to_string(),
                project_id,
                worktrees,
            }));
        }),
        error: Box::new(move |message, request_id| {
            for_error.reply(&DaemonEvent::SessionEvent(SessionEvent {
                vendor_timestamp: None,
                r#type: SessionEvent::TYPE.to_string(),
                session_id: VCS_SESSION_ID.to_string(),
                // Out of band: this event belongs to no session's numbered stream, so it must not
                // consume a seq any client is using to detect gaps.
                seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
                ts: now(),
                request_id,
                event: SessionEventEvent {
                    kind: EventKind::Error,
                    data: Some(serde_json::json!({ "message": message })),
                },
            }));
        }),
    }
}

impl SessionHost for DaemonHost {
    fn handle(&self, command: ClientCommand, ctx: &Arc<ReplyContext>) {
        match &command {
            ClientCommand::DaemonInfoCmd(_) => {
                ctx.reply(&DaemonEvent::DaemonInfoResult((self.info)()));
                return;
            }
            // Answered here rather than through a subsystem host, because there is no subsystem:
            // this is one file in the state directory. The **local** socket is the person at the
            // keyboard, so the write permit is unconditional -- the relay path applies the machine
            // share role instead (`crate::models::RelayModelsHost`).
            ClientCommand::MachineModelsReadCmd(_) | ClientCommand::MachineModelsWriteCmd(_) => {
                if let Some(store) = &self.models {
                    let advertised = Arc::clone(&self.advertised_models);
                    if let Some(event) = crate::models::answer(
                        store,
                        &move || advertised(),
                        true,
                        &*self.now,
                        &command,
                    ) {
                        ctx.reply(&event);
                        return;
                    }
                }
                // No store attached: fall through rather than reply. A daemon built without one
                // cannot answer, and a silent success would be worse than the caller's own timeout.
            }
            /*
              The one models command that cannot be answered here, and the reason is time.

              A harvest starts a vendor process and waits up to `MODEL_HARVEST_TIMEOUT` (30s) for its
              handshake. `SessionHost::handle` is synchronous and every other command on this path
              answers from memory, so doing it inline would block the socket's dispatch for half a
              minute -- every session event, every keystroke, behind one button.

              So it runs in a task and answers when it is done. The reply is built by handing
              `answer` a *read* command: the refresh's contract is that it resolves to the same
              `machine.models.result` a read does, and synthesising the read is how that stays one
              code path rather than two that can drift about what a result contains.
            */
            ClientCommand::MachineModelsRefreshCmd(cmd) => {
                if let (Some(store), Some(refresh)) = (&self.models, &self.refresh_models) {
                    let store = Arc::clone(store);
                    let advertised = Arc::clone(&self.advertised_models);
                    let refresh = Arc::clone(refresh);
                    let now = Arc::clone(&self.now);
                    let ctx = Arc::clone(ctx);
                    let (vendor, machine_id, request_id) =
                        (cmd.vendor, cmd.machine_id.clone(), cmd.request_id.clone());
                    tokio::spawn(async move {
                        refresh(vendor).await;
                        let read = ClientCommand::MachineModelsReadCmd(
                            cadre_protocol::generated::MachineModelsReadCmd {
                                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE
                                    .to_string(),
                                machine_id,
                                request_id,
                            },
                        );
                        if let Some(event) =
                            crate::models::answer(&store, &move || advertised(), true, &*now, &read)
                        {
                            ctx.reply(&event);
                        }
                    });
                    return;
                }
                // Refused rather than answered from the memo. A refresh exists to bypass the memo,
                // so replying with it would report success for the one thing that did not happen.
                ctx.reply(&crate::models::refusal(
                    "this daemon cannot re-read its vendors' model lists",
                    cmd.request_id.clone(),
                    &*self.now,
                ));
                return;
            }
            // The machine's own name, gated the same way and for the same reason: the local socket
            // is the person at the keyboard, so the write permit is unconditional here and the
            // relay path applies the machine share role instead.
            ClientCommand::MachineNameReadCmd(_) | ClientCommand::MachineNameWriteCmd(_) => {
                if let Some(store) = &self.machine_name {
                    if let Some(event) =
                        crate::machine_name::answer(store, true, &*self.now, &command)
                    {
                        ctx.reply(&event);
                        return;
                    }
                }
                // No store attached: fall through rather than reply, exactly as the models pair
                // does. A silent success would be worse than the caller's own timeout.
            }
            // The local socket is the person at the keyboard, so the write permit is unconditional
            // here; the relay path applies the owner rule. An update ends processes and downloads a
            // release, so it is spawned off this connection's read loop.
            ClientCommand::MachineProviderCliPlanCmd(cmd) => {
                if let Some(updater) = &self.provider_cli {
                    ctx.reply(&updater.plan(cmd, true));
                    return;
                }
            }
            ClientCommand::MachineProviderCliUpdateCmd(cmd) => {
                if let Some(updater) = &self.provider_cli {
                    let updater = Arc::clone(updater);
                    let cmd = cmd.clone();
                    let ctx = Arc::clone(ctx);
                    tokio::spawn(async move {
                        let sink = Arc::clone(&ctx);
                        let answer = updater
                            .update(&cmd, true, &move |event| sink.reply(&event))
                            .await;
                        ctx.reply(&answer);
                    });
                    return;
                }
            }
            // The import page's question about its folders (#1382). Read-only, and the local socket
            // is the person at the keyboard. Off the read loop, because it touches the disk once per
            // path and a path on a sleeping network drive can take seconds to answer.
            ClientCommand::ProjectInspectCmd(cmd) => {
                if let Some(projects) = &self.projects {
                    let projects = Arc::clone(projects);
                    let cmd = cmd.clone();
                    let ctx = Arc::clone(ctx);
                    tokio::spawn(async move {
                        ctx.reply(&crate::game_inspect::answer(&projects, &cmd).await);
                    });
                    return;
                }
            }
            ClientCommand::ProjectVetFoldersCmd(cmd) => {
                let cmd = cmd.clone();
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    if let Ok(event) =
                        tokio::task::spawn_blocking(move || crate::folder_vet::answer(&cmd)).await
                    {
                        ctx.reply(&event);
                    }
                });
                return;
            }
            // The environment check and its fixes (#1380). The local socket is the person at the
            // keyboard, so the owner's permit is unconditional here; the relay binding applies the
            // share role. Off the read loop: a check connects to every address it finds and may run
            // `codex doctor`, and a fix writes a file.
            ClientCommand::MachineEnvironmentCheckCmd(_)
            | ClientCommand::MachineEnvironmentFixCmd(_)
            | ClientCommand::MachineEnvironmentUndoCmd(_) => {
                let executables = self
                    .provider_executables
                    .as_ref()
                    .map(|read| read())
                    .unwrap_or_default();
                let env = crate::environment::EnvironmentContext::host(
                    self.models.as_ref().map(|store| store.state_dir()),
                    &(self.advertised_models)().models,
                    &executables,
                );
                let ctx = Arc::clone(ctx);
                let now = Arc::clone(&self.now);
                tokio::spawn(async move {
                    if let Some(event) =
                        crate::environment::answer(env, true, &*now, &command).await
                    {
                        ctx.reply(&event);
                    }
                });
                return;
            }
            // Codex's supervisor can take seconds; keep this connection's read loop responsive.
            ClientCommand::MachineCodexDaemonRestartCmd(cmd) => {
                let cmd = cmd.clone();
                let ctx = Arc::clone(ctx);
                let now = Arc::clone(&self.now);
                tokio::spawn(async move {
                    ctx.reply(&crate::codex_daemon::restart(&cmd, true, &*now).await);
                });
                return;
            }
            // The Node runtime, gated as the pair above is. **Spawned rather than answered inline**,
            // like the discovery command below: a read probes up to three executables and an
            // install downloads tens of megabytes, and neither belongs on this connection's read
            // loop. The answer (and, after a write or an install, the uncorrelated broadcast every
            // other window updates from) is sent when the work is done.
            ClientCommand::MachineNodeReadCmd(_)
            | ClientCommand::MachineNodeWriteCmd(_)
            | ClientCommand::MachineNodeInstallCmd(_) => {
                if let Some(shared) = self
                    .plugins
                    .as_ref()
                    .filter(|shared| shared.node_runtime().is_some())
                {
                    let shared = Arc::clone(shared);
                    let ctx = Arc::clone(ctx);
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        // `answer_node` broadcasts a write's or install's result to every window
                        // itself; only the correlated copy is this connection's to send.
                        if let Some(answered) = shared.answer_node(true, &*now, &command).await {
                            ctx.reply(&answered.event);
                        }
                    });
                    return;
                }
            }
            // Computer use, exactly as the Node runtime above: spawned, owner-only writes (the
            // local socket is the owner), and the broadcast sent by `answer_computer_use` itself.
            ClientCommand::MachineComputerUseReadCmd(_)
            | ClientCommand::MachineComputerUseWriteCmd(_)
            | ClientCommand::MachineComputerUseInstallCmd(_)
            | ClientCommand::MachineComputerUseGrantCmd(_) => {
                if let Some(shared) = self
                    .plugins
                    .as_ref()
                    .filter(|shared| shared.computer_use().is_some())
                {
                    let shared = Arc::clone(shared);
                    let ctx = Arc::clone(ctx);
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(answered) =
                            shared.answer_computer_use(true, &*now, &command).await
                        {
                            ctx.reply(&answered.event);
                        }
                    });
                    return;
                }
            }
            // The Providers page's own pair, gated the same way and for the same reason: the local
            // socket is the person at the keyboard, so the write permit is unconditional here and
            // the relay path applies the machine share role instead.
            //
            // The store is derived from the models store's state directory rather than injected,
            // because it *is* the same directory -- a second constructor argument would only be a
            // second chance for the two to name different ones.
            ClientCommand::MachineProviderAccountsReadCmd(_)
            | ClientCommand::MachineProviderAccountsCreateCmd(_)
            | ClientCommand::MachineProviderAccountsSelectCmd(_)
            | ClientCommand::MachineProviderAccountsRetireCmd(_)
            | ClientCommand::MachineProviderAccountsQuotaCmd(_) => {
                if let Some(store) = &self.models {
                    let state_dir = store.state_dir().to_path_buf();
                    let manager = self.manager.clone();
                    let now = Arc::clone(&self.now);
                    let ctx = Arc::clone(ctx);
                    tokio::spawn(async move {
                        if let Some(event) = crate::provider_account_controls::answer(
                            &state_dir, &manager, true, &*now, &command,
                        )
                        .await
                        {
                            ctx.reply(&event);
                        }
                    });
                    return;
                }
            }
            ClientCommand::MachineProvidersReadCmd(_)
            | ClientCommand::MachineProvidersWriteCmd(_)
            | ClientCommand::MachineProviderExecutableWriteCmd(_)
            | ClientCommand::MachineProviderProgressSummariesWriteCmd(_) => {
                if let Some(store) = &self.models {
                    let advertised = Arc::clone(&self.advertised_models);
                    let providers = crate::providers::ProvidersStore::new(store.state_dir());
                    // Empty where nothing was wired, which omits the field rather than guessing —
                    // see `with_provider_executables`. Read **here**, not inside `answer`, so this
                    // arm stays synchronous: `read_executables` starts no process, which is the
                    // property that lets the read/write pair keep its arrival order.
                    let read_executables = || {
                        self.provider_executables
                            .as_ref()
                            .map(|read| read())
                            .unwrap_or_default()
                    };
                    // The executable write first, answered with the page's ordinary result **read
                    // after** the choice is live — so the executables are resolved inside the
                    // closure rather than before the write, which would report the old program.
                    let answered_executable = {
                        let advertised = Arc::clone(&advertised);
                        crate::executables::answer(
                            &providers,
                            true,
                            &*self.now,
                            &command,
                            &|request_id| {
                                crate::providers::result(
                                    &providers,
                                    &|| advertised(),
                                    &read_executables(),
                                    request_id,
                                )
                            },
                        )
                    };
                    // The progress-summaries switch (#1034), under the same rule, answered with the same
                    // result.
                    let answered_executable = answered_executable.or_else(|| {
                        let advertised = Arc::clone(&advertised);
                        crate::provider_settings::answer(
                            &providers,
                            true,
                            &*self.now,
                            &command,
                            &|request_id| {
                                crate::providers::result(
                                    &providers,
                                    &|| advertised(),
                                    &read_executables(),
                                    request_id,
                                )
                            },
                        )
                    });
                    if let Some(event) = answered_executable {
                        ctx.reply(&event);
                        return;
                    }
                    let executables = read_executables();
                    if let Some(event) = crate::providers::answer(
                        &providers,
                        &move || advertised(),
                        &executables,
                        true,
                        &*self.now,
                        &command,
                    ) {
                        ctx.reply(&event);
                        return;
                    }
                }
            }
            // The plugin roster, gated as the Providers pair above is: the local socket is the person
            // at the keyboard, so the write permit is unconditional here. One critical section owns
            // the file write, its snapshot and the revision stamped on it, so two windows cannot
            // number their snapshots in the reverse order of their writes.
            ClientCommand::MachinePluginsReadCmd(_)
            | ClientCommand::MachinePluginsSetEnabledCmd(_)
            | ClientCommand::MachinePluginsConfigReadCmd(_)
            | ClientCommand::MachinePluginsConfigWriteCmd(_) => {
                if let Some(shared) = &self.plugins {
                    // The shared half owns the critical section, the settlement and the broadcast --
                    // the same code a relay binding's `RelayPluginsHost` runs, under its role.
                    let Some(answered) = shared.answer_roster(true, &*self.now, &command) else {
                        return;
                    };
                    ctx.reply(&answered.event);
                    return;
                }
            }
            // Installing a package and removing one. **Spawned**, unlike the roster pair above and
            // like the Node triple: an install is a download plus an unpack, and holding this
            // connection's read loop for it would stall every session event and every keystroke
            // behind one button. The write permit is unconditional here for the reason the roster
            // pair gives -- the local socket is the person at the keyboard -- and the relay path
            // applies the machine share role instead (`RelayPluginsHost`).
            //
            // The reply is this connection's; the new roster's uncorrelated copy is broadcast by the
            // shared half, so every other window updates without this arm knowing they exist. An
            // install that outlives the window that asked for it still lands: see
            // `PluginsShared::answer_install` for what becomes of the reply in that case.
            ClientCommand::MachinePluginsInstallCmd(_)
            | ClientCommand::MachinePluginsUninstallCmd(_) => {
                if let Some(shared) = &self.plugins {
                    let shared = Arc::clone(shared);
                    let ctx = Arc::clone(ctx);
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(answered) = shared.answer_packages(true, &*now, &command).await
                        {
                            ctx.reply(&answered.event);
                        }
                    });
                    return;
                }
            }
            /*
              **Spawned, for the reason discovery below is, and then some**: this one starts a
              vendor CLI and waits up to `PROBE_TIMEOUT` for it to answer. Holding the read loop for
              that would stall every other command on this connection behind a cold `claude`.

              Ordering is not a property it needs — nothing here is compare-and-swapped, and two
              probes of one vendor deduplicate against the in-flight set rather than racing.

              **Both a correlated reply and an uncorrelated broadcast**, like a plugin write: the
              verdict decides whether a provider is selectable in every open window's new-chat
              picker, so a window that did not press Test would otherwise go on offering a vendor
              this machine has just proved cannot answer — until something else made it re-read.
            */
            ClientCommand::MachineProvidersProbeCmd(_) => {
                if let Some(probe) = &self.provider_probe {
                    let probe = Arc::clone(probe);
                    let ctx = Arc::clone(ctx);
                    let manager = self.manager.clone();
                    tokio::spawn(async move {
                        // `true`: the local socket is the person at the keyboard, exactly as the
                        // Providers read/write pair above treats it.
                        let Some(event) = probe(command, true).await else {
                            return;
                        };
                        ctx.reply(&event);
                        if let DaemonEvent::MachineProvidersResult(result) = &event {
                            let mut copy = result.clone();
                            copy.request_id = None;
                            manager.broadcast(DaemonEvent::MachineProvidersResult(copy));
                        }
                    });
                    return;
                }
                // Nothing wired: fall through rather than reply. A success over a probe that never
                // ran would be a verdict nothing reached.
            }
            // A package's frame document or icon, as `plugin.asset.chunk` frames on this
            // connection's bulk channel -- the `fs.readFile` route, through the same `FsContext`.
            // **Spawned** for the Node pair's reason: the read blocks, and nothing else on this
            // connection should wait behind a 64 MiB file. Not gated on the enable bit: the Store
            // shows a disabled plugin's icon.
            ClientCommand::MachinePluginsAssetReadCmd(cmd) => {
                if let Some(shared) = &self.plugins {
                    let shared = Arc::clone(shared);
                    let ctx = FsContext::of(ctx);
                    let cmd = cmd.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move { shared.answer_asset_read(&cmd, ctx, &*now).await });
                    return;
                }
            }
            // **Spawned rather than answered inline**, like the arms above. It makes a request
            // to a third-party host, so holding the transport's read loop for
            // it would stall every other command on this connection behind somebody else's
            // gateway — which is the same rule that kept discovery off the page's read in the
            // first place. Ordering is not a property this command needs: it changes nothing.
            ClientCommand::MachineProviderModelsDiscoverCmd(_) => {
                if let Some(store) = &self.models {
                    let providers = crate::providers::ProvidersStore::new(store.state_dir());
                    let ctx = Arc::clone(ctx);
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(event) = crate::providers::answer_discovery(
                            &providers,
                            crate::discovery::shared_transport(),
                            // The local socket is the person at the keyboard, so the permit is
                            // unconditional here for the reason the pair above gives; the relay
                            // path applies the machine share role instead.
                            true,
                            &*now,
                            &command,
                        )
                        .await
                        {
                            ctx.reply(&event);
                        }
                    });
                    return;
                }
            }
            /*
              Prompt enhancement (#1001). The local socket is the person at the keyboard, so both
              permits are `true` here -- the settings write and the enhancement itself -- and the
              relay path applies the machine share role instead (`RelayModelsHost`).

              The settings pair is answered inline (a sub-kilobyte file); a write is also broadcast
              uncorrelated, so every open window's composer shows or hides its action together.
            */
            ClientCommand::MachinePromptEnhancementReadCmd(_)
            | ClientCommand::MachinePromptEnhancementWriteCmd(_) => {
                if let Some(enhancer) = &self.prompt_enhancer {
                    // A write that lands is also broadcast by the enhancer itself, so every window
                    // on every surface hears it -- see `PromptEnhancer::with_broadcast`.
                    if let Some(event) = enhancer.answer_settings(true, &*self.now, &command) {
                        ctx.reply(&event);
                        return;
                    }
                }
            }
            // **Admitted here, synchronously, and only the answer is spawned** -- so a cancel queued
            // right behind this command finds it registered. The answer is spawned because a vendor
            // turn takes seconds to minutes, and this connection's other commands must not wait.
            ClientCommand::PromptEnhanceCmd(cmd) => {
                if let Some(enhancer) = &self.prompt_enhancer {
                    let answer =
                        enhancer.begin_with_native_account(ctx.connection_id(), cmd, true, true);
                    let ctx = Arc::clone(ctx);
                    tokio::spawn(async move {
                        ctx.reply(&answer.await);
                    });
                    return;
                }
            }
            // No reply of its own: the cancelled enhancement answers its own request.
            ClientCommand::PromptEnhanceCancelCmd(cmd) => {
                if let Some(enhancer) = &self.prompt_enhancer {
                    enhancer.cancel(ctx.connection_id(), cmd);
                    return;
                }
            }
            ClientCommand::DaemonShutdownCmd(_) => {
                // Ack **before** requesting the shutdown, so the frame is on the wire before
                // anything starts closing sockets (§7.5).
                ctx.reply(&DaemonEvent::DaemonShutdownAck(DaemonShutdownAck {
                    r#type: DaemonShutdownAck::TYPE.to_string(),
                    accepted: true,
                    reason: None,
                }));
                (self.request_shutdown)();
                return;
            }
            _ => {}
        }
        if let (Some(projects), Some(project_command)) = (&self.projects, project_command(&command))
        {
            let projects = Arc::clone(projects);
            let reply = project_reply(ctx, &self.now);
            let attribution = self.attribution.clone();
            tokio::spawn(async move {
                let changes = crate::projects::OwnerChanges::before(&projects, &project_command);
                projects.handle(project_command, &reply).await;
                // A folder registered here while the machine holds one account is that account's;
                // a folder removed here is nobody's any more (#203 SD).
                if let Some(attribution) = attribution {
                    let (added, removed) = changes.after(&projects);
                    attribution.claim_for_the_only_account(&added);
                    for path in &removed {
                        attribution.owners().forget(path);
                    }
                }
            });
            return;
        }
        // **Synchronous**, unlike every other branch here, and that is `ShellManager`'s design
        // rather than an inconsistency: §5 asks for the per-principal caps to be "enforced
        // atomically against concurrent opens", which holds only while no await sits between
        // counting and reserving. It answers `false` for anything that is not a `shell.*` command.
        if let Some(shells) = &self.shells {
            if shells.handle(&command, ctx) {
                return;
            }
        }
        // **Spawned rather than awaited**, like every other IO-bound branch on this surface: a
        // search reads transcripts for as long as its budget allows, and holding the read loop for
        // it would stall every other command on this connection behind it. Ordering is not a
        // property a search needs — it changes nothing and answers only its own caller.
        if let Some((search, machine_id)) = &self.search {
            if let Some(cmd) = crate::search::search_command(&command) {
                let cmd = cmd.clone();
                let search = Arc::clone(search);
                let answering = machine_id.clone();
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = search.search(&cmd, &answering).await;
                    ctx.reply(&DaemonEvent::SessionSearchResult(result));
                });
                return;
            }
        }
        // Spawned rather than awaited, like the search branch above and for the same reason: this
        // reads up to eight megabytes off disk and resolves a thread over it, and holding the read
        // loop for it would stall every other command on this connection behind a scroll-up.
        if let Some(history) = &self.history {
            if let ClientCommand::SessionRoundsCmd(cmd) = &command {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    ctx.reply(&DaemonEvent::SessionRoundsResult(
                        history.rounds(&cmd).await,
                    ));
                });
                return;
            }
            if let Some(cmd) = crate::history::history_command(&command) {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.history(&cmd).await;
                    ctx.reply(&DaemonEvent::SessionHistoryResult(result));
                });
                return;
            }
            // A background shell's output, answered by the same service because it starts from
            // the same transcript lookup. Spawned for the same reason: it is a disk read.
            if let Some(cmd) = crate::history::task_output_command(&command) {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.task_output(&cmd).await;
                    ctx.reply(&DaemonEvent::SessionTaskOutputResult(result));
                });
                return;
            }
            // A session's git info, from the same service for the same reason the two above use
            // it: the first question is where this session *is*, and that answer already lives
            // there. Spawned as well, and less for the disk read than for the process: these run
            // `git`, up to three times each, with a five-second ceiling on every one.
            //
            // **All three, and each returns rather than falling through.** `SessionManager::handle`
            // ends in `_ => {}`, so an unwired command here is not an error the client can see — it
            // is a request nobody answers, which the client reports as this machine timing out.
            if let Some(cmd) = crate::history::vcs_summary_command(&command) {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.vcs_summary(&cmd).await;
                    ctx.reply(&DaemonEvent::VcsSummaryResult(result));
                });
                return;
            }
            if let Some(cmd) = crate::history::vcs_diff_command(&command) {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.vcs_diff(&cmd).await;
                    ctx.reply(&DaemonEvent::VcsDiffResult(result));
                });
                return;
            }
            if let Some(cmd) = crate::history::vcs_remote_command(&command) {
                let cmd = cmd.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.vcs_remote(&cmd).await;
                    ctx.reply(&DaemonEvent::VcsRemoteResult(result));
                });
                return;
            }
            // A root's per-file status, from its VCS plugin (owner, 2026-10-21). The local socket
            // is the owner, who may ask about any root; see `crate::vcs_status` for the relay rule.
            if let Some(request) = crate::vcs_status::command(&command) {
                let request = request.clone();
                let history = Arc::clone(history);
                let ctx = Arc::clone(ctx);
                tokio::spawn(async move {
                    let result = history.vcs_status(&request).await;
                    ctx.reply(&DaemonEvent::VcsStatusResult(result));
                });
                return;
            }
        }
        // `from_client` takes the command by value and **returns it in `Err`** when it is not one of
        // the eight, so asking costs a `match` rather than the clone of a whole `ClientCommand` this
        // routing used to pay on every message. The rebinding is what carries the command back out
        // to the session manager below.
        // **Before** the filesystem branch, and spawned like it: every studio method does file, pipe
        // or provider I/O. Gated on the plugin being enabled, read fresh, and the enable generation is
        // captured in this same synchronous stretch — a disable that lands between here and the
        // spawned task advances it, and the queued call is refused rather than borrowing the new one.
        //
        // **One block for every service plugin**, looked up by id (`service_for`). It was two
        // identical ones, one per plugin, and the relay binding carried a third copy of the same
        // decision -- which is exactly how the two surfaces came to disagree about what a call over
        // a relay does. See `crate::plugins::ServicePlugin`.
        if let ClientCommand::PluginCall(call) = &command {
            if let Some(service) = self.service_for(&call.plugin_id) {
                let service_ctx = FsContext::of(ctx);
                // Revoking one's exact previously admitted local operation is valid after scope
                // loss. The router must authenticate that tuple; this hook cannot create effects.
                if service.handle_owned_cancellation(call, service_ctx.as_ref()) {
                    return;
                }
                let generation = service.generation();
                // The name and the scope fence come from the roster the shared half reads. A host
                // composed without one (a test with routers and no models store) names the plugin by
                // its id and applies no fence -- the router's own authorization still answers.
                if !self.plugin_enabled(&call.plugin_id) {
                    let name = self.plugins.as_ref().map_or_else(
                        || call.plugin_id.clone(),
                        |shared| shared.plugin_name(&call.plugin_id),
                    );
                    service.refuse(
                        service_ctx.as_ref(),
                        call,
                        &format!("{name} is turned off on this machine."),
                    );
                    return;
                }
                // Blocked before scope: a plugin whose requirement is missing cannot run at any
                // level, and saying which requirement is what a person acts on.
                if let Some(message) = self.plugins.as_ref().and_then(|shared| {
                    shared
                        .blocked_refusal(&call.plugin_id)
                        .or_else(|| shared.scope_refusal(call))
                }) {
                    service.refuse(service_ctx.as_ref(), call, &message);
                    return;
                }
                let call = call.clone();
                // Admit synchronously: disconnect must see even work not yet polled.
                let work = service.handle_authorized(call, service_ctx, generation);
                tokio::spawn(work);
                return;
            }
            // Nothing routed it. Answered, with the sentence the relay host uses for the same call,
            // rather than passed to the session manager's `_ => {}`: a `plugin.call` is always
            // addressed to a daemon service, and a caller with no reply waits out its own deadline
            // instead of being told no. A host composed without shared state (a test with routers
            // and no models store) has no roster, so every plugin it does not route is one it has
            // no package for. See `PluginsShared::unrouted_refusal`.
            let message = self.plugins.as_ref().map_or_else(
                || crate::plugins::unrouted_refusal(None, &call.plugin_id),
                |shared| shared.unrouted_refusal(&call.plugin_id),
            );
            crate::asset_studio::router::reply_unroutable(
                FsContext::of(ctx).as_ref(),
                call,
                &message,
            );
            return;
        }
        if let ClientCommand::PluginMessage(msg) = &command {
            let synthetic = cadre_protocol::generated::PluginCall {
                r#type: cadre_protocol::generated::PluginCall::TYPE.to_owned(),
                context: msg.context.clone(),
                plugin_id: msg.plugin_id.clone(),
                contribution_id: msg.contribution_id.clone(),
                instance_id: msg.instance_id.clone(),
                method: format!("message:{}", msg.topic),
                params: msg.payload.clone(),
                request_id: msg.request_id.clone(),
            };
            if let Some(service) = self.service_for(&msg.plugin_id) {
                let service_ctx = FsContext::of(ctx);
                let generation = service.generation();
                if !self.plugin_enabled(&msg.plugin_id) {
                    let name = self.plugins.as_ref().map_or_else(
                        || msg.plugin_id.clone(),
                        |shared| shared.plugin_name(&msg.plugin_id),
                    );
                    service.refuse(
                        service_ctx.as_ref(),
                        &synthetic,
                        &format!("{name} is turned off on this machine."),
                    );
                    return;
                }
                if let Some(local_machine) =
                    self.plugins.as_ref().and_then(|shared| shared.machine_id())
                {
                    if msg.context.machine_id != local_machine && msg.context.machine_id != "local"
                    {
                        service.refuse(
                            service_ctx.as_ref(),
                            &synthetic,
                            "plugin.message targets another machine.",
                        );
                        return;
                    }
                }
                if let Some(message) = self.plugins.as_ref().and_then(|shared| {
                    shared
                        .blocked_refusal(&msg.plugin_id)
                        .or_else(|| shared.scope_refusal(&synthetic))
                }) {
                    service.refuse(service_ctx.as_ref(), &synthetic, &message);
                    return;
                }
                let msg = msg.clone();
                tokio::spawn(service.handle_message(msg, service_ctx, generation));
                return;
            }
            let message = self.plugins.as_ref().map_or_else(
                || crate::plugins::unrouted_refusal(None, &msg.plugin_id),
                |shared| shared.unrouted_refusal(&msg.plugin_id),
            );
            crate::asset_studio::router::reply_unroutable(
                FsContext::of(ctx).as_ref(),
                &synthetic,
                &message,
            );
            return;
        }
        // `fs.openNative` (#1378): under the same grants as `fs.*`, and only for a socket **this
        // transport measured** as local. Spawned like the filesystem branch below, because it
        // canonicalises and stats before it launches anything. See `crate::native_open`.
        if let ClientCommand::FsOpenNativeCmd(cmd) = &command {
            let cmd = cmd.clone();
            let local = ctx.local();
            let reply = FsContext::of(ctx);
            let authorizer = self.fs.as_ref().and_then(|fs| fs.authorizer().cloned());
            let launcher = Arc::clone(&self.native_launcher);
            tokio::spawn(async move {
                crate::native_open::answer(
                    &cmd,
                    reply.as_ref(),
                    local,
                    authorizer.as_deref(),
                    launcher.as_ref(),
                )
                .await;
            });
            return;
        }
        let command = if let Some(fs) = &self.fs {
            if let ClientCommand::RequestCancel(cancel) = &command {
                // Registry-wide, not filesystem-specific — see the module header.
                fs.cancel(cancel, FsContext::of(ctx).as_ref());
                return;
            }
            match cadre_fs::FsCommand::from_client(command) {
                Ok(fs_command) => {
                    let fs = fs.clone();
                    let fs_ctx = FsContext::of(ctx);
                    tokio::spawn(async move {
                        fs.handle(fs_command, fs_ctx).await;
                    });
                    return;
                }
                Err(command) => command,
            }
        } else {
            command
        };
        let manager = self.manager.clone();
        // Which binding a session this command starts belongs to (#203 SD): a spawn by the folder
        // it runs in, anything else by the default -- and with an attribution, the default only
        // while every enrolled binding is one account's.
        let binding_id = local_binding_for(
            self.attribution.as_deref(),
            &self.default_binding,
            &command,
            &|target| self.target_folder(target),
            &|session_id| {
                self.manager
                    .list_session_summaries()
                    .into_iter()
                    .find(|summary| summary.session_id == session_id)
                    .map(|summary| self.owning_folder(summary.cwd))
            },
        );
        let daemon_ctx = daemon_context_bound(ctx, binding_id);
        // **Detached: the `JoinHandle` is dropped, so no code path aborts this task.** The module
        // header already records the interleaving this buys and that the relay path does not share it.
        // What it does not record is the consequence one layer down, which nothing asserts anywhere
        // (issue #223): because no command future is ever *cancelled*, adapter code that releases
        // state after an await has never had to survive being dropped part-way through. Keeping the
        // handle in order to abort on disconnect or on a deadline would change that, and every such
        // release would have to be RAII by then.
        //
        // "No code path", not "never": a runtime shutdown at process exit drops whatever is still
        // running here. That is not the case any of this has to survive — the daemon is going away
        // with it — but the two are worth telling apart, because only one of them is a cancellation a
        // future can be resumed after.
        //
        // The other half of the pair is `cadre_adapter::pty::MAX_QUEUED_SENDS`: a per-session bound
        // is reachable from here, by a local client with several `session.input`s in flight, and only
        // from here.
        tokio::spawn(async move {
            manager.handle(command, &daemon_ctx).await;
        });
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        let unsubscribe = self.manager.on_event({
            let handler = Arc::clone(&handler);
            move |event| handler(&event)
        });
        // `ProjectManager::on_event` has no unsubscribe — it appends to a `Vec` that lives as long
        // as the manager. That asymmetry is the crate's, not this file's, and it is harmless here
        // for one reason worth stating: this host registers exactly one project handler for the
        // lifetime of the process (the transport server subscribes once and fans out to
        // connections), so nothing accumulates. A future caller that subscribes per connection
        // would leak, and would have to fix it there.
        if let Some(projects) = &self.projects {
            let handler = Arc::clone(&handler);
            projects.on_event(Arc::new(move |event: &ProjectEvent| {
                handler(&match event.clone() {
                    ProjectEvent::Project(e) => DaemonEvent::ProjectLifecycle(e),
                    ProjectEvent::Worktree(e) => DaemonEvent::WorktreeLifecycle(e),
                    ProjectEvent::Status(e) => DaemonEvent::WorktreeStatusEvent(e),
                });
            }));
        }
        Subscription::new(unsubscribe)
    }

    /// **Say so, or [`Self::handle_binary`] is never called.**
    ///
    /// `on_binary_message` checks this *before* it decodes a frame, so a host that implements the
    /// bulk path and forgets to advertise it has that path silently switched off: `fs.writeFile`
    /// parses and authorizes, and then waits out its deadline for content the server dropped at the
    /// socket. Every file the desktop app saved through a local daemon failed that way, with
    /// nothing logged at either end, until the GUI's filesystem suite started driving a real
    /// `cadred` and reported `ETIMEDOUT: fs.writeFile.result`.
    ///
    /// `self.fs.is_some()` rather than an unconditional `true`, matching the guard in
    /// [`Self::handle_binary`]: a composition with no filesystem has nothing to hand a frame to,
    /// and answering `true` there would only buy the decode. The relay's decorator answers `true`
    /// unconditionally for a different reason, spelled out on `RelayFsHost::handles_binary` — which
    /// is also where this defect is named as the thing that decorator must not inherit.
    fn handles_binary(&self) -> bool {
        self.fs.is_some()
    }

    fn handle_binary(&self, frame: BinaryFrameMessage, ctx: &Arc<ReplyContext>) {
        // File content arrives **here**, not in `handle`: `fs.writeFile` receives its bytes as
        // binary frames. Without this the command parses, authorizes and then waits for a payload
        // that never arrives — the routing missing, not the feature.
        let Some(fs) = &self.fs else { return };
        let fs = fs.clone();
        let fs_ctx = FsContext::of(ctx);
        // A **move**, not a copy. `cadre-transport` hands out a `Bytes` slice of the received buffer
        // precisely so a 10 MiB payload is not copied, and `cadre_fs::BinaryFrame::payload` is now
        // the same type — so this seam re-labels the two fields and touches none of the bytes. It
        // used to be a `to_vec()`, which undid the whole point of the slice one line after
        // receiving it. Two structs rather than one because `cadre-fs` must not depend on a
        // transport crate (see `cadre_fs::reply`), and that is a dependency-direction rule, not a
        // reason to copy.
        let frame = cadre_fs::BinaryFrame {
            header: frame.header,
            payload: frame.payload,
        };
        tokio::spawn(async move {
            fs.handle_binary(&frame, fs_ctx).await;
        });
    }

    fn on_disconnect(&self, connection_id: &str) {
        self.manager.on_disconnect(connection_id);
        if let Some(plugins) = &self.plugins {
            plugins.on_disconnect(connection_id);
        }
        // A closed connection cancels everything it was waiting for — nothing will read the
        // replies — and abandons every half-finished upload.
        if let Some(fs) = &self.fs {
            fs.on_disconnect(connection_id);
        }
        // A download token is a capability bound to this connection; a gone connection leaves none.
        if let Some(studio) = &self.asset_studio {
            studio.on_disconnect(connection_id);
        }
        // A terminal is **not** closed here: ownership is by principal, so a panel survives a
        // reload. What goes is the byte subscription and the keyboard.
        if let Some(shells) = &self.shells {
            shells.on_disconnect(connection_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{
        DaemonInfoResultStartedBy, DaemonShutdownCmd, MachinePluginsSetEnabledCmd,
        WorktreeRemoveCmd,
    };
    use std::sync::Mutex;

    fn info_stub() -> DaemonInfoResult {
        DaemonInfoResult {
            r#type: DaemonInfoResult::TYPE.to_string(),
            adapters: None,
            models: None,
            bindings: Vec::new(),
            // Absent for the same reason `machine_id` is below: the stub stands for a daemon that
            // does not state this, which is what every daemon older than the field is.
            active_sessions: None,
            // Absent, standing for a daemon too old to state its own id -- the case the client's
            // fallback exists for. A daemon that does state it is covered in `daemon.rs`.
            machine_id: None,
            // Absent for `path_style`'s reason: this fixture stands for a daemon that says nothing
            // about its build — a released binary from a source tarball, or one older than #451.
            build: None,
            cadre_version: "0.0.0".into(),
            capabilities: Vec::new(),
            log_file: String::new(),
            node_version: "none".into(),
            nonce: "n".into(),
            // Deliberately absent, like `adapters` above: this fixture stands for a daemon that
            // did not state a path style, which is the compatibility case worth holding open in
            // the tests. Filling it from `host_path_style()` would also make any assertion about
            // it circular, since production derives the value the same way.
            path_style: None,
            pid: 1,
            port: 0,
            protocol_version: "1".into(),
            started_at: "t".into(),
            started_by: DaemonInfoResultStartedBy::Foreground,
            state_dir: String::new(),
            unavailable: None,
            url: String::new(),
        }
    }

    #[derive(Default)]
    struct Collector {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl cadre_transport::ReplyChannel for Collector {
        fn reply(&self, event: &DaemonEvent) {
            self.events.lock().unwrap().push(event.clone());
        }
    }

    fn host_with(shutdowns: Arc<Mutex<u32>>) -> DaemonHost {
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        DaemonHost::new(
            manager,
            None,
            Arc::new(info_stub),
            Arc::new(move || *shutdowns.lock().unwrap() += 1),
        )
    }

    #[tokio::test]
    async fn a_registered_native_service_receives_local_calls_and_disconnects() {
        struct NativeService {
            calls: tokio::sync::mpsc::UnboundedSender<(
                cadre_protocol::generated::PluginCall,
                String,
                u64,
            )>,
            disconnected: Arc<Mutex<Vec<String>>>,
        }
        impl crate::plugins::ServicePlugin for NativeService {
            fn generation(&self) -> u64 {
                7
            }
            fn set_enabled(&self, _: bool) {}
            fn on_disconnect(&self, id: &str) {
                self.disconnected.lock().unwrap().push(id.into());
            }
            fn handle_authorized(
                &self,
                call: cadre_protocol::generated::PluginCall,
                ctx: Arc<dyn cadre_fs::ReplyContext>,
                generation: u64,
            ) -> futures::future::BoxFuture<'static, ()> {
                self.calls
                    .send((call, ctx.connection_id().to_owned(), generation))
                    .unwrap();
                Box::pin(async {})
            }
            fn refuse(
                &self,
                _: &dyn cadre_fs::ReplyContext,
                _: &cadre_protocol::generated::PluginCall,
                message: &str,
            ) {
                panic!("enabled local service was refused: {message}");
            }
        }
        // The seven real manifests in a fixture root: the roster must hold cadre.godot-play for the enable
        // to be accepted, and the checkout's own `plugins/` only does once the packages are built.
        let Some((_, roots)) = crate::plugins::test_support::fixture("host-native-service") else {
            return;
        };
        let disconnected = Arc::new(Mutex::new(Vec::new()));
        let (calls, mut received) = tokio::sync::mpsc::unbounded_channel();
        let service: Arc<dyn crate::plugins::ServicePlugin> = Arc::new(NativeService {
            calls,
            disconnected: Arc::clone(&disconnected),
        });
        let host = host_with(Arc::new(Mutex::new(0)));
        let shared = Arc::new(
            crate::plugins::PluginsShared::with_roots(roots.clone(), host.manager.clone())
                .with_service("cadre.godot-play", service),
        );
        let host = host.with_plugins(shared);
        crate::plugins::PluginsStore::with_roots(roots)
            .set_enabled("cadre.godot-play", true)
            .unwrap();
        assert!(host.plugin_enabled("cadre.godot-play"));
        let call = cadre_protocol::generated::PluginCall {
            r#type: "plugin.call".to_owned(),
            context: cadre_protocol::generated::PluginContextRef {
                machine_id: "local".to_owned(),
                session_id: Some("session-native".to_owned()),
                workspace_path: None,
            },
            plugin_id: "cadre.godot-play".to_owned(),
            contribution_id: "cadre.godot-play.service".to_owned(),
            instance_id: Some("tab-native".to_owned()),
            method: "run.surface".to_owned(),
            params: Some(serde_json::json!({"runId": "run-native"})),
            request_id: Some("request-native".to_owned()),
        };
        let replies = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "native-run-view".to_owned(),
            true,
            replies as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(ClientCommand::PluginCall(call.clone()), &ctx);
        let (routed, connection, generation) = received
            .try_recv()
            .expect("service admission must happen before its asynchronous work is spawned");
        assert_eq!(
            serde_json::to_value(routed).unwrap(),
            serde_json::to_value(call).unwrap()
        );
        assert_eq!(connection, "native-run-view");
        assert_eq!(generation, 7);
        host.on_disconnect("native-run-view");
        assert_eq!(*disconnected.lock().unwrap(), ["native-run-view"]);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn consecutive_local_host_install_and_cancel_are_admitted_before_worker_polling() {
        use crate::plugins::ServicePlugin;
        use cadre_fs::{FsAuthorizer, FsRootGrant, FsRootKind};
        struct Sessions;
        impl crate::asset_studio::SessionWorkspaces for Sessions {
            fn cwd_of(&self, _: &str) -> Option<String> {
                None
            }
        }
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let grants = FsAuthorizer::new(
            Arc::new(move || vec![FsRootGrant::new("game", FsRootKind::Project, &path)]),
            Arc::new(|_| Some(cadre_protocol::generated::Role::Owner)),
        );
        let router = crate::scene_assets::Router::new(
            crate::asset_studio::StudioAuthorizer::new(Arc::new(Sessions), Arc::new(grants)),
            root.path().join("state"),
        );
        let Some((_, roots)) =
            crate::plugins::test_support::fixture("host-consecutive-install-cancel")
        else {
            return;
        };
        let host = host_with(Arc::new(Mutex::new(0)));
        let shared = Arc::new(
            crate::plugins::PluginsShared::with_roots(roots.clone(), host.manager.clone())
                .with_service("cadre.3d-previewer", Arc::new(router.clone())),
        );
        let host = host.with_plugins(shared);
        crate::plugins::PluginsStore::with_roots(roots)
            .set_enabled("cadre.3d-previewer", true)
            .unwrap();
        router.set_enabled(true);
        let operation = uuid::Uuid::new_v4().to_string();
        let call = |method: &str, params: serde_json::Value| {
            serde_json::from_value(serde_json::json!({"type":"plugin.call","pluginId":"cadre.3d-previewer","contributionId":"cadre.3d-previewer.editor","instanceId":"tab-order","context":{"machineId":"local","workspacePath":root.path().canonicalize().unwrap()},"method":method,"params":params})).unwrap()
        };
        let replies = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "install-order".into(),
            true,
            replies.clone() as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        // The transport read loop dispatches these synchronously in this exact order.
        host.handle(ClientCommand::PluginCall(call("blender.program.install", serde_json::json!({"operationId":operation,"release":crate::blender_tools::installer::release(),"expectedInstall":null}))), &ctx);
        host.handle(
            ClientCommand::PluginCall(call(
                "blender.program.cancelInstall",
                serde_json::json!({"operationId":operation}),
            )),
            &ctx,
        );
        assert!(serde_json::to_value(&*replies.events.lock().unwrap())
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["result"]["value"]["cancelled"] == true));
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert!(
            !root.path().join("state/blender-toolchains").exists(),
            "cancelled work must never allocate or download"
        );
    }

    #[tokio::test]
    async fn native_owned_cancellation_routes_before_disabled_roster_and_missing_workspace_scope() {
        struct CancelOnly {
            cancelled: Arc<std::sync::atomic::AtomicBool>,
        }
        impl crate::plugins::ServicePlugin for CancelOnly {
            fn handle_owned_cancellation(
                &self,
                call: &cadre_protocol::generated::PluginCall,
                ctx: &dyn cadre_fs::ReplyContext,
            ) -> bool {
                if call.method == "blender.program.cancelInstall"
                    && ctx.connection_id() == "cancel-origin"
                {
                    self.cancelled
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    return true;
                }
                false
            }
            fn generation(&self) -> u64 {
                1
            }
            fn set_enabled(&self, _: bool) {}
            fn on_disconnect(&self, _: &str) {}
            fn handle_authorized(
                &self,
                _: cadre_protocol::generated::PluginCall,
                _: Arc<dyn cadre_fs::ReplyContext>,
                _: u64,
            ) -> futures::future::BoxFuture<'static, ()> {
                panic!("cancellation must never enter ordinary service work")
            }
            fn refuse(
                &self,
                _: &dyn cadre_fs::ReplyContext,
                _: &cadre_protocol::generated::PluginCall,
                message: &str,
            ) {
                panic!("owned cancellation was refused: {message}");
            }
        }
        let Some((_, roots)) = crate::plugins::test_support::fixture("host-owned-cancellation")
        else {
            return;
        };
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let host = host_with(Arc::new(Mutex::new(0)));
        let service: Arc<dyn crate::plugins::ServicePlugin> = Arc::new(CancelOnly {
            cancelled: cancelled.clone(),
        });
        let shared = Arc::new(
            crate::plugins::PluginsShared::with_roots(roots.clone(), host.manager.clone())
                .with_service("cadre.godot-play", service),
        );
        let host = host.with_plugins(shared);
        crate::plugins::PluginsStore::with_roots(roots)
            .set_enabled("cadre.godot-play", false)
            .unwrap();
        assert!(!host.plugin_enabled("cadre.godot-play"));
        let call = serde_json::from_value(serde_json::json!({"type":"plugin.call","pluginId":"cadre.godot-play","contributionId":"cadre.godot-play.service","instanceId":"original-tab","context":{"machineId":"local","workspacePath":"/no-longer-an-admitted-workspace"},"method":"blender.program.cancelInstall","params":{"operationId":uuid::Uuid::new_v4().to_string()}})).unwrap();
        let replies: Arc<dyn cadre_transport::ReplyChannel> = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new("cancel-origin".into(), true, replies));
        host.handle(ClientCommand::PluginCall(call), &ctx);
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// **Every** `plugin.call` nothing routed is **answered** on the local socket, with the relay
    /// host's sentences -- never passed to the session manager's `_ => {}`, where a client waits out
    /// its own deadline. Three cases, one per way a call can go unrouted: a roster plugin with a
    /// service and no router attached (this fixture attaches none, standing for a `daemon` service
    /// this build lacks); a roster plugin with no service at all; and a plugin the roster does not
    /// hold -- which is where a package that failed to load lands (`broken`, not `packages`), and so
    /// the case an unbuilt checkout's cadre.ui-studio actually hits. A host with no shared state at all
    /// says the last of the three about everything it does not route.
    #[tokio::test]
    async fn a_local_call_nothing_routed_is_refused_rather_than_dropped() {
        let Some((_, roots)) = crate::plugins::test_support::fixture("host-no-router") else {
            return;
        };
        let host = host_with(Arc::new(Mutex::new(0)));
        let shared = Arc::new(crate::plugins::PluginsShared::with_roots(
            roots,
            host.manager.clone(),
        ));
        let host = host.with_plugins(shared);
        let call = |plugin_id: &str, contribution_id: &str| cadre_protocol::generated::PluginCall {
            r#type: "plugin.call".to_owned(),
            context: cadre_protocol::generated::PluginContextRef {
                machine_id: "local".to_owned(),
                session_id: Some("s1".to_owned()),
                workspace_path: None,
            },
            plugin_id: plugin_id.to_owned(),
            contribution_id: contribution_id.to_owned(),
            instance_id: Some("tab-1".to_owned()),
            method: "status".to_owned(),
            params: Some(serde_json::json!({})),
            request_id: Some("req-1".to_owned()),
        };
        let refusal = |host: &DaemonHost, plugin_id: &str, contribution_id: &str| {
            let replies = Arc::new(Collector::default());
            let ctx = Arc::new(ReplyContext::new(
                "c1".to_owned(),
                true,
                Arc::clone(&replies) as Arc<dyn cadre_transport::ReplyChannel>,
            ));
            host.handle(
                ClientCommand::PluginCall(call(plugin_id, contribution_id)),
                &ctx,
            );
            let events = replies.events.lock().unwrap().clone();
            let [DaemonEvent::PluginError(error)] = events.as_slice() else {
                panic!("{plugin_id}: {events:?}")
            };
            assert_eq!(error.request_id.as_deref(), Some("req-1"), "{plugin_id}");
            assert_eq!(error.plugin_id, plugin_id);
            error.message.clone()
        };
        assert_eq!(
            refusal(&host, "cadre.ui-studio", "cadre.ui-studio.editor"),
            "This machine cannot run UI Studio."
        );
        assert_eq!(
            refusal(&host, "cadre.desktop-pet", "cadre.desktop-pet.widget"),
            "This machine cannot run Desktop Pet."
        );
        assert_eq!(
            refusal(&host, "no-such-plugin", "no-such-plugin.editor"),
            "This machine has no plugin \"no-such-plugin\"."
        );
        let bare = host_with(Arc::new(Mutex::new(0)));
        assert_eq!(
            refusal(&bare, "cadre.ui-studio", "cadre.ui-studio.editor"),
            "This machine has no plugin \"cadre.ui-studio\"."
        );
    }

    /// **A bulk path nobody is told about is a bulk path that never runs.**
    ///
    /// `on_binary_message` consults `handles_binary` before it decodes anything, so this host's
    /// `handle_binary` was unreachable while the trait default (`false`) stood — and the symptom
    /// was not an error but a silence: `fs.writeFile` authorized, waited, and expired. Asserted on
    /// the trait object rather than on the struct, because a bare inherent method of the same name
    /// would satisfy an assertion here and still leave the transport asking the default.
    #[test]
    fn a_daemon_with_a_filesystem_advertises_the_bulk_path_its_writes_arrive_on() {
        let with_fs =
            host_with(Arc::new(Mutex::new(0))).with_fs(cadre_fs::FsManager::builder().build());
        assert!(
            (&with_fs as &dyn SessionHost).handles_binary(),
            "fs.writeFile content arrives as binary frames; a host that does not say so has every \
             upload dropped at the socket"
        );
        // ...and a composition with no filesystem still says no, which is what makes the answer a
        // fact about this host rather than a constant.
        let without_fs = host_with(Arc::new(Mutex::new(0)));
        assert!(!(&without_fs as &dyn SessionHost).handles_binary());
    }

    /// `fs.openNative` is answered by the host, with the **transport's** locality measurement: the
    /// same project file is launched for a socket measured local and refused for one that was not.
    #[tokio::test]
    async fn fs_open_native_is_answered_and_gated_on_the_measured_locality() {
        #[derive(Default)]
        struct Recorder(Mutex<Vec<std::path::PathBuf>>);
        impl crate::native_open::Launcher for Recorder {
            fn launch(
                &self,
                _: crate::native_open::NativeAction,
                path: &std::path::Path,
            ) -> Result<(), String> {
                self.0.lock().unwrap().push(path.to_path_buf());
                Ok(())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        // Spelled as a client spells it: without the `\\?\` Windows' `canonicalize` adds, which
        // `cadre-fs` refuses as a verbatim path.
        let project = std::path::PathBuf::from(cadre_fs::paths::strip_verbatim(
            &dir.path().canonicalize().unwrap().to_string_lossy(),
        ));
        std::fs::write(project.join("art.png"), b"x").unwrap();
        let root = project.to_string_lossy().into_owned();
        let authorizer = Arc::new(cadre_fs::FsAuthorizer::new(
            Arc::new(move || {
                vec![cadre_fs::FsRootGrant::new(
                    "p1",
                    cadre_fs::FsRootKind::Project,
                    root.clone(),
                )]
            }),
            Arc::new(|_: &cadre_fs::FsRequester| Some(cadre_protocol::generated::Role::Owner)),
        ));
        let launched = Arc::new(Recorder::default());
        let host = host_with(Arc::new(Mutex::new(0)))
            .with_fs(
                cadre_fs::FsManager::builder()
                    .authorizer(authorizer)
                    .build(),
            )
            .with_native_launcher(Arc::clone(&launched) as Arc<dyn crate::native_open::Launcher>);
        let command = || {
            ClientCommand::FsOpenNativeCmd(cadre_protocol::generated::FsOpenNativeCmd {
                action: cadre_protocol::generated::FsNativeAction::Reveal,
                allow_executable: None,
                machine_id: "m1".into(),
                path: project.join("art.png").to_string_lossy().into_owned(),
                request_id: "r1".into(),
                session_id: None,
                r#type: cadre_protocol::generated::FsOpenNativeCmd::TYPE.into(),
            })
        };
        for local in [true, false] {
            let channel = Arc::new(Collector::default());
            let ctx = Arc::new(ReplyContext::new(
                format!("c-{local}"),
                local,
                Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
            ));
            host.handle(command(), &ctx);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while channel.events.lock().unwrap().is_empty() && std::time::Instant::now() < deadline
            {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            let events = channel.events.lock().unwrap();
            let [DaemonEvent::FsOpenNativeResult(result)] = events.as_slice() else {
                panic!("expected one fs.openNative.result, got {events:?}");
            };
            let denied = result
                .error_detail
                .as_ref()
                .and_then(|e| e.denied.as_ref())
                .map(ToString::to_string);
            if local {
                assert_eq!(denied, None);
            } else {
                assert_eq!(denied.as_deref(), Some("not-local"));
            }
        }
        // The canonical path is what is launched: on Windows, the verbatim spelling.
        assert_eq!(
            *launched.0.lock().unwrap(),
            vec![project.join("art.png").canonicalize().unwrap()]
        );
    }

    #[tokio::test]
    async fn daemon_info_is_answered_by_the_composition_root_and_not_forwarded() {
        let host = host_with(Arc::new(Mutex::new(0)));
        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "c1".into(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(
            ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
                r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
            }),
            &ctx,
        );
        let events = channel.events.lock().unwrap();
        assert!(
            matches!(events.as_slice(), [DaemonEvent::DaemonInfoResult(_)]),
            "expected exactly one daemon.info.result, got {events:?}"
        );
    }

    /// The builders may run in either order. A host assembled `.with_node_runtime(..).with_models(..)`
    /// used to answer `machine.node.read` with silence: `with_models` built the shared plugin state
    /// late and did not carry the runtime store across. (Raised by an independent review.)
    #[tokio::test]
    async fn a_node_runtime_attached_before_the_models_store_still_answers() {
        let state = tempfile::tempdir().expect("state dir");
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let node = Arc::new(crate::node_runtime::NodeRuntimeStore::new(
            state.path(),
            Arc::new(crate::http::DaemonHttpTransport::new()),
        ));
        let host = DaemonHost::new(manager, None, Arc::new(info_stub), Arc::new(|| {}))
            .with_node_runtime(node)
            .with_models(
                Arc::new(crate::models::ModelsStore::new(state.path())),
                Arc::new(cadre_daemon::registry::AdapterAdvertisement::default),
            );
        let replies = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "window-a".into(),
            true,
            Arc::clone(&replies) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(
            ClientCommand::MachineNodeReadCmd(cadre_protocol::generated::MachineNodeReadCmd {
                r#type: "machine.node.read".to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("n-1".to_string()),
            }),
            &ctx,
        );
        // Answered off the read loop; the probes take a moment.
        for _ in 0..200 {
            if !replies.events.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let events = replies.events.lock().unwrap();
        let [DaemonEvent::MachineNodeResult(result)] = events.as_slice() else {
            panic!("expected one node result, got {events:?}")
        };
        assert_eq!(result.request_id.as_deref(), Some("n-1"));
    }

    /// `machine.computerUse.*` over the local socket is answered from the store the plugin state
    /// carries, and a write is the owner's -- the local socket is the person at the keyboard.
    #[tokio::test]
    async fn computer_use_is_answered_over_the_local_socket() {
        let dir = tempfile::tempdir().expect("dir");
        let Some((state, roots)) = crate::plugins::test_support::fixture("host-computer-use")
        else {
            return;
        };
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let shared = Arc::new(crate::plugins::PluginsShared::with_roots(
            roots,
            manager.clone(),
        ));
        let store = crate::computer_use::test_store_with_driver(dir.path());
        shared.set_computer_use(Arc::clone(&store));
        let host = DaemonHost::new(manager, None, Arc::new(info_stub), Arc::new(|| {}))
            .with_plugins(shared)
            .with_models(
                Arc::new(crate::models::ModelsStore::new(&state)),
                Arc::new(cadre_daemon::registry::AdapterAdvertisement::default),
            );
        let replies = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "window-a".into(),
            true,
            Arc::clone(&replies) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(
            ClientCommand::MachineComputerUseWriteCmd(
                cadre_protocol::generated::MachineComputerUseWriteCmd {
                    r#type: "machine.computerUse.write".to_string(),
                    machine_id: "m-1".to_string(),
                    enabled: false,
                    request_id: Some("c-1".to_string()),
                },
            ),
            &ctx,
        );
        for _ in 0..200 {
            if !replies.events.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let events = replies.events.lock().unwrap();
        let [DaemonEvent::MachineComputerUseResult(result)] = events.as_slice() else {
            panic!("expected one computer-use result, got {events:?}")
        };
        assert_eq!(result.request_id.as_deref(), Some("c-1"));
        assert!(!result.enabled);
        assert!(result.resolution.driver.is_some());
        assert!(!store.enabled(), "the write landed");
    }

    #[test]
    fn a_plugin_write_replies_to_its_caller_and_broadcasts_the_new_roster_to_every_window() {
        // Fixture roots, attached before `with_models` would discover the checkout's own `plugins/`:
        // that root only holds cadre.asset-studio once `plugins/asset-studio/dist/` is built, and CI never
        // builds it, so a host left to discover would refuse this write as an unknown plugin.
        let Some((state, roots)) = crate::plugins::test_support::fixture("host-plugin-write")
        else {
            return;
        };
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let host = DaemonHost::new(manager.clone(), None, Arc::new(info_stub), Arc::new(|| {}))
            .with_plugins(Arc::new(crate::plugins::PluginsShared::with_roots(
                roots, manager,
            )))
            .with_models(
                Arc::new(crate::models::ModelsStore::new(&state)),
                Arc::new(cadre_daemon::registry::AdapterAdvertisement::default),
            );
        let broadcasts = Arc::new(Mutex::new(Vec::<DaemonEvent>::new()));
        let seen = Arc::clone(&broadcasts);
        let _subscription = host.on_event(Arc::new(move |event| {
            seen.lock().unwrap().push(event.clone())
        }));
        let replies = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "window-a".into(),
            true,
            Arc::clone(&replies) as Arc<dyn cadre_transport::ReplyChannel>,
        ));

        host.handle(
            ClientCommand::MachinePluginsSetEnabledCmd(MachinePluginsSetEnabledCmd {
                skill: None,
                r#type: MachinePluginsSetEnabledCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: "cadre.asset-studio".to_string(),
                enabled: true,
                answering: None,
                request_id: Some("write-1".to_string()),
            }),
            &ctx,
        );

        let reply = replies.events.lock().unwrap();
        let [DaemonEvent::MachinePluginsResult(reply)] = reply.as_slice() else {
            panic!("expected one correlated plugin reply, got {reply:?}")
        };
        assert_eq!(
            (
                reply.request_id.as_deref(),
                reply.machine_id.as_deref(),
                reply.revision
            ),
            (Some("write-1"), Some("m-1"), Some(1))
        );
        let broadcast = broadcasts.lock().unwrap();
        let [DaemonEvent::MachinePluginsResult(broadcast)] = broadcast.as_slice() else {
            panic!("expected one plugin roster broadcast, got {broadcast:?}")
        };
        assert_eq!(
            (broadcast.request_id.as_deref(), broadcast.revision),
            (None, Some(1))
        );
        assert!(broadcast
            .plugins
            .iter()
            .any(|plugin| plugin.manifest.id == "cadre.asset-studio" && plugin.enabled));
    }

    /// The local socket streams a package file through the same `FsContext` `fs.readFile` uses:
    /// the frames land on this connection's bulk channel and the text channel stays quiet. The
    /// arm is spawned, so the test waits for the frames rather than reading them in the same
    /// breath -- and a host built with no plugin system falls through instead of answering.
    #[tokio::test]
    async fn a_local_asset_read_streams_frames_on_the_connections_bulk_channel() {
        #[derive(Default)]
        struct BulkCollector {
            events: Mutex<Vec<DaemonEvent>>,
            frames: Mutex<Vec<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)>>,
            finished: tokio::sync::Notify,
        }
        impl cadre_transport::ReplyChannel for BulkCollector {
            fn reply(&self, event: &DaemonEvent) {
                self.events.lock().unwrap().push(event.clone());
                self.finished.notify_one();
            }
            fn supports_binary(&self) -> bool {
                true
            }
            fn reply_binary(
                &self,
                header: &cadre_protocol::generated::BinaryFrameHeader,
                payload: &[u8],
            ) {
                self.frames
                    .lock()
                    .unwrap()
                    .push((header.clone(), payload.to_vec()));
                if header.r#final == Some(true) {
                    self.finished.notify_one();
                }
            }
        }
        let Some((_, roots)) = crate::plugins::test_support::fixture("host-asset-read") else {
            return;
        };
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let host = DaemonHost::new(manager.clone(), None, Arc::new(info_stub), Arc::new(|| {}))
            .with_plugins(Arc::new(crate::plugins::PluginsShared::with_roots(
                roots, manager,
            )));
        let replies = Arc::new(BulkCollector::default());
        let ctx = Arc::new(ReplyContext::new(
            "window-a".into(),
            true,
            Arc::clone(&replies) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        let read = cadre_protocol::generated::MachinePluginsAssetReadCmd {
            r#type: cadre_protocol::generated::MachinePluginsAssetReadCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            plugin_id: "cadre.desktop-pet".to_string(),
            request_id: "a-1".to_string(),
            path: "icon.svg".to_string(),
        };
        host.handle(ClientCommand::MachinePluginsAssetReadCmd(read), &ctx);
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            replies.finished.notified(),
        )
        .await
        .expect("asset read did not finish");
        let frames = replies.frames.lock().unwrap().clone();
        let [(header, payload)] = frames.as_slice() else {
            panic!(
                "expected one frame, got {frames:?}; text events: {:?}",
                replies.events.lock().unwrap()
            )
        };
        assert_eq!(
            (
                header.r#type.as_str(),
                header.request_id.as_str(),
                header.seq,
                header.r#final
            ),
            (
                crate::plugins::PLUGIN_ASSET_CHUNK,
                "a-1",
                Some(0),
                Some(true)
            )
        );
        assert_eq!(header.content_type.as_deref(), Some("image/svg+xml"));
        assert_eq!(payload, b"<svg/>");
        assert!(
            replies.events.lock().unwrap().is_empty(),
            "no text event beside a successful read"
        );
    }

    #[tokio::test]
    async fn a_shutdown_is_acked_before_the_shutdown_is_requested() {
        // Ordering, not just occurrence: the ack has to be on the wire before anything begins
        // closing sockets, or a client learns of its own request by losing the connection.
        let ordering: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&ordering);
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let host = DaemonHost::new(
            manager,
            None,
            Arc::new(info_stub),
            Arc::new(move || seen.lock().unwrap().push("shutdown")),
        );

        struct Ordered(Arc<Mutex<Vec<&'static str>>>);
        impl cadre_transport::ReplyChannel for Ordered {
            fn reply(&self, _event: &DaemonEvent) {
                self.0.lock().unwrap().push("ack");
            }
        }
        let channel = Arc::new(Ordered(Arc::clone(&ordering)));
        let ctx = Arc::new(ReplyContext::new(
            "c1".into(),
            true,
            channel as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(
            ClientCommand::DaemonShutdownCmd(DaemonShutdownCmd {
                r#type: DaemonShutdownCmd::TYPE.to_string(),
            }),
            &ctx,
        );
        assert_eq!(*ordering.lock().unwrap(), vec!["ack", "shutdown"]);
    }

    /// **Issue #184.** A command that arrives on the local socket is attributed to the daemon's
    /// default relay binding, so a session it spawns is one an uplink owns.
    ///
    /// This was `binding_id: None`, and the session that resulted belonged to no binding — which
    /// `cadre ps` never noticed (`session.list` is answered from the whole summary table) and
    /// `cadre attach` could not survive (it resolves through the relay registry, which only ever
    /// hears about sessions an uplink owns).
    #[test]
    fn a_local_socket_command_is_attributed_to_the_default_binding() {
        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            "c1".into(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));

        let bound = DefaultBinding::unset();
        bound.claim_if_unset("b-1");
        assert_eq!(
            daemon_context(&ctx, &bound).binding_id.as_deref(),
            Some("b-1"),
            "a local spawn must belong to the binding whose uplink will advertise it"
        );
        // A daemon with no relay configured has no binding to name, and inventing one would file
        // every session under a binding no forwarder answers for.
        let unbound = DefaultBinding::unset();
        assert_eq!(daemon_context(&ctx, &unbound).binding_id, None);

        // And the cell is read *per command*, which is what lets a daemon enrolled at runtime start
        // attributing without a restart. Captured once, this assertion would still say `None`.
        unbound.claim_if_unset("b-late");
        assert_eq!(
            daemon_context(&ctx, &unbound).binding_id.as_deref(),
            Some("b-late"),
            "a binding picked up while the daemon runs must attribute the next local spawn"
        );
    }

    /// The consequence the attribution buys, at the seam it is bought for: a bound session is one
    /// the uplink advertises and therefore one the relay's registry learns about; an unbound one is
    /// invisible to every uplink while still being listed by `session.list`.
    ///
    /// `register_deferred_mirror` is the real registration path (mirror discovery's), used here
    /// because it is the one that records a session with a binding and **no agent process** — the
    /// question under test is which sessions an uplink owns, not what runs them.
    #[tokio::test]
    async fn only_a_bound_session_is_advertised_by_that_bindings_uplink() {
        use cadre_protocol::generated::{SessionStatus, Vendor};

        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });

        manager.register_deferred_mirror(
            "s-bound",
            "m-1",
            Vendor::Claude,
            "C:/work",
            Arc::clone(&factory),
            None,
            Some("b-1".to_owned()),
            None,
            None,
            None,
            SessionStatus::Running,
        );
        manager.register_deferred_mirror(
            "s-unbound",
            "m-1",
            Vendor::Claude,
            "C:/work",
            factory,
            None,
            // What every local-socket spawn used to record.
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );

        let listed: Vec<String> = manager
            .list_session_summaries()
            .into_iter()
            .map(|summary| summary.session_id)
            .collect();
        assert!(
            listed.contains(&"s-bound".to_owned()) && listed.contains(&"s-unbound".to_owned()),
            "`session.list` — what `cadre ps` prints — shows both: {listed:?}"
        );

        let uplink = cadre_forwarder::ManagerHost::new(manager, "b-1".to_owned());
        let advertised: Vec<String> = cadre_forwarder::ForwarderHost::list_sessions(&uplink)
            .into_iter()
            .map(|summary| summary.session_id)
            .collect();
        assert_eq!(
            advertised,
            vec!["s-bound".to_owned()],
            "an uplink advertises its own binding's sessions, and an unbound session is owned by \
             no uplink at all — which is why it never reaches the relay registry"
        );
    }

    /// #203 SB acceptance: "a test proves account A's `session.list` does not return account B's
    /// sessions". Two accounts on one machine are two bindings; a relay caller on either binding is
    /// answered with that binding's sessions only -- and never with an unbound mirror, which the
    /// publish scope keeps off every relay. A local caller is this machine's OS user and still sees
    /// all of them.
    #[tokio::test]
    async fn a_relay_session_list_answers_with_the_callers_binding_only() {
        use cadre_protocol::generated::{SessionStatus, Vendor};

        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = SessionManager::new(cadre_daemon::Deps::new(registry));
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        for (session, binding) in [
            ("s-alice", Some("b-alice")),
            ("s-bob", Some("b-bob")),
            ("s-unbound", None),
        ] {
            manager.register_deferred_mirror(
                session,
                "m-1",
                Vendor::Claude,
                "C:/work",
                Arc::clone(&factory),
                None,
                binding.map(str::to_owned),
                None,
                None,
                None,
                SessionStatus::Running,
            );
        }

        let list_as = |binding: Option<&str>, local: bool| {
            let manager = manager.clone();
            let binding = binding.map(str::to_owned);
            async move {
                let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
                let sink = Arc::clone(&seen);
                let ctx = cadre_daemon::ReplyContext {
                    connection_id: "relay:m-1:u".to_owned(),
                    identity: None,
                    binding_id: binding,
                    local,
                    reply: Arc::new(move |event: DaemonEvent| {
                        if let DaemonEvent::SessionListResult(result) = event {
                            let mut ids: Vec<String> =
                                result.sessions.into_iter().map(|s| s.session_id).collect();
                            ids.sort();
                            *sink.lock().expect("sink") = ids;
                        }
                    }),
                };
                manager
                    .handle(
                        ClientCommand::SessionList(cadre_protocol::generated::SessionList {
                            r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
                        }),
                        &ctx,
                    )
                    .await;
                let ids = seen.lock().expect("sink").clone();
                ids
            }
        };

        assert_eq!(list_as(Some("b-alice"), false).await, vec!["s-alice"]);
        assert_eq!(list_as(Some("b-bob"), false).await, vec!["s-bob"]);
        assert_eq!(
            list_as(Some("b-bob"), true).await,
            vec!["s-alice", "s-bob", "s-unbound"],
            "the local socket is this machine's user, for whom accounts are not a boundary"
        );
        assert_eq!(
            list_as(None, false).await,
            vec!["s-alice", "s-bob", "s-unbound"],
            "the daemon's own internal context (`ReplyContext::direct()`'s shape) is unscoped"
        );
    }

    fn local_binding_for_test(
        attribution: Option<&crate::attribution::Attribution>,
        default_binding: &DefaultBinding,
        command: &ClientCommand,
    ) -> Option<String> {
        local_binding_for(
            attribution,
            default_binding,
            command,
            &|target| match target {
                cadre_protocol::generated::SpawnTarget::SpawnTargetProject(t)
                    if t.project_id == "p-bob" =>
                {
                    Some("C:/work/bob-repo".to_owned())
                }
                _ => None,
            },
            &|session_id| (session_id == "s-bob").then(|| "C:/work/bob-repo".to_owned()),
        )
    }

    /// #203 SD: a local spawn on a machine enrolled by two accounts goes to the binding that owns
    /// its folder -- not to the default, which is the first binding -- and a spawn in a folder no
    /// account claimed stays local. Without an attribution the default binding answers, as before.
    #[test]
    fn a_local_spawn_is_attributed_by_the_folder_it_runs_in() {
        let dir = std::env::temp_dir().join(format!(
            "cadred-host-attribution-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        let owners = Arc::new(crate::attribution::ProjectOwners::load(&dir));
        owners.record("C:/work/bob-repo", "b-bob");
        let default_binding = DefaultBinding::unset();
        default_binding.claim_if_unset("b-alice");
        let attribution = crate::attribution::Attribution::new(
            owners,
            Arc::new(|| {
                vec![
                    ("b-alice".to_owned(), "acc-alice".to_owned()),
                    ("b-bob".to_owned(), "acc-bob".to_owned()),
                ]
            }),
            default_binding.clone(),
        );
        let spawn_in = |cwd: Option<&str>| {
            let mut value = serde_json::json!({
                "type": "session.spawn",
                "vendor": "claude",
                "machineId": "m1",
                "args": {},
            });
            if let Some(cwd) = cwd {
                value["cwd"] = serde_json::json!(cwd);
            }
            serde_json::from_value::<ClientCommand>(value).expect("spawn")
        };
        let list =
            serde_json::from_value::<ClientCommand>(serde_json::json!({ "type": "session.list" }))
                .expect("list");

        assert_eq!(
            local_binding_for_test(
                Some(&attribution),
                &default_binding,
                &spawn_in(Some("C:/work/bob-repo/x"))
            ),
            Some("b-bob".to_owned()),
            "bob's folder, not the first binding"
        );
        assert_eq!(
            local_binding_for_test(
                Some(&attribution),
                &default_binding,
                &spawn_in(Some("C:/elsewhere"))
            ),
            None,
            "an unclaimed folder with two accounts enrolled stays local"
        );
        assert_eq!(
            local_binding_for_test(Some(&attribution), &default_binding, &spawn_in(None)),
            None
        );
        assert_eq!(
            local_binding_for_test(Some(&attribution), &default_binding, &list),
            None
        );
        // One account enrolled: a spawn anywhere takes the default (#184), but a command that only
        // wakes an existing session still carries none, so the session keeps its own binding.
        let single = crate::attribution::Attribution::new(
            Arc::new(crate::attribution::ProjectOwners::load(&dir)),
            Arc::new(|| vec![("b-alice".to_owned(), "acc-alice".to_owned())]),
            default_binding.clone(),
        );
        assert_eq!(
            local_binding_for_test(
                Some(&single),
                &default_binding,
                &spawn_in(Some("C:/elsewhere"))
            ),
            Some("b-alice".to_owned())
        );
        assert_eq!(
            local_binding_for_test(Some(&single), &default_binding, &list),
            None,
            "a command naming no session carries no binding"
        );
        // A command naming a session routes by that session's folder: bob's session stays on bob's
        // binding even though alice's is the default, and on one account an unbound session gets
        // the default, so it stays attachable over the relay (#184).
        let attach = serde_json::from_value::<ClientCommand>(serde_json::json!({
            "type": "session.attach", "sessionId": "s-bob", "fromSeq": 0,
        }))
        .expect("attach");
        assert_eq!(
            local_binding_for_test(Some(&attribution), &default_binding, &attach),
            Some("b-bob".to_owned())
        );
        // The target's project is where the session runs, so it decides -- not a cwd elsewhere.
        let targeted = serde_json::from_value::<ClientCommand>(serde_json::json!({
            "type": "session.spawn", "vendor": "claude", "machineId": "m1", "args": {},
            "cwd": "C:/elsewhere",
            "target": { "kind": "project", "projectId": "p-bob" },
        }))
        .expect("targeted");
        assert_eq!(
            local_binding_for_test(Some(&attribution), &default_binding, &targeted),
            Some("b-bob".to_owned())
        );
        // A branch follows its source session's folder.
        let branch = serde_json::from_value::<ClientCommand>(serde_json::json!({
            "type": "session.branch", "vendor": "claude", "machineId": "m1",
            "requestId": "r1", "sourceSessionId": "s-bob",
        }))
        .expect("branch");
        assert_eq!(
            local_binding_for_test(Some(&attribution), &default_binding, &branch),
            Some("b-bob".to_owned())
        );
        assert_eq!(
            local_binding_for_test(None, &default_binding, &spawn_in(Some("C:/work/bob-repo"))),
            Some("b-alice".to_owned()),
            "no attribution: the default binding, unchanged"
        );
    }

    #[test]
    fn an_absent_delete_ref_keeps_the_branch() {
        // The two defaulting decisions in the command mapping that destroy data if inverted: an
        // absent `deleteRef` keeps the branch and an absent `force` lets git refuse a dirty
        // checkout (#1138).
        let command = ClientCommand::WorktreeRemoveCmd(WorktreeRemoveCmd {
            r#type: WorktreeRemoveCmd::TYPE.to_string(),
            worktree_id: "w1".into(),
            delete_ref: None,
            force: None,
            only_if_idle: None,
            request_id: None,
        });
        assert_eq!(
            project_command(&command),
            Some(ProjectCommand::WorktreeRemove {
                worktree_id: "w1".into(),
                delete_ref: false,
                force: false,
                only_if_idle: false,
                request_id: None,
            })
        );
    }

    #[test]
    fn the_cleanup_flags_reach_the_project_command() {
        // #1385: `sizes` and `onlyIfIdle` are carried, not dropped by the mapping.
        let list = ClientCommand::WorktreeListCmd(cadre_protocol::generated::WorktreeListCmd {
            r#type: cadre_protocol::generated::WorktreeListCmd::TYPE.to_string(),
            project_id: "p1".into(),
            sizes: Some(true),
        });
        assert_eq!(
            project_command(&list),
            Some(ProjectCommand::WorktreeList {
                project_id: "p1".into(),
                sizes: true,
            })
        );
        let remove = ClientCommand::WorktreeRemoveCmd(WorktreeRemoveCmd {
            r#type: WorktreeRemoveCmd::TYPE.to_string(),
            worktree_id: "w1".into(),
            delete_ref: Some(true),
            force: None,
            only_if_idle: Some(true),
            request_id: None,
        });
        assert_eq!(
            project_command(&remove),
            Some(ProjectCommand::WorktreeRemove {
                worktree_id: "w1".into(),
                delete_ref: true,
                force: false,
                only_if_idle: true,
                request_id: None,
            })
        );
    }

    #[test]
    fn a_session_command_is_not_mistaken_for_a_vcs_one() {
        let command = ClientCommand::SessionList(cadre_protocol::generated::SessionList {
            r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
        });
        assert_eq!(project_command(&command), None);
    }
}
