//! Native receipts follow actual delivery, never public attribution or a queued echo.
mod common;
use cadre_daemon::input_provenance::{InputBinding, InputDelivery, InputObserver};
use cadre_daemon::{NormalizedEvent, PluginPrompts};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, PluginTurnOrigin, SessionInput,
};
use common::{ctx, Harness, HarnessOptions};
use serde_json::json;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Clone, Debug)]
enum Fact {
    Begin(InputDelivery, Vec<Option<Uuid>>),
    Accepted(Uuid),
    Refused(Uuid),
    Uncertain(Uuid),
    Invalidated(InputBinding),
}
#[derive(Default)]
struct Witness(Mutex<Vec<Fact>>);
impl InputObserver for Witness {
    fn begin(&self, d: &InputDelivery, receipts: &[Option<Uuid>]) {
        self.0
            .lock()
            .unwrap()
            .push(Fact::Begin(d.clone(), receipts.into()));
    }
    fn accepted(&self, d: &InputDelivery) {
        self.0.lock().unwrap().push(Fact::Accepted(d.id));
    }
    fn refused(&self, d: &InputDelivery) {
        self.0.lock().unwrap().push(Fact::Refused(d.id));
    }
    fn uncertain(&self, d: &InputDelivery) {
        self.0.lock().unwrap().push(Fact::Uncertain(d.id));
    }
    fn invalidate(&self, binding: &InputBinding) {
        self.0
            .lock()
            .unwrap()
            .push(Fact::Invalidated(binding.clone()));
    }
}
impl Witness {
    fn facts(&self) -> Vec<Fact> {
        self.0.lock().unwrap().clone()
    }
    fn begin(&self) -> Vec<(InputDelivery, Vec<Option<Uuid>>)> {
        self.facts()
            .into_iter()
            .filter_map(|fact| {
                if let Fact::Begin(d, r) = fact {
                    Some((d, r))
                } else {
                    None
                }
            })
            .collect()
    }
}
fn input(text: &str) -> SessionInput {
    serde_json::from_value(json!({"type":"session.input","sessionId":"s-1","userId":"u-1","clientMsgId":format!("m-{text}"),"text":text,"queueWhenBusy":true})).unwrap()
}
async fn setup(options: HarnessOptions) -> (Harness, Arc<Witness>) {
    let witness = Arc::new(Witness::default());
    let h = Harness::build(HarnessOptions {
        input_observer: Some(witness.clone()),
        ..options
    });
    h.spawn(&ctx("c-owner", Some(("u-1", "Owner")), &h.out))
        .await;
    (h, witness)
}
async fn native(h: &Harness, text: &str, steer: bool) -> Uuid {
    let receipt = Uuid::new_v4();
    let seal = h
        .manager
        .prepare_reviewed_input("s-1", text, receipt)
        .unwrap();
    let mut command = input(text);
    command.steer = steer;
    h.manager
        .reviewed_input(
            command,
            &ctx("c-owner", Some(("u-1", "Owner")), &h.out),
            seal,
        )
        .await
        .unwrap();
    receipt
}
async fn busy(h: &Harness) {
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({"text":"working"}),
        ));
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while h.out.session_events(EventKind::AssistantText).is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the synthetic assistant turn must be observed before testing busy input");
}
/// The pump handles one event and its due flushes before polling the next. An unknown
/// status is lifecycle-neutral, so observing this marker proves earlier events and
/// their flushes completed without starting a new turn or settling the current one.
async fn pump_barrier(h: &Harness) {
    let marker = Uuid::new_v4().to_string();
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push(NormalizedEvent::new(
            EventKind::Status,
            json!({"phase":"input-provenance-test-barrier","marker":marker}),
        ));
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while !h.out.session_events(EventKind::Status).iter().any(|event| {
            event.event.data.as_ref().is_some_and(|data| {
                data.get("marker").and_then(serde_json::Value::as_str) == Some(marker.as_str())
            })
        }) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the event pump must process the ordered lifecycle-neutral marker");
}
#[tokio::test]
async fn exact_native_seal_is_one_use_and_acceptance_follows_adapter_ok() {
    let (h, w) = setup(HarnessOptions::default()).await;
    let receipt = Uuid::new_v4();
    let seal = h
        .manager
        .prepare_reviewed_input("s-1", "draw a tree", receipt)
        .unwrap();
    assert!(w.facts().is_empty(), "preparation is no delivery evidence");
    let owner = ctx("c-owner", Some(("u-1", "Owner")), &h.out);
    let mut altered = input("draw a tree");
    altered.text = "draw a ship".into();
    assert!(h
        .manager
        .reviewed_input(altered, &owner, seal.clone())
        .await
        .is_err());
    assert!(w.facts().is_empty());
    h.manager
        .reviewed_input(input("draw a tree"), &owner, seal.clone())
        .await
        .unwrap();
    assert!(h
        .manager
        .reviewed_input(input("draw a tree"), &owner, seal)
        .await
        .is_err());
    let facts = w.facts();
    assert!(
        matches!(&facts[..],[Fact::Begin(d,r),Fact::Accepted(id)] if r==&vec![Some(receipt)] && d.id==*id)
    );
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["draw a tree"]
    );
}
#[tokio::test]
async fn public_origin_and_client_id_cannot_supply_a_receipt() {
    let (h, w) = setup(HarnessOptions::default()).await;
    let mut command = input("human attribution is not provenance");
    command.plugin_origin = Some(PluginTurnOrigin {
        plugin_id: "cadre.forged".into(),
        name: Some("Human".into()),
        contribution_id: None,
    });
    h.manager
        .handle(
            ClientCommand::SessionInput(command),
            &ctx("c-owner", Some(("u-1", "Owner")), &h.out),
        )
        .await;
    assert_eq!(w.begin()[0].1, vec![None]);
}
#[tokio::test]
async fn failed_adapter_send_never_reports_acceptance_or_proven_refusal() {
    let (h, w) = setup(HarnessOptions {
        send_error: Some("refused".into()),
        ..HarnessOptions::default()
    })
    .await;
    let receipt = native(&h, "not accepted", false).await;
    let facts = w.facts();
    assert!(
        matches!(&facts[..],[Fact::Begin(d,r),Fact::Uncertain(id)] if r==&vec![Some(receipt)] && d.id==*id)
    );
}
#[tokio::test]
async fn enqueue_is_not_delivery_and_mixed_flush_retains_unreviewed_member() {
    let (h, w) = setup(HarnessOptions::default()).await;
    busy(&h).await;
    let receipt = native(&h, "reviewed queued", false).await;
    h.manager
        .handle(
            ClientCommand::SessionInput(input("ordinary queued")),
            &ctx("c-owner", Some(("u-1", "Owner")), &h.out),
        )
        .await;
    assert!(
        w.facts().is_empty(),
        "queue state is not adapter acceptance"
    );
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push(NormalizedEvent::new(
            EventKind::Status,
            json!({"phase":"result"}),
        ));
    pump_barrier(&h).await;
    cadre_daemon::testing::flush_queue_now(&h.manager, "s-1").await;
    assert_eq!(w.begin()[0].1, vec![Some(receipt), None]);
    assert!(w
        .facts()
        .iter()
        .any(|fact| matches!(fact, Fact::Accepted(_))));
}
#[tokio::test]
async fn pending_steer_accepts_only_native_provider_consumption_and_once() {
    let (h, w) = setup(HarnessOptions {
        can_steer: true,
        ..HarnessOptions::default()
    })
    .await;
    busy(&h).await;
    let receipt = native(&h, "steer this", true).await;
    assert_eq!(w.begin()[0].1, vec![Some(receipt)]);
    assert!(!w.facts().iter().any(|f| matches!(f, Fact::Accepted(_))));
    let queued = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| {
            if let DaemonEvent::QueueState(q) = e {
                Some(q.entries)
            } else {
                None
            }
        })
        .next_back()
        .unwrap();
    let id = &queued[0].id;
    for _ in 0..2 {
        h.adapter.last_session().unwrap().queue().push(NormalizedEvent::new(EventKind::Status,json!({"phase":cadre_protocol::lifecycle::STEER_DELIVERED_PHASE,cadre_protocol::lifecycle::STEER_ID_KEY:id})));
        pump_barrier(&h).await;
    }
    assert_eq!(
        w.facts()
            .iter()
            .filter(|f| matches!(f, Fact::Accepted(_)))
            .count(),
        1
    );
}
#[tokio::test]
async fn capability_from_another_manager_with_same_public_id_and_epoch_is_refused() {
    let (a, _) = setup(HarnessOptions::default()).await;
    let (b, w) = setup(HarnessOptions::default()).await;
    let seal = a
        .manager
        .prepare_reviewed_input("s-1", "same id", Uuid::new_v4())
        .unwrap();
    assert!(b
        .manager
        .reviewed_input(
            input("same id"),
            &ctx("c-owner", Some(("u-1", "Owner")), &b.out),
            seal
        )
        .await
        .is_err());
    assert!(w.facts().is_empty());
}
#[tokio::test]
async fn native_exit_invalidates_the_exact_registration() {
    let (h, w) = setup(HarnessOptions::default()).await;
    let binding = h.manager.native_input_binding("s-1").unwrap();
    h.adapter.last_session().unwrap().queue().close();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while h.manager.state_of("s-1") != cadre_protocol::generated::SessionState::Dead {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("native stream closure must finish the session registration");
    assert!(w
        .facts()
        .iter()
        .any(|f| matches!(f,Fact::Invalidated(b) if b==&binding)));
    assert!(h
        .manager
        .prepare_reviewed_input("s-1", "after exit", Uuid::new_v4())
        .is_err());
}
struct Expansion;
impl PluginPrompts for Expansion {
    fn commands(&self) -> Vec<cadre_protocol::generated::SlashCommand> {
        vec![]
    }
    fn revision(&self) -> u64 {
        0
    }
    fn expand(&self, text: &str) -> Option<String> {
        (text == "/plugin:draw").then(|| "injected expansion".into())
    }
}
#[tokio::test]
async fn seal_binds_original_words_before_plugin_prompt_expansion() {
    let (h, w) = setup(HarnessOptions {
        plugin_prompts: Some(Arc::new(Expansion)),
        ..HarnessOptions::default()
    })
    .await;
    let receipt = native(&h, "/plugin:draw", false).await;
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["injected expansion"]
    );
    assert_eq!(w.begin()[0].1, vec![Some(receipt)]);
}

#[tokio::test]
async fn no_turn_proves_non_consumption_without_activating_a_receipt() {
    let (h, w) = setup(HarnessOptions {
        can_steer: true,
        ..HarnessOptions::default()
    })
    .await;
    busy(&h).await;
    h.adapter
        .last_session()
        .unwrap()
        .set_steer_outcome(cadre_protocol::lifecycle::SteerOutcome::NoTurn);
    let receipt = native(&h, "wait for next turn", true).await;
    assert!(
        matches!(&w.facts()[..],[Fact::Begin(d,r),Fact::Refused(id)] if r==&vec![Some(receipt)] && d.id==*id)
    );
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
}
#[tokio::test]
async fn successful_withdrawal_settles_pending_steer_without_acceptance() {
    let (h, w) = setup(HarnessOptions {
        can_steer: true,
        ..HarnessOptions::default()
    })
    .await;
    busy(&h).await;
    native(&h, "withdraw me", true).await;
    let queued = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| {
            if let DaemonEvent::QueueState(q) = e {
                Some(q.entries)
            } else {
                None
            }
        })
        .next_back()
        .unwrap();
    h.manager.handle(serde_json::from_value(json!({"type":"session.queue.defer","sessionId":"s-1","userId":"u-1","queuedId":queued[0].id})).unwrap(),&ctx("c-owner",Some(("u-1","Owner")),&h.out)).await;
    assert!(matches!(&w.facts()[..],[Fact::Begin(d,_),Fact::Refused(id)] if d.id==*id));
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
}
#[tokio::test]
async fn capability_text_is_bounded_by_exact_utf8_bytes() {
    let (h, _) = setup(HarnessOptions::default()).await;
    assert!(h
        .manager
        .prepare_reviewed_input("s-1", &"x".repeat(32 * 1024), Uuid::new_v4())
        .is_ok());
    assert!(h
        .manager
        .prepare_reviewed_input("s-1", &"x".repeat(32 * 1024 + 1), Uuid::new_v4())
        .is_err());
    assert!(h
        .manager
        .prepare_reviewed_input("s-1", &"树".repeat(12 * 1024), Uuid::new_v4())
        .is_err());
    assert!(h
        .manager
        .prepare_reviewed_input("s-1", "text", Uuid::nil())
        .is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_withdrawal_cannot_settle_or_unmark_a_replacement_attempt() {
    let (h, w) = setup(HarnessOptions {
        can_steer: true,
        ..HarnessOptions::default()
    })
    .await;
    busy(&h).await;
    native(&h, "same queued words", true).await;
    let agent = h.adapter.last_session().unwrap();
    let id = agent.steers()[0].0.clone();
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.delay_next_unsteer(gate.clone());
    let manager = h.manager.clone();
    let owner = ctx("c-owner", Some(("u-1", "Owner")), &h.out);
    let defer: ClientCommand = serde_json::from_value(
        json!({"type":"session.queue.defer","sessionId":"s-1","userId":"u-1","queuedId":id}),
    )
    .unwrap();
    let first_defer = defer.clone();
    let first_owner = owner.clone();
    let waiting = tokio::spawn(async move { manager.handle(first_defer, &first_owner).await });
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while agent.unsteers().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    h.manager.handle(defer, &owner).await;
    h.manager.handle(serde_json::from_value(json!({"type":"session.queue.steer","sessionId":"s-1","userId":"u-1","queuedId":id})).unwrap(),&owner).await;
    let begins = w.begin();
    assert_eq!(begins.len(), 2);
    assert_ne!(begins[0].0.id, begins[1].0.id);
    gate.notify_one();
    waiting.await.unwrap();
    let refused: Vec<_> = w
        .facts()
        .into_iter()
        .filter_map(|f| {
            if let Fact::Refused(id) = f {
                Some(id)
            } else {
                None
            }
        })
        .collect();
    assert_eq!(
        refused,
        vec![begins[0].0.id],
        "old withdrawal cannot settle replacement"
    );
    let queued = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| {
            if let DaemonEvent::QueueState(q) = e {
                Some(q.entries)
            } else {
                None
            }
        })
        .next_back()
        .unwrap();
    assert_eq!(queued[0].steering, Some(true));
}
#[tokio::test]
async fn uncertain_reviewed_steer_is_retained_and_never_automatically_flushed() {
    let (h, w) = setup(HarnessOptions {
        can_steer: true,
        ..HarnessOptions::default()
    })
    .await;
    busy(&h).await;
    let agent = h.adapter.last_session().unwrap();
    agent.fail_steer("lost response");
    native(&h, "do not automatically resend", true).await;
    assert!(matches!(&w.facts()[..],[Fact::Begin(d,_),Fact::Uncertain(id)] if d.id==*id));
    agent.queue().push(NormalizedEvent::new(
        EventKind::Status,
        json!({"phase":"result"}),
    ));
    pump_barrier(&h).await;
    cadre_daemon::testing::flush_queue_now(&h.manager, "s-1").await;
    assert!(agent.sent().is_empty());
    assert_eq!(w.begin().len(), 1);
}
