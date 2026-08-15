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
