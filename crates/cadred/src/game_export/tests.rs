use super::*;
use crate::{asset_studio::SessionWorkspaces, plugins::ServicePlugin};
use cadre_fs::{CallerIdentity, FsAuthorizer, FsRequester, FsRootGrant, FsRootKind};
use cadre_protocol::generated::DaemonEvent;
struct Sessions(String);
impl SessionWorkspaces for Sessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        Some(self.0.clone())
    }
}

#[tokio::test]
async fn exact_review_download_is_connection_context_and_permission_bound() {
    let f = Fixture::new();
    let response = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let review = &response["review"];
    let id = review["id"].as_str().unwrap();
    std::fs::write(f.root.join("dist/index.html"), "changed").unwrap();
    let chunk = f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .unwrap();
    assert_eq!(chunk["total"], review["zipBytes"]);
    assert_eq!(chunk["sha256"], review["sha256"]);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(chunk["base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(
        crate::node_runtime::sha256_hex(&bytes),
        review["sha256"].as_str().unwrap()
    );
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    let mut text = String::new();
    zip.by_name("index.html")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, "<p>original game</p>");
    assert!(f
        .call(
            &Caller::owner("another"),
            "export.chunk",
            json!({"id":id,"offset":0})
        )
        .await
        .is_err());
    let mut forged = f.command("export.chunk", json!({"id":id,"offset":0}));
    forged.context.session_id = Some("another-session".into());
    let admission = Admission::new(f.router.0.clone(), f.owner.connection_id());
    assert!(f
        .router
        .answer(&forged, &f.owner, f.router.generation(), &admission)
        .await
        .is_err());
    *f.role.lock().unwrap() = Some(Role::Observer);
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
}

#[tokio::test]
async fn slim_review_download_uses_final_bytes_and_rejects_invalid_choice() {
    let f = Fixture::new();
    std::fs::write(f.root.join("dist/index.html"), "<img src='kept.png'>").unwrap();
    std::fs::write(f.root.join("dist/kept.png"), b"kept").unwrap();
    std::fs::write(f.root.join("dist/unused.png"), b"unused").unwrap();
    assert!(f
        .call(
            &f.owner,
            "export.review",
            json!({"directory":"dist","slim":"yes"})
        )
        .await
        .is_err());
    let response = f
        .call(
            &f.owner,
            "export.review",
            json!({"directory":"dist","slim":true}),
        )
        .await
        .unwrap();
    let review = &response["review"];
    assert_eq!(review["slim"], true);
    assert!(review["capturedBytes"].as_u64().unwrap() > review["rawBytes"].as_u64().unwrap());
    std::fs::write(f.root.join("dist/index.html"), "changed after review").unwrap();
    let chunk = f
        .call(
            &f.owner,
            "export.chunk",
            json!({"id":review["id"],"offset":0}),
        )
        .await
        .unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(chunk["base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(bytes.len() as u64, review["zipBytes"].as_u64().unwrap());
    assert_eq!(
        crate::node_runtime::sha256_hex(&bytes),
        review["sha256"].as_str().unwrap()
    );
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    assert!(zip.by_name("unused.png").is_err());
    assert!(zip.by_name("kept.png").is_ok());
    let mut html = String::new();
    zip.by_name("index.html")
        .unwrap()
        .read_to_string(&mut html)
        .unwrap();
    assert_eq!(html, "<img src='kept.png'>");
}

#[tokio::test]
async fn relay_disable_disconnect_release_expiry_and_root_swap_refuse_access() {
    let f = Fixture::new();
    assert!(f
        .call(
            &Caller::owner("relay:fixture"),
            "export.review",
            json!({"directory":"dist"})
        )
        .await
        .is_err());
    let review = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let id = review["review"]["id"].as_str().unwrap();
    f.call(&f.owner, "export.release", json!({"id":id}))
        .await
        .unwrap();
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
    let review = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let id = review["review"]["id"].as_str().unwrap();
    f.router.on_disconnect(f.owner.connection_id());
    assert!(f.router.0.archives.lock().unwrap().is_empty());
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
    let review = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let id = review["review"]["id"].as_str().unwrap();
    {
        let mut archives = f.router.0.archives.lock().unwrap();
        Arc::get_mut(archives.get_mut(id).unwrap()).unwrap().expires = Instant::now();
    }
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
    let review = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let id = review["review"]["id"].as_str().unwrap();
    f.router.set_enabled(false);
    f.router.set_enabled(true);
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
    let review = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await
        .unwrap();
    let id = review["review"]["id"].as_str().unwrap();
    std::fs::rename(&f.root, f.root.with_extension("old")).unwrap();
    std::fs::create_dir(&f.root).unwrap();
    assert!(f
        .call(&f.owner, "export.chunk", json!({"id":id,"offset":0}))
        .await
        .is_err());
}

#[tokio::test]
async fn queued_admission_is_cancelled_before_it_can_create_an_archive() {
    let f = Fixture::new();
    let owner = Arc::new(Caller::owner("queued"));
    let queued = f.router.handle_authorized(
        f.command("export.review", json!({"directory":"dist"})),
        owner.clone(),
        f.router.generation(),
    );
    f.router.on_disconnect("queued");
    queued.await;
    assert!(f.router.0.archives.lock().unwrap().is_empty());
    assert!(format!("{:?}", owner.replies.lock().unwrap()).contains("cancelled"));
}
struct Caller {
    connection: String,
    identity: CallerIdentity,
    replies: Mutex<Vec<DaemonEvent>>,
}
impl Caller {
    fn owner(connection: &str) -> Self {
        Self {
            connection: connection.into(),
            identity: CallerIdentity {
                user_id: "ordinary-owner".into(),
                name: "Fixture".into(),
            },
            replies: Mutex::new(vec![]),
        }
    }
}
impl ReplyContext for Caller {
    fn connection_id(&self) -> &str {
        &self.connection
    }
    fn identity(&self) -> Option<&CallerIdentity> {
        Some(&self.identity)
    }
    fn reply(&self, event: DaemonEvent) {
        self.replies.lock().unwrap().push(event);
    }
}
struct Fixture {
    _temp: tempfile::TempDir,
    root: std::path::PathBuf,
    role: Arc<Mutex<Option<Role>>>,
    router: Router,
    owner: Caller,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir_in(std::env::temp_dir().canonicalize().unwrap()).unwrap();
        let root = temp.path().join("workspace");
        std::fs::create_dir_all(root.join("dist")).unwrap();
        std::fs::write(root.join("dist/index.html"), "<p>original game</p>").unwrap();
        let role = Arc::new(Mutex::new(Some(Role::Owner)));
        let fs = FsAuthorizer::new(
            {
                let root = root.clone();
                Arc::new(move || {
                    vec![FsRootGrant::new(
                        "project",
                        FsRootKind::Project,
                        root.to_string_lossy(),
                    )]
                })
            },
            {
                let role = role.clone();
                Arc::new(move |requester: &FsRequester| {
                    if requester.connection_id == "untrusted-native" {
                        Some(Role::Collaborator)
                    } else {
                        *role.lock().unwrap()
                    }
                })
            },
        );
        let router = Router::new(StudioAuthorizer::new(
            Arc::new(Sessions(root.to_string_lossy().into_owned())),
            Arc::new(fs),
        ));
        router.set_enabled(true);
        Self {
            _temp: temp,
            root,
            role,
            router,
            owner: Caller::owner("owner"),
        }
    }
    fn command(&self, method: &str, params: Value) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: PLUGIN_ID.into(),
            contribution_id: "cadre.game-export.editor".into(),
            instance_id: Some("pane".into()),
            context: PluginContextRef {
                machine_id: "machine".into(),
                session_id: Some("session".into()),
                workspace_path: None,
            },
            method: method.into(),
            params: Some(params),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
        }
    }
    async fn call(&self, caller: &Caller, method: &str, params: Value) -> StudioResult<Value> {
        let call = self.command(method, params);
        let admission = Admission::new(self.router.0.clone(), caller.connection_id());
        self.router
            .answer(&call, caller, self.router.generation(), &admission)
            .await
    }
}

#[tokio::test]
async fn touch_review_chunk_adapts_after_optional_slimming_and_freezes_exact_bytes() {
    for slim in [false, true] {
        let f = Fixture::new();
        let html = "<!doctype html><html><body><canvas></canvas></body></html>";
        std::fs::write(f.root.join("dist/index.html"), html).unwrap();
        std::fs::create_dir(f.root.join("dist/data")).unwrap();
        let layout = r#"{"stick":"wasd","buttons":[{"key":"Space","label":"Jump"}]}"#;
        std::fs::write(f.root.join("dist/data/touch.json"), layout).unwrap();
        let response = f
            .call(
                &f.owner,
                "export.review",
                json!({"directory":"dist","slim":slim}),
            )
            .await
            .unwrap();
        let review = &response["review"];
        assert!(review["included"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == "cadre-touch-controls.js"));
        assert_eq!(
            std::fs::read_to_string(f.root.join("dist/index.html")).unwrap(),
            html
        );
        std::fs::write(f.root.join("dist/data/touch.json"), "changed after review").unwrap();
        let chunk = f
            .call(
                &f.owner,
                "export.chunk",
                json!({"id":review["id"],"offset":0}),
            )
            .await
            .unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(chunk["base64"].as_str().unwrap())
            .unwrap();
        assert_eq!(bytes.len() as u64, review["zipBytes"].as_u64().unwrap());
        assert_eq!(
            crate::node_runtime::sha256_hex(&bytes),
            review["sha256"].as_str().unwrap()
        );
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut script = String::new();
        zip.by_name("cadre-touch-controls.js")
            .unwrap()
            .read_to_string(&mut script)
            .unwrap();
        assert!(script.contains("Space"));
        let mut captured_layout = String::new();
        zip.by_name("data/touch.json")
            .unwrap()
            .read_to_string(&mut captured_layout)
            .unwrap();
        assert_eq!(captured_layout, layout);
        let mut adapted = String::new();
        zip.by_name("index.html")
            .unwrap()
            .read_to_string(&mut adapted)
            .unwrap();
        assert!(adapted.contains("data-cadre-touch-controls"));
    }
}

#[tokio::test]
async fn touch_review_refuses_stateful_encoding_transitions() {
    let f = Fixture::new();
    std::fs::create_dir(f.root.join("dist/data")).unwrap();
    std::fs::write(f.root.join("dist/data/touch.json"), r#"{"stick":"wasd"}"#).unwrap();
    std::fs::write(f.root.join("dist/index.html"),"<!doctype html><meta charset=iso-2022-jp><body>\u{1b}$B<script>\u{1b}(B<base href='https://example.test/'></script></body>").unwrap();
    let response = f
        .call(&f.owner, "export.review", json!({"directory":"dist"}))
        .await;
    assert!(response.is_err());
    assert!(f.router.0.archives.lock().unwrap().is_empty());
}
