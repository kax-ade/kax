//! Test-only scaffolding: a temp directory that removes itself.
//!
//! `tempfile` would be one line of manifest, and it is deliberately not here for the reason
//! `cadre-vcs` records: a dev-dependency in the shared workspace manifest is a file every
//! crate authored in parallel has to write to. `uuid` is already pinned there, and this is
//! twenty lines on top of it.

use std::path::{Path, PathBuf};

/// Resolve a freshly created temp directory to the spelling the rest of the system will use.
///
/// A GitHub Windows runner's `TEMP` is an **8.3 short path**
/// (`C:\Users\RUNNER~1\AppData\Local\Temp`). Anything that asks the OS or `git` about that
/// directory gets the long form back (`C:\Users\runneradmin\...`), so a fixture that hands out
/// the short spelling makes every downstream comparison compare two names for one directory.
/// That is not cosmetic here: a checkout's id is derived from its path, so one worktree reached
/// by both spellings mints two ids.
///
/// Resolved **once, in the fixture**, which is the treatment `cadre-vcs`'s `path` module already
/// prescribes for the identical macOS case (`/var` vs `/private/var`): "normalise harder is not
/// the fix — resolving the fixture root once, in the fixture, is". The product keeps its lexical,
/// filesystem-free comparison, which is what the wire contract needs.
///
/// The `\\?\` that `canonicalize` prepends on Windows is stripped for the reason
/// `cadre-fs::paths::strip_verbatim` documents: it compares unequal to every path a user or `git`
/// ever produces. Falls back to the original path if canonicalisation fails, so a fixture on an
/// exotic filesystem degrades to today's behaviour rather than panicking.
fn resolved(path: &Path) -> PathBuf {
    let Ok(canonical) = std::fs::canonicalize(path) else {
        return path.to_path_buf();
    };
    let text = canonical.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    canonical
}

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path: resolved(&path),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn join(&self, rel: impl AsRef<Path>) -> PathBuf {
        self.path.join(rel)
    }

    /// Write a file, creating parents. Returns the path so a test can go straight on to using it.
    pub fn write(&self, rel: impl AsRef<Path>, body: impl AsRef<[u8]>) -> PathBuf {
        let full = self.join(rel);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("create parent");
        }
        std::fs::write(&full, body).expect("write file");
        full
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        // Best effort: on Windows a handle held by a watcher thread that has not finished
        // shutting down makes this fail, and a panic in `drop` would replace the real test
        // failure with a confusing one.
        let _ = std::fs::remove_dir_all(&self.path);
    }
}
