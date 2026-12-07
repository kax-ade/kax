//! Mock provider worker executable exercising every `AgentAdapter` / `AgentSession`
//! capability over `cadre-provider-worker` for subprocess roundtrip tests.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_adapter::availability::AdapterAvailability;
use cadre_adapter::contract::{QuestionAnswer, SessionCapability};
use cadre_adapter::queue::{channel, EventSink, Events};
use cadre_adapter::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    NormalizedEvent, SpawnOptions,
};
use cadre_protocol::generated::{
    EventKind, MachineModel, MachineModelHarvest, ModelHarvestOutcome, ModelOrigin, ModelSource,
    ProviderQuota, ProviderQuotaWindow, SessionMode, SlashCommand, SlashCommandSource, Vendor,
};
use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use cadre_provider_ipc::protocol::{Capability, Peer, WorkerCapabilities};
use cadre_provider_worker::{run_worker, WorkerDriverConfig};
use serde_json::json;
use tokio::sync::Notify;

#[derive(Debug)]
struct MockAdapter {
    models: Arc<Mutex<Vec<MachineModel>>>,
    harvest: Arc<Mutex<Option<MachineModelHarvest>>>,
}

impl MockAdapter {
    fn new() -> Self {
        Self {
            models: Arc::new(Mutex::new(Vec::new())),
            harvest: Arc::new(Mutex::new(None)),
        }
    }
}

#[derive(Debug)]
struct MockSession {
    events: EventSink<NormalizedEvent>,
    vendor_session_id: Mutex<Option<String>>,
    commands: Mutex<(Vec<SlashCommand>, u64)>,
    commands_rev: AtomicU64,
    exit_notify: Arc<Notify>,
    exited: AtomicBool,
    models: Arc<Mutex<Vec<MachineModel>>>,
    harvest: Arc<Mutex<Option<MachineModelHarvest>>>,
}

impl MockSession {
    fn emit(&self, kind: EventKind, data: serde_json::Value) {
        self.events.emit(kind, data);
    }
}

#[async_trait]
impl AgentAdapter for MockAdapter {
    fn id(&self) -> &'static str {
        "mock-worker"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Gemini
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            mode: Some(SessionMode::Sdk),
            interactive_approvals: true,
        }
    }

    fn probe(&self) -> Option<AdapterAvailability> {
        if std::env::var("MOCK_UNAVAILABLE").ok().as_deref() == Some("1") {
            Some(AdapterAvailability::Unavailable {
                reason: "mock CLI missing".into(),
            })
        } else {
            Some(AdapterAvailability::Available)
        }
    }

    fn executable(&self) -> Option<Result<String, String>> {
        if std::env::var("MOCK_UNAVAILABLE").ok().as_deref() == Some("1") {
            Some(Err("mock CLI missing".into()))
        } else {
            Some(Ok("/mock/bin/vendor-cli".into()))
        }
    }

    fn models(&self) -> Vec<MachineModel> {
        self.models.lock().unwrap().clone()
    }

    fn harvest(&self) -> Option<MachineModelHarvest> {
        self.harvest.lock().unwrap().clone()
    }

    async fn refresh_models(&self) -> ModelHarvestOutcome {
        let entry = MachineModel {
            id: "mock-model-v2".into(),
            label: "Mock Model v2".into(),
            description: Some("Harvested over IPC".into()),
            efforts: Some(vec!["low".into(), "high".into()]),
            default_effort: Some("high".into()),
            origin: Some(ModelOrigin::Cli),
            resolved_model: None,
            source: ModelSource::Vendor,
            vendor: Vendor::Gemini,
        };
        *self.models.lock().unwrap() = vec![entry];
        *self.harvest.lock().unwrap() = Some(MachineModelHarvest {
            detail: Some("harvested 1 model".into()),
            outcome: ModelHarvestOutcome::Ok,
            vendor: Vendor::Gemini,
        });
        ModelHarvestOutcome::Ok
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let (sink, rx) = channel();
        let session = MockSession {
            events: sink,
            vendor_session_id: Mutex::new(Some("vendor-sess-initial".into())),
            commands: Mutex::new((Vec::new(), 0)),
            commands_rev: AtomicU64::new(0),
            exit_notify: Arc::new(Notify::new()),
            exited: AtomicBool::new(false),
            models: Arc::clone(&self.models),
            harvest: Arc::clone(&self.harvest),
        };
        session.emit(
            EventKind::Status,
            json!({
                "status": "started",
                "cwd": opts.cwd,
                "model": opts.model,
                "bypassApprovals": opts.bypass_approvals,
                "permissionMode": opts.permission_mode,
                "daemonToolServer": opts.daemon_tool_server,
                "skillsDir": opts.skills_dir.map(|p| p.to_string_lossy().into_owned()),
                "replacesVendorComputerUse": opts.replaces_vendor_computer_use,
                "cols": opts.cols,
                "rows": opts.rows,
                "env": opts.env,
            }),
        );
        Ok((Box::new(session), rx))
    }
}

#[async_trait]
impl AgentSession for MockSession {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        match text {
            "update-state" => {
                *self.vendor_session_id.lock().unwrap() = Some("vendor-sess-updated".into());
                let rev = self.commands_rev.fetch_add(1, Ordering::AcqRel) + 1;
                *self.commands.lock().unwrap() = (
                    vec![SlashCommand {
                        name: "compact".into(),
                        description: Some("Compact context".into()),
                        argument_hint: None,
                        plugin: None,
                        refusal: None,
                        source: SlashCommandSource::Vendor,
                    }],
                    rev,
                );
                *self.models.lock().unwrap() = vec![MachineModel {
                    id: "live-model-1".into(),
                    label: "Live Model 1".into(),
                    description: None,
                    efforts: None,
                    default_effort: None,
                    origin: Some(ModelOrigin::Cli),
                    resolved_model: None,
                    source: ModelSource::Vendor,
                    vendor: Vendor::Gemini,
                }];
                *self.harvest.lock().unwrap() = Some(MachineModelHarvest {
                    detail: Some("live".into()),
                    outcome: ModelHarvestOutcome::Ok,
                    vendor: Vendor::Gemini,
                });
                self.emit(
                    EventKind::PermissionRequest,
                    json!({ "requestId": "req-scoped", "toolName": "Bash" }),
                );
                self.emit(
                    EventKind::PermissionRequest,
                    json!({ "requestId": "req-once-only", "toolName": "Write" }),
                );
            }
            "trigger-exit" => {
                self.exited.store(true, Ordering::Release);
                self.exit_notify.notify_waiters();
            }
            other => {
                self.emit(
                    EventKind::AssistantText,
                    json!({ "text": format!("echo:{other}") }),
                );
            }
        }
        Ok(())
    }

    async fn send_pngs(&self, text: &str, images: &[&[u8]]) -> Result<(), AdapterError> {
        let sizes: Vec<usize> = images.iter().map(|b| b.len()).collect();
        self.emit(
            EventKind::AssistantText,
            json!({ "text": format!("png:{text}"), "sizes": sizes }),
        );
        Ok(())
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        self.emit(
            EventKind::Status,
            json!({
                "permission": request_id,
                "allow": allow,
                "scope": format!("{scope:?}"),
                "by": by.map(|d| d.name.clone()),
            }),
        );
        Ok(())
    }

    async fn answer_question(
        &self,
        request_id: &str,
        answer: &QuestionAnswer<'_>,
    ) -> Result<(), AdapterError> {
        self.emit(
            EventKind::Status,
            json!({
                "question": request_id,
                "answered": answer.answered,
                "count": answer.answers.len(),
                "notes": answer.notes,
            }),
        );
        Ok(())
    }

    async fn set_model(&self, model: &str) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "setModel": model }));
        Ok(())
    }

    async fn set_permission_mode(&self, mode: &str) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "setPermissionMode": mode }));
        Ok(())
    }

    async fn set_approvals_bypassed(&self, bypassed: bool) -> Result<(), AdapterError> {
        self.emit(
            EventKind::Status,
            json!({ "setApprovalsBypassed": bypassed }),
        );
        Ok(())
    }

    async fn set_effort(&self, effort: &str) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "setEffort": effort }));
        Ok(())
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        Ok(InterruptOutcome::Confirmed)
    }

    fn can_steer(&self) -> bool {
        true
    }

    async fn steer(&self, steer_id: &str, text: &str) -> Result<SteerOutcome, AdapterError> {
        match text {
            "deliver" => Ok(SteerOutcome::Delivered),
            "pending" => Ok(SteerOutcome::Pending),
            _ => {
                self.emit(EventKind::Status, json!({ "steerId": steer_id }));
                Ok(SteerOutcome::NoTurn)
            }
        }
    }

    async fn unsteer(&self, steer_id: &str) -> Result<bool, AdapterError> {
        Ok(steer_id == "st-ok")
    }

    async fn compact(&self) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "compacted": true }));
        Ok(())
    }

    async fn read_quota(&self) -> Result<ProviderQuota, AdapterError> {
        Ok(ProviderQuota {
            available: true,
            measured_at: "2026-12-05T00:00:00Z".into(),
            windows: vec![ProviderQuotaWindow {
                id: "five_hour".into(),
                label: Some("5-hour window".into()),
                minutes: Some(300.0),
                used_percent: Some(42.5),
                resets_at: Some("2026-12-05T05:00:00Z".into()),
            }],
        })
    }

    async fn refresh_mcp(&self) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "mcpRefreshed": true }));
        Ok(())
    }

    async fn stop_subagent(&self, agent_id: &str) -> Result<(), AdapterError> {
        self.emit(EventKind::Status, json!({ "stoppedSubagent": agent_id }));
        Ok(())
    }

    async fn stop_all_subagents(&self) -> Result<usize, AdapterError> {
        Ok(3)
    }

    async fn background_subagent(&self, tool_call_id: &str) -> Result<(), AdapterError> {
        self.emit(
            EventKind::Status,
            json!({ "backgroundedSubagent": tool_call_id }),
        );
        Ok(())
    }

    async fn send_subagent_input(&self, agent_id: &str, text: &str) -> Result<(), AdapterError> {
        self.emit(
            EventKind::Status,
            json!({ "subagentInput": { "agentId": agent_id, "text": text } }),
        );
        Ok(())
    }

    async fn wait_for_exit(&self) -> Result<(), AdapterError> {
        if !self.exited.load(Ordering::Acquire) {
            self.exit_notify.notified().await;
        }
        Ok(())
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.vendor_session_id.lock().unwrap().clone()
    }

    fn vendor_commands_revision(&self) -> u64 {
        self.commands_rev.load(Ordering::Acquire)
    }

    fn vendor_commands_snapshot(&self) -> (Vec<SlashCommand>, u64) {
        self.commands.lock().unwrap().clone()
    }

    fn supports(&self, cap: SessionCapability<'_>) -> bool {
        match cap {
            SessionCapability::SessionScopedApprovals { request_id } => request_id == "req-scoped",
            SessionCapability::Terminal => false,
        }
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        self.exited.store(true, Ordering::Release);
        self.exit_notify.notify_waiters();
        self.events.close();
        Ok(())
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let config = WorkerDriverConfig {
        worker: Peer {
            name: "mock-worker".into(),
            version: "0.1.0".into(),
        },
        capabilities: WorkerCapabilities {
            respond_permission: Capability::supported(),
            interrupt: Capability::supported(),
            answer_question: Capability::supported(),
            session_scoped_approvals: true,
            set_model: Capability::supported(),
            set_permission_mode: Capability::supported(),
            send_pngs: Capability::supported(),
            set_approvals_bypassed: Capability::supported(),
            set_effort: Capability::supported(),
            steer: Capability::supported(),
            unsteer: Capability::supported(),
            compact: Capability::supported(),
            read_quota: Capability::supported(),
            refresh_mcp: Capability::supported(),
            stop_subagent: Capability::supported(),
            stop_all_subagents: Capability::supported(),
            background_subagent: Capability::supported(),
            send_subagent_input: Capability::supported(),
            wait_for_exit: Capability::supported(),
            interactive_approvals: Some(true),
            session_mode: Some("sdk".into()),
        },
        resume_formats: vec!["mock-v1".into()],
    };
    run_worker(config, |_node| Arc::new(MockAdapter::new())).await
}
