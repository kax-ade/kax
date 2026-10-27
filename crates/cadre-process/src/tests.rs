//! The descriptor a child must not inherit, and the things the hook must not break.

use super::{command, tokio_command};

/// What a child sees at descriptor `fd`: `inherited` when it is an open socket, `closed` otherwise.
/// `[` is a shell builtin, so the `stat` of `/dev/fd/N` is the shell's own table, not a helper's.
#[cfg(target_os = "macos")]
fn probe_script(fd: i32) -> String {
    format!("if [ -S /dev/fd/{fd} ]; then echo inherited; else echo closed; fi")
}

/// A listening socket left in the state macOS gives every new socket for a moment: open, and not
/// yet marked close-on-exec. A child forked by another thread in that moment sees exactly this.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn listener_in_the_race_window() -> std::net::TcpListener {
    use std::os::fd::AsRawFd as _;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    // SAFETY: `F_SETFD` on a descriptor this test owns; it changes only that descriptor's flags.
    let cleared = unsafe { libc::fcntl(listener.as_raw_fd(), libc::F_SETFD, 0) };
    assert_eq!(cleared, 0, "could not clear FD_CLOEXEC");
    listener
}

#[cfg(target_os = "macos")]
#[test]
fn a_socket_not_yet_marked_close_on_exec_stays_out_of_the_child() {
    use std::os::fd::AsRawFd as _;
    let listener = listener_in_the_race_window();
    let script = probe_script(listener.as_raw_fd());

    // The control: without the hook the child does get the socket, so the probe can see a leak.
    #[allow(clippy::disallowed_methods)] // the unprotected spawn is what this compares against
    let unprotected = std::process::Command::new("/bin/sh")
        .args(["-c", &script])
        .output()
        .expect("spawn sh");
    assert_eq!(
        String::from_utf8_lossy(&unprotected.stdout).trim(),
        "inherited"
    );

    let protected = command("/bin/sh")
        .args(["-c", &script])
        .output()
        .expect("spawn sh");
    assert_eq!(String::from_utf8_lossy(&protected.stdout).trim(), "closed");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_tokio_child_keeps_the_hook() {
    use std::os::fd::AsRawFd as _;
    let listener = listener_in_the_race_window();
    let out = tokio_command("/bin/sh")
        .args(["-c", &probe_script(listener.as_raw_fd())])
        .output()
        .await
        .expect("spawn sh");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "closed");
}

/// More descriptors than the child can list in one call, so it walks the table instead, and the
/// socket sits above 65,536: past where a walk bounded by a guessed ceiling would stop.
#[cfg(target_os = "macos")]
#[test]
#[allow(unsafe_code)]
fn a_socket_past_the_listing_and_a_high_number_still_stays_out() {
    use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
    const HIGH: libc::c_int = 70_000;

    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid, writable `rlimit`; raising the soft limit towards the hard one
    // only lets this test process open more.
    unsafe {
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        if limit.rlim_cur < 80_000 && limit.rlim_max >= 80_000 {
            limit.rlim_cur = 80_000;
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
        libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit);
    }
    if limit.rlim_cur < 80_000 {
        eprintln!("SKIPPED: RLIMIT_NOFILE {} is below 80,000", limit.rlim_cur);
        return;
    }

    // Enough close-on-exec descriptors to overflow the child's listing buffer.
    let null = std::fs::File::open("/dev/null").expect("open /dev/null");
    let filler: Vec<OwnedFd> = (0..super::LISTED + 64)
        .map(|_| {
            // SAFETY: duplicating a descriptor this test owns; the result is owned below.
            let fd = unsafe { libc::fcntl(null.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
            assert!(fd >= 0, "F_DUPFD_CLOEXEC failed");
            // SAFETY: `fd` was just returned by `fcntl` and nothing else owns it.
            unsafe { OwnedFd::from_raw_fd(fd) }
        })
        .collect();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    // SAFETY: `dup2` onto a number nothing in this process uses; the copy is not close-on-exec,
    // which is the state the race leaves a socket in.
    let high = unsafe { libc::dup2(listener.as_raw_fd(), HIGH) };
    assert_eq!(high, HIGH, "dup2 failed");
    // SAFETY: `HIGH` is now open and owned by nothing else.
    let high = unsafe { OwnedFd::from_raw_fd(high) };

    let out = command("/bin/sh")
        .args(["-c", &probe_script(HIGH)])
        .output()
        .expect("spawn sh");
    drop((high, filler));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "closed");
}

/// The real race, not a simulation of it: one thread binds listeners as fast as it can while this
/// one spawns children, and no child may hold a socket. Unprotected, about 2% of children on macOS
/// inherit one (45 of 2,000 measured), so 400 spawns would see several. On Linux sockets are
/// created close-on-exec atomically, so there this passes with or without the hook.
#[cfg(unix)]
#[test]
fn no_child_inherits_a_listener_bound_while_it_spawns() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let stop = Arc::new(AtomicBool::new(false));
    let binder = {
        let stop = Arc::clone(&stop);
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                drop(std::net::TcpListener::bind("127.0.0.1:0").expect("bind"));
            }
        })
    };
    let script = "for f in /dev/fd/*; do if [ -S \"$f\" ]; then echo \"$f\"; fi; done";
    let mut leaked = Vec::new();
    for _ in 0..400 {
        let out = command("/bin/sh")
            .args(["-c", script])
            .output()
            .expect("spawn sh");
        let sockets = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !sockets.is_empty() {
            leaked.push(sockets);
        }
    }
    stop.store(true, Ordering::Relaxed);
    binder.join().expect("binder thread");
    assert!(leaked.is_empty(), "children inherited sockets: {leaked:?}");
}

/// The hook leaves `std`'s close-on-exec error pipe alone, so a missing program is still an error
/// at `spawn` rather than a child that exits 127.
#[test]
fn a_missing_program_is_still_reported_at_spawn() {
    let err = command("/definitely/not/a/program")
        .spawn()
        .expect_err("spawned a program that does not exist");
    assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
}

#[tokio::test]
async fn a_missing_program_is_still_reported_at_spawn_from_tokio() {
    let err = tokio_command("/definitely/not/a/program")
        .spawn()
        .expect_err("spawned a program that does not exist");
    assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
}

/// Stdio is set up before the hook runs, so piped streams still reach the child.
#[cfg(unix)]
#[test]
fn piped_stdio_still_reaches_the_child() {
    use std::io::Write as _;
    let mut child = command("/bin/cat")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("spawn cat");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(b"round trip")
        .expect("write");
    let out = child.wait_with_output().expect("wait");
    assert_eq!(out.stdout, b"round trip");
}
