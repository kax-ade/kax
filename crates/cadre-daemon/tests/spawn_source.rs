//! Issue #977: what started a session, and whether a script or an agent did.
//!
//! The locators read the vendor's metadata; these pin what the daemon does with it — the flag is set
//! before a discovered row is first emitted, it is withdrawn from anything the daemon tracks, a
//! take-over keeps the conversation's real origin, and CADRE's own spawns say who started them.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::FakeAdapter;
use cadre_daemon::{AgentAdapter, MirrorSpawnOrigin, SpawnOptions};
use cadre_protocol::generated::{
    ClientCommand, SessionInput, SessionSpawnSource, SessionState, SessionStatus, Vendor,
};
use common::{quiet_ctx, spawn_command, Harness, HarnessOptions};

fn factory(adapter: Arc<FakeAdapter>) -> cadre_daemon::MirrorFactory {
    Arc::new(move |_offset| {
        let adapter = adapter.clone();
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

fn register(h: &Harness, id: &str, origin: Option<MirrorSpawnOrigin>) {
    h.manager.register_deferred_mirror_with_origin(
        id,
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Ended,
        origin,
    );
}

fn sdk() -> Option<MirrorSpawnOrigin> {
    Some(MirrorSpawnOrigin {
        source: SessionSpawnSource::ClaudeSdk,
        detail: Some("sdk-cli".to_string()),
    })
}

fn row(h: &Harness, id: &str) -> cadre_protocol::generated::SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == id)
        .expect("listed")
}

#[tokio::test]
async fn a_discovered_sdk_run_is_listed_as_automated_from_its_first_emit() {
    let h = Harness::build(HarnessOptions::default());
    register(&h, "agent-run", sdk());
    let listed = row(&h, "agent-run");
    assert_eq!(listed.automated, Some(true));
    assert_eq!(listed.spawn_source, Some(SessionSpawnSource::ClaudeSdk));
    assert_eq!(listed.spawn_source_detail.as_deref(), Some("sdk-cli"));
    // The `created` lifecycle a client first hears already carries it, so nothing flashes.
    let created: Vec<_> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionLifecycle(l) => Some(l.summary),
            _ => None,
        })
        .collect();
    assert_eq!(created.first().and_then(|s| s.automated), Some(true));
}

#[tokio::test]
async fn an_interactive_or_unclassified_mirror_is_never_automated() {
    let h = Harness::build(HarnessOptions::default());
    register(
        &h,
        "person",
        Some(MirrorSpawnOrigin {
            source: SessionSpawnSource::ClaudeCli,
            detail: Some("cli".to_string()),
        }),
    );
    register(&h, "unknown", None);
    assert_eq!(row(&h, "person").automated, None);
    assert_eq!(
        row(&h, "person").spawn_source,
        Some(SessionSpawnSource::ClaudeCli)
    );
    assert_eq!(row(&h, "unknown").automated, None);
    assert_eq!(row(&h, "unknown").spawn_source, None);
}

/// A take-over makes the conversation CADRE's to run — tracked, and so a person's — without
/// rewriting where it came from.
#[tokio::test]
async fn a_taken_over_sdk_run_is_no_longer_automated_and_keeps_its_origin() {
    let h = Harness::build(HarnessOptions::default());
    register(&h, "agent-run", sdk());
    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "agent-run".to_string(),
                user_id: "u-1".to_string(),
                text: "hello".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("agent-run"), SessionState::Alive);
    let listed = row(&h, "agent-run");
    assert_eq!(listed.tracked, Some(true));
    assert_eq!(
        listed.automated,
        Some(false),
        "a taken-over session is never hidden"
    );
    assert_eq!(listed.spawn_source, Some(SessionSpawnSource::ClaudeSdk));
    assert_eq!(listed.spawn_source_detail.as_deref(), Some("sdk-cli"));
}

#[tokio::test]
async fn a_cadre_spawn_is_cadres_and_names_who_started_it() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let listed = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(listed.spawn_source, Some(SessionSpawnSource::Cadre));
    assert_eq!(listed.spawn_source_detail.as_deref(), Some("Alice"));
    assert_eq!(listed.automated, None);
}

/// The cache has to give the answer back: a hit rebuilds the location from the row alone, and one
/// that dropped the source would list an agent's run as a person's on every boot after the first.
#[tokio::test]
async fn a_remembered_location_keeps_its_spawn_source() {
    let h = Harness::build(HarnessOptions::default());
    let located = cadre_daemon_support::mirror::MirrorLocation {
        vendor: Vendor::Codex,
        session_id: "r-1".to_string(),
        resume_id: "r-1".to_string(),
        cwd: "/x".to_string(),
        parent_session_id: None,
        parent_tool_call_id: None,
        subagent_path: None,
        spawn_source: Some(SessionSpawnSource::CodexExec),
        spawn_source_detail: Some("codex_exec · exec".to_string()),
    };
    h.manager
        .remember_mirror_entry(
            "/r/rollout-r-1.jsonl",
            Vendor::Codex,
            10,
            20,
            Some(&located),
        )
        .await;
    let cached = h
        .manager
        .mirror_entry_cached("/r/rollout-r-1.jsonl", Vendor::Codex, 10, 20)
        .expect("a hit")
        .expect("located, not refused");
    assert_eq!(cached, located);
}

/// **The restart**, which `tracked` alone cannot answer: `tracked` is in memory, so a conversation
/// somebody took over and then left idle comes back from disk as the `sdk-cli` transcript it began
/// as. The take-over is remembered in `session_meta`, and the rediscovered row is not hidden.
#[tokio::test]
async fn a_taken_over_sdk_run_stays_visible_after_a_restart() {
    use cadre_daemon_support::conversation::{ConversationStore, SqliteConversationStore};
    use cadre_daemon_support::session_meta::SessionMetaStore;
    let dir =
        std::env::temp_dir().join(format!("cadre-spawn-source-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");

    {
        let store = Arc::new(SqliteConversationStore::new(&path));
        let h = Harness::build(HarnessOptions {
            session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        register(&h, "agent-run", sdk());
        h.manager
            .handle(
                ClientCommand::SessionInput(SessionInput {
                    r#type: SessionInput::TYPE.to_string(),
                    session_id: "agent-run".to_string(),
                    user_id: "u-1".to_string(),
                    text: "hello".to_string(),
                    client_msg_id: "m-1".to_string(),
                    mentions: vec![],
                    queue_when_busy: false,
                    steer: false,
                    plugin_origin: None,
                    effort: None,
                    reply_language: None,
                }),
                &quiet_ctx("c-1", Some(("u-1", "Alice"))),
            )
            .await;
        h.settle().await;
        assert_eq!(row(&h, "agent-run").automated, Some(false));
        store.close().await.expect("close");
    }

    let store = Arc::new(SqliteConversationStore::new(&path));
    let next = Harness::build(HarnessOptions {
        session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
        session_ids: vec!["s-2"],
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    register(&next, "agent-run", sdk());
    let listed = row(&next, "agent-run");
    assert_eq!(listed.tracked, Some(false), "nothing runs it on this boot");
    assert_eq!(
        listed.automated,
        Some(false),
        "but somebody took it over, so it is not hidden even when spawnSource is automated"
    );
    assert_eq!(listed.spawn_source, Some(SessionSpawnSource::ClaudeSdk));
    store.close().await.expect("close");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Antigravity ACP leaves no client marker or `history.jsonl` entry on disk, so a CADRE-spawned
/// Gemini session rediscovers as `gemini-headless` after a daemon restart. Marking its native id
/// `kept` in `session_meta` keeps both the session and its subagents visible across restarts.
#[tokio::test]
async fn a_cadre_spawned_gemini_session_and_its_subagent_stay_visible_after_a_restart() {
    use cadre_daemon::MirrorParent;
    use cadre_daemon_support::conversation::{ConversationStore, SqliteConversationStore};
    use cadre_daemon_support::session_meta::SessionMetaStore;

    let dir = std::env::temp_dir().join(format!(
        "cadre-spawn-source-gemini-restart-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    let path = dir.join("cadre.db");
    let native_id = "8fc93b2f-7eb4-46fb-94d5-c4c3f3481f3d";
    let subagent_id = "99999999-7eb4-46fb-94d5-c4c3f3481f3d";
    let grandchild_id = "aaaaaaaa-7eb4-46fb-94d5-c4c3f3481f3d";

    {
        let store = Arc::new(SqliteConversationStore::new(&path));
        let h = Harness::build(HarnessOptions {
            session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
            vendor_session_id: Some(native_id.to_string()),
            ..HarnessOptions::default()
        });
        h.manager.hydrate_session_meta().await;
        let mut spawn = match spawn_command() {
            ClientCommand::SessionSpawn(s) => s,
            _ => unreachable!(),
        };
        spawn.vendor = Vendor::Gemini;
        h.manager
            .handle(
                ClientCommand::SessionSpawn(spawn),
                &quiet_ctx("c-1", Some(("u-1", "Alice"))),
            )
            .await;
        h.settle().await;
        store.close().await.expect("close");
    }

    let store = Arc::new(SqliteConversationStore::new(&path));
    let next = Harness::build(HarnessOptions {
        session_meta_store: Some(Arc::clone(&store) as Arc<dyn SessionMetaStore>),
        session_ids: vec!["s-2"],
        ..HarnessOptions::default()
    });
    next.manager.hydrate_session_meta().await;
    let headless = || {
        Some(MirrorSpawnOrigin {
            source: SessionSpawnSource::GeminiHeadless,
            detail: Some("non-interactive".to_string()),
        })
    };
    // Register the grandchild *before* its intermediate parent to exercise out-of-order
    // reconciliation once the child links it back to the kept root.
    next.manager.register_deferred_mirror_with_origin(
        grandchild_id,
        "local",
        Vendor::Gemini,
        "/x",
        factory(next.adapter.clone()),
        None,
        None,
        None,
        None,
        Some(MirrorParent {
            native_id: subagent_id.to_string(),
            tool_call_id: None,
            subagent_path: Some("research".to_string()),
        }),
        SessionStatus::Ended,
        headless(),
    );
    next.manager.register_deferred_mirror_with_origin(
        native_id,
        "local",
        Vendor::Gemini,
        "/x",
        factory(next.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Ended,
        headless(),
    );
    next.manager.register_deferred_mirror_with_origin(
        subagent_id,
        "local",
        Vendor::Gemini,
        "/x",
        factory(next.adapter.clone()),
        None,
        None,
        None,
        None,
        Some(MirrorParent {
            native_id: native_id.to_string(),
            tool_call_id: None,
            subagent_path: Some("research".to_string()),
        }),
        SessionStatus::Ended,
        headless(),
    );
    let parent = row(&next, native_id);
    assert_eq!(parent.tracked, Some(false));
    assert_eq!(
        parent.automated,
        Some(false),
        "CADRE-spawned Gemini session must stay visible after restart"
    );
    let child = row(&next, subagent_id);
    assert_eq!(
        child.automated,
        Some(false),
        "subagent of a kept session must stay visible after restart"
    );
    let grandchild = row(&next, grandchild_id);
    assert_eq!(
        grandchild.automated,
        Some(false),
        "out-of-order grandchild of a kept session must be reconciled once its parent registers"
    );
    store.close().await.expect("close");
    let _ = std::fs::remove_dir_all(&dir);
}
