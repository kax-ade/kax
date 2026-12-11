//! Request/response correlation over a line-delimited JSON transport, for any vendor.
//!
//! # Why this is not under `codex_app_server/`
//!
//! It was, and that path was the only thing Codex-specific about it. Read the two files: `Transport`
//! is `send`/`recv`/`close` over `serde_json::Value`, `JsonRpcClient` correlates ids and answers,
//! and `JsonRpcMessage` is `Request`/`Notification`/`Response`. Nothing Codex-shaped crosses either
//! one — the coupling was four error strings, and those are fixed.
//!
//! **Correction, and the reason this paragraph is not the whole story:** `protocol.rs` also carried
//! the Codex approval vocabulary (`APPROVAL_METHODS` / `is_approval_method`), which only
//! `codex_app_server` calls. It stays here rather than moving, because it *is* JSON-RPC method
//! vocabulary and a second vendor's methods belong beside it; a Claude session never matches one,
//! since its approvals arrive as `can_use_tool` on the host's own channel.
//!
//! It moved when the Claude host needed the same thing
//! (`docs/superpowers/plans/2026-10-02-node-claude-agent-sdk-migration.md`, Task 4). Writing a
//! second correlation layer would have meant re-deriving the parts that are easy to get wrong —
//! pending-request lifetime, cancellation on drop, what happens to waiters when the transport ends
//! — and those are written and tested here already.
//!
//! # What a vendor supplies
//!
//! A [`Transport`]. That is the whole extension point, and it is deliberately an abstract trait
//! rather than a pipe: it is what lets a whole session be driven with no child process, which is
//! how the permission and handshake tests run on a machine with no vendor CLI installed.

pub mod client;
pub mod protocol;

pub use client::{ClientHandlers, JsonRpcClient, ScriptedTransport, Transport};
pub use protocol::{is_approval_method, JsonRpcMessage, APPROVAL_METHODS};
