mod common;
use cadre_protocol::generated::{ClientCommand, DaemonEvent, SessionContext, SessionContextAction};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

#[tokio::test]
async fn revocation_prevents_waiting_compaction_and_quota_delivery() {
    use cadre_protocol::generated::{Role, RoleGrant};
    use std::sync::Arc;
    for action in [SessionContextAction::Compact, SessionContextAction::Quota] {
        let h = Harness::build(HarnessOptions::default());
        h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
        let agent = h.adapter.last_session().unwrap();
        let gate = Arc::new(tokio::sync::Notify::new());
        agent.hold_context(Arc::clone(&gate));
        let replies = Sink::new();
        let caller = ctx("c-2", Some(("u-2", "Bob")), &replies);
        let request = h.manager.handle(
            ClientCommand::SessionContext(SessionContext {
                r#type: SessionContext::TYPE.into(),
                session_id: "s-1".into(),
                request_id: "revoke-context".into(),
                user_id: "u-2".into(),
                action,
            }),
            &caller,
        );
        tokio::pin!(request);
        assert!(futures::poll!(request.as_mut()).is_pending());
        h.manager
            .handle(
                ClientCommand::RoleGrant(RoleGrant {
                    r#type: RoleGrant::TYPE.into(),
                    session_id: "s-1".into(),
                    user_id: "u-2".into(),
                    role: Role::Observer,
                }),
                &quiet_ctx("c-1", Some(("u-1", "Ann"))),
            )
            .await;
        gate.notify_one();
        request.await;
        let DaemonEvent::SessionContextResult(result) = replies.events().pop().unwrap() else {
            panic!("missing context result");
        };
        assert!(!result.ok, "revoked context operation reported success");
        assert!(result.quota.is_none(), "quota crossed a revoked role");
        assert_eq!(agent.compactions(), 0, "compaction crossed a revoked role");
        h.manager.stop_all().await;
    }
}

#[tokio::test]
async fn context_controls_report_default_refusals_without_sending_a_prompt() {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let replies = Sink::new();
    for action in [
        SessionContextAction::Read,
        SessionContextAction::Compact,
        SessionContextAction::Quota,
    ] {
        h.manager
            .handle(
                ClientCommand::SessionContext(SessionContext {
                    r#type: SessionContext::TYPE.into(),
                    session_id: "s-1".into(),
                    request_id: "r-context".into(),
                    user_id: "u-1".into(),
                    action,
                }),
                &ctx("c-1", Some(("u-1", "Ann")), &replies),
            )
            .await;
        let DaemonEvent::SessionContextResult(result) = replies.events().pop().unwrap() else {
            panic!("correlated result missing");
        };
        assert_eq!(result.request_id, "r-context");
        assert!(!result.can_compact);
        assert_eq!(result.ok, action == SessionContextAction::Read);
    }
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn observers_cannot_refresh_or_compact_even_with_a_spoofed_payload_identity() {
    use cadre_protocol::generated::{Role, RoleGrant};
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.into(),
                session_id: "s-1".into(),
                user_id: "observer".into(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    let replies = Sink::new();
    for action in [SessionContextAction::Compact, SessionContextAction::Quota] {
        h.manager
            .handle(
                ClientCommand::SessionContext(SessionContext {
                    r#type: SessionContext::TYPE.into(),
                    session_id: "s-1".into(),
                    request_id: "observer-request".into(),
                    user_id: "u-1".into(),
                    action,
                }),
                &ctx("c-2", Some(("observer", "Obs")), &replies),
            )
            .await;
        let DaemonEvent::SessionContextResult(result) = replies.events().pop().unwrap() else {
            panic!("correlated result missing")
        };
        assert!(!result.ok);
        assert_eq!(result.error.as_deref(), Some("observer role is read-only"));
    }
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_turn_lease_refuses_compaction_before_the_agent_is_asked() {
    use cadre_protocol::generated::TurnAcquire;
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.into(),
                session_id: "s-1".into(),
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionContext(SessionContext {
                r#type: SessionContext::TYPE.into(),
                session_id: "s-1".into(),
                request_id: "lease-request".into(),
                user_id: "u-1".into(),
                action: SessionContextAction::Compact,
            }),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    let DaemonEvent::SessionContextResult(result) = replies.events().pop().unwrap() else {
        panic!("correlated result missing")
    };
    assert!(!result.ok);
    assert!(result.error.unwrap().contains("current turn"));
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
    h.manager.stop_all().await;
}
