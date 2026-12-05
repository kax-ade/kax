//! `mirror/` — what the two read-only transcript adapters share: the file tailer, the injected-
//! input table, and the vocabulary for a record neither normalizer could classify.

pub mod human_input;
pub mod spawn_source;
pub mod tail;
pub mod task_notification;
pub mod title;
pub mod transcript;

pub use human_input::{
    extract_claude_human_input, extract_codex_human_input, HumanInput, InjectedSpan, InjectionKind,
};
pub use spawn_source::{claude_spawn_origin, codex_spawn_origin, gemini_spawn_origin, SpawnOrigin};
pub use tail::{start, FileTailer, FileTailerOptions, TailerHandle};
pub use transcript::{human_turn, report_unknown, unclassified_record, TranscriptNormalizeOptions};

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
    /// The session this transcript is a **subagent** of, when it is one: Claude's
    /// `<session>/subagents/agent-*.jsonl` names its parent in every record's `sessionId`; a Codex
    /// rollout with `thread_source: "subagent"` names it in `source.subagent.thread_spawn.
    /// parent_thread_id`. Both ids are the parent's *native* id; the daemon resolves a CADRE-spawned
    /// parent's to its session id at registration (`docs/superpowers/specs/2026-09-03-native-
    /// subagents-design.md` §2.2). `None` for a conversation of its own.
    pub parent_session_id: Option<String>,
    /// The parent's tool call that started this child - Claude's `agent-<id>.meta.json` carries the
    /// `toolUseId`. The other half of the client's join: the live SDK stream's `tool_result` does not
    /// name the child, so the child names the call instead. Codex has no sidecar and joins through
    /// `spawn_agent`'s output alone.
    pub parent_tool_call_id: Option<String>,
    pub subagent_path: Option<String>,
    /// What started this conversation, from the vendor's own metadata ([`spawn_source`]). `None`
    /// when the transcript names nothing — never a guess. Issue #977.
    pub spawn_source: Option<cadre_protocol::generated::SessionSpawnSource>,
    /// The raw vendor word behind [`Self::spawn_source`], for display only.
    pub spawn_source_detail: Option<String>,
}

impl MirrorLocation {
    /// Started by a script or an agent (`claude -p`, an SDK job, `codex exec`). The daemon still
    /// clears this for a conversation it tracks; see `discovered_summary`.
    #[must_use]
    pub fn is_automated(&self) -> bool {
        self.spawn_source
            .as_ref()
            .is_some_and(cadre_protocol::generated::SessionSpawnSource::is_automated)
    }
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
    let mut out = Vec::new();
    head_lines_until(path, budget, |line| {
        out.push(line.to_owned());
        false
    })
    .await;
    out
}

/// Chunk read while growing the head buffer. See [`head_lines_until`] for why this is not the
/// budget.
const HEAD_CHUNK: usize = 16 * 1024;

/// [`head_lines`], but stopping as soon as the caller has seen enough.
///
/// `stop` is called with each complete line in order and returns `true` to end the read. **The
/// answer is identical to `head_lines(..).into_iter().find(..)`** — same lines, same order, same
/// trailing-fragment rule — and the difference is only how much of the file was touched to produce
/// it.
///
/// That difference is the whole reason this exists. `locate_claude` wants the first record carrying a
/// `cwd`, which in a real transcript is within the first few hundred bytes; the budget is a
/// [`crate::claude_tail`] *ceiling* for the pathological case where a long first prompt pushes it
/// back. Filling the whole 256 KiB regardless meant every candidate cost a quarter-megabyte of I/O,
/// which was affordable only while a freshness window kept the candidate set to a day's work. With
/// no window the candidate set is the whole corpus — 2,507 files on the machine this was measured on
/// — and 256 KiB apiece is 640 MB of reads per cold sweep to answer a question the first chunk
/// almost always settles.
///
/// The chunk size is not the budget and must not be confused with it: `HEAD_CHUNK` is how much is
/// read per syscall, `budget` is the point at which the search gives up. A file whose `cwd` is late
/// still gets the full budget, one chunk at a time.
pub async fn head_lines_until(
    path: &std::path::Path,
    budget: usize,
    mut stop: impl FnMut(&str) -> bool,
) {
    use tokio::io::AsyncReadExt as _;
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return;
    };
    let mut buf = Vec::new();
    // How much of `buf` has already been handed to `stop`, so a chunk that completes a line does not
    // re-deliver the lines before it.
    let mut consumed = 0usize;
    while buf.len() < budget {
        let want = HEAD_CHUNK.min(budget - buf.len());
        let base = buf.len();
        buf.resize(base + want, 0);
        // `read` in a loop rather than once: a single call may return a short count for a file being
        // appended to, and stopping at the first short read is how the record after a large prompt
        // goes missing.
        let mut filled = 0usize;
        let mut eof = false;
        while filled < want {
            match file.read(&mut buf[base + filled..]).await {
                Ok(0) => {
                    eof = true;
                    break;
                }
                Ok(n) => filled += n,
                Err(_) => return,
            }
        }
        buf.truncate(base + filled);
        // Only complete lines are delivered: a truncated JSON object does not parse, so keeping the
        // fragment would usually be a slower route to the same refusal -- but it could also truncate
        // a `cwd` into something shorter that still parses, and a wrong directory is worse than a
        // retry.
        let text = String::from_utf8_lossy(&buf);
        if let Some(end) = text.rfind('\n') {
            if end >= consumed {
                for line in text[consumed..end].split('\n') {
                    let line = line.trim();
                    if !line.is_empty() && stop(line) {
                        return;
                    }
                }
                consumed = end + 1;
            }
        }
        if eof {
            return;
        }
    }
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

    /// The stop is what makes the wider walk affordable, so it has to actually stop.
    ///
    /// Asserted on the lines *delivered* rather than on bytes read, because that is the property the
    /// caller depends on: `locate_claude` returns at the first record with a `cwd` and must not be
    /// handed the rest of a 300 MB rollout's head to no purpose.
    #[tokio::test]
    async fn head_lines_until_stops_when_the_caller_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        std::fs::write(&path, "one\ntwo\nthree\nfour\n").unwrap();
        let mut seen = Vec::new();
        head_lines_until(&path, 64 * 1024, |line| {
            seen.push(line.to_owned());
            line == "two"
        })
        .await;
        assert_eq!(seen, vec!["one".to_string(), "two".to_string()]);
    }

    /// Chunking must not lose or duplicate a line, including one that straddles a chunk boundary.
    ///
    /// `HEAD_CHUNK` is 16 KiB, so records this size cross it repeatedly. The failure this pins is not
    /// hypothetical: a per-chunk "keep only what ended on a newline" rule that forgot how much it had
    /// already delivered would re-emit every earlier line on each chunk.
    #[tokio::test]
    async fn head_lines_neither_loses_nor_repeats_a_line_across_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.jsonl");
        let filler = "x".repeat(6000);
        let written: Vec<String> = (0..12).map(|i| format!("{i}-{filler}")).collect();
        // No trailing newline on the last record: it is a fragment and must be dropped.
        std::fs::write(&path, format!("{}\nfragment", written.join("\n"))).unwrap();
        assert_eq!(head_lines(&path, 256 * 1024).await, written);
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
