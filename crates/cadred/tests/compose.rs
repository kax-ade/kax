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
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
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
        ..Default::default()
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
        TransportClientOptions {
            connect_timeout_ms: 5_000,
        },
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
    let answer = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .ok()
        .and_then(Result::ok);
    client.close().await;
    answer
}

#[tokio::test]
async fn the_daemon_comes_up_and_answers_daemon_info_over_a_real_socket() {
    let state_dir = temp_state_dir("info");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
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

    assert_eq!(
        info.port,
        i64::from(daemon.port),
        "the reported port must be the bound one"
    );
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
    // `nodeVersion` describes the Node this daemon spawns adapters with, and this one spawns none.
    // The sentinel is the *whole* value: it used to trail `(rust cadred <version>)`, which put
    // cadred's version inside the Node field and made every reader print "node none (rust cadred
    // 0.0.0)". cadred's version has a field of its own, and this assertion is what keeps a second
    // copy of it from creeping back in here.
    assert_eq!(
        info.node_version,
        cadre_protocol::DAEMON_NODE_VERSION_NONE,
        "{}",
        info.node_version
    );
    assert_eq!(
        info.cadre_version,
        cadred::CADRE_VERSION,
        "cadreVersion is the daemon's own version — the one a client prints as `cadred <v>`"
    );
    // #451: the only field on this message that *changes between builds*. `cadreVersion` and
    // `protocolVersion` are both the static `0.1.0` and have never been bumped, so a daemon built
    // three weeks ago is indistinguishable from one built a minute ago without this.
    //
    // Asserted `is_some` rather than skipped when git is unavailable, on the same grounds
    // `live_relay.rs` hard-fails on a missing relay binary: a build stamp that silently vanishes is
    // exactly the failure this feature exists to stop, so it must shout rather than skip.
    assert_eq!(
        info.build,
        cadred::build_stamp(),
        "daemon.info must report the revision this binary was built from"
    );
    assert!(
        info.build.is_some(),
        "no build stamp: `build.rs` could not ask git for a revision. \
         Building outside a checkout is a legitimate case the *protocol* allows, but not one this \
         workspace's own test run should ever be in."
    );
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn a_client_shutdown_is_acked_and_releases_the_wait() {
    let state_dir = temp_state_dir("shutdown");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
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
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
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
    assert!(
        sessions.is_empty(),
        "a fresh daemon holds no sessions: {sessions:?}"
    );
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn project_list_reaches_the_project_manager() {
    // The third route: a VCS command, answered by `cadre-daemon-support`'s `ProjectManager`, which
    // the session manager knows nothing about. Together with the test above this pins all three
    // branches of the router.
    let state_dir = temp_state_dir("projects");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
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
    let first = cadred::start_daemon(options(&state_dir))
        .await
        .expect("first start");
    let refusal = cadred::start_daemon(options(&state_dir)).await;
    let message = refusal
        .expect_err("the second daemon must be refused")
        .to_string();
    assert!(
        message.contains(&std::process::id().to_string()),
        "{message}"
    );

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
        cadred::lock::read_lock_record(&state_dir)
            .expect("lock record")
            .nonce,
        info.nonce,
        "the lock must still name the daemon that is actually running"
    );
    first.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

/* ------------------------------------------------------------------ *
 * `fs.*` and `shell.*`
 *
 * Both surfaces used to reach the session manager and go nowhere: a client sent a command and
 * waited forever, because nothing in the process answered it. So the assertion that matters in each
 * of these is **that an answer arrives at all** — an unrouted command produces no event, so these
 * tests fail by timing out rather than by comparing a field. Each then goes on to assert that the
 * answer is the *policy's*, not a stub's.
 * ------------------------------------------------------------------ */

/// Send a `client.hello` first, then the command: `shell.*` needs an identity, because an anonymous
/// caller cannot own a terminal and every later check is ownership.
async fn ask_as<T: Send + 'static>(
    port: u16,
    user_id: &str,
    command: ClientCommand,
    pick: impl Fn(&DaemonEvent) -> Option<T> + Send + Sync + 'static,
) -> Option<T> {
    let client = TransportClient::new(
        format!("ws://127.0.0.1:{port}"),
        TransportClientOptions {
            connect_timeout_ms: 5_000,
        },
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
    client.send(&ClientCommand::ClientHello(
        cadre_protocol::generated::ClientHello {
            r#type: cadre_protocol::generated::ClientHello::TYPE.to_string(),
            user_id: user_id.to_string(),
            name: "compose test".to_string(),
            protocol_version: None,
            token: None,
        },
    ));
    client.send(&command);
    let answer = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .ok()
        .and_then(Result::ok);
    client.close().await;
    answer
}

#[tokio::test]
async fn native_asset_plugins_answer_through_the_daemon() {
    use cadre_protocol::generated::{PluginCall, PluginContextRef};
    use cadred::paths;
    use serde_json::json;

    let state = tempfile::tempdir().expect("state dir");
    let plugins = [
        (
            "cadre.tripo",
            "cadre-plugin-bridge.tripo.auth.start",
            "OWNER_UI_REQUIRED",
        ),
        (
            "cadre.gear-zero-assets",
            "cadre-plugin-bridge.gearZero.message.status",
            if cfg!(any(target_os = "macos", windows)) {
                "SESSION_REQUIRED"
            } else {
                "OWNER_UI_REQUIRED"
            },
        ),
    ];
    for (id, _, _) in plugins {
        let package = paths::plugin_package_dir(state.path(), id, "1.0.0");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("editor.html"), "<!doctype html>").unwrap();
        std::fs::write(
            package.join("manifest.json"),
            json!({
                "id": id, "name": id, "version": "1.0.0", "engines": { "cadre": "*" },
                "permissions": [], "contributions": [
                    { "kind": "editor", "id": format!("{id}.editor"), "title": id,
                      "entry": "editor.html", "scope": { "min": "machine", "max": "session" } },
                    { "kind": "service", "id": format!("{id}.service"), "name": id,
                      "runtime": "daemon", "scope": { "min": "machine", "max": "session" } }
                ]
            })
            .to_string(),
        )
        .unwrap();
        paths::set_plugin_enabled(state.path(), id, true).unwrap();
    }
    paths::update_installed_plugins(state.path(), |index| {
        for (id, _, _) in plugins {
            index.plugins.insert(
                id.into(),
                paths::InstalledPluginRecord {
                    version: "1.0.0".into(),
                    source: "local".into(),
                    ..Default::default()
                },
            );
        }
        true
    })
    .unwrap();

    let daemon = cadred::start_daemon(options(state.path()))
        .await
        .expect("start");
    let machine_id = daemon.info().machine_id.unwrap_or_else(|| "local".into());
    for (id, method, expected_code) in plugins {
        let answer = ask_as(
            daemon.port,
            "owner",
            ClientCommand::PluginCall(PluginCall {
                r#type: PluginCall::TYPE.into(),
                context: PluginContextRef {
                    machine_id: machine_id.clone(),
                    session_id: None,
                    workspace_path: None,
                },
                plugin_id: id.into(),
                contribution_id: format!("{id}.editor"),
                instance_id: None,
                method: method.into(),
                params: Some(json!({})),
                request_id: Some(id.into()),
            }),
            move |event| match event {
                DaemonEvent::PluginResult(result) if result.request_id.as_deref() == Some(id) => {
                    Some(Ok(result.result.clone().expect("plugin result payload")))
                }
                DaemonEvent::PluginError(error) if error.request_id.as_deref() == Some(id) => {
                    Some(Err(error.message.clone()))
                }
                _ => None,
            },
        )
        .await
        .expect("plugin call must be answered")
        .unwrap_or_else(|message| panic!("{id}: {message}"));
        assert_eq!(answer["error"]["code"], expected_code, "{id}: {answer}");
    }
    daemon.stop().await;
}

#[tokio::test]
async fn fs_roots_is_answered_and_a_path_outside_every_grant_is_refused() {
    let state_dir = temp_state_dir("fs");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");

    // Routing: before the `FsManager` was wired this timed out.
    let roots = ask(
        daemon.port,
        ClientCommand::FsRootsCmd(cadre_protocol::generated::FsRootsCmd {
            r#type: cadre_protocol::generated::FsRootsCmd::TYPE.to_string(),
            request_id: "r1".into(),
            machine_id: "m1".into(),
        }),
        |event| match event {
            DaemonEvent::FsRootsResult(result) => Some(result.clone()),
            _ => None,
        },
    )
    .await
    .expect("fs.roots must be answered");
    assert_eq!(roots.request_id, "r1");

    // Policy: this daemon has no projects, no worktrees and no sessions, so it grants nothing — and
    // deny-by-default means a real file outside every grant is refused rather than served. A wired
    // manager with a *missing* authorizer would refuse this too, which is why the roots reply above
    // is asserted first: together they say "answered, and answered by the policy".
    let refusal = ask(
        daemon.port,
        ClientCommand::FsStatCmd(cadre_protocol::generated::FsStatCmd {
            r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
            request_id: "r2".into(),
            machine_id: "m1".into(),
            path: state_dir.join("state.json").to_string_lossy().into_owned(),
        }),
        |event| match event {
            DaemonEvent::FsStatResult(result) => Some(result.clone()),
            _ => None,
        },
    )
    .await
    .expect("fs.stat must be answered");
    assert!(
        refusal.error.is_some(),
        "a path under no granted root must be refused: {refusal:?}"
    );

    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn shell_list_is_answered_over_a_real_socket() {
    let state_dir = temp_state_dir("shell");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");

    // `shell.list.result` *or* `shell.error`: both are answers, and which one arrives is a fact
    // about the machine rather than about the routing. `cadred` running elevated refuses every
    // terminal outright (a shell would inherit the elevation), so a test that demanded the list
    // would fail on an administrator's shell for a reason that has nothing to do with this wiring.
    // The routing claim is "something came back"; the branch below then checks the right thing came
    // back for *this* machine, using the daemon's own probe rather than a guess.
    let answer = ask_as(
        daemon.port,
        "u1",
        ClientCommand::ShellList(cadre_protocol::generated::ShellList {
            r#type: cadre_protocol::generated::ShellList::TYPE.to_string(),
            request_id: Some("r1".into()),
        }),
        |event| match event {
            DaemonEvent::ShellListResult(result) => Some(Ok(result.clone())),
            DaemonEvent::ShellError(error) => Some(Err(error.clone())),
            _ => None,
        },
    )
    .await
    .expect("shell.list must be answered, not dropped");

    let elevated = cadre_adapter::pty::is_elevated(
        cadre_adapter::path_search::Platform::host(),
        &std::env::vars().collect(),
        &cadre_adapter::pty::shell::can_list_dir,
    );
    match (answer, elevated) {
        (Ok(list), false) => {
            assert_eq!(list.request_id.as_deref(), Some("r1"));
            assert!(
                list.terminals.is_empty(),
                "a fresh daemon runs no terminals: {list:?}"
            );
        }
        (Err(error), true) => {
            assert!(
                error.message.to_lowercase().contains("elevat"),
                "an elevated daemon must refuse for that reason: {error:?}"
            );
        }
        (answer, elevated) => panic!("elevated={elevated} but the daemon answered {answer:?}"),
    }

    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn an_anonymous_caller_is_refused_a_terminal_rather_than_ignored() {
    // The routing and the boundary are different claims, and this is the second one: a connection
    // that never said who it is gets a *stated refusal*, where before the wiring it got silence.
    // Ownership is the basis of every later shell check, so an absent id would make every terminal
    // on the machine belong to the same nobody.
    let state_dir = temp_state_dir("shell-anon");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
    let error = ask(
        daemon.port,
        ClientCommand::ShellList(cadre_protocol::generated::ShellList {
            r#type: cadre_protocol::generated::ShellList::TYPE.to_string(),
            request_id: Some("r1".into()),
        }),
        |event| match event {
            DaemonEvent::ShellError(error) => Some(error.clone()),
            _ => None,
        },
    )
    .await
    .expect("an anonymous shell.list must be refused, not dropped");
    assert!(!error.message.is_empty(), "{error:?}");
    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&state_dir);
}

// ---------------------------------------------------------------------------------------------
// The model advertisement, over a real socket (2026-08-21 design, section 5).
// ---------------------------------------------------------------------------------------------

/// **A daemon that has launched nothing still offers a model for every vendor it can launch**, and
/// offers no key at all when it can launch none.
///
/// This test used to assert the opposite half of that sentence alone -- a fresh daemon sent no
/// `models` key, because the list is harvested from a real session's handshake and never probed for.
/// That was true and it was a bad experience: CADRE runs with no relay at all, so the very first
/// thing a local-only user saw was a picker with one guessed entry in it. The built-in floor
/// (`cadre_protocol::builtin_models`) is what changed, and it changed *only* the fresh case -- the
/// floor is merged last, so a harvest or a custom id still wins any id it names.
///
/// **Both branches are asserted, because CI cannot be assumed to have a vendor installed.** Where
/// nothing is launchable the old contract stands untouched and is the more important half to keep:
/// `Some([])` would tell a client that no model can be run here, and absent means "unknown".
#[tokio::test]
async fn a_fresh_daemon_offers_the_builtin_floor_and_nothing_more() {
    let state_dir = temp_state_dir("models-absent");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");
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
    .expect("daemon.info.result");

    if info.capabilities.is_empty() {
        assert!(
            info.models.is_none(),
            "a machine that can launch nothing advertised {:?}",
            info.models
        );
        // And it reaches the wire as a *missing key*, not as `null` -- the two are the same to
        // serde here but not to every reader on the far side.
        let encoded = serde_json::to_value(&info).expect("serialisable");
        assert!(encoded.get("models").is_none(), "{encoded}");
        daemon.stop().await;
        return;
    }

    let models = info
        .models
        .clone()
        .expect("a launchable vendor must be offered a floor");
    for vendor in &info.capabilities {
        let expected = cadre_protocol::builtin_models::builtin_models(*vendor);
        for wanted in expected {
            assert!(
                models
                    .iter()
                    .any(|m| m.vendor == wanted.vendor && m.id == wanted.id),
                "the floor for {vendor:?} is missing {}: {models:?}",
                wanted.id
            );
        }
    }
    // Nothing for a vendor this machine cannot launch -- the floor obeys the same rule the custom
    // ids do, so no row leads to the spawn failure `unavailable` exists to pre-empt.
    for model in &models {
        assert!(
            info.capabilities.contains(&model.vendor),
            "offered {} for a vendor this machine cannot launch: {model:?}",
            model.id
        );
    }
    daemon.stop().await;
}

/// The command pair, end to end: read, write, read back.
///
/// `machine.models.write` exists because `config.json` is read once at daemon start, so a client
/// that edited the file would need a restart to see its own change -- and a machine reached only over
/// a relay has no filesystem the client can touch at all. This is that promise: a write is visible to
/// the very next read of the same running daemon.
#[tokio::test]
async fn a_models_write_is_visible_to_the_next_read_without_a_restart() {
    let state_dir = temp_state_dir("models-command");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");

    let before = ask(
        daemon.port,
        ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
            r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
            machine_id: "local".to_string(),
            request_id: Some("r-1".to_string()),
        }),
        |event| match event {
            DaemonEvent::MachineModelsResult(result) => Some(result.clone()),
            _ => None,
        },
    )
    .await
    .expect("machine.models.result");
    assert_eq!(
        before.request_id.as_deref(),
        Some("r-1"),
        "the correlation must come back"
    );
    // Nothing *configured* yet -- which since the built-in floor landed is no longer the same
    // statement as "no models at all", and asserting the latter would fail on any machine with a
    // vendor installed. What the read must not contain is a custom id, because none was written.
    assert!(
        !before
            .models
            .iter()
            .any(|m| m.source == cadre_protocol::generated::ModelSource::Custom),
        "nothing is configured yet: {:?}",
        before.models
    );
    // The harvest field is present-and-possibly-empty rather than absent: this daemon *does* report
    // harvest state, and a client must be able to tell that from an older one that cannot.
    assert!(
        before.harvest.is_some(),
        "a current daemon must report its harvest state"
    );

    let after = ask(
        daemon.port,
        ClientCommand::MachineModelsWriteCmd(cadre_protocol::generated::MachineModelsWriteCmd {
            r#type: cadre_protocol::generated::MachineModelsWriteCmd::TYPE.to_string(),
            machine_id: "local".to_string(),
            vendor: cadre_protocol::generated::Vendor::Claude,
            ids: vec!["claude-opus-5[1m]".to_string()],
            models: None,
            default_model: None,
            expected_version: None,
            request_id: Some("w-1".to_string()),
        }),
        |event| match event {
            DaemonEvent::MachineModelsResult(result) => Some(result.clone()),
            _ => None,
        },
    )
    .await
    .expect("a write must be answered");
    assert_eq!(after.request_id.as_deref(), Some("w-1"));

    // It reached the file, which is what survives a restart.
    let raw = std::fs::read_to_string(state_dir.join("config.json")).expect("config.json");
    assert!(
        raw.contains("claude-opus-5[1m]"),
        "the write did not reach the file: {raw}"
    );

    // And the *advertisement* now carries it -- but only on a machine that can launch claude, which
    // CI cannot be assumed to be. Both branches are asserted so this test says something either way:
    // the id is offered where the vendor is runnable, and withheld where it is not.
    let read_back = ask(
        daemon.port,
        ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
            r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
            machine_id: "local".to_string(),
            request_id: Some("r-2".to_string()),
        }),
        |event| match event {
            DaemonEvent::MachineModelsResult(result) => Some(result.clone()),
            _ => None,
        },
    )
    .await
    .expect("machine.models.result");
    let info = daemon.info();
    if info
        .capabilities
        .contains(&cadre_protocol::generated::Vendor::Claude)
    {
        let written: Vec<&cadre_protocol::generated::MachineModel> = read_back
            .models
            .iter()
            .filter(|m| m.source == cadre_protocol::generated::ModelSource::Custom)
            .collect();
        assert_eq!(written.len(), 1, "{:?}", read_back.models);
        assert_eq!(written[0].id, "claude-opus-5[1m]");
        // The two channels must agree: `daemon.info` and the command read one advertisement.
        assert_eq!(info.models.as_deref(), Some(read_back.models.as_slice()));
    } else {
        assert!(
            !read_back.models.iter().any(|m| m.id == "claude-opus-5[1m]"),
            "a custom id for a vendor this machine cannot launch must not be offered: {:?}",
            read_back.models
        );
    }
    daemon.stop().await;
}

/// A `config.json` the daemon cannot parse is **refused, not overwritten**, and the refusal is
/// reported rather than dropped.
///
/// The reader ignores a broken file so the daemon still boots; a write must not silently destroy
/// whatever the user was in the middle of typing. And a refusal the caller cannot see is
/// indistinguishable from a daemon that does not know the command -- the silence that made
/// `project.add` over a relay present itself as a timeout.
#[tokio::test]
async fn a_write_against_an_unparseable_config_is_refused_and_says_so() {
    let state_dir = temp_state_dir("models-broken");
    std::fs::write(state_dir.join("config.json"), "{ not json").expect("write");
    let daemon = cadred::start_daemon(options(&state_dir))
        .await
        .expect("start");

    let refusal = ask(
        daemon.port,
        ClientCommand::MachineModelsWriteCmd(cadre_protocol::generated::MachineModelsWriteCmd {
            r#type: cadre_protocol::generated::MachineModelsWriteCmd::TYPE.to_string(),
            machine_id: "local".to_string(),
            vendor: cadre_protocol::generated::Vendor::Claude,
            ids: vec!["opus".to_string()],
            models: None,
            default_model: None,
            expected_version: None,
            request_id: Some("w-9".to_string()),
        }),
        |event| match event {
            DaemonEvent::SessionEvent(event)
                if event.event.kind == cadre_protocol::generated::EventKind::Error =>
            {
                Some(event.clone())
            }
            _ => None,
        },
    )
    .await
    .expect("a refusal must be reported, not dropped");
    assert_eq!(
        refusal.request_id.as_deref(),
        Some("w-9"),
        "the refusal must name the write"
    );
    let message = refusal.event.data.expect("data")["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(message.contains("could not be saved"), "{message}");
    assert_eq!(
        std::fs::read_to_string(state_dir.join("config.json")).expect("read"),
        "{ not json",
        "the file the user was editing was overwritten"
    );
    daemon.stop().await;
}
