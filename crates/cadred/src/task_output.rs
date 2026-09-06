//! `session.taskOutput`, the pure half — where a background shell's output file is, and how a
//! window of it is read. The daemon-facing half (finding the transcript, authorizing the caller,
//! both dispatch surfaces) is [`crate::history`], which answers this command beside
//! `session.history` because the two ask the machine the same first question.
//!
//! # The path is derived, never received
//!
//! Claude Code appends a background command's output to
//! `<tmpdir>/claude/<slug>/<sessionId>/tasks/<taskId>.output`, and writes that path into the
//! transcript — in the `Bash` result's text and in the notification's `<output-file>`. Neither is
//! read here. A path found in a transcript is a path the agent wrote, and the two halves of it are
//! already known: `<slug>/<sessionId>` is the transcript's own parent directory and file stem
//! (`~/.claude/projects/<slug>/<sessionId>.jsonl`), and `<tmpdir>` is [`std::env::temp_dir`], which
//! reads the same variables Node's `os.tmpdir()` does — `TMPDIR` on Unix, `TEMP`/`TMP` on Windows.
//! So a caller can read exactly the output files of the session it names and nothing else, and no
//! `fs.*` root is consulted because none is needed.
//!
//! A **subagent's** transcript sits one level down, at `<slug>/<sessionId>/subagents/agent-*.jsonl`,
//! and its shells are filed under the root session's `tasks/` — task ids are per process, and the
//! child runs inside the parent's. So a transcript under `subagents/` names its grandparent.
//!
//! # A window, not a tail
//!
//! One read per request: from `offset`, or from `TAIL_BYTES` before EOF when the caller has none,
//! up to `max_bytes`, backed off a partial trailing UTF-8 sequence so no reply ends mid-character.
//! The reply carries the file's `size` and the next `offset`, and a caller that wants to follow the
//! file asks again. Stateless, for the reason the spec gives (§2.2): relay viewers give the daemon
//! no disconnect to hang a subscription on.

use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};

/// Ceiling on one window, and the default. Mirrors `TASK_OUTPUT_MAX_BYTES` in
/// `packages/protocol/src/task-output.ts`.
pub const MAX_BYTES: u64 = 512 * 1024;
pub const MAX_BYTES_DEFAULT: u64 = 128 * 1024;
/// How far before EOF a read with no offset starts — the tail a pane opens on.
pub const TAIL_BYTES: u64 = 64 * 1024;

/// The longest task id accepted. Claude's are nine base-36 characters; the ceiling is generous.
const TASK_ID_MAX: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum TaskOutputError {
    /// Not a task id Claude could have minted: empty, too long, or holding a character that could
    /// name a directory. Refused before any path is built.
    InvalidTaskId,
    /// The transcript path has no `<slug>/<sessionId>` to derive from.
    UnplaceableTranscript,
    /// The output file is not on this machine — a different `TMPDIR`, a cleaned temp directory, or
    /// a session mirrored from elsewhere.
    NotFound,
    Unreadable(String),
}

impl std::fmt::Display for TaskOutputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidTaskId => f.write_str("that is not a task id"),
            Self::UnplaceableTranscript => {
                f.write_str("the session's transcript is not where Claude files one")
            }
            Self::NotFound => f.write_str("not found"),
            Self::Unreadable(reason) => write!(f, "the output could not be read: {reason}"),
        }
    }
}

/// One window of the file.
#[derive(Debug, PartialEq, Eq)]
pub struct Window {
    pub text: String,
    /// Where the next read starts. Equal to `size` when caught up.
    pub offset: u64,
    /// The file's length when it was read.
    pub size: u64,
}

/// Whether `id` is something Claude could have minted as a task id, and nothing that could steer a
/// path: alphanumerics, `-` and `_` only, 1–64 of them.
#[must_use]
pub fn is_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= TASK_ID_MAX
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `<temp_root>/claude/<slug>/<sessionId>/tasks/<task_id>.output`, derived from where the session's
/// transcript is. See the module header for why the path is built rather than read.
pub fn output_path(
    temp_root: &Path,
    transcript: &Path,
    task_id: &str,
) -> Result<PathBuf, TaskOutputError> {
    if !is_task_id(task_id) {
        return Err(TaskOutputError::InvalidTaskId);
    }
    let (slug, session_dir) = session_directory(transcript)?;
    Ok(temp_root
        .join("claude")
        .join(slug)
        .join(session_dir)
        .join("tasks")
        .join(format!("{task_id}.output")))
}

/// The `(<slug>, <sessionId>)` pair a transcript path names.
///
/// A root transcript is `<slug>/<sessionId>.jsonl`; a subagent's is
/// `<slug>/<sessionId>/subagents/agent-<id>.jsonl` and names the root session, whose process ran
/// the command.
fn session_directory(transcript: &Path) -> Result<(String, String), TaskOutputError> {
    let name = |path: &Path| path.file_name().and_then(|n| n.to_str()).map(str::to_owned);
    let parent = transcript.parent().ok_or(TaskOutputError::UnplaceableTranscript)?;
    if name(parent).as_deref() == Some("subagents") {
        let session_dir = parent.parent().ok_or(TaskOutputError::UnplaceableTranscript)?;
        let slug_dir = session_dir.parent().ok_or(TaskOutputError::UnplaceableTranscript)?;
        return match (name(slug_dir), name(session_dir)) {
            (Some(slug), Some(session)) => Ok((slug, session)),
            _ => Err(TaskOutputError::UnplaceableTranscript),
        };
    }
    let stem = transcript
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_owned)
        .ok_or(TaskOutputError::UnplaceableTranscript)?;
    match name(parent) {
        Some(slug) => Ok((slug, stem)),
        None => Err(TaskOutputError::UnplaceableTranscript),
    }
}

/// Read one window. Blocking; the caller puts it on a blocking thread.
///
/// `offset: None` starts [`TAIL_BYTES`] before EOF. An offset past the end is *caught up*, not an
/// error — the file Claude writes is only ever appended to, so a reader ahead of it is a reader
/// whose file was replaced, and the honest answer is "nothing new here".
pub fn read_window(
    path: &Path,
    offset: Option<u64>,
    max_bytes: u64,
) -> Result<Window, TaskOutputError> {
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(TaskOutputError::NotFound)
        }
        Err(err) => return Err(TaskOutputError::Unreadable(err.to_string())),
    };
    let unreadable = |err: std::io::Error| TaskOutputError::Unreadable(err.to_string());
    let size = file.metadata().map_err(unreadable)?.len();
    let start = offset.unwrap_or_else(|| size.saturating_sub(TAIL_BYTES)).min(size);
    let budget = max_bytes.clamp(1, MAX_BYTES);
    let want = usize::try_from((size - start).min(budget)).unwrap_or(usize::MAX);

    file.seek(SeekFrom::Start(start)).map_err(unreadable)?;
    let mut buf = vec![0u8; want];
    let mut filled = 0;
    while filled < want {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return Err(unreadable(err)),
        }
    }
    buf.truncate(filled);

    // Never end mid-character. A window that stops short of the file's end may have cut a
    // multibyte sequence; the incomplete tail is left for the next read, which starts *at* it. A
    // window that reached EOF is decoded as it is — a torn final character there is a torn write
    // in progress, and lossy decoding shows it rather than holding the whole line back.
    let at_end = start + filled as u64 >= size;
    let keep = if at_end { filled } else { complete_utf8_len(&buf) };
    buf.truncate(keep);
    let text = String::from_utf8_lossy(&buf).into_owned();
    Ok(Window { text, offset: start + keep as u64, size })
}

/// The longest prefix of `bytes` that ends on a UTF-8 character boundary.
fn complete_utf8_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(err) => {
            // `valid_up_to` is the boundary before the first bad sequence. If what follows is a
            // *truncated* character (`error_len() == None`) that is the cut we want; if it is an
            // outright invalid byte, keep everything — lossy decoding replaces it, and holding it
            // back would stall the read forever on a file that will never become valid there.
            match err.error_len() {
                None => err.valid_up_to(),
                Some(_) => bytes.len(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-task-output-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /* -------------------------------------------------------------- *
     * The path
     * -------------------------------------------------------------- */

    #[test]
    fn a_root_transcript_names_its_tasks_directory() {
        let path = output_path(
            Path::new("/tmp"),
            Path::new("/home/u/.claude/projects/C--repo/0195-sess.jsonl"),
            "bn0zrmlgx",
        )
        .expect("a path");
        assert_eq!(
            path,
            Path::new("/tmp").join("claude").join("C--repo").join("0195-sess").join("tasks").join("bn0zrmlgx.output")
        );
    }

    /// A child's shells run in the parent's process and are filed under the root session.
    #[test]
    fn a_subagent_transcript_names_the_root_sessions_directory() {
        let path = output_path(
            Path::new("/tmp"),
            Path::new("/home/u/.claude/projects/C--repo/0195-sess/subagents/agent-a1.jsonl"),
            "bn0zrmlgx",
        )
        .expect("a path");
        assert_eq!(
            path,
            Path::new("/tmp").join("claude").join("C--repo").join("0195-sess").join("tasks").join("bn0zrmlgx.output")
        );
    }

    /// **The security boundary.** A task id is the only caller-supplied component of the path, and
    /// it is refused before a path exists rather than sanitised into one.
    #[test]
    fn a_malformed_task_id_is_refused_before_any_path_is_built() {
        let transcript = Path::new("/home/u/.claude/projects/C--repo/0195-sess.jsonl");
        for bad in ["", "../etc", "a/b", "a\\b", "a.b", "a b", &"x".repeat(65), "..", "a:b"] {
            assert_eq!(
                output_path(Path::new("/tmp"), transcript, bad),
                Err(TaskOutputError::InvalidTaskId),
                "{bad:?} must be refused"
            );
        }
        assert!(is_task_id("bn0zrmlgx"));
        assert!(is_task_id("a334a21d4d560465a"));
        assert!(is_task_id("with-dash_and_underscore"));
    }

    #[test]
    fn a_transcript_with_no_parent_is_unplaceable() {
        assert_eq!(
            output_path(Path::new("/tmp"), Path::new("sess.jsonl"), "abc"),
            Err(TaskOutputError::UnplaceableTranscript)
        );
    }

    /* -------------------------------------------------------------- *
     * The read
     * -------------------------------------------------------------- */

    #[test]
    fn a_first_read_returns_the_tail_and_is_caught_up() {
        let dir = tempdir("tail");
        let path = dir.join("t.output");
        std::fs::write(&path, "line 1\nline 2\n").unwrap();
        let window = read_window(&path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window, Window { text: "line 1\nline 2\n".to_owned(), offset: 14, size: 14 });

        // A file longer than the tail window: the newest bytes win.
        let long: String = (0..2000).map(|i| format!("row {i:06}\n")).collect();
        std::fs::write(&path, &long).unwrap();
        let window = read_window(&path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.size, long.len() as u64);
        assert_eq!(window.offset, window.size, "a first read lands at the end");
        assert_eq!(window.text.len() as u64, TAIL_BYTES.min(long.len() as u64));
        assert!(window.text.ends_with("row 001999\n"));
    }

    #[test]
    fn a_read_from_an_offset_returns_only_what_was_appended() {
        let dir = tempdir("append");
        let path = dir.join("t.output");
        std::fs::write(&path, "first\n").unwrap();
        let first = read_window(&path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(first.offset, 6);

        let nothing = read_window(&path, Some(first.offset), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(nothing, Window { text: String::new(), offset: 6, size: 6 }, "nothing new is an empty window, not an error");

        std::fs::write(&path, "first\nsecond\n").unwrap();
        let more = read_window(&path, Some(first.offset), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(more, Window { text: "second\n".to_owned(), offset: 13, size: 13 });
    }

    /// The budget bounds one window and the next read continues where it stopped.
    #[test]
    fn the_budget_pages_a_long_file_forward() {
        let dir = tempdir("budget");
        let path = dir.join("t.output");
        std::fs::write(&path, "abcdefghij").unwrap();
        let a = read_window(&path, Some(0), 4).unwrap();
        assert_eq!((a.text.as_str(), a.offset, a.size), ("abcd", 4, 10));
        let b = read_window(&path, Some(a.offset), 4).unwrap();
        assert_eq!((b.text.as_str(), b.offset), ("efgh", 8));
        let c = read_window(&path, Some(b.offset), 4).unwrap();
        assert_eq!((c.text.as_str(), c.offset), ("ij", 10));
    }

    /// A window that stops short of EOF never ends inside a character; the cut character waits
    /// for the next read. Drop the back-off and `é` arrives as two replacement characters.
    #[test]
    fn a_window_never_ends_inside_a_multibyte_character() {
        let dir = tempdir("utf8");
        let path = dir.join("t.output");
        std::fs::write(&path, "caf\u{e9} au lait".as_bytes()).unwrap(); // é is 2 bytes: c3 a9
        let a = read_window(&path, Some(0), 4).unwrap();
        assert_eq!(a.text, "caf", "the first byte of é is held back");
        assert_eq!(a.offset, 3);
        let b = read_window(&path, Some(a.offset), 4).unwrap();
        assert_eq!(b.text, "\u{e9} a");
        assert_eq!(b.offset, 3 + 4);
    }

    /// At EOF a torn character is a write in progress; it is shown lossily rather than withheld.
    #[test]
    fn a_torn_character_at_the_end_of_the_file_is_not_held_back() {
        let dir = tempdir("torn");
        let path = dir.join("t.output");
        std::fs::write(&path, [b'o', b'k', 0xC3]).unwrap();
        let window = read_window(&path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.text, "ok\u{fffd}");
        assert_eq!(window.offset, 3, "the reader stays at the end, not one byte behind it forever");
    }

    #[test]
    fn an_offset_past_the_end_is_caught_up_not_an_error() {
        let dir = tempdir("past");
        let path = dir.join("t.output");
        std::fs::write(&path, "short").unwrap();
        let window = read_window(&path, Some(999), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window, Window { text: String::new(), offset: 5, size: 5 });
    }

    #[test]
    fn a_missing_file_is_not_found() {
        let dir = tempdir("missing");
        assert_eq!(
            read_window(&dir.join("nope.output"), None, MAX_BYTES_DEFAULT),
            Err(TaskOutputError::NotFound)
        );
    }

    #[test]
    fn the_budget_is_clamped_to_the_protocols_ceiling() {
        let dir = tempdir("clamp");
        let path = dir.join("t.output");
        std::fs::write(&path, "x").unwrap();
        // Zero and absurd budgets both land on something legal rather than panicking.
        assert_eq!(read_window(&path, Some(0), 0).unwrap().text, "x");
        assert_eq!(read_window(&path, Some(0), u64::MAX).unwrap().text, "x");
    }
}
