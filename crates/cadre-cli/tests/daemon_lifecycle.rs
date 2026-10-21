//! The §7.9 CLI surface, end to end through the real binary — a port of
//! `packages/cli/src/cli.daemon.test.ts`.
//!
//! # Why these run the executable rather than calling `cli::run`
//!
//! Two of the claims are only about the executable. `daemon start` **detach-spawns this same
//! binary** and then probes for it, so an in-process test would prove the probe loop and nothing
//! about whether the spawned image can serve; and the exit codes are §7.9's contract with a shell
//! script and with `packages/client/src/daemon/status.ts`, which reads them off a process. The
//! TypeScript suite calls `main(argv, io)` in-process and pays for it with a fake-daemon fixture
//! (`test/fixtures/slow-start.mjs`) plus `CADRE_ENGINE`/`CADRE_NODE` overrides to point at it. The
//! single-binary port removes the need for all of that: the fixture *is* the binary.
//!
//! # Every test disables mirroring through `config.json`
//!
//! Not for speed alone. Discovery's initial `scan_once` walks `~/.claude/projects` and
//! `~/.codex/sessions` — on the developer machine these were written against, 1,099 files / 3.45 GB
//! — so a test that left it on would be timing the machine's corpus, and would *adopt* real
//! conversations into a throwaway state dir. `--no-mirror` covers `daemon start` and not
//! `daemon restart` (whose flag table is fixed by `src-tauri/src/argv.rs`), so the config file is
//! the one lever that reaches every verb.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Run {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Run {
    fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.stdout)
            .unwrap_or_else(|err| panic!("stdout was not JSON ({err}): {}", self.stdout))
    }

    fn error_json(&self) -> serde_json::Value {
        serde_json::from_str(&self.stderr)
            .unwrap_or_else(|err| panic!("stderr was not JSON ({err}): {}", self.stderr))
    }
}

/// A throwaway state dir with mirroring switched off.
struct StateDir(PathBuf);

impl StateDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-cli-e2e-{name}-{}-{}",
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
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

fn cadre(state_dir: &Path, args: &[&str]) -> Run {
    let output = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .args(args)
        .args(["--state-dir", &state_dir.to_string_lossy()])
        // A stray `CADRE_CONFIG_DIR` in the developer's shell must not be what these read; the
        // flag is the thing under test and the variable would mask a bug in it.
        .env_remove("CADRE_CONFIG_DIR")
        .env_remove("CADRE_STARTED_BY")
        .stdin(Stdio::null())
        .output()
        .unwrap_or_else(|err| panic!("spawn cadre {args:?}: {err}"));
    Run {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    }
}

/// A port nothing is listening on. Inherently racy — as `allocatePort` in the TypeScript suite is —
/// and the race is bounded by binding it here first, so the OS will not hand it out again soon.
fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.local_addr().expect("addr").port()
}

/// Leaves nothing running, whatever the test did or how it failed.
struct Daemon<'a> {
    state_dir: &'a StateDir,
    port: u16,
}

impl Drop for Daemon<'_> {
    fn drop(&mut self) {
        let _ = cadre(
            self.state_dir.path(),
            &[
                "daemon",
                "stop",
                "--port",
                &self.port.to_string(),
                "--force",
            ],
        );
    }
}

#[test]
fn a_stopped_daemon_is_reported_as_stopped_in_json_and_in_copy_and_exits_zero() {
    let dir = StateDir::new("stopped");
    let port = free_port().to_string();

    let json = cadre(dir.path(), &["daemon", "status", "--port", &port, "--json"]);
    assert_eq!(json.code, 0, "{}", json.stderr);
    let status = json.json();
    assert_eq!(status["state"], "stopped");
    assert_eq!(status["url"], format!("ws://127.0.0.1:{port}"));
    assert_eq!(status["canStart"], true);

    let human = cadre(dir.path(), &["daemon", "status", "--port", &port]);
    assert_eq!(human.code, 0, "{}", human.stderr);
    assert!(human.stdout.contains("stopped"), "{}", human.stdout);
    // The copy has to name the next command; "stopped" alone is a diagnosis with no remedy.
    assert!(
        human.stdout.contains("cadre daemon start"),
        "{}",
        human.stdout
    );
}

#[test]
fn a_port_held_by_something_that_is_not_a_daemon_exits_four_with_the_port_in_use_shape() {
    // §7.7: accepting TCP is not evidence of a daemon, and this port is not ours to rebind or kill.
    let dir = StateDir::new("conflict");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port().to_string();
    // A thread that accepts and says nothing, which is what makes P2 fail rather than P1.
    std::thread::spawn(move || {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept() {
            held.push(socket);
        }
    });

    let run = cadre(dir.path(), &["daemon", "status", "--port", &port, "--json"]);
    assert_eq!(run.code, 4, "stdout: {} stderr: {}", run.stdout, run.stderr);
    let error = &run.error_json()["error"];
    assert_eq!(error["kind"], "port-in-use");
    assert!(
        error["message"].as_str().expect("message").contains(&port),
        "{error}"
    );

    // …and stop refuses it for the same reason rather than killing whatever holds it.
    let stop = cadre(dir.path(), &["daemon", "stop", "--port", &port, "--json"]);
    assert_eq!(stop.code, 4, "{}", stop.stderr);
    assert_eq!(stop.error_json()["error"]["kind"], "port-in-use");
}

#[test]
fn start_brings_up_a_detached_daemon_that_status_sees_and_stop_shuts_down_gracefully() {
    let dir = StateDir::new("lifecycle");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );
    let status = start.json();
    assert_eq!(status["state"], "running");
    assert_eq!(status["info"]["port"], i64::from(port));
    // The label the stop gate reads. A detached start is `cli`, never `foreground`.
    assert_eq!(status["info"]["startedBy"], "cli");
    let daemon_pid = status["info"]["pid"].as_i64().expect("pid");

    // A second start over a running daemon is refused, with the holder named.
    let again = cadre(
        dir.path(),
        &["daemon", "start", "--port", &port_s, "--json"],
    );
    assert_eq!(
        again.code, 3,
        "stdout: {} stderr: {}",
        again.stdout, again.stderr
    );
    let error = &again.error_json()["error"];
    assert_eq!(error["kind"], "already-running");
    assert!(
        error["message"]
            .as_str()
            .expect("message")
            .contains(&daemon_pid.to_string()),
        "{error}"
    );

    // A *separate process* sees it, which is the whole claim of a detached start.
    let seen = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port_s, "--json"],
    );
    assert_eq!(seen.code, 0, "{}", seen.stderr);
    assert_eq!(seen.json()["info"]["pid"], daemon_pid);
    // This process did not start it, so the gate says no even though `daemon stop` may.
    assert_eq!(seen.json()["canStop"], false);

    // The daemon logged its own start banner where `daemon logs` looks for it.
    wait_for_log(&dir, "=== start ===");
    let logs = cadre(dir.path(), &["daemon", "logs", "--json"]);
    assert_eq!(logs.code, 0, "{}", logs.stderr);
    let lines = logs.json()["lines"].as_array().expect("lines").clone();
    assert!(
        lines.iter().any(|line| line
            .as_str()
            .is_some_and(|line| line.contains("=== start ==="))),
        "{lines:?}"
    );

    // Graceful, not force: `daemon.shutdown` runs the real shutdown path.
    let stop = cadre(dir.path(), &["daemon", "stop", "--port", &port_s, "--json"]);
    assert_eq!(
        stop.code, 0,
        "stdout: {} stderr: {}",
        stop.stdout, stop.stderr
    );
    assert_eq!(stop.json()["stopped"], true);
    assert_eq!(stop.json()["method"], "shutdown");
    assert_eq!(stop.json()["pid"], daemon_pid);

    // …and the lock went with it, so the state dir is startable again (§7.6).
    assert!(
        !dir.path().join("daemon.lock").exists(),
        "the lock outlived the daemon"
    );
    let after = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port_s, "--json"],
    );
    assert_eq!(after.json()["state"], "stopped");
}

/// #755, end to end: a file pre-created at `0644` is `0600` after one daemon start, a temp file
/// left by a dead writer is gone, and what was changed is in `daemon.log` where the acceptance
/// asks a person to be able to see it.
#[cfg(unix)]
#[test]
fn a_daemon_start_tightens_the_state_dir_and_says_so_in_the_log() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = StateDir::new("harden");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    // Pre-existing state: a database at the mode SQLite leaves it, and debris named after a writer
    // that has exited -- a child spawned and reaped here, so its pid is certainly not alive. Marked
    // with the notice every earlier start leaves, since hardening only walks a marked dir (#882).
    std::fs::write(
        dir.path().join("CLAUDE.md"),
        format!("{}\n", cadred::paths::AGENT_NOTICE_HEADER),
    )
    .expect("notice");
    let db = dir.path().join("cadre.db");
    std::fs::write(&db, "").expect("db");
    std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o644)).expect("chmod");
    let mut writer = Command::new("true").spawn().expect("spawn");
    let dead = writer.id();
    writer.wait().expect("wait");
    drop(writer);
    let debris_name = format!("fence.json.{dead}.tmp");
    let debris = dir.path().join(&debris_name);
    std::fs::write(&debris, "{}").expect("debris");

    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );

    let mode = std::fs::metadata(&db).expect("stat").permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "mode {mode:o} after a daemon start");
    assert!(
        !debris.exists(),
        "a dead writer's temp file survived the start"
    );

    // And the change reached the log, which is the only place a user could find it: the daemon is
    // detached, so its stderr goes nowhere.
    wait_for_log(&dir, "cadre.db");
    let logs = cadre(dir.path(), &["daemon", "logs", "--json"]);
    let lines = logs.json()["lines"].as_array().expect("lines").clone();
    assert!(
        lines.iter().any(|line| line
            .as_str()
            .is_some_and(|line| line.contains("tightened") && line.contains("cadre.db"))),
        "no tightening line in {lines:?}"
    );
    assert!(
        lines.iter().any(|line| line
            .as_str()
            .is_some_and(|line| line.contains(&debris_name))),
        "no sweep line in {lines:?}"
    );
}

/// #755 item 6 end to end: one daemon start prunes `accounts.bak-*` down to the newest, logs what
/// went, and leaves everything that is not a well-formed backup alone.
#[cfg(unix)]
#[test]
fn a_daemon_start_prunes_older_account_backups_and_says_so_in_the_log() {
    let dir = StateDir::new("prune-backups");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    let backup = |name: &str| {
        let path = dir.path().join(name);
        std::fs::create_dir_all(&path).expect("backup dir");
        std::fs::write(path.join("a.json"), r#"{"usk":"a plaintext root"}"#).expect("account");
        path
    };
    let oldest = backup("accounts.bak-20260101");
    let middle = backup("accounts.bak-20260601");
    let newest = backup("accounts.bak-20260901");
    // Not a backup: the name only resembles one.
    let aside = dir.path().join("accounts.bak-20260101.txt");
    std::fs::write(&aside, "{}").expect("aside");

    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );

    assert!(newest.exists(), "the newest backup must survive a start");
    assert!(!oldest.exists(), "an older backup survived a start");
    assert!(!middle.exists(), "an older backup survived a start");
    assert!(
        aside.exists(),
        "a file that is not a backup directory was removed"
    );

    wait_for_log(&dir, "accounts.bak-20260101");
    let logs = cadre(dir.path(), &["daemon", "logs", "--json"]);
    let lines = logs.json()["lines"].as_array().expect("lines").clone();
    let text = lines
        .iter()
        .filter_map(|line| line.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        text.contains("accounts.bak-20260101"),
        "no line naming what went:\n{text}"
    );
    assert!(
        text.contains("accounts.bak-20260601"),
        "no line naming what went:\n{text}"
    );
    assert!(
        text.contains("keeping"),
        "no line naming what was kept:\n{text}"
    );
}

#[test]
fn the_top_level_stop_alias_drives_the_same_path_as_the_nested_one() {
    // The alias is new; `cadre daemon stop` is what the desktop app sends and may not change.
    let dir = StateDir::new("alias");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );

    let stop = cadre(dir.path(), &["stop", "--port", &port_s, "--json"]);
    assert_eq!(
        stop.code, 0,
        "stdout: {} stderr: {}",
        stop.stdout, stop.stderr
    );
    assert_eq!(stop.json()["method"], "shutdown");
}

#[test]
fn restart_replaces_a_running_daemon_with_a_fresh_boot() {
    let dir = StateDir::new("restart");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    let first = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        first.code, 0,
        "stdout: {} stderr: {}",
        first.stdout, first.stderr
    );
    let before = first.json()["info"]["nonce"]
        .as_str()
        .expect("nonce")
        .to_string();

    let restarted = cadre(
        dir.path(),
        &[
            "daemon", "restart", "--port", &port_s, "--wait", "30000", "--json",
        ],
    );
    assert_eq!(
        restarted.code, 0,
        "stdout: {} stderr: {}",
        restarted.stdout, restarted.stderr
    );
    assert_eq!(restarted.json()["state"], "running");
    // The nonce is minted per boot, so a changed one is proof this is a different daemon rather
    // than the same one that survived. A pid could be recycled; a nonce cannot.
    assert_ne!(
        restarted.json()["info"]["nonce"].as_str().expect("nonce"),
        before
    );
}

#[test]
fn restart_starts_a_daemon_when_none_is_running_rather_than_failing_on_the_stop_half() {
    let dir = StateDir::new("restart-cold");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };

    let run = cadre(
        dir.path(),
        &["restart", "--port", &port_s, "--wait", "30000", "--json"],
    );
    assert_eq!(run.code, 0, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert_eq!(run.json()["state"], "running");
}

#[test]
fn stopping_nothing_exits_zero_and_says_so() {
    let dir = StateDir::new("stop-nothing");
    let port = free_port().to_string();
    let run = cadre(dir.path(), &["daemon", "stop", "--port", &port, "--json"]);
    assert_eq!(run.code, 0, "{}", run.stderr);
    assert_eq!(run.json()["stopped"], false);
    assert_eq!(run.json()["reason"], "not-running");

    let human = cadre(dir.path(), &["daemon", "stop", "--port", &port]);
    assert_eq!(human.code, 0);
    assert_eq!(human.stdout, "no daemon is running");
}

#[test]
fn logs_prints_the_last_lines_and_reports_an_absent_log_as_an_empty_tail() {
    let dir = StateDir::new("logs");
    let log = dir.path().join("logs").join("daemon.log");
    std::fs::create_dir_all(log.parent().expect("log dir")).expect("log dir");

    let empty = cadre(dir.path(), &["daemon", "logs", "--json"]);
    assert_eq!(empty.code, 0, "{}", empty.stderr);
    assert_eq!(empty.json()["lines"].as_array().expect("lines").len(), 0);
    assert_eq!(
        empty.json()["file"].as_str().expect("file"),
        log.to_string_lossy(),
        "the path is reported even when there is nothing at it"
    );

    std::fs::write(&log, "a\nb\nc\n").expect("write");
    let tail = cadre(dir.path(), &["daemon", "logs", "--lines", "2"]);
    assert_eq!(tail.code, 0, "{}", tail.stderr);
    assert_eq!(tail.stdout, "b\nc");
}

#[test]
fn state_dir_actually_redirects_what_a_daemon_verb_reads() {
    // The argv spelling of `CADRE_CONFIG_DIR`, and the only channel a Windows login task has.
    // Pointed somewhere else entirely through the environment, so only the flag can produce this
    // answer.
    let dir = StateDir::new("state-dir");
    let elsewhere = StateDir::new("elsewhere");
    let output = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .args([
            "daemon",
            "logs",
            "--json",
            "--state-dir",
            &dir.path().to_string_lossy(),
        ])
        .env("CADRE_CONFIG_DIR", elsewhere.path())
        .stdin(Stdio::null())
        .output()
        .expect("spawn cadre");
    assert_eq!(output.status.code(), Some(0));
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).expect("json");
    assert_eq!(
        json["file"].as_str().expect("file"),
        dir.path().join("logs").join("daemon.log").to_string_lossy()
    );
}

/// Start a detached daemon on `port` in `dir`, answering its pid and boot nonce.
fn start_on(dir: &StateDir, port: u16) -> (i64, String) {
    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port.to_string(),
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );
    let info = &start.json()["info"];
    (
        info["pid"].as_i64().expect("pid"),
        info["nonce"].as_str().expect("nonce").to_string(),
    )
}

/// The stop gate the next two tests drive `stop_daemon` with: it may stop **only** the daemon whose
/// boot nonce it names.
///
/// That is a safety property of the tests, not something under test. Both exercise "`--state-dir`
/// alone", whose defect (issue #994 §1) was to stop whatever answers on the default port 7878 — the
/// developer's own daemon, on any machine that runs one. The CLI's gate is unrestricted, so a
/// regression driven through the binary would stop that daemon; driven through this gate, the same
/// regression is refused with `not-stoppable` and fails the test instead.
fn only(nonce: &str) -> cadre_cli::control::StopGate {
    cadre_cli::control::StopGate {
        observed_nonces: Some(vec![nonce.to_string()]),
        unrestricted: false,
    }
}

fn by_state_dir(dir: &StateDir) -> cadre_cli::control::DaemonTarget {
    cadre_cli::control::DaemonTarget {
        state_dir: Some(dir.path().to_path_buf()),
        url: None,
        port: None,
    }
}

#[tokio::test]
async fn stop_with_only_a_state_dir_stops_the_daemon_its_lock_records() {
    let dir = StateDir::new("stop-by-dir");
    let port = free_port();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };
    let (pid, nonce) = start_on(&dir, port);

    let result = cadre_cli::control::stop_daemon(&cadre_cli::control::StopOptions {
        target: by_state_dir(&dir),
        gate: only(&nonce),
        ..Default::default()
    })
    .await
    .unwrap_or_else(|failure| panic!("stop by state dir: {failure:?}"));
    assert!(result.stopped, "{result:?}");
    assert_eq!(result.pid, Some(pid));
    // Graceful, so it reached the daemon on its own port — not the lock's pid fallback, which is
    // what a probe of the wrong port that found nothing there would fall through to.
    assert_eq!(
        serde_json::to_value(result.method).expect("method"),
        "shutdown"
    );

    let after = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port.to_string(), "--json"],
    );
    assert_eq!(after.json()["state"], "stopped");
}

/// `ours`'s `daemon.lock` names `port` and `pid`, under a boot nonce no daemon has.
fn forge_lock(ours: &StateDir, port: u16, pid: u32) {
    let lock = serde_json::json!({
        "schema": 1,
        "pid": pid,
        "port": port,
        "nonce": "a-boot-long-gone",
        "startedAt": "2026-10-16T00:00:00.000Z",
        "startedBy": "cli",
        "token": "t",
    });
    std::fs::write(ours.path().join("daemon.lock"), lock.to_string()).expect("lock");
}

fn assert_still_running(theirs: &StateDir, port: u16, nonce: &str) {
    let still = cadre(
        theirs.path(),
        &["daemon", "status", "--port", &port.to_string(), "--json"],
    );
    assert_eq!(still.json()["state"], "running", "{}", still.stdout);
    assert_eq!(still.json()["info"]["nonce"], nonce);
}

#[tokio::test]
async fn stop_with_only_a_state_dir_whose_daemon_is_gone_stops_nothing() {
    // `ours` is a state dir whose daemon died without removing its lock; another state dir's daemon
    // has since taken the port that lock names. Stopping by `ours` must not stop `theirs`.
    let theirs = StateDir::new("stop-stale-theirs");
    let ours = StateDir::new("stop-stale-ours");
    let port = free_port();
    let _guard = Daemon {
        state_dir: &theirs,
        port,
    };
    let (_, nonce) = start_on(&theirs, port);

    // A pid that has certainly exited.
    let mut gone = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .arg("--version")
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn");
    let dead_pid = gone.id();
    gone.wait().expect("wait");
    forge_lock(&ours, port, dead_pid);

    // The gate would let this stop `theirs`; only reading the lock can decline to.
    let result = cadre_cli::control::stop_daemon(&cadre_cli::control::StopOptions {
        target: by_state_dir(&ours),
        gate: only(&nonce),
        ..Default::default()
    })
    .await
    .unwrap_or_else(|failure| panic!("a stale lock is not running, not a failure: {failure:?}"));
    assert!(!result.stopped, "{result:?}");
    assert_eq!(result.reason.as_deref(), Some("not-running"));
    assert_still_running(&theirs, port, &nonce);
}

#[tokio::test]
async fn stop_with_only_a_state_dir_refuses_a_daemon_its_lock_does_not_record() {
    // The lock's pid is alive — this test's own, standing in for a recycled pid — so only the boot
    // nonce can tell that the daemon on its port is somebody else's. `theirs` runs without the
    // loopback token so that `daemon.info` answers the probe at all: with a token required, the
    // stale lock's token is refused and the port reads as a conflict, which refuses for a vaguer
    // reason and never reaches the nonce check under test.
    let theirs = StateDir::new("stop-foreign-theirs");
    let ours = StateDir::new("stop-foreign-ours");
    let port = free_port();
    let _guard = Daemon {
        state_dir: &theirs,
        port,
    };
    let start = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .args([
            "daemon",
            "start",
            "--port",
            &port.to_string(),
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
            "--state-dir",
            &theirs.path().to_string_lossy(),
        ])
        .env_remove("CADRE_CONFIG_DIR")
        .env_remove("CADRE_STARTED_BY")
        .env("CADRE_REQUIRE_TOKEN", "0")
        .stdin(Stdio::null())
        .output()
        .expect("spawn cadre");
    assert_eq!(start.status.code(), Some(0), "{start:?}");
    let started: serde_json::Value = serde_json::from_slice(&start.stdout).expect("json");
    let nonce = started["info"]["nonce"]
        .as_str()
        .expect("nonce")
        .to_string();
    forge_lock(&ours, port, std::process::id());

    let refused = cadre_cli::control::stop_daemon(&cadre_cli::control::StopOptions {
        target: by_state_dir(&ours),
        gate: only(&nonce),
        ..Default::default()
    })
    .await
    .expect_err("a daemon the lock does not record was stopped");
    assert_eq!(refused.kind, "not-running", "{refused:?}");
    assert!(refused.message.contains(&port.to_string()), "{refused:?}");
    assert_still_running(&theirs, port, &nonce);
}

#[test]
fn an_unknown_verb_exits_two_with_usage() {
    let dir = StateDir::new("usage");
    let run = cadre(dir.path(), &["daemon", "frobnicate"]);
    assert_eq!(run.code, 2, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert!(run.stderr.contains("cadre daemon"), "{}", run.stderr);
}

#[test]
fn help_and_version_answer_without_touching_the_state_dir_or_the_network() {
    // `--version` in particular has to answer on a broken install, which is the install whose
    // version a reporter most needs to quote.
    let help = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .arg("--help")
        .output()
        .expect("spawn cadre");
    assert_eq!(help.status.code(), Some(0));
    let text = String::from_utf8_lossy(&help.stdout);
    for verb in ["up", "daemon", "stop", "restart"] {
        assert!(text.contains(verb), "`{verb}` missing from help: {text}");
    }

    let version = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .arg("--version")
        .output()
        .expect("spawn cadre");
    assert_eq!(version.status.code(), Some(0));
    let line = String::from_utf8_lossy(&version.stdout);
    assert!(line.contains("protocol"), "{line}");
}

/// The `daemon.log` lines, read straight from the file so the assertion does not depend on `logs`.
fn daemon_log(dir: &StateDir) -> String {
    std::fs::read_to_string(dir.path().join("logs").join("daemon.log")).unwrap_or_default()
}

/// Wait until `daemon.log` contains `needle`, returning the log either way.
///
/// `daemon start` returns once the daemon *answers*, and the daemon writes its start-up lines (the
/// banner, what hardening changed, what became of its predecessor) just after it starts answering.
/// So a read straight after the start races those writes, and under a loaded parallel run loses.
fn wait_for_log(dir: &StateDir, needle: &str) -> String {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let log = daemon_log(dir);
        if log.contains(needle) || std::time::Instant::now() >= deadline {
            return log;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// #1368 and #1369, end to end against a real daemon that has stopped answering.
///
/// `SIGSTOP` is the most faithful wedge available: the process keeps its listening socket, the
/// kernel still completes TCP handshakes on its behalf, and nothing in it runs — exactly the
/// reporter's "the WebSocket connects, but `daemon.info` gets no reply". Unix-only for that reason;
/// the classification itself is unit-tested on every platform (`probe.rs`).
#[cfg(unix)]
#[test]
fn a_wedged_daemon_is_reported_unresponsive_and_stop_ends_it_and_says_so_in_its_log() {
    let dir = StateDir::new("wedged");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };
    let start = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(
        start.code, 0,
        "stdout: {} stderr: {}",
        start.stdout, start.stderr
    );
    let pid = start.json()["info"]["pid"].as_i64().expect("pid");
    // A frozen process ignores everything but SIGKILL, so a failing assertion below must not leave
    // it behind; `Daemon`'s polite stop cannot reach it.
    // Disarmed once the stop has ended it, so a recycled pid is never signalled.
    struct KillOnDrop(Option<i64>);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            if let Some(pid) = self.0 {
                let _ = Command::new("kill")
                    .args(["-KILL", &pid.to_string()])
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
    let mut frozen_guard = KillOnDrop(Some(pid));

    let frozen = Command::new("kill")
        .args(["-STOP", &pid.to_string()])
        .status()
        .expect("kill -STOP");
    assert!(frozen.success());

    // Not "which is not a CADRE daemon": it is one, and it is ours to restart.
    let status = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port_s, "--json"],
    );
    assert_eq!(
        status.code, 4,
        "stdout: {} stderr: {}",
        status.stdout, status.stderr
    );
    let error = &status.error_json()["error"];
    assert_eq!(error["kind"], "unresponsive", "{error}");
    let message = error["message"].as_str().expect("message");
    assert!(!message.contains("not a CADRE daemon"), "{message}");
    assert!(message.contains(&pid.to_string()), "{message}");

    // A start still refuses — there is a daemon there — and says so in the same terms.
    let again = cadre(
        dir.path(),
        &["daemon", "start", "--port", &port_s, "--json"],
    );
    assert_eq!(again.code, 4, "{}", again.stderr);
    assert_eq!(again.error_json()["error"]["kind"], "unresponsive");

    // Stop ends it, where it used to refuse it as a stranger's port.
    let stop = cadre(dir.path(), &["daemon", "stop", "--port", &port_s, "--json"]);
    assert_eq!(
        stop.code, 0,
        "stdout: {} stderr: {}",
        stop.stdout, stop.stderr
    );
    let stopped = stop.json();
    assert_eq!(stopped["stopped"], true);
    assert_eq!(stopped["method"], "force");
    assert_eq!(stopped["pid"], pid);
    frozen_guard.0 = None;
    let gone = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port_s, "--json"],
    );
    assert_eq!(gone.json()["state"], "stopped", "{}", gone.stdout);
    // Killed, so its lock is still there: the app reads this as a death it may recover from.
    assert_eq!(gone.json()["uncleanExit"], true, "{}", gone.stdout);

    // #1369: the log says who ended it, because the daemon could not.
    let log = daemon_log(&dir);
    assert!(
        log.contains(&format!("force-stopping the daemon (pid {pid})")),
        "{log}"
    );

    // …and the next daemon records that its predecessor never shut down.
    let restarted = cadre(
        dir.path(),
        &[
            "daemon",
            "start",
            "--port",
            &port_s,
            "--wait",
            "30000",
            "--no-mirror",
            "--json",
        ],
    );
    assert_eq!(restarted.code, 0, "{}", restarted.stderr);
    let log = wait_for_log(&dir, "without shutting down");
    assert!(
        log.contains(&format!("the previous daemon (pid {pid}"))
            && log.contains("without shutting down"),
        "{log}"
    );
}

/// #1369: a clean stop is bookended, so a log that ends at "shutting down" means something.
#[test]
fn a_graceful_stop_logs_that_the_daemon_stopped_and_leaves_nothing_for_the_next_start_to_report() {
    let dir = StateDir::new("bookend");
    let port = free_port();
    let port_s = port.to_string();
    let _guard = Daemon {
        state_dir: &dir,
        port,
    };
    let args = [
        "daemon",
        "start",
        "--port",
        &port_s,
        "--wait",
        "30000",
        "--no-mirror",
        "--json",
    ];
    let start = cadre(dir.path(), &args);
    assert_eq!(start.code, 0, "{}", start.stderr);
    let stop = cadre(dir.path(), &["daemon", "stop", "--port", &port_s, "--json"]);
    assert_eq!(stop.code, 0, "{}", stop.stderr);
    assert_eq!(stop.json()["method"], "shutdown");
    // The process writes its last line after the port closes, so give it a moment.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !daemon_log(&dir).contains("stopped (daemon.shutdown)")
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let log = daemon_log(&dir);
    assert!(log.contains("shutting down (daemon.shutdown)"), "{log}");
    assert!(
        log.contains("stopped (daemon.shutdown), exiting with code 0"),
        "{log}"
    );
    // A clean stop removed the lock, so the status does not read as a death.
    let after = cadre(
        dir.path(),
        &["daemon", "status", "--port", &port_s, "--json"],
    );
    assert_eq!(after.json()["state"], "stopped", "{}", after.stdout);
    assert!(
        after.json().get("uncleanExit").is_none(),
        "{}",
        after.stdout
    );

    let again = cadre(dir.path(), &args);
    assert_eq!(again.code, 0, "{}", again.stderr);
    assert!(
        !daemon_log(&dir).contains("the previous daemon"),
        "{}",
        daemon_log(&dir)
    );
}
