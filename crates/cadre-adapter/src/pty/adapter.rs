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

use cadre_protocol::lifecycle::InterruptOutcome;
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
use super::process::{spawn_pty, PtyExit, PtyHandle, ReaderEnd, ReaderEndSink, SpawnPtyOptions};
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
/// `CLAUDE_CODE_ENTRYPOINT` joined it with evidence (#977): every shell a Claude Code session opens
/// exports it (`cli` from the terminal UI, `sdk-cli` under `claude -p`), the CLI stamps it on every
/// transcript record as `entrypoint`, and discovery reads that to tell a person's session from an
/// agent's. Inherited, a CADRE-wrapped interactive CLI started by a daemon that an agent launched
/// would write `sdk-cli` — and after a restart be hidden as an agent's run. Removed, the TUI writes
/// its own `cli`, which is the truth.
///
/// Deliberately *not* stripped: `CLAUDE_CODE_SESSION_ID`, which names the launching session. It is
/// equally untrue for the child, but nothing observed depends on it, and a list of "variables that
/// look wrong" is a list that grows without evidence.
pub const STRIPPED_CHILD_ENV: &[&str] = &["CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT"];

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
    let stripped: Vec<String> = STRIPPED_CHILD_ENV
        .iter()
        .map(|n| n.to_lowercase())
        .collect();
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
pub fn claude_pty_argv(
    opts: &SpawnOptions,
    settings: Option<&ApprovalHookSettings>,
) -> Vec<String> {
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
    // CADRE's own servers, **additively**: a terminal binding passes no `--setting-sources`, so the
    // CLI loads its whole ambient stack on its own, and `--mcp-config` without `--strict-mcp-config`
    // adds to that set and wins a name (measured on 2.1.251). This used to be dropped here, so a
    // `pty` binding silently ignored the one field the protocol models MCP with. The same envelope
    // the SDK side builds — `{"mcpServers": …}` — and the same rule that an empty map adds nothing.
    if !opts.mcp_servers.is_empty() {
        argv.push("--mcp-config".to_string());
        argv.push(serde_json::json!({ "mcpServers": opts.mcp_servers }).to_string());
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
/// **The machine subsumes none of this check's five failure modes, and #239's table said two and a
/// half.** That table presupposed a *driver-owned* `Lifecycle`. The instance lives in
/// `cadre_daemon::session::Session` instead — see the field's own comment for the three reasons —
/// and a driver cannot reach into the daemon, so this file cannot consult a `Lifecycle` at all.
/// Mode by mode, at the numbering the reducer's header uses: 1 and 5 were already "no" and are
/// unchanged; 2, 3 and 4 are fixed *here*, locally, and not by the machine.
///
/// What the reducer really contributed is the **shape** of the predicate, and that was worth
/// taking. The check is now "this window elapsed and the count of normalized events pushed did not
/// move", asked afresh on every arming — which is [`cadre_protocol::lifecycle::Lifecycle`]'s own
/// argument for a counter over a latch ("a watchdog asks *has anything arrived since I started
/// waiting*, which a latch can only answer once"), re-founded on this session's own state. It is
/// also strictly better than the raw-line check it replaces: a transcript written with records
/// CADRE cannot normalize leaves the chat view just as empty, and counting lines calls that
/// healthy. `requires_action` comes from the same place — the driver's own outstanding-approval
/// set is the fact the reducer's state is computed *from*, so the gate needs no reducer.
///
/// Three things are kept and are not oversights.
///
/// **The timer**, because detecting that nothing arrived is a question about elapsed time and a
/// state machine has no clock. **The send-arming**, because output alone is not evidence of
/// anything — a person browsing `/config` in the TUI produces bytes for as long as they scroll and
/// no transcript line is due for any of it, where a message CADRE typed *is* evidence. And **the
/// wording**, because "the transcript is not being written" is a claim about a *file* while
/// `state_update` is a claim about the *work*; they are different assertions, both are wanted, and
/// collapsing two meanings into one word is the `SessionClass` mistake this codebase has already
/// made once.
pub const DEFAULT_TRANSCRIPT_SILENCE_MS: u64 = 10_000;

/// How long a dead reader is given to be explained by the child exiting, before it is reported as a
/// terminal that died under a live process.
///
/// # Why there is a wait here at all
///
/// The **ordinary** end of a `pty` session arrives as both of these at once: the child exits, so the
/// slave closes, so the read of the master ends — and the reaper returns from `waitpid` at the same
/// moment. Which of the two threads notices first is not ordered by anything, and on Linux the read
/// end usually lands first. So a report emitted the instant the reader ends would fire on **every**
/// healthy session, nondeterministically, ahead of the `exited` event that already explains it. A
/// warning that appears on every normal exit is not a diagnostic; it is noise that teaches a reader
/// to ignore the one time it mattered.
///
/// What makes the two cases distinguishable is therefore elapsed time and nothing else: the reaper
/// is a sibling thread woken by the same process exit, so if the child really went, its status is
/// here in microseconds. A second is three orders of magnitude of headroom, and it is paid only on a
/// path where the terminal is *already* dead — nobody is waiting on it.
///
/// **Never assert this number.** Assert the two outcomes: a session whose child exited says nothing
/// extra, and a session whose reader died under a live child says so.
pub const DEFAULT_READER_END_GRACE_MS: u64 = 1_000;

/// How many messages may be waiting to be typed into one terminal before a send is refused.
///
/// Splitting the write made `send()` take time, and anything that takes time can be queued behind
/// itself. Unbounded, a client looping on `session.input` would park every message it ever sent —
/// each one retained as a string, each one still to be typed a fifth of a second later — and the
/// terminal would keep producing turns long after the person stopped. Sixteen is far past any
/// human's backlog and small enough that a runaway client is told within a couple of seconds.
///
/// # Two facts keep this bound out of reach today, and neither is a guarantee
///
/// Recorded here because a refactor that removed either of them would make this constant load-bearing
/// for the first time, and nothing in the diff that did it would look related (issue #223):
///
/// - **Relay commands are serialised per machine.** `RelayForwarder::serve` *awaits*
///   `dispatch_frame`, so a second `session.input` is not even decoded until the first has been
///   answered. Sixteen concurrent sends is impossible over the relay by construction, not by design.
/// - **Local commands are detached, never cancelled.** `DaemonHost::handle` spawns
///   `manager.handle(..)` and drops the `JoinHandle`, so those *can* run concurrently — a local client
///   can genuinely reach this bound — but nothing ever aborts one, so no `send` future is dropped
///   part-way through.
///
/// The second fact is why the accounting behind this number was wrong for a long time without ever
/// being wrong *in production*: see [`QueuedSend`].
pub const MAX_QUEUED_SENDS: usize = 16;

/// One admitted in-flight `send`, released by `Drop`.
///
/// # The defect this replaces: issue #223
///
/// `send` used to bracket its body with `queued.fetch_add(1)` … `queued.fetch_sub(1)` and no guard.
/// Every early return between them was accounted for, because each one went through the same trailing
/// statement — but a **dropped future** does not reach any statement at all. Cancel a `send` between
/// those two lines and the decrement never runs, so the slot is leaked for the lifetime of the
/// session. Sixteen such cancellations and every later `session.input` is refused with "16 messages
/// are already waiting" against a queue that is empty, permanently, per session, and reported as
/// congestion rather than as the accounting bug it is.
///
/// **It was not reachable when it was found**, for the two reasons recorded on [`MAX_QUEUED_SENDS`],
/// and it is fixed anyway: both of those reasons are incidental, neither was asserted anywhere, and
/// any of a timeout around `send`, a cancellation token on the serve loop, or concurrency added to
/// the inbound path turns it on. A counter that can only drift upward is worth a guard whether or not
/// something currently drifts it — which is also why `Drop for PtySession` asserts that it came back
/// to zero.
///
/// # Admission is one atomic operation, not a load and then an add
///
/// The old pair also read the counter and incremented it in two steps, so two sends arriving together
/// could both see 15 and both be admitted. That is a smaller bug than the leak — one extra message
/// past a bound that is itself a round number — but `fetch_update` fixes it for free, and a check that
/// can be raced is not a bound.
#[derive(Debug)]
struct QueuedSend(Arc<AtomicU64>);

impl QueuedSend {
    /// A slot, or `None` when [`MAX_QUEUED_SENDS`] are already in flight.
    fn admit(queued: &Arc<AtomicU64>) -> Option<Self> {
        queued
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |in_flight| {
                (in_flight < MAX_QUEUED_SENDS as u64).then_some(in_flight + 1)
            })
            .ok()
            .map(|_| Self(Arc::clone(queued)))
    }
}

impl Drop for QueuedSend {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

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
    /// See [`DEFAULT_READER_END_GRACE_MS`]. Injectable so a test can reach the report without
    /// waiting out a second of a grace period whose *value* it must not assert.
    pub reader_end_grace_ms: u64,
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
            reader_end_grace_ms: DEFAULT_READER_END_GRACE_MS,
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
        Self {
            deps,
            gate: Arc::new(PtyApprovalGate::new()),
        }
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
    ) -> Result<
        (
            Arc<SessionApprovals>,
            ApprovalHookSettings,
            super::approval_gate::Registered,
        ),
        AdapterError,
    > {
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

        let vendor_session = opts
            .arg_str("sessionId")
            .or_else(|| opts.arg_str("resume"))
            .map(str::to_string);
        let approvals = Arc::new(SessionApprovals::new(vendor_session, deadline_ms));
        let registered = self
            .gate
            .register(
                Arc::clone(&approvals) as Arc<dyn super::approval_gate::ApprovalTarget>,
                shim_ms,
            )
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
        AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(SessionMode::Pty),
        }
    }

    /// The `claude` probe, shared with the SDK adapter: a terminal binding runs the same
    /// executable, so a machine with no Claude Code must stop advertising `claude/pty` for the same
    /// reason it stops advertising `claude/sdk`.
    fn probe(&self) -> Option<AdapterAvailability> {
        Some(crate::claude::claude_availability(SpawnVia::PortablePty).check())
    }

    /// The same executable under the PTY spawn method's own probe — which can resolve differently
    /// from the SDK adapter's, and that is the whole reason `claude_availability` is keyed on the
    /// method: an npm-installed Claude Code on Windows is launchable by one and not the other.
    fn executable(&self) -> Option<Result<String, String>> {
        Some(crate::claude::claude_availability(SpawnVia::PortablePty).resolved())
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

        let mut env = pty_child_env(&std::env::vars().collect(), &opts.env);
        if let Some((_, _, registered)) = &gated {
            env.extend(registered.env.clone());
        }

        // Built **before** the spawn, because the reader thread starts inside it and can end before
        // `spawn_pty` has even returned — a program that exits immediately does exactly that. So the
        // three things the report touches (`stopped`, the queue the async half drains, and the sink
        // the session emits on) all exist first, and none of them is reachable through the session
        // object that does not exist yet. See [`reader_end_sink`].
        let (sink, events) = queue::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let (reader_end_tx, reader_end_rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = match spawn_pty(&SpawnPtyOptions {
            file: executable,
            args: claude_pty_argv(&opts, gated.as_ref().map(|(_, settings, _)| settings)),
            cwd: opts.cwd.clone(),
            cols: opts.cols.unwrap_or(DEFAULT_PTY_COLS),
            rows: opts.rows.unwrap_or(DEFAULT_PTY_ROWS),
            env: Some(env),
            term: None,
            on_reader_end: Some(reader_end_sink(Arc::clone(&stopped), reader_end_tx)),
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
            reader_end_grace: Duration::from_millis(self.deps.reader_end_grace_ms),
            stopped,
            queued: Arc::new(AtomicU64::new(0)),
            writes: tokio::sync::Mutex::new(()),
            observations: Arc::new(AtomicU64::new(0)),
            warned_silent: Arc::new(AtomicBool::new(false)),
            bytes_since_send: Arc::new(AtomicU64::new(0)),
            transcript_path: opts.arg_str("transcriptPath").map(str::to_string),
            tail_offset: Arc::new(AtomicU64::new(0)),
            silence_armed: Arc::new(AtomicBool::new(false)),
            byte_sub: Mutex::new(None),
            verdict: Mutex::new(()),
        });

        session.start_channels(&opts, reader_end_rx);
        Ok((Box::new(SessionHandle(session)), events))
    }
}

/// The two halves of issue #222's reader-end report, wired together.
///
/// **Synchronous half: `stopped`.** Set on the reader's own thread, so it is true as early as it can
/// be — before the read loop has even returned. This is the part that turns #222 from logging into a
/// fix: from here `send` refuses instead of typing into a terminal whose output CADRE can no longer
/// see, which is precisely the "permanently input-deaf session that `ps` reports as running" #187
/// described.
///
/// **Early is not atomic**, and the claim is bounded accordingly: a `send` that already passed its own
/// `stopped` check can still write, because nothing makes check-and-write one operation. Every send
/// that *reaches* the check from here is refused, the second check after the submit delay catches one
/// that was mid-message, and #219's write refusal covers the remainder. (Raised by an independent
/// review, which was right that the first wording claimed a barrier.)
///
/// It is `stopped` rather than a new third flag on purpose, and it costs one thing worth naming: the
/// transcript poll loop is `while !stopped`, so it ends too. That is the right trade even though a
/// dead reader does not stop the CLI from *writing* its transcript — the session takes no more input
/// and CADRE can see nothing it does, so continuing to normalize a file for it would keep a chat view
/// growing under a terminal that is gone, which is the same disagreement between state and reality
/// pointing the other way.
///
/// **Asynchronous half: the queue.** Deciding whether this end is news needs a wait (see
/// [`DEFAULT_READER_END_GRACE_MS`]) and emits an event, neither of which belongs on a thread that is
/// exiting. So the reason is handed to [`report_reader_end`] through an unbounded queue, which
/// `send` cannot block on.
///
/// # What this deliberately does **not** do: end the session, or take it off the roster
///
/// #222 asked whether a dead reader should also flip the session's summary off `running`. It should
/// not, and the reason is that `running` is *true*: the child has not exited, and the daemon's only
/// path off the roster (`cadre-daemon`'s `finish_session`) is the agent's event stream ending, which
/// is the child's exit reported by the exit watcher below. Driving it from here would mean closing
/// the sink — declaring the conversation over — for a process that is still working, still writing
/// its transcript, and still the daemon's to kill.
///
/// What was wrong in #187 was never that `ps` said `running`. It was that **nothing else said
/// anything**: input was accepted into a void and no event named the state. Both of those are fixed
/// here, and the roster stays honest by leaving the process's own liveness to the process.
///
/// The pairing is worth stating out loud because it is not automatic in the other direction either:
/// `finish_session` returns early while a rebind is in flight and on an epoch mismatch, so `stopped`
/// and a `running` roster row can coexist by design. "Set `stopped`" was never a claim about the
/// roster, and reading it as one is how a later change would come to expect a transition nothing
/// emits.
fn reader_end_sink(
    stopped: Arc<AtomicBool>,
    reasons: tokio::sync::mpsc::UnboundedSender<ReaderEnd>,
) -> ReaderEndSink {
    ReaderEndSink::new(move |end| {
        stopped.store(true, Ordering::SeqCst);
        // Dropped in silence when nobody is draining: the async half returns once the child's exit
        // has been published, because the `exited` event says everything there is to say from then
        // on. A failed send here means exactly that, and is not a second thing to report.
        let _ = reasons.send(end);
    })
}

/// The `exited` status for one end of a terminal.
///
/// **`exitCode` alone is not the whole truth, and issue #222 is why.** `PtyExit::synthetic` is set
/// when the code is CADRE's stand-in rather than the child's — a `waitpid` that failed, or a reaper
/// that vanished — and a `1` from either is byte-identical to the `1` a crashing CLI reports. So the
/// stand-in is marked, and the reason it is a stand-in travels with it.
///
/// Additive: `phase` and `exitCode` keep their existing shape, because
/// `cadre-cli`'s wrapper matches `phase == "exited"` to end its terminal and reads `exitCode` for
/// its own status. A session CADRE lost track of still *ended* as far as that wrapper is concerned.
fn exited_status(exit: &PtyExit) -> serde_json::Value {
    let mut data = json!({ "phase": "exited", "exitCode": exit.exit_code });
    if let Some(reason) = &exit.synthetic {
        data["exitCodeSynthetic"] = json!(true);
        data["reason"] = json!(reason);
    }
    data
}

/// Does this exit account for a reader that has ended?
///
/// Only a status that is genuinely the child's does. A [`PtyExit::synthetic`] one is CADRE's stand-in
/// for a status it could not obtain, and its own reason says the process may still be running — using
/// it to explain away a dead reader would be one failure excusing another, and the two together are
/// the worst state issue #222 exists to name. `None` is "no exit has been published", which explains
/// nothing either. (Raised by an independent review.)
fn exit_explains_reader_end(exit: Option<&PtyExit>) -> bool {
    exit.is_some_and(|exit| !exit.is_synthetic())
}

/// Say that this terminal's byte stream ended — but only if the child exiting is not the explanation.
///
/// Split out of the task that calls it so the decision is testable at both of its outcomes without
/// a real `claude`: the whole content of this function is *which* of them happens.
///
/// # A **real** exit explains this end; a synthetic one does not
///
/// `handle.wait()` resolving is not on its own evidence that the child went — [`PtyExit::synthetic`]
/// is CADRE's stand-in for a status it could not obtain, and its own reason says "the process may
/// still be running". Suppressing the report on one of those would use a failure to explain a
/// failure, and the two together (a terminal gone deaf *and* a child that could not be reaped) is the
/// worst state this whole change exists to name. So only a status that is genuinely the child's
/// counts. (Raised by an independent review.)
///
/// # What the wording may claim is bounded by what a timeout proves
///
/// A grace period that elapsed proves that **no exit was observed in it**, not that the process is
/// alive: the reaper thread or this task could simply have been starved. So the reason says what was
/// seen — the stream ended, and no exit followed within the window — and leaves the inference to a
/// reader who can go and look at the pid. Same rule as
/// [`DEFAULT_TRANSCRIPT_SILENCE_MS`]'s wording, and for the same reason. (Raised by an independent
/// review.)
async fn report_reader_end(
    sink: &EventSink,
    handle: &PtyHandle,
    grace: Duration,
    pid: u32,
    end: &ReaderEnd,
) {
    if exit_explains_reader_end(
        tokio::time::timeout(grace, handle.wait())
            .await
            .ok()
            .as_ref(),
    ) {
        // The child exited, which is what closed the slave, which is what ended the read. The
        // `exited` event carries this end already and is the authoritative statement about it.
        return;
    }
    // Re-read without waiting, immediately before speaking. The window between the timeout firing
    // and this emit is a scheduler hop, and an exit landing inside it would make this aside both
    // wrong and *late* — the caller emits `exited` next, so the two would be adjacent and would
    // disagree. Not a lock, and it does not need to be: the caller's ordering is what guarantees this
    // aside precedes `exited`, and this only stops it being raised about an end already explained.
    if exit_explains_reader_end(handle.exit_watch().borrow().as_ref()) {
        return;
    }
    let window = grace.as_millis();
    sink.emit(
        EventKind::Status,
        json!({
            "phase": "running",
            "terminal": false,
            "reason": format!(
                "this terminal's output stream ended ({}) and pid {pid} reported no exit in the \
                 {window}ms since; nothing more can be read from this terminal, and a message sent \
                 to this session from here is refused rather than typed into something whose \
                 effect nobody can see — stop it and rebind",
                end.describe()
            ),
        }),
    );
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
///   It is asked **on every turn**, not once per session. The predicate is "this window elapsed and
///   [`PtySession::observations`] did not move", so a transcript that worked and then stopped is
///   reported — which is how a `pty` binding actually fails, since the user turn that starts a
///   block is itself a line and the old first-line-only check called that healthy for the rest of
///   the session. Two things keep it from crying wolf: the counter is over *normalized events*, so
///   a channel producing anything a chat view can draw disarms it; and an outstanding approval
///   disarms it too, because a session waiting on a human is not a session whose transcript died.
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
    reader_end_grace: Duration,
    stopped: Arc<AtomicBool>,
    queued: Arc<AtomicU64>,
    /// Serializes `send()`, so two messages cannot interleave across the gap before the CR.
    writes: tokio::sync::Mutex<()>,
    /// Normalized events this binding's transcript has produced, ever.
    ///
    /// A counter and not a latch, which is the whole of the watchdog's re-founding: a check asks
    /// "has anything arrived since I armed", and a latch can only answer that once. Counting
    /// *normalized* events rather than lines is the second half — a record CADRE cannot normalize
    /// leaves the chat view as empty as no record at all.
    observations: Arc<AtomicU64>,
    /// Whether a silence warning is currently standing. **Not** "has ever warned": it is cleared by
    /// the retraction, so a channel that recovered and went quiet again can be reported again.
    warned_silent: Arc<AtomicBool>,
    /// Terminal bytes seen during the window that is armed now. Reset and re-subscribed per arming;
    /// see [`PtySession::arm_silence_check`].
    bytes_since_send: Arc<AtomicU64>,
    transcript_path: Option<String>,
    tail_offset: Arc<AtomicU64>,
    /// One window at a time. Not a record of whether the check has ever run.
    silence_armed: Arc<AtomicBool>,
    byte_sub: Mutex<Option<crate::types::Subscription>>,
    /// Serializes the watchdog's warn / retract decision.
    ///
    /// The decision is three steps — compare the observation count, flip [`Self::warned_silent`],
    /// say so — taken from two tasks: a check expiring, and a transcript line arriving. Atomics make
    /// each step atomic and the sequence atomic in none, which admits a retraction published before
    /// the warning it retracts and a warning that no later line can take back. Held across
    /// `sink.emit`, which is a send on an unbounded channel and never blocks; nothing awaits under
    /// it.
    verdict: Mutex<()>,
}

impl PtySession {
    fn start_channels(
        self: &Arc<Self>,
        opts: &SpawnOptions,
        mut reader_ends: tokio::sync::mpsc::UnboundedReceiver<ReaderEnd>,
    ) {
        // The lifecycle watcher: the reader-end aside (issue #222), then the exit.
        //
        // **One task rather than two, and the ordering is the reason.** Both of these emit on the
        // same stream and the exit *closes* it, so two tasks would race — a reader-end aside whose
        // grace expired just as the child went could land after `exited` (out of order) or after
        // `close` (swallowed), nondeterministically. Sequencing them here makes "`exited` is the last
        // event" hold by construction, which is what the close below already claims. It costs no
        // latency: `report_reader_end` returns the instant the exit arrives, so the ordinary path
        // spends nothing here. (Raised by an independent review.)
        //
        // The `select!` is what keeps a *missing* reader end from delaying the exit forever: the
        // reader thread owns the sender and a reader parked in `pause` never drops it, so `recv()`
        // alone is not a lifetime.
        let session = Arc::clone(self);
        let handle = Arc::clone(&self.handle);
        let grace = self.reader_end_grace;
        let pid = self.channel.pid();
        tokio::spawn(async move {
            // `stopped` is already set by the time anything arrives here — that happens on the
            // reader's own thread, see [`reader_end_sink`] — so this only decides whether the end is
            // news and says so.
            let reader_end = tokio::select! {
                end = reader_ends.recv() => end,
                _ = handle.wait() => None,
            };
            if let Some(end) = reader_end {
                report_reader_end(&session.sink, &handle, grace, pid, &end).await;
            }

            // The exit. Ends the session exactly as an SDK query completing does — said as a
            // *status* rather than an error even for a non-zero code, because a human typing `/exit`
            // in the TUI is the ordinary way a PTY binding ends and the exit code is what tells the
            // two cases apart.
            let exit = handle.wait().await;
            // `stopped` is set here too, and that is what makes the split write safe. A message
            // being typed when the CLI exits has its CR still to come; without this the Return
            // would be written into a dead PTY, every queued message behind it would be typed into
            // the same nothing, and the silence check would be armed for a session that had already
            // ended.
            session.disarm().await;
            session.sink.emit(EventKind::Status, exited_status(&exit));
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
                    let opts = TranscriptNormalizeOptions::raw(raw_unknown);
                    let events = normalize_claude_transcript_line(&line, &opts);
                    // Counted **before** the events are pushed, so the counter can only lead the
                    // sink and never lag it. Counting afterwards leaves a window in which a check
                    // expiring reads an unmoved count and reports a dead transcript whose events
                    // are already in the stream. (Raised by an independent review.)
                    session.note_observations(events.len() as u64);
                    for event in events {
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

    /// The structure channel produced something a chat view can draw.
    ///
    /// **Normalized events, not raw lines**, which is the difference §3b's reducer establishes and
    /// this borrows: a transcript being written with records CADRE cannot normalize leaves the chat
    /// view exactly as empty as one that is not written at all, and counting bytes calls that
    /// healthy. A line that yields nothing therefore proves nothing and is not counted.
    ///
    /// Retracts a standing warning as well. `warned_silent` is cleared here rather than latched for
    /// the session, which is what lets a channel that recovered and then went quiet again be
    /// reported a second time.
    fn note_observations(&self, produced: u64) {
        if produced == 0 {
            return;
        }
        // Under the verdict lock, because "count it, decide whether a warning stands, and retract
        // it" has to be one step against a check expiring in the same instant. With three separate
        // atomics each move is atomic and the sequence is not, which admits a retraction published
        // before the warning it retracts. (Raised by an independent review.)
        let _verdict = self
            .verdict
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.observations.fetch_add(produced, Ordering::SeqCst);
        if !self.warned_silent.swap(false, Ordering::SeqCst) {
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

    /// Arm the divergence check on a send. See the type comment for why a send and not bytes.
    ///
    /// **Re-armable, and that is the whole re-founding.** The predicate is "this window elapsed and
    /// the observation count did not move", asked afresh on every turn, where the three ad-hoc flags
    /// it replaces could only ask it once and only before the first line. `silence_armed` survives
    /// as the "one window at a time" guard and nothing more.
    ///
    /// **A send arriving while a window is open gets no window of its own**, and that is a stated
    /// limitation rather than an oversight. Giving it one means two timers sharing `before`, the
    /// byte counter and the subscription, which is a generation problem for a check whose whole
    /// output is one advisory line. What it costs is a second turn inside ten seconds of the first
    /// going unchecked — on a channel that demonstrably worked ten seconds ago, and the turn after
    /// the window closes is checked normally. The check it replaces did not cover that case either,
    /// nor any case after the first line.
    fn arm_silence_check(self: &Arc<Self>) {
        if self.transcript_path.is_none() {
            return;
        }
        // Read **before** the window is declared open, which is the conservative order: an
        // observation landing between this load and the swap disarms the check that is about to be
        // armed, where reading afterwards would fold that observation into the baseline and warn
        // about a line that had already arrived. A missed warning is recoverable by the next send;
        // a warning about a healthy transcript is what this check exists not to do.
        let before = self.observations.load(Ordering::SeqCst);
        if self.silence_armed.swap(true, Ordering::SeqCst) {
            return;
        }
        // Subscribed per arming, and dropped when the window closes. Two reasons, and the second is
        // a defect the first version had: counting bytes for the whole life of a healthy binding
        // subscribes a listener to a TUI's redraws for nothing, and a subscription taken once at
        // start-up and dropped at the first line answers zero for every later check — so a warning
        // about a live terminal would say it had produced nothing.
        self.bytes_since_send.store(0, Ordering::SeqCst);
        let counter = Arc::clone(&self.bytes_since_send);
        // `on_live_data`: a counter is not a viewer, and must not take the start-up output the
        // terminal holds for the daemon's bridge if a send lands before the bridge is installed.
        let sub = self.channel.on_live_data(Box::new(move |chunk| {
            counter.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        }));
        *self
            .byte_sub
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sub);
        let session = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(session.transcript_silence).await;
            // This window's byte accounting is read and torn down **before** the flag is released,
            // and the verdict is taken before it too. Releasing first lets a fresh arming zero the
            // counter this check is about to read and install a subscription this task then drops
            // on its behalf, leaving the next warning blind to a live terminal. (Raised by an
            // independent review.)
            let bytes = session.bytes_since_send.load(Ordering::SeqCst);
            *session
                .byte_sub
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            session.report_silence(before, bytes);
            session.silence_armed.store(false, Ordering::SeqCst);
        });
    }

    /// Say the structure channel looks dead, unless something says otherwise.
    ///
    /// Taken under the verdict lock so that the comparison, the flag and the emission are one step
    /// against a transcript line arriving in the same instant — see [`PtySession::verdict`].
    fn report_silence(&self, before: u64, bytes: u64) {
        let _verdict = self
            .verdict
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.stopped.load(Ordering::SeqCst)
            || self.observations.load(Ordering::SeqCst) != before
            // **`requires_action`, computed locally.** The reducer's state is the daemon's and is
            // not reachable from here, but the fact underneath it is this driver's own: a question
            // CADRE asked and nobody has answered. A block that begins with no intervening
            // observation is the one case the counter cannot cover, and this is what separates
            // "waiting for a human" from "the transcript is dead".
            || self.approvals.as_ref().is_some_and(|a| a.open_count() > 0)
            || self.warned_silent.swap(true, Ordering::SeqCst)
        {
            return;
        }
        let seconds = self.transcript_silence.as_secs();
        let terminal = if bytes > 0 {
            "the terminal is producing output"
        } else {
            "the terminal has produced nothing either"
        };
        self.sink.emit(
            EventKind::Status,
            json!({
                "phase": "running",
                "structured": false,
                "reason": format!(
                    "no transcript lines {seconds}s after a message was sent ({terminal}); \
                     chat stays empty while {} is not being written",
                    self.transcript_path.clone().unwrap_or_else(|| "the transcript".into())
                ),
            }),
        );
    }

    /// Stop writing and stop watching. Shared by `stop()` and by the CLI exiting on its own,
    /// because "this PTY takes no more writes" is true of both and only one of them is under
    /// anyone's control.
    async fn disarm(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        *self
            .byte_sub
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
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

/// **The detector for issue #223, and the only place the leak is observable.**
///
/// `queued` can only be read *meaningfully* at a moment when no send can be in flight, and there is
/// exactly one such moment: this one. Every `send` future borrows `&self` through the `SessionHandle`
/// that owns an `Arc<PtySession>`, so no future can outlive the last `Arc` — by the time this runs,
/// every slot that was ever admitted has been released or leaked, and nothing else will change the
/// number.
///
/// A `debug_assert!` rather than a log, because a counter that drifts upward has no self-correcting
/// path: the leak is silent until the sixteenth one, and by then it presents as congestion on an
/// empty queue with nothing to connect it to whatever introduced it. Failing the test run that
/// introduces it is the only cheap way to hear about it. Release builds pay nothing.
impl Drop for PtySession {
    fn drop(&mut self) {
        debug_assert_eq!(
            self.queued.load(Ordering::SeqCst),
            0,
            "a PTY session ended with in-flight sends still counted, which is a leaked queue slot: \
             every `send` holds a `QueuedSend` and no future can outlive this object, so a non-zero \
             count here means one was admitted and never released"
        );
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
    /// The slot is held by a [`QueuedSend`] rather than released by a matching statement, because
    /// this future can be **dropped** at any await in it and a dropped future runs no statements
    /// (issue #223).
    ///
    /// No echo of our own: §7.2 R2 forbids optimistic rendering in `pty` mode, because the PTY
    /// echoes the keystrokes to every terminal view and the CLI later writes the user turn to the
    /// transcript. The daemon enforces that; this method only types.
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let session = &self.0;
        let Some(_slot) = QueuedSend::admit(&session.queued) else {
            return Err(AdapterError::BadRequest(format!(
                "{MAX_QUEUED_SENDS} messages are already waiting to be typed into this terminal; \
                 wait for them to be sent"
            )));
        };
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
        // No `fetch_sub` here: `_slot` releases it on the way out of this scope, which is the only
        // exit a *dropped* future takes as well. See [`QueuedSend`].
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
        approvals
            .respond(request_id, allow, by)
            .map_err(AdapterError::BadRequest)
    }

    /// §4.2's explicit interrupt: for a TUI that is Ctrl-C, not an API call.
    ///
    /// Reported for the reason [`PtyChannel::write`] now answers at all: this returns a `Result`, so
    /// a Ctrl-C that never reached the terminal has somewhere to be said, and a rebind that believes
    /// it interrupted a turn it did not is a worse lie than a failed interrupt.
    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        if !self.0.channel.write(&[0x03]) {
            return Err(AdapterError::BadRequest(
                "this terminal did not accept the interrupt".to_string(),
            ));
        }
        Ok(InterruptOutcome::Confirmed)
    }

    async fn wait_for_exit(&self) -> Result<(), AdapterError> {
        let exit = self.0.handle.wait().await;
        match exit.synthetic {
            Some(reason) => Err(AdapterError::Other(reason)),
            None => Ok(()),
        }
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        // Not short-circuited on `stopped`, which the CLI exiting on its own also sets: a caller
        // that stops an already-exited session still expects the stream closed and the tailer
        // stopped. The *kill* is idempotent in the PTY layer, so there is nothing to guard here.
        //
        // **And the kill is no longer guarded on `stopped` either, which issue #222 made a
        // correctness matter rather than a tidy-up.** This used to skip `kill()` when `stopped` was
        // already set, on the reasoning that only an exit sets it — and once the reader's death sets
        // it too, that reasoning inverts: the one session that most needs killing, a live child
        // behind a dead terminal, would have been the one `stop` left running. `PtyHandle::kill`
        // already asks the only question worth asking (`exited`, the child's own state) and is
        // documented as a no-op past it, so the guard here was never doing anything but shadowing
        // that check with a worse one. (Found by an independent review.)
        self.0.disarm().await;
        self.0.handle.stop_child().await;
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
    use super::super::approval_gate::{ApprovalTarget, HookRequest};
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
        let rebind = claude_pty_argv(
            &opts_with(json!({ "sessionId": "s-1", "resume": "s-1" })),
            None,
        );
        assert_eq!(rebind, vec!["--resume", "s-1"]);
        assert!(!rebind.contains(&"--session-id".to_string()));
    }

    /// A terminal binding honours `SpawnArgs.mcpServers` too — additively, since it loads the CLI's
    /// own stack by passing no `--setting-sources` — and, as on the SDK side, an empty map is not a
    /// flag. This field used to be dropped here entirely.
    #[test]
    fn cadres_mcp_servers_reach_a_terminal_binding_and_an_empty_map_adds_nothing() {
        let mut opts = opts_with(json!({ "sessionId": "s-1" }));
        opts.mcp_servers.insert(
            "weather".into(),
            serde_json::from_value(json!({ "command": "npx", "args": ["-y", "weather-mcp"] }))
                .unwrap(),
        );
        let argv = claude_pty_argv(&opts, None);
        let at = argv
            .iter()
            .position(|a| a == "--mcp-config")
            .unwrap_or_else(|| panic!("{argv:?}"));
        let config: serde_json::Value = serde_json::from_str(&argv[at + 1]).unwrap();
        assert_eq!(
            config["mcpServers"]["weather"]["command"],
            json!("npx"),
            "{config}"
        );
        assert_eq!(config["mcpServers"].as_object().unwrap().len(), 1);
        assert!(
            !argv.contains(&"--strict-mcp-config".to_string()),
            "additive, as the CLI is: {argv:?}"
        );

        let bare = claude_pty_argv(&opts_with(json!({ "sessionId": "s-1" })), None);
        assert!(!bare.contains(&"--mcp-config".to_string()), "{bare:?}");
    }

    #[test]
    fn a_rebind_never_forks_unless_asked() {
        let plain = claude_pty_argv(&opts_with(json!({ "resume": "s-1" })), None);
        assert!(!plain.contains(&"--fork-session".to_string()));
        let forked = claude_pty_argv(
            &opts_with(json!({ "resume": "s-1", "forkSession": true })),
            None,
        );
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
        assert!(
            argv.last().unwrap().contains("PreToolUse"),
            "CADRE's must be last"
        );
    }

    #[test]
    fn cli_args_are_passed_through_untouched_including_a_reserved_flag() {
        // Nothing is filtered here, deliberately: `--bare` is refused *upstream*, where the refusal
        // can be reported to the caller, rather than silently dropped here where it cannot. An
        // adapter that quietly removed arguments would make the process disagree with the request.
        let argv = claude_pty_argv(
            &opts_with(json!({ "cliArgs": ["--bare", "--verbose"] })),
            None,
        );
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
        assert!(!env
            .keys()
            .any(|k| k.eq_ignore_ascii_case("CLAUDE_CODE_CHILD_SESSION")));
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    }

    /// #977: an inherited entrypoint would make CADRE's own interactive session read as whatever
    /// launched the daemon - `sdk-cli`, and hidden as an agent's run - so the child writes its own.
    #[test]
    fn an_inherited_entrypoint_is_not_handed_to_the_interactive_cli() {
        let base: std::collections::BTreeMap<String, String> = [
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("CLAUDE_CODE_ENTRYPOINT".to_string(), "sdk-cli".to_string()),
        ]
        .into_iter()
        .collect();
        let env = pty_child_env(&base, &std::collections::BTreeMap::new());
        assert!(!env
            .keys()
            .any(|k| k.eq_ignore_ascii_case("CLAUDE_CODE_ENTRYPOINT")));
    }

    #[test]
    fn binding_overrides_are_merged_over_the_daemons_environment_not_instead_of_it() {
        let base: std::collections::BTreeMap<String, String> =
            [("PATH".to_string(), "/usr/bin".to_string())]
                .into_iter()
                .collect();
        let overrides: std::collections::BTreeMap<String, String> =
            [("ANTHROPIC_BASE_URL".to_string(), "http://x".to_string())]
                .into_iter()
                .collect();
        let env = pty_child_env(&base, &overrides);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("http://x")
        );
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
        assert_eq!(
            adapter.gate().registered(),
            0,
            "nothing may be armed for a refused spawn"
        );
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
        assert_eq!(
            adapter.gate().bound_port(),
            0,
            "the listener must have closed too"
        );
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
            let channel = Arc::new(Self {
                budget: Arc::clone(&budget),
                typed: Arc::clone(&typed),
            });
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
    ///
    /// The third return is the **production** reader-end sink over this session's own `stopped`, so a
    /// test can do what the reader thread does without a terminal that has to be made to die. It is
    /// built by [`reader_end_sink`] rather than by the test, because a test that set `stopped`
    /// itself would assert nothing about the wiring.
    fn session_over(channel: Arc<dyn PtyChannel>) -> (SessionHandle, Events, ReaderEndSink) {
        session_over_handle(channel, pty_that(false))
    }

    /// The same, over a caller-supplied terminal — for the one test whose child has to still be
    /// running when `stop` reaches it.
    fn session_over_handle(
        channel: Arc<dyn PtyChannel>,
        handle: PtyHandle,
    ) -> (SessionHandle, Events, ReaderEndSink) {
        let (sink, events) = queue::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        // The receiver is dropped: nothing here runs the async half, and the sink is documented to
        // treat a queue nobody drains as a non-event.
        let (reasons, _) = tokio::sync::mpsc::unbounded_channel();
        let on_reader_end = reader_end_sink(Arc::clone(&stopped), reasons);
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
            reader_end_grace: Duration::from_millis(DEFAULT_READER_END_GRACE_MS),
            stopped,
            queued: Arc::new(AtomicU64::new(0)),
            writes: tokio::sync::Mutex::new(()),
            observations: Arc::new(AtomicU64::new(0)),
            warned_silent: Arc::new(AtomicBool::new(false)),
            bytes_since_send: Arc::new(AtomicU64::new(0)),
            // `None`, so nothing arms the divergence check: this test is about the write, and an
            // armed check would leave a timer running past the assertion.
            transcript_path: None,
            tail_offset: Arc::new(AtomicU64::new(0)),
            silence_armed: Arc::new(AtomicBool::new(false)),
            byte_sub: Mutex::new(None),
            verdict: Mutex::new(()),
        });
        (SessionHandle(session), events, on_reader_end)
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
        let (session, _events, _on_reader_end) = session_over(channel);

        // The control: while the channel accepts, the message is typed and submitted.
        session
            .send("hello")
            .await
            .expect("a channel that accepts must deliver");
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
        session
            .send("again")
            .await
            .expect("a recovered channel must deliver");
    }

    /// A terminal that took the text and then refused the Return is a **third** state, and the
    /// refusal has to name it: the message is not delivered, but re-sending it would type it twice.
    #[tokio::test]
    async fn a_refused_submit_is_reported_as_unconfirmed_rather_than_as_nothing_typed() {
        let (channel, budget, typed) = RefusingChannel::open();
        let (session, _events, _on_reader_end) = session_over(channel);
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
        let (session, _events, _on_reader_end) = session_over(channel);
        session
            .interrupt()
            .await
            .expect("an accepting terminal takes the interrupt");
        budget.store(0, Ordering::SeqCst);
        session
            .interrupt()
            .await
            .expect_err("a refused interrupt must not be reported as done");
    }

    /// **Issue #222.** A terminal whose reader has died takes no more messages.
    ///
    /// The channel here *accepts* every write, which is the whole point: this is not #219's refusal
    /// coming back. The master is perfectly willing; there is simply nobody left reading the other
    /// end, so a message typed into it is a message the person who sent it will never see again.
    /// Before this, `stopped` stayed false through a reader's death, `send` answered `Ok(())`, and
    /// `ps` reported the session `running` — #187's exact shape.
    #[tokio::test]
    async fn a_dead_reader_refuses_the_next_send_rather_than_typing_into_a_terminal_nobody_reads() {
        let (channel, _budget, typed) = RefusingChannel::open();
        let (session, _events, on_reader_end) = session_over(channel);
        session
            .send("while it was alive")
            .await
            .expect("a live terminal takes a message");

        // Exactly what the reader thread does on its way out.
        on_reader_end.report(ReaderEnd::Eof);

        let refused = session
            .send("after the reader died")
            .await
            .expect_err("a terminal nobody is reading must refuse, not accept in silence");
        assert!(
            refused.to_string().contains("has ended"),
            "the refusal must say the session is over rather than blame the write: {refused}"
        );
        assert_eq!(
            String::from_utf8_lossy(&typed.lock().expect("typed").clone()),
            "while it was alive\r",
            "nothing may be typed into a terminal whose reader has ended, even though the channel \
             would have accepted it"
        );
    }

    /// A child that exits and a `sleep` that does not, for the two outcomes of the reader-end report.
    fn pty_that(lives: bool) -> PtyHandle {
        let (file, args): (&str, &[&str]) = match (cfg!(windows), lives) {
            (true, true) => ("cmd.exe", &[]),
            (true, false) => ("cmd.exe", &["/c", "exit"]),
            (false, true) => ("/bin/sh", &["-c", "exec sleep 60"]),
            (false, false) => ("/bin/sh", &["-c", "exit 0"]),
        };
        spawn_fixture_pty(file, args)
    }

    fn spawn_fixture_pty(file: &str, args: &[&str]) -> PtyHandle {
        spawn_pty(&SpawnPtyOptions {
            file: file.into(),
            args: args.iter().map(|&arg| arg.into()).collect(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: DEFAULT_PTY_COLS,
            rows: DEFAULT_PTY_ROWS,
            env: None,
            term: None,
            on_reader_end: None,
        })
        .expect("a PTY and a shell")
    }

    /// **Issue #222.** The reader ending under a *live* child is the state that used to be silent, and
    /// it is now a sentence naming the pid and what it means for the person typing.
    #[tokio::test]
    async fn a_reader_that_ends_under_a_live_child_is_reported_with_its_reason() {
        let handle = pty_that(true);
        let (sink, mut events) = queue::channel();
        // A grace period short enough for a test, whose *value* is deliberately not what is asserted.
        report_reader_end(
            &sink,
            &handle,
            Duration::from_millis(50),
            4242,
            &ReaderEnd::Error("Input/output error (os error 5)".to_string()),
        )
        .await;
        handle.kill();
        let event = events
            .try_recv()
            .expect("a reader that died under a live child must be said");
        assert_eq!(event.kind, EventKind::Status);
        assert_eq!(event.data["terminal"], json!(false));
        let reason = event.data["reason"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(
            reason.contains("os error 5"),
            "the reason must carry the read's own error: {reason}"
        );
        assert!(reason.contains("4242"), "and the pid it is about: {reason}");
        assert!(
            reason.contains("refused"),
            "and what it means for a sender: {reason}"
        );
        // What a timeout proves is that no exit was *observed*, not that the process is alive, and the
        // wording is held to that. (Raised by an independent review.)
        assert!(
            reason.contains("reported no exit"),
            "the reason must state the observation rather than infer liveness from it: {reason}"
        );
        assert!(
            events.try_recv().is_none(),
            "one report, not a stream of them"
        );
    }

    /// **Issue #222, found by review.** Only a status that is genuinely the child's explains a reader
    /// that ended.
    ///
    /// `handle.wait()` resolving is not evidence the child went: `PtyExit::unknown` is CADRE's
    /// stand-in for a status it could not obtain, and its own reason says the process may still be
    /// running. Suppressing the report on one of those would use a failure to explain a failure — and
    /// a terminal gone deaf *plus* a child that could not be reaped is the worst state this change
    /// exists to name, so it is the one that must not be swallowed.
    ///
    /// The predicate is asserted rather than the whole path, for the reason `process.rs` records
    /// beside the same limit: a `waitpid` failure cannot be provoked from a test, so there is no way
    /// to hand `report_reader_end` a synthetic exit through a real handle.
    #[test]
    fn a_status_cadre_invented_does_not_explain_a_dead_reader_away() {
        assert!(
            exit_explains_reader_end(Some(&PtyExit::child(0))),
            "a child that really exited is what ends a read"
        );
        assert!(
            exit_explains_reader_end(Some(&PtyExit::child(1))),
            "including a crash"
        );
        assert!(
            !exit_explains_reader_end(Some(&PtyExit::unknown("waiting on the child failed"))),
            "a code CADRE invented explains nothing; the two failures together are the point"
        );
        assert!(
            !exit_explains_reader_end(None),
            "no exit at all explains nothing either"
        );
    }

    /// **Issue #222, found by review.** A session whose reader died is still killable.
    ///
    /// `stop()` used to skip the kill whenever `stopped` was set, which was safe only while an exit
    /// was the one thing that set it. Once a dead reader sets it too, that guard would leave the one
    /// session that most needs killing — a live child behind a deaf terminal — running, and `stop`
    /// would report success for it.
    #[tokio::test]
    async fn a_session_whose_reader_died_is_still_killed_by_stop() {
        let (channel, _budget, _typed) = RefusingChannel::open();
        let (session, _events, on_reader_end) = session_over_handle(channel, pty_that(true));
        on_reader_end.report(ReaderEnd::Eof);
        assert!(
            session.0.stopped.load(Ordering::SeqCst),
            "the reader's death set `stopped`"
        );

        session.stop().await.expect("stop must not refuse");
        // The child was alive when `stop` ran, so this resolving at all is the assertion: without the
        // kill it never does.
        tokio::time::timeout(Duration::from_secs(30), session.0.handle.wait())
            .await
            .expect("a stopped session's child must actually be killed");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn stop_escalates_when_the_terminal_child_ignores_hangup() {
        assert_hangup_ignoring_child_stops(false).await;
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn cancelling_stop_still_kills_a_terminal_child_that_ignores_hangup() {
        assert_hangup_ignoring_child_stops(true).await;
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    async fn assert_hangup_ignoring_child_stops(cancel_stop: bool) {
        let handle = spawn_fixture_pty("/bin/sh", &["-c", "trap '' HUP; printf R; read -r line"]);
        let (ready, mut started) = tokio::sync::mpsc::unbounded_channel();
        // The first subscriber also receives any readiness byte already in the startup backlog.
        let _sub = handle.channel().on_data(Box::new(move |bytes| {
            if bytes.contains(&b'R') {
                let _ = ready.send(());
            }
        }));
        let readiness = tokio::time::timeout(Duration::from_secs(5), started.recv()).await;
        if !matches!(readiness, Ok(Some(()))) {
            handle.force_kill();
            panic!("the terminal child did not confirm its HUP handler was installed");
        }
        let (channel, _budget, _typed) = RefusingChannel::open();
        let (session, _events, on_reader_end) = session_over_handle(channel, handle);
        assert!(session.0.handle.exit_watch().borrow().is_none());
        on_reader_end.report(ReaderEnd::Eof);

        if cancel_stop {
            let mut stop = Box::pin(session.stop());
            assert!(futures::poll!(stop.as_mut()).is_pending());
        } else {
            session.stop().await.expect("stop must not refuse");
        }
        let result = tokio::time::timeout(Duration::from_secs(5), session.0.handle.wait()).await;
        // Release the fixture even if an implementation without escalation fails the test.
        session.0.handle.force_kill();
        let exit = result.expect("stop must terminate the child even when it ignores SIGHUP");
        assert!(!exit.is_synthetic(), "stop must observe a real child exit");
    }

    /// …and the ordinary end says nothing extra, which is what keeps the report above worth reading.
    ///
    /// A child exiting is what closes the slave, which is what ends the read — so on a healthy
    /// session both threads fire at once, in an order nothing guarantees. A report emitted
    /// unconditionally would appear on *every* exit, ahead of the `exited` event that already
    /// explains it. See [`DEFAULT_READER_END_GRACE_MS`].
    #[tokio::test]
    async fn a_reader_that_ended_because_the_child_exited_adds_nothing_to_the_exit() {
        let handle = pty_that(false);
        let exit = tokio::time::timeout(Duration::from_secs(30), handle.wait())
            .await
            .expect("the child must exit");
        assert!(!exit.is_synthetic(), "a reaped child's code is its own");
        let (sink, mut events) = queue::channel();
        report_reader_end(
            &sink,
            &handle,
            Duration::from_secs(5),
            handle.channel().pid(),
            &ReaderEnd::Eof,
        )
        .await;
        assert!(
            events.try_recv().is_none(),
            "the exit explains this end, and a warning on every healthy session is how a reader \
             learns to ignore the one that matters"
        );
    }

    /// **Issue #223.** A `send` future dropped part-way through returns its queue slot.
    ///
    /// The cancellation is made deterministic by taking the lock `send` waits on, which parks the
    /// future at the one await that every `send` reaches and none can skip. Without the RAII guard
    /// the trailing `fetch_sub` is simply never reached — a dropped future runs no statements — and
    /// the slot is leaked for the life of the session. Sixteen of these and every later
    /// `session.input` is refused with "16 messages are already waiting" against an empty queue.
    ///
    /// The counter is read directly rather than by sending sixteen times and watching the seventeenth
    /// fail: the leak is one increment, and a test that needed sixteen of them to see it would
    /// describe the *symptom* a user reports instead of the defect.
    #[tokio::test]
    async fn a_send_dropped_before_it_finishes_returns_its_queue_slot() {
        let (channel, _budget, typed) = RefusingChannel::open();
        let (session, _events, _on_reader_end) = session_over(channel);
        assert_eq!(session.0.queued.load(Ordering::SeqCst), 0);

        // Held for the whole cancellation, so the future below cannot get past the lock and is
        // certain to be dropped mid-flight rather than after finishing.
        let order = session.0.writes.lock().await;
        let mut cancelled = Box::pin(session.send("never typed"));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut cancelled)
                .await
                .is_err(),
            "the write lock is held, so this send must still be in flight"
        );
        assert_eq!(
            session.0.queued.load(Ordering::SeqCst),
            1,
            "an in-flight send occupies a slot; that is what makes the leak possible"
        );

        drop(cancelled);
        assert_eq!(
            session.0.queued.load(Ordering::SeqCst),
            0,
            "a cancelled send must return its slot — a counter that only rises refuses every later \
             message with a full queue while the queue is empty"
        );
        drop(order);

        // And the session still works, which is the consequence the count stands for.
        session
            .send("typed")
            .await
            .expect("a session with its slots back must still accept");
        assert_eq!(
            String::from_utf8_lossy(&typed.lock().expect("typed").clone()),
            "typed\r",
            "the cancelled message was never written, and the next one was"
        );
    }

    /// …and admission is one atomic step, so a bound that says sixteen means sixteen.
    #[tokio::test]
    async fn the_queue_admits_exactly_its_bound_and_then_refuses() {
        let (channel, _budget, _typed) = RefusingChannel::open();
        let (session, _events, _on_reader_end) = session_over(channel);
        let queued = Arc::clone(&session.0.queued);
        let admitted: Vec<_> = (0..MAX_QUEUED_SENDS)
            .map(|_| QueuedSend::admit(&queued).expect("under the bound"))
            .collect();
        assert_eq!(queued.load(Ordering::SeqCst), MAX_QUEUED_SENDS as u64);
        assert!(QueuedSend::admit(&queued).is_none(), "the bound is a bound");
        // Refused *by the same accounting* the public path uses, so the message a caller sees is the
        // queue-full one rather than a write failure.
        let refused = session
            .send("seventeenth")
            .await
            .expect_err("a full queue refuses");
        assert!(refused.to_string().contains("already waiting"), "{refused}");
        drop(admitted);
        assert_eq!(
            queued.load(Ordering::SeqCst),
            0,
            "releasing every slot empties the queue"
        );
    }

    /// **Issue #222.** A code CADRE invented is marked as such in the one event a client reads to
    /// find out how a session ended.
    #[test]
    fn an_exit_status_cadre_had_to_invent_says_so_where_a_client_will_see_it() {
        let real = exited_status(&PtyExit::child(1));
        assert_eq!(real, json!({ "phase": "exited", "exitCode": 1 }));
        assert!(
            real.get("exitCodeSynthetic").is_none(),
            "a real exit claims nothing extra"
        );

        let lost = exited_status(&PtyExit::unknown(
            "waiting on this terminal's child failed (EINTR)",
        ));
        // The shape `cadre-cli`'s wrapper matches on is unchanged: a session CADRE lost track of has
        // still ended, and the wrapper must still end with it.
        assert_eq!(lost["phase"], json!("exited"));
        assert_eq!(lost["exitCode"], json!(1));
        assert_eq!(lost["exitCodeSynthetic"], json!(true));
        assert!(
            lost["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("EINTR"),
            "{lost}"
        );
    }

    /* ------------------------------------------- the transcript-silence watchdog */

    /// A terminal whose bytes the test drives, and which says how many listeners are subscribed.
    ///
    /// The subscriber count is the point of one case below: the byte counter is what decides which
    /// of two sentences the warning ends with, and a subscription taken once at start-up and
    /// dropped at the first line answers `0` for every check after that.
    /// **Dropping a `Subscription` really removes the listener**, which is load-bearing rather than
    /// tidy: a double that only decremented a counter would leave the *first* window's callback
    /// still feeding `bytes_since_send`, and the per-window test below would then pass against an
    /// implementation that never re-subscribed. (Raised by an independent review.)
    type Listeners = Arc<Mutex<Vec<(u64, crate::types::DataListener)>>>;

    #[derive(Default)]
    struct WatchedChannel {
        listeners: Listeners,
        next: AtomicU64,
        live: Arc<AtomicU64>,
    }

    impl std::fmt::Debug for WatchedChannel {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("WatchedChannel")
                .field("live", &self.live)
                .finish()
        }
    }

    impl WatchedChannel {
        fn open() -> (Arc<Self>, Arc<AtomicU64>) {
            let channel = Arc::new(Self::default());
            let live = Arc::clone(&channel.live);
            (channel, live)
        }

        /// Push output, as a TUI redrawing would.
        fn produce(&self, bytes: &[u8]) {
            for (_, listener) in self.listeners.lock().expect("listeners").iter() {
                listener(bytes);
            }
        }
    }

    impl PtyChannel for WatchedChannel {
        fn cols(&self) -> u16 {
            DEFAULT_PTY_COLS
        }
        fn rows(&self) -> u16 {
            DEFAULT_PTY_ROWS
        }
        fn pid(&self) -> u32 {
            0
        }
        fn on_data(&self, listener: crate::types::DataListener) -> crate::types::Subscription {
            let id = self.next.fetch_add(1, Ordering::SeqCst);
            {
                let mut listeners = self.listeners.lock().expect("listeners");
                listeners.push((id, listener));
                self.live.store(listeners.len() as u64, Ordering::SeqCst);
            }
            let listeners = Arc::clone(&self.listeners);
            let live = Arc::clone(&self.live);
            crate::types::Subscription::new(move || {
                let mut listeners = listeners.lock().expect("listeners");
                listeners.retain(|(known, _)| *known != id);
                live.store(listeners.len() as u64, Ordering::SeqCst);
            })
        }
        fn write(&self, _data: &[u8]) -> bool {
            true
        }
    }

    /// A session with a transcript path, so the watchdog is reachable, and a 10 ms deadline so the
    /// test can wait it out rather than pausing the clock (the check sleeps on the same runtime as
    /// the assertions).
    fn watched_session(
        channel: Arc<dyn PtyChannel>,
        approvals: Option<Arc<SessionApprovals>>,
    ) -> (Arc<PtySession>, Events) {
        let (file, args) = if cfg!(windows) {
            (
                "cmd.exe".to_string(),
                vec!["/c".to_string(), "exit".to_string()],
            )
        } else {
            (
                "/bin/sh".to_string(),
                vec!["-c".to_string(), "exit 0".to_string()],
            )
        };
        let handle = spawn_pty(&SpawnPtyOptions {
            file,
            args,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: DEFAULT_PTY_COLS,
            rows: DEFAULT_PTY_ROWS,
            env: None,
            term: None,
            on_reader_end: None,
        })
        .expect("a PTY and a shell");
        let (sink, events) = queue::channel();
        if let Some(approvals) = &approvals {
            approvals.attach(sink.clone());
        }
        let session = Arc::new(PtySession {
            channel,
            handle: Arc::new(handle),
            vendor_session_id: None,
            approvals,
            gate: Arc::clone(ClaudePtyAdapter::default().gate()),
            token: None,
            sink,
            submit_delay: Duration::ZERO,
            transcript_silence: Duration::from_millis(10),
            reader_end_grace: Duration::from_millis(DEFAULT_READER_END_GRACE_MS),
            stopped: Arc::new(AtomicBool::new(false)),
            queued: Arc::new(AtomicU64::new(0)),
            writes: tokio::sync::Mutex::new(()),
            observations: Arc::new(AtomicU64::new(0)),
            warned_silent: Arc::new(AtomicBool::new(false)),
            bytes_since_send: Arc::new(AtomicU64::new(0)),
            transcript_path: Some("/x/transcript.jsonl".to_string()),
            tail_offset: Arc::new(AtomicU64::new(0)),
            silence_armed: Arc::new(AtomicBool::new(false)),
            byte_sub: Mutex::new(None),
            verdict: Mutex::new(()),
        });
        (session, events)
    }

    /// Wait until the silence window this test just armed has **closed**, i.e. its verdict is in.
    ///
    /// This used to be a fixed 60ms sleep past the 10ms deadline, and that raced on a loaded hosted
    /// Windows runner, where timers tick at ~15.6ms (nightly Windows job, #754). A late window
    /// broke the test two ways: the read found an empty queue, and the *next* `arm_silence_check`
    /// was silently dropped, because arming is a no-op while a window is still open.
    ///
    /// The window's task clears `silence_armed` right after `report_silence`, with no `.await`
    /// between them on this current-thread runtime. So "no longer armed" means the verdict,
    /// warning or silence, is already in the queue. That makes a negative assertion meaningful as
    /// well: it now proves the check ran and stayed quiet, not that it had not run yet. Call it only
    /// after an arm, since the flag is also false before the first one.
    async fn window_closes(session: &PtySession) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while session.silence_armed.load(Ordering::SeqCst) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the silence window never closed; the watchdog task did not run"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// The complaint the watchdog makes, or `None` if it stayed quiet.
    ///
    /// `structured: false` is what makes this a complaint and not a retraction — the recovery
    /// notice carries `structured: true` — so a test asserting "it warned again" cannot be
    /// satisfied by the retraction that preceded it.
    fn warning(events: &mut Events) -> Option<String> {
        while let Some(event) = events.try_recv() {
            if event.kind == EventKind::Status && event.data["structured"] == json!(false) {
                return event.data["reason"].as_str().map(str::to_string);
            }
        }
        None
    }

    /// **Failure modes 2 and 3 of the five, together.** The old check latched on the first line ever
    /// read and warned at most once per session, so a transcript that worked and then stopped was
    /// never reported — which is the shape a `pty` binding actually fails in, since the user turn
    /// that starts a block is itself a line.
    ///
    /// The predicate is now "still armed, and the observation count has not moved since the arming",
    /// which can be asked on every turn. `warned_silent` survives only as a retraction flag, so a
    /// channel that recovered and went quiet again warns again.
    #[tokio::test]
    async fn a_transcript_that_works_and_then_stops_is_reported_on_the_later_turn() {
        let (channel, _live) = WatchedChannel::open();
        let (session, mut events) = watched_session(channel, None);

        // Turn one: the transcript answers, so nothing is said.
        session.arm_silence_check();
        session.note_observations(1);
        window_closes(&session).await;
        assert_eq!(
            warning(&mut events),
            None,
            "a channel that answered must not be reported"
        );

        // Turn two: it does not.
        session.arm_silence_check();
        window_closes(&session).await;
        let first =
            warning(&mut events).expect("a transcript that stopped mid-session is reported");
        assert!(first.contains("no transcript lines"), "{first}");

        // It recovers, is retracted, and goes quiet a third time — which is reported again.
        session.note_observations(1);
        session.arm_silence_check();
        window_closes(&session).await;
        assert!(
            warning(&mut events).is_some(),
            "a recovered-then-silent channel must be reportable more than once"
        );
    }

    /// **The predicate counts normalized events, not raw lines**, which is strictly better than what
    /// it replaces: a transcript being written with records CADRE cannot normalize leaves the chat
    /// view exactly as empty as one that is not written at all, and the old check called that
    /// healthy because bytes had arrived.
    #[tokio::test]
    async fn a_line_that_normalizes_to_nothing_does_not_prove_the_channel_works() {
        // Grounded in the real normalizer rather than in a hand-written `0`, because the count the
        // tail loop passes is `events.len()` and a test that invents the number would pass even if
        // that wiring reported a raw line as an event. (Raised by an independent review.)
        let line = r#"{"type":"summary","summary":"nothing a chat view can draw"}"#;
        let produced =
            normalize_claude_transcript_line(line, &TranscriptNormalizeOptions::raw(false));
        assert!(
            produced.is_empty(),
            "the fixture must really normalize to nothing: {produced:?}"
        );

        let (channel, _live) = WatchedChannel::open();
        let (session, mut events) = watched_session(channel, None);

        session.arm_silence_check();
        session.note_observations(produced.len() as u64);
        window_closes(&session).await;

        let reason = warning(&mut events).expect("an unnormalizable transcript is still empty");
        assert!(reason.contains("no transcript lines"), "{reason}");
    }

    /// **`requires_action`, computed locally.** A block that begins with no intervening observation
    /// is the one case the counter cannot cover, and the only thing separating "waiting for a human"
    /// from "the transcript is dead" is that CADRE knows it asked a question. The driver's own
    /// outstanding-approval set is that knowledge, so the check consults it rather than the daemon.
    #[tokio::test]
    async fn an_outstanding_approval_is_not_a_dead_transcript() {
        let (channel, _live) = WatchedChannel::open();
        let approvals = Arc::new(SessionApprovals::new(None, 600_000));
        let (session, mut events) = watched_session(channel, Some(Arc::clone(&approvals)));

        let asked = Arc::clone(&approvals);
        let pending = tokio::spawn(async move {
            asked
                .decide(HookRequest {
                    request_id: "t-1".into(),
                    tool: "Bash".into(),
                    input: json!({}),
                    vendor_session_id: "s-1".into(),
                })
                .await
        });
        // Let the question be raised before the check is armed, and drain the prompt.
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(approvals.open_count(), 1);
        let _ = warning(&mut events);

        session.arm_silence_check();
        window_closes(&session).await;
        assert_eq!(
            warning(&mut events),
            None,
            "a session waiting on a human is not a session whose transcript died"
        );

        approvals.close("done");
        let _ = pending.await;
    }

    /// **The byte counter is subscribed per arming.** It decides which of two sentences the warning
    /// ends with — whether the terminal is producing output at all — and the subscription used to be
    /// taken once at start-up and dropped at the first line, so every later check read zero and
    /// reported a healthy TUI as producing nothing.
    #[tokio::test]
    async fn the_byte_counter_is_read_for_the_check_that_is_running_not_the_first_one() {
        let (channel, live) = WatchedChannel::open();
        let (session, mut events) =
            watched_session(Arc::clone(&channel) as Arc<dyn PtyChannel>, None);

        // A first turn that answered: whatever it subscribed must not still be live afterwards.
        session.arm_silence_check();
        session.note_observations(1);
        window_closes(&session).await;
        assert_eq!(
            live.load(Ordering::SeqCst),
            0,
            "a finished check leaves no listener behind"
        );

        // A second turn, with the terminal visibly alive and the transcript not.
        session.arm_silence_check();
        assert_eq!(
            live.load(Ordering::SeqCst),
            1,
            "the check subscribes for its own window"
        );
        channel.produce(b"\x1b[2Kredrawing");
        window_closes(&session).await;

        let reason = warning(&mut events).expect("the transcript is silent");
        assert!(
            reason.contains("the terminal is producing output"),
            "the byte counter must describe this check's window, not the first one's: {reason}"
        );
        assert_eq!(live.load(Ordering::SeqCst), 0);
    }
}
