//! **The machine's environment check (#1380)**: what is wrong with this machine's agent setup that
//! only the machine can see, and the one-key fixes for it.
//!
//! Home's environment check (`packages/client/src/components/home/environmentChecks.ts`) already
//! reports what is on the wire. This module answers `machine.environment.check` with the rest:
//!
//! - **MCP servers nothing answers on** (item 3): every server in `~/.claude.json` (user and
//!   per-project `mcpServers`) and `~/.codex/config.toml` (`[mcp_servers.*]`). A URL server is asked
//!   with a short TCP connect; a stdio server only has its command looked up.
//! - **Keys Codex ignores** (item 4): the installed `codex` is asked (`codex doctor --json`, whose
//!   startup warning names each unrecognised setting; `codex features list` when there is no
//!   doctor), so the list is the installed build's own rather than a table here that goes stale.
//! - **A `notify` program that is gone** (item 4).
//! - **Proxy and base-URL variables naming dead addresses** (item 5): `HTTPS_PROXY`, `HTTP_PROXY`,
//!   `ALL_PROXY` in either case, `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL`, from the daemon's own
//!   environment (which every session inherits) and `~/.claude/settings.json`'s `env` block. Asked
//!   with the same TCP connect, before any test turn spends a request on them.
//! - **Catalogue models the endpoint does not serve** (item 2): Codex's own model list against the
//!   configured endpoint's `GET /v1/models`. The fix for this one is the client's per-machine model
//!   hide (#1373), not an edit here: see the issue's PR for why.
//!
//! # Writing a vendor file
//!
//! `cadred::providers` reads vendor files and never writes them. This module is the one exception,
//! on the owner's decision of 2026-10-22, and only on these terms, each enforced here rather than in
//! the client:
//!
//! - **only an edit the check itself proposes** ([`proposal`]), recomputed from the file as it is
//!   at the moment of the fix, and refused unless its `before` is still what the person was shown;
//! - **a timestamped backup beside the file, written before the file** ([`fix`]);
//! - **only that key changes**: TOML through `toml_edit`, JSON by splicing the member's bytes
//!   ([`json_edit`]), and both re-parsed afterwards and refused unless the result equals the
//!   original with that one change — comments, order and layout are kept by construction;
//! - **an Undo** that puts the backup back ([`undo`]): the whole file when nothing has written it
//!   since, else only that key (Claude rewrites `~/.claude.json` while it runs, and a whole-file
//!   restore would throw its changes away);
//! - **owner-only over a relay**: the hosts pass `may_write`, and a check, a fix and an undo are
//!   all refused without it.

pub mod json_edit;
pub mod probe;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{
    ClientCommand, ConfigEdit, ConfigEditAction, ConfigEditRequest, ConfigEditTarget, DaemonEvent,
    EnvironmentIssue, EnvironmentIssueKind, EnvironmentUndo, MachineEnvironmentFixResult,
    MachineEnvironmentFixResultRestored, MachineEnvironmentResult, Vendor,
};
use serde_json::Value as Json;

use self::json_edit::JsonOp;

/// How long one TCP connect may take. Short: a server on loopback answers in microseconds, and a
/// remote one that takes longer than this is one a session would wait on too.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// How long `codex doctor` may run. It probes the network itself, so it is given room, and its
/// answer is cached per config file and binary ([`codex_ignored_keys`]).
const CODEX_TIMEOUT: Duration = Duration::from_secs(45);

/// The proxy variables, in both spellings the tools read.
const PROXY_VARS: [&str; 6] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// The base-URL variables, and whose they are.
const BASE_URL_VARS: [(&str, Vendor); 2] = [
    ("ANTHROPIC_BASE_URL", Vendor::Claude),
    ("OPENAI_BASE_URL", Vendor::Codex),
];

/// The keys Codex says it ignores in a config file, or `None` when it could not be asked.
pub type IgnoredKeys = Arc<dyn Fn(&Path, &str) -> Option<Vec<String>> + Send + Sync>;

/// Everything the check reads. Built from the daemon's state by [`EnvironmentContext::host`];
/// tests build one over a temporary home.
#[derive(Clone)]
pub struct EnvironmentContext {
    pub home: PathBuf,
    /// The daemon's state directory, where the fixes' undo records are kept.
    pub state_dir: PathBuf,
    /// The environment the daemon runs with, which is the one every session inherits.
    pub env: BTreeMap<String, String>,
    /// The `codex` this machine launches, when there is one.
    pub codex_executable: Option<String>,
    /// The ids Codex's own catalogue lists (`origin: cli`), for item 2.
    pub codex_cli_models: Vec<String>,
    /// The endpoint Codex's models are harvested from, and its token, for item 2.
    pub codex_endpoint: Option<(String, Option<String>)>,
    pub transport: Option<Arc<dyn cadre_archive::HttpTransport + Send + Sync>>,
    pub ignored_keys: IgnoredKeys,
    pub probe_timeout: Duration,
}

impl std::fmt::Debug for EnvironmentContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnvironmentContext")
            .field("home", &self.home)
            .finish_non_exhaustive()
    }
}

/// A transport handle over the daemon's shared one, which is `'static`.
struct SharedTransport;

#[async_trait::async_trait]
impl cadre_archive::HttpTransport for SharedTransport {
    async fn send(
        &self,
        request: cadre_archive::HttpRequest,
    ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
        crate::discovery::shared_transport().send(request).await
    }
}

impl EnvironmentContext {
    /// The context for this daemon: its home, its environment, the `codex` it launches, the Codex
    /// models it advertises, and the endpoint those are harvested from.
    #[must_use]
    pub fn host(
        state_dir: Option<&Path>,
        advertised: &[cadre_protocol::generated::MachineModel],
        executables: &crate::providers::Executables,
    ) -> Self {
        let codex_executable = executables
            .iter()
            .find(|(vendor, _)| *vendor == Vendor::Codex)
            .and_then(|(_, executable)| executable.path.clone());
        let codex_cli_models = advertised
            .iter()
            .filter(|model| {
                model.vendor == Vendor::Codex
                    && model.origin == Some(cadre_protocol::generated::ModelOrigin::Cli)
                    && model.id != crate::paths::DEFAULT_MODEL_SENTINEL
            })
            .map(|model| model.id.clone())
            .collect();
        let home = cadre_daemon_support::home::home_dir();
        Self {
            state_dir: state_dir.map_or_else(|| home.join(".cadre"), Path::to_path_buf),
            home,
            env: std::env::vars().collect(),
            codex_executable,
            codex_cli_models,
            codex_endpoint: state_dir.and_then(|dir| {
                crate::providers::ProvidersStore::new(dir).harvest_endpoint(Vendor::Codex)
            }),
            transport: Some(Arc::new(SharedTransport)),
            ignored_keys: Arc::new(codex_ignored_keys),
            probe_timeout: PROBE_TIMEOUT,
        }
    }

    fn env_var(&self, name: &str) -> Option<&str> {
        self.env
            .get(name)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty())
    }

    /// `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` where Claude is pointed elsewhere.
    #[must_use]
    pub fn claude_json(&self) -> PathBuf {
        match self.env_var("CLAUDE_CONFIG_DIR") {
            Some(dir) => PathBuf::from(dir).join(".claude.json"),
            None => self.home.join(".claude.json"),
        }
    }

    /// `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`.
    #[must_use]
    pub fn claude_settings(&self) -> PathBuf {
        match self.env_var("CLAUDE_CONFIG_DIR") {
            Some(dir) => PathBuf::from(dir).join("settings.json"),
            None => self.home.join(".claude").join("settings.json"),
        }
    }

    /// `~/.codex/config.toml`, or `$CODEX_HOME/config.toml`.
    #[must_use]
    pub fn codex_config(&self) -> PathBuf {
        match self.env_var("CODEX_HOME") {
            Some(dir) => PathBuf::from(dir).join("config.toml"),
            None => self.home.join(".codex").join("config.toml"),
        }
    }

    fn file_of(&self, target: &ConfigEditTarget) -> Result<PathBuf, String> {
        match target {
            ConfigEditTarget::ClaudeJson => Ok(self.claude_json()),
            ConfigEditTarget::CodexConfig => Ok(self.codex_config()),
            ConfigEditTarget::Unknown(other) => {
                Err(format!("this CADRE does not edit `{}`", other.as_str()))
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Reading what is configured
// ---------------------------------------------------------------------------------------------

/// Where an MCP server is declared, which decides how it is disabled.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Scope {
    /// `~/.claude.json` `mcpServers`.
    ClaudeUser,
    /// `~/.claude.json` `projects[<path>].mcpServers`.
    ClaudeProject(String),
    /// `config.toml` `[mcp_servers.<name>]`.
    Codex,
}

#[derive(Clone, Debug)]
struct McpServer {
    scope: Scope,
    name: String,
    url: Option<String>,
    command: Option<String>,
}

impl McpServer {
    fn vendor(&self) -> Vendor {
        if self.scope == Scope::Codex {
            Vendor::Codex
        } else {
            Vendor::Claude
        }
    }

    /// The edit request that disables it.
    fn disable(&self) -> ConfigEditRequest {
        let (target, path) = match &self.scope {
            Scope::ClaudeUser => (
                ConfigEditTarget::ClaudeJson,
                vec!["mcpServers".to_string(), self.name.clone()],
            ),
            Scope::ClaudeProject(project) => (
                ConfigEditTarget::ClaudeJson,
                vec![
                    "projects".to_string(),
                    project.clone(),
                    "mcpServers".to_string(),
                    self.name.clone(),
                ],
            ),
            Scope::Codex => (
                ConfigEditTarget::CodexConfig,
                vec!["mcp_servers".to_string(), self.name.clone()],
            ),
        };
        ConfigEditRequest {
            action: ConfigEditAction::DisableMcp,
            target,
            path,
        }
    }

    /// Stable within one file: the project path is part of a project server's identity.
    fn subject_id(&self) -> String {
        match &self.scope {
            Scope::ClaudeProject(project) => format!("{project}:{}", self.name),
            _ => self.name.clone(),
        }
    }
}

fn server_from_json(scope: Scope, name: &str, spec: &Json) -> McpServer {
    let text = |key: &str| {
        spec.get(key)
            .and_then(Json::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    McpServer {
        scope,
        name: name.to_string(),
        url: text("url"),
        command: text("command"),
    }
}

/// Claude's servers that are on: user scope, and per-project for projects that still exist, less
/// the ones a project's `disabledMcpServers` already turns off.
fn claude_servers(claude_json: &Json) -> Vec<McpServer> {
    let mut out = Vec::new();
    if let Some(servers) = claude_json.get("mcpServers").and_then(Json::as_object) {
        for (name, spec) in servers {
            out.push(server_from_json(Scope::ClaudeUser, name, spec));
        }
    }
    if let Some(projects) = claude_json.get("projects").and_then(Json::as_object) {
        for (project, entry) in projects {
            // A project folder that is gone runs no session, so its servers start for nobody.
            if !Path::new(project).is_dir() {
                continue;
            }
            let disabled: BTreeSet<&str> = entry
                .get("disabledMcpServers")
                .and_then(Json::as_array)
                .map(|names| names.iter().filter_map(Json::as_str).collect())
                .unwrap_or_default();
            if let Some(servers) = entry.get("mcpServers").and_then(Json::as_object) {
                for (name, spec) in servers {
                    if !disabled.contains(name.as_str()) {
                        out.push(server_from_json(
                            Scope::ClaudeProject(project.clone()),
                            name,
                            spec,
                        ));
                    }
                }
            }
        }
    }
    out
}

/// Codex's servers that are on.
fn codex_servers(config: &toml::Table) -> Vec<McpServer> {
    let Some(servers) = config.get("mcp_servers").and_then(toml::Value::as_table) else {
        return Vec::new();
    };
    servers
        .iter()
        .filter(|(_, spec)| spec.get("enabled").and_then(toml::Value::as_bool) != Some(false))
        .map(|(name, spec)| {
            let text = |key: &str| {
                spec.get(key)
                    .and_then(toml::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            };
            McpServer {
                scope: Scope::Codex,
                name: name.clone(),
                url: text("url"),
                command: text("command"),
            }
        })
        .collect()
}

fn read_json(path: &Path) -> Option<Json> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn read_toml(path: &Path) -> Option<toml::Table> {
    toml::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Whether `command` names a program this machine has: a path that exists, or a name on `PATH`.
/// A relative path with a directory in it cannot be judged without the working directory the agent
/// will start it in, so it is given the benefit of the doubt.
fn command_exists(command: &str, env: &BTreeMap<String, String>) -> bool {
    let path = Path::new(command);
    // `has_root` too: on Windows `/opt/x` is rooted but not absolute, and still names one file.
    if path.is_absolute() || path.has_root() {
        return path.exists();
    }
    if command.contains('/') || command.contains('\\') {
        return true;
    }
    let mut deps = cadre_adapter::path_search::PathSearchDeps::host();
    deps.env = env.clone();
    cadre_adapter::path_search::find_executable_on_path(
        command,
        &deps,
        cadre_adapter::path_search::SpawnVia::StdProcess,
    )
    .is_some()
}

/// Codex's `notify` program when it is set and missing.
fn missing_notify(config: &toml::Table, env: &BTreeMap<String, String>) -> Option<String> {
    let program = config
        .get("notify")?
        .as_array()?
        .first()?
        .as_str()?
        .trim()
        .to_string();
    (!program.is_empty() && !command_exists(&program, env)).then_some(program)
}

// ---------------------------------------------------------------------------------------------
// Asking codex which keys it ignores
// ---------------------------------------------------------------------------------------------

/// The key (between backticks) a `codex doctor` startup-warning line says is ignored.
fn ignored_from_doctor(report: &Json) -> Option<Vec<String>> {
    let details = report.get("checks")?.get("config.load")?.get("details")?;
    let Some(warning) = details.get("startup warning").and_then(Json::as_str) else {
        // The check ran and warned about nothing.
        return Some(Vec::new());
    };
    Some(
        warning
            .lines()
            .map(str::trim)
            // Only the user's own file: a project's or a managed one is not the one this edits.
            .filter(|line| line.starts_with("user (") && line.contains("is ignored"))
            .filter_map(|line| {
                let start = line.find('`')? + 1;
                let end = start + line[start..].find('`')?;
                Some(line[start..end].to_string())
            })
            .collect(),
    )
}

/// `features.<name>` for each `[features]` key the installed codex does not list.
fn ignored_features(config: &toml::Table, listed: &BTreeSet<String>) -> Vec<String> {
    config
        .get("features")
        .and_then(toml::Value::as_table)
        .map(|features| {
            features
                .keys()
                .filter(|key| !listed.contains(*key))
                .map(|key| format!("features.{key}"))
                .collect()
        })
        .unwrap_or_default()
}

fn run_codex(
    codex: &str,
    args: &[&str],
    codex_home: Option<&Path>,
) -> Option<std::process::Output> {
    let mut command = cadre_process::command(codex);
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(home) = codex_home {
        command.env("CODEX_HOME", home);
    }
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: the daemon a GUI launch starts has no console to show.
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().ok()?;
    /*
      Each pipe is drained on its own thread, so a chatty child cannot fill one and stall, and read
      **under a cap** and **handed back through a channel waited on with the deadline**: a wrapper
      that leaves a descendant holding the pipe open after it exits must not hold this check (and
      the thread) until that descendant goes. A reader still blocked then is abandoned, not joined.
    */
    const MAX_OUTPUT: u64 = 4 * 1024 * 1024;
    let drain = |pipe: Option<Box<dyn std::io::Read + Send>>| {
        let (send, receive) = std::sync::mpsc::channel::<Vec<u8>>();
        if let Some(pipe) = pipe {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = std::io::Read::read_to_end(
                    &mut std::io::Read::take(pipe, MAX_OUTPUT),
                    &mut buf,
                );
                let _ = send.send(buf);
            });
        }
        receive
    };
    let out = drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    );
    let err = drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    );
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= CODEX_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return None,
        }
    };
    let left = || {
        CODEX_TIMEOUT
            .saturating_sub(started.elapsed())
            .max(Duration::from_millis(100))
    };
    Some(std::process::Output {
        status,
        stdout: out.recv_timeout(left()).ok()?,
        stderr: err.recv_timeout(left()).unwrap_or_default(),
    })
}

/// What the cache keys `codex`'s answer by: the file and the binary, and when each last changed.
type Fingerprint = (
    PathBuf,
    Option<std::time::SystemTime>,
    u64,
    String,
    Option<std::time::SystemTime>,
);

fn fingerprint(config: &Path, codex: &str) -> Fingerprint {
    let meta = std::fs::metadata(config).ok();
    (
        config.to_path_buf(),
        meta.as_ref().and_then(|m| m.modified().ok()),
        meta.map_or(0, |m| m.len()),
        codex.to_string(),
        std::fs::metadata(codex)
            .ok()
            .and_then(|m| m.modified().ok()),
    )
}

/// **The installed codex's own list of the keys it ignores in `config`.**
///
/// `codex doctor --json` first: its `config.load` startup warning names every unrecognised setting,
/// top-level and nested alike. It also probes the network, so its answer is cached until the file
/// or the binary changes. Where there is no doctor (an older codex), `codex features list` still
/// settles `[features]`, which is where the reported key (`features.rmcp_client`) was.
#[must_use]
pub fn codex_ignored_keys(config: &Path, codex: &str) -> Option<Vec<String>> {
    static CACHE: Mutex<Option<(Fingerprint, Vec<String>)>> = Mutex::new(None);
    let print = fingerprint(config, codex);
    if let Some((seen, keys)) = CACHE.lock().ok()?.as_ref() {
        if *seen == print {
            return Some(keys.clone());
        }
    }
    let codex_home = config.parent();
    let keys = run_codex(codex, &["doctor", "--json"], codex_home)
        .and_then(|output| serde_json::from_slice::<Json>(&output.stdout).ok())
        .and_then(|report| ignored_from_doctor(&report))
        .or_else(|| {
            let output = run_codex(codex, &["features", "list"], codex_home)?;
            if !output.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&output.stdout).into_owned()
                + &String::from_utf8_lossy(&output.stderr);
            let listed: BTreeSet<String> = text
                .lines()
                .filter_map(|line| line.split_whitespace().next())
                .filter(|name| {
                    name.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
                })
                .map(str::to_string)
                .collect();
            if listed.is_empty() {
                return None;
            }
            Some(ignored_features(&read_toml(config)?, &listed))
        })?;
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some((print, keys.clone()));
    }
    Some(keys)
}

/// A dotted key from codex back into a path. Codex quotes a segment that needs it; one with a quote
/// is split on its quotes, the rest on dots.
fn key_path(dotted: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = dotted;
    while !rest.is_empty() {
        if let Some(stripped) = rest.strip_prefix('"') {
            let Some(end) = stripped.find('"') else {
                out.push(stripped.to_string());
                break;
            };
            out.push(stripped[..end].to_string());
            rest = stripped[end + 1..].trim_start_matches('.');
        } else {
            let end = rest.find('.').unwrap_or(rest.len());
            out.push(rest[..end].to_string());
            rest = rest[end..].trim_start_matches('.');
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

fn issue(
    kind: EnvironmentIssueKind,
    vendor: Option<Vendor>,
    subject_id: &str,
    subject: &str,
) -> EnvironmentIssue {
    let vendor_name = vendor.map_or("machine", |v| match v {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "gemini",
    });
    EnvironmentIssue {
        id: format!("{}:{vendor_name}:{subject_id}", kind.as_str()),
        kind,
        vendor,
        subject: subject.to_string(),
        target: None,
        file: None,
        detail: None,
        models: None,
        edit: None,
    }
}

/// The edit as a client is shown it, when the check can propose one here.
fn proposed_edit(ctx: &EnvironmentContext, request: &ConfigEditRequest) -> Option<ConfigEdit> {
    let proposal = proposal(ctx, request).ok()?;
    Some(ConfigEdit {
        action: request.action.clone(),
        target: request.target.clone(),
        path: request.path.clone(),
        file: proposal.file.display().to_string(),
        key: proposal.key,
        before: proposal.before,
        after: proposal.after,
    })
}

/// One variable naming an address, and where it was set.
struct Variable {
    name: String,
    value: String,
    vendor: Option<Vendor>,
    file: Option<PathBuf>,
}

fn variables(ctx: &EnvironmentContext) -> Vec<Variable> {
    let mut out: Vec<Variable> = Vec::new();
    let mut seen: BTreeSet<(Option<PathBuf>, String, String)> = BTreeSet::new();
    let mut push = |name: &str, value: &str, vendor: Option<Vendor>, file: Option<PathBuf>| {
        let value = value.trim();
        // One variable per spelling and value: on Windows `HTTPS_PROXY` and `https_proxy` are one.
        if value.is_empty()
            || !seen.insert((file.clone(), name.to_ascii_uppercase(), value.to_string()))
        {
            return;
        }
        out.push(Variable {
            name: name.to_string(),
            value: value.to_string(),
            vendor,
            file,
        });
    };
    for name in PROXY_VARS {
        if let Some(value) = ctx.env.get(name) {
            push(name, value, None, None);
        }
    }
    for (name, vendor) in BASE_URL_VARS {
        if let Some(value) = ctx.env.get(name) {
            push(name, value, Some(vendor), None);
        }
    }
    let settings = ctx.claude_settings();
    if let Some(env) = read_json(&settings)
        .as_ref()
        .and_then(|s| s.get("env"))
        .and_then(Json::as_object)
    {
        for name in PROXY_VARS.iter().copied().chain(["ANTHROPIC_BASE_URL"]) {
            if let Some(value) = env.get(name).and_then(Json::as_str) {
                push(name, value, Some(Vendor::Claude), Some(settings.clone()));
            }
        }
    }
    out
}

/// The address to connect to for an MCP server's URL, or `None` when a direct connect would not
/// say what the agent sees: the agents reach a remote URL through the proxy when one is set, so
/// only a loopback server is judged then.
fn mcp_address(url: &str, proxied: bool) -> Option<probe::Address> {
    probe::address_of(url).filter(|address| !proxied || probe::is_loopback(&address.host))
}

/// Whether any proxy variable is set where the check looks for them.
fn proxied(ctx: &EnvironmentContext) -> bool {
    variables(ctx)
        .iter()
        .any(|v| PROXY_VARS.contains(&v.name.as_str()))
}

/// **A disable is made only while the server is still broken.** The check proposed it because
/// nothing answered or the command was missing; if the server answers now, or its command is there,
/// the fix is refused rather than turning off a server that works.
///
/// # Errors
/// When the server now answers or its command now exists.
pub async fn still_broken(
    ctx: &EnvironmentContext,
    request: &ConfigEditRequest,
) -> Result<(), String> {
    if request.action != ConfigEditAction::DisableMcp {
        return Ok(());
    }
    let file = ctx.file_of(&request.target)?;
    let path = request.path.as_slice();
    let server = match &request.target {
        ConfigEditTarget::ClaudeJson => read_json(&file).and_then(|json| {
            let name = path.last()?;
            Some(server_from_json(
                Scope::ClaudeUser,
                name,
                json_edit::value_at(&json, path)?,
            ))
        }),
        _ => read_toml(&file).and_then(|config| {
            let name = path.last()?;
            codex_servers(&config).into_iter().find(|s| &s.name == name)
        }),
    };
    let Some(server) = server else {
        // Nothing to judge; the proposal says why it cannot be made.
        return Ok(());
    };
    if let Some(url) = &server.url {
        if let Some(address) = mcp_address(url, proxied(ctx)) {
            if probe::probe(&address, ctx.probe_timeout).await.is_ok() {
                return Err(format!(
                    "`{}` answers at {} now, so it was left on; check again",
                    server.name, address
                ));
            }
        }
    } else if let Some(command) = &server.command {
        if command_exists(command, &ctx.env) {
            return Err(format!(
                "`{command}` is on this machine now, so `{}` was left on; check again",
                server.name
            ));
        }
    }
    Ok(())
}

/// **Run the check.** Never fails: what cannot be read is not reported.
pub async fn check(ctx: &EnvironmentContext) -> Vec<EnvironmentIssue> {
    let mut issues: Vec<EnvironmentIssue> = Vec::new();
    let claude_path = ctx.claude_json();
    let codex_path = ctx.codex_config();
    let claude_json = read_json(&claude_path);
    let codex_config = read_toml(&codex_path);

    // Every address to ask, once, whoever named it.
    let mut addresses: BTreeSet<probe::Address> = BTreeSet::new();

    // --- MCP servers (item 3) --------------------------------------------------------------
    let mut servers: Vec<(McpServer, PathBuf)> = Vec::new();
    if let Some(json) = &claude_json {
        servers.extend(
            claude_servers(json)
                .into_iter()
                .map(|s| (s, claude_path.clone())),
        );
    }
    if let Some(config) = &codex_config {
        servers.extend(
            codex_servers(config)
                .into_iter()
                .map(|s| (s, codex_path.clone())),
        );
    }
    // --- Variables (item 5) ------------------------------------------------------------------
    let vars = variables(ctx);
    let proxied = vars.iter().any(|v| PROXY_VARS.contains(&v.name.as_str()));
    for (server, _) in &servers {
        if let Some(address) = server
            .url
            .as_deref()
            .and_then(|url| mcp_address(url, proxied))
        {
            addresses.insert(address);
        }
    }
    // A base URL reached through a proxy is not connected to directly, so a direct connect would
    // accuse a working setup. The proxy itself is asked instead; a loopback base URL is not proxied.
    let asked = |v: &Variable| -> Option<probe::Address> {
        let address = probe::address_of(&v.value)?;
        let is_proxy = PROXY_VARS.contains(&v.name.as_str());
        (is_proxy || !proxied || probe::is_loopback(&address.host)).then_some(address)
    };
    for v in &vars {
        if let Some(address) = asked(v) {
            addresses.insert(address);
        }
    }

    // Every connect at once: a dozen dead addresses cost one timeout, not a dozen.
    let answers: BTreeMap<probe::Address, Result<(), String>> =
        futures::future::join_all(addresses.into_iter().map(|address| async move {
            let answer = probe::probe(&address, ctx.probe_timeout).await;
            (address, answer)
        }))
        .await
        .into_iter()
        .collect();

    for (server, file) in &servers {
        let vendor = server.vendor();
        if let Some(url) = &server.url {
            let Some(address) = mcp_address(url, proxied) else {
                continue;
            };
            if let Some(Err(why)) = answers.get(&address) {
                let mut found = issue(
                    EnvironmentIssueKind::McpUnreachable,
                    Some(vendor),
                    &server.subject_id(),
                    &server.name,
                );
                found.target = Some(cadre_protocol::binding::redact_endpoint(url).into_owned());
                found.file = Some(file.display().to_string());
                found.detail = Some(why.clone());
                found.edit = proposed_edit(ctx, &server.disable());
                issues.push(found);
            }
        } else if let Some(command) = &server.command {
            if !command_exists(command, &ctx.env) {
                let mut found = issue(
                    EnvironmentIssueKind::McpCommandMissing,
                    Some(vendor),
                    &server.subject_id(),
                    &server.name,
                );
                found.target = Some(command.clone());
                found.file = Some(file.display().to_string());
                found.detail = Some(format!("`{command}` is not on this machine's PATH"));
                found.edit = proposed_edit(ctx, &server.disable());
                issues.push(found);
            }
        }
    }

    for v in &vars {
        let Some(address) = asked(v) else {
            continue;
        };
        if let Some(Err(why)) = answers.get(&address) {
            let subject_id = match &v.file {
                Some(file) => format!("{}:{}", file.display(), v.name),
                None => v.name.clone(),
            };
            let mut found = issue(
                EnvironmentIssueKind::EndpointUnreachable,
                v.vendor,
                &subject_id,
                &v.name,
            );
            found.target = Some(cadre_protocol::binding::redact_endpoint(&v.value).into_owned());
            found.file = v.file.as_ref().map(|f| f.display().to_string());
            found.detail = Some(why.clone());
            issues.push(found);
        }
    }

    // --- Codex's config.toml (item 4) ---------------------------------------------------------
    if let Some(config) = &codex_config {
        if let Some(program) = missing_notify(config, &ctx.env) {
            let mut found = issue(
                EnvironmentIssueKind::NotifyMissing,
                Some(Vendor::Codex),
                "notify",
                "notify",
            );
            found.target = Some(program.clone());
            found.file = Some(codex_path.display().to_string());
            found.detail = Some(format!("`{program}` is not on this machine"));
            found.edit = proposed_edit(
                ctx,
                &ConfigEditRequest {
                    action: ConfigEditAction::RemoveKey,
                    target: ConfigEditTarget::CodexConfig,
                    path: vec!["notify".to_string()],
                },
            );
            issues.push(found);
        }
        if let Some(codex) = ctx.codex_executable.clone() {
            let ignored = {
                let ignored_keys = Arc::clone(&ctx.ignored_keys);
                let path = codex_path.clone();
                tokio::task::spawn_blocking(move || ignored_keys(&path, &codex))
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default()
            };
            for key in ignored {
                let mut found = issue(
                    EnvironmentIssueKind::ConfigUnknownKey,
                    Some(Vendor::Codex),
                    &key,
                    &key,
                );
                found.file = Some(codex_path.display().to_string());
                found.detail = Some(format!("the installed Codex ignores `{key}`"));
                found.edit = proposed_edit(
                    ctx,
                    &ConfigEditRequest {
                        action: ConfigEditAction::RemoveKey,
                        target: ConfigEditTarget::CodexConfig,
                        path: key_path(&key),
                    },
                );
                issues.push(found);
            }
        }
    }

    // --- Catalogue models the endpoint does not serve (item 2) ---------------------------------
    if let Some(found) = unserved_models(ctx).await {
        issues.push(found);
    }
    issues.truncate(512);
    issues
}

/// Codex's catalogue against what its endpoint lists, or `None` when either side is unknown.
async fn unserved_models(ctx: &EnvironmentContext) -> Option<EnvironmentIssue> {
    let (base_url, token) = ctx.codex_endpoint.as_ref()?;
    let transport = ctx.transport.as_ref()?;
    if ctx.codex_cli_models.is_empty() {
        return None;
    }
    let catalogue: BTreeSet<String> = ctx
        .codex_cli_models
        .iter()
        .map(|id| id.trim().to_ascii_lowercase())
        .collect();
    // The catalogue's ids rank first, so the discovery's cap keeps every one the endpoint serves.
    let rank = |id: &str| u8::from(!catalogue.contains(&id.trim().to_ascii_lowercase()));
    let found =
        crate::discovery::discover_ranked(transport.as_ref(), base_url, token.as_deref(), &rank)
            .await
            .ok()?;
    let served: BTreeSet<String> = found
        .models
        .iter()
        .map(|model| model.id.trim().to_ascii_lowercase())
        .collect();
    let missing: Vec<String> = ctx
        .codex_cli_models
        .iter()
        .filter(|id| !served.contains(&id.trim().to_ascii_lowercase()))
        .take(256)
        .cloned()
        .collect();
    if missing.is_empty() {
        return None;
    }
    let mut out = issue(
        EnvironmentIssueKind::ModelNotServed,
        Some(Vendor::Codex),
        &found.endpoint,
        &found.endpoint,
    );
    out.target = Some(found.endpoint.clone());
    out.detail = Some(format!(
        "{} of Codex's {} catalogue models are not in {}'s model list",
        missing.len(),
        ctx.codex_cli_models.len(),
        found.endpoint
    ));
    out.models = Some(missing);
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// Proposals and edits
// ---------------------------------------------------------------------------------------------

/// A TOML change.
#[derive(Clone, Debug)]
pub enum TomlOp {
    Remove,
    Set(toml_edit::Item),
}

#[derive(Clone, Debug)]
enum Op {
    Json(JsonOp),
    Toml(TomlOp),
}

/// One edit, worked out from the file as it is now.
#[derive(Clone, Debug)]
struct Proposal {
    file: PathBuf,
    /// The key that changes, which may be below the request's path (`…unityMCP.enabled`).
    edit_path: Vec<String>,
    op: Op,
    key: String,
    before: Option<String>,
    after: Option<String>,
}

fn bare_toml_key(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// The key as a person reads it in that file's own syntax.
fn display_key(target: &ConfigEditTarget, path: &[String]) -> String {
    match target {
        ConfigEditTarget::CodexConfig => path
            .iter()
            .map(|segment| {
                if bare_toml_key(segment) {
                    segment.clone()
                } else {
                    serde_json::to_string(segment).unwrap_or_else(|_| segment.clone())
                }
            })
            .collect::<Vec<_>>()
            .join("."),
        _ => {
            let mut out = String::new();
            for segment in path {
                if bare_toml_key(segment) {
                    if !out.is_empty() {
                        out.push('.');
                    }
                    out.push_str(segment);
                } else {
                    out.push('[');
                    out.push_str(
                        &serde_json::to_string(segment).unwrap_or_else(|_| segment.clone()),
                    );
                    out.push(']');
                }
            }
            out
        }
    }
}

fn toml_item<'a>(doc: &'a toml_edit::DocumentMut, path: &[String]) -> Option<&'a toml_edit::Item> {
    path.iter()
        .try_fold(doc.as_item(), |item, key| item.get(key.as_str()))
}

/// An item as it reads in the file, without its surrounding whitespace and comments.
fn toml_text(item: &toml_edit::Item) -> String {
    match item {
        toml_edit::Item::Value(value) => {
            let mut value = value.clone();
            value.decor_mut().clear();
            value.to_string().trim().to_string()
        }
        other => other.to_string().trim().to_string(),
    }
}

fn read_text(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path)
        .map_err(|err| format!("{} could not be read: {err}", path.display()))
}

/// **The one edit `request` stands for, worked out from the file now** — or why there is none.
fn proposal(ctx: &EnvironmentContext, request: &ConfigEditRequest) -> Result<Proposal, String> {
    let file = ctx.file_of(&request.target)?;
    proposal_in(ctx, request, &read_text(&file)?)
}

/// **The one edit `request` stands for in `src`**, the file's contents — or why there is none.
///
/// This is the whole allow-list of what CADRE writes into a vendor file. Anything not matched here
/// is refused, whoever asks. It takes the contents rather than reading them so a write can work the
/// edit out again from the very bytes it is about to replace ([`fix`]).
fn proposal_in(
    ctx: &EnvironmentContext,
    request: &ConfigEditRequest,
    src: &str,
) -> Result<Proposal, String> {
    let file = ctx.file_of(&request.target)?;
    let path = request.path.as_slice();
    match (&request.action, &request.target) {
        (ConfigEditAction::DisableMcp, ConfigEditTarget::CodexConfig) => {
            let [table, name] = path else {
                return Err("not an MCP server's key".to_string());
            };
            if table != "mcp_servers" {
                return Err("not an MCP server's key".to_string());
            }
            let doc: toml_edit::DocumentMut = src
                .parse()
                .map_err(|err| format!("{} is not valid TOML: {err}", file.display()))?;
            let server =
                toml_item(&doc, path).ok_or_else(|| format!("there is no MCP server `{name}`"))?;
            if server.as_table_like().is_none() {
                return Err(format!("`{name}` is not an MCP server table"));
            }
            let enabled = server.get("enabled");
            if enabled.and_then(toml_edit::Item::as_bool) == Some(false) {
                return Err(format!("`{name}` is already disabled"));
            }
            let edit_path = vec![table.clone(), name.clone(), "enabled".to_string()];
            Ok(Proposal {
                key: display_key(&request.target, &edit_path),
                before: enabled.map(toml_text),
                after: Some("false".to_string()),
                op: Op::Toml(TomlOp::Set(toml_edit::value(false))),
                edit_path,
                file,
            })
        }
        (ConfigEditAction::DisableMcp, ConfigEditTarget::ClaudeJson) => {
            let parsed: Json = serde_json::from_str(src)
                .map_err(|err| format!("{} is not valid JSON: {err}", file.display()))?;
            match path {
                [servers, name] if servers == "mcpServers" => {
                    let server = json_edit::value_at(&parsed, path)
                        .ok_or_else(|| format!("there is no MCP server `{name}`"))?;
                    Ok(Proposal {
                        key: display_key(&request.target, path),
                        before: Some(server.to_string()),
                        after: None,
                        op: Op::Json(JsonOp::Remove),
                        edit_path: path.to_vec(),
                        file,
                    })
                }
                [projects, project, servers, name]
                    if projects == "projects" && servers == "mcpServers" =>
                {
                    json_edit::value_at(&parsed, path)
                        .ok_or_else(|| format!("there is no MCP server `{name}` in {project}"))?;
                    let edit_path = vec![
                        projects.clone(),
                        project.clone(),
                        "disabledMcpServers".to_string(),
                    ];
                    let current = json_edit::value_at(&parsed, &edit_path);
                    let mut names: Vec<Json> = match current {
                        None => Vec::new(),
                        Some(Json::Array(names)) => names.clone(),
                        Some(_) => return Err("`disabledMcpServers` is not a list".to_string()),
                    };
                    if names.iter().any(|n| n.as_str() == Some(name.as_str())) {
                        return Err(format!("`{name}` is already disabled in {project}"));
                    }
                    names.push(Json::String(name.clone()));
                    let after = Json::Array(names);
                    Ok(Proposal {
                        key: display_key(&request.target, &edit_path),
                        before: current.map(Json::to_string),
                        after: Some(after.to_string()),
                        op: Op::Json(JsonOp::Set(after)),
                        edit_path,
                        file,
                    })
                }
                _ => Err("not an MCP server's key".to_string()),
            }
        }
        (ConfigEditAction::RemoveKey, ConfigEditTarget::CodexConfig) => {
            let doc: toml_edit::DocumentMut = src
                .parse()
                .map_err(|err| format!("{} is not valid TOML: {err}", file.display()))?;
            let dotted = display_key(&request.target, path);
            let allowed = if path == ["notify"] {
                let parsed: toml::Table = toml::from_str(src).map_err(|err| err.to_string())?;
                missing_notify(&parsed, &ctx.env).is_some()
            } else {
                let codex = ctx
                    .codex_executable
                    .as_deref()
                    .ok_or("there is no codex here to say which keys it ignores")?;
                (ctx.ignored_keys)(&file, codex)
                    .unwrap_or_default()
                    .iter()
                    .any(|key| key_path(key) == path)
            };
            if !allowed {
                return Err(format!(
                    "CADRE removes only a key Codex ignores or a `notify` whose program is gone, and `{dotted}` is neither"
                ));
            }
            let item =
                toml_item(&doc, path).ok_or_else(|| format!("`{dotted}` is not in the file"))?;
            Ok(Proposal {
                key: dotted,
                before: Some(toml_text(item)),
                after: None,
                op: Op::Toml(TomlOp::Remove),
                edit_path: path.to_vec(),
                file,
            })
        }
        _ => Err(format!(
            "CADRE does not make the change `{}` in `{}`",
            request.action.as_str(),
            request.target.as_str()
        )),
    }
}

/// `op` applied to a parsed TOML value, for the guard in [`toml_apply`].
fn toml_value_apply(
    root: &mut toml::Value,
    path: &[String],
    new: Option<toml::Value>,
) -> Result<(), String> {
    let (last, parents) = path.split_last().ok_or("an empty key path")?;
    let mut node = root;
    for key in parents {
        node = node
            .get_mut(key.as_str())
            .ok_or_else(|| format!("`{key}` is not in the file"))?;
    }
    let table = node
        .as_table_mut()
        .ok_or("the key's parent is not a table")?;
    match new {
        None => {
            table
                .remove(last)
                .ok_or_else(|| format!("`{last}` is not in the file"))?;
        }
        Some(value) => {
            table.insert(last.clone(), value);
        }
    }
    Ok(())
}

/// `src` with `op` applied at `path`, comments and layout kept by `toml_edit`, and refused unless it
/// parses to the original with exactly that change.
///
/// # Errors
/// When the file does not parse, a parent is missing, or the guard fails.
pub fn toml_apply(src: &str, path: &[String], op: &TomlOp) -> Result<String, String> {
    // A plain `key = value` on a line of its own is removed as that line and nothing else, so every
    // comment around it stays exactly where it was. Anything else goes through `toml_edit`.
    if matches!(op, TomlOp::Remove) {
        if let Some(out) = remove_line(src, path) {
            return guarded(src, out, path, None);
        }
    }
    let (last, parents) = path.split_last().ok_or("an empty key path")?;
    let mut doc: toml_edit::DocumentMut = src
        .parse()
        .map_err(|err| format!("not valid TOML: {err}"))?;
    let mut node = doc.as_item_mut();
    for key in parents {
        node = node
            .get_mut(key.as_str())
            .ok_or_else(|| format!("`{key}` is not in the file"))?;
    }
    let parent = node
        .as_table_like_mut()
        .ok_or("the key's parent is not a table")?;
    let new_value: Option<toml::Value> = match op {
        TomlOp::Remove => {
            if parent.get(last).is_none() {
                return Err(format!("`{last}` is not in the file"));
            }
            // A comment block above the removed key belongs to what follows it more often than to the
            // key, and is the person's own writing either way: it moves to the next key rather than
            // going with this one.
            let comment = parent
                .key(last)
                .and_then(|key| key.leaf_decor().prefix())
                .and_then(|raw| raw.as_str())
                .filter(|text| text.contains('#'))
                .map(str::to_string);
            // The key after the removed one, in the file's order, not the table's first.
            let keys: Vec<String> = parent.iter().map(|(k, _)| k.to_string()).collect();
            let next = keys
                .iter()
                .position(|k| k == last)
                .and_then(|at| keys.get(at + 1))
                .cloned();
            parent.remove(last);
            if let Some(comment) = comment {
                if let Some(next) = next {
                    if let Some(mut key) = parent.key_mut(&next) {
                        let existing = key
                            .leaf_decor()
                            .prefix()
                            .and_then(|raw| raw.as_str())
                            .unwrap_or("")
                            .to_string();
                        key.leaf_decor_mut()
                            .set_prefix(format!("{comment}{existing}"));
                    }
                }
            }
            None
        }
        TomlOp::Set(item) => {
            let rendered = {
                let mut probe = toml_edit::DocumentMut::new();
                probe.insert("v", item.clone());
                toml::from_str::<toml::Table>(&probe.to_string())
                    .map_err(|err| err.to_string())?
                    .remove("v")
            };
            match (parent.get_mut(last), item) {
                (Some(existing), toml_edit::Item::Value(value)) if existing.is_value() => {
                    let decor = existing.as_value().map(|v| v.decor().clone());
                    let mut value = value.clone();
                    if let Some(decor) = decor {
                        *value.decor_mut() = decor;
                    }
                    *existing = toml_edit::Item::Value(value);
                }
                _ => {
                    parent.insert(last, item.clone());
                }
            }
            Some(rendered.ok_or("the new value does not render")?)
        }
    };
    guarded(src, doc.to_string(), path, new_value)
}

/// `out` if it parses to `src` with exactly `new_value` at `path` (`None`: removed), else refused.
fn guarded(
    src: &str,
    out: String,
    path: &[String],
    new_value: Option<toml::Value>,
) -> Result<String, String> {
    let mut expected =
        toml::Value::Table(toml::from_str(src).map_err(|err| format!("not valid TOML: {err}"))?);
    let removing = new_value.is_none();
    toml_value_apply(&mut expected, path, new_value)?;
    let actual = toml::Value::Table(
        toml::from_str(&out)
            .map_err(|err| format!("the edit would leave the file unreadable: {err}"))?,
    );
    // Removing the only key under a dotted parent (`features.rmcp_client = true`) leaves no line
    // that names the parent, so the parent goes too: an empty table and no table read the same.
    if actual != expected && removing {
        prune_empty_parents(&mut expected, &path[..path.len() - 1]);
    }
    if actual != expected {
        return Err("the edit would change more than the one key, so it was not made".to_string());
    }
    Ok(out)
}

/// Remove the tables along `parents` that are empty, deepest first.
fn prune_empty_parents(root: &mut toml::Value, parents: &[String]) {
    for depth in (0..parents.len()).rev() {
        let (last, above) = parents[..=depth].split_last().expect("depth < len");
        let Some(table) = above
            .iter()
            .try_fold(&mut *root, |node, key| node.get_mut(key.as_str()))
            .and_then(toml::Value::as_table_mut)
        else {
            return;
        };
        if table
            .get(last)
            .and_then(toml::Value::as_table)
            .is_some_and(toml::Table::is_empty)
        {
            table.remove(last);
        } else {
            return;
        }
    }
}

/// `src` without the line holding `path`'s `key = value`, when that is all the line holds (a trailing
/// comment on it goes with it). `None` for anything else — a table, an inline table member, a value
/// sharing its line — which the caller removes through `toml_edit` instead.
fn remove_line(src: &str, path: &[String]) -> Option<String> {
    let doc = toml_edit::Document::parse(src).ok()?;
    let (last, parents) = path.split_last()?;
    let mut table: &dyn toml_edit::TableLike = doc.as_table();
    for key in parents {
        table = table.get(key)?.as_table_like()?;
    }
    let item = table.get(last)?;
    if !item.is_value() {
        return None;
    }
    let key_span = table.key(last)?.span()?;
    let value_span = item.span()?;
    let line_start = src[..key_span.start].rfind('\n').map_or(0, |at| at + 1);
    // Before the key: indentation, or the dotted parents of a dotted key (`features.rmcp_client`).
    let lead = &src[line_start..key_span.start];
    if !lead.chars().all(|c| {
        c.is_whitespace() || c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '"' | '\'')
    }) {
        return None;
    }
    let line_end = src[value_span.end..]
        .find('\n')
        .map_or(src.len(), |at| value_span.end + at + 1);
    let rest = src[value_span.end..line_end].trim();
    if !(rest.is_empty() || rest.starts_with('#')) {
        return None;
    }
    Some(format!("{}{}", &src[..line_start], &src[line_end..]))
}

fn apply(src: &str, path: &[String], op: &Op) -> Result<String, String> {
    match op {
        Op::Json(op) => json_edit::edit(src, path, op),
        Op::Toml(op) => toml_apply(src, path, op),
    }
}

/// SHA-256 of `bytes`, lower-case hex.
fn sha256(bytes: &[u8]) -> String {
    crate::node_runtime::sha256_hex(bytes)
}

const BACKUP_INFIX: &str = ".cadre-backup-";

/// Whether `name` is a backup this module would have written for `file_name`: no directory, the
/// prefix, then only the timestamp's characters.
fn is_backup_name(name: &str, file_name: &str) -> bool {
    name.strip_prefix(file_name)
        .and_then(|rest| rest.strip_prefix(BACKUP_INFIX))
        .is_some_and(|stamp| {
            !stamp.is_empty()
                && stamp.len() <= 40
                && stamp
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == 'T' || c == 'Z' || c == '-')
        })
}

fn file_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .ok_or_else(|| format!("{} has no file name", path.display()))
}

/// Create `path` for writing, failing if it exists, **readable by its owner only** from the first
/// byte: the copy holds what a vendor file held, credentials included, and a file created under the
/// usual umask and narrowed afterwards could be opened by someone else in between.
fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.open(path)
}

/// Write `bytes` to a new private file at `path`, then give it `permissions` (the original file's,
/// so a backup or a replacement is never readable by more people than the file it copies). Removes
/// what it wrote on any failure.
fn write_private(
    path: &Path,
    bytes: &[u8],
    permissions: &std::fs::Permissions,
) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut file = create_private(path)?;
    let written = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .and_then(|()| {
            drop(file);
            std::fs::set_permissions(path, permissions.clone())
        });
    if written.is_err() {
        let _ = std::fs::remove_file(path);
    }
    written
}

/// Write `bytes` as a new backup beside `display`, never over an existing file.
fn write_backup(
    display: &Path,
    bytes: &[u8],
    permissions: &std::fs::Permissions,
) -> Result<PathBuf, String> {
    let dir = display.parent().ok_or("the file has no folder")?;
    let stamp = time::UtcDateTime::now()
        .format(time::macros::format_description!(
            "[year][month][day]T[hour][minute][second][subsecond digits:3]Z"
        ))
        .expect("the backup format uses only UTC date and time components");
    let base = format!("{}{BACKUP_INFIX}{stamp}", file_name(display)?);
    for n in 0..100 {
        let name = if n == 0 {
            base.clone()
        } else {
            format!("{base}-{n}")
        };
        let path = dir.join(&name);
        match write_private(&path, bytes, permissions) {
            Ok(()) => return Ok(path),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(format!(
                    "the backup {} could not be written: {err}",
                    path.display()
                ))
            }
        }
    }
    Err("no free backup name".to_string())
}

/// Replace `real`'s contents with `bytes` by writing beside it and renaming over it, but only if
/// it still holds `expected` — a vendor that wrote it meanwhile wins, and the caller tries again.
///
/// The re-read and the rename are two steps, and no file lock is shared with Claude or Codex, so a
/// vendor write landing between them is lost; the window is the length of one `rename`.
fn replace_if_unchanged(
    real: &Path,
    expected: &[u8],
    bytes: &[u8],
    permissions: &std::fs::Permissions,
) -> Result<bool, String> {
    let dir = real.parent().ok_or("the file has no folder")?;
    let tmp = dir.join(format!(
        ".{}.cadre-tmp-{}-{}",
        file_name(real)?,
        std::process::id(),
        crate::timestamps::now_nanos()
    ));
    if let Err(err) = write_private(&tmp, bytes, permissions) {
        return Err(format!("{} could not be written: {err}", real.display()));
    }
    if std::fs::read(real).ok().as_deref() != Some(expected) {
        let _ = std::fs::remove_file(&tmp);
        return Ok(false);
    }
    if let Err(err) = std::fs::rename(&tmp, real) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{} could not be replaced: {err}", real.display()));
    }
    Ok(true)
}

/// The value at `path` in a vendor file's contents, parsed, as JSON whatever the file's format: what
/// an Undo compares to tell "still as CADRE left it" from "changed since".
fn parsed_value_at(
    target: &ConfigEditTarget,
    src: &str,
    path: &[String],
) -> Result<Option<Json>, String> {
    match target {
        ConfigEditTarget::ClaudeJson => {
            let parsed: Json = serde_json::from_str(src).map_err(|err| err.to_string())?;
            Ok(json_edit::value_at(&parsed, path).cloned())
        }
        _ => {
            let parsed: toml::Value =
                toml::Value::Table(toml::from_str(src).map_err(|err| err.to_string())?);
            let found = path
                .iter()
                .try_fold(&parsed, |node, key| node.get(key.as_str()));
            found
                .map(|value| serde_json::to_value(value).map_err(|err| err.to_string()))
                .transpose()
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The undo ledger
// ---------------------------------------------------------------------------------------------

/// What a fix recorded so its Undo can be checked against it rather than trusted.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct UndoRecord {
    target: String,
    path: Vec<String>,
    /// SHA-256 of the file as the fix wrote it.
    written: String,
    /// SHA-256 of the backup as the fix wrote it, so a backup altered since is refused.
    backup_sha: String,
    /// The file the fix wrote, symlinks resolved, so an Undo never lands on another one.
    real: PathBuf,
    /// The key's value as the fix left it, so a partial Undo can tell whether it changed since.
    after: Option<Json>,
}

const LEDGER_FILE: &str = "environment-undo.json";
const LEDGER_MAX: usize = 64;

static LEDGER_LOCK: Mutex<()> = Mutex::new(());

fn read_ledger(state_dir: &Path) -> BTreeMap<String, UndoRecord> {
    std::fs::read(state_dir.join(LEDGER_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_ledger(state_dir: &Path, ledger: &BTreeMap<String, UndoRecord>) -> Result<(), String> {
    std::fs::create_dir_all(state_dir).map_err(|err| err.to_string())?;
    let bytes = serde_json::to_vec_pretty(ledger).map_err(|err| err.to_string())?;
    let path = state_dir.join(LEDGER_FILE);
    let tmp = state_dir.join(format!(".{LEDGER_FILE}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = create_private(&tmp).map_err(|err| err.to_string())?;
    std::io::Write::write_all(&mut file, &bytes).map_err(|err| err.to_string())?;
    drop(file);
    std::fs::rename(&tmp, &path).map_err(|err| err.to_string())
}

fn remember(state_dir: &Path, backup: &str, record: UndoRecord) -> Result<(), String> {
    let _held = LEDGER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut ledger = read_ledger(state_dir);
    ledger.insert(backup.to_string(), record);
    // The names sort by time, so the oldest go first.
    while ledger.len() > LEDGER_MAX {
        let oldest = ledger.keys().next().cloned();
        if let Some(oldest) = oldest {
            ledger.remove(&oldest);
        }
    }
    write_ledger(state_dir, &ledger)
}

fn recall(state_dir: &Path, backup: &str) -> Option<UndoRecord> {
    let _held = LEDGER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    read_ledger(state_dir).remove(backup)
}

fn forget(state_dir: &Path, backup: &str) {
    let _held = LEDGER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut ledger = read_ledger(state_dir);
    if ledger.remove(backup).is_some() {
        let _ = write_ledger(state_dir, &ledger);
    }
}

// ---------------------------------------------------------------------------------------------
// Fix and undo
// ---------------------------------------------------------------------------------------------

/// What a write did.
#[derive(Debug)]
pub struct Written {
    pub backup: PathBuf,
    pub sha: String,
}

/// **Make one proposed edit.** For each attempt the file is read, the edit is worked out again from
/// those very bytes and refused unless its `before` is still `expected_before`, a backup of those
/// bytes is written, and only then is the file replaced — and only if it still holds them. A file
/// that changes underneath is read again, up to three times.
///
/// # Errors
/// When the edit is not one the check proposes now, the file no longer holds what the person was
/// shown, or the write fails. Nothing is written in any of those cases.
pub fn fix(
    ctx: &EnvironmentContext,
    request: &ConfigEditRequest,
    expected_before: Option<&str>,
) -> Result<(Written, String, PathBuf, EnvironmentUndo), String> {
    let display = ctx.file_of(&request.target)?;
    // Through a symlink to the file it names, so a dotfile link stays a link; the backup goes beside
    // the name the person knows.
    let real = std::fs::canonicalize(&display)
        .map_err(|err| format!("{} could not be read: {err}", display.display()))?;
    let permissions = std::fs::metadata(&real)
        .map_err(|err| format!("{} could not be read: {err}", real.display()))?
        .permissions();
    for _ in 0..3 {
        let original = std::fs::read(&real)
            .map_err(|err| format!("{} could not be read: {err}", real.display()))?;
        let src = String::from_utf8(original.clone())
            .map_err(|_| format!("{} is not UTF-8", real.display()))?;
        let proposal = proposal_in(ctx, request, &src)?;
        if proposal.before.as_deref() != expected_before {
            return Err(format!(
                "{} has changed since it was checked ({} is now {}); check again before changing it",
                display.display(),
                proposal.key,
                proposal.before.as_deref().unwrap_or("not set")
            ));
        }
        let new = apply(&src, &proposal.edit_path, &proposal.op)?;
        let after = parsed_value_at(&request.target, &new, &proposal.edit_path)?;
        let backup = write_backup(&display, &original, &permissions)?;
        if replace_if_unchanged(&real, &original, new.as_bytes(), &permissions)? {
            let written = Written {
                backup,
                sha: sha256(new.as_bytes()),
            };
            let backup_name = file_name(&written.backup)?;
            // Without a record the Undo would be refused, so a fix that cannot keep one says so
            // rather than offering a button that cannot work. The file is changed and backed up.
            remember(
                &ctx.state_dir,
                &backup_name,
                UndoRecord {
                    target: request.target.as_str().to_string(),
                    path: proposal.edit_path.clone(),
                    written: written.sha.clone(),
                    backup_sha: sha256(&original),
                    real: real.clone(),
                    after,
                },
            )
            .map_err(|err| {
                format!(
                    "{} was changed and backed up to {}, but CADRE could not record how to undo it: {err}",
                    display.display(),
                    written.backup.display()
                )
            })?;
            let undo = EnvironmentUndo {
                target: request.target.clone(),
                path: proposal.edit_path.clone(),
                backup: backup_name,
                written: written.sha.clone(),
            };
            return Ok((written, proposal.key, display, undo));
        }
        // Not this time: the vendor wrote the file meanwhile. That backup describes a file that no
        // longer exists, so it goes, and the edit is worked out again against what is there now.
        let _ = std::fs::remove_file(&backup);
    }
    Err(format!(
        "{} kept changing while CADRE was editing it, so nothing was changed",
        display.display()
    ))
}

/// **Put a backup back** — only one this daemon recorded making, for that file, unaltered since.
/// The whole file when it is still exactly what the fix wrote; otherwise only the key, and only if
/// the key is still as the fix left it, so what the vendor wrote since stays.
///
/// # Errors
/// When the token does not match a recorded fix, the file now resolves elsewhere, the backup was
/// altered, the key was changed since, or the write fails.
pub fn undo(
    ctx: &EnvironmentContext,
    request: &EnvironmentUndo,
) -> Result<
    (
        PathBuf,
        PathBuf,
        String,
        MachineEnvironmentFixResultRestored,
    ),
    String,
> {
    let display = ctx.file_of(&request.target)?;
    let name = file_name(&display)?;
    if !is_backup_name(&request.backup, &name) {
        return Err(format!(
            "`{}` is not a backup CADRE made of {name}",
            request.backup
        ));
    }
    let backup = display
        .parent()
        .ok_or("the file has no folder")?
        .join(&request.backup);
    let key = display_key(&request.target, &request.path);
    let record = recall(&ctx.state_dir, &request.backup)
        .filter(|record| {
            record.target == request.target.as_str()
                && record.path == request.path
                && record.written == request.written
        })
        .ok_or_else(|| {
            format!(
                "CADRE has no record of making that change, so it will not undo it; the backup is {}",
                backup.display()
            )
        })?;
    let real = std::fs::canonicalize(&display)
        .map_err(|err| format!("{} could not be read: {err}", display.display()))?;
    if real != record.real {
        return Err(format!(
            "{} now leads to {} rather than the file CADRE changed, so nothing was restored; the backup is {}",
            display.display(),
            real.display(),
            backup.display()
        ));
    }
    // The backup itself, not something a link points at, and exactly as it was written.
    let is_file = std::fs::symlink_metadata(&backup).is_ok_and(|meta| meta.file_type().is_file());
    let saved = if is_file {
        std::fs::read(&backup).ok()
    } else {
        None
    }
    .ok_or_else(|| format!("the backup {} could not be read", backup.display()))?;
    if sha256(&saved) != record.backup_sha {
        return Err(format!(
            "the backup {} has changed since CADRE wrote it, so it was not restored",
            backup.display()
        ));
    }
    let permissions = std::fs::metadata(&real)
        .map_err(|err| err.to_string())?
        .permissions();
    for _ in 0..3 {
        let current = std::fs::read(&real)
            .map_err(|err| format!("{} could not be read: {err}", real.display()))?;
        if sha256(&current) == request.written {
            if replace_if_unchanged(&real, &current, &saved, &permissions)? {
                forget(&ctx.state_dir, &request.backup);
                return Ok((
                    display,
                    backup,
                    key,
                    MachineEnvironmentFixResultRestored::File,
                ));
            }
            continue;
        }
        // Written since: only this key comes back, and only if nobody changed it after the fix.
        let src = String::from_utf8(current.clone())
            .map_err(|_| format!("{} is not UTF-8", real.display()))?;
        if parsed_value_at(&request.target, &src, &request.path)? != record.after {
            return Err(format!(
                "{key} in {} has been changed since CADRE changed it, so it was left as it is; the backup is {}",
                display.display(),
                backup.display()
            ));
        }
        let saved_src =
            String::from_utf8(saved.clone()).map_err(|_| "the backup is not UTF-8".to_string())?;
        let op = match request.target {
            ConfigEditTarget::ClaudeJson => {
                let saved_json: Json =
                    serde_json::from_str(&saved_src).map_err(|err| err.to_string())?;
                match json_edit::value_at(&saved_json, &request.path) {
                    Some(value) => Op::Json(JsonOp::Set(value.clone())),
                    None if record.after.is_some() => Op::Json(JsonOp::Remove),
                    None => return Err(format!("{key} is already as the backup has it")),
                }
            }
            _ => {
                let saved_doc: toml_edit::DocumentMut =
                    saved_src.parse().map_err(|err| format!("{err}"))?;
                match toml_item(&saved_doc, &request.path) {
                    Some(item) => Op::Toml(TomlOp::Set(item.clone())),
                    None if record.after.is_some() => Op::Toml(TomlOp::Remove),
                    None => return Err(format!("{key} is already as the backup has it")),
                }
            }
        };
        let new = apply(&src, &request.path, &op)?;
        // What is there now is someone's work too: it is backed up before the key is put back.
        let safety = write_backup(&display, &current, &permissions)?;
        if replace_if_unchanged(&real, &current, new.as_bytes(), &permissions)? {
            forget(&ctx.state_dir, &request.backup);
            return Ok((
                display,
                backup,
                key,
                MachineEnvironmentFixResultRestored::Key,
            ));
        }
        let _ = std::fs::remove_file(&safety);
    }
    Err(format!(
        "{} kept changing, so nothing was restored",
        display.display()
    ))
}

// ---------------------------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------------------------

/// Whether `command` is one of this module's.
#[must_use]
pub fn handles(command: &ClientCommand) -> bool {
    matches!(
        command,
        ClientCommand::MachineEnvironmentCheckCmd(_)
            | ClientCommand::MachineEnvironmentFixCmd(_)
            | ClientCommand::MachineEnvironmentUndoCmd(_)
    )
}

/// **Answer a `machine.environment.*` command** under `may_write`, which is the owner's permit:
/// the local socket passes `true`, a relay binding the caller's role. `None` for any other command.
pub async fn answer(
    ctx: EnvironmentContext,
    may_write: bool,
    now: &(dyn Fn() -> String + Send + Sync),
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    let refuse = |message: &str, request_id: &str| {
        Some(crate::models::refusal(
            message,
            Some(request_id.to_string()),
            now,
        ))
    };
    match command {
        ClientCommand::MachineEnvironmentCheckCmd(cmd) => {
            if !may_write {
                return refuse(
                    "only the machine's owner can check its environment",
                    &cmd.request_id,
                );
            }
            let issues = check(&ctx).await;
            Some(DaemonEvent::MachineEnvironmentResult(
                MachineEnvironmentResult {
                    r#type: MachineEnvironmentResult::TYPE.to_string(),
                    machine_id: cmd.machine_id.clone(),
                    request_id: cmd.request_id.clone(),
                    issues,
                },
            ))
        }
        ClientCommand::MachineEnvironmentFixCmd(cmd) => {
            if !may_write {
                return refuse(
                    "only the machine's owner can change its agents' settings",
                    &cmd.request_id,
                );
            }
            if let Err(why) = still_broken(&ctx, &cmd.edit).await {
                return refuse(&why, &cmd.request_id);
            }
            let request = cmd.edit.clone();
            let expected = cmd.expected_before.clone();
            let answer =
                tokio::task::spawn_blocking(move || fix(&ctx, &request, expected.as_deref()))
                    .await
                    .map_err(|err| err.to_string())
                    .and_then(|answer| answer);
            match answer {
                Ok((written, key, file, undo)) => Some(DaemonEvent::MachineEnvironmentFixResult(
                    MachineEnvironmentFixResult {
                        r#type: MachineEnvironmentFixResult::TYPE.to_string(),
                        machine_id: cmd.machine_id.clone(),
                        request_id: cmd.request_id.clone(),
                        file: file.display().to_string(),
                        key,
                        backup: written.backup.display().to_string(),
                        undo: Some(undo),
                        restored: None,
                    },
                )),
                Err(why) => refuse(&why, &cmd.request_id),
            }
        }
        ClientCommand::MachineEnvironmentUndoCmd(cmd) => {
            if !may_write {
                return refuse(
                    "only the machine's owner can change its agents' settings",
                    &cmd.request_id,
                );
            }
            let request = cmd.undo.clone();
            let answer = tokio::task::spawn_blocking(move || undo(&ctx, &request))
                .await
                .map_err(|err| err.to_string())
                .and_then(|answer| answer);
            match answer {
                Ok((file, backup, key, restored)) => Some(
                    DaemonEvent::MachineEnvironmentFixResult(MachineEnvironmentFixResult {
                        r#type: MachineEnvironmentFixResult::TYPE.to_string(),
                        machine_id: cmd.machine_id.clone(),
                        request_id: cmd.request_id.clone(),
                        file: file.display().to_string(),
                        key,
                        backup: backup.display().to_string(),
                        undo: None,
                        restored: Some(restored),
                    }),
                ),
                Err(why) => refuse(&why, &cmd.request_id),
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests;
