//! `git-provider.test.ts`, ported: the provider against a real `git`, case for case.
//!
//! Overlaps the conformance suite deliberately — these are the cases that check *numbers*
//! (`changedFiles === 1`, two worktrees then one) rather than the contract every provider owes.
//! Two cases are new, and both cover output the TypeScript never sees because it cannot make git
//! produce it on demand: a path with a space, and a genuine merge conflict.

mod support;

use std::path::Path;

use cadre_protocol::generated::{FileEntryStatus, WorktreeState};
use cadre_vcs::provider::{CreateWorktreeParams, MergeParams, RemoveWorktreeParams, VcsProvider};
use cadre_vcs::{path::paths_equal, GitProvider};

fn repo() -> support::TempDir {
    assert!(support::git_available(), "these tests require a real `git`");
    let dir = support::TempDir::new("cadre-git-").expect("temp dir");
    support::init_repo(dir.path());
    dir
}

fn dest_beside(repo: &Path, name: &str) -> std::path::PathBuf {
    repo.parent().expect("temp dirs have a parent").join(name)
}

#[tokio::test]
async fn detects_the_repo_root_and_declines_a_plain_directory() {
    let repo = repo();
    let provider = GitProvider::new();

    let detected = provider
        .detect_root(repo.path())
        .await
        .expect("detectRoot")
        .expect("the fixture is a repo");
    assert!(
        paths_equal(&detected.root, repo.path()),
        "detectRoot gave {} for {}",
        detected.root.display(),
        repo.path().display()
    );

    // A directory that is not in any repo. Created rather than reusing `%TEMP%` itself, which
    // on a developer's machine may well be inside one.
    let plain = support::TempDir::new("cadre-plain-").expect("temp dir");
    let outside = provider
        .detect_root(plain.path())
        .await
        .expect("detectRoot");
    assert!(
        outside.is_none_or(|found| !paths_equal(&found.root, repo.path())),
        "a directory outside the fixture must not resolve to the fixture"
    );
}

#[tokio::test]
async fn lists_the_primary_worktree_then_adds_and_removes_a_linked_one() {
    let repo = repo();
    let provider = GitProvider::new();

    let before = provider
        .list_worktrees(repo.path(), None)
        .await
        .expect("listWorktrees");
    assert_eq!(before.len(), 1, "{before:?}");
    assert!(before[0].is_primary);
    assert_eq!(before[0].git_ref, "main");

    let dest = dest_beside(repo.path(), &format!("wt-{}", uuid::Uuid::new_v4()));
    let worktree = provider
        .add_worktree(&CreateWorktreeParams {
            project_path: repo.path().to_path_buf(),
            git_ref: "feat/x".to_string(),
            base: Some("main".to_string()),
            dest: dest.clone(),
            config: None,
        })
        .await
        .expect("addWorktree");
    assert_eq!(worktree.git_ref, "feat/x");

    let after = provider
        .list_worktrees(repo.path(), None)
        .await
        .expect("listWorktrees");
    assert_eq!(after.len(), 2, "{after:?}");
    assert!(
        after.iter().any(|entry| entry.git_ref == "feat/x"),
        "the linked worktree's branch is missing: {after:?}"
    );

    provider
        .remove_worktree(&RemoveWorktreeParams {
            project_path: repo.path().to_path_buf(),
            worktree_path: dest.clone(),
            git_ref: "feat/x".to_string(),
            delete_ref: true,
            force: false,
            config: None,
        })
        .await
        .expect("removeWorktree");
    let removed = provider
        .list_worktrees(repo.path(), None)
        .await
        .expect("listWorktrees");
    assert_eq!(removed.len(), 1, "{removed:?}");
    let _ = std::fs::remove_dir_all(&dest);
}

#[tokio::test]
async fn reports_clean_then_dirty_with_a_changed_file_count() {
    let repo = repo();
    let provider = GitProvider::new();

    let clean = provider
        .status(repo.path(), None, None)
        .await
        .expect("status");
    assert_eq!(clean.state, WorktreeState::Clean);
    assert_eq!(clean.changed_files, 0);

    std::fs::write(repo.path().join("a.txt"), "2\n").expect("edit a.txt");
    let dirty = provider
        .status(repo.path(), None, None)
        .await
        .expect("status");
    assert_eq!(dirty.state, WorktreeState::Dirty);
    assert_eq!(dirty.changed_files, 1);

    let files = provider
        .file_statuses(repo.path(), None)
        .await
        .expect("fileStatuses");
    let entry = files
        .iter()
        .find(|file| file.path == "a.txt")
        .unwrap_or_else(|| panic!("a.txt missing from {files:?}"));
    assert_eq!(entry.status, FileEntryStatus::Modified);
}

/// The case the TypeScript cannot write, because without the `-z` this port added, git hands
/// back `"sp ace.txt"` — quotes included — and the daemon reports a file that does not exist.
#[tokio::test]
async fn a_path_with_a_space_is_reported_without_quotes() {
    let repo = repo();
    let provider = GitProvider::new();

    std::fs::write(repo.path().join("sp ace.txt"), "x\n").expect("write");
    support::git(repo.path(), &["add", "."]);
    support::git(repo.path(), &["commit", "-m", "add spaced"]);
    std::fs::write(repo.path().join("sp ace.txt"), "y\n").expect("edit");

    let files = provider
        .file_statuses(repo.path(), None)
        .await
        .expect("fileStatuses");
    let paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    assert!(
        paths.contains(&"sp ace.txt"),
        "expected an unquoted `sp ace.txt`, got {paths:?}"
    );
}

#[tokio::test]
async fn merges_a_clean_branch_into_main() {
    let repo = repo();
    let provider = GitProvider::new();

    let dest = dest_beside(repo.path(), &format!("wt-m-{}", uuid::Uuid::new_v4()));
    provider
        .add_worktree(&CreateWorktreeParams {
            project_path: repo.path().to_path_buf(),
            git_ref: "feat/y".to_string(),
            base: Some("main".to_string()),
            dest: dest.clone(),
            config: None,
        })
        .await
        .expect("addWorktree");

    std::fs::write(dest.join("b.txt"), "x\n").expect("write b.txt");
    support::git(&dest, &["add", "."]);
    support::git(&dest, &["commit", "-m", "add b"]);

    let result = provider
        .merge(&MergeParams {
            project_path: repo.path().to_path_buf(),
            worktree_path: dest.clone(),
            git_ref: "feat/y".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");
    assert!(result.ok, "merge reported {result:?}");
    assert!(repo.path().join("b.txt").exists(), "the merge did not land");

    let _ = std::fs::remove_dir_all(&dest);
}

/// A real conflict, resolved the way the daemon has to resolve it: report it and leave the
/// worktree usable. The TypeScript reaches the same outcome through `message.includes("CONFLICT")`
/// — translated prose — where this reaches it through unmerged index entries.
#[tokio::test]
async fn a_conflicting_merge_is_reported_and_aborted() {
    let repo = repo();
    let provider = GitProvider::new();

    support::git(repo.path(), &["checkout", "-b", "feat/z"]);
    std::fs::write(repo.path().join("a.txt"), "theirs\n").expect("write");
    support::git(repo.path(), &["commit", "-am", "theirs"]);
    support::git(repo.path(), &["checkout", "main"]);
    std::fs::write(repo.path().join("a.txt"), "ours\n").expect("write");
    support::git(repo.path(), &["commit", "-am", "ours"]);

    let result = provider
        .merge(&MergeParams {
            project_path: repo.path().to_path_buf(),
            worktree_path: repo.path().to_path_buf(),
            git_ref: "feat/z".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");
    assert!(
        !result.ok && result.conflict,
        "expected a conflict, got {result:?}"
    );

    // Aborted, not left mid-merge: MERGE_HEAD is gone and the tree is clean again. This is the
    // half a locale-dependent conflict check silently skips.
    assert!(
        !repo.path().join(".git").join("MERGE_HEAD").exists(),
        "the merge was not aborted"
    );
    let status = provider
        .status(repo.path(), None, None)
        .await
        .expect("status");
    assert_eq!(status.state, WorktreeState::Clean, "{status:?}");
}

/// `git merge nosuchref` also exits 1 (measured), so exit codes alone cannot classify a merge.
/// This is the case that separates "conflict" from "could not merge at all".
#[tokio::test]
async fn an_unmergeable_ref_is_a_failure_not_a_conflict() {
    let repo = repo();
    let provider = GitProvider::new();

    let result = provider
        .merge(&MergeParams {
            project_path: repo.path().to_path_buf(),
            worktree_path: repo.path().to_path_buf(),
            git_ref: "nosuchref".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect("merge");
    assert!(!result.ok, "{result:?}");
    assert!(
        !result.conflict,
        "a missing ref is not a conflict: {result:?}"
    );
    assert!(
        result.message.unwrap_or_default().contains("nosuchref"),
        "the failure should name the ref"
    );
}

#[tokio::test]
async fn current_ref_and_default_ref_read_the_checked_out_branch() {
    let repo = repo();
    let provider = GitProvider::new();
    assert_eq!(
        provider
            .current_ref(repo.path(), None)
            .await
            .expect("currentRef"),
        "main"
    );
    assert_eq!(
        provider
            .default_ref(repo.path(), None)
            .await
            .expect("defaultRef"),
        "main"
    );
}

/// Option injection: a ref beginning with `-` must never reach git's argument parser. Without
/// the `--` separators and [`cadre_vcs::git_provider::validate_ref`], `git branch -D --all`-shaped
/// input is reachable from whatever names a worktree.
#[tokio::test]
async fn a_dash_leading_ref_is_refused_before_git_sees_it() {
    let repo = repo();
    let provider = GitProvider::new();

    let error = provider
        .merge(&MergeParams {
            project_path: repo.path().to_path_buf(),
            worktree_path: repo.path().to_path_buf(),
            git_ref: "--abort".to_string(),
            into: "main".to_string(),
            config: None,
        })
        .await
        .expect_err("a dash-leading ref must be refused");
    assert!(
        error.to_string().contains("refusing to pass"),
        "unexpected error: {error}"
    );
}
