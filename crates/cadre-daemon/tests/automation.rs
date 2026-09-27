//! The loop engine, wired: from `session.loop.set` to a turn the agent actually receives.
//!
//! `crate::automation`'s own tests cover every *decision* the engine makes, with no daemon in sight.
//! What is left — and what only a test at this level can catch — is whether the daemon acts on those
//! decisions: whether a timer is armed at all, whether the fire reaches the agent, whether the
//! `user_message` carries its `origin`, and whether the safety rules survive contact with real
//! session state.
//!
//! Every timer is [`ManualTimers`], so a five-minute period is one `fire()` rather than a sleep.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions, ManualTimers};
use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
use cadre_protocol::generated::{
    ClientCommand, EventKind, LoopSchedule, LoopScheduleInterval, LoopStatusRequest, SessionEvent,
    SessionLoopSet, SessionLoopSetStatus,
};
use common::{ctx, quiet_ctx, spawn_command, Sink};

struct Fixture {
    manager: SessionManager,
    out: Sink,
    timers: Arc<ManualTimers>,
}

async fn fixture() -> Fixture {
    // `keep_open` so the session stays `alive`: a closed stream would end it, and an ended session
    // is one the engine deliberately refuses to fire into.
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let timers = ManualTimers::new();
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| "2026-09-01T00:00:00.000Z".to_string());
    deps.timers = timers.clone();
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    manager
        .handle(spawn_command(), &quiet_ctx("c-a", Some(("u-a", "Alice"))))
        .await;
    settle().await;
    Fixture {
        manager,
        out,
        timers,
    }
}

async fn settle() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
}

fn set_loop(prompt: &str, every_seconds: i64, max_fires: Option<i64>) -> ClientCommand {
    ClientCommand::SessionLoopSet(SessionLoopSet {
        r#type: SessionLoopSet::TYPE.to_string(),
        session_id: "s-1".to_string(),
        prompt: prompt.to_string(),
        schedule: LoopSchedule::LoopScheduleInterval(LoopScheduleInterval {
            mode: LoopScheduleInterval::MODE.to_string(),
            every_seconds,
        }),
        max_fires,
        request_id: None,
    })
}

fn set_status(status: LoopStatusRequest) -> ClientCommand {
    ClientCommand::SessionLoopSetStatus(SessionLoopSetStatus {
        r#type: SessionLoopSetStatus::TYPE.to_string(),
        session_id: "s-1".to_string(),
        status,
        request_id: None,
    })
}

fn loops(out: &Sink) -> Vec<SessionEvent> {
    out.session_events(EventKind::Loop)
}

/// Turns the *engine* caused, as distinct from turns a person sent: `origin` is the whole test.
fn injected_turns(out: &Sink) -> Vec<SessionEvent> {
    out.session_events(EventKind::UserMessage)
        .into_iter()
        .filter(|e| {
            e.event
                .data
                .as_ref()
                .and_then(|d| d.get("origin"))
                .is_some_and(|o| o == "loop_fire")
        })
        .collect()
}

/// The path end to end: set a loop, fire the timer, and the agent receives the prompt.
#[tokio::test]
async fn a_loop_fires_and_the_prompt_reaches_the_agent_as_an_attributed_turn() {
    let f = fixture().await;
    f.manager
        .handle(
            set_loop("check CI", 300, None),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;

    // Armed on `set`, not only on the next turn end — a loop set on an already-idle session would
    // otherwise wait for a turn that is never going to start.
    assert!(
        f.timers.armed() >= 1,
        "setting a loop on an idle session arms it"
    );
    let published = loops(&f.out);
    assert!(!published.is_empty(), "a `loop` event is published on set");
    let data = published.last().unwrap().event.data.clone().unwrap();
    assert_eq!(data["status"], "active");
    assert_eq!(data["source"], "cadre");
    assert_eq!(data["schedule"]["everySeconds"], 300);
    assert_eq!(data["prompt"], "check CI");
    assert_eq!(data["fires"], 0);
    assert_eq!(
        data["setBy"], "u-a",
        "who armed it, so a second viewer can see"
    );
    assert!(
        data.get("nextFireAt").is_some(),
        "an armed fire states when"
    );

    f.timers.fire();
    settle().await;

    let turns = injected_turns(&f.out);
    assert_eq!(turns.len(), 1, "one fire, one turn");
    let turn = turns[0].event.data.clone().unwrap();
    assert_eq!(turn["text"], "check CI");
    assert_eq!(turn["origin"], "loop_fire");
    // Not attributed to the person who armed it: they wrote the prompt once, and the engine is what
    // sent it. `setBy` on the `loop` event is where their name belongs.
    assert_eq!(turn["userId"], "cadre-automation");
    assert_ne!(turn["userId"], "u-a");

    let after = loops(&f.out).last().unwrap().event.data.clone().unwrap();
    assert_eq!(after["fires"], 1, "the fire count moved");
    assert!(after.get("lastFireAt").is_some());
}

/// A real `user_message` and not a `status` aside, because that is what opens a transcript round.
///
/// `splitRounds` starts a round on a user message and `agentBoard` clears its sub-agent rows on one.
/// A vendor loop sends neither — measured — so every firing piles into one unbounded headerless
/// round. This asserts CADRE's own loop does not have that defect.
#[tokio::test]
async fn a_fire_is_a_user_message_so_it_opens_a_round() {
    let f = fixture().await;
    f.manager
        .handle(
            set_loop("poll", 60, None),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    f.timers.fire();
    settle().await;

    let all = f.out.session_events(EventKind::UserMessage);
    assert_eq!(
        all.len(),
        1,
        "the fire is in the user-message stream, where rounds are counted"
    );
    assert_eq!(all[0].event.kind, EventKind::UserMessage);
}

/// `maxFires: 1` fires exactly once, then clears — and the clear is published.
#[tokio::test]
async fn a_one_shot_loop_fires_once_and_publishes_its_own_end() {
    let f = fixture().await;
    f.manager
        .handle(
            set_loop("once", 60, Some(1)),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    f.timers.fire();
    settle().await;

    assert_eq!(injected_turns(&f.out).len(), 1);
    let last = loops(&f.out).last().unwrap().event.data.clone().unwrap();
    assert_eq!(last["status"], "cleared");
    assert_eq!(last["fires"], 1);

    // And nothing re-arms: a second fire would be a turn nobody is owed.
    f.timers.fire();
    settle().await;
    assert_eq!(
        injected_turns(&f.out).len(),
        1,
        "a cleared loop does not fire again"
    );
}

#[tokio::test]
async fn pausing_stops_the_fires_and_resuming_starts_them_again() {
    let f = fixture().await;
    let ctx = quiet_ctx("c-a", Some(("u-a", "Alice")));
    f.manager.handle(set_loop("poll", 60, None), &ctx).await;
    settle().await;
    f.manager
        .handle(set_status(LoopStatusRequest::Paused), &ctx)
        .await;
    settle().await;

    assert_eq!(
        loops(&f.out).last().unwrap().event.data.clone().unwrap()["status"],
        "paused"
    );
    f.timers.fire();
    settle().await;
    assert!(
        injected_turns(&f.out).is_empty(),
        "a paused loop does not fire"
    );

    f.manager
        .handle(set_status(LoopStatusRequest::Active), &ctx)
        .await;
    settle().await;
    f.timers.fire();
    settle().await;
    assert_eq!(injected_turns(&f.out).len(), 1, "resuming arms it again");
}

#[tokio::test]
async fn clearing_stops_it_permanently() {
    let f = fixture().await;
    let ctx = quiet_ctx("c-a", Some(("u-a", "Alice")));
    f.manager.handle(set_loop("poll", 60, None), &ctx).await;
    settle().await;
    f.manager
        .handle(set_status(LoopStatusRequest::Cleared), &ctx)
        .await;
    settle().await;
    assert_eq!(
        loops(&f.out).last().unwrap().event.data.clone().unwrap()["status"],
        "cleared"
    );
    f.timers.fire();
    settle().await;
    assert!(injected_turns(&f.out).is_empty());
}

/// Setting a second loop replaces the first, rather than running both.
#[tokio::test]
async fn a_second_loop_replaces_the_first() {
    let f = fixture().await;
    let ctx = quiet_ctx("c-a", Some(("u-a", "Alice")));
    f.manager.handle(set_loop("first", 60, None), &ctx).await;
    settle().await;
    f.manager.handle(set_loop("second", 120, None), &ctx).await;
    settle().await;

    let data = loops(&f.out).last().unwrap().event.data.clone().unwrap();
    assert_eq!(data["prompt"], "second");
    assert_eq!(data["schedule"]["everySeconds"], 120);
    assert_eq!(data["fires"], 0, "a replacement starts its own count");

    f.timers.fire();
    settle().await;
    let turns = injected_turns(&f.out);
    assert_eq!(turns.len(), 1, "one loop, not two");
    assert_eq!(turns[0].event.data.clone().unwrap()["text"], "second");
}

/// A period below the floor is clamped, and the *published* value is the clamped one — so a client
/// never shows a cadence the engine will not honour.
#[tokio::test]
async fn a_period_below_the_floor_is_published_clamped() {
    let f = fixture().await;
    f.manager
        .handle(
            set_loop("hot", 2, None),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    let data = loops(&f.out).last().unwrap().event.data.clone().unwrap();
    assert_eq!(
        data["schedule"]["everySeconds"], 60,
        "clamped on the way in, once"
    );
}

/// An observer may not arm a loop. The daemon refuses, not the UI — the same gate every write uses.
#[tokio::test]
async fn an_observer_cannot_set_a_loop() {
    let f = fixture().await;
    let owner = quiet_ctx("c-a", Some(("u-a", "Alice")));
    f.manager
        .handle(
            ClientCommand::RoleGrant(cadre_protocol::generated::RoleGrant {
                r#type: cadre_protocol::generated::RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-b".to_string(),
                role: cadre_protocol::generated::Role::Observer,
            }),
            &owner,
        )
        .await;
    settle().await;

    f.manager
        .handle(
            set_loop("sneaky", 60, None),
            &quiet_ctx("c-b", Some(("u-b", "Bob"))),
        )
        .await;
    settle().await;

    assert!(loops(&f.out).is_empty(), "no loop was armed");
    f.timers.fire();
    settle().await;
    assert!(injected_turns(&f.out).is_empty());
}

/// **A period the schema forbids is refused, not normalised.**
///
/// From an independent review: the first version took `unsigned_abs`, so `everySeconds: -300` armed a
/// perfectly good five-minute loop. The generated Rust carries shape and not constraints, so nothing
/// upstream of the daemon rejects it.
#[tokio::test]
async fn a_negative_period_is_refused() {
    let f = fixture().await;
    // `ctx` and not `quiet_ctx`: a refusal is answered to the *connection*, so a context that
    // drops its replies would make this assert on an empty sink and pass for the wrong reason.
    f.manager
        .handle(
            set_loop("backwards", -300, None),
            &ctx("c-a", Some(("u-a", "Alice")), &f.out),
        )
        .await;
    settle().await;
    assert!(loops(&f.out).is_empty(), "no loop was armed");
    assert!(
        f.out.error_text().contains("positive"),
        "and the refusal says why: {}",
        f.out.error_text()
    );
}

#[tokio::test]
async fn a_non_positive_fire_limit_is_refused() {
    let f = fixture().await;
    f.manager
        .handle(
            set_loop("bad limit", 60, Some(0)),
            &quiet_ctx("c-a", Some(("u-a", "Alice"))),
        )
        .await;
    settle().await;
    assert!(loops(&f.out).is_empty());
}

/// **A self-paced loop is refused while its pacing mechanism does not exist.**
///
/// The other half of the review's dynamic-mode finding. Accepting one would arm a loop that can only
/// fire at the floor for ever, which is an interval loop wearing a misleading name. The protocol keeps
/// the mode so the follow-up need not re-shape the schedule.
#[tokio::test]
async fn a_self_paced_loop_is_refused_for_now_and_says_so() {
    let f = fixture().await;
    f.manager
        .handle(
            ClientCommand::SessionLoopSet(SessionLoopSet {
                r#type: SessionLoopSet::TYPE.to_string(),
                session_id: "s-1".to_string(),
                prompt: "pace yourself".to_string(),
                schedule: LoopSchedule::LoopScheduleDynamic(
                    cadre_protocol::generated::LoopScheduleDynamic {
                        mode: "dynamic".to_string(),
                        delay_seconds: None,
                    },
                ),
                max_fires: None,
                request_id: None,
            }),
            &ctx("c-a", Some(("u-a", "Alice")), &f.out),
        )
        .await;
    settle().await;
    assert!(loops(&f.out).is_empty(), "nothing armed");
    assert!(
        f.out.error_text().contains("not supported yet"),
        "the refusal names the reason: {}",
        f.out.error_text()
    );
    // And nothing fires, which is the property that matters: a dynamic loop armed at zero would
    // inject continuously.
    f.timers.fire();
    settle().await;
    assert!(injected_turns(&f.out).is_empty());
}

/// **A fire from a superseded arming is dropped.**
///
/// From an independent review. A timer callback *spawns* the work, so `Cancel` cannot stop one whose
/// callback already ran — the task is queued. Without a generation check, a replacement landing in
/// that window would be fired immediately by the stale task, on a cadence nobody chose.
///
/// The manual timer driver reproduces exactly that: `fire()` runs the callback (queuing the task),
/// and the replacement lands before the queued task takes the lock.
#[tokio::test]
async fn a_fire_from_a_superseded_arming_is_dropped() {
    let f = fixture().await;
    let ctx = quiet_ctx("c-a", Some(("u-a", "Alice")));
    f.manager.handle(set_loop("first", 60, None), &ctx).await;
    settle().await;

    // The callback runs and queues `fire_loop` with the generation it was armed under. No `settle`,
    // so the spawned task has not run yet.
    f.timers.fire();
    // The replacement bumps the generation while that task is still queued.
    f.manager.handle(set_loop("second", 60, None), &ctx).await;
    settle().await;

    let turns = injected_turns(&f.out);
    assert!(
        turns.is_empty(),
        "the stale fire must not inject the replacement's prompt: {:?}",
        turns
            .iter()
            .map(|t| t.event.data.clone())
            .collect::<Vec<_>>()
    );
    // The replacement's own timer still works, so nothing was broken by dropping the stale one.
    f.timers.fire();
    settle().await;
    let turns = injected_turns(&f.out);
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].event.data.clone().unwrap()["text"], "second");
}

/// An unknown session is refused rather than silently creating automation for an id nothing holds.
#[tokio::test]
async fn an_unknown_session_is_refused() {
    let f = fixture().await;
    let mut command = set_loop("nowhere", 60, None);
    if let ClientCommand::SessionLoopSet(cmd) = &mut command {
        cmd.session_id = "s-nope".to_string();
    }
    f.manager
        .handle(command, &quiet_ctx("c-a", Some(("u-a", "Alice"))))
        .await;
    settle().await;
    assert!(loops(&f.out).is_empty());
}
