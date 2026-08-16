#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod argv;
mod browser;
mod exec;
mod node;
mod paths;
mod reveal;

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tauri::Manager;

/// The whole boundary between the webview and the host is these four commands. Deliberately
/// small: it is the layer that disappears if the engine ever moves in-process (design §10.2).
///
/// A compromised page can call these freely — `app.security.csp` restricts what the window may
/// *load*, not what a script that is already running may `invoke`. That is why `cadre_exec` refuses
/// anything the argv allowlist does not recognise, `reveal_path` refuses anything outside the state
/// directory, and `open_external_url` refuses any scheme but http and https — none of them trusts
/// its caller.

/// Which Node runs the engine (§4.2). This *is* the place the version gate lives: nothing else runs
/// before it, so a machine with no supported Node has no other way to say so. See `node.rs`.
fn node_for_spawn() -> Result<node::ResolvedNode, String> {
    let state_dir = paths::state_dir().ok();
    node::resolve_node_now(state_dir.as_deref()).map_err(|err| err.to_json())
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
    // Opt-in, and deliberately not "use it whenever it is there". A contributor who has ever run
    // `cargo build` has a `cadre` binary in their checkout, and silently routing the app's daemon
    // control through it would change which implementation they are debugging without telling them.
    // Switching engines is a thing to *ask* for; it becomes the default when the port is packaged.
    // An allowlist rather than "anything but 0": this gate decides whether a *different executable*
    // runs, so `CADRE_NATIVE_CLI=false` must not turn it on. Unset is the normal state.
    let opted_in = std::env::var("CADRE_NATIVE_CLI").is_ok_and(|value| {
        matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
    });
    let native_cli = opted_in
        .then(|| {
            // `is_file`, not `exists`: a *directory* named `cadre.exe` would otherwise resolve and
            // then fail at spawn, reporting a launch error for something that was never a program.
            paths::resolve_native_cli(&exe_dir, is_dev, resource_dir.as_deref(), &|path| {
                path.is_file()
            })
        })
        .flatten();

    Ok(paths::Paths {
        engine_dir: entry
            .as_ref()
            .and_then(|path| path.parent())
            .map(|dir| dir.to_string_lossy().into_owned()),
        engine_entry: entry.as_ref().map(|path| path.to_string_lossy().into_owned()),
        native_cli: native_cli.map(|path| path.to_string_lossy().into_owned()),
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
    let timeout = exec::clamp_timeout(timeout_ms.unwrap_or(exec::DEFAULT_TIMEOUT_MS));

    // The native CLI wins when one is present, and is checked before both the engine and the Node
    // gate: it *is* the engine, so neither a missing `cadre.js` nor an unusable Node should stop it.
    // Absent in every shipping build today (`resolve_native_cli`), so this is a no-op in an install
    // and the differential path in a checkout.
    //
    // No env overrides. `CADRE_ENGINE` names a script for Node to run and `CADRE_NODE` names the
    // runtime to detach the daemon with; the native binary re-execs *itself* for that, so both would
    // be inert at best and, if it ever grew a Node fallback, a way to send it back to the runtime
    // this branch exists to avoid.
    if let Some(native) = resolved.native_cli.as_deref() {
        return exec::run_engine(Path::new(native), &checked, &[], timeout);
    }

    let entry = resolved
        .engine_entry
        .ok_or_else(|| "no CADRE engine found next to the app".to_string())?;

    // After the engine, because that check costs nothing and a missing engine is the more specific
    // complaint; before the spawn, because a spawn is exactly what must not happen without a gate.
    let node = node_for_spawn()?;

    let mut argv = vec![entry.clone()];
    argv.extend(checked);

    let overrides = vec![
        (OsString::from("CADRE_ENGINE"), OsString::from(&entry)),
        // The engine resolves Node again for the *daemon* it detaches (§4.3). Handing it the one
        // already gated here makes the two agree by construction, instead of leaving the app and
        // the daemon it starts free to land on different runtimes.
        (OsString::from("CADRE_NODE"), node.path.clone().into_os_string()),
    ];
    exec::run_engine(&node.path, &argv, &overrides, timeout)
}

#[tauri::command]
fn reveal_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state_dir = PathBuf::from(resolve_paths(&app)?.state_dir);
    let safe = reveal::contained_path(&state_dir, Path::new(&path))?;
    reveal::reveal(&safe)
}

/// Hand a verification URL to the user's default browser (§4.4, issue #47). See `browser.rs` for
/// why this is an app command rather than the opener plugin's, and what it refuses.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    browser::open_external_url(&url)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        // `tauri_plugin_opener` is deliberately **not** registered: `open_external_url` calls its
        // free function from here, so the webview gains one narrow verb instead of the plugin's
        // `open_url` / `open_path` / `reveal_item_in_dir` command surface. `browser.rs` explains.
        .invoke_handler(tauri::generate_handler![
            cadre_paths,
            cadre_exec,
            reveal_path,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running CADRE");
}
