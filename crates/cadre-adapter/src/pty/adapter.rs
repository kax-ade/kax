//! `pty` mode: the real vendor CLI under a daemon-owned PTY (design §3.1).
//!
//! **Not a new subsystem.** It is the mirror subsystem with ownership added — the two channels are
//! exactly the ones §3.1 names:
//!
//! - **PTY bytes** → [`crate::AgentSession::pty`], a display channel, never the log (invariant I4);
//! - **transcript JSONL tail** → normalized events, through the *same* `claude-tail` normalizer a
//!   read-only mirror uses.
//!
//! What ownership buys is everything §3.4 is about: because `cadred` launched the process it holds
//! the PTY master, so `send()` works, the turn lease can arbitrate every writer, and there is no
//! discovery race — the daemon passes `--session-id` instead of guessing which file appeared.
//!
//! # What it costs: §3.2, and it is the single biggest difference from `sdk` mode
//!
//! **Structured events are turn-granular here.** `--output-format stream-json` is what produces a
//! token-by-token event stream, and it requires `--print`, which is mutually exclusive with a TUI.
//! So a `pty` binding cannot have both a terminal and a streaming structured log, and it takes the
//! terminal. What the chat view gets instead is the transcript file, which the CLI writes **when a
//! turn is complete** — measured: the JSONL does not exist at all before the first turn, then
//! appears within ~450 ms of a submit, and the normalized `user_message` reaches the tail ~400 ms
//! after that.
//!
//! Concretely, the costs, so nobody re-derives them from a stalled UI:
//!
//! - **No token streaming in the chat view.** An assistant reply appears whole, at the end of the
//!   turn, rather than growing. The *terminal* still streams, byte for byte, so a viewer watching
//!   the PTY sees progress the chat view does not.
//! - **A long turn looks idle in the chat view.** Tool calls and results land in the transcript as
//!   they happen, so it is not silent for the whole turn — but there is nothing between them.
//! - **The structure channel can be silently absent.** A transcript that is never written (see
//!   [`STRIPPED_CHILD_ENV`]) leaves a healthy-looking terminal beside an empty chat view, which is
//!   why [`DEFAULT_TRANSCRIPT_SILENCE_MS`] exists and says so out loud.
//! - **`sessionScopedApprovals` is unavailable** (see [`super::SessionApprovals::respond`]).
//!
//! What it does *not* cost, any more: approvals. §8.1 said they are answered inside the TUI so
//! `respond_permission` had nothing to answer. A `PreToolUse` hook restores exactly that
//! interception point — same `tool_use_id`, blocking, honoured against `bypassPermissions`.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, SessionMode, Vendor};
use serde_json::json;

use super::approval_gate::PtyApprovalGate;
use super::approval_hook::{
    approval_hook_settings, ApprovalHookSettings, DEFAULT_APPROVAL_DEADLINE_MS,
    DEFAULT_HOOK_TIMEOUT_S, DEFAULT_SHIM_DEADLINE_MS, MIN_DEADLINE_MARGIN_MS,
};
use super::process::{spawn_pty, PtyHandle, SpawnPtyOptions};
use super::session_approvals::SessionApprovals;
use crate::availability::AdapterAvailability;
use crate::claude::executable::resolve_claude_executable;
use crate::claude_tail::normalize::normalize_claude_transcript_line;
use crate::mirror::tail::{FileTailer, FileTailerOptions};
use crate::mirror::TranscriptNormalizeOptions;
use crate::path_search::{PathSearchDeps, SpawnVia};
use crate::queue::{self, EventSink, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    PtyChannel, SpawnOptions,
};

/// Default terminal geometry. `packages/protocol/src/pty.ts`'s `DEFAULT_PTY_COLS`/`_ROWS`.
///
/// Restated here rather than imported because the protocol *artifact* carries message shapes and
/// these two are constants beside them, so `cadre-protocol`'s generated module has no place to put
/// them. The exposure is the one `schema/README.md` records for every hand-maintained pair, and it
/// is stated rather than mitigated.
pub const DEFAULT_PTY_COLS: u16 = 80;
pub const DEFAULT_PTY_ROWS: u16 = 24;

/// Environment variables removed from the child's inherited environment.
///
/// `CLAUDE_CODE_CHILD_SESSION=1` is the marker Claude Code sets for processes it spawns inside one
/// of its own sessions, and a CLI that sees it **turns transcript saving off** — measured, from a
/// live wrapper launch: the TUI came up with *"Transcript saving is off — inherited
/// CLAUDE_CODE_CHILD_SESSION marker · restart with CLAUDE_CODE_FORCE_SESSION_PERSISTENCE"* on its
/// status line. In `pty` mode the transcript is not a nice-to-have, it is the **only** structure
/// channel there is (§3.1, invariant I4), so inheriting that marker silently costs every chat view
/// its entire event stream while the terminal looks perfectly healthy.
///
/// The daemon inherits its own environment from whoever started it, so this is not hypothetical: a
/// developer who runs `cadre up` from inside a Claude Code session hands the marker to every
/// session they subsequently wrap.
///
/// Removed rather than answered with `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE`: the marker is simply
/// false here — a daemon-owned interactive CLI is not a subprocess turn of another session — and
/// overriding the consequence would also override a user who set the force flag off deliberately.
///
/// Deliberately *not* stripped: `CLAUDE_CODE_SESSION_ID`, which names the launching session. It is
/// equally untrue for the child, but nothing observed depends on it, and a list of "variables that
/// look wrong" is a list that grows without evidence.
pub const STRIPPED_CHILD_ENV: &[&str] = &["CLAUDE_CODE_CHILD_SESSION"];

/// The child's environment: the daemon's, minus the markers above, plus the binding's overrides.
#[must_use]
pub fn pty_child_env(
    base: &std::collections::BTreeMap<String, String>,
    overrides: &std::collections::BTreeMap<String, String>,
) -> std::collections::BTreeMap<String, String> {
    // Merged over the daemon's own, exactly as the SDK adapter does: handing the child a bare
    // `{ANTHROPIC_BASE_URL}` would strip PATH and its credentials.
    let mut env = base.clone();
    env.extend(overrides.iter().map(|(k, v)| (k.clone(), v.clone())));
    // Compared case-insensitively, because Windows environment names are: the block carries
    // whatever case the environment happened to use, so an exact-match removal would leave
    // `Claude_Code_Child_Session` in place — and the child would read it back under the canonical
    // name and disable its transcript anyway.
    let stripped: Vec<String> = STRIPPED_CHILD_ENV.iter().map(|n| n.to_lowercase()).collect();
    env.retain(|name, _| !stripped.contains(&name.to_lowercase()));
    env
}

/// The CLI invocation for a binding, so the flag mapping is testable without launching anything.
///
/// `settings` is appended **after** `cli_args`, and that ordering is a security property rather
/// than a style. `cli_args` is the caller's verbatim escape hatch; a `--settings` in it that landed
/// after CADRE's would replace the approval hook with the caller's own file and silently un-gate
/// every tool call. `--settings` is refused upstream for the same reason
/// ([`cadre_protocol::binding::reserved_cli_flags`]) — this is the second lock on the same door,
/// because the reservation lives in a different crate and a caller reaching this function directly
/// bypasses it.
///
/// **Nothing is filtered here, deliberately.** An adapter that quietly dropped arguments would make
/// the process disagree with the request, and `cli_args`'s whole contract is that it is passed
/// through untouched. `--bare` in particular is *not* stripped here even though it was measured
/// suppressing this very hook: it is reserved upstream, where a refusal can be reported to the
/// caller, rather than silently removed here where it cannot.
#[must_use]
pub fn claude_pty_argv(opts: &SpawnOptions, settings: Option<&ApprovalHookSettings>) -> Vec<String> {
    let mut argv = Vec::new();
    // Resume wins: a rebind carries both the original `sessionId` (from the spawn that created the
    // conversation) and the `resume` the daemon adds, and passing `--session-id` for a session that
    // already exists is what makes the CLI refuse rather than continue.
    if let Some(resume) = opts.arg_str("resume") {
        argv.push("--resume".to_string());
        argv.push(resume.to_string());
        // §3.3: a rebind must not fork, so the daemon never sets this.
        if opts.arg_true("forkSession") {
            argv.push("--fork-session".to_string());
        }
    } else if let Some(session_id) = opts.arg_str("sessionId") {
        argv.push("--session-id".to_string());
        argv.push(session_id.to_string());
    }
    if let Some(model) = &opts.model {
        argv.push("--model".to_string());
        argv.push(model.clone());
    }
    if let Some(extra) = opts.args.get("cliArgs").and_then(|v| v.as_array()) {
        for arg in extra.iter().filter_map(|a| a.as_str()) {
            argv.push(arg.to_string());
        }
    }
    if let Some(settings) = settings {
        argv.push("--settings".to_string());
        argv.push(settings.to_json());
    }
    argv
}

/// How long after the text a lone CR is written — and why the CR is a separate write at all.
///
/// **The defect.** `send()` used to write `{text}\r` as one PTY write. Claude Code's TUI classifies
/// a burst that size as a **paste**, and a CR inside a paste is a newline in its editor, not a
/// submit. Measured against `claude` 2.1.218: 40, 56 and 60 characters submit; 64 fails 2/2 and 72
/// fails 0/3; the same 72 characters split into a text write and a CR 80 ms later submit 3/3. §7.2
/// R2 forbids an optimistic echo, so the loss was silent — no turn, no error, no draft back.
///
/// **Why 150 and not 80.** 80 ms is the smallest delay *measured* to work, which makes it the worst
/// possible choice: it is the boundary itself, with no margin for a slower machine, a loaded event
/// loop, or a CLI version that widens its window. The threshold is a heuristic inside somebody
/// else's TUI and may move by version and by platform, so what this number needs is headroom, not
/// precision. 150 ms is a little under twice the measured floor and still under the ~200 ms at
/// which added latency becomes perceptible — and it is paid once per *message*, not per keystroke.
///
/// **Never assert this number.** A test that pins 150 ms pins a guess about somebody else's parser.
/// Assert the consequence — that the turn submits — against the real CLI, and inject a shorter
/// delay wherever a fake PTY makes the wait pointless.
pub const DEFAULT_SUBMIT_DELAY_MS: u64 = 150;

/// How long a binding waits for its transcript to produce a line after a message was typed into it,
/// before saying out loud that the structure channel looks dead.
///
/// Measured, from a real `claude` 2.1.218 under this adapter: the JSONL does not exist at all
/// before the first turn (24 s of idle TUI, no file), and then appears **within ~450 ms of a
/// submit**, with the normalized `user_message` reaching the tail ~400 ms after that. So 10 s is
/// roughly 25x the observed latency — late enough that a slow disk or a stalled poll cannot trip
/// it, early enough that a reader is told before they give up on an empty chat view.
///
/// # Kept, deliberately, beside Spec B2's state machine — and why
///
/// `cadre_protocol::lifecycle` supersedes the *reasoning* this check stands in for, and its module
/// header carries the failure-mode-by-failure-mode analysis. The short version: what the state
/// machine genuinely subsumes is the **arming**, which is this check's three ad-hoc flags
/// (`saw_line`, `warned_silent`, `silence_armed`) doing by hand what a state plus an observation
/// counter do by construction — and with them the two limits they impose, that it fires only
/// before the first line and only once per session. What it does **not** subsume is the timer:
/// detecting that nothing arrived is a question about elapsed time, and a state machine has no
/// clock. Nor should it subsume the *message*: "the transcript is not being written" is a claim
/// about a file, and `state_update` is a claim about the work, and collapsing two meanings into
/// one word is the `SessionClass` mistake this codebase has already made once.
///
/// So the intended end state is this timer, re-founded on the predicate "still `running`, and
/// `Lifecycle::observations` has not moved since the send armed it". It is **not** done here, for
/// one blunt reason and one sharp one.
///
/// The blunt reason: **nothing constructs a `Lifecycle` yet.** No driver holds one, so there is no
/// instance for this timer to consult, and creating one here would put the reducer's only
/// production instance inside the mode D9 gates out of Preview.
///
/// The sharp one, stated more carefully than the first draft of this comment did — an independent
/// review was right that the first version overweighted it. Most of the false-positive protection
/// comes from the **observation counter**, not from `requires_action`: an approval wait is
/// normally preceded by the transcript line for the user turn, which moves the counter and
/// disarms the check on its own. What `requires_action` adds is the case the counter cannot
/// cover — a block that begins with *no* intervening observation, where the only thing that
/// distinguishes "waiting for a human" from "the transcript is dead" is that CADRE knows it asked
/// a question. That needs the approval gate to feed the machine, which is the same driver-wiring
/// change as above. So the two land together rather than the timer going first, and until they do
/// `saw_line` keeps covering both cases by refusing to fire once any line has been read.
pub const DEFAULT_TRANSCRIPT_SILENCE_MS: u64 = 10_000;

/// How many messages may be waiting to be typed into one terminal before a send is refused.
///
/// Splitting the write made `send()` take time, and anything that takes time can be queued behind
/// itself. Unbounded, a client looping on `session.input` would park every message it ever sent —
/// each one retained as a string, each one still to be typed a fifth of a second later — and the
/// terminal would keep producing turns long after the person stopped. Sixteen is far past any
/// human's backlog and small enough that a runaway client is told within a couple of seconds.
pub const MAX_QUEUED_SENDS: usize = 16;

/// Test seams and tuning. Production takes every default.
#[derive(Clone, Debug)]
pub struct ClaudePtyDeps {
    /// The `claude` to launch. `None` resolves it.
    pub executable: Option<String>,
    /// The gap between the text and the CR that submits it. See [`DEFAULT_SUBMIT_DELAY_MS`].
    ///
    /// Injectable because a test driving a fake PTY should not pay a real 150 ms per message, and
    /// because the number is a heuristic about a CLI rather than a property of this code — a caller
    /// pinned to a build whose paste window moved needs a way to say so without a release here.
    pub submit_delay_ms: u64,
    pub transcript_silence_ms: u64,
    /// How long CADRE waits for a human before refusing.
    pub approval_deadline_ms: u64,
    /// How long the shim waits for the gate. Must exceed `approval_deadline_ms`.
    pub shim_deadline_ms: u64,
    /// How long the CLI lets the hook run. Seconds, and must exceed `shim_deadline_ms`.
    pub hook_timeout_seconds: u64,
    /// The executable the hook command runs — the daemon's own. See [`super::approval_hook`] for
    /// why this is the daemon and not an interpreter.
    pub daemon_executable: Option<String>,
}

impl Default for ClaudePtyDeps {
    fn default() -> Self {
        Self {
            executable: None,
            submit_delay_ms: DEFAULT_SUBMIT_DELAY_MS,
            transcript_silence_ms: DEFAULT_TRANSCRIPT_SILENCE_MS,
            approval_deadline_ms: DEFAULT_APPROVAL_DEADLINE_MS,
            shim_deadline_ms: DEFAULT_SHIM_DEADLINE_MS,
            hook_timeout_seconds: DEFAULT_HOOK_TIMEOUT_S,
            daemon_executable: None,
        }
    }
}

#[derive(Debug)]
pub struct ClaudePtyAdapter {
    deps: ClaudePtyDeps,
    /// Lazily started: a daemon that never spawns a gated `pty` session never opens a socket.
    gate: Arc<PtyApprovalGate>,
}

impl Default for ClaudePtyAdapter {
    fn default() -> Self {
        Self::new(ClaudePtyDeps::default())
    }
}

impl ClaudePtyAdapter {
    #[must_use]
    pub fn new(deps: ClaudePtyDeps) -> Self {
        Self { deps, gate: Arc::new(PtyApprovalGate::new()) }
    }

    /// Share one gate between adapters — a listener per session is a port per session and a
    /// shutdown path per session.
    #[must_use]
    pub fn with_gate(deps: ClaudePtyDeps, gate: Arc<PtyApprovalGate>) -> Self {
        Self { deps, gate }
    }

    #[must_use]
    pub fn gate(&self) -> &Arc<PtyApprovalGate> {
        &self.gate
    }

    /// Open this session's approval endpoint and build the `--settings` that points the CLI at it.
    ///
    /// The three deadlines are checked here rather than trusted, because getting their *order*
    /// wrong is the one configuration mistake that fails open: if the CLI kills the hook before
    /// CADRE has refused, the session falls through to its own permission logic and — under
    /// `bypassPermissions`, the mode a CADRE terminal most often runs in — runs the tool. A
    /// misconfiguration that silently disables a security control is not a thing to discover from a
    /// log line.
    async fn arm(
        &self,
        opts: &SpawnOptions,
    ) -> Result<(Arc<SessionApprovals>, ApprovalHookSettings, super::approval_gate::Registered), AdapterError>
    {
        let deadline_ms = self.deps.approval_deadline_ms;
        let shim_ms = self.deps.shim_deadline_ms;
        let hook_ms = self.deps.hook_timeout_seconds * 1000;
        let ordered = deadline_ms > 0
            && shim_ms.saturating_sub(deadline_ms) >= MIN_DEADLINE_MARGIN_MS
            && hook_ms.saturating_sub(shim_ms) >= MIN_DEADLINE_MARGIN_MS;
        if !ordered {
            return Err(AdapterError::BadRequest(format!(
                "approval deadlines must be ordered daemon < shim < hook timeout with at least \
                 {MIN_DEADLINE_MARGIN_MS}ms between each, got {deadline_ms}ms / {shim_ms}ms / \
                 {hook_ms}ms; a margin smaller than a process start-up lets the outer timer fire \
                 first, and the CLI then decides for itself — which under bypassPermissions runs \
                 the tool"
            )));
        }
        let daemon = match &self.deps.daemon_executable {
            Some(path) => path.clone(),
            None => std::env::current_exe()
                .map_err(|e| {
                    AdapterError::BadRequest(format!(
                        "the approval hook must name the daemon executable and this process could \
                         not identify its own ({e}); without it the hook cannot be built and the \
                         session would run ungated"
                    ))
                })?
                .to_string_lossy()
                .into_owned(),
        };
        let settings = approval_hook_settings(
            &daemon,
            opts.arg_str("approvalMatcher"),
            self.deps.hook_timeout_seconds,
        )
        .map_err(AdapterError::BadRequest)?;

        let vendor_session =
            opts.arg_str("sessionId").or_else(|| opts.arg_str("resume")).map(str::to_string);
        let approvals = Arc::new(SessionApprovals::new(vendor_session, deadline_ms));
        let registered = self
            .gate
            .register(Arc::clone(&approvals) as Arc<dyn super::approval_gate::ApprovalTarget>, shim_ms)
            .await?;
        Ok((approvals, settings, registered))
    }
}

#[async_trait]
impl AgentAdapter for ClaudePtyAdapter {
    fn id(&self) -> &'static str {
        "claude-pty"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }

    /// `mode: Pty` is the whole registration: it is what makes this a legal rebind destination.
    ///
    /// `interactive_approvals` used to be false, and §8.1 was right at the time: the TUI owned its
    /// own prompt, so there was no interception point. The `PreToolUse` hook restores one, so the
    /// claim is now true. It is false for a session spawned with `approvals: "off"`, but a
    /// *capability* describes the adapter rather than one binding, and this adapter can.
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities { interactive_approvals: true, mode: Some(SessionMode::Pty) }
    }

    /// The `claude` probe, shared with the SDK adapter: a terminal binding runs the same
    /// executable, so a machine with no Claude Code must stop advertising `claude/pty` for the same
    /// reason it stops advertising `claude/sdk`.
    fn probe(&self) -> Option<AdapterAvailability> {
        Some(crate::claude::claude_availability(SpawnVia::PortablePty).check())
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let executable = match opts.arg_str("pathToClaudeCodeExecutable") {
            Some(path) => path.to_string(),
            None => match &self.deps.executable {
                Some(path) => path.clone(),
                None => resolve_claude_executable(&PathSearchDeps::host(), SpawnVia::PortablePty)
                    .map_err(AdapterError::Unavailable)?,
            },
        };

        // Registered *before* the spawn, because the endpoint's URL and token have to be in the
        // child's environment and the hook has to be on its command line — both are fixed once the
        // process exists. `None` when this binding is ungated.
        let gated = if opts.args.get("approvals") == Some(&json!("off")) {
            None
        } else {
            Some(self.arm(&opts).await?)
        };

        let mut env = pty_child_env(
            &std::env::vars().collect(),
            &opts.env,
        );
        if let Some((_, _, registered)) = &gated {
            env.extend(registered.env.clone());
        }

        let handle = match spawn_pty(&SpawnPtyOptions {
            file: executable,
            args: claude_pty_argv(&opts, gated.as_ref().map(|(_, settings, _)| settings)),
            cwd: opts.cwd.clone(),
            cols: opts.cols.unwrap_or(DEFAULT_PTY_COLS),
            rows: opts.rows.unwrap_or(DEFAULT_PTY_ROWS),
            env: Some(env),
            term: None,
        }) {
            Ok(handle) => handle,
            Err(err) => {
                // The endpoint is open and a token is live for a CLI that does not exist. Nothing
                // would ever retire them — the session is the only other caller — so a daemon that
                // failed to spawn repeatedly would accumulate valid tokens and keep a listener up
                // for the rest of its life.
                if let Some((_, _, registered)) = &gated {
                    self.gate.unregister(&registered.token).await;
                }
                return Err(err.into());
            }
        };

        let (sink, events) = queue::channel();
        let approvals = gated.as_ref().map(|(a, _, _)| Arc::clone(a));
        if let Some(approvals) = &approvals {
            // Before anything can produce a question: a `PreToolUse` hook that fires while this is
            // unset is refused, and the CLI cannot have run a tool this early — but "cannot" is not
            // a thing to rely on when a tailer is starting in the same breath.
            approvals.attach(sink.clone());
        }

        let session = Arc::new(PtySession {
            channel: handle.channel(),
            handle: Arc::new(handle),
            vendor_session_id: opts
                .arg_str("sessionId")
                .or_else(|| opts.arg_str("resume"))
                .map(str::to_string),
            approvals,
            gate: Arc::clone(&self.gate),
            token: gated.as_ref().map(|(_, _, r)| r.token.clone()),
            sink: sink.clone(),
            submit_delay: Duration::from_millis(self.deps.submit_delay_ms),
            transcript_silence: Duration::from_millis(self.deps.transcript_silence_ms),
            stopped: Arc::new(AtomicBool::new(false)),
            queued: Arc::new(AtomicU64::new(0)),
            writes: tokio::sync::Mutex::new(()),
            saw_line: Arc::new(AtomicBool::new(false)),
            warned_silent: Arc::new(AtomicBool::new(false)),
            bytes_since_send: Arc::new(AtomicU64::new(0)),
            transcript_path: opts.arg_str("transcriptPath").map(str::to_string),
            tail_offset: Arc::new(AtomicU64::new(0)),
            silence_armed: Arc::new(AtomicBool::new(false)),
            byte_sub: Mutex::new(None),
        });

        session.start_channels(&opts);
        Ok((Box::new(SessionHandle(session)), events))
    }
}

/// One binding: a PTY to display, and (usually) a transcript to normalize.
///
/// Two properties of this type are about the *seam* between those channels rather than about either
/// one, and both exist because a chat view that renders nothing looks identical to a broken app:
///
/// - **A message is typed, then submitted.** See [`DEFAULT_SUBMIT_DELAY_MS`].
/// - **A transcript that never produces a line is reported.** The static half — no path at all — is
///   said out loud at construction. The *dynamic* half is a path that exists and is never written,
///   which is what `CLAUDE_CODE_CHILD_SESSION` does (see [`STRIPPED_CHILD_ENV`]): the CLI runs
///   perfectly and saves nothing, so the terminal looks healthy beside a chat view that stays empty
///   forever.
///
///   The check is armed by a **send**, not by output activity, and that is what keeps it free of
///   false positives. Output alone is not evidence of anything: a person browsing `/config` in the
///   TUI produces bytes for as long as they scroll, and no transcript line is due for any of it. A
///   message CADRE typed *is* evidence.
///
///   And it fires only while **no line has ever been read**. A long block cannot trip it: the user
///   turn that started the block is itself a line, so by the time the agent has been working for
///   ten seconds the channel has already proved itself.
///
///   The wording reports what was observed (a send, an elapsed time, whether the terminal is
///   producing output) rather than a cause: the same silence is produced by a disabled transcript,
///   a trust dialog swallowing the text, and a CLI wedged before its first write, and naming the
///   wrong one is worse than naming none. If a line does arrive later, the recovery is said too — a
///   stale warning with no correction reads as a permanent state.
#[derive(Debug)]
struct PtySession {
    channel: Arc<dyn PtyChannel>,
    handle: Arc<PtyHandle>,
    vendor_session_id: Option<String>,
    approvals: Option<Arc<SessionApprovals>>,
    gate: Arc<PtyApprovalGate>,
    token: Option<String>,
    sink: EventSink,
    submit_delay: Duration,
    transcript_silence: Duration,
    stopped: Arc<AtomicBool>,
    queued: Arc<AtomicU64>,
    /// Serializes `send()`, so two messages cannot interleave across the gap before the CR.
    writes: tokio::sync::Mutex<()>,
    saw_line: Arc<AtomicBool>,
    warned_silent: Arc<AtomicBool>,
    bytes_since_send: Arc<AtomicU64>,
    transcript_path: Option<String>,
    tail_offset: Arc<AtomicU64>,
    silence_armed: Arc<AtomicBool>,
    byte_sub: Mutex<Option<crate::types::Subscription>>,
}

impl PtySession {
    fn start_channels(self: &Arc<Self>, opts: &SpawnOptions) {
        // The exit watcher. Ends the session exactly as an SDK query completing does — said as a
        // *status* rather than an error even for a non-zero code, because a human typing `/exit` in
        // the TUI is the ordinary way a PTY binding ends and the exit code is what tells the two
        // cases apart.
        let session = Arc::clone(self);
        let handle = Arc::clone(&self.handle);
        tokio::spawn(async move {
            let exit = handle.wait().await;
            // `stopped` is set here too, and that is what makes the split write safe. A message
            // being typed when the CLI exits has its CR still to come; without this the Return
            // would be written into a dead PTY, every queued message behind it would be typed into
            // the same nothing, and the silence check would be armed for a session that had already
            // ended.
            session.disarm().await;
            session
                .sink
                .emit(EventKind::Status, json!({ "phase": "exited", "exitCode": exit.exit_code }));
            // **After the last event, and this is the line that lets a `pty` session be stopped at
            // all.** The daemon's `stop` waits for the agent's event pump to finish, and the pump
            // finishes when this stream ends — but the session object holds a sink (and the approval
            // gate holds a clone), and the daemon holds the session object across the stop, so
            // nothing would ever drop the last sender. Measured against a real `claude`:
            // `stop_all` never returned. Emitting `exited` first is why this is not in `disarm`,
            // which runs before it.
            session.sink.close();
        });

        let Some(path) = self.transcript_path.clone() else {
            // Said out loud rather than degraded in silence: without a transcript to tail this
            // binding has a terminal and no normalized log, so a chat view attached to it would
            // look broken with no explanation. The daemon supplies the path for every managed
            // spawn.
            self.sink.emit(
                EventKind::Status,
                json!({
                    "phase": "running",
                    "structured": false,
                    "reason": "no transcript path; terminal bytes only",
                }),
            );
            return;
        };

        // Only while a divergence check could still be pending: counting bytes for the whole life
        // of a healthy binding would subscribe a listener to a TUI's redraws for nothing.
        let counter = Arc::clone(&self.bytes_since_send);
        let sub = self.channel.on_data(Box::new(move |chunk| {
            counter.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        }));
        *self.byte_sub.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sub);

        let (mut tailer, mut lines) =
            FileTailer::new(&path, FileTailerOptions::from_args(&opts.args));
        let raw_unknown = opts.arg_true("rawUnknownLines");
        let session = Arc::clone(self);
        let offset = Arc::clone(&self.tail_offset);
        let stopped = Arc::clone(&self.stopped);
        let poll = Duration::from_millis(
            FileTailerOptions::from_args(&opts.args)
                .poll_ms
                .unwrap_or(crate::mirror::tail::DEFAULT_POLL_MS),
        );
        tokio::spawn(async move {
            while !stopped.load(Ordering::SeqCst) {
                tailer.poll().await;
                offset.store(tailer.offset(), Ordering::Relaxed);
                while let Some(line) = lines.try_recv() {
                    session.note_line();
                    let opts = TranscriptNormalizeOptions::raw(raw_unknown);
                    for event in normalize_claude_transcript_line(&line, &opts) {
                        session.sink.push(event);
                    }
                }
                if session.sink.is_closed() {
                    return;
                }
                tokio::time::sleep(poll).await;
            }
        });
    }

    /// The structure channel proved itself. Disarms the watchdog, and retracts a warning it emitted.
    fn note_line(&self) {
        if self.saw_line.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.byte_sub.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        if !self.warned_silent.load(Ordering::SeqCst) {
            return;
        }
        self.sink.emit(
            EventKind::Status,
            json!({
                "phase": "running",
                "structured": true,
                "reason": format!(
                    "transcript {} is being read after all; chat is live from here",
                    self.transcript_path.clone().unwrap_or_default()
                ),
            }),
        );
    }

    /// Arm the divergence check on the first send. See the type comment for why a send and not
    /// bytes.
    fn arm_silence_check(self: &Arc<Self>) {
        if self.transcript_path.is_none()
            || self.saw_line.load(Ordering::SeqCst)
            || self.warned_silent.load(Ordering::SeqCst)
            || self.silence_armed.swap(true, Ordering::SeqCst)
        {
            return;
        }
        self.bytes_since_send.store(0, Ordering::SeqCst);
        let session = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(session.transcript_silence).await;
            session.silence_armed.store(false, Ordering::SeqCst);
            if session.stopped.load(Ordering::SeqCst)
                || session.saw_line.load(Ordering::SeqCst)
                || session.warned_silent.swap(true, Ordering::SeqCst)
            {
                return;
            }
            let seconds = session.transcript_silence.as_secs();
            let terminal = if session.bytes_since_send.load(Ordering::SeqCst) > 0 {
                "the terminal is producing output"
            } else {
                "the terminal has produced nothing either"
            };
            session.sink.emit(
                EventKind::Status,
                json!({
                    "phase": "running",
                    "structured": false,
                    "reason": format!(
                        "no transcript lines {seconds}s after a message was sent ({terminal}); \
                         chat stays empty while {} is not being written",
                        session.transcript_path.clone().unwrap_or_else(|| "the transcript".into())
                    ),
                }),
            );
        });
    }

    /// Stop writing and stop watching. Shared by `stop()` and by the CLI exiting on its own,
    /// because "this PTY takes no more writes" is true of both and only one of them is under
    /// anyone's control.
    async fn disarm(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        *self.byte_sub.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        // Refuse, rather than leave the shim holding a socket until its own deadline. The CLI whose
        // tool call this was is the process that just died, so the refusal reaches nobody — but a
        // hook from a CLI that somehow outlived us reaches a closed door immediately instead of in
        // twelve minutes.
        if let Some(approvals) = &self.approvals {
            approvals.close("the terminal session ended before anyone could answer");
        }
        if let Some(token) = &self.token {
            self.gate.unregister(token).await;
        }
    }
}

/// The public session object. A newtype over the `Arc` so the background tasks above can hold the
/// same state without the trait needing `Arc<Self>` receivers.
#[derive(Debug)]
struct SessionHandle(Arc<PtySession>);

/// The submit, on its own. See [`DEFAULT_SUBMIT_DELAY_MS`].
const CR: [u8; 1] = [0x0d];

#[async_trait]
impl AgentSession for SessionHandle {
    /// A turn from a GUI, typed into the CLI on the user's behalf — §3.4's point, and the reason a
    /// read-only error does not exist here.
    ///
    /// **Typed, then submitted, as two writes.** One write of `{text}\r` is read by the TUI as a
    /// paste and the CR lands in its editor as a newline. Serialized because the gap between the
    /// two makes concurrency observable: two `send()` calls racing would otherwise type both
    /// messages and then submit twice, sending one line the user never wrote and losing the other.
    ///
    /// **What the gap does not protect against, and why that is acceptable.** This lock orders
    /// `send()` against `send()`; it cannot order it against the *other* writers of this PTY, which
    /// go straight to the channel — a terminal view's keystrokes and `interrupt()`. So a keystroke
    /// landing inside the gap is appended to the text before the Return submits it. The turn lease
    /// is what makes that tolerable rather than a race: §7.2 R3 refuses a second *identity*
    /// outright, so the only person who can type into their own pending message is the one who is
    /// already sending it, doing two things at once on purpose.
    ///
    /// **Bounded.** A queue that grows without limit is a queue an unattended client can turn into
    /// minutes of typing and megabytes of retained strings, so past [`MAX_QUEUED_SENDS`] pending
    /// messages a send is *refused* rather than parked — refused loudly, which is the whole subject
    /// of the defect this split fixed.
    ///
    /// No echo of our own: §7.2 R2 forbids optimistic rendering in `pty` mode, because the PTY
    /// echoes the keystrokes to every terminal view and the CLI later writes the user turn to the
    /// transcript. The daemon enforces that; this method only types.
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let session = &self.0;
        if session.queued.load(Ordering::SeqCst) as usize >= MAX_QUEUED_SENDS {
            return Err(AdapterError::BadRequest(format!(
                "{MAX_QUEUED_SENDS} messages are already waiting to be typed into this terminal; \
                 wait for them to be sent"
            )));
        }
        session.queued.fetch_add(1, Ordering::SeqCst);
        let _order = session.writes.lock().await;
        let result = async {
            // `stopped` covers both ways a PTY stops taking writes: `stop()`, and the CLI exiting
            // under us. Checked again after the wait, because the gap is exactly when either can
            // happen.
            //
            // **An error, not `Ok(())`, and issue #187 is why.** Both of these return without
            // typing the message, and reporting that as success is a lie the caller then has no
            // way to correct: the daemon answers the sender nothing, the session goes on reporting
            // `running`, and the person who typed it watches a terminal that will never show it.
            // The caller now surfaces a refusal (`ops.rs`, `session.input`), so saying so costs one
            // line and buys the difference between a lost message and a reported one.
            if session.stopped.load(Ordering::SeqCst) {
                return Err(AdapterError::BadRequest(
                    "this terminal session has ended, so your message was not typed".to_string(),
                ));
            }
            // **The write's own answer, and the other half of issue #187.** `stopped` covers the two
            // ways CADRE *knows* the terminal is gone; it does not cover a master that has stopped
            // accepting bytes while the child is alive and nothing has told anyone. That condition
            // latches — a PTY write that fails with `EIO` fails for the rest of the process's life —
            // so a message lost to it is lost permanently, on a session that goes on reporting
            // `running`. See [`PtyChannel::write`].
            //
            // **What the wording may claim is bounded by what a byte stream can prove.** A failed
            // write can still have left a prefix in the terminal, so this says the message was not
            // delivered and that the terminal's state is unknown, rather than "nothing was typed" —
            // the reader's next move is to look at the terminal, and a false promise that it is
            // clean is how they end up sending a message twice. (Raised by an independent review.)
            if !session.channel.write(text.as_bytes()) {
                return Err(AdapterError::BadRequest(
                    "this terminal did not accept your message, so it was not delivered; part of it \
                     may have been typed, so check the terminal before sending it again"
                        .to_string(),
                ));
            }
            if !session.submit_delay.is_zero() {
                tokio::time::sleep(session.submit_delay).await;
            }
            if session.stopped.load(Ordering::SeqCst) {
                return Err(AdapterError::BadRequest(
                    "this terminal session ended while your message was being typed, so it was \
                     never submitted"
                        .to_string(),
                ));
            }
            // Reported separately from the text write, because the two are different situations for
            // the person who typed: the text was accepted, so re-sending would type it twice.
            //
            // **"Not confirmed", not "not submitted".** The write can fail after the Return landed
            // (a flush that fails behind an accepted byte), and the terminal can disappear between
            // the `stopped` check above and this line — so the honest statement is that the submit
            // is unconfirmed and the terminal is the witness. `arm_silence_check` is deliberately
            // not reached: it exists to report a transcript that stays silent after a *confirmed*
            // send, and arming it here would raise a second, wrong diagnosis on top of this one.
            // (Raised by an independent review.)
            if !session.channel.write(&CR) {
                return Err(AdapterError::BadRequest(
                    "your message was typed into this terminal but the Return that submits it was \
                     not confirmed; check the terminal before sending it again"
                        .to_string(),
                ));
            }
            session.arm_silence_check();
            Ok(())
        }
        .await;
        session.queued.fetch_sub(1, Ordering::SeqCst);
        result
    }

    /// Answer a tool call the `PreToolUse` hook is holding open.
    ///
    /// This used to throw unconditionally — §8.1's "approvals live in the TUI, send the keystroke".
    /// It does not any more for a gated binding, and the difference is the whole feature: the
    /// decision now arrives from an identified client over the CADRE protocol, so it is recorded,
    /// routable and escalatable, where a keystroke was none of those things.
    ///
    /// An **ungated** binding still refuses, and the message still points at the terminal, because
    /// that is exactly what a session spawned with `approvals: "off"` is.
    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        _scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        let Some(approvals) = &self.0.approvals else {
            return Err(AdapterError::BadRequest(
                "this terminal session was spawned with approvals off, so it answers them in the \
                 terminal; send the keystroke as pty.input"
                    .to_string(),
            ));
        };
        approvals.respond(request_id, allow, by).map_err(AdapterError::BadRequest)
    }

    /// §4.2's explicit interrupt: for a TUI that is Ctrl-C, not an API call.
    ///
    /// Reported for the reason [`PtyChannel::write`] now answers at all: this returns a `Result`, so
    /// a Ctrl-C that never reached the terminal has somewhere to be said, and a rebind that believes
    /// it interrupted a turn it did not is a worse lie than a failed interrupt.
    async fn interrupt(&self) -> Result<(), AdapterError> {
        if !self.0.channel.write(&[0x03]) {
            return Err(AdapterError::BadRequest(
                "this terminal did not accept the interrupt".to_string(),
            ));
        }
        Ok(())
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        // Not short-circuited on `stopped`, which the CLI exiting on its own also sets: a caller
        // that stops an already-exited session still expects the stream closed and the tailer
        // stopped. The *kill* is idempotent in the PTY layer, so there is nothing to guard here.
        let gone = self.0.stopped.load(Ordering::SeqCst);
        self.0.disarm().await;
        if !gone {
            self.0.handle.kill();
        }
        Ok(())
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.0.vendor_session_id.clone()
    }

    fn tail_offset(&self) -> Option<u64> {
        Some(self.0.tail_offset.load(Ordering::Relaxed))
    }

    fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
        Some(Arc::clone(&self.0.channel))
    }

    /// Absent, and that absence is enforced upstream. See [`super::SessionApprovals::respond`].
    fn session_scoped_approvals(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts_with(args: serde_json::Value) -> SpawnOptions {
        let mut opts = SpawnOptions::new("/tmp");
        opts.args = args.as_object().unwrap().clone();
        opts
    }

    #[test]
    fn a_fresh_session_gets_session_id_and_a_resume_gets_resume() {
        let fresh = claude_pty_argv(&opts_with(json!({ "sessionId": "s-1" })), None);
        assert_eq!(fresh, vec!["--session-id", "s-1"]);

        // Resume wins over a `sessionId` that is also present: a rebind carries both, and passing
        // `--session-id` for a session that already exists makes the CLI refuse rather than
        // continue.
        let rebind = claude_pty_argv(&opts_with(json!({ "sessionId": "s-1", "resume": "s-1" })), None);
        assert_eq!(rebind, vec!["--resume", "s-1"]);
        assert!(!rebind.contains(&"--session-id".to_string()));
    }

    #[test]
    fn a_rebind_never_forks_unless_asked() {
        let plain = claude_pty_argv(&opts_with(json!({ "resume": "s-1" })), None);
        assert!(!plain.contains(&"--fork-session".to_string()));
        let forked =
            claude_pty_argv(&opts_with(json!({ "resume": "s-1", "forkSession": true })), None);
        assert!(forked.contains(&"--fork-session".to_string()));
    }

    #[test]
    fn cadres_settings_land_after_the_callers_own_arguments() {
        // The security property: a `--settings` smuggled through `cliArgs` that landed *after*
        // CADRE's would replace the approval hook and silently un-gate every tool call.
        let settings = approval_hook_settings("/usr/bin/cadred", None, 900).unwrap();
        let argv = claude_pty_argv(
            &opts_with(json!({ "sessionId": "s-1", "cliArgs": ["--settings", "{}"] })),
            Some(&settings),
        );
        let positions: Vec<usize> = argv
            .iter()
            .enumerate()
            .filter(|(_, a)| *a == "--settings")
            .map(|(i, _)| i)
            .collect();
        assert_eq!(positions.len(), 2, "{argv:?}");
        assert!(positions[1] > positions[0]);
        assert!(argv.last().unwrap().contains("PreToolUse"), "CADRE's must be last");
    }

    #[test]
    fn cli_args_are_passed_through_untouched_including_a_reserved_flag() {
        // Nothing is filtered here, deliberately: `--bare` is refused *upstream*, where the refusal
        // can be reported to the caller, rather than silently dropped here where it cannot. An
        // adapter that quietly removed arguments would make the process disagree with the request.
        let argv = claude_pty_argv(&opts_with(json!({ "cliArgs": ["--bare", "--verbose"] })), None);
        assert_eq!(argv, vec!["--bare", "--verbose"]);
        // …and the protocol crate is where it is refused, which is asserted so the pair cannot
        // drift into "neither layer stops it".
        assert!(cadre_protocol::binding::reserved_cli_flags(Vendor::Claude).contains(&"--bare"));
    }

    #[test]
    fn the_transcript_disabling_marker_is_stripped_case_insensitively() {
        // Windows environment names fold, so an exact-match removal would leave this in place and
        // the child would read it back under the canonical name and disable its transcript anyway —
        // costing every chat view its entire event stream while the terminal looks healthy.
        let base: std::collections::BTreeMap<String, String> = [
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("Claude_Code_Child_Session".to_string(), "1".to_string()),
        ]
        .into_iter()
        .collect();
        let env = pty_child_env(&base, &std::collections::BTreeMap::new());
        assert!(!env.keys().any(|k| k.eq_ignore_ascii_case("CLAUDE_CODE_CHILD_SESSION")));
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    }

    #[test]
    fn binding_overrides_are_merged_over_the_daemons_environment_not_instead_of_it() {
        let base: std::collections::BTreeMap<String, String> =
            [("PATH".to_string(), "/usr/bin".to_string())].into_iter().collect();
        let overrides: std::collections::BTreeMap<String, String> =
            [("ANTHROPIC_BASE_URL".to_string(), "http://x".to_string())].into_iter().collect();
        let env = pty_child_env(&base, &overrides);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://x"));
    }

    #[tokio::test]
    async fn mis_ordered_deadlines_refuse_the_spawn_rather_than_gating_nothing() {
        // The one configuration mistake that fails *open*: if the CLI kills the hook before CADRE
        // has refused, the session falls through to its own permission logic — which under
        // bypassPermissions runs the tool.
        let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
            executable: Some("/nonexistent/claude".into()),
            daemon_executable: Some("/usr/bin/cadred".into()),
            approval_deadline_ms: 600_000,
            // Inside the daemon's own deadline: the shim would give up before CADRE answered.
            shim_deadline_ms: 500_000,
            hook_timeout_seconds: 900,
            ..Default::default()
        });
        let err = adapter.start(SpawnOptions::new("/tmp")).await.unwrap_err();
        let message = err.to_string();
        assert!(message.contains("must be ordered"), "{message}");
        assert!(message.contains("bypassPermissions"), "{message}");
        assert_eq!(adapter.gate().registered(), 0, "nothing may be armed for a refused spawn");
    }

    #[tokio::test]
    async fn a_margin_smaller_than_a_process_start_is_refused_even_though_it_is_ordered() {
        // `600000 < 600001 < 600002` satisfies `<` and is useless: the outer timers belong to other
        // processes, which start counting before this one exists.
        let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
            executable: Some("/nonexistent/claude".into()),
            daemon_executable: Some("/usr/bin/cadred".into()),
            approval_deadline_ms: 600_000,
            shim_deadline_ms: 600_001,
            hook_timeout_seconds: 601,
            ..Default::default()
        });
        assert!(adapter.start(SpawnOptions::new("/tmp")).await.is_err());
    }

    #[tokio::test]
    async fn a_failed_spawn_retires_the_token_it_armed() {
        // Found by review on the TypeScript side: without this a daemon that failed to spawn
        // repeatedly would accumulate valid tokens and keep a listener up for the rest of its life.
        let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
            executable: Some("/definitely/not/a/program".into()),
            daemon_executable: Some("/usr/bin/cadred".into()),
            ..Default::default()
        });
        let mut opts = SpawnOptions::new(std::env::temp_dir().to_string_lossy().into_owned());
        opts.args.insert("sessionId".into(), json!("s-1"));
        assert!(adapter.start(opts).await.is_err());
        assert_eq!(adapter.gate().registered(), 0);
        assert_eq!(adapter.gate().bound_port(), 0, "the listener must have closed too");
    }

    #[tokio::test]
    async fn an_ungated_binding_opens_no_socket_and_refuses_a_remote_decision() {
        // `approvals: "off"` is the behaviour every `pty` session had before remote approvals
        // existed, kept reachable because the default now has a cost: with nobody attached, the
        // first matched tool call blocks for the gate's deadline and is then refused.
        let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
            executable: Some("/definitely/not/a/program".into()),
            daemon_executable: Some("/usr/bin/cadred".into()),
            ..Default::default()
        });
        let mut opts = SpawnOptions::new(std::env::temp_dir().to_string_lossy().into_owned());
        opts.args.insert("approvals".into(), json!("off"));
        // The spawn still fails (there is no such program), but it must fail *without* having armed
        // a gate — which is what the bound port proves.
        assert!(adapter.start(opts).await.is_err());
        assert_eq!(adapter.gate().bound_port(), 0);
    }

    #[test]
    fn the_adapter_registers_as_a_pty_rebind_destination_that_can_intercept_approvals() {
        let caps = ClaudePtyAdapter::default().capabilities();
        assert_eq!(caps.mode, Some(SessionMode::Pty));
        assert!(caps.interactive_approvals);
    }

    /// A terminal that stops taking bytes, as a PTY master does once its slave has closed: `write`
    /// answers `false` and records nothing.
    ///
    /// `budget` is how many further writes it will accept, which is what lets one test reach the
    /// *submit* write in isolation — `send` is two writes, and the second failing is a different
    /// situation from the first failing.
    #[derive(Debug)]
    struct RefusingChannel {
        budget: Arc<AtomicU64>,
        typed: Arc<Mutex<Vec<u8>>>,
    }

    impl RefusingChannel {
        /// Accepting, until [`Self::budget`] is set.
        fn open() -> (Arc<Self>, Arc<AtomicU64>, Arc<Mutex<Vec<u8>>>) {
            let budget = Arc::new(AtomicU64::new(u64::MAX));
            let typed = Arc::new(Mutex::new(Vec::new()));
            let channel =
                Arc::new(Self { budget: Arc::clone(&budget), typed: Arc::clone(&typed) });
            (channel, budget, typed)
        }
    }

    impl PtyChannel for RefusingChannel {
        fn cols(&self) -> u16 {
            DEFAULT_PTY_COLS
        }
        fn rows(&self) -> u16 {
            DEFAULT_PTY_ROWS
        }
        fn pid(&self) -> u32 {
            0
        }
        fn on_data(&self, _listener: crate::types::DataListener) -> crate::types::Subscription {
            crate::types::Subscription::new(|| {})
        }
        fn write(&self, data: &[u8]) -> bool {
            let remaining = self.budget.load(Ordering::SeqCst);
            if remaining == 0 {
                return false;
            }
            if remaining != u64::MAX {
                self.budget.store(remaining - 1, Ordering::SeqCst);
            }
            self.typed.lock().expect("typed").extend_from_slice(data);
            true
        }
    }

    /// A `PtySession` over an arbitrary channel.
    ///
    /// The real `PtyHandle` is what a session needs to *exist* — `stop` kills through it — and this
    /// builds one from a child that has already exited, because `start_channels` is deliberately not
    /// called: with no exit watcher running, `stopped` stays `false`, which is exactly the state
    /// issue #187 was reported in (the daemon believed the terminal was alive).
    fn session_over(channel: Arc<dyn PtyChannel>) -> (SessionHandle, Events) {
        let (file, args) = if cfg!(windows) {
            ("cmd.exe".to_string(), vec!["/c".to_string(), "exit".to_string()])
        } else {
            ("/bin/sh".to_string(), vec!["-c".to_string(), "exit 0".to_string()])
        };
        let handle = spawn_pty(&SpawnPtyOptions {
            file,
            args,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: DEFAULT_PTY_COLS,
            rows: DEFAULT_PTY_ROWS,
            env: None,
            term: None,
        })
        .expect("a PTY and a shell");
        let (sink, events) = queue::channel();
        let session = Arc::new(PtySession {
            channel,
            handle: Arc::new(handle),
            vendor_session_id: None,
            approvals: None,
            gate: Arc::clone(ClaudePtyAdapter::default().gate()),
            token: None,
            sink,
            // Zero, so the test does not wait out a submit gap it is not measuring.
            submit_delay: Duration::ZERO,
            transcript_silence: Duration::from_millis(DEFAULT_TRANSCRIPT_SILENCE_MS),
            stopped: Arc::new(AtomicBool::new(false)),
            queued: Arc::new(AtomicU64::new(0)),
            writes: tokio::sync::Mutex::new(()),
            saw_line: Arc::new(AtomicBool::new(false)),
            warned_silent: Arc::new(AtomicBool::new(false)),
            bytes_since_send: Arc::new(AtomicU64::new(0)),
            // `None`, so nothing arms the divergence check: this test is about the write, and an
            // armed check would leave a timer running past the assertion.
            transcript_path: None,
            tail_offset: Arc::new(AtomicU64::new(0)),
            silence_armed: Arc::new(AtomicBool::new(false)),
            byte_sub: Mutex::new(None),
        });
        (SessionHandle(session), events)
    }

    /// **Issue #187.** A terminal that does not accept the bytes must not be reported as having
    /// typed them.
    ///
    /// This is the last silent step on the `session.input` path. `ops.rs` now surfaces the `Err`
    /// this returns and the two `stopped` checks either side of the submit already produced one —
    /// but neither can see a master that has stopped taking writes while the child is alive and
    /// nothing has set `stopped`, which is a *latching* condition (a PTY write that fails with
    /// `EIO` fails for the rest of the process's life). Before this, `write` discarded its
    /// `io::Result`, so `send` answered `Ok(())` and the daemon told the person who typed it
    /// nothing at all, on a session `cadre ps` went on reporting as `running`.
    #[tokio::test]
    async fn a_terminal_that_refuses_the_write_refuses_the_message_rather_than_reporting_success() {
        let (channel, budget, typed) = RefusingChannel::open();
        let (session, _events) = session_over(channel);

        // The control: while the channel accepts, the message is typed and submitted.
        session.send("hello").await.expect("a channel that accepts must deliver");
        assert_eq!(
            String::from_utf8_lossy(&typed.lock().expect("typed").clone()),
            "hello\r",
            "the text and the Return are two writes, in that order"
        );

        budget.store(0, Ordering::SeqCst);
        let refused = session.send("are you there").await.expect_err(
            "a message the terminal did not accept must be an error, not a silent Ok(())",
        );
        assert!(
            refused.to_string().contains("was not delivered"),
            "the refusal must say the message was not delivered, not merely that something failed: \
             {refused}"
        );
        assert_eq!(
            String::from_utf8_lossy(&typed.lock().expect("typed").clone()),
            "hello\r",
            "a refused write must leave nothing behind"
        );
        // And the refusal does not latch the *session*: the condition is the channel's, so a
        // channel that recovers is writable again. This is what keeps the fix a report rather than
        // a second `stopped` flag.
        budget.store(u64::MAX, Ordering::SeqCst);
        session.send("again").await.expect("a recovered channel must deliver");
    }

    /// A terminal that took the text and then refused the Return is a **third** state, and the
    /// refusal has to name it: the message is not delivered, but re-sending it would type it twice.
    #[tokio::test]
    async fn a_refused_submit_is_reported_as_unconfirmed_rather_than_as_nothing_typed() {
        let (channel, budget, typed) = RefusingChannel::open();
        let (session, _events) = session_over(channel);
        // Exactly one write, so the text lands and the CR does not.
        budget.store(1, Ordering::SeqCst);
        let refused = session
            .send("half a turn")
            .await
            .expect_err("a submit the terminal did not take must be an error");
        assert!(
            refused.to_string().contains("not confirmed"),
            "an unconfirmed submit must not be reported as an undelivered message, because the \
             text is in the terminal and re-sending would duplicate it: {refused}"
        );
        assert_eq!(
            String::from_utf8_lossy(&typed.lock().expect("typed").clone()),
            "half a turn",
            "the text was accepted and only the Return was not"
        );
    }

    /// The same rule for the other thing this adapter writes: a Ctrl-C the terminal did not take is
    /// not an interrupt, and a rebind that believes it interrupted a turn it did not is worse than a
    /// reported failure.
    #[tokio::test]
    async fn an_interrupt_the_terminal_refuses_is_reported() {
        let (channel, budget, _typed) = RefusingChannel::open();
        let (session, _events) = session_over(channel);
        session.interrupt().await.expect("an accepting terminal takes the interrupt");
        budget.store(0, Ordering::SeqCst);
        session.interrupt().await.expect_err("a refused interrupt must not be reported as done");
    }
}
