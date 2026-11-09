//! Rewind is a durable transaction: preview changes nothing, apply freezes the source, and a
//! continuation is started only after a separate explicit branch request with the operation ID.
mod common;

use cadre_daemon::branch::{BranchRead, BranchReadRequest, BranchSource, RenderedSeed};
use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, ReplyContext, SessionManager};
use cadre_daemon_support::session_meta::{
    SessionMetaRecord, SessionMetaStore, SessionMetaStoreError,
};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, RewindInput, SessionRewindResult, Vendor,
};
use common::{ctx, Sink};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};

#[derive(Default)]
struct Store {
    rows: Mutex<Vec<SessionMetaRecord>>,
    fail: AtomicBool,
    fail_next: Mutex<Option<Arc<tokio::sync::Notify>>>,
    save_waiting: AtomicBool,
}
#[async_trait::async_trait]
impl SessionMetaStore for Store {
    async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
        Ok(self.rows.lock().unwrap().clone())
    }
    async fn save(&self, rows: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
        let gate = self.fail_next.lock().unwrap().take();
        if let Some(gate) = gate {
            self.save_waiting.store(true, Ordering::SeqCst);
            gate.notified().await;
            return Err(SessionMetaStoreError::Store(
                "one failed resume save".into(),
            ));
        }
        if self.fail.load(Ordering::SeqCst) {
            return Err(SessionMetaStoreError::Store("disk full".into()));
        }
        *self.rows.lock().unwrap() = rows.to_vec();
        Ok(())
    }
}
struct Source {
    read: Mutex<BranchRead>,
    asked: Mutex<Vec<BranchReadRequest>>,
    fail_read_at: AtomicUsize,
    hold_read: AtomicBool,
}
#[async_trait::async_trait]
impl BranchSource for Source {
    async fn read(&self, request: BranchReadRequest) -> Result<BranchRead, String> {
        self.asked.lock().unwrap().push(request);
        if self.hold_read.load(Ordering::SeqCst) {
            return std::future::pending().await;
        }
        if self.asked.lock().unwrap().len() == self.fail_read_at.load(Ordering::SeqCst) {
            return Err("final transcript unavailable".into());
        }
        Ok(self.read.lock().unwrap().clone())
    }
}
struct Built {
    manager: SessionManager,
    adapter: Arc<FakeAdapter>,
    source: Arc<Source>,
    out: Sink,
    store: Arc<Store>,
}
fn build(store: Arc<Store>, restored: bool) -> Built {
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".into(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        can_steer: true,
        ..Default::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.session_meta_store = Some(store.clone());
    deps.new_id = if restored {
        seq_ids(&["continuation", "later"])
    } else {
        seq_ids(&["source", "continuation", "later"])
    };
    deps.now = Arc::new(|| "2026-11-06T00:00:00.000Z".into());
    let manager = SessionManager::new(deps);
    manager.set_machine_owner("owner");
    let inputs: Vec<RewindInput> = serde_json::from_value(json!([
        {"text":"original prompt","attachments":[{"mediaType":"image/png","base64":"aGVsbG8="}],"metadata":{"pluginOrigin":{"pluginId":"planner"}}},
        {"text":"later sent prompt","attachments":[],"userId":"other"}
    ])).unwrap();
    let source = Arc::new(Source {
        read: Mutex::new(BranchRead {
            vendor: Vendor::Claude,
            native_id: Some("native-source".into()),
            turns: 1,
            at_end: false,
            claude_entry: Some("prior-answer".into()),
            codex_turn: None,
            seed: RenderedSeed {
                text: "prior context".into(),
                turns: 1,
                omitted_turns: 0,
                truncated: false,
            },
            recovered_inputs: Some((42, inputs)),
        }),
        asked: Mutex::new(Vec::new()),
        fail_read_at: AtomicUsize::new(usize::MAX),
        hold_read: AtomicBool::new(false),
    });
    manager.set_branch_source(source.clone());
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Built {
        manager,
        adapter,
        source,
        out,
        store,
    }
}
fn local(out: &Sink) -> ReplyContext {
    ctx("local-rewind", Some(("owner", "Owner")), out)
}
async fn send(b: &Built, command: Value) {
    b.manager
        .handle(
            serde_json::from_value::<ClientCommand>(command).unwrap(),
            &local(&b.out),
        )
        .await;
}
async fn spawn(b: &Built) {
    send(b, json!({"type":"session.spawn","machineId":"m","vendor":"claude","cwd":"/repo","args":{"model":"source-model"}})).await;
}
fn at() -> Value {
    json!({"space":"history","seq":42,"side":"user"})
}
async fn rewind(b: &Built, action: &str, version: Option<&str>) -> SessionRewindResult {
    let mut command = json!({"type":"session.rewind","machineId":"m","sessionId":"source","requestId":"rewind-1","action":action,"at":at()});
    if let Some(version) = version {
        command["expectedVersion"] = version.into();
    }
    send(b, command).await;
    b.out
        .events()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            DaemonEvent::SessionRewindResult(result) => Some(result),
            _ => None,
        })
        .unwrap()
}
async fn apply(b: &Built) -> SessionRewindResult {
    let preview = rewind(b, "preview", None).await;
    rewind(b, "apply", preview.version.as_deref()).await
}
fn outcome(result: &SessionRewindResult) -> String {
    serde_json::to_value(result.outcome)
        .unwrap()
        .as_str()
        .unwrap()
        .into()
}
fn continuation(request: &str) -> Value {
    json!({"type":"session.branch","machineId":"m","sourceSessionId":"source","requestId":request,
    "rewindRequestId":"rewind-1","vendor":"claude","deferInput":true})
}

#[tokio::test]
async fn preview_is_unsent_and_apply_recovers_exact_media_and_later_inputs() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let source = b.adapter.last_session().unwrap();
    let preview = rewind(&b, "preview", None).await;
    assert_eq!(outcome(&preview), "preview");
    assert_eq!(source.stops(), 0);
    assert!(source.sent().is_empty());
    assert!(b.store.rows.lock().unwrap().is_empty());
    let result = rewind(&b, "apply", preview.version.as_deref()).await;
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    assert_eq!(source.stops(), 1);
    assert_eq!(b.adapter.starts().len(), 1);
    let recovery = result.recovery.unwrap();
    assert_eq!(recovery.prompt.text, "original prompt");
    assert_eq!(recovery.prompt.attachments[0].base64, "aGVsbG8=");
    assert_eq!(recovery.follow_ups[0].user_id.as_deref(), Some("other"));
    assert_eq!(result.source_suspended, Some(true));
    assert!(b.store.rows.lock().unwrap()[0].rewind_ledger.is_some());
}

#[tokio::test]
async fn stale_preview_and_wrong_side_never_stop_the_source() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let result = rewind(&b, "apply", Some("stale")).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
    let mut command = json!({"type":"session.rewind","machineId":"m","sessionId":"source","requestId":"bad","action":"preview","at":at()});
    command["at"]["side"] = "assistant".into();
    send(&b, command).await;
    assert_eq!(b.source.asked.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn save_failure_keeps_source_running_and_no_recovery_is_claimed() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let preview = rewind(&b, "preview", None).await;
    b.store.fail.store(true, Ordering::SeqCst);
    let result = rewind(&b, "apply", preview.version.as_deref()).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(false));
    assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
}

#[tokio::test]
async fn lost_apply_reply_is_deduplicated_even_after_explicit_source_resume() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let result = apply(&b).await;
    assert_eq!(outcome(&result), "applied");
    let source = b.adapter.last_session().unwrap();
    send(
        &b,
        json!({"type":"session.resume","sessionId":"source","clientMsgId":"resume"}),
    )
    .await;
    let before_reads = b.source.asked.lock().unwrap().len();
    let retry = rewind(&b, "apply", None).await;
    assert_eq!(outcome(&retry), "applied");
    assert_eq!(retry.source_suspended, Some(false));
    assert_eq!(source.stops(), 1);
    assert_eq!(b.source.asked.lock().unwrap().len(), before_reads);
    assert!(retry.recovery.is_some());
}

#[tokio::test]
async fn restart_replays_applied_recovery_without_a_live_ring_or_second_stop() {
    let store = Arc::default();
    let b = build(Arc::clone(&store), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    let restored = build(store, true);
    restored.manager.hydrate_session_meta().await;
    let result = rewind(&restored, "apply", None).await;
    assert_eq!(outcome(&result), "applied");
    assert!(result.recovery.is_some());
    assert!(restored.adapter.starts().is_empty());
    assert!(restored.source.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn explicit_continuation_uses_frozen_native_cut_and_sends_nothing() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    send(&b, continuation("branch-1")).await;
    assert_eq!(b.adapter.starts().len(), 2, "{}", b.out.error_text());
    let started = b.adapter.starts();
    assert_eq!(started[1].args.get("resume"), Some(&json!("native-source")));
    assert_eq!(
        started[1].args.get("resumeSessionAt"),
        Some(&json!("prior-answer"))
    );
    assert!(b.adapter.last_session().unwrap().sent().is_empty());
    send(&b, continuation("lost-reply-retry")).await;
    assert_eq!(b.adapter.starts().len(), 2);
    let ledger: Value = serde_json::from_str(
        b.store
            .rows
            .lock()
            .unwrap()
            .iter()
            .find(|row| row.session_id == "source")
            .unwrap()
            .rewind_ledger
            .as_deref()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(ledger["operations"][0]["targetSessionId"], "continuation");
}

#[tokio::test]
async fn continuation_reservation_failure_never_starts_an_agent() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    b.store.fail.store(true, Ordering::SeqCst);
    send(&b, continuation("branch-1")).await;
    assert_eq!(b.adapter.starts().len(), 1);
    assert!(b
        .out
        .error_text()
        .contains("reservation could not be saved"));
}

#[tokio::test]
async fn first_prompt_continuation_inherits_the_sources_account_without_native_resume() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    {
        let mut read = b.source.read.lock().unwrap();
        read.turns = 0;
        read.claude_entry = None;
        read.seed.turns = 0;
        read.seed.text.clear();
    }
    assert_eq!(outcome(&apply(&b).await), "applied");
    send(&b, continuation("first-prompt")).await;
    let started = b.adapter.starts();
    assert_eq!(started.len(), 2, "{}", b.out.error_text());
    assert_eq!(
        started[1].provider_account_source.as_deref(),
        Some("source")
    );
    assert!(!started[1].args.contains_key("resume"));
    assert!(b.adapter.last_session().unwrap().sent().is_empty());
}

#[tokio::test]
async fn failed_resume_cannot_restore_recovery_after_a_concurrent_discard() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    let gate = Arc::new(tokio::sync::Notify::new());
    *b.store.fail_next.lock().unwrap() = Some(Arc::clone(&gate));
    let resume = send(
        &b,
        json!({"type":"session.resume","sessionId":"source","clientMsgId":"resume"}),
    );
    let discard = async {
        while !b.store.save_waiting.load(Ordering::SeqCst) {
            tokio::task::yield_now().await;
        }
        let mut discard = Box::pin(rewind(&b, "discard", None));
        tokio::select! {
            result = &mut discard => panic!("discard bypassed the in-flight resume: {}", outcome(&result)),
            () = async { for _ in 0..100 { tokio::task::yield_now().await; } } => {}
        }
        gate.notify_one();
        discard.await
    };
    let ((), discarded) = tokio::join!(resume, discard);
    assert_eq!(outcome(&discarded), "discarded");
    let restored = build(Arc::clone(&b.store), true);
    restored.manager.hydrate_session_meta().await;
    let replay = rewind(&restored, "apply", None).await;
    assert_eq!(outcome(&replay), "error");
    assert!(replay.error.unwrap().contains("discarded"));
    assert!(replay.recovery.is_none());
}

#[tokio::test]
async fn frozen_cut_cannot_be_replaced_with_a_seed_or_different_folder() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    let mut command = continuation("branch-1");
    command["cwd"] = "/different".into();
    send(&b, command).await;
    let mut command = continuation("branch-2");
    command["at"] = at();
    send(&b, command).await;
    assert_eq!(b.adapter.starts().len(), 1);
}

#[tokio::test]
async fn discard_drops_recovery_but_retains_idempotency_tombstone() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    assert_eq!(outcome(&rewind(&b, "discard", None).await), "discarded");
    let result = rewind(&b, "apply", None).await;
    assert_eq!(outcome(&result), "error");
    assert!(result.error.unwrap().contains("discarded"));
    assert_eq!(b.adapter.sessions()[0].stops(), 1);
}

async fn busy(b: &Built) {
    b.adapter
        .last_session()
        .unwrap()
        .queue()
        .push(cadre_daemon::NormalizedEvent::new(
            cadre_protocol::generated::EventKind::AssistantText,
            json!({"text":"working"}),
        ));
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

fn waiting(text: &str) -> Value {
    json!({"type":"session.input","sessionId":"source","userId":"owner","text":text,
        "clientMsgId":text,"mentions":[],"queueWhenBusy":true,"steer":false})
}

fn queue_now(b: &Built) -> Vec<cadre_protocol::generated::QueueEntry> {
    b.out
        .events()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            DaemonEvent::QueueState(queue) => Some(queue.entries),
            _ => None,
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn owned_waiting_input_is_saved_before_removal_and_survives_restart() {
    let store = Arc::default();
    let b = build(Arc::clone(&store), false);
    spawn(&b).await;
    busy(&b).await;
    let mut command = waiting("owned follow-up");
    command["effort"] = "high".into();
    send(&b, command).await;
    assert_eq!(queue_now(&b).len(), 1);
    let result = apply(&b).await;
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    let input = result.recovery.unwrap().follow_ups.pop().unwrap();
    assert_eq!(input.text, "owned follow-up");
    assert_eq!(input.user_id.as_deref(), Some("owner"));
    assert_eq!(input.effort.as_deref(), Some("high"));
    assert!(input.queued_id.is_some());
    assert!(queue_now(&b).is_empty());
    let restored = build(store, true);
    restored.manager.hydrate_session_meta().await;
    assert_eq!(
        rewind(&restored, "apply", None)
            .await
            .recovery
            .unwrap()
            .follow_ups
            .last()
            .unwrap()
            .text,
        "owned follow-up"
    );
}

#[tokio::test]
async fn foreign_and_plugin_waiting_inputs_refuse_before_suspension_or_read() {
    for foreign in [true, false] {
        let b = build(Arc::default(), false);
        spawn(&b).await;
        busy(&b).await;
        let mut command = waiting("not owned by this recovery");
        if foreign {
            b.manager
                .set_default_role("other", cadre_protocol::generated::Role::Collaborator);
            command["userId"] = "other".into();
            b.manager
                .handle(
                    serde_json::from_value(command).unwrap(),
                    &ctx("other", Some(("other", "Other")), &b.out),
                )
                .await;
        } else {
            command["pluginOrigin"] = json!({"pluginId":"planner"});
            send(&b, command).await;
        }
        assert_eq!(queue_now(&b).len(), 1);
        let result = rewind(&b, "preview", None).await;
        assert_eq!(outcome(&result), "error");
        assert!(result.error.unwrap().contains("another person or plugin"));
        assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
        assert!(b.source.asked.lock().unwrap().is_empty());
        assert_eq!(queue_now(&b).len(), 1);
    }
}

#[tokio::test]
async fn steered_input_is_refused_without_withdrawing_or_adopting_it() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    busy(&b).await;
    let mut command = waiting("steer still in flight");
    command["steer"] = true.into();
    send(&b, command).await;
    assert_eq!(b.adapter.last_session().unwrap().steers().len(), 1);
    let result = rewind(&b, "preview", None).await;
    assert_eq!(outcome(&result), "error");
    assert!(result.error.unwrap().contains("steered"));
    assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
    assert_eq!(queue_now(&b).len(), 1);
}

#[tokio::test]
async fn failed_stop_keeps_the_barrier_and_never_claims_recovery() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    b.adapter
        .last_session()
        .unwrap()
        .fail_stop("vendor refused");
    let result = apply(&b).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(true));
    assert!(result.error.unwrap().contains("vendor refused"));
    assert!(result.recovery.is_none());
    let before = b.adapter.last_session().unwrap().sent().len();
    send(&b, waiting("blocked")).await;
    assert_eq!(b.adapter.last_session().unwrap().sent().len(), before);
}

#[tokio::test(start_paused = true)]
async fn stop_timeout_keeps_the_durable_barrier() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    b.adapter
        .last_session()
        .unwrap()
        .hold_stop(Arc::new(tokio::sync::Notify::new()));
    let result = apply(&b).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(true));
    assert!(result.error.unwrap().contains("did not stop in time"));
    assert!(b.store.rows.lock().unwrap()[0].suspension.is_some());
}

#[tokio::test]
async fn natural_exit_while_stop_is_in_flight_accepts_the_observed_terminal_pump() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let agent = b.adapter.last_session().unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.fail_stop("transport already closed");
    agent.hold_stop(Arc::clone(&gate));
    let transaction = apply(&b);
    let natural_exit = async {
        for _ in 0..1000 {
            if agent.stops() != 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(agent.stops(), 1);
        agent.queue().close();
        for _ in 0..1000 {
            if b.manager.state_of("source") == cadre_protocol::generated::SessionState::Dead {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            b.manager.state_of("source"),
            cadre_protocol::generated::SessionState::Dead
        );
        gate.notify_one();
    };
    let (result, ()) = tokio::join!(transaction, natural_exit);
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    assert_eq!(agent.stops(), 1);
}

#[tokio::test]
async fn unfinished_apply_retries_final_read_without_stopping_the_ended_agent_again() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    b.source.fail_read_at.store(3, Ordering::SeqCst);
    assert_eq!(outcome(&apply(&b).await), "error");
    let result = rewind(&b, "apply", None).await;
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    assert_eq!(b.adapter.sessions()[0].stops(), 1);
}

#[tokio::test]
async fn resumed_unfinished_rewind_can_never_stop_the_source_again() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    b.source.fail_read_at.store(3, Ordering::SeqCst);
    let result = apply(&b).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(true));
    send(
        &b,
        json!({"type":"session.resume","sessionId":"source","clientMsgId":"resume"}),
    )
    .await;
    let result = rewind(&b, "apply", None).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(false));
    assert!(result.error.unwrap().contains("explicitly resumed"));
    assert!(result.recovery.is_some());
    assert_eq!(b.adapter.sessions()[0].stops(), 1);
}

#[tokio::test]
async fn observers_and_unshared_callers_never_read_the_transcript() {
    for user in ["observer", "stranger"] {
        let b = build(Arc::default(), false);
        spawn(&b).await;
        b.manager
            .set_default_role("observer", cadre_protocol::generated::Role::Observer);
        let command = json!({"type":"session.rewind","machineId":"m","sessionId":"source","requestId":"forbidden","action":"preview","at":at()});
        b.manager
            .handle(
                serde_json::from_value(command).unwrap(),
                &ctx(&format!("relay:m:{user}"), Some((user, user)), &b.out),
            )
            .await;
        assert!(b.source.asked.lock().unwrap().is_empty());
        assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
        assert!(b.out.events().iter().any(|event| matches!(event, DaemonEvent::SessionRewindResult(result) if outcome(result) == "error")));
    }
}

#[tokio::test]
async fn accepted_input_finishes_delivery_before_rewind_can_freeze_or_stop() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let agent = b.adapter.last_session().unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.hold_effort(Arc::clone(&gate));
    let before = agent.efforts().len();
    let mut input = waiting("accepted before freeze");
    input["queueWhenBusy"] = false.into();
    input["effort"] = "high".into();
    let delivery = send(&b, input);
    let transaction = async {
        for _ in 0..1000 {
            if agent.efforts().len() > before {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            agent.efforts().len(),
            before + 1,
            "the accepted send reached adapter control"
        );
        let preview = rewind(&b, "preview", None).await;
        assert_eq!(outcome(&preview), "preview");
        let applying = rewind(&b, "apply", preview.version.as_deref());
        let release = async {
            for _ in 0..100 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                agent.stops(),
                0,
                "no stop while accepted delivery holds admission"
            );
            assert!(
                b.store.rows.lock().unwrap().is_empty(),
                "no frozen snapshot before delivery settles"
            );
            b.source
                .read
                .lock()
                .unwrap()
                .recovered_inputs
                .as_mut()
                .unwrap()
                .1
                .push(
                    serde_json::from_value(
                        json!({"text":"accepted before freeze","attachments":[]}),
                    )
                    .unwrap(),
                );
            gate.notify_one();
        };
        let (result, ()) = tokio::join!(applying, release);
        assert_eq!(outcome(&result), "applied", "{:?}", result.error);
        assert_eq!(
            result.recovery.unwrap().follow_ups.last().unwrap().text,
            "accepted before freeze"
        );
    };
    tokio::join!(delivery, transaction);
    assert_eq!(agent.sent(), vec!["accepted before freeze"]);
    assert_eq!(agent.stops(), 1);
}

#[tokio::test]
async fn unfinished_apply_recovers_owned_queue_from_disk_after_restart() {
    let store = Arc::default();
    let b = build(Arc::clone(&store), false);
    spawn(&b).await;
    busy(&b).await;
    send(&b, waiting("durable waiting input")).await;
    b.source.fail_read_at.store(3, Ordering::SeqCst);
    assert_eq!(outcome(&apply(&b).await), "error");
    assert_eq!(
        queue_now(&b).len(),
        1,
        "queue custody stays with the reservation until final save"
    );
    let restored = build(store, true);
    restored.manager.hydrate_session_meta().await;
    let result = rewind(&restored, "apply", None).await;
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    assert_eq!(
        result.recovery.unwrap().follow_ups.last().unwrap().text,
        "durable waiting input"
    );
    assert!(restored.adapter.starts().is_empty());
}

#[tokio::test]
async fn discarding_a_never_delivered_apply_blocks_a_late_request_without_stopping() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let preview = rewind(&b, "preview", None).await;
    assert_eq!(outcome(&rewind(&b, "discard", None).await), "discarded");
    let delayed = rewind(&b, "apply", preview.version.as_deref()).await;
    assert_eq!(outcome(&delayed), "error");
    assert!(delayed.error.unwrap().contains("discarded"));
    assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
}

#[tokio::test]
async fn final_read_never_substitutes_another_prompt_at_the_same_numeric_location() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    let agent = b.adapter.last_session().unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.hold_stop(Arc::clone(&gate));
    let transaction = apply(&b);
    let rewrite = async {
        for _ in 0..1000 {
            if agent.stops() != 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(agent.stops(), 1);
        b.source
            .read
            .lock()
            .unwrap()
            .recovered_inputs
            .as_mut()
            .unwrap()
            .1[0]
            .text = "replacement prompt".into();
        gate.notify_one();
    };
    let (result, ()) = tokio::join!(transaction, rewrite);
    assert_eq!(outcome(&result), "error");
    assert_eq!(result.source_suspended, Some(true));
    assert!(result
        .error
        .unwrap()
        .contains("selected prompt or native cut changed"));
    assert!(result.recovery.is_none());
}

#[tokio::test]
async fn final_read_preserves_the_selected_sequence_and_existing_sent_follow_ups() {
    for rewrite_kind in ["follow-up", "sequence", "native-id"] {
        let b = build(Arc::default(), false);
        spawn(&b).await;
        let agent = b.adapter.last_session().unwrap();
        let gate = Arc::new(tokio::sync::Notify::new());
        agent.hold_stop(Arc::clone(&gate));
        let transaction = apply(&b);
        let rewrite = async {
            for _ in 0..1000 {
                if agent.stops() != 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
            assert_eq!(agent.stops(), 1);
            let mut read = b.source.read.lock().unwrap();
            match rewrite_kind {
                "sequence" => read.recovered_inputs.as_mut().unwrap().0 += 1,
                "native-id" => read.native_id = Some("native-other".into()),
                _ => {
                    read.recovered_inputs.as_mut().unwrap().1[1].text = "rewritten follow-up".into()
                }
            }
            drop(read);
            gate.notify_one();
        };
        let (result, ()) = tokio::join!(transaction, rewrite);
        assert_eq!(outcome(&result), "error");
        assert_eq!(result.source_suspended, Some(true));
        assert!(result
            .error
            .unwrap()
            .contains("selected prompt or native cut changed"));
        assert!(result.recovery.is_none());
    }
}

#[tokio::test]
async fn durable_freeze_refuses_new_input_queue_flush_and_rebind() {
    let b = build(Arc::default(), false);
    spawn(&b).await;
    busy(&b).await;
    send(&b, waiting("owned before barrier")).await;
    let agent = b.adapter.last_session().unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.hold_stop(Arc::clone(&gate));
    let transaction = apply(&b);
    let attempts = async {
        for _ in 0..1000 {
            if agent.stops() != 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(agent.stops(), 1);
        assert!(b.store.rows.lock().unwrap()[0].suspension.is_some());
        send(&b, waiting("too late")).await;
        send(
            &b,
            json!({"type":"session.queue.flush","sessionId":"source","userId":"owner"}),
        )
        .await;
        send(
            &b,
            json!({"type":"session.setModel","sessionId":"source","model":"replacement"}),
        )
        .await;
        assert!(agent.sent().is_empty());
        assert_eq!(b.adapter.starts().len(), 1);
        assert_eq!(queue_now(&b).len(), 1);
        gate.notify_one();
    };
    let (result, ()) = tokio::join!(transaction, attempts);
    assert_eq!(outcome(&result), "applied", "{:?}", result.error);
    assert_eq!(
        result.recovery.unwrap().follow_ups.last().unwrap().text,
        "owned before barrier"
    );
}

#[tokio::test]
async fn continuation_keeps_the_sources_native_plan_permission_mode() {
    let b = build(Arc::default(), false);
    send(
        &b,
        json!({"type":"session.spawn","machineId":"m","vendor":"claude","cwd":"/repo",
        "args":{"model":"source-model","permissionMode":"plan"}}),
    )
    .await;
    assert_eq!(
        b.adapter.starts()[0].permission_mode.as_deref(),
        Some("plan")
    );
    assert_eq!(outcome(&apply(&b).await), "applied");
    let mut forged = continuation("forged");
    forged["model"] = "different-model".into();
    send(&b, forged).await;
    assert_eq!(b.adapter.starts().len(), 1);
    send(&b, continuation("native-plan")).await;
    assert_eq!(
        b.adapter.starts()[1].permission_mode.as_deref(),
        Some("plan")
    );
    assert!(!b.adapter.starts()[1].bypass_approvals);
    assert!(b.adapter.last_session().unwrap().sent().is_empty());
}

#[derive(Default)]
struct Files {
    private_revision: AtomicUsize,
    fail_restore: AtomicBool,
    restores: Mutex<Vec<(String, Value, Vec<String>)>>,
    captures: Mutex<Vec<String>>,
}
#[async_trait::async_trait]
impl cadre_daemon::rewind_files::FileCheckpoints for Files {
    fn fresh(&self, session: &str) {
        self.captures
            .lock()
            .unwrap()
            .push(format!("fresh:{session}"));
    }
    async fn before(
        &self,
        session: &str,
        _: &str,
        _: Option<cadre_daemon::rewind_files::FileCut>,
        text: &str,
    ) -> Result<(), String> {
        self.captures
            .lock()
            .unwrap()
            .push(format!("before:{session}:{text}"));
        Ok(())
    }
    async fn after(
        &self,
        session: &str,
        _: &str,
        _: cadre_daemon::rewind_files::FileAnchor,
    ) -> Result<(), String> {
        self.captures
            .lock()
            .unwrap()
            .push(format!("after:{session}"));
        Ok(())
    }
    async fn preview(
        &self,
        _: &str,
        _: &str,
        anchor: cadre_daemon::rewind_files::FileAnchor,
        _: &ReplyContext,
    ) -> Result<cadre_daemon::rewind_files::FilePlan, String> {
        assert_eq!(anchor.native_id, "native-source");
        assert_eq!(anchor.seq, 42);
        assert_eq!(anchor.text, "original prompt");
        Ok(cadre_daemon::rewind_files::FilePlan {
            view: json!({"state":"available","files":[{"path":"safe.txt","change":"restore","bytes":3},{"path":"conflict.txt","change":"restore","bytes":3,"conflict":"changed outside answer"}],"omitted":1}),
            private: json!({"hash": self.private_revision.load(Ordering::SeqCst)}),
        })
    }
    async fn restore(
        &self,
        operation: &str,
        plan: &cadre_daemon::rewind_files::FilePlan,
        selected: &[String],
        _: &ReplyContext,
        permit: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String> {
        assert!(permit());
        self.restores.lock().unwrap().push((
            operation.into(),
            plan.private.clone(),
            selected.to_vec(),
        ));
        if self.fail_restore.load(Ordering::SeqCst) {
            Err("partial restoration; completed paths and backups retained".into())
        } else {
            Ok(())
        }
    }
}
async fn selected_apply(b: &Built, version: Option<&str>, paths: &[&str]) -> SessionRewindResult {
    let mut command = json!({"type":"session.rewind","machineId":"m","sessionId":"source","requestId":"rewind-1","action":"apply","at":at(),"fileSelection":paths});
    if let Some(version) = version {
        command["expectedVersion"] = version.into();
    }
    send(b, command).await;
    b.out
        .events()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            DaemonEvent::SessionRewindResult(result) => Some(result),
            _ => None,
        })
        .unwrap()
}
#[tokio::test]
async fn private_file_fingerprint_changes_invalidate_the_preview_before_stopping() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    let preview = rewind(&b, "preview", None).await;
    files.private_revision.store(1, Ordering::SeqCst);
    let result = selected_apply(&b, preview.version.as_deref(), &["safe.txt"]).await;
    assert_eq!(outcome(&result), "error");
    assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
    assert!(files.restores.lock().unwrap().is_empty());
}
#[tokio::test]
async fn file_selection_rejects_conflicts_duplicates_and_unknown_paths_before_stop() {
    for selected in [
        vec!["conflict.txt"],
        vec!["missing"],
        vec!["safe.txt", "safe.txt"],
    ] {
        let b = build(Arc::default(), false);
        let files = Arc::new(Files::default());
        b.manager.set_file_checkpoints(files.clone());
        spawn(&b).await;
        let preview = rewind(&b, "preview", None).await;
        assert_eq!(
            outcome(&selected_apply(&b, preview.version.as_deref(), &selected).await),
            "error"
        );
        assert_eq!(b.adapter.last_session().unwrap().stops(), 0);
        assert!(files.restores.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn selected_restore_failure_retains_suspension_and_retries_the_frozen_selection() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    let preview = rewind(&b, "preview", None).await;
    files.fail_restore.store(true, Ordering::SeqCst);
    let first = selected_apply(&b, preview.version.as_deref(), &["safe.txt"]).await;
    assert_eq!(outcome(&first), "error");
    assert_eq!(first.source_suspended, Some(true));
    files.fail_restore.store(false, Ordering::SeqCst);
    let retry = selected_apply(&b, None, &[]).await;
    assert_eq!(outcome(&retry), "applied");
    assert_eq!(
        retry.recovery.unwrap().restored_files,
        Some(vec!["safe.txt".into()])
    );
    assert_eq!(files.restores.lock().unwrap().len(), 2);
    assert!(files
        .restores
        .lock()
        .unwrap()
        .iter()
        .all(|(_, _, selected)| selected == &["safe.txt"]));
    assert_eq!(
        outcome(&selected_apply(&b, None, &["missing"]).await),
        "applied"
    );
    assert_eq!(files.restores.lock().unwrap().len(), 2);
}
#[tokio::test]
async fn explicit_resume_cancels_further_file_restoration() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    let preview = rewind(&b, "preview", None).await;
    files.fail_restore.store(true, Ordering::SeqCst);
    assert_eq!(
        outcome(&selected_apply(&b, preview.version.as_deref(), &["safe.txt"]).await),
        "error"
    );
    send(
        &b,
        json!({"type":"session.resume","sessionId":"source","clientMsgId":"resume-files"}),
    )
    .await;
    files.fail_restore.store(false, Ordering::SeqCst);
    let retry = selected_apply(&b, None, &["safe.txt"]).await;
    assert_eq!(outcome(&retry), "error");
    assert!(retry.error.unwrap().contains("explicitly resumed"));
    assert_eq!(files.restores.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn an_unselected_restore_never_calls_the_filesystem_backend() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    assert_eq!(outcome(&apply(&b).await), "applied");
    assert!(files.restores.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_slow_optional_checkpoint_transcript_read_does_not_block_input_delivery() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    b.source.hold_read.store(true, Ordering::SeqCst);
    let delivered = tokio::time::timeout(std::time::Duration::from_secs(3), send(&b, json!({
        "type":"session.input","sessionId":"source","userId":"owner","clientMsgId":"slow-checkpoint",
        "text":"deliver despite the optional reader","attachments":[],"queueWhenBusy":false
    }))).await;
    assert!(
        delivered.is_ok(),
        "an optional transcript lookup blocked sending"
    );
    assert_eq!(
        b.adapter.last_session().unwrap().sent(),
        vec!["deliver despite the optional reader"]
    );
    assert!(files
        .captures
        .lock()
        .unwrap()
        .iter()
        .any(|capture| capture == "before:source:deliver despite the optional reader"));
}

#[tokio::test]
async fn passive_capture_runs_before_delivery_and_after_the_observed_native_settle() {
    use cadre_daemon::adapter::NormalizedEvent;
    use cadre_protocol::generated::EventKind;
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    assert_eq!(files.captures.lock().unwrap().as_slice(), &["fresh:source"]);
    {
        let mut read = b.source.read.lock().unwrap();
        read.recovered_inputs.as_mut().unwrap().1.truncate(1);
    }
    send(&b, json!({"type":"session.input","sessionId":"source","userId":"owner","name":"Owner","clientMsgId":"captured","text":"original prompt","attachments":[],"queueWhenBusy":false})).await;
    let agent = b.adapter.last_session().unwrap();
    assert_eq!(agent.sent(), vec!["original prompt"]);
    assert!(files
        .captures
        .lock()
        .unwrap()
        .iter()
        .any(|capture| capture == "before:source:original prompt"));
    assert!(!files
        .captures
        .lock()
        .unwrap()
        .iter()
        .any(|capture| capture == "after:source"));
    agent.queue().push(NormalizedEvent::new(
        EventKind::Status,
        json!({"phase":"result"}),
    ));
    for _ in 0..1000 {
        if files
            .captures
            .lock()
            .unwrap()
            .iter()
            .any(|capture| capture == "after:source")
        {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(
        files.captures.lock().unwrap().last().unwrap(),
        "after:source"
    );
}
#[tokio::test]
async fn a_running_agent_in_a_nested_folder_prevents_selected_restoration() {
    let b = build(Arc::default(), false);
    let files = Arc::new(Files::default());
    b.manager.set_file_checkpoints(files.clone());
    spawn(&b).await;
    send(&b, json!({"type":"session.spawn","machineId":"m","vendor":"claude","cwd":"/repo/nested","args":{}})).await;
    send(&b, json!({"type":"session.input","sessionId":"continuation","userId":"owner","name":"Owner","clientMsgId":"other-work","text":"work","attachments":[],"queueWhenBusy":false})).await;
    let preview = rewind(&b, "preview", None).await;
    let result = selected_apply(&b, preview.version.as_deref(), &["safe.txt"]).await;
    assert_eq!(outcome(&result), "error");
    assert!(result.error.unwrap().contains("another managed agent"));
    assert!(files.restores.lock().unwrap().is_empty());
}
