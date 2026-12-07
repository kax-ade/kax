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
use crate::mirror::{MirrorLocation, TranscriptNormalizeOptions};
use crate::queue::{self, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    SpawnOptions,
};

/// Derive mirror metadata from a Claude transcript file path.
///
/// `session_id` is the filename stem (which is also the `--resume` id); `cwd` is read from the first
/// record that carries one. `None` means "this is not a Claude transcript, or not one that can be
/// identified yet" — a file whose opening records have not been written is the ordinary case a
/// discovery loop retries, not an error.
///
/// # It reads the first few records, not the first one, and that is a fix
///
/// This asked the **first line** for a `cwd`. Claude Code 2.1.168 opens a transcript with a
/// `queue-operation` record, which carries a `sessionId` and no `cwd`, so `locate` answered `None`
/// and discovery never adopted the session — silently, because "not locatable yet" is a state it
/// retries rather than reports. Measured against a real machine: `cadre ps` listed **one** of its
/// sessions and **nine** after this change — the one it did list was the only transcript whose first
/// record happened to be a `user`.
///
/// The scan is bounded by [`HEAD_BUDGET`] bytes — one bound, not two — so a file whose `cwd` lies
/// beyond it is treated as not-yet-locatable, which is the answer this gave before for every such
/// file. It takes the first `cwd` any record carries; a well-formed transcript is one session's, so
/// that is that session's directory, and the invariant is relied on rather than enforced.
pub async fn locate_claude(path: &std::path::Path) -> Option<MirrorLocation> {
    let session_id = path
        .file_name()?
        .to_string_lossy()
        .trim_end_matches(".jsonl")
        .to_string();
    let is_child_file = session_id.starts_with("agent-");
    // The **first** record carrying a `cwd` decides, so the read stops there rather than filling
    // `HEAD_BUDGET` for every candidate. Same answer as scanning the whole head; see
    // `mirror::head_lines_until` for why the difference matters now that discovery has no freshness
    // window and the candidate set is the whole corpus.
    let mut decided: Option<(String, Option<String>, Option<crate::mirror::SpawnOrigin>)> = None;
    crate::mirror::head_lines_until(path, HEAD_BUDGET, |line| {
        let Ok(record) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        let Some(found) = record
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .filter(|c| !c.is_empty())
        else {
            return false;
        };
        // Claude Code 2.1.x writes an `Agent`-tool child to `<session>/subagents/agent-*.jsonl`, every
        // record flagged `isSidechain` and every record naming the parent in `sessionId` (see
        // `thread::ClaudeThread`). Such a file is adopted as a session **of its own, linked to its
        // parent** — the daemon keeps it read-only, because `claude --resume` never offers an
        // `agent-…` id (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.1).
        //
        // Decided on the record that supplies the `cwd`, which is the record identifying the file. A
        // subagent transcript flags *every* record, so its cwd-bearing record is flagged; a main
        // transcript is not made a child by some unrelated later record that happens to carry the
        // flag. (Narrowed from "any record scanned" by an independent review, back when this
        // refused.) A flagged record with no `sessionId` is a child that cannot name its parent; it
        // is still adopted, and simply unparented.
        //
        // **And the file has to be named as a child** - `agent-<agentId>.jsonl` - for the flag to
        // make it one. A main transcript whose first `cwd`-bearing record happened to be an inlined
        // sidechain (the pre-2.1 shape, with a preamble that carries no `cwd`) would otherwise be
        // filed under a parent and made read-only. The two facts have to agree; a flagged record in
        // a conversation's own file is a conversation. (Raised by an independent review.)
        let parent = (is_child_file && record.get("isSidechain") == Some(&serde_json::json!(true)))
            .then(|| record.get("sessionId").and_then(serde_json::Value::as_str))
            .flatten()
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        // What started it (#977). Every record carries `entrypoint`, so the one supplying `cwd` is as
        // good as any and costs no further read.
        let origin = crate::mirror::claude_spawn_origin(
            record.get("entrypoint").and_then(serde_json::Value::as_str),
        );
        decided = Some((found.to_owned(), parent, origin));
        true
    })
    .await;
    // `None` means no record in the budget carried a `cwd`: not locatable yet, retried by discovery.
    let (cwd, parent_session_id, origin) = decided?;
    // The parent's tool call, from the sidecar Claude Code writes beside a child. Read only for a
    // child, so a main transcript costs no extra stat.
    let parent_tool_call_id = match parent_session_id {
        Some(_) => claude_subagent_meta(path)
            .await
            .and_then(|meta| meta.tool_use_id),
        None => None,
    };
    Some(MirrorLocation {
        vendor: Vendor::Claude,
        session_id: session_id.clone(),
        resume_id: session_id,
        cwd,
        parent_session_id,
        parent_tool_call_id,
        subagent_path: None,
        spawn_source: origin.as_ref().map(|o| o.source.clone()),
        spawn_source_detail: origin.and_then(|o| o.detail),
    })
}

/// What Claude Code writes beside a subagent transcript, in `agent-<agentId>.meta.json`.
///
/// Observed on 2.1.251: `{"agentType": "Explore", "description": "Map desktop session UI structure",
/// "toolUseId": "toolu_…", "spawnDepth": 1}`. Not a documented file, which is why every field is
/// optional and a missing or unreadable sidecar is simply `None` — the transcript alone still
/// locates and titles the child, just less well.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ClaudeSubagentMeta {
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub tool_use_id: Option<String>,
}

/// The sidecar for `path`, if `path` is `…/agent-<id>.jsonl` and the sidecar is there.
pub async fn claude_subagent_meta(path: &std::path::Path) -> Option<ClaudeSubagentMeta> {
    let stem = path
        .file_name()?
        .to_string_lossy()
        .trim_end_matches(".jsonl")
        .to_string();
    if !stem.starts_with("agent-") {
        return None;
    }
    let sidecar = path.with_file_name(format!("{stem}.meta.json"));
    let raw = tokio::fs::read_to_string(&sidecar).await.ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let field = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    Some(ClaudeSubagentMeta {
        agent_type: field("agentType"),
        description: field("description"),
        tool_use_id: field("toolUseId"),
    })
}

/// What to call this conversation, derived from the transcript itself. Issue #436.
///
/// Two tiers, in order, and the order is the whole design:
///
/// 1. **Claude's own title.** Claude Code writes `{"type":"ai-title","aiTitle":…}` and *rewrites* it
///    as the conversation evolves, so the **last** occurrence is the current one. 386 of the 554
///    transcripts on this machine carry one, and they are good: "Replace SSH key on remote host",
///    "Migrate Perforce server to new host". Found by a [`crate::mirror::title::TAIL_BUDGET`] read of
///    the file's end — measured, the last one is never more than 32,657 bytes back.
/// 2. **The first thing the human said**, for the other 31%.
///
/// `None` when neither exists — a transcript with no `ai-title` and no human turn inside
/// [`crate::mirror::title::PROMPT_BUDGET`]. The caller falls back to the folder, which is what every
/// discovered conversation was called before this.
///
/// **Never called on the daemon's boot path**; see `MirrorDiscovery::derive_titles`.
pub async fn claude_title(path: &std::path::Path) -> Option<String> {
    // A subagent's sidecar first: the parent's one-line `description` of the delegation is the best
    // title a child can have, and it costs a read of a 130-byte file rather than of the transcript.
    // The type name is the fallback for a sidecar written without one. Both are derived titles - a
    // person's rename still beats them, exactly as it beats the tiers below.
    if let Some(meta) = claude_subagent_meta(path).await {
        if let Some(title) = meta
            .description
            .as_deref()
            .or(meta.agent_type.as_deref())
            .and_then(crate::mirror::title::normalize_title)
        {
            return Some(title);
        }
    }
    if let Some(title) = claude_vendor_title(path).await {
        return Some(title);
    }
    claude_first_prompt(path).await
}

/// The last `ai-title` in the file's tail window.
///
/// *Last*, not first: the record is rewritten as the conversation grows, and a transcript holds every
/// version it ever had. Taking the first would title a two-hour conversation after its opening
/// question.
///
/// **The window is empirical, not a format guarantee, so this tier can miss.** 64 KiB is twice the
/// largest distance from EOF measured across all 386 titled transcripts here (32,657 bytes), but
/// nothing in the format stops a single enormous trailing record — a megabyte-long tool result —
/// from pushing the last `ai-title` out of reach. What that costs is precisely one tier: the caller
/// falls through to the first human turn, which is a real title rather than a folder name. Widening
/// the window would pay for that case on every candidate, which is the trade #435 spent a whole
/// commit undoing. (Raised by an independent review.)
async fn claude_vendor_title(path: &std::path::Path) -> Option<String> {
    let mut latest_custom: Option<String> = None;
    let mut latest_ai: Option<String> = None;
    for line in crate::mirror::title::tail_lines(path, crate::mirror::title::TAIL_BUDGET).await {
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match record.get("type").and_then(serde_json::Value::as_str) {
            Some("custom-title") => {
                if let Some(title) = record
                    .get("customTitle")
                    .and_then(serde_json::Value::as_str)
                {
                    latest_custom = Some(title.to_owned());
                }
            }
            Some("ai-title") => {
                if let Some(title) = record.get("aiTitle").and_then(serde_json::Value::as_str) {
                    latest_ai = Some(title.to_owned());
                }
            }
            _ => {}
        }
    }
    let chosen = latest_custom.or(latest_ai)?;
    crate::mirror::title::normalize_title(&chosen)
}

/// The first human turn on the thread the conversation actually took.
///
/// **Through [`ClaudeThread`] and the transcript normalizer, not by scanning for `type: "user"`**,
/// and both halves of that are load-bearing:
///
/// * A transcript is a DAG. Rewinding leaves the abandoned prompt in the file *before* the one that
///   was really sent, so the naive first `user` record is sometimes a draft nobody submitted — issue
///   #197. Measured over the 554 transcripts here it is one of them, which is exactly the frequency
///   at which nobody would ever find it by hand.
/// * A `user` record is not speech. It carries tool results, `<system-reminder>` blocks, slash-command
///   markup, local command output and `[Request interrupted by user]` — all of which
///   [`crate::mirror::human_turn`] already knows how to remove, and a title of "[Request interrupted]"
///   helps nobody.
///
/// The whole [`crate::mirror::title::PROMPT_BUDGET`] is read rather than stopping at the first
/// candidate, because a fork is only knowable once the winning sibling arrives: stopping at the first
/// surviving-so-far turn is stopping at the loser in precisely the case this exists for.
///
/// **The residual, stated rather than absorbed: a rewind whose winning sibling lies beyond the budget
/// still yields the loser.** The DAG is only reconstructed over what was read, and the honest bound is
/// bytes rather than "until the fork settles", because the latter is "read the whole file" — which for
/// a 300 MB rollout is what the budget exists to refuse. Two things make it a residual rather than a
/// defect: the surviving prompt is written *immediately* after the abandoned one in every rewind
/// observed here (the one transcript of 554 with this shape has both inside 6 KiB), and the failure is
/// strictly better than the alternative it replaced — a scan for the first `type: "user"` returns the
/// loser in *every* such transcript, not just the ones whose fork straddles 256 KiB. Measured on the
/// one transcript of 554 here whose first prompt was rewound: the abandoned prompt sits at byte 13,903
/// and the last of its three replacements at 48,264, so the whole fork resolves inside a fifth of the
/// budget. (Raised by an independent review.)
async fn claude_first_prompt(path: &std::path::Path) -> Option<String> {
    let mut thread = ClaudeThread::default();
    crate::mirror::head_lines_until(path, crate::mirror::title::PROMPT_BUDGET, |line| {
        thread.push(line.to_owned());
        false
    })
    .await;
    // Silent: a title derivation is not a rendering, and warning about a record type discovery
    // happened to walk past would report the same thing once per vendor record type at startup.
    let opts = TranscriptNormalizeOptions::default().with_reporter(|_| {});
    // A subagent's turns are not the human's. `ClaudeThread` brackets each run with markers rather
    // than dropping it, so the lane is tracked here instead of being asked of every record.
    let mut in_subagent = false;
    for item in thread.flush() {
        match item {
            ThreadItem::Marker {
                phase: MarkerPhase::SubagentStart,
                ..
            } => in_subagent = true,
            ThreadItem::Marker {
                phase: MarkerPhase::SubagentEnd,
                ..
            } => in_subagent = false,
            ThreadItem::Marker { .. } => {}
            ThreadItem::Record { line, record } => {
                if in_subagent {
                    continue;
                }
                let Some(record) = record else { continue };
                for event in normalize_claude_transcript_record(&record, &line, &opts) {
                    if event.kind != EventKind::UserMessage {
                        continue;
                    }
                    let text = event.data.get("text").and_then(serde_json::Value::as_str);
                    if let Some(title) = text.and_then(crate::mirror::title::normalize_title) {
                        return Some(title);
                    }
                }
            }
        }
    }
    None
}

/// How much of a transcript `locate_claude` reads looking for a `cwd`.
///
/// A **byte** budget, not a record count. The preamble hiding the `cwd` is one record, but that record
/// is a `queue-operation` carrying the user's whole first prompt — so a long prompt can push the next
/// record past a small ceiling, and the locator would then never reach the `cwd` and fail forever on a
/// file that never changes. 256 KiB covers a prompt far larger than anyone types, and is read once per
/// candidate at discovery time. (Raised by an independent review, which also pointed out that a record
/// *count* reintroduces this very bug the moment a vendor adds one more header record.)
const HEAD_BUDGET: usize = 256 * 1024;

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
        AdapterCapabilities {
            interactive_approvals: false,
            mode: None,
        }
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
                // Leave *before* reading anything when the stream is already closed: there is
                // nowhere to put what this poll would consume.
                if pump.is_closed() {
                    return;
                }
                tailer.poll().await;
                // Read now, published below — **only once this batch has actually been handed
                // over**, and that ordering is the whole of it.
                //
                // `tail_offset` is where an evicted mirror's replacement tailer resumes
                // (`SessionManager::evict_mirror` snapshots it after the stop), so an offset ahead
                // of what was delivered is a hole in the transcript that nothing ever re-reads.
                // Publishing before the drain opened exactly that hole: a `stop` landing inside
                // `poll` — which awaits an open, a stat, a seek and a read — closes the sink, every
                // `push` below then silently does nothing (`EventSink::push` on a taken sender), and
                // the resume position would still have moved past all of it.
                //
                // Re-checking after the drain closes it, because closing is **monotonic**: the sink
                // is taken exactly once, so a sink still open here was open for every `push` above
                // — which is what makes "open now" mean "all of them landed". A close that lands in
                // the gap between this check and the store is therefore harmless: the events it
                // covers were already delivered.
                //
                // The asymmetry it is chosen for: a resumed tailer that re-reads a line costs a
                // duplicate, which `ClaudeThread`'s reconstruction resolves, while one that skips a
                // line loses it for good. So a batch whose delivery cannot be vouched for leaves
                // the offset alone and is read again.
                let read_to = tailer.offset();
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
                published.store(read_to, std::sync::atomic::Ordering::Relaxed);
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
        ThreadItem::Record {
            line,
            record: Some(record),
        } => normalize_claude_transcript_record(record, line, opts),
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
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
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
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
        let (session, _events) = ClaudeTailAdapter.start(opts).await.unwrap();
        assert!(matches!(
            session.send("hi").await,
            Err(AdapterError::ReadOnlySession)
        ));
        assert!(matches!(
            session
                .respond_permission("t", true, ApprovalScope::Once, None)
                .await,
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
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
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

    /// **The resume position must never run ahead of the events that were delivered** (#229).
    ///
    /// The sibling test above stops a mirror with nothing in flight. This one stops it **inside**
    /// `FileTailer::poll`, which is the interleaving that matters and the one the first attempt at
    /// this test failed to reach: publishing the byte offset before the drain means a `stop` landing
    /// in there closes the sink, every `push` that follows silently does nothing, and the offset
    /// still says those bytes were consumed. `evict_mirror` snapshots that offset as the
    /// `start_offset` its replacement tailer resumes from — so the lines are a hole nothing re-reads,
    /// and eviction is an ordinary occurrence rather than a take-over-only path.
    ///
    /// # Getting into that window, and why the obvious test misses it
    ///
    /// Three measurements shape this, each one a correction to an attempt that proved nothing:
    ///
    /// - **A `yield_now` does not park the loop in a poll.** With `pollMs` at 1 ms the loop is
    ///   usually *asleep*, and Windows rounds that sleep to ~15.6 ms — so a close 5 ms after the
    ///   append lands before the poll starts, the pre-poll check takes the exit, and every assertion
    ///   passes on a build with the defect. Hence the first event is consumed (proving the loop is
    ///   running and has published honestly), and the close comes 60 ms after the append.
    /// - **The poll has to be long.** `maxChunkBytes: 8` makes reading the appended body thousands
    ///   of seek/read awaits: measured at 227 ms for these 600 records, against the 60 ms wait.
    ///   `read_appended` never consults the sink, so a close cannot shorten it.
    /// - **The offset must be sampled, not read once.** `EventSink::close` takes the shared sender,
    ///   so the receiver ends *immediately* — while the loop is still mid-read. Reading `tail_offset`
    ///   there sees the honest value even on a broken build, because the bad store happens when the
    ///   poll finally returns, ~170 ms later. `evict_mirror` reads the offset after `await_pump`,
    ///   i.e. after the loop has ended, so this samples across a window that covers it.
    ///
    /// The property is a safety one — *at no point* may the published offset exceed the bytes whose
    /// events were delivered — which is exactly what a sampling assertion states.
    #[tokio::test]
    async fn a_stop_inside_a_poll_leaves_the_offset_where_the_delivered_events_end() {
        fn record(i: usize) -> String {
            format!(
                "{}\n",
                json!({
                    "uuid": format!("u-{i}"),
                    "parentUuid": if i == 0 { serde_json::Value::Null } else { json!(format!("u-{}", i - 1)) },
                    "cwd": "/repo",
                    "type": "user",
                    "message": { "content": format!("line {i}") },
                })
            )
        }
        const APPENDED: usize = 600;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let first = record(0);
        std::fs::write(&path, &first).unwrap();
        let mut opts = SpawnOptions::new("/tmp");
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(1));
        // Eight bytes a read: what turns one poll into thousands of await points, so the close lands
        // inside it with three orders of magnitude to spare rather than by winning a race.
        opts.args.insert("maxChunkBytes".into(), json!(8));
        let (session, mut events) = ClaudeTailAdapter.start(opts).await.unwrap();

        // Poll #1, delivered and published: the loop is now running and its offset is honest.
        let backfill = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
            .await
            .expect("the mirror never replayed the first line")
            .expect("the stream ended before the backfill");
        assert_eq!(backfill.kind, EventKind::UserMessage);
        let after_first = session
            .tail_offset()
            .expect("a tailer publishes its offset");
        assert_eq!(
            after_first,
            first.len() as u64,
            "the fixture is not what this test assumes: the first poll did not publish the first line"
        );

        // Now give the next poll far more to read than the wait below, and close under it.
        let appended: String = (1..=APPENDED).map(record).collect();
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, appended.as_bytes()))
            .expect("append");
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        session.stop().await.unwrap();

        let mut delivered = 1usize;
        while tokio::time::timeout(std::time::Duration::from_secs(30), events.recv())
            .await
            .expect("the stream never ended, which is the deadlock the sibling test covers")
            .is_some()
        {
            delivered += 1;
        }
        let total = (first.len() + appended.len()) as u64;
        assert!(
            delivered <= APPENDED,
            "every appended line was delivered ({delivered}), so the poll finished before the close \
             and the ordering this test exists for was never exercised -- it proves nothing as it \
             stands"
        );
        // One event per record here, so the byte position the delivered events reach is the total
        // length of the records up to `delivered`. The offset may sit at or behind that — a duplicate
        // on resume is recoverable — but never ahead of it, which is the direction that loses data.
        let delivered_to: u64 = (0..delivered).map(|i| record(i).len() as u64).sum();
        // 1.5 s of sampling: six times the measured 227 ms read, so the store a broken build makes
        // when its poll returns falls well inside the window rather than after the last assertion.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1_500);
        while std::time::Instant::now() < deadline {
            let offset = session
                .tail_offset()
                .expect("a tailer publishes its offset");
            assert!(
                offset <= delivered_to,
                "{delivered} events were delivered, reaching byte {delivered_to} of {total}, but the \
                 mirror published byte {offset} as the position to resume from: everything between is \
                 a hole no tailer re-reads"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn a_mirror_without_a_transcript_path_is_refused_at_spawn() {
        let err = ClaudeTailAdapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("transcriptPath"), "{err}");
    }

    /// One `user` record, as Claude Code writes them.
    fn user_line(uuid: &str, parent: Option<&str>, text: &str) -> String {
        let parent = match parent {
            Some(p) => format!("\"{p}\""),
            None => "null".to_string(),
        };
        serde_json::json!({
            "type": "user",
            "uuid": uuid,
            "parentUuid": serde_json::from_str::<serde_json::Value>(&parent).unwrap(),
            "message": { "role": "user", "content": text },
        })
        .to_string()
    }

    #[tokio::test]
    async fn the_vendor_title_is_the_last_one_the_conversation_rewrote() {
        // `ai-title` is rewritten as the conversation evolves, so the file holds every version it
        // ever had. Taking the first would title a long conversation after its opening question.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        std::fs::write(
            &path,
            format!(
                "{{\"cwd\":\"/repo\",\"type\":\"attachment\",\"uuid\":\"a\",\"parentUuid\":null}}\n\
                 {}\n\
                 {{\"type\":\"ai-title\",\"aiTitle\":\"Look at the log\",\"sessionId\":\"abc\"}}\n\
                 {{\"type\":\"ai-title\",\"aiTitle\":\"Replace SSH key on remote host\",\"sessionId\":\"abc\"}}\n",
                user_line("b", Some("a"), "have a look at this log please"),
            ),
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("Replace SSH key on remote host")
        );
    }

    /// The 6 of 386 titles on this machine that are not ASCII must survive intact.
    #[tokio::test]
    async fn a_non_ascii_vendor_title_is_carried_verbatim() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"ai-title\",\"aiTitle\":\"修复部署服务器的登录错误\",\"sessionId\":\"abc\"}\n",
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("修复部署服务器的登录错误")
        );
    }

    /// The DAG, which is the whole reason this goes through `ClaudeThread`.
    ///
    /// A rewind leaves the abandoned prompt in the file *ahead* of the one that was really sent, so a
    /// scan for the first `type: "user"` titles the conversation after a draft nobody submitted. One
    /// of the 554 transcripts on this machine is exactly this shape (#197).
    #[tokio::test]
    async fn a_prompt_the_human_rewound_away_from_is_not_the_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        std::fs::write(
            &path,
            format!(
                "{{\"cwd\":\"/repo\",\"type\":\"attachment\",\"uuid\":\"root\",\"parentUuid\":null}}\n\
                 {}\n{}\n",
                user_line("draft", Some("root"), "there are many errors on the deploy server"),
                user_line("sent", Some("root"), "there are many oauth errors on the deploy server"),
            ),
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("there are many oauth errors on the deploy server"),
        );
    }

    /// Everything a `user` record carries that the human did not type.
    #[tokio::test]
    async fn injected_material_is_not_a_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        let interrupted = user_line("b", Some("root"), "[Request interrupted by user]\n");
        let reminded = user_line(
            "c",
            Some("b"),
            "<system-reminder>be nice</system-reminder>\nfix the flake",
        );
        std::fs::write(
            &path,
            format!(
                "{{\"cwd\":\"/repo\",\"type\":\"attachment\",\"uuid\":\"root\",\"parentUuid\":null}}\n\
                 {interrupted}\n{reminded}\n"
            ),
        )
        .unwrap();
        assert_eq!(claude_title(&path).await.as_deref(), Some("fix the flake"));
    }

    #[tokio::test]
    async fn a_transcript_with_neither_a_title_nor_a_human_turn_has_no_title_at_all() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc.jsonl");
        std::fs::write(
            &path,
            "{\"cwd\":\"/repo\",\"type\":\"attachment\",\"uuid\":\"a\",\"parentUuid\":null}\n",
        )
        .unwrap();
        assert_eq!(claude_title(&path).await, None);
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

    /// #977, one synthetic fixture per entrypoint. The real shape: `claude -p` opens with a
    /// `queue-operation` record (no `cwd`, no `entrypoint`) and stamps `entrypoint` on the first
    /// `user` record, which is the one that supplies the `cwd`.
    #[tokio::test]
    async fn the_entrypoint_names_what_started_the_conversation() {
        use cadre_protocol::generated::SessionSpawnSource as S;
        let dir = tempfile::tempdir().unwrap();
        for (i, (entry, want, automated)) in [
            (Some("cli"), Some(S::ClaudeCli), false),
            (Some("sdk-cli"), Some(S::ClaudeSdk), true),
            (Some("sdk-ts"), Some(S::ClaudeSdk), true),
            (Some("sdk-py"), Some(S::ClaudeSdk), true),
            // CADRE's own host. An `sdk-` prefix rule would have hidden it.
            (Some("sdk-rs"), Some(S::Cadre), false),
            (Some("claude-desktop"), Some(S::ClaudeDesktop), false),
            (Some("a-future-host"), Some(S::Other), false),
            // Nothing said: shown, never guessed.
            (None, None, false),
        ]
        .into_iter()
        .enumerate()
        {
            let path = dir.path().join(format!("s-{i}.jsonl"));
            let entry_field = entry.map_or(String::new(), |e| format!(",\"entrypoint\":\"{e}\""));
            std::fs::write(
                &path,
                format!(
                    "{{\"type\":\"queue-operation\",\"operation\":\"enqueue\",\"sessionId\":\"s-{i}\"}}\n\
                     {{\"type\":\"user\",\"cwd\":\"/repo\",\"sessionId\":\"s-{i}\"{entry_field}}}\n"
                ),
            )
            .unwrap();
            let found = locate_claude(&path).await.expect("located");
            assert_eq!(found.spawn_source, want, "{entry:?}");
            assert_eq!(found.is_automated(), automated, "{entry:?}");
            let want_detail = entry.filter(|e| *e != "sdk-rs");
            assert_eq!(
                found.spawn_source_detail.as_deref(),
                want_detail,
                "{entry:?}"
            );
        }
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

    /// `<session>/subagents/agent-*.jsonl` is a session of its own, **linked to its parent** by the
    /// `sessionId` every record carries, with the parent's tool call read from the sidecar Claude
    /// Code writes beside it. It used to be refused outright; the daemon now keeps it read-only
    /// instead (spec 2026-09-03 §2.1).
    #[tokio::test]
    async fn a_subagent_transcript_is_a_child_of_the_session_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-a1d1f8561a527f516.jsonl");
        std::fs::write(
            &path,
            "{\"parentUuid\":null,\"isSidechain\":true,\"agentId\":\"a1d1f8561a527f516\",\"sessionId\":\"751251ea-f9d5\",\"cwd\":\"/repo\",\"type\":\"user\"}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("agent-a1d1f8561a527f516.meta.json"),
            "{\"agentType\":\"Explore\",\"description\":\"Map the session UI\",\"toolUseId\":\"toolu_01HhCM\",\"spawnDepth\":1}",
        )
        .unwrap();
        let found = locate_claude(&path)
            .await
            .expect("a child is located, not refused");
        assert_eq!(found.session_id, "agent-a1d1f8561a527f516");
        assert_eq!(found.cwd, "/repo");
        assert_eq!(found.parent_session_id.as_deref(), Some("751251ea-f9d5"));
        assert_eq!(found.parent_tool_call_id.as_deref(), Some("toolu_01HhCM"));
    }

    /// The sidecar is undocumented and may be missing; the child is still a child, without the call.
    #[tokio::test]
    async fn a_child_without_a_sidecar_is_still_a_child() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-b2.jsonl");
        std::fs::write(
            &path,
            "{\"parentUuid\":null,\"isSidechain\":true,\"agentId\":\"b2\",\"sessionId\":\"p-1\",\"cwd\":\"/repo\",\"type\":\"user\"}\n",
        )
        .unwrap();
        let found = locate_claude(&path).await.unwrap();
        assert_eq!(found.parent_session_id.as_deref(), Some("p-1"));
        assert_eq!(found.parent_tool_call_id, None);
    }

    /// A conversation's own file whose first `cwd`-bearing record is an inlined sidechain - the
    /// pre-2.1 shape behind a preamble that carries no `cwd` - is still a conversation. The flag
    /// alone does not make a child; the file has to be named as one. (Raised by an independent
    /// review.)
    #[tokio::test]
    async fn a_flagged_record_in_a_conversations_own_file_does_not_make_it_a_child() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"queue-operation\",\"operation\":\"enqueue\"}\n\
             {\"isSidechain\":true,\"agentId\":\"inline\",\"sessionId\":\"11111111-2222-3333-4444-555555555555\",\"cwd\":\"/repo\",\"type\":\"user\"}\n",
        )
        .unwrap();
        let found = locate_claude(&path)
            .await
            .expect("located as a conversation");
        assert_eq!(found.parent_session_id, None);
        assert_eq!(found.session_id, "11111111-2222-3333-4444-555555555555");
    }

    /// A conversation of its own names no parent - the field is what tells the two apart downstream.
    #[tokio::test]
    async fn a_main_transcript_has_no_parent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc-123.jsonl");
        std::fs::write(
            &path,
            "{\"cwd\":\"/repo\",\"sessionId\":\"abc-123\",\"type\":\"user\"}\n",
        )
        .unwrap();
        let found = locate_claude(&path).await.unwrap();
        assert_eq!(found.parent_session_id, None);
        assert_eq!(found.parent_tool_call_id, None);
    }

    /// The sidecar's `description` is the child's title: the parent's own one-liner for the work,
    /// ahead of any `ai-title` or first prompt the transcript could yield. Without a sidecar the
    /// brief titles it - the child's own first prompt, not skipped as "a subagent's turn".
    #[tokio::test]
    async fn a_child_is_titled_by_its_sidecar_description() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-c3.jsonl");
        std::fs::write(
            &path,
            "{\"parentUuid\":null,\"uuid\":\"u1\",\"isSidechain\":true,\"agentId\":\"c3\",\"sessionId\":\"p-1\",\"cwd\":\"/repo\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"The long brief the parent wrote.\"}}\n",
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("The long brief the parent wrote.")
        );
        std::fs::write(
            dir.path().join("agent-c3.meta.json"),
            "{\"agentType\":\"Explore\",\"description\":\"Map the session UI\"}",
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("Map the session UI")
        );
        std::fs::write(
            dir.path().join("agent-c3.meta.json"),
            "{\"agentType\":\"Explore\"}",
        )
        .unwrap();
        assert_eq!(claude_title(&path).await.as_deref(), Some("Explore"));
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

    /// **The shape Claude Code actually writes**, measured on 2.1.168: the first record is a
    /// `queue-operation`, which carries a `sessionId` and no `cwd`. Reading only the first line
    /// therefore located nothing, and the session was silently never mirrored — on a machine with
    /// eight transcripts inside the freshness window, exactly one was adopted, and it was the one
    /// whose first record happened to be a `user`.
    #[tokio::test]
    async fn a_transcript_that_opens_with_a_queue_operation_is_still_located() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deadbeef-1111.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"queue-operation\",\"operation\":\"enqueue\",\"sessionId\":\"deadbeef-1111\",\"content\":\"hi\"}
             {\"parentUuid\":null,\"type\":\"user\",\"cwd\":\"/home/you/cadre-mm\",\"message\":{\"role\":\"user\"}}
",
        )
        .unwrap();
        let found = locate_claude(&path)
            .await
            .expect("a queue-operation preamble is not a refusal");
        assert_eq!(found.session_id, "deadbeef-1111");
        assert_eq!(found.cwd, "/home/you/cadre-mm");
    }

    /// **A first prompt bigger than the old ceiling.** The `queue-operation` that hides the `cwd`
    /// carries the user's whole prompt, so a long one pushes the next record past a small read budget —
    /// and a locator that stopped there would fail forever on a file that never changes again. This is
    /// the case a *record* cap could not express. (Raised by an independent review.)
    #[tokio::test]
    async fn a_first_record_larger_than_the_old_read_ceiling_is_still_crossed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bigprompt-1.jsonl");
        let huge = "x".repeat(80 * 1024);
        std::fs::write(
            &path,
            format!(
                "{{\"type\":\"queue-operation\",\"content\":\"{huge}\"}}\n\
                 {{\"type\":\"user\",\"cwd\":\"/repo\"}}\n"
            ),
        )
        .unwrap();
        let found = locate_claude(&path)
            .await
            .expect("an 80 KiB opening record is not a refusal");
        assert_eq!(found.cwd, "/repo");
        assert_eq!(found.session_id, "bigprompt-1");
    }

    /// A main transcript is identified by the record that carries its `cwd`. A later record flagged as
    /// a sidechain must not make it a child: the flag marks *subagent files*, whose every record is
    /// flagged, not one inlined record disowning a session. (Narrowing raised by an independent
    /// review; before it, this returned `None`.)
    #[tokio::test]
    async fn a_main_transcript_is_not_disowned_by_a_later_sidechain_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("main-1.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"user\",\"cwd\":\"/repo\"}\n\
             {\"isSidechain\":true,\"type\":\"user\",\"cwd\":\"/elsewhere\"}\n",
        )
        .unwrap();
        let found = locate_claude(&path).await.expect("the cwd record decides");
        assert_eq!(found.cwd, "/repo");
        assert_eq!(found.parent_session_id, None);
    }

    /// A line still being written is not a location. `head_lines` keeps only what ended on a newline,
    /// so a half-written record cannot truncate a `cwd` into a shorter path that still parses.
    #[tokio::test]
    async fn a_partial_final_line_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial-1.jsonl");
        // No trailing newline: the writer is mid-record.
        std::fs::write(&path, "{\"type\":\"user\",\"cwd\":\"/repo\"}").unwrap();
        assert!(
            locate_claude(&path).await.is_none(),
            "not locatable yet, and it will be"
        );
    }

    /// The parent is read off the record that carries the `cwd`, wherever that record is: a subagent
    /// transcript flags **every** record, so a scan that only checked the first would miss the link.
    #[tokio::test]
    async fn a_child_is_recognised_even_when_the_flag_is_not_on_the_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-a1d1f8561a527f516.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"queue-operation\",\"operation\":\"enqueue\"}
             {\"isSidechain\":true,\"sessionId\":\"p-9\",\"cwd\":\"/repo\",\"type\":\"user\"}
",
        )
        .unwrap();
        assert_eq!(
            locate_claude(&path)
                .await
                .unwrap()
                .parent_session_id
                .as_deref(),
            Some("p-9")
        );
    }

    #[tokio::test]
    async fn a_transcript_marked_not_a_sidechain_is_still_located() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc-123.jsonl");
        std::fs::write(
            &path,
            "{\"isSidechain\":false,\"cwd\":\"/repo\",\"type\":\"user\"}\n",
        )
        .unwrap();
        assert_eq!(locate_claude(&path).await.unwrap().session_id, "abc-123");
    }

    #[tokio::test]
    async fn custom_title_beats_ai_title_in_claude_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("custom-123.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"uuid\":\"u1\",\"cwd\":\"/repo\",\"message\":{\"role\":\"user\",\"content\":\"first prompt\"}}\n",
                "{\"type\":\"ai-title\",\"aiTitle\":\"Auto AI Title\"}\n",
                "{\"type\":\"custom-title\",\"customTitle\":\"User Custom Title\"}\n",
                "{\"type\":\"ai-title\",\"aiTitle\":\"Later AI Title\"}\n",
            ),
        )
        .unwrap();
        assert_eq!(
            claude_title(&path).await.as_deref(),
            Some("User Custom Title")
        );
    }
}
