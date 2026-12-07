#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod argv;
mod browser;
mod config;
mod credentials;
mod enroll;
mod exec;
mod game_preview;
#[cfg(target_os = "macos")]
mod godot_play;
mod godot_play_bridge;
mod host_ipc;
mod loopback_token;
// Installed on macOS only, but compiled into every test build: CI runs this crate's tests on
// Windows, and `menu.rs`'s tests check data, not AppKit.
mod blender_program_picker;
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod menu;
#[cfg(any(target_os = "macos", windows))]
mod native_daemon;
mod notify;
mod path_picker;
mod paths;
mod plugin_archive;
mod recovery;
mod reveal;
mod studio_export;
mod update;
mod window_chrome;

use std::env;
use std::path::{Path, PathBuf};

use tauri::Manager;

// The whole boundary between the webview and the host is these fifteen commands. Deliberately
// small: it is the layer that disappears if the engine ever moves in-process (design §10.2).
//
// The four `cadre_config_*` commands are the GUI's config store, added when settings, scope
// selection memory and user themes were unified into `~/.cadre/gui/`. They **shrank** this boundary
// rather than widening it: they replaced `tauri-plugin-fs` and its `fs:scope` grant over
// `$APPCONFIG/themes`, which was arbitrary read and write of any path the page could name in that
// tree. The page now names a *document* and `config::resolve` decides where it lands. See
// `config.rs`.
//
// The three `cadre_credentials_*` commands are the app's credential store, added when the relay
// secrets moved out of webview `localStorage` and into `~/.cadre`. They do not widen `cadre_exec`:
// they build their own argv, so the allowlist's refusal of `login` still holds for anything the page
// asks for directly. See `credentials.rs`.
//
// `cadre_machine_add` is the thirteenth, and the same shape: it enrols this machine on a relay by
// minting a workspace auth key and redeeming it inside one `cadre` process, so the key never
// reaches a command line the rest of the machine can read. See `enroll.rs`.
//
// `cadre_update_check` and `cadre_update_install` are the fourteenth and fifteenth (with
// `cadre_update_cancel`, #1477, which can only stop the download `install` started), and they follow
// `save_recovery_kit`'s pattern rather than `tauri-plugin-updater`'s: the plugin is registered
// (its managed state is what `updater_builder()` reads) but the capability grants no `updater:`
// permission, so the page cannot call `plugin:updater|install` on an endpoint of its own choosing.
// It can ask "is there an update" and "install the one the compiled-in feed offers", and the feed
// URL and signing key are compile-time constants it cannot influence. Neither command touches the
// daemon: stopping that would kill live agent sessions, which is a decision the user makes at the
// skew banner with a session count in front of them. See `update.rs`.
//
// `pick_plugin_archive` follows `save_recovery_kit` in both shape and restraint: it opens a native
// file dialog and hands back the **path** the user chose, and it needs no `dialog:` permission for the
// same reason that one does not. What makes it narrow is what it refuses to be — it reads no bytes, so
// the archive (untrusted input from outside the app, with entry names and sizes of its own choosing)
// is never parsed inside the webview. The daemon opens it. See `plugin_archive.rs`.
//
// `cadre_loopback_token` (#746) returns the local daemon's capability token from `daemon.lock`, and
// only for a `ws://` loopback URL on the port that lock records — the daemon requires it in
// `client.hello` by default, and the page has no other way to read the file. See
// `loopback_token.rs`.
//
// `cadre_notify` posts one desktop notification and routes its click back to the page as an event
// carrying the id the page chose. It replaces nothing and is a small widening — a page can put text
// of its own on the desktop under CADRE's name — bounded to short text and a token id. It exists
// because `tauri-plugin-notification` cannot report a click on any desktop target. See `notify.rs`.
//
// A compromised page can call these freely — `app.security.csp` restricts what the window may
// *load*, not what a script that is already running may `invoke`. That is why `cadre_exec` refuses
// anything the argv allowlist does not recognise, `reveal_path` refuses anything outside the state
// directory, `open_external_url` refuses any scheme but http and https, `save_recovery_kit`
// writes only where a native dialog put the user in charge of the path, and `pick_plugin_archive`
// hands back a path instead of a file's contents — none of them trusts its caller.

/// What the app says when it has no `cadre` to run, in the shape `daemonStatusFromError`
/// (`packages/client/src/daemon/status.ts`) parses out of a rejection — so it renders as the panel's
/// ordinary failure copy rather than as an unclassified string.
///
/// This case used to be survivable: the app fell back to `node <engine>` and the missing binary cost
/// nothing but a slower implementation. With the TypeScript engine gone there is no second path, so
/// the failure has to be **loud and specific** — an app that silently does nothing is precisely the
/// #24 shape of breakage the sidecar guards exist to prevent.
///
/// Two messages for the two ways it happens, the split `resolve_paths` already computes: a checkout
/// where nobody ran `cargo build`, and an installation whose sidecar did not survive packaging.
/// `build.rs`'s `check_external_bin` is what keeps the second out of a release build in the first
/// place, so reaching it here means packaging itself went wrong and reinstalling is the only advice
/// worth giving.
fn cli_missing(is_dev: bool) -> String {
    let (message, hint) = if is_dev {
        (
            "CADRE could not find the `cadre` binary this app runs. A checkout has to build it \
             first.",
            "Run `cargo build -p cadre-cli --manifest-path crates/Cargo.toml`. The app looks in \
             `crates/target/debug` and then `crates/target/release`.",
        )
    } else {
        (
            "This installation of CADRE shipped no `cadre` binary, so there is nothing for the app \
             to run.",
            "Reinstall CADRE. The binary is packaged beside the app executable; an install missing \
             it cannot be repaired from here.",
        )
    };
    serde_json::json!({ "error": { "kind": "cli-missing", "message": message, "hint": hint } })
        .to_string()
}

fn resolve_paths(app: &tauri::AppHandle) -> Result<paths::Paths, String> {
    let is_dev = cfg!(debug_assertions);
    let exe =
        env::current_exe().map_err(|err| format!("cannot locate the app executable: {err}"))?;
    let exe_dir = exe.parent().unwrap_or(Path::new(".")).to_path_buf();
    let resource_dir = app.path().resource_dir().ok();
    let state_dir = paths::state_dir()?;
    // `is_file`, not `exists`: a *directory* named `cadre.exe` would otherwise resolve and then fail
    // at spawn, reporting a launch error for something that was never a program.
    let native_cli =
        paths::resolve_native_cli(&exe_dir, is_dev, resource_dir.as_deref(), &|path| {
            path.is_file()
        });

    // A bundle is a directory with at least one package (`<id>/manifest.json`) in it; the packer
    // decides which, so nothing here names them.
    let plugin_root = paths::resolve_plugin_bundle(
        is_dev,
        resource_dir.as_deref(),
        &paths::any_child_has_manifest,
    );
    // The bundled Claude host. Every installer ships one (#1366); `None` in dev and in a local
    // build packed with `CADRE_BUNDLE_CLAUDE_HOST=0`, and `None` is the honest answer there: the
    // daemon then reports a missing host rather than a host that is silently absent.
    let claude_host = paths::resolve_claude_host_bundle(is_dev, resource_dir.as_deref());
    let sandbox_runtime =
        paths::resolve_sandbox_runtime(is_dev, resource_dir.as_deref(), &|path| path.is_file());

    Ok(paths::Paths {
        native_cli: native_cli.map(|path| path.to_string_lossy().into_owned()),
        state_dir: state_dir.to_string_lossy().into_owned(),
        is_dev,
        plugin_root: plugin_root.map(|root| root.to_string_lossy().into_owned()),
        claude_host: claude_host.map(|root| root.to_string_lossy().into_owned()),
        sandbox_runtime: sandbox_runtime.map(|path| path.to_string_lossy().into_owned()),
        os_user: paths::os_user(),
    })
}

#[tauri::command(async)]
fn cadre_paths(app: tauri::AppHandle) -> Result<paths::Paths, String> {
    resolve_paths(&app)
}

#[tauri::command(async)]
fn cadre_sandbox_logs(app: tauri::AppHandle) -> Result<String, String> {
    let resolved = resolve_paths(&app)?;
    let path = Path::new(&resolved.state_dir)
        .join("logs")
        .join("sandbox.log");
    match std::fs::read_to_string(path) {
        Ok(log) => Ok(log),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("could not read sandbox logs: {error}")),
    }
}

#[tauri::command(async)]
fn cadre_exec(
    app: tauri::AppHandle,
    args: Vec<String>,
    timeout_ms: Option<u64>,
) -> Result<exec::ExecResult, String> {
    // Validate before resolving anything: an unrecognised verb should cost nothing.
    let checked = argv::validate_engine_args(&args)?;
    let resolved = resolve_paths(&app)?;
    let timeout = exec::clamp_timeout(timeout_ms.unwrap_or(exec::DEFAULT_TIMEOUT_MS));

    // The native `cadre` binary is the only thing this app runs. It is packaged as a Tauri sidecar
    // (`bundle.externalBin`) in every installer and resolves in any checkout that has run
    // `cargo build`; there is no second implementation to fall back to, so its absence is a failure
    // to report rather than a branch to take.
    //
    // No env overrides. `CADRE_ENGINE` named a script for Node to run and `CADRE_NODE` named the
    // runtime to detach the daemon with; the binary re-execs *itself* for that, so both are inert.
    let native = resolved
        .native_cli
        .as_deref()
        .ok_or_else(|| cli_missing(resolved.is_dev))?;
    // The two things handed down: where the packaged plugin bundles are, and where the bundled
    // Claude host is. `cadre up` detaches a daemon that inherits this environment, which is how the
    // daemon finds each bundled package (`<plugin id>/manifest.json`, and its `service/` where there
    // is one) without a path baked into either binary. Absent in dev, where the daemon walks up from
    // its own executable to the checkout's `plugins/` and `packages/claude-host/`. Which *Node* runs
    // a service is the daemon's own business -- found on the machine, or chosen or downloaded from
    // Settings -- and no longer travels in this environment.
    //
    // `CADRE_CLAUDE_HOST` is set only when a host was actually bundled: a local build packed with
    // `CADRE_BUNDLE_CLAUDE_HOST=0` ships none, and setting the variable to a directory that does not
    // exist would send `discover` looking in the wrong place instead of falling through to its own
    // candidates and reporting a clean "not found".
    let mut plugin_env: Vec<(std::ffi::OsString, std::ffi::OsString)> = Vec::new();
    if let Some(root) = &resolved.plugin_root {
        plugin_env.push(("CADRE_PLUGIN_ROOT".into(), root.into()));
    }
    if let Some(root) = &resolved.claude_host {
        plugin_env.push(("CADRE_CLAUDE_HOST".into(), root.into()));
    }
    plugin_env.push(("CADRE_SANDBOX".into(), "on".into()));
    if let Some(runtime) = &resolved.sandbox_runtime {
        plugin_env.push(("CADRE_SANDBOX_RUNTIME".into(), runtime.into()));
    }
    let result = match exec::run_engine(Path::new(native), &checked, &plugin_env, timeout) {
        Ok(result) => result,
        Err(error) => {
            let _ = exec::record_sandbox_error(Path::new(&resolved.state_dir), &checked, &error);
            return Err(error);
        }
    };
    // Logging is best effort: a read-only or damaged state directory must not turn a completed UAC
    // operation into a reported setup failure.
    let _ = exec::record_sandbox_log(Path::new(&resolved.state_dir), &checked, &result);
    Ok(result)
}

/// The `cadre` binary these commands run, or the same refusal `cadre_exec` gives.
fn native_cli(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resolved = resolve_paths(app)?;
    resolved
        .native_cli
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| cli_missing(resolved.is_dev))
}

/// Every account this machine is signed in to, as the JSON `cadre accounts list --json` printed.
#[tauri::command(async)]
fn cadre_credentials_list(app: tauri::AppHandle) -> Result<String, String> {
    credentials::list(&native_cli(&app)?)
}

/// Create or update one account. `account_json` goes to the CLI on **stdin**, never on its command
/// line: it carries a secret key, a usk and a recovery key, and a command line is readable by every
/// process on the machine.
#[tauri::command(async)]
fn cadre_credentials_upsert(app: tauri::AppHandle, account_json: String) -> Result<String, String> {
    credentials::upsert(&native_cli(&app)?, account_json)
}

/// Sign one named account out — issue #203 §F. Keeps the keypair, so the account's archives stay
/// readable; keeps this machine's binding, which is a machine enrolment rather than a human's.
#[tauri::command(async)]
fn cadre_credentials_sign_out(
    app: tauri::AppHandle,
    relay_url: String,
    user_id: String,
) -> Result<String, String> {
    credentials::sign_out(&native_cli(&app)?, &relay_url, &user_id)
}

/// One GUI config document under `~/.cadre/gui/`, or `null` when it does not exist yet.
///
/// These four commands **replace** the `fs:*` permissions the capability used to grant for
/// `$APPCONFIG/themes`: the webview names a *document*, never a path, and `config::resolve` decides
/// where it lands. Deliberately not routed through the `cadre` sidecar the way the credential
/// commands above are - nothing outside the GUI reads these, so shelling out would buy no agreement
/// with the CLI and would make a forgotten theme one more casualty of a missing binary. See
/// `config.rs`.
#[tauri::command(async)]
fn cadre_config_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    config::read(Path::new(&resolve_paths(&app)?.state_dir), &name)
}

/// Replace one document. The body is the client's own JSON and is opaque here; `config` checks only
/// that the name is allowlisted, that the body parses, and that it is not absurdly large.
#[tauri::command(async)]
fn cadre_config_write(app: tauri::AppHandle, name: String, body: String) -> Result<(), String> {
    config::write(Path::new(&resolve_paths(&app)?.state_dir), &name, &body)
}

/// Every document under one prefix, as `[name, contents]` pairs - the themes list, which is the one
/// config that is a set rather than a single document.
#[tauri::command(async)]
fn cadre_config_list(
    app: tauri::AppHandle,
    prefix: String,
) -> Result<Vec<(String, String)>, String> {
    config::list(Path::new(&resolve_paths(&app)?.state_dir), &prefix)
}

/// Every document name under one prefix, without reading file bodies.
#[tauri::command(async)]
fn cadre_config_list_names(app: tauri::AppHandle, prefix: String) -> Result<Vec<String>, String> {
    config::list_names(Path::new(&resolve_paths(&app)?.state_dir), &prefix)
}

/// Every document under one prefix with at most `max_bytes` of its leading bytes.
#[tauri::command(async)]
fn cadre_config_list_heads(
    app: tauri::AppHandle,
    prefix: String,
    max_bytes: usize,
) -> Result<Vec<(String, String)>, String> {
    config::list_heads(
        Path::new(&resolve_paths(&app)?.state_dir),
        &prefix,
        max_bytes,
    )
}

#[tauri::command(async)]
fn cadre_config_remove(app: tauri::AppHandle, name: String) -> Result<(), String> {
    config::remove(Path::new(&resolve_paths(&app)?.state_dir), &name)
}

/// Bring pre-unification themes across from `$APPCONFIG/themes`, once.
///
/// Themes were the one config the webview wrote outside `~/.cadre`. `tauri-plugin-fs` is gone, so
/// without this a user who had exported a theme would find it silently missing. Idempotent; returns
/// how many it copied so the caller can log a line rather than guess.
#[tauri::command(async)]
fn cadre_config_import_legacy_themes(app: tauri::AppHandle) -> Result<usize, String> {
    let state_dir = resolve_paths(&app)?.state_dir;
    // The old location, from Tauri itself rather than reconstructed: it is per-OS and per-identifier,
    // and a second derivation of it here could look in a directory the previous build never used.
    let legacy = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("cannot resolve the app config directory: {err}"))?
        .join("themes");
    config::import_legacy_themes(Path::new(&state_dir), &legacy)
}

/// Enrol this machine on a relay so its own hardware shows up in the workspace roster, with no key
/// ever shown to anyone (#51). `auth_key`, when the user pasted one an admin gave them, goes to the CLI
/// on **stdin**: it is a bearer credential for the workspace, and a command line is readable by every
/// process on the machine.
#[tauri::command(async)]
fn cadre_machine_add(
    app: tauri::AppHandle,
    relay_url: String,
    workspace_id: Option<String>,
    name: Option<String>,
    auth_key: Option<String>,
    trust_relay: Option<bool>,
) -> Result<String, String> {
    enroll::add(
        &native_cli(&app)?,
        enroll::MachineAddInput {
            relay_url,
            workspace_id,
            name,
            auth_key,
            trust_relay: trust_relay.unwrap_or(false),
        },
    )
}

#[tauri::command(async)]
fn reveal_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state_dir = PathBuf::from(resolve_paths(&app)?.state_dir);
    let safe = reveal::contained_path(&state_dir, Path::new(&path))?;
    reveal::reveal(&safe)
}

/// Hand a verification URL to the user's default browser (§4.4, issue #47). See `browser.rs` for
/// why this is an app command rather than the opener plugin's, and what it refuses.
#[tauri::command(async)]
fn open_external_url(url: String) -> Result<(), String> {
    browser::open_external_url(&url)
}

/// Save the recovery-code kit to one file the user picks (rotation design §4). `Ok(false)` means the
/// dialog was dismissed, which is not an error. See `recovery.rs` for why this is a command of the
/// app's own rather than a wider `fs:scope`.
///
/// `async` on a synchronous function is load-bearing: it puts the body on the runtime's blocking pool
/// rather than the main thread, and `blocking_save_file` deadlocks if it runs on the main thread.
#[tauri::command(async)]
fn save_recovery_kit(
    app: tauri::AppHandle,
    contents: String,
    suggested_name: String,
) -> Result<bool, String> {
    recovery::save_recovery_kit(&app, &contents, &suggested_name)
}

/// Ask the user for a plugin package and answer its **path**. `None` means the dialog was dismissed,
/// which is not an error. See `plugin_archive.rs` for why this returns a path and reads nothing: the
/// archive is untrusted input, and the daemon is the party that opens and validates it.
///
/// `async` on a synchronous function is load-bearing, exactly as it is for `save_recovery_kit`:
/// `blocking_pick_file` deadlocks if it runs on the main thread.
#[tauri::command(async)]
fn pick_blender_program(app: tauri::AppHandle) -> Option<String> {
    blender_program_picker::pick(&app)
}

#[tauri::command(async)]
fn pick_plugin_archive(app: tauri::AppHandle) -> Option<String> {
    plugin_archive::pick_plugin_archive(&app)
}

#[tauri::command(async)]
fn pick_local_path(
    window: tauri::WebviewWindow,
    directory: bool,
) -> Result<Option<String>, String> {
    path_picker::pick(&window, directory)
}

/// Export one account's recovery key to a file the user picks (#755, #649). `Ok(false)` is a
/// dismissed dialog. This *export* never routes the key through the webview: this process asks
/// where, and the `cadre` sidecar reads the key from `~/.cadre` and writes it there, owner-only. See
/// `credentials::export_recovery_key`. That is a property of this path only — the webview already
/// holds every account record in full, recovery key included, through `cadre_accounts_list`,
/// because it is the relay client and decrypts archives itself (DESIGN.md §10, #878).
///
/// `async` for the reason [`save_recovery_kit`] gives: the dialog must not block the main thread.
#[tauri::command(async)]
fn cadre_export_recovery_key(
    app: tauri::AppHandle,
    relay_url: String,
    user_id: String,
    suggested_name: String,
) -> Result<bool, String> {
    let native = native_cli(&app)?;
    // Checked before the dialog, so a bad call shows the user nothing.
    credentials::checked_value("relayUrl", &relay_url)?;
    credentials::checked_value("userId", &user_id)?;
    let name = recovery::checked_file_name(&suggested_name)?;
    let Some(path) = recovery::pick_text_file(&app, &name)? else {
        return Ok(false);
    };
    let out = path
        .to_str()
        .ok_or_else(|| "that save location is not a valid path".to_string())?;
    credentials::export_recovery_key(&native, &relay_url, &user_id, out)?;
    Ok(true)
}

fn main() {
    let builder = tauri::Builder::default();
    // Our own menu rather than Tauri's default, whose Close Window owns Cmd+W and so took the chord
    // from the page, where it closes the open chat (#975). See `menu.rs`. Only macOS has a menu bar
    // to replace: elsewhere Tauri installs none, and Ctrl+W already reaches the page.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::on_menu_event);
    builder
        // `tauri_plugin_fs` used to be registered here, for the theme files. It is gone: themes are
        // config documents now (`config.rs`), so the page has no filesystem plugin and the
        // capability grants no `fs:` permission at all.
        // Registered, unlike `tauri_plugin_opener` below, because `DialogExt::dialog()` reads the
        // plugin's managed state and so cannot work as a bare library call. `capabilities/default.json`
        // grants no `dialog:` permission, so the plugin's own `save`/`open`/`message` commands stay
        // unreachable from the webview and `save_recovery_kit` remains the one file-saving verb.
        .plugin(tauri_plugin_dialog::init())
        // Registered for the same reason the dialog above is — `UpdaterExt::updater_builder()` reads
        // the plugin's managed state, so it cannot be a bare library call the way the opener is — and
        // with the same restraint: `capabilities/default.json` grants no `updater:` permission, so
        // the plugin's own `check` / `download` / `install` / `download_and_install` commands are
        // unreachable from the page. What the webview gained is two app commands that decide *for
        // themselves* whether this build has an update feed at all. See `update.rs`.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            #[cfg(all(target_os = "macos", feature = "godot-embed-probe"))]
            godot_play::start_packaged_probe(app.handle());
            // On the main thread, before anything can post: macOS routes a click through the
            // notification center's delegate, and that has to be installed here. See `notify.rs`.
            notify::init(app.handle());
            // Also on the main thread, which Linux needs: GTK settings are bound to it. See `window_chrome.rs`.
            window_chrome::init(app.handle());
            Ok(())
        })
        // `tauri_plugin_opener` is deliberately **not** registered: `open_external_url` calls its
        // free function from here, so the webview gains one narrow verb instead of the plugin's
        // `open_url` / `open_path` / `reveal_item_in_dir` command surface. `browser.rs` explains.
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                godot_play_bridge::window_closed(window.label());
                game_preview::window_closed(window.label());
            }
            // AppKit lays the traffic lights out again on some of these; put them back where the page wants
            // them. The main window only: the inset is that window's, and no other window asks for one.
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::Resized(_)
                        | tauri::WindowEvent::ScaleFactorChanged { .. }
                        | tauri::WindowEvent::Focused(true)
                )
            {
                window_chrome::reapply(window);
            }
        })
        .invoke_handler(host_ipc::main_only(tauri::generate_handler![
            cadre_paths,
            cadre_sandbox_logs,
            cadre_exec,
            cadre_credentials_list,
            cadre_credentials_upsert,
            cadre_credentials_sign_out,
            cadre_config_read,
            cadre_config_write,
            cadre_config_list,
            cadre_config_list_names,
            cadre_config_list_heads,
            cadre_config_remove,
            cadre_config_import_legacy_themes,
            cadre_machine_add,
            reveal_path,
            open_external_url,
            save_recovery_kit,
            pick_plugin_archive,
            pick_local_path,
            pick_blender_program,
            cadre_export_recovery_key,
            studio_export::studio_export_begin,
            studio_export::studio_export_chunk,
            studio_export::studio_export_cancel,
            update::cadre_update_check,
            update::cadre_update_install,
            update::cadre_update_cancel,
            godot_play_bridge::godot_play_attach,
            godot_play_bridge::godot_play_viewport,
            godot_play_bridge::godot_play_detach,
            game_preview::game_preview_attach,
            game_preview::game_preview_viewport,
            game_preview::game_preview_detach,
            game_preview::game_preview_observe,
            game_preview::game_preview_controls,
            game_preview::game_preview_telemetry,
            game_preview::game_preview_control,
            game_preview::game_preview_source_prepare,
            game_preview::game_preview_source_save,
            game_preview::game_preview_build_start,
            game_preview::game_preview_input,
            game_preview::game_preview_record_start,
            game_preview::game_preview_record_stop,
            game_preview::game_preview_record_replay,
            game_preview::game_preview_capture,
            loopback_token::cadre_loopback_token,
            notify::cadre_notify,
            window_chrome::window_chrome,
            window_chrome::set_traffic_light_inset
        ]))
        .run(tauri::generate_context!())
        .expect("error while running CADRE");
}

#[cfg(test)]
mod tests {
    use super::cli_missing;

    /// The refusal has to reach the GUI as the shape the failure panel renders, or the one case
    /// where the app cannot do anything at all is the case it explains worst.
    #[test]
    fn a_missing_cli_is_reported_in_the_shape_the_panel_parses() {
        for is_dev in [true, false] {
            let raw = cli_missing(is_dev);
            // `describedFailure` parses from the first `{` of the rejection text.
            assert!(raw.starts_with('{'), "not a JSON body: {raw}");
            let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");
            let error = &parsed["error"];
            assert_eq!(error["kind"], "cli-missing");
            for field in ["message", "hint"] {
                let text = error[field].as_str().unwrap_or_default();
                assert!(
                    !text.is_empty(),
                    "`{field}` is empty for is_dev={is_dev}: {raw}"
                );
            }
        }
    }

    /// The two situations need different advice, and giving a contributor "reinstall CADRE" or an
    /// end user a cargo command is worse than saying nothing.
    #[test]
    fn the_advice_names_what_the_reader_can_actually_do() {
        let dev = cli_missing(true);
        assert!(
            dev.contains("cargo build"),
            "a checkout is not told how to build it: {dev}"
        );

        let installed = cli_missing(false);
        assert!(
            installed.contains("Reinstall"),
            "an install is not told to reinstall: {installed}"
        );
        assert!(
            !installed.contains("cargo"),
            "an installed app must not advise a cargo command: {installed}",
        );
    }
}
