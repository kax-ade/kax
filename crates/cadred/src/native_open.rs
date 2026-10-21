//! `fs.openNative` (#1378, #1379, #1386): show a file named in a conversation in the OS file
//! manager, or open it with the program the OS associates with it.
//!
//! # Why the daemon, and not the desktop shell
//!
//! The desktop shell (`packages/client/src-tauri`) already has a `reveal_path`, and it would have
//! been less code to widen it. It was not widened because the shell cannot know what is *granted*:
//! the projects, worktrees and session directories live in this daemon, and a shell command that
//! took them from the webview would be a webview deciding its own permissions — exactly what
//! `capabilities/default.json` is written to prevent. Here the grant check is the one `fs.*` reads
//! already go through ([`FsAuthorizer::authorize`]), so this command cannot reach a file a read
//! could not.
//!
//! # What is checked, in order
//!
//! 1. **The caller is on this machine.** A reveal opens a window on *this* screen, so a relay
//!    connection is refused (`not-local`) whatever its role — the transport's own locality flag and
//!    the `relay:` connection-id namespace both have to agree.
//! 2. **The caller is the machine's owner** — which a local connection always is today; the check is
//!    there so that stops being an assumption.
//! 3. **Not a network path.** `\\server\share` and `//server/share` are refused before anything
//!    touches the filesystem, so a UNC path cannot even be probed (opening one can make Windows
//!    authenticate to the named server).
//! 4. **The `fs.*` grant check**, including its protected-root floor (the daemon's own state
//!    directory) and its symlink-escape test.
//! 5. **A stricter containment than reads use.** `cadred` lets the owner *read* outside every root
//!    (`with_unscoped_owner_reads`); this does **not** inherit that exception. The canonical path
//!    has to lie inside the canonical path of a project, a worktree, a checkout — or the working
//!    directory of the one session the request names. Another session's directory does not count:
//!    it may be anywhere a conversation was ever discovered.
//! 6. **Open runs nothing without consent.** Opening an executable, a script, an installer or a
//!    shortcut with its default program runs it, so `open` on one of those is refused
//!    (`executable`) until the person confirms in the client, which then asks again with
//!    `allowExecutable`. That flag is a guard against a careless click, not a security boundary: a
//!    compromised client on this machine can set it, and it could equally have run the program
//!    itself through the agent. What it cannot do is reach outside the grants above.
//!
//! The path handed to the OS is the **canonical** one, so what was checked is what is opened.
//!
//! # What this does not close, stated plainly
//!
//! **A race against something that can write the project.** The OS program resolves the path again
//! after these checks, so a process that swaps a folder for a link in between can redirect it. That
//! needs write access to the project: the agent (which runs as this user and could open any file
//! itself), or another account the project's permissions let write to it, as in a shared checkout.
//! The window is the moment between the check and the OS program reading the path. A handle-based
//! open would close it on Windows; macOS `open` and `xdg-open` take only paths.
//!
//! **A shortcut is asked about, and once confirmed is followed wherever it points.** A `.lnk` or a
//! Finder alias counts as "runs when opened" because its target is not checked; the dialog shows its
//! path, and after a yes the OS resolves the target, inside the grants or not.
//!
//! **Success means the OS program started**, not that it found a handler. `explorer.exe` exits
//! non-zero even when it worked (see `src-tauri/src/reveal.rs`), so its status says nothing, and the
//! others are not waited on.
//!
//! **A mapped network drive (`Z:\`) is not detected.** It is a drive the person mapped with their
//! own credentials, not a server an agent can name.

use std::path::{Path, PathBuf};

use cadre_fs::{
    denial, errno, flatten, fs_error_from, is_relay_connection, requester_of, FsAccess,
    FsAuthorizer, FsDecision, FsDenialReason, FsRootKind, ReplyContext,
};
use cadre_protocol::generated::{
    DaemonEvent, FsError, FsNativeAction, FsOpenNativeCmd, FsOpenNativeResult, Role,
};

/// The two things this command can ask of the OS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeAction {
    Reveal,
    Open,
}

/// Hands a checked path to the OS. A trait so the tests can prove what *would* have been opened
/// without opening anything on the machine running them.
pub trait Launcher: Send + Sync {
    /// # Errors
    ///
    /// A sentence for the person, when the OS program could not be started.
    fn launch(&self, action: NativeAction, path: &Path) -> Result<(), String>;
}

/// Answer one `fs.openNative`, replying on `ctx` whatever happens.
///
/// `local` is what the **transport measured** about the socket, never what the caller said; the
/// relay surface passes `false`.
pub async fn answer(
    cmd: &FsOpenNativeCmd,
    ctx: &dyn ReplyContext,
    local: bool,
    authorizer: Option<&FsAuthorizer>,
    launcher: &dyn Launcher,
) {
    let failure = match decide(cmd, ctx, local, authorizer).await {
        Ok((action, path)) => launcher
            .launch(action, &path)
            .err()
            .map(|message| errno("EIO", message, &cmd.path)),
        Err(error) => Some(*error),
    };
    ctx.reply(DaemonEvent::FsOpenNativeResult(FsOpenNativeResult {
        error: failure.as_ref().map(flatten),
        error_detail: failure,
        machine_id: cmd.machine_id.clone(),
        path: cmd.path.clone(),
        request_id: cmd.request_id.clone(),
        r#type: FsOpenNativeResult::TYPE.to_string(),
    }));
}

/// Every check in the module header, returning the canonical path the OS may be given.
///
/// # Errors
///
/// The refusal or filesystem failure to reply with, boxed because an `FsError` is large and this is
/// the cold path.
pub async fn decide(
    cmd: &FsOpenNativeCmd,
    ctx: &dyn ReplyContext,
    local: bool,
    authorizer: Option<&FsAuthorizer>,
) -> Result<(NativeAction, PathBuf), Box<FsError>> {
    let path = cmd.path.as_str();
    let action = match &cmd.action {
        FsNativeAction::Reveal => NativeAction::Reveal,
        FsNativeAction::Open => NativeAction::Open,
        FsNativeAction::Unknown(_) => {
            return Err(Box::new(errno(
                "EINVAL",
                "this daemon does not know that action",
                path,
            )))
        }
    };
    if !local || is_relay_connection(ctx.connection_id()) {
        return Err(Box::new(denial(FsDenialReason::NotLocal, path)));
    }
    let Some(authorizer) = authorizer else {
        return Err(Box::new(denial(FsDenialReason::NoPolicy, path)));
    };
    let requester = requester_of(ctx);
    if authorizer.role_of(&requester) != Some(Role::Owner) {
        return Err(Box::new(denial(FsDenialReason::NoRole, path)));
    }
    if is_network_path(path) || has_trailing_dot_or_space(path) {
        return Err(Box::new(denial(FsDenialReason::OutsideRoots, path)));
    }
    // **Before** anything resolves the path: the grant check and `canonicalize` both follow links,
    // and following one to `\\server\share` is already the SMB connection (and the NTLM handshake)
    // that refusing network paths is for. So every link along the spelled path is read, not
    // followed, and one that points at a share is refused here.
    if links_to_a_network_path(Path::new(path)) {
        return Err(Box::new(denial(FsDenialReason::OutsideRoots, path)));
    }
    if let FsDecision::Denied { reason, .. } =
        authorizer.authorize(&requester, path, FsAccess::Read).await
    {
        return Err(Box::new(denial(reason, path)));
    }

    let canonical = tokio::fs::canonicalize(path)
        .await
        .map_err(|err| Box::new(fs_error_from(&err, path, "realpath")))?;
    // Canonicalising can *produce* a network path — a mapped drive, a link to a share — so the
    // test is repeated on the answer.
    if is_network_path(&canonical.to_string_lossy()) {
        return Err(Box::new(denial(FsDenialReason::OutsideRoots, path)));
    }
    if !inside_an_acceptable_root(
        authorizer,
        &requester,
        cmd.session_id.as_deref(),
        &canonical,
    )
    .await
    {
        return Err(Box::new(denial(FsDenialReason::OutsideRoots, path)));
    }
    if action == NativeAction::Open && cmd.allow_executable != Some(true) {
        let metadata = tokio::fs::metadata(&canonical)
            .await
            .map_err(|err| Box::new(fs_error_from(&err, path, "stat")))?;
        if runs_when_opened(&canonical, &metadata) {
            return Err(Box::new(denial(FsDenialReason::Executable, path)));
        }
    }
    Ok((action, canonical))
}

/// Does `path`, resolved by hand, ever pass through a link (a symlink, or a junction on Windows)
/// whose target is a network path?
///
/// **Nothing here follows a link.** Each prefix is examined with `symlink_metadata`, and a link's
/// target is read with `read_link` and spliced into the walk before it continues, so every link
/// above a prefix has already been replaced by a target this function checked. A chain
/// `a -> b -> //server/share` is caught at `b`, before anything touches the share; so is a
/// directory link in the middle of the path. Bounded at 40 hops, POSIX `realpath`'s limit; past it
/// the path is refused rather than guessed.
fn links_to_a_network_path(path: &Path) -> bool {
    const MAX_HOPS: usize = 40;
    let mut pending: Vec<std::ffi::OsString> = path
        .components()
        .rev()
        .map(|c| c.as_os_str().to_os_string())
        .collect();
    let mut resolved = PathBuf::new();
    let mut hops = 0;
    while let Some(part) = pending.pop() {
        if part == ".." {
            resolved.pop();
            continue;
        }
        if part == "." {
            continue;
        }
        resolved.push(&part);
        let Ok(meta) = std::fs::symlink_metadata(&resolved) else {
            continue;
        };
        if !(meta.file_type().is_symlink() || is_windows_reparse_dir(&meta)) {
            continue;
        }
        let Ok(target) = std::fs::read_link(&resolved) else {
            continue;
        };
        if is_network_path(&target.to_string_lossy()) {
            return true;
        }
        hops += 1;
        if hops > MAX_HOPS {
            return true;
        }
        resolved.pop();
        if target.is_absolute() {
            resolved = PathBuf::new();
        }
        for component in target.components().rev() {
            pending.push(component.as_os_str().to_os_string());
        }
    }
    false
}

#[cfg(windows)]
fn is_windows_reparse_dir(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_windows_reparse_dir(_: &std::fs::Metadata) -> bool {
    false
}

/// A Windows path with **any** component ending in `.` or a space. Win32 strips those, and Explorer
/// is handed a Win32 path, so `payload.exe.` checked here as "no extension" — or a folder `docs.`
/// beside a junction `docs` — could reach a different file than the one checked. No real path a
/// reply names looks like this.
fn has_trailing_dot_or_space(path: &str) -> bool {
    cfg!(windows)
        && path.split(['\\', '/']).any(|part| {
            !part.is_empty() && part != "." && part != ".." && part.ends_with(['.', ' '])
        })
}

/// Does `canonical` lie inside a project, worktree or checkout — or the cwd of `session_id`?
///
/// Both sides canonical, compared by whole components (`Path::starts_with`), so `proj-evil` is not
/// inside `proj` and a link inside a root that points out of it is judged by where it points.
async fn inside_an_acceptable_root(
    authorizer: &FsAuthorizer,
    requester: &cadre_fs::FsRequester,
    session_id: Option<&str>,
    canonical: &Path,
) -> bool {
    for root in authorizer.roots_for(requester) {
        let acceptable = match root.kind {
            FsRootKind::Project | FsRootKind::Worktree | FsRootKind::Checkout => true,
            FsRootKind::Session => session_id == Some(root.id.as_str()),
            FsRootKind::Other => false,
        };
        if !acceptable || is_network_path(&root.path) {
            continue;
        }
        let Ok(real_root) = tokio::fs::canonicalize(&root.path).await else {
            continue;
        };
        // A root at the filesystem root or the home directory would make this check say nothing;
        // `fs.*` already refuses those as session roots, and a project registered at `/` is not
        // what "the project" means here either.
        if real_root.parent().is_none() || Some(real_root.as_path()) == home().as_deref() {
            continue;
        }
        if canonical.starts_with(&real_root) {
            return true;
        }
    }
    false
}

fn home() -> Option<PathBuf> {
    let home = cadre_daemon_support::home::home_dir();
    std::fs::canonicalize(home).ok()
}

/// `\\server\share`, `//server/share`, `\\?\UNC\…` and the `\\.\` device namespace, in either
/// slash direction. `\\?\C:\…` is **not** one: it is how Windows spells every canonical local path.
#[must_use]
pub fn is_network_path(path: &str) -> bool {
    let unified = path.replace('/', "\\");
    if !unified.starts_with("\\\\") {
        return false;
    }
    let rest = &unified[2..];
    if let Some(verbatim) = rest.strip_prefix("?\\") {
        // `\\?\C:\…` is local; `\\?\UNC\server\share` and `\\?\Volume{…}` are not ours to open.
        let bytes = verbatim.as_bytes();
        return !(bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':');
    }
    true
}

/// Extensions whose default program **runs** the file rather than showing it: executables and
/// installers, every script language a stock Windows, macOS or Linux desktop associates with an
/// interpreter, and the shortcut formats that point at one of those.
///
/// A deny-list rather than an allow-list, deliberately: an allow-list of "documents" would refuse
/// the asset formats the people asking for this feature open all day (`.blend`, `.psd`, `.uasset`,
/// `.fbx`, `.aseprite`), and "open the file with the default program" is the request. The list
/// errs wide — `.js` and `.py` open in an editor on many desktops, but on a stock Windows `.js`
/// runs under Windows Script Host, and a confirmation is a cheap price for that.
const RUNS_WHEN_OPENED: &[&str] = &[
    // Windows executables, installers and their relatives.
    "exe",
    "com",
    "scr",
    "pif",
    "cpl",
    "msi",
    "msp",
    "msc",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appinstaller",
    "application",
    "appref-ms",
    "gadget",
    "hta",
    "inf",
    "reg",
    "dll",
    "sys",
    "drv",
    "ocx", // Windows scripts.
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "psd1",
    "ps1xml",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "ws",
    "sct",
    "wsc",
    "vb",
    "shb",
    "shs",
    "chm",
    "hlp",
    "xll",
    "diagcab",
    "ade",
    "adp",
    "mde",
    "mst",
    "ins",
    "isp",
    // Windows Sandbox configs run their `LogonCommand`; standalone update packages install.
    "wsb",
    "msu", // Shortcuts, which open whatever they point at.
    "lnk",
    "url",
    "scf",
    "website",
    "library-ms",
    "searchconnector-ms",
    "settingcontent-ms",
    // macOS.
    "app",
    "command",
    "tool",
    "workflow",
    "action",
    "terminal",
    "pkg",
    "mpkg",
    "dmg",
    "prefpane",
    "saver",
    "osascript",
    "scpt",
    "scptd",
    "applescript",
    "kext",
    "webloc",
    "inetloc",
    "fileloc",
    // Linux and Unix.
    "sh",
    "bash",
    "zsh",
    "fish",
    "csh",
    "ksh",
    "run",
    "bin",
    "appimage",
    "desktop",
    "deb",
    "rpm",
    "snap",
    "flatpak",
    "flatpakref", // Interpreted languages a desktop may run on open.
    "py",
    "pyw",
    "pyz",
    "pl",
    "rb",
    "php",
    "lua",
    "tcl",
    "jar",
    "class",
    "pyc",
    "pyo",
    // macOS bundle directories the OS loads or runs rather than shows.
    "bundle",
    "plugin",
    "framework",
    "xpc",
    "appex",
    "qlgenerator",
    "mdimporter",
];

/// Would opening this with its default program run it?
#[must_use]
pub fn runs_when_opened(path: &Path, metadata: &std::fs::Metadata) -> bool {
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase());
    if extension
        .as_deref()
        .is_some_and(|ext| RUNS_WHEN_OPENED.contains(&ext))
    {
        return true;
    }
    if metadata.is_dir() {
        // A folder opens in the file manager; a bundle whose extension is listed above was already
        // caught. `assets.v2/` and `report.rtfd/` are just folders and documents.
        return false;
    }
    // A Finder alias is a regular file, not a symlink, so `canonicalize` leaves it where it is and
    // the extension says nothing — but `open` follows it to wherever it points, an application
    // included. Its bookmark data starts `book`, then four bytes, then `mark`.
    // Regular files only, and only where Finder aliases exist: a FIFO would block the read.
    if cfg!(target_os = "macos") && metadata.is_file() && is_finder_alias(path) {
        return true;
    }
    // An executable bit on a file with no telling extension: `open` on macOS runs it in Terminal.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            return true;
        }
    }
    false
}

fn is_finder_alias(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 12];
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    file.read_exact(&mut head).is_ok() && &head[0..4] == b"book" && &head[8..12] == b"mark"
}

/// The real thing: `open`/`open -R` on macOS, `explorer.exe` on Windows, `xdg-open` elsewhere.
#[derive(Debug, Default)]
pub struct SystemLauncher;

impl Launcher for SystemLauncher {
    fn launch(&self, action: NativeAction, path: &Path) -> Result<(), String> {
        let mut command = os_command(action, path)?;
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let mut child = command.spawn().map_err(|err| match action {
            NativeAction::Reveal => format!("could not open the file manager: {err}"),
            NativeAction::Open => format!("could not open the file: {err}"),
        })?;
        // Reaped off the caller's thread: the launcher returns as soon as the OS program started,
        // and a child nobody waits for is a zombie for the rest of the daemon's life.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn os_command(action: NativeAction, path: &Path) -> Result<std::process::Command, String> {
    let mut command = std::process::Command::new("/usr/bin/open");
    if action == NativeAction::Reveal {
        command.arg("-R");
    }
    // Canonical, so it begins with `/` and cannot be read as an option.
    command.arg(path);
    Ok(command)
}

#[cfg(windows)]
fn os_command(action: NativeAction, path: &Path) -> Result<std::process::Command, String> {
    use std::os::windows::process::CommandExt;
    let text = path.to_string_lossy();
    // `canonicalize` spells every local path `\\?\C:\…`, which Explorer does not understand.
    let plain = text.strip_prefix(r"\\?\").unwrap_or(&text);
    // Explorer splits its command line on commas, so the path is quoted; Windows forbids `"` in a
    // file name, which makes the quoting unambiguous. Refused rather than escaped if one appears.
    if plain.contains('"') {
        return Err("that path cannot be handed to Explorer".into());
    }
    let mut command = std::process::Command::new("explorer.exe");
    match action {
        NativeAction::Reveal => command.raw_arg(format!("/select,\"{plain}\"")),
        NativeAction::Open => command.raw_arg(format!("\"{plain}\"")),
    };
    // Explorer is a GUI program and shows no console, but `tests/no_console_flash.rs` holds every
    // spawn to deciding, and the flag costs nothing.
    command.creation_flags(0x0800_0000);
    Ok(command)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn os_command(action: NativeAction, path: &Path) -> Result<std::process::Command, String> {
    // `xdg-open` has no "select this file", so a reveal opens the folder that holds it.
    let target = match action {
        NativeAction::Reveal if !path.is_dir() => path.parent().unwrap_or(path),
        _ => path,
    };
    let mut command = std::process::Command::new("xdg-open");
    command.arg(target);
    Ok(command)
}

#[cfg(test)]
#[path = "native_open_tests.rs"]
mod tests;
