//! The descriptor a child must not inherit, and the things the hook must not break.

use super::{command, tokio_command};

#[cfg(target_os = "macos")]
#[test]
fn resource_limits_apply_to_the_child_without_changing_the_parent() {
    let script = "ulimit -t; ulimit -f; ulimit -n";
    let before = command("/bin/sh").args(["-c", script]).output().unwrap();
    let mut child = command("/bin/sh");
    child.args(["-c", script]);
    super::set_child_resource_limits(
        &mut child,
        super::ChildResourceLimits {
            cpu_seconds: 3,
            file_bytes: 1024 * 1024,
            open_files: 64,
        },
    );
    let result = child.output().unwrap();
    assert!(result.status.success());
    // macOS /bin/sh reports the file-size cap in 1 KiB blocks.
    assert_eq!(String::from_utf8(result.stdout).unwrap(), "3\n1024\n64\n");
    let after = command("/bin/sh").args(["-c", script]).output().unwrap();
    let before = String::from_utf8(before.stdout).unwrap();
    let after = String::from_utf8(after.stdout).unwrap();
    let before: Vec<_> = before.lines().collect();
    let after: Vec<_> = after.lines().collect();
    assert_eq!(&before[..2], &after[..2]);
    // The concurrent high-descriptor tests may raise the parent's soft limit.
    assert!(after[2].parse::<u64>().unwrap() >= before[2].parse::<u64>().unwrap());
}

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

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_pinned_working_directory_survives_path_replacement() {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    let fixture = std::env::temp_dir().join(format!(
        "cadre-pinned-cwd-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let original = fixture.join("original");
    let retained = fixture.join("retained");
    fs::create_dir_all(&original).unwrap();
    fs::write(original.join("marker"), b"pinned\n").unwrap();
    let pinned = fs::File::open(&original).unwrap();
    fs::rename(&original, &retained).unwrap();
    fs::create_dir(&original).unwrap();
    fs::write(original.join("marker"), b"replacement\n").unwrap();

    let result = super::tokio_command_in_directory("/bin/cat", &pinned)
        .unwrap()
        .arg("marker")
        .output()
        .await;
    fs::remove_dir_all(fixture).unwrap();
    let result = result.unwrap();
    assert!(result.status.success());
    assert_eq!(result.stdout, b"pinned\n");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_child_retains_only_explicit_custody_through_exec() {
    use std::fs::{self, File, OpenOptions, TryLockError};
    use std::time::{SystemTime, UNIX_EPOCH};

    let path = std::env::temp_dir().join(format!(
        "cadre-child-lock-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let file = File::create_new(&path).unwrap();
    file.try_lock().unwrap();
    let mut command = tokio_command("/bin/sleep");
    command.arg("10").kill_on_drop(true);
    super::inherit_custody_files(&mut command, &[&file]).unwrap();
    let mut child = command.spawn().unwrap();
    // The command itself owns the duplicate until it is dropped.
    drop(command);
    drop(file);
    let probe = OpenOptions::new().write(true).open(&path).unwrap();
    let settled_before_exit = probe.try_lock();
    child.kill().await.unwrap();
    // Sibling tests fork/exec concurrently; a child forked before `drop(file)` transiently holds
    // the CLOEXEC duplicate until it reaches `exec`. Poll briefly for that window to drain.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut settled_after_exit = probe.try_lock();
    while matches!(settled_after_exit, Err(TryLockError::WouldBlock))
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        settled_after_exit = probe.try_lock();
    }
    fs::remove_file(path).unwrap();
    assert!(matches!(settled_before_exit, Err(TryLockError::WouldBlock)));
    assert!(settled_after_exit.is_ok());
}

/// How many descriptors this process may hold, after raising the soft `RLIMIT_NOFILE` as far as it
/// will go. On macOS that is the **smaller** of the soft limit and `kern.maxfilesperproc`. The
/// sysctl scales with the machine's memory (92,160 on the Mac this was written on, less on one with
/// less), and `getrlimit` does not report it: a soft limit that reads as unlimited still refuses a
/// `dup2` past the sysctl. That gap is what failed the nightly on the self-hosted runner (#1537),
/// where the soft limit passed a check for 80,000 and `dup2` onto 70,000 still failed.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn descriptor_room() -> (u64, String) {
    let mut per_process: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: the name is NUL-terminated, and `per_process` is `size` writable bytes.
    let read = unsafe {
        libc::sysctlbyname(
            c"kern.maxfilesperproc".as_ptr(),
            std::ptr::from_mut(&mut per_process).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    assert_eq!(read, 0, "sysctl kern.maxfilesperproc failed");
    let per_process = u64::try_from(per_process).expect("a positive kern.maxfilesperproc");

    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid, writable `rlimit`; raising the soft limit towards the hard one
    // only lets this test process open more.
    unsafe {
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        let target = limit.rlim_max.min(per_process);
        if limit.rlim_cur < target {
            limit.rlim_cur = target;
            // A refusal is not fatal: the limit is read back below, and the room follows it.
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
    }
    let room = limit.rlim_cur.min(per_process);
    let why = format!(
        "RLIMIT_NOFILE soft {} / hard {}, kern.maxfilesperproc {per_process}",
        limit.rlim_cur, limit.rlim_max
    );
    (room, why)
}

/// More descriptors than the child can list in one call, so it walks the table instead, and the
/// socket sits above 65,536: past where a walk bounded by a guessed ceiling would stop.
///
/// The socket's number is picked from what this test process may hold. Where that stops at or
/// below 65,536, the socket goes as high as it can and the test says so: the walk is still checked,
/// only a descriptor this process cannot allocate is not. Where there is not even
/// room to overflow the listing, it skips, and says so.
#[cfg(target_os = "macos")]
#[test]
#[allow(unsafe_code)]
fn a_socket_past_the_listing_and_a_high_number_still_stays_out() {
    use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
    /// Past 65,536, which is where a walk bounded by a guessed ceiling would stop.
    const WANTED: u64 = 70_000;
    /// The guessed ceiling the high number exists to get past.
    const GUESSED_CEILING: u64 = 65_536;
    let fillers = super::LISTED + 64;

    let (room, why) = descriptor_room();
    // The fillers, plus stdio, the harness's own descriptors and the test's, with a margin.
    let needed = u64::try_from(fillers).expect("small") + 256;
    if room < needed {
        eprintln!(
            "SKIPPED a_socket_past_the_listing_and_a_high_number_still_stays_out: this process may \
             hold only {room} descriptors ({why}), fewer than the {needed} it takes to overflow the \
             child's listing. Nothing was checked."
        );
        return;
    }
    let high_number = WANTED.min(room - 1);
    if high_number <= GUESSED_CEILING {
        eprintln!(
            "NOTE a_socket_past_the_listing_and_a_high_number_still_stays_out: the socket sits at \
             {high_number}, not above {GUESSED_CEILING}, because this test process cannot \
             allocate a descriptor that high under its limits ({why}). The walk past the listing \
             is checked; a descriptor above {GUESSED_CEILING} is not."
        );
    }
    let high_number = libc::c_int::try_from(high_number).expect("below WANTED");

    // Enough close-on-exec descriptors to overflow the child's listing buffer.
    let null = std::fs::File::open("/dev/null").expect("open /dev/null");
    let filler: Vec<OwnedFd> = (0..fillers)
        .map(|_| {
            // SAFETY: duplicating a descriptor this test owns; the result is owned below.
            let fd = unsafe { libc::fcntl(null.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
            assert!(fd >= 0, "F_DUPFD_CLOEXEC failed ({why})");
            // SAFETY: `fd` was just returned by `fcntl` and nothing else owns it.
            unsafe { OwnedFd::from_raw_fd(fd) }
        })
        .collect();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    // `dup2` onto the listener's own number would keep its close-on-exec mark, and the test would
    // pass with no hook at all.
    assert_ne!(
        listener.as_raw_fd(),
        high_number,
        "the listener took the high number"
    );
    // SAFETY: `F_GETFD` takes a number and touches no memory; `EBADF` means it is free.
    let in_use = unsafe { libc::fcntl(high_number, libc::F_GETFD) } != -1;
    assert!(!in_use, "descriptor {high_number} is already open");
    // SAFETY: `dup2` onto a number nothing in this process uses (checked above); the copy is not
    // close-on-exec, which is the state the race leaves a socket in.
    let high = unsafe { libc::dup2(listener.as_raw_fd(), high_number) };
    assert_eq!(
        high,
        high_number,
        "dup2 failed: {} ({why})",
        std::io::Error::last_os_error()
    );
    // SAFETY: `high_number` is now open and owned by nothing else.
    let high = unsafe { OwnedFd::from_raw_fd(high) };
    // SAFETY: `F_GETFD` on a descriptor this test owns touches no memory.
    let flags = unsafe { libc::fcntl(high_number, libc::F_GETFD) };
    assert_eq!(
        flags & libc::FD_CLOEXEC,
        0,
        "the high socket is close-on-exec"
    );

    let out = command("/bin/sh")
        .args(["-c", &probe_script(high_number)])
        .output()
        .expect("spawn sh");
    drop((high, filler));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "closed");
}

/// The real race, not a simulation of it: one thread binds listeners while this one spawns
/// children, and no child may hold a socket.
///
/// **What it proves is macOS-specific.** Darwin has no `SOCK_CLOEXEC`, so a socket is created
/// inheritable and marked close-on-exec by a second call, and a spawn in that gap hands the child a
/// copy - unless the hook closes it. Linux creates sockets close-on-exec atomically, so there
/// nothing can leak and the hook does nothing: the test still checks that no child holds a socket,
/// but a plain pass is all it can show, and it does not demand that the race was run. (Windows
/// creates sockets non-inheritable and does not build this test at all.) Demanding it there failed Linux CI (run 41154256638: 767 of 1,000 spawns
/// overlapped a bind, against a floor of 900) although nothing leaked - spawns are fast enough on
/// Linux to fit between the binder's pauses.
///
/// **Paced, and run until the race has been run.** Bound flat out, the binder made about 170,000
/// listeners a second, and after a few tens of thousands macOS refused the next with `ENOBUFS`
/// (#1537: nightly runs 40820814349 and 40822248705, and 8 of 30 local runs): a closed socket's
/// protocol control block is freed by a periodic collector, not at `close`, so churn that fast
/// outruns it. A one-millisecond pause every [`BINDS_PER_PAUSE`] binds keeps the binder near 37,000
/// a second, which the collector keeps up with, and a refusal that still comes (the runner is
/// shared) is waited out and retried rather than failing the test - or passing it, since a binder
/// that is waiting is not racing. So on macOS each spawn counts only if the binder made at least
/// one listener while it ran, and the test keeps spawning until [`OVERLAPPED`] spawns have, and
/// fails if it has to stop at [`TIME_BOUND`] short of that. A fixed count with a floor would instead
/// fail a loaded runner that merely raced more slowly. Overlap is necessary, not sufficient: a
/// listener made while the child was already running after `exec` counts too. What shows the window
/// is really hit is the measurement below, which fails without the hook.
///
/// Measured on macOS with the hook removed, at this pace and 1,000 overlapping spawns: 4 to 15
/// children inherited a socket in each of 30 runs, and 10 to 26 in each of 10 runs with every core
/// busy - never none. With the hook, 30 runs idle and 10 loaded all passed. On the Linux runner the
/// old fixed 1,000 spawns overlapped a bind only 700 to 872 times in 15 of 30 runs.
#[cfg(unix)]
#[test]
fn no_child_inherits_a_listener_bound_while_it_spawns() {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    /// Spawns that must have had a listener made while they ran (on macOS), or spawns in all
    /// (elsewhere, where overlap proves nothing and is not counted).
    const OVERLAPPED: usize = 1_000;
    /// How many listeners the binder makes between pauses.
    const BINDS_PER_PAUSE: u64 = 100;
    /// How long macOS may take to reach [`OVERLAPPED`]. A normal run takes a few seconds; running
    /// out means the binder spent the run waiting out refusals, and a run with no leak would then
    /// prove nothing.
    const TIME_BOUND: Duration = Duration::from_secs(120);
    /// Whether the race can leak here, and so whether the test must show it was run.
    const RACE_CAN_LEAK: bool = cfg!(target_os = "macos");

    /// A refusal that says the host is short of sockets for a moment, not that binding is broken.
    fn exhausted(err: &std::io::Error) -> bool {
        matches!(
            err.raw_os_error(),
            Some(libc::ENOBUFS | libc::EMFILE | libc::ENFILE | libc::EADDRNOTAVAIL)
        )
    }

    let stop = Arc::new(AtomicBool::new(false));
    let bound = Arc::new(AtomicU64::new(0));
    let binder = {
        let stop = Arc::clone(&stop);
        let bound = Arc::clone(&bound);
        std::thread::spawn(move || {
            let mut refused = 0_u64;
            while !stop.load(Ordering::Relaxed) {
                match std::net::TcpListener::bind("127.0.0.1:0") {
                    Ok(listener) => {
                        drop(listener);
                        let made = bound.fetch_add(1, Ordering::Relaxed) + 1;
                        if made.is_multiple_of(BINDS_PER_PAUSE) {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                    }
                    Err(err) if exhausted(&err) => {
                        refused += 1;
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(err) => panic!("bind: {err}"),
                }
            }
            refused
        })
    };
    let script = "for f in /dev/fd/*; do if [ -S \"$f\" ]; then echo \"$f\"; fi; done";
    let deadline = Instant::now() + TIME_BOUND;
    let mut leaked = Vec::new();
    let mut spawns = 0_usize;
    let mut overlapped = 0_usize;
    // Elsewhere there is no deadline: the full count always runs, so a slow runner cannot pass a
    // short run.
    while (if RACE_CAN_LEAK { overlapped } else { spawns }) < OVERLAPPED
        && (!RACE_CAN_LEAK || Instant::now() < deadline)
    {
        let before = bound.load(Ordering::Relaxed);
        let out = command("/bin/sh")
            .args(["-c", script])
            .output()
            .expect("spawn sh");
        spawns += 1;
        if bound.load(Ordering::Relaxed) > before {
            overlapped += 1;
        }
        let sockets = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !sockets.is_empty() {
            leaked.push(sockets);
        }
    }
    stop.store(true, Ordering::Relaxed);
    let refused = binder.join().expect("binder thread");
    assert!(
        leaked.is_empty(),
        "{} of {spawns} children inherited sockets: {leaked:?}",
        leaked.len()
    );
    if RACE_CAN_LEAK {
        assert!(
            overlapped >= OVERLAPPED,
            "only {overlapped} of {spawns} spawns had a listener made while they ran within \
             {TIME_BOUND:?} ({refused} binds refused for want of sockets): too few for the race to \
             have been run"
        );
    }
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
