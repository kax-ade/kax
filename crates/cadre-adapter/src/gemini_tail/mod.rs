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

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::Vendor;
use regex::Regex;
use serde_json::Value;

use crate::claude_tail::TailSession;
use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::{
    first_line, gemini_spawn_origin, MirrorLocation, SpawnOrigin, TranscriptNormalizeOptions,
};
use crate::queue::{self, Events};
use crate::types::{AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, SpawnOptions};

/// Parsed path components of an Antigravity `transcript.jsonl` file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AntigravityTranscriptPath {
    pub conversation_id: String,
    pub data_dir: PathBuf,
}

/// How [`locate_antigravity_with_meta`] should resolve a transcript's [`SpawnOrigin`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum AntigravityOriginHint {
    /// Derive the origin from `<data_dir>` and `<data_dir>/history.jsonl`.
    #[default]
    Infer,
    /// Use a pre-resolved origin (including `None` when `history.jsonl` was unreadable) without
    /// re-reading `history.jsonl` from disk.
    Resolved(Option<SpawnOrigin>),
}

/// Optional metadata resolved from Antigravity's `conversation_summaries.db`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AntigravityConversationMeta {
    pub cwd: Option<String>,
    pub parent_session_id: Option<String>,
    pub subagent_path: Option<String>,
    /// Pre-classified spawn origin (computed by the daemon from its cached `history.jsonl` and
    /// root-ancestor walk across `conversation_summaries.db`).
    pub spawn_origin: AntigravityOriginHint,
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
/// Handles POSIX URIs (`file:///Users/you/my%20repo` -> `/Users/you/my repo`),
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

/// Parse `<data_dir>/history.jsonl` into the set of all interactive conversation IDs.
///
/// Antigravity CLI appends an entry with `conversationId` whenever a person submits a prompt in
/// the interactive TUI (even if `workspace` is absent on slash commands or short entries), whereas
/// headless `agy -p` / `agy --print` and `agy acp` sessions never write to `history.jsonl`.
#[must_use]
pub fn parse_history_conversation_ids(text: &str) -> HashSet<String> {
    #[derive(serde::Deserialize)]
    struct Entry {
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
    }
    let mut ids = HashSet::new();
    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<Entry>(line.trim_start_matches('\u{feff}')) else {
            continue;
        };
        if let Some(id) = entry.conversation_id {
            let id = id.trim();
            if !id.is_empty() {
                ids.insert(id.to_owned());
            }
        }
    }
    ids
}

/// Whether `data_dir` is Antigravity CLI's data directory (`~/.gemini/antigravity-cli`) rather
/// than Antigravity IDE's (`~/.gemini/antigravity`).
#[must_use]
pub fn is_antigravity_cli_data_dir(data_dir: &Path) -> bool {
    data_dir
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("antigravity-cli"))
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
/// Falls back to `<data_dir>/history.jsonl` when `meta` supplies no `cwd` or `spawn_origin`.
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
    let in_cli_dir = is_antigravity_cli_data_dir(&parsed.data_dir);
    let need_history_cwd = meta.cwd.as_deref().is_none_or(|c| c.trim().is_empty());
    let need_history_origin =
        matches!(meta.spawn_origin, AntigravityOriginHint::Infer) && in_cli_dir;
    let history = if need_history_cwd || need_history_origin {
        Some(read_history_file(&parsed.data_dir).await)
    } else {
        None
    };

    let cwd = match meta.cwd.filter(|c| !c.trim().is_empty()) {
        Some(cwd) => cwd,
        None => match history.as_ref()? {
            HistoryFile::Loaded(text) => {
                parse_history_workspaces(text).remove(&parsed.conversation_id)?
            }
            HistoryFile::Missing | HistoryFile::Unreadable => return None,
        },
    };
    let parent_session_id = meta.parent_session_id.filter(|id| !id.is_empty());
    let origin = match meta.spawn_origin {
        AntigravityOriginHint::Resolved(origin) => origin,
        AntigravityOriginHint::Infer => {
            let root_id = parent_session_id
                .as_deref()
                .unwrap_or(parsed.conversation_id.as_str());
            let root_in_history = if in_cli_dir {
                match history.as_ref() {
                    Some(HistoryFile::Loaded(text)) => {
                        Some(parse_history_conversation_ids(text).contains(root_id))
                    }
                    Some(HistoryFile::Missing) => Some(false),
                    Some(HistoryFile::Unreadable) | None => None,
                }
            } else {
                None
            };
            gemini_spawn_origin(in_cli_dir, root_in_history)
        }
    };
    Some(MirrorLocation {
        vendor: Vendor::Gemini,
        session_id: parsed.conversation_id.clone(),
        resume_id: parsed.conversation_id,
        cwd,
        parent_session_id,
        parent_tool_call_id: None,
        subagent_path: meta.subagent_path.filter(|name| !name.is_empty()),
        spawn_source: origin.as_ref().map(|o| o.source.clone()),
        spawn_source_detail: origin.and_then(|o| o.detail),
    })
}

/// Bounded read result for `<data_dir>/history.jsonl`.
#[derive(Debug)]
enum HistoryFile {
    Loaded(String),
    Missing,
    Unreadable,
}

/// Maximum size of `<data_dir>/history.jsonl` read into memory.
pub const HISTORY_BUDGET: u64 = 16 * 1024 * 1024;

async fn read_history_file(data_dir: &Path) -> HistoryFile {
    use tokio::io::AsyncReadExt as _;
    let history = data_dir.join("history.jsonl");
    let file = match tokio::fs::File::open(&history).await {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return HistoryFile::Missing,
        Err(_) => return HistoryFile::Unreadable,
    };
    let Ok(meta) = file.metadata().await else {
        return HistoryFile::Unreadable;
    };
    if meta.len() > HISTORY_BUDGET {
        return HistoryFile::Unreadable;
    }
    let mut text = String::new();
    if file
        .take(HISTORY_BUDGET + 1)
        .read_to_string(&mut text)
        .await
        .is_err()
    {
        return HistoryFile::Unreadable;
    }
    if text.len() as u64 > HISTORY_BUDGET {
        return HistoryFile::Unreadable;
    }
    HistoryFile::Loaded(text)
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
            workspace_uri_to_path("file:///Users/you/my%20project").as_deref(),
            Some("/Users/you/my project")
        );
        assert_eq!(
            workspace_uri_to_path("file://localhost/Users/you/%E4%B8%AD%E6%96%87").as_deref(),
            Some("/Users/you/中文")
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
                spawn_origin: AntigravityOriginHint::Infer,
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
    async fn classifies_antigravity_cli_headless_interactive_ide_and_unreadable_history() {
        let root = tempfile::tempdir().unwrap();
        let make_transcript = |base: &Path, id: &str| {
            let logs = base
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
                        "content": "<USER_REQUEST>\nhi\n</USER_REQUEST>"
                    })
                ),
            )
            .unwrap();
            transcript
        };
        let meta = || {
            Some(AntigravityConversationMeta {
                cwd: Some("D:\\cadre".into()),
                parent_session_id: None,
                subagent_path: None,
                spawn_origin: AntigravityOriginHint::Infer,
            })
        };

        // 1. Antigravity CLI dir (`antigravity-cli`): interactive vs headless (`agy -p` / `agy acp`).
        let cli_dir = root.path().join("antigravity-cli");
        let cli_id = "11111111-1111-1111-1111-111111111111";
        let headless_id = "22222222-2222-2222-2222-222222222222";
        let cli_tx = make_transcript(&cli_dir, cli_id);
        let headless_tx = make_transcript(&cli_dir, headless_id);

        // Missing history.jsonl in `antigravity-cli` means no interactive TUI prompt was recorded.
        let headless_no_hist = locate_antigravity_with_meta(&headless_tx, meta())
            .await
            .expect("located");
        assert_eq!(
            headless_no_hist.spawn_source,
            Some(cadre_protocol::generated::SessionSpawnSource::GeminiHeadless)
        );
        assert_eq!(
            headless_no_hist.spawn_source_detail.as_deref(),
            Some("headless")
        );

        // With history.jsonl containing `cli_id` only, `cli_id` is interactive and `headless_id` is automated.
        std::fs::write(
            cli_dir.join("history.jsonl"),
            format!(
                "{}\n",
                json!({ "conversationId": cli_id, "workspace": "D:\\cadre", "display": "hi" })
            ),
        )
        .unwrap();
        let cli_loc = locate_antigravity_with_meta(&cli_tx, meta())
            .await
            .expect("located");
        assert_eq!(
            cli_loc.spawn_source,
            Some(cadre_protocol::generated::SessionSpawnSource::GeminiCli)
        );
        assert_eq!(cli_loc.spawn_source_detail.as_deref(), Some("cli"));

        let headless_loc = locate_antigravity_with_meta(&headless_tx, meta())
            .await
            .expect("located");
        assert_eq!(
            headless_loc.spawn_source,
            Some(cadre_protocol::generated::SessionSpawnSource::GeminiHeadless)
        );

        // 2. Unreadable history.jsonl fails open (`None`, never misclassified as automated).
        let broken_dir = root.path().join("broken").join("antigravity-cli");
        let broken_tx = make_transcript(&broken_dir, headless_id);
        std::fs::create_dir_all(broken_dir.join("history.jsonl")).unwrap();
        let broken_loc = locate_antigravity_with_meta(&broken_tx, meta())
            .await
            .expect("located");
        assert_eq!(broken_loc.spawn_source, None);

        // 3. Antigravity IDE dir (`antigravity`) does not write history.jsonl and is always interactive.
        let ide_dir = root.path().join("antigravity");
        let ide_id = "33333333-3333-3333-3333-333333333333";
        let ide_tx = make_transcript(&ide_dir, ide_id);
        let ide_loc = locate_antigravity_with_meta(&ide_tx, meta())
            .await
            .expect("located");
        assert_eq!(
            ide_loc.spawn_source,
            Some(cadre_protocol::generated::SessionSpawnSource::GeminiDesktop)
        );
        assert_eq!(ide_loc.spawn_source_detail.as_deref(), Some("antigravity"));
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
