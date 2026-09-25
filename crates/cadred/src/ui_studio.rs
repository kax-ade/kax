//! CADRE's narrow host for the versioned UI Studio package (`plugins/ui-studio`).
//!
//! The same shape as [`crate::asset_studio`], minus what the studio needs and this plugin does
//! not: no credentials (Godot runs on this machine, nothing is paid for), and no download
//! capabilities (an export is written into the project by the service, and a thumbnail or a
//! rendered scene travels as a data URL inside the answer). What is left is exactly what a host
//! owns -- session -> workspace -> role, the endpoint allowlist and its write half, and the Node
//! child's lifecycle -- and it is built from the studio's own pieces rather than copies of them:
//! its [`StudioAuthorizer`], its [`Supervisor`] and [`NodeLauncher`], its error vocabulary and its
//! `plugin.result` envelope.
//!
//! The daemon knows no UI Studio domain. A call's `params` and the service's answer are
//! `serde_json::Value` and travel untouched: the answer is the upstream package's own `RpcResult`,
//! wrapped as `{ ok: true, value }` by [`reply`], and its client reads the plugin-level error codes
//! out of that result's `details`. `{ ok: false, error }` is this daemon's own refusal -- a role,
//! an unknown endpoint, a service that did not answer.
//!
//! Ordering rule, as the studio's: **authorise, then frame**. Nothing below an authorisation
//! failure runs.

use std::path::PathBuf;
use std::sync::Arc;

use cadre_fs::{FsAccess, ReplyContext};
use cadre_protocol::generated::PluginCall;

use crate::asset_studio::authz::{StudioAuthorizer, Workspace};
use crate::asset_studio::router::reply;
pub use crate::asset_studio::router::reply_unroutable;
use crate::asset_studio::supervisor::{NodeLauncher, Supervisor};
use crate::asset_studio::{StudioError, StudioResult};

pub const UI_STUDIO_PLUGIN_ID: &str = "ui-studio";
pub const UI_STUDIO_SERVICE_CONTRIBUTION: &str = "ui-studio.service";
pub const UI_STUDIO_EDITOR_CONTRIBUTION: &str = "ui-studio.editor";
pub const CONTRIBUTIONS: [&str; 2] = [
    UI_STUDIO_SERVICE_CONTRIBUTION,
    UI_STUDIO_EDITOR_CONTRIBUTION,
];

/// How often an idle child is looked for. The studio's sweeper runs on its token TTL; this plugin
/// mints none, so the period is its own.
const SWEEP_PERIOD_MS: u64 = 60_000;

/// Every endpoint the upstream `apply()` dispatches -- `plugins/ui-studio/contract.ts`'s
/// list, verbatim. The endpoint *is* the `plugin.call` method.
pub const METHODS: &[&str] = &[
    "status",
    "project.discover",
    "scene.list",
    "scene.open",
    "scene.preview",
    "layout.list",
    "layout.open",
    "layout.head",
    "layout.copy",
    "layout.copyLocal",
    "layout.save",
    "layout.rebaseScene",
    "layout.importScene",
    "layout.startCapture",
    "layout.captureStatus",
    "layout.cancelCapture",
    "asset.list",
    "asset.thumbnail",
    "design.suggest",
    "design.create",
    "design.createBlank",
    "design.open",
    "design.save",
    "design.preview",
    "design.lint",
    "design.export",
    "design.verify",
    "context.list",
    "context.save",
    "draft.save",
];

/// Mutating endpoints require a writing role. Starting or cancelling trusted game execution
/// additionally requires the machine owner; the service enforces that separate capability too.
const WRITE_METHODS: &[&str] = &[
    "layout.copy",
    "layout.copyLocal",
    "layout.save",
    "layout.rebaseScene",
    "layout.importScene",
    "layout.startCapture",
    "layout.cancelCapture",
    "design.create",
    "design.createBlank",
    "design.save",
    "design.export",
    "context.save",
    "draft.save",
];

#[must_use]
pub fn access_of(method: &str) -> FsAccess {
    if WRITE_METHODS.contains(&method) {
        FsAccess::Write
    } else {
        FsAccess::Read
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
    authorizer: StudioAuthorizer,
    supervisor: Arc<Supervisor>,
    state_dir: PathBuf,
    sweeper: std::sync::OnceLock<()>,
}

impl std::fmt::Debug for Router {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Router")
            .field("supervisor", &self.inner.supervisor)
            .finish_non_exhaustive()
    }
}

impl Router {
    /// The production router: a supervisor whose child runs `plugins/ui-studio/service.mjs`
    /// on whatever Node `node_runtime` resolves.
    #[must_use]
    pub fn new(
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
    ) -> Self {
        let launcher = Arc::new(NodeLauncher::new(node_runtime, UI_STUDIO_PLUGIN_ID));
        Self::with_supervisor(authorizer, state_dir, Arc::new(Supervisor::new(launcher)))
    }

    #[must_use]
    pub fn with_supervisor(
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        supervisor: Arc<Supervisor>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                authorizer,
                supervisor,
                state_dir: state_dir.into(),
                sweeper: std::sync::OnceLock::new(),
            }),
        }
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
        self.inner.supervisor.disable();
    }

    pub fn set_enabled(&self, enabled: bool) {
        if enabled {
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
        self.ensure_sweeper();
        let outcome = match self.resolve(&call, ctx.as_ref(), generation).await {
            Ok(caller) => self.dispatch(&call, &caller).await,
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
        if call.plugin_id != UI_STUDIO_PLUGIN_ID {
            return Err(StudioError::denied(
                "no-policy",
                "That call is not addressed to UI Studio.",
            ));
        }
        if !CONTRIBUTIONS.contains(&call.contribution_id.as_str()) {
            return Err(StudioError::denied(
                "no-policy",
                "UI Studio has no such contribution.",
            ));
        }
        let session_id = call.context.session_id.clone();
        let requester = cadre_fs::requester_of(ctx);
        let workspace = self
            .inner
            .authorizer
            .resolve_context(&call.context, &requester, access_of(&call.method))
            .await?;
        if matches!(
            call.method.as_str(),
            "layout.startCapture" | "layout.cancelCapture"
        ) && workspace.role != cadre_protocol::generated::Role::Owner
        {
            return Err(StudioError::denied(
                "capture-owner-only",
                "Only the machine owner can run or cancel game scripts for runtime capture.",
            ));
        }
        Ok(Caller {
            workspace,
            session_id,
            generation,
        })
    }

    /// One frame to the child. Everything authorisation decided is in the workspace and the write
    /// bit; the plugin's configured settings (`<state_dir>/ui-studio.json`, what the Plugin
    /// Store wrote) ride along as `config`, read per call so a changed Godot path lands on the next
    /// render rather than the next daemon.
    async fn dispatch(
        &self,
        call: &PluginCall,
        caller: &Caller,
    ) -> StudioResult<serde_json::Value> {
        let method = call.method.as_str();
        if !METHODS.contains(&method) {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                format!("UI Studio has no '{method}' endpoint."),
            ));
        }
        let params = call.params.clone().unwrap_or(serde_json::Value::Null);
        let config = serde_json::Value::Object(crate::paths::read_plugin_config(
            &self.inner.state_dir,
            UI_STUDIO_PLUGIN_ID,
        ));
        let body = serde_json::json!({ "config": config, "params": params, "canCapture": caller.workspace.role == cadre_protocol::generated::Role::Owner });
        let answered = self
            .inner
            .supervisor
            .call(
                caller.generation,
                method,
                &caller.workspace.root,
                caller.workspace.can_write(),
                body,
                None,
                Vec::new(),
            )
            .await?;
        Ok(answered.value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::asset_studio::authz::SessionWorkspaces;
    use crate::asset_studio::supervisor::tests::echo_supervisor;
    use cadre_protocol::generated::{DaemonEvent, PluginContextRef};
    use std::sync::Mutex;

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
            plugin_id: UI_STUDIO_PLUGIN_ID.into(),
            contribution_id: UI_STUDIO_EDITOR_CONTRIBUTION.into(),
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

    /// A router over the studio's echo service: one session whose cwd is `dir`, and every
    /// requester holding `role`.
    ///
    /// `dir` is granted as a **project** root, where a real session's cwd sits. A bare session cwd
    /// is a root for the machine owner only (issue #877), and these tests are about what each role
    /// may do inside a granted workspace, not about which kinds of grant a sharee is given.
    fn router(dir: &std::path::Path, role: Option<cadre_protocol::generated::Role>) -> Router {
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
        Router::with_supervisor(authorizer, dir, echo_supervisor())
    }

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadred-ui-studio-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[tokio::test]
    async fn a_read_is_framed_with_the_configured_settings_and_the_workspace_and_no_secret() {
        let dir = temp_dir("read");
        std::fs::write(
            dir.join("ui-studio.json"),
            r#"{"godotPath":"/opt/godot","renderTimeoutMs":"45000"}"#,
        )
        .unwrap();
        let router = router(&dir, Some(cadre_protocol::generated::Role::Owner));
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
        assert_eq!(
            std::fs::canonicalize(echoed["workspace"].as_str().unwrap()).unwrap(),
            std::fs::canonicalize(&dir).unwrap()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_project_call_reaches_the_service_without_a_session_id() {
        let dir = temp_dir("project-context");
        let router = router(&dir, Some(cadre_protocol::generated::Role::Owner));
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
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_write_is_refused_for_a_read_only_role_before_the_service_is_asked() {
        let dir = temp_dir("observer");
        let router = router(&dir, Some(cadre_protocol::generated::Role::Observer));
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
    async fn collaborators_cannot_run_capture_scripts_with_their_write_role() {
        let dir = temp_dir("capture-owner");
        let router = router(&dir, Some(cadre_protocol::generated::Role::Collaborator));
        let wire = Arc::new(Wire::default());
        router
            .handle(
                call(
                    "layout.startCapture",
                    serde_json::json!({ "allowScripts": true, "canCapture": true }),
                ),
                wire.clone(),
            )
            .await;
        let result = result_of(&wire);
        assert_eq!(result["ok"], false, "{result}");
        assert_eq!(result["error"]["denial"], "capture-owner-only");
        assert_eq!(
            router.supervisor().epoch(),
            0,
            "scripts were refused before starting the service"
        );
        let write = Arc::new(Wire::default());
        router
            .handle(call("design.save", serde_json::json!({})), write.clone())
            .await;
        assert_eq!(
            result_of(&write)["ok"],
            true,
            "ordinary layout editing remains allowed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unknown_endpoint_and_a_foreign_plugin_are_refused_by_name() {
        let dir = temp_dir("unknown");
        let router = router(&dir, Some(cadre_protocol::generated::Role::Owner));
        let wire = Arc::new(Wire::default());
        router
            .handle(call("readDownload", serde_json::json!({})), wire.clone())
            .await;
        assert_eq!(result_of(&wire)["error"]["code"], "UNKNOWN_METHOD");
        let foreign = Arc::new(Wire::default());
        let mut other = call("status", serde_json::json!({}));
        other.plugin_id = "asset-studio".into();
        router.handle(other, foreign.clone()).await;
        assert_eq!(result_of(&foreign)["error"]["denial"], "no-policy");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_access_split_is_thirteen_writes_and_the_rest_reads() {
        let writes = METHODS
            .iter()
            .filter(|m| access_of(m) == FsAccess::Write)
            .count();
        assert_eq!(writes, 13);
        assert_eq!(METHODS.len(), 30);
        assert_eq!(access_of("scene.preview"), FsAccess::Read);
        assert_eq!(access_of("design.export"), FsAccess::Write);
        assert_eq!(access_of("layout.startCapture"), FsAccess::Write);
        assert!(WRITE_METHODS.iter().all(|m| METHODS.contains(m)));
    }

    #[test]
    fn the_manifest_and_the_router_agree_on_the_plugin_and_its_contributions() {
        let manifest = crate::plugins::bundled_manifests()
            .into_iter()
            .find(|m| m.id == UI_STUDIO_PLUGIN_ID)
            .expect("ui-studio is bundled");
        let mut ids: Vec<String> = manifest
            .contributions
            .iter()
            .map(|c| {
                serde_json::to_value(c).unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        ids.sort();
        let mut expected: Vec<String> = CONTRIBUTIONS.iter().map(|c| c.to_string()).collect();
        expected.sort();
        assert_eq!(ids, expected);
    }
}
