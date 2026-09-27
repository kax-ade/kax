//! The adapter boundary as two vocabularies, with the direction stated in the type.
//!
//! # The mistake this exists to prevent
//!
//! An earlier draft of the ACP alignment design listed `turn/interrupt` — a client→agent
//! *command* — beside `thread/status/changed` — an agent→client *notification* — as though
//! both were "vocabulary" to be adopted. They are not the same kind of thing, and the design
//! is explicit that conflating them is the same error that produced its §1 defect: a
//! `method.starts_with("item/")` branch that grouped three request methods whose responses
//! share no fields. Direction is the first thing a boundary has to get right, because it
//! decides everything downstream — whether a message can be refused, what it correlates
//! against, and whether a capability has to be checked before it is sent.
//!
//! So the boundary has exactly two halves and they are declared separately:
//!
//! | | direction | shape | correlation | may be refused |
//! |---|---|---|---|---|
//! | **operations** ([`AgentOperation`]) | daemon → agent | a closed enum, one variant per verb | see [`OperationCorrelation`] | yes — [`AdapterError`] |
//! | **events** ([`crate::types::NormalizedEvent`]) | agent → daemon | `(kind, data)` over [`crate::queue::Events`] | none; ordering is the session's `seq` | no — an event is a report, not a request |
//!
//! An event is **never** the reply to an operation. `send` does not return the assistant's
//! answer, `respond_permission` does not return the tool result, and nothing on the event
//! stream carries the `requestId` of the operation that provoked it. That is the property
//! Spec C inherits: an ACP adapter can implement [`AgentSession::apply`] and drive its
//! notification stream into [`crate::queue::Events`] without a correlation table, because
//! there is nothing to correlate.
//!
//! # What this adds over the trait's methods
//!
//! [`AgentSession`] already has `send`, `respond_permission`, `stop`, `set_model` and
//! `interrupt`, and they are staying — a trait method is a better contract than a dispatcher
//! for a caller that knows which verb it wants. What was missing is the boundary's *shape as
//! data*:
//!
//! - **an operation you can hold, log and refuse before performing.** The daemon needs to
//!   answer "can this session honour what the client asked for?" before it asks the agent,
//!   and until now the one instance of that (`can_scope_approvals`) was a bespoke check at
//!   the call site. [`AgentOperation::required_capability`] generalises it, and
//!   [`AgentSession::apply`] performs it for every caller that goes through it. It is **not**
//!   the only route to these verbs and does not try to be: the five trait methods stay public
//!   and the daemon still gates `scope: session` one round trip earlier, so a client learns of
//!   a refusal without waiting for the agent.
//! - **a capability query that can become finer-grained without a signature change.**
//!   [`SessionCapability`] is borrowed from the operation rather than being a bare enum, so
//!   `SessionScopedApprovals { request_id }` already names the request. Today every
//!   implementation ignores the id and answers per session; ACP's answer depends on whether
//!   *that* request offered an `allow_always` option, and Codex's on which of two dialects
//!   the request came in on. Neither is implemented here — see the note on
//!   [`SessionCapability::SessionScopedApprovals`] — but neither needs a new method when it is.
//!
//!   [`AgentSession::supports`] is a **default method on that trait**, not a blanket impl of a
//!   separate extension trait. The first version was the latter, and an independent review
//!   caught that it made the override above impossible: a blanket impl occupies the impl for
//!   every session, and coherence then forbids an adapter from writing its own.
//!
//! # The lifecycle's half of the boundary
//!
//! Spec B2's state machine is `cadre_protocol::lifecycle` — per *session*, not per turn, and in
//! the protocol crate because `cadre-daemon` depends on no adapter by design, so that is the only
//! place both halves of this boundary can share one reducer.
//!
//! What belongs *here* is the direction the machine cannot infer. Three of the five operations
//! move a session's lifecycle and no event reports them: an `interrupt` may produce no notification
//! from a vendor, a `stop` may kill the process before it says anything, and a `send` is the
//! only evidence a turn was submitted at all on a `pty` binding, where the transcript is the sole
//! witness and may never be written. [`AgentOperation::lifecycle_input`] is that mapping, and it
//! is an exhaustive match for the same reason `spec` is: a sixth operation must not be able to
//! reach the agent without somebody deciding whether it starts or stops the work.
//!
//! **This is a mapping, not a wiring, and the wiring is not here.** Nothing in this crate holds a
//! [`cadre_protocol::lifecycle::Lifecycle`] or emits a `state_update`. **The daemon owns the
//! instance** — one per session on `cadre_daemon::session::Session`, fed at `State::on_emitted` for
//! events and at three call sites for operations — and that is settled rather than open. The
//! deciding reason is this crate's own shape: an adapter is per *binding*, so a T1 rebind replaces
//! it, and a driver-owned machine would be one per binding rather than the one per session the
//! reducer requires. Two more follow: half the reducer's inputs are daemon-authored and never reach
//! an adapter at all (`approval_resolved`, `binding_changed`, the withdrawal sweeps, and the
//! `user_message` an `sdk` send writes), and only the daemon holds the replayed-history guard the
//! reducer's header demands.
//!
//! What that costs this crate is one thing, stated where it is felt: the `pty` transcript watchdog
//! cannot consult a `Lifecycle`, so it re-derives the predicate from its own state. See
//! [`crate::pty::DEFAULT_TRANSCRIPT_SILENCE_MS`].
//!
//! # Not here, deliberately
//!
//! **No message identity.** §3b scopes it in only if the lifecycle needs it, and the lifecycle is
//! per session and reads no message, so B2 did not mint one. §3b is explicit that identity is not
//! a resumption cursor and that the invariants for that are undecided; building it "while we are
//! here" would be building the half of a feature whose hard half is unspecified.
//!
//! **No projection.** Which events reach an external ACP peer, and what they lose on the way,
//! is `cadre_protocol::acp` — it is a property of the *protocol vocabulary*, not of a driver,
//! and putting it here would let one adapter's convenience decide what the boundary means.

use cadre_protocol::lifecycle;

use crate::types::{AdapterError, ApprovalDecider, ApprovalScope};

/// What a person answered, in the vocabulary the adapter translates *from*.
///
/// Borrowed throughout, like [`AgentOperation`] itself: the daemon builds one from the command it
/// is already holding and nothing stores it.
///
/// **Option ids, not labels.** The ids are CADRE's own — Claude's options carry none, so the
/// adapter synthesized them and the adapter is what resolves them back. Sending labels here would
/// put display text on the wire between the daemon and the adapter, where a re-ask that reworded an
/// option would silently answer the wrong thing.
#[derive(Clone, Copy, Debug)]
pub struct QuestionAnswer<'a> {
    /// `false` means the person deliberately skipped: the agent is told to proceed on its own
    /// judgement. It is never an empty answer — see [`crate::types::AgentSession::answer_question`].
    pub answered: bool,
    pub answers: &'a [QuestionAnswerItem<'a>],
    /// Free text for the card as a whole. Where it lands is the adapter's business.
    pub notes: Option<&'a str>,
}

/// One question's picks.
#[derive(Clone, Copy, Debug)]
pub struct QuestionAnswerItem<'a> {
    pub question_id: &'a str,
    pub option_ids: &'a [&'a str],
    /// A custom answer, when the question allowed one.
    pub other: Option<&'a str>,
}

/// One thing the daemon asks an agent to do. Client → agent, always.
///
/// A closed enum rather than an open trait, for the reason [`crate::types`]'s header gives
/// about capabilities: a new operation must not be addable by an adapter alone. Every variant
/// here is answerable by *some* adapter and refusable by any of them, and the set is small
/// because the boundary is narrow on purpose — everything richer (steering a turn, amending a
/// policy, granting a path) is a vendor-local response value under the design's §6 ruling and
/// does not belong in a shared vocabulary.
///
/// Borrowed rather than owned so a caller can build one from the command it is already
/// holding without a clone; nothing stores an `AgentOperation`.
#[derive(Clone, Copy, Debug)]
pub enum AgentOperation<'a> {
    /// A turn from a client, typed or sent on a user's behalf.
    Send { text: &'a str },
    /// Answer a pending `permission_request`. The **only** correlated operation.
    RespondPermission {
        request_id: &'a str,
        allow: bool,
        scope: ApprovalScope,
        /// Who decided, for an adapter that can put it somewhere the vendor sees. Untrusted
        /// display text; see [`ApprovalDecider`].
        by: Option<&'a ApprovalDecider>,
    },
    /// Answer a pending `agent_question`. Correlated, like `RespondPermission`.
    AnswerQuestion {
        request_id: &'a str,
        answer: &'a QuestionAnswer<'a>,
    },
    /// Stop the turn in progress without ending the session.
    Interrupt,
    /// Change the model without restarting the process — a T0 rebind (design §4.1).
    SetModel { model: &'a str },
    /// End the session.
    Stop,
}

/// What an operation is *about* — the axis that decides whether it needs an id, and what
/// happens to it when the thing it names goes away.
///
/// This is the distinction the design says the first draft lost. All three are client→agent;
/// they differ in what they attach to, and therefore in how a late or duplicate one behaves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationCorrelation {
    /// Answers one outstanding agent→client request, by its id.
    ///
    /// The only kind that can be **stale**: the request it names may already have been
    /// answered, expired or withdrawn (`permission_withdrawn`), and an adapter must refuse
    /// rather than guess. It is also the only kind where "who asked" is part of the record —
    /// `approval_resolved` carries a `userId` and a `name`, and a decision nobody made must
    /// never reach the audit trail.
    Request,
    /// Acts on the turn in progress, and means nothing when there is none.
    ///
    /// Idempotent by nature: two interrupts of one turn are one interrupt. An adapter may
    /// answer `Ok` for a turn that had already finished, because "there is nothing running"
    /// is the outcome the caller asked for.
    Turn,
    /// Acts on the session as a whole. Ordered against other session operations by arrival
    /// and by nothing else.
    Session,
}

/// A capability an operation needs, named together with what it is needed *for*.
///
/// Borrowed from the operation rather than being a free-standing enum, which is what leaves
/// room for a finer answer later without changing [`AgentSession::supports`]'s signature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionCapability<'a> {
    /// Can `scope: session` be honoured — does "allow, and stop asking" really persist a rule?
    ///
    /// **Refused rather than downgraded when it cannot** (`crates/cadre-daemon/src/ops.rs`),
    /// because recording `scope: "session"` for a rule that was never applied writes a
    /// standing permission into the audit trail that does not exist.
    ///
    /// **`request_id` is carried and, today, ignored by every implementation.** It is here
    /// because P0 established the capability is per *request*, not per session, in two
    /// independent ways: Codex's two dialects coexist inside one session and spell the
    /// session-scoped answer differently, and an ACP agent's answer depends on whether *this*
    /// request offered an `allow_always` option — the option set being the agent's to define.
    /// Making the answer actually depend on the id needs the pending-request state each driver
    /// keeps, plus a `permission_request` payload carrying the offered options, and both are
    /// Spec C's. Naming the request now is what keeps that from being a breaking change.
    SessionScopedApprovals { request_id: &'a str },
    /// Does this session run under a terminal this daemon owns?
    ///
    /// **Query-only: no operation is gated on it**, and that is not an omission. Terminal
    /// bytes travel their own channel (invariant I4), so nothing in [`AgentOperation`] needs a
    /// terminal, and the capability exists here so a caller has one uniform way to ask rather
    /// than reaching for `pty().is_some()` at each site.
    Terminal,
}

/// Why `set_model` is **not** a [`SessionCapability`].
///
/// It looks like the obvious third member and it would be a dead gate. `types.rs`'s header
/// rule is that a capability is expressed by the presence of the method that performs it,
/// because "a separate advertisement is a thing that can disagree with the running process" —
/// and `set_model` has no presence to read: every session has the method, and the ones that
/// cannot change model answer with the default `Err`. Adding a `can_set_model()` boolean to
/// advertise it would create exactly the disagreement that rule exists to prevent, for one
/// adapter (`claude`) that overrides it.
///
/// So the refusal *is* the answer, which is also what the daemon already relies on: `types.rs`
/// documents that "a T0 which cannot happen becomes a *reported* T1, never a silent nothing".
/// Gating it here would convert that reported refusal into a different reported refusal and
/// buy nothing.
const _WHY_NO_SET_MODEL_CAPABILITY: () = ();

/// The direction, correlation and capability of one operation, as data.
#[derive(Clone, Copy, Debug)]
pub struct OperationSpec<'a> {
    /// A stable name for logs and refusals. Not on the wire.
    pub name: &'static str,
    pub correlation: OperationCorrelation,
    /// What must be true of the session before this is sent, or `None` when every session can
    /// answer it. `Interrupt` and `Stop` are `None` on purpose: an adapter that cannot
    /// interrupt answers `Ok` for a turn that is not running rather than refusing, since "no
    /// turn is in progress" is the outcome the caller wanted.
    pub capability: Option<SessionCapability<'a>>,
}

impl<'a> AgentOperation<'a> {
    /// This operation's direction-and-correlation facts.
    #[must_use]
    pub fn spec(&self) -> OperationSpec<'a> {
        match *self {
            Self::Send { .. } => OperationSpec {
                name: "send",
                correlation: OperationCorrelation::Turn,
                capability: None,
            },
            Self::RespondPermission {
                request_id, scope, ..
            } => OperationSpec {
                name: "respond_permission",
                correlation: OperationCorrelation::Request,
                // Only a session-scoped answer needs anything of the session. `Once` is
                // answerable by every adapter that can answer at all, so gating it would
                // refuse work that would have succeeded.
                capability: match scope {
                    ApprovalScope::Session => {
                        Some(SessionCapability::SessionScopedApprovals { request_id })
                    }
                    ApprovalScope::Once => None,
                },
            },
            Self::AnswerQuestion { .. } => OperationSpec {
                name: "answer_question",
                correlation: OperationCorrelation::Request,
                // **Ungated on purpose.** There is no `SessionCapability` for this: the presence
                // of an `answer_question` override *is* the advertisement, and a session that
                // cannot answer refuses with the trait default. Adding a capability would create
                // exactly the second thing-that-can-disagree that `types.rs`'s rule forbids.
                capability: None,
            },
            Self::Interrupt => OperationSpec {
                name: "interrupt",
                correlation: OperationCorrelation::Turn,
                capability: None,
            },
            Self::SetModel { .. } => OperationSpec {
                name: "set_model",
                correlation: OperationCorrelation::Session,
                // Not gated: see `_WHY_NO_SET_MODEL_CAPABILITY`. The method's own refusal is
                // the capability answer, and it is the one the daemon's rebind tiering reads.
                capability: None,
            },
            Self::Stop => OperationSpec {
                name: "stop",
                correlation: OperationCorrelation::Session,
                capability: None,
            },
        }
    }

    /// What the session must be able to do before this is sent, if anything.
    #[must_use]
    pub fn required_capability(&self) -> Option<SessionCapability<'a>> {
        self.spec().capability
    }

    /// What this operation means to the session's lifecycle (`cadre_protocol::lifecycle`).
    ///
    /// **Feed it only after the agent accepted the operation.** A refused `send` never happened,
    /// and reporting one as a start would put the session into `running` for a turn nobody sent —
    /// which is worse than the missing signal it was meant to supply, because nothing later
    /// corrects it.
    ///
    /// The mapping is total and lossless in one direction only: every operation has a lifecycle
    /// meaning, but the lifecycle has inputs no operation produces (all the observed events). That
    /// asymmetry is the boundary's, not an omission — operations are what the daemon *does* and
    /// events are what the agent *reports*, and the module header is about keeping those apart.
    #[must_use]
    pub fn lifecycle_input(&self) -> lifecycle::Operation<'a> {
        match *self {
            // The only evidence a turn was submitted that does not depend on the agent answering.
            Self::Send { .. } => lifecycle::Operation::Send,
            Self::RespondPermission { request_id, .. } => {
                lifecycle::Operation::RespondPermission { request_id }
            }
            // Retires a pending request, exactly as answering a permission does — the two share
            // one pending set, so they share one lifecycle operation. A second variant meaning
            // "retire this id" would be a second way to spell the same transition, and the two
            // could then disagree about whether an answered question unblocks a session.
            Self::AnswerQuestion { request_id, .. } => {
                lifecycle::Operation::RespondPermission { request_id }
            }
            Self::Interrupt => lifecycle::Operation::Interrupt,
            // A T0 rebind changes which model answers, not whether anything is being answered.
            Self::SetModel { .. } => lifecycle::Operation::SetModel,
            Self::Stop => lifecycle::Operation::Stop,
        }
    }
}

/// The refusal an unsupported operation produces, phrased so the caller learns *what* is not
/// supported rather than that something failed.
///
/// A free function rather than a method so the daemon can compose the same sentence when it
/// refuses ahead of the adapter — which it does today, one round trip earlier, to save the
/// client a resend.
#[must_use]
pub fn unsupported(operation: &str, capability: SessionCapability<'_>) -> AdapterError {
    let what = match capability {
        SessionCapability::SessionScopedApprovals { .. } => {
            "this agent cannot persist an approval rule, so `scope: session` would record a \
             standing permission it never applied"
        }
        SessionCapability::Terminal => "this session does not run under a terminal",
    };
    AdapterError::Other(format!("{operation} refused: {what}"))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::types::{AgentSession, PtyChannel};
    use std::sync::Arc;

    #[derive(Debug, Default)]
    struct Recorder {
        calls: Mutex<Vec<String>>,
        scoped: bool,
    }

    #[async_trait::async_trait]
    impl AgentSession for Recorder {
        async fn send(&self, text: &str) -> Result<(), AdapterError> {
            self.calls.lock().unwrap().push(format!("send:{text}"));
            Ok(())
        }
        async fn respond_permission(
            &self,
            request_id: &str,
            allow: bool,
            scope: ApprovalScope,
            _by: Option<&ApprovalDecider>,
        ) -> Result<(), AdapterError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("respond:{request_id}:{allow}:{scope:?}"));
            Ok(())
        }
        async fn stop(&self) -> Result<(), AdapterError> {
            self.calls.lock().unwrap().push("stop".into());
            Ok(())
        }
        fn session_scoped_approvals(&self) -> bool {
            self.scoped
        }
        fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
            None
        }
    }

    fn decider() -> ApprovalDecider {
        ApprovalDecider {
            user_id: "u1".into(),
            name: "Alice".into(),
        }
    }

    /// The direction-and-correlation table, asserted rather than described. A new operation
    /// arriving without a considered `correlation` is the drift this file exists to stop.
    #[test]
    fn every_operation_states_its_correlation() {
        let by = decider();
        let cases: Vec<(AgentOperation<'_>, OperationCorrelation, &str)> = vec![
            (
                AgentOperation::Send { text: "hi" },
                OperationCorrelation::Turn,
                "send",
            ),
            (
                AgentOperation::RespondPermission {
                    request_id: "r1",
                    allow: true,
                    scope: ApprovalScope::Once,
                    by: Some(&by),
                },
                OperationCorrelation::Request,
                "respond_permission",
            ),
            (
                AgentOperation::Interrupt,
                OperationCorrelation::Turn,
                "interrupt",
            ),
            (
                AgentOperation::SetModel { model: "m" },
                OperationCorrelation::Session,
                "set_model",
            ),
            (AgentOperation::Stop, OperationCorrelation::Session, "stop"),
        ];
        for (operation, correlation, name) in cases {
            let spec = operation.spec();
            assert_eq!(spec.correlation, correlation, "{name}");
            assert_eq!(spec.name, name);
        }
    }

    /// Every operation's lifecycle meaning, asserted against the table rather than read off the
    /// implementation — and then **driven through the reducer**, because a mapping that names the
    /// right variant and produces the wrong transition is a mapping that passes a name check.
    ///
    /// The two halves are separate on purpose. The first pins the vocabulary; the second pins the
    /// consequence, which is where a swapped `Interrupt`/`Stop` or a `SetModel` that starts a turn
    /// would actually show up.
    #[test]
    fn every_operation_states_what_it_does_to_the_lifecycle() {
        use cadre_protocol::generated::{SessionActivityState, StopReason};
        use cadre_protocol::lifecycle::{Lifecycle, LifecycleInput};

        let by = decider();
        let respond = |scope| AgentOperation::RespondPermission {
            request_id: "r-1",
            allow: true,
            scope,
            by: Some(&by),
        };
        let cases: Vec<(AgentOperation<'_>, lifecycle::Operation<'_>)> = vec![
            (
                AgentOperation::Send { text: "hi" },
                lifecycle::Operation::Send,
            ),
            (
                respond(ApprovalScope::Once),
                lifecycle::Operation::RespondPermission { request_id: "r-1" },
            ),
            (
                respond(ApprovalScope::Session),
                lifecycle::Operation::RespondPermission { request_id: "r-1" },
            ),
            (AgentOperation::Interrupt, lifecycle::Operation::Interrupt),
            (
                AgentOperation::SetModel { model: "m" },
                lifecycle::Operation::SetModel,
            ),
            (AgentOperation::Stop, lifecycle::Operation::Stop),
        ];
        for (operation, expected) in &cases {
            assert_eq!(
                operation.lifecycle_input(),
                *expected,
                "{}",
                operation.spec().name
            );
        }

        // The consequences, from a session with a turn in progress.
        let started = |operation: &AgentOperation<'_>| {
            let mut machine = Lifecycle::new();
            machine.apply(LifecycleInput::Operation(lifecycle::Operation::Send));
            assert_eq!(machine.state(), &SessionActivityState::Running);
            machine.apply(LifecycleInput::Operation(operation.lifecycle_input()))
        };
        assert_eq!(
            started(&AgentOperation::Send { text: "again" }),
            None,
            "already running"
        );
        assert_eq!(
            started(&AgentOperation::SetModel { model: "m" }),
            None,
            "a T0 is not a turn"
        );
        assert_eq!(
            started(&AgentOperation::Interrupt).and_then(|u| u.stop_reason),
            Some(StopReason::Cancelled),
        );
        assert_eq!(
            started(&AgentOperation::Stop).and_then(|u| u.stop_reason),
            Some(StopReason::Stopped),
        );
        // Answering a question nobody asked moves nothing — which is what makes it safe to feed
        // both the operation and the daemon's own `approval_resolved` for one decision.
        assert_eq!(started(&respond(ApprovalScope::Once)), None);
    }

    /// Only the *correlated* operation carries an id, and only it can be stale. Asserting the
    /// converse is the point: a `Turn`- or `Session`-correlated operation that started
    /// carrying a request id would have quietly become a reply.
    #[test]
    fn only_a_request_correlated_operation_names_a_request() {
        let names_a_request = |operation: AgentOperation<'_>| {
            matches!(operation, AgentOperation::RespondPermission { .. })
        };
        for operation in [
            AgentOperation::Send { text: "hi" },
            AgentOperation::Interrupt,
            AgentOperation::SetModel { model: "m" },
            AgentOperation::Stop,
        ] {
            assert!(!names_a_request(operation));
            assert_ne!(operation.spec().correlation, OperationCorrelation::Request);
        }
    }

    #[tokio::test]
    async fn a_session_scoped_answer_is_refused_before_the_agent_is_asked() {
        let session = Recorder {
            scoped: false,
            ..Recorder::default()
        };
        let by = decider();
        let error = session
            .apply(AgentOperation::RespondPermission {
                request_id: "r1",
                allow: true,
                scope: ApprovalScope::Session,
                by: Some(&by),
            })
            .await
            .expect_err("a session that cannot persist a rule must refuse");
        assert!(error.to_string().contains("standing permission"), "{error}");
        // The refusal is *before* the call, not after: nothing reached the adapter, so
        // nothing can have been half-applied and no `approval_resolved` can be composed.
        assert!(session.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_once_scoped_answer_needs_no_capability_and_reaches_the_agent() {
        let session = Recorder {
            scoped: false,
            ..Recorder::default()
        };
        session
            .apply(AgentOperation::RespondPermission {
                request_id: "r1",
                allow: false,
                scope: ApprovalScope::Once,
                by: None,
            })
            .await
            .expect("`once` is answerable by every adapter that can answer at all");
        assert_eq!(
            session.calls.lock().unwrap().as_slice(),
            ["respond:r1:false:Once"]
        );
    }

    #[tokio::test]
    async fn a_capable_session_gets_the_session_scoped_answer_through() {
        let session = Recorder {
            scoped: true,
            ..Recorder::default()
        };
        session
            .apply(AgentOperation::RespondPermission {
                request_id: "r1",
                allow: true,
                scope: ApprovalScope::Session,
                by: None,
            })
            .await
            .expect("advertised, so it must be sent");
        assert_eq!(
            session.calls.lock().unwrap().as_slice(),
            ["respond:r1:true:Session"]
        );
    }

    #[tokio::test]
    async fn dispatch_reaches_the_method_each_operation_names() {
        let session = Recorder::default();
        session
            .apply(AgentOperation::Send { text: "hello" })
            .await
            .unwrap();
        session.apply(AgentOperation::Interrupt).await.unwrap_err();
        session.apply(AgentOperation::Stop).await.unwrap();
        // An adapter without an interrupt implementation refuses rather than claiming it stopped.
        assert_eq!(
            session.calls.lock().unwrap().as_slice(),
            ["send:hello", "stop"]
        );
    }

    #[tokio::test]
    async fn an_unsupported_model_change_is_reported_rather_than_silently_dropped() {
        let session = Recorder::default();
        let error = session
            .apply(AgentOperation::SetModel { model: "opus" })
            .await
            .expect_err("the default `set_model` refuses");
        assert!(
            error.to_string().contains("change model in place"),
            "{error}"
        );
    }

    /// A driver that answers `SessionScopedApprovals` **per request** — the affordance Spec C
    /// inherits, exercised rather than asserted in a doc comment.
    ///
    /// This test exists because the first version of this module could not pass it. It put
    /// `supports`/`apply` on a separate trait with a blanket impl over every `AgentSession`,
    /// which coherence then forbids any individual adapter from re-implementing, so the one
    /// capability P0 says must eventually become per-request was permanently per-session by
    /// construction. Found by an independent review; this is the regression fence for the fix.
    #[derive(Debug, Default)]
    struct PerRequest {
        calls: Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl AgentSession for PerRequest {
        async fn send(&self, _text: &str) -> Result<(), AdapterError> {
            Ok(())
        }
        async fn respond_permission(
            &self,
            request_id: &str,
            _allow: bool,
            scope: ApprovalScope,
            _by: Option<&ApprovalDecider>,
        ) -> Result<(), AdapterError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("respond:{request_id}:{scope:?}"));
            Ok(())
        }
        async fn stop(&self) -> Result<(), AdapterError> {
            Ok(())
        }
        /// Standing in for the real rule: only Codex's `item/*` dialect spells a session-scoped
        /// answer, so only a request that arrived on it can honour one.
        fn supports(&self, capability: SessionCapability<'_>) -> bool {
            match capability {
                SessionCapability::SessionScopedApprovals { request_id } => {
                    request_id.starts_with("item/")
                }
                SessionCapability::Terminal => false,
            }
        }
    }

    #[tokio::test]
    async fn a_driver_can_answer_the_capability_per_request() {
        let session = PerRequest::default();
        let scoped = |request_id| AgentOperation::RespondPermission {
            request_id,
            allow: true,
            scope: ApprovalScope::Session,
            by: None,
        };
        session
            .apply(scoped("item/commandExecution:1"))
            .await
            .expect("this dialect can");
        let error = session
            .apply(scoped("execCommandApproval:2"))
            .await
            .expect_err("this one cannot");
        assert!(error.to_string().contains("standing permission"), "{error}");
        assert_eq!(
            session.calls.lock().unwrap().as_slice(),
            ["respond:item/commandExecution:1:Session"],
            "only the request whose dialect can honour it reached the agent"
        );
    }
}
