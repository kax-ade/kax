//! The loopback MCP endpoint: streamable HTTP, JSON-RPC over `POST /mcp`, answered with plain JSON.
//!
//! # Why hand-rolled
//!
//! For the reason `cadre_adapter::pty::approval_gate` is: one path, one method, and every refusal
//! is load-bearing. A framework would bring liberal parsing and a dependency tree to a server that
//! answers five JSON-RPC methods. What it does, all fail-closed:
//!
//! - bound to `127.0.0.1` on an ephemeral port, never `0.0.0.0`;
//! - every request must carry `Authorization: Bearer <token>` naming a live session;
//! - a request with an `Origin` header is refused outright: an agent's MCP client never sends one,
//!   and a web page always does;
//! - `Content-Type: application/json` is required, which a form-post cannot produce;
//! - a header cap, a body cap and read deadlines, so a slow or fat client pins nothing;
//! - `GET` (the optional server-to-client stream) and `DELETE` are 405: this server pushes nothing
//!   and keeps no MCP session state beyond the token.

use std::sync::Weak;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};

use super::{tool_error, AgentTools, SessionTools};

const MAX_HEADER: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const READ_DEADLINE: Duration = Duration::from_secs(10);
const WRITE_DEADLINE: Duration = Duration::from_secs(10);
/// How many connections may be open at once, across every session.
const MAX_CONNECTIONS: usize = 64;
/// Separate cap for long-lived `GET /mcp` SSE streams so they cannot starve `POST /mcp` calls.
const MAX_SSE_STREAMS: usize = 32;
const SSE_KEEPALIVE: Duration = Duration::from_secs(30);

/// The MCP protocol revisions this server speaks, newest first. An `initialize` naming another one
/// is answered with the newest, which is the specification's rule for a version the server lacks.
const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

pub(super) async fn serve(listener: TcpListener, owner: Weak<AgentTools>) {
    let permits = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let sse_permits = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_SSE_STREAMS));
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let Ok(permit) = std::sync::Arc::clone(&permits).try_acquire_owned() else {
            drop(stream);
            continue;
        };
        let owner = owner.clone();
        let sse_permits = std::sync::Arc::clone(&sse_permits);
        tokio::spawn(async move {
            let _permit = permit;
            handle(stream, owner, sse_permits).await;
        });
    }
}

/// One parsed request: what this server needs of it and nothing more.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Request {
    pub method: String,
    pub path: String,
    pub bearer: Option<String>,
    pub has_origin: bool,
    pub json: bool,
    pub accepts_sse: bool,
    pub body: Vec<u8>,
}

/// A response: a status and, for a 200, a JSON body.
#[derive(Debug, PartialEq)]
pub(super) struct Response {
    pub status: u16,
    pub body: Option<Value>,
}

impl Response {
    fn status(status: u16) -> Self {
        Self { status, body: None }
    }

    fn json(body: Value) -> Self {
        Self {
            status: 200,
            body: Some(body),
        }
    }
}

async fn handle(
    mut stream: TcpStream,
    owner: Weak<AgentTools>,
    sse_permits: std::sync::Arc<tokio::sync::Semaphore>,
) {
    let request = match tokio::time::timeout(READ_DEADLINE, read_request(&mut stream)).await {
        Ok(Ok(request)) => request,
        Ok(Err(status)) => {
            let _ = write_response(&mut stream, &Response::status(status)).await;
            return;
        }
        Err(_) => {
            let _ = write_response(&mut stream, &Response::status(408)).await;
            return;
        }
    };
    let Some(tools) = owner.upgrade() else {
        let _ = tokio::time::timeout(
            WRITE_DEADLINE,
            write_response(&mut stream, &Response::status(503)),
        )
        .await;
        return;
    };
    if request.method == "GET" && request.path == "/mcp" && request.accepts_sse {
        if request.has_origin {
            let _ = tokio::time::timeout(
                WRITE_DEADLINE,
                write_response(&mut stream, &Response::status(403)),
            )
            .await;
            return;
        }
        let Some(session) = request
            .bearer
            .as_deref()
            .and_then(|token| tools.session_for(token))
        else {
            let _ = tokio::time::timeout(
                WRITE_DEADLINE,
                write_response(&mut stream, &Response::status(401)),
            )
            .await;
            return;
        };
        let Ok(_sse_permit) = sse_permits.try_acquire_owned() else {
            let _ = tokio::time::timeout(
                WRITE_DEADLINE,
                write_response(&mut stream, &Response::status(503)),
            )
            .await;
            return;
        };
        serve_sse(stream, &tools, &session).await;
        return;
    }
    let response = respond(&tools, request).await;
    // Bounded too: a client that stops reading a large result must not keep its connection slot.
    let _ = tokio::time::timeout(WRITE_DEADLINE, write_response(&mut stream, &response)).await;
}

async fn serve_sse(mut stream: TcpStream, tools: &AgentTools, session: &SessionTools) {
    let mut rx = tools.subscribe_tools_changed();
    let head = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream\r\n",
        "Cache-Control: no-cache\r\n",
        "Connection: keep-alive\r\n\r\n",
        ": connected\n\n"
    );
    if tokio::time::timeout(WRITE_DEADLINE, stream.write_all(head.as_bytes()))
        .await
        .ok()
        .and_then(Result::ok)
        .is_none()
    {
        return;
    }
    let _ = stream.flush().await;
    let payload = b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n";
    let mut keepalive = tokio::time::interval(SSE_KEEPALIVE);
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await;
    loop {
        if !session.active.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        tokio::select! {
            biased;
            () = session.closed.notified() => break,
            recv = rx.recv() => {
                match recv {
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if tokio::time::timeout(WRITE_DEADLINE, stream.write_all(payload))
                            .await
                            .ok()
                            .and_then(Result::ok)
                            .is_none()
                        {
                            break;
                        }
                        let _ = stream.flush().await;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = keepalive.tick() => {
                if tokio::time::timeout(WRITE_DEADLINE, stream.write_all(b": ping\n\n"))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .is_none()
                {
                    break;
                }
                let _ = stream.flush().await;
            }
        }
    }
}

async fn read_request(stream: &mut TcpStream) -> Result<Request, u16> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(end) = find(&buffer, b"\r\n\r\n") {
            break end;
        }
        if buffer.len() > MAX_HEADER {
            return Err(431);
        }
        let read = stream.read(&mut chunk).await.map_err(|_| 400u16)?;
        if read == 0 {
            return Err(400);
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = std::str::from_utf8(&buffer[..header_end]).map_err(|_| 400u16)?;
    let mut request = parse_head(head)?;
    // Only a POST needs a sized body. A GET or DELETE is answered by `respond` (405) without one,
    // which is how a client learns this server offers no stream.
    if request.method != "POST" {
        return Ok(request);
    }
    let length = content_length(head)?;
    if length > MAX_BODY {
        return Err(413);
    }
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.map_err(|_| 400u16)?;
        if read == 0 {
            return Err(400);
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    request.body = body;
    Ok(request)
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// The request line and the headers this server reads.
pub(super) fn parse_head(head: &str) -> Result<Request, u16> {
    let mut lines = head.split("\r\n");
    let mut parts = lines.next().ok_or(400u16)?.split(' ');
    let method = parts.next().ok_or(400u16)?.to_owned();
    let path = parts.next().ok_or(400u16)?.to_owned();
    let mut request = Request {
        method,
        path,
        ..Request::default()
    };
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            return Err(400);
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "authorization" => {
                request.bearer = value
                    .strip_prefix("Bearer ")
                    .or_else(|| value.strip_prefix("bearer "))
                    .map(str::to_owned);
            }
            "origin" => request.has_origin = true,
            "content-type" => {
                request.json = value.to_ascii_lowercase().starts_with("application/json");
            }
            "accept" => {
                request.accepts_sse = value.to_ascii_lowercase().contains("text/event-stream");
            }
            _ => {}
        }
    }
    Ok(request)
}

fn content_length(head: &str) -> Result<usize, u16> {
    for line in head.split("\r\n").skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                return value.trim().parse().map_err(|_| 400u16);
            }
            // A chunked body is refused rather than read: an MCP client sends a sized one.
            if name.trim().eq_ignore_ascii_case("transfer-encoding") {
                return Err(411);
            }
        }
    }
    Err(411)
}

/// Answer one request. Separate from the socket so it can be tested without one.
pub(super) async fn respond(tools: &AgentTools, request: Request) -> Response {
    if request.has_origin {
        return Response::status(403);
    }
    if request.path != "/mcp" {
        return Response::status(404);
    }
    if request.method != "POST" {
        return Response::status(405);
    }
    let Some(session) = request
        .bearer
        .as_deref()
        .and_then(|token| tools.session_for(token))
    else {
        return Response::status(401);
    };
    if !request.json {
        return Response::status(415);
    }
    let Ok(message) = serde_json::from_slice::<Value>(&request.body) else {
        return Response::json(rpc_error(Value::Null, -32700, "Parse error"));
    };
    // A batch: the protocol revisions before 2025-06-18 allow one. Each request is answered in
    // order; notifications and responses in it have no answer; a batch of nothing but those is 202.
    if let Value::Array(messages) = message {
        if messages.is_empty() {
            return Response::json(rpc_error(Value::Null, -32600, "Invalid request"));
        }
        let mut answers = Vec::new();
        for message in &messages {
            if let Some(answer) = answer(tools, &session, message).await {
                answers.push(answer);
            }
        }
        return if answers.is_empty() {
            Response::status(202)
        } else {
            Response::json(Value::Array(answers))
        };
    }
    match answer(tools, &session, &message).await {
        Some(answer) => Response::json(answer),
        None => Response::status(202),
    }
}

/// The answer to one JSON-RPC message, or `None` for one that has none: a notification
/// (`notifications/initialized`, a cancellation) or a response, since this server asks nothing.
async fn answer(tools: &AgentTools, session: &SessionTools, message: &Value) -> Option<Value> {
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // A response to a request this server never made: nothing to answer.
        if message.get("result").is_some() || message.get("error").is_some() {
            return None;
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        return Some(rpc_error(id, -32600, "Invalid request"));
    };
    let id = message.get("id").cloned()?;
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    Some(match method {
        "initialize" => rpc_result(id, initialize(&params)),
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(
            id,
            json!({ "tools": tools.tools_now().iter().map(super::CatalogTool::listing).collect::<Vec<_>>() }),
        ),
        "tools/call" => rpc_result(id, call(tools, session, &params).await),
        other => rpc_error(id, -32601, &format!("Method not found: {other}")),
    })
}

fn initialize(params: &Value) -> Value {
    let asked = params.get("protocolVersion").and_then(Value::as_str);
    let version = asked
        .filter(|asked| PROTOCOL_VERSIONS.contains(asked))
        .unwrap_or(PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": true } },
        "serverInfo": { "name": "cadre", "version": env!("CARGO_PKG_VERSION") },
        "instructions": "Tools from the CADRE plugins enabled on this machine. Each acts on this \
            chat's workspace. A tool that changes something asks the person using CADRE first; if \
            they decline, do not retry unless they ask.",
    })
}

async fn call(tools: &AgentTools, session: &SessionTools, params: &Value) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return tool_error("tools/call needs a tool name.");
    };
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    tools.call_tool(session, name, arguments).await
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

async fn write_response(stream: &mut TcpStream, response: &Response) -> std::io::Result<()> {
    let reason = match response.status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        _ => "Service Unavailable",
    };
    let body = response
        .body
        .as_ref()
        .map(|body| serde_json::to_vec(body).unwrap_or_default())
        .unwrap_or_default();
    let mut head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status,
        body.len()
    );
    if response.body.is_some() {
        head.push_str("Content-Type: application/json\r\n");
    }
    if response.status == 405 {
        head.push_str("Allow: POST\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&body).await?;
    stream.shutdown().await
}
