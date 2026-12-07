//! `packages/daemon/src/session.ts` — one agent wrapped as a numbered, replayable event stream.
//!
//! Owns the session id, the monotonic `seq`, and a bounded ring of already-emitted events for
//! replay-on-attach. Two adjustments are made to an event on its way out of an agent and into the
//! log, and neither invents anything: a withdrawal is **narrowed** to the three fields a withdrawal
//! has, and a tail-derived `user_message` has its author filled in when this session parked one for
//! it. Everything else passes through untouched — invariant I4 keeps the agent the sole writer of
//! its own events.
//!
//! # Divergence from the TypeScript: the emit callback is gone
//!
//! `Session` in TypeScript is constructed with an `emit` closure that captures the manager, so
//! emitting re-enters manager state from inside the session. Here [`Session::emit_event`] *returns*
//! the event and the caller (which already holds the state lock, and is the only party that can
//! update `lastSeq` and the ledgers) publishes it. Same order of operations, no re-entrancy, and no
//! `Arc` cycle between a session and the manager that owns it.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

pub(crate) use cadre_daemon_support::timestamps::parse_ms;
use cadre_protocol::generated::{
    ApprovalResolvedData, EventKind, InjectedSpanKind, PermissionWithdrawnData, SessionEvent,
    SessionEventEvent,
};
use cadre_protocol::lifecycle::Lifecycle;
use serde_json::{json, Map, Value};

use crate::adapter::AgentSession;
use crate::mentions::HeldMessage;

/// Max retained `session.event`s for replay-on-attach (count, not bytes).
pub(crate) const DEFAULT_BUFFER_LIMIT: usize = 1000;
/// Max estimated payload bytes retained for replay. A count cap alone is not a memory bound: single
/// transcript lines reach 1.3 MB.
pub(crate) const DEFAULT_BUFFER_BYTES_LIMIT: usize = 4 * 1024 * 1024;
/// Walk budget for [`approx_bytes`]: enough for real payloads, cheap for pathological ones.
const APPROX_NODE_BUDGET: usize = 512;
const APPROX_DEPTH_BUDGET: usize = 8;
/// Flat charge for a non-string scalar (number/bool/null) — V8 pays roughly this.
const APPROX_SCALAR_BYTES: usize = 16;

/// How many un-matched senders a session remembers. See [`Session::expect_user_message`].
///
/// `allow(dead_code)`: the only *caller* of `expect_user_message` is `session.input` in `pty` mode,
/// which is not ported (see `lib.rs`). The mechanism is ported and unit-tested because it belongs to
/// `session.ts`, and deleting it would mean re-deriving the TTL and the exact-match rule later.
#[allow(dead_code)]
///
/// Small on purpose: these are turns typed through CADRE that the transcript has not reported yet,
/// and the CLI writes a submitted turn within about half a second (measured). More than a handful
/// outstanding means they are not coming, and holding those forever is a leak, not a longer memory.
const MAX_PENDING_AUTHORS: usize = 16;
/// How long a parked sender is still believed to belong to the next matching turn.
///
/// Measured: a real `claude` writes a submitted turn to its transcript within about 450 ms. A minute
/// is well over a hundred times that, and short enough that a name cannot outlive the message it was
/// parked for and be spent on an identical one typed later at the terminal by somebody else.
const PENDING_AUTHOR_TTL_MS: i64 = 60_000;

#[derive(Clone, Debug)]
pub(crate) struct Buffered {
    pub event: SessionEvent,
    pub bytes: usize,
}

struct PendingAuthor {
    user_id: String,
    name: String,
    text: String,
    /// The `clientMsgId` of the send that parked this author, stamped onto the tail's event with
    /// the name so the sender can confirm the send arrived (#1503).
    client_msg_id: Option<String>,
    /// Epoch ms, or `None` when the injected clock produced something unparseable. A bad clock keeps
    /// entries rather than dropping them all — the TypeScript gets this from `NaN` comparisons
    /// always being false, which is easy to reproduce and easy to lose.
    at: Option<i64>,
}

/// What an interrupted turn's late `result` still means (#1372).
///
/// The CLI writes an interrupted turn's `result` after it acknowledges the interrupt, sometimes
/// seconds later. The adapter marks every event made from it with
/// [`cadre_protocol::lifecycle::INTERRUPTED_TURN_KEY`]. A `superseded` mark is dropped outright: a
/// later message reached the agent, and this daemon logged it first. A `stopped` mark is decided
/// here.
///
/// **Decided here, at the moment the event is applied, because nowhere earlier can.** A delivery logs
/// its `user_message` — opening the new round — before it calls `send`, and may change the reasoning
/// effort in between (Race A). The adapter only learns of the new turn at `send`, and an event it
/// relayed before then can still be waiting in the pump. Under the state lock, the daemon knows
/// exactly whether it has opened the round yet.
///
/// **Reset when the next interrupt is requested**, so a refused interrupt leaves that turn's own
/// `stopped` `result` to end it. The cost is one narrow case: a second Stop pressed inside a send-now
/// delivery's own window, then refused, lets the first turn's `result` settle the new round — which
/// the delivery's `send` re-opens at once.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum InterruptedTurn {
    /// No confirmed interrupt is waiting on its turn's `result`, or one is being requested. A marked
    /// event settles as usual: if the interrupt is then refused, it is what ends the turn.
    #[default]
    None,
    /// An interrupt was confirmed and no round has opened since. A marked event still settles: after
    /// a plain Stop, a killed tool's late `tool_result` can have put the session back to `running`,
    /// and this `result` is what settles it again.
    Stopped,
    /// A round opened after the confirmed interrupt. A marked event belongs to the turn that round
    /// replaced, and is dropped: it would end the new round, as `cancelled` or as finished.
    Replaced,
}

pub(crate) struct Session {
    pub session_id: String,
    /// Cloned out from under the state lock whenever an `.await` is needed. Never awaited in place.
    pub agent: Arc<dyn AgentSession>,
    /// Which registration this is. A rollback compares epochs to tell "the conversation was rebound"
    /// from "the CLI exited"; see `lib.rs`.
    pub epoch: u64,
    /// Hold queue delivery and new sends until Stop has settled or failed.
    pub interrupting: bool,
    /// Whether a round has opened since the last confirmed interrupt, which decides what becomes of
    /// that turn's late `result`. See [`InterruptedTurn`].
    pub interrupted_turn: InterruptedTurn,
    /// The reasoning effort this agent was last given, behind the lock every delivery holds from
    /// applying a message's level until its send returns — so two deliveries cannot interleave one's
    /// level with the other's text. Per registration, like the agent: a rebuilt process starts at the
    /// vendor's level, and the next message (which carries its level again) sets it.
    pub effort: Arc<tokio::sync::Mutex<EffortApplied>>,
    pub activity: tokio::sync::watch::Sender<cadre_protocol::generated::SessionActivityState>,
    /// §3b's per-session state machine, and **the one production instance of it**.
    ///
    /// It lives here rather than in a driver for three reasons, in descending force. An adapter is
    /// per *binding*: a T1 rebind replaces it, so a driver-owned machine would be one per binding,
    /// contradicting the reducer's "one per session" rule. Half its inputs are the daemon's own and
    /// reach no adapter — `approval_resolved`, `binding_changed`, the withdrawal sweeps, and the
    /// `user_message` an `sdk` send writes — so a driver-owned machine could never leave
    /// `requires_action`. And only the daemon holds the replayed-history guard the reducer's header
    /// demands (`State::on_emitted`'s `alive` test), which is what keeps a mirror re-reading a
    /// week-old transcript from driving one.
    ///
    /// **Fresh per registration, never carried across a rebind.** [`SessionOptions`] seeds the
    /// replay ring and the seq because those are properties of the *conversation*; where the work
    /// is, is a property of the *process*, and the process is exactly what a rebind replaced. A
    /// machine inherited from a stopped agent would claim `running` for a turn nothing is executing.
    pub lifecycle: Lifecycle,
    seq: i64,
    buffer: VecDeque<Buffered>,
    buffer_bytes: usize,
    buffer_limit: usize,
    buffer_bytes_limit: usize,
    pending_authors: Vec<PendingAuthor>,
    /// The remembered delivery rows this session's tail has already matched to a rebuilt turn
    /// (#1133), so one delivery attributes one transcript record. Per agent, like the tail it serves:
    /// a fresh tail re-reads the transcript from the start and starts with none spent.
    pub(crate) attributed_rows: cadre_daemon_support::turn_attribution::Consumed,
    /// Messages addressed to a colleague, waiting for somebody to address the agent (`mentions.rs`).
    held: Vec<HeldMessage>,
    /// `userId` -> mentions this person has not yet answered. Absent means zero; see
    /// [`Session::bump_pending`].
    pending: BTreeMap<String, i64>,
    /// Whether the relay's durable @-mention counts have already been folded in. See
    /// [`Self::seed_pending_mentions`]; a second fold is refused because it could only undo what this
    /// daemon has learned since the first.
    mentions_seeded: bool,
    /// The `vendor_commands_revision` the last `session.commands` was built from.
    ///
    /// The agent learns its command list *after* the spawn — claude's arrives with the handshake
    /// milliseconds later, an ACP agent's whenever it feels like it — so an advertisement sent at
    /// registration is complete only by luck. This is what lets the next agent event notice that
    /// the answer has moved, at the cost of an atomic load rather than a list comparison.
    ///
    /// Seeded from the agent at construction rather than from `0`, so a handshake that beat
    /// registration — a fast claude, a resumed thread — is not re-broadcast to everyone on the
    /// session's first event as though it were news. Raised by an independent review.
    commands_revision: u64,
    /// Users whose @-mention badge **this daemon has watched reach zero**.
    ///
    /// The load-bearing half of making the relay's seed safe, and it exists because `pending` cannot
    /// answer the question on its own: a cleared badge is an *absent* key, which reads identically to
    /// "this daemon has never heard of that user". Without this set a seed carrying a pre-reply count
    /// resurrects a badge whose owner has already answered -- and, because the emitted event is what
    /// the forwarder uplinks, writes that resurrection back to the relay as though it were news.
    ///
    /// Bounded by the people in one conversation, and deliberately not pruned within a session's
    /// life: its whole purpose is to remember an answer for longer than the counter does.
    mentions_cleared: std::collections::BTreeSet<String>,
    /// How many held messages the cap has discarded since the last flush.
    ///
    /// Carried into the wrapper so a truncated exchange **says** it is truncated. A carry that
    /// merely started in the middle would read to the model as the whole conversation, which is a
    /// worse failure than admitting a gap. Reset by `drain_held`, because the count describes the
    /// batch being handed over and not the session's history.
    held_omitted: usize,
    /// Messages accepted while the agent was busy, waiting for a turn boundary.
    ///
    /// **A different queue from [`Self::held`], and the two must not be confused.** A held message
    /// was addressed to a *colleague* and is logged immediately — the agent is deliberately never
    /// told. A queued message is addressed to the *agent* and is deliberately not logged yet,
    /// because it has not been said to anybody. So one lives in the numbered stream and the other
    /// lives only here, and a message naming a colleague takes the held path and never reaches this
    /// vector at all.
    queued: Vec<QueuedMessage>,
    /// Running total of `queued`'s text, for [`QUEUE_BYTES_LIMIT`]. Maintained rather than
    /// recomputed: the cap is consulted on every send, and recomputing would walk the whole queue
    /// each time.
    queued_bytes: usize,
    /// Monotonic within a session, for minting [`QueuedMessage::id`]. See [`Session::enqueue`].
    queued_counter: u64,
}

/// One message waiting for a turn boundary.
///
/// `PartialEq` and not `Eq`, because `plugin_origin` carries the protocol's generated struct and the
/// generator emits `PartialEq` alone (the codebase's convention for a schema-derived type). Nothing
/// here needs total equality — the comparisons are test assertions and a same-author check — so the
/// honest derive is the one the fields actually satisfy.
#[derive(Clone, Debug, PartialEq)]
/// See [`Session::effort`].
#[derive(Default)]
pub(crate) struct EffortApplied {
    /// The level the agent accepted last. Only a success moves it, so a refused level is tried
    /// again by the next message that asks for it.
    pub applied: Option<String>,
    /// The level the agent last refused, so one refusal is reported once rather than per message.
    pub refused: Option<String>,
}

pub(crate) struct QueuedMessage {
    /// Unique within this session, and **minted here rather than taken from `clientMsgId`**: the
    /// queue is shared state that any member may name, so a client-side counter is not a namespace
    /// two senders can share.
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub text: String,
    pub at: String,
    /// The plugin whose turn this is, when one asked for it — see `SessionInput.plugin_origin`.
    ///
    /// **Carried, because the queue is a delay and not a different kind of send.** The GUI always
    /// sets `queueWhenBusy`, so a plugin's message into a *busy* session takes this path on the
    /// ordinary case, not an edge one; dropping the origin here would attribute a plugin's turn to
    /// the person whose connection it arrived on, which is exactly the failure the protocol field
    /// exists to prevent.
    pub plugin_origin: Option<cadre_protocol::generated::PluginTurnOrigin>,
    pub reply_command_run_id: Option<String>,
    /// The `clientMsgId` of the `session.input` that queued this message, echoed on the
    /// `user_message` it becomes — drained or steered — so the sender can confirm it by id (#1503).
    /// Separate from `id` for the reason `id` gives.
    pub client_msg_id: Option<String>,
    /// The reasoning effort this message was sent at, which waits with it: the turn it starts is the
    /// one the level was chosen for.
    pub effort: Option<String>,
    /// The reply language its sender pinned (#1383), already sanitized. Waits with the message for
    /// the same reason the effort does — see `reply_language.rs`.
    pub reply_language: Option<String>,
    /// Handed to the agent as a **steer** that it has not read yet (#1443). A flush skips it — the
    /// agent already has it — and it leaves the queue only when the agent reports reading it, or
    /// goes back to waiting when the steer fails or is withdrawn.
    pub steering: bool,
    pub reviewed: Option<crate::input_provenance::ReviewedInput>,
    pub input_delivery: Option<crate::input_provenance::InputDelivery>,
    /// Peer-session write provenance (#2063), carried through the queue like `plugin_origin`.
    pub peer_origin: Option<crate::peer::PeerWriteOrigin>,
}

/// What a message asked of the turn it starts, beside what it says: chosen per message, and held
/// with it when it is queued.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TurnChoices {
    pub reply_command_run_id: Option<String>,
    /// See [`QueuedMessage::effort`].
    pub effort: Option<String>,
    /// See [`QueuedMessage::reply_language`].
    pub reply_language: Option<String>,
    /// See [`QueuedMessage::peer_origin`].
    pub peer_origin: Option<crate::peer::PeerWriteOrigin>,
}

/// How many messages one session will hold for a turn boundary.
///
/// **The cap refuses rather than dropping**, which is the opposite of [`HELD_LIMIT`] and is the one
/// place these two queues deliberately disagree. A held message that falls off the carry is still
/// in the transcript, so the humans lose nothing; a queued message exists *only* here, so dropping
/// one would delete something a person is still waiting to say — the silently-stranded-queue defect
/// that dominates the Codex tracker (openai/codex#15842, #37974). See the design doc.
///
/// Thirty-two is far above the handful anyone types while waiting, and low enough to bound a
/// session that is being written to by a script.
pub(crate) const QUEUE_LIMIT: usize = 32;

/// The other axis of the same cap, because a count alone is not a memory bound — one pasted file is
/// worth thirty typed sentences. Sized like the replay ring's own two-axis cap.
pub(crate) const QUEUE_BYTES_LIMIT: usize = 256 * 1024;

/// What a refused enqueue says, and why the caller is being refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum QueueRefusal {
    TooMany,
    TooLarge,
}

impl QueueRefusal {
    /// The sentence the sender sees. Names the limit, because "the queue is full" leaves a person
    /// with no idea whether to wait a second or delete something.
    pub fn message(self) -> String {
        match self {
            Self::TooMany => format!(
                "this session already has {QUEUE_LIMIT} messages waiting for the agent, so yours \
                 was not queued"
            ),
            Self::TooLarge => format!(
                "the messages waiting for the agent would exceed {} KiB, so yours was not queued",
                QUEUE_BYTES_LIMIT / 1024
            ),
        }
    }
}

/// How many held messages a session keeps.
///
/// A queue only drains when somebody addresses the agent, and nothing obliges anybody to — a room
/// full of people talking to each other and never to the model is a perfectly ordinary way to use
/// this feature, and an uncapped queue would grow for as long as they kept it up. The oldest are
/// dropped from the *carry*, not from the conversation: they remain in the replay ring, the
/// transcript and the archive, so the humans lose nothing and the model loses only the head of a
/// side-conversation long enough that its head is no longer the point.
const HELD_LIMIT: usize = 64;

/// Options a resumed session needs: a mirror re-materialised after eviction, or a T1 rebind.
#[derive(Default)]
pub(crate) struct SessionOptions {
    /// First seq to emit. Non-zero when a tailer is re-materialised, so a client holding a `fromSeq`
    /// is not thrown backwards.
    pub start_seq: i64,
    /// Events to pre-load into the replay ring, from the session this one replaces. Without carrying
    /// the ring across a rebind, a client attaching afterwards replays nothing that happened before
    /// it — the conversation would appear to start at the restart.
    pub seed: Vec<Buffered>,
    pub buffer_limit: Option<usize>,
    pub buffer_bytes_limit: Option<usize>,
}

impl Session {
    pub fn new(
        session_id: String,
        agent: Arc<dyn AgentSession>,
        epoch: u64,
        options: SessionOptions,
    ) -> Self {
        // Before the move, because the struct takes the `Arc`. See `commands_revision`.
        let commands_revision = agent.vendor_commands_revision();
        let mut session = Self {
            session_id,
            agent,
            epoch,
            interrupting: false,
            interrupted_turn: InterruptedTurn::default(),
            effort: Arc::default(),
            activity: tokio::sync::watch::channel(
                cadre_protocol::generated::SessionActivityState::Idle,
            )
            .0,
            lifecycle: Lifecycle::new(),
            seq: options.start_seq,
            buffer: VecDeque::new(),
            buffer_bytes: 0,
            buffer_limit: options.buffer_limit.unwrap_or(DEFAULT_BUFFER_LIMIT),
            buffer_bytes_limit: options
                .buffer_bytes_limit
                .unwrap_or(DEFAULT_BUFFER_BYTES_LIMIT),
            pending_authors: Vec::new(),
            attributed_rows: cadre_daemon_support::turn_attribution::Consumed::default(),
            held: Vec::new(),
            pending: BTreeMap::new(),
            mentions_seeded: false,
            commands_revision,
            mentions_cleared: std::collections::BTreeSet::new(),
            held_omitted: 0,
            queued: Vec::new(),
            queued_bytes: 0,
            queued_counter: 0,
        };
        for entry in options.seed {
            session.buffer_bytes += entry.bytes;
            session.buffer.push_back(entry);
        }
        session.trim_buffer();
        // **After the ring is seeded, and from the ring.** A re-materialised mirror inherits the
        // conversation, and a message somebody is still waiting on an answer to is part of the
        // conversation — a queue reset to empty here would silently un-ask every outstanding
        // question and clear every badge, which reads to the people involved as their colleague
        // having answered.
        session.rebuild_mentions_from_ring();
        session
    }

    /// Recover the held queue and the badge counters from the replay ring.
    ///
    /// **Needs no extra field on the wire**, because a flush drains the *whole* queue: a held
    /// message is therefore exactly a `user_message` carrying `mentions` whose seq is greater than
    /// that of the last flush — and a flush is identifiable as a `user_message` carrying an injected
    /// span of kind `human_side_conversation`. Recording consumed seqs on the event was considered
    /// and dropped as a second source of truth for a fact the log already implies.
    ///
    /// A badge is cleared by its owner sending anything (design D4), so the counters are rebuilt the
    /// same way: a mention counts only if its author has not spoken since.
    ///
    /// Best-effort by construction. The ring is trimmed at [`DEFAULT_BUFFER_BYTES_LIMIT`], so a
    /// mention old enough to have been evicted cannot be recovered — the design says so, and Phase
    /// 2's relay index is what closes it.
    fn rebuild_mentions_from_ring(&mut self) {
        let mut flushed_through = i64::MIN;
        let mut held: Vec<HeldMessage> = Vec::new();
        // seq of each user's most recent message of any kind, held or not.
        let mut last_spoke: BTreeMap<String, i64> = BTreeMap::new();

        for entry in &self.buffer {
            if entry.event.event.kind != EventKind::UserMessage {
                continue;
            }
            let Some(data) = entry.event.event.data.as_ref() else {
                continue;
            };
            let seq = entry.event.seq;

            if let Some(user_id) = data.get("userId").and_then(Value::as_str) {
                last_spoke.insert(user_id.to_string(), seq);
            }
            if carried_a_side_conversation(data) {
                flushed_through = flushed_through.max(seq);
            }
            let mentions = data.get("mentions").and_then(Value::as_array);
            let Some(mentions) = mentions.filter(|m| !m.is_empty()) else {
                continue;
            };
            let raw = data.get("text").and_then(Value::as_str).unwrap_or_default();
            held.push(HeldMessage {
                seq,
                from_name: data
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                /*
                  **Stripped here too, or the two paths disagree.** The live hold path stores
                  `strip_mentions(...)`; the event on the wire carries the raw text, because that is
                  what the person typed and what every reader renders. Assigning it straight across
                  made a re-materialised session carry `Alice -> @Bob: @Bob hi` — the recipient named
                  twice — so the same conversation read differently depending on whether a mirror had
                  been recycled. Found by an independent review.
                */
                /*
                  Run through `usable_mentions` too, so the two paths cannot disagree about which
                  refs are real. `|_| true` for authorisation on purpose: this is a *historical*
                  record, and re-checking a share that has changed since would rewrite what was said
                  rather than recover it. What is re-checked is the structural part -- bounds, overlap,
                  and that the span actually spells the name -- which is what a version-skewed event
                  from an older daemon could get wrong. Raised by an independent review.
                */
                text: crate::mentions::strip_mentions(
                    raw,
                    &crate::mentions::usable_mentions(raw, &parse_mentions(mentions), |_| true),
                ),
                to_names: mentions
                    .iter()
                    .filter_map(|m| m.get("name").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect(),
            });
        }

        // Counters first, from every mention in the ring rather than only the un-flushed ones: a
        // question that has been carried to the agent is still a question its recipient has not
        // answered, and the badge tracks the answer, not the carry.
        let mut pending: BTreeMap<String, i64> = BTreeMap::new();
        for entry in &self.buffer {
            if entry.event.event.kind != EventKind::UserMessage {
                continue;
            }
            let Some(data) = entry.event.event.data.as_ref() else {
                continue;
            };
            let Some(mentions) = data.get("mentions").and_then(Value::as_array) else {
                continue;
            };
            for mention in mentions {
                let Some(user_id) = mention.get("userId").and_then(Value::as_str) else {
                    continue;
                };
                if last_spoke
                    .get(user_id)
                    .is_some_and(|spoke| *spoke > entry.event.seq)
                {
                    continue;
                }
                *pending.entry(user_id.to_string()).or_insert(0) += 1;
            }
        }

        held.retain(|message| message.seq > flushed_through);
        held.sort_by_key(|message| message.seq);
        self.held = held;
        self.trim_held();
        self.pending = pending;
    }

    // --------------------------------------------------------------------------- mentions

    /// Park a message that was addressed to a colleague. See `mentions.rs`.
    pub fn hold(&mut self, message: HeldMessage) {
        self.held.push(message);
        self.trim_held();
    }

    fn trim_held(&mut self) {
        // Drops the *oldest*, so what survives is the tail of the exchange — the part a turn
        // starting now is most likely to be about. See [`HELD_LIMIT`]. Counted, not silent.
        while self.held.len() > HELD_LIMIT {
            self.held.remove(0);
            self.held_omitted += 1;
        }
    }

    /// Take everything waiting, and how many the cap ate, leaving both empty.
    ///
    /// One call returning both so a caller cannot drain the queue and forget to ask what was
    /// dropped — which would put the silence back exactly where this removed it.
    pub fn drain_held(&mut self) -> (Vec<HeldMessage>, usize) {
        (
            std::mem::take(&mut self.held),
            std::mem::take(&mut self.held_omitted),
        )
    }

    #[cfg(test)]
    pub fn held(&self) -> &[HeldMessage] {
        &self.held
    }

    /// Whether the agent's command list has moved since the last one this daemon **broadcast**.
    ///
    /// One atomic load per agent event, which is what this being a revision rather than a list
    /// buys: a claude handshake carries eighty-odd commands with paragraph-length descriptions, and
    /// cloning that on every chunk of a streaming turn to discover nothing had changed would be
    /// absurd.
    ///
    /// **A test, not a record.** What is remembered is set by [`Self::commands_published`], from
    /// the revision that came *with the list that was sent* — recording here would remember a
    /// revision describing something else if a write landed in between, and the next broadcast
    /// would then either repeat a list or skip one. Raised by an independent review.
    ///
    /// `prompts_revision` is the plugin prompts' (`State::prompts_revision`), added the way
    /// `State::session_commands` adds it to what it publishes, so a plugin turned on or off is a
    /// change here too.
    pub fn commands_pending(&self, prompts_revision: u64) -> bool {
        self.agent
            .vendor_commands_revision()
            .wrapping_add(prompts_revision)
            != self.commands_revision
    }

    /// Remember what was just broadcast, by the revision the list came with.
    pub fn commands_published(&mut self, revision: u64) {
        self.commands_revision = revision;
    }

    /// Add one outstanding mention for each named person; `true` if anything changed.
    ///
    /// The sender is skipped: mentioning yourself is a way of writing a note, not of asking yourself
    /// for help, and a badge you can never clear by replying (you just did) would be permanent.
    pub fn bump_pending(
        &mut self,
        user_ids: impl IntoIterator<Item = String>,
        sender: &str,
    ) -> bool {
        let mut changed = false;
        for user_id in user_ids {
            if user_id == sender {
                continue;
            }
            *self.pending.entry(user_id).or_insert(0) += 1;
            changed = true;
        }
        changed
    }

    /// Forget what this person was owed, because they have just spoken; `true` if anything changed.
    ///
    /// Called on **both** the held and the flush path. D4 clears a badge when its owner sends a
    /// message, and says nothing about whether that message mentioned somebody back — putting this
    /// on only one path is what would leave a replier's own badge stuck for ever.
    pub fn clear_pending(&mut self, user_id: &str) -> bool {
        // Recorded whether or not there was a count to remove: "this person has spoken" is the fact
        // the seed needs, and somebody who replies before any mention reaches this daemon is exactly
        // the case a relay row could otherwise re-badge.
        self.mentions_cleared.insert(user_id.to_string());
        self.pending.remove(user_id).is_some()
    }

    /// Fold the relay's durable counts in, filling gaps this daemon cannot know about.
    ///
    /// **A merge, not a replace, and the asymmetry is the point.** After a restart these counters are
    /// rebuilt from an in-memory replay ring, so they are *incomplete by construction*: a mention
    /// whose event has been trimmed, or which predates the ring entirely, leaves no trace here. The
    /// relay's row is the only witness left. So a user this daemon has no counter for takes the
    /// relay's value.
    ///
    /// Where this daemon *does* hold a counter, it wins: the ring is the more recent witness for
    /// anything it covers.
    ///
    /// Replacing outright was the first attempt and is wrong in both directions at once: it discards
    /// what this daemon has learned since, and — because the uplink write is a replace over a map
    /// that is meant to be complete — an empty post-restart map would then wipe the relay's rows.
    /// Raised by an independent review.
    ///
    /// **Applied at most once**, and that is what makes it safe -- see [`Self::mentions_seeded`]. A
    /// later reconnect is ignored outright rather than folded again, because by then this daemon's map
    /// is the authoritative one and a second fold could only undo what it has since learned.
    ///
    /// Returns whether anything changed, so a reconnect stays silent on the wire -- which matters
    /// because the emitted event is also what the forwarder uplinks.
    pub fn seed_pending_mentions(&mut self, seed: BTreeMap<String, i64>) -> bool {
        if self.mentions_seeded {
            return false;
        }
        self.mentions_seeded = true;
        let mut changed = false;
        for (user_id, count) in seed {
            if count <= 0 || user_id.is_empty() {
                continue;
            }
            // Two ways this daemon already knows better than the seed does, and the second is the
            // one an absence cannot express.
            if self.pending.contains_key(&user_id) {
                continue;
            }
            if self.mentions_cleared.contains(&user_id) {
                continue;
            }
            self.pending.insert(user_id, count);
            changed = true;
        }
        changed
    }

    /// The map for a `mention.state`. Cloned rather than borrowed: the caller publishes it after the
    /// state lock is released.
    pub fn pending_mentions(&self) -> BTreeMap<String, i64> {
        self.pending.clone()
    }

    // ----------------------------------------------------------------- the send queue

    /// Park a message until the agent is between turns. `Err` when a cap refuses it.
    ///
    /// Refusing is the whole contract here; see [`QUEUE_LIMIT`]. The caller turns the refusal into
    /// the ordinary `clientMsgId`-addressed error, which is what hands the draft back to whoever
    /// typed it.
    #[allow(clippy::too_many_arguments)] // one call site, each argument a field of the entry it builds
    pub fn enqueue(
        &mut self,
        user_id: &str,
        name: &str,
        text: &str,
        at: &str,
        plugin_origin: Option<cadre_protocol::generated::PluginTurnOrigin>,
        client_msg_id: Option<String>,
        choices: TurnChoices,
    ) -> Result<String, QueueRefusal> {
        if self.queued.len() >= QUEUE_LIMIT {
            return Err(QueueRefusal::TooMany);
        }
        // Checked against the *sum*, not against this message alone: the limit is on what the queue
        // holds, and a first message larger than the whole budget is refused by the same arm.
        if self.queued_bytes.saturating_add(text.len()) > QUEUE_BYTES_LIMIT {
            return Err(QueueRefusal::TooLarge);
        }
        self.queued_counter += 1;
        // Session-scoped and monotonic. Not a uuid: this never leaves the session it belongs to,
        // and a readable id is worth more in a log than an opaque one.
        let id = format!("{}-q{}", self.session_id, self.queued_counter);
        self.queued_bytes += text.len();
        self.queued.push(QueuedMessage {
            id: id.clone(),
            user_id: user_id.to_string(),
            name: name.to_string(),
            text: text.to_string(),
            at: at.to_string(),
            plugin_origin,
            reply_command_run_id: choices.reply_command_run_id,
            client_msg_id,
            effort: choices.effort,
            reply_language: choices.reply_language,
            steering: false,
            reviewed: None,
            input_delivery: None,
            peer_origin: choices.peer_origin,
        });
        Ok(id)
    }

    /// Take everything **waiting**, leaving only what the agent already holds as a steer (#1443).
    pub fn drain_queued(&mut self) -> Vec<QueuedMessage> {
        let (steering, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut self.queued)
            .into_iter()
            .partition(|m| m.steering);
        self.queued = steering;
        self.queued_bytes = self.queued.iter().map(|m| m.text.len()).sum();
        waiting
    }

    /// Whether anything waits for the turn boundary — a steer the agent holds does not.
    pub fn has_waiting(&self) -> bool {
        self.queued.iter().any(|m| !m.steering)
    }

    /// Mark or unmark one message as handed to the agent; `true` if it is still queued.
    pub fn set_steering(&mut self, id: &str, steering: bool) -> bool {
        match self.queued.iter_mut().find(|m| m.id == id) {
            Some(message) => {
                message.steering = steering;
                true
            }
            None => false,
        }
    }

    pub(crate) fn queued_message_mut(&mut self, id: &str) -> Option<&mut QueuedMessage> {
        self.queued.iter_mut().find(|message| message.id == id)
    }

    /// One queued message by id, if `user_id` may act on it (`None` means anyone).
    pub fn queued_message(&self, id: &str, user_id: Option<&str>) -> Option<&QueuedMessage> {
        self.queued
            .iter()
            .find(|m| m.id == id && user_id.is_none_or(|u| m.user_id == u))
    }

    /// Take one message out by id — the agent read it as a steer (#1443).
    pub fn take_queued(&mut self, id: &str) -> Option<QueuedMessage> {
        let at = self.queued.iter().position(|m| m.id == id)?;
        let taken = self.queued.remove(at);
        self.queued_bytes = self.queued_bytes.saturating_sub(taken.text.len());
        Some(taken)
    }

    /// Put a drained batch back at the **front**, oldest first, because the delivery it was drained
    /// for did not happen.
    ///
    /// Only one caller, and it is the one path where a drain is not also a log: a `pty` binding
    /// carries an inherited queue as *keystrokes*, and §7.2 R2 forbids the daemon logging a turn the
    /// transcript tail will write. So if that write is refused there is no record anywhere, and
    /// without this the messages would be gone — the silently-stranded-queue failure this whole
    /// feature is designed against, reintroduced at its one unlogged edge. Found by an independent
    /// review.
    ///
    /// The cap is deliberately **not** re-checked: these were already accepted, and refusing to
    /// restore what we failed to deliver would be the loss this exists to prevent.
    pub fn restore_queued(&mut self, mut messages: Vec<QueuedMessage>) {
        if messages.is_empty() {
            return;
        }
        for message in &mut messages {
            message.reviewed = None;
            message.input_delivery = None;
        }
        self.queued_bytes += messages.iter().map(|m| m.text.len()).sum::<usize>();
        messages.append(&mut self.queued);
        self.queued = messages;
    }

    /// Drop one message, but only if `user_id` is the person who queued it; `true` if it went.
    ///
    /// **Own messages only.** Removing a colleague's queued message is invisible to them and buys
    /// nothing — the queue drains by itself — so the ownership test is the whole authorisation here
    /// and no role table is consulted. An unknown id is `false` rather than an error: a `remove`
    /// races the flush that would have delivered it, and the loser of that race asked for something
    /// that has already happened.
    pub fn remove_queued(&mut self, id: &str, user_id: &str) -> bool {
        let Some(at) = self
            .queued
            .iter()
            .position(|m| m.id == id && m.user_id == user_id)
        else {
            return false;
        };
        let removed = self.queued.remove(at);
        self.queued_bytes = self.queued_bytes.saturating_sub(removed.text.len());
        true
    }

    /// Drop every message `user_id` queued **except** steers the agent holds; `true` if any went.
    pub fn clear_waiting(&mut self, user_id: &str) -> bool {
        let before = self.queued.len();
        self.queued.retain(|m| m.user_id != user_id || m.steering);
        if self.queued.len() == before {
            return false;
        }
        self.queued_bytes = self.queued.iter().map(|m| m.text.len()).sum();
        true
    }

    pub fn queued(&self) -> &[QueuedMessage] {
        &self.queued
    }

    /// The replay ring, for handing to the session that replaces this one across a rebind.
    ///
    /// Its one caller is `rebind_t1`. Without it a client attaching after a rebind replays nothing
    /// that happened before it — including the `binding_changed` that §4.2 requires to survive
    /// replay rather than only reaching whoever was watching.
    pub fn snapshot(&self) -> Vec<Buffered> {
        self.buffer.iter().cloned().collect()
    }

    /// Buffered events by reference, in seq order — the whole ring, nothing cloned.
    ///
    /// The borrowing twin of [`Self::buffered`], for a reader that only wants to *look*: the ring
    /// holds a thousand events or four megabytes, and a search that copied that per session per
    /// query would spend more on the copy than on the matching.
    pub fn buffer_iter(&self) -> impl Iterator<Item = &SessionEvent> {
        self.buffer.iter().map(|b| &b.event)
    }

    /// Buffered events with `seq >= from_seq`, in seq order.
    pub fn buffered(&self, from_seq: i64) -> Vec<SessionEvent> {
        self.buffer
            .iter()
            .filter(|e| e.event.seq >= from_seq)
            .map(|e| e.event.clone())
            .collect()
    }

    /// Seq of the last emitted event, or -1 before the first.
    pub fn last_seq(&self) -> i64 {
        self.seq - 1
    }

    /// Whether this session has emitted anything yet — the "already announced as spawned" test.
    pub fn is_fresh(&self) -> bool {
        self.seq == 0
    }

    pub fn tail_offset(&self) -> Option<u64> {
        self.agent.tail_offset()
    }

    pub fn vendor_session_id(&self) -> Option<String> {
        self.agent.vendor_session_id()
    }

    /// Can `scope: "session"` be honoured **for this request**?
    ///
    /// Named per request rather than per session because that is the shape of the truth (see
    /// [`crate::AgentSession::session_scoped_approvals_for`]). Agents with one session-wide answer
    /// inherit the default and are unchanged; an ACP agent, whose answer depends on the option set
    /// *that request* offered, could not otherwise be asked at all.
    pub fn can_scope_approvals(&self, request_id: &str) -> bool {
        self.agent.session_scoped_approvals_for(request_id)
    }

    /// Stamp an event with the next seq, retain it for replay, and hand it back to be published.
    pub fn emit_event(&mut self, kind: EventKind, data: Value, now: &str) -> SessionEvent {
        self.emit_dated_event(kind, data, now, None)
    }

    pub(crate) fn emit_dated_event(
        &mut self,
        kind: EventKind,
        data: Value,
        now: &str,
        occurred_at: Option<&str>,
    ) -> SessionEvent {
        let event = SessionEvent {
            r#type: SessionEvent::TYPE.to_string(),
            session_id: self.session_id.clone(),
            seq: self.seq,
            ts: occurred_at.unwrap_or(now).to_string(),
            vendor_timestamp: occurred_at.map(|_| true),
            event: SessionEventEvent {
                kind,
                data: Some(data.clone()),
            },
            request_id: None,
        };
        self.seq += 1;
        let bytes = approx_bytes(&data, self.buffer_bytes_limit);
        self.buffer_bytes += bytes;
        self.buffer.push_back(Buffered {
            event: event.clone(),
            bytes,
        });
        self.trim_buffer();
        event
    }

    /// Always keep the newest event, even if it alone exceeds the cap.
    fn trim_buffer(&mut self) {
        while self.buffer.len() > 1
            && (self.buffer.len() > self.buffer_limit
                || self.buffer_bytes > self.buffer_bytes_limit)
        {
            if let Some(dropped) = self.buffer.pop_front() {
                self.buffer_bytes = self.buffer_bytes.saturating_sub(dropped.bytes);
            }
        }
    }

    /// "The next `user_message` reading exactly this text is theirs" — attribution for a mode where
    /// the log's only writer cannot know it.
    ///
    /// In `pty` mode §7.2 R2 forbids emitting a turn when it is sent, and the vendor transcript the
    /// tail reads records no identity at all, so a turn typed in CADRE came back anonymous and
    /// rendered as somebody else's to the very person who typed it.
    ///
    /// **Matched on the text, and only exactly.** A `clientMsgId` would be better and does not
    /// survive: the transcript is the vendor's file and carries nothing of ours. A turn the CLI
    /// rewrote before writing it down simply does not match and stays unattributed, which is the
    /// honest outcome — spending the oldest pending identity on whatever arrives would eventually
    /// put one person's name on another's words.
    #[allow(dead_code)]
    pub fn expect_user_message(
        &mut self,
        user_id: &str,
        name: &str,
        text: &str,
        client_msg_id: Option<&str>,
        now: &str,
    ) {
        self.drop_stale_authors(now);
        self.pending_authors.push(PendingAuthor {
            user_id: user_id.to_string(),
            name: name.to_string(),
            text: text.to_string(),
            client_msg_id: client_msg_id.map(str::to_string),
            at: parse_ms(now),
        });
        while self.pending_authors.len() > MAX_PENDING_AUTHORS {
            self.pending_authors.remove(0);
        }
    }

    /// Un-park the author a send parked, because that send was refused and its turn will never come
    /// back (#1503 review).
    ///
    /// Left parked, it would be spent on the next identical turn — a later send of the same words,
    /// or the same words typed straight into the terminal — stamping that turn with this send's name
    /// and `clientMsgId`, which tells this send's client a refused message arrived. Matched on the id
    /// rather than the text, so an identical send that *was* accepted keeps its own entry.
    pub fn forget_expected(&mut self, client_msg_id: &str) {
        if let Some(index) = self
            .pending_authors
            .iter()
            .position(|p| p.client_msg_id.as_deref() == Some(client_msg_id))
        {
            self.pending_authors.remove(index);
        }
    }

    /// Forget identities whose turn never came back.
    ///
    /// Not merely hygiene: an entry that is never matched is an entry that can be matched by the
    /// *wrong* event later. A message the CLI swallowed leaves a name parked against a string, and
    /// somebody typing the same words an hour later would be handed that name.
    fn drop_stale_authors(&mut self, now: &str) {
        let Some(now_ms) = parse_ms(now) else { return };
        let cutoff = now_ms - PENDING_AUTHOR_TTL_MS;
        while self
            .pending_authors
            .first()
            .is_some_and(|p| p.at.is_some_and(|at| at < cutoff))
        {
            self.pending_authors.remove(0);
        }
    }

    /// The two adjustments an agent event gets on its way into the log.
    ///
    /// Named for `session.ts:fromAgent` rather than for Rust's `from_*` convention: the name is the
    /// pointer back to the source, and a constructor-shaped rename would cost that.
    #[allow(clippy::wrong_self_convention)]
    pub fn from_agent(&mut self, kind: EventKind, data: Value, now: &str) -> Value {
        if kind == EventKind::PermissionWithdrawn {
            return withdrawal_only(&data);
        }
        self.attributed(kind, data, now)
    }

    /// Fill in the author of a tail-derived `user_message`, when this session parked one for it.
    ///
    /// Deliberately narrow: only `user_message`, only when the event carries **no** identity of its
    /// own, and only on an exact text match. This is a field being filled in on the way past, not a
    /// rewrite of the log.
    fn attributed(&mut self, kind: EventKind, data: Value, now: &str) -> Value {
        if kind != EventKind::UserMessage || self.pending_authors.is_empty() {
            return data;
        }
        let Some(object) = data.as_object() else {
            return data;
        };
        let Some(text) = object.get("text").and_then(Value::as_str) else {
            return data;
        };
        if object.contains_key("userId") {
            return data;
        }
        let text = text.to_string();
        self.drop_stale_authors(now);
        let Some(index) = self.pending_authors.iter().position(|p| p.text == text) else {
            return data;
        };
        let author = self.pending_authors.remove(index);
        let mut filled = object.clone();
        filled.insert("userId".into(), Value::String(author.user_id));
        filled.insert("name".into(), Value::String(author.name));
        if let Some(id) = author.client_msg_id {
            filled.insert("clientMsgId".into(), Value::String(id));
        }
        Value::Object(filled)
    }
}

/// A withdrawal, and **only** the three fields a withdrawal has.
///
/// The whole design rests on one claim: a `permission_withdrawn` can never be mistaken for a
/// decision, for as long as the record exists. That claim was true by convention — every emitter
/// writes the right shape — and convention is not an invariant. Nothing validates an event kind on
/// the way out, so an adapter that put `userId`, `name` or `decision` on a withdrawal would have
/// them land in the seq stream, the replay ring and the archive, where a later reader has no way to
/// know they were never meant to be there. Narrowed **here**, at the one boundary where
/// agent-authored data enters the log.
///
/// A missing field is left missing rather than defaulted: the protocol schema is what says a
/// withdrawal needs all three, and quietly inventing a `cause` would be this function committing the
/// sin it exists to prevent.
///
/// **Plus `subagentId`, and only because it is not a decision.** It names *who asked* — a subagent
/// whose question went away because the subagent stopped (#1034) — and the lifecycle reads it to
/// retire that question without settling the session's own turn. Dropping it here turned a stopped
/// subagent's withdrawal into a `cancelled` that ended the parent's turn and cleared every other
/// open question with it.
fn withdrawal_only(data: &Value) -> Value {
    let mut out = Map::new();
    if let Some(object) = data.as_object() {
        for key in [
            "requestId",
            "cause",
            "reason",
            cadre_protocol::lifecycle::SUBAGENT_ID_KEY,
        ] {
            if let Some(value) = object.get(key) {
                out.insert(key.to_string(), value.clone());
            }
        }
    }
    Value::Object(out)
}

pub(crate) fn approval_resolved_json(data: &ApprovalResolvedData) -> Value {
    let mut out = json!({
        "requestId": data.request_id,
        "userId": data.user_id,
        "name": data.name,
        "decision": data.decision,
        "scope": data.scope,
    });
    // Only when set, so a relay-stamped decision reads exactly as it always has.
    if let Some(origin) = data.origin {
        out["origin"] = json!(origin);
    }
    // Likewise only when true (#1417): a decision somebody made reads exactly as it always has.
    if data.automatic == Some(true) {
        out["automatic"] = json!(true);
    }
    out
}

pub(crate) fn permission_withdrawn_json(data: &PermissionWithdrawnData) -> Value {
    json!({ "requestId": data.request_id, "cause": data.cause, "reason": data.reason })
}

/// Estimate an event payload's retained size without serializing it (events arrive at agent token
/// rates). Sums string/key lengths and charges a flat cost per scalar. The walk is capped at
/// [`APPROX_NODE_BUDGET`] nodes and [`APPROX_DEPTH_BUDGET`] levels; exhausting either charges
/// `over_budget`, i.e. treats an unusual payload as large. Undercounting only loosens the ring's byte
/// cap and overcounting only shortens scrollback — neither can produce a wrong event.
#[must_use]
/// The `mentions` array of a logged `user_message`, as typed refs.
///
/// Lenient by design: this reads events **this daemon already accepted and numbered**, so a ref it
/// cannot parse is a version skew rather than an attack, and dropping one costs a name in a wrapper
/// instead of a whole recovered queue.
fn parse_mentions(raw: &[Value]) -> Vec<cadre_protocol::generated::MentionRef> {
    raw.iter()
        .filter_map(|value| serde_json::from_value(value.clone()).ok())
        .collect()
}

/// Whether this `user_message` payload is the one that flushed a held exchange.
///
/// Read off `injected` rather than by looking for the wrapper text in `fullText`: the marker is the
/// structured claim, and matching prose would break the moment the wrapper's wording is reworded —
/// which is a thing wording invites.
fn carried_a_side_conversation(data: &Value) -> bool {
    data.get("injected")
        .and_then(Value::as_array)
        .is_some_and(|spans| {
            spans.iter().any(|span| {
                span.get("kind").and_then(Value::as_str)
                    == Some(InjectedSpanKind::HumanSideConversation.as_str())
            })
        })
}

pub fn approx_bytes(value: &Value, over_budget: usize) -> usize {
    let mut state = WalkState {
        nodes: 0,
        over: false,
    };
    let total = walk(value, 0, &mut state);
    if state.over {
        over_budget
    } else {
        total
    }
}

struct WalkState {
    nodes: usize,
    over: bool,
}

fn walk(value: &Value, depth: usize, state: &mut WalkState) -> usize {
    if state.over {
        return 0;
    }
    if state.nodes >= APPROX_NODE_BUDGET || depth > APPROX_DEPTH_BUDGET {
        state.over = true;
        return 0;
    }
    state.nodes += 1;
    match value {
        Value::String(s) => s.chars().count(),
        Value::Array(items) => items.iter().map(|item| walk(item, depth + 1, state)).sum(),
        Value::Object(entries) => entries
            .iter()
            .map(|(key, item)| key.chars().count() + walk(item, depth + 1, state))
            .sum(),
        _ => APPROX_SCALAR_BYTES,
    }
}

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
