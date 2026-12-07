//! The daemon lifecycle verbs — a port of `daemon-control/control.ts` (§7.4, §7.5, §7.9).
//!
//! Two invariants live here rather than in any caller, because a caller is exactly what cannot be
//! trusted with them:
//!
//! 1. **Adopt, never kill what you did not start.** [`stop_daemon`] refuses — *without sending
//!    `daemon.shutdown`* — for any daemon [`can_stop_daemon`] rejects. The CLI opts out explicitly
//!    ([`StopGate::unrestricted`]), because that is a user standing in a terminal issuing an order.
//! 2. **Never start over the top of a port we do not understand.** A listener that fails the
//!    `daemon.info` handshake is a conflict to report, never a port to rebind (§7.7).
//!
//! There is **no restart supervision** (§7.8, D6). Nothing here watches a daemon; a daemon that
//! dies stays dead until someone starts one. That is a stated cost, not an oversight.
//!
//! # What `engine.ts` did and this does not
//!
//! The TypeScript's start path is *probe → classify → **resolve a Node interpreter** → clear the
//! stale report → spawn*, and the third step is 379 lines that locate a `node`, check its version,
//! and cache the answer so a version manager switching Node does not silently break autostart. A
//! static binary is its own runtime: the step is deleted, not translated, and what replaces it is
//! [`crate::exe::current_exe`] — one line, re-resolved every time, for the reasons that module
//! documents.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use cadre_daemon_support::liveness::{DefaultProcessProbe, ProcessProbe};
use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, DaemonInfoResult, DaemonInfoResultStartedBy,
    DaemonShutdownCmd,
};
use cadre_transport::{TransportClient, TransportClientOptions};
use cadred::lock::LockRecord;

use crate::errors::{DaemonControlErrorKind, DaemonErrorKind, Failure, PortConflict};
use crate::probe::{
    parse_daemon_url, probe_daemon, tcp_accepting, ProbeOptions, ProbeResult, Skew,
    DEFAULT_DAEMON_PORT,
};

pub const DEFAULT_START_WAIT_MS: u64 = 15_000;
pub const DEFAULT_STOP_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_LOG_LINES: i64 = 200;
const POLL_INTERVAL_MS: u64 = 250;
const SHUTDOWN_ACK_TIMEOUT_MS: u64 = 2_000;
/// How long a `SIGTERM` is given before `SIGKILL` on Unix (§7.5).
const SIGKILL_GRACE_MS: u64 = 3_000;
/// Initial backoff step before polling a newly spawned daemon; doubles up to `poll_interval_ms`.
const INITIAL_START_POLL_MS: u64 = 25;

/// Whose boot this is, as far as the stop gate is concerned.
#[derive(Clone, Debug)]
pub struct DaemonOrigin {
    pub started_by: DaemonInfoResultStartedBy,
    pub nonce: String,
}

#[derive(Clone, Debug, Default)]
pub struct StopGate {
    /// The nonces of daemons *this session* started. A nonce is minted per boot, so matching one is
    /// proof of authorship that a pid cannot give (§7.3, §7.6). `None` means "ask the process-wide
    /// record", which is what a long-lived host accumulates across a probe/poll cycle.
    pub observed_nonces: Option<Vec<String>>,
    /// `cadre daemon stop` — a user in a terminal, deliberately unrestricted (§7.5).
    pub unrestricted: bool,
}

/// Nonces this process has seen a daemon start with.
///
/// A short-lived CLI invocation collects at most one. It is process-global for the same reason the
/// TypeScript's `startedHere` is a module-level `Set`: the record has to outlive the call that made
/// it, or a start followed by a stop in one process would fail its own gate.
fn started_here() -> &'static Mutex<HashSet<String>> {
    static STARTED_HERE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    STARTED_HERE.get_or_init(|| Mutex::new(HashSet::new()))
}

/// §7.5, and D3's teeth: an adopted daemon is never stoppable, whoever asks.
#[must_use]
pub fn can_stop_daemon(origin: &DaemonOrigin, gate: &StopGate) -> bool {
    if gate.unrestricted {
        return true;
    }
    // `login` would also fail the nonce check below, but for the wrong reason. It is refused
    // because an OS supervisor puts it straight back, so offering Stop promises something that will
    // not hold; `cadre daemon disable` is the action that does.
    if matches!(
        origin.started_by,
        DaemonInfoResultStartedBy::Foreground | DaemonInfoResultStartedBy::Login
    ) {
        return false;
    }
    match &gate.observed_nonces {
        Some(observed) => observed.contains(&origin.nonce),
        None => started_here()
            .lock()
            .expect("started-here")
            .contains(&origin.nonce),
    }
}

fn not_stoppable(origin: &DaemonOrigin, pid: i64) -> Failure {
    let message = match origin.started_by {
        DaemonInfoResultStartedBy::Foreground => format!(
            "this daemon was started from a terminal (`cadre up`, pid {pid}) — stop it there"
        ),
        DaemonInfoResultStartedBy::Login => format!(
            "this daemon (pid {pid}) starts at login and is supervised — run `cadre daemon disable` to stop it coming back"
        ),
        _ => format!("this daemon (pid {pid}) was started by another session — stop it there"),
    };
    Failure::control(
        DaemonControlErrorKind::NotStoppable,
        message,
        "Only the session that started a daemon may stop it. `cadre daemon stop` in a terminal is unrestricted.",
    )
}

/// D1: one daemon, one URL. `port` is a shorthand for a loopback URL.
#[derive(Clone, Debug, Default)]
pub struct DaemonTarget {
    pub state_dir: Option<PathBuf>,
    pub url: Option<String>,
    pub port: Option<u16>,
}

#[derive(Clone, Debug)]
pub struct ResolvedTarget {
    pub state_dir: PathBuf,
    pub url: String,
    pub port: u16,
}

/// # Errors
///
/// An explicit `url` that cannot be parsed.
pub fn resolve_target(target: &DaemonTarget) -> Result<ResolvedTarget, String> {
    let state_dir = target
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    if let Some(url) = &target.url {
        let (_, port) = parse_daemon_url(url)?;
        return Ok(ResolvedTarget {
            state_dir,
            url: url.clone(),
            port,
        });
    }
    let port = target.port.unwrap_or(DEFAULT_DAEMON_PORT);
    Ok(ResolvedTarget {
        state_dir,
        url: format!("ws://127.0.0.1:{port}"),
        port,
    })
}

/// The caller named a daemon **by its state directory** — `--state-dir` and neither `--port` nor
/// `--url` — and so means *the daemon that state directory's `daemon.lock` records*, not whatever
/// happens to answer on the default port (issue #994 §1).
fn names_a_state_dir(target: &DaemonTarget) -> bool {
    target.state_dir.is_some() && target.port.is_none() && target.url.is_none()
}

/// The port a state-directory-named target means: the one its `daemon.lock` records.
///
/// Unchanged for any target that is not [`names_a_state_dir`], and for a lock that has not bound a
/// port yet (`0`), which the caller has to treat as "nothing to probe" rather than as the default
/// port. Used by `stop`, and by `restart`, which brings the replacement up where the daemon it
/// replaces was. `start` keeps the default port on purpose: any lock it could find belongs to a
/// daemon that is not running, and a dead daemon's port is history, not a choice anyone made for
/// the next boot.
#[must_use]
pub fn target_from_lock(target: &DaemonTarget, lock: Option<&LockRecord>) -> DaemonTarget {
    match lock {
        Some(record) if names_a_state_dir(target) && record.port != 0 => DaemonTarget {
            port: Some(record.port),
            ..target.clone()
        },
        _ => target.clone(),
    }
}

/// The §7.9 `--json` payload. `state` is the discriminant, exactly as the TypeScript union is.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum DaemonStatus {
    Running {
        url: String,
        info: Box<DaemonInfoResult>,
        /// Whether **this** caller may stop it (§7.5). Computed here so no caller has to.
        #[serde(rename = "canStop")]
        can_stop: bool,
        #[serde(rename = "nonceMatchesLock")]
        nonce_matches_lock: bool,
        /// From `daemon.lock`, when this machine holds it — the credential for stop/session
        /// commands.
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        skew: Option<Skew>,
    },
    Starting {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        pid: Option<u32>,
    },
    Stopped {
        url: String,
        #[serde(rename = "canStart")]
        can_start: bool,
        /// `daemon.lock` is still on disk and its pid is gone: the last daemon here **died** rather
        /// than being stopped, because a clean stop removes the lock (#1368). The app restarts an
        /// engine only on this, so a deliberate `cadre daemon stop` stays stopped.
        #[serde(
            rename = "uncleanExit",
            default,
            skip_serializing_if = "std::ops::Not::not"
        )]
        unclean_exit: bool,
    },
    Failed {
        url: String,
        kind: DaemonErrorKind,
        reason: String,
        hint: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        conflict: Option<PortConflict>,
        #[serde(rename = "logTail", skip_serializing_if = "Option::is_none")]
        log_tail: Option<Vec<String>>,
    },
}

impl DaemonStatus {
    #[must_use]
    pub fn url(&self) -> &str {
        match self {
            Self::Running { url, .. }
            | Self::Starting { url, .. }
            | Self::Stopped { url, .. }
            | Self::Failed { url, .. } => url,
        }
    }

    /// The `--json` failure shape for a `failed` status, so `status` and a thrown start error
    /// report identically (§7.9).
    #[must_use]
    pub fn as_failure(&self) -> Option<Failure> {
        match self {
            Self::Failed {
                kind,
                reason,
                hint,
                conflict,
                log_tail,
                ..
            } => {
                let mut failure = Failure::start(*kind, reason.clone());
                failure.hint = hint.clone();
                failure.conflict = conflict.clone();
                failure.log_tail = log_tail.clone();
                Some(failure)
            }
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct StatusOptions {
    pub target: DaemonTarget,
    pub gate: StopGate,
    pub tcp_timeout_ms: Option<u64>,
    pub info_timeout_ms: Option<u64>,
    /// Shell out for the offending pid/process name on a port conflict (§7.7). Default `true`.
    pub resolve_conflict: Option<bool>,
}

/// The §7.2 probe, plus the two things only the local machine can add: the token and `canStop`.
///
/// # Errors
///
/// The target URL could not be parsed.
pub async fn daemon_status(options: &StatusOptions) -> Result<DaemonStatus, Failure> {
    let target = resolve_target(&options.target).map_err(Failure::unknown)?;
    let lock = cadred::lock::read_lock_record(&target.state_dir);
    let probe = probe_daemon(&ProbeOptions {
        url: Some(target.url.clone()),
        token: lock.as_ref().map(|record| record.token.clone()),
        expected_nonce: lock.as_ref().map(|record| record.nonce.clone()),
        expected_protocol_version: None,
        tcp_timeout_ms: options.tcp_timeout_ms,
        info_timeout_ms: options.info_timeout_ms,
        resolve_conflict: options.resolve_conflict.unwrap_or(true),
        lock_holder: lock.as_ref().map(|record| crate::probe::LockHolder {
            pid: i64::from(record.pid),
            port: record.port,
            alive: pid_alive(i64::from(record.pid)),
        }),
    })
    .await
    .map_err(Failure::unknown)?;

    Ok(match probe {
        ProbeResult::Stopped { url } => DaemonStatus::Stopped {
            url,
            can_start: true,
            // Read again *after* the probe: a daemon that stopped cleanly while the probe ran has
            // removed its lock since the read above, and must not read as a death (review).
            unclean_exit: cadred::lock::read_lock_record(&target.state_dir).is_some_and(|record| {
                !pid_alive(i64::from(record.pid))
                    && stopping_pid(&target.state_dir) != Some(i64::from(record.pid))
            }),
        },
        ProbeResult::Failed {
            url,
            kind,
            reason,
            hint,
            conflict,
        } => DaemonStatus::Failed {
            url,
            kind,
            reason,
            hint,
            conflict,
            log_tail: None,
        },
        ProbeResult::Running {
            url,
            info,
            nonce_matches_lock,
            skew,
        } => DaemonStatus::Running {
            can_stop: can_stop_daemon(
                &DaemonOrigin {
                    started_by: info.started_by,
                    nonce: info.nonce.clone(),
                },
                &options.gate,
            ),
            // Only meaningful when the lock describes *this* daemon; otherwise it is another
            // boot's secret.
            token: lock
                .as_ref()
                .filter(|record| record.nonce == info.nonce)
                .map(|record| record.token.clone()),
            url,
            nonce_matches_lock,
            info,
            skew,
        },
    })
}

#[derive(Clone, Debug, Default)]
pub struct StartOptions {
    pub target: DaemonTarget,
    pub mirror: Option<bool>,
    pub started_by: Option<DaemonInfoResultStartedBy>,
    /// §7.4: how long to wait for the probe to report `running` before returning `starting`.
    pub wait_ms: Option<u64>,
    pub poll_interval_ms: Option<u64>,
    pub info_timeout_ms: Option<u64>,
}

#[derive(Debug)]
pub struct StartResult {
    pub status: DaemonStatus,
    /// The detached child's pid. Not authoritative — `daemon.info.pid` is (§7.2).
    pub pid: Option<u32>,
}

/// §7.4. A short-lived attached process detach-spawns the daemon and returns as soon as the probe
/// reports `running`, or `wait_ms` elapses.
///
/// Ordering matters and is deliberate: probe → classify → resolve this executable → clear the stale
/// report → spawn. Everything that can be known without starting a process is decided first, so
/// `already-running` and `port-in-use` never leave a child behind.
///
/// # Errors
///
/// A daemon is already running, the port is held by something else, this executable cannot name
/// itself, the OS refused the spawn, or the child died on the way up.
pub async fn start_daemon_detached(options: &StartOptions) -> Result<StartResult, Failure> {
    let target = resolve_target(&options.target).map_err(Failure::unknown)?;
    cadred::paths::ensure_state_dir(&target.state_dir).map_err(|err| {
        Failure::start(
            DaemonErrorKind::ConfigUnreadable,
            format!(
                "the state directory {} could not be created: {err}",
                target.state_dir.display()
            ),
        )
    })?;

    let before = daemon_status(&StatusOptions {
        target: options.target.clone(),
        info_timeout_ms: options.info_timeout_ms,
        ..Default::default()
    })
    .await?;
    if let DaemonStatus::Running { info, .. } = &before {
        return Err(Failure::start(
            DaemonErrorKind::AlreadyRunning,
            format!(
                "a CADRE daemon is already running (pid {}, port {})",
                info.pid, info.port
            ),
        ));
    }
    if let Some(failure) = before.as_failure() {
        return Err(failure);
    }

    // Throws before anything is spawned, exactly where `resolveEngineCommand` used to.
    let exe = crate::exe::current_exe()?;

    // A report from an earlier failure must never be mistaken for this attempt's (§8.4).
    crate::error_file::clear_daemon_error_file(&target.state_dir);

    let mut child = spawn_detached(&exe, options, &target)?;
    let pid = Some(child.id());

    let deadline =
        Instant::now() + Duration::from_millis(options.wait_ms.unwrap_or(DEFAULT_START_WAIT_MS));
    let interval = Duration::from_millis(options.poll_interval_ms.unwrap_or(POLL_INTERVAL_MS));
    let mut backoff = Duration::from_millis(INITIAL_START_POLL_MS).min(interval);
    // Give the freshly spawned process a brief moment to bind its listener or exit immediately
    // without forcing a flat 500 ms floor on fast local startups.
    tokio::time::sleep(backoff).await;
    loop {
        let status = poll(options, false).await?;
        if let DaemonStatus::Running { .. } = status {
            return Ok(settle(status, pid));
        }
        if let Some(exit) = exited(&mut child) {
            return Err(diagnose_dead_child(&target.state_dir, exit));
        }
        if Instant::now() >= deadline {
            // One last look, with the offender resolved. A port that accepts but does not speak
            // CADRE is a real failure (§7.7), not "still starting" — reporting `starting` there
            // would hide it.
            let final_status = poll(options, true).await?;
            if let DaemonStatus::Running { .. } = final_status {
                return Ok(settle(final_status, pid));
            }
            if let Some(exit) = exited(&mut child) {
                return Err(diagnose_dead_child(&target.state_dir, exit));
            }
            if let Some(failure) = final_status.as_failure() {
                return Err(failure);
            }
            return Ok(StartResult {
                status: DaemonStatus::Starting {
                    url: target.url,
                    pid,
                },
                pid,
            });
        }
        backoff = (backoff.saturating_mul(2)).min(interval);
        tokio::time::sleep(backoff).await;
    }
}

async fn poll(options: &StartOptions, resolve_conflict: bool) -> Result<DaemonStatus, Failure> {
    daemon_status(&StatusOptions {
        target: options.target.clone(),
        // The default gate deliberately, so a daemon that is not ours is not silently made
        // stoppable.
        gate: StopGate {
            observed_nonces: Some(Vec::new()),
            unrestricted: false,
        },
        resolve_conflict: Some(resolve_conflict),
        info_timeout_ms: options.info_timeout_ms,
        tcp_timeout_ms: None,
    })
    .await
}

/// Whatever answered may not be *our* child: another starter can win the URL between the preflight
/// probe and the first poll. Only a daemon whose `daemon.info.pid` is the process we spawned is
/// recorded as started here, because that record is what later makes Stop legal (§7.5). Anything
/// else is an adopted daemon and keeps the gate's answer.
fn settle(status: DaemonStatus, child_pid: Option<u32>) -> StartResult {
    let DaemonStatus::Running {
        url,
        info,
        can_stop,
        nonce_matches_lock,
        token,
        skew,
    } = status
    else {
        return StartResult {
            status,
            pid: child_pid,
        };
    };
    let ours = child_pid.is_some_and(|pid| i64::from(pid) == info.pid);
    if ours {
        started_here()
            .lock()
            .expect("started-here")
            .insert(info.nonce.clone());
    }
    StartResult {
        status: DaemonStatus::Running {
            url,
            info,
            can_stop: can_stop || ours,
            nonce_matches_lock,
            token,
            skew,
        },
        pid: child_pid,
    }
}

/// Detached spawn (§7.4, D5). The daemon **must** outlive the process that started it, so:
///
/// - **Windows** `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`, which is what
///   Node's `detached: true` + `windowsHide: true` sets. Not `CREATE_NEW_CONSOLE`: detached and
///   hidden gives a windowless, console-free child with no flash.
///
///   **Plus `CREATE_BREAKAWAY_FROM_JOB`, without which the other three do not deliver D3.** Those
///   flags detach a *console*; none of them removes the child from the parent's **job object**, and
///   job membership is inherited. A job carrying `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` terminates
///   every process in it when its last handle closes - so a daemon spawned from a GUI that lives in
///   such a job dies when the GUI exits, detached or not, and reparenting does not save it because
///   the job is not the parent. That is the shape of "the daemon stops when the app is closed", and
///   nothing above prevents it. Node's `detached: true` does not set this flag either, so inheriting
///   its flag list is what left the gap.
///
///   Breakaway is refused when the job lacks `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, and the spawn then
///   fails outright rather than falling back - so this is attempted first and retried without it, in
///   that order. Retrying is not a formality: the flag is useless in a job that permits nothing, and
///   a daemon inside a restrictive job is still better than no daemon at all.
/// - **Unix** `process_group(0)`, which is the safe half of Node's `setsid()`. The difference is
///   real and worth naming: a new *process group* stops the terminal's `SIGINT`/`SIGQUIT` reaching
///   the daemon, and a new *session* would additionally detach the controlling terminal. `setsid`
///   is only reachable through `pre_exec`, which is `unsafe` and runs between fork and exec in a
///   process that must not allocate; the residual gap is a `SIGHUP` sent explicitly to every
///   process of the session, which is not what a closing terminal does (it signals the foreground
///   group).
/// - **stdio null**, mandatory. Inheriting the parent's stdio makes the daemon's writes fail once
///   the parent's console is gone. This is the whole reason the daemon writes its own log file.
///
/// There is deliberately **no parent-liveness watchdog**. Under D3 the daemon outliving its parent
/// is the requirement, so any such mechanism would be a bug.
///
/// # The Windows handle leak this had, measured
///
/// `Stdio::null()` on all three streams is **not** enough on Windows. `CreateProcessW` is called
/// with `bInheritHandles: TRUE`, which hands the child *every* handle marked inheritable — and a
/// `cadre` that was itself spawned with a captured stdout holds that pipe's write end as an
/// inheritable handle. The detached daemon therefore inherited it and never closed it, so the pipe
/// never reached EOF and the **caller blocked forever**.
///
/// That is not a test artifact. `packages/client/src-tauri/src/exec.rs` runs this exact command
/// with `.stdout(Stdio::piped())` and reads it to completion, so the desktop app's Start button
/// would have hung on a daemon that had already come up. Measured before the fix: a captured
/// `cadre daemon start` returned after 25 s only because the shell timed out, and returned
/// **instantly** the moment the daemon was killed by hand — which is what identified the holder.
///
/// [`without_inheritable_stdio`] is the fix: clear `HANDLE_FLAG_INHERIT` on this process's three
/// standard handles across the spawn, and restore it after. Nothing else this process owns is
/// inheritable — Rust's `std` opens files and sockets non-inheritable — so the three are the whole
/// exposure.
fn spawn_detached(
    exe: &Path,
    options: &StartOptions,
    target: &ResolvedTarget,
) -> Result<std::process::Child, Failure> {
    let mut command = cadre_process::command(exe);
    command.arg("up");
    command.args(["--port", &target.port.to_string()]);
    // Always passed, never left to the environment: the child is detached and inherits whatever
    // `CADRE_CONFIG_DIR` this shell happened to export, so a `--state-dir` honoured here and
    // dropped there would start a daemon on a different state directory than the one just probed.
    command.arg("--state-dir");
    command.arg(&target.state_dir);
    if options.mirror == Some(false) {
        command.arg("--no-mirror");
    }
    command.env(
        "CADRE_STARTED_BY",
        started_by_label(options.started_by.unwrap_or(DaemonInfoResultStartedBy::Cli)),
    );
    // The state dir, so a relative path never means the caller's cwd.
    command.current_dir(&target.state_dir);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(WINDOWS_DETACHED_FLAGS | CREATE_BREAKAWAY_FROM_JOB);
        match without_inheritable_stdio(|| command.spawn()) {
            Ok(child) => return Ok(child),
            // **Only the job's refusal is retried.** A job without `BREAKAWAY_OK` rejects the flag
            // with `ERROR_ACCESS_DENIED`, and a daemon confined to that job beats no daemon. Any
            // other failure is retried by nobody: dropping it would silently downgrade a spawn that
            // could have broken away - losing D3 for a reason unrelated to jobs - and would report
            // the second error for a first-attempt problem.
            Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
                command.creation_flags(WINDOWS_DETACHED_FLAGS);
            }
            Err(err) => {
                return Err(Failure::start(
                    DaemonErrorKind::EngineMissing,
                    format!("could not run the daemon ({}): {err}", exe.display()),
                ))
            }
        }
    }
    without_inheritable_stdio(|| command.spawn()).map_err(|err| {
        Failure::start(
            DaemonErrorKind::EngineMissing,
            format!("could not run the daemon ({}): {err}", exe.display()),
        )
    })
}

/// The console-detaching half of the Windows flags: what Node's `detached` + `windowsHide` sets.
///
/// Separate from the breakaway bit because the two are tried in different combinations - see
/// [`spawn_detached`] - and a single constant would hide which one the retry drops.
#[cfg(windows)]
pub const WINDOWS_DETACHED_FLAGS: u32 = 0x0000_0008 | 0x0000_0200 | 0x0800_0000;

/// `CREATE_BREAKAWAY_FROM_JOB`: leave the parent's job object, so a job that kills its members on
/// close cannot take the daemon with it.
#[cfg(windows)]
pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// What a job lacking `JOB_OBJECT_LIMIT_BREAKAWAY_OK` answers the flag above with. The one failure
/// that means "retry without breakaway" rather than "this spawn is broken".
#[cfg(windows)]
const ERROR_ACCESS_DENIED: i32 = 5;

/// Run `spawn` with this process's standard handles temporarily marked non-inheritable.
///
/// See [`spawn_detached`] for what this prevents and how it was measured. On every other platform
/// it is the identity function: `fork`/`exec` closes nothing implicitly either, but Rust's `std`
/// sets `FD_CLOEXEC` on everything it opens *including* the pipes a parent gave it, so the
/// equivalent leak does not exist.
#[cfg(not(windows))]
fn without_inheritable_stdio<T>(spawn: impl FnOnce() -> std::io::Result<T>) -> std::io::Result<T> {
    spawn()
}

#[cfg(windows)]
fn without_inheritable_stdio<T>(spawn: impl FnOnce() -> std::io::Result<T>) -> std::io::Result<T> {
    use windows_sys::Win32::Foundation::{
        GetHandleInformation, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };

    /// `SetHandleInformation` on a handle this process already owns. The one `unsafe` in the crate.
    ///
    /// It is sound by inspection rather than by convention: `GetStdHandle` returns a borrowed
    /// handle owned by the process (it must not be closed, and is not), `SetHandleInformation`
    /// mutates only that handle's flags, and the failure mode of a bad handle is a `FALSE` return
    /// rather than undefined behaviour — which is why the result is *ignored* rather than
    /// unwrapped. A process whose stdout is closed (a service, a detached daemon starting another)
    /// has nothing to make non-inheritable and nothing to fix.
    #[allow(unsafe_code)]
    fn set_inherit(handle: HANDLE, inherit: bool) {
        if !usable(handle) {
            return;
        }
        // SAFETY: `handle` came from `GetStdHandle` moments ago and is owned by this process; the
        // call reads no memory through it and transfers no ownership.
        unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, u32::from(inherit));
        }
    }

    /// Read a handle's current `HANDLE_FLAG_INHERIT`, so the restore can put back what was
    /// actually there.
    ///
    /// Restoring by *setting* the bit unconditionally would hand a later child a handle this
    /// process was never given inheritably — the opposite of the leak this function exists to
    /// close, and a leak the caller would never think to look for. `GetHandleInformation` failing
    /// is reported as "was inheritable", which is the state the process was observably in when
    /// this ran, since the daemon inherited the pipe.
    #[allow(unsafe_code)]
    fn inheritable(handle: HANDLE) -> bool {
        if !usable(handle) {
            return false;
        }
        let mut flags: u32 = 0;
        // SAFETY: as `set_inherit`; `flags` is a live local for the duration of the call.
        let read = unsafe { GetHandleInformation(handle, &raw mut flags) };
        read == 0 || flags & HANDLE_FLAG_INHERIT != 0
    }

    /// `GetStdHandle` answers `NULL` for a stream this process does not have (a GUI subsystem
    /// process with no console) and `INVALID_HANDLE_VALUE` for an error. Neither names a handle,
    /// and passing them on merely returns `FALSE` — harmless, but then the read above cannot tell
    /// "not inheritable" from "no such handle", and the restore would invent a flag for a stream
    /// that does not exist.
    fn usable(handle: HANDLE) -> bool {
        !handle.is_null() && handle != INVALID_HANDLE_VALUE
    }

    /// Restores on the way out **however the scope ends**, including a panic in the spawn closure.
    /// Without this the flags stay cleared for the life of the process, and every later child --
    /// `taskkill` among them -- silently loses the stdio it is supposed to inherit. A leak that
    /// only appears after an unrelated panic is the kind nobody connects back to its cause.
    struct Restore([(HANDLE, bool); 3]);
    impl Drop for Restore {
        fn drop(&mut self) {
            for (handle, was) in self.0 {
                set_inherit(handle, was);
            }
        }
    }

    // One spawn at a time through this door. The three flags are process-*global*, so two threads
    // clearing and restoring around their own spawns would interleave into a child with the wrong
    // inheritance. This does not lock out `Command::spawn` elsewhere in the process -- nothing
    // else in this binary spawns while a daemon start is in flight -- so it is a bound on this
    // path rather than a guarantee about every child.
    static STDIO_FLAGS: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _serialised = STDIO_FLAGS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    #[allow(unsafe_code)]
    // SAFETY: `GetStdHandle` has no preconditions and returns a borrowed handle.
    let handles = unsafe {
        [
            GetStdHandle(STD_INPUT_HANDLE),
            GetStdHandle(STD_OUTPUT_HANDLE),
            GetStdHandle(STD_ERROR_HANDLE),
        ]
    };
    let restore = Restore(handles.map(|handle| (handle, inheritable(handle))));
    for handle in handles {
        set_inherit(handle, false);
    }
    let spawned = spawn();
    drop(restore);
    spawned
}

#[must_use]
pub fn started_by_label(started_by: DaemonInfoResultStartedBy) -> &'static str {
    match started_by {
        DaemonInfoResultStartedBy::App => "app",
        DaemonInfoResultStartedBy::Cli => "cli",
        DaemonInfoResultStartedBy::Foreground => "foreground",
        DaemonInfoResultStartedBy::Login => "login",
    }
}

/// `None` while the child is still running; `Some(description)` once it is not.
fn exited(child: &mut std::process::Child) -> Option<String> {
    match child.try_wait() {
        Ok(Some(status)) => Some(match status.code() {
            Some(code) => format!("exited (code {code})"),
            // Unix: killed by a signal, which `ExitStatus::code` reports as `None`.
            None => "exited (signal)".to_string(),
        }),
        Ok(None) => None,
        // The handle is unusable; treating that as "still running" would hang the poll loop until
        // its deadline rather than diagnosing, so it is reported as an exit of unknown shape.
        Err(_) => Some("exited".to_string()),
    }
}

/// §7.4, last bullet: a detached child that dies has no channel back, so the diagnosis is
/// `daemon.error.json` plus the log tail — nothing else exists.
fn diagnose_dead_child(state_dir: &Path, how: String) -> Failure {
    if let Some(report) = crate::error_file::read_daemon_error_file(state_dir) {
        // The report's `kind` is carried through **by name**, whether or not this build knows it —
        // the daemon that wrote it may be a newer image than the CLI reading it, and its diagnosis
        // is better than this one's fallback. `exitCode` is recomputed from the kind rather than
        // read from the record, which is what `diagnoseDeadChild` does (it drops the field).
        return Failure {
            exit_code: report.exit_code_for_kind(),
            kind: report.kind,
            message: report.message,
            hint: report.hint,
            conflict: None,
            log_tail: Some(report.log_tail),
        };
    }
    let (_, lines) = read_daemon_logs(state_dir, Some(20));
    Failure::start(
        DaemonErrorKind::CrashOnStart,
        format!("the daemon started and then {how}"),
    )
    .with_log_tail(lines)
}

#[derive(Clone, Debug, Default)]
pub struct StopOptions {
    pub target: DaemonTarget,
    /// §7.5: after this, the graceful path gives up and the force fallback runs.
    pub timeout_ms: Option<u64>,
    /// Skip the graceful path entirely.
    pub force: bool,
    pub gate: StopGate,
    pub info_timeout_ms: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StopMethod {
    Shutdown,
    Force,
    None,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct StopResult {
    pub stopped: bool,
    pub method: StopMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<i64>,
}

/// §7.5. `daemon.shutdown` rather than a signal, because it works identically on Windows and Unix,
/// reuses the transport we already have, and runs the real shutdown path rather than a truncated
/// one.
///
/// The gate is checked **before** anything is sent, and again for the socket-unreachable fallback
/// (which reads the origin from `daemon.lock`, since there is no `daemon.info` to read it from).
///
/// # Errors
///
/// The port is held by something that is not a daemon, or this caller may not stop the one that is.
pub async fn stop_daemon(options: &StopOptions) -> Result<StopResult, Failure> {
    let state_dir = resolve_target(&options.target)
        .map_err(Failure::unknown)?
        .state_dir;
    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_STOP_TIMEOUT_MS);
    let lock = cadred::lock::read_lock_record(&state_dir);
    // `--state-dir` alone names the daemon in that lock (issue #994 §1). Probing the default port
    // instead stopped *another* state directory's daemon — the one on 7878 — and reported success.
    let scoped = names_a_state_dir(&options.target);
    if scoped
        && !lock
            .as_ref()
            .is_some_and(|record| pid_alive(i64::from(record.pid)))
    {
        // No lock, or a lock whose process is gone: this state directory's daemon is not running.
        // Whatever answers on the default port — or on the port a dead daemon used to hold — is
        // somebody else's, which is exactly what must not be stopped here.
        return Ok(not_running());
    }
    let probe_target = target_from_lock(&options.target, lock.as_ref());
    let target = resolve_target(&probe_target).map_err(Failure::unknown)?;
    // A lock that has not bound a port yet has nothing to probe — the default port is not where it
    // is — so only the pid fallback below applies.
    let unbound = scoped && lock.as_ref().is_some_and(|record| record.port == 0);
    // Conflict resolution costs a subprocess, but only on the branch that is already an error — and
    // "port 7914 is in use by pid 135164 (node)" is the whole value of that branch (§7.7).
    let status = if unbound {
        DaemonStatus::Stopped {
            url: target.url.clone(),
            can_start: false,
            unclean_exit: false,
        }
    } else {
        daemon_status(&StatusOptions {
            target: probe_target.clone(),
            gate: options.gate.clone(),
            info_timeout_ms: options.info_timeout_ms,
            ..Default::default()
        })
        .await?
    };

    // A CADRE daemon that holds its port and has stopped answering (#1368). It cannot be asked to
    // shut down, so it is ended, and `daemon.log` says who ended it and why: the daemon itself has
    // no chance to (#1369).
    if let DaemonStatus::Failed {
        kind: DaemonErrorKind::Unresponsive,
        conflict: Some(owner),
        ..
    } = &status
    {
        // Gated on the lock's origin when the lock names this pid; otherwise there is no origin to
        // read, and only an unrestricted caller (`cadre daemon stop`, the app) may proceed.
        let origin = lock
            .as_ref()
            .filter(|record| i64::from(record.pid) == owner.pid)
            .map(|record| DaemonOrigin {
                started_by: record.started_by,
                nonce: record.nonce.clone(),
            });
        let permitted = match &origin {
            Some(origin) => can_stop_daemon(origin, &options.gate),
            None => options.gate.unrestricted,
        };
        // Killed only when the OS itself named a cadre binary on the port. A lock-only
        // identification could be a reused pid, and ending a stranger is not ours to do (§7.7).
        if !crate::probe::is_cadre_process_name(&owner.process_name) {
            return Err(status.as_failure().expect("a failed status is a failure"));
        }
        if !permitted {
            return Err(origin.map_or_else(
                || status.as_failure().expect("a failed status is a failure"),
                |origin| not_stoppable(&origin, owner.pid),
            ));
        }
        log_forced_stop(
            &state_dir,
            owner.pid,
            "it holds its port but did not answer daemon.info",
        );
        let killed_lock = mark_deliberate_stop(&state_dir, owner.pid);
        force_kill(&state_dir, owner.pid).await;
        release_killed_lock(&state_dir, owner.pid, killed_lock.as_deref()).await;
        return Ok(StopResult {
            stopped: true,
            method: StopMethod::Force,
            reason: Some("unresponsive".to_string()),
            pid: Some(owner.pid),
        });
    }

    // Something that is not a CADRE daemon holds the port. Killing it is not ours to do (§7.7).
    if let Some(failure) = status.as_failure() {
        return Err(failure);
    }

    if let DaemonStatus::Running {
        info,
        nonce_matches_lock: false,
        ..
    } = &status
    {
        if scoped {
            // The lock's port is held by a different boot than the one the lock records — its pid
            // is alive but is not the daemon answering there (a recycled pid, typically). Not the
            // daemon the caller named, so not ours to stop.
            return Err(foreign_daemon_on_lock_port(
                &state_dir,
                target.port,
                info.pid,
            ));
        }
    }

    if let DaemonStatus::Running { info, token, .. } = &status {
        let origin = DaemonOrigin {
            started_by: info.started_by,
            nonce: info.nonce.clone(),
        };
        if !can_stop_daemon(&origin, &options.gate) {
            return Err(not_stoppable(&origin, info.pid));
        }
        let (host, port) = parse_daemon_url(&target.url).map_err(Failure::unknown)?;
        if !options.force {
            // The token travels with the nonce of the boot it belongs to, so the shutdown connection
            // re-proves the listener rather than trusting the probe a moment ago (#995 §1).
            let credentials = token
                .clone()
                .map(|token| cadre_transport::LoopbackCredentials {
                    token,
                    boot_nonce: Some(info.nonce.clone()),
                });
            request_shutdown(&target.url, credentials.as_ref()).await;
            if wait_for_port_free(&host, port, timeout_ms).await {
                return Ok(StopResult {
                    stopped: true,
                    method: StopMethod::Shutdown,
                    reason: None,
                    pid: Some(info.pid),
                });
            }
        }
        log_forced_stop(
            &state_dir,
            info.pid,
            if options.force {
                "--force was given"
            } else {
                "it did not exit within the stop timeout after daemon.shutdown"
            },
        );
        let killed_lock = mark_deliberate_stop(&state_dir, info.pid);
        force_kill(&state_dir, info.pid).await;
        release_killed_lock(&state_dir, info.pid, killed_lock.as_deref()).await;
        return Ok(StopResult {
            stopped: true,
            method: StopMethod::Force,
            reason: None,
            pid: Some(info.pid),
        });
    }

    // Not answering. The fallback exists for exactly one case: the socket is unreachable but the
    // pid recorded in the lock is alive (§7.5).
    if let Some(record) = lock {
        let pid = i64::from(record.pid);
        if pid_alive(pid) {
            let origin = DaemonOrigin {
                started_by: record.started_by,
                nonce: record.nonce.clone(),
            };
            if !can_stop_daemon(&origin, &options.gate) {
                return Err(not_stoppable(&origin, pid));
            }
            log_forced_stop(
                &state_dir,
                pid,
                "its socket is unreachable but its process is alive",
            );
            let killed_lock = mark_deliberate_stop(&state_dir, pid);
            force_kill(&state_dir, pid).await;
            release_killed_lock(&state_dir, pid, killed_lock.as_deref()).await;
            return Ok(StopResult {
                stopped: true,
                method: StopMethod::Force,
                reason: None,
                pid: Some(pid),
            });
        }
    }

    Ok(not_running())
}

fn not_running() -> StopResult {
    StopResult {
        stopped: false,
        method: StopMethod::None,
        reason: Some("not-running".to_string()),
        pid: None,
    }
}

fn foreign_daemon_on_lock_port(state_dir: &Path, port: u16, pid: i64) -> Failure {
    Failure::control(
        DaemonControlErrorKind::NotRunning,
        format!(
            "the daemon on port {port} (pid {pid}) is not the one recorded in {}; not stopping it",
            cadred::paths::lock_path(state_dir).display()
        ),
        format!(
            "That state directory's daemon is no longer running. Pass `--port {port}` to stop the \
             daemon that is."
        ),
    )
}

/// Record a forced stop in the daemon's own log, **before** the kill (#1369).
///
/// A killed process writes nothing, so without this the log of a daemon ended by `daemon stop`'s
/// fallback stops mid-sentence, and the next reader cannot tell that from a crash. Best-effort, like
/// every write to that file: a log that cannot be opened must not stop the stop.
fn log_forced_stop(state_dir: &Path, pid: i64, why: &str) {
    write_control_log(
        state_dir,
        crate::log_sink::LogLevel::Warn,
        &format!("force-stopping the daemon (pid {pid}) from `cadre daemon stop`: {why}"),
    );
}

/// One line in the daemon's log, written from the CLI. Best-effort, like every write to that file.
fn write_control_log(state_dir: &Path, level: crate::log_sink::LogLevel, message: &str) {
    // Not mirrored to the console: `daemon stop --json` owns stdout, and the result says it forced.
    if let Ok(mut sink) = crate::log_sink::FileLogSink::open_at(
        cadred::paths::log_path(state_dir),
        crate::log_sink::DEFAULT_MAX_BYTES,
        crate::log_sink::DEFAULT_GENERATIONS,
        false,
    ) {
        sink.write(level, "cadre-control", message);
    }
}

/// The marker a forced stop writes **before** it kills (review of #1368): `<state>/daemon.stopping`.
fn stopping_path(state_dir: &Path) -> PathBuf {
    state_dir.join("daemon.stopping")
}

/// The pid a forced stop is ending, if one is in progress or left its marker.
fn stopping_pid(state_dir: &Path) -> Option<i64> {
    std::fs::read_to_string(stopping_path(state_dir))
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// Say that the coming kill is deliberate, and return the nonce of the lock it will orphan.
///
/// A forced stop is still a stop the user asked for. Between the kill and [`release_killed_lock`]
/// a status poll would otherwise see a lock whose pid is dead and report `uncleanExit`, and an app
/// watching the daemon would restart what a terminal just ended. The marker names the pid, so a
/// later death of a *different* daemon is still reported. Best-effort: without it the window is
/// only as wide as the kill.
fn mark_deliberate_stop(state_dir: &Path, pid: i64) -> Option<String> {
    let _ = std::fs::write(stopping_path(state_dir), pid.to_string());
    cadred::lock::read_lock_record(state_dir)
        .filter(|record| i64::from(record.pid) == pid)
        .map(|record| record.nonce)
}

/// Remove the lock a daemon this stop just killed left behind, then the marker.
///
/// Only the lock **this kill orphaned**: its nonce is compared again immediately before the
/// unlink, so a successor that has since taken the directory keeps its lock. What remains is the
/// read-then-unlink window, the same check-then-act `cadred::lock` documents for reaping (residual
/// hole 2), and it needs a start racing a stop within the same instant.
async fn release_killed_lock(state_dir: &Path, pid: i64, nonce: Option<&str>) {
    // A killed process can still read as alive until it is reaped, so give it a moment.
    let deadline = Instant::now() + Duration::from_millis(KILLED_LOCK_WAIT_MS);
    while pid_alive(pid) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if !pid_alive(pid) {
        if let (Some(nonce), Some(record)) = (nonce, cadred::lock::read_lock_record(state_dir)) {
            if record.nonce == nonce {
                let _ = std::fs::remove_file(cadred::paths::lock_path(state_dir));
            }
        }
        // Left in place while the pid lives on, so it keeps reading as deliberate.
        let _ = std::fs::remove_file(stopping_path(state_dir));
    }
}

/// How long [`release_killed_lock`] waits for a killed daemon to be gone.
const KILLED_LOCK_WAIT_MS: u64 = 3_000;

/// Best-effort: the ack is a courtesy, and the port going quiet is the actual proof.
async fn request_shutdown(url: &str, credentials: Option<&cadre_transport::LoopbackCredentials>) {
    let client = TransportClient::new(
        url.to_string(),
        TransportClientOptions {
            connect_timeout_ms: SHUTDOWN_ACK_TIMEOUT_MS,
        },
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
    let _subscription = client.on_event(std::sync::Arc::new(move |event: &DaemonEvent| {
        if let DaemonEvent::DaemonShutdownAck(ack) = event {
            if let Some(tx) = tx.lock().expect("ack channel").take() {
                let _ = tx.send(ack.accepted);
            }
        }
    }));
    let _acked = tokio::time::timeout(Duration::from_millis(SHUTDOWN_ACK_TIMEOUT_MS), async {
        client.connect().await.ok()?;
        let hello = ClientHello {
            name: "cadre-control".into(),
            protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                cadre_protocol::plugin_roster::all_contribution_kinds(),
            ),
            token: None,
            r#type: ClientHello::TYPE.to_string(),
            user_id: "cadre-control".into(),
        };
        match credentials {
            // A listener that cannot prove it is the daemon gets neither the token nor the
            // shutdown; the caller's port-free wait then falls through to its forced path.
            Some(credentials) => {
                cadre_transport::present_loopback_token(
                    &client,
                    url,
                    credentials,
                    hello,
                    SHUTDOWN_ACK_TIMEOUT_MS,
                )
                .await
                .ok()?;
            }
            None => client.send(&ClientCommand::ClientHello(hello)),
        }
        client.send(&ClientCommand::DaemonShutdownCmd(DaemonShutdownCmd {
            r#type: DaemonShutdownCmd::TYPE.to_string(),
        }));
        rx.await.ok()
    })
    .await;
    client.close().await;
}

async fn wait_for_port_free(host: &str, port: u16, timeout_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if !tcp_accepting(host, port, 300).await {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// §7.5's fallback.
///
/// Windows has no `SIGTERM` to send a detached process without `GenerateConsoleCtrlEvent`
/// gymnastics against a console the daemon does not have, so it is `taskkill /T /F`; Unix gets
/// `SIGTERM` and then `SIGKILL`.
///
/// Both are subprocesses rather than syscalls, and on Unix that is a deliberate trade:
/// `libc::kill` would need a `libc` dependency this workspace does not otherwise carry and an
/// `unsafe` block in a crate tree that forbids them. `cadre_daemon_support`'s `ProcessProbe` cannot
/// serve either — its `request_stop` **refuses on Windows on purpose**, because there is no
/// graceful stop there and killing an *agent CLI* mid-write truncates a transcript. That reasoning
/// does not transfer: the target here is a daemon that has already been asked to leave and did not,
/// and `taskkill` is the documented §7.5 fallback for exactly it.
async fn force_kill(state_dir: &Path, pid: i64) {
    if pid <= 0 {
        return;
    }
    if cfg!(windows) {
        let _ = run_quiet(
            state_dir,
            "taskkill",
            &["/PID".into(), pid.to_string(), "/T".into(), "/F".into()],
        )
        .await;
        return;
    }
    if run_quiet(state_dir, "kill", &["-TERM".into(), pid.to_string()])
        .await
        .is_none()
    {
        return;
    }
    let deadline = Instant::now() + Duration::from_millis(SIGKILL_GRACE_MS);
    while Instant::now() < deadline {
        if !pid_alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Exited between the check and the signal is fine; `kill` simply reports no such process.
    let _ = run_quiet(state_dir, "kill", &["-KILL".into(), pid.to_string()]).await;
}

/// `Some(())` when the command ran and succeeded.
///
/// **Nothing the child prints reaches this process's stdout** (#1546). `daemon stop --json` owns
/// stdout, and an inherited one let `taskkill`'s `SUCCESS: The process with PID … has been
/// terminated.` land ahead of the JSON, so the desktop app and every script reading the result
/// failed to parse it on exactly the forced path. Both streams are captured instead, and whatever
/// the child said goes into `daemon.log` beside the forced-stop line that explains it.
async fn run_quiet(state_dir: &Path, program: &str, args: &[String]) -> Option<()> {
    let mut command = cadre_process::tokio_command(program);
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // CREATE_NO_WINDOW, so a force-kill never flashes a console at the user.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::time::timeout(Duration::from_secs(10), command.kill_on_drop(true).output())
        .await
        .ok()?
        .ok()?;
    let said = child_output_line(program, &output.stdout, &output.stderr);
    if let Some(line) = said {
        write_control_log(state_dir, crate::log_sink::LogLevel::Info, &line);
    }
    output.status.success().then_some(())
}

/// What a helper printed, as one log line naming it, or `None` when it printed nothing.
fn child_output_line(program: &str, stdout: &[u8], stderr: &[u8]) -> Option<String> {
    let text = [stdout, stderr]
        .iter()
        .map(|bytes| String::from_utf8_lossy(bytes).trim().to_string())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    (!text.is_empty()).then(|| format!("`{program}` said: {text}"))
}

fn pid_alive(pid: i64) -> bool {
    DefaultProcessProbe::new().is_alive(pid)
}

#[derive(Clone, Debug, Default)]
pub struct RestartOptions {
    pub start: StartOptions,
    pub timeout_ms: Option<u64>,
    pub gate: StopGate,
    pub force: bool,
}

/// §7.5: stop → wait for the old daemon's **process** to exit and its port to stop accepting →
/// start. Mainly for the version-skew case.
///
/// `--state-dir` alone restarts the daemon that state directory's lock records, on the port it
/// recorded (issue #994 §1) — the stop half resolves the same way, see [`stop_daemon`].
///
/// # Errors
///
/// Whatever the stop or the start reports. A stop that finds nothing running is **not** an error:
/// `cadre daemon restart` on a stopped machine starts one.
pub async fn restart_daemon(options: &RestartOptions) -> Result<StartResult, Failure> {
    restart_with(
        options,
        /*
          **Each half boxed onto the heap.** The CLI polls this on its main thread, whose stack is
          1 MiB on Windows, and by 0.2.24 a debug build overflowed it in the poll chain under the
          unboxed halves ("thread 'main' has overflowed its stack", the Windows nightly's
          `restart_*` cases), while `daemon start` and `daemon stop` alone still fitted. Boxing
          took restart's own future from 13,568 bytes to 760 and the poll chain under 1 MiB
          (reproduced and fixed on macOS with `ulimit -s 1024`). The size test below pins it.
        */
        |stop| async move { Box::pin(stop_daemon(&stop)).await },
        |start| async move { Box::pin(start_daemon_detached(&start)).await },
    )
    .await
}

/// [`restart_daemon`] with its two halves supplied, so the ordering between them is testable
/// without a daemon that is slow to exit on demand.
async fn restart_with<Stop, StopFut, Start, StartFut>(
    options: &RestartOptions,
    stop: Stop,
    start: Start,
) -> Result<StartResult, Failure>
where
    Stop: FnOnce(StopOptions) -> StopFut,
    StopFut: std::future::Future<Output = Result<StopResult, Failure>>,
    Start: FnOnce(StartOptions) -> StartFut,
    StartFut: std::future::Future<Output = Result<StartResult, Failure>>,
{
    let state_dir = resolve_target(&options.start.target)
        .map_err(Failure::unknown)?
        .state_dir;
    // Read before the stop, which is what removes it.
    let lock = cadred::lock::read_lock_record(&state_dir);
    let start_target = target_from_lock(&options.start.target, lock.as_ref());
    let target = resolve_target(&start_target).map_err(Failure::unknown)?;
    let (host, port) = parse_daemon_url(&target.url).map_err(Failure::unknown)?;
    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_STOP_TIMEOUT_MS);
    let stopped = stop(StopOptions {
        // The caller's own target, not `start_target`: an explicit port would switch off the
        // stop's check that the daemon on that port is the one the lock records.
        target: options.start.target.clone(),
        timeout_ms: options.timeout_ms,
        force: options.force,
        gate: options.gate.clone(),
        info_timeout_ms: options.start.info_timeout_ms,
    })
    .await?;
    // **The process, not only the port** (issue #994 §2). A daemon that has stopped answering is not
    // yet a daemon that has exited: it can still hold the socket, and the lock, while it shuts
    // down, so a start fired the moment the port goes quiet met its own predecessor and reported
    // "port … is in use by pid … (cadre), which is not a CADRE daemon". Seen in the macOS nightly.
    //
    // Bounded, and **never** followed by a kill. A number is all that identifies the old process
    // here, and once it has exited that number can belong to anything — so a pid still alive at the
    // deadline is either a daemon wedged in shutdown or a recycled pid, and only the first would be
    // ours to kill. The start below diagnoses a wedged predecessor on its own (its port or its lock
    // is still held), which is the honest answer; killing a stranger is not.
    if let Some(pid) = stopped.pid {
        wait_for_exit(pid, timeout_ms).await;
    }
    wait_for_port_free(&host, port, timeout_ms).await;
    start(StartOptions {
        target: start_target,
        ..options.start.clone()
    })
    .await
}

/// Whether `pid` exited within `timeout_ms`.
async fn wait_for_exit(pid: i64, timeout_ms: u64) -> bool {
    if pid <= 0 {
        return true;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if !pid_alive(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// §8.3. An absent log is empty, not an error: a daemon that never started has nothing to say.
///
/// `lines: Some(n <= 0)` means "no backlog", which is useful with `--follow`.
#[must_use]
pub fn read_daemon_logs(state_dir: &Path, lines: Option<i64>) -> (PathBuf, Vec<String>) {
    let file = cadred::paths::log_path(state_dir);
    let Ok(text) = std::fs::read_to_string(&file) else {
        return (file, Vec::new());
    };
    let all: Vec<String> = text
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    let Some(limit) = lines else {
        return (file, all);
    };
    if limit <= 0 {
        return (file, Vec::new());
    }
    let skip = all
        .len()
        .saturating_sub(usize::try_from(limit).unwrap_or(usize::MAX));
    (file, all[skip..].to_vec())
}

/// `--follow`. Emits whole lines only, which the §8.2 line format makes safe. A file that shrinks
/// has been rotated (§8.1), so the offset resets. Never returns; the caller races it against a
/// shutdown signal.
///
/// **Polling only.** The TypeScript watches *and* polls, and says why: `fs.watch` misses appends on
/// some network and container filesystems, so the poll is the half that has to be right. Adding a
/// `notify` dependency to make the common case 500 ms livelier is not worth a second code path in a
/// tail.
pub async fn follow_daemon_logs(state_dir: &Path, mut on_line: impl FnMut(&str)) -> ! {
    use std::io::{Read as _, Seek as _, SeekFrom};

    let file = cadred::paths::log_path(state_dir);
    let size_of = |path: &Path| std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut offset = size_of(&file);
    let mut pending = String::new();
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let size = size_of(&file);
        if size < offset {
            offset = 0;
            pending.clear();
        }
        if size == offset {
            continue;
        }
        let Ok(mut handle) = std::fs::File::open(&file) else {
            continue;
        };
        if handle.seek(SeekFrom::Start(offset)).is_err() {
            continue;
        }
        let mut chunk = String::new();
        // Lossy rather than strict: a record split across the read boundary is UTF-8 that is merely
        // incomplete, and refusing the whole read would stall the tail permanently.
        let mut bytes = Vec::new();
        if handle.take(size - offset).read_to_end(&mut bytes).is_err() {
            continue;
        }
        chunk.push_str(&String::from_utf8_lossy(&bytes));
        offset = size;
        pending.push_str(&chunk);
        let mut parts: Vec<&str> = pending.split('\n').collect();
        let tail = parts.pop().unwrap_or("").to_string();
        for line in parts {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if !line.is_empty() {
                on_line(line);
            }
        }
        pending = tail;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadre-cli-control-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn origin(started_by: DaemonInfoResultStartedBy, nonce: &str) -> DaemonOrigin {
        DaemonOrigin {
            started_by,
            nonce: nonce.to_string(),
        }
    }

    #[test]
    fn a_foreground_daemon_is_never_stoppable_by_the_gate_however_it_was_observed() {
        // §7.5: `cadre up` is a terminal a user is standing in. Refused even by a caller that
        // watched it start and therefore holds its nonce.
        let gate = StopGate {
            observed_nonces: Some(vec!["n".into()]),
            unrestricted: false,
        };
        assert!(!can_stop_daemon(
            &origin(DaemonInfoResultStartedBy::Foreground, "n"),
            &gate
        ));
    }

    #[test]
    fn a_login_daemon_is_refused_for_its_own_reason_rather_than_for_a_missing_nonce() {
        // The refusal has to survive holding the nonce, because the reason is supervision: an OS
        // supervisor puts the daemon straight back, so offering Stop promises what will not hold.
        let gate = StopGate {
            observed_nonces: Some(vec!["n".into()]),
            unrestricted: false,
        };
        assert!(!can_stop_daemon(
            &origin(DaemonInfoResultStartedBy::Login, "n"),
            &gate
        ));
        let failure = not_stoppable(&origin(DaemonInfoResultStartedBy::Login, "n"), 42);
        assert!(
            failure.message.contains("cadre daemon disable"),
            "{}",
            failure.message
        );
    }

    #[test]
    fn an_app_started_daemon_is_stoppable_only_by_a_caller_that_observed_its_nonce() {
        let mine = StopGate {
            observed_nonces: Some(vec!["mine".into()]),
            unrestricted: false,
        };
        assert!(can_stop_daemon(
            &origin(DaemonInfoResultStartedBy::App, "mine"),
            &mine
        ));
        assert!(!can_stop_daemon(
            &origin(DaemonInfoResultStartedBy::App, "theirs"),
            &mine
        ));
    }

    #[test]
    fn the_cli_is_unrestricted_because_a_terminal_order_is_explicit() {
        let cli = StopGate {
            observed_nonces: None,
            unrestricted: true,
        };
        for started_by in [
            DaemonInfoResultStartedBy::Foreground,
            DaemonInfoResultStartedBy::Login,
            DaemonInfoResultStartedBy::App,
            DaemonInfoResultStartedBy::Cli,
        ] {
            assert!(can_stop_daemon(&origin(started_by, "whatever"), &cli));
        }
    }

    #[test]
    fn a_port_is_a_shorthand_for_a_loopback_url_and_an_explicit_url_wins() {
        let by_port = resolve_target(&DaemonTarget {
            state_dir: Some(PathBuf::from("/s")),
            port: Some(7999),
            url: None,
        })
        .expect("resolve");
        assert_eq!(by_port.url, "ws://127.0.0.1:7999");
        assert_eq!(by_port.port, 7999);
        let by_url = resolve_target(&DaemonTarget {
            state_dir: Some(PathBuf::from("/s")),
            port: Some(7999),
            url: Some("ws://127.0.0.1:8123".into()),
        })
        .expect("resolve");
        assert_eq!(by_url.port, 8123);
    }

    #[test]
    fn the_last_n_lines_are_returned_and_zero_means_no_backlog() {
        let dir = temp_dir("logs");
        let file = cadred::paths::log_path(&dir);
        std::fs::create_dir_all(file.parent().expect("log dir")).expect("log dir");
        std::fs::write(&file, "a\nb\nc\n").expect("write");
        assert_eq!(
            read_daemon_logs(&dir, Some(2)).1,
            vec!["b".to_string(), "c".to_string()]
        );
        assert_eq!(read_daemon_logs(&dir, None).1.len(), 3);
        // `--lines 0` is "no backlog", useful with `--follow`. A naive `slice(-0)` would return
        // everything, which is the defect this asserts against.
        assert!(read_daemon_logs(&dir, Some(0)).1.is_empty());
        // More lines than exist is the whole file, not a panic.
        assert_eq!(read_daemon_logs(&dir, Some(99)).1.len(), 3);
    }

    #[test]
    fn an_absent_log_is_an_empty_tail_with_the_path_rather_than_a_failure() {
        let dir = temp_dir("nolog");
        let (file, lines) = read_daemon_logs(&dir, Some(10));
        assert_eq!(file, cadred::paths::log_path(&dir));
        assert!(lines.is_empty());
    }

    #[test]
    fn the_status_json_is_the_typescripts_shape() {
        // The desktop app parses this (`packages/client/src/daemon/status.ts`), so the
        // discriminant, the camelCase keys and the omission of absent optionals are contract.
        let stopped = serde_json::to_value(DaemonStatus::Stopped {
            url: "ws://x".into(),
            can_start: true,
            unclean_exit: false,
        })
        .expect("serialize");
        assert_eq!(stopped["state"], "stopped");
        assert_eq!(stopped["canStart"], true);
        let starting = serde_json::to_value(DaemonStatus::Starting {
            url: "ws://x".into(),
            pid: None,
        })
        .expect("serialize");
        assert_eq!(starting["state"], "starting");
        assert!(
            starting.get("pid").is_none(),
            "an unknown pid is absent, not null"
        );
        let failed = serde_json::to_value(DaemonStatus::Failed {
            url: "ws://x".into(),
            kind: DaemonErrorKind::PortInUse,
            reason: "held".into(),
            hint: "h".into(),
            conflict: None,
            log_tail: None,
        })
        .expect("serialize");
        assert_eq!(failed["state"], "failed");
        assert_eq!(failed["kind"], "port-in-use");
    }

    #[test]
    fn a_stop_result_serialises_with_the_method_the_gui_branches_on() {
        let json = serde_json::to_value(StopResult {
            stopped: false,
            method: StopMethod::None,
            reason: Some("not-running".into()),
            pid: None,
        })
        .expect("serialize");
        assert_eq!(json["stopped"], false);
        assert_eq!(json["method"], "none");
        assert_eq!(json["reason"], "not-running");
        assert!(json.get("pid").is_none());
    }

    /// #1546: `taskkill` prints `SUCCESS: …` on success, and `daemon stop --json` owns stdout. What
    /// a force-kill helper says has to be captured, not inherited, and it goes to `daemon.log`.
    #[tokio::test]
    async fn a_kill_helpers_output_goes_to_the_daemon_log_and_not_to_stdout() {
        let dir = temp_dir("helper-output");
        let marker = "helper-said-this-1546";
        let (program, args): (&str, Vec<String>) = if cfg!(windows) {
            ("cmd", vec!["/C".into(), "echo".into(), marker.into()])
        } else {
            ("echo", vec![marker.into()])
        };
        assert_eq!(run_quiet(&dir, program, &args).await, Some(()));
        let log = std::fs::read_to_string(cadred::paths::log_path(&dir)).unwrap_or_default();
        assert!(
            log.contains(&format!("`{program}` said: {marker}")),
            "the helper's output is not in daemon.log: {log:?}"
        );
    }

    #[test]
    fn a_helper_that_printed_nothing_logs_nothing() {
        assert_eq!(child_output_line("kill", b"", b" \n"), None);
        assert_eq!(
            child_output_line("taskkill", b"SUCCESS: done\r\n", b"warn\n").as_deref(),
            Some("`taskkill` said: SUCCESS: done\nwarn")
        );
    }

    #[tokio::test]
    async fn stopping_nothing_is_a_no_op_rather_than_an_error() {
        let dir = temp_dir("stop-nothing");
        let result = stop_daemon(&StopOptions {
            target: DaemonTarget {
                state_dir: Some(dir),
                port: Some(1),
                url: None,
            },
            gate: StopGate {
                observed_nonces: None,
                unrestricted: true,
            },
            ..Default::default()
        })
        .await
        .expect("a stop against nothing must succeed");
        assert!(!result.stopped);
        assert_eq!(result.method, StopMethod::None);
        assert_eq!(result.reason.as_deref(), Some("not-running"));
    }

    fn lock_on(port: u16) -> LockRecord {
        LockRecord {
            schema: cadred::lock::LOCK_SCHEMA,
            pid: 1,
            port,
            nonce: "n".into(),
            started_at: "2026-10-16T00:00:00.000Z".into(),
            started_by: DaemonInfoResultStartedBy::Cli,
            token: "t".into(),
        }
    }

    #[test]
    fn a_state_dir_alone_means_the_port_its_lock_records() {
        let by_dir = DaemonTarget {
            state_dir: Some(PathBuf::from("/s")),
            ..Default::default()
        };
        // Issue #994 §1: the default port is somebody else's daemon.
        assert_eq!(
            target_from_lock(&by_dir, Some(&lock_on(7993))).port,
            Some(7993)
        );
        // A lock that has not bound yet names no port, and neither does a missing one.
        assert_eq!(target_from_lock(&by_dir, Some(&lock_on(0))).port, None);
        assert_eq!(target_from_lock(&by_dir, None).port, None);
        // An explicit port or URL is an explicit choice and wins over the lock.
        let by_port = DaemonTarget {
            port: Some(8001),
            ..by_dir.clone()
        };
        assert_eq!(
            target_from_lock(&by_port, Some(&lock_on(7993))).port,
            Some(8001)
        );
        let by_url = DaemonTarget {
            url: Some("ws://127.0.0.1:8123".into()),
            ..by_dir.clone()
        };
        assert_eq!(target_from_lock(&by_url, Some(&lock_on(7993))).port, None);
        // No `--state-dir` at all keeps the historical default-port meaning.
        assert_eq!(
            target_from_lock(&DaemonTarget::default(), Some(&lock_on(7993))).port,
            None
        );
    }

    fn write_lock(dir: &Path, record: &LockRecord) {
        std::fs::create_dir_all(dir).expect("state dir");
        std::fs::write(
            cadred::paths::lock_path(dir),
            serde_json::to_string(record).expect("lock json"),
        )
        .expect("write lock");
    }

    /// #1368 review: a lock whose pid is dead reads as a death, unless a forced stop said it was
    /// ending that pid, in which case it is deliberate and the app must not restart it.
    #[tokio::test]
    async fn a_dead_lock_is_an_unclean_exit_unless_a_forced_stop_marked_it() {
        let dir = temp_dir("unclean-exit");
        // A port nothing listens on, from the shared allocator: a port bound to `127.0.0.1:0` and
        // released was in the ephemeral range, and in nightly run 40822461864 something was
        // accepting on it by the time the status probe dialled it (#1546).
        let port = cadre_test_ports::free_port();
        let mut record = lock_on(port);
        // pid 0 is never a live user process.
        record.pid = 0;
        write_lock(&dir, &record);
        let status = || async {
            daemon_status(&StatusOptions {
                target: DaemonTarget {
                    state_dir: Some(dir.clone()),
                    port: Some(port),
                    ..Default::default()
                },
                resolve_conflict: Some(false),
                ..Default::default()
            })
            .await
            .expect("status")
        };
        let unclean = |status: &DaemonStatus| match status {
            DaemonStatus::Stopped { unclean_exit, .. } => *unclean_exit,
            other => panic!("expected stopped, got {other:?}"),
        };
        assert!(
            unclean(&status().await),
            "a lock left by a dead pid is a death"
        );

        mark_deliberate_stop(&dir, 0);
        assert!(
            !unclean(&status().await),
            "a marked pid was stopped on purpose"
        );

        // The marker names one pid; another daemon's death is still a death.
        record.pid = 999_999_999;
        write_lock(&dir, &record);
        assert!(unclean(&status().await));

        // And with the lock removed, a stop is clean whatever the marker says.
        std::fs::remove_file(cadred::paths::lock_path(&dir)).expect("rm");
        assert!(!unclean(&status().await));
    }

    fn stopped_nothing() -> StopResult {
        StopResult {
            stopped: false,
            method: StopMethod::None,
            reason: Some("not-running".into()),
            pid: None,
        }
    }

    fn started() -> StartResult {
        StartResult {
            status: DaemonStatus::Stopped {
                url: "ws://x".into(),
                can_start: true,
                unclean_exit: false,
            },
            pid: None,
        }
    }

    /// Restart's two halves stay boxed (see [`restart_daemon`]). A **proxy**: the overflow itself is
    /// in the stack frames a debug build uses while polling the unboxed chain, which no unit test
    /// can measure, and the future's own size is only its visible symptom -- 760 bytes boxed against
    /// 13,568 unboxed when this was written. The behaviour is covered by the Windows nightly's
    /// `restart_*` cases in `tests/daemon_lifecycle.rs`, and reproduces on macOS under
    /// `ulimit -s 1024`.
    #[test]
    fn restarts_future_keeps_its_halves_off_the_stack() {
        let options = RestartOptions::default();
        let size = std::mem::size_of_val(&restart_daemon(&options));
        assert!(
            size < 4 * 1024,
            "restart's future is {size} bytes: is a half unboxed again?"
        );
    }

    #[tokio::test]
    async fn restart_by_state_dir_starts_on_the_port_its_lock_records() {
        let dir = temp_dir("restart-scoped");
        write_lock(&dir, &lock_on(7993));
        let options = RestartOptions {
            start: StartOptions {
                target: DaemonTarget {
                    state_dir: Some(dir.clone()),
                    ..Default::default()
                },
                ..Default::default()
            },
            timeout_ms: Some(1_000),
            ..Default::default()
        };
        let stop_target = Mutex::new(None);
        let start_target = Mutex::new(None);
        restart_with(
            &options,
            |stop| {
                *stop_target.lock().expect("stop") = Some(stop.target);
                async { Ok(stopped_nothing()) }
            },
            |start| {
                *start_target.lock().expect("start") = Some(start.target);
                async { Ok(started()) }
            },
        )
        .await
        .expect("restart");
        // The stop keeps the caller's target, so it can still refuse a foreign daemon on that port.
        assert_eq!(
            stop_target.lock().expect("stop").as_ref().map(|t| t.port),
            Some(None)
        );
        assert_eq!(
            start_target.lock().expect("start").as_ref().map(|t| t.port),
            Some(Some(7993))
        );
    }

    /// A process that lives until it is killed, standing in for a daemon that has stopped answering
    /// but not yet exited.
    fn lingering_process() -> std::process::Child {
        let mut command = if cfg!(windows) {
            let mut command = cadre_process::command("ping");
            command.args(["-n", "60", "127.0.0.1"]);
            command
        } else {
            let mut command = cadre_process::command("sleep");
            command.arg("60");
            command
        };
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn a lingering process")
    }

    #[tokio::test]
    async fn restart_waits_for_the_old_daemon_to_exit_not_only_for_its_port() {
        // Issue #994 §2. The port is free from the outset — nothing listens on port 1 — so the only
        // thing that can hold the start back is the old pid.
        let dir = temp_dir("restart-wait-pid");
        let mut old = lingering_process();
        let pid = i64::from(old.id());
        let reaper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            let _ = old.kill();
            // Reaped, so a Unix zombie does not read as alive.
            let _ = old.wait();
        });
        let options = RestartOptions {
            start: StartOptions {
                target: DaemonTarget {
                    state_dir: Some(dir),
                    port: Some(1),
                    url: None,
                },
                ..Default::default()
            },
            timeout_ms: Some(10_000),
            ..Default::default()
        };
        // Recorded at the moment the start runs: whether the old process was still alive then.
        let old_alive_at_start = Mutex::new(None);
        restart_with(
            &options,
            |_| async move {
                Ok(StopResult {
                    stopped: true,
                    method: StopMethod::Shutdown,
                    reason: None,
                    pid: Some(pid),
                })
            },
            |_| {
                *old_alive_at_start.lock().expect("start") = Some(pid_alive(pid));
                async { Ok(started()) }
            },
        )
        .await
        .expect("restart");
        reaper.join().expect("reaper");
        assert_eq!(
            *old_alive_at_start.lock().expect("start"),
            Some(false),
            "the new daemon was started while the old one's process was still alive"
        );
    }
}
