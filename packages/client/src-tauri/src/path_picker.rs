use tauri_plugin_dialog::DialogExt;

/// Return one user-selected path. No starting path, filesystem access, or dialog ACL is exposed.
/// The command runs off the main thread; the blocking picker dispatches the native UI to it.
pub fn pick(window: &tauri::WebviewWindow, directory: bool) -> Result<Option<String>, String> {
    let dialog = window.dialog().file().set_parent(window);
    let picked = if directory {
        dialog.blocking_pick_folder()
    } else {
        dialog.blocking_pick_file()
    };
    picked
        .map(|selection| {
            selection
                .into_path()
                .map_err(|err| err.to_string())?
                .into_os_string()
                .into_string()
                .map_err(|_| "The chosen path is not valid Unicode.".to_owned())
        })
        .transpose()
}
