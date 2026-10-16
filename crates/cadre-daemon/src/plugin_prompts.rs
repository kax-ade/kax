//! Plugin prompts: message templates a person starts from the `/` menu (spec 2026-10-16 "Plugin
//! skills and prompts").
//!
//! The manager knows nothing about plugins, so it asks through this trait, which `cadred` implements
//! from its plugin roster. Two questions, asked in two places: what to add to a session's command
//! list (`state.rs`, and a draft's `commands.list` in `manager.rs`), and what a `session.input`
//! actually says (`ops.rs`), where the expansion replaces the text **before anything else reads it**
//! -- so the `user_message` the daemon logs, the queue that holds it and the turn that delivers it
//! all see one text, and a session rebuilt from the vendor's transcript reads what the live one did.

use cadre_protocol::generated::SlashCommand;

pub trait PluginPrompts: Send + Sync {
    /// The prompts on offer now, as menu entries: `source: vendor` (a client sends them as text) and
    /// `plugin` naming where each came from.
    fn commands(&self) -> Vec<SlashCommand>;

    /// A number that moves whenever [`Self::commands`] may have changed -- a plugin turned on or off,
    /// installed or removed. Compared for inequality only, never ordered.
    fn revision(&self) -> u64;

    /// `text` with its prompt expanded, when it is `/<plugin>:<name>` (and arguments) for a prompt on
    /// offer; `None` for every other text, which is then sent exactly as it was typed.
    fn expand(&self, text: &str) -> Option<String>;
}
