//! `session.branch` and `session.branchExport` — "Branch in new chat" (#1027).
//!
//! A branch is a **new** session carrying the conversation up to a chosen message. The source is
//! read by ordinary branches; an explicit provider switch also suspends it.
//! See `packages/protocol/src/branch.ts` for the wire contract; this module is where
//! the two gates, the cut and the choice of method live.
//!
//! # The two gates
//!
//! 1. **Read the source**: the caller needs a role on this machine — any role, the same gate
//!    `session.history` applies (`cadred::projects::machine_role_resolver`). A relay principal the
//!    machine does not name is refused.
//! 2. **Spawn on the target**: #867's table, [`crate::ops::spawn_role_refusal`], applied to the
//!    spawn the branch runs as — an observer may read a conversation and may not start an agent from
//!    it.
//!
//! A cross-machine branch splits them: the source answers `session.branchExport` under gate 1 and
//! the target runs `session.branch { seed }` under gate 2. The seed is then text the caller already
//! read and chose to send, exactly what they could have pasted, so neither daemon grants anything it
//! would not have granted on its own.
//!
//! # Which method
//!
//! Native (`fork`) when the vendor can make the cut itself on this machine; otherwise `seeded`. The
//! native paths, with the evidence that they exist:
//!
//! - **Claude**: `--resume <id> --fork-session --session-id <new> --resume-session-at <uuid>`.
//!   `--resume-session-at` is a hidden print-mode flag of Claude Code 2.1.x ("When resuming, only
//!   messages up to and including the chain entry with <message.id>"), and `--session-id` beside a
//!   resume is accepted only with `--fork-session`. Needs the same cwd: `--resume <id>` looks the
//!   transcript up under the working directory's project folder.
//! - **Codex**: app-server `thread/fork { threadId, lastTurnId }` — "turns after `last_turn_id` are
//!   omitted from the fork. The referenced turn cannot be in progress." Turn granularity, which is
//!   the cut's own, so only an in-progress last turn falls back.

use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{
    BranchMethod, BranchPoint, BranchSeed, BranchSeqSpace, BranchSide, DaemonEvent, EventKind,
    SessionActivityState, SessionBranch, SessionBranchExport, SessionBranchExportResult,
    SessionBranchOrigin, SessionEvent, SessionInput, SessionMode, SessionSpawn, SpawnArgs, Vendor,
};
use serde_json::Value;

use crate::manager::{ReplyContext, SessionManager};
use crate::ops::spawn_role_refusal;
use crate::state::identity_of;

/// What the model is told when a branch carries a conversation and the person wrote nothing to
/// follow it: acknowledge and wait, rather than act on a history it did not live through.
pub const NO_FOLLOW_UP: &str = "This new chat was branched from the conversation above. Reply \
     with one short sentence confirming you have its context, then wait for my next message.";

/// Which side of its turn a branch point is on. `cadre_adapter::branch::Side`, restated because this
/// crate does not depend on the adapter crate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    User,
    Assistant,
}

/// Where the branch point is, in terms the transcript can answer. The twin of
/// `cadre_adapter::branch::Anchor`, which documents each variant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Anchor {
    Latest,
    Seq {
        seq: i64,
        side: Side,
    },
    Prompt {
        text: String,
        later_matches: usize,
        turns_after: Option<usize>,
        side: Side,
    },
    TurnsFromEnd {
        later_turns: usize,
        side: Side,
    },
}

/// What a [`BranchSource`] is asked for.
#[derive(Clone, Debug)]
pub struct BranchReadRequest {
    pub session_id: String,
    pub anchor: Anchor,
    /// The seed's own words about its origin.
    pub source_title: Option<String>,
    pub source_model: Option<String>,
    /// The seed is budgeted for this target.
    pub target_vendor: Vendor,
    pub target_model: Option<String>,
    /// Original user inputs/media for a rewind preview/apply, never an ordinary branch read.
    pub recover_inputs: bool,
    pub recovery_caller: Option<BranchRecoveryCaller>,
}

/// The authenticated caller used for local-media authorization by the source reader.
#[derive(Clone, Debug)]
pub struct BranchRecoveryCaller {
    pub connection_id: String,
    pub identity: Option<cadre_protocol::generated::Viewer>,
}

/// A rendered seed. See `cadre_adapter::branch::render_seed`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RenderedSeed {
    pub text: String,
    pub turns: usize,
    pub omitted_turns: usize,
    pub truncated: bool,
}

/// A source transcript, read and cut.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct BranchRead {
    /// Which vendor wrote the transcript.
    pub vendor: Vendor,
    /// Claude: the transcript's stem, what `--resume` names. Codex: the rollout's thread id.
    pub native_id: Option<String>,
    /// Turns carried.
    pub turns: usize,
    /// Nothing of the transcript lies after the cut.
    pub at_end: bool,
    /// Claude: the last chain entry carried.
    pub claude_entry: Option<String>,
    /// Codex: the last turn carried.
    pub codex_turn: Option<String>,
    /// The carried part, rendered for the request's target.
    pub seed: RenderedSeed,
    /// Canonical selected history seq plus original inputs. Present only when explicitly requested.
    pub recovered_inputs: Option<(i64, Vec<cadre_protocol::generated::RewindInput>)>,
}

/// Reads and cuts a session's transcript. Implemented by the daemon's history service with the
/// adapter crate's whole-transcript reader, and late-bound onto the manager because that service
/// holds the manager.
#[async_trait]
pub trait BranchSource: Send + Sync {
    /// # Errors
    ///
    /// A sentence for the user: no transcript, unreadable, or a point that cannot be found.
    async fn read(&self, request: BranchReadRequest) -> Result<BranchRead, String>;
}

/// Whitespace-collapsed. The same rule as `cadre_adapter::branch::normalize_prompt`, which is what
/// the read side matches with.
#[must_use]
pub fn normalize_prompt(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What a branch adds to the spawn it runs as. See [`SessionManager::spawn_inner`].
#[derive(Clone, Debug)]
pub(crate) struct BranchLaunch {
    /// Durable rewind operation that owns this native continuation reservation.
    pub rewind_request_id: Option<String>,
    /// Daemon-owned identity args: the fork's.
    pub args: BTreeMap<String, Value>,
    /// The carried conversation, for a `seeded` branch with history to carry.
    pub seed: Option<String>,
    pub follow_up: Option<String>,
    pub defer_input: bool,
    pub origin: SessionBranchOrigin,
    /// Daemon-stamped peer provenance when this branch was launched via session-to-session fork (#2063).
    pub peer_origin: Option<crate::peer::PeerWriteOrigin>,
}

/// The source, looked up and cut.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct Resolved {
    pub cwd: String,
    pub title: Option<String>,
    pub model: Option<String>,
    pub machine_id: String,
    pub idle: bool,
    pub read: BranchRead,
    pub permission_mode: Option<cadre_protocol::generated::PermissionMode>,
    pub profile_id: Option<String>,
}

fn side_of(side: BranchSide) -> Side {
    match side {
        BranchSide::User => Side::User,
        BranchSide::Assistant => Side::Assistant,
    }
}

/// A prompt the agent received. A held message (one that @-mentions a person) was never sent, so
/// it is in the ring and not in the transcript, and must not count.
fn is_prompt(event: &SessionEvent) -> bool {
    event.event.kind == EventKind::UserMessage
        && event
            .event
            .data
            .as_ref()
            .and_then(|d| d.get("mentions"))
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
}

/// The prompt's visible text and, when it differs, what the agent was sent — the same two fields
/// the transcript side matches on (`cadre_adapter::branch`), so both sides count alike.
fn prompt_matches(event: &SessionEvent, wanted: &str) -> bool {
    let data = event.event.data.as_ref();
    ["text", "fullText"].into_iter().any(|key| {
        data.and_then(|d| d.get(key))
            .and_then(Value::as_str)
            .is_some_and(|t| normalize_prompt(t).contains(wanted))
    })
}

/// Agent output: what separates one vendor turn from the next in the ring.
fn is_agent_output(event: &SessionEvent) -> bool {
    matches!(
        event.event.kind,
        EventKind::AssistantText
            | EventKind::ToolCall
            | EventKind::ToolResult
            | EventKind::AgentThoughtChunk
    )
}

/// How many **vendor turns** the ring holds after `index`.
///
/// Not a count of prompts: a queue flush logs several `user_message`s back to back that the vendor
/// receives as one prompt, so a prompt opens a new turn only when agent output came since the last
/// one. An interrupted turn with no output at all is folded the same way, which undercounts — and
/// an undercount is a refusal at the cut, never a later turn.
fn turns_after(ring: &[SessionEvent], index: usize) -> usize {
    let mut turns = 0;
    // A turn a prompt just opened has had no output yet: the prompts straight after it (a queue
    // flush) are the same vendor turn.
    let mut output_since = !is_prompt(&ring[index]);
    for event in &ring[index + 1..] {
        if is_prompt(event) {
            if output_since {
                turns += 1;
            }
            output_since = false;
        } else if is_agent_output(event) {
            output_since = true;
        }
    }
    turns
}

/// The newest prompt's `seq`: what moves when somebody sends while a branch is read. A position
/// rather than a count, because the ring is bounded and a new prompt can evict an old one.
fn last_prompt(ring: &[SessionEvent]) -> Option<i64> {
    ring.iter().rev().find(|e| is_prompt(e)).map(|e| e.seq)
}

fn prompt_text(event: &SessionEvent) -> String {
    event
        .event
        .data
        .as_ref()
        .and_then(|d| d.get("text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// A branch point in the live ring, restated in terms the transcript can answer.
///
/// The ring's `seq` names nothing in the file, so the turn is found by its opening prompt: the
/// prompt at or before the chosen event, and how many later prompts would match it too.
fn live_anchor(ring: &[SessionEvent], seq: i64, side: Side) -> Result<Anchor, String> {
    let Some(index) = ring.iter().position(|e| e.seq == seq) else {
        return Err(
            "that message is no longer in the live window; scroll up to load it from history and \
             branch from there"
                .to_string(),
        );
    };
    let prompt = match side {
        Side::User => {
            if !is_prompt(&ring[index]) {
                return Err("that message is not a prompt".to_string());
            }
            Some(index)
        }
        Side::Assistant => (0..=index).rev().find(|i| is_prompt(&ring[*i])),
    };
    match prompt {
        Some(at) if !normalize_prompt(&prompt_text(&ring[at])).is_empty() => {
            let wanted = normalize_prompt(&prompt_text(&ring[at]));
            let later_matches = ring[at + 1..]
                .iter()
                .filter(|e| is_prompt(e) && prompt_matches(e, &wanted))
                .count();
            Ok(Anchor::Prompt {
                text: wanted,
                later_matches,
                turns_after: Some(turns_after(ring, at)),
                side,
            })
        }
        // No prompt text to match — the ring no longer holds it, or it was an image alone. Counting
        // turns instead cannot be checked against the transcript (an interrupted turn with no output
        // folds into the next), and an unchecked count can land late, so it is refused.
        _ => Err(
            "that message cannot be lined up with the transcript from the live view; scroll up to \
             load it from history and branch from there"
                .to_string(),
        ),
    }
}

fn refuse_export(cmd: &SessionBranchExport, reason: &str) -> SessionBranchExportResult {
    SessionBranchExportResult {
        defer_input_supported: Some(true),
        provider_switch_supported: Some(true),
        error: Some(reason.to_owned()),
        machine_id: cmd.machine_id.clone(),
        request_id: cmd.request_id.clone(),
        seed: None,
        session_id: cmd.session_id.clone(),
        r#type: SessionBranchExportResult::TYPE.to_owned(),
    }
}

fn count(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

pub(crate) const NOT_SHARED: &str =
    "this machine is not shared with you, so you cannot read its sessions";

impl SessionManager {
    /// Late-bind the transcript reader. See [`BranchSource`].
    pub fn set_branch_source(&self, source: Arc<dyn BranchSource>) {
        *self
            .inner
            .branch_source
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(source);
    }

    pub(crate) fn branch_source(&self) -> Option<Arc<dyn BranchSource>> {
        self.inner
            .branch_source
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Gate 1: may this caller read sessions on this machine?
    pub(crate) fn may_read(&self, ctx: &ReplyContext) -> bool {
        !matches!(self.relay_machine_role(ctx), Some(None))
    }

    /// Look the source up and cut it. Every refusal is a sentence for the user.
    pub(crate) async fn resolve_source(
        &self,
        session_id: &str,
        at: Option<&BranchPoint>,
        target_vendor: Vendor,
        target_model: Option<&str>,
        recover_inputs: bool,
        recovery_caller: Option<BranchRecoveryCaller>,
    ) -> Result<Resolved, String> {
        let found = self.inner.with_state(|state| {
            let summary = state.summaries.get(session_id)?.clone();
            let live = state.sessions.get(session_id);
            let ring = live.map(|s| s.buffered(0)).unwrap_or_default();
            // Unknown is not idle: a mirror this daemon does not run may be mid-turn in the CLI that
            // does, and `thread/fork` refuses a turn in progress.
            let idle = live.is_some_and(|s| *s.lifecycle.state() == SessionActivityState::Idle);
            Some((summary, ring, idle))
        });
        let Some((summary, ring, idle)) = found else {
            return Err("there is no such session on this machine".to_string());
        };
        let prompts_before = last_prompt(&ring);
        let anchor = match at {
            None => Anchor::Latest,
            Some(point) => {
                let side = side_of(point.side);
                match point.space {
                    BranchSeqSpace::History => Anchor::Seq {
                        seq: point.seq,
                        side,
                    },
                    BranchSeqSpace::Live => live_anchor(&ring, point.seq, side)?,
                }
            }
        };
        let Some(source) = self.branch_source() else {
            return Err("this machine cannot read session transcripts".to_string());
        };
        let title = summary
            .title
            .clone()
            .or_else(|| Some(summary.name.clone()))
            .filter(|t| !t.trim().is_empty())
            .map(|t| t.chars().take(200).collect::<String>());
        let read = source
            .read(BranchReadRequest {
                session_id: session_id.to_owned(),
                anchor,
                source_title: title.clone(),
                source_model: summary.model.clone(),
                target_vendor,
                target_model: target_model.map(str::to_owned),
                recover_inputs,
                recovery_caller,
            })
            .await?;
        // Somebody sent while the transcript was read: the file may now hold a turn the ring's
        // anchor never counted, and resolving against it could carry that turn. Refused, not
        // guessed; the next attempt reads a settled pair.
        let moved = self.inner.with_state(|state| {
            state
                .sessions
                .get(session_id)
                .and_then(|s| last_prompt(&s.buffered(0)))
        });
        if moved != prompts_before {
            return Err(
                "the conversation moved on while it was being branched; try again".to_string(),
            );
        }
        Ok(Resolved {
            cwd: summary.cwd.clone(),
            title,
            model: summary.model.clone(),
            machine_id: summary.machine_id.clone(),
            permission_mode: summary.permission_mode,
            profile_id: summary.profile_id.clone(),
            idle,
            read,
        })
    }

    /// `session.branchExport`: the seed for a branch that will run on another machine.
    pub(crate) async fn branch_export(&self, cmd: SessionBranchExport, ctx: &ReplyContext) {
        let reply = if self.may_read(ctx) {
            match self
                .resolve_source(
                    &cmd.session_id,
                    cmd.at.as_ref(),
                    cmd.vendor,
                    cmd.model.as_deref(),
                    false,
                    None,
                )
                .await
            {
                Ok(src) => SessionBranchExportResult {
                    defer_input_supported: Some(true),
                    provider_switch_supported: Some(true),
                    error: None,
                    machine_id: cmd.machine_id.clone(),
                    request_id: cmd.request_id.clone(),
                    seed: Some(BranchSeed {
                        omitted_turns: count(src.read.seed.omitted_turns),
                        source_model: src.model.clone(),
                        source_title: src.title.clone(),
                        source_vendor: src.read.vendor,
                        text: src.read.seed.text.clone(),
                        truncated: src.read.seed.truncated,
                        turns: count(src.read.turns),
                    }),
                    session_id: cmd.session_id.clone(),
                    r#type: SessionBranchExportResult::TYPE.to_owned(),
                },
                Err(reason) => refuse_export(&cmd, &reason),
            }
        } else {
            refuse_export(&cmd, NOT_SHARED)
        };
        self.inner.with_state(|state| {
            state.reply(ctx, DaemonEvent::SessionBranchExportResult(reply));
        });
    }

    /// Refuse a branch, correlated to its `requestId` as a spawn's refusal is.
    ///
    /// Addressed to a session id nobody holds, as a spawn's refusal is (it names the id it minted):
    /// addressed to the *source*, the refusal would be drawn in the source's transcript, which a
    /// branch never touches.
    pub(crate) fn refuse_branch(&self, cmd: &SessionBranch, ctx: &ReplyContext, reason: &str) {
        let address = format!("branch:{}", cmd.request_id);
        self.inner.with_state(|state| {
            state.reply_error(ctx, &address, reason, Some(&cmd.request_id));
        });
    }

    /// `session.branch`.
    pub(crate) async fn branch(&self, cmd: SessionBranch, ctx: &ReplyContext) {
        self.branch_with_peer(cmd, ctx, None).await;
    }

    pub(crate) async fn branch_with_peer(
        &self,
        cmd: SessionBranch,
        ctx: &ReplyContext,
        peer_origin: Option<crate::peer::PeerWriteOrigin>,
    ) {
        let relay_role = self.relay_machine_role(ctx);
        let mut args = SpawnArgs {
            adapter_id: None,
            profile_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            // Print mode, always: `--resume-session-at` exists only there, and a terminal would
            // submit a multi-line seed at its first newline.
            mode: Some(SessionMode::Sdk),
            model: cmd.model.clone(),
            permission_mode: None,
            rows: None,
            extra: BTreeMap::new(),
        };
        // Both gates before any transcript is read, so a refused caller learns nothing about it.
        // Gate 1 is moot for a cross-machine branch: the source is elsewhere, and was read there.
        if cmd.seed.is_none() && !self.may_read(ctx) {
            self.refuse_branch(&cmd, ctx, NOT_SHARED);
            return;
        }
        if let Some(reason) = spawn_role_refusal(relay_role, &args) {
            self.refuse_branch(&cmd, ctx, &reason);
            return;
        }
        if cmd.rewind_request_id.is_some() {
            self.branch_rewind(cmd, ctx).await;
            return;
        }
        if cmd.provider_switch == Some(true)
            && (cmd.seed.is_some()
                || cmd.at.is_some()
                || cmd
                    .source_machine_id
                    .as_ref()
                    .is_some_and(|id| id != &cmd.machine_id))
        {
            self.refuse_branch(
                &cmd,
                ctx,
                "a provider switch requires the latest history of a managed same-machine session",
            );
            return;
        }
        let switch_gate = (cmd.provider_switch == Some(true)).then(|| {
            self.inner.with_state(|state| {
                Arc::clone(
                    state
                        .provider_switches
                        .entry(cmd.source_session_id.clone())
                        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
                )
            })
        });
        let _serial_switch = match switch_gate {
            Some(gate) => Some(gate.lock_owned().await),
            None => None,
        };
        if cmd.provider_switch == Some(true) {
            let existing = self.inner.with_state(|state| {
                state.session_meta.records().iter().find_map(|r| {
                    let origin: SessionBranchOrigin =
                        serde_json::from_str(r.branched_from.as_deref()?).ok()?;
                    (origin.request_id.as_deref() == Some(&cmd.request_id))
                        .then(|| r.session_id.clone())
                })
            });
            if let Some(id) = existing {
                self.inner.with_state(|state| {
                    if state.summaries.contains_key(&id) {
                        state.emit_lifecycle(&id, cadre_protocol::generated::SessionLifecycleChange::Created, Some(cmd.request_id.clone()));
                    } else { state.reply_error(ctx, &format!("branch:{}", cmd.request_id), &format!("this provider switch already created session {id}; refresh the roster"), Some(&cmd.request_id)); }
                });
                return;
            }
        }
        if cmd.defer_input == Some(true) && cmd.seed.is_none() && cmd.provider_switch != Some(true)
        {
            self.refuse_branch(&cmd, ctx, "a deferred branch requires an exported seed");
            return;
        }
        let _switch = if cmd.provider_switch == Some(true) {
            match self.suspend_provider_source(&cmd, ctx).await {
                Ok(claim) => Some(claim),
                Err(reason) => {
                    self.refuse_branch(&cmd, ctx, &reason);
                    return;
                }
            }
        } else {
            None
        };
        let follow_up = cmd.follow_up.clone().filter(|f| !f.trim().is_empty());
        let (cwd, launch) = if let Some(seed) = &cmd.seed {
            // Cross-machine: provenance is what the client reported, display-only.
            let Some(cwd) = cmd.cwd.clone() else {
                self.refuse_branch(&cmd, ctx, "a branch from another machine needs a folder");
                return;
            };
            let origin = SessionBranchOrigin {
                request_id: Some(cmd.request_id.clone()),
                at: cmd.at.clone(),
                machine_id: cmd
                    .source_machine_id
                    .clone()
                    .unwrap_or_else(|| cmd.machine_id.clone()),
                method: BranchMethod::Seeded,
                model: seed.source_model.clone(),
                session_id: cmd.source_session_id.clone(),
                title: seed.source_title.clone(),
                truncated: seed.truncated.then_some(true),
                turns: Some(seed.turns),
                vendor: seed.source_vendor,
            };
            let launch = BranchLaunch {
                rewind_request_id: None,
                args: BTreeMap::new(),
                defer_input: cmd.defer_input.unwrap_or(false),
                seed: Some(seed.text.clone()),
                follow_up,
                origin,
                peer_origin,
            };
            (cwd, launch)
        } else {
            let src = match self
                .resolve_source(
                    &cmd.source_session_id,
                    cmd.at.as_ref(),
                    cmd.vendor,
                    cmd.model.as_deref(),
                    false,
                    None,
                )
                .await
            {
                Ok(src) => src,
                Err(reason) => {
                    self.refuse_branch(&cmd, ctx, &reason);
                    return;
                }
            };
            let cwd = cmd.cwd.clone().unwrap_or_else(|| src.cwd.clone());
            if cmd.provider_switch != Some(true)
                && cmd.vendor == src.read.vendor
                && src.machine_id == cmd.machine_id
            {
                args.profile_id = src.profile_id.clone();
            }
            let (method, native) = Self::plan(cmd.vendor, &src, &cwd);
            let carried = method == BranchMethod::Seeded;
            let origin = SessionBranchOrigin {
                request_id: Some(cmd.request_id.clone()),
                at: cmd.at.clone(),
                machine_id: src.machine_id.clone(),
                method,
                model: src.model.clone(),
                session_id: cmd.source_session_id.clone(),
                title: src.title.clone(),
                truncated: (carried && src.read.seed.truncated).then_some(true),
                turns: Some(count(src.read.turns)),
                vendor: src.read.vendor,
            };
            let launch = BranchLaunch {
                rewind_request_id: None,
                args: native,
                defer_input: cmd.defer_input.unwrap_or(false),
                seed: carried.then(|| src.read.seed.text.clone()),
                follow_up,
                origin,
                peer_origin,
            };
            (cwd, launch)
        };
        let spawn = SessionSpawn {
            args,
            conversation_id: None,
            cwd: Some(cwd),
            machine_id: cmd.machine_id.clone(),
            request_id: Some(cmd.request_id.clone()),
            target: None,
            r#type: SessionSpawn::TYPE.to_owned(),
            vendor: cmd.vendor,
        };
        self.spawn_inner(spawn, ctx, Some(launch)).await;
    }

    /// Suspend before shutdown, so every delivery/restart path observes the barrier.
    async fn suspend_provider_source(
        &self,
        cmd: &SessionBranch,
        ctx: &ReplyContext,
    ) -> Result<crate::ops::StopClaim, String> {
        let claim = crate::ops::StopClaim::take(&self.inner, &cmd.source_session_id)
            .ok_or("a provider switch or stop is already in progress")?;
        let who = identity_of(ctx, None);
        self.inner.with_state(|state| {
            let source = state.summaries.get(&cmd.source_session_id).ok_or("unknown source session")?;
            if source.vendor == cmd.vendor || !state.is_tracked(&cmd.source_session_id)
                || state.state_of(&cmd.source_session_id) == cadre_protocol::generated::SessionState::Occupied {
                return Err("provider switching requires a managed session and a different provider".to_string());
            }
            if state.effective_role(&cmd.source_session_id, &who.user_id) == cadre_protocol::generated::Role::Observer {
                return Err("observer role is read-only".to_string());
            }
            if source.suspension.is_some() { return Err("this source is suspended; resume it before switching again".to_string()); }
            if state.session_meta.records().iter().filter(|r| r.suspension.is_some() || r.pending_branch_seed.is_some() || r.rewind_ledger.is_some()).count() >= state.deps.session_meta_cap.saturating_sub(1) {
                return Err("too many pending provider switches on this machine".to_string());
            }
            let now = state.now();
            let native_id = state.sessions.get(&cmd.source_session_id)
                .and_then(|session| session.vendor_session_id())
                .or_else(|| state.conversation_of.get(&cmd.source_session_id).and_then(|live| live.native_session_id.clone()))
                .unwrap_or_else(|| state.native_id_of(&cmd.source_session_id));
            let value = serde_json::json!({ "reason": "provider-switched", "requestId": cmd.request_id,
                "targetVendor": cmd.vendor, "at": now,
                "source": { "summary": source, "nativeId": native_id, "roles": state.roles.get(&cmd.source_session_id) } });
            let suspension = serde_json::from_value(value.clone()).map_err(|e| format!("invalid suspension: {e}"))?;
            state.invalidate_input(&cmd.source_session_id);
            state.session_meta.set_suspension(&cmd.source_session_id, Some(&value.to_string()), &now);
            if let Some(source) = state.summaries.get_mut(&cmd.source_session_id) { source.suspension = Some(suspension); }
            state.clear_pending_model(&cmd.source_session_id);
            state.emit_lifecycle(&cmd.source_session_id, cadre_protocol::generated::SessionLifecycleChange::Created, None);
            Ok(())
        })?;
        if !self.persist_session_meta(&cmd.source_session_id).await {
            self.inner.with_state(|state| {
                let now = state.now();
                state
                    .session_meta
                    .set_suspension(&cmd.source_session_id, None, &now);
                if let Some(source) = state.summaries.get_mut(&cmd.source_session_id) {
                    source.suspension = None;
                }
                state.emit_lifecycle(
                    &cmd.source_session_id,
                    cadre_protocol::generated::SessionLifecycleChange::Created,
                    None,
                );
            });
            return Err("could not save source suspension; no provider was switched".to_string());
        }
        // Wait for any accepted delivery and rebind before ending the agent; export only afterward.
        self.settle_rebind_all(&cmd.source_session_id).await;
        let awakening = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .awakening
                    .entry(cmd.source_session_id.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _awakening = awakening.lock().await;
        let delivery = self.inner.with_state(|state| {
            state
                .sessions
                .get(&cmd.source_session_id)
                .map(|s| Arc::clone(&s.effort))
        });
        let _delivery = match delivery {
            Some(lock) => Some(lock.lock_owned().await),
            None => None,
        };
        // The pump may already be waiting to flush. Let it observe the barrier before awaiting it.
        drop(_delivery);
        if let Err(error) = self.end_agent(&cmd.source_session_id).await {
            return Err(format!("could not stop the source agent: {error}"));
        }
        self.inner.with_state(|state| {
            let mut saved: Value = serde_json::from_str(
                state
                    .session_meta
                    .get(&cmd.source_session_id)
                    .and_then(|row| row.suspension.as_deref())
                    .unwrap_or("null"),
            )
            .unwrap_or(Value::Null);
            if let Some(source) = state.summaries.get(&cmd.source_session_id) {
                let mut summary = source.clone();
                summary.suspension = None;
                saved["source"]["summary"] = serde_json::to_value(summary).unwrap_or(Value::Null);
            }
            if let Some(native) = state
                .conversation_of
                .get(&cmd.source_session_id)
                .and_then(|live| live.native_session_id.as_ref())
            {
                saved["source"]["nativeId"] = Value::String(native.clone());
            }
            let now = state.now();
            state.session_meta.set_suspension(
                &cmd.source_session_id,
                Some(&saved.to_string()),
                &now,
            );
        });
        if !self.persist_session_meta(&cmd.source_session_id).await {
            return Err("the source is suspended, but its final state could not be saved; resume it explicitly".to_string());
        }
        Ok(claim)
    }

    /// Resuming unlocks the conversation. Its next prompt uses the ordinary, serialized awakening.
    pub(crate) async fn resume_provider_source(
        &self,
        session_id: &str,
        request_id: &str,
        ctx: &ReplyContext,
    ) {
        let gate = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .provider_switches
                    .entry(session_id.to_owned())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _serial = gate.lock_owned().await;
        let Some(_claim) = crate::ops::StopClaim::take(&self.inner, session_id) else {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    session_id,
                    "the source is still being suspended or stopped",
                    Some(request_id),
                )
            });
            return;
        };
        let previous = self.inner.with_state(|state| {
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, session_id, &who.user_id, Some(request_id)) {
                return None;
            }
            let previous = state.session_meta.get(session_id)?.suspension.clone()?;
            let previous_ledger = match Self::cancel_pending_rewind(state, session_id) {
                Ok(previous) => previous,
                Err(error) => {
                    state.reply_error(ctx, session_id, &error, Some(request_id));
                    return None;
                }
            };
            let now = state.now();
            // Keep the published barrier up until persistence succeeds.
            state.session_meta.set_suspension(session_id, None, &now);
            Some((previous, previous_ledger))
        });
        let Some((previous, previous_ledger)) = previous else {
            return;
        };
        if !self.persist_session_meta(session_id).await {
            self.inner.with_state(|state| {
                let now = state.now();
                state
                    .session_meta
                    .set_suspension(session_id, Some(&previous), &now);
                state
                    .session_meta
                    .set_rewind_ledger(session_id, previous_ledger.as_deref(), &now);
                state.reply_error(
                    ctx,
                    session_id,
                    "could not save the resume; the session remains suspended",
                    Some(request_id),
                );
            });
            return;
        }
        self.inner.with_state(|state| {
            if let Some(source) = state.summaries.get_mut(session_id) {
                source.suspension = None;
            }
            state.emit_lifecycle(
                session_id,
                cadre_protocol::generated::SessionLifecycleChange::Created,
                None,
            );
        });
    }

    /// The method, and the native identity args when it is `fork`.
    pub(crate) fn plan(
        vendor: Vendor,
        src: &Resolved,
        cwd: &str,
    ) -> (BranchMethod, BTreeMap<String, Value>) {
        let mut native = BTreeMap::new();
        let read = &src.read;
        if vendor != read.vendor || read.turns == 0 {
            return (BranchMethod::Seeded, native);
        }
        match read.vendor {
            Vendor::Claude => {
                if let (Some(resume), Some(at), true) = (
                    read.native_id.clone(),
                    read.claude_entry.clone(),
                    cwd == src.cwd,
                ) {
                    native.insert("resume".into(), Value::String(resume));
                    native.insert("forkSession".into(), Value::Bool(true));
                    native.insert("resumeSessionAt".into(), Value::String(at));
                    return (BranchMethod::Fork, native);
                }
            }
            Vendor::Codex => {
                // `thread/fork`: "the referenced turn cannot be in progress".
                let settled = !read.at_end || src.idle;
                if let (Some(thread), Some(turn), true) =
                    (read.native_id.clone(), read.codex_turn.clone(), settled)
                {
                    native.insert("forkThreadId".into(), Value::String(thread));
                    native.insert("forkLastTurnId".into(), Value::String(turn));
                    return (BranchMethod::Fork, native);
                }
            }
            Vendor::Gemini => {}
        }
        (BranchMethod::Seeded, native)
    }

    /// After the branch's session started: send its first message, then persist its provenance.
    ///
    /// The seed itself was installed before the session was published (`spawn_inner`), reserved for
    /// the message sent here.
    pub(crate) async fn follow_through_branch(
        &self,
        session_id: &str,
        first_message: &str,
        branch: BranchLaunch,
        ctx: &ReplyContext,
    ) {
        let source_changed = self.inner.with_state(|state| {
            let now = state.now();
            let value = state
                .summaries
                .get_mut(&branch.origin.session_id)
                .and_then(|source| {
                    let suspension = source.suspension.as_mut()?;
                    if Some(&suspension.request_id) != branch.origin.request_id.as_ref() {
                        return None;
                    }
                    suspension.target_session_id = Some(session_id.to_owned());
                    let mut saved: Value = serde_json::from_str(
                        state
                            .session_meta
                            .get(&branch.origin.session_id)?
                            .suspension
                            .as_deref()?,
                    )
                    .ok()?;
                    saved["targetSessionId"] = Value::String(session_id.to_owned());
                    serde_json::to_string(&saved).ok()
                });
            if let Some(value) = value {
                state
                    .session_meta
                    .set_suspension(&branch.origin.session_id, Some(&value), &now);
                state.emit_lifecycle(
                    &branch.origin.session_id,
                    cadre_protocol::generated::SessionLifecycleChange::Created,
                    None,
                );
                true
            } else {
                false
            }
        });
        if source_changed {
            self.persist_session_meta(&branch.origin.session_id).await;
        }
        let origin = serde_json::to_string(&branch.origin).ok();
        let changed = self.inner.with_state(|state| {
            let now = state.now();
            origin
                .as_deref()
                .is_some_and(|o| state.session_meta.set_branched_from(session_id, o, &now))
        });
        if !branch.defer_input && (branch.seed.is_some() || branch.follow_up.is_some()) {
            let text = branch.follow_up.unwrap_or_default();
            if let Some(peer_origin) = branch.peer_origin {
                let peer_user_id = format!("session:{}", peer_origin.from_session_id);
                let peer_ctx = ReplyContext {
                    connection_id: format!("peer-session:{}", peer_origin.from_session_id),
                    local: ctx.local,
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: peer_user_id.clone(),
                        name: format!("Session {}", peer_origin.caller_label),
                        avatar: None,
                    }),
                    binding_id: ctx.binding_id.clone(),
                    reply: Arc::clone(&ctx.reply),
                };
                let input = SessionInput {
                    client_msg_id: first_message.to_owned(),
                    mentions: Vec::new(),
                    queue_when_busy: false,
                    steer: false,
                    session_id: session_id.to_owned(),
                    text,
                    r#type: SessionInput::TYPE.to_owned(),
                    user_id: peer_user_id,
                    plugin_origin: None,
                    effort: None,
                    reply_language: None,
                };
                self.input_with_peer(input, &peer_ctx, false, Some(peer_origin))
                    .await;
            } else {
                let who = identity_of(ctx, None);
                let input = SessionInput {
                    client_msg_id: first_message.to_owned(),
                    mentions: Vec::new(),
                    queue_when_busy: false,
                    steer: false,
                    session_id: session_id.to_owned(),
                    text,
                    r#type: SessionInput::TYPE.to_owned(),
                    user_id: who.user_id,
                    // A branch's seed is CADRE's own, not a plugin's: there is no plugin to attribute
                    // it to, and inventing one would put a name on a turn nobody asked for.
                    plugin_origin: None,
                    effort: None,
                    reply_language: None,
                };
                self.input(input, ctx, false).await;
            }
            // Refused before it was logged (a turn held elsewhere, say): the seed is no longer
            // reserved for a message that will not come again, so the next one carries it.
            self.inner.with_state(|state| {
                if let Some(seed) = state.pending_branch_seeds.get_mut(session_id) {
                    seed.for_msg = None;
                }
            });
        }
        if changed {
            self.persist_session_meta(session_id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::SessionEventEvent;
    use serde_json::json;

    fn ev(seq: i64, kind: EventKind, data: Value) -> SessionEvent {
        SessionEvent {
            vendor_timestamp: None,
            event: SessionEventEvent {
                data: Some(data),
                kind,
            },
            request_id: None,
            seq,
            session_id: "s".into(),
            ts: "2026-09-28T00:00:00.000Z".into(),
            r#type: SessionEvent::TYPE.into(),
        }
    }

    fn prompt(seq: i64, text: &str) -> SessionEvent {
        ev(seq, EventKind::UserMessage, json!({ "text": text }))
    }

    #[test]
    fn a_live_point_names_its_turn_by_prompt_and_counts_later_matches() {
        let ring = vec![
            prompt(1, "go"),
            ev(2, EventKind::AssistantText, json!({ "text": "a" })),
            prompt(3, "go"),
            ev(4, EventKind::AssistantText, json!({ "text": "b" })),
        ];
        assert_eq!(
            live_anchor(&ring, 2, Side::Assistant).unwrap(),
            Anchor::Prompt {
                text: "go".into(),
                later_matches: 1,
                turns_after: Some(1),
                side: Side::Assistant
            }
        );
        assert_eq!(
            live_anchor(&ring, 3, Side::User).unwrap(),
            Anchor::Prompt {
                text: "go".into(),
                later_matches: 0,
                turns_after: Some(0),
                side: Side::User
            }
        );
        assert!(live_anchor(&ring, 2, Side::User).is_err());
        assert!(live_anchor(&ring, 99, Side::Assistant).is_err());
    }

    #[test]
    fn a_held_message_is_not_a_turn() {
        let ring = vec![
            prompt(1, "go"),
            ev(2, EventKind::AssistantText, json!({ "text": "a" })),
            ev(
                3,
                EventKind::UserMessage,
                json!({ "text": "go", "mentions": [{ "userId": "bob" }] }),
            ),
        ];
        assert_eq!(
            live_anchor(&ring, 2, Side::Assistant).unwrap(),
            Anchor::Prompt {
                text: "go".into(),
                later_matches: 0,
                turns_after: Some(0),
                side: Side::Assistant
            }
        );
    }

    #[test]
    fn without_a_prompt_in_the_ring_the_point_is_refused_rather_than_counted() {
        let ring = vec![
            ev(
                5,
                EventKind::AssistantText,
                json!({ "text": "tail of an old turn" }),
            ),
            prompt(6, "next"),
        ];
        assert!(live_anchor(&ring, 5, Side::Assistant).is_err());
    }

    /// The first member of a queue flush: the prompt straight after it is the same vendor turn.
    #[test]
    fn a_queued_batch_is_one_turn_counted_from_its_first_member() {
        let ring = vec![
            prompt(1, "alpha"),
            ev(2, EventKind::AssistantText, json!({ "text": "a" })),
            prompt(3, "queued one"),
            prompt(4, "queued two"),
            ev(5, EventKind::AssistantText, json!({ "text": "b" })),
        ];
        assert_eq!(
            live_anchor(&ring, 3, Side::User).unwrap(),
            Anchor::Prompt {
                text: "queued one".into(),
                later_matches: 0,
                turns_after: Some(0),
                side: Side::User
            }
        );
    }

    /// A queue flush: two prompts back to back are one vendor turn, and a prompt carrying the
    /// chosen text in its `fullText` is a match on both sides alike.
    #[test]
    fn queued_prompts_are_one_turn_and_carried_text_is_a_match() {
        let ring = vec![
            prompt(1, "alpha"),
            ev(2, EventKind::AssistantText, json!({ "text": "a" })),
            prompt(3, "queued one"),
            prompt(4, "queued two"),
            ev(5, EventKind::AssistantText, json!({ "text": "b" })),
            ev(
                6,
                EventKind::UserMessage,
                json!({ "text": "continue", "fullText": "<held>alpha</held>continue" }),
            ),
            ev(7, EventKind::AssistantText, json!({ "text": "c" })),
        ];
        assert_eq!(
            live_anchor(&ring, 2, Side::Assistant).unwrap(),
            Anchor::Prompt {
                text: "alpha".into(),
                later_matches: 1,
                turns_after: Some(2),
                side: Side::Assistant
            }
        );
    }
}
