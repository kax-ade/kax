//! The session: one `claude` child, its two framed streams, and the correlation maps that make
//! request/response work in both directions at once.
//!
//! # Shape of the thing
//!
//! ```text
//!                    ┌──────────────── Session (Clone, Arc<Inner>) ─────────────────┐
//!   caller ─send─────▶ to_child: mpsc<OutFrame> ─▶ writer task ──▶ child stdin       │
//!   caller ─respond──▶      (sync, never awaits)         │                           │
//!   caller ─interrupt▶ pending_control: id → oneshot ◀── reader task ◀── child stdout│
//!                    │ pending_perms:   id ↔ tool_use_id  ▲                          │
//!   caller ─close────▶ shutdown: watch<bool> ─────────────┘                          │
//!   caller ◀─events──── events: mpsc<Event> ◀────────────┘                           │
//!                    └──────────────────────────────────────────────────────────────┘
//! ```
//!
//! Two tasks, no locks held across an `.await`, and every map is drained on teardown. The
//! properties that matter, and why each is arranged the way it is:
//!
//! - **Answering a permission never blocks and never awaits.** [`Session::respond_permission`] is
//!   a plain `fn`: it resolves the key, serializes, and pushes onto an unbounded channel. That is
//!   what "resolvable out-of-band and arbitrarily late" costs — the decision arrives on some other
//!   task, possibly from another machine, possibly minutes later, and it must not need a runtime
//!   context or an await point to be delivered. The rejected alternative, an `async fn` that waits
//!   for the write to flush, would put the human's answer behind the child's stdin backpressure.
//!   The price of not waiting is that `Ok` means *queued*; the compensating half is that every
//!   queued decision is recorded as **in flight** before it is queued and cleared only when the
//!   write returns, so one whose delivery cannot be shown comes back as an
//!   [`Event::PermissionCancelled`] rather than being silently assumed to have landed. Recorded
//!   before rather than after, because a record made by whichever task discovers the loss is a
//!   handoff, and every ordering of that handoff has an interleaving that drops it — three review
//!   rounds of narrowing that window proved it could not be narrowed away. `Err` is the mirror of
//!   the same promise: the correlation entry is
//!   consumed only once the line is queued, so an answer the queue refuses leaves the ask exactly as
//!   it was — still answerable if the refusal was spurious, still withdrawable by teardown if not.
//!
//! - **Neither queue is bounded, and that is a decision.** Backpressure on the event channel would
//!   park the reader in `send` — and the reader is also the only task that dispatches control
//!   responses, so a caller awaiting `interrupt()` without concurrently draining events would wait
//!   for an answer that can no longer be delivered. The memory bound belongs to the consumer, which
//!   is the only party that knows what it can afford to keep. Fenced by
//!   `a_control_request_settles_while_the_consumer_never_drains_events`.
//!
//! - **Teardown happens in exactly one place — when the reader stops.** So everything that can end
//!   a session has to be able to *stop the reader*: the child's stdout closing does it, and for the
//!   two cases where nothing ever will (a failed stdin, and a transport with no child whose output
//!   half stays open) the `shutdown` watch does. Half a teardown — the version that released
//!   control waiters and left prompts live, the child running and `Closed` unemitted — is worse
//!   than none, because it looks like a working session.
//!
//! - **Nothing waits forever on a dead child.** When the reader loop ends it drains
//!   `pending_control` (every waiter gets [`ClaudeError::ControlRequestAbandoned`]) and
//!   `pending_perms` (every prompt gets a
//!   [`Event::PermissionCancelled`] with [`PermissionCancelReason::SessionEnded`]). A hang here is
//!   indistinguishable from a slow model, which is exactly why it has to be impossible rather than
//!   unlikely.
//!
//! - **Inbound control requests we cannot serve are answered, not dropped.** The CLI blocks on
//!   them. Silence would look like a stalled tool call. The same rule covers an ask this crate has
//!   to evict from its index and one nobody is left to approve: both are answered *closed*.
//!
//! - **The plumbing is bounded; the human is not.** Both directions of this protocol can leave
//!   somebody waiting, and issue #142 is the decision about which of them gets a deadline. They are
//!   not the same case and do not get the same answer:
//!
//!   *Outbound* — [`Session::control_request`], i.e. `initialize`, `interrupt`, `set_model` — is
//!   machine-to-machine RPC with a machine on the other end, and a stranded waiter there is a
//!   permanent silent hang inside the daemon. It had no bound at all: the crate documented one as
//!   the caller's job, and not one caller in the workspace applied it. So the bound lives here now
//!   ([`SessionTuning::control_timeout`]), it is mandatory rather than optional, and when it fires
//!   it says which subtype and which `request_id` it was waiting for.
//!
//!   *Inbound* — a `can_use_tool` ask, answered by [`Session::respond_permission`] — is a **human**
//!   decision, routed by CADRE to whoever is allowed to make it, possibly on another continent. The
//!   CLI imposes no deadline on it (measured: an `allow` 70 s late was accepted and the tool ran),
//!   so neither does this crate.
//!
//!   The two are not one rule applied twice; they are two rules, and conflating them is how the
//!   wrong fix gets built. **Outbound: this layer owns the round trip, so this layer bounds it** —
//!   nothing underneath will ever end the wait, which is exactly why it could last forever.
//!   **Inbound: a deadline exists only where a layer underneath already forces one** — on the PTY
//!   path Claude kills its own hook at 900 s and then falls through to running the tool, so
//!   `cadre-adapter`'s gate must deny first and does, at 600 s; nothing forces an answer here, so
//!   nothing here invents one.
//!
//!   What that costs is stated rather than hidden: an ask nobody answers holds its tool call until
//!   something other than a clock ends it — the CLI cancelling it, a later ask superseding it, the
//!   consumer going away (both answered *closed*, above), or teardown. That is the fail-safe
//!   direction — the tool does not run — and the session is still stoppable, which is what makes it
//!   a stall rather than a hang.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch, Notify};

use crate::error::{ClaudeError, CwdProblem, Result};
use crate::options::ClaudeOptions;
use crate::permission::{PermissionCancelReason, PermissionKey, PermissionResult};
use crate::wire::{
    self, CanUseToolRequest, ControlOutcome, ControlRequestBody, Inbound, Message, Outbound,
    OutboundControlResponse, UserInput,
};

/// The last N bytes of the child's stderr kept for error messages.
///
/// 8 KiB, matching the order of magnitude the vendor SDK keeps. The reason for a bounded tail
/// rather than the whole thing: a child that fails at startup writes a paragraph, and a child that
/// runs for an hour with a noisy hook writes megabytes. Only the former is diagnostic, and it is
/// always at the end.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

/// The permission modes under which the CLI answers tool permissions **itself**.
///
/// `bypassPermissions` skips the gate for every tool; `acceptEdits` skips it for the file-editing
/// ones, which are the tools CADRE most wants a human on. Both mean a `can_use_tool` frame that
/// never arrives, which is indistinguishable from a session where nothing needed approval — so both
/// are reported as [`Event::PermissionGateDisabled`] when the CLI announces them on `system/init`.
///
/// `auto` lets the CLI's own classifier approve tool calls (#893), so it answers for itself too.
///
/// `default` and `plan` are absent deliberately: neither runs a tool without asking. So is
/// `dontAsk`, which turns what would have been a prompt into a *denial*, not an approval.
const UNGATED_PERMISSION_MODES: &[&str] = &["bypassPermissions", "acceptEdits", "auto"];

/// How many already-buffered lines the reader will still take after shutdown is requested.
///
/// Generous, because the frames a child flushes on its way out are the end of the transcript;
/// finite, because teardown must not be something a child can postpone by continuing to talk. Only
/// lines that are *already readable* count against it — the drain stops at the first poll that would
/// have to wait.
const SHUTDOWN_DRAIN_LIMIT: usize = 1024;

/// The default bound on one outbound control round trip. See
/// [`ClaudeOptions::control_timeout`](crate::ClaudeOptions::control_timeout) for the number's
/// justification, and the module docs for why the *inbound* (human) direction has no equivalent.
pub const DEFAULT_CONTROL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// The bounds a session enforces on itself.
///
/// A struct rather than two positional `Duration`s on [`Session::over_streams`], because two
/// adjacent parameters of the same type are two parameters that can be swapped silently. Converts
/// from a bare `Duration` — read as the close grace, with the control bound left at
/// [`DEFAULT_CONTROL_TIMEOUT`] — so a caller that has no opinion about the second one does not have
/// to express one.
#[derive(Debug, Clone, Copy)]
pub struct SessionTuning {
    /// How long [`Session::close`] and `teardown` wait for the child before killing it.
    pub close_grace: std::time::Duration,
    /// How long [`Session::control_request`] waits for an answer before reporting
    /// [`ClaudeError::ControlRequestTimedOut`].
    pub control_timeout: std::time::Duration,
}

impl Default for SessionTuning {
    fn default() -> Self {
        SessionTuning {
            close_grace: std::time::Duration::from_secs(5),
            control_timeout: DEFAULT_CONTROL_TIMEOUT,
        }
    }
}

impl From<std::time::Duration> for SessionTuning {
    fn from(close_grace: std::time::Duration) -> Self {
        SessionTuning {
            close_grace,
            ..SessionTuning::default()
        }
    }
}

/// One item of the outbound queue.
///
/// A typed queue rather than the bare `String` it started as, for one reason: a permission decision
/// that does not reach the wire is not a lost write but a lost *answer* — the correlation entry was
/// consumed the moment the line was queued, so no id resolves it and nothing can retry it. Carrying
/// the decision's two ids alongside the line is what lets the writer **clear** it from
/// [`Inner::answers_in_flight`] once the write has actually returned. Anything still on that list is
/// a decision nobody can account for, and teardown withdraws it.
enum OutFrame {
    Line {
        line: String,
        /// `(request_id, tool_use_id)` when this line is a permission decision, so delivering it can
        /// be *confirmed* rather than assumed.
        answer: Option<(String, String)>,
    },
    /// "Close the child's stdin and return." Replaces the earlier empty-line sentinel: a variant
    /// cannot be confused with a frame at all, which the empty string only *nearly* managed.
    Stop,
}

/// A permission request the CLI is waiting on.
#[derive(Debug, Clone)]
pub struct PermissionRequest {
    /// The control-frame id. Answer with this, or with [`PermissionRequest::tool_use_id`] —
    /// [`PermissionKey`] explains why both exist.
    pub request_id: String,
    pub request: CanUseToolRequest,
}

impl PermissionRequest {
    pub fn tool_use_id(&self) -> &str {
        &self.request.tool_use_id
    }
}

/// What a session emits.
#[derive(Debug, Clone)]
pub enum Event {
    /// A conversation message. This is what CADRE's normalizer consumes.
    Message(Message),
    /// A tool wants permission. Nothing runs until [`Session::respond_permission`] is called with
    /// this request's id — or until it is withdrawn.
    PermissionRequest(PermissionRequest),
    /// A pending permission stopped being answerable. Anything showing a prompt for it must be
    /// torn down; a decision made after this arrives is reported as
    /// [`ClaudeError::UnknownPermissionRequest`].
    PermissionCancelled {
        request_id: String,
        tool_use_id: String,
        reason: PermissionCancelReason,
    },
    /// The CLI announced a permission mode under which **it** answers tool permissions, so no
    /// `can_use_tool` frame will be sent and nothing this crate does can intercept one.
    ///
    /// Read off `system/init`, which carries the mode as the CLI actually resolved it. That is the
    /// only trustworthy source: [`ClaudeOptions::setting_sources`](crate::ClaudeOptions::setting_sources)
    /// keeps a machine's `~/.claude/settings.json` out of a session, but the vendor documents that
    /// the *managed* policy tier is still read from disk regardless — so a policy-set
    /// `bypassPermissions` cannot be excluded by any flag, only detected.
    ///
    /// Not fatal here, because a caller may have asked for exactly this. It is reported so that a
    /// caller who did **not** can stop the session before a tool runs unapproved, rather than
    /// discovering the gate was open by noticing that it never fired.
    PermissionGateDisabled { permission_mode: String },
    /// A frame arrived that this crate could not place. The runtime half of the drift alarm —
    /// see the module docs in [`crate::wire`] for the other two halves and what each can prove.
    WireDrift { reason: String, raw: Value },
    /// The child ended. Always the last event; the stream closes immediately after.
    Closed {
        status: Option<String>,
        stderr_tail: String,
    },
}

/// The receiving half of a session's event stream.
///
/// A thin wrapper rather than a raw `mpsc::Receiver` so the channel type is not part of the public
/// contract, and rather than an `impl Stream` so the crate does not depend on `futures` to hide a
/// `recv()` loop.
pub struct Events {
    rx: mpsc::UnboundedReceiver<Event>,
}

impl std::fmt::Debug for Events {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Hand-written because `mpsc::UnboundedReceiver` is not `Debug` in a way worth printing;
        // what a reader of a log wants to know is only how far behind the consumer is.
        f.debug_struct("Events")
            .field("queued", &self.rx.len())
            .finish()
    }
}

impl Events {
    /// The next event, or `None` once the session is finished.
    pub async fn next(&mut self) -> Option<Event> {
        self.rx.recv().await
    }
}

/// The result of an `interrupt` control request.
#[derive(Debug, Clone, Default)]
pub struct InterruptReceipt {
    /// Queued commands that survived the interrupt. Present only on builds advertising
    /// `interrupt_receipt_v1` (this one does); an older build answers with no `response` at all,
    /// which is an empty receipt rather than a failure.
    pub still_queued: Vec<String>,
}

/// Bidirectional index over in-flight permission requests. See [`PermissionKey`].
#[derive(Default)]
struct PermissionIndex {
    by_request: HashMap<String, PendingAsk>,
    by_tool_use: HashMap<String, String>,
}

/// What the index holds for one live ask: the other id, plus the tool input the model proposed.
///
/// **The input rides along with the `request_id` entry rather than in a map of its own.** It is
/// needed for exactly one thing — [`Session::respond_permission`] echoing it back as `updatedInput`
/// on an allow — and the alternative was a second collection keyed by the same ids, which is the
/// shape [`PermissionKey`]'s own docs reject for the mapping: two containers over one set of live
/// asks can disagree about which asks are still live, and the disagreement surfaces as an answer
/// built against an ask that is already closed.
/// **Accepted residue: this is a second copy of the input.** The `PermissionRequest` event handed
/// to the consumer owns the first, so a pending ask costs roughly twice its input while it waits.
/// It is bounded by the number of *unanswered* asks — every entry is released by an answer, an
/// eviction, or teardown's drain — and the CLI blocks on each ask, so the live set is small in
/// practice. The alternative trades that copy for a correctness problem, which is the wrong way
/// round.
#[derive(Debug, Clone)]
struct PendingAsk {
    tool_use_id: String,
    /// The `input` object from the `can_use_tool` frame, verbatim.
    input: Value,
}

/// A live ask located by either id, with the input attached only when the caller asked for it.
struct Resolved {
    request_id: String,
    tool_use_id: String,
    input: Option<Value>,
}

/// An ask evicted from [`PermissionIndex`] by a later one carrying the same `request_id` or the
/// same `tool_use_id`.
#[derive(Debug, Clone)]
struct Superseded {
    request_id: String,
    tool_use_id: String,
    /// The control `request_id` now belongs to the *replacement* ask, so it must not be answered:
    /// an answer addressed to it would resolve a live question instead of the dead one. True only
    /// for the duplicate-`request_id` collision, where the CLI itself reused the id.
    request_id_reused: bool,
}

impl PermissionIndex {
    /// Insert, evicting any stale inverse first, and **report what was evicted**.
    ///
    /// The eviction is not paranoia about the happy path — two live asks never share a
    /// `tool_use_id`. It is about the *unhappy* one: a re-delivered or duplicated ask would leave
    /// `by_tool_use[t] -> r2` while `by_request` still held `r1 -> t`, and then cancelling `r1`
    /// would remove `by_tool_use[t]` and make `r2` permanently unanswerable through the only id a
    /// UI has. Keeping the two maps a strict bijection at every step is what stops "a duplicate
    /// arrived" from becoming "a live ask is unreachable".
    ///
    /// What the bijection costs is the return value. The evicted ask is **still live inside the
    /// CLI**, which is blocked on it: dropping it silently — the first version of this — meant a
    /// tool call that hangs for the life of the session and a human prompt that can no longer be
    /// answered through either id. So eviction is reported, and the caller withdraws the prompt and
    /// answers the CLI closed.
    fn insert(&mut self, request_id: &str, tool_use_id: &str, input: Value) -> Vec<Superseded> {
        let mut superseded = Vec::new();
        if let Some(previous) = self
            .by_tool_use
            .insert(tool_use_id.to_string(), request_id.to_string())
        {
            if previous != request_id {
                if let Some(orphan) = self.by_request.remove(&previous) {
                    superseded.push(Superseded {
                        request_id: previous,
                        tool_use_id: orphan.tool_use_id,
                        request_id_reused: false,
                    });
                }
            }
        }
        let entry = PendingAsk {
            tool_use_id: tool_use_id.to_string(),
            input,
        };
        if let Some(previous) = self.by_request.insert(request_id.to_string(), entry) {
            if previous.tool_use_id != tool_use_id {
                self.by_tool_use.remove(&previous.tool_use_id);
                superseded.push(Superseded {
                    request_id: request_id.to_string(),
                    tool_use_id: previous.tool_use_id,
                    request_id_reused: true,
                });
            }
        }
        superseded
    }

    /// Resolve either id to the pair **without** removing it, cloning the ask's original tool
    /// input only if `want_input`.
    ///
    /// Split out of `take` for one caller: [`Session::respond_permission`] needs both ids to build
    /// the frame, but must not consume the entry until that frame has actually been queued. A
    /// resolve that removed would leave a refused answer with nothing left to report — the entry is
    /// the only thing teardown can withdraw a prompt with.
    ///
    /// The input is what [`Session::respond_permission`] fills `updatedInput` in with on an allow
    /// that did not supply one. It comes from here rather than from the caller because the caller —
    /// the daemon, answering minutes later and possibly from another machine — would otherwise have
    /// to keep the input alive itself, in a map that can disagree with this one.
    ///
    /// The flag is not premature tuning: the clone is a deep copy of model-authored JSON that can
    /// be a whole file's contents, it happens under the `permissions` lock, and on a deny or a
    /// caller-supplied replacement the copy is discarded unused. Cloning unconditionally put that
    /// allocation on the one path — a denial — that never touched the input before (found by an
    /// outside review).
    fn resolve(&self, key: &PermissionKey, want_input: bool) -> Option<Resolved> {
        let (request_id, ask) = self.entry(key)?;
        Some(Resolved {
            request_id,
            tool_use_id: ask.tool_use_id.clone(),
            input: want_input.then(|| ask.input.clone()),
        })
    }

    fn entry(&self, key: &PermissionKey) -> Option<(String, &PendingAsk)> {
        let request_id = match key {
            PermissionKey::Request(id) => id.clone(),
            PermissionKey::ToolUse(id) => self.by_tool_use.get(id)?.clone(),
        };
        let ask = self.by_request.get(&request_id)?;
        Some((request_id, ask))
    }

    /// Remove by either id, returning `(request_id, tool_use_id)`.
    fn take(&mut self, key: &PermissionKey) -> Option<(String, String)> {
        let Resolved {
            request_id,
            tool_use_id,
            ..
        } = self.resolve(key, false)?;
        self.by_request.remove(&request_id);
        // Only when it still points back at us. Without the check, removing one entry could evict
        // a *different* live ask's inverse — see `insert`.
        if self
            .by_tool_use
            .get(&tool_use_id)
            .is_some_and(|r| *r == request_id)
        {
            self.by_tool_use.remove(&tool_use_id);
        }
        Some((request_id, tool_use_id))
    }

    fn drain(&mut self) -> Vec<(String, String)> {
        let out: Vec<(String, String)> = self
            .by_request
            .drain()
            .map(|(request_id, ask)| (request_id, ask.tool_use_id))
            .collect();
        self.by_tool_use.clear();
        out
    }
}

struct Inner {
    to_child: mpsc::UnboundedSender<OutFrame>,
    pending_control: Mutex<HashMap<String, oneshot::Sender<ControlOutcome>>>,
    permissions: Mutex<PermissionIndex>,
    /// Permission decisions that have been committed but not yet **confirmed on the wire**.
    ///
    /// Written by [`Session::respond_permission`] *before* the line is queued, and removed by the
    /// writer only once `write_all`/`flush` have returned. So the list means exactly one thing at
    /// every instant: "these answers cannot be shown to have reached the CLI." Teardown drains it and
    /// withdraws each entry as [`Event::PermissionCancelled`].
    ///
    /// **The direction is the point, and it took four review rounds to get here.** The three earlier
    /// shapes all had the writer *discover* a loss and park a report somewhere for teardown to pick
    /// up later — first in the caller's imagination, then in `permissions`, then in a list of its own
    /// ordered by [`Inner::writer_done`]. Every one of them had an interleaving where the drain
    /// happened before the filing, because a handoff between two tasks always does. Filing *first*
    /// removes the handoff: the record exists before the operation that might lose it, so a drain at
    /// any instant reports precisely what was outstanding at that instant. The cost is the opposite
    /// error — an answer that lands *after* teardown drained is reported cancelled although it
    /// arrived — and that is the direction this crate already chose everywhere else, because "I am
    /// not sure this was delivered" is recoverable and "it was delivered" when it was not is not.
    ///
    /// A list of its own rather than a hand-back into `permissions`: that index is a *bijection over
    /// live asks*, and an answered ask pushed into it evicts whatever now holds either of its two
    /// ids — a CLI that re-asked under the same `tool_use_id` had its live ask silently deleted by
    /// the record of the answered one. The two collections answer different questions and cannot
    /// share a container. It is also **not deduplicated**: two asks that reused one id pair are two
    /// questions and two prompts, so they are two withdrawals.
    ///
    /// An `Arc` rather than a plain field because the writer holds it directly. Reaching it through
    /// the writer's `Weak<Inner>` would work, but this list must stay writable on exactly the path
    /// where `Inner` is being dropped, and a per-frame `upgrade` is a strong reference in a loop that
    /// awaits — the one thing the `Weak` exists to prevent.
    ///
    /// **It has no cap, and that is accepted residue rather than an oversight.** The only thing that
    /// removes an entry short of teardown is the writer's `write_all`/`flush` *returning*, so a
    /// writer parked forever on a transport that neither drains nor fails — a full stdin pipe whose
    /// child stopped reading, a half-open socket — leaves one entry here per subsequent decision,
    /// growing for as long as the consumer keeps answering. Four facts decide it, in order of
    /// weight:
    ///
    /// - **The same answers are already retained, and more of each.** Every entry but one is
    ///   co-indexed with an [`OutFrame::Line`] still in the unbounded `to_child` queue — put there
    ///   by the same call, removed by the same write — and that frame carries *a clone of this very
    ///   pair* plus the serialised response line: 189 bytes for the smallest decision the crate can
    ///   produce (an `allow` with the recorded ids and no `updatedInput`) against the 66 bytes of
    ///   ids here, and the line grows with the decision body while the pair does not. The exception
    ///   is the frame the writer is parked on, which it owns on its own stack rather than in the
    ///   queue — retained either way, just not there. So capping this list caps the smaller of two
    ///   retentions that appear and vanish together: it changes the constant and not the growth. A
    ///   real memory bound would have to be on the queue, and *Neither queue is bounded, and that is
    ///   a decision* in the module documentation is where that was decided.
    /// - **Growth is consumer-driven, not peer-driven.** Nothing the CLI sends adds an entry; only a
    ///   [`Session::respond_permission`] the consumer chose to make does, and only after the CLI
    ///   asked — so the rate is bounded by the child's ask rate and by the consumer's own answering,
    ///   and no peer can force it. The one path that discards the queue without draining this list —
    ///   a failed write — closes the outbound receiver first ([`refuse_further_frames`]), and from
    ///   that instant every `enqueue` fails, so `respond_permission` takes its own record straight
    ///   back off the list and it stops growing entirely; `request_shutdown` then starts the
    ///   teardown that `mem::take`s what is left.
    /// - **The obvious cap breaks the guarantee the list exists for.** Evicting the oldest entry to
    ///   make room drops a withdrawal, leaving a human prompt open with nothing to close it — the
    ///   precise failure four review rounds built this list to make impossible, fenced by
    ///   `two_decisions_lost_under_one_reused_id_pair_are_two_withdrawals` and by
    ///   `every_unconfirmed_answer_is_withdrawn_however_many_are_queued`.
    /// - **The cap that would keep the guarantee is sound, and is rejected on cost rather than on
    ///   correctness.** Refusing the answer *before* it commits works: `respond_permission` returns
    ///   `Err`, the ask stays in the index, teardown withdraws it from there, and nothing deadlocks
    ///   because that call never awaits. What it costs is a new spurious failure on the one path
    ///   this crate documents as never blocking and never failing for a reason outside the session's
    ///   own state, in exchange for capping the smaller half of a retention the queue beside it
    ///   dominates — and there is no measurement anywhere here that says what the number should be.
    ///   Note that `mutation-sweep.py` fences only the *evicting* variant, because that one is
    ///   unsound; the absence of a mutation for this one is not an endorsement of it.
    ///
    /// What the consumer can do about it, with no new API: stop answering, or [`Session::close`].
    /// Teardown `mem::take`s this list and withdraws every entry, so the residue is bounded by the
    /// lifetime of a session the consumer already owns. Nothing else in the process is holding it.
    answers_in_flight: Arc<Mutex<Vec<(String, String)>>>,
    /// Resolves when the writer task has ended. Awaited by teardown, bounded by
    /// [`Inner::close_grace`], and taken rather than cloned because exactly one teardown runs.
    ///
    /// A `oneshot` nobody sends on: the writer holds the sender and *dropping* it on the way out is
    /// the signal, so the task ending — returning, or unwinding — resolves it without an explicit
    /// step that a future refactor could forget on one path.
    ///
    /// **No longer load-bearing.** It was, in the previous round, and that was the defect: a bounded
    /// wait cannot order a handoff, because a timeout is not the writer finishing. Since
    /// [`Inner::answers_in_flight`] is filed before the write rather than after it, teardown reports
    /// correctly whether the writer has stopped or not. What the wait still buys is *accuracy*: a
    /// writer given the chance to finish confirms the answers it did deliver, so an orderly close
    /// does not withdraw prompts that were answered a millisecond earlier.
    writer_done: Mutex<Option<oneshot::Receiver<()>>>,
    stderr_tail: Arc<Mutex<String>>,
    /// The `initialize` response, once it has arrived.
    initialize_result: Mutex<Option<Value>>,
    /// Woken when [`Inner::initialize_result`] is filled, so a caller can *await* the handshake
    /// instead of polling for it.
    ///
    /// `spawn` fires the handshake without a waiter (see there for why holding a `Session` across
    /// that await would defeat the `Weak`), so before this there was no way to learn the answer had
    /// landed short of re-reading the mutex on a timer. A `Notify` costs nothing when nobody is
    /// waiting and, unlike a `oneshot`, survives [`Session::initialize`] being called again — which
    /// the CLI permits and this crate documents.
    initialize_arrived: Notify,
    /// The `request_id` of the handshake `spawn` fired for us, so the reader can file its answer
    /// without a waiter. See `Session::spawn` for why there is no task holding that waiter.
    auto_initialize_id: Mutex<Option<String>>,
    /// The tasks the CLI reports as running, fed by the reader. See [`crate::tasks`] for why a
    /// session that declares `perTaskStopAffordance` has to be able to name them.
    tasks: Mutex<crate::tasks::TaskTable>,
    /// [`ClaudeOptions::agent_progress_summaries`], kept so a repeated [`Session::initialize`]
    /// sends the handshake `spawn` sent. The CLI keeps the first one's declarations anyway; this
    /// keeps the two frames from disagreeing about what was asked.
    progress_summaries: AtomicBool,
    child: Mutex<Option<tokio::process::Child>>,
    close_grace: std::time::Duration,
    /// The bound on one outbound control round trip. See [`SessionTuning::control_timeout`].
    control_timeout: std::time::Duration,
    /// "Refuse new writes." Set by `close()` **and** by the reader teardown, because a session
    /// whose child is gone must refuse writes just as firmly as one closed on purpose.
    closed: AtomicBool,
    /// "`close()` has finished its work." Separate from `closed` on purpose. Sharing one flag made
    /// `close()` a no-op whenever teardown had already set it — so a child that closed its stdout
    /// but did **not** exit skipped both the grace period and the kill, and could never be
    /// terminated at all. Two questions, two flags.
    ///
    /// Set **after** the child has been waited on or killed, and read under [`Inner::close_lock`],
    /// which is what makes a concurrent `close()` mean "wait for the one in flight" rather than
    /// "assume it worked". The earlier version set a `close_started` flag on entry and returned
    /// `Ok` to every later caller immediately: the session was reported closed while the child was
    /// still alive, and if the first caller was then cancelled, nothing was waiting on the process
    /// at all. That half **is** fenced, by
    /// `a_second_close_waits_for_the_first_rather_than_reporting_success_early`.
    ///
    /// **Honesty note: the split from `closed` is defence in depth and still has no test of its
    /// own.** Once `teardown` was given a bounded wait and a kill, and once every path that sets
    /// `closed` came to route through it, the symptom above stopped being reachable through the
    /// public API — a mutation that reads `closed` here instead makes no test fail (verified by
    /// `mutation-sweep.py`, where it is the one uncovered entry). It is kept because one flag
    /// answering two unrelated questions is what allowed the bug in the first place, and because
    /// the alternative is a `close()` whose contract reads "does its work, unless something else
    /// happened to set a flag". Listed as untested rather than presented as fenced.
    close_done: AtomicBool,
    /// Serializes `close()`. A `tokio::sync::Mutex` because it is held across the grace-period
    /// await; the work under it is bounded by `close_grace` plus a kill. A caller cancelled while
    /// holding it releases it without setting `close_done`, so the next caller does the work
    /// instead of inheriting a half-finished close.
    close_lock: tokio::sync::Mutex<()>,
    /// "Stop reading." The only way to end the reader from outside, and the reason it exists is
    /// that the reader's other two exits — EOF and a read error — are both owned by the *child*.
    /// A session with no child (`over_streams` over a container exec or an ssh channel) and a
    /// session whose stdin has failed both leave the reader parked on a stream nobody will ever
    /// close, which means no teardown: no `Closed`, no released waiters, no cancelled prompts.
    shutdown: watch::Sender<bool>,
}

impl Inner {
    /// Wake the reader so teardown runs. Idempotent, and a no-op once the reader has finished.
    fn request_shutdown(&self) {
        let _ = self.shutdown.send(true);
    }
}

/// A live `claude` session.
///
/// Cheap to clone (`Arc` inside) and every method takes `&self`, because the approval path and the
/// conversation path are different callers in the daemon and neither owns the other.
#[derive(Clone)]
pub struct Session {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Deliberately does not print the pending maps: they hold tool inputs, which are
        // model-authored and can contain file contents. A `Debug` that leaks a session's payload
        // into a log line is how secrets end up in bug reports.
        f.debug_struct("Session")
            .field("closed", &self.inner.closed.load(Ordering::SeqCst))
            .field(
                "pending_control",
                &self
                    .inner
                    .pending_control
                    .lock()
                    .map(|m| m.len())
                    .unwrap_or(0),
            )
            .finish_non_exhaustive()
    }
}

/// Which failure a `spawn` error actually is.
///
/// `Command::spawn` attributes a working directory it could not enter to the *program*, so the raw
/// error cannot be trusted to say which of the two is missing — see [`ClaudeError::SpawnCwd`]. The
/// directory is therefore checked, and only on the failure path: a spawn that works pays for no
/// extra filesystem call, and one that has already failed can afford a `stat`.
///
/// `metadata` rather than `is_dir`, because `is_dir` collapses every reason it could not answer into
/// `false`: a cwd that is a *file*, and a `stat` refused for permissions, would both have been
/// reported as "does not exist". Only the two cases this can actually establish are claimed; anything
/// else leaves the executable as the reported fault, which is the diagnosis this replaces and so is no
/// worse than before. (Raised by an independent review.)
///
/// A race is possible in both directions and neither is guarded: a directory removed between the
/// failed spawn and this check is blamed when the executable may have been at fault, and one created
/// in that window lets the executable be blamed instead. The window is the microseconds after a
/// failure that has already happened. (An earlier comment here claimed the first case fell the other
/// way. It does not.)
///
/// One case is deliberately *not* claimed: a directory that exists but cannot be entered. `stat`
/// succeeds on it while `chdir` fails with `EACCES`, so this returns the executable's message carrying
/// "Permission denied" — still not the whole truth, but not the false claim that the path is absent,
/// and telling the two apart needs more than a `stat`.
fn spawn_failure(options: &ClaudeOptions, source: std::io::Error) -> ClaudeError {
    let problem = options
        .cwd
        .as_ref()
        .and_then(|cwd| match std::fs::metadata(cwd) {
            Ok(found) if found.is_dir() => None,
            Ok(_) => Some(CwdProblem::NotADirectory),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(CwdProblem::Missing),
            // Could not tell. Say nothing new rather than something wrong.
            Err(_) => None,
        });
    match (options.cwd.as_ref(), problem) {
        (Some(cwd), Some(problem)) => ClaudeError::SpawnCwd {
            cwd: cwd.clone(),
            problem,
            source,
        },
        _ => ClaudeError::Spawn {
            path: options.executable.clone(),
            source,
        },
    }
}

/// [`wire::child_env_overrides`], applied to a child about to be spawned.
///
/// **Set whatever the daemon inherited**, and that is a fix (#977). This used to leave
/// `CLAUDE_CODE_ENTRYPOINT` alone when the daemon's own environment already had one — and every
/// shell a Claude Code session opens exports it (`cli` in the terminal UI, `sdk-cli` under
/// `claude -p`). A daemon started from one of those stamped CADRE's own transcripts with the
/// inherited value, so after a restart discovery read CADRE's sessions as a person's terminal
/// session or, worse, as an agent's `claude -p` run and hid them. The *caller's* explicit
/// `ClaudeOptions::env` is applied after this and still wins; only the accident of inheritance
/// is overridden.
fn apply_child_env_overrides(cmd: &mut tokio::process::Command) {
    for (key, value) in wire::child_env_overrides() {
        match value {
            // `env_remove` rather than setting an empty string: the CLI (and Node, for the shim
            // builds) test these for presence, and an empty `DEBUG` is still present.
            None => {
                cmd.env_remove(key);
            }
            Some(v) => {
                cmd.env(key, v);
            }
        }
    }
}

impl Session {
    /// Spawn the executable named by `options` and start driving it.
    ///
    /// Returns once the process exists and the tasks are running — **not** once it is ready. A
    /// failure to launch is reported here; a failure *after* launch (bad flag, missing credential)
    /// arrives as [`Event::Closed`] with the child's stderr tail, because that is when the CLI
    /// reports it.
    ///
    /// `async` despite awaiting nothing: it calls `tokio::spawn` three times, which panics outside
    /// a runtime, and an `async fn` is the signature that makes that requirement obvious at the call
    /// site. (clippy's pedantic `unused_async` flags this; the alternative — a sync `fn` that
    /// panics when called from the wrong place — trades a compile-time hint for a runtime one.)
    pub async fn spawn(options: ClaudeOptions) -> Result<(Session, Events)> {
        let args = options.build_args();
        let mut cmd = tokio::process::Command::new(&options.executable);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Without this, a panicking or cancelled caller leaks a `claude` process that holds an
            // API connection open and keeps writing to a pipe nobody reads. `close()` is the
            // orderly path; this is the one that runs when there is no orderly path.
            .kill_on_drop(true);
        if let Some(cwd) = &options.cwd {
            cmd.current_dir(cwd);
        }
        apply_child_env_overrides(&mut cmd);
        // Caller's environment last, so an explicit override beats ours.
        for (key, value) in &options.env {
            cmd.env(key, value);
        }
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW. Without it a GUI-launched daemon flashes a console window per
            // spawn; the vendor SDK passes Node's `windowsHide` for the same reason.
            // `tokio::process::Command` has its own inherent `creation_flags` on Windows, so the
            // `std::os::windows::process::CommandExt` import that would be needed for a
            // `std::process::Command` is not just unnecessary here — it warns as unused.
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|source| spawn_failure(&options, source))?;
        let stdin = child.stdin.take().expect("stdin was piped");
        let stdout = child.stdout.take().expect("stdout was piped");
        let stderr = child.stderr.take().expect("stderr was piped");

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        tokio::spawn(collect_stderr(stderr, Arc::clone(&stderr_tail)));

        let (session, events) =
            Session::over_streams(stdin, stdout, Some(child), stderr_tail, options.tuning());

        session
            .inner
            .progress_summaries
            .store(options.agent_progress_summaries, Ordering::SeqCst);
        if options.initialize {
            // Fired without waiting: the handshake's *response* is useful (models, commands,
            // account) but a session whose handshake is slow is not a session that failed to
            // spawn, so `spawn` must not block on it.
            //
            // And fired without a **task**, which is the part that took a second attempt. The
            // obvious `tokio::spawn(async move { session.initialize().await })` holds a strong
            // `Session` clone across an await on a response the child may never send — so a child
            // that hangs at startup pins `Inner` forever and defeats the `Weak` above. Instead the
            // request id is recorded and the reader files the answer when it arrives, so nothing
            // is holding anything.
            let request_id = uuid::Uuid::new_v4().to_string();
            *session
                .inner
                .auto_initialize_id
                .lock()
                .expect("init id poisoned") = Some(request_id.clone());
            session.write_frame(&Outbound::ControlRequest {
                request_id,
                request: initialize_request(options.agent_progress_summaries),
            })?;
        }
        Ok((session, events))
    }

    /// Drive a session over an arbitrary duplex instead of a child process.
    ///
    /// This is the seam the scripted tests use: a `tokio::io::duplex` pair lets a test *be* the
    /// CLI and replay recorded frames, including the ones that are painful to provoke from a real
    /// binary (a mid-request death, a cancel racing an answer). It is public rather than
    /// `#[cfg(test)]` because integration tests are a separate crate and cannot see private items
    /// — and because a caller who wants to drive `claude` over something other than a local pipe
    /// (a container exec, an ssh channel) needs exactly this and nothing else.
    pub fn over_streams<W, R>(
        stdin: W,
        stdout: R,
        child: Option<tokio::process::Child>,
        stderr_tail: Arc<Mutex<String>>,
        tuning: impl Into<SessionTuning>,
    ) -> (Session, Events)
    where
        W: AsyncWrite + Send + Unpin + 'static,
        R: AsyncRead + Send + Unpin + 'static,
    {
        let SessionTuning {
            close_grace,
            control_timeout,
        } = tuning.into();
        let (to_child, to_child_rx) = mpsc::unbounded_channel::<OutFrame>();
        let (events_tx, events_rx) = mpsc::unbounded_channel::<Event>();
        let (shutdown, shutdown_rx) = watch::channel(false);
        let (writer_done_tx, writer_done_rx) = oneshot::channel::<()>();
        let answers_in_flight = Arc::new(Mutex::new(Vec::new()));

        let inner = Arc::new(Inner {
            to_child,
            pending_control: Mutex::new(HashMap::new()),
            permissions: Mutex::new(PermissionIndex::default()),
            answers_in_flight: Arc::clone(&answers_in_flight),
            writer_done: Mutex::new(Some(writer_done_rx)),
            stderr_tail,
            initialize_result: Mutex::new(None),
            initialize_arrived: Notify::new(),
            auto_initialize_id: Mutex::new(None),
            tasks: Mutex::new(crate::tasks::TaskTable::default()),
            progress_summaries: AtomicBool::new(false),
            child: Mutex::new(child),
            close_grace,
            control_timeout,
            closed: AtomicBool::new(false),
            close_done: AtomicBool::new(false),
            close_lock: tokio::sync::Mutex::new(()),
            shutdown,
        });

        tokio::spawn(writer_task(
            stdin,
            to_child_rx,
            Arc::downgrade(&inner),
            answers_in_flight,
            writer_done_tx,
        ));
        // A **`Weak`**, and this is the difference between a clean teardown and a permanent leak.
        //
        // With a strong `Arc` the reader keeps `Inner` alive, `Inner` owns the `to_child` sender, the
        // sender keeps the writer alive, the writer never closes the child's stdin, the child never
        // sees EOF, the child never exits, and the reader never reaches EOF. Every clone of the
        // `Session` could be dropped and a `claude` process would sit there forever holding an API
        // connection — with `kill_on_drop` unable to help, because the `Child` lives in the `Inner`
        // that is being kept alive. Measured as a hang in a scripted test before the fix; see
        // `dropping_the_session_closes_the_childs_stdin` in `tests/session.rs`.
        //
        // With a `Weak`: dropping the last `Session` drops `Inner`, which drops the sender (ending
        // the writer, which shuts down stdin) *and* drops the `Child` (whose `kill_on_drop` fires).
        // Either path closes the child's stdout, which wakes the reader out of `next_line()`.
        //
        // The shutdown receiver is passed in rather than read through the `Weak`, for the same
        // reason: upgrading to await it would keep `Inner` alive across exactly the suspension
        // point the `Weak` exists to avoid.
        tokio::spawn(reader_task(
            stdout,
            Arc::downgrade(&inner),
            events_tx,
            shutdown_rx,
        ));

        (Session { inner }, Events { rx: events_rx })
    }

    /// Queue a user turn.
    ///
    /// Not `async`: the frame goes onto an unbounded queue that the writer task drains in order.
    /// A caller that needs to know the CLI *received* it watches the event stream, which is the
    /// only honest acknowledgement anyway — a successful write to a pipe says nothing about the
    /// process on the other end.
    pub fn send_user_message(&self, text: impl Into<String>) -> Result<()> {
        self.write_frame(&Outbound::User(UserInput::text(text)))
    }

    /// Queue an already-shaped input frame.
    ///
    /// The escape hatch for input this crate does not model (content blocks, `shouldQuery: false`,
    /// priorities). Deliberately `Value`-shaped: modelling the whole input union would be a second
    /// copy of the vendor's types with nothing downstream reading it.
    pub fn send_raw(&self, frame: Value) -> Result<()> {
        self.write_line(serde_json::to_string(&frame)?)
    }

    /// Answer a pending tool-permission request.
    ///
    /// Callable from anywhere, at any time, and specifically: **long after the request arrived**.
    /// Verified against a real binary — an `allow` sent 70 s after the ask was accepted and the
    /// tool ran, with no CLI-side deadline in between. That is the property CADRE's multi-human
    /// approval depends on, so it is the property the live test asserts.
    ///
    /// # There is no deadline on this, and #142 decided there is not to be one
    ///
    /// [`Session::control_request`] is bounded and this is not, which is deliberate rather than an
    /// oversight in one of them. That one is RPC to a machine; this one is a person, reached through
    /// whatever routing CADRE does, and "the answer took four minutes because the approver was
    /// asleep" is the case the feature exists to serve. A bound here would convert a slow human into
    /// a denied tool call, and the naive way to build one — expiring the entry in
    /// [`Inner::permissions`] on the control timeout — is fenced by
    /// `a_pending_approval_outlives_the_control_request_bound`.
    ///
    /// The bound that *does* exist in CADRE is on the PTY path, at 600 s, and it exists because
    /// Claude kills its own hook at 900 s and then runs the tool anyway: there, expiry is forced
    /// from below and denying first is the only fail-closed answer. Nothing forces one here, so
    /// there is none.
    ///
    /// Returns [`ClaudeError::UnknownPermissionRequest`] when nothing is pending under that key.
    /// That is a normal outcome, not a bug: the CLI withdraws requests
    /// ([`Event::PermissionCancelled`]) and a human on another machine can lose the race. It is an
    /// error rather than a silent success so the daemon can close the prompt instead of leaving a
    /// dead question on someone's screen.
    pub fn respond_permission(&self, key: PermissionKey, result: PermissionResult) -> Result<()> {
        // Held across the whole function, which is what makes "resolve, queue, *then* consume"
        // atomic: nothing can answer the same ask twice through the window, and nothing can drain
        // the index between the resolve and the commit. Everything under it is non-blocking — two
        // map operations, a `to_string`, and a push onto an unbounded queue — so there is no await
        // point inside the hold and no second lock to order against.
        let mut index = self
            .inner
            .permissions
            .lock()
            .expect("permission index poisoned");
        // The input is only read on the one branch below that needs it, so it is only cloned there.
        let wants_original_input = matches!(
            result,
            PermissionResult::Allow {
                updated_input: None,
                ..
            }
        );
        let Resolved {
            request_id,
            tool_use_id,
            input,
        } = index.resolve(&key, wants_original_input).ok_or_else(|| {
            ClaudeError::UnknownPermissionRequest(match &key {
                PermissionKey::Request(id) => format!("request_id {id}"),
                PermissionKey::ToolUse(id) => format!("tool_use_id {id}"),
            })
        })?;

        // **An allow always carries `updatedInput`, even when the decision was "run it as asked".**
        // The vendor's `PermissionResult` requires the field on the allow branch and its own client
        // satisfies that by returning the input the callback was handed; builds that validate the
        // control response strictly reject `{"behavior":"allow"}` outright, and the ZodError names
        // all three fields of the union rather than the one that is missing, so the failure reads as
        // a broken tool rather than a malformed answer. Newer builds fall back to the original input
        // instead — the same value substituted here — so this is not a behaviour change on them,
        // only the difference between relying on that fallback and not needing it.
        //
        // **Only an object is substituted.** The vendor field is a record, so echoing a
        // `can_use_tool` whose `input` was a scalar, an array or null would turn an answer a lenient
        // build accepts — omitting an optional field, which it fills in from the original input
        // itself — into one that fails validation everywhere. No recorded frame is shaped that way;
        // the guard is here so that if one ever is, this path is no worse than before it existed
        // (found by an outside review).
        let result = match result {
            PermissionResult::Allow {
                updated_input: None,
                updated_permissions,
            } => PermissionResult::Allow {
                updated_input: input.filter(Value::is_object),
                updated_permissions,
            },
            // An explicit `updated_input` is the caller's replacement for what the model proposed
            // (`AgentSession::answer_question` is the one that uses it) and must not be overwritten.
            supplied => supplied,
        };

        // `toolUseID` is echoed because the vendor SDK does (`sdk.mjs`: the result is spread with
        // `toolUseID: e.request.tool_use_id`). It is *not* what correlates the answer — a response
        // sent without it was accepted — but sending what the vendor's own client sends is the
        // cheapest available insurance against a build that starts to care.
        let mut body = serde_json::to_value(&result)?;
        if let Value::Object(map) = &mut body {
            map.insert("toolUseID".into(), Value::String(tool_use_id.clone()));
        }
        let frame = Outbound::ControlResponse {
            response: OutboundControlResponse::Success {
                request_id: request_id.clone(),
                response: Some(body),
            },
        };
        let line = serde_json::to_string(&frame)?;
        let answer = (request_id, tool_use_id);

        // **Recorded as in flight before it is queued.** The commit below consumes the correlation
        // entry — once it is gone no key resolves this ask, so a line that is accepted and then does
        // not reach the wire is a *lost decision* rather than a lost write, and the only thing that
        // can still close the human's prompt is a record of it made in advance. Made in advance
        // specifically: recording it *after* the write failed is a report parked for another task to
        // find, and every ordering of that handoff has an interleaving that drops it. See
        // [`Inner::answers_in_flight`].
        //
        // Nested under the `permissions` lock, which is what makes this atomic against teardown:
        // teardown drains the index first, so an ask is in exactly one of the two collections at
        // every instant a drain can observe — never neither.
        self.inner
            .answers_in_flight
            .lock()
            .expect("in-flight answers poisoned")
            .push(answer.clone());
        if let Err(refused) = self.enqueue(OutFrame::Line {
            line,
            answer: Some(answer.clone()),
        }) {
            // Nothing is committed on this path — the ask stays in the index, where teardown can
            // still withdraw it — so the in-flight record has to go with it. Leaving it would make
            // one question two withdrawals, which is the same defect as no withdrawal at all in a
            // consumer that closes a prompt per event.
            //
            // **Known residue, unchanged by this round and deliberately so.** [`Session::enqueue`]
            // also refuses a frame it *did* queue, when a concurrent `close()` sets `closed` between
            // the send and the re-check — and that line may still land ahead of the shutdown
            // sentinel and be written. Undoing the record here means such an answer is withdrawn at
            // teardown from the index although it arrived. It is the direction this crate chose
            // everywhere (see `write_line`), and it is inert in practice: the caller was handed
            // `Err`, so it has already closed the prompt, and the withdrawal lands on a question
            // nobody is still asking. Making it exact would mean committing on a refusal — a
            // three-way `enqueue` outcome on a path reachable only through a nanosecond-wide
            // cross-thread window, i.e. a change to every write path that no test could fail first.
            let mut in_flight = self
                .inner
                .answers_in_flight
                .lock()
                .expect("in-flight answers poisoned");
            if let Some(at) = in_flight.iter().rposition(|entry| *entry == answer) {
                in_flight.swap_remove(at);
            }
            return Err(refused);
        }
        // **Committed only now**, and the order is the fix from the round before. Consuming the
        // entry first meant a queue that refused the frame — a concurrent `close()`, a stdin already
        // discovered dead — left the caller with an `Err` *and* took away the only thing teardown
        // could withdraw the human's prompt with. Refusing without consuming means the ask stays
        // answerable if the refusal was spurious, and reportable if it was not.
        index.take(&key);
        Ok(())
    }

    /// The `initialize` handshake: models, slash commands, account info.
    ///
    /// Sent automatically by [`Session::spawn`] unless [`ClaudeOptions::initialize`] is off.
    /// Calling it again re-runs the handshake, which the CLI permits.
    pub async fn initialize(&self) -> Result<Value> {
        let response = self
            .control_request(
                "initialize",
                initialize_request(self.inner.progress_summaries.load(Ordering::SeqCst)),
            )
            .await?;
        let value = response.unwrap_or(Value::Null);
        *self
            .inner
            .initialize_result
            .lock()
            .expect("init lock poisoned") = Some(value.clone());
        self.inner.initialize_arrived.notify_waiters();
        Ok(value)
    }

    /// Ask for subagent progress summaries on the next [`Session::initialize`] — what
    /// [`ClaudeOptions::agent_progress_summaries`] does for the handshake `spawn` sends, for a
    /// session built with [`Session::over_streams`]. The CLI honours the first handshake's
    /// declarations, so this matters only before one has been sent.
    pub fn request_progress_summaries(&self, on: bool) {
        self.inner.progress_summaries.store(on, Ordering::SeqCst);
    }

    /// The stored `initialize` response, if it has arrived.
    pub fn initialize_result(&self) -> Option<Value> {
        self.inner
            .initialize_result
            .lock()
            .expect("init lock poisoned")
            .clone()
    }

    /// The `initialize` response, waiting up to `within` for it to arrive.
    ///
    /// [`Session::spawn`] fires the handshake without waiting on it, so a caller that wants the
    /// models, the slash commands or the account block right after a spawn has nothing to await.
    /// This is that await, and it is bounded: a CLI that never answers must cost the caller a
    /// deadline rather than a task that lives as long as the process.
    ///
    /// `None` means the answer had not arrived in time — which also covers a handshake that
    /// *failed* (that path reports [`Event::WireDrift`] and fills nothing in), and a session
    /// spawned with [`ClaudeOptions::initialize`] off, where no handshake was ever sent. All three
    /// are "no list", and none of them is an error: this is supplementary information about a
    /// session that is already running.
    ///
    /// **The subscription is taken before the value is read**, which is the whole of the
    /// correctness argument: [`Notify::notify_waiters`] wakes only waiters that already exist, so
    /// checking first and then waiting would lose an answer that landed in between and stall for
    /// the full timeout on the common fast path.
    ///
    /// **And the value is re-read after a timeout rather than reported as absent.** A deadline is
    /// not evidence that nothing arrived — a notification can be missed by a `Notify` this session
    /// never had a waiter on, and a future version could fill the value without waking anything.
    /// Answering "no list" while holding one would be a lie the caller has no way to check, and the
    /// re-read costs one uncontended lock.
    pub async fn initialize_result_within(&self, within: std::time::Duration) -> Option<Value> {
        let arrived = self.inner.initialize_arrived.notified();
        if let Some(value) = self.initialize_result() {
            return Some(value);
        }
        let _ = tokio::time::timeout(within, arrived).await;
        self.initialize_result()
    }

    /// Stop the turn in flight, leaving the session usable.
    ///
    /// Two measured consequences the caller has to be ready for:
    ///
    /// 1. Any **pending permission request is withdrawn** — the CLI sends
    ///    `control_cancel_request` for it, which surfaces as [`Event::PermissionCancelled`].
    /// 2. The turn ends with `result.subtype = "error_during_execution"` and `is_error: true`.
    ///    That is the interrupt working, not a failure to report as one.
    pub async fn interrupt(&self) -> Result<InterruptReceipt> {
        let response = self
            .control_request("interrupt", json!({"subtype": "interrupt"}))
            .await?;
        // Absent is fine — an older build without `interrupt_receipt_v1` answers with no body, and
        // that is an empty receipt, not a failure. Present-but-unreadable is NOT fine: coercing
        // `{"still_queued": 42}` into an empty list would report "nothing was queued" for a frame
        // we could not read, which is drift disguised as a result.
        let still_queued = match response.as_ref().and_then(|v| v.get("still_queued")) {
            None => Vec::new(),
            Some(Value::Array(items)) => {
                let queued: Vec<String> = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
                if queued.len() != items.len() {
                    return Err(ClaudeError::ControlRequestFailed {
                        subtype: "interrupt".into(),
                        message: format!(
                            "still_queued contains {} entries that are not strings",
                            items.len() - queued.len()
                        ),
                    });
                }
                queued
            }
            Some(other) => {
                return Err(ClaudeError::ControlRequestFailed {
                    subtype: "interrupt".into(),
                    message: format!("still_queued is not an array: {other}"),
                })
            }
        };
        Ok(InterruptReceipt { still_queued })
    }

    /// The tasks the CLI has reported as started and not yet as ended: subagents, workflows,
    /// background shells. Empty until the first `task_started`.
    pub fn running_tasks(&self) -> Vec<crate::tasks::RunningTask> {
        self.inner
            .tasks
            .lock()
            .expect("task table poisoned")
            .snapshot()
    }

    /// Stop one task — for a subagent, `task_id` is its `agentId`.
    ///
    /// The CLI answers once the task is dead and follows with `task_updated {status: killed}` and
    /// `task_notification {status: stopped}`. **It also wakes the parent** for a turn about the
    /// stopped agent (measured, claude 2.1.280): that is the vendor's behaviour for a per-agent
    /// stop, and why [`Session::stop_all_tasks`] is followed by an `interrupt` when the whole
    /// session is being stopped.
    pub async fn stop_task(&self, task_id: &str) -> Result<()> {
        self.control_request(
            "stop_task",
            json!({"subtype": "stop_task", "task_id": task_id}),
        )
        .await?;
        Ok(())
    }

    /// Move foreground work to the background — Ctrl+B in the terminal. With `tool_use_id`, only
    /// the task that `tool_use` block started; without, every foreground task.
    ///
    /// `Ok(false)` only when `tool_use_id` matched no foreground task. The vendor SDK reads an
    /// absent `backgrounded` as `true`, and so does this. A session with background tasks
    /// disabled (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`) refuses, which arrives as `Err`.
    pub async fn background_tasks(&self, tool_use_id: Option<&str>) -> Result<bool> {
        let mut request = json!({"subtype": "background_tasks"});
        if let Some(id) = tool_use_id {
            request["tool_use_id"] = Value::String(id.to_string());
        }
        let response = self.control_request("background_tasks", request).await?;
        Ok(response
            .as_ref()
            .and_then(|v| v.get("backgrounded"))
            .and_then(Value::as_bool)
            .unwrap_or(true))
    }

    /// Stop every running subagent and workflow — and every shell a subagent owns — one
    /// `stop_task` each: what the CLI's own `interrupt` did before this crate declared
    /// `perTaskStopAffordance`, now said explicitly. The parent's own background shells are left
    /// alone, because the vendor's fail-closed interrupt never touched them either (see
    /// [`crate::tasks`]).
    ///
    /// # Swept until nothing new appears, and bounded
    ///
    /// A `stop_task` wakes the parent for a turn, and that turn can spawn another agent while the
    /// sweep is still running — so one snapshot would leave it alive. Each round stops what the
    /// previous rounds had not seen, up to [`STOP_SWEEP_ROUNDS`]. The stops within a round go out
    /// **concurrently** under one [`STOP_SWEEP_BOUND`], because a Stop the person is waiting on
    /// must not wait 120 s per task for a CLI that stopped answering.
    ///
    /// # What counts as a failure
    ///
    /// The CLI **refusing** a stop is not one: the task ended between the snapshot and the request,
    /// which is the outcome Stop wanted. A timeout, a closed session or a CLI that does not know
    /// `stop_task` is, and each is reported in [`StopAllReport::failed`] — an agent that may still
    /// be running is not something to report as stopped.
    pub async fn stop_all_tasks(&self) -> StopAllReport {
        let mut report = StopAllReport::default();
        let mut attempted = std::collections::BTreeSet::new();
        for _ in 0..STOP_SWEEP_ROUNDS {
            let targets: Vec<String> = self
                .running_tasks()
                .into_iter()
                .filter(crate::tasks::RunningTask::is_session_stop_target)
                // Agents before the shells they own: stopping the owner usually ends the shell,
                // and a shell's refusal afterwards is then the benign kind.
                .map(|t| (t.owned_by_subagent, t.task_id))
                .filter(|(_, id)| !attempted.contains(id))
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .map(|(_, id)| id)
                .collect();
            if targets.is_empty() {
                break;
            }
            let mut stops = tokio::task::JoinSet::new();
            for task_id in &targets {
                attempted.insert(task_id.clone());
                let session = self.clone();
                let task_id = task_id.clone();
                stops.spawn(async move {
                    let outcome = session.stop_task(&task_id).await;
                    (task_id, outcome)
                });
            }
            let mut answered = std::collections::BTreeSet::new();
            let _ = tokio::time::timeout(STOP_SWEEP_BOUND, async {
                while let Some(joined) = stops.join_next().await {
                    let Ok((task_id, outcome)) = joined else {
                        continue;
                    };
                    answered.insert(task_id.clone());
                    match outcome {
                        Ok(()) => report.stopped.push(task_id),
                        Err(err @ ClaudeError::ControlRequestFailed { .. })
                            if !err.is_unsupported() =>
                        {
                            report.already_ended.push(task_id);
                        }
                        Err(err) => report.failed.push((task_id, err.to_string())),
                    }
                }
            })
            .await;
            stops.abort_all();
            for task_id in targets.into_iter().filter(|id| !answered.contains(id)) {
                report.failed.push((
                    task_id,
                    format!("no answer within {}s", STOP_SWEEP_BOUND.as_secs()),
                ));
            }
        }
        report
    }

    /// Change the model for subsequent turns without restarting the process — the T0 tier of a
    /// rebind (DESIGN.md §4.1). `None` resets to the session default.
    ///
    /// # What this can and cannot tell you
    ///
    /// It reports the one failure the protocol exposes: a build that does not know the
    /// `set_model` subtype answers `control_response/error` with
    /// `<`[`wire::UNSUPPORTED_SUBTYPE_MARKER`]`>: set_model`, which arrives here as
    /// [`ClaudeError::ControlRequestFailed`] with [`ClaudeError::is_unsupported`] true. That is the
    /// Rust equivalent of the TS adapter's `typeof this.query.setModel !== "function"` throw, and
    /// it exists for the same reason: **a T0 that cannot happen must become a reported T1, never a
    /// silent nothing.**
    ///
    /// It cannot tell you the model *exists*. Measured on claude 2.1.218: `set_model` with
    /// `"no-such-model-xyz"` returned `{"subtype":"success"}` and echoed
    /// `<local-command-stdout>Set model to no-such-model-xyz</local-command-stdout>` as a replayed
    /// user message. The invalid name is not rejected until a turn actually runs. A caller that
    /// needs validation must check against the `models` list from
    /// [`Session::initialize_result`] first — this crate does not do it, because a hardcoded list
    /// here would go stale between vendor releases and start refusing models that work.
    pub async fn set_model(&self, model: Option<&str>) -> Result<()> {
        let mut request = json!({"subtype": "set_model"});
        if let Some(model) = model {
            request["model"] = Value::String(model.to_string());
        }
        self.control_request("set_model", request).await?;
        Ok(())
    }

    /// Change the CLI's own permission mode for subsequent turns, without restarting the process.
    ///
    /// The one mode CADRE reaches for is `plan`, and the reason it needs the *vendor* is that plan
    /// mode is not a permission at all: it changes what the agent does — produce a plan instead of
    /// acting — so no gate of ours can imitate it. Every other CADRE permission mode is answered by
    /// CADRE's own gate ([`crate::ClaudeOptions::gate_tools`]) and never reaches this call.
    ///
    /// # It does not switch the gate off, and must not be used as if it did
    ///
    /// `gate_tools` stays installed across this call, so `can_use_tool` keeps arriving and a human
    /// keeps answering. That is deliberate: `plan` is a narrowing, and a caller that reached for
    /// `bypassPermissions` here would be handing tool permissions to the CLI — which is the state
    /// [`crate::Event::PermissionGateDisabled`] exists to shout about, not one to enter on purpose.
    ///
    /// # What this can and cannot tell you
    ///
    /// Exactly [`Session::set_model`]'s answer, and for the same reason. A build that does not know
    /// the subtype answers `control_response/error` with
    /// `<`[`wire::UNSUPPORTED_SUBTYPE_MARKER`]`>: set_permission_mode`, which arrives as
    /// [`ClaudeError::ControlRequestFailed`] with [`ClaudeError::is_unsupported`] true — so a T0
    /// that cannot happen becomes a reported refusal rather than a silent nothing, and the daemon
    /// can say "this CLI is too old for plan mode" instead of leaving a picker sitting on a mode
    /// the session is not in.
    ///
    /// It cannot tell you the mode took effect on the *model's* behaviour. The CLI also **renames**
    /// what it receives — `crate::ClaudeOptions::permission_mode` records `manual` coming back as
    /// `"default"` on `system/init` — so a caller that needs the resolved value reads the init frame
    /// rather than trusting its own string.
    pub async fn set_permission_mode(&self, mode: &str) -> Result<()> {
        self.control_request(
            "set_permission_mode",
            json!({"subtype": "set_permission_mode", "mode": mode}),
        )
        .await?;
        Ok(())
    }

    /// Send an arbitrary control request and await its response.
    ///
    /// `subtype` is passed separately even though it is inside `request`, because it is what the
    /// error messages name — a failure that says "the set_model control request was refused" is
    /// actionable and one that says "a control request was refused" is not.
    ///
    /// # This is bounded, and the bound is not optional
    ///
    /// The future settles four ways: the CLI answers, the CLI answers unreadably, the session ends,
    /// or [`SessionTuning::control_timeout`] elapses. The fourth used not to exist, and the third is
    /// narrower than it looks — it needs the child to *go away*. A child that stays alive and simply
    /// never answers, or whose answer arrives as a **truncated line** or as a `control_response`
    /// carrying no `request_id`, leaves nothing to attribute and nobody to wake. That is not a
    /// theoretical frame: a non-JSON line on the child's stdout is a mundane misconfiguration (a
    /// plugin's `console.log`, a shell banner) which `a_non_json_line_does_not_end_the_session` pins
    /// as survivable — survivable for the *session*, and until this bound existed, permanent for the
    /// caller. Measured, in `a_control_response_with_no_request_id_is_reported_not_left_pending`.
    ///
    /// The crate used to document that bound as the caller's to apply with
    /// [`tokio::time::timeout`]. Not one caller in this workspace applied it — `initialize`,
    /// `interrupt` from the adapter's `stop()` and the T0 rebind's `set_model` all awaited this
    /// unbounded — which is the argument against optional bounds rather than against those callers.
    /// Wrapping this in a further `timeout` is still safe and still supported; the two compose and
    /// the shorter wins, which is how `stop()` now gives its *courtesy* interrupt two seconds rather
    /// than inheriting a bound sized for a caller who needs the answer.
    ///
    /// **The bound is on the plumbing only.** Nothing here applies to a human answering a tool
    /// permission: that arrives through [`Session::respond_permission`], which is not this function,
    /// is not `async`, and is deliberately unbounded. See the module docs.
    pub async fn control_request(&self, subtype: &str, request: Value) -> Result<Option<Value>> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        // A v4 UUID rather than the vendor SDK's `Math.random().toString(36).substring(2,13)`.
        // The vendor's id is ~57 bits from a non-cryptographic PRNG; ours costs nothing more and
        // cannot collide across a long-lived daemon's sessions. The CLI treats it as an opaque
        // string — it echoes ours back verbatim, verified with the literal id `init-1`.
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.inner
            .pending_control
            .lock()
            .expect("pending control poisoned")
            .insert(request_id.clone(), tx);
        // Armed immediately after the insert, so **every** way out of this function removes the
        // entry: the write failing, the answer arriving, or the caller's future being dropped. The
        // last one is the one that leaked — a `timeout` around `interrupt()` dropped the receiver
        // and left the sender in the map until a response or the session's death, so a child that
        // never answers grew the map by one entry per attempt.
        let _entry = PendingControl {
            inner: &self.inner,
            request_id: &request_id,
        };

        self.write_frame(&Outbound::ControlRequest {
            request_id: request_id.clone(),
            request,
        })?;

        // The bound, and what it does and does not mean.
        //
        // It starts once the frame is *queued*, not once it is written: `write_frame` pushes onto an
        // unbounded queue and the writer drains it on another task, so this measures how long the
        // answer took to come back and not how long the CLI had to produce it. The two differ only
        // when the writer is behind — a parked or wedged stdin — and in that case the request may
        // still be written after this returns. **A timeout therefore says "no answer", never "it did
        // not happen"**; [`ClaudeError::ControlRequestTimedOut`] states that in the place a caller
        // reads it.
        //
        // Timing out drops `rx` and returns, which runs `_entry`'s `Drop` and removes the
        // correlation entry — so a request that timed out cannot be answered later by a straggling
        // response either. It becomes an `Event::WireDrift` for an unknown `request_id`, which is
        // the honest description of a reply to a question nobody is still asking, and is asserted
        // in `a_control_response_with_no_request_id_is_reported_not_left_pending`.
        match tokio::time::timeout(self.inner.control_timeout, rx).await {
            Ok(Ok(ControlOutcome::Success { response, .. })) => Ok(response),
            Ok(Ok(ControlOutcome::Error { error, .. })) => Err(ClaudeError::ControlRequestFailed {
                subtype: subtype.to_string(),
                message: error,
            }),
            // The sender is dropped only by the reader's teardown, which is the child going away
            // with this question unanswered. Never a hang, always a report.
            Ok(Err(_)) => Err(ClaudeError::ControlRequestAbandoned {
                subtype: subtype.to_string(),
            }),
            // A live child that never answered. Named down to the `request_id` because this is the
            // report somebody reads while a session appears to be doing nothing, and "timed out" on
            // its own leaves them exactly where #187 started.
            Err(_) => Err(ClaudeError::ControlRequestTimedOut {
                subtype: subtype.to_string(),
                // Cloned rather than moved: `_entry` still borrows it, and it is what removes the
                // correlation entry on the way out of this very branch.
                request_id: request_id.clone(),
                after: self.inner.control_timeout,
            }),
        }
    }

    /// End the session: close stdin, give the child [`ClaudeOptions::close_grace`] to exit, then
    /// kill it.
    ///
    /// Idempotent. Does **not** interrupt first — that is the caller's decision, because an
    /// interrupt costs a round-trip on a child that is about to die anyway, and CADRE's `stop()`
    /// already issues one explicitly when it wants the turn stopped cleanly.
    ///
    /// The order matters. Closing stdin first is what lets the CLI exit *cleanly* (verified: it
    /// flushes its final frames and exits 0 within ~200 ms). Killing first would leave the
    /// transcript file mid-write, which is the file the mirror/tail path later reads.
    ///
    /// Frames already queued are still delivered: the writer drains its queue in order and only
    /// then sees the shutdown sentinel, so a permission answered microseconds before `close()`
    /// still reaches the CLI. Only *new* writes are refused.
    ///
    /// **Known wart:** this takes the `Child` in order to enforce the grace period, so the
    /// [`Event::Closed`] the reader emits usually carries `status: None` on the orderly path — the
    /// two race and `close()` normally wins. The status matters when a child dies *unexpectedly*,
    /// and in that case the reader owns the `Child` and reports it correctly, so the gap is in the
    /// case where the answer is always "exit 0". Recorded rather than papered over with a shared
    /// status slot that would still lose the race most of the time.
    pub async fn close(&self) -> Result<()> {
        // Idempotent by *waiting*, not by returning early. A second caller that was told `Ok` while
        // the first was still inside the grace period had been told something untrue — and if the
        // first caller was then cancelled, no caller was waiting on the process at all.
        let _closing = self.inner.close_lock.lock().await;
        if self.inner.close_done.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.inner.closed.store(true, Ordering::SeqCst);
        // Ending the writer task is what drops the child's stdin handle and gives the CLI its EOF.
        // There is no explicit "close stdin" call because the writer owns that handle — one owner,
        // so there is nothing to race.
        self.close_writer();

        let mut guard = self.inner.child.lock().expect("child lock poisoned").take();
        if let Some(child) = guard.as_mut() {
            match tokio::time::timeout(self.inner.close_grace, child.wait()).await {
                Ok(Ok(_)) => {}
                // Either the wait failed or the grace expired. Both mean the same thing here: this
                // process is not our problem any more, and a daemon shutting down must not block
                // on a child that will not leave.
                //
                // The kill result is **reported**, not discarded. A failed kill is the one outcome
                // where "the child is gone" is false, and a `close()` that returns `Ok` while a
                // `claude` process survives is exactly the silent lie this crate refuses elsewhere.
                // (An already-exited child is not an error: tokio kills a reaped process happily.)
                _ => child.kill().await?,
            }
        }
        // Ending the read side is the caller's last outstanding obligation, and it is not optional:
        // with a child, its death closes stdout and the reader would have woken anyway; with none —
        // `over_streams` over a container exec or an ssh channel — nothing else ever will, and a
        // session that returned from `close()` without emitting `Closed` leaves a consumer looping
        // on an event stream that never ends. Signalled *after* the child has gone, so an orderly
        // shutdown still reads the frames it flushed on its way out.
        self.inner.request_shutdown();
        self.inner.close_done.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Ends the writer task with an in-band sentinel.
    ///
    /// `UnboundedSender` has no `close()`, and the channel ends only when every sender drops — but
    /// the sender lives in `Inner`, which outlives this call for as long as any clone of the
    /// `Session` exists. The rejected alternative was wrapping the sender in an `Option<Mutex<…>>`
    /// so it could be dropped on demand, which adds a lock to the hot path (`respond_permission`)
    /// to serve one code path that runs once. So the sentinel: [`OutFrame::Stop`], which the writer
    /// treats as "return".
    fn close_writer(&self) {
        let _ = self.inner.to_child.send(OutFrame::Stop);
    }

    fn write_frame(&self, frame: &Outbound) -> Result<()> {
        self.write_line(serde_json::to_string(frame)?)
    }

    /// Queue one line — and refuse to claim success for a line that may have been discarded.
    ///
    /// The re-check after the send is the whole point. `close()` sets `closed` and *then* queues
    /// its shutdown sentinel, so this interleaving exists: we read `closed == false`, `close()`
    /// flips it and queues the sentinel, we queue our line *behind* the sentinel, and the writer
    /// stops at the sentinel without ever writing us. Checking once would return `Ok` for a frame
    /// nobody sent — and when that frame is a permission answer, the daemon believes an approval
    /// was delivered that the CLI never saw.
    ///
    /// Reading the flag again after the send closes that, at the cost of a false negative in the
    /// mirror-image interleaving (our line lands *before* the sentinel and is written, but we still
    /// report `Closed`). That direction is the safe one: "I am not sure this was delivered" is
    /// recoverable; "it was delivered" when it was not is not.
    fn write_line(&self, line: String) -> Result<()> {
        self.enqueue(OutFrame::Line { line, answer: None })
    }

    /// Queue a frame. `Ok` means "queued ahead of any shutdown sentinel"; `Err` means "queued behind
    /// one, refused outright, or not certainly ahead of one".
    ///
    /// That asymmetry is what callers are entitled to lean on. `respond_permission` commits its
    /// correlation entry only on `Ok`, so the false negative [`Session::write_line`] describes costs
    /// a redundant [`Event::PermissionCancelled`] for an answer that did land, while the alternative
    /// — treating an uncertain queue as delivered — costs a human prompt that can never be closed.
    fn enqueue(&self, frame: OutFrame) -> Result<()> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        self.inner
            .to_child
            .send(frame)
            .map_err(|_| ClaudeError::Closed)?;
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        Ok(())
    }
}

/// Removes a control request's correlation entry however the caller leaves.
///
/// Deliberately non-panicking on a poisoned lock: this runs in a `Drop`, and a panic there while the
/// thread is already unwinding aborts the process. A leaked entry is a bounded leak; an abort is the
/// whole daemon.
struct PendingControl<'a> {
    inner: &'a Inner,
    request_id: &'a str,
}

impl Drop for PendingControl<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.inner.pending_control.lock() {
            // Already gone on the normal path: the reader removes the entry when it files the
            // answer. This is the abandoned path.
            pending.remove(self.request_id);
        }
    }
}

/// Drains the outbound queue onto the child's stdin.
///
/// Owns the stdin handle outright, so "close stdin" is expressible as "this task returns" and
/// there is no second owner to race with. [`OutFrame::Stop`] is the shutdown signal.
async fn writer_task<W: AsyncWrite + Unpin>(
    mut stdin: W,
    mut rx: mpsc::UnboundedReceiver<OutFrame>,
    weak: Weak<Inner>,
    // Held directly rather than reached through `weak`, because a decision must stay confirmable on
    // the path where `Inner` is being dropped — and because upgrading per frame would put a strong
    // reference in a loop that awaits.
    answers_in_flight: Arc<Mutex<Vec<(String, String)>>>,
    // Never sent on: teardown is waiting for this to be *dropped*, which is what returning from
    // here does. Named rather than `_` only so it is obvious it must outlive the body.
    _done: oneshot::Sender<()>,
) {
    let mut write_failed = false;
    while let Some(frame) = rx.recv().await {
        let OutFrame::Line { line, answer } = frame else {
            // The shutdown sentinel. Anything still queued behind it will never be written — and
            // needs nothing done about it, because a decision among them was recorded in flight
            // before it was queued and is still on that list for teardown to withdraw.
            refuse_further_frames(&mut rx);
            break;
        };
        // A write failure normally means the child exited, and the reader reports *that* with the
        // exit status and the stderr tail — so the diagnosis is not duplicated here.
        //
        // But "normally" is not "always". Stdin can fail while stdout stays open (a half-closed
        // pipe, an `over_streams` transport whose two directions are independent), and then the
        // reader never wakes on its own. So the failure is *recorded* here and acted on below: not
        // a second diagnosis, just the one thing only this task knows.
        if stdin.write_all(line.as_bytes()).await.is_err()
            || stdin.write_all(b"\n").await.is_err()
            || stdin.flush().await.is_err()
        {
            write_failed = true;
            refuse_further_frames(&mut rx);
            break;
        }
        // The write returned, so this decision is as delivered as a pipe write can prove anything —
        // clear it. **This is the only thing that clears it**, which is what makes the list mean
        // "unconfirmed" rather than "reported lost by whichever task noticed": a decision the write
        // parked on, or that a wedged transport never accepted, simply never gets here and is still
        // on the list whenever teardown looks.
        //
        // One occurrence, not every match: two asks can reuse one id pair, and each is a separate
        // question owed a separate withdrawal.
        if let Some(answer) = answer {
            let mut in_flight = answers_in_flight
                .lock()
                .expect("in-flight answers poisoned");
            if let Some(at) = in_flight.iter().position(|entry| *entry == answer) {
                in_flight.swap_remove(at);
            }
        }
    }
    // Explicit rather than implicit: this is the child's EOF, and it is the only clean way to end
    // a `--input-format stream-json` session.
    let _ = stdin.shutdown().await;

    if let Some(inner) = weak.upgrade() {
        if write_failed {
            inner.closed.store(true, Ordering::SeqCst);
            // The rest — releasing control waiters, cancelling prompts, ending the child, emitting
            // `Closed` — is teardown's job, and teardown runs when the reader stops. Waking it is
            // the whole of this task's remaining responsibility: doing half the teardown here was
            // what left prompts live, the child running and `Closed` never emitted.
            inner.request_shutdown();
        }
    }
}

/// Closes the outbound queue, so a frame enqueued after this point is *refused* rather than added to
/// a queue nobody will read again.
///
/// That refusal is what keeps [`Session::respond_permission`] from committing a correlation entry to
/// a line that can no longer be written: `enqueue` fails, the ask stays in the index, and teardown
/// withdraws it from there.
///
/// What it reads out of the queue it **discards**. It used to harvest the decisions in there, back
/// when a queued answer was only discovered to be lost at this point; now every decision is on
/// [`Inner::answers_in_flight`] from before it was queued, so the frames themselves are nothing but
/// memory — and closing a receiver does not release what is already buffered in it. The writer's
/// next act is `stdin.shutdown()`, which on a wedged transport can park for the life of the process,
/// so "freed when the task ends" is not a bound.
fn refuse_further_frames(rx: &mut mpsc::UnboundedReceiver<OutFrame>) {
    rx.close();
    while rx.try_recv().is_ok() {}
}

/// Parses the child's stdout and dispatches every frame.
async fn reader_task<R: AsyncRead + Unpin>(
    stdout: R,
    weak: Weak<Inner>,
    events: mpsc::UnboundedSender<Event>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut lines = BufReader::new(stdout).lines();
    // "Shutdown has been requested; read what is already here and then stop." Not a plain `break`,
    // because the child flushes its last frames — a `result`, the transcript's own end-of-turn
    // record — and then exits, and `close()` raises the signal the moment it has reaped it. A reader
    // that stopped on the signal alone threw those away; measured, not imagined, by
    // `close_does_not_discard_frames_already_on_the_wire`.
    let mut draining = false;
    let mut drained = 0usize;
    loop {
        // Level-triggered: a signal raised while this task was busy dispatching is still seen.
        draining |= *shutdown.borrow();
        // The only `.await` in this loop happens *before* the `Weak` is upgraded, so the strong
        // reference never spans a suspension point and never keeps `Inner` alive across an idle
        // wait. Everything after the upgrade is synchronous — every dispatch is a channel `send`.
        let read = if draining {
            drained += 1;
            // A zero timeout polls the read exactly once (tokio documents that the inner future is
            // polled first and an immediately-ready one wins regardless of the duration), so this
            // takes what is buffered and gives up the moment there is nothing left. The counter is
            // the other half: without it a child that keeps talking could postpone its own teardown
            // indefinitely, which is the same class of bug as the one being fixed.
            if drained > SHUTDOWN_DRAIN_LIMIT {
                break;
            }
            match tokio::time::timeout(std::time::Duration::ZERO, lines.next_line()).await {
                Ok(read) => read,
                Err(_) => break,
            }
        } else {
            // `biased` so an available line always wins the race against a signal raised in the
            // same breath. `Lines::next_line` is documented cancel-safe, so the losing branch costs
            // nothing — a partially-read line stays in the `Lines` buffer.
            tokio::select! {
                biased;
                read = lines.next_line() => read,
                // Either the flag was set or every `Inner` is gone; both mean "wind up". Handled by
                // going round again in draining mode rather than by breaking here, so the frames
                // already on the wire are not the price of an orderly close.
                _ = shutdown.changed() => {
                    draining = true;
                    continue;
                }
            }
        };
        let line = match read {
            Ok(Some(line)) => line,
            Ok(None) => break,
            // A read error on the child's stdout is the child going away; the teardown below
            // turns it into the one report everybody gets.
            Err(_) => break,
        };
        let Some(inner) = weak.upgrade() else {
            // Every `Session` clone is gone; `Inner`'s drop has already killed the child. `break`
            // rather than `return` so this exits through `teardown` like every other path — a
            // caller who kept `Events` after dropping the `Session` still gets its `Closed`, which
            // is what makes "`Closed` is always the last event" true rather than usually true.
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                // Not fatal. Something wrote to the child's stdout that is not the protocol — a
                // stray `console.log` in a plugin, a shell banner — and the session is otherwise
                // fine. Reported so it is visible, then skipped.
                let _ = events.send(Event::WireDrift {
                    reason: format!("not JSON: {e}"),
                    raw: Value::String(truncate(&line, 512)),
                });
                continue;
            }
        };

        match Inbound::from_value(value) {
            Inbound::KeepAlive => {}
            Inbound::Message(message) => {
                // `system/init` is where the CLI states the permission mode it actually resolved,
                // and it arrives before the first tool call of the session — which makes it the one
                // chance to notice that this session's approvals are being answered by the CLI
                // rather than by a human, *before* anything has run unapproved.
                if let Message::System(system) = &message {
                    inner
                        .tasks
                        .lock()
                        .expect("task table poisoned")
                        .observe(system);
                    if system.subtype == "init" {
                        if let Some(mode) =
                            system.extra.get("permissionMode").and_then(Value::as_str)
                        {
                            if UNGATED_PERMISSION_MODES.contains(&mode) {
                                let _ = events.send(Event::PermissionGateDisabled {
                                    permission_mode: mode.to_string(),
                                });
                            }
                        }
                    }
                }
                let _ = events.send(Event::Message(message));
            }
            Inbound::ControlResponse(response) => {
                let outcome = response.response;
                let pending = inner
                    .pending_control
                    .lock()
                    .expect("pending control poisoned")
                    .remove(outcome.request_id());
                match pending {
                    Some(tx) => {
                        // `send` fails only when the waiter has already gone away (its future was
                        // dropped mid-flight). Nothing to do about that, and nothing lost.
                        let _ = tx.send(outcome);
                    }
                    None => {
                        // The waiterless handshake `spawn` fired: file the answer, and report a
                        // failed handshake rather than swallowing it. Checked before the drift path
                        // because it is the one unmatched response that is entirely expected.
                        let is_auto_initialize = inner
                            .auto_initialize_id
                            .lock()
                            .expect("init id poisoned")
                            .as_deref()
                            == Some(outcome.request_id());
                        if is_auto_initialize {
                            *inner.auto_initialize_id.lock().expect("init id poisoned") = None;
                            match outcome {
                                ControlOutcome::Success { response, .. } => {
                                    *inner.initialize_result.lock().expect("init lock poisoned") =
                                        Some(response.unwrap_or(Value::Null));
                                    // After the value is in place, never before: a waiter woken
                                    // first would re-read the mutex and find it still empty.
                                    inner.initialize_arrived.notify_waiters();
                                }
                                ControlOutcome::Error { error, .. } => {
                                    let _ = events.send(Event::WireDrift {
                                        reason: format!("initialize handshake failed: {error}"),
                                        raw: Value::Null,
                                    });
                                }
                            }
                            continue;
                        }
                        // Otherwise: a response to a request we do not remember. The vendor SDK
                        // keeps a bounded cache of these to cover a race in its own re-attach flow;
                        // we have no re-attach, so an unmatched response can only mean drift, and
                        // saying so is more useful than caching it for a waiter that will never
                        // exist.
                        let _ = events.send(Event::WireDrift {
                            reason: format!(
                                "control_response for unknown request_id {}",
                                outcome.request_id()
                            ),
                            raw: Value::Null,
                        });
                    }
                }
            }
            Inbound::ControlRequest(request) => match request.request {
                ControlRequestBody::CanUseTool(ask) => {
                    let tool_use_id = ask.tool_use_id.clone();
                    let request_id = request.request_id.clone();
                    // The index insert and the publication happen under **one** lock hold. Both are
                    // non-blocking (a map write and an unbounded `send`), so nothing is awaited
                    // while it is held.
                    //
                    // Splitting them opened a real window: the `tool_use_id` is already public by
                    // this point — it arrived on the `assistant` frame's `tool_use` block moments
                    // earlier — so a caller that auto-approves from that block could answer between
                    // the insert and the publish. `respond_permission` would succeed, and *then*
                    // this task would publish an approval prompt for a question already answered.
                    // Holding the lock across both makes the responder wait, so it can only observe
                    // the entry after the event is out.
                    let (superseded, delivered) = {
                        let mut index =
                            inner.permissions.lock().expect("permission index poisoned");
                        // Cloned before `ask` is moved into the event below: the index keeps the
                        // input so an allow can echo it back as `updatedInput` without the answerer
                        // having to hold on to it. See `PendingAsk`.
                        let superseded = index.insert(&request_id, &tool_use_id, ask.input.clone());
                        // Withdrawn *before* the replacement is published, so a UI keyed on the
                        // shared id closes the dead question before it is handed the live one.
                        for evicted in &superseded {
                            let _ = events.send(Event::PermissionCancelled {
                                request_id: evicted.request_id.clone(),
                                tool_use_id: evicted.tool_use_id.clone(),
                                reason: PermissionCancelReason::Superseded,
                            });
                        }
                        let sent = events
                            .send(Event::PermissionRequest(PermissionRequest {
                                request_id: request_id.clone(),
                                request: *ask,
                            }))
                            .is_ok();
                        if !sent {
                            index.take(&PermissionKey::Request(request_id.clone()));
                        }
                        (superseded, sent)
                    };
                    for evicted in superseded {
                        // The CLI is still blocked on the evicted ask, and no id resolves it any
                        // more. Answer it closed — except when the collision was on the
                        // `request_id` itself, where that same id now addresses the *live* ask and
                        // an answer would resolve the wrong question. Then the withdrawal above is
                        // all there is; the CLI supplied the ambiguity and it is the only party
                        // that can end it.
                        if evicted.request_id_reused {
                            continue;
                        }
                        let frame = Outbound::ControlResponse {
                            response: OutboundControlResponse::Success {
                                request_id: evicted.request_id,
                                response: serde_json::to_value(PermissionResult::deny(
                                    "denied: this request was superseded by a later one carrying \
                                     the same tool_use_id, so it can no longer be routed to an \
                                     approver",
                                ))
                                .ok(),
                            },
                        };
                        if let Ok(line) = serde_json::to_string(&frame) {
                            let _ = inner.to_child.send(OutFrame::Line { line, answer: None });
                        }
                    }
                    if !delivered {
                        // The consumer dropped `Events`. Nobody will ever learn this request
                        // exists, and the CLI is blocked on it — so it is answered here, and
                        // answered **closed**. A gate whose approver has gone away must not become
                        // an open gate; the tool does not run and the model is told why.
                        let frame = Outbound::ControlResponse {
                            response: OutboundControlResponse::Success {
                                request_id,
                                response: serde_json::to_value(PermissionResult::deny(
                                    "denied: no approver is attached to this session",
                                ))
                                .ok(),
                            },
                        };
                        if let Ok(line) = serde_json::to_string(&frame) {
                            let _ = inner.to_child.send(OutFrame::Line { line, answer: None });
                        }
                    }
                }
                ControlRequestBody::Other(raw) => {
                    // The CLI is *blocking* on this. Answering with the vendor SDK's own wording
                    // for an unservable subtype is what keeps a hook or elicitation request we do
                    // not implement from looking like a stalled tool call.
                    let subtype = raw
                        .get("subtype")
                        .and_then(Value::as_str)
                        .unwrap_or("<none>")
                        .to_string();
                    let frame = Outbound::ControlResponse {
                        response: OutboundControlResponse::Error {
                            request_id: request.request_id,
                            error: format!("{}: {subtype}", wire::UNSUPPORTED_SUBTYPE_MARKER),
                        },
                    };
                    if let Ok(line) = serde_json::to_string(&frame) {
                        let _ = inner.to_child.send(OutFrame::Line { line, answer: None });
                    }
                    let _ = events.send(Event::WireDrift {
                        reason: format!("unserved inbound control request subtype {subtype}"),
                        raw,
                    });
                }
            },
            Inbound::ControlCancel { request_id } => {
                let taken = inner
                    .permissions
                    .lock()
                    .expect("permission index poisoned")
                    .take(&PermissionKey::Request(request_id.clone()));
                if let Some((request_id, tool_use_id)) = taken {
                    let _ = events.send(Event::PermissionCancelled {
                        request_id,
                        tool_use_id,
                        reason: PermissionCancelReason::CancelledByCli,
                    });
                }
            }
            Inbound::Unmodelled { reason, raw } => {
                // A frame we could not place is normally just noise to report. Two kinds are not:
                // a control frame that failed to parse still has somebody blocked on it, and
                // leaving it as a log line turns a parse miss into a hang.
                //
                // Both cases are reachable from a single additive vendor change — a third
                // `control_response` subtype, or a required field renamed on `can_use_tool` — which
                // is the most likely kind of drift there is.
                match raw.get("type").and_then(Value::as_str) {
                    // Somebody is awaiting this. Fail the waiter instead of letting it sit until
                    // the process exits.
                    Some("control_response") => {
                        if let Some(id) = raw
                            .get("response")
                            .and_then(|r| r.get("request_id"))
                            .and_then(Value::as_str)
                        {
                            let pending = inner
                                .pending_control
                                .lock()
                                .expect("pending control poisoned")
                                .remove(id);
                            if let Some(tx) = pending {
                                let _ = tx.send(ControlOutcome::Error {
                                    request_id: id.to_string(),
                                    error: format!("unreadable control response: {reason}"),
                                });
                            }
                        }
                    }
                    // The CLI is blocked on this. Answer it, even though we could not read it.
                    Some("control_request") => {
                        if let Some(id) = raw.get("request_id").and_then(Value::as_str) {
                            let frame = Outbound::ControlResponse {
                                response: OutboundControlResponse::Error {
                                    request_id: id.to_string(),
                                    error: format!("unreadable control request: {reason}"),
                                },
                            };
                            if let Ok(line) = serde_json::to_string(&frame) {
                                let _ = inner.to_child.send(OutFrame::Line { line, answer: None });
                            }
                        }
                    }
                    _ => {}
                }
                let _ = events.send(Event::WireDrift { reason, raw });
            }
        }
    }

    teardown(weak, events).await;
}

/// Everything that must happen exactly once when the child's stdout ends.
///
/// The order is load-bearing: waiters and prompts are released **before** `Closed` is emitted, so
/// a consumer that tears its state down on `Closed` cannot observe a permission it can no longer
/// answer.
async fn teardown(weak: Weak<Inner>, events: mpsc::UnboundedSender<Event>) {
    let Some(inner) = weak.upgrade() else {
        // The session was dropped rather than closed. There are no waiters to release and no maps
        // to drain — but a caller may still hold `Events`, so it is still told the session is over.
        let _ = events.send(Event::Closed {
            status: None,
            stderr_tail: String::new(),
        });
        return;
    };
    inner.closed.store(true, Ordering::SeqCst);

    // Dropping each sender is what wakes its waiter with `ControlRequestAbandoned`. Written as an
    // explicit drain-then-drop rather than `.clear()` so that the lock is released before the
    // senders are dropped: a waiter woken while we still hold the lock could immediately re-enter
    // `control_request` and deadlock against us.
    let abandoned: Vec<oneshot::Sender<ControlOutcome>> = inner
        .pending_control
        .lock()
        .expect("pending control poisoned")
        .drain()
        .map(|(_, tx)| tx)
        .collect();
    drop(abandoned);

    // End the writer, so a child that exited on its own does not leave this task parked in
    // `rx.recv()` for as long as the caller keeps a `Session` handle. Cheap and idempotent: the
    // sentinel is [`OutFrame::Stop`], which the writer already treats as "return", and a writer that
    // has already returned simply never reads it.
    let _ = inner.to_child.send(OutFrame::Stop);
    // …and then give it a chance to finish, so the answers it *did* deliver are confirmed before
    // the list below is read. This is an accuracy measure and nothing more: a decision is on
    // `answers_in_flight` from before it was queued, so whether the writer has stopped changes only
    // how many answers are still unconfirmed — never whether an unconfirmed one gets reported. It
    // was correctness in the previous round, and that was the bug: the wait is bounded, and a
    // timeout is not the writer finishing.
    //
    // Bounded by `close_grace` for the same reason the child's wait is: a writer parked on a
    // transport that will neither flush nor fail must not be able to postpone `Closed` forever.
    let writer_done = inner
        .writer_done
        .lock()
        .expect("writer done poisoned")
        .take();
    if let Some(done) = writer_done {
        // Either arm is "the writer has stopped, or has stopped mattering": it returned (the sender
        // dropped, so this resolves `Err`) or it is stuck past the grace period.
        let _ = tokio::time::timeout(inner.close_grace, done).await;
    }

    // Two sources, one report. The index holds asks nobody answered; `answers_in_flight` holds the
    // ones somebody *did* answer, whose delivery cannot be shown. Both mean "no answer will ever
    // reach the CLI for this", which is exactly what `SessionEnded` says. Two collections rather
    // than one because merging them evicted live asks — see [`Inner::answers_in_flight`].
    //
    // The index is drained **first**: `respond_permission` moves an ask from one to the other under
    // the index's lock, so this order is what makes "in exactly one of them" true for every drain
    // rather than merely likely.
    let orphaned = inner
        .permissions
        .lock()
        .expect("permission index poisoned")
        .drain();
    let unconfirmed: Vec<(String, String)> = std::mem::take(
        &mut *inner
            .answers_in_flight
            .lock()
            .expect("in-flight answers poisoned"),
    );
    // **Not deduplicated.** The previous round collapsed the two lists on `(request_id,
    // tool_use_id)`, which is not an identity for an ask: the CLI may reuse a `request_id` once the
    // ask it named is finished, and the index's eviction logic exists because it reuses ids. Two
    // prompts that shared a pair were withdrawn once, leaving one open forever. Each entry here was
    // put there by exactly one event — an ask indexed, or an answer committed — so one entry is one
    // withdrawal by construction, and there is nothing left for a dedup to protect against.
    for (request_id, tool_use_id) in orphaned.into_iter().chain(unconfirmed) {
        let _ = events.send(Event::PermissionCancelled {
            request_id,
            tool_use_id,
            reason: PermissionCancelReason::SessionEnded,
        });
    }

    // Taken *out* of the mutex before awaiting. A `std::sync::MutexGuard` held across an `.await`
    // makes the future `!Send`, so this would not even compile inside `tokio::spawn` — and the
    // version that does compile (a `tokio::sync::Mutex`) would let `close()` block here on a child
    // that never exits.
    let mut child = inner.child.lock().expect("child lock poisoned").take();
    // **Bounded.** Stdout closing does not prove the process ended, and an unbounded `wait()` here
    // was a genuine trap: this task holds the strong `Arc<Inner>` *and* the `Child`, so a child
    // that closed stdout and then hung would be un-killable — `close()` could not reach the handle,
    // `Inner` could never drop, and `kill_on_drop` could never fire. `Closed` would never be
    // emitted either. Waiting `close_grace` and then killing turns that into a bounded shutdown.
    let status = match child.as_mut() {
        Some(child) => match tokio::time::timeout(inner.close_grace, child.wait()).await {
            Ok(Ok(status)) => Some(status.to_string()),
            Ok(Err(_)) => None,
            Err(_) => {
                let _ = child.kill().await;
                Some("killed after close_grace elapsed with stdout already closed".to_string())
            }
        },
        None => None,
    };
    let stderr_tail = inner
        .stderr_tail
        .lock()
        .expect("stderr lock poisoned")
        .clone();
    let _ = events.send(Event::Closed {
        status,
        stderr_tail,
    });
}

async fn collect_stderr<R: AsyncRead + Unpin>(stderr: R, tail: Arc<Mutex<String>>) {
    let mut reader = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        let mut guard = tail.lock().expect("stderr lock poisoned");
        guard.push_str(&line);
        guard.push('\n');
        if guard.len() > STDERR_TAIL_BYTES * 2 {
            let cut = guard.len() - STDERR_TAIL_BYTES;
            // Cut on a char boundary — the CLI's stderr is UTF-8 and its warnings contain `⚠`, so
            // a byte-offset slice is a real panic and not a theoretical one.
            let cut = (cut..guard.len())
                .find(|i| guard.is_char_boundary(*i))
                .unwrap_or(guard.len());
            *guard = guard[cut..].to_string();
        }
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let end = (0..=max)
        .rev()
        .find(|i| s.is_char_boundary(*i))
        .unwrap_or(0);
    format!("{}…", &s[..end])
}

#[cfg(test)]
mod child_env_tests {
    use super::apply_child_env_overrides;

    fn env_of(cmd: &tokio::process::Command, key: &str) -> Option<Option<String>> {
        cmd.as_std()
            .get_envs()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
    }

    /// The child is told it is CADRE's whatever the daemon's own environment says - so its
    /// transcript's `entrypoint` is `sdk-rs` and discovery never mistakes it for an agent's run.
    /// (Set explicitly, which an inherited value cannot beat; `get_envs` lists only explicit ones.)
    #[test]
    fn a_child_is_always_marked_as_cadres() {
        let mut cmd = tokio::process::Command::new("claude");
        apply_child_env_overrides(&mut cmd);
        assert_eq!(
            env_of(&cmd, "CLAUDE_CODE_ENTRYPOINT"),
            Some(Some("sdk-rs".to_string()))
        );
        assert_eq!(
            env_of(&cmd, "NODE_OPTIONS"),
            Some(None),
            "removed, not emptied"
        );
    }

    /// An explicit per-spawn value still wins, because it is applied after.
    #[test]
    fn an_explicit_caller_value_is_applied_after_and_wins() {
        let mut cmd = tokio::process::Command::new("claude");
        apply_child_env_overrides(&mut cmd);
        cmd.env("CLAUDE_CODE_ENTRYPOINT", "custom");
        assert_eq!(
            env_of(&cmd, "CLAUDE_CODE_ENTRYPOINT"),
            Some(Some("custom".to_string()))
        );
    }
}

/// The `initialize` request this crate sends.
///
/// **`perTaskStopAffordance: true`** tells the CLI this client stops tasks one at a time with
/// `stop_task` ([`Session::stop_task`]), so an `interrupt` aborts the current turn and spares
/// background agents. Without it the CLI fails closed and every interrupt — a queue flush, a model
/// rebind, not only a person pressing Stop — kills them. It is declared **only because** the
/// per-task stop exists and [`Session::stop_all_tasks`] can still end everything: a declaration
/// with nothing behind it would leave a runaway background agent unstoppable. The vendor reads it
/// from the first `initialize` only, so a repeated handshake cannot withdraw it.
///
/// **`forwardSubagentText: true`** streams a subagent's own text and thinking on stdout, tagged
/// with the spawning tool use (`parent_tool_use_id`), rather than only its tool calls — "so
/// consumers can render a nested transcript", in the vendor's words. The adapter tags every such
/// frame with the agent's id, so none of it reaches the parent's transcript. An `initialize`
/// field rather than the `--forward-subagent-text` flag because a CLI that predates a field
/// ignores it, and one that predates a flag exits before its first line.
///
/// **`agentProgressSummaries`**, only when the caller asked ([`ClaudeOptions::agent_progress_summaries`]):
/// a model-written one-line summary per running subagent, on its `task_progress` frames about every
/// 30 s. Each one is a small forked model call against the subagent's cache, so it costs money the
/// person did not otherwise spend — which is why it is opt-in and absent by default.
pub(crate) fn initialize_request(progress_summaries: bool) -> Value {
    let mut request = json!({
        "subtype": "initialize",
        "perTaskStopAffordance": true,
        "forwardSubagentText": true,
    });
    if progress_summaries {
        request["agentProgressSummaries"] = Value::Bool(true);
    }
    request
}

/// How many times [`Session::stop_all_tasks`] looks again for tasks started while it was stopping.
pub const STOP_SWEEP_ROUNDS: usize = 4;

/// The bound on one round of [`Session::stop_all_tasks`]. A live `stop_task` answers as soon as the
/// task is dead — within milliseconds, measured on claude 2.1.280 — so this only matters when the
/// CLI has stopped answering, and then a person pressing Stop must not wait out 120 s per task.
pub const STOP_SWEEP_BOUND: std::time::Duration = std::time::Duration::from_secs(10);

/// What [`Session::stop_all_tasks`] did, per task.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StopAllReport {
    /// Stopped: the CLI answered success.
    pub stopped: Vec<String>,
    /// Refused because the task had already ended — the outcome Stop wanted, not a failure.
    pub already_ended: Vec<String>,
    /// May still be running: the request timed out, the session closed, or the CLI does not know
    /// `stop_task`. `(task id, why)`.
    pub failed: Vec<(String, String)>,
}
