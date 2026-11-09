//! Projects and worktrees — the port of `packages/daemon/src/projects/`.
//!
//! Five files, one responsibility each: a JSON [`store`], a [`registry`] over it, a
//! [`worktree_manager`] driving the VCS provider, a [`worktree_watcher`] that re-runs `status`
//! when a checkout changes, and a [`manager`] that turns client commands into all of the above.
//!
//! # Two seams that were implicit in TypeScript and are explicit here
//!
//! * **[`ProjectCommand`]**. The TypeScript takes a `ClientCommandMsg` narrowed by a nine-arm
//!   `Extract<>` and `switch`es on `.type`. `cadre-protocol` has each of those commands as its own
//!   struct, and no union that is exactly those nine — so this enum *is* that `Extract`, written
//!   out. Its variants carry the fields the handler uses and nothing else, which is why
//!   `WorktreeRemove` has a `bool` where the wire has `deleteRef?: boolean`: `undefined` and
//!   `false` are the same instruction.
//! * **[`Reply`] and [`ProjectEventSink`]**. `ReplyContext` and `onEvent` in the TypeScript. Kept
//!   apart, because they are: a *reply* goes to the one connection that asked, and an *event*
//!   goes to everybody. Merging them is how a `project.list.result` ends up broadcast.

pub mod manager;
pub mod registry;
pub mod root_guard;
pub mod store;
pub mod worktree_manager;
pub mod worktree_watcher;

#[cfg(test)]
mod tests;

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    ProjectInfo, ProjectLifecycle, WorktreeInfo, WorktreeLifecycle, WorktreeStatusEvent,
};

pub use manager::{ProjectManager, ProjectManagerDeps, SpawnResolution};
pub use registry::{AddOutcome, ProjectRegistry};
pub use store::{JsonProjectStore, ProjectStore, StoreError};
pub use worktree_manager::{slug, WorktreeManager};
pub use worktree_watcher::{
    default_create_watcher, is_unwatched, CreateWorktreeWatcher, ProjectWorktreeWatcher,
    WorktreeWatcher, WorktreeWatcherOptions, UNWATCHED_DIRS,
};

/// Mints project and worktree ids. `randomUUID` in production, a counter in tests.
pub type IdFactory = Arc<dyn Fn() -> String + Send + Sync>;
/// ISO-8601 "now". Injected for the same reason `IdFactory` is.
///
/// **Nothing in this module stamps a `WorktreeInfo` with it, and that is deliberate.** It used to:
/// `lastActivityAt` was `(self.now)()`, so every worktree reported "now" every time it was listed
/// (#367). A clock is the right dependency for an *event* — see `pty/bridge.rs`, which stamps the
/// instant a frame is produced — and the wrong one for a question about the past.
pub type Clock = Arc<dyn Fn() -> String + Send + Sync>;

/// One session's contribution to the `lastActivityAt` of the worktree it runs in.
///
/// A projection of `SessionSummary` rather than the summary itself, because this crate deliberately
/// depends on nothing of `cadre-daemon` (see its `Cargo.toml`) and because a summary carries thirty
/// fields of which the join needs three.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionActivity {
    /// The worktree the spawn resolved to, when it resolved one. Populated only for a session
    /// spawned with a `SpawnTarget` (`cadre-daemon/src/ops.rs`); both summary constructors leave it
    /// `None`, so it is the *exception* rather than the rule and [`SessionActivity::cwd`] is what
    /// carries the association for everything else.
    pub worktree_id: Option<String>,
    /// Where the conversation is running. Every session has one.
    pub cwd: String,
    /// When it was last worked on — the daemon's `modifiedAt`, or `startedAt` when it has none.
    pub at: String,
    /// A process is running this conversation right now — CADRE's own (`alive`) or one started
    /// outside it (`occupied`). What `worktree.remove` refuses on: deleting a checkout under a live
    /// agent is not something any flag should mean (#1138).
    pub live: bool,
}

/// The session roster, asked at the moment a `WorktreeInfo` is built.
pub type SessionActivityProbe = Arc<dyn Fn() -> Vec<SessionActivity> + Send + Sync>;

/// Where the **terminal panels** are running, asked at the moment a worktree is removed (#1138).
///
/// A second source rather than a field on [`SessionActivity`], because a terminal is not a session: it
/// has its own process, its own table (`cadre-shell`), and no summary of any kind. Only the removal
/// guard needs it — a checkout can be a running build's cwd just as easily as an agent's — and only a
/// composition root can build it, for the reason [`SessionActivityProbe`] needs one.
///
/// Empty by default, which is the *permissive* direction, so the wiring has to be real: see
/// `cadred/src/daemon.rs`, where the shell manager is built first and passed in. That is the opposite
/// of [`SessionActivitySource`]'s default, and deliberately — an unwired activity probe loses a
/// timestamp, while an unwired guard would let a directory be deleted under a process.
pub type ShellCwdProbe = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// The slot a composition root drops the session roster into.
///
/// A late-set cell rather than a constructor argument, because the wiring is circular: the session
/// manager's spawn-target resolver is built *from* the [`ProjectManager`], so the project manager
/// necessarily exists first (`cadred/src/daemon.rs`). This is the same shape — and the same reason —
/// as `ProjectManager`'s event handlers, which the composition root also registers afterwards.
///
/// Empty by default, and an empty source is a *quiet* one: every worktree then reports no activity
/// at all rather than a value invented here. A daemon that forgets to wire this loses a field; it
/// does not gain a wrong one.
#[derive(Clone, Default)]
pub struct SessionActivitySource(Arc<Mutex<Option<SessionActivityProbe>>>);

/// The slot a composition root drops the **shell** cwd probe into. See [`ShellCwdProbe`].
///
/// The same late-set shape as [`SessionActivitySource`] and for the same circular-wiring reason, with
/// one difference that is the point of the type: an empty source here answers *"nothing is using any
/// directory"*, which is the permissive answer. That is why the composition root must wire it — see
/// `cadred/src/daemon.rs`, where the shell manager is built before the project manager and handed in.
#[derive(Clone, Default)]
pub struct ShellCwdSource(Arc<Mutex<Option<ShellCwdProbe>>>);

/// Per-file VCS status from a **plugin** (`cadre.vcsStatusProvider@1`), asked before the built-in
/// provider (owner, 2026-10-21: VCS status is the VCS plugins' job).
///
/// `None` from [`FileStatusSource::file_statuses`] means no enabled plugin claims this VCS kind, and
/// the watcher falls back to the provider it was built with. `Some(Err)` is a plugin that claims the
/// kind but could not answer, which the watcher reports as no file list rather than as the built-in
/// answer -- falling back there would show one provider's view under another's name.
#[async_trait::async_trait]
pub trait FileStatusSource: Send + Sync {
    async fn file_statuses(
        &self,
        kind: &str,
        root: &std::path::Path,
        ignored: bool,
    ) -> Option<Result<Vec<cadre_protocol::generated::FileStatusEntry>, String>>;

    /// The VCS kinds an enabled plugin claims right now, in the order they are asked. Read per call,
    /// because a plugin installed after boot claims its kind from then on.
    fn claimed_kinds(&self) -> Vec<String> {
        Vec::new()
    }
}

/// The slot a composition root drops the plugin [`FileStatusSource`] into, late, for the same
/// circular-wiring reason as [`SessionActivitySource`]: the plugin host is built after the project
/// manager. Empty means "no plugins", and every kind falls back to its built-in provider.
#[derive(Clone, Default)]
pub struct FileStatusSlot(Arc<Mutex<Option<Arc<dyn FileStatusSource>>>>);

impl FileStatusSlot {
    pub fn set(&self, source: Arc<dyn FileStatusSource>) {
        *self.0.lock().expect("file status") = Some(source);
    }

    /// The installed source, cloned out so no lock is held across the call.
    #[must_use]
    pub fn get(&self) -> Option<Arc<dyn FileStatusSource>> {
        self.0.lock().expect("file status").clone()
    }
}

impl ShellCwdSource {
    pub fn set(&self, probe: ShellCwdProbe) {
        *self.0.lock().expect("shell cwds") = Some(probe);
    }

    /// Ask the shell manager. The lock is released before the probe runs, as [`SessionActivitySource`]
    /// does and for the same reason.
    #[must_use]
    pub fn query(&self) -> Vec<String> {
        let probe = self.0.lock().expect("shell cwds").clone();
        probe.map(|probe| probe()).unwrap_or_default()
    }
}

impl SessionActivitySource {
    /// Install (or replace) the probe.
    pub fn set(&self, probe: SessionActivityProbe) {
        *self.0.lock().expect("session activity") = Some(probe);
    }

    /// Ask the roster. The lock is released before the probe runs, because the probe reaches into
    /// the session manager's own lock and holding two in a fixed order is how deadlocks are built.
    #[must_use]
    pub fn query(&self) -> Vec<SessionActivity> {
        let probe = self.0.lock().expect("session activity").clone();
        probe.map(|probe| probe()).unwrap_or_default()
    }
}

impl std::fmt::Debug for SessionActivitySource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionActivitySource")
            .field(
                "wired",
                &self.0.lock().map(|slot| slot.is_some()).unwrap_or(false),
            )
            .finish()
    }
}

/// The default id factory.
#[must_use]
pub fn uuid_ids() -> IdFactory {
    Arc::new(|| uuid::Uuid::new_v4().to_string())
}

/// The default clock, in the format the protocol's `Timestamp` carries.
#[must_use]
pub fn iso_clock() -> Clock {
    Arc::new(|| {
        chrono::Utc::now()
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string()
    })
}

/// The nine commands `ProjectManager` answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectCommand {
    ProjectList,
    ProjectAdd {
        machine_id: String,
        path: String,
        /// Threaded straight back onto the lifecycle event, so a client that asked can tell its
        /// own addition from somebody else's.
        request_id: Option<String>,
        /// File the folder under this project, moving it if another holds it (#914). See
        /// [`ProjectRegistry::add_filed`].
        parent_project_id: Option<String>,
    },
    ProjectRemove {
        project_id: String,
    },
    ProjectReconnect {
        project_id: String,
    },
    WorktreeList {
        project_id: String,
        /// Measure each idle checkout's directory (#1385). See [`WorktreeManager::list_judged`].
        ///
        /// [`WorktreeManager::list_judged`]: worktree_manager::WorktreeManager::list_judged
        sizes: bool,
    },
    WorktreeCreate {
        project_id: String,
        git_ref: String,
        base: Option<String>,
        /// Echoed on the `created` lifecycle and on a refusal (#1138).
        request_id: Option<String>,
    },
    WorktreeRemove {
        worktree_id: String,
        delete_ref: bool,
        /// Remove a checkout holding uncommitted changes. `false` lets git refuse one.
        force: bool,
        /// Remove it only if it is still idle, judged now; `force` is then ignored (#1385).
        only_if_idle: bool,
        /// Echoed on the `removed` lifecycle and on a refusal (#1138).
        request_id: Option<String>,
    },
    WorktreeMerge {
        worktree_id: String,
        into: Option<String>,
    },
    WorktreeOpenReview {
        worktree_id: String,
    },
}

/// What the manager broadcasts. Each variant is a protocol event verbatim.
#[derive(Clone, Debug, PartialEq)]
pub enum ProjectEvent {
    Project(ProjectLifecycle),
    Worktree(WorktreeLifecycle),
    Status(WorktreeStatusEvent),
}

pub type ProjectEventSink = Arc<dyn Fn(&ProjectEvent) + Send + Sync>;

/// A command that failed: its message, and the `requestId` it carried when it had one.
///
/// Named rather than written in place because it is the one closure in [`Reply`] that
/// `clippy::type_complexity` refuses, and because the name documents the second argument — which is
/// what lets a client settle the one request a refusal named instead of raising a notice nobody
/// asked for (#1138). The shape is the daemon's, not this crate's: `cadred` builds it around
/// `vcs_error`, and `ProjectManager` calls it from exactly one place.
pub type ReplyErrorSink = Box<dyn Fn(&str, Option<String>) + Send + Sync>;

/// The one connection that asked. `ReplyContext` in the TypeScript.
///
/// Three closures rather than one taking a `DaemonEvent`, because the daemon's event union is
/// enormous and this module can only produce three members of it. A caller wiring this up cannot
/// accidentally be handed something else.
pub struct Reply {
    pub projects: Box<dyn Fn(Vec<ProjectInfo>) + Send + Sync>,
    pub worktrees: Box<dyn Fn(String, Vec<WorktreeInfo>) + Send + Sync>,
    /// A command that failed. The TypeScript sends `session.event{ sessionId: "vcs", kind:
    /// "error" }` — a *reply*, not a broadcast, because only the caller can act on it. See
    /// [`ReplyErrorSink`] for the second argument.
    pub error: ReplyErrorSink,
}

impl Reply {
    /// A reply that discards everything. `{ connectionId: "direct", reply: () => {} }` — the
    /// TypeScript's default argument, used by every caller that drives the manager in-process.
    #[must_use]
    pub fn discarding() -> Self {
        Self {
            projects: Box::new(|_| {}),
            worktrees: Box::new(|_, _| {}),
            error: Box::new(|_, _| {}),
        }
    }

    fn projects(&self, projects: Vec<ProjectInfo>) {
        (self.projects)(projects);
    }

    fn worktrees(&self, project_id: String, worktrees: Vec<WorktreeInfo>) {
        (self.worktrees)(project_id, worktrees);
    }

    fn error(&self, message: &str, request_id: Option<String>) {
        (self.error)(message, request_id);
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ProjectError {
    /// An id nothing answers to.
    #[error("{0}")]
    Unknown(String),
    /// A legal request the manager declines — removing the primary worktree, a merge that
    /// conflicted. Distinct from [`ProjectError::Vcs`] because nothing went wrong.
    #[error("{0}")]
    Refused(String),
    #[error("{0}")]
    Vcs(#[from] cadre_vcs::VcsError),
    #[error("{0}")]
    Store(#[from] StoreError),
    #[error("{0}")]
    Watch(#[from] notify::Error),
}
