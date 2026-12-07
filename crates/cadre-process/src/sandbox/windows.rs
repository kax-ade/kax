//! The launch supervisor owns its whole job before starting Node. Killing the supervisor closes
//! the only job handle, including when Node is still initializing the runtime.

use std::ffi::OsString;
use std::io;
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};
use std::os::windows::process::CommandExt as _;
use std::sync::Arc;

mod input;
mod pty;

use base64::Engine as _;
use windows_sys::Win32::Foundation::{CloseHandle, DuplicateHandle, HANDLE};
use windows_sys::Win32::Globalization::{CompareStringOrdinal, CSTR_EQUAL};
use windows_sys::Win32::Storage::FileSystem::ReadFile;
use windows_sys::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, TerminateProcess, WaitForSingleObject, INFINITE, PROCESS_TERMINATE,
};

/// Safe, duplicate-handle terminator for a Windows child process whose `std::process::Child`
/// is owned by a blocking reaper thread. Terminating the broker closes its kill-on-close Job
/// Object, ending the entire supervised sandbox tree without signalling by PID.
pub struct ProcessKiller(OwnedHandle);

impl std::fmt::Debug for ProcessKiller {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ProcessKiller")
    }
}

impl ProcessKiller {
    pub fn from_child(child: &std::process::Child) -> io::Result<Self> {
        let mut duplicate: HANDLE = std::ptr::null_mut();
        // SAFETY: `child` holds a live process handle; `GetCurrentProcess()` is a pseudo-handle.
        // The duplicated handle is non-inheritable and restricted to `PROCESS_TERMINATE`.
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                child.as_raw_handle(),
                GetCurrentProcess(),
                &mut duplicate,
                PROCESS_TERMINATE,
                0,
                0,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: unique ownership of the duplicated handle transfers here.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(duplicate) }))
    }

    pub fn kill(&self) {
        // SAFETY: `self.0` is a valid non-inheritable process handle with `PROCESS_TERMINATE`.
        // Failing on an already-exited process is harmless and expected.
        let _ = unsafe { TerminateProcess(self.0.as_raw_handle(), 1) };
    }
}

pub(super) fn path_starts_with(path: &std::path::Path, root: &std::path::Path) -> bool {
    let mut parts = path.components();
    root.components().all(|part| {
        let Some(candidate) = parts.next() else {
            return false;
        };
        let left: Vec<u16> = candidate.as_os_str().encode_wide().collect();
        let right: Vec<u16> = part.as_os_str().encode_wide().collect();
        let (Ok(left_len), Ok(right_len)) = (i32::try_from(left.len()), i32::try_from(right.len()))
        else {
            return false;
        };
        // SAFETY: both UTF-16 buffers stay live, their explicit lengths agree, and neither is written.
        unsafe {
            CompareStringOrdinal(left.as_ptr(), left_len, right.as_ptr(), right_len, 1)
                == CSTR_EQUAL
        }
    })
}

/// Dispatch before clap and the async runtime, just like the approval hook. Only the native
/// executable implements these internal entry points; ordinary CLI commands continue unchanged.
pub fn dispatch_helper() {
    let mut args = std::env::args_os().skip(1);
    match args.next().as_deref().and_then(|arg| arg.to_str()) {
        Some("--cadre-sandbox-broker") => run_broker(args.collect()),
        Some("--cadre-sandbox-pipe-server") => {
            let result = input::serve(args.collect());
            if let Err(error) = result {
                eprintln!("could not bridge sandbox input: {error}");
                std::process::exit(1);
            }
            std::process::exit(0);
        }
        Some("--cadre-sandbox-exec") => {
            let result = run_exec(args.collect());
            match result {
                Ok(code) => std::process::exit(code),
                Err(error) => {
                    eprintln!("could not launch sandboxed agent: {error}");
                    std::process::exit(1);
                }
            }
        }
        _ => {}
    }
}

fn own_job() -> io::Result<OwnedHandle> {
    // SAFETY: no security attributes/name; the non-inheritable handle stays in this supervisor.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: this C struct permits zero initialization. The pointer and byte count agree.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let size = std::mem::size_of_val(&limits) as u32;
    // SAFETY: job is valid and limits is live for this synchronous call.
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size,
        )
    };
    // Assign this supervisor before any child exists; descendants cannot escape a spawn/assign
    // race. Nested-job refusal is an error, never an unguarded launch.
    // SAFETY: both handles denote live objects owned by this process.
    if configured == 0 || unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
        let error = io::Error::last_os_error();
        // SAFETY: assignment failed, so closing cannot terminate this process.
        unsafe { CloseHandle(job) };
        return Err(error);
    }
    // SAFETY: unique ownership of the configured job handle transfers here.
    Ok(unsafe { OwnedHandle::from_raw_handle(job) })
}

fn run_broker(args: Vec<OsString>) -> ! {
    let (parent, rest) = if args.first().and_then(|a| a.to_str()) == Some("--parent") {
        if args.len() < 3 {
            eprintln!("invalid sandbox broker parent identity");
            std::process::exit(1);
        }
        match crate::reply_command::open_parent_handle(&args[1], &args[2]) {
            Ok(parent) => (Some(parent), &args[3..]),
            Err(error) => {
                eprintln!("could not guard Windows sandbox parent lifetime: {error}");
                std::process::exit(1);
            }
        }
    } else {
        (None, args.as_slice())
    };
    let job = match own_job() {
        Ok(job) => Arc::new(job),
        Err(error) => {
            eprintln!("could not guard Windows sandbox lifetime: {error}");
            std::process::exit(1);
        }
    };
    if let Some(parent) = parent {
        let watched_job = Arc::clone(&job);
        if let Err(error) = std::thread::Builder::new()
            .name("cadre-sandbox-parent".into())
            .spawn(move || {
                // SAFETY: both handles are owned by this thread. A signalled parent or failed
                // wait ends the whole broker job immediately so reply commands never outlive
                // a crashed daemon.
                let _ = unsafe { WaitForSingleObject(parent.as_raw_handle(), INFINITE) };
                unsafe { TerminateJobObject(watched_job.as_raw_handle(), 1) };
            })
        {
            eprintln!("could not start sandbox parent watcher: {error}");
            std::process::exit(1);
        }
    }
    let result = rest
        .split_first()
        .ok_or_else(|| io::Error::other("missing sandbox Node executable"))
        .and_then(|(node, args)| {
            let mut command = crate::command(node);
            command.creation_flags(0x0800_0000);
            command.args(args).status()
        });
    let code = match result {
        Ok(status) => status.code().unwrap_or(1),
        Err(error) => {
            eprintln!("could not start sandbox broker: {error}");
            1
        }
    };
    // SAFETY: the supervisor itself belongs to this job. Terminate all members with the child's
    // exit code, including any descendant that kept running after the broker exited.
    unsafe { TerminateJobObject(job.as_raw_handle(), code as u32) };
    // Only reached if the API failed. Process exit still closes the sole kill-on-close handle.
    std::process::exit(code);
}

fn run_exec(args: Vec<OsString>) -> io::Result<i32> {
    let (pty_size, rest) = if args.first().and_then(|a| a.to_str()) == Some("--pty") {
        let spec = args
            .get(1)
            .ok_or_else(|| io::Error::other("missing sandbox PTY size"))?;
        (
            Some(pty::parse_pty_size(&spec.to_string_lossy())?),
            &args[2..],
        )
    } else {
        (None, args.as_slice())
    };
    let (input, payload) = match rest {
        [payload] => (None, payload),
        [pipe, payload] => (Some(input::connect(pipe)?), payload),
        _ => {
            return Err(io::Error::other(
                "expected sandbox input pipe and argv payload",
            ))
        }
    };
    let argv: Vec<String> =
        serde_json::from_str(&payload.to_string_lossy()).map_err(io::Error::other)?;
    let (program, argv) = argv
        .split_first()
        .ok_or_else(|| io::Error::other("empty sandbox argv"))?;
    let mut prefix = Vec::new();
    let mut byte = [0];
    // Read exactly through the prefix's newline; buffering stdin would consume protocol bytes
    // that the real agent must inherit from the original OS handle.
    // SAFETY: this reads the inherited input handle without taking ownership of it.
    let stdin = input.as_ref().map_or_else(
        || unsafe { GetStdHandle(STD_INPUT_HANDLE) },
        |file| file.as_raw_handle(),
    );
    loop {
        let mut read = 0;
        // SAFETY: byte is one writable byte, read is a valid output, and this is a synchronous
        // inherited pipe handle. Rust's stdin is buffered even when read_exact requests one byte.
        if unsafe { ReadFile(stdin, byte.as_mut_ptr(), 1, &mut read, std::ptr::null_mut()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if read == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        if byte[0] == b'\n' {
            break;
        }
        if prefix.len() >= 1_048_576 {
            return Err(io::Error::other("sandbox environment exceeds 1 MiB"));
        }
        prefix.push(byte[0]);
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(prefix)
        .map_err(io::Error::other)?;
    let env: std::collections::BTreeMap<String, String> =
        serde_json::from_slice(&decoded).map_err(io::Error::other)?;
    if let Some((cols, rows)) = pty_size {
        return pty::run_exec_pty(program, argv, &env, cols, rows, input);
    }
    let mut command = crate::command(program);
    command.creation_flags(0x0800_0000);
    command.args(argv);
    if let Some(input) = input {
        command.stdin(input);
    }
    // Ordinary explicit settings override account defaults. Isolation/proxy/trust values and
    // credential sentinels belong to the runtime and are never accepted from the prefix.
    for (key, value) in env {
        if !runtime_owns_env(&key) {
            command.env(key, value);
        }
    }
    // The agent may exit while a background descendant still owns stdout. End its nested job
    // here, before the broker waits for stream EOF, rather than relying on that EOF for cleanup.
    let job = own_job()?;
    let code = command.status()?.code().unwrap_or(1);
    // SAFETY: this executor owns the job and belongs to it. Its termination closes inherited
    // streams in every descendant while preserving the agent's exit status.
    unsafe { TerminateJobObject(job.as_raw_handle(), code as u32) };
    Ok(code)
}

fn runtime_owns_env(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    key.starts_with("GIT_CONFIG_")
        || key.starts_with("CADRE_SANDBOX")
        || ["KEY", "TOKEN", "SECRET", "PASSWORD"]
            .iter()
            .any(|suffix| key == *suffix || key.ends_with(&format!("_{suffix}")))
        || matches!(
            key.as_str(),
            "USERPROFILE"
                | "HOME"
                | "HOMEDRIVE"
                | "HOMEPATH"
                | "APPDATA"
                | "LOCALAPPDATA"
                | "TEMP"
                | "TMP"
                | "TMPDIR"
                | "USERNAME"
                | "USER"
                | "LOGNAME"
                | "HTTP_PROXY"
                | "HTTPS_PROXY"
                | "ALL_PROXY"
                | "NO_PROXY"
                | "PATH"
                | "PATHEXT"
                | "NODE_EXTRA_CA_CERTS"
                | "SSL_CERT_FILE"
                | "SSL_CERT_DIR"
                | "CURL_CA_BUNDLE"
                | "GIT_SSL_CAINFO"
                | "CARGO_HTTP_CAINFO"
                | "NPM_CONFIG_PROXY"
                | "NPM_CONFIG_HTTPS_PROXY"
                | "NPM_CONFIG_NOPROXY"
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE,
    };

    const RUN: &str = "CADRE_TEST_SANDBOX_PROBE";
    const ARGS: &str = "CADRE_TEST_SANDBOX_ARGS";

    fn probe(name: &str) -> Command {
        let mut command = crate::command(std::env::current_exe().unwrap());
        command.creation_flags(0x0800_0000);
        command
            .args(["--exact", name, "--nocapture"])
            .env(RUN, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    #[test]
    fn broker_probe() {
        if std::env::var_os(RUN).is_some() {
            let args: Vec<String> = serde_json::from_str(&std::env::var(ARGS).unwrap()).unwrap();
            run_broker(args.into_iter().map(OsString::from).collect());
        }
    }

    #[test]
    fn exec_probe() {
        if std::env::var_os(RUN).is_some() {
            let mut exec_args: Vec<OsString> = Vec::new();
            if let Ok(pty_size) = std::env::var("CADRE_TEST_SANDBOX_PTY") {
                exec_args.push("--pty".into());
                exec_args.push(pty_size.into());
            }
            exec_args.push(std::env::var(ARGS).unwrap().into());
            let result = run_exec(exec_args);
            match result {
                Ok(code) => std::process::exit(code),
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(1);
                }
            }
        }
    }

    #[test]
    fn echo_probe() {
        if std::env::var_os(RUN).is_some() {
            let mut bytes = Vec::new();
            io::stdin().read_to_end(&mut bytes).unwrap();
            println!(
                "setting={:?};overlay={:?};bytes={bytes:?}",
                std::env::var("CADRE_TEST_SETTING").unwrap(),
                std::env::var("HTTPS_PROXY").unwrap()
            );
        }
    }

    #[test]
    fn hold_probe() {
        if std::env::var_os(RUN).is_some() {
            std::fs::write(
                std::env::var("CADRE_TEST_SANDBOX_PIDFILE").unwrap(),
                std::process::id().to_string(),
            )
            .unwrap();
            loop {
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    }

    #[test]
    fn native_exec_keeps_binary_input_and_respects_the_runtime_environment() {
        let argv = serde_json::json!([
            std::env::current_exe().unwrap(),
            "--exact",
            "sandbox::windows::tests::echo_probe",
            "--nocapture"
        ])
        .to_string();
        let prefix = base64::engine::general_purpose::STANDARD.encode(
            serde_json::json!({"CADRE_TEST_SETTING": "value=one\nsecond", "HTTPS_PROXY": "wrong"})
                .to_string(),
        );
        let mut command = probe("sandbox::windows::tests::exec_probe");
        let mut child = command
            .env(ARGS, argv)
            .env("CADRE_TEST_SETTING", "account default")
            .env("HTTPS_PROXY", "runtime")
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{prefix}").unwrap();
        stdin.write_all(&[0, 255, 10, 13, 128, 65]).unwrap();
        drop(stdin);
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(
            text.contains(
                r#"setting="value=one\nsecond";overlay="runtime";bytes=[0, 255, 10, 13, 128, 65]"#
            ),
            "{text}"
        );
    }

    #[test]
    fn native_exec_runs_windows_batch_entry_points_and_preserves_exit_status() {
        let path =
            std::env::temp_dir().join(format!("cadre sandbox batch '{}.cmd", std::process::id()));
        std::fs::write(&path, "@echo off\r\nexit /b 7\r\n").unwrap();
        let mut command = probe("sandbox::windows::tests::exec_probe");
        let mut child = command
            .env(ARGS, serde_json::json!([path]).to_string())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(b"e30=\n").unwrap();
        let output = child.wait_with_output().unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(
            output.status.code(),
            Some(7),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn the_supervisor_returns_the_child_exit_status() {
        let cmd = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("cmd.exe");
        let output = probe("sandbox::windows::tests::broker_probe")
            .env(
                ARGS,
                serde_json::json!([cmd, "/d", "/c", "exit 7"]).to_string(),
            )
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(7),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn terminating_the_supervisor_ends_its_descendant() {
        let path =
            std::env::temp_dir().join(format!("cadre-sandbox-job-{}.pid", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let args = serde_json::json!([
            std::env::current_exe().unwrap(),
            "--exact",
            "sandbox::windows::tests::hold_probe",
            "--nocapture"
        ]);
        let mut child = probe("sandbox::windows::tests::broker_probe")
            .env(ARGS, args.to_string())
            .env("CADRE_TEST_SANDBOX_PIDFILE", &path)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(pid) = text.parse::<u32>() {
                    break Some(pid);
                }
            }
            if Instant::now() >= deadline || child.try_wait().unwrap().is_some() {
                break None;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let Some(pid) = pid else {
            let _ = child.kill();
            let output = child.wait_with_output().unwrap();
            panic!(
                "sandbox descendant did not start: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        // SAFETY: the PID came from this test's child, and retaining the handle binds its identity
        // even if Windows later recycles the PID. Cleanup can terminate only that exact process.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                0,
                pid,
            )
        };
        assert!(!handle.is_null());
        child.kill().unwrap();
        let _ = child.wait();
        let deadline = Instant::now() + Duration::from_secs(5);
        let stopped = loop {
            let mut code = 259;
            // SAFETY: handle is live and code is writable.
            let queried = unsafe { GetExitCodeProcess(handle, &mut code) };
            if queried != 0 && code != 259 {
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        // SAFETY: terminate only our retained fixture handle on failure; release on both paths.
        unsafe {
            if !stopped {
                TerminateProcess(handle, 1);
            }
            CloseHandle(handle);
        }
        std::fs::remove_file(path).unwrap();
        assert!(stopped, "a sandbox descendant outlived the supervisor");
    }

    #[test]
    fn native_exec_pty_handles_interactive_input_live_resize_and_exit_code() {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let ps = format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe");
        let argv = serde_json::json!([
            ps,
            "-NoLogo",
            "-NoProfile",
            "-Command",
            "$line = [Console]::ReadLine(); Write-Output ('got:' + $line + ':w=' + [Console]::WindowWidth + ':h=' + [Console]::WindowHeight); exit 23"
        ])
        .to_string();
        let prefix = base64::engine::general_purpose::STANDARD
            .encode(serde_json::json!({"CADRE_PTY_SETTING": "ok"}).to_string());
        let mut command = probe("sandbox::windows::tests::exec_probe");
        let mut child = command
            .env(ARGS, argv)
            .env("CADRE_TEST_SANDBOX_PTY", "80x24")
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{prefix}").unwrap();
        stdin
            .write_all(&crate::sandbox::encode_pty_resize(117, 35))
            .unwrap();
        let mut frame = Vec::new();
        crate::sandbox::encode_pty_data(b"hello-conpty\r", &mut frame);
        stdin.write_all(&frame).unwrap();
        stdin.write_all(&crate::sandbox::encode_pty_eof()).unwrap();
        drop(stdin);
        let output = child.wait_with_output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(23),
            "stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(text.contains("got:hello-conpty:w=117:h=35"), "{text:?}");
    }

    #[test]
    fn broker_parent_watcher_rejects_mismatched_creation_time() {
        let cmd = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("cmd.exe");
        let output = probe("sandbox::windows::tests::broker_probe")
            .env(
                ARGS,
                serde_json::json!([
                    "--parent",
                    std::process::id().to_string(),
                    "0",
                    cmd,
                    "/d",
                    "/c",
                    "echo SHOULD_NOT_RUN"
                ])
                .to_string(),
            )
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(!String::from_utf8_lossy(&output.stdout).contains("SHOULD_NOT_RUN"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("parent"));
    }
}
