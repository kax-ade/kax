//! Test-only scaffolding: a temp directory that removes itself.
//!
//! `tempfile` would be one line of manifest, and it is deliberately not here for the reason
//! `cadre-vcs` records: a dev-dependency in the shared workspace manifest is a file every
//! crate authored in parallel has to write to. `uuid` is already pinned there, and this is
//! twenty lines on top of it.

use std::path::{Path, PathBuf};

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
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
