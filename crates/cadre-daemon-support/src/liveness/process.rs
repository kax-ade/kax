//! `defaultProcessProbe` — the four OS questions liveness needs answered about a pid.
//!
//! Every one of them is behind a trait because the TypeScript put them behind one: `liveness.test.ts`
//! drives all seven `stop` cases through a fake, and a port that reached for the OS directly would
//! have no way to run them.

use std::time::{SystemTime, UNIX_EPOCH};

/// The OS questions [`super::ClaudeLiveness`] asks about a pid.
#[async_trait::async_trait]
pub trait ProcessProbe: Send + Sync {
    fn is_alive(&self, pid: i64) -> bool;
    /// Wall-clock ms of this machine's last boot, for the pid-reuse bound.
    fn booted_at_ms(&self) -> i64;
    /// An OS-comparable start token for `pid`, or `None` when it cannot be read.
    async fn start_token_of(&self, pid: i64) -> Option<String>;
    /// Ask `pid` to exit. Returns false when the signal could not be delivered.
    fn request_stop(&self, pid: i64) -> bool;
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
        read_start_token(pid).await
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

    let mut command = tokio::process::Command::new(program);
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

fn now_ms() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(i64::MAX)
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// `process.kill(pid, 0)`, which libuv implements on Windows as an `OpenProcess` probe.
    ///
    /// Access denied means the process exists and belongs to somebody else — which is still
    /// "alive", and is the `EPERM` branch the TypeScript spells out.
    pub(super) fn is_alive(pid: i64) -> bool {
        let Ok(pid) = u32::try_from(pid) else {
            return false;
        };
        // SAFETY: `OpenProcess` takes scalars and returns a handle or null; the handle is closed
        // on the success path and never escapes.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                CloseHandle(handle);
                return true;
            }
            GetLastError() == ERROR_ACCESS_DENIED
        }
    }

    pub(super) fn booted_at_ms() -> i64 {
        // `GetTickCount64` is milliseconds since boot — the same quantity `os.uptime() * 1000`
        // reports, without the float round-trip through seconds.
        // SAFETY: no arguments, no pointers.
        let uptime_ms = unsafe { GetTickCount64() };
        super::now_ms() - i64::try_from(uptime_ms).unwrap_or(0)
    }

    pub(super) fn request_stop(_pid: i64) -> bool {
        false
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
