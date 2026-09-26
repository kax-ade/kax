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
    PromptEnhanceCmd, PromptEnhanceErrorCode, PromptEnhanceResult, PromptEnhanceResultError,
    PromptEnhanceResultOutcome, PromptEnhancementSettings, Vendor,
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

/// The rewritten prompt out of the model's reply: the text between the tags when they are there
/// (the last pair, if it wrote more than one), else the whole reply with a wrapping code fence
/// removed. `None` when nothing is left.
#[must_use]
pub fn extract_enhanced(reply: &str) -> Option<String> {
    let text = match reply.rfind(OPEN_TAG) {
        Some(start) => {
            let body = &reply[start + OPEN_TAG.len()..];
            match body.find(CLOSE_TAG) {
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
    matches!(vendor, Vendor::Claude | Vendor::Codex)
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
    /// `"<connection id>\u{0}<request id>"` -> the sender that cancels it. Keyed by connection as
    /// well as request id, so one caller can never cancel another's enhancement.
    in_flight: Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
}

impl std::fmt::Debug for PromptEnhancer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PromptEnhancer")
            .field("state_dir", &self.state_dir)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

/// Removes an in-flight entry on every exit, so a panicking or timed-out enhancement cannot hold a
/// slot of [`MAX_IN_FLIGHT`] forever.
struct InFlightSlot<'a> {
    map: &'a Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
    key: String,
}

impl Drop for InFlightSlot<'_> {
    fn drop(&mut self) {
        self.map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.key);
    }
}

/// How a turn ended short of text.
enum Stopped {
    Cancelled,
    Failed(PromptEnhanceErrorCode, String),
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
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    /// A shorter deadline, for tests.
    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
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
            blocked,
            settings,
        })
    }

    /// Answer `machine.promptEnhancement.read` / `.write`, or `None` for any other command.
    ///
    /// `may_write` is the owner permit. A read needs no permit beyond reaching this host.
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
                    Ok(_) => Some(self.result(cmd.machine_id.clone(), cmd.request_id.clone())),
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
    /// Returns whether one was running. The cancelled enhancement answers its own request.
    pub fn cancel(&self, scope: &str, cmd: &PromptEnhanceCancelCmd) -> bool {
        let sender = self
            .in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&slot_key(scope, &cmd.request_id));
        sender.is_some_and(|sender| sender.send(()).is_ok())
    }

    /// Run one enhancement and return its `prompt.enhance.result`. Never returns without an answer.
    ///
    /// `scope` is the caller's connection id (what [`Self::cancel`] must be given to reach it), and
    /// `may_enhance` is the spawn-level permit the host computed: owner or collaborator.
    pub async fn enhance(
        &self,
        scope: &str,
        cmd: &PromptEnhanceCmd,
        may_enhance: bool,
    ) -> DaemonEvent {
        let answer = |outcome: Result<(String, bool), Stopped>,
                      vendor: Option<Vendor>,
                      model: Option<String>| {
            let (outcome, text, truncated, error) = match outcome {
                Ok((text, truncated)) => (
                    PromptEnhanceResultOutcome::Ok,
                    Some(text),
                    truncated.then_some(true),
                    None,
                ),
                Err(Stopped::Cancelled) => {
                    (PromptEnhanceResultOutcome::Cancelled, None, None, None)
                }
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
                text,
                truncated,
                vendor,
                model,
                error,
            })
        };
        let fail = |code: PromptEnhanceErrorCode, message: &str| {
            Err(Stopped::Failed(code, message.to_string()))
        };

        // The permit first, before the settings are even read: a refused caller learns nothing
        // about this machine's configuration and spends nothing.
        if !may_enhance {
            return answer(
                fail(
                    PromptEnhanceErrorCode::Refused,
                    "only the machine's owner and collaborators can enhance prompts on it",
                ),
                None,
                None,
            );
        }
        // Nothing to rewrite: refused before a turn is spent. The schema's `min(1)` lets `"   "` in.
        if cmd.draft.trim().is_empty() {
            return answer(
                fail(
                    PromptEnhanceErrorCode::Empty,
                    "there is no draft to enhance",
                ),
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
            return answer(fail(code, message), vendor, model);
        }
        let vendor_id = vendor.expect("blocked() refuses a missing vendor");

        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let key = slot_key(scope, &cmd.request_id);
        {
            let mut in_flight = self
                .in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if in_flight.len() >= MAX_IN_FLIGHT || in_flight.contains_key(&key) {
                return answer(
                    fail(
                        PromptEnhanceErrorCode::Busy,
                        "too many prompt enhancements are already running on this machine",
                    ),
                    vendor,
                    model,
                );
            }
            in_flight.insert(key.clone(), cancel_tx);
        }
        let _slot = InFlightSlot {
            map: &self.in_flight,
            key,
        };

        let (draft, truncated) = truncate_draft(&cmd.draft);
        let request = build_request(
            &draft,
            cmd.context.as_deref(),
            settings.instruction.as_deref(),
        );
        let outcome = self
            .run_turn(vendor_id, model.clone(), &request, &mut cancel_rx)
            .await
            .and_then(|reply| {
                extract_enhanced(&reply).ok_or_else(|| {
                    Stopped::Failed(
                        PromptEnhanceErrorCode::Empty,
                        format!(
                            "{} answered without a rewritten prompt",
                            vendor_wire_name(vendor_id)
                        ),
                    )
                })
            })
            .map(|text| (text, truncated));
        answer(outcome, vendor, model)
    }

    /// Start the vendor, run the turn under the deadline and the cancel, and stop the vendor on
    /// every path. Structured like `provider_probe::spend_a_turn`, for the leak its comments name:
    /// the deadline wraps the turn, never the whole function, so `stop` cannot be skipped.
    async fn run_turn(
        &self,
        vendor: Vendor,
        model: Option<String>,
        request: &str,
        cancel: &mut tokio::sync::oneshot::Receiver<()>,
    ) -> Result<String, Stopped> {
        let failed = |message: String| Stopped::Failed(classify_error(&message), message);
        let adapter = self.registry.resolve(vendor, None).ok_or_else(|| {
            Stopped::Failed(
                PromptEnhanceErrorCode::ProviderMissing,
                format!("this daemon has no {} adapter", vendor_wire_name(vendor)),
            )
        })?;
        let scratch = tempfile::Builder::new()
            .prefix(SCRATCH_PREFIX)
            .tempdir()
            .map_err(|e| {
                Stopped::Failed(
                    PromptEnhanceErrorCode::Failed,
                    format!("could not make a scratch directory to enhance in: {e}"),
                )
            })?;
        let mut args = BTreeMap::from([
            // Internal adapter option, reserved from ordinary spawns: leave no transcript behind.
            ("persistSession".to_string(), serde_json::json!(false)),
        ]);
        if vendor == Vendor::Codex {
            args.insert(
                "reasoningEffort".to_string(),
                serde_json::json!(CODEX_EFFORT),
            );
        }
        let started = adapter
            .start(dm::SpawnOptions {
                cwd: scratch.path().display().to_string(),
                args,
                // `None` is the machine's own default model, exactly as a session would get it.
                model,
                permission_mode: None,
                // Empty, so nothing displaces the profile's own credentials.
                env: BTreeMap::new(),
                mcp_servers: BTreeMap::new(),
                cols: None,
                rows: None,
            })
            .await
            .map_err(|e| failed(e.to_string()))?;
        let dm::StartedAgent { session, events } = started;
        // A cancel that arrived while the vendor was starting is honoured before a turn is spent.
        let outcome = if cancel.try_recv().is_ok() {
            Err(Stopped::Cancelled)
        } else {
            tokio::select! {
                turn = tokio::time::timeout(self.timeout, one_turn(&*session, events, vendor, request)) => {
                    match turn {
                        Ok(Ok(reply)) => Ok(reply),
                        Ok(Err(message)) => Err(failed(message)),
                        Err(_) => Err(Stopped::Failed(
                            PromptEnhanceErrorCode::Timeout,
                            format!(
                                "{} did not finish within {}s",
                                vendor_wire_name(vendor),
                                self.timeout.as_secs()
                            ),
                        )),
                    }
                }
                // Only an actual send is a cancel. The sender is dropped without sending when the
                // slot is cleared, but that happens after this select has finished.
                Ok(()) = &mut *cancel => Err(Stopped::Cancelled),
            }
        };
        // On every path, including cancel and the timeout: an enhancement must not leave a vendor
        // process running that nobody can see.
        let _ = session.stop().await;
        if vendor == Vendor::Claude {
            if let Some(name) = scratch.path().file_name().and_then(|n| n.to_str()) {
                remove_empty_project_dirs(&crate::mirror::claude_projects_root(), name);
            }
        }
        drop(scratch);
        outcome
    }
}

/// Remove the project directory Claude creates for an enhancement's scratch cwd, **if it holds no
/// file**.
///
/// Measured with Claude Code 2.1.280: `--no-session-persistence` writes no transcript, but the CLI
/// still creates `~/.claude/projects/<sanitized cwd>/memory/`, empty. Nothing lists it as a chat
/// (there is no `.jsonl`), but one empty directory per enhancement is litter in the user's Claude
/// folder. Matched by the scratch directory's name, which ends in six random characters, and only
/// removed when the whole tree is directories: a file in it would be the vendor's, and not ours to
/// delete. Best effort; a failure here costs nothing but the litter.
fn remove_empty_project_dirs(projects_root: &Path, scratch_name: &str) {
    fn holds_a_file(dir: &Path) -> bool {
        std::fs::read_dir(dir).map_or(true, |entries| {
            entries.flatten().any(|entry| match entry.file_type() {
                Ok(kind) if kind.is_dir() => holds_a_file(&entry.path()),
                _ => true,
            })
        })
    }
    let Ok(entries) = std::fs::read_dir(projects_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ours = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(scratch_name));
        if ours && path.is_dir() && !holds_a_file(&path) {
            let _ = std::fs::remove_dir_all(&path);
        }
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
