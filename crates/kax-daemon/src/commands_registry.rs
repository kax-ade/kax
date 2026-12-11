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
//! **Prose.** A `kax` command carries no `description` and no `argumentHint` on the wire; the
//! client names it from its own catalogue, because this daemon has no locale and the app ships two.
//! A *vendor* command is the other way round — its description arrives already localised by the
//! vendor and is passed through untouched. That half is the harvest, and is not in this build.

use kax_protocol::generated::{SlashCommand, SlashCommandRefusal, SlashCommandSource};

/// Every command KAX implements itself.
///
/// **Identical on claude, codex and gemini** — that is the whole claim of the feature, and the
/// reason each of these is here rather than left to whichever vendor happens to offer one:
///
/// - `goal`, `loop` — the engine is `automation.rs`, which no vendor touches.
/// - `model` — in place where the adapter can, and otherwise refused rather than absent (below).
/// - `diff`, `review` — KAX's own VCS, which also answers for Perforce, where no vendor's `/diff`
///   does.
/// - `mcp` — the roster is normalised across vendors already, and MCP parity made the *loaded set*
///   identical too.
///
/// Deliberately absent: `/status` and `/usage`, which would be uniform but have no surface to open
/// (#592), and `/context`, which claude answers with a measured token breakdown that KAX cannot
/// reproduce on codex — a uniform approximation shadowing it would be a downgrade.
const IMPLEMENTED: &[&str] = &[
    "goal", "loop", "model", "compact", "init", "new", "status", "1m", "share", "diff", "review",
    "mcp",
];

/// The advertisement for one session.
///
/// Keyed on the **capability** rather than on the vendor's name, which is the same discipline
/// `ACP_VENDORS` and `TERMINAL_CAPABLE_VENDORS` follow on the TypeScript side: a fourth vendor, or
/// an adapter that gains `compact`, inherits the right answer without this list being edited.
///
/// `/model` is unified across all vendors via T0 in-place switching when supported or confirmed T1
/// `session.rebind` otherwise (#998 §2). `/compact` carries a stated `VendorLacksCapability`
/// refusal when the running session cannot compact context rather than silently vanishing.
pub(crate) fn kax_commands(_can_set_model: bool, can_compact: bool) -> Vec<SlashCommand> {
    IMPLEMENTED
        .iter()
        .map(|name| SlashCommand {
            name: (*name).to_string(),
            source: SlashCommandSource::Kax,
            description: None,
            argument_hint: None,
            refusal: if *name == "compact" && !can_compact {
                Some(SlashCommandRefusal::VendorLacksCapability)
            } else {
                None
            },
            plugin: None,
        })
        .collect()
}

/// KAX's commands, then the vendor's — with every name KAX already claims removed.
///
/// **The shadowing rule, and it is not tidiness.** Claude advertises its own `goal`; letting it
/// through would put a second continuation engine in one session, which is the failure the
/// goal/loop design's §11 exists to prevent. The same reasoning covers `model`, `diff` and the
/// rest: KAX's version is the one whose behaviour KAX can promise on all three vendors, and a
/// menu offering both would make which one runs depend on the order they happened to be listed in.
///
/// A vendor name is compared **exactly**. Case-folding would be inventing a rule neither vendor
/// follows, and a vendor that shipped `Goal` beside KAX's `goal` is offering something else.
pub(crate) fn merge(kax: Vec<SlashCommand>, vendor: Vec<SlashCommand>) -> Vec<SlashCommand> {
    let ours: std::collections::BTreeSet<&str> =
        kax.iter().map(|command| command.name.as_str()).collect();
    let kept: Vec<SlashCommand> = vendor
        .iter()
        .filter(|command| !ours.contains(command.name.as_str()))
        .cloned()
        .collect();
    let mut out = kax;
    out.extend(kept);
    out
}

/// Everything a session's menu offers: KAX's commands, then the plugins' prompts, then the
/// vendor's.
///
/// A prompt shadows a vendor command of its name for the reason KAX's own do: the daemon expands it
/// before the agent could see it, so the vendor's entry would be a completion that never runs. No
/// prompt can shadow one of KAX's, since a prompt's name always holds a `:`.
pub(crate) fn offered(
    can_set_model: bool,
    can_compact: bool,
    prompts: Vec<SlashCommand>,
    vendor: Vec<SlashCommand>,
) -> Vec<SlashCommand> {
    let mut ours = kax_commands(can_set_model, can_compact);
    ours.extend(prompts);
    merge(ours, vendor)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vendor(name: &str) -> SlashCommand {
        SlashCommand {
            name: name.to_string(),
            source: SlashCommandSource::Vendor,
            description: Some(format!("the vendor's {name}")),
            argument_hint: None,
            refusal: None,
            plugin: None,
        }
    }

    fn names(commands: &[SlashCommand]) -> Vec<&str> {
        commands.iter().map(|c| c.name.as_str()).collect()
    }

    fn refusal_of<'a>(commands: &'a [SlashCommand], name: &str) -> &'a Option<SlashCommandRefusal> {
        &commands
            .iter()
            .find(|c| c.name == name)
            .expect("advertised")
            .refusal
    }

    /// **The identity is the feature**, so it is asserted rather than assumed: everything except
    /// `/model` reads the same whether or not the adapter can change model in place, which is the
    /// only thing that differs between the three vendors today.
    #[test]
    fn every_vendor_is_offered_the_same_commands() {
        assert_eq!(
            names(&kax_commands(true, true)),
            names(&kax_commands(false, false))
        );
        assert_eq!(names(&kax_commands(true, true)), IMPLEMENTED.to_vec());
    }

    #[test]
    fn model_is_unified_across_vendors_and_compact_gates_on_capability() {
        assert_eq!(refusal_of(&kax_commands(false, true), "model"), &None);
        assert_eq!(refusal_of(&kax_commands(true, true), "model"), &None);
        assert_eq!(
            refusal_of(&kax_commands(true, false), "compact"),
            &Some(SlashCommandRefusal::VendorLacksCapability)
        );
        assert_eq!(refusal_of(&kax_commands(true, true), "compact"), &None);
    }

    /// The refusal is `/compact`'s alone when the adapter lacks compaction. Everything else works
    /// across all vendors by construction.
    #[test]
    fn nothing_else_is_ever_refused() {
        for commands in [kax_commands(true, true), kax_commands(false, false)] {
            for command in commands.iter().filter(|c| c.name != "compact") {
                assert_eq!(command.refusal, None, "{} was refused", command.name);
            }
        }
    }

    /// Prose belongs to the client (`§5.1`), so a `kax` entry carries none. A daemon that filled
    /// these in would be writing English into a UI that also ships in Chinese.
    #[test]
    fn a_kax_command_carries_no_prose() {
        for command in kax_commands(true, true) {
            assert_eq!(command.source, SlashCommandSource::Kax);
            assert_eq!(command.description, None);
            assert_eq!(command.argument_hint, None);
        }
    }

    /// **KAX's `/goal` shadows claude's**, which is the case the rule exists for: two
    /// continuation engines in one session is the failure the goal/loop design's §11 prevents.
    #[test]
    fn a_vendor_never_shadows_a_command_kax_implements() {
        let merged = merge(
            kax_commands(true, true),
            vec![
                vendor("goal"),
                vendor("compact"),
                vendor("model"),
                vendor("init"),
            ],
        );
        let goal = merged
            .iter()
            .find(|c| c.name == "goal")
            .expect("advertised");
        assert_eq!(goal.source, SlashCommandSource::Kax);
        assert_eq!(
            goal.description, None,
            "the vendor's prose reached a KAX row"
        );
        assert_eq!(merged.iter().filter(|c| c.name == "goal").count(), 1);
        assert_eq!(merged.iter().filter(|c| c.name == "model").count(), 1);
        assert_eq!(merged.iter().filter(|c| c.name == "compact").count(), 1);
        assert_eq!(merged.iter().filter(|c| c.name == "init").count(), 1);
    }

    /// What is *not* KAX's comes through untouched, prose and all — it is the vendor's to write.
    #[test]
    fn a_vendor_only_command_survives_the_merge() {
        let merged = merge(
            kax_commands(true, true),
            vec![vendor("context"), vendor("rewind")],
        );
        let context = merged
            .iter()
            .find(|c| c.name == "context")
            .expect("advertised");
        assert_eq!(context.source, SlashCommandSource::Vendor);
        assert_eq!(context.description.as_deref(), Some("the vendor's context"));
    }

    /// **Every** KAX row before **every** vendor row, so a client draws its section heading by
    /// walking the list once rather than sorting it.
    #[test]
    fn kax_comes_first() {
        let merged = merge(
            kax_commands(true, true),
            vec![vendor("context"), vendor("rewind")],
        );
        let sources: Vec<&SlashCommandSource> = merged.iter().map(|c| &c.source).collect();
        let boundary = sources
            .iter()
            .position(|source| **source == SlashCommandSource::Vendor)
            .expect("a vendor row");
        assert!(sources[..boundary]
            .iter()
            .all(|s| **s == SlashCommandSource::Kax));
        assert!(sources[boundary..]
            .iter()
            .all(|s| **s == SlashCommandSource::Vendor));
    }

    /// A vendor that advertises nothing — or has not yet — leaves KAX's own list exactly as it is.
    #[test]
    fn no_vendor_commands_changes_nothing() {
        assert_eq!(
            merge(kax_commands(true, true), Vec::new()),
            kax_commands(true, true)
        );
    }

    /// Exact comparison: a vendor's `Goal` is a different command from KAX's `goal`, and folding
    /// case would be inventing a rule neither vendor follows.
    #[test]
    fn shadowing_is_by_exact_name() {
        let merged = merge(kax_commands(true, true), vec![vendor("Goal")]);
        assert!(merged
            .iter()
            .any(|c| c.name == "Goal" && c.source == SlashCommandSource::Vendor));
        assert!(merged
            .iter()
            .any(|c| c.name == "goal" && c.source == SlashCommandSource::Kax));
    }

    /// Dropped commands stay deliberately absent (#592 / #998 §2): `/context` stays Tier 3, and
    /// `/usage`, `/cost`, `/mention` have no dedicated uniform command.
    #[test]
    fn the_dropped_commands_are_not_advertised() {
        let advertised = kax_commands(true, true);
        let names = names(&advertised);
        for absent in ["usage", "cost", "context", "mention"] {
            assert!(!names.contains(&absent), "{absent} is advertised");
        }
    }

    /// A plugin's prompt sits after KAX's commands and before the vendor's, and shadows a vendor
    /// command of its own name: the daemon expands it, so the vendor's would never run.
    #[test]
    fn a_plugin_prompt_follows_kaxs_commands_and_shadows_the_vendors() {
        let prompt = SlashCommand {
            plugin: Some(kax_protocol::generated::SlashCommandPlugin {
                id: "kax.asset-studio".into(),
                name: "Asset Studio".into(),
            }),
            ..vendor("asset-studio:sprite")
        };
        let offered = offered(
            true,
            true,
            vec![prompt],
            vec![vendor("asset-studio:sprite"), vendor("context")],
        );
        let tail: Vec<&str> = names(&offered)[IMPLEMENTED.len()..].to_vec();
        assert_eq!(tail, vec!["asset-studio:sprite", "context"]);
        assert!(
            offered[IMPLEMENTED.len()].plugin.is_some(),
            "the prompt, not the vendor's"
        );
    }
}
