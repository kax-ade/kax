//! `claude/` — executable resolution, SDK-message normalization, and the `sdk`-mode adapter.
//!
//! The control protocol itself is [`cadre_claude_sdk`]'s and is not restated here; see
//! [`adapter`] for what is left once it is owned elsewhere.

pub mod adapter;
pub mod ambient_mcp;
pub mod executable;
pub mod normalize;
pub mod subagents;

pub use adapter::{claude_availability, ClaudeAdapter};
pub use ambient_mcp::{ambient_mcp_servers, AmbientMcp, ClaudeHome};
pub use executable::{resolve_claude_executable, CLAUDE_PATH_ENV};
pub use normalize::{normalize_claude, normalize_sdk_message};
