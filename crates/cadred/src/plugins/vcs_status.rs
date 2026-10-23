//! Per-file VCS status from VCS **plugins** (owner, 2026-10-21: VCS status is the VCS plugins' job).
//!
//! A package declares `vcsStatus: { kinds, method, version }` in its manifest -- the host contract
//! `cadre.vcsStatusProvider@1` (`VCS_STATUS_CONTRACT` in `packages/protocol/src/plugins.ts`). For a
//! checkout of one of those kinds, the daemon calls that method on the package's own service with
//! `{ root, kind, ignored }`, through the same enable / block / scope checks a frame's call gets, and
//! the plugin answers `{ applies, files?, error? }`.
//!
//! **Order.** Every enabled package that claims the kind is asked in roster (id) order, and the first
//! that says `applies: true` answers. `applies: false` -- not a checkout of mine, my tool is not
//! configured -- passes to the next, and to the daemon's built-in provider after the last. That is
//! the forge routers' `applies` answer (`forges.rs`), for the same reason: whether a provider
//! applies depends on the root, which only the provider can judge.
//!
//! The call is made as the **owner** (a non-`relay:` connection id), as an agent tool's is: status is
//! read by the daemon for its own watcher and for `vcs.status`, whose caller was already authorized
//! by the request that asked.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_daemon_support::projects::FileStatusSource;
use cadre_protocol::generated::{
    DaemonEvent, FileStatusEntry, PluginCall, PluginContextRef, PluginContribution,
};
use serde_json::{json, Value};

use super::PluginsShared;

/// How long one plugin may take to answer. A watcher refresh waits on it, so it is short: a status
/// that takes longer than this is a broken or overloaded server, and the list is left out.
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);

/// The contract version this daemon speaks.
const CONTRACT_VERSION: semver::Version = semver::Version::new(1, 0, 0);

/// One package that claims a kind: who it is and what to call.
struct Provider {
    plugin_id: String,
    plugin_name: String,
    contribution_id: String,
    method: String,
}

pub struct PluginVcsStatus {
    shared: Arc<PluginsShared>,
    machine_id: String,
}

impl PluginVcsStatus {
    #[must_use]
    pub fn new(shared: Arc<PluginsShared>, machine_id: String) -> Self {
        Self { shared, machine_id }
    }

    /// The enabled packages that claim `kind`, in roster order, each with its service contribution
    /// id and the method to call.
    fn providers_for(&self, kind: &str) -> Vec<Provider> {
        let roster = self.shared.roster();
        let mut found = Vec::new();
        for package in roster.packages.values() {
            let manifest = &package.manifest;
            let Some(claim) = manifest.vcs_status.as_ref() else {
                continue;
            };
            if !claim.kinds.iter().any(|claimed| claimed == kind) {
                continue;
            }
            if !speaks_contract(&claim.version) || !self.shared.plugin_enabled(&manifest.id) {
                continue;
            }
            let service =
                manifest
                    .contributions
                    .iter()
                    .find_map(|contribution| match contribution {
                        PluginContribution::PluginContributionService(service) => {
                            Some(service.id.clone())
                        }
                        _ => None,
                    });
            if let Some(contribution_id) = service {
                found.push(Provider {
                    plugin_id: manifest.id.clone(),
                    plugin_name: manifest.name.clone(),
                    contribution_id,
                    method: claim.method.clone(),
                });
            }
        }
        found
    }

    /// Ask one provider. `None` is "not mine" (or not callable); `Some` is its answer.
    async fn ask(
        &self,
        provider: &Provider,
        kind: &str,
        root: &Path,
        ignored: bool,
    ) -> Option<Result<Vec<FileStatusEntry>, String>> {
        let Provider {
            plugin_id,
            plugin_name,
            contribution_id,
            method,
        } = provider;
        let request_id = format!("vcs-status-{}", uuid::Uuid::new_v4().simple());
        let call = PluginCall {
            r#type: PluginCall::TYPE.to_string(),
            context: PluginContextRef {
                machine_id: self.machine_id.clone(),
                session_id: None,
                workspace_path: Some(root.to_string_lossy().into_owned()),
            },
            contribution_id: contribution_id.clone(),
            instance_id: Some("vcs-status".to_owned()),
            method: method.clone(),
            params: Some(json!({
                "root": root.to_string_lossy(),
                "kind": kind,
                "ignored": ignored,
            })),
            plugin_id: plugin_id.clone(),
            request_id: Some(request_id.clone()),
        };
        let service = self.shared.service(plugin_id)?;
        if self.shared.blocked_refusal(plugin_id).is_some()
            || self.shared.scope_refusal(&call).is_some()
        {
            return None;
        }
        let generation = service.generation();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let ctx: Arc<dyn cadre_fs::ReplyContext> = Arc::new(StatusReply {
            connection_id: format!("vcs-status:{plugin_id}"),
            request_id,
            answer: Mutex::new(Some(tx)),
        });
        let cancel = Arc::new(tokio::sync::Notify::new());
        tokio::spawn(service.handle_cancellable(call, ctx, generation, Arc::clone(&cancel)));
        match tokio::time::timeout(STATUS_TIMEOUT, rx).await {
            Ok(Ok(event)) => answer_of(event, plugin_name),
            Ok(Err(_)) => Some(Err(format!("{plugin_name} did not answer."))),
            // Given up on: tell the service to stop the `git` or `p4` it is running. `notify_one`
            // keeps the permit if the call has not reached its read yet.
            Err(_) => {
                cancel.notify_one();
                Some(Err(format!(
                    "{plugin_name} did not answer within {} seconds.",
                    STATUS_TIMEOUT.as_secs()
                )))
            }
        }
    }
}

#[async_trait::async_trait]
impl FileStatusSource for PluginVcsStatus {
    async fn file_statuses(
        &self,
        kind: &str,
        root: &Path,
        ignored: bool,
    ) -> Option<Result<Vec<FileStatusEntry>, String>> {
        for provider in self.providers_for(kind) {
            if let Some(answer) = self.ask(&provider, kind, root, ignored).await {
                return Some(answer);
            }
        }
        None
    }

    fn claimed_kinds(&self) -> Vec<String> {
        let roster = self.shared.roster();
        let mut kinds: Vec<String> = Vec::new();
        for package in roster.packages.values() {
            let Some(claim) = package.manifest.vcs_status.as_ref() else {
                continue;
            };
            if !speaks_contract(&claim.version) || !self.shared.plugin_enabled(&package.manifest.id)
            {
                continue;
            }
            for kind in &claim.kinds {
                if !kinds.contains(kind) {
                    kinds.push(kind.clone());
                }
            }
        }
        kinds
    }
}

/// Whether a declared range admits this daemon's contract, read as `agentProvider`'s is: `^X.Y.Z`
/// and `>=X.Y.Z` only.
fn speaks_contract(range: &str) -> bool {
    let range = range.trim();
    let parse = |text: &str| semver::Version::parse(text).ok();
    if let Some(rest) = range.strip_prefix('^') {
        return parse(rest).is_some_and(|floor| {
            floor.major == CONTRACT_VERSION.major && CONTRACT_VERSION >= floor
        });
    }
    if let Some(rest) = range.strip_prefix(">=") {
        return parse(rest).is_some_and(|floor| CONTRACT_VERSION >= floor);
    }
    false
}

/// A plugin's `plugin.result` as a status answer: `None` for `applies: false`.
fn answer_of(
    event: DaemonEvent,
    plugin_name: &str,
) -> Option<Result<Vec<FileStatusEntry>, String>> {
    match event {
        DaemonEvent::PluginResult(result) => {
            let mut value = result.result.unwrap_or(Value::Null);
            // Node services answer through the generic envelope; a daemon router answers bare.
            if value.get("ok") == Some(&Value::Bool(false)) {
                let message = value
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .map_or_else(
                        || format!("{plugin_name} could not read the status."),
                        str::to_owned,
                    );
                return Some(Err(message));
            }
            if value.get("ok") == Some(&Value::Bool(true)) {
                value = value.get("value").cloned().unwrap_or(Value::Null);
            }
            // Only an explicit `applies: false` declines; a reply without a boolean `applies` is a
            // broken provider, reported rather than silently handed to the next one.
            match value.get("applies") {
                Some(Value::Bool(true)) => {}
                Some(Value::Bool(false)) => return None,
                _ => {
                    return Some(Err(format!(
                        "{plugin_name} answered without saying whether the folder is its own."
                    )))
                }
            }
            if let Some(error) = value.get("error").and_then(Value::as_str) {
                return Some(Err(error.to_owned()));
            }
            let files = value.get("files").cloned().unwrap_or_else(|| json!([]));
            Some(
                serde_json::from_value::<Vec<FileStatusEntry>>(files).map_err(|err| {
                    format!("{plugin_name} answered a status list this daemon cannot read: {err}")
                }),
            )
        }
        DaemonEvent::PluginError(error) => Some(Err(error.message)),
        _ => None,
    }
}

/// The reply context a status call is answered on: the first result or error for its own request.
struct StatusReply {
    connection_id: String,
    request_id: String,
    answer: Mutex<Option<tokio::sync::oneshot::Sender<DaemonEvent>>>,
}

impl cadre_fs::ReplyContext for StatusReply {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }

    fn reply(&self, event: DaemonEvent) {
        let ours = match &event {
            DaemonEvent::PluginResult(result) => {
                result.request_id.as_deref() == Some(&self.request_id)
            }
            DaemonEvent::PluginError(error) => {
                error.request_id.as_deref() == Some(&self.request_id)
            }
            _ => false,
        };
        if !ours {
            return;
        }
        if let Some(answer) = self
            .answer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            let _ = answer.send(event);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{FileEntryStatus, PluginError, PluginResult};

    const CALL: &str = r#"{ "context": { "machineId": "m" }, "contributionId": "cadre.git.service",
        "pluginId": "cadre.git", "requestId": "r" }"#;

    fn result(value: Value) -> DaemonEvent {
        let mut wire: Value = serde_json::from_str(CALL).expect("call");
        wire["type"] = json!("plugin.result");
        wire["result"] = value;
        DaemonEvent::PluginResult(serde_json::from_value::<PluginResult>(wire).expect("result"))
    }

    #[test]
    fn speaks_only_the_two_range_forms_that_admit_1_0_0() {
        assert!(speaks_contract("^1.0.0"));
        assert!(speaks_contract(">=1.0.0"));
        assert!(!speaks_contract("^2.0.0"));
        assert!(!speaks_contract("1.0.0"));
        assert!(!speaks_contract("^1.1.0"));
    }

    #[test]
    fn reads_an_answer_bare_or_in_the_node_envelope() {
        let files = json!([{ "path": "a.ts", "status": "added" }]);
        for value in [
            json!({ "applies": true, "files": files }),
            json!({ "ok": true, "value": { "applies": true, "files": files } }),
        ] {
            assert_eq!(
                answer_of(result(value), "Git"),
                Some(Ok(vec![FileStatusEntry {
                    path: "a.ts".into(),
                    status: FileEntryStatus::Added,
                }]))
            );
        }
    }

    /// Codex review, P2: a malformed reply is an error, not a silent decline.
    #[test]
    fn a_reply_without_applies_is_an_error_not_a_decline() {
        for value in [
            json!({}),
            json!(null),
            json!({ "files": [] }),
            json!({ "applies": "yes" }),
        ] {
            assert!(
                matches!(answer_of(result(value.clone()), "Git"), Some(Err(_))),
                "{value}"
            );
        }
    }

    #[test]
    fn not_mine_passes_and_an_error_is_reported() {
        assert_eq!(answer_of(result(json!({ "applies": false })), "Git"), None);
        assert_eq!(
            answer_of(
                result(json!({ "applies": true, "error": "p4 not found" })),
                "Perforce"
            ),
            Some(Err("p4 not found".into()))
        );
        assert_eq!(
            answer_of(
                result(json!({ "ok": false, "error": { "message": "boom" } })),
                "Perforce"
            ),
            Some(Err("boom".into()))
        );
        let mut wire: Value = serde_json::from_str(CALL).expect("call");
        wire["type"] = json!("plugin.error");
        wire["message"] = json!("turned off");
        let error =
            DaemonEvent::PluginError(serde_json::from_value::<PluginError>(wire).expect("error"));
        assert_eq!(answer_of(error, "Git"), Some(Err("turned off".into())));
    }
}
