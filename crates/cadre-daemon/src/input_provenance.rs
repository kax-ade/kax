//! Native adapter-delivery provenance. Nothing here is deserialized from a wire command.
//!
//! An observer runs under the manager lock: it may update a short admission fence and enqueue
//! bounded work, but must never await, access the filesystem, or acquire a journal lock.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use uuid::Uuid;

use crate::adapter::AgentSession;
use crate::manager::{ReplyContext, SessionManager};
use cadre_protocol::generated::SessionInput;

/// A native process registration, rather than a public session name alone.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct InputBinding {
    pub session: String,
    pub epoch: u64,
}

/// One actual adapter attempt. A pending steer retains this until consumption or withdrawal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InputDelivery {
    pub binding: InputBinding,
    pub id: Uuid,
}

/// Implemented by the native spending controller. Events cannot be injected through DaemonEvent.
pub trait InputObserver: Send + Sync {
    fn begin(&self, delivery: &InputDelivery, receipts: &[Option<Uuid>]);
    fn accepted(&self, delivery: &InputDelivery);
    /// NoTurn or successful unsteer proves this attempt cannot be consumed later.
    fn refused(&self, delivery: &InputDelivery);
    /// A failed send is not proof of non-consumption; retain its unresolved delivery.
    fn uncertain(&self, delivery: &InputDelivery);
    fn invalidate(&self, binding: &InputBinding);
}

/// A one-use capability for exact native host text. Public SessionInput has no such field.
/// The native host persists its pending receipt before it asks the manager to mint this value.
#[derive(Clone, Debug)]
pub struct ReviewedInput {
    pub(crate) binding: InputBinding,
    pub(crate) receipt: Uuid,
    text: String,
    manager: std::sync::Weak<crate::manager::Inner>,
    expires: Instant,
    used: Arc<AtomicBool>,
}
impl ReviewedInput {
    #[must_use]
    pub fn binding(&self) -> &InputBinding {
        &self.binding
    }
    #[must_use]
    pub fn receipt(&self) -> Uuid {
        self.receipt
    }
    pub(crate) fn valid_for(&self, session: &str, epoch: u64) -> bool {
        self.binding.session == session
            && self.binding.epoch == epoch
            && self.expires > Instant::now()
    }
}

impl SessionManager {
    /// Snapshot the private native process epoch before persisting an exact-text host receipt.
    pub fn native_input_binding(&self, session: &str) -> Option<InputBinding> {
        if self.has_terminal(session) {
            return None;
        }
        self.inner.with_state(|state| {
            if state.state_of(session) != cadre_protocol::generated::SessionState::Alive
                || state.provider_suspended(session)
                || state.summaries.get(session).is_some_and(|summary| {
                    summary
                        .mode
                        .is_some_and(|mode| mode != cadre_protocol::generated::SessionMode::Sdk)
                })
            {
                return None;
            }
            state.sessions.get(session).map(|s| InputBinding {
                session: session.into(),
                epoch: s.epoch,
            })
        })
    }

    /// In-process native-host API; callers must persist and authorize the exact pending receipt.
    /// A local public socket, plugin origin or attribution value cannot call this Rust method.
    pub fn prepare_reviewed_input(
        &self,
        session: &str,
        text: &str,
        receipt: Uuid,
    ) -> Result<ReviewedInput, String> {
        if receipt.is_nil()
            || text.is_empty()
            || text.len() > 32 * 1024
            || self.has_terminal(session)
        {
            return Err("reviewed input requires bounded ordinary SDK text".into());
        }
        self.inner.with_state(|state| {
            let live = state
                .sessions
                .get(session)
                .ok_or("the native session is not running")?;
            if state.summaries.get(session).is_some_and(|s| {
                s.mode
                    .is_some_and(|mode| mode != cadre_protocol::generated::SessionMode::Sdk)
            }) || state.provider_suspended(session)
                || state.state_of(session) != cadre_protocol::generated::SessionState::Alive
            {
                return Err("the native session is not available".into());
            }
            Ok(ReviewedInput {
                binding: InputBinding {
                    session: session.into(),
                    epoch: live.epoch,
                },
                receipt,
                text: text.into(),
                manager: Arc::downgrade(&self.inner),
                expires: Instant::now() + Duration::from_secs(3600),
                used: Arc::new(AtomicBool::new(false)),
            })
        })
    }

    /// Submit once with an opaque native seal. Images, mentions and plugin-origin turns retain
    /// their ordinary public path and cannot obtain this financial provenance.
    /// Ok means the command was handled; only the observer proves adapter acceptance.
    pub async fn reviewed_input(
        &self,
        command: SessionInput,
        ctx: &ReplyContext,
        seal: ReviewedInput,
    ) -> Result<(), String> {
        if !seal.manager.ptr_eq(&Arc::downgrade(&self.inner))
            || command.session_id != seal.binding.session
            || command.text != seal.text
            || !command.mentions.is_empty()
            || command.plugin_origin.is_some()
            || self.has_terminal(&command.session_id)
        {
            return Err("reviewed input must match the exact approved SDK text".into());
        }
        if seal.expires <= Instant::now() || seal.used.swap(true, Ordering::SeqCst) {
            return Err("the reviewed input expired or was already submitted".into());
        }
        let valid = self.inner.with_state(|state| {
            state
                .sessions
                .get(&command.session_id)
                .is_some_and(|session| seal.valid_for(&command.session_id, session.epoch))
        });
        if !valid {
            return Err("the native input registration changed".into());
        }
        self.input_with_review(command, ctx, false, Some(seal), None)
            .await;
        Ok(())
    }
}

impl crate::state::State {
    pub(crate) fn begin_input(
        &self,
        session_id: &str,
        agent: &Arc<dyn AgentSession>,
        receipts: &[Option<Uuid>],
    ) -> Option<InputDelivery> {
        let session = self.sessions.get(session_id)?;
        if !Arc::ptr_eq(&session.agent, agent) {
            return None;
        }
        let delivery = InputDelivery {
            binding: InputBinding {
                session: session_id.into(),
                epoch: session.epoch,
            },
            id: Uuid::new_v4(),
        };
        if let Some(observer) = &self.deps.input_observer {
            observer.begin(&delivery, receipts);
        }
        Some(delivery)
    }
    pub(crate) fn finish_input(&self, delivery: Option<&InputDelivery>, accepted: bool) {
        if let (Some(observer), Some(delivery)) = (&self.deps.input_observer, delivery) {
            if accepted {
                observer.accepted(delivery);
            } else {
                observer.uncertain(delivery);
            }
        }
    }
    pub(crate) fn input_attempt_current(
        &self,
        session_id: &str,
        queued_id: &str,
        expected: Option<&InputDelivery>,
    ) -> bool {
        self.sessions
            .get(session_id)
            .and_then(|s| s.queued_message(queued_id, None))
            .is_some_and(|message| message.input_delivery.as_ref() == expected)
    }
    pub(crate) fn withdraw_input(
        &mut self,
        session_id: &str,
        queued_id: &str,
        expected: Option<&InputDelivery>,
    ) -> bool {
        if !self.input_attempt_current(session_id, queued_id, expected) {
            return false;
        }
        let attempt = self
            .sessions
            .get_mut(session_id)
            .and_then(|s| s.queued_message_mut(queued_id))
            .and_then(|message| message.input_delivery.take());
        if let (Some(observer), Some(attempt)) = (&self.deps.input_observer, attempt.as_ref()) {
            observer.refused(attempt);
        }
        true
    }
    pub(crate) fn invalidate_input(&self, session_id: &str) {
        if let (Some(observer), Some(session)) =
            (&self.deps.input_observer, self.sessions.get(session_id))
        {
            observer.invalidate(&InputBinding {
                session: session_id.into(),
                epoch: session.epoch,
            });
        }
    }
}
