#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod argv;
mod exec;
mod paths;
mod reveal;

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tauri::Manager;

/// The whole boundary between the webview and the engine is these three commands. Deliberately
/// small: it is the layer that disappears if the engine ever moves in-process (design §10.2).
///
/// `app.security.csp` is currently `null`, so a compromised page can call these freely. That is why
/// `cadre_exec` refuses anything the argv allowlist does not recognise and `reveal_path` refuses
/// anything outside the state directory — neither trusts its caller.

/// Which Node runs the engine. Only needs to be *a* Node: the CLI it launches does its own
/// version-gated discovery for the daemon it spawns, so this is not the place to duplicate that.
fn node_exe() -> PathBuf {
    match env::var_os("CADRE_NODE") {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        // Bare name on purpose: `Command` resolves it through `PATH`, matching the CLI's PATH step.
        _ => PathBuf::from("node"),
    }
}

fn resolve_paths(app: &tauri::AppHandle) -> Result<paths::Paths, String> {
    let is_dev = cfg!(debug_assertions);
    let exe = env::current_exe().map_err(|err| format!("cannot locate the app executable: {err}"))?;
    let exe_dir = exe.parent().unwrap_or(Path::new(".")).to_path_buf();
    let resource_dir = app.path().resource_dir().ok();
    let state_dir = paths::state_dir()?;
    let entry = paths::resolve_engine_entry(&exe_dir, is_dev, resource_dir.as_deref(), &|path| {
        path.exists()
    });

    Ok(paths::Paths {
        engine_dir: entry
            .as_ref()
            .and_then(|path| path.parent())
            .map(|dir| dir.to_string_lossy().into_owned()),
        engine_entry: entry.as_ref().map(|path| path.to_string_lossy().into_owned()),
        state_dir: state_dir.to_string_lossy().into_owned(),
        is_dev,
    })
}

#[tauri::command]
fn cadre_paths(app: tauri::AppHandle) -> Result<paths::Paths, String> {
    resolve_paths(&app)
}

#[tauri::command]
fn cadre_exec(
    app: tauri::AppHandle,
    args: Vec<String>,
    timeout_ms: Option<u64>,
) -> Result<exec::ExecResult, String> {
    // Validate before resolving anything: an unrecognised verb should cost nothing.
    let checked = argv::validate_engine_args(&args)?;
    let resolved = resolve_paths(&app)?;
    let entry = resolved
        .engine_entry
        .ok_or_else(|| "no CADRE engine found next to the app".to_string())?;

    let mut argv = vec![entry.clone()];
    argv.extend(checked);

    let overrides = vec![(OsString::from("CADRE_ENGINE"), OsString::from(&entry))];
    let timeout = exec::clamp_timeout(timeout_ms.unwrap_or(exec::DEFAULT_TIMEOUT_MS));
    exec::run_engine(&node_exe(), &argv, &overrides, timeout)
}

#[tauri::command]
fn reveal_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state_dir = PathBuf::from(resolve_paths(&app)?.state_dir);
    let safe = reveal::contained_path(&state_dir, Path::new(&path))?;
    reveal::reveal(&safe)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![cadre_paths, cadre_exec, reveal_path])
        .run(tauri::generate_context!())
        .expect("error while running CADRE");
}
