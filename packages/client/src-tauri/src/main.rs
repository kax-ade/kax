#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod argv;
mod browser;
mod config;
mod credentials;
mod enroll;
mod exec;
mod paths;
mod plugin_asset_server;
mod recovery;
mod reveal;
mod update;

use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

use tauri::Manager;

use plugin_asset_server::{mime_for, AssetEntry, PluginAssetServer, DOCUMENT_PATH};

// The whole boundary between the webview and the host is these sixteen commands. Deliberately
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
// `cadre_update_check` and `cadre_update_install` are the fourteenth and fifteenth, and they follow
// `save_recovery_kit`'s pattern rather than `tauri-plugin-updater`'s: the plugin is registered
// (its managed state is what `updater_builder()` reads) but the capability grants no `updater:`
// permission, so the page cannot call `plugin:updater|install` on an endpoint of its own choosing.
// It can ask "is there an update" and "install the one the compiled-in feed offers", and the feed
// URL and signing key are compile-time constants it cannot influence. Neither command touches the
// daemon: stopping that would kill live agent sessions, which is a decision the user makes at the
// skew banner with a session count in front of them. See `update.rs`.
//
// `cadre_plugin_asset_origin` is the sixteenth, and it is the odd one out: every command above
// answers *this window*, and this one exists because a **different** frame -- a plugin editor's
// sandboxed iframe -- must not be able to call any of them at all. It hands the main frame the URL
// to point that iframe at, never a capability, so the iframe itself never gains an `invoke` this
// window's own `core:default` capability would honour. See `plugin_asset_server.rs`.
//
// A compromised page can call the other fifteen freely — `app.security.csp` restricts what the
// window may *load*, not what a script that is already running may `invoke`. That is why `cadre_exec` refuses
// anything the argv allowlist does not recognise, `reveal_path` refuses anything outside the state
// directory, `open_external_url` refuses any scheme but http and https, and `save_recovery_kit`
// writes only where a native dialog put the user in charge of the path — none of them trusts its
// caller.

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

    let plugin = paths::resolve_plugin_runtime(&exe_dir, is_dev, resource_dir.as_deref(), &|path| {
        path.is_file()
    });

    Ok(paths::Paths {
        native_cli: native_cli.map(|path| path.to_string_lossy().into_owned()),
        state_dir: state_dir.to_string_lossy().into_owned(),
        is_dev,
        plugin_root: plugin.as_ref().map(|(root, _)| root.to_string_lossy().into_owned()),
        plugin_node: plugin.as_ref().map(|(_, node)| node.to_string_lossy().into_owned()),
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
    // The one thing handed down: where the packaged Asset Studio bundle and its Node runtime are.
    // `cadre up` detaches a daemon that inherits this environment, which is how the supervisor finds
    // them without a path baked into either binary. Absent in dev, where the daemon walks up from
    // its own executable to the checkout's `plugins/asset-studio/service.mjs`.
    let plugin_env: Vec<(std::ffi::OsString, std::ffi::OsString)> = match (&resolved.plugin_root, &resolved.plugin_node) {
        (Some(root), Some(node)) => vec![
            ("CADRE_PLUGIN_ROOT".into(), root.into()),
            ("CADRE_PLUGIN_NODE".into(), node.into()),
        ],
        _ => Vec::new(),
    };
    exec::run_engine(Path::new(native), &checked, &plugin_env, timeout)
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
#[tauri::command]
fn cadre_credentials_list(app: tauri::AppHandle) -> Result<String, String> {
    credentials::list(&native_cli(&app)?)
}

/// Create or update one account. `account_json` goes to the CLI on **stdin**, never on its command
/// line: it carries a secret key, a usk and a recovery key, and a command line is readable by every
/// process on the machine.
#[tauri::command]
fn cadre_credentials_upsert(app: tauri::AppHandle, account_json: String) -> Result<String, String> {
    credentials::upsert(&native_cli(&app)?, account_json)
}

/// Sign one named account out — issue #203 §F. Keeps the keypair, so the account's archives stay
/// readable; keeps this machine's binding, which is a machine enrolment rather than a human's.
#[tauri::command]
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
#[tauri::command]
fn cadre_config_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    config::read(Path::new(&resolve_paths(&app)?.state_dir), &name)
}

/// Replace one document. The body is the client's own JSON and is opaque here; `config` checks only
/// that the name is allowlisted, that the body parses, and that it is not absurdly large.
#[tauri::command]
fn cadre_config_write(app: tauri::AppHandle, name: String, body: String) -> Result<(), String> {
    config::write(Path::new(&resolve_paths(&app)?.state_dir), &name, &body)
}

/// Every document under one prefix, as `[name, contents]` pairs - the themes list, which is the one
/// config that is a set rather than a single document.
#[tauri::command]
fn cadre_config_list(
    app: tauri::AppHandle,
    prefix: String,
) -> Result<Vec<(String, String)>, String> {
    config::list(Path::new(&resolve_paths(&app)?.state_dir), &prefix)
}

#[tauri::command]
fn cadre_config_remove(app: tauri::AppHandle, name: String) -> Result<(), String> {
    config::remove(Path::new(&resolve_paths(&app)?.state_dir), &name)
}

/// Bring pre-unification themes across from `$APPCONFIG/themes`, once.
///
/// Themes were the one config the webview wrote outside `~/.cadre`. `tauri-plugin-fs` is gone, so
/// without this a user who had exported a theme would find it silently missing. Idempotent; returns
/// how many it copied so the caller can log a line rather than guess.
#[tauri::command]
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
#[tauri::command]
fn cadre_machine_add(
    app: tauri::AppHandle,
    relay_url: String,
    workspace_id: Option<String>,
    name: Option<String>,
    auth_key: Option<String>,
) -> Result<String, String> {
    enroll::add(
        &native_cli(&app)?,
        enroll::MachineAddInput {
            relay_url,
            workspace_id,
            name,
            auth_key,
        },
    )
}

/// What `cadre_plugin_asset_origin` hands the main frame: the isolated loopback URL where the
/// plugin document is allowed to load. There is deliberately no same-origin variant: Tauri injects
/// IPC into subframes in both dev and packaged builds, and its ACL treats a URL relative to
/// `devUrl` as local too. The only URL shapes this command can ever produce are the ones
/// `plugin_asset_server.rs`'s header argues are safe, and `pluginAssetOrigin.ts` is written
/// against exactly these two.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PluginAssetOriginResponse {
    Isolated { url: String },
}

/// What `.setup()` decided and stashed in managed state, read back by the command below.
enum PluginAssetOrigin {
    /// The loopback server is up; its document URL is the one place a compromised plugin frame
    /// may live without inheriting this window's `core:default` capability.
    Isolated(String),
    /// A packaged build, but the bundle was incomplete -- `asset-studio.html` itself was missing,
    /// one of the dependencies it names in a `src=`/`href=` attribute was not embedded, or
    /// [`PluginAssetServer::start`] itself failed (the loopback bind errored). This is
    /// deliberately **not** folded into `SameOrigin`: falling back to the same-origin path here
    /// would be silently re-serving the plugin frame from `tauri://localhost`, which is the exact
    /// defect this module exists to close, and a build regression that dropped one chunk from the
    /// bundle must fail closed rather than quietly widen the frame's origin. The command reports
    /// it as a refusal instead, and the frame simply never loads.
    Blocked,
}

/// Vite binds every interface in dev. The main Tauri window loads `http://localhost:3000`, while
/// this deliberately uses the distinct `127.0.0.1` origin so Tauri classifies iframe IPC as
/// remote and no capability matches it. Kept beside the setup branch that uses it; the regression
/// test below pins it against `tauri.conf.json`'s `devUrl`.
const DEV_PLUGIN_DOCUMENT_URL: &str = "http://127.0.0.1:3000/asset-studio.html";

/// Read `asset-studio.html` and every asset it names in a `src=`/`href=` attribute out of Tauri's
/// own embedded bundle -- the same `asset_resolver()` the old same-origin hook used, and still
/// nothing this process re-reads later.
///
/// `None` for anything short of complete: no document, or a document naming a dependency the
/// resolver does not have. **This is the whole of the check a release build gets** -- there is no
/// partial-bundle case that starts the server anyway, because a plugin frame missing one chunk is
/// a broken frame whether or not this function noticed which chunk.
fn collect_asset_studio_bundle(app: &tauri::App) -> Option<BTreeMap<String, AssetEntry>> {
    let asset_resolver = app.asset_resolver();
    let document = asset_resolver.get(DOCUMENT_PATH.trim_start_matches('/').to_string())?;
    let html = String::from_utf8_lossy(&document.bytes).into_owned();
    let mut assets: BTreeMap<String, AssetEntry> = BTreeMap::new();
    assets.insert(
        DOCUMENT_PATH.to_string(),
        AssetEntry {
            content_type: mime_for(DOCUMENT_PATH),
            bytes: document.bytes,
        },
    );
    // Transitively: a chunk's own `import()`s name files the document never does.
    let mut pending: Vec<String> = plugin_asset_server::asset_studio_dependency_paths(&html).into_iter().collect();
    while let Some(path) = pending.pop() {
        if assets.contains_key(&path) {
            continue;
        }
        let asset = asset_resolver.get(path.trim_start_matches('/').to_string())?;
        if path.ends_with(".js") || path.ends_with(".mjs") {
            let source = String::from_utf8_lossy(&asset.bytes);
            pending.extend(plugin_asset_server::chunk_dependency_paths(&source, &path));
        }
        let content_type = mime_for(&path);
        assets.insert(
            path,
            AssetEntry {
                content_type,
                bytes: asset.bytes,
            },
        );
    }
    Some(assets)
}

/// Pulled out of the `#[tauri::command]` wrapper below so it is a plain function of
/// [`PluginAssetOrigin`] -- testable with no `App`, and the one place that decides what the main
/// frame is ever told. See [`PluginAssetOrigin`] for what each answer means.
fn plugin_asset_origin_response(
    origin: &PluginAssetOrigin,
) -> Result<PluginAssetOriginResponse, String> {
    match origin {
        PluginAssetOrigin::Isolated(url) => {
            Ok(PluginAssetOriginResponse::Isolated { url: url.clone() })
        }
        PluginAssetOrigin::Blocked => {
            Err("the isolated plugin asset server failed to start".to_string())
        }
    }
}

/// The plugin editor frame's document origin. `Err` is returned only for `Blocked`, and a caller
/// must treat it as "no frame, ever" -- never retry it as permission to fall back to a same-origin
/// URL.
#[tauri::command]
fn cadre_plugin_asset_origin(
    state: tauri::State<PluginAssetOrigin>,
) -> Result<PluginAssetOriginResponse, String> {
    plugin_asset_origin_response(&state)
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

fn main() {
    tauri::Builder::default()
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
        // `tauri_plugin_opener` is deliberately **not** registered: `open_external_url` calls its
        // free function from here, so the webview gains one narrow verb instead of the plugin's
        // `open_url` / `open_path` / `reveal_item_in_dir` command surface. `browser.rs` explains.
        //
        // The main window is left to `tauri.conf.json`'s automatic `app.windows` creation again.
        // It used to be built by hand here so a `webview_headers.rs` hook could stamp
        // `Access-Control-Allow-Origin` onto the plugin editor's own `tauri://localhost` response --
        // a workaround for serving that document from this window's own origin at all. It is not
        // needed once the document is not served from this origin: see `plugin_asset_server.rs`.
        .setup(|app| {
            // **Compile-time, never inferred from what the resolver happened to find.** `tauri dev`
            // loads the whole app from `devUrl` and never embeds `frontendDist` at all. Vite binds
            // every interface, so the plugin uses its 127.0.0.1 spelling while the main document
            // uses localhost: same server, distinct origin, and therefore Remote to Tauri's ACL.
            // An empty assets map in release still fails closed.
            let is_dev = cfg!(debug_assertions);
            let origin = if is_dev {
                PluginAssetOrigin::Isolated(DEV_PLUGIN_DOCUMENT_URL.to_string())
            } else {
                match collect_asset_studio_bundle(app) {
                    // Every asset the document names in a `src=`/`href=` attribute was found and
                    // embedded -- only then does the isolated server start.
                    Some(assets) => match PluginAssetServer::start(assets) {
                        Ok(server) => {
                            let origin = PluginAssetOrigin::Isolated(server.document_url());
                            // Managed so `Drop` runs when the `App` itself is torn down at the end
                            // of `Builder::run` -- see `plugin_asset_server.rs`'s note on `Drop`
                            // for why that is "shut down with the app" rather than a separate exit
                            // hook.
                            app.manage(server);
                            origin
                        }
                        Err(_) => PluginAssetOrigin::Blocked,
                    },
                    // The document itself, or one of its declared dependencies, was not embedded.
                    // A release build must fail closed here rather than fall back to same-origin.
                    None => PluginAssetOrigin::Blocked,
                }
            };
            app.manage(origin);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cadre_paths,
            cadre_exec,
            cadre_credentials_list,
            cadre_credentials_upsert,
            cadre_credentials_sign_out,
            cadre_config_read,
            cadre_config_write,
            cadre_config_list,
            cadre_config_remove,
            cadre_config_import_legacy_themes,
            cadre_machine_add,
            cadre_plugin_asset_origin,
            reveal_path,
            open_external_url,
            save_recovery_kit,
            update::cadre_update_check,
            update::cadre_update_install
        ])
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

/// The regressions item 4 of the plugin-editor isolation fix asks for by name: this suite fails
/// if the plugin frame's document origin goes back to being `tauri://`-relative, or if a
/// capability quietly grows enough to reach the isolated loopback origin. What "the sandbox
/// attribute must never gain `allow-same-origin`" holds is `pluginPane.test.ts`'s job -- that
/// string is set in TypeScript, not here -- so this module covers only the half of the contract
/// that lives in this crate.
#[cfg(test)]
mod plugin_isolation_regressions {
    use super::{
        plugin_asset_origin_response, PluginAssetOrigin, PluginAssetOriginResponse,
        DEV_PLUGIN_DOCUMENT_URL,
    };

    /// `Isolated` must carry exactly the URL [`PluginAssetServer::document_url`] produced -- never
    /// a `tauri://` or `tauri.localhost` string, and never one this function itself constructs by
    /// joining anything onto it.
    #[test]
    fn isolated_reports_exactly_the_servers_own_url_and_never_a_tauri_scheme() {
        let url =
            "http://127.0.0.1:54321/deadbeefdeadbeefdeadbeefdeadbeef/asset-studio.html".to_string();
        let response =
            plugin_asset_origin_response(&PluginAssetOrigin::Isolated(url.clone())).unwrap();
        match response {
            PluginAssetOriginResponse::Isolated { url: reported } => {
                assert_eq!(reported, url);
                assert!(reported.starts_with("http://127.0.0.1:"));
                assert!(!reported.contains("tauri"));
            }
        }
    }

    #[test]
    fn dev_plugin_document_is_not_relative_to_the_tauri_dev_origin() {
        let config = include_str!("../tauri.conf.json");
        let value: serde_json::Value = serde_json::from_str(config).expect("tauri config");
        let dev_url = value["build"]["devUrl"].as_str().expect("devUrl");
        assert_eq!(dev_url, "http://localhost:3000");
        assert!(DEV_PLUGIN_DOCUMENT_URL.starts_with("http://127.0.0.1:3000/"));
        assert!(!DEV_PLUGIN_DOCUMENT_URL.starts_with(dev_url));
    }

    /// A failed loopback server must be reported as a refusal, never silently downgraded to
    /// `SameOrigin` -- that downgrade is precisely what would put the plugin frame back on
    /// `tauri://localhost` the moment the server could not start.
    #[test]
    fn blocked_is_an_error_and_is_never_reported_as_same_origin() {
        let response = plugin_asset_origin_response(&PluginAssetOrigin::Blocked);
        assert!(
            response.is_err(),
            "a blocked loopback server must not resolve to any origin at all"
        );
    }

    /// Every `capabilities/*.json` file, read at test time rather than named one by one -- a
    /// capability file added later is covered automatically, which a fixed `include_str!` list
    /// would not be.
    fn capability_files() -> Vec<(String, serde_json::Value)> {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
        std::fs::read_dir(dir)
            .unwrap_or_else(|err| panic!("cannot read {dir}: {err}"))
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
            .map(|entry| {
                let path = entry.path();
                let raw = std::fs::read_to_string(&path)
                    .unwrap_or_else(|err| panic!("cannot read {path:?}: {err}"));
                let value: serde_json::Value = serde_json::from_str(&raw)
                    .unwrap_or_else(|err| panic!("{path:?} is not valid JSON: {err}"));
                (path.display().to_string(), value)
            })
            .collect()
    }

    /// No capability may extend to a remote origin at all today -- the isolated loopback server is
    /// safe *because* it matches no capability's context, `Origin::Remote` or otherwise
    /// (`plugin_asset_server.rs`'s header has the full argument). A `"remote"` key appearing on any
    /// capability, for any reason, is a widening this fix depends on nobody making silently.
    #[test]
    fn no_capability_grants_anything_to_a_remote_origin() {
        let files = capability_files();
        assert!(
            !files.is_empty(),
            "expected at least capabilities/default.json to exist"
        );
        for (path, capability) in files {
            assert!(
                capability.get("remote").is_none(),
                "{path} declares a \"remote\" capability -- the loopback plugin asset origin must \
                 keep matching no capability at all, so a new remote grant has to be reviewed \
                 against that invariant rather than added freely",
            );
        }
    }
}
