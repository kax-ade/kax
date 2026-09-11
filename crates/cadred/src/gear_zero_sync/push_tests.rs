use super::*;
use cadre_archive::{ArchiveError, HttpResponse};

const SERVER: &str = "http://127.0.0.1:8082";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[ignore = "legacy three-way merge or mandatory gitignore contract"]
#[tokio::test]
async fn uploads_require_root_gitignore_before_scanning_or_building() {
    for action in ["push", "upload"] {
        let temp = tempfile::tempdir().unwrap();
        let (sync, cloud, root, dir, mut state) = fixture(temp.path());
        let router = if action == "upload" {
            sync.help_router()
        } else {
            sync
        };
        state.action = action.into();
        let _ = std::fs::remove_file(root.join(ignore::FILE));
        std::fs::File::create(root.join("recording.webm"))
            .unwrap()
            .set_len(project::MAX_FILE + 1)
            .unwrap();
        let error = router
            .workflow(&root, &dir, &mut state, false)
            .await
            .err()
            .expect("missing root .gitignore must block uploads");
        assert_eq!(error.code, "GITIGNORE_REQUIRED", "{action}");
        assert!(cloud.calls.lock().unwrap().is_empty());
        assert!(!dir
            .join(state.operation.as_ref().unwrap())
            .join("merged")
            .exists());
        std::fs::write(root.join(ignore::FILE), b"recording.webm\n").unwrap();
        router
            .workflow(&root, &dir, &mut state, false)
            .await
            .unwrap();
        assert_eq!(state.phase, "scope");
        let files = project::scan_scoped(
            &root,
            &state.build,
            false,
            &state.source_paths,
            &state.scope.as_ref().unwrap().rules,
        )
        .unwrap();
        assert!(files.iter().all(|file| file.path != "recording.webm"));
        assert_eq!(
            std::fs::metadata(root.join("recording.webm"))
                .unwrap()
                .len(),
            project::MAX_FILE + 1
        );
    }
}
struct NoSessions;

#[ignore = "legacy three-way merge or mandatory gitignore contract"]
#[tokio::test]
async fn prepared_help_checks_frozen_rules_before_copying_or_building() {
    let temp = tempfile::tempdir().unwrap();
    let (sync, cloud, root, dir, mut state) = fixture(temp.path());
    let router = sync.help_router();
    state.action = "upload".into();
    assert!(!router.prepare_scope(&root, &dir, &mut state).await.unwrap());
    state.phase = "scope".into();
    let revision = state.scope.as_ref().unwrap().revision.clone();
    router
        .confirm_scope(&root, &dir, &mut state, &json!({"revision":revision}))
        .await
        .unwrap();
    let op = operation_dir(&dir, &state).unwrap();
    save(&op.join("prepared.json"), &true).unwrap();
    std::fs::create_dir_all(op.join("merged")).unwrap();
    let error = router
        .workflow(&root, &dir, &mut state, true)
        .await
        .unwrap_err();
    assert_eq!(error.code, "GITIGNORE_REQUIRED");
    assert!(error.message.contains("取消本轮任务"));
    assert!(!op.join("build-work").exists());
    assert!(cloud.calls.lock().unwrap().is_empty());
}
impl crate::asset_studio::SessionWorkspaces for NoSessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        None
    }
}
pub(super) struct Cloud {
    calls: Mutex<Vec<String>>,
    manifest: Mutex<Value>,
    head: Mutex<Option<String>>,
    ready: AtomicBool,
    lose_reply: AtomicBool,
    advance_before_complete: AtomicBool,
    reject_import_once: AtomicBool,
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
                if self.reject_import_once.swap(false, Ordering::SeqCst)
                    || manifest.get("replaceSource").is_some()
                {
                    return Ok(HttpResponse {
                        status: 422,
                        body: serde_json::to_vec(&json!({"error": {
                            "code": "validation_error", "message": "Request validation failed",
                            "details": {"errors": [{"loc": ["body", "replaceSource"], "type": "extra_forbidden"}]}
                        }})).unwrap(),
                    });
                }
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
pub(super) fn fixture(temp: &Path) -> (Router, Arc<Cloud>, PathBuf, PathBuf, State) {
    let root = temp.join("game");
    std::fs::create_dir_all(&root).unwrap();
    // No Web export preset, Godot, Chrome or build script is needed.
    std::fs::write(root.join("project.godot"), b"config_version=5").unwrap();
    std::fs::write(root.join(".env"), b"must not upload").unwrap();
    std::fs::write(root.join(ignore::FILE), b"artifacts/\n").unwrap();
    let cloud = Arc::new(Cloud {
        calls: Mutex::new(vec![]),
        manifest: Mutex::new(Value::Null),
        head: Mutex::new(None),
        ready: AtomicBool::new(false),
        lose_reply: AtomicBool::new(false),
        advance_before_complete: AtomicBool::new(false),
        reject_import_once: AtomicBool::new(false),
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
    state.ignore_supported = true;
    state.operation = Some(uuid::Uuid::new_v4().simple().to_string());
    (router, cloud, root, dir, state)
}

async fn confirm_upload(router: &Router, root: &Path, dir: &Path, state: &mut State) {
    state.ignore_supported = true;
    router.workflow(root, dir, state, false).await.unwrap();
    assert_eq!(state.phase, "scope");
    let revision = state.scope.as_ref().unwrap().revision.clone();
    router
        .confirm_scope(root, dir, state, &json!({"revision":revision}))
        .await
        .unwrap();
}

#[tokio::test]
async fn source_push_uses_frozen_snapshot_without_building_or_writing_back() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    confirm_upload(&router, &root, &dir, &mut state).await;
    router
        .workflow(&root, &dir, &mut state, true)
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
        2
    );
    assert!(!root.join(project::CONFIG).exists());
}

#[tokio::test]
async fn retry_legacy_validation_failure_reuses_project_and_frozen_source() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    confirm_upload(&router, &root, &dir, &mut state).await;
    cloud.reject_import_once.store(true, Ordering::SeqCst);
    assert_eq!(
        router
            .workflow(&root, &dir, &mut state, true)
            .await
            .unwrap_err()
            .code,
        "validation_error"
    );
    assert!(state.binding.is_some());
    assert!(state.server_job.is_none());

    let manifest_path = operation_dir(&dir, &state).unwrap().join("manifest.json");
    let mut manifest: Value = load(&manifest_path).unwrap();
    manifest["replaceSource"] = json!(true); // Frozen by an older client.
    save(&manifest_path, &manifest).unwrap();
    let frozen = std::fs::read(&manifest_path).unwrap();
    std::fs::write(root.join("project.godot"), b"edited before retry").unwrap();
    let mut restarted: State = load(&dir.join("state.json")).unwrap();
    router
        .workflow(&root, &dir, &mut restarted, true)
        .await
        .unwrap();

    assert_eq!(restarted.phase, "ready");
    assert_eq!(std::fs::read(&manifest_path).unwrap(), frozen);
    manifest.as_object_mut().unwrap().remove("replaceSource");
    assert_eq!(*cloud.manifest.lock().unwrap(), manifest);
    assert_eq!(
        std::fs::read(
            dir.join(restarted.base_snapshot.unwrap())
                .join("project.godot")
        )
        .unwrap(),
        b"config_version=5"
    );
    let calls = cloud.calls.lock().unwrap();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.as_str() == "POST /projects")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.as_str() == "POST /games/game_source/imports")
            .count(),
        2
    );
}

#[tokio::test]
async fn uncertain_completion_reconciles_original_job_after_restart_without_resubmitting() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    confirm_upload(&router, &root, &dir, &mut state).await;
    cloud.lose_reply.store(true, Ordering::SeqCst);
    assert!(tokio::time::timeout(
        std::time::Duration::from_millis(100),
        router.workflow(&root, &dir, &mut state, true)
    )
    .await
    .is_err());
    assert_eq!(state.server_status.as_deref(), Some("uploading"));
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
    assert_eq!(error.code, "SOURCE_CHANGED");
    assert_eq!(*cloud.calls.lock().unwrap(), vec!["GET /games/game_source"]);
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"config_version=5"
    );
}

#[tokio::test]
async fn metadata_is_detected_for_each_source_project_without_creating_a_build_config() {
    for kind in ["godot", "npm", "pnpm", "static"] {
        let temp = tempfile::tempdir().unwrap();
        let (router, cloud, root, dir, _) = fixture(temp.path());
        if kind != "godot" {
            std::fs::remove_file(root.join("project.godot")).unwrap();
        }
        if matches!(kind, "npm" | "pnpm") {
            // Any invocation of the build is a failure; source sync does not need node_modules.
            std::fs::write(
                root.join("package.json"),
                br#"{"scripts":{"build":"exit 73"}}"#,
            )
            .unwrap();
            if kind == "pnpm" {
                std::fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
            }
        } else if kind == "static" {
            std::fs::write(root.join("index.html"), "<h1>Source</h1>").unwrap();
        }
        let mut state = State::new(&root, SERVER.into());
        state.action = "push".into();
        state.operation = Some("abcdef".into());
        confirm_upload(&router, &root, &dir, &mut state).await;
        router
            .workflow(&root, &dir, &mut state, true)
            .await
            .unwrap();
        assert_eq!(cloud.manifest.lock().unwrap()["build"]["kind"], kind);
        assert_eq!(state.phase, "ready");
        assert!(!root.join(project::CONFIG).exists());
        assert!(!operation_dir(&dir, &state)
            .unwrap()
            .join("playable")
            .exists());
    }
}

#[tokio::test]
async fn first_source_push_confirms_rules_preserves_git_index_and_ignored_files() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    std::fs::write(root.join(".gitignore"), "ignored.bin\n").unwrap();
    std::fs::write(root.join("ignored.bin"), "keep local bytes").unwrap();
    assert!(std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(&root)
        .status()
        .unwrap()
        .success());
    assert!(std::process::Command::new("git")
        .args(["add", "project.godot"])
        .current_dir(&root)
        .status()
        .unwrap()
        .success());
    let index = std::fs::read(root.join(".git/index")).unwrap();
    state.ignore_supported = true;
    router
        .workflow(&root, &dir, &mut state, false)
        .await
        .unwrap();
    assert_eq!(state.phase, "scope");
    assert!(cloud.calls.lock().unwrap().is_empty());
    let revision = state.scope.as_ref().unwrap().revision.clone();
    router
        .confirm_scope(&root, &dir, &mut state, &json!({"revision":revision}))
        .await
        .unwrap();
    router
        .workflow(&root, &dir, &mut state, true)
        .await
        .unwrap();
    assert_eq!(state.phase, "ready");
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    assert_eq!(
        std::fs::read_to_string(root.join("ignored.bin")).unwrap(),
        "keep local bytes"
    );
    assert_eq!(
        std::fs::read_to_string(root.join(".gitignore")).unwrap(),
        "ignored.bin\n"
    );
    assert!(cloud.manifest.lock().unwrap()["files"]
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["path"] != "ignored.bin" && !f["path"].as_str().unwrap().starts_with(".git/")));
}

#[tokio::test]
async fn source_change_at_complete_releases_rejected_job_and_preserves_local_edits() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud, root, dir, mut state) = fixture(temp.path());
    confirm_upload(&router, &root, &dir, &mut state).await;
    cloud.advance_before_complete.store(true, Ordering::SeqCst);
    assert_eq!(
        router
            .workflow(&root, &dir, &mut state, true)
            .await
            .unwrap_err()
            .code,
        "SOURCE_CHANGED"
    );
    assert!(state.server_job.is_none());
    assert_eq!(state.server_status.as_deref(), Some("failed"));
    assert!(state.last_push.is_none());
    assert_eq!(
        std::fs::read(root.join("project.godot")).unwrap(),
        b"edited during push"
    );
}
