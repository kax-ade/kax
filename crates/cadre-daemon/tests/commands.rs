//! The command advertisement on the wire: what a composer is told it may offer.
//!
//! `commands_registry.rs` decides the list and is unit-tested there. This is the other half — that
//! the list *reaches* a client, on attach and again when a restart could have changed the answer.
//! Both are needed for the same reason `queue.rs` states about the queue: an advertisement computed
//! but never sent and one sent but wrong are different bugs, and asserting only the first would
//! find neither.

mod common;

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionAttach, SlashCommandRefusal, SlashCommandSource,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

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
    let h = Harness::build(HarnessOptions { can_set_model, ..HarnessOptions::default() });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h.manager.handle(attach(), &ctx("c-a", Some(ALICE), &h.out)).await;
    h
}

/// The advertisement has no seq, so a `fromSeq` walk never reaches it. Without the replay a client
/// that attached to a running session would offer an empty menu for ever.
#[tokio::test]
async fn an_attach_is_told_what_the_session_offers() {
    let h = attached(true).await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(names, vec!["goal", "loop", "model", "diff", "review", "mcp"]);
}

/// The uniformity claim, asserted on the wire rather than only in the registry: what a client is
/// offered must not depend on which vendor is behind the session, except for the one capability
/// that genuinely differs.
#[tokio::test]
async fn the_same_commands_are_offered_whatever_the_adapter_can_do() {
    let with = attached(true).await;
    let without = attached(false).await;
    let names = |h: &Harness| -> Vec<String> {
        latest(&h.out).into_iter().map(|(name, _)| name).collect()
    };
    /*
      **The denominator, asserted first.** Comparing the two lists is vacuously true when both are
      empty, which is exactly what a daemon that advertised nothing produces — measured, by deleting
      the replay and watching this case stay green while its four neighbours went red.
    */
    assert!(!names(&with).is_empty(), "nothing was advertised, so the comparison proves nothing");
    assert_eq!(names(&with), names(&without));
}

/// `/model` is **offered and refused** rather than withheld, so a reader on codex learns the
/// command exists and why it is not available — "reported, not hidden".
#[tokio::test]
async fn model_is_refused_rather_than_withheld_where_the_agent_cannot_switch() {
    let h = attached(false).await;
    let refusals = latest(&h.out);
    assert_eq!(
        refusals.iter().find(|(name, _)| name == "model").map(|(_, refusal)| refusal.clone()),
        Some(Some(SlashCommandRefusal::VendorLacksCapability)),
    );
    for (name, refusal) in refusals.iter().filter(|(name, _)| name != "model") {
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
    for command in &advertisement.commands {
        assert_eq!(command.source, SlashCommandSource::Cadre);
        assert_eq!(command.description, None, "{} carried a description", command.name);
        assert_eq!(command.argument_hint, None, "{} carried a hint", command.name);
    }
}

/// Two clients attaching are each answered, because the reply is to the asker and a second client
/// has heard nothing the first was told.
#[tokio::test]
async fn every_attach_gets_its_own_answer() {
    let h = attached(true).await;
    h.manager.handle(attach(), &ctx("c-b", Some(("u-b", "Bob")), &h.out)).await;
    assert_eq!(advertisements(&h.out).len(), 2);
}
