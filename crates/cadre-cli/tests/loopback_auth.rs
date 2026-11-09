//! #746, end to end through the real binary: the loopback socket a plain `cadre up` serves refuses
//! a command sent without the token, refuses a web page's `Origin` at the upgrade, and still lets
//! every client CADRE ships in — the CLI's own verbs read `daemon.lock` and present the token.
//!
//! The binary rather than `cadred::start_daemon`, because the default under test is the *verb's*:
//! `cadre up` is what the desktop app's `cadre daemon start` runs, and the flag that decides
//! whether the token is required is read there.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

struct StateDir(PathBuf);

impl StateDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-loopback-auth-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("state dir");
        // See `daemon_lifecycle.rs`: discovery would otherwise walk the developer's transcripts.
        std::fs::write(dir.join("config.json"), r#"{"mirror":{"enabled":false}}"#)
            .expect("mirror off");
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

/// A foreground `cadre up` on a free port, killed on drop.
struct Up {
    child: Child,
    port: u16,
    stderr: std::sync::Arc<std::sync::Mutex<String>>,
}

impl Drop for Up {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn up(state_dir: &Path, require_token: Option<&str>) -> Up {
    let mut command = cadre_process::command(env!("CARGO_BIN_EXE_cadre"));
    command
        .args([
            "up",
            "--port",
            "0",
            "--no-mirror",
            "--state-dir",
            &state_dir.to_string_lossy(),
        ])
        .env_remove("CADRE_CONFIG_DIR")
        .env_remove("CADRE_STARTED_BY")
        .env_remove("CADRE_ALLOWED_ORIGINS")
        .env_remove("CADRE_REQUIRE_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(value) = require_token {
        command.env("CADRE_REQUIRE_TOKEN", value);
    }
    let mut child = command.spawn().expect("spawn cadre up");
    let stderr = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let sink = std::sync::Arc::clone(&stderr);
    let err = child.stderr.take().expect("stderr");
    std::thread::spawn(move || {
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            let mut all = sink.lock().unwrap();
            all.push_str(&line);
            all.push('\n');
        }
    });
    let out = child.stdout.take().expect("stdout");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(url) = line.strip_prefix("cadre daemon listening on ") {
                let _ = tx.send(url.to_string());
            }
        }
    });
    let url = rx
        .recv_timeout(Duration::from_secs(60))
        .expect("cadre up announced its url");
    let port = url
        .rsplit(':')
        .next()
        .and_then(|p| p.parse().ok())
        .expect("a port in the url");
    Up {
        child,
        port,
        stderr,
    }
}

fn lock_token(state_dir: &Path) -> String {
    let raw = std::fs::read_to_string(state_dir.join("daemon.lock")).expect("daemon.lock");
    let lock: serde_json::Value = serde_json::from_str(&raw).expect("lock json");
    lock["token"]
        .as_str()
        .expect("a token in the lock")
        .to_string()
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn dial(port: u16, origin: Option<&str>) -> Result<Socket, WsError> {
    let mut request = format!("ws://127.0.0.1:{port}")
        .into_client_request()
        .expect("request");
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("origin", HeaderValue::from_str(origin).expect("header"));
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
}

/// Say hello (with `token`, if any), ask for `session.list`, and report whether it was answered.
async fn session_list_answered(socket: &mut Socket, token: Option<&str>) -> bool {
    let mut hello = serde_json::json!({ "type": "client.hello", "userId": "u", "name": "t" });
    if let Some(token) = token {
        hello["token"] = serde_json::Value::String(token.to_string());
    }
    socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .expect("hello");
    socket
        .send(Message::Text(r#"{"type":"session.list"}"#.into()))
        .await
        .expect("session.list");
    let read = async {
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Text(text) = message {
                if text.as_str().contains("\"session.list.result\"") {
                    return true;
                }
            }
        }
        false
    };
    tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .unwrap_or(false)
}

#[tokio::test]
async fn a_hello_without_the_token_is_refused_by_default_and_one_with_it_is_served() {
    let dir = StateDir::new("default");
    let daemon = up(dir.path(), None);

    let mut anonymous = dial(daemon.port, None)
        .await
        .expect("a native dial upgrades");
    assert!(
        !session_list_answered(&mut anonymous, None).await,
        "a plain `cadre up` answered a command from a client with no token"
    );

    let mut wrong = dial(daemon.port, None).await.expect("upgrade");
    assert!(
        !session_list_answered(&mut wrong, Some("not-the-token")).await,
        "a wrong token was accepted"
    );

    let token = lock_token(dir.path());
    let mut owner = dial(daemon.port, None).await.expect("upgrade");
    assert!(
        session_list_answered(&mut owner, Some(&token)).await,
        "the lock's token was refused"
    );
}

#[tokio::test]
async fn the_escape_hatch_opens_the_socket_again_and_says_so() {
    let dir = StateDir::new("escape");
    let daemon = up(dir.path(), Some("0"));

    let mut anonymous = dial(daemon.port, None).await.expect("upgrade");
    assert!(
        session_list_answered(&mut anonymous, None).await,
        "CADRE_REQUIRE_TOKEN=0 still required it"
    );

    let stderr = daemon.stderr.lock().unwrap().clone();
    assert!(
        stderr.contains("CADRE_REQUIRE_TOKEN=0") && stderr.contains("any local user"),
        "switching the token off was not logged: {stderr}"
    );
    let log = std::fs::read_to_string(cadred::paths::log_path(dir.path())).unwrap_or_default();
    assert!(
        log.contains("CADRE_REQUIRE_TOKEN=0"),
        "the daemon log does not record it: {log}"
    );
}

#[tokio::test]
async fn a_web_page_origin_is_refused_at_the_upgrade_even_with_the_escape_hatch() {
    let dir = StateDir::new("origin");
    // The token off, so the only thing standing between the page and the daemon is the Origin
    // check — which is exactly what this measures.
    let daemon = up(dir.path(), Some("0"));

    match dial(daemon.port, Some("https://attacker.example")).await {
        Err(WsError::Http(response)) => assert_eq!(response.status().as_u16(), 403),
        Err(other) => panic!("refused, but not with a 403: {other}"),
        Ok(_) => panic!("a foreign Origin was upgraded"),
    }
    // Recorded where a user can find it. The log file and not only stderr, because the daemon the
    // desktop app starts is detached and has no stderr at all — which is where a "why can't this
    // page connect" question gets asked (#746).
    // Polled: the refusal is reported by the connection task a moment after the 403 goes out.
    let mut log = String::new();
    for _ in 0..100 {
        log = std::fs::read_to_string(cadred::paths::log_path(dir.path())).unwrap_or_default();
        if log.contains("refused a websocket upgrade from origin") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        log.contains("refused a websocket upgrade from origin") && log.contains("attacker.example"),
        "the refused origin is not in the daemon log: {log}"
    );

    // This platform's webview origins, which is all a daemon on it admits.
    for origin in cadre_transport::tauri_origins() {
        let mut socket = dial(daemon.port, Some(origin))
            .await
            .unwrap_or_else(|e| panic!("{origin}: {e}"));
        assert!(
            session_list_answered(&mut socket, None).await,
            "{origin} was not served"
        );
    }
}

/// The verbs that dial the local daemon read the token out of `daemon.lock`. `daemon status` shows
/// the daemon running, and `daemon stop` gets its shutdown through the token-gated socket — a stop
/// that fell back to killing the pid would report `force`.
#[test]
fn the_cli_verbs_still_reach_a_token_protected_daemon() {
    let dir = StateDir::new("verbs");
    let daemon = up(dir.path(), None);
    let port = daemon.port.to_string();
    let run = |args: &[&str]| {
        let output = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
            .args(args)
            .args([
                "--port",
                &port,
                "--state-dir",
                &dir.path().to_string_lossy(),
                "--json",
            ])
            .env_remove("CADRE_CONFIG_DIR")
            .env_remove("CADRE_STARTED_BY")
            .stdin(Stdio::null())
            .output()
            .expect("spawn cadre");
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        serde_json::from_str::<serde_json::Value>(stdout.trim())
            .unwrap_or_else(|e| panic!("{args:?} printed no JSON ({e}): {stdout}"))
    };

    let status = run(&["daemon", "status"]);
    assert_eq!(status["state"], "running", "{status}");

    let stopped = run(&["daemon", "stop", "--timeout", "10000"]);
    assert_eq!(stopped["stopped"], true, "{stopped}");
    assert_eq!(
        stopped["method"], "shutdown",
        "the shutdown was not accepted over the socket: {stopped}"
    );
    drop(daemon);
}

/// `cadre spawn` against a plain `cadre up` has to present the token it reads from `daemon.lock`,
/// or its `session.spawn` is dropped and the run waits forever.
///
/// The spawn names an adapter id that does not exist, so a *dispatched* spawn is answered at once
/// with a refusal naming it — which is the proof the command got past the token gate — and no agent
/// is ever started, whatever is installed on the machine running this.
#[test]
fn cadre_spawn_presents_the_token_it_reads_from_the_lock() {
    let dir = StateDir::new("spawn");
    let daemon = up(dir.path(), None);
    let url = format!("ws://127.0.0.1:{}", daemon.port);
    let cwd = dir.path().to_string_lossy().to_string();

    let mut child = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args([
            "spawn",
            "--vendor",
            "claude",
            "--url",
            &url,
            "--adapter",
            "no-such-adapter-0746",
            "--cwd",
            &cwd,
        ])
        // How a verb finds the lock for the default state directory.
        .env("CADRE_CONFIG_DIR", dir.path())
        .env_remove("CADRE_STARTED_BY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cadre spawn");
    // A spawn the daemon dropped never ends on its own; this is the bound on "never".
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = child.try_wait().expect("wait") {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("`cadre spawn` was never answered: its session.spawn did not get past the token gate");
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut stderr = String::new();
    std::io::Read::read_to_string(&mut child.stderr.take().expect("stderr"), &mut stderr)
        .expect("read");
    assert_eq!(status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("no-such-adapter-0746"),
        "the refusal is not the daemon's answer to this spawn: {stderr}"
    );
}

/// Issue #799, against the real daemon: a `cadre spawn` that reads a **different** state directory
/// than the daemon it dials finds no `daemon.lock`, presents no token, and is refused — which the
/// daemon does by closing the socket without a word. The run has to end on that close, promptly and
/// non-zero, rather than wait forever with the terminal still open.
#[test]
fn cadre_spawn_reading_another_state_dir_fails_fast_instead_of_hanging() {
    let dir = StateDir::new("spawn-other-dir");
    let elsewhere = StateDir::new("spawn-other-dir-cli");
    let daemon = up(dir.path(), None);
    let url = format!("ws://127.0.0.1:{}", daemon.port);
    let cwd = dir.path().to_string_lossy().to_string();

    let mut child = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args([
            "spawn",
            "--vendor",
            "claude",
            "--url",
            &url,
            "--adapter",
            "no-such-adapter-0799",
            "--cwd",
            &cwd,
        ])
        // Not the daemon's directory: no lock here, so no token.
        .env("CADRE_CONFIG_DIR", elsewhere.path())
        .env_remove("CADRE_STARTED_BY")
        // Held open, as a terminal is — the case that used to hang.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cadre spawn");
    let _stdin = child.stdin.take().expect("stdin");
    // Far inside the 60s spawn deadline, so passing cannot mean the deadline rescued it.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = child.try_wait().expect("wait") {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("`cadre spawn` kept waiting after the daemon refused it and closed the socket (#799)");
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut stderr = String::new();
    std::io::Read::read_to_string(&mut child.stderr.take().expect("stderr"), &mut stderr)
        .expect("read");
    assert_eq!(status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("the daemon closed the connection") && stderr.contains("found none"),
        "the refusal must say the connection closed and name the likely cause: {stderr}"
    );
    drop(daemon);
}

/// The probe identifies a token-protected daemon with or without the token (#868). Without one it
/// must not send a hello at all: a token-less hello is a wrong token, the connection ends before
/// `daemon.info` is answered, and a healthy daemon would be classified as a port conflict.
#[tokio::test]
async fn the_probe_identifies_a_token_protected_daemon_with_or_without_the_token() {
    let state = StateDir::new("probe");
    let daemon = up(state.path(), None);
    let url = format!("ws://127.0.0.1:{}", daemon.port);

    let without = cadre_cli::probe::request_daemon_info(&url, None, 5000).await;
    assert!(
        without.is_some(),
        "daemon.info must be answered to a probe that has no token"
    );
    // Before authentication a current daemon withholds its nonce and paths (#995 §1)...
    assert_eq!(
        without.as_ref().map(|info| info.nonce.as_str()),
        Some(cadre_protocol::DAEMON_INFO_REDACTED)
    );
    // ...and the probe that holds the token gets them, after the daemon proved itself.
    let raw = std::fs::read_to_string(state.path().join("daemon.lock")).expect("daemon.lock");
    let lock: serde_json::Value = serde_json::from_str(&raw).expect("lock json");
    let credentials = cadre_transport::LoopbackCredentials {
        token: lock_token(state.path()),
        boot_nonce: lock["nonce"].as_str().map(str::to_string),
    };
    let with = cadre_cli::probe::request_daemon_info(&url, Some(&credentials), 5000).await;
    assert_eq!(
        with.map(|info| info.nonce),
        lock["nonce"].as_str().map(str::to_string)
    );
}
