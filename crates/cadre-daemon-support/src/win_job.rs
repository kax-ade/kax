//! Win32 Job Object process-tree custody and continuous monotonic clock.
//!
//! `cadred` forbids unsafe code crate-wide, so Win32 Job Object creation, assignment,
//! active-member inspection, termination (`CreateJobObjectW`, `SetInformationJobObject`,
//! `AssignProcessToJobObject`, `QueryInformationJobObject`, `TerminateJobObject`), and
//! suspend-inclusive boot uptime (`GetTickCount64`) live here behind a small audited safe API.
#![cfg(windows)]

use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_MORE_DATA, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemInformation::GetTickCount64;
use windows_sys::Win32::System::Threading::{
    OpenThread, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    THREAD_SUSPEND_RESUME,
};

/// Process creation flags (`CREATE_NO_WINDOW | CREATE_SUSPENDED`) for race-free Job Object
/// assignment before the child executes its first instruction.
pub const SUSPENDED_NO_WINDOW_FLAGS: u32 = CREATE_NO_WINDOW | CREATE_SUSPENDED;

/// Suspend-inclusive monotonic uptime (`GetTickCount64`), matching Linux `CLOCK_BOOTTIME`
/// and macOS `CLOCK_MONOTONIC` for wall-clock-safe active build budgets.
///
/// # Errors
/// Infallible on supported Windows versions; returns `io::Result` for parity with OS clock APIs.
pub fn continuous_uptime() -> io::Result<Duration> {
    let millis = unsafe { GetTickCount64() };
    Ok(Duration::from_millis(millis))
}

/// An anonymous Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and
/// without breakaway flags, so every assigned process and all of its descendants can be
/// inspected and terminated as a single unit.
pub struct JobObject {
    handle: OwnedHandle,
}

impl JobObject {
    /// Create a new anonymous Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    ///
    /// # Errors
    /// Returns an OS error if `CreateJobObjectW` or `SetInformationJobObject` fails.
    pub fn new() -> io::Result<Self> {
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw as _) };
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                handle.as_raw_handle() as _,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { handle })
    }

    /// Assign a child process handle to this Job Object.
    ///
    /// Returns `Ok(true)` when the process joined the job, or `Ok(false)` if `AssignProcessToJobObject`
    /// returned `ERROR_ACCESS_DENIED` because the process had already exited before assignment.
    ///
    /// # Errors
    /// Returns an OS error if the process is still running and could not be assigned to the job.
    pub fn assign_process(&self, process_handle: RawHandle) -> io::Result<bool> {
        if process_handle.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "null process handle",
            ));
        }
        let ok = unsafe {
            AssignProcessToJobObject(self.handle.as_raw_handle() as _, process_handle as _)
        };
        if ok != 0 {
            return Ok(true);
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) {
            let state = unsafe { WaitForSingleObject(process_handle as _, 0) };
            if state == WAIT_OBJECT_0 {
                return Ok(false);
            }
        }
        Err(err)
    }

    /// Assign a process created with [`SUSPENDED_NO_WINDOW_FLAGS`] (`CREATE_SUSPENDED`) to this
    /// Job Object and then resume its primary thread(s), eliminating any race window for the child
    /// to spawn descendants before joining the job.
    ///
    /// If resuming fails after assignment, the job is terminated before returning the error.
    ///
    /// # Errors
    /// Returns an OS error if assignment or thread resumption fails.
    pub fn assign_and_resume(&self, process_handle: RawHandle, pid: u32) -> io::Result<()> {
        if process_handle.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "null process handle",
            ));
        }
        let ok = unsafe {
            AssignProcessToJobObject(self.handle.as_raw_handle() as _, process_handle as _)
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if let Err(err) = resume_process_threads(pid) {
            let _ = self.terminate(1);
            return Err(err);
        }
        Ok(())
    }

    /// Return the process IDs currently alive inside this Job Object.
    ///
    /// # Errors
    /// Returns an OS error if `QueryInformationJobObject` fails.
    pub fn active_pids(&self) -> io::Result<Vec<u32>> {
        let mut slots = 64usize;
        let header_offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        loop {
            let byte_size =
                header_offset
                    .checked_add(slots.checked_mul(std::mem::size_of::<usize>()).ok_or_else(
                        || io::Error::new(io::ErrorKind::InvalidData, "job pid list size overflow"),
                    )?)
                    .ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidData, "job pid list size overflow")
                    })?;
            let struct_size = byte_size.max(std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>());
            let words = struct_size.div_ceil(std::mem::size_of::<usize>());
            let mut storage = vec![0usize; words];
            let total_bytes = storage.len() * std::mem::size_of::<usize>();
            let byte_len = u32::try_from(total_bytes)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "job buffer overflow"))?;
            let mut returned_bytes: u32 = 0;
            let ok = unsafe {
                QueryInformationJobObject(
                    self.handle.as_raw_handle() as _,
                    JobObjectBasicProcessIdList,
                    storage.as_mut_ptr().cast(),
                    byte_len,
                    &mut returned_bytes,
                )
            };
            if ok == 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(ERROR_MORE_DATA as i32) {
                    slots = slots
                        .checked_mul(2)
                        .filter(|&n| n <= 65_536)
                        .ok_or_else(|| {
                            io::Error::new(
                                io::ErrorKind::InvalidData,
                                "job process list exceeded bound",
                            )
                        })?;
                    continue;
                }
                return Err(err);
            }
            if (returned_bytes as usize) < header_offset || (returned_bytes as usize) > total_bytes
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid job process list return length",
                ));
            }
            let base = storage.as_ptr().cast::<u8>();
            let list = unsafe { &*base.cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
            if list.NumberOfAssignedProcesses > list.NumberOfProcessIdsInList {
                slots = (list.NumberOfAssignedProcesses as usize)
                    .max(slots.saturating_mul(2))
                    .min(65_536);
                if slots < list.NumberOfAssignedProcesses as usize {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "job process list exceeded bound",
                    ));
                }
                continue;
            }
            let count = list.NumberOfProcessIdsInList as usize;
            let max_in_buffer = (total_bytes - header_offset) / std::mem::size_of::<usize>();
            let max_in_returned =
                (returned_bytes as usize - header_offset) / std::mem::size_of::<usize>();
            if count > slots || count > max_in_buffer || count > max_in_returned {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "job process list count exceeded buffer bounds",
                ));
            }
            let pid_ptr = unsafe { base.add(header_offset).cast::<usize>() };
            let slice = unsafe { std::slice::from_raw_parts(pid_ptr, count) };
            let mut pids = Vec::with_capacity(count);
            for &pid in slice {
                if let Ok(pid32) = u32::try_from(pid) {
                    pids.push(pid32);
                }
            }
            return Ok(pids);
        }
    }

    /// Terminate every process currently assigned to this Job Object.
    ///
    /// # Errors
    /// Returns an OS error if `TerminateJobObject` fails.
    pub fn terminate(&self, exit_code: u32) -> io::Result<()> {
        let ok = unsafe { TerminateJobObject(self.handle.as_raw_handle() as _, exit_code) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Terminate every process in the Job Object and wait until zero active PIDs remain.
    ///
    /// # Errors
    /// Returns an OS error if termination or inspection fails, or `TimedOut` if any member
    /// remains alive past `timeout`.
    pub fn terminate_and_wait(&self, exit_code: u32, timeout: Duration) -> io::Result<()> {
        self.terminate(exit_code)?;
        let started = Instant::now();
        loop {
            if self.active_pids()?.is_empty() {
                return Ok(());
            }
            if started.elapsed() >= timeout {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "job object still has live member processes",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for JobObject {
    fn drop(&mut self) {
        let _ = unsafe { TerminateJobObject(self.handle.as_raw_handle() as _, 1) };
    }
}

fn resume_process_threads(pid: u32) -> io::Result<()> {
    let snap_raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snap_raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let _snap = unsafe { OwnedHandle::from_raw_handle(snap_raw as _) };
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut ok = unsafe { Thread32First(snap_raw, &mut entry) };
    let mut resumed = 0usize;
    while ok != 0 {
        if entry.th32OwnerProcessID == pid {
            let thread_raw = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread_raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            let _thread = unsafe { OwnedHandle::from_raw_handle(thread_raw as _) };
            let prev = unsafe { ResumeThread(thread_raw) };
            if prev == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            resumed += 1;
        }
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        ok = unsafe { Thread32Next(snap_raw, &mut entry) };
    }
    if resumed == 0 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "suspended child process has no resumable threads",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn pid_is_alive(pid: u32) -> bool {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe {
            CloseHandle(handle);
        }
        ok != 0 && code == STILL_ACTIVE as u32
    }

    #[test]
    fn continuous_uptime_is_nondecreasing() {
        let first = continuous_uptime().unwrap();
        assert!(first > Duration::ZERO);
        std::thread::sleep(Duration::from_millis(25));
        let second = continuous_uptime().unwrap();
        assert!(second >= first);
    }

    #[test]
    fn job_object_terminates_child_and_grandchild_tree() {
        let job = JobObject::new().unwrap();
        let mut child = cadre_process::command("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$p = Start-Process -FilePath 'powershell' -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru; Write-Output $p.Id; [Console]::Out.Flush(); Start-Sleep -Seconds 60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(job.assign_process(child.as_raw_handle()).unwrap());
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let grandchild_pid: u32 = line.trim().parse().expect("grandchild pid on stdout");
        let child_pid = child.id();
        let pids = job.active_pids().unwrap();
        assert!(
            pids.contains(&child_pid) && pids.contains(&grandchild_pid),
            "expected both child {child_pid} and grandchild {grandchild_pid} in job pids {pids:?}"
        );

        job.terminate_and_wait(1, Duration::from_secs(5)).unwrap();
        let _ = child.wait();
        assert!(job.active_pids().unwrap().is_empty());
        assert!(
            !pid_is_alive(grandchild_pid),
            "grandchild {grandchild_pid} should be dead after job termination"
        );
    }

    #[test]
    fn job_object_assign_and_resume_suspended_child_reaps_grandchild() {
        use std::os::windows::process::CommandExt as _;
        let job = JobObject::new().unwrap();
        let mut child = cadre_process::command("powershell")
            .creation_flags(SUSPENDED_NO_WINDOW_FLAGS)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$p = Start-Process -FilePath 'powershell' -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru; Write-Output $p.Id; [Console]::Out.Flush(); Start-Sleep -Seconds 60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let child_pid = child.id();
        job.assign_and_resume(child.as_raw_handle(), child_pid)
            .unwrap();
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let grandchild_pid: u32 = line.trim().parse().expect("grandchild pid on stdout");
        let pids = job.active_pids().unwrap();
        assert!(
            pids.contains(&child_pid) && pids.contains(&grandchild_pid),
            "expected both child {child_pid} and grandchild {grandchild_pid} in job pids {pids:?}"
        );
        job.terminate_and_wait(1, Duration::from_secs(5)).unwrap();
        let _ = child.wait();
        assert!(job.active_pids().unwrap().is_empty());
        assert!(!pid_is_alive(grandchild_pid));
    }

    #[test]
    fn job_object_drop_terminates_running_child() {
        let mut child = cadre_process::command("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        {
            let job = JobObject::new().unwrap();
            assert!(job.assign_process(child.as_raw_handle()).unwrap());
            assert!(job.active_pids().unwrap().contains(&pid));
        }
        let status = child.wait().unwrap();
        assert!(!status.success());
        assert!(!pid_is_alive(pid));
    }
}
