//! Rewind into an unsent continuation. Source suspension is a delivery barrier; recovery and
//! idempotency live in a separate durable operation ledger so explicit resume cannot erase them.

use std::collections::BTreeMap;
use std::sync::Arc;

use cadre_protocol::generated::{
    BranchMethod, BranchPoint, BranchSeed, BranchSeqSpace, BranchSide, DaemonEvent, RewindInput,
    RewindRecovery, Role, SessionRewind, SessionRewindResult, SessionState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest as _, Sha256};

use crate::branch::{Resolved, NOT_SHARED};
use crate::manager::{ReplyContext, SessionManager};
use crate::state::{identity_of, State};

const RECOVERY_MAX_BYTES: usize = 2 * 1024 * 1024;
const LEDGER_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_OPERATIONS_PER_SOURCE: usize = 128;
const MAX_PENDING_PER_SOURCE: usize = 4;
const LEDGER_VERSION: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Reserved,
    Applied,
    Cancelled,
    Discarded,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    source: Resolved,
    native_args: BTreeMap<String, Value>,
    recovery: RewindRecovery,
    /// Waiting inputs owned by the initiator at the atomic suspension barrier. They cannot be
    /// flushed while suspended, and remain recoverable if the daemon crashes before final apply.
    owned_queue: Vec<RewindInput>,
    #[serde(default)]
    files: Option<crate::rewind_files::FilePlan>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    request_id: String,
    user_id: String,
    at: BranchPoint,
    version: String,
    phase: Phase,
    payload: Option<Payload>,
    target_session_id: Option<String>,
    at_time: String,
    #[serde(default)]
    selected_files: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    version: u8,
    generation: u64,
    operations: Vec<Operation>,
}

impl Default for Ledger {
    fn default() -> Self {
        Self {
            version: LEDGER_VERSION,
            generation: 0,
            operations: Vec::new(),
        }
    }
}

impl Ledger {
    fn load(state: &State, session_id: &str) -> Result<Self, String> {
        let Some(raw) = state
            .session_meta
            .get(session_id)
            .and_then(|row| row.rewind_ledger.as_deref())
        else {
            return Ok(Self::default());
        };
        if raw.len() > LEDGER_MAX_BYTES {
            return Err("the saved rewind history exceeds its limit".into());
        }
        let ledger: Self = serde_json::from_str(raw)
            .map_err(|_| "the saved rewind history is unreadable; no rewind was started")?;
        if ledger.version != LEDGER_VERSION || ledger.operations.len() > MAX_OPERATIONS_PER_SOURCE {
            return Err("this rewind history cannot be read by this daemon".into());
        }
        Ok(ledger)
    }

    fn save(&self, state: &mut State, session_id: &str) -> Result<(), String> {
        if self.operations.len() > MAX_OPERATIONS_PER_SOURCE {
            return Err("this conversation has reached its rewind history limit".into());
        }
        if self
            .operations
            .iter()
            .filter(|operation| operation.payload.is_some())
            .count()
            > MAX_PENDING_PER_SOURCE
        {
            return Err(
                "discard an earlier recovered draft before rewinding this conversation again"
                    .into(),
            );
        }
        let raw =
            serde_json::to_string(self).map_err(|_| "the rewind history could not be encoded")?;
        let other_bytes = state
            .session_meta
            .records()
            .iter()
            .filter(|row| row.session_id != session_id)
            .filter_map(|row| row.rewind_ledger.as_ref())
            .map(String::len)
            .fold(0usize, usize::saturating_add);
        if other_bytes.saturating_add(raw.len()) > LEDGER_MAX_BYTES {
            return Err("discard an earlier recovered draft before saving more rewind recovery on this machine".into());
        }
        if state.session_meta.get(session_id).is_none_or(|row| {
            row.rewind_ledger.is_none()
                && row.suspension.is_none()
                && row.pending_branch_seed.is_none()
        }) {
            let pinned = state
                .session_meta
                .records()
                .iter()
                .filter(|row| {
                    row.rewind_ledger.is_some()
                        || row.suspension.is_some()
                        || row.pending_branch_seed.is_some()
                })
                .count();
            if pinned >= state.deps.session_meta_cap {
                return Err("too many pending recoveries on this machine".into());
            }
        }
        let now = state.now();
        state
            .session_meta
            .set_rewind_ledger(session_id, Some(&raw), &now);
        Ok(())
    }

    fn operation(&self, request_id: &str, user_id: &str) -> Result<Option<&Operation>, String> {
        let operation = self
            .operations
            .iter()
            .find(|operation| operation.request_id == request_id);
        if operation.is_some_and(|operation| operation.user_id != user_id) {
            return Err("only the person who started this rewind can recover or discard it".into());
        }
        Ok(operation)
    }
}

fn digest(value: &impl Serialize) -> Result<String, String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "the rewind preview could not be encoded")?;
    let hash = Sha256::digest(bytes);
    Ok(hash.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn snapshot_queue(
    state: &State,
    session_id: &str,
    user_id: &str,
) -> Result<(Vec<RewindInput>, i64), String> {
    let queue = state
        .sessions
        .get(session_id)
        .map(|session| session.queued())
        .unwrap_or_default();
    if queue.iter().any(|message| message.steering) {
        return Err(
            "a steered follow-up is still in flight; wait for it to settle before rewinding".into(),
        );
    }
    let mut owned = Vec::new();
    let mut retained = 0;
    for message in queue {
        if message.user_id != user_id || message.plugin_origin.is_some() {
            retained += 1;
            continue;
        }
        let mut metadata = BTreeMap::new();
        metadata.insert("queuedAt".to_owned(), Value::String(message.at.clone()));
        if let Some(id) = &message.client_msg_id {
            metadata.insert("clientMsgId".to_owned(), Value::String(id.clone()));
        }
        owned.push(RewindInput {
            text: message.text.clone(),
            attachments: Vec::new(),
            name: Some(message.name.clone()),
            user_id: Some(message.user_id.clone()),
            queued_id: Some(message.id.clone()),
            metadata: Some(metadata),
            effort: message.effort.clone(),
            reply_language: message.reply_language.clone(),
        });
    }
    // Session queues are currently memory-only. Preserving somebody else's work through a rewind
    // would promise restart custody we cannot provide, and adopting it into this person's draft
    // would change its author. Refuse before suspension until durable shared queue custody exists.
    if retained != 0 {
        return Err("another person or plugin has queued input; let its owner send or withdraw it before rewinding".into());
    }
    Ok((owned, retained))
}

fn payload(
    mut source: Resolved,
    owned_queue: Vec<RewindInput>,
    retained_queue_count: i64,
) -> Result<Payload, String> {
    let (seq, mut inputs) = source
        .read
        .recovered_inputs
        .take()
        .ok_or("this machine cannot recover original inputs")?;
    if inputs.is_empty() {
        return Err("the original prompt could not be recovered".into());
    }
    let prompt = inputs.remove(0);
    inputs.extend(owned_queue.iter().cloned());
    if inputs.len() > 100 {
        return Err("too many follow-ups to recover without truncation".into());
    }
    let recovery = RewindRecovery {
        at: BranchPoint {
            space: BranchSeqSpace::History,
            seq,
            side: BranchSide::User,
        },
        seed: BranchSeed {
            text: source.read.seed.text.clone(),
            turns: i64::try_from(source.read.turns)
                .map_err(|_| "the context turn count exceeds its limit")?,
            omitted_turns: i64::try_from(source.read.seed.omitted_turns)
                .map_err(|_| "the omitted turn count exceeds its limit")?,
            truncated: source.read.seed.truncated,
            source_title: source.title.clone(),
            source_vendor: source.read.vendor,
            source_model: source.model.clone(),
        },
        prompt,
        follow_ups: inputs,
        files: "unavailable".into(),
        file_preview: None,
        restored_files: None,
        retained_queue_count,
    };
    if serde_json::to_vec(&recovery).map_or(true, |bytes| bytes.len() > RECOVERY_MAX_BYTES) {
        return Err("the recovered prompt, media and follow-ups exceed the recovery limit; nothing was truncated".into());
    }
    let (method, native_args) = SessionManager::plan(source.read.vendor, &source, &source.cwd);
    if source.read.turns > 0 && method != BranchMethod::Fork {
        return Err("the original context cannot be forked faithfully at this point".into());
    }
    if serde_json::to_vec(&native_args).map_or(true, |bytes| bytes.len() > 16 * 1024) {
        return Err("the native cut identity exceeds its recovery limit".into());
    }
    // The native fork carries prior context. Keep the display seed once, in the response payload.
    if method == BranchMethod::Fork {
        source.read.seed.text.clear();
    }
    Ok(Payload {
        source,
        native_args,
        recovery,
        owned_queue,
        files: None,
    })
}

/// Deliberately excludes assistant output: new input, settings, binding or queue ownership changes
/// invalidate a preview; streaming the answer to an already accepted input does not.
fn source_guard(state: &State, session_id: &str, user_id: &str) -> Result<Value, String> {
    let source = state
        .summaries
        .get(session_id)
        .ok_or("unknown source session")?;
    if !state.is_tracked(session_id) || state.state_of(session_id) == SessionState::Occupied {
        return Err("rewind requires a managed session on this machine".into());
    }
    if state.effective_role(session_id, user_id) == Role::Observer {
        return Err("observer role is read-only".into());
    }
    if state.provider_suspended(session_id) {
        return Err("this source is suspended; resume it before starting another rewind".into());
    }
    let (queue, retained) = snapshot_queue(state, session_id, user_id)?;
    let live = state.sessions.get(session_id);
    let latest_input = live.and_then(|session| {
        session
            .buffered(0)
            .iter()
            .rev()
            .find(|event| event.event.kind == cadre_protocol::generated::EventKind::UserMessage)
            .map(|event| event.seq)
    });
    Ok(
        serde_json::json!({ "cwd": source.cwd, "vendor": source.vendor,
        "model": source.model, "permissionMode": source.permission_mode,
        "pendingModel": source.pending_model, "epoch": live.map(|session| session.epoch),
        "latestInput": latest_input, "queue": queue, "retained": retained,
        "roles": state.roles.get(session_id) }),
    )
}

fn owns_barrier(state: &State, session_id: &str, request_id: &str) -> bool {
    state
        .summaries
        .get(session_id)
        .and_then(|summary| summary.suspension.as_ref())
        .is_some_and(|suspension| {
            suspension.reason == cadre_protocol::generated::SessionSummarySuspensionReason::Rewound
                && suspension.request_id == request_id
        })
}

impl SessionManager {
    /// Reuse the frozen cut, never client-supplied branch seeds/positions. The caller's explicit
    /// send creates the continuation with no input; staging and sending are separate client steps.
    pub(crate) async fn branch_rewind(
        &self,
        cmd: cadre_protocol::generated::SessionBranch,
        ctx: &ReplyContext,
    ) {
        let operation_id = cmd.rewind_request_id.as_deref().expect("rewind branch");
        let invalid = cmd.defer_input != Some(true)
            || cmd.seed.is_some()
            || cmd.at.is_some()
            || cmd.follow_up.is_some()
            || cmd.provider_switch == Some(true)
            || cmd
                .source_machine_id
                .as_ref()
                .is_some_and(|machine| machine != &cmd.machine_id);
        if invalid {
            self.refuse_branch(
                &cmd,
                ctx,
                "a rewind continuation requires its frozen same-machine cut and deferred input",
            );
            return;
        }
        let gate = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .provider_switches
                    .entry(cmd.source_session_id.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _serial = gate.lock_owned().await;
        let who = identity_of(ctx, None);
        let operation = self.inner.with_state(|state| {
            let ledger = Ledger::load(state, &cmd.source_session_id)?;
            let operation = ledger
                .operation(operation_id, &who.user_id)?
                .cloned()
                .ok_or("no saved rewind has this operation ID")?;
            if operation.phase != Phase::Applied {
                return Err("this rewind has no completed recovery to continue".into());
            }
            Ok::<_, String>(operation)
        });
        let operation = match operation {
            Ok(operation) => operation,
            Err(error) => {
                self.refuse_branch(&cmd, ctx, &error);
                return;
            }
        };
        let Some(payload) = operation.payload else {
            self.refuse_branch(&cmd, ctx, "this recovered draft was discarded");
            return;
        };
        let source = payload.source;
        if source.read.vendor != cmd.vendor
            || cmd
                .model
                .as_ref()
                .is_some_and(|model| Some(model) != source.model.as_ref())
            || cmd.cwd.as_ref().is_some_and(|cwd| cwd != &source.cwd)
            || source.machine_id != cmd.machine_id
        {
            self.refuse_branch(
                &cmd,
                ctx,
                "a rewind continuation must preserve its provider, model, folder and machine",
            );
            return;
        }
        if let Some(target) = operation.target_session_id {
            self.inner.with_state(|state| {
                if state.summaries.contains_key(&target) {
                    state.emit_lifecycle(&target, cadre_protocol::generated::SessionLifecycleChange::Created, Some(cmd.request_id.clone()));
                } else {
                    state.reply_error(ctx, &format!("branch:{}", cmd.request_id),
                        &format!("this rewind already reserved continuation {target}; its launch outcome is uncertain, so another agent was not started"), Some(&cmd.request_id));
                }
            });
            return;
        }
        let args = cadre_protocol::generated::SpawnArgs {
            mode: Some(cadre_protocol::generated::SessionMode::Sdk),
            model: source.model.clone(),
            permission_mode: source.permission_mode,
            profile_id: source.profile_id.clone(),
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            rows: None,
            extra: BTreeMap::new(),
        };
        if let Some(error) = crate::ops::spawn_role_refusal(self.relay_machine_role(ctx), &args) {
            self.refuse_branch(&cmd, ctx, &error);
            return;
        }
        let method = if source.read.turns == 0 {
            BranchMethod::Seeded
        } else {
            BranchMethod::Fork
        };
        let launch = crate::branch::BranchLaunch {
            rewind_request_id: Some(operation_id.to_owned()),
            args: payload.native_args,
            seed: None,
            follow_up: None,
            defer_input: true,
            origin: cadre_protocol::generated::SessionBranchOrigin {
                request_id: Some(cmd.request_id.clone()),
                at: Some(payload.recovery.at),
                machine_id: source.machine_id,
                session_id: cmd.source_session_id.clone(),
                method,
                model: source.model,
                title: source.title,
                truncated: None,
                turns: Some(source.read.turns as i64),
                vendor: source.read.vendor,
            },
            peer_origin: None,
        };
        let spawn = cadre_protocol::generated::SessionSpawn {
            r#type: "session.spawn".into(),
            machine_id: cmd.machine_id,
            request_id: Some(cmd.request_id),
            vendor: cmd.vendor,
            args,
            cwd: Some(source.cwd),
            conversation_id: None,
            target: None,
        };
        self.spawn_inner(spawn, ctx, Some(launch)).await;
    }

    /// This is called after spawn validation and BEFORE adapter.start or publication. Even a crash
    /// after the fork but before its reply cannot create a second native continuation on retry.
    pub(crate) async fn reserve_rewind_target(
        &self,
        source_id: &str,
        operation_id: &str,
        target_id: &str,
        ctx: &ReplyContext,
    ) -> Result<(), String> {
        let user_id = identity_of(ctx, None).user_id;
        let previous = self.inner.with_state(|state| {
            let mut ledger = Ledger::load(state, source_id)?;
            let operation = ledger
                .operation(operation_id, &user_id)?
                .ok_or("the rewind reservation disappeared")?;
            if operation.phase != Phase::Applied || operation.target_session_id.is_some() {
                return Err(
                    "this rewind already reserved a continuation or is no longer available".into(),
                );
            }
            let previous = state
                .session_meta
                .get(source_id)
                .and_then(|row| row.rewind_ledger.clone());
            ledger
                .operations
                .iter_mut()
                .find(|operation| operation.request_id == operation_id)
                .expect("found")
                .target_session_id = Some(target_id.to_owned());
            ledger.save(state, source_id)?;
            Ok::<_, String>(previous)
        })?;
        if !self.persist_session_meta(source_id).await {
            self.inner.with_state(|state| {
                let now = state.now();
                state
                    .session_meta
                    .set_rewind_ledger(source_id, previous.as_deref(), &now);
            });
            return Err(
                "the continuation reservation could not be saved; no agent was started".into(),
            );
        }
        Ok(())
    }

    /// Called under the same state lock that removes the suspension. The caller persists both
    /// fields together and restores both if that save fails.
    pub(crate) fn cancel_pending_rewind(
        state: &mut State,
        session_id: &str,
    ) -> Result<Option<String>, String> {
        let previous = state
            .session_meta
            .get(session_id)
            .and_then(|row| row.rewind_ledger.clone());
        if previous.is_none() {
            return Ok(None);
        }
        let mut ledger = Ledger::load(state, session_id)?;
        let request = state
            .summaries
            .get(session_id)
            .and_then(|summary| summary.suspension.as_ref())
            .map(|suspension| suspension.request_id.clone());
        if let Some(operation) = ledger.operations.iter_mut().find(|operation| {
            Some(&operation.request_id) == request.as_ref() && operation.phase == Phase::Reserved
        }) {
            operation.phase = Phase::Cancelled;
            ledger.save(state, session_id)?;
        }
        Ok(previous)
    }

    /// Read admissions cover acceptance, queue drains and their asynchronous adapter delivery.
    /// A rewind's write admission settles all of them before its durable queue snapshot. The
    /// writer is dropped before waiting for the pump, whose final flush must observe suspension.
    pub(crate) fn rewind_delivery_gate(&self, session_id: &str) -> Arc<tokio::sync::RwLock<()>> {
        self.inner.with_state(|state| {
            if !state.summaries.contains_key(session_id) {
                return Arc::new(tokio::sync::RwLock::new(()));
            }
            Arc::clone(
                state
                    .rewind_deliveries
                    .entry(session_id.to_owned())
                    .or_insert_with(|| Arc::new(tokio::sync::RwLock::new(()))),
            )
        })
    }

    fn reply_rewind(
        &self,
        cmd: &SessionRewind,
        ctx: &ReplyContext,
        outcome: &str,
        operation: Option<&Operation>,
        error: Option<&str>,
    ) {
        self.inner.with_state(|state| {
            let result: SessionRewindResult = serde_json::from_value(serde_json::json!({
                "type": "session.rewind.result", "action": cmd.action, "machineId": cmd.machine_id,
                "sessionId": cmd.session_id, "requestId": cmd.request_id, "outcome": outcome,
                "version": operation.map(|operation| operation.version.clone()),
                "recovery": operation.and_then(|operation| operation.payload.as_ref()).map(|payload| &payload.recovery),
                "sourceSuspended": state.provider_suspended(&cmd.session_id), "error": error,
            }).as_object().expect("object").iter().filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key.clone(), value.clone())).collect::<serde_json::Map<_, _>>().into())
                .expect("rewind response follows protocol");
            state.reply(ctx, DaemonEvent::SessionRewindResult(result));
        });
    }

    async fn prepare_rewind(
        &self,
        cmd: &SessionRewind,
        user_id: &str,
        ctx: &ReplyContext,
    ) -> Result<(Value, Payload, String), String> {
        let (guard, generation, vendor, model, queue, retained) =
            self.inner.with_state(|state| {
                let guard = source_guard(state, &cmd.session_id, user_id)?;
                let ledger = Ledger::load(state, &cmd.session_id)?;
                let source = state
                    .summaries
                    .get(&cmd.session_id)
                    .ok_or("unknown source session")?;
                let (queue, retained) = snapshot_queue(state, &cmd.session_id, user_id)?;
                Ok::<_, String>((
                    guard,
                    ledger.generation,
                    source.vendor,
                    source.model.clone(),
                    queue,
                    retained,
                ))
            })?;
        let source = self
            .resolve_source(
                &cmd.session_id,
                Some(&cmd.at),
                vendor,
                model.as_deref(),
                true,
                Some(crate::branch::BranchRecoveryCaller {
                    connection_id: ctx.connection_id.clone(),
                    identity: ctx.identity.clone(),
                }),
            )
            .await?;
        let cut = crate::rewind_files::FileCut::from_read(&source.read);
        let cwd = source.cwd.clone();
        let native = source.read.native_id.clone();
        let mut payload = payload(source, queue, retained)?;
        if let (Some(files), Some(native_id)) = (self.file_checkpoints(), native) {
            let anchor = crate::rewind_files::FileAnchor {
                cut,
                native_id,
                seq: payload.recovery.at.seq,
                text: crate::rewind_files::input_text(&payload.recovery.prompt),
            };
            let plan = match files.preview(&cmd.session_id, &cwd, anchor, ctx).await {
                Ok(plan) => plan,
                Err(error) => crate::rewind_files::FilePlan {
                    view: serde_json::json!({"state":"unavailable","reason":error,"files":[],"omitted":0}),
                    private: Value::Null,
                },
            };
            payload.recovery.file_preview = Some(
                serde_json::from_value(plan.view.clone())
                    .map_err(|_| "the file preview is invalid")?,
            );
            payload.files = Some(plan);
        }
        if serde_json::to_vec(&payload.recovery)
            .map_or(true, |bytes| bytes.len() > RECOVERY_MAX_BYTES)
        {
            return Err(
                "the combined conversation and file preview exceeds the recovery limit".into(),
            );
        }
        let current = self
            .inner
            .with_state(|state| source_guard(state, &cmd.session_id, user_id))?;
        if current != guard {
            return Err("the source changed while preparing the rewind; preview it again".into());
        }
        let version = digest(&(
            generation,
            &cmd.request_id,
            user_id,
            &cmd.at,
            &guard,
            &payload.recovery,
            &payload.native_args,
            &payload.files,
        ))?;
        Ok((guard, payload, version))
    }

    /// Correlated front door: no-role/observer checks precede transcript IO and every answer carries
    /// the operation ID, including a retry after source resume or daemon restart.
    pub(crate) async fn rewind(&self, cmd: SessionRewind, ctx: &ReplyContext) {
        if !self.may_read(ctx) {
            self.reply_rewind(&cmd, ctx, "error", None, Some(NOT_SHARED));
            return;
        }
        let who = identity_of(ctx, None);
        let allowed = self.inner.with_state(|state| {
            state.effective_role(&cmd.session_id, &who.user_id) != Role::Observer
        });
        if !allowed {
            self.reply_rewind(&cmd, ctx, "error", None, Some("observer role is read-only"));
            return;
        }
        if cmd.at.side != BranchSide::User {
            self.reply_rewind(
                &cmd,
                ctx,
                "error",
                None,
                Some("rewind must select an original user prompt"),
            );
            return;
        }
        let gate = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .provider_switches
                    .entry(cmd.session_id.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _serial = gate.lock_owned().await;
        if let Err(error) = self.rewind_inner(&cmd, ctx, &who.user_id).await {
            self.reply_rewind(&cmd, ctx, "error", None, Some(&error));
        }
    }

    async fn rewind_inner(
        &self,
        cmd: &SessionRewind,
        ctx: &ReplyContext,
        user_id: &str,
    ) -> Result<(), String> {
        let action = serde_json::to_value(cmd.action).map_err(|_| "invalid rewind action")?;
        let action = action.as_str().ok_or("invalid rewind action")?;
        let previous = self.inner.with_state(|state| {
            let ledger = Ledger::load(state, &cmd.session_id)?;
            ledger
                .operation(&cmd.request_id, user_id)
                .map(|operation| operation.cloned())
        })?;
        if let Some(previous) = &previous {
            if previous.at != cmd.at {
                return Err("this operation ID already names a different rewind".into());
            }
        }
        if action == "discard" {
            let old_raw = self.inner.with_state(|state| {
                let mut ledger = Ledger::load(state, &cmd.session_id)?;
                let operation = ledger.operation(&cmd.request_id, user_id)?;
                if operation.is_some_and(|operation| operation.phase == Phase::Reserved) {
                    return Err(
                        "finish or resume the source before discarding this recovery".into(),
                    );
                }
                let old_raw = state
                    .session_meta
                    .get(&cmd.session_id)
                    .and_then(|row| row.rewind_ledger.clone());
                if let Some(operation) = ledger
                    .operations
                    .iter_mut()
                    .find(|operation| operation.request_id == cmd.request_id)
                {
                    operation.payload = None;
                    operation.phase = Phase::Discarded;
                } else {
                    // A pending client reference can outlive an apply that never arrived. Save a
                    // tombstone before dropping that reference, so a delayed apply cannot stop it.
                    if !state.summaries.contains_key(&cmd.session_id) {
                        return Err("unknown source session".into());
                    }
                    ledger.generation = ledger
                        .generation
                        .checked_add(1)
                        .ok_or("the rewind generation limit was reached")?;
                    ledger.operations.push(Operation {
                        request_id: cmd.request_id.clone(),
                        user_id: user_id.to_owned(),
                        at: cmd.at.clone(),
                        version: String::new(),
                        phase: Phase::Discarded,
                        payload: None,
                        target_session_id: None,
                        at_time: state.now(),
                        selected_files: Vec::new(),
                    });
                }
                ledger.save(state, &cmd.session_id)?;
                Ok::<_, String>(old_raw)
            })?;
            if !self.persist_session_meta(&cmd.session_id).await {
                self.inner.with_state(|state| {
                    let now = state.now();
                    state
                        .session_meta
                        .set_rewind_ledger(&cmd.session_id, old_raw.as_deref(), &now);
                });
                return Err(
                    "the recovery could not be discarded durably; it is still available".into(),
                );
            }
            self.reply_rewind(cmd, ctx, "discarded", None, None);
            return Ok(());
        }
        if let Some(previous) = previous {
            match previous.phase {
                Phase::Applied => {
                    self.remove_recovered_queue(cmd, &previous);
                    self.reply_rewind(cmd, ctx, "applied", Some(&previous), None);
                    return Ok(());
                }
                Phase::Cancelled => {
                    self.reply_rewind(cmd, ctx, "error", Some(&previous),
                    Some("the source was explicitly resumed; this rewind will never stop it again"));
                    return Ok(());
                }
                Phase::Discarded => {
                    return Err(
                        "this recovery was discarded; start a new rewind with a new operation ID"
                            .into(),
                    )
                }
                Phase::Reserved => {
                    if action != "apply" {
                        return Err("this rewind is unfinished; retry apply with the same operation ID or resume the source".into());
                    }
                    let _claim = crate::ops::StopClaim::take(&self.inner, &cmd.session_id)
                        .ok_or("the source is already being stopped")?;
                    return self.finish_rewind(cmd, ctx, previous).await;
                }
            }
        }
        let (guard, payload, version) = self.prepare_rewind(cmd, user_id, ctx).await?;
        let operation = Operation {
            request_id: cmd.request_id.clone(),
            user_id: user_id.to_owned(),
            at: cmd.at.clone(),
            version,
            phase: Phase::Reserved,
            payload: Some(payload),
            target_session_id: None,
            at_time: self.inner.with_state(|state| state.now()),
            selected_files: cmd.file_selection.clone().unwrap_or_default(),
        };
        if action == "preview" {
            self.reply_rewind(cmd, ctx, "preview", Some(&operation), None);
            return Ok(());
        }
        if cmd.expected_version.as_deref() != Some(operation.version.as_str()) {
            return Err(
                "the rewind preview is stale; preview again before stopping the source".into(),
            );
        }
        if !operation.selected_files.is_empty() {
            let plan = operation
                .payload
                .as_ref()
                .and_then(|payload| payload.files.as_ref())
                .ok_or("this preview has no file checkpoint")?;
            if plan.view["state"] != "available" {
                return Err("file restoration is unavailable at this checkpoint".into());
            }
            let entries = plan.view["files"]
                .as_array()
                .ok_or("invalid file checkpoint preview")?;
            let unique: std::collections::BTreeSet<_> = operation.selected_files.iter().collect();
            if unique.len() != operation.selected_files.len()
                || operation.selected_files.iter().any(|path| {
                    !entries.iter().any(|entry| {
                        entry["path"].as_str() == Some(path.as_str())
                            && entry.get("conflict").is_none()
                    })
                })
            {
                return Err("a selected file is unavailable or changed outside this chat".into());
            }
        }
        let _claim = crate::ops::StopClaim::take(&self.inner, &cmd.session_id)
            .ok_or("the source is already being stopped")?;
        // A rebind can await a pump which flushes the queue through a delivery read guard.
        // Settle it before queuing this writer; StopClaim refuses newly admitted rebinds.
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            self.settle_rebind_all(&cmd.session_id),
        )
        .await
        .map_err(|_| "the source binding did not settle; the source was not stopped")?;
        // An accepted send may be saving metadata before acquiring its adapter delivery lock. The
        // admission, rather than that later lock alone, makes it part of the pre-freeze settlement.
        let admission = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            self.rewind_delivery_gate(&cmd.session_id).write_owned(),
        )
        .await
        .map_err(|_| "accepted input did not settle; the source was not stopped")?;
        let old_raw = self.inner.with_state(|state| {
            if source_guard(state, &cmd.session_id, user_id)? != guard { return Err("the source changed; preview the rewind again".into()); }
            let old_raw = state.session_meta.get(&cmd.session_id).and_then(|row| row.rewind_ledger.clone());
            let mut ledger = Ledger::load(state, &cmd.session_id)?;
            ledger.generation = ledger.generation.checked_add(1).ok_or("the rewind generation limit was reached")?;
            ledger.operations.push(operation.clone());
            let source = state.summaries.get(&cmd.session_id).ok_or("unknown source session")?;
            let native_id = operation.payload.as_ref().and_then(|payload| payload.source.read.native_id.clone())
                .or_else(|| state.sessions.get(&cmd.session_id).and_then(|session| session.vendor_session_id()))
                .unwrap_or_else(|| state.native_id_of(&cmd.session_id));
            let value = serde_json::json!({ "reason": "rewound", "requestId": cmd.request_id,
                "targetVendor": source.vendor, "at": operation.at_time,
                "source": { "summary": source, "nativeId": native_id, "roles": state.roles.get(&cmd.session_id) } });
            let suspension = serde_json::from_value(value.clone()).map_err(|error| format!("invalid suspension: {error}"))?;
            ledger.save(state, &cmd.session_id)?;
            let now = state.now();
            state.session_meta.set_suspension(&cmd.session_id, Some(&value.to_string()), &now);
            if let Some(source) = state.summaries.get_mut(&cmd.session_id) { source.suspension = Some(suspension); }
            Ok::<_, String>(old_raw)
        })?;
        if !self.persist_session_meta(&cmd.session_id).await {
            self.inner.with_state(|state| {
                let now = state.now();
                state
                    .session_meta
                    .set_rewind_ledger(&cmd.session_id, old_raw.as_deref(), &now);
                state
                    .session_meta
                    .set_suspension(&cmd.session_id, None, &now);
                if let Some(source) = state.summaries.get_mut(&cmd.session_id) {
                    source.suspension = None;
                }
            });
            return Err("the rewind could not be saved; the source was not stopped".into());
        }
        self.inner.with_state(|state| {
            state.clear_pending_model(&cmd.session_id);
            state.emit_lifecycle(
                &cmd.session_id,
                cadre_protocol::generated::SessionLifecycleChange::Created,
                None,
            );
        });
        drop(admission);
        self.finish_rewind(cmd, ctx, operation).await
    }

    async fn finish_rewind(
        &self,
        cmd: &SessionRewind,
        ctx: &ReplyContext,
        mut operation: Operation,
    ) -> Result<(), String> {
        if !self
            .inner
            .with_state(|state| owns_barrier(state, &cmd.session_id, &cmd.request_id))
        {
            return Err(
                "the source no longer belongs to this rewind; it was not stopped again".into(),
            );
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            self.settle_rebind_all(&cmd.session_id),
        )
        .await
        .map_err(|_| "the source binding did not settle; the source remains suspended")?;
        let awakening = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .awakening
                    .entry(cmd.session_id.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _awakening =
            tokio::time::timeout(std::time::Duration::from_secs(20), awakening.lock_owned())
                .await
                .map_err(|_| "the source launch did not settle; the source remains suspended")?;
        self.end_agent_checked(&cmd.session_id).await?;
        let frozen = operation
            .payload
            .as_ref()
            .ok_or("the frozen recovery is unavailable")?;
        let source = self
            .resolve_source(
                &cmd.session_id,
                Some(&frozen.recovery.at),
                frozen.source.read.vendor,
                frozen.source.model.as_deref(),
                true,
                Some(crate::branch::BranchRecoveryCaller {
                    connection_id: ctx.connection_id.clone(),
                    identity: ctx.identity.clone(),
                }),
            )
            .await?;
        let final_payload = payload(
            source,
            frozen.owned_queue.clone(),
            frozen.recovery.retained_queue_count,
        )?;
        // Inputs accepted before the barrier can append while delivery settles, but inputs
        // already shown in the preview must retain their original text and media.
        let sent_follow_ups = frozen.recovery.follow_ups.len() - frozen.owned_queue.len();
        let preserved_follow_ups = final_payload.recovery.follow_ups.len()
            >= sent_follow_ups + frozen.owned_queue.len()
            && final_payload.recovery.follow_ups[..sent_follow_ups]
                .iter()
                .zip(&frozen.recovery.follow_ups[..sent_follow_ups])
                .all(|(final_input, original)| {
                    final_input.text == original.text
                        && final_input.attachments == original.attachments
                });
        if final_payload.recovery.at != frozen.recovery.at
            || frozen.source.read.native_id.as_ref().is_some_and(|native| {
                final_payload.source.read.native_id.as_ref() != Some(native)
                    || final_payload.native_args != frozen.native_args
            })
            || !preserved_follow_ups
            || final_payload.recovery.prompt.text != frozen.recovery.prompt.text
            || final_payload.recovery.prompt.attachments != frozen.recovery.prompt.attachments
            || final_payload.source.read.turns != frozen.source.read.turns
            || final_payload.source.read.claude_entry != frozen.source.read.claude_entry
            || final_payload.source.read.codex_turn != frozen.source.read.codex_turn
        {
            return Err("the selected prompt or native cut changed while stopping; the source remains suspended and no replacement prompt was adopted".into());
        }
        let mut final_payload = final_payload;
        final_payload.files = frozen.files.clone();
        final_payload.recovery.file_preview = frozen.recovery.file_preview.clone();
        final_payload.recovery.restored_files = Some(operation.selected_files.clone());
        if serde_json::to_vec(&final_payload.recovery)
            .map_or(true, |bytes| bytes.len() > RECOVERY_MAX_BYTES)
        {
            return Err("the final conversation and file recovery exceeds the limit; source remains suspended and no file restoration started".into());
        }
        if !operation.selected_files.is_empty() {
            let files = self
                .file_checkpoints()
                .ok_or("the file checkpoint service is unavailable; source remains suspended")?;
            let plan = frozen
                .files
                .as_ref()
                .ok_or("the frozen file plan is missing")?;
            let manager = self.clone();
            let source_id = cmd.session_id.clone();
            let request_id = cmd.request_id.clone();
            let who = identity_of(ctx, None).user_id;
            let cwd = frozen.source.cwd.clone();
            let root_guard = Arc::new(
                crate::rewind_files::RestoreRoot::take(self, &cwd, &cmd.session_id).await?,
            );
            let permit = Arc::new(move || {
                // A blocking restore can outlive this request; its permit retains admission.
                let Some(writers) = root_guard.safe_writers() else {
                    return false;
                };
                manager.inner.with_state(|state| {
                    owns_barrier(state, &source_id, &request_id)
                        && state.effective_role(&source_id, &who) != Role::Observer
                        && root_guard.writers_unchanged(state, &writers)
                })
            });
            files
                .restore(
                    &format!("{}:{}", cmd.session_id, cmd.request_id),
                    plan,
                    &operation.selected_files,
                    ctx,
                    permit,
                )
                .await.map_err(|error| format!("file restoration stopped; some selected paths may already be restored and displaced originals were retained: {error}"))?;
        }
        operation.payload = Some(final_payload);
        operation.phase = Phase::Applied;
        let (old_raw, old_suspension) = self.inner.with_state(|state| {
            let old_raw = state
                .session_meta
                .get(&cmd.session_id)
                .and_then(|row| row.rewind_ledger.clone());
            let mut ledger = Ledger::load(state, &cmd.session_id)?;
            *ledger
                .operations
                .iter_mut()
                .find(|entry| entry.request_id == cmd.request_id)
                .ok_or("the rewind reservation is missing")? = operation.clone();
            // A Codex native identity may only arrive while the final pump drains. The restart
            // roster must preserve that settled identity alongside the completed recovery.
            let old_suspension = state
                .session_meta
                .get(&cmd.session_id)
                .and_then(|row| row.suspension.clone());
            let mut suspension: Value = old_suspension
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .ok_or("the source suspension is unreadable")?;
            if let Some(summary) = state.summaries.get(&cmd.session_id) {
                let mut summary = summary.clone();
                summary.suspension = None;
                suspension["source"]["summary"] = serde_json::to_value(summary)
                    .map_err(|_| "the source summary could not be encoded")?;
            }
            if let Some(native) = operation
                .payload
                .as_ref()
                .and_then(|payload| payload.source.read.native_id.as_ref())
            {
                suspension["source"]["nativeId"] = Value::String(native.clone());
            }
            ledger.save(state, &cmd.session_id)?;
            let now = state.now();
            state
                .session_meta
                .set_suspension(&cmd.session_id, Some(&suspension.to_string()), &now);
            Ok::<_, String>((old_raw, old_suspension))
        })?;
        if !self.persist_session_meta(&cmd.session_id).await {
            self.inner.with_state(|state| {
                let now = state.now();
                state
                    .session_meta
                    .set_rewind_ledger(&cmd.session_id, old_raw.as_deref(), &now);
                state
                    .session_meta
                    .set_suspension(&cmd.session_id, old_suspension.as_deref(), &now);
            });
            return Err("the source is suspended, but final recovery could not be saved; retry this operation or resume the source".into());
        }
        self.remove_recovered_queue(cmd, &operation);
        self.reply_rewind(cmd, ctx, "applied", Some(&operation), None);
        Ok(())
    }

    fn remove_recovered_queue(&self, cmd: &SessionRewind, operation: &Operation) {
        self.inner.with_state(|state| {
            // A lost-reply retry after explicit resume must not touch a new queue that reused an ID.
            if !owns_barrier(state, &cmd.session_id, &cmd.request_id) {
                return;
            }
            if let (Some(session), Some(payload)) = (
                state.sessions.get_mut(&cmd.session_id),
                operation.payload.as_ref(),
            ) {
                for input in &payload.owned_queue {
                    if let Some(id) = &input.queued_id {
                        session.remove_queued(id, &operation.user_id);
                    }
                }
                state.emit_queue_state(&cmd.session_id);
            }
        });
    }
}
