//! Untrusted game WebViews. Only the main host can address these commands.
#[cfg(any(target_os = "macos", windows, test))]
pub(crate) mod guard;
#[cfg(any(target_os = "macos", windows))]
mod pressure;

#[cfg(any(target_os = "macos", windows, test))]
pub(crate) mod policy;
#[cfg(any(target_os = "macos", windows, test))]
mod requests;

#[cfg(any(target_os = "macos", windows))]
mod native;
#[cfg(any(target_os = "macos", windows))]
pub use native::*;

#[cfg(any(target_os = "macos", windows))]
mod build;
#[cfg(any(target_os = "macos", windows))]
pub use build::*;

#[cfg(not(any(target_os = "macos", windows)))]
mod unavailable {
    use serde_json::Value;
    #[tauri::command]
    pub async fn game_preview_build_start(identity: Value) -> Result<Value, String> {
        let _ = identity;
        Err("Build and preview requires the local Mac desktop".into())
    }
    #[tauri::command]
    pub async fn game_preview_attach(identity: Value) -> Result<(), String> {
        let _ = identity;
        Err("Game Preview currently requires the local Mac desktop".into())
    }
    #[tauri::command]
    pub async fn game_preview_viewport(run_id: String, viewport: Value) -> Result<(), String> {
        let _ = (run_id, viewport);
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_detach(run_id: String) -> Result<(), String> {
        let _ = run_id;
        Ok(())
    }
    #[tauri::command]
    pub async fn game_preview_capture(
        run_id: String,
        allow_hidden: Option<bool>,
    ) -> Result<Value, String> {
        let _ = (run_id, allow_hidden);
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_input(run_id: String, actions: Value) -> Result<Value, String> {
        let _ = (run_id, actions);
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_record_start(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_record_stop(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_record_replay(
        run_id: String,
        recording: Value,
    ) -> Result<Value, String> {
        let _ = (run_id, recording);
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_observe(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Native game preview is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_controls(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Native Live controls are unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_telemetry(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Native game preview telemetry is unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_control(run_id: String, command: Value) -> Result<Value, String> {
        let _ = (run_id, command);
        Err("Native Live controls are unavailable".into())
    }
    #[tauri::command]
    pub async fn game_preview_source_prepare(run_id: String) -> Result<Value, String> {
        let _ = run_id;
        Err("Source values require the local Mac desktop".into())
    }
    #[tauri::command]
    pub async fn game_preview_source_save(run_id: String, token: String) -> Result<Value, String> {
        let _ = (run_id, token);
        Err("Source values require the local Mac desktop".into())
    }
    pub fn window_closed(_: &str) {}
}
#[cfg(not(any(target_os = "macos", windows)))]
pub use unavailable::*;
