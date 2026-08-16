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

/// Whether `CADRE_NATIVE_CLI` is a refusal of the native binary — the one escape hatch back to
/// `node <engine>` for as long as the TypeScript engine still ships.
///
/// The native CLI is the **default**: it is packaged as a Tauri sidecar (`bundle.externalBin`) and
/// resolves in any checkout that has run `cargo build`, so an installation that has one is expected
/// to use it. This gate exists so a contributor comparing the two implementations, or anyone hitting
/// a port defect, can put the app back on the engine without reinstalling.
///
/// It is the exact **inversion** of the allowlist it replaces, not a `!` in front of it. The gate
/// decides which of two *different executables* runs, so the recognised values name the branch being
/// asked for and nothing else: `CADRE_NATIVE_CLI=maybe`, or any other value nobody meant as a
/// refusal, gets the default rather than being read as one. Unset is the normal state and means
/// native.
fn node_engine_forced(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(value.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off")
    })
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
    let native_cli = (!node_engine_forced(std::env::var("CADRE_NATIVE_CLI").ok().as_deref()))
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
    // Present in every packaged build (`bundle.externalBin`) and in any checkout that has run
    // `cargo build`, so this is now the ordinary path and everything below it is the fallback.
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

#[cfg(test)]
mod tests {
    use super::node_engine_forced;

    /// The default, and the whole point of this PR: an app that says nothing about
    /// `CADRE_NATIVE_CLI` runs the native binary.
    #[test]
    fn nothing_said_means_the_native_cli() {
        assert!(!node_engine_forced(None));
    }

    #[test]
    fn a_refusal_puts_the_app_back_on_the_node_engine() {
        for value in ["0", "false", "no", "off", "OFF", " False ", "\tNo\n"] {
            assert!(node_engine_forced(Some(value)), "`CADRE_NATIVE_CLI={value}` is a refusal");
        }
    }

    /// The inversion this replaced an allowlist with, stated as a test: the values that used to
    /// *enable* the native CLI must not now disable it.
    #[test]
    fn the_old_opt_in_values_still_mean_the_native_cli() {
        for value in ["1", "true", "yes", "on", "ON", " True "] {
            assert!(!node_engine_forced(Some(value)), "`CADRE_NATIVE_CLI={value}` is not a refusal");
        }
    }

    /// A value nobody meant as a refusal gets the default. This is why the gate is a closed list of
    /// negatives rather than "anything but a positive": it decides which of two different
    /// executables the app runs, and a typo should not silently change that.
    #[test]
    fn an_unrecognised_value_gets_the_default() {
        for value in ["", " ", "maybe", "node", "2", "disabled", "0.0"] {
            assert!(
                !node_engine_forced(Some(value)),
                "`CADRE_NATIVE_CLI={value}` says nothing recognisable and must not switch engines",
            );
        }
    }
}
