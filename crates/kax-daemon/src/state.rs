//! The manager's state and every decision that can be made without awaiting anything.
//!
//! Everything here runs under one `std::sync::Mutex` held by [`crate::manager::Inner`]. Two rules
//! make that safe, and both are visible in the shapes below rather than enforced by a type:
//!
//! - **Nothing in this file awaits.** Where an agent has to be called, the `Arc<dyn AgentSession>`
//!   is cloned out and the work is done by the caller (or a spawned task) after the guard drops.
//! - **Nothing in this file emits.** Events are pushed onto [`State::out`] and delivered by
//!   [`crate::manager::Inner::with_state`] once the guard is gone. In the TypeScript the event
//!   handlers re-enter the manager, and a re-entrant lock is a deadlock rather than a bug you can
//!   see.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use kax_daemon_support::timestamps::{format_utc_millis, from_epoch_millis, now_ms, parse_rfc3339};
use kax_protocol::binding::{permission_mode_grants_all, redact_endpoint};
use kax_protocol::generated::{
    ApprovalResolvedData, ApprovalResolvedDataDecision, ApprovalResolvedDataScope, BindingSpec,
    DaemonEvent, EventKind, InjectedSpanKind, McpServerConfig, MentionState,
    PermissionWithdrawalCause, PermissionWithdrawnData, Presence, PresenceViewer, QueueEntry,
    QueueState, Role, SessionActivityState, SessionCommands, SessionEvent, SessionEventEvent,
    SessionLifecycle, SessionLifecycleChange, SessionMode, SessionOccupant, SessionOccupantKind,
    SessionState, SessionStatus, SessionSummary, SlashCommand, StateUpdateData, StopReason, Turn,
    Vendor, Viewer,
};
use kax_protocol::lifecycle::{LifecycleInput, Operation};
use serde_json::{json, Value};

use crate::adapter::{AgentSession, ApprovalDecider, Decision, StartedAgent};
use crate::automation::Automation;
use crate::contact_channel::ApprovalContext;
use crate::manager::{Deps, Inner, ReplyContext};
use crate::session::{
    approval_resolved_json, parse_ms, permission_withdrawn_json, Buffered, QueuedMessage, Session,
    SessionOptions,
};

/// The `status` phases that end a turn — `kax_protocol::lifecycle`'s private list, which a pump
/// cannot reach. Claude's SDK says `result`, Codex's app-server `turn/completed`.
const SETTLED_PHASES: &[&str] = &["result", "turn/completed"];

/// Out-of-band events carry this seq rather than 0.
///
/// `packages/protocol/src/events.ts:59`. Not 0, because these never enter the replay ring and are
/// never archived, so they have no position among the numbered events — and claiming seq 0 asserted
/// a position they do not have, which put a refusal at the top of the transcript next to the spawn
/// banner instead of after the send it refused.
pub const OUT_OF_BAND_SEQ: i64 = -1;

/// Live tailers across ALL vendors, not per source: a per-source cap would multiply the ceiling by
/// the number of vendors. See design D6.
pub(crate) const DEFAULT_MAX_LIVE_MIRRORS: usize = 8;

/// Replay bytes retained across **all** evicted mirrors, so carrying a ring through eviction is not
/// a second unbounded table.
///
/// A live session's own ring is capped at 4 MB ([`crate::session::DEFAULT_BUFFER_BYTES_LIMIT`]), and
/// the number of mirrors that can ever have been materialised is bounded only by how many the user
/// opened — so retaining every ring unconditionally is 4 MB × that, which is not a bound. This is,
/// and it is generous against the real shape: a mirror's ring is what one backfill window
/// (1 MB / 500 lines) normalized to, so 32 MB holds tens of conversations and the cases beyond it
/// are the ones nobody has looked at in the longest time.
///
/// **Releasing a ring is not the old bug returning.** The mirror that loses one also loses its
/// `start_offset`, so its next materialise re-reads the backfill window exactly as a first attach
/// does. The cost of that branch is duplicated content for a viewer that still holds the earlier
/// seqs, which is why it is the fallback and not the design.
pub(crate) const DEFAULT_DEFERRED_SEED_BYTES: usize = 32 * 1024 * 1024;

/// One message to the attribution writer (#1133). `Drained` answers once every `Put` sent before it
/// has been written, which is how shutdown waits for them.
pub(crate) enum AttributionWrite {
    Put(kax_daemon_support::turn_attribution::TurnAttributionRecord),
    Drained(tokio::sync::oneshot::Sender<()>),
}

/// Composite key for the escalation map: requestIds are unique per session, not globally.
///
/// NUL as the separator rather than a dash or a colon: both of those occur inside real sessionIds
/// and requestIds, and a separator that can appear in a component lets two different pairs collide
/// on one key — which is the bug this composite exists to prevent.
pub(crate) fn escalation_key(session_id: &str, request_id: &str) -> String {
    format!("{session_id}\u{0}{request_id}")
}

/// Actions that [`State::track_native_id`] needs the async event pump to run outside the state
/// mutex.
pub(crate) struct TrackedNativeId {
    pub(crate) retire_mirror: Option<String>,
    pub(crate) persist_kept: bool,
}

/// How this daemon came to know about a session — **internal bookkeeping, never on the wire**.
///
/// This is what is left of the old `SessionClass` after the liveness model replaced it, and the
/// reduction is the point: origin answers exactly two questions, both about *files on disk* rather
/// than about what a user may do. `Spawned` means KAX launched the process, so its transcript is
/// KAX's to claim from discovery; `Discovered` means discovery found the transcript, so evicting
/// it from the roster is a cache decision rather than ending anything.
///
/// Every other consumer of the old class was asking who controls the session *now*, and those all
/// moved to [`State::state_of`]. Keeping origin here rather than on `SessionSummary` is what stops it
/// being read as a permission again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    Spawned,
    Discovered,
}

/// A reply channel back to one connection. Cloned into the outbox rather than called in place.
pub(crate) type Replier = Arc<dyn Fn(DaemonEvent) + Send + Sync>;

/// Something to send once the state lock is gone.
pub(crate) enum Outgoing {
    Broadcast(DaemonEvent, bool),
    Reply(Replier, DaemonEvent),
    /// Install or retire a terminal channel.
    ///
    /// **Not done inline, and that is the second lock rule rather than tidiness.** Building a bridge
    /// subscribes to the PTY, and disposing one flushes its last batch to every subscriber — which
    /// over the relay re-enters the manager and takes this very lock. Riding the outbox puts both on
    /// the far side of the guard, where every other side effect of a state change already is.
    Pty(PtyOp),
}

pub(crate) enum PtyOp {
    /// Replace whatever terminal this session had. `channel: None` means "it now has none", which is
    /// what an `sdk` binding replacing a `pty` one is.
    Install {
        session_id: String,
        channel: Option<Arc<dyn crate::adapter::PtyChannel>>,
    },
    Dispose {
        session_id: String,
    },
}

/// The durable work a finished session still owes, handed **out** of the state lock.
///
/// Issue #248. [`State::finish_session`] runs inside `with_state`, where nothing may await, and the
/// `live_session` row it has to clear is a database delete. The three ways out of that were: spawn
/// the clear (which is #149's C10 one layer along — an unawaited clear can lose to process exit),
/// reshape the pump, or hand the work back to the pump, which is already an `async` task and only
/// *called* `finish_session` from a synchronous closure. This is the third: the state decides, the
/// pump awaits. `Option::None` from `finish_session` means "nothing ended", which is not the same as
/// "nothing to clear" — an eviction and a rebind both leave the row to their successor.
#[must_use]
pub(crate) struct Finished {
    /// The vendor id this binding learned *after* its row was written, when it learned one. Passed to
    /// `retire_pty` as its second key; see that method's divergence note for why the row can be under
    /// two names at once.
    pub late_native_id: Option<String>,
}

/// Builds the tailer for a deferred mirror. `start_offset` resumes an evicted tailer exactly, so a
/// re-attach does not re-emit lines the client already saw.
pub type MirrorFactory = Arc<
    dyn Fn(
            Option<u64>,
        )
            -> futures::future::BoxFuture<'static, Result<StartedAgent, crate::adapter::AgentError>>
        + Send
        + Sync,
>;

pub(crate) struct DeferredMirror {
    pub factory: MirrorFactory,
    /// Continues seq numbering across evict / re-materialise.
    pub start_seq: i64,
    /// Where the evicted tailer had read to. `None` means "re-read the backfill window", which is
    /// what a mirror that has never been materialised wants — and what one whose [`Self::seed`] was
    /// released needs, since resuming past events nobody holds any more renders an empty
    /// conversation.
    pub start_offset: Option<u64>,
    pub last_attached_tick: u64,
    /// The replay ring the evicted tailer had built, handed back to the session that replaces it.
    ///
    /// Eviction is a cache decision about the **tailer** — the file handle and the poll — and was
    /// silently a decision about the conversation too: the ring went with it, while
    /// [`Self::start_offset`] made the resumed tailer skip everything it had already read. The
    /// result was a session whose summary advertised a `lastSeq` for events that existed nowhere,
    /// and which replayed nothing to every later attach, for good. Measured on a real machine: 42 of
    /// 76 listed sessions, the count growing with each pass over the roster.
    pub seed: Vec<Buffered>,
    /// `seed`'s estimated payload bytes, so the global budget is a sum rather than a walk.
    pub seed_bytes: usize,
}

pub(crate) struct LiveMirror {
    pub factory: MirrorFactory,
    pub last_attached_tick: u64,
}

/// The engine half of the conversation/binding split, per live session.
///
/// `conversation_id` is durable and survives every rebind; everything else describes the *current*
/// binding and holds the ingredients for building the next one, because that is exactly what a T1
/// does — it relaunches *these* args, under *this* cwd, with the endpoint materialised into *this*
/// env. Note the naming hazard the TypeScript records too: `binding_id` elsewhere in this crate is
/// a **relay** binding (which daemon↔relay connection a session belongs to) and has nothing to do
/// with a [`BindingSpec`].
///
/// **Two fields of the TypeScript's are deliberately absent**: `machineId` and `ownerUserId`. Both
/// exist there for the archive and fork paths, and both are now carried — but neither is *read*
/// from here: the machine id comes off the summary the archiver is handed, and the owner off
/// [`crate::ops::StartParams`], which is where the identity that authorised the spawn actually is.
/// The TypeScript writes both onto this row and reads neither. Carrying them here unread would be a
/// claim that a rebind maintains them.
pub(crate) struct LiveConversation {
    pub conversation_id: String,
    /// The live binding. Holds the endpoint **unredacted** — it is what the next process gets and
    /// what the next tier calculation compares against. Everything leaving the daemon goes through
    /// [`redact_binding`].
    pub binding: BindingSpec,
    pub cwd: String,
    /// Passthrough adapter args: everything except the typed binding keys.
    pub args: BTreeMap<String, Value>,
    /// Empty rather than `Option`, because every read merges it; `SpawnOptions::env` is a map too.
    pub env: BTreeMap<String, String>,
    /// `None` and `Some(empty)` are different answers: `None` means the caller never named any, and
    /// [`kax_protocol::binding::rebind_tier`] prices a target's servers against "nothing known"
    /// rather than against "known to be empty".
    pub mcp_servers: Option<BTreeMap<String, McpServerConfig>>,
    /// The vendor transcript this conversation resumes from. Known late for Codex.
    pub native_session_id: Option<String>,
    /// The native id this conversation's `artifact` row was last filed under, by a capture pass.
    ///
    /// `None` until the first pass finds the transcript. Compared with [`Self::native_session_id`]
    /// after every agent event so a settled turn wakes the capture loop while the row is still
    /// missing, rather than leaving it to the next tick (#1476).
    pub artifact_filed: Option<String>,
    /// Which incarnation of this row a rebind started against.
    ///
    /// The TypeScript compares object identity (`this.conversationOf.get(id) !== live`) to answer
    /// "was the conversation torn down while the new process was starting". Rust cannot: the row is
    /// owned by the state map and a rebind holds no reference to it across the `.await`. A
    /// monotonic stamp answers the same question by value — the same trick the permission rollback
    /// already plays with `epoch`, and for the same reason.
    pub generation: u64,
}

pub(crate) struct TurnLease {
    pub holder: Viewer,
    pub connection_id: String,
    pub cancel: crate::manager::Cancel,
    pub expires_at: String,
}

pub(crate) struct Connection {
    pub identity: Viewer,
    pub sessions: HashSet<String>,
}

/// One entry of the in-memory audit.
///
/// Only the *key* is read by the ported paths (`is_resolved`), and the three fields are kept anyway
/// because this map **is** the account of who approved what — the same reason the TypeScript keeps
/// them. Dropping them would leave a set that answers "was this decided" and can no longer answer
/// "by whom", which is the question the ledger exists for.
#[allow(dead_code)]
pub(crate) struct ResolvedEntry {
    pub by: Viewer,
    pub decision: Decision,
    pub ts: String,
}

/// What one `agent_question` offered, in the only detail validating an answer needs.
///
/// Read off the event the adapter emitted rather than from the adapter itself: the event is what
/// every client saw, so validating against it means the daemon accepts exactly what a correct card
/// could have produced from what it was shown.
#[derive(Clone, Debug)]
pub struct AskedShape {
    pub allow_notes: bool,
    pub questions: Vec<AskedQuestionShape>,
}

#[derive(Clone, Debug)]
pub struct AskedQuestionShape {
    pub id: String,
    /// `false` for `select` — including for a `kind` this build cannot read, which is the
    /// conservative direction: accepting one option where several were meant is recoverable, and
    /// accepting several where one was meant sends the vendor an answer it cannot represent.
    pub multi: bool,
    pub allow_other: bool,
    pub option_ids: Vec<String>,
}

impl AskedShape {
    /// Read the shape out of an `agent_question` payload, or `None` if it is not one.
    pub fn from_event(data: &Value) -> Option<Self> {
        let questions = data.get("questions")?.as_array()?;
        let mut out = Vec::with_capacity(questions.len());
        for question in questions {
            let id = question.get("id")?.as_str()?.to_string();
            let option_ids = question
                .get("options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .filter_map(|o| o.get("id").and_then(Value::as_str).map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            out.push(AskedQuestionShape {
                id,
                multi: question.get("kind").and_then(Value::as_str) == Some("multi_select"),
                allow_other: question
                    .get("allowOther")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                option_ids,
            });
        }
        Some(Self {
            allow_notes: data
                .get("allowNotes")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            questions: out,
        })
    }

    /// Why this answer cannot be delivered, or `None` when it can.
    ///
    /// Every rule refuses rather than sanitises. A sanitised answer is one the person did not give,
    /// delivered under their name.
    pub fn refuse(
        &self,
        answered: bool,
        answers: &[AnswerItem],
        notes: Option<&str>,
    ) -> Option<String> {
        if notes.is_some_and(|n| !n.is_empty()) && !self.allow_notes {
            return Some("this question does not carry notes".into());
        }
        let mut answered_ids: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
        for item in answers {
            let Some(question) = self.questions.iter().find(|q| q.id == item.question_id) else {
                return Some(format!("no question {} was asked", item.question_id));
            };
            // **One entry per question.** Two entries for one question each pass every rule below
            // on their own, and the adapter keys its payload by question *text*, so the second
            // silently overwrites the first: the audit event would record both answers and the
            // vendor would receive one. It also smuggles two options past the single-select rule,
            // one per entry.
            if !answered_ids.insert(item.question_id.as_str()) {
                return Some(format!("question {} is answered twice", question.id));
            }
            if item.option_ids.len() > 1 && !question.multi {
                return Some(format!(
                    "question {} takes one option, not {}",
                    question.id,
                    item.option_ids.len()
                ));
            }
            let mut seen: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
            for option_id in &item.option_ids {
                if !question.option_ids.iter().any(|id| id == option_id) {
                    return Some(format!(
                        "question {} does not offer option {option_id}",
                        question.id
                    ));
                }
                if !seen.insert(option_id.as_str()) {
                    return Some(format!("option {option_id} is selected twice"));
                }
            }
            let has_other = item.other.as_deref().is_some_and(|o| !o.is_empty());
            if has_other && !question.allow_other {
                return Some(format!(
                    "question {} does not accept a custom answer",
                    question.id
                ));
            }
            // **A single-select takes one answer, and a custom answer is one.** Allowing both left
            // the adapter to send the option and drop the custom text while the audit event
            // recorded both — the vendor and the record disagreeing about what a person said.
            if !question.multi && has_other && !item.option_ids.is_empty() {
                return Some(format!(
                    "question {} takes one answer: an option or a custom answer, not both",
                    question.id
                ));
            }
        }
        // **A skip needs no content and an answer does.** Without this an empty `answered` reaches
        // the vendor as an allow with nothing in it, which the model reads as a person having
        // considered the question and chosen nothing — the exact false claim this whole feature
        // exists to stop. Somebody who wants to answer nothing is skipping, and says so.
        // **A skip carries nothing, because nothing it carried would be delivered.** The adapter
        // sends a bare denial for a skip, so answers or notes attached to one would be recorded in
        // `question_answered` under a person's name having never reached the agent — a record of
        // something that did not happen.
        if !answered {
            if !answers.is_empty() {
                return Some("a skipped question carries no answers".into());
            }
            if notes.is_some_and(|n| !n.is_empty()) {
                return Some("a skipped question carries no notes".into());
            }
        }
        if answered {
            let empty = answers.iter().all(|item| {
                item.option_ids.is_empty() && item.other.as_deref().unwrap_or("").is_empty()
            }) && notes.unwrap_or("").is_empty();
            if empty {
                return Some(
                    "an answer must select something, write a custom answer, or carry notes; to \
                     answer nothing, skip instead"
                        .into(),
                );
            }
        }
        None
    }
}

/// One question's answer, owned, as the daemon carries it between validation and delivery.
#[derive(Clone, Debug)]
pub struct AnswerItem {
    pub question_id: String,
    pub option_ids: Vec<String>,
    pub other: Option<String>,
}

pub(crate) struct Escalation {
    pub session_id: String,
    pub cancel_timer: crate::manager::Cancel,
}

/// One session's automation, plus the handle that disarms its pending fire.
///
/// The cancel handle is the half that is easy to leave out and expensive to omit. Every path that
/// stops a loop — pause, clear, replacement, losing the session, the session ending — has to disarm
/// the timer as well as change the status, or a fire lands afterwards against a loop that says it is
/// not running. The engine would refuse it ([`Automation::on_fire`] checks the status), so the bug
/// would not inject a turn; it would leak a timer per pause, and on a session paused and resumed all
/// afternoon that is a slow accumulation nothing ever reports.
pub(crate) struct ArmedAutomation {
    pub automation: Automation,
    /// `Some` while a fire is pending. Firing clears it; so does every stop path.
    pub cancel_fire: Option<crate::manager::Cancel>,
    /// When the armed fire is due, RFC 3339, for `nextFireAt` on the event.
    pub next_fire_at: Option<String>,
    /// Which arming the pending fire belongs to — **and `Cancel` alone is not enough without it.**
    ///
    /// Found by an independent review. A timer callback does not do the work; it *spawns* a task
    /// that then waits for this lock. So `Cancel` can be called after the callback has already run,
    /// which cancels nothing: the spawned task is still queued. If a pause, a clear or a
    /// replacement lands in that window, the queued task wakes, finds whatever loop is there now,
    /// and fires it — an extra turn, on a cadence nobody chose, for a loop that may have been armed
    /// a millisecond ago.
    ///
    /// So every arming takes a number, the fire carries the number it was armed with, and a fire
    /// whose number has moved on is dropped. That is checkable under the same lock that does the
    /// work, which is the only place it can be checked soundly.
    pub generation: u64,
}

impl ArmedAutomation {
    fn new(automation: Automation) -> Self {
        Self {
            automation,
            cancel_fire: None,
            next_fire_at: None,
            generation: 0,
        }
    }

    /// Disarm whatever is pending, and invalidate any fire already in flight for it.
    ///
    /// Bumping the generation is the half that actually stops a fired-but-not-yet-run timer;
    /// `cancel_fire` only stops one that has not fired. Both are needed and neither is redundant.
    fn disarm(&mut self) {
        if let Some(cancel) = self.cancel_fire.take() {
            cancel();
        }
        self.next_fire_at = None;
        self.generation = self.generation.wrapping_add(1);
    }
}

/// Insertion-ordered map.
///
/// Insertion-ordered map with O(1) lookups.
///
/// Not a convenience: presence lists viewers in the order their connections attached and
/// `session.list.result` lists sessions in the order they were registered, both of which a client
/// renders directly. A `HashMap` makes that arbitrary and a `BTreeMap` makes it alphabetical — two
/// different rules wearing the same code. Pairing the ordered `Vec` with a `HashMap` index keeps
/// insertion order exact while avoiding O(N²) scans across hundreds of discovered sessions.
pub(crate) struct OrderedMap<V> {
    entries: Vec<(String, V)>,
    index: HashMap<String, usize>,
}

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            index: HashMap::new(),
        }
    }
}

impl<V> OrderedMap<V> {
    pub fn get(&self, key: &str) -> Option<&V> {
        let &idx = self.index.get(key)?;
        self.entries.get(idx).map(|(_, v)| v)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        let &idx = self.index.get(key)?;
        self.entries.get_mut(idx).map(|(_, v)| v)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    pub fn insert(&mut self, key: String, value: V) {
        if let Some(&idx) = self.index.get(&key) {
            self.entries[idx].1 = value;
        } else {
            let idx = self.entries.len();
            self.index.insert(key.clone(), idx);
            self.entries.push((key, value));
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        let idx = self.index.remove(key)?;
        let (_, removed) = self.entries.remove(idx);
        for (k, _) in &self.entries[idx..] {
            if let Some(pos) = self.index.get_mut(k) {
                *pos -= 1;
            }
        }
        Some(removed)
    }

    pub fn keys(&self) -> Vec<String> {
        self.entries.iter().map(|(k, _)| k.clone()).collect()
    }

    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.entries.iter().map(|(_, v)| v)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.index.clear();
    }
}

/// A branch's carried conversation, waiting for its turn (#1027).
#[derive(Clone, Debug)]
pub(crate) struct PendingSeed {
    pub text: String,
    /// The `clientMsgId` it is reserved for, while the branch's own first message is on its way.
    /// `None` once that message was refused: the next one takes it.
    pub for_msg: Option<String>,
}

pub(crate) struct State {
    pub deps: Arc<Deps>,
    /// For timer callbacks and spawned tasks. `Weak` so the timers a session owns cannot keep the
    /// manager alive after the last handle is dropped.
    pub me: Weak<Inner>,

    pub sessions: OrderedMap<Session>,
    /// Sessions removed by `stop` whose pump has not finished yet.
    ///
    /// The TypeScript's `stop()` deletes the map entry and then awaits the agent, so the `onClose`
    /// that emits the ended lifecycle runs against a `Session` the map no longer holds — it works
    /// because the closure captured the object. This is that capture, made explicit.
    pub closing: HashMap<String, Session>,
    /// A failed adapter stop cannot become positive settlement merely because its pump vanished.
    /// Once-only identities pre-recorded by internal durable callers.
    pub reserved_spawn_ids: std::collections::HashSet<String>,
    pub uncertain_stops: std::collections::HashSet<String>,
    /// **The seq a session id's next registration must start at, at the least.**
    ///
    /// A client keys a transcript on the session id and de-duplicates it on `seq`, so within one
    /// id the stream has to go forwards for as long as this daemon runs. A rebind and a re-attached
    /// mirror carry their numbering through `register`'s `resumed`; an *awakening* stops the
    /// mirror and starts a managed session under the same id, and that registered from 0 again.
    /// Every event of the resumed agent then reused a seq the client already held from the mirror
    /// and was dropped as a replay: a person typed into a mirrored conversation and saw neither
    /// their message nor the reply. Written wherever a `Session` or a deferred mirror is retired,
    /// read by `register`.
    pub seq_floor: HashMap<String, i64>,
    pub summaries: OrderedMap<SessionSummary>,
    /// Daemon-harvested file paths touched by vendor tool calls per session (#996 §3), bounded
    /// per session. Never populated from client-asserted commands — only from vendor `ToolCall`
    /// events observed by the daemon.
    pub evidence_files: HashMap<String, std::collections::VecDeque<String>>,
    pub deferred_mirrors: OrderedMap<DeferredMirror>,
    pub live_mirrors: OrderedMap<LiveMirror>,
    /// One gate per mirror being materialised.
    ///
    /// A `tokio::sync::Mutex` rather than a `Notify`, and the difference is a real race rather than
    /// taste: `Notify::notified()` only wakes for notifications that arrive *after* the future is
    /// created, and the waiter can only create that future once it has dropped the state lock — so a
    /// builder that finishes in that window leaves the waiter parked forever. Awaiting a mutex has
    /// no such window.
    pub materialising: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    pub mirror_tick: u64,
    pub live_mirror_cap_warned: bool,
    pub mirror_resume_ids: HashMap<String, String>,

    /// Sessions whose send queue an `end_turn` settle has just made deliverable.
    ///
    /// **Parked rather than acted on**, for the rule at the top of this file: a flush emits events
    /// and awaits `AgentSession::send`, and this file may do neither. The pump takes the list the
    /// moment it drops the state guard (`spawn_pump`), which is also what makes the flush safe
    /// against a race with an ordinary send — both re-read the queue under the lock, and whichever
    /// arrives second finds it already empty and does nothing.
    pub flush_due: Vec<String>,
    /// A model chosen while a turn was running, per session, waiting for that turn to settle
    /// (#1418). Mirrored onto `SessionSummary::pending_model` so every window can say so.
    ///
    /// **Held here rather than sent to the agent**, because a vendor's in-place switch is not
    /// scoped to a turn: Claude's `set_model` control request is answered while the turn runs, and
    /// nothing about it promises the turn's remaining tool rounds stay on the old model — which is
    /// the turn the person asked to leave alone. The daemon is the only party that sees the turn end and the queued message
    /// go out on the same lock, so it is the only one that can put the switch between them.
    ///
    /// The context is the picker's own, kept so the switch is attributed to them in
    /// `binding_changed` and a refusal reaches them, exactly as if it had run at once.
    pub pending_models: HashMap<String, PendingModel>,
    /// Sessions whose turn just settled with a [`Self::pending_models`] entry waiting. Parked for
    /// the pump to apply, and drained **before** [`Self::flush_due`] by `run_due_flushes`, so a
    /// queued follow-up is the first turn under the new model rather than the last under the old.
    pub model_due: Vec<String>,
    /// Stamps each [`PendingModel`], so the turn-end apply can tell the pick it started with from
    /// one that replaced it (or re-parked it) while it waited on the rebind gate.
    pub pending_model_generation: u64,

    pub session_bindings: HashMap<String, String>,
    /// What a resting conversation has been *asked* to come back as, until something wakes it.
    ///
    /// A conversation nothing is running still has a model picker beside the composer, because the
    /// composer's own note promises that sending will start the agent again — and a process that is
    /// about to be started can be started under any model. Choosing one therefore has to be
    /// recordable without starting anything: a picker that launched a vendor process on selection
    /// would be a control whose cost nobody agreed to, and one that did nothing at all is the
    /// defect this map exists to fix.
    ///
    /// Consumed by [`crate::SessionManager::awaken`], which is the only place it can be honoured —
    /// there is no agent to tell until one exists. Not durable: a daemon restart forgets it, which
    /// is the same tier of promise as `deferred_mirrors`' offsets and for the same reason (the
    /// binding the conversation actually resumes under is recorded when it resumes).
    pub pending_rebind: HashMap<String, kax_protocol::generated::RebindTarget>,
    pub origins: HashMap<String, Origin>,
    /// Conversations awakened or taken over in place, keyed by vendor-native id. Never cleared,
    /// because the transcript outlives the session.
    pub taken_over: HashSet<String>,
    /// Vendor-native ids of sessions KAX spawned, so discovery skips kaxd's own rollouts.
    /// Intentionally never cleared, for the same reason.
    pub claimed_native_ids: HashSet<String>,

    /// sessionId → requestId → who decided + outcome. First decision wins. This map **is** the
    /// in-memory audit.
    pub resolved: HashMap<String, HashMap<String, ResolvedEntry>>,
    /// sessionId → requestIds the agent has asked about and nobody has answered yet. This is what
    /// makes a decision auditable: without it a decision records an attributed audit entry for any
    /// id at all, including one the agent never raised. A `Vec` rather than a set because withdrawal
    /// emits one event per open id and their order is the order they were asked in.
    pub pending_requests: HashMap<String, Vec<String>>,
    /// sessionId → requestId → what an `agent_question` actually offered.
    ///
    /// **Kept so an answer can be validated against the ask.** The adapter holds the vendor's own
    /// copy, but validation belongs on this side: an answer naming a question that was never asked,
    /// picking an option that was never offered, or giving several options to a single-select must
    /// be refused *before* it reaches a vendor, where it would either produce nonsense tool input or
    /// silently answer a different question. The card cannot construct any of those; a relay peer or
    /// an older client can.
    ///
    /// Beside `pending_requests` rather than inside it because only questions have a shape, and the
    /// ledger is shared with permissions, which have none.
    pub asked_questions: HashMap<String, HashMap<String, AskedShape>>,
    /// sessionId → **who switched the approval gate off**, for as long as it is off.
    ///
    /// Not on the binding, which is a wire type and reaches every viewer: this is the daemon's own
    /// note of an identity, and it exists so an auto-allowed request can be recorded against a real
    /// person. That is not bookkeeping — `crates/kax-adapter`'s permission code refuses a
    /// synthetic approver on the grounds that "the audit log's value is that every row names a real
    /// person who really decided, and a synthetic approver spends it", and a gate that answered on
    /// its own with nobody's name attached would spend it just as thoroughly.
    ///
    /// Absent for every session in `ask`, which is why the gate reads *this* map rather than the
    /// mode alone: no name, no automatic answer.
    ///
    /// The flag is [`crate::ReplyContext::local`] of whoever set the mode, so an automatic answer
    /// in their name is labelled as a claimed one exactly as their own click would be (#893).
    pub permission_mode_by: HashMap<String, (Viewer, bool)>,
    /// Sessions this machine's owner started over the local socket. A rebind relaunches the agent
    /// with the same answer, so a session that had plugin tools keeps them (spec 2026-10-16).
    pub started_locally: std::collections::HashSet<String>,
    pub escalations: HashMap<String, Escalation>,
    /// sessionId → its standing automation, and the timer arming its next loop fire.
    ///
    /// **On `State` rather than on `Session`, deliberately.** A rebind replaces the `Session` object
    /// while the *conversation* continues (§4.2), so a loop stored on the session would be silently
    /// discarded by the one operation whose whole point is that the conversation survives it. Keyed
    /// by session id, which is what every other cross-binding map here is keyed by.
    pub automation: HashMap<String, ArmedAutomation>,

    pub connections: OrderedMap<Connection>,
    /// sessionId → userId → role. Only explicit grants are stored; absence falls through to the
    /// machine default and then to `collaborator`.
    pub roles: HashMap<String, HashMap<String, Role>>,
    /// 3R: machine-level default roles from relay shares. Consulted beneath per-session grants;
    /// relay-verified userIds are what make this enforceable rather than advisory.
    ///
    /// `Some(None)` is an **explicit revocation** (issue #103, the relay's `share.revoked`) and is
    /// deliberately not the same as an absent entry. See
    /// [`crate::SessionManager::revoke_default_role`]: deleting the entry would let
    /// [`Self::effective_role`] fall through to its `collaborator` default and *promote* a revoked
    /// observer.
    pub default_roles: HashMap<String, Option<Role>>,
    /// 3R: the relay's answer to `GET /machines/{id}/owner` — the one user whose access to this
    /// machine comes from **owning** it rather than from a share.
    ///
    /// Separate from [`Self::default_roles`] because that map is the share snapshot and the relay
    /// never issues a self-share: `computeMachineShares` skips the owner deliberately, since the
    /// lattice consults shares before ownership and a workspace member maps to `collaborator`, so a
    /// self-share would *demote* them on their own machine. The consequence was that the owner
    /// reaching their own machine over the relay resolved to no role at all, and every `fs.*`
    /// request was denied `no-role` — an empty Browse dialog on your own filesystem.
    ///
    /// A plain `Option<String>`, not a set: a machine has one owner, and re-reading it on every
    /// `refresh_grantees` means a transfer takes effect on the next refresh.
    pub machine_owner: Option<String>,

    pub conversation_of: HashMap<String, LiveConversation>,
    /// Sessions whose agent is being torn down for a rebind.
    ///
    /// **This is the one suppression the epoch match cannot express**, and the difference is worth
    /// stating because an eviction *is* expressed by it. `evict_mirror` takes the session out of
    /// `sessions` before stopping the agent, so `finish_session` finds no registration and returns
    /// without a word. A T1 cannot do that: it has to emit the `rebound` withdrawals **into the
    /// outgoing session's own stream** (they belong where the requests did), and it has to read the
    /// outgoing seq and replay ring afterwards to hand them to the replacement — so the outgoing
    /// registration must still be reachable while its pump ends. With the id still in `sessions` at
    /// the outgoing epoch, `finish_session` would match and broadcast `ended` for a conversation
    /// that is not ending. Hence an explicit set, exactly as the TypeScript has one.
    pub rebinding: HashSet<String>,
    /// Sessions with a rebind **anywhere** inside `do_rebind` right now — wider than
    /// [`Self::rebinding`], and answering a different question.
    ///
    /// `stop` waits for an in-flight rebind to settle, and the wait is a lock acquisition, so it
    /// must never run on a task that already holds that lock. Two paths do: the T1 failure branch
    /// calls `stop` itself, and `do_rebind`'s "awaken a discovered conversation into the mode asked
    /// for" branch calls `awaken`, which calls `stop`. The TypeScript guards only the first (its
    /// `rebinding` set), which leaves the second awaiting the very promise it is running inside —
    /// a hang. This set covers both.
    ///
    /// Skipping the wait costs nothing that matters: what actually protects a rebind from a
    /// concurrent teardown is [`LiveConversation::generation`], not the ordering. A `stop` that
    /// lands mid-rebind removes the conversation row, the generation check then fails, and the
    /// replacement agent is stopped instead of being registered over a session that is gone.
    pub rebind_active: HashSet<String>,
    /// One in-flight rebind per session — invariant I1.
    ///
    /// A `tokio::sync::Mutex` because it is **fair**: waiters are served in the order they started
    /// waiting, which is what makes "each request recomputes its tier against the binding the
    /// previous one produced" a property rather than a hope. The TypeScript gets the same ordering
    /// from chaining promises.
    pub rebind_gates: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// How many callers are holding or queued on each gate, so the map can be pruned. See
    /// `SessionManager::acquire_rebind_gate` for why `Arc::strong_count` is not the answer.
    pub rebind_waiters: HashMap<String, usize>,
    pub spawn_requests: HashMap<String, String>,
    /// A branch's carried conversation (#1027), waiting for the one turn it rides — the first send
    /// the branch makes itself, immediately after the session starts. See `SessionManager::branch`.
    pub pending_branch_seeds: HashMap<String, PendingSeed>,
    /// Awakenings in flight. Invariant I1 at the one entry that is triggered *implicitly*: two
    /// messages typed into a dead conversation in quick succession must not start two agents against
    /// one transcript. A mutex for the same reason [`State::materialising`] is one.
    pub awakening: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    pub provider_switches: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// Input and queue admissions settle before a rewind captures its durable delivery barrier.
    pub rewind_deliveries: HashMap<String, Arc<tokio::sync::RwLock<()>>>,
    pub file_restore_roots: HashSet<String>,
    /// Sessions whose occupying process a take-over is stopping right now. One stop per session at
    /// a time: a second `session.takeover` while the first is still waiting on the process is
    /// refused with `stopInProgress` rather than signalling it again - a second graceful request
    /// would come back as a refusal for work the first is about to finish, and a second *kill*
    /// would race the awaken that follows the first.
    pub stopping: HashSet<String>,
    pub turns: HashMap<String, TurnLease>,
    pub last_broadcast_state: HashMap<String, String>,
    pub tracked_sessions: HashMap<String, bool>,

    /// One archiver per live session, while it is archiving.
    ///
    /// Kept in the state map rather than beside it because every read of it is a decision taken
    /// with the rest of the state — "is this session still running, and does it already have one"
    /// is one question, and answering half of it under a different lock is how a stop and a start
    /// end up both believing they own the archiver.
    pub archivers: HashMap<String, Arc<kax_archive::SessionArchiver>>,
    /// New session ids a `session.fork` is currently building. See `archive::ForkReservation`.
    pub forking: HashSet<String>,
    /// Exactly one capture loop per binding (§2.2). Replaced, never doubled, on rebind.
    pub captures: HashMap<String, Arc<kax_daemon_support::conversation::vault::CaptureLoop>>,
    /// Sessions whose current binding has a terminal, and the native id its `live_session` row was
    /// written under.
    ///
    /// This is the reduction of the TypeScript's `ptyBridges.has(sessionId)`: the bridge is the
    /// terminal *channel*, which this crate does not carry (see `lib.rs`), while the question
    /// `retirePty` asks of it is only "did this binding have a PTY, and under what name did I
    /// record it". Recording the name rather than re-deriving it matters for Codex, whose native id
    /// is learned late — a row written under one name and cleared under another is a row that never
    /// goes away.
    pub pty_sessions: HashMap<String, String>,
    /// PTYs from an **earlier** daemon that are still running, keyed by native session id. Read by
    /// the spawn gate; see [`crate::durability`].
    pub foreign_live_ptys:
        HashMap<String, kax_daemon_support::conversation::store::LiveSessionRecord>,

    /// What a *person* chose about each session: the name they typed (`session.rename`) and whether
    /// they filed it away (`session.setDone`, design D2/D9). One mechanism for one class of data —
    /// see [`kax_daemon_support::session_meta`].
    ///
    /// **Loaded once at boot** by [`crate::SessionManager::hydrate_session_meta`] and consulted
    /// synchronously whenever a summary is built, which is the only shape that works here: a summary
    /// is built under this lock (`register_deferred_mirror`), and nothing under this lock may await.
    ///
    /// It is also where "this session still exists" is recorded, by
    /// [`Self::apply_session_meta`]: the set's order is its eviction queue, and a registration moves
    /// the row to the back, so the cap discards rows for sessions nothing can find rather than rows
    /// written longest ago (issue #369).
    ///
    /// It is a *cache of the table plus the live edits*, so the two can disagree in exactly one way,
    /// deliberately: when the cap evicts a record, the row that is already on the roster keeps its
    /// name and flag and loses only its durability. Clearing the summary too would silently un-file
    /// or un-name a session in front of the user as a side effect of somebody else changing theirs.
    ///
    /// The honest limit of that: an evicted record is gone from *this* set, so a row **rebuilt**
    /// later — re-discovered, awakened, forked — comes back un-named and un-filed, exactly as it
    /// would after a restart. The metadata outlives eviction only for as long as the summary it is
    /// already on does.
    pub session_meta: kax_daemon_support::session_meta::SessionMetaSet,

    /// What each mirrored transcript was last derived to be about, read once at boot.
    ///
    /// A set rather than a store handle for [`Self::session_meta`]'s reason exactly: it is consulted
    /// in [`Self::apply_session_meta`], which runs under the state lock where nothing may await. That
    /// is also what it is *for* — a title that cannot be read there is a title that cannot reach the
    /// first roster, and a roster published without one names every conversation after its folder.
    /// See [`kax_daemon_support::mirror_title`].
    pub mirror_titles: kax_daemon_support::mirror_title::MirrorTitleSet,
    /// What `locate` last read out of each transcript file, loaded once at boot.
    ///
    /// Lives here rather than inside `MirrorDiscovery` for [`Self::mirror_titles`]'s reason: the
    /// store is the manager's, and discovery reaches it through the `MirrorManager` seam. Unlike
    /// that one it is never consulted while a summary is built — it is read during a sweep, to
    /// decide whether a file has to be opened. See [`kax_daemon_support::mirror_entry`].
    pub mirror_entries: kax_daemon_support::mirror_entry::MirrorEntrySet,
    /// Who composed each turn this daemon delivered, loaded once at boot and appended to on every
    /// delivery. Consulted under the lock whenever the tail hands in a `user_message` that names no
    /// author, which is how a conversation rebuilt from the vendor's transcript gets its
    /// attribution back (#1133). See [`kax_daemon_support::turn_attribution`].
    pub turn_attributions: kax_daemon_support::turn_attribution::TurnAttributionSet,
    /// The writer task's queue, once something has been remembered. See
    /// [`Self::attribution_writer`].
    pub(crate) attribution_writes: Option<tokio::sync::mpsc::UnboundedSender<AttributionWrite>>,

    /// Serialises writes of the metadata table, so the **last command is the last write**.
    ///
    /// The state mutex orders the mutations; it cannot order the `store.save` each of them starts
    /// after the guard drops, because those are on separate tasks. Two viewers filing and un-filing
    /// the same session within one write could otherwise land out of order and leave the *earlier*
    /// snapshot on disk. A `tokio::sync::Mutex` for the reason `rebind_gates` is one: it is fair, so
    /// waiters are served in the order they queued — and the writer re-reads [`Self::session_meta`]
    /// under it, so even a caller that queued out of order publishes the current truth rather than a
    /// stale capture. (Raised by an independent review.)
    pub meta_save_gate: Arc<tokio::sync::Mutex<()>>,

    /// Whether the metadata in [`Self::session_meta`] may be published back to the store.
    ///
    /// `true` unless a boot read actually **failed**, which is the one case where the in-memory set is
    /// not a superset of the table's contents. Every write replaces the whole table
    /// (`SessionMetaStore::save`), so publishing an empty set after a failed read would delete every
    /// row the daemon could not read — a transient lock or a permission problem turning into
    /// permanent data loss on the next rename. Suppressing the write costs the durability of this
    /// session's changes and nothing else; the next boot that *can* read the table recovers.
    ///
    /// Deliberately `true` for a manager that never hydrates at all: there is nothing to distrust
    /// there, and treating "never asked" as "read failed" would silently stop persisting for every
    /// embedder that does not call [`crate::SessionManager::hydrate_session_meta`]. (Raised by an
    /// independent review.)
    pub session_meta_writable: bool,

    pub stopping_all: bool,
    /// The vendors whose CLI an update is replacing right now (#1371). A conversation of one of
    /// them is not awakened until the update is over: the chats the update ended stay resting, and
    /// a message typed into one during the update would otherwise start the *old* binary -- a
    /// process the confirmed plan never listed, holding open the file the update is replacing.
    pub vendors_updating: HashSet<Vendor>,
    pub next_epoch: u64,
    /// Stamps [`LiveConversation::generation`]. Separate from `next_epoch`, which counts agent
    /// registrations: a T1 mints one of each and they answer different questions.
    pub next_generation: u64,

    /// Per-`cwd` cache for [`repo_root`] during mirror sweeps so hundreds of sessions in the same
    /// project folder do not repeatedly walk parent directories for `.git` under the state mutex.
    pub repo_root_cache: HashMap<String, (std::time::Instant, Option<String>)>,

    /// Explicit session-to-session grants (`caller_session_id -> target_session_id -> access`)
    /// (#2063). Managed by `session.peer.grant` / `session.peer.revoke`.
    pub peer_grants: HashMap<String, HashMap<String, kax_protocol::generated::SessionPeerAccess>>,
    /// Loop-safety hop counter per session (#2063). Absent means hop 0.
    pub peer_hops: HashMap<String, u8>,

    pub out: Vec<Outgoing>,
}

impl State {
    pub fn new(deps: Arc<Deps>, me: Weak<Inner>) -> Self {
        // Read before the literal moves `deps`: the `deps` field is initialised first, so reaching
        // through it below would be a use-after-move.
        let deps_meta_cap = deps.session_meta_cap;
        let deps_attribution_cap = deps.turn_attribution_cap;
        Self {
            deps,
            me,
            sessions: OrderedMap::default(),
            closing: HashMap::new(),
            reserved_spawn_ids: std::collections::HashSet::new(),
            uncertain_stops: std::collections::HashSet::new(),
            seq_floor: HashMap::new(),
            summaries: OrderedMap::default(),
            evidence_files: HashMap::new(),
            deferred_mirrors: OrderedMap::default(),
            live_mirrors: OrderedMap::default(),
            materialising: HashMap::new(),
            mirror_tick: 0,
            live_mirror_cap_warned: false,
            mirror_resume_ids: HashMap::new(),
            flush_due: Vec::new(),
            pending_models: HashMap::new(),
            model_due: Vec::new(),
            pending_model_generation: 0,
            session_bindings: HashMap::new(),
            pending_rebind: HashMap::new(),
            origins: HashMap::new(),
            taken_over: HashSet::new(),
            claimed_native_ids: HashSet::new(),
            resolved: HashMap::new(),
            pending_requests: HashMap::new(),
            asked_questions: HashMap::new(),
            permission_mode_by: HashMap::new(),
            started_locally: std::collections::HashSet::new(),
            escalations: HashMap::new(),
            automation: HashMap::new(),
            connections: OrderedMap::default(),
            roles: HashMap::new(),
            default_roles: HashMap::new(),
            machine_owner: None,
            conversation_of: HashMap::new(),
            rebinding: HashSet::new(),
            rebind_active: HashSet::new(),
            rebind_gates: HashMap::new(),
            rebind_waiters: HashMap::new(),
            spawn_requests: HashMap::new(),
            pending_branch_seeds: HashMap::new(),
            awakening: HashMap::new(),
            provider_switches: HashMap::new(),
            rewind_deliveries: HashMap::new(),
            file_restore_roots: HashSet::new(),
            stopping: HashSet::new(),
            turns: HashMap::new(),
            last_broadcast_state: HashMap::new(),
            tracked_sessions: HashMap::new(),
            archivers: HashMap::new(),
            forking: HashSet::new(),
            captures: HashMap::new(),
            pty_sessions: HashMap::new(),
            foreign_live_ptys: HashMap::new(),
            session_meta: kax_daemon_support::session_meta::SessionMetaSet::with_cap(deps_meta_cap),
            mirror_titles: kax_daemon_support::mirror_title::MirrorTitleSet::default(),
            mirror_entries: kax_daemon_support::mirror_entry::MirrorEntrySet::default(),
            turn_attributions: kax_daemon_support::turn_attribution::TurnAttributionSet::with_cap(
                deps_attribution_cap,
            ),
            attribution_writes: None,
            meta_save_gate: Arc::new(tokio::sync::Mutex::new(())),
            session_meta_writable: true,
            stopping_all: false,
            vendors_updating: HashSet::new(),
            next_epoch: 0,
            next_generation: 0,
            repo_root_cache: HashMap::new(),
            peer_grants: HashMap::new(),
            peer_hops: HashMap::new(),
            out: Vec::new(),
        }
    }

    /// Remove all session-to-session grants (as caller or target) and hop state for `session_id`.
    pub(crate) fn clear_peer_state(&mut self, session_id: &str) {
        self.peer_hops.remove(session_id);
        self.peer_grants.remove(session_id);
        self.peer_grants.retain(|_, targets| {
            targets.remove(session_id);
            !targets.is_empty()
        });
    }

    pub fn now(&self) -> String {
        (self.deps.now)()
    }

    /// Resolve [`repo_root`] with a short per-state TTL cache (bounded to 1,024 entries) so
    /// mirror sweeps registering many conversations in the same folder walk `.git` once per cwd.
    pub(crate) fn cached_repo_root(&mut self, cwd: &str) -> Option<String> {
        const REPO_ROOT_CACHE_TTL: Duration = Duration::from_secs(2);
        const REPO_ROOT_CACHE_CAP: usize = 1024;

        if cwd.is_empty() {
            return None;
        }
        let now = std::time::Instant::now();
        if let Some((at, root)) = self.repo_root_cache.get(cwd) {
            if now.duration_since(*at) <= REPO_ROOT_CACHE_TTL {
                return root.clone();
            }
        }
        let resolved = repo_root(cwd);
        if self.repo_root_cache.len() >= REPO_ROOT_CACHE_CAP
            && !self.repo_root_cache.contains_key(cwd)
        {
            self.repo_root_cache
                .retain(|_, (at, _)| now.duration_since(*at) <= REPO_ROOT_CACHE_TTL);
            if self.repo_root_cache.len() >= REPO_ROOT_CACHE_CAP {
                self.repo_root_cache.clear();
            }
        }
        self.repo_root_cache
            .insert(cwd.to_string(), (now, resolved.clone()));
        resolved
    }

    pub fn emit(&mut self, event: DaemonEvent) {
        self.out.push(Outgoing::Broadcast(event, false));
    }

    /// Broadcast an event only to local loopback subscribers (`include_relay == true`),
    /// never forwarding it over relay uplinks to remote/shared viewers.
    pub fn emit_local(&mut self, event: DaemonEvent) {
        self.out.push(Outgoing::Broadcast(event, true));
    }

    pub fn emit_relay_presence(&mut self, presence: Presence) {
        self.out
            .push(Outgoing::Broadcast(DaemonEvent::Presence(presence), true));
    }

    pub fn reply(&mut self, ctx: &ReplyContext, event: DaemonEvent) {
        self.out
            .push(Outgoing::Reply(Arc::clone(&ctx.reply), event));
    }

    /// Queue a terminal channel change for after the guard drops. See [`Outgoing::Pty`].
    pub fn install_pty(
        &mut self,
        session_id: &str,
        channel: Option<Arc<dyn crate::adapter::PtyChannel>>,
    ) {
        self.out.push(Outgoing::Pty(PtyOp::Install {
            session_id: session_id.to_string(),
            channel,
        }));
    }

    pub fn dispose_pty(&mut self, session_id: &str) {
        self.out.push(Outgoing::Pty(PtyOp::Dispose {
            session_id: session_id.to_string(),
        }));
    }

    /// Take or renew the turn lease for this writer, or say who is holding it (§7.2 R3).
    ///
    /// **What this adds over [`crate::SessionManager::acquire_turn`] is one thing: silence on
    /// renewal.** Everything else is the existing lease — `arm_turn`, the idle timer it schedules,
    /// `release_turn_of`, and the observer gate the caller applies before getting here. An explicit
    /// `turn.acquire` announces every arming, which is right for a deliberate act; a keystroke is
    /// not one. A `turn` broadcast per keystroke would put the whole viewer roster on the wire at
    /// typing speed, so the holder is announced when it *changes* — which is the only thing a
    /// viewer's "keyboard" indicator reflects — and the expiry it counts down from is refreshed
    /// silently and re-read on the next attach.
    ///
    /// `Some(message)` is a refusal naming the holder; `None` means the caller may write.
    ///
    /// **`who` is a parameter rather than `identity_of(ctx, None)` derived here**, and that is issue
    /// #148's C7. The caller has already resolved the identity it *role-checked*; deriving a second
    /// one here made `session.input` authorise `bob` (its role check passes the command's asserted
    /// `userId`) and record the lease under `anon-<conn>` on a socket that never sent `client.hello`.
    /// One identity per command, resolved once, is the only shape in which authorization and
    /// attribution cannot name two different people.
    pub fn claim_turn(
        &mut self,
        session_id: &str,
        ctx: &ReplyContext,
        who: Viewer,
    ) -> Option<String> {
        let existing = self.turns.get(session_id).map(|t| t.holder.clone());
        if let Some(holder) = &existing {
            if holder.user_id != who.user_id {
                return Some(format!(
                    "{} holds the turn; acquire it before writing to this session",
                    holder.name
                ));
            }
        }
        self.arm_turn(session_id, who, &ctx.connection_id);
        // Only when it *changes* hands. See the header: this is the whole difference from an
        // explicit acquire, and the property is fenced by
        // `announces_the_holder_once_not_once_per_keystroke`.
        if existing.is_none() {
            self.emit_turn(session_id, None);
        }
        None
    }

    // ---------------------------------------------------------------- errors

    /// Broadcast an error that is not part of the session's event stream.
    ///
    /// Correlated when this session is a spawn still waiting for its answer, which is exactly the
    /// case the id alone cannot cover: a pre-session refusal names a session nobody has ever heard
    /// of. Consumed, so the next error on a session that *did* start is not mistaken for its
    /// spawn's. An explicit `answers` (the `clientMsgId` of the command being refused) wins.
    pub fn emit_error(&mut self, session_id: &str, message: &str, answers: Option<&str>) {
        let request_id = answers
            .map(str::to_string)
            .or_else(|| self.take_spawn_request(session_id));
        let ts = self.now();
        self.emit(DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            r#type: SessionEvent::TYPE.to_string(),
            session_id: session_id.to_string(),
            seq: OUT_OF_BAND_SEQ,
            ts,
            event: SessionEventEvent {
                kind: EventKind::Error,
                data: Some(json!({ "message": message })),
            },
            request_id,
        }));
    }

    /// Reply an error to the originating connection only (does **not** broadcast).
    ///
    /// `answers` is the `clientMsgId` of the command this refuses. Without it a refusal is a
    /// sentence with no subject: the daemon says "Alice holds the turn", the client shows it, and
    /// the message the reader typed is gone, because nothing on this path knew *which* send failed
    /// and no draft could be handed back.
    pub fn reply_error(
        &mut self,
        ctx: &ReplyContext,
        session_id: &str,
        message: &str,
        answers: Option<&str>,
    ) {
        let ts = self.now();
        self.reply(
            ctx,
            DaemonEvent::SessionEvent(SessionEvent {
                vendor_timestamp: None,
                r#type: SessionEvent::TYPE.to_string(),
                session_id: session_id.to_string(),
                seq: OUT_OF_BAND_SEQ,
                ts,
                event: SessionEventEvent {
                    kind: EventKind::Error,
                    data: Some(json!({ "message": message })),
                },
                request_id: answers.map(str::to_string),
            }),
        );
    }

    /// A refusal that names its reason twice: once for a person, once for a program.
    ///
    /// Separate from [`Self::reply_error`] because most refusals are *failures* — a git command
    /// that returned non-zero, a session id nobody knows — and inventing a reason code for those
    /// would put a vocabulary on the wire that means nothing. This is for the ones where the daemon
    /// knows **which kind** of no it is saying, and where a client must be able to tell a permanent
    /// boundary ("KAX has no codex terminal adapter") from a local one ("this install registered
    /// none") without matching on English.
    pub fn reply_refusal(
        &mut self,
        ctx: &ReplyContext,
        session_id: &str,
        refusal: &kax_protocol::binding::ModeRefusal,
    ) {
        let ts = self.now();
        self.reply(
            ctx,
            DaemonEvent::SessionEvent(SessionEvent {
                vendor_timestamp: None,
                r#type: SessionEvent::TYPE.to_string(),
                session_id: session_id.to_string(),
                seq: OUT_OF_BAND_SEQ,
                ts,
                event: SessionEventEvent {
                    kind: EventKind::Error,
                    data: Some(
                        json!({ "message": refusal.message, "denied": refusal.reason.as_str() }),
                    ),
                },
                request_id: None,
            }),
        );
    }

    /// A take-over refused for a reason a client acts on: `takeover` names it (`stopFailed`, the
    /// process would not stop gracefully and a forced stop can end it; `stopInProgress`, another
    /// take-over is already stopping it), and `answers` is the refused command's `clientMsgId`, so
    /// the client that sent it - and only that one - stops waiting.
    pub fn reply_takeover_refusal(
        &mut self,
        ctx: &ReplyContext,
        session_id: &str,
        message: &str,
        takeover: Option<&str>,
        answers: &str,
    ) {
        let ts = self.now();
        let mut data = json!({ "message": message });
        if let Some(reason) = takeover {
            data["takeover"] = json!(reason);
        }
        self.reply(
            ctx,
            DaemonEvent::SessionEvent(SessionEvent {
                vendor_timestamp: None,
                r#type: SessionEvent::TYPE.to_string(),
                session_id: session_id.to_string(),
                seq: OUT_OF_BAND_SEQ,
                ts,
                event: SessionEventEvent {
                    kind: EventKind::Error,
                    data: Some(data),
                },
                request_id: Some(answers.to_string()),
            }),
        );
    }

    pub fn take_spawn_request(&mut self, session_id: &str) -> Option<String> {
        self.spawn_requests.remove(session_id)
    }

    // ------------------------------------------------------------ derivation

    /// What is executing this conversation right now. Derived on every read.
    ///
    /// The order of the two questions is the model:
    ///
    /// 1. **Does a binding of this daemon's execute it?** That is `alive`, and the daemon knows it
    ///    directly. When the process it names exits, `status` leaves `running` and the same
    ///    conversation becomes `dead` — precisely the transition the old `app-managed` class could
    ///    not express, where a corpse read writable.
    /// 2. **Otherwise, is somebody else executing it?** That is the probe's question, and `dead` is
    ///    only ever returned when a probe positively looked and found nothing.
    ///
    /// Note what is **not** here: whether another person holds the keyboard. That is the turn lease,
    /// a property of *(viewer, session)* rather than of the session — the same summary would have to
    /// say two different things to two viewers.
    pub fn state_of(&self, session_id: &str) -> SessionState {
        let Some(summary) = self.summaries.get(session_id) else {
            return SessionState::Dead;
        };
        if self.executes(session_id) {
            return if summary.status == SessionStatus::Running {
                SessionState::Alive
            } else {
                SessionState::Dead
            };
        }
        if self.occupant_of(session_id).is_none() {
            SessionState::Dead
        } else {
            SessionState::Occupied
        }
    }

    /// Is this conversation one **this daemon** executes — the first of [`Self::state_of`]'s two
    /// questions, on its own?
    ///
    /// True for a session KAX spawned and for a discovered one it has since awakened or taken
    /// over. It is an ownership fact rather than a liveness one: a spawned session whose process
    /// has exited still answers `true` here and reads `dead` through `status`. Kept separate from
    /// `state_of` because the update prompt needs exactly this half — what a restart of this
    /// daemon would kill — and must not be answered `occupied` for the terminals a restart leaves
    /// alone.
    pub(crate) fn executes(&self, session_id: &str) -> bool {
        self.origins.get(session_id) == Some(&Origin::Spawned)
            || self.conversation_of.contains_key(session_id)
    }

    /// What occupies a session this daemon does not execute, or `None` for "nothing I can see".
    /// The vendor's own id for a conversation: the resume id a mirror was discovered under, or the
    /// session id itself for a conversation this daemon named. The one the liveness probe is asked
    /// with, and the one it is handed back when asked to stop.
    pub fn native_id_of(&self, session_id: &str) -> String {
        self.mirror_resume_ids
            .get(session_id)
            .cloned()
            .unwrap_or_else(|| session_id.to_string())
    }

    /// The key a session's delivered turns are remembered under: its vendor and the vendor's own id
    /// for the conversation (#1133).
    ///
    /// The live agent's id first — a KAX-spawned Codex session knows its thread id only from the
    /// agent — then the mirror's resume id, then the session id itself, which *is* the native id for
    /// a Claude session and for a mirror. That is what makes the key survive a restart: the
    /// rediscovered mirror is registered under the same native id the delivery was recorded with.
    pub fn attribution_key(&self, session_id: &str) -> Option<(String, String)> {
        let vendor = self.summaries.get(session_id)?.vendor;
        let native = self
            .sessions
            .get(session_id)
            .or_else(|| self.closing.get(session_id))
            .and_then(Session::vendor_session_id)
            .unwrap_or_else(|| self.native_id_of(session_id));
        Some((
            kax_daemon_support::mirror_entry::vendor_key(vendor).to_string(),
            native,
        ))
    }

    /// The session id behind a **parent's native id**, for a subagent transcript naming its parent.
    ///
    /// Three cases, and only the first needs a lookup: a KAX-spawned Codex session has a session
    /// id of its own and its thread id on the live agent (`vendor_session_id`), so a child naming
    /// the thread is filed under the session. A mirror's session id *is* its native id, and a Claude
    /// child names its parent's Claude session id, which is the KAX id in both the mirror and the
    /// SDK case - so those resolve to the id as given. Unknown ids resolve to themselves too: the
    /// parent may simply not have been registered yet, and `publishable` asks again on every emit.
    ///
    /// Scoped to the child's vendor: a native id is the vendor's, and two vendors could in principle
    /// mint the same string.
    pub fn resolve_native_parent(&self, vendor: Vendor, native_id: &str) -> String {
        self.sessions
            .keys()
            .into_iter()
            .find(|id| {
                self.summaries
                    .get(id)
                    .is_some_and(|summary| summary.vendor == vendor)
                    && self
                        .sessions
                        .get(id)
                        .and_then(|session| session.vendor_session_id())
                        .as_deref()
                        == Some(native_id)
            })
            .unwrap_or_else(|| native_id.to_string())
    }

    pub fn occupant_of(&self, session_id: &str) -> Option<SessionOccupant> {
        let summary = self.summaries.get(session_id)?;
        if self.executes(session_id) {
            return None;
        }
        let native_id = self.native_id_of(session_id);
        // A PTY from a *previous* life of this daemon, still running. A `process` occupant and not
        // some third "another KAX" category: its parent kaxd is gone, so nothing is reading that
        // terminal and there is no counterparty to hand the right to write to. A PTY master cannot
        // be inherited by a process that did not create it, so the only way to reclaim the
        // conversation is to stop the orphan — which is exactly what a `process` occupant means.
        if let Some(foreign) = self.foreign_pty_running(&native_id) {
            return Some(SessionOccupant {
                kind: SessionOccupantKind::Process,
                pid: Some(foreign.pid),
                cwd: Some(foreign.cwd.clone()),
                detail: Some(
                    "a terminal orphaned by an earlier kaxd is still running it".to_string(),
                ),
                proc_start: None,
                // An orphaned PTY child is a `claude` the earlier daemon spawned; the daemon has no
                // process probe in hand here, and the detail already says what it is.
                process_name: None,
            });
        }
        // No probe configured is no signal, so `dead` — see `LivenessProbe`.
        if let Some(occ) = self
            .deps
            .liveness
            .as_ref()
            .and_then(|probe| probe.occupant_of(summary.vendor, &native_id))
        {
            return Some(occ);
        }
        // A mirrored subagent runs inside its parent's process, which registers only the parent's
        // session id (#998 §4). Walk parent links (cycle-safe, bounded) so a quiet subagent stays
        // `occupied` / `running` while its external parent process is live.
        let mut cursor = summary.parent_session_id.clone();
        let mut seen = std::collections::HashSet::new();
        seen.insert(session_id.to_string());
        for _ in 0..16 {
            let Some(parent_native) = cursor else {
                break;
            };
            let resolved_parent = self.resolve_native_parent(summary.vendor, &parent_native);
            if !seen.insert(resolved_parent.clone()) {
                break;
            }
            if self.executes(&resolved_parent) {
                break;
            }
            if let Some(foreign) = self.foreign_pty_running(&parent_native) {
                return Some(SessionOccupant {
                    kind: SessionOccupantKind::Process,
                    pid: Some(foreign.pid),
                    cwd: Some(foreign.cwd.clone()),
                    detail: Some(
                        "a terminal orphaned by an earlier kaxd is still running it".to_string(),
                    ),
                    proc_start: None,
                    process_name: None,
                });
            }
            if let Some(occ) = self
                .deps
                .liveness
                .as_ref()
                .and_then(|probe| probe.occupant_of(summary.vendor, &parent_native))
            {
                return Some(occ);
            }
            let parent_resume = self.native_id_of(&resolved_parent);
            if parent_resume != parent_native {
                if let Some(occ) = self
                    .deps
                    .liveness
                    .as_ref()
                    .and_then(|probe| probe.occupant_of(summary.vendor, &parent_resume))
                {
                    return Some(occ);
                }
            }
            cursor = self
                .summaries
                .get(&resolved_parent)
                .and_then(|parent| parent.parent_session_id.clone());
        }
        None
    }

    /// A surviving foreign PTY for this native id, re-probed now.
    ///
    /// **Read-only**, unlike [`crate::manager::SessionManager::foreign_pty_still_running`], which is
    /// the same question asked from the spawn gate and additionally *prunes* the row it just found
    /// dead. The two agree on the answer; only the pruning differs, and it is deliberately not done
    /// here because this runs under the state lock and the prune's other half is a database delete.
    /// A row left un-pruned costs one more probe, never a wrong answer.
    pub(crate) fn foreign_pty_running(
        &self,
        native_session_id: &str,
    ) -> Option<&kax_daemon_support::conversation::store::LiveSessionRecord> {
        let row = self.foreign_live_ptys.get(native_session_id)?;
        crate::durability::live_session_running(self.deps.process_probe.as_ref(), row)
            .then_some(row)
    }

    /// Does this daemon hold a conversation row for the session — the second, independent axis.
    pub(crate) fn provider_suspended(&self, session_id: &str) -> bool {
        // An unreadable table may contain a suspension; never implicitly resume through it.
        !self.session_meta_writable
            || self
                .summaries
                .get(session_id)
                .is_some_and(|summary| self.file_restore_busy(&summary.cwd))
            || self
                .summaries
                .get(session_id)
                .is_some_and(|s| s.suspension.is_some())
            || self
                .session_meta
                .get(session_id)
                .is_some_and(|r| r.suspension.is_some())
    }

    pub(crate) fn file_restore_busy(&self, _cwd: &str) -> bool {
        // Launch admission is global too. Refuse new inputs briefly rather than resolving
        // arbitrary filesystem aliases while holding the session-state lock.
        !self.file_restore_roots.is_empty()
    }

    pub(crate) fn is_tracked(&self, session_id: &str) -> bool {
        if self.origins.get(session_id) == Some(&Origin::Spawned) {
            return true;
        }
        self.tracked_sessions.get(session_id) == Some(&true)
    }

    /// Read Claude's `cleanupPeriodDays` fresh from `<vendor_home>/.claude/settings.json` so
    /// changes to the user's retention setting are never stale (#998 §3 / #373).
    fn claude_cleanup_period_days(&self) -> Option<f64> {
        kax_daemon_support::conversation::vault::read_claude_cleanup_period_days(
            &self.deps.vendor_home,
        )
    }

    /// A summary as it goes on the wire: the stored row plus the two axes derived *now*.
    ///
    /// State is derived and never stored, so it exists only at the boundary. Every
    /// `session.lifecycle` and every `session.list.result` goes through here; a caller that cloned
    /// the stored row directly would publish the schema default instead.
    pub fn publishable(&mut self, session_id: &str) -> Option<SessionSummary> {
        let state = self.state_of(session_id);
        let occupant = if state == SessionState::Occupied {
            self.occupant_of(session_id)
        } else {
            None
        };
        let tracked = self.is_tracked(session_id);
        self.last_broadcast_state
            .insert(session_id.to_string(), state_key(state, occupant.as_ref()));
        let cleanup_period_days = if state == SessionState::Dead
            && self
                .summaries
                .get(session_id)
                .is_some_and(|s| s.vendor == Vendor::Claude)
        {
            self.claude_cleanup_period_days()
        } else {
            None
        };
        let now_ms = crate::session::parse_ms(&self.now());
        let native_id = self.native_id_of(session_id);
        let user_named = Some(
            self.session_meta
                .get(session_id)
                .and_then(|record| record.name.as_ref())
                .is_some(),
        );
        let summary = self.summaries.get(session_id)?;
        let mut row = summary.clone();
        row.state = state;
        row.tracked = Some(tracked);
        row.occupant = occupant;
        row.user_named = user_named;
        // Durability layer 1 (#998 §3 / #373): warn only when (1) threatened within 7 days,
        // (2) the local transcript vault does not already hold a copy, and (3) the session is dead
        // (neither alive nor occupied).
        row.cleanup_threat = if summary.vendor == Vendor::Claude && state == SessionState::Dead {
            let vault = self.deps.vault_for_cwd(&summary.cwd);
            match (vault, now_ms) {
                (Some(vault), Some(now_ms)) if !vault.has_copy(summary.vendor, &native_id) => {
                    let modified_str = summary
                        .modified_at
                        .as_deref()
                        .unwrap_or(&summary.started_at);
                    crate::session::parse_ms(modified_str).and_then(|modified_at_ms| {
                        let threat = kax_daemon_support::conversation::vault::cleanup_threat(
                            kax_daemon_support::conversation::vault::CleanupInput {
                                cleanup_period_days,
                                modified_at_ms,
                                now_ms,
                                warn_within_days: None,
                            },
                        );
                        threat
                            .threatened
                            .then_some(kax_protocol::generated::SessionCleanupThreat {
                                days_left: threat.days_left,
                            })
                    })
                }
                _ => None,
            }
        } else {
            None
        };
        // **`mode` is stripped unless the conversation is `alive`**, which makes the rule structural
        // rather than documentary: a mode describes a binding, and a `dead` or `occupied`
        // conversation has none. Leaving the last one on the row would let a client read a stale
        // `pty` as "there is a terminal here" for a process that is gone.
        if state != SessionState::Alive {
            row.mode = None;
        }
        // A subagent's parent, resolved **here and every time** rather than once at registration:
        // the row keeps the native id the transcript named, and this maps it to a session id
        // against the roster as it stands now. So a Codex child adopted before its KAX-spawned
        // parent registered, or across a restart that re-filed the parent, is not pinned to a
        // resolution made against an emptier roster. (Raised by an independent review.)
        if let Some(native) = row.parent_session_id.as_deref() {
            row.parent_session_id = Some(self.resolve_native_parent(summary.vendor, native));
        }
        Some(row)
    }

    /// Stamp a freshly built summary with the name and flag a person chose — the rehydration seam.
    ///
    /// Called at every point a summary enters [`Self::summaries`], because both fields are **stored
    /// on the row** rather than derived at the boundary. It deliberately does *not* live in
    /// [`Self::publishable`] beside `state`, `occupant` and `tracked`: those three are questions about
    /// a process, re-answered on every emit, and re-deriving these there would be harmless only until
    /// somebody set one — after which the derivation would overwrite what the user just chose, on the
    /// very next broadcast.
    ///
    /// It runs in **both directions**, which is why it takes `&mut self`: the stored row is stamped
    /// onto the summary, and the row is told that the session it describes still exists. See the
    /// comment on the `touch` call below.
    ///
    /// **A stored name beats whatever the caller supplied**, and that ordering is the fix rather than
    /// an implementation detail. [`discovered_summary`] hardcodes `basename(cwd)` and
    /// [`spawned_summary`] takes a spawn-supplied name; both are guesses made before anybody said
    /// otherwise, and a rename is the more recent statement of intent. An *absent* stored name leaves
    /// the guess standing, which is why the record's `name` is an `Option` rather than an empty
    /// string.
    pub fn apply_session_meta(&mut self, summary: &mut SessionSummary) {
        // **The stored title, before the chain below reads it.** `discovered_summary` cannot know it
        // (it is a free function, and deriving one costs a transcript read the boot deliberately does
        // not pay), so until this existed the `None` branch below had nothing to promote and every
        // freshly discovered row went out named after its folder — 323 of them reading the same word
        // in the report that opened #436. A daemon that has seen this transcript before already knows
        // the answer; this is where it remembers.
        //
        // Only when the caller brought none. A summary that already carries a title got it from
        // `mark_title`, which is this sweep's *fresh* read of a file that may have grown since the
        // stored answer was written.
        if summary.title.is_none() {
            if let Some(title) = self.mirror_titles.title(&summary.session_id) {
                summary.title = Some(title.to_owned());
            }
        }
        let record = self.session_meta.get(&summary.session_id);
        summary.done = record.filter(|record| record.done).map(|_| true);
        summary.suspension = record
            .and_then(|record| record.suspension.as_deref())
            .and_then(|json| serde_json::from_str(json).ok());
        // What it was branched from (#1027), when a restart rebuilt the row: the branch wrote it
        // once, and a stored value that no longer parses is dropped rather than shown half-read.
        if summary.branched_from.is_none() {
            summary.branched_from = record
                .and_then(|record| record.branched_from.as_deref())
                .and_then(|json| serde_json::from_str(json).ok());
        }
        // Somebody took it over (#977), or KAX spawned a vendor (Antigravity) that leaves no
        // client marker in its own transcript: theirs, whatever program the file attributes it to,
        // so never hidden as an agent's run — on this boot or any later one. Emit `Some(false)`
        // whenever the row would otherwise read as automated so clients whose fallback inspects
        // `spawnSource` when `automated` is absent cannot re-hide it.
        let kept = record.is_some_and(|record| record.kept)
            || self.has_kept_ancestor(summary.parent_session_id.as_deref());
        if kept {
            summary.automated = if summary.automated == Some(true)
                || summary
                    .spawn_source
                    .as_ref()
                    .is_some_and(kax_protocol::generated::SessionSpawnSource::is_automated)
            {
                Some(false)
            } else {
                None
            };
        }
        match record.and_then(|record| record.name.clone()) {
            Some(name) => summary.name = name,
            // Tier 2 of issue #436's chain, beneath a person's name and above the caller's guess —
            // which is already sitting in `summary.name`, so leaving it alone *is* the last resort.
            // A discovered summary carries no title when it is first built (deriving one costs a
            // transcript read, and the daemon's boot deliberately does not pay it), so this branch
            // matters on the *re*-registrations: an awakening, a take-over, a fork of a conversation
            // whose title has since arrived.
            None => {
                if let Some(title) = summary.title.clone() {
                    summary.name = title;
                }
            }
        }
        // Whatever the chain above settled on, it settled: a remembered title or a name a person
        // typed is an answer, and a row carrying one has nothing left to wait for. This is what
        // makes the pending state a *first boot* cost rather than a permanent one — a daemon that
        // has seen a transcript before names it synchronously, here, and the row is never hidden.
        if summary.title.is_some() || record.and_then(|record| record.name.as_deref()).is_some() {
            summary.title_pending = None;
        }
        // **And the other direction: this session still exists.** Issue #369 — nothing deletes a row
        // whose session is gone, so the cap is the table's only pressure, and ordering it by age of
        // *write* is backwards: a name typed months ago on a session still in use was evicted by 512
        // newer rows while rows for long-deleted transcripts survived in front of it. Every call to
        // this method is a session entering [`Self::summaries`] — discovery re-registering a
        // transcript that is still on disk, a spawn, an awakening — which is the daemon's best
        // evidence that the row describes something real, so it refreshes the row's place in the
        // eviction queue.
        //
        // It belongs *here* rather than at the three call sites for the reason the read does: this is
        // the one seam every registration goes through, and a second one would be a second answer to
        // "has this session been seen".
        //
        // Nothing is ever *deleted* for want of a touch. Discovery adopts only transcripts modified
        // in the last 24 hours and lists at most 200, so "not seen" is a weak signal — strong enough
        // to order a queue by, nowhere near strong enough to drop a name a person typed.
        self.session_meta.touch(&summary.session_id);
    }

    pub fn publishable_all(&mut self) -> Vec<SessionSummary> {
        let keys = self.summaries.keys();
        let mut out = Vec::with_capacity(keys.len());
        for session_id in keys {
            if let Some(row) = self.publishable(&session_id) {
                out.push(row);
            }
        }
        out
    }

    pub fn listed_summaries(&mut self, binding_id: Option<&str>) -> Vec<SessionSummary> {
        let scope = self.deps.roster_scope();
        let keys: Vec<String> = self
            .summaries
            .values()
            .filter(|s| {
                binding_id.is_none_or(|id| {
                    self.session_bindings.get(&s.session_id).map(String::as_str) == Some(id)
                }) && scope.contains(&s.cwd)
            })
            .map(|s| s.session_id.clone())
            .collect();
        let mut out = Vec::with_capacity(keys.len());
        for session_id in keys {
            if let Some(mut row) = self.publishable(&session_id) {
                // Discovery doesn't know the project id of a sibling worktree. Only the
                // public copy gets its current registration; never persist it on the mirror.
                if let Some(id) = scope.project(&row.cwd) {
                    row.project_id = Some(id.to_owned());
                }
                out.push(row);
            }
        }
        out
    }

    /// Take an archived (`done`) conversation back out of the archive because somebody wrote in it,
    /// and say whether it was archived at all.
    ///
    /// **Sending a message is the recovery gesture**, so a person who opens a filed conversation
    /// and types into it does not also have to find Unarchive first: the session comes back into
    /// the chat list the moment the message is accepted. Called from `session.input` only once
    /// every refusal has had its chance -- unknown session, occupied, observer -- so a send the
    /// daemon turned down leaves the archive exactly as it was.
    ///
    /// The same three writes `SessionManager::set_done` performs for `done: false` (the set, the
    /// wire summary, the lifecycle broadcast), minus the gates that send has already run. Clearing
    /// `done` needs no liveness check: design D4 allows it in every state, because it is the
    /// recovery path. The caller persists the set after the state lock drops, when this answers
    /// `true`.
    pub fn unfile_on_write(&mut self, session_id: &str) -> bool {
        // Either copy can say "filed": the set is what persists, the summary is what viewers were
        // shown. Reading both means a summary whose record the bounded set has since evicted is
        // still taken back out, rather than staying archived with no way for a send to clear it.
        let in_summary = self
            .summaries
            .get(session_id)
            .is_some_and(|summary| summary.done == Some(true));
        if !in_summary && self.session_meta.flag(session_id) != Some(true) {
            return false;
        }
        let now = self.now();
        self.session_meta.set_done(session_id, false, &now);
        if let Some(summary) = self.summaries.get_mut(session_id) {
            summary.done = None;
        }
        self.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
        true
    }

    /// `session.lifecycle` with the current publishable summary. `created` rather than a
    /// state-specific change: the roster's contract is that a `created` carries the current summary,
    /// and inventing a new `change` value would break every client that switches on the three it
    /// knows.
    pub fn emit_lifecycle(
        &mut self,
        session_id: &str,
        change: SessionLifecycleChange,
        request_id: Option<String>,
    ) {
        // Discovery can race the first list. Don't leak an unlisted mirror as a one-row
        // update. Explicit spawn acknowledgements and running CLI jobs still need their events.
        let scoped = request_id.is_none()
            && !self.closing.contains_key(session_id)
            && (self.deferred_mirrors.contains_key(session_id)
                || self.live_mirrors.contains_key(session_id)
                || !self.sessions.contains_key(session_id));
        // Resolve visibility and filing from the same snapshot. A mirror can
        // outlive several registrations; only stamp the public copy.
        let scope = self.deps.roster_scope();
        let project = self
            .summaries
            .get(session_id)
            .and_then(|s| scope.project(&s.cwd));
        if scoped && self.deps.registered_folders.is_some() && project.is_none() {
            return;
        }
        let Some(mut summary) = self.publishable(session_id) else {
            return;
        };
        if let Some(id) = project {
            summary.project_id = Some(id.to_owned());
        }
        self.emit(DaemonEvent::SessionLifecycle(SessionLifecycle {
            r#type: SessionLifecycle::TYPE.to_string(),
            session_id: session_id.to_string(),
            change,
            summary,
            request_id,
        }));
    }

    // ----------------------------------------------------------------- roles

    /// The role a user holds on this session.
    ///
    /// Per-session grant first, then the machine-level share default, then `collaborator`. Both maps
    /// are keyed by `userId`, and over the relay that id is *stamped by the relay* rather than
    /// claimed by the sender (see [`identity_of`]) — which is what makes a downgrade enforceable
    /// rather than advisory, and what makes it apply live: nothing is cached per connection.
    ///
    /// **An explicit revocation short-circuits both lookups** (issue #103). No per-session grant
    /// survives it — they are dropped by [`crate::SessionManager::revoke_default_role`] — and the
    /// `collaborator` fallback must not resurrect access, so `observer`, the most restrictive role
    /// this enum has, is the answer. Reachability itself is the relay's job: it stops routing a
    /// revoked user's frames here at all.
    pub fn effective_role(&self, session_id: &str, user_id: &str) -> Role {
        if matches!(self.default_roles.get(user_id), Some(None)) {
            return Role::Observer;
        }
        self.roles
            .get(session_id)
            .and_then(|m| m.get(user_id))
            .or_else(|| self.default_roles.get(user_id).and_then(Option::as_ref))
            .copied()
            .unwrap_or(Role::Collaborator)
    }

    /// Whether this id names somebody who may be @-mentioned in this session.
    ///
    /// **Not `effective_role`.** That answers "what may this person do here" and defaults to
    /// `Collaborator` for an id it has never heard of, which is right for a write arriving over an
    /// authenticated socket and exactly wrong here: the ids in a `mentions` array are typed by a
    /// client, so defaulting to yes would let any string become a badge nobody can clear.
    ///
    /// The three ways to be known are the three places the daemon learns about people: attached
    /// connections (presence), the relay's share snapshot (`default_roles`, synced by the
    /// forwarder), and this session's own role grants. The share snapshot is what makes an **offline**
    /// colleague mentionable, which is the case the feature exists for — you @ somebody precisely
    /// because they are not watching.
    ///
    /// A revoked user is refused. An `Observer` is **allowed**: they cannot reply in-channel yet, so
    /// their badge stands until they take the keyboard, and that is the prompt to do so rather than a
    /// stuck counter.
    pub fn may_be_mentioned(&self, session_id: &str, user_id: &str) -> bool {
        if matches!(self.default_roles.get(user_id), Some(None)) {
            return false;
        }
        if self.default_roles.contains_key(user_id) {
            return true;
        }
        if self
            .roles
            .get(session_id)
            .is_some_and(|m| m.contains_key(user_id))
        {
            return true;
        }
        self.connections
            .values()
            .any(|conn| conn.sessions.contains(session_id) && conn.identity.user_id == user_id)
    }

    /// Publish this session's badge counters. No-op when the session is gone.
    ///
    /// Broadcast, not replied: see `MentionState`'s docstring in the protocol for why a per-viewer
    /// count on a broadcast roster was the wrong shape and why a map every client filters is the
    /// right one.
    pub fn emit_mention_state(&mut self, session_id: &str) {
        let Some(session) = self.sessions.get(session_id) else {
            return;
        };
        let pending = session.pending_mentions();
        self.emit(DaemonEvent::MentionState(MentionState {
            r#type: MentionState::TYPE.to_string(),
            session_id: session_id.to_string(),
            pending,
        }));
    }

    pub fn set_role(&mut self, session_id: &str, user_id: &str, role: Role) {
        self.roles
            .entry(session_id.to_string())
            .or_default()
            .insert(user_id.to_string(), role);
    }

    /// The one refusal every write gate shares. `true` when the caller was refused.
    ///
    /// `answers` is the `requestId` of the command being refused, forwarded to
    /// [`Self::reply_error`] so the client can attribute the refusal. It is a parameter rather than
    /// a hard-coded `None` because this gate is the *only* thing that refuses a permitted-but-not-
    /// for-you write: an observer's `session.rename` reaches nothing else, so a `None` here loses
    /// the name they typed no matter what the arm around it forwards. Callers whose command carries
    /// no correlation key pass `None`.
    /// Record — or clear — **who owns the decision to stop asking**, at the moment the binding
    /// really moves.
    ///
    /// Called from the three places a binding is committed (a spawn, a T0, a T1) rather than from
    /// the command that asked for the change, and an independent review is why. Writing it in the
    /// handler split the two halves apart in both directions:
    ///
    /// - a spawn carrying `permissionMode: bypass` recorded the *mode* and no name, so the gate
    ///   went on asking while every window drew a session that was not being asked about;
    /// - a change *away* from `bypass` removed the name before the rebind was known to have landed,
    ///   so a refused transition (an older CLI with no `set_permission_mode`, a queue refusal) left
    ///   the binding permissive and the gate asking — the same disagreement the other way round.
    ///
    /// Committed with the binding, neither can outlive the other. The `Viewer` is
    /// [`identity_of`]'s, which always produces one, so a permissive mode always has a name in the
    /// ledger; and if a future path ever reaches here without a mode this build calls permissive,
    /// the entry is **removed**, which is the fail-closed direction.
    pub fn note_permission_mode_actor(
        &mut self,
        session_id: &str,
        binding: &BindingSpec,
        who: &Viewer,
        local: bool,
    ) {
        // No lookup and no heuristic: every caller passes the identity it was given. An earlier
        // version searched the attached connections for a matching `user_id` when only an id was to
        // hand, and an independent review was right that a user with two windows has no defined
        // "the" connection — the id would have been correct and the display name arbitrary. The
        // spawn path now carries the caller's own `Viewer` instead (`StartParams::owner`).
        if permission_mode_grants_all(binding.permission_mode.as_ref()) {
            self.permission_mode_by
                .insert(session_id.to_string(), (who.clone(), local));
        } else {
            self.permission_mode_by.remove(session_id);
        }
    }

    pub fn refuse_observer(
        &mut self,
        ctx: &ReplyContext,
        session_id: &str,
        user_id: &str,
        answers: Option<&str>,
    ) -> bool {
        if self.effective_role(session_id, user_id) != Role::Observer {
            return false;
        }
        self.reply_error(ctx, session_id, "observer role is read-only", answers);
        true
    }

    // -------------------------------------------------------------- presence

    pub fn presence_for(&self, session_id: &str) -> Presence {
        let mut seen: HashSet<String> = HashSet::new();
        let mut viewers = Vec::new();
        for conn in self.connections.values() {
            if !conn.sessions.contains(session_id) {
                continue;
            }
            if !seen.insert(conn.identity.user_id.clone()) {
                continue;
            }
            viewers.push(PresenceViewer {
                user_id: conn.identity.user_id.clone(),
                name: conn.identity.name.clone(),
                role: Some(self.effective_role(session_id, &conn.identity.user_id)),
                verified: None,
                // Always `None` here, and not for want of plumbing: these are the *daemon-local*
                // viewers, who are identified by whatever they declared on connect and have no
                // relay account for a picture to hang off. Only the relay can stamp an avatar, and
                // it does so on the rows it adds itself (`AddRelayViewer`). A local viewer renders
                // as their initials, which is the same fallback a relay user without a picture gets.
                avatar: None,
            });
        }
        Presence {
            r#type: Presence::TYPE.to_string(),
            session_id: session_id.to_string(),
            viewers,
        }
    }

    pub fn emit_presence(&mut self, session_id: &str) {
        let presence = self.presence_for(session_id);
        self.emit(DaemonEvent::Presence(presence));
    }

    pub fn has_viewers(&self, session_id: &str) -> bool {
        self.connections
            .values()
            .any(|c| c.sessions.contains(session_id))
    }

    // ----------------------------------------------------------------- turns

    pub fn emit_turn(&mut self, session_id: &str, taken_from: Option<Viewer>) {
        let lease = self.turns.get(session_id);
        let event = Turn {
            r#type: Turn::TYPE.to_string(),
            session_id: session_id.to_string(),
            holder: lease.map(|t| t.holder.clone()),
            expires_at: lease.map(|t| t.expires_at.clone()),
            // Only ever set by a forced hand-over. Broadcast rather than sent to the loser alone, so
            // every viewer sees an attributed take rather than a lease that looks like it lapsed.
            taken_from,
        };
        self.emit(DaemonEvent::Turn(event));
    }

    /// Take or renew the lease, arming the idle timer.
    ///
    /// The expiry is derived from the **injected** clock, so the countdown a client renders and the
    /// lease the injected scheduler enforces are measured against the same time. It falls back to
    /// the wall clock when `now()` yields something unparseable — several tests inject a placeholder
    /// stamp, and a display-only field must not be able to throw out of an acquire.
    pub fn arm_turn(&mut self, session_id: &str, holder: Viewer, connection_id: &str) {
        if let Some(existing) = self.turns.get(session_id) {
            (existing.cancel)();
        }
        let base = parse_ms(&self.now()).unwrap_or_else(now_ms);
        let timeout = self.deps.turn_timeout_ms;
        let expires_at = format_ms(base + i64::try_from(timeout).unwrap_or(i64::MAX));
        let cancel = {
            let me = self.me.clone();
            let session_id = session_id.to_string();
            self.deps.timers.schedule(
                Duration::from_millis(timeout),
                Box::new(move || {
                    let Some(inner) = me.upgrade() else { return };
                    inner.with_state(|state| {
                        state.turns.remove(&session_id);
                        state.emit_turn(&session_id, None);
                    });
                }),
            )
        };
        self.turns.insert(
            session_id.to_string(),
            TurnLease {
                holder,
                connection_id: connection_id.to_string(),
                cancel,
                expires_at,
            },
        );
    }

    /// Release the lease this connection holds on `session_id`, if it holds one.
    pub fn release_turn_of(&mut self, session_id: &str, connection_id: &str) {
        let held = self
            .turns
            .get(session_id)
            .is_some_and(|t| t.connection_id == connection_id);
        if !held {
            return;
        }
        if let Some(lease) = self.turns.remove(session_id) {
            (lease.cancel)();
        }
        self.emit_turn(session_id, None);
    }

    // ---------------------------------------------------------- registration

    /// Hold the retained replay rings of evicted mirrors under
    /// [`DEFAULT_DEFERRED_SEED_BYTES`], releasing the least-recently-attached first.
    ///
    /// A released ring takes its mirror's `start_offset` with it, so the next materialise re-reads
    /// the backfill window instead of resuming past events nothing holds. That is what keeps this a
    /// memory decision rather than a quiet return of the empty-conversation defect: **every** branch
    /// out of here still renders.
    pub fn trim_deferred_seeds(&mut self) {
        let mut total: usize = self.deferred_mirrors.values().map(|m| m.seed_bytes).sum();
        while total > DEFAULT_DEFERRED_SEED_BYTES {
            // `min_by_key` keeps the *first* of several equal minima and `OrderedMap` iterates in
            // insertion order, so a tie -- which is the common case, since every mirror evicted
            // before its first attach shares tick 0 -- resolves to the longest-held ring rather than
            // to an arbitrary one. Same convention as `make_room`'s `(last_activity_ms, seq)`.
            let victim = self
                .deferred_mirrors
                .keys()
                .into_iter()
                .filter_map(|id| {
                    let mirror = self.deferred_mirrors.get(&id)?;
                    (mirror.seed_bytes > 0).then_some((id, mirror.last_attached_tick))
                })
                .min_by_key(|(_, tick)| *tick)
                .map(|(id, _)| id);
            // Nothing left holding a ring: the budget cannot be met and there is nothing to release.
            let Some(victim) = victim else { return };
            if let Some(mirror) = self.deferred_mirrors.get_mut(&victim) {
                total = total.saturating_sub(mirror.seed_bytes);
                mirror.seed = Vec::new();
                mirror.seed_bytes = 0;
                mirror.start_offset = None;
            }
        }
    }

    /// Register a started agent under `session_id` and begin pumping its events.
    ///
    /// `resumed` is set when a deferred mirror materialises: continue its seq numbering, carry the
    /// replay ring, and skip the `created` lifecycle (`register_deferred_mirror` already emitted
    /// one).
    pub fn register(
        &mut self,
        session_id: &str,
        mut summary: SessionSummary,
        started: StartedAgent,
        binding_id: Option<String>,
        resumed: Option<(i64, Vec<Buffered>)>,
    ) {
        self.apply_session_meta(&mut summary);
        self.summaries.insert(session_id.to_string(), summary);
        if let Some(binding_id) = binding_id {
            self.session_bindings
                .insert(session_id.to_string(), binding_id);
        }
        // The terminal channel, if this agent has one — queued **before** the `created` lifecycle
        // below, so a client that reacts to `created` with a `pty.attach` finds a bridge rather than
        // a race. Replaced rather than added to on a rebind: the previous binding's PTY is gone, and
        // its retained bytes describe a screen that no longer exists. Subscribers are not carried
        // across either — a client learns of the restart from `binding_changed` and re-attaches,
        // which is what gets it a snapshot of the *new* terminal.
        self.install_pty(session_id, started.session.pty());
        let epoch = self.next_epoch;
        self.next_epoch += 1;
        let (carried, seed) = resumed.clone().unwrap_or((0, Vec::new()));
        // Never below what this id has already used. See [`State::seq_floor`].
        let start_seq = carried.max(self.seq_floor.remove(session_id).unwrap_or(0));
        let session = Session::new(
            session_id.to_string(),
            Arc::clone(&started.session),
            epoch,
            SessionOptions {
                start_seq,
                seed,
                ..SessionOptions::default()
            },
        );
        self.invalidate_input(session_id);
        self.sessions.insert(session_id.to_string(), session);
        if resumed.is_none() {
            // The success half of the spawn correlation. Consumed here for the same reason a refusal
            // consumes it: exactly one answer retires one request.
            let request_id = self.take_spawn_request(session_id);
            self.emit_lifecycle(session_id, SessionLifecycleChange::Created, request_id);
        }
        // `begin()`: a resumed session was already announced as spawned, and re-emitting it would
        // surface an internal re-materialise as a lifecycle change to clients.
        // `resumed.is_none()` as well as `is_fresh`: a fresh start under an id that already used
        // seqs (an awakening) begins past 0, and it is still a start the banner belongs to.
        if resumed.is_none() || self.sessions.get(session_id).is_some_and(Session::is_fresh) {
            self.emit_session_event(session_id, EventKind::Status, json!({ "phase": "spawned" }));
        }
        // Once per ring: unless what this registration carries over already says so. Read off the
        // seed rather than off `start_seq`, because a deferred mirror's seed can be dropped to meet
        // the memory budget (`trim_deferred_seeds`) while its seq numbering carries on, and a
        // re-materialised mirror would then be left with no notice at all.
        let already_told = resumed.as_ref().is_some_and(|(_, seed)| {
            seed.iter().any(|buffered| {
                buffered.event.event.kind == EventKind::Status
                    && buffered
                        .event
                        .event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("phase"))
                        .and_then(Value::as_str)
                        == Some(FS_WRITES_DISABLED_PHASE)
            })
        });
        if !already_told {
            self.note_over_broad_cwd(session_id);
        }
        self.spawn_pump(session_id.to_string(), epoch, started.events);
    }

    /// Say so, in the session and in the log, when this session's cwd is too broad to be a write
    /// root (#893). `kaxd`'s `fs.*` authorizer leaves such a cwd out of the grant list with the
    /// same check ([`fs_write_root_refusal`]); this is the part a person sees.
    fn note_over_broad_cwd(&mut self, session_id: &str) {
        let Some(cwd) = self.summaries.get(session_id).map(|s| s.cwd.clone()) else {
            return;
        };
        let Some(reason) = fs_write_root_refusal(&cwd, &self.deps.vendor_home) else {
            return;
        };
        eprintln!(
            "[daemon] session {session_id} gets no file-system write root: its working directory \
             {cwd} is {reason}"
        );
        self.emit_session_event(
            session_id,
            EventKind::Status,
            json!({
                "phase": FS_WRITES_DISABLED_PHASE,
                // Two whole sentences: a client draws its own label ("File writes are disabled for
                // this working directory.") and then this, on one line.
                "reason": format!(
                    "It is {reason}, which is too broad for KAX to write files in. Start the \
                     session in a project folder to edit files from KAX."
                ),
            }),
        );
    }

    /// Drain an agent's event stream into this session, and record its end exactly once.
    fn spawn_pump(&self, session_id: String, epoch: u64, mut events: crate::adapter::EventStream) {
        let me = self.me.clone();
        // Registered *before* the task exists, not by whoever waits. See `Inner::pump_done` — a
        // waiter-minted entry cannot tell "not started yet" from "already finished", and the
        // difference between those is a return and a hang.
        if let Some(inner) = me.upgrade() {
            inner.pump_started(&session_id, epoch);
        }
        tokio::spawn(async move {
            use futures::StreamExt;
            let mut status = SessionStatus::Ended;
            while let Some(item) = events.next().await {
                let Some(inner) = me.upgrade() else { return };
                match item {
                    Ok(event) => {
                        // **The one place a queue flush is dispatched from**, and it is here rather
                        // than in `with_state` for two reasons. The `end_turn` settle originates
                        // only in an adapter's `status { phase: result | turn/completed }`, so this
                        // task sees every one of them; and this task is already `async`, where
                        // `with_state`'s own callers include a PTY reader thread with no runtime to
                        // spawn onto.
                        let settled = event.kind == EventKind::Status
                            && event
                                .data
                                .get("phase")
                                .and_then(Value::as_str)
                                .is_some_and(|phase| SETTLED_PHASES.contains(&phase));
                        let tracked = inner.with_state(|state| {
                            state.on_agent_event(&session_id, epoch, event);
                            state.track_native_id(&session_id, epoch, settled)
                        });
                        if let Some(tracked) = tracked {
                            // Our own transcript, adopted by discovery before the agent named it:
                            // one conversation listed twice. Retired off this task, because `stop`
                            // awaits.
                            if let Some(bogus) = tracked.retire_mirror {
                                let manager = crate::manager::SessionManager {
                                    inner: Arc::clone(&inner),
                                };
                                tokio::spawn(async move { manager.stop(&bogus).await });
                            }
                            if tracked.persist_kept {
                                crate::manager::SessionManager {
                                    inner: Arc::clone(&inner),
                                }
                                .persist_session_meta(&session_id)
                                .await;
                            }
                        }
                        if settled {
                            crate::manager::SessionManager {
                                inner: Arc::clone(&inner),
                            }
                            .checkpoint_after(&session_id)
                            .await;
                        }
                        // Awaited, not spawned: two flushes of one session must not overlap, and
                        // the next event of the stream can wait for a send this stream's own
                        // settle asked for.
                        crate::manager::SessionManager {
                            inner: Arc::clone(&inner),
                        }
                        .run_due_flushes()
                        .await;
                    }
                    Err(err) => {
                        status = SessionStatus::Error;
                        inner.with_state(|state| {
                            state.emit_session_event(
                                &session_id,
                                EventKind::Error,
                                err.event_data(),
                            );
                        });
                        break;
                    }
                }
            }
            let Some(inner) = me.upgrade() else { return };
            let finished =
                inner.with_state(|state| state.finish_session(&session_id, epoch, status));
            // **Issue #248: the durable half of the teardown, on the one path that had none.** A CLI
            // that exits on its own — `/exit`, or a crash — reaches `finish_session` and nothing
            // else, so before this the `live_session` row outlived the process it described until an
            // explicit `stop` or a daemon shutdown, which for a session nobody stops is forever. The
            // TypeScript's `void this.retirePty(..)` was here and unawaited; the port dropped it
            // entirely.
            //
            // Awaited rather than spawned, which is the point: this task is already `async`, so the
            // clear needs no detaching and cannot lose a race with process exit. And it is awaited
            // **before** `pump_finished`, so `stop`'s `await_pump` implies the row is already gone —
            // which is what makes `stop`'s own `retire_pty` a no-op rather than a second deleter, and
            // what stops the clear ever reaching past its own binding into the row a replacement has
            // just written. Measured, not assumed: replacing this with a `tokio::spawn` whose clear
            // lands late reds all three of `durability.rs`'s self-exit tests, including the
            // successor's (`an_awakening_after_a_self_exit_keeps_the_row_of_the_binding_that_replaced_it`).
            if let Some(finished) = finished {
                inner
                    .retire_pty(&session_id, finished.late_native_id.as_deref())
                    .await;
            }
            inner.pump_finished(&session_id, epoch);
        });
    }

    /// True if a transcript with this id should NOT be discovered. See
    /// [`crate::SessionManager::is_claimed`]; here so that registering a mirror can ask it under the
    /// same lock that registers it (#1476).
    pub(crate) fn is_claimed(&self, id: &str) -> bool {
        self.origins.get(id) == Some(&Origin::Spawned)
            || self.claimed_native_ids.contains(id)
            || self.taken_over.contains(id)
            /*
                The live agents, asked rather than remembered.

                `claimed_native_ids` is written in `ops::spawn`, from `vendor_session_id()` read
                the instant the agent starts, and again by `track_native_id` after each event
                (#1476) -- but a vendor that mints its id *after* start returns `None` at the
                first, and the second runs only once the pump has seen an event. Codex always does; Claude does
                until its first message. So the set is empty for exactly the sessions this needs
                to protect, and discovery then adopts our own transcript as a second session:
                one row KAX spawned, one row KAX found, the same conversation twice.

                Asking the agents closes it because of how the file is named. A transcript is
                `<native id>.jsonl`, so discovery cannot see one before the id exists -- and
                once it exists, the agent that minted it can be asked. What remains is the
                sliver between the vendor writing the file and our adapter observing the id,
                which is a race between two reads of the same fact rather than a window with no
                fact in it.

                A scan rather than an index: `sessions` is bounded by what one machine runs, and
                an index would be a second copy of the answer with its own staleness -- which is
                precisely what `claimed_native_ids` turned out to be.
            */
            || self
                .sessions
                .values()
                .any(|session| session.vendor_session_id().as_deref() == Some(id))
    }

    fn has_kept_ancestor<'a>(&'a self, mut parent: Option<&'a str>) -> bool {
        let mut hops = 0usize;
        while let Some(id) = parent {
            if hops >= 16 {
                break;
            }
            hops += 1;
            if self.session_meta.get(id).is_some_and(|r| r.kept) {
                return true;
            }
            parent = self
                .summaries
                .get(id)
                .and_then(|s| s.parent_session_id.as_deref());
        }
        false
    }

    /// Repair already-registered descendant summaries whose ancestor is `kept`, covering both
    /// out-of-order subagent discovery (grandchild registered before its intermediate parent) and
    /// live take-overs of parents whose subagents were already discovered as automated.
    pub(crate) fn reconcile_kept_descendants(&mut self) {
        if !self.session_meta.records().iter().any(|r| r.kept) {
            return;
        }
        let to_update: Vec<String> = self
            .summaries
            .entries
            .iter()
            .filter(|(id, summary)| {
                summary.automated == Some(true)
                    && (self.session_meta.get(id).is_some_and(|r| r.kept)
                        || self.has_kept_ancestor(summary.parent_session_id.as_deref()))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in to_update {
            if let Some(summary) = self.summaries.get_mut(&id) {
                summary.automated = Some(false);
            }
            self.emit_lifecycle(&id, SessionLifecycleChange::Created, None);
        }
    }

    /// Follow the id the agent files its transcript under, and get the `artifact` row written.
    ///
    /// **#1476.** The row linking a conversation to its transcript was written by the capture loop
    /// alone, ten seconds after a spawn and only if the transcript could be found under the id the
    /// daemon *expected*. A Claude chat whose CLI chose its own id never got one: discovery listed
    /// the transcript as somebody else's conversation, and history and a provider switch found no
    /// transcript. Run after every event, because the agent states its id in the stream (Claude's
    /// `system/init`, Codex's thread start), so this is the earliest the daemon can know it.
    ///
    /// Learning a new id records it on the conversation, claims it from discovery, and wakes the
    /// capture loop, whose pass files the row. A settled turn wakes it too while the row is still
    /// missing — the first turn is when the vendor's file exists for certain. Returns a mirror that
    /// discovery registered for this same transcript before the id was known, to be retired, and
    /// whether `session_meta` needs persisting for a newly kept native id.
    pub(crate) fn track_native_id(
        &mut self,
        session_id: &str,
        epoch: u64,
        settled: bool,
    ) -> Option<TrackedNativeId> {
        let native = self
            .sessions
            .get(session_id)
            .filter(|session| session.epoch == epoch)?
            .vendor_session_id()?;
        let live = self.conversation_of.get_mut(session_id)?;
        let learned = live.native_session_id.as_deref() != Some(native.as_str());
        if learned {
            live.native_session_id = Some(native.clone());
        }
        let missing = live.artifact_filed.as_deref() != Some(native.as_str());
        // **Newly claimed, not newly learned, is what retires a mirror.** A timed capture pass reads
        // the agent's id too and writes it onto the conversation, so it can get there before this
        // does — and then `learned` is false here for ever. Only this function and the spawn claim
        // an id, and the spawn retires its own mirror (`start_managed`), so the first claim is the
        // one moment that always comes. (Raised by an independent review.)
        let newly_claimed = self.claimed_native_ids.insert(native.clone());
        if missing && (learned || newly_claimed || settled) {
            if let Some(capture) = self.captures.get(session_id) {
                capture.poke();
            }
        }
        if !newly_claimed {
            return None;
        }
        // Antigravity ACP does not write `history.jsonl` or a client originator into its SQLite
        // metadata, so a KAX-spawned Gemini session would rediscover as `gemini-headless` after
        // a daemon restart unless its native id is marked `kept` in `session_meta`.
        let persist_kept = if self.origins.get(session_id) == Some(&Origin::Spawned)
            && self
                .summaries
                .get(session_id)
                .is_some_and(|s| s.vendor == Vendor::Gemini)
        {
            let now = self.now();
            let changed = self.session_meta.set_kept(&native, &now);
            if changed {
                self.reconcile_kept_descendants();
            }
            changed
        } else {
            false
        };
        let retire_mirror = if native != session_id
            && self.origins.get(&native) == Some(&Origin::Discovered)
            && (self.sessions.contains_key(&native) || self.deferred_mirrors.contains_key(&native))
        {
            Some(native)
        } else {
            None
        };
        (retire_mirror.is_some() || persist_kept).then_some(TrackedNativeId {
            retire_mirror,
            persist_kept,
        })
    }

    fn on_agent_event(
        &mut self,
        session_id: &str,
        epoch: u64,
        event: crate::adapter::NormalizedEvent,
    ) {
        let now = self.now();
        /*
          **The agent read a steer (#1443).** Consumed here, in stream order, so the steer's
          `user_message` is numbered exactly where it landed: after the tool result before it and
          ahead of the tool call it changed. The status itself never reaches the wire.
        */
        if event.kind == EventKind::Status
            && event.data.get("phase").and_then(Value::as_str)
                == Some(kax_protocol::lifecycle::STEER_DELIVERED_PHASE)
        {
            if self
                .sessions
                .get(session_id)
                .is_some_and(|s| s.epoch == epoch)
            {
                let started_turn = event
                    .data
                    .get(kax_protocol::lifecycle::STEER_STARTED_TURN_KEY)
                    .and_then(Value::as_bool)
                    == Some(true);
                if let Some(id) = event
                    .data
                    .get(kax_protocol::lifecycle::STEER_ID_KEY)
                    .and_then(Value::as_str)
                {
                    self.deliver_steer(session_id, id, started_turn);
                }
            }
            return;
        }
        // Before the session is borrowed: the check below needs it, and it is a read of `deps`.
        let prompts_revision = self.prompts_revision();
        // Also before the borrow, and only for the one kind it serves.
        let attribution_key = if event.kind == EventKind::UserMessage {
            self.attribution_key(session_id)
        } else {
            None
        };
        let Some(session) = self.sessions.get_mut(session_id) else {
            return;
        };
        if session.epoch != epoch {
            return;
        }
        // An interrupted turn's late `result`: dropped once a round has replaced that turn, and
        // otherwise applied without the mark, which is not part of the wire. See `InterruptedTurn`.
        let mut event = event;
        let mark = event
            .data
            .as_object_mut()
            .and_then(|data| data.remove(kax_protocol::lifecycle::INTERRUPTED_TURN_KEY));
        if let Some(mark) = mark {
            // A later message reached the agent, so its round is open. Anything else — `stopped`, or a
            // value this build does not know — is decided from this daemon's own rounds.
            let superseded =
                mark.as_str() == Some(kax_protocol::lifecycle::INTERRUPTED_TURN_SUPERSEDED);
            if superseded || session.interrupted_turn == crate::session::InterruptedTurn::Replaced {
                return;
            }
        }
        // `now` stays the *observation* time, and the two readings are deliberately not merged.
        // `from_agent` ages the pending-author ledger, which is a fact about this daemon's own
        // clock — feeding it a stamp from a week-old transcript line would expire (or refuse to
        // expire) parked identities against a time that has nothing to do with when they were
        // parked.
        let mut data = session.from_agent(event.kind, event.data, &now);
        // **A turn rebuilt from the vendor's transcript gets its attribution back (#1133).** The
        // tail's `user_message` carries the words and nothing about who called KAX's API; the row
        // written when this daemon delivered the turn does. Only an event that names no author is
        // filled in, so a live terminal's parked author (above) and anything an agent stamped itself
        // are never rewritten.
        if let Some((vendor, native)) = &attribution_key {
            self.turn_attributions.recover(
                vendor,
                native,
                &mut data,
                event.occurred_at.as_deref(),
                &mut session.attributed_rows,
            );
        }
        // **Issue #455.** The event's `ts` is when the thing happened, and for a replayed
        // transcript the vendor's own line says so — see `NormalizedEvent::occurred_at`. `now` is
        // the fallback and not the rule, because it is right for a live adapter (arrival *is*
        // occurrence there) and false for every line of a conversation read off disk.
        let emitted =
            session.emit_dated_event(event.kind, data, &now, event.occurred_at.as_deref());
        /*
          **Has the agent learned its commands since we last said?**

          An agent's own command list arrives *after* the spawn — claude's rides the `initialize`
          answer that lands milliseconds later, an ACP agent's comes as a notification whenever it
          likes — so the advertisement made at registration is complete only by luck, and the
          composer of a client that spawned a chat and started typing would offer KAX's commands
          alone until it re-attached.

          Checked here because this is the one place every agent, of every vendor, is heard from,
          and because the check is an atomic load: `commands_changed` compares a revision, not a
          list. The emit itself is rare — once per session for claude, once per re-advertisement for
          ACP — so the cost is the load, not the broadcast.
        */
        let pending = session.commands_pending(prompts_revision);
        if event.kind == EventKind::ToolCall {
            if let Some(payload) = emitted.event.data.as_ref() {
                let cwd = self
                    .summaries
                    .get(session_id)
                    .map(|s| s.cwd.clone())
                    .unwrap_or_default();
                self.record_tool_evidence(session_id, &cwd, payload);
            }
        } else if event.kind == EventKind::UserMessage {
            if let Some(payload) = emitted.event.data.as_ref() {
                let cwd = self
                    .summaries
                    .get(session_id)
                    .map(|s| s.cwd.clone())
                    .unwrap_or_default();
                self.record_attachment_evidence(session_id, &cwd, payload);
            }
        }
        self.on_emitted(session_id, emitted);
        if pending {
            // No disk fallback on this path, and none is needed: `pending` means the agent's
            // revision has moved, and a moved revision is what makes the live list authoritative
            // (see `session_commands`). Reading disk here would also mean reading it under the lock.
            self.emit_session_commands(session_id, &[]);
        }
    }

    /// Record daemon-observed file paths from a vendor `ToolCall` payload into this session's
    /// bounded evidence-grant list (#996 §3).
    pub fn record_tool_evidence(&mut self, session_id: &str, cwd: &str, data: &Value) {
        self.record_evidence_paths(session_id, harvest_tool_call_evidence_paths(data, cwd));
    }

    /// Record daemon-observed file attachment paths from a vendor `UserMessage` payload into this
    /// session's bounded read-only evidence-grant list so thumbnails/files stored outside project
    /// roots (e.g. `~/.gemini/.../.user_uploaded/` or Codex `local_image`) can be read by the owner.
    pub fn record_attachment_evidence(&mut self, session_id: &str, cwd: &str, data: &Value) {
        self.record_evidence_paths(session_id, harvest_attachment_evidence_paths(data, cwd));
    }

    fn record_evidence_paths(&mut self, session_id: &str, extracted: Vec<String>) {
        const MAX_PER_SESSION: usize = 512;
        if extracted.is_empty() {
            return;
        }
        let queue = self
            .evidence_files
            .entry(session_id.to_string())
            .or_default();
        for path in extracted {
            if queue.iter().any(|existing| existing == &path) {
                continue;
            }
            if queue.len() >= MAX_PER_SESSION {
                queue.pop_front();
            }
            queue.push_back(path);
        }
    }

    /// Emit a manager-authored event into a session's numbered stream.
    /// Returns the `seq` the event was numbered with, or `None` if the session was gone.
    ///
    /// The return value is new and almost every caller ignores it. Its one consumer is the held
    /// message queue (`mentions.rs`), which has to record *where* a held `user_message` sits in the
    /// stream — that seq is what orders the carry and what lets the queue be recomputed from the
    /// replay ring after a mirror is re-materialised. Reading `Session::last_seq()` afterwards would
    /// have worked today and would be wrong the moment anything else emits between the two calls.
    pub fn emit_session_event(
        &mut self,
        session_id: &str,
        kind: EventKind,
        data: Value,
    ) -> Option<i64> {
        let now = self.now();
        let session = self.sessions.get_mut(session_id)?;
        // A `user_message` this daemon writes opens a round, unless it is addressed to a colleague
        // and reaches no agent. Once one opens after a confirmed interrupt, that turn's late
        // `result` has nothing left to settle. See `InterruptedTurn`.
        if kind == EventKind::UserMessage
            && session.interrupted_turn == crate::session::InterruptedTurn::Stopped
            && data
                .get("mentions")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
            // A steer opens no round (#1443).
            && data.get("steer").and_then(Value::as_bool) != Some(true)
        {
            session.interrupted_turn = crate::session::InterruptedTurn::Replaced;
        }
        let emitted = session.emit_event(kind, data, &now);
        let seq = emitted.seq;
        self.on_emitted(session_id, emitted);
        Some(seq)
    }

    /// What the TypeScript's `emit` closure in `register` does: keep the summary in step with the
    /// stream, tap the permission ledger, and publish.
    fn on_emitted(&mut self, session_id: &str, event: SessionEvent) {
        let state = self.state_of(session_id);
        let alive = state == SessionState::Alive;
        if let Some(summary) = self.summaries.get_mut(session_id) {
            summary.last_seq = event.seq;
            // `alive` only. A mirror is `occupied`, never alive: `modified_at` for a conversation
            // this daemon does not execute comes from the file's mtime, which discovery feeds in
            // through `mark_modified`, and letting a tail write it would make "last activity"
            // depend on when a reader happened to attach.
            //
            // The rule stands after #455 for a different reason than the one first written here.
            // It used to say a tail's events are stamped when the tailer *reads* the line, so
            // backfill would date a week-old file "just now"; that is no longer true — the stamp is
            // now the vendor's own. What the change does is make this safe on the one tailed path
            // that *is* alive, a `pty` binding resuming an existing transcript: those replayed lines
            // carry their real, older instants, and `advance_modified` only ever moves forward, so a
            // backfill can no longer date the row from the moment it was read.
            if alive {
                advance_modified(summary, &event.ts);
            }
        }
        let request_id = event
            .event
            .data
            .as_ref()
            .and_then(|d| d.get("requestId"))
            .and_then(Value::as_str)
            .map(str::to_string);
        /*
          A request the gate is going to answer on somebody's behalf, carried past the match.

          **Not answered inside the arm**, and the reason is an ordering one that a test caught: the
          `permission_request` itself is not published until the bottom of this function, so
          resolving inside the arm emitted `approval_resolved` for a request no client had seen --
          and an earlier draft went further and `return`ed, which dropped the request event
          altogether. A viewer would have been told a tool call was allowed on their behalf without
          ever being told what the call was.
        */
        let mut auto_allow: Option<(String, Viewer, bool)> = None;
        match event.event.kind {
            // `alive` only, and independent of whether a ContactChannel is configured: what makes a
            // decision auditable must not depend on an optional dependency. A session nothing of ours
            // is executing cannot answer a prompt, so tracking one would only accumulate ids nothing
            // can ever drain — a slow leak over a long-lived tail.
            EventKind::PermissionRequest if alive => {
                if let Some(request_id) = request_id {
                    self.track_pending_request(session_id, &request_id);
                    /*
                      **Is the gate going to answer this one by itself?**

                      Decided here, next to the ledger entry it depends on, and *acted on* at the
                      bottom of this function -- see `auto_allow`. Two conditions, both necessary.
                      The mode must grant everything (`permission_mode_grants_all`, which is `false`
                      for every mode this build cannot name, so a string from a newer client cannot
                      become blanket permission), and somebody must own that decision: a session
                      with no name in `permission_mode_by` is answered by nobody, whatever its mode
                      says.

                      Tracking the id *first* is what makes the automatic answer go through the same
                      door as a click -- `resolve_decision` refuses an id that is not outstanding,
                      which is the guard that makes any decision auditable.
                    */
                    auto_allow = permission_mode_grants_all(
                        self.summaries
                            .get(session_id)
                            .and_then(|s| s.permission_mode.as_ref()),
                    )
                    .then(|| self.permission_mode_by.get(session_id).cloned())
                    .flatten()
                    .map(|(by, local)| (request_id.clone(), by, local));
                    // An escalation is a human's phone ringing about a question that is already
                    // answered, so the two are exclusive rather than merely ordered.
                    if auto_allow.is_none() && self.deps.contact_channel.is_some() {
                        let tool = event
                            .event
                            .data
                            .as_ref()
                            .and_then(|d| d.get("tool"))
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let (cwd, vendor) = self
                            .summaries
                            .get(session_id)
                            .map(|s| (s.cwd.clone(), vendor_name(s.vendor).to_string()))
                            .unwrap_or_default();
                        self.schedule_escalation(session_id, &request_id, tool, cwd, vendor);
                    }
                }
            }
            // **Tracked exactly like a permission request, and deliberately never auto-answered.**
            // The ledger is shared, so one `permission_withdrawn` retires either kind and the
            // `requires_action` state means the same thing for both. What is *not* shared is the
            // `auto_allow` above: a permissive `permissionMode` says "run tools without asking me",
            // which is a statement about permissions and not an instruction to answer questions on
            // somebody's behalf. Auto-answering here would send the vendor an allow with no
            // selections — measured to reach the model as `"…?"=(no option selected)` — which is a
            // claim that a person considered the question and chose nothing. So a permissive
            // session still stops and asks, which is the whole point of the kind existing.
            EventKind::AgentQuestion if alive => {
                if let Some(request_id) = request_id {
                    self.track_pending_request(session_id, &request_id);
                    if let Some(shape) = event.event.data.as_ref().and_then(AskedShape::from_event)
                    {
                        self.asked_questions
                            .entry(session_id.to_string())
                            .or_default()
                            .insert(request_id.clone(), shape);
                    }
                    // An escalation is exactly as appropriate here as for an approval: somebody has
                    // to be told the agent is waiting on them.
                    if self.deps.contact_channel.is_some() {
                        let tool = event
                            .event
                            .data
                            .as_ref()
                            .and_then(|d| d.get("vendorTool"))
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let (cwd, vendor) = self
                            .summaries
                            .get(session_id)
                            .map(|s| (s.cwd.clone(), vendor_name(s.vendor).to_string()))
                            .unwrap_or_default();
                        self.schedule_escalation(session_id, &request_id, tool, cwd, vendor);
                    }
                }
            }
            // The other end of the same ledger. An agent that withdraws a question has to be able to
            // *retire* the id, or the two halves disagree: the ledger would keep accepting a decision
            // for a request nothing can answer, and an escalation would still go out to a human's
            // phone for it. The event is already in the stream, so nothing is re-emitted here.
            EventKind::PermissionWithdrawn => {
                if let Some(request_id) = request_id {
                    self.retire_pending_request(session_id, &request_id);
                }
            }
            _ => {}
        }
        // **The observation feed**, and this is the only funnel it needs: every event that enters a
        // session's numbered stream passes through here, whoever authored it.
        //
        // Fed *before* the publish so the payload is borrowed rather than cloned — a
        // `transcript_line` reaches 1.3 MB (see `DEFAULT_BUFFER_BYTES_LIMIT`) and this runs at agent
        // token rates — and published *after*, so the edge's seq follows the event that caused it.
        // A `state_update` stamped ahead of its cause would tell a replaying client the session was
        // working before the work arrived.
        //
        // `alive` only, for the reason the ledger above is: `lifecycle.rs` forbids feeding replayed
        // history, and a mirror backfilling a transcript would be driven to `running` by a message
        // from last Tuesday and left there, because a transcript file records no "and then it
        // finished". A mirror is never `Alive` — see [`Self::state_of`].
        let update = if alive {
            self.observe(session_id, &event)
        } else {
            None
        };
        // Depth is bounded at two. The `state_update` below re-enters this function, and
        // `Lifecycle::apply` classifies `EventKind::StateUpdate` as `Ignore`, so it produces no
        // further edge. Asserted rather than trusted: the failure mode is not a wrong answer, it is
        // an unbounded recursion.
        debug_assert!(
            !(event.event.kind == EventKind::StateUpdate && update.is_some()),
            "a state_update must not produce another state_update"
        );
        self.emit(DaemonEvent::SessionEvent(event));
        if let Some(update) = update {
            self.publish_state(session_id, &update);
        }
        // **After** the request reached every client, so the answer cannot arrive before the
        // question. From here it is indistinguishable from a click: the same ledger entry, the same
        // `approval_resolved` naming a real person, the same delivery to the agent.
        if let Some((request_id, by, local)) = auto_allow {
            self.resolve_decision_as(
                session_id,
                &request_id,
                Decision::Allow,
                crate::adapter::ApprovalScope::Once,
                by,
                local,
                true,
            );
        }
    }

    /// Show one event to this session's lifecycle. `Some` only when the state actually moved.
    fn observe(&mut self, session_id: &str, event: &SessionEvent) -> Option<StateUpdateData> {
        // A payload-less event is `Null` rather than skipped: `Ignore` is a classification the
        // reducer makes, not one this decides, and an event with no data can still be a settle
        // (`status` carries its phase, but `binding_changed` is read for its kind alone).
        //
        // A local binding rather than a `const`: `&SOME_CONST` compiles only because rvalue static
        // promotion happens to apply to a field-less variant, and a reader should not have to know
        // that to see the borrow is sound.
        let no_data = Value::Null;
        let data = event.event.data.as_ref().unwrap_or(&no_data);
        self.stream_session_mut(session_id)?
            .lifecycle
            .apply(LifecycleInput::Observed {
                kind: event.event.kind,
                data,
            })
    }

    /// Feed one operation the agent **accepted**, and publish the edge it produces.
    ///
    /// Only after acceptance: a refused `send` never happened, and reporting one as a start would
    /// put the session into `running` for a turn nobody submitted. See
    /// `kax_adapter::contract::AgentOperation::lifecycle_input`, which is the same mapping from
    /// the adapter's side.
    pub fn note_operation(&mut self, session_id: &str, operation: Operation<'_>) {
        let Some(session) = self.stream_session_mut(session_id) else {
            return;
        };
        let Some(update) = session
            .lifecycle
            .apply(LifecycleInput::Operation(operation))
        else {
            return;
        };
        self.publish_state(session_id, &update);
    }

    /// Put one lifecycle edge on the session's numbered stream.
    ///
    /// `emit_in_stream` rather than `emit_session_event`, so a session `stop` has already parked in
    /// [`Self::closing`] is covered — settling a session is precisely what stopping it does.
    fn publish_state(&mut self, session_id: &str, update: &StateUpdateData) {
        if let Some(session) = self.stream_session_mut(session_id) {
            session.activity.send_replace(update.state.clone());
        }
        self.arm_pending_model(session_id, update);
        self.arm_queue_flush(session_id, update);
        let data = serde_json::to_value(update).expect("StateUpdateData serializes");
        self.emit_in_stream(session_id, EventKind::StateUpdate, data);
        // **The turn-end hook.** A turn just settled, so this is the moment the engine may arm its
        // next fire — see `arm_if_idle` for why idle is the only such moment.
        //
        // After the edge and not before: `arm_if_idle` publishes a `loop` event of its own, and a
        // `nextFireAt` numbered ahead of the `state_update` that made it possible would tell a
        // replaying client the fire was scheduled before the turn it waited for had finished.
        if update.state == SessionActivityState::Idle {
            self.arm_if_idle(session_id);
        }
    }

    /// Note that this edge released the send queue. See [`Self::flush_due`].
    ///
    /// # Why `end_turn` and nothing else
    ///
    /// Six reasons settle a turn and only one of them means the agent finished what it was asked.
    /// `cancelled` is a person pressing Stop, and firing their colleague's queued follow-up one tick
    /// later is the opposite of what a Stop asks for — `session.queue.flush` is how somebody says
    /// they *did* mean that, which is the same gesture Claude binds to empty-Enter and Codex to Esc.
    /// `exited`, `stopped` and `rebound` have no agent to deliver to, or a new one that has not
    /// started.
    ///
    /// **`error` is the load-bearing exclusion.** At codex-cli 0.147 a retryable turn failure
    /// arrives as an `error` carrying `willRetry`, the normalizer drops that flag, and
    /// `kax_protocol::lifecycle` therefore settles a turn that is about to resume on its own —
    /// see its `EventKind::Error` arm, which says so. Flushing there would fire a queued prompt into
    /// a session mid-retry, which is both a wasted turn and a second thing to go wrong. The queue
    /// stays visible instead, and the person who queued it decides.
    fn arm_queue_flush(&mut self, session_id: &str, update: &StateUpdateData) {
        if update.state != SessionActivityState::Idle
            || update.stop_reason != Some(StopReason::EndTurn)
        {
            return;
        }
        // Nothing waiting is the ordinary case, and it must add no work: this runs on every turn
        // boundary of every session.
        if !self
            .stream_session_mut(session_id)
            .is_some_and(|s| !s.interrupting && s.has_waiting())
        {
            return;
        }
        // Deduplicated because two edges could in principle arm the same session before the pump
        // drains the list, and a flush that ran twice would be a second empty `send`.
        if !self.flush_due.iter().any(|id| id == session_id) {
            self.flush_due.push(session_id.to_string());
        }
    }

    /// Note that this edge ended the turn a mid-turn model pick was waiting for (#1418).
    ///
    /// **Every reason, unlike [`Self::arm_queue_flush`].** The queue's exclusions are about not
    /// starting work nobody asked for; a model switch starts nothing. A Stop is exactly the moment
    /// the next turn is decided, and an exit leaves a resting conversation, where the same command
    /// records the choice for the next start.
    fn arm_pending_model(&mut self, session_id: &str, update: &StateUpdateData) {
        if update.state != SessionActivityState::Idle
            || !self.pending_models.contains_key(session_id)
        {
            return;
        }
        if !self.model_due.iter().any(|id| id == session_id) {
            self.model_due.push(session_id.to_string());
        }
    }

    /// Take the sessions armed since the last call. The pump's half of [`Self::model_due`].
    pub fn take_model_due(&mut self) -> Vec<String> {
        std::mem::take(&mut self.model_due)
    }

    /// Hold `model` for the end of the running turn, replacing any earlier pick, and say so.
    pub fn park_pending_model(&mut self, session_id: &str, model: String, ctx: &ReplyContext) {
        if let Some(summary) = self.summaries.get_mut(session_id) {
            summary.pending_model = Some(model.clone());
        }
        self.pending_model_generation += 1;
        self.pending_models.insert(
            session_id.to_string(),
            PendingModel {
                model,
                ctx: ctx.clone(),
                generation: self.pending_model_generation,
            },
        );
        self.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
    }

    /// Drop whatever pick was waiting for this session. `true` when there was one, in which case
    /// the summary has moved and the caller owes the roster a refresh.
    pub fn clear_pending_model(&mut self, session_id: &str) -> bool {
        if let Some(summary) = self.summaries.get_mut(session_id) {
            summary.pending_model = None;
        }
        self.pending_models.remove(session_id).is_some()
    }

    /// Drop the pick for this session only if it is still the one stamped `generation`. `true` when
    /// it was, in which case the caller owes the roster a refresh.
    pub fn spend_pending_model(&mut self, session_id: &str, generation: u64) -> bool {
        if self
            .pending_models
            .get(session_id)
            .is_some_and(|p| p.generation == generation)
        {
            return self.clear_pending_model(session_id);
        }
        false
    }

    /// Take the sessions armed since the last call. The pump's half of [`Self::flush_due`].
    pub fn take_flush_due(&mut self) -> Vec<String> {
        std::mem::take(&mut self.flush_due)
    }

    /// Log a drained queue's messages, and return what they contribute to the turn.
    ///
    /// **One `user_message` per queued message, never one merged event.** Three people's
    /// instructions folded into a single bubble attributed to whoever typed last would be a false
    /// record of who said what, and the whole point of a shared queue is that several people can
    /// fill it.
    ///
    /// The returned string is what those messages add to `AgentSession::send`. It is not
    /// `text.join(..)`: see [`crate::queue::compose`] for when a label is added and why.
    ///
    /// Each event's `fullText` is **that message's** contribution to the send rather than the whole
    /// send. Several events map onto one `send` here, which is new — every other producer is one to
    /// one — so the field is read as "what the model received *for this message*", which is the
    /// only reading under which each event stays a true statement about its own author.
    ///
    /// `reminder` is a reply-language suffix (`reply_language::suffix`) to end the turn with, when
    /// this batch *is* the whole turn: it is appended to the last message, which declares it in its
    /// own `fullText`/`injected`, and to the returned text.
    pub fn emit_queued(
        &mut self,
        session_id: &str,
        queued: &[QueuedMessage],
        reminder: Option<&str>,
    ) -> String {
        if queued.is_empty() {
            return String::new();
        }
        let (mut composed, mut joined) = crate::queue::compose(queued);
        if let (Some(reminder), Some(last)) = (reminder, composed.last_mut()) {
            last.sent.push_str(reminder);
            joined.push_str(reminder);
        }
        let last = composed.len() - 1;
        for (index, (message, part)) in queued.iter().zip(&composed).enumerate() {
            // **The attribution survives the queue**, which is the ordinary path for a plugin's
            // send: the GUI always asks the daemon to queue, so a message into a busy session waits
            // here before it is logged. Dropping it would attribute the turn to the person whose
            // socket it arrived on — the exact failure `SessionInput.plugin_origin` prevents. The
            // payload comes from `user_message_author` for the same reason as the other two emit
            // sites: the keys are one statement, and a caller should not be able to write one
            // without the other (#1110).
            let mut data = crate::automation::user_message_author(
                &message.user_id,
                &message.name,
                &part.text,
                message.plugin_origin.as_ref(),
                message.client_msg_id.as_deref(),
                message.reply_command_run_id.as_deref(),
            );
            if let Some(peer) = &message.peer_origin {
                data["fromSessionId"] = json!(peer.from_session_id);
                data["hop"] = json!(peer.hop);
            }
            if let Some(chars) = part.injected_chars() {
                let reminded = index == last && reminder.is_some();
                let reminder_chars = reminder
                    .filter(|_| reminded)
                    .map_or(0, |reminder| reminder.chars().count());
                let mut spans = Vec::new();
                if chars > reminder_chars {
                    spans.push(json!({
                        "kind": InjectedSpanKind::QueuedAttribution.as_str(),
                        "chars": chars - reminder_chars,
                    }));
                }
                if reminder_chars > 0 {
                    spans.push(json!({
                        "kind": InjectedSpanKind::ReplyLanguage.as_str(),
                        "chars": reminder_chars,
                    }));
                }
                data["fullText"] = json!(part.sent);
                data["injected"] = Value::Array(spans);
            }
            self.emit_session_event(session_id, EventKind::UserMessage, data);
        }
        joined
    }

    /// Remember who composed a turn that was just delivered, in memory and on disk (#1133).
    ///
    /// `typed` is the words as the sender wrote them — the `text` of KAX's `user_message`, and what
    /// the tail's normalizer gives back once it has stripped KAX's injections — and `sent` is the
    /// whole string the agent was handed. `attribution` is the JSON object of the turn's attribution
    /// keys. `sent_at` is when the daemon *began* the send, captured before the await, so the vendor's
    /// own record of the turn is dated at or after it — see `turn_attribution::SKEW_BEFORE_MS`.
    ///
    /// Called once the send has succeeded: a refused send never reached the transcript, and a Codex
    /// thread id the key needs is known only once the agent has accepted a turn. The write goes to
    /// the one writer task in delivery order, so the table's insertion order — what its cap evicts
    /// by — is the set's; [`crate::SessionManager::stop_all`] drains it.
    pub(crate) fn remember_turn_attribution(
        &mut self,
        session_id: &str,
        typed: &str,
        sent: &str,
        attribution: &str,
        sent_at: &str,
    ) {
        use kax_daemon_support::turn_attribution::{text_hash, TurnAttributionRecord};
        let Some((vendor, native_session_id)) = self.attribution_key(session_id) else {
            return;
        };
        let record = TurnAttributionRecord {
            vendor,
            native_session_id,
            text_hash: text_hash(typed),
            sent_hash: text_hash(sent),
            sent_at: sent_at.to_string(),
            attribution: attribution.to_string(),
        };
        self.turn_attributions.insert(record.clone());
        if let Some(writer) = self.attribution_writer() {
            let _ = writer.send(AttributionWrite::Put(record));
        }
    }

    /// The one task that writes remembered attributions, started on first use. `None` when this
    /// daemon has nowhere to keep them.
    pub(crate) fn attribution_writer(
        &mut self,
    ) -> Option<tokio::sync::mpsc::UnboundedSender<AttributionWrite>> {
        if let Some(writer) = &self.attribution_writes {
            return Some(writer.clone());
        }
        let store = self.deps.turn_attribution_store.clone()?;
        let cap = self.deps.turn_attribution_cap;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<AttributionWrite>();
        tokio::spawn(async move {
            while let Some(write) = rx.recv().await {
                match write {
                    AttributionWrite::Put(record) => {
                        if let Err(err) = store.put(&record, cap).await {
                            eprintln!("[kax] who composed a turn could not be remembered ({err})");
                        }
                    }
                    AttributionWrite::Drained(done) => {
                        let _ = done.send(());
                    }
                }
            }
        });
        self.attribution_writes = Some(tx.clone());
        Some(tx)
    }

    /// The agent read the steer queued as `id`: take it out of the queue and log it (#1443).
    ///
    /// Logged with `steer: true`, which the lifecycle reads as starting nothing — the turn it
    /// steered is still the one running, and its one `result` settles it. `started_turn` is the
    /// agent telling us the turn had ended first and it took the message as the next turn's prompt;
    /// that is an ordinary message, which opens a round like any other. Attribution travels as for
    /// every turn this daemon writes (#1110). No-op for an id no longer queued.
    pub fn deliver_steer(&mut self, session_id: &str, id: &str, started_turn: bool) {
        let Some(message) = self
            .sessions
            .get_mut(session_id)
            .and_then(|s| s.take_queued(id))
        else {
            return;
        };
        self.finish_input(message.input_delivery.as_ref(), true);
        let mut data = crate::automation::user_message_author(
            &message.user_id,
            &message.name,
            &message.text,
            message.plugin_origin.as_ref(),
            message.client_msg_id.as_deref(),
            message.reply_command_run_id.as_deref(),
        );
        if !started_turn {
            data["steer"] = json!(true);
        }
        // The agent has read it, so it is in the vendor's transcript as its own turn (#1133).
        // Dated from when it was queued: a steer is handed to the agent the moment it is queued, so
        // that is when the send began.
        if let Some(attribution) = kax_daemon_support::turn_attribution::attribution_of(&data) {
            self.remember_turn_attribution(
                session_id,
                &message.text,
                &message.text,
                &attribution,
                &message.at,
            );
        }
        self.emit_session_event(session_id, EventKind::UserMessage, data);
        self.emit_queue_state(session_id);
    }

    /// Publish this session's send queue. No-op when the session is gone.
    ///
    /// **Emitted on every change including when it empties**, which is what tells a client's strip
    /// to disappear. Broadcast rather than replied, exactly like `mention.state`: a queue is shared
    /// conversation state, and a colleague who could not see a pending message would be surprised
    /// by a turn nobody appeared to send.
    pub fn emit_queue_state(&mut self, session_id: &str) {
        let Some(event) = self.queue_state(session_id) else {
            return;
        };
        self.emit(DaemonEvent::QueueState(event));
    }

    /// The same payload, to one connection. What an attach replays; see `ops::attach`.
    ///
    /// **Sent even when the queue is empty**, unlike the broadcast, and the asymmetry is deliberate:
    /// a broadcast fires on a *change* and an empty one is how the strip is cleared, while this
    /// answers a question ("what is waiting?") whose honest answer is sometimes "nothing" — and a
    /// reconnecting client that received silence could not tell that from an older daemon.
    pub fn reply_queue_state(&mut self, ctx: &ReplyContext, session_id: &str) {
        let Some(event) = self.queue_state(session_id) else {
            return;
        };
        self.reply(ctx, DaemonEvent::QueueState(event));
    }

    /// The session's queue, as every viewer sees it.
    ///
    /// **The origin is published here as well as on the flush**, and the two are not redundant:
    /// this is the payload a client renders *while the message waits*, and the wait is the whole
    /// window in which a plugin's turn can be misattributed on screen — for a plugin's send it is
    /// the ordinary case rather than a race, because the GUI always asks the daemon to queue. See
    /// `QueueEntry.pluginOrigin`. The flush's copy (`emit_queued`) is what lands in the numbered
    /// stream, which is what carries the attribution to another viewer and through an in-memory
    /// replay; this one is what the strip draws.
    ///
    /// **"Survives a restart" is not true of this daemon, and an earlier version of this comment
    /// said it was.** The stamp lives on the event, and the event lives in the session's in-memory
    /// ring — which a cold start does not have. A conversation rediscovered from disk is rebuilt
    /// from the *vendor's* transcript (`kaxd/src/history.rs`), and that normalizer has nowhere to
    /// put either key, exactly like the archive case `docs/known-limitations.md` records. So the
    /// stamp survives a rebind, a re-attach and a second viewer, and it is lost when the session is
    /// reconstructed from the vendor's file after the daemon has forgotten it. Closing that means
    /// persisting our own events rather than re-deriving them, which is a different change from
    /// this one; it is named here and in the limitations page rather than implied away.
    ///
    /// Broadcast and replayed on attach through the same builder, so a viewer who connects while a
    /// plugin's message is waiting sees it correctly attributed too — the second-viewer case, which
    /// is the one the whole attribution guarantee exists for.
    fn queue_state(&self, session_id: &str) -> Option<QueueState> {
        let session = self.sessions.get(session_id)?;
        Some(QueueState {
            r#type: QueueState::TYPE.to_string(),
            session_id: session_id.to_string(),
            entries: session
                .queued()
                .iter()
                .map(|message| QueueEntry {
                    id: message.id.clone(),
                    user_id: message.user_id.clone(),
                    name: message.name.clone(),
                    text: message.text.clone(),
                    at: message.at.clone(),
                    plugin_origin: message.plugin_origin.clone(),
                    reply_command_run_id: message.reply_command_run_id.clone(),
                    steering: message.steering.then_some(true),
                    client_msg_id: message.client_msg_id.clone(),
                })
                .collect(),
        })
    }

    /// Publish what this session's `/` menu may offer. No-op when the session is gone.
    ///
    /// **Broadcast rather than replied**, like the queue above: the advertisement describes the
    /// session rather than the asker, and every viewer's composer offers the same commands.
    ///
    /// Emitted on a **rebind** as well as on attach, and that is the case worth stating: a rebind
    /// can change `can_set_model` — a session restarted onto another adapter — and a menu left
    /// showing `/model` as refused would be exactly what this event exists to correct.
    pub fn emit_session_commands(&mut self, session_id: &str, fallback: &[SlashCommand]) {
        let Some((event, revision)) = self.session_commands(session_id, fallback) else {
            return;
        };
        /*
          **Recorded here and not on the reply**, and the asymmetry is the point: this is the only
          path that tells *everyone*. Recording on a reply would mark a list published because one
          attaching client had been handed it, and the broadcast that would have reached every other
          viewer would then be suppressed as old news.

          The revision comes from the same snapshot as the list, so what is remembered describes
          what was sent. See `Session::commands_pending`.
        */
        if let Some(session) = self.sessions.get_mut(session_id) {
            session.commands_published(revision);
        }
        self.emit(DaemonEvent::SessionCommands(event));
    }

    /// The same payload, to one connection. What an attach replays; see `ops::attach`.
    ///
    /// Sent whatever it holds, for the reason [`Self::reply_queue_state`] gives: this answers a
    /// question, and a client that received silence could not tell "nothing to offer" from a daemon
    /// too old to have an answer.
    pub fn reply_session_commands(
        &mut self,
        ctx: &ReplyContext,
        session_id: &str,
        fallback: &[SlashCommand],
    ) {
        let Some((event, _revision)) = self.session_commands(session_id, fallback) else {
            return;
        };
        // The revision is **not** recorded: see `emit_session_commands`. This told one connection.
        self.reply(ctx, DaemonEvent::SessionCommands(event));
    }

    /// The advertisement, and the vendor revision it was built from.
    ///
    /// `fallback` is what disk says the vendor offers (`DiskCommandCache`), and it stands in
    /// **only until the agent has spoken at all** — a mirror with no process, a spawn whose
    /// handshake has not landed. An agent whose revision has moved is the truth about what it
    /// accepts, even when what it said is "nothing": a disk row it did not name would be a
    /// completion Enter cannot honour, which is the one thing the two parsers exist to prevent.
    fn session_commands(
        &self,
        session_id: &str,
        fallback: &[SlashCommand],
    ) -> Option<(SessionCommands, u64)> {
        let session = self.sessions.get(session_id)?;
        let (live, revision) = session.agent.vendor_commands_snapshot();
        let vendor = if revision == 0 {
            fallback.to_vec()
        } else {
            live
        };
        // The prompts' revision is read **before** their list, so a change landing between the two
        // leaves the recorded revision behind the list and the next check sends it again, rather
        // than recording a revision that claims a list nobody was sent.
        let prompts_revision = self.prompts_revision();
        let prompts = self
            .deps
            .plugin_prompts
            .as_ref()
            .map(|prompts| prompts.commands())
            .unwrap_or_default();
        let revision = revision.wrapping_add(prompts_revision);
        Some((
            SessionCommands {
                r#type: SessionCommands::TYPE.to_string(),
                session_id: session_id.to_string(),
                /*
                  Both halves asked of the **live agent** rather than remembered, so neither can go
                  stale behind a rebind. `rebind.rs` reads `can_set_model` off the same handle for the
                  same reason: these are properties of the process running now, not of the conversation.

                  The vendor's list is empty until its agent has said — a handshake that has not landed,
                  an agent that advertises none — and the merge then yields KAX's own, which are the
                  ones this daemon can promise the behaviour of anyway.
                */
                commands: crate::commands_registry::offered(
                    session.agent.can_set_model(),
                    session.agent.can_compact(),
                    prompts,
                    vendor,
                ),
                can_steer: Some(session.agent.can_steer()),
            },
            revision,
        ))
    }

    /// The plugin prompts' revision, `0` with none wired. Added to the vendor's in what a session
    /// records as published, so turning a plugin on or off re-sends the menu at the agent's next
    /// event, exactly as a vendor re-advertising does.
    pub(crate) fn prompts_revision(&self) -> u64 {
        self.deps
            .plugin_prompts
            .as_ref()
            .map_or(0, |prompts| prompts.revision())
    }

    /// Whichever session object owns the stream now, matching [`Self::emit_in_stream`]'s order.
    ///
    /// The two must agree: a machine fed on the live object while its edge was emitted on the
    /// closing one would number the edge against a stream nothing had observed.
    fn stream_session_mut(&mut self, session_id: &str) -> Option<&mut Session> {
        if self.closing.contains_key(session_id) {
            self.closing.get_mut(session_id)
        } else {
            self.sessions.get_mut(session_id)
        }
    }

    /// The agent's stream ended. Runs on the pump task, which is the only party that knows.
    ///
    /// **The epoch match is what makes eviction silent**, and it replaces the TypeScript's separate
    /// `evicting` set. An evicted mirror is being re-deferred rather than ended, so it must emit no
    /// lifecycle change — and `evict_mirror` takes the session out of both maps before stopping the
    /// agent, so there is no registration here to retire and this returns without a word. The
    /// TypeScript needs the extra set because its `onClose` reads the *summary*, which survives an
    /// eviction; this reads the registration, which does not. Fenced by
    /// `materialising_past_the_cap_evicts_the_least_recently_attached_unwatched_mirror`, which
    /// asserts both that nothing is emitted and that the summary stays on the roster.
    ///
    /// # Why it returns something (issue #248)
    ///
    /// `Some` means a registration was really retired, and the caller owes the durable half: clearing
    /// the `live_session` row, which is `async` and therefore cannot happen here. `None` means
    /// nothing ended — a rebind or an eviction — and there is deliberately nothing to clear, because
    /// in both cases the row belongs to the binding that is replacing this one. See [`Finished`].
    /// Record where `session_id`'s stream got to, from whichever `Session` still holds it. See
    /// [`State::seq_floor`].
    pub fn remember_seq(&mut self, session_id: &str) {
        let next = self
            .closing
            .get(session_id)
            .or_else(|| self.sessions.get(session_id))
            .map(|session| session.last_seq() + 1);
        if let Some(next) = next {
            self.raise_seq_floor(session_id, next);
        }
    }

    /// Raise, never lower, the seq `session_id` may next start at. A floor of 0 says nothing a
    /// fresh registration does not already do, so it is not stored.
    pub fn raise_seq_floor(&mut self, session_id: &str, next: i64) {
        if next <= 0 {
            return;
        }
        let floor = self.seq_floor.entry(session_id.to_string()).or_insert(0);
        *floor = (*floor).max(next);
    }

    pub fn finish_session(
        &mut self,
        session_id: &str,
        epoch: u64,
        status: SessionStatus,
    ) -> Option<Finished> {
        // The conversation is not ending, it is changing how it runs. See [`State::rebinding`] for
        // why this cannot be folded into the epoch match below the way eviction is.
        //
        // **`None` here also keeps the durable row where it belongs**: a rebind's replacement writes
        // its own row, and `record_live_pty` clears the one it superseded. Retiring the terminal from
        // this side would delete the row the incoming binding is about to be identified by.
        if self.rebinding.contains(session_id) {
            return None;
        }
        let known = self
            .closing
            .get(session_id)
            .map(|s| s.epoch)
            .or_else(|| self.sessions.get(session_id).map(|s| s.epoch));
        if known != Some(epoch) {
            return None;
        }
        self.invalidate_input(session_id);
        // The CLI exited on its own — a human typing `/exit`, or a crash. Nothing else would retire
        // its terminal: `stop` is what disposes bridges, and a client that never calls it would be
        // left with a bridge holding subscribers for a process that is gone, and a spinner animating
        // a dead session because the `idle` edge never came.
        self.dispose_pty(session_id);
        // Read here, **while the `Session` still exists**, for the same reason `stop` reads it before
        // stopping the agent: a vendor whose native id arrives late (Codex) learns it only from the
        // live agent, and the row was written before it was known. Looked for in `closing` as well as
        // `sessions`, because a `stop` has already moved it there by the time this runs. The
        // conversation row is updated with it too, so a `stop` arriving afterwards sees the same name
        // rather than re-deriving a different one.
        let late_native_id = {
            let late = self
                .sessions
                .get(session_id)
                .or_else(|| self.closing.get(session_id))
                .and_then(Session::vendor_session_id);
            self.conversation_of.get_mut(session_id).and_then(|live| {
                if live.native_session_id.is_none() {
                    live.native_session_id = late;
                }
                live.native_session_id.clone()
            })
        };
        // Every question this agent was still holding. The CLI died mid-prompt, or somebody stopped
        // the session; either way nothing can answer them now, and a client left showing an
        // actionable Allow / Deny would be offering a decision that cannot land.
        self.withdraw_pending(
            session_id,
            &PermissionWithdrawalCause::SessionEnded,
            "the session ended before anyone answered",
        );
        if let Some(summary) = self.summaries.get_mut(session_id) {
            summary.status = status;
            self.session_bindings.remove(session_id);
            let change = match status {
                SessionStatus::Error => SessionLifecycleChange::Error,
                _ => SessionLifecycleChange::Ended,
            };
            self.emit_lifecycle(session_id, change, None);
        }
        self.remember_seq(session_id);
        self.closing.remove(session_id);
        Some(Finished { late_native_id })
    }

    // ------------------------------------------------------------- approvals

    pub fn track_pending_request(&mut self, session_id: &str, request_id: &str) {
        let open = self
            .pending_requests
            .entry(session_id.to_string())
            .or_default();
        if !open.iter().any(|id| id == request_id) {
            open.push(request_id.to_string());
        }
    }

    /// Drop one request from the ledger and stop chasing a human for it.
    ///
    /// Not merely the inverse of [`Self::track_pending_request`]: cancelling the escalation is the
    /// half that matters outside this process. Without it a withdrawn request still reaches a
    /// `ContactChannel` — somebody's phone buzzes asking them to approve a tool call that was
    /// refused ten minutes ago, and their answer would then be rejected for an id no longer pending.
    pub fn retire_pending_request(&mut self, session_id: &str, request_id: &str) {
        if let Some(open) = self.pending_requests.get_mut(session_id) {
            open.retain(|id| id != request_id);
        }
        // The asked shape goes with the id it describes. Left behind it would accumulate for the
        // life of the session, and — worse — would let a late answer validate cleanly against a
        // question the ledger has already retired.
        if let Some(asked) = self.asked_questions.get_mut(session_id) {
            asked.remove(request_id);
        }
        self.cancel_escalation(session_id, request_id);
    }

    pub fn is_pending(&self, session_id: &str, request_id: &str) -> bool {
        self.pending_requests
            .get(session_id)
            .is_some_and(|open| open.iter().any(|id| id == request_id))
    }

    pub fn is_resolved(&self, session_id: &str, request_id: &str) -> bool {
        self.resolved
            .get(session_id)
            .is_some_and(|m| m.contains_key(request_id))
    }

    /// Withdraw every question this session is still holding, and say so in its own stream.
    ///
    /// The general form of a defect first found in one place: a `pty` gate's deadline denied a tool
    /// call and told nobody, leaving the ledger populated, an escalation possibly in flight, and
    /// every attached client rendering an **actionable** Allow / Deny for a decision that could no
    /// longer land. Expiry is only the first of five ways that happens — a CLI can die mid-prompt, a
    /// session can be stopped, a conversation can be rebound, a turn can be interrupted — and all
    /// five end here.
    ///
    /// **Idempotent against the adapter, on purpose.** An adapter with its own gate withdraws its
    /// requests individually as it refuses them, with a reason only it knows, and the tap in
    /// [`Self::on_emitted`] has already drained those ids. So this emits only for what is *still*
    /// outstanding, and a session with nothing pending adds no event.
    pub fn withdraw_pending(
        &mut self,
        session_id: &str,
        cause: &PermissionWithdrawalCause,
        reason: &str,
    ) {
        let open = self
            .pending_requests
            .get(session_id)
            .cloned()
            .unwrap_or_default();
        for request_id in open {
            self.retire_pending_request(session_id, &request_id);
            let data = permission_withdrawn_json(&PermissionWithdrawnData {
                request_id: request_id.clone(),
                cause: cause.clone(),
                reason: reason.to_string(),
            });
            self.emit_in_stream(session_id, EventKind::PermissionWithdrawn, data);
        }
        // The session's whole shape table, not just the entries the loop above retired. This runs
        // on every teardown and rebind path, so it is where a session stops costing anything;
        // leaving the (now empty) map behind leaked one entry per session for the daemon's life.
        self.asked_questions.remove(session_id);
    }

    /// Emit into whichever session object owns the stream now — including one `stop` has already
    /// removed from the live map. `finish_session` runs after that removal, and the withdrawals it
    /// makes are the last thing anyone hears about those requests.
    fn emit_in_stream(&mut self, session_id: &str, kind: EventKind, data: Value) {
        let now = self.now();
        let emitted = if let Some(session) = self.closing.get_mut(session_id) {
            session.emit_event(kind, data, &now)
        } else if let Some(session) = self.sessions.get_mut(session_id) {
            session.emit_event(kind, data, &now)
        } else {
            return;
        };
        self.on_emitted(session_id, emitted);
    }

    /// Idempotent first-wins resolution of a permission request, shared by the client decision path
    /// and the async ContactChannel injection. `true` when THIS call resolved it. **Skips role
    /// checks** — callers gate as appropriate.
    ///
    /// Refuses an id the agent never asked about. The audit record here is the only account of who
    /// approved what, and one that can be written by naming an arbitrary `requestId` is not an
    /// account of anything: a caller could manufacture "Alice approved rm -rf" for a request that
    /// never existed. [`Self::is_pending`] is the whole authority for "this is a real, open
    /// question".
    ///
    /// `local` is [`crate::ReplyContext::local`] for a person's click and `false` for the daemon's
    /// own decisions (a stored rule, a contact channel): see [`recorded_decider`].
    pub fn resolve_decision(
        &mut self,
        session_id: &str,
        request_id: &str,
        decision: Decision,
        scope: crate::adapter::ApprovalScope,
        by: Viewer,
        local: bool,
    ) -> bool {
        self.resolve_decision_as(session_id, request_id, decision, scope, by, local, false)
    }

    /// [`Self::resolve_decision`], saying on the record whether anybody was asked.
    ///
    /// `automatic` is the gate answering in no-approval mode: `approval_resolved` carries
    /// `automatic: true`, which a renderer files below the default log level with its request
    /// (#1417). The ledger, the delivery and the name are exactly a click's.
    #[allow(clippy::too_many_arguments)] // `resolve_decision`'s six, plus the one fact it records.
    fn resolve_decision_as(
        &mut self,
        session_id: &str,
        request_id: &str,
        decision: Decision,
        scope: crate::adapter::ApprovalScope,
        by: Viewer,
        local: bool,
        automatic: bool,
    ) -> bool {
        let Some(session) = self.sessions.get(session_id) else {
            return false;
        };
        let agent = Arc::clone(&session.agent);
        let epoch = session.epoch;
        if !self.is_pending(session_id, request_id) {
            return false;
        }
        let per_session = self.resolved.entry(session_id.to_string()).or_default();
        if per_session.contains_key(request_id) {
            return false;
        }
        let ts = (self.deps.now)();
        let recorded = recorded_decider(&by, local);
        per_session.insert(
            request_id.to_string(),
            ResolvedEntry {
                by: recorded.clone(),
                decision,
                ts,
            },
        );
        if let Some(open) = self.pending_requests.get_mut(session_id) {
            open.retain(|id| id != request_id);
        }
        // Fire-and-forget, but not unobserved: the audit entry above and the event below both claim
        // the decision reached the agent. If it did not, that claim has to be retracted, not left
        // standing. `by` goes to the agent as well as into the audit event: in `pty` mode the
        // decision reaches the vendor as a reason the TUI prints and the model reads, so a denial
        // that carried no identity would be the attribution gap surviving where a human and a model
        // both look. Adapters with nowhere to put it ignore it.
        self.spawn_decision_delivery(
            session_id, request_id, decision, scope, &recorded, agent, epoch,
        );
        let data = approval_resolved_json(&ApprovalResolvedData {
            request_id: request_id.to_string(),
            user_id: by.user_id.clone(),
            name: by.name.clone(),
            origin: attribution_origin(local),
            decision: match decision {
                Decision::Allow => ApprovalResolvedDataDecision::Allow,
                Decision::Deny => ApprovalResolvedDataDecision::Deny,
            },
            scope: match scope {
                crate::adapter::ApprovalScope::Once => ApprovalResolvedDataScope::Once,
                crate::adapter::ApprovalScope::Session => ApprovalResolvedDataScope::Session,
            },
            automatic: automatic.then_some(true),
        });
        self.emit_session_event(session_id, EventKind::ApprovalResolved, data);
        self.cancel_escalation(session_id, request_id);
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_decision_delivery(
        &self,
        session_id: &str,
        request_id: &str,
        decision: Decision,
        scope: crate::adapter::ApprovalScope,
        by: &Viewer,
        agent: Arc<dyn AgentSession>,
        epoch: u64,
    ) {
        let me = self.me.clone();
        let session_id = session_id.to_string();
        let request_id = request_id.to_string();
        let decider = ApprovalDecider {
            user_id: by.user_id.clone(),
            name: by.name.clone(),
        };
        tokio::spawn(async move {
            let result = agent
                .respond_permission(&request_id, decision, scope, Some(decider))
                .await;
            let Err(err) = result else { return };
            let Some(inner) = me.upgrade() else { return };
            inner.with_state(|state| {
                state.unrecord_decision(&session_id, &request_id, &err.to_string(), epoch);
            });
        });
    }

    /// Answer or skip a pending `agent_question`, claiming it first.
    ///
    /// **The claim is the whole point, and it is why this is one function rather than a check
    /// followed by a send.** Everything here runs under `with_state`'s lock, so the id leaves the
    /// pending ledger and enters the settled map before anything is awaited. Questions need this
    /// more than approvals do: an approval requires the turn lease, which serialises the
    /// answerers, and `question.answer` deliberately does not — so two people answering at the same
    /// instant is ordinary rather than freak, and a checked-then-acted sequence would let both
    /// through and write two `question_answered` rows naming two different people as the answerer
    /// of one question.
    ///
    /// Shares the `resolved` map with approvals on purpose: it is the settled-set, not the audit
    /// record — the audit record is the emitted event — and one set is what makes an answer racing
    /// a withdrawal resolve exactly one way.
    // The answer's parts plus who gave it and whether that was claimed; bundling them into a struct
    // would only rename the same eight fields at the one call site.
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_question(
        &mut self,
        session_id: &str,
        request_id: &str,
        answered: bool,
        answers: Vec<AnswerItem>,
        notes: Option<String>,
        by: Viewer,
        local: bool,
    ) -> bool {
        let Some(session) = self.sessions.get(session_id) else {
            return false;
        };
        let agent = Arc::clone(&session.agent);
        let epoch = session.epoch;
        if !self.is_pending(session_id, request_id) {
            return false;
        }
        let per_session = self.resolved.entry(session_id.to_string()).or_default();
        if per_session.contains_key(request_id) {
            return false;
        }
        // Captured **before** the retire below drops it, so a delivery the agent refuses can be
        // rolled back into a state a retry can actually use. Without it the rollback restored the
        // pending id and left no shape to validate against, so every retry was refused with
        // "no question is awaiting an answer" (found by an outside review).
        let shape = self
            .asked_questions
            .get(session_id)
            .and_then(|asked| asked.get(request_id))
            .cloned();
        let ts = (self.deps.now)();
        per_session.insert(
            request_id.to_string(),
            ResolvedEntry {
                by: recorded_decider(&by, local),
                // The settled-set's marker, not a claim that anybody permitted anything: a skip is
                // recorded as `Deny` because that is what reaches the vendor. Nothing reads this
                // field for a question — `question_answered` below is the record.
                decision: if answered {
                    Decision::Allow
                } else {
                    Decision::Deny
                },
                ts,
            },
        );
        self.retire_pending_request(session_id, request_id);
        self.spawn_question_delivery(
            session_id,
            request_id,
            answered,
            answers.clone(),
            notes.clone(),
            shape,
            agent,
            epoch,
        );
        let mut data = serde_json::Map::new();
        data.insert("requestId".into(), json!(request_id));
        data.insert("userId".into(), json!(by.user_id));
        data.insert("name".into(), json!(by.name));
        data.insert(
            "outcome".into(),
            json!(if answered { "answered" } else { "skipped" }),
        );
        data.insert(
            "answers".into(),
            Value::Array(
                answers
                    .iter()
                    .map(|item| {
                        let mut out = serde_json::Map::new();
                        out.insert("questionId".into(), json!(item.question_id));
                        out.insert("optionIds".into(), json!(item.option_ids));
                        if let Some(other) = &item.other {
                            out.insert("other".into(), json!(other));
                        }
                        Value::Object(out)
                    })
                    .collect(),
            ),
        );
        if let Some(notes) = notes.filter(|n| !n.is_empty()) {
            data.insert("notes".into(), json!(notes));
        }
        if let Some(origin) = attribution_origin(local) {
            data.insert("origin".into(), json!(origin));
        }
        self.emit_session_event(session_id, EventKind::QuestionAnswered, Value::Object(data));
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_question_delivery(
        &self,
        session_id: &str,
        request_id: &str,
        answered: bool,
        answers: Vec<AnswerItem>,
        notes: Option<String>,
        // The ask this answers, restored on failure so a retry has something to validate against.
        shape: Option<AskedShape>,
        agent: Arc<dyn AgentSession>,
        epoch: u64,
    ) {
        let me = self.me.clone();
        let session_id = session_id.to_string();
        let request_id = request_id.to_string();
        tokio::spawn(async move {
            // Borrowed views built inside the task, because `contract::QuestionAnswer` borrows and
            // the owned data has to outlive the call. The two-step is what lets the wire type stay
            // borrow-only, which is the boundary's rule rather than this call site's preference.
            let option_ids: Vec<Vec<&str>> = answers
                .iter()
                .map(|item| item.option_ids.iter().map(String::as_str).collect())
                .collect();
            let items: Vec<crate::adapter::QuestionAnswerItem<'_>> = answers
                .iter()
                .zip(option_ids.iter())
                .map(|(item, option_ids)| crate::adapter::QuestionAnswerItem {
                    question_id: item.question_id.as_str(),
                    option_ids: option_ids.as_slice(),
                    other: item.other.as_deref(),
                })
                .collect();
            let answer = crate::adapter::QuestionAnswer {
                answered,
                answers: &items,
                notes: notes.as_deref(),
            };
            let result = agent.answer_question(&request_id, &answer).await;
            let Err(err) = result else { return };
            let Some(inner) = me.upgrade() else { return };
            // The same retraction an unaccepted decision gets, and for the same reason: the event
            // above already told every viewer this answer reached the agent.
            inner.with_state(|state| {
                // The shape goes back first. `unrecord_decision` restores the *pending* id, and a
                // pending question with no shape is one `answer_question` refuses outright — so
                // without this the retraction would produce a question that is open and
                // permanently unanswerable, which is worse than the stale record it undoes.
                if let Some(shape) = shape {
                    state
                        .asked_questions
                        .entry(session_id.clone())
                        .or_default()
                        .insert(request_id.clone(), shape);
                }
                state.unrecord_decision(&session_id, &request_id, &err.to_string(), epoch);
            });
        });
    }

    /// Undo a recorded decision the agent refused to accept, and say so where the claim was made.
    ///
    /// Restoring the pending entry matters as much as dropping the audit one: [`Self::resolve_decision`]
    /// will not touch a request that is not outstanding, so a rollback that forgot it would leave the
    /// prompt permanently undecidable — a worse failure than the stale audit record it set out to fix.
    ///
    /// **"Still pending" is only true while there is something left to answer it.** A decision leaves
    /// the pending ledger *before* the agent has confirmed it, so a rejection arriving after the agent
    /// is gone lands in a gap the teardown sweep has already passed. Re-opening the id there would put
    /// a permanently unanswerable request back into the ledger, on a session with no process behind
    /// it; a later click would be accepted, recorded, routed to nothing, and rejected again.
    ///
    /// Two ways the agent can be gone, told apart by **epoch** rather than by state, because a rebind
    /// leaves a perfectly healthy `running` summary over a different process: a different registration
    /// holds this id (the conversation was rebound), or the same one is no longer running (the CLI
    /// exited). Either way the honest statement is a withdrawal, not a re-open.
    pub fn unrecord_decision(
        &mut self,
        session_id: &str,
        request_id: &str,
        message: &str,
        epoch: u64,
    ) {
        if let Some(per_session) = self.resolved.get_mut(session_id) {
            per_session.remove(request_id);
        }
        // The session is already gone: `stop()` cleared the audit map and nobody is listening, so
        // there is no standing claim left to retract.
        let Some(session) = self.sessions.get(session_id) else {
            return;
        };
        let replaced = session.epoch != epoch;
        let ended = self
            .summaries
            .get(session_id)
            .is_some_and(|s| s.status != SessionStatus::Running);
        if replaced || ended {
            self.retire_pending_request(session_id, request_id);
            self.emit_session_event(
                session_id,
                EventKind::Error,
                json!({
                    "message": format!(
                        "permission {request_id} was not applied ({message}); the agent it was \
                         meant for is gone, so it cannot be answered"
                    )
                }),
            );
            let data = permission_withdrawn_json(&PermissionWithdrawnData {
                request_id: request_id.to_string(),
                cause: if replaced {
                    PermissionWithdrawalCause::Rebound
                } else {
                    PermissionWithdrawalCause::SessionEnded
                },
                reason: if replaced {
                    "the conversation was rebound before this decision reached the agent"
                        .to_string()
                } else {
                    "the session ended before this decision reached the agent".to_string()
                },
            });
            self.emit_session_event(session_id, EventKind::PermissionWithdrawn, data);
            return;
        }
        self.track_pending_request(session_id, request_id);
        // Into the stream, not out of band. The `approval_resolved` this retracts is in the replay
        // ring and in the archive; a correction that was not would leave every later reader — a
        // reconnect, a replay, the archive — still being told the permission was applied.
        self.emit_session_event(
            session_id,
            EventKind::Error,
            json!({
                "message": format!(
                    "permission {request_id} was not applied ({message}); it is still pending"
                )
            }),
        );
    }

    // ------------------------------------------------------------ escalation

    /* ---------------------------------------------------------------- *
     * Standing automation
     * ---------------------------------------------------------------- */

    /// Install or replace a session's loop, disarm anything pending, and publish the new state.
    pub fn set_loop(&mut self, session_id: &str, next: crate::automation::Loop) {
        let entry = self
            .automation
            .entry(session_id.to_string())
            .or_insert_with(|| ArmedAutomation::new(Automation::default()));
        entry.disarm();
        entry.automation.set_loop(next);
        self.publish_loop(session_id);
        // Armed here as well as on idle, because a loop set on an *already idle* session would
        // otherwise wait for a turn to end that is never going to start. That is the common case:
        // somebody types `/loop 5m …` into a session that is sitting still.
        self.arm_if_idle(session_id);
    }

    /// Ask for a status. Returns whether it was allowed — see [`Automation::request_status`].
    pub fn request_loop_status(
        &mut self,
        session_id: &str,
        want: crate::automation::LoopStatus,
    ) -> bool {
        let Some(entry) = self.automation.get_mut(session_id) else {
            return false;
        };
        if !entry.automation.request_status(want) {
            return false;
        }
        entry.disarm();
        self.publish_loop(session_id);
        self.arm_if_idle(session_id);
        true
    }

    /// The engine stopped owning this session, or owns it again. Pauses, never resumes.
    pub fn automation_ownership_changed(&mut self, session_id: &str, ours: bool) {
        let Some(entry) = self.automation.get_mut(session_id) else {
            return;
        };
        let moved = if ours {
            entry.automation.regained_session()
        } else {
            let moved = entry.automation.lost_session();
            if moved {
                entry.disarm();
            }
            moved
        };
        if moved {
            self.publish_loop(session_id);
        }
    }

    /// A fire's prompt reached the agent. Commits the exhaustion clear and republishes.
    pub fn note_fire_sent(&mut self, session_id: &str) {
        let Some(entry) = self.automation.get_mut(session_id) else {
            return;
        };
        entry.automation.note_fire_sent();
        self.publish_loop(session_id);
    }

    /// Forget a session's automation entirely. Called when the conversation itself ends.
    pub fn drop_automation(&mut self, session_id: &str) {
        if let Some(mut entry) = self.automation.remove(session_id) {
            entry.disarm();
        }
    }

    /// Arm the next fire if the engine wants one and the session is idle.
    ///
    /// Idle is checked *here* rather than inside the engine because "is this session mid-turn" is a
    /// fact about the daemon's lifecycle machine, not about the loop, and the engine is deliberately
    /// free of anything it cannot see in its own arguments.
    fn arm_if_idle(&mut self, session_id: &str) {
        if self.session_is_busy(session_id) {
            return;
        }
        let Some(entry) = self.automation.get_mut(session_id) else {
            return;
        };
        let crate::automation::Action::Arm(delay) = entry.automation.on_idle() else {
            return;
        };
        // Re-arming supersedes anything pending, including a fire already in flight. Bumped before
        // the new timer is built so the number the callback captures is the new one.
        entry.disarm();
        let generation = entry.generation;
        let due = self.now_plus(delay);
        let me = self.me.clone();
        let id = session_id.to_string();
        let cancel = self.deps.timers.schedule(
            delay,
            Box::new(move || {
                let Some(inner) = me.upgrade() else { return };
                tokio::spawn(async move { inner.fire_loop(id, generation).await });
            }),
        );
        let Some(entry) = self.automation.get_mut(session_id) else {
            return;
        };
        entry.cancel_fire = Some(cancel);
        entry.next_fire_at = Some(due);
        self.publish_loop(session_id);
    }

    /// Whether a turn is in flight. Anything but `idle` counts, including `requires_action`: a
    /// session waiting on a human is not a session to inject a second turn into.
    pub fn session_is_busy(&self, session_id: &str) -> bool {
        self.sessions
            .get(session_id)
            .is_some_and(|s| *s.lifecycle.state() != SessionActivityState::Idle)
    }

    /// Put the loop's whole state on the session's numbered stream.
    pub fn publish_loop(&mut self, session_id: &str) {
        let Some(entry) = self.automation.get(session_id) else {
            return;
        };
        let Some(l) = entry.automation.loop_.as_ref() else {
            return;
        };
        let data = l.to_event_data(entry.next_fire_at.as_deref());
        self.emit_in_stream(session_id, EventKind::Loop, data);
    }

    fn now_plus(&self, delay: std::time::Duration) -> String {
        let secs = i64::try_from(delay.as_secs()).unwrap_or(i64::MAX);
        let Some((seconds, nanos)) = parse_rfc3339(&self.now()) else {
            return format_utc_millis(time::UtcDateTime::now() + time::Duration::seconds(secs));
        };
        let base = time::UtcDateTime::from_unix_timestamp_nanos(
            i128::from(seconds) * 1_000_000_000 + i128::from(nanos % 1_000_000_000),
        )
        .expect("an RFC 3339 timestamp fits in the UTC calendar");
        // During a leap second, a whole-second delay is measured from the running second.
        // A zero delay keeps the leap-second label and its fraction.
        if nanos >= 1_000_000_000 && secs == 0 {
            return base
                .format(time::macros::format_description!(
                    "[year]-[month]-[day]T[hour]:[minute]:60.[subsecond digits:3]Z"
                ))
                .expect("the timestamp format uses only UTC date and time components");
        }
        format_utc_millis(base + time::Duration::seconds(secs))
    }

    fn schedule_escalation(
        &mut self,
        session_id: &str,
        request_id: &str,
        tool: Option<String>,
        cwd: String,
        vendor: String,
    ) {
        let key = escalation_key(session_id, request_id);
        if self.escalations.contains_key(&key) {
            return;
        }
        let ctx = ApprovalContext {
            session_id: session_id.to_string(),
            request_id: request_id.to_string(),
            tool,
            cwd: Some(cwd),
            vendor: Some(vendor),
        };
        let me = self.me.clone();
        let timer_key = key.clone();
        let cancel_timer = self.deps.timers.schedule(
            Duration::from_millis(self.deps.escalation_grace_ms),
            Box::new(move || {
                let Some(inner) = me.upgrade() else { return };
                inner.with_state(|state| {
                    state.escalations.remove(&timer_key);
                });
                tokio::spawn(async move { inner.escalate(ctx).await });
            }),
        );
        self.escalations.insert(
            key,
            Escalation {
                session_id: session_id.to_string(),
                cancel_timer,
            },
        );
    }

    pub fn cancel_escalation(&mut self, session_id: &str, request_id: &str) {
        let key = escalation_key(session_id, request_id);
        if let Some(pending) = self.escalations.remove(&key) {
            (pending.cancel_timer)();
        }
        // Unconditional, outside that guard. The map entry is deleted the moment the grace timer
        // fires, so by the time the channel is actually *waiting* there is nothing in it — which is
        // precisely when telling the channel to stop matters most. Guarding this on the timer meant
        // an in-app decision never recalled a prompt that had already gone out.
        if let Some(channel) = self.deps.contact_channel.as_ref() {
            channel.cancel(session_id, request_id);
        }
    }

    // ------------------------------------------------------------- summaries

    pub fn occupied_refusal(&self, session_id: &str) -> String {
        let occupant = self.occupant_of(session_id);
        if let Some(occupant) = &occupant {
            if occupant.kind == SessionOccupantKind::Process {
                if let Some(pid) = occupant.pid {
                    let mut message = format!("another process is running this session (pid {pid}");
                    if let Some(cwd) = &occupant.cwd {
                        message.push_str(&format!(" in {cwd}"));
                    }
                    message.push_str("); taking it over will stop that process");
                    return message;
                }
            }
        }
        // `unnamed`: something was **found**, not merely suspected. The wording says so, because the
        // one thing this must not sound like is a guess.
        let mut message = "another process is running this session".to_string();
        if let Some(detail) = occupant.as_ref().and_then(|o| o.detail.as_ref()) {
            message.push_str(&format!(" — {detail}"));
        }
        message.push_str("; close it to write to this conversation here");
        message
    }
}

/// The identity of a published liveness answer: the state, plus which process it names.
///
/// Keyed on both because `occupied -> occupied` with a different process is a real change: a client
/// holding the old pid would offer to stop something that no longer exists.
pub(crate) fn state_key(state: SessionState, occupant: Option<&SessionOccupant>) -> String {
    let state = match state {
        SessionState::Alive => "alive",
        SessionState::Dead => "dead",
        SessionState::Occupied => "occupied",
    };
    match occupant {
        None => state.to_string(),
        Some(o) => format!(
            "{state} {} {} {} {}",
            match o.kind {
                SessionOccupantKind::Process => "process",
                SessionOccupantKind::Unnamed => "unnamed",
            },
            o.pid.map(|p| p.to_string()).unwrap_or_default(),
            o.proc_start.clone().unwrap_or_default(),
            o.process_name.as_deref().unwrap_or_default()
        ),
    }
}

/// Flatten a binding onto a summary, so a roster row says how a conversation is being executed.
///
/// The endpoint is **redacted here rather than at the emit boundary**, because a summary is not one
/// boundary: it is broadcast in `session.lifecycle`, replied to in `session.list.result`, and read
/// by the relay forwarder. Redacting at each of those is three places to forget; redacting where
/// the value is written down is one.
/// One entry of [`State::pending_models`].
#[derive(Clone)]
pub struct PendingModel {
    pub model: String,
    pub ctx: ReplyContext,
    /// See [`State::pending_model_generation`].
    pub generation: u64,
}

pub(crate) fn apply_binding(
    summary: &mut SessionSummary,
    conversation_id: &str,
    binding: &BindingSpec,
) {
    summary.conversation_id = Some(conversation_id.to_string());
    summary.mode = Some(binding.mode);
    summary.profile_id.clone_from(&binding.profile_id);
    summary.model.clone_from(&binding.model);
    // The one field here whose flattening is a *security* requirement rather than a saved round
    // trip: this function runs on every spawn and every rebind, so it is what makes a session
    // nobody is being asked about look different in every window rather than only in the one that
    // switched the gate off. See `SessionSummary.permissionMode`.
    summary.permission_mode.clone_from(&binding.permission_mode);
    summary.endpoint = binding
        .endpoint
        .as_deref()
        .map(|e| redact_endpoint(e).into_owned());
}

/// A binding safe to broadcast, archive or persist.
///
/// The live [`BindingSpec`] holds the endpoint exactly as the user gave it, because that is what
/// the agent process must receive and what the next rebind compares against. Everything that leaves
/// the daemon gets the credential-free form instead — `SessionSummary` reaches every viewer of a
/// shared machine, and `binding_changed` is archived.
pub(crate) fn redact_binding(binding: &BindingSpec) -> BindingSpec {
    match binding.endpoint.as_deref() {
        None => binding.clone(),
        Some(endpoint) => BindingSpec {
            endpoint: Some(redact_endpoint(endpoint).into_owned()),
            ..binding.clone()
        },
    }
}

/// Move a summary's "last worked on" forward, never backwards.
///
/// Both feeds are wall clocks that can step: the daemon's own `now()` stamps the events of a binding
/// it owns, and a transcript's mtime can be restored or corrected under it. A row that walks
/// backwards is worse than one that is a minute stale, so the later value always wins.
pub(crate) fn advance_modified(summary: &mut SessionSummary, modified_at: &str) {
    let Some(at) = parse_ms(modified_at) else {
        return;
    };
    if let Some(current) = summary.modified_at.as_deref().and_then(parse_ms) {
        if at <= current {
            return;
        }
    }
    summary.modified_at = Some(modified_at.to_string());
}

pub(crate) fn format_ms(ms: i64) -> String {
    format_utc_millis(from_epoch_millis(ms).unwrap_or_else(time::UtcDateTime::now))
}

#[cfg(test)]
mod timestamp_tests {
    use super::*;

    #[test]
    fn daemon_epoch_timestamps_keep_their_format_and_wall_clock_fallback() {
        assert_eq!(format_ms(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(
            format_ms(8_210_266_876_799_999),
            "+262142-12-31T23:59:59.999Z"
        );
        let clock = crate::Deps::new(Arc::new(crate::AdapterRegistry::new())).now;
        let before = parse_ms(&clock()).unwrap();
        let actual = parse_ms(&format_ms(8_210_266_876_800_000)).unwrap();
        assert!((before..=parse_ms(&clock()).unwrap()).contains(&actual));
    }

    #[test]
    fn loop_deadlines_keep_fractional_clock_values_and_leap_second_arithmetic() {
        for (stamp, delay_ms, expected) in [
            (
                "1969-12-31 23:59:59.999999999z",
                1_999,
                "1970-01-01T00:00:00.999Z",
            ),
            (
                "1970-01-01T00:00:00.123456789\u{2212}00:01",
                1_000,
                "1970-01-01T00:01:01.123Z",
            ),
            (
                "2017-01-01T00:59:60.987654321+01:00",
                0,
                "2016-12-31T23:59:60.987Z",
            ),
            (
                "2017-01-01T00:59:60.987654321+01:00",
                1_000,
                "2017-01-01T00:00:00.987Z",
            ),
        ] {
            let mut deps = crate::Deps::new(Arc::new(crate::AdapterRegistry::new()));
            deps.now = Arc::new(move || stamp.to_owned());
            let state = State::new(Arc::new(deps), Weak::new());
            assert_eq!(state.now_plus(Duration::from_millis(delay_ms)), expected);
        }
    }
}

/// The protocol's table rather than a local `match`: this string is interpolated into refusals a
/// user reads, and a second spelling of a vendor's name is a second thing that can drift from the
/// wire value the same message is about.
pub(crate) fn vendor_name(vendor: Vendor) -> &'static str {
    kax_protocol::binding::vendor_wire_name(vendor)
}

/// The last path component of `cwd`, for a session's default display name.
pub(crate) fn basename(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}

/// Who is issuing this command.
///
/// One helper for every command, because attribution that varies by command type is attribution
/// nobody can reason about: `session.input` used to fall back to the command's own `userId` while
/// `permission.decision` and the turn commands fell back to `anon-<connId>`, so the same caller was
/// recorded — and role-checked — as two different people depending on which message they sent.
///
/// `asserted_user_id` is the command's self-declared field, used only when the connection never sent
/// `client.hello`. It is no *less* trustworthy than `ctx.identity` on a local socket (identity is
/// self-asserted there by design) and it never applies over the relay, where **the relay stamps
/// `ctx.identity` over anything the sender claimed** — which is what makes a role check enforceable
/// rather than advisory. Deliberately not offered to `role.grant`, whose `userId` names the grantee.
///
/// **Never over a relay** (#1005). A relay connection with no `ctx.identity` is one whose frame the
/// relay did not stamp; the forwarder refuses to believe that client's `client.hello`, and this must
/// not believe the same claim when it is repeated in a command body. Such a caller is anonymous.
pub(crate) fn identity_of(ctx: &ReplyContext, asserted_user_id: Option<&str>) -> Viewer {
    if let Some(identity) = &ctx.identity {
        return identity.clone();
    }
    let asserted_user_id = if crate::manager::is_relay_connection(&ctx.connection_id) {
        None
    } else {
        asserted_user_id
    };
    if let Some(user_id) = asserted_user_id.filter(|id| !id.is_empty()) {
        return Viewer {
            user_id: user_id.to_string(),
            name: user_id.to_string(),
            avatar: None,
        };
    }
    let short: String = ctx.connection_id.chars().take(8).collect();
    Viewer {
        user_id: format!("anon-{short}"),
        name: "anonymous".to_string(),
        avatar: None,
    }
}

/// The repository a session's `cwd` belongs to, for [`SessionSummary::repo_root`] (#914).
///
/// The **main** checkout's root, so a session in a linked worktree -- inside the repository or
/// anywhere else on disk -- is grouped with the repository it was cut from rather than as a folder of
/// its own. Read from git's own `.git` / `commondir` records; see [`kax_vcs::repo_root`].
pub(crate) fn repo_root(cwd: &str) -> Option<String> {
    if cwd.is_empty() {
        return None;
    }
    kax_vcs::repo_root::main_checkout_root(std::path::Path::new(cwd))
        .map(|root| root.display().to_string())
}

/// The `status` phase announcing that a session's cwd is not a write root. See
/// [`fs_write_root_refusal`].
pub const FS_WRITES_DISABLED_PHASE: &str = "fs_writes_disabled";

/// Why a session started in `cwd` gets **no `fs.*` write root**, or `None` when its cwd is an
/// ordinary folder (#893).
///
/// A session's cwd is one of the roots `fs.writeFile` and `fs.mkdir` are allowed under. One started
/// in `/`, the home directory, a folder above it or a system directory would make that whole tree
/// writable through the file API, so the session keeps running but its cwd is not granted. The
/// test is `project.add`'s own ([`kax_daemon_support::projects::root_guard::over_broad_root`]), so
/// a folder is too broad for both or for neither.
#[must_use]
pub fn fs_write_root_refusal(cwd: &str, home: &std::path::Path) -> Option<&'static str> {
    fs_write_root_refusal_with(
        cwd,
        &kax_daemon_support::projects::root_guard::RootGuard::new(home),
    )
}

/// [`fs_write_root_refusal`] against a guard the caller built once, for judging many cwds in a row.
#[must_use]
pub fn fs_write_root_refusal_with(
    cwd: &str,
    guard: &kax_daemon_support::projects::root_guard::RootGuard,
) -> Option<&'static str> {
    let cwd = std::path::Path::new(cwd);
    // A relative cwd names no folder here, and the authorizer grants nothing for one either. Judged
    // as spelled it would collapse to the empty path, which `over_broad_root` reads as a root.
    if !cwd.is_absolute() {
        return None;
    }
    guard.refusal(cwd)
}

/// How a self-asserted decider is written into the record: the claimed name with this after it.
///
/// English on purpose, because it goes where no catalog reaches: the in-memory audit entry, and the
/// decision reason a `pty`-mode vendor prints and its model reads. The wire event carries the claimed
/// name and `origin: "local"` instead, so a client can say the same thing in its own language.
pub(crate) const LOCAL_UNVERIFIED_SUFFIX: &str = " (local, unverified)";

/// `by` as the record should name it: unchanged unless `local`, when the name says it was claimed
/// (#893). Only the *record* changes: `user_id` is kept, because role checks and leases key on it.
pub(crate) fn recorded_decider(by: &Viewer, local: bool) -> Viewer {
    let mut recorded = by.clone();
    if local {
        recorded.name = format!("{}{LOCAL_UNVERIFIED_SUFFIX}", by.name);
    }
    recorded
}

/// The wire marker for [`recorded_decider`]'s `local`.
pub(crate) fn attribution_origin(
    local: bool,
) -> Option<kax_protocol::generated::AttributionOrigin> {
    local.then_some(kax_protocol::generated::AttributionOrigin::Local)
}

/// The summary of a conversation **discovery** found rather than KAX started.
///
/// It deliberately asserts no state: `state` is derived at the boundary, because whether anything is
/// executing this transcript is a question about a process, and the answer changes without anybody
/// registering anything.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn discovered_summary(
    session_id: &str,
    machine_id: &str,
    vendor: Vendor,
    cwd: &str,
    modified_at: Option<String>,
    discovered_started_at: Option<String>,
    now: String,
    status: SessionStatus,
) -> SessionSummary {
    discovered_summary_with_repo_root(
        session_id,
        machine_id,
        vendor,
        cwd,
        modified_at,
        discovered_started_at,
        now,
        status,
        repo_root(cwd),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn discovered_summary_with_repo_root(
    session_id: &str,
    machine_id: &str,
    vendor: Vendor,
    cwd: &str,
    modified_at: Option<String>,
    discovered_started_at: Option<String>,
    now: String,
    status: SessionStatus,
    resolved_repo_root: Option<String>,
) -> SessionSummary {
    SessionSummary {
        session_id: session_id.to_string(),
        machine_id: machine_id.to_string(),
        vendor,
        cwd: cwd.to_string(),
        profile_id: None,
        // **Supplied by the caller, and it used to be hardcoded `Running`.** Discovery knows the
        // transcript's mtime and the idle window, so it can answer this before the row is ever
        // published; hardcoding meant every discovered conversation went out live and was walked
        // back by the first idle sweep. On a warm daemon adopting one transcript that is
        // invisible. On a cold boot, which adopts the whole corpus at once, it is a roster of
        // green dots on conversations that finished days ago — the bug this parameter closes.
        status,
        // No binding of ours executes a discovered conversation, so there is no gate here to be in
        // any state -- `None` is "not applicable", the same reading `mode` has on this row.
        permission_mode: None,
        // Both timestamps prefer what the *file* says over what this daemon happened to notice.
        // `now` is the moment of discovery, so for anything a human started before the daemon
        // came up it is simply wrong -- and wrong in a way that shows: a mirror whose `startedAt`
        // is its adoption instant reports having been modified *before* it started, which is
        // impossible, and a restart stamps every mirror with the same restart instant instead of
        // the chronology a client wants to sort by.
        modified_at: Some(modified_at.clone().unwrap_or_else(|| now.clone())),
        // The transcript's creation time when the filesystem records one; failing that its mtime,
        // which is at least an instant the session demonstrably existed; only then the moment of
        // discovery. Not clamped to `now`: a file can carry a future timestamp if a clock is
        // skewed or was set back, and preferring `now` there would reinstate the discovery instant
        // for exactly the transcripts whose own dating is least trustworthy. `startedAt <=
        // modifiedAt` still holds, which is the ordering a client can actually check.
        started_at: discovered_started_at.or(modified_at).unwrap_or(now),
        last_seq: -1,
        // Placeholders: both axes are overwritten by the derivation on every emit. `occupied` rather
        // than `dead` because if one ever *did* escape underived, the cautious value is the one that
        // must escape; `tracked: false` claims nothing.
        state: SessionState::Occupied,
        tracked: Some(false),
        // The **last resort** of issue #436's chain, and beaten by both tiers above it:
        // [`State::apply_session_meta`] overwrites it with whatever a person last renamed the session
        // to, and `SessionManager::mark_title` with what the conversation turns out to be about.
        //
        // It stands alone at first, deliberately. Discovery lists a row and derives its title
        // *behind* the roster, because a title costs a transcript read and #435's boot split exists
        // precisely so the roster does not wait on those. So a freshly discovered conversation is the
        // folder for a moment and then itself.
        name: basename(cwd),
        // **Not knowable here**, for the reason above: nothing at registration time has read the
        // transcript. `SessionManager::mark_title` fills it in.
        title: None,
        // ...and this says so out loud, which the `None` above cannot.
        //
        // A client that hid every row with no `title` would hide, for ever, the conversations whose
        // transcript holds nothing to derive one from — a real and permanent answer, not a pending
        // one. So the undecided state is named rather than inferred: set here for every discovered
        // conversation, cleared by [`State::apply_session_meta`] when a stored title or a person's
        // name already answers, and otherwise by `SessionManager::mark_title` when the derivation
        // finishes — **whether or not it found anything**. Every row that starts pending stops.
        title_pending: Some(true),
        // **No `mode`.** A conversation nothing of KAX's is executing has no binding, so there is
        // no mode to report — which is what `mirror` was pretending to be.
        mode: None,
        model: None,
        pending_model: None,
        model_switch_defers: Some(true),
        endpoint: None,
        conversation_id: None,
        repo_root: resolved_repo_root,
        project_id: None,
        worktree_id: None,
        occupant: None,
        // **Not derived, and not knowable here.** The remembered flag lives on the state
        // ([`State::session_meta`]), which this free function has no view of, so every caller passes
        // the row through [`State::apply_session_meta`] before inserting it. `None` rather than
        // `Some(false)` because the protocol omits the field when a session is not done.
        done: None,
        user_named: None,
        cleanup_threat: None,
        parent_session_id: None,
        parent_tool_call_id: None,
        subagent_path: None,
        // Stamped by `register_deferred_mirror_with_origin` from the transcript's metadata, before
        // the row is first emitted. Absent here means "nothing said", which is never hidden.
        spawn_source: None,
        spawn_source_detail: None,
        automated: None,
        branched_from: None,
        suspension: None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn spawned_summary(
    session_id: &str,
    machine_id: &str,
    vendor: Vendor,
    cwd: &str,
    name: Option<String>,
    mode: SessionMode,
    model: Option<String>,
    started_at: String,
) -> SessionSummary {
    SessionSummary {
        session_id: session_id.to_string(),
        machine_id: machine_id.to_string(),
        vendor,
        cwd: cwd.to_string(),
        profile_id: None,
        status: SessionStatus::Running,
        // Filled in by `apply_binding` a few lines after every call to this function, from the
        // binding the spawn actually produced. Left out here rather than taken as a ninth argument:
        // the binding is the source of truth and two ways to set it is one way to disagree.
        permission_mode: None,
        // Spawning is work: a session with no events yet was last touched when it started.
        modified_at: Some(started_at.clone()),
        started_at,
        last_seq: -1,
        tracked: Some(true),
        // `state` is derived on every emit, so the stored row carries the schema default and never a
        // claim of its own.
        state: SessionState::Alive,
        // The spawn's own name, or the directory's — and both are beaten by a stored rename, because
        // a rename is the more recent statement of intent than a name chosen when the spawn was
        // written. [`State::apply_session_meta`] runs on this row before it is inserted.
        name: name.unwrap_or_else(|| basename(cwd)),
        // A conversation KAX just started has said nothing yet, so there is nothing to derive from.
        // Discovery never reaches a spawned session either — its transcript is claimed — so unlike a
        // mirror this stays `None` until the session is rediscovered after a restart.
        title: None,
        // **Never pending.** A conversation KAX started is named by whoever started it, so there
        // is no derivation to wait on and no folder-name flash to hide. Only a *discovered* row
        // waits, which is why `discovered_summary` sets this and this one does not.
        title_pending: None,
        mode: Some(mode),
        model,
        pending_model: None,
        model_switch_defers: Some(true),
        endpoint: None,
        conversation_id: None,
        repo_root: repo_root(cwd),
        project_id: None,
        worktree_id: None,
        occupant: None,
        // See [`discovered_summary`]: stamped by [`State::apply_session_meta`], not knowable here.
        done: None,
        user_named: None,
        cleanup_threat: None,
        parent_session_id: None,
        parent_tool_call_id: None,
        subagent_path: None,
        // `start_managed` stamps what started it right after this, from the spawn's attribution.
        spawn_source: None,
        spawn_source_detail: None,
        automated: None,
        branched_from: None,
        suspension: None,
    }
}

#[cfg(test)]
mod asked_shape_tests {
    use super::{AnswerItem, AskedShape};
    use serde_json::json;

    /// The measured ask: one single-select and one multi-select, as the adapter emits it.
    fn shape() -> AskedShape {
        AskedShape::from_event(&json!({
            "requestId": "r1",
            "vendorTool": "AskUserQuestion",
            "allowNotes": true,
            "questions": [
                {
                    "id": "q0", "prompt": "Which auth method?", "kind": "select",
                    "allowOther": true,
                    "options": [{ "id": "q0o0", "label": "OAuth" }, { "id": "q0o1", "label": "JWT" }],
                },
                {
                    "id": "q1", "prompt": "Which features?", "kind": "multi_select",
                    "allowOther": false,
                    "options": [{ "id": "q1o0", "label": "SSO" }, { "id": "q1o1", "label": "MFA" }],
                },
            ],
        }))
        .expect("a well-formed agent_question")
    }

    fn item(question: &str, options: &[&str], other: Option<&str>) -> AnswerItem {
        AnswerItem {
            question_id: question.to_string(),
            option_ids: options.iter().map(|o| (*o).to_string()).collect(),
            other: other.map(str::to_string),
        }
    }

    #[test]
    fn an_ordinary_answer_is_accepted() {
        let shape = shape();
        assert_eq!(
            shape.refuse(true, &[item("q0", &["q0o0"], None)], None),
            None
        );
        assert_eq!(
            shape.refuse(true, &[item("q1", &["q1o0", "q1o1"], None)], None),
            None
        );
        // Partial: answering one of two questions is allowed, because one unanswerable question
        // must not block the ones a person can answer.
        assert_eq!(
            shape.refuse(true, &[item("q1", &["q1o0"], None)], Some("note")),
            None
        );
        // Notes alone, with nothing selected -- "none of these is right, here is what I want".
        assert_eq!(shape.refuse(true, &[], Some("use Entra ID")), None);
    }

    #[test]
    fn a_question_that_was_never_asked_is_refused() {
        assert!(shape()
            .refuse(true, &[item("q9", &[], None)], None)
            .is_some());
    }

    #[test]
    fn an_option_that_was_never_offered_is_refused() {
        assert!(shape()
            .refuse(true, &[item("q0", &["q1o0"], None)], None)
            .is_some());
    }

    #[test]
    fn a_single_select_takes_one_option() {
        assert!(shape()
            .refuse(true, &[item("q0", &["q0o0", "q0o1"], None)], None)
            .is_some());
    }

    #[test]
    fn one_question_cannot_be_answered_twice() {
        // Two entries each pass every other rule alone. The adapter keys its payload by question
        // *text*, so the second would overwrite the first: the audit event would record both and
        // the vendor would receive one. It also smuggles two options past the rule above.
        let answers = [item("q0", &["q0o0"], None), item("q0", &["q0o1"], None)];
        assert!(shape().refuse(true, &answers, None).is_some());
    }

    #[test]
    fn a_single_select_will_not_take_an_option_and_a_custom_answer() {
        // The adapter can send only one of them, so accepting both would record something the
        // vendor never saw.
        assert!(shape()
            .refuse(true, &[item("q0", &["q0o0"], Some("Entra"))], None)
            .is_some());
        // Either alone is fine.
        assert_eq!(
            shape().refuse(true, &[item("q0", &[], Some("Entra"))], None),
            None
        );
    }

    #[test]
    fn a_custom_answer_needs_the_question_to_offer_one() {
        assert!(shape()
            .refuse(true, &[item("q1", &[], Some("SCIM"))], None)
            .is_some());
    }

    #[test]
    fn an_empty_answer_is_a_skip_and_must_say_so() {
        // An allow with nothing in it reaches the model as "(no option selected)" -- a claim that
        // somebody considered the question and chose nothing.
        assert!(shape().refuse(true, &[], None).is_some());
    }

    #[test]
    fn a_skip_carries_nothing_at_all() {
        // Only the denial reaches the agent, so anything attached here would be recorded under a
        // person's name having never been delivered.
        assert_eq!(shape().refuse(false, &[], None), None);
        assert!(shape()
            .refuse(false, &[item("q0", &["q0o0"], None)], None)
            .is_some());
        assert!(shape().refuse(false, &[], Some("because")).is_some());
    }

    #[test]
    fn notes_need_the_ask_to_carry_them() {
        let shape = AskedShape::from_event(&json!({
            "allowNotes": false,
            "questions": [{ "id": "q0", "kind": "select", "allowOther": false, "options": [] }],
        }))
        .expect("parses");
        assert!(shape.refuse(true, &[], Some("hello")).is_some());
    }
}

#[cfg(test)]
mod repo_root_tests {
    use super::*;

    /// #914: a session in a linked worktree -- here one *outside* the repository directory, which
    /// no path heuristic can place -- names the main checkout as its repository, so a client groups
    /// it with the repository instead of as a folder of its own.
    #[test]
    fn a_session_in_a_linked_worktree_names_the_main_checkout() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("kax");
        std::fs::create_dir_all(repo.join(".git").join("worktrees").join("side")).unwrap();
        std::fs::write(
            repo.join(".git")
                .join("worktrees")
                .join("side")
                .join("commondir"),
            "../..\n",
        )
        .unwrap();
        let worktree = temp.path().join("kax-side");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(
            worktree.join(".git"),
            format!(
                "gitdir: {}\n",
                repo.join(".git").join("worktrees").join("side").display()
            ),
        )
        .unwrap();
        let plain = temp.path().join("loose");
        std::fs::create_dir_all(&plain).unwrap();

        let in_worktree = discovered_summary(
            "s1",
            "m1",
            Vendor::Claude,
            &worktree.display().to_string(),
            None,
            None,
            "2026-09-25T00:00:00.000Z".into(),
            SessionStatus::Ended,
        );
        let spawned = spawned_summary(
            "s2",
            "m1",
            Vendor::Claude,
            &worktree.display().to_string(),
            None,
            SessionMode::Sdk,
            None,
            "2026-09-25T00:00:00.000Z".into(),
        );
        assert_eq!(in_worktree.repo_root, Some(repo.display().to_string()));
        assert_eq!(spawned.repo_root, Some(repo.display().to_string()));
        let loose = discovered_summary(
            "s3",
            "m1",
            Vendor::Claude,
            &plain.display().to_string(),
            None,
            None,
            "2026-09-25T00:00:00.000Z".into(),
            SessionStatus::Ended,
        );
        assert!(loose
            .repo_root
            .is_none_or(|root| !root.starts_with(&temp.path().display().to_string())));
    }
}

/// Extract file paths referenced by vendor file-tool inputs (`Read`, `Edit`, `Write`, `MultiEdit`,
/// Extract file paths referenced by recognized file tool calls (`Read`, `Edit`, `Write`,
/// `MultiEdit`, `NotebookRead`, `NotebookEdit`, `read_file`, `view_file`, `write_file`,
/// `write_to_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`,
/// `fileChange`) for daemon-side evidence grants (#996 §3). Relative paths are resolved against
/// `session_cwd`. Shell tools and arbitrary/unknown tools are deliberately rejected by allowlist
/// so an unrecognised tool name cannot mint an out-of-project read grant.
#[must_use]
pub fn harvest_tool_call_evidence_paths(data: &Value, session_cwd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Some(obj) = data.as_object() else {
        return out;
    };
    let tool_name = obj
        .get("name")
        .or_else(|| obj.get("tool"))
        .or_else(|| obj.get("toolName"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lower_name = tool_name.to_ascii_lowercase();
    if !matches!(
        lower_name.as_str(),
        "read"
            | "notebookread"
            | "edit"
            | "multiedit"
            | "notebookedit"
            | "write"
            | "filechange"
            | "read_file"
            | "view_file"
            | "write_file"
            | "write_to_file"
            | "edit_file"
            | "replace_file_content"
            | "multi_replace_file_content"
    ) {
        return out;
    }
    let input = obj
        .get("input")
        .or_else(|| obj.get("arguments"))
        .or_else(|| obj.get("args"))
        .and_then(Value::as_object);
    let Some(input) = input else {
        return out;
    };
    for key in [
        "file_path",
        "filePath",
        "path",
        "Path",
        "target_file",
        "targetFile",
        "TargetFile",
        "notebook_path",
        "notebookPath",
    ] {
        if let Some(raw) = input.get(key).and_then(Value::as_str) {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let p = std::path::Path::new(trimmed);
            let resolved = if p.is_absolute() {
                trimmed.to_string()
            } else if !session_cwd.is_empty() {
                std::path::Path::new(session_cwd)
                    .join(p)
                    .to_string_lossy()
                    .into_owned()
            } else {
                continue;
            };
            if !out.contains(&resolved) {
                out.push(resolved);
            }
        }
    }
    out
}

/// Extract file-backed user attachment paths from a normalized `UserMessage` payload for
/// daemon-side read-only evidence grants.
#[must_use]
pub fn harvest_attachment_evidence_paths(data: &Value, session_cwd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Some(attachments) = data.get("attachments").and_then(Value::as_array) else {
        return out;
    };
    for attachment in attachments {
        let Some(raw) = attachment
            .as_object()
            .and_then(|obj| obj.get("path"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 {
            continue;
        }
        let p = std::path::Path::new(trimmed);
        let resolved = if p.is_absolute() {
            trimmed.to_string()
        } else if !session_cwd.is_empty() {
            std::path::Path::new(session_cwd)
                .join(p)
                .to_string_lossy()
                .into_owned()
        } else {
            continue;
        };
        if !out.contains(&resolved) {
            out.push(resolved);
        }
    }
    out
}

#[cfg(test)]
mod identity_of_tests {
    use super::*;

    fn ctx(connection_id: &str) -> ReplyContext {
        ReplyContext {
            connection_id: connection_id.to_string(),
            identity: None,
            binding_id: None,
            local: false,
            reply: std::sync::Arc::new(|_| {}),
        }
    }

    /// #1005: a relay connection with no stamped identity is anonymous. The `userId` a command
    /// declares for itself is not believed over a relay, just as the forwarder does not believe the
    /// same claim in `client.hello` — otherwise the claim would only have moved into the body.
    #[test]
    fn a_relay_caller_without_a_stamped_identity_cannot_assert_one_in_a_command() {
        let who = identity_of(&ctx("relay:m1"), Some("u-owner"));
        assert_ne!(who.user_id, "u-owner");
        assert!(who.user_id.starts_with("anon-"), "{who:?}");
    }

    /// The loopback behaviour is unchanged: there the asserted id is as good as the hello's.
    #[test]
    fn a_local_caller_without_a_hello_is_still_named_by_its_command() {
        assert_eq!(identity_of(&ctx("c-1"), Some("u-owner")).user_id, "u-owner");
    }

    #[test]
    fn evidence_harvest_uses_strict_file_tool_allowlist() {
        assert_eq!(
            harvest_tool_call_evidence_paths(
                &serde_json::json!({ "name": "Read", "input": { "file_path": "/tmp/a.txt" } }),
                "/work",
            ),
            vec!["/tmp/a.txt".to_string()],
        );
        assert_eq!(
            harvest_tool_call_evidence_paths(
                &serde_json::json!({ "name": "read_file", "args": { "Path": "sub/b.rs" } }),
                "/work",
            ),
            vec![std::path::Path::new("/work")
                .join("sub/b.rs")
                .to_string_lossy()
                .into_owned()],
        );
        // Shell tools and arbitrary/custom MCP tools must never mint out-of-project grants.
        assert!(harvest_tool_call_evidence_paths(
            &serde_json::json!({ "name": "Bash", "input": { "path": "/etc/hosts" } }),
            "/work",
        )
        .is_empty());
        assert!(harvest_tool_call_evidence_paths(
            &serde_json::json!({ "name": "mcp__custom__inspect", "input": { "file_path": "/etc/hosts" } }),
            "/work",
        )
        .is_empty());
    }

    #[test]
    fn harvest_attachment_evidence_extracts_file_paths_only() {
        assert_eq!(
            harvest_attachment_evidence_paths(
                &serde_json::json!({
                    "text": "look",
                    "attachments": [
                        { "mediaType": "image/jpeg", "path": "/Users/me/.gemini/shot.jpg" },
                        { "mediaType": "image/png", "base64": "QUFB" },
                        { "mediaType": "application/pdf", "path": "docs/spec.pdf" },
                        { "mediaType": "image/jpeg", "path": "/Users/me/.gemini/shot.jpg" }
                    ]
                }),
                "/work",
            ),
            vec![
                "/Users/me/.gemini/shot.jpg".to_string(),
                std::path::Path::new("/work")
                    .join("docs/spec.pdf")
                    .to_string_lossy()
                    .into_owned(),
            ],
        );
    }
}

#[cfg(test)]
mod subagent_liveness_tests {
    use super::*;
    use crate::liveness::LivenessProbe;

    struct MapProbe(std::collections::HashMap<(Vendor, String), SessionOccupant>);

    #[async_trait::async_trait]
    impl LivenessProbe for MapProbe {
        async fn refresh(&self) -> bool {
            false
        }
        fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant> {
            self.0.get(&(vendor, native_id.to_string())).cloned()
        }
        async fn stop(
            &self,
            _vendor: Vendor,
            _native_id: &str,
            _occupant: SessionOccupant,
            _kill: bool,
        ) -> Option<crate::liveness::StopRefusal> {
            None
        }
    }

    fn process_occupant(pid: u32) -> SessionOccupant {
        SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(i64::from(pid)),
            cwd: Some("/work".to_string()),
            detail: None,
            proc_start: None,
            process_name: Some("claude".to_string()),
        }
    }

    /// #998 §4: a mirrored subagent runs inside its parent's process (which registers only the
    /// parent id), so it inherits its parent's occupant and reads `occupied` instead of `dead`.
    #[test]
    fn mirrored_subagent_inherits_live_parent_occupant() {
        let mut map = std::collections::HashMap::new();
        map.insert(
            (Vendor::Claude, "parent-1".to_string()),
            process_occupant(4242),
        );
        let mut deps = Deps::new(std::sync::Arc::new(crate::AdapterRegistry::new()));
        deps.liveness = Some(std::sync::Arc::new(MapProbe(map)));
        let mut state = State::new(std::sync::Arc::new(deps), std::sync::Weak::new());

        let parent = discovered_summary(
            "parent-1",
            "m1",
            Vendor::Claude,
            "/work",
            None,
            None,
            "2026-12-07T00:00:00.000Z".into(),
            SessionStatus::Running,
        );
        let mut child = discovered_summary(
            "agent-child-1",
            "m1",
            Vendor::Claude,
            "/work",
            None,
            None,
            "2026-12-07T00:00:00.000Z".into(),
            SessionStatus::Running,
        );
        child.parent_session_id = Some("parent-1".to_string());
        state.summaries.insert(parent.session_id.clone(), parent);
        state.summaries.insert(child.session_id.clone(), child);

        assert_eq!(state.state_of("agent-child-1"), SessionState::Occupied);
        assert_eq!(
            state.occupant_of("agent-child-1").and_then(|o| o.pid),
            Some(4242)
        );
    }

    #[test]
    fn mirrored_subagent_with_dead_parent_or_cycle_reads_dead() {
        let deps = Deps::new(std::sync::Arc::new(crate::AdapterRegistry::new()));
        let mut state = State::new(std::sync::Arc::new(deps), std::sync::Weak::new());

        let mut a = discovered_summary(
            "agent-a",
            "m1",
            Vendor::Claude,
            "/work",
            None,
            None,
            "2026-12-07T00:00:00.000Z".into(),
            SessionStatus::Ended,
        );
        a.parent_session_id = Some("agent-b".to_string());
        let mut b = discovered_summary(
            "agent-b",
            "m1",
            Vendor::Claude,
            "/work",
            None,
            None,
            "2026-12-07T00:00:00.000Z".into(),
            SessionStatus::Ended,
        );
        b.parent_session_id = Some("agent-a".to_string());
        state.summaries.insert(a.session_id.clone(), a);
        state.summaries.insert(b.session_id.clone(), b);

        assert_eq!(state.state_of("agent-a"), SessionState::Dead);
        assert!(state.occupant_of("agent-a").is_none());
    }
}
