//! `perforce-provider.test.ts`, ported: the provider against recorded `p4 -ztag` output.
//!
//! **No test here contacts a depot, and none can.** The `p4` on this machine points at an
//! unreachable `P4PORT` (`p4 -ztag info` blocks until a TCP timeout, measured at tens of
//! seconds), which is a fair model of the machine any CI would run this on. Every transcript is
//! either copied from the TypeScript's own fixtures — they are the closest thing to a recording
//! that exists, having been written against a real depot when the provider was — or is `p4`'s
//! documented `-ztag` shape. Where a transcript is neither, it says so.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{FileEntryStatus, VcsHealth, WorktreeState};
use cadre_vcs::p4_run::{P4RunOptions, P4Runner};
use cadre_vcs::provider::{CreateWorktreeParams, MergeParams, VcsProvider};
use cadre_vcs::{PerforceProvider, RunResult};

type Handler = Box<dyn Fn(&[&str], &P4RunOptions) -> RunResult + Send + Sync>;

/// Records every invocation, including the stdin the provider supplies for `p4 client -i`.
struct ScriptedP4 {
    calls: Mutex<Vec<(Vec<String>, Option<String>)>>,
    handler: Handler,
}

impl std::fmt::Debug for ScriptedP4 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ScriptedP4")
    }
}

#[async_trait::async_trait]
impl P4Runner for ScriptedP4 {
    async fn run(&self, args: &[&str], options: &P4RunOptions) -> cadre_vcs::Result<RunResult> {
        self.calls.lock().expect("lock").push((
            args.iter().map(|arg| (*arg).to_string()).collect(),
            options.input.clone(),
        ));
        Ok((self.handler)(args, options))
    }
}

impl ScriptedP4 {
    fn new(
        handler: impl Fn(&[&str], &P4RunOptions) -> RunResult + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        })
    }

    fn argv(&self) -> Vec<Vec<String>> {
        self.calls
            .lock()
            .expect("lock")
            .iter()
            .map(|(args, _)| args.clone())
            .collect()
    }

    fn input_for(&self, prefix: &[&str]) -> Option<String> {
        self.calls
            .lock()
            .expect("lock")
            .iter()
            .find(|(args, _)| args.len() >= prefix.len() && args[..prefix.len()] == *prefix)
            .and_then(|(_, input)| input.clone())
    }
}

fn provider(runner: &Arc<ScriptedP4>) -> PerforceProvider {
    PerforceProvider::with_runner(Arc::clone(runner) as Arc<dyn P4Runner>)
}

fn ws() -> PathBuf {
    PathBuf::from("/ws")
}

const OK: fn(&str) -> RunResult = |stdout| RunResult::ok(stdout.to_string());

/// From `perforce-provider.test.ts`; the field names are `p4 -ztag info`'s.
const INFO: &str = "... clientRoot /ws\n... serverAddress ssl:host:1666\n... userName alice\n\
                    ... clientName ws1\n... clientStream //depot/dev\n";

#[test]
fn advertises_perforce_capabilities() {
    let runner = ScriptedP4::new(|_, _| OK(""));
    let provider = provider(&runner);
    assert_eq!(provider.kind(), "perforce");
    assert_eq!(provider.ref_kind(), "stream");
    assert_eq!(
        provider.capabilities().isolation,
        cadre_protocol::generated::VcsIsolation::Workspace
    );
    assert!(provider.capabilities().needs_connection);
    assert!(provider.capabilities().branches);
}

#[tokio::test]
async fn health_distinguishes_logged_in_expired_and_unreachable() {
    let logged_in = ScriptedP4::new(|args, _| {
        if args.first() == Some(&"login") {
            OK("User alice ticket expires in 11 hours.")
        } else {
            OK("")
        }
    });
    assert_eq!(
        provider(&logged_in)
            .health(&ws(), None)
            .await
            .expect("health"),
        VcsHealth::Ok
    );

    let expired = ScriptedP4::new(|args, _| {
        if args.first() == Some(&"login") {
            RunResult::fail("Your session has expired, please login again.", 1)
        } else {
            OK("")
        }
    });
    assert_eq!(
        provider(&expired)
            .health(&ws(), None)
            .await
            .expect("health"),
        VcsHealth::Unauthenticated
    );

    let down = ScriptedP4::new(|_, _| RunResult::fail("Connect to server failed", 1));
    assert_eq!(
        provider(&down).health(&ws(), None).await.expect("health"),
        VcsHealth::Unreachable
    );
}

#[tokio::test]
async fn detect_root_reads_client_root_and_config_from_p4_info() {
    let runner = ScriptedP4::new(|args, _| match args {
        ["-ztag", "info"] => OK(INFO),
        _ => OK(""),
    });
    let detected = provider(&runner)
        .detect_root(Path::new("/ws/sub/dir"))
        .await
        .expect("detectRoot")
        .expect("the path is inside the client root");

    assert_eq!(runner.argv()[0], vec!["-ztag", "info"]);
    assert_eq!(detected.root, PathBuf::from("/ws"));
    let config = detected.config.expect("perforce stashes a config");
    assert_eq!(config["stream"], "//depot/dev");
    assert_eq!(config["port"], "ssl:host:1666");
    assert_eq!(config["user"], "alice");
    assert_eq!(config["client"], "ws1");
}

/// A path *outside* the client root is not this provider's, even though `p4 info` answered.
/// The TypeScript checks this too; it is the difference between "there is a p4 client on this
/// machine" and "this project is in it".
#[tokio::test]
async fn detect_root_declines_a_path_outside_the_client_root() {
    let runner = ScriptedP4::new(|_, _| OK(INFO));
    assert!(provider(&runner)
        .detect_root(Path::new("/elsewhere"))
        .await
        .expect("detectRoot")
        .is_none());
}

#[tokio::test]
async fn list_worktrees_returns_the_client_stream_as_the_primary_worktree() {
    let runner = ScriptedP4::new(|_, _| OK("... clientRoot /ws\n... clientStream //depot/dev\n"));
    let worktrees = provider(&runner)
        .list_worktrees(&ws(), None)
        .await
        .expect("listWorktrees");
    assert_eq!(worktrees.len(), 1);
    assert_eq!(worktrees[0].git_ref, "//depot/dev");
    assert_eq!(worktrees[0].path, PathBuf::from("/ws"));
    assert!(worktrees[0].is_primary);
}

#[tokio::test]
async fn status_reports_dirty_with_an_open_file_count() {
    let opened = "... depotFile //depot/dev/a.txt\n... action edit\n... clientFile /ws/a.txt\n";
    let runner = ScriptedP4::new(move |args, _| {
        if args.len() >= 2 && args[0] == "-ztag" && args[1] == "opened" {
            OK(opened)
        } else {
            OK("")
        }
    });
    let status = provider(&runner)
        .status(&ws(), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Dirty);
    assert_eq!(status.changed_files, 1);
}

/// Defect 3 from `src/perforce_provider.rs`, pinned: `p4 sync -n` prints one line of prose when
/// there is nothing to sync, and the fallback line count turns it into `behind: 1`. Recorded so
/// that whoever fixes it has to delete a test that says what it was.
#[tokio::test]
async fn an_up_to_date_workspace_reports_behind_one() {
    let runner = ScriptedP4::new(|args, _| {
        if args.len() >= 2 && args[0] == "-ztag" && args[1] == "sync" {
            // `p4 sync -n` on an up-to-date client. Untagged prose, even under `-ztag`.
            OK("File(s) up-to-date.\n")
        } else {
            OK("")
        }
    });
    let status = provider(&runner)
        .status(&ws(), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Clean);
    assert_eq!(
        status.behind,
        Some(1),
        "an up-to-date workspace should be behind 0; this is the recorded defect"
    );
}

/// Defect 1, fixed: a file opened in a *numbered* changelist counts. `status` used to ask
/// `p4 opened -c default`, which the server filters the numbered change out of, while
/// `fileStatuses` asked plain `p4 opened` and saw it — so the summary said clean about a workspace
/// its own file list said had an open file.
///
/// The fake keeps the `-c default` filtering it always had, so this test still fails if `status`
/// goes back to asking the narrower question.
#[tokio::test]
async fn a_file_opened_in_a_numbered_changelist_counts_towards_status() {
    let opened_numbered = "... clientFile /ws/a.txt\n... action edit\n... change 4711\n";
    let runner = ScriptedP4::new(move |args, _| {
        match args {
            // `-c default` filters the numbered change out — the real server does this, and the
            // fake reproduces it rather than pretending.
            ["-ztag", "opened", "-c", "default"] => OK(""),
            ["-ztag", "opened"] => OK(opened_numbered),
            _ => OK(""),
        }
    });
    let provider = provider(&runner);
    let status = provider.status(&ws(), None, None).await.expect("status");
    let files = provider
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");

    assert_eq!(status.state, WorktreeState::Dirty);
    assert_eq!(status.changed_files, 1);
    assert_eq!(files.len(), 1, "and the file list agrees");
    assert_eq!(
        status.summary.as_deref(),
        Some("1 open in a pending changelist")
    );
    assert!(
        !runner
            .argv()
            .iter()
            .any(|args| args.contains(&"default".to_string())),
        "status must not narrow itself to the default changelist: {:?}",
        runner.argv()
    );
}

/// Issue #244, and defect 4: a file changed on disk without `p4 edit` — normal on an `allwrite`
/// client — is in no changelist, so `p4 opened` never mentions it. `status` used to read only
/// `p4 opened` and reported such a workspace clean while `fileStatuses`, which reads `p4 status`,
/// reported the very same file as modified.
#[tokio::test]
async fn an_edit_made_without_p4_edit_makes_the_workspace_dirty() {
    let runner = ScriptedP4::new(|args, _| match args {
        // Nothing is open: the user never ran `p4 edit`.
        ["-ztag", "opened", ..] => OK(""),
        // Reconcile's preview sees the changed content on disk.
        ["-ztag", "status"] => OK("... clientFile /ws/a.txt\n... action edit\n"),
        _ => OK(""),
    });
    let provider =
        PerforceProvider::with_runner(Arc::clone(&runner) as Arc<dyn P4Runner>).client_root("/ws");
    let status = provider.status(&ws(), None, None).await.expect("status");
    let files = provider
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");

    assert_eq!(status.state, WorktreeState::Dirty);
    assert_eq!(status.changed_files, 1);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "a.txt");
    assert_eq!(files[0].status, FileEntryStatus::Modified);
    // `state` cannot say "changed behind p4's back", so `summary` does.
    assert_eq!(
        status.summary.as_deref(),
        Some("1 changed on disk but not opened")
    );
    // …and it is not *ahead*: nothing would submit a file that is in no changelist. Zero here is
    // the whole claim — what `ahead` counts when it is non-zero is defect 2's wrong number and is
    // deliberately not pinned by this test.
    assert_eq!(status.ahead, Some(0));
}

/// The invariant behind #244, stated as one assertion: `changedFiles` is the length of the list
/// `fileStatuses` returns, because both are built from the same two row sets.
#[tokio::test]
async fn changed_files_is_the_length_of_the_file_list() {
    let runner = ScriptedP4::new(|args, _| match args {
        ["-ztag", "opened", ..] => OK("... clientFile /ws/a.txt\n... action edit\n\
                                       \n... clientFile /ws/b.txt\n... action add\n"),
        ["-ztag", "status"] => OK("... clientFile /ws/c.txt\n... action edit\n\
                                   \n... clientFile /ws/d.txt\n... action add\n"),
        _ => OK(""),
    });
    let provider =
        PerforceProvider::with_runner(Arc::clone(&runner) as Arc<dyn P4Runner>).client_root("/ws");
    let status = provider.status(&ws(), None, None).await.expect("status");
    let files = provider
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");

    assert_eq!(files.len(), 4);
    assert_eq!(status.changed_files, files.len() as i64);
    assert_eq!(status.state, WorktreeState::Dirty);
    assert_eq!(
        status.summary.as_deref(),
        Some("2 open in a pending changelist, 2 changed on disk but not opened")
    );
    // Only the two *opened* files are queued for the server; the two reconcile rows are in no
    // changelist, so nothing would send them. `2` here says "the reconcile rows were excluded",
    // not that counting opened files is the right unit for `ahead` — see defect 2, which this
    // change leaves alone: `opened` counts files and `changes -s shelved` counts changelists.
    assert_eq!(status.ahead, Some(2));
    assert_eq!(
        files
            .iter()
            .find(|file| file.path == "d.txt")
            .map(|file| file.status),
        Some(FileEntryStatus::Untracked)
    );
}

/// A clean workspace carries no summary, rather than one saying "0 open".
#[tokio::test]
async fn a_clean_workspace_has_no_summary() {
    let runner = ScriptedP4::new(|_, _| OK(""));
    let status = provider(&runner)
        .status(&ws(), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Clean);
    assert_eq!(status.changed_files, 0);
    assert_eq!(status.summary, None);
}

/// An unresolved file still wins over everything else, and the new reconcile rows do not mask it.
///
/// The transcript models the state `p4` actually produces: resolving applies only to files that
/// are *open*, so the conflicted file is in `p4 opened`, and `p4 status` is silent because
/// reconcile ignores open files. (An earlier version of this test had the file in `p4 status` and
/// nothing in `p4 opened`, which is not a state a depot can be in.)
///
/// It also shows defect 8 — `p4` has no `action` meaning "unresolved", so `fileStatuses` calls the
/// conflicted file `modified` while `status` calls the workspace `conflict`. Asserted rather than
/// left implicit, because that is the one summary/detail mismatch this change knowingly leaves.
#[tokio::test]
async fn an_unresolved_open_file_reports_conflict_but_is_not_a_conflicted_file_entry() {
    let runner = ScriptedP4::new(|args, _| match args {
        ["-ztag", "opened", ..] => OK("... clientFile /ws/a.txt\n... action edit\n"),
        // Reconcile ignores files that are already open, so it has nothing to say here.
        ["-ztag", "status"] => OK(""),
        ["-ztag", "resolve", "-n"] => {
            OK("... depotFile //depot/dev/a.txt\n... clientFile /ws/a.txt\n")
        }
        _ => OK(""),
    });
    let provider =
        PerforceProvider::with_runner(Arc::clone(&runner) as Arc<dyn P4Runner>).client_root("/ws");
    let status = provider.status(&ws(), None, None).await.expect("status");
    let files = provider
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");

    assert_eq!(status.state, WorktreeState::Conflict);
    assert_eq!(status.changed_files, 1);
    assert_eq!(files.len(), 1);
    assert_eq!(
        files[0].status,
        FileEntryStatus::Modified,
        "defect 8: nothing joins `p4 resolve -n` onto the file list, so it is not `conflicted`"
    );
}

#[tokio::test]
async fn file_statuses_map_p4_actions_to_protocol_statuses() {
    let opened =
        "... clientFile /ws/a.txt\n... action edit\n\n... clientFile /ws/b.txt\n... action add\n";
    let runner = ScriptedP4::new(move |args, _| {
        if args.len() >= 2 && args[0] == "-ztag" && args[1] == "opened" {
            OK(opened)
        } else {
            OK("")
        }
    });
    let files = PerforceProvider::with_runner(Arc::clone(&runner) as Arc<dyn P4Runner>)
        .client_root("/ws")
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");

    let find = |name: &str| {
        files
            .iter()
            .find(|file| file.path.ends_with(name))
            .unwrap_or_else(|| panic!("{name} missing from {files:?}"))
            .status
    };
    assert_eq!(find("a.txt"), FileEntryStatus::Modified);
    assert_eq!(find("b.txt"), FileEntryStatus::Added);
}

/// `p4 status` is reconcile's preview: an `add` row there is a file the depot has never seen.
#[tokio::test]
async fn an_add_row_from_p4_status_is_untracked_not_added() {
    let runner = ScriptedP4::new(|args, _| match args {
        ["-ztag", "status"] => OK("... clientFile /ws/new.txt\n... action add\n"),
        _ => OK(""),
    });
    let files = PerforceProvider::with_runner(Arc::clone(&runner) as Arc<dyn P4Runner>)
        .client_root("/ws")
        .file_statuses(&ws(), None)
        .await
        .expect("fileStatuses");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "new.txt");
    assert_eq!(files[0].status, FileEntryStatus::Untracked);
}

#[tokio::test]
async fn add_worktree_creates_a_task_stream_then_a_client_then_syncs() {
    let runner = ScriptedP4::new(|args, _| {
        if args.first() == Some(&"client") && args.contains(&"-o") {
            OK("Client: old\nRoot: /old\nStream: //old\n")
        } else {
            OK("")
        }
    });
    let worktree = provider(&runner)
        .add_worktree(&CreateWorktreeParams {
            project_path: ws(),
            git_ref: "//depot/task/foo".to_string(),
            base: Some("//depot/dev".to_string()),
            dest: PathBuf::from("/tmp/team workspace"),
            config: None,
        })
        .await
        .expect("addWorktree");

    assert_eq!(worktree.git_ref, "//depot/task/foo");
    assert_eq!(worktree.path, PathBuf::from("/tmp/team workspace"));
    assert_eq!(
        runner.argv(),
        vec![
            vec![
                "stream",
                "-t",
                "task",
                "-P",
                "//depot/dev",
                "//depot/task/foo"
            ],
            vec!["client", "-S", "//depot/task/foo", "-o"],
            vec!["client", "-i"],
            vec!["-c", "cadre-depot-task-foo", "sync"],
        ]
    );

    let spec = runner
        .input_for(&["client", "-i"])
        .expect("the spec is piped in");
    assert!(spec.contains("Root: /tmp/team workspace\n"), "{spec:?}");
    assert!(spec.contains("Client: cadre-depot-task-foo"), "{spec:?}");
    assert!(spec.contains("Stream: //depot/task/foo"), "{spec:?}");
}

#[tokio::test]
async fn add_worktree_rejects_a_non_perforce_stream_without_running_p4() {
    let runner = ScriptedP4::new(|_, _| panic!("invalid stream reached p4"));
    let result = provider(&runner)
        .add_worktree(&CreateWorktreeParams {
            project_path: ws(),
            git_ref: "feature/ordinary".to_string(),
            base: None,
            dest: PathBuf::from("/tmp/wt"),
            config: None,
        })
        .await;
    assert!(result.is_err());
    assert!(runner.argv().is_empty());
}

#[tokio::test]
async fn merge_returns_conflict_and_reverts_when_unresolved_files_remain() {
    let runner = ScriptedP4::new(|args, _| {
        if args.contains(&"resolve") && args.contains(&"-n") {
            OK("... depotFile //depot/dev/a.txt\n")
        } else {
            OK("")
        }
    });
    let result = provider(&runner)
        .merge(&MergeParams {
            project_path: ws(),
            worktree_path: PathBuf::from("/wt"),
            git_ref: "//depot/task/foo".to_string(),
            into: "//depot/dev".to_string(),
            config: None,
        })
        .await
        .expect("merge");

    assert!(!result.ok && result.conflict, "{result:?}");
    assert!(
        runner.argv().contains(&vec![
            "-c".to_string(),
            "cadre-depot-dev".to_string(),
            "revert".to_string(),
            "//...".to_string()
        ]),
        "{:?}",
        runner.argv()
    );
}

#[tokio::test]
async fn merge_submits_when_resolve_leaves_no_conflicts() {
    let runner = ScriptedP4::new(|_, _| OK(""));
    let result = provider(&runner)
        .merge(&MergeParams {
            project_path: ws(),
            worktree_path: PathBuf::from("/wt"),
            git_ref: "//depot/task/foo".to_string(),
            into: "//depot/dev".to_string(),
            config: None,
        })
        .await
        .expect("merge");

    assert!(result.ok, "{result:?}");
    assert!(
        runner.argv().contains(&vec![
            "-c".to_string(),
            "cadre-depot-dev".to_string(),
            "submit".to_string(),
            "-d".to_string(),
            "merge //depot/task/foo".to_string(),
        ]),
        "{:?}",
        runner.argv()
    );
}

#[tokio::test]
async fn default_ref_and_current_ref_read_the_stream_from_config_or_info() {
    let runner = ScriptedP4::new(|args, _| {
        if args.len() >= 2 && args[0] == "-ztag" && args[1] == "info" {
            OK("... clientStream //depot/main\n")
        } else {
            OK("")
        }
    });
    let provider = provider(&runner);
    let config = serde_json::json!({ "stream": "//depot/dev" });

    assert_eq!(
        provider
            .default_ref(&ws(), Some(&config))
            .await
            .expect("defaultRef"),
        "//depot/dev"
    );
    assert_eq!(
        provider.default_ref(&ws(), None).await.expect("defaultRef"),
        "//depot/main"
    );
    assert_eq!(
        provider
            .current_ref(&ws(), Some(&config))
            .await
            .expect("currentRef"),
        "//depot/dev"
    );
}

#[tokio::test]
async fn an_unknown_stream_is_an_error_rather_than_a_guess() {
    let runner = ScriptedP4::new(|_, _| OK("... clientRoot /ws\n"));
    let error = provider(&runner)
        .default_ref(&ws(), None)
        .await
        .expect_err("there is no stream to report");
    assert!(
        error
            .to_string()
            .contains("perforce client stream is unknown"),
        "{error}"
    );
}

/// A failure to *start* `p4` propagates instead of becoming exit code 1, which is what
/// `numericCode` in `p4-run.ts` makes of it.
#[tokio::test]
async fn a_p4_that_cannot_be_started_is_an_error() {
    #[derive(Debug)]
    struct Unstartable;

    #[async_trait::async_trait]
    impl P4Runner for Unstartable {
        async fn run(
            &self,
            _args: &[&str],
            _options: &P4RunOptions,
        ) -> cadre_vcs::Result<RunResult> {
            Err(cadre_vcs::VcsError::Spawn {
                program: "p4",
                cwd: PathBuf::from("/ws"),
                source: std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"),
            })
        }
    }

    let error = PerforceProvider::with_runner(Arc::new(Unstartable))
        .status(&ws(), None, None)
        .await
        .expect_err("a missing p4 must not report a clean workspace");
    assert!(error.is_spawn_failure(), "{error}");
}
