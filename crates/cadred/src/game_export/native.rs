//! Local-only, bounded export of an existing static output. No build or network.
use super::capture;
use crate::asset_studio::{StudioAuthorizer, StudioError, StudioResult};
use base64::Engine;
use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, PluginContextRef, Role};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub const PLUGIN_ID: &str = "cadre.game-export";
const CHUNK: usize = 256 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);
const LIFETIME: Duration = Duration::from_secs(10 * 60);
#[derive(Clone)]
pub struct Router(Arc<Inner>);
struct Inner {
    authorizer: StudioAuthorizer,
    enabled: AtomicBool,
    generation: AtomicU64,
    pending: Mutex<HashMap<uuid::Uuid, (String, Arc<AtomicBool>)>>,
    archives: Mutex<HashMap<String, Arc<Held>>>,
    jobs: Arc<tokio::sync::Semaphore>,
    sweeper: std::sync::OnceLock<()>,
}
struct Held {
    archive: Mutex<capture::Archive>,
    root: Arc<File>,
    context: PluginContextRef,
    owner: String,
    expires: Instant,
}
struct Admission {
    inner: Arc<Inner>,
    id: uuid::Uuid,
    cancel: Arc<AtomicBool>,
}
impl Admission {
    fn new(inner: Arc<Inner>, owner: &str) -> Self {
        let id = uuid::Uuid::new_v4();
        let cancel = Arc::new(AtomicBool::new(false));
        inner
            .pending
            .lock()
            .unwrap()
            .insert(id, (owner.into(), cancel.clone()));
        Self { inner, id, cancel }
    }
    fn check(&self) -> StudioResult<()> {
        if self.cancel.load(Ordering::SeqCst) {
            Err(error("Export cancelled. Review again."))
        } else {
            Ok(())
        }
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::SeqCst);
        self.inner.pending.lock().unwrap().remove(&self.id);
    }
}
fn error(message: &str) -> StudioError {
    StudioError::recoverable("GAME_EXPORT", message)
}
fn same(a: &PluginContextRef, b: &PluginContextRef) -> bool {
    a.machine_id == b.machine_id
        && a.session_id == b.session_id
        && a.workspace_path == b.workspace_path
}

impl Router {
    pub fn new(authorizer: StudioAuthorizer) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            pending: Mutex::new(HashMap::new()),
            archives: Mutex::new(HashMap::new()),
            jobs: Arc::new(tokio::sync::Semaphore::new(2)),
            sweeper: std::sync::OnceLock::new(),
        }))
    }
    fn current(&self, generation: u64, admission: &Admission) -> StudioResult<()> {
        admission.check()?;
        if !self.0.enabled.load(Ordering::SeqCst)
            || self.0.generation.load(Ordering::SeqCst) != generation
        {
            return Err(error("Game Export was disabled. Open it again."));
        }
        Ok(())
    }
    async fn job<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> StudioResult<T> + Send + 'static,
    ) -> StudioResult<T> {
        let permit = self
            .0
            .jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| error("Another export is busy. Try again."))?;
        tokio::time::timeout(
            DEADLINE,
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                work()
            }),
        )
        .await
        .map_err(|_| error("Export timed out. Review a smaller local output."))?
        .map_err(|_| error("Export could not finish."))?
    }
    #[cfg(target_os = "macos")]
    async fn authorize(
        &self,
        context: &PluginContextRef,
        ctx: &dyn ReplyContext,
        root: Option<Arc<File>>,
    ) -> StudioResult<crate::asset_studio::Workspace> {
        let inner = self.0.clone();
        let context = context.clone();
        let requester = requester_of(ctx);
        let runtime = tokio::runtime::Handle::current();
        self.job(move || {
            runtime.block_on(async move {
                match root {
                    Some(root) => {
                        inner
                            .authorizer
                            .resolve_pinned_context(&context, &requester, &root)
                            .await
                    }
                    None => {
                        inner
                            .authorizer
                            .resolve_context(&context, &requester, FsAccess::Write)
                            .await
                    }
                }
            })
        })
        .await
    }
    #[cfg(target_os = "macos")]
    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
        admission: &Admission,
    ) -> StudioResult<Value> {
        self.current(generation, admission)?;
        if is_relay_connection(ctx.connection_id())
            || self.0.authorizer.role_of(&requester_of(ctx)) != Some(Role::Owner)
        {
            return Err(error("Game Export requires the local machine owner."));
        }
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "cadre.game-export.editor" | "cadre.game-export.service"
            )
            || !matches!(
                call.method.as_str(),
                "export.review" | "export.chunk" | "export.release"
            )
        {
            return Err(error("Unsupported Game Export request."));
        }
        let params = call.params.as_ref().unwrap_or(&Value::Null);
        if call.method == "export.review" {
            let directory = params["directory"]
                .as_str()
                .ok_or_else(|| error("Choose an output directory."))?
                .to_string();
            let slim = match params.get("slim") {
                None | Some(Value::Bool(false)) => false,
                Some(Value::Bool(true)) => true,
                _ => return Err(error("Choose whether to slim this output.")),
            };
            capture::relative(&directory).map_err(|e| error(&e.to_string()))?;
            let workspace = self.authorize(&call.context, ctx, None).await?;
            self.current(generation, admission)?;
            if workspace.role != Role::Owner {
                return Err(error("The local owner is required."));
            }
            let root = self
                .job(move || {
                    rustix::fs::open(
                        workspace.root.as_str(),
                        rustix::fs::OFlags::RDONLY
                            | rustix::fs::OFlags::DIRECTORY
                            | rustix::fs::OFlags::NOFOLLOW
                            | rustix::fs::OFlags::CLOEXEC,
                        rustix::fs::Mode::empty(),
                    )
                    .map(|fd| Arc::new(File::from(fd)))
                    .map_err(|_| error("The project directory could not be opened."))
                })
                .await?;
            self.authorize(&call.context, ctx, Some(root.clone()))
                .await?;
            self.current(generation, admission)?;
            {
                let mut archives = self.0.archives.lock().unwrap();
                archives.retain(|_, a| a.expires > Instant::now());
                if archives.len() >= 4 {
                    return Err(error(
                        "Four reviews are retained. Release one or wait ten minutes.",
                    ));
                }
            }
            let capture_root = root.clone();
            let cancel = admission.cancel.clone();
            let archive=self.job(move || capture::Archive::create(&capture_root,&directory,&cancel).and_then(|archive| {
                let archive = if slim { super::slim::apply(archive, &cancel)? } else { archive };
                super::phone::apply(super::touch::apply(archive, &cancel)?, &cancel)
            }).map_err(|e| {
                if e.kind()==std::io::ErrorKind::InvalidInput { error(&e.to_string()) } else { error("Output could not be read safely. Symlinks and special files are unsupported.") }
            })).await?;
            self.authorize(&call.context, ctx, Some(root.clone()))
                .await?;
            let review = archive.review.clone();
            let mut archives = self.0.archives.lock().unwrap();
            self.current(generation, admission)?;
            archives.retain(|_, a| a.expires > Instant::now());
            if archives.len() >= 4 {
                return Err(error("Four reviews are retained. Release one first."));
            }
            archives.insert(
                review.id.clone(),
                Arc::new(Held {
                    archive: Mutex::new(archive),
                    root,
                    context: call.context.clone(),
                    owner: ctx.connection_id().into(),
                    expires: Instant::now() + LIFETIME,
                }),
            );
            Ok(json!({"review":review}))
        } else {
            let id = params["id"]
                .as_str()
                .ok_or_else(|| error("Review the output again."))?;
            let held = {
                let mut archives = self.0.archives.lock().unwrap();
                archives.retain(|_, a| a.expires > Instant::now());
                archives
                    .get(id)
                    .cloned()
                    .filter(|a| a.owner == ctx.connection_id() && same(&a.context, &call.context))
                    .ok_or_else(|| {
                        error("This review expired or belongs to another project or connection.")
                    })?
            };
            self.authorize(&call.context, ctx, Some(held.root.clone()))
                .await?;
            self.current(generation, admission)?;
            if call.method == "export.release" {
                self.0.archives.lock().unwrap().remove(id);
                return Ok(json!({"released":true}));
            }
            let offset = params["offset"]
                .as_u64()
                .ok_or_else(|| error("Invalid archive offset."))?;
            let root = held.root.clone();
            let value=self.job(move || {
                if held.expires<=Instant::now() { return Err(error("This review expired. Review again.")); }
                let mut archive=held.archive.lock().unwrap(); let total=archive.review.zip_bytes;
                if offset>total || offset%CHUNK as u64!=0 { return Err(error("Invalid archive offset.")); }
                archive.file.seek(SeekFrom::Start(offset)).map_err(|_|error("Archive unavailable."))?;
                let mut bytes=vec![0;CHUNK.min((total-offset) as usize)]; archive.file.read_exact(&mut bytes).map_err(|_|error("Archive unavailable."))?;
                Ok(json!({"id":archive.review.id,"offset":offset,"total":total,"sha256":archive.review.sha256,"base64":base64::engine::general_purpose::STANDARD.encode(bytes)}))
            }).await?;
            self.authorize(&call.context, ctx, Some(root)).await?;
            self.current(generation, admission)?;
            Ok(value)
        }
    }
    #[cfg(not(target_os = "macos"))]
    async fn answer(
        &self,
        _: &PluginCall,
        _: &dyn ReplyContext,
        _: u64,
        _: &Admission,
    ) -> StudioResult<Value> {
        Err(error("Game Export currently requires the macOS desktop."))
    }
}
impl crate::plugins::ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }
    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
            for (_, cancel) in self.0.pending.lock().unwrap().values() {
                cancel.store(true, Ordering::SeqCst);
            }
            self.0.archives.lock().unwrap().clear();
        }
    }
    fn on_disconnect(&self, connection: &str) {
        for (owner, cancel) in self.0.pending.lock().unwrap().values() {
            if owner == connection {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        self.0
            .archives
            .lock()
            .unwrap()
            .retain(|_, a| a.owner != connection);
    }
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        self.0.sweeper.get_or_init(|| {
            let weak = Arc::downgrade(&self.0);
            tokio::spawn(async move {
                let mut timer = tokio::time::interval(Duration::from_secs(30));
                loop {
                    timer.tick().await;
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    inner
                        .archives
                        .lock()
                        .unwrap()
                        .retain(|_, a| a.expires > Instant::now());
                }
            });
        });
        let admission = Admission::new(self.0.clone(), ctx.connection_id());
        let router = self.clone();
        Box::pin(async move {
            let result = router
                .answer(&call, ctx.as_ref(), generation, &admission)
                .await;
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
