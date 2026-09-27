//! `pick_plugin_archive`: open a native file dialog and hand the webview the **path** of the plugin
//! package the user chose — nothing else.
//!
//! ## What it does not do, and why that is the whole design
//!
//! It does not open the file, read a byte of it, sniff its magic number, or look at its manifest. It
//! returns a string. The party that opens a plugin archive is the **daemon**
//! (`crates/cadred/src/plugins/install.rs`, which stages, unpacks and validates it), and this command
//! exists so the page can *name* a file to it without ever holding its contents.
//!
//! That split matters because a plugin archive is untrusted input from outside the app: an arbitrary
//! tgz or zip whose entry names, declared sizes and bytes are whatever whoever produced it decided. A
//! page that read one would be running a tar/zip parser **inside the webview** — the same origin as
//! the signed-in session and every `invoke` this window is allowed to make — so a malformed archive
//! would become a bug in the most privileged place in the product. `unpack.rs` is where that parsing
//! belongs: a process that already treats every entry name as hostile, refuses anything that could
//! land outside the unpack root, caps what it writes, and has tests for each refusal.
//!
//! The path is not trusted either. Nothing here validates it beyond "the dialog returned a real file
//! path", because it is not this side's job: the daemon re-checks whatever it is handed, and a check
//! here would only be a second, weaker copy of one that has to exist there anyway.
//!
//! ## Why a command of our own rather than `dialog:allow-open`
//!
//! The same reason `save_recovery_kit` is not `dialog:allow-save` (see `recovery.rs`): granting the
//! plugin's own `open` command hands the page a general-purpose file **and directory** picker, with
//! filters, multi-select and a starting directory of its own choosing, forever, in exchange for one
//! narrow verb. `tauri_plugin_dialog` is already registered in `main.rs` — `DialogExt::dialog()` reads
//! the plugin's managed state, so it cannot be used as a bare library call — and
//! `capabilities/default.json` grants **no** `dialog:` permission at all, which is what keeps the
//! plugin's commands unreachable from the webview. Registration publishes commands; the ACL admits
//! them. So this command needs **no new entry** in the capability file, and adds none.
//!
//! ## What the user sees
//!
//! One filter, "Plugin package", over the extensions the daemon can actually unpack. It is a
//! convenience and not a check: `unpack.rs` decides an archive's kind from its magic bytes
//! (`1f 8b` for gzip, `PK` for zip) before it ever looks at the name, and the dialog's "all files"
//! escape hatch means a user can pick anything regardless. Filtering on a name this side would only
//! promise a guarantee the next screen does not keep.

use tauri_plugin_dialog::DialogExt;

/// The extensions the daemon's `ArchiveKind` sniffer recognises by name (`plugins/unpack.rs`).
///
/// Bare and lower-case, because that is what `add_filter` expects: a leading dot makes an extension
/// the dialog silently matches nothing with, which is invisible until a user reports that their
/// perfectly good `.tgz` is greyed out. `gz` rather than `tar.gz` for the same reason — a dialog
/// filter is one trailing segment.
const ARCHIVE_EXTENSIONS: &[&str] = &["tgz", "gz", "zip"];

/// Ask the user for a plugin package, and answer its path — or `None` if they changed their mind.
///
/// `None` is a dismissed dialog, which is not an error and must not surface as one: the install screen
/// is still in front of the user with nothing changed. `pickPluginArchive`
/// (`packages/client/src/tauri/pluginArchive.ts`) turns it into `null`.
///
/// A picked entry that is not a real file path also answers `None` rather than an error. That case
/// does not arise on the platforms this app ships on — it is Android's content-URI variant of
/// `FilePath` — and inventing an error string for it would give the page a failure mode to render
/// that no user can reach.
///
/// **Must not run on the main thread**: `blocking_pick_file` dispatches the dialog to the main thread
/// and waits, so calling it from there deadlocks. `main.rs` declares the command
/// `#[tauri::command(async)]`, which puts this synchronous function on the runtime's blocking pool —
/// the same requirement, for the same reason, as `save_recovery_kit`.
pub fn pick_plugin_archive(app: &tauri::AppHandle) -> Option<String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("Plugin package", ARCHIVE_EXTENSIONS)
        .blocking_pick_file()?;

    // `to_string_lossy`, not a refusal, on a path the OS itself just handed us: the daemon is the one
    // that decides whether the path resolves to an archive it will accept.
    Some(picked.into_path().ok()?.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::ARCHIVE_EXTENSIONS;

    /// The one part of this file that can be checked without a human clicking a dialog.
    ///
    /// `add_filter` takes extensions **without** a dot and matches them case-sensitively on some
    /// backends, so `".TGZ"` is a filter that hides every file the user came to pick — a failure that
    /// looks like an empty folder rather than like a bug.
    #[test]
    fn the_filter_extensions_are_in_the_shape_add_filter_wants() {
        assert!(!ARCHIVE_EXTENSIONS.is_empty());
        for extension in ARCHIVE_EXTENSIONS {
            assert!(
                !extension.starts_with('.'),
                "{extension:?} carries a leading dot"
            );
            assert!(
                !extension.contains('.'),
                "{extension:?} is more than one trailing segment"
            );
            assert!(!extension.is_empty(), "an empty extension matches nothing");
            assert_eq!(
                *extension,
                extension.to_ascii_lowercase(),
                "{extension:?} is not lower-case",
            );
        }
    }

    /// Every archive kind `plugins::unpack::ArchiveKind` can name has to be offerable, or the dialog
    /// hides files the daemon would have installed. `gz` is what covers `.tar.gz`.
    #[test]
    fn every_kind_the_daemon_unpacks_can_be_picked() {
        for name in [
            "asset-studio-1.2.0.tgz",
            "cadre.asset-studio.tar.gz",
            "cadre.asset-studio.zip",
        ] {
            let extension = name.rsplit('.').next().unwrap();
            assert!(
                ARCHIVE_EXTENSIONS.contains(&extension),
                "{name:?} would be filtered out of the dialog",
            );
        }
    }
}
