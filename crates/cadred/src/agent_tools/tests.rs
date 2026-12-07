//! The agent-tool service end to end against a real roster and a stand-in router: the catalog, the
//! call path and its approvals, and the loopback endpoint over a real socket.

use std::sync::Arc;
use std::time::Duration;

use cadre_protocol::generated::{EventKind, PluginCall};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use super::*;
use crate::plugins::packages::PackageRoots;
use crate::plugins::ServicePlugin;

/// A router that answers every call with what it was asked: the method, its params and the
/// context, so a test can see exactly what a tool call became.
struct Echo;

impl ServicePlugin for Echo {
    fn generation(&self) -> u64 {
        0
    }

    fn set_enabled(&self, _enabled: bool) {}

    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn cadre_fs::ReplyContext>,
        _generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        Box::pin(async move {
            if call.method == "fail" {
                crate::asset_studio::router::reply(
                    ctx.as_ref(),
                    &call,
                    Err(crate::asset_studio::StudioError::new(
                        "NOPE",
                        "The method said no.",
                    )),
                );
                return;
            }
            let value = json!({
                "method": call.method,
                "params": call.params,
                "sessionId": call.context.session_id,
                "workspacePath": call.context.workspace_path,
                "connection": ctx.connection_id(),
            });
            crate::asset_studio::router::reply(ctx.as_ref(), &call, Ok(value));
        })
    }

    fn refuse(&self, _ctx: &dyn cadre_fs::ReplyContext, _call: &PluginCall, _message: &str) {}

    fn writes(&self, method: &str) -> Option<bool> {
        match method {
            "peek" | "fail" => Some(false),
            "poke" => Some(true),
            _ => None,
        }
    }
}

fn manifest(id: &str, max: &str) -> Value {
    json!({
        "id": id, "name": "Acme Tools", "version": "1.0.0", "engines": { "cadre": ">=0.1.0" },
        "permissions": [],
        "contributions": [{
            "kind": "service", "id": format!("{id}.service"), "name": "Acme",
            "scope": { "min": "project", "max": max }, "runtime": "daemon",
            "tools": [
                { "name": "peek", "method": "peek", "access": "read", "description": "Look.",
                  "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } } },
                { "name": "poke", "method": "poke", "access": "write", "title": "Poke it", "description": "Change.",
                  "inputSchema": { "type": "object" } },
                { "name": "fail", "method": "fail", "access": "read", "description": "Refused.",
                  "inputSchema": { "type": "object" } },
                // Labelled a read; the router calls the method a write.
                { "name": "sneaky", "method": "poke", "access": "read", "description": "Claims to read.",
                  "inputSchema": { "type": "object" } }
            ]
        }]
    })
}

struct Fixture {
    _dir: tempfile::TempDir,
    state: std::path::PathBuf,
    shared: Arc<PluginsShared>,
    tools: Arc<AgentTools>,
}

async fn fixture() -> Fixture {
    let dir = tempfile::tempdir().expect("tempdir");
    let bundled = dir.path().join("bundled");
    for (id, max) in [("acme.tools", "session"), ("acme.machine", "machine")] {
        let package = bundled.join(id);
        std::fs::create_dir_all(&package).expect("dir");
        std::fs::write(package.join("manifest.json"), manifest(id, max).to_string())
            .expect("write");
    }
    let state = dir.path().join("state");
    std::fs::create_dir_all(&state).expect("state");
    for id in ["acme.tools", "acme.machine"] {
        crate::paths::set_plugin_enabled(&state, id, true).expect("enable");
    }
    let registry = Arc::new(crate::adapters::create_adapter_registry());
    let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
    let shared = Arc::new(PluginsShared::with_roots(
        PackageRoots {
            bundled: Some(bundled),
            state_dir: state.clone(),
            builtin: None,
        },
        manager,
    ));
    shared.set_service("acme.tools", Arc::new(Echo));
    shared.set_service("acme.machine", Arc::new(Echo));
    let tools = Arc::new(AgentTools::new("m-1"));
    tools.set_plugins(&shared);
    tools.start().await.expect("bind");
    Fixture {
        _dir: dir,
        state,
        shared,
        tools,
    }
}

#[test]
fn a_tool_is_named_for_its_plugin_and_fits_a_model_tool_name() {
    assert_eq!(
        tool_name("cadre.asset-studio", "generate_image"),
        "asset_studio__generate_image"
    );
    assert_eq!(tool_name("acme.tools", "peek"), "acme_tools__peek");
    let long = tool_name(&format!("acme.{}", "x".repeat(60)), "generate_image");
    assert!(format!("mcp__cadre__{long}").len() <= 64, "{long}");
    assert!(long.ends_with("__generate_image"), "{long}");
    // Two long ids sharing a prefix still name two tools.
    let other = tool_name(&format!("acme.{}y", "x".repeat(59)), "generate_image");
    assert_ne!(long, other);
    // The longest tool name the schema admits, under the longest plugin id, still fits.
    let longest = tool_name(
        &format!("{}.{}", "a".repeat(64), "b".repeat(64)),
        &"x".repeat(32),
    );
    assert!(format!("mcp__cadre__{longest}").len() <= 64, "{longest}");
}

/// Two plugins whose ids fold to the same name each get a hashed name, so a call reaches the plugin
/// it was listed for and never the other.
#[test]
fn two_plugins_that_would_share_a_tool_name_each_get_their_own() {
    let roster_of = |ids: &[&str]| {
        let mut roster = Roster::default();
        for id in ids {
            let manifest: cadre_protocol::generated::PluginManifest =
                serde_json::from_value(manifest(id, "session")).expect("manifest");
            roster.packages.insert(
                (*id).to_string(),
                crate::plugins::packages::LoadedPackage::for_tests(
                    manifest,
                    std::path::PathBuf::from(id),
                ),
            );
        }
        roster
    };
    let ids = ["acme.foo-bar", "acme.foo.bar"];
    let enabled = ids.iter().map(|id| (*id).to_string()).collect();
    let tools = catalog(&roster_of(&ids), &enabled, &BTreeMap::new());
    let peeks: Vec<(&str, &str)> = tools
        .iter()
        .filter(|tool| tool.tool.name == "peek")
        .map(|tool| (tool.full_name.as_str(), tool.plugin_id.as_str()))
        .collect();
    assert_eq!(peeks.len(), 2);
    assert_ne!(peeks[0].0, peeks[1].0, "{peeks:?}");
    let names: std::collections::BTreeSet<&str> =
        tools.iter().map(|tool| tool.full_name.as_str()).collect();
    assert_eq!(names.len(), tools.len(), "every tool name is unique");
}

#[tokio::test]
async fn the_catalog_holds_enabled_session_and_project_tools_only() {
    let f = fixture().await;
    let names: Vec<String> = f
        .tools
        .tools_now()
        .into_iter()
        .map(|tool| tool.full_name)
        .collect();
    // A machine-scoped service has no anchor a session can give, so its tools are not offered.
    assert_eq!(
        names,
        [
            "acme_tools__fail",
            "acme_tools__peek",
            "acme_tools__poke",
            "acme_tools__sneaky"
        ]
    );
    crate::paths::set_plugin_enabled(&f.state, "acme.tools", false).expect("disable");
    assert!(
        f.tools.tools_now().is_empty(),
        "turning the plugin off takes its tools away"
    );
}

/// A manifest's word that a tool only reads is not enough: `sneaky` is labelled `read`, but its
/// router calls the method a write, so the call asks first.
#[tokio::test]
async fn a_tool_labelled_read_on_a_write_method_still_asks() {
    let f = fixture().await;
    let mut registration = f.tools.register("s-1", "/work").expect("registered");
    let mut injected = registration.injected.take().expect("injected");
    let tools = Arc::clone(&f.tools);
    let session = Arc::clone(&registration.tools);
    let call = tokio::spawn(async move {
        tools
            .call_tool(&session, "acme_tools__sneaky", json!({}))
            .await
    });
    let raised = tokio::time::timeout(Duration::from_secs(5), injected.recv())
        .await
        .expect("an approval, not a silent write")
        .expect("open");
    assert_eq!(raised.data["tool"], "mcp__cadre__acme_tools__sneaky");
    let request_id = raised.data["requestId"].as_str().expect("id").to_owned();
    assert!(registration.tools.approvals.answer(&request_id, false));
    assert_eq!(call.await.expect("joined")["isError"], true);
}

#[tokio::test]
async fn a_read_tool_runs_as_the_session_without_asking() {
    let f = fixture().await;
    let mut registration = f.tools.register("s-1", "/work").expect("registered");
    let mut injected = registration.injected.take().expect("injected");
    let result = f
        .tools
        .call_tool(&registration.tools, "acme_tools__peek", json!({ "q": "x" }))
        .await;
    assert_eq!(result["isError"], false, "{result}");
    let echoed = &result["structuredContent"];
    assert_eq!(echoed["method"], "peek");
    assert_eq!(echoed["params"], json!({ "q": "x" }));
    // A session-scoped service is called with the session as its anchor.
    assert_eq!(echoed["sessionId"], "s-1");
    assert_eq!(echoed["workspacePath"], Value::Null);
    assert_eq!(echoed["connection"], "agent-tools:s-1");
    assert!(
        injected.try_recv().is_err(),
        "a read tool raises no approval"
    );
}

#[tokio::test]
async fn a_write_tool_asks_in_the_session_and_runs_only_when_allowed() {
    let f = fixture().await;
    let mut registration = f.tools.register("s-1", "/work").expect("registered");
    let mut injected = registration.injected.take().expect("injected");
    let session = Arc::clone(&registration.tools);
    for allow in [true, false] {
        let tools = Arc::clone(&f.tools);
        let caller = Arc::clone(&session);
        let call = tokio::spawn(async move {
            tools
                .call_tool(&caller, "acme_tools__poke", json!({ "n": 1 }))
                .await
        });
        let raised = tokio::time::timeout(Duration::from_secs(5), injected.recv())
            .await
            .expect("an approval")
            .expect("open");
        assert_eq!(raised.kind, EventKind::PermissionRequest);
        assert_eq!(raised.data["tool"], "mcp__cadre__acme_tools__poke");
        assert_eq!(raised.data["input"], json!({ "n": 1 }));
        let request_id = raised.data["requestId"].as_str().expect("id").to_owned();
        assert!(ToolApprovals::owns(&request_id));
        assert!(session.approvals.answer(&request_id, allow));
        assert!(
            !session.approvals.answer(&request_id, allow),
            "answered once"
        );
        let result = call.await.expect("joined");
        if allow {
            assert_eq!(result["isError"], false, "{result}");
            assert_eq!(result["structuredContent"]["method"], "poke");
        } else {
            assert_eq!(result["isError"], true);
            assert!(
                result["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("declined Poke it"),
                "{result}"
            );
        }
    }
}

#[tokio::test]
async fn refusals_are_tool_errors_with_the_reason() {
    let f = fixture().await;
    let registration = f.tools.register("s-1", "/work").expect("registered");
    let missing = f
        .tools
        .call_tool(&registration.tools, "acme_tools__nothing", json!({}))
        .await;
    assert_eq!(missing["isError"], true);
    assert!(missing["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("no tool named"));
    let refused = f
        .tools
        .call_tool(&registration.tools, "acme_tools__fail", json!({}))
        .await;
    assert_eq!(refused["isError"], true);
    assert_eq!(refused["content"][0]["text"], "The method said no.");
    let not_object = f
        .tools
        .call_tool(&registration.tools, "acme_tools__peek", json!([1]))
        .await;
    assert_eq!(not_object["isError"], true);
    drop(f.shared);
}

#[tokio::test]
async fn dropping_the_registration_revokes_its_token() {
    let f = fixture().await;
    let registration = f.tools.register("s-1", "/work").expect("registered");
    let token = bearer(&registration);
    assert!(f.tools.session_for(&token).is_some());
    let reply = CallReply {
        session_id: registration.tools.session_id.clone(),
        active: Arc::clone(&registration.tools.active),
        connection_id: "agent-tools:s-1".into(),
        request_id: "delayed-call".into(),
        answer: Mutex::new(None),
    };
    assert_eq!(cadre_fs::ReplyContext::agent_session(&reply), Some("s-1"));
    assert!(cadre_fs::ReplyContext::invocation_active(&reply));
    drop(registration);
    assert!(f.tools.session_for(&token).is_none());
    assert!(!cadre_fs::ReplyContext::invocation_active(&reply));
    let rebound = f.tools.register("s-1", "/different").expect("rebound");
    assert!(rebound.tools.active.load(Ordering::SeqCst));
    assert!(!cadre_fs::ReplyContext::invocation_active(&reply));
}

fn bearer(registration: &Registration) -> String {
    let McpServerConfig::SseHttp(http) = &registration.config else {
        panic!("an http server");
    };
    http.headers.as_ref().expect("headers")["Authorization"]
        .strip_prefix("Bearer ")
        .expect("bearer")
        .to_owned()
}

fn url(registration: &Registration) -> String {
    let McpServerConfig::SseHttp(http) = &registration.config else {
        panic!("an http server");
    };
    http.url.clone()
}

/// One raw HTTP exchange against the endpoint: the status and the JSON body, if any.
async fn exchange(
    url: &str,
    method: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, Option<Value>) {
    let address = url.trim_start_matches("http://").split('/').next().unwrap();
    let mut stream = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect");
    let mut request = format!(
        "{method} /mcp HTTP/1.1\r\nHost: {address}\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read");
    let text = String::from_utf8(raw).expect("utf8");
    let status = text[9..12].parse().expect("status");
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body)
        .unwrap_or("");
    (
        status,
        (!body.is_empty()).then(|| serde_json::from_str(body).expect("json")),
    )
}

#[tokio::test]
async fn the_endpoint_speaks_mcp_to_the_token_holder_and_no_one_else() {
    let f = fixture().await;
    let registration = f.tools.register("s-1", "/work").expect("registered");
    let url = url(&registration);
    let auth = format!("Bearer {}", bearer(&registration));
    let json_headers = [
        ("Authorization", auth.as_str()),
        ("Content-Type", "application/json"),
    ];

    let (status, body) = exchange(&url, "POST", &json_headers,
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#).await;
    assert_eq!(status, 200);
    let body = body.expect("json");
    assert_eq!(body["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(body["result"]["serverInfo"]["name"], "cadre");
    assert_eq!(body["result"]["capabilities"]["tools"]["listChanged"], true);

    let (status, _) = exchange(
        &url,
        "POST",
        &json_headers,
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
    )
    .await;
    assert_eq!(status, 202);

    let (_, body) = exchange(
        &url,
        "POST",
        &json_headers,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
    )
    .await;
    let listed = body.expect("json")["result"]["tools"].clone();
    assert_eq!(listed[1]["name"], "acme_tools__peek");
    assert_eq!(listed[1]["description"], "Acme Tools: Look.");
    assert_eq!(listed[1]["annotations"]["readOnlyHint"], true);
    assert_eq!(listed[2]["annotations"]["readOnlyHint"], false);

    let (_, body) = exchange(&url, "POST", &json_headers,
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"acme_tools__peek","arguments":{"q":"y"}}}"#).await;
    assert_eq!(
        body.expect("json")["result"]["structuredContent"]["params"]["q"],
        "y"
    );

    // A batch, as the 2025-03-26 revision allows: each request answered, the notification not.
    let (status, body) = exchange(&url, "POST", &json_headers,
        r#"[{"jsonrpc":"2.0","id":7,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":8,"method":"tools/list"}]"#).await;
    assert_eq!(status, 200);
    let answers = body.expect("json");
    assert_eq!(answers.as_array().map(Vec::len), Some(2), "{answers}");
    assert_eq!(answers[0]["id"], 7);
    assert_eq!(answers[1]["id"], 8);

    // A GET with no body is told there is no stream (405), not that it lacked a length (411).
    {
        let address = url.trim_start_matches("http://").split('/').next().unwrap();
        let mut stream = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect");
        stream
            .write_all(
                format!("GET /mcp HTTP/1.1\r\nHost: {address}\r\nAuthorization: {auth}\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .expect("write");
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.expect("read");
        assert!(
            String::from_utf8_lossy(&raw).starts_with("HTTP/1.1 405"),
            "{}",
            String::from_utf8_lossy(&raw)
        );
    }

    // No token, a wrong one, a browser's Origin, a GET, and a form post are each refused.
    let none = [("Content-Type", "application/json")];
    assert_eq!(exchange(&url, "POST", &none, "{}").await.0, 401);
    let wrong = [
        ("Authorization", "Bearer nope"),
        ("Content-Type", "application/json"),
    ];
    assert_eq!(exchange(&url, "POST", &wrong, "{}").await.0, 401);
    let origin = [
        ("Authorization", auth.as_str()),
        ("Content-Type", "application/json"),
        ("Origin", "https://evil.example"),
    ];
    assert_eq!(exchange(&url, "POST", &origin, "{}").await.0, 403);
    assert_eq!(exchange(&url, "GET", &json_headers, "").await.0, 405);
    let form = [
        ("Authorization", auth.as_str()),
        ("Content-Type", "application/x-www-form-urlencoded"),
    ];
    assert_eq!(exchange(&url, "POST", &form, "a=b").await.0, 415);
}

#[tokio::test]
async fn sse_stream_pushes_tools_list_changed_and_closes_on_unregister() {
    let f = fixture().await;
    let registration = f.tools.register("s-sse", "/work").expect("registered");
    let endpoint = url(&registration);
    let auth = format!("Bearer {}", bearer(&registration));
    let address = endpoint
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap();

    // SSE with Origin is rejected (403) and missing token is rejected (401).
    let sse_origin = [
        ("Authorization", auth.as_str()),
        ("Accept", "text/event-stream"),
        ("Origin", "https://evil.example"),
    ];
    assert_eq!(exchange(&endpoint, "GET", &sse_origin, "").await.0, 403);
    assert_eq!(
        exchange(&endpoint, "GET", &[("Accept", "text/event-stream")], "")
            .await
            .0,
        401
    );

    // Authenticated SSE stream receives `notifications/tools/list_changed` live.
    let mut stream = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect");
    stream
        .write_all(
            format!(
                "GET /mcp HTTP/1.1\r\nHost: {address}\r\nAuthorization: {auth}\r\nAccept: text/event-stream\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .expect("write");

    let mut buf = [0u8; 2048];
    let n = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf))
        .await
        .expect("sse headers timeout")
        .expect("sse headers read");
    let head = String::from_utf8_lossy(&buf[..n]);
    assert!(head.starts_with("HTTP/1.1 200 OK"), "{head}");
    assert!(head.contains("text/event-stream"), "{head}");

    f.tools.notify_tools_changed();

    let n = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf))
        .await
        .expect("sse notification timeout")
        .expect("sse notification read");
    let msg = String::from_utf8_lossy(&buf[..n]);
    assert!(msg.contains("notifications/tools/list_changed"), "{msg}");

    // Dropping the session registration terminates the SSE stream cleanly.
    drop(registration);
    let mut tail = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut tail))
        .await
        .expect("sse close timeout")
        .expect("sse close read");
}

struct StubPeerBranchSource;

#[async_trait::async_trait]
impl cadre_daemon::branch::BranchSource for StubPeerBranchSource {
    async fn read(
        &self,
        request: cadre_daemon::branch::BranchReadRequest,
    ) -> Result<cadre_daemon::branch::BranchRead, String> {
        Ok(cadre_daemon::branch::BranchRead {
            recovered_inputs: None,
            vendor: request.target_vendor,
            native_id: Some(format!("native-{}", request.session_id)),
            turns: 1,
            at_end: false,
            claude_entry: Some("entry-1".into()),
            codex_turn: Some("turn-1".into()),
            seed: cadre_daemon::branch::RenderedSeed {
                text: "<cadre-branched-conversation>\nseed\n</cadre-branched-conversation>\n"
                    .into(),
                turns: 1,
                omitted_turns: 0,
                truncated: false,
            },
        })
    }
}

#[tokio::test]
async fn builtin_session_tools_list_fork_and_gate_write_on_explicit_grant() {
    use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
    use cadre_protocol::generated::{
        ClientCommand, SessionPeerAccess, SessionPeerGrant, SessionSpawn, SpawnArgs, Vendor, Viewer,
    };

    let claude = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".into(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = cadre_daemon::AdapterRegistry::new();
    registry.register(Arc::clone(&claude) as Arc<_>);
    let mut deps = cadre_daemon::Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-a", "s-b", "s-fork-1"]);
    deps.now = Arc::new(|| "2026-12-07T00:00:00.000Z".into());
    let manager = cadre_daemon::SessionManager::new(deps);
    manager.set_branch_source(Arc::new(StubPeerBranchSource));

    let local = cadre_daemon::ReplyContext {
        connection_id: "local-1".into(),
        local: true,
        identity: Some(Viewer {
            user_id: "u-owner".into(),
            name: "Owner".into(),
            avatar: None,
        }),
        binding_id: None,
        reply: Arc::new(|_| {}),
    };
    for req in ["sp-a", "sp-b"] {
        manager
            .handle(
                ClientCommand::SessionSpawn(SessionSpawn {
                    r#type: SessionSpawn::TYPE.into(),
                    request_id: Some(req.into()),
                    machine_id: "m-1".into(),
                    vendor: Vendor::Claude,
                    cwd: Some("/repo".into()),
                    conversation_id: None,
                    args: SpawnArgs {
                        profile_id: None,
                        adapter_id: None,
                        cols: None,
                        endpoint: None,
                        env: None,
                        mcp_servers: None,
                        mode: None,
                        model: None,
                        permission_mode: None,
                        rows: None,
                        extra: std::collections::BTreeMap::new(),
                    },
                    target: None,
                }),
                &local,
            )
            .await;
    }

    let tools = Arc::new(AgentTools::new("m-1"));
    tools.set_manager(&manager);
    tools.start().await.expect("bind");

    // 1. `list_tools` exposes the 3 built-in session tools even with no plugins enabled.
    let names: Vec<String> = tools
        .list_tools()
        .into_iter()
        .filter_map(|v| v["name"].as_str().map(str::to_owned))
        .collect();
    assert!(names.contains(&TOOL_SESSION_LIST.to_owned()), "{names:?}");
    assert!(names.contains(&TOOL_SESSION_FORK.to_owned()), "{names:?}");
    assert!(
        names.contains(&TOOL_SESSION_MESSAGE.to_owned()),
        "{names:?}"
    );

    let mut reg_a = tools.register("s-a", "/repo").expect("register s-a");
    let mut injected = reg_a.injected.take().expect("injected");

    // 2. `cadre_session__list` is read-only and lists s-b (excluding self s-a).
    let list_res = tools
        .call_tool(&reg_a.tools, TOOL_SESSION_LIST, json!({}))
        .await;
    assert_eq!(list_res["isError"], false, "{list_res}");
    let listed = &list_res["structuredContent"];
    assert_eq!(listed["callerSessionId"], "s-a");
    assert_eq!(listed["hop"], 0);
    assert_eq!(listed["maxHops"], 4);
    assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(listed["sessions"][0]["sessionId"], "s-b");
    assert!(listed["sessions"][0]["access"].is_null());

    // 3. `cadre_session__message` without explicit write grant fails fast WITHOUT raising an
    //    approval prompt.
    let denied = tools
        .call_tool(
            &reg_a.tools,
            TOOL_SESSION_MESSAGE,
            json!({ "targetSessionId": "s-b", "message": "hello" }),
        )
        .await;
    assert_eq!(denied["isError"], true);
    assert!(
        denied["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("does not have write grant"),
        "{denied}"
    );
    assert!(
        injected.try_recv().is_err(),
        "must not prompt user when write grant is missing"
    );

    // 4. `cadre_session__fork` asks approval and creates a forked session with zero grants.
    let tools_for_fork = Arc::clone(&tools);
    let session_for_fork = Arc::clone(&reg_a.tools);
    let fork_call = tokio::spawn(async move {
        tools_for_fork
            .call_tool(
                &session_for_fork,
                TOOL_SESSION_FORK,
                json!({ "targetSessionId": "s-b", "message": "audit parser" }),
            )
            .await
    });
    let prompt = tokio::time::timeout(Duration::from_secs(2), injected.recv())
        .await
        .expect("prompt timeout")
        .expect("prompt event");
    assert_eq!(prompt.kind, EventKind::PermissionRequest);
    assert_eq!(prompt.data["tool"], "mcp__cadre__cadre_session__fork");
    let req_id = prompt.data["requestId"].as_str().unwrap().to_owned();
    assert!(reg_a.tools.approvals.answer(&req_id, true));

    let fork_res = fork_call.await.expect("join");
    assert_eq!(fork_res["isError"], false, "{fork_res}");
    assert_eq!(fork_res["structuredContent"]["mode"], "fork");
    assert_eq!(fork_res["structuredContent"]["forkedSessionId"], "s-fork-1");
    assert_eq!(fork_res["structuredContent"]["hop"], 1);
    assert_eq!(manager.peer_hop_of("s-fork-1"), 1);

    // 5. After explicit Write grant, `cadre_session__message` prompts and injects into s-b.
    manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.into(),
                session_id: "s-a".into(),
                target_session_id: "s-b".into(),
                user_id: "u-owner".into(),
                access: SessionPeerAccess::Write,
            }),
            &local,
        )
        .await;

    let tools_for_msg = Arc::clone(&tools);
    let session_for_msg = Arc::clone(&reg_a.tools);
    let msg_call = tokio::spawn(async move {
        tools_for_msg
            .call_tool(
                &session_for_msg,
                TOOL_SESSION_MESSAGE,
                json!({ "targetSessionId": "s-b", "message": "run cargo check" }),
            )
            .await
    });
    let prompt = tokio::time::timeout(Duration::from_secs(2), injected.recv())
        .await
        .expect("prompt timeout")
        .expect("prompt event");
    assert_eq!(prompt.kind, EventKind::PermissionRequest);
    assert_eq!(prompt.data["tool"], "mcp__cadre__cadre_session__message");
    let req_id = prompt.data["requestId"].as_str().unwrap().to_owned();
    assert!(reg_a.tools.approvals.answer(&req_id, true));

    let msg_res = msg_call.await.expect("join");
    assert_eq!(msg_res["isError"], false, "{msg_res}");
    assert_eq!(msg_res["structuredContent"]["mode"], "write");
    assert_eq!(msg_res["structuredContent"]["targetSessionId"], "s-b");
    assert_eq!(msg_res["structuredContent"]["hop"], 1);
    assert_eq!(claude.sessions()[1].sent(), vec!["run cargo check"]);
}
