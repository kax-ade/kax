//! The line-oriented session driver — a port of `packages/cli/src/session-client.ts`.
//!
//! `cadre spawn` and `cadre attach` are both this function with a different `start`. It owns the
//! four things the design calls "real client-side work": the hello/spawn (or attach) handshake,
//! the event stream's rendering, the permission prompt's *two-way* interaction with the input
//! stream, and the turn lease's acquire/release pair.
//!
//! # Where the concurrency moved, and why the behaviour did not
//!
//! In the TypeScript this is one JavaScript thread: `client.onEvent(...)` runs synchronously
//! inside the transport's own dispatch, and the `for await (const line of input)` loop interleaves
//! with it only at `await` points. Nothing is shared under a lock because nothing can run at once.
//!
//! In Rust the event handler runs on the transport's read task while the input loop runs on the
//! caller's, so the state they share — the session id, the message counter, the parked permission
//! answer, the pre-spawn buffer — is behind one [`Mutex`]. One mutex rather than several, because
//! the invariants that matter span fields: "buffer a line **or** send it" reads `session_id` and
//! writes `buffered`, and two locks would let a `spawned` event land between them and lose the
//! line into a buffer nobody flushes again.
//!
//! # Approval prompts are a FIFO
//!
//! Vendors can request several approvals concurrently. Keep each id with its rendered prompt,
//! display only the front, and advance after a decision or withdrawal. Replacing one parked id
//! loses the older requests and can forward approval answers as ordinary agent input.
//!
//! # Schema looseness this preserves
//!
//! Per `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md`:
//!
//! - **`event.data` is `z.unknown()`** and is read with JavaScript's coercions, never as a typed
//!   struct. `String(d.requestId ?? "")` renders a number as its decimal form and an object as
//!   `[object Object]`; `d.phase === "spawned"` is strict equality, so a numeric `phase` never
//!   matches. Both go through [`crate::verbs::session_format`]'s helpers, which are the single
//!   copy of those rules.
//! - **`EventKind` stays closed.** An unknown kind fails the frame's decode and is silently
//!   dropped at the transport boundary, exactly as it is in the TypeScript.
//! - **`Turn.holder` is `.nullable()`, not `.optional()`** — required, may be `null`. The
//!   generated `Option<Viewer>` has no `#[serde(default)]`, so an *absent* holder still refuses.
//!
//! # What issue #181 added, and where it departs from the TypeScript
//!
//! The TypeScript spawns and then waits for a `status: spawned` broadcast. Over a relay that
//! broadcast goes to the room `session:<id>`, which this client is not in and cannot join without
//! the id the broadcast carries — so a `--machine` spawn heard nothing, and every line typed into
//! it was discarded by the relay without an ack or a log.
//!
//! Three things close that, and all three are additions rather than changes to the local path:
//!
//! 1. **The spawn carries a `requestId`.** The daemon echoes it on the `created` lifecycle and on a
//!    pre-session refusal, which is what tells this run which of a machine's concurrent spawns is
//!    its own. See [`Session::spawn_request_id`].
//! 2. **Adoption may be followed by an attach**, when the transport says a session's events do not
//!    reach an unattached client ([`SessionTransport::session_events_require_attach`]). A loopback
//!    daemon says no and keeps exactly today's behaviour. See [`Session::adopt`].
//! 3. **A spawn that produces no session is an error**, by refusal, by deadline, or by the input
//!    ending. It used to be `Ok(())`, which is how a terminal exited 0 having delivered nothing.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, PermissionDecision,
    PermissionDecisionDecision, PermissionDecisionScope, SessionAttach, SessionInput,
    SessionLifecycleChange, SessionSpawn, SpawnArgs, TurnAcquire, TurnRelease, Vendor,
};
use cadre_transport::session_transport::{SessionTransport, TransportCloseInfo, TransportMode};
use cadre_transport::ClientError;
use tokio::sync::mpsc::UnboundedReceiver;

use super::session_format::{
    approval_text, field, format_event, or_chain, or_else, or_empty, strictly_equals,
};

/// How long a `--machine` spawn waits for its session before giving up (issue #181).
///
/// Only the relay path arms it, and only until the session is adopted. The bound exists because
/// every way that path can fail is silent: a machine whose uplink is not connected has its frame
/// dropped by the relay into an empty room, and a client whose key grants will not open has its
/// command dropped before it reaches the socket. Neither produces an error to wait for, so the
/// alternative to a deadline is a terminal that accepts input forever and delivers none of it —
/// which is the bug rather than a fix for it.
///
/// Generous on purpose: the daemon emits `session.lifecycle { created }` as soon as the adapter's
/// `start` returns, which is a process launch and two relay hops, not a model round trip. A minute
/// is far past any of that and still short enough to be an answer rather than a hang.
const SPAWN_DEADLINE: Duration = Duration::from_secs(60);

/// How long an attach waits for the key that lets it send anything at all.
///
/// Much shorter than [`SPAWN_DEADLINE`], and the difference is the point: that one waits on a process
/// launch and two relay hops, while this waits on a grant the machine published *before* this run
/// started, fetched over REST as the connection opens. If it is coming it is already on its way.
///
/// It exists because the alternative is silence. A session-scoped frame sealed under no key is
/// dropped by the sender, so an attach to a session whose machine is no longer serving it never
/// reaches the wire — and the machine therefore never gets to answer `unknown session`. Measured
/// against a real relay: `cadre attach` on such a session wrote nothing to either stream and exited
/// **0**. See `a_refusal_about_a_session_the_machine_lacks_still_reaches_the_asker` in
/// `cadre-forwarder`, which records why the refusal cannot arrive.
const ATTACH_KEY_DEADLINE: Duration = Duration::from_secs(10);

/// `--permissions allow|deny|prompt`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionPolicy {
    Allow,
    Deny,
    Prompt,
}

/// Why a run ended badly.
///
/// Wider than [`ClientError`] because a spawn can fail without the transport failing at all: the
/// socket is up, the commands went out, and no session ever came back. Before issue #181 that case
/// had nowhere to go and the run returned `Ok(())` — exit 0 — having buffered everything the user
/// typed and thrown it away at the end.
#[derive(Debug)]
pub enum RunSessionError {
    /// The transport refused, timed out, or would not connect.
    Transport(ClientError),
    /// The spawn produced no session. Already a sentence addressed to the user.
    Spawn(String),
    /// The attach could not be made. Separate from [`Self::Spawn`] because a caller can tell the
    /// variants apart even where `Display` cannot, and filing an attach's failure under `Spawn` puts
    /// a wrong answer in front of whoever matches on it next. (Raised by an independent review.)
    Attach(String),
    /// The connection went away **on its own** after it opened — the daemon hung up (a refused
    /// loopback token closes the socket without a word), or the relay ended it for good. Issue
    /// #799: before this the run never listened for a close, so a daemon that refused the token
    /// left `cadre spawn` waiting forever on a socket that could no longer answer.
    ///
    /// `info` is what the transport reported; `message` is the whole sentence for the user,
    /// rendered once where the transport's mode (and so the right hint) is known.
    Closed {
        info: TransportCloseInfo,
        message: String,
    },
    /// The listener on the daemon's port could not prove it is the daemon, so the loopback token
    /// was not sent (#995 §1).
    Identity(cadre_transport::IdentityError),
}

impl std::fmt::Display for RunSessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(err) => write!(f, "{err}"),
            Self::Identity(err) => write!(f, "{err}"),
            Self::Spawn(message) | Self::Attach(message) | Self::Closed { message, .. } => {
                write!(f, "{message}")
            }
        }
    }
}

impl std::error::Error for RunSessionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(err) => Some(err),
            Self::Identity(err) => Some(err),
            Self::Spawn(_) | Self::Attach(_) | Self::Closed { .. } => None,
        }
    }
}

impl From<ClientError> for RunSessionError {
    fn from(err: ClientError) -> Self {
        Self::Transport(err)
    }
}

/// What this run is starting: a new session, or an existing one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunSessionStart {
    /// `model` and `endpoint` are the **binding's** (design §2), not adapter passthrough.
    Spawn {
        vendor: Vendor,
        cwd: String,
        adapter_id: Option<String>,
        model: Option<String>,
        endpoint: Option<String>,
    },
    Attach {
        session_id: String,
    },
}

/// One line of output. `Arc<dyn Fn>` rather than a generic, because the same sink is captured by
/// the event handler (which must be `Send + Sync + 'static`) and called from the input loop.
pub type LineSink = Arc<dyn Fn(&str) + Send + Sync>;

pub struct RunSessionOptions {
    pub client: Arc<dyn SessionTransport>,
    pub start: RunSessionStart,
    pub permissions: PermissionPolicy,
    pub user_id: String,
    pub name: String,
    /// The loopback capability token for `client.hello` (#746), with what is needed to check the
    /// listener before it is sent (#995 §1). `Some` only for a direct dial of this machine's
    /// daemon; a relay transport has its identity stamped by the relay.
    pub loopback: Option<crate::probe::LoopbackDial>,
    pub lock: bool,
    pub stdout: LineSink,
    pub stderr: LineSink,
    /// The user's lines. Dropping every sender is `AsyncEventQueue.close()` — the loop ends and
    /// the `finally` runs, which is what releases the turn.
    pub input: UnboundedReceiver<String>,
}

#[derive(Default)]
struct State {
    session_id: Option<String>,
    counter: u64,
    buffered: Vec<String>,
    /// Pending (request id, rendered prompt) pairs; `y/N` always answers the displayed front.
    awaiting: VecDeque<(String, String)>,
    /// An external retirement can leave an already typed `y` in stdin. Require the next id,
    /// including when the replacement request arrives after an interval with an empty queue.
    approval_changed: bool,
    turn_acquired: bool,
    /// A refusal the daemon stamped with **this run's** spawn `requestId`, before any session
    /// existed. Read by [`drive`]'s loop, which ends the run with it.
    spawn_refusal: Option<String>,
    /// Whether this daemon has been *seen* echoing a spawn's `requestId` on a `created` lifecycle
    /// — anybody's, not necessarily this run's.
    ///
    /// It is what retires the `status: spawned` fallback. Every daemon event is a broadcast, and a
    /// `spawned` carries no correlation at all, so a run that adopted the first one it saw would
    /// adopt a *colleague's* session whenever theirs started first. Once the daemon has shown that
    /// it stamps the field, the stamped lifecycle is the only honest answer and the fallback is
    /// wrong rather than merely redundant. `run_wrapper` makes the same call in as many words: "a
    /// `created` that names someone else's request is positively not ours, so it must not fall
    /// through to the heuristic". (Raised by an independent review.)
    daemon_correlates: bool,
    /// Set when the transport reported that the connection went away on its own (#799). Once set,
    /// nothing this run sends can arrive and nothing it waits for can come, so every wait below
    /// treats it as an answer.
    closed: Option<TransportCloseInfo>,
}

/// Everything both tasks share.
struct Session {
    client: Arc<dyn SessionTransport>,
    permissions: PermissionPolicy,
    user_id: String,
    lock: bool,
    spawning: bool,
    /// The `requestId` this run's `session.spawn` carries, and the only thing that identifies its
    /// answer. `Some` exactly when [`Self::spawning`].
    ///
    /// Every daemon event is a broadcast, so "the next `created` lifecycle" is not this run's
    /// session — it is *a* session, possibly a colleague's, spawned on the same machine in the same
    /// second. The daemon echoes this id on the `created` lifecycle
    /// (`SessionManager::spawn` → `emit_lifecycle`) and on a pre-session refusal
    /// (`State::emit_error`), which turns both inferences into equality checks.
    spawn_request_id: Option<String>,
    /// Whether adopting a session must be followed by a `session.attach` — see
    /// [`SessionTransport::session_events_require_attach`] and issue #181.
    attach_on_adopt: bool,
    /// Whether this run's `client.hello` carried a loopback token. Read only by the sentence a
    /// silent close ends with, because the likely cause differs: no token means this CLI found no
    /// `daemon.lock` for the URL it dialled, a token means the lock belongs to some other daemon.
    token_sent: bool,
    /// Woken when the run has an answer it cannot wait for: a correlated spawn refusal, or the
    /// connection closing under it.
    failed: tokio::sync::Notify,
    /// Woken when the spawn has an answer of *either* kind — the session was adopted, or it was
    /// refused. Separate from [`Self::failed`] rather than folded into it, because the two are read
    /// in opposite situations and one of them must not imply the other: `failed` ends the input loop
    /// and adoption must never do that, while this is awaited only *after* input has ended, where a
    /// refusal and an adoption are equally an answer to stop waiting on.
    settled: tokio::sync::Notify,
    stdout: LineSink,
    stderr: LineSink,
    state: Mutex<State>,
}

impl Session {
    /// `if (!sessionId) return;` — falsy, which for a string means "absent **or** empty".
    ///
    /// Spelled out rather than written as `Option::is_some`, because `Option<String>` and
    /// JavaScript truthiness disagree on exactly one value and it is reachable: `SessionId` is
    /// `z.string().min(1)` on the wire, but `start.sessionId` comes from argv. `cadre attach ""`
    /// is refused earlier by the usage check, so this is belt and braces — but a port that
    /// silently sent `session.input` for an empty id would be sending a command the TypeScript
    /// never sends.
    fn ready(state: &State) -> Option<String> {
        state.session_id.clone().filter(|id| !id.is_empty())
    }

    /// [`Self::ready`], asked from outside the lock. Used by [`drive`]'s deadline, which must not
    /// hold the state lock across an await.
    fn adopted(&self) -> bool {
        Self::ready(&self.state.lock().expect("session state")).is_some()
    }

    /// `acquireTurn` — at most once, and only for a run that is playing for the lease.
    fn acquire_turn(&self, state: &mut State) {
        if !self.lock || state.turn_acquired {
            return;
        }
        let Some(session_id) = Self::ready(state) else {
            return;
        };
        self.client.send(&ClientCommand::TurnAcquire(TurnAcquire {
            session_id,
            r#type: TurnAcquire::TYPE.to_string(),
        }));
        state.turn_acquired = true;
    }

    /// `sendInput` — `clientMsgId` is `${userId}-${counter++}`, per run, from zero.
    fn send_input(&self, state: &mut State, text: &str) {
        let Some(session_id) = Self::ready(state) else {
            return;
        };
        let client_msg_id = format!("{}-{}", self.user_id, state.counter);
        state.counter += 1;
        self.client.send(&ClientCommand::SessionInput(SessionInput {
            client_msg_id,
            session_id,
            text: text.to_string(),
            r#type: SessionInput::TYPE.to_string(),
            user_id: self.user_id.clone(),
            mentions: vec![],
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        }));
    }

    /// This run's session has just been identified. **Idempotent, and first wins.**
    ///
    /// Reached from two events, because two of them can be the first thing that names the session:
    /// the `status: spawned` a daemon broadcasts to every connection, and the correlated
    /// `session.lifecycle { created }` that is the *only* one a relay-mode spawn ever sees. Which
    /// arrives first is a property of the transport, not of this function, so it takes neither on
    /// trust: a second adoption is dropped rather than re-flushing a buffer or re-taking a lease.
    ///
    /// # The order of the three sends is the fix for issue #181
    ///
    /// `session.attach` goes **first**. Over the relay it is what joins the room `session:<id>`,
    /// and the relay forwards a session-scoped frame only from a client that is in that room —
    /// so the `turn.acquire` and the flushed input below would otherwise be dropped by
    /// `onUserFrame` with no ack and no log, which is the whole of this bug. Sending the attach
    /// first also opens `RelayTransportClient`'s join gate (issue #183, PR #186), which holds
    /// everything that follows until the join settles and then flushes it in order. Nothing here
    /// has to know that; it only has to send the attach before it sends anything else.
    fn adopt(&self, session_id: &str) {
        let mut state = self.state.lock().expect("session state");
        if Self::ready(&state).is_some() {
            return;
        }
        state.session_id = Some(session_id.to_string());
        if self.attach_on_adopt {
            self.client
                .send(&ClientCommand::SessionAttach(SessionAttach {
                    // **Zero, not `last_seq + 1`.** Nothing seq-numbered has reached this run yet: the
                    // only event it has seen is the lifecycle, which carries no `seq` and is not in the
                    // session's replay buffer at all (`Session::buffered` holds `session.event`s). So
                    // zero is the one value that neither skips the session's opening events nor
                    // re-delivers anything already rendered — and it is what `cadre attach` sends for
                    // the same reason.
                    from_seq: 0,
                    session_id: session_id.to_string(),
                    r#type: SessionAttach::TYPE.to_string(),
                }));
        }
        self.acquire_turn(&mut state);
        // `for (const line of buffered) sendInput(line); buffered.length = 0;`
        let buffered = std::mem::take(&mut state.buffered);
        for line in &buffered {
            self.send_input(&mut state, line);
        }
        // After the flush, never before it: a run waiting past its closed pipe wakes on this and
        // then returns, so a notification sent while the buffer was still full would race the very
        // delivery it is announcing.
        self.settled.notify_one();
    }

    /// The transport's connection went away on its own. First report wins; both waits are woken,
    /// because the run may be in the input loop (`failed`) or past a closed pipe (`settled`).
    fn on_closed(&self, info: &TransportCloseInfo) {
        {
            let mut state = self.state.lock().expect("session state");
            if state.closed.is_some() {
                return;
            }
            state.closed = Some(info.clone());
        }
        self.failed.notify_one();
        self.settled.notify_one();
    }

    /// The error a closed connection ends the run with. `None` while the connection is up.
    fn closed_error(&self) -> Option<RunSessionError> {
        let state = self.state.lock().expect("session state");
        let info = state.closed.clone()?;
        let adopted = Self::ready(&state).is_some();
        let unsent = if adopted { 0 } else { state.buffered.len() };
        drop(state);
        // The token hint only for the close that looks like a refusal: a direct connection, closed
        // with no status before anything was adopted. A session that was running proves the token
        // was accepted, and a close that carries a code has said something else.
        let refusal_shaped = self.client.transport_info().mode == TransportMode::Direct
            && !adopted
            && matches!(info.code, None | Some(1005));
        let hint = refusal_shaped.then_some(if self.token_sent {
            TokenHint::Refused
        } else {
            TokenHint::NoneFound
        });
        Some(closed_error(info, hint, unsent))
    }

    /// `respond` — always `scope: "once"`. A CLI answering for a session it may share must not
    /// widen a decision to every later call.
    fn respond(&self, state: &State, request_id: &str, decision: PermissionDecisionDecision) {
        let Some(session_id) = Self::ready(state) else {
            return;
        };
        self.client
            .send(&ClientCommand::PermissionDecision(PermissionDecision {
                decision,
                request_id: request_id.to_string(),
                scope: PermissionDecisionScope::Once,
                session_id,
                r#type: PermissionDecision::TYPE.to_string(),
                user_id: self.user_id.clone(),
            }));
    }

    /// Called under the same lock that changes the front, before stdin can answer it.
    fn show_permission(&self, state: &State) {
        if let Some((id, prompt)) = state.awaiting.front() {
            let answer = if state.approval_changed {
                format!(
                    "y {}",
                    approval_text(&serde_json::to_string(id).expect("string JSON"))
                )
            } else {
                "y".to_string()
            };
            (self.stderr)(&format!("{prompt} — approve? [{answer}/N]"));
        }
    }

    fn retire_permission(state: &mut State, request_id: &str) -> bool {
        if let Some(index) = state.awaiting.iter().position(|(id, _)| id == request_id) {
            state.awaiting.remove(index);
            if index == 0 {
                state.approval_changed = true;
                return true;
            }
        }
        false
    }

    /// The `onEvent` body, verbatim in order.
    fn on_event(&self, event: &DaemonEvent) {
        if let DaemonEvent::Turn(turn) = event {
            // Only for a run that actually takes part in the token. A session started without
            // `--lock` never acquires it, so every acquire and idle-expiry by *other* people
            // produced a line about a lock this run is not playing for.
            if self.lock {
                match turn.holder.as_ref() {
                    Some(holder) => (self.stderr)(&format!("🔑 held by {}", holder.name)),
                    None => (self.stderr)("🔑 keyboard free"),
                }
            }
            return;
        }
        if let DaemonEvent::SessionLifecycle(lifecycle) = event {
            // **The only event a relay-mode spawn ever receives**, and it arrives because the
            // machine's uplink posts it back to whoever sent the spawn (issue #181). The equality
            // is what keeps two concurrent spawns apart; an unstamped lifecycle, or one stamped
            // with somebody else's id, is positively not this run's answer.
            if let Some(mine) = self.spawn_request_id.as_deref() {
                if lifecycle.change == SessionLifecycleChange::Created {
                    if lifecycle.request_id.is_some() {
                        // Recorded whoever it names — see [`State::daemon_correlates`].
                        self.state.lock().expect("session state").daemon_correlates = true;
                    }
                    if lifecycle.request_id.as_deref() == Some(mine) {
                        self.adopt(&lifecycle.session_id);
                    }
                }
            }
            return;
        }
        let DaemonEvent::SessionEvent(session_event) = event else {
            return;
        };
        let kind = session_event.event.kind;
        let d = session_event.event.data.as_ref();

        if self.spawning
            && kind == EventKind::Status
            && strictly_equals(field(d, "phase"), "spawned")
        {
            // The compatibility path, and **only** while the daemon has shown no sign of
            // correlating. A `spawned` names no request, so on a daemon that does stamp them this
            // branch is a coin toss between this run's session and a colleague's — see
            // [`State::daemon_correlates`]. On one that stamps nothing it is the whole mechanism,
            // and it is what a pre-#181 daemon still gets.
            if !self.state.lock().expect("session state").daemon_correlates {
                self.adopt(&session_event.session_id);
            }
            return;
        }
        match Self::ready(&self.state.lock().expect("session state")) {
            Some(id) if id != session_event.session_id => return,
            None if matches!(
                kind,
                EventKind::PermissionRequest
                    | EventKind::PermissionWithdrawn
                    | EventKind::ApprovalResolved
            ) =>
            {
                return
            }
            _ => {}
        }
        if kind == EventKind::PermissionRequest {
            let request_id = or_empty(field(d, "requestId"));
            match self.permissions {
                PermissionPolicy::Allow => {
                    let state = self.state.lock().expect("session state");
                    self.respond(&state, &request_id, PermissionDecisionDecision::Allow);
                }
                PermissionPolicy::Deny => {
                    let state = self.state.lock().expect("session state");
                    self.respond(&state, &request_id, PermissionDecisionDecision::Deny);
                }
                PermissionPolicy::Prompt => {
                    let mut state = self.state.lock().expect("session state");
                    if !state.awaiting.iter().any(|(id, _)| id == &request_id) {
                        let prompt = format_event(session_event);
                        state.awaiting.push_back((request_id, prompt));
                        if state.awaiting.len() == 1 {
                            self.show_permission(&state);
                        }
                    }
                }
            }
            return;
        }
        if kind == EventKind::PermissionWithdrawn {
            let request_id = or_empty(field(d, "requestId"));
            let mut state = self.state.lock().expect("session state");
            let changed = Self::retire_permission(&mut state, &request_id);
            // Said out loud, because the alternative is a prompt that silently stops meaning
            // anything: a user who has been staring at `? Bash — approve? [y/N]` for ten minutes
            // needs to be told the question was taken away, not left to discover it by answering.
            (self.stderr)(&format!(
                "↩ {} withdrawn: {}",
                approval_text(&request_id),
                approval_text(&or_else(field(d, "reason"), "it can no longer be answered"))
            ));
            if changed {
                self.show_permission(&state);
            }
            return;
        }
        if kind == EventKind::ApprovalResolved {
            let mut state = self.state.lock().expect("session state");
            let changed = Self::retire_permission(&mut state, &or_empty(field(d, "requestId")));
            // Somebody else's decision is news; this run's own is not.
            if !changed && strictly_equals(field(d, "userId"), &self.user_id) {
                return;
            }
            let verb = if strictly_equals(field(d, "decision"), "allow") {
                "approved"
            } else {
                "denied"
            };
            // A local decider's name is only what its connection claimed (#893).
            let suffix = if strictly_equals(field(d, "origin"), "local") {
                " (local, unverified)"
            } else {
                ""
            };
            (self.stdout)(&format!(
                "{}{suffix} {verb} {}",
                approval_text(&or_chain(field(d, "name"), field(d, "userId"), "?")),
                approval_text(&or_empty(field(d, "requestId")))
            ));
            if changed {
                self.show_permission(&state);
            }
            return;
        }
        if kind == EventKind::Error {
            (self.stderr)(&format_event(session_event));
            // A refusal stamped with **this run's** spawn id, arriving before any session existed:
            // no adapter for the vendor, a reserved flag in the passthrough, a cwd the daemon would
            // not have. `SessionManager::emit_error` consumes the spawn correlation for exactly this
            // case, and it names a session id the caller has never heard of — so without the id
            // there is nothing to attribute it to and the run would wait out its whole deadline for
            // an answer that had already arrived.
            //
            // Only before adoption. Once this run has a session, an `error` on it is ordinary
            // session traffic and is rendered above like any other.
            let mine = self.spawn_request_id.as_deref();
            let stamped = session_event.request_id.as_deref();
            if mine.is_some() && stamped == mine {
                let mut state = self.state.lock().expect("session state");
                if Self::ready(&state).is_none() && state.spawn_refusal.is_none() {
                    state.spawn_refusal =
                        Some(or_else(field(d, "message"), "the spawn was refused"));
                    drop(state);
                    self.failed.notify_one();
                    self.settled.notify_one();
                }
            }
        } else {
            (self.stdout)(&format_event(session_event));
        }
    }
}

/// Drive one session until its input ends.
///
/// # Errors
///
/// [`RunSessionError::Transport`] when [`SessionTransport::connect`] fails — the TypeScript's
/// `runSession` rejects with whatever `connect()` threw and `cli.ts` prints it as
/// `error: <message>`. [`RunSessionError::Spawn`] / [`RunSessionError::Attach`] when the spawn or
/// attach produced no session, and [`RunSessionError::Closed`] when the connection went away under
/// the run (#799). The cleanup in the `finally` runs on every path, which is what the "unsubscribes
/// even when connect() rejects" test pins.
pub async fn run_session(options: RunSessionOptions) -> Result<(), RunSessionError> {
    let RunSessionOptions {
        client,
        start,
        permissions,
        user_id,
        name,
        loopback,
        lock,
        stdout,
        stderr,
        mut input,
    } = options;

    let spawning = matches!(start, RunSessionStart::Spawn { .. });
    let session = Arc::new(Session {
        // Asked of the transport once, before anything is sent, because the answer decides what
        // adoption does and adoption runs on the transport's own read task.
        attach_on_adopt: spawning && client.session_events_require_attach(),
        client: Arc::clone(&client),
        permissions,
        user_id: user_id.clone(),
        lock,
        spawning,
        spawn_request_id: spawning.then(mint_request_id),
        token_sent: loopback.is_some(),
        failed: tokio::sync::Notify::new(),
        settled: tokio::sync::Notify::new(),
        stdout,
        stderr,
        state: Mutex::new(State {
            session_id: match &start {
                RunSessionStart::Attach { session_id } => Some(session_id.clone()),
                RunSessionStart::Spawn { .. } => None,
            },
            ..State::default()
        }),
    });

    let handler = Arc::clone(&session);
    let subscription =
        client.on_event(Arc::new(move |event: &DaemonEvent| handler.on_event(event)));
    // Registered before `connect()`, as `run_wrapper` does: a daemon that hangs up straight after
    // the upgrade — which is how it refuses a loopback token — is the case that must end the run
    // rather than leave it waiting (#799). A close this run asks for (`client.close()` below) is
    // never reported, so the ordinary end of a run does not trip it.
    let closes = Arc::clone(&session);
    let close_subscription = client.on_close(Arc::new(move |info: &TransportCloseInfo| {
        closes.on_closed(info)
    }));

    let outcome = drive(
        &session,
        &client,
        &start,
        &user_id,
        &name,
        loopback.as_ref(),
        &mut input,
    )
    .await;

    // The `finally`, in its order: release the lease, unsubscribe, close.
    {
        let state = session.state.lock().expect("session state");
        if state.turn_acquired {
            if let Some(session_id) = Session::ready(&state) {
                client.send(&ClientCommand::TurnRelease(TurnRelease {
                    session_id,
                    r#type: TurnRelease::TYPE.to_string(),
                }));
            }
        }
    }
    drop(subscription);
    drop(close_subscription);
    client.close().await;
    outcome
}

/// The `try` block: handshake, then the input loop.
async fn drive(
    session: &Arc<Session>,
    client: &Arc<dyn SessionTransport>,
    start: &RunSessionStart,
    user_id: &str,
    name: &str,
    loopback: Option<&crate::probe::LoopbackDial>,
    input: &mut UnboundedReceiver<String>,
) -> Result<(), RunSessionError> {
    client.connect().await?;
    let hello = ClientHello {
        name: name.to_string(),
        protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
        supported_contribution_kinds: Some(cadre_protocol::plugin_roster::all_contribution_kinds()),
        token: None,
        r#type: ClientHello::TYPE.to_string(),
        user_id: user_id.to_string(),
    };
    match loopback {
        // The token only after the listener proved it is the daemon that minted it (#995 §1).
        Some(dial) => {
            cadre_transport::present_loopback_token(
                client.as_ref(),
                &dial.url,
                &dial.credentials,
                hello,
                cadre_transport::IDENTITY_TIMEOUT_MS,
            )
            .await
            .map_err(RunSessionError::Identity)?;
        }
        None => client.send(&ClientCommand::ClientHello(hello)),
    }
    match start {
        RunSessionStart::Spawn {
            vendor,
            cwd,
            adapter_id,
            model,
            endpoint,
        } => {
            // The conditional spreads of `session-client.ts:135-139`. `skip_serializing_if` on
            // every optional field is what makes an absent one *absent* rather than an explicit
            // `null`, which is a different message on the wire.
            client.send(&ClientCommand::SessionSpawn(SessionSpawn {
                args: SpawnArgs {
                    adapter_id: adapter_id.clone(),
                    cols: None,
                    endpoint: endpoint.clone(),
                    env: None,
                    mcp_servers: None,
                    mode: None,
                    model: model.clone(),
                    // `cadre` on a terminal offers no permission-mode flag: the picker is the GUI's,
                    // and a session started here asks about everything -- which is the default and
                    // the safe reading of a spawn that says nothing.
                    permission_mode: None,
                    profile_id: None,
                    rows: None,
                    extra: std::collections::BTreeMap::new(),
                },
                conversation_id: None,
                cwd: Some(cwd.clone()),
                machine_id: "cli".to_string(),
                // **No longer absent, and issue #181 is why.** This is the only thing that ties the
                // answer back to the question: the daemon echoes it on the `created` lifecycle and
                // on a pre-session refusal, and over a relay the lifecycle is the sole event this
                // run receives — a machine's uplink posts it back to the sender it was stamped
                // with, because the client is not in the session's room and cannot join a room
                // whose id it does not yet know. See [`Session::spawn_request_id`].
                request_id: session.spawn_request_id.clone(),
                target: None,
                r#type: SessionSpawn::TYPE.to_string(),
                vendor: *vendor,
            }));
        }
        RunSessionStart::Attach { session_id } => {
            // **Before the attach, not after it.** The transport drops a session-scoped frame it
            // cannot seal, so sending first would discard the attach and leave nothing to wait on —
            // see [`ATTACH_KEY_DEADLINE`]. A transport with nothing to be ready for answers `true`
            // immediately, so the loopback path does not wait at all.
            let deadline = tokio::time::Instant::now() + ATTACH_KEY_DEADLINE;
            while !client.session_scope_ready(session_id) {
                if let Some(err) = session.closed_error() {
                    return Err(err);
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(RunSessionError::Attach(format!(
                        "session {session_id} is in the relay's registry, but no key for it \
                         arrived in {}s — which is what a session whose machine has stopped \
                         serving it looks like. Nothing could be sent, so nothing was. `cadre \
                         ps` lists what that machine is actually running.",
                        ATTACH_KEY_DEADLINE.as_secs(),
                    )));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            client.send(&ClientCommand::SessionAttach(SessionAttach {
                from_seq: 0,
                session_id: session_id.clone(),
                r#type: SessionAttach::TYPE.to_string(),
            }));
            let mut state = session.state.lock().expect("session state");
            session.acquire_turn(&mut state);
        }
    }

    // Armed only for a spawn that has to be told which session it got, and disarmed the moment it
    // is — see [`SPAWN_DEADLINE`]. A local spawn keeps no deadline at all: its daemon broadcasts
    // every event to every connection, so there is no silent-drop path for one to guard, and a
    // timer on a path that works is a way to break it.
    // **One budget for the spawn, not one per place that waits.** Both the arm below and the wait
    // past a closed pipe are bounded by this same instant, because they bound the same thing: how
    // long this run will wait to be told which session it got. Two independent `SPAWN_DEADLINE`
    // timers would let a stdin that closes at 59s buy another full minute — nearly two, for one
    // spawn. (Raised by an independent review.)
    let spawn_deadline_at = tokio::time::Instant::now() + SPAWN_DEADLINE;
    let deadline = tokio::time::sleep_until(spawn_deadline_at);
    tokio::pin!(deadline);

    loop {
        // Belt and braces beside the `notified()` branch below. A `Notify` permit is meant to
        // survive its future being dropped when another `select!` arm wins, and tokio's does — but
        // the cost of not relying on that is one uncontended lock per line, and the cost of being
        // wrong is a terminal that waits forever with its own refusal already printed above it.
        {
            let state = session.state.lock().expect("session state");
            if state.spawn_refusal.is_some() || state.closed.is_some() {
                break;
            }
        }
        let line = tokio::select! {
            line = input.recv() => match line {
                Some(line) => line,
                None => break,
            },
            // A refusal the daemon stamped with this run's spawn id, or the connection closing
            // under this run. Either way there is nothing left to wait for.
            () = session.failed.notified() => break,
            () = &mut deadline, if session.attach_on_adopt && !session.adopted() => {
                // **Asked again after waking**, because the guard above was evaluated before this
                // arm was polled: the read task can adopt the session in between, and a run that
                // has its session must not be killed by a timer that was already armed. The loop
                // then continues with the arm permanently disabled by its own guard. (Raised by an
                // independent review.)
                if session.adopted() {
                    continue;
                }
                let unsent = session.state.lock().expect("session state").buffered.len();
                return Err(RunSessionError::Spawn(never_answered(unsent)));
            }
        };
        // The lock is taken once per line and released before the next `await`, which is the
        // closest Rust gets to the TypeScript's "nothing else runs until I yield".
        let mut state = session.state.lock().expect("session state");
        let approval_id = line
            .trim()
            .split_once(char::is_whitespace)
            .filter(|(answer, _)| is_yes(answer))
            .and_then(|(_, id)| serde_json::from_str::<String>(id.trim()).ok());
        if let Some((request_id, _)) = state.awaiting.front() {
            let explicit_yes = approval_id.as_ref() == Some(request_id);
            if state.approval_changed
                && !explicit_yes
                && !matches!(line.trim().to_ascii_lowercase().as_str(), "" | "n" | "no")
            {
                (session.stderr)("The previous approval ended elsewhere. Include the displayed request id to approve this command.");
                session.show_permission(&state);
                continue;
            }
            let (request_id, _) = state.awaiting.pop_front().expect("pending approval");
            // `/^y(es)?$/i.test(line.trim())` — anchored, case-insensitive, and `yes` or `y` only.
            // `.trim()` is JavaScript's, which strips whitespace at both ends.
            let decision = if is_yes(&line) || explicit_yes {
                PermissionDecisionDecision::Allow
            } else {
                PermissionDecisionDecision::Deny
            };
            session.respond(&state, &request_id, decision);
            if explicit_yes {
                state.approval_changed = false;
            }
            session.show_permission(&state);
            continue;
        }
        if state.approval_changed && (is_yes(&line) || approval_id.is_some()) {
            (session.stderr)("That approval has ended; there is no pending command to approve.");
            continue;
        }
        if Session::ready(&state).is_none() {
            state.buffered.push(line);
            continue;
        }
        session.send_input(&mut state, &line);
    }

    // **An input stream that ends is not an answer.** `echo prompt | cadre spawn` closes stdin in
    // the same breath as it writes the line, while the spawn it just sent is still a process launch
    // — and, over a relay, two hops — away from being answered. Judging the spawn here reported "the
    // spawn produced no session" about a session that was *about* to exist: measured against a real
    // two-machine relay, every piped spawn discarded its prompt, exited 1, and left the session the
    // daemon did create running with nobody attached to it. The message was not merely unhelpful, it
    // was false.
    //
    // So wait for the answer this run already asked for, under the same bound and for the same
    // reason as the in-loop deadline — and on the loopback path too, which armed no deadline at all
    // because nothing there is silently dropped. Nothing is silently dropped here either; it is
    // simply not instant.
    //
    // Only the unresolved case waits. An adopted session and a refusal already in hand are both
    // answers, and re-waiting on either would add a minute to the ordinary end of every run.
    if session.spawning {
        let unresolved = {
            let state = session.state.lock().expect("session state");
            Session::ready(&state).is_none()
                && state.spawn_refusal.is_none()
                && state.closed.is_none()
        };
        if unresolved {
            // A permit `notify_one` stored before this future existed is still consumed by it, so an
            // answer that landed between the check above and this await is not lost.
            //
            // `timeout_at`, against the instant computed before the loop: whatever the loop already
            // spent waiting is spent, and this is the remainder of the same minute rather than a new
            // one.
            let timed_out = tokio::time::timeout_at(spawn_deadline_at, session.settled.notified())
                .await
                .is_err();
            // **The deadline's own sentence**, not the generic one. Reaching here having waited the
            // whole window is the failure the in-loop arm exists to explain, and only the arm could
            // explain it while a terminal stayed open — a pipe waited the same minute and was then
            // told "the spawn produced no session", which names no cause. Measured against a real
            // relay with the far machine's daemon stopped.
            //
            // Only for a run that was waiting on a *machine*: the loopback path arms no deadline
            // because nothing there is silently dropped, so "the machine never answered" would be
            // inventing a relay for a spawn that never used one.
            if timed_out && session.attach_on_adopt && !session.adopted() {
                let state = session.state.lock().expect("session state");
                if state.spawn_refusal.is_none() {
                    let unsent = state.buffered.len();
                    drop(state);
                    return Err(RunSessionError::Spawn(never_answered(unsent)));
                }
            }
        }
    }

    // **The run is over; did the spawn ever produce a session?** Before issue #181 this returned
    // `Ok(())` whatever the answer, so `echo hi | cadre spawn --machine other` exited 0 having put
    // the line in a buffer nothing ever flushed. A spawn that adopted nothing delivered nothing,
    // and that is a failure however the run ended.
    //
    // A refusal outranks a close: a daemon that said why and then hung up has already given the
    // better sentence. Anything else that saw the connection close ends in failure (#799) — an
    // attach or an adopted session included, because a run whose connection died mid-session did
    // not end the way its user asked it to.
    let refused = session
        .state
        .lock()
        .expect("session state")
        .spawn_refusal
        .is_some();
    if !refused {
        if let Some(err) = session.closed_error() {
            return Err(err);
        }
    }
    let state = session.state.lock().expect("session state");
    if !session.spawning || Session::ready(&state).is_some() {
        return Ok(());
    }
    let unsent = state.buffered.len();
    Err(RunSessionError::Spawn(match state.spawn_refusal.clone() {
        // The daemon said why. Its sentence, not a paraphrase.
        Some(refusal) => refusal,
        None => format!(
            "the spawn produced no session, so nothing typed into this terminal was \
             delivered{}",
            match unsent {
                0 => String::new(),
                1 => " (1 line was discarded)".to_string(),
                many => format!(" ({many} lines were discarded)"),
            }
        ),
    }))
}

/// Which likely cause a silent direct close is annotated with. See [`closed_error`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TokenHint {
    /// No token went out: this CLI found no `daemon.lock` token for the URL it dialled.
    NoneFound,
    /// A token went out and the daemon hung up anyway: the lock is some other daemon's.
    Refused,
}

/// The transport's own words for a close nobody explained (`cadre-transport`'s pump). Replaced
/// rather than quoted, because "connection closed: the daemon connection closed" says it twice.
const GENERIC_DAEMON_CLOSE: &str = "the daemon connection closed";

/// The sentence a run ends with when its connection closed under it (#799).
///
/// Says the close code and reason when the transport has them, because those are what tell a
/// protocol refusal from a daemon exit. A close shaped like a loopback-token refusal — the daemon
/// refuses a `client.hello` it does not recognise by closing without a status — also gets the
/// likeliest cause named, which is the CLI reading a different state directory than the daemon it
/// dialled, or dialling it by an address the lock does not record.
fn closed_error(
    info: TransportCloseInfo,
    hint: Option<TokenHint>,
    unsent: usize,
) -> RunSessionError {
    let reason = info.reason.as_deref().filter(|reason| !reason.is_empty());
    let what = match reason {
        None => "the connection closed".to_string(),
        Some(GENERIC_DAEMON_CLOSE) => "the daemon closed the connection".to_string(),
        Some(reason) => format!("connection closed: {reason}"),
    };
    let code = info
        .code
        .map(|code| format!(" (close code {code})"))
        .unwrap_or_default();
    let hint = match hint {
        None => "",
        Some(TokenHint::NoneFound) => {
            ". It closes a connection that presents no loopback token, and this CLI found none: it \
             reads the token from `daemon.lock` in its state directory (CADRE_CONFIG_DIR, else \
             ~/.cadre), and only for the lock's own `ws://127.0.0.1:<port>` URL — check that the \
             daemon was started with the same state directory and that --url matches it"
        }
        Some(TokenHint::Refused) => {
            ". It closes a connection whose loopback token it does not recognise: the `daemon.lock` \
             this CLI read belongs to a different daemon — check that CADRE_CONFIG_DIR (else \
             ~/.cadre) is the state directory of the daemon at this URL"
        }
    };
    let discarded = match unsent {
        0 => String::new(),
        1 => " (1 line was not delivered)".to_string(),
        many => format!(" ({many} lines were not delivered)"),
    };
    let message = format!("{what}{code}{hint}{discarded}");
    RunSessionError::Closed { info, message }
}

/// What a spawn is told when nothing ever answered it.
///
/// Shared by the two places that can reach that outcome, which is the point: the in-loop deadline
/// and the wait past a closed pipe are the *same* failure — a machine that never replied — and they
/// were giving different answers to it. A terminal that stayed open got this sentence; a pipe waited
/// exactly as long and then got "the spawn produced no session", which names no cause and suggests
/// no next step. The scripted path is the one with nobody watching, so it had the worse message.
fn never_answered(unsent: usize) -> String {
    format!(
        "no session after {}s: the machine never answered this spawn. Either its daemon is not \
         connected to the relay (check `cadre ps`), or this device's key grants cannot be opened — \
         look for a `[cadre:relay]` line above. Nothing typed into this terminal was delivered{}.",
        SPAWN_DEADLINE.as_secs(),
        // The count the generic message carried. Keeping it is why this replaces that message rather
        // than merely out-ranking it: a reader losing input wants the cause *and* how much went with
        // it, and the two sentences each had one half.
        match unsent {
            0 => String::new(),
            1 => " (1 line was discarded)".to_string(),
            many => format!(" ({many} lines were discarded)"),
        },
    )
}

/// A `requestId` for one `session.spawn`.
///
/// Entropy is the requirement, and `run_wrapper::mint_request_id` states it for the same field:
/// the id is echoed on a broadcast lifecycle, so a value another client could guess is one it could
/// spawn under — and this run would then adopt their session. A v4 UUID is 122 bits from the OS
/// entropy source. The `spawn-` prefix is for whoever reads a daemon log, and it is what
/// distinguishes these from `cadre run`'s `run-` ids in one.
fn mint_request_id() -> String {
    format!("spawn-{}", uuid::Uuid::new_v4().simple())
}

/// `/^y(es)?$/i.test(line.trim())`.
///
/// Written out rather than pulled in as a regex: three literals, and the crate does not otherwise
/// link a regex engine. `str::trim` and JavaScript's `String.prototype.trim` both strip Unicode
/// whitespace, and `eq_ignore_ascii_case` is the right case fold because the pattern is ASCII —
/// `/i` in JavaScript would also match the Kelvin sign against `k`, which no arm here contains.
fn is_yes(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.eq_ignore_ascii_case("y") || trimmed.eq_ignore_ascii_case("yes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{
        SessionEvent, SessionEventEvent, SessionLifecycle, Turn, Viewer,
    };
    use cadre_transport::host::{EventHandler, Subscription};
    use cadre_transport::session_transport::{BoxFuture, CloseHandler};
    use serde_json::{json, Value};
    use tokio::sync::mpsc;

    /// The dial every loopback test uses: this fake answers the challenge for it (#995 §1).
    fn test_dial() -> crate::probe::LoopbackDial {
        crate::probe::LoopbackDial {
            url: "ws://127.0.0.1:7878".to_string(),
            credentials: cadre_transport::LoopbackCredentials {
                token: "t-0746".to_string(),
                boot_nonce: Some("n".to_string()),
            },
        }
    }

    /// What a current daemon answers to the two pre-auth frames, or `None` for any other command.
    fn handshake_reply(command: &ClientCommand, key: &str) -> Option<DaemonEvent> {
        match command {
            ClientCommand::DaemonChallengeCmd(challenge) => {
                Some(DaemonEvent::DaemonChallengeResult(
                    cadre_protocol::generated::DaemonChallengeResult {
                        r#type: "daemon.challenge.result".to_string(),
                        nonce: challenge.nonce.clone(),
                        proof: cadre_transport::identity_proof(key, 7878, &challenge.nonce),
                    },
                ))
            }
            ClientCommand::DaemonInfoCmd(_) => Some(
                serde_json::from_value(json!({
                    "type": "daemon.info.result", "pid": 1, "port": 7878,
                    "url": "ws://127.0.0.1:7878", "stateDir": cadre_protocol::DAEMON_INFO_REDACTED,
                    "logFile": cadre_protocol::DAEMON_INFO_REDACTED,
                    "nonce": cadre_protocol::DAEMON_INFO_REDACTED, "cadreVersion": "0.0.0",
                    "protocolVersion": "0.1.1", "nodeVersion": "none", "startedBy": "foreground",
                    "startedAt": "2026-08-16T00:00:00.000Z", "capabilities": [], "bindings": []
                }))
                .expect("a daemon.info.result"),
            ),
            _ => None,
        }
    }

    /// `session-client.test.ts`'s `fakeClient`: a record of what was sent, and one handler slot.
    #[derive(Default)]
    struct FakeTransport {
        sent: Mutex<Vec<Value>>,
        /// Keyed, so [`Subscription`] can undo exactly one registration. `Subscription::noop()`
        /// would have been shorter and would have made "unsubscribes even when connect() rejects"
        /// pass without unsubscribing anything — the fake has to be able to fail the assertion.
        handlers: Arc<Mutex<Vec<(u64, EventHandler)>>>,
        next_handler: Mutex<u64>,
        connect_error: Option<String>,
        closed: Mutex<bool>,
        /// The relay's answer to [`SessionTransport::session_events_require_attach`]. Default
        /// `false`, which is the loopback daemon and every pre-#181 test.
        room_scoped: bool,
        /// Whether a session scope has no key **yet**. Default `false` — ready — so every test that
        /// predates the attach wait is unaffected. A `Mutex` rather than a plain `bool` so a test can
        /// let the key arrive mid-run, which is the case the poll exists for.
        no_session_key: Mutex<bool>,
        /// `on_close` subscribers. Keyed for the same reason as [`Self::handlers`].
        close_handlers: Arc<Mutex<Vec<(u64, CloseHandler)>>>,
        /// The daemon-identity handshake frames (#995 §1), kept apart from `sent` so every ordering
        /// assertion below still starts at the hello.
        handshake: Mutex<Vec<Value>>,
        /// Answer the identity challenge under this key instead of the dial's token: an impostor.
        impostor_key: Option<String>,
    }

    impl FakeTransport {
        /// The connection going away on its own — the daemon hanging up, as it does on a refused
        /// loopback token (#799).
        fn hang_up(&self, code: Option<u16>, reason: &str) {
            let info = TransportCloseInfo {
                code,
                reason: Some(reason.to_string()),
            };
            let handlers = self.close_handlers.lock().expect("close handlers").clone();
            for (_, handler) in handlers {
                handler(&info);
            }
        }

        /// A transport that behaves like the relay: a session's events reach this client only once
        /// it has attached.
        fn relay() -> Self {
            Self {
                room_scoped: true,
                ..Self::default()
            }
        }

        /// A relay holding no key for the session — what a session its machine has stopped serving
        /// looks like: the grant was never published and never will be.
        fn relay_without_the_session_key() -> Self {
            Self {
                room_scoped: true,
                no_session_key: Mutex::new(true),
                ..Self::default()
            }
        }

        /// The grant arriving, as `accept_grant` would deliver it.
        fn grant_the_session_key(&self) {
            *self.no_session_key.lock().expect("session key flag") = false;
        }

        fn sent(&self) -> Vec<Value> {
            self.sent.lock().expect("sent").clone()
        }

        /// Every command of one type, in send order — `find` answers only the first, which cannot
        /// tell "attached once" from "attached, then attached again".
        fn all(&self, r#type: &str) -> Vec<Value> {
            self.sent()
                .into_iter()
                .filter(|c| c["type"] == json!(r#type))
                .collect()
        }

        /// The types sent, in order. What an ordering assertion is made against.
        fn types(&self) -> Vec<String> {
            self.sent()
                .into_iter()
                .filter_map(|c| c["type"].as_str().map(str::to_owned))
                .collect()
        }

        fn find(&self, r#type: &str) -> Option<Value> {
            self.sent().into_iter().find(|c| c["type"] == json!(r#type))
        }

        fn emit(&self, event: &DaemonEvent) {
            let handlers = self.handlers.lock().expect("handlers").clone();
            for (_, handler) in handlers {
                handler(event);
            }
        }
    }

    impl SessionTransport for FakeTransport {
        fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
            Box::pin(async move {
                match self.connect_error.as_ref() {
                    Some(detail) => Err(ClientError::Refused {
                        url: "ws://fake".to_string(),
                        detail: detail.clone(),
                    }),
                    None => Ok(()),
                }
            })
        }

        fn send(&self, command: &ClientCommand) {
            // Compared as JSON rather than as a Rust value on purpose: the TypeScript tests assert
            // *object equality* against a literal, so an extra key — a `requestId` this port sent
            // and the original did not — has to be able to fail the assertion.
            let key = self.impostor_key.as_deref().unwrap_or("t-0746");
            if let Some(reply) = handshake_reply(command, key) {
                self.handshake
                    .lock()
                    .expect("handshake")
                    .push(serde_json::to_value(command).expect("a command serializes"));
                // Answered at once, as the daemon's in-order replies would be.
                self.emit(&reply);
                return;
            }
            self.sent
                .lock()
                .expect("sent")
                .push(serde_json::to_value(command).expect("a command serializes"));
        }

        fn on_event(&self, handler: EventHandler) -> Subscription {
            let mut next = self.next_handler.lock().expect("next handler");
            let id = *next;
            *next += 1;
            self.handlers.lock().expect("handlers").push((id, handler));
            let handlers = Arc::clone(&self.handlers);
            Subscription::new(move || {
                handlers
                    .lock()
                    .expect("handlers")
                    .retain(|(found, _)| *found != id);
            })
        }

        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                *self.closed.lock().expect("closed") = true;
            })
        }

        fn on_close(&self, handler: CloseHandler) -> Subscription {
            let mut next = self.next_handler.lock().expect("next handler");
            let id = *next;
            *next += 1;
            self.close_handlers
                .lock()
                .expect("close handlers")
                .push((id, handler));
            let handlers = Arc::clone(&self.close_handlers);
            Subscription::new(move || {
                handlers
                    .lock()
                    .expect("close handlers")
                    .retain(|(found, _)| *found != id);
            })
        }

        /// Reported truthfully, because the close sentence (#799) reads it: a relay close must not
        /// be answered with "check your loopback token".
        fn transport_info(&self) -> cadre_transport::session_transport::TransportInfo {
            cadre_transport::session_transport::TransportInfo {
                mode: if self.room_scoped {
                    TransportMode::Relay
                } else {
                    TransportMode::Direct
                },
                relay_only: false,
            }
        }

        fn session_events_require_attach(&self) -> bool {
            self.room_scoped
        }

        fn session_scope_ready(&self, _session_id: &str) -> bool {
            !*self.no_session_key.lock().expect("session key flag")
        }
    }

    fn spawned(session_id: &str) -> DaemonEvent {
        session_event(session_id, EventKind::Status, json!({ "phase": "spawned" }))
    }

    fn session_event(session_id: &str, kind: EventKind, data: Value) -> DaemonEvent {
        DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            event: SessionEventEvent {
                data: Some(data),
                kind,
            },
            request_id: None,
            seq: 0,
            session_id: session_id.to_string(),
            ts: "T".to_string(),
            r#type: SessionEvent::TYPE.to_string(),
        })
    }

    /// A pre-session refusal: `session.event { kind: error }` stamped with a spawn's `requestId`,
    /// naming a session id the caller has never heard of. `State::emit_error`'s shape.
    fn spawn_refusal(request_id: Option<&str>, message: &str) -> DaemonEvent {
        DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            event: SessionEventEvent {
                data: Some(json!({ "message": message })),
                kind: EventKind::Error,
            },
            request_id: request_id.map(str::to_string),
            seq: -1,
            session_id: "s-never-started".to_string(),
            ts: "T".to_string(),
            r#type: SessionEvent::TYPE.to_string(),
        })
    }

    /// The `created` lifecycle the daemon stamps with the spawn's `requestId` — over a relay, the
    /// one event a spawn client ever receives (issue #181).
    fn created(session_id: &str, request_id: Option<&str>) -> DaemonEvent {
        DaemonEvent::SessionLifecycle(SessionLifecycle {
            change: SessionLifecycleChange::Created,
            request_id: request_id.map(str::to_string),
            session_id: session_id.to_string(),
            summary: summary(session_id),
            r#type: SessionLifecycle::TYPE.to_string(),
        })
    }

    fn summary(session_id: &str) -> cadre_protocol::generated::SessionSummary {
        cadre_protocol::generated::SessionSummary {
            repo_root: None,
            permission_mode: None,
            conversation_id: None,
            cwd: ".".to_string(),
            // The CLI reads `name`, which the daemon has already resolved a title into.
            title: None,
            title_pending: None,
            done: None,
            user_named: None,
            cleanup_threat: None,
            parent_session_id: None,
            parent_tool_call_id: None,
            subagent_path: None,
            endpoint: None,
            last_seq: 0,
            machine_id: "m-1".to_string(),
            mode: None,
            model: None,
            profile_id: None,
            pending_model: None,
            model_switch_defers: None,
            modified_at: None,
            name: "s".to_string(),
            occupant: None,
            project_id: None,
            session_id: session_id.to_string(),
            started_at: "T".to_string(),
            state: cadre_protocol::generated::SessionState::Alive,
            status: cadre_protocol::generated::SessionStatus::Running,
            tracked: None,
            vendor: Vendor::Claude,
            worktree_id: None,
            automated: None,
            branched_from: None,
            suspension: None,
            spawn_source: None,
            spawn_source_detail: None,
        }
    }

    /// The `requestId` this run put on its own `session.spawn` — the value every correlation test
    /// has to echo, and which the run mints for itself.
    fn spawn_request_id(client: &FakeTransport) -> String {
        client
            .find("session.spawn")
            .expect("a spawn")
            .get("requestId")
            .and_then(Value::as_str)
            .expect("the spawn carries a requestId")
            .to_string()
    }

    fn turn(holder: Option<(&str, &str)>) -> DaemonEvent {
        DaemonEvent::Turn(Turn {
            expires_at: holder.map(|_| "2026-01-01T00:00:00.000Z".to_string()),
            holder: holder.map(|(user_id, name)| Viewer {
                name: name.into(),
                user_id: user_id.into(),
                avatar: None,
            }),
            session_id: "s-1".to_string(),
            taken_from: None,
            r#type: Turn::TYPE.to_string(),
        })
    }

    struct Harness {
        /// `Option`, because closing it is `input.close()` and the run's `finally` only runs once
        /// the sender is gone. Held rather than dropped at the call site so the harness stays
        /// borrowable afterwards for its recorded output.
        input: Option<mpsc::UnboundedSender<String>>,
        out: Arc<Mutex<Vec<String>>>,
        errs: Arc<Mutex<Vec<String>>>,
        run: tokio::task::JoinHandle<Result<(), RunSessionError>>,
    }

    impl Harness {
        fn out(&self) -> Vec<String> {
            self.out.lock().expect("out").clone()
        }

        fn errs(&self) -> Vec<String> {
            self.errs.lock().expect("errs").clone()
        }

        fn line(&self, text: &str) {
            self.input
                .as_ref()
                .expect("input")
                .send(text.to_string())
                .expect("send");
        }

        /// `input.close(); await done;`
        async fn end(&mut self) {
            self.input = None;
            (&mut self.run).await.expect("join").expect("run");
        }

        /// The same, for the one case where the run is expected to reject.
        async fn end_with_error(&mut self) -> RunSessionError {
            self.input = None;
            (&mut self.run)
                .await
                .expect("join")
                .expect_err("the run must reject")
        }

        /// Wait for a run that ends itself — a spawn refusal or a deadline — with the input stream
        /// still open, which is what a real terminal looks like.
        async fn await_error(&mut self) -> RunSessionError {
            (&mut self.run)
                .await
                .expect("join")
                .expect_err("the run must reject")
        }
    }

    fn start(
        client: Arc<FakeTransport>,
        begin: RunSessionStart,
        permissions: PermissionPolicy,
        lock: bool,
    ) -> Harness {
        let (tx, rx) = mpsc::unbounded_channel();
        let out = Arc::new(Mutex::new(Vec::new()));
        let errs = Arc::new(Mutex::new(Vec::new()));
        let out_sink = Arc::clone(&out);
        let err_sink = Arc::clone(&errs);
        let transport = Arc::clone(&client);
        let run = tokio::spawn(async move {
            run_session(RunSessionOptions {
                client: transport,
                start: begin,
                permissions,
                user_id: "u".to_string(),
                name: "cli".to_string(),
                loopback: Some(test_dial()),
                lock,
                stdout: Arc::new(move |line: &str| {
                    out_sink.lock().expect("out").push(line.to_string());
                }),
                stderr: Arc::new(move |line: &str| {
                    err_sink.lock().expect("errs").push(line.to_string());
                }),
                input: rx,
            })
            .await
        });
        Harness {
            input: Some(tx),
            out,
            errs,
            run,
        }
    }

    fn spawn_start() -> RunSessionStart {
        RunSessionStart::Spawn {
            vendor: Vendor::Claude,
            cwd: ".".to_string(),
            adapter_id: None,
            model: None,
            endpoint: None,
        }
    }

    /// `await flush()` — the TypeScript's `setTimeout(r, 10)`. Yielding is not enough: the run
    /// task has to reach its next await point, and on a multi-threaded runtime that is a real
    /// wait rather than a scheduling artefact.
    async fn flush() {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    /// Issue #799: a daemon that hangs up before the spawn is answered — how it refuses a loopback
    /// token — ends the run with the close, rather than leaving a terminal that waits forever. The
    /// input stream stays **open**, which is what an interactive `cadre spawn` looks like and the
    /// case that used to hang.
    #[tokio::test]
    async fn a_daemon_that_hangs_up_before_the_spawn_is_answered_ends_the_run() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("hello");
        flush().await;
        client.hang_up(Some(4001), "go away");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("the run must end promptly once the connection closed");
        let RunSessionError::Closed { info, message } = &err else {
            panic!("expected a close, got {err:?}");
        };
        assert_eq!(info.code, Some(4001));
        assert!(
            message.contains("go away") && message.contains("close code 4001"),
            "{message}"
        );
        // A close that carries a status has said why; the token guess would be noise beside it.
        assert!(!message.contains("state directory"), "{message}");
        assert!(message.contains("1 line was not delivered"), "{message}");
    }

    /// The close a refused token produces — no status, before anything was adopted — names the
    /// likely cause, and which one depends on whether this run sent a token at all.
    #[tokio::test]
    async fn a_silent_close_before_adoption_names_the_token_cause_it_can_see() {
        // The harness sends a token, so the lock it came from is the suspect.
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.hang_up(None, "the daemon connection closed");
        let message = harness.await_error().await.to_string();
        assert!(
            message.starts_with("the daemon closed the connection"),
            "{message}"
        );
        assert!(
            message.contains("belongs to a different daemon"),
            "{message}"
        );

        // No token at all: the CLI found no lock for this URL.
        let client = Arc::new(FakeTransport::default());
        let (_tx, rx) = mpsc::unbounded_channel();
        let transport = Arc::clone(&client);
        let run = tokio::spawn(async move {
            run_session(RunSessionOptions {
                client: transport,
                start: spawn_start(),
                permissions: PermissionPolicy::Allow,
                user_id: "u".to_string(),
                name: "cli".to_string(),
                loopback: None,
                lock: false,
                stdout: Arc::new(|_: &str| {}),
                stderr: Arc::new(|_: &str| {}),
                input: rx,
            })
            .await
        });
        flush().await;
        client.hang_up(None, "the daemon connection closed");
        let message = tokio::time::timeout(Duration::from_secs(5), run)
            .await
            .expect("prompt")
            .expect("join")
            .expect_err("a close is a failure")
            .to_string();
        assert!(
            message.contains("found none") && message.contains("state directory"),
            "{message}"
        );
    }

    /// A refusal the daemon stamped with this run's spawn, followed by the socket closing: the
    /// daemon's own sentence wins, because it says why and the close only says that it happened.
    #[tokio::test]
    async fn a_refusal_outranks_the_close_that_follows_it() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        client.emit(&spawn_refusal(
            Some(&request_id),
            "no adapter for vendor claude (id fake)",
        ));
        client.hang_up(None, "the daemon connection closed");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("prompt");
        assert!(
            matches!(&err, RunSessionError::Spawn(message) if message.contains("no adapter")),
            "{err:?}"
        );
    }

    /// A relay spawn still waiting for its session ends on a terminal relay close, inside its
    /// minute-long deadline, and is not told to check a loopback token it never used.
    #[tokio::test]
    async fn a_relay_spawn_ends_on_a_terminal_close_without_the_token_hint() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.hang_up(None, "the relay closed this connection");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("well inside the spawn deadline");
        let message = err.to_string();
        assert!(matches!(err, RunSessionError::Closed { .. }), "{message}");
        assert!(
            message.contains("the relay closed this connection"),
            "{message}"
        );
        assert!(!message.contains("state directory"), "{message}");
    }

    /// The same close, with stdin already at EOF (`echo hi | cadre spawn`): the post-loop wait for
    /// the spawn's answer must wake on it rather than sit out its whole deadline.
    #[tokio::test]
    async fn a_close_after_stdin_ended_does_not_wait_out_the_spawn_deadline() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.input = None;
        flush().await;
        client.hang_up(None, "the daemon connection closed");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("the run must end promptly once the connection closed");
        assert!(matches!(err, RunSessionError::Closed { .. }), "{err:?}");
        assert!(
            !err.to_string().contains("close code"),
            "no code was given: {err}"
        );
    }

    /// A close mid-session ends an attach too, including one still waiting for its session key.
    #[tokio::test]
    async fn a_close_ends_an_attach_that_is_waiting_for_its_key() {
        let client = Arc::new(FakeTransport::relay_without_the_session_key());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-1".to_string(),
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.hang_up(None, "the relay closed this connection");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("well inside the ten-second key deadline");
        assert!(matches!(err, RunSessionError::Closed { .. }), "{err:?}");
        let message = err.to_string();
        assert!(
            message.contains("the relay closed this connection"),
            "{message}"
        );
        // Not a direct connection, so the loopback-token hint would be a wrong answer.
        assert!(!message.contains("state directory"), "{message}");
    }

    /// A session already running when the daemon goes away is a failure too: the run did not end
    /// the way its user asked it to, and exiting 0 would say it had.
    #[tokio::test]
    async fn a_close_mid_session_ends_the_run_as_a_failure() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        flush().await;
        client.hang_up(None, "the daemon connection closed");
        let err = tokio::time::timeout(Duration::from_secs(5), harness.await_error())
            .await
            .expect("the run must end promptly once the connection closed");
        assert!(matches!(err, RunSessionError::Closed { .. }), "{err:?}");
        // A running session proves the token was accepted; the daemon went away for another
        // reason, and pointing at the state directory would send the user the wrong way.
        assert!(!err.to_string().contains("state directory"), "{err}");
        assert!(
            *client.closed.lock().expect("closed"),
            "the finally still closes the transport"
        );
    }

    /// `session-client.test.ts`: "sends spawn, captures sessionId, renders text, routes input".
    #[tokio::test]
    async fn sends_spawn_captures_the_session_id_renders_text_and_routes_input() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Spawn {
                vendor: Vendor::Claude,
                cwd: ".".to_string(),
                adapter_id: Some("fake".to_string()),
                model: None,
                endpoint: None,
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        // The TypeScript asserts *equality*, so the absent keys are part of the assertion: no
        // `conversationId`, no `target`, and `args` carries only `adapterId`.
        //
        // **`requestId` is the one field that left that list, and issue #181 is why.** The
        // TypeScript sent no correlation and could not: a spawn client that learns nothing about
        // the session it created has no way to attach to it, which over a relay means it types
        // into a room it was never admitted to and the relay discards every line. So the id is
        // asserted to be *present and this run's own* rather than absent, and the rest of the
        // equality is kept exactly.
        let mut spawn = client.sent()[1].clone();
        let request_id = spawn["requestId"].take();
        assert!(
            request_id
                .as_str()
                .is_some_and(|id| id.starts_with("spawn-")),
            "the spawn must carry its own requestId, got {request_id}"
        );
        spawn
            .as_object_mut()
            .expect("an object")
            .remove("requestId");
        assert_eq!(
            spawn,
            json!({
                "type": "session.spawn", "machineId": "cli", "vendor": "claude", "cwd": ".",
                "args": { "adapterId": "fake" },
            })
        );

        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::AssistantText,
            json!({ "text": "hi" }),
        ));
        flush().await;
        assert!(harness.out().contains(&"hi".to_string()));

        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-1", "userId": "u",
                "text": "hello", "clientMsgId": "u-0", "mentions": [], "queueWhenBusy": false, "steer": false,
            }))
        );

        harness.end().await;
    }

    /// `session-client.test.ts`: "carries the binding's model and endpoint into session.spawn args".
    #[tokio::test(start_paused = true)]
    async fn carries_the_bindings_model_and_endpoint_into_the_spawn_args() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Spawn {
                vendor: Vendor::Claude,
                cwd: ".".to_string(),
                adapter_id: None,
                model: Some("opus".to_string()),
                endpoint: Some("https://p.test".to_string()),
            },
            PermissionPolicy::Allow,
            false,
        );
        // Ends with a refusal rather than `Ok`, because no session was ever created — see
        // `input_that_ends_before_a_session_exists_is_reported_rather_than_discarded`. What this
        // test is about is the args, and they are on the wire either way.
        harness.end_with_error().await;
        let spawn = client.find("session.spawn").expect("a spawn");
        assert_eq!(
            spawn["args"],
            json!({ "model": "opus", "endpoint": "https://p.test" })
        );
    }

    /// `session-client.test.ts`: "buffers input that arrives before the spawned status".
    #[tokio::test]
    async fn input_that_arrives_before_the_spawned_status_is_buffered_and_then_flushed() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("early");
        flush().await;
        assert_eq!(client.find("session.input"), None, "buffered, not sent");

        client.emit(&spawned("s-9"));
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-9", "userId": "u",
                "text": "early", "clientMsgId": "u-0", "mentions": [], "queueWhenBusy": false, "steer": false,
            }))
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "attaches to a known session, routes input immediately, and
    /// answers permission prompts".
    #[tokio::test]
    async fn attaches_to_a_known_session_routes_input_at_once_and_answers_a_prompt() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-existing".to_string(),
            },
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        assert_eq!(
            client.sent()[0],
            json!({
                "type": "client.hello",
                "userId": "u",
                "name": "cli",
                "token": "t-0746",
                "protocolVersion": cadre_transport::PROTOCOL_VERSION,
                "supportedContributionKinds": cadre_protocol::plugin_roster::all_contribution_kinds(),
            })
        );
        assert_eq!(
            client.sent()[1],
            json!({ "type": "session.attach", "sessionId": "s-existing", "fromSeq": 0 })
        );
        assert_eq!(client.find("session.spawn"), None);

        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-existing", "userId": "u",
                "text": "hello", "clientMsgId": "u-0", "mentions": [], "queueWhenBusy": false, "steer": false,
            }))
        );

        client.emit(&session_event(
            "s-existing",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-attach", "tool": "Bash" }),
        ));
        flush().await;
        assert!(harness.errs().iter().any(|line| line.contains("approve?")));
        harness.line("yes");
        flush().await;
        assert_eq!(
            client.find("permission.decision"),
            Some(json!({
                "type": "permission.decision", "sessionId": "s-existing", "requestId": "r-attach",
                "userId": "u", "decision": "allow", "scope": "once",
            }))
        );
        harness.end().await;
    }

    #[tokio::test]
    async fn simultaneous_approvals_queue_without_overwriting_or_forwarding_answers() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        for request in ["r-1", "r-2", "r-2", "r-3"] {
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({"requestId": request, "tool": request, "input": {"command": request}}),
            ));
        }
        flush().await;
        assert_eq!(
            harness
                .errs()
                .iter()
                .filter(|s| s.contains("approve?"))
                .count(),
            1
        );
        for answer in ["yes", "no", "y"] {
            harness.line(answer);
        }
        flush().await;
        let prompts: Vec<_> = harness
            .errs()
            .into_iter()
            .filter(|s| s.contains("approve?"))
            .collect();
        assert_eq!(prompts.len(), 3);
        for (index, prompt) in prompts.iter().enumerate() {
            assert!(prompt.contains(&format!("r-{}", index + 1)));
        }
        let decisions: Vec<_> = client
            .sent()
            .into_iter()
            .filter(|c| c["type"] == "permission.decision")
            .map(|c| (c["requestId"].clone(), c["decision"].clone()))
            .collect();
        assert_eq!(
            decisions,
            vec![
                (json!("r-1"), json!("allow")),
                (json!("r-2"), json!("deny")),
                (json!("r-3"), json!("allow"))
            ]
        );
        assert!(client.find("session.input").is_none());
        harness.end().await;
    }

    #[tokio::test]
    async fn withdrawn_and_resolved_approvals_retire_only_the_matching_queue_entry() {
        for (kind, user_id) in [
            (EventKind::PermissionWithdrawn, "u-2"),
            (EventKind::ApprovalResolved, "u-2"),
            (EventKind::ApprovalResolved, "u"),
        ] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(
                Arc::clone(&client),
                spawn_start(),
                PermissionPolicy::Prompt,
                false,
            );
            flush().await;
            client.emit(&spawned("s-1"));
            for id in ["r-1", "r-2", "r-3"] {
                client.emit(&session_event(
                    "s-1",
                    EventKind::PermissionRequest,
                    json!({"requestId": id, "tool": id}),
                ));
            }
            for id in ["r-2", "unknown"] {
                client.emit(&session_event(
                    "s-1",
                    kind,
                    json!({"requestId": id, "userId": user_id, "decision": "allow"}),
                ));
            }
            flush().await;
            assert_eq!(
                harness
                    .errs()
                    .iter()
                    .filter(|s| s.contains("approve?"))
                    .count(),
                1
            );
            // The repeated resolution is an echo, not a second advancement.
            for _ in 0..2 {
                client.emit(&session_event(
                    "s-1",
                    kind,
                    json!({"requestId": "r-1", "userId": user_id, "decision": "allow"}),
                ));
            }
            flush().await;
            let prompts: Vec<_> = harness
                .errs()
                .into_iter()
                .filter(|s| s.contains("approve?"))
                .collect();
            assert_eq!(prompts.len(), 2);
            assert!(prompts[1].contains("r-3"));
            harness.line("yes \"r-3\"");
            flush().await;
            assert_eq!(
                client
                    .find("permission.decision")
                    .map(|c| c["requestId"].clone()),
                Some(json!("r-3"))
            );
            assert!(client.find("session.input").is_none());
            harness.end().await;
        }
    }

    #[tokio::test]
    async fn approval_broadcasts_from_other_sessions_cannot_be_answered_or_retire_ours() {
        for policy in [
            PermissionPolicy::Prompt,
            PermissionPolicy::Allow,
            PermissionPolicy::Deny,
        ] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(
                Arc::clone(&client),
                RunSessionStart::Attach {
                    session_id: "mine".to_string(),
                },
                policy,
                false,
            );
            flush().await;
            client.emit(&session_event(
                "other",
                EventKind::PermissionRequest,
                json!({"requestId": "same-id", "tool": "foreign"}),
            ));
            flush().await;
            assert!(harness.errs().iter().all(|s| !s.contains("approve?")));
            assert!(client.find("permission.decision").is_none());
            client.emit(&session_event(
                "mine",
                EventKind::PermissionRequest,
                json!({"requestId": "same-id", "tool": "own"}),
            ));
            for kind in [EventKind::PermissionWithdrawn, EventKind::ApprovalResolved] {
                client.emit(&session_event(
                    "other",
                    kind,
                    json!({"requestId": "same-id", "userId": "u", "decision": "allow"}),
                ));
            }
            flush().await;
            if matches!(policy, PermissionPolicy::Prompt) {
                harness.line("yes");
                flush().await;
            }
            assert_eq!(
                client
                    .sent()
                    .iter()
                    .filter(|c| c["type"] == "permission.decision")
                    .count(),
                1
            );
            assert_eq!(
                client.find("permission.decision").unwrap()["sessionId"],
                json!("mine")
            );
            assert!(client.find("session.input").is_none());
            harness.end().await;
        }
    }

    #[tokio::test]
    async fn an_external_retirement_requires_the_new_id_even_across_an_empty_queue() {
        for delayed in [false, true] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(
                Arc::clone(&client),
                spawn_start(),
                PermissionPolicy::Prompt,
                false,
            );
            flush().await;
            client.emit(&spawned("s-1"));
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({"requestId": "old", "tool": "old"}),
            ));
            if !delayed {
                client.emit(&session_event(
                    "s-1",
                    EventKind::PermissionRequest,
                    json!({"requestId": "New", "tool": "new"}),
                ));
            }
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionWithdrawn,
                json!({"requestId": "old", "reason": "expired"}),
            ));
            harness.line("y");
            flush().await;
            assert!(client.find("permission.decision").is_none());
            assert!(client.find("session.input").is_none());
            if delayed {
                client.emit(&session_event(
                    "s-1",
                    EventKind::PermissionRequest,
                    json!({"requestId": "New", "tool": "new"}),
                ));
            }
            for answer in ["yes", "y \"new\"", "y \"old\""] {
                harness.line(answer);
            }
            flush().await;
            assert!(client.find("permission.decision").is_none());
            assert!(harness
                .errs()
                .last()
                .unwrap()
                .contains("approve? [y \"New\"/N]"));
            harness.line("yes \"New\"");
            flush().await;
            assert_eq!(
                client.find("permission.decision").unwrap()["requestId"],
                "New"
            );
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({"requestId": "last", "tool": "last"}),
            ));
            harness.line("y");
            flush().await;
            assert_eq!(
                client
                    .sent()
                    .iter()
                    .filter(|c| c["type"] == "permission.decision")
                    .count(),
                2
            );
            harness.end().await;
        }
    }

    #[tokio::test]
    async fn foreign_transcript_events_do_not_mix_with_the_attached_session() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "mine".to_string(),
            },
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        for id in ["other", "mine"] {
            client.emit(&session_event(
                id,
                EventKind::AssistantText,
                json!({"text": id}),
            ));
            client.emit(&session_event(id, EventKind::Error, json!({"message": id})));
        }
        assert!(harness.out().iter().all(|s| !s.contains("other")));
        assert!(harness.errs().iter().all(|s| !s.contains("other")));
        assert!(harness.out().iter().any(|s| s.contains("mine")));
        harness.end().await;
    }

    #[tokio::test]
    async fn stale_denials_do_not_rearm_bare_approval_and_retired_explicit_answers_are_not_chat() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        for id in ["A", "B", "C"] {
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({"requestId": id, "tool": id}),
            ));
        }
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({"requestId": "A"}),
        ));
        harness.line("n");
        harness.line("y");
        flush().await;
        let decisions: Vec<_> = client
            .sent()
            .into_iter()
            .filter(|c| c["type"] == "permission.decision")
            .collect();
        assert_eq!(decisions.len(), 1);
        assert_eq!(decisions[0]["requestId"], "B");
        assert_eq!(decisions[0]["decision"], "deny");
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({"requestId": "C"}),
        ));
        harness.line("yes \"C\"");
        flush().await;
        assert!(client.find("session.input").is_none());
        harness.end().await;
    }

    /// `session-client.test.ts`: "auto-allows and auto-denies permission requests per policy".
    #[tokio::test]
    async fn a_policy_of_allow_or_deny_answers_every_request_without_asking() {
        for (policy, wire) in [
            (PermissionPolicy::Allow, "allow"),
            (PermissionPolicy::Deny, "deny"),
        ] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(Arc::clone(&client), spawn_start(), policy, false);
            flush().await;
            client.emit(&spawned("s-1"));
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            ));
            flush().await;
            assert_eq!(
                client.find("permission.decision"),
                Some(json!({
                    "type": "permission.decision", "sessionId": "s-1", "requestId": "r-1",
                    "userId": "u", "decision": wire, "scope": "once",
                }))
            );
            harness.end().await;
        }
    }

    /// `session-client.test.ts`: "prompt policy consumes the next input line as the answer" and
    /// "prompt policy sends deny when the answer is 'n'".
    #[tokio::test]
    async fn the_prompt_policy_consumes_the_next_line_and_never_sends_it_as_input() {
        for (answer, wire) in [("y", "allow"), ("n", "deny")] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(
                Arc::clone(&client),
                spawn_start(),
                PermissionPolicy::Prompt,
                false,
            );
            flush().await;
            client.emit(&spawned("s-1"));
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            ));
            flush().await;
            assert!(harness.errs().iter().any(|line| line.contains("approve?")));
            harness.line(answer);
            flush().await;
            assert_eq!(
                client.find("permission.decision"),
                Some(json!({
                    "type": "permission.decision", "sessionId": "s-1", "requestId": "r-1",
                    "userId": "u", "decision": wire, "scope": "once",
                }))
            );
            // The answer was consumed as the answer, not sent as session input.
            assert_eq!(client.find("session.input"), None);
            harness.end().await;
        }
    }

    /// `session-client.test.ts`: "takes the y/N prompt back when the request is withdrawn".
    ///
    /// Without this, the next line the user typed — a message, most likely, since they have given
    /// up waiting — is eaten as a decision for an id that is no longer pending, refused by the
    /// daemon, and gone with nothing on screen to say where.
    #[tokio::test]
    async fn a_withdrawn_request_takes_the_prompt_back_and_says_so() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-1", "tool": "Bash" }),
        ));
        flush().await;
        assert!(harness.errs().iter().any(|line| line.contains("approve?")));

        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({
                "requestId": "r-1", "cause": "expired",
                "reason": "nobody answered within 600s, so Bash was refused",
            }),
        ));
        flush().await;
        assert!(
            harness
                .errs()
                .iter()
                .any(|line| line.contains("withdrawn")
                    && line.contains("nobody answered within 600s"))
        );

        harness.line("y");
        flush().await;
        assert_eq!(client.find("permission.decision"), None);
        assert!(
            client.find("session.input").is_none(),
            "a stale approval is not chat input"
        );
        harness.line("continue the task");
        flush().await;
        assert_eq!(
            client.find("session.input").unwrap()["text"],
            "continue the task"
        );
        harness.end().await;
    }

    /// A withdrawal for a **different** request must leave the parked answer armed. The
    /// TypeScript compares ids before clearing (`session-client.ts:107`); collapsing the two
    /// variables into one field must not lose that comparison.
    #[tokio::test]
    async fn a_withdrawal_for_another_request_leaves_this_prompt_armed() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-mine", "tool": "Bash" }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({ "requestId": "r-someone-else", "reason": "expired" }),
        ));
        flush().await;
        harness.line("y");
        flush().await;
        assert_eq!(
            client
                .find("permission.decision")
                .map(|c| c["requestId"].clone()),
            Some(json!("r-mine")),
            "the parked answer still belongs to r-mine"
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "unsubscribes even when connect() rejects".
    #[tokio::test]
    async fn a_refused_connect_still_unsubscribes_so_a_late_event_reaches_nothing() {
        let client = Arc::new(FakeTransport {
            connect_error: Some("refused".to_string()),
            ..FakeTransport::default()
        });
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        let err = harness.end_with_error().await;
        assert!(format!("{err}").contains("refused"), "{err}");

        client.emit(&session_event(
            "s-1",
            EventKind::AssistantText,
            json!({ "text": "leaked" }),
        ));
        assert!(
            harness.out().is_empty(),
            "the handler must have been dropped"
        );
        assert!(
            *client.closed.lock().expect("closed"),
            "and the transport closed"
        );
    }

    /// #995 §1: a listener that cannot prove it holds the token gets neither the token nor any
    /// command, and the run fails with the identity error rather than spawning.
    #[tokio::test]
    async fn an_impostor_on_the_daemon_port_never_receives_the_token() {
        let client = Arc::new(FakeTransport {
            impostor_key: Some("a-guess".to_string()),
            ..FakeTransport::default()
        });
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        let err = harness.end_with_error().await;
        assert!(
            err.to_string()
                .contains("could not prove it is the CADRE daemon"),
            "{err}"
        );
        assert!(client.sent().is_empty(), "{:?}", client.sent());
        let handshake = client.handshake.lock().expect("handshake").clone();
        assert!(
            handshake
                .iter()
                .all(|frame| !frame.to_string().contains("t-0746")),
            "{handshake:?}"
        );
        assert!(
            handshake
                .iter()
                .any(|frame| frame["type"] == json!("daemon.challenge")),
            "{handshake:?}"
        );
    }

    /// `session-client.test.ts`: "sends client.hello with the provided name before spawning".
    #[tokio::test(start_paused = true)]
    async fn the_hello_carries_the_display_name_and_precedes_the_spawn() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Deny,
            false,
        );
        // A spawn nothing answered, so the run reports it. The order of the two commands — what
        // this test is named for — is unaffected.
        harness.end_with_error().await;
        assert_eq!(
            client.sent()[0],
            json!({
                "type": "client.hello",
                "userId": "u",
                "name": "cli",
                "token": "t-0746",
                "protocolVersion": cadre_transport::PROTOCOL_VERSION,
                "supportedContributionKinds": cadre_protocol::plugin_roster::all_contribution_kinds(),
            })
        );
        assert_eq!(client.sent()[1]["type"], json!("session.spawn"));
    }

    /// `session-client.test.ts`: "acquires the turn on spawn and releases on exit when lock is
    /// set", and "sends no turn commands without lock".
    #[tokio::test]
    async fn the_lease_is_taken_on_spawn_and_handed_back_on_the_way_out_only_with_lock() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Deny,
            true,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        flush().await;
        harness.end().await;
        assert_eq!(
            client.find("turn.acquire"),
            Some(json!({ "type": "turn.acquire", "sessionId": "s-1" }))
        );
        assert_eq!(
            client.find("turn.release"),
            Some(json!({ "type": "turn.release", "sessionId": "s-1" }))
        );

        let quiet = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&quiet),
            spawn_start(),
            PermissionPolicy::Deny,
            false,
        );
        flush().await;
        quiet.emit(&spawned("s-1"));
        flush().await;
        harness.end().await;
        assert_eq!(quiet.find("turn.acquire"), None);
        assert_eq!(quiet.find("turn.release"), None);
    }

    /// An `attach` acquires the lease immediately rather than waiting for a `spawned` that will
    /// never arrive — `session-client.ts:142-143`, the branch the TypeScript suite never reaches.
    #[tokio::test]
    async fn an_attach_with_lock_takes_the_lease_without_waiting_for_a_spawn() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-existing".to_string(),
            },
            PermissionPolicy::Deny,
            true,
        );
        flush().await;
        assert_eq!(
            client.find("turn.acquire"),
            Some(json!({ "type": "turn.acquire", "sessionId": "s-existing" }))
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "prints who decided on an approval_resolved event", and "says
    /// nothing about its own decision".
    #[tokio::test]
    async fn somebody_elses_decision_is_news_and_this_runs_own_is_not() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Deny,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({
                "requestId": "r-1", "userId": "u-2", "name": "Bob",
                "decision": "allow", "scope": "once",
            }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({
                "requestId": "r-2", "userId": "u", "name": "Us",
                "decision": "allow", "scope": "once",
            }),
        ));
        flush().await;
        harness.end().await;
        assert_eq!(harness.out(), vec!["Bob approved r-1".to_string()]);
    }

    /// #893: a decision from a local connection names a claimed identity, and says so.
    #[tokio::test]
    async fn a_local_decision_is_printed_as_unverified() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Deny,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({
                "requestId": "r-1", "userId": "u-2", "name": "Bob",
                "decision": "allow", "scope": "once", "origin": "local",
            }),
        ));
        flush().await;
        harness.end().await;
        assert_eq!(
            harness.out(),
            vec!["Bob (local, unverified) approved r-1".to_string()]
        );
    }

    /// The `denied` half of the same line, and the `String(d.name ?? d.userId ?? "?")` chain —
    /// neither of which the TypeScript suite exercises.
    #[tokio::test]
    async fn a_denial_names_the_decider_falling_back_through_user_id_to_a_question_mark() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Deny,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({ "requestId": "r-1", "userId": "u-2", "decision": "deny" }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({ "requestId": "r-2", "decision": "allow" }),
        ));
        flush().await;
        harness.end().await;
        assert_eq!(
            harness.out(),
            vec!["u-2 denied r-1".to_string(), "? approved r-2".to_string()]
        );
    }

    /// `session-client.test.ts`: "reports turn changes when locking" / "stays quiet about a lock
    /// it is not playing for".
    #[tokio::test]
    async fn turn_changes_are_reported_only_for_a_run_that_is_playing_for_the_lease() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            true,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&turn(Some(("u-2", "Bob"))));
        client.emit(&turn(None));
        flush().await;
        harness.end().await;
        assert_eq!(
            harness.errs(),
            vec!["🔑 held by Bob".to_string(), "🔑 keyboard free".to_string()]
        );

        let quiet = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&quiet),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        quiet.emit(&spawned("s-1"));
        quiet.emit(&turn(Some(("u-2", "Bob"))));
        quiet.emit(&turn(None));
        flush().await;
        harness.end().await;
        assert!(harness.errs().iter().all(|line| !line.contains('🔑')));
    }

    /// The looseness the parity inventory names: `d.phase` is read off a `z.unknown()` payload
    /// with **strict** equality, so a numeric `phase` is not `"spawned"` and the run keeps
    /// waiting. A port that stringified first would adopt a session on `phase: 0`.
    #[tokio::test(start_paused = true)]
    async fn a_phase_that_is_not_the_string_spawned_does_not_start_the_session() {
        for odd in [
            json!(0),
            json!(true),
            json!(["spawned"]),
            json!({ "phase": "spawned" }),
        ] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(
                Arc::clone(&client),
                spawn_start(),
                PermissionPolicy::Allow,
                false,
            );
            flush().await;
            client.emit(&session_event(
                "s-1",
                EventKind::Status,
                json!({ "phase": odd }),
            ));
            harness.line("hello");
            flush().await;
            assert_eq!(client.find("session.input"), None, "phase={odd}");
            // And the run says so on its way out rather than exiting 0 with the line in a buffer.
            harness.end_with_error().await;
        }
    }

    /// `String(d.requestId ?? "")` on a request id that is not a string — the coercion a typed
    /// struct would have refused to perform.
    #[tokio::test]
    async fn a_request_id_of_the_wrong_type_is_stringified_rather_than_dropping_the_event() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": 42, "tool": "Bash" }),
        ));
        flush().await;
        assert_eq!(
            client
                .find("permission.decision")
                .map(|c| c["requestId"].clone()),
            Some(json!("42"))
        );
        harness.end().await;
    }

    // -------------------------------------------------------------------------- issue #181

    /// **The reproduction.** A relay-mode spawn receives one event — the `created` lifecycle its
    /// own `requestId` is stamped on — and from it must attach *before* it sends a line, because
    /// the relay forwards a session-scoped frame only from a client that has joined the room.
    ///
    /// The assertion is on the **order**, not merely on the presence of an attach: an attach that
    /// arrives after the input is the same silent loss with an extra command in front of it.
    #[tokio::test]
    async fn a_relay_spawn_attaches_from_its_own_lifecycle_before_it_sends_a_line() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);

        // Typed while the machine was still starting the session: buffered, not sent.
        harness.line("the first thing the user types");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            None,
            "buffered until a session exists"
        );

        // The only event a spawn client over a relay ever gets.
        client.emit(&created("s-remote", Some(&request_id)));
        flush().await;

        assert_eq!(
            client.find("session.attach"),
            Some(json!({
                "type": "session.attach", "sessionId": "s-remote", "fromSeq": 0,
            })),
            "the spawn client must attach to the session it created"
        );
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-remote", "userId": "u",
                "text": "the first thing the user types", "clientMsgId": "u-0", "mentions": [], "queueWhenBusy": false, "steer": false,
            })),
            "and the line it buffered must reach the session"
        );
        let types = client.types();
        let attach = types
            .iter()
            .position(|kind| kind == "session.attach")
            .expect("an attach");
        let input = types
            .iter()
            .position(|kind| kind == "session.input")
            .expect("an input");
        assert!(
            attach < input,
            "the attach must precede the input, or the relay drops it: {types:?}"
        );
        harness.end().await;
    }

    /// The lease is session-scoped too, so it is subject to the same rule: sent after the attach,
    /// never before.
    #[tokio::test]
    async fn a_relay_spawn_takes_the_lease_only_after_it_has_attached() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            true,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        client.emit(&created("s-remote", Some(&request_id)));
        flush().await;
        let types = client.types();
        let attach = types
            .iter()
            .position(|kind| kind == "session.attach")
            .expect("an attach");
        let acquire = types
            .iter()
            .position(|kind| kind == "turn.acquire")
            .expect("an acquire");
        assert!(attach < acquire, "{types:?}");
        harness.end().await;
    }

    /// **Concurrent spawns.** Every daemon event is a broadcast, so a `created` for somebody else's
    /// request reaches this run too. It must not be adopted — the alternative is two terminals
    /// driving each other's sessions.
    #[tokio::test]
    async fn a_lifecycle_stamped_with_another_request_is_not_this_runs_session() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);

        client.emit(&created("s-somebody-elses", Some("spawn-not-ours")));
        // ...and an unstamped one, from a daemon too old to echo the field at all.
        client.emit(&created("s-unstamped", None));
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.attach"),
            None,
            "neither is this run's session"
        );
        assert_eq!(
            client.find("session.input"),
            None,
            "and nothing was sent to one"
        );

        client.emit(&created("s-ours", Some(&request_id)));
        flush().await;
        assert_eq!(
            client
                .find("session.attach")
                .map(|c| c["sessionId"].clone()),
            Some(json!("s-ours"))
        );
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-ours"))
        );
        harness.end().await;
    }

    /// **The session is adopted once.** A relay-mode spawn attaches on the lifecycle and then
    /// receives the session's replay, which contains the `status: spawned` it would otherwise have
    /// adopted on — a second attach, a second lease, and a second flush of a buffer that is empty
    /// by then.
    #[tokio::test]
    async fn the_replayed_spawned_status_does_not_attach_a_second_time() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            true,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        client.emit(&created("s-remote", Some(&request_id)));
        flush().await;
        // What `session.attach { fromSeq: 0 }` replays.
        client.emit(&spawned("s-remote"));
        // ...and a duplicate lifecycle, which a re-announce on a reconnect would produce.
        client.emit(&created("s-remote", Some(&request_id)));
        flush().await;
        assert_eq!(
            client.all("session.attach").len(),
            1,
            "{:?}",
            client.types()
        );
        assert_eq!(client.all("turn.acquire").len(), 1, "{:?}", client.types());
        harness.end().await;
    }

    /// **The local path is untouched.** A loopback daemon broadcasts every session event to every
    /// connection, so a spawn client is already receiving the stream and an attach would only
    /// replay what it has rendered. It adopts and types; it does not attach.
    #[tokio::test]
    async fn a_local_spawn_adopts_without_attaching_to_what_it_already_receives() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        client.emit(&created("s-local", Some(&request_id)));
        client.emit(&spawned("s-local"));
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.attach"),
            None,
            "a local spawn must not attach"
        );
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-local"))
        );
        harness.end().await;
    }

    /// **Concurrent spawns on one daemon, the local case.** A colleague's session starts first, so
    /// its `created` and its `spawned` both arrive before this run's answer. The `spawned` carries
    /// no correlation, and adopting it would put this terminal's keystrokes into their session.
    ///
    /// This is the hole `run_wrapper` closes with a candidate set; here it is closed by retiring
    /// the fallback once the daemon has shown it stamps the field at all.
    #[tokio::test]
    async fn a_spawned_status_for_somebody_elses_session_is_not_adopted() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);

        // Their session, in the order a daemon broadcasts it.
        client.emit(&created("s-theirs", Some("spawn-theirs")));
        client.emit(&spawned("s-theirs"));
        harness.line("a message meant for our own session");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            None,
            "their spawned status must not make this terminal type into their session"
        );

        client.emit(&created("s-ours", Some(&request_id)));
        client.emit(&spawned("s-ours"));
        flush().await;
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-ours"))
        );
        harness.end().await;
    }

    /// A daemon that echoes no `requestId` at all still works locally, because the `status:
    /// spawned` it broadcasts is the path that has always been there.
    #[tokio::test]
    async fn a_local_spawn_still_adopts_a_spawned_status_from_a_daemon_that_echoes_nothing() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        client.emit(&created("s-local", None));
        client.emit(&spawned("s-local"));
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-local"))
        );
        harness.end().await;
    }

    /// **A refusal is an answer.** A spawn the daemon turned down names a session id the caller has
    /// never heard of, so only the `requestId` attributes it. The run ends non-zero with the
    /// daemon's own sentence rather than waiting out its deadline.
    #[tokio::test]
    async fn a_refusal_stamped_with_this_runs_request_ends_the_run_at_once() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        harness.line("hello");
        flush().await;

        client.emit(&spawn_refusal(
            Some(&request_id),
            "no adapter for vendor claude (id fake)",
        ));
        // The input stream is deliberately still open: a terminal's stdin does not close because
        // the spawn failed, and a run that waited for it would hang with the reason on screen.
        let err = harness.await_error().await;
        assert!(
            matches!(&err, RunSessionError::Spawn(message)
                if message.contains("no adapter for vendor claude")),
            "{err}"
        );
    }

    /// The same refusal, stamped with **another** request: printed, because a session error is
    /// news, and not fatal, because it is not this run's.
    #[tokio::test]
    async fn a_refusal_for_another_spawn_is_printed_and_does_not_end_this_run() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        client.emit(&spawn_refusal(
            Some("spawn-somebody-else"),
            "their spawn failed",
        ));
        flush().await;
        assert!(harness
            .errs()
            .iter()
            .any(|line| line.contains("their spawn failed")));

        // Still alive, and still able to adopt its own session.
        client.emit(&created("s-ours", Some(&request_id)));
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-ours"))
        );
        harness.end().await;
    }

    /// **The exit code.** `echo hi | cadre spawn --machine other` used to exit 0 having put the
    /// line in a buffer nothing ever flushed. A spawn that adopted no session delivered nothing,
    /// and the run has to say so.
    // Paused, like every test here that ends its input on a spawn no daemon answers: the run now
    // waits `SPAWN_DEADLINE` for the answer instead of assuming there is none, so on the clock this
    // would be a minute of real sleeping. Paused time auto-advances once the runtime is idle, which
    // is exactly the state a run waiting on a daemon that will never speak is in.
    #[tokio::test(start_paused = true)]
    async fn input_that_ends_before_a_session_exists_is_reported_rather_than_discarded() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("hi");
        harness.line("are you there");
        flush().await;
        let err = harness.end_with_error().await;
        assert!(
            matches!(&err, RunSessionError::Spawn(message)
                if message.contains("no session") && message.contains("2 lines were discarded")),
            "{err}"
        );
    }

    /// An `attach` whose input ends is an ordinary success — the failure above is a property of a
    /// spawn that never produced a session, not of every run that ends.
    #[tokio::test]
    async fn an_attach_whose_input_ends_is_still_a_success() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-existing".to_string(),
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.end().await;
    }

    /// **A spawn nobody answers must not hang.** The relay drops a frame for a machine whose uplink
    /// is not connected into an empty room: no error, no ack, nothing to wait for. The deadline is
    /// the only thing that turns that into an exit.
    #[tokio::test(start_paused = true)]
    async fn a_relay_spawn_the_machine_never_answers_fails_by_deadline() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("is anybody there");
        flush().await;
        tokio::time::advance(SPAWN_DEADLINE + Duration::from_secs(1)).await;
        let err = harness.await_error().await;
        assert!(
            matches!(&err, RunSessionError::Spawn(message)
                if message.contains("never answered this spawn")),
            "{err}"
        );
    }

    /// The deadline loses to an adoption that lands in the same instant. Its `select!` guard is
    /// evaluated *before* the arm is polled, so a session adopted in between would otherwise be
    /// killed by a timer that was already armed.
    #[tokio::test(start_paused = true)]
    async fn a_session_adopted_as_the_deadline_fires_is_not_reported_as_a_timeout() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);
        // Adopted first, then time jumped past the deadline: the guard was armed for the whole
        // window and must find the session when it wakes.
        client.emit(&created("s-late", Some(&request_id)));
        flush().await;
        tokio::time::advance(SPAWN_DEADLINE * 3).await;
        flush().await;
        assert!(
            !harness.run.is_finished(),
            "an adopted run must survive its own deadline"
        );
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-late"))
        );
        harness.end().await;
    }

    /// ...and a local spawn arms no deadline at all, because there is no silent-drop path for one
    /// to guard and a timer on a working path is a way to break it.
    #[tokio::test(start_paused = true)]
    async fn a_local_spawn_arms_no_deadline() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        tokio::time::advance(SPAWN_DEADLINE * 10).await;
        flush().await;
        assert!(
            !harness.run.is_finished(),
            "a local spawn must keep waiting"
        );
        // ...and still adopts whenever the daemon gets there.
        let request_id = spawn_request_id(&client);
        client.emit(&created("s-local", Some(&request_id)));
        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input").map(|c| c["sessionId"].clone()),
            Some(json!("s-local"))
        );
        harness.end().await;
    }

    // ------------------------------------------------- a pipe that closes before the daemon answers

    /// **The reproduction, measured against a real two-machine relay.**
    /// `echo prompt | cadre spawn` closes stdin in the same breath as it writes the line, while the
    /// spawn it just sent is still a process launch away from being answered. The run used to give
    /// up the instant its input ended: it reported "the spawn produced no session", discarded the
    /// prompt, and left the session the daemon *did* create running with nobody attached to it.
    ///
    /// So the assertion is on delivery, not on the exit code. #181 made this path exit non-zero,
    /// which was right about the outcome and silent about the cause: the run had abandoned a
    /// question it had already asked.
    #[tokio::test(start_paused = true)]
    async fn a_pipe_that_closes_before_the_session_exists_still_delivers_its_line() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);

        harness.line("the only thing the user piped in");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            None,
            "buffered until a session exists"
        );

        // stdin ends here — the whole of `echo prompt | cadre spawn`.
        harness.input = None;
        flush().await;

        // The daemon answers *after* the pipe closed, which is the ordinary case rather than a
        // slow one: closing a pipe costs nothing and launching a vendor CLI costs a process.
        client.emit(&created("s-remote", Some(&request_id)));
        flush().await;

        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-remote", "userId": "u",
                "text": "the only thing the user piped in", "clientMsgId": "u-0", "mentions": [], "queueWhenBusy": false, "steer": false,
            })),
            "the piped line must reach the session the spawn created"
        );
        // **And it must end on the answer, not on the clock.** Paused time auto-advances whenever the
        // runtime is idle, so a run whose wait nothing ever wakes still finishes this test — it just
        // finishes `SPAWN_DEADLINE` later, having reached the same state check. Without this the
        // assertion above would hold even if `adopt` never notified `settled`. (Raised by an
        // independent review.)
        let before = tokio::time::Instant::now();
        (&mut harness.run)
            .await
            .expect("join")
            .expect("the run must succeed");
        assert!(
            tokio::time::Instant::now() - before < SPAWN_DEADLINE,
            "the run waited out the deadline instead of waking on the adoption"
        );
    }

    /// The same race on the failing side, and the reason it is worth fixing rather than merely
    /// tolerating: the daemon knows exactly why it could not start the vendor, and a piped run threw
    /// that sentence away in favour of a generic one. Measured on a machine with no Codex on PATH —
    /// interactively `cadre spawn --vendor codex` names the missing binary, and through a pipe it
    /// said only "the spawn produced no session".
    ///
    /// Local transport, not relay: the loopback daemon armed no deadline at all, so this is the path
    /// that had nothing to wait on it.
    #[tokio::test(start_paused = true)]
    async fn a_refusal_that_lands_after_the_pipe_closed_is_the_error_the_user_gets() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        let request_id = spawn_request_id(&client);

        harness.line("do some work");
        flush().await;
        harness.input = None;
        flush().await;

        client.emit(&spawn_refusal(
            Some(&request_id),
            "Codex CLI was not found on PATH (looked for codex).",
        ));

        let before = tokio::time::Instant::now();
        let err = (&mut harness.run)
            .await
            .expect("join")
            .expect_err("the run must reject");
        assert!(
            matches!(&err, RunSessionError::Spawn(message)
                if message.contains("Codex CLI was not found on PATH")),
            "the daemon's own sentence, not a paraphrase: {err}"
        );
        assert!(
            tokio::time::Instant::now() - before < SPAWN_DEADLINE,
            "the refusal must wake the wait, not merely outlast it"
        );
    }

    /// The bound. Waiting past the pipe must not become a hang for the failure mode the deadline was
    /// written for — a spawn nobody ever answers — and that failure mode is now reachable on the
    /// loopback path too, because this is where the wait was added.
    #[tokio::test(start_paused = true)]
    async fn a_pipe_that_closes_on_a_spawn_nobody_answers_still_ends() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("is anybody there");
        flush().await;
        harness.input = None;

        // **Still pending well before the deadline**, which is the half that fails against the old
        // behaviour: that returned this same error the instant stdin closed, so asserting only the
        // message would pass without any wait at all. (Raised by an independent review.)
        assert!(
            tokio::time::timeout(SPAWN_DEADLINE / 2, &mut harness.run)
                .await
                .is_err(),
            "the run must still be waiting for an answer, not have concluded there is none"
        );

        tokio::time::advance(SPAWN_DEADLINE).await;
        let err = (&mut harness.run)
            .await
            .expect("join")
            .expect_err("the run must reject");
        assert!(
            matches!(&err, RunSessionError::Spawn(message) if message.contains("1 line")),
            "the discarded line is still worth naming when nothing ever answered: {err}"
        );
    }

    /// **A pipe that closes waits the same minute as a terminal, so it must get the same sentence.**
    ///
    /// Measured against a real relay with the far machine's daemon stopped: `echo x | cadre spawn
    /// --machine <offline>` waited the full deadline — the wait added for a piped spawn — and then
    /// reported "the spawn produced no session", while the identical run with stdin held open
    /// reported the cause and what to check. Same failure, same duration, and the worse message went
    /// to the scripted path where nobody is watching.
    #[tokio::test(start_paused = true)]
    async fn a_pipe_that_outlasts_the_deadline_is_told_the_machine_never_answered() {
        let client = Arc::new(FakeTransport::relay());
        let mut harness = start(
            Arc::clone(&client),
            spawn_start(),
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        harness.line("typed at a machine that is not there");
        flush().await;
        harness.input = None;

        tokio::time::advance(SPAWN_DEADLINE + Duration::from_secs(1)).await;
        let err = (&mut harness.run)
            .await
            .expect("join")
            .expect_err("the run must reject");
        assert!(
            matches!(&err, RunSessionError::Spawn(message)
                if message.contains("never answered this spawn")),
            "the deadline's own sentence, not the generic one: {err}"
        );
    }

    /// **An attach that could never send anything says so, instead of exiting 0.**
    ///
    /// The relay drops a session-scoped frame it cannot seal, and it can only seal one for a session
    /// whose machine published a key grant — which a machine does only for a session it is serving.
    /// So an attach to a session that has ended is discarded before it reaches the wire, the machine
    /// never gets to answer `unknown session`, and nothing ever arrives to wait for. Measured against
    /// a real relay, `cadre attach` on such a session wrote nothing to either stream and exited 0.
    ///
    /// `cadre-forwarder`'s ignored `a_refusal_about_a_session_the_machine_lacks_still_reaches_the_asker`
    /// records the other half — that the refusal cannot cross the relay — and why.
    #[tokio::test(start_paused = true)]
    async fn an_attach_with_no_key_for_its_session_is_refused_rather_than_silent() {
        let client = Arc::new(FakeTransport::relay_without_the_session_key());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-ended".to_string(),
            },
            PermissionPolicy::Allow,
            false,
        );

        let err = harness.await_error().await;
        assert!(
            matches!(&err, RunSessionError::Attach(message)
                if message.contains("no key for it arrived")
                    && message.contains("cadre ps")),
            "it must name what happened and where to look: {err}"
        );
        // And it must not have sent the attach it could not seal.
        assert_eq!(client.find("session.attach"), None, "{:?}", client.types());
    }

    /// The control: a relay that *does* hold the key attaches immediately, with no wait to speak of.
    #[tokio::test(start_paused = true)]
    async fn an_attach_whose_key_is_present_does_not_wait() {
        let client = Arc::new(FakeTransport::relay());
        let before = tokio::time::Instant::now();
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-live".to_string(),
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        assert_eq!(
            client
                .find("session.attach")
                .map(|c| c["sessionId"].clone()),
            Some(json!("s-live"))
        );
        // Under one poll interval, which is what "did not wait" means here: the loop sleeps in 20ms
        // steps, so anything below that proves it never slept once. Not zero — `flush` yields, and
        // paused time advances a little for that on its own. (Bound suggested by an independent
        // review; zero was too strict for the harness rather than for the code.)
        assert!(
            tokio::time::Instant::now() - before < Duration::from_millis(20),
            "a ready scope must not be waited on: {:?} passed",
            tokio::time::Instant::now() - before
        );
        harness.end().await;
    }

    /// The path the poll is actually for: not ready, then ready, and the attach goes out once it is.
    /// Without this the loop could be replaced by a single check and both other tests would pass.
    /// (Raised by an independent review.)
    #[tokio::test(start_paused = true)]
    async fn an_attach_waits_for_a_key_that_arrives_and_then_sends() {
        let client = Arc::new(FakeTransport::relay_without_the_session_key());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach {
                session_id: "s-soon".to_string(),
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        assert_eq!(
            client.find("session.attach"),
            None,
            "nothing sent while unready"
        );

        client.grant_the_session_key();
        flush().await;
        // Paused time advances only as the poll sleeps, so this is the loop noticing.
        tokio::time::advance(Duration::from_millis(40)).await;
        flush().await;

        assert_eq!(
            client
                .find("session.attach")
                .map(|c| c["sessionId"].clone()),
            Some(json!("s-soon")),
            "the attach must go out once the key is there: {:?}",
            client.types()
        );
        harness.end().await;
    }

    /// Two runs mint two ids. Stated as a test because the whole correlation rests on it, and a
    /// constant would satisfy every other assertion in this file.
    #[test]
    fn every_spawn_mints_its_own_request_id() {
        let first = mint_request_id();
        let second = mint_request_id();
        assert_ne!(first, second);
        assert!(first.starts_with("spawn-"), "{first}");
    }

    #[test]
    fn the_yes_pattern_is_anchored_and_case_insensitive() {
        for yes in ["y", "Y", "yes", "YES", "  yes  ", "\tY\n"] {
            assert!(is_yes(yes), "{yes:?}");
        }
        for no in ["n", "", "yep", "y please", "why", "ye"] {
            assert!(!is_yes(no), "{no:?}");
        }
    }
}
