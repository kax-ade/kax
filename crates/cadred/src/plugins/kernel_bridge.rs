//! Domain-agnostic kernel services bridged from `cadred` onto the microkernel [`ServiceBus`].
//!
//! Every extracted native or Node plugin accesses kernel capabilities strictly through these
//! `inject`-gated services rather than compiling inside `cadred`:
//! - `cadre.history` — read-only bounded session transcript events for the caller's own session
//! - `cadre.sessions` — workspace-confined session summaries & cancellation
//! - `cadre.peer` — owner-authorized signed cross-machine peer RPC & machine roster
//! - `cadre.credentials` — local-owner scoped credential lookup for explicitly permitted plugins
//! - `cadre.settings` — per-plugin isolated persisted settings reader

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use cadre_daemon::SessionManager;
use cadre_plugin_host::{BusCall, BusError, BusResponse, ServiceHandler};
use cadre_protocol::generated::Vendor;
use serde_json::{json, Value};

use crate::history::HistoryService;
use crate::peer::{PeerCalls, PeerRequest, DEFAULT_TIMEOUT};
use crate::providers::ProvidersStore;

fn is_owner(call: &BusCall) -> bool {
    matches!(call.caller.role.as_deref(), Some("owner"))
        || (!call.caller.is_relay && call.caller.role.is_none())
}

fn path_within_workspace(candidate: &str, workspace: &str) -> bool {
    if workspace.is_empty() || candidate.is_empty() {
        return false;
    }
    let Ok(root) = std::fs::canonicalize(Path::new(workspace)) else {
        return false;
    };
    let Ok(target) = std::fs::canonicalize(Path::new(candidate)) else {
        return false;
    };
    target.starts_with(&root)
}

/// Kernel `cadre.history` service: read-only session event provenance bound to the active call's
/// authorized session id.
pub struct KernelHistoryService {
    history: Arc<OnceLock<Arc<HistoryService>>>,
}

impl KernelHistoryService {
    #[must_use]
    pub fn new(history: Arc<OnceLock<Arc<HistoryService>>>) -> Self {
        Self { history }
    }
}

#[async_trait]
impl ServiceHandler for KernelHistoryService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        match call.method.as_str() {
            "session.events" => {
                let Some(caller_session) = call.caller.session_id.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.history.session.events requires a session-scoped call",
                    ));
                };
                if let Some(requested) = call.params.get("sessionId").and_then(Value::as_str) {
                    if requested != caller_session {
                        return Err(BusError::forbidden(
                            "cadre.history may only read the active call's own session",
                        ));
                    }
                }
                let Some(history) = self.history.get() else {
                    return Ok(BusResponse::json(json!({
                        "available": false,
                        "complete": false,
                        "events": [],
                    })));
                };
                match history.session_events(caller_session).await {
                    Some((events, complete)) => Ok(BusResponse::json(json!({
                        "available": true,
                        "complete": complete,
                        "events": events,
                    }))),
                    None => Ok(BusResponse::json(json!({
                        "available": false,
                        "complete": false,
                        "events": [],
                    }))),
                }
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.history has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.sessions` service: workspace-confined session inspection and cancellation.
pub struct KernelSessionsService {
    manager: SessionManager,
}

impl KernelSessionsService {
    #[must_use]
    pub fn new(manager: SessionManager) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl ServiceHandler for KernelSessionsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if call.caller.is_relay && call.caller.role.is_none() {
            return Err(BusError::forbidden(
                "cadre.sessions requires an authenticated caller",
            ));
        }
        match call.method.as_str() {
            "list" => {
                let summaries: Vec<_> = self
                    .manager
                    .list_session_summaries()
                    .into_iter()
                    .filter(|s| path_within_workspace(&s.cwd, &call.workspace))
                    .collect();
                Ok(BusResponse::json(json!({ "sessions": summaries })))
            }
            "get" => {
                let session_id = call
                    .params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `sessionId`"))?;
                let found = self
                    .manager
                    .list_session_summaries()
                    .into_iter()
                    .find(|s| s.session_id == session_id);
                match found {
                    Some(summary) if path_within_workspace(&summary.cwd, &call.workspace) => {
                        Ok(BusResponse::json(json!({ "session": summary })))
                    }
                    Some(_) => Err(BusError::forbidden(
                        "requested session is outside the authorized workspace",
                    )),
                    None => Ok(BusResponse::json(json!({ "session": null }))),
                }
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.sessions has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.peer` service: owner-authorized cross-machine peer roster and signed RPC.
pub struct KernelPeerService {
    peer: Arc<OnceLock<Arc<dyn PeerCalls>>>,
    machine_id: Arc<OnceLock<String>>,
}

impl KernelPeerService {
    #[must_use]
    pub fn new(peer: Arc<OnceLock<Arc<dyn PeerCalls>>>, machine_id: Arc<OnceLock<String>>) -> Self {
        Self { peer, machine_id }
    }
}

#[async_trait]
impl ServiceHandler for KernelPeerService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        match call.method.as_str() {
            "machine_id" => Ok(BusResponse::json(json!({
                "machineId": self.machine_id.get().cloned(),
            }))),
            "machines" => {
                if !is_owner(&call) {
                    return Err(BusError::forbidden(
                        "cadre.peer.machines is restricted to the machine owner",
                    ));
                }
                let Some(peer) = self.peer.get() else {
                    return Err(BusError::unavailable("peer bridge is not configured"));
                };
                let machines = peer
                    .machines()
                    .await
                    .map_err(|err| BusError::new("PEER_UNAVAILABLE", format!("{err:?}")))?;
                Ok(BusResponse::json(json!({ "machines": machines })))
            }
            "call" => {
                if !is_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.peer.call requires owner write authority",
                    ));
                }
                let Some(peer) = self.peer.get() else {
                    return Err(BusError::unavailable("peer bridge is not configured"));
                };
                let machine_id = call
                    .params
                    .get("machineId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `machineId`"))?
                    .to_owned();
                if self
                    .machine_id
                    .get()
                    .is_some_and(|local| local == &machine_id)
                {
                    return Err(BusError::new(
                        "SELF_CALL",
                        "target machine is this machine; use local tools instead",
                    ));
                }
                let plugin_id = call
                    .params
                    .get("pluginId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `pluginId`"))?
                    .to_owned();
                let contribution_id = call
                    .params
                    .get("contributionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `contributionId`"))?
                    .to_owned();
                let method = call
                    .params
                    .get("method")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `method`"))?
                    .to_owned();
                let workspace_path = call
                    .params
                    .get("workspacePath")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let params = call
                    .params
                    .get("params")
                    .cloned()
                    .unwrap_or(Value::Object(serde_json::Map::new()));
                let timeout = call
                    .params
                    .get("timeoutMs")
                    .and_then(Value::as_u64)
                    .map(Duration::from_millis)
                    .map(|d| d.min(Duration::from_secs(300)))
                    .unwrap_or(DEFAULT_TIMEOUT);
                let reply = peer
                    .call(PeerRequest {
                        machine_id,
                        workspace_path,
                        plugin_id,
                        contribution_id,
                        method,
                        params,
                        timeout,
                    })
                    .await
                    .map_err(|err| BusError::new("PEER_CALL_FAILED", format!("{err:?}")))?;
                Ok(BusResponse::json(reply))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.peer has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.credentials` service: local-owner scoped access to configured provider env or
/// plugin's own secrets.
pub struct KernelCredentialsService {
    state_dir: PathBuf,
    providers: Arc<OnceLock<Arc<ProvidersStore>>>,
}

impl KernelCredentialsService {
    #[must_use]
    pub fn new(state_dir: PathBuf, providers: Arc<OnceLock<Arc<ProvidersStore>>>) -> Self {
        Self {
            state_dir,
            providers,
        }
    }
}

#[async_trait]
impl ServiceHandler for KernelCredentialsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if call.caller.is_relay || !is_owner(&call) {
            return Err(BusError::forbidden(
                "cadre.credentials is restricted to the local machine owner",
            ));
        }
        match call.method.as_str() {
            "plugin.secrets" => {
                let Some(plugin_id) = call.caller_plugin.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.credentials.plugin.secrets requires a plugin caller",
                    ));
                };
                let secrets = crate::paths::read_plugin_secrets(&self.state_dir, plugin_id);
                Ok(BusResponse::json(json!({ "secrets": secrets })))
            }
            "provider.env" => {
                let vendor = match call.params.get("vendor").and_then(Value::as_str) {
                    Some("claude") => Vendor::Claude,
                    Some("codex") => Vendor::Codex,
                    Some("gemini") => Vendor::Gemini,
                    _ => {
                        return Err(BusError::new(
                            "INVALID_PARAMS",
                            "vendor must be one of `claude`, `codex`, `gemini`",
                        ));
                    }
                };
                let env = self
                    .providers
                    .get()
                    .map(|store| store.session_env(vendor))
                    .unwrap_or_default();
                Ok(BusResponse::json(json!({ "env": env })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.credentials has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.settings` service: read the calling plugin's own persisted settings.
pub struct KernelSettingsService {
    state_dir: PathBuf,
}

impl KernelSettingsService {
    #[must_use]
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }
}

#[async_trait]
impl ServiceHandler for KernelSettingsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        match call.method.as_str() {
            "read" => {
                let Some(plugin_id) = call.caller_plugin.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.settings.read requires a plugin caller",
                    ));
                };
                let config = crate::paths::read_plugin_config(&self.state_dir, plugin_id);
                Ok(BusResponse::json(Value::Object(config)))
            }
            "write" => {
                if !is_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.settings.write requires owner write authority",
                    ));
                }
                let Some(plugin_id) = call.caller_plugin.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.settings.write requires a plugin caller",
                    ));
                };
                let updates = call
                    .params
                    .get("values")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        BusError::new(
                            "INVALID_PARAMS",
                            "missing object `values` for settings write",
                        )
                    })?;
                let mut pairs = std::collections::BTreeMap::new();
                for (key, value) in updates {
                    let Some(val) = value.as_str() else {
                        return Err(BusError::new(
                            "INVALID_PARAMS",
                            format!("setting `{key}` must be a string"),
                        ));
                    };
                    pairs.insert(key.clone(), val.to_owned());
                }
                crate::paths::write_plugin_config(&self.state_dir, plugin_id, &pairs)
                    .map_err(|err| BusError::new("SETTINGS_WRITE_FAILED", err.to_string()))?;
                let config = crate::paths::read_plugin_config(&self.state_dir, plugin_id);
                Ok(BusResponse::json(Value::Object(config)))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.settings has no method `{other}`"),
            )),
        }
    }
}
