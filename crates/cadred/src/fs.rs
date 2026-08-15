//! `fs.*`, wired — the `FsManager` half of `host.ts`'s `createSessionHostHandle`.
//!
//! Two things live here, and they are the two things only a composition root can supply.
//!
//! # 1. The policy, because nowhere else knows both halves of it
//!
//! `cadre_fs::FsAuthorizer` takes a **grant source** and a **role resolver**, and deny-by-default is
//! not a nicety: an `FsManager` built without an authorizer refuses every root-scoped operation —
//! stat, read, write, mkdir, delete, rename — to *everyone*, including this machine's own user.
//! Only browsing survives, so the symptom of forgetting this is an Explorer that lists a tree and
//! then cannot open a single file in it.
//!
//! The grants are the objects the daemon already has ids for, and nothing here invents a scope:
//!
//! - **projects** the user added, from [`ProjectManager::list_projects`];
//! - **worktrees**, from [`ProjectManager::known_worktrees`] — *their own grant*, not a corollary of
//!   their project, because a sidecar worktree lives under `~/.cadre/worktrees`, outside every
//!   project directory. Without it a file in one is refused before a session starts there and again
//!   after it ends, and the session cwd below covers only the window in between. Granting
//!   `worktrees/` itself was rejected: one grant covering every worktree of every project is
//!   precisely the "no way to grant `**`" the model forbids;
//! - **session cwds**, from [`SessionManager::list_session_summaries`].
//!
//! There is deliberately **no** checkout source, matching the TypeScript: a checkout is a relay/org
//! object, and every client path that creates one registers its path as a daemon project first — so
//! a checkout reaches this list *as a project*, already granted.
//!
//! Every source is re-read per request (that is what `FsRootsSource` is), so a project added
//! mid-session is usable immediately and one removed stops being usable immediately.
//!
//! The role resolver is `local_owner_role_resolver` over the session manager's share table: a
//! connection that did not arrive over a relay uplink is this machine's own user and gets `owner`;
//! everything else is a relay principal whose id the relay stamped, with no fallback.
//!
//! ## What that rule rests on, since it is not visible from here
//!
//! "Did not arrive over a relay uplink" is decided from the **connection-id namespace** (`relay:…`,
//! minted by `RelayForwarder` and unspoofable because ids are assigned by whichever transport
//! accepted the socket) and **not** from the server-measured locality flag. An independent review
//! read that as an authorization hole — a non-local client reaching this daemon would be handed
//! `owner` on the filesystem — and it is worth writing down exactly why it is not, and exactly what
//! it depends on:
//!
//! - `TransportServer` binds **`127.0.0.1` and nothing else** (`cadre-transport/src/server.rs`), so
//!   no non-loopback peer can reach this surface at all. The locality flag exists on
//!   `cadre_transport::ReplyContext` for the capability that needs *both* facts — a plain shell
//!   terminal, see [`crate::shell`] — and is the second of two independent checks there.
//! - `cadre_fs::ReplyContext` has no `local`, deliberately: that crate's seam is two methods wide.
//!   So this rule could not consult locality without widening a trait in another crate, and the
//!   TypeScript daemon decides it the same way.
//!
//! The consequence to carry forward, rather than a defect to fix here: **the day this daemon binds
//! anything but loopback, the filesystem surface silently becomes owner-accessible to whoever can
//! reach the port.** The place to close it is `cadre-fs` — a `local` on its requester, checked
//! beside the relay-prefix test — not a check bolted on at this call site, which would leave the
//! authorizer still willing to answer `owner` when asked directly.
//!
//! # 2. The transport seam `cadre-fs` declined to depend on
//!
//! `cadre_fs::reply::ReplyContext` exists because that crate needs two methods and a struct from a
//! transport, and inverting the dependency would drag a socket into a crate whose tests need none.
//! Its header says: "When a transport crate arrives it implements this trait rather than this crate
//! depending on it." [`FsContext`] is that implementation — and it is here rather than in
//! `cadre-transport` because `cadre-transport` does not depend on `cadre-fs` either, and should not:
//! the WebSocket server has no business knowing what a filesystem grant is.
//!
//! ## The one divergence, stated because it is observable in principle
//!
//! `cadre_fs::ReplyContext::identity` returns a **borrow**, and `cadre_transport::ReplyContext`
//! stores its identity behind a mutex and hands out a clone (a repeat `client.hello` renames a live
//! connection). A borrow cannot be produced from a mutex, so [`FsContext`] snapshots the identity
//! when it is built, which is once per command.
//!
//! Where that could matter is `fs.writeFile`, whose context outlives its command: the bytes arrive
//! as binary frames afterwards, and `complete_write` re-authorizes with the stored context. So a
//! connection that re-introduced itself as a *different* principal mid-upload would be judged as the
//! first one. On this transport that is unobservable — `local_owner_role_resolver` answers `owner`
//! for every non-relay connection **without reading the identity at all** — and the relay path is
//! not routed here (see [`crate::host`]). It is written down rather than left to be discovered,
//! because the day the relay path is routed it becomes real, and the fix is `cadre-fs`'s signature
//! rather than this file's.

use std::sync::Arc;

use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::ProjectManager;
use cadre_fs::{
    local_owner_role_resolver, FsAuthorizer, FsManager, FsRootSources, RootSource,
};
use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};
use cadre_transport::ReplyContext;

/// Build the daemon's `fs.*` handler with the policy above.
#[must_use]
pub fn create_fs_manager(projects: &Arc<ProjectManager>, manager: &SessionManager) -> FsManager {
    let roots = {
        let for_projects = Arc::clone(projects);
        let for_worktrees = Arc::clone(projects);
        let for_sessions = manager.clone();
        FsRootSources::new()
            .projects(move || {
                for_projects
                    .list_projects()
                    .into_iter()
                    .map(|p| RootSource { id: p.project_id, path: p.path, name: Some(p.name) })
                    .collect()
            })
            .worktrees(move || {
                for_worktrees
                    .known_worktrees()
                    .into_iter()
                    // The ref is the display label a client shows for a worktree, which is what the
                    // TypeScript passes as `ref` in the same slot.
                    .map(|w| RootSource { id: w.worktree_id, path: w.path, name: Some(w.r#ref) })
                    .collect()
            })
            .sessions(move || {
                for_sessions
                    .list_session_summaries()
                    .into_iter()
                    .map(|s| RootSource { id: s.session_id, path: s.cwd, name: Some(s.name) })
                    .collect()
            })
            .build()
    };
    let role_for = {
        let manager = manager.clone();
        local_owner_role_resolver(move |user_id| manager.machine_role_for(user_id))
    };
    FsManager::builder().authorizer(Arc::new(FsAuthorizer::new(roots, role_for))).build()
}

/// A transport connection, as `cadre-fs` needs to see it.
///
/// Built per command: see the module header for what the identity snapshot costs and where.
pub struct FsContext {
    connection_id: String,
    identity: Option<cadre_fs::CallerIdentity>,
    ctx: Arc<ReplyContext>,
}

impl std::fmt::Debug for FsContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FsContext")
            .field("connection_id", &self.connection_id)
            .field("identity", &self.identity)
            .finish_non_exhaustive()
    }
}

impl FsContext {
    /// Snapshot one connection for one command.
    #[must_use]
    pub fn of(ctx: &Arc<ReplyContext>) -> Arc<dyn cadre_fs::ReplyContext> {
        Arc::new(Self {
            connection_id: ctx.connection_id().to_string(),
            // Two `CallerIdentity` types with the same two fields, for the same reason there are two
            // `AgentAdapter`s: neither crate depends on the other. Mechanical *because* they agree;
            // if they stop agreeing, this is where it fails to compile.
            identity: ctx
                .identity()
                .map(|id| cadre_fs::CallerIdentity { user_id: id.user_id, name: id.name }),
            ctx: Arc::clone(ctx),
        })
    }
}

impl cadre_fs::ReplyContext for FsContext {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }

    fn identity(&self) -> Option<&cadre_fs::CallerIdentity> {
        self.identity.as_ref()
    }

    fn reply(&self, event: DaemonEvent) {
        self.ctx.reply(&event);
    }

    fn supports_binary(&self) -> bool {
        self.ctx.supports_binary()
    }

    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        self.ctx.reply_binary(&header, payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::Role;
    use std::sync::Mutex;

    fn manager() -> SessionManager {
        SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )))
    }

    fn projects(state_dir: &std::path::Path) -> Arc<ProjectManager> {
        Arc::new(ProjectManager::new(cadre_daemon_support::projects::ProjectManagerDeps {
            vcs: Arc::new(cadre_vcs::VcsRegistry::new()),
            store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                state_dir.join("state.json"),
            )),
            worktree_root: Some(state_dir.join("worktrees")),
            new_id: cadre_daemon_support::projects::uuid_ids(),
            now: cadre_daemon_support::projects::iso_clock(),
            create_watcher: cadre_daemon_support::projects::default_create_watcher(),
        }))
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

    fn context(connection_id: &str) -> (Arc<ReplyContext>, Arc<Collector>) {
        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            connection_id.to_string(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        (ctx, channel)
    }

    /// **The failure this module exists to prevent.** An `FsManager` with no authorizer refuses
    /// every root-scoped operation to everybody, so a policy that is not wired here is not a missing
    /// feature — it is a filesystem surface that lists directories and can open nothing.
    #[tokio::test]
    async fn a_session_cwd_is_a_grant_and_a_path_outside_every_root_is_refused() {
        let dir = tempdir("roots");
        std::fs::write(dir.join("inside.txt"), b"hello").expect("write");
        let outside = std::env::temp_dir().join(format!("cadred-fs-outside-{}", std::process::id()));
        std::fs::create_dir_all(&outside).expect("outside");
        std::fs::write(outside.join("secret.txt"), b"nope").expect("write");

        let manager = manager();
        let fs = {
            // Only the session source is populated: the grant under test is the session cwd, and a
            // project grant would make the assertion pass for the wrong reason.
            let cwd = dir.to_string_lossy().into_owned();
            let roots = FsRootSources::new()
                .sessions(move || vec![RootSource::new("s1", cwd.clone())])
                .build();
            let manager = manager.clone();
            FsManager::builder()
                .authorizer(Arc::new(FsAuthorizer::new(
                    roots,
                    local_owner_role_resolver(move |u| manager.machine_role_for(u)),
                )))
                .build()
        };

        let (ctx, seen) = context("c1");
        fs.handle(
            cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                request_id: "r1".into(),
                machine_id: "m1".into(),
                path: dir.join("inside.txt").to_string_lossy().into_owned(),
            }),
            FsContext::of(&ctx),
        )
        .await;
        fs.handle(
            cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                request_id: "r2".into(),
                machine_id: "m1".into(),
                path: outside.join("secret.txt").to_string_lossy().into_owned(),
            }),
            FsContext::of(&ctx),
        )
        .await;

        let events = seen.events.lock().unwrap();
        let results: Vec<&cadre_protocol::generated::FsStatResult> = events
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::FsStatResult(r) => Some(r),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2, "{events:?}");
        assert!(results[0].error.is_none(), "a file under a granted root must stat: {:?}", results[0]);
        assert_eq!(results[0].stat.as_ref().map(|s| s.size), Some(5.0));
        assert!(results[1].error.is_some(), "a file outside every root must be refused");
    }

    /// The grant list [`create_fs_manager`] builds is the *daemon's own* project list.
    ///
    /// Driven through `fs.roots` and `fs.stat` rather than by reading the closure back, because the
    /// defect this guards against is a manager built with no authorizer or with an empty source —
    /// both of which are invisible until a file will not open.
    #[tokio::test]
    async fn a_registered_project_is_a_grant_and_nothing_else_is() {
        let state_dir = tempdir("derived");
        let project_dir = tempdir("derived-project");
        std::fs::write(project_dir.join("README.md"), b"# hi").expect("write");
        // Written straight into `state.json`: `project.add` would run the VCS registry, and what is
        // under test is the grant source, not `git`.
        std::fs::write(
            state_dir.join("state.json"),
            serde_json::to_vec(&serde_json::json!({
                "projects": [{
                    "projectId": "p1",
                    "machineId": "m1",
                    "name": "derived",
                    "path": project_dir.to_string_lossy(),
                    "health": "ok",
                    "vcs": {
                        "kind": "none",
                        "refKind": "branch",
                        "capabilities": {
                            "aheadBehind": false, "branches": false, "fileStatus": false,
                            "isolation": "none", "merge": false, "needsConnection": false,
                            "stage": false
                        }
                    }
                }]
            }))
            .expect("json"),
        )
        .expect("state.json");

        let manager = manager();
        let projects = projects(&state_dir);
        // The registry hydrates on first command, not at construction, and `list_projects` is empty
        // until it does — which fails closed, so this has to happen before the grants can exist.
        projects
            .handle(
                cadre_daemon_support::projects::ProjectCommand::ProjectList,
                &cadre_daemon_support::projects::Reply {
                    projects: Box::new(|_| {}),
                    worktrees: Box::new(|_, _| {}),
                    error: Box::new(|_| {}),
                },
            )
            .await;
        assert_eq!(projects.list_projects().len(), 1, "the fixture did not hydrate");

        let fs = create_fs_manager(&projects, &manager);
        let (ctx, seen) = context("c1");
        for (request_id, path) in [
            ("r1", project_dir.join("README.md")),
            ("r2", state_dir.join("state.json")),
        ] {
            fs.handle(
                cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                    r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                    request_id: request_id.into(),
                    machine_id: "m1".into(),
                    path: path.to_string_lossy().into_owned(),
                }),
                FsContext::of(&ctx),
            )
            .await;
        }
        let events = seen.events.lock().unwrap();
        let results: Vec<&cadre_protocol::generated::FsStatResult> = events
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::FsStatResult(r) => Some(r),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2, "{events:?}");
        assert!(results[0].error.is_none(), "a file in a registered project must stat: {:?}", results[0]);
        assert!(
            results[1].error.is_some(),
            "the daemon's own state dir is not a grant and must be refused"
        );
    }

    /// A relay principal with no share has **no** role, and therefore no filesystem access — while
    /// the machine's own user, on a loopback connection, is `owner` without asserting anything.
    #[test]
    fn a_relay_connection_with_no_share_gets_no_role_and_a_local_one_gets_owner() {
        let manager = manager();
        let resolve = {
            let manager = manager.clone();
            local_owner_role_resolver(move |u| manager.machine_role_for(u))
        };
        let local = cadre_fs::FsRequester::local("c1");
        assert_eq!(resolve(&local), Some(Role::Owner));

        let stranger = cadre_fs::FsRequester {
            connection_id: "relay:m1:u9".into(),
            identity: Some(cadre_fs::CallerIdentity { user_id: "u9".into(), name: "Nine".into() }),
        };
        assert_eq!(resolve(&stranger), None, "an unshared relay principal must have no role");

        manager.set_default_role("u9", Role::Collaborator);
        assert_eq!(resolve(&stranger), Some(Role::Collaborator));
    }

    fn tempdir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-fs-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }
}
