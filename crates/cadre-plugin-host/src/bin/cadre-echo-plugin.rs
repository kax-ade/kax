//! `cadre-echo-plugin` — reference native Rust plugin binary built on `cadre-plugin-sdk`.
//!
//! Used by `cadre-plugin-host` integration tests to prove the full microkernel loop end-to-end:
//! - Binary blob round-trips & streaming `ServiceChunk` progress
//! - Outbound `HostCall`s into kernel services (`cadre.fs`, `cadre.kv`)
//! - Plugin-to-plugin calls exclusively through the kernel Service Bus (`inject`-enforced)
//! - Middleware `service.before` hook interception (`Continue`, `Modify`, `Block`)

use async_trait::async_trait;
use cadre_plugin_sdk::{
    serve, CallRequest, CallResponse, DeliveredEvent, HookRequest, NativePlugin, PluginContext,
    PluginError, PluginHookDecision, PluginManifestInfo,
};
use serde_json::json;

struct EchoPlugin {
    plugin_id: String,
    service_id: String,
    enable_hook: bool,
}

#[async_trait]
impl NativePlugin for EchoPlugin {
    fn info(&self) -> PluginManifestInfo {
        PluginManifestInfo {
            plugin_id: self.plugin_id.clone(),
            plugin_version: "1.0.0".into(),
            services: vec![self.service_id.clone()],
            hooks: if self.enable_hook {
                vec!["service.before".into()]
            } else {
                vec![]
            },
        }
    }

    async fn call(
        &self,
        ctx: &PluginContext,
        req: CallRequest,
    ) -> Result<CallResponse, PluginError> {
        match req.method.as_str() {
            "echo" => {
                if req.params.get("stream").and_then(|v| v.as_bool()) == Some(true) {
                    let _ = ctx.send_chunk(
                        req.id,
                        0,
                        json!({ "stage": "halfway" }),
                        b"chunk-0".to_vec(),
                    );
                }
                Ok(CallResponse::with_blob(
                    json!({
                        "plugin": self.plugin_id,
                        "params": req.params,
                        "workspace": req.workspace,
                        "canWrite": req.can_write,
                        "hasSecret": req.secret.is_some(),
                        "callerPlugin": req.caller_plugin,
                    }),
                    req.blob,
                ))
            }
            "fs.read" => {
                let path = req
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| PluginError::invalid_params("missing `path`"))?;
                let bytes = ctx
                    .fs_read(path)
                    .await
                    .map_err(|e| PluginError::new("HOST_CALL_FAILED", e.to_string()))?;
                Ok(CallResponse::with_blob(
                    json!({ "len": bytes.len() }),
                    bytes,
                ))
            }
            "fs.write" => {
                let path = req
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| PluginError::invalid_params("missing `path`"))?;
                let bytes_written = ctx
                    .fs_write(path, req.blob)
                    .await
                    .map_err(|e| PluginError::new("HOST_CALL_FAILED", e.to_string()))?;
                Ok(CallResponse::json(
                    json!({ "ok": true, "bytesWritten": bytes_written }),
                ))
            }
            "kv.roundtrip" => {
                let key = req
                    .params
                    .get("key")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| PluginError::invalid_params("missing `key`"))?;
                let value = req.params.get("value").cloned().unwrap_or(json!(null));
                ctx.kv_set(key, value)
                    .await
                    .map_err(|e| PluginError::new("HOST_CALL_FAILED", e.to_string()))?;
                let got = ctx
                    .kv_get(key)
                    .await
                    .map_err(|e| PluginError::new("HOST_CALL_FAILED", e.to_string()))?;
                Ok(CallResponse::json(json!({ "stored": got })))
            }
            "peer.call" => {
                let target_service = req
                    .params
                    .get("service")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| PluginError::invalid_params("missing `service`"))?;
                let target_method = req
                    .params
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("echo");
                let nested = req.params.get("params").cloned().unwrap_or(json!({}));
                let reply = ctx
                    .call_service(target_service, target_method, nested)
                    .await
                    .map_err(|e| PluginError::new("PEER_CALL_FAILED", e.to_string()))?;
                Ok(CallResponse::with_blob(reply.value, reply.blob))
            }
            other => Err(PluginError::unknown_method(other)),
        }
    }

    async fn on_hook(&self, _ctx: &PluginContext, req: HookRequest) -> PluginHookDecision {
        if !self.enable_hook {
            return PluginHookDecision::Continue;
        }
        if req.payload.get("blockMe").and_then(|v| v.as_bool()) == Some(true) {
            return PluginHookDecision::Block {
                code: "HOOK_BLOCKED".into(),
                message: "blocked by echo guard hook".into(),
            };
        }
        if req.payload.get("tagMe").and_then(|v| v.as_bool()) == Some(true) {
            let mut next = req.payload.clone();
            if let Some(obj) = next.as_object_mut() {
                obj.insert("taggedBy".into(), json!(self.plugin_id));
            }
            return PluginHookDecision::Modify { payload: next };
        }
        PluginHookDecision::Continue
    }

    async fn on_event(&self, ctx: &PluginContext, event: DeliveredEvent) {
        if event.topic == "client.message.ping" {
            let context = event
                .payload
                .get("context")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let payload = event
                .payload
                .get("payload")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let _ = ctx.emit_client_event(
                "pong",
                context,
                json!({
                    "echoed": payload,
                    "from": self.plugin_id,
                }),
            );
        }
    }
}

#[tokio::main]
async fn main() {
    let plugin_id = std::env::var("CADRE_ECHO_PLUGIN_ID").unwrap_or_else(|_| "cadre.echo".into());
    let service_id =
        std::env::var("CADRE_ECHO_SERVICE_ID").unwrap_or_else(|_| format!("{plugin_id}.service"));
    let enable_hook = std::env::var("CADRE_ECHO_HOOK").as_deref() == Ok("1");
    let plugin = EchoPlugin {
        plugin_id,
        service_id,
        enable_hook,
    };
    if let Err(err) = serve(plugin).await {
        eprintln!("cadre-echo-plugin exited with error: {err}");
        std::process::exit(1);
    }
}
