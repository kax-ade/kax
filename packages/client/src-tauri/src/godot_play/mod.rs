//! Local macOS surface for Godot's embedded display server. Context IDs come only from
//! the authenticated daemon; this module deliberately exports no webview commands.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NativeEvent {
    Input { data: Vec<u8> },
    WindowEvent { event: i64 },
    Notification { notification: i64 },
    DisplayState { data: Vec<u8> },
    Resize { width: i32, height: i32 },
    ReleaseMouse,
}

#[cfg(target_os = "macos")]
mod macos {
    use super::NativeEvent;
    use std::ffi::c_void;
    use std::marker::PhantomData;
    use std::rc::Rc;

    type Callback = Box<dyn Fn(NativeEvent) + Send + Sync>;
    extern "C" {
        fn cadre_godot_view_create(
            window: *mut c_void,
            callback: extern "C" fn(*mut c_void, i32, *const u8, usize, f64, f64),
            user: *mut c_void,
        ) -> *mut c_void;
        fn cadre_godot_view_context(view: *mut c_void, context: u32);
        fn cadre_godot_view_rect(
            view: *mut c_void,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: bool,
        );
        // Probe-only, like `NativeView::focus` below.
        #[allow(dead_code)]
        fn cadre_godot_view_focus(view: *mut c_void);
        fn cadre_godot_view_mouse(view: *mut c_void, mode: i32);
        fn cadre_godot_view_cursor(view: *mut c_void, shape: i32);
        fn cadre_godot_view_warp(view: *mut c_void, x: f64, y: f64);
        fn cadre_godot_view_destroy(view: *mut c_void);
    }

    extern "C" fn receive(
        user: *mut c_void,
        kind: i32,
        bytes: *const u8,
        len: usize,
        a: f64,
        b: f64,
    ) {
        let callback = unsafe { &*(user as *const Callback) };
        let data = || {
            if len == 0 {
                Vec::new()
            } else {
                unsafe { std::slice::from_raw_parts(bytes, len) }.to_vec()
            }
        };
        let event = match kind {
            0 => NativeEvent::Input { data: data() },
            1 => NativeEvent::WindowEvent { event: a as i64 },
            2 => NativeEvent::Notification {
                notification: a as i64,
            },
            3 => NativeEvent::DisplayState { data: data() },
            4 => NativeEvent::Resize {
                width: a as i32,
                height: b as i32,
            },
            5 => NativeEvent::ReleaseMouse,
            _ => return,
        };
        // A callback crossing Objective-C must never unwind through AppKit.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(event)));
    }

    /// Must be created, updated and dropped on the AppKit main thread. !Send and !Sync
    /// keep ownership in the main-thread surface map, not the transport task.
    pub struct NativeView {
        ptr: *mut c_void,
        callback: *mut Callback,
        _main_thread: PhantomData<Rc<()>>,
    }
    impl NativeView {
        pub fn new(
            window: &tauri::WebviewWindow,
            callback: impl Fn(NativeEvent) + Send + Sync + 'static,
        ) -> Result<Self, String> {
            let window = window.ns_window().map_err(|e| e.to_string())?;
            let callback = Box::into_raw(Box::new(Box::new(callback) as Callback));
            let ptr = unsafe { cadre_godot_view_create(window, receive, callback.cast()) };
            if ptr.is_null() {
                unsafe {
                    drop(Box::from_raw(callback));
                }
                return Err("macOS could not create the Godot game surface".into());
            }
            Ok(Self {
                ptr,
                callback,
                _main_thread: PhantomData,
            })
        }
        pub fn set_context(&self, context: u32) {
            unsafe { cadre_godot_view_context(self.ptr, context) }
        }
        pub fn set_rect(&self, x: f64, y: f64, width: f64, height: f64, visible: bool) {
            unsafe { cadre_godot_view_rect(self.ptr, x, y, width, height, visible) }
        }
        // Only `examples/godot_embed_probe.rs` calls this. The app never needs to: the view takes
        // first responder itself on a click (`native.m`), so it is dead in the binary but not in
        // the example that shares this module.
        #[allow(dead_code)]
        pub fn focus(&self) {
            unsafe { cadre_godot_view_focus(self.ptr) }
        }
        pub fn set_mouse_mode(&self, mode: i32) {
            unsafe { cadre_godot_view_mouse(self.ptr, mode) }
        }
        pub fn set_cursor_shape(&self, shape: i32) {
            unsafe { cadre_godot_view_cursor(self.ptr, shape) }
        }
        pub fn warp_mouse(&self, x: f64, y: f64) {
            unsafe { cadre_godot_view_warp(self.ptr, x, y) }
        }
    }
    impl Drop for NativeView {
        fn drop(&mut self) {
            unsafe {
                cadre_godot_view_destroy(self.ptr);
                drop(Box::from_raw(self.callback));
            }
        }
    }
}
#[cfg(target_os = "macos")]
pub use macos::NativeView;

#[cfg(all(target_os = "macos", feature = "godot-embed-probe"))]
mod packaged_probe;
#[cfg(all(target_os = "macos", feature = "godot-embed-probe"))]
pub use packaged_probe::start as start_packaged_probe;
