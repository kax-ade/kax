//! `claude/` — what CADRE knows about the `claude` CLI itself.
//!
//! Resolution, the message vocabulary, normalization, ambient MCP, subagent tracking, and the
//! question translation. **The control-protocol driver that used to live here is gone**: a Node host
//! driving the vendor's own Agent SDK replaced it
//! (`docs/superpowers/plans/2026-10-02-node-claude-agent-sdk-migration.md`), and what remains is the
//! half that is not about speaking the protocol — it is about *which* `claude` runs, what its
//! frames mean, and how a person is asked a question.
//!
//! That split is why this module still exists at all. [`support`] was `adapter.rs`, and the driver
//! around it was most of that file; the helpers were read by the new [`crate::claude_host`] driver
//! and by [`crate::pty`], so they were kept and the driver removed.

pub mod ambient_mcp;
pub mod executable;
pub mod normalize;
pub mod subagents;
pub mod support;
pub mod usage;
pub mod wire;

pub use ambient_mcp::{ambient_mcp_servers, AmbientMcp, ClaudeHome};
pub use executable::{resolve_claude_executable, CLAUDE_PATH_ENV};
pub use normalize::{normalize_claude, normalize_sdk_message};
// `claude_availability` is public because the PTY adapter and a daemon-side report both ask it;
// the rest of `support` is `pub(crate)` and reached by path, because the only callers are inside
// this crate and a public re-export would widen a surface nothing outside it uses.
pub use support::claude_availability;
pub use wire::{ContentBlock, Inbound, Message, SystemMessage};
