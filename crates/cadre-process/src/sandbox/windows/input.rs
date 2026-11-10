//! A capability authenticated over the runtime's private stdout binds the input reader.

use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read as _, Write as _};
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED,
    GENERIC_READ, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_WRITE_DATA, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, SetNamedPipeHandleState,
    WaitNamedPipeW, PIPE_NOWAIT, PIPE_REJECT_REMOTE_CLIENTS, PIPE_WAIT,
};

const TOKEN_LEN: usize = 64;

fn pipe_name(name: &std::ffi::OsStr) -> io::Result<Vec<u16>> {
    let text = name
        .to_str()
        .ok_or_else(|| io::Error::other("invalid sandbox pipe name"))?;
    let suffix = text
        .strip_prefix(r"\\.\pipe\cadre-sandbox-")
        .ok_or_else(|| io::Error::other("invalid sandbox pipe name"))?;
    if suffix.is_empty() || !suffix.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return Err(io::Error::other("invalid sandbox pipe name"));
    }
    Ok(name.encode_wide().chain(Some(0)).collect())
}

fn set_mode(pipe: &File, mode: u32) -> io::Result<()> {
    // SAFETY: the synchronous pipe is live and mode points to one readable DWORD.
    if unsafe {
        SetNamedPipeHandleState(
            pipe.as_raw_handle(),
            &mode,
            std::ptr::null(),
            std::ptr::null(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn authenticate(pipe: &mut File, expected: &[u8; TOKEN_LEN]) -> io::Result<bool> {
    set_mode(pipe, PIPE_NOWAIT)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut received = [0; TOKEN_LEN];
    let mut count = 0;
    while count < received.len() {
        if Instant::now() >= deadline {
            return Ok(false);
        }
        match pipe.read(&mut received[count..]) {
            Ok(0) => std::thread::sleep(Duration::from_millis(10)),
            Ok(read) => count += read,
            Err(error) if error.raw_os_error() == Some(ERROR_NO_DATA as i32) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => return Ok(false),
            Err(error) => return Err(error),
        }
    }
    // Compare all bytes; rejected peers receive no input or capability bytes.
    Ok(received
        .iter()
        .zip(expected)
        .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
        == 0)
}

pub(super) fn serve(args: Vec<OsString>) -> io::Result<()> {
    let [name, sid] = args.as_slice() else {
        return Err(io::Error::other("expected sandbox pipe name and SID"));
    };
    let name = pipe_name(name)?;
    let sid = sid
        .to_str()
        .ok_or_else(|| io::Error::other("invalid sandbox SID"))?;
    if !sid.is_empty()
        && (!sid.starts_with("S-1-") || !sid[4..].bytes().all(|c| c.is_ascii_digit() || c == b'-'))
    {
        return Err(io::Error::other("invalid sandbox SID"));
    }
    // FILE_WRITE_DATA permits the authentication response without FILE_CREATE_PIPE_INSTANCE,
    // which is included in GENERIC_WRITE. The capability never travels through argv or a file.
    let extra = if sid.is_empty() {
        String::new()
    } else {
        format!("(A;;0x80000002;;;{sid})")
    };
    let descriptor: Vec<u16> = format!("D:P(A;;GA;;;SY)(A;;GA;;;OW){extra}")
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut security = std::ptr::null_mut();
    // SAFETY: descriptor is terminated; the output allocation is released after pipe creation.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor.as_ptr(),
            SDDL_REVISION_1,
            &mut security,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: security,
        bInheritHandle: 0,
    };
    // SAFETY: all pointers stay live; the pipe is local, synchronous, and not inheritable.
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65536,
            0,
            30000,
            &attributes,
        )
    };
    let error = io::Error::last_os_error();
    // SAFETY: this allocation came from the SDDL converter.
    unsafe { LocalFree(security) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(error);
    }
    // SAFETY: this process exclusively owns the newly created handle.
    let mut pipe = unsafe { File::from_raw_handle(handle) };
    io::stdout().write_all(b"ready\n")?;
    io::stdout().flush()?;
    let mut source = io::stdin().lock();
    let mut expected = [0; TOKEN_LEN];
    source.read_exact(&mut expected)?;
    if !expected.iter().all(u8::is_ascii_hexdigit) {
        return Err(io::Error::other("invalid sandbox input capability"));
    }
    loop {
        set_mode(&pipe, PIPE_WAIT)?;
        // SAFETY: pipe is live and synchronous; a client may already be connected.
        if unsafe { ConnectNamedPipe(pipe.as_raw_handle(), std::ptr::null_mut()) } == 0 {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(code) if code == ERROR_PIPE_CONNECTED as i32 => {}
                Some(code)
                    if code == ERROR_NO_DATA as i32 || code == ERROR_PIPE_NOT_CONNECTED as i32 =>
                {
                    disconnect(&pipe)?;
                    continue;
                }
                _ => return Err(error),
            }
        }
        if authenticate(&mut pipe, &expected)? {
            break;
        }
        disconnect(&pipe)?;
    }
    set_mode(&pipe, PIPE_WAIT)?;
    if let Err(error) = io::copy(&mut source, &mut pipe) {
        if error.kind() != io::ErrorKind::BrokenPipe {
            return Err(error);
        }
    }
    // SAFETY: wait for consumption before closing the authenticated stream.
    unsafe { FlushFileBuffers(pipe.as_raw_handle()) };
    Ok(())
}

fn disconnect(pipe: &File) -> io::Result<()> {
    // SAFETY: discard an unauthenticated connection before releasing private bytes.
    if unsafe { DisconnectNamedPipe(pipe.as_raw_handle()) } == 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_PIPE_NOT_CONNECTED as i32) {
            return Err(error);
        }
    }
    Ok(())
}

pub(super) fn connect(name: &std::ffi::OsStr) -> io::Result<File> {
    let name = pipe_name(name)?;
    let mut random = [0_u8; TOKEN_LEN / 2];
    // SAFETY: random is writable; the preferred RNG needs no algorithm handle.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            random.as_mut_ptr(),
            random.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!(
            "sandbox capability RNG failed: {status}"
        )));
    }
    let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    // This frame precedes agent output, on the runtime-owned output pipe. The broker consumes
    // it privately and sends the capability to the pipe server through its inherited stdin.
    writeln!(io::stdout().lock(), "CADRE_SANDBOX_INPUT:{token}")?;
    io::stdout().flush()?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let handle = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "sandbox input pipe stayed busy",
            ));
        }
        // SAFETY: terminated local name; the broker confirms creation before launching us.
        if unsafe { WaitNamedPipeW(name.as_ptr(), remaining.as_millis().max(1) as u32) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: read/data-write only, with ownership transferred below. Availability does not
        // reserve the instance, so retry if another reader wins between these two API calls.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | FILE_WRITE_DATA,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            break handle;
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_PIPE_BUSY as i32) {
            return Err(error);
        }
    };
    // SAFETY: this process exclusively owns the successful CreateFileW handle.
    let mut pipe = unsafe { File::from_raw_handle(handle) };
    pipe.write_all(token.as_bytes())?;
    Ok(pipe)
}
