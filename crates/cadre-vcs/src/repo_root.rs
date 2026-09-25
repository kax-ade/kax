//! Which repository a directory belongs to — the root of its **main** working tree — read from
//! git's own records rather than by running `git`.
//!
//! The question behind #914: a session running in a *linked* worktree (`<repo>/.claude/worktrees/x`,
//! or any `git worktree add` location, including one outside the repository directory) belongs to
//! the repository it was cut from. `git rev-parse --show-toplevel` cannot say so — it answers the
//! worktree's own root — and no path heuristic can either, because a linked worktree can live
//! anywhere. What does know is the worktree's `.git` **file**: it names the worktree's private git
//! directory (`gitdir: <repo>/.git/worktrees/x`), and that directory's `commondir` names the shared
//! one (`../..`, i.e. `<repo>/.git`). The main working tree is the directory holding that.
//!
//! Pure file reads, no process: the daemon asks this of every session it lists, and a boot adopts
//! the whole transcript corpus at once, so a `git` spawn per row would be the cost of the roster.
//!
//! **What it does not answer, deliberately.** A submodule's `.git` file points into the
//! superproject's `.git/modules/…` and has no `commondir`, so a submodule is its own repository here
//! — which it is. A worktree of a *bare* repository has a common dir that is not named `.git`, so
//! there is no main working tree to name and the linked worktree answers for itself.

use std::path::{Path, PathBuf};

use crate::path::normalize;

/// The root of the main working tree of the git repository containing `path`, or `None` when
/// `path` is in no git working tree.
///
/// For a directory in the main checkout that is the checkout's root; for one inside a linked
/// worktree it is the root of the main checkout the worktree belongs to, wherever the worktree is.
#[must_use]
pub fn main_checkout_root(path: &Path) -> Option<PathBuf> {
    let start = normalize(path);
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        let Ok(meta) = std::fs::metadata(&dot_git) else {
            continue;
        };
        if meta.is_dir() {
            return Some(dir.to_path_buf());
        }
        if meta.is_file() {
            return Some(linked_main_root(dir, &dot_git).unwrap_or_else(|| dir.to_path_buf()));
        }
    }
    None
}

/// The root of the main checkout when `root` is **itself the root of a linked worktree** -- its
/// `.git` is a file whose gitdir has a `commondir` -- else `None`.
///
/// Narrower than [`main_checkout_root`] on purpose: it asks about `root` alone and never walks up,
/// so a folder that merely sits inside some checkout is not mistaken for a worktree of it. What the
/// daemon asks of a *registered* project's path, which is always a working-tree root.
#[must_use]
pub fn linked_worktree_main_root(root: &Path) -> Option<PathBuf> {
    let root = normalize(root);
    let dot_git = root.join(".git");
    if !std::fs::metadata(&dot_git).is_ok_and(|meta| meta.is_file()) {
        return None;
    }
    linked_main_root(&root, &dot_git)
}

/// For a working tree whose `.git` is a file: the main checkout's root when this is a linked
/// worktree of a non-bare repository, else `None` (a submodule, a bare repository's worktree, or a
/// file this cannot read — each of which is its own root).
fn linked_main_root(dir: &Path, dot_git: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(dot_git).ok()?;
    let gitdir = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    // Git writes an absolute path by default and a relative one under `worktree.useRelativePaths`;
    // relative is relative to the directory holding the `.git` file.
    let gitdir = absolutize(dir, gitdir);
    let commondir = std::fs::read_to_string(gitdir.join("commondir")).ok()?;
    let common = absolutize(&gitdir, commondir.trim());
    if common.file_name()? != ".git" {
        return None;
    }
    common.parent().map(Path::to_path_buf)
}

fn absolutize(base: &Path, value: &str) -> PathBuf {
    let value = Path::new(value);
    normalize(if value.is_absolute() {
        value.to_path_buf()
    } else {
        base.join(value)
    })
}
