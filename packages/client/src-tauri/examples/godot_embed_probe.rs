//! macOS integration probe. Run with an isolated Godot fixture path as argv[1].
//! The official Godot binary runs out of process; its shared layer is rendered in Tauri.
//! GODOT selects the executable; CADRE_GODOT_PROBE_INPUT=1 runs fixed AppKit input events.
#[cfg(target_os = "macos")]
#[path = "../../../../crates/cadred/src/godot_play/codec.rs"]
#[allow(dead_code)]
mod codec;
// The app's own module, shared rather than copied. The probe drives a subset of it (no cursor
// shapes, no mouse warps, not the packaged probe hook), so the rest reads as dead code here.
#[cfg(target_os = "macos")]
#[path = "../src/godot_play/mod.rs"]
#[allow(dead_code, unused_imports)]
mod godot_play;

#[cfg(target_os = "macos")]
fn main() {
    use codec::{write_message, Variant as V};
    use godot_play::{NativeEvent, NativeView};
    use std::{
        cell::RefCell,
        net::TcpListener,
        process::Command,
        sync::{Arc, Mutex},
    };
    thread_local! { static VIEW: RefCell<Option<NativeView>> = const { RefCell::new(None) }; }
    let project = std::env::args()
        .nth(1)
        .expect("pass an isolated Godot project directory");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let writer = Arc::new(Mutex::new(None::<(std::net::TcpStream, i64)>));
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let child = Arc::new(Mutex::new(None::<std::process::Child>));
    let setup_child = child.clone();
    let app = tauri::Builder::default()
        .setup(move |app| {
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "godot-probe",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title("Gear Cadre — Godot native embedding probe")
            .inner_size(1000.0, 650.0)
            .build()?;
            let event_writer = writer.clone();
            let drop_input = std::env::var("CADRE_GODOT_PROBE_DROP_INPUT").as_deref() == Ok("1");
            let view = NativeView::new(&window, move |event| {
                // Negative control: prove the fixture fails when native forwarding is absent.
                if drop_input && matches!(event, NativeEvent::Input { .. }) {
                    return;
                }
                let (method, args) = match event {
                    NativeEvent::Input { data } => ("embed:event", vec![V::Bytes(data)]),
                    NativeEvent::WindowEvent { event } => ("embed:win_event", vec![V::Int(event)]),
                    NativeEvent::Notification { notification } => {
                        ("embed:notification", vec![V::Int(notification)])
                    }
                    NativeEvent::DisplayState { data } => ("embed:ds_state", vec![V::Bytes(data)]),
                    NativeEvent::Resize { width, height } => {
                        ("embed:window_size", vec![V::Vector2i(width, height)])
                    }
                    NativeEvent::ReleaseMouse => ("embed:mouse_set_mode", vec![V::Int(0)]),
                };
                if let Some((stream, thread)) = event_writer.lock().unwrap().as_mut() {
                    if let Err(e) = write_message(stream, method, &args, *thread) {
                        eprintln!("input: {e}");
                    }
                }
            })?;
            view.set_rect(40.0, 90.0, 920.0, 510.0, true);
            VIEW.with(|v| *v.borrow_mut() = Some(view));
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                eprintln!("PROBE_CONNECTED");
                loop {
                    let message = match codec::read_message(&mut stream) {
                        Ok(m) => m,
                        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => continue,
                        Err(e) => {
                            eprintln!("PROBE_DISCONNECTED {e}");
                            break;
                        }
                    };
                    if message.name == "game_view:set_context_id" {
                        let context = codec::context_id(&message).unwrap().unwrap();
                        *writer.lock().unwrap() =
                            Some((stream.try_clone().unwrap(), message.thread_id));
                        eprintln!("PROBE_CONTEXT {context} thread {}", message.thread_id);
                        handle
                            .run_on_main_thread(move || {
                                VIEW.with(|v| {
                                    if let Some(view) = v.borrow().as_ref() {
                                        view.set_context(context);
                                        view.focus();
                                    }
                                })
                            })
                            .unwrap();
                    } else if message.name == "game_view:mouse_set_mode" {
                        if let Some(V::Int(mode)) = message.args.first() {
                            let mode = *mode as i32;
                            handle
                                .run_on_main_thread(move || {
                                    VIEW.with(|v| {
                                        if let Some(view) = v.borrow().as_ref() {
                                            view.set_mouse_mode(mode);
                                        }
                                    })
                                })
                                .unwrap();
                        }
                    } else if message.name == "output" || message.name == "error" {
                        eprintln!("GODOT {} {:?}", message.name, message.args);
                    }
                }
            });
            let process = Command::new(std::env::var("GODOT").unwrap_or("godot".into()))
                .args([
                    "--path",
                    &project,
                    "--remote-debug",
                    &format!("tcp://{address}"),
                    "--editor-pid",
                    &std::process::id().to_string(),
                    "--wid",
                    "1",
                    "--embedded",
                    "--resolution",
                    "1840x1020",
                    "--ignore-error-breaks",
                ])
                .args(std::env::args().skip(2))
                .spawn()?;
            eprintln!("PROBE_GODOT_PID {}", process.id());
            *setup_child.lock().unwrap() = Some(process);
            Ok(())
        })
        .build(context)
        .expect("create Tauri probe");
    app.run(move |_app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            VIEW.with(|v| {
                v.borrow_mut().take();
            });
            if let Some(mut process) = child.lock().unwrap().take() {
                let _ = process.kill();
                let _ = process.wait();
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("This integration probe requires macOS");
}
