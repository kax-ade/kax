//! [`main_checkout_root`] against hand-written git layouts and against a real `git` (#914).
//!
//! The hand-written layouts pin the *format* the module reads — byte for byte what
//! `git worktree add` leaves: the worktree's `.git` file, its private gitdir, and that gitdir's
//! `commondir`. The real-git cases check the same answer is what git itself produces, including the
//! worktree outside the repository directory that no path heuristic can place.

mod support;

use std::path::{Path, PathBuf};

use cadre_vcs::path::normalize;
use cadre_vcs::repo_root::main_checkout_root;

fn linked(repo: &Path, worktree: &Path, name: &str, gitdir: impl FnOnce(&Path) -> String) {
    let private = repo.join(".git").join("worktrees").join(name);
    std::fs::create_dir_all(&private).unwrap();
    std::fs::write(private.join("commondir"), "../..\n").unwrap();
    std::fs::create_dir_all(worktree).unwrap();
    std::fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", gitdir(&private)),
    )
    .unwrap();
}

fn layout() -> (support::TempDir, PathBuf) {
    let temp = support::TempDir::new("cadre-reporoot-").expect("temp dir");
    let repo = temp.path().join("cadre");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(repo.join("packages").join("client")).unwrap();
    (temp, repo)
}

#[test]
fn a_main_checkout_and_its_subdirectories_name_the_checkout_root() {
    let (_temp, repo) = layout();
    assert_eq!(main_checkout_root(&repo), Some(normalize(&repo)));
    assert_eq!(
        main_checkout_root(&repo.join("packages").join("client")),
        Some(normalize(&repo))
    );
}

#[test]
fn a_linked_worktree_inside_the_repository_names_the_main_checkout() {
    let (_temp, repo) = layout();
    let worktree = repo.join(".claude").join("worktrees").join("fix");
    linked(&repo, &worktree, "fix", |private| {
        private.display().to_string()
    });
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&repo)));
    let deep = worktree.join("src");
    std::fs::create_dir_all(&deep).unwrap();
    assert_eq!(main_checkout_root(&deep), Some(normalize(&repo)));
}

#[test]
fn a_linked_worktree_outside_the_repository_names_the_main_checkout() {
    // The case no path heuristic can answer: nothing about `…/elsewhere/cadre-sidebar` says which
    // repository it was cut from.
    let (temp, repo) = layout();
    let worktree = temp.path().join("elsewhere").join("cadre-sidebar");
    linked(&repo, &worktree, "cadre-sidebar", |private| {
        private.display().to_string()
    });
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&repo)));
}

#[test]
fn a_relative_gitdir_is_resolved_against_the_worktree() {
    // What `worktree.useRelativePaths` writes.
    let (temp, repo) = layout();
    let worktree = temp.path().join("wt-relative");
    linked(&repo, &worktree, "wt-relative", |_| {
        Path::new("..")
            .join("cadre")
            .join(".git")
            .join("worktrees")
            .join("wt-relative")
            .display()
            .to_string()
    });
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&repo)));
}

#[test]
fn a_submodule_is_its_own_repository() {
    // A submodule's `.git` file points into the superproject's `.git/modules/…`, which has no
    // `commondir`: it is a repository of its own, not a worktree of the superproject.
    let (_temp, repo) = layout();
    let modules = repo.join(".git").join("modules").join("vendor");
    std::fs::create_dir_all(&modules).unwrap();
    let sub = repo.join("vendor");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::write(sub.join(".git"), format!("gitdir: {}\n", modules.display())).unwrap();
    assert_eq!(main_checkout_root(&sub), Some(normalize(&sub)));
}

#[test]
fn a_directory_in_no_repository_has_no_root() {
    let temp = support::TempDir::new("cadre-reporoot-plain-").expect("temp dir");
    let loose = temp.path().join("loose");
    std::fs::create_dir_all(&loose).unwrap();
    // The temp dir may itself sit inside a checkout on a developer's machine; what matters is that
    // it does not resolve to anything *under* the temp dir.
    assert!(main_checkout_root(&loose).is_none_or(|root| !root.starts_with(temp.path())));
}

#[test]
fn real_git_worktrees_inside_and_outside_the_repository_name_the_main_checkout() {
    assert!(support::git_available(), "these tests require a real `git`");
    let temp = support::TempDir::new("cadre-reporoot-git-").expect("temp dir");
    let repo = temp.path().join("cadre");
    std::fs::create_dir_all(&repo).unwrap();
    support::init_repo(&repo);

    let inside = repo.join(".claude").join("worktrees").join("fix");
    let outside = temp.path().join("cadre-sidebar");
    support::git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "fix",
            &inside.display().to_string(),
        ],
    );
    support::git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "sidebar",
            &outside.display().to_string(),
        ],
    );

    assert_eq!(main_checkout_root(&repo), Some(normalize(&repo)));
    assert_eq!(main_checkout_root(&inside), Some(normalize(&repo)));
    assert_eq!(main_checkout_root(&outside), Some(normalize(&repo)));
}

#[test]
fn a_worktree_of_a_bare_repository_stored_as_dot_git_answers_for_itself() {
    // The "bare repository in `.git`" layout: `<dir>/.git` is bare, so `<dir>` is no working tree
    // and must not be named as the main checkout.
    let (temp, repo) = layout();
    std::fs::write(
        repo.join(".git").join("config"),
        "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
    )
    .unwrap();
    let worktree = temp.path().join("main-wt");
    linked(&repo, &worktree, "main-wt", |private| {
        private.display().to_string()
    });
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&worktree)));

    // `bare` alone, with no value, is git's spelling of true.
    std::fs::write(repo.join(".git").join("config"), "[core]\n\tbare\n").unwrap();
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&worktree)));

    // And a non-bare config says so explicitly, which changes nothing.
    std::fs::write(repo.join(".git").join("config"), "[core]\n\tbare = false\n").unwrap();
    assert_eq!(main_checkout_root(&worktree), Some(normalize(&repo)));
}
