//! `packages/adapter/src`, in Rust: the adapters that drive a vendor CLI and normalize it into
//! `@cadre/protocol` events (DESIGN.md §4.2).
//!
//! # What is here
//!
//! | module | TypeScript it ports |
//! |---|---|
//! | [`pty`] | `pty/` — the daemon-owned terminal binding and its `PreToolUse` approval gate |
//! | [`mirror`] | `mirror/` — the file tailer and the shared transcript vocabulary |
//! | [`claude_tail`], [`codex_tail`] | the read-only transcript mirrors and their normalizers |
//! | [`codex_app_server`] | `codex-app-server/` — JSON-RPC over stdio, the **default** codex driver |
//! | [`claude`] | `claude/` — executable resolution, SDK normalization, and the `sdk`-mode adapter |
//! | [`availability`], [`path_search`], [`queue`], [`types`] | `availability.ts`, `internal/`, `types.ts` |
//! | [`contract`] | *no TypeScript twin* — the adapter boundary split into operations (daemon -> agent) and events (agent -> daemon), which the ACP-alignment design requires and neither tree had |
//! | [`testing`] | `testing/fake.ts` — the scriptable double, re-expressed so a daemon in *another process* can be driven and observed |
//!
//! # Two deliberate omissions, stated so they are not read as gaps
//!
//! ## `codex-sdk` is not ported
//!
//! `packages/adapter/src/codex-sdk/` drives `@openai/codex-sdk`. It is **not** the default codex
//! driver — `DEFAULT_ADAPTER_BY_VENDOR` maps `codex` to `codex-app-server`, which is
//! [`codex_app_server`] here — and the 2026-08-06 Rust-engine evaluation recommends retiring it
//! (option 4: "days, TypeScript, removes one of the two no-Rust-equivalent SDKs"). It also has no
//! Rust equivalent at all: porting it would mean owning a *second* undocumented vendor protocol
//! for a driver that is scheduled for removal and that nothing selects by default.
//!
//! What is ported from that directory is the part `codex-app-server` shares and depends on: the
//! `CADRE_CODEX_PATH` override check, the `PATH` walk, and the vendored-layout sidecar discovery
//! (`codex::executable`). So the default codex path is covered end to end; only the SDK driver is
//! absent, and a caller asking for `--adapter codex-sdk` gets nothing here rather than a stub that
//! pretends.
//!
//! ## `pty/conpty-noise.ts` has nothing to port
//!
//! That file monkey-patches `child_process.fork` so node-pty's `conpty_console_list_agent.js`
//! helper cannot write `Error: AttachConsole failed` onto the daemon's stderr. The helper is a
//! *Node* subprocess that node-pty forks; `portable-pty` closes its ConPTY without forking
//! anything, so the noise does not exist and neither does the patch. Recorded here rather than
//! silently dropped: the absence is a consequence of leaving node-pty behind, and it is one of the
//! measurable wins of doing so.
//!
//! # The one property everything in [`pty`] rests on
//!
//! A `pty` binding's approval gate is a `PreToolUse` hook delivered through `--settings`. Two
//! things can switch it off without switching anything visible off:
//!
//! - `--bare`, which was **measured** suppressing a `--settings`-provided `PreToolUse` hook while
//!   the tool still ran. It is reserved for that reason
//!   ([`cadre_protocol::binding::reserved_cli_flags`]), and the reservation is enforced *upstream*
//!   in the daemon — nothing in this crate filters `cliArgs`, deliberately (see
//!   [`pty::claude_pty_argv`]).
//! - a `--settings` of the caller's own landing after CADRE's, which is why
//!   [`pty::claude_pty_argv`] appends CADRE's last.
//!
//! Everything below that assumes the hook fires — the gate, the deadlines, `respond_permission` —
//! is only as true as those two fences. Said here once rather than repeated at each site.

#![forbid(unsafe_code)]
#![warn(missing_debug_implementations)]

pub mod availability;
pub mod claude;
pub mod claude_tail;
pub mod codex;
pub mod codex_app_server;
pub mod codex_tail;
pub mod contract;
pub mod mirror;
pub mod path_search;
pub mod pty;
pub mod queue;
pub mod testing;
pub mod types;
pub mod version;

pub use availability::{AdapterAvailability, AvailabilityProbe};
pub use version::{Drift, VendorVersion, VersionProbe, VersionReport};
pub use queue::{EventSink, Events};
pub use types::{
    AdapterCapabilities, AgentAdapter, AgentSession, AdapterError, ApprovalDecider, ApprovalScope,
    NormalizedEvent, PtyChannel, SpawnOptions, Subscription,
};
