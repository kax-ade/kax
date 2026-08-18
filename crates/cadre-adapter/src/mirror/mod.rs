//! `mirror/` — what the two read-only transcript adapters share: the file tailer, the injected-
//! input table, and the vocabulary for a record neither normalizer could classify.

pub mod human_input;
pub mod tail;
pub mod transcript;

pub use human_input::{
    extract_claude_human_input, extract_codex_human_input, HumanInput, InjectedSpan, InjectionKind,
};
pub use tail::{start, FileTailer, FileTailerOptions, TailerHandle};
pub use transcript::{
    human_turn, report_unknown, unclassified_record, TranscriptNormalizeOptions,
};

/// A mirrored session's identity, derived from its transcript path.
///
/// Shared by both locators because the daemon's discovery loop treats them alike: it has a path,
/// and it needs to know which conversation that path *is* before it can decide whether it is
/// already mirroring it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorLocation {
    pub vendor: cadre_protocol::generated::Vendor,
    pub session_id: String,
    /// The id to hand the vendor CLI to continue this conversation. Equal to `session_id` for both
    /// vendors today, and separate because nothing guarantees the next one agrees.
    pub resume_id: String,
    pub cwd: String,
}

/// Read the first newline-delimited line of a file (bounded to 64 KiB), or `None` if the file is
/// missing or empty.
///
/// `internal/firstLine.ts`. The bound is what keeps a locator from reading a 300 MB rollout into
/// memory to answer "what `cwd` is this": both vendors put the metadata record first, so the answer
/// is always in the first few hundred bytes, and a file whose first line is longer than 64 KiB is
/// not one either locator can read anyway.
/// Every **complete** line in the first `budget` bytes of a file.
///
/// [`first_line`]'s neighbour, and bounded for the same reason: a locator must not read a transcript
/// that a live agent is appending to.
///
/// Exists because "the first line" turned out not to be where a Claude transcript keeps its `cwd` —
/// the file opens with a `queue-operation` record that has none. See `locate_claude`.
///
/// **The budget is bytes and there is no record count**, deliberately. A cap of "the first N records"
/// is a second, arbitrary bound, and the failure it produces is the one this helper exists to fix: a
/// vendor adding an (N+1)th preamble record switches mirroring off again, silently and permanently,
/// because a file's opening records never change. One bound is enough.
///
/// The last line is dropped unless the read ended on a newline. A truncated JSON object does not
/// parse, so keeping it would usually be a slower route to the same `None` — but it could also
/// truncate a `cwd` into something shorter that still parses, and a wrong directory is worse than a
/// retry. (Both raised by an independent review.)
pub async fn head_lines(path: &std::path::Path, budget: usize) -> Vec<String> {
    use tokio::io::AsyncReadExt as _;
    let Ok(mut file) = tokio::fs::File::open(path).await else { return Vec::new() };
    let mut buf = vec![0u8; budget];
    let mut filled = 0usize;
    // `read` in a loop rather than once: a single call may return a short count for a file being
    // appended to, and stopping at the first short read is how the record after a large prompt goes
    // missing.
    while filled < buf.len() {
        match file.read(&mut buf[filled..]).await {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return Vec::new(),
        }
    }
    if filled == 0 {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf[..filled]);
    let complete = match text.rfind('\n') {
        Some(end) => &text[..end],
        // Nothing complete yet: one line still being written, and no way to know how much of it.
        None => return Vec::new(),
    };
    complete
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

pub async fn first_line(path: &std::path::Path) -> Option<String> {
    use tokio::io::AsyncReadExt as _;
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let mut buf = vec![0u8; 64 * 1024];
    let read = file.read(&mut buf).await.ok()?;
    if read == 0 {
        return None;
    }
    let text = String::from_utf8_lossy(&buf[..read]);
    let line = match text.find('\n') {
        Some(i) => &text[..i],
        None => &text[..],
    };
    let line = line.trim();
    if line.is_empty() {
        None
    } else {
        Some(line.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn first_line_reads_only_the_first_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        std::fs::write(&path, "{\"cwd\":\"/x\"}\n{\"type\":\"user\"}\n").unwrap();
        assert_eq!(first_line(&path).await.as_deref(), Some("{\"cwd\":\"/x\"}"));
    }

    #[tokio::test]
    async fn a_missing_or_empty_file_has_no_first_line() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(first_line(&dir.path().join("nope.jsonl")).await, None);
        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "").unwrap();
        assert_eq!(first_line(&empty).await, None);
    }
}
