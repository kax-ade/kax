use super::*;
use cadre_archive::{ArchiveError, HttpResponse};
use std::collections::VecDeque;
use tokio::time::{Duration, Instant};

struct NoSessions;
impl crate::asset_studio::SessionWorkspaces for NoSessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        None
    }
}
struct Cloud {
    replies: Mutex<VecDeque<(u16, Value)>>,
    calls: Mutex<Vec<(String, Instant)>>,
    delete_gate: Mutex<Option<Arc<tokio::sync::Notify>>>,
    delete_entered: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl HttpTransport for Cloud {
    async fn send(&self, request: HttpRequest) -> std::result::Result<HttpResponse, ArchiveError> {
        self.calls.lock().unwrap().push((
            format!("{} {}", request.method, request.url),
            Instant::now(),
        ));
        let (status, value) = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected cloud request");
        if request.method == "DELETE" {
            self.delete_entered.notify_one();
            let gate = self.delete_gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.notified().await;
            }
        }
        Ok(HttpResponse {
            status,
            body: serde_json::to_vec(&value).unwrap(),
        })
    }
}
fn fixture(root: &Path, replies: Vec<(u16, Value)>) -> (Router, State, Arc<Cloud>) {
    let cloud = Arc::new(Cloud {
        replies: Mutex::new(replies.into()),
        calls: Mutex::new(vec![]),
        delete_gate: Mutex::new(None),
        delete_entered: tokio::sync::Notify::new(),
    });
    let granted = root.to_string_lossy().into_owned();
    let auth = StudioAuthorizer::new(
        Arc::new(NoSessions),
        Arc::new(cadre_fs::FsAuthorizer::new(
            cadre_fs::FsRootSources::new()
                .projects(move || vec![cadre_fs::RootSource::new("fixture", granted.clone())])
                .build(),
            Arc::new(|_| Some(Role::Owner)),
        )),
    );
    let mut router = Router::new(auth, root.join("daemon"));
    Arc::get_mut(&mut router.0).unwrap().http = cloud.clone();
    let mut state = State::new(root, "http://127.0.0.1:8082".into());
    router
        .put_secret(&state.server, "token", Some("fixture-token".into()))
        .unwrap();
    state.operation = Some("aa".into());
    state.server_job = Some("same_job".into());
    state.phase = "finalizing".into();
    state.head = Some("old_local_base".into());
    state.binding = Some(json!({"gameId":"game","roomPath":"/coop/game"}));
    (router, state, cloud)
}

#[tokio::test]
async fn terminal_imports_do_not_keep_querying_the_cloud() {
    for status in ["failed", "cancelled", "ready"] {
        let dir = tempfile::tempdir().unwrap();
        let (router, mut state, cloud) = fixture(dir.path(), vec![]);
        state.server_status = Some(status.into());
        router.poll_import(dir.path(), &mut state).await.unwrap();
        assert!(cloud.calls.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn failed_queries_preserve_task_phase_and_clock_rollback_cannot_delay_them() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, cloud) = fixture(
        dir.path(),
        vec![(
            404,
            json!({"error":{"code":"import_not_found","message":"Not found"}}),
        )],
    );
    state.next_query_at = Some(progress::now_ms() + 3_600_000);
    router.poll_import(dir.path(), &mut state).await.unwrap();
    assert_eq!(cloud.calls.lock().unwrap().len(), 1);
    assert_eq!(state.phase, "finalizing");
    assert!(state.connection_error.is_some());
}

#[tokio::test]
async fn quota_errors_keep_the_actionable_server_message() {
    let dir = tempfile::tempdir().unwrap();
    let (router, state, _) = fixture(
        dir.path(),
        vec![(
            429,
            json!({"error":{"code":"too_many_imports","message":"Cancel or finish pending uploads first"}}),
        )],
    );
    let error = router
        .api(
            &state.server,
            "POST",
            "/games/game/imports",
            Some(json!({})),
            true,
        )
        .await
        .unwrap_err();
    assert_eq!(error.message, "Cancel or finish pending uploads first");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn terminal_uploads_allow_config_changes_and_journal_recovery_has_an_honest_next_step() {
    use crate::plugins::ServicePlugin;
    struct Local;
    impl ReplyContext for Local {
        fn connection_id(&self) -> &str {
            "fixture-local"
        }
        fn reply(&self, _: cadre_protocol::generated::DaemonEvent) {}
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let workspace = root.join("project");
    std::fs::create_dir_all(&workspace).unwrap();
    let (router, mut state, cloud) = fixture(&root, vec![]);
    router.set_enabled(true);
    state.server = router.server(&json!({})).unwrap();
    router
        .put_secret(&state.server, "token", Some("fixture-token".into()))
        .unwrap();
    cloud
        .replies
        .lock()
        .unwrap()
        .extend([(200, json!({"id":"owner"})), (200, json!({"id":"owner"}))]);
    state.phase = "interrupted".into();
    let state_dir = router.dir(&workspace, &state.server);
    let call = |method: &str| PluginCall {
        r#type: PluginCall::TYPE.into(),
        plugin_id: PLUGIN_ID.into(),
        contribution_id: "gear-zero-sync.editor".into(),
        instance_id: None,
        request_id: None,
        method: method.into(),
        context: cadre_protocol::generated::PluginContextRef {
            machine_id: "local".into(),
            session_id: None,
            workspace_path: Some(workspace.to_string_lossy().into_owned()),
        },
        params: Some(
            json!({"project":".","title":"Fixed config","build":{"kind":"static","outputDir":"."}}),
        ),
    };
    for status in ["failed", "cancelled", "ready"] {
        state.server_status = Some(status.into());
        for method in ["project.configure", "project.unbind"] {
            save(&state_dir.join("state.json"), &state).unwrap();
            router
                .answer(&call(method), &Local, router.generation())
                .await
                .unwrap();
        }
    }
    for action in ["upload", "pull"] {
        state.configured = true;
        state.server_status = Some("ready".into());
        state.local_apply_status = Some("pending".into());
        save(&state_dir.join("state.json"), &state).unwrap();
        let mut start = call("task.start");
        start.params.as_mut().unwrap()["action"] = json!(action);
        let result = router
            .answer(&start, &Local, router.generation())
            .await
            .unwrap();
        assert_eq!(result["active"], true);
        assert_eq!(result["state"]["serverJob"], Value::Null);
        assert_eq!(result["state"]["head"], "old_local_base");
        assert_ne!(result["state"]["operation"], "aa");
        router.set_enabled(false);
        tokio::task::yield_now().await;
        router.set_enabled(true);
    }
    for action in ["upload", "pull", "download"] {
        state.action = action.into();
        state.server_status = (action == "upload").then(|| "ready".into());
        state.recovery_required = true;
        state.local_apply_status = Some("recovery_required".into());
        save(&state_dir.join("state.json"), &state).unwrap();
        save(
            &state_dir.join("aa/apply.json"),
            &json!({"before":[],"after":[],"applied":[]}),
        )
        .unwrap();
        let result = router
            .answer(&call("recover"), &Local, router.generation())
            .await
            .unwrap();
        assert_eq!(
            result["state"]["localApplyStatus"],
            if action == "upload" {
                json!("pending")
            } else {
                Value::Null
            }
        );
        assert_eq!(result["state"]["recoveryRequired"], false);
    }
    let calls = cloud.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls
        .iter()
        .all(|(request, _)| request == &format!("GET {}/api/desktop/me", state.server)));
}

#[tokio::test(start_paused = true)]
async fn retries_transient_queries_and_lost_complete_without_reuploading() {
    let dir = tempfile::tempdir().unwrap();
    let mut replies = vec![(503, json!({})); 4];
    replies.extend([
        (200, json!({"status":"uploading"})),
        (503, json!({})), // complete may have succeeded; the next request is GET
        (
            200,
            json!({"status":"ready","versionId":"v1","head":"cloud_head"}),
        ),
    ]);
    let (router, mut state, cloud) = fixture(dir.path(), replies);
    let result = router.finish_import(dir.path(), &mut state).await.unwrap();
    assert_eq!(result["versionId"], "v1");
    assert_eq!(state.head.as_deref(), Some("old_local_base"));
    assert_eq!(state.local_apply_status.as_deref(), Some("pending"));
    assert!(state.last_checked_at.is_some());
    assert!(state.connection_error.is_none());
    let calls = cloud.calls.lock().unwrap();
    for (i, seconds) in [3, 6, 12, 30].into_iter().enumerate() {
        assert_eq!(calls[i + 1].1 - calls[i].1, Duration::from_secs(seconds));
    }
    assert_eq!(
        calls
            .iter()
            .filter(|(path, _)| path.starts_with("POST"))
            .count(),
        1
    );
    assert!(calls.last().unwrap().0.starts_with("GET"));
    assert!(calls.iter().all(|(path, _)| !path.contains("/files/")));
}

#[tokio::test]
async fn rejected_cancel_keeps_the_original_local_watcher_alive() {
    let dir = tempfile::tempdir().unwrap();
    let (router, state, _) = fixture(
        dir.path(),
        vec![(409, json!({"error":{"code":"import_committing"}}))],
    );
    save(&dir.path().join("state.json"), &state).unwrap();
    let watcher = tokio::spawn(std::future::pending::<()>());
    router
        .0
        .tasks
        .lock()
        .unwrap()
        .insert(dir.path().to_owned(), ("aa".into(), watcher.abort_handle()));
    let result = router
        .cancel_sync_task(dir.path(), dir.path(), &state.server)
        .await;
    assert_eq!(result.err().unwrap().code, "FINALIZING");
    tokio::task::yield_now().await;
    assert!(!watcher.is_finished());
    assert!(router.active(dir.path()));
    let saved: State = load(&dir.path().join("state.json")).unwrap();
    assert_eq!(saved.server_job, state.server_job);
    watcher.abort();
}

#[tokio::test]
async fn confirmed_failure_is_terminal_but_keeps_the_job_for_explicit_reupload() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, cloud) = fixture(
        dir.path(),
        vec![(200, json!({"status":"failed","error":"Digest mismatch"}))],
    );
    assert_eq!(
        router
            .finish_import(dir.path(), &mut state)
            .await
            .err()
            .unwrap()
            .code,
        "IMPORT_FAILED"
    );
    assert_eq!(state.server_status.as_deref(), Some("failed"));
    assert_eq!(state.server_job.as_deref(), Some("same_job"));
    assert_eq!(cloud.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn rechecking_a_ready_version_preserves_the_local_recovery_error() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, _) = fixture(
        dir.path(),
        vec![(
            200,
            json!({"status":"ready","versionId":"v1","head":"cloud_head"}),
        )],
    );
    state.local_apply_status = Some("recovery_required".into());
    state.error = Some("本地磁盘写入失败".into());
    router.check_import(dir.path(), &mut state).await.unwrap();
    assert_eq!(
        state.local_apply_status.as_deref(),
        Some("recovery_required")
    );
    assert_eq!(state.error.as_deref(), Some("本地磁盘写入失败"));
    assert_eq!(state.head.as_deref(), Some("old_local_base"));
}

#[tokio::test]
async fn delayed_cancel_cannot_abort_or_clear_a_new_operation() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, cloud) =
        fixture(dir.path(), vec![(200, json!({"status":"cancelled"}))]);
    save(&dir.path().join("state.json"), &state).unwrap();
    let old = tokio::spawn(std::future::pending::<()>());
    router
        .0
        .tasks
        .lock()
        .unwrap()
        .insert(dir.path().to_owned(), ("aa".into(), old.abort_handle()));
    let gate = Arc::new(tokio::sync::Notify::new());
    *cloud.delete_gate.lock().unwrap() = Some(gate.clone());
    let cancel_router = router.clone();
    let path = dir.path().to_owned();
    let server = state.server.clone();
    let cancel =
        tokio::spawn(async move { cancel_router.cancel_sync_task(&path, &path, &server).await });
    cloud.delete_entered.notified().await;
    old.abort();
    state.operation = Some("bb".into());
    state.server_job = Some("new_job".into());
    save(&dir.path().join("state.json"), &state).unwrap();
    let new = tokio::spawn(std::future::pending::<()>());
    router
        .0
        .tasks
        .lock()
        .unwrap()
        .insert(dir.path().to_owned(), ("bb".into(), new.abort_handle()));
    gate.notify_one();
    let result = cancel.await.unwrap().unwrap();
    assert_eq!(result.server_job.as_deref(), Some("new_job"));
    assert_eq!(result.operation.as_deref(), Some("bb"));
    assert!(router.active(dir.path()));
    let saved: State = load(&dir.path().join("state.json")).unwrap();
    assert_eq!(saved.server_job, result.server_job);
    new.abort();
}

#[tokio::test]
async fn background_queries_share_persisted_backoff_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut replies = vec![(503, json!({})); 4];
    replies.push((200, json!({"status":"queued"})));
    let (router, mut state, cloud) = fixture(dir.path(), replies);
    for (index, seconds) in [3, 6, 12, 30].into_iter().enumerate() {
        state.next_query_at = None; // advance the persisted deadline without sleeping
        let before = progress::now_ms();
        router.poll_import(dir.path(), &mut state).await.unwrap();
        assert!(state.next_query_at.unwrap() >= before + seconds * 1000);
        state = load(&dir.path().join("state.json")).unwrap();
        router.poll_import(dir.path(), &mut state).await.unwrap();
        assert_eq!(cloud.calls.lock().unwrap().len(), index + 1);
        assert_eq!(state.server_job.as_deref(), Some("same_job"));
        assert_eq!(state.phase, "finalizing");
    }
    state.next_query_at = None;
    router.poll_import(dir.path(), &mut state).await.unwrap();
    assert_eq!(state.query_failures, 0);
    assert!(state.connection_error.is_none());
    assert!(state.last_checked_at.is_some());
}

#[tokio::test]
async fn ready_complete_response_finishes_without_an_extra_network_request() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, cloud) = fixture(
        dir.path(),
        vec![
            (200, json!({"status":"uploading"})),
            (
                200,
                json!({"status":"ready","versionId":"v1","head":"cloud_head"}),
            ),
        ],
    );
    router.finish_import(dir.path(), &mut state).await.unwrap();
    assert_eq!(cloud.calls.lock().unwrap().len(), 2);
    assert_eq!(state.server_status.as_deref(), Some("ready"));
    assert_eq!(state.local_apply_status.as_deref(), Some("pending"));
}

#[tokio::test(start_paused = true)]
async fn completion_acceptance_is_saved_before_the_next_query() {
    let dir = tempfile::tempdir().unwrap();
    let (router, mut state, cloud) = fixture(
        dir.path(),
        vec![
            (200, json!({"status":"uploading"})),
            (200, json!({"status":"queued"})),
        ],
    );
    let path = dir.path().to_owned();
    let follow = tokio::spawn(async move { router.finish_import(&path, &mut state).await });
    while cloud.calls.lock().unwrap().len() < 2 {
        tokio::task::yield_now().await;
    }
    let saved: State = load(&dir.path().join("state.json")).unwrap();
    assert_eq!(saved.server_status.as_deref(), Some("queued"));
    assert_eq!(saved.server_job.as_deref(), Some("same_job"));
    follow.abort();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn panels_route_to_independent_environments_without_changing_the_default() {
    use crate::plugins::ServicePlugin;
    struct Local;
    impl ReplyContext for Local {
        fn connection_id(&self) -> &str {
            "fixture-local"
        }
        fn reply(&self, _: cadre_protocol::generated::DaemonEvent) {}
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (router, _, cloud) = fixture(&root, vec![]);
    router.set_enabled(true);
    let staging = "https://zero-staging.alayalab.ai";
    let prod = "https://zero.alayalab.ai";
    let call = |method: &str, params: Value| PluginCall {
        r#type: PluginCall::TYPE.into(),
        plugin_id: PLUGIN_ID.into(),
        contribution_id: "gear-zero-sync.editor".into(),
        instance_id: None,
        request_id: None,
        method: method.into(),
        context: cadre_protocol::generated::PluginContextRef {
            machine_id: "local".into(),
            session_id: None,
            workspace_path: Some(root.to_string_lossy().into_owned()),
        },
        params: Some(params),
    };
    for (server, name) in [(staging, "stage"), (prod, "prod")] {
        router
            .put_secret(server, "token", Some(name.into()))
            .unwrap();
        cloud
            .replies
            .lock()
            .unwrap()
            .push_back((200, json!({"id":name,"name":name})));
        let status = router
            .answer(
                &call("status", json!({"environment":server})),
                &Local,
                router.generation(),
            )
            .await
            .unwrap();
        assert_eq!(status["server"], server);
        assert_eq!(status["accountId"], name);
        assert!(cloud
            .calls
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .0
            .ends_with(&format!("{server}/api/desktop/me")));
        let mut state = router
            .state(&root, &router.dir(&root, server), server)
            .unwrap();
        state.binding = Some(json!({"gameId":name}));
        state.head = Some(name.into());
        save(&router.dir(&root, server).join("state.json"), &state).unwrap();
    }
    for (server, name) in [(prod, "prod"), (staging, "stage"), (prod, "prod")] {
        let task = router
            .answer(
                &call("task.poll", json!({"environment":server})),
                &Local,
                router.generation(),
            )
            .await
            .unwrap();
        assert_eq!(task["state"]["binding"]["gameId"], name);
        assert_eq!(task["state"]["head"], name);
    }
    cloud.replies.lock().unwrap().push_back((200, json!({})));
    router
        .answer(
            &call("auth.logout", json!({"environment":prod})),
            &Local,
            router.generation(),
        )
        .await
        .unwrap();
    assert!(router.secret(prod, "token").is_none());
    assert_eq!(router.secret(staging, "token").as_deref(), Some("stage"));
    assert_eq!(router.server(&json!({})).unwrap(), staging);
    assert_eq!(
        router
            .server(&json!({"environment":format!("{prod}/")}))
            .unwrap(),
        prod
    );
    for invalid in [
        json!(null),
        json!(5),
        json!(""),
        json!("https://zero.alayalab.ai.evil.test"),
        json!("http://zero.alayalab.ai"),
    ] {
        let error = router
            .answer(
                &call("status", json!({"environment":invalid})),
                &Local,
                router.generation(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "SERVER_INVALID");
    }
    // Download's server is still an expected identity, not a routing override.
    assert_eq!(router.server(&json!({"server":prod})).unwrap(), staging);
    assert_eq!(cloud.calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn workflows_in_different_environments_wait_for_the_same_local_root() {
    use crate::plugins::ServicePlugin;
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("project");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(workspace.join("index.html"), "game").unwrap();
    let (router, _, _) = fixture(temp.path(), vec![]);
    router.set_enabled(true);
    let root_lock = router.lock(&workspace);
    let guard = root_lock.lock().await;
    let mut directories = vec![];
    for server in ["https://zero-staging.alayalab.ai", "https://zero.alayalab.ai"] {
        let mut state = State::new(&workspace, server.into());
        state.operation = Some("aa".into());
        state.action = "pull".into();
        state.binding = Some(json!({"gameId":"game"}));
        let dir = router.dir(&workspace, server);
        save(&dir.join("state.json"), &state).unwrap();
        router.spawn_workflow(workspace.clone(), dir.clone(), state, false, router.generation()).unwrap();
        directories.push(dir);
    }
    for _ in 0..3 { tokio::task::yield_now().await; }
    assert!(router.changing_account("https://zero-staging.alayalab.ai").is_err());
    assert!(router.changing_account("https://zero.alayalab.ai").is_err());
    assert!(router.changing_account("http://127.0.0.1:8082").is_ok());
    for dir in &directories {
        assert!(router.active(dir));
        assert_eq!(load::<State>(&dir.join("state.json")).unwrap().phase, "idle");
        assert!(load::<State>(&dir.join("state.json")).unwrap().log.last().unwrap().contains("等待本地目录"));
    }
    drop(guard);
    tokio::time::timeout(Duration::from_secs(5), async {
        while directories.iter().any(|dir| router.active(dir)) { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.unwrap();
    for dir in &directories {
        assert_eq!(load::<State>(&dir.join("state.json")).unwrap().phase, "interrupted"); // No credentials in this fixture.
    }
}
