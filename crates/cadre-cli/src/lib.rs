//! `cadre` — the command-line interface, and the process the daemon runs inside.
//!
//! # One binary, not two
//!
//! `cadred` is a library; this crate owns `main` and produces a single `cadre` executable
//! containing every verb *and* the daemon. The port design records the reasoning and the precedents
//! (Caddy's `run`/`start`/admin-socket split is the close analogue; Docker's client/daemon split is
//! a consequence of its usual deployment rather than a law), and it also records the cost this buys
//! into: on Windows a running `.exe` **cannot be deleted or overwritten** — measured, `delete a
//! running .exe: Access is denied` / `rename a running .exe: ok` — so the upgrade path must
//! rename-then-replace, and a running daemon keeps executing the old image until restarted. That is
//! why `cadre restart` is part of the upgrade story rather than a convenience.
//!
//! # The module map, against the TypeScript being ported
//!
//! | this crate | `packages/cli/src/…` |
//! |---|---|
//! | [`approve`] | the `--approve-hook` dispatch `cadred`'s `main.rs` carried, made exact |
//! | [`autostart`] | `daemon-control/autostart.ts` + `autostart-artifacts.ts` |
//! | [`cli`] | `cli.ts`'s verb dispatch, daemon half |
//! | [`up`] | `cli.ts`'s `runUp` |
//! | [`control`] | `daemon-control/control.ts` |
//! | [`probe`] | `daemon-control/probe.ts` |
//! | [`errors`] | `daemon-control/errors.ts` |
//! | [`error_file`] | `daemon-control/error-file.ts` |
//! | [`log_sink`] | `daemon-control/log-sink.ts` |
//! | [`format`] | `cli.ts`'s `formatDaemonStatus` |
//! | [`panic_hook`] | nothing — the Node CLI died with a stack trace (#750) |
//! | [`uninstall`] | nothing — removal was the installer's problem (#750) |
//! | [`exe`] | replaces `daemon-control/engine.ts` — see that module for the decision |
//! | [`verbs`] | `cli.ts`'s client half, plus `fanout.ts`, `format.ts`, `session-client.ts` and `run.ts` |
//!
//! What has **no** counterpart here is `daemon-control/engine.ts` (379 lines locating a Node
//! interpreter) and `spawn.ts`'s `EngineCommand` plumbing: a static binary is its own runtime.
//! [`exe`] is what replaces both, and it is one function.
//!
//! # What is not ported yet
//!
//! `users`, `share`, `bindings` and `logout`. Named rather than stubbed. Until they land the
//! TypeScript CLI still ships and still answers them, which is also what makes every verb here
//! differentially checkable against its original.
//!
//! `bindings` and `logout` are the two halves of `pair.ts` that PR 4 did not need: they read and
//! remove binding files rather than writing them, and `cadred::paths::read_bindings` deliberately
//! does not reproduce `readBindings`' legacy-`relay.json` migration (it declines to synthesise a
//! binding id rather than guess one). Porting them means settling that first.

// `deny` rather than `forbid`, for **one** call site: `control::without_inheritable_stdio` needs
// `SetHandleInformation`, which `std` does not expose on stable, to stop a detached daemon
// inheriting the caller's stdout pipe and hanging it forever (measured — see that function).
// `forbid` cannot be relaxed locally, which is its point; the cost of keeping it here would be a
// production hang in the desktop app's Start button.
#![deny(unsafe_code)]
// `errors::Failure` is 144 bytes — three `String`s and two cold `Option`s — which trips
// `result_large_err`'s 128-byte threshold. The lint is about copying a fat `Err` along a hot path;
// every `Result<_, Failure>` here is a **verb outcome**, constructed at most once per process
// immediately before the process prints it and exits. Boxing it, or boxing `PortConflict` to squeak
// under the threshold, would distort a type whose whole job is to be read by a human in order to
// satisfy a cost that is not paid.
#![allow(clippy::result_large_err)]

pub mod approve;
pub mod autostart;
pub mod boot_watch;
pub mod cli;
pub mod control;
pub mod error_file;
pub mod errors;
pub mod exe;
pub mod format;
pub mod log_sink;
pub mod mirror;
pub mod panic_hook;
pub mod plugin_job;
pub mod probe;
pub mod stall_watch;
pub mod uninstall;
pub mod up;
pub mod usage;
pub mod verbs;
