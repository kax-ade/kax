//! `claude-tail/` — the read-only mirror of a Claude Code transcript file.

pub mod normalize;
pub mod thread;

pub use normalize::{normalize_claude_transcript_line, normalize_claude_transcript_record};
pub use thread::{ClaudeThread, MarkerPhase, ThreadItem};

use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, Vendor};
use serde_json::json;

use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::{first_line, MirrorLocation, TranscriptNormalizeOptions};
use crate::queue::{self, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    SpawnOptions,
};

/// Derive mirror metadata from a Claude transcript file path.
///
/// `session_id` is the filename stem (which is also the `--resume` id); `cwd` is read from the
/// first JSON line. `None` means "this is not a Claude transcript, or not one that can be
/// identified yet" — a file whose first line has not been written is the ordinary case a discovery
/// loop retries, not an error.
pub async fn locate_claude(path: &std::path::Path) -> Option<MirrorLocation> {
    let session_id = path.file_name()?.to_string_lossy().trim_end_matches(".jsonl").to_string();
    let first = first_line(path).await?;
    let record = serde_json::from_str::<serde_json::Value>(&first).ok()?;
    // Claude Code 2.1.x writes Task-tool subagent transcripts to
    // `<session>/subagents/agent-*.jsonl`, every record flagged (see `thread::ClaudeThread`).
    // They carry a `cwd`, so the check below would adopt them — and they are not sessions:
    // `claude --resume` never offers one, and the id derived from the filename stem
    // ("agent-…") is not one it accepts, so a take-over of one could not succeed.
    if record.get("isSidechain") == Some(&serde_json::json!(true)) {
        return None;
    }
    let cwd = record.get("cwd")?.as_str().filter(|c| !c.is_empty())?.to_string();
    Some(MirrorLocation {
        vendor: Vendor::Claude,
        session_id: session_id.clone(),
        resume_id: session_id,
        cwd,
    })
}

/// Ceiling on the records held for one branch decision.
///
/// Only reached by a catch-up read of a file that grew by megabytes while unwatched; past it the
/// batch is resolved as it stands, which costs the precision of a fork that straddles the boundary,
/// not correctness.
const MAX_BATCH_RECORDS: usize = 4096;

/// Read-only adapter: mirrors a Claude transcript file.
///
/// `args.transcriptPath` is required; `args.pollMs` overrides the tail interval and
/// `startOffset`/`backfillBytes`/`backfillLines`/`maxChunkBytes` bound the backfill.
/// `args.rawUnknownLines` re-enables the raw JSONL fallback for records the normalizer cannot
/// classify (debugging only). `send` and `respond_permission` refuse.
#[derive(Debug, Default)]
pub struct ClaudeTailAdapter;

#[async_trait]
impl AgentAdapter for ClaudeTailAdapter {
    fn id(&self) -> &'static str {
        "claude-tail"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities { interactive_approvals: false, mode: None }
    }

    // No `probe`: this adapter spawns no vendor program, and a registry must not turn "nothing to
    // probe" into a refusal to advertise.

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let path = opts
            .arg_str("transcriptPath")
            .ok_or_else(|| {
                AdapterError::BadRequest("claude-tail requires a string args.transcriptPath".into())
            })?
            .to_string();
        let (mut tailer, mut lines) =
            FileTailer::new(&path, FileTailerOptions::from_args(&opts.args));
        let (sink, events) = queue::channel();
        let raw_unknown = opts.arg_true("rawUnknownLines");
        let offset = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let published = Arc::clone(&offset);
        let poll = std::time::Duration::from_millis(
            FileTailerOptions::from_args(&opts.args)
                .poll_ms
                .unwrap_or(crate::mirror::tail::DEFAULT_POLL_MS),
        );

        // Lines in, conversation out.
        //
        // A transcript's records form a tree rather than a list, so what reaches the wire is decided
        // per *batch* rather than per line ([`thread`]): everything the tailer has already produced
        // is resolved together. That makes the backfill window one batch — a reader attaching to a
        // conversation the human rewound gets the surviving thread, not both branches interleaved —
        // while a live tail, which yields a line at a time, still streams a line at a time.
        // A clone for the loop, because the session keeps the original: `stop` closes it, and the
        // close is the only thing that ends this loop. See `TailSession::sink`.
        let pump = sink.clone();
        tokio::spawn(async move {
            let mut thread = ClaudeThread::default();
            let opts = TranscriptNormalizeOptions::raw(raw_unknown);
            loop {
                // Checked *before* the poll as well as after the drain: a `stop` that lands while
                // this loop sleeps must not be followed by a read that advances the byte offset for
                // events the closed sink then discards. `tail_offset` is what an evicted mirror
                // resumes from, so those bytes would be a hole in the transcript nothing re-reads.
                if pump.is_closed() {
                    return;
                }
                tailer.poll().await;
                published.store(tailer.offset(), std::sync::atomic::Ordering::Relaxed);
                while let Some(line) = lines.try_recv() {
                    thread.push(line);
                    if lines.pending() == 0 || thread.pending() >= MAX_BATCH_RECORDS {
                        for item in thread.flush() {
                            for event in events_of(&item, &opts) {
                                pump.push(event);
                            }
                        }
                    }
                }
                if pump.is_closed() {
                    return;
                }
                tokio::time::sleep(poll).await;
            }
        });

        Ok((Box::new(TailSession { offset, sink }), events))
    }
}

fn events_of(
    item: &ThreadItem,
    opts: &TranscriptNormalizeOptions,
) -> Vec<crate::types::NormalizedEvent> {
    match item {
        ThreadItem::Marker { phase, detail } => {
            vec![crate::types::NormalizedEvent::new(
                EventKind::Status,
                match detail {
                    None => json!({ "phase": phase.as_str() }),
                    Some(detail) => json!({ "phase": phase.as_str(), "detail": detail }),
                },
            )]
        }
        // A line the reconstruction could not parse falls back to the line-based entry point, which
        // is the one that tells "<unparseable>" from "<non-object>".
        ThreadItem::Record { line, record: None } => normalize_claude_transcript_line(line, opts),
        ThreadItem::Record { line, record: Some(record) } => {
            normalize_claude_transcript_record(record, line, opts)
        }
    }
}

/// The session half of both transcript mirrors.
///
/// Shared by [`ClaudeTailAdapter`] and [`crate::codex_tail::CodexTailAdapter`] because the two are
/// identical: a byte offset and two refusals. The TypeScript shares it by importing
/// `ReadOnlySessionError` across the two files, which is the same coupling with less of it
/// expressed.
#[derive(Debug)]
pub(crate) struct TailSession {
    pub(crate) offset: Arc<std::sync::atomic::AtomicU64>,
    /// The producing half of this mirror's stream, kept for [`AgentSession::stop`] alone.
    ///
    /// See [`crate::queue::EventSink::close`]: this is the same "the last sender lives inside the
    /// thing being stopped" hazard the PTY session documents, one adapter later. The poll loop holds
    /// a clone, so nothing here can end the stream except closing it.
    pub(crate) sink: crate::queue::EventSink,
}

#[async_trait]
impl AgentSession for TailSession {
    async fn send(&self, _text: &str) -> Result<(), AdapterError> {
        Err(AdapterError::ReadOnlySession)
    }

    async fn respond_permission(
        &self,
        _request_id: &str,
        _allow: bool,
        _scope: ApprovalScope,
        _by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        Err(AdapterError::ReadOnlySession)
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        // Nothing to kill — and that is not the same as nothing to do, which is what this used to
        // assume. There is no process, so the only thing a stop can end is the stream, and it has to:
        // `SessionManager::stop` waits for the pump that owns the receiver, and that pump is the only
        // thing that would ever drop it. Relying on the drop is therefore a cycle, and the symptom is
        // a take-over that hangs forever with nothing on the wire (#229). `events.close()` is what
        // the TypeScript's `async stop() { tailer.stop(); events.close(); }` did by hand; the poll
        // loop then leaves on its next turn, because a closed sink is what it tests for.
        self.sink.close();
        Ok(())
    }

    fn tail_offset(&self) -> Option<u64> {
        Some(self.offset.load(std::sync::atomic::Ordering::Relaxed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_mirror_normalizes_the_surviving_thread_of_a_rewound_conversation() {
        // The backfill window is one batch, so an abandoned branch never reaches the wire.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let body = [
            json!({ "uuid": "root", "type": "attachment", "parentUuid": null }),
            json!({ "uuid": "old", "type": "user", "parentUuid": "root", "message": { "content": "first try" } }),
            json!({ "uuid": "new", "type": "user", "parentUuid": "root", "message": { "content": "second try" } }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();

        let mut opts = SpawnOptions::new("/tmp");
        opts.args.insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (_session, mut events) = ClaudeTailAdapter.start(opts).await.unwrap();

        let event = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind, EventKind::UserMessage);
        assert_eq!(event.data["text"], json!("second try"));
    }

    #[tokio::test]
    async fn a_mirror_refuses_to_be_written_to() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        std::fs::write(&path, "").unwrap();
        let mut opts = SpawnOptions::new("/tmp");
        opts.args.insert("transcriptPath".into(), json!(path.to_string_lossy()));
        let (session, _events) = ClaudeTailAdapter.start(opts).await.unwrap();
        assert!(matches!(session.send("hi").await, Err(AdapterError::ReadOnlySession)));
        assert!(matches!(
            session.respond_permission("t", true, ApprovalScope::Once, None).await,
            Err(AdapterError::ReadOnlySession)
        ));
    }

    /// **`stop` has to end the stream, because the daemon waits for exactly that** (#229).
    ///
    /// `SessionManager::stop` stops the agent and then waits for the pump that owns the `Events`
    /// receiver to record its end (`Inner::await_pump`). The pump ends when the stream does, and the
    /// stream ends when the last sink closes — so a `stop` that closes nothing is a deadlock rather
    /// than a no-op: the receiver is dropped only when the pump ends, and the pump ends only when
    /// the sink behind it goes. Every take-over of a mirrored conversation went through that
    /// `stop`, so it hung there forever with nothing on the wire; the occupying process had already
    /// been asked to leave, which is the part that makes it worse than a refusal.
    ///
    /// The receiver is deliberately still held here. Dropping it is what the old comment relied on,
    /// and the one caller that matters cannot: it is the thing being waited for.
    #[tokio::test]
    async fn stopping_a_mirror_ends_its_event_stream() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        std::fs::write(
            &path,
            format!(
                "{}\n",
                json!({ "uuid": "u-1", "parentUuid": null, "type": "user", "cwd": "/repo", "message": { "content": "hello" } })
            ),
        )
        .unwrap();
        let mut opts = SpawnOptions::new("/tmp");
        opts.args.insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (session, mut events) = ClaudeTailAdapter.start(opts).await.unwrap();
        // The backfill first, so the close is not racing an event the mirror had already produced.
        let first = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("the mirror never replayed the transcript")
            .expect("the stream ended before the backfill");
        assert_eq!(first.kind, EventKind::UserMessage);

        session.stop().await.unwrap();
        let drained = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while events.recv().await.is_some() {}
        })
        .await;
        assert!(
            drained.is_ok(),
            "stop left the stream open, so a daemon waiting for this session's pump waits forever"
        );
    }

    #[tokio::test]
    async fn a_mirror_without_a_transcript_path_is_refused_at_spawn() {
        let err = ClaudeTailAdapter.start(SpawnOptions::new("/tmp")).await.unwrap_err();
        assert!(err.to_string().contains("transcriptPath"), "{err}");
    }

    #[tokio::test]
    async fn locate_reads_the_session_id_from_the_name_and_the_cwd_from_the_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc-123.jsonl");
        std::fs::write(&path, "{\"cwd\":\"/repo\",\"type\":\"attachment\"}\n").unwrap();
        let found = locate_claude(&path).await.unwrap();
        assert_eq!(found.session_id, "abc-123");
        assert_eq!(found.resume_id, "abc-123");
        assert_eq!(found.cwd, "/repo");
        assert_eq!(found.vendor, Vendor::Claude);
    }

    #[tokio::test]
    async fn a_transcript_whose_first_line_has_no_cwd_is_not_locatable_yet() {
        // The ordinary case a discovery loop retries — not an error.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        std::fs::write(&path, "{\"type\":\"attachment\"}\n").unwrap();
        assert!(locate_claude(&path).await.is_none());
        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "").unwrap();
        assert!(locate_claude(&empty).await.is_none());
    }

    #[tokio::test]
    async fn a_subagent_transcript_is_not_a_session() {
        // `<session>/subagents/agent-*.jsonl` carries a cwd, so only the sidechain flag
        // separates it from a real transcript.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-a1d1f8561a527f516.jsonl");
        std::fs::write(&path, "{\"isSidechain\":true,\"cwd\":\"/repo\",\"type\":\"user\"}\n")
            .unwrap();
        assert!(locate_claude(&path).await.is_none());
    }

    /// Parity with the TypeScript, which had to grow an explicit guard: `JSON.parse("null")`
    /// succeeds there and field access on it throws, where `Value::Null.get(..)` is just `None`.
    #[tokio::test]
    async fn a_first_line_that_is_a_bare_json_null_is_refused_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("weird.jsonl");
        std::fs::write(&path, "null\n").unwrap();
        assert!(locate_claude(&path).await.is_none());
    }

    #[tokio::test]
    async fn a_transcript_marked_not_a_sidechain_is_still_located() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc-123.jsonl");
        std::fs::write(&path, "{\"isSidechain\":false,\"cwd\":\"/repo\",\"type\":\"user\"}\n")
            .unwrap();
        assert_eq!(locate_claude(&path).await.unwrap().session_id, "abc-123");
    }
}
