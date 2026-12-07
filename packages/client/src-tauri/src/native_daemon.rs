//! Authenticated local-daemon access shared by native preview surfaces.
//! Credentials and native surface addresses stay in this process.
use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, DaemonInfoCmd, PluginCall, PluginContextRef,
};
use cadre_transport::{Subscription, TransportClient, TransportClientOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;

#[derive(Clone, Copy)]
pub(crate) enum NativeService {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    GodotPlay,
    GamePreview,
}
impl NativeService {
    fn plugin_id(self) -> &'static str {
        match self {
            Self::GodotPlay => "cadre.godot-play",
            Self::GamePreview => "cadre.game-preview",
        }
    }
    fn contribution_id(self) -> &'static str {
        match self {
            Self::GodotPlay => "cadre.godot-play.service",
            Self::GamePreview => "cadre.game-preview.service",
        }
    }
    fn hello_name(self) -> &'static str {
        match self {
            Self::GodotPlay => "Godot Play native view",
            Self::GamePreview => "Game Preview native view",
        }
    }
    fn user_id(self) -> &'static str {
        match self {
            Self::GodotPlay => "cadre-godot-native",
            Self::GamePreview => "cadre-game-preview-native",
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Identity {
    pub machine_id: String,
    #[serde(
        default,
        deserialize_with = "cadre_protocol::serde_support::optional_non_null"
    )]
    pub session_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "cadre_protocol::serde_support::optional_non_null"
    )]
    pub workspace_path: Option<String>,
    pub instance_id: String,
    pub run_id: String,
}
impl Identity {
    pub(crate) fn context(&self) -> Result<PluginContextRef, String> {
        let scope = match (&self.session_id, &self.workspace_path) {
            (Some(session), None) => session,
            (None, Some(workspace)) => workspace,
            _ => return Err("Native previews require exactly one session or project scope".into()),
        };
        if [&self.run_id, scope, &self.instance_id, &self.machine_id]
            .iter()
            .any(|s| s.trim().is_empty() || s.len() > 4096 || s.contains('\0'))
        {
            return Err("Invalid native preview identity".into());
        }
        Ok(PluginContextRef {
            machine_id: self.machine_id.clone(),
            session_id: self.session_id.clone(),
            workspace_path: self.workspace_path.clone(),
        })
    }
}

/// Plugin calls awaiting the daemon's answer, keyed by request id.
type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

struct PendingReply {
    pending: Pending,
    id: String,
}
impl Drop for PendingReply {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

pub(crate) struct Local {
    transport: TransportClient,
    identity: Identity,
    service: NativeService,
    pending: Pending,
    _events: Subscription,
    _closed: Subscription,
}
#[derive(Deserialize)]
struct Lock {
    port: u16,
    token: String,
    nonce: String,
}
impl Drop for Local {
    fn drop(&mut self) {
        let transport = self.transport.clone();
        tauri::async_runtime::spawn(async move {
            transport.close().await;
        });
    }
}
impl Local {
    pub(crate) async fn close(&mut self) {
        self.transport.close().await;
    }
    pub(crate) async fn connect(
        identity: Identity,
        service: NativeService,
    ) -> Result<Self, String> {
        identity.context()?;
        let lock: Lock = serde_json::from_slice(
            &std::fs::read(crate::paths::state_dir()?.join("daemon.lock"))
                .map_err(|_| "The local daemon is not running")?,
        )
        .map_err(|_| "The local daemon lock is invalid")?;
        if lock.port == 0 || lock.token.is_empty() {
            return Err("The local daemon is not ready".into());
        }
        let transport = TransportClient::new(
            format!("ws://127.0.0.1:{}", lock.port),
            TransportClientOptions {
                connect_timeout_ms: 5000,
            },
        );
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let answers = Arc::clone(&pending);
        let (info_tx, info_rx) = oneshot::channel();
        let info_tx = Arc::new(Mutex::new(Some(info_tx)));
        let events = transport.on_event(Arc::new(move |event| match event {
            // The pre-auth answer from a current daemon is redacted (#995 §1); only the
            // authenticated one carries the nonce compared below.
            DaemonEvent::DaemonInfoResult(info)
                if info.nonce != cadre_protocol::DAEMON_INFO_REDACTED =>
            {
                if let Some(tx) = info_tx.lock().unwrap().take() {
                    let _ = tx.send(info.clone());
                }
            }
            DaemonEvent::PluginResult(result) => {
                if let Some(id) = &result.request_id {
                    if let Some(tx) = answers.lock().unwrap().remove(id) {
                        let _ = tx.send(Ok(result.result.clone().unwrap_or(Value::Null)));
                    }
                }
            }
            DaemonEvent::PluginError(error) => {
                if let Some(id) = &error.request_id {
                    if let Some(tx) = answers.lock().unwrap().remove(id) {
                        let _ = tx.send(Err(error.message.clone()));
                    }
                }
            }
            _ => {}
        }));
        let cancelled = Arc::clone(&pending);
        let closed = transport.on_close(Arc::new(move |_| {
            for (_, tx) in cancelled.lock().unwrap().drain() {
                let _ = tx.send(Err("The local daemon disconnected".into()));
            }
        }));
        transport.connect().await.map_err(|e| e.to_string())?;
        // The token only once the listener proved it is the daemon the lock names (#995 §1).
        // Something else may hold the port; it gets neither the token nor the game.
        let url = format!("ws://127.0.0.1:{}", lock.port);
        let credentials = cadre_transport::LoopbackCredentials {
            token: lock.token,
            boot_nonce: Some(lock.nonce.clone()),
        };
        if let Err(err) = cadre_transport::present_loopback_token(
            &transport,
            &url,
            &credentials,
            ClientHello {
                r#type: ClientHello::TYPE.into(),
                name: service.hello_name().into(),
                user_id: service.user_id().into(),
                protocol_version: Some(cadre_transport::PROTOCOL_VERSION.into()),
                supported_contribution_kinds: None,
                token: None,
            },
            cadre_transport::IDENTITY_TIMEOUT_MS,
        )
        .await
        {
            transport.close().await;
            return Err(err.to_string());
        }
        // Asked again after authentication: the pre-auth answer is redacted, and the nonce
        // compared below must be the authenticated one.
        transport.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
            r#type: DaemonInfoCmd::TYPE.into(),
        }));
        let info = match tokio::time::timeout(Duration::from_secs(5), info_rx).await {
            Ok(Ok(info)) => info,
            _ => {
                transport.close().await;
                return Err("Local daemon handshake timed out or failed".into());
            }
        };
        if info.nonce != lock.nonce || info.machine_id.as_deref() != Some(&identity.machine_id) {
            transport.close().await;
            return Err(
                "Native preview can only display games from this desktop's local daemon".into(),
            );
        }
        Ok(Self {
            transport,
            identity,
            service,
            pending,
            _events: events,
            _closed: closed,
        })
    }
    pub(crate) async fn call(&mut self, method: &str, extra: Value) -> Result<Value, String> {
        self.call_classified(method, extra)
            .await
            .map_err(|error| error.message)
    }
    pub(crate) async fn call_classified(
        &mut self,
        method: &str,
        extra: Value,
    ) -> Result<Value, CallFailure> {
        let context = self.identity.context().map_err(CallFailure::definite)?;
        let mut params = extra;
        let object = params
            .as_object_mut()
            .ok_or_else(|| CallFailure::definite("Malformed native preview request"))?;
        object.insert("runId".into(), json!(self.identity.run_id));
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        // Dropping a call future must release its sender even when the daemon
        // remains connected and never sends a reply.
        let pending_reply = PendingReply {
            pending: self.pending.clone(),
            id: id.clone(),
        };
        self.transport.send(&ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: self.service.plugin_id().into(),
            contribution_id: self.service.contribution_id().into(),
            instance_id: Some(self.identity.instance_id.clone()),
            context,
            method: method.into(),
            params: Some(params),
            request_id: Some(id.clone()),
        }));
        let reply = tokio::time::timeout(Duration::from_secs(5), rx).await;
        drop(pending_reply);
        let envelope = reply
            .map_err(|_| CallFailure::unknown("Native preview request timed out"))?
            .map_err(|_| CallFailure::unknown("Native preview disconnected"))?
            .map_err(CallFailure::unknown)?;
        if envelope["ok"] == true {
            Ok(envelope["value"].clone())
        } else {
            Err(CallFailure {
                completion_unknown: envelope["error"]["code"] == "VALUES_COMPLETION_UNKNOWN",
                message: envelope["error"]["message"]
                    .as_str()
                    .unwrap_or("Native preview request failed")
                    .into(),
            })
        }
    }
}

pub(crate) struct CallFailure {
    pub message: String,
    pub completion_unknown: bool,
}
impl CallFailure {
    fn unknown(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            completion_unknown: true,
        }
    }
    fn definite(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            completion_unknown: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{future::Future, task::Poll};

    #[tokio::test]
    async fn cancelled_calls_release_their_pending_reply_without_disconnect() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let mut local = Local {
            transport: TransportClient::new("ws://127.0.0.1:1", TransportClientOptions::default()),
            identity: Identity {
                machine_id: "machine".into(),
                session_id: Some("session".into()),
                workspace_path: None,
                instance_id: "instance".into(),
                run_id: "run".into(),
            },
            service: NativeService::GodotPlay,
            pending: pending.clone(),
            _events: Subscription::noop(),
            _closed: Subscription::noop(),
        };
        for _ in 0..32 {
            let mut request = Box::pin(local.call("run.surface", json!({})));
            std::future::poll_fn(|cx| {
                assert!(request.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            assert_eq!(pending.lock().unwrap().len(), 1);
            drop(request);
            assert!(pending.lock().unwrap().is_empty());
        }
    }
}
