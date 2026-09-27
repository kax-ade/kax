//! `manager.escalation.test.ts` — chasing a human who is not looking at the app.
//!
//! Every timer here is the injected one ([`cadre_daemon::testing::ManualTimers`]), so the grace
//! period and the channel deadline are two distinguishable events rather than two sleeps. The
//! harness's `fire()` fires only timers that existed when it was called, which matters: the
//! escalation callback arms a *further* timer, and a cascading harness would collapse both into one
//! instant and make every test below see its channel time out instead of answering.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions, ManualTimers};
use cadre_daemon::{
    AdapterRegistry, ApprovalContext, ChannelDecision, ContactChannel, Decision, Deps,
    InMemoryContactChannel, NormalizedEvent, SessionManager,
};
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, SessionAttach, Viewer,
};
use common::{quiet_ctx, spawn_command, Sink};
use serde_json::json;

fn approver() -> Viewer {
    Viewer {
        user_id: "humanlayer:alice@co".to_string(),
        name: "Alice (Slack)".to_string(),
        avatar: None,
    }
}

struct Fixture {
    manager: SessionManager,
    out: Sink,
    timers: Arc<ManualTimers>,
}

async fn fixture(
    channel: Option<Arc<dyn ContactChannel>>,
    session_ids: &[&'static str],
) -> Fixture {
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        scripted: vec![NormalizedEvent::new(
            EventKind::PermissionRequest,
            json!({ "requestId": "r-1", "tool": "Bash" }),
        )],
        // These tests escalate and answer this request, which needs an agent that is still there. A
        // closed stream withdraws it instead.
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let timers = ManualTimers::new();
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(session_ids);
    deps.now = Arc::new(|| "2026-06-09T00:00:00.000Z".to_string());
    deps.timers = timers.clone();
    deps.contact_channel = channel;
    deps.escalation_grace_ms = 30_000;
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    for _ in session_ids {
        manager
            .handle(spawn_command(), &quiet_ctx("c-a", Some(("u-a", "Alice"))))
            .await;
    }
    settle().await;
    Fixture {
        manager,
        out,
        timers,
    }
}

async fn settle() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
}

fn decide(session_id: &str, decision: PermissionDecisionDecision) -> ClientCommand {
    ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: session_id.to_string(),
        request_id: "r-1".to_string(),
        user_id: "u-a".to_string(),
        decision,
        scope: PermissionDecisionScope::Once,
    })
}

fn resolved(out: &Sink) -> Vec<cadre_protocol::generated::SessionEvent> {
    out.session_events(EventKind::ApprovalResolved)
}

#[tokio::test]
async fn escalates_an_unviewed_prompt_after_the_grace_timer_and_injects_the_answer() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.timers.fire();
    settle().await;
    assert!(channel.was_requested("r-1"));
    channel.answer("r-1", Decision::Allow, approver(), None);
    settle().await;
    let data = resolved(&f.out).pop().unwrap().event.data.unwrap();
    assert_eq!(data.get("name").unwrap(), "Alice (Slack)");
    assert_eq!(data.get("decision").unwrap(), "allow");
}

#[tokio::test]
async fn does_not_escalate_when_a_viewer_is_attached_at_fire_time() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &quiet_ctx("c-b", Some(("u-b", "Bob"))),
        )
        .await;
    f.timers.fire();
    settle().await;
    assert!(!channel.was_requested("r-1"));
}

#[tokio::test]
async fn cancels_escalation_when_an_in_app_decision_resolves_the_request_first() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.manager
        .handle(
            decide("s-1", PermissionDecisionDecision::Allow),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    f.timers.fire();
    settle().await;
    assert!(!channel.was_requested("r-1"));
    assert!(channel.canceled().contains(&"r-1".to_string()));
}

#[tokio::test]
async fn never_escalates_when_no_channel_is_configured() {
    let f = fixture(None, &["s-1"]).await;
    f.timers.fire();
    settle().await;
    assert!(resolved(&f.out).is_empty());
    assert_eq!(
        f.timers.armed(),
        0,
        "no escalation timer is armed without a channel"
    );
}

#[tokio::test]
async fn does_not_escalate_after_the_session_is_stopped() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.manager.stop("s-1").await;
    f.timers.fire();
    settle().await;
    assert!(!channel.was_requested("r-1"));
}

/// Adapter requestIds are unique *within* a session. Keying escalations by requestId alone made the
/// second session's prompt look like a duplicate of the first and silently drop it.
#[tokio::test]
async fn escalates_both_sessions_when_two_of_them_raise_the_same_request_id() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1", "s-2"]).await;
    f.timers.fire();
    settle().await;
    let mut sessions: Vec<String> = channel
        .requests()
        .into_iter()
        .map(|r| r.session_id)
        .collect();
    sessions.sort();
    assert_eq!(sessions, vec!["s-1".to_string(), "s-2".to_string()]);
}

#[tokio::test]
async fn resolving_one_session_leaves_the_others_identically_named_escalation_armed() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1", "s-2"]).await;
    f.manager
        .handle(
            decide("s-1", PermissionDecisionDecision::Allow),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    f.timers.fire();
    settle().await;
    let sessions: Vec<String> = channel
        .requests()
        .into_iter()
        .map(|r| r.session_id)
        .collect();
    assert_eq!(
        sessions,
        vec!["s-2".to_string()],
        "only s-1's timer was cancelled"
    );
}

#[tokio::test]
async fn gives_up_on_a_channel_that_never_answers_and_tells_it_to_stop_waiting() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.timers.fire(); // grace period elapses -> escalate, which arms the channel deadline
    settle().await;
    assert!(channel.was_requested("r-1"));
    f.timers.fire(); // channel deadline elapses with no answer
    settle().await;
    assert!(channel.canceled().contains(&"r-1".to_string()));
    // Nothing was decided on the channel's behalf: an unanswered prompt stays unanswered.
    assert!(resolved(&f.out).is_empty());
}

/// The escalation map entry is deleted the moment the grace timer fires, so by the time the channel
/// is actually waiting there is nothing in it. Guarding the channel's `cancel` on that entry meant an
/// in-app decision left a Slack prompt live — and answerable — for the whole channel deadline.
#[tokio::test]
async fn recalls_a_prompt_that_already_went_out_when_someone_decides_in_app() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.timers.fire();
    settle().await;
    assert!(channel.was_requested("r-1"));

    f.manager
        .handle(
            decide("s-1", PermissionDecisionDecision::Deny),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    assert!(channel.canceled().contains(&"r-1".to_string()));
    // And the in-app answer is the one on record — the channel's late reply cannot overwrite it.
    channel.answer("r-1", Decision::Allow, approver(), None);
    settle().await;
    let events = resolved(&f.out);
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0]
            .event
            .data
            .clone()
            .unwrap()
            .get("decision")
            .unwrap(),
        "deny"
    );
}

#[tokio::test]
async fn cancels_only_the_deciding_sessions_prompt_when_two_share_a_request_id() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1", "s-2"]).await;
    f.timers.fire();
    settle().await;
    f.manager
        .handle(
            decide("s-1", PermissionDecisionDecision::Deny),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    // s-2's prompt was NOT recalled with s-1's: an answer to it still lands. Cancelling by bare
    // requestId would have settled both, losing s-2's approval entirely.
    channel.answer("r-1", Decision::Allow, approver(), Some("s-2"));
    settle().await;
    let mut sessions: Vec<String> = resolved(&f.out).into_iter().map(|e| e.session_id).collect();
    sessions.sort();
    assert_eq!(sessions, vec!["s-1".to_string(), "s-2".to_string()]);
}

/// A channel is third-party code. One that fails must not take the daemon with it — `escalate` runs
/// detached, so an error escaping it would be an unhandled panic in a spawned task.
struct ExplodingChannel {
    asked: std::sync::Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl ContactChannel for ExplodingChannel {
    async fn request_approval(&self, ctx: ApprovalContext) -> Option<ChannelDecision> {
        self.asked.lock().unwrap().push(ctx.request_id);
        None
    }
}

#[tokio::test]
async fn survives_a_channel_that_refuses_to_answer() {
    let channel = Arc::new(ExplodingChannel {
        asked: std::sync::Mutex::new(Vec::new()),
    });
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    f.timers.fire();
    settle().await;
    assert_eq!(
        channel.asked.lock().unwrap().clone(),
        vec!["r-1".to_string()]
    );
    assert!(resolved(&f.out).is_empty());
}

/// A withdrawn request stops chasing a human. Without this somebody's phone buzzes asking them to
/// approve a tool call that was refused ten minutes ago, and their answer would then be rejected for
/// an id that is no longer pending.
#[tokio::test]
async fn a_withdrawn_request_cancels_its_escalation() {
    let channel = Arc::new(InMemoryContactChannel::new());
    let f = fixture(Some(channel.clone()), &["s-1"]).await;
    // Ending the session withdraws every open question.
    f.manager.stop("s-1").await;
    settle().await;
    assert!(channel.canceled().contains(&"r-1".to_string()));
    f.timers.fire();
    settle().await;
    assert!(!channel.was_requested("r-1"));
}
