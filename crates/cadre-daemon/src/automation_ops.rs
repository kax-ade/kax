//! The effect half of the automation engine: the commands, and delivering a fire.
//!
//! [`crate::automation`] decides; this performs. The split is argued there. This is a separate file
//! from `ops.rs` only because `ops.rs` is already 2,400 lines.

use cadre_protocol::generated::{
    EventKind, LoopStatusRequest, SessionLoopSet, SessionLoopSetStatus, SessionState,
};
use serde_json::json;

use std::sync::Arc;

use crate::automation::{self, Action, Loop, LoopStatus};
use crate::manager::{Inner, ReplyContext, SessionManager};
use crate::state::identity_of;

/// The author CADRE stamps on a turn its own engine composed.
///
/// A reserved id rather than the person who set the loop, and the distinction is the point: they
/// wrote the prompt once, and the engine is what sent it the ninth time. Attributing the ninth send
/// to them would put words in their mouth on a transcript several people are reading — and `setBy`
/// on the `loop` event already records who armed it.
const AUTOMATION_USER_ID: &str = "cadre-automation";
const AUTOMATION_NAME: &str = "automation";

impl SessionManager {
    /* ---------------------------------------------------------------- *
     * Commands
     * ---------------------------------------------------------------- */

    /// `/loop <period> <prompt>`.
    ///
    /// A write, so: unknown session, then observer, then mutate, all inside one `with_state` — the
    /// shape every write in this daemon shares, and for the reason `set_done` gives, that nothing
    /// may change between the check and the mutation.
    pub(crate) fn loop_set(&self, command: &SessionLoopSet, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let cadence = automation::read_schedule(&command.schedule);
        let max_fires = command.max_fires.map(i64::unsigned_abs);
        let prompt = command.prompt.clone();
        let request_id = command.request_id.clone();
        self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                let message = format!("unknown session {session_id}");
                state.reply_error(ctx, &session_id, &message, request_id.as_deref());
                return;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, &session_id, &who.user_id, request_id.as_deref()) {
                return;
            }
            let next = Loop::new(prompt, cadence, max_fires, Some(who.user_id));
            state.set_loop(&session_id, next);
        });
    }

    /// Pause, resume or clear. States the target status, so it is safe to retry — see the command.
    pub(crate) fn loop_set_status(&self, command: &SessionLoopSetStatus, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let request_id = command.request_id.clone();
        let want = match command.status {
            LoopStatusRequest::Active => LoopStatus::Active,
            LoopStatusRequest::Paused => LoopStatus::Paused,
            LoopStatusRequest::Cleared => LoopStatus::Cleared,
        };
        self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                let message = format!("unknown session {session_id}");
                state.reply_error(ctx, &session_id, &message, request_id.as_deref());
                return;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, &session_id, &who.user_id, request_id.as_deref()) {
                return;
            }
            if state.request_loop_status(&session_id, want) {
                return;
            }
            // The one refusal worth explaining rather than swallowing: a resume is refused while the
            // pause was the daemon's, and a client whose button did nothing needs to know why.
            state.reply_error(
                ctx,
                &session_id,
                "the loop cannot resume while another process is driving this session",
                request_id.as_deref(),
            );
        });
    }
}

/* -------------------------------------------------------------------- *
 * Firing
 * -------------------------------------------------------------------- */

/// On [`Inner`] rather than on [`SessionManager`], matching `escalate`: a timer callback holds a
/// `Weak<Inner>` and nothing else, because that is the only handle that can outlive the manager
/// without keeping it alive.
impl Inner {
    /// A loop timer elapsed. Decide under the lock, then send outside it.
    ///
    /// **Everything is re-checked here.** A timer armed a period ago is evidence about the past: in
    /// between, the session may have ended, been taken over, gone busy, or had its loop paused from
    /// another machine. So existence, ownership and busy-ness are all read again rather than captured
    /// when the timer was set — the alternative is a fire landing in a session somebody else is now
    /// driving, which is the one outcome this feature must never produce.
    pub(crate) async fn fire_loop(self: Arc<Self>, session_id: String) {
        let decision = self.with_state(|state| {
            // Gone: forget the automation rather than leaving a map entry behind for a session id
            // nothing will ever mention again.
            if !state.summaries.contains_key(&session_id) {
                state.drop_automation(&session_id);
                return None;
            }
            // Not ours any more. Pauses rather than clears, and does not fire.
            if state.state_of(&session_id) != SessionState::Alive {
                state.automation_ownership_changed(&session_id, false);
                return None;
            }
            let busy = state.session_is_busy(&session_id);
            let now = state.now();
            let agent = state.sessions.get(&session_id).map(|s| s.agent.clone());
            let entry = state.automation.get_mut(&session_id)?;
            // The armed timer is this one, and it has now fired. Cleared before the decision so
            // every path below leaves no stale handle and no stale `nextFireAt`.
            entry.cancel_fire = None;
            entry.next_fire_at = None;
            match entry.automation.on_fire(busy, &now) {
                Action::Inject { text, origin } => {
                    // The `loop` event first, so a reader sees the fire count move *before* the turn
                    // it explains. The other order shows a turn from nobody, then a count that
                    // retroactively accounts for it.
                    state.publish_loop(&session_id);
                    let data = json!({
                        "userId": AUTOMATION_USER_ID,
                        "name": AUTOMATION_NAME,
                        "text": text,
                        "origin": origin,
                    });
                    // A real `user_message`, which is what makes the turn open a transcript round
                    // and clear the sub-agent board. See `UserMessageData.origin`.
                    state.emit_session_event(&session_id, EventKind::UserMessage, data);
                    agent.map(|agent| (agent, text))
                }
                // Skipped because the session was busy — the engine recorded it as overdue and the
                // next idle will arm at once. Nothing is published: the state a reader can see has
                // not changed, and a `loop` event saying so would be noise on every busy period.
                Action::Nothing | Action::Arm(_) => None,
            }
        });

        let Some((agent, text)) = decision else { return };
        // Outside the lock, exactly as `input` does it, and the failure is reported the same way: a
        // refused send never happened, so the lifecycle is not told a turn started.
        match agent.send(&text).await {
            Ok(()) => self.with_state(|state| {
                state.note_operation(&session_id, cadre_protocol::lifecycle::Operation::Send);
            }),
            Err(err) => self.with_state(|state| {
                let message = format!("the loop could not send its prompt: {err}");
                state.emit_error(&session_id, &message, None);
                // Paused rather than left armed. A send that failed once will very likely fail
                // again, and a loop retrying every period against a broken binding is a way to fill
                // a shared transcript with one error until somebody notices.
                state.request_loop_status(&session_id, LoopStatus::Paused);
            }),
        }
    }
}
