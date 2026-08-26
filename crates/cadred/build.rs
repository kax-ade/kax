//! Stamp the daemon with the **source revision** it was built from (#451).
//!
//! # Why this file exists at all
//!
//! `cadre --version` and `daemon.info` both report `CARGO_PKG_VERSION`, which is `0.1.0` and has
//! never been bumped. So has `PROTOCOL_VERSION`. A daemon built three weeks ago therefore reports
//! byte-identical strings to one built a minute ago, and a client comparing them detects nothing —
//! which is how a feature that had merged came to be reported "missing" five times in one session
//! while the running daemon quietly predated it.
//!
//! # Why a commit and not a build timestamp
//!
//! A build timestamp moves whenever *anything* is rebuilt: relinking after an unrelated crate
//! changed, a clean checkout, a CI cache miss. It reports churn, and a diagnostic that fires on
//! churn is one people learn to ignore — which is worse than no diagnostic. A commit moves only
//! when the code moves, which is the question actually being asked.
//!
//! It is also the reproducible-build-safe choice, without having to care whether this repository
//! reproduces today: two builds of the same revision stamp identically, so nothing here makes an
//! artifact depend on *when* it was produced.
//!
//! # When it produces nothing
//!
//! No git, no `.git`, or a `git` that errors: both variables are set to the empty string and
//! `cadred::build_stamp()` reads that as `None`. A build from a source tarball genuinely has no
//! revision to name, and the honest answer is silence — `daemon.info.result.build` is optional for
//! exactly this reason, and every reader treats absence as "did not say" rather than as a fault.
//!
//! # The freshness problem, and how the watches solve it
//!
//! Emitting any `rerun-if-changed` replaces cargo's default (rerun when any file in the package
//! changed) — which is what we want, because these values do not depend on this package's files at
//! all. They depend on where HEAD points. A stale stamp would under-report the revision and so make
//! a *current* daemon look stale, which is a false positive in the one direction that matters, so
//! the watch set is chosen to cover every way HEAD's commit can change:
//!
//! - `HEAD` itself — changes on `git checkout` and on any detached-HEAD move.
//! - the loose ref `HEAD` points at — changes on `git commit`, `git reset`, `git pull`.
//! - `packed-refs` — the same, for a repository whose refs have been packed.
//!
//! `git rev-parse --git-path` is what resolves these, rather than joining `.git/` by hand: in a
//! **worktree** (which is how this repository is usually developed) `HEAD` lives in
//! `.git/worktrees/<name>/` while the refs live in the common `.git/`, and only git knows that.

use std::path::PathBuf;
use std::process::Command;

fn main() {
    let (commit, committed_at) = stamp().unwrap_or_default();
    // Always emitted, even empty: `env!` in lib.rs is a compile error for an unset variable, and a
    // build outside a checkout must still compile.
    println!("cargo:rustc-env=CADRE_BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=CADRE_BUILD_COMMITTED_AT={committed_at}");
    let watched = watched_paths();
    for path in &watched {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    // How many of those watches were actually established, so the *staleness* of the stamp is a
    // testable property rather than one you find out about weeks later.
    //
    // Nothing else can observe this: a build script that silently stops watching git keeps emitting
    // a stamp, just an increasingly old one, and the only symptom is a false "your engine is stale"
    // against a daemon that is perfectly current. `build_stamp_tests` asserts this is non-zero in a
    // checkout, which is exactly the condition that fails if the watches are dropped.
    println!("cargo:rustc-env=CADRE_BUILD_WATCHED={}", watched.len());
}

/// `(abbreviated sha, RFC 3339 commit date)`, or `None` when git cannot answer.
fn stamp() -> Option<(String, String)> {
    // `%h` and `%cI` in one invocation: two calls could straddle a checkout and stamp a sha with
    // another commit's date.
    let out = git(&["log", "-1", "--format=%h%n%cI"])?;
    let mut lines = out.lines();
    let commit = lines.next()?.trim().to_string();
    let committed_at = lines.next()?.trim().to_string();
    if commit.is_empty() || committed_at.is_empty() {
        return None;
    }
    Some((commit, committed_at))
}

/// The files whose contents decide what {@link stamp} answers. Missing ones are dropped: naming a
/// path that does not exist makes cargo re-run this script on every build for no gain.
fn watched_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut watch = |candidate: Option<String>| {
        if let Some(raw) = candidate {
            let path = PathBuf::from(raw.trim());
            if path.is_file() {
                paths.push(path);
            }
        }
    };
    watch(git(&["rev-parse", "--git-path", "HEAD"]));
    // The branch HEAD points at, when it points at one. Detached HEAD has no symbolic ref, and
    // needs none: the `HEAD` file above already holds the sha in that case.
    if let Some(reference) = git(&["symbolic-ref", "-q", "HEAD"]) {
        watch(git(&["rev-parse", "--git-path", reference.trim()]));
    }
    watch(git(&["rev-parse", "--git-path", "packed-refs"]));
    paths
}

/// Run `git` in this crate's directory, returning trimmed stdout on success.
///
/// Every failure mode — git absent, not a repository, a non-zero exit — is one `None`, because the
/// caller does the same thing for all of them: stamp nothing.
fn git(args: &[&str]) -> Option<String> {
    let dir = std::env::var("CARGO_MANIFEST_DIR").ok()?;
    let out = Command::new("git").args(args).current_dir(dir).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}
