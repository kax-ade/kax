use super::*;
use crate::plugins::ServicePlugin;
use cadre_archive::{ArchiveError, HttpResponse};

const SERVER: &str = "http://127.0.0.1:8082";
struct NoSessions;
impl crate::asset_studio::SessionWorkspaces for NoSessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        None
    }
}
struct Cloud {
    snapshot: Value,
    files: BTreeMap<String, Vec<u8>>,
    calls: Mutex<Vec<String>>,
    fail_once: AtomicBool,
    corrupt: bool,
    pause_detail: AtomicBool,
    detail_started: tokio::sync::Notify,
    detail_release: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl HttpTransport for Cloud {
    async fn send(&self, request: HttpRequest) -> std::result::Result<HttpResponse, ArchiveError> {
        assert_eq!(
            request.method, "GET",
            "download must never create or upload a game"
        );
        self.calls.lock().unwrap().push(request.url.clone());
        let path = request
            .url
            .strip_prefix(&format!("{SERVER}/api/desktop"))
            .unwrap();
        let value = match path {
            "/me" => json!({"id":"owner"}),
            "/games/game_native" => {
                if self.pause_detail.load(Ordering::SeqCst) {
                    self.detail_started.notify_one();
                    self.detail_release.notified().await;
                }
                json!({"gameId":"game_native","title":"云端游戏","role":"owner","busy":false,"hasSource":true,"roomPath":"/coop/castle_native","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"})
            }
            "/games/game_native/source"
            | "/games/game_native/source?commitId=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" => {
                self.snapshot.clone()
            }
            _ => {
                if self.fail_once.swap(false, Ordering::SeqCst) {
                    return Ok(HttpResponse {
                        status: 503,
                        body: vec![],
                    });
                }
                let id = path
                    .strip_prefix("/games/game_native/files/")
                    .unwrap()
                    .split('?')
                    .next()
                    .unwrap();
                let mut bytes = self.files[id].clone();
                if self.corrupt && !bytes.is_empty() {
                    bytes[0] ^= 1;
                }
                return Ok(HttpResponse {
                    status: 200,
                    body: bytes,
                });
            }
        };
        Ok(HttpResponse {
            status: 200,
            body: serde_json::to_vec(&value).unwrap(),
        })
    }
}
fn fixture(
    root: &Path,
    source: &[(&str, &[u8])],
    fail_once: bool,
    corrupt: bool,
) -> (Router, Arc<Cloud>) {
    let mut files = BTreeMap::new();
    let manifest: Vec<Value> = source.iter().enumerate().map(|(i, (path, bytes))| {
        let id = format!("file_{i}"); files.insert(id.clone(), bytes.to_vec());
        json!({"path":path,"size":bytes.len(),"sha256":project::digest(bytes),"fileId":id,"mode":"100644"})
    }).collect();
    let cloud = Arc::new(Cloud {
        snapshot: json!({"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","files":manifest}),
        files,
        calls: Mutex::new(vec![]),
        fail_once: AtomicBool::new(fail_once),
        corrupt,
        pause_detail: AtomicBool::new(false),
        detail_started: tokio::sync::Notify::new(),
        detail_release: tokio::sync::Notify::new(),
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
    router.set_enabled(true);
    router
        .put_secret(SERVER, "token", Some("test-device-token".into()))
        .unwrap();
    (router, cloud)
}
async fn finished(router: &Router, root: &Path) -> State {
    let dir = router.dir(root, SERVER);
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while router.active(&dir) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    load(&dir.join("state.json")).unwrap()
}
fn params() -> Value {
    json!({"action":"download","project":"downloaded","gameId":"game_native","server":SERVER,"accountId":"owner"})
}

#[tokio::test]
async fn legacy_confirmed_upload_uses_verified_snapshot_or_requires_explicit_conflicts() {
    for retained in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let (router, cloud) = fixture(
            temp.path(),
            &[
                ("main.txt", b"one\nbase\ncloud\n"),
                ("cloud-only.txt", b"cloud"),
            ],
            false,
            false,
        );
        let root = temp.path().join("existing");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("main.txt"), b"local\nbase\nthree\n").unwrap();
        let dir = router.dir(&root, SERVER);
        let mut state = State::new(&root, SERVER.into());
        state.action = "upload".into();
        state.phase = "ready".into();
        state.operation = Some("abc123".into());
        state.binding = Some(
            json!({"gameId":"game_native","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","versionId":"legacy-playable"}),
        );
        if retained {
            let op = operation_dir(&dir, &state).unwrap();
            std::fs::create_dir_all(op.join("local")).unwrap();
            std::fs::create_dir_all(op.join("merged")).unwrap();
            std::fs::write(op.join("local/main.txt"), b"one\nbase\nthree\n").unwrap();
            std::fs::write(op.join("merged/main.txt"), b"one\nbase\ncloud\n").unwrap();
            std::fs::write(op.join("merged/cloud-only.txt"), b"cloud").unwrap();
            let files = project::scan(&op.join("merged"), &state.build, false, &state.source_paths)
                .unwrap();
            let files: Vec<Value> = files
                .iter()
                .map(|f| json!({"kind":"source","path":f.path,"sha256":f.sha256}))
                .collect();
            save(&op.join("manifest.json"), &json!({"files":files})).unwrap();
            save(&op.join("prepared.json"), &true).unwrap();
        }
        save(&dir.join("state.json"), &state).unwrap();
        let mut migrated = router.state(&root, &dir, SERVER).unwrap();
        assert!(migrated.last_push.is_some());
        assert_eq!(migrated.legacy_operation.as_deref(), Some("abc123"));
        migrated.operation = Some("def456".into());
        migrated.action = "pull".into();
        router
            .workflow(&root, &dir, &mut migrated, false)
            .await
            .unwrap();
        if retained {
            assert_eq!(migrated.phase, "ready");
            assert_eq!(
                std::fs::read(root.join("main.txt")).unwrap(),
                b"local\nbase\ncloud\n"
            );
            assert_eq!(
                std::fs::read(root.join("cloud-only.txt")).unwrap(),
                b"cloud"
            );
            assert!(cloud
                .calls
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.contains("?commitId=")));
        } else {
            assert_eq!(migrated.phase, "conflicts");
            assert_eq!(migrated.conflicts, vec!["cloud-only.txt", "main.txt"]);
            assert_eq!(
                std::fs::read(root.join("main.txt")).unwrap(),
                b"local\nbase\nthree\n"
            );
            assert!(!root.join("cloud-only.txt").exists());
        }
    }
}

#[tokio::test]
async fn downloads_native_godot_web_and_imported_recipes_without_building() {
    for (source, kind, output) in [
        (
            vec![("project.godot", b"config_version=5".as_slice())],
            "godot",
            "build",
        ),
        (
            vec![
                (
                    "package.json",
                    b"{\"scripts\":{\"build\":\"must-not-run\"}}".as_slice(),
                ),
                ("pnpm-lock.yaml", b"lockfileVersion: 9.0".as_slice()),
            ],
            "pnpm",
            "dist",
        ),
        (
            vec![
                ("index.html", b"<h1>cloud</h1>".as_slice()),
                ("assets/target/sprite.png", b"sprite".as_slice()),
                ("assets/target.png", b"sibling sprite".as_slice()),
                (".cache/tracked.txt", b"tracked source".as_slice()),
                (".cache.json", b"sibling source".as_slice()),
            ],
            "static",
            ".",
        ),
        (
            vec![
                ("index.html", b"<h1>cloud</h1>".as_slice()),
                (
                    "public-out/tracked.txt",
                    b"tracked output source".as_slice(),
                ),
                (
                    "gear-zero.build.json",
                    b"{\"kind\":\"npm\",\"outputDir\":\"public-out\"}".as_slice(),
                ),
            ],
            "npm",
            "public-out",
        ),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let (router, _) = fixture(temp.path(), &source, false, false);
        router
            .start_download(temp.path(), SERVER, &params(), router.generation())
            .await
            .unwrap();
        let root = temp.path().join("downloaded").canonicalize().unwrap();
        let state = finished(&router, &root).await;
        assert_eq!(state.phase, "ready", "{:?}", state.error);
        assert_eq!(state.binding.as_ref().unwrap()["gameId"], "game_native");
        assert_eq!(
            state.head.as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(state.account_id.as_deref(), Some("owner"));
        assert_eq!(state.build.kind, kind);
        assert_eq!(state.build.output_dir, output);
        assert!(!state.configured);
        let source_files = project::scan(&root, &state.build, false, &state.source_paths).unwrap();
        for (path, bytes) in source {
            assert!(
                source_files.iter().any(|file| file.path == path),
                "next upload must keep {path}"
            );
            assert_eq!(std::fs::read(root.join(path)).unwrap(), bytes);
            assert_eq!(
                std::fs::read(
                    router
                        .dir(&root, SERVER)
                        .join(state.base_snapshot.as_ref().unwrap())
                        .join(path)
                )
                .unwrap(),
                bytes
            );
        }
        std::fs::create_dir_all(root.join(".cache")).unwrap();
        std::fs::write(root.join(".cache/generated.txt"), b"untracked cache").unwrap();
        assert!(
            !project::scan(&root, &state.build, false, &state.source_paths)
                .unwrap()
                .iter()
                .any(|file| file.path == ".cache/generated.txt")
        );
    }
}

#[tokio::test]
async fn account_changes_cannot_cross_download_startup() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud) = fixture(temp.path(), &[("index.html", b"cloud")], false, false);
    cloud.pause_detail.store(true, Ordering::SeqCst);
    let task_router = router.clone();
    let workspace = temp.path().to_owned();
    let start = tokio::spawn(async move {
        task_router
            .start_download(&workspace, SERVER, &params(), task_router.generation())
            .await
    });
    cloud.detail_started.notified().await;
    assert!(
        router.changing_account().is_err(),
        "logout and approval must refuse during authorization"
    );
    cloud.detail_release.notify_one();
    start.await.unwrap().unwrap();
    let root = temp.path().join("downloaded").canonicalize().unwrap();
    assert_eq!(finished(&router, &root).await.phase, "ready");
    assert!(router.changing_account().is_ok());
}

#[tokio::test]
async fn retry_keeps_original_cloud_snapshot_and_concurrent_local_edits() {
    let temp = tempfile::tempdir().unwrap();
    let (router, cloud) = fixture(temp.path(), &[("index.html", b"cloud")], true, false);
    router
        .start_download(temp.path(), SERVER, &params(), router.generation())
        .await
        .unwrap();
    let root = temp.path().join("downloaded").canonicalize().unwrap();
    let mut state = finished(&router, &root).await;
    assert_eq!(state.phase, "interrupted");
    assert!(state.head.is_none());
    std::fs::write(root.join("local.txt"), "keep me").unwrap();
    router
        .workflow(&root, &router.dir(&root, SERVER), &mut state, true)
        .await
        .unwrap();
    assert_eq!(state.phase, "ready");
    assert_eq!(std::fs::read(root.join("local.txt")).unwrap(), b"keep me");
    assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"cloud");
    assert_eq!(
        cloud
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|url| url.ends_with("/source"))
            .count(),
        1
    );
}

#[tokio::test]
async fn failed_digest_never_writes_cloud_files_or_marks_completion() {
    let temp = tempfile::tempdir().unwrap();
    let (router, _) = fixture(temp.path(), &[("index.html", b"cloud")], false, true);
    router
        .start_download(temp.path(), SERVER, &params(), router.generation())
        .await
        .unwrap();
    let root = temp.path().join("downloaded").canonicalize().unwrap();
    let state = finished(&router, &root).await;
    assert_eq!(state.phase, "interrupted");
    assert!(state.head.is_none());
    assert!(!root.join("index.html").exists());
    assert!(state.error.unwrap().contains("摘要"));
}

#[tokio::test]
async fn stale_account_and_environment_do_not_create_a_directory() {
    let temp = tempfile::tempdir().unwrap();
    let (router, _) = fixture(temp.path(), &[("index.html", b"cloud")], false, false);
    for (key, value) in [
        ("server", "https://zero.alayalab.ai"),
        ("accountId", "other"),
    ] {
        let mut input = params();
        input[key] = json!(value);
        assert!(router
            .start_download(temp.path(), SERVER, &input, router.generation())
            .await
            .is_err());
        assert!(!temp.path().join("downloaded").exists());
    }
}

#[test]
fn only_new_contained_directories_are_accepted() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::create_dir(temp.path().join("games")).unwrap();
    assert!(download::new_target(temp.path(), "games/new").is_ok());
    for path in [
        "games",
        ".",
        "../new",
        "games/../new",
        "/tmp/new",
        ".git/new",
        "missing/new",
    ] {
        assert!(download::new_target(temp.path(), path).is_err(), "{path}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(temp.path().join("games"), temp.path().join("link")).unwrap();
        assert!(download::new_target(temp.path(), "link/new").is_err());
        assert!(download::new_target(temp.path(), "link").is_err());
    }
}

#[test]
fn validates_entire_manifest_before_fetching_any_file() {
    let file = json!({"path":"index.html","size":0,"sha256":project::digest(b""),"fileId":"file_0","mode":"100644"});
    for (key, value) in [
        ("path", json!("../private")),
        ("size", json!(project::MAX_FILE + 1)),
        ("mode", json!("120000")),
        ("fileId", json!("../file")),
        ("sha256", json!("bad")),
    ] {
        let mut invalid = file.clone();
        invalid[key] = value;
        assert!(
            download::validate_snapshot(&json!({"files":[invalid]})).is_err(),
            "{key}"
        );
    }
    for path in ["INDEX.HTML", "index.html/child"] {
        let mut other = file.clone();
        other["path"] = json!(path);
        assert!(download::validate_snapshot(&json!({"files":[file,other]})).is_err());
    }
}
