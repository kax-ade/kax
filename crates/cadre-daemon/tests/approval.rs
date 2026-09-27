//! `manager.approval.test.ts` — the permission ledger.
//!
//! The harness scripts two real `permission_request`s deliberately: a decision is only recorded for
//! a request the agent actually raised, so a harness that spawned an empty session would let every
//! test below pass against a manager that accepted any `requestId` at all — which is precisely the
//! hole these tests fence.

mod common;

use cadre_daemon::testing::StallGate;
use cadre_daemon::AgentSession;
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, SessionAttach,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};
use serde_json::json;

fn request(id: &str, tool: &str) -> (EventKind, serde_json::Value) {
    (
        EventKind::PermissionRequest,
        json!({ "requestId": id, "tool": tool }),
    )
}

fn decide(
    request_id: &str,
    user_id: &str,
    decision: PermissionDecisionDecision,
    scope: PermissionDecisionScope,
) -> ClientCommand {
    ClientCommand::PermissionDecision(PermissionDecision {
        r#type: PermissionDecision::TYPE.to_string(),
        session_id: "s-1".to_string(),
        request_id: request_id.to_string(),
        user_id: user_id.to_string(),
        decision,
        scope,
    })
}

fn allow_once(request_id: &str, user_id: &str) -> ClientCommand {
    decide(
        request_id,
        user_id,
        PermissionDecisionDecision::Allow,
        PermissionDecisionScope::Once,
    )
}

async fn two_open_requests() -> Harness {
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash"), request("r-2", "Write")],
        // The agent stays alive, because every test below answers one of those requests. A fake that
        // closed its stream would be an agent that exited holding them, and the daemon withdraws a
        // departed agent's questions rather than letting a decision be recorded against nothing.
        keep_open: true,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h
}

fn resolved(h: &Harness) -> Vec<serde_json::Value> {
    h.out
        .session_events(EventKind::ApprovalResolved)
        .into_iter()
        .filter_map(|e| e.event.data)
        .collect()
}

// ------------------------------------------------------------- attribution

#[tokio::test]
async fn emits_an_attributed_approval_resolved_using_the_context_identity() {
    let h = two_open_requests().await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert_eq!(
        resolved(&h).pop().unwrap(),
        json!({ "requestId": "r-1", "userId": "u-1", "name": "Alice", "decision": "allow", "scope": "once" })
    );
}

#[tokio::test]
async fn falls_back_to_the_command_user_id_as_the_name_when_no_identity_is_present() {
    let h = two_open_requests().await;
    h.manager
        .handle(
            decide(
                "r-2",
                "u-9",
                PermissionDecisionDecision::Deny,
                PermissionDecisionScope::Once,
            ),
            &quiet_ctx("c-9", None),
        )
        .await;
    assert_eq!(
        resolved(&h).pop().unwrap(),
        json!({ "requestId": "r-2", "userId": "u-9", "name": "u-9", "decision": "deny", "scope": "once" })
    );
}

// -------------------------------------------------------- request validation

#[tokio::test]
async fn refuses_a_decision_for_a_request_id_the_agent_never_raised() {
    let h = two_open_requests().await;
    let replies = Sink::new();
    h.manager
        .handle(
            allow_once("made-up", "u-1"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    // No attributed audit record for a question nobody asked.
    assert!(resolved(&h).is_empty());
    assert!(
        replies
            .error_text()
            .contains("no permission request made-up is awaiting a decision"),
        "got: {}",
        replies.error_text()
    );
    assert!(
        h.adapter.decisions().is_empty(),
        "and nothing reached the agent"
    );
}

#[tokio::test]
async fn refuses_a_second_decision_on_a_resolved_request_id_silently() {
    let h = two_open_requests().await;
    let replies = Sink::new();
    let alice = ctx("c-1", Some(("u-1", "Alice")), &replies);
    h.manager.handle(allow_once("r-1", "u-1"), &alice).await;
    replies.clear();
    h.manager.handle(allow_once("r-1", "u-1"), &alice).await;
    assert_eq!(resolved(&h).len(), 1);
    // A double-click is not an error: the caller already saw the approval_resolved it is repeating.
    assert_eq!(replies.errors(), Vec::<String>::new());
}

#[tokio::test]
async fn ignores_a_second_decision_from_a_different_user_first_wins() {
    let h = two_open_requests().await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.manager
        .handle(
            decide(
                "r-1",
                "u-2",
                PermissionDecisionDecision::Deny,
                PermissionDecisionScope::Once,
            ),
            &quiet_ctx("c-2", Some(("u-2", "Bob"))),
        )
        .await;
    let events = resolved(&h);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].get("name").unwrap(), "Alice");
}

// -------------------------------------------------------------------- scope

/// **A scope the agent cannot keep is refused, not quietly downgraded.**
///
/// `scope: "session"` means "allow, and stop asking". It used to be accepted anyway: the tool call
/// was allowed *once*, and `approval_resolved` recorded `scope: "session"` — an audit entry
/// asserting a standing rule that was never applied, and a user who would be asked again with no
/// explanation.
#[tokio::test]
async fn refuses_session_scope_for_an_agent_that_cannot_persist_a_rule() {
    let h = two_open_requests().await;
    let replies = Sink::new();
    h.manager
        .handle(
            decide(
                "r-1",
                "u-1",
                PermissionDecisionDecision::Allow,
                PermissionDecisionScope::Session,
            ),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("cannot persist an approval rule"));
    // Named the way out, rather than only the refusal.
    assert!(replies.error_text().contains("Resend with scope"));
    assert!(resolved(&h).is_empty());

    // ...and the request is untouched, so the resend the message asks for works.
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert_eq!(resolved(&h).len(), 1);
}

/// The refusal is for a request that is *open*. Told to resend, a caller whose id was withdrawn,
/// expired or already decided would resend and be refused again for the real reason — so the message
/// would have pointed them at a door that is not there.
#[tokio::test]
async fn leaves_an_unknown_request_id_to_the_path_that_can_explain_it() {
    let h = two_open_requests().await;
    let replies = Sink::new();
    h.manager
        .handle(
            decide(
                "r-never",
                "u-1",
                PermissionDecisionDecision::Allow,
                PermissionDecisionScope::Session,
            ),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("no permission request r-never is awaiting a decision"));
    assert!(!replies
        .error_text()
        .contains("cannot persist an approval rule"));
    assert!(resolved(&h).is_empty());
}

/// An agent that *can* keep it is unaffected — the fence is on the capability, not on the value.
#[tokio::test]
async fn accepts_session_scope_from_an_agent_that_persists_rules() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash")],
        session_scoped_approvals: true,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.manager
        .handle(
            decide(
                "r-1",
                "u-1",
                PermissionDecisionDecision::Allow,
                PermissionDecisionScope::Session,
            ),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(resolved(&h).len(), 1);
    let delivered = h.adapter.decisions();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].request_id, "r-1");
    assert_eq!(delivered[0].scope, PermissionDecisionScope::Session);
}

/// **The capability is per *request*, and the daemon's pre-check has to ask it that way.**
///
/// P0 established this in two independent ways — Codex's two dialects inside one session, and an
/// ACP agent whose answer depends on the options *that* request offered. The pre-check used to
/// consult a per-session boolean, so an agent with no session-wide answer to give (which an ACP
/// one has not) was refused here before its finer answer was ever asked for. Found by an
/// independent review of the ACP adapter, which had implemented the override and could not reach
/// it.
#[tokio::test]
async fn the_session_scope_pre_check_asks_about_the_request_not_the_session() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("scoped-1", "Bash"), request("plain-1", "Bash")],
        // The per-session answer is `false` — as an ACP session's must be — and only one of the
        // two open requests can honour a standing rule.
        session_scoped_approvals: false,
        session_scoped_request_prefix: Some("scoped-".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;

    let refused = Sink::new();
    h.manager
        .handle(
            decide(
                "plain-1",
                "u-1",
                PermissionDecisionDecision::Allow,
                PermissionDecisionScope::Session,
            ),
            &ctx("c-1", Some(("u-1", "Alice")), &refused),
        )
        .await;
    h.settle().await;
    assert!(
        refused
            .error_text()
            .contains("cannot persist an approval rule"),
        "{}",
        refused.error_text()
    );

    h.manager
        .handle(
            decide(
                "scoped-1",
                "u-1",
                PermissionDecisionDecision::Allow,
                PermissionDecisionScope::Session,
            ),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    let delivered = h.adapter.decisions();
    assert_eq!(
        delivered.len(),
        1,
        "only the request that can honour it reached the agent"
    );
    assert_eq!(delivered[0].request_id, "scoped-1");
    assert_eq!(delivered[0].scope, PermissionDecisionScope::Session);
}

/// The decider reaches the agent, not only the audit event: in `pty` mode it becomes a
/// `permissionDecisionReason` the TUI prints and the model reads.
#[tokio::test]
async fn the_decider_is_handed_to_the_agent() {
    let h = two_open_requests().await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    let by = h.adapter.decisions().pop().unwrap().by.unwrap();
    assert_eq!((by.user_id.as_str(), by.name.as_str()), ("u-1", "Alice"));
}

// --------------------------------- an agent that ends holding a question

/// A `pty` gate's expiry was where this was found, but the shape is not specific to it: an SDK query
/// that is aborted, a CLI that crashes, a person typing `/exit` all leave a `permission_request` on
/// every attached screen with an Allow button under it and nothing left that could act on a click.
#[tokio::test]
async fn withdraws_open_requests_when_the_agent_ends_and_refuses_a_later_decision() {
    // No `keep_open`: the stream closes after the scripted request, which is exactly a CLI that
    // exited between asking and being answered.
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash")],
        keep_open: false,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.settle().await;

    let withdrawn: Vec<serde_json::Value> = h
        .out
        .session_events(EventKind::PermissionWithdrawn)
        .into_iter()
        .filter_map(|e| e.event.data)
        .collect();
    assert_eq!(
        withdrawn,
        vec![json!({
            "requestId": "r-1",
            "cause": "session_ended",
            "reason": "the session ended before anyone answered"
        })]
    );

    let replies = Sink::new();
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("no permission request r-1 is awaiting a decision"));
    // The audit trail stays honest: nothing claims Alice approved a call no agent ever received.
    assert!(resolved(&h).is_empty());
    assert!(h.adapter.decisions().is_empty());
}

/// Withdrawal is news, not bookkeeping.
#[tokio::test]
async fn says_nothing_when_a_session_ends_with_no_open_request() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![(EventKind::AssistantText, json!({ "text": "hi" }))],
        keep_open: false,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.settle().await;
    assert!(h
        .out
        .session_events(EventKind::PermissionWithdrawn)
        .is_empty());
}

/// **The no-identity rule is enforced, not merely intended.** A withdrawal must stay
/// distinguishable from a decision for as long as the record exists, and the record is the seq
/// stream, the replay ring and the archive.
#[tokio::test]
async fn strips_an_identity_an_adapter_put_on_a_permission_withdrawn() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![(
            EventKind::PermissionWithdrawn,
            json!({
                "requestId": "r-1", "cause": "expired", "reason": "nobody answered",
                "userId": "u-ghost", "name": "Nobody At All", "decision": "allow", "scope": "session"
            }),
        )],
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.settle().await;
    let withdrawn = h.out.session_events(EventKind::PermissionWithdrawn);
    assert_eq!(withdrawn.len(), 1);
    assert_eq!(
        withdrawn[0].event.data.clone().unwrap(),
        json!({ "requestId": "r-1", "cause": "expired", "reason": "nobody answered" })
    );
    // What reaches the wire is what reaches the archive, so the assertion is on the emitted event.
    let wire = serde_json::to_string(&withdrawn).unwrap();
    assert!(!wire.contains("u-ghost"));
    assert!(!wire.contains("decision"));
}

// --------------------------------- rolling a decision back after the agent has gone

/// `resolve_decision` drops the id from the pending ledger and writes the audit entry *before* the
/// agent has accepted anything. So there is a window in which the id is in neither place — and if
/// the agent dies inside it, the teardown sweep finds nothing to withdraw and a naive rollback
/// re-opens a request that nothing can ever answer. A later click would then be accepted, recorded,
/// routed to a dead agent, and rejected again.
#[tokio::test]
async fn withdraws_the_request_instead_of_re_opening_it_on_a_dead_session() {
    let gate = StallGate::new();
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash")],
        stall: Some(gate.clone()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(resolved(&h).len(), 1);

    // The id is in neither the pending ledger nor a confirmed state — and now the CLI dies.
    h.adapter.last_session().unwrap().stop().await.unwrap();
    h.settle().await;
    assert!(
        h.out
            .session_events(EventKind::PermissionWithdrawn)
            .is_empty(),
        "nothing to sweep: the sweep only sees the pending ledger, which this id left"
    );

    // *Then* the agent refuses the decision it never applied.
    gate.reject("app-server closed");
    h.settle().await;
    let withdrawn: Vec<serde_json::Value> = h
        .out
        .session_events(EventKind::PermissionWithdrawn)
        .into_iter()
        .filter_map(|e| e.event.data)
        .collect();
    assert_eq!(
        withdrawn,
        vec![json!({
            "requestId": "r-1",
            "cause": "session_ended",
            "reason": "the session ended before this decision reached the agent"
        })]
    );
    assert!(
        h.out
            .error_text()
            .contains("the agent it was meant for is gone"),
        "the correction says the request is gone, not that it is still pending: {}",
        h.out.error_text()
    );

    // The decisive part: the id was not put back, so a click on the stale prompt is refused rather
    // than recorded against a process that no longer exists.
    let replies = Sink::new();
    h.out.clear();
    h.manager
        .handle(
            allow_once("r-1", "u-2"),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("no permission request r-1 is awaiting a decision"));
    assert!(resolved(&h).is_empty());
}

/// A live session whose agent is still there keeps the old behaviour: the request re-opens.
#[tokio::test]
async fn still_re_opens_the_request_when_the_agent_merely_refused_the_decision() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash")],
        respond_permission_error: Some("app-server closed".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    // The optimistic claim went out...
    assert_eq!(resolved(&h).len(), 1);
    assert!(h
        .out
        .session_events(EventKind::PermissionWithdrawn)
        .is_empty());
    // ...and was then retracted where it was made, rather than left standing.
    assert!(
        h.out
            .error_text()
            .contains("permission r-1 was not applied (app-server closed); it is still pending"),
        "got: {}",
        h.out.error_text()
    );

    // Decidable again, which is what "still pending" has to mean. A rollback that only dropped the
    // audit entry would have left it permanently unanswerable, since a non-pending id is refused.
    h.out.clear();
    h.manager
        .handle(
            decide(
                "r-1",
                "u-2",
                PermissionDecisionDecision::Deny,
                PermissionDecisionScope::Once,
            ),
            &quiet_ctx("c-2", Some(("u-2", "Bob"))),
        )
        .await;
    h.settle().await;
    assert_eq!(resolved(&h).len(), 1);
}

/// The retraction goes in the session's **numbered** stream, after the claim it retracts. A
/// correction stamped out-of-band would reach whoever was watching at the time and nobody else,
/// leaving every later reader — a reconnect, a replay, the archive — still told the permission was
/// applied.
#[tokio::test]
async fn puts_the_retraction_in_the_numbered_stream_after_the_claim() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![request("r-1", "Bash")],
        respond_permission_error: Some("app-server closed".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(("u-owner", "Owner"))))
        .await;
    h.manager
        .handle(
            allow_once("r-1", "u-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    let claim = h
        .out
        .session_events(EventKind::ApprovalResolved)
        .pop()
        .unwrap();
    let retraction = h.out.session_events(EventKind::Error).pop().unwrap();
    assert!(
        retraction.seq > claim.seq,
        "claim seq {}, retraction seq {}",
        claim.seq,
        retraction.seq
    );
    assert_ne!(retraction.seq, cadre_daemon::manager::OUT_OF_BAND_SEQ);

    // The decisive part: a client attaching afterwards replays both, not just the false claim.
    let replayed = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &ctx("c-late", Some(("u-c", "Carol")), &replayed),
        )
        .await;
    assert_eq!(
        replayed.session_events(EventKind::ApprovalResolved).len(),
        1
    );
    assert_eq!(replayed.session_events(EventKind::Error).len(), 1);
}
