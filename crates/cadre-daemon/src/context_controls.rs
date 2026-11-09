//! Explicit context controls on the same live session handle as input and rebind.
use crate::{
    manager::{ReplyContext, SessionManager},
    state::identity_of,
};
use cadre_protocol::generated::{
    DaemonEvent, Role, SessionContext, SessionContextAction, SessionContextResult, SessionState,
};
use std::sync::Arc;

impl SessionManager {
    /// A daemon host that has already checked machine-owner authority can refresh an account's
    /// measurement through a matching live session. No provider session is started here.
    pub async fn read_provider_quota(
        &self,
        session_id: &str,
    ) -> Result<cadre_protocol::generated::ProviderQuota, String> {
        let agent = self
            .inner
            .with_state(|state| {
                if state.state_of(session_id) != SessionState::Alive {
                    return None;
                }
                state
                    .sessions
                    .get(session_id)
                    .map(|session| Arc::clone(&session.agent))
            })
            .ok_or_else(|| {
                "quota refresh requires a running session for this account".to_owned()
            })?;
        if !agent.can_read_quota() {
            return Err("this account's running provider cannot report quota".into());
        }
        let quota = agent.read_quota().await.map_err(|_| {
            "the provider quota request failed; try its session quota control for details"
                .to_owned()
        })?;
        let current = self.inner.with_state(|state| {
            state.state_of(session_id) == SessionState::Alive
                && state
                    .sessions
                    .get(session_id)
                    .is_some_and(|live| Arc::ptr_eq(&live.agent, &agent))
        });
        if !current {
            return Err("the account's agent changed during quota refresh; try again".into());
        }
        Ok(quota)
    }

    pub(crate) async fn context_control(&self, command: SessionContext, ctx: &ReplyContext) {
        let mut result = SessionContextResult {
            r#type: SessionContextResult::TYPE.into(),
            request_id: command.request_id,
            session_id: command.session_id.clone(),
            ok: false,
            can_compact: false,
            can_read_quota: false,
            quota: None,
            error: None,
        };
        let who = identity_of(ctx, Some(&command.user_id));
        let agent = self.inner.with_state(|state| {
            if state.state_of(&command.session_id) != SessionState::Alive {
                result.error = Some("context controls require a running CADRE session".into());
                return None;
            }
            let Some(session) = state.sessions.get(&command.session_id) else {
                result.error = Some("unknown session".into());
                return None;
            };
            let agent = Arc::clone(&session.agent);
            result.can_compact = agent.can_compact();
            result.can_read_quota = agent.can_read_quota();
            let idle =
                *session.activity.borrow() == cadre_protocol::generated::SessionActivityState::Idle;
            if command.action != SessionContextAction::Read
                && state.effective_role(&command.session_id, &who.user_id) == Role::Observer
            {
                result.error = Some("observer role is read-only".into());
                return None;
            }
            if command.action == SessionContextAction::Compact
                && (!idle || state.turns.contains_key(&command.session_id))
            {
                result.error = Some("wait for the current turn before compacting".into());
                return None;
            }
            Some(agent)
        });
        if let Some(agent) = agent {
            let authorized = || {
                self.inner.with_state(|state| {
                    state.state_of(&command.session_id) == SessionState::Alive
                        && state.effective_role(&command.session_id, &who.user_id) != Role::Observer
                        && state.sessions.get(&command.session_id).is_some_and(|live| {
                            Arc::ptr_eq(&live.agent, &agent)
                                && *live.activity.borrow()
                                    == cadre_protocol::generated::SessionActivityState::Idle
                        })
                        && !state.turns.contains_key(&command.session_id)
                })
            };
            let applied = match command.action {
                SessionContextAction::Read => Ok(()),
                SessionContextAction::Compact => agent.compact_authorized(&authorized).await,
                SessionContextAction::Quota => agent.read_quota().await.map(|quota| {
                    result.quota = Some(quota);
                }),
            };
            self.inner.with_state(|state| {
                if !state
                    .sessions
                    .get(&command.session_id)
                    .is_some_and(|live| Arc::ptr_eq(&live.agent, &agent))
                {
                    result.error = Some(
                        "the agent changed while context controls were being applied; try again"
                            .into(),
                    );
                    result.quota = None;
                } else if command.action != SessionContextAction::Read
                    && state.effective_role(&command.session_id, &who.user_id) == Role::Observer
                {
                    result.error = Some("context operation is no longer authorized".into());
                    result.quota = None;
                } else {
                    match applied {
                        Ok(()) => result.ok = true,
                        Err(error) => result.error = Some(error.to_string()),
                    }
                }
                state.reply(ctx, DaemonEvent::SessionContextResult(result));
            });
            return;
        }
        self.inner
            .with_state(|state| state.reply(ctx, DaemonEvent::SessionContextResult(result)));
    }
}
