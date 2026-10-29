//! The agent's spawn keeps a half-created socket out (#1532), and everything else about its
//! lifetime is what the SDK's `AcpAgent` did. Several cases run the same script through both and
//! compare.

use std::time::Duration;

use agent_client_protocol::schema::v1::InitializeRequest;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::{AcpAgent, AcpAgentConfig, Agent, Client, ConnectTo, ConnectionTo};

use super::AgentProcess;

/// `/bin/sh -c <script>`, as an agent config.
fn script(script: &str) -> AcpAgentConfig {
    AcpAgentConfig::new("/bin/sh").args(["-c", script])
}

/// Connects a client that never finishes on its own, so the agent's exit is what ends it.
async fn until_the_agent_exits(agent: impl ConnectTo<Client>) -> agent_client_protocol::Error {
    let outcome = tokio::time::timeout(
        Duration::from_secs(10),
        Client.builder().name("test").connect_with(
            agent,
            async |_cx: ConnectionTo<Agent>| -> agent_client_protocol::Result<()> {
                futures::future::pending().await
            },
        ),
    )
    .await
    .expect("the agent's exit did not end the connection");
    outcome.expect_err("the agent exits non-zero, which is an error")
}

/// What a person ends up reading, which is where an exit report goes.
fn message(error: &agent_client_protocol::Error) -> String {
    serde_json::to_string(error).expect("an error serializes")
}

/// A listening socket left in the state macOS gives every new socket for a moment: open, and not
/// yet marked close-on-exec. An agent forked by another thread in that moment sees exactly this.
#[cfg(target_os = "macos")]
fn listener_in_the_race_window() -> std::net::TcpListener {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    rustix::io::fcntl_setfd(&listener, rustix::io::FdFlags::empty())
        .expect("could not clear FD_CLOEXEC");
    listener
}

/// The fix. The probe reports on stderr and exits non-zero, so the report comes back in the exit
/// error. `[` is a shell builtin, so the `stat` of `/dev/fd/N` is the agent's own table.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn the_agent_does_not_inherit_a_socket_not_yet_marked_close_on_exec() {
    use std::os::fd::AsRawFd as _;
    let listener = listener_in_the_race_window();
    let fd = listener.as_raw_fd();
    let probe = format!(
        "if [ -S /dev/fd/{fd} ]; then echo probe=inherited >&2; else echo probe=closed >&2; fi; \
         exit 3"
    );

    // The control: the SDK's own spawn does hand the agent the socket, so the probe can see it.
    let unprotected = until_the_agent_exits(AcpAgent::new(script(&probe))).await;
    assert!(
        message(&unprotected).contains("probe=inherited"),
        "{unprotected:?}"
    );

    let protected = until_the_agent_exits(AgentProcess::new(script(&probe))).await;
    assert!(
        message(&protected).contains("probe=closed"),
        "{protected:?}"
    );
    drop(listener);
}

/// A failing agent is reported exactly as the SDK reported it: status and stderr, which is what
/// `failure::explain` reads.
#[tokio::test]
async fn a_failed_agent_is_reported_as_the_sdk_reported_it() {
    let failing = "echo 'gemini: not authenticated' >&2; exit 41";
    let sdk = until_the_agent_exits(AcpAgent::new(script(failing))).await;
    let ours = until_the_agent_exits(AgentProcess::new(script(failing))).await;
    assert_eq!(message(&ours), message(&sdk));
    assert!(message(&ours).contains("not authenticated"), "{ours:?}");
}

/// Only the last 64 KiB of a long stderr is kept, and the report says so, as the SDK's did.
#[tokio::test]
async fn a_long_stderr_is_cut_to_its_tail_as_the_sdk_cut_it() {
    let noisy = "i=0; while [ $i -lt 2000 ]; do \
                 echo \"line $i of a long stderr that overflows the capture\" >&2; \
                 i=$((i+1)); done; exit 1";
    let sdk = until_the_agent_exits(AcpAgent::new(script(noisy))).await;
    let ours = until_the_agent_exits(AgentProcess::new(script(noisy))).await;
    assert_eq!(message(&ours), message(&sdk));
    assert!(message(&ours).contains("stderr truncated"), "{ours:?}");
}

/// A program that does not exist fails the connection, with the SDK's error.
#[tokio::test]
async fn a_missing_agent_fails_as_the_sdk_failed() {
    let missing = AcpAgentConfig::new("/definitely/not/a/gemini");
    let sdk = until_the_agent_exits(AcpAgent::new(missing.clone())).await;
    let ours = until_the_agent_exits(AgentProcess::new(missing)).await;
    assert_eq!(message(&ours), message(&sdk));
}

/// The stdio is the protocol: a request goes out on stdin and its answer comes back on stdout,
/// and when the client is done the agent sees EOF and the connection ends cleanly.
#[tokio::test]
async fn the_protocol_runs_over_the_agents_stdio_and_ends_cleanly() {
    // A one-request ACP agent: answer `initialize` with the id it was sent (the SDK's ids are
    // strings), then wait for EOF.
    let agent = r#"read -r request
id=$(printf '%s' "$request" | sed 's/.*"id":\("[^"]*"\).*/\1/')
printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\n' "$id"
while read -r _; do :; done"#;
    let version = tokio::time::timeout(
        Duration::from_secs(10),
        Client.builder().name("test").connect_with(
            AgentProcess::new(script(agent)),
            async |cx: ConnectionTo<Agent>| {
                let initialized = cx
                    .send_request(InitializeRequest::new(ProtocolVersion::V1))
                    .block_task()
                    .await?;
                Ok(initialized.protocol_version)
            },
        ),
    )
    .await
    .expect("the session did not end")
    .expect("the handshake succeeds and the agent exits cleanly");
    assert_eq!(version, ProtocolVersion::V1);
}

/// Dropping the connection — `stop` — kills the agent's whole process group, so the program a
/// launcher started dies with the launcher.
#[tokio::test]
async fn dropping_the_connection_kills_the_agents_process_group() {
    let dir = std::env::temp_dir().join(format!("cadre-acp-group-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let pid_file = dir.join("grandchild.pid");
    let _ = std::fs::remove_file(&pid_file);
    let launcher = format!(
        "sleep 60 & echo $! > '{}'; exec sleep 60",
        pid_file.display()
    );

    let connection = tokio::spawn(until_the_agent_exits(AgentProcess::new(script(&launcher))));
    let grandchild = async {
        loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<i32>() {
                    return rustix::process::Pid::from_raw(pid).expect("a real pid");
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let grandchild = tokio::time::timeout(Duration::from_secs(10), grandchild)
        .await
        .expect("the launcher never started its program");
    assert!(rustix::process::test_kill_process(grandchild).is_ok());

    connection.abort();
    let _ = connection.await;

    // SIGKILL is immediate, but the grandchild is reaped by whoever adopts it; until then it is
    // a zombie, which still answers a signal test.
    let gone = async {
        while rustix::process::test_kill_process(grandchild).is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let gone = tokio::time::timeout(Duration::from_secs(10), gone).await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        gone.is_ok(),
        "the launcher's program outlived the connection"
    );
}
