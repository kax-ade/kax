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
/// shim on `PATH` cannot be spawned directly, that `CADRE_CLAUDE_PATH` outranks the search, and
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
    /// `--permission-mode`. Note the CLI *renames* what it receives: passing `manual` was
    /// observed coming back as `"permissionMode":"default"` on the `system/init` frame, so a
    /// caller must read the init frame rather than assume its own string survived.
    pub permission_mode: Option<String>,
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
    /// Worth knowing what that costs: this machine's user settings carry
    /// `"defaultMode": "bypassPermissions"`, and with them loaded the CLI approved a `Write` on
    /// its own and **never sent `can_use_tool` at all**. A gate that a settings file can switch
    /// off is not a gate, and the caller has to decide that deliberately.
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
    /// How long [`crate::Session::close`] waits for the child to exit after stdin is closed,
    /// before killing it.
    ///
    /// 5 s by default. The child flushes a `result` frame and exits promptly in every recording
    /// here (measured: under 200 ms), so this budget only matters when something is already wrong
    /// — and when something is already wrong, a daemon shutting down must not block on it.
    pub close_grace: std::time::Duration,
}

impl ClaudeOptions {
    /// The defaults CADRE wants: approvals intercepted, handshake sent, nothing else assumed.
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            cwd: None,
            model: None,
            permission_mode: None,
            gate_tools: true,
            setting_sources: None,
            mcp_servers: None,
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            initialize: true,
            close_grace: std::time::Duration::from_secs(5),
        }
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    pub fn permission_mode(mut self, mode: impl Into<String>) -> Self {
        self.permission_mode = Some(mode.into());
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
