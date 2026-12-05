//! Unified bidirectional binary-capable Plugin IPC (protocol v2).
//!
//! Built on the exact same length-prefixed binary framing as v1:
//!
//! ```text
//! u32 BE json_len (<= MAX_JSON_BYTES) | u32 BE blob_len (<= MAX_BLOB_BYTES) | json | blob
//! ```
//!
//! Unlike v1 (request/response only, daemon -> worker), v2 is full-duplex and multiplexed over a
//! single stdio pipe pair:
//!
//! - **Kernel -> Worker:** `hello`, `service.call`, `service.cancel`, `hook.invoke`,
//!   `event.deliver`, `host.result`, `host.error`, `shutdown`.
//! - **Worker -> Kernel:** `hello.ok`, `service.result`, `service.error`, `service.chunk`,
//!   `host.call` (invoking built-in kernel services or another injected plugin via the kernel
//!   Service Bus), `hook.outcome`, `event.publish`.
//!
//! Every secret field is redacted in [`std::fmt::Debug`] so credentials never leak into logs.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::{read_frame, write_frame, Frame};

/// Wire version negotiated in [`V2Message::Hello`] / [`V2Message::HelloOk`].
pub const PROTOCOL_VERSION_V2: u32 = 2;

/// Kernel-authenticated caller context attached to every [`V2Message::ServiceCall`] and
/// inherited automatically by outbound [`V2Message::HostCall`]s via `parentCallId`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallerContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contribution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default)]
    pub is_relay: bool,
    #[serde(default)]
    pub supports_binary: bool,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub settings: Value,
}

/// Outcome returned by a middleware hook (`service.before`, `tool.before`, etc.).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum HookDecision {
    /// Proceed unchanged.
    Continue,
    /// Proceed with a replaced/modified JSON payload.
    Modify { payload: Value },
    /// Reject the intercepted call with a structured error.
    Block { code: String, message: String },
}

/// One typed control message carried in the JSON head of a v2 [`Frame`].
#[allow(clippy::large_enum_variant)]
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum V2Message {
    /// Kernel -> Worker handshake sent immediately after spawn.
    Hello {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        #[serde(rename = "pluginId")]
        plugin_id: String,
        #[serde(rename = "grantedServices", default)]
        granted_services: Vec<String>,
        #[serde(rename = "grantedPermissions", default)]
        granted_permissions: Vec<String>,
    },
    /// Worker -> Kernel handshake acknowledgement.
    HelloOk {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        #[serde(rename = "pluginId")]
        plugin_id: String,
        #[serde(rename = "pluginVersion")]
        plugin_version: String,
        #[serde(default)]
        services: Vec<String>,
        #[serde(default)]
        hooks: Vec<String>,
    },
    /// Kernel -> Worker authorized service method invocation.
    ///
    /// Authorization (`can_write`, `workspace`, `caller_plugin`, `secret`) was decided by the
    /// kernel Service Bus middleware before this message was framed.
    ServiceCall {
        id: u64,
        method: String,
        workspace: String,
        #[serde(rename = "canWrite")]
        can_write: bool,
        params: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        secret: Option<String>,
        #[serde(
            rename = "callerPlugin",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        caller_plugin: Option<String>,
        #[serde(default)]
        caller: CallerContext,
    },
    /// Worker -> Kernel streaming progress or binary chunk for an in-flight `ServiceCall`.
    ServiceChunk { id: u64, seq: u64, meta: Value },
    /// Worker -> Kernel successful reply for an in-flight `ServiceCall`.
    ServiceResult { id: u64, value: Value },
    /// Worker -> Kernel structured error reply for an in-flight `ServiceCall`.
    ServiceError {
        id: u64,
        code: String,
        message: String,
        #[serde(default)]
        retryable: bool,
    },
    /// Kernel -> Worker cooperative cancellation for an in-flight `ServiceCall`.
    ServiceCancel { id: u64 },
    /// Worker -> Kernel invocation of a kernel primitive (`cadre.fs`, `cadre.kv`, ...) or another
    /// plugin's service routed strictly through the kernel Service Bus (`inject`-enforced).
    ///
    /// Must name the active in-flight `parentCallId` whose kernel-authorized `(workspace, canWrite)`
    /// authority this host call inherits; the worker cannot escalate write access or escape the
    /// parent call's workspace.
    HostCall {
        id: u64,
        #[serde(rename = "parentCallId")]
        parent_call_id: u64,
        service: String,
        method: String,
        params: Value,
    },
    /// Kernel -> Worker successful reply to a `HostCall`.
    HostResult { id: u64, value: Value },
    /// Kernel -> Worker structured error reply to a `HostCall`.
    HostError {
        id: u64,
        code: String,
        message: String,
    },
    /// Kernel -> Worker middleware hook invocation.
    HookInvoke {
        id: u64,
        hook: String,
        #[serde(rename = "targetService")]
        target_service: String,
        #[serde(rename = "targetMethod")]
        target_method: String,
        workspace: String,
        #[serde(rename = "canWrite")]
        can_write: bool,
        payload: Value,
    },
    /// Worker -> Kernel decision for a `HookInvoke`.
    HookOutcome { id: u64, decision: HookDecision },
    /// Worker -> Kernel event publication on the Service Bus.
    EventPublish { topic: String, payload: Value },
    /// Kernel -> Worker subscribed event delivery from the Service Bus.
    EventDeliver {
        topic: String,
        #[serde(rename = "sourcePlugin")]
        source_plugin: String,
        payload: Value,
    },
    /// Kernel -> Worker graceful shutdown request.
    Shutdown,
}

impl std::fmt::Debug for V2Message {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ServiceCall {
                id,
                method,
                workspace,
                can_write,
                params,
                secret,
                caller_plugin,
                caller,
            } => f
                .debug_struct("ServiceCall")
                .field("id", id)
                .field("method", method)
                .field("workspace", workspace)
                .field("can_write", can_write)
                .field("params", params)
                .field("secret", &secret.as_ref().map(|_| "[REDACTED]"))
                .field("caller_plugin", caller_plugin)
                .field("caller", caller)
                .finish(),
            Self::Hello {
                protocol_version,
                plugin_id,
                granted_services,
                granted_permissions,
            } => f
                .debug_struct("Hello")
                .field("protocol_version", protocol_version)
                .field("plugin_id", plugin_id)
                .field("granted_services", granted_services)
                .field("granted_permissions", granted_permissions)
                .finish(),
            Self::HelloOk {
                protocol_version,
                plugin_id,
                plugin_version,
                services,
                hooks,
            } => f
                .debug_struct("HelloOk")
                .field("protocol_version", protocol_version)
                .field("plugin_id", plugin_id)
                .field("plugin_version", plugin_version)
                .field("services", services)
                .field("hooks", hooks)
                .finish(),
            Self::ServiceChunk { id, seq, meta } => f
                .debug_struct("ServiceChunk")
                .field("id", id)
                .field("seq", seq)
                .field("meta", meta)
                .finish(),
            Self::ServiceResult { id, value } => f
                .debug_struct("ServiceResult")
                .field("id", id)
                .field("value", value)
                .finish(),
            Self::ServiceError {
                id,
                code,
                message,
                retryable,
            } => f
                .debug_struct("ServiceError")
                .field("id", id)
                .field("code", code)
                .field("message", message)
                .field("retryable", retryable)
                .finish(),
            Self::ServiceCancel { id } => f.debug_struct("ServiceCancel").field("id", id).finish(),
            Self::HostCall {
                id,
                parent_call_id,
                service,
                method,
                params,
            } => f
                .debug_struct("HostCall")
                .field("id", id)
                .field("parent_call_id", parent_call_id)
                .field("service", service)
                .field("method", method)
                .field("params", params)
                .finish(),
            Self::HostResult { id, value } => f
                .debug_struct("HostResult")
                .field("id", id)
                .field("value", value)
                .finish(),
            Self::HostError { id, code, message } => f
                .debug_struct("HostError")
                .field("id", id)
                .field("code", code)
                .field("message", message)
                .finish(),
            Self::HookInvoke {
                id,
                hook,
                target_service,
                target_method,
                workspace,
                can_write,
                payload,
            } => f
                .debug_struct("HookInvoke")
                .field("id", id)
                .field("hook", hook)
                .field("target_service", target_service)
                .field("target_method", target_method)
                .field("workspace", workspace)
                .field("can_write", can_write)
                .field("payload", payload)
                .finish(),
            Self::HookOutcome { id, decision } => f
                .debug_struct("HookOutcome")
                .field("id", id)
                .field("decision", decision)
                .finish(),
            Self::EventPublish { topic, payload } => f
                .debug_struct("EventPublish")
                .field("topic", topic)
                .field("payload", payload)
                .finish(),
            Self::EventDeliver {
                topic,
                source_plugin,
                payload,
            } => f
                .debug_struct("EventDeliver")
                .field("topic", topic)
                .field("source_plugin", source_plugin)
                .field("payload", payload)
                .finish(),
            Self::Shutdown => write!(f, "Shutdown"),
        }
    }
}

/// A decoded v2 control message alongside its optional raw binary payload.
#[derive(Clone, PartialEq)]
pub struct V2Frame {
    pub msg: V2Message,
    pub blob: Vec<u8>,
}

impl std::fmt::Debug for V2Frame {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("V2Frame")
            .field("msg", &self.msg)
            .field("blob_len", &self.blob.len())
            .finish()
    }
}

impl V2Frame {
    #[must_use]
    pub fn new(msg: V2Message) -> Self {
        Self {
            msg,
            blob: Vec::new(),
        }
    }

    #[must_use]
    pub fn with_blob(msg: V2Message, blob: Vec<u8>) -> Self {
        Self { msg, blob }
    }
}

/// Write a v2 control message and optional binary blob onto `writer`.
///
/// # Errors
///
/// Fails with `InvalidData` when either payload exceeds the framing ceilings or on I/O errors.
pub async fn write_v2_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &V2Frame,
) -> std::io::Result<()> {
    let raw = Frame::encode(&frame.msg, frame.blob.clone())?;
    write_frame(writer, &raw).await
}

/// Read the next v2 control message and optional binary blob from `reader`.
///
/// Returns `Ok(None)` on a clean EOF before any header bytes.
///
/// # Errors
///
/// Fails on framing bound violations, invalid JSON, or I/O errors.
pub async fn read_v2_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<V2Frame>> {
    let Some(raw) = read_frame(reader).await? else {
        return Ok(None);
    };
    let msg = raw.decode::<V2Message>()?;
    Ok(Some(V2Frame {
        msg,
        blob: raw.blob,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn round_trips_v2_messages_and_binary_blobs_with_secret_redaction() {
        let (mut tx, mut rx) = tokio::io::duplex(64 * 1024);
        let call = V2Frame::with_blob(
            V2Message::ServiceCall {
                id: 7,
                method: "asset.import".into(),
                workspace: "/work/game".into(),
                can_write: true,
                params: json!({ "name": "hero.png" }),
                secret: Some("sk-super-secret".into()),
                caller_plugin: Some("cadre.asset-studio".into()),
                caller: CallerContext {
                    session_id: Some("s-1".into()),
                    connection_id: Some("c-1".into()),
                    instance_id: Some("inst-1".into()),
                    contribution_id: Some("cadre.asset-studio.editor".into()),
                    user_id: Some("u-owner".into()),
                    agent_session_id: Some("agent-1".into()),
                    role: Some("owner".into()),
                    is_relay: false,
                    supports_binary: true,
                    settings: json!({ "share": "owner" }),
                },
            },
            vec![0x89, b'P', b'N', b'G'],
        );
        let debug = format!("{call:?}");
        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains("sk-super-secret"));

        let hook = V2Frame::new(V2Message::HookOutcome {
            id: 9,
            decision: HookDecision::Block {
                code: "POLICY_DENY".into(),
                message: "blocked by guard".into(),
            },
        });
        write_v2_frame(&mut tx, &call).await.unwrap();
        write_v2_frame(&mut tx, &hook).await.unwrap();
        drop(tx);

        assert_eq!(read_v2_frame(&mut rx).await.unwrap(), Some(call));
        assert_eq!(read_v2_frame(&mut rx).await.unwrap(), Some(hook));
        assert_eq!(read_v2_frame(&mut rx).await.unwrap(), None);
    }
}
