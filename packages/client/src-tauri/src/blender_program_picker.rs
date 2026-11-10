//! A fixed path-only dialog. No filesystem access, execution or general dialog ACL for the page.
#[cfg(target_os = "macos")]
use tauri_plugin_dialog::DialogExt;

/// Called on Tauri's blocking pool: blocking_pick_file schedules the dialog on the main thread.
pub fn pick(app: &tauri::AppHandle) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let picked = app
            .dialog()
            .file()
            .set_title("Choose Blender application or executable")
            .blocking_pick_file()?;
        Some(picked.into_path().ok()?.to_string_lossy().into_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        None
    }
}
