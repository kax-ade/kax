//! Shared test scaffolding: temp directories that clean themselves up, and a real-git fixture.
//!
//! Not a test target — cargo only treats top-level files in `tests/` as test binaries, so a
//! subdirectory module is the standard way to share this without a second dependency.

#![allow(dead_code)] // Each test binary uses a subset; the unused half is not dead in the crate.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Resolve a freshly created temp directory to the spelling `git` will answer with.
///
/// This is the case `crate::path`'s module docs already call out, arriving on Windows instead of
/// macOS. There the fixture root is `/var/folders/...` and `git rev-parse --show-toplevel` says
/// `/private/var/folders/...` because `/var` is a symlink; on a GitHub Windows runner `TEMP` is
/// the 8.3 short path `C:\Users\RUNNER~1\...` and git answers `C:\Users\runneradmin\...`. Same
/// shape, same fix, and the module states which fix that is: "normalise harder is not the fix —
/// resolving the fixture root once, in the fixture, is".
///
/// So `normalize`/`paths_equal` stay lexical and filesystem-free — they have to, because they are
/// half of a comparison whose other half is a browser bundle — and the fixture stops handing out
/// a spelling nothing else uses. This also makes the recorded macOS gap pass rather than fail.
///
/// The `\\?\` prefix `canonicalize` adds on Windows is stripped for the reason
/// `cadre-fs::paths::strip_verbatim` documents: it compares unequal to every path a user or `git`
/// ever produces. On failure the original path is kept, so an exotic filesystem degrades to
/// today's behaviour instead of panicking.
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

/// A directory under the system temp dir that removes itself on drop.
///
/// Hand-rolled instead of `tempfile` because adding a dev-dependency means editing the
/// *workspace* manifest, which several crates being authored at once all share. `uuid` is
/// already pinned there.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(prefix: &str) -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("{prefix}{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path)?;
        Ok(Self {
            path: resolved(&path),
        })
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Give up ownership — for the cases that hand the path to a fixture with its own teardown.
    #[must_use]
    pub fn into_path(self) -> PathBuf {
        let path = self.path.clone();
        std::mem::forget(self);
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        // Best effort: a Drop that panics during unwinding aborts the process, and a stranded
        // temp directory is a smaller problem than a test run with no output.
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Is a real `git` runnable? Every git-backed test asks first, and **fails** rather than skips
/// when the answer is no.
///
/// A skip here would be indistinguishable from a pass in CI output, and the whole reason these
/// tests exist is that the parsers must agree with a real git. If git is genuinely unavailable
/// the run should say so in the failure, not in a log line nobody reads.
pub fn git_available() -> bool {
    Command::new("git")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

/// Run a real `git` in `cwd`, panicking with its stderr if it fails.
pub fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .unwrap_or_else(|error| panic!("could not run git {args:?}: {error}"));
    assert!(
        output.status.success(),
        "git {args:?} failed in {}: {}",
        cwd.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// The fixture both git test binaries use: `git init -b main`, an identity, one committed
/// `a.txt`. Identical to `gitFixtureFactory` in `git-provider.conformance.test.ts`.
///
/// `user.email`/`user.name` are set locally because a machine with no global identity cannot
/// commit at all, and `commit.gpgsign` is turned off because this repo's own contributors have
/// it on globally — a fixture that waits for a signing key is a fixture that hangs.
pub fn init_repo(root: &Path) {
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.email", "t@t.t"]);
    git(root, &["config", "user.name", "t"]);
    git(root, &["config", "commit.gpgsign", "false"]);
    std::fs::write(root.join("a.txt"), "1\n").expect("write a.txt");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "init"]);
}
