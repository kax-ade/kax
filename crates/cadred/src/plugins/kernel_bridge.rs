//! Domain-agnostic kernel services bridged from `cadred` onto the microkernel [`ServiceBus`].
//!
//! Every extracted native or Node plugin accesses kernel capabilities strictly through these
//! `inject`-gated services rather than compiling inside `cadred`:
//! - `cadre.history` — read-only bounded session transcript events for the caller's own session
//! - `cadre.sessions` — workspace-confined session summaries, owner worktree leases, stop & input binding
//! - `cadre.peer` — owner-authorized signed cross-machine peer RPC & machine roster
//! - `cadre.credentials` — local-owner scoped credential & secret access for permitted plugins
//! - `cadre.settings` — per-plugin isolated persisted settings reader/writer
//! - `cadre.runtime` — managed Node runtime resolution
//! - `cadre.authz` — kernel-verified session-root and retained-root authorization rechecks
//! - `cadre.inference` — isolated tool-free ephemeral turns & advertised model capabilities

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use cadre_daemon::{AdapterRegistry, ApprovalScope, Decision, SessionManager, SpawnOptions};
use cadre_fs::{FsAccess, FsRequester};
use cadre_plugin_host::{BusCall, BusError, BusResponse, ServiceHandler};
use cadre_protocol::generated::{EventKind, Vendor};
use futures::StreamExt as _;
use serde_json::{json, Value};
use tokio::sync::OwnedRwLockWriteGuard;

use crate::asset_studio::StudioAuthorizer;
use crate::history::HistoryService;
use crate::models::AdvertisedModels;
use crate::node_runtime::NodeRuntimeStore;
use crate::peer::{PeerCalls, PeerRequest, DEFAULT_TIMEOUT};
use crate::providers::ProvidersStore;

const MAX_WORKTREE_LEASES: usize = 64;
const WORKTREE_LEASE_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_EPHEMERAL_TIMEOUT: Duration = Duration::from_secs(180);
const DEFAULT_EPHEMERAL_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_EPHEMERAL_PNGS: usize = 4;
const MAX_EPHEMERAL_PNG_BYTES: usize = 10 * 1024 * 1024;
const MAX_EPHEMERAL_REPLY_BYTES: usize = 512 * 1024;

fn is_owner(call: &BusCall) -> bool {
    matches!(call.caller.role.as_deref(), Some("owner"))
        || (!call.caller.is_relay && call.caller.role.is_none())
}

fn is_local_owner(call: &BusCall) -> bool {
    !call.caller.is_relay && is_owner(call)
}

fn is_authenticated_caller(call: &BusCall) -> bool {
    if !call.caller.is_relay {
        return true;
    }
    matches!(
        call.caller.role.as_deref(),
        Some("owner" | "collaborator" | "observer")
    )
}

fn is_valid_profile_name(profile: &str) -> bool {
    !profile.is_empty()
        && profile.len() <= 128
        && profile
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse_vendor(raw: Option<&str>) -> Result<Vendor, BusError> {
    match raw {
        Some("claude") => Ok(Vendor::Claude),
        Some("codex") => Ok(Vendor::Codex),
        Some("gemini") => Ok(Vendor::Gemini),
        _ => Err(BusError::new(
            "INVALID_PARAMS",
            "vendor must be one of `claude`, `codex`, `gemini`",
        )),
    }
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

struct WorktreeLease {
    owner_plugin: String,
    expires_at: Instant,
    _guard: OwnedRwLockWriteGuard<()>,
}

/// Kernel `cadre.sessions` service: workspace-confined session inspection, owner worktree leases,
/// checked stops, and native input-binding provenance lookups.
pub struct KernelSessionsService {
    manager: SessionManager,
    config_dir: Arc<OnceLock<PathBuf>>,
    leases: Mutex<HashMap<String, WorktreeLease>>,
}

impl KernelSessionsService {
    #[must_use]
    pub fn new(manager: SessionManager, config_dir: Arc<OnceLock<PathBuf>>) -> Self {
        Self {
            manager,
            config_dir,
            leases: Mutex::new(HashMap::new()),
        }
    }

    /// Release all worktree leases held by `plugin_id` (e.g. when that plugin stops or crashes).
    pub fn release_plugin_leases(&self, plugin_id: &str) {
        let mut leases = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        leases.retain(|_, lease| lease.owner_plugin != plugin_id);
    }

    fn path_allowed_for_worktree_lock(&self, candidate: &str, workspace: &str) -> bool {
        if path_within_workspace(candidate, workspace) {
            return true;
        }
        let Some(cfg) = self.config_dir.get() else {
            return false;
        };
        let Ok(target) = std::fs::canonicalize(Path::new(candidate)) else {
            return false;
        };
        for managed in ["project-coordinator", "build-worktrees"] {
            if let Ok(root) = std::fs::canonicalize(cfg.join(managed)) {
                if target.starts_with(&root) {
                    return true;
                }
            }
        }
        false
    }
}

#[async_trait]
impl ServiceHandler for KernelSessionsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if !is_authenticated_caller(&call) {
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
            "list_all" => {
                if !is_local_owner(&call) {
                    return Err(BusError::forbidden(
                        "cadre.sessions.list_all is restricted to the local machine owner",
                    ));
                }
                let summaries = self.manager.list_session_summaries();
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
            "worktree.lock" => {
                if !is_local_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.sessions.worktree.lock requires local owner write authority",
                    ));
                }
                let Some(owner_plugin) = call.caller_plugin.clone() else {
                    return Err(BusError::forbidden(
                        "cadre.sessions.worktree.lock requires a plugin caller",
                    ));
                };
                let path = call
                    .params
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `path`"))?;
                if !self.path_allowed_for_worktree_lock(path, &call.workspace) {
                    return Err(BusError::forbidden(
                        "worktree.lock target must stay within the authorized workspace or managed worktree root",
                    ));
                }
                let canonical = std::fs::canonicalize(Path::new(path))
                    .map_err(|err| BusError::new("INVALID_PATH", err.to_string()))?;
                let now = Instant::now();
                {
                    let mut leases = self
                        .leases
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    leases.retain(|_, lease| lease.expires_at > now);
                    if leases.len() >= MAX_WORKTREE_LEASES {
                        return Err(BusError::new(
                            "WORKTREE_LEASE_LIMIT",
                            "too many concurrent worktree locks are held",
                        ));
                    }
                }
                let guard = self
                    .manager
                    .exclusive_worktree(&canonical)
                    .await
                    .map_err(|msg| BusError::new("WORKTREE_BUSY", msg))?;
                let lease_id = uuid::Uuid::new_v4().to_string();
                let mut leases = self
                    .leases
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let after = Instant::now();
                leases.retain(|_, lease| lease.expires_at > after);
                if leases.len() >= MAX_WORKTREE_LEASES {
                    drop(guard);
                    return Err(BusError::new(
                        "WORKTREE_LEASE_LIMIT",
                        "too many concurrent worktree locks are held",
                    ));
                }
                leases.insert(
                    lease_id.clone(),
                    WorktreeLease {
                        owner_plugin,
                        expires_at: after + WORKTREE_LEASE_TTL,
                        _guard: guard,
                    },
                );
                Ok(BusResponse::json(json!({ "leaseId": lease_id })))
            }
            "worktree.unlock" => {
                if !is_local_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.sessions.worktree.unlock requires local owner write authority",
                    ));
                }
                let Some(owner_plugin) = call.caller_plugin.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.sessions.worktree.unlock requires a plugin caller",
                    ));
                };
                let lease_id = call
                    .params
                    .get("leaseId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `leaseId`"))?;
                let mut leases = self
                    .leases
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let released = match leases.get(lease_id) {
                    Some(lease) if lease.owner_plugin == owner_plugin => {
                        leases.remove(lease_id);
                        true
                    }
                    Some(_) => {
                        return Err(BusError::forbidden(
                            "cannot unlock a worktree lease owned by another plugin",
                        ));
                    }
                    None => false,
                };
                Ok(BusResponse::json(json!({ "released": released })))
            }
            "stop_checked" => {
                if !is_local_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.sessions.stop_checked requires local owner write authority",
                    ));
                }
                let session_id = call
                    .params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `sessionId`"))?;
                self.manager
                    .stop_checked(session_id)
                    .await
                    .map_err(|msg| BusError::new("STOP_FAILED", msg))?;
                Ok(BusResponse::json(json!({ "stopped": true })))
            }
            "input.binding" => {
                if !is_local_owner(&call) {
                    return Err(BusError::forbidden(
                        "cadre.sessions.input.binding is restricted to the local machine owner",
                    ));
                }
                let session_id = call
                    .params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `sessionId`"))?;
                let binding = self.manager.native_input_binding(session_id).map(|b| {
                    json!({
                        "session": b.session,
                        "epoch": b.epoch,
                    })
                });
                Ok(BusResponse::json(json!({ "binding": binding })))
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

/// Kernel `cadre.credentials` service: local-owner scoped access to configured provider env,
/// provider credentials/versions, and the calling plugin's own secrets.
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
        if !is_local_owner(&call) {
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
            "plugin.secrets.write" => {
                if !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.credentials.plugin.secrets.write requires write authority",
                    ));
                }
                let Some(plugin_id) = call.caller_plugin.as_deref() else {
                    return Err(BusError::forbidden(
                        "cadre.credentials.plugin.secrets.write requires a plugin caller",
                    ));
                };
                let updates = call
                    .params
                    .get("values")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        BusError::new("INVALID_PARAMS", "missing object `values` for secret write")
                    })?;
                let mut pairs = BTreeMap::new();
                for (key, value) in updates {
                    match value {
                        Value::String(val) => {
                            pairs.insert(key.clone(), Some(val.clone()));
                        }
                        Value::Null => {
                            pairs.insert(key.clone(), None);
                        }
                        _ => {
                            return Err(BusError::new(
                                "INVALID_PARAMS",
                                format!("secret `{key}` must be a string or null"),
                            ));
                        }
                    }
                }
                crate::paths::write_plugin_secrets(&self.state_dir, plugin_id, &pairs)
                    .map_err(|err| BusError::new("SECRETS_WRITE_FAILED", err.to_string()))?;
                Ok(BusResponse::json(json!({ "updated": true })))
            }
            "provider.env" => {
                let vendor = parse_vendor(call.params.get("vendor").and_then(Value::as_str))?;
                let env = self
                    .providers
                    .get()
                    .map(|store| store.session_env(vendor))
                    .unwrap_or_default();
                Ok(BusResponse::json(json!({ "env": env })))
            }
            "provider.credential" => {
                if call.caller_plugin.is_none() {
                    return Err(BusError::forbidden(
                        "cadre.credentials.provider.credential requires an authorized plugin caller",
                    ));
                }
                let profile = call
                    .params
                    .get("profile")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_profile_name(s))
                    .ok_or_else(|| {
                        BusError::new("INVALID_PARAMS", "missing or invalid `profile`")
                    })?;
                let value = self
                    .providers
                    .get()
                    .and_then(|store| store.active_credential(profile));
                Ok(BusResponse::json(json!({ "value": value })))
            }
            "provider.version" => {
                let vendor = parse_vendor(call.params.get("vendor").and_then(Value::as_str))?;
                let version = self.providers.get().map(|store| store.version(vendor));
                Ok(BusResponse::json(json!({ "version": version })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.credentials has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.settings` service: read or write the calling plugin's own persisted settings.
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
                let mut pairs = BTreeMap::new();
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

/// Kernel `cadre.runtime` service: exposes managed runtime resolution (e.g. Node executable path)
/// to extracted native plugins that supervise helper Node scripts.
pub struct KernelRuntimeService {
    node: Arc<OnceLock<Arc<NodeRuntimeStore>>>,
}

impl KernelRuntimeService {
    #[must_use]
    pub fn new(node: Arc<OnceLock<Arc<NodeRuntimeStore>>>) -> Self {
        Self { node }
    }
}

#[async_trait]
impl ServiceHandler for KernelRuntimeService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if !is_authenticated_caller(&call) {
            return Err(BusError::forbidden(
                "cadre.runtime requires an authenticated caller",
            ));
        }
        match call.method.as_str() {
            "node.resolve" => {
                let Some(store) = self.node.get() else {
                    return Ok(BusResponse::json(json!({ "node": null })));
                };
                let res = store.resolve();
                let node = res.node.map(|located| {
                    json!({
                        "path": located.path.to_string_lossy(),
                        "version": located.version,
                        "source": serde_json::to_value(located.source).unwrap_or(Value::Null),
                    })
                });
                Ok(BusResponse::json(json!({ "node": node })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.runtime has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.authz` service: re-verifies session-root and retained-root custody using the
/// kernel's authenticated [`StudioAuthorizer`] without exposing internal daemon structures.
pub struct KernelAuthzService {
    authorizer: Arc<OnceLock<StudioAuthorizer>>,
}

impl KernelAuthzService {
    #[must_use]
    pub fn new(authorizer: Arc<OnceLock<StudioAuthorizer>>) -> Self {
        Self { authorizer }
    }
}

#[async_trait]
impl ServiceHandler for KernelAuthzService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if !is_local_owner(&call) {
            return Err(BusError::forbidden(
                "cadre.authz is restricted to the local machine owner",
            ));
        }
        let Some(authorizer) = self.authorizer.get() else {
            return Err(BusError::unavailable("kernel authorizer is not configured"));
        };
        let conn_id = call
            .caller
            .connection_id
            .clone()
            .unwrap_or_else(|| "local".to_owned());
        let requester = FsRequester::local(conn_id);
        match call.method.as_str() {
            "check_session_root" => {
                let session_id = call
                    .params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .or(call.caller.session_id.as_deref())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `sessionId`"))?;
                let root = call
                    .params
                    .get("root")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `root`"))?;
                authorizer
                    .check_session_root(session_id, &requester, root)
                    .map_err(|err| BusError::new(err.code, err.message))?;
                Ok(BusResponse::json(json!({ "ok": true })))
            }
            "resolve_retained_root" => {
                let root = call
                    .params
                    .get("root")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `root`"))?;
                let write = call
                    .params
                    .get("write")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if write && !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.authz.resolve_retained_root(write=true) requires write authority",
                    ));
                }
                let canonical = std::fs::canonicalize(Path::new(root))
                    .map_err(|err| BusError::new("INVALID_ROOT", err.to_string()))?;
                let access = if write {
                    FsAccess::Write
                } else {
                    FsAccess::Read
                };
                let ws = authorizer
                    .resolve_retained_root(&canonical, &requester, access)
                    .await
                    .map_err(|err| BusError::new(err.code, err.message))?;
                Ok(BusResponse::json(json!({
                    "root": ws.root,
                    "canWrite": ws.can_write(),
                })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.authz has no method `{other}`"),
            )),
        }
    }
}

/// Kernel `cadre.inference` service: exposes advertised model capabilities and isolated,
/// tool-free ephemeral inference turns (used by vision judges and prompt enhancers).
pub struct KernelInferenceService {
    registry: Arc<OnceLock<Arc<AdapterRegistry>>>,
    advertised: Arc<OnceLock<AdvertisedModels>>,
}

impl KernelInferenceService {
    #[must_use]
    pub fn new(
        registry: Arc<OnceLock<Arc<AdapterRegistry>>>,
        advertised: Arc<OnceLock<AdvertisedModels>>,
    ) -> Self {
        Self {
            registry,
            advertised,
        }
    }
}

#[async_trait]
impl ServiceHandler for KernelInferenceService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        match call.method.as_str() {
            "models.advertised" => {
                if !is_authenticated_caller(&call) {
                    return Err(BusError::forbidden(
                        "cadre.inference.models.advertised requires an authenticated caller",
                    ));
                }
                let Some(advertised) = self.advertised.get() else {
                    return Ok(BusResponse::json(json!({ "advertised": null })));
                };
                let ad = advertised();
                Ok(BusResponse::json(json!({
                    "advertised": {
                        "capabilities": ad.capabilities,
                        "adapters": ad.adapters,
                        "unavailable": ad.unavailable,
                        "models": ad.models,
                    }
                })))
            }
            "ephemeral.turn" => {
                if !is_local_owner(&call) || !call.can_write {
                    return Err(BusError::forbidden(
                        "cadre.inference.ephemeral.turn requires local owner write authority",
                    ));
                }
                let Some(registry) = self.registry.get() else {
                    return Err(BusError::unavailable("adapter registry is not configured"));
                };
                let vendor = parse_vendor(call.params.get("vendor").and_then(Value::as_str))?;
                let prompt = call
                    .params
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BusError::new("INVALID_PARAMS", "missing `prompt`"))?;
                let model = call
                    .params
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let timeout = call
                    .params
                    .get("timeoutMs")
                    .and_then(Value::as_u64)
                    .map(Duration::from_millis)
                    .map(|d| d.min(MAX_EPHEMERAL_TIMEOUT))
                    .unwrap_or(DEFAULT_EPHEMERAL_TIMEOUT);

                let mut images: Vec<Vec<u8>> = Vec::new();
                if let Some(arr) = call.params.get("pngsBase64").and_then(Value::as_array) {
                    if arr.len() > MAX_EPHEMERAL_PNGS {
                        return Err(BusError::new(
                            "INVALID_PARAMS",
                            format!("at most {MAX_EPHEMERAL_PNGS} PNG images are allowed"),
                        ));
                    }
                    for item in arr {
                        let encoded = item.as_str().ok_or_else(|| {
                            BusError::new("INVALID_PARAMS", "each PNG entry must be base64 string")
                        })?;
                        let decoded = base64::engine::general_purpose::STANDARD
                            .decode(encoded)
                            .map_err(|err| {
                                BusError::new(
                                    "INVALID_PARAMS",
                                    format!("invalid base64 PNG: {err}"),
                                )
                            })?;
                        if decoded.len() > MAX_EPHEMERAL_PNG_BYTES {
                            return Err(BusError::new(
                                "INVALID_PARAMS",
                                "PNG exceeds 10 MiB limit",
                            ));
                        }
                        images.push(decoded);
                    }
                }

                let mut args = BTreeMap::from([
                    ("persistSession".to_owned(), json!(false)),
                    ("noTools".to_owned(), json!(true)),
                ]);
                if let Some(ver) = call
                    .params
                    .get("expectedProviderVersion")
                    .and_then(Value::as_str)
                {
                    args.insert("expectedProviderVersion".to_owned(), json!(ver));
                }
                let strict_tool_free = call
                    .params
                    .get("strictToolFree")
                    .and_then(Value::as_bool)
                    .unwrap_or(vendor == Vendor::Claude);
                if strict_tool_free && vendor == Vendor::Claude {
                    args.insert(
                        "cliArgs".to_owned(),
                        json!(["--tools", "", "--strict-mcp-config", "--safe-mode"]),
                    );
                }
                if let Some(effort) = call.params.get("codexEffort").and_then(Value::as_str) {
                    args.insert("codexEffort".to_owned(), json!(effort));
                }

                let adapter = registry.resolve(vendor, None).ok_or_else(|| {
                    BusError::new("PROVIDER_UNAVAILABLE", "provider is not registered")
                })?;
                let scratch = tempfile::Builder::new()
                    .prefix(crate::prompt_enhance::SCRATCH_PREFIX)
                    .tempdir()
                    .map_err(|err| BusError::new("SCRATCH_FAILED", err.to_string()))?;
                let started = adapter
                    .start(SpawnOptions {
                        cwd: scratch.path().display().to_string(),
                        model,
                        args,
                        permission_mode: Some("plan".to_owned()),
                        bypass_approvals: false,
                        env: BTreeMap::new(),
                        mcp_servers: BTreeMap::new(),
                        cols: None,
                        rows: None,
                        session_id: None,
                        owner_local: false,
                        provider_account_source: None,
                        native_account_authorized: false,
                        tool_free_planning: true,
                    })
                    .await
                    .map_err(|err| BusError::new("SPAWN_FAILED", err.to_string()))?;

                let session = started.session;
                let mut events = started.events;
                let mut text = String::new();
                let mut actual_model: Option<String> = None;
                let mut turn_error: Option<String> = None;
                let mut completed = false;

                let run = async {
                    let send_res = if images.is_empty() {
                        session.send(prompt).await
                    } else {
                        let refs: Vec<&[u8]> = images.iter().map(Vec::as_slice).collect();
                        session.send_pngs(prompt, &refs).await
                    };
                    if let Err(err) = send_res {
                        turn_error = Some(err.to_string());
                        return;
                    }
                    let mut count = 0usize;
                    while let Some(ev) = events.next().await {
                        count += 1;
                        if count > 2048 {
                            turn_error = Some("ephemeral turn event bound exceeded".to_owned());
                            return;
                        }
                        let ev = match ev {
                            Ok(v) => v,
                            Err(err) => {
                                turn_error = Some(err.to_string());
                                return;
                            }
                        };
                        match ev.kind {
                            EventKind::AssistantText => {
                                if let Some(chunk) = ev.data["text"].as_str() {
                                    if chunk.len() > MAX_EPHEMERAL_REPLY_BYTES {
                                        turn_error =
                                            Some("ephemeral turn reply exceeded bound".to_owned());
                                        return;
                                    }
                                    text = chunk.to_owned();
                                }
                            }
                            EventKind::PermissionRequest => {
                                if let Some(req_id) = ev.data["requestId"].as_str() {
                                    let _ = session
                                        .respond_permission(
                                            req_id,
                                            Decision::Deny,
                                            ApprovalScope::Once,
                                            None,
                                        )
                                        .await;
                                }
                                turn_error = Some(
                                    "tool-free ephemeral turn requested a permission; refused"
                                        .to_owned(),
                                );
                                return;
                            }
                            EventKind::Error => {
                                turn_error = ev.data["message"]
                                    .as_str()
                                    .map(str::to_owned)
                                    .or_else(|| Some("provider returned an error".to_owned()));
                                return;
                            }
                            EventKind::Status => match ev.data["phase"].as_str() {
                                Some("session_metadata" | "init") => {
                                    if let Some(m) = ev.data["model"]
                                        .as_str()
                                        .filter(|s| !s.trim().is_empty() && s.len() <= 200)
                                    {
                                        actual_model = Some(m.to_owned());
                                    }
                                }
                                Some("result") => {
                                    if ev.data["interrupted"] == true {
                                        turn_error = Some("provider interrupted turn".to_owned());
                                        return;
                                    }
                                    if let Some(detail) = ev.data["detail"].as_str() {
                                        if detail.len() <= MAX_EPHEMERAL_REPLY_BYTES {
                                            text = detail.to_owned();
                                        }
                                    }
                                    completed = true;
                                    return;
                                }
                                _ => {}
                            },
                            _ => {}
                        }
                    }
                };

                if tokio::time::timeout(timeout, run).await.is_err() {
                    turn_error = Some("ephemeral turn timed out".to_owned());
                }

                let exited = tokio::time::timeout(Duration::from_secs(10), async {
                    session.stop().await?;
                    session.wait_for_exit().await
                })
                .await;
                if matches!(exited, Ok(Ok(()))) {
                    if let Some(name) = scratch.path().file_name().and_then(|n| n.to_str()) {
                        crate::mirror::remove_empty_project_dirs(
                            &crate::mirror::claude_projects_root(),
                            name,
                        );
                    }
                    drop(scratch);
                } else {
                    // Bounded background reaper so a slow-exiting provider cannot leak scratch
                    // custody forever while still avoiding premature scratch deletion.
                    tokio::spawn(async move {
                        let _ =
                            tokio::time::timeout(Duration::from_secs(300), session.wait_for_exit())
                                .await;
                        if let Some(name) = scratch.path().file_name().and_then(|n| n.to_str()) {
                            crate::mirror::remove_empty_project_dirs(
                                &crate::mirror::claude_projects_root(),
                                name,
                            );
                        }
                        drop(session);
                        drop(scratch);
                    });
                }

                if let Some(err) = turn_error {
                    return Err(BusError::new("EPHEMERAL_TURN_FAILED", err));
                }
                if !completed {
                    return Err(BusError::new(
                        "EPHEMERAL_TURN_INCOMPLETE",
                        "provider ended before producing a completed result",
                    ));
                }
                Ok(BusResponse::json(json!({
                    "text": text,
                    "actualModel": actual_model,
                })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.inference has no method `{other}`"),
            )),
        }
    }
}
