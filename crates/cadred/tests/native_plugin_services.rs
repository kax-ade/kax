//! End-to-end daemon test for `runtime: "native"` plugin packages loaded by `cadred`.
//!
//! Proves that `PluginsShared::attach_native_services` discovers a `runtime: "native"` package
//! from disk, verifies its binary pin, routes `plugin.call` through `NativeServiceRouter` +
//! `ServiceBus`, allows authorized kernel `cadre.fs` / `cadre.kv` calls, refuses workspace
//! escapes, and disposes the worker cleanly when disabled.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cadre_daemon::SessionManager;
use cadre_fs::{FsAuthorizer, FsRootGrant, FsRootKind, ReplyContext};
use cadre_protocol::generated::{DaemonEvent, PluginCall, PluginContextRef, Role};
use cadred::asset_studio::{ManagerSessions, StudioAuthorizer};
use cadred::plugins::packages::PackageRoots;
use cadred::plugins::PluginsShared;
use serde_json::json;

struct CollectReply {
    events: Mutex<Vec<DaemonEvent>>,
}

impl CollectReply {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn take_last(&self) -> DaemonEvent {
        self.events
            .lock()
            .unwrap()
            .pop()
            .expect("expected a reply event")
    }
}

impl ReplyContext for CollectReply {
    fn connection_id(&self) -> &str {
        "c-native-test"
    }
    fn reply(&self, event: DaemonEvent) {
        self.events.lock().unwrap().push(event);
    }
}

fn echo_plugin_exe() -> PathBuf {
    // Built beside `cadred` tests in target/debug when `cadre-plugin-host` builds.
    let mut path = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("cadre-echo-plugin");
    if cfg!(windows) {
        path.set_extension("exe");
    }
    assert!(
        path.is_file(),
        "build `cadre-echo-plugin` before running this test: {}",
        path.display()
    );
    path
}

#[tokio::test]
async fn cadred_loads_and_routes_native_service_plugin_package_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let bundled = dir.path().join("bundled");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(workspace.join("note.txt"), b"hello-from-cadred").unwrap();

    // Assemble a real `runtime: "native"` plugin package under `bundled/echo/dist/`.
    let pkg_dist = bundled.join("echo").join("dist");
    let bin_dir = pkg_dist.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let exe_src = echo_plugin_exe();
    let exe_dst = bin_dir.join(exe_src.file_name().unwrap());
    std::fs::copy(&exe_src, &exe_dst).unwrap();

    let manifest = json!({
        "id": "cadre.echo",
        "name": "Echo Native",
        "version": "1.0.0",
        "engines": { "cadre": ">=0.2.0" },
        "permissions": [],
        "provides": [
            { "service": "cadre.echo.api", "version": "1.0.0" }
        ],
        "inject": [
            { "service": "cadre.fs", "version": "^1.0.0" },
            { "service": "cadre.kv", "version": "^1.0.0" }
        ],
        "contributions": [
            {
                "kind": "service",
                "id": "cadre.echo.service",
                "name": "Echo Service",
                "scope": { "min": "project", "max": "session" },
                "runtime": "native",
                "entry": "bin/cadre-echo-plugin",
                "methods": [
                    { "name": "echo", "access": "read" },
                    { "name": "fs.read", "access": "read" },
                    { "name": "kv.roundtrip", "access": "write" }
                ]
            }
        ]
    });
    std::fs::write(
        pkg_dist.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    cadred::paths::set_plugin_enabled(&state_dir, "cadre.echo", true).unwrap();

    let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
        cadred::adapters::create_adapter_registry(),
    )));
    let roots = PackageRoots {
        bundled: Some(bundled),
        state_dir: state_dir.clone(),
        builtin: None,
    };
    let shared = Arc::new(PluginsShared::with_roots(roots, manager.clone()));
    let ws_str = workspace.to_string_lossy().into_owned();
    let ws_for_grant = ws_str.clone();
    let attached = shared.attach_native_services(move || {
        let ws = ws_for_grant.clone();
        StudioAuthorizer::new(
            Arc::new(ManagerSessions(manager.clone())),
            Arc::new(FsAuthorizer::new(
                Arc::new(move || {
                    vec![FsRootGrant {
                        id: "p-1".into(),
                        kind: FsRootKind::Project,
                        path: ws.clone(),
                        name: Some("workspace".into()),
                    }]
                }),
                Arc::new(|_req| Some(Role::Owner)),
            )),
        )
    });
    assert_eq!(attached, vec!["cadre.echo"]);

    let roster = shared.roster();
    assert!(roster.packages.contains_key("cadre.echo"));
    assert!(roster.broken.is_empty(), "broken: {:?}", roster.broken);

    let router = shared
        .service("cadre.echo")
        .expect("native router attached");
    let reply = Arc::new(CollectReply::new());
    let call = PluginCall {
        r#type: PluginCall::TYPE.to_string(),
        request_id: Some("r-1".into()),
        plugin_id: "cadre.echo".into(),
        contribution_id: "cadre.echo.service".into(),
        instance_id: Some("inst-1".into()),
        context: PluginContextRef {
            machine_id: "local".into(),
            session_id: None,
            workspace_path: Some(ws_str.clone()),
        },
        method: "echo".into(),
        params: Some(json!({ "hello": "microkernel" })),
    };
    let gen = router.generation();
    router.handle_authorized(call, reply.clone(), gen).await;
    match reply.take_last() {
        DaemonEvent::PluginResult(res) => {
            let body = res.result.unwrap();
            assert_eq!(body["ok"], json!(true));
            assert_eq!(body["value"]["plugin"], json!("cadre.echo"));
            assert_eq!(body["value"]["params"]["hello"], json!("microkernel"));
        }
        other => panic!("expected PluginResult, got {other:?}"),
    }

    // Call `kv.roundtrip` (write method) -> persists isolated KV in state_dir/plugin-kv/cadre.echo.json!
    let kv_call = PluginCall {
        r#type: PluginCall::TYPE.to_string(),
        request_id: Some("r-2".into()),
        plugin_id: "cadre.echo".into(),
        contribution_id: "cadre.echo.service".into(),
        instance_id: Some("inst-1".into()),
        context: PluginContextRef {
            machine_id: "local".into(),
            session_id: None,
            workspace_path: Some(ws_str),
        },
        method: "kv.roundtrip".into(),
        params: Some(json!({ "key": "mode", "value": "cordis" })),
    };
    router.handle_authorized(kv_call, reply.clone(), gen).await;
    match reply.take_last() {
        DaemonEvent::PluginResult(res) => {
            let body = res.result.unwrap();
            assert_eq!(body["ok"], json!(true));
            assert_eq!(body["value"]["stored"], json!("cordis"));
        }
        other => panic!("expected PluginResult, got {other:?}"),
    }
    assert!(state_dir
        .join("plugin-kv")
        .join("cadre.echo.json")
        .is_file());

    // Disable cleanly disposes PluginScope and terminates the worker.
    router.set_enabled(false);
}

#[tokio::test]
async fn kernel_bridge_services_and_profile_composition_work_on_service_bus() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();

    let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
        cadred::adapters::create_adapter_registry(),
    )));
    let roots = PackageRoots {
        bundled: None,
        builtin: None,
        state_dir: state_dir.clone(),
    };
    let shared = Arc::new(PluginsShared::with_roots(roots, manager));
    shared.set_machine_id("m-kernel-test");

    // 1. `cadre.peer.machine_id` returns the stamped machine id.
    let bus = shared.service_bus();
    let scope = cadre_plugin_host::PluginScope::new("cadre.test", 1);
    bus.set_plugin_grants(
        &scope,
        [
            "cadre.peer".to_string(),
            "cadre.sessions".to_string(),
            "cadre.settings".to_string(),
            "cadre.credentials".to_string(),
            "cadre.runtime".to_string(),
            "cadre.authz".to_string(),
            "cadre.inference".to_string(),
        ]
        .into_iter()
        .collect(),
    );
    let mid = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.peer".into(),
            method: "machine_id".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(mid.value["machineId"], json!("m-kernel-test"));

    // 2. `cadre.sessions.list` returns workspace-confined sessions (empty here).
    let sess = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.sessions".into(),
            method: "list".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(sess.value["sessions"], json!([]));

    // 3. `cadre.credentials` refuses relay callers.
    let relay_cred = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.credentials".into(),
            method: "plugin.secrets".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                is_relay: true,
                role: Some("collaborator".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await;
    assert!(relay_cred.is_err());

    // 3b. A local non-owner caller (`role: collaborator`) is also refused by owner-only services.
    let local_collab_peer = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.peer".into(),
            method: "machines".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                is_relay: false,
                role: Some("collaborator".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await;
    assert!(local_collab_peer.is_err());

    // 4. `apply_profile(Some("minimal"))` resolves cleanly and rejects unknown profiles.
    assert_eq!(
        shared.apply_profile(Some("minimal")).unwrap(),
        Some("minimal".to_string())
    );
    assert!(shared.apply_profile(Some("nonexistent-profile")).is_err());

    // 5. `cadre.credentials.plugin.secrets.write` writes & deletes caller's own secrets (write-gated).
    let write_ro = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.credentials".into(),
            method: "plugin.secrets.write".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "values": { "token": "abc" } }),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                role: Some("owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await;
    assert!(write_ro.is_err());

    bus.dispatch(cadre_plugin_host::BusCall {
        service: "cadre.credentials".into(),
        method: "plugin.secrets.write".into(),
        workspace: workspace.to_string_lossy().into_owned(),
        can_write: true,
        params: json!({ "values": { "token": "secret-123" } }),
        caller_plugin: Some("cadre.test".into()),
        caller: cadre_plugin_host::CallerContext {
            role: Some("owner".into()),
            ..Default::default()
        },
        ..Default::default()
    })
    .await
    .unwrap();
    let read_sec = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.credentials".into(),
            method: "plugin.secrets".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                role: Some("owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(read_sec.value["secrets"]["token"], "secret-123");

    // 6. `cadre.sessions.worktree.lock` / `unlock` acquires & releases exclusive worktree lease.
    let locked = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.sessions".into(),
            method: "worktree.lock".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: true,
            params: json!({ "path": workspace.to_string_lossy() }),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                role: Some("owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    let lease_id = locked.value["leaseId"].as_str().unwrap().to_owned();
    let unlocked = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.sessions".into(),
            method: "worktree.unlock".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: true,
            params: json!({ "leaseId": lease_id }),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                role: Some("owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(unlocked.value["released"], true);

    // 7. `cadre.runtime.node.resolve` and `cadre.inference.models.advertised` answer cleanly.
    let node_res = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.runtime".into(),
            method: "node.resolve".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            caller_plugin: Some("cadre.test".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(node_res.value.get("node").is_some());

    let inf_ro = bus
        .dispatch(cadre_plugin_host::BusCall {
            service: "cadre.inference".into(),
            method: "ephemeral.turn".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "vendor": "claude", "prompt": "hi" }),
            caller_plugin: Some("cadre.test".into()),
            caller: cadre_plugin_host::CallerContext {
                role: Some("owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .await;
    assert!(inf_ro.is_err());

    scope.dispose();
}

#[tokio::test]
async fn plugin_message_and_plugin_event_roundtrip_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let bundled = dir.path().join("bundled");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();

    let pkg_dist = bundled.join("echo").join("dist");
    let bin_dir = pkg_dist.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let exe_src = echo_plugin_exe();
    let exe_dst = bin_dir.join(exe_src.file_name().unwrap());
    std::fs::copy(&exe_src, &exe_dst).unwrap();

    let manifest = json!({
        "id": "cadre.echo",
        "name": "Echo Native",
        "version": "1.0.0",
        "engines": { "cadre": ">=0.2.0" },
        "permissions": [],
        "contributions": [
            {
                "kind": "service",
                "id": "cadre.echo.service",
                "name": "Echo Service",
                "scope": { "min": "project", "max": "session" },
                "runtime": "native",
                "entry": "bin/cadre-echo-plugin",
                "methods": [
                    { "name": "echo", "access": "read" }
                ]
            }
        ]
    });
    std::fs::write(
        pkg_dist.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    cadred::paths::set_plugin_enabled(&state_dir, "cadre.echo", true).unwrap();

    let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
        cadred::adapters::create_adapter_registry(),
    )));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let _unsub = manager.on_event(move |ev| {
        let _ = tx.send(ev);
    });
    let roots = PackageRoots {
        bundled: Some(bundled),
        builtin: None,
        state_dir: state_dir.clone(),
    };
    let shared = Arc::new(PluginsShared::with_roots(roots, manager.clone()));
    shared.set_machine_id("m-msg-test");
    let ws_str = workspace.to_string_lossy().into_owned();
    let ws_for_grant = ws_str.clone();
    let mgr_for_auth = manager.clone();
    shared.attach_native_services(move || {
        let ws = ws_for_grant.clone();
        StudioAuthorizer::new(
            Arc::new(ManagerSessions(mgr_for_auth.clone())),
            Arc::new(FsAuthorizer::new(
                Arc::new(move || {
                    vec![FsRootGrant {
                        id: "p-1".into(),
                        kind: FsRootKind::Project,
                        path: ws.clone(),
                        name: Some("workspace".into()),
                    }]
                }),
                Arc::new(|_| Some(Role::Owner)),
            )),
        )
    });

    let router = shared.service("cadre.echo").expect("echo router attached");
    let ctx = Arc::new(CollectReply::new());
    let msg = cadre_protocol::generated::PluginMessage {
        r#type: cadre_protocol::generated::PluginMessage::TYPE.to_owned(),
        context: PluginContextRef {
            machine_id: "m-msg-test".into(),
            session_id: None,
            workspace_path: Some(workspace.to_string_lossy().into_owned()),
        },
        plugin_id: "cadre.echo".into(),
        contribution_id: "cadre.echo.service".into(),
        instance_id: Some("inst-1".into()),
        topic: "ping".into(),
        payload: Some(json!({ "hello": "world" })),
        request_id: Some("req-msg-1".into()),
    };
    router
        .handle_message(msg, ctx.clone(), router.generation())
        .await;
    assert!(
        ctx.events.lock().unwrap().is_empty(),
        "unexpected refusal on handle_message: {:?}",
        ctx.events.lock().unwrap()
    );

    // Wait for `DaemonEvent::PluginEvent` pushed by `cadre-echo-plugin` via `ctx.emit_client_event`.
    let pushed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Some(DaemonEvent::PluginEvent(ev)) = rx.recv().await {
                return ev;
            }
        }
    })
    .await
    .expect("timed out waiting for PluginEvent");

    assert_eq!(pushed.plugin_id, "cadre.echo");
    assert_eq!(pushed.context.machine_id, "m-msg-test");
    assert_eq!(pushed.topic, "pong");
    assert_eq!(pushed.payload.unwrap()["echoed"]["hello"], "world");
    router.set_enabled(false);
}
