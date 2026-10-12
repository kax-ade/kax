//! `cadre_notify`: put one notification on the desktop, and tell the page when it is clicked.
//!
//! ## Why a command of our own rather than `tauri-plugin-notification`
//!
//! The feature is *"clicking it takes me to the session that needs me"*, and the plugin cannot say
//! a notification was clicked on any desktop target: its `onAction` is a mobile API, and its desktop
//! half fires a notification and forgets it. A notification that cannot route its click is a toast,
//! not the feature. Registering the plugin would also publish its commands (`notify`,
//! `request_permission`, `register_action_types`, …) to the webview behind a `notification:` grant,
//! where this is one verb with nothing to grant — app commands are not subject to the ACL.
//!
//! So each platform gets the native API that *does* report the click:
//!
//! - **macOS**: `UNUserNotificationCenter`. Its delegate is called with the identifier of the
//!   notification that was clicked — on a queue Apple does not promise is the main one, so the
//!   delegate is an any-thread object and touches nothing but thread-safe Tauri handles. Nothing
//!   waits per notification. It refuses a process with no bundle identifier (an unbundled
//!   `tauri dev` binary raises an Objective-C exception rather than returning an error), so that is
//!   checked first and reported as unsupported.
//! - **Windows**: a WinRT toast with an `Activated` handler of its own, which also fires for a click
//!   in Action Center after the banner has timed out — waiting on `notify-rust`'s handle would not,
//!   because that wait ends at the first response and a timeout is one.
//! - **Linux**: `notify-rust`, whose handle blocks until the notification is clicked or closed — so
//!   each one is waited on from a thread that ends with it, and at most [`MAX_WAITERS`] of those
//!   exist at once; past that a notification is still shown, just not clickable.
//!
//! ## What the click does
//!
//! It raises the main window and emits [`ACTIVATED_EVENT`] carrying the id the page chose. The page
//! owns what the id *means* (which session, in which workspace); this side never learns it, so a
//! notification's routing cannot be changed by anything but the page that posted it.
//!
//! ## What this grants a compromised page
//!
//! It can put a notification of its own wording on the desktop under CADRE's name. That is a real,
//! small widening — the same class as `open_external_url` opening any web page — and it is bounded
//! here to text of a fixed size with an id that cannot carry anything but a token.

use tauri::{AppHandle, Emitter, Manager};

/// What the page listens for. The payload is the id it passed to [`cadre_notify`].
pub const ACTIVATED_EVENT: &str = "cadre://notification-activated";

/// Upper bounds on what reaches the OS. Not a security boundary — a toast is drawn as text — but a
/// transcript line is unbounded and a notification is a glance.
const MAX_ID_LEN: usize = 128;
const MAX_TITLE_CHARS: usize = 120;
const MAX_BODY_CHARS: usize = 400;

/// How many Linux notifications are watched for a click at once. See the module docs.
#[cfg(all(unix, not(target_os = "macos")))]
const MAX_WAITERS: usize = 32;

/// A notification the page asked for, checked and bounded.
#[derive(Debug, PartialEq, Eq)]
pub struct Checked {
    pub id: String,
    pub title: String,
    pub body: String,
}

/// Refuse an id that is not a short token, and bound the text.
///
/// The id travels back to the page in [`ACTIVATED_EVENT`] and, on macOS, is the notification's
/// identifier in the system's database — so it is held to `[A-Za-z0-9._:-]`, which is every id the
/// page mints and nothing that could be read as structure by either side.
pub fn check(id: &str, title: &str, body: &str) -> Result<Checked, String> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(format!(
            "a notification id must be 1 to {MAX_ID_LEN} characters"
        ));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        return Err("a notification id may only contain letters, digits and . _ : -".into());
    }
    let title = clean(title, MAX_TITLE_CHARS);
    if title.is_empty() {
        return Err("a notification needs a title".into());
    }
    Ok(Checked {
        id: id.to_owned(),
        title,
        body: clean(body, MAX_BODY_CHARS),
    })
}

/// Collapse control characters and runs of whitespace to single spaces, then cut to `max` chars
/// with an ellipsis. A notification is one or two lines; a newline from a transcript is noise.
fn clean(text: &str, max: usize) -> String {
    let collapsed = text
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.chars().count() <= max {
        return collapsed;
    }
    let mut cut: String = collapsed.chars().take(max - 1).collect();
    cut.push('…');
    cut
}

/// Whether the person is looking at CADRE right now: the main window is shown, not minimised, and
/// has the keyboard. Read here rather than in the page because the native window is the authority —
/// a webview's `document.hasFocus()` is what the *page* believes, and the page is what is asking.
fn in_foreground(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(false)
        && window.is_focused().unwrap_or(false)
}

/// Raise the window and hand the id to the page.
fn activate(app: &AppHandle, id: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Err(err) = app.emit_to("main", ACTIVATED_EVENT, id) {
        eprintln!("[cadre] could not route a notification click to the page: {err}");
    }
}

/// Post one notification. `Ok(false)` means it was deliberately not shown because the window is in
/// the foreground and the caller asked for background-only; `Err` is a sentence saying why it could
/// not be shown at all.
///
/// `async` on a synchronous body, as `save_recovery_kit` is, to keep it off the main thread: on
/// Linux `show()` is a blocking D-Bus round trip, and the event loop must not wait on it. Every API
/// it calls is safe off the main thread — the window getters dispatch to it, and the notification
/// center is thread-safe.
#[tauri::command(async)]
pub fn cadre_notify(
    app: AppHandle,
    id: String,
    title: String,
    body: String,
    only_in_background: bool,
) -> Result<bool, String> {
    let checked = check(&id, &title, &body)?;
    if only_in_background && in_foreground(&app) {
        return Ok(false);
    }
    platform::show(app, checked)?;
    Ok(true)
}

/// Platform setup that has to happen once, on the main thread, before the first notification.
pub fn init(app: &AppHandle) {
    platform::init(app);
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{activate, Checked};
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread};
    use objc2_foundation::{NSBundle, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::sync::OnceLock;
    use tauri::AppHandle;

    /// The handle the delegate routes clicks through. Set once in [`init`].
    static APP: OnceLock<AppHandle> = OnceLock::new();

    define_class!(
        // SAFETY: `NSObject` has no subclassing requirements, and this type does not implement
        // `Drop`. Any-thread, because the notification center does not promise which queue it calls
        // its delegate on; the type has no state, and `activate` uses only thread-safe handles.
        #[unsafe(super(NSObject))]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            /// Show the banner even while CADRE is frontmost. Whether to post at all was already
            /// decided by `cadre_notify` against the user's setting; without this, macOS silently
            /// drops every notification an active app posts, and "always" would mean "never".
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion_handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &block2::DynBlock<dyn Fn()>,
            ) {
                // Only the body click. Dismissing from Notification Center is a response too, and
                // routing it would yank the window forward for a notification the user threw away.
                // SAFETY: an extern static the framework defines, read after it has loaded.
                let default_action = unsafe { UNNotificationDefaultActionIdentifier };
                if response.actionIdentifier().isEqualToString(default_action) {
                    let id = response.notification().request().identifier().to_string();
                    if let Some(app) = APP.get() {
                        activate(app, &id);
                    }
                }
                completion_handler.call(());
            }
        }
    );

    impl Delegate {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            // SAFETY: `NSObject`'s designated initialiser, on a freshly allocated instance.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// A process macOS will hand a notification center to: one with a bundle identifier, running
    /// from an `.app`. `UNUserNotificationCenter` raises (it does not return an error) for anything
    /// else, and an Objective-C exception crossing into Rust aborts the app.
    fn bundled() -> bool {
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
    }

    pub fn init(app: &AppHandle) {
        let _ = APP.set(app.clone());
        if !bundled() {
            return;
        }
        let delegate = Delegate::new();
        UNUserNotificationCenter::currentNotificationCenter()
            .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds its delegate weakly, and this one must answer for the life of the app.
        std::mem::forget(delegate);
    }

    pub fn show(_app: AppHandle, checked: Checked) -> Result<(), String> {
        if !bundled() {
            return Err(
                "system notifications need the packaged app: macOS gives none to an unbundled binary"
                    .into(),
            );
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        // Asked every time, because it costs nothing once decided — macOS prompts only the first
        // time and answers from its record after that — and posting before the answer arrives
        // drops the notification. So the post is in the answer.
        let Checked { id, title, body } = checked;
        let handler = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            if !granted.as_bool() {
                // Not an error to report: the user said no in System Settings, and that is theirs.
                return;
            }
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(&title));
            content.setBody(&NSString::from_str(&body));
            content.setSound(Some(&UNNotificationSound::defaultSound()));
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &NSString::from_str(&id),
                &content,
                None,
            );
            UNUserNotificationCenter::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, None);
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &handler,
        );
        Ok(())
    }
}

#[cfg(windows)]
mod platform {
    use super::{activate, Checked};
    use tauri::AppHandle;
    use tauri_winrt_notification::Toast;

    pub fn init(_app: &AppHandle) {}

    pub fn show(app: AppHandle, checked: Checked) -> Result<(), String> {
        let Checked { id, title, body } = checked;
        Toast::new(&app_id(&app))
            .title(&title)
            .text1(&body)
            // A body click is `None`; a button would name itself, and these toasts have none.
            .on_activated(move |action| {
                if action.is_none() {
                    activate(&app, &id);
                }
                Ok(())
            })
            .show()
            .map_err(|err| format!("could not show a notification: {err:?}"))
    }

    /// Windows attributes a toast to an AppUserModelID. The installer registers the bundle
    /// identifier as CADRE's; a binary run out of `target/` has no such registration, and a toast
    /// under an unregistered id is silently dropped — so a dev build borrows PowerShell's, as
    /// `tauri-plugin-notification` does, and its toasts read "Windows PowerShell".
    fn app_id(app: &AppHandle) -> String {
        let installed = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.display().to_string()))
            .is_some_and(|dir| {
                let sep = std::path::MAIN_SEPARATOR;
                !(dir.ends_with(&format!("{sep}target{sep}debug"))
                    || dir.ends_with(&format!("{sep}target{sep}release")))
            });
        if installed {
            app.config().identifier.clone()
        } else {
            Toast::POWERSHELL_APP_ID.to_owned()
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod platform {
    use super::{activate, Checked, MAX_WAITERS};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::AppHandle;

    /// How many notifications are being waited on right now.
    static WAITERS: AtomicUsize = AtomicUsize::new(0);

    pub fn init(_app: &AppHandle) {}

    pub fn show(app: AppHandle, checked: Checked) -> Result<(), String> {
        let mut notification = notify_rust::Notification::new();
        // A body click on a freedesktop notification is the action named `default`, offered or
        // not. Offering it is what makes most servers treat the body as clickable at all.
        notification
            .appname("CADRE")
            .summary(&checked.title)
            .body(&checked.body)
            .action("default", "Open");
        let handle = notification
            .show()
            .map_err(|err| format!("could not show a notification: {err}"))?;
        if WAITERS.fetch_add(1, Ordering::SeqCst) >= MAX_WAITERS {
            // Shown, but not watched: the cap is what stops a page that posts in a loop from
            // turning each one into a parked thread.
            WAITERS.fetch_sub(1, Ordering::SeqCst);
            return Ok(());
        }
        let id = checked.id;
        let spawned = std::thread::Builder::new()
            .name("cadre-notification".into())
            .spawn(move || {
                handle.wait_for_action(|action| {
                    if action == "default" {
                        activate(&app, &id);
                    }
                });
                WAITERS.fetch_sub(1, Ordering::SeqCst);
            });
        if let Err(err) = spawned {
            WAITERS.fetch_sub(1, Ordering::SeqCst);
            return Err(format!("could not watch the notification: {err}"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{check, MAX_BODY_CHARS, MAX_ID_LEN, MAX_TITLE_CHARS};

    #[test]
    fn accepts_the_ids_the_page_mints() {
        for id in ["n1", "cadre-n:42", "perm.sess_abc:req-1"] {
            assert!(check(id, "t", "").is_ok(), "expected {id} to be accepted");
        }
    }

    #[test]
    fn refuses_an_id_that_is_not_a_token() {
        for id in ["", "a b", "a/b", "a\nb", "ünï", &"x".repeat(MAX_ID_LEN + 1)] {
            assert!(check(id, "t", "").is_err(), "expected {id:?} to be refused");
        }
    }

    #[test]
    fn refuses_a_notification_with_no_title() {
        assert!(check("n1", " \n\t ", "body").is_err());
    }

    #[test]
    fn collapses_whitespace_and_control_characters() {
        let checked = check("n1", "  Turn\nfinished  ", "line one\r\n\tline\u{7}two").unwrap();
        assert_eq!(checked.title, "Turn finished");
        assert_eq!(checked.body, "line one line two");
    }

    #[test]
    fn bounds_the_text_in_characters_not_bytes() {
        let checked = check("n1", &"界".repeat(500), &"é".repeat(5000)).unwrap();
        assert_eq!(checked.title.chars().count(), MAX_TITLE_CHARS);
        assert!(checked.title.ends_with('…'));
        assert_eq!(checked.body.chars().count(), MAX_BODY_CHARS);
        let short = check("n1", "short", "body").unwrap();
        assert_eq!(short.title, "short");
    }
}
