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

#[tokio::test]
async fn account_quota_requires_the_same_live_agent_after_the_native_reply() {
    use cadre_daemon::{AgentError, AgentSession, StartedAgent};
    use std::sync::Arc;
    struct NativeQuota {
        queue: cadre_daemon::testing::EventQueue,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl AgentSession for NativeQuota {
        async fn send(&self, _: &str) -> Result<(), AgentError> {
            panic!("quota must never send a prompt")
        }
        async fn respond_permission(
            &self,
            _: &str,
            _: cadre_daemon::Decision,
            _: cadre_daemon::ApprovalScope,
            _: Option<cadre_daemon::adapter::ApprovalDecider>,
        ) -> Result<(), AgentError> {
            unreachable!()
        }
        async fn stop(&self) -> Result<(), AgentError> {
            self.queue.close();
            Ok(())
        }
        fn can_read_quota(&self) -> bool {
            true
        }
        async fn read_quota(&self) -> Result<cadre_protocol::generated::ProviderQuota, AgentError> {
            self.entered.notify_one();
            self.release.notified().await;
            Ok(serde_json::from_value(serde_json::json!({ "measuredAt": "2026-11-06T00:00:00Z", "available": true, "windows": [] })).unwrap())
        }
    }
    let agent = Arc::new(NativeQuota {
        queue: cadre_daemon::testing::EventQueue::new(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    struct NativeAdapter(Arc<NativeQuota>);
    #[async_trait::async_trait]
    impl cadre_daemon::AgentAdapter for NativeAdapter {
        fn id(&self) -> &str {
            "fake"
        }
        fn vendor(&self) -> cadre_protocol::generated::Vendor {
            cadre_protocol::generated::Vendor::Claude
        }
        fn capabilities(&self) -> cadre_daemon::AdapterCapabilities {
            cadre_daemon::AdapterCapabilities {
                interactive_approvals: false,
                mode: None,
            }
        }
        async fn start(&self, _: cadre_daemon::SpawnOptions) -> Result<StartedAgent, AgentError> {
            Ok(StartedAgent {
                session: self.0.clone(),
                events: self.0.queue.take_stream(),
            })
        }
    }
    let mut registry = cadre_daemon::AdapterRegistry::new();
    registry.register(Arc::new(NativeAdapter(agent.clone())));
    let mut deps = cadre_daemon::Deps::new(Arc::new(registry));
    deps.new_id = cadre_daemon::testing::seq_ids(&["quota-live"]);
    let home = tempfile::tempdir().unwrap();
    deps.vendor_home = home.path().to_path_buf();
    let live = cadre_daemon::SessionManager::new(deps);
    live.handle(
        common::spawn_command(),
        &cadre_daemon::ReplyContext::direct(),
    )
    .await;
    assert_eq!(
        live.state_of("quota-live"),
        cadre_protocol::generated::SessionState::Alive
    );
    let manager = live.clone();
    let refresh = tokio::spawn(async move { manager.read_provider_quota("quota-live").await });
    agent.entered.notified().await;
    agent.release.notify_one();
    assert!(refresh.await.unwrap().unwrap().available);
    let manager = live.clone();
    let refresh = tokio::spawn(async move { manager.read_provider_quota("quota-live").await });
    agent.entered.notified().await;
    live.stop_all().await;
    agent.release.notify_one();
    assert!(
        refresh.await.unwrap().is_err(),
        "a stopped handle must not acknowledge a late reading"
    );
}
