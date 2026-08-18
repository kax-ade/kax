//! The provider conformance suite — `packages/daemon/src/vcs/conformance.ts`.
//!
//! This is the specification: whatever a `VcsProvider` is, it is a thing that passes these
//! cases, and both providers run the identical bodies. It lives in the library rather than in a
//! test file for the same reason `conformance.ts` does — Rust integration tests are separate
//! binaries, and a case written in one of them is a case the other silently does not run.
//!
//! # How this differs from the TypeScript, and why
//!
//! **Cases return failures instead of asserting.** `conformance.ts` uses `expect()`, so a case
//! body is welded to vitest. Here a case is `async fn(...) -> Result<(), String>`, and the test
//! binary is what turns a failure into a panic. That buys two things: the suite can be run
//! outside a test harness (a live-provider smoke check on a real machine is the obvious use),
//! and cleanup can be ordinary control flow instead of a `catch`.
//!
//! **Skips are values, not `it.skip`.** [`run_provider_conformance`] returns a
//! [`ConformanceReport`] naming every case and its outcome, so a caller can assert *which* cases
//! ran. The failure mode this closes is real and is present in the TypeScript today: Perforce's
//! conformance file supplies a fixture factory that throws, behind a `CADRE_LIVE_P4=1` gate
//! nothing sets, so the Perforce suite reports as skipped-and-fine forever. A report you have to
//! assert against makes "nothing ran" a thing you have to write down.
//!
//! **The teardown rule is ported exactly**, because the comment on it in `conformance.ts` is
//! load-bearing. `try { body } finally { clean }` reports the *cleanup's* failure when both fail,
//! so the assertion that actually broke is replaced by an `EBUSY` from a virus scanner, and the
//! habit that teaches is re-running until green. [`run_then_clean`] gives the body's failure
//! priority and only surfaces a cleanup failure when the body had nothing to say.

use std::path::{Path, PathBuf};

use cadre_protocol::generated::{FileEntryStatus, VcsIsolation, WorktreeState};

use crate::path::paths_equal;
use crate::provider::{CreateWorktreeParams, RemoveWorktreeParams, VcsProvider};

/// A per-case fixture: build a project the provider should recognise, and take it away again.
///
/// One fixture per case, as in the TypeScript — cases mutate the working tree, and sharing one
/// would make "reports clean then dirty" depend on whether "classifies a modified file" ran
/// first.
#[async_trait::async_trait]
pub trait ConformanceFixture: Send + Sync {
    /// Create the project and return its path.
    async fn setup(&self) -> Result<PathBuf, String>;
    /// Remove it. Called even when the case failed.
    async fn cleanup(&self, project_path: &Path) -> Result<(), String>;
}

/// What happened to one case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Passed,
    /// Skipped because the provider's capabilities say the case does not apply, with the reason.
    Skipped(&'static str),
    Failed(String),
}

/// One case's verdict.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaseResult {
    pub name: &'static str,
    pub outcome: Outcome,
}

/// Every case's verdict, in the order the suite ran them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConformanceReport {
    pub provider_kind: String,
    pub cases: Vec<CaseResult>,
}

impl ConformanceReport {
    #[must_use]
    pub fn outcome(&self, name: &str) -> Option<&Outcome> {
        self.cases
            .iter()
            .find(|case| case.name == name)
            .map(|case| &case.outcome)
    }

    #[must_use]
    pub fn failures(&self) -> Vec<&CaseResult> {
        self.cases
            .iter()
            .filter(|case| matches!(case.outcome, Outcome::Failed(_)))
            .collect()
    }

    /// Panic unless every case passed or was skipped. The bridge from "a report" to "a test".
    ///
    /// # Panics
    ///
    /// When any case failed; the message names every failure, because fixing them one run at a
    /// time is how a suite this slow wastes an afternoon.
    pub fn assert_no_failures(&self) {
        let failures = self.failures();
        assert!(
            failures.is_empty(),
            "{} conformance failures: {}",
            self.provider_kind,
            failures
                .iter()
                .map(|case| match &case.outcome {
                    Outcome::Failed(why) => format!("\n  - {}: {why}", case.name),
                    _ => unreachable!("filtered to failures"),
                })
                .collect::<String>()
        );
    }
}

/// The name of every case, so a caller can assert on a report without stringly-typing it twice.
pub mod case {
    pub const CAPABILITIES: &str = "advertises self-consistent capabilities";
    pub const DETECT_ROOT: &str = "detects the fixture root";
    pub const WORKTREE_LIFECYCLE: &str = "adds, lists, and removes a worktree";
    pub const CLEAN_THEN_DIRTY: &str = "reports clean then dirty status";
    pub const MODIFIED_FILE: &str = "classifies a modified file";
    pub const SUMMARY_AGREES_WITH_FILES: &str = "status does not contradict fileStatuses";
}

/// Run the whole suite against a provider.
///
/// `make_provider` is called once per case, mirroring `makeProvider()` in the TypeScript: a
/// provider that cached state across cases would otherwise pass by remembering.
pub async fn run_provider_conformance(
    make_provider: &(dyn Fn() -> Box<dyn VcsProvider> + Sync),
    fixture: &dyn ConformanceFixture,
) -> ConformanceReport {
    let sample = make_provider();
    let capabilities = sample.capabilities();
    let supports_worktrees =
        capabilities.isolation == VcsIsolation::Worktree && capabilities.branches;
    let supports_file_status = capabilities.file_status;

    let mut cases = Vec::new();

    cases.push(CaseResult {
        name: case::CAPABILITIES,
        outcome: outcome(capabilities_are_self_consistent(sample.as_ref())),
    });

    cases.push(CaseResult {
        name: case::DETECT_ROOT,
        outcome: outcome(with_fixture(make_provider, fixture, detects_the_fixture_root).await),
    });

    cases.push(CaseResult {
        name: case::WORKTREE_LIFECYCLE,
        outcome: if supports_worktrees {
            outcome(with_fixture(make_provider, fixture, worktree_lifecycle).await)
        } else {
            Outcome::Skipped("the provider does not advertise branch-capable worktree isolation")
        },
    });

    for (name, body) in [
        (
            case::CLEAN_THEN_DIRTY,
            reports_clean_then_dirty as CaseBody,
        ),
        (case::MODIFIED_FILE, classifies_a_modified_file as CaseBody),
        (
            case::SUMMARY_AGREES_WITH_FILES,
            summary_agrees_with_files as CaseBody,
        ),
    ] {
        cases.push(CaseResult {
            name,
            outcome: if supports_file_status {
                outcome(with_fixture(make_provider, fixture, body).await)
            } else {
                Outcome::Skipped("the provider does not advertise file status")
            },
        });
    }

    ConformanceReport {
        provider_kind: sample.kind().to_string(),
        cases,
    }
}

/// A case body: gets a fresh provider and a fresh project path.
type CaseBody = fn(
    Box<dyn VcsProvider>,
    PathBuf,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<(), String>> + Send>,
>;

fn outcome(result: Result<(), String>) -> Outcome {
    match result {
        Ok(()) => Outcome::Passed,
        Err(why) => Outcome::Failed(why),
    }
}

async fn with_fixture(
    make_provider: &(dyn Fn() -> Box<dyn VcsProvider> + Sync),
    fixture: &dyn ConformanceFixture,
    body: CaseBody,
) -> Result<(), String> {
    let provider = make_provider();
    let project_path = fixture.setup().await?;
    let outcome = body(provider, project_path.clone()).await;
    finish(outcome, fixture.cleanup(&project_path).await)
}

/// The body's failure wins; a cleanup failure is reported only when the body had none.
///
/// See the module docs. This is `runThenClean` from `conformance.ts`, and the reason it is not
/// simply a `Drop` guard is the same reason it is not `finally` there: a `Drop` that cannot
/// return a value has to either swallow the teardown failure or panic during unwinding.
pub fn finish(body: Result<(), String>, cleanup: Result<(), String>) -> Result<(), String> {
    match (body, cleanup) {
        (Err(body), _) => Err(body),
        (Ok(()), cleanup) => cleanup,
    }
}

/// Also public: the same rule, for a case that owns a second resource (see
/// [`worktree_lifecycle`], whose worktree lives *outside* everything the fixture cleans up).
pub async fn run_then_clean<Body, Clean>(body: Body, clean: Clean) -> Result<(), String>
where
    Body: std::future::Future<Output = Result<(), String>>,
    Clean: std::future::Future<Output = Result<(), String>>,
{
    let body = body.await;
    finish(body, clean.await)
}

fn capabilities_are_self_consistent(provider: &dyn VcsProvider) -> Result<(), String> {
    let capabilities = provider.capabilities();
    if provider.kind().is_empty() {
        return Err("kind is empty".to_string());
    }
    if provider.ref_kind().is_empty() {
        return Err("refKind is empty".to_string());
    }
    if capabilities.merge {
        if !capabilities.branches {
            return Err("merge is advertised without branches".to_string());
        }
        if capabilities.isolation == VcsIsolation::None {
            return Err("merge is advertised with no isolation".to_string());
        }
    }
    if capabilities.stage && !capabilities.file_status {
        return Err("stage is advertised without fileStatus".to_string());
    }
    Ok(())
}

fn detects_the_fixture_root(
    provider: Box<dyn VcsProvider>,
    project_path: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move {
        let detected = provider
            .detect_root(&project_path)
            .await
            .map_err(|error| format!("detectRoot failed: {error}"))?
            .ok_or_else(|| "detectRoot did not claim the fixture".to_string())?;
        if paths_equal(&detected.root, &project_path) {
            Ok(())
        } else {
            Err(format!(
                "detectRoot returned {} for a fixture at {}",
                detected.root.display(),
                project_path.display()
            ))
        }
    })
}

fn worktree_lifecycle(
    provider: Box<dyn VcsProvider>,
    project_path: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move {
        let git_ref = format!("conf/add-{}", unique_suffix());
        // A *sibling* of the project, so it is outside everything the fixture's cleanup owns.
        // The provider's own `removeWorktree` is the only thing that deletes it on the happy
        // path, so a failed assertion before that line would strand an entire checkout in the
        // machine's temp directory — permanently, since nothing sweeps it. Hence the second
        // cleanup, exactly as in the TypeScript.
        let dest = project_path
            .parent()
            .unwrap_or(Path::new("."))
            .join(format!("wt-{}", unique_suffix()));

        let body = async {
            let worktree = provider
                .add_worktree(&CreateWorktreeParams {
                    project_path: project_path.clone(),
                    git_ref: git_ref.clone(),
                    base: Some("main".to_string()),
                    dest: dest.clone(),
                    config: None,
                })
                .await
                .map_err(|error| format!("addWorktree failed: {error}"))?;
            if !worktree.git_ref.contains(&git_ref) {
                return Err(format!(
                    "addWorktree reported ref {:?}, which does not contain {git_ref:?}",
                    worktree.git_ref
                ));
            }
            if !lists_dest(&*provider, &project_path, &dest).await? {
                return Err(format!(
                    "listWorktrees does not include {} after addWorktree",
                    dest.display()
                ));
            }
            provider
                .remove_worktree(&RemoveWorktreeParams {
                    project_path: project_path.clone(),
                    worktree_path: dest.clone(),
                    git_ref: git_ref.clone(),
                    delete_ref: true,
                    config: None,
                })
                .await
                .map_err(|error| format!("removeWorktree failed: {error}"))?;
            if lists_dest(&*provider, &project_path, &dest).await? {
                return Err(format!(
                    "listWorktrees still includes {} after removeWorktree",
                    dest.display()
                ));
            }
            Ok(())
        };

        run_then_clean(body, async {
            remove_dir_all_if_present(&dest).await
        })
        .await
    })
}

async fn lists_dest(
    provider: &dyn VcsProvider,
    project_path: &Path,
    dest: &Path,
) -> Result<bool, String> {
    Ok(provider
        .list_worktrees(project_path, None)
        .await
        .map_err(|error| format!("listWorktrees failed: {error}"))?
        .iter()
        .any(|entry| paths_equal(&entry.path, dest)))
}

fn reports_clean_then_dirty(
    provider: Box<dyn VcsProvider>,
    project_path: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move {
        let before = provider
            .status(&project_path, None, None)
            .await
            .map_err(|error| format!("status failed: {error}"))?;
        if before.state != WorktreeState::Clean {
            return Err(format!(
                "a freshly built fixture reports {:?}, not clean",
                before.state
            ));
        }

        write_fixture_file(&project_path).await?;

        let after = provider
            .status(&project_path, None, None)
            .await
            .map_err(|error| format!("status failed: {error}"))?;
        if after.state != WorktreeState::Dirty {
            return Err(format!(
                "after editing a tracked file the provider reports {:?}, not dirty",
                after.state
            ));
        }
        if after.changed_files <= 0 {
            return Err(format!(
                "after editing a tracked file the provider reports {} changed files",
                after.changed_files
            ));
        }
        Ok(())
    })
}

fn classifies_a_modified_file(
    provider: Box<dyn VcsProvider>,
    project_path: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move {
        write_fixture_file(&project_path).await?;
        let files = provider
            .file_statuses(&project_path, None)
            .await
            .map_err(|error| format!("fileStatuses failed: {error}"))?;
        match files.iter().find(|file| file.path == FIXTURE_FILE) {
            Some(file) if file.status == FileEntryStatus::Modified => Ok(()),
            Some(file) => Err(format!(
                "{FIXTURE_FILE} is reported as {:?}, not modified",
                file.status
            )),
            None => Err(format!(
                "{FIXTURE_FILE} is missing from fileStatuses: {files:?}"
            )),
        }
    })
}

/// The two answers a provider gives about one workspace have to say the same thing.
///
/// Not in the TypeScript suite, and the reason it is here is that its absence hid a bug for the
/// entire life of the Perforce provider: `status` asked `p4` a narrower question than
/// `fileStatuses` did, so a workspace with an unopened local edit reported
/// `{ state: "clean", changedFiles: 0 }` while `fileStatuses` reported that very file as modified
/// (issue #244, and defect 1 in `perforce_provider`'s docs before it). Nothing surfaced the
/// disagreement, because nothing asked the two questions together.
///
/// The check is deliberately the *contradiction*, not equality of counts. A provider is free to
/// count differently from its own file list — git's `changedFiles` happens to equal
/// `fileStatuses().len()`, but a provider that reported staged and unstaged copies of one path
/// would not, and that is not a defect. What is a defect is either half claiming there is nothing
/// to lose while the other half names something:
///
/// * a non-clean file in `fileStatuses` with `state: "clean"` or `changedFiles: 0` — the
///   dangerous direction, since `state` is what callers use to decide a workspace is safe to act
///   on;
/// * `changedFiles > 0` with nothing non-clean in `fileStatuses` — harmless by comparison, and
///   checked anyway because it means one of the two is reading the wrong thing. A provider that
///   can count a class of change it cannot enumerate would trip this; that is intended, since a
///   count with no list behind it is the same defect pointing the other way.
///
/// A pure consistency check would pass a provider that saw *nothing* — two silences agree — so it
/// starts by requiring that the edit the fixture just made was noticed at all. [`case::MODIFIED_FILE`]
/// asserts the stronger version of that, on the same fixture; this case repeats the weak form so
/// that it cannot go green by seeing nothing when read on its own.
fn summary_agrees_with_files(
    provider: Box<dyn VcsProvider>,
    project_path: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move {
        write_fixture_file(&project_path).await?;

        let status = provider
            .status(&project_path, None, None)
            .await
            .map_err(|error| format!("status failed: {error}"))?;
        let files = provider
            .file_statuses(&project_path, None)
            .await
            .map_err(|error| format!("fileStatuses failed: {error}"))?;

        let changed: Vec<_> = files
            .iter()
            .filter(|file| file.status != FileEntryStatus::Clean)
            .collect();

        if changed.is_empty() && status.changed_files == 0 {
            return Err(format!(
                "neither status nor fileStatuses noticed the edit to {FIXTURE_FILE}: \
                 status {status:?}, files {files:?}"
            ));
        }

        if !changed.is_empty() && status.state == WorktreeState::Clean {
            return Err(format!(
                "status says clean while fileStatuses reports {} changed file(s): {changed:?}",
                changed.len()
            ));
        }
        if !changed.is_empty() && status.changed_files <= 0 {
            return Err(format!(
                "status reports {} changed files while fileStatuses reports {}: {changed:?}",
                status.changed_files,
                changed.len()
            ));
        }
        if changed.is_empty() && status.changed_files > 0 {
            return Err(format!(
                "status reports {} changed files while fileStatuses reports none: {files:?}",
                status.changed_files
            ));
        }
        Ok(())
    })
}

/// The file every fixture commits and every status case edits.
pub const FIXTURE_FILE: &str = "a.txt";

async fn write_fixture_file(project_path: &Path) -> Result<(), String> {
    tokio::fs::write(project_path.join(FIXTURE_FILE), "2\n")
        .await
        .map_err(|error| format!("could not edit {FIXTURE_FILE}: {error}"))
}

async fn remove_dir_all_if_present(path: &Path) -> Result<(), String> {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("could not remove {}: {error}", path.display())),
    }
}

/// A per-case unique token, standing in for `randomUUID()`.
///
/// Nanoseconds plus a process-wide counter rather than a `uuid` dependency: this is library code
/// and the only requirement is that two cases in one run cannot collide, which a monotonic
/// counter guarantees outright.
fn unique_suffix() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos() as u64);
    format!(
        "{nanos:x}-{:x}",
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bodys_failure_wins_over_the_cleanups() {
        // The whole point of `runThenClean`: a teardown EBUSY must not replace the assertion.
        assert_eq!(
            finish(Err("assertion".into()), Err("EBUSY".into())),
            Err("assertion".to_string())
        );
        assert_eq!(finish(Ok(()), Err("EBUSY".into())), Err("EBUSY".to_string()));
        assert_eq!(finish(Ok(()), Ok(())), Ok(()));
    }

    #[test]
    fn unique_suffixes_do_not_repeat() {
        assert_ne!(unique_suffix(), unique_suffix());
    }
}
