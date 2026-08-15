//! Do the twelve crates actually compose into a process a client can talk to?
//!
//! Everything else in this workspace is tested against fakes, which is right — a fake is what makes
//! a discovery test fast and a manager test deterministic. What no fake can tell you is whether the
//! real objects fit together, and until this crate existed nothing had ever asked. So these tests
//! use no doubles at all: a real `SessionManager` over the real adapter registry, the real transport
//! server on a real loopback port, and the real `TransportClient` dialling it.
//!
//! Mirroring is **off** in every case here, deliberately: on, discovery walks
//! `~/.claude/projects`, and a test whose result depends on the developer's home directory is a test
//! that fails for a reason nobody can reproduce. The idle-footprint measurement is where mirroring
//! is on, because there the corpus is the point.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{ClientCommand, DaemonEvent};
use cadre_transport::{TransportClient, TransportClientOptions};

fn temp_state_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "cadred-compose-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("state dir");
    dir
}

fn options(state_dir: &std::path::Path) -> cadred::DaemonOptions {
    cadred::DaemonOptions {
        // Port 0: the OS picks. A fixed 7878 would make these tests fail against the developer's
        // own running daemon, which is the machine they are most likely to be run on.
        port: 0,
        mirror: false,
        relay: false,
        state_dir: Some(state_dir.to_path_buf()),
        lock: true,
        require_token: false,
        started_by: cadre_protocol::generated::DaemonInfoResultStartedBy::Foreground,
    }
}

/// Connect, send one command, and return the first event matching `pick`.
async fn ask<T: Send + 'static>(
    port: u16,
    command: ClientCommand,
    pick: impl Fn(&DaemonEvent) -> Option<T> + Send + Sync + 'static,
) -> Option<T> {
    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions { connect_timeout_ms: 5_000 },
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
        if let Some(value) = pick(event) {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(value);
            }
        }
    }));
    client.connect().await.expect("connect");
    client.send(&command);
    let answer = tokio::time::timeout(Duration::from_secs(5), rx).await.ok().and_then(Result::ok);
    client.close().await;
    answer
}

#[tokio::test]
async fn the_daemon_comes_up_and_answers_daemon_info_over_a_real_socket() {
    let state_dir = temp_state_dir("info");
    let daemon = cadred::start_daemon(options(&state_dir)).await.expect("start");
    let info = ask(
        daemon.port,
        ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        }),
        |event| match event {
            DaemonEvent::DaemonInfoResult(info) => Some(info.clone()),
            _ => None,
        },
    )
    .await
    .expect("daemon.info answered");

    assert_eq!(info.port, i64::from(daemon.port), "the reported port must be the bound one");
    assert_eq!(info.url, format!("ws://127.0.0.1:{}", daemon.port));
    assert_eq!(info.pid, i64::from(std::process::id()));
    assert_eq!(info.state_dir, state_dir.to_string_lossy());
    assert!(info.bindings.is_empty(), "no relay configured");
    // The advertisement is a fact about *this machine*, so which vendors appear depends on what is
    // installed. What must always hold is that the daemon has an opinion: either it can run
    // something, or it says why not.
    assert!(
        !info.capabilities.is_empty() || info.unavailable.is_some(),
        "a daemon that advertises neither a capability nor a reason has not probed at all"
    );
    // Node is gone, and the field says so rather than inventing a version.
    assert!(info.node_version.starts_with("none"), "{}", info.node_version);
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn a_client_shutdown_is_acked_and_releases_the_wait() {
    let state_dir = temp_state_dir("shutdown");
    let daemon = cadred::start_daemon(options(&state_dir)).await.expect("start");
    let ack = ask(
        daemon.port,
        ClientCommand::DaemonShutdownCmd(cadre_protocol::generated::DaemonShutdownCmd {
            r#type: cadre_protocol::generated::DaemonShutdownCmd::TYPE.to_string(),
        }),
        |event| match event {
            DaemonEvent::DaemonShutdownAck(ack) => Some(ack.accepted),
            _ => None,
        },
    )
    .await;
    assert_eq!(ack, Some(true));
    // The wait `main` parks on must now be resolved, or `cadre daemon stop` hangs.
    tokio::time::timeout(Duration::from_secs(5), daemon.shutdown_requested())
        .await
        .expect("shutdown_requested must resolve after a daemon.shutdown");
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn session_list_reaches_the_session_manager() {
    // Proof that the *default* route works, not just the two commands the composition root
    // intercepts: `session.list` is answered by `cadre-daemon`, through the async bridge, over the
    // real socket. If the spawn-and-forward in `DaemonHost::handle` were wrong, this would time out
    // rather than fail loudly — which is why it is asserted rather than assumed.
    let state_dir = temp_state_dir("list");
    let daemon = cadred::start_daemon(options(&state_dir)).await.expect("start");
    let sessions = ask(
        daemon.port,
        ClientCommand::SessionList(cadre_protocol::generated::SessionList {
            r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
        }),
        |event| match event {
            DaemonEvent::SessionListResult(result) => Some(result.sessions.clone()),
            _ => None,
        },
    )
    .await
    .expect("session.list answered");
    assert!(sessions.is_empty(), "a fresh daemon holds no sessions: {sessions:?}");
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn project_list_reaches_the_project_manager() {
    // The third route: a VCS command, answered by `cadre-daemon-support`'s `ProjectManager`, which
    // the session manager knows nothing about. Together with the test above this pins all three
    // branches of the router.
    let state_dir = temp_state_dir("projects");
    let daemon = cadred::start_daemon(options(&state_dir)).await.expect("start");
    let projects = ask(
        daemon.port,
        ClientCommand::ProjectListCmd(cadre_protocol::generated::ProjectListCmd {
            r#type: cadre_protocol::generated::ProjectListCmd::TYPE.to_string(),
        }),
        |event| match event {
            DaemonEvent::ProjectListResult(result) => Some(result.projects.clone()),
            _ => None,
        },
    )
    .await
    .expect("project.list answered");
    assert!(projects.is_empty(), "{projects:?}");
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn a_second_daemon_on_one_state_dir_is_refused_and_the_first_keeps_serving() {
    // §7.6's whole purpose. The failure this prevents is not an inconvenience: two daemons on one
    // state dir enrol as the same relay machine id, split the session registry and contend over
    // archive key epochs.
    let state_dir = temp_state_dir("lock");
    let first = cadred::start_daemon(options(&state_dir)).await.expect("first start");
    let refusal = cadred::start_daemon(options(&state_dir)).await;
    let message = refusal.expect_err("the second daemon must be refused").to_string();
    assert!(message.contains(&std::process::id().to_string()), "{message}");

    // And the refusal did not take the first daemon's lock with it — the failure mode of a naive
    // "release on error" path, which would leave the machine with a running daemon and a free lock.
    let info = ask(
        first.port,
        ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        }),
        |event| match event {
            DaemonEvent::DaemonInfoResult(info) => Some(info.clone()),
            _ => None,
        },
    )
    .await
    .expect("the first daemon still answers");
    assert_eq!(
        cadred::lock::read_lock_record(&state_dir).expect("lock record").nonce,
        info.nonce,
        "the lock must still name the daemon that is actually running"
    );
    first.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}
