//! Native-only access to a Godot run. Neither the iframe nor the main page chooses
//! a socket, process, or CAContext: all three are resolved by the local daemon.
#[cfg(target_os = "macos")]
mod native {
    use crate::godot_play::{NativeEvent, NativeView};
    use cadre_protocol::generated::{
        ClientCommand, ClientHello, DaemonEvent, DaemonInfoCmd, PluginCall, PluginContextRef,
    };
    use cadre_transport::{Subscription, TransportClient, TransportClientOptions};
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};
    use std::{
        cell::RefCell,
        collections::{HashMap, VecDeque},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };
    use tauri::{Emitter, Manager};
    use tokio::sync::{oneshot, watch};

    #[derive(Clone, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct Identity {
        pub machine_id: String,
        #[serde(
            default,
            deserialize_with = "cadre_protocol::serde_support::optional_non_null"
        )]
        pub session_id: Option<String>,
        #[serde(
            default,
            deserialize_with = "cadre_protocol::serde_support::optional_non_null"
        )]
        pub workspace_path: Option<String>,
        pub instance_id: String,
        pub run_id: String,
    }
    impl Identity {
        fn context(&self) -> Result<PluginContextRef, String> {
            let scope = match (&self.session_id, &self.workspace_path) {
                (Some(session), None) => session,
                (None, Some(workspace)) => workspace,
                _ => return Err("Godot runs require exactly one session or project scope".into()),
            };
            if [&self.run_id, scope, &self.instance_id, &self.machine_id]
                .iter()
                .any(|s| s.trim().is_empty() || s.len() > 4096 || s.contains('\0'))
            {
                return Err("Invalid Godot run identity".into());
            }
            Ok(PluginContextRef {
                machine_id: self.machine_id.clone(),
                session_id: self.session_id.clone(),
                workspace_path: self.workspace_path.clone(),
            })
        }
    }
    #[derive(Clone, Copy, Deserialize, Serialize)]
    #[serde(deny_unknown_fields)]
    pub struct Rect {
        pub x: f64,
        pub y: f64,
        pub width: f64,
        pub height: f64,
        pub visible: bool,
    }
    struct View {
        view: NativeView,
        window: String,
        stop: watch::Sender<bool>,
    }
    thread_local! {static VIEWS:RefCell<HashMap<String,View>>=RefCell::new(HashMap::new());}

    /// Plugin calls awaiting the daemon's answer, keyed by request id.
    type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

    struct Local {
        transport: TransportClient,
        identity: Identity,
        pending: Pending,
        _events: Subscription,
        _closed: Subscription,
    }
    #[derive(Deserialize)]
    struct Lock {
        port: u16,
        token: String,
        nonce: String,
    }
    impl Drop for Local {
        fn drop(&mut self) {
            let transport = self.transport.clone();
            tauri::async_runtime::spawn(async move {
                transport.close().await;
            });
        }
    }
    impl Local {
        async fn connect(identity: Identity) -> Result<Self, String> {
            identity.context()?;
            let lock: Lock = serde_json::from_slice(
                &std::fs::read(crate::paths::state_dir()?.join("daemon.lock"))
                    .map_err(|_| "The local daemon is not running")?,
            )
            .map_err(|_| "The local daemon lock is invalid")?;
            if lock.port == 0 || lock.token.is_empty() {
                return Err("The local daemon is not ready".into());
            }
            let transport = TransportClient::new(
                format!("ws://127.0.0.1:{}", lock.port),
                TransportClientOptions {
                    connect_timeout_ms: 5000,
                },
            );
            let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
            let answers = Arc::clone(&pending);
            let (info_tx, info_rx) = oneshot::channel();
            let info_tx = Arc::new(Mutex::new(Some(info_tx)));
            let events = transport.on_event(Arc::new(move |event| match event {
                // The pre-auth answer from a current daemon is redacted (#995 §1); only the
                // authenticated one carries the nonce compared below.
                DaemonEvent::DaemonInfoResult(info)
                    if info.nonce != cadre_protocol::DAEMON_INFO_REDACTED =>
                {
                    if let Some(tx) = info_tx.lock().unwrap().take() {
                        let _ = tx.send(info.clone());
                    }
                }
                DaemonEvent::PluginResult(result) => {
                    if let Some(id) = &result.request_id {
                        if let Some(tx) = answers.lock().unwrap().remove(id) {
                            let _ = tx.send(Ok(result.result.clone().unwrap_or(Value::Null)));
                        }
                    }
                }
                DaemonEvent::PluginError(error) => {
                    if let Some(id) = &error.request_id {
                        if let Some(tx) = answers.lock().unwrap().remove(id) {
                            let _ = tx.send(Err(error.message.clone()));
                        }
                    }
                }
                _ => {}
            }));
            let cancelled = Arc::clone(&pending);
            let closed = transport.on_close(Arc::new(move |_| {
                for (_, tx) in cancelled.lock().unwrap().drain() {
                    let _ = tx.send(Err("The local daemon disconnected".into()));
                }
            }));
            transport.connect().await.map_err(|e| e.to_string())?;
            // The token only once the listener proved it is the daemon the lock names (#995 §1).
            // Something else may hold the port; it gets neither the token nor the game.
            let url = format!("ws://127.0.0.1:{}", lock.port);
            let credentials = cadre_transport::LoopbackCredentials {
                token: lock.token,
                boot_nonce: Some(lock.nonce.clone()),
            };
            if let Err(err) = cadre_transport::present_loopback_token(
                &transport,
                &url,
                &credentials,
                ClientHello {
                    r#type: ClientHello::TYPE.into(),
                    name: "Godot Play native view".into(),
                    user_id: "cadre-godot-native".into(),
                    protocol_version: Some(cadre_transport::PROTOCOL_VERSION.into()),
                    token: None,
                },
                cadre_transport::IDENTITY_TIMEOUT_MS,
            )
            .await
            {
                transport.close().await;
                return Err(err.to_string());
            }
            // Asked again after authentication: the pre-auth answer is redacted, and the nonce
            // compared below must be the authenticated one.
            transport.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
                r#type: DaemonInfoCmd::TYPE.into(),
            }));
            let info = match tokio::time::timeout(Duration::from_secs(5), info_rx).await {
                Ok(Ok(info)) => info,
                _ => {
                    transport.close().await;
                    return Err("Local daemon handshake timed out or failed".into());
                }
            };
            if info.nonce != lock.nonce || info.machine_id.as_deref() != Some(&identity.machine_id)
            {
                transport.close().await;
                return Err(
                    "Godot Play can only display games from this desktop's local daemon".into(),
                );
            }
            Ok(Self {
                transport,
                identity,
                pending,
                _events: events,
                _closed: closed,
            })
        }
        async fn call(&mut self, method: &str, extra: Value) -> Result<Value, String> {
            let context = self.identity.context()?;
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            self.pending.lock().unwrap().insert(id.clone(), tx);
            let mut params = extra;
            params["runId"] = json!(self.identity.run_id);
            self.transport.send(&ClientCommand::PluginCall(PluginCall {
                r#type: PluginCall::TYPE.into(),
                plugin_id: "cadre.godot-play".into(),
                contribution_id: "cadre.godot-play.service".into(),
                instance_id: Some(self.identity.instance_id.clone()),
                context,
                method: method.into(),
                params: Some(params),
                request_id: Some(id.clone()),
            }));
            let reply = tokio::time::timeout(Duration::from_secs(5), rx).await;
            self.pending.lock().unwrap().remove(&id);
            let envelope = reply
                .map_err(|_| "Godot Play request timed out")?
                .map_err(|_| "Godot Play disconnected")??;
            if envelope["ok"] == true {
                Ok(envelope["value"].clone())
            } else {
                Err(envelope["error"]["message"]
                    .as_str()
                    .unwrap_or("Godot Play request failed")
                    .into())
            }
        }
    }
    struct Inputs {
        events: Mutex<VecDeque<NativeEvent>>,
        overflow: AtomicBool,
    }
    impl Inputs {
        fn push(&self, event: NativeEvent) {
            let mut events = self.events.lock().unwrap();
            // Coalesce consecutive pointer moves, preserving every key/button edge.
            if matches!(&event,NativeEvent::Input{data} if data.first()==Some(&2))
                && matches!(events.back(),Some(NativeEvent::Input{data}) if data.first()==Some(&2))
            {
                // Relative movement cannot be discarded: preserve those samples too.
                if let Some(NativeEvent::Input { data }) = events.back_mut() {
                    if let NativeEvent::Input { data: next } = &event {
                        if data.len() == 31 && next.len() == 31 {
                            let mut merged = next.clone();
                            for offset in [22, 26] {
                                let a = f32::from_le_bytes(
                                    data[offset..offset + 4].try_into().unwrap(),
                                );
                                let b = f32::from_le_bytes(
                                    next[offset..offset + 4].try_into().unwrap(),
                                );
                                merged[offset..offset + 4].copy_from_slice(&(a + b).to_le_bytes());
                            }
                            *data = merged;
                            return;
                        }
                    }
                }
            }
            if events.len() >= 512 {
                self.overflow.store(true, Ordering::SeqCst);
            } else {
                events.push_back(event);
            }
        }
        fn take(&self) -> Vec<NativeEvent> {
            let mut events = self.events.lock().unwrap();
            let count = events.len().min(256);
            events.drain(..count).collect()
        }
    }
    fn apply(
        app: &tauri::AppHandle,
        run_id: &str,
        surface: Value,
        last_context: &mut Option<u32>,
    ) -> Result<(), String> {
        let context = surface["contextId"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= u32::MAX as u64)
            .map(|n| n as u32);
        let changed = context != *last_context;
        *last_context = context;
        let id = run_id.to_owned();
        app.run_on_main_thread(move || {
            VIEWS.with(|views| {
                if let Some(host) = views.borrow().get(&id) {
                    if changed {
                        if let Some(context) = context {
                            #[cfg(feature = "godot-embed-probe")]
                            eprintln!("PACKAGED_NATIVE_RUN run_id={} context={}", id, context);
                            host.view.set_context(context);
                        }
                    }
                    if let Some(messages) = surface["messages"].as_array() {
                        for message in messages {
                            if message["method"] == "game_view:mouse_set_mode" {
                                if let Some(mode) = message["args"][0]
                                    .as_i64()
                                    .filter(|mode| (0..=4).contains(mode))
                                {
                                    host.view.set_mouse_mode(mode as i32);
                                }
                            } else if message["method"] == "game_view:cursor_set_shape" {
                                if let Some(shape) = message["args"][0]
                                    .as_i64()
                                    .filter(|shape| (0..=16).contains(shape))
                                {
                                    host.view.set_cursor_shape(shape as i32);
                                }
                            } else if message["method"] == "game_view:warp_mouse" {
                                if let (Some(x), Some(y)) = (
                                    message["args"][0][0].as_f64(),
                                    message["args"][0][1].as_f64(),
                                ) {
                                    if x.is_finite()
                                        && y.is_finite()
                                        && x.abs() <= 16384.
                                        && y.abs() <= 16384.
                                    {
                                        host.view.warp_mouse(x, y);
                                    }
                                }
                            }
                        }
                    }
                }
            })
        })
        .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub async fn godot_play_attach(
        window: tauri::WebviewWindow,
        identity: Identity,
    ) -> Result<(), String> {
        let mut local = Local::connect(identity.clone()).await?;
        let initial = local.call("run.attach", json!({})).await?;
        #[cfg(feature = "godot-embed-probe")]
        eprintln!(
            "PACKAGED_NATIVE_SCOPE run_id={} session={:?} workspace={:?}",
            identity.run_id, identity.session_id, identity.workspace_path
        );
        let app = window.app_handle().clone();
        let label = window.label().to_owned();
        let id = identity.run_id.clone();
        let inputs = Arc::new(Inputs {
            events: Mutex::new(VecDeque::new()),
            overflow: AtomicBool::new(false),
        });
        let native_inputs = Arc::clone(&inputs);
        let (stop, mut stopped) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel();
        let create_id = id.clone();
        app.run_on_main_thread(move || {
            let result = VIEWS.with(|views| {
                let mut views = views.borrow_mut();
                if views.contains_key(&create_id) {
                    return Err("This game already has a native view".to_string());
                }
                let view = NativeView::new(&window, move |event| native_inputs.push(event))?;
                views.insert(
                    create_id,
                    View {
                        view,
                        window: label,
                        stop,
                    },
                );
                Ok(())
            });
            let _ = ready_tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        if let Err(error) = ready_rx.await.map_err(|_| "Native view creation failed")? {
            local.transport.close().await;
            return Err(error);
        }
        let mut last_context = None;
        apply(&app, &id, initial, &mut last_context)?;
        tauri::async_runtime::spawn(async move {
            let mut seq = 0u64;
            let mut tick = tokio::time::interval(Duration::from_millis(16));
            let mut idle = 0;
            let result:Result<(),String>=async {
                loop {
                    tokio::select! {_=stopped.changed()=>break,_=tick.tick()=>{}}
                    if inputs.overflow.load(Ordering::SeqCst){return Err("Game input could not keep up; the game was stopped to release its keys.".into());}
                    let events=if last_context.is_some(){inputs.take()}else{Vec::new()};
                    let surface=if !events.is_empty(){seq+=1;local.call("run.control",json!({"seq":seq,"events":events})).await?}
                    else {idle+=1;if idle<6{continue;}idle=0;local.call("run.surface",json!({})).await?};
                    if matches!(surface["run"]["state"].as_str(),Some("stopped"|"exited"|"failed")){break;}
                    apply(&app,&id,surface,&mut last_context)?;
                }Ok(())
            }.await;
            if let Err(message) = result {
                let _ = app.emit(
                    "godot-play:native-error",
                    json!({"runId":id,"message":message}),
                );
            }
            local.transport.close().await;
            let _ = app.run_on_main_thread(move || {
                VIEWS.with(|views| {
                    views.borrow_mut().remove(&id);
                })
            });
        });
        Ok(())
    }
    #[tauri::command]
    pub fn godot_play_viewport(
        window: tauri::WebviewWindow,
        run_id: String,
        rect: Rect,
    ) -> Result<(), String> {
        let size = window
            .inner_size()
            .map_err(|e| e.to_string())?
            .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
        let rect = checked_rect(rect, size.width, size.height)?;
        let app = window.app_handle().clone();
        let label = window.label().to_owned();
        app.run_on_main_thread(move || {
            VIEWS.with(|views| {
                if let Some(host) = views.borrow().get(&run_id).filter(|v| v.window == label) {
                    host.view
                        .set_rect(rect.x, rect.y, rect.width, rect.height, rect.visible);
                }
            })
        })
        .map_err(|e| e.to_string())
    }
    #[tauri::command]
    pub fn godot_play_detach(window: tauri::WebviewWindow, run_id: String) -> Result<(), String> {
        let app = window.app_handle().clone();
        let label = window.label().to_owned();
        app.run_on_main_thread(move || {
            VIEWS.with(|views| {
                let mut views = views.borrow_mut();
                if views.get(&run_id).is_some_and(|v| v.window == label) {
                    if let Some(host) = views.remove(&run_id) {
                        host.stop.send_replace(true);
                    }
                }
            })
        })
        .map_err(|e| e.to_string())
    }
    pub fn window_closed(label: &str) {
        VIEWS.with(|views| {
            views.borrow_mut().retain(|_, host| {
                if host.window == label {
                    host.stop.send_replace(true);
                    false
                } else {
                    true
                }
            })
        });
    }
    pub fn checked_rect(mut rect: Rect, width: f64, height: f64) -> Result<Rect, String> {
        if [rect.x, rect.y, rect.width, rect.height]
            .iter()
            .any(|n| !n.is_finite())
            || rect.x < 0.0
            || rect.y < 0.0
            || rect.width < 0.0
            || rect.height < 0.0
        {
            return Err("The game surface must stay inside this window".into());
        }
        // The window may shrink between JavaScript measuring its pane and this
        // command running. Clip that older hint instead of treating a resize as
        // a fatal native error; the next viewport update supplies its new size.
        rect.x = rect.x.min(width);
        rect.y = rect.y.min(height);
        rect.width = rect.width.min((width - rect.x).max(0.0));
        rect.height = rect.height.min((height - rect.y).max(0.0));
        rect.visible &= rect.width > 0.0 && rect.height > 0.0;
        Ok(rect)
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn run_identity_preserves_either_session_or_project_scope() {
            for scope in [
                json!({"sessionId":"s1"}),
                json!({"workspacePath":"/Users/test/a project"}),
            ] {
                let mut value = json!({"machineId":"m1","instanceId":"i1","runId":"r1"});
                value
                    .as_object_mut()
                    .unwrap()
                    .extend(scope.as_object().unwrap().clone());
                let identity: Identity = serde_json::from_value(value).unwrap();
                let mut expected = scope;
                expected["machineId"] = json!("m1");
                assert_eq!(
                    serde_json::to_value(identity.context().unwrap()).unwrap(),
                    expected
                );
            }
        }
        #[test]
        fn run_identity_rejects_missing_ambiguous_null_or_empty_scopes() {
            for scope in [
                json!({}),
                json!({"sessionId":"s1","workspacePath":"/game"}),
                json!({"sessionId":""}),
                json!({"sessionId":"   "}),
                json!({"workspacePath":""}),
                json!({"workspacePath":"   "}),
                json!({"sessionId":null,"workspacePath":"/game"}),
                json!({"sessionId":"s1","workspacePath":null}),
                json!({"workspacePath":"x".repeat(4097)}),
            ] {
                let mut value = json!({"machineId":"m1","instanceId":"i1","runId":"r1"});
                value
                    .as_object_mut()
                    .unwrap()
                    .extend(scope.as_object().unwrap().clone());
                assert!(
                    serde_json::from_value::<Identity>(value.clone())
                        .map(|identity| identity.context().is_err())
                        .unwrap_or(true),
                    "accepted {value}"
                );
            }
            for field in ["contextId", "pid", "debuggerPort"] {
                let mut value =
                    json!({"machineId":"m1","instanceId":"i1","runId":"r1","sessionId":"s1"});
                value[field] = json!(123);
                assert!(serde_json::from_value::<Identity>(value).is_err());
            }
        }
        #[test]
        fn rejects_arbitrary_screen_rectangles() {
            assert!(checked_rect(
                Rect {
                    x: 10.,
                    y: 20.,
                    width: 600.,
                    height: 400.,
                    visible: true
                },
                800.,
                600.
            )
            .is_ok());
            for x in [-1., f64::NAN] {
                assert!(checked_rect(
                    Rect {
                        x,
                        y: 20.,
                        width: 600.,
                        height: 400.,
                        visible: true
                    },
                    800.,
                    600.
                )
                .is_err());
            }
        }
        #[test]
        fn an_older_viewport_is_clipped_after_window_shrink_without_stopping_the_game() {
            let clipped = checked_rect(
                Rect {
                    x: 600.,
                    y: 200.,
                    width: 200.,
                    height: 400.,
                    visible: true,
                },
                700.,
                500.,
            )
            .expect("a queued resize must not fail a healthy run");
            assert_eq!(
                (clipped.x, clipped.y, clipped.width, clipped.height),
                (600., 200., 100., 300.)
            );
            assert!(clipped.visible);
            let hidden = checked_rect(
                Rect {
                    x: 750.,
                    y: 200.,
                    width: 50.,
                    height: 400.,
                    visible: true,
                },
                700.,
                500.,
            )
            .unwrap();
            assert_eq!(hidden.x, 700.);
            assert_eq!(hidden.width, 0.);
            assert!(!hidden.visible);
        }
        #[test]
        fn pointer_coalescing_preserves_relative_motion_and_button_order() {
            let inputs = Inputs {
                events: Mutex::new(VecDeque::new()),
                overflow: AtomicBool::new(false),
            };
            let motion = |delta: f32| {
                let mut data = vec![0; 31];
                data[0] = 2;
                data[22..26].copy_from_slice(&delta.to_le_bytes());
                NativeEvent::Input { data }
            };
            inputs.push(motion(2.));
            inputs.push(motion(3.));
            inputs.push(NativeEvent::Input { data: vec![1; 12] });
            inputs.push(motion(7.));
            let events = inputs.take();
            assert_eq!(events.len(), 3);
            let NativeEvent::Input { data } = &events[0] else {
                panic!("motion expected")
            };
            assert_eq!(f32::from_le_bytes(data[22..26].try_into().unwrap()), 5.);
            assert!(matches!(&events[1],NativeEvent::Input{data} if data[0]==1));
        }
        #[test]
        fn queue_overflow_requires_stopping_instead_of_dropping_key_releases() {
            let inputs = Inputs {
                events: Mutex::new(VecDeque::new()),
                overflow: AtomicBool::new(false),
            };
            for _ in 0..513 {
                inputs.push(NativeEvent::ReleaseMouse);
            }
            assert!(inputs.overflow.load(Ordering::SeqCst));
            assert_eq!(inputs.take().len(), 256);
            assert_eq!(inputs.take().len(), 256);
        }
    }
}
#[cfg(target_os = "macos")]
pub use native::*;

#[cfg(not(target_os = "macos"))]
mod unsupported {
    #[tauri::command]
    pub fn godot_play_attach(identity: serde_json::Value) -> Result<(), String> {
        let _ = identity;
        Err("Godot Play currently supports the macOS desktop only".into())
    }
    #[tauri::command]
    pub fn godot_play_viewport(run_id: String, rect: serde_json::Value) -> Result<(), String> {
        let _ = (run_id, rect);
        Err("Godot Play currently supports the macOS desktop only".into())
    }
    #[tauri::command]
    pub fn godot_play_detach(run_id: String) -> Result<(), String> {
        let _ = run_id;
        Ok(())
    }
    pub fn window_closed(_: &str) {}
}
#[cfg(not(target_os = "macos"))]
pub use unsupported::*;
