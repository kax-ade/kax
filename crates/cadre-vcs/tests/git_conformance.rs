//! The conformance suite, run against a **real `git`** — `git-provider.conformance.test.ts`.
//!
//! This is the only test in the crate that proves the git provider works rather than that its
//! parsers agree with a transcript. It builds a repository on disk, adds and removes a linked
//! worktree, edits a file, and reads the answers back through the same code path the daemon
//! uses.
//!
//! Recorded from the run that produced this file: git 2.53.0.vfs.0.7 on Windows 11, temp root
//! `%TEMP%\cadre-git-conf-<uuid>`.

mod support;

use std::path::{Path, PathBuf};

use cadre_vcs::conformance::{case, run_provider_conformance, ConformanceFixture, Outcome};
use cadre_vcs::provider::VcsProvider;
use cadre_vcs::GitProvider;

struct GitFixture;

#[async_trait::async_trait]
impl ConformanceFixture for GitFixture {
    async fn setup(&self) -> Result<PathBuf, String> {
        let root = support::TempDir::new("cadre-git-conf-")
            .map_err(|error| format!("could not create a temp dir: {error}"))?
            .into_path();
        // Canonicalised once, here, because `git rev-parse --show-toplevel` reports the *real*
        // path: on macOS `$TMPDIR` is under the `/var` symlink and git answers `/private/var`,
        // so a fixture that skips this cannot pass "detects the fixture root" there. (The
        // TypeScript fixture does skip it, which is why its conformance run is Linux/Windows
        // only without anyone having decided that.) The `\\?\` verbatim prefix Windows adds is
        // stripped straight back off, since nothing else in the system spells paths that way.
        let root = std::fs::canonicalize(&root)
            .map(|canonical| strip_verbatim(&canonical))
            .unwrap_or(root);
        support::init_repo(&root);
        Ok(root)
    }

    async fn cleanup(&self, project_path: &Path) -> Result<(), String> {
        std::fs::remove_dir_all(project_path)
            .map_err(|error| format!("could not remove {}: {error}", project_path.display()))
    }
}

fn strip_verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(stripped) => PathBuf::from(stripped),
        None => path.to_path_buf(),
    }
}

#[tokio::test]
async fn git_provider_passes_the_conformance_suite() {
    assert!(
        support::git_available(),
        "this suite requires a real `git` on PATH; a skip here would be indistinguishable from a pass"
    );

    let make_provider = || -> Box<dyn VcsProvider> { Box::new(GitProvider::new()) };
    let report = run_provider_conformance(&make_provider, &GitFixture).await;

    report.assert_no_failures();
    // Every case has to have *run*: a capability flag flipped by accident would otherwise turn
    // the suite green by skipping the half that tests worktrees.
    for name in [
        case::CAPABILITIES,
        case::DETECT_ROOT,
        case::WORKTREE_LIFECYCLE,
        case::CLEAN_THEN_DIRTY,
        case::MODIFIED_FILE,
        case::SUMMARY_AGREES_WITH_FILES,
    ] {
        assert_eq!(
            report.outcome(name),
            Some(&Outcome::Passed),
            "{name} did not run to a pass: {report:?}"
        );
    }
}
