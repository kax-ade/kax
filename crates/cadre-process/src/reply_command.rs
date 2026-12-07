//! The ConPTY child is a small native supervisor, not the requested shell. It joins its own
//! kill-on-close job before that shell exists. Killing the held supervisor handle or losing the
//! daemon therefore ends every descendant, without a spawn/assign race or a recycled-PID signal.

use std::io::{self, Write as _};
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};
use std::sync::Arc;

use windows_sys::Win32::Foundation::{
    CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, WaitForSingleObject, INFINITE,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

pub const HELPER_ARG: &str = "--cadre-reply-command";

/// Native helper argv, including the daemon's exact process identity. Its creation time prevents
/// opening a recycled parent PID if the daemon exits before the supervisor starts.
pub fn helper_args(program: &str, args: &[String]) -> io::Result<Vec<String>> {
    let (pid, born) = current_process_identity()?;
    let mut out = vec![
        HELPER_ARG.into(),
        pid.to_string(),
        born.to_string(),
        program.into(),
    ];
    out.extend_from_slice(args);
    Ok(out)
}

/// Return the calling process's `(pid, creation_time)` pair for recycled-PID-safe parent watching.
pub(crate) fn current_process_identity() -> io::Result<(u32, u64)> {
    // SAFETY: this pseudo-handle denotes the calling process and stays valid throughout the call.
    let born = creation_time(unsafe { GetCurrentProcess() })?;
    Ok((std::process::id(), born))
}

/// Dispatch before clap and the async runtime. Arguments are native argv, never a shell script
/// containing another command. The supervisor inherits only the shell's allowlisted environment.
pub fn dispatch_helper() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(HELPER_ARG)) {
        return;
    }
    let result: io::Result<()> = (|| {
        let parent = parent_handle(&mut args)?;
        let program = args
            .next()
            .filter(|program| !program.is_empty())
            .ok_or_else(|| io::Error::other("missing reply command shell"))?;
        let job = Arc::new(own_job()?);
        let watched_job = Arc::clone(&job);
        std::thread::Builder::new()
            .name("cadre-reply-parent".into())
            .spawn(move || {
                // SAFETY: both handles are owned by this thread. A signalled parent is dead, including
                // when it died before this wait began. Never signal by PID.
                // A failed wait also ends custody; it must not leave an unwatched command running.
                let _ = unsafe { WaitForSingleObject(parent.as_raw_handle(), INFINITE) };
                unsafe { TerminateJobObject(watched_job.as_raw_handle(), 1) };
            })?;
        // portable-pty deliberately puts INVALID_HANDLE_VALUE in STARTUPINFO's stdio fields.
        // Open the attached console explicitly rather than forwarding those values to the shell.
        let input = console(r"\\.\CONIN$")?;
        let output = console(r"\\.\CONOUT$")?;
        let error = output.try_clone()?;
        let code = match crate::command(program)
            .args(args)
            .stdin(input)
            .stdout(output)
            .stderr(error)
            .status()
        {
            Ok(status) => status.code().unwrap_or(1),
            Err(error) => {
                report_error(format_args!("could not start reply command shell: {error}"));
                1
            }
        };
        // SAFETY: this process owns and belongs to the job. Termination gives the supervisor the
        // shell's exit code and also ends background children which redirected their terminals.
        if unsafe { TerminateJobObject(job.as_raw_handle(), code as u32) } == 0 {
            let error = io::Error::last_os_error();
            // Process exit closes all job handles, including the parent watcher's copy.
            return Err(error);
        }
        // TerminateJobObject includes this process. Never continue normal CLI startup.
        std::process::exit(code);
    })();
    if let Err(error) = result {
        report_error(format_args!(
            "could not guard reply command lifetime: {error}"
        ));
    }
    std::process::exit(1);
}

fn console(device: &str) -> io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(device)
}

fn report_error(message: std::fmt::Arguments<'_>) {
    // Keep redirected stderr (for CLI embedding) when present. ConPTY starts this supervisor
    // with an invalid stderr handle, so its own diagnostics need the console fallback too.
    // SAFETY: GetStdHandle only inspects this process's standard handle; ownership stays here.
    let inherited = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    if !inherited.is_null()
        && inherited != INVALID_HANDLE_VALUE
        && writeln!(std::io::stderr(), "{message}").is_ok()
    {
        return;
    }
    if let Ok(mut output) = console(r"\\.\CONOUT$") {
        let _ = writeln!(output, "{message}");
    }
}

fn own_job() -> io::Result<OwnedHandle> {
    // SAFETY: no name or security attributes; the handle is not inheritable.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: this C structure permits zero initialization and remains live throughout the call.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let size = u32::try_from(std::mem::size_of_val(&limits)).expect("job structure fits in DWORD");
    // SAFETY: a valid job and a pointer/size pair describing exactly `limits`.
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size,
        )
    };
    // No user command has started. Incompatible enclosing jobs refuse, rather than running a
    // command without custody. No BREAKAWAY flags are enabled on this job.
    // SAFETY: both handles denote live kernel objects belonging to this process.
    if configured == 0 || unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
        let error = io::Error::last_os_error();
        // SAFETY: assignment failed; this process does not belong to the new job.
        unsafe { CloseHandle(job) };
        return Err(error);
    }
    // SAFETY: unique ownership of a successful CreateJobObjectW result is transferred once.
    Ok(unsafe { OwnedHandle::from_raw_handle(job) })
}

fn creation_time(process: HANDLE) -> io::Result<u64> {
    let mut born = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: caller supplies a live process handle; all output structures are writable.
    if unsafe { GetProcessTimes(process, &mut born, &mut exited, &mut kernel, &mut user) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((u64::from(born.dwHighDateTime) << 32) | u64::from(born.dwLowDateTime))
}

fn parent_handle(args: &mut impl Iterator<Item = std::ffi::OsString>) -> io::Result<OwnedHandle> {
    let invalid = || io::Error::other("invalid reply command parent identity");
    let pid = args.next().ok_or_else(invalid)?;
    let born = args.next().ok_or_else(invalid)?;
    open_parent_handle(&pid, &born)
}

/// Open a non-inheritable handle to a specific parent process verified by creation time.
pub(crate) fn open_parent_handle(
    pid: &std::ffi::OsStr,
    born: &std::ffi::OsStr,
) -> io::Result<OwnedHandle> {
    let invalid = || io::Error::other("invalid reply command parent identity");
    let pid: u32 = pid
        .to_str()
        .and_then(|s| s.parse().ok())
        .ok_or_else(invalid)?;
    let born: u64 = born
        .to_str()
        .and_then(|s| s.parse().ok())
        .ok_or_else(invalid)?;
    // SAFETY: OpenProcess returns a noninheritable handle to this exact process object.
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: transfer the sole OpenProcess result so every error path closes it.
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    if creation_time(handle.as_raw_handle())? != born
        // SAFETY: the owned handle is live; zero timeout only inspects its state.
        || unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0
    {
        return Err(invalid());
    }
    Ok(handle)
}
