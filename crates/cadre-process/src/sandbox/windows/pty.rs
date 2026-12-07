//! In-sandbox ConPTY executor for Windows.
//!
//! `srt-win.exe exec` starts its child under the restricted `srt-sandbox` account with piped
//! stdio, so an outer ConPTY cannot cross the `CreateProcessWithLogonW` boundary. Instead, the
//! inner `--cadre-sandbox-exec --pty <cols>x<rows>` helper allocates a real ConPTY inside the
//! sandbox, attaches the requested program to it inside a dedicated kill-on-close Job Object,
//! demultiplexes framed input/resize packets from the authenticated input pipe, and drains every
//! ConPTY output byte to stdout before exiting with the child's own exit code.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read as _, Write as _};
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};
use std::sync::{Arc, Mutex};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, S_OK};
use windows_sys::Win32::Storage::FileSystem::ReadFile;
use windows_sys::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, GetStdHandle, ResizePseudoConsole, COORD, HPCON,
    STD_INPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use super::runtime_owns_env;
use crate::sandbox::{PTY_FRAME_DATA, PTY_FRAME_EOF, PTY_FRAME_RESIZE};

/// Maximum payload accepted in a single PTY data frame (1 MiB).
const MAX_PTY_FRAME_BYTES: usize = 1_048_576;

/// Parse `<cols>x<rows>` into a positive `COORD` accepted by ConPTY.
pub(super) fn parse_pty_size(spec: &str) -> io::Result<(i16, i16)> {
    let (cols, rows) = spec
        .split_once('x')
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid sandbox PTY size"))?;
    let cols: u16 = cols
        .parse()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid sandbox PTY columns"))?;
    let rows: u16 = rows
        .parse()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid sandbox PTY rows"))?;
    if cols == 0 || rows == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "sandbox PTY dimensions must be positive",
        ));
    }
    let cols = i16::try_from(cols.min(i16::MAX as u16)).unwrap_or(i16::MAX);
    let rows = i16::try_from(rows.min(i16::MAX as u16)).unwrap_or(i16::MAX);
    Ok((cols, rows))
}

struct PseudoConsole(HPCON);

// SAFETY: HPCON is an opaque kernel pseudoconsole handle; access is serialized behind a Mutex so
// ResizePseudoConsole and ClosePseudoConsole never run concurrently.
unsafe impl Send for PseudoConsole {}

impl PseudoConsole {
    fn resize(&self, cols: u16, rows: u16) {
        let size = COORD {
            X: i16::try_from(cols.clamp(1, i16::MAX as u16)).unwrap_or(i16::MAX),
            Y: i16::try_from(rows.clamp(1, i16::MAX as u16)).unwrap_or(i16::MAX),
        };
        // SAFETY: `self.0` is live while held inside the Mutex before `take()`/`Drop`.
        let _ = unsafe { ResizePseudoConsole(self.0, size) };
    }
}

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        // SAFETY: `self.0` was created by `CreatePseudoConsole` and is closed exactly once here.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

fn create_pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = std::ptr::null_mut();
    let mut write: HANDLE = std::ptr::null_mut();
    // SAFETY: both output pointers are writable; handles are non-inheritable by default.
    if unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: unique ownership of both newly created OS pipe handles transfers here.
    Ok(unsafe {
        (
            OwnedHandle::from_raw_handle(read),
            OwnedHandle::from_raw_handle(write),
        )
    })
}

fn create_child_job() -> io::Result<OwnedHandle> {
    // SAFETY: anonymous non-inheritable job object.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` permits zero initialization.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let size = u32::try_from(std::mem::size_of_val(&limits)).expect("job limits fit in DWORD");
    // SAFETY: `job` is live and `limits` matches `size`.
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size,
        )
    };
    if configured == 0 {
        let error = io::Error::last_os_error();
        // SAFETY: closing the unconfigured handle releases it cleanly.
        unsafe { CloseHandle(job) };
        return Err(error);
    }
    // SAFETY: unique ownership of the configured job handle transfers here.
    Ok(unsafe { OwnedHandle::from_raw_handle(job) })
}

/// Encode a single argument using Windows `CommandLineToArgvW` / MSVCRT escaping rules.
fn push_windows_arg(out: &mut String, arg: &str, force_quote: bool) {
    let needs_quotes =
        force_quote || arg.is_empty() || arg.chars().any(|c| c == ' ' || c == '\t' || c == '"');
    if !needs_quotes {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
}

pub(super) fn build_command_line(program: &str, argv: &[String]) -> io::Result<Vec<u16>> {
    if program.is_empty() || program.contains('\0') || program.contains('"') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid sandbox PTY executable path",
        ));
    }
    let mut cmd = String::new();
    // Quote argv[0] whenever it contains whitespace or is an explicit path so CreateProcessW
    // never mis-splits spaces when `lpApplicationName` is null.
    let quote_program = program.contains(' ') || program.contains('\t');
    if quote_program {
        cmd.push('"');
        cmd.push_str(program);
        cmd.push('"');
    } else {
        cmd.push_str(program);
    }
    for arg in argv {
        if arg.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "sandbox PTY argument contains a NUL byte",
            ));
        }
        cmd.push(' ');
        push_windows_arg(&mut cmd, arg, false);
    }
    Ok(cmd.encode_utf16().chain(Some(0)).collect())
}

/// Merge the sandbox account's runtime environment with non-runtime-owned overrides from the
/// authenticated prefix, producing a sorted UTF-16 `CREATE_UNICODE_ENVIRONMENT` block.
pub(super) fn build_environment_block(overlay: &BTreeMap<String, String>) -> Vec<u16> {
    let mut merged: BTreeMap<String, (OsString, OsString)> = BTreeMap::new();
    for (key, value) in std::env::vars_os() {
        let sort_key = key.to_string_lossy().to_ascii_uppercase();
        merged.insert(sort_key, (key, value));
    }
    for (key, value) in overlay {
        if runtime_owns_env(key) || key.is_empty() || key.contains('=') || key.contains('\0') {
            continue;
        }
        if value.contains('\0') {
            continue;
        }
        let sort_key = key.to_ascii_uppercase();
        merged.insert(sort_key, (OsString::from(key), OsString::from(value)));
    }
    let mut block = Vec::new();
    for (_, (key, value)) in merged {
        block.extend(key.encode_wide());
        block.push(b'=' as u16);
        block.extend(value.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

/// Read directly from either the authenticated named pipe or inherited `STD_INPUT_HANDLE` without
/// closing an unowned standard handle on drop.
enum FrameSource {
    Pipe(File),
    StdIn(HANDLE),
}

// SAFETY: `STD_INPUT_HANDLE` is a process-wide OS handle moved solely to the dedicated input pump
// thread; `File` is already `Send`.
unsafe impl Send for FrameSource {}

impl FrameSource {
    fn read_exact(&mut self, buf: &mut [u8]) -> io::Result<bool> {
        let mut offset = 0;
        while offset < buf.len() {
            match self {
                Self::Pipe(file) => match file.read(&mut buf[offset..]) {
                    Ok(0) => return Ok(false),
                    Ok(n) => offset += n,
                    Err(err) if err.kind() == io::ErrorKind::BrokenPipe => return Ok(false),
                    Err(err) => return Err(err),
                },
                Self::StdIn(handle) => {
                    let mut read = 0u32;
                    let chunk = u32::try_from(buf.len() - offset).unwrap_or(u32::MAX);
                    // SAFETY: `buf[offset..]` is writable for `chunk` bytes and `handle` is live.
                    let ok = unsafe {
                        ReadFile(
                            *handle,
                            buf[offset..].as_mut_ptr(),
                            chunk,
                            &mut read,
                            std::ptr::null_mut(),
                        )
                    };
                    if ok == 0 {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::BrokenPipe {
                            return Ok(false);
                        }
                        return Err(err);
                    }
                    if read == 0 {
                        return Ok(false);
                    }
                    offset += read as usize;
                }
            }
        }
        Ok(true)
    }
}

fn spawn_attached_process(
    program: &str,
    argv: &[String],
    env: &BTreeMap<String, String>,
    hpc: HPCON,
    child_job: &OwnedHandle,
) -> io::Result<OwnedHandle> {
    let application: Option<Vec<u16>> = (program.contains('\\') || program.contains('/'))
        .then(|| program.encode_utf16().chain(Some(0)).collect());
    let mut command_line = build_command_line(program, argv)?;
    let env_block = build_environment_block(env);

    let mut attr_bytes: usize = 0;
    // SAFETY: first call queries the required attribute list byte size for 1 entry.
    unsafe {
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attr_bytes);
    }
    if attr_bytes == 0 {
        return Err(io::Error::last_os_error());
    }
    // Allocate with pointer alignment so the OS attribute list satisfies alignment requirements.
    let word_count = attr_bytes.div_ceil(std::mem::size_of::<usize>());
    let mut attr_storage = vec![0usize; word_count];
    let attr_list: LPPROC_THREAD_ATTRIBUTE_LIST = attr_storage.as_mut_ptr().cast();
    // SAFETY: `attr_storage` holds at least `attr_bytes` bytes with pointer alignment.
    if unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_bytes) } == 0 {
        return Err(io::Error::last_os_error());
    }
    struct AttrGuard(LPPROC_THREAD_ATTRIBUTE_LIST);
    impl Drop for AttrGuard {
        fn drop(&mut self) {
            // SAFETY: balances the successful `InitializeProcThreadAttributeList` above.
            unsafe { DeleteProcThreadAttributeList(self.0) };
        }
    }
    let _attr_guard = AttrGuard(attr_list);

    // SAFETY: `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE` takes the raw `HPCON` value directly as
    // `lpValue` with `cbSize = size_of::<HPCON>()`.
    if unsafe {
        UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            hpc as *const std::ffi::c_void,
            std::mem::size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    // SAFETY: `STARTUPINFOEXW` permits zero initialization.
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb =
        u32::try_from(std::mem::size_of::<STARTUPINFOEXW>()).expect("STARTUPINFOEXW fits in DWORD");
    // Explicitly clear stdio handles so CreateProcessW does not copy the executor's piped stdio
    // handles into the child PEB instead of binding the child to the newly created ConPTY.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = std::ptr::null_mut();
    startup.StartupInfo.hStdOutput = std::ptr::null_mut();
    startup.StartupInfo.hStdError = std::ptr::null_mut();
    startup.lpAttributeList = attr_list;

    let mut info: PROCESS_INFORMATION = PROCESS_INFORMATION::default();
    let app_ptr = application.as_ref().map_or(std::ptr::null(), Vec::as_ptr);
    // SAFETY: all buffers remain live for the synchronous `CreateProcessW` call. Starting
    // suspended ensures the child joins `child_job` before executing its first instruction.
    let created = unsafe {
        CreateProcessW(
            app_ptr,
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            env_block.as_ptr().cast(),
            std::ptr::null(),
            &startup.StartupInfo,
            &mut info,
        )
    };
    if created == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: transfer both newly created kernel handles into RAII wrappers immediately.
    let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
    let thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };

    // SAFETY: both handles are live; if job assignment fails, terminate the suspended child so
    // it never runs outside custody.
    if unsafe { AssignProcessToJobObject(child_job.as_raw_handle(), process.as_raw_handle()) } == 0
    {
        let error = io::Error::last_os_error();
        unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        return Err(error);
    }
    // SAFETY: child is safely assigned to `child_job`; resume its primary thread now.
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let error = io::Error::last_os_error();
        unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        return Err(error);
    }
    drop(thread);
    Ok(process)
}

pub(super) fn run_exec_pty(
    program: &str,
    argv: &[String],
    env: &BTreeMap<String, String>,
    cols: i16,
    rows: i16,
    input: Option<File>,
) -> io::Result<i32> {
    let (pty_in_read, pty_in_write) = create_pipe()?;
    let (pty_out_read, pty_out_write) = create_pipe()?;

    let mut hpc: HPCON = 0;
    // SAFETY: both pipe handles are valid; `dwFlags = 0` avoids ConPTY's startup cursor-position
    // DSR query so headless/unattached sessions never stall on startup.
    let hr = unsafe {
        CreatePseudoConsole(
            COORD { X: cols, Y: rows },
            pty_in_read.as_raw_handle(),
            pty_out_write.as_raw_handle(),
            0,
            &mut hpc,
        )
    };
    if hr != S_OK {
        return Err(io::Error::from_raw_os_error(hr));
    }
    // Drop the ConPTY-facing pipe ends immediately; ConPTY duplicated them, and keeping copies
    // here would prevent `pty_out_read` from observing EOF when the pseudoconsole closes.
    drop(pty_in_read);
    drop(pty_out_write);

    let pseudoconsole = Arc::new(Mutex::new(Some(PseudoConsole(hpc))));
    let child_job = create_child_job()?;
    let process = match spawn_attached_process(program, argv, env, hpc, &child_job) {
        Ok(process) => process,
        Err(error) => {
            // Release our pipe ends before closing ConPTY so ClosePseudoConsole never waits on
            // an undrained pipe buffer.
            drop(pty_out_read);
            drop(pty_in_write);
            drop(
                pseudoconsole
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take(),
            );
            return Err(io::Error::new(
                error.kind(),
                format!("could not start reply command shell: {error}"),
            ));
        }
    };

    // Output pump: must stay active while `ClosePseudoConsole` runs so ConPTY can flush its
    // remaining buffer and close `pty_out_write` without deadlocking. If the broker's stdout
    // pipe breaks early, keep draining `pty_out_read` to EOF (discarding bytes) so closing
    // ConPTY can still complete.
    let out_thread = std::thread::Builder::new()
        .name("cadre-sandbox-pty-out".into())
        .spawn(move || {
            let mut reader = File::from(pty_out_read);
            let mut stdout = io::stdout();
            let mut buf = [0u8; 8192];
            let mut stdout_broken = false;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if !stdout_broken
                            && (stdout.write_all(&buf[..n]).is_err() || stdout.flush().is_err())
                        {
                            stdout_broken = true;
                        }
                    }
                    Err(_) => break,
                }
            }
            if !stdout_broken {
                let _ = stdout.flush();
            }
        })?;

    // Keep `pty_in_write` alive until `ClosePseudoConsole`: closing ConPTY's input pipe early
    // causes `conhost.exe` to treat the terminal as closed and send `STATUS_CONTROL_C_EXIT`.
    let pty_in_holder = Arc::new(Mutex::new(Some(File::from(pty_in_write))));

    // Input pump: decodes framed stdin packets (`DATA`, `RESIZE`, `EOF`) from the broker.
    let source = match input {
        Some(file) => FrameSource::Pipe(file),
        // SAFETY: inspecting the inherited standard input handle without taking ownership.
        None => FrameSource::StdIn(unsafe { GetStdHandle(STD_INPUT_HANDLE) }),
    };
    let resize_target = Arc::clone(&pseudoconsole);
    let pty_in_writer = Arc::clone(&pty_in_holder);
    let _in_thread = std::thread::Builder::new()
        .name("cadre-sandbox-pty-in".into())
        .spawn(move || {
            let mut source = source;
            let mut tag = [0u8; 1];
            let mut payload = Vec::new();
            while let Ok(true) = source.read_exact(&mut tag) {
                match tag[0] {
                    PTY_FRAME_DATA => {
                        let mut len_bytes = [0u8; 4];
                        if !matches!(source.read_exact(&mut len_bytes), Ok(true)) {
                            break;
                        }
                        let len = u32::from_le_bytes(len_bytes) as usize;
                        if len > MAX_PTY_FRAME_BYTES {
                            break;
                        }
                        payload.resize(len, 0);
                        if len > 0 && !matches!(source.read_exact(&mut payload), Ok(true)) {
                            break;
                        }
                        if len > 0 {
                            let mut guard = pty_in_writer
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            let Some(pty_in) = guard.as_mut() else {
                                break;
                            };
                            if pty_in.write_all(&payload).is_err() {
                                break;
                            }
                        }
                    }
                    PTY_FRAME_RESIZE => {
                        let mut dims = [0u8; 4];
                        if !matches!(source.read_exact(&mut dims), Ok(true)) {
                            break;
                        }
                        let cols = u16::from_le_bytes([dims[0], dims[1]]);
                        let rows = u16::from_le_bytes([dims[2], dims[3]]);
                        if let Some(pc) = resize_target
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .as_ref()
                        {
                            pc.resize(cols, rows);
                        }
                    }
                    PTY_FRAME_EOF => break,
                    _ => break,
                }
            }
        })?;

    // Wait for the primary child to exit, read its real exit status, then terminate every
    // remaining descendant in `child_job` before closing ConPTY and draining all output.
    // SAFETY: `process` is a valid owned process handle.
    let _ = unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) };
    let mut exit_code: u32 = 1;
    // SAFETY: `process` is live and `exit_code` is writable.
    let _ = unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut exit_code) };
    // SAFETY: `child_job` contains only the child and its descendants, not this executor, so
    // terminating it ends lingering background processes while letting us drain ConPTY cleanly.
    unsafe { TerminateJobObject(child_job.as_raw_handle(), exit_code) };
    drop(child_job);
    drop(process);

    // Close ConPTY while `out_thread` is actively draining `pty_out_read`, then join it so every
    // buffered byte reaches stdout before we return.
    let closing = pseudoconsole
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    drop(closing);
    drop(
        pty_in_holder
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take(),
    );
    let _ = out_thread.join();

    Ok(exit_code as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_pty_sizes_and_rejects_bad_ones() {
        assert_eq!(parse_pty_size("80x24").unwrap(), (80, 24));
        assert_eq!(parse_pty_size("121x41").unwrap(), (121, 41));
        assert_eq!(parse_pty_size("65535x65535").unwrap(), (i16::MAX, i16::MAX));
        for bad in ["", "80", "0x24", "80x0", "ax24", "80x24x1", "-1x24"] {
            assert!(parse_pty_size(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn windows_command_line_preserves_spaces_quotes_backslashes_and_unicode() {
        let wide = build_command_line(
            r"C:\Program Files\PowerShell\pwsh.exe",
            &[
                "-NoProfile".into(),
                "-Command".into(),
                r#"Write-Output 'quotes & | > % ! 雪' "inner\"quoted" trailing\"#.into(),
                String::new(),
            ],
        )
        .unwrap();
        let text = String::from_utf16_lossy(&wide[..wide.len() - 1]);
        assert!(text.starts_with(r#""C:\Program Files\PowerShell\pwsh.exe" -NoProfile -Command "#));
        assert!(text.ends_with(r#" """#), "{text}");
        assert!(text.contains("雪"), "{text}");
    }

    #[test]
    fn environment_block_overlays_non_runtime_vars_and_drops_runtime_owned_ones() {
        let mut overlay = BTreeMap::new();
        overlay.insert("CADRE_PTY_TEST_SETTING".into(), "custom-val".into());
        overlay.insert("HTTPS_PROXY".into(), "attacker-proxy".into());
        let block = build_environment_block(&overlay);
        assert!(block.ends_with(&[0, 0]));
        let entries: Vec<String> = block
            .split(|&c| c == 0)
            .filter(|s| !s.is_empty())
            .map(String::from_utf16_lossy)
            .collect();
        assert!(entries
            .iter()
            .any(|e| e == "CADRE_PTY_TEST_SETTING=custom-val"));
        assert!(!entries.iter().any(|e| e == "HTTPS_PROXY=attacker-proxy"));
    }
}
