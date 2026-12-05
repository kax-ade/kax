use super::policy::{
    controls_script, frozen_entry, input_script, may_navigate, next_control_sequence,
    recording_replay_script, ControlCommand, InputAction, InputRecording, Viewport,
};
use super::requests::serialized;
use super::{
    guard::{self, Snapshot, Watchdog},
    pressure,
};
use crate::native_daemon::{Identity, Local, NativeService};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder},
    Emitter, Manager,
};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};

struct Surface {
    label: String,
    window: String,
    identity: Identity,
    loaded: AtomicBool,
    created: AtomicBool,
    source_uncertain: AtomicBool,
    stopped: watch::Sender<bool>,
    requests: Arc<Semaphore>,
    control_sequence: Mutex<u32>,
    latest_guard: Mutex<Option<Snapshot>>,
    source: mpsc::Sender<SourceRequest>,
    prepared_source: Mutex<Option<(String, Value)>>,
}
struct SourceRequest {
    method: &'static str,
    params: Value,
    reply: oneshot::Sender<SourceReply>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
struct SourceReply {
    result: Result<Value, String>,
    permit: tokio::sync::OwnedSemaphorePermit,
}
type Surfaces = HashMap<String, Arc<Surface>>;
fn surfaces() -> &'static Mutex<Surfaces> {
    static SURFACES: OnceLock<Mutex<Surfaces>> = OnceLock::new();
    SURFACES.get_or_init(|| Mutex::new(HashMap::new()))
}
fn current(surface: &Arc<Surface>) -> bool {
    if *surface.stopped.borrow() || surface.source_uncertain.load(Ordering::SeqCst) {
        return false;
    }
    surfaces()
        .lock()
        .unwrap()
        .get(&surface.identity.run_id)
        .is_some_and(|entry| Arc::ptr_eq(entry, surface))
}
fn get(run_id: &str) -> Result<Arc<Surface>, String> {
    surfaces()
        .lock()
        .unwrap()
        .get(run_id)
        .cloned()
        .filter(|surface| {
            !*surface.stopped.borrow() && !surface.source_uncertain.load(Ordering::SeqCst)
        })
        .ok_or_else(|| "This game preview is no longer attached".into())
}
fn end(app: &tauri::AppHandle, surface: &Arc<Surface>) {
    surface.stopped.send_replace(true);
    {
        let mut entries = surfaces().lock().unwrap();
        if entries
            .get(&surface.identity.run_id)
            .is_some_and(|entry| Arc::ptr_eq(entry, surface))
        {
            entries.remove(&surface.identity.run_id);
        }
    }
    if let Some(view) = app.get_webview(&surface.label) {
        let _ = view.close();
    }
}
fn report_failure(app: &tauri::AppHandle, surface: &Surface) {
    report_stopped(
        app,
        surface,
        "The native preview stopped. Check the local connection and reload the captured build.",
    );
}
fn report_stopped(app: &tauri::AppHandle, surface: &Surface, message: &str) {
    // Never forward native errors that might contain the bearer address.
    let _ = app.emit(
        "game-preview:native-error",
        json!({
            "runId":surface.identity.run_id,
            "message":message
        }),
    );
}

async fn create(
    app: &tauri::AppHandle,
    surface: Arc<Surface>,
    url: tauri::Url,
) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    let app_main = app.clone();
    let waiting_surface = surface.clone();
    app.run_on_main_thread(move || {
        let result = (|| {
            if !current(&surface) {
                return Err("Preview attachment was cancelled".to_string());
            }
            let parent = app_main
                .get_webview(&surface.window)
                .ok_or("Host window closed")?;
            let navigation = url.clone();
            let loaded = surface.clone();
            let app_event = app_main.clone();
            let builder = WebviewBuilder::new(&surface.label, tauri::WebviewUrl::External(url))
                .incognito(true)
                .initialization_script_for_all_frames(include_str!("guard.js"))
                .initialization_script_for_all_frames(include_str!("isolation.js"))
                .on_navigation(move |destination| may_navigate(&navigation, destination))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .on_permission_request(|_, _| PermissionResponse::Deny)
                .on_page_load(move |view, event| {
                    if matches!(event.event(), PageLoadEvent::Finished) && current(&loaded) {
                        let loaded = loaded.clone();
                        let app_event = app_event.clone();
                        let _ = view.eval_with_callback(
                            "window.__cadrePreviewIsolation === true",
                            move |value| {
                                if !current(&loaded) {
                                    return;
                                }
                                if value == "true" {
                                    loaded.loaded.store(true, Ordering::SeqCst);
                                } else {
                                    report_failure(&app_event, &loaded);
                                    end(&app_event, &loaded);
                                }
                            },
                        );
                    }
                });
            let child = parent
                .window()
                .add_child(
                    builder,
                    tauri::LogicalPosition::new(0., 0.),
                    tauri::LogicalSize::new(1., 1.),
                )
                .map_err(|_| "Native preview could not be created")?;
            child
                .hide()
                .map_err(|_| "Native preview could not be hidden")?;
            if !current(&surface) {
                let _ = child.close();
                return Err("Preview attachment was cancelled".into());
            }
            surface.created.store(true, Ordering::SeqCst);
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|_| "Native host is unavailable")?;
    tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| "Native preview creation timed out")?
        .map_err(|_| "Native host closed")??;
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut tick = tokio::time::interval(Duration::from_millis(25));
        loop {
            tick.tick().await;
            if !current(&waiting_surface) {
                return Err("Preview attachment was cancelled".to_string());
            }
            if waiting_surface.loaded.load(Ordering::SeqCst) {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| "Native game did not finish loading")?
}

async fn wait_stopped(stopped: &mut watch::Receiver<bool>) {
    // The stop may predate the driver's first poll/subscription.
    let _ = stopped.wait_for(|stopped| *stopped).await;
}

async fn drive(
    app: tauri::AppHandle,
    surface: Arc<Surface>,
    ready: oneshot::Sender<Result<(), String>>,
    mut source_requests: mpsc::Receiver<SourceRequest>,
) {
    let mut stopped = surface.stopped.subscribe();
    let mut ready = Some(ready);
    let run = async {
        let mut local =
            Local::connect(surface.identity.clone(), NativeService::GamePreview).await?;
        let initial = local.call("run.attach", json!({})).await?;
        let address = initial["url"]
            .as_str()
            .ok_or("Native preview address is missing")?;
        let url = frozen_entry(address)?;
        tauri::async_runtime::spawn(watch_guard(app.clone(), surface.clone()));
        let creation = create(&app, surface.clone(), url);
        tokio::pin!(creation);
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                result = &mut creation => { result?; break; }
                _ = tick.tick() => { local.call("run.renew", json!({})).await?; }
            }
        }
        if !current(&surface) {
            return Err("Preview attachment was cancelled".to_string());
        }
        if let Some(ready) = ready.take() {
            let _ = ready.send(Ok(()));
        }
        loop {
            tokio::select! {
                _=tick.tick()=>{
                    if !current(&surface) { break; }
                    local.call("run.renew", json!({})).await?;
                }
                request=source_requests.recv()=>{
                    let Some(request)=request else { break; };
                    if !current(&surface) { break; }
                    let answer=local.call_classified(request.method,request.params).await;
                    let uncertain=answer.as_ref().is_err_and(|error|error.completion_unknown);
                    if uncertain { end(&app,&surface); }
                    let _=request.reply.send(SourceReply {result:answer.map_err(|error|error.message),permit:request._permit});
                    // Custody moves to the waiter through cache publication. A dropped
                    // waiter releases it only after the RPC settles; unknown completion
                    // closes the surface before sending the reply.
                    if uncertain { local.close().await;return Err("Source completion is unknown. Read the file before retrying.".into()); }
                }
            }
        }
        let _ = local.call("run.detach", json!({})).await;
        local.close().await;
        Ok::<(), String>(())
    };
    let result = tokio::select! {
        biased;
        _ = wait_stopped(&mut stopped) => Ok(()),
        result = run => result,
    };
    if let Some(ready) = ready {
        let _ = ready.send(Err("Native preview could not attach".into()));
    }
    if result.is_err() && current(&surface) {
        report_failure(&app, &surface);
    }
    end(&app, &surface);
}

#[tauri::command]
pub async fn game_preview_attach(
    app: tauri::AppHandle,
    host: tauri::Webview,
    identity: Identity,
) -> Result<(), String> {
    identity.context()?;
    if host.label() != "main" {
        return Err("Only the desktop host can attach a game".into());
    }
    guard::admit(pressure::host_bytes()?)?;
    let (stopped, _) = watch::channel(false);
    let (source, source_requests) = mpsc::channel(1);
    let surface = Arc::new(Surface {
        label: format!("game-{}", uuid::Uuid::new_v4()),
        window: host.window().label().into(),
        identity,
        loaded: AtomicBool::new(false),
        created: AtomicBool::new(false),
        source_uncertain: AtomicBool::new(false),
        stopped,
        requests: Arc::new(Semaphore::new(1)),
        control_sequence: Mutex::new(0),
        latest_guard: Mutex::new(None),
        source,
        prepared_source: Mutex::new(None),
    });
    {
        let mut entries = surfaces().lock().unwrap();
        if entries.len() >= 4 {
            return Err("Stop another native preview first".into());
        }
        if entries.contains_key(&surface.identity.run_id) {
            return Err("This run already has a native surface".into());
        }
        entries.insert(surface.identity.run_id.clone(), surface.clone());
    }
    let (tx, rx) = oneshot::channel();
    tauri::async_runtime::spawn(drive(app.clone(), surface.clone(), tx, source_requests));
    match tokio::time::timeout(Duration::from_secs(15), rx).await {
        Ok(Ok(Ok(()))) if current(&surface) => Ok(()),
        _ => {
            end(&app, &surface);
            Err("Native preview attachment failed".into())
        }
    }
}

#[tauri::command]
pub async fn game_preview_detach(app: tauri::AppHandle, run_id: String) -> Result<(), String> {
    if let Ok(surface) = get(&run_id) {
        end(&app, &surface);
    }
    Ok(())
}

#[tauri::command]
pub async fn game_preview_viewport(
    app: tauri::AppHandle,
    run_id: String,
    viewport: Viewport,
) -> Result<(), String> {
    let surface = get(&run_id)?;
    let parent = app
        .get_window(&surface.window)
        .ok_or("Host window closed")?;
    let size = parent
        .inner_size()
        .map_err(|_| "Host bounds are unavailable")?;
    let scale = parent
        .scale_factor()
        .map_err(|_| "Host scale is unavailable")?;
    let rect = viewport.checked(
        f64::from(size.width) / scale,
        f64::from(size.height) / scale,
    )?;
    let view = app
        .get_webview(&surface.label)
        .ok_or("The native game is not attached")?;
    if !rect.visible {
        // Transient host-menu occlusion hides only the surface. The host frame
        // separately detaches when its tab/document becomes unobserved.
        view.hide().map_err(|_| "Native view could not be hidden")?;
        return Ok(());
    }
    if !current(&surface) {
        return Err("Preview attachment was cancelled".into());
    }
    view.set_position(tauri::LogicalPosition::new(rect.x, rect.y))
        .map_err(|_| "Native position failed")?;
    view.set_size(tauri::LogicalSize::new(rect.width, rect.height))
        .map_err(|_| "Native size failed")?;
    view.show().map_err(|_| "Native view could not be shown")?;
    Ok(())
}

// Separate from lease renewal and all UI requests, so a slow daemon cannot delay supervision.
async fn watch_guard(app: tauri::AppHandle, surface: Arc<Surface>) {
    let mut stopped = surface.stopped.subscribe();
    let mut watchdog = Watchdog::default();
    loop {
        tokio::select! {
            biased;
            _ = wait_stopped(&mut stopped) => return,
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
        let result = tokio::select! {
            biased;
            _ = wait_stopped(&mut stopped) => return,
            result = check_guard(&app, surface.clone(), &mut watchdog) => result
        };
        if let Err(message) = result {
            if current(&surface) {
                report_stopped(&app, &surface, message);
                end(&app, &surface);
            }
            return;
        }
    }
}

// Runs from the native timer even when nobody observes, inputs or captures the preview.
async fn check_guard(
    app: &tauri::AppHandle,
    surface: Arc<Surface>,
    watchdog: &mut Watchdog,
) -> Result<(), &'static str> {
    let host_bytes = pressure::host_bytes()?;
    if host_bytes >= guard::STOP_BYTES {
        return Err("The desktop is under memory pressure. Stop other work before reloading this captured build.");
    }
    if !surface.created.load(Ordering::SeqCst) {
        return Ok(());
    }
    // Queue fairly behind the current transaction. New UI calls use try_acquire, so they
    // cannot continually steal the guard's next turn while each individually responds.
    let _permit = surface
        .requests
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| "Preview console protection is unavailable")?;
    let loaded = surface.loaded.load(Ordering::SeqCst);
    let value = evaluate_held(app, surface.clone(), "typeof window.__cadrePreviewGuard === 'function' ? window.__cadrePreviewGuard() : '{\"pending\":true}'".into())
        .await
        .map_err(|_| {
            "This preview stopped responding. Fix the game before reloading the captured build."
        })?;
    // A responsive WebView may still be loading its first document. Creation retains an
    // eight-second loading deadline; even the first project script must answer this probe.
    if !loaded && value == json!({"pending": true}) {
        return Ok(());
    }
    let snapshot = Snapshot::parse(&value.to_string())?;
    *surface.latest_guard.lock().unwrap() = Some(snapshot.clone());
    watchdog.sample(snapshot, std::time::Instant::now(), host_bytes)
}

/// Return bounded guard counters and host pressure without evaluating the game WebView. This
/// remains useful when a renderer is busy: CPU, heap and PID are intentionally null because
/// WebKit does not expose a stable per-view identity through its public API.
#[tauri::command]
pub async fn game_preview_telemetry(run_id: String) -> Result<Value, String> {
    let surface = get(&run_id)?;
    let host_bytes = pressure::host_bytes()?;
    let guard = surface.latest_guard.lock().unwrap().clone();
    Ok(json!({
        "runId": run_id,
        "loaded": surface.loaded.load(Ordering::SeqCst),
        "created": surface.created.load(Ordering::SeqCst),
        "host": {
            "physicalBytes": host_bytes,
            "pressure": guard::pressure_band(host_bytes),
            "admissionBytes": guard::ADMISSION_BYTES,
            "stopBytes": guard::STOP_BYTES,
        },
        "guard": guard.map(|snapshot| json!({
            "armed": snapshot.armed,
            "calls": snapshot.calls,
            "dropped": snapshot.dropped,
            "errors": snapshot.errors,
            "forwarded": snapshot.forwarded,
        })),
        "renderer": {
            "cpuPercent": Value::Null,
            "heapBytes": Value::Null,
            "pid": Value::Null,
            "supported": false,
            "reason": "WebKit does not expose a stable per-view renderer identity",
        },
    }))
}

async fn evaluate(
    app: &tauri::AppHandle,
    surface: Arc<Surface>,
    script: String,
) -> Result<Value, String> {
    let app = app.clone();
    serialized(surface.requests.clone(), async move {
        evaluate_held(&app, surface, script).await
    })
    .await
}

// Caller holds the surface operation permit for the entire descriptor/command
// transaction. Sequence allocation and snapshots cannot interleave with input.
async fn evaluate_held(
    app: &tauri::AppHandle,
    surface: Arc<Surface>,
    script: String,
) -> Result<Value, String> {
    evaluate_held_with_limits(app, surface, script, Duration::from_secs(2), 61_440).await
}

async fn evaluate_held_with_limits(
    app: &tauri::AppHandle,
    surface: Arc<Surface>,
    script: String,
    deadline: Duration,
    limit: usize,
) -> Result<Value, String> {
    if !current(&surface) {
        return Err("Preview attachment was cancelled".into());
    }
    let view = app
        .get_webview(&surface.label)
        .ok_or("The native game is not attached")?;
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    let callback_surface = surface.clone();
    view.eval_with_callback(script, move |value| {
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(if current(&callback_surface) && value.len() <= 131_072 {
                Some(value)
            } else {
                None
            });
        }
    })
    .map_err(|_| "Game request failed")?;
    let result = tokio::time::timeout(deadline, rx).await;
    if !current(&surface) {
        return Err("Preview attachment was cancelled".into());
    }
    let encoded = match result {
        Ok(Ok(Some(value))) => value,
        _ => {
            report_stopped(app, &surface, "This preview stopped responding. Fix the game before reloading the captured build.");
            end(app, &surface);
            return Err("The game did not answer within its request limit".into());
        }
    };
    let text: String = serde_json::from_str(&encoded).map_err(|_| "Invalid game response")?;
    if text.len() > limit {
        return Err("Game response exceeded its limit".into());
    }
    serde_json::from_str(&text).map_err(|_| "Invalid game response".into())
}

#[tauri::command]
pub async fn game_preview_observe(app: tauri::AppHandle, run_id: String) -> Result<Value, String> {
    let surface = get(&run_id)?;
    let value = evaluate(&app, surface.clone(), include_str!("contract.js").into()).await?;
    if !current(&surface) {
        return Err("Preview attachment was cancelled".into());
    }
    Ok(
        json!({"source":"untrusted-game","loaded":surface.loaded.load(Ordering::SeqCst),"observation":value}),
    )
}

#[tauri::command]
pub async fn game_preview_input(
    app: tauri::AppHandle,
    run_id: String,
    actions: Vec<InputAction>,
) -> Result<Value, String> {
    let script = input_script(&actions)?;
    evaluate(&app, get(&run_id)?, script).await
}

#[tauri::command]
pub async fn game_preview_record_start(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<Value, String> {
    evaluate(
        &app,
        get(&run_id)?,
        include_str!("recording-start.js").into(),
    )
    .await
}

#[tauri::command]
pub async fn game_preview_record_stop(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<Value, String> {
    let value = evaluate(
        &app,
        get(&run_id)?,
        include_str!("recording-stop.js").into(),
    )
    .await?;
    if value["status"] == "recorded" {
        let recording: InputRecording = serde_json::from_value(value["recording"].clone())
            .map_err(|_| "Native game returned an invalid input recording".to_string())?;
        let checked = recording.checked_json()?;
        return Ok(json!({"status":"recorded","recording":checked}));
    }
    Ok(value)
}

#[tauri::command]
pub async fn game_preview_record_replay(
    app: tauri::AppHandle,
    run_id: String,
    recording: InputRecording,
) -> Result<Value, String> {
    let script = recording_replay_script(&recording)?;
    evaluate(&app, get(&run_id)?, script).await
}

#[tauri::command]
pub async fn game_preview_controls(app: tauri::AppHandle, run_id: String) -> Result<Value, String> {
    evaluate(
        &app,
        get(&run_id)?,
        controls_script(&json!({"kind":"describe"})),
    )
    .await
}

#[tauri::command]
pub async fn game_preview_control(
    app: tauri::AppHandle,
    run_id: String,
    command: ControlCommand,
) -> Result<Value, String> {
    let mut command = command.checked_json()?;
    let surface = get(&run_id)?;
    serialized(surface.requests.clone(), async move {
        let descriptor = evaluate_held(
            &app,
            surface.clone(),
            controls_script(&json!({"kind":"describe"})),
        )
        .await?;
        if descriptor["status"] != "available" {
            return Err("This game does not provide valid Live controls".into());
        }
        let last = descriptor["descriptor"]["lastSequence"]
            .as_u64()
            .ok_or("Invalid Live sequence")?;
        let sequence = {
            let mut own = surface.control_sequence.lock().unwrap();
            next_control_sequence(&mut own, last)?
        };
        command["sequence"] = json!(sequence);
        command["commandId"] = json!(uuid::Uuid::new_v4().to_string());
        evaluate_held(
            &app,
            surface,
            controls_script(&json!({"kind":"apply","command":command})),
        )
        .await
    })
    .await
}

fn source_snapshot(answer: &Value) -> Result<Value, String> {
    let d = &answer["descriptor"];
    if answer["status"] != "available"
        || d["simulation"]["faulted"] != false
        || d["capabilities"]["values"] != true
        || !d["sourceValues"].is_object()
        || d["values"].as_array().is_none_or(|v| v.is_empty())
    {
        return Err("This cooperative game has no supported source values binding. Temporary controls remain available.".into());
    }
    Ok(
        json!({"schemaRevision":d["schemaRevision"],"lastSequence":d["lastSequence"],"sourceValues":d["sourceValues"],"values":d["values"]}),
    )
}
async fn source_call(
    surface: &Arc<Surface>,
    method: &'static str,
    params: Value,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Result<(Value, tokio::sync::OwnedSemaphorePermit), String> {
    let (reply, mut receive) = oneshot::channel();
    surface
        .source
        .try_send(SourceRequest {
            method,
            params,
            reply,
            _permit: permit,
        })
        .map_err(|_| "A source operation is already pending")?;
    let response = match tokio::time::timeout(Duration::from_secs(7), &mut receive).await {
        Ok(Ok(response)) => response,
        _ => {
            // Invalidate host controls without signalling stop: the driver must
            // retain the queued/in-flight RPC permit until its outcome settles.
            // Its next current() check then closes this quarantined surface.
            surface.source_uncertain.store(true, Ordering::SeqCst);
            surface.prepared_source.lock().unwrap().take();
            // Keep a buffered reply/permit alive until quarantine is visible.
            drop(receive);
            return Err("Source completion is unknown. Read the file before retrying.".into());
        }
    };
    if !current(surface) {
        return Err(
            "Source completion is unknown. The preview changed; read the file before retrying."
                .into(),
        );
    }
    Ok((response.result?, response.permit))
}

#[tauri::command]
pub async fn game_preview_source_prepare(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<Value, String> {
    let surface = get(&run_id)?;
    let permit = surface
        .requests
        .clone()
        .try_acquire_owned()
        .map_err(|_| "A game request is already pending")?;
    surface.prepared_source.lock().unwrap().take();
    let snapshot = source_snapshot(
        &evaluate_held(
            &app,
            surface.clone(),
            controls_script(&json!({"kind":"sourceDescribe"})),
        )
        .await?,
    )?;
    let (result, _permit) = source_call(
        &surface,
        "values.prepare",
        json!({"snapshot":snapshot}),
        permit,
    )
    .await?;
    if result["status"] == "prepared" {
        let token = result["token"]
            .as_str()
            .filter(|s| s.len() == 36)
            .ok_or("Invalid source preparation")?
            .to_owned();
        *surface.prepared_source.lock().unwrap() = Some((token, snapshot));
    } else if result["status"] != "unchanged" {
        return Err("Invalid source preparation".into());
    }
    Ok(result)
}

#[tauri::command]
pub async fn game_preview_source_save(
    app: tauri::AppHandle,
    run_id: String,
    token: String,
) -> Result<Value, String> {
    let surface = get(&run_id)?;
    let permit = surface
        .requests
        .clone()
        .try_acquire_owned()
        .map_err(|_| "A game request is already pending")?;
    // Consume before either native evaluation or RPC: ambiguous completion is never retried.
    let (expected, snapshot) = surface
        .prepared_source
        .lock()
        .unwrap()
        .take()
        .ok_or("Read source changes before saving")?;
    if token != expected {
        return Err("The source preview changed. Read source changes again.".into());
    }
    let fresh = source_snapshot(
        &evaluate_held(
            &app,
            surface.clone(),
            controls_script(&json!({"kind":"sourceDescribe"})),
        )
        .await?,
    )?;
    if serde_json::to_vec(&fresh).map_err(|_| "Invalid source snapshot")?
        != serde_json::to_vec(&snapshot).map_err(|_| "Invalid source snapshot")?
    {
        return Err("The game values changed after preview. Read source changes again.".into());
    }
    source_call(
        &surface,
        "values.save",
        json!({"token":token,"snapshot":snapshot}),
        permit,
    )
    .await
    .map(|(result, _permit)| result)
}

#[cfg(windows)]
fn parse_png_dimensions(png: &[u8]) -> Result<(u32, u32), String> {
    // 8-byte PNG signature + 4-byte IHDR length (13) + 4-byte "IHDR" + 13-byte data + 4-byte CRC = 33 bytes minimum.
    if png.len() < 33
        || &png[..8] != b"\x89PNG\r\n\x1a\n"
        || u32::from_be_bytes(png[8..12].try_into().unwrap()) != 13
        || &png[12..16] != b"IHDR"
    {
        return Err("Game snapshot is not a valid PNG".into());
    }
    let width = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(png[20..24].try_into().unwrap());
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err("Game snapshot exceeded its pixel limit".into());
    }
    Ok((width, height))
}

#[tauri::command]
pub async fn game_preview_capture(
    app: tauri::AppHandle,
    run_id: String,
    allow_hidden: Option<bool>,
) -> Result<Value, String> {
    use base64::Engine;

    let surface = get(&run_id)?;
    serialized(surface.requests.clone(), async move {
    let clock_at = std::time::Instant::now();
    let clock = evaluate_held_with_limits(
        &app, surface.clone(), include_str!("film-clock.js").into(),
        Duration::from_millis(250), 256,
    ).await?;
    let view = app
        .get_webview(&surface.label)
        .ok_or("The native game is not attached")?;
    let (tx, rx) = oneshot::channel::<Result<(Vec<u8>, u32, u32), String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let callback_surface = surface.clone();
    view.with_webview(move |platform| {
        #[cfg(target_os = "macos")]
        let result = (|| {
            use block2::RcBlock;
            use objc2::{AnyThread, MainThreadMarker};
            use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
            use objc2_foundation::{NSDictionary, NSError, NSNumber};
            use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

            if !current(&callback_surface) {
                return Err("Preview attachment was cancelled".to_string());
            }
            let mtm = MainThreadMarker::new().ok_or("Native snapshot is not on the UI thread")?;
            // SAFETY: Tauri supplies this WKWebView on its owning UI thread.
            let webview = unsafe { &*platform.inner().cast::<WKWebView>() };
            let bounds = webview.bounds();
            let width = bounds.size.width;
            let height = bounds.size.height;
            if (allow_hidden != Some(true) && webview.isHiddenOrHasHiddenAncestor())
                || !width.is_finite()
                || !height.is_finite()
                || width <= 1.
                || height <= 1.
                || width > 2048.
                || height > 2048.
            {
                return Err("Show the game before taking a snapshot".into());
            }
            let callback_tx = tx.clone();
            let stopped = callback_surface.clone();
            let callback = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                let answer = (|| {
                    if !current(&stopped) {
                        return Err("Preview attachment was cancelled".into());
                    }
                    if !error.is_null() || image.is_null() {
                        return Err("Game snapshot failed".into());
                    }
                    // SAFETY: WebKit owns the image throughout this completion callback.
                    let image = unsafe { &*image };
                    let data = image
                        .TIFFRepresentation()
                        .ok_or("Game snapshot has no bitmap")?;
                    if data.len() > 32 * 1024 * 1024 {
                        return Err("Game snapshot exceeded its bitmap limit".into());
                    }
                    let bitmap = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &data)
                        .ok_or("Game snapshot cannot be encoded")?;
                    let width = bitmap.pixelsWide();
                    let height = bitmap.pixelsHigh();
                    if width <= 0 || height <= 0 || width > 2048 || height > 2048 {
                        return Err("Game snapshot exceeded its pixel limit".into());
                    }
                    // SAFETY: An empty dictionary contains no incorrectly typed values.
                    let png = unsafe {
                        bitmap.representationUsingType_properties(
                            NSBitmapImageFileType::PNG,
                            &NSDictionary::new(),
                        )
                    }
                    .ok_or("Game snapshot cannot be encoded")?;
                    if png.len() > 4 * 1024 * 1024 {
                        return Err("Game snapshot exceeded its PNG limit".into());
                    }
                    Ok((png.to_vec(), width as u32, height as u32))
                })();
                if let Some(tx) = callback_tx.lock().unwrap().take() {
                    let _ = tx.send(answer);
                }
            });
            // Bound both axes even on a Retina display; never enlarge a tiny view.
            let configuration = unsafe { WKSnapshotConfiguration::new(mtm) };
            let scale = (1024. / width).min(1024. / height).min(1.);
            unsafe {
                configuration.setSnapshotWidth(Some(&NSNumber::new_f64(width * scale)));
                webview.takeSnapshotWithConfiguration_completionHandler(
                    Some(&configuration),
                    &callback,
                );
            }
            Ok(())
        })();
        #[cfg(windows)]
        let result = (|| {
            use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
            use webview2_com::CapturePreviewCompletedHandler;
            use windows::core::BOOL;
            use windows::Win32::Foundation::{HGLOBAL, RECT};
            use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
            use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

            if !current(&callback_surface) {
                return Err("Preview attachment was cancelled".to_string());
            }
            let controller = platform.controller();
            let mut visible = BOOL::default();
            // SAFETY: Tauri invokes `with_webview` on the owning STA UI thread with a live controller.
            unsafe { controller.IsVisible(&mut visible) }
                .map_err(|_| "Native snapshot is unavailable".to_string())?;
            let mut rect = RECT::default();
            unsafe { controller.Bounds(&mut rect) }
                .map_err(|_| "Native snapshot is unavailable".to_string())?;
            let width = rect.right.saturating_sub(rect.left);
            let height = rect.bottom.saturating_sub(rect.top);
            if (allow_hidden != Some(true) && !visible.as_bool())
                || width <= 1
                || height <= 1
                || width > 4096
                || height > 4096
            {
                return Err("Show the game before taking a snapshot".into());
            }
            let core = unsafe { controller.CoreWebView2() }
                .map_err(|_| "Native snapshot is unavailable".to_string())?;
            let stream: IStream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }
                .map_err(|_| "Game snapshot stream could not be created".to_string())?;
            let stream_cb = stream.clone();
            let callback_tx = tx.clone();
            let stopped = callback_surface.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
                let answer = (|| {
                    if !current(&stopped) {
                        return Err("Preview attachment was cancelled".to_string());
                    }
                    hr.map_err(|_| "Game snapshot failed".to_string())?;
                    let mut stat = STATSTG::default();
                    // SAFETY: `stream_cb` is a live COM `IStream` owned by this callback closure.
                    unsafe { stream_cb.Stat(&mut stat, STATFLAG_NONAME) }
                        .map_err(|_| "Game snapshot stream could not be inspected".to_string())?;
                    if stat.cbSize == 0 || stat.cbSize > 4 * 1024 * 1024 {
                        return Err("Game snapshot exceeded its PNG limit".into());
                    }
                    unsafe { stream_cb.Seek(0, STREAM_SEEK_SET, None) }
                        .map_err(|_| "Game snapshot stream could not be rewound".to_string())?;
                    let total = stat.cbSize as usize;
                    let mut png = vec![0u8; total];
                    let mut offset = 0usize;
                    while offset < total {
                        let mut read = 0u32;
                        let remaining = (total - offset) as u32;
                        let hr = unsafe {
                            stream_cb.Read(
                                png[offset..].as_mut_ptr().cast(),
                                remaining,
                                Some(&mut read),
                            )
                        };
                        if hr.is_err() || read == 0 {
                            return Err("Game snapshot stream read failed".into());
                        }
                        offset += read as usize;
                    }
                    let (w, h) = parse_png_dimensions(&png)?;
                    Ok((png, w, h))
                })();
                if let Some(tx) = callback_tx.lock().unwrap().take() {
                    let _ = tx.send(answer);
                }
                Ok(())
            }));
            // SAFETY: `stream` and `handler` are valid COM interface pointers for the call.
            unsafe {
                core.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &handler,
                )
            }
            .map_err(|_| "Game snapshot failed to start".to_string())?;
            Ok(())
        })();
        if let Err(error) = result {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(Err(error));
            }
        }
    })
    .map_err(|_| "Native snapshot is unavailable")?;
    let result = tokio::time::timeout(Duration::from_secs(3), rx).await;
    if !current(&surface) {
        return Err("Preview attachment was cancelled".into());
    }
    let (png, width, height) = match result {
        Ok(Ok(result)) => result?,
        _ => {
            end(&app, &surface);
            return Err("Game snapshot timed out".into());
        }
    };
    Ok(
        json!({"source":"untrusted-game","mime":"image/png","width":width,"height":height,"base64":base64::engine::general_purpose::STANDARD.encode(png),"clock":clock,"clockAgeMs":clock_at.elapsed().as_secs_f64()*1000.}),
    )
    }).await
}

pub fn window_closed(label: &str) {
    // Remove capacity immediately; signal after dropping the map lock so a
    // callback testing its watch cannot invert the map/watch lock order.
    let entries = {
        let mut surfaces = surfaces().lock().unwrap();
        let entries: Vec<_> = surfaces
            .values()
            .filter(|surface| surface.window == label)
            .cloned()
            .collect();
        surfaces.retain(|_, surface| surface.window != label);
        entries
    };
    for entry in entries {
        entry.stopped.send_replace(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_png_header_validation_enforces_signature_and_pixel_bounds() {
        #[cfg(windows)]
        {
            let mut png = Vec::new();
            png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            png.extend_from_slice(&13u32.to_be_bytes());
            png.extend_from_slice(b"IHDR");
            png.extend_from_slice(&640u32.to_be_bytes());
            png.extend_from_slice(&360u32.to_be_bytes());
            png.extend_from_slice(&[8, 6, 0, 0, 0]); // bit depth, color type, compression, filter, interlace
            png.extend_from_slice(&[0u8; 4]); // CRC placeholder
            assert_eq!(parse_png_dimensions(&png).unwrap(), (640, 360));
            assert!(parse_png_dimensions(&png[..24]).is_err());
            let mut bad_len = png.clone();
            bad_len[8..12].copy_from_slice(&12u32.to_be_bytes());
            assert!(parse_png_dimensions(&bad_len).is_err());
            let mut bad_sig = png.clone();
            bad_sig[0] = 0;
            assert!(parse_png_dimensions(&bad_sig).is_err());
            let mut zero = png.clone();
            zero[16..20].copy_from_slice(&0u32.to_be_bytes());
            assert!(parse_png_dimensions(&zero).is_err());
            let mut huge = png;
            huge[16..20].copy_from_slice(&4097u32.to_be_bytes());
            assert!(parse_png_dimensions(&huge).is_err());
        }
    }
    #[tokio::test]
    async fn teardown_before_driver_subscription_cancels_without_another_signal() {
        let (stopped, _) = watch::channel(false);
        stopped.send_replace(true);
        let mut receiver = stopped.subscribe();
        tokio::time::timeout(Duration::from_millis(100), wait_stopped(&mut receiver))
            .await
            .expect("a surface stopped before drive began must cancel immediately");
    }

    #[test]
    fn window_close_removes_capacity_without_waiting_for_drive_cleanup() {
        let (stopped, _) = watch::channel(false);
        let id = uuid::Uuid::new_v4().to_string();
        let surface = Arc::new(Surface {
            label: "test-view".into(),
            window: "closed-fixture".into(),
            identity: Identity {
                machine_id: "test-machine".into(),
                session_id: Some("test-session".into()),
                workspace_path: None,
                instance_id: "test-tab".into(),
                run_id: id.clone(),
            },
            loaded: AtomicBool::new(false),
            created: AtomicBool::new(false),
            source_uncertain: AtomicBool::new(false),
            stopped,
            requests: Arc::new(Semaphore::new(1)),
            control_sequence: Mutex::new(0),
            latest_guard: Mutex::new(None),
            source: mpsc::channel(1).0,
            prepared_source: Mutex::new(None),
        });
        surfaces()
            .lock()
            .unwrap()
            .insert(id.clone(), surface.clone());
        assert!(current(&surface));
        window_closed("closed-fixture");
        assert!(*surface.stopped.borrow());
        assert!(!surfaces().lock().unwrap().contains_key(&id));
        assert!(!current(&surface));
        assert!(get(&id).is_err());
    }

    #[tokio::test]
    async fn a_waiter_timeout_keeps_native_serialization_in_the_queued_rpc() {
        let (source, mut receiver) = mpsc::channel(1);
        let (stopped, _) = watch::channel(false);
        let id = uuid::Uuid::new_v4().to_string();
        let surface = Arc::new(Surface {
            label: "source-timeout".into(),
            window: "source-timeout".into(),
            identity: Identity {
                machine_id: "machine".into(),
                session_id: Some("session".into()),
                workspace_path: None,
                instance_id: "tab".into(),
                run_id: id.clone(),
            },
            loaded: AtomicBool::new(true),
            created: AtomicBool::new(true),
            source_uncertain: AtomicBool::new(false),
            stopped,
            requests: Arc::new(Semaphore::new(1)),
            control_sequence: Mutex::new(0),
            latest_guard: Mutex::new(None),
            source,
            prepared_source: Mutex::new(None),
        });
        surfaces().lock().unwrap().insert(id, surface.clone());
        let permit = surface.requests.clone().try_acquire_owned().unwrap();
        assert!(source_call(&surface, "values.save", json!({}), permit)
            .await
            .is_err());
        assert!(
            surface.requests.clone().try_acquire_owned().is_err(),
            "timed-out caller must not release queued native custody"
        );
        assert!(
            !current(&surface),
            "unknown completion must quarantine host controls"
        );
        assert!(get(&surface.identity.run_id).is_err());
        let queued = receiver.recv().await.unwrap();
        assert!(queued.reply.is_closed());
        assert!(surface.requests.clone().try_acquire_owned().is_err());
        drop(queued);
        assert!(surface.requests.clone().try_acquire_owned().is_ok());
        // A fresh attachment has independent publication custody.
        surface.source_uncertain.store(false, Ordering::SeqCst);
        let permit = surface.requests.clone().try_acquire_owned().unwrap();
        let waiting = source_call(&surface, "values.prepare", json!({}), permit);
        let respond = async {
            let request = receiver.recv().await.unwrap();
            let _ = request.reply.send(SourceReply {
                result: Ok(json!({"status":"prepared"})),
                permit: request._permit,
            });
        };
        let (result, ()) = tokio::join!(waiting, respond);
        let (_, publication_permit) = result.unwrap();
        assert!(
            surface.requests.clone().try_acquire_owned().is_err(),
            "native cache publication must retain reply custody"
        );
        drop(publication_permit);
        assert!(surface.requests.clone().try_acquire_owned().is_ok());
        window_closed("source-timeout");
    }

    #[test]
    fn source_snapshot_copies_only_bound_typed_state_and_refuses_unavailable_controls() {
        let available = json!({"status":"available","descriptor":{"schemaRevision":"schema-1","lastSequence":2,"sourceValues":{"path":"data/values.json","version":"a".repeat(64)},"capabilities":{"values":true},"simulation":{"faulted":false},"values":[{"id":"motion.grid","kind":"boolean","label":"Grid","value":false}],"privateGameState":"excluded"}});
        let snapshot = source_snapshot(&available).unwrap();
        assert_eq!(snapshot.as_object().unwrap().len(), 4);
        assert_eq!(snapshot["values"][0]["value"], false);
        assert!(snapshot.get("privateGameState").is_none());
        for pointer in ["/descriptor/sourceValues", "/descriptor/values"] {
            let mut changed = available.clone();
            *changed.pointer_mut(pointer).unwrap() = Value::Null;
            assert!(source_snapshot(&changed).is_err());
        }
        for pointer in [
            "/descriptor/simulation/faulted",
            "/descriptor/capabilities/values",
        ] {
            let mut changed = available.clone();
            let slot = changed.pointer_mut(pointer).unwrap();
            *slot = json!(!slot.as_bool().unwrap());
            assert!(source_snapshot(&changed).is_err());
        }
        let mut changed = available;
        changed["status"] = json!("unavailable");
        assert!(source_snapshot(&changed).is_err());
    }
}
