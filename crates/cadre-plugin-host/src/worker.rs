//! Supervised out-of-process [`NativePluginWorker`] speaking Plugin IPC v2.
//!
//! Spawns a SHA-256 pinned native plugin binary (with `CREATE_NO_WINDOW` on Windows via
//! `cadre_process::command`), runs the `Hello` / `HelloOk` handshake, multiplexes concurrent
//! `ServiceCall`, `ServiceChunk`, `ServiceCancel`, `HookInvoke`, and `EventDeliver` frames, and
//! routes every worker-initiated `HostCall` directly through the kernel [`ServiceBus`] stamped
//! with `caller_plugin = Some(plugin_id)`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cadre_plugin_ipc::v2::{
    read_v2_frame, write_v2_frame, CallerContext, HookDecision, V2Frame, V2Message,
    PROTOCOL_VERSION_V2,
};
use serde_json::Value;
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, Mutex};

use crate::bus::{
    BusCall, BusChunk, BusError, BusResponse, ChunkSink, HookHandler, ServiceBus, ServiceHandler,
};
use crate::pin::{NativeExecutablePin, PinError};
use crate::scope::PluginScope;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// Errors spawning or handshaking a [`NativePluginWorker`].
#[derive(Debug, thiserror::Error)]
pub enum WorkerError {
    #[error(transparent)]
    Pin(#[from] PinError),
    #[error("failed to spawn native plugin `{plugin_id}`: {source}")]
    Spawn {
        plugin_id: String,
        #[source]
        source: std::io::Error,
    },
    #[error("native plugin `{plugin_id}` handshake failed: {reason}")]
    Handshake { plugin_id: String, reason: String },
}

/// Configuration for spawning one [`NativePluginWorker`].
#[derive(Clone, Debug)]
pub struct NativeWorkerConfig {
    pub plugin_id: String,
    pub pin: NativeExecutablePin,
    pub granted_services: Vec<String>,
    pub granted_permissions: Vec<String>,
    pub env: Vec<(String, String)>,
    pub call_timeout: Duration,
}

impl NativeWorkerConfig {
    #[must_use]
    pub fn new(plugin_id: impl Into<String>, pin: NativeExecutablePin) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            pin,
            granted_services: Vec::new(),
            granted_permissions: Vec::new(),
            env: Vec::new(),
            call_timeout: DEFAULT_CALL_TIMEOUT,
        }
    }
}

struct PendingCall {
    reply: oneshot::Sender<Result<BusResponse, BusError>>,
    chunk_sink: Option<ChunkSink>,
    /// Kernel-authorized workspace, write authority, and caller metadata inherited by any
    /// `HostCall` made while this `ServiceCall` is in flight.
    workspace: String,
    can_write: bool,
    caller: CallerContext,
}

/// Live handle to a supervised native plugin process.
#[derive(Clone)]
pub struct NativePluginWorker {
    inner: Arc<WorkerInner>,
}

struct WorkerInner {
    plugin_id: String,
    plugin_version: String,
    services: Vec<String>,
    hooks: Vec<String>,
    call_timeout: Duration,
    tx: mpsc::UnboundedSender<V2Frame>,
    next_id: AtomicU64,
    active_work: AtomicBool,
    shutting_down: AtomicBool,
    pending_calls: Mutex<HashMap<u64, PendingCall>>,
    pending_hooks: Mutex<HashMap<u64, oneshot::Sender<HookDecision>>>,
    child: Mutex<Option<Child>>,
}

impl NativePluginWorker {
    /// Spawn the pinned binary, run the v2 handshake, attach it to `scope` (so disposing `scope`
    /// shuts down and kills the worker cleanly), and route outbound `HostCall`s through `bus`.
    ///
    /// # Errors
    ///
    /// Returns [`WorkerError`] if verification, spawn, or the `Hello`/`HelloOk` handshake fails.
    pub async fn spawn(
        config: NativeWorkerConfig,
        bus: ServiceBus,
        scope: &PluginScope,
    ) -> Result<Self, WorkerError> {
        config.pin.verify()?;

        let mut cmd = cadre_process::tokio_command(&config.pin.path);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        for (k, v) in &config.env {
            cmd.env(k, v);
        }

        let mut child = cmd.spawn().map_err(|source| WorkerError::Spawn {
            plugin_id: config.plugin_id.clone(),
            source,
        })?;
        let mut stdin = child.stdin.take().ok_or_else(|| WorkerError::Handshake {
            plugin_id: config.plugin_id.clone(),
            reason: "child stdin unavailable".into(),
        })?;
        let mut stdout = child.stdout.take().ok_or_else(|| WorkerError::Handshake {
            plugin_id: config.plugin_id.clone(),
            reason: "child stdout unavailable".into(),
        })?;

        let hello = V2Frame::new(V2Message::Hello {
            protocol_version: PROTOCOL_VERSION_V2,
            plugin_id: config.plugin_id.clone(),
            granted_services: config.granted_services.clone(),
            granted_permissions: config.granted_permissions.clone(),
        });
        tokio::time::timeout(HANDSHAKE_TIMEOUT, write_v2_frame(&mut stdin, &hello))
            .await
            .map_err(|_| WorkerError::Handshake {
                plugin_id: config.plugin_id.clone(),
                reason: "timed out writing Hello".into(),
            })?
            .map_err(|err| WorkerError::Handshake {
                plugin_id: config.plugin_id.clone(),
                reason: format!("failed writing Hello: {err}"),
            })?;

        let reply = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_v2_frame(&mut stdout))
            .await
            .map_err(|_| WorkerError::Handshake {
                plugin_id: config.plugin_id.clone(),
                reason: "timed out waiting for HelloOk".into(),
            })?
            .map_err(|err| WorkerError::Handshake {
                plugin_id: config.plugin_id.clone(),
                reason: format!("failed reading HelloOk: {err}"),
            })?
            .ok_or_else(|| WorkerError::Handshake {
                plugin_id: config.plugin_id.clone(),
                reason: "worker closed stdout before HelloOk".into(),
            })?;

        let (plugin_version, services, hooks) = match reply.msg {
            V2Message::HelloOk {
                protocol_version,
                plugin_id,
                plugin_version,
                services,
                hooks,
            } => {
                if protocol_version != PROTOCOL_VERSION_V2 {
                    return Err(WorkerError::Handshake {
                        plugin_id: config.plugin_id,
                        reason: format!("protocol version mismatch: {protocol_version}"),
                    });
                }
                if plugin_id != config.plugin_id {
                    return Err(WorkerError::Handshake {
                        plugin_id: config.plugin_id,
                        reason: format!("worker claimed wrong plugin id `{plugin_id}`"),
                    });
                }
                (plugin_version, services, hooks)
            }
            other => {
                return Err(WorkerError::Handshake {
                    plugin_id: config.plugin_id,
                    reason: format!("expected HelloOk, got {other:?}"),
                });
            }
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<V2Frame>();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if write_v2_frame(&mut stdin, &frame).await.is_err() {
                    break;
                }
            }
        });

        let inner = Arc::new(WorkerInner {
            plugin_id: config.plugin_id.clone(),
            plugin_version,
            services,
            hooks,
            call_timeout: config.call_timeout,
            tx: tx.clone(),
            next_id: AtomicU64::new(1),
            active_work: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            pending_calls: Mutex::new(HashMap::new()),
            pending_hooks: Mutex::new(HashMap::new()),
            child: Mutex::new(Some(child)),
        });

        // Reader task: correlates ServiceResult/Error/Chunk, HookOutcome, EventPublish, and HostCall.
        let reader_inner = Arc::clone(&inner);
        let reader_bus = bus.clone();
        tokio::spawn(async move {
            while let Ok(Some(frame)) = read_v2_frame(&mut stdout).await {
                match frame.msg {
                    V2Message::ServiceResult { id, value } => {
                        if let Some(pending) = reader_inner.pending_calls.lock().await.remove(&id) {
                            let _ = pending
                                .reply
                                .send(Ok(BusResponse::with_blob(value, frame.blob)));
                        }
                    }
                    V2Message::ServiceError {
                        id,
                        code,
                        message,
                        retryable,
                    } => {
                        if let Some(pending) = reader_inner.pending_calls.lock().await.remove(&id) {
                            let mut err = BusError::new(code, message);
                            err.retryable = retryable;
                            let _ = pending.reply.send(Err(err));
                        }
                    }
                    V2Message::ServiceChunk { id, seq, meta } => {
                        let sink = reader_inner
                            .pending_calls
                            .lock()
                            .await
                            .get(&id)
                            .and_then(|p| p.chunk_sink.clone());
                        if let Some(sink) = sink {
                            sink(BusChunk {
                                seq,
                                meta,
                                blob: frame.blob,
                            });
                        }
                    }
                    V2Message::HookOutcome { id, decision } => {
                        if let Some(waiter) = reader_inner.pending_hooks.lock().await.remove(&id) {
                            let _ = waiter.send(decision);
                        }
                    }
                    V2Message::EventPublish { topic, payload } => {
                        if topic == "cadre.activity"
                            && !reader_inner.shutting_down.load(Ordering::SeqCst)
                        {
                            if let Some(active) = payload.get("active").and_then(Value::as_bool) {
                                reader_inner.active_work.store(active, Ordering::SeqCst);
                            }
                        }
                        reader_bus.publish_event(&topic, &reader_inner.plugin_id, &payload);
                    }
                    V2Message::HostCall {
                        id,
                        parent_call_id,
                        service,
                        method,
                        params,
                    } => {
                        let auth = reader_inner
                            .pending_calls
                            .lock()
                            .await
                            .get(&parent_call_id)
                            .map(|p| (p.workspace.clone(), p.can_write, p.caller.clone()));
                        let tx = reader_inner.tx.clone();
                        let Some((workspace, can_write, caller)) = auth else {
                            let _ = tx.send(V2Frame::new(V2Message::HostError {
                                id,
                                code: "FORBIDDEN".into(),
                                message: format!(
                                    "HostCall referenced unknown or inactive parentCallId {parent_call_id}"
                                ),
                            }));
                            continue;
                        };
                        let bus = reader_bus.clone();
                        let caller_plugin = reader_inner.plugin_id.clone();
                        let blob = frame.blob;
                        tokio::spawn(async move {
                            let outcome = bus
                                .dispatch(BusCall {
                                    service,
                                    method,
                                    workspace,
                                    can_write,
                                    params,
                                    blob,
                                    secret: None,
                                    caller_plugin: Some(caller_plugin),
                                    caller,
                                    chunk_sink: None,
                                })
                                .await;
                            let reply = match outcome {
                                Ok(res) => V2Frame::with_blob(
                                    V2Message::HostResult {
                                        id,
                                        value: res.value,
                                    },
                                    res.blob,
                                ),
                                Err(err) => V2Frame::new(V2Message::HostError {
                                    id,
                                    code: err.code,
                                    message: err.message,
                                }),
                            };
                            let _ = tx.send(reply);
                        });
                    }
                    _ => {}
                }
            }
            // Fail all in-flight calls if stdout closes unexpectedly.
            reader_inner.shutting_down.store(true, Ordering::SeqCst);
            reader_inner.active_work.store(false, Ordering::SeqCst);
            let mut calls = reader_inner.pending_calls.lock().await;
            for (_, pending) in calls.drain() {
                let _ = pending.reply.send(Err(BusError::unavailable(format!(
                    "native plugin `{}` exited unexpectedly",
                    reader_inner.plugin_id
                ))));
            }
            let mut hooks = reader_inner.pending_hooks.lock().await;
            for (_, waiter) in hooks.drain() {
                let _ = waiter.send(HookDecision::Continue);
            }
        });

        // Tie worker lifecycle to `scope` so `scope.dispose()` terminates the child cleanly.
        let shutdown_inner = Arc::clone(&inner);
        scope.on_dispose(move || {
            shutdown_inner.shutting_down.store(true, Ordering::SeqCst);
            shutdown_inner.active_work.store(false, Ordering::SeqCst);
            let _ = shutdown_inner.tx.send(V2Frame::new(V2Message::Shutdown));
            if let Ok(mut guard) = shutdown_inner.child.try_lock() {
                if let Some(mut child) = guard.take() {
                    tokio::spawn(async move {
                        let _ =
                            tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
                        let _ = child.start_kill();
                    });
                }
            }
        });

        Ok(Self { inner })
    }

    #[must_use]
    pub fn plugin_id(&self) -> &str {
        &self.inner.plugin_id
    }

    #[must_use]
    pub fn plugin_version(&self) -> &str {
        &self.inner.plugin_version
    }

    #[must_use]
    pub fn services(&self) -> &[String] {
        &self.inner.services
    }

    #[must_use]
    pub fn hooks(&self) -> &[String] {
        &self.inner.hooks
    }

    /// Whether the worker has advertised active supervised background work via `cadre.activity`.
    #[must_use]
    pub fn has_active_work(&self) -> bool {
        !self.inner.shutting_down.load(Ordering::SeqCst)
            && self.inner.active_work.load(Ordering::SeqCst)
    }

    /// Deliver a subscribed event onto the worker's stdin.
    pub fn deliver_event(&self, topic: &str, source_plugin: &str, payload: &Value) {
        let _ = self.inner.tx.send(V2Frame::new(V2Message::EventDeliver {
            topic: topic.to_owned(),
            source_plugin: source_plugin.to_owned(),
            payload: payload.clone(),
        }));
    }

    /// Ask the worker to cancel an in-flight call id.
    pub fn cancel_call(&self, call_id: u64) {
        let _ = self
            .inner
            .tx
            .send(V2Frame::new(V2Message::ServiceCancel { id: call_id }));
    }

    /// Gracefully shut down the worker process.
    pub async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        self.inner.active_work.store(false, Ordering::SeqCst);
        let _ = self.inner.tx.send(V2Frame::new(V2Message::Shutdown));
        if let Some(mut child) = self.inner.child.lock().await.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            let _ = child.start_kill();
        }
    }
}

#[async_trait]
impl ServiceHandler for NativePluginWorker {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner.pending_calls.lock().await.insert(
            id,
            PendingCall {
                reply: reply_tx,
                chunk_sink: call.chunk_sink,
                workspace: call.workspace.clone(),
                can_write: call.can_write,
                caller: call.caller.clone(),
            },
        );
        let frame = V2Frame::with_blob(
            V2Message::ServiceCall {
                id,
                method: call.method,
                workspace: call.workspace,
                can_write: call.can_write,
                params: call.params,
                secret: call.secret,
                caller_plugin: call.caller_plugin,
                caller: call.caller,
            },
            call.blob,
        );
        if self.inner.tx.send(frame).is_err() {
            self.inner.pending_calls.lock().await.remove(&id);
            return Err(BusError::unavailable(format!(
                "native plugin `{}` is no longer running",
                self.inner.plugin_id
            )));
        }
        match tokio::time::timeout(self.inner.call_timeout, reply_rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(BusError::unavailable(format!(
                "native plugin `{}` closed before replying",
                self.inner.plugin_id
            ))),
            Err(_) => {
                self.inner.pending_calls.lock().await.remove(&id);
                self.cancel_call(id);
                Err(BusError::new(
                    "TIMEOUT",
                    format!(
                        "native plugin `{}` timed out after {}s",
                        self.inner.plugin_id,
                        self.inner.call_timeout.as_secs()
                    ),
                ))
            }
        }
    }
}

#[async_trait]
impl HookHandler for NativePluginWorker {
    async fn invoke(
        &self,
        hook: &str,
        target_service: &str,
        target_method: &str,
        workspace: &str,
        can_write: bool,
        payload: Value,
    ) -> HookDecision {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.inner.pending_hooks.lock().await.insert(id, tx);
        let sent = self.inner.tx.send(V2Frame::new(V2Message::HookInvoke {
            id,
            hook: hook.to_owned(),
            target_service: target_service.to_owned(),
            target_method: target_method.to_owned(),
            workspace: workspace.to_owned(),
            can_write,
            payload,
        }));
        if sent.is_err() {
            self.inner.pending_hooks.lock().await.remove(&id);
            return HookDecision::Continue;
        }
        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Ok(Ok(decision)) => decision,
            _ => {
                self.inner.pending_hooks.lock().await.remove(&id);
                HookDecision::Continue
            }
        }
    }
}
