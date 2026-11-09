mod common;
use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{EventKind, Role};
use common::{quiet_ctx, Harness, HarnessOptions};
use serde_json::json;

#[tokio::test]
async fn reply_command_results_use_the_busy_queue_and_preserve_daemon_attribution() {
    let h = Harness::build(HarnessOptions::default());
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&ctx).await;
    let (_, epoch) = h.manager.reply_command_target("s-1", "u-1").unwrap();
    let agent = h.adapter.last_session().unwrap();
    agent.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({"text":"working"}),
    ));
    h.settle().await;
    h.out.clear();
    h.manager
        .submit_reply_command_result("s-1", "run-1", epoch, "Command result: exit 7".into(), &ctx)
        .await;
    assert!(agent.sent().is_empty());
    assert!(h.out.events().iter().any(
        |e| matches!(e, cadre_protocol::generated::DaemonEvent::QueueState(q) if q.entries.len()==1 && q.entries[0].reply_command_run_id.as_deref() == Some("run-1"))
    ));
    agent.queue().push(NormalizedEvent::new(
        EventKind::Status,
        json!({"phase":"result"}),
    ));
    h.settle().await;
    assert_eq!(agent.sent(), vec!["Command result: exit 7"]);
    let turns = h.out.session_events(EventKind::UserMessage);
    assert_eq!(turns.len(), 1);
    let data = turns[0].event.data.as_ref().unwrap();
    assert_eq!(data["origin"], "reply_command");
    assert_eq!(data["replyCommandRunId"], "run-1");
    assert!(data.get("pluginOrigin").is_none());
}
#[tokio::test]
async fn a_stale_binding_result_is_refused_without_sending_or_awakening() {
    let h = Harness::build(HarnessOptions::default());
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&ctx).await;
    let (_, epoch) = h.manager.reply_command_target("s-1", "u-1").unwrap();
    h.manager
        .submit_reply_command_result("s-1", "run-1", epoch + 1, "stale".into(), &ctx)
        .await;
    assert!(h.adapter.last_session().unwrap().sent().is_empty());
    assert_eq!(h.adapter.starts().len(), 1);
}
#[tokio::test]
async fn command_targets_are_server_resolved_and_observers_cannot_run_in_them() {
    let h = Harness::build(HarnessOptions::default());
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&ctx).await;
    assert!(h.manager.reply_command_target("unknown", "u-1").is_err());
    h.manager.set_default_role("observer", Role::Observer);
    assert!(h.manager.reply_command_target("s-1", "observer").is_err());
}

#[tokio::test]
async fn a_queued_result_does_not_follow_a_restarted_binding() {
    use cadre_protocol::generated::{ClientCommand, RebindTarget, RebindTier, SessionRebind};
    let h = Harness::build(HarnessOptions::default());
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.spawn(&ctx).await;
    let (_, epoch) = h.manager.reply_command_target("s-1", "u-1").unwrap();
    let outgoing = h.adapter.last_session().unwrap();
    outgoing.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({"text":"working"}),
    ));
    h.settle().await;
    h.manager
        .submit_reply_command_result("s-1", "run-1", epoch, "stale command result".into(), &ctx)
        .await;
    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.into(),
                session_id: "s-1".into(),
                to: RebindTarget {
                    restart: Some(true),
                    vendor: None,
                    mode: None,
                    model: None,
                    profile_id: None,
                    permission_mode: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: true,
            }),
            &ctx,
        )
        .await;
    h.settle().await;
    let replacement = h.adapter.last_session().unwrap();
    assert_eq!(h.adapter.starts().len(), 2);
    h.manager.handle(serde_json::from_value(json!({"type":"session.input", "sessionId":"s-1", "userId":"u-1", "text":"next", "clientMsgId":"next"})).unwrap(), &ctx).await;
    h.settle().await;
    let sent = replacement.sent().join("\n");
    assert!(!sent.contains("stale command result"), "{sent}");
    assert!(sent.contains("next"), "{sent}");
    // T1 replaces the Session, including its queue; no outgoing entry survives it.
}
