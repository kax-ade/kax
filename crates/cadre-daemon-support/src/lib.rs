//! The parts of `packages/daemon/src` that do not need the session state machine.
//!
//! `manager.ts` is 2,000 lines of interlocking state and is not here. What *is* here is
//! everything it depends on that can be reasoned about alone:
//!
//! | module | TypeScript | what it answers |
//! | --- | --- | --- |
//! | [`liveness`] | `liveness.ts`, `liveness-codex.ts` | is something else executing this conversation? |
//! | [`mirror`] | `mirror-discovery.ts` | which human-started transcripts exist, and are they growing? |
//! | [`projects`] | `projects/` | which repositories and worktrees does this daemon know? |
//! | [`conversation`] | `conversation/` | the durable conversation/binding rows, and the transcript vault |
//! | [`session_meta`] | — | what has a person named or filed away? |
//!
//! [`session_meta`] has no TypeScript original: the Done gesture was designed against this port, and
//! `session.rename` grew durable alongside it. It lives here rather than in `cadre-daemon` for the
//! reason every module above does — it needs none of the session state machine, and the manager
//! consumes it through a trait. Its rows live in [`conversation`]'s database rather than a file of
//! their own, because one class of per-session user data should have one home.
//!
//! # The seams where the manager used to be
//!
//! Two of these modules call into `SessionManager` in the TypeScript. Rather than port a
//! stub of it, each dependency is a trait the composition root implements:
//!
//! * [`mirror::MirrorManager`] — the six methods `MirrorDiscovery` actually calls
//!   (`isClaimed`, `markModified`, `markStatus`, `registerDeferredMirror`, `dropMirror`,
//!   `refreshLiveness`). Nothing else about the manager is visible from here.
//! * [`projects::ProjectEventSink`] — `ProjectManager`'s `onEvent` fan-out and the `ReplyContext`
//!   it answers commands through.
//!
//! That is not decoration for testability. The TypeScript's `mirror-discovery.test.ts` builds a
//! *real* `SessionManager` for every case, which is why those tests are slow and why a manager
//! change reds them; here the same cases run against a recording fake in microseconds, and a
//! failure can only be discovery's.
//!
//! # Ownership and mutation
//!
//! The TypeScript objects mutate themselves behind a shared reference — `probe.refresh()` and
//! `probe.occupantOf()` are called on one instance from several places, and `MirrorDiscovery`'s
//! interval fires into the same object a caller is holding. The port keeps that shape with
//! interior mutability (`Mutex` / `RwLock`) rather than threading `&mut self` through, because
//! `&mut self` would force the callers to serialise on the *outside*, which is a different
//! concurrency contract wearing the same method names.

pub mod antigravity;
pub mod app_titles;
pub mod claude_commands;
pub mod conversation;
pub mod home;
pub mod liveness;
pub mod loopback_peer;
pub mod mirror;
pub mod mirror_entry;
pub mod mirror_title;
pub mod owner_only;
pub mod power;
pub mod projects;
pub mod session_meta;
pub mod timestamps;
pub mod timing;
pub mod turn_attribution;
#[cfg(windows)]
pub mod win_cred;
#[cfg(windows)]
pub mod win_fs;
#[cfg(windows)]
pub mod win_job;

#[cfg(test)]
mod testing;
