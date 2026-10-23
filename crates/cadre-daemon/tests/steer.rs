//! Steering a running turn (#1443): a message sent mid-turn reaches the agent at its next tool-call
//! gap without the turn being interrupted, and is logged where it actually landed.
//!
//! Witnesses: the fake agent's `steers()` / `unsteers()` / `sent()` (what the vendor was told), the
//! `queue.state` on the wire (what a viewer sees waiting), the `user_message` events (what the log
//! says), and the newest `state_update` (whether the turn was ended).

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, QueueEntry, SessionAttach, SessionInput,
    SessionInterrupt, SessionQueueDefer, SessionQueueRemove, SessionQueueSteer, SessionSetModel,
};
use cadre_protocol::lifecycle::{
    SteerOutcome, STEER_DELIVERED_PHASE, STEER_ID_KEY, STEER_STARTED_TURN_KEY,
};
use common::{ctx, Harness, HarnessOptions};
use serde_json::{json, Value};

const SESSION: &str = "s-1";

fn input(text: &str, steer: bool) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: format!("m-{text}"),
        mentions: vec![],
        queue_when_busy: true,
        steer,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn steer_now(id: &str) -> ClientCommand {
    ClientCommand::SessionQueueSteer(SessionQueueSteer {
        r#type: SessionQueueSteer::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        queued_id: id.to_string(),
    })
}

fn defer(id: &str) -> ClientCommand {
    ClientCommand::SessionQueueDefer(SessionQueueDefer {
        r#type: SessionQueueDefer::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        queued_id: id.to_string(),
    })
}

fn remove(id: &str) -> ClientCommand {
    ClientCommand::SessionQueueRemove(SessionQueueRemove {
        r#type: SessionQueueRemove::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        queued_id: id.to_string(),
    })
}

fn stop() -> ClientCommand {
    ClientCommand::SessionInterrupt(SessionInterrupt {
        r#type: SessionInterrupt::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
    })
}

fn set_model(model: &str) -> ClientCommand {
    ClientCommand::SessionSetModel(SessionSetModel {
        r#type: SessionSetModel::TYPE.to_string(),
        session_id: SESSION.to_string(),
        model: model.to_string(),
    })
}

/// The newest `queue.state`'s entries.
fn queue_now(h: &Harness) -> Vec<QueueEntry> {
    h.out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::QueueState(q) => Some(q.entries),
            _ => None,
        })
        .next_back()
        .unwrap_or_default()
}

/// Every `user_message` on the wire, as `(text, steer)`.
fn user_messages(h: &Harness) -> Vec<(String, bool)> {
    h.out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .map(|e| {
            let data = e.event.data.unwrap_or(Value::Null);
            (
                data["text"].as_str().unwrap_or_default().to_string(),
                data.get("steer").and_then(Value::as_bool) == Some(true),
            )
        })
        .collect()
}

fn activity(h: &Harness) -> Option<String> {
    h.out
        .session_events(EventKind::StateUpdate)
        .last()
        .and_then(|e| e.event.data.clone())
        .and_then(|d| d.get("state").and_then(Value::as_str).map(str::to_string))
}

fn agent(h: &Harness) -> std::sync::Arc<cadre_daemon::testing::FakeSession> {
    h.adapter.last_session().expect("one session")
}

/// A session mid-turn whose agent can (or cannot) steer.
async fn busy(can_steer: bool) -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions {
        can_steer,
        can_set_model: true,
        ..HarnessOptions::default()
    });
    h.spawn(&ctx("c-1", Some(("u-1", "Ann")), &h.out)).await;
    let queue = agent(&h).queue();
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    assert_eq!(
        activity(&h).as_deref(),
        Some("running"),
        "fixture is mid-turn"
    );
    (h, queue)
}

async fn send(h: &Harness, command: ClientCommand) {
    h.manager
        .handle(command, &ctx("c-1", Some(("u-1", "Ann")), &h.out))
        .await;
    h.settle().await;
}

/// The agent read the steer queued as `id` (Claude's replay echo, as the adapter reports it).
async fn read(h: &Harness, queue: &cadre_daemon::testing::EventQueue, id: &str, started: bool) {
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": STEER_DELIVERED_PHASE, STEER_ID_KEY: id, STEER_STARTED_TURN_KEY: started }),
    ));
    h.settle().await;
}

async fn end_turn(h: &Harness, queue: &cadre_daemon::testing::EventQueue) {
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result" }),
    ));
    h.settle().await;
}

// ------------------------------------------------------------------ the default path

/// **The acceptance case.** Sent mid-turn: handed to the agent as a steer, not sent as a turn, shown
/// as steering until read, logged as a steer where it was read, and the turn keeps running and
/// settles once.
#[tokio::test]
async fn a_mid_turn_message_steers_the_running_turn_without_ending_it() {
    let (h, queue) = busy(true).await;
    send(&h, input("改成只看 Source 目录", true)).await;

    let id = queue_now(&h)[0].id.clone();
    assert_eq!(
        agent(&h).steers(),
        vec![(id.clone(), "改成只看 Source 目录".to_string())]
    );
    assert!(agent(&h).sent().is_empty(), "a steer is not a new turn");
    assert_eq!(
        queue_now(&h)[0].steering,
        Some(true),
        "visible while unread"
    );
    assert!(
        user_messages(&h).is_empty(),
        "not logged before the agent reads it"
    );

    queue.push(NormalizedEvent::new(
        EventKind::ToolResult,
        json!({ "toolCallId": "t1", "output": "Content listed" }),
    ));
    h.settle().await;
    read(&h, &queue, &id, false).await;

    assert_eq!(
        user_messages(&h),
        vec![("改成只看 Source 目录".to_string(), true)]
    );
    assert!(queue_now(&h).is_empty(), "read, so no longer waiting");
    assert_eq!(
        activity(&h).as_deref(),
        Some("running"),
        "the turn was not interrupted"
    );

    end_turn(&h, &queue).await;
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    assert!(
        agent(&h).sent().is_empty(),
        "the turn's end flushes nothing more"
    );
    h.manager.stop_all().await;
}

/// Codex's shape: `turn/steer` is accepted and logged at once.
#[tokio::test]
async fn a_steer_the_agent_takes_at_once_is_logged_at_once() {
    let (h, _queue) = busy(true).await;
    agent(&h).set_steer_outcome(SteerOutcome::Delivered);
    send(&h, input("only Source", true)).await;
    assert_eq!(user_messages(&h), vec![("only Source".to_string(), true)]);
    assert!(queue_now(&h).is_empty());
    assert_eq!(activity(&h).as_deref(), Some("running"));
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------ fallbacks

/// An agent that cannot steer keeps today's queue exactly: nothing handed over, flushed at the end.
#[tokio::test]
async fn an_agent_that_cannot_steer_keeps_the_queue() {
    let (h, queue) = busy(false).await;
    send(&h, input("only Source", true)).await;
    assert!(agent(&h).steers().is_empty());
    assert_eq!(queue_now(&h)[0].steering, None);
    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).sent(), vec!["only Source".to_string()]);
    assert_eq!(user_messages(&h), vec![("only Source".to_string(), false)]);
    h.manager.stop_all().await;
}

/// No turn left to steer (Codex's `no active turn to steer`): it waits, and the turn end sends it.
#[tokio::test]
async fn a_steer_that_finds_no_turn_waits_for_the_boundary() {
    let (h, queue) = busy(true).await;
    agent(&h).set_steer_outcome(SteerOutcome::NoTurn);
    send(&h, input("only Source", true)).await;
    assert_eq!(queue_now(&h)[0].steering, None, "back to waiting");
    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).sent(), vec!["only Source".to_string()]);
    h.manager.stop_all().await;
}

/// The queue-after-turn option: `steer: false` is today's queue even when the agent could steer.
#[tokio::test]
async fn sending_without_steer_still_waits_for_the_turn() {
    let (h, queue) = busy(true).await;
    send(&h, input("after this", false)).await;
    assert!(agent(&h).steers().is_empty());
    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).sent(), vec!["after this".to_string()]);
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------ the two buttons

/// 立即引导 on a waiting message, then 等这一轮结束再发 before the agent reads it.
#[tokio::test]
async fn steer_now_then_defer_sends_it_after_the_turn() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", false)).await;
    let id = queue_now(&h)[0].id.clone();

    send(&h, steer_now(&id)).await;
    assert_eq!(agent(&h).steers().len(), 1);
    assert_eq!(queue_now(&h)[0].steering, Some(true));

    send(&h, defer(&id)).await;
    assert_eq!(agent(&h).unsteers(), vec![id.clone()]);
    assert_eq!(queue_now(&h)[0].steering, None);

    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).sent(), vec!["only Source".to_string()]);
    assert_eq!(user_messages(&h), vec![("only Source".to_string(), false)]);
    h.manager.stop_all().await;
}

/// Deferring one the agent already read cannot un-say it, and says so.
#[tokio::test]
async fn deferring_a_read_steer_is_refused_with_a_reason() {
    let (h, _queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    agent(&h).refuse_unsteer();
    send(&h, defer(&id)).await;
    assert!(
        h.out.error_text().contains("already read"),
        "{}",
        h.out.error_text()
    );
    h.manager.stop_all().await;
}

/// Removing a steering message withdraws it from the agent first.
#[tokio::test]
async fn removing_a_steering_message_withdraws_it() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    send(&h, remove(&id)).await;
    assert_eq!(agent(&h).unsteers(), vec![id]);
    assert!(queue_now(&h).is_empty());
    end_turn(&h, &queue).await;
    assert!(agent(&h).sent().is_empty());
    h.manager.stop_all().await;
}

// ------------------------------------------------------------------ interactions

/// **Stop (#1397/#1433).** An unread steer is taken back before the interrupt, so it cannot run as
/// the next turn after the person said stop, and it is held like any queue after Stop.
#[tokio::test]
async fn stop_takes_back_an_unread_steer_and_holds_it() {
    let (h, _queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    send(&h, stop()).await;
    assert_eq!(agent(&h).unsteers(), vec![id]);
    assert_eq!(queue_now(&h)[0].steering, None, "waiting again");
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    assert!(
        agent(&h).sent().is_empty(),
        "a Stop does not release the queue"
    );
    h.manager.stop_all().await;
}

/// A steer read just before a Stop is a steer: logged as one, and it starts no turn.
#[tokio::test]
async fn a_steer_read_around_a_stop_starts_nothing() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    agent(&h).refuse_unsteer();
    send(&h, stop()).await;
    read(&h, &queue, &id, false).await;
    assert_eq!(user_messages(&h), vec![("only Source".to_string(), true)]);
    assert_eq!(activity(&h).as_deref(), Some("idle"));
    h.manager.stop_all().await;
}

/// **The held model pick (#1429).** A steer is part of the running turn, so it does not release a
/// model picked mid-turn; the turn's own end does.
#[tokio::test]
async fn a_steer_does_not_release_a_model_held_for_the_next_turn() {
    let (h, queue) = busy(true).await;
    send(&h, set_model("claude-sonnet-5-5")).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    read(&h, &queue, &id, false).await;
    assert!(
        agent(&h).models().is_empty(),
        "the running turn keeps its model"
    );
    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).models(), vec!["claude-sonnet-5-5".to_string()]);
    h.manager.stop_all().await;
}

/// The turn outran the steer, so the agent read it as the next turn's prompt: an ordinary message,
/// and a running turn.
#[tokio::test]
async fn a_steer_read_after_the_turn_ended_opens_a_turn() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    end_turn(&h, &queue).await;
    assert!(agent(&h).sent().is_empty(), "the agent already holds it");
    read(&h, &queue, &id, true).await;
    assert_eq!(user_messages(&h), vec![("only Source".to_string(), false)]);
    assert_eq!(activity(&h).as_deref(), Some("running"));
    h.manager.stop_all().await;
}

/// `canSteer` is advertised per session from the live agent.
#[tokio::test]
async fn can_steer_is_advertised_per_session() {
    for can_steer in [true, false] {
        let h = Harness::build(HarnessOptions {
            can_steer,
            ..HarnessOptions::default()
        });
        h.spawn(&ctx("c-1", Some(("u-1", "Ann")), &h.out)).await;
        // Replied to an attaching client, not broadcast at spawn (see `commands.rs`).
        send(
            &h,
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: SESSION.to_string(),
                from_seq: 0,
            }),
        )
        .await;
        let seen: Vec<Option<bool>> = h
            .out
            .events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionCommands(c) => Some(c.can_steer),
                _ => None,
            })
            .collect();
        assert!(!seen.is_empty(), "the spawn advertises commands");
        assert!(seen.iter().all(|c| *c == Some(can_steer)), "{seen:?}");
        h.manager.stop_all().await;
    }
}

/// **A flush leaves a steer the agent holds alone.** A waiting message and an unread steer at the
/// turn's end: only the waiting one is sent as the next turn; the steer stays until it is read.
#[tokio::test]
async fn a_flush_does_not_resend_a_steer_the_agent_holds() {
    let (h, queue) = busy(true).await;
    send(&h, input("after this", false)).await;
    send(&h, input("only Source", true)).await;
    let steering = queue_now(&h)
        .into_iter()
        .find(|e| e.steering == Some(true))
        .expect("one steering entry")
        .id;
    end_turn(&h, &queue).await;
    assert_eq!(agent(&h).sent(), vec!["after this".to_string()]);
    let left = queue_now(&h);
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].id, steering);
    h.manager.stop_all().await;
}

/// **Clear withdraws an unread steer** (independent review): otherwise the agent acts on a
/// message the person discarded, and its delivery finds nothing to log.
#[tokio::test]
async fn clear_withdraws_an_unread_steer() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    let id = queue_now(&h)[0].id.clone();
    send(
        &h,
        ClientCommand::SessionQueueClear(cadre_protocol::generated::SessionQueueClear {
            r#type: cadre_protocol::generated::SessionQueueClear::TYPE.to_string(),
            session_id: SESSION.to_string(),
            user_id: "u-1".to_string(),
        }),
    )
    .await;
    assert_eq!(agent(&h).unsteers(), vec![id]);
    assert!(queue_now(&h).is_empty());
    end_turn(&h, &queue).await;
    assert!(agent(&h).sent().is_empty());
    h.manager.stop_all().await;
}

/// A steer Clear could not take back because the agent already read it stays until delivered.
#[tokio::test]
async fn clear_leaves_a_steer_the_agent_already_read() {
    let (h, _queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    agent(&h).refuse_unsteer();
    send(
        &h,
        ClientCommand::SessionQueueClear(cadre_protocol::generated::SessionQueueClear {
            r#type: cadre_protocol::generated::SessionQueueClear::TYPE.to_string(),
            session_id: SESSION.to_string(),
            user_id: "u-1".to_string(),
        }),
    )
    .await;
    assert_eq!(queue_now(&h).len(), 1);
    h.manager.stop_all().await;
}

/// **A withdrawal that failed during Stop is said** (independent review), not taken as read.
#[tokio::test]
async fn stop_says_when_a_steer_could_not_be_taken_back() {
    let (h, _queue) = busy(true).await;
    send(&h, input("only Source", true)).await;
    agent(&h).fail_unsteer("host wedged");
    send(&h, stop()).await;
    let errors: Vec<String> = h
        .out
        .session_events(EventKind::Error)
        .into_iter()
        .filter_map(|e| e.event.data?.get("message")?.as_str().map(str::to_string))
        .collect();
    assert!(
        errors.iter().any(|m| m.contains("could not be taken back")),
        "{errors:?}"
    );
    h.manager.stop_all().await;
}
