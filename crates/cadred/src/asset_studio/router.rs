//! `plugin.call` for the Asset Studio: settle the identity, authorise, forward to the service.
//!
//! Native subscription image methods run in Rust; other methods forward to the plugin service.
//! A forwarded call's `params` and the service's answer are
//! `serde_json::Value` and travel untouched, wrapped as `{ ok: true, value }` or
//! `{ ok: false, error }` in `plugin.result` — the shape the upstream package's own client
//! expects. Three methods are special because bytes are involved: `getProject` mints a preview
//! capability per version, `export`/`exportPack`/`downloadToken` mint one for the file they name,
//! and `download` redeems one as binary frames. `plugin.error` is reserved for a call that could
//! not be routed at all ([`reply_unroutable`]).
//!
//! Ordering rule: **authorise, then frame**. Nothing below an authorisation failure runs.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_fs::{FsAccess, ReplyContext};
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, PluginCall, PluginError, PluginResult,
};
use serde::{Deserialize, Serialize};

use super::authz::{StudioAuthorizer, Workspace};
use super::credentials::StudioCredentials;
use super::supervisor::{ServiceLocator, ServiceReply, Supervisor};
use super::tokens::{DownloadToken, DownloadTokens, ServiceFacts, TokenCaller, TOKEN_TTL_MS};
use super::{StudioError, StudioResult};

pub const ASSET_STUDIO_PLUGIN_ID: &str = "cadre.asset-studio";
pub const ASSET_STUDIO_SERVICE_CONTRIBUTION: &str = "cadre.asset-studio.service";
pub const ASSET_STUDIO_EDITOR_CONTRIBUTION: &str = "cadre.asset-studio.editor";
/// `BinaryFrameHeader.type` for download content — the one binary stream this plugin has.
pub const ASSET_STUDIO_DOWNLOAD_CHUNK: &str = "plugin.asset-studio.download.chunk";
/// Under the relay's 1 MiB socket cap once base64-wrapped, with room for the envelope.
pub const DOWNLOAD_CHUNK_BYTES: usize = 256 * 1024;
/// One `readDownload` window; the service caps its own reads at this too.
const SERVICE_READ_BYTES: u64 = 4 * 1024 * 1024;

pub const CONTRIBUTIONS: [&str; 2] = [
    ASSET_STUDIO_SERVICE_CONTRIBUTION,
    ASSET_STUDIO_EDITOR_CONTRIBUTION,
];

/// The verbs the service implements, and which of them spend disk, credit or history.
pub const METHODS: &[&str] = &[
    "sprite.targets",
    "sprite.import",
    "nativeImages.readiness",
    "nativeImages.start",
    "nativeImages.list",
    "nativeImages.get",
    "nativeImages.cancel",
    "nativeImages.discard",
    "nativeImages.read",
    "nativeImages.place",
    "transfer.assemble",
    "resource.list",
    "resource.inspect",
    "resource.state",
    "resource.download",
    "resource.save",
    "document.history",
    "document.download",
    "document.save",
    "readiness",
    "providerModels",
    "estimate",
    "listProjects",
    "createProject",
    "getProject",
    "renameProject",
    "archiveProject",
    "saveCanvas",
    "importPath",
    "accept",
    "createAsset",
    "editAsset",
    "startOperation",
    "getOperation",
    "cancelOperation",
    "export",
    "exportPack",
    "downloadToken",
    "download",
];
const WRITE_METHODS: &[&str] = &[
    "sprite.import",
    "nativeImages.readiness",
    "nativeImages.start",
    "nativeImages.cancel",
    "nativeImages.discard",
    "nativeImages.place",
    "transfer.assemble",
    // Spends nothing, but sends the owner's key to the provider: not for a read-only viewer.
    "providerModels",
    "resource.save",
    "document.save",
    "createProject",
    "renameProject",
    "archiveProject",
    "saveCanvas",
    "importPath",
    "accept",
    "createAsset",
    "editAsset",
    "startOperation",
    "cancelOperation",
    "export",
    "exportPack",
];
/// The verbs handed a credential: the three that call a paid provider, and the key check
/// (`providerModels`), which asks the provider which models that key can call. Every one is a
/// write, so a read-only caller never makes the daemon use the key.
const CREDENTIAL_METHODS: &[&str] = &[
    "createAsset",
    "editAsset",
    "startOperation",
    "providerModels",
];

/// Whether `op` is handed the provider credential. Everything else sees only its presence.
#[must_use]
fn hands_credential(op: &str) -> bool {
    CREDENTIAL_METHODS.contains(&op)
}

#[must_use]
pub fn access_of(method: &str) -> FsAccess {
    if WRITE_METHODS.contains(&method) {
        FsAccess::Write
    } else {
        FsAccess::Read
    }
}

/// `<state_dir>/asset-studio.json`. Every field optional; the defaults are the upstream package's.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StudioConfig {
    pub provider: String,
    pub base_url: Option<String>,
    pub model: Option<String>,
    /// The provider profile id/name, or the environment variable, the credential is read from.
    pub credential_profile: String,
    pub max_bytes: u64,
    pub max_concurrent: u32,
    /// The plugin's "ask above" setting, in USD, as the settings form stored it: a string, which
    /// the service parses (and reads as 0, always ask, when it is not a number). Typed as a string
    /// so a malformed value cannot fail this whole file's parse and reset every other setting.
    pub confirm_above_usd: Option<String>,
}

impl Default for StudioConfig {
    fn default() -> Self {
        Self {
            provider: "openai-compatible".into(),
            base_url: None,
            model: None,
            credential_profile: "OPENAI_API_KEY".into(),
            max_bytes: 20 * 1024 * 1024,
            max_concurrent: 2,
            confirm_above_usd: None,
        }
    }
}

impl StudioConfig {
    #[must_use]
    pub fn read(state_dir: &Path) -> Self {
        std::fs::read_to_string(state_dir.join("cadre.asset-studio.json"))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    /// What the service is told, with the credential's **presence** and never the credential.
    fn for_service(&self, credential_present: bool) -> serde_json::Value {
        let mut value = serde_json::to_value(self).unwrap_or_default();
        value["credentialPresent"] = credential_present.into();
        value
    }
}

/// Who a call resolved to, once identity and authorisation are both settled.
#[derive(Clone, Debug)]
pub struct Caller {
    pub workspace: Workspace,
    pub session_id: Option<String>,
    pub connection_id: String,
    /// The enable generation the caller was admitted under — carried, never re-read.
    pub generation: u64,
}

#[derive(Clone)]
pub struct Router {
    inner: Arc<Inner>,
}

struct Inner {
    native_images: Arc<super::native_images::NativeImages>,
    authorizer: StudioAuthorizer,
    supervisor: Arc<Supervisor>,
    credentials: StudioCredentials,
    tokens: Arc<DownloadTokens>,
    state_dir: PathBuf,
    now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    sweeper: std::sync::OnceLock<()>,
}

impl std::fmt::Debug for Router {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Router")
            .field("tokens", &self.inner.tokens)
            .finish_non_exhaustive()
    }
}

impl Router {
    /// The production router: a supervisor whose child runs on whatever Node `node_runtime`
    /// resolves, from wherever `locate` says the plugin's package is at each spawn.
    #[must_use]
    pub fn new(
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
        locate: ServiceLocator,
    ) -> Self {
        let launcher = Arc::new(super::supervisor::NodeLauncher::new(
            node_runtime,
            ASSET_STUDIO_PLUGIN_ID,
            locate,
        ));
        Self::with_supervisor(authorizer, state_dir, Arc::new(Supervisor::new(launcher)))
    }

    #[must_use]
    pub fn with_supervisor(
        authorizer: StudioAuthorizer,
        state_dir: impl Into<PathBuf>,
        supervisor: Arc<Supervisor>,
    ) -> Self {
        let state_dir = state_dir.into();
        Self {
            inner: Arc::new(Inner {
                native_images: super::native_images::NativeImages::new(state_dir.clone()),
                authorizer,
                supervisor,
                credentials: StudioCredentials::new(state_dir.clone()),
                tokens: Arc::new(DownloadTokens::default()),
                state_dir,
                now_ms: Arc::new(|| chrono::Utc::now().timestamp_millis()),
                sweeper: std::sync::OnceLock::new(),
            }),
        }
    }

    /// Share the daemon's own credential store, so a key pasted on the Providers page is the one
    /// the next operation runs with. Set before the router is shared.
    #[must_use]
    pub fn with_credentials(mut self, credentials: StudioCredentials) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("set before the router is shared")
            .credentials = credentials;
        self
    }

    #[must_use]
    pub fn with_clock(mut self, now_ms: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("set before the router is shared")
            .now_ms = now_ms;
        self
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

    pub fn on_disconnect(&self, connection_id: &str) {
        self.inner.tokens.drop_connection(connection_id);
    }

    /// Expire capabilities and stop an idle child. Returns how many capabilities went.
    pub async fn sweep(&self) -> usize {
        let reclaimed = self.inner.tokens.sweep((self.inner.now_ms)());
        let _ = self.inner.supervisor.stop_if_idle().await;
        reclaimed
    }

    /// The plugin was turned off: revoke every capability and stop the child. Files stay.
    pub fn disable(&self) {
        self.inner.supervisor.disable();
        self.inner.native_images.disable();
        self.inner.tokens.revoke_all();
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
            let period =
                std::time::Duration::from_millis(u64::try_from(TOKEN_TTL_MS / 4).unwrap_or(75_000));
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(period);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    ticker.tick().await;
                    router.sweep().await;
                }
            });
        }
    }

    /// Resolve, authorise, run, answer — reading the generation fresh. Tests and direct callers only;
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
            Ok(caller) => self.dispatch(&call, &caller, ctx.as_ref()).await,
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
        if call.plugin_id != ASSET_STUDIO_PLUGIN_ID {
            return Err(StudioError::denied(
                "no-policy",
                "That call is not addressed to the Asset Studio.",
            ));
        }
        if !CONTRIBUTIONS.contains(&call.contribution_id.as_str()) {
            return Err(StudioError::denied(
                "no-policy",
                "The Asset Studio has no such contribution.",
            ));
        }
        let session_id = call.context.session_id.clone();
        let requester = cadre_fs::requester_of(ctx);
        let workspace = self
            .inner
            .authorizer
            .resolve_context(&call.context, &requester, access_of(&call.method))
            .await?;
        Ok(Caller {
            workspace,
            session_id,
            connection_id: ctx.connection_id().to_string(),
            generation,
        })
    }

    async fn dispatch(
        &self,
        call: &PluginCall,
        caller: &Caller,
        ctx: &dyn ReplyContext,
    ) -> StudioResult<serde_json::Value> {
        let method = call.method.as_str();
        if !METHODS.contains(&method) {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                format!("The Asset Studio has no '{method}' method."),
            ));
        }
        let params = call.params.clone().unwrap_or(serde_json::Value::Null);
        if method.starts_with("nativeImages.") {
            return self
                .inner
                .native_images
                .call(
                    &caller.workspace.root,
                    method,
                    params,
                    Arc::clone(&self.inner.supervisor),
                    caller.generation,
                )
                .await;
        }
        match method {
            "getProject" => self.get_project(caller, call, params).await,
            "resource.download" | "document.download" | "export" | "exportPack"
            | "downloadToken" => {
                let token = self.mint(caller, call, method, params).await?;
                Ok(serde_json::to_value(token).unwrap_or_default())
            }
            "download" => self.download(caller, call, params, ctx).await,
            _ => Ok(self
                .service(caller, method, params, Vec::new())
                .await?
                .value),
        }
    }

    /// One frame to the child. Everything authorisation decided is in the workspace and the write
    /// bit; the credential travels only for the verbs that spend it.
    async fn service(
        &self,
        caller: &Caller,
        op: &str,
        params: serde_json::Value,
        blob: Vec<u8>,
    ) -> StudioResult<ServiceReply> {
        crate::toolbox_custody::check(Path::new(&caller.workspace.root), &params)?;
        let config = StudioConfig::read(&self.inner.state_dir);
        let configured_secret = self.inner.credentials.resolve(&config.credential_profile);
        let secret = if hands_credential(op) {
            configured_secret.clone()
        } else {
            None
        };
        let mut service_config = config.for_service(configured_secret.is_some());
        let revision = crate::gear_zero_api::digest(
            &serde_json::to_vec(&(config, configured_secret.as_deref().map(str::trim))).unwrap(),
        );
        if params
            .get("expectedProviderRevision")
            .is_some_and(|expected| expected.as_str() != Some(revision.as_str()))
        {
            return Err(StudioError::recoverable(
                "PROVIDER_CHANGED",
                "The configured image provider or credential changed. Review the request again.",
            ));
        }
        service_config["providerRevision"] = serde_json::json!(revision);
        let body = serde_json::json!({"config":service_config,"params":params});
        self.inner
            .supervisor
            .call(
                caller.generation,
                op,
                &caller.workspace.root,
                caller.workspace.can_write(),
                body,
                secret,
                blob,
            )
            .await
    }

    fn token_caller(&self, caller: &Caller, call: &PluginCall, epoch: u64) -> TokenCaller {
        TokenCaller {
            connection_id: caller.connection_id.clone(),
            session_id: caller.session_id.clone(),
            workspace: caller.workspace.root.clone(),
            plugin_id: call.plugin_id.clone(),
            contribution_id: call.contribution_id.clone(),
            instance_id: call.instance_id.clone(),
            service_epoch: epoch,
        }
    }

    fn issue(
        &self,
        caller: &Caller,
        call: &PluginCall,
        epoch: u64,
        facts: &ServiceFacts,
    ) -> StudioResult<DownloadToken> {
        let ceiling = StudioConfig::read(&self.inner.state_dir)
            .max_bytes
            .saturating_mul(8);
        self.inner.tokens.issue(
            &self.token_caller(caller, call, epoch),
            &caller.workspace.root,
            facts,
            ceiling,
            (self.inner.now_ms)(),
        )
    }

    /// `getProject`: the service answers `{ project, previews: [facts] }`; the client receives
    /// `{ project, previews: { versionId: token } }`.
    async fn get_project(
        &self,
        caller: &Caller,
        call: &PluginCall,
        params: serde_json::Value,
    ) -> StudioResult<serde_json::Value> {
        #[derive(Deserialize)]
        struct Answer {
            project: serde_json::Value,
            #[serde(default)]
            previews: Vec<ServiceFacts>,
        }
        let answered = self
            .service(caller, "getProject", params, Vec::new())
            .await?;
        let answer: Answer = decode(answered.value)?;
        let mut previews = serde_json::Map::new();
        for facts in &answer.previews {
            let Some(version_id) = facts.target.get("versionId").and_then(|v| v.as_str()) else {
                continue;
            };
            let token = self.issue(caller, call, answered.epoch, facts)?;
            previews.insert(
                version_id.to_string(),
                serde_json::to_value(token).unwrap_or_default(),
            );
        }
        Ok(serde_json::json!({ "project": answer.project, "previews": previews }))
    }

    async fn mint(
        &self,
        caller: &Caller,
        call: &PluginCall,
        method: &str,
        params: serde_json::Value,
    ) -> StudioResult<DownloadToken> {
        let answered = self.service(caller, method, params, Vec::new()).await?;
        let facts: ServiceFacts = decode(answered.value)?;
        self.issue(caller, call, answered.epoch, &facts)
    }

    /// `download`: redeem, then read the file through the service one window at a time and
    /// forward it as 256 KiB frames. The daemon never holds more than a window.
    async fn download(
        &self,
        caller: &Caller,
        call: &PluginCall,
        params: serde_json::Value,
        ctx: &dyn ReplyContext,
    ) -> StudioResult<serde_json::Value> {
        if !ctx.supports_binary() {
            return Err(StudioError::denied(
                "no-binary-channel",
                "This connection cannot carry bulk payloads.",
            ));
        }
        let token = params
            .get("token")
            .and_then(|t| t.as_str())
            .unwrap_or_default();
        let epoch = self.inner.supervisor.epoch();
        let record = self.inner.tokens.redeem(
            token,
            &self.token_caller(caller, call, epoch),
            (self.inner.now_ms)(),
        )?;
        if record.workspace != caller.workspace.root {
            return Err(StudioError::recoverable(
                "DOWNLOAD_INVALID",
                "Download token is invalid or expired.",
            ));
        }
        let mut stream = DownloadStream::new(ctx, call);
        let mut offset = 0u64;
        while offset < record.byte_length {
            let length = SERVICE_READ_BYTES.min(record.byte_length - offset);
            let window =
                serde_json::json!({ "target": record.target, "offset": offset, "length": length });
            let answered = self
                .service(caller, "readDownload", window, Vec::new())
                .await?;
            if answered.epoch != epoch {
                return Err(StudioError::recoverable(
                    "DOWNLOAD_INVALID",
                    "The download was interrupted by a service restart.",
                ));
            }
            let got = answered.blob.len() as u64;
            if got > length {
                return Err(StudioError::new(
                    "INTERNAL_ERROR",
                    "The service answered with more bytes than were asked for.",
                ));
            }
            offset += got;
            stream.push(&answered.blob);
            if got < length {
                break; // the file shrank since the mint; send what is there
            }
        }
        let (chunks, byte_length) = stream.finish();
        Ok(
            serde_json::json!({ "filename": record.filename, "mime": record.mime, "byteLength": byte_length, "chunks": chunks }),
        )
    }
}

fn decode<T: for<'de> Deserialize<'de>>(value: serde_json::Value) -> StudioResult<T> {
    serde_json::from_value(value).map_err(|error| {
        StudioError::new(
            "INTERNAL_ERROR",
            format!("The Asset Studio service answered with something unexpected: {error}"),
        )
    })
}

/// Bytes in, [`DOWNLOAD_CHUNK_BYTES`] frames out, the last one marked `final`. Frames precede the
/// result, which states how many there were. An empty file sends none and reports `chunks: 0`.
pub(crate) struct DownloadStream<'a> {
    ctx: &'a dyn ReplyContext,
    call: &'a PluginCall,
    pending: Vec<u8>,
    seq: i64,
    sent: u64,
}

impl<'a> DownloadStream<'a> {
    pub(crate) fn new(ctx: &'a dyn ReplyContext, call: &'a PluginCall) -> Self {
        Self {
            ctx,
            call,
            pending: Vec::new(),
            seq: 0,
            sent: 0,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        while self.pending.len() > DOWNLOAD_CHUNK_BYTES {
            let chunk: Vec<u8> = self.pending.drain(..DOWNLOAD_CHUNK_BYTES).collect();
            self.emit(&chunk, false);
        }
    }

    pub(crate) fn finish(mut self) -> (i64, u64) {
        if !self.pending.is_empty() {
            let last = std::mem::take(&mut self.pending);
            self.emit(&last, true);
        }
        (self.seq, self.sent)
    }

    fn emit(&mut self, chunk: &[u8], final_frame: bool) {
        self.ctx.reply_binary(
            BinaryFrameHeader {
                r#type: ASSET_STUDIO_DOWNLOAD_CHUNK.to_string(),
                request_id: self.call.request_id.clone().unwrap_or_default(),
                machine_id: Some(self.call.context.machine_id.clone()),
                session_id: self.call.context.session_id.clone(),
                seq: Some(self.seq),
                r#final: Some(final_frame),
                content_type: Some("application/octet-stream".to_string()),
                cols: None,
                error: None,
                rows: None,
                truncated: None,
            },
            chunk,
        );
        self.seq += 1;
        self.sent += chunk.len() as u64;
    }
}

/// `plugin.result` carrying `{ ok: true, value }` or `{ ok: false, error }` — the studio's own
/// vocabulary, which its UI matches on (`code`, `recoverable`, `denial`). Shared with
/// `crate::plugins::node_service`, whose frames map the same envelope onto their own results.
pub(crate) fn reply(
    ctx: &dyn ReplyContext,
    call: &PluginCall,
    outcome: StudioResult<serde_json::Value>,
) {
    let result = match outcome {
        Ok(value) => serde_json::json!({ "ok": true, "value": value }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    ctx.reply(DaemonEvent::PluginResult(PluginResult {
        r#type: PluginResult::TYPE.to_string(),
        request_id: call.request_id.clone(),
        context: call.context.clone(),
        plugin_id: call.plugin_id.clone(),
        contribution_id: call.contribution_id.clone(),
        instance_id: call.instance_id.clone(),
        result: Some(result),
    }));
}

/// A call this daemon cannot route at all — no such plugin, or the plugin is disabled.
pub fn reply_unroutable(ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
    ctx.reply(DaemonEvent::PluginError(PluginError {
        r#type: PluginError::TYPE.to_string(),
        request_id: call.request_id.clone(),
        context: call.context.clone(),
        plugin_id: call.plugin_id.clone(),
        contribution_id: call.contribution_id.clone(),
        instance_id: call.instance_id.clone(),
        message: message.to_string(),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::PluginContextRef;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Wire {
        events: Mutex<Vec<DaemonEvent>>,
        frames: Mutex<Vec<(BinaryFrameHeader, usize)>>,
    }

    impl ReplyContext for Wire {
        fn connection_id(&self) -> &str {
            "c1"
        }
        fn reply(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
        }
        fn supports_binary(&self) -> bool {
            true
        }
        fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
            self.frames.lock().unwrap().push((header, payload.len()));
        }
    }

    fn call(method: &str) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.to_string(),
            context: PluginContextRef {
                workspace_path: None,
                machine_id: "m1".into(),
                session_id: Some("s1".into()),
            },
            plugin_id: ASSET_STUDIO_PLUGIN_ID.into(),
            contribution_id: ASSET_STUDIO_EDITOR_CONTRIBUTION.into(),
            instance_id: Some("tab-1".into()),
            method: method.into(),
            params: None,
            request_id: Some("req-1".into()),
        }
    }

    #[test]
    fn the_access_split_includes_workspace_writes_and_keeps_browsing_read_only() {
        let writes = METHODS
            .iter()
            .filter(|m| access_of(m) == FsAccess::Write)
            .count();
        assert_eq!(writes, 22);
        assert_eq!(access_of("sprite.targets"), FsAccess::Read);
        assert_eq!(access_of("sprite.import"), FsAccess::Write);
        assert!(!hands_credential("sprite.import"));
        assert_eq!(access_of("nativeImages.start"), FsAccess::Write);
        assert_eq!(access_of("nativeImages.read"), FsAccess::Read);
        assert_eq!(access_of("nativeImages.place"), FsAccess::Write);
        assert_eq!(access_of("resource.list"), FsAccess::Read);
        assert_eq!(access_of("resource.save"), FsAccess::Write);
        assert_eq!(access_of("document.save"), FsAccess::Write);
        assert_eq!(access_of("download"), FsAccess::Read);
        assert_eq!(access_of("export"), FsAccess::Write);
        assert!(CREDENTIAL_METHODS.iter().all(|m| WRITE_METHODS.contains(m)));
    }

    #[test]
    fn the_key_check_is_handed_the_key_as_a_write_and_the_estimate_is_not() {
        assert!(METHODS.contains(&"providerModels"));
        assert!(hands_credential("providerModels"));
        assert_eq!(access_of("providerModels"), FsAccess::Write);
        assert!(METHODS.contains(&"estimate"));
        assert!(!hands_credential("estimate"));
        assert_eq!(access_of("estimate"), FsAccess::Read);
        assert!(!hands_credential("readiness"));
    }

    #[test]
    fn the_ask_above_setting_reaches_the_service_and_a_bad_one_does_not_reset_the_rest() {
        let dir =
            std::env::temp_dir().join(format!("cadre-studio-threshold-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("cadre.asset-studio.json"),
            r#"{"model":"gpt-image-2","confirmAboveUsd":"lots"}"#,
        )
        .unwrap();
        let config = StudioConfig::read(&dir);
        assert_eq!(config.model.as_deref(), Some("gpt-image-2"));
        let wire = config.for_service(false);
        assert_eq!(wire["confirmAboveUsd"], "lots");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_studio_failure_is_a_result_and_an_unroutable_call_is_an_error() {
        let wire = Wire::default();
        reply(
            &wire,
            &call("x"),
            Err(StudioError::denied("read-only-role", "no")),
        );
        reply(&wire, &call("listProjects"), Ok(serde_json::json!([])));
        reply_unroutable(&wire, &call("listProjects"), "off");
        let events = wire.events.lock().unwrap();
        let DaemonEvent::PluginResult(denied) = &events[0] else {
            panic!("{:?}", events[0])
        };
        let result = denied.result.clone().unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"]["code"], "FORBIDDEN");
        assert_eq!(result["error"]["denial"], "read-only-role");
        assert_eq!(denied.request_id.as_deref(), Some("req-1"));
        let DaemonEvent::PluginResult(ok) = &events[1] else {
            panic!("{:?}", events[1])
        };
        assert_eq!(
            ok.result.clone().unwrap(),
            serde_json::json!({ "ok": true, "value": [] })
        );
        let DaemonEvent::PluginError(error) = &events[2] else {
            panic!("{:?}", events[2])
        };
        assert_eq!(error.message, "off");
    }

    #[test]
    fn a_download_streams_in_chunks_and_ends_final() {
        let wire = Wire::default();
        let call = call("download");
        let mut stream = DownloadStream::new(&wire, &call);
        stream.push(&vec![1u8; DOWNLOAD_CHUNK_BYTES * 2]);
        stream.push(&[2u8; 10]);
        let (chunks, sent) = stream.finish();
        assert_eq!((chunks, sent), (3, DOWNLOAD_CHUNK_BYTES as u64 * 2 + 10));
        let frames = wire.frames.lock().unwrap();
        assert_eq!(
            frames
                .iter()
                .map(|(h, n)| (h.seq, h.r#final, *n))
                .collect::<Vec<_>>(),
            vec![
                (Some(0), Some(false), DOWNLOAD_CHUNK_BYTES),
                (Some(1), Some(false), DOWNLOAD_CHUNK_BYTES),
                (Some(2), Some(true), 10),
            ]
        );
        assert_eq!(frames[0].0.r#type, ASSET_STUDIO_DOWNLOAD_CHUNK);
        assert_eq!(frames[0].0.session_id.as_deref(), Some("s1"));
        let empty = DownloadStream::new(&wire, &call).finish();
        assert_eq!(empty, (0, 0));
    }

    #[test]
    fn the_config_defaults_and_hides_the_credential() {
        let dir = std::env::temp_dir().join(format!("cadre-studio-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("cadre.asset-studio.json"),
            r#"{"provider":"deterministic","maxBytes":1024}"#,
        )
        .unwrap();
        let config = StudioConfig::read(&dir);
        assert_eq!(
            (
                config.provider.as_str(),
                config.max_bytes,
                config.max_concurrent
            ),
            ("deterministic", 1024, 2)
        );
        let wire = config.for_service(true);
        assert_eq!(wire["credentialPresent"], true);
        assert_eq!(wire["credentialProfile"], "OPENAI_API_KEY");
        assert!(wire.get("secret").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
