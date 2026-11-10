//! Local Godot Play: the daemon owns execution; the desktop only hosts the native surface.
pub mod codec;
pub(crate) mod projects;
pub(crate) mod runtime;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, Role};
use serde_json::{json, Value};

use crate::asset_studio::{StudioAuthorizer, StudioError, StudioResult};
use runtime::Run;

pub const PLUGIN_ID: &str = "cadre.godot-play";
const METHODS: &[&str] = &[
    "status",
    "project.list",
    "directory.resolve",
    "scene.list",
    "values.read",
    "run.start",
    "run.stop",
    "run.poll",
    "run.attach",
    "run.surface",
    "run.control",
    "run.detach",
];

#[derive(Clone)]
pub struct Router(Arc<Inner>);
struct Inner {
    authorizer: StudioAuthorizer,
    state_dir: PathBuf,
    enabled: AtomicBool,
    generation: AtomicU64,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    pending: Mutex<HashMap<uuid::Uuid, (String, Arc<AtomicBool>)>>,
    sweeper: std::sync::OnceLock<()>,
}

/// Start and attach await authorization before acquiring a run or native surface.
/// Keep that interval cancellable without retaining disconnected IDs.
struct PendingAdmission {
    inner: Arc<Inner>,
    id: uuid::Uuid,
    cancelled: Arc<AtomicBool>,
}
impl PendingAdmission {
    fn new(inner: Arc<Inner>, connection: &str) -> Self {
        let id = uuid::Uuid::new_v4();
        let cancelled = Arc::new(AtomicBool::new(false));
        inner
            .pending
            .lock()
            .unwrap()
            .insert(id, (connection.into(), Arc::clone(&cancelled)));
        Self {
            inner,
            id,
            cancelled,
        }
    }
    fn admitted(&self) -> StudioResult<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(StudioError::new(
                "CONNECTION_CLOSED",
                "The game tab disconnected before the operation completed.",
            ));
        }
        Ok(())
    }
}
impl Drop for PendingAdmission {
    fn drop(&mut self) {
        self.inner.pending.lock().unwrap().remove(&self.id);
    }
}

impl Router {
    pub fn new(authorizer: StudioAuthorizer, state_dir: PathBuf) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            state_dir,
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            runs: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            sweeper: std::sync::OnceLock::new(),
        }))
    }

    fn admitted(&self, generation: u64) -> StudioResult<()> {
        if !self.0.enabled.load(Ordering::SeqCst)
            || generation != self.0.generation.load(Ordering::SeqCst)
        {
            return Err(StudioError::new(
                "PLUGIN_DISABLED",
                "Godot Play was disabled. Open the plugin again.",
            ));
        }
        Ok(())
    }

    fn start_sweeper(&self) {
        self.0.sweeper.get_or_init(|| {
            let weak = Arc::downgrade(&self.0);
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_secs(1));
                loop {
                    interval.tick().await;
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    let mut runs = inner.runs.lock().unwrap();
                    for run in runs.values() {
                        if run.expired() {
                            run.cancel();
                        }
                    }
                    runs.retain(|_, run| !run.forgettable());
                }
            });
        });
    }

    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
        pending: Option<PendingAdmission>,
    ) -> StudioResult<Value> {
        self.admitted(generation)?;
        if is_relay_connection(ctx.connection_id()) {
            return Err(StudioError::denied(
                "local-only",
                "Godot Play requires this Mac's local desktop connection.",
            ));
        }
        if !cfg!(target_os = "macos") {
            return Err(StudioError::recoverable(
                "PLATFORM_UNSUPPORTED",
                "Godot Play currently supports macOS only.",
            ));
        }
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "cadre.godot-play.editor" | "cadre.godot-play.service"
            )
            || !METHODS.contains(&call.method.as_str())
        {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                "Unknown Godot Play operation.",
            ));
        }
        let instance = call
            .instance_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                StudioError::new(
                    "INSTANCE_REQUIRED",
                    "This plugin tab has no instance identity.",
                )
            })?;
        let params = call.params.clone().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Err(bad_params());
        }
        let pending = pending.or_else(|| {
            matches!(call.method.as_str(), "run.start" | "run.attach")
                .then(|| PendingAdmission::new(Arc::clone(&self.0), ctx.connection_id()))
        });
        if let Some(pending) = &pending {
            pending.admitted()?;
        }
        let workspace = match self
            .0
            .authorizer
            .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
            .await
        {
            Ok(workspace) if workspace.role == Role::Owner => workspace,
            outcome => {
                for run in self.0.runs.lock().unwrap().values().filter(|run| {
                    run.context == call.context
                        && run.instance == instance
                        && (run.owner == ctx.connection_id() || run.is_native(ctx.connection_id()))
                }) {
                    run.cancel();
                }
                return Err(outcome.err().unwrap_or_else(|| {
                    StudioError::denied(
                        "owner-required",
                        "Only this machine's owner can run Godot Play.",
                    )
                }));
            }
        };
        self.admitted(generation)?;
        if let Some(pending) = &pending {
            pending.admitted()?;
        }
        self.start_sweeper();
        let root = PathBuf::from(workspace.root);
        match call.method.as_str() {
            "status" => {
                let config = crate::paths::read_plugin_config(&self.0.state_dir, PLUGIN_ID);
                match projects::engine(config.get("godotPath").and_then(Value::as_str)).await {
                    Ok((path, version)) => {
                        Ok(json!({"available":true,"version":version,"executable":path}))
                    }
                    Err(error) => Ok(json!({"available":false,"error":error.message})),
                }
            }
            "project.list" => tokio::task::spawn_blocking(move || projects::list_projects(&root))
                .await
                .map_err(|_| internal())?,
            // Host picker only: register the directory first, then resolve its exact
            // spelling within that authorized root (Git may canonicalize the root).
            "directory.resolve" => {
                let path = text(&params, "path")?.to_owned();
                tokio::task::spawn_blocking(move || projects::resolve_directory(&root, &path))
                    .await
                    .map_err(|_| internal())?
            }
            "scene.list" => {
                let project = text(&params, "projectId")?.to_owned();
                tokio::task::spawn_blocking(move || projects::list_scenes(&root, &project))
                    .await
                    .map_err(|_| internal())?
            }
            "values.read" => {
                let project_id = text(&params, "projectId")?.to_owned();
                Ok(
                    tokio::task::spawn_blocking(move || projects::values(&root, &project_id))
                        .await
                        .map_err(|_| internal())??,
                )
            }
            "run.start" => {
                let project_id = text(&params, "projectId")?;
                let project = projects::project(&root, project_id)?;
                let scene = params
                    .get("scenePath")
                    .filter(|v| !v.is_null())
                    .map(|v| v.as_str().ok_or_else(bad_params))
                    .transpose()?;
                let scene = scene
                    .map(|p| projects::contained(&project, p))
                    .transpose()?;
                if scene.as_ref().is_some_and(|p| {
                    !p.is_file()
                        || !matches!(p.extension().and_then(|s| s.to_str()), Some("tscn" | "scn"))
                }) {
                    return Err(bad_params());
                }
                let config = crate::paths::read_plugin_config(&self.0.state_dir, PLUGIN_ID);
                let (engine, _) =
                    projects::engine(config.get("godotPath").and_then(Value::as_str)).await?;
                let pending = pending
                    .as_ref()
                    .expect("run.start registers before awaiting");
                pending.admitted()?;
                // The executable probe awaited external I/O. Re-resolve the current
                // grant and owner role before the authorized root can launch a process.
                let current = self
                    .0
                    .authorizer
                    .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
                    .await?;
                if current.role != Role::Owner || current.root != root {
                    return Err(StudioError::denied(
                        "workspace-changed",
                        "The game tab's workspace or owner permission changed.",
                    ));
                }
                let mut runs = self.0.runs.lock().unwrap();
                pending.admitted()?;
                self.admitted(generation)?;
                if runs
                    .values()
                    .any(|r| r.context == call.context && r.instance == instance && !r.finished())
                {
                    return Err(StudioError::recoverable(
                        "ALREADY_RUNNING",
                        "Stop this tab's current game before starting another.",
                    ));
                }
                runs.retain(|_, r| {
                    !(r.context == call.context && r.instance == instance && r.finished())
                });
                if runs.values().filter(|r| !r.finished()).count() >= 8 {
                    return Err(StudioError::recoverable(
                        "RUN_LIMIT",
                        "Stop an existing game before starting another.",
                    ));
                }
                let run = Run::new(
                    &call.context,
                    instance,
                    ctx.connection_id(),
                    &root,
                    project_id,
                    params.get("scenePath").and_then(Value::as_str),
                    generation,
                );
                let snapshot = run.snapshot();
                runs.insert(run.id.clone(), Arc::clone(&run));
                run.launch(engine, project, scene);
                Ok(json!({"run":snapshot}))
            }
            method => {
                let id = text(&params, "runId")?;
                let run = self
                    .0
                    .runs
                    .lock()
                    .unwrap()
                    .get(id)
                    .cloned()
                    .ok_or_else(|| {
                        StudioError::recoverable(
                            "RUN_GONE",
                            "This game instance is no longer available.",
                        )
                    })?;
                if run.context != call.context
                    || run.instance != instance
                    || run.root != root
                    || run.generation != generation
                {
                    return Err(StudioError::denied(
                        "wrong-instance",
                        "This game belongs to another plugin tab.",
                    ));
                }
                if method == "run.attach" {
                    // A second, authenticated local-owner connection may host this exact run.
                    // Serialize admission with disconnect's cancellation pass so a
                    // dead connection cannot acquire the surface after that pass.
                    let _runs = self.0.runs.lock().unwrap();
                    pending
                        .as_ref()
                        .expect("run.attach registers before awaiting")
                        .admitted()?;
                    self.admitted(generation)?;
                    run.attach(ctx.connection_id())?;
                    return Ok(run.surface());
                }
                let native = run.is_native(ctx.connection_id());
                if matches!(method, "run.control" | "run.surface" | "run.detach") {
                    if !native {
                        return Err(StudioError::denied(
                            "surface-required",
                            "Attach the native view before controlling this game.",
                        ));
                    }
                } else if run.owner != ctx.connection_id() {
                    return Err(StudioError::denied(
                        "wrong-connection",
                        "This game belongs to another connection.",
                    ));
                }
                match method {
                    "run.poll" => {
                        Ok(run.poll(params.get("cursor").and_then(Value::as_u64).unwrap_or(0)))
                    }
                    "run.stop" | "run.detach" => {
                        run.stop().await;
                        Ok(json!({"run":run.snapshot()}))
                    }
                    "run.surface" => Ok(run.surface()),
                    "run.control" => {
                        run.control(&params).await?;
                        Ok(run.surface())
                    }
                    _ => Err(bad_params()),
                }
            }
        }
    }
}

impl crate::plugins::ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }
    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
            if !enabled {
                for run in self.0.runs.lock().unwrap().values() {
                    run.cancel();
                }
            }
        }
    }
    fn on_disconnect(&self, connection_id: &str) {
        // Mark pending admissions before locking runs: start/attach either sees
        // cancellation under that lock, or acquires its run/surface before this pass.
        for (connection, cancelled) in self.0.pending.lock().unwrap().values() {
            if connection == connection_id {
                cancelled.store(true, Ordering::SeqCst);
            }
        }
        for run in self.0.runs.lock().unwrap().values() {
            if run.owner == connection_id || run.is_native(connection_id) {
                run.cancel();
            }
        }
    }
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        // This synchronous admission runs before the host spawns the future, so a
        // disconnect also cancels work that has been queued but never polled.
        let pending = matches!(call.method.as_str(), "run.start" | "run.attach")
            .then(|| PendingAdmission::new(Arc::clone(&self.0), ctx.connection_id()));
        let router = self.clone();
        Box::pin(async move {
            let result = router
                .answer(&call, ctx.as_ref(), generation, pending)
                .await;
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }

    /// Only the four that report: everything else starts, steers or stops a run.
    fn writes(&self, method: &str) -> Option<bool> {
        METHODS.contains(&method).then_some(!matches!(
            method,
            "status" | "project.list" | "scene.list" | "values.read" | "directory.resolve"
        ))
    }
}

fn text<'a>(value: &'a Value, key: &str) -> StudioResult<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(bad_params)
}
fn bad_params() -> StudioError {
    StudioError::new("INVALID_PARAMS", "The Godot Play request is malformed.")
}
fn internal() -> StudioError {
    StudioError::new("INTERNAL", "Godot Play could not complete the operation.")
}

#[cfg(test)]
mod router_tests;
