//! #1368 and #1369 against a real daemon frozen with `SIGSTOP`, in a test binary of its own.
//!
//! **Its own binary on purpose.** A frozen daemon keeps every listening socket it holds, including
//! the ephemeral ones its internal servers bind, and answers on none of them. Cargo runs the tests of
//! one binary in parallel, so a neighbour in `daemon_lifecycle.rs` whose `free_port` landed on one of
//! those sockets would read it as a wedged daemon and fail. Integration test binaries run one after
//! another, which removes the overlap.
//!
//! Unix-only, the whole binary: `SIGSTOP` is the wedge, so on Windows there is no test here and the
//! helpers below would be dead code.
#![cfg(unix)]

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

fn daemon_log(dir: &StateDir) -> String {
    std::fs::read_to_string(dir.path().join("logs").join("daemon.log")).unwrap_or_default()
}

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
    // A forced stop is still deliberate: the killed daemon's lock is removed, so the app does not
    // read this as a death and restart what the user just ended.
    assert!(gone.json().get("uncleanExit").is_none(), "{}", gone.stdout);

    // #1369: the log says who ended it, because the daemon could not.
    let log = daemon_log(&dir);
    assert!(
        log.contains(&format!("force-stopping the daemon (pid {pid})")),
        "{log}"
    );

    // …and the next daemon has no predecessor to report, because the stop already said why.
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
    let log = wait_for_log(&dir, "=== start ===");
    assert!(
        !log.contains(&format!("the previous daemon (pid {pid}")),
        "{log}"
    );
}
