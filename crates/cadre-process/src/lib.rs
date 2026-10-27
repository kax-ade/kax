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
//! the parent, so `spawn` still reports `NotFound` for a missing program. No call site in the
//! workspace passes a child a descriptor above 2 on purpose; one that ever needs to must not use
//! this.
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
//! One spawn is out of reach: the Gemini ACP agent, which the `agent-client-protocol` SDK starts
//! with its own `std::process::Command` inside `AcpAgent`. Covering it would mean `cadre-acp`
//! spawning the agent itself and taking over the SDK's process-group teardown.

#![deny(unsafe_code)]

use std::ffi::OsStr;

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

/// How many descriptors the child lists in one call. 32 KiB of stack; a process with more open
/// falls back to walking every number below its descriptor limit.
#[cfg(target_os = "macos")]
const LISTED: usize = 4096;

/// The highest descriptor the fallback walk tries when the limit is unlimited or absurd. macOS's
/// own `OPEN_MAX` is 10,240.
#[cfg(target_os = "macos")]
const WALK_CEILING: u64 = 1 << 16;

/// Runs in the child, between fork and exec. See [`close_inherited_descriptors_on_spawn`].
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn close_inheritable_descriptors() {
    const ENTRY: usize = std::mem::size_of::<libc::proc_fdinfo>();
    // SAFETY: `proc_fdinfo` is two integers, for which all-zero is a valid value.
    let mut listed: [libc::proc_fdinfo; LISTED] = unsafe { std::mem::zeroed() };
    let capacity = libc::c_int::try_from(LISTED * ENTRY).unwrap_or(libc::c_int::MAX);
    // SAFETY: the buffer is `capacity` bytes of writable stack memory, and the kernel writes at
    // most that many.
    let written = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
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
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid, writable `rlimit`.
    let known = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } == 0;
    let end = if known && limit.rlim_cur != libc::RLIM_INFINITY {
        limit.rlim_cur.min(WALK_CEILING)
    } else {
        WALK_CEILING
    };
    for fd in 3..libc::c_int::try_from(end).unwrap_or(libc::c_int::MAX) {
        close_if_inheritable(fd);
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
