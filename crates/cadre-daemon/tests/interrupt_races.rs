//! The interrupted turn's late `result` and the round that replaced it (#1372, after #1397).
//!
//! When a Claude turn is interrupted, the CLI writes that turn's `result` *after* it acknowledges the
//! interrupt — ten seconds later in spike run 5, while it killed a tool. The daemon has by then
//! settled the turn as `cancelled` and may already have opened the next round. These cases put that
//! late `result` at the exact moment each race needs, through the fake adapter's event queue, and
//! assert it never ends the new round.
//!
//! The adapter marks a `result` it knows belongs to an interrupted turn with
//! `cadre_protocol::lifecycle::INTERRUPTED_TURN_KEY`; whether that turn has been replaced is the
//! daemon's call, because only the daemon knows when it opened the next round.
//!
//! - **Race A.** A delivery logs its `user_message` (the new round opens), then changes the reasoning
//!   effort, then sends. A late `result` that lands inside that control round trip used to end the
//!   new round as `cancelled`.
//! - **Race B.** A turn that finished on its own just as it was interrupted: its ordinary `result`
//!   arrives after the next send, and used to end the new round as finished.

mod common;

use std::sync::Arc;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, EventKind, SessionInput, SessionInterrupt, SessionQueueFlush,
};
use common::{quiet_ctx, Harness, HarnessOptions};
use serde_json::{json, Value};

const SESSION: &str = "s-1";
use cadre_protocol::lifecycle::{
    INTERRUPTED_TURN_KEY as MARK, INTERRUPTED_TURN_STOPPED, INTERRUPTED_TURN_SUPERSEDED,
};

fn input(text: &str, queue_when_busy: bool, effort: Option<&str>) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: format!("m-{text}"),
        mentions: vec![],
        queue_when_busy,
        steer: false,
        plugin_origin: None,
        effort: effort.map(str::to_string),
        reply_language: None,
    })
}

fn flush() -> ClientCommand {
    ClientCommand::SessionQueueFlush(SessionQueueFlush {
        r#type: SessionQueueFlush::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
    })
}

fn stop() -> ClientCommand {
    ClientCommand::SessionInterrupt(SessionInterrupt {
        r#type: SessionInterrupt::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
    })
}

/// The interrupted turn's own `result`, as the Claude adapter relays it when no later message has
/// reached the agent: aborted or finished, and marked as belonging to the turn that was interrupted.
fn late_result(aborted: bool) -> NormalizedEvent {
    marked_result(aborted, INTERRUPTED_TURN_STOPPED)
}

/// The same, with the adapter's `mark`.
fn marked_result(aborted: bool, mark: &str) -> NormalizedEvent {
    let mut data = json!({ "phase": "result" });
    if aborted {
        data["interrupted"] = json!(true);
    }
    data[MARK] = json!(mark);
    NormalizedEvent::new(EventKind::Status, data)
}

/// A spawned session, mid-turn, with the setup events cleared away.
async fn busy() -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();
    (h, queue)
}

/// The seq of the newest `user_message`: the round the last delivery opened.
fn new_round(h: &Harness) -> i64 {
    h.out
        .session_events(EventKind::UserMessage)
        .last()
        .map(|e| e.seq)
        .expect("the new round was opened")
}

/// The `state_update`s after `round`, as `(state, stopReason)`.
fn states_after(h: &Harness, round: i64) -> Vec<(String, Option<String>)> {
    h.out
        .session_events(EventKind::StateUpdate)
        .into_iter()
        .filter(|e| e.seq > round)
        .filter_map(|e| {
            let data = e.event.data?;
            Some((
                data.get("state")?.as_str()?.to_string(),
                data.get("stopReason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            ))
        })
        .collect()
}

/// The session's activity as a client last heard it: the newest `state_update`.
fn activity(h: &Harness) -> Option<String> {
    h.out
        .session_events(EventKind::StateUpdate)
        .last()
        .and_then(|e| e.event.data.clone())
        .and_then(|d| d.get("state").and_then(Value::as_str).map(str::to_string))
}

/// The round opened at `round` is running, and nothing after its `user_message` said it stopped.
fn assert_the_round_runs(h: &Harness, round: i64, what: &str) {
    let states = states_after(h, round);
    assert!(
        states.iter().all(|(state, _)| state != "idle"),
        "{what}: the old turn's result ended the new round: {states:?}"
    );
    assert_eq!(activity(h).as_deref(), Some("running"), "{what}");
    // And the stale frame is not in the new round's log either: a client reads a `result` status as
    // the end of the round it sits in.
    let stale: Vec<_> = h
        .out
        .session_events(EventKind::Status)
        .into_iter()
        .filter(|e| e.seq > round)
        .filter(|e| {
            e.event
                .data
                .as_ref()
                .and_then(|d| d.get("phase"))
                .and_then(Value::as_str)
                == Some("result")
        })
        .collect();
    assert!(
        stale.is_empty(),
        "{what}: the old turn's result reached the new round's log: {stale:?}"
    );
}

/// Run `command` while the agent's `set_effort` is held, push `event` inside that round trip, then
/// let the control answer.
async fn inside_the_effort_change(
    h: &Harness,
    queue: &cadre_daemon::testing::EventQueue,
    command: ClientCommand,
    event: NormalizedEvent,
) {
    let agent = h.adapter.last_session().expect("one session");
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.hold_effort(Arc::clone(&gate));
    let before = agent.efforts().len();
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    let running = h.manager.handle(command, &ctx);
    let meanwhile = async {
        for _ in 0..1_000 {
            if agent.efforts().len() > before {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            agent.efforts().len(),
            before + 1,
            "the delivery never reached its effort change"
        );
        // The new round is already open: the delivery logs its `user_message` before the control.
        assert!(
            !h.out.session_events(EventKind::UserMessage).is_empty(),
            "the delivery changes the effort only after it opened the round"
        );
        queue.push(event);
        h.settle().await;
        gate.notify_one();
    };
    tokio::join!(running, meanwhile);
    h.settle().await;
}

/// **Race A, "send now".** The queued message asks for a different effort, so the flush opens the
/// new round, changes the effort and only then sends. The interrupted turn's aborted `result` lands
/// in that control round trip.
#[tokio::test]
async fn race_a_an_aborted_result_during_the_flush_effort_change_does_not_cancel_the_new_round() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager
        .handle(input("do this instead", true, Some("high")), &ctx)
        .await;
    h.settle().await;
    inside_the_effort_change(&h, &queue, flush(), late_result(true)).await;
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        ["do this instead"],
        "the queue was delivered"
    );
    assert_the_round_runs(&h, new_round(&h), "send now with an effort change");
    h.manager.stop_all().await;
}

/// **Race A, Stop then a new message.** The same window on the ordinary `input` path: a plain Stop,
/// then a message at a new effort, while the killed tool is still being reaped.
#[tokio::test]
async fn race_a_an_aborted_result_during_the_input_effort_change_does_not_cancel_the_new_round() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager.handle(stop(), &ctx).await;
    h.settle().await;
    inside_the_effort_change(
        &h,
        &queue,
        input("next", false, Some("low")),
        late_result(true),
    )
    .await;
    assert_the_round_runs(
        &h,
        new_round(&h),
        "a new message at a new effort after Stop",
    );
    h.manager.stop_all().await;
}

/// **Race B.** The turn finished on its own just as it was interrupted, and its ordinary `result`
/// arrives after "send now" delivered the queue. It belongs to the old turn, so it must not end the
/// new one — which would also release the next queued message into a turn still running.
#[tokio::test]
async fn race_b_the_old_turns_normal_result_does_not_end_the_new_round() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager
        .handle(input("do this instead", true, None), &ctx)
        .await;
    h.settle().await;
    h.manager.handle(flush(), &ctx).await;
    h.settle().await;
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        ["do this instead"]
    );
    let round = new_round(&h);
    // A follow-up queued behind the new turn: an `end_turn` settle would release it mid-turn.
    h.manager
        .handle(input("after that", true, None), &ctx)
        .await;
    h.settle().await;

    queue.push(late_result(false));
    h.settle().await;

    assert_the_round_runs(&h, round, "a natural result after send now");
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        ["do this instead"],
        "the follow-up must wait for the new turn, not be released by the old one's result"
    );

    // The new turn's own result still ends it, and releases the follow-up.
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result" }),
    ));
    h.settle().await;
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        ["do this instead", "after that"]
    );
    h.manager.stop_all().await;
}

/// **Guard: a plain Stop still settles on the late `result`.** The killed tool's late `tool_result`
/// puts the session back to `running`, and the interrupted turn's `result` is the only thing left
/// to settle it. No new round was opened, so it must reach the lifecycle.
#[tokio::test]
async fn a_plain_stop_is_still_settled_by_the_late_result() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager.handle(stop(), &ctx).await;
    h.settle().await;
    queue.push(NormalizedEvent::new(
        EventKind::ToolResult,
        json!({ "toolCallId": "t-1", "output": "killed" }),
    ));
    h.settle().await;
    assert_eq!(
        activity(&h).as_deref(),
        Some("running"),
        "the late tool_result restarts the lifecycle — the precondition of this case"
    );
    queue.push(late_result(true));
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    // The mark is between the adapter and the daemon; no client ever sees it.
    let results: Vec<Value> = h
        .out
        .session_events(EventKind::Status)
        .into_iter()
        .filter_map(|e| e.event.data)
        .filter(|d| d["phase"] == "result")
        .collect();
    assert_eq!(results, [json!({ "phase": "result", "interrupted": true })]);
    h.manager.stop_all().await;
}

/// **Guard: a refused interrupt replaced nothing.** The turn runs on, so its `result` — marked,
/// because the adapter asked to interrupt it — is what ends it.
#[tokio::test]
async fn a_refused_interrupt_leaves_the_result_to_settle_the_turn() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.adapter
        .last_session()
        .unwrap()
        .fail_interrupt("interrupt refused");
    h.manager.handle(stop(), &ctx).await;
    h.settle().await;
    queue.push(late_result(false));
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    h.manager.stop_all().await;
}

/// **Guard: what an earlier "send now" left behind does not outlive the next interrupt.** The new
/// turn is then stopped, the interrupt is refused, and that turn's own (marked) `result` is the only
/// thing that can end it.
#[tokio::test]
async fn a_refused_interrupt_after_send_now_still_lets_the_result_settle() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager
        .handle(input("do this instead", true, None), &ctx)
        .await;
    h.settle().await;
    h.manager.handle(flush(), &ctx).await;
    h.settle().await;
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        ["do this instead"]
    );
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "on it" }),
    ));
    h.settle().await;

    h.adapter
        .last_session()
        .unwrap()
        .fail_interrupt("interrupt refused");
    h.manager.handle(stop(), &ctx).await;
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("running"));
    queue.push(late_result(false));
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    h.manager.stop_all().await;
}

/// **A turn replaced by "send now" stays replaced through the next Stop** (the independent review's
/// case). The first turn's `result` is still on its way when the new turn is stopped and the
/// interrupt is refused; the adapter has seen the new message accepted since, so it marks that
/// `result` superseded, and it must not end the new turn. The new turn's own `result` still does.
#[tokio::test]
async fn a_superseded_result_cannot_end_the_next_turn_after_a_refused_stop() {
    let (h, queue) = busy().await;
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager
        .handle(input("do this instead", true, None), &ctx)
        .await;
    h.settle().await;
    h.manager.handle(flush(), &ctx).await;
    h.settle().await;
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "on it" }),
    ));
    h.settle().await;

    h.adapter
        .last_session()
        .unwrap()
        .fail_interrupt("interrupt refused");
    h.manager.handle(stop(), &ctx).await;
    h.settle().await;
    queue.push(marked_result(true, INTERRUPTED_TURN_SUPERSEDED));
    h.settle().await;
    assert_eq!(
        activity(&h).as_deref(),
        Some("running"),
        "the replaced turn's result ended the turn that replaced it"
    );
    queue.push(late_result(false));
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    h.manager.stop_all().await;
}

/// **A Stop that lands inside a delivery, between its `user_message` and its `send`** (the
/// independent review's case). The message was sent without the queue flag into a running turn, so
/// its `user_message` opened no round; the Stop settles the turn, and only then does the send go
/// out. The stopped turn's `result` arrives after it, marked superseded, and must not end the turn
/// the message started.
#[tokio::test]
async fn a_stop_inside_a_delivery_does_not_let_the_old_result_end_it() {
    let (h, queue) = busy().await;
    let agent = h.adapter.last_session().expect("one session");
    let gate = Arc::new(tokio::sync::Notify::new());
    agent.hold_effort(Arc::clone(&gate));
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    let delivering = h
        .manager
        .handle(input("also this", false, Some("high")), &ctx);
    let meanwhile = async {
        for _ in 0..1_000 {
            if !agent.efforts().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            agent.efforts(),
            ["high"],
            "the delivery is in its effort change"
        );
        h.manager.handle(stop(), &ctx).await;
        h.settle().await;
        gate.notify_one();
    };
    tokio::join!(delivering, meanwhile);
    h.settle().await;
    assert_eq!(agent.sent(), ["also this"]);
    assert_eq!(activity(&h).as_deref(), Some("running"));
    queue.push(marked_result(true, INTERRUPTED_TURN_SUPERSEDED));
    h.settle().await;
    assert_eq!(activity(&h).as_deref(), Some("running"));
    h.manager.stop_all().await;
}
