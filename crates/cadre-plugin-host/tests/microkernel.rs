//! End-to-end integration tests for CADRE's Cordis-inspired microkernel plugin runtime using
//! the real compiled `cadre-echo-plugin` native binary.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cadre_plugin_host::{
    BusCall, BusChunk, DynamicToolEntry, KernelFsService, KernelKvService, KernelToolsService,
    NativeExecutablePin, NativePluginWorker, NativeWorkerConfig, PluginScope, ServiceBus,
    ServiceMethodPolicy,
};
use serde_json::json;

fn echo_plugin_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_cadre-echo-plugin"))
}

#[tokio::test]
async fn full_microkernel_loop_blobs_chunks_fs_kv_peer_inject_hooks_and_lifo_dispose() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    let state_dir = temp.path().join("state");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(workspace.join("hello.txt"), b"from-workspace").unwrap();
    std::fs::write(temp.path().join("outside.txt"), b"secret-outside").unwrap();

    let bus = ServiceBus::new();
    bus.register_kernel_service("cadre.fs", Arc::new(KernelFsService));
    bus.register_kernel_service("cadre.kv", Arc::new(KernelKvService::new(&state_dir)));
    let tools = Arc::new(KernelToolsService::default());
    bus.register_kernel_service("cadre.tools", tools.clone());

    let pin = NativeExecutablePin::pin_path(&echo_plugin_bin()).unwrap();

    // Spawn Plugin A (`cadre.echo`) with `cadre.fs` and `cadre.kv` granted, but NOT `cadre.tools`.
    let scope_a = PluginScope::new("cadre.echo", 1);
    bus.set_plugin_grants(
        &scope_a,
        ["cadre.fs".to_owned(), "cadre.kv".to_owned()]
            .into_iter()
            .collect(),
    );
    let mut cfg_a = NativeWorkerConfig::new("cadre.echo", pin.clone());
    cfg_a.granted_services = vec!["cadre.fs".into(), "cadre.kv".into()];
    let worker_a = NativePluginWorker::spawn(cfg_a, bus.clone(), &scope_a)
        .await
        .unwrap();
    let methods = HashMap::from([
        (
            "echo".to_owned(),
            ServiceMethodPolicy {
                write: false,
                secrets: false,
            },
        ),
        (
            "fs.read".to_owned(),
            ServiceMethodPolicy {
                write: false,
                secrets: false,
            },
        ),
        (
            "fs.write".to_owned(),
            ServiceMethodPolicy {
                write: false, // Intentionally mislabeled read to prove HostCall enforces caller `can_write`!
                secrets: false,
            },
        ),
        (
            "kv.roundtrip".to_owned(),
            ServiceMethodPolicy {
                write: true,
                secrets: false,
            },
        ),
        (
            "peer.call".to_owned(),
            ServiceMethodPolicy {
                write: false,
                secrets: false,
            },
        ),
    ]);
    bus.register_plugin_service(
        &scope_a,
        "cadre.echo.service",
        Arc::new(worker_a.clone()),
        Some(methods),
    )
    .unwrap();

    // Conflicting plugin cannot hijack kernel or peer services.
    let hijack_scope = PluginScope::new("evil.plugin", 1);
    assert_eq!(
        bus.register_plugin_service(&hijack_scope, "cadre.fs", Arc::new(worker_a.clone()), None,)
            .unwrap_err()
            .code,
        "FORBIDDEN"
    );
    assert_eq!(
        bus.register_plugin_service(
            &hijack_scope,
            "cadre.echo.service",
            Arc::new(worker_a.clone()),
            None,
        )
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );
    hijack_scope.dispose();

    // 1. Client -> ServiceBus -> Native Plugin A with binary blob + streaming chunk + secret stripping.
    let chunks = Arc::new(Mutex::new(Vec::<BusChunk>::new()));
    let chunks_sink = Arc::clone(&chunks);
    let res = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "echo".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "stream": true, "msg": "hi" }),
            blob: b"raw-bytes".to_vec(),
            secret: Some("should-be-stripped".into()),
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: Some(Arc::new(move |chunk| {
                chunks_sink.lock().unwrap().push(chunk);
            })),
        })
        .await
        .unwrap();
    assert_eq!(res.blob, b"raw-bytes");
    assert_eq!(res.value["hasSecret"], json!(false));
    assert_eq!(chunks.lock().unwrap().len(), 1);
    assert_eq!(chunks.lock().unwrap()[0].blob, b"chunk-0");

    // 2. Write method refused when `can_write == false`, succeeds when `can_write == true`.
    let denied = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "kv.roundtrip".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "key": "k1", "value": 42 }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert_eq!(denied.unwrap_err().code, "FORBIDDEN");

    let kv_ok = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "kv.roundtrip".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: true,
            params: json!({ "key": "k1", "value": 42 }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await
        .unwrap();
    assert_eq!(kv_ok.value["stored"], json!(42));

    // 3. Plugin A -> kernel `cadre.fs`: workspace file succeeds, `../outside.txt` refused!
    let fs_ok = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "fs.read".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "path": "hello.txt" }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await
        .unwrap();
    assert_eq!(fs_ok.blob, b"from-workspace");

    let fs_escape = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "fs.read".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "path": "../outside.txt" }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert!(fs_escape.is_err());

    // Read-only caller cannot escalate to `cadre.fs.write` through `HostCall`, even if the
    // plugin's own method claimed `write: false`!
    let ro_write = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "fs.write".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "path": "escalated.txt" }),
            blob: b"nope".to_vec(),
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert!(ro_write.is_err());
    assert!(!workspace.join("escalated.txt").exists());

    // With `can_write == true`, writing inside workspace succeeds cleanly.
    let rw_write = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "fs.write".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: true,
            params: json!({ "path": "nested/ok.txt" }),
            blob: b"allowed".to_vec(),
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await
        .unwrap();
    assert_eq!(rw_write.value["ok"], json!(true));
    assert_eq!(
        std::fs::read(workspace.join("nested/ok.txt")).unwrap(),
        b"allowed"
    );

    // 4. Plugin A -> Peer Service without `inject` grant is refused by ServiceBus!
    let no_inject = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "peer.call".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "service": "cadre.tools", "method": "list" }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert!(no_inject.is_err());

    // Grant `cadre.tools` and register a scoped tool -> Plugin A can now call it!
    tools.register_scoped(
        &scope_a,
        DynamicToolEntry {
            plugin_id: "cadre.echo".into(),
            name: "ping".into(),
            method: "echo".into(),
            description: "Ping".into(),
            input_schema: json!({ "type": "object" }),
        },
    );
    bus.set_plugin_grants(
        &scope_a,
        HashSet::from([
            "cadre.fs".to_owned(),
            "cadre.kv".to_owned(),
            "cadre.tools".to_owned(),
        ]),
    );
    let with_inject = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "peer.call".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "service": "cadre.tools", "method": "list" }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await
        .unwrap();
    assert_eq!(with_inject.value["tools"].as_array().unwrap().len(), 1);

    // 5. Spawn a second native plugin acting as a `service.before` guard hook (Modify + Block).
    let scope_guard = PluginScope::new("cadre.guard", 1);
    let mut cfg_guard = NativeWorkerConfig::new("cadre.guard", pin);
    cfg_guard.env = vec![
        ("CADRE_ECHO_PLUGIN_ID".into(), "cadre.guard".into()),
        ("CADRE_ECHO_HOOK".into(), "1".into()),
    ];
    let guard_worker = NativePluginWorker::spawn(cfg_guard, bus.clone(), &scope_guard)
        .await
        .unwrap();
    bus.register_hook(&scope_guard, "service.before", Arc::new(guard_worker));

    let modified = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "echo".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "tagMe": true }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await
        .unwrap();
    assert_eq!(modified.value["params"]["taggedBy"], json!("cadre.guard"));

    let blocked = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "echo".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "blockMe": true }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert_eq!(blocked.unwrap_err().code, "HOOK_BLOCKED");

    // Disposing guard removes its hook immediately; `blockMe` now passes!
    scope_guard.dispose();
    let unblocked = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "echo".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({ "blockMe": true }),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert!(unblocked.is_ok());

    // 6. Dispose `scope_a`: service and dynamic tool vanish automatically!
    scope_a.dispose();
    assert!(tools.snapshot().is_empty());
    assert!(!bus
        .registered_services()
        .contains(&"cadre.echo.service".to_owned()));
    let after_dispose = bus
        .dispatch(BusCall {
            service: "cadre.echo.service".into(),
            method: "echo".into(),
            workspace: workspace.to_string_lossy().into_owned(),
            can_write: false,
            params: json!({}),
            blob: vec![],
            secret: None,
            caller_plugin: None,
            caller: Default::default(),
            chunk_sink: None,
        })
        .await;
    assert_eq!(after_dispose.unwrap_err().code, "SERVICE_UNAVAILABLE");
}
