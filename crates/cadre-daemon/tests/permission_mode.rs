//! The approval gate's own switch — `session.setPermissionMode`, and what the gate then does.
//!
//! Every case here is a **fence rather than a feature check**. The command in question is the only
//! one in the daemon that widens what an agent may do without being asked, so the interesting
//! assertions are the refusals and the *absence* of an automatic answer: a bug in this file's
//! subject does not look like a broken button, it looks like a tool call nobody was asked about.
//!
//! The pairing is deliberate throughout. Every "it answered by itself" case has a neighbour that
//! asserts the same request **waits** under a mode that should not answer it, because an
//! auto-allow test alone would pass just as happily against a daemon that allowed everything.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, EventKind, PermissionMode, RebindTarget, RebindTier, Role, SessionRebind,
    SessionSetPermissionMode, Vendor,
};
use common::{ctx, quiet_ctx, spawn_command, Harness, HarnessOptions, Sink};
use serde_json::json;

const OWNER: (&str, &str) = ("u-owner", "Owner");

fn set_mode(user_id: &str, mode: PermissionMode) -> ClientCommand {
    ClientCommand::SessionSetPermissionMode(SessionSetPermissionMode {
        r#type: SessionSetPermissionMode::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: user_id.to_string(),
        mode,
    })
}

/// A live session with a stream that stays open, so the agent can ask *after* a mode is set.
///
/// The order matters and is the whole reason `scripted` is not used for the request: a scripted
/// event arrives while `start` is still returning, which is before any mode could have been
/// chosen. Pushing it later is the only way to ask the question this file is about — what the gate
/// does with the *next* request.
async fn live() -> Harness {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(OWNER))).await;
    h
}

/// Make the agent raise one permission request and let the daemon see it.
async fn ask(h: &Harness, request_id: &str, tool: &str) {
    let session = h.adapter.sessions().pop().expect("a started session");
    session.queue().push(NormalizedEvent::new(
        EventKind::PermissionRequest,
        json!({ "requestId": request_id, "tool": tool }),
    ));
    // The pump is a task on this runtime, so scheduling rounds are enough -- a sleep here would
    // hide a real deadlock as a slow test. `Harness::settle` is the same yield loop every other
    // suite uses for an agent that talks after a command returned.
    h.settle().await;
}

fn resolutions(h: &Harness) -> Vec<serde_json::Value> {
    h.out
        .session_events(EventKind::ApprovalResolved)
        .into_iter()
        .filter_map(|e| e.event.data)
        .collect()
}

/// The mode the latest `session.lifecycle` summary reports -- what every picker draws.
fn reported_mode(h: &Harness) -> Option<serde_json::Value> {
    h.out.events().into_iter().rev().find_map(|e| match e {
        cadre_protocol::generated::DaemonEvent::SessionLifecycle(l) => {
            serde_json::to_value(l.summary.permission_mode).ok()
        }
        _ => None,
    })
}

fn requests_seen(h: &Harness) -> usize {
    h.out.session_events(EventKind::PermissionRequest).len()
}

// ------------------------------------------------------- the gate answering

/// The feature, and its falsifying neighbour is the next test.
#[tokio::test]
async fn bypass_answers_the_next_request_in_the_name_of_whoever_switched_it_off() {
    let h = live().await;
    h.manager
        .handle(
            set_mode("u-owner", PermissionMode::Bypass),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;

    ask(&h, "r-1", "Bash").await;

    // Allowed, once, and **named**. The name is the assertion that matters most: a gate that
    // answered anonymously would spend exactly what the ledger is for, which is why
    // `state.rs` requires a `permission_mode_by` entry as well as a permissive mode.
    assert_eq!(
        resolutions(&h).pop().unwrap(),
        json!({
            "requestId": "r-1", "userId": "u-owner", "name": "Owner",
            "decision": "allow", "scope": "once",
            // Nobody was asked, and the record says so (#1417) -- what lets a renderer keep the
            // pair out of the chat while the ledger keeps the name.
            "automatic": true,
        })
    );
    // And it really reached the agent, rather than being recorded and dropped.
    assert_eq!(h.adapter.decisions().len(), 1);
    // The request is still broadcast: a viewer has to be able to see what was allowed on their
    // behalf, and a gate that swallowed the question would leave the transcript claiming a tool ran
    // for no reason anybody could point at.
    assert_eq!(requests_seen(&h), 1);
}

/// The default, and the falsification of the case above: the same request, no mode, no answer.
#[tokio::test]
async fn ask_is_the_default_so_a_request_waits_for_a_person() {
    let h = live().await;

    ask(&h, "r-1", "Bash").await;

    assert!(
        resolutions(&h).is_empty(),
        "nobody has said anything, so nothing is decided"
    );
    assert!(
        h.adapter.decisions().is_empty(),
        "and the agent is still waiting"
    );
    assert_eq!(
        requests_seen(&h),
        1,
        "the question reached the clients that must answer it"
    );
}

/// Going back to `ask` really comes back, which is the half a stale name would break.
#[tokio::test]
async fn returning_to_ask_makes_the_next_request_wait_again() {
    let h = live().await;
    let owner = quiet_ctx("c-owner", Some(OWNER));
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    ask(&h, "r-1", "Bash").await;
    assert_eq!(resolutions(&h).len(), 1);

    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    ask(&h, "r-2", "Write").await;

    // Still one: `r-2` is waiting for a person, and the entry that could have answered it is gone.
    assert_eq!(resolutions(&h).len(), 1, "r-2 must be unanswered");
    assert_eq!(h.adapter.decisions().len(), 1);
}

// -------------------------------------------------------------- the refusals

#[tokio::test]
async fn an_observer_may_not_switch_the_gate_off() {
    let h = live().await;
    h.manager.set_default_role("u-obs", Role::Observer);
    let replies = Sink::new();

    h.manager
        .handle(
            set_mode("u-obs", PermissionMode::Bypass),
            &ctx("c-obs", Some(("u-obs", "Obs")), &replies),
        )
        .await;

    assert!(
        replies.error_text().contains("read-only"),
        "got: {}",
        replies.error_text()
    );
    // And the refusal is real rather than cosmetic: the next request still waits.
    ask(&h, "r-1", "Bash").await;
    assert!(resolutions(&h).is_empty());
}

/// A collaborator can answer every prompt one at a time and still may not switch them off.
///
/// Not a capability argument — it is that "stop asking anybody, including after I close this
/// window" is a decision about the conversation, and the conversation has one owner. The second
/// half of the case is as important as the first: the same person may narrow the session, so the
/// gate is on `bypass` rather than on the command.
#[tokio::test]
async fn only_the_owner_may_switch_approvals_off_for_everybody() {
    let h = live().await;
    let replies = Sink::new();
    let mate = ctx("c-mate", Some(("u-mate", "Mate")), &replies);

    h.manager
        .handle(set_mode("u-mate", PermissionMode::Bypass), &mate)
        .await;
    assert!(
        replies.error_text().contains("owner"),
        "got: {}",
        replies.error_text()
    );
    ask(&h, "r-1", "Bash").await;
    assert!(
        resolutions(&h).is_empty(),
        "a refused switch must not have moved the gate"
    );

    // The same collaborator may put the session *back* to asking, which needs no privilege.
    replies.clear();
    h.manager
        .handle(set_mode("u-mate", PermissionMode::Ask), &mate)
        .await;
    assert_eq!(
        replies.errors(),
        Vec::<String>::new(),
        "narrowing is nobody's privilege"
    );
}

/// "Approve for me" takes a person out of some approvals (a reviewer decides first), so it is the
/// owner's to choose for everybody, as no-approval mode is (owner, 2026-10-24).
#[tokio::test]
async fn only_the_owner_may_hand_approvals_to_a_reviewer() {
    let h = live().await;
    let replies = Sink::new();
    let mate = ctx("c-mate", Some(("u-mate", "Mate")), &replies);
    let session = h.adapter.sessions().pop().expect("a started session");

    h.manager
        .handle(set_mode("u-mate", PermissionMode::Auto), &mate)
        .await;
    assert!(
        replies.error_text().contains("owner"),
        "got: {}",
        replies.error_text()
    );
    assert!(
        session.permission_modes().is_empty(),
        "a refused switch must not reach the vendor"
    );
}

/// A mode the vendor has no equivalent for is refused **with the reason**, not recorded.
#[tokio::test]
async fn a_vendor_with_no_plan_mode_is_told_so_rather_than_left_in_one() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    h.spawn_vendor(Vendor::Codex, &quiet_ctx("c-owner", Some(OWNER)))
        .await;
    let replies = Sink::new();

    h.manager
        .handle(
            set_mode("u-owner", PermissionMode::Plan),
            &ctx("c-owner", Some(OWNER), &replies),
        )
        .await;

    let text = replies.error_text();
    assert!(
        text.contains("Codex"),
        "the refusal must name the vendor: {text}"
    );
    assert!(
        text.contains("no other machine"),
        "and say retrying elsewhere will not help: {text}"
    );
    // Nothing was sent to the agent, so it is not planning while the picker says it is not.
    assert!(h
        .adapter
        .sessions()
        .pop()
        .expect("session")
        .permission_modes()
        .is_empty());
}

/// A mode from the future is refused, and — the half that matters — grants nothing on the way.
///
/// `PermissionMode` is an open enum, so `"read"` parses: this build has to *preserve* it for
/// display and *refuse* it for permission. A reader that tested `mode != ask` would have taken
/// this string as blanket permission.
#[tokio::test]
async fn a_mode_this_build_cannot_name_is_refused_and_never_grants_anything() {
    let h = live().await;
    let replies = Sink::new();

    h.manager
        .handle(
            set_mode("u-owner", PermissionMode::from("read".to_string())),
            &ctx("c-owner", Some(OWNER), &replies),
        )
        .await;

    assert!(
        replies.error_text().contains("does not know"),
        "got: {}",
        replies.error_text()
    );
    ask(&h, "r-1", "Read").await;
    assert!(
        resolutions(&h).is_empty(),
        "an unrecognised mode must not answer anything"
    );
}

/// The **spawn** refuses a mode the vendor cannot be put in, rather than recording it.
///
/// This case exists because a mutation found its absence: flipping
/// `permission_mode_grants_all` to "anything that is not `ask`" left every other test in this file
/// green, because they all reach the gate through the *live* command, which refuses first. The
/// spawn path had no such refusal at all — so a mode nothing could honour would have been carried
/// on the summary for the life of the session, and under that mutation a mode this build cannot
/// even name would have granted everything.
#[tokio::test]
async fn a_spawn_asking_for_a_mode_this_vendor_lacks_is_refused_rather_than_recorded() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let mut command = spawn_command();
    if let ClientCommand::SessionSpawn(spawn) = &mut command {
        spawn.vendor = Vendor::Codex;
        spawn.args.permission_mode = Some(PermissionMode::Plan);
    }
    h.manager
        .handle(command, &quiet_ctx("c-owner", Some(OWNER)))
        .await;
    h.settle().await;

    let errors = h
        .out
        .session_events(EventKind::Error)
        .into_iter()
        .filter_map(|e| e.event.data)
        .filter_map(|d| {
            d.get("message")
                .and_then(|m| m.as_str())
                .map(str::to_string)
        })
        .collect::<Vec<_>>()
        .join(" | ");
    assert!(
        errors.contains("Codex"),
        "the refusal must name the vendor: {errors}"
    );
    // And nothing started, so there is no summary claiming a mode nothing will honour.
    assert!(
        h.adapter.sessions().is_empty(),
        "the spawn must not have started an agent"
    );
}

/// The same refusal for a mode from the future, which is the one that would have been dangerous.
#[tokio::test]
async fn a_spawn_asking_for_a_mode_this_build_cannot_name_is_refused() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let mut command = spawn_command();
    if let ClientCommand::SessionSpawn(spawn) = &mut command {
        spawn.args.permission_mode = Some(PermissionMode::from("read".to_string()));
    }
    h.manager
        .handle(command, &quiet_ctx("c-owner", Some(OWNER)))
        .await;
    h.settle().await;

    assert!(
        h.adapter.sessions().is_empty(),
        "an unnameable mode must not start a session"
    );
}

// ------------------------------------------- the second doors, and why there are none

/// A **general rebind may not carry a mode**, which is the only route around all four checks.
///
/// Raised by an independent review. `session.rebind` goes straight to the rebind machinery, so a
/// target naming `permissionMode` reached the binding with no observer refusal, no owner
/// requirement, no vendor validation and no attribution — and the attribution gap was the sharp
/// end: a mode moved this way left the previous owner's name in place, so a later `bypass` set the
/// same way answered every request in the name of somebody who had not decided it.
#[tokio::test]
async fn a_general_rebind_cannot_move_the_gate_and_says_where_to_send_it_instead() {
    let h = live().await;
    let replies = Sink::new();
    let owner = ctx("c-owner", Some(OWNER), &replies);

    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    profile_id: None,
                    permission_mode: Some(PermissionMode::Bypass),
                    vendor: None,
                    mode: None,
                    model: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T0,
                interrupt: false,
            }),
            &owner,
        )
        .await;
    h.settle().await;

    let text = replies.error_text();
    assert!(
        text.contains("setPermissionMode"),
        "the refusal must name the one path: {text}"
    );
    // And the gate really did not move, which is the assertion the message alone would not give.
    ask(&h, "r-1", "Bash").await;
    assert!(
        resolutions(&h).is_empty(),
        "a refused rebind must leave the gate on"
    );
}

/// A **spawn** that asks for `bypass` gets the gate it asked for, in the spawner's name.
///
/// Raised by an independent review, and the failure it describes was real: the mode was recorded on
/// the binding and the summary while nothing named an owner for it, so the gate went on asking
/// while every window drew a session that was not being asked about. The wrong lie in the wrong
/// direction — a reader would have believed approvals were off when they were not.
#[tokio::test]
async fn a_spawn_that_asks_for_bypass_is_answered_in_the_spawners_name() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let mut command = spawn_command();
    if let ClientCommand::SessionSpawn(spawn) = &mut command {
        spawn.args.permission_mode = Some(PermissionMode::Bypass);
    }
    h.manager
        .handle(command, &quiet_ctx("c-owner", Some(OWNER)))
        .await;
    h.settle().await;

    ask(&h, "r-1", "Bash").await;

    // The whole row, name included. The name is deterministic because `StartParams` carries the
    // caller's own identity: an earlier version passed only the id and had the daemon search the
    // attached connections for a display name, which an independent review pointed out has no
    // defined answer for a user with two windows open.
    assert_eq!(
        resolutions(&h).pop().unwrap(),
        json!({
            "requestId": "r-1", "userId": "u-owner", "name": "Owner",
            "decision": "allow", "scope": "once", "automatic": true,
        }),
        "the spawner owns the decision they asked for",
    );
}

/// A transition the vendor **refuses** leaves the mode and its owner agreeing with each other.
///
/// Raised by an independent review. Attribution used to be cleared in the command handler, before
/// the rebind was known to have landed — so a `bypass` → `plan` that the CLI refused left the
/// binding permissive (the pill still said "No approvals") and the gate asking, because the name it
/// needed had already gone. Committing the two together is what makes that impossible; this is the
/// case that would have caught it.
#[tokio::test]
async fn a_refused_transition_leaves_the_mode_and_its_owner_agreeing() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        // A `claude` too old to know the control request — the documented refusal.
        permission_mode_error: Some("Unsupported control request subtype".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(OWNER))).await;
    let owner = quiet_ctx("c-owner", Some(OWNER));

    // `bypass` needs no vendor round trip, so it lands.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    ask(&h, "r-1", "Bash").await;
    assert_eq!(
        resolutions(&h).len(),
        1,
        "bypass is CADRE's own gate and takes effect"
    );

    // `plan` needs one, and this agent refuses it — so nothing about the session moves.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Plan), &owner)
        .await;
    h.settle().await;

    ask(&h, "r-2", "Write").await;
    assert_eq!(
        resolutions(&h).len(),
        2,
        "the session is still in the mode the daemon reports, so the gate still answers",
    );
}

// ------------------------------------------------------ what reaches the vendor

/// `plan` is the vendor's, in both directions; `bypass` is ours and reaches it not at all.
#[tokio::test]
async fn plan_reaches_the_vendor_and_leaving_it_says_default() {
    let h = live().await;
    let owner = quiet_ctx("c-owner", Some(OWNER));
    let session = h.adapter.sessions().pop().expect("a started session");

    h.manager
        .handle(set_mode("u-owner", PermissionMode::Plan), &owner)
        .await;
    assert_eq!(session.permission_modes(), vec!["plan".to_string()]);

    // Leaving it has to be said out loud, or the agent goes on planning while the picker does not.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    assert_eq!(
        session.permission_modes(),
        vec!["plan".to_string(), "default".to_string()]
    );

    // And CADRE's own gate policy is not the vendor's business.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    assert_eq!(
        session.permission_modes(),
        vec!["plan".to_string(), "default".to_string()],
        "ask/bypass must send the CLI nothing",
    );
}

/// "Approve for me" is the vendor's reviewer, in both directions, like `plan`: entering says `auto`,
/// leaving says `default`, and CADRE's gate keeps asking a person for whatever still reaches it.
#[tokio::test]
async fn approve_for_me_reaches_the_vendor_and_leaving_it_says_default() {
    let h = live().await;
    let owner = quiet_ctx("c-owner", Some(OWNER));
    let session = h.adapter.sessions().pop().expect("a started session");

    h.manager
        .handle(set_mode("u-owner", PermissionMode::Auto), &owner)
        .await;
    assert_eq!(session.permission_modes(), vec!["auto".to_string()]);
    h.settle().await;
    ask(&h, "r-auto", "Bash").await;
    assert!(
        resolutions(&h).is_empty(),
        "a request the reviewer passed on still goes to a person"
    );

    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    assert_eq!(
        session.permission_modes(),
        vec!["auto".to_string(), "default".to_string()]
    );
}

// ------------------------------------------------- the vendor's own bypass (#1417)

/// **A spawn in no-approval mode tells the driver**, so Claude can launch in its own bypass and
/// raise no request at all. Without it every tool call put a request and an approval in the chat.
#[tokio::test]
async fn a_spawn_in_no_approval_mode_asks_the_driver_to_bypass() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let mut command = spawn_command();
    if let ClientCommand::SessionSpawn(spawn) = &mut command {
        spawn.args.permission_mode = Some(PermissionMode::Bypass);
    }
    h.manager
        .handle(command, &quiet_ctx("c-owner", Some(OWNER)))
        .await;
    h.settle().await;
    let start = h.adapter.starts().pop().expect("a start");
    assert!(
        start.bypass_approvals,
        "no-approval mode must reach the driver"
    );
    // Still not a vendor mode: the driver decides what bypass means for its vendor.
    assert_eq!(start.permission_mode, None);

    // And a session that asks is never told to bypass.
    let asking = live().await;
    assert!(
        !asking
            .adapter
            .starts()
            .pop()
            .expect("a start")
            .bypass_approvals
    );
}

/// **Live switches tell the driver, in the order that never leaves a plan bypassing**: leaving
/// no-approval mode before the vendor's mode moves, entering it after.
#[tokio::test]
async fn a_live_switch_tells_the_driver_in_and_out_of_the_bypass() {
    let h = live().await;
    let owner = quiet_ctx("c-owner", Some(OWNER));
    let session = h.adapter.sessions().pop().expect("a started session");

    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    assert_eq!(session.approvals_bypassed(), vec![(true, 0)]);

    // bypass -> plan: out of the bypass first (0 vendor modes sent), then `plan`.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Plan), &owner)
        .await;
    assert_eq!(session.approvals_bypassed(), vec![(true, 0), (false, 0)]);
    assert_eq!(session.permission_modes(), vec!["plan".to_string()]);

    // plan -> bypass: `default` leaves the plan, and only then the bypass.
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    assert_eq!(
        session.permission_modes(),
        vec!["plan".to_string(), "default".to_string()]
    );
    assert_eq!(
        session.approvals_bypassed(),
        vec![(true, 0), (false, 0), (true, 2)]
    );
}

/// **A driver that cannot leave its bypass refuses the switch back to asking**, and the gate stays
/// what the session reports: a picker that says "asks" over a CLI still approving by itself is the
/// outcome this must not have.
#[tokio::test]
async fn a_bypass_the_driver_cannot_leave_refuses_the_switch() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        approvals_bypassed_error: Some("permission mode is locked".to_string()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-owner", Some(OWNER))).await;
    let replies = Sink::new();
    let owner = ctx("c-owner", Some(OWNER), &replies);
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    h.settle().await;
    assert!(
        replies.error_text().contains("permission mode is locked"),
        "{}",
        replies.error_text()
    );
    // Still bypass, so the gate still answers -- the mode and the vendor agree.
    ask(&h, "r-1", "Bash").await;
    assert_eq!(resolutions(&h).len(), 1);
}

/// **A driver that can leave its bypass only between turns** (Codex, #1417): the switch back to
/// asking is refused mid-turn with the driver's reason, the session stays in no-approval mode with
/// the gate still answering, and the same switch at rest goes through and makes the next request
/// wait for a person.
#[tokio::test]
async fn a_switch_back_to_asking_refused_mid_turn_goes_through_at_rest() {
    let h = live().await;
    let session = h.adapter.sessions().pop().expect("a started session");
    let replies = Sink::new();
    let owner = ctx("c-owner", Some(OWNER), &replies);
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Bypass), &owner)
        .await;

    session.refuse_leaving_bypass(Some("Codex is still replying with approvals off"));
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    h.settle().await;
    assert!(
        replies
            .error_text()
            .contains("Codex is still replying with approvals off"),
        "the reason reaches the person who asked: {}",
        replies.error_text()
    );
    assert_eq!(
        reported_mode(&h),
        Some(json!("bypass")),
        "the picker stays on what is true"
    );
    ask(&h, "r-1", "Bash").await;
    assert_eq!(
        resolutions(&h).len(),
        1,
        "still answered for the running turn"
    );

    // The turn ended.
    session.refuse_leaving_bypass(None);
    h.manager
        .handle(set_mode("u-owner", PermissionMode::Ask), &owner)
        .await;
    h.settle().await;
    assert_eq!(reported_mode(&h), Some(json!("ask")));
    assert_eq!(
        session.approvals_bypassed(),
        vec![(true, 0), (false, 0)],
        "the refused attempt told the driver nothing it kept"
    );
    ask(&h, "r-2", "Write").await;
    assert_eq!(resolutions(&h).len(), 1, "r-2 waits for a person");
}

/// The mode a session is in reaches **every** viewer, on the summary.
///
/// The point is not the round trip it saves. A session where nobody is being asked has to look
/// different in the window that did not switch it off, and the summary is what carries that.
#[tokio::test]
async fn the_mode_travels_on_the_summary_so_every_window_agrees() {
    let h = live().await;
    h.manager
        .handle(
            set_mode("u-owner", PermissionMode::Bypass),
            &quiet_ctx("c-owner", Some(OWNER)),
        )
        .await;

    let modes: Vec<serde_json::Value> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionLifecycle(l) => {
                Some(serde_json::to_value(l.summary.permission_mode).ok()?)
            }
            _ => None,
        })
        .collect();
    assert_eq!(modes.last(), Some(&json!("bypass")), "got {modes:?}");
}
