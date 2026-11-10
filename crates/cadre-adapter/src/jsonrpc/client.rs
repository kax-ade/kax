//! Request/response correlation over a line-delimited JSON transport.
//!
//! **Vendor-neutral by construction, and both drivers use it**: `codex_app_server` (which is where
//! it came from, ported from that driver's TypeScript) and `claude_host`. Nothing here names a
//! vendor, because a vendor name in a shared transport's error text is how a Claude session ends up
//! reporting that "the codex app-server" closed — see
//! [`Transport::failure`] and the two `unwrap_or` fallbacks below, whose wording is deliberately
//! about the transport rather than about who is on the other end.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use super::protocol::JsonRpcMessage;

/// What the client speaks over.
///
/// A trait so a test can drive the whole session without a child process — the seam the TypeScript
/// gets from passing a `Transport` object, kept because the alternative (a `codex` binary in every
/// unit test) is the thing that makes a suite unrunnable on a machine without the vendor CLI.
#[async_trait]
pub trait Transport: Send + Sync + std::fmt::Debug {
    /// Write one message. Failures are the transport's to report through
    /// [`Transport::failure`]; a write that could not happen becomes a pending request that
    /// rejects when the stream ends, which is the same outcome with one error path instead of two.
    fn send(&self, message: &Value);
    /// The next inbound message, or `None` once the transport has ended.
    async fn recv(&self) -> Option<Value>;
    fn close(&self);
    /// Wait for the child reaper, independently of stream termination.
    async fn wait_for_exit(&self) -> Result<(), String> {
        Err("this transport cannot confirm native process exit".into())
    }
    /// Why the transport ended, when it ended for a reason worth reporting — a child that never
    /// started, say. Pending requests reject with this instead of the generic "transport closed",
    /// which is the only way a spawn failure reaches the caller of `start()` intact.
    fn failure(&self) -> Option<String> {
        None
    }
}

type Pending = Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<Value, String>>>>>;

// Removing on drop also covers a request future cancelled by a timeout.
struct PendingRequest<'a> {
    pending: &'a Pending,
    id: String,
}
impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.id);
    }
}

/// A notification handler: the method and its params.
pub type NotificationHandler = Box<dyn Fn(&str, &Value) + Send + Sync>;
/// A server-request handler: the JSON-RPC id to answer, the method, and its params.
pub type ServerRequestHandler = Box<dyn Fn(&Value, &str, &Value) + Send + Sync>;

/// Handlers for the two inbound shapes that are not answers to us.
pub struct ClientHandlers {
    pub on_notification: NotificationHandler,
    pub on_server_request: ServerRequestHandler,
}

impl std::fmt::Debug for ClientHandlers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ClientHandlers")
    }
}

#[derive(Debug)]
pub struct JsonRpcClient {
    transport: Arc<dyn Transport>,
    next_id: AtomicU64,
    pending: Pending,
}

impl JsonRpcClient {
    #[must_use]
    pub fn new(transport: Arc<dyn Transport>) -> Arc<Self> {
        Arc::new(Self {
            transport,
            next_id: AtomicU64::new(1),
            pending: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Start the read pump. The handlers own everything that is not a reply.
    pub fn start(self: &Arc<Self>, handlers: ClientHandlers) {
        let client = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(value) = client.transport.recv().await {
                match JsonRpcMessage::from_value(&value) {
                    Some(JsonRpcMessage::Response { id, result, error }) => {
                        let Some(sender) = client
                            .pending
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .remove(&id_key(&id))
                        else {
                            continue;
                        };
                        let _ = sender.send(match error {
                            Some(error) => Err(error
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("the peer returned an error")
                                .to_string()),
                            None => Ok(result.unwrap_or(Value::Null)),
                        });
                    }
                    Some(JsonRpcMessage::Request { id, method, params }) => {
                        (handlers.on_server_request)(&id, &method, &params);
                    }
                    Some(JsonRpcMessage::Notification { method, params }) => {
                        (handlers.on_notification)(&method, &params);
                    }
                    // Not a JSON-RPC frame. Dropped rather than fatal: one odd line must not end a
                    // session whose other lines are fine.
                    None => {}
                }
            }
            // The stream ended. Everything still waiting must be told, or a caller awaits forever.
            let reason = client
                .transport
                .failure()
                .unwrap_or_else(|| "the transport closed".to_string());
            let drained: Vec<_> = client
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .drain()
                .collect();
            for (_, sender) in drained {
                let _ = sender.send(Err(reason.clone()));
            }
        });
    }

    /// Send a request and await its answer.
    ///
    /// # Errors
    ///
    /// The server's own error message, or the reason the transport ended.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id.to_string(), tx);
        let _request = PendingRequest {
            pending: &self.pending,
            id: id.to_string(),
        };
        self.transport
            .send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        rx.await
            .unwrap_or_else(|_| Err("the transport closed".to_string()))
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.transport
            .send(&json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    /// Answer a server request.
    pub fn respond(&self, id: &Value, result: Value) {
        self.transport
            .send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }

    pub fn close(&self) {
        self.transport.close();
    }

    pub async fn wait_for_exit(&self) -> Result<(), String> {
        self.transport.wait_for_exit().await
    }
}

/// JSON-RPC ids may be numbers or strings; both are correlated by their textual form so a server
/// that echoes `1` as `"1"` still resolves the right request.
fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// A transport whose two halves a test drives directly.
///
/// `pub(crate)` rather than `#[cfg(test)]`-private so `adapter.rs` can drive a whole session
/// through it: the alternative is a `codex` binary in every unit test, which makes the suite
/// unrunnable on a machine without the vendor CLI — and a suite that cannot run is not a suite.
#[derive(Debug)]
pub struct ScriptedTransport {
    sent: Mutex<Vec<Value>>,
    rx: tokio::sync::Mutex<tokio::sync::mpsc::UnboundedReceiver<Value>>,
    feed: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Value>>>,
    failure: Option<String>,
    closed: std::sync::atomic::AtomicBool,
}

impl ScriptedTransport {
    #[must_use]
    pub fn new(failure: Option<&str>) -> Arc<Self> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        Arc::new(Self {
            sent: Mutex::new(Vec::new()),
            rx: tokio::sync::Mutex::new(rx),
            feed: Mutex::new(Some(tx)),
            failure: failure.map(str::to_string),
            closed: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// Deliver an inbound frame.
    pub fn feed(&self, value: Value) {
        if let Some(tx) = self
            .feed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
        {
            let _ = tx.send(value);
        }
    }

    /// End the inbound stream, as a child exiting would.
    pub fn end(&self) {
        self.feed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }

    /// Everything the client wrote.
    #[must_use]
    pub fn sent(&self) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Wait until the client has written `n` messages, or give up. Returns whether it did.
    pub async fn wrote(&self, n: usize) -> bool {
        for _ in 0..400 {
            if self.sent().len() >= n {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        false
    }

    #[must_use]
    pub fn was_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[async_trait]
impl Transport for ScriptedTransport {
    fn send(&self, message: &Value) {
        self.sent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(message.clone());
    }
    async fn recv(&self) -> Option<Value> {
        self.rx.lock().await.recv().await
    }
    fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        self.end();
    }
    fn failure(&self) -> Option<String> {
        self.failure.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loopback(failure: Option<&str>) -> Arc<ScriptedTransport> {
        ScriptedTransport::new(failure)
    }

    fn handlers() -> ClientHandlers {
        ClientHandlers {
            on_notification: Box::new(|_, _| {}),
            on_server_request: Box::new(|_, _, _| {}),
        }
    }

    #[tokio::test]
    async fn issue_646_a_dropped_request_releases_its_pending_entry() {
        let transport = loopback(None);
        let client = JsonRpcClient::new(Arc::clone(&transport) as Arc<dyn Transport>);
        let requesting = Arc::clone(&client);
        let task =
            tokio::spawn(async move { requesting.request("turn/interrupt", json!({})).await });
        assert!(transport.wrote(1).await);
        assert_eq!(client.pending.lock().unwrap().len(), 1);
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(client.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_request_resolves_with_its_own_answer_and_not_another() {
        let transport = loopback(None);
        let client = JsonRpcClient::new(Arc::clone(&transport) as Arc<dyn Transport>);
        client.start(handlers());

        let pending = {
            let client = Arc::clone(&client);
            tokio::spawn(async move { client.request("thread/start", json!({})).await })
        };
        assert!(transport.wrote(1).await);
        // An answer to a request nobody made must not resolve ours.
        transport.feed(json!({ "jsonrpc": "2.0", "id": 99, "result": { "wrong": true } }));
        transport
            .feed(json!({ "jsonrpc": "2.0", "id": 1, "result": { "thread": { "id": "t-1" } } }));
        let answer = pending.await.unwrap().unwrap();
        assert_eq!(answer["thread"]["id"], json!("t-1"));
    }

    #[tokio::test]
    async fn a_server_error_reaches_the_caller_as_its_message() {
        let transport = loopback(None);
        let client = JsonRpcClient::new(Arc::clone(&transport) as Arc<dyn Transport>);
        client.start(handlers());
        let pending = {
            let client = Arc::clone(&client);
            tokio::spawn(async move { client.request("turn/start", json!({})).await })
        };
        assert!(transport.wrote(1).await);
        transport.feed(
            json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -1, "message": "no thread" } }),
        );
        assert_eq!(pending.await.unwrap().unwrap_err(), "no thread");
    }

    #[tokio::test]
    async fn a_transport_that_never_started_rejects_pending_requests_with_its_own_reason() {
        // The only way a spawn failure reaches the caller of `start()` intact: the generic
        // "transport closed" would hide `codex was not found on PATH`.
        let transport = loopback(Some("Codex CLI was not found on PATH"));
        let client = JsonRpcClient::new(Arc::clone(&transport) as Arc<dyn Transport>);
        client.start(handlers());
        let pending = {
            let client = Arc::clone(&client);
            tokio::spawn(async move { client.request("initialize", json!({})).await })
        };
        assert!(transport.wrote(1).await);
        transport.end();
        let err = pending.await.unwrap().unwrap_err();
        assert!(err.contains("not found on PATH"), "{err}");
    }

    #[tokio::test]
    async fn a_line_that_is_not_a_json_rpc_frame_is_dropped_rather_than_fatal() {
        let transport = loopback(None);
        let client = JsonRpcClient::new(Arc::clone(&transport) as Arc<dyn Transport>);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&seen);
        client.start(ClientHandlers {
            on_notification: Box::new(move |method, _| {
                sink.lock().unwrap().push(method.to_string())
            }),
            on_server_request: Box::new(|_, _, _| {}),
        });
        transport.feed(json!({ "hello": "world" }));
        transport.feed(json!({ "jsonrpc": "2.0", "method": "turn/started" }));
        for _ in 0..100 {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(&*seen.lock().unwrap(), &["turn/started".to_string()]);
    }
}
