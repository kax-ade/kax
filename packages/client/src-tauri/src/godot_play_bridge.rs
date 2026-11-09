//! Native-only access to a Godot run. Neither the iframe nor the main page chooses
//! a socket, process, or CAContext: all three are resolved by the local daemon.
#[cfg(target_os = "macos")]
mod native {
    use crate::godot_play::{NativeEvent, NativeView};
    pub use crate::native_daemon::Identity;
    use crate::native_daemon::{Local, NativeService};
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
        let mut local = Local::connect(identity.clone(), NativeService::GodotPlay).await?;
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
            local.close().await;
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
            local.close().await;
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
