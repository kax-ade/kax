//! How a session is configured before it is spawned.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value;

/// Everything needed to launch a `claude` child.
///
/// # The executable is required, and this crate never looks for one
///
/// [`ClaudeOptions::executable`] is a mandatory constructor argument rather than an
/// `Option<PathBuf>` with a search fallback. That is a direct copy of a decision CADRE already
/// made and paid for: `packages/adapter/src/claude/executable.ts` resolves the path itself and
/// injects it, because the vendor SDK's own lookup goes through its exactly-pinned optional
/// platform package, has **no `PATH` fallback**, and threw
/// `Native CLI binary for <platform>-<arch> not found` for every spawn in the packaged engine —
/// where the bundle's `createRequire` resolves neither the SDK nor its platform package. The
/// platform package is not an answer either: its `claude.exe` is 272 MiB (263 MiB measured on this
/// machine), three times the bundled `node.exe`, for a program CADRE exists to *drive* and the
/// user installs themselves.
///
/// So: a self-resolving convenience here would be a second implementation of a lookup that is
/// already written, already tested, and already knows things this crate does not — that a `.cmd`
/// shim on `PATH` is launchable by this spawn and not by a PTY one, that `CADRE_CLAUDE_PATH`
/// outranks the search, and
/// that a bad override must be fatal rather than skipped. Making the field mandatory is what stops
/// the two from ever disagreeing.
#[derive(Debug, Clone)]
pub struct ClaudeOptions {
    /// Absolute path to the `claude` executable. Supplied by the caller; never searched for.
    pub executable: PathBuf,
    /// Working directory for the child. `None` inherits ours, which is almost never what a
    /// session wants — CADRE always sets it from `SpawnOptions.cwd`.
    pub cwd: Option<PathBuf>,
    /// `--model`. `None` leaves the CLI's own default in place.
    pub model: Option<String>,
    /// `--resume <id>`: continue an existing conversation rather than starting one.
    ///
    /// **The flag a stopped conversation is brought back with.** CADRE's daemon awakens a `dead`
    /// conversation by launching the CLI again against the same transcript, and this is how the CLI
    /// is told which one — without it the child is a brand-new session that has never heard of the
    /// conversation it is standing in for, which is history lost in silence.
    ///
    /// The id is the vendor's own: for Claude the transcript file's stem, which is also what
    /// [`ClaudeOptions::session_id`] pins when CADRE starts the conversation itself.
    pub resume: Option<String>,
    /// `--fork-session`: resume, but branch into a new conversation instead of continuing this one.
    ///
    /// Only ever set beside [`ClaudeOptions::resume`], and only by a caller that means to fork — an
    /// awakening must continue the conversation it names (CADRE design §3.3), so a stray fork here
    /// would branch a transcript that was meant to be resumed in place.
    pub fork_session: bool,
    /// `--session-id <uuid>`: name the conversation this session creates.
    ///
    /// For a caller that derives the transcript path from the id it minted — which CADRE's daemon
    /// does (§3.1) — letting the CLI pick its own id means tailing a file nobody writes, and means
    /// the id a later `--resume` names is one `claude` has never heard of.
    ///
    /// Ignored when [`ClaudeOptions::resume`] is set — the conversation already exists, and naming an
    /// existing one is what makes the CLI refuse rather than continue — **except beside a fork to a
    /// different id**, which is the one combination the CLI accepts (`--session-id can only be used
    /// with --continue or --resume if --fork-session is also specified`): the fork is a new
    /// conversation, and pinning its id is what lets the daemon know which file it writes.
    pub session_id: Option<String>,
    /// `--resume-session-at <uuid>`: resume only the messages up to and including this chain entry.
    ///
    /// A hidden, print-mode flag of Claude Code (2.1.x: "When resuming, only messages up to and
    /// including the chain entry with <message.id> — any chain-entry UUID, typically the kept turn's
    /// last entry (use with --resume in print mode)"). Beside [`ClaudeOptions::fork_session`] it is
    /// "branch in new chat" cut at a message (#1027); without a resume it means nothing and is
    /// omitted.
    pub resume_session_at: Option<String>,
    /// `--permission-mode`. Note the CLI *renames* what it receives: passing `manual` was
    /// observed coming back as `"permissionMode":"default"` on the `system/init` frame, so a
    /// caller must read the init frame rather than assume its own string survived.
    pub permission_mode: Option<String>,
    /// `--disallowedTools`. Tools withheld from the session entirely — they never appear in the
    /// `system/init` tool list, so the model does not try and then fail; it simply has no such tool.
    ///
    /// # Why this exists at all, when CADRE already gates tools
    ///
    /// Because the gate does not reach everything. `can_use_tool` only fires for calls the CLI
    /// decides need permission, and the scheduler tools are **not** among them — measured on
    /// 2026-09-01 with the default permission mode and no `--dangerously-skip-permissions`, a
    /// `CronCreate` call succeeded outright and `permission_denials` came back empty. So for these
    /// there is no per-call decision to route anywhere: it is withhold, or allow unconditionally.
    ///
    /// CADRE withholds `CronCreate` and `ScheduleWakeup`, and the reason is not tidiness. A session
    /// whose model can schedule its own turns has a second scheduler that the daemon's automation
    /// engine does not know about, cannot pause, does not persist, and never shows anyone — and
    /// `codex` and ACP have no scheduler at all, so leaving Claude's would make one provider behave
    /// differently in exactly the way the goal/loop design exists to prevent. Worse, the tool takes
    /// a `durable` flag that writes `.claude/scheduled_tasks.json` into the user's own repo, where
    /// it outlives the CADRE session and resurrects in their next `claude`.
    ///
    /// `CronList` and `CronDelete` are deliberately **not** withheld: a project may already hold
    /// durable jobs that auto-resume, and those should stay inspectable and cancellable from inside
    /// the session. Only *creation* is CADRE's monopoly.
    ///
    /// See `docs/superpowers/specs/2026-09-01-goal-loop-design.md` §16.
    pub disallowed_tools: Vec<String>,
    /// Whether to route tool permissions through this process
    /// (`--permission-prompt-tool stdio`).
    ///
    /// Defaults to `true`, because a CADRE session that does not intercept approvals is not a
    /// CADRE session. Turning it off means the CLI decides on its own and no `can_use_tool` frame
    /// is ever sent.
    pub gate_tools: bool,
    /// `--setting-sources=<a,b>`. `Some(vec![])` sends the empty list, which loads **no** user,
    /// project or local settings — the only way to keep a machine's `~/.claude/settings.json` out
    /// of a session. `None` omits the flag and the CLI loads its usual sources.
    ///
    /// # Why the empty list is the default
    ///
    /// Because the alternative is a gate a text file can switch off. Measured on this machine, with
    /// the vendor SDK's default of "load everything": `~/.claude/settings.json` carries
    /// `"permissions": {"defaultMode": "bypassPermissions"}`, the CLI resolved that mode, approved a
    /// `Write` on its own and **never sent `can_use_tool` at all** — with
    /// [`ClaudeOptions::gate_tools`] left `true` and nothing anywhere reporting that the session was
    /// ungated. `permissions.allow` entries do the same thing per-tool and more quietly.
    ///
    /// So the safe configuration is the default and the unsafe one is a method call
    /// ([`ClaudeOptions::load_ambient_settings`]). What that costs is real and is not hidden: with
    /// no sources loaded there is no `CLAUDE.md` (the vendor documents it as loaded by the `project`
    /// source), no settings-declared hooks, MCP servers or agents. A caller that needs them asks,
    /// and in asking accepts the rest.
    ///
    /// # What it still cannot do
    ///
    /// The vendor's own documentation for the equivalent SDK option says the *managed* policy tier
    /// "is still read from disk" when the list is empty. A policy-managed bypass therefore cannot be
    /// excluded by any flag — only detected, which is what [`crate::Event::PermissionGateDisabled`]
    /// is for.
    pub setting_sources: Option<Vec<String>>,
    /// `--mcp-config <json>`, given as the `mcpServers` map. Serialized as
    /// `{"mcpServers": <value>}`, matching the vendor SDK.
    pub mcp_servers: Option<Value>,
    /// Extra environment for the child, merged **over** the inherited environment.
    ///
    /// Merged, not replacing: the same trap `packages/adapter/src/claude/adapter.ts` documents —
    /// handing the child a bare `{ANTHROPIC_BASE_URL: …}` would strip `PATH` and the credentials
    /// the CLI needs to authenticate.
    pub env: BTreeMap<String, String>,
    /// Raw arguments appended after everything this crate builds.
    ///
    /// The escape hatch for flags the crate does not model, and deliberately last so a caller can
    /// always override an earlier one — `claude` takes the last occurrence of a repeated flag.
    pub extra_args: Vec<String>,
    /// Send the `initialize` control request as the first frame.
    ///
    /// Defaults to `true`. Its response is the only source of the model list, the slash commands
    /// and the account info, and it is answered *before* `system/init` is emitted, so it does not
    /// delay anything. Turn it off only to test what a session without a handshake does.
    pub initialize: bool,
    /// Ask the CLI for a model-written progress summary per running subagent, about every 30 s
    /// (`agentProgressSummaries` on the `initialize` request). **Off by default**: each summary is a
    /// small extra model call per running subagent, so it is a cost the person opts into.
    pub agent_progress_summaries: bool,
    /// How long [`crate::Session::close`] waits for the child to exit after stdin is closed,
    /// before killing it.
    ///
    /// 5 s by default. The child flushes a `result` frame and exits promptly in every recording
    /// here (measured: under 200 ms), so this budget only matters when something is already wrong
    /// — and when something is already wrong, a daemon shutting down must not block on it.
    pub close_grace: std::time::Duration,
    /// How long [`crate::Session::control_request`] waits for the CLI's answer before giving up and
    /// reporting [`crate::ClaudeError::ControlRequestTimedOut`].
    ///
    /// **This bounds the plumbing, and only the plumbing.** It applies to the requests *this
    /// process sends* — `initialize`, `interrupt`, `set_model` — which are machine-to-machine RPC
    /// with a machine on the other end. It has nothing to do with how long a **human** may take to
    /// answer a tool permission: that is the opposite direction of the same protocol, it is
    /// delivered by [`crate::Session::respond_permission`], which never awaits anything, and it is
    /// deliberately unbounded. See that method for why.
    ///
    /// # Why 120 s, and why there is no way to switch it off
    ///
    /// Every control round trip in `tests/fixtures/recorded/` answers within a few hundred
    /// milliseconds, and `tests/live.rs` already treats 60 s as the outer bound for the slowest of
    /// them (`initialize`, against a cold binary). 120 s is double the largest number this crate has
    /// ever needed, which leaves room for the one round trip whose latency is not purely local — an
    /// `interrupt` the CLI may only answer once it has unwound a tool that was already running —
    /// while still turning "never" into a report.
    ///
    /// A plain `Duration` rather than an `Option<Duration>` because a bound that can be turned off
    /// is a bound that gets forgotten: the status quo this replaced *was* the off position, and it
    /// was reached by every caller in the workspace without one of them choosing it. A caller that
    /// wants longer sets a longer one and owns the number.
    pub control_timeout: std::time::Duration,
}

impl ClaudeOptions {
    /// The defaults CADRE wants: approvals intercepted, **nothing on the machine able to switch
    /// that off**, handshake sent, nothing else assumed.
    ///
    /// The second clause is the one that was wrong to begin with. `gate_tools: true` alone reads
    /// like a guarantee and is not one — see [`ClaudeOptions::setting_sources`] for the measurement.
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            cwd: None,
            model: None,
            resume: None,
            fork_session: false,
            session_id: None,
            resume_session_at: None,
            permission_mode: None,
            // Empty by default, not the scheduler pair. This crate is a plain SDK wrapper and the
            // policy belongs to whoever spawns a *CADRE* session — the daemon — so a caller that
            // wants the vendor's scheduler (a test, a one-shot evaluator) is not fighting a default
            // it never asked for.
            disallowed_tools: Vec::new(),
            gate_tools: true,
            setting_sources: Some(Vec::new()),
            mcp_servers: None,
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            initialize: true,
            agent_progress_summaries: false,
            close_grace: std::time::Duration::from_secs(5),
            control_timeout: crate::DEFAULT_CONTROL_TIMEOUT,
        }
    }

    /// The two bounds a session enforces on itself, as [`crate::Session::over_streams`] takes them.
    pub fn tuning(&self) -> crate::SessionTuning {
        crate::SessionTuning {
            close_grace: self.close_grace,
            control_timeout: self.control_timeout,
        }
    }

    /// Override how long a control request may go unanswered. See
    /// [`ClaudeOptions::control_timeout`] — and note that it does **not** bound a human's approval.
    pub fn control_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.control_timeout = timeout;
        self
    }

    /// Set the child's working directory. **An empty path is `None`, not `""`.**
    ///
    /// The distinction is a shipped defect rather than a nicety. `cadre_adapter::SpawnOptions::cwd`
    /// is a `String` and its `Default` is empty, so every caller that builds options from
    /// `SpawnOptions::default()` — the model harvest is the one in the tree — arrived here with an
    /// empty string, which became `current_dir("")` and failed the spawn outright. Measured on
    /// Windows: *"The filename, directory name, or volume label syntax is incorrect. (os error
    /// 123)"*, surfaced to the user as `claude could not be started to read its model list`, so
    /// every claude model refresh has been a no-op.
    ///
    /// Inheriting is the right reading of "no directory named", and it is what
    /// [`ClaudeOptions::cwd`] already documents `None` to mean. Fixed here rather than at the one
    /// call site because the next caller to pass a defaulted `SpawnOptions` would meet the same
    /// error, and an `os error 123` is a remarkably hard thing to trace back to an empty string.
    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        let cwd = cwd.into();
        self.cwd = if cwd.as_os_str().is_empty() {
            None
        } else {
            Some(cwd)
        };
        self
    }

    pub fn model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Continue the conversation `id` names. See [`ClaudeOptions::resume`].
    pub fn resume(mut self, id: impl Into<String>) -> Self {
        self.resume = Some(id.into());
        self
    }

    /// Branch rather than continue. See [`ClaudeOptions::fork_session`]; only meaningful with
    /// [`ClaudeOptions::resume`].
    pub fn fork_session(mut self, fork: bool) -> Self {
        self.fork_session = fork;
        self
    }

    /// Cut a resume at a chain entry. See [`ClaudeOptions::resume_session_at`].
    pub fn resume_session_at(mut self, uuid: impl Into<String>) -> Self {
        self.resume_session_at = Some(uuid.into());
        self
    }

    /// Name the conversation this session creates. See [`ClaudeOptions::session_id`].
    pub fn session_id(mut self, id: impl Into<String>) -> Self {
        self.session_id = Some(id.into());
        self
    }

    pub fn permission_mode(mut self, mode: impl Into<String>) -> Self {
        self.permission_mode = Some(mode.into());
        self
    }

    /// Withhold tools from the session — see [`ClaudeOptions::disallowed_tools`].
    #[must_use]
    pub fn disallowed_tools<I, S>(mut self, tools: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.disallowed_tools = tools.into_iter().map(Into::into).collect();
        self
    }

    pub fn gate_tools(mut self, gate: bool) -> Self {
        self.gate_tools = gate;
        self
    }

    pub fn setting_sources(mut self, sources: Vec<String>) -> Self {
        self.setting_sources = Some(sources);
        self
    }

    /// Let the CLI load its usual `user` / `project` / `local` settings — **and accept that they
    /// can switch the approval gate off.**
    ///
    /// The opposite of the default, and the reason the default is the other way round. What this
    /// buys: `CLAUDE.md` (which needs the `project` source), settings-declared hooks, MCP servers
    /// and agents — a session that behaves like the user's own `claude`. What it costs is stated in
    /// [`ClaudeOptions::setting_sources`]: a `defaultMode` of `bypassPermissions`, or a
    /// `permissions.allow` entry, and tools run with no `can_use_tool` frame ever sent.
    ///
    /// A caller that needs both can name the sources it trusts with
    /// [`ClaudeOptions::setting_sources`] instead of taking all of them.
    pub fn load_ambient_settings(mut self) -> Self {
        self.setting_sources = None;
        self
    }

    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn extra_arg(mut self, arg: impl Into<String>) -> Self {
        self.extra_args.push(arg.into());
        self
    }

    /// The full argv, in the order it is handed to the process.
    ///
    /// Separated from the spawn so a test can assert it without launching anything — the argv is
    /// as much a part of the vendor contract as the frames, and it is the part most likely to fail
    /// silently (an unknown flag makes the CLI exit before writing a single stdout line, which
    /// looks identical to a hung model).
    pub fn build_args(&self) -> Vec<String> {
        let mut args = crate::wire::base_args();
        // The identity of the conversation, first and in `claude_pty_argv`'s order — the two argv
        // builders in this workspace map the same three daemon-owned facts and must not disagree
        // about which wins. **Resume beats a pin**: a rebind carries the original spawn's id *and*
        // the resume, and `--session-id` for a conversation that already exists is what makes the
        // CLI refuse rather than continue.
        if let Some(resume) = &self.resume {
            args.push("--resume".into());
            args.push(resume.clone());
            if self.fork_session {
                args.push("--fork-session".into());
                // A fork to a *named* new id. Only when it differs from the resumed one: the archive
                // fork restores a transcript under the new id and resumes *that*, and pinning the
                // same id again would name a conversation that already exists.
                if let Some(session_id) = self.session_id.as_ref().filter(|id| *id != resume) {
                    args.push("--session-id".into());
                    args.push(session_id.clone());
                }
            }
            if let Some(at) = &self.resume_session_at {
                args.push("--resume-session-at".into());
                args.push(at.clone());
            }
        } else if let Some(session_id) = &self.session_id {
            args.push("--session-id".into());
            args.push(session_id.clone());
        }
        if self.gate_tools {
            // The vendor SDK passes exactly this when a `canUseTool` callback is supplied, and
            // refuses to combine it with a named permission-prompt tool. `stdio` is the sentinel
            // that means "ask the process on the other end of this pipe".
            args.push("--permission-prompt-tool".into());
            args.push("stdio".into());
        }
        if let Some(model) = &self.model {
            args.push("--model".into());
            args.push(model.clone());
        }
        if let Some(mode) = &self.permission_mode {
            args.push("--permission-mode".into());
            args.push(mode.clone());
        }
        if !self.disallowed_tools.is_empty() {
            // Variadic: the flag takes `<tools...>`, so one entry per tool after a single flag.
            args.push("--disallowedTools".into());
            args.extend(self.disallowed_tools.iter().cloned());
        }
        if let Some(sources) = &self.setting_sources {
            // `--setting-sources=<v>` rather than two argv entries, because the empty list has to
            // be expressible and `--setting-sources ""` is parsed by commander as a missing value.
            args.push(format!("--setting-sources={}", sources.join(",")));
        }
        if let Some(servers) = &self.mcp_servers {
            args.push("--mcp-config".into());
            args.push(serde_json::json!({ "mcpServers": servers }).to_string());
        }
        args.extend(self.extra_args.iter().cloned());
        args
    }
}
