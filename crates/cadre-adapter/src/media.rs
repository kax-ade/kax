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

use std::collections::HashMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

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
    /// Shared: the same file named twice, or one blob attached to two events, is held once.
    pub content: Result<Arc<Blob>, MissingReason>,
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
    /// The record **echoes** a human turn another record carries: its user media belongs on that
    /// turn's `user_message`, and is a second copy of what that record attaches (Codex writes the
    /// model's `response_item` message beside the `UserMessage` item the event comes from).
    pub echo: bool,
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
        // `isMeta` records are content Claude Code injected under the user role — a skill's body, a
        // command's expansion — which the normalizer does not draw as a human turn. Their media is not
        // the person's either, and must not become a turn of its own.
        if record.get("type").and_then(Value::as_str) != Some("user")
            || record.get("isMeta") == Some(&Value::Bool(true))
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
                echo: false,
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
pub(crate) fn codex(lines: &[WindowLine], base: Option<&Path>) -> Vec<RecordMedia> {
    codex_authorized(lines, base, None)
}

pub(crate) fn codex_authorized(
    lines: &[WindowLine],
    base: Option<&Path>,
    authorize: Option<&dyn Fn(&Path) -> bool>,
) -> Vec<RecordMedia> {
    let mut files = Files::new(base);
    files.authorize = authorize;
    let mut out = Vec::new();
    for line in lines {
        let text = &line.text;
        if !(text.contains("input_image")
            || text.contains("image_generation_end")
            || text.contains("\"images\"")
            || text.contains("local_images")
            || (text.contains("UserMessage") && text.contains("mage")))
        {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        let items = codex_record(&record, &mut files);
        if !items.is_empty() {
            let echo = record.get("type").and_then(Value::as_str) == Some("response_item")
                && record
                    .get("payload")
                    .and_then(|p| p.get("type"))
                    .and_then(Value::as_str)
                    == Some("message");
            out.push(RecordMedia {
                offset: line.offset,
                len: text.len() as u64,
                ts: record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                items,
                echo,
            });
        }
    }
    out
}

fn codex_record(record: &Value, files: &mut Files) -> Vec<MediaItem> {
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
        // A user turn's own message, which is the shape the model received: `input_image` parts
        // carrying data URLs, beside the `input_text`. Captured from a real `codex exec` run with
        // `-i`; the `local_image` in the `UserMessage` item below is its twin.
        (Some("response_item"), Some("message")) => {
            if payload.get("role").and_then(Value::as_str) != Some("user") {
                return Vec::new();
            }
            payload
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("input_image"))
                .map(|part| {
                    data_url_item(
                        MediaRole::User,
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
                (None, Some(path)) => files.read(path),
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
            let local = payload
                .get("local_images")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|path| local_image_item(path, files))
                .collect::<Vec<_>>();
            urls.chain(local).collect()
        }
        // Current Codex: the human turn is an item (see `codex_tail::normalize`'s
        // `item_completed`), and its attachments are the `UserInput` variants in `content` beside the
        // text — `{type:"image", image_url | url}` and `{type:"localImage" | "local_image", path}`.
        (Some("event_msg"), Some("item_completed")) => {
            let Some(item) = payload
                .get("item")
                .filter(|i| i.get("type").and_then(Value::as_str) == Some("UserMessage"))
            else {
                return Vec::new();
            };
            item.get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|part| match part.get("type").and_then(Value::as_str) {
                    Some("image") => Some(data_url_item(
                        MediaRole::User,
                        part.get("image_url")
                            .or_else(|| part.get("url"))
                            .and_then(Value::as_str),
                    )),
                    Some("localImage" | "local_image") => part
                        .get("path")
                        .and_then(Value::as_str)
                        .map(|path| local_image_item(path, files)),
                    _ => None,
                })
                .collect()
        }
        _ => Vec::new(),
    }
}

fn local_image_item(path: &str, files: &mut Files) -> MediaItem {
    MediaItem {
        role: MediaRole::User,
        media_type: media_type_of_path(path)
            .unwrap_or("application/octet-stream")
            .to_owned(),
        name: Some(base_name(path)),
        content: files.read(path),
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
    /// Decoded whatever its size: the bytes are already in the transcript, so this costs no more
    /// than the input, and an image over [`MEDIA_ITEM_MAX_BYTES`] still needs its address to be
    /// swapped out and recorded as `too-large` rather than left in the history.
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
            content: decode_unbounded(&data),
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

fn decode_base64(data: &str) -> Result<Arc<Blob>, MissingReason> {
    // Checked before decoding: base64 is 4/3 of what it encodes.
    if data.len() / 4 * 3 > MEDIA_ITEM_MAX_BYTES {
        return Err(MissingReason::TooLarge);
    }
    decode_unbounded(data).and_then(|blob| sized(blob.bytes))
}

/// Decode base64 with no ceiling of its own — for bytes already in the transcript, whose size the
/// input bounds.
fn decode_unbounded(data: &str) -> Result<Blob, MissingReason> {
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map(Blob::new)
        .map_err(|_| MissingReason::Malformed)
}

fn sized(bytes: Vec<u8>) -> Result<Arc<Blob>, MissingReason> {
    if bytes.len() > MEDIA_ITEM_MAX_BYTES {
        Err(MissingReason::TooLarge)
    } else {
        Ok(Arc::new(Blob::new(bytes)))
    }
}

/// Total bytes read **from disk** for one projection. Media that arrives in the transcript is
/// bounded by the transcript; a path is not — a rollout can name the same large file a thousand
/// times, or a thousand files — so the reads are bounded here, before any budget sees them.
pub const MEDIA_FILE_READ_MAX_BYTES: u64 = 32 * 1024 * 1024;

/// The images a record names by path, read into the archive at seal time.
///
/// # Only an image, and only one that is really there
///
/// The path is whatever the record says, and sealing it puts the file's bytes into an archive other
/// people may be granted: a `local_images` entry naming `~/.ssh/id_ed25519` must not become an
/// attachment. So, in order:
///
/// - a path whose **extension** is not an image type is refused unopened (`Remote`, as for any
///   reference this does not fetch);
/// - a **symbolic link** is refused, so `leak.png -> ~/.ssh/id_ed25519` is not followed;
/// - anything that is not a **regular file** is refused — a FIFO would block the seal;
/// - and the bytes must **begin with that image type's signature**, which is what refuses a hard
///   link named `leak.png` to a key file: a link is a regular file, and only the content can say
///   it is not an image.
///
/// # Read once
///
/// Each resolved path is read at most once, and every mention of it shares the bytes.
struct Files<'a> {
    base: Option<&'a Path>,
    authorize: Option<&'a dyn Fn(&Path) -> bool>,
    seen: HashMap<PathBuf, Result<Arc<Blob>, MissingReason>>,
    spent: u64,
}

impl<'a> Files<'a> {
    fn new(base: Option<&'a Path>) -> Self {
        Self {
            base,
            authorize: None,
            seen: HashMap::new(),
            spent: 0,
        }
    }

    fn read(&mut self, path: &str) -> Result<Arc<Blob>, MissingReason> {
        let Some(media_type) = media_type_of_path(path) else {
            return Err(MissingReason::Remote);
        };
        let raw = Path::new(path);
        let resolved = match (raw.is_absolute(), self.base) {
            (false, Some(base)) => base.join(raw),
            _ => raw.to_path_buf(),
        };
        if let Some(done) = self.seen.get(&resolved) {
            return done.clone();
        }
        let result = if self
            .authorize
            .is_some_and(|authorize| !authorize(&resolved))
        {
            Err(MissingReason::Unreadable)
        } else {
            self.read_new(&resolved, media_type)
        };
        self.seen.insert(resolved, result.clone());
        result
    }

    fn read_new(&mut self, path: &Path, media_type: &str) -> Result<Arc<Blob>, MissingReason> {
        let meta = std::fs::symlink_metadata(path).map_err(|_| MissingReason::Unreadable)?;
        if !meta.file_type().is_file() {
            return Err(MissingReason::Unreadable);
        }
        let file = std::fs::File::open(path).map_err(|_| MissingReason::Unreadable)?;
        let meta = file.metadata().map_err(|_| MissingReason::Unreadable)?;
        if !meta.is_file() {
            return Err(MissingReason::Unreadable);
        }
        let size = meta.len();
        if size > MEDIA_ITEM_MAX_BYTES as u64 {
            return Err(MissingReason::TooLarge);
        }
        if self.spent + size > MEDIA_FILE_READ_MAX_BYTES {
            return Err(MissingReason::OverBudget);
        }
        self.read_bytes(file, media_type)
    }

    fn read_bytes(
        &mut self,
        reader: impl std::io::Read,
        media_type: &str,
    ) -> Result<Arc<Blob>, MissingReason> {
        let remaining = MEDIA_FILE_READ_MAX_BYTES.saturating_sub(self.spent);
        let limit = remaining.min(MEDIA_ITEM_MAX_BYTES as u64);
        let mut bytes = Vec::new();
        let read = reader.take(limit + 1).read_to_end(&mut bytes);
        self.spent += bytes.len() as u64;
        read.map_err(|_| MissingReason::Unreadable)?;
        if bytes.len() as u64 > limit {
            return Err(if remaining < MEDIA_ITEM_MAX_BYTES as u64 {
                MissingReason::OverBudget
            } else {
                MissingReason::TooLarge
            });
        }
        if !has_image_signature(&bytes, media_type) {
            return Err(MissingReason::Malformed);
        }
        sized(bytes)
    }
}

/// Whether `bytes` open with the signature of `media_type`. SVG is text with no signature, so a
/// path naming one is not read at all (`media_type_of_path` maps no `svg` for that reason).
fn has_image_signature(bytes: &[u8], media_type: &str) -> bool {
    match media_type {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/bmp" => bytes.starts_with(b"BM"),
        "image/avif" => bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && &bytes[8..12] == b"avif",
        _ => false,
    }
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

    /// A path a record names is sealed into an archive other people may read, so only an image is
    /// read: a key file named in `local_images` is refused unopened, and so is a directory that
    /// happens to end in `.png`.
    #[test]
    fn a_path_that_is_not_an_image_is_never_read_into_the_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secret = dir.path().join("id_ed25519");
        std::fs::write(&secret, b"-----BEGIN OPENSSH PRIVATE KEY-----").expect("file");
        std::fs::create_dir(dir.path().join("trap.png")).expect("dir");
        let records = [
            json!({ "type": "event_msg", "payload": { "type": "user_message", "message": "see",
                "local_images": [secret.to_string_lossy(), "trap.png"] } }),
            json!({ "type": "event_msg", "payload": { "type": "image_generation_end", "call_id": "g1",
                "saved_path": secret.to_string_lossy() } }),
        ];
        let media = codex(&lines(&records), Some(dir.path()));
        let items: Vec<&MediaItem> = media.iter().flat_map(|r| &r.items).collect();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].content, Err(MissingReason::Remote), "the key file");
        assert_eq!(
            items[1].content,
            Err(MissingReason::Unreadable),
            "the directory"
        );
        assert_eq!(
            items[2].content,
            Err(MissingReason::Remote),
            "a generation naming the key"
        );
    }

    #[test]
    fn recovery_authorizes_resolved_local_media_before_reading_and_keeps_inline_media() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("allowed.png");
        std::fs::write(&path, PNG).expect("image");
        let records = [json!({"type":"event_msg","payload":{"type":"user_message",
            "message":"look", "local_images":["allowed.png"],
            "images":[format!("data:image/png;base64,{}", b64(PNG))]}})];
        let visited = std::cell::RefCell::new(Vec::new());
        let deny = |candidate: &Path| {
            visited.borrow_mut().push(candidate.to_owned());
            false
        };
        let denied = codex_authorized(&lines(&records), Some(dir.path()), Some(&deny));
        assert_eq!(*visited.borrow(), vec![path.clone()]);
        let items = &denied[0].items;
        assert_eq!(
            items.iter().filter(|item| item.content.is_ok()).count(),
            1,
            "inline bytes need no local read"
        );
        assert_eq!(
            items
                .iter()
                .filter(|item| item.content == Err(MissingReason::Unreadable))
                .count(),
            1
        );
        let allowed = codex_authorized(
            &lines(&records),
            Some(dir.path()),
            Some(&|candidate| candidate == path),
        );
        assert!(allowed[0]
            .items
            .iter()
            .all(|item| item.content.as_ref().is_ok_and(|blob| blob.bytes == PNG)));
        let remove_before_read = |candidate: &Path| {
            std::fs::remove_file(candidate).expect("remove before IO");
            true
        };
        let removed = codex_authorized(
            &lines(&records),
            Some(dir.path()),
            Some(&remove_before_read),
        );
        assert_eq!(
            removed[0]
                .items
                .iter()
                .filter(|item| item.content == Err(MissingReason::Unreadable))
                .count(),
            1,
            "authorization runs before any file bytes are read"
        );
    }

    /// A link is not followed into the archive: a symlink named `.png` is refused, and a hard link —
    /// a regular file, indistinguishable by its metadata — is refused by its content.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_secret_is_not_read_into_the_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secret = dir.path().join("id_ed25519");
        std::fs::write(&secret, b"-----BEGIN OPENSSH PRIVATE KEY-----").expect("file");
        std::os::unix::fs::symlink(&secret, dir.path().join("soft.png")).expect("symlink");
        std::fs::hard_link(&secret, dir.path().join("hard.png")).expect("hard link");
        std::fs::write(dir.path().join("real.png"), PNG).expect("png");
        let records = [
            json!({ "type": "event_msg", "payload": { "type": "user_message",
            "message": "see", "local_images": ["soft.png", "hard.png", "real.png"] } }),
        ];
        let media = codex(&lines(&records), Some(dir.path()));
        let items = &media[0].items;
        assert_eq!(
            items[0].content,
            Err(MissingReason::Unreadable),
            "the symlink"
        );
        assert_eq!(
            items[1].content,
            Err(MissingReason::Malformed),
            "the hard link"
        );
        assert_eq!(
            items[2].content.as_ref().expect("bytes").bytes,
            PNG,
            "a real image still is"
        );
    }

    /// A rollout that names one file over and over reads it once and shares it; one that names more
    /// than the read budget stops reading, and says so.
    #[test]
    fn files_are_read_once_and_within_a_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.png"), PNG).expect("png");
        let records = [
            json!({ "type": "event_msg", "payload": { "type": "user_message",
            "message": "see", "local_images": ["a.png", "a.png", "a.png"] } }),
        ];
        let media = codex(&lines(&records), Some(dir.path()));
        let items = &media[0].items;
        let first = items[0].content.as_ref().expect("bytes");
        assert!(items[1..]
            .iter()
            .all(|item| Arc::ptr_eq(first, item.content.as_ref().expect("bytes"))));

        let mut files = Files::new(Some(dir.path()));
        files.spent = MEDIA_FILE_READ_MAX_BYTES;
        assert_eq!(files.read("a.png"), Err(MissingReason::OverBudget));
    }

    #[test]
    fn growing_media_is_bounded_by_actual_bytes_and_the_remaining_total() {
        let mut files = Files::new(None);
        let mut input = std::io::Cursor::new(vec![0; MEDIA_ITEM_MAX_BYTES + 1024]);
        assert_eq!(
            files.read_bytes(&mut input, "image/png"),
            Err(MissingReason::TooLarge)
        );
        assert_eq!(input.position(), MEDIA_ITEM_MAX_BYTES as u64 + 1);
        assert_eq!(files.spent, MEDIA_ITEM_MAX_BYTES as u64 + 1);

        files.spent = MEDIA_FILE_READ_MAX_BYTES - 4;
        let mut input = std::io::Cursor::new(PNG);
        assert_eq!(
            files.read_bytes(&mut input, "image/png"),
            Err(MissingReason::OverBudget)
        );
        assert_eq!(input.position(), 5);
        assert_eq!(files.spent, MEDIA_FILE_READ_MAX_BYTES + 1);
    }

    /// Media in an `isMeta` record — content Claude Code injected under the user role — is not the
    /// person's, and is not collected.
    #[test]
    fn injected_claude_media_is_not_the_persons() {
        let image = json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64(PNG) } });
        let records = [
            json!({ "type": "user", "uuid": "m1", "parentUuid": null, "isMeta": true,
            "message": { "role": "user", "content": [image, { "type": "text", "text": "skill body" }] } }),
        ];
        assert!(claude(&lines(&records)).is_empty());
    }

    /// Current Codex carries the human turn as a `UserMessage` item; its images are the `UserInput`
    /// variants beside the text.
    #[test]
    fn a_current_codex_user_message_items_images_are_found() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("b.png"), PNG).expect("png");
        let records = [
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": {
            "type": "UserMessage", "content": [
                { "type": "text", "text": "look" },
                { "type": "image", "image_url": format!("data:image/png;base64,{}", b64(PNG)) },
                { "type": "localImage", "path": "b.png" } ] } } }),
        ];
        let media = codex(&lines(&records), Some(dir.path()));
        let items = &media[0].items;
        assert_eq!(items.len(), 2);
        assert!(items
            .iter()
            .all(|item| item.role == MediaRole::User && item.content.is_ok()));
    }

    /// **The real shapes**, from a `codex exec … -i swatch.png` run on 2026-10-17 (Codex
    /// 0.160.1). One turn writes the image **twice**: an `input_image` part in the user
    /// `response_item` the model received, and a `local_image` in the `UserMessage` item that
    /// carries the turn — so both arms must find it, and a caller must not be surprised to see two.
    #[test]
    fn the_codex_image_shapes_a_real_run_writes_are_all_found() {
        let dir = tempfile::tempdir().expect("tempdir");
        // The run's image path is absolute; point it at this test's copy, so the test does not
        // depend on the probe's file still being in `/tmp`. JSON-escaped, since it lands inside a
        // JSON string: a Windows path's backslashes are otherwise invalid escapes (#1414).
        let swatch =
            serde_json::to_string(&dir.path().join("swatch.png").to_string_lossy()).expect("json");
        let file = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/atif/codex-user-image.jsonl"
        ))
        .expect("fixture")
        .replace(
            "/tmp/codex-img-probe/swatch.png",
            &swatch[1..swatch.len() - 1],
        );
        // The file on disk is the image the run attached, which the echo carries as a data URL.
        let encoded = file
            .split("data:image/png;base64,")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .expect("a data URL");
        let png = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("base64");
        std::fs::write(dir.path().join("swatch.png"), &png).expect("png");
        let media = codex(
            &lines(
                &file
                    .lines()
                    .map(|l| serde_json::from_str::<Value>(l).expect("fixture line"))
                    .collect::<Vec<_>>(),
            ),
            Some(dir.path()),
        );
        let items: Vec<&MediaItem> = media.iter().flat_map(|r| &r.items).collect();
        assert_eq!(
            items.len(),
            2,
            "the turn's message and its item each carry the image"
        );
        assert!(items.iter().all(|item| item.role == MediaRole::User));
        // Both resolve to the same bytes: the data URL directly, the `local_image` from disk.
        let decoded: Vec<Vec<u8>> = items
            .iter()
            .map(|item| {
                item.content
                    .as_ref()
                    .expect("the fixture's image is on disk")
                    .bytes
                    .clone()
            })
            .collect();
        assert_eq!(decoded, vec![png.clone(), png]);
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
