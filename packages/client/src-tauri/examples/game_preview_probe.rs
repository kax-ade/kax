//! Isolated actual WebKit player fixture. Its parent owns a fresh daemon and run.
// Includes `src/game_preview` directly as a probe binary, so Tauri commands only wired in main.rs are unused here.
#![allow(dead_code)]
#[cfg(target_os = "macos")]
#[path = "game_preview_probe/build_preview.rs"]
mod build_preview_probe;
#[cfg(target_os = "macos")]
#[path = "../src/game_preview/mod.rs"]
mod game_preview;
#[cfg(target_os = "macos")]
#[path = "../src/host_ipc.rs"]
mod host_ipc;
#[cfg(target_os = "macos")]
#[path = "game_preview_probe/live_controls.rs"]
mod live_controls_probe;
#[cfg(target_os = "macos")]
#[path = "../src/native_daemon.rs"]
mod native_daemon;
#[cfg(target_os = "macos")]
#[path = "game_preview_probe/source_values.rs"]
mod source_values_probe;
#[cfg(target_os = "macos")]
mod paths {
    pub fn state_dir() -> Result<std::path::PathBuf, String> {
        std::env::var("CADRE_CONFIG_DIR")
            .map(std::path::PathBuf::from)
            .map_err(|_| "The probe requires an isolated state directory".into())
    }
}
#[cfg(target_os = "macos")]
static SECRET_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(target_os = "macos")]
#[tauri::command]
fn probe_secret() -> &'static str {
    SECRET_READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    "fixture-secret"
}
#[cfg(target_os = "macos")]
fn main() {
    use base64::Engine;
    use native_daemon::Identity;
    use serde_json::{json, Value};
    use std::{io::Cursor, time::Duration};
    use tauri::Manager;

    fn pixels(value: &Value, green: bool) -> Result<(), String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(value["base64"].as_str().ok_or("missing PNG")?)
            .map_err(|_| "invalid base64")?;
        let decoder = png::Decoder::new(Cursor::new(bytes));
        let mut reader = decoder.read_info().map_err(|_| "PNG header")?;
        let mut output = vec![
            0;
            reader
                .output_buffer_size()
                .ok_or("PNG buffer size overflow")?
        ];
        let info = reader.next_frame(&mut output).map_err(|_| "PNG pixels")?;
        let channels = match info.color_type {
            png::ColorType::Rgb => 3,
            png::ColorType::Rgba => 4,
            _ => return Err("unexpected PNG colors".into()),
        };
        if info.width == 0 || info.height == 0 || info.width > 2048 || info.height > 2048 {
            return Err("PNG bounds".into());
        }
        let mut total = 0usize;
        let mut expected = 0usize;
        for pixel in output[..info.buffer_size()].chunks_exact(channels) {
            total += 1;
            let matches = if green {
                pixel[0] < 60 && pixel[1] > 150 && pixel[2] < 60
            } else {
                pixel[0] > 180 && pixel[1] < 60 && pixel[2] < 60
            };
            expected += usize::from(matches);
            if pixel[0] > 180 && pixel[2] > 180 && pixel[1] < 60 {
                return Err("snapshot included the magenta host surface".into());
            }
        }
        if expected * 100 < total * 95 {
            return Err(format!(
                "PNG did not show the game color: {expected}/{total}"
            ));
        }
        Ok(())
    }
    let machine = std::env::var("CADRE_GAME_PROBE_MACHINE").expect("isolated machine");
    let project = std::env::var("CADRE_GAME_PROBE_PROJECT").expect("isolated project");
    let run = std::env::var("CADRE_GAME_PROBE_RUN").expect("isolated run");
    let output = std::env::var("CADRE_GAME_PROBE_OUTPUT").expect("isolated evidence path");
    let mode = std::env::var("CADRE_GAME_PROBE_MODE").unwrap_or_else(|_| "baseline".into());
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    // Keep the whole shared helper in the real build; this fixture uses its second service.
    let _ = native_daemon::NativeService::GodotPlay;
    tauri::Builder::default()
        .invoke_handler(host_ipc::main_only(tauri::generate_handler![
            game_preview::game_preview_attach, game_preview::game_preview_viewport,
            game_preview::game_preview_detach, game_preview::game_preview_observe,
            game_preview::game_preview_input, game_preview::game_preview_capture, probe_secret,
            game_preview::game_preview_controls, game_preview::game_preview_control,
            game_preview::game_preview_source_prepare, game_preview::game_preview_source_save,
            game_preview::game_preview_build_start,
        ]))
        .register_uri_scheme_protocol("game-probe", |_, _| tauri::http::Response::builder().header("Content-Type", "text/html").body(b"<!doctype html><body style='margin:0;background:#ff00ff'><h1>HOST ONLY</h1>".to_vec()).unwrap())
        .on_window_event(|window,event| {if matches!(event,tauri::WindowEvent::Destroyed) {game_preview::window_closed(window.label())}})
        .setup(move |app| {
            let main = tauri::WebviewWindowBuilder::new(app,"main",tauri::WebviewUrl::External("game-probe://localhost/host".parse()?)).title("Cadre isolated game fixture").inner_size(640.,480.).build()?;
            // A second empty host window keeps the test process alive after main closes.
            let _sentinel = tauri::WebviewWindowBuilder::new(app,"sentinel",tauri::WebviewUrl::External("game-probe://localhost/host".parse()?)).visible(false).build()?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let run_test = async {
                    let mut run = run;
                    let mut identity = Identity {machine_id:machine,session_id:None,workspace_path:Some(project),instance_id:"native-fixture-tab".into(),run_id:run.clone()};
                    if mode == "early-hang" {
                        use tauri::Listener;
                        let messages=std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
                        let recorded=messages.clone();
                        let listener=handle.listen("game-preview:native-error",move |event|{recorded.lock().unwrap().push(event.payload().to_string());});
                        let started=std::time::Instant::now();
                        if game_preview::game_preview_attach(handle.clone(),main.as_ref().clone(),identity.clone()).await.is_ok() {return Err("a first-script infinite loop attached successfully".into());}
                        handle.unlisten(listener);
                        if started.elapsed()>=Duration::from_secs(6) {return Err("first-script hang reached the loading timeout instead of native liveness supervision".into());}
                        if !messages.lock().unwrap().iter().any(|message|message.contains("stopped responding")) {return Err("first-script hang did not report liveness failure".into());}
                        if handle.webviews().keys().any(|label|label.starts_with("game-")) {return Err("first-script hung WebView survived".into());}
                        let (tx,rx)=tokio::sync::oneshot::channel();
                        let tx=std::sync::Mutex::new(Some(tx));
                        main.eval_with_callback("document.querySelector('h1').textContent",move |value|{if let Some(tx)=tx.lock().unwrap().take(){let _=tx.send(value);}}).map_err(|_| "main host stopped answering")?;
                        if tokio::time::timeout(Duration::from_secs(2),rx).await.map_err(|_| "first-script guard damaged main host responsiveness")?.map_err(|_| "main host response lost")? != "\"HOST ONLY\"" {return Err("main host was changed by first-script guard".into());}
                        return Ok(());
                    }
                    if mode == "build-preview" {
                        run = build_preview_probe::verify(&main,&identity,&output).await?;
                        identity.run_id = run.clone();
                    }
                    game_preview::game_preview_attach(handle.clone(),main.as_ref().clone(),identity.clone()).await?;
                    game_preview::game_preview_viewport(handle.clone(),run.clone(),serde_json::from_value(json!({"x":40,"y":70,"width":320,"height":240,"visible":true})).unwrap()).await?;
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    // Exercise command extraction after the host has become a
                    // multi-WebView window. A direct Rust call cannot catch an
                    // incompatible injected WebviewWindow argument.
                    let retry = json!({"identity":{"machineId":identity.machine_id,"workspacePath":identity.workspace_path,"instanceId":identity.instance_id,"runId":identity.run_id}});
                    main.eval(format!("window.__probeAttach=null;window.__TAURI_INTERNALS__.invoke('game_preview_attach',{retry}).then(()=>window.__probeAttach='unexpected-success',error=>window.__probeAttach=String(error))")).map_err(|_| "submit actual host attach IPC")?;
                    let mut ipc_answer = None;
                    for _ in 0..40 {
                        let (tx,rx)=tokio::sync::oneshot::channel();
                        let tx=std::sync::Mutex::new(Some(tx));
                        main.eval_with_callback("window.__probeAttach ?? null",move |value|{if let Some(tx)=tx.lock().unwrap().take(){let _=tx.send(value);}}).map_err(|_| "read actual host attach IPC")?;
                        if let Ok(Ok(value))=tokio::time::timeout(Duration::from_millis(500),rx).await {
                            if let Ok(Value::String(answer))=serde_json::from_str(&value) {ipc_answer=Some(answer);break;}
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    if ipc_answer.as_deref()!=Some("This run already has a native surface") {return Err(format!("host attach IPC extraction failed: {ipc_answer:?}"));}
                    if mode.starts_with("console-flood") || mode == "native-hang" {
                        use tauri::Listener;
                        let messages=std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
                        let recorded=messages.clone();
                        let listener=handle.listen("game-preview:native-error",move |event|{recorded.lock().unwrap().push(event.payload().to_string());});
                        // The traffic variant must not starve native sampling with individually
                        // successful UI calls; the other variants send no game requests at all.
                        let traffic = if mode == "console-flood-requests" {
                            let handle=handle.clone(); let run=run.clone();
                            Some(tauri::async_runtime::spawn(async move {
                                loop { let _=game_preview::game_preview_observe(handle.clone(),run.clone()).await; tokio::task::yield_now().await; }
                            }))
                        } else {None};
                        tokio::time::timeout(Duration::from_secs(12),async {
                            loop {
                                if !handle.webviews().keys().any(|label|label.starts_with("game-")) {break;}
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                        }).await.map_err(|_| "independent preview guard did not close the actual WebKit surface")?;
                        if let Some(traffic)=traffic {traffic.abort();}
                        handle.unlisten(listener);
                        let expected=if mode.starts_with("console-flood") {"console flood"} else {"stopped responding"};
                        if !messages.lock().unwrap().iter().any(|message|message.contains(expected)) {return Err(format!("native guard did not report {expected}"));}
                        if game_preview::game_preview_observe(handle.clone(),run.clone()).await.is_ok() {return Err("stopped guard surface still answers".into());}
                        let (tx,rx)=tokio::sync::oneshot::channel();
                        let tx=std::sync::Mutex::new(Some(tx));
                        main.eval_with_callback("document.querySelector('h1').textContent",move |value|{if let Some(tx)=tx.lock().unwrap().take(){let _=tx.send(value);}}).map_err(|_| "main host stopped answering")?;
                        if tokio::time::timeout(Duration::from_secs(2),rx).await.map_err(|_| "guard damaged main host responsiveness")?.map_err(|_| "main host response lost")? != "\"HOST ONLY\"" {return Err("main host was changed by preview guard".into());}
                        handle.unlisten(listener);
                        return Ok(());
                    }
                    if mode == "source-values" {
                        source_values_probe::verify(&handle,&run,&output).await?;
                        game_preview::game_preview_detach(handle.clone(),run.clone()).await?;
                        return Ok(());
                    }
                    if mode == "live-controls" {
                        live_controls_probe::verify(&handle,&run,&output).await?;
                        game_preview::game_preview_detach(handle.clone(),run.clone()).await?;
                        if game_preview::game_preview_controls(handle.clone(),run.clone()).await.is_ok() {return Err("detached Live controls still answer".into());}
                        return Ok(());
                    }
                    let before = game_preview::game_preview_observe(handle.clone(),run.clone()).await?;
                    if before["loaded"] != true || before["observation"]["state"]["count"] != 0 || before["observation"]["state"]["guardAtFirstScript"] != true || before["observation"]["state"]["rtcBlocked"] != true || before["observation"]["state"]["ipcDenied"] != true || before["observation"]["state"]["coreDenied"] != true || SECRET_READS.load(std::sync::atomic::Ordering::SeqCst) != 0 {return Err(format!("unexpected initial state: {before}"));}
                    let shot = game_preview::game_preview_capture(handle.clone(),run.clone(),None).await?;
                    if mode.starts_with("film-clock") && (shot["clock"]["status"] != "available" || shot["clock"]["value"]["timeMs"] != 0 || shot["clock"]["value"]["source"] != "game-reported" || shot["clockAgeMs"].as_f64().is_none_or(|age| !age.is_finite() || age < 0.)) { return Err(format!("invalid actual cooperative film clock: {shot}")); }
                    pixels(&shot,false)?;
                    let png = base64::engine::general_purpose::STANDARD.decode(shot["base64"].as_str().unwrap()).unwrap();
                    std::fs::write(format!("{output}-red.png"),png).map_err(|_| "write fixture PNG")?;
                    let actions = serde_json::from_value(json!([{"kind":"key","key":"ArrowLeft","pressed":true}])).unwrap();
                    let delivered = game_preview::game_preview_input(handle.clone(),run.clone(),actions).await?;
                    if delivered["delivered"] != 1 {return Err("contract input was not delivered".into());}
                    let after = game_preview::game_preview_observe(handle.clone(),run.clone()).await?;
                    if after["observation"]["state"]["count"] != 1 {return Err("contract input did not change actual game state".into());}
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let shot = game_preview::game_preview_capture(handle.clone(),run.clone(),None).await?;
                    if mode.starts_with("film-clock") && (shot["clock"]["status"] != "paused" || shot["clock"]["value"]["timeMs"] != 1234 || shot["clock"]["value"]["tick"] != 74 || shot["clock"]["value"]["seed"] != 7 || shot["clock"]["value"]["startId"] != "fixture-start") { return Err(format!("paused film clock lost its game-reported context: {shot}")); }
                    pixels(&shot,true)?;
                    let png = base64::engine::general_purpose::STANDARD.decode(shot["base64"].as_str().unwrap()).unwrap();
                    std::fs::write(format!("{output}-green.png"),png).map_err(|_| "write fixture PNG")?;
                    if mode == "baseline" {
                        // Capture and stop follows a host dialog that hides the native child.
                        game_preview::game_preview_viewport(handle.clone(),run.clone(),serde_json::from_value(json!({"x":0,"y":0,"width":0,"height":0,"visible":false})).unwrap()).await?;
                        let ordinary = game_preview::game_preview_capture(handle.clone(),run.clone(),None).await;
                        if ordinary.as_ref().err().map(String::as_str) != Some("Show the game before taking a snapshot") {
                            return Err("Ordinary capture accepted a hidden view or returned an unexpected error".into());
                        }
                        let hidden = game_preview::game_preview_capture(handle.clone(),run.clone(),Some(true)).await?;
                        pixels(&hidden,true)?;
                        let png = base64::engine::general_purpose::STANDARD.decode(hidden["base64"].as_str().unwrap()).unwrap();
                        std::fs::write(format!("{output}-hidden.png"),png).map_err(|_| "write hidden fixture PNG")?;
                    }
                    // The reset contract tries to navigate to a data URL. The native allowlist
                    // must keep the original game and its count available afterwards.
                    let actions=serde_json::from_value(json!([{"kind":"reset"}])).unwrap();
                    game_preview::game_preview_input(handle.clone(),run.clone(),actions).await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let confined=game_preview::game_preview_observe(handle.clone(),run.clone()).await?;
                    if confined["observation"]["state"]["navigationAttempt"] != true || confined["observation"]["state"]["count"] != 1 {return Err("game navigation escaped its frozen entry".into());}
                    eprintln!("NATIVE_GAME_READY mode={mode}");
                    if mode == "film-clock-hang" {
                        let began = std::time::Instant::now();
                        if game_preview::game_preview_capture(handle.clone(),run.clone(),None).await.is_ok() {return Err("hung cooperative clock unexpectedly captured".into());}
                        // Check before observe can issue its own timed request: that
                        // request must not hide a missing capture-timeout teardown.
                        while handle.webviews().keys().any(|label|label.starts_with("game-")) && began.elapsed() < Duration::from_secs(2) {tokio::time::sleep(Duration::from_millis(20)).await;}
                        if handle.webviews().keys().any(|label|label.starts_with("game-")) {return Err("hung clock capture retained the actual native WebView".into());}
                        if began.elapsed() > Duration::from_secs(2) {return Err("hung cooperative clock exceeded its bounded teardown deadline".into());}
                    } else if mode == "daemon-loss" {
                        let mut stopped=false;
                        for _ in 0..80 {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            // A busy request slot is not teardown. Wait for the actual native
                            // child to disappear without sending any game requests.
                            if !handle.webviews().keys().any(|label|label.starts_with("game-")) {stopped=true;break;}
                        }
                        if !stopped {return Err("daemon loss retained the native game".into());}
                    } else if mode == "window-close" {
                        main.close().map_err(|_| "close fixture window")?;
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    } else {
                        game_preview::game_preview_detach(handle.clone(),run.clone()).await?;
                    }
                    if game_preview::game_preview_observe(handle.clone(),run.clone()).await.is_ok() {return Err("stopped game still answers".into());}
                    if mode == "baseline" && game_preview::game_preview_capture(handle.clone(),run.clone(),Some(true)).await.is_ok() {return Err("comment capture accepted a stopped run".into());}
                    // Closing a child is dispatched through the native main loop. Observe can
                    // reject as soon as logical teardown starts, before the manager removes it.
                    tokio::time::timeout(Duration::from_secs(2),async {
                        while handle.webviews().keys().any(|label|label.starts_with("game-")) {
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }).await.map_err(|_| "stopped game retained a native WebView")?;
                    Ok::<(),String>(())
                };
                match tokio::time::timeout(Duration::from_secs(35),run_test).await {
                    Ok(Ok(())) => {eprintln!("NATIVE_GAME_PASS actual-webkit game-only-png input navigation isolation teardown");handle.exit(0)}
                    result => {eprintln!("NATIVE_GAME_FAIL {result:?}");handle.exit(1)}
                }
            });
            Ok(())
        }).run(context).expect("isolated native fixture");
}
#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("The native game fixture currently requires macOS");
    std::process::exit(1)
}
