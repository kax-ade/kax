//! `cadre-acp` — the Agent Client Protocol client adapter (ACP alignment design, Spec C).
//!
//! CADRE drives an ACP agent over JSON-RPC on stdio and presents it to the daemon as an ordinary
//! [`cadre_adapter::AgentAdapter`], so an ACP session is indistinguishable from a native one at
//! the boundary. The first — and, by D11, the only — vendor in this batch is **Gemini CLI**.
//!
//! # The three things this crate is not
//!
//! **Not a bridge, and not a Node runtime.** D3 is absolute: no Node is bundled and none is
//! downloaded. Gemini CLI *is* Node software, and CADRE spawns it exactly the way it spawns
//! `claude` and `codex` — by its own command name, which the user installed. The resolution is
//! [`cadre_adapter::path_search::resolve_vendor_command`], the same chain Codex uses, including
//! the rule that decides whether npm's `.cmd` shim is launchable by the spawn in hand — for a
//! stdio agent like this one it is, which is what makes an npm install enough. There is no
//! Node-locating code here and there must never be.
//!
//! **Not a second wire implementation.** The official Apache-2.0 SDK owns the framing, the
//! request/response correlation, the cancellation rules and the method table. Nothing here is
//! copied from it, so §4's provenance procedure does not apply — it is a linked dependency, and
//! the obligation is the ordinary one.
//!
//! **Not a take-over route.** D12: a conversation CADRE did not start cannot be adopted for an
//! ACP vendor, and the refusal is `cadre_protocol::binding::takeover_refusal`. The reason is
//! upstream of the protocol — discovery finds sessions by tailing vendor transcript files, and an
//! ACP agent need not write one.
//!
//! # Where to look
//!
//! - [`interop`] — the `initialize` negotiation-and-failure policy and D5's interoperability
//!   matrix; also what CADRE serves an agent (`fs/*` and `terminal/*`: nothing) and why.
//! - [`failure`] — what a person is told when a call fails: the innermost readable message rather
//!   than the envelope, plus the credential diagnosis CADRE owes instead of a login flow it does
//!   not drive.
//! - [`permission`] — ACP offers *options* and a reply selects an `optionId`; CADRE's model is
//!   `allow`/`deny` × `once`/`session`. This resolves one against the other, per the permission
//!   translation matrix §4.3.
//! - [`executable`] — where `gemini` is found, delegating to the shared resolver.
//! - [`normalize`] — v1 `SessionUpdate` → CADRE's normalized event log.
//! - [`adapter`] — the [`cadre_adapter::AgentAdapter`] itself.
//! - `process` — the agent's spawn through `cadre_process`, and its process-group teardown (#1532).
//!
//! # What is verified, and what still is not
//!
//! The first version of this crate shipped with the wire unverified — no `gemini` was installed on
//! the machine it was written on. That has been repaired: `crates/cadre-acp/tests/live_acp.rs`
//! drives a real `gemini --acp` 0.55.1 through `initialize`, `session/new` and a `session/prompt`,
//! and the crate's documented behaviour below was corrected against what it did rather than what
//! `schema/v1` says it would.
//!
//! Still unverified, and named so a reader knows which half is evidence:
//!
//! - **The permission round trip.** `session/request_permission` only arrives when the agent
//!   actually runs a tool, which needs an authenticated agent and a turn. The translation is
//!   tested as a pure function against real option lists ([`permission`]); the *wire* is not.
//! - **A successful turn.** The machine the live run was performed on has no Gemini credentials,
//!   which made the first-run failure path the thing that got measured end to end. Streaming
//!   `agent_message_chunk`s, `tool_call` updates and `usage_update` are normalized from the
//!   schema, not from a captured turn.
//! - **Any agent other than Gemini CLI.** D11 makes that the whole batch, but the interoperability
//!   matrix in [`interop`] still describes one implementation.

#![forbid(unsafe_code)]

pub mod adapter;
pub mod executable;
pub mod failure;
pub mod interop;
pub mod normalize;
pub mod permission;
mod process;

pub use adapter::{GeminiAcpAdapter, GEMINI_ACP_ADAPTER_ID};
pub use failure::{authentication_help, explain, is_cancellation, needs_authentication, readable};
pub use interop::{accept_initialize, AcpPolicy, VersionRefusal, SPOKEN};
