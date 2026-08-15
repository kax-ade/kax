//! `node:os`'s `homedir()`, and nothing more.
//!
//! Every default path in this crate (`~/.claude/sessions`, `~/.codex/thread-writer-locks`,
//! `~/.cadre/state.json`, `~/.cadre/cadre.db`, `~/.cadre/transcripts`, `~/.cadre/worktrees`) is
//! *injected* by its constructor, exactly as it is in the TypeScript — the tests all pass a temp
//! directory. This function only supplies the default when a caller wants one, which is why it
//! is eight lines instead of a dependency on `dirs`.
//!
//! The environment variables are the ones Node itself reads: `USERPROFILE` on Windows (falling
//! back to `HOMEDRIVE` + `HOMEPATH`), `HOME` elsewhere. An empty result is returned as-is rather
//! than guessed at: a daemon with no home should fail on the path it tried to open, where the
//! error names the problem, not somewhere later with a fabricated path in the message.

use std::path::PathBuf;

/// The current user's home directory, or an empty path when the environment does not say.
#[must_use]
pub fn home_dir() -> PathBuf {
    if cfg!(windows) {
        if let Some(profile) = non_empty("USERPROFILE") {
            return PathBuf::from(profile);
        }
        if let (Some(drive), Some(path)) = (non_empty("HOMEDRIVE"), non_empty("HOMEPATH")) {
            return PathBuf::from(format!("{drive}{path}"));
        }
    }
    non_empty("HOME").map_or_else(PathBuf::new, PathBuf::from)
}

fn non_empty(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}
