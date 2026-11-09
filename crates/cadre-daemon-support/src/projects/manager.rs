//! `projects/project-manager.ts` — the command surface over the registry, worktrees and watchers.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    ProjectInfo, ProjectLifecycle, ProjectLifecycleChange, SpawnTarget, WorktreeInfo,
    WorktreeLifecycle, WorktreeLifecycleChange,
};
use cadre_vcs::{VcsProvider, VcsRegistry};

use super::registry::ProjectRegistry;
use super::store::ProjectStore;
use super::worktree_manager::WorktreeManager;
use super::worktree_watcher::{
    CreateWorktreeWatcher, ProjectWorktreeWatcher, WorktreeWatcherOptions,
};
use super::{
    FileStatusSlot, FileStatusSource, IdFactory, ProjectCommand, ProjectError, ProjectEvent,
    ProjectEventSink, Reply, SessionActivityProbe, SessionActivitySource, ShellCwdProbe,
    ShellCwdSource,
};

pub struct ProjectManagerDeps {
    pub vcs: Arc<VcsRegistry>,
    pub store: Arc<dyn ProjectStore>,
    pub worktree_root: Option<PathBuf>,
    pub new_id: IdFactory,
    pub create_watcher: CreateWorktreeWatcher,
    /// Where terminal panels are running, for the removal guard (#1138). See [`ShellCwdProbe`].
    pub shell_cwds: ShellCwdProbe,
}

pub struct ProjectManager {
    vcs: Arc<VcsRegistry>,
    registry: ProjectRegistry,
    worktree_root: Option<PathBuf>,
    new_id: IdFactory,
    /// Shared with every [`WorktreeManager`] this builds, for the same reason `handlers` is shared:
    /// the composition root fills it in *after* construction, and a per-manager copy taken at
    /// `manager_for` time would leave whichever worktree manager was built first reporting nothing
    /// forever. See [`ProjectManager::on_session_activity`].
    sessions: SessionActivitySource,
    /// Where live terminal panels are running, for the removal guard. See [`ShellCwdProbe`].
    shell_cwds: ShellCwdSource,
    /// Where plugin-supplied file status comes from. See [`FileStatusSlot`].
    file_status: FileStatusSlot,
    create_watcher: CreateWorktreeWatcher,
    /// Shared as an `Arc` because every watcher callback publishes through it, and a watcher
    /// outlives the `start_watcher` call that built it. Cloning the *contents* into the callback
    /// instead would freeze the handler list at watcher-creation time, which is wrong: the
    /// composition root registers its handler after building the manager.
    handlers: Arc<Mutex<Vec<ProjectEventSink>>>,
    worktree_managers: Mutex<HashMap<String, Arc<WorktreeManager>>>,
    project_by_worktree_id: Mutex<HashMap<String, String>>,
    /// Every worktree this daemon has seen, by id. See [`ProjectManager::known_worktrees`].
    worktrees_by_id: Mutex<HashMap<String, WorktreeInfo>>,
    watchers: Mutex<HashMap<String, Arc<dyn ProjectWorktreeWatcher>>>,
    /// `hydratePromise ??= registry.hydrate()` — hydration happens once, and every command waits
    /// for the same one rather than racing a second read of `state.json`.
    hydrated: tokio::sync::OnceCell<()>,
    /// Held across a registry write **and** the announcements it produces (#914).
    ///
    /// A move is a registry write plus a batch of lifecycle events, and two of them running at once
    /// could interleave: the second to mutate might persist or announce first, and a client applying
    /// events in arrival order would end on the older filing. Adds and removes are rare and human-
    /// paced, so making them take turns costs nothing anyone can see.
    writes: tokio::sync::Mutex<()>,
}

impl ProjectManager {
    #[must_use]
    pub fn new(deps: ProjectManagerDeps) -> Self {
        Self {
            registry: ProjectRegistry::new(
                Arc::clone(&deps.vcs),
                Arc::clone(&deps.store),
                Arc::clone(&deps.new_id),
            ),
            vcs: deps.vcs,
            worktree_root: deps.worktree_root,
            new_id: deps.new_id,
            sessions: SessionActivitySource::default(),
            shell_cwds: ShellCwdSource::default(),
            file_status: FileStatusSlot::default(),
            create_watcher: deps.create_watcher,
            handlers: Arc::new(Mutex::new(Vec::new())),
            worktree_managers: Mutex::new(HashMap::new()),
            project_by_worktree_id: Mutex::new(HashMap::new()),
            worktrees_by_id: Mutex::new(HashMap::new()),
            watchers: Mutex::new(HashMap::new()),
            hydrated: tokio::sync::OnceCell::new(),
            writes: tokio::sync::Mutex::new(()),
        }
    }

    /// Announce folders whose filing changed as a side effect of a move or a removal (#914).
    fn emit_refiled(&self, projects: Vec<ProjectInfo>) {
        for project in projects {
            self.emit(ProjectEvent::Project(ProjectLifecycle {
                r#type: ProjectLifecycle::TYPE.to_string(),
                change: ProjectLifecycleChange::Added,
                project,
                request_id: None,
            }));
        }
    }

    pub fn on_event(&self, handler: ProjectEventSink) {
        self.handlers.lock().expect("handlers").push(handler);
    }

    /// Tell this manager how to read the session roster, so `WorktreeInfo.lastActivityAt` can be
    /// answered from it.
    ///
    /// Unwired, every worktree reports no activity. That is the honest default and the safe one:
    /// the field's whole defect was that it always had a value (#367).
    pub fn on_session_activity(&self, probe: SessionActivityProbe) {
        self.sessions.set(probe);
    }

    /// Tell this manager how to see the live **terminal panels**, so `worktree.remove` refuses a
    /// checkout one of them is running in (#1138). See [`ShellCwdProbe`] for why it is separate from
    /// [`ProjectManager::on_session_activity`] and why unwired is the wrong default here.
    pub fn on_shell_cwds(&self, probe: ShellCwdProbe) {
        self.shell_cwds.set(probe);
    }

    /// Install the plugin file-status source every worktree watcher asks first. See
    /// [`FileStatusSlot`]; watchers already running see it on their next refresh.
    pub fn on_file_status(&self, source: Arc<dyn FileStatusSource>) {
        self.file_status.set(source);
    }

    /// The installed plugin file-status source, for a direct `vcs.status` read.
    #[must_use]
    pub fn file_status_source(&self) -> Option<Arc<dyn FileStatusSource>> {
        self.file_status.get()
    }

    /// What the installed shell probe answers, for a test that has to know the wiring is real.
    ///
    /// Not a production accessor: the guard is the only caller that matters, and it asks the source
    /// directly (`WorktreeManager::remove`). This exists so `cadred`'s composition-root test can
    /// assert on the *wiring* rather than on a removal it would have to arrange a whole agent for.
    #[must_use]
    pub fn shell_cwds_for_test(&self) -> Vec<String> {
        self.shell_cwds.query()
    }

    /// Resolve the registration root without registering a project or writing state.
    pub async fn inspect_root(
        &self,
        path: &str,
    ) -> Result<cadre_vcs::registry::VcsDetection, ProjectError> {
        self.registry.inspect_root(path).await
    }

    /// Handle one project/worktree command.
    ///
    /// Never returns an error: failures are answered on the reply channel rather than
    /// tearing down the connection.
    pub async fn handle(&self, command: ProjectCommand, reply: &Reply) {
        let request_id = match &command {
            ProjectCommand::WorktreeCreate { request_id, .. }
            | ProjectCommand::WorktreeRemove { request_id, .. } => request_id.clone(),
            // `project.add` carries one too, but its refusal has always gone out bare and the
            // client's fallback for that is what it is built around; see `cadred::projects`.
            _ => None,
        };
        if let Err(error) = self.dispatch(command, reply).await {
            reply.error(&error.to_string(), request_id);
        }
    }

    async fn dispatch(&self, command: ProjectCommand, reply: &Reply) -> Result<(), ProjectError> {
        self.ensure_hydrated().await?;
        match command {
            ProjectCommand::ProjectList => {
                reply.projects(self.registry.list());
            }
            ProjectCommand::ProjectAdd {
                machine_id,
                path,
                request_id,
                parent_project_id,
            } => {
                let _turn = self.writes.lock().await;
                let outcome = self
                    .registry
                    .add_filed(&machine_id, &path, parent_project_id.as_deref())
                    .await?;
                // The folders a move re-filed go out first, so by the time the caller's own answer
                // (the one carrying its `requestId`) lands, the store already holds the whole move.
                // `added` is the upsert every client already applies (`store.ts`), so a re-filing
                // needs no lifecycle change of its own.
                self.emit_refiled(outcome.changed);
                let project = outcome.project;
                self.emit(ProjectEvent::Project(ProjectLifecycle {
                    r#type: ProjectLifecycle::TYPE.to_string(),
                    change: ProjectLifecycleChange::Added,
                    project,
                    request_id,
                }));
            }
            ProjectCommand::ProjectRemove { project_id } => {
                let _turn = self.writes.lock().await;
                let project = self.require_project(&project_id)?;
                self.stop_project_watchers(&project_id).await;
                let refiled = self.registry.remove(&project_id).await?;
                self.worktree_managers
                    .lock()
                    .expect("worktree managers")
                    .remove(&project_id);
                self.emit(ProjectEvent::Project(ProjectLifecycle {
                    r#type: ProjectLifecycle::TYPE.to_string(),
                    change: ProjectLifecycleChange::Removed,
                    project,
                    request_id: None,
                }));
                self.emit_refiled(refiled);
            }
            ProjectCommand::ProjectReconnect { project_id } => {
                let project = self.require_project(&project_id)?;
                let provider = self.require_provider(&project)?;
                let health = provider
                    .health(
                        std::path::Path::new(&project.path),
                        project.vcs.config.as_ref(),
                    )
                    .await?;
                self.emit(ProjectEvent::Project(ProjectLifecycle {
                    r#type: ProjectLifecycle::TYPE.to_string(),
                    change: ProjectLifecycleChange::Health,
                    project: ProjectInfo { health, ..project },
                    request_id: None,
                }));
            }
            ProjectCommand::WorktreeList { project_id, sizes } => {
                let project = self.require_project(&project_id)?;
                let worktrees = self
                    .manager_for(&project)?
                    .list_judged(&project, sizes)
                    .await?;
                self.reconcile(&project, &worktrees);
                // A missing checkout has no directory to watch, and notify refuses to watch one —
                // which used to fail the whole listing (#1138).
                for worktree in worktrees.iter().filter(|w| w.missing != Some(true)) {
                    self.start_watcher(&project, worktree).await?;
                }
                reply.worktrees(project_id, worktrees);
            }
            ProjectCommand::WorktreeCreate {
                project_id,
                git_ref,
                base,
                request_id,
            } => {
                let project = self.require_project(&project_id)?;
                let worktree = self
                    .manager_for(&project)?
                    .create(&project, &git_ref, base.as_deref())
                    .await?;
                self.record(&project, &worktree);
                self.start_watcher(&project, &worktree).await?;
                self.emit(ProjectEvent::Worktree(WorktreeLifecycle {
                    r#type: WorktreeLifecycle::TYPE.to_string(),
                    change: WorktreeLifecycleChange::Created,
                    worktree,
                    request_id,
                }));
            }
            ProjectCommand::WorktreeRemove {
                worktree_id,
                delete_ref,
                force,
                only_if_idle,
                request_id,
            } => {
                let (project, manager) = self.find_worktree(&worktree_id).await?;
                let worktree = manager
                    .remove(&project, &worktree_id, delete_ref, force, only_if_idle)
                    .await?;
                self.stop_watcher(&worktree_id).await;
                self.project_by_worktree_id
                    .lock()
                    .expect("worktree index")
                    .remove(&worktree_id);
                self.worktrees_by_id
                    .lock()
                    .expect("worktrees")
                    .remove(&worktree_id);
                self.emit(ProjectEvent::Worktree(WorktreeLifecycle {
                    r#type: WorktreeLifecycle::TYPE.to_string(),
                    change: WorktreeLifecycleChange::Removed,
                    worktree,
                    request_id,
                }));
            }
            ProjectCommand::WorktreeMerge { worktree_id, into } => {
                let (project, manager) = self.find_worktree(&worktree_id).await?;
                let (worktree, result) = manager
                    .merge(&project, &worktree_id, into.as_deref())
                    .await?;
                if !result.ok {
                    return Err(ProjectError::Refused(
                        result
                            .message
                            .unwrap_or_else(|| "worktree merge failed".into()),
                    ));
                }
                self.emit(ProjectEvent::Worktree(WorktreeLifecycle {
                    r#type: WorktreeLifecycle::TYPE.to_string(),
                    change: WorktreeLifecycleChange::Merged,
                    worktree,
                    request_id: None,
                }));
            }
            ProjectCommand::WorktreeOpenReview { worktree_id } => {
                // Validation only: the review UI is the client's, and this exists so an unknown
                // worktree id is refused here rather than opening nothing there.
                self.find_worktree(&worktree_id).await?;
            }
        }
        Ok(())
    }

    /// The projects known right now, synchronously.
    ///
    /// D2's grants are roots, and a project is one. `FsAuthorizer` re-reads its root list per
    /// request so a project added mid-session becomes reachable immediately — which rules out an
    /// async accessor, and rules out a snapshot taken at wiring time. Empty until the registry has
    /// hydrated, which fails closed: no roots means no access.
    #[must_use]
    pub fn list_projects(&self) -> Vec<ProjectInfo> {
        self.registry.list()
    }

    /// Every worktree this daemon has seen, **that still exists on disk**, synchronously.
    ///
    /// *"That still exists"* is part of the answer and not a filter a caller could do instead: the
    /// consumer is a *filesystem grant list* (see below), and a path granted because of a directory
    /// that is gone is a grant for whatever is put at that path next — a worktree removed outside
    /// CADRE, its directory recreated by something else, and every principal on this machine can read
    /// it. The `missing` rows stay in the registry (a reader has to be able to see and clear them),
    /// and they are not roots. (Raised by an independent review.)
    ///
    /// The companion to [`ProjectManager::list_projects`], and it exists for the same consumer:
    /// D2 grants a *worktree* as a root in its own right, and a sidecar worktree lives outside its
    /// project directory (`~/.cadre/worktrees` by default), so a grant list built from projects
    /// alone does not contain it. Without this, opening a file in a worktree is refused until a
    /// session happens to be running there and refused again the moment it ends.
    ///
    /// Synchronous, therefore a cache rather than a query: enumerating worktrees means running the
    /// VCS, and a subprocess per `stat` would undo the pipelining the whole seam is built around.
    #[must_use]
    pub fn known_worktrees(&self) -> Vec<WorktreeInfo> {
        self.worktrees_by_id
            .lock()
            .expect("worktrees")
            .values()
            .filter(|worktree| worktree.missing != Some(true))
            .cloned()
            .collect()
    }

    fn record(&self, project: &ProjectInfo, worktree: &WorktreeInfo) {
        self.project_by_worktree_id
            .lock()
            .expect("worktree index")
            .insert(worktree.worktree_id.clone(), project.project_id.clone());
        self.worktrees_by_id
            .lock()
            .expect("worktrees")
            .insert(worktree.worktree_id.clone(), worktree.clone());
    }

    /// Replace what is known about one project's worktrees with what the VCS just reported.
    ///
    /// Recording without forgetting would leave a worktree removed *outside* CADRE — `git worktree
    /// remove`, a deleted directory — granted as a filesystem root for the life of the daemon, and
    /// a path that is granted because of something that no longer exists is a grant nobody can
    /// reason about. A full listing is the one moment the truth is in hand, so it is also the
    /// moment to drop what the listing does not contain.
    fn reconcile(&self, project: &ProjectInfo, worktrees: &[WorktreeInfo]) {
        let present: Vec<&str> = worktrees
            .iter()
            .map(|worktree| worktree.worktree_id.as_str())
            .collect();
        {
            let mut known = self.worktrees_by_id.lock().expect("worktrees");
            let mut index = self.project_by_worktree_id.lock().expect("worktree index");
            known.retain(|worktree_id, entry| {
                let keep = entry.project_id != project.project_id
                    || present.contains(&worktree_id.as_str());
                if !keep {
                    index.remove(worktree_id);
                }
                keep
            });
        }
        for worktree in worktrees {
            self.record(project, worktree);
        }
    }

    /// # Errors
    /// When the project or worktree is unknown, or the VCS refuses to create the checkout.
    pub async fn resolve_spawn_target(
        &self,
        target: &SpawnTarget,
    ) -> Result<SpawnResolution, ProjectError> {
        self.ensure_hydrated().await?;
        match target {
            SpawnTarget::SpawnTargetProject(target) => {
                let project = self.require_project(&target.project_id)?;
                let worktrees = self.manager_for(&project)?.list(&project).await?;
                self.reconcile(&project, &worktrees);
                let primary = worktrees.iter().find(|worktree| worktree.is_primary);
                Ok(SpawnResolution {
                    cwd: project.path.clone(),
                    project_id: project.project_id,
                    worktree_id: primary.map(|w| w.worktree_id.clone()),
                    git_ref: primary.map(|w| w.r#ref.clone()),
                })
            }
            SpawnTarget::SpawnTargetWorktreeExisting(target) => {
                let (project, manager) = self.find_worktree(&target.worktree_id).await?;
                let worktree = manager
                    .list(&project)
                    .await?
                    .into_iter()
                    .find(|candidate| candidate.worktree_id == target.worktree_id)
                    .ok_or_else(|| {
                        ProjectError::Unknown(format!("unknown worktree {}", target.worktree_id))
                    })?;
                self.record(&project, &worktree);
                Ok(SpawnResolution {
                    cwd: worktree.path.clone(),
                    project_id: project.project_id,
                    worktree_id: Some(worktree.worktree_id),
                    git_ref: Some(worktree.r#ref),
                })
            }
            SpawnTarget::SpawnTargetWorktreeNew(target) => {
                let project = self.require_project(&target.project_id)?;
                let git_ref = target.r#ref.clone().unwrap_or_else(|| self.auto_ref());
                let worktree = self
                    .manager_for(&project)?
                    .create(&project, &git_ref, target.base.as_deref())
                    .await?;
                self.record(&project, &worktree);
                self.start_watcher(&project, &worktree).await?;
                let resolution = SpawnResolution {
                    cwd: worktree.path.clone(),
                    project_id: project.project_id.clone(),
                    worktree_id: Some(worktree.worktree_id.clone()),
                    git_ref: Some(worktree.r#ref.clone()),
                };
                self.emit(ProjectEvent::Worktree(WorktreeLifecycle {
                    r#type: WorktreeLifecycle::TYPE.to_string(),
                    change: WorktreeLifecycleChange::Created,
                    worktree,
                    request_id: None,
                }));
                Ok(resolution)
            }
        }
    }

    pub async fn stop_all(&self) {
        let watchers: Vec<Arc<dyn ProjectWorktreeWatcher>> = {
            let mut map = self.watchers.lock().expect("watchers");
            map.drain().map(|(_, watcher)| watcher).collect()
        };
        futures::future::join_all(watchers.iter().map(|watcher| watcher.stop())).await;
    }

    /// Read the registry off disk now, rather than on whichever command happens to arrive first.
    ///
    /// [`Self::list_projects`] is synchronous and empty until this has run, and until it existed the
    /// only thing that ran it was a *command* handler. That made "which folders are registered" a
    /// question the daemon could not answer during its own boot — and three things ask it there:
    ///
    /// * `purge_unpublishable_mirror_titles`, which deletes every stored title whose folder is not
    ///   registered. Against an empty registry that is the whole table, deterministically, on every
    ///   start: 294 rows in and 0 out on the machine this was reported from, followed by minutes of
    ///   re-derivation. The cache exists to make the first roster carry real names; unhydrated, it
    ///   could never do that.
    /// * `MirrorDiscovery`'s publish scope, which decides a conversation's `binding_id` **once**, in
    ///   `list`. A mirror adopted by the boot sweep against an empty registry is un-published for
    ///   the life of the daemon, and the next start races the same way — so this is the more
    ///   damaging of the two, being silent rather than merely wasteful.
    /// * `FsAuthorizer`'s root list, which fails closed and self-corrects, but refuses real requests
    ///   until it does.
    ///
    /// Cheap enough to await on the boot path: [`super::registry::ProjectRegistry::hydrate`] is a
    /// single `state.json` read, which is why the fix is to call it early rather than to make the
    /// three readers async.
    ///
    /// Idempotent, and safe to call beside the command handlers — it shares their `OnceCell`, so a
    /// boot-time hydrate simply means the first command finds the work already done.
    ///
    /// # Errors
    ///
    /// Whatever reading `state.json` failed with. A caller on the boot path should log and carry on:
    /// an unhydrated registry is the behaviour that predates this method, not a reason to refuse to
    /// start.
    pub async fn hydrate(&self) -> Result<(), ProjectError> {
        self.ensure_hydrated().await
    }

    async fn ensure_hydrated(&self) -> Result<(), ProjectError> {
        // `get_or_try_init` rather than `get_or_init`: a hydrate that fails must be retryable, and
        // an `OnceCell` that stored the failure would make every later command fail with a stale
        // error. This is the TypeScript's one real defect in this file — see the crate report.
        self.hydrated
            .get_or_try_init(|| async { self.registry.hydrate().await })
            .await?;
        Ok(())
    }

    fn emit(&self, event: ProjectEvent) {
        for handler in self.handlers.lock().expect("handlers").iter() {
            handler(&event);
        }
    }

    fn require_project(&self, project_id: &str) -> Result<ProjectInfo, ProjectError> {
        self.registry
            .get(project_id)
            .ok_or_else(|| ProjectError::Unknown(format!("unknown project {project_id}")))
    }

    fn require_provider(
        &self,
        project: &ProjectInfo,
    ) -> Result<Arc<dyn VcsProvider>, ProjectError> {
        self.vcs.resolve(&project.vcs.kind).ok_or_else(|| {
            ProjectError::Unknown(format!("unknown VCS provider {}", project.vcs.kind))
        })
    }

    fn manager_for(&self, project: &ProjectInfo) -> Result<Arc<WorktreeManager>, ProjectError> {
        if let Some(existing) = self
            .worktree_managers
            .lock()
            .expect("worktree managers")
            .get(&project.project_id)
        {
            return Ok(Arc::clone(existing));
        }
        let manager = Arc::new(WorktreeManager::new(
            self.require_provider(project)?,
            self.worktree_root.clone(),
            Arc::clone(&self.new_id),
            self.sessions.clone(),
            self.shell_cwds.clone(),
        ));
        self.worktree_managers
            .lock()
            .expect("worktree managers")
            .insert(project.project_id.clone(), Arc::clone(&manager));
        Ok(manager)
    }

    async fn find_worktree(
        &self,
        worktree_id: &str,
    ) -> Result<(ProjectInfo, Arc<WorktreeManager>), ProjectError> {
        let known = self
            .project_by_worktree_id
            .lock()
            .expect("worktree index")
            .get(worktree_id)
            .cloned();
        if let Some(project_id) = known {
            let project = self.require_project(&project_id)?;
            let manager = self.manager_for(&project)?;
            return Ok((project, manager));
        }
        // Not in the index: ask every project. This is the cold path after a restart, and it runs
        // the VCS once per project, which is why the index exists at all.
        for project in self.registry.list() {
            let manager = self.manager_for(&project)?;
            let worktrees = manager.list(&project).await?;
            if let Some(found) = worktrees
                .into_iter()
                .find(|worktree| worktree.worktree_id == worktree_id)
            {
                self.record(&project, &found);
                return Ok((project, manager));
            }
        }
        Err(ProjectError::Unknown(format!(
            "unknown worktree {worktree_id}"
        )))
    }

    async fn start_watcher(
        &self,
        project: &ProjectInfo,
        worktree: &WorktreeInfo,
    ) -> Result<(), ProjectError> {
        if self
            .watchers
            .lock()
            .expect("watchers")
            .contains_key(&worktree.worktree_id)
        {
            return Ok(());
        }
        let handlers = Arc::clone(&self.handlers);
        let watcher = (self.create_watcher)(WorktreeWatcherOptions {
            provider: self.require_provider(project)?,
            project: project.clone(),
            worktree: worktree.clone(),
            on_status: Arc::new(move |event| {
                for handler in handlers.lock().expect("handlers").iter() {
                    handler(&ProjectEvent::Status(event.clone()));
                }
            }),
            debounce: WorktreeWatcherOptions::DEFAULT_DEBOUNCE,
            file_status: self.file_status.clone(),
        });
        self.watchers
            .lock()
            .expect("watchers")
            .insert(worktree.worktree_id.clone(), Arc::clone(&watcher));
        if let Err(err) = watcher.start().await {
            // Registered before starting and un-registered on failure, so a watcher that threw is
            // not left in the map pretending to run.
            self.watchers
                .lock()
                .expect("watchers")
                .remove(&worktree.worktree_id);
            return Err(err);
        }
        Ok(())
    }

    async fn stop_watcher(&self, worktree_id: &str) {
        let watcher = self.watchers.lock().expect("watchers").remove(worktree_id);
        if let Some(watcher) = watcher {
            watcher.stop().await;
        }
    }

    async fn stop_project_watchers(&self, project_id: &str) {
        let worktree_ids: Vec<String> = self
            .project_by_worktree_id
            .lock()
            .expect("worktree index")
            .iter()
            .filter(|(_, candidate)| candidate.as_str() == project_id)
            .map(|(worktree_id, _)| worktree_id.clone())
            .collect();
        for worktree_id in &worktree_ids {
            self.stop_watcher(worktree_id).await;
        }
        let mut index = self.project_by_worktree_id.lock().expect("worktree index");
        let mut known = self.worktrees_by_id.lock().expect("worktrees");
        for worktree_id in worktree_ids {
            index.remove(&worktree_id);
            known.remove(&worktree_id);
        }
    }

    fn auto_ref(&self) -> String {
        let id = (self.new_id)();
        format!("cadre/{}", &id[..id.len().min(8)])
    }
}

/// Where a spawn should run, and what it belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpawnResolution {
    pub cwd: String,
    pub project_id: String,
    pub worktree_id: Option<String>,
    pub git_ref: Option<String>,
}
