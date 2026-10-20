//! Unreal Farm: cook, package and build a project on **another machine** of this account.
//!
//! The Tier 1–2 plugins run where the session runs. A cook does not want to run there — it wants the
//! build box — and a run started on the build box has to be watchable from the session that asked
//! for it. This router is the thin half: every tool names a `machineId`, and the call is forwarded to
//! that machine's `cadre.unreal-build` service through [`crate::peer`]. The log parsing, the run
//! records and the exclusive per-project lock are all the answering side's and stay there.
//!
//! # The authorization rule this router exists to enforce
//!
//! A peer call is made **as this daemon's account** (see `crate::peer`'s module docs — the relay
//! stamps the calling principal, and the answerer resolves *that user's* role on itself). The
//! account is normally the machine owner, so a call relayed from here arrives on the build box with
//! owner rights whatever the caller had. A collaborator on this machine would then be able to cook,
//! stop and repackage the owner's build box through a plugin that looked harmless.
//!
//! So every method here requires **owner** on the calling session's workspace, reads included:
//! `run.status` is not public to a viewer if the peer's ledger is the owner's. The refusal names the
//! reason rather than saying "forbidden", because the fix (ask the owner, or run it on this machine)
//! is not obvious from the failure.
//!
//! # The workspace is the *answering* machine's
//!
//! `projectId` is resolved by the answering daemon inside the directory it is given, so the
//! directory must be one that exists on **that** machine. `remoteWorkspace` names it; omitted, the
//! caller's own workspace path is used, which is right for the ordinary case where both machines
//! hold the same checkout at the same path (the shared-mount and same-drive-letter cases) and wrong
//! otherwise — the peer then refuses with `no-workspace`, which is the honest answer rather than a
//! guess. The peer must also be able to authorize that path for the account, so it has to be a
//! registered project there or inside a root the answering daemon serves.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, Role};
use serde_json::{json, Value};

use crate::asset_studio::{StudioAuthorizer, StudioError, StudioResult};
use crate::peer::{PeerCalls, PeerError, PeerRequest, DEFAULT_TIMEOUT};

pub const PLUGIN_ID: &str = "cadre.unreal-farm";

/// The service on the answering machine. A farm call is that service's call, addressed elsewhere.
const PEER_PLUGIN: &str = "cadre.unreal-build";
const PEER_CONTRIBUTION: &str = "cadre.unreal-build.service";

/// Every method this router answers, and whether it changes something **on the peer**.
///
/// The write bit is what makes an agent's tool call ask a person first (`plugins::ServicePlugin::
/// writes`). It is deliberately the peer's classification rather than a local one: `run.status`
/// writes nothing anywhere, and `cook.start` writes a cook directory on another machine.
const METHODS: &[(&str, bool)] = &[
    ("machines", false),
    ("build.start", true),
    ("cook.start", true),
    ("package.start", true),
    ("run.list", false),
    ("run.status", false),
    ("run.errors", false),
    ("run.log", false),
    ("run.cancel", true),
];

pub struct Router(Arc<Inner>);

struct Inner {
    authorizer: StudioAuthorizer,
    peers: Arc<dyn PeerCalls>,
    /// This daemon's own machine id, so a call naming it is answered with the reason rather than
    /// made to itself over the relay.
    machine_id: String,
    enabled: AtomicBool,
    generation: AtomicU64,
}

impl Router {
    #[must_use]
    pub fn new(
        authorizer: StudioAuthorizer,
        peers: Arc<dyn PeerCalls>,
        machine_id: impl Into<String>,
    ) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            peers,
            machine_id: machine_id.into(),
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }))
    }

    fn admitted(&self, generation: u64) -> StudioResult<()> {
        if !self.0.enabled.load(Ordering::SeqCst)
            || generation != self.0.generation.load(Ordering::SeqCst)
        {
            return Err(StudioError::new(
                "PLUGIN_DISABLED",
                "Unreal Farm was disabled. Open the plugin again.",
            ));
        }
        Ok(())
    }

    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
    ) -> StudioResult<Value> {
        self.admitted(generation)?;
        if is_relay_connection(ctx.connection_id()) {
            return Err(StudioError::denied(
                "local-only",
                "Unreal Farm is driven from this machine's own session, not over a relay.",
            ));
        }
        let Some((method, writes)) = METHODS
            .iter()
            .find(|(name, _)| *name == call.method.as_str())
            .copied()
        else {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                "Unknown Unreal Farm operation.",
            ));
        };
        if call.plugin_id != PLUGIN_ID || call.contribution_id != format!("{PLUGIN_ID}.service") {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                "Unknown Unreal Farm operation.",
            ));
        }
        let params = call.params.clone().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Err(bad_params());
        }
        // The caller is authorized **on this machine**, owner or nobody. See the module docs: the
        // peer acts as the account, so anything less than owner here would relay the owner's rights
        // to somebody the build box never granted them to. Reads are owner-gated too, because the
        // peer's run ledger is the owner's.
        let workspace = match self
            .0
            .authorizer
            .resolve_context(&call.context, &requester_of(ctx), FsAccess::Read)
            .await
        {
            Ok(workspace) if workspace.role == Role::Owner => workspace,
            outcome => {
                return Err(outcome.err().unwrap_or_else(|| {
                    StudioError::denied(
                        "owner-required",
                        "Unreal Farm runs cooks on other machines as this machine's account, so it \
                         is owner-only. Ask this machine's owner, or run the build on this machine \
                         with the Unreal Build tools.",
                    )
                }))
            }
        };
        self.admitted(generation)?;

        if method == "machines" {
            return Ok(json!({
                "machineId": self.0.machine_id,
                "machines": self.0.peers.machines().await.map_err(peer_error)?,
            }));
        }

        let machine_id = text(&params, "machineId")?;
        if machine_id == self.0.machine_id {
            return Err(StudioError::recoverable(
                "SAME_MACHINE",
                "That is this machine. Run it here with the Unreal Build tools, which skip the relay.",
            ));
        }
        let remote_workspace = params
            .get("remoteWorkspace")
            .and_then(Value::as_str)
            .filter(|path| !path.trim().is_empty())
            .map_or_else(|| workspace.root.clone(), str::to_owned);
        // Forwarded verbatim, minus the two fields that are this router's own addressing. Keeping
        // the rest opaque is what lets the peer's tools grow without a farm release.
        let mut forwarded = params.clone();
        if let Some(object) = forwarded.as_object_mut() {
            object.remove("machineId");
            object.remove("remoteWorkspace");
        }
        let result = self
            .0
            .peers
            .call(PeerRequest {
                machine_id: machine_id.to_owned(),
                workspace_path: Some(remote_workspace.clone()),
                plugin_id: PEER_PLUGIN.to_owned(),
                contribution_id: PEER_CONTRIBUTION.to_owned(),
                method: method.to_owned(),
                params: forwarded,
                timeout: DEFAULT_TIMEOUT,
            })
            .await
            .map_err(peer_error)?;
        self.admitted(generation)?;
        let result = retarget_next(result, machine_id);
        Ok(json!({
            "machineId": machine_id,
            "workspace": remote_workspace,
            "wrote": writes,
            "result": result,
        }))
    }
}

/// The peer's Unreal Build tool names, and the farm tool that does the same thing from here.
///
/// The peer's answers carry a `next` hint naming **its own** tools ("poll
/// unreal_build__build_status"). Followed from this side, that hint polls this machine's Unreal
/// Build, which has never heard of the run.
///
/// Matched as **whole tool names**, not substrings: `build` is a prefix of `build_status`,
/// `build_errors` and `build_log`, so a substring replace would depend on table order. A peer tool
/// with no farm twin (`build_info`, which describes the peer's engine) is left as it is.
const NEXT_TOOLS: &[(&str, &str)] = &[
    ("build", "build"),
    ("cook", "cook"),
    ("package", "package"),
    ("build_status", "build_status"),
    ("build_errors", "build_errors"),
    ("build_log", "build_log"),
    ("list_builds", "list_runs"),
    ("cancel_build", "cancel_build"),
];

const PEER_TOOL_PREFIX: &str = "unreal_build__";
const FARM_TOOL_PREFIX: &str = "unreal_farm__";

/// `text` with every `unreal_build__<tool>` that has a farm twin renamed to it, by whole name.
fn retarget_tool_names(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let in_name = |c: char| c.is_alphanumeric() || c == '_';
    while let Some(at) = rest.find(PEER_TOOL_PREFIX) {
        // A whole name on the left too: `x_unreal_build__build` is somebody else's identifier.
        let joined_left = rest[..at].chars().next_back().is_some_and(in_name)
            || out
                .chars()
                .next_back()
                .is_some_and(|c| at == 0 && in_name(c));
        out.push_str(&rest[..at]);
        let after = &rest[at + PEER_TOOL_PREFIX.len()..];
        let len = after.find(|c: char| !in_name(c)).unwrap_or(after.len());
        let name = &after[..len];
        let twin = if joined_left {
            None
        } else {
            NEXT_TOOLS.iter().find(|(peer, _)| *peer == name)
        };
        match twin {
            Some((_, farm)) => {
                out.push_str(FARM_TOOL_PREFIX);
                out.push_str(farm);
            }
            None => {
                out.push_str(PEER_TOOL_PREFIX);
                out.push_str(name);
            }
        }
        rest = &after[len..];
    }
    out.push_str(rest);
    out
}

/// `result` with its top-level `next` hint pointed at the farm tools and the machine the run is on.
fn retarget_next(mut result: Value, machine_id: &str) -> Value {
    if let Some(next) = result.get_mut("next") {
        if let Some(text) = next.as_str() {
            let text = retarget_tool_names(text);
            *next = Value::String(format!(
                "{text} The run is on machine {machine_id}: pass machineId {machine_id} to every \
                 unreal_farm__ call about it."
            ));
        }
    }
    result
}

/// A peer failure as the envelope an agent reads: its code, and a message that says what to do.
fn peer_error(error: PeerError) -> StudioError {
    let message = error.message();
    match error {
        // The peer answered and declined: that is the service's own refusal, kept recoverable so a
        // wrong project id does not read as a broken plugin.
        PeerError::Failed { code, .. } => StudioError {
            code,
            recoverable: true,
            ..StudioError::new("", message)
        },
        // Everything else is this bridge failing to reach or be heard by the peer.
        other => StudioError::recoverable(other.code(), message),
    }
}

impl crate::plugins::ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }

    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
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

    fn writes(&self, method: &str) -> Option<bool> {
        METHODS
            .iter()
            .find(|(name, _)| *name == method)
            .map(|(_, writes)| *writes)
    }
}

impl Clone for Router {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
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
    StudioError::new(
        "INVALID_PARAMS",
        "The Unreal Farm request is malformed. It needs a machineId from machines.",
    )
}

#[cfg(test)]
mod tests;
