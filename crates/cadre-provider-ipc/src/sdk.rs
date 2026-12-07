//! The driver SDK: implement [`Driver`], call [`serve`], and the protocol is handled.
//!
//! A provider author writes the vendor logic — start a conversation, accept a turn, emit what the
//! vendor says — and nothing about frames, versions, capability refusals or sequencing. The SDK:
//!
//! - answers `initialize`, refusing a host whose protocol version it does not speak;
//! - refuses every request before `initialize`, and every session request before `session/start`;
//! - refuses an optional operation the driver declared unsupported **with the driver's own
//!   reason**, without calling the driver;
//! - numbers events contiguously per session and writes them in the order they were emitted;
//! - keeps stdout for protocol frames only. Write logs to **stderr** (`eprintln!`); a `println!`
//!   in a worker corrupts the stream and the supervisor will end the session as a protocol
//!   violation.
//!
//! # Requests are handled one at a time, in order
//!
//! So a driver method must **return promptly**. In particular [`Driver::send`] acknowledges that a
//! turn was accepted and returns; the turn itself runs on a task the driver spawns, emitting its
//! output through the [`Emitter`]. A `send` that ran the whole turn before returning would block
//! `session/interrupt` behind it, and the supervisor's deadline would end the session.

use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::EventKind;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex};

use crate::frame::{read_frame, write_frame, DEFAULT_MAX_FRAME_BYTES};
use crate::protocol::{
    code, method, AnswerQuestionParams, BackgroundSubagentParams, EventParams, InitializeParams,
    InitializeResult, InterruptResult, Peer, ProbeParams, ProbeResult, RefreshModelsResult,
    RespondPermissionParams, ResumeParams, ResumeResult, SendParams, SendPngsParams,
    SendSubagentInputParams, SessionCommandsParams, SessionEndedParams, SessionModelsParams,
    SessionParams, SessionStateParams, SessionVendorExitedParams, SetApprovalsBypassedParams,
    SetEffortParams, SetModelParams, SetPermissionModeParams, StartParams, StartResult,
    SteerParams, SteerResult, StopAllSubagentsResult, StopSubagentParams, UnsteerParams,
    UnsteerResult, WireEvent, WorkerCapabilities, PROTOCOL_VERSION,
};
use crate::rpc::{Message, RpcError};

/// How many frames may wait for stdout before an emitter waits too — the worker's half of
/// backpressure. A host that stops reading stalls the emitters rather than growing this queue.
const OUTBOUND_CAPACITY: usize = 64;

/// Why an event could not be emitted.
#[derive(Debug, thiserror::Error)]
pub enum EmitError {
    /// The connection to the host is gone; nothing emitted now will be read.
    #[error("the connection to the host is closed")]
    Closed,
    /// The event would make a frame over the configured ceiling.
    #[error("the event is {len} bytes, over the {limit}-byte frame limit")]
    TooLarge { len: usize, limit: u32 },
}

#[derive(Debug)]
struct EmitterInner {
    session_id: String,
    /// Held across the numbering *and* the enqueue, so seq order is wire order.
    next_seq: Mutex<u64>,
    out: mpsc::Sender<Vec<u8>>,
    limit: u32,
}

/// The session's ordered event stream, handed to [`Driver::start`] / [`Driver::resume`].
/// Cloneable; every clone shares one sequence.
#[derive(Clone, Debug)]
pub struct Emitter {
    inner: Arc<EmitterInner>,
}

impl Emitter {
    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.inner.session_id
    }

    /// Emit one event.
    ///
    /// # Errors
    ///
    /// [`EmitError::Closed`] once the host is gone, [`EmitError::TooLarge`] for an event that
    /// would not fit a frame.
    pub async fn emit(&self, kind: EventKind, data: Value) -> Result<(), EmitError> {
        self.emit_at(kind, data, None).await
    }

    /// Emit one event the vendor recorded at `occurred_at` (RFC 3339, UTC).
    ///
    /// # Errors
    ///
    /// As [`Self::emit`].
    pub async fn emit_at(
        &self,
        kind: EventKind,
        data: Value,
        occurred_at: Option<String>,
    ) -> Result<(), EmitError> {
        let kind = match serde_json::to_value(kind) {
            Ok(Value::String(kind)) => kind,
            _ => return Err(EmitError::Closed),
        };
        let mut next = self.inner.next_seq.lock().await;
        let params = EventParams {
            session_id: self.inner.session_id.clone(),
            seq: *next,
            event: WireEvent {
                kind,
                data,
                occurred_at,
            },
        };
        let bytes = Message::Notification {
            method: method::EVENT.into(),
            params: serde_json::to_value(&params).map_err(|_| EmitError::Closed)?,
        }
        .encode();
        if bytes.len() as u64 > u64::from(self.inner.limit) {
            return Err(EmitError::TooLarge {
                len: bytes.len(),
                limit: self.inner.limit,
            });
        }
        self.inner
            .out
            .send(bytes)
            .await
            .map_err(|_| EmitError::Closed)?;
        *next += 1;
        Ok(())
    }

    async fn notify<T: Serialize>(&self, name: &str, params: &T) -> Result<(), EmitError> {
        let bytes = Message::Notification {
            method: name.to_owned(),
            params: serde_json::to_value(params).map_err(|_| EmitError::Closed)?,
        }
        .encode();
        if bytes.len() as u64 > u64::from(self.inner.limit) {
            return Err(EmitError::TooLarge {
                len: bytes.len(),
                limit: self.inner.limit,
            });
        }
        self.inner
            .out
            .send(bytes)
            .await
            .map_err(|_| EmitError::Closed)
    }

    /// Notify the host of updated dynamic session metadata (native session id, resume handle,
    /// per-request session-scoped approval ids).
    pub async fn emit_state(&self, mut state: SessionStateParams) -> Result<(), EmitError> {
        state.session_id = self.inner.session_id.clone();
        self.notify(method::STATE, &state).await
    }

    /// Notify the host of updated vendor slash commands.
    pub async fn emit_commands(&self, commands: Vec<Value>) -> Result<(), EmitError> {
        self.notify(
            method::COMMANDS,
            &SessionCommandsParams {
                session_id: self.inner.session_id.clone(),
                commands,
            },
        )
        .await
    }

    /// Notify the host of models harvested from the live session.
    pub async fn emit_models(
        &self,
        executable: String,
        models: Vec<Value>,
        harvest: Option<Value>,
    ) -> Result<(), EmitError> {
        self.notify(
            method::MODELS,
            &SessionModelsParams {
                session_id: self.inner.session_id.clone(),
                executable,
                models,
                harvest,
            },
        )
        .await
    }

    /// Notify the host that the underlying vendor OS child process has exited.
    pub async fn emit_vendor_exited(
        &self,
        ok: bool,
        error: Option<String>,
    ) -> Result<(), EmitError> {
        self.notify(
            method::VENDOR_EXITED,
            &SessionVendorExitedParams {
                session_id: self.inner.session_id.clone(),
                ok,
                error,
            },
        )
        .await
    }

    /// Notify the host that the session's event stream ended cleanly.
    pub async fn emit_ended(&self) -> Result<(), EmitError> {
        self.notify(
            method::ENDED,
            &SessionEndedParams {
                session_id: self.inner.session_id.clone(),
            },
        )
        .await
    }
}

/// The vendor logic of one provider worker. One process serves one session.
///
/// Optional operations default to a refusal, but the SDK never reaches those defaults for an
/// operation [`Driver::capabilities`] declares unsupported — it refuses with the declared reason
/// first. Declare a capability supported only when the method is overridden.
#[async_trait]
pub trait Driver: Send + Sync + 'static {
    /// This worker's name and version, reported in the handshake.
    fn worker(&self) -> Peer;

    /// The optional operations and whether this worker supports each.
    fn capabilities(&self) -> WorkerCapabilities;

    /// Resume-handle formats this worker can read, newest first. Empty: cannot resume.
    fn resume_formats(&self) -> Vec<String> {
        Vec::new()
    }

    /// Open the session. Keep `events`; it is the only way output reaches the host.
    async fn start(&self, params: StartParams, events: Emitter) -> Result<StartResult, RpcError>;

    /// Reopen a session from a handle whose format is in [`Driver::resume_formats`] (the SDK
    /// checks that before calling). Report the fate of `in_flight_turn` when given one; **never**
    /// resubmit it on your own.
    async fn resume(
        &self,
        params: ResumeParams,
        events: Emitter,
    ) -> Result<ResumeResult, RpcError> {
        let _ = (params, events);
        Err(RpcError::new(
            code::RESUME_FORMAT_UNSUPPORTED,
            "this provider worker cannot resume a session",
        ))
    }

    /// Accept a turn and return. Run the turn on a task; see the module docs.
    async fn send(&self, params: SendParams) -> Result<(), RpcError>;

    /// End the session. The process exits once the host closes stdin.
    async fn stop(&self) -> Result<(), RpcError>;

    async fn interrupt(&self) -> Result<InterruptResult, RpcError> {
        Err(RpcError::unsupported("interrupt", "not implemented"))
    }

    async fn respond_permission(&self, params: RespondPermissionParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported(
            "respondPermission",
            "not implemented",
        ))
    }

    async fn answer_question(&self, params: AnswerQuestionParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported("answerQuestion", "not implemented"))
    }

    async fn set_model(&self, params: SetModelParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported("setModel", "not implemented"))
    }

    async fn set_permission_mode(&self, params: SetPermissionModeParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported(
            "setPermissionMode",
            "not implemented",
        ))
    }

    async fn send_pngs(&self, params: SendPngsParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported("sendPngs", "not implemented"))
    }

    async fn set_approvals_bypassed(
        &self,
        params: SetApprovalsBypassedParams,
    ) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported(
            "setApprovalsBypassed",
            "not implemented",
        ))
    }

    async fn set_effort(&self, params: SetEffortParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported("setEffort", "not implemented"))
    }

    async fn steer(&self, params: SteerParams) -> Result<SteerResult, RpcError> {
        let _ = params;
        Err(RpcError::unsupported("steer", "not implemented"))
    }

    async fn unsteer(&self, params: UnsteerParams) -> Result<UnsteerResult, RpcError> {
        let _ = params;
        Err(RpcError::unsupported("unsteer", "not implemented"))
    }

    async fn compact(&self) -> Result<(), RpcError> {
        Err(RpcError::unsupported("compact", "not implemented"))
    }

    async fn read_quota(&self) -> Result<Value, RpcError> {
        Err(RpcError::unsupported("readQuota", "not implemented"))
    }

    async fn refresh_mcp(&self) -> Result<(), RpcError> {
        Err(RpcError::unsupported("refreshMcp", "not implemented"))
    }

    async fn stop_subagent(&self, params: StopSubagentParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported("stopSubagent", "not implemented"))
    }

    async fn stop_all_subagents(&self) -> Result<StopAllSubagentsResult, RpcError> {
        Err(RpcError::unsupported("stopAllSubagents", "not implemented"))
    }

    async fn background_subagent(&self, params: BackgroundSubagentParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported(
            "backgroundSubagent",
            "not implemented",
        ))
    }

    async fn send_subagent_input(&self, params: SendSubagentInputParams) -> Result<(), RpcError> {
        let _ = params;
        Err(RpcError::unsupported(
            "sendSubagentInput",
            "not implemented",
        ))
    }

    async fn probe(&self, params: ProbeParams) -> Result<ProbeResult, RpcError> {
        let _ = params;
        Ok(ProbeResult {
            available: true,
            reason: None,
            executable: None,
            executable_error: None,
        })
    }

    async fn refresh_models(&self, params: ProbeParams) -> Result<RefreshModelsResult, RpcError> {
        let _ = params;
        Ok(RefreshModelsResult {
            outcome: Value::String("unsupported".into()),
            executable: None,
            models: Vec::new(),
            harvest: None,
        })
    }
}

/// Knobs for [`serve_on`].
#[derive(Clone, Copy, Debug)]
pub struct ServeOptions {
    /// The largest frame this worker reads or writes.
    pub max_frame_bytes: u32,
}

impl Default for ServeOptions {
    fn default() -> Self {
        Self {
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
        }
    }
}

/// Serve the protocol on this process's stdin/stdout until the host closes stdin.
///
/// # Errors
///
/// An unreadable stdin (anything but a clean end of stream).
pub async fn serve<D: Driver>(driver: D) -> std::io::Result<()> {
    serve_on(
        Arc::new(driver),
        tokio::io::stdin(),
        tokio::io::stdout(),
        ServeOptions::default(),
    )
    .await
}

struct ServeState {
    initialized: Option<WorkerCapabilities>,
    session: Option<String>,
}

/// [`serve`] over any pair of streams.
///
/// # Errors
///
/// As [`serve`].
pub async fn serve_on<D, R, W>(
    driver: Arc<D>,
    mut reader: R,
    writer: W,
    options: ServeOptions,
) -> std::io::Result<()>
where
    D: Driver,
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let limit = crate::frame::clamp_limit(options.max_frame_bytes);
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(OUTBOUND_CAPACITY);
    // An `Emitter` the driver keeps holds a sender, so the channel never closes on its own; the
    // writer is told to finish instead, after flushing what is already queued.
    let (shutdown, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let writer_task = tokio::spawn(async move {
        let mut writer = writer;
        loop {
            let bytes = tokio::select! {
                biased;
                bytes = rx.recv() => match bytes {
                    Some(bytes) => bytes,
                    None => break,
                },
                _ = &mut shutdown_rx => {
                    rx.close();
                    while let Ok(bytes) = rx.try_recv() {
                        if write_frame(&mut writer, &bytes, limit).await.is_err() {
                            break;
                        }
                    }
                    break;
                }
            };
            if let Err(err) = write_frame(&mut writer, &bytes, limit).await {
                eprintln!("cadre-provider-sdk: could not write to the host: {err}");
                break;
            }
        }
    });
    let mut state = ServeState {
        initialized: None,
        session: None,
    };
    let result = loop {
        let frame = match read_frame(&mut reader, limit).await {
            Ok(Some(frame)) => frame,
            Ok(None) => break Ok(()),
            Err(crate::frame::FrameError::Io(err)) => break Err(err),
            Err(err) => {
                eprintln!("cadre-provider-sdk: {err}; closing");
                break Ok(());
            }
        };
        let message = match Message::decode(&frame) {
            Ok(message) => message,
            Err(why) => {
                // No id to answer; say so on stderr and keep the connection — the host decides.
                eprintln!("cadre-provider-sdk: ignored a malformed frame: {why}");
                continue;
            }
        };
        let Message::Request { id, method, params } = message else {
            // The host sends no notifications this version knows, and the worker makes no
            // requests, so a response is unexpected too. Neither is fatal.
            continue;
        };
        let refused_version = method == method::INITIALIZE && state.initialized.is_none();
        let outcome = handle(&driver, &mut state, &tx, limit, &method, params).await;
        let fatal = refused_version && outcome.is_err();
        let reply = Message::Response { id, outcome }.encode();
        if tx.send(reply).await.is_err() {
            break Ok(());
        }
        if fatal {
            break Ok(());
        }
    };
    drop(tx);
    let _ = shutdown.send(());
    let _ = writer_task.await;
    result
}

fn decode<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|err| RpcError::invalid_params(err.to_string()))
}

fn encode<T: Serialize>(value: &T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|err| RpcError::internal(err.to_string()))
}

fn gate(
    caps: &WorkerCapabilities,
    name: &str,
    pick: fn(&WorkerCapabilities) -> &crate::protocol::Capability,
) -> Result<(), RpcError> {
    match pick(caps).refusal() {
        None => Ok(()),
        Some(reason) => Err(RpcError::unsupported(name, reason)),
    }
}

fn check_session(state: &ServeState, session_id: &str) -> Result<(), RpcError> {
    match &state.session {
        None => Err(RpcError::new(
            code::SESSION_STATE,
            "no session has been started on this worker",
        )),
        Some(ours) if ours != session_id => Err(RpcError::new(
            code::SESSION_STATE,
            format!("this worker serves session {ours}, not {session_id}"),
        )),
        Some(_) => Ok(()),
    }
}

async fn handle<D: Driver>(
    driver: &Arc<D>,
    state: &mut ServeState,
    tx: &mpsc::Sender<Vec<u8>>,
    limit: u32,
    name: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let Some(caps) = state.initialized.clone() else {
        if name != method::INITIALIZE {
            return Err(RpcError::new(
                code::NOT_INITIALIZED,
                format!("{name} arrived before initialize"),
            ));
        }
        let init: InitializeParams = decode(params)?;
        if init.protocol_version != PROTOCOL_VERSION {
            return Err(RpcError::new(
                code::PROTOCOL_VERSION_UNSUPPORTED,
                format!(
                    "this worker speaks provider protocol version {PROTOCOL_VERSION}; the host \
                     asked for {}",
                    init.protocol_version
                ),
            )
            .with_data(serde_json::json!({ "supported": [PROTOCOL_VERSION] })));
        }
        let capabilities = driver.capabilities();
        let result = InitializeResult {
            protocol_version: PROTOCOL_VERSION,
            worker: driver.worker(),
            capabilities: capabilities.clone(),
            resume_formats: driver.resume_formats(),
        };
        state.initialized = Some(capabilities);
        return encode(&result);
    };
    let emitter_for = |session_id: &str| Emitter {
        inner: Arc::new(EmitterInner {
            session_id: session_id.to_owned(),
            next_seq: Mutex::new(0),
            out: tx.clone(),
            limit,
        }),
    };
    match name {
        method::INITIALIZE => Err(RpcError::new(
            code::SESSION_STATE,
            "initialize was already answered",
        )),
        method::START | method::RESUME if state.session.is_some() => Err(RpcError::new(
            code::SESSION_STATE,
            "this worker already serves a session",
        )),
        method::START => {
            let params: StartParams = decode(params)?;
            let session_id = params.session_id.clone();
            let emitter = emitter_for(&session_id);
            let result = driver.start(params, emitter).await?;
            state.session = Some(session_id);
            encode(&result)
        }
        method::RESUME => {
            let params: ResumeParams = decode(params)?;
            if !driver.resume_formats().contains(&params.resume.format) {
                return Err(RpcError::new(
                    code::RESUME_FORMAT_UNSUPPORTED,
                    format!(
                        "this worker cannot read resume format {:?}",
                        params.resume.format
                    ),
                ));
            }
            let session_id = params.start.session_id.clone();
            let emitter = emitter_for(&session_id);
            let result = driver.resume(params, emitter).await?;
            state.session = Some(session_id);
            encode(&result)
        }
        method::SEND => {
            let params: SendParams = decode(params)?;
            check_session(state, &params.session_id)?;
            let turn_id = params.turn_id.clone();
            driver.send(params).await?;
            encode(&crate::protocol::SendAck { turn_id })
        }
        method::STOP => {
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.stop().await?;
            Ok(Value::Null)
        }
        method::INTERRUPT => {
            gate(&caps, "interrupt", |c| &c.interrupt)?;
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            encode(&driver.interrupt().await?)
        }
        method::RESPOND_PERMISSION => {
            gate(&caps, "respondPermission", |c| &c.respond_permission)?;
            let params: RespondPermissionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.respond_permission(params).await?;
            Ok(Value::Null)
        }
        method::ANSWER_QUESTION => {
            gate(&caps, "answerQuestion", |c| &c.answer_question)?;
            let params: AnswerQuestionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.answer_question(params).await?;
            Ok(Value::Null)
        }
        method::SET_MODEL => {
            gate(&caps, "setModel", |c| &c.set_model)?;
            let params: SetModelParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.set_model(params).await?;
            Ok(Value::Null)
        }
        method::SET_PERMISSION_MODE => {
            gate(&caps, "setPermissionMode", |c| &c.set_permission_mode)?;
            let params: SetPermissionModeParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.set_permission_mode(params).await?;
            Ok(Value::Null)
        }
        method::SEND_PNGS => {
            gate(&caps, "sendPngs", |c| &c.send_pngs)?;
            let params: SendPngsParams = decode(params)?;
            check_session(state, &params.session_id)?;
            let turn_id = params.turn_id.clone();
            driver.send_pngs(params).await?;
            encode(&crate::protocol::SendAck { turn_id })
        }
        method::SET_APPROVALS_BYPASSED => {
            gate(&caps, "setApprovalsBypassed", |c| &c.set_approvals_bypassed)?;
            let params: SetApprovalsBypassedParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.set_approvals_bypassed(params).await?;
            Ok(Value::Null)
        }
        method::SET_EFFORT => {
            gate(&caps, "setEffort", |c| &c.set_effort)?;
            let params: SetEffortParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.set_effort(params).await?;
            Ok(Value::Null)
        }
        method::STEER => {
            gate(&caps, "steer", |c| &c.steer)?;
            let params: SteerParams = decode(params)?;
            check_session(state, &params.session_id)?;
            encode(&driver.steer(params).await?)
        }
        method::UNSTEER => {
            gate(&caps, "unsteer", |c| &c.unsteer)?;
            let params: UnsteerParams = decode(params)?;
            check_session(state, &params.session_id)?;
            encode(&driver.unsteer(params).await?)
        }
        method::COMPACT => {
            gate(&caps, "compact", |c| &c.compact)?;
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.compact().await?;
            Ok(Value::Null)
        }
        method::READ_QUOTA => {
            gate(&caps, "readQuota", |c| &c.read_quota)?;
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.read_quota().await
        }
        method::REFRESH_MCP => {
            gate(&caps, "refreshMcp", |c| &c.refresh_mcp)?;
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.refresh_mcp().await?;
            Ok(Value::Null)
        }
        method::STOP_SUBAGENT => {
            gate(&caps, "stopSubagent", |c| &c.stop_subagent)?;
            let params: StopSubagentParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.stop_subagent(params).await?;
            Ok(Value::Null)
        }
        method::STOP_ALL_SUBAGENTS => {
            gate(&caps, "stopAllSubagents", |c| &c.stop_all_subagents)?;
            let params: SessionParams = decode(params)?;
            check_session(state, &params.session_id)?;
            encode(&driver.stop_all_subagents().await?)
        }
        method::BACKGROUND_SUBAGENT => {
            gate(&caps, "backgroundSubagent", |c| &c.background_subagent)?;
            let params: BackgroundSubagentParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.background_subagent(params).await?;
            Ok(Value::Null)
        }
        method::SEND_SUBAGENT_INPUT => {
            gate(&caps, "sendSubagentInput", |c| &c.send_subagent_input)?;
            let params: SendSubagentInputParams = decode(params)?;
            check_session(state, &params.session_id)?;
            driver.send_subagent_input(params).await?;
            Ok(Value::Null)
        }
        method::PROBE => {
            let params: ProbeParams = decode(params)?;
            encode(&driver.probe(params).await?)
        }
        method::REFRESH_MODELS => {
            let params: ProbeParams = decode(params)?;
            encode(&driver.refresh_models(params).await?)
        }
        other => Err(RpcError::new(
            code::METHOD_NOT_FOUND,
            format!("unknown method {other}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Capability, SendAck};
    use tokio::io::duplex;

    struct Tiny {
        events: std::sync::Mutex<Option<Emitter>>,
    }

    #[async_trait]
    impl Driver for Tiny {
        fn worker(&self) -> Peer {
            Peer {
                name: "tiny".into(),
                version: "0".into(),
            }
        }
        fn capabilities(&self) -> WorkerCapabilities {
            WorkerCapabilities {
                interrupt: Capability::supported(),
                ..WorkerCapabilities::none("tiny cannot")
            }
        }
        async fn start(&self, _p: StartParams, events: Emitter) -> Result<StartResult, RpcError> {
            *self.events.lock().expect("lock") = Some(events);
            Ok(StartResult::default())
        }
        async fn send(&self, params: SendParams) -> Result<(), RpcError> {
            let events = self.events.lock().expect("lock").clone().expect("started");
            events
                .emit(
                    EventKind::AssistantText,
                    serde_json::json!({ "text": params.text }),
                )
                .await
                .map_err(|e| RpcError::internal(e.to_string()))
        }
        async fn stop(&self) -> Result<(), RpcError> {
            Ok(())
        }
    }

    async fn call(
        host: &mut tokio::io::DuplexStream,
        id: u64,
        method: &str,
        params: Value,
    ) -> Vec<Message> {
        let bytes = Message::Request {
            id,
            method: method.into(),
            params,
        }
        .encode();
        write_frame(host, &bytes, DEFAULT_MAX_FRAME_BYTES)
            .await
            .expect("write");
        let mut seen = Vec::new();
        loop {
            let frame = read_frame(host, DEFAULT_MAX_FRAME_BYTES)
                .await
                .expect("read")
                .expect("frame");
            let message = Message::decode(&frame).expect("decode");
            let done = matches!(&message, Message::Response { id: got, .. } if *got == id);
            seen.push(message);
            if done {
                return seen;
            }
        }
    }

    fn response(messages: &[Message]) -> Result<Value, RpcError> {
        match messages.last() {
            Some(Message::Response { outcome, .. }) => outcome.clone(),
            other => panic!("no response: {other:?}"),
        }
    }

    #[tokio::test]
    async fn the_sdk_gates_order_version_and_capabilities_for_the_driver() {
        let (mut host, worker) = duplex(1 << 16);
        let (read, write) = tokio::io::split(worker);
        let driver = Arc::new(Tiny {
            events: std::sync::Mutex::new(None),
        });
        let serving = tokio::spawn(serve_on(driver, read, write, ServeOptions::default()));

        // Nothing before initialize.
        let early = call(&mut host, 1, method::START, serde_json::json!({})).await;
        assert_eq!(
            response(&early).expect_err("refused").code,
            code::NOT_INITIALIZED
        );

        let init = call(
            &mut host,
            2,
            method::INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: PROTOCOL_VERSION,
                host: Peer {
                    name: "test".into(),
                    version: "0".into(),
                },
            })
            .expect("encode"),
        )
        .await;
        let init: InitializeResult =
            serde_json::from_value(response(&init).expect("ok")).expect("shape");
        assert_eq!(init.protocol_version, PROTOCOL_VERSION);

        // A send before start is a state refusal, not a driver call.
        let early = call(
            &mut host,
            3,
            method::SEND,
            serde_json::json!({ "sessionId": "s", "turnId": "t", "text": "x" }),
        )
        .await;
        assert_eq!(
            response(&early).expect_err("refused").code,
            code::SESSION_STATE
        );

        let started = call(
            &mut host,
            4,
            method::START,
            serde_json::json!({ "sessionId": "s", "cwd": "/" }),
        )
        .await;
        response(&started).expect("started");

        // The event precedes the ack on the wire, and the ack is an ack — not the output.
        let sent = call(
            &mut host,
            5,
            method::SEND,
            serde_json::json!({ "sessionId": "s", "turnId": "t1", "text": "hello" }),
        )
        .await;
        assert_eq!(sent.len(), 2, "{sent:?}");
        let Message::Notification { method: m, params } = &sent[0] else {
            panic!("{sent:?}")
        };
        assert_eq!(m, method::EVENT);
        let event: EventParams = serde_json::from_value(params.clone()).expect("event");
        assert_eq!(event.seq, 0);
        assert_eq!(event.event.kind, "assistant_text");
        let ack: SendAck = serde_json::from_value(response(&sent).expect("ack")).expect("ack");
        assert_eq!(ack.turn_id, "t1");

        // An unsupported capability is refused with the driver's reason, before the driver.
        let refused = call(
            &mut host,
            6,
            method::SET_MODEL,
            serde_json::json!({ "sessionId": "s", "model": "m" }),
        )
        .await;
        let err = response(&refused).expect_err("refused");
        assert_eq!(err.code, code::CAPABILITY_UNSUPPORTED);
        assert!(err.message.contains("tiny cannot"), "{err}");

        drop(host);
        serving.await.expect("join").expect("clean end");
    }

    #[tokio::test]
    async fn a_host_of_another_version_is_refused_and_the_worker_ends() {
        let (mut host, worker) = duplex(1 << 16);
        let (read, write) = tokio::io::split(worker);
        let driver = Arc::new(Tiny {
            events: std::sync::Mutex::new(None),
        });
        let serving = tokio::spawn(serve_on(driver, read, write, ServeOptions::default()));
        let init = call(
            &mut host,
            1,
            method::INITIALIZE,
            serde_json::json!({ "protocolVersion": 99, "host": { "name": "x", "version": "0" } }),
        )
        .await;
        let err = response(&init).expect_err("refused");
        assert_eq!(err.code, code::PROTOCOL_VERSION_UNSUPPORTED);
        serving.await.expect("join").expect("ended by itself");
    }
}
