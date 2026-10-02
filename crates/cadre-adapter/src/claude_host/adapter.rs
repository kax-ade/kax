//! The Claude adapter, spawning the Node host.
//!
//! # Two injected resolvers, and why neither is derived here
//!
//! - **Node** ([`NodeResolver`]): `cadred` owns `node_runtime.rs` — three-source resolution, a
//!   digest-verified install, a liveness probe, all tested. `cadre-adapter` cannot reach it
//!   (dependency direction: `cadred` depends on this crate), so it is injected, exactly as
//!   `asset_studio::supervisor::NodeLauncher` takes its resolver.
//! - **`claude`** ([`ClaudeHostAdapter::with_executable`]): `crate::claude::executable` owns the
//!   search, `CADRE_CLAUDE_PATH` and the npm-shim refusal. This module calls it rather than
//!   restating it, because a second answer to "which claude" is the defect that killed the packaged
//!   engine once.
//!
//! # A missing Node is a refusal
//!
//! `probe()` reports unavailable when no Node resolves, so the daemon says so on the roster rather
//! than spawning a host that cannot start. That is the owner's "node is mandatory": before this
//! migration only plugin services needed one, and now a Claude session does too.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, Vendor};
use serde_json::json;

use crate::availability::{AdapterAvailability, AvailabilityProbe};
use crate::claude::executable::resolve_claude_executable;
use crate::jsonrpc::{ClientHandlers, JsonRpcClient, Transport};
use crate::path_search::{PathSearchDeps, SpawnVia};
use crate::queue;
use crate::types::{AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, SpawnOptions};
use crate::version::VersionProbe;

use super::session::ClaudeHostSession;

/// Which Node to run the host with, asked at every spawn. `Err` is the sentence a person reads.
///
/// The same shape `asset_studio::supervisor::NodeResolver` uses, and for its reason: a Node chosen
/// or downloaded in Settings has to take effect on the next spawn, not at daemon start.
pub type NodeResolver = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

/// The method that opens a session.
const START: &str = "start";
/// How long the host gets to answer `start` before it is treated as hung.
///
/// Generous: the host spawns `claude` and the SDK performs a handshake inside this window. A
/// failure to start at all is caught by the spawn itself, so this bound exists only for a host that
/// is alive and never answers.
const START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

pub struct ClaudeHostAdapter {
    /// Where the host script lives, resolved once at construction.
    host_script: PathBuf,
    /// The Node to run it with. Injected; see the module header.
    node: NodeResolver,
    /// A caller's own `claude`, which outranks the search.
    executable: Option<String>,
    version_of: Option<Arc<VersionProbe>>,
    /// The process-wide availability probe, so a roster read does not walk `PATH` per call.
    probe: std::sync::OnceLock<&'static AvailabilityProbe>,
}

impl std::fmt::Debug for ClaudeHostAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClaudeHostAdapter")
            .field("host_script", &self.host_script)
            .field("executable", &self.executable)
            .finish()
    }
}

impl ClaudeHostAdapter {
    /// A driver that resolves Node through `node` and `claude` through the shared search.
    #[must_use]
    pub fn new(host_script: impl Into<PathBuf>, node: NodeResolver) -> Self {
        Self {
            host_script: host_script.into(),
            node,
            executable: None,
            version_of: None,
            probe: std::sync::OnceLock::new(),
        }
    }

    /// Pin the `claude` this adapter starts, skipping the search — `claude_availability`'s rule:
    /// a caller who already knows where it is must not be denied a session because a `PATH` walk
    /// would have failed.
    #[must_use]
    pub fn with_executable(mut self, executable: impl Into<String>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    #[must_use]
    pub fn with_versions(mut self, probe: Arc<VersionProbe>) -> Self {
        self.version_of = Some(probe);
        self
    }

    /// The `claude` this adapter would start: a pinned path, else the shared search.
    fn resolved_executable(&self) -> Result<String, String> {
        match &self.executable {
            Some(path) => Ok(path.clone()),
            None => resolve_claude_executable(&PathSearchDeps::host(), SpawnVia::StdProcess),
        }
    }

    /// The `claude` probe, memoised per process.
    ///
    /// `OnceLock<&'static …>` because [`crate::claude::adapter::claude_availability`] already owns
    /// the memo — this exists only to avoid re-entering its registry on every `daemon.info`.
    fn availability(&self) -> &'static AvailabilityProbe {
        self.probe
            .get_or_init(|| crate::claude::adapter::claude_availability(SpawnVia::StdProcess))
    }

    /// Spawn the host child.
    ///
    /// No `claude` parameter: the executable travels on the `start` frame rather than the command
    /// line, so there is one code path whether or not a caller pinned one — and one place a
    /// resolver's refusal can be reported from.
    fn spawn_host(&self, opts: &SpawnOptions) -> Result<tokio::process::Child, AdapterError> {
        let node = (self.node)().map_err(AdapterError::Unavailable)?;
        let mut command = tokio::process::Command::new(&node);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .arg(&self.host_script)
            .current_dir(&opts.cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            // Inherited, not piped: the host writes diagnostics there and the supervision layer
            // captures them. Piping would mean this crate owning a second drain loop for text it
            // does not read.
            .stderr(std::process::Stdio::inherit())
            /*
              `env` merged **over** the daemon's own, never substituted — `SpawnOptions::env`'s
              documented rule. `envs` adds to the inherited set; `env_clear` would strip `PATH` and
              the credentials, which is the failure that rule exists to prevent.
            */
            .envs(&opts.env)
            .kill_on_drop(true)
            .spawn()
            .map_err(AdapterError::Io)
    }
}

#[async_trait]
impl AgentAdapter for ClaudeHostAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            interactive_approvals: true,
            mode: None,
        }
    }

    /// Available when **both** halves resolve: a `claude` to drive and a Node to drive it with.
    ///
    /// Node is checked first and reported first, because "no Node" is the newer requirement and the
    /// more surprising one — a machine with Claude Code installed but no Node on `PATH` is exactly
    /// the case this migration introduces.
    fn probe(&self) -> Option<AdapterAvailability> {
        if let Err(reason) = (self.node)() {
            return Some(AdapterAvailability::Unavailable {
                reason: format!("the Claude host needs Node.js: {reason}"),
            });
        }
        Some(self.availability().check())
    }

    /// The `claude` this adapter would start — **the machine's**, not the host's.
    ///
    /// The Providers page asks which `claude` would run, and the answer is the resolved executable.
    /// A caller's own override outranks the search, for `probe`'s reason.
    fn executable(&self) -> Option<Result<String, String>> {
        Some(self.resolved_executable())
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, crate::queue::Events), AdapterError> {
        /*
          Resolved **before** the spawn, so a machine with no `claude` hears that rather than
          getting a host process that starts and then fails its handshake. The refusal names the
          resolver's own fix, which is the convention `AdapterError::Unavailable` documents.
        */
        let executable = self.resolved_executable().map_err(AdapterError::Unavailable)?;
        let child = self.spawn_host(&opts)?;
        let transport = Arc::new(HostTransport::new(child)?);
        let client = JsonRpcClient::new(transport);
        let (sink, events) = queue::channel();

        /*
          **The MCP roster, merged the way `claude_options` merges it.** This was missing from the
          first cut of this driver, and its absence is invisible: a session simply has fewer servers
          than the caller asked for, which reads as "that server failed" rather than as a driver
          that dropped them.

          Two layers, and the session's entry wins a name whole — the measurement
          `claude_options` records. The ambient half is the CLI's own servers for this directory,
          read here rather than by the CLI because `settingSources: []` deliberately stops the CLI
          reading the settings files that would carry them.
        */
        let session_mcp: Arc<std::collections::BTreeSet<String>> =
            Arc::new(opts.mcp_servers.keys().cloned().collect());
        let mcp_servers = merge_mcp(&opts);

        let (session, handlers) = ClaudeHostSession::new(
            Arc::clone(&client),
            sink.clone(),
            executable.clone(),
            Arc::clone(&session_mcp),
        );
        client.start(handlers);

        /*
          The handshake is a request, so a host that cannot start answers with an error and the
          caller reads it here — rather than the session being handed back and failing on the first
          turn, which would look like a broken conversation instead of a broken spawn.
        */
        let start = json!({
            "executable": executable,
            "cwd": opts.cwd,
            "env": opts.env,
            "model": opts.model,
            "permissionMode": opts.permission_mode,
            // Absent rather than empty: the SDK's `mcpServers` is optional and an empty object is
            // a different instruction from "use the defaults".
            "mcpServers": if mcp_servers.is_empty() {
                serde_json::Value::Null
            } else {
                serde_json::Value::Object(mcp_servers)
            },
            /*
              The takeover trio, read from the untyped passthrough exactly as `claude_options` reads
              them: a resume wins over a pin, and a fork is a resume that says so.
            */
            "resume": opts.arg_str("resume"),
            "forkSession": opts.arg_str("forkSession").is_some(),
            "resumeSessionAt": opts.arg_str("resumeSessionAt"),
        });
        match tokio::time::timeout(START_TIMEOUT, client.request(START, start)).await {
            Ok(Ok(_)) => {}
            Ok(Err(reason)) => return Err(AdapterError::Unavailable(reason)),
            Err(_) => {
                return Err(AdapterError::Unavailable(
                    "the Claude host did not answer within a minute; it may be a Node that cannot \
                     load the Agent SDK"
                        .to_string(),
                ))
            }
        }

        // Never fatal, `CodexAppServerAdapter::report_version`'s rule: an unreadable binary is a
        // value in the event and the session runs either way.
        let found = match &self.version_of {
            Some(probe) => probe.of(&executable).await,
            None => crate::version::version_probe().of(&executable).await,
        };
        sink.emit(
            EventKind::Status,
            crate::version::VersionReport::new("claude", found, CLAUDE_RECORDED_AGAINST)
                .status_event(),
        );

        Ok((Box::new(session), events))
    }
}

/// The `claude` build this driver's mapping was last evaluated against.
///
/// Carried into the status event so a machine reporting an unexpected version has something to
/// compare it to. It names the *vendor* build rather than any SDK version, because the protocol the
/// normalizer reads is the CLI's own — the SDK is a transport for it.
const CLAUDE_RECORDED_AGAINST: &str = "claude 2.1.x";

/// The `mcpServers` map the SDK should be given: the CLI's own for this directory, with the
/// session's laid over them.
///
/// Extracted from `claude_options`' inline merge rather than restated, because the two rules it
/// encodes were each measured: the session's entry wins a name **whole** (which is where
/// `--mcp-config` was found to sit against the CLI's files), and the ambient half is read by CADRE
/// rather than by the CLI, since `settingSources: []` stops the CLI reading the very settings files
/// that would carry it.
fn merge_mcp(opts: &SpawnOptions) -> serde_json::Map<String, serde_json::Value> {
    use crate::claude::ambient_mcp;

    let ambient = {
        let mut child_env: std::collections::BTreeMap<String, String> =
            std::env::vars().collect();
        child_env.extend(opts.env.iter().map(|(k, v)| (k.clone(), v.clone())));
        let home = ambient_mcp::ClaudeHome::from_env(&child_env);
        // Absolute, because the CLI's `projects` keys are: a relative `cwd` would match no entry
        // and read `.mcp.json` relative to the daemon rather than to the session.
        let cwd = std::path::Path::new(&opts.cwd);
        let cwd = if cwd.is_absolute() {
            cwd.to_path_buf()
        } else {
            std::env::current_dir().map_or_else(|_| cwd.to_path_buf(), |dir| dir.join(cwd))
        };
        ambient_mcp::ambient_mcp_servers(
            &ambient_mcp::RealFiles,
            &home,
            &cwd,
            &child_env,
            cfg!(windows),
        )
        // `.servers`, not the whole `AmbientMcp`: the `skipped` half is a diagnosis for a person
        // and has nowhere to go on the wire. `claude_options` makes the same projection.
        .servers
    };

    let session: serde_json::Map<String, serde_json::Value> = opts
        .mcp_servers
        .iter()
        .map(|(name, config)| (name.clone(), json!(config)))
        .collect();
    ambient_mcp::merge_session_over(ambient, session)
}

/// The host child, as a [`Transport`].
///
/// **Not** the Codex one: that speaks newline-delimited JSON, and this speaks
/// `cadre_plugin_ipc`'s length-prefixed frames — the same framing `cadred` already uses to
/// supervise a plugin Node service. That is the only reason this type exists rather than a reuse
/// of `codex_app_server::adapter::ChildTransport`.
struct HostTransport {
    outbound: tokio::sync::mpsc::UnboundedSender<serde_json::Value>,
    inbound: tokio::sync::Mutex<tokio::sync::mpsc::UnboundedReceiver<serde_json::Value>>,
    /// Shared with the two pump tasks, which is why it is an `Arc`: they record why they stopped
    /// and this reads it back for `Transport::failure`.
    failure: Arc<std::sync::Mutex<Option<String>>>,
    killer: std::sync::Mutex<Option<tokio::process::Child>>,
}

impl std::fmt::Debug for HostTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HostTransport")
    }
}

impl HostTransport {
    fn new(mut child: tokio::process::Child) -> Result<Self, AdapterError> {
        let stdin = child.stdin.take().ok_or_else(|| {
            AdapterError::Other("the Claude host was spawned without a stdin pipe".into())
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            AdapterError::Other("the Claude host was spawned without a stdout pipe".into())
        })?;
        let (outbound, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
        let (inbound_tx, inbound_rx) = tokio::sync::mpsc::unbounded_channel();
        let failure = std::sync::Arc::new(std::sync::Mutex::new(None));

        let write_failure = std::sync::Arc::clone(&failure);
        tokio::spawn(async move {
            use cadre_plugin_ipc::{Frame, write_frame};
            let mut stdin = stdin;
            while let Some(message) = outbound_rx.recv().await {
                let frame = match Frame::encode(&message, Vec::new()) {
                    Ok(frame) => frame,
                    Err(err) => {
                        // A head over the ceiling is this side's bug, and it is reported rather
                        // than sent: a peer that received one would hang up on us.
                        *write_failure.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
                            Some(format!("a frame could not be encoded: {err}"));
                        return;
                    }
                };
                if write_frame(&mut stdin, &frame).await.is_err() {
                    return;
                }
            }
        });

        let read_failure = std::sync::Arc::clone(&failure);
        tokio::spawn(async move {
            let mut stdout = stdout;
            loop {
                match cadre_plugin_ipc::read_frame(&mut stdout).await {
                    Ok(Some(frame)) => match frame.decode::<serde_json::Value>() {
                        Ok(value) => {
                            if inbound_tx.send(value).is_err() {
                                return;
                            }
                        }
                        // A head that is not JSON is ignored: one odd frame must not end a session
                        // whose other frames are fine. The same rule the Codex transport applies to
                        // a non-JSON line.
                        Err(_) => continue,
                    },
                    // The child closed its stdout: the session is over.
                    Ok(None) => {
                        *read_failure.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
                            Some("the Claude host exited".to_string());
                        return;
                    }
                    Err(err) => {
                        *read_failure.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
                            Some(format!("the Claude host could not be read: {err}"));
                        return;
                    }
                }
            }
        });

        Ok(Self {
            outbound,
            inbound: tokio::sync::Mutex::new(inbound_rx),
            failure,
            killer: std::sync::Mutex::new(Some(child)),
        })
    }
}

#[async_trait]
impl Transport for HostTransport {
    fn send(&self, message: &serde_json::Value) {
        let _ = self.outbound.send(message.clone());
    }

    async fn recv(&self) -> Option<serde_json::Value> {
        self.inbound.lock().await.recv().await
    }

    fn failure(&self) -> Option<String> {
        self.failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn close(&self) {
        if let Some(mut child) = self
            .killer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            // `start_kill` rather than `kill().await`: `close` is called from a synchronous
            // teardown path, and a child that has already exited makes this a no-op.
            let _ = child.start_kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::McpServerConfigStdio;

    fn opts_with_mcp(names: &[&str]) -> SpawnOptions {
        let mut opts = SpawnOptions::new(".");
        for name in names {
            opts.mcp_servers.insert(
                (*name).to_string(),
                cadre_protocol::generated::McpServerConfig::Stdio(McpServerConfigStdio {
                    args: None,
                    command: "node".to_string(),
                    env: None,
                    r#type: None,
                }),
            );
        }
        opts
    }

    /// **The regression this test exists for.** The first cut of this driver passed no
    /// `mcpServers` at all, so a session silently had fewer servers than the caller asked for —
    /// which reads to a person as "that server failed" rather than as a driver that dropped it.
    ///
    /// Asserted as *containment* rather than equality because the ambient half reads this machine's
    /// real Claude configuration, which a test must not depend on: whatever it finds, every server
    /// the caller named must survive the merge.
    #[test]
    fn every_session_mcp_server_reaches_the_start_frame() {
        let merged = merge_mcp(&opts_with_mcp(&["weather", "docs"]));
        assert!(
            merged.contains_key("weather") && merged.contains_key("docs"),
            "the caller's servers must survive the ambient merge, got {:?}",
            merged.keys().collect::<Vec<_>>()
        );
    }

    /// The session's entry wins a name whole — `claude_options` records the measurement, and this
    /// is the half a naive `extend` in the wrong direction would lose.
    #[test]
    fn a_session_server_overrides_an_ambient_one_of_the_same_name() {
        use crate::claude::ambient_mcp::merge_session_over;
        use serde_json::json;

        let ambient =
            serde_json::Map::from_iter([("weather".to_string(), json!({ "command": "old" }))]);
        let session =
            serde_json::Map::from_iter([("weather".to_string(), json!({ "command": "new" }))]);
        assert_eq!(merge_session_over(ambient, session)["weather"]["command"], "new");
    }

    /// A caller with no servers still gets whatever the CLI has for this directory — those are not
    /// CADRE's to discard, and `settingSources: []` is exactly why CADRE reads them itself.
    #[test]
    fn an_empty_session_still_merges_the_ambient_layer() {
        // Whatever this machine has: the merge must not panic, and must not invent a name.
        let merged = merge_mcp(&SpawnOptions::new("."));
        assert!(merged.keys().all(|name| !name.is_empty()));
    }
}

/// Kept so the unused-import check does not fire on a type the handlers need by name.
#[allow(dead_code)]
type Handlers = ClientHandlers;
