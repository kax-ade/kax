//! OS-login auto-start — a port of `packages/cli/src/daemon-control/autostart.ts` and
//! `autostart-artifacts.ts` (826 lines), the two verbs `cadre daemon enable` and
//! `cadre daemon disable`.
//!
//! # Three rules shape everything here
//!
//! 1. **The OS is the only source of truth.** Nothing is remembered locally about whether auto-start
//!    is on; every report re-reads the mechanism (`schtasks /Query`, the plist on disk,
//!    `systemctl --user is-enabled`). That is what makes it impossible to claim "enabled" after
//!    someone deleted the entry by hand — the case a local bookkeeping file would get wrong.
//! 2. **The command comes from [`crate::exe::current_exe`] and nowhere else.** A registration needs
//!    a *stable absolute path*, and [`crate::exe`] settles what that means for this port: re-resolve
//!    on every invocation, never read back a path this program wrote down. So the path stored in a
//!    registration is **derived, not authoritative** — `enable` rewrites it every time, and
//!    [`autostart_state`] checks the recorded executable against the filesystem and warns with the
//!    remedy rather than leaving it silent.
//! 3. **Nothing may require elevation.** A per-user Scheduled Task, `~/Library/LaunchAgents` and
//!    `systemctl --user` are all user-scoped by construction; `loginctl enable-linger` for one's own
//!    account is permitted by polkit for an active session. If any of them ever demands
//!    administrator rights, that is a design bug and this code reports the failure rather than
//!    escalating: there is no `runas`, no `sudo`, no elevated shell anywhere in this file.
//!
//! # Where this port deliberately differs from the TypeScript
//!
//! - **One binary, so one recorded path.** The TypeScript registration ran `<node> <engine.js> …`
//!   and `movedExeWarnings` checked *both* — the interpreter and the script. Here `args[0]` is a
//!   subcommand (`up` / `daemon`), not a file, so only the executable is checked. Keeping the
//!   original's second check would warn that "the registered engine `daemon` no longer exists" on
//!   every healthy registration.
//! - **The warning names the cause that can actually happen.** The original blames "a version
//!   manager may have repointed it", which is a statement about Node. What repoints *this* path is
//!   an upgrade, and on Windows specifically a rename: measured on this machine, a running `.exe`
//!   cannot be deleted (`Access is denied`) but **can** be renamed, so the rename-then-replace
//!   upgrade the port design mandates is exactly the event that leaves a registration pointing at a
//!   file that is no longer there. The registration keeps working until then — Task Scheduler stores
//!   the path, not a handle — and the next login after a *bad* upgrade fails silently, which is what
//!   the warning on `cadre daemon status` exists to catch.
//! - **`CADRE_STARTED_BY=login` is now representable.** The original recorded a "known gap": the
//!   protocol's `startedBy` enum had no `login` member, so a login daemon reported `foreground`.
//!   `cadre_protocol::generated::DaemonInfoResultStartedBy` has `Login`, and
//!   [`crate::up::resolve_started_by`] maps it, so the artefacts' value now survives to the wire.
//! - **The "unsupported platform" message names the *target* platform.** The TypeScript's
//!   `unsupported()` interpolates `process.platform` while the surrounding code uses the injected
//!   one, so a simulated platform produced a message naming the real host. That is a bug in the
//!   original, not a behaviour worth reproducing.
//!
//! # No zod, and no XML parser either
//!
//! The parity inventory (`docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md`) records that
//! this pair of files contains **no schema at all**: registrations are read back by regex over XML,
//! plist and INI, plus two hand-written tokenizers. Its instruction is followed literally — the
//! matching below is the same first-match, non-greedy, whitespace-tolerant matching the regexes did,
//! written by hand, because "a real XML/plist library would accept and reject different inputs than
//! these regexes do".

pub mod artifacts;

use std::path::Path;
use std::time::Duration;

use clap::Args;

use crate::errors::{Failure, EXIT_OK, EXIT_OTHER};
use artifacts::{
    autostart_identifier, autostart_mechanism, is_js_space, launch_agent_plist, supervision_for,
    systemd_unit, unxml, windows_task_xml, ArtifactCommand, ArtifactSpec, Mechanism, Platform,
    Supervision,
};

/// The `CADRE_STARTED_BY` label for a daemon the OS started at logon.
///
/// `cli` is wrong (no CLI ran) and `foreground` is wrong (no terminal, and the copy for it tells the
/// user to "stop it there"), so a fourth label is warranted. Its `canStop` meaning is the same as
/// `foreground`'s and for a better reason: a supervised daemon **cannot** usefully be stopped by a
/// client, because launchd or systemd restarts it within seconds. The correct action is
/// `cadre daemon disable`, and an app offering Stop for a login daemon would be offering a button
/// that does nothing.
pub const LOGIN_STARTED_BY: &str = "login";

/// How long the Windows login task's starter waits for the daemon to answer before exiting. Short,
/// because its console window is visible for exactly that long; long enough that a start which dies
/// outright is still reported as a non-zero exit for Task Scheduler to retry.
pub const LOGIN_START_WAIT_MS: u64 = 3_000;

/// Every shell-out gets the same ceiling the TypeScript's `execFile` did. A version-manager shim or
/// a wedged `systemctl` must not hang a CLI verb.
const EXEC_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// How [`AutostartHost::write_file`] should encode what it is given.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    /// `schtasks /Create /XML` is documented to read Unicode, and a UTF-8 file with non-ASCII in a
    /// path (a user profile with an accent) is where it goes wrong.
    Utf16Le,
}

/// Every process spawn and filesystem write the registration needs, in one injectable seam — so the
/// tests exercise the real argv and the real artefact bytes without touching the machine they run
/// on.
///
/// Generic rather than `dyn`, because `async fn` in a trait is not object-safe without a proc-macro
/// crate and there are exactly two implementations: [`RealHost`] and the tests' fake.
#[allow(async_fn_in_trait)]
pub trait AutostartHost {
    fn platform(&self) -> &Platform;
    fn home(&self) -> &str;
    /// The login name `loginctl` needs.
    fn user(&self) -> &str;
    /// `DOMAIN\user` / `HOST\user` for the Windows task principal.
    fn windows_user(&self) -> &str;
    /// The GUI domain launchd bootstraps into.
    fn uid(&self) -> u32;
    async fn exec(&self, exe: &str, args: &[&str]) -> ExecResult;
    fn read_file(&self, path: &str) -> Option<String>;
    /// # Errors
    ///
    /// Fallible on purpose. `writeFileSync` **throws**, and on macOS and Linux the file *is* the
    /// registration: a write that failed and was swallowed would print "login auto-start enabled"
    /// over nothing at all.
    fn write_file(&self, path: &str, content: &str, encoding: Encoding) -> Result<(), String>;
    /// # Errors
    ///
    /// Absent is success — disabling something never enabled is not an error, which is what
    /// `rmSync(path, { force: true })` means. Every *other* failure (a permission denial, a file
    /// held open) still errors, because on macOS and Linux the surviving file is a registration that
    /// will run at the next login while the user was told it was removed.
    fn remove_file(&self, path: &str) -> Result<(), String>;
    fn file_exists(&self, path: &str) -> bool;
    /// # Errors
    ///
    /// As [`AutostartHost::write_file`]: `mkdirSync` throws, and a directory that does not exist is
    /// a write that cannot happen.
    fn ensure_dir(&self, path: &str) -> Result<(), String>;
}

/// The real machine.
pub struct RealHost {
    platform: Platform,
    home: String,
    user: String,
    windows_user: String,
    uid: u32,
}

impl Default for RealHost {
    fn default() -> Self {
        Self::detect()
    }
}

impl RealHost {
    #[must_use]
    pub fn detect() -> Self {
        let platform = Platform::host();
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        let user = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .or_else(|_| std::env::var("LOGNAME"))
            .unwrap_or_default();
        let domain = std::env::var("USERDOMAIN")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_default();
        let windows_user = if domain.is_empty() {
            user.clone()
        } else {
            format!("{domain}\\{user}")
        };
        Self {
            platform,
            home: home.clone(),
            user,
            windows_user,
            uid: current_uid(&home),
        }
    }
}

/// The numeric uid launchd's `gui/<uid>` domain is named by.
///
/// `getuid(2)` is what the TypeScript's `userInfo().uid` returns, and calling it from Rust needs
/// `unsafe` or a `libc` dependency — this crate's one sanctioned `unsafe` site is
/// `SetHandleInformation` in `control.rs`, and a dependency for one integer is not worth it. So:
///
/// 1. **`id -u`**, on macOS, where the value is load-bearing. Every `launchctl` call names
///    `gui/<uid>`, and a wrong domain silently bootstraps nothing.
/// 2. **The owner of `$HOME`**, as the fallback. Equal to `getuid()` except for someone running as a
///    user who does not own their own home directory.
///
/// One extra process per invocation, on the one platform that reads the value. Linux never does
/// (`systemctl --user` addresses the caller's own manager) and Windows has no uid at all.
fn current_uid(home: &str) -> u32 {
    #[cfg(target_os = "macos")]
    if let Ok(output) = std::process::Command::new("id").arg("-u").output() {
        if let Ok(uid) = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse::<u32>()
        {
            return uid;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        return std::fs::metadata(home).map(|meta| meta.uid()).unwrap_or(0);
    }
    #[cfg(not(unix))]
    {
        let _ = home;
        0
    }
}

impl AutostartHost for RealHost {
    fn platform(&self) -> &Platform {
        &self.platform
    }

    fn home(&self) -> &str {
        &self.home
    }

    fn user(&self) -> &str {
        &self.user
    }

    fn windows_user(&self) -> &str {
        &self.windows_user
    }

    fn uid(&self) -> u32 {
        self.uid
    }

    async fn exec(&self, exe: &str, args: &[&str]) -> ExecResult {
        let mut command = tokio::process::Command::new(exe);
        command.args(args);
        #[cfg(windows)]
        {
            // `windowsHide`. CREATE_NO_WINDOW, so `cadre daemon enable` does not flash a console
            // for each `schtasks` call. `tokio::process::Command` exposes this inherently, so no
            // `CommandExt` import is needed (and adding one is an unused-import warning).
            command.creation_flags(0x0800_0000);
        }
        match tokio::time::timeout(EXEC_TIMEOUT, command.output()).await {
            Ok(Ok(output)) => ExecResult {
                // A process killed by a signal has no code, which the TypeScript's
                // `typeof code === "number" ? code : 1` also collapses to 1.
                code: output.status.code().unwrap_or(1),
                stdout: decode_output(&output.stdout),
                stderr: decode_output(&output.stderr),
            },
            // Spawn failures (`ENOENT` for a mechanism that is not installed) are a non-zero exit
            // carrying the message, exactly as `execFile`'s rejection was flattened.
            Ok(Err(err)) => ExecResult {
                code: 1,
                stdout: String::new(),
                stderr: err.to_string(),
            },
            Err(_) => ExecResult {
                code: 1,
                stdout: String::new(),
                stderr: format!("`{exe}` did not finish within {}s", EXEC_TIMEOUT.as_secs()),
            },
        }
    }

    fn read_file(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    fn write_file(&self, path: &str, content: &str, encoding: Encoding) -> Result<(), String> {
        let bytes = match encoding {
            Encoding::Utf8 => content.as_bytes().to_vec(),
            Encoding::Utf16Le => content
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<u8>>(),
        };
        std::fs::write(path, bytes).map_err(|err| err.to_string())
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    }

    fn file_exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }

    fn ensure_dir(&self, path: &str) -> Result<(), String> {
        #[cfg(unix)]
        {
            // `mode(0o700)`, as `mkdirSync(path, { recursive: true, mode: 0o700 })` asks for.
            use std::os::unix::fs::DirBuilderExt as _;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path)
                .map_err(|err| err.to_string())
        }
        #[cfg(not(unix))]
        {
            std::fs::create_dir_all(path).map_err(|err| err.to_string())
        }
    }
}

/// `schtasks /Query … /XML` answers in UTF-16, and Node's `utf8` decode rendered that with
/// interleaved NULs rather than failing. Lossy UTF-8 does the same thing to the same bytes, and
/// [`query_windows_task`] strips the NULs afterwards exactly as the original did.
fn decode_output(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// Read back from the mechanism on every call, never remembered.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AutostartState {
    pub enabled: bool,
    pub mechanism: Mechanism,
    pub identifier: String,
    /// What the OS promises about restarts. Not equal across platforms.
    pub supervision: Supervision,
    /// The file the registration is defined by. On macOS and Linux that file **is** the
    /// registration; on Windows the registration lives in the Task Scheduler store and this is the
    /// XML it was created from, kept for inspection.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
    /// The command the mechanism has recorded, parsed back out of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registered: Option<RegisteredCommand>,
    /// launchd/systemd: whether the entry is loaded *now*, as opposed to registered for next logon.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    /// systemd only. Without lingering the unit dies with the last session.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linger: Option<bool>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RegisteredCommand {
    pub exe: String,
    pub args: Vec<String>,
}

/// Options for the three entry points.
///
/// `state_dir` is a `String` rather than a `PathBuf` because these artefacts are written *for* a
/// platform that may not be the one writing them: a `PathBuf` would apply the host's separator rules
/// to a foreign target. The TypeScript has the same seam for the same reason (`joinFor`).
#[derive(Clone, Debug, Default)]
pub struct AutostartOptions {
    pub state_dir: Option<String>,
    pub port: Option<u16>,
    pub mirror: Option<bool>,
    /// Overrides the platform default. Exists so a real end-to-end check can use a throwaway name.
    pub identifier: Option<String>,
}

struct Resolved {
    mechanism: Mechanism,
    identifier: String,
    state_dir: String,
    port: u16,
    artifact: String,
}

/// Where the artefact for a given platform and state dir lives.
#[must_use]
pub fn autostart_artifact_path(
    platform: &Platform,
    state_dir: &str,
    home: &str,
    identifier: Option<&str>,
) -> String {
    let identifier = identifier.map_or_else(
        || autostart_identifier(platform),
        std::string::ToString::to_string,
    );
    match platform {
        Platform::Windows => {
            // Named after the task, so a throwaway self-test registration cannot overwrite the real
            // one.
            let leaf = identifier
                .rsplit('\\')
                .next()
                .unwrap_or(identifier.as_str());
            Platform::Windows.join(&[state_dir, "autostart", &format!("{leaf}.xml")])
        }
        Platform::MacOs => Platform::MacOs.join(&[
            home,
            "Library",
            "LaunchAgents",
            &format!("{identifier}.plist"),
        ]),
        _ => Platform::Linux.join(&[
            home,
            ".config",
            "systemd",
            "user",
            &format!("{identifier}.service"),
        ]),
    }
}

fn resolve<H: AutostartHost>(host: &H, options: &AutostartOptions) -> Resolved {
    let platform = host.platform();
    let identifier = options
        .identifier
        .clone()
        .unwrap_or_else(|| autostart_identifier(platform));
    let state_dir = options.state_dir.clone().unwrap_or_else(|| {
        cadred::paths::default_config_dir()
            .to_string_lossy()
            .into_owned()
    });
    Resolved {
        mechanism: autostart_mechanism(platform),
        artifact: autostart_artifact_path(platform, &state_dir, host.home(), Some(&identifier)),
        identifier,
        state_dir,
        port: options.port.unwrap_or(crate::probe::DEFAULT_DAEMON_PORT),
    }
}

/// The two control-verb failures the TypeScript declares on `DaemonControlErrorKind` and this port
/// does not: they are constructed here rather than added to [`crate::errors`] because that enum is
/// the closed set the client renders a *daemon state* from, and "the platform refused the
/// registration" is not a state a daemon can be in. The wire spellings are the TypeScript's.
fn control_failure(kind: &str, message: String, hint: &str) -> Failure {
    Failure {
        kind: kind.to_string(),
        message,
        hint: hint.to_string(),
        exit_code: EXIT_OTHER,
        conflict: None,
        log_tail: None,
    }
}

fn unsupported(platform: &Platform, mechanism: Mechanism) -> Failure {
    control_failure(
        "autostart-unsupported",
        format!("login auto-start is not implemented for {platform} ({mechanism})"),
        "Start the daemon from a terminal (`cadre daemon start`) or from the app.",
    )
}

/// A filesystem step of the registration that failed.
///
/// The TypeScript lets `mkdirSync` / `writeFileSync` / `rmSync` throw, and the exception reaches
/// `runDaemon`'s catch **unclassified** — so it is reported with kind `unknown` and exit 1. This
/// port classifies it as `autostart-failed`: the same exit code, and a `kind` that names the
/// subsystem instead of naming nothing. What must not differ, and does not, is that the verb fails
/// rather than reporting a registration it did not make.
fn io_failed(what: &str, path: &str, detail: &str) -> Failure {
    control_failure(
        "autostart-failed",
        format!("{what} {path} failed: {detail}"),
        "Login auto-start is per-user and needs no administrator rights; if this says access is \
         denied, report it.",
    )
}

fn failed(what: &str, result: &ExecResult) -> Failure {
    let detail = if result.stderr.trim().is_empty() {
        result.stdout.trim()
    } else {
        result.stderr.trim()
    };
    control_failure(
        "autostart-failed",
        format!(
            "{what} failed (exit {}){}",
            result.code,
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ),
        // Elevation is a design bug, not a fallback: everything here is user-scoped on purpose.
        "Login auto-start is per-user and needs no administrator rights; if this says access is \
         denied, report it.",
    )
}

/// The artefact spec.
///
/// `--state-dir` is on argv as well as in the environment because Task Scheduler's schema has **no**
/// environment element at any version, so argv is the only channel that reaches all three
/// mechanisms.
fn spec_for<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
    options: &AutostartOptions,
) -> Result<ArtifactSpec, Failure> {
    let windows = resolved.mechanism == Mechanism::Schtasks;
    let exe = crate::exe::current_exe()?;
    // Lossy would produce a registration naming a file that does not exist, which is worse than a
    // refusal a user can act on. Unreachable in practice on both targets; not silently wrong if it
    // ever is.
    let exe = exe.to_str().ok_or_else(|| {
        control_failure(
            "autostart-failed",
            format!("this executable's path ({}) is not valid UTF-8, so it cannot be written into a login registration", exe.display()),
            "Reinstall CADRE somewhere with a representable path.",
        )
    })?;

    let mut args: Vec<String> = if windows {
        // The *starter*, so the long-lived daemon is the windowless detached child rather than the
        // task's own console process.
        vec!["daemon".into(), "start".into()]
    } else {
        vec!["up".into()]
    };
    args.push("--port".into());
    args.push(resolved.port.to_string());
    args.push("--state-dir".into());
    args.push(resolved.state_dir.clone());
    if windows {
        args.push("--wait".into());
        args.push(LOGIN_START_WAIT_MS.to_string());
    }
    if options.mirror == Some(false) {
        args.push("--no-mirror".into());
    }

    // Windows gets no environment: Task Scheduler has no environment element, which is why the state
    // dir travels on argv. The origin label is the one thing Windows cannot carry — its login daemon
    // is labelled by the starter (`cli`), where macOS and Linux carry `login`.
    let env = if windows {
        Vec::new()
    } else {
        vec![
            ("CADRE_CONFIG_DIR".to_string(), resolved.state_dir.clone()),
            ("CADRE_STARTED_BY".to_string(), LOGIN_STARTED_BY.to_string()),
        ]
    };

    Ok(ArtifactSpec {
        identifier: resolved.identifier.clone(),
        command: ArtifactCommand {
            exe: exe.to_string(),
            args,
            env,
        },
        working_dir: resolved.state_dir.clone(),
        log_dir: host.platform().join(&[&resolved.state_dir, "logs"]),
        windows_user: host.windows_user().to_string(),
    })
}

// ------------------------------------------------------------------ the hand-written matchers

/// `/<open>([\s\S]*?)<\/close>/` — the first opening tag, then the first closing tag after it.
fn between<'a>(haystack: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = haystack.find(open)? + open.len();
    let rest = &haystack[start..];
    let end = rest.find(close)?;
    Some(&rest[..end])
}

/// Every `<tag>…</tag>` body, non-overlapping and non-greedy — `matchAll` with the `g` flag.
///
/// An opening tag with no closing tag after it is **skipped**, not a stop: a regex engine advances
/// its start position and keeps looking, so a later well-formed pair still matches.
fn all_between<'a>(haystack: &'a str, open: &str, close: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut rest = haystack;
    while let Some(start) = rest.find(open) {
        let after = &rest[start + open.len()..];
        match after.find(close) {
            Some(end) => {
                out.push(&after[..end]);
                rest = &after[end + close.len()..];
            }
            None => rest = after,
        }
    }
    out
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

/// Split a Windows `<Arguments>` string the way `CommandLineToArgvW` would, for the common cases.
///
/// Backslash-escaped quotes inside an argument are not modelled; nothing we generate produces them,
/// and a mis-split here can only degrade a *report*, never a registration.
#[must_use]
pub fn parse_windows_args(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut started = false;
    for ch in line.chars() {
        if ch == '"' {
            quoted = !quoted;
            started = true;
            continue;
        }
        if !quoted && is_js_space(ch) {
            if started {
                out.push(std::mem::take(&mut current));
                started = false;
            }
            continue;
        }
        current.push(ch);
        started = true;
    }
    if started {
        out.push(current);
    }
    out
}

/// Reverse [`artifacts::quote_systemd_arg`]: unquote, undo the C-escapes inside a quoted word, and
/// collapse the doubled `%` that systemd would otherwise read as a specifier.
#[must_use]
pub fn parse_systemd_exec(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut started = false;
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        let next = chars.get(index + 1).copied();
        if ch == '\\' && (next == Some('\\') || next == Some('"')) {
            current.push(next.unwrap_or_default());
            index += 2;
            started = true;
            continue;
        }
        if ch == '"' {
            quoted = !quoted;
            started = true;
            index += 1;
            continue;
        }
        if ch == '%' && next == Some('%') {
            current.push('%');
            index += 2;
            started = true;
            continue;
        }
        if !quoted && is_js_space(ch) {
            if started {
                out.push(std::mem::take(&mut current));
                started = false;
            }
            index += 1;
            continue;
        }
        current.push(ch);
        started = true;
        index += 1;
    }
    if started {
        out.push(current);
    }
    out
}

fn directory_of(platform: &Platform, path: &str) -> String {
    let separator = platform.separator();
    match path.rfind(separator) {
        None | Some(0) => path.to_string(),
        Some(cut) => path[..cut].to_string(),
    }
}

/// The recorded executable, checked against the filesystem rather than against a fresh resolution.
///
/// This is the whole of rule 2 in practice: the path in a registration is derived, and the OS does
/// not tell you when it stops resolving. See the module header for what moves it.
fn moved_exe_warnings<H: AutostartHost>(
    host: &H,
    registered: Option<&RegisteredCommand>,
) -> Vec<String> {
    let Some(registered) = registered else {
        return Vec::new();
    };
    if host.file_exists(&registered.exe) {
        return Vec::new();
    }
    vec![format!(
        "the registered executable {} no longer exists — an upgrade may have replaced it; run \
         `cadre daemon enable` again to re-record it",
        registered.exe
    )]
}

// ---------------------------------------------------------------------------- Windows: schtasks

async fn query_windows_task<H: AutostartHost>(host: &H, resolved: &Resolved) -> AutostartState {
    let base = AutostartState {
        enabled: false,
        mechanism: Mechanism::Schtasks,
        identifier: resolved.identifier.clone(),
        supervision: supervision_for(Mechanism::Schtasks),
        artifact: Some(resolved.artifact.clone()),
        registered: None,
        active: None,
        linger: None,
        warnings: Vec::new(),
    };
    let result = host
        .exec(
            "schtasks",
            &["/Query", "/TN", &resolved.identifier, "/XML", "ONE"],
        )
        .await;
    if result.code != 0 {
        return base;
    }

    // schtasks may hand back UTF-16 that a utf8 decode renders with interleaved NULs; dropping them
    // makes the read-back parseable either way, and existence never depended on it.
    let xml = result.stdout.replace('\0', "");
    let registered = between(&xml, "<Command>", "</Command>").map(|command| RegisteredCommand {
        // `js_trim`, not `str::trim`: `String.prototype.trim` strips a BOM and does not strip
        // U+0085, and this string came out of a UTF-16 pipe that may carry one.
        exe: js_trim(&unxml(command)).to_string(),
        args: parse_windows_args(&unxml(
            between(&xml, "<Arguments>", "</Arguments>").unwrap_or(""),
        )),
    });

    let settings = between(&xml, "<Settings>", "</Settings>").unwrap_or("");
    let disabled = all_between(settings, "<Enabled>", "</Enabled>")
        .into_iter()
        .any(|value| js_trim(value) == "false");
    if disabled {
        return AutostartState {
            registered,
            warnings: vec![format!(
                "the scheduled task {} exists but is disabled — re-enable it in Task Scheduler, or \
                 run `cadre daemon enable` again",
                resolved.identifier
            )],
            ..base
        };
    }
    AutostartState {
        enabled: true,
        warnings: moved_exe_warnings(host, registered.as_ref()),
        registered,
        ..base
    }
}

async fn enable_windows<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
    options: &AutostartOptions,
) -> Result<AutostartState, Failure> {
    let xml = windows_task_xml(&spec_for(host, resolved, options)?);
    let directory = directory_of(&Platform::Windows, &resolved.artifact);
    host.ensure_dir(&directory)
        .map_err(|err| io_failed("creating", &directory, &err))?;
    // UTF-16LE with a BOM, which is what `schtasks /Create /XML` reads.
    host.write_file(
        &resolved.artifact,
        &format!("\u{feff}{xml}"),
        Encoding::Utf16Le,
    )
    .map_err(|err| io_failed("writing", &resolved.artifact, &err))?;
    // `/F` is the whole idempotency story: it overwrites an existing task instead of failing, so
    // enabling twice cannot produce two entries.
    let created = host
        .exec(
            "schtasks",
            &[
                "/Create",
                "/TN",
                &resolved.identifier,
                "/XML",
                &resolved.artifact,
                "/F",
            ],
        )
        .await;
    if created.code != 0 {
        return Err(failed(
            &format!("schtasks /Create {}", resolved.identifier),
            &created,
        ));
    }
    Ok(query_windows_task(host, resolved).await)
}

async fn disable_windows<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
) -> Result<AutostartState, Failure> {
    let before = query_windows_task(host, resolved).await;
    if before.enabled || !before.warnings.is_empty() {
        let deleted = host
            .exec("schtasks", &["/Delete", "/TN", &resolved.identifier, "/F"])
            .await;
        // A task that vanished between the query and the delete is still the outcome we wanted.
        if deleted.code != 0 && query_windows_task(host, resolved).await.enabled {
            return Err(failed(
                &format!("schtasks /Delete {}", resolved.identifier),
                &deleted,
            ));
        }
    }
    host.remove_file(&resolved.artifact)
        .map_err(|err| io_failed("removing", &resolved.artifact, &err))?;
    Ok(AutostartState {
        warnings: Vec::new(),
        ..query_windows_task(host, resolved).await
    })
}

// ---------------------------------------------------------------------------- macOS: launchd

async fn query_launch_agent<H: AutostartHost>(host: &H, resolved: &Resolved) -> AutostartState {
    let plist = host.read_file(&resolved.artifact);
    let state = AutostartState {
        enabled: plist.is_some(),
        mechanism: Mechanism::Launchd,
        identifier: resolved.identifier.clone(),
        supervision: supervision_for(Mechanism::Launchd),
        artifact: Some(resolved.artifact.clone()),
        registered: None,
        active: None,
        linger: None,
        warnings: Vec::new(),
    };
    let Some(plist) = plist else { return state };

    let program_arguments = program_arguments_array(&plist).unwrap_or("");
    let words: Vec<String> = all_between(program_arguments, "<string>", "</string>")
        .into_iter()
        .map(unxml)
        .collect();
    let registered = words.split_first().map(|(exe, args)| RegisteredCommand {
        exe: exe.clone(),
        args: args.to_vec(),
    });
    let printed = host
        .exec(
            "launchctl",
            &[
                "print",
                &format!("gui/{}/{}", host.uid(), resolved.identifier),
            ],
        )
        .await;
    AutostartState {
        active: Some(printed.code == 0),
        warnings: moved_exe_warnings(host, registered.as_ref()),
        registered,
        ..state
    }
}

/// `/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/`, by hand: the whitespace between
/// the key and the array is the only thing allowed between them.
///
/// Every occurrence of the key is tried, not only the first, because that is what a regex engine
/// does — a `ProgramArguments` key that is *not* followed by an array does not stop the search.
fn program_arguments_array(plist: &str) -> Option<&str> {
    const KEY: &str = "<key>ProgramArguments</key>";
    let mut rest = plist;
    while let Some(at) = rest.find(KEY) {
        let after = &rest[at + KEY.len()..];
        if let Some(body) = after
            .trim_start_matches(is_js_space)
            .strip_prefix("<array>")
        {
            if let Some(end) = body.find("</array>") {
                return Some(&body[..end]);
            }
        }
        rest = after;
    }
    None
}

async fn enable_launch_agent<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
    options: &AutostartOptions,
) -> Result<AutostartState, Failure> {
    let plist = launch_agent_plist(&spec_for(host, resolved, options)?);
    let directory = directory_of(&Platform::MacOs, &resolved.artifact);
    host.ensure_dir(&directory)
        .map_err(|err| io_failed("creating", &directory, &err))?;
    let logs = Platform::MacOs.join(&[&resolved.state_dir, "logs"]);
    host.ensure_dir(&logs)
        .map_err(|err| io_failed("creating", &logs, &err))?;
    host.write_file(&resolved.artifact, &plist, Encoding::Utf8)
        .map_err(|err| io_failed("writing", &resolved.artifact, &err))?;
    // bootout first: bootstrapping a label that is already loaded fails, and re-enabling after an
    // upgrade must replace the loaded agent rather than error. A bootout of nothing is a no-op.
    host.exec(
        "launchctl",
        &[
            "bootout",
            &format!("gui/{}/{}", host.uid(), resolved.identifier),
        ],
    )
    .await;
    let bootstrapped = host
        .exec(
            "launchctl",
            &[
                "bootstrap",
                &format!("gui/{}", host.uid()),
                &resolved.artifact,
            ],
        )
        .await;
    let state = query_launch_agent(host, resolved).await;
    if bootstrapped.code != 0 {
        // The plist is in place, so the agent loads at the next login even if loading it now failed.
        let detail = if bootstrapped.stderr.is_empty() {
            bootstrapped.stdout.trim()
        } else {
            bootstrapped.stderr.trim()
        };
        let mut warnings = state.warnings.clone();
        warnings.push(format!(
            "the agent is registered for the next login but could not be loaded now ({detail}) — \
             `launchctl bootstrap gui/{} {}` reports why",
            host.uid(),
            resolved.artifact
        ));
        return Ok(AutostartState { warnings, ..state });
    }
    Ok(state)
}

async fn disable_launch_agent<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
) -> Result<AutostartState, Failure> {
    host.exec(
        "launchctl",
        &[
            "bootout",
            &format!("gui/{}/{}", host.uid(), resolved.identifier),
        ],
    )
    .await;
    // The plist *is* the registration here, so a removal that failed and was reported as success
    // would leave an agent that runs at the next login under the words "auto-start disabled".
    host.remove_file(&resolved.artifact)
        .map_err(|err| io_failed("removing", &resolved.artifact, &err))?;
    Ok(AutostartState {
        warnings: Vec::new(),
        ..query_launch_agent(host, resolved).await
    })
}

// ---------------------------------------------------------------------- Linux: systemd --user

fn unit_name(identifier: &str) -> String {
    if identifier.ends_with(".service") {
        identifier.to_string()
    } else {
        format!("{identifier}.service")
    }
}

async fn linger_enabled<H: AutostartHost>(host: &H) -> bool {
    let shown = host
        .exec("loginctl", &["show-user", host.user(), "--property=Linger"])
        .await;
    shown.code == 0 && shown.stdout.to_lowercase().contains("linger=yes")
}

fn linger_warning(user: &str) -> String {
    format!(
        "user lingering is off, so systemd stops the unit when your last login session ends and \
         nothing runs it at boot — run `loginctl enable-linger {user}`"
    )
}

async fn query_systemd_unit<H: AutostartHost>(host: &H, resolved: &Resolved) -> AutostartState {
    let unit = unit_name(&resolved.identifier);
    let contents = host.read_file(&resolved.artifact);
    let state = AutostartState {
        enabled: false,
        mechanism: Mechanism::Systemd,
        identifier: resolved.identifier.clone(),
        supervision: supervision_for(Mechanism::Systemd),
        artifact: Some(resolved.artifact.clone()),
        registered: None,
        active: None,
        linger: None,
        warnings: Vec::new(),
    };
    // Both halves are required: a unit file with no `default.target.wants` link never starts, and a
    // dangling link with no unit file cannot start either. Either one alone is not "enabled".
    let is_enabled = host
        .exec("systemctl", &["--user", "is-enabled", &unit])
        .await;
    let Some(contents) = contents else {
        return state;
    };
    if is_enabled.code != 0 {
        return state;
    }

    let exec = contents
        .lines()
        .find_map(|line| line.strip_prefix("ExecStart="))
        .unwrap_or("");
    let words = parse_systemd_exec(exec);
    let registered = words.split_first().map(|(exe, args)| RegisteredCommand {
        exe: exe.clone(),
        args: args.to_vec(),
    });
    let linger = linger_enabled(host).await;
    let mut warnings = if linger {
        Vec::new()
    } else {
        vec![linger_warning(host.user())]
    };
    warnings.extend(moved_exe_warnings(host, registered.as_ref()));
    AutostartState {
        enabled: true,
        active: Some(true),
        linger: Some(linger),
        registered,
        warnings,
        ..state
    }
}

async fn enable_systemd_unit<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
    options: &AutostartOptions,
) -> Result<AutostartState, Failure> {
    let unit = systemd_unit(&spec_for(host, resolved, options)?);
    let directory = directory_of(&Platform::Linux, &resolved.artifact);
    host.ensure_dir(&directory)
        .map_err(|err| io_failed("creating", &directory, &err))?;
    host.write_file(&resolved.artifact, &unit, Encoding::Utf8)
        .map_err(|err| io_failed("writing", &resolved.artifact, &err))?;
    let reloaded = host.exec("systemctl", &["--user", "daemon-reload"]).await;
    if reloaded.code != 0 {
        return Err(failed("systemctl --user daemon-reload", &reloaded));
    }
    // `enable` is idempotent in systemd itself: the symlink is rewritten, not duplicated.
    let name = unit_name(&resolved.identifier);
    let enabled = host.exec("systemctl", &["--user", "enable", &name]).await;
    if enabled.code != 0 {
        return Err(failed(&format!("systemctl --user enable {name}"), &enabled));
    }
    // Without this the unit is torn down with the last session, which is exactly the failure login
    // auto-start is meant to fix — so it is attempted every time, and its failure is a loud warning,
    // not silence. Self-lingering needs no root (polkit's set-self-linger); a failure here is
    // usually a headless session with no active seat.
    if !linger_enabled(host).await {
        host.exec("loginctl", &["enable-linger", host.user()]).await;
    }
    Ok(query_systemd_unit(host, resolved).await)
}

async fn disable_systemd_unit<H: AutostartHost>(
    host: &H,
    resolved: &Resolved,
) -> Result<AutostartState, Failure> {
    host.exec(
        "systemctl",
        &["--user", "disable", &unit_name(&resolved.identifier)],
    )
    .await;
    host.remove_file(&resolved.artifact)
        .map_err(|err| io_failed("removing", &resolved.artifact, &err))?;
    host.exec("systemctl", &["--user", "daemon-reload"]).await;
    // Lingering is deliberately left alone: it is a property of the user account, and other user
    // units may depend on it. Turning it off here would break them.
    Ok(AutostartState {
        warnings: Vec::new(),
        ..query_systemd_unit(host, resolved).await
    })
}

// ---------------------------------------------------------------------------- the three verbs

/// Read-only. Safe to call on every `status`, and never claims more than the mechanism reports.
pub async fn autostart_state<H: AutostartHost>(
    host: &H,
    options: &AutostartOptions,
) -> AutostartState {
    let resolved = resolve(host, options);
    match resolved.mechanism {
        Mechanism::Schtasks => query_windows_task(host, &resolved).await,
        Mechanism::Launchd => query_launch_agent(host, &resolved).await,
        Mechanism::Systemd => query_systemd_unit(host, &resolved).await,
        Mechanism::Unsupported => AutostartState {
            enabled: false,
            mechanism: Mechanism::Unsupported,
            identifier: resolved.identifier,
            supervision: Supervision::None,
            artifact: None,
            registered: None,
            active: None,
            linger: None,
            warnings: vec![format!(
                "login auto-start is not implemented for {}",
                host.platform()
            )],
        },
    }
}

/// Refuse a value that cannot survive the file it is about to be written into.
///
/// Every mechanism here embeds paths into a *text* format with structure of its own, and each has
/// a character that ends a record early:
///
/// - A systemd unit is **line-based**. A newline inside `ExecStart=` ends the directive whatever
///   the quoting says, and the next line is read as a new one — `ExecStart=`, `Environment=`,
///   anything. `WorkingDirectory=` and `Environment=` take the path with no quoting at all, so
///   there the newline is the whole exploit. A path is allowed to contain one on Linux, and
///   `--state-dir` is caller-supplied, so this is reachable rather than theoretical.
/// - The Task Scheduler XML and the launchd plist are XML 1.0, which cannot represent C0 control
///   characters at all — a task carrying one is rejected by the parser, so the failure lands at
///   *logon* rather than here, which is the worst place for it. XML also normalises a literal
///   carriage return to a newline, so a `\r` in a path silently registers a different path.
///
/// Rejected rather than escaped, deliberately. systemd's C-style escapes would cover `ExecStart=`
/// and not the bare directives; XML character references would cover the plist and not the unit.
/// A path containing a control character is pathological, and a registration that silently runs
/// something adjacent to what the user asked for is worse than one that refuses and says why.
fn reject_untypable(field: &str, value: &str) -> Result<(), Failure> {
    let Some(bad) = value
        .chars()
        .find(|ch| ch.is_control() || matches!(ch, '\u{fffe}' | '\u{ffff}'))
    else {
        return Ok(());
    };
    Err(control_failure(
        "autostart-unwritable-path",
        format!(
            "the {field} contains U+{:04X}, which cannot be written into a login auto-start entry",
            bad as u32
        ),
        "Auto-start entries are XML or line-based unit files; a control character in a path ends the record early. Move the state directory somewhere without one.",
    ))
}

pub async fn enable_autostart<H: AutostartHost>(
    host: &H,
    options: &AutostartOptions,
) -> Result<AutostartState, Failure> {
    let resolved = resolve(host, options);
    // Before anything is written, and before the mechanism is dispatched on: the check is about
    // what every artifact format shares, not about one of them.
    reject_untypable("state directory", &resolved.state_dir)?;
    reject_untypable("identifier", &resolved.identifier)?;
    reject_untypable(
        "executable path",
        &crate::exe::current_exe()?.to_string_lossy(),
    )?;
    match resolved.mechanism {
        Mechanism::Schtasks => enable_windows(host, &resolved, options).await,
        Mechanism::Launchd => enable_launch_agent(host, &resolved, options).await,
        Mechanism::Systemd => enable_systemd_unit(host, &resolved, options).await,
        Mechanism::Unsupported => Err(unsupported(host.platform(), resolved.mechanism)),
    }
}

/// Disabling something that was never enabled succeeds, quietly, on every platform.
pub async fn disable_autostart<H: AutostartHost>(
    host: &H,
    options: &AutostartOptions,
) -> Result<AutostartState, Failure> {
    let resolved = resolve(host, options);
    match resolved.mechanism {
        Mechanism::Schtasks => disable_windows(host, &resolved).await,
        Mechanism::Launchd => disable_launch_agent(host, &resolved).await,
        Mechanism::Systemd => disable_systemd_unit(host, &resolved).await,
        Mechanism::Unsupported => Ok(autostart_state(host, options).await),
    }
}

// ---------------------------------------------------------------------------- the verb surface

#[derive(Debug, Args)]
pub struct EnableArgs {
    #[arg(long)]
    pub port: Option<u16>,
    /// Register a daemon that does not adopt conversations started outside CADRE.
    #[arg(long = "no-mirror")]
    pub no_mirror: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<std::path::PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct DisableArgs {
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<std::path::PathBuf>,
    #[arg(long)]
    pub json: bool,
}

fn options_from(
    state_dir: Option<&std::path::PathBuf>,
    port: Option<u16>,
    mirror: Option<bool>,
) -> AutostartOptions {
    AutostartOptions {
        state_dir: state_dir.map(|dir| dir.to_string_lossy().into_owned()),
        port,
        mirror,
        identifier: None,
    }
}

pub async fn run_enable(args: &EnableArgs) -> u8 {
    let host = RealHost::detect();
    let options = options_from(
        args.state_dir.as_ref(),
        args.port,
        args.no_mirror.then_some(false),
    );
    match enable_autostart(&host, &options).await {
        Ok(state) => {
            emit(&state, args.json, Verb::Enable);
            EXIT_OK
        }
        Err(failure) => crate::cli::report_failure(&failure, args.json),
    }
}

pub async fn run_disable(args: &DisableArgs) -> u8 {
    let host = RealHost::detect();
    let options = options_from(args.state_dir.as_ref(), None, None);
    match disable_autostart(&host, &options).await {
        Ok(state) => {
            emit(&state, args.json, Verb::Disable);
            EXIT_OK
        }
        Err(failure) => crate::cli::report_failure(&failure, args.json),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verb {
    Enable,
    Disable,
}

fn emit(state: &AutostartState, json: bool, verb: Verb) {
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(state)
                .unwrap_or_else(|err| format!("{{\"error\":\"{err}\"}}"))
        );
        return;
    }
    for line in format_autostart(state, verb) {
        println!("{line}");
    }
}

/// One line for `status`, so a caller can see login auto-start without a second command.
#[must_use]
pub fn format_autostart_line(state: &AutostartState) -> Vec<String> {
    let detail = if state.enabled {
        format!(
            "enabled ({} {}) — {}",
            state.mechanism.copy(),
            state.identifier,
            state.supervision.copy()
        )
    } else if state.mechanism == Mechanism::Unsupported {
        "unavailable on this platform".to_string()
    } else {
        "disabled — `cadre daemon enable` starts the daemon at logon".to_string()
    };
    let mut lines = vec![format!("  autostart  {detail}")];
    lines.extend(
        state
            .warnings
            .iter()
            .map(|warning| format!("  warning    {warning}")),
    );
    lines
}

#[must_use]
pub fn format_autostart(state: &AutostartState, verb: Verb) -> Vec<String> {
    let mut lines = Vec::new();
    if verb == Verb::Disable {
        lines.push(format!(
            "login auto-start disabled ({} {} removed)",
            state.mechanism.copy(),
            state.identifier
        ));
        lines.push(
            "a daemon that is already running keeps running; `cadre daemon stop` stops it"
                .to_string(),
        );
        lines.extend(
            state
                .warnings
                .iter()
                .map(|warning| format!("warning: {warning}")),
        );
        return lines;
    }
    lines.push(format!(
        "login auto-start enabled ({} {})",
        state.mechanism.copy(),
        state.identifier
    ));
    if let Some(artifact) = &state.artifact {
        lines.push(format!("  defined by {artifact}"));
    }
    if let Some(registered) = &state.registered {
        lines.push(format!(
            "  runs       {}",
            std::iter::once(registered.exe.clone())
                .chain(registered.args.iter().cloned())
                .collect::<Vec<_>>()
                .join(" ")
        ));
    }
    lines.push(format!("  restarts   {}", state.supervision.copy()));
    if let Some(linger) = state.linger {
        lines.push(format!(
            "  lingering  {}",
            if linger { "on" } else { "off" }
        ));
    }
    lines.extend(
        state
            .warnings
            .iter()
            .map(|warning| format!("warning: {warning}")),
    );
    lines
}

#[cfg(test)]
pub(crate) mod tests;
