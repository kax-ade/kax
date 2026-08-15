//! `findJsonl` — the recursive sweep over a vendor root.
//!
//! Fourteen lines in `mirror-discovery.ts:331`, and the single most expensive thing the daemon
//! does at idle: **1,245 files across 270 directories, 4.67 GB, 74 ms per pass** on the machine
//! the footprint design measured (`2026-08-06-mirror-indexing-footprint-design.md` §2.3, §2.5).
//!
//! # Two deliberate differences from the TypeScript, neither of them behavioural
//!
//! 1. **It streams instead of collecting.** The TypeScript builds a `string[]` of every path in
//!    the tree and returns it, then the caller iterates. Here the visitor is called as each file
//!    is found. Same files, same order — depth-first with directories expanded in place, in
//!    `readdir` order — so nothing observable moves; what changes is that the 1,245-element
//!    `Vec<PathBuf>` never exists. That matters less for its own size (~120 KB) than for what it
//!    makes possible: a walk that wants to *stop early*, or to skip a subtree whose mtime rules
//!    it out, is a change inside this function rather than a change to its contract.
//! 2. **The recursion is an explicit stack.** `async fn` recursion needs boxing at every level;
//!    a stack is one allocation and removes the depth limit that boxing would otherwise make
//!    invisible. A vendor root is user-controlled (`~/.claude/projects` follows whatever the user
//!    checked out) and a deep tree must not blow the stack.
//!
//! **`walkdir` is not used** even though it is already in the tree via `notify`: it is
//! synchronous, and 74 ms of blocking `readdir` inside a `tokio` worker is 74 ms during which
//! that worker runs nothing else.
//!
//! An unreadable directory is skipped, not reported. That is the TypeScript's `catch { return
//! out; }` and it is right for a sweep whose whole job is a best-effort safety net: a permission
//! error on one project directory must not stop the other 269 from being seen.

use std::path::{Path, PathBuf};

/// Call `visit` once per `.jsonl` file under `dir`, depth-first.
///
/// The visitor is `FnMut` and synchronous on purpose: everything the caller does per path is
/// itself `async`, and awaiting *inside* the walk would interleave the tree traversal with
/// `stat`/`locate` I/O in a way the TypeScript's collect-then-iterate shape does not. Collect
/// what you need here, act on it after.
pub(crate) async fn find_jsonl(dir: &Path, mut visit: impl FnMut(PathBuf)) {
    let mut stack: Vec<PathBuf> = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(mut entries) = tokio::fs::read_dir(&current).await else {
            continue;
        };
        // Sub-directories are pushed onto the stack after this directory's own files have been
        // visited, and in reverse so they come off it in `read_dir` order. That reproduces the
        // TypeScript's ordering closely enough that a test asserting on "which file was adopted
        // first" behaves the same, without holding the whole listing in memory.
        let mut dirs: Vec<PathBuf> = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            match entry.file_type().await {
                Ok(kind) if kind.is_dir() => dirs.push(path),
                Ok(kind)
                    if kind.is_file()
                        && path
                            .file_name()
                            .and_then(|name| name.to_str())
                            .is_some_and(|name| name.ends_with(".jsonl")) =>
                {
                    visit(path);
                }
                // A symlink, a socket, or an entry whose type could not be read. The TypeScript's
                // `isDirectory()`/`isFile()` pair is likewise false for both, so neither is
                // followed. Not following symlinks is what keeps a self-referential link in a
                // vendor root from turning this into an infinite walk.
                _ => {}
            }
        }
        stack.extend(dirs.into_iter().rev());
    }
}
