//! Rebinding — `manager.ts`'s `enqueueRebind` / `doRebind` / `rebindT1`, and the `session.setModel`
//! front door onto them.
//!
//! A rebind changes **how** a conversation is executed without changing *which* conversation it is:
//! the `sessionId`, the durable `conversationId`, the seq stream and the replay ring all survive it.
//! Design §4.1 prices the change in tiers; this file is the enforcement of that price.
//!
//! # The three things this file exists to keep true
//!
//! 1. **A restart is never silent** (§4.2). The tier is computed server-side, from the *live*
//!    binding and the adapter's real capabilities, and a tier above the caller's `acceptTier` is
//!    refused with the number they must accept. A UI that gets this wrong cannot make it wrong.
//! 2. **One live binding per conversation** (invariant I1). Two agents on one transcript with the
//!    same `--session-id` in the same cwd is corruption, not a tunable race, so requests are
//!    serialized per session through [`crate::state::State::rebind_gates`] and each recomputes its
//!    tier against the binding the previous one produced.
//! 3. **The conversation does not appear to end.** A T1 stops a process; nothing about that is a
//!    `session.lifecycle ended`, and [`crate::state::State::rebinding`] is what suppresses it.
//!
//! # Ownership: what crosses the `.await`, and what does not
//!
//! Every decision this file makes is taken in one `with_state` block that produces a plan, and the
//! plan carries *values* — a cloned `Arc<dyn AgentSession>`, a `BindingSpec`, an `Arc<dyn
//! AgentAdapter>` — never a borrow of state. The reason is the crate's standing rule (`lib.rs`) and
//! one thing specific to rebind: `adapter.start` can take seconds, and the state lock is the same
//! one every event delivery needs.
//!
//! The one thing that *cannot* be carried by value is the identity of the conversation row, because
//! the row is owned by the map. The TypeScript compares object identity to answer "was this
//! conversation torn down while the replacement was starting"; here
//! [`crate::state::LiveConversation::generation`] answers it by value.

use std::collections::BTreeMap;
use std::sync::Arc;

use cadre_protocol::binding::{
    endpoint_env, mcp_names, mode_refusal, permission_mode_grants_all, rebind_tier,
    reserved_cli_flag, reserved_cli_flag_refusal, reserved_spawn_arg, reserved_spawn_arg_refusal,
    tier_exceeds, vendor_permission_mode_change, vendor_spawn_permission_mode, ModeRefusal,
};
use cadre_protocol::generated::{
    BindingChangedData, BindingSpec, EventKind, McpServerConfig, PermissionMode,
    PermissionWithdrawalCause, RebindActor, RebindTarget, RebindTier, Role, SessionActivityState,
    SessionLifecycleChange, SessionMode, SessionState, SessionSummary, Vendor, Viewer,
};
use serde_json::Value;

use crate::adapter::{AgentAdapter, AgentSession};
use crate::manager::{Inner, ReplyContext, SessionManager};
use crate::state::{apply_binding, identity_of, redact_binding, Origin};

/// What one T0 needs after the lock is dropped.
struct T0Plan {
    agent: Arc<dyn AgentSession>,
    /// Only set when a turn was interrupted, which is the one case a T0 has to interrupt by hand.
    interrupted_turn: bool,
    /// The lease the planner released, when it released one — holder and connection, which is what
    /// {@link State::arm_turn} needs to put it back.
    ///
    /// **Carried so a refused interrupt can be undone.** The planner drops the lease before this
    /// runs, on the strength of `interrupt` being the explicit confirmation §4.2 asks for. That was
    /// safe while `interrupt()` could not fail for a reason the caller ignored; now that a host
    /// refusal is an error (see `ClaudeHostSession::control`), a refused interrupt returns here with
    /// the lease already gone and the vendor turn still running — so a later rebind would see an
    /// idle conversation and move the model mid-turn. Restoring it is the only honest thing to do
    /// with a turn nobody stopped. (Raised by an independent review.)
    interrupted_lease: Option<(Viewer, String)>,
    from: BindingSpec,
    next: BindingSpec,
    conversation_id: String,
}

/// What one T1 needs after the lock is dropped.
struct T1Plan {
    agent: Arc<dyn AgentSession>,
    epoch: u64,
    generation: u64,
    adapter: Arc<dyn AgentAdapter>,
    native_id: String,
    cwd: String,
    args: BTreeMap<String, Value>,
    env: BTreeMap<String, String>,
    mcp_servers: Option<BTreeMap<String, McpServerConfig>>,
    binding_id: Option<String>,
    from: BindingSpec,
    next: BindingSpec,
    conversation_id: String,
    summary: SessionSummary,
}

enum Plan {
    /// Answered already (a refusal, or a genuine no-op).
    Done,
    /// A discovered conversation with no binding: the ask is to *start* one, as the target asks.
    ///
    /// Carries the whole [`RebindTarget`] rather than its `mode`, which is #149 C6: the fields it
    /// used to drop (`model`, `endpoint`, `mcpServers`) were dropped *silently*, so the caller was
    /// answered "done" for a binding that was never applied. Boxed for the same reason the two plans
    /// below are — `Plan` is returned by value out of `with_state`.
    Awaken(Box<RebindTarget>),
    T0(Box<T0Plan>),
    T1(Box<T1Plan>),
}

/// Does this target ask for a different **model** and nothing else?
///
/// The question a resting conversation needs answered before it decides whether a rebind is worth
/// starting a process for. Every other field names something only a running agent has — a mode to
/// execute in, an endpoint to authenticate through, servers to connect, a terminal's size — so a
/// target carrying one of them is a request to *start* something and is honoured by awakening. A
/// model on its own is a fact about the next launch, and can simply be remembered.
///
/// `vendor` counts as "something else" even though an awakening refuses to change it: a target that
/// asks for one must reach the arm that says so, rather than being quietly parked as if it had been
/// accepted.
/// `restart` counts as "something else" for the plainest possible reason: it names a process, and
/// a resting conversation that parked it as a remembered fact would answer "restarted" to somebody
/// who asked for a process to exist.
fn model_only(to: &RebindTarget) -> bool {
    to.model.is_some()
        && to.vendor.is_none()
        && to.mode.is_none()
        && to.endpoint.is_none()
        && to.profile_id.is_none()
        && to.mcp_servers.is_none()
        && to.cols.is_none()
        && to.rows.is_none()
        && to.restart != Some(true)
}

impl SessionManager {
    // ------------------------------------------------------------- accessors

    /// The durable conversation a live session executes, or `None` for one outside the split.
    #[must_use]
    pub fn conversation_id_of(&self, session_id: &str) -> Option<String> {
        self.inner.with_state(|state| {
            state
                .conversation_of
                .get(session_id)
                .map(|c| c.conversation_id.clone())
        })
    }

    /// The live binding of a session (§2). `None` for mirrors and for sessions adopted raw.
    ///
    /// Returns the **unredacted** spec, because its callers are this daemon's own (a tier
    /// calculation, a relaunch). Everything that leaves the daemon goes through
    /// [`crate::state::redact_binding`], and the two `SessionSummary` fields a client reads
    /// (`endpoint`, `mode`) are redacted where they are written.
    #[must_use]
    pub fn binding_of(&self, session_id: &str) -> Option<BindingSpec> {
        self.inner.with_state(|state| {
            state
                .conversation_of
                .get(session_id)
                .map(|c| c.binding.clone())
        })
    }

    // ------------------------------------------------------------ the gate

    /// Serialize rebinds per session — **invariant I1**.
    ///
    /// Two concurrent requests must not both start an agent. Chaining them also means the second
    /// recomputes its tier against the binding the first produced, so a request that has become a
    /// no-op resolves as one rather than restarting a process for a change already applied.
    ///
    /// # Divergence: this awaits, where the TypeScript `void`s a promise
    ///
    /// `SessionManager.handle` in TypeScript fires the rebind and returns; its tests then `await` a
    /// 10 ms timer. Here `handle` awaits the whole thing, which is the divergence `manager.rs`
    /// already documents for every other command. It has one consequence worth naming: a test that
    /// wants *concurrent* rebinds has to say so (`tokio::join!`), because calling `handle` three
    /// times in sequence is now genuinely sequential. That is the honest shape — the TypeScript
    /// test's "concurrency" was an artefact of the fire-and-forget dispatch.
    pub(crate) async fn enqueue_rebind(
        &self,
        session_id: &str,
        to: RebindTarget,
        accept_tier: RebindTier,
        interrupt: bool,
        ctx: &ReplyContext,
    ) {
        /*
          **`endpoint`, `mcpServers` and `profileId` are the machine owner's alone over the relay**
          (issue #867),
          for the reason `ops::spawn_role_refusal` gives: an MCP server's `command` runs a program
          before any tool call is asked about, and an endpoint decides where the host's credentials
          go. Without this a collaborator could not set them on a spawn but could on the very next
          command, and a rebind of a discovered conversation is also how one is awakened into a
          chosen binding. Checked before the ticket, so a refusal queues behind nothing.
        */
        let relay_role = self.relay_machine_role(ctx);
        if (to.endpoint.is_some() || to.mcp_servers.is_some() || to.profile_id.is_some())
            && relay_role.is_some()
            && relay_role != Some(Some(Role::Owner))
        {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    session_id,
                    "only this machine's owner may change a session's endpoint, MCP servers, or provider profile",
                    None,
                );
            });
            return;
        }
        self.gated_rebind(session_id, to, accept_tier, interrupt, false, ctx)
            .await;
    }

    /// Run one rebind through the per-session gate (invariant I1).
    async fn gated_rebind(
        &self,
        session_id: &str,
        to: RebindTarget,
        accept_tier: RebindTier,
        interrupt: bool,
        at_turn_end: bool,
        ctx: &ReplyContext,
    ) {
        let mut ticket = RebindTicket::take(&self.inner, session_id);
        // `lock_owned` rather than `lock`: an `OwnedMutexGuard` borrows nothing, so the guard can be
        // dropped before the ticket without the borrow checker forcing the two lifetimes together.
        let guard = Arc::clone(&ticket.gate).lock_owned().await;
        // Marked *after* the gate is held and cleared when the ticket drops, so the window in which
        // `stop` skips the settle is exactly the window in which settling would deadlock.
        ticket.mark_active();
        self.do_rebind(session_id, to, accept_tier, interrupt, at_turn_end, ctx)
            .await;
        drop(guard);
        drop(ticket);
    }

    /// Apply the models that were picked mid-turn and whose turn has now settled (#1418).
    ///
    /// Called by `run_due_flushes` **before** it delivers any queue, so a follow-up typed during
    /// the same turn is the first turn under the new model. The pick goes through the ordinary
    /// `session.setModel` path with the picker's own context — so `binding_changed` names them and
    /// a refusal reaches them — except that the advisory turn lease is not a reason to refuse it:
    /// the switch was asked for while the turn ran, and holding the keyboard is not a turn.
    pub(crate) async fn apply_due_models(&self) {
        let due = self.inner.with_state(crate::state::State::take_model_due);
        for session_id in &due {
            let Some(pending) = self
                .inner
                .with_state(|state| state.pending_models.get(session_id).cloned())
            else {
                continue;
            };
            let to = RebindTarget {
                model: Some(pending.model.clone()),
                vendor: None,
                mode: None,
                profile_id: None,
                permission_mode: None,
                endpoint: None,
                mcp_servers: None,
                cols: None,
                rows: None,
                restart: None,
            };
            self.gated_rebind(session_id, to, RebindTier::T0, false, true, &pending.ctx)
                .await;
            self.inner.with_state(|state| {
                /*
                  **The pick is spent whatever the rebind did** - applied, or refused with a reply
                  to the picker (a T1 the T0 ceiling refused, a role check). An entry left behind
                  would hold the hint up and hold the queue, which `flush_queue` keeps back while a
                  pick waits.

                  **Only this pick, by its stamp.** It stayed in the map through the rebind as the
                  queue's barrier, so `set_model` completes before any drain can deliver. If it was
                  re-parked because a new turn had begun, or a newer pick replaced it, the stamp
                  differs and that entry is left for its own turn end.
                */
                if state.spend_pending_model(session_id, pending.generation) {
                    state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
                }
                // The queue was held back for this switch; release it now that the switch is done.
                if !state.flush_due.iter().any(|id| id == session_id) {
                    state.flush_due.push(session_id.clone());
                }
            });
        }
    }

    /// Wait for any *queued* rebind of this session to settle. Never fails.
    ///
    /// Called by `stop`/`stop_all`, so a teardown does not interleave with a rebind's own restart
    /// unnecessarily. **Skipped while a rebind is active**, which is the reentrant case: a rebind
    /// calls `stop` from two of its own branches, and waiting there would be waiting for itself.
    /// See [`crate::state::State::rebind_active`] for why skipping is safe rather than merely
    /// convenient.
    pub(crate) async fn settle_rebind(&self, session_id: &str) {
        let skip = self
            .inner
            .with_state(|state| state.rebind_active.contains(session_id));
        if skip {
            return;
        }
        self.settle_rebind_unconditionally(session_id).await;
    }

    /// Wait for **every** rebind of this session, active ones included.
    ///
    /// Only `stop_all` may call this, and the restriction is the deadlock argument: nothing a rebind
    /// runs reaches `stop_all`, so this can never be entered by the task holding the gate.
    ///
    /// It exists because [`Self::settle_rebind`]'s skip is wrong for shutdown specifically. Skipping
    /// lets `stop_all` return while a T1 is parked in `adapter.start`; the generation check then
    /// stops the replacement, so nothing is left running — but a *process is briefly started after
    /// the daemon said it had shut down*, which is a promise `stop_all` should not break. The
    /// TypeScript's `settleRebind` has no guard at all and therefore waits here; this is that
    /// behaviour, restored for the one caller that needs it.
    ///
    /// **Not covered by a test.** Making the race deterministic needs an adapter double that can
    /// park inside `start`, which the doubles in [`crate::testing`] cannot do; a timing-based test
    /// would be the kind of flake that gets blamed on something else later. Stated rather than
    /// asserted.
    pub(crate) async fn settle_rebind_all(&self, session_id: &str) {
        self.settle_rebind_unconditionally(session_id).await;
    }

    async fn settle_rebind_unconditionally(&self, session_id: &str) {
        let present = self
            .inner
            .with_state(|state| state.rebind_gates.contains_key(session_id));
        if !present {
            return;
        }
        let ticket = RebindTicket::take(&self.inner, session_id);
        drop(Arc::clone(&ticket.gate).lock_owned().await);
        drop(ticket);
    }

    // -------------------------------------------------------------- deciding

    async fn do_rebind(
        &self,
        session_id: &str,
        to: RebindTarget,
        accept_tier: RebindTier,
        interrupt: bool,
        at_turn_end: bool,
        ctx: &ReplyContext,
    ) {
        let registry = Arc::clone(&self.inner.deps.registry);
        // Read before the state lock below, which `relay_machine_role` would otherwise re-enter.
        let relay_role = self.relay_machine_role(ctx);
        let native_account_authorized = self.native_account_permit(ctx);
        let plan = self.inner.with_state(|state| {
            // A rebind queued behind another one can arrive after shutdown began; starting an agent
            // then would outlive the daemon's own teardown.
            if state.provider_suspended(session_id) {
                state.reply_error(ctx, session_id, "this session is suspended; resume it before changing its binding", None);
                return Plan::Done;
            }
            if to.model.is_some() && !state.is_tracked(session_id) {
                state.reply_error(ctx, session_id, "mirrored sessions cannot change model", None);
                return Plan::Done;
            }
            if state.stopping_all || state.stopping.contains(session_id) {
                return Plan::Done;
            }
            // **Not while its CLI is being replaced (#1371).** A resting conversation CADRE
            // started keeps its exited agent in the map, so a rebind carrying a mode reaches T1 and
            // starts a process without passing through `awaken`'s identical check.
            if let Some(vendor) = state.summaries.get(session_id).map(|s| s.vendor) {
                if state.vendors_updating.contains(&vendor) {
                    let label = cadre_protocol::providers::descriptor(vendor).label;
                    state.reply_error(
                        ctx,
                        session_id,
                        &format!(
                            "{label} is being updated on this machine; try again once the update has finished"
                        ),
                        None,
                    );
                    return Plan::Done;
                }
            }
            // State first, and before the conversation lookup: a conversation nothing of ours
            // executes has a summary but no binding, so checking the binding first would answer
            // "unknown session" about one that plainly exists.
            match state.state_of(session_id) {
                SessionState::Occupied => {
                    let message = state.occupied_refusal(session_id);
                    state.reply_error(ctx, session_id, &message, None);
                    return Plan::Done;
                }
                // **Choosing a model for a conversation that is resting records the choice; it does
                // not start a process.**
                //
                // The composer leaves the picker live beside "Nothing is running this session.
                // Sending starts Claude again", which is right — a process about to be started can
                // be started under any model. What the two existing routes did with that click was
                // wrong in both directions: a *discovered* conversation fell into the awaken arm
                // below and launched a vendor process on a selection, and one CADRE had spawned
                // fell past it to the `known` check, whose `state.sessions` lookup either answered
                // `unknown session` about the conversation the reader was looking at or, for a
                // corpse still in the map, ran `set_model` against an agent that had exited and
                // reported success. Silently, both ways: a targeted `reply_error` correlates with
                // nothing in `sentText`, so no send-failure notice is written and the picker simply
                // snaps back.
                //
                // Model-only, deliberately. A target carrying a `mode` is the second write intent
                // (§4) — "open this in a terminal" is a request to *start* something, and the arm
                // below still honours it by awakening. This one carries no such request.
                //
                // The summary moves now rather than at the awakening, because the picker is not
                // optimistic: it draws whatever the daemon last reported, so a choice the daemon
                // acknowledged only by silence is a choice the reader watches fail.
                SessionState::Dead if model_only(&to) => {
                    // Recording a choice is still a write, so it takes the observer gate the live
                    // path below applies: an observer may watch a resting conversation, not decide
                    // which model the next person to wake it gets.
                    let who = identity_of(ctx, None);
                    if state.refuse_observer(ctx, session_id, &who.user_id, None) {
                        return Plan::Done;
                    }
                    state.clear_pending_model(session_id);
                    if let Some(summary) = state.summaries.get_mut(session_id) {
                        summary.model = to.model.clone();
                    }
                    state.pending_rebind.insert(session_id.to_string(), to);
                    // `Created`, which is this daemon's spelling of "roster refresh, here is the
                    // current summary" — see `SessionManager::mark_title`, which moves a name the
                    // same way. A new `change` value would break every client switching on three.
                    state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
                    return Plan::Done;
                }
                // The second write intent (§4): switching a discovered conversation to the terminal
                // view is a rebind request against something with no binding to rebind. Awaken it
                // *as asked* rather than refusing, which is the whole point — the user asked for a
                // terminal.
                //
                // **The whole target goes through, not just the mode (#149 C6).** This branch used
                // to pass `to.mode` alone, so a `session.setModel` — a rebind carrying `model` and
                // nothing else — reached `awaken` as `mode: None` and woke the conversation under
                // the vendor default, with no refusal: the caller was told the operation succeeded
                // and got the wrong model. `endpoint` and `mcpServers` went the same way.
                SessionState::Dead
                    if state.origins.get(session_id) == Some(&Origin::Discovered) =>
                {
                    // The one field an awakening cannot honour, so it is refused rather than
                    // dropped. A discovered conversation's vendor is decided by the transcript on
                    // disk — resuming a Claude transcript under Codex would resume nothing — and
                    // the bound path already refuses a vendor change as tier T3.
                    let vendor = state.summaries.get(session_id).map(|s| s.vendor);
                    if let (Some(asked), Some(actual)) = (to.vendor, vendor) {
                        if asked != actual {
                            let asked = cadre_protocol::binding::vendor_wire_name(asked);
                            let actual = cadre_protocol::binding::vendor_wire_name(actual);
                            state.reply_error(
                                ctx,
                                session_id,
                                &format!(
                                    "cannot rebind this {actual} conversation to {asked}: its \
                                     vendor is fixed by the transcript it resumes"
                                ),
                                None,
                            );
                            return Plan::Done;
                        }
                    }
                    return Plan::Awaken(Box::new(to));
                }
                _ => {}
            }
            if state
                .sessions
                .get(session_id)
                .is_some_and(|s| s.interrupting)
            {
                state.reply_error(
                    ctx,
                    session_id,
                    "interruption in progress; retry after it finishes",
                    None,
                );
                return Plan::Done;
            }
            let known = state.sessions.contains_key(session_id)
                && state.summaries.contains_key(session_id)
                && state.conversation_of.contains_key(session_id);
            if !known {
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("unknown session {session_id}"),
                    None,
                );
                return Plan::Done;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, session_id, &who.user_id, None) {
                return Plan::Done;
            }
            let session = state.sessions.get(session_id).expect("checked above");
            let agent = Arc::clone(&session.agent);
            let epoch = session.epoch;
            let can_set_model = agent.can_set_model();
            let vendor_session_id = agent.vendor_session_id();
            let live = state
                .conversation_of
                .get(session_id)
                .expect("checked above");
            let from = live.binding.clone();
            let Some(tier) = rebind_tier(&from, &to, can_set_model, live.mcp_servers.as_ref())
            else {
                // Nothing changed. A no-op is not an error — a UI that re-sends its own state must
                // not be answered with a refusal, and must not restart anything either.
                //
                // **Except that it withdraws a pick waiting for the turn to end** (#1418): choosing
                // the running model again mid-turn is "never mind", and the waiting switch must not
                // land on the next turn after the person took it back.
                if model_only(&to) && state.clear_pending_model(session_id) {
                    state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
                }
                return Plan::Done;
            };
            if tier == RebindTier::T2 || tier == RebindTier::T3 {
                let name = tier_name(tier);
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("rebind tier {name} (vendor change) is not implemented yet"),
                    None,
                );
                return Plan::Done;
            }
            // A mode is only a destination if something can execute it. Recording a mode the running
            // process does not implement would make the summary and the durable binding row lie
            // about how the conversation is being executed, which is the whole point of recording
            // them.
            if let Some(refusal) = mode_unavailable(&registry, to.mode, from.vendor, &live.args) {
                state.reply_refusal(ctx, session_id, &refusal);
                return Plan::Done;
            }
            // The reserved vendor-flag namespace again, at the other surface that builds a command
            // line — **this is the second gate `lib.rs` used to record as absent**. `session.rebind`
            // carries no args of its own: a T1 relaunches the conversation's stored `live.args` with
            // the daemon's `resume` added, so this re-checks what a spawn accepted rather than
            // anything the rebinding caller sent. It is here because the rule is about *launching*,
            // not about one command: a conversation whose args predate the reservation, or one that
            // reached `conversation_of` through a path other than `spawn`, must not have its
            // identity flags reach the CLI on the next restart, where `--resume <nativeId>` and a
            // smuggled `--resume <other>` would be on one command line with the smuggled one last
            // and therefore winning.
            //
            // T1 only. A T0 changes the model in place and starts no process, so refusing one would
            // be a rule about command lines applied where there is no command line. Refused before
            // the running agent is stopped, so the refusal costs the conversation nothing.
            if tier == RebindTier::T1 {
                if agent.requires_native_account_owner() && !native_account_authorized {
                    state.reply_error(ctx, session_id, "only this machine's owner may restart a protected coding-provider account", None);
                    return Plan::Done;
                }
                /*
                  **A T1 starts a replacement process, so it takes the spawn rule's machine-role
                  half** (issue #867), as an awakening does: a per-session grant can raise a machine
                  observer on one conversation, which lets them type into the agent that is running,
                  not start another. Refused here, before the running agent is stopped.
                */
                if let Some(message) =
                    crate::ops::spawn_role_refusal(relay_role, &crate::ops::bare_spawn_args())
                {
                    state.reply_error(ctx, session_id, &message, None);
                    return Plan::Done;
                }
                let vendor = to.vendor.unwrap_or(from.vendor);
                if let Some(flag) = reserved_cli_flag(vendor, &live.args) {
                    let message = reserved_cli_flag_refusal(flag, vendor);
                    state.reply_error(ctx, session_id, &message, None);
                    return Plan::Done;
                }
                if let Some(key) = reserved_spawn_arg(vendor, &live.args) {
                    let message = reserved_spawn_arg_refusal(key, vendor);
                    state.reply_error(ctx, session_id, &message, None);
                    return Plan::Done;
                }
            }
            if tier_exceeds(tier, accept_tier) {
                // The rule that a restart is never a silent toggle (§4.2), enforced server-side
                // rather than left to the UI: the caller is told the real cost and must ask again
                // having accepted it.
                let name = tier_name(tier);
                let restarts = if tier == RebindTier::T1 {
                    " (restarts the agent process)"
                } else {
                    ""
                };
                let accepted = tier_name(accept_tier);
                state.reply_error(
                    ctx,
                    session_id,
                    &format!(
                        "rebind costs {name}{restarts}, above the accepted {accepted}; resend \
                         session.rebind with acceptTier \"{name}\""
                    ),
                    None,
                );
                return Plan::Done;
            }
            /*
              **A model picked mid-turn waits for the turn (#1418)** rather than being refused or
              applied. Only a model-only T0 that did not ask to interrupt: a T1 would restart the
              process under the turn, and `interrupt` is the person saying they do want it stopped.

              The witness is the activity lifecycle, not the lease below — the lease is advisory and
              an ordinary GUI send never claims one, so a turn usually runs with no lease at all and
              this path used to call `set_model` straight into it. Applied where the lifecycle next
              reaches `idle`: `State::arm_pending_model`, then `apply_due_models`.
            */
            let turn_running = state
                .sessions
                .get(session_id)
                .is_some_and(|s| *s.lifecycle.state() != SessionActivityState::Idle);
            if turn_running && tier == RebindTier::T0 && !interrupt && model_only(&to) {
                let model = to.model.clone().expect("model_only");
                state.park_pending_model(session_id, model, ctx);
                return Plan::Done;
            }
            // §4.2: rebind requires idle. The daemon's only witness to "a turn is under way" is the
            // turn lease, which `session.input` arms — so a held lease is treated as busy.
            // `interrupt` is the explicit confirmation the rule calls for. A switch held for the
            // end of a turn is past that rule already: the turn it waited for has settled.
            let holder = if at_turn_end {
                None
            } else {
                state.turns.get(session_id).map(|t| t.holder.name.clone())
            };
            // Kept so a refused interrupt can put it back: see `T0Plan::interrupted_lease`.
            let mut interrupted_lease: Option<(Viewer, String)> = None;
            if let Some(holder) = &holder {
                if !interrupt {
                    state.reply_error(
                        ctx,
                        session_id,
                        &format!("rebind requires an idle conversation; {holder} holds the turn"),
                        None,
                    );
                    return Plan::Done;
                }
                if let Some(lease) = state.turns.remove(session_id) {
                    interrupted_lease = Some((lease.holder.clone(), lease.connection_id.clone()));
                    (lease.cancel)();
                }
                state.emit_turn(session_id, None);
            }
            /*
              **A rebind that names a model or a vendor supersedes a pick still waiting for the turn**,
              and only once it has passed every refusal above: a refused request must not take the
              accepted one back with it. A permission-mode or endpoint change leaves the pick alone -
              it is about something else, and the pick still says which model runs next.
            */
            //
            // Not the turn-end apply's own pick, which stays as the queue's barrier until the switch
            // has completed: `apply_due_models` spends it then.
            if !at_turn_end
                && (to.model.is_some() || to.vendor.is_some())
                && state.clear_pending_model(session_id)
            {
                state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
            }

            state.invalidate_input(session_id);
            let next = next_binding(&from, &to);
            let live = state
                .conversation_of
                .get(session_id)
                .expect("checked above");
            let conversation_id = live.conversation_id.clone();
            if tier == RebindTier::T0 {
                return Plan::T0(Box::new(T0Plan {
                    agent,
                    interrupted_turn: holder.is_some(),
                    interrupted_lease,
                    from,
                    next,
                    conversation_id,
                }));
            }

            // T1. Resolve the replacement adapter **by mode**, not by vendor alone: a conversation
            // bound in `sdk` mode carries no `adapterId`, so resolving by vendor would hand back the
            // sdk adapter and restart it while recording `pty`. `mode_unavailable` above has already
            // confirmed one exists for a caller-named mode; this covers the case where the mode is
            // carried over unchanged.
            let adapter_id = live.args.get("adapterId").and_then(Value::as_str);
            let Some(adapter) = registry.resolve_for_mode(next.vendor, next.mode, adapter_id)
            else {
                let vendor = cadre_protocol::binding::vendor_wire_name(next.vendor);
                let mode = cadre_protocol::binding::mode_wire_name(next.mode);
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("no {vendor} adapter available for mode {mode}"),
                    None,
                );
                return Plan::Done;
            };
            // For Claude the daemon supplied its own session id at spawn, so the transcript stem
            // *is* the CADRE session id and the fallback is exact. Codex names its rollout after a
            // thread id it only learns at runtime; resuming a guess there would attach to nothing,
            // or to something else — after the old process has already been stopped.
            let native_id = vendor_session_id
                .or_else(|| live.native_session_id.clone())
                .or_else(|| {
                    if next.vendor == Vendor::Claude {
                        Some(session_id.to_string())
                    } else {
                        None
                    }
                });
            let Some(native_id) = native_id else {
                let vendor = cadre_protocol::binding::vendor_wire_name(next.vendor);
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("cannot resume: no {vendor} session id is known yet"),
                    None,
                );
                return Plan::Done;
            };
            // The env the replacement gets: the conversation's own, with the *new* endpoint
            // materialised over it. Recomputed rather than carried, because a rebind that changed
            // the endpoint must not leave the old `ANTHROPIC_BASE_URL` behind.
            let mut env = live.env.clone();
            if let Some(endpoint) = &next.endpoint {
                env.extend(endpoint_env(next.vendor, endpoint));
            }
            let mut args = live.args.clone();
            match &next.profile_id {
                Some(profile_id) => {
                    args.insert("profileId".to_string(), Value::String(profile_id.clone()));
                }
                None => {
                    args.remove("profileId");
                }
            }
            let resume_key = if next.vendor == Vendor::Claude {
                "resume"
            } else {
                "resumeThreadId"
            };
            args.insert(resume_key.to_string(), Value::String(native_id.clone()));
            let plan = T1Plan {
                agent,
                epoch,
                generation: live.generation,
                adapter,
                native_id,
                cwd: live.cwd.clone(),
                args,
                env,
                mcp_servers: to.mcp_servers.clone().or_else(|| live.mcp_servers.clone()),
                binding_id: state.session_bindings.get(session_id).cloned(),
                from,
                next,
                conversation_id,
                summary: state
                    .summaries
                    .get(session_id)
                    .expect("checked above")
                    .clone(),
            };
            state.rebinding.insert(session_id.to_string());
            Plan::T1(Box::new(plan))
        });

        match plan {
            Plan::Done => {}
            Plan::Awaken(to) => self.awaken(session_id, ctx, Some(*to)).await,
            Plan::T0(plan) => self.rebind_t0(session_id, *plan, ctx).await,
            Plan::T1(plan) => self.rebind_t1(session_id, *plan, ctx).await,
        }
    }

    // ------------------------------------------------------------------- T0

    /// T0 — change the model in place. No process is started or stopped.
    async fn rebind_t0(&self, session_id: &str, plan: T0Plan, ctx: &ReplyContext) {
        // §4.2's "or explicitly interrupts". A T1 gets this for free — stopping the agent interrupts
        // the query on its way out — but a T0 leaves the process running, so without this the flag
        // would release the lease and let the model change land mid-turn against a turn nobody
        // stopped.
        if plan.interrupted_turn
            && !self
                .interrupt_agent(session_id, Arc::clone(&plan.agent), ctx)
                .await
        {
            /*
              **The turn is still running, so its lease goes back.** The planner dropped it on the
              strength of this interrupt, and `interrupt_agent` has just reported that it did not
              happen — a refusal the adapter now surfaces rather than swallowing. Leaving the lease
              gone would let the next rebind read the conversation as idle and move the model under a
              turn nobody stopped, which is the exact thing §4.2's rule exists to prevent.
              (Raised by an independent review.)
            */
            if let Some((holder, connection_id)) = plan.interrupted_lease {
                self.inner.with_state(|state| {
                    state.arm_turn(session_id, holder, &connection_id);
                    // `arm_turn` takes the lease but does not announce it, and the planner already
                    // broadcast `holder: null` when it released it — so without this every viewer
                    // would still see an idle conversation while the daemon holds a lease.
                    state.emit_turn(session_id, None);
                });
            }
            return;
        }
        /*
          **Only the fields that actually moved.** This used to call `set_model` unconditionally,
          which was correct while `model` was the only T0-able field — a T0 was reached only when
          the model changed. It stopped being correct the moment `permissionMode` became T0 too: a
          mode-only change would have called `set_model("")` (the `unwrap_or_default`), which is a
          real round trip that resets the session's model. So each half is guarded by its own
          comparison, and a T0 that moves neither sends nothing.
        */
        if plan.next.model != plan.from.model {
            let model = plan.next.model.clone().unwrap_or_default();
            if let Err(err) = plan.agent.set_model(&model).await {
                self.inner.with_state(|state| {
                    state.reply_error(
                        ctx,
                        session_id,
                        &format!("model change failed: {err}"),
                        None,
                    );
                });
                return;
            }
        }
        if plan.next.permission_mode != plan.from.permission_mode {
            // `plan` is the vendor's, in both directions (`vendor_permission_mode_change`).
            // No-approval mode is CADRE's gate, which a driver may hand to its vendor's own bypass
            // (#1417): told before the mode change when leaving it, after when entering it, so a
            // move between `bypass` and `plan` never leaves the vendor bypassing a plan.
            let to = plan
                .next
                .permission_mode
                .clone()
                .unwrap_or(PermissionMode::Ask);
            let was_bypass = permission_mode_grants_all(plan.from.permission_mode.as_ref());
            let is_bypass = permission_mode_grants_all(Some(&to));
            if was_bypass && !is_bypass {
                /*
                  **Refused when the vendor cannot leave its bypass**, and nothing is applied: a
                  session the CLI goes on approving by itself, under a picker that says a person is
                  asked, is the one outcome a person turning approvals back on must not get.
                */
                if let Err(err) = plan.agent.set_approvals_bypassed(false).await {
                    self.inner.with_state(|state| {
                        state.reply_error(
                            ctx,
                            session_id,
                            &format!("could not put this session in {to} mode: {err}"),
                            None,
                        );
                    });
                    return;
                }
            }
            if let Some(vendor_mode) =
                vendor_permission_mode_change(plan.from.permission_mode.as_ref(), &to)
            {
                if let Err(err) = plan.agent.set_permission_mode(vendor_mode).await {
                    /*
                      **Nothing has landed, so nothing is applied.** No path can reach this branch
                      with *both* a model and a permission mode in the target, so the model half
                      above did not send. The fence is `manager.rs`'s, and it is on the mode: a
                      `session.rebind` is refused outright when its target names one, so the two
                      remaining doors each name a single field — `session.setModel` sends
                      `permissionMode: None`, `session.setPermissionMode` sends `model: None`. (A
                      model-only `session.rebind` is still allowed, which is why the invariant is
                      about the pair and not about the model: it carries no mode, so it cannot
                      reach this branch either.) A repair pass that also wrote the binding was
                      written and then removed for being unreachable.
                    */
                    self.inner.with_state(|state| {
                        // Named as the mode it failed to reach rather than as "a rebind failed":
                        // the picker has to go back to what the session is really in, and the
                        // reader has to be told which of the two it is.
                        state.reply_error(
                            ctx,
                            session_id,
                            &format!("could not put this session in {to} mode: {err}"),
                            None,
                        );
                    });
                    return;
                }
            }
            if is_bypass && !was_bypass {
                // Not fatal: a vendor that stays asking is answered by CADRE's gate, which is what
                // no-approval mode meant before #1417. Said on stderr rather than to the session.
                if let Err(err) = plan.agent.set_approvals_bypassed(true).await {
                    eprintln!(
                        "[cadre] {session_id}: the agent stays asking in no-approval mode, so \
                         CADRE answers each request: {err}"
                    );
                }
            }
        }
        self.inner.with_state(|state| {
            if let Some(live) = state.conversation_of.get_mut(session_id) {
                live.binding = plan.next.clone();
            }
            if let Some(summary) = state.summaries.get_mut(session_id) {
                apply_binding(summary, &plan.conversation_id, &plan.next);
            }
            // With the binding, never before it: see `note_permission_mode_actor`.
            state.note_permission_mode_actor(
                session_id,
                &plan.next,
                &identity_of(ctx, None),
                ctx.local,
            );
            state.emit_session_event(
                session_id,
                EventKind::BindingChanged,
                binding_changed_json(&BindingChangedData {
                    conversation_id: plan.conversation_id.clone(),
                    tier: RebindTier::T0,
                    from: redact_binding(&plan.from),
                    to: redact_binding(&plan.next),
                    restarted: false,
                    lost: Vec::new(),
                    by: rebind_actor(ctx),
                }),
            );
        });
        self.record_binding(&plan.conversation_id, &plan.next, session_id)
            .await;
        self.inner.with_state(|state| {
            state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
        });
    }

    // ------------------------------------------------------------------- T1

    /// T1 — native resume (§4.1). Stops the agent, resumes the same vendor session in place, and
    /// keeps the conversation's `sessionId`, seq stream and replay ring continuous across it.
    ///
    /// Resume **in place**, never `forkSession`: §3.3 measured that forking discards the session's
    /// file-history/undo state, and a rebind is not a branch.
    ///
    /// # The ordering, and why each step is where it is
    ///
    /// 1. **Stop, then wait for the pump.** Not merely `stop().await`: the pump task is what turns
    ///    a closed stream into `finish_session`, and reading the outgoing seq before it has drained
    ///    would hand the replacement a `start_seq` that the outgoing session then walks past —
    ///    two events with one seq.
    /// 2. **Withdraw, then de-register.** The `rebound` withdrawals are emitted while the outgoing
    ///    session is still in `sessions`, because they belong on *its* stream, before the
    ///    announcement of the binding that replaced it. A withdrawal stamped after `binding_changed`
    ///    would read as the new binding's business.
    /// 3. **Announce after the restart succeeded.** A `binding_changed` written before the fact
    ///    would claim `restarted: true` for a transition that may then fail — and, emitted on the
    ///    outgoing session, would consume the sequence number the replacement is about to start
    ///    from.
    async fn rebind_t1(&self, session_id: &str, mut plan: T1Plan, ctx: &ReplyContext) {
        let _file_launch = self.inner.file_launch_gate.read().await;
        // Step 1. `rebinding` was set under the same lock that produced this plan, so the pump
        // cannot observe the stop as an ending even if it runs before this line.
        // Reserve the replacement before stopping the old process: Git custody cannot enter
        // between the old reaper's receipt and the replacement's admission.
        let writer = match self.admit_native_writer(&plan.cwd, session_id) {
            Ok(writer) => writer,
            Err(error) => {
                self.inner.with_state(|state| {
                    state.reply_error(ctx, session_id, &error, None);
                    state.rebinding.remove(session_id);
                });
                return;
            }
        };
        let stopped = match plan.agent.stop().await {
            Ok(()) => self.confirm_native_exit(&plan.agent).await,
            Err(error) => Err(format!("native stop failed: {error}")),
        };
        if let Err(error) = stopped {
            // The replacement start has not been invoked, so this reservation can be cancelled.
            self.inner.with_state(|state| {
                state.uncertain_stops.insert(session_id.into());
                state.reply_error(ctx, session_id, &error, None);
                state.rebinding.remove(session_id);
            });
            self.cancel_native_admission(writer);
            return;
        }
        self.inner.await_pump(session_id, plan.epoch).await;
        // Exactly one capture loop per binding (§2.2), stopped **after** the agent rather than
        // before it — a divergence from the TypeScript, which calls `stopCapture` first.
        //
        // `CaptureLoop::stop` aborts the timer and then runs one final pass, so ordering it before
        // the agent means the last thing the dying CLI flushes on its way out is never mirrored by
        // *this* binding. On a rebind that succeeds the replacement's loop picks those bytes up
        // later (the vault appends from the copy's own size), but on a T1 whose `adapter.start`
        // fails there is no replacement — `stop` runs, finds the loop already gone, and the final
        // turn is lost. Nothing overlaps either way, because `stop` awaits the aborted task before
        // its final pass.
        self.stop_capture(session_id).await;

        // Step 2, under one lock: the withdrawals land on the outgoing stream, and the ring and seq
        // are read *after* them so the replacement inherits both.
        let carried = self.inner.with_state(|state| {
            // The process that was holding these questions no longer exists, and the one replacing
            // it has never heard of them: a `tool_use_id` belongs to the CLI invocation that minted
            // it, so no decision made after this point can reach anything. An adapter with its own
            // gate has usually withdrawn them already, with a reason only it can give; this then
            // finds nothing and adds nothing.
            state.withdraw_pending(
                session_id,
                &PermissionWithdrawalCause::Rebound,
                "the conversation was rebound, so the process holding this call was replaced",
            );
            state.invalidate_input(session_id);
            let outgoing = state.sessions.remove(session_id)?;
            // Into the floor as well as `carried`: a rebind that fails or is aborted after this
            // leaves nothing else holding where the stream got to. See [`State::seq_floor`].
            state.raise_seq_floor(session_id, outgoing.last_seq() + 1);
            Some((outgoing.last_seq() + 1, outgoing.snapshot()))
        });
        let (start_seq, seed) = carried.unwrap_or((0, Vec::new()));

        // Durability layer 3 (§2.2), at the seam that matters: the vendor swept the transcript, so
        // `--resume` would fail. CADRE puts it back and then resumes unchanged.
        self.restore_transcript(plan.next.vendor, session_id, &plan.native_id)
            .await;
        let mut args = plan.args.clone();
        self.with_transcript_path(
            &plan.next,
            &mut args,
            plan.next.vendor,
            &plan.native_id,
            &plan.cwd,
        );
        // A relaunch keeps whatever the spawn decided about plugin tools.
        let owner_local = self
            .inner
            .with_state(|state| state.started_locally.contains(session_id));
        let started = plan
            .adapter
            .start(crate::adapter::SpawnOptions {
                session_id: Some(session_id.to_owned()),
                provider_account_source: None,
                tool_free_planning: false,
                owner_local,
                native_account_authorized: self.native_account_permit(ctx),
                cwd: plan.cwd.clone(),
                args,
                model: plan.next.model.clone(),
                // The relaunch carries the mode the T1 is moving *to*, for the reason the spawn
                // does. A restart is the one moment the vendor flag and the live control request
                // agree by construction, because there is no live session yet to disagree with.
                permission_mode: plan
                    .next
                    .permission_mode
                    .as_ref()
                    .and_then(vendor_spawn_permission_mode)
                    .map(str::to_owned),
                bypass_approvals: permission_mode_grants_all(plan.next.permission_mode.as_ref()),
                env: plan.env.clone(),
                mcp_servers: plan.mcp_servers.clone().unwrap_or_default(),
                cols: plan.next.cols,
                rows: plan.next.rows,
            })
            .await;
        let started = match started {
            Ok(started) => started,
            Err(err) => {
                self.native_launch_failed(writer, &err.to_string());
                // The conversation has no binding now. Retire it rather than leaving a summary that
                // claims to be running a process that does not exist — and retire it through the
                // normal path, so the binding row, roles and turn lease go with it. `rebinding`
                // stays set across the `stop` below: it is what tells `stop` not to wait on the very
                // rebind that is calling it.
                self.inner.with_state(|state| {
                    state.reply_error(ctx, session_id, &format!("rebind failed: {err}"), None);
                });
                self.stop(session_id).await;
                self.inner.with_state(|state| {
                    state.rebinding.remove(session_id);
                });
                return;
            }
        };

        self.observe_native_writer(writer, Arc::clone(&started.session));
        // As at spawn: record the size the PTY allocated, not the one that was requested. Done
        // before the plan's binding is written into state, so a `{ cols }` rebind that follows
        // prices against the running geometry rather than the requested one.
        if plan.next.mode == SessionMode::Pty {
            if let Some(pty) = started.session.pty() {
                plan.next.cols = pty.cols();
                plan.next.rows = pty.rows();
            }
        }
        let agent = Arc::clone(&started.session);
        // What disk says the vendor offers, for the re-advertisement below: the new agent has not
        // spoken yet, so without this the composer would fall back to CADRE's six until its
        // handshake lands. Read here, outside the lock, because the read walks directories.
        let fallback = self
            .inner
            .disk_commands
            .get(plan.summary.vendor, &plan.summary.cwd)
            .await;
        // The conversation was torn down while the new process was starting (`stop`, `stop_all`).
        // Two live agents is the corruption I1 exists to prevent, so the newcomer loses — and it is
        // handed back out of the lock to be stopped, rather than dropped: dropping an `Arc<dyn
        // AgentSession>` closes nothing, so the process would survive as an orphan.
        let orphan = self.inner.with_state(|state| {
            let same = state
                .conversation_of
                .get(session_id)
                .is_some_and(|live| live.generation == plan.generation);
            if state.stopping_all || state.stopping.contains(session_id) || !same {
                state.rebinding.remove(session_id);
                return Some(started);
            }
            if let Some(live) = state.conversation_of.get_mut(session_id) {
                live.binding = plan.next.clone();
                live.native_session_id = Some(plan.native_id.clone());
                live.env = plan.env.clone();
                live.mcp_servers = plan.mcp_servers.clone();
            }
            let mut summary = plan.summary.clone();
            apply_binding(&mut summary, &plan.conversation_id, &plan.next);
            state.note_permission_mode_actor(
                session_id,
                &plan.next,
                &identity_of(ctx, None),
                ctx.local,
            );
            // Step 3. `register` with `resumed` set carries the ring, continues the seq stream, and
            // emits neither the `created` lifecycle nor the `spawned` status banner — both would be
            // a lie about a conversation that started long ago.
            state.register(
                session_id,
                summary,
                started,
                plan.binding_id.clone(),
                Some((start_seq, seed)),
            );
            state.emit_session_event(
                session_id,
                EventKind::BindingChanged,
                binding_changed_json(&BindingChangedData {
                    conversation_id: plan.conversation_id.clone(),
                    tier: RebindTier::T1,
                    from: redact_binding(&plan.from),
                    to: redact_binding(&plan.next),
                    restarted: true,
                    lost: Vec::new(),
                    by: rebind_actor(ctx),
                }),
            );
            /*
              A T1 replaced the agent, so `can_set_model` is a fresh question — and it is the one
              the `/` menu's `/model` refusal is computed from. Re-advertised here rather than left
              to the next attach: a composer already open would otherwise keep offering (or keep
              refusing) on the strength of a process that no longer exists.

              Only on this path. A T0 changes the model in place without touching the adapter, so
              nothing it does can move the answer.
            */
            state.emit_session_commands(session_id, &fallback);
            state.rebinding.remove(session_id);
            None
        });
        if let Some(orphan) = orphan {
            // Not `stop(session_id)`: this agent was never registered, so there is nothing in state
            // to retire, and retiring the session id would tear down the conversation that won.
            //
            // A failure here is **reported, not swallowed**. There is nothing further this can do —
            // the daemon holds no pid, and there is no registration left to retry from — so the one
            // useful act is to say so where somebody will see it. A silently leaked vendor process
            // writing a transcript CADRE no longer tracks is exactly the failure that gets
            // discovered days later as a corrupted conversation.
            if let Err(err) = orphan.session.stop().await {
                self.inner.with_state(|state| {
                    state.emit_error(
                        session_id,
                        &format!(
                            "the conversation was torn down while it was being rebound, and the                              replacement agent would not stop ({err}); it may still be running"
                        ),
                        None,
                    );
                });
            }
            return;
        }
        let now = (self.inner.deps.now)();
        self.record_live_pty(session_id, &agent, &plan.cwd, &now)
            .await;
        self.record_binding(&plan.conversation_id, &plan.next, session_id)
            .await;
        self.inner.with_state(|state| {
            state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
        });
        // The replacement binding's loop, started only after the restart succeeded: a loop over a
        // binding that failed to start would copy on behalf of a process that does not exist.
        self.start_capture(session_id);
    }

    /// Write the binding lineage row, if a store is configured.
    ///
    /// `open_binding` ends the live row and opens the new one in one transaction — invariant I1 as
    /// a database constraint. A failure is reported into the session's stream and **does not** take
    /// the live agent down: the process is running whatever the metadata says, and stopping a
    /// working conversation because a row would not write is the larger harm.
    async fn record_binding(&self, conversation_id: &str, binding: &BindingSpec, session_id: &str) {
        let Some(store) = self.inner.deps.conversations.clone() else {
            return;
        };
        let at = (self.inner.deps.now)();
        if let Err(err) = store
            .open_binding(conversation_id, redact_binding(binding), &at)
            .await
        {
            self.inner
                .with_state(|state| state.emit_error(session_id, &err.to_string(), None));
        }
    }
}

/// A claim on one session's rebind gate, released on **drop**.
///
/// The `Drop` is the point, not a convenience. `enqueue_rebind` is a future a transport awaits, and
/// a dropped connection cancels it — possibly while it is parked on `gate.lock()`. With the
/// bookkeeping written as plain statements after the await, a cancellation there leaked a waiter
/// count that never returned to zero (so the gate was never pruned) and, worse, could leave
/// `rebind_active` set forever, which would make `stop` skip settling for that session for the life
/// of the daemon. Everything that must be undone is undone here, where cancellation cannot skip it.
struct RebindTicket {
    inner: Arc<Inner>,
    session_id: String,
    gate: Arc<tokio::sync::Mutex<()>>,
    active: bool,
}

impl RebindTicket {
    /// One gate per session, plus a waiter count.
    ///
    /// The count is what lets the map be pruned. Reading `Arc::strong_count` instead would be wrong
    /// in a way that is easy to miss: the holder's *own* local clone counts, so a gate with no
    /// waiters looks like a gate with one and is never retired.
    fn take(inner: &Arc<Inner>, session_id: &str) -> Self {
        let gate = inner.with_state(|state| {
            *state
                .rebind_waiters
                .entry(session_id.to_string())
                .or_insert(0) += 1;
            Arc::clone(
                state
                    .rebind_gates
                    .entry(session_id.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        Self {
            inner: Arc::clone(inner),
            session_id: session_id.to_string(),
            gate,
            active: false,
        }
    }

    fn mark_active(&mut self) {
        self.active = true;
        self.inner
            .with_state(|state| state.rebind_active.insert(self.session_id.clone()));
    }
}

impl Drop for RebindTicket {
    fn drop(&mut self) {
        let active = self.active;
        let session_id = self.session_id.clone();
        // `with_state` is synchronous and this pushes nothing onto the outbox, so the delivery half
        // is a no-op — a `Drop` that could emit would be a `Drop` that could re-enter a handler.
        self.inner.with_state(|state| {
            if active {
                state.rebind_active.remove(&session_id);
            }
            let remaining = match state.rebind_waiters.get_mut(&session_id) {
                Some(count) => {
                    *count = count.saturating_sub(1);
                    *count
                }
                None => 0,
            };
            if remaining == 0 {
                state.rebind_waiters.remove(&session_id);
                state.rebind_gates.remove(&session_id);
            }
        });
    }
}

/// The binding a target produces from the live one — every field carried unless the target names it.
fn next_binding(from: &BindingSpec, to: &RebindTarget) -> BindingSpec {
    let mode = to.mode.unwrap_or(from.mode);
    let profile_id = if to.vendor.is_some() && to.vendor != Some(from.vendor) {
        // Provider profiles belong to one base vendor. A cross-vendor rebind clears the old
        // profile, but accepts an explicit profile for the destination vendor.
        to.profile_id.clone()
    } else {
        to.profile_id.clone().or_else(|| from.profile_id.clone())
    };
    BindingSpec {
        vendor: to.vendor.unwrap_or(from.vendor),
        mode,
        profile_id,
        model: to.model.clone().or_else(|| from.model.clone()),
        permission_mode: to
            .permission_mode
            .clone()
            .or_else(|| from.permission_mode.clone()),
        endpoint: to.endpoint.clone().or_else(|| from.endpoint.clone()),
        mcp: match &to.mcp_servers {
            None => from.mcp.clone(),
            Some(servers) => mcp_names(Some(servers)),
        },
        // Carried only into a terminal-backed binding: leaving a size on an `sdk` binding would make
        // the roster describe a screen that does not exist, and would price the next rebind wrongly.
        cols: if mode == SessionMode::Pty {
            to.cols.or(from.cols)
        } else {
            None
        },
        rows: if mode == SessionMode::Pty {
            to.rows.or(from.rows)
        } else {
            None
        },
    }
}

/// Why a mode cannot be a rebind destination on this daemon, or `None` when it can.
///
/// The question is whether anything registered here can *execute* the mode, which is a lookup by
/// `(vendor, mode)`: resolving by `(vendor, adapter_id)` and checking the mode afterwards answers
/// "no" for a daemon that has a pty adapter, because a conversation bound in `sdk` mode names no
/// adapter at all.
fn mode_unavailable(
    registry: &crate::registry::AdapterRegistry,
    mode: Option<SessionMode>,
    vendor: Vendor,
    args: &BTreeMap<String, Value>,
) -> Option<ModeRefusal> {
    let mode = mode?;
    let adapter_id = args.get("adapterId").and_then(Value::as_str);
    if registry
        .resolve_for_mode(vendor, mode, adapter_id)
        .is_some()
    {
        return None;
    }
    Some(mode_refusal(vendor, mode, &registry.modes_for(vendor)))
}

/// The tier's spelling on the wire, for a refusal sentence a caller has to echo back verbatim in
/// `acceptTier`. A `match` rather than `serde_json::to_value`, for the reason
/// `cadre_protocol::binding::vendor_wire_name` gives: this runs on a refusal path that must not
/// allocate a `Value` to say "T1".
fn tier_name(tier: RebindTier) -> &'static str {
    match tier {
        RebindTier::T0 => "T0",
        RebindTier::T1 => "T1",
        RebindTier::T2 => "T2",
        RebindTier::T3 => "T3",
    }
}

/// `BindingChangedData` as it goes into the seq stream.
///
/// Serialized through serde rather than hand-built with `json!`, because the field names are the
/// artifact's (`conversationId`, not `conversation_id`) and a hand-built object is a second place
/// for a rename to be missed.
fn binding_changed_json(data: &BindingChangedData) -> Value {
    serde_json::to_value(data).expect("BindingChangedData serializes")
}

/// Who to put on a `binding_changed`, from the context that asked for the rebind.
///
/// **`ctx.identity` directly, never [`crate::state::identity_of`]** — and the difference is the
/// whole point of this function existing rather than being one `.map()` at each call site.
/// `identity_of` guarantees *an* answer because a role check needs one, manufacturing
/// `anon-<connId>` / `"anonymous"` for a connection that never introduced itself. `by` is not read
/// by a role check; it is read into a sentence a person sees in the scrollback. "anonymous switched
/// the model to opus" asserts an actor that does not exist, where saying nothing is both true and
/// what every archive written before this field carries anyway.
///
/// Over the relay this identity is the one `cadre-forwarder` built from the relay-stamped
/// `senderUserId`, which the relay overwrites on every client → machine frame — so it is not
/// something the sender can assert about itself.
fn rebind_actor(ctx: &ReplyContext) -> Option<RebindActor> {
    ctx.identity.as_ref().map(|who| RebindActor {
        user_id: who.user_id.clone(),
        name: who.name.clone(),
    })
}
