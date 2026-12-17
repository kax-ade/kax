//! Native Rust bridge between the Kax Native Shell (`nsh`) UI, the local
//! `kaxd` daemon, and remote multi-machine relays.
//!
//! Links Kax's Rust crates directly in-process:
//! - `kax-protocol` & `kax-transport`: local loopback daemon WS + `CDR1` binary frames
//! - `kax-forwarder` & `kaxd`: E2E-encrypted multi-machine relay pool (`MultiMachineTransport`,
//!   `RelayTransportClient`, `FileMachineKeyPins`, `RelayRest`, OS-vault accounts)
//! - `LocalGit`: porcelain `-z` git status & unified diffs for `nsh/base` `<DiffView>`.

mod diff_syntax;
mod git;
mod pr_evidence;
mod upload;
mod assistance;
mod branch;
mod environment;
mod draft;
mod machine_name;
mod machine_node;
mod provider_control;
mod computer_use;
mod diagnostics;
#[path = "../../../../packages/client/src-tauri/src/exec.rs"]
mod desktop_exec;
mod sandbox;
mod engine;
mod enrol;
mod avatar;
mod feedback;
mod plugins;
mod relay;
mod tool_batch;
mod themes;

/// Identity and command type come from this connection, never the editable answer.
fn question_answer(
    session_id: String,
    request_id: String,
    user_id: String,
    payload: &str,
) -> Result<kax_protocol::generated::QuestionAnswer, String> {
    use kax_protocol::generated::{QuestionAnswer, QuestionAnswerAnswersItem, QuestionAnswerOutcome};
    #[derive(Deserialize)]
    struct Reply {
        outcome: QuestionAnswerOutcome,
        answers: Vec<QuestionAnswerAnswersItem>,
        notes: Option<String>,
    }
    let reply: Reply = serde_json::from_str(payload).map_err(|err| err.to_string())?;
    Ok(QuestionAnswer {
        session_id,
        request_id,
        user_id,
        r#type: QuestionAnswer::TYPE.to_owned(),
        outcome: reply.outcome,
        answers: reply.answers,
        notes: reply.notes,
    })
}

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kax_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, DaemonInfoCmd, FsListDirCmd,
    FsListDirResult, FsReadFileCmd, FsReadFileResult, FsWriteFileResult,
    MachineModelsReadCmd, MachinePluginsReadCmd, PermissionDecision, PermissionDecisionDecision,
    PermissionDecisionScope, PermissionMode, ProjectListCmd, SessionAttach, SessionInput,
    SessionInterrupt, SessionList, SessionRename, SessionSetDone, SessionSetModel,
    SessionSetPermissionMode,
    ShellAttach, ShellClose, ShellInfo, ShellInput, ShellOpen, ShellPtyTarget, ShellResize,
    SessionHistoryCmd, VcsRemoteCmd,
    VcsDiffCmd, VcsDiffResult, VcsStatusRequest, VcsStatusResult, VcsSummaryCmd, Vendor,
};
use kax_transport::{
    base64_decode, base64_encode, BinaryFrameMessage, LoopbackCredentials, Subscription,
    TransportClient, TransportClientOptions, PROTOCOL_VERSION,
};
use nsh_core::element::{spawn, Callback, Instance, Spawned};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};

pub use git::LocalGit;
pub use plugins::NativePlugins;
mod video;
mod dropped;
pub use video::VideoPreview;
pub use relay::{RelayAccounts, RelayFleetClient};

const DEFAULT_DAEMON_PORT: u16 = 7878;
const CONNECT_TIMEOUT_MS: u64 = 5_000;
pub(crate) const REQUEST_TIMEOUT_SECS: u64 = 15;
pub(crate) const FS_READ_CHUNK: &str = "fs.readFile.chunk";
pub(crate) const FS_WRITE_CHUNK: &str = "fs.writeFile.chunk";
pub(crate) const SHELL_OUTPUT_TYPE: &str = "shell.output";
pub(crate) const SHELL_SNAPSHOT_TYPE: &str = "shell.snapshot";
pub(crate) const WRITE_CHUNK_BYTES: usize = 256 * 1024;

/// Registers the `kax-native` nshm exports for `App.tsx`.
#[native_module("kax-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<LocalDaemon>()
        .module::<LocalGit>()
        .module::<NativePlugins>()
        .module::<RelayAccounts>()
        .class::<KaxClient>()
        .class::<VideoPreview>()
        .class::<RelayFleetClient>();
}

#[derive(Clone, Debug, Deserialize)]
struct DaemonLockFile {
    pub pid: u32,
    pub port: u16,
    pub nonce: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    pub token: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LockSummary {
    found: bool,
    state_dir: String,
    lock_path: String,
    port: u16,
    pid: Option<u32>,
    started_at: Option<String>,
    has_token: bool,
    error: Option<String>,
}

pub(crate) fn resolve_state_dir(override_dir: Option<&str>) -> PathBuf {
    if let Some(dir) = override_dir {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(env_dir) = std::env::var("KAX_CONFIG_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir().join(".kax")
}

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(p) = std::env::var("USERPROFILE") {
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            return PathBuf::from(format!("{drive}{path}"));
        }
    }
    if let Ok(p) = std::env::var("HOME") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    PathBuf::from(".")
}

fn read_lock_file(state_dir: &Path) -> Result<DaemonLockFile, String> {
    let lock_path = state_dir.join("daemon.lock");
    let raw = std::fs::read_to_string(&lock_path)
        .map_err(|err| format!("failed to read {}: {err}", lock_path.display()))?;
    serde_json::from_str::<DaemonLockFile>(&raw)
        .map_err(|err| format!("invalid {}: {err}", lock_path.display()))
}

fn local_address(port: u16, address: Option<&str>) -> Result<String, String> {
    if port == 0 {
        return Err("The local daemon has not published its port.".into());
    }
    let Some(url) = address.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(format!("ws://127.0.0.1:{port}"));
    };
    if kax_transport::loopback_port(url) != Some(port) {
        return Err(format!("Use ws://127.0.0.1:{port} for this machine's daemon."));
    }
    Ok(url.to_owned())
}

#[test]
fn daemon_address_must_match_the_local_lock_before_dialling() {
    for url in ["ws://127.0.0.1:7878", "ws://localhost:7980", "ws://[::1]:7980", "ws://relay.example:7980"] {
        assert!(local_address(7980, Some(url)).is_err());
    }
    assert!(local_address(0, None).is_err());
    assert_eq!(local_address(7980, Some(" ")).unwrap(), "ws://127.0.0.1:7980");
    let url = "ws://127.0.0.1:7980/";
    assert_eq!(local_address(7980, Some(url)).unwrap(), url);
}

/// Local daemon discovery and editor helper utilities.
#[module]
pub struct LocalDaemon;

#[module]
impl LocalDaemon {
    /// Highlight visible diff lines as one unit, retaining their individual layout.
    pub async fn diff_syntax(language: String, lines: Vec<String>) -> Option<String> {
        // Opening a many-file review should not monopolize the blocking pool.
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let permit = SLOTS.acquire().await.ok()?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            diff_syntax::highlight(&language, &lines)
        })
        .await
        .ok()
        .flatten()
    }

    /// Read a local file dropped into the composer, independently of its chat machine.
    pub async fn dropped_attachment(uri: String) -> Result<String, String> {
        tokio::task::spawn_blocking(move || dropped::read(&uri))
            .await
            .map_err(|_| "Could not read dropped file.".to_string())?
    }

    /// Theme contributions belong to this desktop build, not the current machine.
    pub fn bundled_themes() -> String {
        #[cfg(bundled_zero_theme)]
        return concat!("[", include_str!("../../../../plugins/zero-theme/manifest.json"), "]").into();
        #[cfg(not(bundled_zero_theme))]
        return "[]".into();
    }

    /// Read local GUI theme documents for this window, independently of relay access.
    pub async fn user_themes() -> Result<String, String> {
        tokio::task::spawn_blocking(move || themes::list(&resolve_state_dir(None)))
            .await
            .map_err(|_| "Theme read failed.".to_string())?
    }

    /// Export the active palette as a GUI configuration document.
    pub async fn export_theme(body: String) -> Result<(), String> {
        tokio::task::spawn_blocking(move || themes::export(&resolve_state_dir(None), &body))
            .await
            .map_err(|_| "Theme export failed.".to_string())?
    }

    /// Only the local CLI may inspect or manage this machine's engine.
    pub async fn engine(action: String, receipt: Option<String>) -> Result<String, String> {
        tokio::task::spawn_blocking(move || engine::run(&action, receipt.as_deref()))
            .await.map_err(|_| "Engine helper failed.".to_string())?
    }
    /// Inspect or manage the local Windows agent sandbox and read setup diagnostics.
    pub async fn sandbox(action: String) -> Result<String, String> {
        tokio::task::spawn_blocking(move || sandbox::run(&action))
            .await.map_err(|_| "Sandbox helper failed.".to_string())?
    }
    /// Release history bundled with this client, available offline.
    pub async fn changelog() -> String {
        include_str!("../../../../CHANGELOG.md").to_owned()
    }

    /// Third-party licences bundled with this client.
    pub async fn third_party_notices() -> String {
        concat!(
            include_str!("../../../../THIRD_PARTY_NOTICES"),
            "\n\n",
            include_str!("../../../src/assets/fonts/OFL.txt")
        )
        .to_owned()
    }

    /// Build-time official relay, independent of the selected account.
    pub fn official_relay() -> String {
        option_env!("KAX_OFFICIAL_RELAY_URL").unwrap_or_default().to_owned()
    }

    /// Home path for redaction, independent of log access or a custom state directory.
    pub fn redaction_home() -> String {
        home_dir().to_string_lossy().into_owned()
    }

    /// Return metadata-free PNG pixels for the user-selected screenshot.
    pub async fn feedback_screenshot() -> Result<Option<String>, String> {
        let Some(file) = rfd::AsyncFileDialog::new()
            .add_filter("Screenshot", &["png","jpg","jpeg","webp"])
            .pick_file().await else { return Ok(None) };
        let path = file.path().to_owned();
        tokio::task::spawn_blocking(move || feedback::prepare(&path))
            .await.map_err(|_| "Could not prepare screenshot".to_string())?.map(Some)
    }

    /// Save the reviewed report locally. False means the user cancelled.
    pub async fn save_feedback(report: String) -> Result<bool, String> {
        let Some(file) = rfd::AsyncFileDialog::new()
            .set_file_name("kax-feedback.json")
            .add_filter("JSON", &["json"])
            .save_file().await else { return Ok(false) };
        file.write(report.as_bytes()).await.map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Read only the default local daemon's recent log for the diagnostics preview.
    pub async fn diagnostics_snapshot() -> Result<String, String> {
        tokio::task::spawn_blocking(diagnostics::snapshot)
            .await
            .map_err(|_| "Could not read diagnostics".to_string())?
    }

    /// Encode one composited GIF frame for a native Image without blocking the UI.
    pub async fn gif_frame(width: u32, height: u32, pixels: Vec<u8>) -> Result<Vec<u8>, String> {
        tokio::task::spawn_blocking(move || encode_frame(width, height, &pixels))
            .await.map_err(|_| "Frame encoding failed".to_owned())?
    }

    /// Decode and seal the displayed pixels for chat evidence review.
    pub async fn image_evidence(payload: String) -> Result<String, String> {
        tokio::task::spawn_blocking(move || feedback::image_evidence(&payload))
            .await.map_err(|_| "Image preparation failed".to_owned())?
    }

    /// Export retained bytes only to a file chosen in the local Save As dialog.
    pub async fn save_chat_attachment(name: String, payload: String) -> Result<(), String> {
        let bytes = chat_attachment_bytes(&payload)?;
        let suggested = sanitize_attachment_name(&name);
        if let Some(file) = rfd::AsyncFileDialog::new()
            .set_file_name(suggested)
            .save_file()
            .await
        {
            file.write(&bytes).await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Save a displayed chat image at a user-selected local destination.
    pub async fn save_chat_image(mime: String, payload: String) -> Result<(), String> {
        let ext = match mime.as_str() {
            "image/jpeg" => "jpg",
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            "image/avif" => "avif",
            "image/bmp" => "bmp",
            "image/svg+xml" => "svg",
            _ => return Err("Unsupported image type".into()),
        };
        let bytes = base64_decode(&payload)
            .filter(|data| !data.is_empty() && data.len() <= MAX_CHAT_IMAGE)
            .ok_or("Invalid image data")?;
        if let Some(file) = rfd::AsyncFileDialog::new()
            .set_file_name(format!("image.{ext}"))
            .add_filter("Image", &[ext])
            .save_file()
            .await
        {
            file.write(&bytes).await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Choose a local executable without launching it.
    pub async fn browse_executable() -> Option<String> {
        let file = rfd::AsyncFileDialog::new().pick_file().await?;
        file.path().to_str().map(str::to_owned)
    }

    /// Browse for a local project directory. Cancelling keeps the current input.
    pub async fn browse_folder() -> Option<String> {
        let folder = rfd::AsyncFileDialog::new().pick_folder().await?;
        Some(folder.path().to_string_lossy().into_owned())
    }

    /// Check whether adjacent native rows already display a stored helper's entire result.
    pub fn repeated_helper(rows: String) -> bool {
        tool_batch::repeated_helper(&rows).is_some()
    }

    /// Interpret only recorded evidence; never run commands from chat history.
    pub fn pr_evidence(history: String) -> String {
        pr_evidence::evidence(&history)
    }

    /// Match a code-mode batch to its emitted results without running transcript code.
    pub fn batch_results(output: String, count: u32, ordered: bool) -> String {
        tool_batch::decode(&output, count as usize, ordered)
            .and_then(|rows| serde_json::to_string(&rows).ok())
            .unwrap_or_else(|| "[]".into())
    }

    /// Returns the resolved local Kax state directory (`KAX_CONFIG_DIR` or `~/.kax`).
    pub fn default_state_dir() -> String {
        resolve_state_dir(None).to_string_lossy().into_owned()
    }

    /// Reads `<stateDir>/daemon.lock` metadata as JSON without exposing the loopback token.
    pub fn read_lock_summary(state_dir: Option<String>) -> String {
        let dir = resolve_state_dir(state_dir.as_deref());
        let lock_path = dir.join("daemon.lock");
        let summary = match read_lock_file(&dir) {
            Ok(lock) => LockSummary {
                found: true,
                state_dir: dir.to_string_lossy().into_owned(),
                lock_path: lock_path.to_string_lossy().into_owned(),
                port: if lock.port > 0 {
                    lock.port
                } else {
                    DEFAULT_DAEMON_PORT
                },
                pid: Some(lock.pid),
                started_at: Some(lock.started_at),
                has_token: !lock.token.is_empty(),
                error: None,
            },
            Err(err) => LockSummary {
                found: false,
                state_dir: dir.to_string_lossy().into_owned(),
                lock_path: lock_path.to_string_lossy().into_owned(),
                port: DEFAULT_DAEMON_PORT,
                pid: None,
                started_at: None,
                has_token: false,
                error: Some(err),
            },
        };
        serde_json::to_string(&summary).unwrap_or_else(|_| "{}".to_owned())
    }

    /// Detects an `nsh/base` `<Editor>` / `<DiffView>` language name from a file path.
    pub fn detect_language(path: String) -> String {
        detect_language_for_path(&path).to_owned()
    }

    /// Stages a picked attachment's raw bytes (base64-encoded) into a unique file under
    /// `<targetDir>/.kax/attachments` (or the OS temp attachments directory if `targetDir`
    /// is absent) and returns its absolute path. Preserves binary payloads and avoids
    /// duplicate-basename collisions, matching Tauri's `createStagingAttachmentAdapter`.
    pub fn stage_attachment(
        target_dir: Option<String>,
        file_name: String,
        base64_bytes: String,
    ) -> Result<String, String> {
        stage_attachment_bytes(target_dir.as_deref(), &file_name, &base64_bytes)
    }
}

fn encode_frame(width: u32, height: u32, pixels: &[u8]) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::{ExtendedColorType, ImageEncoder};
    let area = u64::from(width) * u64::from(height);
    if area == 0 || area > 2560 * 1600 || pixels.len() != area as usize * 4 {
        return Err("Invalid GIF frame dimensions".into());
    }
    let mut output = Vec::new();
    PngEncoder::new_with_quality(&mut output, CompressionType::Fast, FilterType::NoFilter)
        .write_image(pixels, width, height, ExtendedColorType::Rgba8)
        .map_err(|error| error.to_string())?;
    Ok(output)
}

#[test]
fn gif_frame_preserves_transparency_and_refuses_invalid_dimensions() {
    let pixels = [255, 90, 10, 255, 80, 50, 20, 0];
    let png = encode_frame(2, 1, &pixels).unwrap();
    assert_eq!(image::load_from_memory(&png).unwrap().into_rgba8().as_raw(), &pixels);
    assert!(encode_frame(2, 2, &pixels).is_err());
    assert!(encode_frame(u32::MAX, u32::MAX, &pixels).is_err());
}

fn chat_attachment_bytes(payload: &str) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_CHAT_IMAGE.div_ceil(3) * 4 {
        return Err("Attachment too large".into());
    }
    let bytes = base64_decode(payload).ok_or("Invalid attachment data")?;
    if bytes.len() > MAX_CHAT_IMAGE {
        return Err("Attachment too large".into());
    }
    Ok(bytes)
}

fn sanitize_attachment_name(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".to_owned()
    } else {
        cleaned
    }
}

fn stage_attachment_bytes(
    target_dir: Option<&str>,
    file_name: &str,
    base64_bytes: &str,
) -> Result<String, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    let bytes = base64_decode(base64_bytes)
        .ok_or_else(|| "invalid attachment base64 payload".to_owned())?;

    let base_dir = target_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(s).join(".kax").join("attachments"))
        .unwrap_or_else(|| std::env::temp_dir().join("kax-attachments"));

    let attach_dir = match std::fs::create_dir_all(&base_dir) {
        Ok(()) => base_dir,
        Err(_) => {
            let fallback = std::env::temp_dir().join("kax-attachments");
            std::fs::create_dir_all(&fallback)
                .map_err(|err| format!("failed to create attachment staging directory: {err}"))?;
            fallback
        }
    };

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let safe_name = sanitize_attachment_name(file_name);
    let dest = attach_dir.join(format!("{millis}-{seq}-{safe_name}"));

    std::fs::write(&dest, &bytes)
        .map_err(|err| format!("failed to write staged attachment {}: {err}", dest.display()))?;

    let canonical = std::fs::canonicalize(&dest).unwrap_or(dest);
    Ok(normalize_windows_verbatim_path(&canonical.to_string_lossy()))
}

fn normalize_windows_verbatim_path(rendered: &str) -> String {
    if let Some(unc) = rendered.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(unc_lower) = rendered.strip_prefix(r"\\?\unc\") {
        format!(r"\\{unc_lower}")
    } else if let Some(local) = rendered.strip_prefix(r"\\?\") {
        local.to_owned()
    } else {
        rendered.to_owned()
    }
}

pub(crate) fn detect_language_for_path(path: &str) -> &'static str {
    let p = Path::new(path);
    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
        match name {
            "Dockerfile" => return "dockerfile",
            "Makefile" => return "makefile",
            "Cargo.toml" | "Cargo.lock" => return "toml",
            _ => {}
        }
    }
    match p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("rs") => "rust",
        Some("ts") => "typescript",
        Some("tsx") => "tsx",
        Some("js" | "mjs" | "cjs") => "javascript",
        Some("jsx") => "jsx",
        Some("go") => "go",
        Some("py") => "python",
        Some("json") => "json",
        Some("toml") => "toml",
        Some("yaml" | "yml") => "yaml",
        Some("md" | "markdown") => "markdown",
        Some("sh" | "bash" | "zsh") => "bash",
        Some("ps1") => "powershell",
        Some("html" | "htm") => "html",
        Some("css") => "css",
        Some("sql") => "sql",
        Some("c" | "h") => "c",
        Some("cc" | "cpp" | "cxx" | "hpp") => "cpp",
        _ => "plaintext",
    }
}

#[derive(Default)]
pub(crate) struct PendingRead {
    pub machine_id: String,
    pub image: bool,
    pub video: bool,
    pub received: usize,
    pub chunks: BTreeMap<i64, Vec<u8>>,
    pub next_fallback_seq: i64,
    pub tx: Option<oneshot::Sender<Result<ReadFileResponse, String>>>,
}

const MAX_CHAT_IMAGE: usize = 16 * 1024 * 1024;
const MAX_CHAT_VIDEO: usize = 64 * 1024 * 1024;

fn chat_video(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(ext.to_ascii_lowercase().as_str(), "m4v" | "mov" | "mp4" | "ogv" | "webm")
    })
}

impl PendingRead {
    fn append(&mut self, seq: Option<i64>, payload: &[u8]) {
        let seq = seq.unwrap_or(self.next_fallback_seq);
        self.next_fallback_seq = seq.saturating_add(1);
        self.received = self.received.saturating_add(payload.len());
        let limit = if self.video { MAX_CHAT_VIDEO } else { MAX_CHAT_IMAGE };
        if self.image && self.received > limit {
            self.chunks.clear();
            if let Some(waiter) = self.tx.take() {
                let _ = waiter.send(Err(if self.video { "video too large" } else { "image too large" }.into()));
            }
            return;
        }
        if self.tx.is_some() {
            self.chunks.insert(seq, payload.to_vec());
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadFileResponse {
    pub path: String,
    pub content: String,
    pub bytes: usize,
    pub is_binary: bool,
    pub language: String,
    pub error: Option<String>,
}

#[derive(Default)]
pub(crate) struct PendingRequests {
    pub list_dir: HashMap<String, oneshot::Sender<FsListDirResult>>,
    pub read_file: HashMap<String, PendingRead>,
    pub mkdir: HashMap<String, oneshot::Sender<kax_protocol::generated::FsMkdirResult>>,
    pub write_file: HashMap<String, oneshot::Sender<FsWriteFileResult>>,
    pub shell_open: HashMap<String, oneshot::Sender<ShellInfo>>,
    pub vcs_status: HashMap<String, oneshot::Sender<VcsStatusResult>>,
    pub vcs_diff: HashMap<String, oneshot::Sender<VcsDiffResult>>,
}

enum BridgeSignal {
    EventJson(String),
    Closed { code: u16, reason: String },
}

struct ActiveConnection {
    hello: ClientHello,
    client: Arc<TransportClient>,
    url: String,
    _event_sub: Subscription,
    _binary_sub: Subscription,
    _close_sub: Subscription,
    _pump_task: Spawned<()>,
}

/// Live connection to a local `kaxd` daemon over `kax-transport`.
#[class]
pub struct KaxClient {
    connection: Option<ActiveConnection>,
    pending: Arc<Mutex<PendingRequests>>,
    on_event_cb: Option<Callback<String>>,
}

impl KaxClient {
    fn active_transport(&self) -> Result<Arc<TransportClient>, String> {
        self.connection
            .as_ref()
            .map(|c| Arc::clone(&c.client))
            .ok_or_else(|| "not connected to local kaxd daemon".to_owned())
    }
}

fn shell_target(terminal_id: String) -> ShellPtyTarget {
    ShellPtyTarget {
        kind: ShellPtyTarget::KIND.to_owned(),
        terminal_id,
    }
}

pub(crate) fn shell_data_event_json(terminal_id: &str, bytes: &[u8], is_snapshot: bool) -> String {
    // ReplyCommandClient owns its own streaming UTF-8 decoder. A binary frame
    // can end halfway through a character, so preserve bytes for that reader.
    if terminal_id.starts_with("reply-") {
        return serde_json::json!({
            "type": if is_snapshot { "shell.snapshot" } else { "shell.output" },
            "terminalId": terminal_id,
            "dataB64": base64_encode(bytes),
        })
        .to_string();
    }
    serde_json::json!({
        "type": "nsh.shell.data",
        "terminalId": terminal_id,
        "data": String::from_utf8_lossy(bytes),
        "isSnapshot": is_snapshot,
    })
    .to_string()
}

#[class]
impl KaxClient {
    /// Creates a disconnected `KaxClient`.
    pub fn new() -> Self {
        Self {
            connection: None,
            pending: Arc::new(Mutex::new(PendingRequests::default())),
            on_event_cb: None,
        }
    }

    /// Registers the callback that receives serialized `DaemonEvent` JSON strings.
    pub fn on_event(&mut self, callback: Callback<String>) {
        self.on_event_cb = Some(callback);
    }

    /// Whether a live connection to `kaxd` is open.
    #[getter]
    pub fn is_connected(&self) -> bool {
        self.connection.is_some()
    }

    /// The active daemon WebSocket URL, or `null` when disconnected.
    #[getter]
    pub fn daemon_url(&self) -> Option<String> {
        self.connection.as_ref().map(|c| c.url.clone())
    }

    /// Connects to the local `kaxd` daemon, authenticates with the loopback
    /// identity proof, and immediately requests `daemon.info`, `project.list`,
    /// `session.list`, and `machine.models.read`.
    pub async fn connect(
        this: Instance<Self>,
        state_dir: Option<String>,
        url_override: Option<String>,
        display_name: Option<String>,
    ) -> Result<String, String> {
        let prev = this.with_mut(|c| c.connection.take());
        if let Some(prev) = prev {
            prev.client.close().await;
        }

        let dir = resolve_state_dir(state_dir.as_deref());
        let lock = read_lock_file(&dir)?;
        let url = local_address(lock.port, url_override.as_deref())?;

        let client = Arc::new(TransportClient::new(
            url.clone(),
            TransportClientOptions {
                connect_timeout_ms: CONNECT_TIMEOUT_MS,
            },
        ));
        client
            .connect()
            .await
            .map_err(|err| format!("connect to {url} failed: {err}"))?;

        let credentials = LoopbackCredentials {
            token: lock.token.clone(),
            boot_nonce: Some(lock.nonce.clone()),
        };

        let mut hello = ClientHello {
            name: display_name.as_deref().map(str::trim).filter(|s| !s.is_empty())
                .unwrap_or("Kax Native Shell").to_owned(),
            protocol_version: Some(PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                kax_protocol::plugin_roster::all_contribution_kinds(),
            ),
            token: None,
            r#type: ClientHello::TYPE.to_owned(),
            user_id: "local-nsh".to_owned(),
        };

        if let Err(err) = kax_transport::present_loopback_token(
            client.as_ref(),
            &url,
            &credentials,
            hello.clone(),
            CONNECT_TIMEOUT_MS,
        )
        .await
        {
            client.close().await;
            return Err(format!("daemon identity/auth failed: {err}"));
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<BridgeSignal>();
        let pending = this.with(|c| Arc::clone(&c.pending));

        let tx_event = tx.clone();
        let pending_event = Arc::clone(&pending);
        let event_sub = client.on_event(Arc::new(move |event: &DaemonEvent| {
            match event {
                DaemonEvent::FsListDirResult(res) => {
                    if let Some(waiter) = pending_event
                        .lock()
                        .expect("pending lock")
                        .list_dir
                        .remove(&res.request_id)
                    {
                        let _ = waiter.send(res.clone());
                    }
                }
                DaemonEvent::FsReadFileResult(res) => {
                    let pending_entry = pending_event
                        .lock()
                        .expect("pending lock")
                        .read_file
                        .remove(&res.request_id);
                    if let Some(entry) = pending_entry {
                        if let Some(waiter) = entry.tx {
                            let response = assemble_read_response(res, entry.chunks, entry.image, entry.video);
                            let _ = waiter.send(Ok(response));
                        }
                    }
                }
                DaemonEvent::FsMkdirResult(res) => {
                    if let Some(waiter) = pending_event.lock().expect("pending lock").mkdir.remove(&res.request_id) {
                        let _ = waiter.send(res.clone());
                    }
                }
                DaemonEvent::FsWriteFileResult(res) => {
                    if let Some(waiter) = pending_event
                        .lock()
                        .expect("pending lock")
                        .write_file
                        .remove(&res.request_id)
                    {
                        let _ = waiter.send(res.clone());
                    }
                }
                DaemonEvent::ShellOpened(opened) => {
                    if let Some(req_id) = &opened.request_id {
                        if let Some(waiter) = pending_event
                            .lock()
                            .expect("pending lock")
                            .shell_open
                            .remove(req_id)
                        {
                            let _ = waiter.send(opened.terminal.clone());
                        }
                    }
                }
                DaemonEvent::ShellOutput(out) => {
                    if let Some(bytes) = base64_decode(&out.data_b64) {
                        let _ = tx_event.send(BridgeSignal::EventJson(shell_data_event_json(
                            &out.terminal_id,
                            &bytes,
                            false,
                        )));
                    }
                    return;
                }
                DaemonEvent::ShellSnapshot(snap) => {
                    if let Some(bytes) = base64_decode(&snap.data_b64) {
                        let _ = tx_event.send(BridgeSignal::EventJson(shell_data_event_json(
                            &snap.terminal_id,
                            &bytes,
                            true,
                        )));
                    }
                    return;
                }
                DaemonEvent::VcsStatusResult(res) => {
                    if let Some(waiter) = pending_event
                        .lock()
                        .expect("pending lock")
                        .vcs_status
                        .remove(&res.request_id)
                    {
                        let _ = waiter.send(res.clone());
                    }
                }
                DaemonEvent::VcsDiffResult(res) => {
                    if let Some(waiter) = pending_event
                        .lock()
                        .expect("pending lock")
                        .vcs_diff
                        .remove(&res.request_id)
                    {
                        let _ = waiter.send(res.clone());
                    }
                }
                _ => {}
            }

            if let Ok(json) = serde_json::to_string(event) {
                let _ = tx_event.send(BridgeSignal::EventJson(json));
            }
        }));

        let pending_bin = Arc::clone(&pending);
        let tx_bin = tx.clone();
        let binary_sub = client.on_binary(Arc::new(move |msg: &BinaryFrameMessage| {
            match msg.header.r#type.as_str() {
                FS_READ_CHUNK => {
                    let mut map = pending_bin.lock().expect("pending lock");
                    if let Some(entry) = map.read_file.get_mut(&msg.header.request_id) {
                        entry.append(msg.header.seq, &msg.payload);
                    }
                }
                SHELL_OUTPUT_TYPE | SHELL_SNAPSHOT_TYPE => {
                    let terminal_id = msg
                        .header
                        .request_id
                        .strip_prefix("shell:")
                        .unwrap_or(&msg.header.request_id);
                    let is_snapshot = msg.header.r#type == SHELL_SNAPSHOT_TYPE;
                    let _ = tx_bin.send(BridgeSignal::EventJson(shell_data_event_json(
                        terminal_id,
                        &msg.payload,
                        is_snapshot,
                    )));
                }
                _ => {}
            }
        }));

        let tx_close = tx.clone();
        let close_sub = client.on_close(Arc::new(move |info| {
            let _ = tx_close.send(BridgeSignal::Closed {
                code: info.code.unwrap_or(1000),
                reason: info.reason.clone().unwrap_or_default(),
            });
        }));

        let this_pump = this.clone();
        let pump_task = spawn(async move {
            while let Some(sig) = rx.recv().await {
                if this_pump.is_disposed() {
                    break;
                }
                match sig {
                    BridgeSignal::EventJson(json) => {
                        let cb = this_pump.with(|c| c.on_event_cb.clone());
                        if let Some(cb) = cb {
                            cb.post(json);
                        }
                    }
                    BridgeSignal::Closed { code, reason } => {
                        let cb = this_pump.with_mut(|c| {
                            c.connection = None;
                            c.on_event_cb.clone()
                        });
                        if let Some(cb) = cb {
                            let payload = serde_json::json!({
                                "type": "nsh.connection",
                                "state": "disconnected",
                                "code": code,
                                "reason": reason,
                            })
                            .to_string();
                            cb.post(payload);
                        }
                        break;
                    }
                }
            }
        });

        client.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
            r#type: DaemonInfoCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::ProjectListCmd(ProjectListCmd {
            r#type: ProjectListCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::MachineModelsReadCmd(MachineModelsReadCmd {
            machine_id: "local".to_owned(),
            request_id: None,
            r#type: MachineModelsReadCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::MachinePluginsReadCmd(
            MachinePluginsReadCmd {
                machine_id: "local".to_owned(),
                request_id: None,
                r#type: MachinePluginsReadCmd::TYPE.to_owned(),
            },
        ));

        this.with_mut(|c| {
            hello.token = Some(credentials.token);
            c.connection = Some(ActiveConnection {
                hello,
                client,
                url: url.clone(),
                _event_sub: event_sub,
                _binary_sub: binary_sub,
                _close_sub: close_sub,
                _pump_task: pump_task,
            });
        });

        Ok(serde_json::json!({
            "connected": true,
            "url": url,
            "port": lock.port,
            "pid": lock.pid,
            "stateDir": dir.to_string_lossy(),
        })
        .to_string())
    }

    /// Disconnects cleanly from `kaxd`.
    pub async fn disconnect(this: Instance<Self>) -> Result<(), String> {
        let prev = this.with_mut(|c| c.connection.take());
        if let Some(prev) = prev {
            prev.client.close().await;
        }
        Ok(())
    }

    /// Refresh presence on this verified loopback connection only.
    pub fn rename_local(&mut self, name: String) -> Result<(), String> {
        let conn = self.connection.as_mut().ok_or("Not connected.")?;
        let name = name.trim();
        if name.is_empty() {
            return Err("Display name cannot be empty.".into());
        }
        conn.hello.name = name.to_owned();
        conn.client.send(&ClientCommand::ClientHello(conn.hello.clone()));
        Ok(())
    }

    /// Preview the registration root before filing a folder under a project.
    pub fn inspect_folder(&self, machine_id: String, path: String, request_id: String) -> Result<(), String> {
        use kax_protocol::generated::ProjectInspectCmd;
        self.active_transport()?.send(&ClientCommand::ProjectInspectCmd(ProjectInspectCmd {
            machine_id,
            path,
            request_id,
            r#type: ProjectInspectCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Ask the daemon which detected folders are safe to offer for import.
    pub fn vet_folders(&self, machine_id: String, paths: Vec<String>, request_id: String) -> Result<(), String> {
        use kax_protocol::generated::ProjectVetFoldersCmd;
        self.active_transport()?.send(&ClientCommand::ProjectVetFoldersCmd(ProjectVetFoldersCmd {
            machine_id,
            paths,
            request_id,
            r#type: ProjectVetFoldersCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Register a local folder with the daemon. The lifecycle reply confirms the add.
    pub fn add_project(
        &self,
        machine_id: String,
        path: String,
        request_id: String,
        parent_project_id: Option<String>,
    ) -> Result<(), String> {
        use kax_protocol::generated::ProjectAddCmd;
        let client = self.active_transport()?;
        client.send(&ClientCommand::ProjectAddCmd(ProjectAddCmd {
            machine_id,
            path,
            parent_project_id,
            request_id: Some(request_id),
            r#type: ProjectAddCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Dispatch one header operation on the local session's worktree.
    pub fn worktree_action(&self, id: String, action: String) -> Result<String, String> {
        let (request, command) = worktree_action(id, &action)?;
        self.active_transport()?.send(&command);
        Ok(request)
    }

    /// Request a worktree inventory. Disk measurement is opt-in on the cleanup dialog.
    pub fn list_worktrees(&self, project_id: String, sizes: bool) -> Result<(), String> {
        use kax_protocol::generated::WorktreeListCmd;
        self.active_transport()?.send(&ClientCommand::WorktreeListCmd(WorktreeListCmd {
            project_id,
            sizes: Some(sizes),
            r#type: WorktreeListCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Ask the daemon to recheck idleness and refuse if anything changed.
    pub fn remove_idle_worktree(
        &self,
        worktree_id: String,
        delete_ref: bool,
        request_id: String,
    ) -> Result<(), String> {
        use kax_protocol::generated::WorktreeRemoveCmd;
        let cmd = WorktreeRemoveCmd {
            worktree_id,
            delete_ref: Some(delete_ref),
            force: Some(false),
            only_if_idle: Some(true),
            request_id: Some(request_id),
            r#type: WorktreeRemoveCmd::TYPE.to_owned(),
        };
        self.active_transport()?.send(&ClientCommand::WorktreeRemoveCmd(cmd));
        Ok(())
    }

    /// Recheck the repository provider on this machine.
    pub fn reconnect_project(&self, project_id: String) -> Result<(), String> {
        use kax_protocol::generated::ProjectReconnectCmd;
        self.active_transport()?.send(&ClientCommand::ProjectReconnectCmd(ProjectReconnectCmd {
            project_id,
            r#type: ProjectReconnectCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Unregister a folder without deleting files.
    pub fn remove_project(&self, project_id: String) -> Result<(), String> {
        use kax_protocol::generated::ProjectRemoveCmd;
        self.active_transport()?.send(&ClientCommand::ProjectRemoveCmd(ProjectRemoveCmd {
            project_id,
            r#type: ProjectRemoveCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Requests fresh `daemon.info`, `project.list`, `session.list`, and `machine.models.read`.
    pub fn refresh(&self) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::DaemonInfoCmd(DaemonInfoCmd {
            r#type: DaemonInfoCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::ProjectListCmd(ProjectListCmd {
            r#type: ProjectListCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::MachineModelsReadCmd(MachineModelsReadCmd {
            machine_id: "local".to_owned(),
            request_id: None,
            r#type: MachineModelsReadCmd::TYPE.to_owned(),
        }));
        client.send(&ClientCommand::MachinePluginsReadCmd(
            MachinePluginsReadCmd {
                machine_id: "local".to_owned(),
                request_id: None,
                r#type: MachinePluginsReadCmd::TYPE.to_owned(),
            },
        ));
        Ok(())
    }

    /// Requests the available model catalog for `machine_id`.
    pub fn read_models(&self, machine_id: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::MachineModelsReadCmd(MachineModelsReadCmd {
            machine_id,
            request_id: None,
            r#type: MachineModelsReadCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Read an installed package's icon through this machine's binary channel.
    pub async fn plugin_icon(
        this: Instance<Self>,
        machine_id: String,
        plugin_id: String,
        path: String,
    ) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::icons::package(client.as_ref(), false, machine_id, plugin_id, path).await
    }

    /// Local 3D Asset Studio save history for the active chat.
    pub fn blender_saves(&self, machine: String, session: String, root: String, method: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::blender::command(machine, session, root, method, raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Local SDK chat only. The service owns acceptance and the one-use review.
    pub fn message_coins(&self, machine: String, session: String, root: String, action: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::spending::message(machine, session, root, action, raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Local owner Settings operations for Gear Zero.
    pub fn spending_settings(&self, machine: String, action: String, environment: String, value: String) -> Result<String, String> {
        let (id, cmd) = plugins::spending::command(machine, action, environment, value)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Read an installed Summary frame from the selected machine.
    pub async fn section_document(this: Instance<Self>, machine: String, plugin: String, entry: String) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        crate::plugins::section::document(client.as_ref(), false, machine, plugin, entry).await
    }

    /// Dispatch a host-bound Summary service request.
    pub fn section_call(&self, raw: String) -> Result<String, String> {
        let (id, cmd) = crate::plugins::section::command(&raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Read the installed UI Studio editor document.
    pub async fn studio_document(this: Instance<Self>, machine_id: String) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::studio::document(client.as_ref(), false, machine_id).await
    }

    /// Only the installed project library frame, on the local daemon.
    pub async fn assets_document(this: Instance<Self>, machine: String) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::assets::document(client.as_ref(), machine).await
    }

    /// Fetch a bounded preview for an asset read issued by the local editor.
    pub async fn assets_preview(this: Instance<Self>, machine:String, root:String, instance:String, ticket:String) -> Option<String>{
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::assets::preview(client.as_ref(),machine,root,instance,ticket).await
    }

    /// Release pending library streams when their editor closes or changes accounts.
    pub fn cancel_asset_previews(&self, instance:String) {
        plugins::assets::cancel_previews(&instance);
    }

    /// Forward one scoped request for the local library editor.
    pub fn assets_action(&self, machine: String, root: String, instance: String, method: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::assets::command(machine, root, instance, method, raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Quote or redeem a host-reviewed library action. Never routed from frame messages.
    pub fn assets_review(&self, machine: String, root: String, instance: String, method: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::assets::review(machine, root, instance, method, raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Load the installed Sync editor from the local daemon.
    pub async fn sync_document(this: Instance<Self>, machine: String) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::sync::document(client.as_ref(), machine).await
    }

    /// Forward one validated Gear Zero Sync editor request.
    pub fn sync_action(&self, machine: String, root: String, instance: String, method: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::sync::command(machine, root, instance, method, raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Ask the local UI Studio service for a read-only project operation.
    pub fn studio_read(&self, machine_id: String, root: String, method: String, payload: String) -> Result<String, String> {
        let (id, cmd) = plugins::studio::read(machine_id, root, method, payload)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Send the approved Studio task with its plugin attribution.
    pub fn studio_task(&self, session_id: String, text: String, name: String, effort: Option<String>, language: Option<String>) -> Result<String, String> {
        let (id, cmd) = plugins::studio::task("local-nsh".into(), session_id, text, name, effort, language)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Fetch only the validated sprite pixels from the local widget package.
    pub async fn desktop_pet_sheet(this: Instance<Self>, machine_id: String) -> Option<String> {
        let client = this.with(|c| c.active_transport()).ok()?;
        plugins::icons::pet_sheet(client.as_ref(), false, machine_id).await
    }

    /// Requests the loaded plugin roster for `machine_id` (`machine.plugins.read`).
    pub fn read_plugins(&self, machine_id: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::MachinePluginsReadCmd(
            MachinePluginsReadCmd {
                machine_id,
                request_id: None,
                r#type: MachinePluginsReadCmd::TYPE.to_owned(),
            },
        ));
        Ok(())
    }

    /// Request a read-only preview from this machine's GitHub plugin.
    pub fn github_preview(&self, machine_id: String, session_id: String, href: String) -> Result<String, String> {
        let (id, cmd) = plugins::preview(machine_id, session_id, &href)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Add a local package or answer its permission question.
    pub fn plugin_action(&self, machine_id: String, raw: String) -> Result<String, String> {
        let (id, cmd) = plugins::command(machine_id, &raw, true)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Requests daemon-side VCS status for `root` on `machine_id` (`vcs.status`).
    pub async fn vcs_status(
        this: Instance<Self>,
        machine_id: String,
        root: String,
        ignored: Option<bool>,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("vcss-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .vcs_status
            .insert(request_id.clone(), tx);

        client.send(&ClientCommand::VcsStatusRequest(VcsStatusRequest {
            ignored,
            machine_id,
            request_id: request_id.clone(),
            root,
            r#type: VcsStatusRequest::TYPE.to_owned(),
        }));

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .vcs_status
                    .remove(&request_id);
                "vcs.status timed out".to_owned()
            })?
            .map_err(|_| "vcs.status cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Requests daemon-side VCS unified diff for `session_id` (`vcs.diff`).
    pub async fn vcs_diff(
        this: Instance<Self>,
        session_id: String,
        target: Option<String>,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("vcsd-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .vcs_diff
            .insert(request_id.clone(), tx);

        client.send(&ClientCommand::VcsDiffCmd(VcsDiffCmd {
            file_offset: None,
            max_bytes: None,
            request_id: request_id.clone(),
            session_id,
            target: target.unwrap_or_else(|| "working".to_owned()),
            r#type: VcsDiffCmd::TYPE.to_owned(),
        }));

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .vcs_diff
                    .remove(&request_id);
                "vcs.diff timed out".to_owned()
            })?
            .map_err(|_| "vcs.diff cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Attaches to a session and replays events starting after `from_seq`.
    pub fn attach_session(&self, session_id: String, from_seq: i64) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::SessionAttach(SessionAttach {
            from_seq,
            session_id,
            r#type: SessionAttach::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Sends a user message turn to `session_id` and returns the generated `clientMsgId`.
    pub fn send_input(
        &self,
        session_id: String,
        text: String,
        user_id: Option<String>,
        steer: bool,
        mentions_json: String,
        effort: Option<String>,
        reply_language: Option<String>,
    ) -> Result<String, String> {
        let client = self.active_transport()?;
        let client_msg_id = format!("nsh-{}", uuid::Uuid::new_v4());
        client.send(&ClientCommand::SessionInput(SessionInput {
            client_msg_id: client_msg_id.clone(),
            effort: parse_effort(effort)?,
            mentions: parse_mentions(&mentions_json)?,
            plugin_origin: None,
            queue_when_busy: true,
            reply_language: parse_reply_language(reply_language)?,
            session_id,
            steer,
            text,
            r#type: SessionInput::TYPE.to_owned(),
            user_id: user_id.unwrap_or_else(|| "local-nsh".to_owned()),
        }));
        Ok(client_msg_id)
    }

    /// Interrupts the active agent turn in `session_id`.
    pub fn interrupt_session(
        &self,
        session_id: String,
        user_id: Option<String>,
    ) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::SessionInterrupt(SessionInterrupt {
            session_id,
            r#type: SessionInterrupt::TYPE.to_owned(),
            user_id: user_id.unwrap_or_else(|| "local-nsh".to_owned()),
        }));
        Ok(())
    }

    /// Grant a session role to another viewer.
    pub fn grant_role(&self, session_id: String, user_id: String, role: String) -> Result<(), String> {
        let command = role_command(session_id, user_id, &role)?;
        self.active_transport()?.send(&command);
        Ok(())
    }

    /// Schedule a repeated prompt on this session.
    pub fn set_loop(&self, session_id: String, prompt: String, seconds: f64) -> Result<(), String> {
        let command = crate::loop_command(session_id, prompt, seconds)?;
        self.active_transport()?.send(&command);
        Ok(())
    }

    /// Set the target state explicitly so retries never toggle a loop.
    pub fn set_loop_status(&self, session_id: String, status: String) -> Result<(), String> {
        let command = crate::loop_status_command(session_id, &status)?;
        self.active_transport()?.send(&command);
        Ok(())
    }

    /// Manage a held input without resubmitting its text.
    pub fn queue_action(
        &self,
        session_id: String,
        action: String,
        queued_id: Option<String>,
    ) -> Result<(), String> {
        let cmd = queue_command(session_id, "local-nsh".to_owned(), &action, queued_id)?;
        self.active_transport()?.send(&cmd);
        Ok(())
    }

    /// Read capabilities, refresh quota or request compaction for a local chat.
    pub fn context_control(&self, session_id: String, action: String) -> Result<String, String> {
        let (id, cmd) = context_command(session_id, "local-nsh".to_owned(), &action)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Frame diffs travel on the attributed event stream, with a smaller budget.
    pub fn section_diff(
        &self,
        session_id: String,
        target: String,
        max_bytes: i64,
    ) -> Result<String, String> {
        let client = self.active_transport()?;
        let request_id = format!("section-diff-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsDiffCmd(VcsDiffCmd {
            request_id: request_id.clone(),
            session_id,
            target,
            file_offset: None,
            max_bytes: Some(max_bytes.clamp(1, 32 * 1024)),
            r#type: VcsDiffCmd::TYPE.to_owned(),
        });
        client.send(&command);
        Ok(request_id)
    }

    /// Read branch review requests and referenced issues for the selected session.
    pub fn vcs_remote(&self, session_id: String) -> Result<String, String> {
        let client = self.active_transport()?;
        let request_id = format!("remote-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsRemoteCmd(VcsRemoteCmd {
            request_id: request_id.clone(),
            session_id,
            r#type: VcsRemoteCmd::TYPE.to_owned(),
        });
        client.send(&command);
        Ok(request_id)
    }

    /// Walk the daemon's normalized history by opaque cursor for Git panel evidence.
    pub fn git_history(
        &self,
        machine_id: String,
        session_id: String,
        before: Option<String>,
        budget: Option<i64>,
    ) -> Result<String, String> {
        let client = self.active_transport()?;
        let request_id = format!("git-history-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::SessionHistoryCmd(SessionHistoryCmd {
            request_id: request_id.clone(),
            machine_id,
            session_id,
            before,
            max_bytes: Some(budget.unwrap_or(48 * 1024).clamp(1, 48 * 1024)),
            max_lines: None,
            r#type: SessionHistoryCmd::TYPE.to_owned(),
        });
        client.send(&command);
        Ok(request_id)
    }

    /// Request this session's Git summary; the reply arrives on the event stream.
    pub fn vcs_summary(&self, session_id: String) -> Result<String, String> {
        let client = self.active_transport()?;
        let request_id = format!("summary-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsSummaryCmd(VcsSummaryCmd {
            request_id: request_id.clone(),
            session_id,
            r#type: VcsSummaryCmd::TYPE.to_owned(),
        });
        client.send(&command);
        Ok(request_id)
    }

    /// Send a scoped transcript search or cancel its pending request.
    pub fn search_history(&self, options: String) -> Result<(), String> {
        self.active_transport()?.send(&search_command(&options)?);
        Ok(())
    }

    /// Stop only the named background task on its parent session.
    pub fn stop_subagent(&self, session_id: String, subagent_id: String) -> Result<(), String> {
        self.active_transport()?.send(&crate::stop_subagent_command(
            session_id,
            "local-nsh".to_owned(),
            subagent_id,
        ));
        Ok(())
    }

    /// Message a child by subagent ID or background it by spawning tool call ID.
    pub fn subagent_action(
        &self,
        session_id: String,
        action: String,
        target: String,
        text: String,
    ) -> Result<(), String> {
        self.active_transport()?.send(&subagent_command(
            session_id,
            "local-nsh".to_owned(),
            &action,
            target,
            text,
        )?);
        Ok(())
    }

    /// Manage the agent PTY independently of the workspace shell.
    pub fn agent_terminal(&self, session_id: String, action: String, data: String) -> Result<(), String> {
        let cmd = terminal_command(session_id, &action, data)?;
        self.active_transport()?.send(&cmd);
        Ok(())
    }

    /// Acquire, release or explicitly take a shared turn.
    pub fn keyboard_action(&self, session_id: String, action: String) -> Result<(), String> {
        let cmd = keyboard_command(session_id, "local-nsh".into(), &action)?;
        self.active_transport()?.send(&cmd);
        Ok(())
    }

    /// Request takeover of a confirmed occupied session, without overriding a keyboard lease.
    pub fn takeover_session(&self, session_id: String, kill: bool) -> Result<String, String> {
        let client = self.active_transport()?;
        let user_id = "local-nsh".to_owned();
        let (client_msg_id, command) = crate::takeover_command(session_id, user_id, kill);
        client.send(&command);
        Ok(client_msg_id)
    }

    /// Read a page of prior prompts, or one round's original events.
    pub fn read_rounds(
        &self,
        machine_id: String,
        session_id: String,
        round_id: Option<String>,
        cursor: Option<String>,
    ) -> Result<String, String> {
        let (id, command) = rounds_command(machine_id, session_id, round_id, cursor)?;
        self.active_transport()?.send(&command);
        Ok(id)
    }

    /// Read a window from a background task. No offset starts at the tail.
    pub fn read_task_output(
        &self,
        machine_id: String,
        session_id: String,
        task_id: String,
        offset: Option<f64>,
    ) -> Result<String, String> {
        let (id, cmd) = crate::task_output_command(machine_id, session_id, task_id, offset)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Capture the vendor transcript in the daemon's local vault.
    pub fn keep_copy(&self, session_id: String) -> Result<String, String> {
        let (id, command) = keep_copy_command(session_id);
        self.active_transport()?.send(&command);
        Ok(id)
    }

    /// Unlock a suspended conversation after confirmation. Does not start a turn.
    pub fn resume_session(&self, session_id: String) -> Result<String, String> {
        let client = self.active_transport()?;
        let (id, command) = resume_command(session_id);
        client.send(&command);
        Ok(id)
    }

    /// Request prompt assistance or manage this machine's settings.
    pub fn prompt_action(&self, raw: String) -> Result<String, String> {
        let (id, command) = assistance::command(&raw)?;
        self.active_transport()?.send(&command);
        Ok(id)
    }

    /// Address the local daemon's computer-use settings.
    pub fn computer_use(&self, machine_id: String, action: String, enabled: Option<bool>) -> Result<String, String> {
        let (id, cmd) = computer_use::command(machine_id, action, enabled)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Read, configure or explicitly install the local daemon's Node runtime.
    pub fn machine_node(&self, machine_id: String, action: String, path: Option<String>, version: Option<String>) -> Result<String, String> {
        let (id, cmd) = machine_node::command(machine_id, action, path, version)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Read the daemon's own name or save against its last reported version.
    pub fn machine_name(&self, machine_id: String, name: Option<String>, version: Option<String>) -> Result<String, String> {
        let (id, cmd) = machine_name::command(machine_id, name, version)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Run a single provider configuration request on the selected machine.
    pub fn provider_auth(&self, machine_id: String, vendor: String, action: String) -> Result<String, String> {
        let (id, cmd) = provider_control::auth(machine_id, &vendor, action)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Refresh a vendor's models or replace its versioned list of custom models.
    pub fn provider_models(&self, machine_id: String, vendor: String, edit: Option<String>) -> Result<String, String> {
        let (id, cmd) = provider_control::models(machine_id, &vendor, edit)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Ask for the local CLI update plan, or send its confirmed scope.
    pub fn provider_cli(&self, machine_id: String, vendor: String, confirmed: Option<String>) -> Result<String, String> {
        let (id, cmd) = provider_control::cli(machine_id, &vendor, confirmed)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Change how the local daemon resolves a provider executable.
    pub fn provider_executable(&self, machine_id: String, vendor: String, method: String, path: Option<String>, version: Option<String>) -> Result<String, String> {
        let (id, cmd) = provider_control::executable(machine_id, &vendor, &method, path, version)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Request a private provider account operation or a confirmed Codex restart.
    pub fn provider_control(&self, machine_id: String, action: String, vendor: String, value: Option<String>) -> Result<String, String> {
        let (id, cmd) = provider_control::command(machine_id, &action, &vendor, value)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Check the local environment, apply one reviewed change, or restore a backup.
    pub fn machine_environment(&self, machine_id: String, raw: String) -> Result<String, String> {
        let (id, cmd) = environment::command(machine_id, &raw)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Ask which commands this vendor offers before the first turn.
    pub fn list_commands(&self, machine_id: String, vendor: String, cwd: String) -> Result<String, String> {
        let (id, cmd) = draft_commands(machine_id, vendor, cwd)?;
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Resolve outstanding provider checks using the daemon's cached verdicts.
    pub fn probe_providers(&self, machine_id: String) -> Result<String, String> {
        let (id, cmd) = branch::probe_providers(machine_id);
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Read available profiles without probing or launching a CLI.
    pub fn read_providers(&self, machine_id: String) -> Result<String,String> {
        let (id,cmd) = branch::providers(machine_id);
        self.active_transport()?.send(&cmd);
        Ok(id)
    }

    /// Probe a file through the local daemon without reading its contents.
    pub fn stat_file(&self, machine_id: String, path: String) -> Result<String, String> {
        let (id, command) = stat_command(machine_id, path);
        self.active_transport()?.send(&command);
        Ok(id)
    }

    /// Only the local daemon can authorize a desktop file action.
    pub fn open_native(
        &self,
        machine_id: String,
        session_id: String,
        path: String,
        action: String,
        confirmed: bool,
    ) -> Result<String, String> {
        use kax_protocol::generated::{FsNativeAction, FsOpenNativeCmd};
        let action = match action.as_str() {
            "open" => FsNativeAction::Open,
            "reveal" if !confirmed => FsNativeAction::Reveal,
            _ => return Err("Unsupported file action.".into()),
        };
        let request_id = uuid::Uuid::new_v4().to_string();
        self.active_transport()?.send(&ClientCommand::FsOpenNativeCmd(FsOpenNativeCmd {
            action,
            allow_executable: confirmed.then_some(true),
            machine_id,
            path,
            request_id: request_id.clone(),
            session_id: Some(session_id),
            r#type: FsOpenNativeCmd::TYPE.into(),
        }));
        Ok(request_id)
    }

    /// Rebind this chat to a different configured profile of the same provider.
    pub fn switch_profile(&self, session_id: String, profile_id: String) -> Result<(),String> {
        self.active_transport()?.send(&profile_rebind(session_id,profile_id));
        Ok(())
    }

    /// Launch the confirmed provider switch with deferred input.
    pub fn switch_provider(&self, options: String) -> Result<(),String> {
        self.active_transport()?.send(&branch::switch(&options)?);
        Ok(())
    }

    /// Only this local client exposes reply commands. Never forward an
    /// arbitrary daemon command through the reply controls.
    pub fn reply_command(&self, raw: String) -> Result<(), String> {
        let cmd: ClientCommand = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        match &cmd {
            ClientCommand::ReplyCommandRun(run)
                if !run.command.trim().is_empty()
                    && run.command.len() <= 8192
                    && !run.command.contains(['\r', '\n', '\0']) => {}
            ClientCommand::ReplyCommandAttach(_)
            | ClientCommand::ReplyCommandStop(_)
            | ClientCommand::ReplyCommandInput(_)
            | ClientCommand::ReplyCommandResize(_) => {}
            _ => return Err("Invalid reply command".into()),
        }
        self.active_transport()?.send(&cmd);
        Ok(())
    }

    /// Allocate a durable id before dispatching a rewind or recovered input.
    pub fn recovery_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }

    /// Preview, apply or discard a rewind on the local machine.
    pub fn rewind_session(&self, options: String) -> Result<(), String> {
        self.active_transport()?.send(&branch::rewind(&options)?);
        Ok(())
    }

    /// Send an explicitly confirmed recovered prompt with its saved preferences.
    pub fn send_recovered(
        &self, session_id: String, text: String, client_msg_id: String,
        effort: Option<String>, reply_language: Option<String>,
    ) -> Result<(), String> {
        let cmd = branch::recovered_input(
            session_id, text, client_msg_id, "local-nsh".into(), effort, reply_language,
        )?;
        self.active_transport()?.send(&ClientCommand::SessionInput(cmd));
        Ok(())
    }

    /// Export a cut or create a separate branch; never suspend the source.
    pub fn branch_session(&self, options: String, exporting: bool) -> Result<String, String> {
        let client = self.active_transport()?;
        let (id, command) = branch::command(&options, exporting)?;
        client.send(&command);
        Ok(id)
    }

    /// Switches the model for `session_id`.
    pub fn set_model(&self, session_id: String, model: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::SessionSetModel(SessionSetModel {
            model,
            session_id,
            r#type: SessionSetModel::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Request a confirmed model restart without interrupting a turn.
    pub fn rebind_model(&self, session_id: String, model: String) -> Result<(), String> {
        self.active_transport()?.send(&rebind(session_id, Some(model)));
        Ok(())
    }

    /// Re-query the roster, or reconnect through an explicitly confirmed restart.
    pub fn refresh_mcp(&self, session_id: String, restart: bool) -> Result<(), String> {
        self.active_transport()?.send(&mcp_command(
            session_id,
            "local-nsh".to_owned(),
            restart,
        ));
        Ok(())
    }

    /// Updates the permission mode (`ask` | `auto` | `bypass` | `plan`) for `session_id`.
    pub fn set_permission_mode(
        &self,
        session_id: String,
        mode: String,
        user_id: Option<String>,
    ) -> Result<(), String> {
        let client = self.active_transport()?;
        let parsed = parse_permission_mode(&mode)?;
        client.send(&ClientCommand::SessionSetPermissionMode(
            SessionSetPermissionMode {
                mode: parsed,
                session_id,
                r#type: SessionSetPermissionMode::TYPE.to_owned(),
                user_id: user_id.unwrap_or_else(|| "local-nsh".to_owned()),
            },
        ));
        Ok(())
    }

    /// Renames `session_id` on the daemon (`session.rename`).
    pub fn rename_session(&self, session_id: String, name: String) -> Result<String, String> {
        let client = self.active_transport()?;
        let (id, command) = rename_command(session_id, name);
        client.send(&ClientCommand::SessionRename(command));
        Ok(id)
    }

    /// Marks `session_id` done/archived or active (`session.setDone`).
    pub fn set_done(&self, session_id: String, done: bool) -> Result<String, String> {
        let client = self.active_transport()?;
        let (id, command) = done_command(session_id, done);
        client.send(&ClientCommand::SessionSetDone(command));
        Ok(id)
    }

    /// Spawns a new agent session (`vendor`: `"claude"`, `"codex"`, or `"gemini"`).
    pub fn spawn_session(&self, options: String) -> Result<String, String> {
        let client = self.active_transport()?;
        let (id, command) = crate::draft::command(&options)?;
        client.send(&command);
        Ok(id)
    }

    /// Answers a pending permission request (`decision`: `"allow"` | `"deny"`, `scope`: `"once"` | `"session"`).
    pub fn decide_permission(
        &self,
        session_id: String,
        request_id: String,
        decision: String,
        scope: String,
        user_id: Option<String>,
    ) -> Result<(), String> {
        let client = self.active_transport()?;
        let parsed_decision = match decision.as_str() {
            "allow" => PermissionDecisionDecision::Allow,
            "deny" => PermissionDecisionDecision::Deny,
            other => return Err(format!("invalid permission decision: {other}")),
        };
        let parsed_scope = match scope.as_str() {
            "once" => PermissionDecisionScope::Once,
            "session" => PermissionDecisionScope::Session,
            other => return Err(format!("invalid permission scope: {other}")),
        };
        client.send(&ClientCommand::PermissionDecision(PermissionDecision {
            decision: parsed_decision,
            request_id,
            scope: parsed_scope,
            session_id,
            r#type: PermissionDecision::TYPE.to_owned(),
            user_id: user_id.unwrap_or_else(|| "local-nsh".to_owned()),
        }));
        Ok(())
    }

    /// Reply to a structured question on the loopback daemon.
    pub fn answer_question(
        &self,
        session_id: String,
        request_id: String,
        payload: String,
    ) -> Result<(), String> {
        let answer = question_answer(session_id, request_id, "local-nsh".to_owned(), &payload)?;
        self.active_transport()?.send(&ClientCommand::QuestionAnswer(answer));
        Ok(())
    }

    /// Opens an interactive PTY shell on `kaxd`, attaches for live binary output,
    /// and returns `ShellInfo` JSON.
    pub async fn open_shell(
        this: Instance<Self>,
        cwd: Option<String>,
        cols: Option<i64>,
        rows: Option<i64>,
        project_id: Option<String>,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("sh-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .shell_open
            .insert(request_id.clone(), tx);

        client.send(&ClientCommand::ShellOpen(ShellOpen {
            cols: Some(cols.unwrap_or(100)),
            cwd: cwd.filter(|s| !s.trim().is_empty()),
            project_id,
            request_id: Some(request_id.clone()),
            rows: Some(rows.unwrap_or(28)),
            r#type: ShellOpen::TYPE.to_owned(),
        }));

        let info = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .shell_open
                    .remove(&request_id);
                "shell.open timed out".to_owned()
            })?
            .map_err(|_| "shell.open cancelled".to_owned())?;

        client.send(&ClientCommand::ShellAttach(ShellAttach {
            binary: Some(true),
            target: shell_target(info.terminal_id.clone()),
            r#type: ShellAttach::TYPE.to_owned(),
        }));

        serde_json::to_string(&info).map_err(|e| e.to_string())
    }

    /// Attaches to an existing PTY shell by `terminal_id`.
    pub fn attach_shell(&self, terminal_id: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::ShellAttach(ShellAttach {
            binary: Some(true),
            target: shell_target(terminal_id),
            r#type: ShellAttach::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Writes terminal keystrokes/data to a PTY shell.
    pub fn send_shell_input(&self, terminal_id: String, data: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::ShellInput(ShellInput {
            data_b64: base64_encode(data.as_bytes()),
            target: shell_target(terminal_id),
            r#type: ShellInput::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Resizes a PTY shell to `cols` x `rows`.
    pub fn resize_shell(&self, terminal_id: String, cols: i64, rows: i64) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::ShellResize(ShellResize {
            cols: cols.max(10),
            rows: rows.max(4),
            target: shell_target(terminal_id),
            r#type: ShellResize::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Closes a PTY shell on `kaxd`.
    pub fn close_shell(&self, terminal_id: String) -> Result<(), String> {
        let client = self.active_transport()?;
        client.send(&ClientCommand::ShellClose(ShellClose {
            target: shell_target(terminal_id),
            r#type: ShellClose::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Browse only the roots exposed by the connected local daemon.
    pub async fn browse_roots(this: Instance<Self>, machine_id: String) -> Result<String, String> {
        use kax_protocol::generated::FsRootsCmd;
        let client = this.with(|c| c.active_transport())?;
        let cmd = FsRootsCmd {
            machine_id,
            request_id: format!("roots-{}", uuid::Uuid::new_v4()),
            r#type: FsRootsCmd::TYPE.to_owned(),
        };
        let request_id = cmd.request_id.clone();
        let (tx, mut rx) = mpsc::channel(1);
        let _subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
            if let DaemonEvent::FsRootsResult(result) = event {
                if result.request_id == request_id {
                    let _ = tx.try_send(result.clone());
                }
            }
        }));
        client.send(&ClientCommand::FsRootsCmd(cmd));
        let roots = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx.recv())
            .await
            .map_err(|_| "fs.roots timed out".to_owned())?
            .ok_or("fs.roots cancelled")?;
        serde_json::to_string(&roots).map_err(|err| err.to_string())
    }

    /// Lists a directory via the daemon's `fs.listDir` protocol command and returns JSON.
    pub async fn list_dir(
        this: Instance<Self>,
        machine_id: String,
        path: String,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("ls-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .list_dir
            .insert(request_id.clone(), tx);

        client.send(&ClientCommand::FsListDirCmd(FsListDirCmd {
            machine_id,
            path,
            request_id: request_id.clone(),
            stat: Some(true),
            r#type: FsListDirCmd::TYPE.to_owned(),
        }));

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .list_dir
                    .remove(&request_id);
                "fs.listDir timed out".to_owned()
            })?
            .map_err(|_| "fs.listDir cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Reads a file via `fs.readFile`, reassembling `CDR1` binary chunks in Rust,
    /// and returns JSON `{ path, content, bytes, isBinary, language, error }`.
    pub async fn read_file(
        this: Instance<Self>,
        machine_id: String,
        path: String,
        image: bool,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rd-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        {
            let mut map = pending.lock().expect("pending lock");
            map.read_file.insert(
                request_id.clone(),
                PendingRead {
                    machine_id: machine_id.clone(),
                    video: image && chat_video(&path),
                    image,
                    received: 0,
                    chunks: BTreeMap::new(),
                    next_fallback_seq: 0,
                    tx: Some(tx),
                },
            );
        }

        client.send(&ClientCommand::FsReadFileCmd(FsReadFileCmd {
            machine_id,
            path,
            request_id: request_id.clone(),
            r#type: FsReadFileCmd::TYPE.to_owned(),
        }));

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .read_file
                    .remove(&request_id);
                "fs.readFile timed out".to_owned()
            })?
            .map_err(|_| "fs.readFile cancelled".to_owned())??;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Writes UTF-8 content back to a file via `fs.writeFile` + `CDR1` binary frames.
    pub async fn write_file(
        this: Instance<Self>,
        machine_id: String,
        path: String,
        content: String,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        let result = crate::upload::write(client.as_ref(), &pending, &machine_id, &path, content.as_bytes(), true).await?;
        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Stage a pending file on the chat's machine and return the path after the daemon confirms it.
    pub async fn upload_attachment(
        this: Instance<Self>,
        machine_id: String,
        cwd: String,
        name: String,
        encoded: String,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.active_transport()?, Arc::clone(&c.pending)))
        })?;
        crate::upload::attachment(client.as_ref(), &pending, &machine_id, &cwd, &name, &encoded).await
    }
}

fn parse_reply_language(language: Option<String>) -> Result<Option<String>, String> {
    let Some(value) = language else { return Ok(None) };
    let name = value.trim();
    if name.is_empty() || name.encode_utf16().count() > 80 {
        return Err("Invalid reply language".to_owned());
    }
    Ok(Some(name.to_owned()))
}

fn parse_effort(effort: Option<String>) -> Result<Option<String>, String> {
    if let Some(level) = effort.as_deref() {
        if level.len() > 32
            || !level.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || !level.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
        {
            return Err("Invalid reasoning effort".into());
        }
    }
    Ok(effort)
}

fn worktree_action(id: String, action: &str) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{WorktreeMergeCmd, WorktreeOpenReviewCmd, WorktreeRemoveCmd};
    let mut request = String::new();
    let command = match action {
        "merge" => ClientCommand::WorktreeMergeCmd(WorktreeMergeCmd {
            r#type: WorktreeMergeCmd::TYPE.into(),
            worktree_id: id,
            into: None,
        }),
        "review" => ClientCommand::WorktreeOpenReviewCmd(WorktreeOpenReviewCmd {
            r#type: WorktreeOpenReviewCmd::TYPE.into(),
            worktree_id: id,
        }),
        "discard" => {
            request = format!("discard-{}", uuid::Uuid::new_v4());
            ClientCommand::WorktreeRemoveCmd(WorktreeRemoveCmd {
                r#type: WorktreeRemoveCmd::TYPE.into(),
                worktree_id: id,
                request_id: Some(request.clone()),
                force: None,
                delete_ref: None,
                only_if_idle: None,
            })
        }
        _ => return Err("Unknown worktree action".into()),
    };
    Ok((request, command))
}

#[test]
fn header_discard_correlates_and_never_forces_or_deletes_the_branch() {
    let (request, cmd) = worktree_action("tree".into(), "discard").unwrap();
    assert!(!request.is_empty());
    assert_eq!(serde_json::to_value(cmd).unwrap(), serde_json::json!({
        "type":"worktree.remove","worktreeId":"tree","requestId":request
    }));
    assert!(worktree_action("tree".into(), "force").is_err());
}

fn draft_commands(machine_id: String, vendor: String, cwd: String) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::CommandsList;
    let id = uuid::Uuid::new_v4().to_string();
    let cmd = CommandsList {
        r#type: CommandsList::TYPE.into(),
        request_id: id.clone(),
        machine_id,
        vendor: parse_vendor(&vendor)?,
        cwd,
    };
    Ok((id, ClientCommand::CommandsList(cmd)))
}

fn stat_command(machine_id: String, path: String) -> (String, ClientCommand) {
    use kax_protocol::generated::FsStatCmd;
    let id = format!("stat-{}", uuid::Uuid::new_v4());
    let command = FsStatCmd {
        machine_id,
        path,
        request_id: id.clone(),
        r#type: FsStatCmd::TYPE.into(),
    };
    (id, ClientCommand::FsStatCmd(command))
}

fn rounds_command(
    machine_id: String,
    session_id: String,
    round_id: Option<String>,
    cursor: Option<String>,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::SessionRoundsCmd;
    if machine_id.is_empty() || session_id.is_empty() || round_id.as_deref() == Some("") {
        return Err("Missing conversation address".into());
    }
    let id = format!("rounds-{}", uuid::Uuid::new_v4());
    let command = ClientCommand::SessionRoundsCmd(SessionRoundsCmd {
        machine_id,
        session_id,
        round_id,
        cursor,
        request_id: id.clone(),
        r#type: SessionRoundsCmd::TYPE.to_owned(),
    });
    Ok((id, command))
}

fn task_output_command(
    machine_id: String,
    session_id: String,
    task_id: String,
    offset: Option<f64>,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::SessionTaskOutputCmd;
    if task_id.is_empty() || task_id.encode_utf16().count() > 64 {
        return Err("Invalid background task ID".into());
    }
    if offset.is_some_and(|n| n.fract() != 0.0 || !(0.0..=9_007_199_254_740_991.0).contains(&n)) {
        return Err("Invalid task output position".into());
    }
    let id = format!("output-{}", uuid::Uuid::new_v4());
    let cmd = ClientCommand::SessionTaskOutputCmd(SessionTaskOutputCmd {
        machine_id,
        session_id,
        task_id,
        offset: offset.map(|n| n as i64),
        max_bytes: None,
        request_id: id.clone(),
        r#type: SessionTaskOutputCmd::TYPE.to_owned(),
    });
    Ok((id, cmd))
}

fn rename_command(session_id: String, name: String) -> (String, SessionRename) {
    let id = format!("rename-{}", uuid::Uuid::new_v4());
    let command = SessionRename {
        name: name.trim().to_owned(),
        request_id: Some(id.clone()),
        session_id,
        r#type: SessionRename::TYPE.to_owned(),
    };
    (id, command)
}

fn done_command(session_id: String, done: bool) -> (String, SessionSetDone) {
    let id = format!("done-{}", uuid::Uuid::new_v4());
    let command = SessionSetDone {
        done,
        request_id: Some(id.clone()),
        session_id,
        r#type: SessionSetDone::TYPE.to_owned(),
    };
    (id, command)
}

fn keep_copy_command(session_id: String) -> (String, ClientCommand) {
    use kax_protocol::generated::SessionKeepCopy;
    let id = format!("copy-{}", uuid::Uuid::new_v4());
    let command = ClientCommand::SessionKeepCopy(SessionKeepCopy {
        session_id,
        request_id: Some(id.clone()),
        r#type: SessionKeepCopy::TYPE.to_owned(),
    });
    (id, command)
}

fn resume_command(session_id: String) -> (String, ClientCommand) {
    use kax_protocol::generated::SessionResume;
    let id = format!("resume-{}", uuid::Uuid::new_v4());
    let command = ClientCommand::SessionResume(SessionResume {
        client_msg_id: id.clone(),
        session_id,
        r#type: SessionResume::TYPE.to_owned(),
    });
    (id, command)
}

fn parse_mentions(raw: &str) -> Result<Vec<kax_protocol::generated::MentionRef>, String> {
    // Never fall back to sending an addressed message to the agent on a parse error.
    serde_json::from_str(raw).map_err(|e| format!("Invalid message recipients: {e}"))
}

fn role_command(session_id: String, user_id: String, role: &str) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{Role, RoleGrant};
    let role = match role {
        "owner" => Role::Owner,
        "observer" => Role::Observer,
        "collaborator" => Role::Collaborator,
        _ => return Err("Invalid session role".into()),
    };
    Ok(ClientCommand::RoleGrant(RoleGrant {
        session_id,
        user_id,
        role,
        r#type: RoleGrant::TYPE.to_owned(),
    }))
}

fn mcp_command(session_id: String, user_id: String, restart: bool) -> ClientCommand {
    use kax_protocol::generated::SessionMcpRefresh;
    if restart {
        return rebind(session_id, None);
    }
    ClientCommand::SessionMcpRefresh(SessionMcpRefresh {
        session_id,
        user_id,
        r#type: SessionMcpRefresh::TYPE.to_owned(),
    })
}

fn profile_rebind(session_id: String, profile_id: String) -> ClientCommand {
    let mut cmd = rebind(session_id,None);
    if let ClientCommand::SessionRebind(change) = &mut cmd {
        change.to.restart = None;
        change.to.profile_id = Some(profile_id);
    }
    cmd
}

fn rebind(session_id: String, model: Option<String>) -> ClientCommand {
    use kax_protocol::generated::{RebindTarget, RebindTier, SessionRebind};
    ClientCommand::SessionRebind(SessionRebind {
        session_id,
        accept_tier: RebindTier::T1,
        interrupt: false,
        to: RebindTarget {
            restart: model.is_none().then_some(true),
            model,
            cols: None,
            rows: None,
            endpoint: None,
            mcp_servers: None,
            mode: None,
            permission_mode: None,
            profile_id: None,
            vendor: None,
        },
        r#type: SessionRebind::TYPE.to_owned(),
    })
}

fn queue_command(
    session_id: String,
    user_id: String,
    action: &str,
    queued_id: Option<String>,
) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{
        SessionQueueClear, SessionQueueDefer, SessionQueueFlush, SessionQueueRemove, SessionQueueSteer,
    };
    let queued_id = queued_id.filter(|id| !id.is_empty());
    Ok(match (action, queued_id) {
        ("clear", None) => ClientCommand::SessionQueueClear(SessionQueueClear {
            session_id,
            user_id,
            r#type: SessionQueueClear::TYPE.to_owned(),
        }),
        ("flush", None) => ClientCommand::SessionQueueFlush(SessionQueueFlush {
            session_id,
            user_id,
            r#type: SessionQueueFlush::TYPE.to_owned(),
        }),
        ("remove", Some(queued_id)) => ClientCommand::SessionQueueRemove(SessionQueueRemove {
            session_id,
            user_id,
            queued_id,
            r#type: SessionQueueRemove::TYPE.to_owned(),
        }),
        ("steer", Some(queued_id)) => ClientCommand::SessionQueueSteer(SessionQueueSteer {
            session_id,
            user_id,
            queued_id,
            r#type: SessionQueueSteer::TYPE.to_owned(),
        }),
        ("defer", Some(queued_id)) => ClientCommand::SessionQueueDefer(SessionQueueDefer {
            session_id,
            user_id,
            queued_id,
            r#type: SessionQueueDefer::TYPE.to_owned(),
        }),
        _ => return Err("Invalid queue action or message id".into()),
    })
}

fn search_command(options: &str) -> Result<ClientCommand, String> {
    let cmd: ClientCommand =
        serde_json::from_str(options).map_err(|_| "Invalid search request".to_string())?;
    match &cmd {
        ClientCommand::SessionSearchCmd(query)
            if !query.machine_id.is_empty()
                && !query.request_id.is_empty()
                && query.session_ids.as_ref().is_some_and(|ids| !ids.is_empty())
                && query.terms.len() <= 32
                && query.terms.iter().all(|s| (1..=512).contains(&s.encode_utf16().count())) =>
        {
            Ok(cmd)
        }
        ClientCommand::RequestCancel(cancel)
            if !cancel.request_id.is_empty()
                && cancel.machine_id.as_ref().is_some_and(|id| !id.is_empty()) =>
        {
            Ok(cmd)
        }
        _ => Err("Expected a scoped search or cancellation".to_string()),
    }
}

fn context_command(
    session_id: String,
    user_id: String,
    action: &str,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{SessionContext, SessionContextAction};
    let action = match action {
        "read" => SessionContextAction::Read,
        "compact" => SessionContextAction::Compact,
        "quota" => SessionContextAction::Quota,
        _ => return Err("Unknown context action".into()),
    };
    let id = format!("context-{}", uuid::Uuid::new_v4());
    let cmd = ClientCommand::SessionContext(SessionContext {
        request_id: id.clone(),
        session_id,
        user_id,
        action,
        r#type: SessionContext::TYPE.to_owned(),
    });
    Ok((id, cmd))
}

fn loop_command(session_id: String, prompt: String, seconds: f64) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{LoopSchedule, LoopScheduleInterval, SessionLoopSet};
    if prompt.trim().is_empty() || prompt.encode_utf16().count() > 4000 {
        return Err("A loop needs a prompt of up to 4000 characters".into());
    }
    // Reject invalid JS numbers; the daemon owns interval clamping.
    if seconds.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&seconds) {
        return Err("Invalid loop interval".into());
    }
    Ok(ClientCommand::SessionLoopSet(SessionLoopSet {
        session_id,
        prompt,
        schedule: LoopSchedule::LoopScheduleInterval(LoopScheduleInterval {
            every_seconds: seconds as i64,
            mode: LoopScheduleInterval::MODE.to_owned(),
        }),
        request_id: None,
        max_fires: None,
        r#type: SessionLoopSet::TYPE.to_owned(),
    }))
}

fn loop_status_command(session_id: String, status: &str) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{LoopStatusRequest, SessionLoopSetStatus};
    let status = match status {
        "active" => LoopStatusRequest::Active,
        "paused" => LoopStatusRequest::Paused,
        "cleared" => LoopStatusRequest::Cleared,
        _ => return Err("Unknown loop status".into()),
    };
    Ok(ClientCommand::SessionLoopSetStatus(SessionLoopSetStatus {
        session_id,
        status,
        request_id: None,
        r#type: SessionLoopSetStatus::TYPE.to_owned(),
    }))
}

fn subagent_command(
    session_id: String,
    user_id: String,
    action: &str,
    target: String,
    text: String,
) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{SessionSubagentBackground, SessionSubagentInput};
    if target.trim().is_empty() {
        return Err("Missing subagent target".into());
    }
    match action {
        "input" if !text.trim().is_empty() => Ok(ClientCommand::SessionSubagentInput(
            SessionSubagentInput {
                session_id,
                user_id,
                subagent_id: target,
                text,
                r#type: SessionSubagentInput::TYPE.to_owned(),
            },
        )),
        "background" if text.is_empty() => Ok(ClientCommand::SessionSubagentBackground(
            SessionSubagentBackground {
                session_id,
                user_id,
                tool_call_id: target,
                r#type: SessionSubagentBackground::TYPE.to_owned(),
            },
        )),
        _ => Err("Invalid subagent action".into()),
    }
}

fn stop_subagent_command(
    session_id: String,
    user_id: String,
    subagent_id: String,
) -> ClientCommand {
    use kax_protocol::generated::SessionSubagentStop;
    ClientCommand::SessionSubagentStop(SessionSubagentStop {
        session_id,
        user_id,
        subagent_id,
        r#type: SessionSubagentStop::TYPE.to_owned(),
    })
}

fn terminal_command(session_id: String, action: &str, data: String) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{PtyAttach, PtyDetach, PtyInput, PtyResize, SessionMode};
    Ok(match action {
        "enter" => {
            let ClientCommand::SessionRebind(mut request) = rebind(session_id, None) else {
                unreachable!()
            };
            request.to.restart = None;
            request.to.mode = Some(SessionMode::Pty);
            ClientCommand::SessionRebind(request)
        }
        "attach" => ClientCommand::PtyAttach(PtyAttach {
            session_id,
            binary: None,
            r#type: PtyAttach::TYPE.into(),
        }),
        "detach" => ClientCommand::PtyDetach(PtyDetach {
            session_id,
            r#type: PtyDetach::TYPE.into(),
        }),
        "input" if !data.is_empty() && data.len() <= 65536 => ClientCommand::PtyInput(PtyInput {
            session_id,
            data_b64: data,
            r#type: PtyInput::TYPE.into(),
        }),
        "resize" => {
            let [cols, rows]: [i64; 2] = serde_json::from_str(&data).map_err(|e| e.to_string())?;
            if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
                return Err("Invalid terminal dimensions".into());
            }
            ClientCommand::PtyResize(PtyResize {
                session_id,
                cols,
                rows,
                r#type: PtyResize::TYPE.into(),
            })
        }
        _ => return Err("Invalid terminal command".into()),
    })
}

fn keyboard_command(session_id: String, user_id: String, action: &str) -> Result<ClientCommand, String> {
    use kax_protocol::generated::{SessionTakeover, TurnAcquire, TurnRelease};
    match action {
        "acquire" => Ok(ClientCommand::TurnAcquire(TurnAcquire {
            session_id,
            r#type: TurnAcquire::TYPE.into(),
        })),
        "release" => Ok(ClientCommand::TurnRelease(TurnRelease {
            session_id,
            r#type: TurnRelease::TYPE.into(),
        })),
        "confirm" => Ok(ClientCommand::SessionTakeover(SessionTakeover {
            session_id,
            client_msg_id: format!("keyboard-{}", uuid::Uuid::new_v4()),
            user_id,
            force: true,
            kill: false,
            r#type: SessionTakeover::TYPE.into(),
        })),
        _ => Err("Unknown keyboard action".into()),
    }
}

fn takeover_command(session_id: String, user_id: String, kill: bool) -> (String, ClientCommand) {
    use kax_protocol::generated::SessionTakeover;
    let id = format!("takeover-{}", uuid::Uuid::new_v4());
    let command = ClientCommand::SessionTakeover(SessionTakeover {
        session_id,
        client_msg_id: id.clone(),
        user_id,
        force: false,
        kill,
        r#type: SessionTakeover::TYPE.to_owned(),
    });
    (id, command)
}

pub(crate) fn parse_vendor(vendor: &str) -> Result<Vendor, String> {
    match vendor.to_ascii_lowercase().as_str() {
        "claude" => Ok(Vendor::Claude),
        "codex" => Ok(Vendor::Codex),
        "gemini" => Ok(Vendor::Gemini),
        other => Err(format!("unsupported vendor: {other}")),
    }
}

pub(crate) fn parse_permission_mode(mode: &str) -> Result<PermissionMode, String> {
    match mode.to_ascii_lowercase().as_str() {
        "ask" => Ok(PermissionMode::Ask),
        "auto" => Ok(PermissionMode::Auto),
        "bypass" => Ok(PermissionMode::Bypass),
        "plan" => Ok(PermissionMode::Plan),
        other => Err(format!("unsupported permission mode: {other}")),
    }
}

pub(crate) fn assemble_read_response(
    res: &FsReadFileResult,
    chunks: BTreeMap<i64, Vec<u8>>,
    image: bool,
    video: bool,
) -> ReadFileResponse {
    if let Some(err) = &res.error {
        return ReadFileResponse {
            path: res.path.clone(),
            content: String::new(),
            bytes: 0,
            is_binary: false,
            language: detect_language_for_path(&res.path).to_owned(),
            error: Some(err.clone()),
        };
    }

    let total_len: usize = chunks.values().map(Vec::len).sum();
    let limit = if video { MAX_CHAT_VIDEO } else { MAX_CHAT_IMAGE };
    if image && (total_len > limit
        || !chunks.keys().copied().eq(0..chunks.len() as i64)
        || res.bytes.is_some_and(|bytes| bytes != total_len as f64)
        || res.chunks.is_some_and(|count| count != chunks.len() as i64))
    {
        return ReadFileResponse {
            path: res.path.clone(),
            content: String::new(),
            bytes: 0,
            is_binary: true,
            language: "plaintext".to_owned(),
            error: Some("Incomplete media".into()),
        };
    }
    let mut raw = Vec::with_capacity(total_len);
    for (_, part) in chunks {
        raw.extend_from_slice(&part);
    }
    let is_binary = raw.iter().take(8192).any(|&b| b == 0);
    let content = if image {
        base64_encode(&raw)
    } else if is_binary {
        format!("<binary file: {} bytes>", raw.len())
    } else {
        String::from_utf8_lossy(&raw).into_owned()
    };
    ReadFileResponse {
        path: res.path.clone(),
        content,
        bytes: raw.len(),
        is_binary,
        language: detect_language_for_path(&res.path).to_owned(),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn draft_commands_address_the_requested_checkout() {
        let (request, cmd) = super::draft_commands("west".into(), "codex".into(), "/repo".into()).unwrap();
        assert_eq!(serde_json::to_value(cmd).unwrap(), serde_json::json!({
            "type":"commands.list", "machineId":"west", "vendor":"codex", "cwd":"/repo", "requestId":request
        }));
        assert!(super::draft_commands("east".into(), "invalid".into(), "/repo".into()).is_err());
    }

    #[test]
    fn retained_attachment_decoding_preserves_binary_and_rejects_corruption() {
        assert_eq!(super::chat_attachment_bytes("AP8=").unwrap(), [0, 255]);
        assert!(super::chat_attachment_bytes("!!!!").is_err());
    }

    #[test]
    fn subagent_commands_use_different_target_ids() {
        let cmd = |kind, text: &str| {
            super::subagent_command("parent".into(), "me".into(), kind, "id".into(), text.into())
        };
        let input = serde_json::to_value(cmd("input", "hello").unwrap()).unwrap();
        assert_eq!(input["subagentId"], "id");
        assert_eq!(input["sessionId"], "parent");
        assert_eq!(input["userId"], "me");
        assert_eq!(input["text"], "hello");
        let background = serde_json::to_value(cmd("background", "").unwrap()).unwrap();
        assert_eq!(background["toolCallId"], "id");
        assert!(cmd("input", "   ").is_err());
        assert!(cmd("background", "hello").is_err());
    }

    #[test]
    fn reply_command_frames_preserve_partial_utf8() {
        for (bytes, snapshot) in [(&[0xe2][..], true), (&[0x9c, 0x93][..], false)] {
            let raw = super::shell_data_event_json("reply-test", bytes, snapshot);
            let frame: serde_json::Value = serde_json::from_str(&raw).unwrap();
            let kind = if snapshot { "shell.snapshot" } else { "shell.output" };
            assert_eq!(frame["type"], kind);
            assert_eq!(super::base64_decode(frame["dataB64"].as_str().unwrap()).unwrap(), bytes);
        }
    }

    #[test]
    fn terminal_entry_is_a_non_interrupting_mode_change_only() {
        let command = |action, data| super::terminal_command("chat".into(), action, data);
        assert_eq!(serde_json::to_value(command("enter", String::new()).unwrap()).unwrap(),
            serde_json::json!({"type":"session.rebind","sessionId":"chat",
                "to":{"mode":"pty"},"acceptTier":"T1","interrupt":false}));
        assert!(command("resize", "[0,10]".into()).is_err());
        assert!(command("input", "A".repeat(65537)).is_err());
    }

    #[test]
    fn confirmed_model_switch_never_interrupts_or_changes_other_settings() {
        let cmd = super::rebind("chat".into(), Some("next".into()));
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            serde_json::json!({"type":"session.rebind","sessionId":"chat",
                "to":{"model":"next"},"acceptTier":"T1","interrupt":false})
        );
    }

    #[test]
    fn held_messages_preserve_the_recipient_namespace_and_reject_partial_input() {
        let raw = r#"[{"userId":"peer","name":"Sam","relayUrl":"https://example.org","start":2,"len":4}]"#;
        let mentions = super::parse_mentions(raw).unwrap();
        assert_eq!(mentions[0].relay_url.as_deref(), Some("https://example.org"));
        assert!(super::parse_mentions("[{}]").is_err());
    }

    #[test]
    fn reply_language_matches_wire_length_in_utf16_units() {
        assert_eq!(super::parse_reply_language(None).unwrap(), None);
        assert_eq!(super::parse_reply_language(Some(" 日本語 ".into())).unwrap().as_deref(), Some("日本語"));
        assert!(super::parse_reply_language(Some(" ".into())).is_err());
        assert!(super::parse_reply_language(Some("🌎".repeat(40))).is_ok());
        assert!(super::parse_reply_language(Some("🌎".repeat(41))).is_err());
    }

    #[test]
    fn effort_allows_new_provider_levels_but_not_free_text() {
        for level in ["default", "high", "next_2-beta"] {
            assert_eq!(super::parse_effort(Some(level.into())).unwrap().as_deref(), Some(level));
        }
        for level in ["", "1high", "very high", "High"] {
            assert!(super::parse_effort(Some(level.into())).is_err());
        }
    }

    #[test]
    fn round_reads_keep_the_machine_and_detail_cursor() {
        let (id, cmd) = super::rounds_command(
            "east".into(),
            "chat".into(),
            Some("old".into()),
            Some("forward:page".into()),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            serde_json::json!({"type":"session.rounds","machineId":"east","sessionId":"chat",
                "roundId":"old","cursor":"forward:page","requestId":id})
        );
        assert!(super::rounds_command("".into(), "chat".into(), None, None).is_err());
    }

    #[test]
    fn background_reads_distinguish_tail_from_byte_zero() {
        let request = |offset| {
            super::task_output_command("desk".into(), "chat".into(), "job".into(), offset)
        };
        let (id, cmd) = request(None).unwrap();
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            serde_json::json!({"type":"session.taskOutput","sessionId":"chat","machineId":"desk",
                "taskId":"job","requestId":id})
        );
        let (_, cmd) = request(Some(0.0)).unwrap();
        assert_eq!(serde_json::to_value(cmd).unwrap()["offset"], 0);
        assert!(request(Some(-1.0)).is_err());
    }

    #[test]
    fn transcript_vault_requests_are_correlated_and_session_scoped() {
        let (id, cmd) = super::keep_copy_command("chat".into());
        assert_ne!(id, super::keep_copy_command("chat".into()).0);
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            serde_json::json!({"type":"session.keepCopy","sessionId":"chat","requestId":id})
        );
    }

    #[test]
    fn loop_commands_preserve_interval_and_target_status() {
        let set = |seconds| super::loop_command("chat".into(), "check".into(), seconds);
        assert!(set(f64::NAN).is_err());
        assert!(set(0.0).is_err());
        assert!(set(1.5).is_err());
        assert_eq!(
            serde_json::to_value(set(30.0).unwrap()).unwrap(),
            serde_json::json!({"type":"session.loop.set","sessionId":"chat","prompt":"check",
                "schedule":{"mode":"interval","everySeconds":30}})
        );
        let change = |status| super::loop_status_command("chat".into(), status);
        assert!(change("toggle").is_err());
        for status in ["active", "paused", "cleared"] {
            assert_eq!(
                serde_json::to_value(change(status).unwrap()).unwrap(),
                serde_json::json!({"type":"session.loop.setStatus","sessionId":"chat","status":status})
            );
        }
    }

    #[test]
    fn role_grants_name_the_recipient_and_reject_workspace_roles() {
        let grant = |role| super::role_command("chat".into(), "peer".into(), role);
        assert!(grant("admin").is_err());
        assert_eq!(
            serde_json::to_value(grant("observer").unwrap()).unwrap(),
            serde_json::json!({"type":"role.grant","sessionId":"chat",
                "userId":"peer","role":"observer"})
        );
    }

    #[test]
    fn only_confirmed_mcp_reconnect_restarts_the_agent() {
        let command = |restart| {
            serde_json::to_value(super::mcp_command("chat".into(), "me".into(), restart)).unwrap()
        };
        assert_eq!(
            command(false),
            serde_json::json!({"type":"session.mcp.refresh","sessionId":"chat","userId":"me"})
        );
        assert_eq!(
            command(true),
            serde_json::json!({"type":"session.rebind","sessionId":"chat",
                "to":{"restart":true},"acceptTier":"T1","interrupt":false})
        );
    }

    #[test]
    fn queue_commands_require_an_entry_only_for_targeted_operations() {
        for action in ["clear", "flush", "steer", "remove", "defer"] {
            let targeted = !matches!(action, "flush" | "clear");
            let command = |entry: bool| {
                super::queue_command("chat".into(), "me".into(), action, entry.then(|| "q".into()))
            };
            assert!(command(!targeted).is_err());
            let json = serde_json::to_value(command(targeted).unwrap()).unwrap();
            assert_eq!(json["type"], format!("session.queue.{action}"));
            assert_eq!(json["sessionId"], "chat");
            assert_eq!(json["userId"], "me");
            assert_eq!(json["queuedId"].as_str(), targeted.then_some("q"));
        }
    }

    #[test]
    fn history_search_requires_explicit_scope_and_addressed_cancellation() {
        let mut request = serde_json::json!({
            "type":"session.search","machineId":"m","requestId":"r","terms":["test"],
            "sessionIds":["s"],"excludeAutomated":true
        });
        assert!(search_command(&request.to_string()).is_ok());
        request["sessionIds"] = serde_json::json!([]);
        assert!(search_command(&request.to_string()).is_err());
        assert!(search_command(r#"{"type":"request.cancel","requestId":"r"}"#).is_err());
        assert!(search_command(r#"{"type":"request.cancel","requestId":"r","machineId":"m"}"#).is_ok());
        assert!(search_command(r#"{"type":"session.list"}"#).is_err());
    }

    #[test]
    fn context_operations_are_correlated_commands_not_prompts() {
        for action in ["read", "quota", "compact"] {
            let (id, cmd) = super::context_command("chat".into(), "actor".into(), action).unwrap();
            assert_eq!(
                serde_json::to_value(cmd).unwrap(),
                serde_json::json!({"type":"session.context","sessionId":"chat",
                    "userId":"actor","action":action,"requestId":id})
            );
        }
        assert!(super::context_command("chat".into(), "actor".into(), "other").is_err());
    }

    #[test]
    fn stopping_a_background_agent_addresses_its_parent() {
        let cmd = super::stop_subagent_command("chat".into(), "reader".into(), "worker".into());
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            serde_json::json!({"type":"session.subagent.stop","sessionId":"chat",
                "userId":"reader","subagentId":"worker"})
        );
    }

    #[test]
    fn occupied_takeover_never_forces_a_keyboard_lease() {
        for kill in [false, true] {
            let (id, command) = super::takeover_command("chat".into(), "reader".into(), kill);
            let wire = serde_json::to_value(command).unwrap();
            assert_eq!(wire["type"], "session.takeover");
            assert_eq!(wire["clientMsgId"], id);
            assert_eq!(wire["kill"], kill);
            assert_eq!(wire["force"], false);
        }
    }

    use super::*;
    use crate::git::{parse_porcelain_z, synthesize_untracked_patch};

    #[test]
    fn normalizes_windows_verbatim_and_unc_paths() {
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\C:\work\kax\file.png"),
            r"C:\work\kax\file.png"
        );
        assert_eq!(
            normalize_windows_verbatim_path(r"\\?\UNC\fileserver\share\dir\file.png"),
            r"\\fileserver\share\dir\file.png"
        );
        assert_eq!(
            normalize_windows_verbatim_path("/Users/dev/file.png"),
            "/Users/dev/file.png"
        );
    }

    #[test]
    fn detects_languages_for_editor() {
        assert_eq!(detect_language_for_path("src/main.rs"), "rust");
        assert_eq!(detect_language_for_path("App.tsx"), "tsx");
        assert_eq!(detect_language_for_path("services/api/main.go"), "go");
        assert_eq!(detect_language_for_path("Cargo.toml"), "toml");
        assert_eq!(detect_language_for_path("README.md"), "markdown");
        assert_eq!(detect_language_for_path("unknown.xyz"), "plaintext");
    }

    #[test]
    fn parses_supported_vendors_and_permission_modes() {
        assert_eq!(parse_vendor("claude").unwrap(), Vendor::Claude);
        assert_eq!(parse_vendor("Codex").unwrap(), Vendor::Codex);
        assert_eq!(parse_vendor("GEMINI").unwrap(), Vendor::Gemini);
        assert!(parse_vendor("unknown").is_err());

        assert_eq!(parse_permission_mode("ask").unwrap(), PermissionMode::Ask);
        assert_eq!(parse_permission_mode("auto").unwrap(), PermissionMode::Auto);
        assert_eq!(
            parse_permission_mode("bypass").unwrap(),
            PermissionMode::Bypass
        );
        assert_eq!(parse_permission_mode("plan").unwrap(), PermissionMode::Plan);
        assert!(parse_permission_mode("invalid").is_err());
    }

    #[test]
    fn reassembles_read_file_chunks_in_seq_order() {
        let mut chunks = BTreeMap::new();
        chunks.insert(1, b"world".to_vec());
        chunks.insert(0, b"hello ".to_vec());
        let res = FsReadFileResult {
            bytes: Some(11.0),
            chunks: Some(2),
            error: None,
            error_detail: None,
            machine_id: "local".to_owned(),
            mtime: None,
            path: "src/lib.rs".to_owned(),
            request_id: "rd-1".to_owned(),
            r#type: FsReadFileResult::TYPE.to_owned(),
        };
        let assembled = assemble_read_response(&res, chunks, false, false);
        assert_eq!(assembled.content, "hello world");
        assert_eq!(assembled.bytes, 11);
        assert!(!assembled.is_binary);
        assert_eq!(assembled.language, "rust");
        assert!(assembled.error.is_none());
    }

    #[test]
    fn image_overflow_refuses_before_assembling_the_whole_file() {
        let (tx, mut rx) = oneshot::channel();
        let mut pending = PendingRead {
            image: true,
            received: MAX_CHAT_IMAGE,
            tx: Some(tx),
            ..PendingRead::default()
        };
        pending.append(Some(1), &[0x42]);
        assert!(pending.chunks.is_empty());
        assert!(rx.try_recv().unwrap().is_err());
    }

    #[test]
    fn chat_video_chunks_are_bounded_separately_from_images() {
        let (tx, mut rx) = oneshot::channel();
        let mut pending = PendingRead {
            image: true,
            video: chat_video("movie.MP4"),
            received: MAX_CHAT_IMAGE,
            tx: Some(tx),
            ..PendingRead::default()
        };
        pending.append(None, &[1]);
        assert_eq!(pending.chunks.len(), 1);
        pending.received = MAX_CHAT_VIDEO;
        pending.append(None, &[2]);
        assert!(pending.chunks.is_empty());
        assert!(rx.try_recv().unwrap().is_err());
        assert!(!chat_video("movie.mp4.png"));
    }

    #[test]
    fn flags_binary_file_payloads() {
        let mut chunks = BTreeMap::new();
        chunks.insert(0, vec![0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]);
        let res = FsReadFileResult {
            bytes: Some(6.0),
            chunks: Some(1),
            error: None,
            error_detail: None,
            machine_id: "local".to_owned(),
            mtime: None,
            path: "logo.png".to_owned(),
            request_id: "rd-2".to_owned(),
            r#type: FsReadFileResult::TYPE.to_owned(),
        };
        let image = assemble_read_response(&res, chunks.clone(), true, false);
        assert_eq!(base64_decode(&image.content).unwrap(), chunks[&0]);
        let assembled = assemble_read_response(&res, chunks, false, false);
        assert!(assembled.is_binary);
        assert_eq!(assembled.bytes, 6);
    }

    #[test]
    fn parses_git_porcelain_z_including_spaces_and_renames() {
        let raw = b" M src/my file.rs\0?? new.tsx\0R  new_name.rs\0old_name.rs\0";
        let files = parse_porcelain_z(raw);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].path, "src/my file.rs");
        assert!(files[0].unstaged && !files[0].staged);
        assert_eq!(files[1].path, "new.tsx");
        assert!(files[1].untracked);
        assert_eq!(files[2].path, "new_name.rs");
        assert!(files[2].staged && !files[2].unstaged);
    }

    #[test]
    fn synthesizes_untracked_file_unified_diff() {
        let patch = synthesize_untracked_patch("hello.rs", "fn main() {}\n");
        assert!(patch.contains("+++ b/hello.rs"));
        assert!(patch.contains("@@ -0,0 +1,1 @@"));
        assert!(patch.contains("+fn main() {}"));
    }

    #[test]
    fn scans_local_plugin_manifests_and_nshpkg_archives() {
        let base = std::env::temp_dir().join(format!("kax-nsh-plug-{}", uuid::Uuid::new_v4()));
        let plug_dir = base.join("demo-plugin");
        std::fs::create_dir_all(plug_dir.join("ui")).unwrap();
        std::fs::write(
            plug_dir.join("manifest.json"),
            r#"{"id":"kax.demo","name":"Demo Plugin","version":"1.2.3","description":"Test plugin"}"#,
        )
        .unwrap();
        let pkg_path = plug_dir.join("ui").join("demo.nshpkg");
        std::fs::write(&pkg_path, b"NSHP\x00\x01payload").unwrap();
        std::fs::write(base.join("standalone.nshpkg"), b"\x50\x4B\x03\x04zipdata").unwrap();

        let inv = crate::plugins::scan_plugins_dir(&base);
        assert!(inv.exists);
        assert_eq!(inv.daemon_packages.len(), 1);
        assert_eq!(inv.daemon_packages[0].id, "kax.demo");
        assert!(inv.daemon_packages[0].has_native_ui_package);
        assert_eq!(inv.nsh_packages.len(), 1);
        assert_eq!(inv.nsh_packages[0].file_name, "standalone.nshpkg");

        let ok = crate::plugins::inspect_nshpkg_file(&pkg_path);
        assert!(ok.header_recognized);
        assert!(!ok.signature_verified);
        assert_eq!(ok.format, "nshpkg-v1");

        let bad_path = base.join("bad.nshpkg");
        std::fs::write(&bad_path, b"NOPE1234").unwrap();
        let bad = crate::plugins::inspect_nshpkg_file(&bad_path);
        assert!(!bad.header_recognized);
        assert!(!bad.signature_verified);

        let _ = std::fs::remove_dir_all(&base);
    }
}
