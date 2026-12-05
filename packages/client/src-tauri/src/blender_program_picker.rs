//! A fixed path-only dialog. No filesystem access, execution or general dialog ACL for the page.
#[cfg(any(target_os = "macos", windows))]
use tauri_plugin_dialog::DialogExt;

/// Called on Tauri's blocking pool: blocking_pick_file schedules the dialog on the main thread.
pub fn pick(app: &tauri::AppHandle) -> Option<String> {
    #[cfg(any(target_os = "macos", windows))]
    {
        let dialog = app
            .dialog()
            .file()
            .set_title("Choose Blender application or executable");
        #[cfg(windows)]
        let dialog = dialog.add_filter("Blender executable", &["exe"]);
        let picked = dialog.blocking_pick_file()?;
        Some(picked.into_path().ok()?.to_string_lossy().into_owned())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = app;
        None
    }
}
