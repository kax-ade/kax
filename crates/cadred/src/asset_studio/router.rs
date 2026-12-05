//! Generic wire reply and binary download-chunk helpers for plugin service calls.

use cadre_fs::ReplyContext;
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, PluginCall, PluginError, PluginResult,
};

use super::StudioResult;

/// Canonical plugin id for the bundled 2D Asset Studio native plugin package.
pub const ASSET_STUDIO_PLUGIN_ID: &str = "cadre.asset-studio";

/// Wire type on each binary chunk of a plugin download.
pub const ASSET_STUDIO_DOWNLOAD_CHUNK: &str = "plugin.chunk";

/// Chunk size emitted onto `ReplyContext::reply_binary` (256 KiB).
pub const DOWNLOAD_CHUNK_BYTES: usize = 256 * 1024;

/// Bytes in, [`DOWNLOAD_CHUNK_BYTES`] frames out, the last one marked `final`. Frames precede the
/// result, which states how many there were. An empty file sends none and reports `chunks: 0`.
pub(crate) struct DownloadStream<'a> {
    ctx: &'a dyn ReplyContext,
    call: &'a PluginCall,
    pending: Vec<u8>,
    seq: i64,
    sent: u64,
}

impl<'a> DownloadStream<'a> {
    pub(crate) fn new(ctx: &'a dyn ReplyContext, call: &'a PluginCall) -> Self {
        Self {
            ctx,
            call,
            pending: Vec::new(),
            seq: 0,
            sent: 0,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        while self.pending.len() > DOWNLOAD_CHUNK_BYTES {
            let chunk: Vec<u8> = self.pending.drain(..DOWNLOAD_CHUNK_BYTES).collect();
            self.emit(&chunk, false);
        }
    }

    pub(crate) fn finish(mut self) -> (i64, u64) {
        if !self.pending.is_empty() {
            let last = std::mem::take(&mut self.pending);
            self.emit(&last, true);
        }
        (self.seq, self.sent)
    }

    fn emit(&mut self, chunk: &[u8], final_frame: bool) {
        self.ctx.reply_binary(
            BinaryFrameHeader {
                r#type: ASSET_STUDIO_DOWNLOAD_CHUNK.to_string(),
                request_id: self.call.request_id.clone().unwrap_or_default(),
                machine_id: Some(self.call.context.machine_id.clone()),
                session_id: self.call.context.session_id.clone(),
                seq: Some(self.seq),
                r#final: Some(final_frame),
                content_type: Some("application/octet-stream".to_string()),
                cols: None,
                error: None,
                rows: None,
                truncated: None,
            },
            chunk,
        );
        self.seq += 1;
        self.sent += chunk.len() as u64;
    }
}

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
