//! The macOS menu bar, spelled out so that Cmd+W reaches the page (#975).
//!
//! Without a menu of its own the app gets Tauri's `Menu::default`, which puts muda's predefined
//! **Close Window** item in both File and Window, and muda gives that item `CmdOrCtrl+W`. A menu key
//! equivalent can win over the webview: with focus in a text field, where the page deliberately lets
//! the chord through, Cmd+W closed the window, and closing the last window quits the app. #986 made
//! Cmd+W "close the open chat", so the chord has to be the page's alone.
//!
//! This menu is Tauri's default item for item, with one change: Close Window is a custom item on
//! **Cmd+Shift+W** (the chord browsers and editors use for "close the window" when Cmd+W closes a
//! tab) instead of the predefined one. muda's predefined items take no accelerator override, which is
//! why it cannot simply be the predefined item with a different key. The Edit menu stays the
//! predefined one, because those items are what route copy/paste/undo/select-all to the webview.
//!
//! The menu is described as data ([`SPEC`]) and built from it, so a unit test can check its
//! shortcuts without an AppKit main thread.

use tauri::menu::{
    AboutMetadata, IsMenuItem, Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem,
    Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Manager, Runtime};

/// The id of the custom Close Window item, matched in [`on_menu_event`].
pub const CLOSE_WINDOW_ID: &str = "cadre.close-window";

/// Close Window's shortcut. Anything but Cmd+W, which belongs to the page (#975).
pub const CLOSE_WINDOW_ACCELERATOR: &str = "CmdOrCtrl+Shift+W";

/// One entry in a submenu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Item {
    // Predefined: muda assigns each its standard macOS shortcut and action.
    About,
    Services,
    Hide,
    HideOthers,
    Quit,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Fullscreen,
    Minimize,
    Maximize,
    Separator,
    /// Ours, not muda's `close_window`: see the module doc. There is deliberately no variant for the
    /// predefined item, so the menu cannot bring back its Cmd+W.
    CloseWindow,
}

impl Item {
    /// The accelerator this module assigns, for the one item whose shortcut is ours to choose.
    /// Predefined items return `None` here: their shortcut is muda's and cannot be overridden.
    pub fn own_accelerator(self) -> Option<&'static str> {
        match self {
            Item::CloseWindow => Some(CLOSE_WINDOW_ACCELERATOR),
            _ => None,
        }
    }
}

/// Which title a submenu shows. The first one is the application menu, titled with the app's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Title {
    AppName,
    Text(&'static str),
}

pub struct SubmenuSpec {
    /// Tauri's well-known ids for Window and Help, which let AppKit add its own window list and
    /// Help search to them, as it does for the default menu.
    pub id: Option<&'static str>,
    pub title: Title,
    pub items: &'static [Item],
}

/// Tauri 2.11's macOS `Menu::default` (checked against 2.11.2 and 2.11.5), with Close Window
/// swapped for [`Item::CloseWindow`].
pub const SPEC: &[SubmenuSpec] = &[
    SubmenuSpec {
        id: None,
        title: Title::AppName,
        items: &[
            Item::About,
            Item::Separator,
            Item::Services,
            Item::Separator,
            Item::Hide,
            Item::HideOthers,
            Item::Separator,
            Item::Quit,
        ],
    },
    SubmenuSpec {
        id: None,
        title: Title::Text("File"),
        items: &[Item::CloseWindow],
    },
    SubmenuSpec {
        id: None,
        title: Title::Text("Edit"),
        items: &[
            Item::Undo,
            Item::Redo,
            Item::Separator,
            Item::Cut,
            Item::Copy,
            Item::Paste,
            Item::SelectAll,
        ],
    },
    SubmenuSpec {
        id: None,
        title: Title::Text("View"),
        items: &[Item::Fullscreen],
    },
    SubmenuSpec {
        id: Some(WINDOW_SUBMENU_ID),
        title: Title::Text("Window"),
        items: &[
            Item::Minimize,
            Item::Maximize,
            Item::Separator,
            Item::CloseWindow,
        ],
    },
    SubmenuSpec {
        id: Some(HELP_SUBMENU_ID),
        title: Title::Text("Help"),
        items: &[],
    },
];

/// Build [`SPEC`] into the app's menu. Passed to `tauri::Builder::menu`.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let pkg = app.package_info();
    let config = app.config();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let menu = Menu::new(app)?;
    for spec in SPEC {
        let title = match spec.title {
            Title::AppName => pkg.name.clone(),
            Title::Text(text) => text.to_string(),
        };
        let items = spec
            .items
            .iter()
            .map(|item| build_item(app, *item, &about))
            .collect::<tauri::Result<Vec<_>>>()?;
        let refs: Vec<&dyn IsMenuItem<R>> = items.iter().map(|i| i as &dyn IsMenuItem<R>).collect();
        let submenu = match spec.id {
            Some(id) => Submenu::with_id_and_items(app, id, title, true, &refs)?,
            None => Submenu::with_items(app, title, true, &refs)?,
        };
        menu.append(&submenu)?;
    }
    Ok(menu)
}

fn build_item<R: Runtime>(
    app: &AppHandle<R>,
    item: Item,
    about: &AboutMetadata,
) -> tauri::Result<MenuItemKind<R>> {
    let predefined = |p: PredefinedMenuItem<R>| MenuItemKind::Predefined(p);
    Ok(match item {
        Item::About => predefined(PredefinedMenuItem::about(app, None, Some(about.clone()))?),
        Item::Services => predefined(PredefinedMenuItem::services(app, None)?),
        Item::Hide => predefined(PredefinedMenuItem::hide(app, None)?),
        Item::HideOthers => predefined(PredefinedMenuItem::hide_others(app, None)?),
        Item::Quit => predefined(PredefinedMenuItem::quit(app, None)?),
        Item::Undo => predefined(PredefinedMenuItem::undo(app, None)?),
        Item::Redo => predefined(PredefinedMenuItem::redo(app, None)?),
        Item::Cut => predefined(PredefinedMenuItem::cut(app, None)?),
        Item::Copy => predefined(PredefinedMenuItem::copy(app, None)?),
        Item::Paste => predefined(PredefinedMenuItem::paste(app, None)?),
        Item::SelectAll => predefined(PredefinedMenuItem::select_all(app, None)?),
        Item::Fullscreen => predefined(PredefinedMenuItem::fullscreen(app, None)?),
        Item::Minimize => predefined(PredefinedMenuItem::minimize(app, None)?),
        Item::Maximize => predefined(PredefinedMenuItem::maximize(app, None)?),
        Item::Separator => predefined(PredefinedMenuItem::separator(app)?),
        Item::CloseWindow => MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            CLOSE_WINDOW_ID,
            "Close Window",
            true,
            item.own_accelerator(),
        )?),
    })
}

/// Close the key window when our Close Window item fires, the way muda's predefined item did: by
/// sending it AppKit's `performClose:`. That reaches windows tauri does not own, such as the About
/// panel, and it is what the red button does, so a webview window still goes through
/// `CloseRequested` and `on_window_event`'s cleanup.
pub fn on_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    if event.id() != CLOSE_WINDOW_ID {
        return;
    }
    #[cfg(target_os = "macos")]
    if close_key_window() {
        return;
    }
    // Not on AppKit's main thread (tauri delivers menu events there, so this should not happen):
    // fall back to the focused webview window.
    let focused = app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false));
    if let Some(window) = focused {
        let _ = window.close();
    }
}

/// `true` when this ran on the main thread, whether or not there was a key window to close.
#[cfg(target_os = "macos")]
fn close_key_window() -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    if let Some(window) = NSApplication::sharedApplication(mtm).keyWindow() {
        window.performClose(None);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use muda::accelerator::{Accelerator, Code, Modifiers, CMD_OR_CTRL};
    use std::str::FromStr;

    // `CMD_OR_CTRL`, not `Modifiers::SUPER`: `CmdOrCtrl` parses to Ctrl off macOS, and CI runs these
    // tests on Windows, where a Super-based expectation would make `no_menu_item_claims_cmd_w` pass
    // vacuously.
    fn cmd(code: Code) -> Accelerator {
        Accelerator::new(Some(CMD_OR_CTRL), code)
    }

    fn cmd_shift(code: Code) -> Accelerator {
        Accelerator::new(Some(CMD_OR_CTRL | Modifiers::SHIFT), code)
    }

    /// muda 0.19's macOS shortcuts for the predefined items this menu uses, in `CmdOrCtrl` terms (`PredefinedMenuItemType
    /// ::accelerator` in `src/items/predefined.rs`, which muda keeps `pub(crate)`). Written out so
    /// the whole bar's shortcuts can be checked together; a muda upgrade that moves one only makes
    /// this table stale, never the menu wrong.
    fn predefined_accelerator(item: Item) -> Option<Accelerator> {
        match item {
            Item::Hide => Some(cmd(Code::KeyH)),
            Item::HideOthers => Some(Accelerator::new(
                Some(CMD_OR_CTRL | Modifiers::ALT),
                Code::KeyH,
            )),
            Item::Quit => Some(cmd(Code::KeyQ)),
            Item::Undo => Some(cmd(Code::KeyZ)),
            Item::Redo => Some(cmd_shift(Code::KeyZ)),
            Item::Cut => Some(cmd(Code::KeyX)),
            Item::Copy => Some(cmd(Code::KeyC)),
            Item::Paste => Some(cmd(Code::KeyV)),
            Item::SelectAll => Some(cmd(Code::KeyA)),
            Item::Fullscreen => Some(Accelerator::new(
                Some(CMD_OR_CTRL | Modifiers::CONTROL),
                Code::KeyF,
            )),
            Item::Minimize => Some(cmd(Code::KeyM)),
            _ => None,
        }
    }

    /// Every item's shortcut: ours parsed exactly as tauri parses it (`str::parse` into muda's
    /// `Accelerator`), muda's from the table above.
    fn every_shortcut() -> Vec<(Item, Accelerator)> {
        SPEC.iter()
            .flat_map(|submenu| submenu.items.iter().copied())
            .filter_map(|item| match item.own_accelerator() {
                Some(text) => Some((
                    item,
                    Accelerator::from_str(text).unwrap_or_else(|e| {
                        panic!("{item:?}'s accelerator {text:?} does not parse: {e}")
                    }),
                )),
                None => predefined_accelerator(item).map(|a| (item, a)),
            })
            .collect()
    }

    fn items_of(title: Title) -> &'static [Item] {
        SPEC.iter()
            .find(|submenu| submenu.title == title)
            .unwrap_or_else(|| panic!("no {title:?} submenu"))
            .items
    }

    /// #975: Cmd+W closes the open chat in the page, so no menu item may claim it. Tauri's default
    /// menu gave it to Close Window, which beat the page and closed (and so quit) the app.
    #[test]
    fn no_menu_item_claims_cmd_w() {
        let cmd_w = cmd(Code::KeyW);
        for (item, accelerator) in every_shortcut() {
            assert_ne!(accelerator, cmd_w, "{item:?} is bound to Cmd+W");
        }
    }

    /// tauri drops an accelerator that fails to parse without saying so, which would leave Close
    /// Window with no shortcut at all rather than failing loudly. So the string is checked here.
    #[test]
    fn close_window_is_on_cmd_shift_w_in_file_and_window() {
        let parsed = Accelerator::from_str(CLOSE_WINDOW_ACCELERATOR).expect("parses");
        assert_eq!(parsed, cmd_shift(Code::KeyW));
        for title in [Title::Text("File"), Title::Text("Window")] {
            assert!(
                items_of(title).contains(&Item::CloseWindow),
                "{title:?} lost Close Window"
            );
        }
    }

    #[test]
    fn no_two_items_share_a_shortcut() {
        let shortcuts = every_shortcut();
        for (i, (a_item, a)) in shortcuts.iter().enumerate() {
            for (b_item, b) in &shortcuts[i + 1..] {
                // Close Window appears in two menus on purpose, as it does in the default menu.
                if a_item == b_item {
                    continue;
                }
                assert_ne!(a, b, "{a_item:?} and {b_item:?} share a shortcut");
            }
        }
    }

    /// Replacing the default menu must not lose Quit or the Edit items: on macOS the Edit menu's key
    /// equivalents are what make Cmd+C / Cmd+V / Cmd+Z / Cmd+A work in the webview at all.
    #[test]
    fn quit_and_the_standard_edit_menu_are_kept() {
        assert!(items_of(Title::AppName).contains(&Item::Quit));
        let edit = items_of(Title::Text("Edit"));
        for item in [
            Item::Undo,
            Item::Redo,
            Item::Cut,
            Item::Copy,
            Item::Paste,
            Item::SelectAll,
        ] {
            assert!(edit.contains(&item), "Edit lost {item:?}");
        }
        let quit = every_shortcut()
            .into_iter()
            .find(|(item, _)| *item == Item::Quit)
            .map(|(_, a)| a);
        assert_eq!(quit, Some(cmd(Code::KeyQ)));
    }
}
