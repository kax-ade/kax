//! Isolated macOS native fixture; never connects to the interactive dev daemon.
//! Both WebViews share a window and load the same locally trusted fixture. This
//! is stricter than the remote origin a game will use. Negative controls remove
//! the app guard or restore a window-wide capability, and must exit unsuccessfully.
#[cfg(target_os = "macos")]
#[path = "../src/host_ipc.rs"]
mod host_ipc;

#[cfg(target_os = "macos")]
static SECRET_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(target_os = "macos")]
#[tauri::command]
fn probe_secret() -> &'static str {
    SECRET_READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    "fixture-secret"
}

#[cfg(target_os = "macos")]
fn dispatch(invoke: tauri::ipc::Invoke) -> bool {
    let handler: fn(tauri::ipc::Invoke) -> bool = tauri::generate_handler![probe_secret];
    handler(invoke)
}

#[cfg(target_os = "macos")]
fn main() {
    use std::{sync::atomic::Ordering, time::Duration};
    use tauri::{webview::PageLoadEvent, Manager};

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let unguarded = std::env::var_os("CADRE_IPC_PROBE_UNGUARDED").is_some();
    let window_grant = std::env::var_os("CADRE_IPC_PROBE_WINDOW_GRANT").is_some();
    let guarded = host_ipc::main_only(dispatch);
    tauri::Builder::default()
        .invoke_handler(move |invoke| if unguarded { dispatch(invoke) } else { guarded(invoke) })
        .register_uri_scheme_protocol("isolation-probe", |_, _| {
            tauri::http::Response::builder()
                .header("Content-Type", "text/html")
                .body(b"<!doctype html><title>IPC isolation fixture</title><p>Native child isolation fixture</p>".to_vec())
                .unwrap()
        })
        .setup(move |app| {
            if window_grant {
                app.add_capability(r#"{"identifier":"negative-window-grant","windows":["main"],"permissions":["core:window:allow-is-fullscreen"]}"#)?;
            }
            let window = tauri::window::WindowBuilder::new(app, "main")
                .title("Cadre — isolated IPC fixture")
                .inner_size(600., 240.)
                .build()?;
            for (index, label) in ["main", "untrusted-game"].into_iter().enumerate() {
                let builder = tauri::webview::WebviewBuilder::new(
                    label,
                    tauri::WebviewUrl::External("isolation-probe://localhost/fixture".parse()?),
                )
                .incognito(true)
                .on_page_load(|webview, event| {
                    if matches!(event.event(), PageLoadEvent::Finished) {
                        webview.eval(r#"
                            window.__probe = null;
                            (async () => {
                              const invoke = window.__TAURI_INTERNALS__.invoke;
                              const attempt = async (command, args) => {
                                try { await invoke(command, args); return true; }
                                catch { return false; }
                              };
                              window.__probe = {
                                custom: await attempt('probe_secret', {}),
                                core: await attempt('plugin:window|is_fullscreen', {label: 'main'})
                              };
                            })();
                        "#).unwrap();
                    }
                });
                window.add_child(builder,
                    tauri::LogicalPosition::new(index as f64 * 300., 0.),
                    tauri::LogicalSize::new(300., 240.))?;
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let check = async {
                    let mut results = std::collections::HashMap::new();
                    for _ in 0..40 {
                        for label in ["main", "untrusted-game"] {
                            if results.contains_key(label) { continue; }
                            let webview = handle.get_webview(label).ok_or("missing view")?;
                            let (tx, rx) = tokio::sync::oneshot::channel();
                            let tx = std::sync::Mutex::new(Some(tx));
                            webview.eval_with_callback("window.__probe ?? null", move |value| {
                                if let Some(tx) = tx.lock().unwrap().take() { let _ = tx.send(value); }
                            }).map_err(|_| "eval failed")?;
                            // An evaluation submitted during initial navigation can
                            // be discarded by WebKit. Retry until the fixture has
                            // answered; the outer deadline still fails a hung view.
                            let value = match tokio::time::timeout(Duration::from_secs(1), rx).await {
                                Ok(Ok(value)) => value,
                                _ => continue,
                            };
                            let value: serde_json::Value = serde_json::from_str(&value).map_err(|_| "invalid eval")?;
                            if value.is_object() { results.insert(label, value); }
                        }
                        if results.len() == 2 { break; }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    let main = results.get("main").ok_or("host never answered")?;
                    let game = results.get("untrusted-game").ok_or("child never answered")?;
                    if main["custom"] != true || main["core"] != true { return Err("host lost its commands"); }
                    if game["custom"] != false { return Err("child reached custom app command"); }
                    if game["core"] != false { return Err("child inherited window capability"); }
                    if SECRET_READS.load(Ordering::SeqCst) != 1 { return Err("unexpected secret reads"); }
                    Ok(())
                };
                match tokio::time::timeout(Duration::from_secs(15), check).await {
                    Ok(Ok(())) => { eprintln!("IPC_ISOLATION_PASS host=allowed child-custom=denied child-core=denied secret-reads=1"); handle.exit(0); }
                    result => { eprintln!("IPC_ISOLATION_FAIL {result:?}"); handle.exit(1); }
                }
            });
            Ok(())
        })
        .run(context)
        .expect("native isolation fixture failed");
}

#[cfg(not(target_os = "macos"))]
fn main() {
    panic!("This actual WebKit fixture requires macOS");
}
