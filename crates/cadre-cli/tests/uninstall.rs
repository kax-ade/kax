//! `cadre uninstall`, through the real binary (#750).
//!
//! Only the steps that need no OS registration are exercised here: stopping a real daemon started
//! by `cadre daemon start`, the purge guards, and the confirmation. Every run sets
//! `CADRE_TEST_SKIP_AUTOSTART` (honoured by debug builds only), so the auto-start step neither
//! queries nor touches the login entry of the machine running the tests; that step is tested
//! against the fake host in `src/uninstall.rs`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Run {
    code: i32,
    stdout: String,
    stderr: String,
}

struct StateDir(PathBuf);

impl StateDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-uninstall-e2e-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("state dir");
        std::fs::write(dir.join("config.json"), r#"{"mirror":{"enabled":false}}"#)
            .expect("mirror off");
        // The agent notice a daemon start writes: the marker a purge recognises a state dir by.
        std::fs::write(dir.join("README.md"), "# CADRE's state directory\n").expect("notice");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for StateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn cadre(state_dir: &Path, args: &[&str], stdin: Option<&str>) -> Run {
    let mut command = Command::new(env!("CARGO_BIN_EXE_cadre"));
    command
        .args(args)
        .args(["--state-dir", &state_dir.to_string_lossy()])
        .env_remove("CADRE_CONFIG_DIR")
        .env_remove("CADRE_STARTED_BY")
        .env("CADRE_TEST_SKIP_AUTOSTART", "1");
    match stdin {
        Some(text) => {
            command.stdin(Stdio::piped());
            let mut child = command.spawn().expect("spawn cadre");
            use std::io::Write as _;
            child
                .stdin
                .as_mut()
                .expect("stdin")
                .write_all(text.as_bytes())
                .expect("write stdin");
            let output = child.wait_with_output().expect("wait");
            Run {
                code: output.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            }
        }
        None => {
            command.stdin(Stdio::null());
            let output = command.output().expect("spawn cadre");
            Run {
                code: output.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            }
        }
    }
}

fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.local_addr().expect("addr").port()
}

/// A daemon started detached against `dir` on its own port, stopped on drop if the test left it
/// running. The port is this test's, so the fallback stop cannot reach anyone else's daemon.
struct Daemon<'a> {
    dir: &'a Path,
    port: u16,
    pid: i64,
}

impl Drop for Daemon<'_> {
    fn drop(&mut self) {
        if self.dir.exists() {
            let _ = cadre(
                self.dir,
                &[
                    "daemon",
                    "stop",
                    "--port",
                    &self.port.to_string(),
                    "--force",
                ],
                None,
            );
        }
    }
}

fn start_daemon(dir: &Path) -> Daemon<'_> {
    let port = free_port();
    // `--wait`, as `daemon_lifecycle.rs` passes: the default 15 s is not always enough on a loaded
    // Windows runner, and `start` then exits 0 with `"starting"` while the daemon has not bound yet
    // -- so `uninstall` found nothing listening and every case here failed at once (#1414).
    let started = cadre(
        dir,
        &[
            "daemon",
            "start",
            "--port",
            &port.to_string(),
            "--wait",
            "60000",
            "--json",
        ],
        None,
    );
    assert_eq!(
        started.code, 0,
        "daemon start failed: {} {}",
        started.stdout, started.stderr
    );
    assert!(
        started.stdout.contains("\"running\""),
        "the daemon did not come up: {}",
        started.stdout
    );
    let lock = cadred::lock::read_lock_record(dir).expect("daemon.lock");
    assert_eq!(lock.port, port);
    Daemon {
        dir,
        port,
        pid: i64::from(lock.pid),
    }
}

#[test]
fn uninstall_stops_the_daemon_this_state_dir_started_and_keeps_the_state_dir() {
    let dir = StateDir::new("stop");
    let daemon = start_daemon(dir.path());

    let run = cadre(dir.path(), &["uninstall"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(
        run.stdout
            .contains(&format!("daemon: stopped (pid {})", daemon.pid)),
        "{}",
        run.stdout
    );
    assert!(run.stdout.contains("autostart: skipped"), "{}", run.stdout);
    assert!(run.stdout.contains("state: kept"), "{}", run.stdout);
    // The relay note is the honest half of the acceptance criterion: those records are not removed.
    assert!(run.stdout.contains("relay still holds"), "{}", run.stdout);

    let status = cadre(
        dir.path(),
        &[
            "daemon",
            "status",
            "--port",
            &daemon.port.to_string(),
            "--json",
        ],
        None,
    );
    assert!(status.stdout.contains("\"stopped\""), "{}", status.stdout);
    assert!(
        dir.path().join("config.json").exists(),
        "the state dir was deleted without --purge"
    );
}

/// The typed-word path needs a terminal, which a test cannot give the child; `confirm_purge`'s
/// unit test covers it. This covers what the prompt *says*, which prints before any answer.
#[test]
fn uninstall_purge_names_every_key_it_will_destroy_and_never_prints_one() {
    let dir = StateDir::new("purge");
    std::fs::create_dir_all(dir.path().join("accounts")).expect("accounts");
    std::fs::write(
        dir.path().join("accounts/a1.json"),
        serde_json::json!({
            "accountId": "a1", "relayUrl": "https://relay.invalid", "userId": "u-dee",
            "publicKey": "pk", "secretKey": "FIXTURE-DEVICE-KEY", "displayName": "Dee",
            "usk": "FIXTURE-USK", "recoverySecretKey": "FIXTURE-RECOVERY"
        })
        .to_string(),
    )
    .expect("account");

    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(
        run.stdout
            .contains("account Dee (u-dee) on https://relay.invalid"),
        "{}",
        run.stdout
    );
    assert!(
        run.stdout.contains("user secret key (usk)"),
        "{}",
        run.stdout
    );
    assert!(run.stdout.contains("recovery secret key"), "{}", run.stdout);
    assert!(
        !run.stdout.contains("FIXTURE-"),
        "a key was printed: {}",
        run.stdout
    );
    assert!(run.stdout.contains("state: deleted"), "{}", run.stdout);
    assert!(!dir.path().exists(), "the state dir survived --purge");
}

#[test]
fn uninstall_purge_stops_the_daemon_before_deleting_its_state_dir() {
    let dir = StateDir::new("purge-running");
    let daemon = start_daemon(dir.path());
    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(
        run.stdout
            .contains(&format!("daemon: stopped (pid {})", daemon.pid)),
        "{}",
        run.stdout
    );
    assert!(!dir.path().exists(), "the state dir survived --purge");
    assert!(
        !alive(daemon.pid),
        "the state dir was deleted under a daemon that is still running"
    );
}

#[test]
fn uninstall_purge_without_a_terminal_needs_yes_and_says_so() {
    let dir = StateDir::new("no-tty");
    let run = cadre(dir.path(), &["uninstall", "--purge"], None);
    assert_ne!(run.code, 0);
    assert!(run.stderr.contains("--yes"), "{}", run.stderr);
    assert!(
        dir.path().exists(),
        "the state dir was deleted with no confirmation"
    );

    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(run.stdout.contains("state: deleted"), "{}", run.stdout);
    assert!(!dir.path().exists());
}

#[test]
fn uninstall_never_deletes_a_state_dir_that_does_not_look_like_one() {
    // `--state-dir` is caller-supplied, so a typo must not turn into a recursive delete.
    let dir = StateDir::new("not-ours");
    std::fs::remove_file(dir.path().join("README.md")).expect("remove marker");
    std::fs::write(dir.path().join("notes.txt"), "mine").expect("write");
    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_ne!(run.code, 0);
    assert!(run.stderr.contains("does not look like"), "{}", run.stderr);
    assert!(dir.path().join("notes.txt").exists());
}

#[test]
fn uninstall_leaves_alone_a_daemon_whose_nonce_is_not_this_state_dirs() {
    // B's lock names A's port — a stale lock whose port another installation has since taken.
    let a = StateDir::new("owner");
    let daemon = start_daemon(a.path());
    let b = StateDir::new("stale");
    let lock_text = std::fs::read_to_string(cadred::paths::lock_path(a.path())).expect("A's lock");
    let mut lock: serde_json::Value = serde_json::from_str(&lock_text).expect("lock json");
    lock["nonce"] = serde_json::Value::String("not-a-s-nonce".into());
    lock["pid"] = serde_json::json!(dead_pid());
    std::fs::write(cadred::paths::lock_path(b.path()), lock.to_string()).expect("B's lock");

    let run = cadre(b.path(), &["uninstall"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(
        run.stdout.contains(&format!(
            "daemon: port {} is served by something other",
            daemon.port
        )),
        "{}",
        run.stdout
    );

    let status = cadre(
        a.path(),
        &[
            "daemon",
            "status",
            "--port",
            &daemon.port.to_string(),
            "--json",
        ],
        None,
    );
    assert!(
        status.stdout.contains("\"running\""),
        "A's daemon was stopped: {}",
        status.stdout
    );
}

fn alive(pid: i64) -> bool {
    use cadre_daemon_support::liveness::ProcessProbe as _;
    cadre_daemon_support::liveness::DefaultProcessProbe::new().is_alive(pid)
}

/// A pid that no process holds, and that no process can be handed while the test runs.
///
/// This used to spawn `cadre --version` and report the pid it had just exited with. That is a
/// *plausible* pid, and Windows recycles them, so the probe could find a live process wearing it
/// and the purge would refuse - the product behaving correctly on a fixture that was never really
/// dead. Measured on the nightly Windows job (#754): `daemon.lock names pid 2524, which is still
/// running but has not bound a port yet`.
///
/// `i32::MAX` is above every pid either platform issues (Linux's `pid_max` ceiling is 4,194,304,
/// macOS's 99,999, and Windows' process table hands out far lower values), and it still reaches
/// the real liveness check: on POSIX it fits `pid_t`, so `kill(pid, 0)` runs and answers `ESRCH`;
/// on Windows `OpenProcess` fails with an error other than `ERROR_ACCESS_DENIED`, which the probe
/// reads as not alive.
fn dead_pid() -> u32 {
    i32::MAX as u32
}

fn write_lock(dir: &Path, pid: u32, port: u16) {
    let lock = serde_json::json!({
        "schema": cadred::lock::LOCK_SCHEMA, "pid": pid, "port": port, "nonce": "n", "startedAt": "2026-01-01T00:00:00Z",
        "startedBy": "cli", "token": "t"
    });
    std::fs::write(cadred::paths::lock_path(dir), lock.to_string()).expect("lock");
}

#[test]
fn a_stale_lock_from_a_crash_before_binding_does_not_block_uninstall() {
    let dir = StateDir::new("stale-port-zero");
    write_lock(dir.path(), dead_pid(), 0);
    assert!(
        cadred::lock::read_lock_record(dir.path()).is_some(),
        "fixture lock unreadable"
    );
    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_eq!(run.code, 0, "{} {}", run.stdout, run.stderr);
    assert!(
        run.stdout.contains("daemon: none running"),
        "{}",
        run.stdout
    );
    assert!(!dir.path().exists());
}

#[test]
fn a_live_lock_pid_that_does_not_answer_blocks_the_purge_and_keeps_the_keys() {
    // The lock's pid is alive (this test process) and its port accepts but never answers: from
    // outside, indistinguishable from our daemon hung with the files open.
    let dir = StateDir::new("hung");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept() {
            held.push(socket);
        }
    });
    write_lock(dir.path(), std::process::id(), port);
    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_ne!(run.code, 0, "{}", run.stdout);
    assert!(
        run.stderr.contains("is not answering as a CADRE daemon"),
        "{}",
        run.stderr
    );
    assert!(
        dir.path().join("README.md").exists(),
        "the state dir was deleted under a live pid"
    );
}

#[test]
fn a_live_lock_pid_on_a_closed_port_blocks_the_purge() {
    let dir = StateDir::new("live-closed");
    write_lock(dir.path(), std::process::id(), free_port());
    let run = cadre(dir.path(), &["uninstall", "--purge", "--yes"], None);
    assert_ne!(run.code, 0, "{}", run.stdout);
    assert!(run.stderr.contains("is not listening"), "{}", run.stderr);
    assert!(dir.path().join("README.md").exists());
}
