//! App commands do not inherit the plugin capability ACL. Admit only the host.
pub fn main_only<R, F>(
    commands: F,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        if invoke.message.webview_ref().label() != "main" {
            invoke
                .resolver
                .reject("This surface cannot call Cadre commands");
            return true;
        }
        commands(invoke)
    }
}
