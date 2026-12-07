//! Session-to-session communication: fork mode (read) and write mode (#2063).
//!
//! # Security & loop-safety invariants
//!
//! 1. **Explicit session authorization layer.** `State::peer_grants` records
//!    `caller_session_id -> target_session_id -> SessionPeerAccess` (`read` | `write`), managed by
//!    `session.peer.grant` and `session.peer.revoke` (which require write authority on both
//!    sessions, refuse self-grants and read-only subagents, and never cross relay bindings).
//! 2. **Write mode is unconditionally gated behind an explicit `write` grant.** Even a local owner
//!    session cannot inject into another live session without an explicit `SessionPeerAccess::Write`
//!    grant. Delivered messages carry daemon-stamped `fromSessionId` and `hop` attribution and a
//!    `session:<callerId>` sender identity that no client can spoof.
//! 3. **Fork mode (default) starts with zero peer grants.** Forking requires read access (an
//!    explicit `read`/`write` grant, or same-daemon local owner read) and launches a new session via
//!    [`SessionManager::branch`] whose `peer_grants` map is strictly empty and whose `peer_hop` is
//!    `caller_hop + 1`.
//! 4. **Loop safety via hop counter.** Every session starts at hop 0; every fork or write increments
//!    the hop (`caller_hop + 1`) and refuses once `next_hop > MAX_SESSION_PEER_HOPS` (4).
//! 5. **Fire-and-forget.** Neither mode returns the target or forked session's reply to the caller.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    DaemonEvent, EventKind, Role, SessionBranch, SessionInput, SessionLifecycleChange,
    SessionPeerAccess, SessionPeerGrant, SessionPeerMode, SessionPeerResult, SessionPeerRevoke,
    SessionPeerSend, SessionState, Vendor, Viewer,
};

use crate::manager::{ReplyContext, SessionManager};
use crate::state::identity_of;

/// Maximum session-to-session hops allowed before loop safety refuses further forwarding (#2063).
pub const MAX_SESSION_PEER_HOPS: u8 = 4;

/// Daemon-stamped provenance for a message injected by another session (`fork` or `write` mode).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PeerWriteOrigin {
    pub from_session_id: String,
    pub caller_label: String,
    pub hop: u8,
}

/// Summary of one candidate target session visible to a calling session (for MCP `cadre_session__list`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerTargetSummary {
    pub session_id: String,
    pub name: String,
    pub vendor: Vendor,
    pub state: SessionState,
    pub cwd: String,
    pub access: Option<SessionPeerAccess>,
}

/// Fire-and-forget result of one accepted session-to-session call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerSendOutcome {
    pub mode: SessionPeerMode,
    pub target_session_id: String,
    pub forked_session_id: Option<String>,
    pub hop: u8,
}

fn extract_error_message(
    event: &DaemonEvent,
    expected_req: &str,
    accept_untagged: bool,
) -> Option<String> {
    let DaemonEvent::SessionEvent(ev) = event else {
        return None;
    };
    if ev.event.kind != EventKind::Error {
        return None;
    }
    let req_matches = ev.request_id.as_deref() == Some(expected_req)
        || (accept_untagged && ev.request_id.is_none());
    if !req_matches {
        return None;
    }
    ev.event
        .data
        .as_ref()
        .and_then(|d| d.get("message"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .or_else(|| Some("peer operation failed".to_owned()))
}

fn same_binding(
    state: &crate::state::State,
    caller_id: &str,
    target_id: &str,
    ctx: &ReplyContext,
) -> bool {
    let caller_binding = state.session_bindings.get(caller_id);
    let target_binding = state.session_bindings.get(target_id);
    if caller_binding != target_binding {
        return false;
    }
    if !ctx.local {
        return caller_binding.map(String::as_str) == ctx.binding_id.as_deref();
    }
    true
}

impl SessionManager {
    /// List sessions on this daemon that `caller_session_id` may address, together with any
    /// explicit peer grant held by `caller_session_id` and `caller_session_id`'s current hop depth.
    #[must_use]
    pub fn list_peer_targets(&self, caller_session_id: &str) -> (u8, Vec<PeerTargetSummary>) {
        self.inner.with_state(|state| {
            let hop = state.peer_hops.get(caller_session_id).copied().unwrap_or(0);
            let caller_binding = state.session_bindings.get(caller_session_id);
            let grants = state.peer_grants.get(caller_session_id);
            let mut targets = Vec::new();
            for summary in state.summaries.values() {
                if summary.session_id == caller_session_id {
                    continue;
                }
                if summary.parent_session_id.is_some() {
                    continue;
                }
                if state.session_bindings.get(&summary.session_id) != caller_binding {
                    continue;
                }
                targets.push(PeerTargetSummary {
                    session_id: summary.session_id.clone(),
                    name: summary.name.clone(),
                    vendor: summary.vendor,
                    state: state.state_of(&summary.session_id),
                    cwd: summary.cwd.clone(),
                    access: grants.and_then(|g| g.get(&summary.session_id).copied()),
                });
            }
            (hop, targets)
        })
    }

    /// Current explicit peer access grant held by `caller_session_id` on `target_session_id`.
    #[must_use]
    pub fn peer_grant_of(
        &self,
        caller_session_id: &str,
        target_session_id: &str,
    ) -> Option<SessionPeerAccess> {
        self.inner.with_state(|state| {
            state
                .peer_grants
                .get(caller_session_id)
                .and_then(|targets| targets.get(target_session_id).copied())
        })
    }

    /// Current session-to-session hop depth recorded for `session_id` (0 when none).
    #[must_use]
    pub fn peer_hop_of(&self, session_id: &str) -> u8 {
        self.inner
            .with_state(|state| state.peer_hops.get(session_id).copied().unwrap_or(0))
    }

    /// Preflight check for MCP callers so an agent call without the mandatory write grant or past
    /// the hop limit is refused before prompting the user for approval.
    ///
    /// # Errors
    ///
    /// Returns a human-readable refusal reason if the call cannot be authorized.
    pub fn preflight_agent_peer_send(
        &self,
        caller_id: &str,
        target_id: &str,
        mode: SessionPeerMode,
        text: &str,
    ) -> Result<(), String> {
        let ctx = ReplyContext {
            connection_id: format!("agent-peer:{caller_id}"),
            local: true,
            identity: None,
            binding_id: None,
            reply: Arc::new(|_| {}),
        };
        self.validate_peer_send(caller_id, target_id, mode, text, None, &ctx)
            .map(|_| ())
    }

    /// `session.peer.grant` — grant `cmd.session_id` read or write access to `cmd.target_session_id`.
    pub(crate) fn peer_grant(&self, cmd: SessionPeerGrant, ctx: &ReplyContext) {
        if matches!(self.relay_machine_role(ctx), Some(None)) {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "this machine is not shared with you, so you cannot change anything on it",
                    None,
                );
            });
            return;
        }
        self.inner.with_state(|state| {
            if cmd.session_id == cmd.target_session_id {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "a session cannot grant peer access to itself",
                    None,
                );
                return;
            }
            let Some(caller_summary) = state.summaries.get(&cmd.session_id) else {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    &format!("unknown session {}", cmd.session_id),
                    None,
                );
                return;
            };
            let Some(target_summary) = state.summaries.get(&cmd.target_session_id) else {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    &format!("unknown target session {}", cmd.target_session_id),
                    None,
                );
                return;
            };
            if caller_summary.parent_session_id.is_some()
                || target_summary.parent_session_id.is_some()
            {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "subagent sessions cannot hold or receive peer grants",
                    None,
                );
                return;
            }
            if !same_binding(state, &cmd.session_id, &cmd.target_session_id, ctx) {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "peer grants cannot cross relay bindings",
                    None,
                );
                return;
            }
            let who = identity_of(ctx, Some(&cmd.user_id));
            if state.effective_role(&cmd.session_id, &who.user_id) == Role::Observer
                || state.effective_role(&cmd.target_session_id, &who.user_id) == Role::Observer
            {
                state.reply_error(ctx, &cmd.session_id, "observer role is read-only", None);
                return;
            }
            state
                .peer_grants
                .entry(cmd.session_id)
                .or_default()
                .insert(cmd.target_session_id, cmd.access);
        });
    }

    /// `session.peer.revoke` — revoke `cmd.session_id`'s peer access to `cmd.target_session_id`.
    pub(crate) fn peer_revoke(&self, cmd: SessionPeerRevoke, ctx: &ReplyContext) {
        if matches!(self.relay_machine_role(ctx), Some(None)) {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "this machine is not shared with you, so you cannot change anything on it",
                    None,
                );
            });
            return;
        }
        self.inner.with_state(|state| {
            if !state.summaries.contains_key(&cmd.session_id) {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    &format!("unknown session {}", cmd.session_id),
                    None,
                );
                return;
            }
            if !state.summaries.contains_key(&cmd.target_session_id) {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    &format!("unknown target session {}", cmd.target_session_id),
                    None,
                );
                return;
            }
            if !same_binding(state, &cmd.session_id, &cmd.target_session_id, ctx) {
                state.reply_error(
                    ctx,
                    &cmd.session_id,
                    "peer grants cannot cross relay bindings",
                    None,
                );
                return;
            }
            let who = identity_of(ctx, Some(&cmd.user_id));
            if state.effective_role(&cmd.session_id, &who.user_id) == Role::Observer
                || state.effective_role(&cmd.target_session_id, &who.user_id) == Role::Observer
            {
                state.reply_error(ctx, &cmd.session_id, "observer role is read-only", None);
                return;
            }
            if let Some(targets) = state.peer_grants.get_mut(&cmd.session_id) {
                targets.remove(&cmd.target_session_id);
                if targets.is_empty() {
                    state.peer_grants.remove(&cmd.session_id);
                }
            }
        });
    }

    /// `session.peer.send` — wire command handler.
    pub(crate) async fn peer_send(&self, cmd: SessionPeerSend, ctx: &ReplyContext) {
        let mode = cmd.mode.unwrap_or(SessionPeerMode::Fork);
        let result = if matches!(self.relay_machine_role(ctx), Some(None)) {
            Err(
                "this machine is not shared with you, so you cannot change anything on it"
                    .to_owned(),
            )
        } else {
            self.peer_send_inner(
                &cmd.request_id,
                &cmd.session_id,
                &cmd.target_session_id,
                mode,
                &cmd.text,
                cmd.cwd,
                Some(&cmd.user_id),
                ctx,
            )
            .await
        };
        let event = match result {
            Ok(outcome) => DaemonEvent::SessionPeerResult(SessionPeerResult {
                r#type: SessionPeerResult::TYPE.to_owned(),
                request_id: cmd.request_id,
                session_id: cmd.session_id,
                target_session_id: outcome.target_session_id,
                mode: outcome.mode,
                ok: true,
                forked_session_id: outcome.forked_session_id,
                hop: Some(i64::from(outcome.hop)),
                error: None,
            }),
            Err(error) => DaemonEvent::SessionPeerResult(SessionPeerResult {
                r#type: SessionPeerResult::TYPE.to_owned(),
                request_id: cmd.request_id,
                session_id: cmd.session_id,
                target_session_id: cmd.target_session_id,
                mode,
                ok: false,
                forked_session_id: None,
                hop: None,
                error: Some(error),
            }),
        };
        self.inner.with_state(|state| {
            state.reply(ctx, event);
        });
    }

    /// Invoked by the daemon's loopback MCP server (`cadred::agent_tools`) on behalf of an
    /// owner-started local session whose `caller_session_id` was authenticated by its bearer token.
    ///
    /// # Errors
    ///
    /// Returns a human-readable refusal reason if authorization, hop-limit, or execution fails.
    pub async fn peer_send_from_agent(
        &self,
        caller_session_id: &str,
        target_session_id: &str,
        mode: SessionPeerMode,
        text: &str,
        cwd: Option<String>,
    ) -> Result<PeerSendOutcome, String> {
        let request_id = format!("peer-mcp-{}", uuid::Uuid::new_v4().simple());
        let ctx = ReplyContext {
            connection_id: format!("agent-peer:{caller_session_id}"),
            local: true,
            identity: None,
            binding_id: None,
            reply: Arc::new(|_| {}),
        };
        self.peer_send_inner(
            &request_id,
            caller_session_id,
            target_session_id,
            mode,
            text,
            cwd,
            None,
            &ctx,
        )
        .await
    }

    #[allow(clippy::type_complexity)] // Internal snapshot tuple returned out of `with_state`.
    fn validate_peer_send(
        &self,
        caller_id: &str,
        target_id: &str,
        mode: SessionPeerMode,
        text: &str,
        claimed_user_id: Option<&str>,
        ctx: &ReplyContext,
    ) -> Result<(u8, String, Vendor, String, String), String> {
        if text.trim().is_empty() {
            return Err("session-to-session message cannot be empty".to_owned());
        }
        if caller_id == target_id {
            return Err("a session cannot message or fork itself".to_owned());
        }
        self.inner.with_state(|state| {
            let Some(caller_summary) = state.summaries.get(caller_id) else {
                return Err(format!("unknown session {caller_id}"));
            };
            let Some(target_summary) = state.summaries.get(target_id) else {
                return Err(format!("unknown target session {target_id}"));
            };
            if caller_summary.parent_session_id.is_some()
                || target_summary.parent_session_id.is_some()
            {
                return Err("subagent sessions cannot participate in peer calls".to_owned());
            }
            if !same_binding(state, caller_id, target_id, ctx) {
                return Err("session-to-session calls cannot cross relay bindings".to_owned());
            }
            if !ctx.local {
                let who = identity_of(ctx, claimed_user_id);
                if state.effective_role(caller_id, &who.user_id) == Role::Observer {
                    return Err("observer role is read-only".to_owned());
                }
                if mode == SessionPeerMode::Write
                    && state.effective_role(target_id, &who.user_id) == Role::Observer
                {
                    return Err("observer role is read-only".to_owned());
                }
            } else if let Some(user_id) = claimed_user_id {
                let who = identity_of(ctx, Some(user_id));
                if state.effective_role(caller_id, &who.user_id) == Role::Observer {
                    return Err("observer role is read-only".to_owned());
                }
            }

            let current_hop = state.peer_hops.get(caller_id).copied().unwrap_or(0);
            let next_hop = current_hop.saturating_add(1);
            if next_hop > MAX_SESSION_PEER_HOPS {
                return Err(format!(
                    "session-to-session hop limit ({MAX_SESSION_PEER_HOPS}) exceeded"
                ));
            }

            let grant = state
                .peer_grants
                .get(caller_id)
                .and_then(|targets| targets.get(target_id).copied());

            match mode {
                SessionPeerMode::Fork => {
                    // Fork mode requires read access: explicit Read/Write grant, or same-daemon
                    // local owner read. Relay callers always need an explicit grant.
                    if !ctx.local && grant.is_none() {
                        return Err(format!(
                            "session {caller_id} does not have read grant on session {target_id}"
                        ));
                    }
                }
                SessionPeerMode::Write => {
                    // Write mode ALWAYS requires an explicit Write grant unconditionally (#2063).
                    if grant != Some(SessionPeerAccess::Write) {
                        return Err(format!(
                            "session {caller_id} does not have write grant on session {target_id}"
                        ));
                    }
                    match state.state_of(target_id) {
                        SessionState::Occupied => {
                            return Err(state.occupied_refusal(target_id));
                        }
                        SessionState::Dead => {
                            return Err("target session is not running".to_owned());
                        }
                        SessionState::Alive => {}
                    }
                    if state
                        .sessions
                        .get(target_id)
                        .is_some_and(|s| s.agent.pty().is_some())
                    {
                        return Err(
                            "session-to-session write mode is not supported on a terminal session"
                                .to_owned(),
                        );
                    }
                }
            }

            let caller_label = if caller_summary.name.trim().is_empty() {
                caller_id.to_owned()
            } else {
                caller_summary.name.clone()
            };
            Ok((
                next_hop,
                caller_label,
                target_summary.vendor,
                target_summary.machine_id.clone(),
                target_summary.cwd.clone(),
            ))
        })
    }

    #[allow(clippy::too_many_arguments)] // Internal helper shared by wire and MCP entry points.
    async fn peer_send_inner(
        &self,
        request_id: &str,
        caller_id: &str,
        target_id: &str,
        mode: SessionPeerMode,
        text: &str,
        cwd_override: Option<String>,
        claimed_user_id: Option<&str>,
        ctx: &ReplyContext,
    ) -> Result<PeerSendOutcome, String> {
        let (next_hop, caller_label, target_vendor, target_machine_id, target_cwd) =
            self.validate_peer_send(caller_id, target_id, mode, text, claimed_user_id, ctx)?;

        match mode {
            SessionPeerMode::Fork => {
                let branch_req_id = format!("peer-fork-{request_id}");
                let created_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
                let branch_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

                // `self.branch` emits `SessionLifecycle(Created)` via broadcast BEFORE
                // `follow_through_branch` sends the follow-up prompt. Subscribe here so we capture
                // the forked session id AND stamp its hop + empty peer grants before its agent
                // receives the first turn.
                let created_for_ev = Arc::clone(&created_id);
                let error_for_ev = Arc::clone(&branch_error);
                let req_for_ev = branch_req_id.clone();
                let inner_for_ev = Arc::clone(&self.inner);
                let unsub = self.on_event(move |event| match event {
                    DaemonEvent::SessionLifecycle(life)
                        if life.change == SessionLifecycleChange::Created
                            && life.request_id.as_deref() == Some(req_for_ev.as_str()) =>
                    {
                        let forked = life.session_id;
                        inner_for_ev.with_state(|state| {
                            state.peer_hops.insert(forked.clone(), next_hop);
                            state.peer_grants.remove(&forked);
                        });
                        *created_for_ev.lock().unwrap() = Some(forked);
                    }
                    other => {
                        if let Some(msg) = extract_error_message(&other, &req_for_ev, false) {
                            *error_for_ev.lock().unwrap() = Some(msg);
                        }
                    }
                });

                let error_slot = Arc::clone(&branch_error);
                let expected_req = branch_req_id.clone();
                let capture_ctx = ReplyContext {
                    connection_id: ctx.connection_id.clone(),
                    local: ctx.local,
                    identity: ctx.identity.clone(),
                    binding_id: ctx.binding_id.clone(),
                    reply: Arc::new(move |event| {
                        if let Some(msg) = extract_error_message(&event, &expected_req, true) {
                            *error_slot.lock().unwrap() = Some(msg);
                        }
                    }),
                };

                let attributed_prompt = format!(
                    "[From session {caller_label} ({caller_id}), hop {next_hop}]\n\n{text}"
                );
                let branch_cmd = SessionBranch {
                    r#type: SessionBranch::TYPE.to_owned(),
                    request_id: branch_req_id,
                    source_session_id: target_id.to_owned(),
                    source_machine_id: Some(target_machine_id.clone()),
                    machine_id: target_machine_id,
                    vendor: target_vendor,
                    model: None,
                    cwd: Some(cwd_override.unwrap_or(target_cwd)),
                    at: None,
                    follow_up: Some(attributed_prompt),
                    seed: None,
                    defer_input: None,
                    provider_switch: None,
                    rewind_request_id: None,
                };
                self.branch_with_peer(
                    branch_cmd,
                    &capture_ctx,
                    Some(PeerWriteOrigin {
                        from_session_id: caller_id.to_owned(),
                        caller_label: caller_label.clone(),
                        hop: next_hop,
                    }),
                )
                .await;
                unsub();

                if let Some(err) = branch_error.lock().unwrap().take() {
                    return Err(err);
                }
                let Some(forked_id) = created_id.lock().unwrap().take() else {
                    return Err("fork did not create a session".to_owned());
                };
                // Belt-and-suspenders reinforcement of both fork invariants:
                // 1. Forked child inherits `hop = next_hop`.
                // 2. Forked child starts with ZERO peer grants.
                self.inner.with_state(|state| {
                    state.peer_hops.insert(forked_id.clone(), next_hop);
                    state.peer_grants.remove(&forked_id);
                });
                Ok(PeerSendOutcome {
                    mode: SessionPeerMode::Fork,
                    target_session_id: target_id.to_owned(),
                    forked_session_id: Some(forked_id),
                    hop: next_hop,
                })
            }
            SessionPeerMode::Write => {
                // Record hop floor on target before sending so even an immediate callback sees
                // the incremented hop; roll back if `input_with_peer` fails.
                let previous_hop = self.inner.with_state(|state| {
                    let prev = state.peer_hops.get(target_id).copied();
                    state
                        .peer_hops
                        .entry(target_id.to_owned())
                        .and_modify(|h| *h = (*h).max(next_hop))
                        .or_insert(next_hop);
                    prev
                });

                let peer_user_id = format!("session:{caller_id}");
                let peer_display = format!("Session {caller_label}");
                let write_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
                let error_slot = Arc::clone(&write_error);
                let msg_id = format!("peer-write-{request_id}");
                let expected_msg = msg_id.clone();

                let peer_ctx = ReplyContext {
                    connection_id: format!("peer-session:{caller_id}"),
                    local: ctx.local,
                    identity: Some(Viewer {
                        user_id: peer_user_id.clone(),
                        name: peer_display,
                        avatar: None,
                    }),
                    binding_id: ctx.binding_id.clone(),
                    reply: Arc::new(move |event| {
                        if let Some(msg) = extract_error_message(&event, &expected_msg, true) {
                            *error_slot.lock().unwrap() = Some(msg);
                        }
                    }),
                };

                let input_cmd = SessionInput {
                    r#type: SessionInput::TYPE.to_owned(),
                    session_id: target_id.to_owned(),
                    user_id: peer_user_id,
                    text: text.to_owned(),
                    client_msg_id: msg_id,
                    effort: None,
                    reply_language: None,
                    mentions: Vec::new(),
                    queue_when_busy: true,
                    plugin_origin: None,
                    steer: false,
                };
                self.input_with_peer(
                    input_cmd,
                    &peer_ctx,
                    false,
                    Some(PeerWriteOrigin {
                        from_session_id: caller_id.to_owned(),
                        caller_label,
                        hop: next_hop,
                    }),
                )
                .await;

                if let Some(err) = write_error.lock().unwrap().take() {
                    self.inner.with_state(|state| {
                        if state.peer_hops.get(target_id).copied() == Some(next_hop) {
                            match previous_hop {
                                Some(prev) => {
                                    state.peer_hops.insert(target_id.to_owned(), prev);
                                }
                                None => {
                                    state.peer_hops.remove(target_id);
                                }
                            }
                        }
                    });
                    return Err(err);
                }
                Ok(PeerSendOutcome {
                    mode: SessionPeerMode::Write,
                    target_session_id: target_id.to_owned(),
                    forked_session_id: None,
                    hop: next_hop,
                })
            }
        }
    }
}
