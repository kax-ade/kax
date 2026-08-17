//! The `codex-app-server` adapter: the handshake, the turn, and the two approval reply dialects.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, Vendor};
use serde_json::{json, Value};

use super::client::{ClientHandlers, JsonRpcClient, ScriptedTransport, Transport};
use super::normalize::normalize_app_server_notification;
use super::protocol::is_approval_method;
use crate::availability::AdapterAvailability;
use crate::codex::executable::{
    codex_app_server_env, codex_availability, resolve_codex_app_server_command,
    CodexAppServerCommand, CODEX_PATH_ENV,
};
use crate::path_search::{PathSearchDeps, Platform};
use crate::queue::{self, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    SpawnOptions,
};

/// How a session's transport is created. Production spawns `codex app-server`.
pub enum Connect {
    Spawn,
    /// Test seam: a transport handed in, so a whole session can be driven without the vendor CLI.
    Scripted(Arc<ScriptedTransport>),
}

impl std::fmt::Debug for Connect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Spawn => f.write_str("Connect::Spawn"),
            Self::Scripted(_) => f.write_str("Connect::Scripted"),
        }
    }
}

#[derive(Debug)]
pub struct CodexAppServerAdapter {
    connect: Connect,
}

impl Default for CodexAppServerAdapter {
    fn default() -> Self {
        Self { connect: Connect::Spawn }
    }
}

impl CodexAppServerAdapter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn scripted(transport: Arc<ScriptedTransport>) -> Self {
        Self { connect: Connect::Scripted(transport) }
    }
}

#[async_trait]
impl AgentAdapter for CodexAppServerAdapter {
    fn id(&self) -> &'static str {
        "codex-app-server"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Codex
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities { interactive_approvals: true, mode: None }
    }

    /// The `codex` this adapter would spawn, resolved without spawning it.
    fn probe(&self) -> Option<AdapterAvailability> {
        Some(codex_availability().check())
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let transport: Arc<dyn Transport> = match &self.connect {
            Connect::Scripted(scripted) => Arc::clone(scripted) as Arc<dyn Transport>,
            Connect::Spawn => spawn_app_server(&opts)?,
        };
        let client = JsonRpcClient::new(transport);
        let (sink, events) = queue::channel();
        let approvals: Arc<Mutex<HashMap<String, (Value, String)>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let notification_sink = sink.clone();
        let request_sink = sink.clone();
        let pending = Arc::clone(&approvals);
        client.start(ClientHandlers {
            on_notification: Box::new(move |method, params| {
                for event in normalize_app_server_notification(method, params) {
                    notification_sink.push(event);
                }
            }),
            on_server_request: Box::new(move |id, method, params| {
                if !is_approval_method(method) {
                    // A server request CADRE does not serve. Left unanswered deliberately: the
                    // vendor's own timeout is the honest outcome for a question we cannot route,
                    // and inventing a refusal would deny a capability we simply have not modelled.
                    return;
                }
                let request_id = id_key(id);
                pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(request_id.clone(), (id.clone(), method.to_string()));
                request_sink.emit(
                    EventKind::PermissionRequest,
                    json!({ "requestId": request_id, "tool": method, "input": params }),
                );
            }),
        });

        let session = CodexAppServerSession {
            client: Arc::clone(&client),
            approvals,
            thread_id: Mutex::new(None),
            _sink: sink,
        };
        session.init(&opts).await?;
        Ok((Box::new(session), events))
    }
}

#[derive(Debug)]
pub struct CodexAppServerSession {
    client: Arc<JsonRpcClient>,
    /// `request_id` -> (the raw JSON-RPC id to answer, the method that asked). The method is kept
    /// because it decides which of the two reply dialects to use.
    approvals: Arc<Mutex<HashMap<String, (Value, String)>>>,
    thread_id: Mutex<Option<String>>,
    _sink: crate::queue::EventSink,
}

impl CodexAppServerSession {
    /// The handshake, verified against `codex-cli 0.133`: `initialize` -> `initialized`
    /// notification -> `thread/start` (fresh) or `thread/resume` when `args.resumeThreadId` is set.
    async fn init(&self, opts: &SpawnOptions) -> Result<(), AdapterError> {
        self.client
            .request(
                "initialize",
                json!({
                    "clientInfo": { "name": "cadre", "title": null, "version": "0.0.0" },
                    "capabilities": null,
                }),
            )
            .await
            .map_err(AdapterError::Other)?;
        self.client.notify("initialized", Value::Null);

        let mut params = serde_json::Map::new();
        params.insert("cwd".into(), json!(opts.cwd));
        params.insert("approvalPolicy".into(), json!("on-request"));
        // Omitted entirely when the binding names no model, so a thread started without one is the
        // byte-identical request that shipped before.
        if let Some(model) = &opts.model {
            params.insert("model".into(), json!(model));
        }

        let resume = opts.arg_str("resumeThreadId").map(str::to_string);
        let method = match &resume {
            Some(thread_id) => {
                params.insert("threadId".into(), json!(thread_id));
                "thread/resume"
            }
            None => "thread/start",
        };
        let answer = self
            .client
            .request(method, Value::Object(params))
            .await
            .map_err(AdapterError::Other)?;
        let id = answer
            .get("thread")
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or(resume);
        *self.thread_id.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = id;
        Ok(())
    }
}

#[async_trait]
impl AgentSession for CodexAppServerSession {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let thread_id = self
            .thread_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let Some(thread_id) = thread_id else {
            // The TypeScript returns silently here. It errors instead: a `send` that reached no
            // thread produced no turn, and a client that was told nothing renders the message as
            // sent — the same class of silent loss the PTY adapter's split-write defect was.
            return Err(AdapterError::Other(
                "this codex session has no thread, so the message was not sent".into(),
            ));
        };
        self.client
            .request(
                "turn/start",
                json!({
                    "threadId": thread_id,
                    "input": [{ "type": "text", "text": text, "text_elements": [] }],
                }),
            )
            .await
            .map_err(AdapterError::Other)?;
        Ok(())
    }

    /// The one adapter that can honour `scope: session`.
    ///
    /// Both reply dialects have the vendor's own persistent allow — `acceptForSession` on the
    /// `item/*` methods, `approved_for_session` on the legacy pair — so "don't ask again for this
    /// session" is a promise this session actually keeps whichever one asked. See
    /// [`AgentSession::session_scoped_approvals`] for why every other adapter declines the scope
    /// rather than quietly treating it as a one-shot.
    fn session_scoped_approvals(&self) -> bool {
        true
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        let entry = self
            .approvals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(request_id);
        let Some((id, method)) = entry else {
            return Err(AdapterError::BadRequest(format!(
                "no tool call is waiting on {request_id} in this codex session"
            )));
        };
        // Two reply dialects (live-validated against `codex-cli 0.133`, re-verified against the
        // schema `codex-cli 0.147` generates): the v2 `item/*/requestApproval` requests deserialize
        // a `CommandExecutionRequestApprovalResponse` (`accept` | `acceptForSession` | `decline` |
        // `cancel` | …) and **REJECT** the legacy variants; the legacy
        // `execCommandApproval`/`applyPatchApproval` requests take a `ReviewDecision`
        // (`approved` | `approved_for_session` | `{denied:{rejection}}` | `timed_out` | `abort` |
        // …). Sending the wrong one is a hard rejection, not a fallback — which is why the method
        // is remembered beside the id rather than guessed.
        let value = if method.starts_with("item/") {
            json!(match (allow, scope) {
                (true, ApprovalScope::Session) => "acceptForSession",
                (true, ApprovalScope::Once) => "accept",
                (false, _) => "decline",
            })
        } else if allow {
            // `scope` is honoured here rather than dropped: `ReviewDecision` has its own persistent
            // allow, so a `session` answered with plain `"approved"` would leave
            // `approval_resolved` recording a standing rule the agent never agreed to — the exact
            // audit-trail lie `session_scoped_approvals` exists to prevent.
            json!(match scope {
                ApprovalScope::Session => "approved_for_session",
                ApprovalScope::Once => "approved",
            })
        } else {
            // `ReviewDecision::denied` is an externally-tagged object with a **required**
            // `rejection`, not a bare string — verified against the 0.147 schema. A plain
            // `"denied"` matches none of the seven variants and fails to deserialize exactly the
            // way a legacy value sent to an `item/*` method does.
            //
            // `rejection` is prompt content: the vendor shows it as why the command did not run.
            // CADRE's decision carries no free-text reason, so the honest string is the one fact
            // we do have — who refused it — worded as on the Claude path.
            json!({ "denied": { "rejection": format!(
                "{} denied this tool call in CADRE",
                crate::pty::describe_decider(by)
            ) } })
        };
        self.client.respond(&id, json!({ "decision": value }));
        Ok(())
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        self.client.close();
        Ok(())
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.thread_id.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }
}

/// The `codex` this spawns is resolved rather than left to the OS (see [`crate::codex`]): the
/// `CADRE_CODEX_PATH` override exists precisely for machines where `codex` is not on `PATH`. A bare
/// `codex` remains the last resort, so an install the OS can find and the walk cannot is spawned
/// exactly as it is today.
fn spawn_app_server(opts: &SpawnOptions) -> Result<Arc<dyn Transport>, AdapterError> {
    let deps = PathSearchDeps::host();
    let resolved = resolve_codex_app_server_command(&deps).map_err(AdapterError::Unavailable)?;
    let env = codex_app_server_env(
        &resolved.path_dirs,
        &std::env::vars().collect(),
        Platform::host(),
        &opts.env,
    );

    let mut command = tokio::process::Command::new(&resolved.command);
    command
        .arg("app-server")
        .current_dir(&opts.cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        // Inherited, as the TypeScript does: the app-server writes its own diagnostics there and a
        // captured stderr nobody reads is a pipe that fills and blocks the child.
        .stderr(std::process::Stdio::inherit());
    if let Some(env) = env {
        // Omitted unless there is something to carry, so the child keeps inheriting this process's
        // environment as it always has rather than receiving a snapshot of it.
        command.env_clear().envs(env);
    }

    let mut child = command.spawn().map_err(|err| {
        // A spawn failure is reported asynchronously in Node, long after resolution returned; here
        // it is synchronous, so the prepared diagnosis is raised at the one place that has it.
        AdapterError::Unavailable(codex_spawn_error(&err, &resolved))
    })?;

    let stdin = child.stdin.take().ok_or_else(|| {
        AdapterError::Other("the codex app-server was started without a stdin pipe".into())
    })?;
    let stdout = child.stdout.take().ok_or_else(|| {
        AdapterError::Other("the codex app-server was started without a stdout pipe".into())
    })?;
    Ok(Arc::new(ChildTransport::new(child, stdin, stdout)))
}

/// A child-process failure turned into something the operator can act on.
fn codex_spawn_error(error: &std::io::Error, resolved: &CodexAppServerCommand) -> String {
    if let Some(prepared) = &resolved.lookup_failure {
        if error.kind() == std::io::ErrorKind::NotFound
            || error.kind() == std::io::ErrorKind::InvalidInput
        {
            return prepared.clone();
        }
    }
    format!(
        "Could not start the Codex CLI at {}: {error}. Check the installation, or set \
         {CODEX_PATH_ENV} to the executable to use.",
        resolved.command
    )
}

/// Line-delimited JSON over a child's stdio.
#[derive(Debug)]
struct ChildTransport {
    outbound: tokio::sync::mpsc::UnboundedSender<Value>,
    inbound: tokio::sync::Mutex<tokio::sync::mpsc::UnboundedReceiver<Value>>,
    killer: Mutex<Option<tokio::process::Child>>,
}

impl ChildTransport {
    fn new(
        child: tokio::process::Child,
        mut stdin: tokio::process::ChildStdin,
        stdout: tokio::process::ChildStdout,
    ) -> Self {
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt as _;
            while let Some(message) = outbound_rx.recv().await {
                let mut line = message.to_string();
                line.push('\n');
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    return;
                }
                let _ = stdin.flush().await;
            }
        });

        let (inbound_tx, inbound_rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt as _;
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // Non-JSON lines are ignored: the app-server has been observed printing
                // human-readable notices on stdout, and one of those must not end the session.
                if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                    if inbound_tx.send(value).is_err() {
                        return;
                    }
                }
            }
        });

        Self {
            outbound: outbound_tx,
            inbound: tokio::sync::Mutex::new(inbound_rx),
            killer: Mutex::new(Some(child)),
        }
    }
}

#[async_trait]
impl Transport for ChildTransport {
    fn send(&self, message: &Value) {
        let _ = self.outbound.send(message.clone());
    }

    async fn recv(&self) -> Option<Value> {
        self.inbound.lock().await.recv().await
    }

    fn close(&self) {
        if let Some(mut child) =
            self.killer.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take()
        {
            // `start_kill` rather than `kill().await`: `close` is called from a synchronous
            // teardown path, and a child that has already exited makes this a no-op.
            let _ = child.start_kill();
        }
    }
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Answer the handshake the way `codex-cli 0.133` does, so `start()` can complete.
    async fn handshake(transport: &Arc<ScriptedTransport>, thread_id: &str) {
        assert!(transport.wrote(1).await, "initialize was never sent");
        transport.feed(json!({ "jsonrpc": "2.0", "id": 1, "result": {} }));
        assert!(transport.wrote(3).await, "initialized + thread/start were never sent");
        transport
            .feed(json!({ "jsonrpc": "2.0", "id": 2, "result": { "thread": { "id": thread_id } } }));
    }

    async fn started(
        opts: SpawnOptions,
        thread_id: &str,
    ) -> (Arc<ScriptedTransport>, Box<dyn AgentSession>, Events) {
        let transport = ScriptedTransport::new(None);
        let adapter = CodexAppServerAdapter::scripted(Arc::clone(&transport));
        let feeding = Arc::clone(&transport);
        let thread = thread_id.to_string();
        let driver = tokio::spawn(async move { handshake(&feeding, &thread).await });
        let (session, events) = adapter.start(opts).await.expect("the handshake to complete");
        driver.await.unwrap();
        (transport, session, events)
    }

    #[tokio::test]
    async fn the_handshake_is_initialize_then_initialized_then_thread_start() {
        // Verified against codex-cli 0.133. Getting the order wrong leaves a session with no
        // thread, which then silently sends nothing.
        let (transport, session, _events) = started(SpawnOptions::new("/repo"), "t-1").await;
        let methods: Vec<String> = transport
            .sent()
            .iter()
            .filter_map(|m| m.get("method").and_then(Value::as_str).map(str::to_string))
            .collect();
        assert_eq!(methods, vec!["initialize", "initialized", "thread/start"]);
        assert_eq!(session.vendor_session_id().as_deref(), Some("t-1"));
    }

    #[tokio::test]
    async fn a_resume_names_the_thread_and_a_fresh_start_does_not() {
        let mut opts = SpawnOptions::new("/repo");
        opts.args.insert("resumeThreadId".into(), json!("t-old"));
        let (transport, session, _events) = started(opts, "t-old").await;
        let resume = transport
            .sent()
            .into_iter()
            .find(|m| m.get("method") == Some(&json!("thread/resume")))
            .expect("thread/resume");
        assert_eq!(resume["params"]["threadId"], json!("t-old"));
        assert_eq!(session.vendor_session_id().as_deref(), Some("t-old"));
    }

    #[tokio::test]
    async fn a_binding_model_is_carried_and_its_absence_omits_the_key_entirely() {
        let mut opts = SpawnOptions::new("/repo");
        opts.model = Some("gpt-5.2-codex".into());
        let (transport, _session, _events) = started(opts, "t-1").await;
        let start = transport
            .sent()
            .into_iter()
            .find(|m| m.get("method") == Some(&json!("thread/start")))
            .unwrap();
        assert_eq!(start["params"]["model"], json!("gpt-5.2-codex"));

        let (plain, _session, _events) = started(SpawnOptions::new("/repo"), "t-1").await;
        let start = plain
            .sent()
            .into_iter()
            .find(|m| m.get("method") == Some(&json!("thread/start")))
            .unwrap();
        assert!(start["params"].get("model").is_none(), "an absent model must omit the key");
    }

    #[tokio::test]
    async fn the_two_approval_dialects_are_chosen_by_the_method_that_asked() {
        // The v2 requests *reject* the legacy variants, so this is a hard rejection rather than a
        // fallback — which is why the method is remembered beside the id rather than guessed.
        let (transport, session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;

        // Legacy.
        transport.feed(json!({
            "jsonrpc": "2.0", "id": "a1", "method": "execCommandApproval",
            "params": { "command": "rm -rf /" },
        }));
        let raised = events.recv().await.unwrap();
        assert_eq!(raised.kind, EventKind::PermissionRequest);
        session.respond_permission("a1", true, ApprovalScope::Once, None).await.unwrap();

        // v2, with a session scope this adapter can actually keep.
        transport.feed(json!({
            "jsonrpc": "2.0", "id": "a2", "method": "item/commandExecution/requestApproval",
            "params": { "command": "ls" },
        }));
        let raised = events.recv().await.unwrap();
        assert_eq!(raised.data["requestId"], json!("a2"));
        session.respond_permission("a2", true, ApprovalScope::Session, None).await.unwrap();

        let replies: Vec<Value> =
            transport.sent().into_iter().filter(|m| m.get("method").is_none() && m.get("id").is_some()).collect();
        assert_eq!(replies[0]["result"]["decision"], json!("approved"));
        assert_eq!(replies[1]["result"]["decision"], json!("acceptForSession"));
    }

    #[tokio::test]
    async fn a_denial_uses_each_dialects_own_refusal() {
        let (transport, session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;
        transport.feed(json!({ "jsonrpc": "2.0", "id": "a1", "method": "applyPatchApproval", "params": {} }));
        events.recv().await.unwrap();
        session.respond_permission("a1", false, ApprovalScope::Once, None).await.unwrap();
        transport.feed(json!({ "jsonrpc": "2.0", "id": "a2", "method": "item/fileChange/requestApproval", "params": {} }));
        events.recv().await.unwrap();
        session.respond_permission("a2", false, ApprovalScope::Once, None).await.unwrap();

        let replies: Vec<Value> =
            transport.sent().into_iter().filter(|m| m.get("method").is_none() && m.get("id").is_some()).collect();
        assert_eq!(
            replies[0]["result"]["decision"],
            json!({ "denied": { "rejection": "a CADRE reviewer denied this tool call in CADRE" } })
        );
        assert_eq!(replies[1]["result"]["decision"], json!("decline"));
    }

    #[tokio::test]
    async fn a_legacy_session_scope_uses_the_vendors_own_persistent_allow() {
        // The session advertises `session_scoped_approvals() == true`, so the daemon lets a
        // `scope: "session"` through and records it on `approval_resolved`. Sending plain
        // `"approved"` would make that record a standing rule the agent never agreed to.
        let (transport, session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;
        transport.feed(json!({ "jsonrpc": "2.0", "id": "a1", "method": "execCommandApproval", "params": {} }));
        events.recv().await.unwrap();
        session.respond_permission("a1", true, ApprovalScope::Session, None).await.unwrap();
        transport.feed(json!({ "jsonrpc": "2.0", "id": "a2", "method": "applyPatchApproval", "params": {} }));
        events.recv().await.unwrap();
        session.respond_permission("a2", true, ApprovalScope::Once, None).await.unwrap();

        let replies: Vec<Value> =
            transport.sent().into_iter().filter(|m| m.get("method").is_none() && m.get("id").is_some()).collect();
        assert_eq!(replies[0]["result"]["decision"], json!("approved_for_session"));
        assert_eq!(replies[1]["result"]["decision"], json!("approved"));
    }

    #[tokio::test]
    async fn a_legacy_denial_names_who_refused_it_in_the_rejection_the_schema_requires() {
        // `ReviewDecision::denied` is an externally-tagged object with a **required** `rejection`
        // at 0.147; a bare `"denied"` is not one of the seven variants and fails to deserialize.
        let (transport, session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;
        transport.feed(json!({ "jsonrpc": "2.0", "id": "a1", "method": "execCommandApproval", "params": {} }));
        events.recv().await.unwrap();
        let by = ApprovalDecider { user_id: "u-1".into(), name: "Ada".into() };
        session.respond_permission("a1", false, ApprovalScope::Once, Some(&by)).await.unwrap();

        let reply = transport
            .sent()
            .into_iter()
            .find(|m| m.get("method").is_none() && m.get("id") == Some(&json!("a1")))
            .expect("a reply to a1");
        assert_eq!(
            reply["result"]["decision"],
            json!({ "denied": { "rejection": "Ada (u-1) denied this tool call in CADRE" } })
        );
    }

    #[tokio::test]
    async fn a_server_request_cadre_does_not_serve_raises_no_prompt() {
        let (transport, _session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;
        transport.feed(json!({ "jsonrpc": "2.0", "id": "x", "method": "somethingElse", "params": {} }));
        transport.feed(json!({ "jsonrpc": "2.0", "method": "turn/started" }));
        let next = events.recv().await.unwrap();
        assert_eq!(next.kind, EventKind::Status, "the unserved request must not have raised one");
    }

    #[tokio::test]
    async fn answering_a_request_that_is_not_open_is_an_error() {
        let (_transport, session, _events) = started(SpawnOptions::new("/repo"), "t-1").await;
        assert!(session.respond_permission("nope", true, ApprovalScope::Once, None).await.is_err());
    }

    #[tokio::test]
    async fn this_is_the_one_adapter_that_can_promise_a_session_scope() {
        let (_transport, session, _events) = started(SpawnOptions::new("/repo"), "t-1").await;
        assert!(session.session_scoped_approvals());
    }

    #[tokio::test]
    async fn notifications_reach_the_event_stream_normalized() {
        let (transport, _session, mut events) = started(SpawnOptions::new("/repo"), "t-1").await;
        transport.feed(json!({
            "jsonrpc": "2.0", "method": "item/completed",
            "params": { "item": { "type": "agentMessage", "text": "hi" } },
        }));
        let event = events.recv().await.unwrap();
        assert_eq!(event.kind, EventKind::AssistantText);
        assert_eq!(event.data["text"], json!("hi"));
    }

    #[tokio::test]
    async fn stopping_closes_the_transport() {
        let (transport, session, _events) = started(SpawnOptions::new("/repo"), "t-1").await;
        session.stop().await.unwrap();
        assert!(transport.was_closed());
    }
}
