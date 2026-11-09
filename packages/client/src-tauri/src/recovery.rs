//! `save_recovery_kit`: write the recovery-code kit to the one file the user picks.
//!
//! ## Why this exists at all
//!
//! The recovery code is an 80-bit secret shown exactly once, and until this command the only way to
//! keep it was the clipboard. A file export is what makes "save this code" mean something (recovery
//! code rotation design, §4), and a webview cannot write a file the user chose: it has no dialog, and
//! `capabilities/default.json` scopes `fs` to `$APPCONFIG/themes`.
//!
//! ## Why a command of our own rather than a wider `fs:scope`
//!
//! The obvious alternative is `{ "identifier": "fs:scope", "allow": [{ "path": "$DOWNLOAD/*" }] }`
//! plus `dialog:allow-save`. That hands the webview blanket **read and write** across the download
//! directory for every purpose, forever, in exchange for one text file — and reading is the half
//! nobody asks for: `$DOWNLOAD` is where a browser leaves bank statements. The capability file is
//! commented at length about keeping this webview narrow (decisions doc 2026-08-08, D1), and the
//! shape that respects it is the one `open_external_url` established in `browser.rs`: a single verb,
//! defined by the app, doing exactly one thing.
//!
//! So this command widens what the webview can do by precisely this much: *ask the user where to put
//! one text file, and write it there*. It cannot read anything, it cannot choose the path, and the
//! only bytes it writes are the ones passed in.
//!
//! The dialog plugin **is** registered — `DialogExt::dialog()` reads the plugin's managed state, so
//! unlike `tauri_plugin_opener` it cannot be used as a bare library — but no `dialog:` permission is
//! granted in `capabilities/default.json`, so its own `save`/`open`/`message` commands stay
//! unreachable from the page. Registration publishes commands; the ACL is what admits them.
//!
//! ## What it deliberately does not do
//!
//! No default directory, no auto-save, no remembered location. The kit's whole purpose is to survive
//! the loss of this machine, so where it belongs is a decision only the user can make — and
//! `~/Downloads` is the most-synced, most-scraped directory on a consumer machine (design §4).
//!
//! The file is written the way `cadre accounts export-recovery-key` writes the recovery key (#882):
//! into a fresh temp file beside the target, created exclusively and owner-only (`0o600`) where the
//! OS has modes, then renamed over the chosen path. So it is never readable by other local users,
//! a link already sitting at the chosen path is replaced rather than written through, and a failed
//! write leaves any earlier file intact. On Windows it inherits the ACL of wherever the user put it.

use std::path::Path;

use tauri_plugin_dialog::DialogExt;

/// The upper bound on kit text.
///
/// The kit is a few hundred bytes and this is two orders of magnitude above it. Not a security
/// boundary — the caller is the app's own screen — but an unbounded string from a page that a
/// compromised script can also call has no business becoming a file of arbitrary size on the user's
/// disk.
const MAX_KIT_LEN: usize = 16 * 1024;

/// The upper bound on the suggested file name, comfortably above the real one
/// (`cadre-recovery-code-relay.cadre.dev-2026-08-19.txt`) and under every filesystem's own limit.
const MAX_NAME_LEN: usize = 128;

/// Prove `raw` is a bare file name, and hand back the copy that goes to the dialog.
///
/// The name is only a *suggestion* — the user picks the real path — but it is a suggestion this
/// process passes to the OS, and a caller supplying `../../.ssh/authorized_keys` should not get a
/// dialog pre-aimed at somewhere else with a name the user will not read. `file_name()` is the whole
/// check: for a bare name it returns the input, and for anything carrying a directory, a drive
/// prefix, a trailing separator or a `..` component it returns something else or nothing at all.
pub fn checked_file_name(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("a file name must not be empty".into());
    }
    if raw.len() > MAX_NAME_LEN {
        return Err(format!(
            "that file name is too long ({} characters)",
            raw.len()
        ));
    }
    // Control characters are illegal in a Windows file name and invisible everywhere else, which is
    // exactly what makes them worth refusing rather than passing to the dialog.
    if raw.chars().any(char::is_control) {
        return Err("a file name must not contain control characters".into());
    }
    if raw.contains(['/', '\\', ':']) || Path::new(raw).file_name().is_none_or(|name| name != raw) {
        return Err("a file name must not contain a path".into());
    }
    Ok(raw.to_string())
}

/// Prove there is something to write, and that it is not unreasonably large.
pub fn checked_contents(raw: &str) -> Result<&str, String> {
    if raw.trim().is_empty() {
        return Err("there is nothing to save".into());
    }
    if raw.len() > MAX_KIT_LEN {
        return Err(format!(
            "that file is too large to save ({} bytes)",
            raw.len()
        ));
    }
    Ok(raw)
}

/// Ask the user where to put the kit, write it there, and say whether they chose at all.
///
/// `Ok(false)` is a dismissed dialog: nothing is written, nothing is wrong, and the code is still on
/// screen for the user to try again — so it must not surface as an error. The webview turns the two
/// `Ok` values into `"saved"` and `"cancelled"` (`src/platform/recovery-kit.ts`).
///
/// The error is a sentence rather than a code, as in `browser.rs`, because it is rendered next to the
/// code the user was trying to keep, and "the disk refused it, and here is your code" is the
/// difference between an inconvenience and a lost account.
///
/// **Must not run on the main thread**: `blocking_save_file` dispatches the dialog to the main thread
/// and waits, so calling it from there deadlocks. `main.rs` declares the command
/// `#[tauri::command(async)]`, which puts this synchronous function on the runtime's blocking pool.
pub fn save_recovery_kit(
    app: &tauri::AppHandle,
    contents: &str,
    suggested_name: &str,
) -> Result<bool, String> {
    // Validated before the dialog, so a bad call costs nothing and shows the user nothing.
    let contents = checked_contents(contents)?;
    let name = checked_file_name(suggested_name)?;

    let Some(path) = pick_text_file(app, &name)? else {
        return Ok(false);
    };
    write_private_replacing(&path, contents.as_bytes())
        .map_err(|err| format!("could not save to {}: {err}", path.display()))?;
    Ok(true)
}

/// Write `contents` to `path` owner-only, replacing whatever is there without writing through it.
///
/// The native dialog has already asked about overwriting, so an existing file is replaced. The bytes
/// go into `<name>.partial-<id>` beside it, created `O_EXCL` and `0o600`, and are renamed over the
/// target: a rename replaces a symlink or hard link instead of following it, and the kit is this
/// user's own file from the first byte. Visible rather than a dotfile, so a crash between the write
/// and the rename leaves a copy the user can see and delete.
pub fn write_private_replacing(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let file_name = path
        .file_name()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a file path"))?;
    let dir = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    let temp = dir.join(format!(
        "{}.partial-{}",
        file_name.to_string_lossy(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    // Opened first and on its own: if `create_new` fails, the name belongs to something this call
    // did not create, and cleaning up must not delete it.
    let mut file = options.open(&temp)?;
    let written = file.write_all(contents).and_then(|()| file.sync_all());
    // Closed before the rename and before any cleanup: Windows refuses both on an open file.
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&temp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// Put up the native save dialog for one `.txt` file and answer the path the user chose, or `None`
/// when they dismissed it. Shared by the recovery-code kit above and the recovery-key export
/// (`cadre_export_recovery_key` in `main.rs`), so both get the same dialog and neither gets a
/// default directory. Same main-thread rule as [`save_recovery_kit`].
///
/// `suggested_name` must already have passed [`checked_file_name`].
pub fn pick_text_file(
    app: &tauri::AppHandle,
    suggested_name: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let picked = app
        .dialog()
        .file()
        .set_file_name(suggested_name)
        .add_filter("Text file", &["txt"])
        .blocking_save_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    picked
        .into_path()
        .map(Some)
        .map_err(|err| format!("that save location is not a file path: {err}"))
}

#[cfg(test)]
mod tests {
    use super::{checked_contents, checked_file_name, MAX_KIT_LEN, MAX_NAME_LEN};
    // Only the `cfg(unix)` test below calls it: the owner-only mode it checks is a Unix one.
    #[cfg(unix)]
    use super::write_private_replacing;

    /// #882: the kit is written owner-only, and a link at the chosen path is replaced rather than
    /// followed into whatever it names.
    #[cfg(unix)]
    #[test]
    fn the_kit_is_owner_only_and_a_link_at_the_target_is_not_followed() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = std::env::temp_dir().join(format!("cadre-kit-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&dir).unwrap();
        let out = dir.join("kit.txt");
        write_private_replacing(&out, b"code").unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), b"code");
        assert_eq!(
            std::fs::metadata(&out).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let victim = dir.join("victim.txt");
        std::fs::write(&victim, "untouched").unwrap();
        let linked = dir.join("linked.txt");
        std::os::unix::fs::symlink(&victim, &linked).unwrap();
        write_private_replacing(&linked, b"code").unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "untouched");
        assert!(!std::fs::symlink_metadata(&linked)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std::fs::read(&linked).unwrap(), b"code");
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            3,
            "no partial file is left"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn accepts_the_name_the_app_actually_suggests() {
        for name in [
            "cadre-recovery-code-relay.cadre.dev-2026-08-19.txt",
            "cadre-recovery-code-localhost_3000-2026-01-02.txt",
        ] {
            assert_eq!(checked_file_name(name).unwrap(), name);
        }
    }

    #[test]
    fn refuses_a_name_that_is_really_a_path() {
        for hostile in [
            "../../.ssh/authorized_keys",
            "..",
            ".",
            "sub/dir/kit.txt",
            r"sub\dir\kit.txt",
            r"C:\Windows\System32\kit.txt",
            "/etc/kit.txt",
            r"\\server\share\kit.txt",
            "kit.txt/",
        ] {
            assert!(
                checked_file_name(hostile).is_err(),
                "expected {hostile:?} to be refused",
            );
        }
    }

    #[test]
    fn refuses_an_empty_or_invisible_name() {
        assert!(checked_file_name("").is_err());
        assert!(checked_file_name("kit\n.txt").is_err());
        assert!(checked_file_name("kit\u{0}.txt").is_err());
    }

    #[test]
    fn refuses_a_name_longer_than_the_cap() {
        assert!(checked_file_name(&"a".repeat(MAX_NAME_LEN + 1)).is_err());
        assert!(checked_file_name(&format!("{}.txt", "a".repeat(64))).is_ok());
    }

    #[test]
    fn refuses_nothing_to_save() {
        assert!(checked_contents("").is_err());
        assert!(checked_contents("   \n\t").is_err());
    }

    #[test]
    fn refuses_more_than_a_kit_could_ever_be_but_accepts_a_real_one() {
        assert!(checked_contents(&"a".repeat(MAX_KIT_LEN + 1)).is_err());
        let kit =
            "CADRE recovery code\n===================\n\nRecovery code:  ABCD-EFGH-JKLM-NPQR\n";
        assert_eq!(checked_contents(kit).unwrap(), kit);
    }
}
