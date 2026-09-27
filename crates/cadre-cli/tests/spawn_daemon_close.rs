//! #799, through the real binary: a daemon that closes the socket straight after the WebSocket
//! upgrade makes `cadre spawn` exit non-zero **promptly**, saying so, instead of waiting forever.
//!
//! The stub stands in for the two real ways to get there — a daemon refusing the loopback token
//! (it closes without a word) and a CLI that read `daemon.lock` from a different state directory
//! than the daemon it dialled. `loopback_auth.rs` drives the second one against a real `cadre up`.
//!
//! Stdin is held **open** for the whole run, because that is an interactive terminal and the case
//! that hung: with stdin at EOF the run at least had its spawn deadline to fall back on.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use futures::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

/// Well under the 60s spawn deadline, so passing cannot mean "the deadline caught it".
const PROMPTLY: Duration = Duration::from_secs(15);

#[derive(Clone, Copy)]
enum Goodbye {
    /// A close frame with a status and a reason — both must reach the user.
    Coded,
    /// A close frame with no status, which is exactly how the daemon refuses a bad token.
    Bare,
    /// No close frame at all: the TCP connection just drops.
    Drop,
}

/// Accept one upgrade, say goodbye, and keep the listener alive for the rest of the test.
async fn stub_daemon(goodbye: Goodbye) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                match goodbye {
                    Goodbye::Coded => {
                        let _ = socket
                            .send(Message::Close(Some(CloseFrame {
                                code: CloseCode::from(4001),
                                reason: "stub says no".into(),
                            })))
                            .await;
                        // Drain so the close handshake completes and the stream ends on its own.
                        while socket.next().await.is_some() {}
                    }
                    Goodbye::Bare => {
                        let _ = socket.send(Message::Close(None)).await;
                        while socket.next().await.is_some() {}
                    }
                    Goodbye::Drop => drop(socket),
                }
            });
        }
    });
    port
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-spawn-close-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Run `cadre spawn` against `port` with stdin held open; its exit code, stderr, and how long it took.
fn spawn_against(port: u16, name: &str) -> (Option<i32>, String, Duration) {
    // An empty state directory: no `daemon.lock`, so no token — and nothing of the developer's.
    let state = TempDir::new(name);
    let mut child = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .args([
            "spawn",
            "--vendor",
            "claude",
            "--url",
            &format!("ws://127.0.0.1:{port}"),
        ])
        .env("CADRE_CONFIG_DIR", &state.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cadre");
    // Held, never dropped, until the child has exited: an open terminal.
    let _stdin = child.stdin.take().expect("stdin");
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            break Some(status);
        }
        if started.elapsed() > PROMPTLY {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let elapsed = started.elapsed();
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut stderr)
        .expect("read stderr");
    (status.and_then(|status| status.code()), stderr, elapsed)
}

async fn assert_spawn_fails_fast(goodbye: Goodbye, name: &str) -> String {
    let port = stub_daemon(goodbye).await;
    let label = format!("{name}-{port}");
    let (code, stderr, elapsed) = tokio::task::spawn_blocking(move || spawn_against(port, &label))
        .await
        .expect("join");
    assert!(
        code.is_some(),
        "`cadre spawn` was still running after {elapsed:?} against a daemon that had closed the \
         socket (#799). stderr so far:\n{stderr}"
    );
    assert_eq!(
        code,
        Some(1),
        "a closed connection is a failure; stderr:\n{stderr}"
    );
    assert!(
        stderr.contains("connection closed") || stderr.contains("closed the connection"),
        "the close must be named; stderr:\n{stderr}"
    );
    stderr
}

#[tokio::test(flavor = "multi_thread")]
async fn a_close_with_a_code_and_reason_ends_spawn_and_says_both() {
    let stderr = assert_spawn_fails_fast(Goodbye::Coded, "coded").await;
    assert!(
        stderr.contains("stub says no"),
        "the daemon's reason must reach the user:\n{stderr}"
    );
    assert!(
        stderr.contains("close code 4001"),
        "the close code must reach the user:\n{stderr}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bare_close_like_a_refused_token_ends_spawn_and_names_the_likely_cause() {
    let stderr = assert_spawn_fails_fast(Goodbye::Bare, "bare").await;
    assert!(
        stderr.contains("state directory"),
        "a silent close should name the token:\n{stderr}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_ends_spawn() {
    assert_spawn_fails_fast(Goodbye::Drop, "drop").await;
}
