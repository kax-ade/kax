//! Owner-local service custody. Public frame replies never contain the origin.
use std::{
    collections::HashMap,
    fs::File,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use cadre_fs::{is_relay_connection, requester_of, FsAccess, FsRequester, ReplyContext};
use cadre_protocol::generated::{PluginCall, PluginContextRef, Role};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use super::phone::PhoneLink;
use super::{Capture, CaptureInfo, SourceWatch, StaticPreview};
use crate::asset_studio::{StudioAuthorizer, StudioError, StudioResult, Workspace};

pub const PLUGIN_ID: &str = "cadre.game-preview";
const METHODS: &[&str] = &[
    "inspect",
    "run.start",
    "run.poll",
    "run.stop",
    "run.attach",
    "run.renew",
    "run.detach",
    "phone.start",
    "phone.poll",
    "phone.stop",
];
const NATIVE_ID: &str = "cadre-game-preview-native";
const IO_DEADLINE: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct Router(Arc<Inner>);
struct Inner {
    authorizer: StudioAuthorizer,
    writer_manager: Option<cadre_daemon::SessionManager>,
    hidden: Option<super::hidden_playtest::Router>,
    builds: Mutex<super::package_build::Registry>,
    build_jobs: Arc<Semaphore>,
    enabled: AtomicBool,
    generation: AtomicU64,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    pending: Mutex<HashMap<uuid::Uuid, (String, Arc<AtomicBool>)>>,
    jobs: Arc<Semaphore>,
    #[cfg(all(test, not(target_os = "macos")))]
    after_listener: Mutex<Option<Arc<tests::Pause>>>,
    #[cfg(all(test, not(target_os = "macos")))]
    after_source: Mutex<Option<Arc<tests::Pause>>>,
    #[cfg(all(test, not(target_os = "macos")))]
    after_stop: Mutex<Option<Arc<tests::Pause>>>,
}

struct Admission {
    inner: Arc<Inner>,
    id: uuid::Uuid,
    cancelled: Arc<AtomicBool>,
    overloaded: bool,
}
impl Admission {
    fn new(inner: Arc<Inner>, connection: &str) -> Self {
        let id = uuid::Uuid::new_v4();
        let cancelled = Arc::new(AtomicBool::new(false));
        let overloaded = {
            let mut pending = inner.pending.lock().unwrap();
            if pending.len() >= 32 {
                true
            } else {
                pending.insert(id, (connection.into(), cancelled.clone()));
                false
            }
        };
        Self {
            inner,
            id,
            cancelled,
            overloaded,
        }
    }
    fn check(&self) -> StudioResult<()> {
        if self.overloaded {
            return Err(busy());
        }
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(StudioError::new(
                "CONNECTION_CLOSED",
                "The preview connection closed.",
            ));
        }
        Ok(())
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        // A discarded request also cancels its blocking capture/check job.
        self.cancelled.store(true, Ordering::SeqCst);
        self.inner.pending.lock().unwrap().remove(&self.id);
    }
}

struct Run {
    id: String,
    context: PluginContextRef,
    instance: String,
    owner: String,
    generation: u64,
    root: Arc<File>,
    info: CaptureInfo,
    source: SourceWatch,
    preview: Mutex<Option<StaticPreview>>,
    native: Mutex<Option<String>>,
    cancelled: Arc<AtomicBool>,
    stale: AtomicBool,
    last_check: Mutex<Option<Instant>>,
    phone: Mutex<Option<PhoneLink>>,
    phone_starting: AtomicBool,
}
struct PhoneStartGuard(Arc<Run>);
impl Drop for PhoneStartGuard {
    fn drop(&mut self) {
        self.0.phone_starting.store(false, Ordering::SeqCst);
    }
}
impl Run {
    fn active(&self) -> bool {
        !self.cancelled.load(Ordering::SeqCst)
            && self
                .preview
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|preview| !preview.finished())
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        // Drop signals the HTTP task and active streams immediately.
        self.preview.lock().unwrap().take();
        self.phone.lock().unwrap().take();
    }
    async fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let phone = self.phone.lock().unwrap().take();
        if let Some(mut phone) = phone {
            phone.stop().await;
        }
        let preview = self.preview.lock().unwrap().take();
        if let Some(mut preview) = preview {
            preview.stop().await;
        }
    }
    fn snapshot(&self) -> Value {
        json!({"id":self.id,"state":if self.active() {"running"} else {"stopped"},
            "capture":self.info,"stale":self.stale.load(Ordering::SeqCst)})
    }
}

impl Router {
    pub fn new(authorizer: StudioAuthorizer) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            writer_manager: None,
            hidden: None,
            builds: Mutex::new(super::package_build::Registry::default()),
            build_jobs: Arc::new(Semaphore::new(2)),
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            runs: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            jobs: Arc::new(Semaphore::new(2)),
            #[cfg(all(test, not(target_os = "macos")))]
            after_listener: Mutex::new(None),
            #[cfg(all(test, not(target_os = "macos")))]
            after_source: Mutex::new(None),
            #[cfg(all(test, not(target_os = "macos")))]
            after_stop: Mutex::new(None),
        }))
    }

    pub(crate) fn with_writer_manager(mut self, manager: cadre_daemon::SessionManager) -> Self {
        Arc::get_mut(&mut self.0)
            .expect("router is still unique")
            .writer_manager = Some(manager);
        self
    }

    pub(crate) fn with_hidden_playtests(mut self, hidden: super::hidden_playtest::Router) -> Self {
        Arc::get_mut(&mut self.0)
            .expect("router is still unique")
            .hidden = Some(hidden);
        self
    }
    fn admitted(&self, generation: u64) -> StudioResult<()> {
        if !self.0.enabled.load(Ordering::SeqCst)
            || generation != self.0.generation.load(Ordering::SeqCst)
        {
            return Err(StudioError::new(
                "PLUGIN_DISABLED",
                "Game Preview was disabled. Open the plugin again.",
            ));
        }
        Ok(())
    }

    async fn authorize(
        &self,
        context: &PluginContextRef,
        requester: FsRequester,
        root: Option<Arc<File>>,
    ) -> StudioResult<Workspace> {
        // Policy resolution also performs filesystem I/O, including fstat on
        // the pinned handle. Keep even stalled authorization off the executor
        // and inside the same retained two-job budget as capture and scans.
        let permit = self
            .0
            .jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| busy())?;
        let inner = self.0.clone();
        let context = context.clone();
        let runtime = tokio::runtime::Handle::current();
        let job = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            runtime.block_on(async move {
                if let Some(root) = root {
                    inner
                        .authorizer
                        .resolve_pinned_context(&context, &requester, &root)
                        .await
                } else {
                    inner
                        .authorizer
                        .resolve_context(&context, &requester, FsAccess::Write)
                        .await
                }
            })
        });
        tokio::time::timeout(IO_DEADLINE, job)
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?
    }

    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
        admission: &Admission,
    ) -> StudioResult<Value> {
        self.admitted(generation)?;
        admission.check()?;
        if is_relay_connection(ctx.connection_id()) {
            return Err(StudioError::denied(
                "local-only",
                "Game Preview needs this Mac's local desktop connection.",
            ));
        }
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "cadre.game-preview.editor" | "cadre.game-preview.service"
            )
            || !METHODS.contains(&call.method.as_str())
        {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                "Unknown preview operation.",
            ));
        }
        let instance = call
            .instance_id
            .as_deref()
            .filter(|id| !id.is_empty() && id.len() <= 4096)
            .ok_or_else(bad_params)?;
        let params = call.params.clone().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Err(bad_params());
        }

        if matches!(call.method.as_str(), "inspect" | "run.start") {
            let workspace = self
                .authorize(&call.context, requester_of(ctx), None)
                .await?;
            if workspace.role != Role::Owner {
                return Err(owner_required());
            }
            admission.check()?;
            self.admitted(generation)?;
            let permit = self
                .0
                .jobs
                .clone()
                .try_acquire_owned()
                .map_err(|_| busy())?;
            // Pin first inside the bounded blocking job, then authorize this
            // exact object. The permit stays owned even if an open syscall stalls.
            let path = workspace.root;
            let open_job = tokio::task::spawn_blocking(move || {
                let root = rustix::fs::open(
                    path.as_str(),
                    rustix::fs::OFlags::RDONLY
                        | rustix::fs::OFlags::DIRECTORY
                        | rustix::fs::OFlags::NOFOLLOW
                        | rustix::fs::OFlags::CLOEXEC,
                    rustix::fs::Mode::empty(),
                )
                .map(|fd| Arc::new(File::from(fd)));
                (root, permit)
            });
            let (root, permit) = tokio::time::timeout(IO_DEADLINE, open_job)
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
            let root = root.map_err(|_| unavailable())?;
            // Return the open job's permit before authorization obtains its
            // own. The copy job acquires another permit below.
            drop(permit);
            self.authorize(&call.context, requester_of(ctx), Some(root.clone()))
                .await?;
            admission.check()?;
            self.admitted(generation)?;
            let permit = self
                .0
                .jobs
                .clone()
                .try_acquire_owned()
                .map_err(|_| busy())?;
            let directory = text(&params, "directory")?.to_owned();
            let entry = text(&params, "entry")?.to_owned();
            let capture_root = root.clone();
            let cancelled = admission.cancelled.clone();
            let capture_job = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                Capture::create(&capture_root, &directory, &entry, &cancelled, &|_| Ok(()))
            });
            // Timing out releases the request, not a kernel syscall stuck on
            // network/FUSE storage. That job keeps its permit until it exits;
            // at most two such jobs can exist, and no result is published late.
            let capture = tokio::time::timeout(IO_DEADLINE, capture_job)
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
            // Capture may have awaited a long copy. Recheck the handle, grant,
            // context, owner, plugin generation and live connection before publish.
            self.authorize(&call.context, requester_of(ctx), Some(root.clone()))
                .await?;
            admission.check()?;
            self.admitted(generation)?;
            if call.method == "inspect" {
                return Ok(json!({"capture":capture.info()}));
            }
            let info = capture.info().clone();
            let source = capture.source_watch();
            let preview = StaticPreview::start(capture)
                .await
                .map_err(|_| unavailable())?;
            #[cfg(all(test, not(target_os = "macos")))]
            tests::pause(&self.0.after_listener).await;
            // Binding the listener is asynchronous too. A failed final check
            // drops the unpublished preview and shuts down its HTTP task.
            self.authorize(&call.context, requester_of(ctx), Some(root.clone()))
                .await?;
            let mut runs = self.0.runs.lock().unwrap();
            admission.check()?;
            self.admitted(generation)?;
            runs.retain(|_, run| run.active());
            if runs
                .values()
                .any(|run| run.context == call.context && run.instance == instance)
            {
                return Err(StudioError::recoverable(
                    "ALREADY_RUNNING",
                    "Stop the current preview before reloading.",
                ));
            }
            if runs.len() >= 8 {
                return Err(StudioError::recoverable(
                    "RUN_LIMIT",
                    "Stop an existing preview first.",
                ));
            }
            let run = Arc::new(Run {
                id: uuid::Uuid::new_v4().to_string(),
                context: call.context.clone(),
                instance: instance.into(),
                owner: ctx.connection_id().into(),
                generation,
                root,
                info,
                source,
                preview: Mutex::new(Some(preview)),
                native: Mutex::new(None),
                cancelled: Arc::new(AtomicBool::new(false)),
                stale: AtomicBool::new(false),
                last_check: Mutex::new(None),
                phone: Mutex::new(None),
                phone_starting: AtomicBool::new(false),
            });
            let result = json!({"run":run.snapshot()});
            runs.insert(run.id.clone(), run);
            return Ok(result);
        }
        let id = text(&params, "runId")?;
        let run = self
            .0
            .runs
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| {
                StudioError::recoverable("RUN_GONE", "This preview is no longer available.")
            })?;
        if run.context != call.context || run.instance != instance || run.generation != generation {
            return Err(StudioError::denied(
                "wrong-instance",
                "This preview belongs to another tab.",
            ));
        }
        let native_method = matches!(
            call.method.as_str(),
            "run.attach" | "run.renew" | "run.detach"
        );
        if native_method {
            // The authenticated loopback owner is the security principal. This
            // marker only separates the dedicated native transport from the tab;
            // it is not proof of a particular executable. The frame bridge must
            // not expose these methods or permit arbitrary plugin.call messages.
            if ctx.connection_id() == run.owner
                || ctx
                    .identity()
                    .is_none_or(|identity| identity.user_id != NATIVE_ID)
                || call.contribution_id != "cadre.game-preview.service"
            {
                return Err(StudioError::denied(
                    "native-required",
                    "This operation needs the native preview connection.",
                ));
            }
        } else if ctx.connection_id() != run.owner {
            return Err(StudioError::denied(
                "wrong-connection",
                "This preview belongs to another connection.",
            ));
        }
        if let Err(error) = self
            .authorize(&run.context, requester_of(ctx), Some(run.root.clone()))
            .await
        {
            // A refused, unbound native-marked caller must not gain a stop
            // operation merely by naming somebody else's run. Only a caller
            // already holding its lifecycle can invalidate it on auth loss.
            if error.code != "PREVIEW_BUSY"
                && (ctx.connection_id() == run.owner
                    || run.native.lock().unwrap().as_deref() == Some(ctx.connection_id()))
            {
                run.cancel();
            }
            return Err(error);
        }
        admission.check()?;
        self.admitted(generation)?;
        // Serialize both lifecycle operations across shutdown and reauthorization;
        // an older Stop must never restore its report over a newer Start.
        let _phone_guard = if matches!(call.method.as_str(), "phone.start" | "phone.stop") {
            if run.phone_starting.swap(true, Ordering::SeqCst) {
                return Err(busy());
            }
            Some(PhoneStartGuard(run.clone()))
        } else {
            None
        };
        match call.method.as_str() {
            "phone.start" => {
                if params.as_object().is_none_or(|object| object.len() != 2) {
                    return Err(bad_params());
                }
                let address = text(&params, "address")?
                    .parse()
                    .map_err(|_| bad_params())?;
                if run
                    .phone
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|phone| !phone.finished())
                {
                    return Err(StudioError::recoverable(
                        "ALREADY_RUNNING",
                        "Stop the current phone link first.",
                    ));
                }
                if !run.active() {
                    return Err(unavailable());
                }
                let capture = run
                    .preview
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(StaticPreview::capture)
                    .ok_or_else(unavailable)?;
                let weak = Arc::downgrade(&run);
                let phone = PhoneLink::start(capture, address, move || {
                    weak.upgrade().is_some_and(|run| run.active())
                })
                .await
                .map_err(|_| {
                    StudioError::recoverable(
                        "LAN_UNAVAILABLE",
                        "Could not bind this machine's private LAN address.",
                    )
                })?;
                self.authorize(&run.context, requester_of(ctx), Some(run.root.clone()))
                    .await?;
                let _runs = self.0.runs.lock().unwrap();
                admission.check()?;
                self.admitted(generation)?;
                if !run.active() {
                    return Err(unavailable());
                }
                let result = phone.snapshot();
                *run.phone.lock().unwrap() = Some(phone);
                Ok(json!({"phone":result,"capture":run.info}))
            }
            "phone.poll" => {
                if !run.active() {
                    run.phone.lock().unwrap().take();
                    return Err(unavailable());
                }
                let phone = run.phone.lock().unwrap();
                Ok(json!({"phone":phone.as_ref().map(PhoneLink::snapshot),"capture":run.info}))
            }
            "phone.stop" => {
                let phone = run.phone.lock().unwrap().take();
                let mut phone = phone.ok_or_else(unavailable)?;
                phone.stop().await;
                let result = phone.snapshot();
                self.authorize(&run.context, requester_of(ctx), Some(run.root.clone()))
                    .await?;
                admission.check()?;
                self.admitted(generation)?;
                if run.active() {
                    *run.phone.lock().unwrap() = Some(phone);
                }
                Ok(json!({"phone":result,"capture":run.info}))
            }
            "run.poll" => {
                let (changed, timed_out) = self.check_source(&run, admission).await?;
                #[cfg(all(test, not(target_os = "macos")))]
                tests::pause(&self.0.after_source).await;
                admission.check()?;
                self.admitted(generation)?;
                if let Err(error) = self
                    .authorize(&run.context, requester_of(ctx), Some(run.root.clone()))
                    .await
                {
                    if error.code != "PREVIEW_BUSY" {
                        run.cancel();
                    }
                    return Err(error);
                }
                // Serialize final state publication with disconnect/disable.
                let _runs = self.0.runs.lock().unwrap();
                admission.check()?;
                self.admitted(generation)?;
                if timed_out {
                    run.cancel();
                }
                if changed {
                    run.stale.store(true, Ordering::SeqCst);
                }
                Ok(json!({"run":run.snapshot()}))
            }
            "run.stop" => {
                run.stop().await;
                #[cfg(all(test, not(target_os = "macos")))]
                tests::pause(&self.0.after_stop).await;
                self.stopped_reply(&run, ctx, generation, admission)
            }
            "run.attach" | "run.renew" => {
                let _runs = self.0.runs.lock().unwrap();
                admission.check()?;
                self.admitted(generation)?;
                let mut native = run.native.lock().unwrap();
                if native
                    .as_deref()
                    .is_some_and(|id| id != ctx.connection_id())
                    || (call.method == "run.renew" && native.is_none())
                {
                    return Err(StudioError::denied(
                        "surface-in-use",
                        "Another native view owns this preview.",
                    ));
                }
                let preview = run.preview.lock().unwrap();
                let preview = preview
                    .as_ref()
                    .filter(|preview| preview.refresh_lease())
                    .ok_or_else(unavailable)?;
                *native = Some(ctx.connection_id().into());
                // Only initial native attach receives the bearer URL. Heartbeats
                // and every public poll are safe to relay to the parent controls.
                if call.method == "run.attach" {
                    Ok(json!({"url":preview.url(),"capture":run.info}))
                } else {
                    Ok(json!({"capture":run.info,"stale":run.stale.load(Ordering::SeqCst)}))
                }
            }
            "run.detach" => {
                if run.native.lock().unwrap().as_deref() != Some(ctx.connection_id()) {
                    return Err(owner_required());
                }
                run.stop().await;
                #[cfg(all(test, not(target_os = "macos")))]
                tests::pause(&self.0.after_stop).await;
                self.stopped_reply(&run, ctx, generation, admission)
            }
            _ => Err(bad_params()),
        }
    }

    fn stopped_reply(
        &self,
        run: &Run,
        ctx: &dyn ReplyContext,
        generation: u64,
        admission: &Admission,
    ) -> StudioResult<Value> {
        admission.check()?;
        self.admitted(generation)?;
        if self.0.authorizer.role_of(&requester_of(ctx)) != Some(Role::Owner) {
            return Err(owner_required());
        }
        Ok(json!({"run":run.snapshot()}))
    }

    async fn check_source(
        &self,
        run: &Arc<Run>,
        admission: &Admission,
    ) -> StudioResult<(bool, bool)> {
        if !run.active() || run.stale.load(Ordering::SeqCst) {
            return Ok((false, false));
        }
        let permit = {
            let mut checked = run.last_check.lock().unwrap();
            if checked.is_some_and(|at| at.elapsed() < Duration::from_secs(5)) {
                return Ok((false, false));
            }
            let permit = self
                .0
                .jobs
                .clone()
                .try_acquire_owned()
                .map_err(|_| busy())?;
            *checked = Some(Instant::now());
            permit
        };
        let source = run.source.clone();
        let cancelled = admission.cancelled.clone();
        let run_cancelled = run.cancelled.clone();
        let job = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            source.changed_for_request(&run_cancelled, &cancelled)
        });
        let changed = tokio::time::timeout(IO_DEADLINE, job).await;
        // Return observations only; the caller reauthorizes before publishing
        // stale state or cancelling a timed-out run.
        Ok((!matches!(changed, Ok(Ok(Ok(false)))), changed.is_err()))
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
                for (_, cancelled) in self.0.pending.lock().unwrap().values() {
                    cancelled.store(true, Ordering::SeqCst);
                }
                for run in self.0.runs.lock().unwrap().values() {
                    run.cancel();
                }
            }
        }
    }
    fn on_disconnect(&self, connection: &str) {
        for (owner, cancelled) in self.0.pending.lock().unwrap().values() {
            if owner == connection {
                cancelled.store(true, Ordering::SeqCst);
            }
        }
        for run in self.0.runs.lock().unwrap().values() {
            if run.owner == connection || run.native.lock().unwrap().as_deref() == Some(connection)
            {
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
        self.handle_cancellable(call, ctx, generation, Arc::new(tokio::sync::Notify::new()))
    }
    fn handle_cancellable(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
        cancel: Arc<tokio::sync::Notify>,
    ) -> futures::future::BoxFuture<'static, ()> {
        // The local transport dispatches synchronously on its per-socket read
        // loop, before on_disconnect. Register before returning a Future, so even
        // queued/unpolled work is fenced. No disconnected-ID tombstones accrue.
        let admission = Admission::new(self.0.clone(), ctx.connection_id());
        let router = self.clone();
        Box::pin(async move {
            let result = tokio::select! {
                biased;
                _ = cancel.notified() => Err(StudioError::recoverable("CANCELLED", "The preview request was cancelled.")),
                result = router.answer(&call, ctx.as_ref(), generation, &admission) => result,
            };
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }
    fn writes(&self, method: &str) -> Option<bool> {
        METHODS
            .contains(&method)
            .then_some(!matches!(method, "inspect" | "run.poll"))
    }
}

fn text<'a>(params: &'a Value, key: &str) -> StudioResult<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 4096 && !s.contains('\0'))
        .ok_or_else(bad_params)
}
fn bad_params() -> StudioError {
    StudioError::new("INVALID_PARAMS", "The preview request is malformed.")
}
fn owner_required() -> StudioError {
    StudioError::denied(
        "owner-required",
        "This preview needs the local machine owner.",
    )
}
fn busy() -> StudioError {
    StudioError::recoverable(
        "PREVIEW_BUSY",
        "Another preview inspection is busy. Try again shortly.",
    )
}
fn unavailable() -> StudioError {
    StudioError::recoverable(
        "PREVIEW_UNAVAILABLE",
        "The built preview is unavailable or no longer satisfies the capture limits.",
    )
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests;
