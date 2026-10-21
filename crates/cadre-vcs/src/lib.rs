//! `cadred`'s version-control layer: detect what a project is checked out with, list and create
//! isolated checkouts, and report status — for `git`, for Perforce, and for neither.
//!
//! Ported from `packages/daemon/src/vcs/` (767 non-test lines). The shape is unchanged: a
//! [`provider::VcsProvider`] trait, a [`VcsRegistry`] that picks one by asking each in turn, and
//! one implementation per backend. What changed, and why, is recorded in each module.
//!
//! # This crate is a process driver, not a library binding
//!
//! Every provider shells out and parses stdout. `libgit2` was considered and rejected: a git
//! *worktree* is a porcelain concept whose plumbing equivalent is a directory layout this layer
//! would have to reimplement, `p4` ships no library at all, and mixing an in-process git with an
//! out-of-process p4 means carrying two execution models, two error models and two test seams to
//! avoid one. The TypeScript made the same call, and the port keeps it — which means **the risk
//! in this crate is output parsing**, and that is where the tests are pointed.
//!
//! # The three things that were wrong on the way through
//!
//! Recorded here because they are the reasons this is not a transliteration. Each is argued
//! where it is fixed.
//!
//! 1. **A missing `git` was indistinguishable from a clean repo.** `run.ts` turns any spawn
//!    failure into exit code 0 with empty output, so on a machine with no `git` every project
//!    reports clean, with no worktrees, and no error anywhere. See [`error`].
//! 2. **`git status --porcelain=v1` was parsed without `-z`.** Git quotes any path containing a
//!    space and octal-escapes any non-ASCII one, so the daemon reported files literally named
//!    `"sp ace.txt"` and `"\303\274n\303\257code.txt"` (measured on this machine). See
//!    [`git_provider`].
//! 3. **A merge conflict was detected by matching English prose.** `"CONFLICT"` is a translated
//!    string; under a non-English `git` the branch is not taken and the worktree is left
//!    mid-merge because `git merge --abort` never runs. See [`run::GIT_ENV`] and
//!    [`git_provider::GitProvider::merge`].
//!
//! The Perforce provider is a faithful port instead — its `-ztag` parsing was already pinned,
//! and its defects are numbers rather than formats, so they are listed in
//! [`perforce_provider`] and left in place rather than fixed blind against a depot that does not
//! exist on this machine.
//!
//! # What "tested" means here
//!
//! * The git provider is exercised end-to-end against a **real `git`** in a temp repo
//!   (`tests/git_conformance.rs`, `tests/git_live.rs`) and against **recorded transcripts** of
//!   that same git through the [`run::GitRunner`] seam.
//! * The Perforce provider is exercised entirely through the [`p4_run::P4Runner`] seam, against
//!   output recorded from the TypeScript's own fixtures and from `p4`'s documented `-ztag` form.
//!   No test in this crate requires a depot, and none contacts one.
//! * The [`conformance`] suite is the specification both providers run against, behind the
//!   `conformance` feature.

pub mod error;
pub mod git_provider;
pub mod none_provider;
pub mod p4_run;
pub mod path;
pub mod perforce_provider;
pub mod provider;
pub mod registry;
pub mod repo_root;
pub mod run;

#[cfg(feature = "conformance")]
pub mod conformance;

pub use error::{Result, VcsError};
pub use git_provider::GitProvider;
pub use none_provider::NoneProvider;
pub use p4_run::{P4RunOptions, P4RunResult, P4Runner, RealP4Runner};
pub use perforce_provider::{parse_ztag, PerforceProvider};
pub use provider::{
    CreateWorktreeParams, DetectResult, DiscardVerdict, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};
pub use registry::{VcsDetection, VcsRegistry};
pub use run::{GitRunner, RealGitRunner, RunResult};

use std::sync::Arc;

/// A registry with the providers `cadred` ships, in detection order.
///
/// Order is the contract: `git` is asked first, Perforce second, and `none` is the fallback the
/// registry reaches when neither claims the path. Perforce is *not* asked first for a reason
/// worth writing down — `p4 info` contacts a server, so asking it about a path that turns out to
/// be a git repo costs a network round trip (and, on an unreachable `P4PORT`, a TCP timeout;
/// measured at tens of seconds on this machine) on every detection.
#[must_use]
pub fn default_registry() -> VcsRegistry {
    let mut registry = VcsRegistry::new();
    registry.register(Arc::new(GitProvider::new()));
    registry.register(Arc::new(PerforceProvider::new()));
    registry.register(Arc::new(NoneProvider));
    registry
}
