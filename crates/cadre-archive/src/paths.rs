//! Where a restored fork transcript has to land so the vendor CLI finds it.
//!
//! Port of `archive/paths.ts`. These paths are not this crate's choice: Claude Code and Codex
//! each discover conversations by scanning a fixed directory layout, so a restored transcript
//! written anywhere else is invisible to the tool that is supposed to resume it. The layouts are
//! reproduced exactly, including the parts that look like mistakes.

use std::path::{Path, PathBuf};

use time::UtcDateTime;

use crate::error::Result;

/// Overrides for [`reconstruct_claude_path`]; `projects_root` exists for tests.
#[derive(Debug, Default, Clone)]
pub struct ClaudePathOptions {
    /// Defaults to [`claude_projects_root`].
    pub projects_root: Option<PathBuf>,
}

/// Overrides for [`reconstruct_codex_path`]; `sessions_root` exists for tests.
#[derive(Debug, Default, Clone)]
pub struct CodexPathOptions {
    /// Defaults to [`codex_sessions_root`].
    pub sessions_root: Option<PathBuf>,
}

/// UTC timestamp for a Codex rollout filename.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexRolloutTime {
    utc: UtcDateTime,
    leap_second: bool,
}

impl From<UtcDateTime> for CodexRolloutTime {
    fn from(utc: UtcDateTime) -> Self {
        Self {
            utc,
            leap_second: false,
        }
    }
}

impl CodexRolloutTime {
    /// Represent second 60 using the date, minute, and fraction of an instant in second 59.
    #[must_use]
    pub fn from_leap_second(utc: UtcDateTime) -> Option<Self> {
        (utc.second() == 59).then_some(Self {
            utc,
            leap_second: true,
        })
    }
}

/// `~/.claude/projects`.
///
/// Returns an empty path if the home directory cannot be determined, which is what
/// `os.homedir()` effectively does on a machine with no `HOME`/`USERPROFILE` — the caller is
/// expected to have supplied an override long before that matters.
#[must_use]
pub fn claude_projects_root() -> PathBuf {
    home_dir().join(".claude").join("projects")
}

/// `~/.codex/sessions`.
#[must_use]
pub fn codex_sessions_root() -> PathBuf {
    home_dir().join(".codex").join("sessions")
}

/// Claude Code's project-directory name for a working directory: every `:`, `\`, `/` and `.`
/// becomes `-`.
///
/// This is lossy and **not** injective — `a.b` and `a/b` collide, and so do `C:\x` and `C--x`.
/// That is Claude Code's scheme, not ours; deriving a different (say, hashed) name here would
/// put the transcript in a directory the CLI never looks in. The TypeScript regex is
/// `/[:\\/.]/g`, which is these four characters and no others: `~` and spaces survive.
#[must_use]
pub fn claude_project_hash_for(cwd: &str) -> String {
    cwd.chars()
        .map(|c| match c {
            ':' | '\\' | '/' | '.' => '-',
            other => other,
        })
        .collect()
}

/// `<projects>/<hash(cwd)>/<session>.jsonl`, creating the directory.
///
/// # Errors
/// If the directory cannot be created.
pub async fn reconstruct_claude_path(
    new_session_id: &str,
    cwd: &str,
    options: &ClaudePathOptions,
) -> Result<PathBuf> {
    validate_session_id(new_session_id)?;
    let root = options
        .projects_root
        .clone()
        .unwrap_or_else(claude_projects_root);
    let dir = root.join(claude_project_hash_for(cwd));
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir.join(format!("{new_session_id}.jsonl")))
}

/// `<sessions>/YYYY/MM/DD/rollout-<iso>-<session>.jsonl`, creating the directory.
///
/// The timestamp is JavaScript's `Date.toISOString()` with `:` and `.` replaced by `-`, i.e.
/// `2026-06-26T01-02-03-004Z`. Milliseconds are always three digits and the zone is always
/// literal `Z`, because `locateCodex` matches this filename shape to find the rollout again.
///
/// # Errors
/// If the directory cannot be created.
pub async fn reconstruct_codex_path(
    new_session_id: &str,
    now: CodexRolloutTime,
    options: &CodexPathOptions,
) -> Result<PathBuf> {
    validate_session_id(new_session_id)?;
    let root = options
        .sessions_root
        .clone()
        .unwrap_or_else(codex_sessions_root);
    // `getUTCFullYear()` is not zero-padded in the TypeScript either — a year < 1000 would
    // produce a three-character directory in both implementations. Reproduced rather than
    // fixed: the directory is *found* by the same code that writes it, so agreeing with the
    // TypeScript matters more than agreeing with ISO 8601.
    let (year, month, day) = now.utc.to_calendar_date();
    let month = format!("{:02}", u8::from(month));
    let day = format!("{day:02}");
    let dir = root.join(year.to_string()).join(&month).join(&day);
    let file_year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+05}")
    };
    let (hour, minute, second, millisecond) = now.utc.as_hms_milli();
    let second = second + u8::from(now.leap_second);
    let stamp =
        format!("{file_year}-{month}-{day}T{hour:02}-{minute:02}-{second:02}-{millisecond:03}Z");
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir.join(format!("rollout-{stamp}-{new_session_id}.jsonl")))
}

fn validate_session_id(session_id: &str) -> Result<()> {
    let valid = !session_id.is_empty()
        && session_id != "."
        && session_id != ".."
        && !session_id.contains(['/', '\\', ':'])
        && !session_id.chars().any(char::is_control)
        && Path::new(session_id)
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)));
    if valid {
        Ok(())
    } else {
        Err(crate::error::ArchiveError::message(
            "archive session id is not a safe file name",
        ))
    }
}

/// `os.homedir()`, via the platform's environment variables.
///
/// No `dirs`/`home` dependency for two lookups. `USERPROFILE` is checked first on Windows
/// because that is what `os.homedir()` uses there, and a `HOME` set by a POSIX-flavoured shell
/// (this repo is developed under Git Bash, which sets it) would otherwise send transcripts to a
/// different directory than the Node daemon uses.
pub(crate) fn home_dir() -> PathBuf {
    #[cfg(windows)]
    let vars = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let vars = ["HOME"];
    for var in vars {
        if let Some(value) = std::env::var_os(var) {
            if !value.is_empty() {
                return PathBuf::from(value);
            }
        }
    }
    PathBuf::from(Path::new(""))
}
