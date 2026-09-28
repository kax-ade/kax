//! Drives the Claude Code CLI over its stdio control protocol, from Rust, with no Node.
//!
//! # Why this crate exists
//!
//! `@anthropic-ai/claude-agent-sdk` ships TypeScript and Python and nothing else. It is the
//! **single hard blocker** on a Node-free `cadred`: everything else in the engine has a Rust
//! equivalent or is a direct process spawn, and this does not
//! (`docs/superpowers/specs/2026-08-06-rust-engine-port-evaluation.md` §4.6). Of the five options
//! that spec enumerates, only two make "no Node" true, and both amount to owning this protocol
//! ourselves. This crate is option 1.
//!
//! What it replaces is smaller than the SDK: CADRE uses `query()` in streaming-input mode, one
//! `canUseTool` callback, `setModel`, `interrupt` and `close`. The full surface of
//! `packages/adapter/src/claude/adapter.ts` is 160 lines, and this crate is scoped to exactly that
//! — not to the SDK's ~35 message types, ~37 control subtypes, hooks, in-process MCP servers or
//! elicitation dialogs. Frames outside that scope are carried through, not modelled; see
//! [`wire::CONTRACT`].
//!
//! # What it is honest about
//!
//! The protocol is undocumented and unversioned. Three separate mechanisms try to make drift loud
//! rather than silent, and they prove different things — [`wire`]'s module docs spell out which is
//! which. The short version: **a green `cargo test` proves our parser still agrees with a
//! recording made against `claude 2.1.218`. It does not prove the vendor has not moved.** Only
//! `tests/live.rs`, which runs the real binary, can do that.
//!
//! # Shape of the API
//!
//! ```no_run
//! use cadre_claude_sdk::{ClaudeOptions, Event, PermissionKey, PermissionResult, Session};
//!
//! # async fn example() -> cadre_claude_sdk::Result<()> {
//! // The path is always supplied by the caller — this crate never searches for `claude`.
//! let options = ClaudeOptions::new(r"C:\path\to\claude.exe").cwd(".");
//! let (session, mut events) = Session::spawn(options).await?;
//! session.send_user_message("what changed in this repo today?")?;
//!
//! while let Some(event) = events.next().await {
//!     match event {
//!         // The approval interception point. Answer whenever the decision arrives — from this
//!         // task, from another machine, minutes later. Nothing here holds the request open.
//!         Event::PermissionRequest(ask) => {
//!             let key = PermissionKey::tool_use(ask.tool_use_id());
//!             session.respond_permission(key, PermissionResult::allow())?;
//!         }
//!         // The gate this session was built around is not active. Worth handling explicitly:
//!         // the default options forbid the settings file that usually causes it, so seeing this
//!         // means something the crate cannot exclude — a managed policy — switched it off.
//!         Event::PermissionGateDisabled { permission_mode } => {
//!             eprintln!("refusing to continue: the CLI resolved {permission_mode}");
//!             break;
//!         }
//!         Event::Closed { .. } => break,
//!         _ => {}
//!     }
//! }
//! session.close().await
//! # }
//! ```
//!
//! # Provenance
//!
//! Written for CADRE. Nothing is vendored from
//! <https://github.com/JoaoHenriqueBarbosa/rust-agent-sdk> (MIT), which was read as a reference
//! for how a Rust port can be shaped; where its design and the vendor's own implementations
//! disagreed, the vendor's TypeScript SDK (v0.3.224, read from `sdk.mjs` and `sdk.d.ts`) and the
//! measured behaviour of the real binary won. Two places that mattered: the reference has no
//! handling for `control_cancel_request`, which is measurably sent whenever an interrupt races a
//! pending permission; and it correlates permission answers by a single id, where the wire has two
//! (see [`PermissionKey`]).

#![forbid(unsafe_code)]
#![warn(missing_debug_implementations)]

mod error;
mod options;
mod permission;
mod session;
pub mod tasks;
pub mod wire;

pub use error::{ClaudeError, CwdProblem, Result};
pub use options::ClaudeOptions;
pub use permission::{PermissionCancelReason, PermissionKey, PermissionResult};
pub use session::{
    Event, Events, InterruptReceipt, PermissionRequest, Session, SessionTuning, StopAllReport,
    DEFAULT_CONTROL_TIMEOUT, STOP_SWEEP_BOUND, STOP_SWEEP_ROUNDS,
};
pub use tasks::RunningTask;
pub use wire::{
    ApiMessage, AssistantMessage, CanUseToolRequest, CapabilitySpec, ContentBlock, Direction,
    FrameSpec, Inbound, Message, MessageContent, Provenance, Reliance, ResultMessage,
    SystemMessage, UserMessage, CAPABILITIES, CAPABILITIES_MEASURED_AGAINST, CONTRACT,
    RECORDED_AGAINST,
};
