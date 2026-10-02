//! The git provider against **recorded output**, through the [`GitRunner`] seam.
//!
//! These are the cases a real `git` cannot be asked for on demand, which is why the TypeScript
//! has none of them: a machine with no `git` installed, a `git` whose messages are translated,
//! and the exact argv the provider builds. Every transcript here was captured from
//! git 2.53.0.vfs.0.7 on this machine (see the `src/git_provider.rs` module docs for the
//! capture commands) or is stated to be synthetic where no real git could produce it.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{VcsHealth, WorktreeState};
use cadre_vcs::error::VcsError;
use cadre_vcs::provider::{CreateWorktreeParams, MergeParams, RemoveWorktreeParams, VcsProvider};
use cadre_vcs::run::{GitRunner, RunResult};
use cadre_vcs::GitProvider;

type Handler = Box<dyn Fn(&[&str]) -> cadre_vcs::Result<RunResult> + Send + Sync>;

/// Records every invocation and answers from a closure.
struct ScriptedGit {
    calls: Mutex<Vec<Vec<String>>>,
    handler: Handler,
}

impl std::fmt::Debug for ScriptedGit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ScriptedGit")
    }
}

#[async_trait::async_trait]
impl GitRunner for ScriptedGit {
    async fn run(&self, _cwd: &Path, args: &[&str]) -> cadre_vcs::Result<RunResult> {
        self.calls
            .lock()
            .expect("no test panics while holding this")
            .push(args.iter().map(|arg| (*arg).to_string()).collect());
        (self.handler)(args)
    }
}

impl ScriptedGit {
    fn new(
        handler: impl Fn(&[&str]) -> cadre_vcs::Result<RunResult> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        })
    }

    fn calls(&self) -> Vec<Vec<String>> {
        self.calls.lock().expect("lock").clone()
    }

    fn called(&self, prefix: &[&str]) -> bool {
        self.calls()
            .iter()
            .any(|call| call.len() >= prefix.len() && call[..prefix.len()] == *prefix)
    }
}

fn provider_with(runner: &Arc<ScriptedGit>) -> GitProvider {
    GitProvider::with_runner(Arc::clone(runner) as Arc<dyn GitRunner>)
}

fn project() -> PathBuf {
    PathBuf::from(if cfg!(windows) {
        r"C:\project"
    } else {
        "/project"
    })
}

/// A repo with one committed file and nothing else to say.
const CLEAN_STATUS: &str = "";
/// Captured: `git worktree list --porcelain -z` in a single-worktree repo.
const ONE_WORKTREE: &str =
    "worktree /project\0HEAD 04afdfd8fd442dc6269e5f4123b591a93183e929\0branch refs/heads/main\0\0";

// --- the missing-`git` case -------------------------------------------------------------------

/// `run.ts` turns a failed spawn into exit code 0 with empty stdout, so on a machine without
/// `git` the daemon reports every project clean, with no worktrees, and raises nothing. This is
/// that scenario, and it has to be an error.
#[tokio::test]
async fn a_git_that_cannot_be_started_is_an_error_not_a_clean_repo() {
    let runner = ScriptedGit::new(|_| {
        Err(VcsError::Spawn {
            program: "git",
            cwd: PathBuf::from("/project"),
            source: std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"),
        })
    });
    let provider = provider_with(&runner);

    let error = provider
        .status(&project(), None, None)
        .await
        .expect_err("a missing git must not report a clean repo");
    assert!(error.is_spawn_failure(), "unexpected error: {error}");

    let error = provider
        .list_worktrees(&project(), None)
        .await
        .expect_err("a missing git must not report zero worktrees");
    assert!(error.is_spawn_failure(), "unexpected error: {error}");

    let error = provider
        .detect_root(&project())
        .await
        .expect_err("a missing git must not silently decline the path");
    assert!(error.is_spawn_failure(), "unexpected error: {error}");
}

/// …and the registry still falls back to `none`, because "this machine has no git" must not
/// break every project on it. The error is recorded rather than swallowed.
#[tokio::test]
async fn the_registry_falls_back_to_none_and_records_why() {
    let runner = ScriptedGit::new(|_| {
        Err(VcsError::Spawn {
            program: "git",
            cwd: PathBuf::from("/project"),
            source: std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"),
        })
    });
    let mut registry = cadre_vcs::VcsRegistry::new();
    registry.register(Arc::new(provider_with(&runner)));
    registry.register(Arc::new(cadre_vcs::NoneProvider));

    let detection = registry.detect(&project()).await.expect("detect");
    assert_eq!(detection.provider.kind(), "none");
    assert_eq!(detection.detect.root, project());
    assert_eq!(detection.errors.len(), 1, "the reason must survive");
    assert_eq!(detection.errors[0].0, "git");
    assert!(detection.errors[0].1.is_spawn_failure());
}

// --- argument construction --------------------------------------------------------------------

#[tokio::test]
async fn status_always_asks_for_nul_separated_porcelain() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args.first() {
            Some(&"status") => RunResult::ok(CLEAN_STATUS),
            // No upstream, so divergence stops after the first call.
            _ => RunResult::fail("no upstream", 128),
        })
    });
    let provider = provider_with(&runner);
    provider
        .status(&project(), None, None)
        .await
        .expect("status");
    provider
        .file_statuses(&project(), None)
        .await
        .expect("fileStatuses");

    assert!(
        runner.called(&["status", "--porcelain=v1", "-z"]),
        "the -z is the whole quoting fix: {:?}",
        runner.calls()
    );
}

#[tokio::test]
async fn worktree_commands_separate_options_from_paths_and_refs() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args.first() {
            // The branch does not exist yet, so `add` takes the `-b` form.
            Some(&"show-ref") => RunResult::fail("", 1),
            _ => RunResult::ok(""),
        })
    });
    let provider = provider_with(&runner);

    let dest = PathBuf::from("/tmp/wt");
    provider
        .add_worktree(&CreateWorktreeParams {
            project_path: project(),
            git_ref: "feat/x".to_string(),
            base: Some("main".to_string()),
            dest: dest.clone(),
            config: None,
        })
        .await
        .expect("addWorktree");
    provider
        .remove_worktree(&RemoveWorktreeParams {
            project_path: project(),
            worktree_path: dest,
            git_ref: "feat/x".to_string(),
            delete_ref: true,
            force: false,
            config: None,
        })
        .await
        .expect("removeWorktree");

    let calls = runner.calls();
    assert!(
        runner.called(&["show-ref", "--verify", "--quiet", "--", "refs/heads/feat/x"]),
        "{calls:?}"
    );
    assert!(
        runner.called(&["worktree", "add", "-b", "feat/x", "--"]),
        "{calls:?}"
    );
    assert!(runner.called(&["worktree", "remove", "--"]), "{calls:?}");
    assert!(
        runner.called(&["branch", "-D", "--", "feat/x"]),
        "{calls:?}"
    );
}

#[tokio::test]
async fn an_existing_branch_is_checked_out_rather_than_recreated() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args.first() {
            Some(&"show-ref") => RunResult::ok(""),
            _ => RunResult::ok(""),
        })
    });
    let provider = provider_with(&runner);
    provider
        .add_worktree(&CreateWorktreeParams {
            project_path: project(),
            git_ref: "feat/x".to_string(),
            base: Some("main".to_string()),
            dest: PathBuf::from("/tmp/wt"),
            config: None,
        })
        .await
        .expect("addWorktree");

    let add = runner
        .calls()
        .into_iter()
        .find(|call| call.first().map(String::as_str) == Some("worktree") && call[1] == "add")
        .expect("an add call");
    assert_eq!(add, vec!["worktree", "add", "--", "/tmp/wt", "feat/x"]);
}

// --- parsing through the provider ---------------------------------------------------------------

#[tokio::test]
async fn a_conflicted_worktree_reports_conflict_even_when_only_au_is_present() {
    // `AU` — added by us — is one of the four unmerged codes `statusState` in the TypeScript does
    // not test for, so the summary there says "dirty" while the file list says "conflicted".
    let runner = ScriptedGit::new(|args| {
        Ok(match args.first() {
            Some(&"status") => RunResult::ok("AU f.txt\0"),
            _ => RunResult::fail("", 128),
        })
    });
    let provider = provider_with(&runner);
    let status = provider
        .status(&project(), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Conflict);
    assert_eq!(status.changed_files, 1);
}

#[tokio::test]
async fn divergence_prefers_the_upstream_and_falls_back_to_the_base() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args {
            ["status", ..] => RunResult::ok(""),
            ["rev-parse", .., "@{upstream}"] => RunResult::ok("origin/main\n"),
            // Captured shape: `<behind>\t<ahead>`.
            ["rev-list", ..] => RunResult::ok("2\t5\n"),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);
    let status = provider
        .status(&project(), None, None)
        .await
        .expect("status");
    assert_eq!((status.ahead, status.behind), (Some(5), Some(2)));
    assert!(
        runner.called(&[
            "rev-list",
            "--left-right",
            "--count",
            "@{upstream}...HEAD",
            "--"
        ]),
        "{:?}",
        runner.calls()
    );

    // With no upstream, the caller's base is used instead.
    let runner = ScriptedGit::new(|args| {
        Ok(match args {
            ["status", ..] => RunResult::ok(""),
            ["rev-parse", .., "@{upstream}"] => RunResult::fail("no upstream", 128),
            ["rev-list", ..] => RunResult::ok("0\t3\n"),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);
    let status = provider
        .status(&project(), Some("main"), None)
        .await
        .expect("status");
    assert_eq!((status.ahead, status.behind), (Some(3), Some(0)));
    assert!(
        runner.called(&["rev-list", "--left-right", "--count", "main...HEAD", "--"]),
        "{:?}",
        runner.calls()
    );
}

#[tokio::test]
async fn no_upstream_and_no_base_leaves_ahead_and_behind_unset() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args.first() {
            Some(&"status") => RunResult::ok(""),
            _ => RunResult::fail("no upstream", 128),
        })
    });
    let provider = provider_with(&runner);
    let status = provider
        .status(&project(), None, None)
        .await
        .expect("status");
    assert_eq!((status.ahead, status.behind), (None, None));
    assert!(
        !runner.called(&["rev-list"]),
        "there is nothing to compare against"
    );
}

// --- the locale case ----------------------------------------------------------------------------

/// A conflicted merge whose message is **not** in English. The TypeScript's
/// `message.includes("CONFLICT")` is false here, so it returns `{ok: false}` without conflict
/// and — the part that matters — without running `git merge --abort`, stranding the user's
/// worktree mid-merge. The transcript is synthetic (this Git for Windows build ships no message
/// catalogs, so no local git can produce it); the German text is from git's own `de.po`
/// msgstr for `"Automatic merge failed; fix conflicts and then commit the result."`.
#[tokio::test]
async fn a_translated_conflict_is_still_detected_and_aborted() {
    // The worktree is clean until the merge runs and conflicts — the transition is the signal,
    // so a fake that reports `UU` from the start would be testing a different situation (the
    // "a merge was already in progress" case below).
    let merged = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let runner = ScriptedGit::new(move |args| {
        Ok(match args {
            ["worktree", "list", ..] => RunResult::ok(ONE_WORKTREE),
            ["merge", "--abort"] => RunResult::ok(""),
            ["merge", ..] => {
                merged.store(true, std::sync::atomic::Ordering::SeqCst);
                RunResult::new(
                    "Automatischer Merge fehlgeschlagen; beheben Sie die Konflikte und committen \
                     Sie dann das Ergebnis.\n",
                    "",
                    1,
                )
            }
            // The structural signal, which no translation touches.
            ["status", ..] => RunResult::ok(if merged.load(std::sync::atomic::Ordering::SeqCst) {
                "UU f.txt\0"
            } else {
                ""
            }),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);

    let result = provider
        .merge(&MergeParams {
            project_path: project(),
            worktree_path: project(),
            git_ref: "feat/z".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");

    assert!(!result.ok && result.conflict, "{result:?}");
    assert!(
        runner.called(&["merge", "--abort"]),
        "the worktree must not be left mid-merge: {:?}",
        runner.calls()
    );
}

/// And a merge that failed for a reason that is not a conflict must **not** be aborted — there
/// is no merge in progress to abort, and doing it anyway would report a second, confusing
/// failure.
#[tokio::test]
async fn a_non_conflict_failure_is_not_aborted() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args {
            ["worktree", "list", ..] => RunResult::ok(ONE_WORKTREE),
            // Measured: `git merge nosuchref` exits 1, same as a conflict.
            ["merge", ..] => {
                RunResult::new("merge: nosuchref - not something we can merge\n", "", 1)
            }
            ["status", ..] => RunResult::ok(""),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);

    let result = provider
        .merge(&MergeParams {
            project_path: project(),
            worktree_path: project(),
            git_ref: "nosuchref".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");
    assert!(!result.ok && !result.conflict, "{result:?}");
    assert!(
        !runner.called(&["merge", "--abort"]),
        "{:?}",
        runner.calls()
    );
}

/// A worktree that was *already* mid-merge must not have that merge aborted by a request that
/// git refused to start. Structural conflict detection makes this reachable in a way the
/// TypeScript's prose match does not: git's refusal ("You have not concluded your merge") leaves
/// unmerged entries present, so a check of the *state* says conflict while a check of the
/// *transition* says the entries were there before we arrived.
#[tokio::test]
async fn a_merge_refused_because_one_is_already_in_progress_is_not_aborted() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args {
            ["worktree", "list", ..] => RunResult::ok(ONE_WORKTREE),
            // Unmerged both before and after: the user's own half-resolved merge.
            ["status", ..] => RunResult::ok("UU f.txt\0"),
            ["merge", ..] => RunResult::fail(
                "error: Merging is not possible because you have unmerged files.\n\
                 fatal: Exiting because of an unresolved conflict.",
                128,
            ),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);

    let result = provider
        .merge(&MergeParams {
            project_path: project(),
            worktree_path: project(),
            git_ref: "feat/z".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");

    assert!(!result.ok, "{result:?}");
    assert!(
        !result.conflict,
        "the pre-existing conflict is not this merge's: {result:?}"
    );
    assert!(
        !runner.called(&["merge", "--abort"]),
        "aborting here destroys a resolution in progress: {:?}",
        runner.calls()
    );
}

/// If the abort itself fails, the worktree is still mid-merge and the caller has to know. The
/// TypeScript discards that result entirely.
#[tokio::test]
async fn an_abort_that_fails_is_reported_in_the_conflict_message() {
    let runner = ScriptedGit::new(|args| {
        Ok(match args {
            ["worktree", "list", ..] => RunResult::ok(ONE_WORKTREE),
            ["merge", "--abort"] => RunResult::fail("fatal: could not remove MERGE_HEAD", 128),
            ["merge", ..] => RunResult::new("CONFLICT (content): Merge conflict in f.txt\n", "", 1),
            // Clean before, unmerged after: this merge caused it.
            ["status", ..] => RunResult::ok(""),
            _ => RunResult::fail("", 1),
        })
    });
    let provider = provider_with(&runner);

    let result = provider
        .merge(&MergeParams {
            project_path: project(),
            worktree_path: project(),
            git_ref: "feat/z".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");

    assert!(result.conflict, "{result:?}");
    let message = result.message.unwrap_or_default();
    assert!(
        message.contains("git merge --abort failed"),
        "the caller must learn the worktree is still mid-merge: {message:?}"
    );
}

/// The merge runs in the worktree that has `into` checked out, not in the project root — merging
/// into a branch that is checked out elsewhere fails outright in git otherwise.
#[tokio::test]
async fn merge_runs_where_the_target_ref_is_checked_out() {
    let seen: Arc<Mutex<Vec<PathBuf>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&seen);

    #[derive(Debug)]
    struct CwdRecorder {
        seen: Arc<Mutex<Vec<PathBuf>>>,
    }

    #[async_trait::async_trait]
    impl GitRunner for CwdRecorder {
        async fn run(&self, cwd: &Path, args: &[&str]) -> cadre_vcs::Result<RunResult> {
            self.seen.lock().expect("lock").push(cwd.to_path_buf());
            Ok(match args {
                ["worktree", "list", ..] => RunResult::ok(
                    "worktree /project\0branch refs/heads/main\0\0\
                     worktree /elsewhere/wt\0branch refs/heads/release\0\0",
                ),
                ["merge", ..] => RunResult::ok(""),
                _ => RunResult::fail("", 1),
            })
        }
    }

    let provider = GitProvider::with_runner(Arc::new(CwdRecorder { seen: recorder }));
    let result = provider
        .merge(&MergeParams {
            project_path: project(),
            worktree_path: project(),
            git_ref: "feat/x".to_string(),
            into: "release".to_string(),
            config: None,
        })
        .await
        .expect("merge");
    assert!(result.ok);
    assert_eq!(
        seen.lock().expect("lock").last().map(PathBuf::as_path),
        Some(cadre_vcs::path::normalize("/elsewhere/wt").as_path())
    );
}

// --- the smaller commands -------------------------------------------------------------------

#[tokio::test]
async fn detect_root_declines_when_git_says_this_is_not_a_repo() {
    let runner = ScriptedGit::new(|_| {
        Ok(RunResult::fail(
            "fatal: not a git repository (or any of the parent directories): .git",
            128,
        ))
    });
    assert!(provider_with(&runner)
        .detect_root(&project())
        .await
        .expect("detectRoot")
        .is_none());
}

#[tokio::test]
async fn default_ref_falls_back_to_main_on_a_detached_head() {
    // `git symbolic-ref --short HEAD` exits 128 with "ref HEAD is not a symbolic ref" when HEAD
    // is detached (git 2.53). The provider answers "main" — a lie the TypeScript also tells, and
    // one the provider contract gives it no way to avoid.
    let runner = ScriptedGit::new(|_| {
        Ok(RunResult::fail(
            "fatal: ref HEAD is not a symbolic ref",
            128,
        ))
    });
    assert_eq!(
        provider_with(&runner)
            .default_ref(&project(), None)
            .await
            .expect("defaultRef"),
        "main"
    );
}

#[tokio::test]
async fn health_is_always_ok_because_git_needs_no_server() {
    let runner = ScriptedGit::new(|_| Ok(RunResult::ok("")));
    assert_eq!(
        provider_with(&runner)
            .health(&project(), None)
            .await
            .expect("health"),
        VcsHealth::Ok
    );
}
