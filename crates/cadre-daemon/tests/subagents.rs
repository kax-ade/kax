//! Subagents: a session spawned *from* another one, linked to it for the life of the session.
//!
//! `docs/superpowers/specs/2026-09-02-subagents-design.md` §2.2. The daemon's whole contribution is
//! three rules — refuse a parent it cannot see, inherit the parent's folder when the spawn names
//! none, and echo the link on every summary the child ever has — and each of them is one test here.
//! The `session_meta` restart case is the one that would fail quietly if the link were kept on the
//! in-memory row alone, so it is tested against the real SQLite store, reopened.

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use cadre_daemon_support::conversation::SqliteConversationStore;
use cadre_daemon_support::session_meta::SessionMetaStore;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionLifecycleChange, SessionSpawn, SessionSummary, Vendor,
};
use common::{ctx, spawn_args, Harness, HarnessOptions, Sink};

const ALICE: (&str, &str) = ("u-a", "Alice");

fn spawn(cwd: Option<&str>, parent: Option<&str>, vendor: Vendor) -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor,
        cwd: cwd.map(str::to_string),
        target: None,
        args: spawn_args(),
        conversation_id: None,
        parent_session_id: parent.map(str::to_string),
        request_id: None,
    })
}

/// The last `created` lifecycle for `session_id` — the roster row a client renders.
fn created(out: &Sink, session_id: &str) -> Option<SessionSummary> {
    out.events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionLifecycle(l)
                if l.session_id == session_id && l.change == SessionLifecycleChange::Created =>
            {
                Some(l.summary)
            }
            _ => None,
        })
        .next_back()
}

fn listed(h: &Harness, session_id: &str) -> SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == session_id)
        .expect("listed")
}

fn harness(ids: Vec<&'static str>) -> Harness {
    Harness::build(HarnessOptions { session_ids: ids, ..HarnessOptions::default() })
}

#[tokio::test]
async fn a_subagent_carries_its_parent_and_inherits_the_parents_folder() {
    let h = harness(vec!["s-parent", "s-child"]);
    let owner = ctx("conn", Some(ALICE), &h.out);

    h.manager.handle(spawn(Some("/repo"), None, Vendor::Claude), &owner).await;
    // Neither cwd nor target: the daemon has the parent's row, so it fills them in.
    h.manager.handle(spawn(None, Some("s-parent"), Vendor::Claude), &owner).await;

    let child = created(&h.out, "s-child").expect("a created lifecycle for the child");
    assert_eq!(child.parent_session_id.as_deref(), Some("s-parent"));
    assert_eq!(child.cwd, "/repo");
    // The parent is not itself a subagent, and the link is not transitive by accident.
    assert_eq!(created(&h.out, "s-parent").expect("parent").parent_session_id, None);
    // `session.list` reads the stored row, which is the copy every later client sees.
    assert_eq!(listed(&h, "s-child").parent_session_id.as_deref(), Some("s-parent"));
    assert_eq!(h.adapter.starts().len(), 2, "both agents were actually started");
    h.manager.stop_all().await;
}

/// An explicit `cwd` still wins: inheritance fills a blank, it does not overrule a request.
#[tokio::test]
async fn an_explicit_cwd_beats_the_inherited_one() {
    let h = harness(vec!["s-parent", "s-child"]);
    let owner = ctx("conn", Some(ALICE), &h.out);

    h.manager.handle(spawn(Some("/repo"), None, Vendor::Claude), &owner).await;
    h.manager.handle(spawn(Some("/elsewhere"), Some("s-parent"), Vendor::Claude), &owner).await;

    let child = created(&h.out, "s-child").expect("child");
    assert_eq!(child.cwd, "/elsewhere");
    assert_eq!(child.parent_session_id.as_deref(), Some("s-parent"));
    h.manager.stop_all().await;
}

/// A parent this daemon has no row for is refused before anything starts: a subagent nothing can
/// list under its parent is a process nobody can find.
#[tokio::test]
async fn refuses_a_parent_the_daemon_cannot_see() {
    let h = harness(vec!["s-child"]);
    let owner = ctx("conn", Some(ALICE), &h.out);

    h.manager.handle(spawn(None, Some("s-nope"), Vendor::Claude), &owner).await;

    assert_eq!(h.out.errors(), vec!["unknown parent session s-nope".to_string()]);
    assert_eq!(h.adapter.starts().len(), 0);
    assert_eq!(h.manager.list_session_summaries(), Vec::new());
}

/// A spawn the adapter refuses leaves no link behind. The link is recorded only once the agent has
/// started: recorded earlier it would be a metadata row for a session that never existed, and the
/// next rename or setDone would write it to the table and charge it against the cap. (Raised by an
/// independent review.)
#[tokio::test]
async fn a_refused_spawn_leaves_no_link_behind() {
    use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
    use cadre_daemon::{AdapterRegistry, Deps, SessionManager};

    let path = temp_db("refused");
    let store = Arc::new(SqliteConversationStore::new(&path));
    // Two adapters for one vendor: the parent starts on `fake`, the child names `broken`, whose
    // `start` fails - the refusal that arrives *after* the parent check and the folder decision.
    let working = FakeAdapter::new(FakeAdapterOptions { id: "fake".to_string(), keep_open: true, ..FakeAdapterOptions::default() });
    let broken = FakeAdapter::new(FakeAdapterOptions {
        id: "broken".to_string(),
        start_error: Some("the CLI exited before it spoke".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(working);
    registry.register(broken);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-parent", "s-child"]);
    deps.now = Arc::new(|| common::T.to_string());
    deps.session_meta_store = Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>);
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    manager.hydrate_session_meta().await;
    let owner = ctx("conn", Some(ALICE), &out);

    manager.handle(spawn(Some("/repo"), None, Vendor::Claude), &owner).await;
    let mut child = spawn(None, Some("s-parent"), Vendor::Claude);
    if let ClientCommand::SessionSpawn(cmd) = &mut child {
        cmd.args.adapter_id = Some("broken".to_string());
    }
    manager.handle(child, &owner).await;
    assert!(out.errors().iter().any(|e| e.contains("exited before it spoke")), "{:?}", out.errors());

    // Nothing for the child anywhere: not on the roster, and not in the table after a later gesture
    // flushes the whole set.
    assert!(manager.list_session_summaries().iter().all(|s| s.session_id != "s-child"));
    manager
        .handle(
            ClientCommand::SessionRename(cadre_protocol::generated::SessionRename {
                r#type: cadre_protocol::generated::SessionRename::TYPE.to_string(),
                session_id: "s-parent".to_string(),
                name: "Renamed".to_string(),
                request_id: None,
            }),
            &owner,
        )
        .await;
    let rows = store.load().await.expect("load");
    assert!(rows.iter().any(|r| r.session_id == "s-parent"), "the rename itself was written: {rows:?}");
    assert!(rows.iter().all(|r| r.session_id != "s-child"), "{rows:?}");
    manager.stop_all().await;
}

fn temp_db(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cadre-subagents-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir.join("cadre.db")
}

/// The link outlives the daemon that made it. Kept on `session_meta` and rehydrated at boot, so a
/// child whose transcript discovery re-adopts after a restart still lists under its parent.
#[tokio::test]
async fn the_link_survives_a_restart() {
    let path = temp_db("restart");
    let store = Arc::new(SqliteConversationStore::new(&path));
    {
        let h = Harness::build(HarnessOptions {
            session_ids: vec!["s-parent", "s-child"],
            session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        let owner = ctx("conn", Some(ALICE), &h.out);
        h.manager.handle(spawn(Some("/repo"), None, Vendor::Codex), &owner).await;
        h.manager.handle(spawn(None, Some("s-parent"), Vendor::Codex), &owner).await;
        assert_eq!(listed(&h, "s-child").parent_session_id.as_deref(), Some("s-parent"));
        h.manager.stop_all().await;
    }
    // What actually reached the table, before anything reads it back through a manager.
    let rows = store.load().await.expect("load");
    let child = rows.iter().find(|r| r.session_id == "s-child").expect("the child's row was saved");
    assert_eq!(child.parent_session_id.as_deref(), Some("s-parent"));

    // A second daemon over the same file, re-registering the child as discovery would.
    let next = Harness::build(HarnessOptions {
        session_ids: vec!["s-parent", "s-child"],
        session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    let owner = ctx("conn", Some(ALICE), &next.out);
    // The ids are re-minted in the same order, so this spawn lands on `s-parent` and the next on
    // `s-child` — the same shape `session.fork` and an awakening produce, an id the set already knows.
    next.manager.handle(spawn(Some("/repo"), None, Vendor::Codex), &owner).await;
    next.manager.handle(spawn(Some("/repo"), None, Vendor::Codex), &owner).await;
    assert_eq!(
        listed(&next, "s-child").parent_session_id.as_deref(),
        Some("s-parent"),
        "the stored link is stamped on the rebuilt row"
    );
    next.manager.stop_all().await;
}
