//! Plain shell terminals for `cadred` — the Rust port of `packages/daemon/src/shell/`.
//!
//! A shell terminal is a **panel that runs a shell, not an agent**
//! (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md`). It has its own cwd, it
//! resizes, several exist per project, opening one costs nothing, and it is bound to no
//! conversation at all — which is why it is a second terminal feature rather than a setting on the
//! first.
//!
//! # If you read one module, read [`authorizer`]
//!
//! This crate spawns shells on behalf of remote parties, so it is a security boundary, and
//! [`authorizer`] is where the boundary is. Its header states the threat model *including the two
//! controls that are unenforceable*, which is what keeps the rest of the argument honest: against a
//! same-user adversary a shell adds no capability, and everything here is for the case that is
//! different — a **collaborator**, for whom a shell is a real escalation.
//!
//! Two other modules exist because a *port* is where a boundary breaks:
//!
//! - [`cwd`] — what a client-supplied working directory is allowed to be, decided against a
//!   re-runnable measurement (`examples/cwd-probe.rs`) of what Rust and Node each actually do with
//!   twelve spellings on Windows. The finding that drove it: `.` opens the shell in the *daemon's*
//!   directory on both runtimes while `ShellInfo.cwd` reports `.` to every viewer.
//! - [`env`] — the environment allowlist's stated intent, expressed as rules a test can run.
//!   `cadre_adapter::SHELL_ENV_ALLOWLIST` is the list that executes; its intent lives in prose, and
//!   prose does not run.
//!
//! # Shape
//!
//! ```no_run
//! use std::sync::Arc;
//! use cadre_protocol::generated::Role;
//! use cadre_shell::ShellManager;
//!
//! # fn demo(bytes: cadre_shell::bytes::ShellBytesFactory) {
//! let shells = ShellManager::builder(
//!     // No default: a role resolver omitted would be a policy decided by omission.
//!     Arc::new(|_| Some(Role::Owner)),
//!     bytes,
//! )
//! .default_cwd(Arc::new(|| String::from(r"C:\src\project")))
//! .build();
//! # }
//! ```
//!
//! # What is not ported, and why the gap is named rather than stubbed
//!
//! `packages/daemon/src/pty/{bridge,ring}.ts` — the coalescing window, the backpressure policy and
//! the retained ring. That subsystem is **shared with the agent PTY path**, so a copy inside a
//! shell-only crate would fork three mechanisms whose whole value is that there is one of each.
//! [`bytes::ShellBytes`] is the seam it implements when it is ported; the ordering rule the manager
//! depends on and cannot enforce (dispose flushes, before anybody is told the terminal ended) is
//! stated on that trait, which is the one place an implementer will see it.
//!
//! Wiring into `cadred`'s command dispatch is likewise not here: [`ShellManager::handle`] takes a
//! `ClientCommand` and a `ReplyContext` and answers every `shell.*` member of the union, which is
//! the whole of what the daemon has to call.

#![forbid(unsafe_code)]

pub mod authorizer;
#[cfg(any(windows, test))]
mod boot_time;
pub mod bytes;
pub mod cwd;
pub mod env;
pub mod manager;
pub mod registry;
pub mod reply_commands;
mod timestamps;

pub use authorizer::{
    authorize_shell, owns_terminal, ElevationProbe, ShellAuthorizerDeps, ShellDecision,
    ShellDenialReason, ShellRequester, ShellRoleResolver,
};
pub use bytes::{
    RealShellProcess, ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellProcess, ShellSink,
};
pub use cwd::{check_cwd, CwdRefusal};
pub use env::{allowlist_violations, shell_env_allowlist, AllowlistViolation};
pub use manager::{
    RetiredTerminal, ShellLimits, ShellManager, ShellManagerBuilder, DEFAULT_MAX_SHELLS_GLOBAL,
    DEFAULT_MAX_SHELLS_PER_PRINCIPAL, DEFAULT_MAX_SHELLS_PER_PROJECT, DEFAULT_SHELL_COLS,
    DEFAULT_SHELL_OPEN_BURST, DEFAULT_SHELL_OPEN_WINDOW_MS, DEFAULT_SHELL_ROWS,
};
pub use registry::{
    image_matches, ShellProcessRecord, ShellProcessRegistry, ShellProcessRegistryDeps,
    BOOT_TOLERANCE_MS,
};

#[cfg(test)]
#[path = "manager_tests.rs"]
mod manager_tests;

#[cfg(test)]
#[path = "live_tests.rs"]
mod live_tests;
