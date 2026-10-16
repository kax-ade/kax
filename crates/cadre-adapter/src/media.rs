//! The images and files a vendor transcript carries that its normalized events do not.
//!
//! The normalizers are right to leave these out of a *live* transcript: a pasted image is dropped,
//! a tool's image output becomes an `[input_image]` marker, and a generated image is forwarded as
//! its `saved_path`, because multi-megabyte base64 in an event is bytes every subscriber pays for.
//! The portable transcript is the exception — an archive outlives the machine whose files those
//! paths name, so the bytes have to travel inside it. This module finds them; `crate::atif` puts
//! them in the bundle.
//!
//! # Two kinds
//!
//! - **Out of band** ([`RecordMedia`]): media in a raw record that no event carries. Found by
//!   re-reading the same lines `history::read_full` resolved, and keyed by the record's byte offset,
//!   which is how an event's `seq` is anchored (`SeqCursor::at`): a record's events have
//!   `offset <= seq < offset + len`.
//! - **In band** ([`inband`]): a Claude `tool_result` whose content blocks include an image. The
//!   normalizer stringifies the blocks into `output`, base64 and all, which is what lets the desktop
//!   draw it — so the bytes are *in* the event, and moving them to the bundle means swapping each
//!   one for a token and putting it back on read.
//!
//! # Only what survived
//!
//! For Claude the out-of-band pass runs the records through the same `ClaudeThread` reconstruction
//! the history read does, so a rewind's abandoned draft contributes no media either.

use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest as _, Sha256};

use crate::claude_tail::{ClaudeThread, ThreadItem};
use crate::history::WindowLine;

/// Largest single image or file carried, decoded. Above it the item is recorded as missing rather
/// than decoded: one oversized paste must not crowd the history out of a bounded projection.
pub const MEDIA_ITEM_MAX_BYTES: usize = 8 * 1024 * 1024;

/// The event an item belongs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaRole {
    /// The human's turn: a pasted image or attached document.
    User,
    /// A tool's output: a screenshot a tool returned, or an image a tool generated.
    ToolOutput,
}

/// Why an item's bytes are not in the bundle. Spelled on the wire as [`MissingReason::as_str`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingReason {
    /// Larger than [`MEDIA_ITEM_MAX_BYTES`].
    TooLarge,
    /// Dropped to keep the projection within its bound.
    OverBudget,
    /// A file the record names that is not there (or not readable) at seal time.
    Unreadable,
    /// Not bytes at all: a URL, or a vendor file-store id, that this machine cannot fetch.
    Remote,
    /// Bytes that did not decode.
    Malformed,
}

impl MissingReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too-large",
            Self::OverBudget => "over-budget",
            Self::Unreadable => "unreadable",
            Self::Remote => "remote",
            Self::Malformed => "malformed",
        }
    }
}

/// One image or file, with its bytes or the reason it has none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaItem {
    pub role: MediaRole,
    pub media_type: String,
    /// A name to show for it: a document's title, a file's base name. Images usually have none.
    pub name: Option<String>,
    pub content: Result<Blob, MissingReason>,
}

/// Bytes, and the address they are stored under in the bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Blob {
    /// Lowercase hex SHA-256 of `bytes`.
    pub sha256: String,
    pub bytes: Vec<u8>,
}

impl Blob {
    #[must_use]
    pub fn new(bytes: Vec<u8>) -> Self {
        let sha256 = hex(&Sha256::digest(&bytes));
        Self { sha256, bytes }
    }
}

/// The out-of-band media of one raw record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordMedia {
    /// Byte offset of the record's line, as in `seq`.
    pub offset: u64,
    /// Length of the line in bytes: the record's events have `offset <= seq < offset + len`.
    pub len: u64,
    /// The record's own `timestamp`, for an event made to carry its media.
    pub ts: Option<String>,
    pub items: Vec<MediaItem>,
}

impl RecordMedia {
    /// Whether an event with this `seq` came from this record.
    #[must_use]
    pub fn holds(&self, seq: i64) -> bool {
        u64::try_from(seq).is_ok_and(|seq| seq >= self.offset && seq < self.offset + self.len)
    }
}

/* ------------------------------------------------------------------ *
 * Claude
 * ------------------------------------------------------------------ */

/// The pasted images and attached documents of every Claude record that survived reconstruction.
///
/// Only a user record's own content blocks: an image inside a `tool_result` block is in band (it
/// reaches `output`), and Claude writes a duplicate of it into `toolUseResult` that no event reads.
#[must_use]
pub(crate) fn claude(lines: &[WindowLine]) -> Vec<RecordMedia> {
    // A cheap pre-check over the whole file: the reconstruction costs a second parse, and most
    // transcripts hold no pasted media at all.
    if !lines.iter().any(|line| might_hold_user_media(&line.text)) {
        return Vec::new();
    }
    let mut thread = ClaudeThread::new(lines.len().max(4096));
    for line in lines {
        thread.push(line.text.clone());
    }
    // Matching survivors back to their offsets by walking forward in step, exactly as
    // `history::resolve_claude_tagged` does and for the same reason.
    let mut cursor = 0usize;
    let mut out = Vec::new();
    for item in thread.flush() {
        let ThreadItem::Record { line, record } = item else {
            continue;
        };
        while cursor < lines.len() && lines[cursor].text != line {
            cursor += 1;
        }
        let Some(found) = lines.get(cursor) else {
            break;
        };
        cursor += 1;
        let Some(record) = record else { continue };
        if record.get("type").and_then(Value::as_str) != Some("user")
            || !might_hold_user_media(&line)
        {
            continue;
        }
        let blocks = record
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array);
        let items: Vec<MediaItem> = blocks
            .into_iter()
            .flatten()
            .filter_map(claude_block)
            .collect();
        if !items.is_empty() {
            out.push(RecordMedia {
                offset: found.offset,
                len: found.text.len() as u64,
                ts: record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                items,
            });
        }
    }
    out
}

fn might_hold_user_media(line: &str) -> bool {
    line.contains("\"image\"") || line.contains("\"document\"")
}

/// One top-level content block of a user record, when it is an image or a document.
fn claude_block(block: &Value) -> Option<MediaItem> {
    let kind = block.get("type").and_then(Value::as_str)?;
    if kind != "image" && kind != "document" {
        return None;
    }
    let source = block.get("source");
    let source_type = source.and_then(|s| s.get("type")).and_then(Value::as_str);
    let declared = source
        .and_then(|s| s.get("media_type"))
        .and_then(Value::as_str);
    let name = block
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let (media_type, content) = match source_type {
        Some("base64") => {
            let data = source.and_then(|s| s.get("data")).and_then(Value::as_str);
            (
                declared.unwrap_or("application/octet-stream").to_owned(),
                data.map_or(Err(MissingReason::Malformed), decode_base64),
            )
        }
        // A plain-text document: the text is the file.
        Some("text") => {
            let data = source.and_then(|s| s.get("data")).and_then(Value::as_str);
            (
                declared.unwrap_or("text/plain").to_owned(),
                data.map_or(Err(MissingReason::Malformed), |text| {
                    sized(text.as_bytes().to_vec())
                }),
            )
        }
        // `url`, `file` (the Files API) and anything newer: a reference, not bytes.
        _ => (
            declared
                .unwrap_or(if kind == "image" {
                    "image/*"
                } else {
                    "application/octet-stream"
                })
                .to_owned(),
            Err(MissingReason::Remote),
        ),
    };
    Some(MediaItem {
        role: MediaRole::User,
        media_type,
        name,
        content,
    })
}

/* ------------------------------------------------------------------ *
 * Codex
 * ------------------------------------------------------------------ */

/// A Codex rollout's out-of-band media: a tool output's `input_image` parts, an image generation's
/// picture, and the images attached to a user message.
///
/// `base` is the rollout's directory, against which a relative `saved_path` is resolved.
#[must_use]
pub(crate) fn codex(lines: &[WindowLine], base: Option<&std::path::Path>) -> Vec<RecordMedia> {
    let mut out = Vec::new();
    for line in lines {
        let text = &line.text;
        if !(text.contains("input_image")
            || text.contains("image_generation_end")
            || text.contains("\"images\"")
            || text.contains("local_images"))
        {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        let items = codex_record(&record, base);
        if !items.is_empty() {
            out.push(RecordMedia {
                offset: line.offset,
                len: text.len() as u64,
                ts: record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                items,
            });
        }
    }
    out
}

fn codex_record(record: &Value, base: Option<&std::path::Path>) -> Vec<MediaItem> {
    let Some(payload) = record.get("payload") else {
        return Vec::new();
    };
    let record_type = record.get("type").and_then(Value::as_str);
    let payload_type = payload.get("type").and_then(Value::as_str);
    match (record_type, payload_type) {
        // The tool outputs the normalizer turns into a `tool_result` with `[input_image]` markers.
        (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => {
            payload
                .get("output")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("input_image"))
                .map(|part| {
                    data_url_item(
                        MediaRole::ToolOutput,
                        part.get("image_url").and_then(Value::as_str),
                    )
                })
                .collect()
        }
        // The picture itself rides in `result` as base64; `saved_path` is the fallback.
        (Some("event_msg"), Some("image_generation_end")) => {
            let result = payload
                .get("result")
                .and_then(Value::as_str)
                .filter(|r| !r.is_empty());
            let saved = payload
                .get("saved_path")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty());
            let name = saved.map(base_name);
            let content = match (result, saved) {
                (Some(result), _) => decode_base64(result),
                (None, Some(path)) => read_file(path, base),
                (None, None) => return Vec::new(),
            };
            vec![MediaItem {
                role: MediaRole::ToolOutput,
                media_type: saved
                    .and_then(media_type_of_path)
                    .unwrap_or("image/png")
                    .to_owned(),
                name,
                content,
            }]
        }
        // A user message's attached images: data URLs in `images`, files in `local_images`.
        (Some("event_msg"), Some("user_message")) => {
            let urls = payload
                .get("images")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|url| data_url_item(MediaRole::User, url.as_str()));
            let files = payload
                .get("local_images")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|path| MediaItem {
                    role: MediaRole::User,
                    media_type: media_type_of_path(path)
                        .unwrap_or("application/octet-stream")
                        .to_owned(),
                    name: Some(base_name(path)),
                    content: read_file(path, base),
                });
            urls.chain(files).collect()
        }
        _ => Vec::new(),
    }
}

/// `data:<type>;base64,<data>`. Anything else — an `https:` URL — is a reference this machine is
/// not going to fetch at seal time.
fn data_url_item(role: MediaRole, url: Option<&str>) -> MediaItem {
    let parsed = url.and_then(|url| {
        let rest = url.strip_prefix("data:")?;
        let (meta, data) = rest.split_once(',')?;
        let media_type = meta.strip_suffix(";base64")?;
        Some((media_type.to_owned(), data))
    });
    match parsed {
        Some((media_type, data)) => MediaItem {
            role,
            media_type: if media_type.is_empty() {
                "application/octet-stream".to_owned()
            } else {
                media_type
            },
            name: None,
            content: decode_base64(data),
        },
        None => MediaItem {
            role,
            media_type: "image/*".to_owned(),
            name: None,
            content: Err(if url.is_some() {
                MissingReason::Remote
            } else {
                MissingReason::Malformed
            }),
        },
    }
}

/* ------------------------------------------------------------------ *
 * In band
 * ------------------------------------------------------------------ */

/// The token an in-band image's base64 is replaced by in `output`: `cadre-asset:sha256:<hex>`.
#[must_use]
pub fn token(sha256: &str) -> String {
    format!("cadre-asset:sha256:{sha256}")
}

/// One image found inside a tool result's `output`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InbandImage {
    pub media_type: String,
    /// The base64 exactly as it appears in `output`, between its quotes.
    pub base64: String,
    pub content: Result<Blob, MissingReason>,
}

/// The images a stringified tool result carries: Claude's
/// `{type:"image", source:{type:"base64", media_type, data}}` and MCP's
/// `{type:"image", data, mimeType}` blocks — the same two shapes the desktop's `turnImages.ts`
/// draws, so what moves to the bundle is exactly what would have been drawn.
///
/// Only a `data` string that occurs in `output` verbatim, quoted, is returned, because that is what
/// [`tokenize`] swaps and a reader swaps back; base64's alphabet needs no JSON escaping, so in
/// practice that is every one.
#[must_use]
pub fn inband(output: &str) -> Vec<InbandImage> {
    if !output.contains("\"image\"") {
        return Vec::new();
    }
    let trimmed = output.trim();
    if !(trimmed.starts_with('[') || trimmed.starts_with('{')) {
        return Vec::new();
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    collect_image_blocks(&value, &mut found);
    found.retain(|(_, data)| output.contains(&format!("\"{data}\"")));
    found.dedup_by(|a, b| a.1 == b.1);
    found
        .into_iter()
        .map(|(media_type, data)| InbandImage {
            content: decode_base64(&data),
            media_type,
            base64: data,
        })
        .collect()
}

fn collect_image_blocks(value: &Value, out: &mut Vec<(String, String)>) {
    match value {
        Value::Array(items) => items.iter().for_each(|v| collect_image_blocks(v, out)),
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                let claude = map.get("source").and_then(|source| {
                    (source.get("type").and_then(Value::as_str) == Some("base64")).then(|| {
                        (
                            source.get("media_type").and_then(Value::as_str),
                            source.get("data").and_then(Value::as_str),
                        )
                    })
                });
                let mcp = Some((
                    map.get("mimeType").and_then(Value::as_str),
                    map.get("data").and_then(Value::as_str),
                ));
                for (media_type, data) in [claude, mcp].into_iter().flatten() {
                    if let (Some(media_type), Some(data)) = (media_type, data) {
                        if !data.is_empty() {
                            out.push((media_type.to_owned(), data.to_owned()));
                            return;
                        }
                    }
                }
            }
            // `{content: [...]}` and anything else that nests blocks.
            map.values().for_each(|v| collect_image_blocks(v, out));
        }
        _ => {}
    }
}

/// `output` with each image's quoted base64 replaced by its quoted [`token`].
#[must_use]
pub fn tokenize(output: &str, images: &[(String, String)]) -> String {
    let mut out = output.to_owned();
    for (base64, sha256) in images {
        out = out.replace(&format!("\"{base64}\""), &format!("\"{}\"", token(sha256)));
    }
    out
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

fn decode_base64(data: &str) -> Result<Blob, MissingReason> {
    // Checked before decoding: base64 is 4/3 of what it encodes.
    if data.len() / 4 * 3 > MEDIA_ITEM_MAX_BYTES {
        return Err(MissingReason::TooLarge);
    }
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| MissingReason::Malformed)
        .and_then(sized)
}

fn sized(bytes: Vec<u8>) -> Result<Blob, MissingReason> {
    if bytes.len() > MEDIA_ITEM_MAX_BYTES {
        Err(MissingReason::TooLarge)
    } else {
        Ok(Blob::new(bytes))
    }
}

fn read_file(path: &str, base: Option<&std::path::Path>) -> Result<Blob, MissingReason> {
    let path = std::path::Path::new(path);
    let path = match (path.is_absolute(), base) {
        (false, Some(base)) => base.join(path),
        _ => path.to_path_buf(),
    };
    let size = std::fs::metadata(&path)
        .map_err(|_| MissingReason::Unreadable)?
        .len();
    if size > MEDIA_ITEM_MAX_BYTES as u64 {
        return Err(MissingReason::TooLarge);
    }
    std::fs::read(&path)
        .map_err(|_| MissingReason::Unreadable)
        .and_then(sized)
}

fn base_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned()
}

/// The image types a file's extension names. Only images: a file of any other kind attached by
/// path keeps `application/octet-stream`.
fn media_type_of_path(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake";

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn lines(records: &[Value]) -> Vec<WindowLine> {
        let mut offset = 0u64;
        records
            .iter()
            .map(|record| {
                let text = record.to_string();
                let line = WindowLine {
                    offset,
                    text: text.clone(),
                };
                offset += text.len() as u64 + 1;
                line
            })
            .collect()
    }

    #[test]
    fn a_pasted_claude_image_and_document_are_found_on_their_record() {
        let records = [json!({ "type": "user", "uuid": "u1", "parentUuid": null,
                "message": { "role": "user", "content": [
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64(PNG) } },
                    { "type": "document", "title": "spec.pdf", "source": { "type": "base64", "media_type": "application/pdf", "data": b64(b"%PDF") } },
                    { "type": "document", "source": { "type": "url", "url": "https://example.com/x.pdf" } },
                    { "type": "text", "text": "look at these" } ] } })];
        let lines = lines(&records);
        let media = claude(&lines);
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].offset, 0);
        assert!(
            media[0].holds(0) && !media[0].holds(i64::try_from(lines[0].text.len()).expect("len"))
        );
        let items = &media[0].items;
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].media_type, "image/png");
        assert_eq!(items[0].content.as_ref().expect("bytes").bytes, PNG);
        assert_eq!(items[1].name.as_deref(), Some("spec.pdf"));
        assert_eq!(items[1].content.as_ref().expect("bytes").bytes, b"%PDF");
        assert_eq!(items[2].content, Err(MissingReason::Remote));
    }

    /// A rewind's abandoned draft is not in the history, so its image is not in the bundle.
    #[test]
    fn a_rewound_drafts_image_is_not_collected() {
        let image = json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64(PNG) } });
        let records = [
            json!({ "type": "attachment", "uuid": "root", "parentUuid": null }),
            json!({ "type": "user", "uuid": "draft", "parentUuid": "root",
                "message": { "role": "user", "content": [image, { "type": "text", "text": "first" }] } }),
            json!({ "type": "user", "uuid": "sent", "parentUuid": "root",
                "message": { "role": "user", "content": [{ "type": "text", "text": "second" }] } }),
        ];
        assert!(claude(&lines(&records)).is_empty());
    }

    #[test]
    fn codex_tool_screenshots_generated_images_and_user_images_are_found() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("pic.png"), PNG).expect("file");
        let records = [
            json!({ "type": "response_item", "payload": { "type": "custom_tool_call_output", "call_id": "c1",
                "output": [{ "type": "input_text", "text": "shot" },
                           { "type": "input_image", "image_url": format!("data:image/png;base64,{}", b64(PNG)) }] } }),
            json!({ "type": "event_msg", "payload": { "type": "image_generation_end", "call_id": "g1",
                "result": b64(PNG), "saved_path": "/gone/ig_1.png" } }),
            json!({ "type": "event_msg", "payload": { "type": "image_generation_end", "call_id": "g2",
                "saved_path": "pic.png" } }),
            json!({ "type": "event_msg", "payload": { "type": "user_message", "message": "see",
                "images": [format!("data:image/jpeg;base64,{}", b64(PNG)), "https://example.com/a.png"],
                "local_images": ["/nowhere/b.png"] } }),
        ];
        let media = codex(&lines(&records), Some(dir.path()));
        assert_eq!(media.len(), 4);
        assert_eq!(media[0].items[0].role, MediaRole::ToolOutput);
        assert_eq!(
            media[0].items[0].content.as_ref().expect("bytes").bytes,
            PNG
        );
        assert_eq!(media[1].items[0].name.as_deref(), Some("ig_1.png"));
        assert!(
            media[1].items[0].content.is_ok(),
            "the base64 result wins over a gone path"
        );
        assert!(
            media[2].items[0].content.is_ok(),
            "a relative saved_path resolves against the rollout"
        );
        let user = &media[3].items;
        assert_eq!(user.len(), 3);
        assert!(user.iter().all(|item| item.role == MediaRole::User));
        assert_eq!(user[0].media_type, "image/jpeg");
        assert_eq!(user[1].content, Err(MissingReason::Remote));
        assert_eq!(user[2].content, Err(MissingReason::Unreadable));
    }

    #[test]
    fn an_oversized_item_is_refused_before_it_is_decoded() {
        let huge = "A".repeat(MEDIA_ITEM_MAX_BYTES / 3 * 4 + 400);
        assert_eq!(decode_base64(&huge), Err(MissingReason::TooLarge));
        assert_eq!(decode_base64("not base64!"), Err(MissingReason::Malformed));
    }

    /// In band: the Claude and MCP image shapes inside a stringified result, and a token swap that
    /// leaves everything else in `output` byte for byte.
    #[test]
    fn inband_images_are_found_and_tokenized_reversibly() {
        let data = b64(PNG);
        let output = serde_json::to_string(&json!([
            { "type": "text", "text": "a screenshot" },
            { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": data } },
            { "type": "image", "data": data, "mimeType": "image/png" }
        ]))
        .expect("json");
        let found = inband(&output);
        assert_eq!(found.len(), 1, "the same bytes twice are one image");
        let blob = found[0].content.as_ref().expect("bytes");
        assert_eq!(blob.bytes, PNG);
        let tokenized = tokenize(&output, &[(data.clone(), blob.sha256.clone())]);
        assert!(!tokenized.contains(&data));
        assert_eq!(tokenized.matches(&token(&blob.sha256)).count(), 2);
        assert_eq!(
            tokenized.replace(&token(&blob.sha256), &data),
            output,
            "swapping back restores the output exactly"
        );
        assert!(inband("plain text with \"image\" in it").is_empty());
    }
}
