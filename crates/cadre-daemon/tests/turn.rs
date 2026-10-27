//! `manager.turn.test.ts` — the writer lease.
//!
//! The turn token is the precondition for writing to a PTY (§7.2 R3), so who may *take* it is a
//! write gate rather than a cosmetic one: an observer or a mirror viewer holding it blocks everyone
//! entitled to write, and no later check re-examines whether they should have had it.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::FixedProbe;
use cadre_protocol::generated::SessionStatus;
use cadre_protocol::generated::{
    ClientCommand, Role, RoleGrant, SessionOccupant, SessionOccupantKind, SessionTakeover,
    TurnAcquire, TurnRelease, Vendor,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink, T};

const OWNER: (&str, &str) = ("u-owner", "Owner");

async fn managed(options: HarnessOptions) -> Harness {
    let h = Harness::build(options);
    // Spawned by an identified connection so the session has a real owner to grant roles with.
    h.spawn(&quiet_ctx("c-owner", Some(OWNER))).await;
    h.out.clear();
    h
}

fn acquire(session_id: &str) -> ClientCommand {
    ClientCommand::TurnAcquire(TurnAcquire {
        r#type: TurnAcquire::TYPE.to_string(),
        session_id: session_id.to_string(),
    })
}

fn release(session_id: &str) -> ClientCommand {
    ClientCommand::TurnRelease(TurnRelease {
        r#type: TurnRelease::TYPE.to_string(),
        session_id: session_id.to_string(),
    })
}

fn takeover(session_id: &str, user_id: &str, force: bool) -> ClientCommand {
    ClientCommand::SessionTakeover(SessionTakeover {
        r#type: SessionTakeover::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: user_id.to_string(),
        client_msg_id: "m".to_string(),
        force,
        kill: false,
    })
}

fn grant(session_id: &str, user_id: &str, role: Role) -> ClientCommand {
    ClientCommand::RoleGrant(RoleGrant {
        r#type: RoleGrant::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: user_id.to_string(),
        role,
    })
}

#[tokio::test]
async fn emits_a_holder_on_acquire_of_a_free_session() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let holder = h.out.turns().last().and_then(|t| t.holder.clone());
    assert_eq!(holder.map(|v| v.user_id), Some("u-1".to_string()));
}

#[tokio::test]
async fn does_not_steal_a_different_users_acquire_re_emits_the_current_holder() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    let holder = h.out.turns().last().and_then(|t| t.holder.clone()).unwrap();
    assert_eq!(holder.name, "Alice");
}

#[tokio::test]
async fn clears_the_holder_on_release_by_the_holder() {
    let h = managed(HarnessOptions::default()).await;
    let alice = quiet_ctx("c-1", Some(("u-1", "Alice")));
    h.manager.handle(acquire("s-1"), &alice).await;
    h.manager.handle(release("s-1"), &alice).await;
    assert!(h.out.turns().last().unwrap().holder.is_none());
}

#[tokio::test]
async fn ignores_release_by_a_non_holder() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let before = h.out.turns().len();
    h.manager
        .handle(release("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    assert_eq!(
        h.out.turns().len(),
        before,
        "a non-holder's release says nothing"
    );
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Alice"
    );
}

#[tokio::test]
async fn auto_releases_when_the_idle_lease_fires() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    assert!(h.out.turns().last().unwrap().holder.is_some());
    h.timers.fire();
    assert!(h.out.turns().last().unwrap().holder.is_none());
}

#[tokio::test]
async fn releases_the_turn_when_the_holding_connection_disconnects() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    h.manager.on_disconnect("c-1");
    assert!(h.out.turns().last().unwrap().holder.is_none());
}

#[tokio::test]
async fn replays_the_current_turn_to_a_connection_attaching_to_a_held_session() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let replies = Sink::new();
    let bob = ctx("c-2", Some(("u-2", "Bob")), &replies);
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &bob,
        )
        .await;
    // Ephemeral, not in the replay buffer: without this a joining client renders "Keyboard free"
    // until the next turn change.
    let holder = replies
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .unwrap();
    assert_eq!(holder.name, "Alice");
}

#[tokio::test]
async fn does_not_replay_a_turn_to_a_connection_attaching_to_a_free_session() {
    let h = managed(HarnessOptions::default()).await;
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(replies.turns().is_empty());
}

#[tokio::test]
async fn derives_expires_at_from_the_injected_clock_not_the_wall_clock() {
    let h = managed(HarnessOptions {
        now: Arc::new(|| "2026-01-01T00:00:00.000Z".to_string()),
        turn_timeout_ms: 60_000,
        ..HarnessOptions::default()
    })
    .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    assert_eq!(
        h.out.turns().last().unwrap().expires_at.as_deref(),
        Some("2026-01-01T00:01:00.000Z")
    );
}

// -------------------------------------------------------------------- gates

#[tokio::test]
async fn refuses_an_observers_acquire_and_leaves_the_keyboard_free() {
    let h = managed(HarnessOptions::default()).await;
    // The spawner is owner, so it can downgrade Bob.
    h.manager
        .handle(
            grant("s-1", "u-2", Role::Observer),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;
    let replies = Sink::new();
    h.manager
        .handle(acquire("s-1"), &ctx("c-2", Some(("u-2", "Bob")), &replies))
        .await;
    assert!(replies
        .errors()
        .contains(&"observer role is read-only".to_string()));
    assert!(h
        .out
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .is_none());
}

#[tokio::test]
async fn still_lets_a_collaborator_acquire() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Bob"
    );
}

/// A downgrade applies **live**: the role is read at the moment of the write, never cached on the
/// connection. A viewer who acquired as a collaborator and was then downgraded must not keep the
/// keyboard by having been early.
#[tokio::test]
async fn a_downgrade_after_an_acquire_refuses_the_next_one() {
    let h = managed(HarnessOptions::default()).await;
    let bob = quiet_ctx("c-2", Some(("u-2", "Bob")));
    h.manager.handle(acquire("s-1"), &bob).await;
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Bob"
    );
    h.manager
        .handle(
            grant("s-1", "u-2", Role::Observer),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;
    let replies = Sink::new();
    h.manager
        .handle(acquire("s-1"), &ctx("c-2", Some(("u-2", "Bob")), &replies))
        .await;
    assert!(replies
        .errors()
        .contains(&"observer role is read-only".to_string()));
}

fn occupied_probe() -> Arc<FixedProbe> {
    FixedProbe::reporting(Some(SessionOccupant {
        kind: SessionOccupantKind::Process,
        process_name: None,
        pid: Some(4821),
        cwd: Some("/x".to_string()),
        detail: None,
        proc_start: None,
    }))
}

async fn occupied(deferred: bool) -> Harness {
    occupied_with_probe(deferred).await.0
}

/// A discovered conversation with a process **positively found** running it, i.e. `occupied`.
///
/// The probe is not optional decoration: with no probe the daemon sees no signal and the
/// conversation reads `dead`, which is writable. Read-only is a consequence of `occupied`.
///
/// The probe is handed back as well as installed, because for a take-over the interesting assertion
/// is not only the refusal but that **nothing was asked to stop** — the refusal is worth little if
/// the external process died on the way to it.
async fn occupied_with_probe(deferred: bool) -> (Harness, Arc<FixedProbe>) {
    let probe = occupied_probe();
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    let adapter = h.adapter.clone();
    if deferred {
        h.manager.register_deferred_mirror(
            "mirror-1",
            "local",
            Vendor::Claude,
            "/x",
            Arc::new(move |_offset| {
                let adapter = adapter.clone();
                Box::pin(async move {
                    use cadre_daemon::AgentAdapter;
                    adapter.start(cadre_daemon::SpawnOptions::default()).await
                })
            }),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );
    } else {
        use cadre_daemon::AgentAdapter;
        let started = adapter
            .start(cadre_daemon::SpawnOptions::default())
            .await
            .unwrap();
        h.manager.adopt(
            "mirror-1",
            "local",
            Vendor::Claude,
            "/x",
            started,
            None,
            None,
        );
    }
    h.out.clear();
    (h, probe)
}

#[tokio::test]
async fn refuses_an_acquire_while_another_process_is_running_the_conversation() {
    let h = occupied(false).await;
    let replies = Sink::new();
    h.manager
        .handle(
            acquire("mirror-1"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(
        replies.error_text().contains("pid 4821"),
        "got: {}",
        replies.error_text()
    );
    assert!(h.out.turns().is_empty());
}

/// A deferred tailer has a summary but no session, so a check that only asked "is there a session"
/// would fall through this case with no refusal at all.
#[tokio::test]
async fn refuses_an_acquire_on_an_occupied_conversation_that_was_never_materialised() {
    let h = occupied(true).await;
    let replies = Sink::new();
    h.manager
        .handle(
            acquire("mirror-1"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(
        replies.error_text().contains("pid 4821"),
        "got: {}",
        replies.error_text()
    );
}

// --------------------------------------------------------- take-over (§5a)

#[tokio::test]
async fn refuses_to_take_an_unexpired_lease_without_force_and_names_the_holder() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("s-1", "u-2", false),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    // Named, so a client can ask about a *person* rather than about a session id.
    assert!(
        replies.error_text().contains("Alice"),
        "got: {}",
        replies.error_text()
    );
    assert!(replies.error_text().contains("interrupt them mid-message"));
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Alice",
        "nothing moved"
    );
}

/// When it does happen, the person who lost it is **told**, at the moment it happens. A holder name
/// quietly changing in a status line is not being told — it is the multi-human shape of a focus
/// steal.
#[tokio::test]
async fn takes_a_forced_lease_and_says_whose_it_was() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    h.out.clear();
    h.manager
        .handle(
            takeover("s-1", "u-2", true),
            &quiet_ctx("c-2", Some(("u-2", "Bob"))),
        )
        .await;
    let turn = h.out.turns().last().cloned().unwrap();
    assert_eq!(turn.holder.unwrap().name, "Bob");
    assert_eq!(turn.taken_from.unwrap().name, "Alice");
}

#[tokio::test]
async fn needs_no_force_once_the_lease_has_expired() {
    // A lease that expired the instant it was armed: by the time take-over runs, nobody is
    // mid-sentence. `turn_timeout_ms: 0` makes `expiresAt == now`, and the rule is `<=`.
    let h = managed(HarnessOptions {
        turn_timeout_ms: 0,
        ..HarnessOptions::default()
    })
    .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    h.out.clear();
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("s-1", "u-2", false),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "an expired lease needs no force"
    );
    let turn = h.out.turns().first().cloned().unwrap();
    assert_eq!(turn.holder.unwrap().name, "Bob");
    // Still *attributed*, because the entry was still there to take. `takenFrom` says whose lease
    // this was, not whether the loser was mid-sentence; the expiry decides whether `force` was
    // needed. The TypeScript's own test reaches the un-attributed case a different way — its lease
    // had already auto-released — which the next test covers with the timer this harness controls.
    assert_eq!(turn.taken_from.unwrap().name, "Alice");
}

/// Once the idle timer has actually fired there is no lease left, so take-over takes nothing from
/// anybody and says so.
#[tokio::test]
async fn a_lease_that_auto_released_is_taken_from_nobody() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    h.timers.fire();
    h.out.clear();
    h.manager
        .handle(
            takeover("s-1", "u-2", false),
            &quiet_ctx("c-2", Some(("u-2", "Bob"))),
        )
        .await;
    let turn = h.out.turns().first().cloned().unwrap();
    assert_eq!(turn.holder.unwrap().name, "Bob");
    assert!(turn.taken_from.is_none(), "nothing was taken from anybody");
}

#[tokio::test]
async fn take_over_of_a_live_session_is_refused_for_an_observer() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(
            grant("s-1", "u-2", Role::Observer),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("s-1", "u-2", true),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    assert!(replies
        .errors()
        .contains(&"observer role is read-only".to_string()));
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Alice",
        "force must not let an observer past the role gate"
    );
}

/// **Issue #251, and the reason it is a client defect rather than a hole here.** The pane offered an
/// observer "Take over (stops that process)" with no role check, so the first question was whether
/// this side accepts it. It does not — and this is the route that had no test.
///
/// The `alive` route above covers the lease, which costs an interruption. **This one ends a process**
/// outside CADRE: `stop_occupant` asks it to stop and waits. `refuse_observer` runs before the
/// `alive`/`dead`/`occupied` routing in `takeover`, so one gate covers all three, and the assertion
/// that matters is the probe's — an error reply while the process was killed anyway would satisfy a
/// test that only read `errors()`.
#[tokio::test]
async fn take_over_of_an_occupied_conversation_is_refused_for_an_observer() {
    let (h, probe) = occupied_with_probe(false).await;
    h.manager.set_default_role("u-2", Role::Observer);
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("mirror-1", "u-2", true),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;

    assert!(
        replies
            .errors()
            .contains(&"observer role is read-only".to_string()),
        "got: {:?}",
        replies.errors()
    );
    assert!(
        probe.stopped().is_empty(),
        "an observer's take-over stopped pid 4821: {:?}",
        probe.stopped()
    );
}

/// **An observer by revocation is the same observer** at this gate, which is not free: `effective_role`
/// reaches `Observer` two different ways. A machine-level share says so directly; a *withdrawn* share
/// stores `None`, which short-circuits both lookups and answers `Observer` because the
/// `collaborator` fallback would otherwise promote the person whose access was just taken away
/// (issue #103, and issue #148's S1). Nothing tested that second path through take-over, and it is
/// the one where a wrong answer hands a stranger the power to end somebody's process.
#[tokio::test]
async fn take_over_of_an_occupied_conversation_is_refused_after_a_revocation() {
    let (h, probe) = occupied_with_probe(false).await;
    h.manager.set_default_role("u-2", Role::Observer);
    h.manager.revoke_default_role("u-2");
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("mirror-1", "u-2", true),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;

    assert!(
        replies
            .errors()
            .contains(&"observer role is read-only".to_string()),
        "a revoked share fell through to the collaborator default: {:?}",
        replies.errors()
    );
    assert!(
        probe.stopped().is_empty(),
        "a revoked user's take-over stopped pid 4821"
    );
}

/// **Issue #148's S4: take-over role-checks the person it records, not a different one.**
///
/// The role check read `identity_of(ctx, None)` while `take_lease` read
/// `identity_of(ctx, Some(command.userId))`. On a connection that never sent `client.hello` those are
/// two people: the caller is authorised as `anon-<conn>` — which falls through to the `collaborator`
/// default and passes — and the lease is then recorded under whatever `userId` they put in the
/// payload. So an observer's take-over succeeded as long as the connection stayed anonymous, and the
/// keyboard was recorded against a name nobody checked. Harmless over the relay, which stamps
/// `ctx.identity` over both; wrong on a local socket.
#[tokio::test]
async fn an_anonymous_take_over_is_role_checked_as_the_user_it_claims_to_be() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(
            grant("s-1", "u-2", Role::Observer),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;

    let replies = Sink::new();
    // No `client.hello`, so `ctx.identity` is absent and only the command's own `userId` names
    // anybody — the same field `take_lease` would have written into the lease.
    h.manager
        .handle(takeover("s-1", "u-2", true), &ctx("c-2", None, &replies))
        .await;

    assert!(
        replies
            .errors()
            .contains(&"observer role is read-only".to_string()),
        "got: {:?}",
        replies.errors()
    );
    assert_eq!(
        h.out.turns().last().unwrap().holder.as_ref().unwrap().name,
        "Alice",
        "an observer took the keyboard by not saying who they were"
    );
}

/// The other half of S4: the asserted id is still *honoured*, so the fix is a consistency fix rather
/// than a refusal of every anonymous take-over.
#[tokio::test]
async fn an_anonymous_take_over_still_records_the_user_it_claims_to_be() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;

    let replies = Sink::new();
    h.manager
        .handle(takeover("s-1", "u-2", true), &ctx("c-2", None, &replies))
        .await;

    assert_eq!(replies.errors(), Vec::<String>::new());
    let turn = h.out.turns().last().cloned().unwrap();
    assert_eq!(turn.holder.unwrap().user_id, "u-2");
    assert_eq!(turn.taken_from.unwrap().user_id, "u-1");
}

#[tokio::test]
async fn an_unheld_lease_is_simply_armed_rather_than_taken() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(
            takeover("s-1", "u-2", false),
            &quiet_ctx("c-2", Some(("u-2", "Bob"))),
        )
        .await;
    let turn = h.out.turns().last().cloned().unwrap();
    assert_eq!(turn.holder.unwrap().name, "Bob");
    assert!(turn.taken_from.is_none());
}

/// The clock is injected; `T` is a real stamp, so `expiresAt` is comparable. A lease whose stamp
/// cannot be parsed is treated as **live**, which keeps `force` required rather than accidentally
/// optional.
#[tokio::test]
async fn an_unparseable_expiry_keeps_force_required() {
    let h = managed(HarnessOptions {
        now: Arc::new(|| "not-a-timestamp".to_string()),
        ..HarnessOptions::default()
    })
    .await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    let replies = Sink::new();
    h.manager
        .handle(
            takeover("s-1", "u-2", false),
            &ctx("c-2", Some(("u-2", "Bob")), &replies),
        )
        .await;
    assert!(
        replies.error_text().contains("Alice"),
        "got: {}",
        replies.error_text()
    );
}

#[tokio::test]
async fn the_default_lease_expiry_is_the_injected_timeout_after_the_injected_now() {
    let h = managed(HarnessOptions::default()).await;
    h.manager
        .handle(acquire("s-1"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
        .await;
    // T + 60s.
    assert_eq!(
        h.out.turns().last().unwrap().expires_at.as_deref(),
        Some("2026-06-09T00:01:00.000Z"),
        "the countdown a client renders and the lease the scheduler enforces share one clock ({T})"
    );
}
