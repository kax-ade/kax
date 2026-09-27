//! The `p4` process boundary — the one seam the TypeScript already had.
//!
//! `p4-run.ts` defines `P4Runner` and `PerforceProvider` takes one in its constructor, which is
//! why every Perforce parser has a unit test and no Perforce test needs a depot. This module is
//! a straight port of that arrangement, with two differences, both inherited from
//! [`crate::error`]:
//!
//! * a failure to *start* `p4` is `Err`, not exit code 1 (`numericCode`);
//! * a signalled child is `Err` rather than 1.
//!
//! Everything else — including the fact that `input` is written to stdin and stdin is closed
//! afterwards — matches.
//!
//! **Encoding is not pinned, on either side.** `p4` emits output in the charset named by
//! `P4CHARSET` (a unicode-enabled server can be told `utf8`, `utf16le`, `winansi`, `shiftjis`,
//! …), and both implementations decode as UTF-8. Under `utf16le` the `-ztag` parser sees NUL
//! bytes between every ASCII character, matches nothing, and reports an empty record set — i.e.
//! a clean workspace with no open files, silently. Forcing `P4CHARSET=utf8` would be the fix and
//! is *not* applied here, because on a non-unicode server `p4` rejects the variable outright and
//! every call would start failing; picking between those two needs a live depot to decide
//! against, and there is none. Recorded, not guessed at.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::AsyncWriteExt;

use crate::error::{Result, VcsError};
use crate::run::{apply_env, cwd_or_current, RunResult};

/// `p4`'s result shape is the same as `git`'s; the TypeScript duplicates the interface and the
/// `gitMessage`/`p4Message` helper, and there is nothing in either copy the other lacks.
pub type P4RunResult = RunResult;

/// Options for a single `p4` invocation.
#[derive(Clone, Debug, Default)]
pub struct P4RunOptions {
    pub cwd: Option<PathBuf>,
    /// Written to the child's stdin, then stdin is closed. Used for `p4 client -i`.
    pub input: Option<String>,
}

impl P4RunOptions {
    #[must_use]
    pub fn in_dir(cwd: impl Into<PathBuf>) -> Self {
        Self {
            cwd: Some(cwd.into()),
            input: None,
        }
    }

    #[must_use]
    pub fn with_input(mut self, input: impl Into<String>) -> Self {
        self.input = Some(input.into());
        self
    }
}

/// The `p4` execution seam.
#[async_trait::async_trait]
pub trait P4Runner: Send + Sync + std::fmt::Debug {
    async fn run(&self, args: &[&str], options: &P4RunOptions) -> Result<P4RunResult>;
}

/// Runs the real `p4`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealP4Runner;

#[async_trait::async_trait]
impl P4Runner for RealP4Runner {
    async fn run(&self, args: &[&str], options: &P4RunOptions) -> Result<P4RunResult> {
        let cwd = cwd_or_current(options.cwd.as_deref());
        let mut command = tokio::process::Command::new("p4");
        command.args(args).current_dir(&cwd);
        apply_env(&mut command);
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: a GUI-launched daemon flashes a console window per spawn
            // without it, and a Perforce workspace polls as often as a git one does. `tokio::process::Command`
            // carries its own `creation_flags` on Windows, so no `CommandExt` import is
            // needed (it would warn as unused). See `cadre-vcs`'s git runner.
            command.creation_flags(0x0800_0000);
        }
        command
            .stdin(if options.input.is_some() {
                Stdio::piped()
            } else {
                // Same reasoning as `git`: `p4` prompts for a password on a terminal, and a
                // daemon that inherits stdin turns that prompt into a permanent hang.
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = command.spawn().map_err(|source| VcsError::Spawn {
            program: "p4",
            cwd: cwd.clone(),
            source,
        })?;

        if let Some(input) = options.input.as_deref() {
            // Taken (not borrowed) so the pipe is dropped — and therefore closed — before the
            // wait below. `p4 client -i` reads the spec to EOF; leaving the handle open here is
            // a deadlock, not a slow test.
            let mut stdin = child.stdin.take().ok_or_else(|| {
                VcsError::Message("p4 stdin was not piped despite input being supplied".to_string())
            })?;
            stdin
                .write_all(input.as_bytes())
                .await
                .map_err(|source| VcsError::Io {
                    context: "writing a p4 spec to stdin".to_string(),
                    source,
                })?;
            stdin.shutdown().await.map_err(|source| VcsError::Io {
                context: "closing p4 stdin".to_string(),
                source,
            })?;
        }

        let output = child
            .wait_with_output()
            .await
            .map_err(|source| VcsError::Spawn {
                program: "p4",
                cwd,
                source,
            })?;

        Ok(RunResult {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            code: output
                .status
                .code()
                .ok_or(VcsError::Signalled { program: "p4" })?,
        })
    }
}

/// Runs `p4` in `cwd` with no stdin — the shape almost every call site wants.
pub(crate) fn in_dir(cwd: &Path) -> P4RunOptions {
    P4RunOptions::in_dir(cwd)
}
