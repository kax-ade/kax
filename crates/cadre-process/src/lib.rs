//! Starting a child process without handing it a socket it was never meant to have (#1526).
//!
//! **Use [`command`] or [`tokio_command`] wherever the workspace would write `Command::new`.**
//! `crates/clippy.toml` refuses both `Command::new`s outside this crate.
//!
//! # Why
//!
//! macOS cannot create a socket close-on-exec in one call: there is no `SOCK_CLOEXEC` and no
//! `accept4`. So `std`, mio and therefore tokio create the socket first and mark it `FD_CLOEXEC` in
//! a second call. A child forked by **another thread** between those two calls inherits the socket,
//! and keeps it for as long as it lives. Measured on macOS with `std` alone: a thread binding
//! `127.0.0.1:0` in a loop while another spawned `/bin/sh` put a socket into 45 of 2,000 children.
//!
//! `cadred` does exactly this. It binds the loopback server (`cadre-transport`'s `start`) while the
//! detached boot tasks next to it run `codex --version` and `codex app-server`, it binds the PTY
//! approval gate on the first terminal session while other sessions spawn, and it accepts and dials
//! sockets all day while sessions start `git`, vendor CLIs and plugin services. A listener that
//! lands in a long-lived child keeps the port in `LISTEN` after the daemon exits, and the next
//! `cadre up` fails with "address in use"; a connection that lands there never sees its FIN.
//! #1525 hit the same leak in the CLI test harness, where a probe socket ended up in a spawned
//! `cadre` and every `git`/`node`/`codex` below it.
//!
//! # What this does
//!
//! On macOS, a `pre_exec` hook runs in the child after `std` has set up its stdio and just before
//! `exec`, and closes every descriptor above 2 that is **not** marked close-on-exec. That is exactly
//! the set the race leaks: a socket caught between its two calls is still unmarked in the child,
//! because the parent marked it after the fork. Everything marked close-on-exec is left alone, as
//! `exec` closes it anyway, and that includes the pipe `std` uses to report a failed `exec` back to
//! the parent, so `spawn` still reports `NotFound` for a missing program. Explicit custody files may be handed to one child through [`inherit_custody_files`],
//! whose later hook preserves only those owned descriptors.
//!
//! The hook makes `std` fork and exec instead of using `posix_spawn`, which costs about 0.7 ms per
//! spawn (measured: 0.66 ms against 1.3-1.4 ms, with a 50 MB or a 1 GB heap alike).
//!
//! Linux and Windows need nothing: Linux creates sockets with `SOCK_CLOEXEC` in one call, and
//! Windows creates them non-inheritable. On every platform but macOS both functions are plain
//! `Command::new`.
//!
//! Terminals do not go through here. `portable-pty` spawns them with its own `pre_exec`, which
//! already closes every descriptor above 2.
//!
//! The Gemini ACP agent does go through here, although the `agent-client-protocol` SDK would spawn
//! it with its own `Command`: `cadre-acp` spawns it itself and hands the SDK only the stdio (#1532).

#![deny(unsafe_code)]

use std::ffi::OsStr;

pub mod sandbox;

#[cfg(windows)]
#[allow(unsafe_code)] // Native job ownership stays in this process-boundary crate.
pub mod reply_command;

/// `std::process::Command::new(program)`, plus the hook described in the [crate docs](crate).
#[must_use]
// The one sanctioned call: this function is what `crates/clippy.toml` points everyone else at.
#[allow(clippy::disallowed_methods)]
pub fn command(program: impl AsRef<OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    close_inherited_descriptors_on_spawn(&mut command);
    command
}

/// [`command`], as a `tokio::process::Command`. The hook carries over: tokio spawns through the
/// `std::process::Command` it wraps.
#[must_use]
pub fn tokio_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    tokio::process::Command::from(command(program))
}

/// Start in a pinned directory without reopening its pathname after authorization.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // The child hook only calls fchdir on an owned descriptor.
pub fn tokio_command_in_directory(
    program: impl AsRef<OsStr>,
    directory: &std::fs::File,
) -> std::io::Result<tokio::process::Command> {
    use std::os::{fd::AsRawFd, unix::process::CommandExt};
    let pinned = directory.try_clone()?;
    let mut command = command(program);
    // SAFETY: the hook owns a CLOEXEC descriptor and calls only fchdir after fork.
    unsafe {
        command.pre_exec(move || {
            if libc::fchdir(pinned.as_raw_fd()) == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
    Ok(tokio::process::Command::from(command))
}

/// Retain only these cloned custody descriptors in the child for its lifetime.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // Only fcntl runs in the child.
pub fn inherit_custody_files(
    command: &mut tokio::process::Command,
    files: &[&std::fs::File],
) -> std::io::Result<()> {
    use std::os::{fd::AsRawFd, unix::process::CommandExt};
    let retained: Vec<_> = files
        .iter()
        .map(|file| file.try_clone())
        .collect::<std::io::Result<_>>()?;
    // SAFETY: ownership and allocation are complete before fork. The child
    // marks just these owned descriptors inheritable after the descriptor scrub.
    unsafe {
        command.as_std_mut().pre_exec(move || {
            for file in &retained {
                if libc::fcntl(file.as_raw_fd(), libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(())
}

/// Start in a pinned directory on Windows by resolving the open directory handle's
/// kernel-normalized path (`GetFinalPathNameByHandleW`).
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn tokio_command_in_directory(
    program: impl AsRef<OsStr>,
    directory: &std::fs::File,
) -> std::io::Result<tokio::process::Command> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED,
    };

    let raw = directory.as_raw_handle();
    let needed = unsafe {
        GetFinalPathNameByHandleW(raw as _, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED)
    };
    if needed == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            raw as _,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || (written as usize) >= buf.len() {
        return Err(std::io::Error::last_os_error());
    }
    buf.truncate(written as usize);
    let resolved = std::ffi::OsString::from_wide(&buf);
    let text = resolved.to_string_lossy();
    let dir_path = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        std::path::PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(rest)
    } else {
        std::path::PathBuf::from(resolved)
    };
    let mut cmd = command(program);
    cmd.current_dir(dir_path);
    Ok(tokio::process::Command::from(cmd))
}

/// On Windows, hidden-playtest child process trees are bound to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
/// job object while the daemon retains the custody locks, so the child cannot outlive the daemon.
#[cfg(windows)]
pub fn inherit_custody_files(
    _command: &mut tokio::process::Command,
    _files: &[&std::fs::File],
) -> std::io::Result<()> {
    Ok(())
}

/// Resource caps applied only in the forked child on macOS, before execution.
/// These are execution limits, not an operating-system sandbox.
#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
pub struct ChildResourceLimits {
    pub cpu_seconds: u64,
    pub file_bytes: u64,
    pub open_files: u64,
}

/// Add child resource caps while retaining [`command`]'s descriptor custody.
/// A refused limit makes spawning fail; the parent's limits are never changed.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // pre_exec is confined to this process-construction crate.
pub fn set_child_resource_limits(command: &mut std::process::Command, limits: ChildResourceLimits) {
    use std::os::unix::process::CommandExt as _;
    // SAFETY: the hook captures integers, allocates nothing, takes no locks and
    // calls only the async-signal-safe setrlimit syscall in the forked child.
    unsafe {
        command.pre_exec(move || {
            for (resource, limit) in [
                (libc::RLIMIT_CPU, limits.cpu_seconds),
                (libc::RLIMIT_FSIZE, limits.file_bytes),
                (libc::RLIMIT_NOFILE, limits.open_files),
            ] {
                let value = libc::rlimit {
                    rlim_cur: limit,
                    rlim_max: limit,
                };
                if libc::setrlimit(resource, &value) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn close_inherited_descriptors_on_spawn(command: &mut std::process::Command) {
    use std::os::unix::process::CommandExt as _;
    // SAFETY: the hook runs in the forked child, where only async-signal-safe work is allowed.
    // `close_inheritable_descriptors` allocates nothing, takes no lock and calls only `getpid`,
    // `proc_pidinfo`, `getrlimit`, `fcntl` and `close`, each a bare system call.
    unsafe {
        command.pre_exec(|| {
            close_inheritable_descriptors();
            Ok(())
        });
    }
}

#[cfg(not(target_os = "macos"))]
fn close_inherited_descriptors_on_spawn(_command: &mut std::process::Command) {}

/// How many descriptors the child lists in one call: 32 KiB of stack. A process with more open
/// walks its whole descriptor table instead.
#[cfg(target_os = "macos")]
const LISTED: usize = 4096;

/// The walk's last resort when the kernel will not say how big the table is.
#[cfg(target_os = "macos")]
const WALK_CEILING: u64 = 1 << 20;

/// Runs in the child, between fork and exec. See [`close_inherited_descriptors_on_spawn`].
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn close_inheritable_descriptors() {
    const ENTRY: usize = std::mem::size_of::<libc::proc_fdinfo>();
    // SAFETY: `getpid` cannot fail and touches no memory.
    let pid = unsafe { libc::getpid() };
    // SAFETY: `proc_fdinfo` is two integers, for which all-zero is a valid value.
    let mut listed: [libc::proc_fdinfo; LISTED] = unsafe { std::mem::zeroed() };
    let capacity = libc::c_int::try_from(LISTED * ENTRY).unwrap_or(libc::c_int::MAX);
    // SAFETY: the buffer is `capacity` bytes of writable stack memory, and the kernel writes at
    // most that many.
    let written = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDLISTFDS,
            0,
            listed.as_mut_ptr().cast(),
            capacity,
        )
    };
    // A full buffer may be a truncated list, so only a short one is trusted.
    if written > 0 && written < capacity {
        let count = usize::try_from(written).unwrap_or(0) / ENTRY;
        for entry in &listed[..count] {
            close_if_inheritable(entry.proc_fd);
        }
        return;
    }
    // Too many to list, so walk every number the descriptor table can hold. Asked with no buffer,
    // the kernel answers with the table's size, which bounds every open descriptor. The
    // `RLIMIT_NOFILE` soft limit does not: a process may lower it below descriptors it already
    // holds (measured: an fd at 9,000 stays open, and in a table of 10,260, after the limit drops
    // to 256).
    // SAFETY: a null buffer of size 0 asks only for the size, and nothing is written.
    let table =
        unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    let end = match usize::try_from(table) {
        Ok(bytes) if bytes > 0 => u64::try_from(bytes / ENTRY).unwrap_or(WALK_CEILING),
        _ => soft_descriptor_limit().min(WALK_CEILING),
    };
    for fd in 3..libc::c_int::try_from(end).unwrap_or(libc::c_int::MAX) {
        close_if_inheritable(fd);
    }
}

/// `RLIMIT_NOFILE`'s soft limit, or [`WALK_CEILING`] when it is unlimited or unreadable.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn soft_descriptor_limit() -> u64 {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid, writable `rlimit`.
    let known = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } == 0;
    if known && limit.rlim_cur != libc::RLIM_INFINITY {
        limit.rlim_cur
    } else {
        WALK_CEILING
    }
}

/// Close `fd` when it is above stdio and would survive `exec`.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn close_if_inheritable(fd: libc::c_int) {
    if fd <= 2 {
        return;
    }
    // SAFETY: `fcntl(F_GETFD)` and `close` take a descriptor number and touch no memory; a number
    // that is not open fails with `EBADF`, which is the "nothing to close" case.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags != -1 && flags & libc::FD_CLOEXEC == 0 {
            libc::close(fd);
        }
    }
}

#[cfg(test)]
mod tests;
