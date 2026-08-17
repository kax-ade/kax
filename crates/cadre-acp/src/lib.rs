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
//! the rule that a `.cmd` shim on `PATH` cannot be spawned without a shell. There is no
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
//! - [`permission`] — ACP offers *options* and a reply selects an `optionId`; CADRE's model is
//!   `allow`/`deny` × `once`/`session`. This resolves one against the other, per the permission
//!   translation matrix §4.3.
//! - [`executable`] — where `gemini` is found, delegating to the shared resolver.
//! - [`normalize`] — v1 `SessionUpdate` → CADRE's normalized event log.
//! - [`adapter`] — the [`cadre_adapter::AgentAdapter`] itself.
//!
//! # What is unverified
//!
//! **No `gemini` was installed on the machine this was written on**, so no live handshake, no
//! live turn and no live permission round trip has been observed. Every pure decision below is
//! tested; the wire is not. Stated here rather than at the bottom of a report because a reader
//! reaching for this crate needs to know which half is evidence.

#![forbid(unsafe_code)]

pub mod adapter;
pub mod executable;
pub mod interop;
pub mod normalize;
pub mod permission;

pub use adapter::{GeminiAcpAdapter, GEMINI_ACP_ADAPTER_ID};
pub use interop::{accept_initialize, AcpPolicy, VersionRefusal, SPOKEN};
