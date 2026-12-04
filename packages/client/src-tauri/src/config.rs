//! The GUI's config documents, under `<state_dir>/gui/`.
//!
//! # What this replaces
//!
//! Four storage mechanisms for one product's configuration. Settings (theme, locale, fonts,
//! keybindings, the daemon url, scope selection memory) lived in the webview's `localStorage` under
//! `cadre.settings`; user themes lived in `$APPCONFIG/themes/*.json`, written by the webview through
//! `tauri-plugin-fs` and a `fs:scope` grant; credentials lived in `~/.cadre/accounts/`. A webview
//! profile is not the machine, so the first two lost state to anything that cleared site data,
//! moved a profile, or ran the packaged app beside `pnpm dev` — and `$APPCONFIG` was a *third* root
//! beside the `~/.cadre` the CLI and daemon already use.
//!
//! Now there is one root and one seam. Credentials keep their own path deliberately (see below);
//! everything else the GUI owns is a document here.
//!
//! # Why this **narrows** the webview rather than widening it
//!
//! It replaces the `fs:*` permissions outright. The capability used to grant `fs:allow-mkdir`,
//! `fs:allow-read-dir`, `fs:allow-read-text-file` and `fs:allow-write-text-file` with an
//! `fs:scope` over `$APPCONFIG/themes`, which is *arbitrary* read and write of any path the page
//! could name inside that tree. What replaces it is four commands that cannot name a path at all:
//! the webview supplies a **document name**, this module decides where it lands, and
//! [`resolve`] refuses anything that is not a flat allowlisted identifier. There is now no
//! `tauri-plugin-fs` in the bundle and no `fs:` permission in the capability.
//!
//! # Why credentials are not documents here
//!
//! `credentials.rs` shells out to the `cadre` sidecar because the CLI and the daemon read those same
//! files, and a second implementation of the format would let sign-out semantics drift. Nothing
//! outside the GUI reads *these* documents, so they are written directly — which also means a
//! forgotten theme or project selection is not another casualty of a missing sidecar, the way
//! `cadre_credentials_list` is in a checkout that has not run `cargo build`.
//!
//! # Why the body is opaque
//!
//! The shell does not know what a theme or a selection memory is, and must not have to: those
//! schemas belong to `packages/client/src`, which validates them field by field because
//! `localStorage` taught it to. So these commands move **strings**. What Rust checks is only what
//! Rust is in a position to check — the name, the size, and that a body is syntactically JSON —
//! which is the difference between a document the GUI can recover from and one that wedges boot.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Serializes config writes and deletes across async blocking-pool invocations so two concurrent
/// writes to the same document cannot race on `<name>.json.tmp`.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// The subdirectory documents live in, so the GUI's files are visibly the GUI's and cannot collide
/// with `accounts/`, `bindings/`, `user.json` or the daemon's own state beside them.
const DIR: &str = "gui";

/// A ceiling far above the real thing and far below "a file that hurts to read at boot".
///
/// The settings document is a few kilobytes; selection memory is capped by the client at 64 + 256
/// entries; a theme is small. This is not a tuning knob, it is the guard that stops a bug elsewhere
/// — or a hand-edited file — from turning every launch into a multi-megabyte synchronous read.
pub const MAX_BYTES: usize = 512 * 1024;

/// Longest whole document name, and longest single segment.
const MAX_NAME: usize = 128;
const MAX_SEGMENT: usize = 64;

/// Windows resolves these to devices wherever they appear as a filename, so `write("nul", …)` would
/// address a device rather than a file. Refused on **every** platform: the config directory has to
/// mean the same thing everywhere, and a name that works on Linux and silently vanishes on Windows
/// is worse than one that is refused twice.
const RESERVED: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// Where a document name lands, or a refusal.
///
/// **This is the security boundary, and it validates a name rather than sanitising a path.** The
/// difference is the point: sanitising asks "does this path escape?", which is a question about
/// `..`, symlinks, 8.3 short names, UNC prefixes, drive-relative paths and Unicode normalisation,
/// and every one of those is a way to get it wrong. An allowlist grammar makes traversal
/// *unrepresentable* — nothing that survives this can contain a separator we did not put there, a
/// dot segment, a colon, or a backslash.
///
/// One or two segments (`settings`, `themes/solarized`), each `[A-Za-z0-9._-]`, neither starting
/// with `.` or `-`, none reserved, and `.json` appended by us so the extension is never the caller's
/// to choose.
///
/// # Errors
///
/// Refuses an empty, overlong, wrongly-shaped or reserved name, naming which rule was broken.
pub fn resolve(state_dir: &Path, name: &str) -> Result<PathBuf, String> {
    if name.is_empty() {
        return Err("a config name must not be empty".into());
    }
    if name.len() > MAX_NAME {
        return Err(format!("config name is longer than {MAX_NAME} characters"));
    }
    let segments: Vec<&str> = name.split('/').collect();
    if segments.len() > 2 {
        return Err("a config name may have at most one '/'".into());
    }
    let mut path = state_dir.join(DIR);
    for (index, segment) in segments.iter().enumerate() {
        check_segment(segment)?;
        let last = index + 1 == segments.len();
        // The extension is ours, not the caller's: appending it means a name can never *be* a
        // different kind of file, and `list` can identify documents without trusting the name.
        if last {
            path.push(format!("{segment}.json"));
        } else {
            path.push(segment);
        }
    }
    Ok(path)
}

fn check_segment(segment: &str) -> Result<(), String> {
    if segment.is_empty() {
        return Err("a config name must not have an empty segment".into());
    }
    if segment.len() > MAX_SEGMENT {
        return Err(format!(
            "config name segment is longer than {MAX_SEGMENT} characters"
        ));
    }
    // `.` and `..` are excluded by this as well as by the leading-dot rule below, and both are kept:
    // the character allowlist is what makes traversal unrepresentable, and the explicit dot rules
    // are what make the refusal legible to whoever hits it.
    if !segment
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(format!(
            "config name segment '{segment}' has characters outside [A-Za-z0-9._-]"
        ));
    }
    if segment.starts_with('.') {
        return Err(format!(
            "config name segment '{segment}' must not start with '.'"
        ));
    }
    if segment.starts_with('-') {
        return Err(format!(
            "config name segment '{segment}' must not start with '-'"
        ));
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .to_ascii_lowercase();
    if RESERVED.contains(&stem.as_str()) {
        return Err(format!(
            "config name segment '{segment}' is a reserved device name"
        ));
    }
    Ok(())
}

/// One document's contents, or `None` when it does not exist.
///
/// A missing document is the ordinary first-launch case and is **not** an error: reporting it as one
/// would make every fresh install log a failure. Anything else that goes wrong *is* an error,
/// because the caller's fallback (keep using the `localStorage` copy) is only correct if it knows
/// the file did not answer.
///
/// # Errors
///
/// Refuses a bad name, refuses a document over [`MAX_BYTES`] rather than loading it, and propagates
/// read failures.
pub fn read(state_dir: &Path, name: &str) -> Result<Option<String>, String> {
    let path = resolve(state_dir, name)?;
    read_path(&path)
}

fn read_path(path: &Path) -> Result<Option<String>, String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.len() as usize > MAX_BYTES => {
            return Err(format!(
                "{} is {} bytes, over the {MAX_BYTES}-byte limit",
                path.display(),
                meta.len()
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        // Any other metadata failure falls through to the read, which reports it in one place.
        Err(_) => {}
    }
    match std::fs::read_to_string(path) {
        Ok(body) => Ok(Some(body)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("could not read {}: {err}", path.display())),
    }
}

/// Replace one document.
///
/// Two refusals before anything touches the disk. `body` must **parse as JSON**, because the only
/// reader is a boot path: a non-JSON body would be accepted once and then fail on every launch until
/// someone deleted it by hand, and the webview is not a trusted author of its own storage. And it
/// must be within [`MAX_BYTES`], checked here as well as on read so a document cannot be *made*
/// unreadable by the same process that reads it.
///
/// The write is a temporary file plus a rename, so a crash or a full disk leaves the previous
/// document intact rather than a truncated one that reads as "no state". `std::fs::rename` replaces
/// an existing destination on Windows as well as on Unix (`MOVEFILE_REPLACE_EXISTING`), so the one
/// call is atomic on both.
///
/// # Errors
///
/// Refuses a bad name, a non-JSON body or an oversized one, and propagates directory and file
/// failures.
pub fn write(state_dir: &Path, name: &str, body: &str) -> Result<(), String> {
    let path = resolve(state_dir, name)?;
    if body.len() > MAX_BYTES {
        return Err(format!(
            "{name} is {} bytes, over the {MAX_BYTES}-byte limit",
            body.len()
        ));
    }
    serde_json::from_str::<serde_json::Value>(body)
        .map_err(|err| format!("{name} is not JSON: {err}"))?;

    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let parent = path
        .parent()
        .ok_or_else(|| format!("{name} has no parent directory"))?;
    std::fs::create_dir_all(parent)
        .map_err(|err| format!("could not create {}: {err}", parent.display()))?;
    // Beside the target, not in the temp dir: a rename across filesystems is not atomic, and
    // `CADRE_CONFIG_DIR` can easily point somewhere other than the volume `%TEMP%` is on.
    let temp = path.with_extension("json.tmp");
    // Whatever an interrupted write left, unlinked before `create_new` below refuses it. Unlinking a
    // symlink removes the link, never the target, which is the point.
    match std::fs::remove_file(&temp) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("could not clear {}: {err}", temp.display())),
    }
    write_private(&temp, body)?;
    std::fs::rename(&temp, &path).map_err(|err| {
        // A failed rename would otherwise leave one temp file per failure. Best-effort: this is
        // cleanup, not the outcome being reported.
        let _ = std::fs::remove_file(&temp);
        format!("could not replace {}: {err}", path.display())
    })
}

/// Every document directly under `prefix`, as `(name, contents)` pairs.
///
/// For the themes list, which is the one config that is a *set* rather than a single document. Only
/// `.json` files, only one level deep, and the name reported back is the document name the caller
/// would pass to [`read`] — never a path, so a listing cannot hand the webview a filesystem string
/// it could not otherwise have named.
///
/// A missing directory lists empty, for the same reason a missing document reads as `None`.
///
/// # Errors
///
/// Refuses a bad prefix, and propagates a read failure of the directory or of a document in it.
pub fn list(state_dir: &Path, prefix: &str) -> Result<Vec<(String, String)>, String> {
    // Validated as a segment so a prefix cannot escape either, then used as a directory rather than
    // a document - which is why `resolve` is not reused here.
    check_segment(prefix)?;
    let dir = state_dir.join(DIR).join(prefix);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("could not read {}: {err}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("could not read {}: {err}", dir.display()))?;
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        // `.tmp` files from an interrupted write are skipped by this, as is anything else that is
        // not a document.
        let Some(stem) = file_name.strip_suffix(".json") else {
            continue;
        };
        // The contract is that a listed name can be handed back to `read`, and a file this writer
        // did not create need not satisfy the grammar - `-draft.json`, `.hidden.json`, `théme.json`
        // are all placeable by hand. Skipped rather than returned, so the contract is true rather
        // than nearly true. Raised by an independent review.
        if check_segment(stem).is_err() {
            continue;
        }
        if let Some(body) = read_path(&entry.path())? {
            out.push((format!("{prefix}/{stem}"), body));
        }
    }
    // Directory order is unspecified and differs by filesystem; sorted so the GUI's theme list is
    // stable between launches and between machines.
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Every valid document name directly under `prefix`, without opening any file bodies.
///
/// Used by cache pruning/clearing paths that only need to enumerate filenames under a prefix
/// (such as `relaytx/*`) without reading megabytes of document bodies over IPC.
pub fn list_names(state_dir: &Path, prefix: &str) -> Result<Vec<String>, String> {
    check_segment(prefix)?;
    let dir = state_dir.join(DIR).join(prefix);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("could not read {}: {err}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("could not read {}: {err}", dir.display()))?;
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = file_name.strip_suffix(".json") else {
            continue;
        };
        if check_segment(stem).is_err() {
            continue;
        }
        out.push(format!("{prefix}/{stem}"));
    }
    out.sort();
    Ok(out)
}

/// Every valid document directly under `prefix`, returning at most `max_bytes` of each file's head.
///
/// Used by `pruneOldest` to read leading metadata fields (e.g. `takenAt` in the first 64 bytes)
/// without loading up to 384 KiB × N full transcript caches into memory and across IPC.
pub fn list_heads(
    state_dir: &Path,
    prefix: &str,
    max_bytes: usize,
) -> Result<Vec<(String, String)>, String> {
    check_segment(prefix)?;
    let limit = max_bytes.min(MAX_BYTES);
    let dir = state_dir.join(DIR).join(prefix);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("could not read {}: {err}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("could not read {}: {err}", dir.display()))?;
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = file_name.strip_suffix(".json") else {
            continue;
        };
        if check_segment(stem).is_err() {
            continue;
        }
        if let Some(head) = read_head(&entry.path(), limit)? {
            out.push((format!("{prefix}/{stem}"), head));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn read_head(path: &Path, max_bytes: usize) -> Result<Option<String>, String> {
    use std::io::Read as _;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("could not read {}: {err}", path.display())),
    };
    let mut buf = Vec::with_capacity(max_bytes.min(4096));
    if let Err(err) = file.by_ref().take(max_bytes as u64).read_to_end(&mut buf) {
        return Err(format!("could not read {}: {err}", path.display()));
    }
    // Only trim an incomplete trailing UTF-8 sequence split by `max_bytes`; reject interior
    // invalid UTF-8 bytes just like `read_to_string`.
    match std::str::from_utf8(&buf) {
        Ok(valid) => Ok(Some(valid.to_owned())),
        Err(err) if err.error_len().is_none() => {
            let valid_up_to = err.valid_up_to();
            Ok(Some(
                std::str::from_utf8(&buf[..valid_up_to])
                    .unwrap_or("")
                    .to_owned(),
            ))
        }
        Err(err) => Err(format!("could not read {}: {err}", path.display())),
    }
}

/// Copy user themes out of the pre-unification `$APPCONFIG/themes` into `gui/themes`, once.
///
/// Themes were the one config the webview wrote **outside** `~/.cadre`, through `tauri-plugin-fs`.
/// That plugin is gone, so without this every theme a user had exported would simply stop appearing
/// — silently, since the new reader would list an empty directory and report no error. Raised by an
/// independent review.
///
/// Idempotent by the existence of the target directory rather than by a marker file: if `gui/themes`
/// exists, this machine has already been through here (or has themes of its own, which must not be
/// overwritten by older copies). A single run is all that is wanted, and the check is the state
/// itself rather than a flag that could disagree with it.
///
/// Best-effort per file: a theme that cannot be read or whose name the grammar refuses is skipped,
/// because losing one theme is better than failing the boot that would have brought the rest across.
/// Returns how many were copied, for the log line.
///
/// # Errors
///
/// Only if the target directory cannot be created. A missing or unreadable source is `Ok(0)` — the
/// overwhelmingly common case is a user who never exported a theme at all.
pub fn import_legacy_themes(state_dir: &Path, legacy_dir: &Path) -> Result<usize, String> {
    let target = state_dir.join(DIR).join("themes");
    if target.exists() {
        return Ok(0);
    }
    let entries = match std::fs::read_dir(legacy_dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(0),
    };
    let mut copied = 0usize;
    for entry in entries.flatten() {
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = file_name.strip_suffix(".json") else {
            continue;
        };
        if check_segment(stem).is_err() {
            continue;
        }
        let Ok(Some(body)) = read_path(&entry.path()) else {
            continue;
        };
        // Through `write`, so the copy is subject to the same JSON and size checks as anything else
        // the app writes - a corrupt legacy file does not become a corrupt document.
        if write(state_dir, &format!("themes/{stem}"), &body).is_ok() {
            copied += 1;
        }
    }
    // Nothing was copied and nothing exists: leave no empty directory behind, so a *later* launch
    // (with a legacy dir that has since gained a file) still tries.
    if copied == 0 {
        let _ = std::fs::remove_dir(&target);
    }
    Ok(copied)
}

/// Delete one document. A document that is already gone is a success, not an error — the caller
/// asked for it to be absent and it is.
///
/// # Errors
///
/// Refuses a bad name, and propagates a delete failure.
pub fn remove(state_dir: &Path, name: &str) -> Result<(), String> {
    let path = resolve(state_dir, name)?;
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("could not delete {}: {err}", path.display())),
    }
}

/// `0o600` where the OS has modes, skipped where it does not.
///
/// The same discipline — and the same limitation — as `write_private_json` in
/// `crates/cadred/src/paths.rs`: applied at **create** time, because that is the only moment a mode
/// applies, and absent on Windows. These documents hold no secrets, but they do hold the path of
/// every project you work on, and they sit in a directory whose other files are `0o600`; being the
/// one world-readable corner of `~/.cadre` would be a surprise rather than a decision.
fn write_private(path: &Path, body: &str) -> Result<(), String> {
    let mut options = std::fs::OpenOptions::new();
    // `create_new`, not `create().truncate()`. The temp path is predictable, so a truncating open
    // would **follow** anything already sitting there - including a symlink or hard link planted at
    // `settings.json.tmp` and pointed at `accounts/`, which would then be overwritten with whatever
    // body the page supplied. `create_new` fails on an existing path instead, so a planted link is a
    // refusal rather than a write. Raised by an independent review.
    //
    // It also means a temp file left by a *previous* failed write blocks the next one, so the caller
    // clears it first; that removal is a plain `remove_file`, which unlinks the link rather than
    // following it.
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|err| format!("could not open {}: {err}", path.display()))?;
    std::io::Write::write_all(&mut file, body.as_bytes())
        .map_err(|err| format!("could not write {}: {err}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::{
        import_legacy_themes, list, list_heads, list_names, read, remove, resolve, write, MAX_BYTES,
    };
    use std::path::{Path, PathBuf};

    /// A scratch directory that removes itself, so a failing assertion cannot leave state behind for
    /// the next run to read.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("cadre-config-{name}"));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_name_lands_under_the_gui_directory_with_an_extension_we_chose() {
        let root = Path::new("/state");
        assert_eq!(
            resolve(root, "settings").unwrap(),
            root.join("gui").join("settings.json")
        );
        assert_eq!(
            resolve(root, "themes/solarized").unwrap(),
            root.join("gui").join("themes").join("solarized.json")
        );
    }

    /// The security boundary. Every one of these is a way a path-sanitising implementation has been
    /// got wrong; an allowlist grammar makes them unrepresentable instead.
    #[test]
    fn every_shape_that_could_escape_is_refused() {
        let root = Path::new("/state");
        for name in [
            "..",
            ".",
            "../settings",
            "themes/../../settings",
            "a/b/c",
            "/etc/passwd",
            "C:/Windows/system32",
            "c:settings",
            "..\\settings",
            "themes\\evil",
            "~/.ssh/id_rsa",
            "sett ings",
            "sett\0ings",
            "sett:ings",
            "sett*ings",
            "théme",
            ".hidden",
            "-flag",
            "",
            "themes/",
            "/settings",
        ] {
            assert!(resolve(root, name).is_err(), "not refused: {name:?}");
        }
    }

    /// On Windows these name devices rather than files, so a write would address a device. Refused
    /// on every platform so the config directory means the same thing everywhere.
    #[test]
    fn reserved_device_names_are_refused_on_every_platform() {
        let root = Path::new("/state");
        for name in [
            "nul",
            "NUL",
            "con",
            "Con",
            "aux",
            "prn",
            "com1",
            "LPT9",
            "nul.json",
            "themes/nul",
        ] {
            assert!(resolve(root, name).is_err(), "not refused: {name:?}");
        }
        // Not reserved, and must not be caught by an over-broad prefix check.
        for name in ["console", "nulls", "com10", "auxiliary", "themes/context"] {
            assert!(resolve(root, name).is_ok(), "wrongly refused: {name:?}");
        }
    }

    #[test]
    fn an_overlong_name_or_segment_is_refused() {
        let root = Path::new("/state");
        assert!(resolve(root, &"a".repeat(129)).is_err());
        assert!(resolve(root, &format!("themes/{}", "a".repeat(65))).is_err());
        assert!(resolve(root, &"a".repeat(64)).is_ok());
    }

    #[test]
    fn a_missing_document_reads_as_none_rather_than_failing() {
        let scratch = Scratch::new("missing");
        assert_eq!(
            read(scratch.path(), "settings").expect("not an error"),
            None
        );
    }

    #[test]
    fn a_write_round_trips_and_creates_the_directory() {
        let scratch = Scratch::new("round-trip");
        let body = r#"{"themeId":"quiet-editorial"}"#;
        write(scratch.path(), "settings", body).expect("written");
        assert_eq!(
            read(scratch.path(), "settings").expect("read").as_deref(),
            Some(body)
        );
    }

    #[test]
    fn a_nested_write_round_trips_too() {
        let scratch = Scratch::new("nested");
        write(scratch.path(), "themes/solarized", r#"{"id":"solarized"}"#).expect("written");
        assert_eq!(
            read(scratch.path(), "themes/solarized")
                .expect("read")
                .as_deref(),
            Some(r#"{"id":"solarized"}"#)
        );
    }

    #[test]
    fn a_second_write_replaces_the_first_and_leaves_no_temp_file() {
        let scratch = Scratch::new("replace");
        write(scratch.path(), "settings", r#"{"a":1}"#).expect("first");
        write(scratch.path(), "settings", r#"{"b":2}"#).expect("second");
        assert_eq!(
            read(scratch.path(), "settings").expect("read").as_deref(),
            Some(r#"{"b":2}"#)
        );
        let temp = resolve(scratch.path(), "settings")
            .unwrap()
            .with_extension("json.tmp");
        assert!(!temp.exists(), "temp file left behind");
    }

    /// The whole reason a body is validated: the only reader is a boot path, so a non-JSON body
    /// would be accepted once and fail on every launch until deleted by hand.
    #[test]
    fn a_body_that_is_not_json_is_refused_and_the_previous_one_survives() {
        let scratch = Scratch::new("not-json");
        write(scratch.path(), "settings", r#"{"good":1}"#).expect("first");
        let err = write(scratch.path(), "settings", "not json").expect_err("refused");
        assert!(err.contains("not JSON"), "unhelpful: {err}");
        assert_eq!(
            read(scratch.path(), "settings").expect("read").as_deref(),
            Some(r#"{"good":1}"#)
        );
    }

    #[test]
    fn an_oversized_body_is_refused_before_the_file_is_touched() {
        let scratch = Scratch::new("too-big");
        let body = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_BYTES));
        let err = write(scratch.path(), "settings", &body).expect_err("refused");
        assert!(err.contains("over the"), "unhelpful: {err}");
        assert!(!resolve(scratch.path(), "settings").unwrap().exists());
    }

    /// Read enforces the cap too, so a document grown by anything other than this writer cannot make
    /// every boot pay for it.
    #[test]
    fn an_oversized_document_is_refused_on_read() {
        let scratch = Scratch::new("too-big-read");
        let path = resolve(scratch.path(), "settings").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).expect("dir");
        std::fs::write(&path, "x".repeat(MAX_BYTES + 1)).expect("seeded");
        let err = read(scratch.path(), "settings").expect_err("refused");
        assert!(err.contains("over the"), "unhelpful: {err}");
    }

    #[test]
    fn list_reports_document_names_sorted_and_skips_everything_else() {
        let scratch = Scratch::new("list");
        write(scratch.path(), "themes/zebra", r#"{"id":"zebra"}"#).expect("written");
        write(scratch.path(), "themes/apple", r#"{"id":"apple"}"#).expect("written");
        write(scratch.path(), "settings", r#"{"a":1}"#).expect("written");
        // Not a document: an interrupted write's leftover, and a non-json file beside them.
        let dir = scratch.path().join("gui").join("themes");
        std::fs::write(dir.join("half.json.tmp"), "{}").expect("temp");
        std::fs::write(dir.join("notes.txt"), "hello").expect("txt");

        let listed = list(scratch.path(), "themes").expect("listed");
        let names: Vec<&str> = listed.iter().map(|(name, _)| name.as_str()).collect();
        // Sorted, prefixed as a document name the caller can pass back to `read`, and `settings`
        // (which is not under this prefix) absent.
        assert_eq!(names, vec!["themes/apple", "themes/zebra"]);
        assert_eq!(listed[0].1, r#"{"id":"apple"}"#);
    }

    #[test]
    fn a_missing_directory_lists_empty() {
        let scratch = Scratch::new("list-missing");
        assert_eq!(list(scratch.path(), "themes").expect("listed"), Vec::new());
    }

    #[test]
    fn list_refuses_a_prefix_that_could_escape() {
        let scratch = Scratch::new("list-escape");
        for prefix in ["..", "../gui", "themes/nested", "/abs", ""] {
            assert!(
                list(scratch.path(), prefix).is_err(),
                "not refused: {prefix:?}"
            );
        }
    }

    #[test]
    fn remove_deletes_and_is_content_with_an_absence() {
        let scratch = Scratch::new("remove");
        write(scratch.path(), "themes/gone", r#"{"id":"gone"}"#).expect("written");
        remove(scratch.path(), "themes/gone").expect("removed");
        assert_eq!(read(scratch.path(), "themes/gone").expect("read"), None);
        // Again, on something already absent.
        remove(scratch.path(), "themes/gone").expect("still fine");
    }

    /**
     * The contract is that a listed name can be handed straight back to `read`. Files this writer
     * did not create need not satisfy the grammar, so they are skipped rather than returned.
     */
    #[test]
    fn list_skips_files_whose_names_read_would_refuse() {
        let scratch = Scratch::new("list-ungrammatical");
        write(scratch.path(), "themes/good", r#"{"id":"good"}"#).expect("written");
        let dir = scratch.path().join("gui").join("themes");
        for name in ["-draft.json", ".hidden.json", "nul.json"] {
            std::fs::write(dir.join(name), "{}").expect("seeded");
        }

        let listed = list(scratch.path(), "themes").expect("listed");
        assert_eq!(
            listed
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            vec!["themes/good"]
        );
        // And the promise holds for everything it did return.
        for (name, _) in &listed {
            assert!(
                resolve(scratch.path(), name).is_ok(),
                "listed a name read refuses: {name}"
            );
        }
    }

    /// A predictable temp path must not be *followed*. `create_new` turns a planted file - a symlink
    /// in the real attack - into a refusal, and the caller unlinks it first so an interrupted write
    /// does not block the next one forever.
    #[test]
    fn a_leftover_temp_file_is_unlinked_rather_than_followed() {
        let scratch = Scratch::new("temp-planted");
        let temp = resolve(scratch.path(), "settings")
            .unwrap()
            .with_extension("json.tmp");
        std::fs::create_dir_all(temp.parent().unwrap()).expect("dir");
        std::fs::write(&temp, "planted").expect("seeded");

        write(scratch.path(), "settings", r#"{"a":1}"#).expect("written despite the leftover");
        assert_eq!(
            read(scratch.path(), "settings").expect("read").as_deref(),
            Some(r#"{"a":1}"#)
        );
        assert!(!temp.exists());
    }

    #[test]
    fn legacy_themes_are_imported_once_and_only_when_there_are_none() {
        let scratch = Scratch::new("legacy-themes");
        let legacy = scratch.path().join("appconfig").join("themes");
        std::fs::create_dir_all(&legacy).expect("legacy dir");
        std::fs::write(legacy.join("solarized.json"), r#"{"id":"solarized"}"#).expect("seeded");
        // Skipped: not a document name, and not JSON.
        std::fs::write(legacy.join("-draft.json"), "{}").expect("seeded");
        std::fs::write(legacy.join("notes.txt"), "hello").expect("seeded");
        std::fs::write(legacy.join("broken.json"), "not json").expect("seeded");

        assert_eq!(
            import_legacy_themes(scratch.path(), &legacy).expect("imported"),
            1
        );
        assert_eq!(
            read(scratch.path(), "themes/solarized")
                .expect("read")
                .as_deref(),
            Some(r#"{"id":"solarized"}"#)
        );

        // Idempotent, and it must not overwrite what is already there.
        write(scratch.path(), "themes/solarized", r#"{"id":"edited"}"#).expect("edited");
        assert_eq!(
            import_legacy_themes(scratch.path(), &legacy).expect("second run"),
            0
        );
        assert_eq!(
            read(scratch.path(), "themes/solarized")
                .expect("read")
                .as_deref(),
            Some(r#"{"id":"edited"}"#)
        );
    }

    /// The overwhelmingly common case: a user who never exported a theme. And it must not leave an
    /// empty directory that would stop a *later* launch from trying.
    #[test]
    fn a_missing_legacy_directory_imports_nothing_and_blocks_nothing() {
        let scratch = Scratch::new("legacy-absent");
        let legacy = scratch.path().join("appconfig").join("themes");
        assert_eq!(
            import_legacy_themes(scratch.path(), &legacy).expect("no error"),
            0
        );
        assert!(!scratch.path().join("gui").join("themes").exists());

        std::fs::create_dir_all(&legacy).expect("dir");
        std::fs::write(legacy.join("late.json"), r#"{"id":"late"}"#).expect("seeded");
        assert_eq!(
            import_legacy_themes(scratch.path(), &legacy).expect("imported"),
            1
        );
    }

    #[test]
    fn remove_refuses_a_name_that_could_escape() {
        let scratch = Scratch::new("remove-escape");
        assert!(remove(scratch.path(), "../../user").is_err());
    }

    #[test]
    fn list_names_and_list_heads_respect_grammar_and_truncate_utf8_cleanly() {
        let scratch = Scratch::new("list-heads");
        write(
            scratch.path(),
            "relaytx/b-item",
            r#"{"version":1,"takenAt":200,"body":"éééééééé"}"#,
        )
        .expect("written");
        write(
            scratch.path(),
            "relaytx/a-item",
            r#"{"version":1,"takenAt":100,"body":"short"}"#,
        )
        .expect("written");
        let dir = scratch.path().join("gui").join("relaytx");
        std::fs::write(dir.join(".hidden.json"), "{}").expect("hidden");
        std::fs::write(dir.join("temp.json.tmp"), "{}").expect("temp");

        let names = list_names(scratch.path(), "relaytx").expect("names");
        assert_eq!(names, vec!["relaytx/a-item", "relaytx/b-item"]);

        // 36 bytes cuts right through the first 2-byte 'é' (at bytes 35..37) in b-item; must
        // truncate cleanly back to byte 35 without error.
        let heads = list_heads(scratch.path(), "relaytx", 36).expect("heads");
        assert_eq!(heads.len(), 2);
        assert_eq!(heads[0].0, "relaytx/a-item");
        assert_eq!(heads[0].1, r#"{"version":1,"takenAt":100,"body":"s"#);
        assert_eq!(heads[1].0, "relaytx/b-item");
        assert_eq!(heads[1].1, r#"{"version":1,"takenAt":200,"body":""#);

        assert!(list_names(scratch.path(), "../gui").is_err());
        assert!(list_heads(scratch.path(), "../gui", 64).is_err());
    }
}
