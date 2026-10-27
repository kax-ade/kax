//! The frameless window's chrome: which window buttons the page draws, and where macOS puts its own.
//!
//! The window has no native title bar on any platform (frameless design, 2026-10-27). Windows and
//! Linux run undecorated, so the page draws minimize / maximize / close itself; macOS keeps its real
//! traffic lights over an overlay title bar, and the page only reserves room for them. Two commands
//! carry that:
//!
//! - [`window_chrome`] answers *which* buttons go on which side, and whether they are native. On
//!   Linux that is the desktop's own `gtk-decoration-layout`, which GNOME sets directly and KDE and
//!   Xfce mirror their button order into; it is read on the main thread (GTK objects are bound to
//!   it) and watched, so changing the setting takes effect without a restart
//!   ([`CHANGED_EVENT`]). It is best-effort rather than the window manager's policy: a desktop that
//!   mirrors nothing leaves GTK's default, and anything unreadable falls back to
//!   [`Layout::fallback`].
//! - [`set_traffic_light_inset`] moves the macOS buttons into whichever row of the page hosts them.
//!   Tauri 2.12 offers `traffic_light_position` on the window *builder* only, and tao's runtime
//!   setter is not reachable through Tauri, so this lays the three buttons out itself with tao's
//!   own algorithm (`tao::platform_impl::macos::view::inset_traffic_lights`). AppKit puts them back
//!   on some relayouts, so [`reapply`] runs again on resize, scale change and focus.
//!
//! What the webview gains is these two commands, and the `core:window:` permissions listed in
//! `capabilities/default.json` for dragging and the three buttons.

use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow, Window};

/// What the page listens for when the Linux button layout changes. The payload is a [`ChromeInfo`].
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // only Linux's setting changes
pub const CHANGED_EVENT: &str = "window-chrome-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Minimize,
    Maximize,
    Close,
}

impl Button {
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // read on Linux; tested everywhere
    fn parse(token: &str) -> Option<Self> {
        match token.trim() {
            "minimize" => Some(Self::Minimize),
            "maximize" => Some(Self::Maximize),
            "close" => Some(Self::Close),
            _ => None,
        }
    }
}

/// The buttons on each side of the window's top edge, in the order they are drawn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Layout {
    pub left: Vec<Button>,
    pub right: Vec<Button>,
}

impl Layout {
    /// Windows' arrangement, and what an unreadable or empty Linux setting means.
    pub fn fallback() -> Self {
        Self {
            left: vec![],
            right: vec![Button::Minimize, Button::Maximize, Button::Close],
        }
    }
}

/// Parse GTK's `gtk-decoration-layout`: `left-list:right-list`, comma-separated.
///
/// Only the three window buttons are kept. `icon`, `menu`, `appmenu` and `spacer` are decorations
/// this window does not draw, and a name repeated (on either side) is kept where it first appears,
/// so no button is ever drawn twice. A layout that names no button at all falls back, because a
/// window with no close button is not a choice anybody made on purpose.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // read on Linux; tested everywhere
pub fn parse_layout(raw: &str) -> Layout {
    let (left_raw, right_raw) = raw.split_once(':').unwrap_or(("", raw));
    let mut seen = Vec::new();
    let mut side = |list: &str| -> Vec<Button> {
        list.split(',')
            .filter_map(Button::parse)
            .filter(|button| {
                if seen.contains(button) {
                    false
                } else {
                    seen.push(*button);
                    true
                }
            })
            .collect()
    };
    let left = side(left_raw);
    let right = side(right_raw);
    if left.is_empty() && right.is_empty() {
        return Layout::fallback();
    }
    Layout { left, right }
}

/// What [`window_chrome`] answers. `native` means the OS draws the buttons and the page only
/// reserves room for them (macOS). `double_click` is what a double-click on a drag area does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeInfo {
    pub left: Vec<Button>,
    pub right: Vec<Button>,
    pub native: bool,
    pub double_click: &'static str,
}

impl ChromeInfo {
    #[cfg_attr(target_os = "macos", allow(dead_code))] // macOS draws nothing; tested everywhere
    fn drawn(layout: Layout) -> Self {
        Self {
            left: layout.left,
            right: layout.right,
            native: false,
            double_click: "maximize",
        }
    }
}

/// Managed state: the current answer, and (macOS) the last inset the page asked for.
pub struct ChromeState {
    info: Mutex<ChromeInfo>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))] // only macOS has buttons to move
    inset: Mutex<Option<(f64, f64)>>,
}

/// Map macOS's "Double-click a window's title bar to" preference (`AppleActionOnDoubleClick`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // read on macOS; tested everywhere
fn double_click_action(pref: Option<&str>) -> &'static str {
    match pref {
        Some("Minimize") => "minimize",
        Some("None") => "none",
        // "Maximize" is what macOS calls Zoom, and it is also the default when the key is unset.
        _ => "maximize",
    }
}

/// Build the first answer. Runs in `setup()`, which is on the main thread on every platform.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let info = initial_info(app);
    app.manage(ChromeState {
        info: Mutex::new(info),
        inset: Mutex::new(None),
    });
}

#[cfg(target_os = "macos")]
fn initial_info<R: Runtime>(_app: &AppHandle<R>) -> ChromeInfo {
    use objc2_foundation::{NSString, NSUserDefaults};
    let defaults = NSUserDefaults::standardUserDefaults();
    let pref = defaults
        .stringForKey(&NSString::from_str("AppleActionOnDoubleClick"))
        .map(|value| value.to_string());
    ChromeInfo {
        left: vec![Button::Close, Button::Minimize, Button::Maximize],
        right: vec![],
        native: true,
        double_click: double_click_action(pref.as_deref()),
    }
}

#[cfg(windows)]
fn initial_info<R: Runtime>(_app: &AppHandle<R>) -> ChromeInfo {
    ChromeInfo::drawn(Layout::fallback())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn initial_info<R: Runtime>(app: &AppHandle<R>) -> ChromeInfo {
    use gtk::prelude::*;
    use tauri::Emitter;
    let Some(settings) = gtk::Settings::default() else {
        return ChromeInfo::drawn(Layout::fallback());
    };
    let read = |settings: &gtk::Settings| {
        let raw: Option<String> = settings.property("gtk-decoration-layout");
        ChromeInfo::drawn(parse_layout(raw.as_deref().unwrap_or("")))
    };
    let handle = app.clone();
    settings.connect_notify_local(Some("gtk-decoration-layout"), move |settings, _| {
        let info = read(settings);
        if let Some(state) = handle.try_state::<ChromeState>() {
            *state
                .info
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = info.clone();
        }
        let _ = handle.emit(CHANGED_EVENT, info);
    });
    read(&settings)
}

#[tauri::command]
pub fn window_chrome(state: tauri::State<'_, ChromeState>) -> ChromeInfo {
    state
        .info
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Put the traffic lights at `x` (the first button's left edge) on the line `y` (the host row's
/// vertical centre), both CSS px from the window's top-left. A no-op off macOS.
///
/// Clamped to something a title bar can be, so a page that measured a collapsed row cannot throw
/// the buttons off the window.
#[tauri::command]
pub fn set_traffic_light_inset<R: Runtime>(
    window: WebviewWindow<R>,
    state: tauri::State<'_, ChromeState>,
    x: f64,
    y: f64,
) {
    if !x.is_finite() || !y.is_finite() {
        return;
    }
    let inset = (x.clamp(0.0, 4000.0), y.clamp(0.0, 200.0));
    *state
        .inset
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(inset);
    #[cfg(target_os = "macos")]
    apply_on_main(window.as_ref().window(), inset);
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

/// Re-apply the last inset after AppKit may have laid the buttons out again.
pub fn reapply<R: Runtime>(window: &Window<R>) {
    #[cfg(target_os = "macos")]
    if let Some(state) = window.try_state::<ChromeState>() {
        let inset = *state
            .inset
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(inset) = inset {
            apply_on_main(window.clone(), inset);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

#[cfg(target_os = "macos")]
fn apply_on_main<R: Runtime>(window: Window<R>, inset: (f64, f64)) {
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(ptr) = target.ns_window() {
            // SAFETY: `ns_window` is the live `NSWindow` Tauri owns for this window, and this runs
            // on the main thread, where AppKit objects may be touched.
            let ns_window: &objc2_app_kit::NSWindow =
                unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
            inset_traffic_lights(ns_window, inset.0, inset.1);
        }
    });
}

/// The buttons' top inset for a host row whose vertical centre is `y_centre`: what tao's
/// `inset_traffic_lights` takes as `y`, which is the distance from the window's top to theirs.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // used on macOS; tested everywhere
fn button_top(y_centre: f64, button_height: f64) -> f64 {
    (y_centre - button_height / 2.0).max(0.0)
}

/// tao's `inset_traffic_lights`, with `y` given as the centre line rather than the top edge.
#[cfg(target_os = "macos")]
fn inset_traffic_lights(window: &objc2_app_kit::NSWindow, x: f64, y_centre: f64) {
    use objc2_app_kit::NSWindowButton;
    let (Some(close), Some(miniaturize), Some(zoom)) = (
        window.standardWindowButton(NSWindowButton::CloseButton),
        window.standardWindowButton(NSWindowButton::MiniaturizeButton),
        window.standardWindowButton(NSWindowButton::ZoomButton),
    ) else {
        return;
    };
    // SAFETY: the buttons are alive (retained above) and their superviews are AppKit's title bar
    // views, which outlive this call on the main thread.
    let Some(container) = (unsafe { close.superview().and_then(|view| view.superview()) }) else {
        return;
    };
    let close_rect = close.frame();
    let y_top = button_top(y_centre, close_rect.size.height);
    let bar_height = close_rect.size.height + y_top;
    let mut bar = container.frame();
    bar.size.height = bar_height;
    bar.origin.y = window.frame().size.height - bar_height;
    container.setFrame(bar);

    let spacing = miniaturize.frame().origin.x - close_rect.origin.x;
    for (i, button) in [close, miniaturize, zoom].iter().enumerate() {
        let mut origin = button.frame().origin;
        origin.x = x + i as f64 * spacing;
        button.setFrameOrigin(origin);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gnome_default_is_close_on_the_right() {
        assert_eq!(
            parse_layout("appmenu:close"),
            Layout {
                left: vec![],
                right: vec![Button::Close]
            }
        );
    }

    #[test]
    fn a_mac_like_layout_is_on_the_left() {
        assert_eq!(
            parse_layout("close,minimize,maximize:"),
            Layout {
                left: vec![Button::Close, Button::Minimize, Button::Maximize],
                right: vec![]
            }
        );
    }

    #[test]
    fn buttons_can_be_on_both_sides() {
        assert_eq!(
            parse_layout("close:maximize"),
            Layout {
                left: vec![Button::Close],
                right: vec![Button::Maximize]
            }
        );
    }

    #[test]
    fn a_windows_like_layout_is_the_fallback() {
        assert_eq!(parse_layout(":minimize,maximize,close"), Layout::fallback());
    }

    #[test]
    fn empty_or_garbage_falls_back() {
        for raw in ["", "   ", "nonsense", "icon:menu", ":", "spacer,appmenu:"] {
            assert_eq!(parse_layout(raw), Layout::fallback(), "{raw:?}");
        }
    }

    #[test]
    fn a_layout_without_a_colon_is_read_as_the_right_side() {
        assert_eq!(
            parse_layout("minimize,close"),
            Layout {
                left: vec![],
                right: vec![Button::Minimize, Button::Close]
            }
        );
    }

    #[test]
    fn decorations_spacers_and_duplicates_are_dropped() {
        assert_eq!(
            parse_layout("icon,spacer,close,close:minimize,appmenu,close"),
            Layout {
                left: vec![Button::Close],
                right: vec![Button::Minimize]
            }
        );
    }

    #[test]
    fn the_double_click_preference_maps_to_an_action() {
        assert_eq!(double_click_action(Some("Maximize")), "maximize");
        assert_eq!(double_click_action(Some("Minimize")), "minimize");
        assert_eq!(double_click_action(Some("None")), "none");
        assert_eq!(double_click_action(None), "maximize");
    }

    #[test]
    fn the_buttons_are_centred_on_the_host_row_and_never_above_the_window() {
        // A 40px row starting 6px down: centre 26, a 14px button's top at 19.
        assert_eq!(button_top(26.0, 14.0), 19.0);
        assert_eq!(button_top(3.0, 14.0), 0.0);
    }

    #[test]
    fn the_page_reads_camel_case() {
        let json = serde_json::to_value(ChromeInfo::drawn(Layout::fallback())).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "left": [], "right": ["minimize", "maximize", "close"], "native": false, "doubleClick": "maximize"
            })
        );
    }
}
