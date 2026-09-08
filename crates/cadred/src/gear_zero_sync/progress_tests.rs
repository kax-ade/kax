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
    let auth = StudioAuthorizer::new(
        Arc::new(NoSessions),
        Arc::new(cadre_fs::FsAuthorizer::new(
            cadre_fs::FsRootSources::new().build(),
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
