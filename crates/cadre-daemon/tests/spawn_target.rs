//! `manager.spawn-target.test.ts` — project / worktree target resolution.
//!
//! The manager's whole interest in the project registry is one question: which directory, under
//! which project, does this target name? So the seam is a trait
//! ([`cadre_daemon::SpawnTargetResolver`]) rather than a dependency on `ProjectManager`, for the
//! reason `cadre-daemon-support` gives for spelling the manager as `MirrorManager`: a real registry
//! here would drag a VCS, a filesystem watcher and a JSON store into the arbitration core, and a
//! failure in any of them would look like a manager failure.

mod common;

use std::sync::{Arc, Mutex};

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, ResolvedTarget, SessionManager, SpawnTargetResolver};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionLifecycleChange, SessionRename, SessionSpawn,
    SessionSummary, SpawnTarget, SpawnTargetWorktreeExisting, Vendor,
};
use common::{ctx, spawn_args, Sink};

/// Answers every target the same way, and records what it was asked.
struct FixedResolver {
    resolved: ResolvedTarget,
    asked: Mutex<Vec<String>>,
    refusal: Option<String>,
}

#[async_trait::async_trait]
impl SpawnTargetResolver for FixedResolver {
    async fn resolve(&self, target: &SpawnTarget) -> Result<ResolvedTarget, String> {
        self.asked.lock().unwrap().push(match target {
            SpawnTarget::SpawnTargetWorktreeExisting(t) => t.worktree_id.clone(),
            SpawnTarget::SpawnTargetWorktreeNew(t) => t.project_id.clone(),
            SpawnTarget::SpawnTargetProject(t) => t.project_id.clone(),
        });
        match &self.refusal {
            Some(message) => Err(message.clone()),
            None => Ok(self.resolved.clone()),
        }
    }
}

struct Harness {
    manager: SessionManager,
    out: Sink,
    resolver: Arc<FixedResolver>,
}

impl Harness {
    /// The last `created` lifecycle for `session_id`, which is the roster row a client renders.
    fn created(&self, session_id: &str) -> Option<SessionSummary> {
        self.out
            .events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionLifecycle(l)
                    if l.session_id == session_id
                        && l.change == SessionLifecycleChange::Created =>
                {
                    Some(l.summary)
                }
                _ => None,
            })
            .next_back()
    }
}

fn build(refusal: Option<&str>) -> Harness {
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let resolver = Arc::new(FixedResolver {
        resolved: ResolvedTarget {
            cwd: "/wt".to_string(),
            project_id: Some("prj-1".to_string()),
            worktree_id: Some("wt-1".to_string()),
            r#ref: Some("feat/x".to_string()),
        },
        asked: Mutex::new(Vec::new()),
        refusal: refusal.map(str::to_string),
    });
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1", "s-2"]);
    deps.now = Arc::new(|| common::T.to_string());
    deps.resolve_target = Some(resolver.clone());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Harness {
        manager,
        out,
        resolver,
    }
}

fn spawn(cwd: Option<&str>, target: Option<SpawnTarget>) -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor: Vendor::Claude,
        cwd: cwd.map(str::to_string),
        args: spawn_args(),
        conversation_id: None,
        request_id: None,
        target,
    })
}

fn worktree(id: &str) -> SpawnTarget {
    SpawnTarget::SpawnTargetWorktreeExisting(SpawnTargetWorktreeExisting {
        kind: SpawnTargetWorktreeExisting::KIND.to_string(),
        worktree_id: id.to_string(),
    })
}

#[tokio::test]
async fn resolves_target_spawns_names_legacy_cwd_spawns_and_renames_sessions() {
    let h = build(None);
    let owner = ctx("conn", Some(("u", "U")), &h.out);

    h.manager
        .handle(spawn(None, Some(worktree("wt-1"))), &owner)
        .await;

    let created = h
        .created("s-1")
        .expect("a created lifecycle for the target spawn");
    assert_eq!(created.cwd, "/wt");
    assert_eq!(created.project_id.as_deref(), Some("prj-1"));
    assert_eq!(created.worktree_id.as_deref(), Some("wt-1"));
    // The **ref**, not `basename(cwd)`: a worktree checkout directory is usually a hash, and the
    // branch is the only part of it a person recognises.
    assert_eq!(created.name, "feat/x");
    assert_eq!(*h.resolver.asked.lock().unwrap(), vec!["wt-1".to_string()]);

    h.manager.handle(spawn(Some("/p"), None), &owner).await;

    let legacy = h
        .created("s-2")
        .expect("a created lifecycle for the cwd spawn");
    assert_eq!(legacy.cwd, "/p");
    assert_eq!(legacy.name, "p");
    // A cwd spawn never consults the resolver, whatever one is configured.
    assert_eq!(h.resolver.asked.lock().unwrap().len(), 1);

    h.manager
        .handle(
            ClientCommand::SessionRename(SessionRename {
                r#type: SessionRename::TYPE.to_string(),
                session_id: "s-2".to_string(),
                name: "Renamed".to_string(),
                request_id: None,
            }),
            &owner,
        )
        .await;
    assert_eq!(h.created("s-2").expect("a renamed row").name, "Renamed");
    h.manager.stop_all().await;
}

/// A resolver that cannot answer must not become "spawn requires cwd or target".
///
/// The two are different failures — "you named nothing" versus "the worktree you named is gone" —
/// and a caller told the first for the second goes looking for a bug in their own request.
#[tokio::test]
async fn reports_the_resolvers_own_refusal_rather_than_the_missing_cwd_one() {
    let h = build(Some("no worktree wt-9"));
    let owner = ctx("conn", Some(("u", "U")), &h.out);

    h.manager
        .handle(spawn(None, Some(worktree("wt-9"))), &owner)
        .await;

    assert_eq!(h.out.errors(), vec!["no worktree wt-9".to_string()]);
    assert_eq!(h.manager.list_session_summaries(), Vec::new());
    h.manager.stop_all().await;
}

/// With no resolver configured, a target-only spawn is refused rather than silently starting an
/// agent in whatever directory the daemon happens to be in.
#[tokio::test]
async fn refuses_a_target_spawn_on_a_daemon_with_no_resolver() {
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| common::T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));

    manager
        .handle(
            spawn(None, Some(worktree("wt-1"))),
            &ctx("conn", None, &out),
        )
        .await;

    assert_eq!(
        out.errors(),
        vec!["spawn requires cwd or target".to_string()]
    );
    assert_eq!(adapter.starts().len(), 0);
}
