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
    /// The path resolves, through a link somewhere along it, to a place outside Claude's temp
    /// tree. A local user who can plant a link under the temp directory must not be able to hand a
    /// relay observer a file the daemon can read. (Raised by an independent review.)
    Escaped,
    /// A caller-supplied offset that names no position: negative.
    InvalidOffset,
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
            Self::Escaped => f.write_str("the output file is not where Claude writes one"),
            Self::InvalidOffset => f.write_str("that is not an offset"),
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
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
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
    let parent = transcript
        .parent()
        .ok_or(TaskOutputError::UnplaceableTranscript)?;
    if name(parent).as_deref() == Some("subagents") {
        let session_dir = parent
            .parent()
            .ok_or(TaskOutputError::UnplaceableTranscript)?;
        let slug_dir = session_dir
            .parent()
            .ok_or(TaskOutputError::UnplaceableTranscript)?;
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
///
/// `temp_root` is the tree the path was built under ([`output_path`]). The file is opened only
/// if it *resolves* to a place inside `<temp_root>/claude` — links are followed to check, and a
/// link is what fails the check. [`output_path`] already forbids a traversal in the *name*; this
/// forbids one on *disk*, which a lexical check cannot see.
pub fn read_window(
    temp_root: &Path,
    path: &Path,
    offset: Option<u64>,
    max_bytes: u64,
) -> Result<Window, TaskOutputError> {
    let unreadable = |err: std::io::Error| TaskOutputError::Unreadable(err.to_string());
    // The file itself must not be a link, and where it resolves must stay under the tree. Both
    // checks are on the path before it is opened; `File::open` would follow a link without a word.
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(TaskOutputError::NotFound)
        }
        Err(err) => return Err(unreadable(err)),
    };
    if meta.file_type().is_symlink() {
        return Err(TaskOutputError::Escaped);
    }
    let tree = temp_root.join("claude");
    let (resolved, resolved_tree) = match (path.canonicalize(), tree.canonicalize()) {
        (Ok(resolved), Ok(resolved_tree)) => (resolved, resolved_tree),
        (Err(err), _) | (_, Err(err)) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(TaskOutputError::NotFound)
        }
        (Err(err), _) | (_, Err(err)) => return Err(unreadable(err)),
    };
    if !resolved.starts_with(&resolved_tree) {
        return Err(TaskOutputError::Escaped);
    }

    let mut file = match std::fs::File::open(&resolved) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(TaskOutputError::NotFound)
        }
        Err(err) => return Err(unreadable(err)),
    };
    let opened = file.metadata().map_err(unreadable)?;
    // The check above and the open are two operations, and a path component swapped for a link in
    // between would be followed by the open. The handle's identity closes that: the file opened
    // must be the one inspected. Unix only - stable Rust exposes no file identity on Windows, where
    // the temp directory is per-user and a link there is the user's own. (Raised by an independent
    // review.)
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
            return Err(TaskOutputError::Escaped);
        }
    }
    let size = opened.len();
    let mut start = offset
        .unwrap_or_else(|| size.saturating_sub(TAIL_BYTES))
        .min(size);
    // Never below four bytes: a budget smaller than the next character would hold `keep` at zero
    // and the offset in place for ever, however many complete characters the file held.
    let budget = max_bytes.clamp(4, MAX_BYTES);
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

    // Never *start* mid-character either: a tail computed in bytes can land on a continuation
    // byte, and the character it belongs to cannot be reconstructed from here, so up to three of
    // them are skipped to reach the next boundary. Only for the tail: an offset a caller passes
    // back is one this function issued, on a boundary, and a continuation byte *there* is malformed
    // content that should be shown replaced, not dropped. (Raised by an independent review.)
    if offset.is_none() && start > 0 {
        let skip = buf
            .iter()
            .take(3)
            .take_while(|b| (**b & 0b1100_0000) == 0b1000_0000)
            .count();
        if skip > 0 {
            buf.drain(..skip);
            start += skip as u64;
        }
    }

    // Never end mid-character. A window that stops inside a multibyte sequence — at the budget or
    // at EOF while the writer is mid-character — leaves the incomplete tail for the next read,
    // which starts *at* it. Decoding it lossily and moving past it would corrupt the character for
    // good once its remaining bytes arrived. An outright *invalid* byte is different (see
    // `complete_utf8_len`): the file will never become valid there, so it is shown, replaced.
    let keep = complete_utf8_len(&buf);
    buf.truncate(keep);
    let text = String::from_utf8_lossy(&buf).into_owned();
    Ok(Window {
        text,
        offset: start + keep as u64,
        size,
    })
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
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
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
            Path::new("/tmp")
                .join("claude")
                .join("C--repo")
                .join("0195-sess")
                .join("tasks")
                .join("bn0zrmlgx.output")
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
            Path::new("/tmp")
                .join("claude")
                .join("C--repo")
                .join("0195-sess")
                .join("tasks")
                .join("bn0zrmlgx.output")
        );
    }

    /// **The security boundary.** A task id is the only caller-supplied component of the path, and
    /// it is refused before a path exists rather than sanitised into one.
    #[test]
    fn a_malformed_task_id_is_refused_before_any_path_is_built() {
        let transcript = Path::new("/home/u/.claude/projects/C--repo/0195-sess.jsonl");
        for bad in [
            "",
            "../etc",
            "a/b",
            "a\\b",
            "a.b",
            "a b",
            &"x".repeat(65),
            "..",
            "a:b",
        ] {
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

    /// A file where Claude would put it, under a scratch root: `<root>/claude/<slug>/<sid>/tasks/`.
    fn output_file(root: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let tasks = root
            .join("claude")
            .join("C--repo")
            .join("0195-sess")
            .join("tasks");
        std::fs::create_dir_all(&tasks).unwrap();
        let path = tasks.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn a_first_read_returns_the_tail_and_is_caught_up() {
        let root = tempdir("tail");
        let path = output_file(&root, "t.output", b"line 1\nline 2\n");
        let window = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(
            window,
            Window {
                text: "line 1\nline 2\n".to_owned(),
                offset: 14,
                size: 14
            }
        );

        // A file longer than the tail window: the newest bytes win.
        let long: String = (0..2000).map(|i| format!("row {i:06}\n")).collect();
        std::fs::write(&path, &long).unwrap();
        let window = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.size, long.len() as u64);
        assert_eq!(window.offset, window.size, "a first read lands at the end");
        assert_eq!(window.text.len() as u64, TAIL_BYTES.min(long.len() as u64));
        assert!(window.text.ends_with("row 001999\n"));
    }

    #[test]
    fn a_read_from_an_offset_returns_only_what_was_appended() {
        let root = tempdir("append");
        let path = output_file(&root, "t.output", b"first\n");
        let first = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(first.offset, 6);

        let nothing = read_window(&root, &path, Some(first.offset), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(
            nothing,
            Window {
                text: String::new(),
                offset: 6,
                size: 6
            },
            "nothing new is an empty window, not an error"
        );

        std::fs::write(&path, "first\nsecond\n").unwrap();
        let more = read_window(&root, &path, Some(first.offset), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(
            more,
            Window {
                text: "second\n".to_owned(),
                offset: 13,
                size: 13
            }
        );
    }

    /// The budget bounds one window and the next read continues where it stopped.
    #[test]
    fn the_budget_pages_a_long_file_forward() {
        let root = tempdir("budget");
        let path = output_file(&root, "t.output", b"abcdefghij");
        let a = read_window(&root, &path, Some(0), 4).unwrap();
        assert_eq!((a.text.as_str(), a.offset, a.size), ("abcd", 4, 10));
        let b = read_window(&root, &path, Some(a.offset), 4).unwrap();
        assert_eq!((b.text.as_str(), b.offset), ("efgh", 8));
        let c = read_window(&root, &path, Some(b.offset), 4).unwrap();
        assert_eq!((c.text.as_str(), c.offset), ("ij", 10));
    }

    /// A window that stops short of EOF never ends inside a character; the cut character waits
    /// for the next read. Drop the back-off and `é` arrives as two replacement characters.
    #[test]
    fn a_window_never_ends_inside_a_multibyte_character() {
        let root = tempdir("utf8");
        let path = output_file(&root, "t.output", "caf\u{e9} au lait".as_bytes()); // é: c3 a9
        let a = read_window(&root, &path, Some(0), 4).unwrap();
        assert_eq!(a.text, "caf", "the first byte of é is held back");
        assert_eq!(a.offset, 3);
        let b = read_window(&root, &path, Some(a.offset), 4).unwrap();
        assert_eq!(b.text, "\u{e9} a");
        assert_eq!(b.offset, 3 + 4);
    }

    /// **A torn character at EOF is held back, not consumed.** The writer is mid-character; decode
    /// it lossily and move past it, and when its remaining byte lands the next read starts *after*
    /// the first one — the character is corrupted for good. (Raised by an independent review.)
    #[test]
    fn a_torn_character_at_the_end_of_the_file_waits_for_its_remaining_bytes() {
        let root = tempdir("torn");
        let path = output_file(&root, "t.output", &[b'o', b'k', 0xC3]);
        let window = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.text, "ok");
        assert_eq!(window.offset, 2, "the reader stops before the torn byte");
        // The rest of `é` arrives.
        std::fs::write(&path, [b'o', b'k', 0xC3, 0xA9, b'!']).unwrap();
        let next = read_window(&root, &path, Some(window.offset), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(next.text, "\u{e9}!");
        assert_eq!(next.offset, 5);
    }

    /// An outright invalid byte is not a torn write and will never become valid: it is shown,
    /// replaced, rather than holding the read at that byte forever.
    #[test]
    fn an_invalid_byte_is_replaced_not_waited_for() {
        let root = tempdir("invalid");
        let path = output_file(&root, "t.output", &[b'a', 0xFF, b'b']);
        let window = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.text, "a\u{fffd}b");
        assert_eq!(window.offset, 3);
    }

    /// A tail computed in bytes can land inside a character; the read starts at the next boundary
    /// rather than showing a replacement character for a fragment. (Raised by an independent
    /// review.) `é` then exactly `TAIL_BYTES - 1` more bytes puts the tail start on `é`'s second byte.
    #[test]
    fn a_tail_never_starts_inside_a_multibyte_character() {
        let root = tempdir("start");
        let mut bytes = "\u{e9}".as_bytes().to_vec(); // c3 a9
        bytes.extend(std::iter::repeat_n(
            b'x',
            usize::try_from(TAIL_BYTES).unwrap() - 1,
        ));
        let path = output_file(&root, "t.output", &bytes);
        let window = read_window(&root, &path, None, MAX_BYTES_DEFAULT).unwrap();
        assert!(
            window.text.chars().all(|c| c == 'x'),
            "no replacement character for the fragment"
        );
        assert_eq!(window.text.len() as u64, TAIL_BYTES - 1);
        assert_eq!(window.offset, window.size);
    }

    /// A stray continuation byte at an offset this function issued is malformed content, shown
    /// replaced - not skipped, which would lose it for good. (Second-pass review.)
    #[test]
    fn a_stray_continuation_byte_at_a_boundary_is_replaced_not_dropped() {
        let root = tempdir("stray");
        let path = output_file(&root, "t.output", &[0x80, b'a']);
        let window = read_window(&root, &path, Some(0), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(window.text, "\u{fffd}a");
        assert_eq!(window.offset, 2);
    }

    /// A budget smaller than the next character must still make progress, or a reader asking for
    /// one byte at a time sits on `é` for ever. (Second-pass review.)
    #[test]
    fn a_budget_smaller_than_a_character_still_advances() {
        let root = tempdir("tiny");
        let path = output_file(&root, "t.output", "\u{e9}\u{e9}\u{e9}".as_bytes());
        // The floor is four bytes, so a one-byte budget reads two of the three.
        let a = read_window(&root, &path, Some(0), 1).unwrap();
        assert_eq!(a.text, "\u{e9}\u{e9}");
        assert_eq!(a.offset, 4);
        let b = read_window(&root, &path, Some(a.offset), 1).unwrap();
        assert_eq!((b.text.as_str(), b.offset), ("\u{e9}", 6));
    }

    #[test]
    fn an_offset_past_the_end_is_caught_up_not_an_error() {
        let root = tempdir("past");
        let path = output_file(&root, "t.output", b"short");
        let window = read_window(&root, &path, Some(999), MAX_BYTES_DEFAULT).unwrap();
        assert_eq!(
            window,
            Window {
                text: String::new(),
                offset: 5,
                size: 5
            }
        );
    }

    #[test]
    fn a_missing_file_is_not_found() {
        let root = tempdir("missing");
        let inside = output_file(&root, "other.output", b"");
        let missing = inside.with_file_name("nope.output");
        assert_eq!(
            read_window(&root, &missing, None, MAX_BYTES_DEFAULT),
            Err(TaskOutputError::NotFound)
        );
        // No `claude/` tree at all is the same answer.
        let bare = tempdir("bare");
        assert_eq!(
            read_window(
                &bare,
                &bare
                    .join("claude")
                    .join("x")
                    .join("y")
                    .join("tasks")
                    .join("t.output"),
                None,
                MAX_BYTES_DEFAULT
            ),
            Err(TaskOutputError::NotFound)
        );
    }

    /// **The on-disk half of the security boundary.** `output_path` forbids a traversal in the
    /// name; this forbids one a local user planted as a link. A relay observer asking for a task
    /// id whose `.output` is a symlink to the daemon user's files gets a refusal, not the file.
    /// (Raised by an independent review.) Unix only: creating a symlink on Windows needs a
    /// privilege the test runner does not have.
    #[cfg(unix)]
    #[test]
    fn an_output_file_that_is_a_link_out_of_the_tree_is_refused() {
        let root = tempdir("escape");
        let secret = root.join("secret.txt");
        std::fs::write(&secret, "the daemon user's private file").unwrap();
        let path = output_file(&root, "real.output", b"fine");
        let link = path.with_file_name("evil.output");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        assert_eq!(
            read_window(&root, &link, None, MAX_BYTES_DEFAULT),
            Err(TaskOutputError::Escaped)
        );

        // A link on a *directory* of the path escapes the same way and is caught by resolution.
        let other_root = tempdir("escape-dir");
        let tasks = other_root
            .join("claude")
            .join("C--repo")
            .join("0195-sess")
            .join("tasks");
        std::fs::create_dir_all(tasks.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(
            root.join("claude")
                .join("C--repo")
                .join("0195-sess")
                .join("tasks"),
            &tasks,
        )
        .unwrap();
        assert_eq!(
            read_window(
                &other_root,
                &tasks.join("real.output"),
                None,
                MAX_BYTES_DEFAULT
            ),
            Err(TaskOutputError::Escaped)
        );
        // And the real file under its own root still reads.
        assert_eq!(
            read_window(&root, &path, None, MAX_BYTES_DEFAULT)
                .unwrap()
                .text,
            "fine"
        );
    }

    #[test]
    fn the_budget_is_clamped_to_the_protocols_ceiling() {
        let root = tempdir("clamp");
        let path = output_file(&root, "t.output", b"x");
        // Zero and absurd budgets both land on something legal rather than panicking.
        assert_eq!(read_window(&root, &path, Some(0), 0).unwrap().text, "x");
        assert_eq!(
            read_window(&root, &path, Some(0), u64::MAX).unwrap().text,
            "x"
        );
    }
}
