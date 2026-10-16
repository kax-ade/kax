//! What a vendor says its own slash commands are.
//!
//! Two drivers learn this at different moments and by different means — claude from the
//! `initialize` handshake it fires at spawn, an ACP agent from an `available_commands_update`
//! notification that can arrive at any time and more than once — so what they share is the
//! *holding*, not the reading. [`VendorCommands`] is that: a list, and a revision the daemon can
//! compare without paying for the list.
//!
//! See `docs/superpowers/specs/2026-09-04-slash-command-menu-design.md` §4, Tier 3. These are the
//! commands CADRE **passes through as text**; the ones it implements are the daemon's own and never
//! come from here.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use cadre_protocol::generated::{SlashCommand, SlashCommandSource};
use serde_json::Value;

/// A session's vendor command list, and how many times it has changed.
///
/// Shared between the driver that fills it and the session object the daemon reads, so it lives
/// behind an `Arc` at both ends. The revision is separate from the list on purpose — see
/// [`crate::types::AgentSession::vendor_commands_revision`] for why the daemon must be able to ask
/// "has this changed?" without cloning ninety strings to find out.
#[derive(Debug, Default)]
pub struct VendorCommands {
    commands: Mutex<Vec<SlashCommand>>,
    revision: AtomicU64,
}

impl VendorCommands {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace the list, and say so.
    ///
    /// **A replace rather than a merge**: an agent's advertisement is complete for that agent, and
    /// a command it has stopped offering has to be able to disappear. Both writers are wholesale —
    /// the handshake carries every command, and so does each ACP update.
    ///
    /// The revision moves even when the new list is empty or identical. A caller that wanted
    /// "changed in substance" could compare the lists; what the daemon wants is "worth re-reading",
    /// and an agent that re-advertised is worth re-reading.
    pub fn set(&self, commands: Vec<SlashCommand>) {
        /*
          **The revision moves under the list's lock**, so [`Self::snapshot`] cannot observe one
          without the other. Incrementing outside it left a window an independent review found: a
          write landing between a caller's revision check and its list read produced a broadcast of
          the *new* list stamped with the *old* revision, which the next event then sent again.
        */
        let mut held = self.commands.lock().expect("vendor commands poisoned");
        *held = commands;
        self.revision.fetch_add(1, Ordering::Release);
    }

    /// The list as it stands.
    #[must_use]
    pub fn get(&self) -> Vec<SlashCommand> {
        self.commands
            .lock()
            .expect("vendor commands poisoned")
            .clone()
    }

    /// The list **and the revision it is**, read together.
    ///
    /// What a publisher needs and [`Self::get`] cannot give: a caller that reads the two separately
    /// can record a revision that does not describe what it sent, and will then either repeat a
    /// list or believe it has already sent one it has not.
    #[must_use]
    pub fn snapshot(&self) -> (Vec<SlashCommand>, u64) {
        let held = self.commands.lock().expect("vendor commands poisoned");
        (held.clone(), self.revision.load(Ordering::Acquire))
    }

    /// How many times [`Self::set`] has been called. `0` means never — nothing has been learned.
    #[must_use]
    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }
}

/// The commands in a claude `initialize` response.
///
/// The shape, measured from a recorded handshake
/// (`crates/cadre-claude-sdk/tests/fixtures/recorded/01-basic-turn.jsonl`, deleted in #1182):
///
/// ```json
/// { "commands": [ { "name": "goal", "description": "…", "argumentHint": "<condition>" } ] }
/// ```
///
/// **Every field except `name` is optional and every malformed row is skipped**, which is not
/// defensive habit: the recorded fixture itself contains a `{"_redacted": "..."}` entry, real
/// installations carry plugin commands whose descriptions are whatever a third party wrote, and a
/// handshake that cost the whole list because one row was odd would take the menu with it. A
/// nameless row is the only unusable one, because the name is what a reader types.
///
/// An empty `description` is dropped rather than carried: the client renders the field when it is
/// present, and a row with an empty line under it is worse than a row without one.
#[must_use]
pub fn claude_commands_from_initialize(response: &Value) -> Vec<SlashCommand> {
    let Some(rows) = response.get("commands").and_then(Value::as_array) else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|row| {
            let name = row.get("name").and_then(Value::as_str)?;
            if name.is_empty() {
                return None;
            }
            Some(SlashCommand {
                name: name.to_string(),
                source: SlashCommandSource::Vendor,
                description: non_empty(row.get("description")),
                argument_hint: non_empty(row.get("argumentHint")),
                // A vendor command is never refused by CADRE: it is text, and what the agent does
                // with text is the agent's business.
                refusal: None,
                plugin: None,
            })
        })
        .collect()
}

/// A string field, or `None` when it is absent, not a string, or empty.
fn non_empty(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_shape_a_real_handshake_carries() {
        let commands = claude_commands_from_initialize(&json!({
            "commands": [
                { "name": "goal", "description": "Set a goal", "argumentHint": "<condition>" },
                { "name": "compact", "description": "Compact", "argumentHint": "" },
            ],
        }));
        assert_eq!(commands.len(), 2);
        assert_eq!(commands[0].name, "goal");
        assert_eq!(commands[0].source, SlashCommandSource::Vendor);
        assert_eq!(commands[0].description.as_deref(), Some("Set a goal"));
        assert_eq!(commands[0].argument_hint.as_deref(), Some("<condition>"));
        // An empty hint is an absent hint; the client draws nothing rather than an empty gap.
        assert_eq!(commands[1].argument_hint, None);
    }

    /// The recorded fixture contains one of these, so it is not a hypothetical.
    #[test]
    fn skips_a_row_with_no_name_and_keeps_its_neighbours() {
        let commands = claude_commands_from_initialize(&json!({
            "commands": [
                { "name": "goal" },
                { "_redacted": "79 further entries removed for fixture size" },
                { "name": "" },
                { "name": 7 },
                "not an object",
                { "name": "loop" },
            ],
        }));
        assert_eq!(
            commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            vec!["goal", "loop"],
        );
    }

    #[test]
    fn a_handshake_with_no_commands_yields_none() {
        assert!(claude_commands_from_initialize(&json!({})).is_empty());
        assert!(claude_commands_from_initialize(&json!({ "commands": "no" })).is_empty());
        assert!(claude_commands_from_initialize(&json!({ "commands": [] })).is_empty());
    }

    #[test]
    fn the_memo_starts_empty_and_says_it_has_learned_nothing() {
        let memo = VendorCommands::new();
        assert_eq!(memo.revision(), 0);
        assert!(memo.get().is_empty());
    }

    /// A revision that only moved on a *different* list would leave a re-advertisement unnoticed;
    /// one that moves on every write is what makes "worth re-reading" the question it answers.
    #[test]
    fn every_write_moves_the_revision() {
        let memo = VendorCommands::new();
        let one = vec![SlashCommand {
            name: "goal".into(),
            source: SlashCommandSource::Vendor,
            description: None,
            argument_hint: None,
            refusal: None,
            plugin: None,
        }];
        memo.set(one.clone());
        assert_eq!(memo.revision(), 1);
        assert_eq!(memo.get().len(), 1);

        memo.set(one);
        assert_eq!(memo.revision(), 2);

        // Including a write that empties it — an agent can stop offering what it offered.
        memo.set(Vec::new());
        assert_eq!(memo.revision(), 3);
        assert!(memo.get().is_empty());
    }
}
