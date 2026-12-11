//! Fixed engineering fixture, compiled out of the normal application.
use tauri::Manager;

pub fn start(app: &tauri::AppHandle) {
    if std::env::var("KAX_GODOT_PACKAGED_PROBE").as_deref() != Ok("1")
        || app.config().identifier != "dev.kax.godot-project-integration"
        || std::env::var("KAX_CONFIG_DIR").as_deref()
            != Ok("/private/tmp/kax-godot-play-evidence/packaged/state")
    {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(|webview| {
        extern "C" {
            fn kax_godot_packaged_probe_install(
                view: *mut std::ffi::c_void,
                source: *const u8,
                length: usize,
            );
        }
        let script = include_str!("../../examples/godot_packaged_probe.js");
        unsafe {
            kax_godot_packaged_probe_install(webview.inner(), script.as_ptr(), script.len());
        }
    });
}
