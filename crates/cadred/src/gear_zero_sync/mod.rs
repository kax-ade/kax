//! Local-owner Gear Zero publishing. Secrets and file bytes stay in the daemon.
mod download;
#[cfg(test)]
mod download_tests;
mod presentation;
mod progress;
#[cfg(test)]
mod progress_tests;
mod project;
mod push;
#[cfg(test)]
mod push_tests;
#[cfg(test)]
mod tests;
mod workflow;

use crate::asset_studio::StudioAuthorizer;
use cadre_archive::{HttpRequest, HttpTransport};
use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, Role};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
pub type Error = crate::asset_studio::StudioError;
pub type Result<T> = std::result::Result<T, Error>;
pub const PLUGIN_ID: &str = "gear-zero-sync";
pub const METHODS: &[&str] = &[
    "status",
    "games.list",
    "presentation.localize",
    "auth.start",
    "auth.poll",
    "auth.logout",
    "project.inspect",
    "project.directories",
    "project.configure",
    "project.unbind",
    "task.start",
    "task.poll",
    "task.cancel",
    "conflict.read",
    "conflict.resolve",
    "recover",
    "publish",
    "open.room",
    "open.play",
];
pub fn fail(code: &str, message: &str) -> Error {
    Error::new(code, message)
}
fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && v.len() <= 4096)
        .ok_or_else(|| fail("INVALID_PARAMS", "请求参数无效。"))
}
pub fn save<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    std::fs::create_dir_all(path.parent().unwrap()).map_err(project::io)?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let data = serde_json::to_vec(value).map_err(|_| fail("STATE_WRITE", "无法保存同步状态。"))?;
    std::fs::write(&temp, data).map_err(project::io)?;
    std::fs::rename(temp, path).map_err(project::io)
}
pub fn load<T: DeserializeOwned>(path: &Path) -> Result<T> {
    serde_json::from_slice(&std::fs::read(path).map_err(project::io)?)
        .map_err(|_| fail("STATE_READ", "同步状态损坏；原项目未更改。"))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub project_id: String,
    pub build: project::Build,
    pub title: String,
    #[serde(default)]
    pub title_hint: String,
    #[serde(default)]
    pub presentation: Option<presentation::Presentation>,
    pub configured: bool,
    pub server: String,
    pub account_id: Option<String>,
    pub binding: Option<Value>,
    pub head: Option<String>,
    pub phase: String,
    pub error: Option<String>,
    pub log: Vec<String>,
    pub operation: Option<String>,
    pub action: String,
    pub server_job: Option<String>,
    pub cloud_head: Option<String>,
    #[serde(default)]
    pub observed_head: Option<String>,
    pub conflicts: Vec<String>,
    #[serde(default)]
    pub base_snapshot: Option<String>,
    #[serde(default)]
    pub source_paths: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub progress: Option<progress::CloudProgress>,
    #[serde(default)]
    pub upload_progress: Option<progress::FileProgress>,
    #[serde(default)]
    pub upload_updated_at: Option<u64>,
    #[serde(default)]
    pub server_status: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<u64>,
    #[serde(default)]
    pub phase_started_at: Option<u64>,
    #[serde(default)]
    pub connection_error: Option<String>,
    #[serde(default)]
    pub query_failures: usize,
    #[serde(default)]
    pub next_query_at: Option<u64>,
    #[serde(default)]
    pub local_apply_status: Option<String>,
    #[serde(default)]
    pub recovery_required: bool,
    #[serde(default)]
    pub last_push: Option<Value>,
    #[serde(default)]
    pub legacy_operation: Option<String>,
}
impl State {
    fn new(root: &Path, server: String) -> Self {
        let kind = if root.join("project.godot").is_file() {
            "godot"
        } else if root.join("pnpm-lock.yaml").is_file() {
            "pnpm"
        } else if root.join("package.json").is_file() {
            "npm"
        } else {
            "static"
        };
        let presentation = presentation::detect(root);
        Self {
            project_id: uuid::Uuid::new_v4().simple().to_string(),
            build: project::Build {
                kind: kind.into(),
                output_dir: if kind == "static" {
                    "."
                } else if kind == "godot" {
                    "build"
                } else {
                    "dist"
                }
                .into(),
            },
            title: presentation.title.clone(),
            title_hint: root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .chars()
                .take(40)
                .collect(),
            presentation: Some(presentation),
            configured: false,
            server,
            account_id: None,
            binding: None,
            head: None,
            phase: "idle".into(),
            error: None,
            log: vec![],
            operation: None,
            action: "upload".into(),
            server_job: None,
            cloud_head: None,
            observed_head: None,
            conflicts: vec![],
            base_snapshot: None,
            source_paths: Default::default(),
            progress: None,
            upload_progress: None,
            upload_updated_at: None,
            server_status: None,
            last_checked_at: None,
            phase_started_at: None,
            connection_error: None,
            query_failures: 0,
            next_query_at: None,
            local_apply_status: None,
            recovery_required: false,
            last_push: None,
            legacy_operation: None,
        }
    }
}

#[derive(Clone)]
pub struct Router(Arc<Inner>);
struct Inner {
    authorizer: StudioAuthorizer,
    state_dir: PathBuf,
    enabled: AtomicBool,
    generation: AtomicU64,
    tasks: Mutex<HashMap<PathBuf, (String, tokio::task::AbortHandle)>>,
    auth_lock: tokio::sync::Mutex<()>,
    locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    http: Arc<dyn HttpTransport>,
}

impl Router {
    fn check_generation(&self, generation: u64) -> Result<()> {
        if !self.0.enabled.load(Ordering::SeqCst)
            || self.0.generation.load(Ordering::SeqCst) != generation
        {
            return Err(fail("PLUGIN_DISABLED", "插件已停用。"));
        }
        Ok(())
    }
    pub fn new(authorizer: StudioAuthorizer, state_dir: PathBuf) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            state_dir,
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            tasks: Mutex::new(HashMap::new()),
            auth_lock: tokio::sync::Mutex::new(()),
            locks: Mutex::new(HashMap::new()),
            http: Arc::new(crate::http::DaemonHttpTransport::default()),
        }))
    }
    fn lock(&self, path: &Path) -> Arc<tokio::sync::Mutex<()>> {
        self.0
            .locks
            .lock()
            .unwrap()
            .entry(path.to_owned())
            .or_default()
            .clone()
    }
    fn server(&self) -> Result<String> {
        let config = crate::paths::read_plugin_config(&self.0.state_dir, PLUGIN_ID);
        let server = config
            .get("server")
            .and_then(Value::as_str)
            .unwrap_or("https://zero-staging.alayalab.ai")
            .trim_end_matches('/');
        if !matches!(
            server,
            "https://zero-staging.alayalab.ai"
                | "https://zero.alayalab.ai"
                | "http://127.0.0.1:8082"
        ) {
            return Err(fail(
                "SERVER_INVALID",
                "请选择 Staging、Production 或本地测试环境。",
            ));
        }
        Ok(server.into())
    }
    fn secret_key(server: &str, kind: &str) -> String {
        format!("{kind}-{}", project::digest(server.as_bytes()))
    }
    fn secret(&self, server: &str, kind: &str) -> Option<String> {
        crate::paths::plugin_secret(
            &self.0.state_dir,
            PLUGIN_ID,
            &Self::secret_key(server, kind),
        )
    }
    fn put_secret(&self, server: &str, kind: &str, value: Option<String>) -> Result<()> {
        crate::paths::write_plugin_secrets(
            &self.0.state_dir,
            PLUGIN_ID,
            &BTreeMap::from([(Self::secret_key(server, kind), value)]),
        )
        .map_err(project::io)
    }
    async fn bytes(
        &self,
        server: &str,
        method: &'static str,
        path: &str,
        body: Option<Vec<u8>>,
        json_body: bool,
        auth: bool,
    ) -> Result<Vec<u8>> {
        let mut headers = vec![(
            "content-type".into(),
            if json_body {
                "application/json"
            } else {
                "application/octet-stream"
            }
            .into(),
        )];
        if auth {
            headers.push((
                "authorization".into(),
                format!(
                    "Bearer {}",
                    self.secret(server, "token")
                        .ok_or_else(|| fail("LOGIN_REQUIRED", "请先连接 Gear Zero。"))?
                ),
            ));
        }
        let response = self
            .0
            .http
            .send(HttpRequest {
                method,
                url: format!("{server}/api/desktop{path}"),
                headers,
                body,
            })
            .await
            .map_err(|_| {
                fail(
                    "NETWORK",
                    "无法连接 Gear Zero；可以重试，已上传的版本不会重复创建。",
                )
            })?;
        if !response.ok() {
            if path == "/me" && matches!(response.status, 401 | 403) {
                return Err(fail("LOGIN_REQUIRED", "登录已失效，请重新连接 Gear Zero。"));
            }
            let value: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
            if response.status == 429 || response.status >= 500 {
                return Err(fail(
                    "NETWORK",
                    value["error"]["message"]
                        .as_str()
                        .unwrap_or("云端暂时无法响应，请稍后重试。"),
                ));
            }
            if method == "GET"
                && path.contains("/source?commitId=")
                && matches!(response.status, 404 | 410)
            {
                return Err(fail("SOURCE_UNAVAILABLE", "旧任务的源码快照已不可用。"));
            }
            if path == "/presentation/localize" && response.status == 404 {
                return Err(fail(
                    "SERVER_UPDATE_REQUIRED",
                    "当前 Gear Zero 环境尚未支持名称生成，请更新服务端后重试。",
                ));
            }
            if path == "/games" && response.status == 404 {
                return Err(fail(
                    "SERVER_UPDATE_REQUIRED",
                    "当前 Gear Zero 环境尚未支持游戏列表，请更新服务端后重试。",
                ));
            }
            if value["error"]["code"] == "source_changed" {
                return Err(fail("source_changed", "云端有新修改，请先同步。"));
            }
            return Err(fail(
                value["error"]["code"].as_str().unwrap_or("GEAR_ZERO_ERROR"),
                value["error"]["message"]
                    .as_str()
                    .unwrap_or("Gear Zero 请求失败。"),
            ));
        }
        Ok(response.body)
    }
    async fn api(
        &self,
        server: &str,
        method: &'static str,
        path: &str,
        body: Option<Value>,
        auth: bool,
    ) -> Result<Value> {
        let bytes = self
            .bytes(
                server,
                method,
                path,
                body.map(|v| serde_json::to_vec(&v).unwrap()),
                true,
                auth,
            )
            .await?;
        serde_json::from_slice(&bytes)
            .map_err(|_| fail("SERVER_RESPONSE", "Gear Zero 返回了无效响应。"))
    }
    fn active(&self, dir: &Path) -> bool {
        self.0
            .tasks
            .lock()
            .unwrap()
            .get(dir)
            .is_some_and(|(_, t)| !t.is_finished())
    }
    fn changing_account(&self) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self
            .0
            .auth_lock
            .try_lock()
            .map_err(|_| fail("TASK_ACTIVE", "同步任务正在启动，请稍后重试。"))?;
        if self
            .0
            .tasks
            .lock()
            .unwrap()
            .values()
            .any(|(_, h)| !h.is_finished())
        {
            return Err(fail("TASK_ACTIVE", "请先停止同步任务，再切换账号。"));
        }
        Ok(guard)
    }
    fn dir(&self, root: &Path, server: &str) -> PathBuf {
        self.0.state_dir.join(PLUGIN_ID).join(project::digest(
            format!("{server}\n{}", root.display()).as_bytes(),
        ))
    }
    fn state(&self, root: &Path, dir: &Path, server: &str) -> Result<State> {
        let path = dir.join("state.json");
        if path.exists() {
            let mut state: State = load(&path)?;
            if state.last_push.is_none()
                && state.action == "upload"
                && (state.phase == "ready" || state.server_status.as_deref() == Some("ready"))
            {
                if let Some(binding) = &state.binding {
                    if binding["head"].is_string() {
                        state.last_push = Some(json!({"head":binding["head"],"completedAt":0}));
                    }
                }
            }
            if state.action == "upload"
                && (state.phase == "ready" || state.server_status.as_deref() == Some("ready"))
                && state.last_push.is_some()
                && (state.binding.as_ref().and_then(|b| b["head"].as_str())
                    != state.head.as_deref()
                    || !dir
                        .join(state.base_snapshot.as_deref().unwrap_or("base"))
                        .is_dir())
            {
                state.legacy_operation = state.operation.clone();
            }
            Ok(state)
        } else {
            let state = State::new(root, server.into());
            save(&path, &state)?;
            Ok(state)
        }
    }
    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
    ) -> Result<Value> {
        if !self.0.enabled.load(Ordering::SeqCst)
            || self.0.generation.load(Ordering::SeqCst) != generation
        {
            return Err(fail("PLUGIN_DISABLED", "插件已停用。"));
        }
        if is_relay_connection(ctx.connection_id()) || !cfg!(target_os = "macos") {
            return Err(fail(
                "LOCAL_MAC_REQUIRED",
                "首版仅支持本机 macOS 桌面连接。",
            ));
        }
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "gear-zero-sync.editor" | "gear-zero-sync.service"
            )
            || !METHODS.contains(&call.method.as_str())
        {
            return Err(fail("UNKNOWN_METHOD", "未知插件操作。"));
        }
        let workspace = self
            .0
            .authorizer
            .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
            .await?;
        self.check_generation(generation)?;
        if workspace.role != Role::Owner {
            return Err(fail("OWNER_REQUIRED", "只有本机 owner 可以同步项目。"));
        }
        let params = call.params.clone().unwrap_or_else(|| json!({}));
        let server = self.server()?;
        match call.method.as_str() {
            "presentation.localize" => {
                return self
                    .localize_presentation(&server, &params, generation)
                    .await
            }
            "status" => {
                let account = if self.secret(&server, "token").is_some() {
                    match self.api(&server, "GET", "/me", None, true).await {
                        Ok(account) => account,
                        Err(error) if error.code == "LOGIN_REQUIRED" => Value::Null,
                        Err(error) => {
                            return Ok(
                                json!({"server":server,"checkError":error.message,"selectedProject":self.selected_project(Path::new(&workspace.root), &server)}),
                            )
                        }
                    }
                } else {
                    Value::Null
                };
                return Ok(
                    json!({"server":server,"connected":!account.is_null(),"name":account["name"],"accountId":account["id"],"sourcePush":account["capabilities"]["sourcePush"],"selectedProject":self.selected_project(Path::new(&workspace.root), &server)}),
                );
            }
            "games.list" => {
                let games = self.api(&server, "GET", "/games", None, true).await?;
                self.check_generation(generation)?;
                return Ok(
                    json!({"server":server,"accountId":games["accountId"],"items":games["items"]}),
                );
            }
            "auth.start" => {
                let verifier = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );
                let result=self.api(&server,"POST","/devices",Some(json!({"name":"Gear Cadre on Mac","challenge":project::digest(verifier.as_bytes())})),false).await?;
                self.check_generation(generation)?;
                self.put_secret(
                    &server,
                    "device",
                    Some(
                        json!({"deviceCode":result["deviceCode"],"verifier":verifier}).to_string(),
                    ),
                )?;
                open(&format!("{server}/desktop/connect"))?;
                return Ok(json!({"userCode":result["userCode"],"expiresIn":result["expiresIn"]}));
            }
            "auth.poll" => {
                let pending = self
                    .secret(&server, "device")
                    .ok_or_else(|| fail("LOGIN_REQUIRED", "请重新开始连接。"))?;
                let result = self
                    .api(
                        &server,
                        "POST",
                        "/devices/poll",
                        Some(
                            serde_json::from_str(&pending)
                                .map_err(|_| fail("LOGIN_REQUIRED", "请重新开始连接。"))?,
                        ),
                        false,
                    )
                    .await?;
                self.check_generation(generation)?;
                if result["status"] == "approved" {
                    let _auth = self.changing_account()?;
                    self.put_secret(&server, "token", Some(text(&result, "token")?.into()))?;
                    self.put_secret(&server, "device", None)?;
                    return self.api(&server, "GET", "/me", None, true).await;
                }
                return Ok(json!({"status":"pending"}));
            }
            "auth.logout" => {
                let _auth = self.changing_account()?;
                self.api(&server, "DELETE", "/me", None, true).await?;
                self.put_secret(&server, "token", None)?;
                return Ok(json!({"connected":false}));
            }
            _ => {}
        }
        if call.method == "project.directories" {
            let path = text(&params, "path")?;
            let mut directories = project::directories(Path::new(&workspace.root), path)?;
            let truncated = directories.len() > 1000;
            directories.truncate(1000);
            return Ok(json!({"path":path,"directories":directories,"truncated":truncated}));
        }
        if call.method == "task.start" && params["action"] == "download" {
            return self
                .start_download(Path::new(&workspace.root), &server, &params, generation)
                .await;
        }
        let relative = params.get("project").and_then(Value::as_str).unwrap_or(".");
        let root = project::contained(Path::new(&workspace.root), relative)?;
        if !root.is_dir() {
            return Err(fail("INVALID_PATH", "请选择项目目录。"));
        }
        let dir = self.dir(&root, &server);
        if call.method == "task.poll" {
            let mut state = self.state(&root, &dir, &server)?;
            if !self.active(&dir) && state.server_job.is_some() {
                let lock = self.lock(&dir);
                if let Ok(_guard) = lock.try_lock() {
                    state = self.state(&root, &dir, &server)?;
                    if !self.active(&dir) && state.server_job.is_some() {
                        self.poll_import(&dir, &mut state).await?;
                        if state.action == "push" && state.server_status.as_deref() == Some("ready")
                        {
                            // Restart recovery only stores the already frozen
                            // baseline; source pushes never write user files.
                            if let Some(receipt) = push::confirmed_receipt(&state).cloned() {
                                if let Err(error) = operation_dir(&dir, &state).and_then(|op| {
                                    push::finish_push(&dir, &op, &mut state, &receipt)
                                }) {
                                    state.error = Some(error.message);
                                    state.phase = "interrupted".into();
                                    save(&dir.join("state.json"), &state)?;
                                }
                            }
                        }
                    }
                };
            }
            state.recovery_required = state.operation.is_some()
                && operation_dir(&dir, &state)?.join("apply.json").exists();
            return Ok(json!({"state":state,"active":self.active(&dir)}));
        }
        if call.method == "task.cancel" {
            let state = self.cancel_sync_task(&root, &dir, &server).await?;
            return Ok(json!({"state":state}));
        }
        if self.active(&dir) {
            return Err(fail("TASK_ACTIVE", "当前项目已有同步任务。"));
        }
        let lock = self.lock(&dir);
        let _guard = lock.lock().await;
        self.check_generation(generation)?;
        if self.active(&dir) {
            return Err(fail("TASK_ACTIVE", "当前项目已有同步任务。"));
        }
        let mut state = self.state(&root, &dir, &server)?;
        if call.method == "project.inspect" {
            if state.binding.is_some() {
                let account = self.api(&server, "GET", "/me", None, true).await?;
                if state
                    .account_id
                    .as_deref()
                    .is_some_and(|id| Some(id) != account["id"].as_str())
                {
                    return Err(fail(
                        "ACCOUNT_CHANGED",
                        "此项目绑定另一账号，请切回账号或解除绑定。",
                    ));
                }
            }
            if state.presentation.is_none()
                && state.server_job.is_none()
                && matches!(state.phase.as_str(), "idle" | "ready" | "cancelled")
            {
                state.presentation = Some(presentation::detect(&root));
                state.title = state.presentation.as_ref().unwrap().title.clone();
                state.configured = false;
                save(&dir.join("state.json"), &state)?;
            }
            let files = project::scan(&root, &state.build, false, &state.source_paths)?;
            let base = dir.join(state.base_snapshot.as_deref().unwrap_or("base"));
            let previous = if base.exists() {
                project::scan(&base, &state.build, false, &state.source_paths)?
            } else {
                vec![]
            };
            let changed = files.iter().filter(|f| !previous.contains(f)).count()
                + previous
                    .iter()
                    .filter(|f| !files.iter().any(|n| n.path == f.path))
                    .count();
            let cloud = if let Some(binding) = &state.binding {
                self.api(
                    &server,
                    "GET",
                    &format!("/games/{}", text(binding, "gameId")?),
                    None,
                    true,
                )
                .await?
            } else {
                Value::Null
            };
            if let Some(binding) = state.binding.as_mut() {
                if cloud["title"].is_string() && binding["title"] != cloud["title"] {
                    binding["title"] = cloud["title"].clone();
                    save(&dir.join("state.json"), &state)?;
                }
            }
            state.observed_head = cloud["head"].as_str().map(str::to_owned);
            save(&dir.join("state.json"), &state)?;
            save(
                &self
                    .dir(Path::new(&workspace.root), &server)
                    .join("selected-project.json"),
                &relative,
            )?;
            return Ok(
                json!({"state":state,"files":files,"localChanges":changed,"cloudChanged":cloud["head"].as_str()!=state.head.as_deref(),"cloudBusy":cloud["busy"]}),
            );
        }
        if matches!(call.method.as_str(), "project.configure" | "project.unbind")
            && state.operation.is_some()
            && operation_dir(&dir, &state)?.join("apply.json").exists()
        {
            return Err(fail("RECOVERY_REQUIRED", "请先恢复上次未完成的本地写回。"));
        }
        if call.method == "project.configure" {
            if state.action == "download" && state.head.is_none() {
                return Err(fail("DOWNLOAD_PENDING", "请先完成下载，再确认构建配置。"));
            }
            if state.server_job.is_some()
                && !matches!(
                    state.server_status.as_deref(),
                    Some("failed" | "cancelled" | "ready")
                )
            {
                return Err(fail("TASK_PENDING", "请先完成或取消上次上传。"));
            }
            if !params["build"].is_null() {
                state.build = serde_json::from_value(params["build"].clone())
                    .map_err(|_| fail("BUILD_CONFIG", "构建配置无效。"))?;
            }
            project::check_build(&state.build)?;
            state.title = text(&params, "title")?.chars().take(40).collect();
            if !params["presentation"].is_null() {
                let mut value: presentation::Presentation =
                    serde_json::from_value(params["presentation"].clone())
                        .map_err(|_| fail("PRESENTATION", "游戏介绍配置无效。"))?;
                value.validate()?;
                state.title = value.title.clone();
                state.presentation = Some(value);
            } else {
                state.presentation = None;
            }
            state.configured = true;
            save(&dir.join("state.json"), &state)?;
            return Ok(
                json!({"state":state,"files":project::scan(&root,&state.build,false, &state.source_paths)?}),
            );
        }
        if call.method == "project.unbind" {
            if state.server_job.is_some()
                && !matches!(
                    state.server_status.as_deref(),
                    Some("failed" | "cancelled" | "ready")
                )
            {
                return Err(fail("TASK_PENDING", "请先完成或取消上次上传。"));
            }
            state = State::new(&root, server);
            save(&dir.join("state.json"), &state)?;
            return Ok(json!({"state":state}));
        }
        if call.method == "recover" {
            let op = operation_dir(&dir, &state)?;
            project::recover(&root, &op.join("local"), &op)?;
            state.recovery_required = false;
            state.local_apply_status = (state.action == "upload"
                && state.server_status.as_deref() == Some("ready"))
            .then(|| "pending".into());
            state.error = None;
            save(&dir.join("state.json"), &state)?;
            return Ok(json!({"recovered":true,"state":state}));
        }
        if matches!(call.method.as_str(), "conflict.read" | "conflict.resolve") {
            let path = text(&params, "path")?;
            project::safe(path)?;
            if !state.conflicts.iter().any(|p| p == path) {
                return Err(fail("CONFLICT_NOT_FOUND", "此文件没有待解决冲突。"));
            }
            let op = operation_dir(&dir, &state)?;
            if call.method == "conflict.read" {
                let value = |name: &str| {
                    let data = std::fs::read(op.join(name).join(path)).ok();
                    data.and_then(|d| {
                        if d.len() <= 1024 * 1024 && !d.contains(&0) {
                            String::from_utf8(d).ok()
                        } else {
                            None
                        }
                    })
                };
                return Ok(
                    json!({"local":value("local"),"cloud":value("cloud"),"merged":value("merged"),"resolved":value("resolved"),"hasResolution":op.join("resolved").is_dir()}),
                );
            }
            let target = op.join("merged").join(path);
            let choice = text(&params, "choice")?;
            if matches!(choice, "local" | "cloud" | "resolved") {
                if choice == "resolved" && !op.join("resolved").is_dir() {
                    return Err(fail("CONFLICT_CHOICE", "没有上次合并结果。"));
                }
                project::choose_tree(
                    &op.join("merged"),
                    &op.join(choice),
                    path,
                    &state.build,
                    &state.source_paths,
                )?;
                state
                    .conflicts
                    .retain(|p| p != path && !p.starts_with(&format!("{path}/")));
                save(&dir.join("state.json"), &state)?;
                return Ok(json!({"state":state}));
            }
            let content = match text(&params, "choice")? {
                "delete" => None,
                "manual" => Some(
                    params["content"]
                        .as_str()
                        .filter(|s| s.len() <= 1024 * 1024)
                        .ok_or_else(|| fail("CONFLICT_TEXT", "手动内容限制为 1 MiB 文本。"))?
                        .as_bytes()
                        .to_vec(),
                ),
                _ => {
                    return Err(fail(
                        "CONFLICT_CHOICE",
                        "请选择本地、云端、删除或手动编辑。",
                    ));
                }
            };
            project::remove_merged_path(&op.join("merged"), path)?;
            if let Some(data) = content {
                std::fs::create_dir_all(target.parent().unwrap()).map_err(project::io)?;
                std::fs::write(target, data).map_err(project::io)?;
            } else if target.exists() {
                std::fs::remove_file(target).map_err(project::io)?;
            }
            state
                .conflicts
                .retain(|p| p != path && !p.starts_with(&format!("{path}/")));
            project::clear_conflict_artifacts(&op.join("merged"), path)?;
            save(&dir.join("state.json"), &state)?;
            return Ok(json!({"state":state}));
        }
        let _auth = self.0.auth_lock.lock().await;
        let account = self.api(&server, "GET", "/me", None, true).await?;
        self.check_generation(generation)?;
        let account_id = text(&account, "id")?;
        if state
            .account_id
            .as_deref()
            .is_some_and(|id| id != account_id)
        {
            return Err(fail(
                "ACCOUNT_CHANGED",
                "此项目绑定另一账号，请切回账号或解除绑定。",
            ));
        }
        state.account_id = Some(account_id.into());
        if call.method == "publish" {
            let binding = state
                .binding
                .as_ref()
                .ok_or_else(|| fail("UPLOAD_FIRST", "请先上传游戏。"))?;
            let result = self
                .api(
                    &server,
                    "POST",
                    &format!("/games/{}/publish", text(binding, "gameId")?),
                    Some(json!({"versionId":binding["versionId"]})),
                    true,
                )
                .await?;
            state.log.push(format!(
                "已发布：{server}{}",
                result["pageUrl"].as_str().unwrap_or("")
            ));
            if let Some(binding) = state.binding.as_mut() {
                binding["pageUrl"] = result["pageUrl"].clone();
            }
            save(&dir.join("state.json"), &state)?;
            return Ok(result);
        }
        if matches!(call.method.as_str(), "open.room" | "open.play") {
            let binding = state
                .binding
                .as_ref()
                .ok_or_else(|| fail("UPLOAD_FIRST", "请先上传游戏。"))?;
            let path = if call.method == "open.room" {
                text(binding, "roomPath")?
            } else {
                text(binding, "pageUrl")?
            };
            if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n'])
            {
                return Err(fail("INVALID_URL", "无效游戏地址。"));
            }
            open(&format!("{server}{path}"))?;
            return Ok(json!({"opened":true}));
        }
        if call.method == "task.start" {
            if state.operation.is_some() && operation_dir(&dir, &state)?.join("apply.json").exists()
            {
                return Err(fail(
                    "RECOVERY_REQUIRED",
                    "上次写回中断，请先恢复本地文件。",
                ));
            }
            let action = text(&params, "action")?;
            if !state.configured
                && (action == "upload" || (action == "resume" && state.action == "upload"))
            {
                return Err(fail("CONFIGURE_FIRST", "请先确认构建配置与上传清单。"));
            }
            if state.action == "download" && state.head.is_none() && action != "resume" {
                return Err(fail("DOWNLOAD_PENDING", "请继续或取消当前下载。"));
            }
            if !matches!(action, "upload" | "push" | "pull" | "resume") {
                return Err(fail("ACTION", "请选择上传或拉取。"));
            }
            if (action == "push" || (action == "resume" && state.action == "push"))
                && account["capabilities"]["sourcePush"] != true
            {
                return Err(fail(
                    "SERVER_UPDATE_REQUIRED",
                    "当前 Gear Zero 环境尚未支持纯源码推送，请升级服务端后重试。",
                ));
            }
            if action == "resume"
                && (matches!(state.phase.as_str(), "ready" | "idle")
                    || (state.phase == "cancelled" && state.action != "download"))
            {
                return Err(fail(
                    "TASK_FINISHED",
                    "没有待继续的任务，请选择上传或拉取。",
                ));
            }
            if state.phase == "conflicts" && (action != "resume" || !state.conflicts.is_empty()) {
                return Err(fail("CONFLICTS", "先解决所有冲突，再继续。"));
            }
            if action == "upload"
                && matches!(state.server_status.as_deref(), Some("failed" | "cancelled"))
            {
                if let Some(job) = &state.server_job {
                    self.api(&server, "DELETE", &format!("/imports/{job}"), None, true)
                        .await?;
                }
                state.server_job = None;
            }
            // A ready import is immutable and cannot be cancelled. An explicit
            // new sync keeps the old common base for its next three-way merge.
            if state.server_status.as_deref() == Some("ready") && action != "resume" {
                state.server_job = None;
            }
            if state.server_job.is_some() && action != "resume" {
                return Err(fail(
                    "TASK_PENDING",
                    "请重试上次上传或取消，避免重复创建版本。",
                ));
            }
            if action != "resume" {
                state.operation = Some(uuid::Uuid::new_v4().simple().to_string());
                state.action = action.into();
                state.server_job = None;
                state.cloud_head = None;
                state.conflicts.clear();
                state.progress = None;
                state.upload_progress = None;
                state.upload_updated_at = None;
                state.server_status = None;
                state.last_checked_at = None;
                state.query_failures = 0;
                state.next_query_at = None;
                state.phase_started_at = Some(progress::now_ms());
                state.local_apply_status = None;
            }
            state.error = None;
            state.connection_error = None;
            state.log.push("开始同步".into());
            save(&dir.join("state.json"), &state)?;
            return self.spawn_workflow(root, dir, state, action == "resume", generation);
        }
        Err(fail("UNKNOWN_METHOD", "未知操作。"))
    }

    fn spawn_workflow(
        &self,
        root: PathBuf,
        dir: PathBuf,
        mut state: State,
        resumed: bool,
        generation: u64,
    ) -> Result<Value> {
        let task_id = state
            .operation
            .clone()
            .ok_or_else(|| fail("TASK_MISSING", "没有可继续的任务。"))?;
        let router = self.clone();
        let workdir = dir.clone();
        let reply = json!({"started":true,"taskId":task_id,"state":state,"active":true});
        // The per-project mutex also serializes cancellation and config edits.
        let task = tokio::spawn(async move {
            let lock = router.lock(&workdir);
            let _guard = lock.lock().await;
            let result = router.workflow(&root, &workdir, &mut state, resumed).await;
            if let Err(error) = result {
                state.error = Some(error.message);
                state.phase = "interrupted".into();
            }
            let _ = save(&workdir.join("state.json"), &state);
        });
        let mut tasks = self.0.tasks.lock().unwrap();
        if !self.0.enabled.load(Ordering::SeqCst)
            || self.0.generation.load(Ordering::SeqCst) != generation
        {
            task.abort();
            return Err(fail("PLUGIN_DISABLED", "插件已停用。"));
        }
        tasks.insert(dir, (task_id, task.abort_handle()));
        Ok(reply)
    }
}
fn operation_dir(dir: &Path, state: &State) -> Result<PathBuf> {
    let id = state
        .operation
        .as_deref()
        .ok_or_else(|| fail("TASK_MISSING", "没有可继续的任务。"))?;
    if !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(fail("STATE_READ", "任务标识无效。"));
    }
    Ok(dir.join(id))
}
fn open(url: &str) -> Result<()> {
    std::process::Command::new("/usr/bin/open")
        .arg(url)
        .spawn()
        .map_err(project::io)?;
    Ok(())
}
impl crate::plugins::ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }
    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
            if !enabled {
                for (_, t) in self.0.tasks.lock().unwrap().values() {
                    t.abort();
                }
            }
        }
    }
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            let result = router.answer(&call, ctx.as_ref(), generation).await;
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }
}
