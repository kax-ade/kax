//! `codex-tail/` — the read-only mirror of a Codex rollout file.

mod items;
pub mod normalize;

pub use normalize::normalize_codex_rollout;
pub(crate) use normalize::normalize_codex_rollout_record;

use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::Vendor;
use regex::Regex;

use crate::claude_tail::TailSession;
use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::{first_line, MirrorLocation, TranscriptNormalizeOptions};
use crate::queue::{self, Events};
use crate::types::{AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, SpawnOptions};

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
    // A `spawn_agent` child. It inherits its parent's `originator` (a CADRE session that spawns one
    // produces `originator: "cadre"` on an agent-generated rollout), so this is decided before the
    // originator rule and independently of it. Adopted as a session **of its own, linked to its
    // parent** by the thread id the rollout names; the daemon keeps it read-only
    // (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.1). Observed shape on
    // 0.134.0: `source: {"subagent": {"thread_spawn": {"parent_thread_id": …, "depth": 1,
    // "agent_nickname": "Franklin", "agent_role": "worker"}}}`, beside `thread_source: "subagent"`.
    // A child whose rollout names no parent is still adopted, and simply unparented.
    let is_subagent = payload.get("thread_source").and_then(|v| v.as_str()) == Some("subagent");
    let parent_session_id = is_subagent
        .then(|| {
            payload
                .get("source")?
                .get("subagent")?
                .get("thread_spawn")?
                .get("parent_thread_id")?
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        })
        .flatten();
    // What started it (#977). `exec` and `mcp` rollouts used to be **refused** here, which hid them
    // with no way back; they are adopted now and classified, so the daemon marks them automated and a
    // client hides them by default behind a setting that can reveal them. `codex resume` hides the
    // same two unless asked with --include-non-interactive, so the default agrees with the vendor.
    // CADRE's own sessions (`originator: "cadre"`, the app-server adapter's `clientInfo.name`) are
    // classified `cadre` whatever transport they used, and are never automated. An unrecognised or
    // absent `source` is never automated either.
    let origin = crate::mirror::codex_spawn_origin(
        payload.get("originator").and_then(|v| v.as_str()),
        payload.get("source"),
    );
    let cwd = payload
        .get("cwd")?
        .as_str()
        .filter(|c| !c.is_empty())?
        .to_string();
    Some(MirrorLocation {
        vendor: Vendor::Codex,
        session_id: session_id.clone(),
        resume_id: session_id,
        cwd,
        parent_session_id,
        // No sidecar names the parent's call; the join runs the other way, through `spawn_agent`'s
        // `{"agent_id": …}` output, which is this rollout's id.
        parent_tool_call_id: None,
        subagent_path: is_subagent
            .then(|| {
                payload
                    .get("agent_path")
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| {
                        payload
                            .pointer("/source/subagent/thread_spawn/agent_path")
                            .and_then(serde_json::Value::as_str)
                    })
                    .filter(|path| !path.is_empty())
                    .map(str::to_owned)
            })
            .flatten(),
        spawn_source: origin.as_ref().map(|o| o.source.clone()),
        spawn_source_detail: origin.and_then(|o| o.detail),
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
    if let Some(title) = titled_by_event(path).await {
        return Some(title);
    }
    titled_by_persisted_turn(path).await
}

/// The first tier: the `event_msg` / `user_message` record, through the normalizer.
async fn titled_by_event(path: &std::path::Path) -> Option<String> {
    let mut found: Option<String> = None;
    // Silent, like the Claude side: a title derivation is not a rendering.
    let opts = TranscriptNormalizeOptions::default().with_reporter(|_| {});
    crate::mirror::head_lines_until(path, crate::mirror::title::PROMPT_BUDGET, |line| {
        for event in normalize_codex_rollout(line, &opts) {
            if event.kind != cadre_protocol::generated::EventKind::UserMessage {
                continue;
            }
            let text = event.data.get("text").and_then(serde_json::Value::as_str);
            if let Some(title) = text
                .and_then(crate::mirror::title::codex_title_text)
                .and_then(crate::mirror::title::normalize_title)
            {
                found = Some(title);
                return true;
            }
        }
        false
    })
    .await;
    found
}

/// The second tier: the **persisted** user turn, for a rollout that carries no `event_msg` twin.
///
/// # What is left for this tier, now that the normalizer understands the item stream
///
/// Codex 0.147 stopped writing `event_msg`/`user_message` and moved the human's turn into an *item*
/// stream, which is what made every Codex session fall back to `basename(cwd)`. The normalizer reads
/// that form now (`item_completed` carrying `item.type == "UserMessage"`), so the **first** tier
/// covers it and this one is no longer what rescues a current Codex.
///
/// What it still covers is the residue: measured over the 1,159 rollouts on this machine, **20 emit
/// neither event** — `codex_sdk_ts` runs on cli 0.142–0.145, which persist the turn as a
/// `response_item` and announce nothing. The normalizer cannot read those without state it does not
/// have (see below), and a title derivation can, because it owns its own read.
///
/// # Why the *second* persisted turn is usually the one
///
/// These rollouts open with the injected preamble under the user role, and the human's own message
/// is the one after it. That is exact rather than typical: all 123 begin `# AGENTS.md instructions`,
/// 103 carry a further user turn, and the remaining 20 have nothing but the preamble — which is a
/// real `None` rather than a miss.
///
/// Skipped by that opening rather than by position, because position is not a fact about the file: a
/// resumed rollout, or a client that injects twice, puts the human's turn somewhere else. The check
/// is deliberately narrow — a *whole message* beginning with the marker — so a person who quotes the
/// phrase mid-prompt is unaffected.
///
/// **Not folded into the normalizer**, and that is a scope decision rather than an oversight. Making
/// `response_item` emit a user turn would duplicate every human turn on the 1,139 rollouts that do
/// announce one, because the normalizer sees one line at a time and cannot know whether a twin
/// exists. That needs state it does not have; a title derivation owns its own read and can look
/// twice. So those 20 conversations get a name here and still mirror with no human turns — which is
/// the honest residue of a stateless normalizer, not a second bug waiting to be found.
async fn titled_by_persisted_turn(path: &std::path::Path) -> Option<String> {
    let mut found: Option<String> = None;
    crate::mirror::head_lines_until(path, crate::mirror::title::PROMPT_BUDGET, |line| {
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        if parsed.get("type").and_then(serde_json::Value::as_str) != Some("response_item") {
            return false;
        }
        let Some(payload) = parsed.get("payload").filter(|p| p.is_object()) else {
            return false;
        };
        if payload.get("type").and_then(serde_json::Value::as_str) != Some("message")
            || payload.get("role").and_then(serde_json::Value::as_str) != Some("user")
        {
            return false;
        }
        let text = normalize::text_of_content(payload.get("content"));
        if is_injected_preamble(&text) {
            return false;
        }
        // The same extractor the event tier reaches through `human_turn`, so a turn wrapped in
        // `<agents-instructions>` is stripped here exactly as it is there.
        let human = crate::mirror::human_input::extract_codex_human_input(&text);
        if let Some(title) = crate::mirror::title::codex_title_text(&human.text)
            .and_then(crate::mirror::title::normalize_title)
        {
            found = Some(title);
            return true;
        }
        false
    })
    .await;
    found
}

/// The environment preamble Codex injects under the user role before the human has said anything.
///
/// **Two conditions, not one.** The heading alone was the first version and an independent review
/// pass was right to reject it: `# AGENTS.md instructions for the release` is a plausible thing for a
/// person to type, and skipping it would either lose the title outright or take it from a later turn
/// the conversation is not about. The block Codex wraps the file in is the part no one types by
/// accident, and it is not a guess — all 124 preambles on this machine carry `<INSTRUCTIONS>`, and
/// none is missing it.
///
/// The heading is still checked, and anchored at the start, so a prompt that merely *quotes* the
/// instructions block further down is not mistaken for the injection.
fn is_injected_preamble(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with("# AGENTS.md instructions") && text.contains("<INSTRUCTIONS>")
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
        AdapterCapabilities {
            interactive_approvals: false,
            mode: None,
        }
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
    use cadre_protocol::generated::SessionSpawnSource;
    use serde_json::json;

    #[tokio::test]
    async fn a_rollout_is_normalized_into_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-01-01-11111111-2222-3333-4444-555555555555.jsonl");
        let body = [
            json!({ "type": "session_meta", "payload": { "cwd": "/repo" } }),
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "done" } }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();

        let mut opts = SpawnOptions::new("/tmp");
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (session, mut events) = CodexTailAdapter.start(opts).await.unwrap();
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind, EventKind::AssistantText);
        assert_eq!(event.data["text"], json!("done"));
        assert!(matches!(
            session.send("no").await,
            Err(AdapterError::ReadOnlySession)
        ));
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
        let path = dir
            .path()
            .join("rollout-2026-01-01-11111111-2222-3333-4444-555555555555.jsonl");
        let body = [
            json!({ "type": "session_meta", "payload": { "cwd": "/repo" } }),
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "done" } }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();
        let mut opts = SpawnOptions::new("/tmp");
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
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
        let path =
            dir.join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        let mut text = "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/repo\"}}\n".to_string();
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
        assert_eq!(
            codex_title(&path).await.as_deref(),
            Some("port the CLI smoke test to the new runner")
        );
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
        let path = rollout(
            dir.path(),
            &["{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}"],
        );
        assert_eq!(codex_title(&path).await, None);
    }

    #[tokio::test]
    async fn internal_context_titles_use_the_goal_in_all_rollout_user_forms() {
        let goal = concat!(
            "<codex_internal_context source=\"goal\">\n",
            "Continue working toward the active thread goal.\n",
            "The objective below is user-provided data.\n<objective>\n",
            "rebuild local lively and fix the settings panel\n",
            "</objective>\nContinuation behavior: keep working.\n",
            "</codex_internal_context>",
        );
        let following = "also fix the session title";
        let forms = [
            json!({"type":"event_msg","payload":{"type":"user_message","message":goal}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":goal}]}}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":goal}]}}),
        ];
        for form in forms {
            let dir = tempfile::tempdir().unwrap();
            let path = rollout(dir.path(), &[
                &form.to_string(),
                &json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":following}]}}).to_string(),
            ]);
            assert_eq!(
                codex_title(&path).await.as_deref(),
                Some("rebuild local lively and fix the settings panel")
            );
        }
    }

    #[tokio::test]
    async fn internal_context_without_a_goal_does_not_hide_the_following_request() {
        let dir = tempfile::tempdir().unwrap();
        let control = "<codex_internal_context source=\"continuation\">Continue working.</codex_internal_context>";
        let path = rollout(dir.path(), &[
            &json!({"type":"event_msg","payload":{"type":"user_message","message":control}}).to_string(),
            &json!({"type":"event_msg","payload":{"type":"user_message","message":"fix the real request"}}).to_string(),
        ]);
        assert_eq!(
            codex_title(&path).await.as_deref(),
            Some("fix the real request")
        );
    }

    /// A rollout written by Codex 0.147, which emits **no** `event_msg`/`user_message` at all.
    ///
    /// Measured, not imagined: of 1,159 rollouts on this machine 123 have that shape, and the split
    /// is by version — 205/205 interactive rollouts on cli 0.134.0 carry the event and 0/4 on 0.147.0
    /// do. Without the second tier every one of those conversations falls back to `basename(cwd)`,
    /// which is the "every Codex session is named after its folder" defect.
    #[tokio::test]
    async fn a_rollout_with_no_user_message_event_is_titled_by_its_persisted_turn() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"session_meta\",\"payload\":{\"cli_version\":\"0.147.0\"}}",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"developer\",\"content\":[{\"type\":\"input_text\",\"text\":\"sandbox preamble\"}]}}",
                // The injected environment dump, under the *user* role. Every affected rollout opens
                // with this, and titling a conversation after the project's own instructions file is
                // the one wrong answer that would look plausible.
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"# AGENTS.md instructions for /work\\n\\n<INSTRUCTIONS>be careful</INSTRUCTIONS>\"}]}}",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"port the CLI smoke test\\nto the new runner\"}]}}",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"and now the other one\"}]}}",
            ],
        );
        assert_eq!(
            codex_title(&path).await.as_deref(),
            Some("port the CLI smoke test to the new runner")
        );
    }

    /// The event tier still wins where both shapes are present, or the 1,036 rollouts that carry the
    /// event would start being titled after whichever persisted twin came first.
    #[tokio::test]
    async fn the_event_tier_wins_over_the_persisted_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"the persisted twin\"}]}}",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"what the person typed\"}}",
            ],
        );
        assert_eq!(
            codex_title(&path).await.as_deref(),
            Some("what the person typed")
        );
    }

    /// 20 of the 123 have the preamble and nothing else. `None` is the right answer there — the
    /// conversation genuinely has no human turn to be named after — and the folder name stands.
    #[tokio::test]
    async fn a_rollout_holding_only_the_injected_preamble_still_has_no_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"# AGENTS.md instructions\\n\\n<INSTRUCTIONS>x</INSTRUCTIONS>\"}]}}",
            ],
        );
        assert_eq!(codex_title(&path).await, None);
    }

    /// A prompt that merely *opens* with the same heading is a prompt, not the injection.
    ///
    /// The first version of `is_injected_preamble` matched the heading alone, and an independent
    /// review pass pointed out that "# AGENTS.md instructions for the release" is a plausible thing
    /// for a person to type — which would have lost the title, or taken it from a later turn the
    /// conversation is not about. The `<INSTRUCTIONS>` block is what Codex actually wraps the file in.
    #[tokio::test]
    async fn a_prompt_that_opens_with_the_heading_is_not_mistaken_for_the_injection() {
        let dir = tempfile::tempdir().unwrap();
        let path = rollout(
            dir.path(),
            &[
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"# AGENTS.md instructions for the release are out of date, please refresh them\"}]}}",
            ],
        );
        assert_eq!(
            codex_title(&path).await.as_deref(),
            Some("# AGENTS.md instructions for the release are out of date, please refresh them"),
        );
    }

    #[tokio::test]
    async fn locate_reads_the_uuid_from_the_name_and_the_cwd_from_session_meta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/repo\"}}\n",
        )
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
        let path = dir
            .path()
            .join("rollout-x-11111111-2222-3333-4444-555555555555.jsonl");
        std::fs::write(&path, "{\"type\":\"event_msg\",\"payload\":{}}\n").unwrap();
        assert!(locate_codex(&path).await.is_none());

        let wrong_name = dir.path().join("notes.jsonl");
        std::fs::write(
            &wrong_name,
            "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/r\"}}\n",
        )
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

    /// #977: they used to be refused outright, which hid them with no way back. Adopted now, and
    /// marked automated so a client hides them by default. (`codex resume` hides both unless asked
    /// with --include-non-interactive, which is the default this agrees with.)
    #[tokio::test]
    async fn non_interactive_rollouts_are_adopted_as_automated() {
        let exec = located("\"originator\":\"codex_exec\",\"source\":\"exec\"")
            .await
            .expect("an exec rollout is a session now");
        assert_eq!(exec.spawn_source, Some(SessionSpawnSource::CodexExec));
        assert_eq!(
            exec.spawn_source_detail.as_deref(),
            Some("codex_exec · exec")
        );
        assert!(exec.is_automated());
        let mcp = located("\"originator\":\"codex_cli_rs\",\"source\":\"mcp\"")
            .await
            .expect("an mcp rollout is a session now");
        assert_eq!(mcp.spawn_source, Some(SessionSpawnSource::CodexExec));
        assert!(mcp.is_automated());
    }

    /// One fixture per value the Codex side can produce.
    #[tokio::test]
    async fn every_codex_spawn_source_is_read_from_the_session_meta() {
        for (meta, want, automated) in [
            (
                "\"originator\":\"codex-tui\",\"source\":\"cli\"",
                SessionSpawnSource::CodexCli,
                false,
            ),
            (
                "\"originator\":\"codex_vscode\",\"source\":\"vscode\"",
                SessionSpawnSource::CodexDesktop,
                false,
            ),
            (
                "\"originator\":\"codex_exec\",\"source\":\"exec\"",
                SessionSpawnSource::CodexExec,
                true,
            ),
            (
                "\"originator\":\"cadre\",\"source\":\"vscode\"",
                SessionSpawnSource::Cadre,
                false,
            ),
            (
                "\"originator\":\"someone-new\",\"source\":\"brand-new\"",
                SessionSpawnSource::Other,
                false,
            ),
        ] {
            let found = located(meta).await.expect(meta);
            assert_eq!(found.spawn_source, Some(want), "{meta}");
            assert_eq!(found.is_automated(), automated, "{meta}");
        }
    }

    /// Never hide what cannot be classified: a rollout from before these fields existed names no
    /// source, and is shown.
    #[tokio::test]
    async fn a_rollout_naming_no_source_is_unclassified_and_not_automated() {
        let found = located("\"id\":\"x\"").await.expect("located");
        assert_eq!(found.spawn_source, None);
        assert!(!found.is_automated());
    }

    /// A `spawn_agent` child is a session of its own, **linked to the thread that spawned it**. It
    /// used to be refused with the non-interactive rollouts; the daemon keeps it read-only instead
    /// (spec 2026-09-03 §2.1). The shape is 0.134.0's, verbatim.
    #[tokio::test]
    async fn a_subagent_rollout_is_a_child_of_the_thread_that_spawned_it() {
        let found = located(
            "\"originator\":\"codex_cli_rs\",\"thread_source\":\"subagent\",\"agent_nickname\":\"Franklin\",\
             \"source\":{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"019ed046-2634-79a1-b736-265fc47c7168\",\
             \"depth\":1,\"agent_path\":null,\"agent_nickname\":\"Franklin\",\"agent_role\":\"worker\"}}}",
        )
        .await
        .expect("a child is located, not refused");
        assert_eq!(found.session_id, "11111111-2222-3333-4444-555555555555");
        assert_eq!(
            found.parent_session_id.as_deref(),
            Some("019ed046-2634-79a1-b736-265fc47c7168")
        );
        assert_eq!(
            found.parent_tool_call_id, None,
            "no sidecar names the parent's call; the join runs through spawn_agent's output"
        );
    }

    /// The marker without the spawn record: still a child, simply unparented.
    #[tokio::test]
    async fn a_subagent_rollout_naming_no_parent_is_adopted_unparented() {
        let found = located("\"thread_source\":\"subagent\"")
            .await
            .expect("adopted");
        assert_eq!(found.parent_session_id, None);
    }

    #[tokio::test]
    async fn a_conversation_of_its_own_names_no_parent() {
        assert_eq!(
            located("\"originator\":\"codex-tui\",\"source\":\"cli\"")
                .await
                .unwrap()
                .parent_session_id,
            None
        );
    }

    #[tokio::test]
    async fn interactive_and_unrecognised_rollouts_are_located() {
        // `vscode` is what `codex app-server` writes; the bare originator is a rollout from
        // before these fields existed. A reject-list keeps both.
        assert!(located("\"originator\":\"codex-tui\",\"source\":\"cli\"")
            .await
            .is_some());
        assert!(located("\"source\":\"vscode\"").await.is_some());
        assert!(located("\"originator\":\"codex-tui\"").await.is_some());
    }

    #[tokio::test]
    async fn a_cadre_spawned_rollout_survives_the_non_interactive_rule() {
        let found = located("\"originator\":\"cadre\",\"source\":\"exec\"")
            .await
            .expect("located");
        assert_eq!(found.spawn_source, Some(SessionSpawnSource::Cadre));
        assert!(
            !found.is_automated(),
            "CADRE's own sessions are never hidden"
        );
    }

    /// The originator exception covers the transport, not the thread kind: a subagent inherits its
    /// parent's originator, and is a child either way - a CADRE session that spawns one gets it listed
    /// under itself, not put back in the roster as a conversation of its own.
    #[tokio::test]
    async fn a_cadre_originated_subagent_thread_is_still_a_child() {
        let found = located(
            "\"originator\":\"cadre\",\"thread_source\":\"subagent\",\
             \"source\":{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"t-parent\"}}}",
        )
        .await
        .expect("adopted");
        assert_eq!(found.parent_session_id.as_deref(), Some("t-parent"));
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
