//! `defaultProcessProbe` — the four OS questions liveness needs answered about a pid.
//!
//! Every one of them is behind a trait because the TypeScript put them behind one: `liveness.test.ts`
//! drives all seven `stop` cases through a fake, and a port that reached for the OS directly would
//! have no way to run them.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::StopRefusal;

/// The OS questions [`super::ClaudeLiveness`] and [`super::CodexLiveness`] ask about a pid.
#[async_trait::async_trait]
pub trait ProcessProbe: Send + Sync {
    fn is_alive(&self, pid: i64) -> bool;
    /// Wall-clock ms of this machine's last boot, for the pid-reuse bound.
    fn booted_at_ms(&self) -> i64;
    /// An OS-comparable start token for `pid`, or `None` when it cannot be read.
    async fn start_token_of(&self, pid: i64) -> Option<String>;
    /// Ask `pid` to exit. Returns false when the signal could not be delivered.
    fn request_stop(&self, pid: i64) -> bool;
    /// The pids holding `path` open right now.
    ///
    /// `None` means the OS could not be asked, which is a different answer from `Some(vec![])`
    /// (asked, and nobody holds it). The fifth question, and the one Codex liveness turns on: its
    /// writer lock names a thread and no pid, but the process that took it keeps the file open, so
    /// the pid is *there* — the OS has it, and this is how it is asked. Default `None`, so a probe
    /// that answers only the four Claude questions still compiles and still reads as "cannot say".
    async fn holders_of(&self, _path: &Path) -> Option<Vec<i64>> {
        None
    }
    /// Batched [`Self::holders_of`], returning one answer per path in input order.
    ///
    /// Default delegates to [`Self::holders_of`] so fake probes in tests work unchanged; the real
    /// probe uses this to collapse an N-file Restart Manager sweep into one session when no lock is
    /// actively held and to bound parallel probes when one is.
    async fn holders_of_batch(&self, paths: &[PathBuf]) -> Vec<Option<Vec<i64>>> {
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            out.push(self.holders_of(path).await);
        }
        out
    }
    /// The executable behind `pid`, as the OS names it (`claude.exe`, `codex`), or `None` when it
    /// will not say. The sixth question, and the one the take-over warning turns on: "process 152036"
    /// is a number a person cannot act on, and the vendor's name is a guess about the process rather
    /// than the process. Synchronous because every reader below is one syscall or one `/proc` read,
    /// and it is asked on the emit path. Default `None`, so a probe that answers only the older
    /// questions still compiles and still reads as "cannot say".
    fn name_of(&self, _pid: i64) -> Option<String> {
        None
    }
    /// The OS-resolved full executable path, for metadata probes of the owning binary.
    fn executable_of(&self, _pid: i64) -> Option<String> {
        None
    }
    /// Prepare optional display metadata off the synchronous event-emission path.
    async fn prepare_name(&self, _pid: i64) {}
    /// End `pid` now, with no chance to flush. Only ever asked after a graceful stop failed and a
    /// person confirmed the kill. Returns false when it could not be delivered. Default false, so
    /// a probe that cannot kill reads as "could not", never as "did".
    fn force_stop(&self, _pid: i64) -> bool {
        false
    }
}

/// The real probe.
///
/// `booted_at_ms` is resolved **once**, at construction. The TypeScript recomputes
/// `Date.now() - os.uptime() * 1000` on every call, which re-derives a constant with a few
/// milliseconds of jitter — and `isEntryLive` compares `startedAt >= bootedAtMs`, so an entry
/// stamped within that jitter of boot can flip between two refreshes for no reason on the
/// machine. Caching cannot introduce nondeterminism into a value that does not change; it only
/// removes some.
pub struct DefaultProcessProbe {
    booted_at_ms: i64,
}

impl Default for DefaultProcessProbe {
    fn default() -> Self {
        Self::new()
    }
}

impl DefaultProcessProbe {
    #[must_use]
    pub fn new() -> Self {
        Self {
            booted_at_ms: platform::booted_at_ms(),
        }
    }
}

#[async_trait::async_trait]
impl ProcessProbe for DefaultProcessProbe {
    fn is_alive(&self, pid: i64) -> bool {
        // A non-positive pid is not a process on any platform this runs on, and on POSIX it is a
        // *group* selector. Answering "alive" for one would let `stop` proceed to signal it.
        if pid <= 0 {
            return false;
        }
        platform::is_alive(pid)
    }

    fn booted_at_ms(&self) -> i64 {
        self.booted_at_ms
    }

    async fn start_token_of(&self, pid: i64) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        // Native kernel start token (Windows `GetProcessTimes`, Linux `/proc/{pid}/stat`, macOS
        // `proc_pidinfo`) runs in ~10 us instead of spawning `powershell.exe` / `ps`.
        if let Some(token) = platform::start_token(pid) {
            return Some(token);
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        {
            return read_start_token(pid).await;
        }
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        None
    }

    /// **Refuses on Windows, deliberately.**
    ///
    /// There is no graceful stop there: `TerminateProcess` ends the target immediately with no
    /// chance to flush. A CLI killed mid-write leaves a truncated JSONL record — precisely the
    /// corruption this design exists to avoid — so "stop it politely" is not something this
    /// platform can offer, and pretending otherwise would do the damage while claiming to have
    /// asked.
    ///
    /// Refusing is the worse-feeling and better answer: take-over then reports that CADRE cannot
    /// stop the process, and names it, so the user closes it themselves with more information
    /// than they had.
    fn request_stop(&self, pid: i64) -> bool {
        if pid <= 0 {
            return false;
        }
        platform::request_stop(pid)
    }

    /// Off the async thread: the Restart Manager opens a session and walks handles, `/proc` is a
    /// directory walk, and `lsof` is a child process. None of them belongs on the emit path, and
    /// `refresh` is on the discovery interval's critical path.
    async fn holders_of(&self, path: &Path) -> Option<Vec<i64>> {
        let path: PathBuf = path.to_path_buf();
        tokio::task::spawn_blocking(move || platform::holders_of(&path))
            .await
            .ok()
            .flatten()
    }

    async fn holders_of_batch(&self, paths: &[PathBuf]) -> Vec<Option<Vec<i64>>> {
        if paths.is_empty() {
            return Vec::new();
        }
        if paths.len() == 1 {
            return vec![self.holders_of(&paths[0]).await];
        }
        holders_of_batch_real(paths).await
    }

    fn name_of(&self, pid: i64) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        platform::executable_of(pid)
            .and_then(|path| file_name_of(path.strip_suffix(" (deleted)").unwrap_or(&path)))
    }

    fn executable_of(&self, pid: i64) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        platform::executable_of(pid)
    }

    fn force_stop(&self, pid: i64) -> bool {
        terminate(pid, true)
    }
}

/// Maximum concurrent blocking holder probes. Kept low on Windows so concurrent refreshes stay
/// well below the OS-wide Restart Manager cap of 64 simultaneous sessions.
#[cfg(not(windows))]
const MAX_CONCURRENT_HOLDER_PROBES: usize = 4;

#[cfg(not(windows))]
async fn probe_paths_parallel(paths: &[PathBuf]) -> Vec<Option<Vec<i64>>> {
    use futures::stream::{self, StreamExt as _};

    let mut indexed: Vec<(usize, Option<Vec<i64>>)> = stream::iter(
        paths
            .iter()
            .cloned()
            .enumerate()
            .map(|(index, path)| async move {
                let holders = tokio::task::spawn_blocking(move || platform::holders_of(&path))
                    .await
                    .ok()
                    .flatten();
                (index, holders)
            }),
    )
    .buffer_unordered(MAX_CONCURRENT_HOLDER_PROBES)
    .collect()
    .await;
    indexed.sort_by_key(|(index, _)| *index);
    indexed.into_iter().map(|(_, holders)| holders).collect()
}

#[cfg(windows)]
struct CachedLockHolders {
    pids: Vec<i64>,
    tokens: Vec<Option<String>>,
    created: Option<std::time::SystemTime>,
    modified: Option<std::time::SystemTime>,
    checked_at: std::time::Instant,
}

#[cfg(windows)]
const HOLDER_CACHE_TTL: Duration = Duration::from_secs(2);

#[cfg(windows)]
static WINDOWS_HOLDER_CACHE: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<PathBuf, CachedLockHolders>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(windows)]
enum WindowsLockPrecheck {
    Unheld,
    Cached(Vec<i64>),
    NeedsRestartManager {
        created: Option<std::time::SystemTime>,
        modified: Option<std::time::SystemTime>,
    },
}

#[cfg(windows)]
fn precheck_windows_lock(path: &Path) -> WindowsLockPrecheck {
    use std::os::windows::fs::OpenOptionsExt as _;

    // An exclusive `share_mode(0)` open takes ~20 us and succeeds iff no process holds an open
    // read/write/delete handle to the lock file, letting stale locks skip Restart Manager entirely.
    match std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
    {
        Ok(_file) => {
            if let Ok(mut cache) = WINDOWS_HOLDER_CACHE.lock() {
                cache.remove(path);
            }
            return WindowsLockPrecheck::Unheld;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Ok(mut cache) = WINDOWS_HOLDER_CACHE.lock() {
                cache.remove(path);
            }
            return WindowsLockPrecheck::Unheld;
        }
        Err(_) => {}
    }

    let meta = std::fs::metadata(path).ok();
    let created = meta.as_ref().and_then(|m| m.created().ok());
    let modified = meta.as_ref().and_then(|m| m.modified().ok());

    if let Ok(cache) = WINDOWS_HOLDER_CACHE.lock() {
        if let Some(entry) = cache.get(path) {
            if entry.checked_at.elapsed() < HOLDER_CACHE_TTL
                && entry.created == created
                && entry.modified == modified
                && !entry.pids.is_empty()
                && entry
                    .pids
                    .iter()
                    .zip(entry.tokens.iter())
                    .all(|(&pid, tok)| {
                        platform::is_alive(pid)
                            && tok.is_some()
                            && platform::start_token(pid).as_deref() == tok.as_deref()
                    })
            {
                return WindowsLockPrecheck::Cached(entry.pids.clone());
            }
        }
    }

    WindowsLockPrecheck::NeedsRestartManager { created, modified }
}

#[cfg(windows)]
async fn holders_of_batch_real(paths: &[PathBuf]) -> Vec<Option<Vec<i64>>> {
    use futures::stream::{self, StreamExt as _};

    if paths.is_empty() {
        return Vec::new();
    }

    // Fast kernel precheck on all lock paths in one blocking pass: stale/unheld locks and
    // recently-verified live holders resolve in microseconds without invoking Restart Manager.
    let owned = paths.to_vec();
    let prechecks = tokio::task::spawn_blocking(move || {
        owned
            .iter()
            .map(|p| precheck_windows_lock(p))
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_else(|_| {
        paths
            .iter()
            .map(|_| WindowsLockPrecheck::NeedsRestartManager {
                created: None,
                modified: None,
            })
            .collect()
    });

    let mut results: Vec<Option<Vec<i64>>> = vec![None; paths.len()];
    let mut to_probe: Vec<(
        usize,
        PathBuf,
        Option<std::time::SystemTime>,
        Option<std::time::SystemTime>,
    )> = Vec::new();
    for (idx, (path, pre)) in paths.iter().zip(prechecks).enumerate() {
        match pre {
            WindowsLockPrecheck::Unheld => results[idx] = Some(Vec::new()),
            WindowsLockPrecheck::Cached(pids) => results[idx] = Some(pids),
            WindowsLockPrecheck::NeedsRestartManager { created, modified } => {
                to_probe.push((idx, path.clone(), created, modified));
            }
        }
    }

    if to_probe.is_empty() {
        return results;
    }

    struct ProbedLock {
        idx: usize,
        path: PathBuf,
        created: Option<std::time::SystemTime>,
        modified: Option<std::time::SystemTime>,
        holders: Option<Vec<i64>>,
    }

    // Probe only genuinely-locked uncached files in parallel (higher concurrency avoids serializing
    // Restart Manager sessions when multiple Codex locks are active simultaneously).
    let concurrency = to_probe.len().min(8);
    let probed: Vec<ProbedLock> = stream::iter(to_probe.into_iter().map(
        |(idx, path, created, modified)| async move {
            let p = path.clone();
            let holders = tokio::task::spawn_blocking(move || platform::holders_of(&p))
                .await
                .ok()
                .flatten();
            ProbedLock {
                idx,
                path,
                created,
                modified,
                holders,
            }
        },
    ))
    .buffer_unordered(concurrency)
    .collect()
    .await;

    if let Ok(mut cache) = WINDOWS_HOLDER_CACHE.lock() {
        let now = std::time::Instant::now();
        for item in probed {
            if let Some(ref pids) = item.holders {
                if !pids.is_empty() {
                    let tokens = pids.iter().map(|&pid| platform::start_token(pid)).collect();
                    cache.insert(
                        item.path,
                        CachedLockHolders {
                            pids: pids.clone(),
                            tokens,
                            created: item.created,
                            modified: item.modified,
                            checked_at: now,
                        },
                    );
                } else {
                    cache.remove(&item.path);
                }
            } else {
                cache.remove(&item.path);
            }
            results[item.idx] = item.holders;
        }
    } else {
        for item in probed {
            results[item.idx] = item.holders;
        }
    }

    results
}

#[cfg(not(windows))]
async fn holders_of_batch_real(paths: &[PathBuf]) -> Vec<Option<Vec<i64>>> {
    probe_paths_parallel(paths).await
}

/// The last path component of an executable path, or `None` for an empty one.
fn file_name_of(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let name = trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed);
    (!name.is_empty()).then(|| name.to_string())
}

/// Ask `pid` to exit and **wait** for it, the way design §5(b) requires — shared by every vendor
/// probe that can name a pid, so the two cannot disagree about what "stopped" means.
///
/// `None` means the process is gone; `Some` is the refusal. The caller has already done whatever
/// registry-specific re-verification its vendor supports (Claude compares `procStart` against
/// itself; Codex checks the lock is still held by this pid); this is the OS half that follows.
///
/// With `kill`, a graceful request that could not be delivered or was ignored past `stop_timeout`
/// is followed by a forced stop, which is then waited for the same way. Without it, both are
/// [`StopRefusal::forceable`] refusals, which is what lets a client offer the kill.
pub(super) async fn stop_pid(
    processes: &dyn ProcessProbe,
    pid: i64,
    stop_timeout: Duration,
    stop_poll: Duration,
    kill: bool,
) -> Option<StopRefusal> {
    // **Not in the TypeScript, and the reason it is here is a defect in it.** `parseEntry`
    // accepts any `number` as a pid, so a corrupt or hostile `~/.claude/sessions/*.json` can
    // publish `pid: 0` or `pid: -1`. On POSIX those are *group* selectors — `kill(0, SIGTERM)`
    // signals every process in cadred's own process group, `kill(-1, …)` every process the
    // user can signal. Refusing is the only outcome that is not catastrophic, and no test
    // asserts the other one.
    if pid <= 0 {
        return Some(StopRefusal::fixed(format!(
            "pid {pid} is not a process id; refusing to signal it"
        )));
    }

    // Captured before the signal so the post-stop comparison has something to compare against.
    let before = processes.start_token_of(pid).await;
    if !processes.is_alive(pid) {
        return None;
    }
    let refusal = if processes.request_stop(pid) {
        // Waited for, not assumed: a CLI mid-write has to finish its line or the transcript is
        // truncated, which is the corruption this whole design exists to avoid.
        if exited(processes, pid, before.as_deref(), stop_timeout, stop_poll).await {
            return None;
        }
        format!(
            "pid {pid} did not stop within {}ms; refusing to force-kill it without being asked",
            stop_timeout.as_millis()
        )
    } else if cfg!(windows) {
        format!(
            "CADRE cannot ask pid {pid} to stop gracefully on Windows - the only stop \
             available there kills it mid-write, which can truncate the transcript. \
             Close that session yourself, or force stop it"
        )
    } else {
        format!("could not signal pid {pid}; it may belong to another user")
    };
    if !kill {
        return Some(StopRefusal::forceable(refusal));
    }

    // The person was told the process ends mid-write and confirmed it. Re-checked first: the
    // graceful wait may have outlived the process, and a pid that is now somebody else's must not
    // be killed on the strength of a token read before the wait.
    //
    // **Fails closed**, unlike the graceful path. There an unreadable token only costs a refusal to
    // call a reused pid stopped; here it would be a kill of a process nobody has identified. So a
    // token that cannot be read on either side refuses, and a token that changed means the
    // original is gone and nothing is killed.
    if !processes.is_alive(pid) {
        return None;
    }
    let now = processes.start_token_of(pid).await;
    match (before.as_deref(), now.as_deref()) {
        (Some(before), Some(now)) if before == now => {}
        (Some(_), Some(_)) => return None,
        _ => {
            return Some(StopRefusal::fixed(format!(
                "CADRE could not read pid {pid}'s start time to confirm it is still the same \
                 process, so it will not force stop it - close that session yourself"
            )));
        }
    }
    if !processes.force_stop(pid) {
        return Some(StopRefusal::fixed(format!(
            "could not force stop pid {pid}; it may belong to another user or need elevation"
        )));
    }
    if exited(processes, pid, before.as_deref(), stop_timeout, stop_poll).await {
        return None;
    }
    Some(StopRefusal::fixed(format!(
        "pid {pid} was force stopped but was still running {}ms later",
        stop_timeout.as_millis()
    )))
}

/// Poll until `pid` has exited - or been reused by a different process, which counts - or
/// `timeout` passes. True when it is gone.
async fn exited(
    processes: &dyn ProcessProbe,
    pid: i64,
    before: Option<&str>,
    timeout: Duration,
    poll: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        tokio::time::sleep(poll).await;
        if !processes.is_alive(pid) {
            return true;
        }
        let now = processes.start_token_of(pid).await;
        // The pid is alive but is a *different* process: the original exited and the number was
        // reused. That counts as stopped, and without this check it would count as unstoppable.
        if let (Some(before), Some(now)) = (before, now.as_deref()) {
            if before != now {
                return true;
            }
        }
    }
    false
}

/// The OS's own start-time for a pid, as a string to compare against a later read of the same thing.
///
/// **Do not "fix" this by comparing it against the vendor's `procStart`.** That is the obvious next
/// change and it is wrong: `procStart`'s units are undocumented, and the measured value
/// `639218045301252010` is neither a FILETIME (which would date it to the year 3626) nor a unix
/// epoch in any unit — so any comparison against an OS-reported time would be guessing dressed as
/// verification, and would fail *closed* on every session, refusing take-overs that should succeed.
/// Only 8 of 23 entries on the machine measured carried the field at all.
///
/// The verification that does work uses two independent values, neither of them interpreted:
///
/// 1. the vendor's `procStart` compared against *itself* across two reads of the registry, which
///    catches the entry being replaced by a different session on the same pid; and
/// 2. this token, read before and after the stop, which catches pid reuse by any process at all.
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
async fn read_start_token(pid: i64) -> Option<String> {
    let (program, args): (&str, Vec<String>) = if cfg!(windows) {
        (
            "powershell.exe",
            vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                format!("(Get-Process -Id {pid} -ErrorAction Stop).StartTime.Ticks"),
            ],
        )
    } else {
        (
            "ps",
            vec!["-o".into(), "lstart=".into(), "-p".into(), pid.to_string()],
        )
    };

    let mut command = cadre_process::tokio_command(program);
    command.args(args);
    // CREATE_NO_WINDOW. Without it every stop attempt flashes a console window at the user,
    // which Node's `execFile` avoids by defaulting `windowsHide: true`.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);

    // The TypeScript passes `{ timeout: 5000 }`. A `ps` or `powershell` that never returns would
    // otherwise hold the stop loop open past its own deadline.
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        command.kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

// Only the Windows and Linux `booted_at_ms` derive boot time from an uptime; macOS reads an
// absolute instant and never calls this.
#[cfg(any(windows, target_os = "linux"))]
fn now_ms() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(i64::MAX)
}

/// Every process this user can see, with the executable the OS names for it: `(pid, path)`.
///
/// A process whose executable the kernel will not name -- another user's, or one that exited
/// between the listing and the read -- is left out rather than reported nameless, since a caller
/// matching on the path could do nothing with it. `pid <= 0` never appears.
#[must_use]
pub fn running_executables() -> Vec<(i64, String)> {
    platform::list_pids()
        .into_iter()
        .filter(|pid| *pid > 0)
        .filter_map(|pid| platform::executable_of(pid).map(|path| (pid, path)))
        .collect()
}

/// The working directory `pid` is running in, or `None` when the OS will not say: another user's
/// process, one that has gone, or Windows, where it lives in the target's own memory (its PEB) and
/// reading it means opening that process for `PROCESS_VM_READ` -- more than a display line is worth.
#[must_use]
pub fn cwd_of(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    platform::cwd_of(pid)
}

/// The executable the OS names for `pid` right now, or `None` when it will not say.
#[must_use]
pub fn executable_of(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    platform::executable_of(pid)
}

/// Whether `pid` is still running (or exists and belongs to somebody else).
///
/// A **zombie** is not running: it has exited and is waiting for its parent to read its status, so
/// `kill(pid, 0)` still succeeds on it. Ending a process the caller itself started leaves exactly
/// that until it is reaped, and counting it as alive would report a process that has stopped as
/// one that ignored the request.
#[must_use]
pub fn is_running(pid: i64) -> bool {
    pid > 0 && platform::is_alive(pid) && !platform::is_zombie(pid)
}

/// When `pid` started, as an opaque token that differs between two processes given the same pid.
/// Read straight from the kernel (no `ps` or PowerShell child per pid, unlike the liveness probe's
/// [`ProcessProbe::start_token_of`]), because a caller may ask for every process of a CLI at once.
/// `None` where the OS will not say -- another user's process, or one that has gone.
#[must_use]
pub fn start_token(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    platform::start_token(pid)
}

/// End `pid`. `force` is `SIGKILL` rather than `SIGTERM` on Unix; Windows has no polite request a
/// console-less process answers, so it is always `TerminateProcess` there. Returns whether the
/// request was delivered, not whether the process has exited yet -- see [`is_running`].
#[must_use]
pub fn terminate(pid: i64, force: bool) -> bool {
    pid > 0 && platform::terminate(pid, force)
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    /// `process.kill(pid, 0)`, which libuv implements on Windows as an `OpenProcess` probe
    /// followed by `GetExitCodeProcess`.
    ///
    /// Access denied means the process exists and belongs to somebody else — which is still
    /// "alive", and is the `EPERM` branch the TypeScript spells out.
    ///
    /// The exit code is not optional. A process that has exited still opens for as long as any
    /// handle to it is open — its parent's `Child`, typically — so an `OpenProcess` probe alone
    /// read such a pid as alive. That made a dead daemon's stale lock look held (nightly Windows
    /// job, #1414: `stop_with_only_a_state_dir_whose_daemon_is_gone_stops_nothing`). If the code
    /// cannot be read, the process is assumed alive, which is what this answered before. So is a
    /// process that exited with code 259 itself, `GetExitCodeProcess`'s documented ambiguity and
    /// libuv's too: no worse than before, and not a code anything CADRE watches exits with.
    pub(super) fn is_alive(pid: i64) -> bool {
        use windows_sys::Win32::System::Threading::GetExitCodeProcess;
        const STILL_ACTIVE: u32 = 259;
        let Ok(pid) = u32::try_from(pid) else {
            return false;
        };
        // SAFETY: `OpenProcess` takes scalars and returns a handle or null; the handle is closed
        // on the success path and never escapes. `GetExitCodeProcess` writes one `u32`.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code = 0u32;
            let queried = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            !queried || code == STILL_ACTIVE
        }
    }

    pub(super) fn booted_at_ms() -> i64 {
        // `GetTickCount64` is milliseconds since boot — the same quantity `os.uptime() * 1000`
        // reports, without the float round-trip through seconds.
        // SAFETY: no arguments, no pointers.
        let uptime_ms = unsafe { GetTickCount64() };
        super::now_ms() - i64::try_from(uptime_ms).unwrap_or(0)
    }

    /// The executable's path, from `QueryFullProcessImageNameW` on a limited-information handle —
    /// the same access `is_alive` already opens with, so a pid this crate can see alive it can also
    /// name. `None` for a pid that is gone, or one another user owns.
    pub(super) fn executable_of(pid: i64) -> Option<String> {
        use windows_sys::Win32::System::Threading::QueryFullProcessImageNameW;
        let pid = u32::try_from(pid).ok()?;
        // SAFETY: `OpenProcess` returns a handle or null; the handle is closed on every path below.
        // `QueryFullProcessImageNameW` writes at most `len` UTF-16 units into a buffer of that
        // capacity and reports how many it wrote.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            // Try a 1024-unit stack buffer first (covers >99.9% of paths with zero heap allocation),
            // falling back to the 32,767-unit Windows long-path maximum on `ERROR_INSUFFICIENT_BUFFER`.
            let mut stack_buf = [0u16; 1024];
            let mut len = stack_buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, stack_buf.as_mut_ptr(), &mut len);
            if ok != 0 {
                CloseHandle(handle);
                return Some(String::from_utf16_lossy(&stack_buf[..len as usize]));
            }
            let mut buffer = vec![0u16; 32_767];
            let mut len = buffer.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut len);
            CloseHandle(handle);
            if ok == 0 {
                return None;
            }
            let path = String::from_utf16_lossy(&buffer[..len as usize]);
            Some(path)
        }
    }

    pub(super) fn request_stop(_pid: i64) -> bool {
        false
    }

    /// `K32EnumProcesses`, grown until the pids fit: it reports bytes written, and a full buffer
    /// may mean there were more.
    pub(super) fn list_pids() -> Vec<i64> {
        use windows_sys::Win32::System::ProcessStatus::K32EnumProcesses;
        let mut capacity = 1024usize;
        loop {
            let mut pids = vec![0u32; capacity];
            let mut written = 0u32;
            let bytes = u32::try_from(pids.len() * std::mem::size_of::<u32>()).unwrap_or(u32::MAX);
            // SAFETY: the buffer holds `bytes` bytes and `written` receives how many were used.
            if unsafe { K32EnumProcesses(pids.as_mut_ptr(), bytes, &mut written) } == 0 {
                return Vec::new();
            }
            let count = written as usize / std::mem::size_of::<u32>();
            if count < capacity || capacity >= 1 << 20 {
                return pids[..count].iter().map(|&pid| i64::from(pid)).collect();
            }
            capacity *= 4;
        }
    }

    pub(super) fn cwd_of(_pid: i64) -> Option<String> {
        None
    }

    /// An exited process whose object is still referenced -- by a parent or an editor holding its
    /// handle -- still opens, so `is_alive` cannot tell it has stopped. Its exit code can: anything
    /// but `STILL_ACTIVE` (259) means it has exited.
    pub(super) fn is_zombie(pid: i64) -> bool {
        use windows_sys::Win32::System::Threading::GetExitCodeProcess;
        let Ok(pid) = u32::try_from(pid) else {
            return false;
        };
        const STILL_ACTIVE: u32 = 259;
        // SAFETY: a handle or null; closed on every path that opened one.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            ok && code != STILL_ACTIVE
        }
    }

    /// The creation `FILETIME` from `GetProcessTimes`, as one number.
    pub(super) fn start_token(pid: i64) -> Option<String> {
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::GetProcessTimes;
        let pid = u32::try_from(pid).ok()?;
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        // SAFETY: a handle or null; closed on every path that opened one. The four out-pointers are
        // valid `FILETIME`s.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let ok =
                GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
            CloseHandle(handle);
            ok.then(|| {
                ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
                    .to_string()
            })
        }
    }

    pub(super) fn terminate(pid: i64, _force: bool) -> bool {
        use windows_sys::Win32::System::Threading::{TerminateProcess, PROCESS_TERMINATE};
        let Ok(pid) = u32::try_from(pid) else {
            return false;
        };
        // SAFETY: a handle or null; closed on every path that opened one.
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if handle.is_null() {
                return false;
            }
            let ok = TerminateProcess(handle, 1) != 0;
            CloseHandle(handle);
            ok
        }
    }

    /// Who has `path` open, from the Restart Manager — the API behind Windows' own "this file
    /// is in use by <program>" dialog.
    ///
    /// **Measured 2026-09-02**, on the very lock the client was calling unnameable:
    /// `~/.codex/thread-writer-locks/<threadId>.lock` refused an exclusive open (sharing
    /// violation), and `RmGetList` on it answered `pid=101676 app=codex.exe` — the Codex
    /// app-server. Nothing else on the machine can supply that pid: the file is zero bytes, and
    /// every `codex` command line carries no thread id. So the process is findable after all, by
    /// asking who holds the handle rather than reading what is in the file.
    ///
    /// No admin rights needed: the session ran as the ordinary user. It costs a session handle and
    /// a handle walk, which is why the caller runs it on a blocking thread.
    pub(super) fn holders_of(path: &std::path::Path) -> Option<Vec<i64>> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
        use windows_sys::Win32::System::RestartManager::{
            RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY,
            RM_PROCESS_INFO,
        };

        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // `+ 1` for the terminator: the API writes `CCH_RM_SESSION_KEY` characters and a NUL.
        let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
        let mut session: u32 = 0;
        // SAFETY: every pointer handed over is to a live local that outlives the call; the session
        // is ended on every path out of this block, and the `RM_PROCESS_INFO` buffer is sized by
        // the API's own `needed` count before it is filled.
        unsafe {
            if RmStartSession(&mut session, 0, key.as_mut_ptr()) != ERROR_SUCCESS {
                return None;
            }
            let files = [wide.as_ptr()];
            let result = (|| {
                if RmRegisterResources(
                    session,
                    1,
                    files.as_ptr(),
                    0,
                    std::ptr::null(),
                    0,
                    std::ptr::null(),
                ) != ERROR_SUCCESS
                {
                    return None;
                }
                // Two calls by design: the first, with no buffer, answers how many entries the
                // second needs. A file nobody holds answers `needed = 0` with `ERROR_SUCCESS`.
                let mut needed: u32 = 0;
                let mut count: u32 = 0;
                let mut reasons: u32 = 0;
                let rc = RmGetList(
                    session,
                    &mut needed,
                    &mut count,
                    std::ptr::null_mut(),
                    &mut reasons,
                );
                if rc == ERROR_SUCCESS && needed == 0 {
                    return Some(Vec::new());
                }
                if rc != ERROR_MORE_DATA && rc != ERROR_SUCCESS {
                    return None;
                }
                // The set of holders can grow between the sizing call and the filling one, in
                // which case the second call answers `ERROR_MORE_DATA` with a new `needed`. A
                // few rounds cover that; a file whose holders keep growing faster than this can
                // ask is not a lock file, and `None` is the right answer for it.
                let mut infos: Vec<RM_PROCESS_INFO> = Vec::new();
                for _ in 0..4 {
                    infos.resize(needed as usize, RM_PROCESS_INFO::default());
                    count = needed;
                    match RmGetList(
                        session,
                        &mut needed,
                        &mut count,
                        infos.as_mut_ptr(),
                        &mut reasons,
                    ) {
                        ERROR_SUCCESS => {
                            infos.truncate(count as usize);
                            return Some(
                                infos
                                    .iter()
                                    .map(|info| i64::from(info.Process.dwProcessId))
                                    .collect(),
                            );
                        }
                        ERROR_MORE_DATA => continue,
                        _ => return None,
                    }
                }
                None
            })();
            RmEndSession(session);
            result
        }
    }
}

#[cfg(unix)]
mod platform {
    pub(super) fn is_alive(pid: i64) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: `kill` with signal 0 performs the permission/existence check and delivers
        // nothing. `pid > 0` is guaranteed by the caller, so this cannot address a process group.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        // EPERM means it exists and belongs to somebody else — which is still "alive".
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    pub(super) fn request_stop(pid: i64) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: as above; `pid > 0`, so this is one process and not a group.
        unsafe { libc::kill(pid, libc::SIGTERM) == 0 }
    }

    /// `Z` in `/proc/<pid>/stat`'s state field -- the first character after the parenthesised
    /// command name, found from the *last* `)` because the name may itself contain one.
    #[cfg(target_os = "linux")]
    pub(super) fn is_zombie(pid: i64) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|stat| {
                stat.rfind(')')
                    .and_then(|end| stat[end + 1..].trim_start().chars().next())
            })
            == Some('Z')
    }

    /// A pid that exists (`kill(pid, 0)` succeeded, which the caller checked first) but has no
    /// BSD task info: `proc_pidinfo` fails with `ESRCH` only for a process that has exited and not
    /// been reaped. Measured on macOS: a live process answers the full struct, a zombie answers 0
    /// with `ESRCH`, and another user's process never gets here (`kill` fails with `EPERM`).
    /// `SZOMB` itself is not readable this way -- the struct is not filled for a zombie.
    #[cfg(target_os = "macos")]
    pub(super) fn is_zombie(pid: i64) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: zeroed is a valid `proc_bsdinfo` (plain integers and byte arrays); the call writes
        // at most `size` bytes into it and returns how many it wrote.
        let written = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        written <= 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(super) fn is_zombie(_pid: i64) -> bool {
        false
    }

    /// Field 22 of `/proc/<pid>/stat`, `starttime`, in clock ticks since boot -- counted from the
    /// last `)` for the reason `is_zombie` gives.
    #[cfg(target_os = "linux")]
    pub(super) fn start_token(pid: i64) -> Option<String> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let rest = &stat[stat.rfind(')')? + 1..];
        // `rest` starts at field 3 (state), so `starttime`, field 22, is the 20th of it.
        rest.split_whitespace().nth(19).map(str::to_owned)
    }

    /// The `/proc/<pid>/cwd` link.
    #[cfg(target_os = "linux")]
    pub(super) fn cwd_of(pid: i64) -> Option<String> {
        let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
        Some(path.to_string_lossy().into_owned())
    }

    /// `pvi_cdir` from `proc_pidinfo(PROC_PIDVNODEPATHINFO)`.
    #[cfg(target_os = "macos")]
    pub(super) fn cwd_of(pid: i64) -> Option<String> {
        let pid = libc::pid_t::try_from(pid).ok()?;
        // SAFETY: zeroed is a valid `proc_vnodepathinfo` (integers and byte arrays); the call writes
        // at most `size` bytes into it and returns how many it wrote.
        unsafe {
            let mut info: libc::proc_vnodepathinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
            let written = libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&raw mut info).cast(),
                size,
            );
            if written != size {
                return None;
            }
            // `vip_path` is a NUL-terminated `[c_char; MAXPATHLEN]`, which libc spells as 32x32.
            let bytes: &[u8] = std::slice::from_raw_parts(
                info.pvi_cdir.vip_path.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&info.pvi_cdir.vip_path),
            );
            let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
            (end > 0).then(|| String::from_utf8_lossy(&bytes[..end]).into_owned())
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(super) fn cwd_of(_pid: i64) -> Option<String> {
        None
    }

    /// `pbi_start_tvsec`.`pbi_start_tvusec` from `proc_pidinfo`.
    #[cfg(target_os = "macos")]
    pub(super) fn start_token(pid: i64) -> Option<String> {
        let pid = libc::pid_t::try_from(pid).ok()?;
        // SAFETY: as in `is_zombie`.
        unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            let written =
                libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size);
            (written == size)
                .then(|| format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec))
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(super) fn start_token(_pid: i64) -> Option<String> {
        None
    }

    pub(super) fn terminate(pid: i64, force: bool) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: as above; `pid > 0`, so this is one process and not a group.
        unsafe { libc::kill(pid, signal) == 0 }
    }

    /// Every numeric entry under `/proc`.
    #[cfg(target_os = "linux")]
    pub(super) fn list_pids() -> Vec<i64> {
        std::fs::read_dir("/proc")
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<i64>().ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// `proc_listallpids`, asked once for the count and again into a buffer with headroom, since
    /// processes start between the two calls.
    #[cfg(target_os = "macos")]
    pub(super) fn list_pids() -> Vec<i64> {
        // SAFETY: a null buffer asks only for the count.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return Vec::new();
        }
        let mut pids = vec![0 as libc::pid_t; count as usize + 64];
        let bytes =
            i32::try_from(pids.len() * std::mem::size_of::<libc::pid_t>()).unwrap_or(i32::MAX);
        // SAFETY: the buffer holds `bytes` bytes; the return value is how many pids were written.
        let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        if written <= 0 {
            return Vec::new();
        }
        pids.truncate(written as usize);
        pids.into_iter().map(i64::from).collect()
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(super) fn list_pids() -> Vec<i64> {
        Vec::new()
    }

    /// The executable's path: `/proc/<pid>/exe` on Linux (a symlink to the binary, so it names
    /// `node` for a script-launched CLI exactly as `ps` would), `proc_pidpath` on macOS. `None`
    /// where the kernel refuses — another user's process — or on a platform with neither.
    #[cfg(target_os = "linux")]
    pub(super) fn executable_of(pid: i64) -> Option<String> {
        let target = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
        // Keep Linux's deleted-image marker so version probes cannot execute a replacement.
        Some(target.to_string_lossy().into_owned())
    }

    #[cfg(target_os = "macos")]
    pub(super) fn executable_of(pid: i64) -> Option<String> {
        let pid = libc::pid_t::try_from(pid).ok()?;
        let mut buffer = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: `proc_pidpath` writes at most `buffersize` bytes into `buffer` and returns the
        // length written, or 0 on failure.
        let len =
            unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
        if len <= 0 {
            return None;
        }
        Some(
            String::from_utf8_lossy(&buffer[..len as usize])
                .trim_end_matches('\0')
                .to_string(),
        )
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(super) fn executable_of(_pid: i64) -> Option<String> {
        None
    }

    /// Who has `path` open, by walking `/proc/<pid>/fd` — the same read `lsof` does on Linux.
    ///
    /// **A process this walk cannot look inside is skipped, and the answer is still `Some`.**
    /// That is deliberate and it is the scope, not a hole in it: `/proc/<pid>/fd` is readable
    /// only for the caller's own processes, so an unreadable one belongs to another user — and
    /// a Codex another user is running is not one this reader could stop anyway. Answering
    /// `None` whenever any pid on the box was somebody else's would blind the probe on every
    /// multi-user machine, for processes it was never going to name. A per-fd `read_link` that
    /// fails is an fd closed mid-walk, which is the same non-answer.
    ///
    /// Compared canonically on both sides, since a lock taken through a symlinked home would
    /// otherwise never match its own fd target. A path that will not canonicalize is a lock
    /// that vanished before the question was asked, and `None` ("could not ask") is the honest
    /// answer for it rather than an empty list.
    #[cfg(target_os = "linux")]
    pub(super) fn holders_of(path: &std::path::Path) -> Option<Vec<i64>> {
        let wanted = std::fs::canonicalize(path).ok()?;
        let procs = std::fs::read_dir("/proc").ok()?;
        let mut holders = Vec::new();
        for entry in procs.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<i64>() else {
                continue;
            };
            let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
                continue;
            };
            if fds
                .flatten()
                .any(|fd| std::fs::read_link(fd.path()).is_ok_and(|target| target == wanted))
            {
                holders.push(pid);
            }
        }
        Some(holders)
    }

    /// Who has `path` open, from `lsof -t`, which is the one portable answer on macOS: there is no
    /// `/proc`, and `proc_pidinfo` per pid is a larger binding than this question is worth.
    #[cfg(not(target_os = "linux"))]
    pub(super) fn holders_of(path: &std::path::Path) -> Option<Vec<i64>> {
        // `-w` silences the warnings `lsof` otherwise writes about filesystems it cannot stat, so
        // that anything on stderr below is an error about *this* question.
        let output = cadre_process::command("lsof")
            .arg("-t")
            .arg("-w")
            .arg("--")
            .arg(path)
            .output()
            .ok()?;
        // `lsof` exits 0 with holders listed, and 1 both when nothing holds the file *and* when it
        // hit an error - the manual reserves no code for "no match". The two are told apart by
        // stderr: a clean 1 is "nobody", a 1 with a complaint is "could not ask". Anything else is
        // "could not ask" outright. A missing binary is the `ok()?` above.
        match output.status.code() {
            Some(0) => {}
            Some(1) if output.stderr.iter().all(u8::is_ascii_whitespace) => {}
            _ => return None,
        }
        Some(
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter_map(|line| line.trim().parse::<i64>().ok())
                .collect(),
        )
    }

    #[cfg(target_os = "linux")]
    pub(super) fn booted_at_ms() -> i64 {
        // `/proc/uptime` is seconds-since-boot with two decimals — the same value `os.uptime()`
        // reads, from the same place.
        let uptime_s = std::fs::read_to_string("/proc/uptime")
            .ok()
            .and_then(|raw| raw.split_whitespace().next()?.parse::<f64>().ok())
            .unwrap_or(0.0);
        super::now_ms() - (uptime_s * 1000.0) as i64
    }

    #[cfg(not(target_os = "linux"))]
    pub(super) fn booted_at_ms() -> i64 {
        // `kern.boottime` is an absolute instant rather than an uptime, so it needs no
        // subtraction from "now" and does not drift with it.
        let mut mib = [libc::CTL_KERN, libc::KERN_BOOTTIME];
        let mut value: libc::timeval = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of::<libc::timeval>();
        // SAFETY: `mib` is two elements as declared, and `value`/`size` are sized to match.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                2,
                std::ptr::addr_of_mut!(value).cast(),
                std::ptr::addr_of_mut!(size),
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 {
            return 0;
        }
        i64::from(value.tv_sec as i32) * 1000 + i64::from(value.tv_usec as i32) / 1000
    }
}

#[cfg(test)]
mod tests {
    /// A child that has exited and been waited for is not alive, even while the parent still holds
    /// its `Child` -- on Windows, an open handle that keeps the process object, and so the pid, from
    /// going away. An `OpenProcess`-only probe answered "alive" here (#1414).
    #[test]
    fn an_exited_child_whose_handle_is_still_held_is_not_alive() {
        let mut child = cadre_process::command(std::env::current_exe().expect("test binary"))
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("spawn");
        child.wait().expect("wait");
        let pid = i64::from(child.id());
        assert!(
            !super::DefaultProcessProbe::new().is_alive(pid),
            "pid {pid} exited, but reads as alive while its handle is open"
        );
        drop(child);
    }

    /// An exited child its parent has not reaped is a zombie, and a zombie is not running: the
    /// update flow ends processes the daemon itself may have started, and waiting on one that has
    /// already exited would cost the whole grace period and report it as a survivor.
    #[cfg(unix)]
    #[test]
    fn an_unreaped_exited_child_is_not_running() {
        let mut child = cadre_process::command("/bin/sleep")
            .arg("30")
            .spawn()
            .expect("spawn");
        let pid = i64::from(child.id());
        assert!(super::is_running(pid), "running before it is ended");
        assert!(super::terminate(pid, false));
        let deadline = Instant::now() + Duration::from_secs(5);
        while super::is_running(pid) {
            assert!(
                Instant::now() < deadline,
                "an exited, unreaped child still reads as running"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        // And it really has exited. Not asserted on one `try_wait`: the kernel drops the task info
        // a moment before `waitpid` reports the exit, so "not running" can be read a few
        // microseconds before the status is there to collect.
        let reported = Instant::now() + Duration::from_secs(2);
        while child.try_wait().expect("try_wait").is_none() {
            assert!(
                Instant::now() < reported,
                "judged not running, but it never exited"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    #[test]
    fn a_start_token_is_stable_for_a_process_and_differs_between_two() {
        let own = i64::from(std::process::id());
        let first = super::start_token(own).expect("this process's start");
        assert_eq!(super::start_token(own).as_deref(), Some(first.as_str()));
        // Past the coarsest tick any platform reports (Linux counts 10ms clock ticks), so the child
        // cannot share this process's start time by starting in the same tick.
        std::thread::sleep(Duration::from_millis(30));
        let mut child = cadre_process::command(if cfg!(windows) { "cmd" } else { "sleep" })
            .args(if cfg!(windows) {
                vec!["/C", "ping -n 5 127.0.0.1 >NUL"]
            } else {
                vec!["5"]
            })
            .spawn()
            .expect("spawn");
        let theirs = super::start_token(i64::from(child.id()));
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            theirs.is_some_and(|t| t != first),
            "a different process, a different token"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_child_reports_the_directory_it_was_started_in() {
        let dir = std::env::temp_dir().join(format!("cadre-cwd-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let mut child = cadre_process::command("sleep")
            .arg("5")
            .current_dir(&dir)
            .spawn()
            .expect("spawn");
        let cwd = super::cwd_of(i64::from(child.id()));
        let _ = child.kill();
        let _ = child.wait();
        let want = std::fs::canonicalize(&dir).expect("canonical");
        let _ = std::fs::remove_dir(&dir);
        assert_eq!(cwd.map(std::path::PathBuf::from), Some(want));
    }

    #[test]
    fn this_process_is_listed_with_its_executable() {
        let own = i64::from(std::process::id());
        let listed = super::running_executables();
        assert!(
            listed
                .iter()
                .any(|(pid, path)| *pid == own && !path.is_empty()),
            "{} processes listed, this one missing",
            listed.len()
        );
    }

    use super::*;

    /// The one process every test can name: itself. Proves the platform reader is wired (a `None`
    /// here on Windows, Linux or macOS is a reader that never asked) and that what comes back is a
    /// bare file name — the warning shows it beside a pid, not a path.
    #[test]
    fn the_current_process_names_itself() {
        let probe = DefaultProcessProbe::new();
        let name = probe
            .name_of(i64::from(std::process::id()))
            .expect("the OS names this process");
        assert!(!name.is_empty());
        assert!(
            !name.contains('/') && !name.contains('\\'),
            "a file name, not a path: {name}"
        );
        if cfg!(windows) {
            assert!(name.to_ascii_lowercase().ends_with(".exe"), "{name}");
        }
    }

    #[test]
    fn a_pid_that_is_not_a_process_has_no_name() {
        let probe = DefaultProcessProbe::new();
        assert_eq!(probe.name_of(0), None);
        assert_eq!(probe.name_of(-1), None);
    }

    #[test]
    fn file_name_of_takes_the_last_component_on_either_separator() {
        assert_eq!(
            file_name_of(r"C:\Users\a\claude.exe").as_deref(),
            Some("claude.exe")
        );
        assert_eq!(
            file_name_of("/usr/local/bin/codex").as_deref(),
            Some("codex")
        );
        assert_eq!(file_name_of("node").as_deref(), Some("node"));
        assert_eq!(file_name_of(""), None);
        assert_eq!(file_name_of("   "), None);
    }
}
