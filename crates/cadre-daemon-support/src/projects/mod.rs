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
pub mod store;
pub mod worktree_manager;
pub mod worktree_watcher;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use cadre_protocol::generated::{
    ProjectInfo, ProjectLifecycle, WorktreeInfo, WorktreeLifecycle, WorktreeStatusEvent,
};

pub use manager::{ProjectManager, ProjectManagerDeps, SpawnResolution};
pub use registry::ProjectRegistry;
pub use store::{JsonProjectStore, ProjectStore, StoreError};
pub use worktree_manager::{slug, WorktreeManager};
pub use worktree_watcher::{
    default_create_watcher, is_unwatched, CreateWorktreeWatcher, ProjectWorktreeWatcher,
    WorktreeWatcher, WorktreeWatcherOptions, UNWATCHED_DIRS,
};

/// Mints project and worktree ids. `randomUUID` in production, a counter in tests.
pub type IdFactory = Arc<dyn Fn() -> String + Send + Sync>;
/// ISO-8601 "now". Injected for the same reason `IdFactory` is.
pub type Clock = Arc<dyn Fn() -> String + Send + Sync>;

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
    },
    ProjectRemove {
        project_id: String,
    },
    ProjectReconnect {
        project_id: String,
    },
    WorktreeList {
        project_id: String,
    },
    WorktreeCreate {
        project_id: String,
        git_ref: String,
        base: Option<String>,
    },
    WorktreeRemove {
        worktree_id: String,
        delete_ref: bool,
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

/// The one connection that asked. `ReplyContext` in the TypeScript.
///
/// Three closures rather than one taking a `DaemonEvent`, because the daemon's event union is
/// enormous and this module can only produce three members of it. A caller wiring this up cannot
/// accidentally be handed something else.
pub struct Reply {
    pub projects: Box<dyn Fn(Vec<ProjectInfo>) + Send + Sync>,
    pub worktrees: Box<dyn Fn(String, Vec<WorktreeInfo>) + Send + Sync>,
    /// A command that failed. The TypeScript sends `session.event{ sessionId: "vcs", kind:
    /// "error" }` — a *reply*, not a broadcast, because only the caller can act on it.
    pub error: Box<dyn Fn(&str) + Send + Sync>,
}

impl Reply {
    /// A reply that discards everything. `{ connectionId: "direct", reply: () => {} }` — the
    /// TypeScript's default argument, used by every caller that drives the manager in-process.
    #[must_use]
    pub fn discarding() -> Self {
        Self {
            projects: Box::new(|_| {}),
            worktrees: Box::new(|_, _| {}),
            error: Box::new(|_| {}),
        }
    }

    fn projects(&self, projects: Vec<ProjectInfo>) {
        (self.projects)(projects);
    }

    fn worktrees(&self, project_id: String, worktrees: Vec<WorktreeInfo>) {
        (self.worktrees)(project_id, worktrees);
    }

    fn error(&self, message: &str) {
        (self.error)(message);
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
