//! **A machine enrolled while the daemon is running comes online without a restart.**
//!
//! This is the one claim the reworked #349 rests on, asserted against a real daemon over a real
//! socket rather than against `BindingUplinks` in isolation: the unit tests in
//! `cadred::bindings` prove the reconcile is idempotent and additive, and what they cannot prove is
//! that `start_daemon` *wired* it — that the watch is armed, that `daemon.info` reads the live set
//! instead of the boot-time one, and that the whole path holds through the composition root.
//!
//! Before the rework there was nothing to assert here: `read_bindings` was called once, on line 181
//! of `daemon.rs`, and no second call existed anywhere in the process. The test therefore fails
//! against that code by construction, which is the property that makes it worth having.
//!
//! # Why its own file
//!
//! `start_daemon` reads bindings from `CADRE_CONFIG_DIR ?? ~/.cadre` — the **config** dir, which is
//! not `DaemonOptions::state_dir` and has no per-daemon override. So this test has to set a
//! process-global environment variable, and cargo gives each `tests/*.rs` its own process: one test
//! per binary is the only way that variable cannot be observed by a test that did not ask for it.
//! (`compose.rs` runs eight tests in parallel threads and must stay out of this.)
//!
//! No relay answers `relay.invalid`, so the uplink's `start()` fails and says so on stderr. That is
//! deliberate and is not what is under test: the question is whether the daemon *picks the binding
//! up* — whether it is carrying an uplink for it — not whether a relay was there to accept it.

use std::time::Duration;

use cadre_protocol::generated::{ClientCommand, DaemonEvent, DaemonInfoResult};
use cadre_transport::{TransportClient, TransportClientOptions};

/// One `daemon.info` round trip over the loopback socket, as a client makes it.
async fn info(port: u16) -> DaemonInfoResult {
    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions {
            connect_timeout_ms: 5_000,
        },
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let _subscription = client.on_event(std::sync::Arc::new(move |event: &DaemonEvent| {
        if let DaemonEvent::DaemonInfoResult(result) = event {
            if let Some(tx) = tx.lock().expect("info channel").take() {
                let _ = tx.send(result.clone());
            }
        }
    }));
    client.connect().await.expect("connect");
    client.send(&ClientCommand::DaemonInfoCmd(
        cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        },
    ));
    let answer = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .expect("daemon.info timed out")
        .expect("daemon.info");
    client.close().await;
    answer
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_enrolled_under_a_running_daemon_comes_online_without_a_restart() {
    let config_dir = std::env::temp_dir().join(format!(
        "cadred-live-bindings-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&config_dir).expect("config dir");
    // Safe here in a way it would not be in `compose.rs`: one test, one process. See the module docs.
    std::env::set_var("CADRE_CONFIG_DIR", &config_dir);

    let daemon = cadred::start_daemon(cadred::DaemonOptions {
        // The OS picks, so this cannot collide with the developer's own daemon on 7878.
        port: 0,
        // Off: on, discovery walks `~/.claude/projects` and the result depends on whose machine this
        // is. `compose.rs` gives the same reason.
        mirror: false,
        // The point of the test.
        relay: true,
        state_dir: Some(config_dir.clone()),
        lock: true,
        require_token: false,
        started_by: cadre_protocol::generated::DaemonInfoResultStartedBy::Foreground,
        ..Default::default()
    })
    .await
    .expect("start");

    assert!(
        info(daemon.port).await.bindings.is_empty(),
        "the daemon booted with no relay binding, which is the state #51 starts from"
    );

    // What `cadre machine add` writes, and what the desktop app's one click writes through it.
    cadred::paths::append_binding(
        &config_dir,
        &cadred::paths::Binding {
            binding_id: "b-live".to_string(),
            relay_url: "http://relay.invalid".to_string(),
            machine_id: "m-live".to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk".to_string(),
            workspace_id: "w-live".to_string(),
            account_id: "acct-live".to_string(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        },
    )
    .expect("binding");

    // Generously bounded, and bounded rather than slept: the assertion is that the watch fires, not
    // how fast. `WATCH_DEBOUNCE` is 200 ms and `ReadDirectoryChangesW` reports well inside that.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let mut reported = Vec::new();
    while std::time::Instant::now() < deadline {
        reported = info(daemon.port).await.bindings;
        if !reported.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    assert_eq!(
        reported.len(),
        1,
        "the running daemon never picked the new binding up"
    );
    assert_eq!(reported[0].binding_id, "b-live");
    assert_eq!(reported[0].machine_id, "m-live");
    assert_eq!(reported[0].workspace_id.as_deref(), Some("w-live"));
    // §7.3: ids and URLs only. The secret key is in the file this test just wrote, so the assertion
    // is worth making here as well as in the unit tests — this is the payload that leaves the process.
    let serialised = serde_json::to_string(&reported[0]).expect("binding info");
    assert!(
        !serialised.contains("sk"),
        "key material reached daemon.info: {serialised}"
    );

    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&config_dir);
}
