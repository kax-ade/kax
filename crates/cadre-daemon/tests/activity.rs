//! `cadre_protocol::lifecycle` as the daemon runs it: where the machine lives, what feeds it, and
//! what a client sees on the wire.
//!
//! Written from the reducer's transition table rather than from `state.rs`. Each case names the
//! cell it exercises and asserts the event a client would actually receive, because the whole
//! subject is a signal that until now existed and reached nobody.

mod common;

use cadre_daemon::testing::{FakeAdapter, FixedProbe};
use cadre_daemon::{AgentAdapter, NormalizedEvent, SpawnOptions};
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, RebindTarget, RebindTier, SessionAttach, SessionEvent, SessionInput,
    SessionOccupant, SessionOccupantKind, SessionRebind, TurnAcquire, Vendor,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};
use serde_json::{json, Value};
use std::sync::Arc;

/// Every `state_update` the daemon put on the wire, as `(seq, state, stopReason)`.
fn states(out: &Sink) -> Vec<(i64, String, Option<String>)> {
    out.session_events(EventKind::StateUpdate)
        .into_iter()
        .map(|e| {
            let data = e.event.data.clone().unwrap_or(Value::Null);
            (
                e.seq,
                data.get("state").and_then(Value::as_str).unwrap_or_default().to_string(),
                data.get("stopReason").and_then(Value::as_str).map(str::to_string),
            )
        })
        .collect()
}

/// The seq of the first event of `kind`.
fn seq_of(out: &Sink, kind: EventKind) -> i64 {
    out.session_events(kind).first().map(|e: &SessionEvent| e.seq).expect("the event was emitted")
}

/// Every session event as `(kind, seq)`, **in the order a client received them**.
///
/// Distinct from seq order and both are asserted, because they can disagree: the seq is stamped
/// where the event is minted and the delivery order is the daemon's outbox. A `state_update` given
/// the later number and broadcast first would reach a client before the event it describes.
fn delivered(out: &Sink) -> Vec<(EventKind, i64)> {
    out.events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionEvent(s) => Some((s.event.kind, s.seq)),
            _ => None,
        })
        .collect()
}

fn input(text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: "m-1".to_string(),
    })
}

fn allow(request_id: &str) -> ClientCommand {
    ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: "s-1".to_string(),
        request_id: request_id.to_string(),
        user_id: "u-1".to_string(),
        decision: PermissionDecisionDecision::Allow,
        scope: PermissionDecisionScope::Once,
    })
}

/// A spawned session with a live agent whose queue the test can talk through.
async fn live() -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    h.out.clear();
    (h, queue)
}

// ------------------------------------------------------------------ (idle, Start)

/// **The wiring, end to end.** An agent that says something moves the session to `running`, and the
/// edge is published *after* the event that caused it — a `state_update` whose seq preceded its
/// cause would tell a replaying client the session was working before the work arrived.
#[tokio::test]
async fn output_starts_the_session_and_the_edge_follows_the_event_that_caused_it() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "working" })));
    h.settle().await;

    let cause = seq_of(&h.out, EventKind::AssistantText);
    assert_eq!(states(&h.out), vec![(cause + 1, "running".to_string(), None)]);
    // …and in the outbox as well as in the numbering. A client reads the stream in the order it
    // arrives, so a `state_update` broadcast ahead of the event it describes is out of order even
    // with the higher seq.
    assert_eq!(
        delivered(&h.out),
        vec![(EventKind::AssistantText, cause), (EventKind::StateUpdate, cause + 1)]
    );
    h.manager.stop_all().await;
}

/// Edge-triggered on the wire, not only in the reducer: three more events in the same turn add
/// nothing, because "the session is running" was already said.
#[tokio::test]
async fn a_running_session_does_not_re_announce_itself_on_every_event() {
    let (h, queue) = live().await;

    for text in ["one", "two", "three"] {
        queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": text })));
    }
    h.settle().await;

    assert_eq!(states(&h.out).len(), 1, "one edge for one turn: {:?}", states(&h.out));
    h.manager.stop_all().await;
}

// ---------------------------------------------------------------- (running, Settle)

/// Both vendors' spellings of a finished turn settle the same way, and the reason is on the wire.
#[tokio::test]
async fn a_finished_turn_settles_the_session_with_its_reason() {
    for phase in ["result", "turn/completed"] {
        let (h, queue) = live().await;
        queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "hi" })));
        queue.push(NormalizedEvent::new(EventKind::Status, json!({ "phase": phase })));
        h.settle().await;

        let seen = states(&h.out);
        assert_eq!(seen.len(), 2, "{phase}: {seen:?}");
        assert_eq!(seen[0].1, "running", "{phase}");
        assert_eq!(
            (seen[1].1.as_str(), seen[1].2.as_deref()),
            ("idle", Some("end_turn")),
            "{phase}"
        );
        h.manager.stop_all().await;
    }
}

// -------------------------------------------------- (running, Block) / (requires_action, Unblock)

/// **`requires_action` comes free from the event the approval gate already raises**, and the answer
/// resumes the session — once. The daemon feeds no `respond_permission` operation, because the
/// `approval_resolved` it emits for the same decision has already retired the id; a second feed
/// would be an answer to a question nobody is holding.
#[tokio::test]
async fn a_question_blocks_the_session_and_the_answer_resumes_it_exactly_once() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    h.settle().await;
    assert_eq!(
        states(&h.out).iter().map(|s| s.1.clone()).collect::<Vec<_>>(),
        vec!["requires_action".to_string()]
    );

    h.manager.handle(allow("r-1"), &quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.settle().await;

    let seen = states(&h.out);
    assert_eq!(
        seen.iter().map(|s| s.1.clone()).collect::<Vec<_>>(),
        vec!["requires_action".to_string(), "running".to_string()],
        "one answer, one resumption: {seen:?}"
    );
    assert!(
        seen[1].0 > seq_of(&h.out, EventKind::ApprovalResolved),
        "the resumption follows the answer that caused it"
    );
    h.manager.stop_all().await;
}

/// The cell the design turns on: output arriving while a person is being waited on is not an
/// answer, so nothing is published and the session stays blocked.
#[tokio::test]
async fn output_arriving_while_blocked_publishes_nothing() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "meanwhile" })));
    queue.push(NormalizedEvent::new(EventKind::ToolResult, json!({ "toolCallId": "other" })));
    h.settle().await;

    assert_eq!(
        states(&h.out).iter().map(|s| s.1.clone()).collect::<Vec<_>>(),
        vec!["requires_action".to_string()]
    );
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------- the operations

/// A `send` the agent accepted is the only evidence a turn was submitted that does not depend on
/// the agent answering — and in `pty` mode it is the only evidence there is.
#[tokio::test]
async fn a_send_the_agent_accepted_starts_the_session() {
    let (h, _queue) = live().await;

    h.manager.handle(input("do the thing"), &quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.settle().await;

    assert_eq!(
        states(&h.out).iter().map(|s| s.1.clone()).collect::<Vec<_>>(),
        vec!["running".to_string()]
    );
    h.manager.stop_all().await;
}

/// **Recorded, not fixed.** A refused `send` leaves the session `running` in `sdk` mode, and the
/// operation feed cannot prevent it: `ops.rs` writes the `user_message` into the numbered stream
/// *before* `agent.send()` is called, so the observation has already started the machine by the
/// time the refusal is known. The refusal itself is answered to the sender alone and puts no event
/// on the session stream, so nothing settles it.
///
/// The direction of the error is the one `lifecycle.rs` argues for throughout: a session wrongly
/// `running` is visibly wrong to the person watching it and is corrected by the next settle, where
/// a session wrongly `idle` looks correct and is corrected by nothing. Closing it properly means
/// moving the log entry after the acceptance, which is a §7.2 R2 question and not this change's.
///
/// This test exists so that a later edit which reorders those two lines is *told* it has changed
/// something, rather than discovering it as a session stuck on a spinner.
#[tokio::test]
async fn a_refused_send_still_reads_as_running_because_the_log_entry_precedes_acceptance() {
    let h = Harness::build(HarnessOptions {
        send_error: Some("the agent is not taking messages".to_string()),
        ..HarnessOptions::default()
    });
    let asker = Sink::new();
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.out.clear();

    h.manager.handle(input("do the thing"), &ctx("c-1", Some(("u-1", "Ann")), &asker)).await;
    h.settle().await;

    assert!(asker.error_text().contains("did not accept your message"), "{}", asker.error_text());
    assert_eq!(
        states(&h.out).iter().map(|s| s.1.clone()).collect::<Vec<_>>(),
        vec!["running".to_string()],
        "the `user_message` that precedes the send is what started it"
    );
    // …and the operation feed did not add a second one on top of the observation.
    assert_eq!(states(&h.out).len(), 1);
    h.manager.stop_all().await;
}

/// `stop` settles the session, and the settle lands **before** the withdrawals its ending produces.
/// The order is the claim: a client learns the work stopped, and then that the questions it was
/// holding went with it.
#[tokio::test]
async fn stopping_a_session_settles_it_before_its_questions_are_withdrawn() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    h.settle().await;

    h.manager.stop("s-1").await;

    let seen = states(&h.out);
    let settle = seen.last().expect("stopping settles the session");
    assert_eq!((settle.1.as_str(), settle.2.as_deref()), ("idle", Some("_stopped")), "{seen:?}");
    assert!(
        settle.0 < seq_of(&h.out, EventKind::PermissionWithdrawn),
        "the settle precedes the withdrawal it causes"
    );
}

// --------------------------------------------------------------- the T0 interrupt

/// **A deliberate choice about which reason a client sees.** A T0 rebind that interrupts a turn
/// produces two settling facts in a row — the interrupt, then the `binding_changed` — and the
/// reducer's `(idle, Settle)` cell drops the second one's reason because the session has already
/// settled. So `cancelled` — ACP v2's own word for a successful cancel, hence no `_` prefix — is
/// what reaches the client, and `_rebound` never appears.
///
/// That is the right way round. The interrupt is when the work actually stopped, which is earlier
/// and truer than "the model change finished"; and it survives a `set_model` that then fails,
/// where waiting for `binding_changed` would leave a session reading `running` after its turn had
/// been cancelled.
#[tokio::test]
async fn a_t0_rebind_that_interrupts_a_turn_reports_the_cancellation_and_not_the_rebind() {
    let h = Harness::build(HarnessOptions { can_set_model: true, ..HarnessOptions::default() });
    let owner = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&owner).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "working" })));
    h.settle().await;
    h.out.clear();

    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &owner,
        )
        .await;
    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    vendor: None,
                    mode: None,
                    model: Some("opus".to_string()),
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                },
                accept_tier: RebindTier::T0,
                interrupt: true,
            }),
            &owner,
        )
        .await;
    h.settle().await;

    let seen = states(&h.out);
    assert_eq!(seen.len(), 1, "one settle, not two: {seen:?}");
    assert_eq!((seen[0].1.as_str(), seen[0].2.as_deref()), ("idle", Some("cancelled")));
    assert!(
        seen[0].0 < seq_of(&h.out, EventKind::BindingChanged),
        "the interrupt settles the session before the rebind is announced"
    );
    h.manager.stop_all().await;
}

// ---------------------------------------------------------------- termination

/// **The recursion terminates at depth two.** The `state_update` the daemon emits re-enters the
/// same funnel every other event does, and `Lifecycle::apply` classifies it as `Ignore` — so it
/// produces no second edge. Without that arm this would not fail an assertion; it would hang.
#[tokio::test]
async fn the_daemons_own_state_update_does_not_produce_another_one() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "hi" })));
    queue.push(NormalizedEvent::new(EventKind::Status, json!({ "phase": "result" })));
    h.settle().await;

    assert_eq!(states(&h.out).len(), 2, "exactly one edge each: {:?}", states(&h.out));
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------- mirrors

/// **A mirror publishes no activity state at all.** Its events are a transcript being re-read, and
/// the reducer's one rule for its caller is that replayed history must not be fed to it: a week-old
/// file would drive the session to `running` on a message from last Tuesday and leave it there,
/// because a transcript carries no record of having finished.
///
/// The gate is the same `alive` test the permission ledger already applies in `on_emitted`, so a
/// session nothing of this daemon's is executing is not fed.
#[tokio::test]
async fn a_mirrored_conversation_publishes_no_activity_state() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(4821),
            cwd: Some("/x".to_string()),
            detail: None,
            proc_start: None,
        }))),
        ..HarnessOptions::default()
    });
    let adapter: Arc<FakeAdapter> = h.adapter.clone();
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        Arc::new(move |_offset| {
            let adapter = adapter.clone();
            Box::pin(async move { adapter.start(SpawnOptions::default()).await })
        }),
        None,
        None,
        None,
        None,
    );
    h.manager.handle(attach("mirror-1"), &quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("a tailer").queue();
    h.out.clear();

    queue.push(NormalizedEvent::new(
        EventKind::UserMessage,
        json!({ "text": "something from last Tuesday" }),
    ));
    queue.push(NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "and its reply" })));
    h.settle().await;

    assert_eq!(states(&h.out), vec![], "a re-read transcript is not a running session");

    // …and retiring it says nothing either. `stop` feeds the machine a `Stop` without consulting
    // `alive` — an operation is something the daemon *did*, not something it observed — and this is
    // what makes that safe rather than lucky: a machine that was never started is `idle`, and the
    // reducer's `(idle, Settle)` cell is silent. A settle announced for a mirror would be the
    // daemon claiming it had stopped work it was never doing.
    h.manager.stop("mirror-1").await;
    assert_eq!(states(&h.out), vec![], "retiring a mirror settles nothing, because nothing ran");
}

fn attach(session_id: &str) -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: session_id.to_string(),
        from_seq: 0,
    })
}
