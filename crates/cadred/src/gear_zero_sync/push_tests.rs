use super::*;
use cadre_archive::{ArchiveError, HttpResponse};

const SERVER: &str = "http://127.0.0.1:8082";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
struct NoSessions;
impl crate::asset_studio::SessionWorkspaces for NoSessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        None
    }
}
struct Cloud {
    calls: Mutex<Vec<String>>,
    manifest: Mutex<Value>,
    head: Mutex<Option<String>>,
    ready: AtomicBool,
    lose_reply: AtomicBool,
    advance_before_complete: AtomicBool,
    edit: PathBuf,
}
#[async_trait::async_trait]
impl HttpTransport for Cloud {
    async fn send(&self, r: HttpRequest) -> std::result::Result<HttpResponse, ArchiveError> {
        let path = r
            .url
            .strip_prefix(&format!("{SERVER}/api/desktop"))
            .unwrap();
        self.calls
            .lock()
            .unwrap()
            .push(format!("{} {path}", r.method));
        let value = match (r.method, path) {
            ("POST", "/projects") => {
                json!({"gameId":"game_source","roomPath":"/coop/castle_source"})
            }
            ("GET", "/games/game_source") => {
                json!({"head":*self.head.lock().unwrap(),"busy":false})
            }
            ("POST", "/games/game_source/imports") => {
                let manifest: Value = serde_json::from_slice(r.body.as_ref().unwrap()).unwrap();
                assert_eq!(manifest["mode"], "source");
                assert!(manifest["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|f| f["kind"] == "source"));
                *self.manifest.lock().unwrap() = manifest;
                json!({"id":"job_source","status":"uploading"})
            }
            ("GET", "/imports/job_source") => {
                if self.ready.load(Ordering::SeqCst) {
                    json!({"status":"ready","head":HEAD,"versionId":null})
                } else {
                    json!({"status":"uploading","uploaded":{}})
                }
            }
            ("POST", p) if p.ends_with("/url") => json!({"mode":"chunk"}),
            ("PUT", _) => {
                std::fs::write(&self.edit, b"edited during push").unwrap();
                json!({})
            }
            ("POST", "/imports/job_source/complete") => {
                if self.advance_before_complete.swap(false, Ordering::SeqCst) {
                    return Ok(HttpResponse { status:409, body:serde_json::to_vec(&json!({"error":{"code":"source_changed","message":"Pull latest source"}})).unwrap() });
                }
                self.ready.store(true, Ordering::SeqCst);
                if self.lose_reply.swap(false, Ordering::SeqCst) {
                    return Ok(HttpResponse {
                        status: 503,
                        body: vec![],
                    });
                }
                json!({"status":"ready","head":HEAD,"versionId":null})
            }
            ("DELETE", "/imports/job_source") => json!({"status":"cancelled"}),
            _ => panic!(
                "unexpected {} {path}; source sync must never download, build or publish",
                r.method
            ),
        };
        Ok(HttpResponse {
            status: 200,
            body: serde_json::to_vec(&value).unwrap(),
        })
    }
}
fn fixture(temp: &Path) -> (Router, Arc<Cloud>, PathBuf, PathBuf, State) {
    let root = temp.join("game");
    std::fs::create_dir_all(&root).unwrap();
    // No Web export preset, Godot, Chrome or build script is needed.
    std::fs::write(root.join("project.godot"), b"config_version=5").unwrap();
    std::fs::write(root.join(".env"), b"must not upload").unwrap();
    let cloud = Arc::new(Cloud {
        calls: Mutex::new(vec![]),
        manifest: Mutex::new(Value::Null),
        head: Mutex::new(None),
        ready: AtomicBool::new(false),
        lose_reply: AtomicBool::new(false),
        advance_before_complete: AtomicBool::new(false),
        edit: root.join("project.godot"),
    });
    let auth = StudioAuthorizer::new(
        Arc::new(NoSessions),
        Arc::new(cadre_fs::FsAuthorizer::new(
            cadre_fs::FsRootSources::new().build(),
            Arc::new(|_| Some(Role::Owner)),
        )),
    );
    let mut router = Router::new(auth, temp.join("daemon"));
    Arc::get_mut(&mut router.0).unwrap().http = cloud.clone();
    router
        .put_secret(SERVER, "token", Some("test-token".into()))
        .unwrap();
    let dir = router.dir(&root, SERVER);
    let mut state = State::new(&root, SERVER.into());
    state.action = "push".into();
    state.operation = Some(uuid::Uuid::new_v4().simple().to_string());
    (router, cloud, root, dir, state)
}

#[tokio::test]
async fn source_push_uses_frozen_snapshot_without_building_or_writing_back() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap();
    assert_eq!(state.phase, "ready");
    assert_eq!(state.head.as_deref(), Some(HEAD));
    assert_eq!(state.last_push.as_ref().unwrap()["head"], HEAD);
    assert!(state.server_job.is_none());
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"edited during push"
    );
    assert_eq!(
        std::fs::read(dir.join(state.base_snapshot.unwrap()).join("project.godot")).unwrap(),
        b"config_version=5"
    );
    assert_eq!(
        cloud.manifest.lock().unwrap()["files"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(!root.join(project::CONFIG).exists());
}

#[tokio::test]
async fn a_new_push_after_pulling_a_newer_cloud_commit_keeps_the_previous_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap();
    let receipt = state.last_push.clone();
    // A completed pull advances the common baseline, not the last push receipt.
    let pulled_head = "c".repeat(40);
    state.head = Some(pulled_head.clone());
    *cloud.head.lock().unwrap() = Some(pulled_head.clone());
    std::fs::write(
        dir.join(state.base_snapshot.as_ref().unwrap())
            .join("cloud.txt"),
        b"pulled edit",
    )
    .unwrap();
    std::fs::write(root.join("cloud.txt"), b"pulled edit").unwrap();
    state.operation = Some(uuid::Uuid::new_v4().simple().to_string());
    let op = operation_dir(&dir, &state).unwrap();
    assert!(router
        .prepare_push(&root, &dir, &op, &mut state)
        .await
        .unwrap());
    let manifest: Value = load(&op.join("manifest.json")).unwrap();
    assert_eq!(manifest["expectedHead"], pulled_head);
    assert_eq!(state.last_push, receipt);
}

#[tokio::test]
async fn uncertain_completion_reconciles_original_job_after_restart_without_resubmitting() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    cloud.lose_reply.store(true, Ordering::SeqCst);
    assert!(tokio::time::timeout(
        std::time::Duration::from_millis(100),
        router.workflow(&root, &dir, &mut state, false)
    )
    .await
    .is_err());
    assert_eq!(state.server_status.as_deref(), Some("confirming"));
    let mut restarted: State = load(&dir.join("state.json")).unwrap();
    router
        .workflow(&root, &dir, &mut restarted, true)
        .await
        .unwrap();
    assert_eq!(restarted.phase, "ready");
    let calls = cloud.calls.lock().unwrap();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.as_str() == "POST /games/game_source/imports")
            .count(),
        1
    );
    assert_eq!(calls.iter().filter(|c| c.ends_with("/complete")).count(), 1);
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"edited during push"
    );
}

#[tokio::test]
async fn cloud_change_stops_push_before_any_remote_mutation() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    state.binding = Some(json!({"gameId":"game_source"}));
    *cloud.head.lock().unwrap() = Some(HEAD.into());
    let error = router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap_err();
    assert_eq!(error.code, "source_changed");
    assert_eq!(*cloud.calls.lock().unwrap(), vec!["GET /games/game_source"]);
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"config_version=5"
    );
}

#[tokio::test]
async fn damaged_confirmed_snapshot_keeps_receipt_and_allows_conservative_pull() {
    let temp = tempfile::tempdir().unwrap();
    let (router, _, root, dir, mut state) = fixture(temp.path());
    let op = operation_dir(&dir, &state).unwrap();
    router
        .prepare_push(&root, &dir, &op, &mut state)
        .await
        .unwrap();
    state.server_job = Some("job_source".into());
    state.server_status = Some("ready".into());
    std::fs::write(op.join("merged/project.godot"), b"damaged").unwrap();
    let error = push::finish_push(&dir, &op, &mut state, &json!({"head":HEAD})).unwrap_err();
    assert_eq!(error.code, "SNAPSHOT_CHANGED");
    let saved = router.state(&root, &dir, SERVER).unwrap();
    assert!(saved.server_job.is_none());
    assert_eq!(saved.last_push.unwrap()["head"], HEAD);
    assert!(saved.head.is_none());
    assert_eq!(
        router
            .prepare_push(&root, &dir, &op, &mut state)
            .await
            .unwrap_err()
            .code,
        "BASE_PENDING"
    );
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"config_version=5"
    );
}

#[tokio::test]
async fn pull_retry_preserves_resolved_merge_and_new_local_edits() {
    let temp = tempfile::tempdir().unwrap();
    let (router, _, root, dir, mut state) = fixture(temp.path());
    state.action = "pull".into();
    state.cloud_head = Some(HEAD.into());
    let op = operation_dir(&dir, &state).unwrap();
    for name in ["local", "cloud", "merged"] {
        std::fs::create_dir_all(op.join(name)).unwrap();
        std::fs::write(op.join(name).join("project.godot"), b"config_version=5").unwrap();
    }
    std::fs::write(op.join("local/resolved.txt"), b"local choice").unwrap();
    std::fs::write(op.join("cloud/resolved.txt"), b"cloud choice").unwrap();
    std::fs::write(op.join("merged/resolved.txt"), b"manual resolution").unwrap();
    std::fs::write(root.join("resolved.txt"), b"new overlapping edit").unwrap();
    std::fs::write(root.join("new.txt"), b"edit after resolving").unwrap();
    save(&op.join("prepared.json"), &true).unwrap();
    let error = router
        .workflow(&root, &dir, &mut state, true)
        .await
        .unwrap_err();
    assert_eq!(error.code, "LOCAL_CHANGED");
    assert_eq!(state.conflicts, vec!["resolved.txt"]);
    let retry_op = operation_dir(&dir, &state).unwrap();
    assert_eq!(
        std::fs::read(retry_op.join("resolved/resolved.txt")).unwrap(),
        b"manual resolution"
    );
    project::choose_tree(
        &retry_op.join("merged"),
        &retry_op.join("resolved"),
        "resolved.txt",
        &state.build,
        &state.source_paths,
    )
    .unwrap();
    state.conflicts.clear();
    assert_ne!(operation_dir(&dir, &state).unwrap(), op);
    router
        .workflow(&root, &dir, &mut state, true)
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(root.join("resolved.txt")).unwrap(),
        b"manual resolution"
    );
    assert_eq!(
        std::fs::read(root.join("new.txt")).unwrap(),
        b"edit after resolving"
    );
    assert_eq!(state.head.as_deref(), Some(HEAD));
}

#[tokio::test]
async fn cloud_change_at_commit_releases_only_rejected_job_so_pull_can_proceed() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    cloud.advance_before_complete.store(true, Ordering::SeqCst);
    let error = router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap_err();
    assert_eq!(error.code, "source_changed");
    assert_eq!(error.message, "云端有新修改，请先同步。");
    assert!(state.server_job.is_none());
    assert_eq!(state.server_status.as_deref(), Some("failed"));
    assert!(state.last_push.is_none());
    assert!(cloud
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c == "DELETE /imports/job_source"));
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"edited during push"
    );
}

#[tokio::test]
async fn unchanged_pull_only_checks_head_and_identical_push_makes_no_commit() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    state.binding = Some(json!({"gameId":"game_source"}));
    state.head = Some(HEAD.into());
    *cloud.head.lock().unwrap() = Some(HEAD.into());
    state.base_snapshot =
        Some(workflow::replace_base(&dir, &root, &state.build, &state.source_paths).unwrap());
    state.action = "pull".into();
    router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap();
    assert!(state.log.last().unwrap().contains("云端已是最新"));
    assert!(!operation_dir(&dir, &state).unwrap().join("local").exists());
    state.action = "push".into();
    router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap();
    assert_eq!(state.log.last().unwrap(), "代码已同步，无需操作。");
    assert_eq!(
        *cloud.calls.lock().unwrap(),
        vec!["GET /games/game_source", "GET /games/game_source"]
    );
}
