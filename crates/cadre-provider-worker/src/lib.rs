//! Shared worker runtime adapting any [`cadre_adapter::AgentAdapter`] onto
//! [`cadre_provider_ipc::sdk::Driver`] plus the synchronous `--probe-json` CLI fast-path.

use std::collections::{BTreeMap, HashSet};
use std::io::{Read as _, Write as _};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use cadre_adapter::availability::AdapterAvailability;
use cadre_adapter::contract::{
    QuestionAnswer, QuestionAnswerItem as AdapterAnswerItem, SessionCapability,
};
use cadre_adapter::path_search::{set_configured_executable, ConfiguredExecutable};
use cadre_adapter::types::{
    AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope, AutoAllow,
    SpawnOptions,
};
use cadre_protocol::generated::{EventKind, McpServerConfig};
use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use cadre_provider_ipc::protocol::{
    self as p, AnswerQuestionParams, BackgroundSubagentParams, ConfiguredExecutableParam, Peer,
    ProbeParams, ProbeResult, RefreshModelsResult, RespondPermissionParams, ResumeParams,
    ResumeResult, SendParams, SendPngsParams, SendSubagentInputParams, SessionStateParams,
    SetApprovalsBypassedParams, SetEffortParams, SetModelParams, SetPermissionModeParams,
    StartParams, StartResult, SteerParams, SteerResult, StopAllSubagentsResult, StopSubagentParams,
    TurnFate, TurnReport, UnsteerParams, UnsteerResult, WorkerCapabilities,
};
use cadre_provider_ipc::rpc::RpcError;
use cadre_provider_ipc::sdk::{serve, Driver, Emitter};
use serde_json::Value;

/// Static metadata advertised by a native provider worker during handshake.
#[derive(Clone, Debug)]
pub struct WorkerDriverConfig {
    pub worker: Peer,
    pub capabilities: WorkerCapabilities,
    pub resume_formats: Vec<String>,
}

/// Apply the daemon's configured executable choices (`CADRE_*_PATH`) inside this worker process.
pub fn apply_configured_executables(configured: &BTreeMap<String, ConfiguredExecutableParam>) {
    for (env_var, choice) in configured {
        let mapped = match choice {
            ConfiguredExecutableParam::Search => ConfiguredExecutable::Search,
            ConfiguredExecutableParam::EnvVar => ConfiguredExecutable::Env,
            ConfiguredExecutableParam::Path(path) => ConfiguredExecutable::Path(path.clone()),
        };
        set_configured_executable(env_var, Some(mapped));
    }
}

fn to_spawn_options(params: &StartParams) -> SpawnOptions {
    let mcp_servers: BTreeMap<String, McpServerConfig> = params
        .mcp_servers
        .iter()
        .filter_map(|(name, raw)| {
            serde_json::from_value::<McpServerConfig>(raw.clone())
                .ok()
                .map(|cfg| (name.clone(), cfg))
        })
        .collect();
    let auto_allowed_tools = params
        .auto_allowed_tools
        .iter()
        .map(|(k, rule)| {
            (
                k.clone(),
                AutoAllow {
                    tools: rule.tools.clone(),
                    unless_args: rule.unless_args.clone(),
                },
            )
        })
        .collect();
    SpawnOptions {
        cwd: params.cwd.clone(),
        args: params.args.clone(),
        model: params.model.clone(),
        env: params.env.clone(),
        isolated_provider_account: params.isolated_provider_account,
        mcp_servers,
        permission_mode: params.permission_mode.clone(),
        bypass_approvals: params.bypass_approvals,
        cols: params.cols,
        rows: params.rows,
        daemon_tool_server: params.daemon_tool_server.clone(),
        skills_dir: params.skills_dir.as_ref().map(PathBuf::from),
        auto_allowed_tools,
        replaces_vendor_computer_use: params.replaces_vendor_computer_use,
    }
}

fn probe_adapter(adapter: &dyn AgentAdapter) -> ProbeResult {
    let (available, reason) = match adapter.probe() {
        None | Some(AdapterAvailability::Available) => (true, None),
        Some(AdapterAvailability::Unavailable { reason }) => (false, Some(reason)),
    };
    let (executable, executable_error) = match adapter.executable() {
        Some(Ok(path)) => (Some(path), None),
        Some(Err(err)) => (None, Some(err)),
        None => (None, None),
    };
    ProbeResult {
        available,
        reason,
        executable,
        executable_error,
    }
}

fn rpc_err(err: AdapterError) -> RpcError {
    match err {
        AdapterError::BadRequest(msg) => RpcError::invalid_params(msg),
        other => RpcError::internal(other.to_string()),
    }
}

/// Bridges an `AgentAdapter` factory onto `cadre_provider_ipc::sdk::Driver`.
pub struct AdapterDriver<F>
where
    F: Fn(Option<String>) -> Arc<dyn AgentAdapter> + Send + Sync + 'static,
{
    config: WorkerDriverConfig,
    factory: F,
    session: Mutex<Option<Arc<dyn AgentSession>>>,
}

impl<F> AdapterDriver<F>
where
    F: Fn(Option<String>) -> Arc<dyn AgentAdapter> + Send + Sync + 'static,
{
    #[must_use]
    pub fn new(config: WorkerDriverConfig, factory: F) -> Self {
        Self {
            config,
            factory,
            session: Mutex::new(None),
        }
    }

    fn current_session(&self) -> Result<Arc<dyn AgentSession>, RpcError> {
        self.session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| RpcError::new(p::code::SESSION_STATE, "no active session in worker"))
    }

    async fn launch_session(
        &self,
        params: StartParams,
        events: Emitter,
    ) -> Result<Option<String>, RpcError> {
        apply_configured_executables(&params.configured_executables);
        let adapter = (self.factory)(params.node_executable.clone());
        let opts = to_spawn_options(&params);
        let (boxed_session, mut stream) = adapter.start(opts).await.map_err(rpc_err)?;
        let session: Arc<dyn AgentSession> = Arc::from(boxed_session);
        *self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::clone(&session));

        let initial_vendor_id = session.vendor_session_id();
        if let Some(id) = &initial_vendor_id {
            let _ = events
                .emit_state(SessionStateParams {
                    vendor_session_id: Some(id.clone()),
                    ..SessionStateParams::default()
                })
                .await;
        }

        // Observe OS child exit asynchronously when the driver supports `wait_for_exit`.
        if self.config.capabilities.wait_for_exit.supported {
            let exit_session = Arc::clone(&session);
            let exit_events = events.clone();
            tokio::spawn(async move {
                match exit_session.wait_for_exit().await {
                    Ok(()) => {
                        let _ = exit_events.emit_vendor_exited(true, None).await;
                    }
                    Err(err) => {
                        let _ = exit_events
                            .emit_vendor_exited(false, Some(err.to_string()))
                            .await;
                    }
                }
            });
        }

        // Pump normalized events and side-band state updates (vendor_session_id, commands,
        // per-request session-scoped approvals, harvested models) to the host.
        let pump_session = Arc::clone(&session);
        let pump_adapter = Arc::clone(&adapter);
        tokio::spawn(async move {
            let mut last_vendor_id = initial_vendor_id;
            let mut last_commands_rev: u64 = 0;
            let mut last_models_wire: Option<Vec<Value>> = None;
            let mut scoped_requests: HashSet<String> = HashSet::new();
            let mut has_per_request_scopes = false;

            let flush_sideband =
                |pump_session: &Arc<dyn AgentSession>,
                 pump_adapter: &Arc<dyn AgentAdapter>,
                 last_vendor_id: &mut Option<String>,
                 last_commands_rev: &mut u64,
                 last_models_wire: &mut Option<Vec<Value>>| {
                    let mut vendor_update = None;
                    let now_vendor_id = pump_session.vendor_session_id();
                    if now_vendor_id != *last_vendor_id {
                        last_vendor_id.clone_from(&now_vendor_id);
                        vendor_update = now_vendor_id;
                    }

                    let mut commands_update = None;
                    let rev = pump_session.vendor_commands_revision();
                    if rev != *last_commands_rev {
                        let (commands, snapshot_rev) = pump_session.vendor_commands_snapshot();
                        *last_commands_rev = snapshot_rev;
                        commands_update = Some(
                            commands
                                .into_iter()
                                .filter_map(|cmd| serde_json::to_value(cmd).ok())
                                .collect::<Vec<Value>>(),
                        );
                    }

                    let mut models_update = None;
                    let models = pump_adapter.models();
                    if !models.is_empty() {
                        let wire_models: Vec<Value> = models
                            .into_iter()
                            .filter_map(|m| serde_json::to_value(m).ok())
                            .collect();
                        if last_models_wire.as_ref() != Some(&wire_models) {
                            if let Some(Ok(executable)) = pump_adapter.executable() {
                                *last_models_wire = Some(wire_models.clone());
                                let harvest = pump_adapter
                                    .harvest()
                                    .and_then(|h| serde_json::to_value(h).ok());
                                models_update = Some((executable, wire_models, harvest));
                            }
                        }
                    }

                    (vendor_update, commands_update, models_update)
                };

            while let Some(event) = stream.recv().await {
                // Before emitting a permission request, report whether this specific request
                // supports `scope: session` (required for ACP/Gemini).
                if event.kind == EventKind::PermissionRequest {
                    if let Some(request_id) = event.data.get("requestId").and_then(Value::as_str) {
                        let supports_session = pump_session
                            .supports(SessionCapability::SessionScopedApprovals { request_id });
                        if supports_session {
                            scoped_requests.insert(request_id.to_owned());
                        } else {
                            scoped_requests.remove(request_id);
                        }
                        has_per_request_scopes = true;
                        let ids: Vec<String> = scoped_requests.iter().cloned().collect();
                        let _ = events
                            .emit_state(SessionStateParams {
                                session_scoped_request_ids: Some(ids),
                                ..SessionStateParams::default()
                            })
                            .await;
                    }
                }

                let (vendor_update, commands_update, models_update) = flush_sideband(
                    &pump_session,
                    &pump_adapter,
                    &mut last_vendor_id,
                    &mut last_commands_rev,
                    &mut last_models_wire,
                );
                if let Some(id) = vendor_update {
                    let _ = events
                        .emit_state(SessionStateParams {
                            vendor_session_id: Some(id),
                            ..SessionStateParams::default()
                        })
                        .await;
                }
                if let Some(wire_cmds) = commands_update {
                    let _ = events.emit_commands(wire_cmds).await;
                }
                if let Some((executable, wire_models, harvest)) = models_update {
                    let _ = events.emit_models(executable, wire_models, harvest).await;
                }

                if events
                    .emit_at(event.kind, event.data, event.occurred_at)
                    .await
                    .is_err()
                {
                    break;
                }
            }

            // Flush any final vendor session id, commands, or models learned right before EOF.
            let (vendor_update, commands_update, models_update) = flush_sideband(
                &pump_session,
                &pump_adapter,
                &mut last_vendor_id,
                &mut last_commands_rev,
                &mut last_models_wire,
            );
            if let Some(id) = vendor_update {
                let _ = events
                    .emit_state(SessionStateParams {
                        vendor_session_id: Some(id),
                        ..SessionStateParams::default()
                    })
                    .await;
            }
            if let Some(wire_cmds) = commands_update {
                let _ = events.emit_commands(wire_cmds).await;
            }
            if let Some((executable, wire_models, harvest)) = models_update {
                let _ = events.emit_models(executable, wire_models, harvest).await;
            }
            if has_per_request_scopes && !scoped_requests.is_empty() {
                let _ = events
                    .emit_state(SessionStateParams {
                        session_scoped_request_ids: Some(Vec::new()),
                        ..SessionStateParams::default()
                    })
                    .await;
            }
            let _ = events.emit_ended().await;
        });

        Ok(session.vendor_session_id())
    }
}

#[async_trait]
impl<F> Driver for AdapterDriver<F>
where
    F: Fn(Option<String>) -> Arc<dyn AgentAdapter> + Send + Sync + 'static,
{
    fn worker(&self) -> Peer {
        self.config.worker.clone()
    }

    fn capabilities(&self) -> WorkerCapabilities {
        self.config.capabilities.clone()
    }

    fn resume_formats(&self) -> Vec<String> {
        self.config.resume_formats.clone()
    }

    async fn probe(&self, params: ProbeParams) -> Result<ProbeResult, RpcError> {
        apply_configured_executables(&params.configured_executables);
        let adapter = (self.factory)(params.node_executable);
        Ok(probe_adapter(adapter.as_ref()))
    }

    async fn refresh_models(&self, params: ProbeParams) -> Result<RefreshModelsResult, RpcError> {
        apply_configured_executables(&params.configured_executables);
        let adapter = (self.factory)(params.node_executable);
        let outcome = adapter.refresh_models().await;
        let executable = adapter.executable().and_then(Result::ok);
        let models: Vec<Value> = adapter
            .models()
            .into_iter()
            .filter_map(|m| serde_json::to_value(m).ok())
            .collect();
        let harvest = adapter.harvest().and_then(|h| serde_json::to_value(h).ok());
        Ok(RefreshModelsResult {
            outcome: serde_json::to_value(outcome).unwrap_or(Value::String("vendor-error".into())),
            executable,
            models,
            harvest,
        })
    }

    async fn start(&self, params: StartParams, events: Emitter) -> Result<StartResult, RpcError> {
        let _ = self.launch_session(params, events).await?;
        Ok(StartResult::default())
    }

    async fn resume(
        &self,
        mut params: ResumeParams,
        events: Emitter,
    ) -> Result<ResumeResult, RpcError> {
        params
            .start
            .args
            .insert("resume".into(), Value::String(params.resume.token.clone()));
        let _ = self.launch_session(params.start, events).await?;
        Ok(ResumeResult {
            resume_handle: Some(params.resume),
            in_flight_turn: params.in_flight_turn.map(|turn_id| TurnReport {
                turn_id,
                fate: TurnFate::Unknown,
            }),
        })
    }

    async fn send(&self, params: SendParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session.send(&params.text).await.map_err(rpc_err)
    }

    async fn send_pngs(&self, params: SendPngsParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        let mut decoded = Vec::with_capacity(params.images.len());
        for b64 in &params.images {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|err| RpcError::invalid_params(format!("invalid base64 PNG: {err}")))?;
            decoded.push(bytes);
        }
        let slices: Vec<&[u8]> = decoded.iter().map(Vec::as_slice).collect();
        session
            .send_pngs(&params.text, &slices)
            .await
            .map_err(rpc_err)
    }

    async fn stop(&self) -> Result<(), RpcError> {
        let session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(session) = session {
            session.stop().await.map_err(rpc_err)?;
        }
        Ok(())
    }

    async fn interrupt(&self) -> Result<p::InterruptResult, RpcError> {
        let session = self.current_session()?;
        let outcome = session.interrupt().await.map_err(rpc_err)?;
        Ok(p::InterruptResult {
            outcome: match outcome {
                InterruptOutcome::Confirmed => p::InterruptOutcome::Confirmed,
                InterruptOutcome::AlreadyIdle => p::InterruptOutcome::AlreadyIdle,
            },
        })
    }

    async fn respond_permission(&self, params: RespondPermissionParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        let scope = match params.scope {
            p::ApprovalScope::Once => ApprovalScope::Once,
            p::ApprovalScope::Session => ApprovalScope::Session,
        };
        let decider = params.by.map(|d| ApprovalDecider {
            user_id: d.user_id,
            name: d.name,
        });
        session
            .respond_permission(&params.request_id, params.allow, scope, decider.as_ref())
            .await
            .map_err(rpc_err)
    }

    async fn answer_question(&self, params: AnswerQuestionParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        let items: Vec<(String, Vec<&str>, Option<&str>)> = params
            .answers
            .iter()
            .map(|a| {
                (
                    a.question_id.clone(),
                    a.option_ids.iter().map(String::as_str).collect(),
                    a.other.as_deref(),
                )
            })
            .collect();
        let answers: Vec<AdapterAnswerItem<'_>> = items
            .iter()
            .map(|(qid, opts, other)| AdapterAnswerItem {
                question_id: qid.as_str(),
                option_ids: opts.as_slice(),
                other: *other,
            })
            .collect();
        let answer = QuestionAnswer {
            answered: params.answered,
            answers: &answers,
            notes: params.notes.as_deref(),
        };
        session
            .answer_question(&params.request_id, &answer)
            .await
            .map_err(rpc_err)
    }

    async fn set_model(&self, params: SetModelParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session.set_model(&params.model).await.map_err(rpc_err)
    }

    async fn set_permission_mode(&self, params: SetPermissionModeParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session
            .set_permission_mode(&params.mode)
            .await
            .map_err(rpc_err)
    }

    async fn set_approvals_bypassed(
        &self,
        params: SetApprovalsBypassedParams,
    ) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session
            .set_approvals_bypassed(params.bypassed)
            .await
            .map_err(rpc_err)
    }

    async fn set_effort(&self, params: SetEffortParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session.set_effort(&params.effort).await.map_err(rpc_err)
    }

    async fn steer(&self, params: SteerParams) -> Result<SteerResult, RpcError> {
        let session = self.current_session()?;
        let outcome = session
            .steer(&params.steer_id, &params.text)
            .await
            .map_err(rpc_err)?;
        Ok(SteerResult {
            outcome: match outcome {
                SteerOutcome::Delivered => p::SteerOutcome::Delivered,
                SteerOutcome::Pending => p::SteerOutcome::Pending,
                SteerOutcome::NoTurn => p::SteerOutcome::NoTurn,
            },
        })
    }

    async fn unsteer(&self, params: UnsteerParams) -> Result<UnsteerResult, RpcError> {
        let session = self.current_session()?;
        let withdrawn = session.unsteer(&params.steer_id).await.map_err(rpc_err)?;
        Ok(UnsteerResult { withdrawn })
    }

    async fn compact(&self) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session.compact().await.map_err(rpc_err)
    }

    async fn read_quota(&self) -> Result<Value, RpcError> {
        let session = self.current_session()?;
        let quota = session.read_quota().await.map_err(rpc_err)?;
        serde_json::to_value(quota).map_err(|err| RpcError::internal(err.to_string()))
    }

    async fn refresh_mcp(&self) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session.refresh_mcp().await.map_err(rpc_err)
    }

    async fn stop_subagent(&self, params: StopSubagentParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session
            .stop_subagent(&params.agent_id)
            .await
            .map_err(rpc_err)
    }

    async fn stop_all_subagents(&self) -> Result<StopAllSubagentsResult, RpcError> {
        let session = self.current_session()?;
        let stopped = session.stop_all_subagents().await.map_err(rpc_err)?;
        Ok(StopAllSubagentsResult { stopped })
    }

    async fn background_subagent(&self, params: BackgroundSubagentParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session
            .background_subagent(&params.tool_call_id)
            .await
            .map_err(rpc_err)
    }

    async fn send_subagent_input(&self, params: SendSubagentInputParams) -> Result<(), RpcError> {
        let session = self.current_session()?;
        session
            .send_subagent_input(&params.agent_id, &params.text)
            .await
            .map_err(rpc_err)
    }
}

/// Entry point for a native provider worker executable.
///
/// Handles `--probe-json` synchronously (for `AgentAdapter::probe` / `executable` without nested
/// async runtimes) and otherwise serves `cadre-provider-ipc` over stdin/stdout.
///
/// # Errors
///
/// I/O errors reading stdin or writing stdout.
pub async fn run_worker<F>(config: WorkerDriverConfig, factory: F) -> std::io::Result<()>
where
    F: Fn(Option<String>) -> Arc<dyn AgentAdapter> + Send + Sync + 'static,
{
    if std::env::args().any(|arg| arg == "--probe-json") {
        let mut input = Vec::new();
        std::io::stdin().read_to_end(&mut input)?;
        let params: ProbeParams = if input.is_empty() {
            ProbeParams::default()
        } else {
            serde_json::from_slice(&input)
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?
        };
        apply_configured_executables(&params.configured_executables);
        let adapter = factory(params.node_executable);
        let result = probe_adapter(adapter.as_ref());
        let bytes = serde_json::to_vec(&result)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(&bytes)?;
        stdout.flush()?;
        return Ok(());
    }

    serve(AdapterDriver::new(config, factory)).await
}
