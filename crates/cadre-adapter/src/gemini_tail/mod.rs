//! `gemini-tail/` — the read-only mirror of an Antigravity `transcript.jsonl` file.
//!
//! Antigravity CLI (`~/.gemini/antigravity-cli/`) and Antigravity IDE (`~/.gemini/antigravity/`)
//! write append-only transcripts at:
//! `brain/<conversation-uuid>/.system_generated/logs/transcript.jsonl`
//! beside `transcript_full.jsonl` (which is deliberately ignored so each conversation is adopted
//! once).

pub mod normalize;

pub(crate) use normalize::normalize_antigravity_record;
pub use normalize::normalize_antigravity_transcript;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::Vendor;
use regex::Regex;
use serde_json::Value;

use crate::claude_tail::TailSession;
use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::{first_line, MirrorLocation, TranscriptNormalizeOptions};
use crate::queue::{self, Events};
use crate::types::{AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, SpawnOptions};

/// Parsed path components of an Antigravity `transcript.jsonl` file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AntigravityTranscriptPath {
    pub conversation_id: String,
    pub data_dir: PathBuf,
}

/// Optional metadata resolved from Antigravity's `conversation_summaries.db`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AntigravityConversationMeta {
    pub cwd: Option<String>,
    pub parent_session_id: Option<String>,
    pub subagent_path: Option<String>,
}

fn uuid_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
            .expect("static pattern")
    })
}

/// Validate and parse `<data_dir>/brain/<uuid>/.system_generated/logs/transcript.jsonl`.
///
/// Rejects `transcript_full.jsonl`, `chunks/*.jsonl`, `scratch/*.jsonl`, and any `.jsonl` that does
/// not sit at the exact Antigravity compact transcript path.
#[must_use]
pub fn parse_antigravity_transcript_path(path: &Path) -> Option<AntigravityTranscriptPath> {
    if path.file_name()?.to_str()? != "transcript.jsonl" {
        return None;
    }
    let logs = path.parent()?;
    if logs.file_name()?.to_str()? != "logs" {
        return None;
    }
    let system_generated = logs.parent()?;
    if system_generated.file_name()?.to_str()? != ".system_generated" {
        return None;
    }
    let conversation_dir = system_generated.parent()?;
    let conversation_id = conversation_dir.file_name()?.to_str()?.to_owned();
    if !uuid_pattern().is_match(&conversation_id) {
        return None;
    }
    let brain = conversation_dir.parent()?;
    if brain.file_name()?.to_str()? != "brain" {
        return None;
    }
    let data_dir = brain.parent()?.to_path_buf();
    Some(AntigravityTranscriptPath {
        conversation_id,
        data_dir,
    })
}

/// Convert a `file://` workspace URI from `conversation_summaries.db` into an OS path.
///
/// Handles POSIX URIs (`file:///Users/alice/my%20repo` -> `/Users/alice/my repo`),
/// Windows drive-letter URIs (`file:///D:/cadre` or `file:///c%3A/repo` -> `D:\cadre`),
/// and UNC share URIs (`file://server/share/repo` -> `\\server\share\repo`).
#[must_use]
pub fn workspace_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if !trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        return None;
    }
    let rest = &trimmed[7..];
    if rest.is_empty() {
        return None;
    }
    let (unc_host, path_part) = if let Some(after_host) = rest
        .get(..10)
        .filter(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
        .map(|_| &rest[10..])
    {
        (None, format!("/{after_host}"))
    } else if rest.starts_with('/') {
        (None, rest.to_owned())
    } else {
        let (host, path) = rest.split_once('/')?;
        if host.is_empty() || path.is_empty() {
            return None;
        }
        (Some(host), format!("/{path}"))
    };
    let decoded = percent_decode(&path_part)?;
    if decoded.is_empty() {
        return None;
    }
    if let Some(host) = unc_host {
        let share_rest = decoded.trim_start_matches('/');
        if share_rest.is_empty() {
            return None;
        }
        return Some(format!("\\\\{}\\{}", host, share_rest.replace('/', "\\")));
    }
    let bytes = decoded.as_bytes();
    // Windows drive-letter URI: `/D:/cadre` -> `D:\cadre` (or `/D:` -> `D:\`).
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes.len() == 3 || bytes[3] == b'/')
    {
        let drive_path = decoded[1..].replace('/', "\\");
        return Some(if drive_path.len() == 2 {
            format!("{drive_path}\\")
        } else {
            drive_path
        });
    }
    Some(decoded)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_digit(bytes[i + 1])?;
            let lo = hex_digit(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Extract the first usable filesystem path from Antigravity's JSON-encoded `workspace_uris` column.
#[must_use]
pub fn first_workspace_cwd(workspace_uris_json: &str) -> Option<String> {
    let uris = serde_json::from_str::<Vec<String>>(workspace_uris_json).ok()?;
    uris.iter()
        .find_map(|uri| workspace_uri_to_path(uri))
        .filter(|p| !p.is_empty())
}

/// Parse `<data_dir>/history.jsonl` into a `conversationId -> workspace` fallback map.
#[must_use]
pub fn parse_history_workspaces(text: &str) -> HashMap<String, String> {
    #[derive(serde::Deserialize)]
    struct Entry {
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
        workspace: Option<String>,
    }
    let mut map = HashMap::new();
    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<Entry>(line.trim_start_matches('\u{feff}')) else {
            continue;
        };
        if let (Some(id), Some(ws)) = (entry.conversation_id, entry.workspace) {
            let ws = ws.trim();
            if !id.is_empty() && !ws.is_empty() {
                map.insert(id, ws.to_owned());
            }
        }
    }
    map
}

/// Check whether `line` looks like a valid Antigravity `transcript.jsonl` step record.
#[must_use]
pub fn is_antigravity_step_line(line: &str) -> bool {
    let Ok(record) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    record.get("type").and_then(Value::as_str).is_some()
        && record.get("step_index").and_then(Value::as_u64).is_some()
}

/// Derive mirror metadata from an Antigravity `transcript.jsonl` path and optional DB summary.
///
/// Falls back to `<data_dir>/history.jsonl` when `meta` supplies no `cwd`.
pub async fn locate_antigravity_with_meta(
    path: &Path,
    meta: Option<AntigravityConversationMeta>,
) -> Option<MirrorLocation> {
    let parsed = parse_antigravity_transcript_path(path)?;
    let first = first_line(path).await?;
    if !is_antigravity_step_line(&first) {
        return None;
    }
    let meta = meta.unwrap_or_default();
    let cwd = match meta.cwd.filter(|c| !c.trim().is_empty()) {
        Some(cwd) => cwd,
        None => read_history_workspace(&parsed.data_dir, &parsed.conversation_id).await?,
    };
    Some(MirrorLocation {
        vendor: Vendor::Gemini,
        session_id: parsed.conversation_id.clone(),
        resume_id: parsed.conversation_id,
        cwd,
        parent_session_id: meta.parent_session_id.filter(|id| !id.is_empty()),
        parent_tool_call_id: None,
        subagent_path: meta.subagent_path.filter(|name| !name.is_empty()),
        spawn_source: None,
        spawn_source_detail: None,
    })
}

async fn read_history_workspace(data_dir: &Path, conversation_id: &str) -> Option<String> {
    use tokio::io::AsyncReadExt as _;
    const BUDGET: u64 = 16 * 1024 * 1024;
    let history = data_dir.join("history.jsonl");
    let file = tokio::fs::File::open(&history).await.ok()?;
    let meta = file.metadata().await.ok()?;
    if meta.len() > BUDGET {
        return None;
    }
    let mut text = String::new();
    file.take(BUDGET + 1).read_to_string(&mut text).await.ok()?;
    if text.len() as u64 > BUDGET {
        return None;
    }
    parse_history_workspaces(&text).remove(conversation_id)
}

/// Fallback title derivation from the first human prompt in an Antigravity `transcript.jsonl`.
///
/// Used when `conversation_summaries.db` has not yet populated a generated `title`.
pub async fn antigravity_title(path: &Path) -> Option<String> {
    let mut found: Option<String> = None;
    let opts = TranscriptNormalizeOptions::default().with_reporter(|_| {});
    crate::mirror::head_lines_until(path, crate::mirror::title::PROMPT_BUDGET, |line| {
        for event in normalize_antigravity_transcript(line, &opts) {
            if event.kind != cadre_protocol::generated::EventKind::UserMessage {
                continue;
            }
            let text = event.data.get("text").and_then(Value::as_str);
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

/// Read-only adapter: mirrors an Antigravity `transcript.jsonl` file.
#[derive(Debug, Default)]
pub struct GeminiTailAdapter;

#[async_trait]
impl AgentAdapter for GeminiTailAdapter {
    fn id(&self) -> &'static str {
        "gemini-tail"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Gemini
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
                AdapterError::BadRequest("gemini-tail requires a string args.transcriptPath".into())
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

        let pump = sink.clone();
        tokio::spawn(async move {
            let opts = TranscriptNormalizeOptions::raw(raw_unknown);
            loop {
                if pump.is_closed() {
                    return;
                }
                tailer.poll().await;
                let read_to = tailer.offset();
                while let Some(line) = lines.try_recv() {
                    for event in normalize_antigravity_transcript(&line, &opts) {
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

    #[test]
    fn parses_only_the_compact_antigravity_transcript_path() {
        let base = Path::new("/home/dev/.gemini/antigravity-cli");
        let good = base
            .join("brain")
            .join("221a859c-be91-49b6-9d8a-099405791e24")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let parsed = parse_antigravity_transcript_path(&good).expect("compact transcript");
        assert_eq!(
            parsed.conversation_id,
            "221a859c-be91-49b6-9d8a-099405791e24"
        );
        assert_eq!(parsed.data_dir, base);

        let full = good.with_file_name("transcript_full.jsonl");
        assert!(parse_antigravity_transcript_path(&full).is_none());

        let chunk = base
            .join("brain")
            .join("221a859c-be91-49b6-9d8a-099405791e24")
            .join(".system_generated")
            .join("logs")
            .join("chunks")
            .join("transcript.jsonl");
        assert!(parse_antigravity_transcript_path(&chunk).is_none());

        let non_uuid = base
            .join("brain")
            .join("not-a-uuid")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        assert!(parse_antigravity_transcript_path(&non_uuid).is_none());
    }

    #[test]
    fn converts_windows_and_posix_workspace_uris() {
        assert_eq!(
            workspace_uri_to_path("file:///D:/cadre").as_deref(),
            Some("D:\\cadre")
        );
        assert_eq!(
            workspace_uri_to_path("file:///c%3A/Users/ADMIN/my%20repo").as_deref(),
            Some("c:\\Users\\ADMIN\\my repo")
        );
        assert_eq!(
            workspace_uri_to_path("file:///Users/alice/my%20project").as_deref(),
            Some("/Users/alice/my project")
        );
        assert_eq!(
            workspace_uri_to_path("file://localhost/Users/alice/%E4%B8%AD%E6%96%87").as_deref(),
            Some("/Users/alice/中文")
        );
        assert_eq!(
            workspace_uri_to_path("File:///D:/cadre").as_deref(),
            Some("D:\\cadre")
        );
        assert_eq!(
            workspace_uri_to_path("file://server/share/my%20project").as_deref(),
            Some("\\\\server\\share\\my project")
        );
        assert_eq!(workspace_uri_to_path("file://server/"), None);
        assert_eq!(workspace_uri_to_path("file://"), None);
        assert_eq!(workspace_uri_to_path("file://localhost"), None);
        assert_eq!(
            first_workspace_cwd(r#"["file:///D:/cadre"]"#).as_deref(),
            Some("D:\\cadre")
        );
        assert_eq!(first_workspace_cwd("[]"), None);
    }

    #[tokio::test]
    async fn locates_from_summary_or_history_fallback_and_derives_title() {
        let dir = tempfile::tempdir().unwrap();
        let id = "221a859c-be91-49b6-9d8a-099405791e24";
        let logs = dir
            .path()
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        std::fs::write(
            &transcript,
            format!(
                "{}\n",
                json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-04T17:29:46Z",
                    "content": "<USER_REQUEST>\nFix Antigravity mirror discovery\n</USER_REQUEST>"
                })
            ),
        )
        .unwrap();

        // Without DB meta or history.jsonl, locate declines (no cwd).
        assert!(locate_antigravity_with_meta(&transcript, None)
            .await
            .is_none());

        // With DB meta, locate populates cwd and parent/subagent link.
        let located = locate_antigravity_with_meta(
            &transcript,
            Some(AntigravityConversationMeta {
                cwd: Some("D:\\cadre".into()),
                parent_session_id: Some("433bdf7b-207a-4b5a-80ac-53386191a621".into()),
                subagent_path: Some("research".into()),
            }),
        )
        .await
        .expect("located via DB meta");
        assert_eq!(located.vendor, Vendor::Gemini);
        assert_eq!(located.session_id, id);
        assert_eq!(located.cwd, "D:\\cadre");
        assert_eq!(
            located.parent_session_id.as_deref(),
            Some("433bdf7b-207a-4b5a-80ac-53386191a621")
        );
        assert_eq!(located.subagent_path.as_deref(), Some("research"));

        // With history.jsonl fallback and no DB meta, locate recovers cwd.
        std::fs::write(
            dir.path().join("history.jsonl"),
            format!(
                "{}\n",
                json!({ "conversationId": id, "workspace": "D:\\cadre", "display": "hi" })
            ),
        )
        .unwrap();
        let fallback = locate_antigravity_with_meta(&transcript, None)
            .await
            .expect("located via history.jsonl");
        assert_eq!(fallback.cwd, "D:\\cadre");

        // Fallback title reads the first <USER_REQUEST>.
        assert_eq!(
            antigravity_title(&transcript).await.as_deref(),
            Some("Fix Antigravity mirror discovery")
        );
    }

    #[tokio::test]
    async fn tails_an_antigravity_transcript_into_conversation_events() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let body = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-04T17:29:46Z",
                "content": "<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-04T17:29:48Z",
                "content": "Hi from Antigravity"
            }),
        ]
        .iter()
        .map(|r| format!("{r}\n"))
        .collect::<String>();
        std::fs::write(&path, body).unwrap();

        let mut opts = SpawnOptions::new("/tmp");
        opts.args
            .insert("transcriptPath".into(), json!(path.to_string_lossy()));
        opts.args.insert("pollMs".into(), json!(10));
        let (session, mut events) = GeminiTailAdapter.start(opts).await.unwrap();
        let first = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        let second = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.kind, EventKind::UserMessage);
        assert_eq!(first.data["text"], json!("Hello Antigravity"));
        assert_eq!(second.kind, EventKind::AssistantText);
        assert_eq!(second.data["text"], json!("Hi from Antigravity"));
        assert!(matches!(
            session.send("no").await,
            Err(AdapterError::ReadOnlySession)
        ));
        session.stop().await.unwrap();
    }
}
