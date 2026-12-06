//! Generic wire reply helpers for plugin service calls.

use cadre_fs::ReplyContext;
use cadre_protocol::generated::{DaemonEvent, PluginCall, PluginError, PluginResult};

use super::StudioResult;

/// Canonical plugin id for the bundled 2D Asset Studio native plugin package.
pub const ASSET_STUDIO_PLUGIN_ID: &str = "cadre.asset-studio";

/// Emit a structured `plugin.result` envelope (`{ ok: true, value }` or `{ ok: false, error }`).
pub fn reply(ctx: &dyn ReplyContext, call: &PluginCall, outcome: StudioResult<serde_json::Value>) {
    let result = match outcome {
        Ok(value) => serde_json::json!({ "ok": true, "value": value }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    ctx.reply(DaemonEvent::PluginResult(PluginResult {
        r#type: PluginResult::TYPE.to_string(),
        request_id: call.request_id.clone(),
        context: call.context.clone(),
        plugin_id: call.plugin_id.clone(),
        contribution_id: call.contribution_id.clone(),
        instance_id: call.instance_id.clone(),
        result: Some(result),
    }));
}

/// A call this daemon cannot route at all — no such plugin, or the plugin is disabled.
pub fn reply_unroutable(ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
    ctx.reply(DaemonEvent::PluginError(PluginError {
        r#type: PluginError::TYPE.to_string(),
        request_id: call.request_id.clone(),
        context: call.context.clone(),
        plugin_id: call.plugin_id.clone(),
        contribution_id: call.contribution_id.clone(),
        instance_id: call.instance_id.clone(),
        message: message.to_string(),
    }));
}
