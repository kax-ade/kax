//! Which commands a session's composer may offer, and why one of them cannot run.
//!
//! See `docs/superpowers/specs/2026-09-04-slash-command-menu-design.md`. This is the **pure half**,
//! as `mentions.rs` is for held messages: no state lock, no adapter, so every rule below is
//! reachable from a unit test that needs no daemon. What emits it lives in `state.rs`, and what
//! decides *when* in `ops.rs`.
//!
//! # Why the daemon owns this list at all
//!
//! Because the CLI and the GUI have to agree, and a table in each of them is two tables. The
//! goal/loop design puts its engine here for the same reason: it is "what makes 'the CLI and the
//! GUI behave the same' true by construction rather than by discipline".
//!
//! # What is not here
//!
//! **Prose.** A `cadre` command carries no `description` and no `argumentHint` on the wire; the
//! client names it from its own catalogue, because this daemon has no locale and the app ships two.
//! A *vendor* command is the other way round — its description arrives already localised by the
//! vendor and is passed through untouched. That half is the harvest, and is not in this build.

use cadre_protocol::generated::{SlashCommand, SlashCommandRefusal, SlashCommandSource};

/// Every command CADRE implements itself.
///
/// **Identical on claude, codex and gemini** — that is the whole claim of the feature, and the
/// reason each of these is here rather than left to whichever vendor happens to offer one:
///
/// - `goal`, `loop` — the engine is `automation.rs`, which no vendor touches.
/// - `model` — in place where the adapter can, and otherwise refused rather than absent (below).
/// - `diff`, `review` — CADRE's own VCS, which also answers for Perforce, where no vendor's `/diff`
///   does.
/// - `mcp` — the roster is normalised across vendors already, and MCP parity made the *loaded set*
///   identical too.
///
/// Deliberately absent: `/status` and `/usage`, which would be uniform but have no surface to open
/// (#592), and `/context`, which claude answers with a measured token breakdown that CADRE cannot
/// reproduce on codex — a uniform approximation shadowing it would be a downgrade.
const IMPLEMENTED: &[&str] = &["goal", "loop", "model", "diff", "review", "mcp"];

/// The advertisement for one session.
///
/// Keyed on the **capability** rather than on the vendor's name, which is the same discipline
/// `ACP_VENDORS` and `TERMINAL_CAPABLE_VENDORS` follow on the TypeScript side: a fourth vendor, or
/// an adapter that gains `set_model`, inherits the right answer without this list being edited.
///
/// A vendor that cannot change model in place gets `/model` **with a refusal, not without the
/// entry**. An absent command teaches a reader nothing; a refused one says the feature exists and
/// why it is not offered here — the session-liveness design's "reported, not hidden", which this
/// pane has already learnt the expensive way once.
pub(crate) fn cadre_commands(can_set_model: bool) -> Vec<SlashCommand> {
    IMPLEMENTED
        .iter()
        .map(|name| SlashCommand {
            name: (*name).to_string(),
            source: SlashCommandSource::Cadre,
            description: None,
            argument_hint: None,
            refusal: if *name == "model" && !can_set_model {
                Some(SlashCommandRefusal::VendorLacksCapability)
            } else {
                None
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(commands: &[SlashCommand]) -> Vec<&str> {
        commands.iter().map(|c| c.name.as_str()).collect()
    }

    fn refusal_of<'a>(commands: &'a [SlashCommand], name: &str) -> &'a Option<SlashCommandRefusal> {
        &commands.iter().find(|c| c.name == name).expect("advertised").refusal
    }

    /// **The identity is the feature**, so it is asserted rather than assumed: everything except
    /// `/model` reads the same whether or not the adapter can change model in place, which is the
    /// only thing that differs between the three vendors today.
    #[test]
    fn every_vendor_is_offered_the_same_commands() {
        assert_eq!(names(&cadre_commands(true)), names(&cadre_commands(false)));
        assert_eq!(names(&cadre_commands(true)), IMPLEMENTED.to_vec());
    }

    #[test]
    fn model_is_refused_where_the_adapter_cannot_change_it_in_place() {
        assert_eq!(refusal_of(&cadre_commands(false), "model"),
            &Some(SlashCommandRefusal::VendorLacksCapability));
        assert_eq!(refusal_of(&cadre_commands(true), "model"), &None);
    }

    /// The refusal is `/model`'s alone. A blanket one would grey out a menu whose other commands
    /// work on every vendor by construction.
    #[test]
    fn nothing_else_is_ever_refused() {
        for commands in [cadre_commands(true), cadre_commands(false)] {
            for command in commands.iter().filter(|c| c.name != "model") {
                assert_eq!(command.refusal, None, "{} was refused", command.name);
            }
        }
    }

    /// Prose belongs to the client (`§5.1`), so a `cadre` entry carries none. A daemon that filled
    /// these in would be writing English into a UI that also ships in Chinese.
    #[test]
    fn a_cadre_command_carries_no_prose() {
        for command in cadre_commands(true) {
            assert_eq!(command.source, SlashCommandSource::Cadre);
            assert_eq!(command.description, None);
            assert_eq!(command.argument_hint, None);
        }
    }

    /// The two that would be uniform but have nowhere to go, and the one that would be worse
    /// uniform. Asserted so re-adding one is a decision rather than a slip — see #592.
    #[test]
    fn the_deferred_commands_are_not_advertised() {
        let advertised = cadre_commands(true);
        let names = names(&advertised);
        for absent in ["status", "usage", "cost", "context", "compact", "new"] {
            assert!(!names.contains(&absent), "{absent} is advertised");
        }
    }
}
