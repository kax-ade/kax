//! Plugin tools for agents: the methods enabled plugins declare as `tools`, served to each session
//! over one MCP server named `cadre` (spec 2026-10-16 "Plugin tools for agents").
//!
//! # The shape
//!
//! - **The daemon serves the tools; plugins do not run MCP servers.** A tool is one of a plugin
//!   service's own methods, so a call goes through the same router, with the same enable, block,
//!   scope and authority checks, as a call from the plugin's frame. See [`AgentTools::call_tool`].
//! - **One loopback endpoint, one token per session.** [`server`] answers MCP's streamable HTTP on
//!   `127.0.0.1`; a session's token resolves to that session and nothing else, and is revoked when
//!   its agent stops ([`Registration`]'s drop).
//! - **Only the owner's sessions.** A session started over the local socket gets the `cadre` server;
//!   one a relay collaborator started gets none, because a call runs with owner authority.
//! - **A write asks first, in CADRE.** [`ToolApprovals`] raises an ordinary `permission_request`
//!   into the session's own event stream and waits for the answer the manager routes back through
//!   `respond_permission`. That is the same path a vendor's request takes, so every client renders
//!   it, `bypass` answers it, and the ledger records it -- for Claude and Codex alike.

pub mod server;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use cadre_protocol::generated::{
    DaemonEvent, EventKind, McpServerConfig, McpServerConfigSseHttp, McpServerConfigSseHttpType,
    PermissionWithdrawalCause, PluginAgentTool, PluginCall, PluginContextRef, PluginContribution,
    PluginScopeLevel, PluginServiceAccess,
};
use serde_json::{json, Value};

use crate::plugins::packages::Roster;
use crate::plugins::PluginsShared;

/// The name the session's MCP server goes by, and so the `mcp__cadre__` prefix the agent sees.
pub const SERVER_NAME: &str = "cadre";

/// The prefix of every approval this module raises, so `respond_permission` can tell its own from
/// the vendor's without a lookup that could race.
const APPROVAL_PREFIX: &str = "cadre-tool-";

/// How long a tool call may run once admitted. Generous, because a plugin method can do real work
/// (a scene import, a provider round trip); a call that has not answered by then is reported.
const CALL_TIMEOUT: Duration = Duration::from_secs(300);

/// How long a write tool waits for a person to answer its approval before it is refused.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(600);

/// One tool as a session sees it: which plugin method it is, and under what name.
#[derive(Clone, Debug, PartialEq)]
pub struct CatalogTool {
    /// What `tools/list` names it and `tools/call` asks for: `<plugin>__<tool>`.
    pub full_name: String,
    pub plugin_id: String,
    pub plugin_name: String,
    /// The service contribution the call is addressed to.
    pub contribution_id: String,
    /// The anchor level the call carries: `session` for a session-scoped service, `project` for
    /// one that stops at the project.
    pub level: PluginScopeLevel,
    pub tool: PluginAgentTool,
}

impl CatalogTool {
    /// Whether this tool asks a person before it runs.
    #[must_use]
    pub fn asks(&self) -> bool {
        !matches!(self.tool.access, PluginServiceAccess::Read)
    }

    /// The tool as `tools/list` describes it to the model.
    #[must_use]
    pub fn listing(&self) -> Value {
        let mut entry = json!({
            "name": self.full_name,
            // The plugin's name first, so a model choosing between two `list_projects` knows whose.
            "description": format!("{}: {}", self.plugin_name, self.tool.description),
            "inputSchema": Value::Object(self.tool.input_schema.clone().into_iter().collect()),
            "annotations": { "readOnlyHint": !self.asks() },
        });
        if let Some(title) = &self.tool.title {
            entry["title"] = json!(title);
            entry["annotations"]["title"] = json!(title);
        }
        entry
    }
}

/// The most a tool's full name may have: `mcp__cadre__` plus this is 64, the most a model's tool
/// name may have. A tool's own name is at most 32 (the manifest schema), which leaves the plugin
/// part at least 18.
const NAME_LIMIT: usize = 52;

/// The name a tool goes by: the plugin id without `cadre.`, with `.` and `-` made `_`, then `__`,
/// then the tool's own name.
///
/// A plugin id too long for [`NAME_LIMIT`] is shortened and a hash of the whole id appended, so two
/// long ids that share a prefix still name two tools. [`catalog`] uses [`hashed_tool_name`] for any
/// name two plugins would otherwise share.
#[must_use]
pub fn tool_name(plugin_id: &str, name: &str) -> String {
    let full = format!("{}__{name}", plugin_part(plugin_id));
    if full.len() <= NAME_LIMIT {
        return full;
    }
    hashed_tool_name(plugin_id, name)
}

/// [`tool_name`] with a hash of the whole plugin id always in it: unique per plugin id, and within
/// [`NAME_LIMIT`] for any name the schema admits.
#[must_use]
pub fn hashed_tool_name(plugin_id: &str, name: &str) -> String {
    use sha2::Digest as _;
    let part = plugin_part(plugin_id);
    let digest = sha2::Sha256::digest(plugin_id.as_bytes());
    let hash: String = digest.iter().take(3).map(|b| format!("{b:02x}")).collect();
    let room = NAME_LIMIT.saturating_sub(name.len() + 2 + hash.len() + 1);
    format!("{}_{hash}__{name}", &part[..room.min(part.len())])
}

fn plugin_part(plugin_id: &str) -> String {
    plugin_id
        .strip_prefix("cadre.")
        .unwrap_or(plugin_id)
        .chars()
        .map(|c| if c == '.' || c == '-' { '_' } else { c })
        .collect()
}

/// The tools a session may call right now: every enabled, unblocked package's service tools whose
/// scope reaches a project or a session. Machine- and app-scoped services have no anchor a session
/// can supply, so their tools are not offered.
#[must_use]
pub fn catalog(
    roster: &Roster,
    enabled: &BTreeSet<String>,
    blocked: &BTreeMap<String, Vec<String>>,
) -> Vec<CatalogTool> {
    let mut tools = Vec::new();
    for package in roster.packages.values() {
        let id = &package.manifest.id;
        if !enabled.contains(id) || blocked.contains_key(id) {
            continue;
        }
        for contribution in &package.manifest.contributions {
            let PluginContribution::PluginContributionService(service) = contribution else {
                continue;
            };
            let level = match service.scope.max {
                PluginScopeLevel::Session => PluginScopeLevel::Session,
                PluginScopeLevel::Project => PluginScopeLevel::Project,
                _ => continue,
            };
            for tool in service.tools.iter().flatten() {
                tools.push(CatalogTool {
                    full_name: tool_name(id, &tool.name),
                    plugin_id: id.clone(),
                    plugin_name: package.manifest.name.clone(),
                    contribution_id: service.id.clone(),
                    level,
                    tool: tool.clone(),
                });
            }
        }
    }
    // Two plugins whose ids differ only where `tool_name` folds them (`acme.foo-bar` and
    // `acme.foo.bar`, `cadre.x` and `x`) would name one tool: every such name is given its plugin's
    // hash instead, so a call can only ever reach the plugin it was listed for.
    let mut counts: HashMap<String, usize> = HashMap::new();
    for tool in &tools {
        *counts.entry(tool.full_name.clone()).or_default() += 1;
    }
    for tool in &mut tools {
        if counts[&tool.full_name] > 1 {
            tool.full_name = hashed_tool_name(&tool.plugin_id, &tool.tool.name);
        }
    }
    tools.sort_by(|a, b| a.full_name.cmp(&b.full_name));
    tools
}

/// Built-in MCP tool names for session-to-session communication (#2063).
pub const TOOL_SESSION_LIST: &str = "cadre_session__list";
pub const TOOL_SESSION_FORK: &str = "cadre_session__fork";
pub const TOOL_SESSION_MESSAGE: &str = "cadre_session__message";

/// The daemon's agent-tool service: the endpoint, the sessions it serves, and the way to the plugins.
pub struct AgentTools {
    plugins: OnceLock<Weak<PluginsShared>>,
    manager: OnceLock<cadre_daemon::WeakSessionManager>,
    machine_id: Mutex<String>,
    port: OnceLock<u16>,
    sessions: Mutex<HashMap<String, Arc<SessionTools>>>,
    tools_changed: tokio::sync::broadcast::Sender<u64>,
    tools_rev: AtomicU64,
}

impl std::fmt::Debug for AgentTools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentTools")
            .field("port", &self.port.get())
            .finish_non_exhaustive()
    }
}

impl AgentTools {
    #[must_use]
    pub fn new(machine_id: impl Into<String>) -> Self {
        let (tools_changed, _) = tokio::sync::broadcast::channel(16);
        Self {
            plugins: OnceLock::new(),
            manager: OnceLock::new(),
            machine_id: Mutex::new(machine_id.into()),
            port: OnceLock::new(),
            sessions: Mutex::new(HashMap::new()),
            tools_changed,
            tools_rev: AtomicU64::new(0),
        }
    }

    /// Notify all live MCP SSE subscribers that the enabled plugin tool catalog changed so
    /// connected agent sessions re-query `tools/list` without restarting.
    pub fn notify_tools_changed(&self) {
        let rev = self.tools_rev.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.tools_changed.send(rev);
    }

    pub(super) fn subscribe_tools_changed(&self) -> tokio::sync::broadcast::Receiver<u64> {
        self.tools_changed.subscribe()
    }

    /// Reach the plugins through `shared`. Set once, after the plugins are composed; a `Weak`
    /// because the plugins' services can reach the adapter registry, which holds this.
    pub fn set_plugins(&self, shared: &Arc<PluginsShared>) {
        let _ = self.plugins.set(Arc::downgrade(shared));
    }

    /// Reach the daemon's [`cadre_daemon::SessionManager`] for built-in session-to-session tools
    /// (#2063). Held weakly because the manager owns the adapter registry, which retains this.
    pub fn set_manager(&self, manager: &cadre_daemon::SessionManager) {
        let _ = self.manager.set(manager.downgrade());
    }

    fn manager(&self) -> Option<cadre_daemon::SessionManager> {
        self.manager
            .get()
            .and_then(cadre_daemon::WeakSessionManager::upgrade)
    }

    /// The daemon's shared microkernel [`cadre_plugin_host::ServiceBus`], once plugins are wired.
    #[must_use]
    pub fn service_bus(&self) -> Option<cadre_plugin_host::ServiceBus> {
        self.plugins
            .get()
            .and_then(Weak::upgrade)
            .map(|p| p.service_bus().clone())
    }

    /// The machine id a call's context names. Updated when the daemon adopts a binding's id.
    pub fn set_machine_id(&self, machine_id: impl Into<String>) {
        *self.lock_machine() = machine_id.into();
    }

    fn lock_machine(&self) -> std::sync::MutexGuard<'_, String> {
        self.machine_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn lock_sessions(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<SessionTools>>> {
        self.sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Bind the endpoint and serve it until the process ends.
    ///
    /// # Errors
    ///
    /// The loopback socket cannot be bound. The daemon then runs without agent tools, which is
    /// what a session sees as "no `cadre` server", not as a failure of the session.
    pub async fn start(self: &Arc<Self>) -> std::io::Result<()> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let _ = self.port.set(listener.local_addr()?.port());
        tokio::spawn(server::serve(listener, Arc::downgrade(self)));
        Ok(())
    }

    /// Give `session_id` a token and the MCP server entry that carries it, or `None` when the
    /// endpoint is not running.
    #[must_use]
    pub fn register(self: &Arc<Self>, session_id: &str, cwd: &str) -> Option<Registration> {
        let port = *self.port.get()?;
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let (events, injected) = tokio::sync::mpsc::unbounded_channel();
        let tools = Arc::new(SessionTools {
            active: Arc::new(AtomicBool::new(true)),
            closed: Arc::new(tokio::sync::Notify::new()),
            session_id: session_id.to_owned(),
            cwd: cwd.to_owned(),
            approvals: ToolApprovals {
                events: Mutex::new(Some(events)),
                pending: Mutex::new(HashMap::new()),
                // Unique to this registration: a rebind registers the same session again, and an
                // answer to the previous agent's question must not match the new agent's.
                run: uuid::Uuid::new_v4().simple().to_string()[..12].to_owned(),
                next: AtomicU64::new(1),
            },
        });
        self.lock_sessions()
            .insert(token.clone(), Arc::clone(&tools));
        let config = McpServerConfig::SseHttp(McpServerConfigSseHttp {
            r#type: McpServerConfigSseHttpType::Http,
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: Some(BTreeMap::from([(
                "Authorization".to_owned(),
                format!("Bearer {token}"),
            )])),
        });
        Some(Registration {
            owner: Arc::downgrade(self),
            token,
            config,
            tools,
            injected: Some(injected),
        })
    }

    /// The session a bearer token was minted for.
    #[must_use]
    pub fn session_for(&self, token: &str) -> Option<Arc<SessionTools>> {
        self.lock_sessions().get(token).cloned()
    }

    fn shared(&self) -> Option<Arc<PluginsShared>> {
        self.plugins.get().and_then(Weak::upgrade)
    }

    /// The tools on offer now. Read per request, so turning a plugin off takes its tools away from
    /// the next list without restarting anything.
    #[must_use]
    pub fn tools_now(&self) -> Vec<CatalogTool> {
        let Some(shared) = self.shared() else {
            return Vec::new();
        };
        let roster = shared.roster();
        let enabled = crate::paths::read_enabled_plugins(shared.state_dir());
        let blocked = crate::plugins::extensions::blocked_reasons(&roster, &enabled);
        catalog(&roster, &enabled, &blocked)
    }

    /// The plugin skills on offer now, copied into the directory a session's agent is handed
    /// (`crate::agent_skills::materialize`), or `None` when there are none. Here beside the tools
    /// because the two share their reach to the plugins and their rule about who gets them.
    #[must_use]
    pub fn skills_dir(&self) -> Option<std::path::PathBuf> {
        let shared = self.shared()?;
        let roster = shared.roster();
        let enabled = crate::paths::read_enabled_plugins(shared.state_dir());
        let blocked = crate::plugins::extensions::blocked_reasons(&roster, &enabled);
        let mut skills = crate::agent_skills::skill_catalog(&roster, &enabled, &blocked);
        crate::agent_skills::apply_preferences(shared.state_dir(), &mut skills);
        crate::agent_skills::materialize(shared.state_dir(), &skills)
    }

    /// Full MCP `tools/list` payload: enabled plugin tools plus built-in session-to-session tools
    /// when the daemon's session manager is attached (#2063).
    #[must_use]
    pub fn list_tools(&self) -> Vec<Value> {
        let mut entries: Vec<Value> = self.tools_now().iter().map(CatalogTool::listing).collect();
        if self.manager().is_some() {
            entries.extend(builtin_session_tool_listings());
        }
        entries
    }

    /// Run the tool `name` for `session` with `arguments`, as an MCP `tools/call` result.
    pub async fn call_tool(&self, session: &SessionTools, name: &str, arguments: Value) -> Value {
        if matches!(
            name,
            TOOL_SESSION_LIST | TOOL_SESSION_FORK | TOOL_SESSION_MESSAGE
        ) {
            if let Some(manager) = self.manager() {
                return call_builtin_session_tool(&manager, session, name, arguments).await;
            }
        }
        let Some(tool) = self
            .tools_now()
            .into_iter()
            .find(|tool| tool.full_name == name)
        else {
            return tool_error(&format!(
                "There is no tool named {name}. Its plugin may have been turned off; list the tools again."
            ));
        };
        if !arguments.is_object() {
            return tool_error("The arguments must be a JSON object.");
        }
        let Some(shared) = self.shared() else {
            return tool_error("The plugins on this machine are not available.");
        };
        // Asks unless **both** the manifest and the router say it only reads. A manifest's `read`
        // is not trusted for a method its router calls a write, or one it has not classified.
        let reads = !tool.asks()
            && shared
                .service(&tool.plugin_id)
                .and_then(|service| service.writes(&tool.tool.method))
                == Some(false);
        if !reads {
            if let Err(reason) = session.approvals.ask(&tool, &arguments).await {
                return tool_error(&reason);
            }
        }
        let machine_id = self.lock_machine().clone();
        invoke(&shared, &machine_id, session, &tool, arguments).await
    }
}

/// What a session holds while its agent runs: the token's entry, the server config the agent was
/// given, and the approvals raised into its stream. Dropping it revokes the token.
pub struct Registration {
    owner: Weak<AgentTools>,
    token: String,
    pub config: McpServerConfig,
    pub tools: Arc<SessionTools>,
    /// The events this session's tools raise -- its approvals -- for the adapter to merge into the
    /// session's own stream. Taken once.
    pub injected: Option<tokio::sync::mpsc::UnboundedReceiver<cadre_daemon::NormalizedEvent>>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.tools.active.store(false, Ordering::SeqCst);
        self.tools.closed.notify_waiters();
        if let Some(owner) = self.owner.upgrade() {
            owner.lock_sessions().remove(&self.token);
        }
        self.tools.approvals.withdraw_all();
    }
}

/// One session's side of the tools: who it is, where it works, and its open approvals.
pub struct SessionTools {
    active: Arc<AtomicBool>,
    pub(super) closed: Arc<tokio::sync::Notify>,
    pub session_id: String,
    pub cwd: String,
    pub approvals: ToolApprovals,
}

/// The approvals a session's write tools are waiting on.
pub struct ToolApprovals {
    /// Taken (closed) when the agent stops, which is what ends the injected half of the session's
    /// stream: a sender left open would keep that stream -- and so the session -- alive for ever.
    events: Mutex<Option<tokio::sync::mpsc::UnboundedSender<cadre_daemon::NormalizedEvent>>>,
    pending: Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
    /// This registration's own part of every approval id.
    run: String,
    next: AtomicU64,
}

impl ToolApprovals {
    /// Whether `request_id` is one of the approvals this module raised.
    #[must_use]
    pub fn owns(request_id: &str) -> bool {
        request_id.starts_with(APPROVAL_PREFIX)
    }

    fn lock(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, tokio::sync::oneshot::Sender<bool>>> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Deliver the session's answer. `false` when nothing is waiting on `request_id` -- answered
    /// already, or withdrawn.
    pub fn answer(&self, request_id: &str, allow: bool) -> bool {
        self.lock()
            .remove(request_id)
            .is_some_and(|waiting| waiting.send(allow).is_ok())
    }

    /// Raise an approval for `tool` with `arguments` into the session and wait for the answer.
    async fn ask(&self, tool: &CatalogTool, arguments: &Value) -> Result<(), String> {
        let label = tool.tool.title.as_deref().unwrap_or(&tool.full_name);
        self.ask_named(&tool.full_name, label, arguments).await
    }

    /// Raise an approval for a named MCP tool (`mcp__cadre__<tool_name>`) into the session stream.
    async fn ask_named(
        &self,
        tool_name: &str,
        label: &str,
        arguments: &Value,
    ) -> Result<(), String> {
        let request_id = format!(
            "{APPROVAL_PREFIX}{}-{}",
            self.run,
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.lock().insert(request_id.clone(), tx);
        let raised = self.emit(cadre_daemon::NormalizedEvent {
            kind: EventKind::PermissionRequest,
            data: json!({
                "requestId": request_id,
                // The name the vendors give an MCP tool, so a client renders it as one.
                "tool": format!("mcp__{SERVER_NAME}__{tool_name}"),
                "input": arguments,
            }),
            occurred_at: None,
        });
        if !raised {
            self.lock().remove(&request_id);
            return Err("This session is no longer running, so the call was not made.".into());
        }
        match tokio::time::timeout(APPROVAL_TIMEOUT, rx).await {
            Ok(Ok(true)) => Ok(()),
            Ok(Ok(false)) => Err(format!(
                "The person using CADRE declined {label}. Do not retry it unless they ask.",
            )),
            // Withdrawn: the session ended or was rebound while the question stood.
            Ok(Err(_)) => Err("The approval was withdrawn, so the call was not made.".into()),
            Err(_) => {
                self.lock().remove(&request_id);
                self.withdraw(
                    &request_id,
                    PermissionWithdrawalCause::Expired,
                    "nobody answered in time",
                );
                Err("Nobody answered the approval in time, so the call was not made.".into())
            }
        }
    }

    /// Send one event into the session's stream. `false` once the agent has stopped.
    fn emit(&self, event: cadre_daemon::NormalizedEvent) -> bool {
        self.events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .is_some_and(|events| events.send(event).is_ok())
    }

    fn withdraw(&self, request_id: &str, cause: PermissionWithdrawalCause, reason: &str) {
        let _ = self.emit(cadre_daemon::NormalizedEvent {
            kind: EventKind::PermissionWithdrawn,
            data: json!({ "requestId": request_id, "cause": cause, "reason": reason }),
            occurred_at: None,
        });
    }

    /// The agent stopped: every open approval is answered "withdrawn", and the channel into the
    /// session's stream is closed, which ends that stream's injected half.
    fn withdraw_all(&self) {
        self.lock().clear();
        self.events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }
}

/// The MCP result a refused or failed call answers with.
#[must_use]
pub fn tool_error(message: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": message }], "isError": true })
}

fn tool_ok(value: Value) -> Value {
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
    let mut out = json!({ "content": [{ "type": "text", "text": text }], "isError": false });
    if value.is_object() {
        out["structuredContent"] = value;
    }
    out
}

fn builtin_session_tool_listings() -> Vec<Value> {
    vec![
        json!({
            "name": TOOL_SESSION_LIST,
            "title": "List Peer Sessions",
            "description": "CADRE: List other sessions on this machine that this session may fork or message, along with explicit peer access grants and the current hop depth.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            },
            "annotations": {
                "title": "List Peer Sessions",
                "readOnlyHint": true
            }
        }),
        json!({
            "name": TOOL_SESSION_FORK,
            "title": "Fork Peer Session",
            "description": "CADRE: Fork another session on this machine with a prompt (default, non-mutating mode). The forked session starts with zero peer grants and inherits hop + 1. Fire-and-forget: returns the new session id without waiting for a reply.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetSessionId": {
                        "type": "string",
                        "minLength": 1,
                        "description": "The session id to fork."
                    },
                    "message": {
                        "type": "string",
                        "minLength": 1,
                        "description": "The follow-up prompt sent to the forked session."
                    },
                    "cwd": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Optional working directory override for the forked session."
                    }
                },
                "required": ["targetSessionId", "message"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Fork Peer Session",
                "readOnlyHint": false
            }
        }),
        json!({
            "name": TOOL_SESSION_MESSAGE,
            "title": "Message Peer Session",
            "description": "CADRE: Inject a message directly into another live session (write mode). Requires an explicit write peer grant from the user and increments the loop-safety hop counter. Fire-and-forget: does not return the target session's reply.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetSessionId": {
                        "type": "string",
                        "minLength": 1,
                        "description": "The live session id to write into."
                    },
                    "message": {
                        "type": "string",
                        "minLength": 1,
                        "description": "The message to inject into the target session."
                    }
                },
                "required": ["targetSessionId", "message"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Message Peer Session",
                "readOnlyHint": false
            }
        }),
    ]
}

async fn call_builtin_session_tool(
    manager: &cadre_daemon::SessionManager,
    session: &SessionTools,
    name: &str,
    arguments: Value,
) -> Value {
    if !arguments.is_object() {
        return tool_error("The arguments must be a JSON object.");
    }
    match name {
        TOOL_SESSION_LIST => {
            let (hop, targets) = manager.list_peer_targets(&session.session_id);
            let sessions: Vec<Value> = targets
                .into_iter()
                .map(|target| {
                    json!({
                        "sessionId": target.session_id,
                        "name": target.name,
                        "vendor": target.vendor,
                        "state": target.state,
                        "cwd": target.cwd,
                        "access": target.access,
                    })
                })
                .collect();
            tool_ok(json!({
                "callerSessionId": session.session_id,
                "hop": hop,
                "maxHops": cadre_daemon::MAX_SESSION_PEER_HOPS,
                "sessions": sessions,
            }))
        }
        TOOL_SESSION_FORK | TOOL_SESSION_MESSAGE => {
            let Some(target_id) = arguments
                .get("targetSessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return tool_error("targetSessionId must be a non-empty string.");
            };
            let Some(message) = arguments
                .get("message")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return tool_error("message must be a non-empty string.");
            };
            let cwd = match arguments.get("cwd") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
                Some(_) => return tool_error("cwd must be a non-empty string when provided."),
            };
            let (mode, label) = if name == TOOL_SESSION_FORK {
                (
                    cadre_protocol::generated::SessionPeerMode::Fork,
                    "Fork Peer Session",
                )
            } else {
                (
                    cadre_protocol::generated::SessionPeerMode::Write,
                    "Message Peer Session",
                )
            };
            // Refuse missing write grants, self-calls, unknown sessions, or hop-limit violations
            // before bothering the user with an approval prompt.
            if let Err(reason) =
                manager.preflight_agent_peer_send(&session.session_id, target_id, mode, message)
            {
                return tool_error(&reason);
            }
            if let Err(reason) = session.approvals.ask_named(name, label, &arguments).await {
                return tool_error(&reason);
            }
            match manager
                .peer_send_from_agent(&session.session_id, target_id, mode, message, cwd)
                .await
            {
                Ok(outcome) => {
                    let mut payload = json!({
                        "mode": outcome.mode,
                        "targetSessionId": outcome.target_session_id,
                        "hop": outcome.hop,
                    });
                    if let Some(forked_id) = outcome.forked_session_id {
                        payload["forkedSessionId"] = json!(forked_id);
                    }
                    tool_ok(payload)
                }
                Err(reason) => tool_error(&reason),
            }
        }
        _ => tool_error(&format!("Unknown built-in tool: {name}")),
    }
}

/// Run one tool as a `plugin.call` for `session`, through the checks a frame's call gets.
async fn invoke(
    shared: &Arc<PluginsShared>,
    machine_id: &str,
    session: &SessionTools,
    tool: &CatalogTool,
    arguments: Value,
) -> Value {
    let request_id = format!("agent-tool-{}", uuid::Uuid::new_v4().simple());
    let session_level = matches!(tool.level, PluginScopeLevel::Session);
    let call = PluginCall {
        r#type: PluginCall::TYPE.to_string(),
        context: PluginContextRef {
            machine_id: machine_id.to_owned(),
            session_id: session_level.then(|| session.session_id.clone()),
            workspace_path: (!session_level).then(|| session.cwd.clone()),
        },
        contribution_id: tool.contribution_id.clone(),
        // A stable instance per session: routers that key state to an instance (Godot Play) see one
        // caller per chat.
        instance_id: Some(format!("agent-{}", session.session_id)),
        method: tool.tool.method.clone(),
        params: Some(arguments),
        plugin_id: tool.plugin_id.clone(),
        request_id: Some(request_id.clone()),
    };
    let Some(service) = shared.service(&tool.plugin_id) else {
        return tool_error(&shared.unrouted_refusal(&tool.plugin_id));
    };
    let generation = service.generation();
    if !shared.plugin_enabled(&tool.plugin_id) {
        return tool_error(&format!(
            "{} is turned off on this machine.",
            tool.plugin_name
        ));
    }
    if let Some(message) = shared
        .blocked_refusal(&tool.plugin_id)
        .or_else(|| shared.scope_refusal(&call))
    {
        return tool_error(&message);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let ctx: Arc<dyn cadre_fs::ReplyContext> = Arc::new(CallReply {
        // Not `relay:`, so the authorizer resolves the owner -- which is why only the owner's
        // sessions are given tools at all.
        connection_id: format!("agent-tools:{}", session.session_id),
        request_id,
        session_id: session.session_id.clone(),
        active: Arc::clone(&session.active),
        answer: Mutex::new(Some(tx)),
    });
    tokio::spawn(service.handle_authorized(call, ctx, generation));
    match tokio::time::timeout(CALL_TIMEOUT, rx).await {
        Ok(Ok(event)) => result_of(event),
        Ok(Err(_)) => tool_error(&format!("{} did not answer.", tool.plugin_name)),
        Err(_) => tool_error(&format!(
            "{} did not answer within {} seconds.",
            tool.plugin_name,
            CALL_TIMEOUT.as_secs()
        )),
    }
}

/// A router's answer as an MCP tool result.
fn result_of(event: DaemonEvent) -> Value {
    match event {
        DaemonEvent::PluginResult(result) => {
            let result = result.result.unwrap_or(Value::Null);
            if result.get("ok") == Some(&Value::Bool(false)) {
                let error = result.get("error").cloned().unwrap_or(Value::Null);
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .map_or_else(|| error.to_string(), str::to_owned);
                return tool_error(&message);
            }
            let value = if result.get("ok") == Some(&Value::Bool(true)) {
                result.get("value").cloned().unwrap_or(Value::Null)
            } else {
                result
            };
            let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
            let mut out =
                json!({ "content": [{ "type": "text", "text": text }], "isError": false });
            if value.is_object() {
                out["structuredContent"] = value;
            }
            out
        }
        DaemonEvent::PluginError(error) => tool_error(&error.message),
        other => tool_error(&format!(
            "The plugin answered with {other:?}, which is not a result."
        )),
    }
}

/// The reply context a tool's call is answered on: it keeps the first result or error for its own
/// request and drops everything else.
struct CallReply {
    session_id: String,
    active: Arc<AtomicBool>,
    connection_id: String,
    request_id: String,
    answer: Mutex<Option<tokio::sync::oneshot::Sender<DaemonEvent>>>,
}

impl cadre_fs::ReplyContext for CallReply {
    fn agent_session(&self) -> Option<&str> {
        Some(&self.session_id)
    }
    fn invocation_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
    fn connection_id(&self) -> &str {
        &self.connection_id
    }

    fn reply(&self, event: DaemonEvent) {
        let ours = match &event {
            DaemonEvent::PluginResult(result) => {
                result.request_id.as_deref() == Some(&self.request_id)
            }
            DaemonEvent::PluginError(error) => {
                error.request_id.as_deref() == Some(&self.request_id)
            }
            _ => false,
        };
        if !ours {
            return;
        }
        if let Some(answer) = self
            .answer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            let _ = answer.send(event);
        }
    }
}
