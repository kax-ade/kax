//! Minimal Rust SDK for native out-of-process CADRE plugins.
//!
//! Implement [`NativePlugin`] and call [`serve`] from `main()`. The runtime handles:
//! - Protocol v2 handshake (`Hello` / `HelloOk`) over stdin/stdout binary-framed IPC
//! - Concurrent multiplexed `ServiceCall` dispatch with cooperative per-call cancellation
//! - Outbound `HostCall` requests into kernel services (`cadre.fs`, `cadre.kv`, `cadre.tools`,
//!   etc.) and other injected plugins routed exclusively through the kernel Service Bus
//! - Streaming `ServiceChunk` replies with optional zero-copy binary blobs
//! - Middleware hooks (`HookInvoke` -> `HookDecision`) and pub/sub events (`EventDeliver`)
//! - Graceful shutdown on `Shutdown` or stdin EOF

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use cadre_plugin_ipc::v2::{
    read_v2_frame, write_v2_frame, CallerContext, HookDecision, V2Frame, V2Message,
    PROTOCOL_VERSION_V2,
};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot, Mutex};

pub use cadre_plugin_ipc::v2::CallerContext as PluginCallerContext;
pub use cadre_plugin_ipc::v2::HookDecision as PluginHookDecision;

/// Errors returned by [`serve`] or [`PluginContext`] host calls.
#[derive(Debug, thiserror::Error)]
pub enum SdkError {
    #[error("ipc io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("protocol handshake failed: {0}")]
    Handshake(String),
    #[error("host channel closed")]
    Closed,
    #[error("host call failed ({code}): {message}")]
    HostCall { code: String, message: String },
}

/// Static identity metadata advertised during `HelloOk`.
#[derive(Clone, Debug)]
pub struct PluginManifestInfo {
    pub plugin_id: String,
    pub plugin_version: String,
    pub services: Vec<String>,
    pub hooks: Vec<String>,
}

/// One authorized service invocation delivered to [`NativePlugin::call`].
#[derive(Clone, Debug)]
pub struct CallRequest {
    pub id: u64,
    pub method: String,
    pub workspace: String,
    pub can_write: bool,
    pub params: Value,
    pub blob: Vec<u8>,
    pub secret: Option<String>,
    pub caller_plugin: Option<String>,
    pub caller: CallerContext,
}

/// Successful reply returned by [`NativePlugin::call`].
#[derive(Clone, Debug, Default)]
pub struct CallResponse {
    pub value: Value,
    pub blob: Vec<u8>,
}

impl CallResponse {
    #[must_use]
    pub fn json(value: Value) -> Self {
        Self {
            value,
            blob: Vec::new(),
        }
    }

    #[must_use]
    pub fn with_blob(value: Value, blob: Vec<u8>) -> Self {
        Self { value, blob }
    }
}

/// Structured error returned by [`NativePlugin::call`].
#[derive(Clone, Debug, thiserror::Error)]
#[error("{code}: {message}")]
pub struct PluginError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl PluginError {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable: false,
        }
    }

    #[must_use]
    pub fn retryable(mut self) -> Self {
        self.retryable = true;
        self
    }

    #[must_use]
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new("INVALID_PARAMS", message)
    }

    #[must_use]
    pub fn unknown_method(method: &str) -> Self {
        Self::new("UNKNOWN_METHOD", format!("unknown method: {method}"))
    }

    #[must_use]
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("FORBIDDEN", message)
    }
}

/// Inbound middleware hook invocation delivered to [`NativePlugin::on_hook`].
#[derive(Clone, Debug)]
pub struct HookRequest {
    pub id: u64,
    pub hook: String,
    pub target_service: String,
    pub target_method: String,
    pub workspace: String,
    pub can_write: bool,
    pub payload: Value,
}

/// Subscribed Service Bus event delivered to [`NativePlugin::on_event`].
#[derive(Clone, Debug)]
pub struct DeliveredEvent {
    pub topic: String,
    pub source_plugin: String,
    pub payload: Value,
}

/// Response from a `HostCall` made via [`PluginContext::call_service`].
#[derive(Clone, Debug)]
pub struct HostResponse {
    pub value: Value,
    pub blob: Vec<u8>,
}

type PendingHostMap = Mutex<HashMap<u64, oneshot::Sender<Result<HostResponse, SdkError>>>>;

/// Runtime handle handed to every plugin callback for calling kernel services, calling injected
/// peer plugins via the Service Bus, emitting chunks/events, and checking cancellation.
#[derive(Clone)]
pub struct PluginContext {
    plugin_id: String,
    active_call_id: Option<u64>,
    granted_services: Arc<HashSet<String>>,
    granted_permissions: Arc<HashSet<String>>,
    tx: mpsc::UnboundedSender<V2Frame>,
    next_host_id: Arc<AtomicU64>,
    pending_host: Arc<PendingHostMap>,
    cancelled: Arc<Mutex<HashSet<u64>>>,
}

impl PluginContext {
    #[must_use]
    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    #[must_use]
    pub fn has_service(&self, service: &str) -> bool {
        self.granted_services.contains(service)
    }

    #[must_use]
    pub fn has_permission(&self, permission: &str) -> bool {
        self.granted_permissions.contains(permission)
    }

    /// Per-plugin isolated persistent state directory assigned by the kernel (`CADRE_PLUGIN_STATE_DIR`).
    #[must_use]
    pub fn state_dir(&self) -> Option<PathBuf> {
        std::env::var_os("CADRE_PLUGIN_STATE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }

    /// Local machine identifier stamped by the kernel (`CADRE_MACHINE_ID`).
    #[must_use]
    pub fn machine_id(&self) -> Option<String> {
        std::env::var("CADRE_MACHINE_ID")
            .ok()
            .filter(|v| !v.is_empty())
    }

    /// Check whether the kernel requested cooperative cancellation for `call_id`.
    pub async fn is_cancelled(&self, call_id: u64) -> bool {
        self.cancelled.lock().await.contains(&call_id)
    }

    /// Stream an intermediate chunk (metadata + optional binary blob) for an active call.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::Closed`] if the kernel connection closed.
    pub fn send_chunk(
        &self,
        call_id: u64,
        seq: u64,
        meta: Value,
        blob: Vec<u8>,
    ) -> Result<(), SdkError> {
        self.tx
            .send(V2Frame::with_blob(
                V2Message::ServiceChunk {
                    id: call_id,
                    seq,
                    meta,
                },
                blob,
            ))
            .map_err(|_| SdkError::Closed)
    }

    /// Publish a topic event onto the kernel Service Bus.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::Closed`] if the kernel connection closed.
    pub fn emit_event(&self, topic: impl Into<String>, payload: Value) -> Result<(), SdkError> {
        self.tx
            .send(V2Frame::new(V2Message::EventPublish {
                topic: topic.into(),
                payload,
            }))
            .map_err(|_| SdkError::Closed)
    }

    /// Push a plugin-owned `plugin.event` broadcast to authorized CADRE clients (`#120`).
    /// The kernel validates `topic` and stamps this plugin's authenticated `pluginId`.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::Closed`] if the kernel connection closed.
    pub fn emit_client_event(
        &self,
        topic: impl Into<String>,
        context: Value,
        payload: Value,
    ) -> Result<(), SdkError> {
        self.emit_event(
            "client.event",
            json!({
                "topic": topic.into(),
                "context": context,
                "payload": payload,
            }),
        )
    }

    /// Call a kernel service (`cadre.fs`, `cadre.kv`, ...) or another injected plugin service
    /// exclusively through the kernel Service Bus, inheriting the active call's workspace and
    /// write authority from the kernel.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::HostCall`] if called outside an active `ServiceCall` or if the kernel
    /// or target plugin refuses/fails the call.
    pub async fn call_service(
        &self,
        service: impl Into<String>,
        method: impl Into<String>,
        params: Value,
    ) -> Result<HostResponse, SdkError> {
        self.call_service_with_blob(service, method, params, Vec::new())
            .await
    }

    /// Variant of [`Self::call_service`] attaching a raw binary payload.
    ///
    /// # Errors
    ///
    /// Returns [`SdkError::HostCall`] if called outside an active `ServiceCall` or if the kernel
    /// or target plugin refuses/fails the call.
    pub async fn call_service_with_blob(
        &self,
        service: impl Into<String>,
        method: impl Into<String>,
        params: Value,
        blob: Vec<u8>,
    ) -> Result<HostResponse, SdkError> {
        let Some(parent_call_id) = self.active_call_id else {
            return Err(SdkError::HostCall {
                code: "FORBIDDEN".into(),
                message: "call_service requires an active ServiceCall context".into(),
            });
        };
        let id = self.next_host_id.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = oneshot::channel();
        self.pending_host.lock().await.insert(id, reply_tx);
        let sent = self.tx.send(V2Frame::with_blob(
            V2Message::HostCall {
                id,
                parent_call_id,
                service: service.into(),
                method: method.into(),
                params,
            },
            blob,
        ));
        if sent.is_err() {
            self.pending_host.lock().await.remove(&id);
            return Err(SdkError::Closed);
        }
        reply_rx.await.map_err(|_| SdkError::Closed)?
    }

    /// Read a workspace-relative file through the kernel `cadre.fs` custody boundary.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.fs` is not granted, the path escapes the workspace, or the read fails.
    pub async fn fs_read(&self, rel_path: &str) -> Result<Vec<u8>, SdkError> {
        let res = self
            .call_service("cadre.fs", "read", json!({ "path": rel_path }))
            .await?;
        Ok(res.blob)
    }

    /// Write a workspace-relative file through the kernel `cadre.fs` custody boundary.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.fs` is not granted, the caller lacks write access, the path escapes the
    /// workspace, or the write fails.
    pub async fn fs_write(&self, rel_path: &str, bytes: Vec<u8>) -> Result<(), SdkError> {
        self.call_service_with_blob("cadre.fs", "write", json!({ "path": rel_path }), bytes)
            .await?;
        Ok(())
    }

    /// Read a plugin-scoped key from the kernel `cadre.kv` store.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.kv` is not granted or the host call fails.
    pub async fn kv_get(&self, key: &str) -> Result<Option<Value>, SdkError> {
        let res = self
            .call_service("cadre.kv", "get", json!({ "key": key }))
            .await?;
        if res.value.get("found").and_then(Value::as_bool) == Some(true) {
            Ok(Some(res.value.get("value").cloned().unwrap_or(Value::Null)))
        } else {
            Ok(None)
        }
    }

    /// Write a plugin-scoped key to the kernel `cadre.kv` store.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.kv` is not granted or the host call fails.
    pub async fn kv_set(&self, key: &str, value: Value) -> Result<(), SdkError> {
        self.call_service("cadre.kv", "set", json!({ "key": key, "value": value }))
            .await?;
        Ok(())
    }

    /// Read bounded session history events through the kernel `cadre.history` service.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.history` is not granted or the host call fails.
    pub async fn history_events(&self, session_id: &str) -> Result<Value, SdkError> {
        let res = self
            .call_service(
                "cadre.history",
                "session.events",
                json!({ "sessionId": session_id }),
            )
            .await?;
        Ok(res.value)
    }

    /// Invoke a cross-machine peer RPC through the kernel `cadre.peer` service.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.peer` is not granted or the peer call fails.
    pub async fn peer_call(&self, params: Value) -> Result<Value, SdkError> {
        let res = self.call_service("cadre.peer", "call", params).await?;
        Ok(res.value)
    }

    /// Query or drive sessions through the kernel `cadre.sessions` service.
    ///
    /// # Errors
    ///
    /// Fails if `cadre.sessions` is not granted or the host call fails.
    pub async fn sessions_call(&self, method: &str, params: Value) -> Result<Value, SdkError> {
        let res = self.call_service("cadre.sessions", method, params).await?;
        Ok(res.value)
    }
}

/// Trait implemented by every native Rust CADRE plugin.
#[async_trait]
pub trait NativePlugin: Send + Sync + 'static {
    /// Static metadata returned in the v2 handshake.
    fn info(&self) -> PluginManifestInfo;

    /// Handle one authorized service method invocation.
    async fn call(
        &self,
        ctx: &PluginContext,
        req: CallRequest,
    ) -> Result<CallResponse, PluginError>;

    /// Optionally intercept a Service Bus hook (`service.before`, `tool.before`, etc.).
    async fn on_hook(&self, _ctx: &PluginContext, _req: HookRequest) -> HookDecision {
        HookDecision::Continue
    }

    /// Optionally receive a subscribed Service Bus event.
    async fn on_event(&self, _ctx: &PluginContext, _event: DeliveredEvent) {}
}

/// Serve `plugin` over process stdin/stdout using Plugin IPC v2.
///
/// # Errors
///
/// Fails on handshake violation or fatal pipe I/O errors.
pub async fn serve<P: NativePlugin>(plugin: P) -> Result<(), SdkError> {
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    serve_io(plugin, stdin, stdout).await
}

/// Serve `plugin` over arbitrary async reader/writer streams (used by in-process tests and [`serve`]).
///
/// # Errors
///
/// Fails on handshake violation or fatal pipe I/O errors.
pub async fn serve_io<P, R, W>(plugin: P, mut reader: R, mut writer: W) -> Result<(), SdkError>
where
    P: NativePlugin,
    R: AsyncRead + Unpin + Send,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let Some(hello) = read_v2_frame(&mut reader).await? else {
        return Err(SdkError::Handshake("EOF before Hello".into()));
    };
    let (granted_services, granted_permissions) = match hello.msg {
        V2Message::Hello {
            protocol_version,
            plugin_id: expected_id,
            granted_services,
            granted_permissions,
        } => {
            if protocol_version != PROTOCOL_VERSION_V2 {
                return Err(SdkError::Handshake(format!(
                    "unsupported protocol version {protocol_version} (expected {PROTOCOL_VERSION_V2})"
                )));
            }
            let info = plugin.info();
            if !expected_id.is_empty() && expected_id != info.plugin_id {
                return Err(SdkError::Handshake(format!(
                    "kernel expected plugin `{expected_id}`, binary provides `{}`",
                    info.plugin_id
                )));
            }
            write_v2_frame(
                &mut writer,
                &V2Frame::new(V2Message::HelloOk {
                    protocol_version: PROTOCOL_VERSION_V2,
                    plugin_id: info.plugin_id,
                    plugin_version: info.plugin_version,
                    services: info.services,
                    hooks: info.hooks,
                }),
            )
            .await?;
            (
                granted_services.into_iter().collect::<HashSet<_>>(),
                granted_permissions.into_iter().collect::<HashSet<_>>(),
            )
        }
        other => {
            return Err(SdkError::Handshake(format!(
                "expected Hello, received {other:?}"
            )));
        }
    };

    let (tx, mut rx) = mpsc::unbounded_channel::<V2Frame>();
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if write_v2_frame(&mut writer, &frame).await.is_err() {
                break;
            }
        }
    });

    let plugin = Arc::new(plugin);
    let info = plugin.info();
    let pending_host: Arc<PendingHostMap> = Arc::new(Mutex::new(HashMap::new()));
    let cancelled: Arc<Mutex<HashSet<u64>>> = Arc::new(Mutex::new(HashSet::new()));
    let ctx = PluginContext {
        plugin_id: info.plugin_id,
        active_call_id: None,
        granted_services: Arc::new(granted_services),
        granted_permissions: Arc::new(granted_permissions),
        tx: tx.clone(),
        next_host_id: Arc::new(AtomicU64::new(1)),
        pending_host: Arc::clone(&pending_host),
        cancelled: Arc::clone(&cancelled),
    };

    while let Some(frame) = read_v2_frame(&mut reader).await? {
        match frame.msg {
            V2Message::ServiceCall {
                id,
                method,
                workspace,
                can_write,
                params,
                secret,
                caller_plugin,
                caller,
            } => {
                let plugin = Arc::clone(&plugin);
                let mut ctx = ctx.clone();
                ctx.active_call_id = Some(id);
                let tx = tx.clone();
                let cancelled = Arc::clone(&cancelled);
                let req = CallRequest {
                    id,
                    method,
                    workspace,
                    can_write,
                    params,
                    blob: frame.blob,
                    secret,
                    caller_plugin,
                    caller,
                };
                tokio::spawn(async move {
                    let reply = match plugin.call(&ctx, req).await {
                        Ok(res) => V2Frame::with_blob(
                            V2Message::ServiceResult {
                                id,
                                value: res.value,
                            },
                            res.blob,
                        ),
                        Err(err) => V2Frame::new(V2Message::ServiceError {
                            id,
                            code: err.code,
                            message: err.message,
                            retryable: err.retryable,
                        }),
                    };
                    cancelled.lock().await.remove(&id);
                    let _ = tx.send(reply);
                });
            }
            V2Message::ServiceCancel { id } => {
                cancelled.lock().await.insert(id);
            }
            V2Message::HostResult { id, value } => {
                if let Some(waiter) = pending_host.lock().await.remove(&id) {
                    let _ = waiter.send(Ok(HostResponse {
                        value,
                        blob: frame.blob,
                    }));
                }
            }
            V2Message::HostError { id, code, message } => {
                if let Some(waiter) = pending_host.lock().await.remove(&id) {
                    let _ = waiter.send(Err(SdkError::HostCall { code, message }));
                }
            }
            V2Message::HookInvoke {
                id,
                hook,
                target_service,
                target_method,
                workspace,
                can_write,
                payload,
            } => {
                let plugin = Arc::clone(&plugin);
                let ctx = ctx.clone();
                let tx = tx.clone();
                let req = HookRequest {
                    id,
                    hook,
                    target_service,
                    target_method,
                    workspace,
                    can_write,
                    payload,
                };
                tokio::spawn(async move {
                    let decision = plugin.on_hook(&ctx, req).await;
                    let _ = tx.send(V2Frame::new(V2Message::HookOutcome { id, decision }));
                });
            }
            V2Message::EventDeliver {
                topic,
                source_plugin,
                payload,
            } => {
                let plugin = Arc::clone(&plugin);
                let ctx = ctx.clone();
                let event = DeliveredEvent {
                    topic,
                    source_plugin,
                    payload,
                };
                tokio::spawn(async move {
                    plugin.on_event(&ctx, event).await;
                });
            }
            V2Message::Shutdown => break,
            _ => {}
        }
    }

    drop(tx);
    let _ = writer_task.await;
    Ok(())
}
