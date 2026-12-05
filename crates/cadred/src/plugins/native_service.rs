//! Generic router for a package's `native` service (`runtime: "native"`, `entry: "bin/<name>"`).
//!
//! Mirrors [`super::node_service::Router`], backed by `cadre-plugin-host`'s microkernel runtime
//! (`NativePluginWorker`, `PluginScope` LIFO disposers, `NativeExecutablePin`, and the shared
//! `ServiceBus` with built-in kernel services `cadre.fs`, `cadre.kv`, `cadre.tools`).
//!
//! Ordering rule: **authorise, then frame**. Workspace custody, share role (`can_write`), method
//! allowlist, `inject` capability grants, and per-method secret gating all run before any bytes
//! reach the child process.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use cadre_fs::{is_relay_connection, FsAccess, ReplyContext};
use cadre_plugin_host::{
    BusCall, BusChunk, CallerContext, ChunkSink, NativeExecutablePin, NativePluginWorker,
    NativeWorkerConfig, PluginScope, ServiceBus, ServiceMethodPolicy,
};
use cadre_protocol::generated::{
    BinaryFrameHeader, PluginCall, PluginContribution, PluginManifest, PluginServiceAccess,
    PluginServiceRuntime,
};
use tokio::sync::Mutex;

use crate::asset_studio::authz::{StudioAuthorizer, Workspace};
use crate::asset_studio::router::reply;
use crate::asset_studio::{StudioError, StudioResult};

/// What a manifest declares for one `runtime: "native"` service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeServiceSpec {
    pub plugin_id: String,
    pub name: String,
    pub service_id: String,
    pub contribution_ids: Vec<String>,
    pub methods: HashMap<String, ServiceMethodPolicy>,
    pub provides: Vec<String>,
    pub inject: Vec<String>,
    pub hooks: Vec<String>,
    pub permissions: Vec<String>,
    pub cancellable: bool,
}

impl NativeServiceSpec {
    /// `Some` when `manifest` declares a `runtime: "native"` service; `None` otherwise.
    #[must_use]
    pub fn from_manifest(manifest: &PluginManifest) -> Option<Self> {
        let service =
            manifest
                .contributions
                .iter()
                .find_map(|contribution| match contribution {
                    PluginContribution::PluginContributionService(service)
                        if service.runtime == Some(PluginServiceRuntime::Native) =>
                    {
                        Some(service)
                    }
                    _ => None,
                })?;
        let contribution_ids = manifest
            .contributions
            .iter()
            .filter_map(|contribution| match contribution {
                PluginContribution::PluginContributionEditor(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionWidget(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionService(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionPanelSection(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionPanelView(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionExtension(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionTheme(_)
                | PluginContribution::PluginContributionExtensionPoint(_)
                | PluginContribution::PluginContributionAgentProvider(_) => None,
            })
            .collect();
        let methods = service
            .methods
            .iter()
            .flatten()
            .map(|m| {
                (
                    m.name.clone(),
                    ServiceMethodPolicy {
                        write: m.access == PluginServiceAccess::Write,
                        secrets: m.secrets.unwrap_or(false),
                    },
                )
            })
            .collect();
        let provides = manifest
            .provides
            .iter()
            .flatten()
            .map(|p| p.service.clone())
            .collect();
        let inject = manifest
            .inject
            .iter()
            .flatten()
            .map(|i| i.service.clone())
            .collect();
        let hooks = manifest
            .hooks
            .iter()
            .flatten()
            .filter_map(|h| serde_json::to_value(h).ok())
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        let permissions = manifest
            .permissions
            .iter()
            .filter_map(|p| serde_json::to_value(p).ok())
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        Some(Self {
            plugin_id: manifest.id.clone(),
            name: manifest.name.clone(),
            service_id: service.id.clone(),
            contribution_ids,
            methods,
            provides,
            inject,
            hooks,
            permissions,
            cancellable: service.cancellable.unwrap_or(true),
        })
    }

    #[must_use]
    pub fn access_of(&self, method: &str) -> FsAccess {
        match self.methods.get(method) {
            Some(policy) if !policy.write => FsAccess::Read,
            _ => FsAccess::Write,
        }
    }

    #[must_use]
    pub fn writes(&self, method: &str) -> Option<bool> {
        self.methods.get(method).map(|m| m.write)
    }
}

/// Resolves the package's `(package_dir, entry)` for spawning a native binary.
pub type NativeServiceLocator = Arc<dyn Fn() -> Option<(PathBuf, String)> + Send + Sync>;

/// Evaluates the live [`cadre_plugin_host::ServiceGraph`] for this plugin, returning either the
/// graph-verified set of injected service ids it is currently authorized to call or a refusal
/// message explaining why it is blocked/suspended.
pub type NativeGrantsResolver = Arc<dyn Fn() -> Result<HashSet<String>, String> + Send + Sync>;

/// Cleanup callback invoked synchronously when a native plugin worker scope disposes.
pub type NativeDisposeHook = Arc<dyn Fn(&str) + Send + Sync>;

struct LiveWorker {
    scope: PluginScope,
    #[allow(dead_code)]
    worker: NativePluginWorker,
}

struct Inner {
    spec: NativeServiceSpec,
    authorizer: StudioAuthorizer,
    state_dir: PathBuf,
    config_dir: Arc<std::sync::OnceLock<PathBuf>>,
    machine_id: Arc<std::sync::OnceLock<String>>,
    bus: ServiceBus,
    locate: NativeServiceLocator,
    resolve_grants: NativeGrantsResolver,
    on_dispose_plugin: Option<NativeDisposeHook>,
    enabled: AtomicBool,
    generation: AtomicU64,
    live: Mutex<Option<LiveWorker>>,
    live_handle: std::sync::Mutex<Option<NativePluginWorker>>,
}

/// Generic router driving one `runtime: "native"` plugin package over `cadre-plugin-host`.
#[derive(Clone)]
pub struct Router {
    inner: Arc<Inner>,
}

impl Router {
    #[must_use]
    pub fn new(
        spec: NativeServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: PathBuf,
        bus: ServiceBus,
        locate: NativeServiceLocator,
        resolve_grants: NativeGrantsResolver,
    ) -> Self {
        Self::with_machine_id(
            spec,
            authorizer,
            state_dir,
            Arc::new(std::sync::OnceLock::new()),
            bus,
            locate,
            resolve_grants,
        )
    }

    #[must_use]
    pub fn with_machine_id(
        spec: NativeServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: PathBuf,
        machine_id: Arc<std::sync::OnceLock<String>>,
        bus: ServiceBus,
        locate: NativeServiceLocator,
        resolve_grants: NativeGrantsResolver,
    ) -> Self {
        Self::with_runtime_context(
            spec,
            authorizer,
            state_dir,
            Arc::new(std::sync::OnceLock::new()),
            machine_id,
            bus,
            locate,
            resolve_grants,
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[must_use]
    pub fn with_runtime_context(
        spec: NativeServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: PathBuf,
        config_dir: Arc<std::sync::OnceLock<PathBuf>>,
        machine_id: Arc<std::sync::OnceLock<String>>,
        bus: ServiceBus,
        locate: NativeServiceLocator,
        resolve_grants: NativeGrantsResolver,
    ) -> Self {
        Self::with_runtime_and_cleanup(
            spec,
            authorizer,
            state_dir,
            config_dir,
            machine_id,
            bus,
            locate,
            resolve_grants,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[must_use]
    pub fn with_runtime_and_cleanup(
        spec: NativeServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: PathBuf,
        config_dir: Arc<std::sync::OnceLock<PathBuf>>,
        machine_id: Arc<std::sync::OnceLock<String>>,
        bus: ServiceBus,
        locate: NativeServiceLocator,
        resolve_grants: NativeGrantsResolver,
        on_dispose_plugin: Option<NativeDisposeHook>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                spec,
                authorizer,
                state_dir,
                config_dir,
                machine_id,
                bus,
                locate,
                resolve_grants,
                on_dispose_plugin,
                enabled: AtomicBool::new(true),
                generation: AtomicU64::new(1),
                live: Mutex::new(None),
                live_handle: std::sync::Mutex::new(None),
            }),
        }
    }

    #[must_use]
    pub fn generation(&self) -> u64 {
        self.inner.generation.load(Ordering::Acquire)
    }

    pub fn set_enabled(&self, enabled: bool) {
        let was = self.inner.enabled.swap(enabled, Ordering::AcqRel);
        if !enabled {
            self.inner.generation.fetch_add(1, Ordering::AcqRel);
            if was {
                let disposed = if let Ok(mut guard) = self.inner.live.try_lock() {
                    if let Some(live) = guard.take() {
                        live.scope.dispose();
                    }
                    true
                } else {
                    false
                };
                if !disposed && tokio::runtime::Handle::try_current().is_ok() {
                    let inner = Arc::clone(&self.inner);
                    tokio::spawn(async move {
                        let mut guard = inner.live.lock().await;
                        if let Some(live) = guard.take() {
                            live.scope.dispose();
                        }
                    });
                }
            }
        }
    }

    async fn ensure_running(&self, expected_gen: u64) -> StudioResult<()> {
        let mut guard = self.inner.live.lock().await;
        if !self.inner.enabled.load(Ordering::Acquire)
            || self.inner.generation.load(Ordering::Acquire) != expected_gen
        {
            return Err(StudioError::denied(
                "plugin-disabled",
                &format!("{} is turned off on this machine.", self.inner.spec.name),
            ));
        }
        if guard.as_ref().is_some_and(|live| !live.scope.is_disposed()) {
            return Ok(());
        }
        let (pkg_dir, entry) = (self.inner.locate)().ok_or_else(|| {
            StudioError::new(
                "SERVICE_MISSING",
                format!(
                    "{}'s native service binary is missing from this machine.",
                    self.inner.spec.name
                ),
            )
        })?;
        let pin = NativeExecutablePin::resolve_in_package(&pkg_dir, &entry).map_err(|err| {
            StudioError::new(
                "SERVICE_INVALID",
                format!("{} native binary rejected: {err}", self.inner.spec.name),
            )
        })?;

        let grants = (self.inner.resolve_grants)()
            .map_err(|reason| StudioError::denied("plugin-blocked", &reason))?;
        let scope = PluginScope::new(&self.inner.spec.plugin_id, expected_gen);
        self.inner.bus.set_plugin_grants(&scope, grants.clone());

        let mut cfg = NativeWorkerConfig::new(&self.inner.spec.plugin_id, pin);
        cfg.granted_services = grants.into_iter().collect();
        cfg.granted_permissions = self.inner.spec.permissions.clone();
        let plugin_state = self
            .inner
            .state_dir
            .join("plugin-state")
            .join(&self.inner.spec.plugin_id);
        let _ = std::fs::create_dir_all(&plugin_state);
        cfg.env.push((
            "CADRE_PLUGIN_STATE_DIR".into(),
            plugin_state.to_string_lossy().into_owned(),
        ));
        cfg.env.push((
            "CADRE_DAEMON_STATE_DIR".into(),
            self.inner.state_dir.to_string_lossy().into_owned(),
        ));
        let resolved_config_dir = self.inner.config_dir.get().unwrap_or(&self.inner.state_dir);
        cfg.env.push((
            "CADRE_CONFIG_DIR".into(),
            resolved_config_dir.to_string_lossy().into_owned(),
        ));
        cfg.env.push((
            "CADRE_PLUGIN_PACKAGE_DIR".into(),
            pkg_dir.to_string_lossy().into_owned(),
        ));
        if let Some(machine_id) = self.inner.machine_id.get() {
            cfg.env
                .push(("CADRE_MACHINE_ID".into(), machine_id.clone()));
        }
        let worker = NativePluginWorker::spawn(cfg, self.inner.bus.clone(), &scope)
            .await
            .map_err(|err| {
                scope.dispose();
                StudioError::new(
                    "SERVICE_SPAWN_FAILED",
                    format!("{} failed to start: {err}", self.inner.spec.name),
                )
            })?;

        // Register the primary contribution service id plus any Cordis `provides` aliases on the
        // shared ServiceBus, all bound to `scope` for automatic LIFO cleanup.
        let handler: Arc<dyn cadre_plugin_host::ServiceHandler> = Arc::new(worker.clone());
        let methods = Some(self.inner.spec.methods.clone());
        if let Err(err) = self.inner.bus.register_plugin_service(
            &scope,
            self.inner.spec.service_id.clone(),
            Arc::clone(&handler),
            methods.clone(),
        ) {
            scope.dispose();
            return Err(StudioError::new(err.code, err.message));
        }
        for provided in &self.inner.spec.provides {
            if let Err(err) = self.inner.bus.register_plugin_service(
                &scope,
                provided.clone(),
                Arc::clone(&handler),
                methods.clone(),
            ) {
                scope.dispose();
                return Err(StudioError::new(err.code, err.message));
            }
        }
        for hook in &self.inner.spec.hooks {
            if hook == "service.before" || hook == "service.after" {
                self.inner
                    .bus
                    .register_hook(&scope, hook.clone(), Arc::new(worker.clone()));
            }
        }
        if let Ok(mut h) = self.inner.live_handle.lock() {
            *h = Some(worker.clone());
        }
        let clear_handle = Arc::clone(&self.inner);
        scope.on_dispose(move || {
            if let Ok(mut h) = clear_handle.live_handle.lock() {
                *h = None;
            }
            if let Some(cb) = &clear_handle.on_dispose_plugin {
                cb(&clear_handle.spec.plugin_id);
            }
        });
        *guard = Some(LiveWorker { scope, worker });
        Ok(())
    }

    async fn resolve(&self, call: &PluginCall, ctx: &dyn ReplyContext) -> StudioResult<Workspace> {
        let spec = &self.inner.spec;
        if call.plugin_id != spec.plugin_id {
            return Err(StudioError::denied(
                "no-policy",
                &format!("That call is not addressed to {}.", spec.name),
            ));
        }
        if !spec.contribution_ids.contains(&call.contribution_id) {
            return Err(StudioError::denied(
                "no-policy",
                &format!("{} has no such contribution.", spec.name),
            ));
        }
        let requester = cadre_fs::requester_of(ctx);
        self.inner
            .authorizer
            .resolve_context(&call.context, &requester, spec.access_of(&call.method))
            .await
    }

    async fn dispatch(
        &self,
        call: &PluginCall,
        ctx: Arc<dyn ReplyContext>,
        workspace: &Workspace,
        generation: u64,
    ) -> StudioResult<serde_json::Value> {
        let spec = &self.inner.spec;
        let Some(policy) = spec.methods.get(&call.method) else {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                format!("{} has no '{}' endpoint.", spec.name, call.method),
            ));
        };
        self.ensure_running(generation).await?;

        let secret = if policy.secrets {
            let secrets = crate::paths::read_plugin_secrets(&self.inner.state_dir, &spec.plugin_id);
            serde_json::to_string(&secrets).ok()
        } else {
            None
        };
        let config = crate::paths::read_plugin_config(&self.inner.state_dir, &spec.plugin_id);
        let settings = serde_json::Value::Object(config.clone());
        let mut params = call.params.clone().unwrap_or(serde_json::Value::Null);
        if let serde_json::Value::Object(ref mut obj) = params {
            obj.entry("_config")
                .or_insert_with(|| serde_json::Value::Object(config));
        }

        let is_relay = is_relay_connection(ctx.connection_id());
        let role = serde_json::to_value(workspace.role)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned));
        let supports_binary = ctx.supports_binary();
        let caller = CallerContext {
            session_id: call.context.session_id.clone(),
            connection_id: Some(ctx.connection_id().to_owned()),
            instance_id: call.instance_id.clone(),
            contribution_id: Some(call.contribution_id.clone()),
            user_id: ctx.identity().map(|id| id.user_id.clone()),
            agent_session_id: ctx.agent_session().map(str::to_owned),
            role,
            is_relay,
            supports_binary,
            settings,
        };

        let chunk_sink: Option<ChunkSink> = if supports_binary {
            let ctx_for_chunks = Arc::clone(&ctx);
            let request_id = call.request_id.clone().unwrap_or_default();
            let machine_id = Some(call.context.machine_id.clone());
            let session_id = call.context.session_id.clone();
            let short_id = spec
                .plugin_id
                .strip_prefix("cadre.")
                .unwrap_or(&spec.plugin_id);
            let full_prefix = format!("plugin.{}.", spec.plugin_id);
            let short_prefix = format!("plugin.{short_id}.");
            let default_type = format!("{short_prefix}chunk");
            let finished = Arc::new(AtomicBool::new(false));
            Some(Arc::new(move |chunk: BusChunk| {
                if finished.load(Ordering::Acquire) {
                    return;
                }
                let Ok(seq) = i64::try_from(chunk.seq) else {
                    return;
                };
                let frame_type = chunk
                    .meta
                    .get("type")
                    .and_then(|v| v.as_str())
                    .filter(|t| t.starts_with(&full_prefix) || t.starts_with(&short_prefix))
                    .map(str::to_owned)
                    .unwrap_or_else(|| default_type.clone());
                let final_frame = chunk
                    .meta
                    .get("final")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if final_frame {
                    finished.store(true, Ordering::Release);
                }
                let content_type = chunk
                    .meta
                    .get("contentType")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .map(str::to_owned)
                    .or_else(|| Some("application/octet-stream".to_string()));
                ctx_for_chunks.reply_binary(
                    BinaryFrameHeader {
                        r#type: frame_type,
                        request_id: request_id.clone(),
                        machine_id: machine_id.clone(),
                        session_id: session_id.clone(),
                        seq: Some(seq),
                        r#final: Some(final_frame),
                        content_type,
                        cols: None,
                        error: None,
                        rows: None,
                        truncated: None,
                    },
                    &chunk.blob,
                );
            }))
        } else {
            None
        };

        let res = self
            .inner
            .bus
            .dispatch(BusCall {
                service: spec.service_id.clone(),
                method: call.method.clone(),
                workspace: workspace.root.clone(),
                can_write: workspace.can_write(),
                params,
                blob: Vec::new(),
                secret,
                caller_plugin: None,
                caller,
                chunk_sink,
            })
            .await
            .map_err(|err| {
                if let Some(reason) = err.code.strip_prefix("DENIED:") {
                    StudioError::denied(reason, &err.message)
                } else if err.retryable {
                    StudioError::recoverable(err.code, err.message)
                } else {
                    StudioError::new(err.code, err.message)
                }
            })?;
        Ok(res.value)
    }

    pub async fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) {
        let outcome = match self.resolve(&call, ctx.as_ref()).await {
            Ok(workspace) => {
                self.dispatch(&call, Arc::clone(&ctx), &workspace, generation)
                    .await
            }
            Err(denied) => Err(denied),
        };
        reply(ctx.as_ref(), &call, outcome);
    }

    /// Authorize and deliver a plugin-owned `plugin.message` custom frame (`#120`) to the native
    /// worker as a `client.message.<topic>` event.
    pub async fn handle_plugin_message(
        &self,
        msg: cadre_protocol::generated::PluginMessage,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) {
        let synthetic = PluginCall {
            r#type: PluginCall::TYPE.to_owned(),
            context: msg.context.clone(),
            plugin_id: msg.plugin_id.clone(),
            contribution_id: msg.contribution_id.clone(),
            instance_id: msg.instance_id.clone(),
            method: format!("message:{}", msg.topic),
            params: msg.payload.clone(),
            request_id: msg.request_id.clone(),
        };
        let workspace = match self.resolve(&synthetic, ctx.as_ref()).await {
            Ok(ws) => ws,
            Err(denied) => {
                reply(ctx.as_ref(), &synthetic, Err(denied));
                return;
            }
        };
        if let Err(err) = self.ensure_running(generation).await {
            reply(ctx.as_ref(), &synthetic, Err(err));
            return;
        }
        let delivered = {
            if let Ok(guard) = self.inner.live_handle.lock() {
                if let Some(worker) = guard.as_ref() {
                    let requester = cadre_fs::requester_of(ctx.as_ref());
                    let role = self.inner.authorizer.role_of(&requester).map(|r| match r {
                        cadre_protocol::generated::Role::Owner => "owner",
                        cadre_protocol::generated::Role::Collaborator => "collaborator",
                        cadre_protocol::generated::Role::Observer => "observer",
                    });
                    worker.deliver_event(
                        &format!("client.message.{}", msg.topic),
                        "cadre.client",
                        &serde_json::json!({
                            "topic": msg.topic,
                            "payload": msg.payload,
                            "context": msg.context,
                            "contributionId": msg.contribution_id,
                            "instanceId": msg.instance_id,
                            "workspace": workspace.root,
                            "canWrite": workspace.can_write(),
                            "caller": {
                                "connectionId": ctx.connection_id(),
                                "isRelay": cadre_fs::is_relay_connection(ctx.connection_id()),
                                "role": role,
                                "userId": ctx.identity().map(|id| id.user_id.as_str()),
                                "sessionId": msg.context.session_id,
                            }
                        }),
                    );
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if !delivered {
            reply(
                ctx.as_ref(),
                &synthetic,
                Err(StudioError::recoverable(
                    "SERVICE_UNAVAILABLE",
                    "Plugin worker is not running.",
                )),
            );
        }
    }
}

impl super::ServicePlugin for Router {
    fn has_active_work(&self) -> bool {
        if !self.inner.enabled.load(Ordering::Acquire) {
            return false;
        }
        self.inner
            .live_handle
            .lock()
            .ok()
            .and_then(|h| h.as_ref().map(NativePluginWorker::has_active_work))
            .unwrap_or(false)
    }

    fn on_disconnect(&self, connection_id: &str) {
        if let Ok(guard) = self.inner.live_handle.lock() {
            if let Some(worker) = guard.as_ref() {
                worker.deliver_event(
                    "connection.closed",
                    "cadre.kernel",
                    &serde_json::json!({ "connectionId": connection_id }),
                );
            }
        }
    }

    fn generation(&self) -> u64 {
        Self::generation(self)
    }

    fn set_enabled(&self, enabled: bool) {
        Self::set_enabled(self, enabled);
    }

    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            Self::handle_authorized(&router, call, ctx, generation).await;
        })
    }

    fn handle_message(
        &self,
        msg: cadre_protocol::generated::PluginMessage,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            Self::handle_plugin_message(&router, msg, ctx, generation).await;
        })
    }

    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        reply(
            ctx,
            call,
            Err(StudioError::denied("plugin-disabled", message)),
        );
    }

    fn writes(&self, method: &str) -> Option<bool> {
        self.inner.spec.writes(method)
    }
}
