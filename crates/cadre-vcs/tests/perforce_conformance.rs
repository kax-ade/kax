//! The conformance suite, run against the Perforce provider — which has **never been run
//! before**.
//!
//! `perforce-provider.conformance.test.ts` wires the suite up behind `CADRE_LIVE_P4=1` and
//! supplies a fixture factory whose entire body is `throw new Error("provide a live p4 fixture
//! via env when CADRE_LIVE_P4=1")`. Nothing in the repository sets that variable, so the suite
//! has always reported as a clean skip. That is the failure mode a skip-shaped API invites, and
//! it is why [`run_provider_conformance`] here returns a report you have to assert against.
//!
//! # What this test is, and what it is not
//!
//! There is no depot on this machine, so the `p4` process boundary is replaced by [`FakeDepot`],
//! which answers `-ztag` transcripts. **That fences the provider's parsing and command
//! construction, not Perforce's behaviour.** The fake is written to model p4's semantics rather
//! than to make the suite pass — specifically:
//!
//! * `p4 opened` lists files opened *for* edit, so a file changed on disk without `p4 edit`
//!   does not appear in it. (Normal on an `allwrite` client, and the exact thing the
//!   conformance case does.)
//! * `p4 status` is reconcile's preview, so that same file *does* appear there.
//! * `p4 sync -n` prints `File(s) up-to-date.` — untagged prose — when there is nothing to sync.
//!
//! Those three are p4 semantics, taken from its documented behaviour, not measurements: this
//! machine's `p4` reaches no server. A fake that instead reported the edited file as open would
//! have made the suite green and proved nothing, which is the temptation being resisted here.
//!
//! The outcome, asserted below: every case passes bar the worktree lifecycle, which is skipped
//! for want of worktree isolation.
//!
//! # This file used to assert a failure, and that is the point of it
//!
//! Until issue #244 was fixed, `reports clean then dirty status` **failed** here: `status` counted
//! only `p4 opened`, so the unopened edit the fake models left the workspace reported as clean
//! while `fileStatuses` reported the same file as modified — defect 4 in
//! `src/perforce_provider.rs`. `status` now reads the same rows `fileStatuses` does
//! (`PerforceProvider::local_changes`), so the case passes, and the assertion that used to demand
//! a recorded failure is gone.
//!
//! The fake needed no change to catch it: `opened_rows` returns only what `p4 edit` opened —
//! nothing, since the conformance suite opens nothing — and `reconcile` diffs the disk against the
//! last submit, which is exactly "edited on disk, not opened". Reverting
//! `local_changes` out of `status` puts both `reports clean then dirty status` and
//! `status does not contradict fileStatuses` back to `Failed` against this same fake.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

mod support;

use cadre_vcs::conformance::{case, run_provider_conformance, ConformanceFixture, Outcome};
use cadre_vcs::p4_run::{P4RunOptions, P4Runner};
use cadre_vcs::provider::VcsProvider;
use cadre_vcs::{PerforceProvider, RunResult};

/// A `p4` that answers from a directory on disk plus a little state.
#[derive(Debug, Default)]
struct FakeDepot {
    inner: Mutex<DepotState>,
}

#[derive(Debug, Default)]
struct DepotState {
    /// The client root, set when the fixture is built.
    root: Option<PathBuf>,
    /// Path (relative) to content, as of the last submit. Reconcile compares against this.
    submitted: BTreeMap<String, String>,
    /// Files opened via `p4 edit`/`p4 add`. Nothing in the conformance suite opens anything,
    /// which is the whole point.
    opened: Vec<(String, String)>,
}

impl FakeDepot {
    fn reset(&self, root: &Path, submitted: BTreeMap<String, String>) {
        let mut state = self.inner.lock().expect("lock");
        state.root = Some(root.to_path_buf());
        state.submitted = submitted;
        state.opened.clear();
    }

    fn root(&self) -> PathBuf {
        self.inner
            .lock()
            .expect("lock")
            .root
            .clone()
            .expect("the fixture sets the root before any case runs")
    }

    /// `p4 -ztag info`, with the fields the provider reads.
    fn info(&self) -> String {
        let root = self.root();
        format!(
            "... clientRoot {}\n... serverAddress ssl:fake:1666\n... userName tester\n\
             ... clientName fake-ws\n... clientStream //depot/dev\n",
            root.display()
        )
    }

    /// `p4 -ztag status` — reconcile's preview of what is different on disk.
    fn reconcile(&self) -> String {
        let state = self.inner.lock().expect("lock");
        let root = state.root.clone().expect("root");
        let mut out = String::new();
        for (name, submitted) in &state.submitted {
            let path = root.join(name);
            let Ok(current) = std::fs::read_to_string(&path) else {
                out.push_str(&format!(
                    "... clientFile {}\n... action delete\n\n",
                    path.display()
                ));
                continue;
            };
            if &current != submitted {
                out.push_str(&format!(
                    "... clientFile {}\n... action edit\n\n",
                    path.display()
                ));
            }
        }
        out
    }

    fn opened_rows(&self) -> String {
        let state = self.inner.lock().expect("lock");
        let root = state.root.clone().expect("root");
        state
            .opened
            .iter()
            .map(|(name, action)| {
                format!(
                    "... clientFile {}\n... action {action}\n\n",
                    root.join(name).display()
                )
            })
            .collect()
    }
}

#[async_trait::async_trait]
impl P4Runner for FakeDepot {
    async fn run(&self, args: &[&str], _options: &P4RunOptions) -> cadre_vcs::Result<RunResult> {
        Ok(match args {
            ["-ztag", "info"] | ["info"] => RunResult::ok(self.info()),
            ["login", "-s"] => RunResult::ok("User tester ticket expires in 11 hours.\n"),
            ["-ztag", "opened", ..] => RunResult::ok(self.opened_rows()),
            ["-ztag", "status"] => RunResult::ok(self.reconcile()),
            // p4 exits non-zero with untagged prose when there is nothing to resolve.
            ["-ztag", "resolve", "-n"] => RunResult::fail("/ws - no file(s) to resolve.\n", 1),
            ["-ztag", "changes", "-s", "shelved"] => RunResult::ok(""),
            ["-ztag", "sync", "-n"] => RunResult::ok("File(s) up-to-date.\n"),
            // Anything the suite does not reach: succeed silently rather than invent output.
            _ => RunResult::ok(""),
        })
    }
}

struct PerforceFixture {
    depot: Arc<FakeDepot>,
}

#[async_trait::async_trait]
impl ConformanceFixture for PerforceFixture {
    async fn setup(&self) -> Result<PathBuf, String> {
        let root = support::TempDir::new("cadre-p4-conf-")
            .map_err(|error| format!("could not create a temp dir: {error}"))?
            .into_path();
        std::fs::write(root.join(cadre_vcs::conformance::FIXTURE_FILE), "1\n")
            .map_err(|error| format!("could not write the fixture file: {error}"))?;
        self.depot.reset(
            &root,
            BTreeMap::from([(
                cadre_vcs::conformance::FIXTURE_FILE.to_string(),
                "1\n".to_string(),
            )]),
        );
        Ok(root)
    }

    async fn cleanup(&self, project_path: &Path) -> Result<(), String> {
        std::fs::remove_dir_all(project_path)
            .map_err(|error| format!("could not remove {}: {error}", project_path.display()))
    }
}

#[tokio::test]
async fn perforce_conformance_records_which_cases_the_provider_actually_passes() {
    let depot = Arc::new(FakeDepot::default());
    let for_provider = Arc::clone(&depot);
    let make_provider = move || -> Box<dyn VcsProvider> {
        Box::new(PerforceProvider::with_runner(
            Arc::clone(&for_provider) as Arc<dyn P4Runner>
        ))
    };

    let report = run_provider_conformance(
        &make_provider,
        &PerforceFixture {
            depot: Arc::clone(&depot),
        },
    )
    .await;

    assert_eq!(report.outcome(case::CAPABILITIES), Some(&Outcome::Passed));
    assert_eq!(report.outcome(case::DETECT_ROOT), Some(&Outcome::Passed));
    assert_eq!(
        report.outcome(case::MODIFIED_FILE),
        Some(&Outcome::Passed),
        "fileStatuses reads `p4 status`, so it sees the edit"
    );

    // Perforce isolates with a *workspace*, so the git-shaped worktree lifecycle does not apply.
    // Asserted rather than ignored: this is the case the TypeScript's capability gate skips, and
    // a skip nobody looks at is how the whole Perforce suite came to be dead.
    assert!(
        matches!(
            report.outcome(case::WORKTREE_LIFECYCLE),
            Some(Outcome::Skipped(_))
        ),
        "{report:?}"
    );

    // Issue #244, formerly a recorded failure here. The fake edits a tracked file on disk without
    // opening it, so it appears in `p4 status` and not in `p4 opened`; `status` reads both now, so
    // the workspace it reports is the one `fileStatuses` describes.
    assert_eq!(
        report.outcome(case::CLEAN_THEN_DIRTY),
        Some(&Outcome::Passed),
        "an unopened local edit must not report clean: {report:?}"
    );
    assert_eq!(
        report.outcome(case::SUMMARY_AGREES_WITH_FILES),
        Some(&Outcome::Passed),
        "{report:?}"
    );

    // Nothing left failing, said once more the way the git suite says it — so that a case turning
    // red is a failure of the provider rather than a mismatch with a list of names above.
    report.assert_no_failures();
}
