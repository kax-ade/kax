//! `codex-tail/` — the read-only mirror of a Codex rollout file.

pub mod normalize;

pub use normalize::normalize_codex_rollout;

use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::Vendor;
use regex::Regex;

use crate::claude_tail::TailSession;
use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::{first_line, MirrorLocation, TranscriptNormalizeOptions};
use crate::queue::{self, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, SpawnOptions,
};

/// `rollout-<date>-<uuid>.jsonl`. The trailing UUID is the session/thread id — equal to
/// `session_meta.payload.id` and to the resume id.
fn rollout_name() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$",
        )
        .expect("static pattern")
    })
}

/// Derive mirror metadata from a Codex rollout path.
///
/// The trailing UUID in the filename is the session id; `cwd` comes from the `session_meta` first
/// line. The `type` check is what keeps this from claiming a file that merely has the right name.
pub async fn locate_codex(path: &std::path::Path) -> Option<MirrorLocation> {
    let name = path.file_name()?.to_string_lossy().into_owned();
    let session_id = rollout_name().captures(&name)?.get(1)?.as_str().to_string();
    let first = first_line(path).await?;
    let record = serde_json::from_str::<serde_json::Value>(&first).ok()?;
    if record.get("type") != Some(&serde_json::json!("session_meta")) {
        return None;
    }
    let payload = record.get("payload")?;
    // Unconditional: a subagent thread inherits its parent's originator, so a CADRE session that
    // spawns one produces `originator: "cadre"` on an agent-generated rollout. The exception below
    // is about the *transport* CADRE drives, not about what kind of thread this is.
    if payload.get("thread_source").and_then(|v| v.as_str()) == Some("subagent") {
        return None;
    }
    // CADRE's own sessions are never hidden. `codex app-server` takes `originator` from the
    // `clientInfo.name` of the initialize request and the app-server adapter sends "cadre", so
    // this already holds; it is stated so the property survives an adapter that moves to an
    // exec-shaped transport, where the rule below would otherwise swallow it.
    if payload.get("originator").and_then(|v| v.as_str()) != Some("cadre") {
        // Not a human at a prompt: `codex resume` hides these unless asked with
        // --include-non-interactive. A **reject**-list rather than an accept-list, so a
        // rollout whose `source` is unrecognised or absent stays visible — files written
        // before the field existed keep working, and a future mode is not silently dropped.
        // `cli` is the TUI and `vscode` is app-server; both are kept.
        if matches!(payload.get("source").and_then(|v| v.as_str()), Some("exec" | "mcp")) {
            return None;
        }
    }
    let cwd = payload.get("cwd")?.as_str().filter(|c| !c.is_empty())?.to_string();
    Some(MirrorLocation {
        vendor: Vendor::Codex,
        session_id: session_id.clone(),
        resume_id: session_id,
        cwd,
    })
}

/// What to call this conversation, derived from the rollout itself. Issue #436.
///
/// **One tier, because Codex records no title of its own.** An exhaustive scan of every key in all
/// 1,137 rollouts on this machine for anything containing "title" or "summar" found none: the record
/// types are `response_item`, `event_msg`, `turn_context`, `session_meta` and `compacted`, and not
/// one of them names the conversation. So this is always the first thing the human said, where
/// Claude reaches that only for the 31% of transcripts with no `ai-title`.
///
/// **No thread reconstruction, deliberately.** A rollout is an append-only list with no
/// `parentUuid` graph — see [`CodexTailAdapter`] — so there is no abandoned branch to prune and the
/// first human turn is the first human turn. The read therefore *stops* at it, which Claude's cannot.
///
/// The normalizer decides what counts as a human turn, exactly as it does for the mirror: the
/// `response_item` twin of a user message is dropped (it carries the AGENTS.md injection) and
/// `<agents-instructions>` is stripped off the `event_msg` one, so a rollout is not titled after the
/// project's own instructions file.
///
/// **Never called on the daemon's boot path**; see `MirrorDiscovery::derive_titles`.
pub async fn codex_title(path: &std::path::Path) -> Option<String> {
    let mut found: Option<String> = None;
    // Silent, like the Claude side: a title derivation is not a rendering.
    let opts = TranscriptNormalizeOptions::default().with_reporter(|_| {});
    crate::mirror::head_lines_until(path, crate::mirror::title::PROMPT_BUDGET, |line| {
        for event in normalize_codex_rollout(line, &opts) {
            if event.kind != cadre_protocol::generated::EventKind::UserMessage {
                continue;
            }
            let text = event.data.get("text").and_then(serde_json::Value::as_str);
            if let Some(title) = text.and_then(crate::mirror::title::normalize_title) {
                found = Some(title);
                return true;
            }
        }
        false
    })
    .await;
    found
}

/// Read-only adapter: mirrors a Codex rollout file.
///
/// Same `args` as [`crate::claude_tail::ClaudeTailAdapter`]. Deliberately **without** a thread
/// reconstruction: a Codex rollout is an append-only list of records with no `parentUuid` graph, so
/// there is no fork to prune and building one would be inventing structure the file does not have.
#[derive(Debug, Default)]
pub struct CodexTailAdapter;

#[async_trait]
impl AgentAdapter for CodexTailAdapter {
    fn id(&self) -> &'static str {
        "codex-tail"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Codex
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities { interactive_approvals: false, mode: None }
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let path = opts
            .arg_str("transcriptPath")
            .ok_or_else(|| {
                AdapterError::BadRequest("codex-tail requires a string args.transcriptPath".into())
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

        // The session keeps the original sink so `stop` can close it; the loop gets a clone. See
        // `TailSession::sink`.
        let pump = sink.clone();
        tokio::spawn(async move {
            let opts = TranscriptNormalizeOptions::raw(raw_unknown);
            loop {
                if pump.is_closed() {
                    return;
                }
                tailer.poll().await;
                // Read here, published after the drain and only while the sink is still open — see
                // `claude_tail` for the argument (closing is monotonic, so "open after the batch"
                // means every push in it landed) and for why a duplicate is preferred to a hole.
                // It matters more here, not less: one rollout line normalizes to *several* events,
                // so a close mid-line would otherwise publish past a line only partly delivered.
                let read_to = tailer.offset();
                while let Some(line) = lines.try_recv() {
                    for event in normalize_codex_rollout(&line, &opts) {
                        pump.push(event);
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

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::EventKind;
    use serde_json::json;

    #[tokio::test]
    async fn a_rollout_is_normalized_into_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout-2026-01-01-11111111-2222-3333-4444-555555555555.jsonl");
        let body = [
            json!({ "type": "session_meta", "payload": { "cwd": "/repo" } }),
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "done" } }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();

        let mut opts = SpawnOptions::new("/tmp");
        opts.args.insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (session, mut events) = CodexTailAdapter.start(opts).await.unwrap();
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind, EventKind::AssistantText);
        assert_eq!(event.data["text"], json!("done"));
        assert!(matches!(session.send("no").await, Err(AdapterError::ReadOnlySession)));
    }

    /// **The codex mirror's `stop` ends its stream too** (#229).
    ///
    /// The loop is a sibling of `claude_tail`'s and shares `TailSession`, so the same `stop` that
    /// deadlocked the daemon there deadlocked it here. Fenced separately because the two loops are
    /// copies rather than one function: an edit to one that misses the other is exactly the
    /// regression this catches.
    ///
    /// The offset-ordering half of that fix is fenced by `claude_tail`'s
    /// `a_stop_inside_a_poll_leaves_the_offset_where_the_delivered_events_end` rather than repeated
    /// here — it needs a 1.5 s timing fixture, and the two loops publish through identical code.
    #[tokio::test]
    async fn stopping_a_mirror_ends_its_event_stream() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout-2026-01-01-11111111-2222-3333-4444-555555555555.jsonl");
        let body = [
            json!({ "type": "session_meta", "payload": { "cwd": "/repo" } }),
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "done" } }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();
        let mut opts = SpawnOptions::new("/tmp");
        opts.args.insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (session, mut events) = CodexTailAdapter.start(opts).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("the mirror never replayed the rollout")
            .expect("the stream ended before the backfill");

        session.stop().await.unwrap();
        // The receiver is deliberately still held: so is the daemon's, on the pump task it waits for.
        let drained = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while events.recv().await.is_some() {}
        })
        .await;
        assert!(
            drained.is_ok(),
            "stop left the stream open, so a daemon waiting for this session's pump waits forever"
        );
    }

    /// A rollout holding `records` after its `session_meta` line.
    fn rollout(dir: &std::path::Path, records: &[&str]) -> std::path::PathBuf {
        let path = dir
            .join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        let mut text =
            "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/repo\"}}\n".to_string();
        for record in records {
            text.push_str(record);
            text.push('\n');
        }
        std::fs::write(&path, text).unwrap();
        path
    }

    /// Codex ships no title of its own, so the first human turn is the only tier there is.
    #[tokio::test]
    async fn a_rollout_is_titled_by_the_first_thing_the_human_said() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"port the CLI smoke test\\nto the new runner\"}}",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"and now the other one\"}}",
            ],
        );
        assert_eq!(codex_title(&path).await.as_deref(), Some("port the CLI smoke test to the new runner"));
    }

    /// The AGENTS.md dump Codex prefixes to a real turn is not what the conversation is about.
    #[tokio::test]
    async fn the_project_instructions_are_not_the_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"never mind me\"}]}}",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"<agents-instructions>be terse</agents-instructions>\\nfix the flake\"}}",
            ],
        );
        assert_eq!(codex_title(&path).await.as_deref(), Some("fix the flake"));
    }

    #[tokio::test]
    async fn a_rollout_nobody_has_typed_into_has_no_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(dir.path(), &["{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}"]);
        assert_eq!(codex_title(&path).await, None);
    }

    #[tokio::test]
    async fn locate_reads_the_uuid_from_the_name_and_the_cwd_from_session_meta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(&path, "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/repo\"}}\n")
            .unwrap();
        let found = locate_codex(&path).await.unwrap();
        assert_eq!(found.session_id, "11111111-2222-3333-4444-555555555555");
        assert_eq!(found.cwd, "/repo");
        assert_eq!(found.vendor, Vendor::Codex);
    }

    #[tokio::test]
    async fn a_file_with_the_right_name_but_the_wrong_first_record_is_not_a_rollout() {
        // The `type` check: a name is not evidence, and claiming a file whose first record is
        // something else would attach a mirror to a conversation that is not there.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout-x-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(&path, "{\"type\":\"event_msg\",\"payload\":{}}\n").unwrap();
        assert!(locate_codex(&path).await.is_none());

        let wrong_name = dir.path().join("notes.jsonl");
        std::fs::write(&wrong_name, "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/r\"}}\n")
            .unwrap();
        assert!(locate_codex(&wrong_name).await.is_none());
    }

    /// A rollout whose `session_meta` payload carries `extra` alongside a cwd.
    async fn located(extra: &str) -> Option<MirrorLocation> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(
            &path,
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"/repo\",{extra}}}}}\n"),
        )
        .unwrap();
        locate_codex(&path).await
    }

    #[tokio::test]
    async fn non_interactive_rollouts_are_not_sessions() {
        // `codex resume` hides all three unless asked with --include-non-interactive.
        assert!(located("\"thread_source\":\"subagent\"").await.is_none());
        assert!(located("\"originator\":\"codex_exec\",\"source\":\"exec\"").await.is_none());
        assert!(located("\"originator\":\"codex_cli_rs\",\"source\":\"mcp\"").await.is_none());
    }

    #[tokio::test]
    async fn interactive_and_unrecognised_rollouts_are_located() {
        // `vscode` is what `codex app-server` writes; the bare originator is a rollout from
        // before these fields existed. A reject-list keeps both.
        assert!(located("\"originator\":\"codex-tui\",\"source\":\"cli\"").await.is_some());
        assert!(located("\"source\":\"vscode\"").await.is_some());
        assert!(located("\"originator\":\"codex-tui\"").await.is_some());
    }

    #[tokio::test]
    async fn a_cadre_spawned_rollout_survives_the_non_interactive_rule() {
        assert!(located("\"originator\":\"cadre\",\"source\":\"exec\"").await.is_some());
    }

    /// The originator exception covers the transport, not the thread kind: a subagent inherits its
    /// parent's originator, so a CADRE session that spawns one must not put it back in the roster.
    #[tokio::test]
    async fn a_cadre_originated_subagent_thread_is_still_refused() {
        assert!(located("\"originator\":\"cadre\",\"thread_source\":\"subagent\"").await.is_none());
    }

    /// Parity with the TypeScript, which had to grow an explicit guard: `JSON.parse("null")`
    /// succeeds there and field access on it throws, where `Value::Null.get(..)` is just `None`.
    #[tokio::test]
    async fn a_first_line_that_is_a_bare_json_null_is_refused_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(&path, "null\n").unwrap();
        assert!(locate_codex(&path).await.is_none());
    }
}
