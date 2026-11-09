//! A model picked while a turn is running waits for that turn to settle (#1418).
//!
//! The witnesses are the fake agent's own `models()` — the only record of what the vendor was told —
//! and the summary's `model` / `pendingModel`, which is what every window draws. The turn in flight
//! must see no `set_model` at all; the next turn must be the first one under the new model.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    BindingChangedData, ClientCommand, EventKind, PermissionMode, SessionInput, SessionQueueFlush,
    SessionSetModel, SessionSetPermissionMode, SessionSummary,
};
use common::{ctx, Harness, HarnessOptions};
use serde_json::json;

const SESSION: &str = "s-1";

fn set_model(model: &str) -> ClientCommand {
    ClientCommand::SessionSetModel(SessionSetModel {
        r#type: SessionSetModel::TYPE.to_string(),
        session_id: SESSION.to_string(),
        model: model.to_string(),
    })
}

fn queued(text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: format!("m-{}", text.len()),
        mentions: vec![],
        queue_when_busy: true,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn summary(h: &Harness) -> SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .next()
        .expect("one session")
}

fn models(h: &Harness) -> Vec<String> {
    h.adapter.last_session().expect("one session").models()
}

/// A session mid-turn, as `queue.rs`'s `busy` builds one.
async fn busy(can_set_model: bool) -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions {
        can_set_model,
        ..HarnessOptions::default()
    });
    h.spawn(&ctx("c-1", Some(("u-1", "Ann")), &h.out)).await;
    let queue = h.adapter.last_session().expect("one session").queue();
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
async fn a_model_picked_mid_turn_waits_for_the_turn_and_is_announced_as_pending() {
    let (h, queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);

    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;

    assert_eq!(
        models(&h),
        Vec::<String>::new(),
        "the running turn is left alone"
    );
    assert_eq!(
        h.out.errors(),
        Vec::<String>::new(),
        "waiting is not a refusal"
    );
    let now = summary(&h);
    assert_eq!(now.model, None);
    assert_eq!(now.pending_model.as_deref(), Some("claude-sonnet-5-5"));

    end_turn(&h, &queue).await;

    assert_eq!(models(&h), vec!["claude-sonnet-5-5".to_string()]);
    let after = summary(&h);
    assert_eq!(after.model.as_deref(), Some("claude-sonnet-5-5"));
    assert_eq!(after.pending_model, None);
    let changed: Vec<BindingChangedData> = h
        .out
        .session_events(EventKind::BindingChanged)
        .into_iter()
        .map(|e| serde_json::from_value(e.event.data.expect("data")).expect("parses"))
        .collect();
    assert_eq!(changed.len(), 1);
    assert_eq!(
        changed[0].by.as_ref().map(|a| a.name.as_str()),
        Some("Ann"),
        "attributed to the person who picked it, not to the turn end"
    );
    h.manager.stop_all().await;
}

/// The follow-up typed during the same turn is the first turn under the new model.
#[tokio::test]
async fn the_switch_lands_before_a_queued_message_is_delivered() {
    let (h, queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;
    h.manager.handle(queued("and the tests"), &ann).await;

    end_turn(&h, &queue).await;

    assert_eq!(models(&h), vec!["claude-sonnet-5-5".to_string()]);
    let sent = h.adapter.last_session().expect("one session").sent();
    assert_eq!(sent, vec!["and the tests".to_string()]);
    let switched = h.out.session_events(EventKind::BindingChanged)[0].seq;
    let delivered = h
        .out
        .session_events(EventKind::UserMessage)
        .last()
        .expect("the queued message is logged")
        .seq;
    assert!(
        switched < delivered,
        "binding_changed ({switched}) must precede the queued turn ({delivered})"
    );
    h.manager.stop_all().await;
}

/// Picking the running model again mid-turn takes the waiting pick back.
#[tokio::test]
async fn re_picking_the_running_model_withdraws_the_waiting_one() {
    let (h, queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;
    h.manager.handle(set_model("claude-haiku-5"), &ann).await;
    assert_eq!(
        summary(&h).pending_model.as_deref(),
        Some("claude-haiku-5"),
        "the newest pick wins"
    );

    // The harness spawns with no model, so a first turn gives the session one to pick back to.
    end_turn(&h, &queue).await;
    assert_eq!(models(&h), vec!["claude-haiku-5".to_string()]);

    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "again" }),
    ));
    h.settle().await;
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;
    assert_eq!(
        summary(&h).pending_model.as_deref(),
        Some("claude-sonnet-5-5")
    );
    h.manager.handle(set_model("claude-haiku-5"), &ann).await;
    assert_eq!(
        summary(&h).pending_model,
        None,
        "picking the running model back is never mind"
    );

    end_turn(&h, &queue).await;
    assert_eq!(
        models(&h),
        vec!["claude-haiku-5".to_string()],
        "no second switch"
    );
    assert_eq!(summary(&h).model.as_deref(), Some("claude-haiku-5"));
    h.manager.stop_all().await;
}

/// A vendor that cannot switch in place (Codex) is refused mid-turn exactly as it is when idle —
/// nothing is parked to restart its process at the turn end.
#[tokio::test]
async fn a_vendor_that_cannot_switch_in_place_is_still_refused_mid_turn() {
    let (h, queue) = busy(false).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("gpt-6"), &ann).await;

    assert!(
        h.out.error_text().contains("costs T1"),
        "{}",
        h.out.error_text()
    );
    assert_eq!(summary(&h).pending_model, None);
    end_turn(&h, &queue).await;
    assert_eq!(h.adapter.starts().len(), 1, "no restart at the turn end");
    h.manager.stop_all().await;
}

/// Stop ends the turn too, and the choice is still the next turn's.
#[tokio::test]
async fn a_cancelled_turn_also_releases_the_waiting_pick() {
    let (h, queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;

    queue.push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result", "stopReason": "cancelled" }),
    ));
    h.settle().await;

    assert_eq!(models(&h), vec!["claude-sonnet-5-5".to_string()]);
    assert_eq!(summary(&h).pending_model, None);
    h.manager.stop_all().await;
}

/// Stop-and-send settles the turn and delivers the queue in one command; the pick still lands first.
#[tokio::test]
async fn stop_and_send_switches_before_the_queue_goes_out() {
    let (h, _queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;
    h.manager.handle(queued("do this instead"), &ann).await;

    h.manager
        .handle(
            ClientCommand::SessionQueueFlush(SessionQueueFlush {
                r#type: SessionQueueFlush::TYPE.to_string(),
                session_id: SESSION.to_string(),
                user_id: "u-1".to_string(),
            }),
            &ann,
        )
        .await;
    h.settle().await;

    assert_eq!(models(&h), vec!["claude-sonnet-5-5".to_string()]);
    let sent = h.adapter.last_session().expect("one session").sent();
    assert_eq!(sent, vec!["do this instead".to_string()]);
    let switched = h.out.session_events(EventKind::BindingChanged)[0].seq;
    let delivered = h
        .out
        .session_events(EventKind::UserMessage)
        .last()
        .expect("the queued message is logged")
        .seq;
    assert!(switched < delivered, "{switched} < {delivered}");
    assert_eq!(summary(&h).pending_model, None);
    h.manager.stop_all().await;
}

/// A mid-turn approval-mode change is about something else, and leaves the waiting pick alone.
#[tokio::test]
async fn a_permission_mode_change_does_not_take_the_waiting_pick_back() {
    let (h, queue) = busy(true).await;
    let ann = ctx("c-1", Some(("u-1", "Ann")), &h.out);
    h.manager.handle(set_model("claude-sonnet-5-5"), &ann).await;
    h.manager
        .handle(
            ClientCommand::SessionSetPermissionMode(SessionSetPermissionMode {
                r#type: SessionSetPermissionMode::TYPE.to_string(),
                session_id: SESSION.to_string(),
                user_id: "u-1".to_string(),
                mode: PermissionMode::Plan,
            }),
            &ann,
        )
        .await;
    assert_eq!(
        summary(&h).pending_model.as_deref(),
        Some("claude-sonnet-5-5")
    );

    end_turn(&h, &queue).await;
    assert_eq!(models(&h), vec!["claude-sonnet-5-5".to_string()]);
    h.manager.stop_all().await;
}

/// Every summary this daemon writes says it holds a mid-turn pick, which is what the client gates on.
#[tokio::test]
async fn the_summary_says_this_daemon_defers_a_mid_turn_switch() {
    let (h, _queue) = busy(true).await;
    assert_eq!(summary(&h).model_switch_defers, Some(true));
    h.manager.stop_all().await;
}
