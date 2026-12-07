//! `project.*` and `worktree.*` over a relay binding.
//!
//! [`RelayProjectHost`] is the relay-side twin of [`crate::host::DaemonHost`]'s project branch, and
//! it exists for the same reason [`crate::fs::RelayFsHost`] does: the forwarder's host chain is
//! `RelayFsHost(SharedMachineHost(ManagerHost))`, and `ManagerHost` ends at
//! `SessionManager::handle`, whose `match` closes with `_ => {}`. So the nine commands
//! `ProjectManager` answers reached a chain that could not answer any of them, and were **dropped
//! without a reply** — the caller's only evidence being its own deadline expiring.
//!
//! That is what the desktop app hit as `project.add timeout: <path>` when spawning into a directory
//! the target machine had not registered yet. `SpawnFlow` awaits `addDaemonProject` before it sends
//! `session.spawn`, so a path chosen through the Browse dialog could be picked but never spawned
//! into: `fs.*` answered — that is `RelayFsHost` — and the write that had to follow it did not.
//!
//! ## Two halves, and fixing one alone still hangs
//!
//! Handling the command is not sufficient. `ProjectManager` reports what it did on **its own**
//! handler list rather than on the session manager's stream, and the bridge between the two lived
//! only in `DaemonHost::on_event` — the local-socket host. `project.add`'s answer *is* a
//! `project.lifecycle{change: "added", requestId}` event, and that is precisely what the client
//! correlates its pending promise against. So a relay host that handled the command and left the
//! bridge alone would do the work, write `state.json`, and still time the caller out.
//!
//! [`RelayProjectHost::subscribe_events`] therefore carries both.
//!
//! ## Why the write gate is stricter than `cadre_fs::can_write`
//!
//! `can_write` admits `collaborator`, and for a file under an already-granted root that is right.
//! It is not right here, because a project is not a file — it is a **root**. `create_fs_manager`
//! builds its grant sources from `ProjectManager::list_projects` and `known_worktrees`, so
//! `project.add` and `worktree.create` widen the filesystem every principal on this machine can
//! reach. A collaborator able to call them could grant themselves any path on the box and then read
//! it back through `fs.readFile` — a wider share than the owner ever agreed to.
//!
//! So the two reads (`project.list`, `worktree.list`) need any role at all, and the **registry**
//! writes (`project.add`, `project.remove`, `project.reconnect`) need `owner`. A refusal is
//! **answered**, never dropped: silence here would be the very bug this module exists to remove.
//!
//! ## The worktree writes need `collaborator`, and that is not the widening above (#1138)
//!
//! `worktree.create`, `worktree.remove`, `worktree.merge` and `worktree.openReview` act on a project
//! the owner already registered. The checkout `worktree.create` makes is not a path the caller
//! chooses: `WorktreeManager::create` puts it at `<worktree_root>/<project>/<slug(ref)>`, under the
//! daemon's own state directory, and `slug` cannot name an ancestor. So the root it adds is one the
//! caller could not have pointed anywhere — which is the property the owner-only rule protects.
//!
//! And a collaborator could already make one: #867 lets a collaborator `session.spawn`, and a spawn
//! whose target is `worktree.new` runs exactly `WorktreeManager::create`. Refusing the same act as a
//! bare command only made the two doors disagree. The #867 table is therefore the rule here too: an
//! observer reads, a collaborator or owner writes. `remove` is destructive, and its guards live
//! where every caller meets them — the daemon refuses the main checkout, a checkout with a live
//! session in it, and a dirty checkout unless `force` was sent.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::{
    Clock, ProjectCommand, ProjectEvent, ProjectManager, Reply, SessionActivity,
    SessionActivityProbe,
};
use cadre_forwarder::host::{BoxFuture, ForwarderHost};
use cadre_forwarder::Caller;
use cadre_fs::is_relay_connection;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, ProjectListResult, Role, SessionEvent,
    SessionEventEvent, SessionState, ShareRole, WorktreeListResult,
};
use cadre_transport::{EventHandler, Subscription};

use crate::host::{project_command, VCS_SESSION_ID};

/// What role a relay caller holds on this machine. `None` means no access at all.
pub type ProjectRoleResolver = Arc<dyn Fn(&Caller) -> Option<Role> + Send + Sync>;

/// The policy [`cadre_fs::local_owner_role_resolver`] applies, over a [`Caller`].
///
/// A connection that did not arrive over a relay reached a loopback socket and is the machine's own
/// user, so it gets `owner`. Everything else is a relay principal whose id the relay stamped, and
/// its role is whatever the machine-level share said — with no fallback, so an unknown principal
/// cannot list projects, let alone add one.
#[must_use]
pub fn machine_role_resolver(manager: &SessionManager) -> ProjectRoleResolver {
    let manager = manager.clone();
    Arc::new(move |caller: &Caller| {
        if !is_relay_connection(caller.connection_id()) {
            return Some(Role::Owner);
        }
        let user_id = caller.identity()?.user_id.as_str();
        manager.machine_role_for(user_id)
    })
}

/// The session roster, as `ProjectManager` needs to see it for `WorktreeInfo.lastActivityAt`.
///
/// The other half of the join #367 asked for, and it can only be built here: `cadre-daemon-support`
/// deliberately depends on nothing of `cadre-daemon` (its `Cargo.toml` says so), so the crate that
/// lists worktrees cannot reach the crate that holds sessions. This is the same inversion
/// [`crate::fs::create_fs_manager`] already performs for the filesystem grant sources, and for the
/// same reason: only a composition root holds both halves.
///
/// **`modifiedAt`, falling back to `startedAt`.** Not a re-derivation from the transcript: the
/// daemon only advances `modified_at` from an event's `ts` while the session is alive
/// (`State::on_emitted`), which is what keeps a mirror's replayed week-old transcript from reading
/// as "now" (#206). Every summary `cadred` publishes carries the field — both constructors set it
/// unconditionally — so the fallback is for a summary from some older peer, not for this daemon's
/// own rows.
///
/// Re-read per call, like every source in `create_fs_manager`, so a worktree listed a second time
/// sees the sessions that started in between.
#[must_use]
pub fn session_activity_probe(manager: &SessionManager) -> SessionActivityProbe {
    let manager = manager.clone();
    Arc::new(move || {
        manager
            .list_session_summaries()
            .into_iter()
            .map(|summary| SessionActivity {
                worktree_id: summary.worktree_id,
                cwd: summary.cwd,
                at: summary.modified_at.unwrap_or(summary.started_at),
                live: matches!(summary.state, SessionState::Alive | SessionState::Occupied),
            })
            .collect()
    })
}

/// The least role that may run this command, per the #867 table.
///
/// The two reads are named as `Observer`, the four worktree writes as `Collaborator`, and everything
/// else falls through to `Owner`: a tenth command added to the protocol is then owner-only until
/// somebody says otherwise, which is the direction this default should fail in.
fn required_role(command: &ClientCommand) -> Role {
    match command {
        ClientCommand::ProjectListCmd(_) | ClientCommand::WorktreeListCmd(_) => Role::Observer,
        ClientCommand::WorktreeCreateCmd(_)
        | ClientCommand::WorktreeRemoveCmd(_)
        | ClientCommand::WorktreeMergeCmd(_)
        | ClientCommand::WorktreeOpenReviewCmd(_) => Role::Collaborator,
        _ => Role::Owner,
    }
}

/// Whether `held` reaches `required`. `Owner > Collaborator > Observer`.
fn role_allows(held: Role, required: Role) -> bool {
    fn rank(role: Role) -> u8 {
        match role {
            Role::Owner => 2,
            Role::Collaborator => 1,
            Role::Observer => 0,
        }
    }
    rank(held) >= rank(required)
}

#[derive(Default)]
struct BindingProjectRoles {
    owner: Option<String>,
    shares: HashMap<String, ShareRole>,
}

/// Bound concurrent read-only project/worktree commands spawned off the relay forwarder's frame
/// loop (`worktree.list`, `project.inspect`). Keeps a burst of `git worktree list` subprocesses
/// from head-of-line blocking `session.list`, `project.list`, or `session.rounds` over relay.
const RELAY_PROJECT_READ_CONCURRENCY: usize = 16;

/// Identity of the relay binding served by a [`RelayProjectHost`], for §C path-ownership checks
/// and per-account `project.list` scoping (#203).
#[derive(Clone)]
pub struct BindingProjectScope {
    pub binding_id: String,
    pub account_id: String,
    pub relay_url: String,
    pub workspace_id: Option<String>,
    pub bindings: crate::attribution::BindingAccounts,
}

/// Answers the nine project/worktree commands for one relay binding, and passes the rest down.
pub struct RelayProjectHost {
    inner: Arc<dyn ForwarderHost>,
    projects: Arc<ProjectManager>,
    // Each uplink publishes its own owner and shares, even when several uplinks use one manager.
    roles: Mutex<BindingProjectRoles>,
    now: Clock,
    /// The live subscriber and the generation that installed it, swapped by
    /// [`ForwarderHost::subscribe_events`] rather than added to.
    ///
    /// **`ProjectManager::on_event` has no unsubscribe** — it appends to a `Vec` that lives as long
    /// as the manager. `RelayForwarder::subscribe_to_daemon` drops its old subscription and takes a
    /// new one on every `start`, and its own doc calls out what two live subscriptions cost: every
    /// event sealed and sent twice. So bridging per subscription would append a handler per restart
    /// and deliver every project event once per `start` this process ever did. One permanent bridge
    /// reading a swappable slot is what makes re-subscription idempotent.
    ///
    /// **The generation is why a stale drop cannot silence a live subscriber.** Nothing orders a
    /// `Subscription`'s drop against the next `subscribe_events`: `subscribe_to_daemon` happens to
    /// release before it re-takes (deliberately — its doc calls that order "the whole of the
    /// guarantee"), but an unconditional `= None` in the drop closure would make this type depend on
    /// that, and a caller who installed B before dropping A would go silent with nothing to say so.
    /// A drop clears the slot only while it still owns it. (Raised by an independent review.)
    handler: Arc<Mutex<Option<(u64, EventHandler)>>>,
    generation: std::sync::atomic::AtomicU64,
    /// Where a folder added over this binding is recorded as this binding's (#203 §C/§D). `None`
    /// records nothing, which leaves every folder to `crate::attribution`'s rule 2.
    owners: Option<Arc<crate::attribution::ProjectOwners>>,
    /// The binding's account/relay/workspace metadata for §C conflict checks and `project.list`
    /// scoping.
    binding_scope: Option<BindingProjectScope>,
    /// Caps spawned read-only `worktree.list` / `project.inspect` tasks.
    read_permits: Arc<tokio::sync::Semaphore>,
}

impl std::fmt::Debug for RelayProjectHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayProjectHost").finish_non_exhaustive()
    }
}

impl RelayProjectHost {
    /// Wrap a host so its binding also answers `project.*` and `worktree.*`.
    ///
    /// `projects` must be **the same** `ProjectManager` the local transport answers with, for the
    /// reason spelled out on `start_forwarders`' `fs` parameter: a second instance would compile,
    /// run, and hand a remote caller a different registry — and therefore a different set of
    /// filesystem roots — than a local client sees.
    ///
    /// **The bridge is registered here, not on first subscribe.** There is then no window in which
    /// this host exists and a project mutation would go unbridged, however short — and the slot,
    /// empty until someone subscribes, is what makes registering this early harmless. (Raised by an
    /// independent review.)
    ///
    /// **Permanent, and bounded rather than freed.** `ProjectManager::on_event` appends to a `Vec`
    /// with no removal, so this registration outlives every subscription and the host itself. That
    /// is one closure per binding per process — the manager outlives them all anyway — and the slot
    /// is what makes a dead host harmless rather than a duplicate delivery. (Raised by an
    /// independent review, as a leak; recorded as bounded rather than fixed, because removing it
    /// would mean an unsubscribe API in the manager for no behavioural gain.)
    ///
    /// **Who sees the events it carries.** Everyone watching this machine. They leave here for the
    /// forwarder's subscriber, which seals a session-less event under the *machine* key
    /// (`RelayForwarder::send_event`), so every principal holding a machine grant can open one —
    /// including an observer. That is the audience the local socket broadcasts to, and the audience
    /// `project.list` and `worktree.list` already answer at any role: `WorktreeInfo` carries the
    /// same `status`, and the changed-file list a `worktree.status` adds on top of it names files an
    /// observer may already `fs.listDir` and `fs.readFile` (`cadre_fs`:
    /// `an_observer_reads_and_may_not_write`). So the write gate below is the boundary that matters
    /// and this is not one. (Raised by an independent review as a disclosure; rejected on that
    /// evidence, and recorded here so it is not re-litigated.)
    #[must_use]
    pub fn new(inner: Arc<dyn ForwarderHost>, projects: Arc<ProjectManager>, now: Clock) -> Self {
        let handler: Arc<Mutex<Option<(u64, EventHandler)>>> = Arc::new(Mutex::new(None));
        let slot = Arc::clone(&handler);
        projects.on_event(Arc::new(move |event: &ProjectEvent| {
            let live = slot.lock().expect("project handler slot poisoned").clone();
            let Some((_, handler)) = live else { return };
            handler(&match event.clone() {
                ProjectEvent::Project(e) => DaemonEvent::ProjectLifecycle(e),
                ProjectEvent::Worktree(e) => DaemonEvent::WorktreeLifecycle(e),
                ProjectEvent::Status(e) => DaemonEvent::WorktreeStatusEvent(e),
            });
        }));
        Self {
            inner,
            projects,
            roles: Mutex::default(),
            now,
            handler,
            generation: std::sync::atomic::AtomicU64::new(0),
            owners: None,
            binding_scope: None,
            read_permits: Arc::new(tokio::sync::Semaphore::new(RELAY_PROJECT_READ_CONCURRENCY)),
        }
    }

    pub(crate) fn role_for(&self, caller: &Caller) -> Option<Role> {
        if !is_relay_connection(caller.connection_id()) {
            return Some(Role::Owner);
        }
        let user_id = caller.identity()?.user_id.as_str();
        let roles = self.roles.lock().expect("project roles poisoned");
        if roles.owner.as_deref() == Some(user_id) {
            return Some(Role::Owner);
        }
        match roles.shares.get(user_id)? {
            ShareRole::Collaborator => Some(Role::Collaborator),
            ShareRole::Observer => Some(Role::Observer),
        }
    }

    /// Record folders added over this binding as its own. See [`crate::attribution`].
    #[must_use]
    pub fn with_owners(mut self, owners: Arc<crate::attribution::ProjectOwners>) -> Self {
        self.owners = Some(owners);
        self
    }

    /// Attach this binding's account/relay/workspace identity for §C cross-account refusal and
    /// `project.list` scoping (#203).
    #[must_use]
    pub fn with_binding_scope(mut self, scope: BindingProjectScope) -> Self {
        self.binding_scope = Some(scope);
        self
    }

    /// The reply channel `ProjectManager` writes its answers to, for this caller alone.
    fn reply_for(&self, caller: &Caller) -> Reply {
        let for_projects = caller.clone();
        let for_worktrees = caller.clone();
        let for_error = caller.clone();
        let now = Arc::clone(&self.now);
        Reply {
            projects: Box::new(move |projects| {
                for_projects.reply(DaemonEvent::ProjectListResult(ProjectListResult {
                    r#type: ProjectListResult::TYPE.to_string(),
                    projects,
                }));
            }),
            worktrees: Box::new(move |project_id, worktrees| {
                for_worktrees.reply(DaemonEvent::WorktreeListResult(WorktreeListResult {
                    r#type: WorktreeListResult::TYPE.to_string(),
                    project_id,
                    worktrees,
                }));
            }),
            error: Box::new(move |message, request_id| {
                // The failed command's own correlation when it carried one (`worktree.create` and
                // `worktree.remove` do, #1138), and `None` otherwise. See [`vcs_error`].
                for_error.reply(vcs_error(message, request_id, &now));
            }),
        }
    }
}

/// A failure on the out-of-band `vcs` stream, as `DaemonHost` spells it — plus the correlation, when
/// the refused command carried one.
///
/// **`request_id` is what keeps one refusal from cancelling somebody else's add.** A client awaiting
/// a `project.add` has only the lifecycle broadcast to settle on, and a refused add produces none —
/// so the client has to treat this error as the answer, and without an id the only thing it can do
/// is give up on *every* add it has outstanding. `ProjectManager`'s own failures still arrive with
/// `None` here (its error channel is a bare message), which is why the client keeps that fallback;
/// the refusal this module raises is correlated, so it rejects exactly the one add it refused.
/// (Raised by an independent review.)
fn vcs_error(message: &str, request_id: Option<String>, now: &Clock) -> DaemonEvent {
    vcs_error_data(serde_json::json!({ "message": message }), request_id, now)
}

fn vcs_error_data(data: serde_json::Value, request_id: Option<String>, now: &Clock) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        // Out of band: this event belongs to no session's numbered stream, so it must not consume a
        // seq any client is using to detect gaps.
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent {
            kind: EventKind::Error,
            data: Some(data),
        },
    })
}

/// The correlation a refused command was carrying, if any.
///
/// Three of the nine have one: `project.add`, `worktree.create` and `worktree.remove` — the ones the
/// desktop client *awaits*, and the id exists because those promises need it.
fn command_request_id(command: &ClientCommand) -> Option<String> {
    match command {
        ClientCommand::ProjectAddCmd(cmd) => cmd.request_id.clone(),
        ClientCommand::WorktreeCreateCmd(cmd) => cmd.request_id.clone(),
        ClientCommand::WorktreeRemoveCmd(cmd) => cmd.request_id.clone(),
        _ => None,
    }
}

/// What a `project.add` or `project.remove` actually changed in the registry, for the owner index.
///
/// Read as a **before/after difference** rather than from the command, for two reasons an
/// independent review raised: an add that the registry refused, or that named a folder already
/// registered, must not re-own anything -- only a project this command newly registered is the
/// caller's; and an add of a subdirectory or a linked worktree registers the *repository root*, so
/// the path to record is the stored one, not the one the caller sent.
///
/// An addition is also held to **the path this command asked for**: only a newly registered
/// project containing it is this add's. Without that, an add on another surface finishing in the
/// same window would be recorded as this caller's too. (Raised by an independent review.)
pub(crate) struct OwnerChanges {
    known: std::collections::HashSet<String>,
    adding: Option<String>,
    removing: Option<(String, String)>,
}

impl OwnerChanges {
    pub(crate) fn before(projects: &ProjectManager, command: &ProjectCommand) -> Self {
        let listed = projects.list_projects();
        let removing = match command {
            ProjectCommand::ProjectRemove { project_id } => listed
                .iter()
                .find(|project| project.project_id == *project_id)
                .map(|project| (project.project_id.clone(), project.path.clone())),
            _ => None,
        };
        let adding = match command {
            ProjectCommand::ProjectAdd { path, .. } => Some(path.clone()),
            _ => None,
        };
        Self {
            known: listed
                .into_iter()
                .map(|project| project.project_id)
                .collect(),
            adding,
            removing,
        }
    }

    /// `(newly registered paths, removed paths)`.
    pub(crate) fn after(self, projects: &ProjectManager) -> (Vec<String>, Vec<String>) {
        let listed = projects.list_projects();
        let added = match &self.adding {
            Some(requested) => {
                let requested = crate::attribution::key(requested);
                listed
                    .iter()
                    .filter(|project| !self.known.contains(&project.project_id))
                    .filter(|project| {
                        let root = crate::attribution::key(&project.path);
                        !root.is_empty() && requested.starts_with(&root)
                    })
                    .map(|project| project.path.clone())
                    .collect()
            }
            None => Vec::new(),
        };
        let removed = self
            .removing
            .filter(|(id, _)| !listed.iter().any(|project| project.project_id == *id))
            .map(|(_, path)| path)
            .into_iter()
            .collect();
        (added, removed)
    }
}

impl ForwarderHost for RelayProjectHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    /// Both streams on one subscription: the wrapped host's, and `ProjectManager`'s.
    ///
    /// Dropping this releases the inner subscription and clears the slot the permanent bridge reads,
    /// so a released subscriber stops receiving project events without the bridge being removed —
    /// which it cannot be. It clears the slot only while it still *owns* it, so a late drop of a
    /// superseded subscription cannot silence the one that replaced it. See [`Self::handler`].
    fn subscribe_events(&self, handler: EventHandler) -> Subscription {
        let inner = self.inner.subscribe_events(Arc::clone(&handler));
        let mine = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        *self.handler.lock().expect("project handler slot poisoned") = Some((mine, handler));
        let slot = Arc::clone(&self.handler);
        Subscription::new(move || {
            let mut live = slot.lock().expect("project handler slot poisoned");
            if live
                .as_ref()
                .is_some_and(|(generation, _)| *generation == mine)
            {
                *live = None;
            }
            drop(live);
            drop(inner);
        })
    }

    fn handle<'a>(
        &'a self,
        command: cadre_protocol::generated::ClientCommand,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let ClientCommand::ProjectInspectCmd(cmd) = command {
                if self.role_for(caller) != Some(Role::Owner) {
                    caller.reply(vcs_error(
                        "Only the machine owner can inspect unregistered folders.",
                        Some(cmd.request_id.clone()),
                        &self.now,
                    ));
                    return;
                }
                let Ok(permit) = Arc::clone(&self.read_permits).acquire_owned().await else {
                    return;
                };
                let projects = Arc::clone(&self.projects);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    caller.reply(crate::game_inspect::answer(&projects, &cmd).await);
                });
                return;
            }
            let Some(project_command) = project_command(&command) else {
                // Awaited, not spawned, for the reason `RelayFsHost` gives: `ForwarderHost::handle`
                // is async precisely so one connection's commands stay in arrival order.
                self.inner.handle(command, caller).await;
                return;
            };
            let required = required_role(&command);
            let held = self.role_for(caller);
            if !held.is_some_and(|held| role_allows(held, required)) {
                // Answered rather than dropped. A refusal the caller cannot see is
                // indistinguishable from the silence this module exists to remove.
                let denied_read = match &command {
                    ClientCommand::ProjectListCmd(_) => Some((
                        "project.list",
                        "Your account does not have access to list projects on this machine.",
                    )),
                    ClientCommand::WorktreeListCmd(_) => Some((
                        "worktree.list",
                        "Your account does not have access to list worktrees on this machine.",
                    )),
                    _ => None,
                };
                if let Some((operation, message)) = denied_read {
                    caller.reply(vcs_error_data(
                        serde_json::json!({ "message": message, "operation": operation }),
                        None,
                        &self.now,
                    ));
                    return;
                }
                let message = if held.is_none() && required == Role::Collaborator {
                    "your account does not have access to change worktrees on this machine"
                } else if required == Role::Owner {
                    "only the machine's owner can change its projects"
                } else {
                    "observer role is read-only: changing worktrees on this machine needs the \
                     collaborator or owner role"
                };
                caller.reply(vcs_error(message, command_request_id(&command), &self.now));
                return;
            }
            if matches!(project_command, ProjectCommand::WorktreeList { .. }) {
                let Ok(permit) = Arc::clone(&self.read_permits).acquire_owned().await else {
                    return;
                };
                let projects = Arc::clone(&self.projects);
                let reply = self.reply_for(caller);
                tokio::spawn(async move {
                    let _permit = permit;
                    projects.handle(project_command, &reply).await;
                });
                return;
            }
            if matches!(project_command, ProjectCommand::ProjectList) {
                if let (Some(owners), Some(binding_id)) =
                    (&self.owners, caller.ctx().binding_id.as_deref())
                {
                    let enrolled = self
                        .binding_scope
                        .as_ref()
                        .map(|s| (s.bindings)())
                        .unwrap_or_default();
                    let caller_account = self
                        .binding_scope
                        .as_ref()
                        .map(|s| s.account_id.as_str())
                        .filter(|s| !s.is_empty());
                    let scoped: Vec<_> = self
                        .projects
                        .list_projects()
                        .into_iter()
                        .filter(|p| {
                            owners.visible_to_binding(
                                &p.path,
                                binding_id,
                                caller_account,
                                &enrolled,
                            )
                        })
                        .collect();
                    caller.reply(DaemonEvent::ProjectListResult(ProjectListResult {
                        r#type: ProjectListResult::TYPE.to_string(),
                        projects: scoped,
                    }));
                    return;
                }
            }
            // Hold the machine-global claim lock across `check_claim -> handle -> record_claim`
            // on `project.add` so two accounts racing to claim the same directory cannot both pass
            // `check_claim` (#203 §C).
            let _claim_guard = match (&project_command, &self.owners) {
                (ProjectCommand::ProjectAdd { .. }, Some(owners)) => {
                    Some(owners.lock_claims().await)
                }
                _ => None,
            };
            if let ProjectCommand::ProjectAdd { ref path, .. } = project_command {
                if let (Some(owners), Some(binding_id)) =
                    (&self.owners, caller.ctx().binding_id.as_deref())
                {
                    let enrolled = self
                        .binding_scope
                        .as_ref()
                        .map(|s| (s.bindings)())
                        .unwrap_or_default();
                    let caller_account = self
                        .binding_scope
                        .as_ref()
                        .map(|s| s.account_id.as_str())
                        .filter(|s| !s.is_empty());
                    // Check both the requested path and (when inside a git worktree) its main
                    // checkout root so a second account cannot bypass §C via a linked worktree
                    // or symlink.
                    let mut candidates = vec![path.clone()];
                    if let Some(main_root) =
                        cadre_vcs::repo_root::main_checkout_root(std::path::Path::new(path))
                    {
                        candidates.push(main_root.display().to_string());
                    }
                    for candidate in &candidates {
                        if let Err(conflict) =
                            owners.check_claim(candidate, binding_id, caller_account, &enrolled)
                        {
                            caller.reply(vcs_error(
                                &conflict.to_string(),
                                command_request_id(&command),
                                &self.now,
                            ));
                            return;
                        }
                    }
                }
            }
            let changes = OwnerChanges::before(&self.projects, &project_command);
            self.projects
                .handle(project_command, &self.reply_for(caller))
                .await;
            if let (Some(owners), Some(binding_id)) =
                (&self.owners, caller.ctx().binding_id.as_deref())
            {
                let (added, removed) = changes.after(&self.projects);
                for path in &added {
                    if let Some(scope) = &self.binding_scope {
                        owners.record_claim(crate::attribution::PathOwnership {
                            path: path.clone(),
                            canonical_path: Some(crate::attribution::canonical_path(path)),
                            binding_id: binding_id.to_owned(),
                            account_id: (!scope.account_id.is_empty())
                                .then(|| scope.account_id.clone()),
                            relay_url: (!scope.relay_url.is_empty())
                                .then(|| scope.relay_url.clone()),
                            workspace_id: scope.workspace_id.clone(),
                        });
                    } else {
                        owners.record(path, binding_id);
                    }
                }
                for path in &removed {
                    owners.forget(path);
                }
            }
        })
    }

    /// The inner host's answer, unchanged: this decorator has no bulk path of its own.
    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: cadre_transport::BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: ShareRole) {
        self.roles
            .lock()
            .expect("project roles poisoned")
            .shares
            .insert(user_id.to_owned(), role);
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.roles.lock().expect("project roles poisoned").owner = Some(user_id.to_owned());
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.roles
            .lock()
            .expect("project roles poisoned")
            .shares
            .remove(user_id);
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

    fn rotate_archive_session_key(&self, session_id: &str) {
        self.inner.rotate_archive_session_key(session_id);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{
        BinaryFrameHeader, ProjectAddCmd, ProjectLifecycleChange, ProjectListCmd, SessionStatus,
    };
    use std::sync::Mutex;

    fn manager() -> SessionManager {
        SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )))
    }

    fn tempdir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-projects-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn project_manager(state_dir: &std::path::Path) -> Arc<ProjectManager> {
        Arc::new(ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                // Git then `none`, the order `create_vcs_registry` registers -- and not
                // `default_registry`, whose Perforce probe would ask a `p4 info` about a temp dir.
                // An empty registry claims nothing, so every `project.add` here would be refused with
                // "none VCS provider is not registered" and the test would look like the bug it is
                // meant to catch.
                vcs: Arc::new({
                    let mut registry = cadre_vcs::VcsRegistry::new();
                    registry.register(Arc::new(cadre_vcs::GitProvider::default()));
                    registry.register(Arc::new(cadre_vcs::NoneProvider));
                    registry
                }),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    state_dir.join("state.json"),
                )),
                worktree_root: Some(state_dir.join("worktrees")),
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ))
    }

    /// One relay caller's reply channel.
    #[derive(Default)]
    struct Wire {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl Wire {
        /// A relay-stamped caller, spelled as `RelayForwarder::caller_for` spells it.
        fn caller(self: &Arc<Self>, user_id: &str) -> Caller {
            let events = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: format!("relay:m1:{user_id}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: user_id.to_string(),
                        name: user_id.to_string(),
                        avatar: None,
                    }),
                    binding_id: Some("b1".to_string()),
                    local: false,
                    reply: Arc::new(move |event| events.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| {
                    unreachable!("no bulk payload on this path")
                }),
            )
        }

        /// A loopback caller: no relay prefix, no relay-stamped identity.
        fn local_caller(self: &Arc<Self>) -> Caller {
            let events = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: "local-1".to_string(),
                    identity: None,
                    binding_id: None,
                    local: false,
                    reply: Arc::new(move |event| events.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| {
                    unreachable!("no bulk payload on this path")
                }),
            )
        }

        fn errors(&self) -> Vec<String> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::SessionEvent(e) if e.session_id == VCS_SESSION_ID => Some(
                        e.event
                            .data
                            .as_ref()
                            .and_then(|d| d.get("message"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    ),
                    _ => None,
                })
                .collect()
        }

        /// The correlation each `vcs` error carried, in the same order as [`Wire::errors`].
        fn error_request_ids(&self) -> Vec<Option<String>> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::SessionEvent(e) if e.session_id == VCS_SESSION_ID => {
                        Some(e.request_id.clone())
                    }
                    _ => None,
                })
                .collect()
        }

        fn project_lists(&self) -> Vec<cadre_protocol::generated::ProjectListResult> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::ProjectListResult(r) => Some(r.clone()),
                    _ => None,
                })
                .collect()
        }
    }

    /// The chain `start_forwarders` builds, minus the layers this module is not about.
    fn host(manager: &SessionManager, projects: &Arc<ProjectManager>) -> RelayProjectHost {
        RelayProjectHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            Arc::clone(projects),
            cadre_daemon_support::projects::iso_clock(),
        )
    }

    /// Everything a subscriber heard, in order.
    fn recorder() -> (EventHandler, Arc<Mutex<Vec<DaemonEvent>>>) {
        let heard = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&heard);
        let handler: EventHandler =
            Arc::new(move |event: &DaemonEvent| sink.lock().unwrap().push(event.clone()));
        (handler, heard)
    }

    fn added(
        heard: &Arc<Mutex<Vec<DaemonEvent>>>,
    ) -> Vec<cadre_protocol::generated::ProjectLifecycle> {
        heard
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::ProjectLifecycle(e) if e.change == ProjectLifecycleChange::Added => {
                    Some(e.clone())
                }
                _ => None,
            })
            .collect()
    }

    fn add(path: &std::path::Path, request_id: &str) -> ClientCommand {
        ClientCommand::ProjectAddCmd(ProjectAddCmd {
            parent_project_id: None,
            r#type: ProjectAddCmd::TYPE.to_string(),
            machine_id: "m1".to_string(),
            path: path.display().to_string(),
            request_id: Some(request_id.to_string()),
        })
    }

    #[tokio::test]
    async fn folder_inspection_is_owner_only_read_only_and_correlated() {
        let state = tempdir("inspect-state");
        let folder = tempdir("inspect-folder");
        std::fs::write(folder.join("project.godot"), "original").unwrap();
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        host.set_machine_owner("u-owner");
        let command = || {
            ClientCommand::ProjectInspectCmd(cadre_protocol::generated::ProjectInspectCmd {
                r#type: "project.inspect".to_string(),
                machine_id: "m1".to_string(),
                path: folder.display().to_string(),
                request_id: "inspect-request".to_string(),
            })
        };
        let denied = Arc::new(Wire::default());
        host.handle(command(), &denied.caller("untrusted")).await;
        assert_eq!(denied.errors().len(), 1);
        assert!(
            matches!(&denied.events.lock().unwrap()[0], DaemonEvent::SessionEvent(event) if event.request_id.as_deref() == Some("inspect-request"))
        );
        let owner = Arc::new(Wire::default());
        host.handle(command(), &owner.caller("u-owner")).await;
        // `project.inspect` is spawned off the forwarder's frame loop so folder scans never
        // head-of-line block session/project listing; wait briefly for the reply to land.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while owner.events.lock().unwrap().is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            matches!(&owner.events.lock().unwrap()[0], DaemonEvent::ProjectInspectResult(result)
            if result.request_id == "inspect-request" && result.inspection.as_ref().is_some_and(|inspection| serde_json::to_value(&inspection.candidates[0]).unwrap()["engine"] == "godot"))
        );
        assert!(projects.list_projects().is_empty());
        assert!(!state.join("state.json").exists());
        assert_eq!(
            std::fs::read_to_string(folder.join("project.godot")).unwrap(),
            "original"
        );
        let _ = std::fs::remove_dir_all(state);
        let _ = std::fs::remove_dir_all(folder);
    }

    /// **The defect this module exists to remove.** `project.add` over a binding was dropped without
    /// a reply, because the chain ended at `SessionManager::handle`'s `_ => {}`.
    ///
    /// The assertion is on the *lifecycle broadcast*, not on the registry, deliberately: the desktop
    /// client's pending `addDaemonProject` promise settles on `project.lifecycle{added, requestId}`
    /// and on nothing else, so a fix that registered the project and left the bridge unwired would
    /// still time the caller out at ten seconds. Both halves or neither.
    #[tokio::test]
    async fn the_owner_adds_a_project_over_a_binding_and_hears_the_lifecycle_event() {
        let state = tempdir("owner-add");
        let project_dir = tempdir("owner-add-project");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        host.set_machine_owner("u-owner");

        let (handler, heard) = recorder();
        let _subscription = host.subscribe_events(handler);

        let wire = Arc::new(Wire::default());
        host.handle(add(&project_dir, "req-7"), &wire.caller("u-owner"))
            .await;

        let lifecycle = added(&heard);
        assert_eq!(
            lifecycle.len(),
            1,
            "no project.lifecycle reached the uplink: {:?}",
            wire.errors()
        );
        assert_eq!(
            lifecycle[0].request_id.as_deref(),
            Some("req-7"),
            "the request id the client correlates its promise against was lost"
        );
        assert_eq!(
            projects.list_projects().len(),
            1,
            "the project was not registered"
        );
        assert!(
            wire.errors().is_empty(),
            "the owner was refused: {:?}",
            wire.errors()
        );
    }

    /// #203 SD: a folder added over a binding is recorded as that binding's, so a session later
    /// started in it is routed there rather than to the first binding; removing it over the same
    /// binding forgets it, and a refused add records nothing.
    #[tokio::test]
    async fn a_folder_added_over_a_binding_is_recorded_as_that_bindings() {
        let state = tempdir("owner-record");
        let project_dir = tempdir("owner-record-project");
        let manager = manager();
        let projects = project_manager(&state);
        let owners = Arc::new(crate::attribution::ProjectOwners::load(&state));
        let host = host(&manager, &projects).with_owners(Arc::clone(&owners));
        host.set_machine_owner("u-owner");
        let wire = Arc::new(Wire::default());

        // A stranger is refused, and claims nothing.
        host.handle(add(&project_dir, "req-refused"), &wire.caller("u-stranger"))
            .await;
        assert_eq!(owners.owner_of(&project_dir.display().to_string()), None);

        host.handle(add(&project_dir, "req-add"), &wire.caller("u-owner"))
            .await;
        let inside = project_dir.join("src").display().to_string();
        assert_eq!(owners.owner_of(&inside).as_deref(), Some("b1"));
        assert_eq!(
            crate::attribution::ProjectOwners::load(&state)
                .owner_of(&inside)
                .as_deref(),
            Some("b1"),
            "persisted"
        );

        let project_id = projects.list_projects()[0].project_id.clone();
        host.handle(
            ClientCommand::ProjectRemoveCmd(cadre_protocol::generated::ProjectRemoveCmd {
                r#type: cadre_protocol::generated::ProjectRemoveCmd::TYPE.to_string(),
                project_id,
            }),
            &wire.caller("u-owner"),
        )
        .await;
        assert!(projects.list_projects().is_empty());
        assert_eq!(owners.owner_of(&inside), None, "forgotten with the folder");
    }

    /// Raised by the independent review: another surface's add finishing between this command's
    /// snapshot and its result must not be recorded as this caller's. Only the new project that
    /// contains the path this add asked for is.
    #[tokio::test]
    async fn a_concurrent_add_elsewhere_is_not_recorded_as_this_callers() {
        let state = tempdir("owner-concurrent");
        let mine = tempdir("owner-concurrent-mine");
        let theirs = tempdir("owner-concurrent-theirs");
        let projects = project_manager(&state);
        let reply = Reply::discarding();
        let to_command = |dir: &std::path::Path| ProjectCommand::ProjectAdd {
            machine_id: "m1".to_owned(),
            path: dir.display().to_string(),
            request_id: None,
            parent_project_id: None,
        };
        let changes = OwnerChanges::before(&projects, &to_command(&mine));
        // The other surface's add lands first, then this one.
        projects.handle(to_command(&theirs), &reply).await;
        projects.handle(to_command(&mine), &reply).await;
        let (added, removed) = changes.after(&projects);
        assert_eq!(added.len(), 1, "{added:?}");
        assert!(
            crate::attribution::key(&added[0])
                == crate::attribution::key(&mine.display().to_string())
                || mine.display().to_string().starts_with(&added[0]),
            "only this command's folder: {added:?}"
        );
        assert!(removed.is_empty());
    }

    /// Raised by the independent review: a second add of a folder already registered -- over
    /// another binding, or one the registry refuses -- must not re-own it. Only a project this add
    /// newly registered is the caller's.
    #[tokio::test]
    async fn adding_an_already_registered_folder_over_another_binding_does_not_steal_it() {
        let state = tempdir("owner-steal");
        let project_dir = tempdir("owner-steal-project");
        let manager = manager();
        let projects = project_manager(&state);
        let owners = Arc::new(crate::attribution::ProjectOwners::load(&state));
        let wire = Arc::new(Wire::default());

        let first = host(&manager, &projects).with_owners(Arc::clone(&owners));
        first.set_machine_owner("u-owner");
        first
            .handle(add(&project_dir, "req-1"), &wire.caller("u-owner"))
            .await;
        let other = RelayProjectHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b2")),
            Arc::clone(&projects),
            cadre_daemon_support::projects::iso_clock(),
        )
        .with_owners(Arc::clone(&owners));
        other.set_machine_owner("u-owner");
        let mut over_b2 = (*wire.caller("u-owner").ctx()).clone();
        over_b2.binding_id = Some("b2".to_owned());
        let caller = Caller::new(over_b2, Arc::new(|_: &BinaryFrameHeader, _: &[u8]| {}));
        other.handle(add(&project_dir, "req-2"), &caller).await;

        assert_eq!(
            owners
                .owner_of(&project_dir.display().to_string())
                .as_deref(),
            Some("b1"),
            "the first binding keeps the folder it added"
        );
    }

    /// A loopback caller is this machine's own user, exactly as `local_owner_role_resolver` has it.
    #[tokio::test]
    async fn a_local_connection_is_the_owner_without_any_share() {
        let state = tempdir("local-add");
        let project_dir = tempdir("local-add-project");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);

        let (handler, heard) = recorder();
        let _subscription = host.subscribe_events(handler);

        let wire = Arc::new(Wire::default());
        host.handle(add(&project_dir, "req-1"), &wire.local_caller())
            .await;

        assert_eq!(
            added(&heard).len(),
            1,
            "a loopback caller was refused: {:?}",
            wire.errors()
        );
    }

    /// **Why the gate is stricter than `cadre_fs::can_write`.** A project is a filesystem root:
    /// `create_fs_manager` derives its grants from this registry, so a collaborator able to add one
    /// could grant themselves any path on the machine and then read it back.
    #[tokio::test]
    async fn a_collaborator_cannot_widen_the_registry_and_is_told_so() {
        let state = tempdir("collab-add");
        let project_dir = tempdir("collab-add-project");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        host.set_default_role("u-collab", ShareRole::Collaborator);

        let (handler, heard) = recorder();
        let _subscription = host.subscribe_events(handler);

        let wire = Arc::new(Wire::default());
        host.handle(add(&project_dir, "req-2"), &wire.caller("u-collab"))
            .await;

        assert!(
            added(&heard).is_empty(),
            "a collaborator widened the filesystem"
        );
        assert_eq!(
            projects.list_projects().len(),
            0,
            "the project was registered anyway"
        );
        // Refused *out loud*: a silent refusal is the same ten-second hang this module removes.
        assert_eq!(
            wire.errors(),
            vec!["only the machine's owner can change its projects".to_string()],
            "the refusal was dropped instead of answered"
        );
        // And correlated, so the client rejects *this* add rather than every add it has out.
        assert_eq!(
            wire.error_request_ids(),
            vec![Some("req-2".to_string())],
            "the refusal named no request, so a client can only give up on all of them"
        );
    }

    /// A real repository with one commit, registered as a project by the machine's own user.
    async fn repo_project(
        name: &str,
    ) -> (
        std::path::PathBuf,
        SessionManager,
        Arc<ProjectManager>,
        RelayProjectHost,
        String,
    ) {
        let state = tempdir(&format!("{name}-state"));
        let repo = tempdir(&format!("{name}-repo"));
        // Through the daemon's own runner rather than a fresh `Command::new`: it keeps a spawn site
        // out of a shipped source file (`tests/no_console_flash.rs` scans for them), and it is the
        // same invocation the worktree commands under test make.
        for args in [
            &["init", "-q", "-b", "main"][..],
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ][..],
        ] {
            let result = cadre_vcs::GitRunner::run(&cadre_vcs::RealGitRunner, &repo, args)
                .await
                .expect("git");
            result
                .assert_ok(&format!("git {args:?}"))
                .expect("the fixture repository");
        }
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        let wire = Arc::new(Wire::default());
        host.handle(add(&repo, "req-repo"), &wire.local_caller())
            .await;
        let project_id = projects.list_projects()[0].project_id.clone();
        (repo, manager, projects, host, project_id)
    }

    fn create(project_id: &str, git_ref: &str, request_id: &str) -> ClientCommand {
        ClientCommand::WorktreeCreateCmd(cadre_protocol::generated::WorktreeCreateCmd {
            r#type: cadre_protocol::generated::WorktreeCreateCmd::TYPE.to_string(),
            project_id: project_id.to_string(),
            r#ref: git_ref.to_string(),
            base: None,
            request_id: Some(request_id.to_string()),
        })
    }

    fn worktree_lifecycles(
        heard: &Arc<Mutex<Vec<DaemonEvent>>>,
    ) -> Vec<cadre_protocol::generated::WorktreeLifecycle> {
        heard
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::WorktreeLifecycle(e) => Some(e.clone()),
                _ => None,
            })
            .collect()
    }

    /// **The #867 table, applied to worktrees (#1138).** A collaborator may cut a worktree — the
    /// `worktree.new` spawn target already let them — and the answer carries their `requestId`. An
    /// observer may not, and is told so with the same correlation.
    #[tokio::test]
    async fn a_collaborator_creates_a_worktree_and_an_observer_is_refused() {
        let (_repo, _manager, _projects, host, project_id) = repo_project("wt-collab").await;
        host.set_default_role("u-collab", ShareRole::Collaborator);
        host.set_default_role("u-observer", ShareRole::Observer);
        let (handler, heard) = recorder();
        let _subscription = host.subscribe_events(handler);

        let observer = Arc::new(Wire::default());
        host.handle(
            create(&project_id, "feat/o", "req-o"),
            &observer.caller("u-observer"),
        )
        .await;
        assert!(
            worktree_lifecycles(&heard).is_empty(),
            "an observer cut a worktree"
        );
        assert_eq!(
            observer.error_request_ids(),
            vec![Some("req-o".to_string())]
        );
        assert!(
            observer.errors()[0].contains("observer role is read-only"),
            "{:?}",
            observer.errors()
        );

        let collab = Arc::new(Wire::default());
        host.handle(
            create(&project_id, "feat/c", "req-c"),
            &collab.caller("u-collab"),
        )
        .await;
        assert!(collab.errors().is_empty(), "{:?}", collab.errors());
        let created = worktree_lifecycles(&heard);
        assert_eq!(
            created.len(),
            1,
            "the collaborator's worktree was not created"
        );
        assert_eq!(created[0].worktree.r#ref, "feat/c");
        assert_eq!(created[0].request_id.as_deref(), Some("req-c"));
    }

    /// An observer cannot remove one either — the destructive half of the same gate.
    #[tokio::test]
    async fn an_observer_cannot_remove_a_worktree() {
        let (_repo, _manager, _projects, host, project_id) = repo_project("wt-observer-rm").await;
        host.set_default_role("u-observer", ShareRole::Observer);
        let (handler, heard) = recorder();
        let _subscription = host.subscribe_events(handler);
        let owner = Arc::new(Wire::default());
        host.handle(
            create(&project_id, "feat/keep", "req-k"),
            &owner.local_caller(),
        )
        .await;
        let worktree = worktree_lifecycles(&heard)[0].worktree.clone();

        let observer = Arc::new(Wire::default());
        host.handle(
            ClientCommand::WorktreeRemoveCmd(cadre_protocol::generated::WorktreeRemoveCmd {
                r#type: cadre_protocol::generated::WorktreeRemoveCmd::TYPE.to_string(),
                worktree_id: worktree.worktree_id.clone(),
                delete_ref: Some(true),
                force: Some(true),
                only_if_idle: None,
                request_id: Some("req-rm".to_string()),
            }),
            &observer.caller("u-observer"),
        )
        .await;
        assert_eq!(
            observer.error_request_ids(),
            vec![Some("req-rm".to_string())]
        );
        assert!(
            std::path::Path::new(&worktree.path).exists(),
            "an observer's remove deleted the checkout"
        );
    }

    /// Reading the registry is not widening it, so any role at all is enough -- and no role is not.
    #[tokio::test]
    async fn listing_needs_a_role_but_not_the_owners() {
        let state = tempdir("list");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        host.set_default_role("u-observer", ShareRole::Observer);

        let list = || {
            ClientCommand::ProjectListCmd(ProjectListCmd {
                r#type: ProjectListCmd::TYPE.to_string(),
            })
        };

        let observer = Arc::new(Wire::default());
        host.handle(list(), &observer.caller("u-observer")).await;
        assert_eq!(
            observer.project_lists().len(),
            1,
            "an observer could not list projects"
        );
        assert!(observer.errors().is_empty());

        let stranger = Arc::new(Wire::default());
        host.handle(list(), &stranger.caller("u-nobody")).await;
        assert!(
            stranger.project_lists().is_empty(),
            "an unshared principal listed the projects"
        );
        assert_eq!(
            stranger.errors().len(),
            1,
            "an unshared principal was refused in silence"
        );
        assert!(
            matches!(&stranger.events.lock().unwrap()[0], DaemonEvent::SessionEvent(event)
            if event.event.data.as_ref().and_then(|data| data["operation"].as_str()) == Some("project.list"))
        );
    }

    #[tokio::test]
    async fn project_roles_are_independent_across_bindings_of_one_daemon() {
        let state = tempdir("binding-project-roles");
        let manager = manager();
        let projects = project_manager(&state);
        let first = host(&manager, &projects);
        let second = RelayProjectHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b2")),
            Arc::clone(&projects),
            cadre_daemon_support::projects::iso_clock(),
        );
        first.set_machine_owner("u-first");
        second.set_machine_owner("u-second");

        let list = || {
            ClientCommand::ProjectListCmd(ProjectListCmd {
                r#type: ProjectListCmd::TYPE.to_string(),
            })
        };
        let owner = Arc::new(Wire::default());
        first.handle(list(), &owner.caller("u-first")).await;
        assert_eq!(
            owner.project_lists().len(),
            1,
            "another binding replaced the owner"
        );
        assert!(owner.errors().is_empty());

        let stranger = Arc::new(Wire::default());
        first.handle(list(), &stranger.caller("u-second")).await;
        assert!(stranger.project_lists().is_empty());
        assert_eq!(stranger.errors().len(), 1);

        first.set_default_role("u-shared", ShareRole::Observer);
        second.set_default_role("u-shared", ShareRole::Collaborator);
        second.revoke_default_role("u-shared");
        let shared = Arc::new(Wire::default());
        first.handle(list(), &shared.caller("u-shared")).await;
        assert_eq!(
            shared.project_lists().len(),
            1,
            "another binding revoked the share"
        );
        assert!(shared.errors().is_empty());
    }

    /// `RelayForwarder` re-subscribes on every `start`, and `ProjectManager::on_event` has no
    /// unsubscribe. So a bridge registered per subscription would deliver every project event once
    /// per reconnect this process ever made -- the duplication `subscribe_to_daemon`'s own doc warns
    /// about, arriving by a different door.
    #[tokio::test]
    async fn re_subscribing_replaces_the_project_bridge_rather_than_adding_one() {
        let state = tempdir("resub");
        let project_dir = tempdir("resub-project");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);

        let (first, _discarded) = recorder();
        let first_subscription = host.subscribe_events(first);
        drop(first_subscription);

        let (second, heard) = recorder();
        let _second_subscription = host.subscribe_events(second);

        let wire = Arc::new(Wire::default());
        host.handle(add(&project_dir, "req-3"), &wire.local_caller())
            .await;

        assert_eq!(
            added(&heard).len(),
            1,
            "a re-subscription duplicated the project bridge: every event now goes out twice"
        );
    }

    /// A **late** drop of a superseded subscription must not silence the one that replaced it.
    ///
    /// `subscribe_to_daemon` releases before it re-takes, so production never hits this ordering --
    /// which is exactly why it is worth a test: the safety came from a caller's discipline rather
    /// than from this type, and an unconditional `= None` in the drop closure would go silent for
    /// anyone who subscribed in the other order, with no error and no log. (Raised by an independent
    /// review.)
    #[tokio::test]
    async fn dropping_a_superseded_subscription_leaves_the_live_one_alone() {
        let state = tempdir("late-drop");
        let project_dir = tempdir("late-drop-project");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);

        let (first, _discarded) = recorder();
        let first_subscription = host.subscribe_events(first);

        // B installed *before* A is released -- the order `subscribe_to_daemon` does not use.
        let (second, heard) = recorder();
        let _second_subscription = host.subscribe_events(second);
        drop(first_subscription);

        let wire = Arc::new(Wire::default());
        host.handle(add(&project_dir, "req-late"), &wire.local_caller())
            .await;

        assert_eq!(
            added(&heard).len(),
            1,
            "a stale drop cleared the slot the live subscriber was reading"
        );
    }

    /// A command this module does not own reaches the host underneath it, unexamined.
    #[tokio::test]
    async fn a_non_project_command_passes_through() {
        let state = tempdir("passthrough");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionList(cadre_protocol::generated::SessionList {
                r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
            }),
            &wire.caller("u-nobody"),
        )
        .await;

        // Answered by `ManagerHost`, and note *who* answered: an unshared principal is refused
        // every project command above, and this one still lists sessions. The role gate in this
        // module governs the registry, not the host it wraps.
        assert!(
            wire.events
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, DaemonEvent::SessionListResult(_))),
            "a session.list was swallowed by the project layer"
        );
    }

    /// #367: the projection `ProjectManager` joins its worktree listing against.
    ///
    /// `register_deferred_mirror` is the registration path with no agent process — the question is
    /// what the roster *says*, not what runs it — and it is also the one that lets a summary carry a
    /// `modifiedAt` older than the daemon, which is the whole point of preferring that field.
    #[test]
    fn the_session_activity_probe_reports_each_sessions_cwd_and_modified_time() {
        use cadre_protocol::generated::Vendor;

        let manager = manager();
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        let probe = session_activity_probe(&manager);
        assert!(probe().is_empty(), "a daemon with no sessions offered some");

        manager.register_deferred_mirror(
            "s-1",
            "m-1",
            Vendor::Claude,
            "C:/work/repo",
            Arc::clone(&factory),
            None,
            None,
            Some("2026-06-11T08:00:00.000Z".to_owned()),
            Some("2026-06-10T08:00:00.000Z".to_owned()),
            None,
            SessionStatus::Running,
        );

        // Asked *after* the registration through a probe built *before* it: the source is re-read
        // per call, so a worktree listed a second time sees the sessions started in between.
        let rows = probe();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].cwd, "C:/work/repo");
        assert_eq!(
            rows[0].at, "2026-06-11T08:00:00.000Z",
            "the transcript's own modified time lost to something newer"
        );
        // Nothing resolved a spawn target for a discovered session, so the association can only be
        // by path. See `WorktreeManager`'s `last_activity_of`.
        assert_eq!(rows[0].worktree_id, None);
    }

    // ---------------------------------------------------------------- #
    // The composition root's shell wiring (#1138)
    // ---------------------------------------------------------------- #

    /// A reply channel that keeps what the daemon said, so a test can report *why* an open was
    /// refused rather than only that it was.
    struct Recorder {
        heard: Arc<Mutex<Vec<cadre_protocol::generated::DaemonEvent>>>,
    }

    impl cadre_transport::ReplyChannel for Recorder {
        fn reply(&self, event: &cadre_protocol::generated::DaemonEvent) {
            self.heard.lock().unwrap().push(event.clone());
        }
    }

    /// A shell manager over fakes: no process is spawned and no PTY is opened, but `open` goes
    /// through the manager's real path, which is what records the terminal's `cwd`.
    fn fake_shells(cwds: Arc<Mutex<Vec<String>>>) -> Arc<cadre_shell::ShellManager> {
        #[derive(Debug)]
        struct NullChannel;
        impl cadre_adapter::types::PtyChannel for NullChannel {
            fn cols(&self) -> u16 {
                80
            }
            fn rows(&self) -> u16 {
                24
            }
            fn pid(&self) -> u32 {
                -1i32 as u32
            }
            fn on_data(
                &self,
                _listener: cadre_adapter::types::DataListener,
            ) -> cadre_adapter::types::Subscription {
                cadre_adapter::types::Subscription::new(|| {})
            }
            fn write(&self, _data: &[u8]) -> bool {
                true
            }
        }

        #[derive(Debug)]
        struct NullProcess;
        impl cadre_shell::ShellProcess for NullProcess {
            fn pid(&self) -> u32 {
                -2i32 as u32
            }
            fn shell(&self) -> &str {
                "sh"
            }
            fn channel(&self) -> Arc<dyn cadre_adapter::types::PtyChannel> {
                Arc::new(NullChannel)
            }
            fn close(&self, _force: bool) {}
            fn on_exit(&self, _listener: Box<dyn FnOnce(i32) + Send>) {}
        }

        #[derive(Debug)]
        struct NullBytes;
        impl cadre_shell::ShellBytes for NullBytes {
            fn attach(&self, _connection_id: &str, _sink: Arc<dyn cadre_shell::ShellSink>) {}
            fn detach(&self, _connection_id: &str) {}
            fn write(&self, _data: &[u8]) {}
            fn resize(&self, _cols: u16, _rows: u16) {}
            fn snapshot(&self) -> cadre_protocol::generated::DaemonEvent {
                unreachable!("no snapshot is read in this test")
            }
            fn cols(&self) -> u16 {
                80
            }
            fn rows(&self) -> u16 {
                24
            }
            fn dispose(&self) {}
            fn clear_ring(&self) {}
            fn retained_bytes(&self) -> u64 {
                0
            }
        }

        let seen = Arc::clone(&cwds);
        let bytes: cadre_shell::ShellBytesFactory = Arc::new(move |request| {
            // The cwd the manager resolved for this terminal is the thing under test, and this is
            // where a real byte path would be handed it — so a factory that is never called is a
            // failure of the *manager*, which is what the assertion in the test is for.
            seen.lock().unwrap().push(request.terminal_id.clone());
            Arc::new(NullBytes)
        });
        Arc::new(
            cadre_shell::ShellManager::builder(
                Arc::new(|_| Some(cadre_protocol::generated::Role::Owner)),
                bytes,
            )
            .is_elevated(Arc::new(|| false))
            .spawn(Arc::new(|_| {
                Ok(Arc::new(NullProcess) as Arc<dyn cadre_shell::ShellProcess>)
            }))
            .new_id(Arc::new(|| "t1".to_string()))
            .now(Arc::new(|| "2026-10-01T00:00:00.000Z".to_string()))
            .now_ms(Arc::new(|| 0))
            .default_cwd(Arc::new(|| "/tmp".to_string()))
            // The host's, because the cwd the test opens in is a real temp directory: under `Posix`
            // a Windows `C:\…` path is relative, and the terminal is refused before the probe runs.
            .flavor(cadre_fs::paths::Flavor::host())
            .build(),
        )
    }

    /// **The composition root's shell probe is what the removal guard reads** (#1138).
    ///
    /// The guard lives in `cadre-daemon-support` and is tested there against a probe built by hand —
    /// so those tests stay green if `cadred` never installs one, and an unwired probe answers *"nothing
    /// is using any directory"*, which lets a checkout be deleted under a running terminal panel. This
    /// test is the missing half: a terminal opens, and the project manager's probe reports the
    /// directory it opened in.
    ///
    /// The wiring it asserts is `start_daemon`'s — `projects.on_shell_cwds(...)` over a `Weak` of the
    /// shell manager it just built — reproduced here, because that function cannot be called with
    /// fakes. A change that dropped the probe, or handed it a different manager, would leave the
    /// assertion below reporting an empty list.
    #[tokio::test]
    async fn the_project_manager_sees_the_directories_the_shells_are_running_in() {
        let state = tempdir("shell-probe");
        let projects = project_manager(&state);
        let opened = Arc::new(Mutex::new(Vec::new()));
        let shells = fake_shells(Arc::clone(&opened));
        {
            let shells = Arc::downgrade(&shells);
            projects.on_shell_cwds(Arc::new(move || {
                shells
                    .upgrade()
                    .map(|shells| shells.live_cwds())
                    .unwrap_or_default()
            }));
        }

        let dir = tempdir("shell-probe-cwd");
        let heard = Arc::new(Mutex::new(Vec::new()));
        // The **transport's** context, not the daemon's: they are two types with one name, and the
        // shell manager answers on the transport one. A local connection, because the machine's own
        // user is who may open a terminal — see `authorize_shell`.
        let ctx = Arc::new(cadre_transport::ReplyContext::new(
            "local-shell".to_string(),
            true,
            Arc::new(Recorder {
                heard: Arc::clone(&heard),
            }),
        ));
        // A terminal needs an identified caller — `client.hello` in production — and on a loopback
        // socket that identity is the machine's own user, which is what `authorize_shell` reads.
        ctx.set_identity(cadre_transport::CallerIdentity {
            user_id: "local-user".to_string(),
            name: "local-user".to_string(),
        });
        shells.handle(
            &ClientCommand::ShellOpen(cadre_protocol::generated::ShellOpen {
                r#type: cadre_protocol::generated::ShellOpen::TYPE.to_string(),
                request_id: Some("r-shell".to_string()),
                project_id: None,
                cwd: Some(dir.display().to_string()),
                cols: None,
                rows: None,
            }),
            &ctx,
        );
        assert_eq!(
            shells.count(),
            1,
            "the terminal was not opened, so this test says nothing about the probe: {:?}",
            heard.lock().unwrap()
        );

        // **The property.** The guard asks the *manager*, and the answer is the directory the terminal
        // is running in — reached through the one closure `start_daemon` installs.
        assert_eq!(
            projects.shell_cwds_for_test(),
            vec![dir.display().to_string()]
        );
        assert_eq!(
            opened.lock().unwrap().len(),
            1,
            "the byte path was never built"
        );
    }

    #[tokio::test]
    async fn worktree_list_spawns_without_head_of_line_blocking_project_list() {
        let state = tempdir("wt-spawn-state");
        let manager = manager();
        let projects = project_manager(&state);
        let host = host(&manager, &projects);
        host.set_machine_owner("u-owner");

        let wt_wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::WorktreeListCmd(cadre_protocol::generated::WorktreeListCmd {
                r#type: cadre_protocol::generated::WorktreeListCmd::TYPE.to_string(),
                project_id: "missing-project".to_string(),
                sizes: None,
            }),
            &wt_wire.caller("u-owner"),
        )
        .await;

        let list_wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::ProjectListCmd(ProjectListCmd {
                r#type: ProjectListCmd::TYPE.to_string(),
            }),
            &list_wire.caller("u-owner"),
        )
        .await;
        assert_eq!(
            list_wire.project_lists().len(),
            1,
            "project.list must answer inline without waiting on spawned worktree.list"
        );

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while wt_wire.errors().is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(
            wt_wire.errors().len(),
            1,
            "spawned worktree.list must still deliver its reply"
        );
        let _ = std::fs::remove_dir_all(state);
    }

    #[tokio::test]
    async fn cross_account_project_add_is_refused_and_project_list_is_scoped_per_account() {
        let state = tempdir("scope-state");
        let alice_dir = tempdir("scope-alice-repo");
        let bob_dir = tempdir("scope-bob-repo");
        let manager = manager();
        let projects = project_manager(&state);
        let owners = Arc::new(crate::attribution::ProjectOwners::load(&state));
        let bindings: crate::attribution::BindingAccounts = Arc::new(|| {
            vec![
                ("b-alice".to_string(), "acc-alice".to_string()),
                ("b-bob".to_string(), "acc-bob".to_string()),
            ]
        });

        let alice_host = RelayProjectHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(
                manager.clone(),
                "b-alice",
            )),
            Arc::clone(&projects),
            cadre_daemon_support::projects::iso_clock(),
        )
        .with_owners(Arc::clone(&owners))
        .with_binding_scope(BindingProjectScope {
            binding_id: "b-alice".to_string(),
            account_id: "acc-alice".to_string(),
            relay_url: "https://relay-a.example".to_string(),
            workspace_id: Some("ws-a".to_string()),
            bindings: Arc::clone(&bindings),
        });
        alice_host.set_machine_owner("u-alice");

        let bob_host = RelayProjectHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b-bob")),
            Arc::clone(&projects),
            cadre_daemon_support::projects::iso_clock(),
        )
        .with_owners(Arc::clone(&owners))
        .with_binding_scope(BindingProjectScope {
            binding_id: "b-bob".to_string(),
            account_id: "acc-bob".to_string(),
            relay_url: "https://relay-b.example".to_string(),
            workspace_id: Some("ws-b".to_string()),
            bindings: Arc::clone(&bindings),
        });
        bob_host.set_machine_owner("u-bob");

        let caller_for = |wire: &Arc<Wire>, user: &str, binding_id: &str| {
            let mut ctx = (*wire.caller(user).ctx()).clone();
            ctx.binding_id = Some(binding_id.to_owned());
            Caller::new(ctx, Arc::new(|_: &BinaryFrameHeader, _: &[u8]| {}))
        };

        // Alice adds alice_dir; Bob adds bob_dir.
        let alice_wire = Arc::new(Wire::default());
        alice_host
            .handle(
                add(&alice_dir, "req-a1"),
                &caller_for(&alice_wire, "u-alice", "b-alice"),
            )
            .await;
        assert!(alice_wire.errors().is_empty(), "{:?}", alice_wire.errors());

        let bob_wire = Arc::new(Wire::default());
        bob_host
            .handle(
                add(&bob_dir, "req-b1"),
                &caller_for(&bob_wire, "u-bob", "b-bob"),
            )
            .await;
        assert!(bob_wire.errors().is_empty(), "{:?}", bob_wire.errors());

        // Bob tries to claim Alice's directory -> refused naming acc-alice.
        let bob_conflict_wire = Arc::new(Wire::default());
        bob_host
            .handle(
                add(&alice_dir, "req-b2"),
                &caller_for(&bob_conflict_wire, "u-bob", "b-bob"),
            )
            .await;
        let errs = bob_conflict_wire.errors();
        assert_eq!(errs.len(), 1, "expected cross-account refusal error");
        assert!(
            errs[0].contains("acc-alice") && errs[0].contains("https://relay-a.example"),
            "refusal must name owning account and relay: {}",
            errs[0]
        );

        // Alice re-adding her own directory succeeds (returns existing project, zero errors).
        let alice_readd_wire = Arc::new(Wire::default());
        alice_host
            .handle(
                add(&alice_dir, "req-a2"),
                &caller_for(&alice_readd_wire, "u-alice", "b-alice"),
            )
            .await;
        assert!(
            alice_readd_wire.errors().is_empty(),
            "same-account re-add must succeed: {:?}",
            alice_readd_wire.errors()
        );

        // project.list on Alice's binding sees ONLY alice_dir; Bob's sees ONLY bob_dir.
        let alice_list_wire = Arc::new(Wire::default());
        alice_host
            .handle(
                ClientCommand::ProjectListCmd(ProjectListCmd {
                    r#type: ProjectListCmd::TYPE.to_string(),
                }),
                &caller_for(&alice_list_wire, "u-alice", "b-alice"),
            )
            .await;
        let alice_lists = alice_list_wire.project_lists();
        assert_eq!(alice_lists.len(), 1);
        assert_eq!(alice_lists[0].projects.len(), 1);
        assert_eq!(
            crate::attribution::canonical_path(&alice_lists[0].projects[0].path),
            crate::attribution::canonical_path(&alice_dir.display().to_string())
        );

        let bob_list_wire = Arc::new(Wire::default());
        bob_host
            .handle(
                ClientCommand::ProjectListCmd(ProjectListCmd {
                    r#type: ProjectListCmd::TYPE.to_string(),
                }),
                &caller_for(&bob_list_wire, "u-bob", "b-bob"),
            )
            .await;
        let bob_lists = bob_list_wire.project_lists();
        assert_eq!(bob_lists.len(), 1);
        assert_eq!(bob_lists[0].projects.len(), 1);
        assert_eq!(
            crate::attribution::canonical_path(&bob_lists[0].projects[0].path),
            crate::attribution::canonical_path(&bob_dir.display().to_string())
        );

        let _ = std::fs::remove_dir_all(state);
        let _ = std::fs::remove_dir_all(alice_dir);
        let _ = std::fs::remove_dir_all(bob_dir);
    }
}
