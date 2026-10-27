//! Every `user_message` logged for a client's `session.input` echoes that input's `clientMsgId`
//! (#1503), so the sender can confirm *which* of its sends arrived without matching on text.
//!
//! One test per path that logs a client's send: direct delivery, a queued send drained by the turn
//! boundary, a queued send drained ahead of the next send, a steer, and a held @mention. The
//! terminal (`pty`) path parks the id with the author and is covered in `session_tests.rs`.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MentionRef, SessionAttach, SessionInput,
};
use cadre_protocol::lifecycle::{STEER_DELIVERED_PHASE, STEER_ID_KEY, STEER_STARTED_TURN_KEY};
use common::{ctx, quiet_ctx, Harness, HarnessOptions};
use serde_json::{json, Value};

const SESSION: &str = "s-1";

fn input(text: &str, msg_id: &str, queue_when_busy: bool, steer: bool) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: msg_id.to_string(),
        mentions: vec![],
        queue_when_busy,
        steer,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

/// Every `user_message` on the wire, as `(text, clientMsgId)`.
fn user_messages(h: &Harness) -> Vec<(String, Option<String>)> {
    h.out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .map(|e| {
            let data = e.event.data.unwrap_or(Value::Null);
            (
                data["text"].as_str().unwrap_or_default().to_string(),
                data.get("clientMsgId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        })
        .collect()
}

fn pair(text: &str, id: &str) -> (String, Option<String>) {
    (text.to_string(), Some(id.to_string()))
}

fn agent(h: &Harness) -> std::sync::Arc<cadre_daemon::testing::FakeSession> {
    h.adapter.last_session().expect("one session")
}

async fn send(h: &Harness, command: ClientCommand) {
    h.manager
        .handle(command, &ctx("c-1", Some(("u-1", "Ann")), &h.out))
        .await;
    h.settle().await;
}

/// A session mid-turn, with the spawn's own events cleared.
async fn busy(can_steer: bool) -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions {
        can_steer,
        ..HarnessOptions::default()
    });
    h.spawn(&ctx("c-1", Some(("u-1", "Ann")), &h.out)).await;
    let queue = agent(&h).queue();
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();
    (h, queue)
}

async fn end_turn(h: &Harness, queue: &cadre_daemon::testing::EventQueue) {
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result" }),
    ));
    h.settle().await;
}

#[tokio::test]
async fn a_direct_send_echoes_its_id() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&ctx("c-1", Some(("u-1", "Ann")), &h.out)).await;
    h.out.clear();
    send(&h, input("hello", "m-1", false, false)).await;
    assert_eq!(user_messages(&h), vec![pair("hello", "m-1")]);
    h.manager.stop_all().await;
}

/// The ambiguity #1503 is about: two identical texts, told apart only by id.
#[tokio::test]
async fn queued_sends_drained_at_the_turn_boundary_each_echo_their_own_id() {
    let (h, queue) = busy(false).await;
    send(&h, input("same", "m-1", true, false)).await;
    send(&h, input("same", "m-2", true, false)).await;
    assert!(user_messages(&h).is_empty(), "queued, not yet logged");
    end_turn(&h, &queue).await;
    assert_eq!(
        user_messages(&h),
        vec![pair("same", "m-1"), pair("same", "m-2")]
    );
    h.manager.stop_all().await;
}

/// A queue that outlived its turn drains in front of the next send; both keep their own ids.
#[tokio::test]
async fn a_queue_drained_ahead_of_the_next_send_keeps_its_ids() {
    let (h, _queue) = busy(false).await;
    send(&h, input("first", "m-1", true, false)).await;
    // Not queued, so it delivers now and carries the waiting message ahead of it.
    send(&h, input("second", "m-2", false, false)).await;
    assert_eq!(
        user_messages(&h),
        vec![pair("first", "m-1"), pair("second", "m-2")]
    );
    h.manager.stop_all().await;
}

/// The queue entry names its send too, so the sender can confirm *that* send was queued rather than
/// an identical one.
#[tokio::test]
async fn a_queue_entry_names_the_send_that_queued_it() {
    let (h, _queue) = busy(false).await;
    send(&h, input("same", "m-1", true, false)).await;
    send(&h, input("same", "m-2", true, false)).await;
    let entries = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::QueueState(q) => Some(q.entries),
            _ => None,
        })
        .next_back()
        .unwrap_or_default();
    let ids: Vec<_> = entries.iter().map(|e| e.client_msg_id.clone()).collect();
    assert_eq!(ids, vec![Some("m-1".to_string()), Some("m-2".to_string())]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_steer_echoes_its_id_when_the_agent_reads_it() {
    let (h, queue) = busy(true).await;
    send(&h, input("only Source", "m-7", true, true)).await;
    let (id, _) = agent(&h).steers().remove(0);
    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": STEER_DELIVERED_PHASE, STEER_ID_KEY: id, STEER_STARTED_TURN_KEY: false }),
    ));
    h.settle().await;
    assert_eq!(user_messages(&h), vec![pair("only Source", "m-7")]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_held_mention_echoes_its_id() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(("u-1", "Ann")))).await;
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: SESSION.to_string(),
                from_seq: 0,
            }),
            &quiet_ctx("c-b", Some(("u-b", "Bob"))),
        )
        .await;
    h.out.clear();
    let mut command = input("@Bob ping", "m-9", false, false);
    if let ClientCommand::SessionInput(i) = &mut command {
        i.mentions = vec![MentionRef {
            user_id: "u-b".to_string(),
            name: "Bob".to_string(),
            relay_url: None,
            start: 0,
            len: 4,
        }];
    }
    h.manager
        .handle(command, &quiet_ctx("c-a", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;
    assert!(agent(&h).sent().is_empty(), "fixture: the message was held");
    assert_eq!(user_messages(&h), vec![pair("@Bob ping", "m-9")]);
    h.manager.stop_all().await;
}

/// Nothing a client did not send carries an id: a turn the agent itself reports has none.
#[tokio::test]
async fn a_user_message_no_client_sent_carries_no_id() {
    let (h, queue) = busy(false).await;
    queue.push(NormalizedEvent::new(
        EventKind::UserMessage,
        json!({ "text": "typed in the terminal" }),
    ));
    h.settle().await;
    assert_eq!(
        user_messages(&h),
        vec![("typed in the terminal".to_string(), None)]
    );
    h.manager.stop_all().await;
}
