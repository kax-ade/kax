//! The generic host for a package's `node` service (spec 2026-09-08 §2.4).
//!
//! This is what `ui_studio.rs` was, with its constants read from the manifest. What a plugin
//! declares -- its method whitelist, which methods write, which are handed its secrets -- is the
//! whole of what differs between two Node services, so it is data ([`ServiceSpec`]) and the router
//! is one. The rest is the studio's own machinery rather than copies of it: its
//! [`StudioAuthorizer`] for session -> workspace -> role, its [`Supervisor`] and [`NodeLauncher`]
//! for the child's lifecycle, its error vocabulary and its `plugin.result` envelope.
//!
//! The daemon knows no plugin domain. A call's `params` and the service's answer are
//! `serde_json::Value` and travel untouched: the answer is the package's own result, wrapped as
//! `{ ok: true, value }` by [`reply`], and its client reads the plugin-level error codes out of
//! that result. `{ ok: false, error }` is this daemon's own refusal -- a role, an unknown endpoint,
//! a service that did not answer.
//!
//! Ordering rule, as the studio's: **authorise, then frame**. Nothing below an authorisation
//! failure runs.

use std::path::PathBuf;
use std::sync::Arc;

use cadre_fs::{FsAccess, ReplyContext};
use cadre_protocol::generated::{
    PluginCall, PluginContribution, PluginManifest, PluginServiceAccess, PluginServiceRuntime,
};

use crate::asset_studio::authz::{StudioAuthorizer, Workspace};
use crate::asset_studio::router::reply;
use crate::asset_studio::supervisor::{NodeLauncher, ServiceLocator, Supervisor};
use crate::asset_studio::{StudioError, StudioResult};

/// How often an idle child is looked for. The studio's sweeper runs on its token TTL; a generic
/// service mints none, so the period is its own.
const SWEEP_PERIOD_MS: u64 = 60_000;

/// What the manifest says about one node service: who may be addressed, and what may be asked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceSpec {
    pub plugin_id: String,
    /// The manifest's display name, for the sentences a person reads -- the same name the hosts'
    /// own refusals ("… is turned off on this machine.") use, so one plugin is called one thing.
    pub name: String,
    /// Every contribution id a call may address -- the service's own and the plugin's UI ones
    /// (editors, widgets, panel sections and panel views), in manifest order. A call from an editor tab names the editor, not the
    /// service. A theme is **not** here: nothing calls a theme, and `contribution_scope` has no
    /// scope for one, so admitting its id would be a call the scope fence never sees.
    pub contribution_ids: Vec<String>,
    /// The endpoint allowlist. The endpoint *is* the `plugin.call` method.
    pub methods: Vec<MethodSpec>,
    /// The manifest declares a `godotPath` text setting, so a call with none configured is handed
    /// the Godot this machine has installed (#1384). See [`with_detected_godot`].
    pub detects_godot: bool,
    /// The service's IPC helper understands a cancel frame (`cancellable` in the manifest), so a
    /// call the caller stopped waiting for may be stopped. Off, no cancel frame is ever sent.
    pub cancellable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MethodSpec {
    pub name: String,
    /// Authorised for a writing role only; the service refuses it again when the write bit it is
    /// handed is off.
    pub write: bool,
    /// Handed the plugin's secrets map as JSON. Off, the frame carries no secret at all.
    pub secrets: bool,
}

impl ServiceSpec {
    /// `Some` for a manifest with a node service -- `runtime` absent (the schema's default) or
    /// `node`; `None` for a `daemon` one, which has its own router, or for no service at all.
    ///
    /// A node service with no `methods` yields an empty allowlist rather than `None`: the loader
    /// (`packages::validate`) already refuses such a package, so this never sees one, and a router
    /// that refuses every method by name is the honest answer if it ever did.
    #[must_use]
    pub fn from_manifest(manifest: &PluginManifest) -> Option<Self> {
        let service =
            manifest
                .contributions
                .iter()
                .find_map(|contribution| match contribution {
                    PluginContribution::PluginContributionService(service)
                        if service.runtime.unwrap_or(PluginServiceRuntime::Node)
                            == PluginServiceRuntime::Node =>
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
                // A panel section and a panel view are UI frames a call may come from, exactly as
                // an editor is, so their ids are admitted for the same reason.
                PluginContribution::PluginContributionPanelSection(c) => Some(c.id.clone()),
                PluginContribution::PluginContributionPanelView(c) => Some(c.id.clone()),
                // An extension is called by the broker on behalf of the frame that asked, and it
                // names itself as the caller's contribution so the router admits it.
                PluginContribution::PluginContributionExtension(c) => Some(c.id.clone()),
                // A provider runs through the daemon's adapter registry, never as a service caller.
                PluginContribution::PluginContributionTheme(_)
                | PluginContribution::PluginContributionExtensionPoint(_)
                | PluginContribution::PluginContributionAgentProvider(_) => None,
            })
            .collect();
        let methods = service
            .methods
            .iter()
            .flatten()
            .map(|method| MethodSpec {
                name: method.name.clone(),
                write: method.access == PluginServiceAccess::Write,
                secrets: method.secrets.unwrap_or(false),
            })
            .collect();
        let detects_godot = manifest.settings.iter().flatten().any(|field| {
            field.key == super::GODOT_PATH_SETTING
                && field.kind == cadre_protocol::generated::PluginSettingFieldKind::Text
        });
        Some(Self {
            plugin_id: manifest.id.clone(),
            name: manifest.name.clone(),
            contribution_ids,
            methods,
            detects_godot,
            cancellable: service.cancellable.unwrap_or(false),
        })
    }

    /// The fs access a method is authorised under. An undeclared method reads: it is refused by
    /// name in `dispatch` regardless, and a read is the narrower thing to have asked for first.
    #[must_use]
    pub fn access_of(&self, method: &str) -> FsAccess {
        if let Some(write) = crate::move_films::Manager::writes(&self.plugin_id, method) {
            return if write {
                FsAccess::Write
            } else {
                FsAccess::Read
            };
        }
        match self.method(method) {
            Some(MethodSpec { write: true, .. }) => FsAccess::Write,
            _ => FsAccess::Read,
        }
    }

    fn method(&self, name: &str) -> Option<&MethodSpec> {
        self.methods.iter().find(|method| method.name == name)
    }
}

/// Who a call resolved to, once identity and authorisation are both settled.
#[derive(Clone, Debug)]
pub struct Caller {
    pub workspace: Workspace,
    pub session_id: Option<String>,
    /// The enable generation the caller was admitted under -- carried, never re-read.
    pub generation: u64,
}

#[derive(Clone)]
pub struct Router {
    inner: Arc<Inner>,
}

struct Inner {
    spec: ServiceSpec,
    authorizer: StudioAuthorizer,
    supervisor: Arc<Supervisor>,
    state_dir: PathBuf,
    move_films: crate::move_films::Manager,
    sweeper: std::sync::OnceLock<()>,
    /// The installed-Godot search; a parameter so a test can name what is installed.
    godot: Box<dyn Fn() -> Vec<String> + Send + Sync>,
}

/// A `godotPath` left empty is filled with the first Godot installed on this machine, so a plugin
/// whose own search does not know WinGet, Scoop or Steam still finds the one the daemon does
/// (#1384). Only the config the call carries changes -- the stored setting stays empty, so a later
/// install or uninstall is picked up -- and a configured path is never replaced. The plugin still
/// checks the version it needs; this only says where to look first.
pub fn with_detected_godot(
    config: &mut serde_json::Map<String, serde_json::Value>,
    detects_godot: bool,
    detect: impl FnOnce() -> Vec<String>,
) {
    let key = super::GODOT_PATH_SETTING;
    let configured = config
        .get(key)
        .and_then(serde_json::Value::as_str)
        .is_some_and(|path| !path.trim().is_empty());
    if !detects_godot || configured {
        return;
    }
    if let Some(found) = detect().into_iter().next() {
        config.insert(key.to_owned(), serde_json::Value::String(found));
    }
}

impl std::fmt::Debug for Router {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Router")
            .field("plugin_id", &self.inner.spec.plugin_id)
            .field("supervisor", &self.inner.supervisor)
            .finish_non_exhaustive()
    }
}

impl Router {
    /// The production router: a supervisor whose child runs the package's service entry on
    /// whatever Node `node_runtime` resolves, from wherever `locate` says the package is.
    #[must_use]
    pub fn new(
        spec: ServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
        locate: ServiceLocator,
    ) -> Self {
        let launcher = Arc::new(NodeLauncher::new(
            node_runtime,
            spec.plugin_id.clone(),
            locate,
        ));
        Self::with_supervisor(
            spec,
            authorizer,
            state_dir,
            Arc::new(Supervisor::new(launcher)),
        )
    }

    #[must_use]
    pub fn with_supervisor(
        spec: ServiceSpec,
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        supervisor: Arc<Supervisor>,
    ) -> Self {
        let state_dir = state_dir.into();
        Self {
            inner: Arc::new(Inner {
                move_films: crate::move_films::Manager::new(state_dir.clone()),
                spec,
                authorizer,
                supervisor,
                state_dir,
                sweeper: std::sync::OnceLock::new(),
                godot: Box::new(crate::godot_discovery::detect_cached),
            }),
        }
    }

    /// Replace the installed-Godot search -- for a test, before the router is shared.
    ///
    /// # Panics
    ///
    /// When the router has already been cloned.
    #[must_use]
    pub fn with_godot_search(
        mut self,
        search: impl Fn() -> Vec<String> + Send + Sync + 'static,
    ) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("set the Godot search before sharing the router")
            .godot = Box::new(search);
        self
    }

    #[must_use]
    pub fn spec(&self) -> &ServiceSpec {
        &self.inner.spec
    }

    #[must_use]
    pub fn supervisor(&self) -> &Arc<Supervisor> {
        &self.inner.supervisor
    }

    /// See [`Supervisor::generation`]: read beside the enabled check, then carried.
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.inner.supervisor.generation()
    }

    /// Stop an idle child. Returns whether one was stopped.
    pub async fn sweep(&self) -> bool {
        self.inner.supervisor.stop_if_idle().await
    }

    /// The plugin was turned off: stop the child now, and refuse the call in flight. Files stay.
    pub fn disable(&self) {
        self.inner.move_films.cancel_all();
        self.inner.supervisor.disable();
    }

    pub fn set_enabled(&self, enabled: bool) {
        if enabled {
            self.inner.move_films.enable();
            self.inner.supervisor.enable()
        } else {
            self.disable()
        }
    }

    fn ensure_sweeper(&self) {
        if self.inner.sweeper.get().is_some() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        if self.inner.sweeper.set(()).is_ok() {
            let router = self.clone();
            tokio::spawn(async move {
                let mut ticker =
                    tokio::time::interval(std::time::Duration::from_millis(SWEEP_PERIOD_MS));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    ticker.tick().await;
                    router.sweep().await;
                }
            });
        }
    }

    /// Resolve, authorise, run, answer -- reading the generation fresh. Tests and direct callers only;
    /// a host that checked "enabled" earlier must use [`Self::handle_authorized`].
    pub async fn handle(&self, call: PluginCall, ctx: Arc<dyn ReplyContext>) {
        let generation = self.generation();
        self.handle_authorized(call, ctx, generation).await;
    }

    /// The same, under the generation the caller read beside its own enabled check, so a
    /// `disable` that lands between that check and this call is caught rather than borrowed from.
    pub async fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) {
        self.answer(call, ctx, generation, None).await;
    }

    /// The same, stoppable through `cancel` when the manifest declares the service `cancellable`.
    pub async fn handle_cancellable(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
        cancel: Arc<tokio::sync::Notify>,
    ) {
        let cancel = self.inner.spec.cancellable.then_some(cancel);
        self.answer(call, ctx, generation, cancel).await;
    }

    async fn answer(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
        cancel: Option<Arc<tokio::sync::Notify>>,
    ) {
        self.ensure_sweeper();
        let outcome = match self.resolve(&call, ctx.as_ref(), generation).await {
            Ok(caller) => self.dispatch(&call, &caller, cancel).await,
            Err(denied) => Err(denied),
        };
        reply(ctx.as_ref(), &call, outcome);
    }

    async fn resolve(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
    ) -> StudioResult<Caller> {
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
        let session_id = call.context.session_id.clone();
        let requester = cadre_fs::requester_of(ctx);
        let workspace = self
            .inner
            .authorizer
            .resolve_context(&call.context, &requester, spec.access_of(&call.method))
            .await?;
        Ok(Caller {
            workspace,
            session_id,
            generation,
        })
    }

    /// One frame to the child. Everything authorisation decided is in the workspace and the write
    /// bit; the plugin's configured settings (`<state_dir>/<plugin_id>.json`, what the Plugin Store
    /// wrote) ride along as `config`, read per call so a changed setting lands on the next call
    /// rather than the next daemon. The secrets map goes only where the manifest asked for it.
    async fn dispatch(
        &self,
        call: &PluginCall,
        caller: &Caller,
        cancel: Option<Arc<tokio::sync::Notify>>,
    ) -> StudioResult<serde_json::Value> {
        let spec = &self.inner.spec;
        let Some(method) = spec.method(&call.method) else {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                format!("{} has no '{}' endpoint.", spec.name, call.method),
            ));
        };
        let params = call.params.clone().unwrap_or(serde_json::Value::Null);
        if crate::move_films::Manager::handles(&spec.plugin_id, &call.method) {
            if caller.generation != self.generation() {
                return Err(StudioError::new(
                    "PLUGIN_DISABLED",
                    "Game Design changed while the call was pending.",
                ));
            }
            let value = self
                .inner
                .move_films
                .call(
                    &caller.workspace.root,
                    caller.workspace.role == cadre_protocol::generated::Role::Owner,
                    &call.method,
                    params,
                )
                .await?;
            if caller.generation != self.generation() {
                return Err(StudioError::new(
                    "PLUGIN_DISABLED",
                    "Game Design changed while the call was pending.",
                ));
            }
            return Ok(value);
        }
        let mut config = crate::paths::read_plugin_config(&self.inner.state_dir, &spec.plugin_id);
        with_detected_godot(&mut config, spec.detects_godot, &self.inner.godot);
        let config = serde_json::Value::Object(config);
        // `canCapture`: whether the caller is the machine owner -- the one capability beyond the
        // write bit a service is told. UI Studio's runtime capture runs the game's own scripts, so
        // it refuses to start or cancel one without this, even for a collaborator who may write.
        let can_capture = caller.workspace.role == cadre_protocol::generated::Role::Owner;
        // `sessionId`: **who** called, when the call is at session level, so a service can keep
        // state per chat rather than per workspace. Absent, not `null`, for a project-level call --
        // the daemon already resolved the directory from the session it was given
        // (`asset_studio::authz`), and a service that then keyed anything on the id would be keying
        // it on a session that may not exist. The Perforce panel is the first consumer: two chats
        // in one checkout must bind two changelists, which a workspace-keyed store cannot express.
        //
        // This is an identifier, not an authority: the service performs no authorization (see
        // `cadre_plugin_ipc::ServiceRequest`), and `workspace` above is still the only directory it
        // may touch. It names the chat for storage, the way `config` names the plugin.
        let session_id = caller.session_id.as_deref();
        let body = {
            let mut body = serde_json::json!({
                "config": config,
                "params": params,
                "canCapture": can_capture,
            });
            // Set only when there is one: `json!({ "sessionId": None })` writes `null`, and a
            // service that keyed storage on the value would then key on "null" rather than on
            // nothing. The key's *absence* is the statement.
            if let Some(session_id) = session_id {
                body["sessionId"] = serde_json::Value::String(session_id.to_owned());
            }
            body
        };
        let secret = method.secrets.then(|| {
            serde_json::to_string(&crate::paths::read_plugin_secrets(
                &self.inner.state_dir,
                &spec.plugin_id,
            ))
            .unwrap_or_default()
        });
        let answered = self
            .inner
            .supervisor
            .call_cancellable(
                caller.generation,
                &method.name,
                &caller.workspace.root,
                caller.workspace.can_write(),
                body,
                secret,
                Vec::new(),
                cancel,
            )
            .await?;
        Ok(answered.value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::asset_studio::authz::{SessionWorkspaces, StudioAuthorizer};
    use crate::asset_studio::supervisor::tests::echo_supervisor;
    use cadre_fs::{FsAccess, ReplyContext};
    use cadre_protocol::generated::{
        DaemonEvent, PluginCall, PluginContextRef, PluginManifest, Role,
    };
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Wire {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl ReplyContext for Wire {
        fn connection_id(&self) -> &str {
            "c1"
        }
        fn reply(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    struct OneSession(String);

    impl SessionWorkspaces for OneSession {
        fn cwd_of(&self, session_id: &str) -> Option<String> {
            (session_id == "s1").then(|| self.0.clone())
        }
    }

    fn call(method: &str, params: serde_json::Value) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.to_string(),
            context: PluginContextRef {
                workspace_path: None,
                machine_id: "m1".into(),
                session_id: Some("s1".into()),
            },
            plugin_id: "cadre.ui-studio".into(),
            contribution_id: "cadre.ui-studio.editor".into(),
            instance_id: Some("tab-1".into()),
            method: method.into(),
            params: Some(params),
            request_id: Some("req-1".into()),
        }
    }

    fn result_of(wire: &Wire) -> serde_json::Value {
        let events = wire.events.lock().unwrap();
        let DaemonEvent::PluginResult(result) = &events[0] else {
            panic!("{:?}", events[0])
        };
        result.result.clone().unwrap()
    }

    /// A hand-written spec standing in for a manifest: three reads, one write, and one method that
    /// asks for the plugin's secrets -- which the real cadre.ui-studio manifest has no example of.
    fn spec() -> ServiceSpec {
        ServiceSpec {
            plugin_id: "cadre.ui-studio".into(),
            name: "UI Studio".into(),
            contribution_ids: vec![
                "cadre.ui-studio.service".into(),
                "cadre.ui-studio.editor".into(),
            ],
            methods: [
                ("scene.list", false, false),
                ("layout.list", false, false),
                ("design.save", true, false),
                ("status", false, false),
                ("secretive", false, true),
            ]
            .into_iter()
            .map(|(name, write, secrets)| MethodSpec {
                name: name.into(),
                write,
                secrets,
            })
            .collect(),
            detects_godot: true,
            cancellable: false,
        }
    }

    /// A router over the studio's echo service: one session whose cwd is `dir`, and every
    /// requester holding `role`.
    ///
    /// `dir` is granted as a **project** root, where a real session's cwd sits. A bare session cwd
    /// is a root for the machine owner only (issue #877), and these tests are about what each role
    /// may do inside a granted workspace, not about which kinds of grant a sharee is given.
    fn router(dir: &std::path::Path, role: Option<Role>) -> Router {
        let workspace = dir.to_string_lossy().into_owned();
        let roots = {
            let cwd = workspace.clone();
            cadre_fs::FsRootSources::new()
                .projects(move || vec![cadre_fs::RootSource::new("p1", cwd.clone())])
                .build()
        };
        let fs = Arc::new(cadre_fs::FsAuthorizer::new(
            roots,
            Arc::new(move |_: &cadre_fs::FsRequester| role),
        ));
        let authorizer = StudioAuthorizer::new(Arc::new(OneSession(workspace)), fs);
        Router::with_supervisor(spec(), authorizer, dir, echo_supervisor())
            .with_godot_search(Vec::new)
    }

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-node-service-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// #1384: an empty `godotPath` reaches the service as the Godot this machine has installed.
    #[tokio::test]
    async fn an_unset_godot_path_is_handed_the_installed_godot_and_a_set_one_is_kept() {
        let dir = temp_dir("godot");
        let installed = r"C:\Users\ann\AppData\Local\Microsoft\WinGet\Packages\GodotEngine.GodotEngine_x\Godot_v4.7-stable_win64.exe";
        let router = |dir: &std::path::Path| {
            router(dir, Some(Role::Owner))
                .with_godot_search(move || vec![installed.to_owned(), "/usr/bin/godot".to_owned()])
        };
        let wire = Arc::new(Wire::default());
        router(&dir)
            .handle(call("status", serde_json::json!({})), wire.clone())
            .await;
        assert_eq!(
            result_of(&wire)["value"]["body"]["config"]["godotPath"],
            installed
        );
        // Nothing is written: the stored setting stays empty.
        assert!(!dir.join("cadre.ui-studio.json").exists());

        std::fs::write(
            dir.join("cadre.ui-studio.json"),
            r#"{"godotPath":"/opt/godot"}"#,
        )
        .unwrap();
        let wire = Arc::new(Wire::default());
        router(&dir)
            .handle(call("status", serde_json::json!({})), wire.clone())
            .await;
        assert_eq!(
            result_of(&wire)["value"]["body"]["config"]["godotPath"],
            "/opt/godot"
        );
    }

    #[test]
    fn only_a_plugin_declaring_godot_path_is_handed_one() {
        let mut config = serde_json::Map::new();
        with_detected_godot(&mut config, false, || vec!["/usr/bin/godot".into()]);
        assert!(config.is_empty());
        config.insert("godotPath".into(), "  ".into());
        with_detected_godot(&mut config, true, Vec::new);
        assert_eq!(config["godotPath"], "  ");
        with_detected_godot(&mut config, true, || vec!["/usr/bin/godot".into()]);
        assert_eq!(config["godotPath"], "/usr/bin/godot");
    }

    #[tokio::test]
    async fn a_read_is_framed_with_the_configured_settings_and_the_workspace_and_no_secret() {
        let dir = temp_dir("read");
        std::fs::write(
            dir.join("cadre.ui-studio.json"),
            r#"{"godotPath":"/opt/godot","renderTimeoutMs":"45000"}"#,
        )
        .unwrap();
        let router = router(&dir, Some(Role::Owner));
        let wire = Arc::new(Wire::default());
        router
            .handle(
                call("scene.list", serde_json::json!({ "projectId": "p1" })),
                wire.clone(),
            )
            .await;
        let result = result_of(&wire);
        assert_eq!(result["ok"], true, "{result}");
        let echoed = &result["value"];
        assert_eq!(echoed["op"], "scene.list");
        assert_eq!(echoed["canWrite"], true);
        assert_eq!(echoed["secret"], serde_json::Value::Null);
        assert_eq!(echoed["body"]["params"]["projectId"], "p1");
        assert_eq!(echoed["body"]["config"]["godotPath"], "/opt/godot");
        assert_eq!(echoed["body"]["config"]["renderTimeoutMs"], "45000");
        // The session the call was made for, so a service can keep per-chat state. A node service
        // is told this and nothing else about the caller; see `dispatch`.
        assert_eq!(echoed["body"]["sessionId"], "s1");
        assert_eq!(
            std::fs::canonicalize(echoed["workspace"].as_str().unwrap()).unwrap(),
            std::fs::canonicalize(&dir).unwrap()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `canCapture` is the owner bit and nothing else: a collaborator who may write is still told
    /// `false`, which is what UI Studio's service refuses a runtime capture on.
    #[tokio::test]
    async fn only_the_owner_is_told_it_may_capture() {
        let dir = temp_dir("can-capture");
        for (role, expected) in [
            (Role::Owner, true),
            (Role::Collaborator, false),
            (Role::Observer, false),
        ] {
            let router = router(&dir, Some(role));
            let wire = Arc::new(Wire::default());
            router
                .handle(call("scene.list", serde_json::json!({})), wire.clone())
                .await;
            let result = result_of(&wire);
            assert_eq!(result["ok"], true, "{role:?}: {result}");
            assert_eq!(result["value"]["body"]["canCapture"], expected, "{role:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_project_call_reaches_the_service_without_a_session_id() {
        let dir = temp_dir("project-context");
        let router = router(&dir, Some(Role::Owner));
        let wire = Arc::new(Wire::default());
        let mut request = call("scene.list", serde_json::json!({}));
        request.context.session_id = None;
        request.context.workspace_path = Some(dir.to_string_lossy().into_owned());
        router.handle(request, wire.clone()).await;
        assert_eq!(result_of(&wire)["ok"], true);
        assert_eq!(
            result_of(&wire)["value"]["workspace"],
            dir.to_string_lossy().as_ref()
        );
        // A project-level call names no session, and the body says so by omitting the key rather
        // than sending `null`: a service that keyed storage on it would otherwise key on nothing.
        assert_eq!(
            result_of(&wire)["value"]["body"].get("sessionId"),
            None,
            "a project call carries no sessionId key at all"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_write_is_refused_for_a_read_only_role_before_the_service_is_asked() {
        let dir = temp_dir("observer");
        let router = router(&dir, Some(Role::Observer));
        let wire = Arc::new(Wire::default());
        router
            .handle(call("design.save", serde_json::json!({})), wire.clone())
            .await;
        let result = result_of(&wire);
        assert_eq!(result["ok"], false, "{result}");
        assert_eq!(result["error"]["denial"], "read-only-role");
        assert_eq!(
            router.supervisor().epoch(),
            0,
            "the child was never started"
        );
        let read = Arc::new(Wire::default());
        router
            .handle(call("layout.list", serde_json::json!({})), read.clone())
            .await;
        assert_eq!(result_of(&read)["value"]["canWrite"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unknown_endpoint_and_a_foreign_plugin_are_refused_by_name() {
        let dir = temp_dir("unknown");
        let router = router(&dir, Some(Role::Owner));
        let wire = Arc::new(Wire::default());
        router
            .handle(call("readDownload", serde_json::json!({})), wire.clone())
            .await;
        let result = result_of(&wire);
        assert_eq!(result["error"]["code"], "UNKNOWN_METHOD");
        assert_eq!(
            result["error"]["message"],
            "UI Studio has no 'readDownload' endpoint."
        );
        let foreign = Arc::new(Wire::default());
        let mut other = call("status", serde_json::json!({}));
        other.plugin_id = "cadre.asset-studio".into();
        router.handle(other, foreign.clone()).await;
        assert_eq!(result_of(&foreign)["error"]["denial"], "no-policy");
        assert_eq!(
            result_of(&foreign)["error"]["message"],
            "That call is not addressed to UI Studio."
        );
        let contribution = Arc::new(Wire::default());
        let mut unknown = call("status", serde_json::json!({}));
        unknown.contribution_id = "cadre.ui-studio.widget".into();
        router.handle(unknown, contribution.clone()).await;
        assert_eq!(result_of(&contribution)["error"]["denial"], "no-policy");
        assert_eq!(
            result_of(&contribution)["error"]["message"],
            "UI Studio has no such contribution."
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The secret travels only where the manifest says it may: a `secrets: true` method is handed
    /// the plugin's whole secrets map as JSON, and every other method is handed nothing.
    #[tokio::test]
    async fn a_method_declared_with_secrets_is_handed_the_plugins_secrets_and_others_are_not() {
        let dir = temp_dir("secrets");
        crate::paths::write_plugin_secrets(
            &dir,
            "cadre.ui-studio",
            &[("apiKey".to_string(), Some("sk-1".to_string()))]
                .into_iter()
                .collect(),
        )
        .unwrap();
        let router = router(&dir, Some(Role::Owner));
        let wire = Arc::new(Wire::default());
        router
            .handle(call("secretive", serde_json::json!({})), wire.clone())
            .await;
        assert_eq!(result_of(&wire)["value"]["secret"], r#"{"apiKey":"sk-1"}"#);
        let plain = Arc::new(Wire::default());
        router
            .handle(call("status", serde_json::json!({})), plain.clone())
            .await;
        assert_eq!(
            result_of(&plain)["value"]["secret"],
            serde_json::Value::Null
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The shipped cadre.ui-studio manifest is the proof that the router is generic: its 30 methods and
    /// 13 writes used to be constants in `ui_studio.rs`, and now they are read.
    #[test]
    fn a_spec_is_read_from_a_manifests_service_contribution() {
        // Read at run time, not `include_str!`d: plugins/ is a private submodule (#740), and a
        // checkout without it must still compile this crate's tests.
        let Some(plugins) = crate::plugins::test_support::plugins_checkout(
            "a_spec_is_read_from_a_manifests_service_contribution",
        ) else {
            return;
        };
        let read =
            |dir: &str| std::fs::read_to_string(plugins.join(dir).join("manifest.json")).unwrap();
        let manifest: PluginManifest = serde_json::from_str(&read("ui-studio")).unwrap();
        let spec =
            ServiceSpec::from_manifest(&manifest).expect("cadre.ui-studio declares a node service");
        assert_eq!(spec.plugin_id, "cadre.ui-studio");
        assert_eq!(spec.name, "UI Studio");
        assert_eq!(
            spec.contribution_ids,
            ["cadre.ui-studio.editor", "cadre.ui-studio.service"]
        );
        assert_eq!(spec.methods.len(), 30);
        assert_eq!(spec.methods.iter().filter(|m| m.write).count(), 13);
        assert_eq!(spec.access_of("layout.startCapture"), FsAccess::Write);
        assert_eq!(spec.access_of("layout.captureStatus"), FsAccess::Read);
        assert!(
            spec.methods.iter().all(|m| !m.secrets),
            "cadre.ui-studio asks for no secrets"
        );
        assert_eq!(spec.access_of("design.export"), FsAccess::Write);
        assert_eq!(spec.access_of("scene.preview"), FsAccess::Read);
        assert_eq!(
            spec.access_of("no.such.method"),
            FsAccess::Read,
            "an unknown method is admitted as a read and refused by name in dispatch"
        );
        let daemon: PluginManifest = serde_json::from_str(&read("godot-play")).unwrap();
        assert!(
            ServiceSpec::from_manifest(&daemon).is_none(),
            "a daemon service has no generic spec"
        );
        let widget: PluginManifest = serde_json::from_str(&read("desktop-pet")).unwrap();
        assert!(
            ServiceSpec::from_manifest(&widget).is_none(),
            "a plugin with no service has no spec"
        );
        // A service with no `runtime` is a node service (the schema's default), so it needs the spec too.
        let mut implicit: serde_json::Value = serde_json::to_value(&manifest).unwrap();
        let service = implicit["contributions"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|c| c["kind"] == "service")
            .unwrap();
        service.as_object_mut().unwrap().remove("runtime");
        let implicit: PluginManifest = serde_json::from_value(implicit).unwrap();
        assert_eq!(ServiceSpec::from_manifest(&implicit), Some(spec.clone()));
        // A theme beside the service is not addressable, so it is not admitted: `contribution_scope`
        // has no scope for a theme, and a call naming it would pass no fence.
        let theme: PluginManifest = serde_json::from_str(&read("zero-theme")).unwrap();
        let mut themed: serde_json::Value = serde_json::to_value(&manifest).unwrap();
        themed["contributions"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::to_value(&theme.contributions[0]).unwrap());
        let themed: PluginManifest = serde_json::from_value(themed).unwrap();
        assert_eq!(themed.contributions.len(), 3);
        assert_eq!(
            ServiceSpec::from_manifest(&themed)
                .unwrap()
                .contribution_ids,
            spec.contribution_ids
        );
    }
}
