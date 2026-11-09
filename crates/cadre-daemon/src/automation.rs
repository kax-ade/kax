//! The standing-automation engine: goals and loops, owned by CADRE rather than by a vendor.
//!
//! # Why the engine is here and not delegated
//!
//! Both vendors ship something. Claude has a `/goal` with a real evaluator and a `/loop` built on a
//! scheduler tool; Codex has a `thread/goal/*` with budgets and sqlite persistence. Wrapping them
//! was considered at length and rejected — see
//! `docs/superpowers/specs/2026-09-01-goal-loop-design.md` §2 for the measurements and §4 for the
//! argument. The short version is three facts:
//!
//! - **ACP has neither**, so an engine has to exist anyway. Wrapping is then two adapters *plus* an
//!   engine, not an engine avoided.
//! - **Claude's goal is process-local** and dies on the restart a rebind performs, and **Claude's
//!   loop is session-only** and dies with it. A wrapper would have to re-establish both after every
//!   rebind, from state it kept itself — which is most of an engine.
//! - **A vendor's automation is invisible to the relay.** A goal living in one process cannot be
//!   paused from another machine, does not survive a daemon reconnect, and cannot appear in
//!   `cadre ps`. Governing that is what CADRE is.
//!
//! # Why the core here is pure
//!
//! Everything in this module is a decision, never an effect. [`Automation::on_idle`] and
//! [`Automation::on_fire`] return an [`Action`] and the caller performs it. That split is what makes
//! the engine testable without a daemon, a vendor, a clock or a runtime — the tests below drive a
//! whole loop lifecycle in microseconds — and it keeps the one genuinely dangerous property of this
//! feature (it starts turns nobody asked for) in code with no I/O in it.
//!
//! The effects live in `state.rs`, which arms timers and injects turns, and in `ops.rs`, which
//! serves the four commands.

use std::time::Duration;

use cadre_protocol::generated::{LoopSchedule, LoopScheduleDynamic, LoopScheduleInterval};
use serde_json::{json, Value};

/// The floor and ceiling on any delay this engine will wait.
///
/// The floor matches the clamp Claude's own scheduler applies, and exists for the same reason: a
/// loop is a thing that starts *turns*, and a turn costs a model call, so a caller asking for one
/// every two seconds is asking for a bill rather than a schedule. The ceiling is a day, past which
/// a "loop" is a scheduled task and belongs to a different feature.
pub const MIN_DELAY: Duration = Duration::from_secs(60);
pub const MAX_DELAY: Duration = Duration::from_secs(86_400);

/// What the caller should do. Never more than one thing, which is the engine's central rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Nothing to do.
    Nothing,
    /// Arm a timer; call [`Automation::on_fire`] when it elapses.
    Arm(Duration),
    /// Send this text to the agent as a turn, stamped with this origin.
    Inject {
        text: String,
        /// The `origin` for the resulting `user_message` — see `UserMessageData.origin`.
        origin: &'static str,
    },
}

/// `UserMessageData.origin` for a turn a loop caused.
pub const ORIGIN_LOOP_FIRE: &str = "loop_fire";
/// `UserMessageData.origin` for a turn a goal's continuation caused.
pub const ORIGIN_GOAL_CONTINUATION: &str = "goal_continuation";
/// `UserMessageData.origin` for a turn a **plugin** asked for over the plugin API.
///
/// Beside the two automation origins because it answers the same question — what caused this turn,
/// when nobody typed it — and `UserMessageData.plugin_origin` carries *which* plugin; this is the
/// class the transcript dispatches on.
pub const ORIGIN_PLUGIN: &str = "plugin";

/// The payload of a `user_message` **this daemon writes itself**, author and attribution included.
///
/// **One funnel, for every payload that can carry a plugin's claim.** Three sites emit a
/// `user_message` from the daemon rather than from an agent *and* can be reached by a command a
/// plugin sent: the ordinary `sdk` send (`ops.rs`), the flush of the send queue
/// (`state.rs::emit_queued`), and a turn held behind an `@`-mention (`ops.rs`). Each used to spell
/// its own payload out with `json!`, and each therefore had its own chance to omit the attribution —
/// which is not hypothetical: the audit behind #1110 found four paths that had, and the independent
/// plugin-API review (#1114) found this very emit among them. Those three now arrive here, and the
/// attribution is an argument they cannot pass a turn without thinking about.
///
/// **Those three are the plugin-capable ones, not every `user_message` this daemon writes.** A
/// loop's fire (`automation_ops.rs`) builds its own payload with `json!`, and correctly so: its
/// origin is always `loop_fire`, no plugin can reach it, and there is no `pluginOrigin` for it to
/// carry. It is named here because an earlier version of this comment called the three exhaustive,
/// which they are not.
///
/// **What that does not enforce, stated because an earlier version of this comment overclaimed it.**
/// This is a function, not a constructor: a fourth site could still build a `json!` payload by hand
/// and write `userId` itself. What it buys is that omitting the origin is now *visible* at the call
/// site — `user_message_author(user, name, text, None, ..)` names its own absence, where a hand-built
/// object simply never mentioned it — and that the three sites that exist cannot drift apart from
/// each other. A type-level guarantee would need the emit path to take this struct rather than a
/// `Value`, which is a larger change than this fix.
///
/// The two attribution keys are written **together or not at all**, because they are one statement:
/// `origin` is the class a transcript dispatches on, `pluginOrigin` is *which* plugin. A payload
/// with the class and no identity renders as "composed by a plugin we cannot name", which is the
/// honest reading of a malformed identity — so a serialisation that fails writes `null` here rather
/// than dropping the key.
///
/// A `None` origin leaves both keys **absent**, never `null`, because absence is what every reader
/// is written against: a turn with no `origin` is a person's, and one whose `origin` is a string
/// this build cannot name — an open enum's own forward compatibility — still reads as
/// machine-composed. An empty or `null` `origin` is neither: `convert.ts` requires a non-empty
/// string, so that shape reads as a person's turn with a stray key beside it. **Not because every reader checks for the key's
/// presence** — an earlier version of this comment said that and it is not true. `convert.ts`
/// validates a non-empty string and dispatches on its value, and it reads `pluginOrigin.pluginId`
/// rather than the key's existence. Absence is the shape the protocol asks for, which is a
/// statement about the emitter rather than about every consumer.
pub(crate) fn user_message_author(
    user_id: &str,
    name: &str,
    text: &str,
    plugin_origin: Option<&cadre_protocol::generated::PluginTurnOrigin>,
    client_msg_id: Option<&str>,
    reply_command_run_id: Option<&str>,
) -> Value {
    let mut data = json!({ "userId": user_id, "name": name, "text": text });
    if let Some(origin) = plugin_origin {
        data["origin"] = json!(ORIGIN_PLUGIN);
        data["pluginOrigin"] = serde_json::to_value(origin).unwrap_or(Value::Null);
    }
    if let Some(run_id) = reply_command_run_id {
        data["origin"] = json!("reply_command");
        data["replyCommandRunId"] = json!(run_id);
    }
    // The `session.input` this turn was logged for, so its sender can confirm *which* send arrived
    // without matching on text (#1503). Absent rather than `null` when no client sent it. Not an
    // attribution key: it says nothing about who composed the turn, so `attribution_of` drops it.
    if let Some(id) = client_msg_id {
        data["clientMsgId"] = json!(id);
    }
    data
}

/// How far along a loop is. Mirrors the protocol's `LoopStatus`, minus the open-enum tail: a status
/// this engine *stores* is one it minted, so there is no unknown case to preserve here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoopStatus {
    Active,
    Paused,
    Cleared,
}

impl LoopStatus {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Cleared => "cleared",
        }
    }
}

/// Why a loop was paused, which decides whether a human may resume it.
///
/// **Not cosmetic.** A loop the daemon paused because the session went `occupied` must not be
/// resumable while it is still occupied, and a loop a person paused must not be un-paused by the
/// session merely becoming available again. Collapsing the two would produce exactly one of those
/// two bugs depending on which way the collapse went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PauseCause {
    /// A human asked.
    Requested,
    /// The engine no longer owns the session — `occupied`, or a fresh daemon boot.
    LostSession,
}

/// How often a loop fires.
///
/// **An enum and not `Option<Duration>` beside a `dynamic` flag**, for the same reason the protocol's
/// `LoopSchedule` is a discriminated union: those two fields make "interval with no period"
/// representable, and it would have serialised as `everySeconds: null` against a schema that
/// requires the field. An invalid state that cannot be constructed needs no test.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cadence {
    /// A period the user chose. Always present.
    Every(Duration),
    /// The agent paces itself. `None` until it has chosen, which is the case on creation.
    Dynamic(Option<Duration>),
}

impl Cadence {
    /// Clamp on the way in, once, so the stored value is the one that will be waited.
    #[must_use]
    fn clamped(self) -> Self {
        match self {
            Self::Every(period) => Self::Every(clamp(period)),
            Self::Dynamic(delay) => Self::Dynamic(delay.map(clamp)),
        }
    }
}

/// One session's loop.
#[derive(Clone, Debug)]
pub struct Loop {
    pub status: LoopStatus,
    pub pause_cause: Option<PauseCause>,
    pub prompt: String,
    pub cadence: Cadence,
    pub fires: u64,
    pub max_fires: Option<u64>,
    pub set_by: Option<String>,
    /// When the last fire actually injected, RFC 3339. Supplied by the caller — this module reads no
    /// clock, which is what keeps its tests free of one.
    pub last_fire_at: Option<String>,
    /// Set when a fire was due while the session was busy, so the next idle fires immediately
    /// instead of waiting another full period.
    pub overdue: bool,
}

impl Loop {
    /// A loop from a `session.loop.set` command. `every`/`delay` are clamped here, once, so the
    /// stored value is the one that will actually be waited and the event never advertises a period
    /// the engine will not honour.
    #[must_use]
    pub fn new(
        prompt: String,
        cadence: Cadence,
        max_fires: Option<u64>,
        set_by: Option<String>,
    ) -> Self {
        Self {
            status: LoopStatus::Active,
            pause_cause: None,
            prompt,
            cadence: cadence.clamped(),
            fires: 0,
            max_fires,
            set_by,
            last_fire_at: None,
            overdue: false,
        }
    }

    fn exhausted(&self) -> bool {
        self.max_fires.is_some_and(|max| self.fires >= max)
    }

    /// The `data` of a `loop` event — the whole state, every time, as the protocol requires.
    ///
    /// `next_fire_at` is passed in rather than derived, because only the caller has a clock and only
    /// the caller knows whether a timer is actually armed. A client must not compute it from
    /// `everySeconds` either: a fire is skipped when the session is mid-turn, so the period alone
    /// does not determine the next one.
    #[must_use]
    pub fn to_event_data(&self, next_fire_at: Option<&str>) -> Value {
        let schedule = match self.cadence {
            // `everySeconds` is required by the schema and always present here, which is the whole
            // reason `Cadence` is an enum rather than an `Option` beside a flag: "interval with no
            // period" would have serialised as `null` and failed the artifact.
            Cadence::Every(period) => {
                json!({ "mode": "interval", "everySeconds": period.as_secs() })
            }
            Cadence::Dynamic(delay) => {
                json!({ "mode": "dynamic", "delaySeconds": delay.map(|d| d.as_secs()) })
            }
        };
        let mut data = json!({
            "status": self.status.as_str(),
            // Always `cadre`: this engine is the only thing that mints a `Loop`. A `vendor` loop
            // comes from the mirror path and never passes through here.
            "source": "cadre",
            "schedule": schedule,
            "prompt": self.prompt,
            "fires": self.fires,
        });
        let map = data.as_object_mut().expect("object");
        if let Some(max) = self.max_fires {
            map.insert("maxFires".into(), json!(max));
        }
        if let Some(who) = &self.set_by {
            map.insert("setBy".into(), json!(who));
        }
        if let Some(at) = &self.last_fire_at {
            map.insert("lastFireAt".into(), json!(at));
        }
        if let Some(at) = next_fire_at {
            map.insert("nextFireAt".into(), json!(at));
        }
        data
    }
}

fn clamp(delay: Duration) -> Duration {
    delay.clamp(MIN_DELAY, MAX_DELAY)
}

/// One session's standing automation.
///
/// A goal is not modelled yet — the loop lands first, on purpose, because it needs no evaluator and
/// therefore proves the injection path, the origin stamping, the round boundary, the persistence and
/// the occupancy pausing on its own. See the design's §17.
#[derive(Clone, Debug, Default)]
pub struct Automation {
    pub loop_: Option<Loop>,
}

impl Automation {
    /// Replace the loop. Returns the state to publish.
    pub fn set_loop(&mut self, next: Loop) -> &Loop {
        self.loop_ = Some(next);
        self.loop_.as_ref().expect("just set")
    }

    /// The turn ended and the session is idle. Arm the next fire, if there is one.
    ///
    /// **Idle is the only moment a fire is armed**, rather than a repeating wall-clock tick, and that
    /// is the decision that makes a slow turn safe: a period cannot lap itself, because the next
    /// wait does not begin until the previous turn has finished. A ticking scheduler would queue a
    /// second turn behind a first that was still running, and a loop over a long task would then
    /// spend the session's whole life in a backlog it could never clear.
    ///
    /// An `overdue` loop — one whose fire came due while the session was busy — arms at zero rather
    /// than waiting another full period, so being busy costs the fire's *punctuality* and not the
    /// fire.
    pub fn on_idle(&mut self) -> Action {
        let Some(l) = &mut self.loop_ else {
            return Action::Nothing;
        };
        if l.status != LoopStatus::Active || l.exhausted() {
            return Action::Nothing;
        }
        if l.overdue {
            l.overdue = false;
            return Action::Arm(Duration::ZERO);
        }
        Action::Arm(match l.cadence {
            Cadence::Every(period) => period,
            // **`MIN_DELAY`, not zero, when the agent has not chosen yet.** Zero was the obvious
            // reading — "fire now and let it pace itself from there" — and an independent review
            // caught what it actually does: nothing calls `set_dynamic_delay` yet, so every idle
            // would re-arm at zero and the loop would inject continuously, a hot loop of model
            // calls with no ceiling. The floor makes that unreachable even if dynamic mode is
            // somehow armed before its pacing mechanism exists (`loop_set` also refuses it).
            Cadence::Dynamic(delay) => delay.unwrap_or(MIN_DELAY),
        })
    }

    /// A timer elapsed. `busy` is whether the session is mid-turn *now*.
    ///
    /// A fire that lands mid-turn is **skipped, not queued** — see [`Self::on_idle`] — but it is
    /// remembered as `overdue` so the next idle does not also wait a full period.
    pub fn on_fire(&mut self, busy: bool, now: &str) -> Action {
        let Some(l) = &mut self.loop_ else {
            return Action::Nothing;
        };
        if l.status != LoopStatus::Active || l.exhausted() {
            return Action::Nothing;
        }
        if busy {
            l.overdue = true;
            return Action::Nothing;
        }
        l.fires += 1;
        l.last_fire_at = Some(now.to_string());
        let text = l.prompt.clone();
        Action::Inject {
            text,
            origin: ORIGIN_LOOP_FIRE,
        }
    }

    /// The fire's prompt actually reached the agent.
    ///
    /// **The exhaustion clear lives here and not in [`Self::on_fire`]**, which an independent review
    /// is the reason for. Clearing on the *attempt* meant a `maxFires: 1` loop whose send failed was
    /// `cleared` — terminal, unresumable — having accomplished nothing. Clearing only on success
    /// leaves a failed one `paused` instead, which a person can retry. The count still moves on the
    /// attempt, deliberately: the turn is in the transcript either way, and a fire nobody can see in
    /// the tally is worse than one that failed visibly.
    ///
    /// Cleared *after* the last fire rather than before it, so `maxFires: 1` fires once — reading it
    /// the other way makes a one-shot loop a no-op.
    pub fn note_fire_sent(&mut self) {
        if let Some(l) = &mut self.loop_ {
            if l.exhausted() {
                l.status = LoopStatus::Cleared;
            }
        }
    }

    /// The agent chose its own next delay (dynamic mode).
    pub fn set_dynamic_delay(&mut self, delay: Duration) {
        if let Some(l) = &mut self.loop_ {
            // An interval loop is left alone: the period is the user's, and letting the agent
            // re-pace it would mean `/loop 5m` quietly becoming whatever the model preferred.
            if matches!(l.cadence, Cadence::Dynamic(_)) {
                l.cadence = Cadence::Dynamic(Some(clamp(delay)));
            }
        }
    }

    /// A human asked to pause, resume or clear.
    ///
    /// Resume is **refused while the pause was not a person's** — a loop the daemon stopped because
    /// the session went `occupied` stays stopped until the session comes back, or the engine would
    /// inject turns into a conversation another process is executing.
    pub fn request_status(&mut self, want: LoopStatus) -> bool {
        let Some(l) = &mut self.loop_ else {
            return false;
        };
        match want {
            LoopStatus::Paused => {
                l.status = LoopStatus::Paused;
                l.pause_cause = Some(PauseCause::Requested);
                true
            }
            LoopStatus::Active => {
                if l.pause_cause == Some(PauseCause::LostSession) {
                    return false;
                }
                l.status = LoopStatus::Active;
                l.pause_cause = None;
                true
            }
            LoopStatus::Cleared => {
                l.status = LoopStatus::Cleared;
                l.pause_cause = None;
                true
            }
        }
    }

    /// The engine stopped owning this session — it went `occupied`, or the daemon just booted.
    ///
    /// Pauses rather than clears: the objective and the schedule are the operator's and are not the
    /// daemon's to discard. Returns whether anything moved, so a caller only publishes on a change.
    pub fn lost_session(&mut self) -> bool {
        let Some(l) = &mut self.loop_ else {
            return false;
        };
        if l.status != LoopStatus::Active {
            return false;
        }
        l.status = LoopStatus::Paused;
        l.pause_cause = Some(PauseCause::LostSession);
        // Dropped deliberately: a fire that came due while somebody else's process was driving is
        // not owed to us, and honouring it on regain would open with a turn nobody present asked for.
        l.overdue = false;
        true
    }

    /// The engine owns the session again. Does **not** resume: see [`Self::lost_session`].
    pub fn regained_session(&mut self) -> bool {
        let Some(l) = &mut self.loop_ else {
            return false;
        };
        if l.pause_cause != Some(PauseCause::LostSession) {
            return false;
        }
        // The cause is cleared so a human *may* now resume, but the status stays `paused` so nothing
        // runs unattended on the strength of a process going away.
        l.pause_cause = Some(PauseCause::Requested);
        true
    }
}

/// Read a `LoopSchedule` off a command into `(every, dynamic)`.
/// Read a `LoopSchedule` off a command, or `None` when it does not describe a cadence.
///
/// **Rejects a non-positive number rather than normalising it.** The first version took
/// `unsigned_abs`, which turns `everySeconds: -300` into a perfectly good five-minute loop and
/// `maxFires: -1` into a one-shot — an invalid command silently becoming a valid one, which an
/// independent review flagged. The schema says `.positive()`, but the generated Rust deliberately
/// carries shape and not constraints (`generated.rs`'s header), so nothing else on this path checks
/// it. Refusing is the honest answer: a caller that sent a negative period did not mean any period.
#[must_use]
pub fn read_schedule(schedule: &LoopSchedule) -> Option<Cadence> {
    match schedule {
        LoopSchedule::LoopScheduleInterval(LoopScheduleInterval { every_seconds, .. }) => Some(
            Cadence::Every(Duration::from_secs(positive(*every_seconds)?)),
        ),
        LoopSchedule::LoopScheduleDynamic(LoopScheduleDynamic { delay_seconds, .. }) => {
            match delay_seconds {
                None => Some(Cadence::Dynamic(None)),
                Some(seconds) => Some(Cadence::Dynamic(Some(Duration::from_secs(positive(
                    *seconds,
                )?)))),
            }
        }
    }
}

/// A count the protocol declares positive, or `None` when the wire disagreed with the schema.
#[must_use]
pub fn positive(value: i64) -> Option<u64> {
    u64::try_from(value).ok().filter(|n| *n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-09-01T12:00:00.000Z";

    fn interval(secs: u64) -> Loop {
        Loop::new(
            "check CI".into(),
            Cadence::Every(Duration::from_secs(secs)),
            None,
            None,
        )
    }

    #[test]
    fn an_idle_session_arms_the_period_and_a_fire_injects_the_prompt() {
        let mut a = Automation {
            loop_: Some(interval(300)),
        };
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(300)));
        assert_eq!(
            a.on_fire(false, NOW),
            Action::Inject {
                text: "check CI".into(),
                origin: ORIGIN_LOOP_FIRE
            }
        );
        assert_eq!(a.loop_.as_ref().unwrap().fires, 1);
    }

    /// The clamp is applied on the way *in*, so the stored value is the one that will be waited and
    /// an event cannot advertise a period the engine silently ignores.
    #[test]
    fn a_period_below_the_floor_is_clamped_once_at_construction() {
        let mut a = Automation {
            loop_: Some(interval(2)),
        };
        assert_eq!(a.loop_.as_ref().unwrap().cadence, Cadence::Every(MIN_DELAY));
        assert_eq!(a.on_idle(), Action::Arm(MIN_DELAY));

        let over = Automation {
            loop_: Some(interval(999_999)),
        };
        assert_eq!(
            over.loop_.as_ref().unwrap().cadence,
            Cadence::Every(MAX_DELAY)
        );
    }

    /// A fire during a turn is skipped rather than queued, or a loop over a slow task builds a
    /// backlog it can never clear.
    #[test]
    fn a_fire_that_lands_mid_turn_is_skipped_and_the_next_idle_fires_at_once() {
        let mut a = Automation {
            loop_: Some(interval(60)),
        };
        assert_eq!(a.on_fire(true, NOW), Action::Nothing);
        assert_eq!(
            a.loop_.as_ref().unwrap().fires,
            0,
            "a skipped fire is not a fire"
        );
        // Overdue: the next idle arms immediately rather than waiting another full period.
        assert_eq!(a.on_idle(), Action::Arm(Duration::ZERO));
        // …and the flag is consumed, so the period resumes afterwards.
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(60)));
    }

    /// `maxFires: 1` must fire exactly once. Clearing before the fire would make it fire never.
    #[test]
    fn a_one_shot_loop_fires_once_and_then_clears() {
        let mut a = Automation {
            loop_: Some(Loop::new(
                "once".into(),
                Cadence::Every(MIN_DELAY),
                Some(1),
                None,
            )),
        };
        assert!(matches!(a.on_fire(false, NOW), Action::Inject { .. }));
        // Still active until the send is known to have landed — see `note_fire_sent`.
        assert_eq!(a.loop_.as_ref().unwrap().status, LoopStatus::Active);
        a.note_fire_sent();
        assert_eq!(a.loop_.as_ref().unwrap().status, LoopStatus::Cleared);
        assert_eq!(a.on_fire(false, NOW), Action::Nothing, "exhausted");
        assert_eq!(a.on_idle(), Action::Nothing, "and it does not re-arm");
        assert_eq!(a.loop_.as_ref().unwrap().fires, 1);
    }

    /// **A one-shot whose send failed must not be `cleared`.**
    ///
    /// Found by an independent review. `cleared` is terminal and unresumable, so spending the last
    /// fire on an attempt that never reached the agent would end the loop for good over a transient
    /// failure. The caller pauses instead, which a person can retry.
    #[test]
    fn a_one_shot_whose_send_failed_stays_resumable() {
        let mut a = Automation {
            loop_: Some(Loop::new(
                "once".into(),
                Cadence::Every(MIN_DELAY),
                Some(1),
                None,
            )),
        };
        assert!(matches!(a.on_fire(false, NOW), Action::Inject { .. }));
        // No `note_fire_sent`: the send failed, so the caller pauses it.
        assert!(a.request_status(LoopStatus::Paused));
        assert_eq!(a.loop_.as_ref().unwrap().status, LoopStatus::Paused);
        assert_ne!(a.loop_.as_ref().unwrap().status, LoopStatus::Cleared);
        // The count still moved, because the turn is in the transcript either way.
        assert_eq!(a.loop_.as_ref().unwrap().fires, 1);
    }

    #[test]
    fn a_paused_loop_neither_arms_nor_fires() {
        let mut a = Automation {
            loop_: Some(interval(60)),
        };
        assert!(a.request_status(LoopStatus::Paused));
        assert_eq!(a.on_idle(), Action::Nothing);
        assert_eq!(a.on_fire(false, NOW), Action::Nothing);
        assert!(a.request_status(LoopStatus::Active));
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(60)));
    }

    /// The safety rule: while somebody else's process is driving the session, nothing this engine
    /// holds may run — and a human cannot override that by clicking resume.
    #[test]
    fn a_loop_paused_by_losing_the_session_cannot_be_resumed_by_a_human() {
        let mut a = Automation {
            loop_: Some(interval(60)),
        };
        assert!(a.lost_session());
        assert_eq!(a.loop_.as_ref().unwrap().status, LoopStatus::Paused);
        assert!(
            !a.request_status(LoopStatus::Active),
            "refused while the session is not ours"
        );
        assert_eq!(a.on_idle(), Action::Nothing);

        // Getting the session back makes it resumable, but does **not** resume it: nothing runs
        // unattended because a foreign process happened to exit.
        assert!(a.regained_session());
        assert_eq!(a.loop_.as_ref().unwrap().status, LoopStatus::Paused);
        assert_eq!(a.on_idle(), Action::Nothing);
        assert!(a.request_status(LoopStatus::Active), "now a person may");
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(60)));
    }

    /// A fire owed from before the session was taken away is not owed afterwards.
    #[test]
    fn losing_the_session_forgets_an_overdue_fire() {
        let mut a = Automation {
            loop_: Some(interval(60)),
        };
        assert_eq!(a.on_fire(true, NOW), Action::Nothing);
        assert!(a.loop_.as_ref().unwrap().overdue);
        a.lost_session();
        a.regained_session();
        a.request_status(LoopStatus::Active);
        assert_eq!(
            a.on_idle(),
            Action::Arm(Duration::from_secs(60)),
            "a fire owed to a session we did not own is not owed now"
        );
    }

    /// **Dynamic mode with no delay yet arms at the floor, never at zero.**
    ///
    /// This asserted `Arm(ZERO)` until an independent review pointed out what that does: nothing
    /// calls `set_dynamic_delay` yet, so every idle re-armed at zero and the loop injected turns
    /// continuously — an unbounded spend with no ceiling. The floor makes the hot loop
    /// unrepresentable; `loop_set` refuses the mode outright as the other half of the fix.
    #[test]
    fn dynamic_mode_with_no_delay_arms_at_the_floor_rather_than_spinning() {
        let mut a = Automation {
            loop_: Some(Loop::new("poll".into(), Cadence::Dynamic(None), None, None)),
        };
        assert_eq!(a.on_idle(), Action::Arm(MIN_DELAY));
        assert_ne!(
            a.on_idle(),
            Action::Arm(Duration::ZERO),
            "zero here is a hot loop"
        );
        a.set_dynamic_delay(Duration::from_secs(270));
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(270)));
        // Clamped like any other delay, so an agent asking for two seconds does not get it.
        a.set_dynamic_delay(Duration::from_secs(2));
        assert_eq!(a.on_idle(), Action::Arm(MIN_DELAY));
    }

    /// An interval loop must not be re-paced by an agent: the period is the user's.
    #[test]
    fn an_agent_cannot_repace_an_interval_loop() {
        let mut a = Automation {
            loop_: Some(interval(300)),
        };
        a.set_dynamic_delay(Duration::from_secs(60));
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(300)));
    }

    #[test]
    fn a_cleared_loop_is_inert_and_setting_a_new_one_replaces_it() {
        let mut a = Automation {
            loop_: Some(interval(60)),
        };
        assert!(a.request_status(LoopStatus::Cleared));
        assert_eq!(a.on_idle(), Action::Nothing);
        a.set_loop(interval(120));
        assert_eq!(a.on_idle(), Action::Arm(Duration::from_secs(120)));
        assert_eq!(
            a.loop_.as_ref().unwrap().fires,
            0,
            "a replacement starts its own count"
        );
    }

    /// A negative on the wire is refused, not made positive. The schema says these are positive and
    /// the generated Rust carries shape only, so this is the only place it is checked.
    #[test]
    fn a_non_positive_number_is_refused_rather_than_normalised() {
        assert_eq!(positive(300), Some(300));
        assert_eq!(positive(1), Some(1));
        assert_eq!(positive(0), None, "zero is not a period");
        assert_eq!(positive(-300), None, "and -300 is not five minutes");
        assert_eq!(positive(-1), None);

        let bad = LoopSchedule::LoopScheduleInterval(LoopScheduleInterval {
            mode: "interval".into(),
            every_seconds: -300,
        });
        assert!(
            read_schedule(&bad).is_none(),
            "a negative period describes no cadence"
        );

        let good = LoopSchedule::LoopScheduleInterval(LoopScheduleInterval {
            mode: "interval".into(),
            every_seconds: 300,
        });
        assert_eq!(
            read_schedule(&good),
            Some(Cadence::Every(Duration::from_secs(300)))
        );
    }

    #[test]
    fn no_loop_means_no_action_and_no_panic() {
        let mut a = Automation::default();
        assert_eq!(a.on_idle(), Action::Nothing);
        assert_eq!(a.on_fire(false, NOW), Action::Nothing);
        assert!(!a.lost_session());
        assert!(!a.regained_session());
        assert!(!a.request_status(LoopStatus::Active));
    }

    /// The event carries the whole state every time, because a `loop` event is a replacement.
    #[test]
    fn the_event_data_states_the_whole_loop() {
        let mut a = Automation {
            loop_: Some(Loop::new(
                "check CI".into(),
                Cadence::Every(Duration::from_secs(300)),
                Some(10),
                Some("alice".into()),
            )),
        };
        a.on_fire(false, NOW);
        let data = a
            .loop_
            .as_ref()
            .unwrap()
            .to_event_data(Some("2026-09-01T12:05:00.000Z"));
        assert_eq!(data["status"], "active");
        assert_eq!(data["source"], "cadre");
        assert_eq!(data["schedule"]["mode"], "interval");
        assert_eq!(data["schedule"]["everySeconds"], 300);
        assert_eq!(data["prompt"], "check CI");
        assert_eq!(data["fires"], 1);
        assert_eq!(data["maxFires"], 10);
        assert_eq!(data["setBy"], "alice");
        assert_eq!(data["nextFireAt"], "2026-09-01T12:05:00.000Z");
        assert_eq!(
            data["lastFireAt"], NOW,
            "the caller's clock, stored on the fire"
        );
    }
}
