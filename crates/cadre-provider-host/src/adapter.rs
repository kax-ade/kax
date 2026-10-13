//! [`WorkerAdapter`]: a supervised provider worker, wearing `cadre_adapter::AgentAdapter`.
//!
//! # Turns, and why a crash never replays one
//!
//! A session tracks at most one turn in flight. It becomes in flight **before** `session/send` is
//! written — from that instant the worker may have it — is marked acknowledged when the worker's
//! ack arrives, and settles when the worker emits `status { phase: "result" | "turn/completed" }`
//! (or answers an interrupt with `alreadyIdle`). A refusal of the send clears it: the worker said
//! it did not take the turn.
//!
//! When the worker fails, the session emits one `error` event whose `data.workerFailure` names the
//! cause, the turn in flight (acknowledged or not), and how to recover. Then the stream ends. The
//! session never resubmits the turn, and neither does a recovery: [`WorkerAdapter::start`] with
//! `args.resume = "<format>:<token>"` (the session's [`AgentSession::vendor_session_id`]) runs the
//! `session/resume` handshake, passing the in-flight turn **id** so the worker can report its fate
//! from the vendor's own record; the fate is published as `status { phase: "recovered" }`.
//!
//! # Pinning
//!
//! Each session records the [`WorkerPin`] (path + sha256) it started with. Before every turn the
//! session rehashes the executable on disk and **refuses** the turn if the file was replaced in
//! place, failing the session: its package generation is no longer the one installed, and the
//! daemon must decide explicitly what happens to it. A recovery of a session this adapter saw fail
//! is refused on the same grounds.
//!
//! What a path-based pin cannot see: an executable swapped and swapped *back* between the first
//! hash and the exec. Closing that needs immutable package generations (the worker launched from a
//! directory nothing rewrites), which is provider packaging's job, not this crate's.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use cadre_adapter::availability::AdapterAvailability;
use cadre_adapter::contract::QuestionAnswer;
use cadre_adapter::queue::{channel, EventSink, Events};
use cadre_adapter::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    NormalizedEvent, SpawnOptions,
};
use cadre_protocol::generated::{EventKind, SessionMode, Vendor};
use cadre_protocol::lifecycle::InterruptOutcome;
use cadre_provider_ipc::protocol::{
    self as p, method, ResumeHandle, ResumeParams, ResumeResult, SendAck, SessionParams,
    StartParams, StartResult,
};
use serde_json::{json, Value};

use crate::pin::WorkerPin;
use crate::process::{
    CallError, FailureCause, SpawnError, WorkerFailure, WorkerProcess, WorkerSpec,
    WORKER_FAILURE_KEY,
};

/// Whether `id` belongs to a built-in driver — any driver, session or mirror, enabled or gated, of
/// any built-in provider descriptor (`cadre_protocol::providers`). Read from the descriptors rather
/// than listed here, so a driver added there is reserved here without an edit.
#[must_use]
pub fn is_reserved_id(id: &str) -> bool {
    cadre_protocol::binding::VENDORS.iter().any(|vendor| {
        cadre_protocol::providers::descriptor(*vendor)
            .drivers
            .iter()
            .any(|driver| driver.id == id)
    })
}

/// A failed session this adapter remembers, keyed by its encoded resume handle.
#[derive(Clone, Debug)]
struct Wreck {
    pin: WorkerPin,
    turn_in_flight: Option<String>,
}

/// A configured provider worker.
#[derive(Debug)]
pub struct WorkerAdapter {
    id: &'static str,
    vendor: Vendor,
    spec: WorkerSpec,
    /// Sessions that failed here, so a recovery can be pinned and told the in-flight turn.
    wrecks: Arc<StdMutex<HashMap<String, Wreck>>>,
    next_session: AtomicU64,
}

impl WorkerAdapter {
    /// `id` must not be a built-in driver's ([`is_reserved_id`]); `vendor` is the wire vendor this worker's sessions
    /// are recorded under (the wire `Vendor` enum is closed — see the crate README).
    ///
    /// # Errors
    ///
    /// A reserved or empty id.
    pub fn new(id: &'static str, vendor: Vendor, spec: WorkerSpec) -> Result<Self, String> {
        if id.is_empty() || is_reserved_id(id) {
            return Err(format!(
                "{id:?} cannot name a provider worker: it is empty or a built-in adapter's id"
            ));
        }
        Ok(Self {
            id,
            vendor,
            spec,
            wrecks: Arc::new(StdMutex::new(HashMap::new())),
            next_session: AtomicU64::new(1),
        })
    }

    #[must_use]
    pub fn spec(&self) -> &WorkerSpec {
        &self.spec
    }

    fn adapter_error(err: SpawnError) -> AdapterError {
        match err {
            SpawnError::Launch(why) => AdapterError::Unavailable(why),
            other => AdapterError::Other(other.to_string()),
        }
    }

    fn start_params(&self, opts: &SpawnOptions, session_id: &str) -> StartParams {
        let mut args = opts.args.clone();
        args.remove("resume");
        StartParams {
            session_id: session_id.to_owned(),
            cwd: opts.cwd.clone(),
            model: opts.model.clone(),
            permission_mode: opts.permission_mode.clone(),
            args,
            mcp_servers: opts
                .mcp_servers
                .iter()
                .filter_map(|(k, v)| serde_json::to_value(v).ok().map(|v| (k.clone(), v)))
                .collect(),
        }
    }
}

#[async_trait]
impl AgentAdapter for WorkerAdapter {
    fn id(&self) -> &'static str {
        self.id
    }

    fn vendor(&self) -> Vendor {
        self.vendor
    }

    fn capabilities(&self) -> AdapterCapabilities {
        // Approvals are interactive only if the worker says so, which is known per session; the
        // adapter-level answer is the conservative one.
        AdapterCapabilities {
            interactive_approvals: false,
            mode: Some(SessionMode::Sdk),
        }
    }

    fn probe(&self) -> Option<AdapterAvailability> {
        Some(match std::fs::metadata(&self.spec.executable) {
            Ok(meta) if meta.is_file() => AdapterAvailability::Available,
            Ok(_) => AdapterAvailability::Unavailable {
                reason: format!(
                    "the provider worker {} is not a file",
                    self.spec.executable.display()
                ),
            },
            Err(err) => AdapterAvailability::Unavailable {
                reason: format!(
                    "the provider worker {} cannot be found: {err}",
                    self.spec.executable.display()
                ),
            },
        })
    }

    fn executable(&self) -> Option<Result<String, String>> {
        Some(Ok(self.spec.executable.display().to_string()))
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let resume = match opts.arg_str("resume") {
            None => None,
            Some(raw) => Some(ResumeHandle::decode(raw).ok_or_else(|| {
                AdapterError::BadRequest(format!(
                    "{raw:?} is not a provider worker resume handle (expected <format>:<token>)"
                ))
            })?),
        };
        let wreck = resume.as_ref().and_then(|handle| {
            self.wrecks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&handle.encode())
                .cloned()
        });
        let session_id = format!(
            "{}-{}-{}",
            self.id,
            std::process::id(),
            self.next_session.fetch_add(1, Ordering::SeqCst)
        );
        let (sink, events) = channel();
        let process = WorkerProcess::spawn(
            &self.spec,
            wreck.as_ref().map(|w| &w.pin),
            &opts.env,
            Some(opts.cwd.as_str()),
            &session_id,
            sink.clone(),
        )
        .await
        .map_err(Self::adapter_error)?;

        let session = Arc::new(WorkerSession {
            process: process.clone(),
            session_id: session_id.clone(),
            turn: Arc::new(StdMutex::new(None)),
            next_turn: AtomicU64::new(1),
            // Set before the resume request when recovering, so a worker that dies right after
            // answering still leaves a pinned record of this handle behind.
            resume_handle: StdMutex::new(resume.clone()),
        });
        session.install_hooks(Arc::clone(&self.wrecks));

        let params = self.start_params(&opts, &session_id);
        // A start that fails after the handshake must not leave the worker running: its pipe
        // readers hold the process, so dropping our handles alone would not end it.
        let refuse = |err: AdapterError| {
            session.process.kill();
            err
        };
        let handle = match resume {
            None => {
                let started: StartResult = process
                    .request(method::START, &params)
                    .await
                    .map_err(|err| refuse(call_error("start", err)))?;
                started.resume_handle
            }
            Some(handle) => {
                if !process.handshake().resume_formats.contains(&handle.format) {
                    let _ = process.stop().await;
                    return Err(AdapterError::Other(format!(
                        "this provider worker ({} {}) cannot resume a session in format {:?}; it \
                         reads {:?}. Install a worker that supports that format",
                        process.handshake().worker.name,
                        process.handshake().worker.version,
                        handle.format,
                        process.handshake().resume_formats
                    )));
                }
                let in_flight = wreck.as_ref().and_then(|w| w.turn_in_flight.clone());
                let resumed: ResumeResult = process
                    .request(
                        method::RESUME,
                        &ResumeParams {
                            start: params,
                            resume: handle.clone(),
                            in_flight_turn: in_flight.clone(),
                        },
                    )
                    .await
                    .map_err(|err| refuse(call_error("resume", err)))?;
                // Forget the old record only once the recovery is known to be alive; a worker that
                // already died again has just written a fresh one under the same handle.
                //
                // **The check is made under the lock the failure hook writes through.** `fail`
                // records the failure before it runs the hook, so with the lock held either the
                // failure is already visible here (and the record it wrote is kept), or the hook is
                // still to come and will write its record after this removal. Checking first and
                // locking second let a death land between the two and its fresh record be removed.
                {
                    let mut wrecks = self
                        .wrecks
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if process.failure().is_none() {
                        wrecks.remove(&handle.encode());
                    }
                }
                sink.emit(
                    EventKind::Status,
                    json!({
                        "phase": "recovered",
                        "resumeFormat": handle.format,
                        "inFlightTurn": resumed.in_flight_turn.as_ref().map(|r| json!({
                            "turnId": r.turn_id,
                            "fate": r.fate,
                        })).or_else(|| in_flight.map(|turn| json!({
                            "turnId": turn,
                            "fate": p::TurnFate::Unknown,
                        }))),
                        "replayed": false,
                    }),
                );
                resumed.resume_handle.or(Some(handle))
            }
        };
        *session
            .resume_handle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = handle;
        let handshake = process.handshake();
        sink.emit(
            EventKind::Status,
            json!({
                "phase": "init",
                "providerWorker": {
                    "name": handshake.worker.name,
                    "version": handshake.worker.version,
                    "protocolVersion": p::PROTOCOL_VERSION,
                    "sha256": process.pin().sha256,
                },
            }),
        );
        Ok((Box::new(SessionHandle(session)), events))
    }
}

fn call_error(what: &str, err: CallError) -> AdapterError {
    match err {
        CallError::Rpc(rpc) => AdapterError::Other(format!(
            "the provider worker refused {what}: {}",
            rpc.message
        )),
        other => AdapterError::Other(format!("the provider worker could not {what}: {other}")),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TurnInFlight {
    turn_id: String,
    acknowledged: bool,
}

#[derive(Debug)]
struct WorkerSession {
    process: WorkerProcess,
    session_id: String,
    turn: Arc<StdMutex<Option<TurnInFlight>>>,
    next_turn: AtomicU64,
    resume_handle: StdMutex<Option<ResumeHandle>>,
}

/// A session nobody can reach any more takes its worker with it. Without this the pipe readers,
/// which hold the process, would keep an abandoned worker alive indefinitely.
impl Drop for WorkerSession {
    fn drop(&mut self) {
        if self.process.failure().is_none() {
            self.process.kill();
        }
    }
}

impl WorkerSession {
    fn install_hooks(self: &Arc<Self>, wrecks: Arc<StdMutex<HashMap<String, Wreck>>>) {
        let turn = Arc::clone(&self.turn);
        self.process
            .observe(Box::new(move |event: &NormalizedEvent| {
                if event.kind == EventKind::Status
                    && event
                        .data
                        .get("phase")
                        .and_then(Value::as_str)
                        .is_some_and(|phase| p::SETTLED_PHASES.contains(&phase))
                {
                    *turn
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                }
            }));
        let weak = Arc::downgrade(self);
        let pin = self.process.pin().clone();
        self.process.on_failure(Box::new(
            move |failure: &WorkerFailure, sink: &EventSink| {
                let Some(session) = weak.upgrade() else {
                    sink.emit(EventKind::Error, failure_data(failure, None, None, &[]));
                    return;
                };
                let in_flight = session
                    .turn
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone();
                let handle = session
                    .resume_handle
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone();
                if let Some(handle) = &handle {
                    let mut wrecks = wrecks
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    // A recovery starts with an empty turn slot, so a worker that dies *during*
                    // `session/resume` knows of no turn -- but the wreck it is recovering from does,
                    // and that turn's fate is still unresolved. Overwriting it with `None` would let
                    // the next recovery forget the accepted turn ever existed.
                    let turn_in_flight =
                        in_flight.as_ref().map(|t| t.turn_id.clone()).or_else(|| {
                            wrecks
                                .get(&handle.encode())
                                .and_then(|w| w.turn_in_flight.clone())
                        });
                    wrecks.insert(
                        handle.encode(),
                        Wreck {
                            pin: pin.clone(),
                            turn_in_flight,
                        },
                    );
                }
                sink.emit(
                    EventKind::Error,
                    failure_data(
                        failure,
                        in_flight.as_ref(),
                        handle.as_ref(),
                        &session.process.handshake().resume_formats,
                    ),
                );
            },
        ));
    }

    /// The executable on disk is still this session's generation. Refuses — and fails the session
    /// — when it was replaced in place.
    async fn check_pin(&self) -> Result<(), AdapterError> {
        // Rehashed every time rather than trusting size and mtime: a same-size replacement with a
        // preserved (or coarse) mtime would pass that shortcut. Turns arrive at human rate, and
        // hashing a worker binary costs milliseconds.
        let path = &self.process.pin().path;
        match WorkerPin::compute_async(path).await {
            Ok(found) if found.sha256 == self.process.pin().sha256 => Ok(()),
            found => {
                let now = found
                    .map(|f| f.short().to_owned())
                    .unwrap_or_else(|err| format!("unreadable ({err})"));
                let why = format!(
                    "the provider worker at {} was replaced in place while this session ran \
                     (pinned sha256 {}, now {now}); a live binding keeps the generation it started \
                     with, so this session refuses further turns. Stop it and start a new session \
                     to use the new worker",
                    path.display(),
                    self.process.pin().short()
                );
                self.process.fail(FailureCause::Protocol(why.clone()));
                Err(AdapterError::Other(why))
            }
        }
    }

    fn ensure_live(&self) -> Result<(), AdapterError> {
        match self.process.failure() {
            Some(failure) => Err(AdapterError::Other(format!(
                "this provider worker session has failed ({}); recover it explicitly with its \
                 resume handle — it is never replayed",
                failure.cause.describe()
            ))),
            None => Ok(()),
        }
    }

    fn refuse_unsupported(&self, cap: &p::Capability, name: &str) -> Result<(), AdapterError> {
        match cap.refusal() {
            None => Ok(()),
            Some(reason) => Err(AdapterError::Other(format!(
                "{name} is not supported by this provider worker: {reason}"
            ))),
        }
    }

    fn caps(&self) -> &p::WorkerCapabilities {
        &self.process.handshake().capabilities
    }

    fn session_params(&self) -> SessionParams {
        SessionParams {
            session_id: self.session_id.clone(),
        }
    }

    async fn unit(&self, name: &str, params: &impl serde::Serialize) -> Result<(), AdapterError> {
        self.ensure_live()?;
        self.process
            .request::<_, Value>(name, params)
            .await
            .map(|_| ())
            .map_err(|err| call_error(name, err))
    }
}

/// The `data` of the `error` event a worker failure produces.
fn failure_data(
    failure: &WorkerFailure,
    in_flight: Option<&TurnInFlight>,
    handle: Option<&ResumeHandle>,
    resume_formats: &[String],
) -> Value {
    let turn_sentence = match in_flight {
        Some(TurnInFlight {
            acknowledged: true, ..
        }) => " A turn the worker had accepted did not finish; it will not be resent.",
        Some(TurnInFlight {
            acknowledged: false,
            ..
        }) => {
            " A turn was being sent and may or may not have reached the agent; it will not be resent."
        }
        None => "",
    };
    let recovery = match handle {
        Some(handle) if resume_formats.contains(&handle.format) => "resume",
        _ => "unavailable",
    };
    let recovery_sentence = if recovery == "resume" {
        " Recover it by resuming with its resume handle."
    } else {
        " This worker cannot resume it."
    };
    let mut message = format!(
        "The provider worker failed: {}.{turn_sentence}{recovery_sentence}",
        failure.cause.describe()
    );
    if let Some(last) = failure.stderr_tail.last() {
        message.push_str(&format!(" Last worker log line: {last}"));
    }
    json!({
        "message": message,
        WORKER_FAILURE_KEY: {
            "cause": failure.cause.tag(),
            "exitCode": match failure.cause { FailureCause::Exited { code } => json!(code), _ => Value::Null },
            "turnInFlight": in_flight.map(|t| json!({ "turnId": t.turn_id, "acknowledged": t.acknowledged })),
            "recovery": recovery,
            "resumeHandle": handle.map(ResumeHandle::encode),
            "replayed": false,
        },
    })
}

/// Whether an `alreadyIdle` answer settles the turn now in the slot.
///
/// Only when it is the turn the interrupt was *about* -- captured before the request went out, since
/// a send can claim the slot while the interrupt is outstanding -- **and** the worker had
/// acknowledged it. The slot is claimed before a send's request is written, so an unacknowledged
/// claim may be a send still queued behind this interrupt: "idle" says nothing about a turn the
/// worker has not received, and that send's own ack or refusal is what settles it.
fn idle_settles(current: Option<&TurnInFlight>, interrupted: Option<&String>) -> bool {
    current.is_some_and(|turn| turn.acknowledged && Some(&turn.turn_id) == interrupted)
}

/// The boxed session handed to the daemon.
#[derive(Debug)]
struct SessionHandle(Arc<WorkerSession>);

#[async_trait]
impl AgentSession for SessionHandle {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.ensure_live()?;
        s.check_pin().await?;
        // Scoped to the session id, so a recovered conversation never reuses the id of the turn it
        // was recovered around.
        let turn_id = format!(
            "{}/turn-{}",
            s.session_id,
            s.next_turn.fetch_add(1, Ordering::SeqCst)
        );
        {
            /*
              **Claimed here, under the lock that checks it**, rather than when the request is
              written: two concurrent sends could otherwise both see the slot empty and both go
              out. Claiming before the write is the conservative side — a failure before the write
              reports a turn that "may or may not have reached the agent", never the reverse.
            */
            let mut turn = s
                .turn
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(current) = turn.as_ref() {
                return Err(AdapterError::Other(format!(
                    "a turn ({}) is still in flight on this provider worker session",
                    current.turn_id
                )));
            }
            *turn = Some(TurnInFlight {
                turn_id: turn_id.clone(),
                acknowledged: false,
            });
        }
        let params = p::SendParams {
            session_id: s.session_id.clone(),
            turn_id: turn_id.clone(),
            text: text.to_owned(),
        };
        let answered: Result<SendAck, CallError> = s.process.request(method::SEND, &params).await;
        let mut turn = s
            .turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match answered {
            Ok(ack) if ack.turn_id == turn_id => {
                // A turn that already settled (its result arrived before the ack) stays settled.
                if let Some(current) = turn.as_mut().filter(|t| t.turn_id == turn_id) {
                    current.acknowledged = true;
                }
                Ok(())
            }
            Ok(ack) => {
                drop(turn);
                let why = format!(
                    "the worker acknowledged turn {} for a send of turn {turn_id}",
                    ack.turn_id
                );
                s.process.fail(FailureCause::Protocol(why.clone()));
                Err(AdapterError::Other(why))
            }
            Err(CallError::Rpc(err)) => {
                // Refused: the worker did not take the turn. Only ours is cleared.
                if turn.as_ref().is_some_and(|t| t.turn_id == turn_id) {
                    *turn = None;
                }
                Err(AdapterError::Other(format!(
                    "the provider worker refused the turn: {}",
                    err.message
                )))
            }
            // A failure keeps the turn in flight: the failure event already names it.
            Err(other) => Err(AdapterError::Other(format!(
                "the provider worker could not take the turn: {other}"
            ))),
        }
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().respond_permission, "respondPermission")?;
        s.unit(
            method::RESPOND_PERMISSION,
            &p::RespondPermissionParams {
                session_id: s.session_id.clone(),
                request_id: request_id.to_owned(),
                allow,
                scope: match scope {
                    ApprovalScope::Once => p::ApprovalScope::Once,
                    ApprovalScope::Session => p::ApprovalScope::Session,
                },
                by: by.map(|d| p::Decider {
                    user_id: d.user_id.clone(),
                    name: d.name.clone(),
                }),
            },
        )
        .await
    }

    async fn answer_question(
        &self,
        request_id: &str,
        answer: &QuestionAnswer<'_>,
    ) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().answer_question, "answerQuestion")?;
        s.unit(
            method::ANSWER_QUESTION,
            &p::AnswerQuestionParams {
                session_id: s.session_id.clone(),
                request_id: request_id.to_owned(),
                answered: answer.answered,
                answers: answer
                    .answers
                    .iter()
                    .map(|item| p::AnswerItem {
                        question_id: item.question_id.to_owned(),
                        option_ids: item.option_ids.iter().map(|o| (*o).to_owned()).collect(),
                        other: item.other.map(str::to_owned),
                    })
                    .collect(),
                notes: answer.notes.map(str::to_owned),
            },
        )
        .await
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        let s = &self.0;
        if s.process.failure().is_some() {
            // Already over; the failure event said how.
            return Ok(());
        }
        s.process
            .stop()
            .await
            .map_err(|err| call_error("stop", err))
    }

    fn session_scoped_approvals(&self) -> bool {
        self.0.caps().session_scoped_approvals
    }

    async fn set_model(&self, model: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().set_model, "setModel")?;
        s.unit(
            method::SET_MODEL,
            &p::SetModelParams {
                session_id: s.session_id.clone(),
                model: model.to_owned(),
            },
        )
        .await
    }

    async fn set_permission_mode(&self, mode: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().set_permission_mode, "setPermissionMode")?;
        s.unit(
            method::SET_PERMISSION_MODE,
            &p::SetPermissionModeParams {
                session_id: s.session_id.clone(),
                mode: mode.to_owned(),
            },
        )
        .await
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().interrupt, "interrupt")?;
        s.ensure_live()?;
        // The turn this interrupt is *about*, captured before the request goes out. The worker
        // answers about the turn that was in flight when it received the request, and a send can
        // claim the slot while this one is outstanding -- so clearing the slot by value, not
        // unconditionally, is what keeps a newer turn's tracking from being wiped. Without this an
        // `alreadyIdle` for turn N erased turn N+1, whose crash then reported no in-flight turn and
        // let another send enter.
        let interrupted = s
            .turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map(|turn| turn.turn_id.clone());
        let result: p::InterruptResult = s
            .process
            .request(method::INTERRUPT, &s.session_params())
            .await
            .map_err(|err| call_error("interrupt", err))?;
        Ok(match result.outcome {
            p::InterruptOutcome::Confirmed => InterruptOutcome::Confirmed,
            p::InterruptOutcome::AlreadyIdle => {
                let mut turn = s
                    .turn
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if idle_settles(turn.as_ref(), interrupted.as_ref()) {
                    *turn = None;
                }
                InterruptOutcome::AlreadyIdle
            }
        })
    }

    /// The resume handle, encoded `format:token` — what a recovery passes back as `args.resume`.
    fn vendor_session_id(&self) -> Option<String> {
        self.0
            .resume_handle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map(ResumeHandle::encode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(id: &str, acknowledged: bool) -> TurnInFlight {
        TurnInFlight {
            turn_id: id.to_owned(),
            acknowledged,
        }
    }

    #[test]
    fn idle_settles_only_the_acknowledged_turn_the_interrupt_was_about() {
        let about = "s/turn-1".to_owned();
        assert!(idle_settles(Some(&turn("s/turn-1", true)), Some(&about)));
        // A claim the worker has not acknowledged may be a send queued behind the interrupt.
        assert!(!idle_settles(Some(&turn("s/turn-1", false)), Some(&about)));
        // A newer turn that claimed the slot meanwhile.
        assert!(!idle_settles(Some(&turn("s/turn-2", true)), Some(&about)));
        assert!(!idle_settles(Some(&turn("s/turn-1", true)), None));
        assert!(!idle_settles(None, Some(&about)));
    }
}
