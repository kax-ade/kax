//! Lexical path normalisation, matching Node's `path.normalize` closely enough to compare with.
//!
//! Needed because `git` prints paths in its own dialect: on Windows
//! `git rev-parse --show-toplevel` answers `C:/Users/.../repo` while every path the daemon holds
//! is `C:\Users\...\repo`. The TypeScript calls `normalize()` on git's answer for exactly this
//! reason (`git-provider.ts:32`, `:126`), and the conformance suite compares *normalised* paths
//! on both sides, so the port has to reproduce that or the comparison stops meaning anything.
//!
//! **Lexical, never filesystem.** `std::fs::canonicalize` was rejected twice over: it touches
//! the disk (so it fails for a worktree we are about to create), and on Windows it returns a
//! `\\?\C:\...` verbatim prefix that compares unequal to every path a user or `git` ever
//! produces. Node's `normalize` is pure string work, and so is this.
//!
//! What it does not do — and where the TypeScript is therefore wrong too — is resolve symlinks.
//! On macOS `mkdtemp` hands back `/var/folders/...` while `git rev-parse --show-toplevel`
//! answers `/private/var/folders/...`, because `/var` is a symlink. The conformance case
//! "detects the fixture root" compares those two and cannot pass on a Mac. Nothing in the
//! TypeScript suite ever ran there, so it has never been observed; it is recorded here rather
//! than papered over, because "normalise harder" is not the fix — resolving the fixture root
//! once, in the fixture, is.

use std::path::{Component, Path, PathBuf};

/// Collapse separators, drop `.`, resolve `..` lexically, and re-emit with the platform's
/// separator — i.e. what `path.normalize` does, minus its trailing-slash preservation (which
/// nothing here depends on).
///
/// `Path::components()` already normalises separators and drops `CurDir`; the only thing it
/// leaves alone is `ParentDir`, so that is the only case with hand-written code.
#[must_use]
pub fn normalize(path: impl AsRef<Path>) -> PathBuf {
    let mut out = PathBuf::new();
    // Tracks whether `out` is nothing but a root/prefix (`C:\`, `/`, `\\server\share\`), where
    // `..` has nowhere to go. `PathBuf::pop` returns false there, but it also returns false for
    // an empty buffer, and those two need opposite handling: `..` from empty is a real relative
    // path component, `..` from `C:\` is nothing at all.
    let mut rooted = false;
    for component in path.as_ref().components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !rooted {
                    out.push("..");
                }
            }
            Component::Prefix(_) | Component::RootDir => {
                rooted = true;
                out.push(component.as_os_str());
            }
            Component::Normal(part) => out.push(part),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

/// Do two paths name the same location, after [`normalize`]?
///
/// Case-sensitive, deliberately: Windows filesystems are usually case-insensitive but
/// case-preserving, and a provider that answered `C:\TEMP\WT` for a worktree created at
/// `C:\Temp\wt` would be reporting a path the daemon never gave it. That is worth failing on,
/// and the conformance suite is where it would surface.
#[must_use]
pub fn paths_equal(a: impl AsRef<Path>, b: impl AsRef<Path>) -> bool {
    normalize(a) == normalize(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapses_separators_and_dots() {
        assert_eq!(
            normalize("a//b/./c"),
            PathBuf::from("a").join("b").join("c")
        );
    }

    #[test]
    fn resolves_parent_components_lexically() {
        assert_eq!(normalize("a/b/../c"), PathBuf::from("a").join("c"));
        assert_eq!(normalize("../a"), PathBuf::from("..").join("a"));
    }

    #[test]
    fn empty_normalizes_to_dot() {
        assert_eq!(normalize(""), PathBuf::from("."));
    }

    #[test]
    #[cfg(windows)]
    fn rewrites_git_style_forward_slashes() {
        // The case the whole module exists for: git's answer vs. the daemon's spelling.
        assert!(paths_equal(r"C:/Users/x/repo", r"C:\Users\x\repo"));
    }

    #[test]
    #[cfg(windows)]
    fn parent_of_a_root_stays_the_root() {
        assert_eq!(normalize(r"C:\.."), PathBuf::from(r"C:\"));
    }

    #[test]
    fn distinct_paths_stay_distinct() {
        assert!(!paths_equal("a/b", "a/c"));
    }
}
