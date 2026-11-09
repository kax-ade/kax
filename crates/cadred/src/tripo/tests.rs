use super::*;
use cadre_protocol::generated::{DaemonEvent, PluginContextRef};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Default)]
struct CoinCloud {
    posts: AtomicU64,
    pause: AtomicBool,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl cadre_archive::HttpTransport for CoinCloud {
    async fn send(
        &self,
        request: cadre_archive::HttpRequest,
    ) -> std::result::Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
        let value = if request.url.ends_with("/me?libraryPurchases=1") {
            json!({"id":"zero-account","name":"Owner","canGenerateAssets":true,"capabilities":{"generatedAssets":1,"assetGenerations":1,"coinBilling":1}})
        } else if request.url.ends_with("/wallet") {
            if self.pause.swap(false, Ordering::SeqCst) {
                self.entered.notify_one();
                self.release.notified().await;
            }
            json!({"coins":100,"policyRevision":1,"generationCoinCosts":{"tripo.text":10}})
        } else if request.url.ends_with("/asset-generations/capabilities") {
            json!({"operations":[{"operation":"tripo.text","available":true,"parameters":{}}]})
        } else if request.url.ends_with("/asset-generations") && request.method == "POST" {
            self.posts.fetch_add(1, Ordering::SeqCst);
            let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
            json!({"jobId":"genjob_actual","coinCost":10,"requestId":body["requestId"],"status":"queued"})
        } else {
            panic!("unexpected fake Gear Zero request {}", request.url)
        };
        Ok(cadre_archive::HttpResponse {
            status: 200,
            body: serde_json::to_vec(&value).unwrap(),
        })
    }
}
struct CoinWire(Mutex<Vec<Value>>);
impl ReplyContext for CoinWire {
    fn connection_id(&self) -> &str {
        "tripo-owner"
    }
    fn reply(&self, event: DaemonEvent) {
        match event {
            DaemonEvent::PluginResult(result) => {
                self.0.lock().unwrap().push(result.result.unwrap())
            }
            other => panic!("unexpected service reply {other:?}"),
        }
    }
}
async fn coin_service(
    router: &crate::gear_zero_assets::Router,
    wire: &Arc<CoinWire>,
    method: &str,
    p: Value,
) -> Value {
    let mut params = p;
    params["environment"] = json!("http://127.0.0.1:8082");
    params["viewGeneration"] = json!(1);
    let call = PluginCall {
        r#type: PluginCall::TYPE.into(),
        plugin_id: "cadre.gear-zero-assets".into(),
        contribution_id: "cadre.gear-zero-assets.editor".into(),
        instance_id: Some("panel".into()),
        request_id: Some("coin-rpc".into()),
        method: method.into(),
        context: PluginContextRef {
            machine_id: "local".into(),
            session_id: Some("chat-one".into()),
            workspace_path: None,
        },
        params: Some(params),
    };
    router
        .handle_authorized(call, wire.clone(), router.generation())
        .await;
    wire.0.lock().unwrap().pop().unwrap()
}

#[derive(Default)]
struct MemoryVault(Mutex<Option<Vec<u8>>>);
impl vault::Vault for MemoryVault {
    fn read(&self) -> Result<Option<Vec<u8>>> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn write(&self, value: Option<&[u8]>) -> Result<()> {
        *self.0.lock().unwrap() = value.map(Vec::from);
        Ok(())
    }
}
struct Sessions(Arc<Mutex<String>>);
impl crate::asset_studio::SessionWorkspaces for Sessions {
    fn cwd_of(&self, id: &str) -> Option<String> {
        id.starts_with("chat-")
            .then(|| self.0.lock().unwrap().clone())
    }
}
#[derive(Clone)]
struct Wire {
    connection: String,
    agent: Option<String>,
}
impl ReplyContext for Wire {
    fn connection_id(&self) -> &str {
        &self.connection
    }
    fn agent_session(&self) -> Option<&str> {
        self.agent.as_deref()
    }
    fn reply(&self, _: DaemonEvent) {}
}
#[derive(Clone)]
struct Seen {
    method: String,
    path: String,
    head: String,
    body: Value,
}
#[derive(Default)]
struct Cloud {
    seen: Mutex<Vec<Seen>>,
    mode: Mutex<String>,
    account: Mutex<String>,
    plan: Mutex<String>,
    history: Mutex<Vec<Value>>,
    sends: AtomicU64,
    exports: AtomicU64,
    pause: AtomicBool,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
struct TestDownload {
    http: Arc<crate::http::DaemonHttpTransport>,
    origin: String,
}
#[async_trait::async_trait]
impl client::Download for TestDownload {
    async fn model(&self, url: &str) -> Result<Vec<u8>> {
        self.http
            .download_allowlisted(
                url,
                crate::http::DownloadLimits {
                    max_bytes: client::MAX_MODEL,
                    timeout: Duration::from_secs(5),
                },
                |u| u.starts_with(&format!("{}/", self.origin)),
                3,
            )
            .await
            .map_err(|_| fail("TRIPO_DOWNLOAD", "fake CDN refused"))
    }
}
struct Fixture {
    _temp: tempfile::TempDir,
    root: Arc<Mutex<String>>,
    state: std::path::PathBuf,
    role: Arc<AtomicBool>,
    vault: Arc<MemoryVault>,
    cloud: Arc<Cloud>,
    origin: String,
    http: Arc<crate::http::DaemonHttpTransport>,
    task: tokio::task::JoinHandle<()>,
    router: Router,
    wire: Wire,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        std::fs::create_dir(&root).unwrap();
        let root = Arc::new(Mutex::new(
            root.canonicalize().unwrap().to_string_lossy().into_owned(),
        ));
        let state = temp.path().join("state");
        let role = Arc::new(AtomicBool::new(true));
        let vault = Arc::new(MemoryVault::default());
        let cloud = Arc::new(Cloud::default());
        *cloud.account.lock().unwrap() = "account-one".into();
        *cloud.plan.lock().unwrap() = "basic".into();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = cloud.clone();
        let server_origin = origin.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let cloud = server.clone();
                let origin = server_origin.clone();
                tokio::spawn(async move {
                    let mut data = vec![];
                    let mut chunk = [0u8; 8192];
                    let mut boundary = None;
                    let mut length = 0;
                    loop {
                        let n = stream.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        data.extend_from_slice(&chunk[..n]);
                        if boundary.is_none() {
                            if let Some(at) = data.windows(4).position(|b| b == b"\r\n\r\n") {
                                boundary = Some(at + 4);
                                let head = String::from_utf8_lossy(&data[..at]);
                                length = head
                                    .lines()
                                    .find_map(|l| {
                                        l.to_ascii_lowercase()
                                            .strip_prefix("content-length:")
                                            .and_then(|n| n.trim().parse::<usize>().ok())
                                    })
                                    .unwrap_or(0);
                            }
                        }
                        if let Some(at) = boundary {
                            if data.len() >= at + length {
                                break;
                            }
                        }
                        if data.len() > 100000 {
                            return;
                        }
                    }
                    let at = boundary.unwrap();
                    let head = String::from_utf8_lossy(&data[..at]).to_string();
                    let first = head.lines().next().unwrap();
                    let mut words = first.split_whitespace();
                    let method = words.next().unwrap().to_owned();
                    let path = words.next().unwrap().to_owned();
                    let body =
                        serde_json::from_slice(&data[at..at + length]).unwrap_or(Value::Null);
                    cloud.seen.lock().unwrap().push(Seen {
                        method: method.clone(),
                        path: path.clone(),
                        head: head.clone(),
                        body: body.clone(),
                    });
                    let mode = cloud.mode.lock().unwrap().clone();
                    let mut status = 200;
                    let answer = if path == "/auth/self-service/login/api" {
                        json!({"id":"flow-one"})
                    } else if path.starts_with("/auth/self-service/login?") {
                        if cloud.pause.load(Ordering::SeqCst) && body.get("code").is_some() {
                            cloud.entered.notify_one();
                            cloud.release.notified().await;
                        }
                        if body.get("code").is_some() {
                            json!({"session_token":"fake-session-never-real"})
                        } else {
                            json!({"state":"sent_email"})
                        }
                    } else if path == "/auth/sessions/whoami?tokenize_as=default_jwt" {
                        let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
                            .encode(serde_json::to_vec(&json!({"exp":now()/1000+3600})).unwrap());
                        json!({"identity":{"id":cloud.account.lock().unwrap().clone()},"tokenized":format!("fake.{claims}.fake")})
                    } else if path == "/auth/self-service/logout/api" {
                        if mode == "logout-fails" {
                            status = 503;
                        }
                        json!({})
                    } else if path == "/studio/user/profile/payment" {
                        if mode == "profile-fails" {
                            status = 503;
                        }
                        json!({"code":0,"data":{"wallet":{"total_credit":if mode=="zero-credits" {0}else{100},"expiring_credit":4,"expiring_date":"2026-12-01"},"subscription":{"type":cloud.plan.lock().unwrap().clone()}}})
                    } else if path.starts_with("/studio/assets/v2?") {
                        if mode == "pause-history" {
                            cloud.entered.notify_one();
                            cloud.release.notified().await;
                        }
                        json!({"code":0,"data":{"projects":cloud.history.lock().unwrap().clone()}})
                    } else if path == "/studio/operation/text_to_model" {
                        let n = cloud.sends.fetch_add(1, Ordering::SeqCst) + 1;
                        cloud.history.lock().unwrap().push(json!({"id":format!("project-{n}"),"operator":{"operator_id":format!("model-{n}"),"created_at":now()}}));
                        if mode == "lost-submit" {
                            return;
                        }
                        if mode == "refused" {
                            json!({"code":2004})
                        } else if mode == "unknown-submit" {
                            json!({"code":999999})
                        } else {
                            json!({"code":0,"data":{"operator_id":format!("model-{n}"),"project_id":format!("project-{n}")}})
                        }
                    } else if [
                        "/studio/operation/remesh",
                        "/studio/operation/texture_model",
                    ]
                    .contains(&path.as_str())
                    {
                        let n = cloud.sends.fetch_add(1, Ordering::SeqCst) + 1;
                        cloud.history.lock().unwrap().push(json!({"id":format!("project-{n}"),"operator":{"operator_id":format!("model-{n}"),"created_at":now()}}));
                        json!({"code":0,"data":{"operator_id":format!("model-{n}"),"project_id":format!("project-{n}")}})
                    } else if path.starts_with("/studio/progress/") {
                        if mode == "pause-progress" {
                            cloud.entered.notify_one();
                            cloud.release.notified().await;
                        }
                        json!({"code":0,"data":{"status":"success","progress":100}})
                    } else if path == "/studio/operation/export" {
                        cloud.exports.fetch_add(1, Ordering::SeqCst);
                        if mode == "lost-export" {
                            return;
                        }
                        if ["export-cache", "cache-download-fails"].contains(&mode.as_str()) {
                            json!({"code":0,"data":{"cache_hit":true,"model_url":format!("{origin}/model.glb")}})
                        } else if mode == "export-task" {
                            json!({"code":0,"data":{"operator_id":"export-one"}})
                        } else {
                            json!({"code":6102})
                        }
                    } else if path == "/studio/operation/download_with_name" {
                        json!({"code":0,"data":{"model_url":format!("{origin}/model.glb")}})
                    } else if path == "/model.glb" {
                        let bytes = model();
                        let header = format!(
                            "HTTP/1.1 {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                            if mode == "cache-download-fails" {
                                "503 Unavailable"
                            } else {
                                "200 OK"
                            },
                            bytes.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(&bytes).await;
                        let _ = stream.shutdown().await;
                        return;
                    } else {
                        panic!("unexpected fake request {method} {path}")
                    };
                    let bytes = serde_json::to_vec(&answer).unwrap();
                    let header=format!("HTTP/1.1 {status} Test\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",bytes.len());
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&bytes).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        let http = Arc::new(crate::http::DaemonHttpTransport::new());
        let router = make_router(
            &root,
            &state,
            &role,
            vault.clone(),
            cloud.clone(),
            &origin,
            http.clone(),
        );
        Self {
            _temp: temp,
            root,
            state,
            role,
            vault,
            cloud,
            origin,
            http,
            task,
            router,
            wire: Wire {
                connection: "tripo-owner".into(),
                agent: None,
            },
        }
    }
    fn restart(&mut self) {
        self.router = make_router(
            &self.root,
            &self.state,
            &self.role,
            self.vault.clone(),
            self.cloud.clone(),
            &self.origin,
            self.http.clone(),
        );
    }
    fn call(&self, method: &str, p: Value, session: &str) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: PLUGIN_ID.into(),
            contribution_id: if self.wire.agent.is_some() {
                "cadre.tripo.service"
            } else {
                "cadre.tripo.editor"
            }
            .into(),
            instance_id: Some("panel".into()),
            request_id: Some("test".into()),
            method: method.into(),
            context: PluginContextRef {
                machine_id: "machine".into(),
                session_id: Some(session.into()),
                workspace_path: None,
            },
            params: Some(p),
        }
    }
    async fn invoke(&self, method: &str, p: Value) -> Result<Value> {
        self.router
            .answer(
                &self.call(method, p, "chat-one"),
                &self.wire,
                self.router.generation(),
            )
            .await
    }
    async fn login(&self) {
        self.invoke(
            AUTH_START,
            json!({"email":"owner@example.test","confirmed":true}),
        )
        .await
        .unwrap();
        self.invoke("auth.finish", json!({"code":"123456"}))
            .await
            .unwrap();
    }
    async fn approve(&self, prompt: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let q = self
            .invoke(
                REVIEW,
                json!({"id":id,"prompt":prompt,"faces":5000,"keepPrivate":true}),
            )
            .await
            .unwrap();
        self.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap();
        id
    }
    async fn approve_request(&self, mut request: Value) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        request["id"] = json!(id);
        let q = self.invoke(REVIEW, request).await.unwrap();
        self.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap();
        id
    }
}
fn make_router(
    root: &Arc<Mutex<String>>,
    state: &Path,
    role: &Arc<AtomicBool>,
    vault: Arc<MemoryVault>,
    _: Arc<Cloud>,
    origin: &str,
    http: Arc<crate::http::DaemonHttpTransport>,
) -> Router {
    let granted = root.clone();
    let roles = role.clone();
    let auth = StudioAuthorizer::new(
        Arc::new(Sessions(root.clone())),
        Arc::new(cadre_fs::FsAuthorizer::new(
            cadre_fs::FsRootSources::new()
                .projects(move || {
                    vec![cadre_fs::RootSource::new(
                        "p",
                        granted.lock().unwrap().clone(),
                    )]
                })
                .build(),
            Arc::new(move |_| {
                Some(if roles.load(Ordering::SeqCst) {
                    Role::Owner
                } else {
                    Role::Observer
                })
            }),
        )),
    );
    let client = client::Client {
        http: http.clone(),
        auth: format!("{origin}/auth"),
        api: format!("{origin}/studio"),
    };
    let router = Router::with_dependencies(
        auth,
        state,
        client,
        vault,
        Arc::new(TestDownload {
            http,
            origin: origin.into(),
        }),
    );
    router.set_enabled(true);
    router
}
fn model() -> Vec<u8> {
    let mut json =
        serde_json::to_vec(&json!({"asset":{"version":"2.0"},"scenes":[{"nodes":[]}],"scene":0}))
            .unwrap();
    while !json.len().is_multiple_of(4) {
        json.push(b' ');
    }
    let mut out = vec![];
    for word in [
        0x46546c67u32,
        2,
        (20 + json.len()) as u32,
        json.len() as u32,
        0x4e4f534a,
    ] {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out.extend(json);
    out
}

#[tokio::test]
async fn real_http_email_profile_owner_approval_tool_dispatch_export_fallback_and_bytes() {
    let mut f = Fixture::new().await;
    f.login().await;
    let profile = f.invoke("readiness", json!({})).await.unwrap();
    assert_eq!(profile["accountId"], "account-one");
    assert_eq!(profile["credits"], 100);
    let id = f.approve("a wooden bird").await;
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
    f.wire.agent = Some("chat-one".into());
    let job = f
        .invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    assert_eq!(job["status"], "working");
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap()["operator"],
        "model-1"
    );
    let complete = f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    assert_eq!(complete["status"], "completed");
    let bytes = f
        .invoke("jobs.read", json!({"id":id,"offset":0}))
        .await
        .unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(bytes["base64"].as_str().unwrap())
            .unwrap(),
        model()
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
    assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
    let seen = f.cloud.seen.lock().unwrap();
    let submit = seen
        .iter()
        .find(|s| s.path.ends_with("text_to_model"))
        .unwrap();
    assert_eq!(submit.method, "POST");
    assert_eq!(
        submit.body,
        json!({"model_version":client::MODEL,"texture":true,"visibility":"public","face_limit":5000,"prompt":"a wooden bird"})
    );
    assert!(submit
        .head
        .to_ascii_lowercase()
        .contains("authorization: bearer fake."));
    assert!(submit.head.contains("origin: https://studio.tripo3d.ai"));
    assert!(!seen
        .iter()
        .find(|s| s.path == "/model.glb")
        .unwrap()
        .head
        .to_ascii_lowercase()
        .contains("authorization"));
}

#[tokio::test]
async fn model_edits_use_gear_zero_remesh_and_texture_contracts() {
    let f = Fixture::new().await;
    f.login().await;
    let base = f.approve("a wooden bird").await;
    f.invoke("generation.submit", json!({"id":base}))
        .await
        .unwrap();
    f.invoke("jobs.refresh", json!({"id":base})).await.unwrap();

    let simplify = f
        .approve_request(json!({
            "tool":"simplify",
            "modelProject":"project-1",
            "faces":1500,
            "keepPrivate":true
        }))
        .await;
    f.invoke("generation.submit", json!({"id":simplify}))
        .await
        .unwrap();
    f.invoke("jobs.refresh", json!({"id":simplify}))
        .await
        .unwrap();
    let simplify_seen = f
        .cloud
        .seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/studio/operation/remesh")
        .cloned()
        .expect("remesh request");
    assert_eq!(
        simplify_seen.body,
        json!({
            "project_id":"project-1",
            "model_version":client::MODEL,
            "quad":false,
            "bake":true,
            "face_limit":1500,
            "part_name_list":[]
        })
    );

    let retexture = f
        .approve_request(json!({
            "tool":"retexture",
            "modelProject":"project-1",
            "faces":5000,
            "keepPrivate":true
        }))
        .await;
    f.invoke("generation.submit", json!({"id":retexture}))
        .await
        .unwrap();
    let texture_seen = f
        .cloud
        .seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/studio/operation/texture_model")
        .cloned()
        .expect("texture request");
    assert_eq!(
        texture_seen.body,
        json!({
            "project_id":"project-1",
            "model_version":client::MODEL,
            "texture_quality":"standard",
            "texture_alignment":"standard"
        })
    );
}

#[tokio::test]
async fn lost_submit_and_restart_never_replay_or_auto_adopt_external_history() {
    let mut f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    *f.cloud.mode.lock().unwrap() = "lost-submit".into();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap()["status"],
        "uncertain"
    );
    f.restart();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap()["status"],
        "uncertain"
    );
    let candidates = f.invoke("jobs.candidates", json!({"id":id})).await.unwrap();
    assert_eq!(candidates["candidates"].as_array().unwrap().len(), 1);
    assert_eq!(
        f.invoke("jobs.get", json!({"id":id})).await.unwrap()["operator"],
        Value::Null
    );
    let next = uuid::Uuid::new_v4().to_string();
    let q = f
        .invoke(REVIEW, json!({"id":next,"prompt":"another"}))
        .await
        .unwrap();
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_UNRESOLVED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn interrupted_export_retrieves_original_without_repeating_paid_operations() {
    let mut f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    *f.cloud.mode.lock().unwrap() = "lost-export".into();
    assert_eq!(
        f.invoke("jobs.refresh", json!({"id":id})).await.unwrap()["status"],
        "export_uncertain"
    );
    f.restart();
    assert_eq!(
        f.invoke("jobs.refresh", json!({"id":id})).await.unwrap()["status"],
        "export_uncertain"
    );
    assert_eq!(
        f.invoke("jobs.refresh", json!({"id":id,"original":true}))
            .await
            .unwrap()["status"],
        "completed"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
    assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn native_role_scope_account_and_approval_boundaries_are_not_frame_claims() {
    let mut f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.wire.agent = Some("chat-one".into());
    assert_eq!(
        f.invoke(REVIEW, json!({"id":uuid::Uuid::new_v4(),"prompt":"fake"}))
            .await
            .unwrap_err()
            .code,
        "OWNER_UI_REQUIRED"
    );
    assert_eq!(
        f.router
            .answer(
                &f.call("jobs.get", json!({"id":id}), "chat-two"),
                &f.wire,
                f.router.generation()
            )
            .await
            .unwrap_err()
            .code,
        "OWNER_UI_REQUIRED"
    );
    f.role.store(false, Ordering::SeqCst);
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "OWNER_UI_REQUIRED"
    );
    f.role.store(true, Ordering::SeqCst);
    f.router.on_disconnect("tripo-owner");
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_APPROVAL_EXPIRED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
    f.wire.agent = None;
    f.invoke(CANCEL, json!({"id":id})).await.unwrap();
    f.invoke("auth.logout", json!({})).await.unwrap();
    assert!(f.vault.0.lock().unwrap().is_none());
    assert_eq!(
        f.invoke("jobs.get", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_LOGIN_REQUIRED"
    );
}
#[tokio::test]
async fn account_change_and_physical_same_path_replacement_cannot_send_old_review() {
    let f = Fixture::new().await;
    f.login().await;
    let id = uuid::Uuid::new_v4().to_string();
    let q = f
        .invoke(REVIEW, json!({"id":id,"prompt":"a bird"}))
        .await
        .unwrap();
    f.invoke("auth.logout", json!({})).await.unwrap();
    *f.cloud.account.lock().unwrap() = "account-two".into();
    f.login().await;
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_REVIEW_EXPIRED"
    );
    let id = f.approve("a bird").await;
    let root = f.root.lock().unwrap().clone();
    std::fs::rename(&root, format!("{root}-old")).unwrap();
    std::fs::create_dir(&root).unwrap();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_JOB_UNKNOWN"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn late_login_after_logout_cannot_restore_a_session() {
    let f = Fixture::new().await;
    f.invoke(
        AUTH_START,
        json!({"email":"owner@example.test","confirmed":true}),
    )
    .await
    .unwrap();
    f.cloud.pause.store(true, Ordering::SeqCst);
    let call = f.call("auth.finish", json!({"code":"123456"}), "chat-one");
    let mut finish = Box::pin(f.router.answer(&call, &f.wire, f.router.generation()));
    tokio::select! {result=&mut finish=>panic!("unexpected {result:?}"),_=f.cloud.entered.notified()=>()}
    let logout = f.call("auth.logout", json!({}), "chat-one");
    let mut out = Box::pin(f.router.answer(&logout, &f.wire, f.router.generation()));
    tokio::select! {result=&mut out=>panic!("logout did not wait {result:?}"),_=tokio::task::yield_now()=>()}
    f.cloud.release.notify_one();
    assert_eq!(finish.await.unwrap_err().code, "TRIPO_ACCOUNT_CHANGED");
    out.await.unwrap();
    assert!(f.vault.0.lock().unwrap().is_none());
}
#[tokio::test]
async fn coin_exceptions_require_owner_receipt_for_exact_request_and_original_account() {
    let mut f = Fixture::new().await;
    f.login().await;
    let request = json!({"requestId":"coin_request_123456","operation":"tripo.text","prompt":"a bird","parameters":{},"expectedCoinCost":10,"expectedFunding":{"originalFinite":true},"expectedAccountId":"zero-account","environment":"http://127.0.0.1:8082"});
    let mut call = f.call("generation.submit", request.clone(), "chat-one");
    call.plugin_id = "cadre.gear-zero-assets".into();
    assert_eq!(
        f.router
            .coin_gate(
                &call,
                &f.wire,
                &request,
                "http://127.0.0.1:8082",
                "zero-account"
            )
            .await
            .err()
            .unwrap()
            .code,
        "TRIPO_FIRST"
    );
    let q=f.invoke(coins::QUOTE,json!({"request":request,"reason":"person_asked","detail":"owner explicitly selected coins"})).await.unwrap();
    let receipt = f
        .invoke(coins::CONFIRM, json!({"token":q["token"]}))
        .await
        .unwrap();
    let mut allowed = request.clone();
    allowed["tripoException"] = receipt["tripoException"].clone();
    f.router
        .coin_gate(
            &call,
            &f.wire,
            &allowed,
            "http://127.0.0.1:8082",
            "zero-account",
        )
        .await
        .unwrap()
        .check(&f.wire)
        .unwrap();
    let mut forged = allowed.clone();
    forged["prompt"] = json!("different");
    assert_eq!(
        f.router
            .coin_gate(
                &call,
                &f.wire,
                &forged,
                "http://127.0.0.1:8082",
                "zero-account"
            )
            .await
            .err()
            .unwrap()
            .code,
        "TRIPO_COIN_REVIEW_CHANGED"
    );
    f.wire.agent = Some("chat-one".into());
    assert_eq!(
        f.invoke(
            coins::QUOTE,
            json!({"request":request,"reason":"person_asked","detail":"forged"})
        )
        .await
        .unwrap_err()
        .code,
        "OWNER_UI_REQUIRED"
    );
    f.router.on_disconnect("tripo-owner");
    assert_eq!(
        f.router
            .coin_gate(
                &call,
                &f.wire,
                &allowed,
                "http://127.0.0.1:8082",
                "zero-account"
            )
            .await
            .err()
            .unwrap()
            .code,
        "TRIPO_COIN_REVIEW_EXPIRED"
    );
}
#[tokio::test]
async fn corrupt_native_journal_fails_closed_before_another_provider_submit() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    std::fs::write(f.state.join("tripo-membership/jobs.json"), b"{corrupt").unwrap();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_JOURNAL_INVALID"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
}
#[test]
fn fixed_cdn_policy_and_self_contained_glb_reject_external_data() {
    assert!(client::cdn("https://cdn.tripo3d.ai/model.glb"));
    assert!(client::cdn("https://a.b.tripo3d.com/model.glb"));
    for url in [
        "http://cdn.tripo3d.ai/a",
        "https://tripo3d.ai.evil.test/a",
        "https://user@tripo3d.ai/a",
        "https://tripo3d.ai:8443/a",
        "https://127.0.0.1/a",
    ] {
        assert!(!client::cdn(url), "{url}");
    }
    jobs::glb(&model()).unwrap();
    let mut broken = model();
    broken[8] = 0;
    assert!(jobs::glb(&broken).is_err());
}

#[tokio::test]
async fn concurrent_duplicate_dispatch_uses_one_durable_intent_and_one_provider_post() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    let (a, b) = tokio::join!(
        f.invoke("generation.submit", json!({"id":id})),
        f.invoke("generation.submit", json!({"id":id}))
    );
    for answer in [a.unwrap(), b.unwrap()] {
        assert!(["sending", "working"].contains(&answer["status"].as_str().unwrap()));
    }
    assert_eq!(
        f.invoke("jobs.get", json!({"id":id})).await.unwrap()["operator"],
        "model-1"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn unknown_profile_never_becomes_permission_to_spend_coins_and_zero_balance_does() {
    let f = Fixture::new().await;
    f.login().await;
    *f.cloud.mode.lock().unwrap() = "profile-fails".into();
    let ready = f.invoke("readiness", json!({})).await.unwrap();
    assert_eq!(ready["connected"], true);
    assert_eq!(ready["ready"], true);
    assert_eq!(ready["credits"], Value::Null);
    let request = json!({"requestId":"unknown_profile_1234","operation":"tripo.text","prompt":"a bird","parameters":{},"expectedCoinCost":10});
    let call = f.call("generation.submit", request.clone(), "chat-one");
    assert_eq!(
        f.router
            .coin_gate(&call, &f.wire, &request, "server", "account")
            .await
            .err()
            .unwrap()
            .code,
        "TRIPO_FIRST"
    );
    *f.cloud.mode.lock().unwrap() = "zero-credits".into();
    assert_eq!(
        f.invoke("readiness", json!({})).await.unwrap()["ready"],
        false
    );
    f.router
        .coin_gate(&call, &f.wire, &request, "server", "account")
        .await
        .unwrap()
        .check(&f.wire)
        .unwrap();
}
#[tokio::test]
async fn revoked_approval_and_private_plan_drift_do_not_make_a_public_request() {
    let f = Fixture::new().await;
    f.login().await;
    *f.cloud.plan.lock().unwrap() = "pro".into();
    let id = f.approve("private model").await;
    *f.cloud.plan.lock().unwrap() = "basic".into();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_PRIVACY_CHANGED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
    f.invoke(CANCEL, json!({"id":id})).await.unwrap();
    let id = f.approve("new explicitly public model").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    assert_eq!(
        f.cloud
            .seen
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.path.ends_with("text_to_model"))
            .unwrap()
            .body["visibility"],
        "public"
    );
    f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    let next = f.approve("another").await;
    f.router.set_enabled(false);
    f.router.set_enabled(true);
    assert_eq!(
        f.invoke("generation.submit", json!({"id":next}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_APPROVAL_EXPIRED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn manual_adoption_can_retrieve_selected_bytes_but_never_settles_ambiguous_charge() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    *f.cloud.mode.lock().unwrap() = "lost-submit".into();
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    let q = f
        .invoke(
            ADOPT_REVIEW,
            json!({"id":id,"operator":"model-1","project":"project-1"}),
        )
        .await
        .unwrap();
    assert_eq!(q["provenanceVerified"], false);
    f.invoke(ADOPT, json!({"id":id,"token":q["token"]}))
        .await
        .unwrap();
    let job = f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    assert_eq!(job["status"], "completed");
    assert_eq!(job["uncertainCharge"], true);
    let next = uuid::Uuid::new_v4().to_string();
    let q = f
        .invoke(REVIEW, json!({"id":next,"prompt":"another"}))
        .await
        .unwrap();
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_UNRESOLVED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
    let mut other = f
        .router
        .0
        .jobs
        .journal
        .get(
            &f.router
                .scope(&f.call("jobs.get", json!({}), "chat-one"), &f.wire)
                .await
                .unwrap(),
            "account-one",
            &id,
        )
        .unwrap();
    other.id = next;
    other.uncertain_charge = false;
    other.status = "failed".into();
    assert!(f.router.0.jobs.journal.begin(other).is_err());
}
#[tokio::test]
async fn normal_export_task_and_cache_hit_both_retrieve_once_and_reuse_verified_bytes() {
    for mode in ["export-task", "export-cache"] {
        let f = Fixture::new().await;
        f.login().await;
        *f.cloud.mode.lock().unwrap() = mode.into();
        let id = f.approve("a bird").await;
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap();
        assert_eq!(
            f.invoke("jobs.refresh", json!({"id":id})).await.unwrap()["status"],
            "completed"
        );
        let before = f.cloud.seen.lock().unwrap().len();
        f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
        f.invoke("jobs.read", json!({"id":id,"offset":0}))
            .await
            .unwrap();
        assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
        assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
        assert_eq!(
            f.cloud.seen.lock().unwrap()[before..]
                .iter()
                .filter(|s| !s.path.contains("profile/payment"))
                .count(),
            0
        );
    }
}
#[tokio::test]
async fn definite_refusal_and_unknown_provider_result_have_different_charge_recovery() {
    for (mode, status, uncertain) in [
        ("refused", "failed", false),
        ("unknown-submit", "uncertain", true),
    ] {
        let f = Fixture::new().await;
        f.login().await;
        let id = f.approve("a bird").await;
        *f.cloud.mode.lock().unwrap() = mode.into();
        let job = f
            .invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap();
        assert_eq!(job["status"], status);
        assert_eq!(job["uncertainCharge"], uncertain);
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap();
        assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
        let raw = json!({"requestId":"failed_route_12345","operation":"tripo.text","prompt":"a bird","parameters":{"face_limit":5000,"texture":true,"model_version":client::MODEL,"visibility":"public"},"expectedCoinCost":10,"expectedFunding":{"originalFinite":true},"expectedAccountId":"zero","environment":"local"});
        let exception=f.invoke(coins::QUOTE,json!({"request":raw,"reason":"tripo_failed","detail":"matching definite failure","failedJob":id})).await;
        assert_eq!(exception.is_ok(), !uncertain);
    }
}
#[tokio::test]
async fn approval_expiry_account_cache_custody_and_financial_source_are_native_boundaries() {
    let mut f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.router
        .0
        .approvals
        .lock()
        .unwrap()
        .get_mut(&id)
        .unwrap()
        .expires = Instant::now() - Duration::from_secs(1);
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_APPROVAL_EXPIRED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
    f.invoke(CANCEL, json!({"id":id})).await.unwrap();
    let id = f.approve("a bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    f.wire.agent = Some("chat-two".into());
    assert_eq!(
        f.invoke("jobs.read", json!({"id":id,"offset":0}))
            .await
            .unwrap_err()
            .code,
        "OWNER_UI_REQUIRED"
    );
    f.wire.agent = None;
    f.invoke("auth.logout", json!({})).await.unwrap();
    *f.cloud.account.lock().unwrap() = "account-two".into();
    f.login().await;
    assert_eq!(
        f.invoke("jobs.read", json!({"id":id,"offset":0}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_JOB_UNKNOWN"
    );
    assert!(f.invoke("jobs.list", json!({})).await.unwrap()["jobs"]
        .as_array()
        .unwrap()
        .is_empty());
    let request = json!({"requestId":"financial_source_123","operation":"tripo.text","prompt":"a bird","parameters":{},"expectedCoinCost":10,"expectedAccountId":"zero","environment":"local","expectedFunding":{"originalFinite":true}});
    let q = f
        .invoke(
            coins::QUOTE,
            json!({"request":request,"reason":"person_asked","detail":"owner picked coins"}),
        )
        .await
        .unwrap();
    let r = f
        .invoke(coins::CONFIRM, json!({"token":q["token"]}))
        .await
        .unwrap();
    let mut changed = request.clone();
    changed["tripoException"] = r["tripoException"].clone();
    changed["expectedFunding"] = json!({"automaticId":uuid::Uuid::new_v4()});
    assert_eq!(
        f.router
            .coin_gate(
                &f.call("generation.submit", changed.clone(), "chat-one"),
                &f.wire,
                &changed,
                "local",
                "zero"
            )
            .await
            .err()
            .unwrap()
            .code,
        "TRIPO_COIN_REVIEW_CHANGED"
    );
}

async fn coin_router(
    f: &Fixture,
) -> (
    crate::gear_zero_assets::Router,
    Arc<CoinCloud>,
    Arc<CoinWire>,
) {
    let cloud = Arc::new(CoinCloud::default());
    let client = crate::gear_zero_api::Client {
        state_dir: f.state.clone(),
        plugin_id: "cadre.gear-zero-assets",
        http: cloud.clone(),
        account_change_allowed: Arc::new(|_| Ok(())),
    };
    client
        .put_secret(
            "http://127.0.0.1:8082",
            "token",
            Some("gzdesktop_fake".into()),
        )
        .unwrap();
    let router = crate::gear_zero_assets::Router::new(
        f.router.0.authorizer.clone(),
        client,
        Arc::new(tokio::sync::Mutex::new(())),
    )
    .with_tripo(f.router.clone());
    router.set_enabled(true);
    let wire = Arc::new(CoinWire(Mutex::new(vec![])));
    assert_eq!(
        coin_service(&router, &wire, "view.open", json!({})).await["ok"],
        true
    );
    let q = coin_service(
        &router,
        &wire,
        "cadre-plugin-bridge.gearZero.allowance.quote",
        json!({"limit":30}),
    )
    .await;
    assert_eq!(q["ok"], true, "{q}");
    let confirmation = coin_service(
        &router,
        &wire,
        "cadre-plugin-bridge.gearZero.allowance.confirm",
        json!({"token":q["value"]["token"]}),
    )
    .await;
    assert_eq!(confirmation["ok"], true, "{confirmation}");
    (router, cloud, wire)
}
#[tokio::test]
async fn actual_gear_zero_service_enforces_own_credit_gate_before_reservation_and_paid_post() {
    let f = Fixture::new().await;
    f.login().await;
    let (router, cloud, wire) = coin_router(&f).await;
    let request = json!({"requestId":"integrated_request_1234","operation":"tripo.text","prompt":"a bird","parameters":{},"expectedCoinCost":10,"expectedFunding":{"originalFinite":true},"expectedAccountId":"zero-account","environment":"http://127.0.0.1:8082"});
    let denied = coin_service(&router, &wire, "generation.submit", request.clone()).await;
    assert_eq!(denied["error"]["code"], "TRIPO_FIRST");
    assert_eq!(cloud.posts.load(Ordering::SeqCst), 0);
    let allowance = coin_service(&router, &wire, "generation.allowance", json!({})).await;
    assert_eq!(allowance["value"]["allowance"]["held"], 0);
    let q=f.invoke(coins::QUOTE,json!({"request":request,"reason":"person_asked","detail":"owner explicitly selected coins"})).await.unwrap();
    let exception = f
        .invoke(coins::CONFIRM, json!({"token":q["token"]}))
        .await
        .unwrap();
    let mut allowed = request;
    allowed["tripoException"] = exception["tripoException"].clone();
    let sent = coin_service(&router, &wire, "generation.submit", allowed.clone()).await;
    assert_eq!(sent["ok"], true, "{sent}");
    assert_eq!(sent["value"]["request"]["jobId"], "genjob_actual");
    assert_eq!(cloud.posts.load(Ordering::SeqCst), 1);
    f.invoke("auth.logout", json!({})).await.unwrap();
    let again = coin_service(&router, &wire, "generation.submit", allowed).await;
    assert_eq!(again["ok"], true, "{again}");
    assert_eq!(again["value"]["retained"], true);
    assert_eq!(cloud.posts.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn actual_gear_zero_service_rechecks_tripo_account_after_slow_price_before_coin_reservation()
{
    let f = Fixture::new().await;
    f.login().await;
    let (router, cloud, wire) = coin_router(&f).await;
    let request = json!({"requestId":"delayed_request_1234","operation":"tripo.text","prompt":"a bird","parameters":{},"expectedCoinCost":10,"expectedFunding":{"originalFinite":true},"expectedAccountId":"zero-account","environment":"http://127.0.0.1:8082"});
    let q = f
        .invoke(
            coins::QUOTE,
            json!({"request":request,"reason":"person_asked","detail":"explicit owner route"}),
        )
        .await
        .unwrap();
    let exception = f
        .invoke(coins::CONFIRM, json!({"token":q["token"]}))
        .await
        .unwrap();
    let mut allowed = request;
    allowed["tripoException"] = exception["tripoException"].clone();
    cloud.pause.store(true, Ordering::SeqCst);
    let mut task = Box::pin(coin_service(&router, &wire, "generation.submit", allowed));
    tokio::select! {answer=&mut task=>panic!("unexpected {answer}"),_=cloud.entered.notified()=>()}
    f.invoke("auth.logout", json!({})).await.unwrap();
    cloud.release.notify_one();
    let denied = task.await;
    assert_eq!(denied["error"]["code"], "TRIPO_COIN_REVIEW_CHANGED");
    assert_eq!(cloud.posts.load(Ordering::SeqCst), 0);
    let state = coin_service(&router, &wire, "generation.allowance", json!({})).await;
    assert_eq!(state["value"]["allowance"]["held"], 0);
}

#[tokio::test]
async fn independent_native_routers_hold_one_operation_lease_through_export() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    let second = make_router(
        &f.root,
        &f.state,
        &f.role,
        f.vault.clone(),
        f.cloud.clone(),
        &f.origin,
        f.http.clone(),
    );
    *f.cloud.mode.lock().unwrap() = "pause-progress".into();
    let mut first = Box::pin(f.invoke("jobs.refresh", json!({"id":id})));
    tokio::select! { answer=&mut first=>panic!("unexpected {answer:?}"), _=f.cloud.entered.notified()=>() }
    assert_eq!(
        second
            .answer(
                &f.call("jobs.refresh", json!({"id":id}), "chat-one"),
                &f.wire,
                second.generation()
            )
            .await
            .unwrap_err()
            .code,
        "TRIPO_BUSY"
    );
    f.cloud.mode.lock().unwrap().clear();
    f.cloud.release.notify_one();
    assert_eq!(first.await.unwrap()["status"], "completed");
    assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn fresh_zero_balance_and_private_review_drift_refuse_before_sending_intent() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    *f.cloud.mode.lock().unwrap() = "zero-credits".into();
    assert_eq!(
        f.invoke("generation.submit", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_CREDITS"
    );
    assert_eq!(
        f.invoke("jobs.get", json!({"id":id})).await.unwrap()["status"],
        "approved"
    );
    f.cloud.mode.lock().unwrap().clear();
    f.invoke(CANCEL, json!({"id":id})).await.unwrap();
    *f.cloud.plan.lock().unwrap() = "pro".into();
    let q = f
        .invoke(
            REVIEW,
            json!({"id":uuid::Uuid::new_v4(),"prompt":"private bird","keepPrivate":true}),
        )
        .await
        .unwrap();
    *f.cloud.plan.lock().unwrap() = "basic".into();
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_PRIVACY_CHANGED"
    );
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn export_charge_ambiguity_stays_blocking_after_explicit_original_retrieval() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    *f.cloud.mode.lock().unwrap() = "lost-export".into();
    let uncertain = f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    assert_eq!(uncertain["uncertainExportCharge"], true);
    let original = f
        .invoke("jobs.refresh", json!({"id":id,"original":true}))
        .await
        .unwrap();
    assert_eq!(original["status"], "completed");
    assert_eq!(original["uncertainExportCharge"], true);
    assert_eq!(original["original"], true);
    let q = f
        .invoke(
            REVIEW,
            json!({"id":uuid::Uuid::new_v4(),"prompt":"another bird"}),
        )
        .await
        .unwrap();
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_UNRESOLVED"
    );
    assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn lost_cache_hit_download_requires_explicit_original_without_export_replay() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("a bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    *f.cloud.mode.lock().unwrap() = "cache-download-fails".into();
    assert_eq!(
        f.invoke("jobs.refresh", json!({"id":id}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_DOWNLOAD"
    );
    f.cloud.mode.lock().unwrap().clear();
    let interrupted = f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    assert_eq!(interrupted["status"], "export_uncertain");
    assert_eq!(interrupted["uncertainExportCharge"], false);
    assert!(!f
        .cloud
        .seen
        .lock()
        .unwrap()
        .iter()
        .any(|s| s.path.ends_with("download_with_name")));
    assert_eq!(
        f.invoke("jobs.refresh", json!({"id":id,"original":true}))
            .await
            .unwrap()["status"],
        "completed"
    );
    assert_eq!(f.cloud.exports.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn coin_exception_requires_exactly_one_concrete_financial_source() {
    let f = Fixture::new().await;
    f.login().await;
    for funding in [
        Value::Null,
        json!({}),
        json!({"originalFinite":true,"messageId":uuid::Uuid::new_v4()}),
        json!({"automaticId":"invalid"}),
    ] {
        let request = json!({"requestId":"source_required_1234","operation":"tripo.text","prompt":"bird","parameters":{},"expectedCoinCost":10,"expectedAccountId":"zero-account","environment":"http://127.0.0.1:8082","expectedFunding":funding});
        assert_eq!(f.invoke(coins::QUOTE,json!({"request":request,"reason":"person_asked","detail":"explicit owner selection"})).await.unwrap_err().code,"TRIPO_FUNDING_REQUIRED");
    }
}

#[test]
fn glb_rejects_nested_extension_external_dependencies() {
    let mut doc=serde_json::to_vec(&json!({"asset":{"version":"2.0"},"extensions":{"nested":{"items":[{"textureUrl":"https://untrusted.invalid/image.png"}]}}})).unwrap();
    while !doc.len().is_multiple_of(4) {
        doc.push(b' ');
    }
    let mut bytes = Vec::new();
    for word in [
        0x46546c67u32,
        2,
        (20 + doc.len()) as u32,
        doc.len() as u32,
        0x4e4f534a,
    ] {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    bytes.extend_from_slice(&doc);
    assert_eq!(jobs::glb(&bytes).unwrap_err().code, "TRIPO_MODEL_INVALID");
}

#[tokio::test]
async fn delayed_history_cannot_preserve_private_membership_or_positive_balance() {
    for zero in [false, true] {
        let f = Fixture::new().await;
        f.login().await;
        *f.cloud.plan.lock().unwrap() = "pro".into();
        let id = f.approve("private bird").await;
        *f.cloud.mode.lock().unwrap() = "pause-history".into();
        let mut submit = Box::pin(f.invoke("generation.submit", json!({"id":id})));
        tokio::select! {answer=&mut submit=>panic!("unexpected {answer:?}"),_=f.cloud.entered.notified()=>()}
        if zero {
            *f.cloud.mode.lock().unwrap() = "zero-credits".into();
        } else {
            f.cloud.mode.lock().unwrap().clear();
            *f.cloud.plan.lock().unwrap() = "basic".into();
        }
        f.cloud.release.notify_one();
        assert_eq!(
            submit.await.unwrap_err().code,
            if zero {
                "TRIPO_CREDITS"
            } else {
                "TRIPO_PRIVACY_CHANGED"
            }
        );
        assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
        assert_eq!(
            f.invoke("jobs.get", json!({"id":id})).await.unwrap()["status"],
            "approved"
        );
    }
}
#[tokio::test]
async fn legacy_ambiguous_export_receipt_stays_blocking_after_original_recovery() {
    let mut f = Fixture::new().await;
    f.login().await;
    let id = f.approve("bird").await;
    f.invoke("generation.submit", json!({"id":id}))
        .await
        .unwrap();
    *f.cloud.mode.lock().unwrap() = "lost-export".into();
    f.invoke("jobs.refresh", json!({"id":id})).await.unwrap();
    let path = f.state.join("tripo-membership/jobs.json");
    let mut raw: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    raw["jobs"][0]
        .as_object_mut()
        .unwrap()
        .remove("uncertainExportCharge");
    std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
    f.restart();
    let recovered = f
        .invoke("jobs.refresh", json!({"id":id,"original":true}))
        .await
        .unwrap();
    assert_eq!(recovered["status"], "completed");
    assert_eq!(recovered["uncertainExportCharge"], true);
    let q = f
        .invoke(
            REVIEW,
            json!({"id":uuid::Uuid::new_v4(),"prompt":"another"}),
        )
        .await
        .unwrap();
    assert_eq!(
        f.invoke(AUTHORIZE, json!({"token":q["token"]}))
            .await
            .unwrap_err()
            .code,
        "TRIPO_UNRESOLVED"
    );
}

#[tokio::test]
async fn queue_admission_uses_restored_current_credits_instead_of_old_zero_snapshot() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("bird").await;
    let mut stale = f.router.0.auth.account().await.unwrap();
    stale.credits = Some(0);
    let scope = f
        .router
        .scope(&f.call("generation.submit", json!({}), "chat-one"), &f.wire)
        .await
        .unwrap();
    let job = f.router.0.jobs.journal.get(&scope, &stale.id, &id).unwrap();
    let answer = f
        .router
        .0
        .jobs
        .submit(&f.router.0.auth, &stale, job, || Ok(()))
        .await
        .unwrap();
    assert_eq!(answer["status"], "working");
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn brief_journal_lock_contention_waits_without_replaying_provider_work() {
    let f = Fixture::new().await;
    f.login().await;
    let id = f.approve("bird").await;
    let scope = f
        .router
        .scope(&f.call("jobs.get", json!({}), "chat-one"), &f.wire)
        .await
        .unwrap();
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(f.state.join("tripo-membership/.lock"))
        .unwrap();
    lock.try_lock().unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(20));
        drop(lock);
    });
    assert_eq!(
        f.router
            .0
            .jobs
            .journal
            .get(&scope, "account-one", &id)
            .unwrap()
            .status,
        "approved"
    );
    release.join().unwrap();
    assert_eq!(f.cloud.sends.load(Ordering::SeqCst), 0);
}
