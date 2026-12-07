//! The command advertisement on the wire: what a composer is told it may offer.
//!
//! `commands_registry.rs` decides the list and is unit-tested there. This is the other half — that
//! the list *reaches* a client, on attach and again when a restart could have changed the answer.
//! Both are needed for the same reason `queue.rs` states about the queue: an advertisement computed
//! but never sent and one sent but wrong are different bugs, and asserting only the first would
//! find neither.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, CommandsList, CommandsListResult, DaemonEvent, EventKind, SessionAttach,
    SlashCommandRefusal, SlashCommandSource, Vendor,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};
use serde_json::json;

const SESSION: &str = "s-1";
const ALICE: (&str, &str) = ("u-a", "Alice");

fn attach() -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: SESSION.to_string(),
        from_seq: 0,
    })
}

/// Every advertisement the daemon sent, as `(name, refusal)` pairs.
fn advertisements(out: &Sink) -> Vec<Vec<(String, Option<SlashCommandRefusal>)>> {
    out.events()
        .into_iter()
        .filter_map(|event| match event {
            DaemonEvent::SessionCommands(commands) => Some(
                commands
                    .commands
                    .into_iter()
                    .map(|command| (command.name, command.refusal))
                    .collect(),
            ),
            _ => None,
        })
        .collect()
}

fn latest(out: &Sink) -> Vec<(String, Option<SlashCommandRefusal>)> {
    advertisements(out).pop().unwrap_or_default()
}

/// Attached through a context whose replies land in the harness sink.
///
/// `quiet_ctx` would not do: it points the reply at a throwaway `Sink`, and this advertisement is
/// **replied to the asker** rather than broadcast — so a quiet context is exactly a client that
/// heard nothing, which is what the first run of this file measured.
async fn attached(can_set_model: bool) -> Harness {
    let h = Harness::build(HarnessOptions {
        can_set_model,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    h
}

/// CADRE's own rows, which head every advertisement. What follows them is the vendor's — the
/// agent's list once it has spoken, the CLI's built-ins read from disk until then (the harness's
/// fake agent never speaks, so every case in this file sees the latter).
const CADRE_ROWS: [&str; 12] = [
    "goal", "loop", "model", "compact", "init", "new", "status", "1m", "share", "diff", "review",
    "mcp",
];

fn cadre_rows(names: &[String]) -> Vec<&str> {
    names
        .iter()
        .take(CADRE_ROWS.len())
        .map(String::as_str)
        .collect()
}

/// The advertisement has no seq, so a `fromSeq` walk never reaches it. Without the replay a client
/// that attached to a running session would offer an empty menu for ever.
#[tokio::test]
async fn an_attach_is_told_what_the_session_offers() {
    let h = attached(true).await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(cadre_rows(&names), CADRE_ROWS);
    assert!(
        names.contains(&"compact".to_string()),
        "the vendor's built-ins did not follow"
    );
}

/// The uniformity claim, asserted on the wire rather than only in the registry: what a client is
/// offered must not depend on which vendor is behind the session, except for the one capability
/// that genuinely differs.
#[tokio::test]
async fn the_same_commands_are_offered_whatever_the_adapter_can_do() {
    let with = attached(true).await;
    let without = attached(false).await;
    let names =
        |h: &Harness| -> Vec<String> { latest(&h.out).into_iter().map(|(name, _)| name).collect() };
    /*
      **The denominator, asserted first.** Comparing the two lists is vacuously true when both are
      empty, which is exactly what a daemon that advertised nothing produces — measured, by deleting
      the replay and watching this case stay green while its four neighbours went red.
    */
    assert!(
        !names(&with).is_empty(),
        "nothing was advertised, so the comparison proves nothing"
    );
    assert_eq!(names(&with), names(&without));
}

/// #998 §2: `/model` is unified across all vendors (T0 in place or confirmed T1 rebind), while
/// `/compact` is offered and refused rather than withheld where the agent cannot compact context.
#[tokio::test]
async fn model_is_unified_and_compact_is_refused_where_the_agent_cannot_compact() {
    let h = attached(false).await;
    let refusals = latest(&h.out);
    assert_eq!(
        refusals
            .iter()
            .find(|(name, _)| name == "model")
            .map(|(_, refusal)| refusal.clone()),
        Some(None),
    );
    assert_eq!(
        refusals
            .iter()
            .find(|(name, _)| name == "compact")
            .map(|(_, refusal)| refusal.clone()),
        Some(Some(SlashCommandRefusal::VendorLacksCapability)),
    );
    for (name, refusal) in refusals.iter().filter(|(name, _)| name != "compact") {
        assert_eq!(refusal, &None, "{name} was refused");
    }
}

/// Prose is the client's (`§5.1`): the daemon has no locale, and this app ships two.
#[tokio::test]
async fn the_wire_carries_no_prose_for_a_cadre_command() {
    let h = attached(true).await;
    let sent = h.out.events();
    let advertisement = sent
        .iter()
        .find_map(|event| match event {
            DaemonEvent::SessionCommands(commands) => Some(commands),
            _ => None,
        })
        .expect("advertised");
    // The vendor's rows carry the vendor's prose, which is theirs to write; only CADRE's are bare.
    let ours: Vec<_> = advertisement
        .commands
        .iter()
        .filter(|c| c.source == SlashCommandSource::Cadre)
        .collect();
    assert_eq!(
        ours.len(),
        CADRE_ROWS.len(),
        "the denominator: every CADRE row is under test"
    );
    for command in ours {
        assert_eq!(
            command.description, None,
            "{} carried a description",
            command.name
        );
        assert_eq!(
            command.argument_hint, None,
            "{} carried a hint",
            command.name
        );
    }
}

/// Two clients attaching are each answered, because the reply is to the asker and a second client
/// has heard nothing the first was told.
#[tokio::test]
async fn every_attach_gets_its_own_answer() {
    let h = attached(true).await;
    h.manager
        .handle(attach(), &ctx("c-b", Some(("u-b", "Bob")), &h.out))
        .await;
    assert_eq!(advertisements(&h.out).len(), 2);
}

// ------------------------------------------------------- the vendor's own commands

/// The list every real vendor advertises **after** the spawn.
///
/// Claude's rides the `initialize` answer that lands milliseconds later; an ACP agent sends
/// `available_commands_update` whenever it likes. So a test that advertised before the session
/// registered would prove nothing about the case that actually happens.
async fn advertising(names: &[&str]) -> Harness {
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h.adapter.advertise_commands(names);
    h
}

/// Nothing re-reads the list on its own — an agent event is what makes the daemon look again.
///
/// Which is the design: the check is an atomic load riding a path every vendor already takes, not a
/// timer, and not a broadcast on a schedule nobody asked for.
async fn tick(h: &Harness) {
    let queue = h.adapter.last_session().expect("one session").queue();
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "." }),
    ));
    h.settle().await;
}

#[tokio::test]
async fn a_list_learned_after_the_spawn_is_broadcast_when_the_agent_next_speaks() {
    let h = advertising(&["compact", "rewind"]).await;
    tick(&h).await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    let mut expected: Vec<&str> = CADRE_ROWS.to_vec();
    expected.push("rewind");
    assert_eq!(names, expected);
}

/// **CADRE's own commands shadow the vendor's**, which is what keeps one session from running two
/// continuation engines — the failure the goal/loop design's §11 exists to prevent.
#[tokio::test]
async fn a_vendor_goal_never_reaches_a_client() {
    let h = advertising(&["goal", "compact"]).await;
    tick(&h).await;
    let advertised = latest(&h.out);
    assert_eq!(
        advertised.iter().filter(|(name, _)| name == "goal").count(),
        1
    );
    let names: Vec<&str> = advertised.iter().map(|(name, _)| name.as_str()).collect();
    assert!(
        names.contains(&"compact"),
        "a vendor-only command was lost to the merge"
    );
}

/// **Once, not once per event.** The daemon compares a revision rather than the list, so a session
/// that says nothing new says nothing at all — a broadcast per chunk of a streaming turn would be
/// one per token.
#[tokio::test]
async fn an_unchanged_list_is_not_re_broadcast() {
    let h = advertising(&["compact"]).await;
    tick(&h).await;
    tick(&h).await;
    tick(&h).await;
    assert_eq!(advertisements(&h.out).len(), 1);
}

/// And a *re*-advertisement is carried, which is the case ACP has and claude does not: an agent may
/// load a plugin, change mode, and offer something different.
#[tokio::test]
async fn a_second_advertisement_is_broadcast_too() {
    let h = advertising(&["compact"]).await;
    tick(&h).await;
    h.adapter.advertise_commands(&["compact", "rewind"]);
    tick(&h).await;

    let all = advertisements(&h.out);
    assert_eq!(all.len(), 2);
    assert_eq!(all[1].len(), all[0].len() + 1);
}

/// **An answer that beat the registration is not re-broadcast as news.**
///
/// A fast claude, or a resumed thread, can have answered before the daemon builds its session row.
/// `Session::commands_revision` is seeded from the agent for exactly this: without it the first
/// agent event would see `1 != 0` and broadcast a list every attached client already had. Raised by
/// an independent review.
#[tokio::test]
async fn a_list_known_before_registration_is_not_announced_again() {
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        ..HarnessOptions::default()
    });
    // Before any session exists, so the session starts holding it — the agent having already spoken.
    h.adapter.advertise_commands(&["compact"]);
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();

    tick(&h).await;
    assert!(
        advertisements(&h.out).is_empty(),
        "an already-known list was broadcast as news"
    );

    // And a client that asks is still told, because a reply is not a broadcast.
    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert!(names.contains(&"compact".to_string()));
}

/// **A reply is not a broadcast**, so being handed the list does not consume it for everyone else.
///
/// Recording the revision on a reply would mark the list published because *one* attaching client
/// had it, and the broadcast that would have reached every other viewer would then be suppressed as
/// old news. Raised by an independent review.
#[tokio::test]
async fn telling_one_client_does_not_silence_the_broadcast_to_the_rest() {
    let h = advertising(&["compact"]).await;
    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    assert_eq!(advertisements(&h.out).len(), 1, "the attach was answered");

    tick(&h).await;
    assert_eq!(
        advertisements(&h.out).len(),
        2,
        "the broadcast every other viewer needs was suppressed by one client's reply",
    );
}

/// A vendor that advertises nothing costs nothing: no broadcast, and CADRE's own commands stand —
/// ahead of what disk says the vendor offers, which is the stand-in for an agent that has not
/// spoken (see below).
#[tokio::test]
async fn a_silent_vendor_produces_no_broadcast_at_all() {
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    tick(&h).await;
    assert!(advertisements(&h.out).is_empty());

    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    // Exactly the reply, and nothing broadcast on its account.
    assert_eq!(advertisements(&h.out).len(), 1);
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(cadre_rows(&names), CADRE_ROWS);
}

// ------------------------------------------------------- what disk says before the agent does

/// A home whose `.claude/commands` holds one command, and a project folder holding another.
fn seeded_home() -> (tempfile::TempDir, tempfile::TempDir) {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(home.path().join(".claude/commands")).unwrap();
    std::fs::write(
        home.path().join(".claude/commands/ship.md"),
        "---\ndescription: Ship it\n---\n",
    )
    .unwrap();
    std::fs::create_dir_all(cwd.path().join(".claude/commands")).unwrap();
    std::fs::write(cwd.path().join(".claude/commands/deploy.md"), "").unwrap();
    (home, cwd)
}

fn seeded_harness(can_set_model: bool) -> (Harness, tempfile::TempDir, tempfile::TempDir) {
    let (home, cwd) = seeded_home();
    let h = Harness::build(HarnessOptions {
        can_set_model,
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    (h, home, cwd)
}

/// **A session whose agent has not spoken is told what disk says.** Before this, a mirror — which
/// has no agent to speak — offered CADRE's six for ever, and a fresh spawn offered them until the
/// handshake landed.
#[tokio::test]
async fn an_attach_before_the_agent_speaks_is_told_the_disk_list() {
    let (h, _home, cwd) = seeded_harness(true);
    h.spawn_in(cwd.path(), &quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(cadre_rows(&names), CADRE_ROWS);
    assert!(
        names.contains(&"compact".to_string()),
        "the built-ins were not offered"
    );
    assert!(
        names.contains(&"ship".to_string()),
        "the user's command was not offered"
    );
    assert!(
        names.contains(&"deploy".to_string()),
        "the project's command was not offered"
    );
}

/// **The handshake wins.** Once the agent has advertised, disk is not consulted: the live list is
/// the truth about what this process accepts, and a disk row it did not name would be a lie.
#[tokio::test]
async fn the_agents_own_list_replaces_the_disk_list() {
    let (h, _home, cwd) = seeded_harness(true);
    h.spawn_in(cwd.path(), &quiet_ctx("c-a", Some(ALICE))).await;
    h.adapter.advertise_commands(&["rewind"]);
    tick(&h).await;
    h.out.clear();
    h.manager
        .handle(attach(), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    let mut expected: Vec<&str> = CADRE_ROWS.to_vec();
    expected.push("rewind");
    assert_eq!(names, expected);
}

// ------------------------------------------------------- a draft asks before it has a session

fn list_for(vendor: Vendor, cwd: &std::path::Path) -> ClientCommand {
    ClientCommand::CommandsList(CommandsList {
        r#type: CommandsList::TYPE.to_string(),
        machine_id: "local".to_string(),
        vendor,
        cwd: cwd.to_string_lossy().into_owned(),
        request_id: "r-1".to_string(),
    })
}

fn list_results(out: &Sink) -> Vec<CommandsListResult> {
    out.events()
        .into_iter()
        .filter_map(|event| match event {
            DaemonEvent::CommandsListResult(result) => Some(result),
            _ => None,
        })
        .collect()
}

/// The draft's menu is the session's menu before the session exists: same merge, same order,
/// same pricing of `/model` — read from disk because there is nobody to ask.
#[tokio::test]
async fn a_draft_is_answered_with_the_merge_a_session_would_get() {
    let (h, _home, cwd) = seeded_harness(true);
    h.manager
        .handle(
            list_for(Vendor::Claude, cwd.path()),
            &ctx("c-a", Some(ALICE), &h.out),
        )
        .await;
    let results = list_results(&h.out);
    assert_eq!(results.len(), 1, "one ask, one answer, to the asker");
    let result = &results[0];
    assert_eq!(result.request_id, "r-1");
    assert_eq!(result.cwd, cwd.path().to_string_lossy());
    let names: Vec<String> = result.commands.iter().map(|c| c.name.clone()).collect();
    assert_eq!(cadre_rows(&names), CADRE_ROWS);
    assert!(
        names.contains(&"compact".to_string()),
        "the built-ins were not offered"
    );
    assert!(
        names.contains(&"ship".to_string()),
        "the user's command was not offered"
    );
    assert!(
        names.contains(&"deploy".to_string()),
        "the project's command was not offered"
    );
    let model = result
        .commands
        .iter()
        .find(|c| c.name == "model")
        .expect("advertised");
    assert_eq!(
        model.refusal, None,
        "the adapter can switch in place, so /model is offered"
    );
}

/// #998 §2: `/model` is unified across all vendors (drafts choose the launch model and live
/// sessions switch via T0 or confirmed T1 rebind), and codex has no disk vendor rows.
#[tokio::test]
async fn a_codex_draft_receives_unified_cadre_commands_with_no_vendor_rows() {
    let (h, _home, cwd) = seeded_harness(true);
    h.manager
        .handle(
            list_for(Vendor::Codex, cwd.path()),
            &ctx("c-a", Some(ALICE), &h.out),
        )
        .await;
    let result = list_results(&h.out).pop().expect("answered");
    assert_eq!(
        result
            .commands
            .iter()
            .find(|c| c.name == "model")
            .expect("advertised")
            .refusal,
        None,
    );
    assert!(result
        .commands
        .iter()
        .all(|c| c.source == SlashCommandSource::Cadre));
}

/// `/model` stays available in drafts even when the adapter switches via T1 rebind rather than
/// in-place `set_model`.
#[tokio::test]
async fn a_drafts_model_is_available_without_in_place_set_model() {
    let (h, _home, cwd) = seeded_harness(false);
    h.manager
        .handle(
            list_for(Vendor::Claude, cwd.path()),
            &ctx("c-a", Some(ALICE), &h.out),
        )
        .await;
    let result = list_results(&h.out).pop().expect("answered");
    assert_eq!(
        result
            .commands
            .iter()
            .find(|c| c.name == "model")
            .expect("advertised")
            .refusal,
        None,
    );
}
