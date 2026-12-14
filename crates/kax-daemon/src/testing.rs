//! Shipped test doubles — the port of `packages/adapter/src/testing/` and `liveness.testing.ts`.
//!
//! In `src/` rather than behind `#[cfg(test)]` for the reason the TypeScript ships them too: the
//! integration tests live in `tests/`, which compiles against the crate as an external consumer, and
//! a double that only exists under `cfg(test)` is invisible there.

use kax_protocol::lifecycle::InterruptOutcome;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kax_protocol::generated::{SessionOccupant, Vendor};

use crate::adapter::{
    AdapterAvailability, AdapterCapabilities, AgentAdapter, AgentError, AgentSession,
    ApprovalDecider, ApprovalScope, Decision, NormalizedEvent, SpawnOptions, StartedAgent,
};
use crate::liveness::{LivenessProbe, StopRefusal};
use crate::manager::{Cancel, SessionManager, Timers};

/// Run a send-queue flush directly, bypassing the two things that normally trigger one.
///
/// **The one hook here that is not a double**, and it exists for a race no command can reach: the
/// guard inside `flush_queue` refuses to deliver into a turn that started *after* the flush was
/// armed, and every public route to a flush either arms it from an idle session (`end_turn`) or
/// interrupts first (`session.queue.flush`). Without this the guard could only be reasoned about.
///
/// Not a production path and not called by one — `SessionManager` keeps `flush_queue` crate-private
/// precisely so that arming stays the daemon's decision.
pub async fn flush_queue_now(manager: &SessionManager, session_id: &str) {
    manager.flush_queue(session_id).await;
}

/// A queue an adapter pushes events into and the manager's pump drains.
///
/// `AsyncEventQueue` in the TypeScript. An unbounded channel rather than a bounded one, because
/// backpressure here would park the producer inside a test.
///
/// **Closing drops the *sender*, never the receiver.** The first version of this dropped the
/// receiver, which discarded every event already pushed and left an already-taken stream running
/// forever — so a scripted agent that "exited" emitted nothing and never ended, and two withdrawal
/// tests failed against correct manager code. Dropping the sender is what `queue.close()` means in
/// the TypeScript: the iterator drains what is buffered and *then* completes.
type QueueItem = Result<NormalizedEvent, AgentError>;
type QueueTx = Arc<Mutex<Option<tokio::sync::mpsc::UnboundedSender<QueueItem>>>>;
type QueueRx = Arc<Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<QueueItem>>>>;

#[derive(Clone)]
pub struct EventQueue {
    tx: QueueTx,
    rx: QueueRx,
    closed: tokio::sync::watch::Sender<bool>,
}

impl Default for EventQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl EventQueue {
    #[must_use]
    pub fn new() -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        Self {
            tx: Arc::new(Mutex::new(Some(tx))),
            rx: Arc::new(Mutex::new(Some(rx))),
            closed: tokio::sync::watch::channel(false).0,
        }
    }

    pub fn push(&self, event: NormalizedEvent) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(Ok(event));
        }
    }

    pub fn push_error(&self, message: &str) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(Err(AgentError::new(message)));
        }
    }

    /// A failure that carries a structured record, as a provider worker's does.
    pub fn push_error_with_data(&self, message: &str, data: serde_json::Value) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(Err(AgentError::with_data(message, data)));
        }
    }

    /// Closing the queue is what makes an agent "exit": once the buffered events are drained the
    /// pump's stream ends and the manager records the session as ended.
    pub fn close(&self) {
        self.tx.lock().unwrap().take();
        self.closed.send_replace(true);
    }

    /// The fake process's exit receipt. Only scripted agents use queue closure as process exit;
    /// production adapters must observe their independent native child reaper.
    pub async fn wait_for_exit(&self) -> Result<(), AgentError> {
        let mut closed = self.closed.subscribe();
        while !*closed.borrow_and_update() {
            closed
                .changed()
                .await
                .map_err(|_| AgentError::new("fake reaper lost"))?;
        }
        Ok(())
    }

    /// Take the stream half. Only the first caller gets it, which is the property the manager relies
    /// on — exactly one pump per registration.
    #[must_use = "only the first caller receives the registration's event stream"]
    pub fn take_stream(&self) -> crate::adapter::EventStream {
        let rx = self.rx.lock().unwrap().take();
        match rx {
            Some(rx) => Box::pin(tokio_stream_of(rx)),
            None => Box::pin(futures::stream::empty()),
        }
    }
}

fn tokio_stream_of(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<QueueItem>,
) -> impl futures::Stream<Item = QueueItem> + Send {
    futures::stream::poll_fn(move |cx| rx.poll_recv(cx))
}

/// A recorded decision, so a test can assert what actually reached the agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordedDecision {
    pub request_id: String,
    pub decision: Decision,
    pub scope: ApprovalScope,
    pub by: Option<ApprovalDecider>,
}

#[derive(Default)]
struct FakeState {
    sent: Vec<String>,
    /// Every `steer` as `(steer id, text)`, in order (#1443).
    steers: Vec<(String, String)>,
    /// Every `unsteer` id, in order.
    unsteers: Vec<String>,
    /// What `steer` answers; `None` is `Pending`, Claude's shape.
    steer_outcome: Option<kax_protocol::lifecycle::SteerOutcome>,
    /// Set once the agent has "read" a steer, so `unsteer` answers `false` as a real CLI does.
    unsteer_refused: bool,
    /// Set to make `unsteer` fail, as a wedged host does.
    unsteer_error: Option<String>,
    unsteer_gate: Option<Arc<tokio::sync::Notify>>,
    steer_error: Option<String>,
    decisions: Vec<RecordedDecision>,
    stops: usize,
    /// Every model this session was asked to switch to in place, in order. A T0 rebind's whole
    /// observable effect on the agent.
    models: Vec<String>,
    /// Every **vendor** permission mode this session was asked for, in order.
    ///
    /// Emptiness is the assertion as often as the contents are: `ask` and `bypass` are KAX's own
    /// gate and must reach no agent at all, so a test that switched them and found an entry here
    /// would have found the daemon handing tool permissions to the CLI.
    permission_modes: Vec<String>,
    /// Every `set_approvals_bypassed`, with how many vendor modes had been sent before it — so a
    /// test can assert the order the two are told in (#1417).
    approvals_bypassed: Vec<(bool, usize)>,
    /// Every reasoning effort this session was asked for, in order.
    efforts: Vec<String>,
    /// Set to make `set_effort` refuse, as a session that cannot change it does.
    effort_error: Option<String>,
    /// How many times this session was asked for its MCP roster again.
    mcp_refreshes: usize,
    /// Set after the session is running, which is the only shape this failure has in life: a
    /// `mcpServerStatus/list` that times out on a session that started perfectly well.
    refresh_mcp_error: Option<String>,
    interrupts: usize,
    /// Every call, in order: `interrupt` and `stop_all_subagents`, so a test can assert the
    /// session Stop stops the subagents *before* interrupting and the queue flush never does.
    stop_calls: Vec<&'static str>,
    /// When set, `stop_all_subagents` fails with this message.
    stop_subagents_error: Option<String>,
    /// `stop:<agent id>` and `background:<tool call id>`, in order.
    subagent_calls: Vec<String>,
    /// When set, `stop_subagent` and `background_subagent` fail with this message.
    subagent_error: Option<String>,
    interrupt_error: Option<String>,
    interrupt_already_idle: bool,
    interrupt_gate: Option<Arc<tokio::sync::Notify>>,
    /// Holds `set_effort` open after it is recorded, so a test can put an agent event inside the
    /// control round trip a delivery makes between its `user_message` and its `send`.
    effort_gate: Option<Arc<tokio::sync::Notify>>,
    context_gate: Option<Arc<tokio::sync::Notify>>,
    compactions: usize,
    /// Explicit stop failures and stalls let transactional teardown prove it never reports a
    /// successful stop from an unobserved adapter result.
    stop_error: Option<String>,
    stop_gate: Option<Arc<tokio::sync::Notify>>,
}

pub struct FakeSession {
    state: Mutex<FakeState>,
    queue: EventQueue,
    respond_error: Option<String>,
    /// A `send` that fails. The double for an adapter that refuses to deliver a message -- a PTY
    /// whose type-ahead queue is full, an SDK query that has already ended -- which is the whole of
    /// what issue #187's user could not see.
    send_error: Option<String>,
    stop_error: Option<String>,
    can_set_model: bool,
    /// Whether this session can be asked for its MCP roster again — `false` leaves the trait's own
    /// refusal in place, which is the claude case.
    /// Whether this session can steer a running turn (#1443).
    can_steer: bool,
    can_refresh_mcp: bool,
    /// The agent's own slash commands, and how many times it has advertised them.
    ///
    /// Shared with the handle a test keeps, so a case can advertise *after* the session is running
    /// — which is the only interesting timing, since that is what every real vendor does: claude
    /// answers its handshake milliseconds after the spawn, and an ACP agent whenever it likes.
    vendor_commands: Arc<AdvertisedCommands>,
    /// A `set_permission_mode` that fails — the double for a `claude` too old to know the control
    /// request, which the daemon has to report rather than leave a picker sitting on a mode the
    /// session is not in.
    permission_mode_error: Option<String>,
    /// A `set_approvals_bypassed(false)` that fails — a vendor that cannot leave its own bypass.
    approvals_bypassed_error: Mutex<Option<String>>,
    /// Decremented exactly once, on the first `stop`. See [`FakeAdapter::live_peak`].
    live: Arc<Mutex<LiveAgents>>,
    stopped: Mutex<bool>,
    /// A `respond_permission` that neither resolves nor rejects until the test says so — the window
    /// the decision-rollback tests hold open on purpose.
    stall: Option<Arc<StallGate>>,
    /// Behind a lock so a test can have the agent name its transcript *after* the spawn, as a
    /// Claude CLI does on its first `system/init`. See [`FakeSession::report_vendor_session_id`].
    vendor_session_id: Mutex<Option<String>>,
    session_scoped_approvals: bool,
    /// When set, the per-*request* answer wins over the per-session boolean: only ids with this
    /// prefix can honour `scope: "session"`. See `session_scoped_approvals_for`.
    session_scoped_request_prefix: Option<String>,
    keep_open: bool,
}

/// A permission response held until [`StallGate::reject`] is called.
#[derive(Default)]
pub struct StallGate {
    inner: Mutex<Option<tokio::sync::oneshot::Sender<String>>>,
    slot: Mutex<Option<tokio::sync::oneshot::Receiver<String>>>,
}

impl StallGate {
    #[must_use]
    pub fn new() -> Arc<Self> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        Arc::new(Self {
            inner: Mutex::new(Some(tx)),
            slot: Mutex::new(Some(rx)),
        })
    }

    /// Fail the decision that is waiting.
    pub fn reject(&self, why: &str) {
        if let Some(tx) = self.inner.lock().unwrap().take() {
            let _ = tx.send(why.to_string());
        }
    }
}

/// How many agents one adapter has running at once, and the high-water mark.
///
/// The direct statement of invariant I1: a rebind that ever has two live agents for one conversation
/// is two processes with the same `--session-id` writing one transcript in one cwd, and no assertion
/// on events can see that — only a count taken inside the adapter can.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LiveAgents {
    pub now: usize,
    pub peak: usize,
}

impl FakeSession {
    /// The agent names its transcript now — what a Claude CLI does on its first `system/init`,
    /// and what a Codex session does when its thread starts. The daemon reads it after the next
    /// event the session emits.
    pub fn report_vendor_session_id(&self, id: &str) {
        *self.vendor_session_id.lock().unwrap() = Some(id.to_string());
    }

    #[must_use]
    pub fn sent(&self) -> Vec<String> {
        self.state.lock().unwrap().sent.clone()
    }

    /// The models this session was switched to in place, oldest first.
    #[must_use]
    pub fn models(&self) -> Vec<String> {
        self.state.lock().unwrap().models.clone()
    }

    /// Every steer handed to this agent, as `(steer id, text)` (#1443).
    #[must_use]
    pub fn steers(&self) -> Vec<(String, String)> {
        self.state.lock().unwrap().steers.clone()
    }

    /// Every steer withdrawn from this agent, by id.
    #[must_use]
    pub fn unsteers(&self) -> Vec<String> {
        self.state.lock().unwrap().unsteers.clone()
    }

    /// What the next `steer` answers.
    pub fn set_steer_outcome(&self, outcome: kax_protocol::lifecycle::SteerOutcome) {
        self.state.lock().unwrap().steer_outcome = Some(outcome);
    }

    /// Delay one withdrawal response after recording its proven outcome.
    pub fn delay_next_unsteer(&self, gate: Arc<tokio::sync::Notify>) {
        self.state.lock().unwrap().unsteer_gate = Some(gate);
    }

    pub fn fail_steer(&self, message: &str) {
        self.state.lock().unwrap().steer_error = Some(message.into());
    }

    /// Make `unsteer` fail.
    pub fn fail_unsteer(&self, message: &str) {
        self.state.lock().unwrap().unsteer_error = Some(message.to_string());
    }

    /// Make `unsteer` answer `false`, as a CLI that already read the message does.
    pub fn refuse_unsteer(&self) {
        self.state.lock().unwrap().unsteer_refused = true;
    }

    pub fn efforts(&self) -> Vec<String> {
        self.state.lock().unwrap().efforts.clone()
    }

    pub fn fail_effort(&self, message: &str) {
        self.state.lock().unwrap().effort_error = Some(message.to_string());
    }

    pub fn allow_effort(&self) {
        self.state.lock().unwrap().effort_error = None;
    }

    pub fn fail_interrupt(&self, message: &str) {
        self.state.lock().unwrap().interrupt_error = Some(message.to_string());
    }

    pub fn already_idle_on_interrupt(&self) {
        self.state.lock().unwrap().interrupt_already_idle = true;
    }

    pub fn hold_interrupt(&self, gate: Arc<tokio::sync::Notify>) {
        self.state.lock().unwrap().interrupt_gate = Some(gate);
    }

    /// Hold every later `set_effort` until `gate` is notified. The effort is recorded first, so
    /// [`Self::efforts`] says when the call is in flight.
    pub fn hold_effort(&self, gate: Arc<tokio::sync::Notify>) {
        self.state.lock().unwrap().effort_gate = Some(gate);
    }

    pub fn hold_context(&self, gate: Arc<tokio::sync::Notify>) {
        self.state.lock().unwrap().context_gate = Some(gate);
    }

    #[must_use]
    pub fn compactions(&self) -> usize {
        self.state.lock().unwrap().compactions
    }

    pub fn fail_stop(&self, message: &str) {
        self.state.lock().unwrap().stop_error = Some(message.to_owned());
    }

    pub fn hold_stop(&self, gate: Arc<tokio::sync::Notify>) {
        self.state.lock().unwrap().stop_gate = Some(gate);
    }

    /// The per-agent calls made on this session: `stop:<agent id>`, `background:<tool call id>`.
    #[must_use]
    pub fn subagent_calls(&self) -> Vec<String> {
        self.state.lock().unwrap().subagent_calls.clone()
    }

    /// Make `stop_subagent` and `background_subagent` fail, as a vendor that refuses would.
    pub fn fail_subagent_calls(&self, message: &str) {
        self.state.lock().unwrap().subagent_error = Some(message.to_string());
    }

    /// Make `stop_all_subagents` fail, as a CLI that stopped answering would.
    pub fn fail_stop_subagents(&self, message: &str) {
        self.state.lock().unwrap().stop_subagents_error = Some(message.to_string());
    }

    /// The order `stop_all_subagents` and `interrupt` were called in.
    #[must_use]
    pub fn stop_calls(&self) -> Vec<&'static str> {
        self.state.lock().unwrap().stop_calls.clone()
    }

    #[must_use]
    pub fn interrupts(&self) -> usize {
        self.state.lock().unwrap().interrupts
    }

    /// How many times this session was asked for its MCP roster again.
    ///
    /// Zero is as much the assertion as any other number: a refusal that still reached the agent
    /// would be a re-query KAX performed and then reported as impossible.
    #[must_use]
    pub fn mcp_refreshes(&self) -> usize {
        self.state.lock().unwrap().mcp_refreshes
    }

    /// Make the next re-query fail *after* being counted — a vendor that was asked and could not
    /// answer, which is a different report from a vendor that cannot be asked.
    pub fn fail_refresh_mcp(&self, message: &str) {
        self.state.lock().unwrap().refresh_mcp_error = Some(message.to_string());
    }

    #[must_use]
    pub fn decisions(&self) -> Vec<RecordedDecision> {
        self.state.lock().unwrap().decisions.clone()
    }

    #[must_use]
    pub fn stops(&self) -> usize {
        self.state.lock().unwrap().stops
    }

    /// Every **vendor** permission mode this session was asked for, in order.
    ///
    /// Emptiness is as much the assertion as the contents: `ask` and `bypass` are KAX's own gate
    /// and must reach no agent at all, so a test that switched them and found an entry here would
    /// have found the daemon handing tool permissions to the CLI.
    #[must_use]
    pub fn permission_modes(&self) -> Vec<String> {
        self.state.lock().unwrap().permission_modes.clone()
    }

    /// Make `set_approvals_bypassed(false)` refuse with `message`, or accept again with `None` -- a
    /// driver that can leave its bypass only between turns, as Codex can (#1417).
    pub fn refuse_leaving_bypass(&self, message: Option<&str>) {
        *self.approvals_bypassed_error.lock().unwrap() = message.map(str::to_owned);
    }

    /// Every no-approval switch this session was told about, and how many vendor modes preceded
    /// each. See `AgentSession::set_approvals_bypassed`.
    #[must_use]
    pub fn approvals_bypassed(&self) -> Vec<(bool, usize)> {
        self.state.lock().unwrap().approvals_bypassed.clone()
    }

    /// This session's event queue, so a test can make the agent talk **after** a command returned.
    ///
    /// `FakeAdapterOptions::scripted` covers events that exist before `start` returns, which is
    /// every event that precedes the first assertion. It cannot express "and then the agent said
    /// something", and an ordering question — does a settle land after the output that caused it —
    /// is only answerable by pushing one event at a chosen moment. Cloned rather than borrowed
    /// because [`EventQueue`] is a pair of `Arc`s and a caller usually wants to keep it.
    #[must_use]
    pub fn queue(&self) -> EventQueue {
        self.queue.clone()
    }
}

#[async_trait::async_trait]
impl AgentSession for FakeSession {
    fn can_compact(&self) -> bool {
        self.state.lock().unwrap().context_gate.is_some()
    }

    fn can_read_quota(&self) -> bool {
        self.can_compact()
    }

    async fn compact(&self) -> Result<(), AgentError> {
        self.compact_authorized(&|| true).await
    }

    async fn compact_authorized(
        &self,
        authorized: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<(), AgentError> {
        let gate = self.state.lock().unwrap().context_gate.clone();
        let Some(gate) = gate else {
            return Err(AgentError::new("unsupported compaction"));
        };
        gate.notified().await;
        if !authorized() {
            return Err(AgentError::new("context operation is no longer authorized"));
        }
        self.state.lock().unwrap().compactions += 1;
        Ok(())
    }

    async fn read_quota(&self) -> Result<kax_protocol::generated::ProviderQuota, AgentError> {
        let gate = self.state.lock().unwrap().context_gate.clone();
        let Some(gate) = gate else {
            return Err(AgentError::new("unsupported quota"));
        };
        gate.notified().await;
        Ok(kax_protocol::generated::ProviderQuota {
            available: true,
            measured_at: "2026-11-09T00:00:00Z".into(),
            windows: Vec::new(),
        })
    }

    async fn send(&self, text: &str) -> Result<(), AgentError> {
        if let Some(message) = &self.send_error {
            return Err(AgentError::new(message.clone()));
        }
        self.state.lock().unwrap().sent.push(text.to_string());
        Ok(())
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        decision: Decision,
        scope: ApprovalScope,
        by: Option<ApprovalDecider>,
    ) -> Result<(), AgentError> {
        if let Some(stall) = &self.stall {
            let rx = stall.slot.lock().unwrap().take();
            if let Some(rx) = rx {
                let why = rx
                    .await
                    .unwrap_or_else(|_| "stalled agent dropped".to_string());
                return Err(AgentError::new(why));
            }
            return Err(AgentError::new("stalled agent already answered"));
        }
        self.state.lock().unwrap().decisions.push(RecordedDecision {
            request_id: request_id.to_string(),
            decision,
            scope,
            by,
        });
        match &self.respond_error {
            Some(message) => Err(AgentError::new(message.clone())),
            None => Ok(()),
        }
    }

    async fn wait_for_exit(&self) -> Result<(), AgentError> {
        self.queue.wait_for_exit().await
    }

    async fn stop(&self) -> Result<(), AgentError> {
        let (state_error, gate) = {
            let mut state = self.state.lock().unwrap();
            state.stops += 1;
            (state.stop_error.clone(), state.stop_gate.clone())
        };
        if let Some(gate) = gate {
            gate.notified().await;
        }
        if let Some(error) = self.stop_error.as_ref().or(state_error.as_ref()) {
            return Err(AgentError::new(error.clone()));
        }
        // Idempotent against the live count: `stop` is called twice on some paths (a rebind that
        // loses the generation race stops the agent `stop_all` already stopped), and a second
        // decrement would make the count read as fewer live agents than there ever were — which is
        // the direction that hides an I1 violation rather than reporting one.
        let mut stopped = self.stopped.lock().unwrap();
        if !*stopped {
            *stopped = true;
            self.live.lock().unwrap().now -= 1;
        }
        drop(stopped);
        self.queue.close();
        Ok(())
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.vendor_session_id.lock().unwrap().clone()
    }

    fn session_scoped_approvals(&self) -> bool {
        self.session_scoped_approvals
    }

    /// Standing in for the real per-request rule: only a request whose id carries this prefix
    /// offered a way to say "allow and remember". An ACP agent's answer has exactly this shape —
    /// it depends on the option set *that* request carried — and there was no way to exercise it
    /// from the daemon's side before, which is how the daemon's pre-check came to short-circuit
    /// every ACP session-scoped approval.
    fn session_scoped_approvals_for(&self, request_id: &str) -> bool {
        match &self.session_scoped_request_prefix {
            Some(prefix) => request_id.starts_with(prefix.as_str()),
            None => self.session_scoped_approvals,
        }
    }

    fn can_set_model(&self) -> bool {
        self.can_set_model
    }

    /// Overridden **only** when a test asked for a session that can be re-queried, so the default
    /// case exercises the trait's own refusal rather than a copy of it living here.
    ///
    /// The count is taken before the configured failure, because "the agent was asked and the ask
    /// failed" and "the agent was never asked" are the two outcomes a caller has to tell apart.
    async fn refresh_mcp(&self) -> Result<(), AgentError> {
        if !self.can_refresh_mcp {
            return Err(AgentError::new(
                "this agent reports its MCP servers once and cannot be asked again; restart it to \
                 reconnect them",
            ));
        }
        let mut state = self.state.lock().unwrap();
        state.mcp_refreshes += 1;
        match state.refresh_mcp_error.clone() {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(()),
        }
    }

    fn vendor_commands_snapshot(&self) -> (Vec<kax_protocol::generated::SlashCommand>, u64) {
        self.vendor_commands.snapshot()
    }

    fn vendor_commands_revision(&self) -> u64 {
        self.vendor_commands.revision()
    }

    async fn set_model(&self, model: &str) -> Result<(), AgentError> {
        if !self.can_set_model {
            return Err(AgentError::new("agent cannot change model in place"));
        }
        self.state.lock().unwrap().models.push(model.to_string());
        Ok(())
    }

    fn can_steer(&self) -> bool {
        self.can_steer
    }

    /// Recorded, then answered with the configured outcome (`Pending` by default — Claude's shape,
    /// where the agent reads it later and the test pushes the delivery itself).
    async fn steer(
        &self,
        steer_id: &str,
        text: &str,
    ) -> Result<kax_protocol::lifecycle::SteerOutcome, AgentError> {
        let mut state = self.state.lock().unwrap();
        state.steers.push((steer_id.to_string(), text.to_string()));
        if let Some(error) = &state.steer_error {
            return Err(AgentError::new(error));
        }
        Ok(state
            .steer_outcome
            .unwrap_or(kax_protocol::lifecycle::SteerOutcome::Pending))
    }

    async fn unsteer(&self, steer_id: &str) -> Result<bool, AgentError> {
        let (gate, result) = {
            let mut state = self.state.lock().unwrap();
            state.unsteers.push(steer_id.to_string());
            let result = state.unsteer_error.clone().map_or_else(
                || Ok(!state.unsteer_refused),
                |message| Err(AgentError::new(message)),
            );
            (state.unsteer_gate.take(), result)
        };
        if let Some(gate) = gate {
            gate.notified().await;
        }
        result
    }

    async fn set_effort(&self, effort: &str) -> Result<(), AgentError> {
        let (error, gate) = {
            let mut state = self.state.lock().unwrap();
            state.efforts.push(effort.to_string());
            (state.effort_error.clone(), state.effort_gate.clone())
        };
        if let Some(gate) = gate {
            gate.notified().await;
        }
        match error {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(()),
        }
    }

    /// Recorded rather than merely accepted, because the assertion the daemon's tests need is
    /// *which* vendor mode was sent and *whether one was sent at all* -- `ask` and `bypass` must
    /// reach no agent, and leaving `plan` has to send `default` rather than nothing.
    async fn set_permission_mode(&self, mode: &str) -> Result<(), AgentError> {
        if let Some(message) = self.permission_mode_error.clone() {
            return Err(AgentError::new(message));
        }
        self.state
            .lock()
            .unwrap()
            .permission_modes
            .push(mode.to_string());
        Ok(())
    }

    async fn set_approvals_bypassed(&self, bypassed: bool) -> Result<(), AgentError> {
        if !bypassed {
            if let Some(message) = self.approvals_bypassed_error.lock().unwrap().clone() {
                return Err(AgentError::new(message));
            }
        }
        let mut state = self.state.lock().unwrap();
        let sent = state.permission_modes.len();
        state.approvals_bypassed.push((bypassed, sent));
        Ok(())
    }

    async fn stop_all_subagents(&self) -> Result<usize, AgentError> {
        let mut state = self.state.lock().unwrap();
        state.stop_calls.push("stop_all_subagents");
        if let Some(message) = state.stop_subagents_error.clone() {
            return Err(AgentError::new(message));
        }
        Ok(0)
    }

    async fn stop_subagent(&self, agent_id: &str) -> Result<(), AgentError> {
        let mut state = self.state.lock().unwrap();
        state.subagent_calls.push(format!("stop:{agent_id}"));
        match state.subagent_error.clone() {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(()),
        }
    }

    async fn background_subagent(&self, tool_call_id: &str) -> Result<(), AgentError> {
        let mut state = self.state.lock().unwrap();
        state
            .subagent_calls
            .push(format!("background:{tool_call_id}"));
        match state.subagent_error.clone() {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(()),
        }
    }

    async fn send_subagent_input(&self, agent_id: &str, text: &str) -> Result<(), AgentError> {
        let mut state = self.state.lock().unwrap();
        state
            .subagent_calls
            .push(format!("input:{agent_id}:{text}"));
        match state.subagent_error.clone() {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(()),
        }
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AgentError> {
        let (error, gate, idle) = {
            let mut state = self.state.lock().unwrap();
            state.interrupts += 1;
            state.stop_calls.push("interrupt");
            (
                state.interrupt_error.clone(),
                state.interrupt_gate.clone(),
                state.interrupt_already_idle,
            )
        };
        if let Some(gate) = gate {
            gate.notified().await;
        }
        match error {
            Some(message) => Err(AgentError::new(message)),
            None => Ok(if idle {
                InterruptOutcome::AlreadyIdle
            } else {
                InterruptOutcome::Confirmed
            }),
        }
    }
}

/// What a fake agent says its own slash commands are, and how often it has said it.
///
/// A local twin of `kax_adapter::commands::VendorCommands`, and the duplication is the layering
/// working rather than failing: `kax-daemon` does not depend on `kax-adapter` — the two
/// `AgentSession` traits are bridged in `kaxd` precisely so the daemon can be tested without an
/// adapter crate in scope. Fifteen lines in a test double is the price of that, and a cheaper one
/// than the dependency.
#[derive(Debug, Default)]
struct AdvertisedCommands {
    commands: Mutex<Vec<kax_protocol::generated::SlashCommand>>,
    revision: std::sync::atomic::AtomicU64,
}

impl AdvertisedCommands {
    fn set(&self, commands: Vec<kax_protocol::generated::SlashCommand>) {
        // Under the lock, as the production memo does, so a snapshot cannot see one without the
        // other.
        let mut held = self.commands.lock().unwrap();
        *held = commands;
        self.revision
            .fetch_add(1, std::sync::atomic::Ordering::Release);
    }

    /// The pair, read together — the property the production memo exists to guarantee.
    fn snapshot(&self) -> (Vec<kax_protocol::generated::SlashCommand>, u64) {
        let held = self.commands.lock().unwrap();
        (
            held.clone(),
            self.revision.load(std::sync::atomic::Ordering::Acquire),
        )
    }

    fn revision(&self) -> u64 {
        self.revision.load(std::sync::atomic::Ordering::Acquire)
    }
}

/// Options mirroring `FakeAdapterOptions`.
#[derive(Clone, Default)]
pub struct FakeAdapterOptions {
    pub id: String,
    pub vendor: Option<Vendor>,
    pub mode: Option<kax_protocol::generated::SessionMode>,
    /// Events pushed into the queue before `start` returns.
    pub scripted: Vec<NormalizedEvent>,
    /// Leave the stream open after the scripted events. Without it the agent looks like a CLI that
    /// exited, and the daemon withdraws a departed agent's questions.
    pub keep_open: bool,
    pub session_scoped_approvals: bool,
    /// Answer the capability **per request**: only ids with this prefix can honour
    /// `scope: "session"`. `None` keeps the per-session boolean above, which is what every agent
    /// but an ACP one has.
    pub session_scoped_request_prefix: Option<String>,
    pub respond_permission_error: Option<String>,
    /// Every `send` on a session this adapter starts fails with this message.
    pub send_error: Option<String>,
    /// A native stop refusal, used to prove callers cannot checkpoint a still-running process.
    pub stop_error: Option<String>,
    pub vendor_session_id: Option<String>,
    pub probe: Option<AdapterAvailability>,
    pub start_error: Option<String>,
    pub stall: Option<Arc<StallGate>>,
    /// Whether the sessions this adapter starts can change model in place — the T0/T1 difference.
    /// Defaults to `false`, matching [`crate::adapter::AgentSession::can_set_model`]: a double that
    /// claimed a capability by default would let a T0 test pass against an adapter that has none.
    pub can_set_model: bool,
    /// Whether the sessions this adapter starts can be asked for their MCP roster again — the codex
    /// capability. Defaults to `false`, matching the trait, so a double never claims it by accident.
    pub can_refresh_mcp: bool,
    /// Whether the sessions this adapter starts can steer a running turn (#1443). `false` by
    /// default, matching the trait, so a double never claims it by accident.
    pub can_steer: bool,
    /// Every `set_permission_mode` on a session this adapter starts fails with this message —
    /// a `claude` build that does not know the control request.
    pub permission_mode_error: Option<String>,
    /// Every `set_approvals_bypassed(false)` on a session this adapter starts fails with this.
    pub approvals_bypassed_error: Option<String>,
    /// What [`crate::adapter::AgentAdapter::models`] answers with.
    ///
    /// **Behind a lock so a test can fill it after registration**, which is the shape of the real
    /// thing rather than a convenience: a driver's list is harvested from a session's own handshake,
    /// so a registry that has been built but never used knows nothing, and the interesting assertion
    /// is that the same registry starts advertising once a session has run. A plain `Vec` here could
    /// only express one of those two states per test.
    ///
    /// Empty by default, matching the trait: an adapter with nothing harvested says nothing.
    pub models: Arc<Mutex<Vec<kax_protocol::generated::MachineModel>>>,

    /// What became of the last harvest, settable after registration for the same reason
    /// [`Self::models`] is: an outcome appears when an attempt happens, not when the registry is
    /// built. `None` by default, matching the trait — a fake that harvests nothing has attempted
    /// nothing, which is a different state from having attempted and failed.
    pub harvest: Arc<Mutex<Option<kax_protocol::generated::MachineModelHarvest>>>,
}

pub struct FakeAdapter {
    options: FakeAdapterOptions,
    /// Overrides `options.start_error` once set. The TypeScript reassigns `adapter.start` mid-test
    /// to make one restart fail; a `Mutex` is the Rust spelling of the same manoeuvre, and it is
    /// what the "reports the conversation as errored when the new binding will not start" case is
    /// made of.
    start_error: Mutex<Option<String>>,
    live: Arc<Mutex<LiveAgents>>,
    sessions: Mutex<Vec<Arc<FakeSession>>>,
    /// Every `start` call's options, in order.
    ///
    /// `sessions` already counts the starts; this records what they were *asked for*. The
    /// difference matters for exactly one class of test — a gate that must refuse before the
    /// adapter runs, and must otherwise pass the caller's arguments through untouched. Counting
    /// sessions proves the first half; only the arguments prove the second, and a fence tested
    /// only by its refusals is a fence that could be refusing everything.
    starts: Mutex<Vec<SpawnOptions>>,
    /// The list the **next** session this adapter starts begins with — normally empty, because a
    /// real agent has not answered yet when its session registers.
    ///
    /// Each session then gets its **own** memo, which is what production does: claude builds one
    /// per `start`, and an ACP session one per connection. Sharing a single memo across sessions
    /// was the first shape here, and an independent review was right that it could hide a defect —
    /// a rebind's replacement would have inherited the old agent's revision instead of starting
    /// fresh, so a test could pass over a daemon that never re-advertised.
    seed_commands: Mutex<Vec<kax_protocol::generated::SlashCommand>>,
}

impl FakeAdapter {
    #[must_use]
    pub fn new(options: FakeAdapterOptions) -> Arc<Self> {
        Arc::new(Self {
            start_error: Mutex::new(options.start_error.clone()),
            options,
            live: Arc::new(Mutex::new(LiveAgents::default())),
            sessions: Mutex::new(Vec::new()),
            starts: Mutex::new(Vec::new()),
            seed_commands: Mutex::new(Vec::new()),
        })
    }

    /// Say what this agent's own slash commands are, as a vendor does once it has decided.
    ///
    /// Writes to the **latest session's own** memo, so it lands where a real agent's answer lands.
    /// Deliberately *not* a spawn option: an advertisement already in place when the session
    /// registered would let the daemon pass by advertising once at registration, which is exactly
    /// the behaviour that leaves a real composer offering KAX's commands alone.
    pub fn advertise_commands(&self, names: &[&str]) {
        let commands: Vec<kax_protocol::generated::SlashCommand> = names
            .iter()
            .map(|name| kax_protocol::generated::SlashCommand {
                name: (*name).to_string(),
                source: kax_protocol::generated::SlashCommandSource::Vendor,
                description: Some(format!("the vendor's {name}")),
                argument_hint: None,
                refusal: None,
                plugin: None,
            })
            .collect();
        match self.last_session() {
            Some(session) => session.vendor_commands.set(commands),
            // Before any session exists this is the *seed* — what the next one starts holding,
            // which is how a test reaches the "the agent answered before the daemon registered it"
            // case that `Session::commands_revision` is seeded for.
            None => *self.seed_commands.lock().unwrap() = commands,
        }
    }

    /// Make the next `start` fail — or, with `None`, succeed again.
    pub fn set_start_error(&self, message: Option<&str>) {
        *self.start_error.lock().unwrap() = message.map(str::to_string);
    }

    /// How many agents this adapter has running now, and how many it ever had at once.
    #[must_use]
    pub fn live_agents(&self) -> LiveAgents {
        *self.live.lock().unwrap()
    }

    /// Every session this adapter started, oldest first.
    #[must_use]
    pub fn sessions(&self) -> Vec<Arc<FakeSession>> {
        self.sessions.lock().unwrap().clone()
    }

    /// The options every `start` was called with, oldest first. See [`FakeAdapter::starts`].
    #[must_use]
    pub fn starts(&self) -> Vec<SpawnOptions> {
        self.starts.lock().unwrap().clone()
    }

    /// The most recently started session, which is the one a single-spawn test means.
    #[must_use]
    pub fn last_session(&self) -> Option<Arc<FakeSession>> {
        self.sessions.lock().unwrap().last().cloned()
    }

    #[must_use]
    pub fn decisions(&self) -> Vec<RecordedDecision> {
        self.last_session()
            .map(|s| s.decisions())
            .unwrap_or_default()
    }
}

#[async_trait::async_trait]
impl AgentAdapter for FakeAdapter {
    fn id(&self) -> &str {
        &self.options.id
    }

    fn vendor(&self) -> Vendor {
        self.options.vendor.unwrap_or(Vendor::Claude)
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            interactive_approvals: true,
            mode: self.options.mode,
        }
    }

    fn probe(&self) -> Option<AdapterAvailability> {
        self.options.probe.clone()
    }

    fn models(&self) -> Vec<kax_protocol::generated::MachineModel> {
        self.options
            .models
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn harvest(&self) -> Option<kax_protocol::generated::MachineModelHarvest> {
        self.options
            .harvest
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn can_set_model(&self) -> bool {
        self.options.can_set_model
    }

    async fn start(&self, opts: SpawnOptions) -> Result<StartedAgent, AgentError> {
        // Recorded before the configured failure, so a test can tell "was never asked" from
        // "was asked and refused" — which is the distinction a spawn gate is made of.
        self.starts.lock().unwrap().push(opts);
        let start_error = self.start_error.lock().unwrap().clone();
        if let Some(message) = start_error {
            return Err(AgentError::new(message));
        }
        {
            let mut live = self.live.lock().unwrap();
            live.now += 1;
            live.peak = live.peak.max(live.now);
        }
        let queue = EventQueue::new();
        for event in &self.options.scripted {
            queue.push(event.clone());
        }
        if !self.options.keep_open {
            queue.close();
        }
        let session = Arc::new(FakeSession {
            state: Mutex::new(FakeState::default()),
            queue: queue.clone(),
            respond_error: self.options.respond_permission_error.clone(),
            send_error: self.options.send_error.clone(),
            stop_error: self.options.stop_error.clone(),
            stall: self.options.stall.clone(),
            vendor_session_id: Mutex::new(self.options.vendor_session_id.clone()),
            session_scoped_approvals: self.options.session_scoped_approvals,
            session_scoped_request_prefix: self.options.session_scoped_request_prefix.clone(),
            keep_open: self.options.keep_open,
            can_set_model: self.options.can_set_model,
            can_refresh_mcp: self.options.can_refresh_mcp,
            can_steer: self.options.can_steer,
            // Its **own** memo, as every real session has. Seeded only when a test said so before
            // the session existed; otherwise empty, which is what a real agent has not yet answered.
            vendor_commands: {
                let memo = AdvertisedCommands::default();
                let seed = self.seed_commands.lock().unwrap().clone();
                if !seed.is_empty() {
                    memo.set(seed);
                }
                Arc::new(memo)
            },
            permission_mode_error: self.options.permission_mode_error.clone(),
            approvals_bypassed_error: Mutex::new(self.options.approvals_bypassed_error.clone()),
            live: Arc::clone(&self.live),
            stopped: Mutex::new(false),
        });
        let _ = session.keep_open;
        self.sessions.lock().unwrap().push(Arc::clone(&session));
        Ok(StartedAgent {
            session,
            events: queue.take_stream(),
        })
    }
}

/// A hand-driven scheduler.
///
/// Each timer fires **at most once**, and `fire()` only fires the ones that already existed when it
/// was called. Both properties model `setTimeout`, and both matter: an escalation callback schedules
/// a further timer (the channel deadline), so a harness that re-fired or cascaded would collapse the
/// grace period *and* the channel deadline into the same instant, and every escalation test would
/// then see its channel time out instead of answering.
#[derive(Default)]
pub struct ManualTimers {
    timers: Mutex<Vec<ManualTimer>>,
}

struct ManualTimer {
    cb: Option<Box<dyn FnOnce() + Send>>,
    canceled: Arc<Mutex<bool>>,
    delay: Duration,
}

impl ManualTimers {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Fire every timer that exists now and has neither fired nor been cancelled.
    pub fn fire(&self) {
        let ready: Vec<Box<dyn FnOnce() + Send>> = {
            let mut timers = self.timers.lock().unwrap();
            let mut ready = Vec::new();
            for timer in timers.iter_mut() {
                if *timer.canceled.lock().unwrap() {
                    continue;
                }
                if let Some(cb) = timer.cb.take() {
                    ready.push(cb);
                }
            }
            ready
        };
        for cb in ready {
            cb();
        }
    }

    /// How many timers are armed (neither fired nor cancelled).
    #[must_use]
    pub fn armed(&self) -> usize {
        self.timers
            .lock()
            .unwrap()
            .iter()
            .filter(|t| t.cb.is_some() && !*t.canceled.lock().unwrap())
            .count()
    }

    /// The delays that were requested, in order. Lets a test assert *which* deadline was armed.
    #[must_use]
    pub fn delays(&self) -> Vec<Duration> {
        self.timers
            .lock()
            .unwrap()
            .iter()
            .map(|t| t.delay)
            .collect()
    }
}

impl Timers for ManualTimers {
    fn schedule(&self, delay: Duration, cb: Box<dyn FnOnce() + Send>) -> Cancel {
        let canceled = Arc::new(Mutex::new(false));
        self.timers.lock().unwrap().push(ManualTimer {
            cb: Some(cb),
            canceled: Arc::clone(&canceled),
            delay,
        });
        Arc::new(move || {
            *canceled.lock().unwrap() = true;
        })
    }
}

/// Ids handed out in order, then `extra-N`. `seqIds` in the TypeScript.
#[must_use]
pub fn seq_ids(ids: &[&str]) -> Arc<dyn Fn() -> String + Send + Sync> {
    let queue = Mutex::new(
        ids.iter()
            .map(|s| (*s).to_string())
            .collect::<VecDeque<_>>(),
    );
    let counter = Mutex::new(0usize);
    Arc::new(move || {
        let mut n = counter.lock().unwrap();
        *n += 1;
        queue
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| format!("extra-{n}"))
    })
}

/// A liveness probe that answers the same thing about everything.
///
/// Tests that want a conversation to read `occupied` have to *say so*, because the daemon's default
/// is `dead` — no signal means nothing was seen running it. Before this existed, a test could get
/// `occupied` by accident (by omitting a probe), which is precisely the accident that made the old
/// model's read-only-forever behaviour look intentional.
pub struct FixedProbe {
    occupant: Option<SessionOccupant>,
    stop_refusal: Option<StopRefusal>,
    stopped: Mutex<Vec<SessionOccupant>>,
    kills: Mutex<Vec<bool>>,
    /// While set, `stop` waits for a permit before answering - a stop that is still in flight.
    hold: Option<Arc<tokio::sync::Semaphore>>,
}

impl FixedProbe {
    #[must_use]
    pub fn reporting(occupant: Option<SessionOccupant>) -> Arc<Self> {
        Self::build(occupant, None, None)
    }

    /// Refuses every stop, killed or not, the way a refusal a forced stop would repeat does.
    #[must_use]
    pub fn refusing(occupant: Option<SessionOccupant>, refusal: &str) -> Arc<Self> {
        Self::build(occupant, Some(StopRefusal::fixed(refusal)), None)
    }

    /// Refuses a graceful stop as forceable and **succeeds** when asked to kill - Windows, where
    /// the graceful request can never be delivered.
    #[must_use]
    pub fn refusing_gracefully(occupant: Option<SessionOccupant>, refusal: &str) -> Arc<Self> {
        Self::build(occupant, Some(StopRefusal::forceable(refusal)), None)
    }

    /// Every stop waits on `hold` for a permit before answering as [`Self::reporting`] would.
    #[must_use]
    pub fn holding(
        occupant: Option<SessionOccupant>,
        hold: Arc<tokio::sync::Semaphore>,
    ) -> Arc<Self> {
        Self::build(occupant, None, Some(hold))
    }

    fn build(
        occupant: Option<SessionOccupant>,
        stop_refusal: Option<StopRefusal>,
        hold: Option<Arc<tokio::sync::Semaphore>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            occupant,
            stop_refusal,
            stopped: Mutex::new(Vec::new()),
            kills: Mutex::new(Vec::new()),
            hold,
        })
    }

    #[must_use]
    pub fn stopped(&self) -> Vec<SessionOccupant> {
        self.stopped.lock().unwrap().clone()
    }

    /// The `kill` flag of every stop asked for, in order.
    #[must_use]
    pub fn kills(&self) -> Vec<bool> {
        self.kills.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl LivenessProbe for FixedProbe {
    fn occupant_of(&self, _vendor: Vendor, _native_id: &str) -> Option<SessionOccupant> {
        self.occupant.clone()
    }

    async fn refresh(&self) -> bool {
        false
    }

    async fn stop(
        &self,
        _vendor: Vendor,
        _native_id: &str,
        occupant: SessionOccupant,
        kill: bool,
    ) -> Option<StopRefusal> {
        self.stopped.lock().unwrap().push(occupant);
        self.kills.lock().unwrap().push(kill);
        if let Some(hold) = &self.hold {
            hold.acquire().await.expect("hold closed").forget();
        }
        match &self.stop_refusal {
            Some(refusal) if refusal.forceable && kill => None,
            other => other.clone(),
        }
    }
}

/// A probe whose answer can be changed between refreshes — the alive→dead and occupied→dead
/// transitions, which the old model could not express at all.
#[derive(Default)]
pub struct MutableProbe {
    current: Mutex<Option<SessionOccupant>>,
    refreshes: Mutex<usize>,
}

impl MutableProbe {
    #[must_use]
    pub fn new(initial: Option<SessionOccupant>) -> Arc<Self> {
        Arc::new(Self {
            current: Mutex::new(initial),
            refreshes: Mutex::new(0),
        })
    }

    pub fn set(&self, next: Option<SessionOccupant>) {
        *self.current.lock().unwrap() = next;
    }

    #[must_use]
    pub fn refreshes(&self) -> usize {
        *self.refreshes.lock().unwrap()
    }
}

#[async_trait::async_trait]
impl LivenessProbe for MutableProbe {
    fn occupant_of(&self, _vendor: Vendor, _native_id: &str) -> Option<SessionOccupant> {
        self.current.lock().unwrap().clone()
    }

    async fn refresh(&self) -> bool {
        *self.refreshes.lock().unwrap() += 1;
        true
    }

    async fn stop(
        &self,
        _vendor: Vendor,
        _native_id: &str,
        _occupant: SessionOccupant,
        _kill: bool,
    ) -> Option<StopRefusal> {
        None
    }
}
