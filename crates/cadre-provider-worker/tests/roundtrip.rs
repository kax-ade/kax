//! Full subprocess roundtrip test: `WorkerAdapter::new_builtin` <-> `cadre-provider-worker`
//! (`cadre-mock-provider-worker` binary) verifying every newly bridged method and notification.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cadre_adapter::availability::AdapterAvailability;
use cadre_adapter::contract::{QuestionAnswer, QuestionAnswerItem, SessionCapability};
use cadre_adapter::models::ModelCatalog;
use cadre_adapter::queue::Events;
use cadre_adapter::types::{
    AdapterCapabilities, AgentAdapter, ApprovalDecider, ApprovalScope, NormalizedEvent,
    SpawnOptions,
};
use cadre_protocol::generated::{EventKind, ModelHarvestOutcome, SessionMode, Vendor};
use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use cadre_provider_host::{WorkerAdapter, WorkerExecutableResolver};

const MOCK_WORKER: &str = env!("CARGO_BIN_EXE_cadre-mock-provider-worker");

fn make_adapter() -> WorkerAdapter {
    let exe = PathBuf::from(MOCK_WORKER);
    let resolver: WorkerExecutableResolver = Arc::new(move || Ok(exe.clone()));
    WorkerAdapter::new_builtin(
        "mock-worker",
        Vendor::Gemini,
        AdapterCapabilities {
            mode: Some(SessionMode::Sdk),
            interactive_approvals: true,
        },
        resolver,
    )
    .with_models(Arc::new(ModelCatalog::new()))
}

async fn next_event(rx: &mut Events) -> NormalizedEvent {
    tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("timed out waiting for event")
        .expect("event stream closed unexpectedly")
}

#[tokio::test]
async fn full_worker_bridge_roundtrip() {
    let adapter = make_adapter();

    // 1. Synchronous CLI `--probe-json` fast-path.
    assert_eq!(adapter.probe(), Some(AdapterAvailability::Available));
    assert_eq!(
        adapter.executable(),
        Some(Ok("/mock/bin/vendor-cli".to_string()))
    );

    // 2. Async `provider/refreshModels`.
    let outcome = adapter.refresh_models().await;
    assert_eq!(outcome, ModelHarvestOutcome::Ok);
    let models = adapter.models();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "mock-model-v2");
    assert_eq!(
        adapter.harvest().and_then(|h| h.detail),
        Some("harvested 1 model".into())
    );

    // 3. Start session with extended `SpawnOptions`.
    let cwd = std::env::temp_dir().to_string_lossy().into_owned();
    let mut opts = SpawnOptions::new(cwd);
    opts.model = Some("mock-model-v2".into());
    opts.bypass_approvals = true;
    opts.permission_mode = Some("plan".into());
    opts.daemon_tool_server = Some("http://127.0.0.1:41234/mcp".into());
    opts.skills_dir = Some(PathBuf::from("/tmp/skills"));
    opts.replaces_vendor_computer_use = true;
    opts.cols = Some(120);
    opts.rows = Some(40);
    opts.env
        .insert("CADRE_SESSION_TOKEN".into(), "secret-val".into());
    opts.args = serde_json::Map::new();

    let (session, mut rx) = adapter.start(opts).await.expect("start session");
    let started = next_event(&mut rx).await;
    assert_eq!(started.kind, EventKind::Status);
    assert_eq!(started.data["status"], "started");
    assert_eq!(started.data["bypassApprovals"], true);
    assert_eq!(started.data["permissionMode"], "plan");
    assert_eq!(
        started.data["daemonToolServer"],
        "http://127.0.0.1:41234/mcp"
    );
    assert_eq!(started.data["replacesVendorComputerUse"], true);
    assert_eq!(started.data["cols"], 120);
    assert_eq!(started.data["rows"], 40);
    assert_eq!(started.data["env"]["CADRE_SESSION_TOKEN"], "secret-val");
    assert_eq!(
        session.vendor_session_id().as_deref(),
        Some("vendor-sess-initial")
    );

    // 4. `send` + `send_pngs`.
    session.send("hello").await.expect("send");
    let echo = next_event(&mut rx).await;
    assert_eq!(echo.kind, EventKind::AssistantText);
    assert_eq!(echo.data["text"], "echo:hello");

    let png_a = b"\x89PNG\r\n\x1a\nAAA";
    let png_b = b"\x89PNG\r\n\x1a\nBBBBBB";
    session
        .send_pngs("look", &[png_a.as_slice(), png_b.as_slice()])
        .await
        .expect("send_pngs");
    let png_ev = next_event(&mut rx).await;
    assert_eq!(png_ev.data["text"], "png:look");
    assert_eq!(
        png_ev.data["sizes"],
        serde_json::json!([png_a.len(), png_b.len()])
    );

    // 5. Dynamic `session/state` (vendor_session_id + per-request SessionScopedApprovals),
    //    `session/commands`, and `session/models`.
    session.send("update-state").await.expect("update-state");
    let p1 = next_event(&mut rx).await;
    assert_eq!(p1.kind, EventKind::PermissionRequest);
    assert_eq!(p1.data["requestId"], "req-scoped");
    assert!(session.supports(SessionCapability::SessionScopedApprovals {
        request_id: "req-scoped",
    }));

    let p2 = next_event(&mut rx).await;
    assert_eq!(p2.kind, EventKind::PermissionRequest);
    assert_eq!(p2.data["requestId"], "req-once-only");
    assert!(
        !session.supports(SessionCapability::SessionScopedApprovals {
            request_id: "req-once-only",
        })
    );
    assert_eq!(
        session.vendor_session_id().as_deref(),
        Some("vendor-sess-updated")
    );
    let (cmds, rev) = session.vendor_commands_snapshot();
    assert!(rev >= 1);
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0].name, "compact");
    assert!(adapter.models().iter().any(|m| m.id == "live-model-1"));

    // 6. Permissions & questions.
    let decider = ApprovalDecider {
        user_id: "u1".into(),
        name: "Alice".into(),
    };
    session
        .respond_permission("req-scoped", true, ApprovalScope::Session, Some(&decider))
        .await
        .expect("respond_permission");
    let perm_ev = next_event(&mut rx).await;
    assert_eq!(perm_ev.data["permission"], "req-scoped");
    assert_eq!(perm_ev.data["allow"], true);
    assert_eq!(perm_ev.data["by"], "Alice");

    let items = [QuestionAnswerItem {
        question_id: "q1",
        option_ids: &["opt-a"],
        other: None,
    }];
    session
        .answer_question(
            "qreq-1",
            &QuestionAnswer {
                answered: true,
                answers: &items,
                notes: Some("go ahead"),
            },
        )
        .await
        .expect("answer_question");
    let q_ev = next_event(&mut rx).await;
    assert_eq!(q_ev.data["question"], "qreq-1");
    assert_eq!(q_ev.data["answered"], true);
    assert_eq!(q_ev.data["notes"], "go ahead");

    // 7. Runtime controls: set_model, set_permission_mode, set_approvals_bypassed, set_effort.
    session.set_model("mock-model-v3").await.expect("set_model");
    assert_eq!(next_event(&mut rx).await.data["setModel"], "mock-model-v3");

    session
        .set_permission_mode("default")
        .await
        .expect("set_permission_mode");
    assert_eq!(
        next_event(&mut rx).await.data["setPermissionMode"],
        "default"
    );

    session
        .set_approvals_bypassed(false)
        .await
        .expect("set_approvals_bypassed");
    assert_eq!(
        next_event(&mut rx).await.data["setApprovalsBypassed"],
        false
    );

    session.set_effort("high").await.expect("set_effort");
    assert_eq!(next_event(&mut rx).await.data["setEffort"], "high");

    // 8. Steering (`Delivered`, `Pending`, `NoTurn`), `unsteer`, `interrupt`.
    assert!(session.can_steer());
    assert_eq!(
        session
            .steer("s1", "deliver")
            .await
            .expect("steer delivered"),
        SteerOutcome::Delivered
    );
    assert_eq!(
        session.steer("s2", "pending").await.expect("steer pending"),
        SteerOutcome::Pending
    );
    assert_eq!(
        session.steer("s3", "other").await.expect("steer no_turn"),
        SteerOutcome::NoTurn
    );
    assert_eq!(next_event(&mut rx).await.data["steerId"], "s3");
    assert!(session.unsteer("st-ok").await.expect("unsteer true"));
    assert!(!session.unsteer("st-miss").await.expect("unsteer false"));
    assert_eq!(
        session.interrupt().await.expect("interrupt"),
        InterruptOutcome::Confirmed
    );

    // 9. `compact`, `read_quota`, `refresh_mcp`, subagent controls.
    session.compact().await.expect("compact");
    assert_eq!(next_event(&mut rx).await.data["compacted"], true);

    let quota = session.read_quota().await.expect("read_quota");
    assert!(quota.available);
    assert_eq!(quota.windows.len(), 1);
    assert_eq!(quota.windows[0].id, "five_hour");

    session.refresh_mcp().await.expect("refresh_mcp");
    assert_eq!(next_event(&mut rx).await.data["mcpRefreshed"], true);

    session.stop_subagent("sub-1").await.expect("stop_subagent");
    assert_eq!(next_event(&mut rx).await.data["stoppedSubagent"], "sub-1");

    assert_eq!(
        session
            .stop_all_subagents()
            .await
            .expect("stop_all_subagents"),
        3
    );

    session
        .background_subagent("tc-1")
        .await
        .expect("background_subagent");
    assert_eq!(
        next_event(&mut rx).await.data["backgroundedSubagent"],
        "tc-1"
    );

    session
        .send_subagent_input("sub-1", "focus on the parser tests")
        .await
        .expect("send_subagent_input");
    assert_eq!(
        next_event(&mut rx).await.data["subagentInput"],
        serde_json::json!({ "agentId": "sub-1", "text": "focus on the parser tests" })
    );

    // 10. `wait_for_exit` via `session/vendorExited` notification without blocking control RPCs.
    let exit_fut = session.wait_for_exit();
    let trigger_fut = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        session.send("trigger-exit").await.expect("trigger-exit");
    };
    let (exit_res, ()) = tokio::join!(exit_fut, trigger_fut);
    exit_res.expect("wait_for_exit");

    // 11. Graceful stop.
    session.stop().await.expect("stop");
}
