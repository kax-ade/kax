//! #1133: a turn's attribution survives a rebuild from the vendor's transcript.
//!
//! The stamp a plugin's turn carries lives on CADRE's own `user_message`, in the session's in-memory
//! ring. When the daemon restarts, the conversation comes back as a mirror whose events the tail
//! re-derives from the vendor's file — words only. These tests deliver a turn on one manager, then
//! build a **second manager over the same store** (the restart), register the conversation the way
//! discovery does, and hand its tail the `user_message` the transcript would yield. The turn must
//! come back attributed exactly as it was sent.

mod common;

use std::sync::{Arc, Mutex};

use cadre_daemon::{AgentAdapter, NormalizedEvent, SpawnOptions};
use cadre_daemon_support::turn_attribution::{
    TurnAttributionRecord, TurnAttributionStore, TurnAttributionStoreError,
};
use cadre_protocol::generated::{
    ClientCommand, EventKind, PluginTurnOrigin, SessionAttach, SessionInput, SessionStatus, Vendor,
};
use common::{quiet_ctx, Harness, HarnessOptions, T};
use serde_json::{json, Value};

/// `cadre.db`'s table, minus the file: what one manager writes, the next one loads.
#[derive(Default)]
struct MemoryStore(Mutex<Vec<TurnAttributionRecord>>);

#[async_trait::async_trait]
impl TurnAttributionStore for MemoryStore {
    async fn load(&self) -> Result<Vec<TurnAttributionRecord>, TurnAttributionStoreError> {
        Ok(self.0.lock().unwrap().clone())
    }

    async fn put(
        &self,
        record: &TurnAttributionRecord,
        _cap: usize,
    ) -> Result<(), TurnAttributionStoreError> {
        self.0.lock().unwrap().push(record.clone());
        Ok(())
    }
}

fn options(store: &Arc<MemoryStore>) -> HarnessOptions {
    HarnessOptions {
        turn_attribution_store: Some(Arc::clone(store) as Arc<dyn TurnAttributionStore>),
        ..HarnessOptions::default()
    }
}

fn input(text: &str, plugin: bool) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: format!("m-{text}"),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: plugin.then(|| PluginTurnOrigin {
            plugin_id: "cadre.example".to_string(),
            contribution_id: Some("cadre.example.view".to_string()),
            name: Some("Example Plugin".to_string()),
        }),
        effort: None,
        reply_language: None,
    })
}

/// The first daemon: spawn `s-1` and deliver these turns into it.
async fn deliver(store: &Arc<MemoryStore>, turns: &[(&str, bool)]) {
    let h = Harness::build(options(store));
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    for (text, plugin) in turns {
        h.manager
            .handle(
                input(text, *plugin),
                &quiet_ctx("c-1", Some(("u-1", "Ann"))),
            )
            .await;
        h.settle().await;
    }
    h.manager.stop_all().await;
}

/// The restarted daemon: same store, the conversation rediscovered as a mirror and attached, so
/// its tail is live. Returns the harness and the tail's queue.
async fn restart(store: &Arc<MemoryStore>) -> (Harness, cadre_daemon::testing::EventQueue) {
    rediscover(store, "s-1", Vendor::Claude, None).await
}

/// [`restart`], for a conversation discovery files under its own id and the vendor's resume id.
async fn rediscover(
    store: &Arc<MemoryStore>,
    session_id: &str,
    vendor: Vendor,
    resume_id: Option<&str>,
) -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(options(store));
    h.manager.hydrate_turn_attributions().await;
    let adapter = h.adapter.clone();
    h.manager.register_deferred_mirror(
        session_id,
        "local",
        vendor,
        "/x",
        Arc::new(move |_offset| {
            let adapter = adapter.clone();
            Box::pin(async move { adapter.start(SpawnOptions::default()).await })
        }),
        resume_id.map(str::to_string),
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: session_id.to_string(),
                from_seq: 0,
            }),
            &quiet_ctx("c-2", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;
    let queue = h.adapter.last_session().expect("the mirror's tail").queue();
    h.out.clear();
    (h, queue)
}

/// What the tail hands in for one transcript line: the words, the vendor's own timestamp, no
/// identity of any kind.
async fn tail_turn(h: &Harness, queue: &cadre_daemon::testing::EventQueue, data: Value) -> Value {
    queue.push(NormalizedEvent::new(EventKind::UserMessage, data).at(Some(T.to_string())));
    h.settle().await;
    h.out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .filter_map(|e| e.event.data)
        .next_back()
        .expect("the rebuilt turn")
}

/// **The whole point.** A plugin's turn comes back as the plugin's after a restart.
#[tokio::test]
async fn a_plugins_turn_is_still_the_plugins_after_a_restart() {
    let store = Arc::new(MemoryStore::default());
    deliver(&store, &[("run the tests", true)]).await;
    assert_eq!(
        store.0.lock().unwrap().len(),
        1,
        "the delivery was remembered"
    );

    let (h, queue) = restart(&store).await;
    let data = tail_turn(&h, &queue, json!({ "text": "run the tests" })).await;
    assert_eq!(data["text"], json!("run the tests"));
    assert_eq!(data["origin"], json!("plugin"), "{data}");
    assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.example"));
    assert_eq!(data["pluginOrigin"]["name"], json!("Example Plugin"));
    assert_eq!(data["userId"], json!("u-1"));
    h.manager.stop_all().await;
}

/// A person's own turn comes back as theirs — the author, and no plugin class.
#[tokio::test]
async fn a_persons_turn_keeps_its_author_and_gains_no_plugin_label() {
    let store = Arc::new(MemoryStore::default());
    deliver(
        &store,
        &[("look at the logs", false), ("run the tests", true)],
    )
    .await;

    let (h, queue) = restart(&store).await;
    let data = tail_turn(&h, &queue, json!({ "text": "look at the logs" })).await;
    assert_eq!(data["userId"], json!("u-1"));
    assert_eq!(data["name"], json!("Ann"));
    assert!(data.get("origin").is_none(), "{data}");
    assert!(data.get("pluginOrigin").is_none(), "{data}");
    h.manager.stop_all().await;
}

/// Words this daemon never delivered — typed straight into the vendor's CLI — stay unattributed.
#[tokio::test]
async fn a_turn_this_daemon_never_sent_is_left_as_the_transcript_has_it() {
    let store = Arc::new(MemoryStore::default());
    deliver(&store, &[("run the tests", true)]).await;

    let (h, queue) = restart(&store).await;
    let data = tail_turn(&h, &queue, json!({ "text": "something else" })).await;
    assert_eq!(data, json!({ "text": "something else" }));
    h.manager.stop_all().await;
}

/// A history page past the replay ring reads the same rows, with the daemon still running.
#[tokio::test]
async fn a_history_reader_can_recover_the_attribution_without_a_restart() {
    let store = Arc::new(MemoryStore::default());
    let h = Harness::build(options(&store));
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.manager
        .handle(
            input("run the tests", true),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let rows = h.manager.turn_attributions_for("s-1", Vendor::Claude);
    let mut data = json!({ "text": "run the tests" });
    assert!(rows.recover(&mut data, Some(T), &mut Default::default()));
    assert_eq!(data["origin"], json!("plugin"));
    assert!(h
        .manager
        .turn_attributions_for("s-unknown", Vendor::Claude)
        .is_empty());
    h.manager.stop_all().await;
}

/// The path most plugin sends take: the GUI sets `queueWhenBusy`, so into a busy session the turn
/// waits and is delivered at the next turn boundary. That delivery is remembered too.
#[tokio::test]
async fn a_queued_plugin_turn_flushed_at_a_turn_boundary_survives_a_restart() {
    let store = Arc::new(MemoryStore::default());
    {
        let h = Harness::build(options(&store));
        h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
        let live = h.adapter.last_session().expect("one session").queue();
        live.push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": "working" }),
        ));
        h.settle().await;
        let mut queued = input("draw a knight", true);
        if let ClientCommand::SessionInput(command) = &mut queued {
            command.queue_when_busy = true;
        }
        h.manager
            .handle(queued, &quiet_ctx("c-1", Some(("u-1", "Ann"))))
            .await;
        h.settle().await;
        assert!(
            store.0.lock().unwrap().is_empty(),
            "waiting is not delivered"
        );
        live.push(NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": "result" }),
        ));
        h.settle().await;
        h.manager.stop_all().await;
    }
    assert_eq!(store.0.lock().unwrap().len(), 1, "the flush was remembered");

    let (h, queue) = restart(&store).await;
    let data = tail_turn(&h, &queue, json!({ "text": "draw a knight" })).await;
    assert_eq!(data["origin"], json!("plugin"), "{data}");
    assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.example"));
    h.manager.stop_all().await;
}

/// The key is the **vendor's** id, not CADRE's. A Codex session CADRE spawned as `s-1` runs thread
/// `thread-9`; after a restart discovery files that rollout under an id of its own, with the thread
/// as its resume id. The row written under the thread id must be the one the mirror finds.
#[tokio::test]
async fn a_codex_turn_is_found_under_the_thread_id_not_cadres_session_id() {
    let store = Arc::new(MemoryStore::default());
    {
        let h = Harness::build(HarnessOptions {
            vendor_session_id: Some("thread-9".to_string()),
            ..options(&store)
        });
        h.spawn_vendor(Vendor::Codex, &quiet_ctx("c-1", Some(("u-1", "Ann"))))
            .await;
        h.manager
            .handle(
                input("run the tests", true),
                &quiet_ctx("c-1", Some(("u-1", "Ann"))),
            )
            .await;
        h.settle().await;
        h.manager.stop_all().await;
    }
    let rows = store.0.lock().unwrap().clone();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].vendor, "codex");
    assert_eq!(
        rows[0].native_session_id, "thread-9",
        "the thread, not `s-1`"
    );

    let (h, queue) = rediscover(
        &store,
        "rollout-2026-thread-9",
        Vendor::Codex,
        Some("thread-9"),
    )
    .await;
    let data = tail_turn(&h, &queue, json!({ "text": "run the tests" })).await;
    assert_eq!(data["origin"], json!("plugin"), "{data}");
    let history = h
        .manager
        .turn_attributions_for("rollout-2026-thread-9", Vendor::Codex);
    assert!(!history.is_empty(), "a history page finds the same rows");
    h.manager.stop_all().await;
}

/// One delivery is one vendor record. The same words appearing again in the transcript — typed
/// into the vendor's own CLI after CADRE let go — do not borrow the plugin's row.
#[tokio::test]
async fn one_delivery_attributes_one_rebuilt_turn() {
    let store = Arc::new(MemoryStore::default());
    deliver(&store, &[("continue", true)]).await;

    let (h, queue) = restart(&store).await;
    let first = tail_turn(&h, &queue, json!({ "text": "continue" })).await;
    assert_eq!(first["origin"], json!("plugin"));
    let again = tail_turn(&h, &queue, json!({ "text": "continue" })).await;
    assert_eq!(again, json!({ "text": "continue" }));
    h.manager.stop_all().await;
}

/// A store slower than the shutdown: `stop_all` waits for every remembered row, so the next boot's
/// one read sees it.
#[tokio::test]
async fn shutdown_waits_for_the_attribution_writes() {
    struct Slow(Arc<MemoryStore>);
    #[async_trait::async_trait]
    impl TurnAttributionStore for Slow {
        async fn load(&self) -> Result<Vec<TurnAttributionRecord>, TurnAttributionStoreError> {
            self.0.load().await
        }
        async fn put(
            &self,
            record: &TurnAttributionRecord,
            cap: usize,
        ) -> Result<(), TurnAttributionStoreError> {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            self.0.put(record, cap).await
        }
    }
    let store = Arc::new(MemoryStore::default());
    let h = Harness::build(HarnessOptions {
        turn_attribution_store: Some(Arc::new(Slow(Arc::clone(&store)))),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    for text in ["one", "two"] {
        h.manager
            .handle(input(text, true), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
            .await;
        h.settle().await;
    }
    h.manager.stop_all().await;
    let rows = store.0.lock().unwrap().clone();
    assert_eq!(rows.len(), 2, "both written before shutdown returned");
    assert_eq!(
        rows[0].text_hash,
        cadre_daemon_support::turn_attribution::text_hash("one"),
        "and in delivery order, which is what the table's cap evicts by"
    );
}

/// Several queued messages from the **same** plugin are delivered as one vendor turn whose author is
/// not in doubt, so that turn is remembered too.
#[tokio::test]
async fn a_batch_from_one_plugin_is_remembered_as_one_turn() {
    let store = Arc::new(MemoryStore::default());
    let sent = {
        let h = Harness::build(options(&store));
        h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
        let session = h.adapter.last_session().expect("one session");
        session.queue().push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": "working" }),
        ));
        h.settle().await;
        for text in ["first", "second"] {
            let mut queued = input(text, true);
            if let ClientCommand::SessionInput(command) = &mut queued {
                command.queue_when_busy = true;
            }
            h.manager
                .handle(queued, &quiet_ctx("c-1", Some(("u-1", "Ann"))))
                .await;
            h.settle().await;
        }
        session.queue().push(NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": "result" }),
        ));
        h.settle().await;
        let sent = session
            .sent()
            .last()
            .cloned()
            .expect("the batch was delivered");
        h.manager.stop_all().await;
        sent
    };
    assert_eq!(store.0.lock().unwrap().len(), 1, "one turn, one row");

    let (h, queue) = restart(&store).await;
    let data = tail_turn(&h, &queue, json!({ "text": sent })).await;
    assert_eq!(data["origin"], json!("plugin"), "{data}");
    h.manager.stop_all().await;
}
