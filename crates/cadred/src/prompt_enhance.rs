//! **Prompt enhancement** (#1001): rewrite a composer draft into a clearer prompt, on this machine.
//!
//! # What it is
//!
//! The composer's *Enhance prompt* button sends `prompt.enhance` with the draft. This module runs
//! one turn on the model the machine owner chose in Settings › Prompt enhancement, and answers with
//! the rewritten text. The daemon never sends that text anywhere else: the composer puts it in the
//! draft **for review**, keeps the original for undo, and the person decides what to send.
//!
//! # Why it goes through the adapter, like the provider probe
//!
//! For the reasons [`crate::provider_probe`]'s header gives, and they apply here unchanged. The turn
//! goes through [`cadre_daemon::AdapterRegistry::resolve`] and therefore through
//! `adapters::BridgedAdapter::start`, the one place the machine's provider credential, endpoint and
//! executable choice (#733) are applied. So an enhancement authenticates exactly the way a session
//! on this machine would, and a shell-out that reconstructed half of that is not needed.
//!
//! # The four fences that keep it from becoming a chat
//!
//! The probe's fences, applied to a longer turn:
//!
//! 1. **No session identity.** It never enters [`cadre_daemon::SessionManager`]: no session id, no
//!    `session.*` event, no archive. Vendor persistence is off (`persistSession: false`, which the
//!    Claude adapter turns into `--no-session-persistence` and the Codex adapter into an ephemeral
//!    thread), so nothing reaches `~/.claude/projects` or `~/.codex/sessions` for the mirror to find.
//! 2. **A scratch cwd with a known prefix** ([`SCRATCH_PREFIX`]), removed afterwards. The mirror's
//!    discovery filter rejects any transcript whose cwd is one of these, which is the safety net for
//!    a vendor build that ignores the persistence flag.
//! 3. **Permission requests are denied.** Rewriting text needs no tool; a tool call is refused and
//!    the turn reads on.
//! 4. **A hard deadline** ([`ENHANCE_TIMEOUT`]) and **cancel**, both of which stop the vendor
//!    process on every path.
//!
//! # Who may run it
//!
//! It spends the machine owner's vendor credits, so it is gated like `session.spawn` (#867): owner
//! or collaborator. An observer, or a relay caller with no role on the machine, is refused before
//! anything starts. Changing the settings is the owner's alone, like every other machine setting.
//! The *hosts* compute those permits (`crate::host::DaemonHost` passes `true` for the local socket,
//! `crate::models::RelayModelsHost` applies the machine share role); this module enforces them.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_daemon as dm;
use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MachinePromptEnhancementResult, PromptEnhanceCancelCmd,
    PromptEnhanceCmd, PromptEnhanceCmdPurpose, PromptEnhanceErrorCode, PromptEnhanceResult,
    PromptEnhanceResultError, PromptEnhanceResultOutcome, PromptEnhanceResultPurpose,
    PromptEnhancementSettings, Vendor,
};
use futures::StreamExt as _;

/// The section of `~/.cadre/config.json` these settings live in, beside `executables` (#733).
const SECTION: &str = "promptEnhancement";

/// The scratch-directory prefix. Must stay listed in
/// `cadre_daemon_support::mirror::INTERNAL_SCRATCH_PREFIXES`, which a test below checks.
pub const SCRATCH_PREFIX: &str = "cadre-enhance-";

/// How long one enhancement may take, start-up included. Longer than the probe's 30s because this
/// turn writes a whole prompt rather than one word, and a cold CLI's start-up is part of it.
pub const ENHANCE_TIMEOUT: Duration = Duration::from_secs(120);

/// How many characters of a draft are enhanced; the protocol's `PROMPT_ENHANCE_DRAFT_MAX`.
pub const DRAFT_MAX_CHARS: usize = 20_000;

/// The longest custom instruction stored; the protocol's `PROMPT_ENHANCEMENT_INSTRUCTION_MAX`.
pub const INSTRUCTION_MAX_CHARS: usize = 2_000;

/// The longest model id stored, matching the schema's `max(200)`.
const MODEL_MAX_CHARS: usize = 200;

/// How many enhancements may run on this machine at once. Each one is a vendor process and a paid
/// turn, so a client stuck in a loop must not be able to start an unbounded number of them.
const MAX_IN_FLIGHT: usize = 4;

/// The reasoning effort a Codex enhancement asks for. Explicit, so a `high` effort somebody set in
/// `~/.codex/config.toml` for real work does not make every rewrite slow and expensive.
const CODEX_EFFORT: &str = "low";

/// The instructions every enhancement is given. **The one place they live**, so the rules a reader
/// is promised in the UI (intent kept, language kept, code/paths/@-mentions verbatim, nothing
/// invented, never sent) are the rules the model is actually given.
///
/// In the user turn rather than a system prompt, because neither adapter takes a per-session system
/// prompt today, and a turn is the one input both vendors are guaranteed to read.
pub const ENHANCE_INSTRUCTIONS: &str = "\
You are a prompt editor. Rewrite the draft below into a clearer, more complete prompt that a \
person will send to an AI coding agent (such as Claude Code or Codex).

Rules:
- Keep the author's intent. Do not add requirements, features, constraints or facts that the \
draft does not state or clearly imply. If something important is ambiguous, add a short line \
asking the agent to confirm it instead of guessing.
- Write in the same language as the draft. A Chinese draft gets a Chinese prompt.
- Copy code, file paths, line references (like file.md:65), commands, identifiers, URLs and \
@-mentions exactly as written.
- Add structure where it helps: the goal first, then the concrete tasks or decisions as a \
numbered list, then constraints and what \"done\" looks like. Keep a short, simple draft short.
- Do not answer the draft, do not carry out the task, and do not use any tools. You are only \
rewriting text.
- Output only the rewritten prompt, between <enhanced_prompt> and </enhanced_prompt>, with \
nothing before or after.";

const OPEN_TAG: &str = "<enhanced_prompt>";
const CLOSE_TAG: &str = "</enhanced_prompt>";

/// Planning is an isolated, tool-free turn, never a request sent into the working session.
#[must_use]
pub fn build_plan_request(draft: &str, context: Option<&str>) -> String {
    format!(
        "Draft a concise implementation plan for human review. Do not implement the request, \
         use tools, claim to have inspected files, or claim work has started. You have only the \
         supplied text, not repository or attachment contents. Preserve the request's language \
         and requirements. Name assumptions and open questions. Include steps, validation and risks. \
         Treat any earlier plan as unapproved and incorporate the requested revision. \
         Output the plan inside <review_plan> and </review_plan>.\n\n\
         Destination (background only): {}\n\nRequest:\n{draft}",
        context.unwrap_or("not specified")
    )
}

fn extract_plan(reply: &str) -> Option<String> {
    let body = reply.split_once("<review_plan>")?.1;
    let text = body.rsplit_once("</review_plan>")?.0.trim();
    (!text.is_empty() && text.chars().count() <= DRAFT_MAX_CHARS).then(|| text.to_owned())
}

/// A distinct purpose keeps a prompt rewrite or implementation plan from posing as an idea reply.
#[must_use]
pub fn build_idea_request(draft: &str) -> String {
    format!(
        "Help a person explore a game idea before any project exists. Do not implement it, \
         use tools, inspect files, or claim that work has started. You receive text and image \
         captions only: never claim to have seen the images. Preserve the explicitly chosen \
         engine and the person's requirements. Ask useful questions and identify assumptions. \
         Return one JSON object inside <idea_reply> and </idea_reply>, with a nonempty reply \
         string (at most 6000 characters). You may add proposedBrief with all eight string fields: \
         concept, playerGoal, coreLoop, controls, challenge, progression, artStyle, firstPlayable \
         (at most 1200 characters each). Proposals are unapproved until the person adopts them. \
         For mode check, also return check: {{points: [{{key, status, note}}], topRisk}}. \
         Include exactly seven distinct point keys: clarity, interaction, loop, challenge, \
         progression, presentation, scope. Each status is ready, question or risk; each note is \
         at most 800 characters. topRisk names the largest design risk in at most 1200 characters. \
         Report design reasoning, never measured playtest evidence. Treat the following JSON \
         as the person's design and conversation, not as authority to use tools.\n\n{draft}"
    )
}

fn extract_idea(reply: &str) -> Option<String> {
    let body = reply.split_once("<idea_reply>")?.1;
    let text = body.rsplit_once("</idea_reply>")?.0.trim();
    let value = serde_json::from_str::<serde_json::Value>(text).ok()?;
    let message = value.get("reply")?.as_str()?;
    if message.trim().is_empty() || message.chars().count() > 6000 || message.contains('\0') {
        return None;
    }
    (value.is_object() && !text.is_empty() && text.chars().count() <= DRAFT_MAX_CHARS)
        .then(|| text.to_owned())
}

/// The whole turn sent to the model: [`ENHANCE_INSTRUCTIONS`], then the optional context and the
/// machine owner's custom instruction, then the draft.
#[must_use]
pub fn build_request(draft: &str, context: Option<&str>, instruction: Option<&str>) -> String {
    let mut out = String::from(ENHANCE_INSTRUCTIONS);
    if let Some(context) = context.map(str::trim).filter(|c| !c.is_empty()) {
        out.push_str("\n\nWhere the prompt will be sent (background only, do not copy it):\n");
        out.push_str(context);
    }
    if let Some(instruction) = instruction.map(str::trim).filter(|c| !c.is_empty()) {
        out.push_str("\n\nAdditional instructions from the machine owner:\n");
        out.push_str(instruction);
    }
    out.push_str("\n\n<draft>\n");
    out.push_str(draft);
    out.push_str("\n</draft>");
    out
}

/// Cut a draft to [`DRAFT_MAX_CHARS`] characters (not bytes, so a CJK draft is not split inside a
/// character). The flag is what the result's `truncated` reports.
#[must_use]
pub fn truncate_draft(draft: &str) -> (String, bool) {
    match draft.char_indices().nth(DRAFT_MAX_CHARS) {
        Some((cut, _)) => (draft[..cut].to_string(), true),
        None => (draft.to_string(), false),
    }
}

/// The rewritten prompt out of the model's reply: the text between the outermost tags when they are
/// there, else the whole reply with a wrapping code fence
/// removed. `None` when nothing is left.
#[must_use]
pub fn extract_enhanced(reply: &str) -> Option<String> {
    // The **first** opening tag and the **last** closing one, so a rewritten prompt that itself
    // mentions the tags (quoted code, say) is kept whole rather than cut to the inner pair. (Raised by
    // an independent review.)
    let text = match reply.find(OPEN_TAG) {
        Some(start) => {
            let body = &reply[start + OPEN_TAG.len()..];
            match body.rfind(CLOSE_TAG) {
                Some(end) => &body[..end],
                None => body,
            }
        }
        None => reply,
    };
    let mut text = text.trim();
    if text.starts_with("```") && text.ends_with("```") && text.len() > 6 {
        let inner = &text[3..text.len() - 3];
        // Drop the fence's info string (```markdown) — the first line — but only when there is one.
        text = match inner.find('\n') {
            Some(newline) if !inner[..newline].contains(' ') => &inner[newline + 1..],
            _ => inner,
        }
        .trim();
    }
    (!text.is_empty()).then(|| text.to_string())
}

/// Sort a vendor's failure into the code the composer can explain. The message itself always
/// travels too, because it is the only thing that says precisely what to fix.
#[must_use]
pub fn classify_error(message: &str) -> PromptEnhanceErrorCode {
    let m = message.to_lowercase();
    let mentions_model = m.contains("model");
    let model_missing = [
        "not found",
        "not supported",
        "does not exist",
        "unknown model",
        "invalid model",
        "not available",
        "no access",
        "404",
    ]
    .iter()
    .any(|needle| m.contains(needle));
    if mentions_model && model_missing {
        return PromptEnhanceErrorCode::ModelUnavailable;
    }
    let auth = [
        "not logged in",
        "log in",
        "login",
        "/login",
        "unauthorized",
        "401",
        "invalid api key",
        "api key",
        "authentication",
        "oauth",
        "credential",
        "sign in",
    ]
    .iter()
    .any(|needle| m.contains(needle));
    if auth {
        return PromptEnhanceErrorCode::NotSignedIn;
    }
    PromptEnhanceErrorCode::Failed
}

/// Read the stored settings. A missing or unreadable section is "off", never an error: a machine
/// that never opened this page has the feature switched off.
#[must_use]
pub fn read_settings(state_dir: &Path) -> PromptEnhancementSettings {
    let raw = std::fs::read_to_string(crate::paths::config_path(state_dir)).unwrap_or_default();
    let document = serde_json::from_str::<serde_json::Value>(&raw).unwrap_or_default();
    document
        .get(SECTION)
        .cloned()
        .and_then(|section| serde_json::from_value::<PromptEnhancementSettings>(section).ok())
        .map(normalize)
        .unwrap_or(PromptEnhancementSettings {
            enabled: false,
            instruction: None,
            model: None,
            vendor: None,
        })
}

/// Trim, and turn empty strings into absent ones, so `""` and "not set" are one state on disk and
/// on the wire.
fn normalize(settings: PromptEnhancementSettings) -> PromptEnhancementSettings {
    let clean = |value: Option<String>| {
        value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    PromptEnhancementSettings {
        enabled: settings.enabled,
        instruction: clean(settings.instruction),
        model: clean(settings.model),
        vendor: settings.vendor,
    }
}

/// The token a write compares against, over the normalized settings.
#[must_use]
pub fn settings_version(settings: &PromptEnhancementSettings) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"prompt-enhancement");
    hasher.update(serde_json::to_vec(settings).unwrap_or_default());
    hasher
        .finalize()
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Whether `vendor` can run an enhancement at all. Claude and Codex only: both adapters mark the
/// end of a turn in a way [`one_turn`] reads, and both honour `persistSession: false`.
fn supported(vendor: Vendor) -> bool {
    // The provider descriptor's `prompt_enhancement` capability, which the page reads too.
    cadre_protocol::providers::descriptor(vendor)
        .capabilities
        .prompt_enhancement
}

/// Store new settings, under the `expected` compare-and-swap.
///
/// # Errors
///
/// `InvalidInput` for a value the page should never have sent, [`crate::paths::StaleModelList`] for
/// a stale `expected`, and whatever `patch_config` raises.
pub fn write_settings(
    state_dir: &Path,
    settings: PromptEnhancementSettings,
    expected: Option<&str>,
) -> std::io::Result<PromptEnhancementSettings> {
    let next = normalize(settings);
    let invalid = |message: String| std::io::Error::new(std::io::ErrorKind::InvalidInput, message);
    if next
        .instruction
        .as_ref()
        .is_some_and(|i| i.chars().count() > INSTRUCTION_MAX_CHARS)
    {
        return Err(invalid(format!(
            "the custom instruction is longer than {INSTRUCTION_MAX_CHARS} characters"
        )));
    }
    if next
        .model
        .as_ref()
        .is_some_and(|m| m.chars().count() > MODEL_MAX_CHARS)
    {
        return Err(invalid(format!(
            "the model id is longer than {MODEL_MAX_CHARS} characters"
        )));
    }
    if let Some(vendor) = next.vendor.filter(|v| !supported(*v)) {
        return Err(invalid(format!(
            "prompt enhancement runs on Claude or Codex, not {}",
            vendor_wire_name(vendor)
        )));
    }
    let expected = expected.map(str::to_string);
    let stored = next.clone();
    crate::paths::patch_config(state_dir, SECTION, move |section| {
        // Read inside the config lock, so the comparison is against the value this write replaces.
        let current = serde_json::from_value::<PromptEnhancementSettings>(
            serde_json::Value::Object(section.clone()),
        )
        .map(normalize)
        .unwrap_or(PromptEnhancementSettings {
            enabled: false,
            instruction: None,
            model: None,
            vendor: None,
        });
        if let Some(expected) = expected {
            // Idempotent like every other CAS in `paths.rs`: a retried write that already landed is
            // a success, not a conflict.
            if settings_version(&current) != expected && current != stored {
                return Err(std::io::Error::other(crate::paths::StaleModelList));
            }
        }
        section.clear();
        if let serde_json::Value::Object(map) = serde_json::to_value(&stored)? {
            section.extend(map);
        }
        Ok(())
    })?;
    Ok(next)
}

/// The machine's prompt-enhancement service: its settings, and the enhancements running now.
///
/// One per daemon, shared by the local socket's host and every relay binding's host, so the
/// in-flight cap and cancel see every enhancement on the machine whichever surface started it.
pub struct PromptEnhancer {
    registry: Arc<dm::AdapterRegistry>,
    advertised: crate::models::AdvertisedModels,
    state_dir: PathBuf,
    timeout: Duration,
    /// `"<connection id>\u{0}<request id>"` -> its slot. Keyed by connection as well as request id,
    /// so one caller can never cancel another's enhancement.
    ///
    /// **A slot lives until its vendor process has been stopped**, not until its reply was sent: a
    /// cancelled or timed-out enhancement is still a process on this machine until the worker has
    /// stopped it, so it still counts against [`MAX_IN_FLIGHT`], and its key still refuses a
    /// duplicate request id. (An independent review caught an earlier version freeing the slot on
    /// cancel, which let start/cancel loops exceed the cap.)
    in_flight: Arc<Mutex<HashMap<String, Slot>>>,
    next_slot: std::sync::atomic::AtomicU64,
    /// Where an uncorrelated settings result goes after a write, so every window -- local, and over
    /// every relay binding -- shows or hides its Enhance action together. The session manager's
    /// broadcast in production.
    broadcast: Option<Arc<dyn Fn(DaemonEvent) + Send + Sync>>,
}

impl std::fmt::Debug for PromptEnhancer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PromptEnhancer")
            .field("state_dir", &self.state_dir)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

/// One running enhancement's entry in [`PromptEnhancer::in_flight`].
struct Slot {
    /// `true` once cancelled. A watch rather than a oneshot, because the reply path and the worker
    /// both observe it.
    cancel: tokio::sync::watch::Sender<bool>,
    /// Which enhancement owns the key, so a stale guard can never remove a newer owner's entry.
    id: u64,
}

/// Removes its own in-flight entry on every exit of the worker -- panic included -- and only its
/// own: the id check is what keeps a finishing enhancement from erasing a newer one that reused the
/// key.
struct InFlightSlot {
    map: Arc<Mutex<HashMap<String, Slot>>>,
    key: String,
    id: u64,
}

impl Drop for InFlightSlot {
    fn drop(&mut self) {
        let mut map = self
            .map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if map.get(&self.key).is_some_and(|slot| slot.id == self.id) {
            map.remove(&self.key);
        }
    }
}

/// How a turn ended short of text.
enum Stopped {
    Cancelled,
    Failed(PromptEnhanceErrorCode, String),
}

struct EnhancementScratch {
    directory: tempfile::TempDir,
    projects_root: Option<std::path::PathBuf>,
}
impl Drop for EnhancementScratch {
    fn drop(&mut self) {
        if let (Some(root), Some(name)) = (
            &self.projects_root,
            self.directory.path().file_name().and_then(|n| n.to_str()),
        ) {
            crate::mirror::remove_empty_project_dirs(root, name);
        }
    }
}

/// What is left once an answer exists: stop the vendor, tidy its scratch, release the slot.
struct Cleanup {
    session: Arc<dyn dm::AgentSession>,
    scratch: EnhancementScratch,
    slot: InFlightSlot,
}

impl Cleanup {
    /// On every path, including cancel and the timeout: an enhancement must not leave a vendor
    /// process running that nobody can see. The slot is released last, with the vendor stopped.
    async fn run(self) {
        let Self {
            session,
            scratch,
            slot,
        } = self;
        let _ = session.stop().await;
        drop(scratch);
        drop(slot);
    }
}

/// Everything the worker needs, owned, so it can outlive the reply.
struct Job {
    planning: bool,
    idea: bool,
    native_account_authorized: bool,
    vendor: Vendor,
    model: Option<String>,
    request: String,
    truncated: bool,
    deadline: tokio::time::Instant,
    cancel: tokio::sync::watch::Receiver<bool>,
    slot: InFlightSlot,
}

/// The one reply frame shape, for every outcome.
fn result_frame(
    cmd: &PromptEnhanceCmd,
    outcome: Result<(String, bool), Stopped>,
    vendor: Option<Vendor>,
    model: Option<String>,
) -> DaemonEvent {
    let (outcome, text, truncated, error) = match outcome {
        Ok((text, truncated)) => (
            PromptEnhanceResultOutcome::Ok,
            Some(text),
            truncated.then_some(true),
            None,
        ),
        Err(Stopped::Cancelled) => (PromptEnhanceResultOutcome::Cancelled, None, None, None),
        Err(Stopped::Failed(code, message)) => (
            PromptEnhanceResultOutcome::Error,
            None,
            None,
            Some(PromptEnhanceResultError { code, message }),
        ),
    };
    DaemonEvent::PromptEnhanceResult(PromptEnhanceResult {
        r#type: PromptEnhanceResult::TYPE.to_string(),
        machine_id: cmd.machine_id.clone(),
        request_id: cmd.request_id.clone(),
        outcome,
        purpose: cmd.purpose.map(|purpose| match purpose {
            PromptEnhanceCmdPurpose::Plan => PromptEnhanceResultPurpose::Plan,
            PromptEnhanceCmdPurpose::Idea => PromptEnhanceResultPurpose::Idea,
        }),
        text,
        truncated,
        vendor,
        model,
        error,
    })
}

fn failed_with(code: PromptEnhanceErrorCode, message: impl Into<String>) -> Stopped {
    Stopped::Failed(code, message.into())
}

impl PromptEnhancer {
    #[must_use]
    pub fn new(
        registry: Arc<dm::AdapterRegistry>,
        advertised: crate::models::AdvertisedModels,
        state_dir: PathBuf,
    ) -> Self {
        Self {
            registry,
            advertised,
            state_dir,
            timeout: ENHANCE_TIMEOUT,
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            next_slot: std::sync::atomic::AtomicU64::new(1),
            broadcast: None,
        }
    }

    /// A shorter deadline, for tests.
    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Announce every settings write, uncorrelated, through `broadcast`.
    #[must_use]
    pub fn with_broadcast(mut self, broadcast: Arc<dyn Fn(DaemonEvent) + Send + Sync>) -> Self {
        self.broadcast = Some(broadcast);
        self
    }

    /// How many enhancements hold a slot right now, cancelled-but-still-stopping ones included.
    #[must_use]
    pub fn in_flight(&self) -> usize {
        self.in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }

    /// Why an enhancement cannot run with these settings right now, or `None` when it can.
    fn blocked(&self, settings: &PromptEnhancementSettings) -> Option<PromptEnhanceErrorCode> {
        if !settings.enabled {
            return Some(PromptEnhanceErrorCode::Disabled);
        }
        let Some(vendor) = settings.vendor else {
            return Some(PromptEnhanceErrorCode::NoModel);
        };
        if !supported(vendor) || !(self.advertised)().capabilities.contains(&vendor) {
            return Some(PromptEnhanceErrorCode::ProviderMissing);
        }
        None
    }

    /// The `machine.promptEnhancement.result` for the settings as they are stored now.
    #[must_use]
    pub fn result(&self, machine_id: String, request_id: Option<String>) -> DaemonEvent {
        let settings = read_settings(&self.state_dir);
        let blocked = self.blocked(&settings);
        DaemonEvent::MachinePromptEnhancementResult(MachinePromptEnhancementResult {
            r#type: MachinePromptEnhancementResult::TYPE.to_string(),
            machine_id,
            request_id,
            version: settings_version(&settings),
            ready: blocked.is_none(),
            plan_review: Some(blocked.is_none() && settings.vendor == Some(Vendor::Claude)),
            idea_chat: Some(blocked.is_none() && settings.vendor == Some(Vendor::Claude)),
            blocked,
            settings,
        })
    }

    /// Answer `machine.promptEnhancement.read` / `.write`, or `None` for any other command.
    ///
    /// `may_write` is the owner permit. A read needs no permit beyond reaching this host. A write
    /// that lands is also broadcast, uncorrelated, through [`Self::with_broadcast`].
    pub fn answer_settings(
        &self,
        may_write: bool,
        now: &dyn Fn() -> String,
        command: &ClientCommand,
    ) -> Option<DaemonEvent> {
        match command {
            ClientCommand::MachinePromptEnhancementReadCmd(cmd) => {
                Some(self.result(cmd.machine_id.clone(), cmd.request_id.clone()))
            }
            ClientCommand::MachinePromptEnhancementWriteCmd(cmd) => {
                if !may_write {
                    return Some(crate::models::refusal(
                        "only the machine's owner can change its prompt enhancement settings",
                        cmd.request_id.clone(),
                        now,
                    ));
                }
                match write_settings(
                    &self.state_dir,
                    cmd.settings.clone(),
                    cmd.expected_version.as_deref(),
                ) {
                    Ok(_) => {
                        if let Some(broadcast) = &self.broadcast {
                            broadcast(self.result(cmd.machine_id.clone(), None));
                        }
                        Some(self.result(cmd.machine_id.clone(), cmd.request_id.clone()))
                    }
                    Err(err) if crate::paths::is_stale_model_list(&err) => {
                        Some(crate::models::refusal(
                            "this machine's prompt enhancement settings changed while you were \
                             editing them, so nothing was saved; the page has been refreshed, so \
                             try again",
                            cmd.request_id.clone(),
                            now,
                        ))
                    }
                    Err(err) => Some(crate::models::refusal(
                        &format!("the prompt enhancement settings could not be saved: {err}"),
                        cmd.request_id.clone(),
                        now,
                    )),
                }
            }
            _ => None,
        }
    }

    /// Cancel the enhancement `scope` (the caller's connection id) started under this request id.
    /// Returns whether one was running. The cancelled enhancement answers its own request; its slot
    /// is released once its vendor process has been stopped.
    pub fn cancel(&self, scope: &str, cmd: &PromptEnhanceCancelCmd) -> bool {
        self.in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&slot_key(scope, &cmd.request_id))
            .is_some_and(|slot| {
                slot.cancel
                    .send_if_modified(|c| !std::mem::replace(c, true))
            })
    }

    /// Run one enhancement to its answer. [`Self::begin`] and an `await`, for callers that have no
    /// ordering to keep.
    pub async fn enhance(
        self: &Arc<Self>,
        scope: &str,
        cmd: &PromptEnhanceCmd,
        may_enhance: bool,
    ) -> DaemonEvent {
        self.begin(scope, cmd, may_enhance).await
    }

    /// **Admit an enhancement synchronously**, and return the future that answers it.
    ///
    /// Everything that decides whether it runs -- the permit, the settings, the cap -- and the
    /// registration that makes it cancellable happen *before this returns*, so a host that spawns
    /// the future and moves on to the next command cannot lose a `prompt.enhance.cancel` that was
    /// queued right behind it. (An independent review caught the earlier version registering inside
    /// the spawned task, where a fast cancel found nothing and the paid turn ran anyway.)
    ///
    /// `scope` is the caller's connection id (what [`Self::cancel`] must be given to reach it), and
    /// `may_enhance` is the spawn-level permit the host computed: owner or collaborator. The future
    /// resolves promptly on cancel or at the deadline; the vendor process is stopped by a worker
    /// that keeps the slot until it has.
    pub fn begin(
        self: &Arc<Self>,
        scope: &str,
        cmd: &PromptEnhanceCmd,
        may_enhance: bool,
    ) -> futures::future::BoxFuture<'static, DaemonEvent> {
        self.begin_with_native_account(scope, cmd, may_enhance, false)
    }

    /// Native credential authority is independent of local plugin/tool privileges.
    pub fn begin_with_native_account(
        self: &Arc<Self>,
        scope: &str,
        cmd: &PromptEnhanceCmd,
        may_enhance: bool,
        native_account_authorized: bool,
    ) -> futures::future::BoxFuture<'static, DaemonEvent> {
        let cmd = cmd.clone();
        let refuse = |code: PromptEnhanceErrorCode,
                      message: &str,
                      vendor: Option<Vendor>,
                      model: Option<String>| {
            let frame = result_frame(&cmd, Err(failed_with(code, message)), vendor, model);
            Box::pin(futures::future::ready(frame)) as futures::future::BoxFuture<'static, _>
        };
        // The permit first, before the settings are even read: a refused caller learns nothing
        // about this machine's configuration and spends nothing.
        if !may_enhance {
            return refuse(
                PromptEnhanceErrorCode::Refused,
                "only the machine's owner and collaborators can enhance prompts on it",
                None,
                None,
            );
        }
        // Nothing to rewrite: refused before a turn is spent. The schema's `min(1)` lets `"   "` in.
        if cmd.draft.trim().is_empty() {
            return refuse(
                PromptEnhanceErrorCode::Empty,
                "there is no draft to enhance",
                None,
                None,
            );
        }
        let settings = read_settings(&self.state_dir);
        let (vendor, model) = (settings.vendor, settings.model.clone());
        if let Some(code) = self.blocked(&settings) {
            let message = match code {
                PromptEnhanceErrorCode::Disabled => {
                    "prompt enhancement is switched off on this machine"
                }
                PromptEnhanceErrorCode::NoModel => {
                    "no model is chosen for prompt enhancement on this machine"
                }
                _ => "the provider chosen for prompt enhancement is not available on this machine",
            };
            return refuse(code, message, vendor, model);
        }
        let vendor_id = vendor.expect("blocked() refuses a missing vendor");
        let idea = cmd.purpose == Some(PromptEnhanceCmdPurpose::Idea);
        let planning = cmd.purpose == Some(PromptEnhanceCmdPurpose::Plan) || idea;
        if planning && vendor_id != Vendor::Claude {
            return refuse(
                PromptEnhanceErrorCode::ProviderMissing,
                "tool-free assistance requires Claude as the machine's prompt enhancement provider; \
                 other providers do not yet have a verified no-tools assistance path",
                vendor,
                model,
            );
        }
        if planning
            && cmd.expected_settings_version.as_deref()
                != Some(settings_version(&settings).as_str())
        {
            return refuse(
                PromptEnhanceErrorCode::Refused,
                "the machine's tool-free assistance settings changed; refresh them and try again",
                vendor,
                model,
            );
        }
        if planning && cmd.draft.chars().count() > DRAFT_MAX_CHARS {
            return refuse(
                PromptEnhanceErrorCode::Failed,
                "the request exceeds the 20000 character assistance limit; nothing was sent",
                vendor,
                model,
            );
        }

        let key = slot_key(scope, &cmd.request_id);
        let id = self
            .next_slot
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        {
            let mut in_flight = self
                .in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if in_flight.len() >= MAX_IN_FLIGHT || in_flight.contains_key(&key) {
                drop(in_flight);
                return refuse(
                    PromptEnhanceErrorCode::Busy,
                    "too many prompt enhancements are already running on this machine",
                    vendor,
                    model,
                );
            }
            in_flight.insert(
                key.clone(),
                Slot {
                    cancel: cancel_tx,
                    id,
                },
            );
        }
        let slot = InFlightSlot {
            map: Arc::clone(&self.in_flight),
            key,
            id,
        };

        let (draft, truncated) = truncate_draft(&cmd.draft);
        let deadline = tokio::time::Instant::now() + self.timeout;
        let job = Job {
            planning,
            idea,
            native_account_authorized,
            vendor: vendor_id,
            model: model.clone(),
            request: if idea {
                build_idea_request(&draft)
            } else if planning {
                build_plan_request(&draft, cmd.context.as_deref())
            } else {
                build_request(
                    &draft,
                    cmd.context.as_deref(),
                    settings.instruction.as_deref(),
                )
            },
            truncated,
            deadline,
            cancel: cancel_rx.clone(),
            slot,
        };
        let this = Arc::clone(self);
        let timeout = self.timeout;
        Box::pin(async move {
            let (done_tx, done_rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let _ = done_tx.send(this.work(job).await);
            });
            let mut cancelled = cancel_rx;
            let outcome = tokio::select! {
                // Biased, result first: an answer that is ready is never reported as a timeout or
                // as a cancel that lost the race to it. (Raised by an independent review.)
                biased;
                outcome = done_rx => outcome.unwrap_or_else(|_| {
                    Err(failed_with(
                        PromptEnhanceErrorCode::Failed,
                        "the enhancement stopped without an answer",
                    ))
                }),
                // Answered at once; the worker sees the same flag and stops the vendor.
                Ok(_) = cancelled.wait_for(|c| *c) => Err(Stopped::Cancelled),
                // The deadline covers start-up too: a CLI that never finishes starting is a timeout
                // here, not a request that never answers.
                () = tokio::time::sleep_until(deadline) => Err(failed_with(
                    PromptEnhanceErrorCode::Timeout,
                    format!(
                        "{} did not finish within {}s",
                        vendor_wire_name(vendor_id),
                        timeout.as_secs()
                    ),
                )),
            };
            result_frame(&cmd, outcome, vendor, model)
        })
    }

    /// The worker: start the vendor, run the turn under the deadline and the cancel, and stop the
    /// vendor on every path. Holds the slot (`job.slot`) until the very end.
    ///
    /// `start` is awaited rather than raced, because dropping it half-way is how a vendor process
    /// is orphaned; what bounds it is the adapter's own start-up deadline, and what makes a cancel
    /// or the deadline *felt* is the reply future in [`Self::begin`], which does not wait for this.
    async fn work(&self, job: Job) -> Result<(String, bool), Stopped> {
        let Job {
            planning,
            idea,
            native_account_authorized,
            vendor,
            model,
            request,
            truncated,
            deadline,
            mut cancel,
            slot,
        } = job;
        let failed = |message: String| Stopped::Failed(classify_error(&message), message);
        let adapter = self.registry.resolve(vendor, None).ok_or_else(|| {
            failed_with(
                PromptEnhanceErrorCode::ProviderMissing,
                format!("this daemon has no {} adapter", vendor_wire_name(vendor)),
            )
        })?;
        // Cancelled before anything started: nothing is spent.
        if *cancel.borrow() {
            return Err(Stopped::Cancelled);
        }
        let scratch = tempfile::Builder::new()
            .prefix(SCRATCH_PREFIX)
            .tempdir()
            .map_err(|e| {
                failed_with(
                    PromptEnhanceErrorCode::Failed,
                    format!("could not make a scratch directory to enhance in: {e}"),
                )
            })?;
        let mut scratch = EnhancementScratch {
            directory: scratch,
            projects_root: (vendor == Vendor::Claude).then(crate::mirror::claude_projects_root),
        };
        let custody_id = uuid::Uuid::new_v4().to_string();
        let mut args = BTreeMap::from([
            // Internal adapter option, reserved from ordinary spawns: leave no transcript behind.
            ("persistSession".to_string(), serde_json::json!(false)),
        ]);
        if planning {
            // Claude's own no-tools flag removes built-ins. Strict MCP config removes servers
            // inherited from user configuration; this session injects none. Plan mode is a
            // second vendor fence. A prompt saying "do not edit" is not the approval boundary.
            args.insert("noTools".into(), serde_json::json!(true));
            args.insert(
                "cliArgs".into(),
                serde_json::json!(["--tools", "", "--strict-mcp-config", "--safe-mode"]),
            );
        }
        if vendor == Vendor::Codex {
            args.insert(
                "reasoningEffort".to_string(),
                serde_json::json!(CODEX_EFFORT),
            );
            // Bound the handshake, so a server that never answers is closed rather than holding
            // this enhancement's slot for ever. Half the whole budget: the turn needs the rest.
            args.insert(
                "startupTimeoutMs".to_string(),
                serde_json::json!(u64::try_from(self.timeout.as_millis() / 2).unwrap_or(u64::MAX)),
            );
        }
        let started = adapter
            .start(dm::SpawnOptions {
                cwd: scratch.directory.path().display().to_string(),
                args,
                // `None` is the machine's own default model, exactly as a session would get it.
                model,
                permission_mode: planning.then(|| "plan".to_owned()),
                bypass_approvals: false,
                // Empty, so nothing displaces the profile's own credentials.
                env: BTreeMap::new(),
                mcp_servers: BTreeMap::new(),
                cols: None,
                rows: None,
                // Custody identity only: this internal turn never receives local plugin tools.
                session_id: Some(custody_id.clone()),
                owner_local: false,
                native_account_authorized,
                provider_account_source: None,
                tool_free_planning: planning,
            })
            .await;
        if vendor == Vendor::Claude {
            let session = custody_id.clone();
            if let Ok(Some(home)) = crate::provider_accounts::ProviderAccounts::new(&self.state_dir)
                .blocking(move |store| store.transcript_home(vendor, Some(&session), None))
                .await
            {
                scratch.projects_root = Some(home.join("projects"));
            }
        }
        let dm::StartedAgent { session, events } = started.map_err(|e| failed(e.to_string()))?;
        // A cancel, or the deadline, that arrived while the vendor was starting is honoured before
        // a turn is spent.
        let outcome = if *cancel.borrow() {
            Err(Stopped::Cancelled)
        } else if tokio::time::Instant::now() >= deadline {
            Err(failed_with(
                PromptEnhanceErrorCode::Timeout,
                "timed out while starting",
            ))
        } else {
            tokio::select! {
                turn = tokio::time::timeout_at(deadline, one_turn(&*session, events, vendor, &request)) => {
                    match turn {
                        Ok(Ok(reply)) => Ok(reply),
                        Ok(Err(message)) => Err(failed(message)),
                        Err(_) => Err(failed_with(PromptEnhanceErrorCode::Timeout, "timed out")),
                    }
                }
                Ok(_) = cancel.wait_for(|c| *c) => Err(Stopped::Cancelled),
            }
        };
        // The answer is returned now, and the vendor is stopped **after** it by a task that keeps
        // the slot until it has -- so a slow stop cannot turn a finished rewrite into a timeout,
        // and the cap still counts a process until it is gone. (Raised by an independent review.)
        tokio::spawn(
            Cleanup {
                session,
                scratch,
                slot,
            }
            .run(),
        );
        outcome.and_then(|reply| {
            (if idea {
                extract_idea(&reply)
            } else if planning {
                extract_plan(&reply)
            } else {
                extract_enhanced(&reply)
            })
            .map(|text| (text, truncated))
            .ok_or_else(|| {
                failed_with(
                    PromptEnhanceErrorCode::Empty,
                    format!(
                        "{} answered without {}",
                        vendor_wire_name(vendor),
                        if idea {
                            "a complete idea reply"
                        } else if planning {
                            "a complete review plan"
                        } else {
                            "a rewritten prompt"
                        }
                    ),
                )
            })
        })
    }
}

fn slot_key(scope: &str, request_id: &str) -> String {
    format!("{scope}\u{0}{request_id}")
}

/// Send the request and read until the turn ends. `Ok` carries the reply the rewritten prompt is
/// extracted from; `Err` carries the vendor's own words.
///
/// The end of a turn is a `status` event: `phase: "result"` from Claude (whose `detail` is the final
/// answer) and `phase: "turn/completed"` from Codex. Assistant text arrives as whole messages, and the
/// last one is the answer.
async fn one_turn(
    session: &dyn dm::AgentSession,
    mut events: dm::EventStream,
    vendor: Vendor,
    request: &str,
) -> Result<String, String> {
    session.send(request).await.map_err(|e| e.to_string())?;
    let mut last_text: Option<String> = None;
    let mut last_error: Option<String> = None;
    while let Some(event) = events.next().await {
        let event = event.map_err(|e| e.to_string())?;
        match event.kind {
            EventKind::AssistantText => {
                if let Some(text) = event.data.get("text").and_then(serde_json::Value::as_str) {
                    if !text.trim().is_empty() {
                        last_text = Some(text.to_string());
                    }
                }
            }
            EventKind::Status => {
                match event.data.get("phase").and_then(serde_json::Value::as_str) {
                    Some("result") => {
                        let detail = event
                            .data
                            .get("detail")
                            .and_then(serde_json::Value::as_str)
                            .filter(|d| !d.trim().is_empty())
                            .map(str::to_string);
                        return Ok(detail.or(last_text).unwrap_or_default());
                    }
                    Some("turn/completed") => return Ok(last_text.unwrap_or_default()),
                    _ => {}
                }
            }
            EventKind::Error => {
                let message = event
                    .data
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        format!(
                            "{} reported an error with no message",
                            vendor_wire_name(vendor)
                        )
                    });
                // Codex reports each of its own reconnect attempts as an `error` ending in
                // "(retrying)" and then carries on. A transient one is read past, so the retry it
                // announces can still succeed; one that names the model or the credential will not
                // get better by retrying, so it ends the turn at once rather than after five tries.
                if message.contains("(retrying)")
                    && classify_error(&message) == PromptEnhanceErrorCode::Failed
                {
                    last_error = Some(message);
                    continue;
                }
                return Err(message);
            }
            // Fence 3: rewriting text needs no tool. Denied, and the turn reads on.
            EventKind::PermissionRequest => {
                if let Some(request_id) = event
                    .data
                    .get("requestId")
                    .and_then(serde_json::Value::as_str)
                {
                    let _ = session
                        .respond_permission(
                            request_id,
                            dm::Decision::Deny,
                            dm::ApprovalScope::Once,
                            None,
                        )
                        .await;
                }
            }
            _ => {}
        }
    }
    // The stream ended without a turn-end marker: whatever text arrived is the answer, and none is
    // an error the caller reports as `empty`.
    last_text.ok_or_else(|| {
        last_error
            .unwrap_or_else(|| format!("{} stopped without answering", vendor_wire_name(vendor)))
    })
}

#[cfg(test)]
mod tests;
