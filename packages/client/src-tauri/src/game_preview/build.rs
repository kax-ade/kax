//! One-use admission from the host's main WebView. No frame-supplied command,
//! executable, output path or daemon credential is accepted by this command.
use crate::native_daemon::{Identity, Local, NativeService};
use serde_json::{json, Value};

#[tauri::command]
pub async fn game_preview_build_start(identity: Identity) -> Result<Value, String> {
    identity.context()?;
    if uuid::Uuid::parse_str(&identity.run_id).is_err() {
        return Err("Review the build again before starting it".into());
    }
    let mut local = Local::connect(identity, NativeService::GamePreview).await?;
    let result = local.call("build.start", json!({})).await;
    // The daemon binds accepted work to the quote's original public connection,
    // not to this short-lived native approval connection. No retry on ambiguity.
    local.close().await;
    result
}
