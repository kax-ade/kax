//! `cadre_protocol::lifecycle` as the daemon runs it: where the machine lives, what feeds it, and
//! what a client sees on the wire.
//!
//! Written from the reducer's transition table rather than from `state.rs`. Each case names the
//! cell it exercises and asserts the event a client would actually receive, because the whole
//! subject is a signal that until now existed and reached nobody.

mod common;

use cadre_daemon::testing::{FakeAdapter, FixedProbe};
use cadre_daemon::{AgentAdapter, NormalizedEvent, SpawnOptions};
use cadre_protocol::generated::SessionStatus;
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, RebindTarget, RebindTier, Role, RoleGrant, SessionAttach,
    SessionEvent, SessionInput, SessionInterrupt, SessionOccupant, SessionOccupantKind,
    SessionRebind, TurnAcquire, Vendor,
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
                data.get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                data.get("stopReason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        })
        .collect()
}

/// The seq of the first event of `kind`.
fn seq_of(out: &Sink, kind: EventKind) -> i64 {
    out.session_events(kind)
        .first()
        .map(|e: &SessionEvent| e.seq)
        .expect("the event was emitted")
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
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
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

#[tokio::test]
async fn active_work_follows_real_turns_and_releases_while_waiting_or_stopped() {
    let (h, queue) = live().await;
    assert!(
        !h.manager.has_active_work(),
        "an idle live process is not work"
    );
    h.manager
        .handle(input("work"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;
    assert!(h.manager.has_active_work());
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({"requestId":"r-1", "tool":"Bash"}),
    ));
    h.settle().await;
    assert!(
        !h.manager.has_active_work(),
        "waiting for a human releases sleep prevention"
    );
    h.manager
        .handle(allow("r-1"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;
    assert!(h.manager.has_active_work(), "accepted answer resumes work");
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({"phase":"result"}),
    ));
    h.settle().await;
    assert!(!h.manager.has_active_work());
    h.manager
        .handle(input("again"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;
    assert!(h.manager.has_active_work());
    h.manager.stop_all().await;
    assert!(
        !h.manager.has_active_work(),
        "teardown releases even an active turn"
    );
}

#[tokio::test]
async fn active_work_survives_one_of_two_sessions_finishing_and_releases_on_stream_error() {
    let h = Harness::build(HarnessOptions {
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    let owner = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&owner).await;
    let first = h.adapter.last_session().unwrap().queue();
    h.spawn(&owner).await;
    let second = h.adapter.last_session().unwrap().queue();
    for queue in [&first, &second] {
        queue.push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({"text":"working"}),
        ));
    }
    h.settle().await;
    assert!(h.manager.has_active_work());
    first.push(NormalizedEvent::new(
        EventKind::Status,
        json!({"phase":"result"}),
    ));
    h.settle().await;
    assert!(h.manager.has_active_work(), "second session still runs");
    second.push_error("provider failed");
    h.settle().await;
    assert!(
        !h.manager.has_active_work(),
        "stream failure cannot leave an active hold"
    );
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------ (idle, Start)

/// **The wiring, end to end.** An agent that says something moves the session to `running`, and the
/// edge is published *after* the event that caused it — a `state_update` whose seq preceded its
/// cause would tell a replaying client the session was working before the work arrived.
#[tokio::test]
async fn output_starts_the_session_and_the_edge_follows_the_event_that_caused_it() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;

    let cause = seq_of(&h.out, EventKind::AssistantText);
    assert_eq!(
        states(&h.out),
        vec![(cause + 1, "running".to_string(), None)]
    );
    // …and in the outbox as well as in the numbering. A client reads the stream in the order it
    // arrives, so a `state_update` broadcast ahead of the event it describes is out of order even
    // with the higher seq.
    assert_eq!(
        delivered(&h.out),
        vec![
            (EventKind::AssistantText, cause),
            (EventKind::StateUpdate, cause + 1)
        ]
    );
    h.manager.stop_all().await;
}

/// Edge-triggered on the wire, not only in the reducer: three more events in the same turn add
/// nothing, because "the session is running" was already said.
#[tokio::test]
async fn a_running_session_does_not_re_announce_itself_on_every_event() {
    let (h, queue) = live().await;

    for text in ["one", "two", "three"] {
        queue.push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": text }),
        ));
    }
    h.settle().await;

    assert_eq!(
        states(&h.out).len(),
        1,
        "one edge for one turn: {:?}",
        states(&h.out)
    );
    h.manager.stop_all().await;
}

// ---------------------------------------------------------------- (running, Settle)

/// Both vendors' spellings of a finished turn settle the same way, and the reason is on the wire.
#[tokio::test]
async fn a_finished_turn_settles_the_session_with_its_reason() {
    for phase in ["result", "turn/completed"] {
        let (h, queue) = live().await;
        queue.push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": "hi" }),
        ));
        queue.push(NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": phase }),
        ));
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
        states(&h.out)
            .iter()
            .map(|s| s.1.clone())
            .collect::<Vec<_>>(),
        vec!["requires_action".to_string()]
    );

    h.manager
        .handle(allow("r-1"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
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
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "meanwhile" }),
    ));
    queue.push(NormalizedEvent::new(
        EventKind::ToolResult,
        json!({ "toolCallId": "other" }),
    ));
    h.settle().await;

    assert_eq!(
        states(&h.out)
            .iter()
            .map(|s| s.1.clone())
            .collect::<Vec<_>>(),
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

    h.manager
        .handle(
            input("do the thing"),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    assert_eq!(
        states(&h.out)
            .iter()
            .map(|s| s.1.clone())
            .collect::<Vec<_>>(),
        vec!["running".to_string()]
    );
    h.manager.stop_all().await;
}

/// **A refused `send` used to leave the session `running` for ever, and only the sender knew.**
///
/// `ops.rs` writes the `user_message` into the numbered stream *before* `agent.send()` is called,
/// so the observation has already started the machine by the time a refusal is known — and the
/// operation feed cannot help, because it only reports what the agent accepted. The refusal was
/// answered to the sender alone, out of band, so nothing on the session stream settled it. Every
/// other viewer saw a user turn and a spinner that never stopped, and so did anyone replaying the
/// ring or reading the archive, where an out-of-band reply does not exist at all.
///
/// **The claim is numbered, so the correction has to be** — the same rule `unrecord_decision`
/// follows. The refusal now enters the session's own stream as an `error`, which is what the
/// lifecycle already reads as a settle, so the session goes `idle` with `_error` and says why.
/// Nothing optimistic is invented: the event is emitted *after* the failure is known and states
/// only that failure.
///
/// The sender is told twice on purpose — once addressed to their `clientMsgId`, which is what hands
/// the draft back (#187), and once in the log, which is what every other viewer and the archive
/// need. Two statements, not one repeated: the first is about their command, the second about the
/// session.
#[tokio::test]
async fn a_refused_send_settles_the_session_it_started_and_says_so_in_the_log() {
    let h = Harness::build(HarnessOptions {
        send_error: Some("the agent is not taking messages".to_string()),
        ..HarnessOptions::default()
    });
    let asker = Sink::new();
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.out.clear();

    h.manager
        .handle(
            input("do the thing"),
            &ctx("c-1", Some(("u-1", "Ann")), &asker),
        )
        .await;
    h.settle().await;

    // The sender's own answer, correlated to the draft it refused.
    assert!(
        asker.error_text().contains("did not accept your message"),
        "{}",
        asker.error_text()
    );

    // The `user_message` started it, and the refusal settled it.
    assert_eq!(
        states(&h.out)
            .iter()
            .map(|s| (s.1.clone(), s.2.clone()))
            .collect::<Vec<_>>(),
        vec![
            ("running".to_string(), None),
            ("idle".to_string(), Some("_error".to_string())),
        ],
        "the `user_message` starts it and the refusal must settle it"
    );

    // On the numbered stream, where the `user_message` it corrects is — not out of band, or a
    // replaying client and the archive would hold the turn and never the reason it went nowhere.
    let logged: Vec<SessionEvent> = h
        .out
        .session_events(EventKind::Error)
        .into_iter()
        .filter(|e| e.seq >= 0)
        .collect();
    assert_eq!(logged.len(), 1, "exactly one logged refusal: {logged:?}");
    assert!(
        logged[0].event.data.as_ref().unwrap()["message"]
            .as_str()
            .unwrap()
            .contains("the agent is not taking messages"),
        "the log must carry the adapter's own reason: {:?}",
        logged[0].event.data
    );
    assert!(
        logged[0].seq > seq_of(&h.out, EventKind::UserMessage),
        "the refusal follows the turn it refused"
    );
    h.manager.stop_all().await;
}

/// **A refusal must not settle a turn it did not start**, and the case that proves it is a session
/// already blocked on a permission.
///
/// The `sdk` lease is advisory, so a second person can send while somebody else's turn is live.
/// `Lifecycle` is one machine per *session* with no per-turn identity, so a numbered `error`
/// settles whatever it finds — and "the running turn's next event will correct it" is false here:
/// a session in `requires_action` emits nothing at all until a human answers, and a settle empties
/// the pending set, so the block would vanish with it. The result would be a session reading
/// `idle` while a person is being waited on, and nothing left to say so.
///
/// Raised by an independent review of the first version of this fix, which guarded only on "was a
/// `user_message` logged".
#[tokio::test]
async fn a_refused_send_does_not_settle_a_turn_it_did_not_start() {
    let h = Harness::build(HarnessOptions {
        send_error: Some("the agent is not taking messages".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    // Somebody else's turn, blocked on a question only a human can answer.
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    h.settle().await;
    h.out.clear();

    let asker = Sink::new();
    h.manager
        .handle(input("me too"), &ctx("c-1", Some(("u-1", "Ann")), &asker))
        .await;
    h.settle().await;

    // The sender is still told, because their message really was refused.
    assert!(
        asker.error_text().contains("did not accept your message"),
        "{}",
        asker.error_text()
    );
    // ...and nothing was said about the session, which is still waiting on a person.
    assert_eq!(
        states(&h.out),
        Vec::new(),
        "a refusal settled a turn it had nothing to do with"
    );
    let numbered: Vec<SessionEvent> = h
        .out
        .session_events(EventKind::Error)
        .into_iter()
        .filter(|e| e.seq >= 0)
        .collect();
    assert!(
        numbered.is_empty(),
        "the log must stay quiet about somebody else's turn: {numbered:?}"
    );
    // The proof it is still blocked: answering the question is what resumes it.
    h.manager
        .handle(allow("r-1"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;
    assert_eq!(
        states(&h.out)
            .iter()
            .map(|s| s.1.clone())
            .collect::<Vec<_>>(),
        vec!["running".to_string()],
        "the block survived the refusal, so the answer unblocks it"
    );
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
    assert_eq!(
        (settle.1.as_str(), settle.2.as_deref()),
        ("idle", Some("_stopped")),
        "{seen:?}"
    );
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
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        ..HarnessOptions::default()
    });
    let owner = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&owner).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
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
                    profile_id: None,
                    permission_mode: None,
                    vendor: None,
                    mode: None,
                    model: Some("opus".to_string()),
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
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
    assert_eq!(
        (seen[0].1.as_str(), seen[0].2.as_deref()),
        ("idle", Some("cancelled"))
    );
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

    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "hi" }),
    ));
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result" }),
    ));
    h.settle().await;

    assert_eq!(
        states(&h.out).len(),
        2,
        "exactly one edge each: {:?}",
        states(&h.out)
    );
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
            process_name: None,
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
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(attach("mirror-1"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    let queue = h.adapter.last_session().expect("a tailer").queue();
    h.out.clear();

    queue.push(NormalizedEvent::new(
        EventKind::UserMessage,
        json!({ "text": "something from last Tuesday" }),
    ));
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "and its reply" }),
    ));
    h.settle().await;

    assert_eq!(
        states(&h.out),
        vec![],
        "a re-read transcript is not a running session"
    );
    assert!(
        !h.manager.has_active_work(),
        "reading external history cannot inhibit sleep"
    );

    // …and retiring it says nothing either. `stop` feeds the machine a `Stop` without consulting
    // `alive` — an operation is something the daemon *did*, not something it observed — and this is
    // what makes that safe rather than lucky: a machine that was never started is `idle`, and the
    // reducer's `(idle, Settle)` cell is silent. A settle announced for a mirror would be the
    // daemon claiming it had stopped work it was never doing.
    h.manager.stop("mirror-1").await;
    assert_eq!(
        states(&h.out),
        vec![],
        "retiring a mirror settles nothing, because nothing ran"
    );
}

fn attach(session_id: &str) -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: session_id.to_string(),
        from_seq: 0,
    })
}

// ------------------------------------------------------- the explicit interrupt

fn interrupt(session_id: &str, user_id: &str) -> ClientCommand {
    ClientCommand::SessionInterrupt(SessionInterrupt {
        r#type: SessionInterrupt::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: user_id.to_string(),
    })
}

/// **The whole point of the command.** `interrupt()` has been on every adapter since the contract
/// was written and nothing outside the rebind path could reach it, so a turn that had gone wrong
/// could only be waited out or the session stopped. This is the in-between, and what makes it
/// *visible* is the settle: the client's activity strip clears on the daemon's word rather than
/// optimistically on the click.
#[tokio::test]
async fn an_interrupt_stops_the_turn_and_settles_it_as_cancelled() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    h.settle().await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(
        h.adapter.last_session().expect("one session").interrupts(),
        1
    );
    // #1032: the Stop button stops the session's subagents too, before the interrupt — a
    // `stop_task` wakes the parent for a turn the interrupt then cancels — and sweeps once more
    // after it for an agent born in between. That sweep found nothing, so no second interrupt.
    assert_eq!(
        h.adapter.last_session().expect("one session").stop_calls(),
        ["stop_all_subagents", "interrupt", "stop_all_subagents"]
    );
    let seen = states(&h.out);
    assert_eq!(seen.len(), 1, "one settle: {seen:?}");
    assert_eq!(
        (seen[0].1.as_str(), seen[0].2.as_deref()),
        ("idle", Some("cancelled"))
    );
    h.manager.stop_all().await;
}

/// #1032: a subagent Stop could not reach is said to the person who pressed Stop — and the turn is
/// still interrupted and settled, because it did stop.
#[tokio::test]
async fn a_subagent_stop_could_not_reach_is_reported_and_the_turn_still_stops() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();
    let agent = h.adapter.last_session().expect("one session");
    agent.fail_stop_subagents("a1 (no answer within 10s)");

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    h.settle().await;

    let errors = replies.errors();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(errors[0].contains("not every subagent"), "{errors:?}");
    assert!(errors[0].contains("a1"), "{errors:?}");
    assert_eq!(agent.interrupts(), 1);
    let seen = states(&h.out);
    assert_eq!(
        (seen[0].1.as_str(), seen[0].2.as_deref()),
        ("idle", Some("cancelled"))
    );
    h.manager.stop_all().await;
}

/// #1034: a subagent's question withdrawn because the subagent stopped reaches the lifecycle with
/// its tag, so it retires that question and leaves the session's own turn running. The daemon
/// narrows every withdrawal on its way into the log; the tag must survive that.
#[tokio::test]
async fn a_withdrawn_subagent_question_leaves_the_sessions_turn_running() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-c", "tool": "Bash", "input": {}, "subagentId": "c-1" }),
    ));
    queue.push(NormalizedEvent::new(
        EventKind::PermissionWithdrawn,
        json!({ "requestId": "r-c", "cause": "cancelled", "reason": "the subagent stopped",
                "subagentId": "c-1" }),
    ));
    h.settle().await;
    let seen = states(&h.out);
    let last = seen.last().expect("state edges");
    assert_eq!(last.1.as_str(), "running", "{seen:?}");
    let logged = h.out.session_events(EventKind::PermissionWithdrawn);
    assert_eq!(
        logged[0].event.data.as_ref().unwrap()["subagentId"],
        "c-1",
        "the tag survives the narrowing"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn issue_646_failed_interrupt_preserves_activity_and_pending_permissions() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    h.settle().await;
    h.adapter
        .last_session()
        .unwrap()
        .fail_interrupt("Codex did not confirm interruption");
    h.out.clear();
    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    h.settle().await;
    assert!(replies
        .errors()
        .iter()
        .any(|s| s.contains("did not confirm")));
    assert!(
        states(&h.out).is_empty(),
        "failure must not claim cancellation"
    );
    assert!(h
        .out
        .session_events(EventKind::PermissionWithdrawn)
        .is_empty());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn issue_646_vendor_interrupted_completion_is_cancelled_not_successful() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();
    queue.push(NormalizedEvent::new(EventKind::Status, json!({
        "phase": "turn/completed", "detail": { "threadId": "t-1", "turn": { "id": "turn-1", "status": "interrupted" } }
    })));
    h.settle().await;
    assert_eq!(
        states(&h.out).last().unwrap().2.as_deref(),
        Some("cancelled")
    );
    h.manager.stop_all().await;
}

/// **Idle is not a refusal.** Nothing is running, so nothing settles — but the request is still
/// carried out, because "stop" on a session that has just this instant finished is a race a person
/// cannot win, and answering it with an error would be the daemon reporting a lost race as a
/// mistake. The reducer's `(idle, Interrupt)` cell is silent, which is what makes that free.
#[tokio::test]
async fn an_interrupt_of_an_idle_session_is_carried_out_and_announces_nothing() {
    let (h, _queue) = live().await;

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    h.settle().await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(
        h.adapter.last_session().expect("one session").interrupts(),
        1
    );
    assert_eq!(
        states(&h.out),
        Vec::new(),
        "nothing was running, so nothing settled"
    );
    h.manager.stop_all().await;
}

/// The questions the cancelled turn was holding go with it, in that order — the same sweep, cause
/// and ordering `stop` and the T0 rebind already apply. Without it every viewer went on offering
/// Allow / Deny for a call the agent had abandoned, and a click on one was answered by nobody.
#[tokio::test]
async fn an_interrupt_withdraws_the_questions_the_turn_was_holding() {
    let (h, queue) = live().await;
    queue.push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    ));
    h.settle().await;
    h.out.clear();

    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let withdrawn = h.out.session_events(EventKind::PermissionWithdrawn);
    assert_eq!(
        withdrawn
            .iter()
            .map(|e| e.event.data.clone().unwrap())
            .collect::<Vec<_>>(),
        vec![json!({
            "requestId": "r-1",
            "cause": "cancelled",
            "reason": "the turn holding this call was interrupted",
        })]
    );
    let settle = states(&h.out).pop().expect("the cancelled turn settled");
    assert_eq!(
        (settle.1.as_str(), settle.2.as_deref()),
        ("idle", Some("cancelled"))
    );
    assert!(
        settle.0 < withdrawn[0].seq,
        "the settle precedes the withdrawal it causes"
    );
    h.manager.stop_all().await;
}

/// Stopping somebody else's turn is a write, so it is role-checked like one — and against the
/// identity the *context* carries, which the relay stamps over anything the sender wrote. An
/// observer who could cancel could deny the session to everyone else while never writing a word.
#[tokio::test]
async fn an_observer_may_not_stop_a_turn() {
    let (h, queue) = live().await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-2".to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();

    let replies = Sink::new();
    // Bob's connection, Ann's id in the payload: the stamped identity is what is checked.
    h.manager
        .handle(
            interrupt("s-1", "u-1"),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    h.settle().await;

    assert!(replies
        .errors()
        .contains(&"observer role is read-only".to_string()));
    assert_eq!(
        h.adapter.last_session().expect("one session").interrupts(),
        0
    );
    assert_eq!(states(&h.out), Vec::new(), "a refused stop settles nothing");
    h.manager.stop_all().await;
}

/// Answered, not dropped. A stop for a session this daemon has never heard of is the shape a stale
/// client tab takes, and silence there is indistinguishable from a stop that was ignored.
#[tokio::test]
async fn an_interrupt_for_an_unknown_session_is_answered() {
    let (h, _queue) = live().await;

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("s-nope", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;

    assert!(
        replies.error_text().contains("unknown session s-nope"),
        "{}",
        replies.error_text()
    );
    h.manager.stop_all().await;
}

/// A conversation somebody else's process is executing has a turn, and it is not ours to stop.
/// Same refusal `input` gives, word for word, because it is the same fact about the session.
#[tokio::test]
async fn an_interrupt_is_refused_for_a_session_another_process_is_running() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(SessionOccupant {
            kind: SessionOccupantKind::Process,
            process_name: None,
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
        None,
        SessionStatus::Running,
    );

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("mirror-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;

    assert!(
        replies
            .error_text()
            .contains("another process is running this session (pid 4821"),
        "{}",
        replies.error_text()
    );
}

/// A conversation nothing is executing is not awakened in order to be stopped. Awakening costs a
/// process launch, and launching one so that it can be interrupted is nonsense — so this is the one
/// refusal that is about the request rather than about permission, and it says so. `input` on the
/// same session does the opposite and awakens, which is why this is worth asserting rather than
/// assuming: the two commands share every other line of their gating.
#[tokio::test]
async fn an_interrupt_of_a_dead_conversation_refuses_rather_than_awakening_it() {
    let h = Harness::build(HarnessOptions::default());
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
        None,
        SessionStatus::Running,
    );

    let replies = Sink::new();
    h.manager
        .handle(
            interrupt("mirror-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;

    assert!(
        replies
            .error_text()
            .contains("the session is not running, so there is no turn to stop"),
        "{}",
        replies.error_text()
    );
    assert!(
        h.manager.list_sessions().is_empty(),
        "nothing was awakened to be stopped"
    );
}
