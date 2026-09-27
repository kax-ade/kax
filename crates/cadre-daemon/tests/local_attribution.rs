//! #893: a decision from a local connection is recorded as a *claimed* identity.
//!
//! On the daemon's own transport the identity is whatever `client.hello` said, so the record must
//! not present it as verified. The event keeps the claimed `name` and adds `origin: "local"` (a
//! client localises the "(local, unverified)" suffix); the decider handed to the agent, which a
//! `pty`-mode vendor prints and its model reads, carries the English suffix itself. A relay caller,
//! whose identity the relay stamped, is recorded exactly as before.

mod common;

use cadre_daemon::{NormalizedEvent, ReplyContext};
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, PermissionMode, SessionSetPermissionMode,
};
use common::{quiet_ctx, Harness, HarnessOptions};
use serde_json::json;

fn local(connection_id: &str, user: (&str, &str)) -> ReplyContext {
    let mut ctx = quiet_ctx(connection_id, Some(user));
    ctx.local = true;
    ctx
}

async fn live(owner: &ReplyContext) -> Harness {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    h.spawn(owner).await;
    h
}

async fn push(h: &Harness, kind: EventKind, data: serde_json::Value) {
    let session = h.adapter.sessions().pop().expect("a started session");
    session.queue().push(NormalizedEvent::new(kind, data));
    h.settle().await;
}

fn allow(request_id: &str) -> ClientCommand {
    ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: "s-1".to_string(),
        request_id: request_id.to_string(),
        user_id: "ignored".to_string(),
        decision: PermissionDecisionDecision::Allow,
        scope: PermissionDecisionScope::Once,
    })
}

fn last(h: &Harness, kind: EventKind) -> serde_json::Value {
    h.out
        .session_events(kind)
        .into_iter()
        .filter_map(|e| e.event.data)
        .next_back()
        .expect("an event of that kind")
}

#[tokio::test]
async fn a_local_approval_is_recorded_as_claimed_and_unverified() {
    let owner = local("c-owner", ("u-owner", "Owner"));
    let h = live(&owner).await;
    push(
        &h,
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    )
    .await;

    h.manager
        .handle(allow("r-1"), &local("c-1", ("u-1", "Ann")))
        .await;
    h.settle().await;

    assert_eq!(
        last(&h, EventKind::ApprovalResolved),
        json!({
            "requestId": "r-1", "userId": "u-1", "name": "Ann",
            "decision": "allow", "scope": "once", "origin": "local",
        })
    );
    let decider = h
        .adapter
        .decisions()
        .pop()
        .expect("delivered")
        .by
        .expect("a decider");
    assert_eq!(decider.name, "Ann (local, unverified)");
    // The id is not relabelled: roles and leases key on it.
    assert_eq!(decider.user_id, "u-1");
}

/// A context that is not `local` is the relay's (or the daemon's own); the harness's owner has no
/// relay binding, so an ordinary non-local context stands in for it.
#[tokio::test]
async fn a_non_local_approval_carries_no_local_label() {
    let owner = quiet_ctx("c-owner", Some(("u-owner", "Owner")));
    let h = live(&owner).await;
    push(
        &h,
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    )
    .await;

    h.manager
        .handle(allow("r-1"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;

    let data = last(&h, EventKind::ApprovalResolved);
    assert_eq!(data.get("origin"), None, "got {data}");
    let decider = h
        .adapter
        .decisions()
        .pop()
        .expect("delivered")
        .by
        .expect("a decider");
    assert_eq!(decider.name, "Ann");
}

#[tokio::test]
async fn a_local_answer_to_a_question_is_recorded_as_claimed_and_unverified() {
    let owner = local("c-owner", ("u-owner", "Owner"));
    let h = live(&owner).await;
    push(
        &h,
        EventKind::AgentQuestion,
        json!({
            "requestId": "q-1",
            "questions": [{ "id": "a", "kind": "select", "prompt": "which?", "options": [{ "id": "x", "label": "x" }] }],
        }),
    )
    .await;

    let answer: ClientCommand = serde_json::from_value(json!({
        "type": "question.answer", "sessionId": "s-1", "requestId": "q-1", "userId": "ignored",
        "outcome": "skipped", "answers": [],
    }))
    .expect("a question.answer decodes");
    h.manager
        .handle(answer, &local("c-1", ("u-1", "Ann")))
        .await;
    h.settle().await;

    let data = last(&h, EventKind::QuestionAnswered);
    assert_eq!(data["name"], "Ann");
    assert_eq!(data["origin"], "local", "got {data}");
}

/// The gate's own answer under `bypass` is credited to whoever set the mode, so it carries their
/// label too: otherwise switching the gate off would be a way to launder a claimed name.
#[tokio::test]
async fn an_auto_allow_in_a_local_callers_name_is_labelled_too() {
    let owner = local("c-owner", ("u-owner", "Owner"));
    let h = live(&owner).await;
    h.manager
        .handle(
            ClientCommand::SessionSetPermissionMode(SessionSetPermissionMode {
                r#type: SessionSetPermissionMode::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-owner".to_string(),
                mode: PermissionMode::Bypass,
            }),
            &owner,
        )
        .await;
    push(
        &h,
        EventKind::PermissionRequest,
        json!({ "requestId": "r-1", "tool": "Bash" }),
    )
    .await;

    let data = last(&h, EventKind::ApprovalResolved);
    assert_eq!(data["name"], "Owner");
    assert_eq!(data["origin"], "local", "got {data}");
}
