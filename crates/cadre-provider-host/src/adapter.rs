//! [`WorkerAdapter`]: a supervised provider worker, wearing `cadre_adapter::AgentAdapter`.
//!
//! # Turns, and why a crash never replays one
//!
//! A session tracks at most one turn in flight (when `strict_turn_gate` is enabled). It becomes in
//! flight **before** `session/send` is written — from that instant the worker may have it — is
//! marked acknowledged when the worker's ack arrives, and settles when the worker emits
//! `status { phase: "result" | "turn/completed" }` (or answers an interrupt with `alreadyIdle`). A
//! refusal of the send clears it: the worker said it did not take the turn.
//!
//! When the worker fails, the session emits one `error` event whose `data.workerFailure` names the
//! cause, the turn in flight (acknowledged or not), and how to recover. Then the stream ends. The
//! session never resubmits the turn, and neither does a recovery: [`WorkerAdapter::start`] with
//! `args.resume = "<format>:<token>"` (the session's [`AgentSession::vendor_session_id`]) runs the
//! `session/resume` handshake, passing the in-flight turn **id** so the worker can report its fate
//! from the vendor's own record; the fate is published as `status { phase: "recovered" }`.
//!
//! # Pinning
//!
//! Each session records the [`WorkerPin`] (path + sha256) it started with. Before every turn the
//! session rehashes the executable on disk and **refuses** the turn if the file was replaced in
//! place, failing the session: its package generation is no longer the one installed, and the
//! daemon must decide explicitly what happens to it. A recovery of a session this adapter saw fail
//! is refused on the same grounds.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Read as _, Write as _};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use async_trait::async_trait;
use base64::Engine as _;
use cadre_adapter::availability::AdapterAvailability;
use cadre_adapter::contract::{QuestionAnswer, SessionCapability};
use cadre_adapter::models::ModelCatalog;
use cadre_adapter::path_search::{configured_executables, ConfiguredExecutable};
use cadre_adapter::queue::{channel, EventSink, Events};
use cadre_adapter::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    NormalizedEvent, SpawnOptions,
};
use cadre_protocol::generated::{
    EventKind, MachineModel, MachineModelHarvest, ModelHarvestOutcome, ProviderQuota, SessionMode,
    SlashCommand, Vendor,
};
use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use cadre_provider_ipc::protocol::{
    self as p, method, AutoAllowRule, ConfiguredExecutableParam, ProbeParams, ProbeResult,
    RefreshModelsResult, ResumeHandle, ResumeParams, ResumeResult, SendAck, SessionCommandsParams,
    SessionModelsParams, SessionParams, SessionStateParams, SessionVendorExitedParams, StartParams,
    StartResult,
};
use serde_json::{json, Value};

use crate::pin::WorkerPin;
use crate::process::{
    CallError, FailureCause, Limits, SpawnError, WorkerEnvPolicy, WorkerFailure, WorkerProcess,
    WorkerSpec, WORKER_FAILURE_KEY,
};

/// Dynamic resolver for a provider plugin's native worker executable.
///
/// Called on every `probe()`, `executable()`, `refresh_models()`, and `start()`, so installing or
/// updating a native provider plugin package takes effect for new sessions without restarting the
/// daemon while live sessions remain pinned to the executable generation they started with.
pub type WorkerExecutableResolver = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

/// Dynamic resolver for the daemon's configured/managed Node.js executable (used by Claude's SDK
/// host worker).
pub type NodeExecutableResolver = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// Whether `id` belongs to a built-in driver — any driver, session or mirror, enabled or gated, of
/// any built-in provider descriptor (`cadre_protocol::providers`). Read from the descriptors rather
/// than listed here, so a driver added there is reserved here without an edit.
#[must_use]
pub fn is_reserved_id(id: &str) -> bool {
    cadre_protocol::binding::VENDORS.iter().any(|vendor| {
        cadre_protocol::providers::descriptor(*vendor)
            .drivers
            .iter()
            .any(|driver| driver.id == id)
    })
}

/// A failed session this adapter remembers, keyed by its encoded resume handle.
#[derive(Clone, Debug)]
struct Wreck {
    pin: WorkerPin,
    turn_in_flight: Option<String>,
}

/// Cached answer from `worker --probe-json`, invalidated when the binary, configured executable
/// choices, Node path, or relevant environment variables move — or after a short TTL.
#[derive(Clone, Debug)]
struct CachedProbe {
    key: ProbeCacheKey,
    at: Instant,
    result: ProbeResult,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ProbeCacheKey {
    worker_path: PathBuf,
    worker_len: u64,
    worker_mtime_ns: u128,
    configured: BTreeMap<String, ConfiguredExecutableParam>,
    node_executable: Option<String>,
    env_fingerprint: Vec<(String, Option<String>)>,
}

const PROBE_CACHE_TTL: Duration = Duration::from_secs(2);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const REFRESH_MODELS_TIMEOUT: Duration = Duration::from_secs(45);

/// A configured provider worker.
pub struct WorkerAdapter {
    id: &'static str,
    vendor: Vendor,
    spec: WorkerSpec,
    resolver: Option<WorkerExecutableResolver>,
    node_resolver: Option<NodeExecutableResolver>,
    capabilities: AdapterCapabilities,
    probe_via_worker: bool,
    raw_resume_passthrough: bool,
    strict_turn_gate: bool,
    models: Option<Arc<ModelCatalog>>,
    probe_cache: StdMutex<Option<CachedProbe>>,
    /// Sessions that failed here, so a recovery can be pinned and told the in-flight turn.
    wrecks: Arc<StdMutex<HashMap<String, Wreck>>>,
    next_session: AtomicU64,
}

impl std::fmt::Debug for WorkerAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerAdapter")
            .field("id", &self.id)
            .field("vendor", &self.vendor)
            .field("spec", &self.spec)
            .field("capabilities", &self.capabilities)
            .field("probe_via_worker", &self.probe_via_worker)
            .finish_non_exhaustive()
    }
}

impl WorkerAdapter {
    /// Register an isolated third-party or `CADRE_PROVIDER_WORKER` worker.
    ///
    /// `id` must not be a built-in driver's ([`is_reserved_id`]); `vendor` is the wire vendor this
    /// worker's sessions are recorded under (the wire `Vendor` enum is closed — see the crate
    /// README).
    ///
    /// # Errors
    ///
    /// A reserved or empty id.
    pub fn new(id: &'static str, vendor: Vendor, spec: WorkerSpec) -> Result<Self, String> {
        if id.is_empty() || is_reserved_id(id) {
            return Err(format!(
                "{id:?} cannot name a provider worker: it is empty or a built-in adapter's id"
            ));
        }
        Ok(Self {
            id,
            vendor,
            spec,
            resolver: None,
            node_resolver: None,
            capabilities: AdapterCapabilities {
                interactive_approvals: false,
                mode: Some(SessionMode::Sdk),
            },
            probe_via_worker: false,
            raw_resume_passthrough: false,
            strict_turn_gate: true,
            models: None,
            probe_cache: StdMutex::new(None),
            wrecks: Arc::new(StdMutex::new(HashMap::new())),
            next_session: AtomicU64::new(1),
        })
    }

    /// Register a first-party native Rust provider plugin (`cadre.claude`, `cadre.codex`,
    /// `cadre.gemini`).
    ///
    /// Uses `WorkerEnvPolicy::TrustedProvider`, resolves the native plugin binary dynamically via
    /// `resolver` (so an installed package shadows a bundled/sibling binary immediately for new
    /// sessions while running sessions keep their SHA-256 pin), probes via `--probe-json`, and
    /// passes raw vendor resume IDs through `session/start`.
    #[must_use]
    pub fn new_builtin(
        id: &'static str,
        vendor: Vendor,
        capabilities: AdapterCapabilities,
        resolver: WorkerExecutableResolver,
    ) -> Self {
        Self {
            id,
            vendor,
            spec: WorkerSpec {
                executable: PathBuf::new(),
                args: Vec::new(),
                limits: Limits::default(),
                env_policy: WorkerEnvPolicy::TrustedProvider,
            },
            resolver: Some(resolver),
            node_resolver: None,
            capabilities,
            probe_via_worker: true,
            raw_resume_passthrough: true,
            strict_turn_gate: false,
            models: Some(cadre_adapter::models::model_catalog()),
            probe_cache: StdMutex::new(None),
            wrecks: Arc::new(StdMutex::new(HashMap::new())),
            next_session: AtomicU64::new(1),
        }
    }

    /// Supply a Node.js executable resolver (for `cadre-provider-claude`'s SDK host).
    #[must_use]
    pub fn with_node_resolver(mut self, resolver: NodeExecutableResolver) -> Self {
        self.node_resolver = Some(resolver);
        self
    }

    /// Override the model catalog (defaults to the global catalog for built-in providers).
    #[must_use]
    pub fn with_models(mut self, catalog: Arc<ModelCatalog>) -> Self {
        self.models = Some(catalog);
        self
    }

    /// Override adapter-level capabilities advertised to `cadre-daemon`.
    #[must_use]
    pub fn with_capabilities(mut self, capabilities: AdapterCapabilities) -> Self {
        self.capabilities = capabilities;
        self
    }

    /// Override the worker limits (timeouts, frame ceiling).
    #[must_use]
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.spec.limits = limits;
        self
    }

    #[must_use]
    pub fn spec(&self) -> &WorkerSpec {
        &self.spec
    }

    fn resolved_spec(&self) -> Result<WorkerSpec, String> {
        let executable = match &self.resolver {
            Some(resolver) => resolver()?,
            None => self.spec.executable.clone(),
        };
        Ok(WorkerSpec {
            executable,
            args: self.spec.args.clone(),
            limits: self.spec.limits,
            env_policy: self.spec.env_policy,
        })
    }

    fn probe_params(&self) -> ProbeParams {
        ProbeParams {
            configured_executables: wire_configured_executables(),
            node_executable: self.node_resolver.as_ref().and_then(|r| r()),
        }
    }

    fn run_worker_probe(&self) -> Result<ProbeResult, String> {
        let spec = self.resolved_spec()?;
        let meta = std::fs::metadata(&spec.executable).map_err(|err| {
            format!(
                "the provider worker {} cannot be found: {err}",
                spec.executable.display()
            )
        })?;
        if !meta.is_file() {
            return Err(format!(
                "the provider worker {} is not a file",
                spec.executable.display()
            ));
        }
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        let params = self.probe_params();
        let key = ProbeCacheKey {
            worker_path: spec.executable.clone(),
            worker_len: meta.len(),
            worker_mtime_ns: mtime_ns,
            configured: params.configured_executables.clone(),
            node_executable: params.node_executable.clone(),
            env_fingerprint: probe_env_fingerprint(self.vendor),
        };
        {
            let guard = self
                .probe_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref() {
                if cached.key == key && cached.at.elapsed() < PROBE_CACHE_TTL {
                    return Ok(cached.result.clone());
                }
            }
        }

        let result = invoke_probe_cli(&spec, &params)?;
        *self
            .probe_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(CachedProbe {
            key,
            at: Instant::now(),
            result: result.clone(),
        });
        Ok(result)
    }

    fn adapter_error(err: SpawnError) -> AdapterError {
        match err {
            SpawnError::Launch(why) => AdapterError::Unavailable(why),
            other => AdapterError::Other(other.to_string()),
        }
    }

    fn start_params(
        &self,
        opts: &SpawnOptions,
        session_id: &str,
        strip_resume: bool,
    ) -> StartParams {
        let mut args = opts.args.clone();
        if strip_resume {
            args.remove("resume");
        }
        StartParams {
            session_id: session_id.to_owned(),
            cwd: opts.cwd.clone(),
            model: opts.model.clone(),
            permission_mode: opts.permission_mode.clone(),
            args,
            mcp_servers: opts
                .mcp_servers
                .iter()
                .filter_map(|(k, v)| serde_json::to_value(v).ok().map(|v| (k.clone(), v)))
                .collect(),
            bypass_approvals: opts.bypass_approvals,
            isolated_provider_account: opts.isolated_provider_account,
            daemon_tool_server: opts.daemon_tool_server.clone(),
            skills_dir: opts
                .skills_dir
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            auto_allowed_tools: opts
                .auto_allowed_tools
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        AutoAllowRule {
                            tools: v.tools.clone(),
                            unless_args: v.unless_args.clone(),
                        },
                    )
                })
                .collect(),
            replaces_vendor_computer_use: opts.replaces_vendor_computer_use,
            cols: opts.cols,
            rows: opts.rows,
            env: match self.spec.env_policy {
                WorkerEnvPolicy::TrustedProvider => opts.env.clone(),
                WorkerEnvPolicy::Isolated => BTreeMap::new(),
            },
            configured_executables: wire_configured_executables(),
            node_executable: self.node_resolver.as_ref().and_then(|r| r()),
        }
    }
}

fn wire_configured_executables() -> BTreeMap<String, ConfiguredExecutableParam> {
    configured_executables()
        .into_iter()
        .map(|(key, value)| {
            let wire = match value {
                ConfiguredExecutable::Search => ConfiguredExecutableParam::Search,
                ConfiguredExecutable::Env => ConfiguredExecutableParam::EnvVar,
                ConfiguredExecutable::Path(path) => ConfiguredExecutableParam::Path(path),
            };
            (key, wire)
        })
        .collect()
}

fn probe_env_fingerprint(vendor: Vendor) -> Vec<(String, Option<String>)> {
    let mut keys: Vec<&str> = vec!["PATH", "PATHEXT"];
    match vendor {
        Vendor::Claude => {
            keys.push("CADRE_CLAUDE_PATH");
            keys.push("CADRE_CLAUDE_HOST");
            keys.push("CADRE_NODE_PATH");
        }
        Vendor::Codex => {
            keys.push("CADRE_CODEX_PATH");
        }
        Vendor::Gemini => {
            keys.push("CADRE_GEMINI_PATH");
        }
    }
    keys.into_iter()
        .map(|k| (k.to_owned(), std::env::var(k).ok()))
        .collect()
}

fn invoke_probe_cli(spec: &WorkerSpec, params: &ProbeParams) -> Result<ProbeResult, String> {
    let mut cmd = cadre_process::command(&spec.executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args(&spec.args)
        .arg("--probe-json")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|err| {
        format!(
            "the provider worker {} could not be probed: {err}",
            spec.executable.display()
        )
    })?;
    if let Some(mut stdin) = child.stdin.take() {
        let body = serde_json::to_vec(params).unwrap_or_default();
        let _ = stdin.write_all(&body);
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(out) = stdout {
            let _ = out.take(1024 * 1024).read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(err) = stderr {
            let _ = err.take(64 * 1024).read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + PROBE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!(
                        "the provider worker {} timed out while probing availability",
                        spec.executable.display()
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                let _ = child.kill();
                break Err(format!(
                    "failed waiting on provider worker probe {}: {err}",
                    spec.executable.display()
                ));
            }
        }
    }?;
    let out_bytes = stdout_handle.join().unwrap_or_default();
    let err_bytes = stderr_handle.join().unwrap_or_default();
    if !status.success() {
        let detail = String::from_utf8_lossy(&err_bytes).trim().to_owned();
        return Err(if detail.is_empty() {
            format!(
                "the provider worker {} exited {} during probe",
                spec.executable.display(),
                status
            )
        } else {
            format!(
                "the provider worker {} failed probe ({status}): {detail}",
                spec.executable.display()
            )
        });
    }
    serde_json::from_slice(&out_bytes).map_err(|err| {
        format!(
            "the provider worker {} returned malformed probe JSON: {err}",
            spec.executable.display()
        )
    })
}

fn record_models_into_catalog(
    catalog: &ModelCatalog,
    vendor: Vendor,
    executable: &str,
    models: Vec<Value>,
    harvest: Option<Value>,
) {
    let parsed_models: Vec<MachineModel> = models
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect();
    let parsed_harvest =
        harvest.and_then(|val| serde_json::from_value::<MachineModelHarvest>(val).ok());
    if !parsed_models.is_empty() {
        let stamp = catalog.stamp_of(executable);
        catalog.record(vendor, executable, stamp, parsed_models);
        if let Some(h) = parsed_harvest {
            catalog.record_outcome(vendor, h.outcome, h.detail);
        }
    } else if let Some(h) = parsed_harvest {
        catalog.record_outcome(vendor, h.outcome, h.detail);
    }
}

#[async_trait]
impl AgentAdapter for WorkerAdapter {
    fn id(&self) -> &'static str {
        self.id
    }

    fn vendor(&self) -> Vendor {
        self.vendor
    }

    fn capabilities(&self) -> AdapterCapabilities {
        self.capabilities
    }

    fn probe(&self) -> Option<AdapterAvailability> {
        if self.probe_via_worker {
            return Some(match self.run_worker_probe() {
                Ok(result) if result.available => AdapterAvailability::Available,
                Ok(result) => AdapterAvailability::Unavailable {
                    reason: result
                        .reason
                        .unwrap_or_else(|| format!("provider {:?} is unavailable", self.vendor)),
                },
                Err(reason) => AdapterAvailability::Unavailable { reason },
            });
        }
        let Ok(spec) = self.resolved_spec() else {
            return Some(AdapterAvailability::Unavailable {
                reason: self.resolved_spec().unwrap_err(),
            });
        };
        Some(match std::fs::metadata(&spec.executable) {
            Ok(meta) if meta.is_file() => AdapterAvailability::Available,
            Ok(_) => AdapterAvailability::Unavailable {
                reason: format!(
                    "the provider worker {} is not a file",
                    spec.executable.display()
                ),
            },
            Err(err) => AdapterAvailability::Unavailable {
                reason: format!(
                    "the provider worker {} cannot be found: {err}",
                    spec.executable.display()
                ),
            },
        })
    }

    fn executable(&self) -> Option<Result<String, String>> {
        if self.probe_via_worker {
            return Some(match self.run_worker_probe() {
                Ok(result) => match (result.executable, result.executable_error) {
                    (Some(path), _) => Ok(path),
                    (None, Some(err)) => Err(err),
                    (None, None) => Err(result
                        .reason
                        .unwrap_or_else(|| format!("provider {:?} is unavailable", self.vendor))),
                },
                Err(reason) => Err(reason),
            });
        }
        match self.resolved_spec() {
            Ok(spec) => Some(Ok(spec.executable.display().to_string())),
            Err(err) => Some(Err(err)),
        }
    }

    fn models(&self) -> Vec<MachineModel> {
        let Some(catalog) = &self.models else {
            return Vec::new();
        };
        let Some(Ok(executable)) = self.executable() else {
            return Vec::new();
        };
        catalog.get(self.vendor, &executable)
    }

    fn harvest(&self) -> Option<MachineModelHarvest> {
        let catalog = self.models.as_ref()?;
        catalog.harvest_of(self.vendor)
    }

    async fn refresh_models(&self) -> ModelHarvestOutcome {
        if !self.probe_via_worker {
            return ModelHarvestOutcome::Unsupported;
        }
        let Ok(spec) = self.resolved_spec() else {
            return ModelHarvestOutcome::VendorError;
        };
        let (sink, _events) = channel();
        let session_id = format!(
            "{}-refresh-{}",
            self.id,
            self.next_session.fetch_add(1, Ordering::SeqCst)
        );
        let Ok(process) =
            WorkerProcess::spawn(&spec, None, &BTreeMap::new(), None, &session_id, sink).await
        else {
            return ModelHarvestOutcome::VendorError;
        };
        let params = self.probe_params();
        let outcome = match process
            .request_with_timeout::<_, RefreshModelsResult>(
                method::REFRESH_MODELS,
                &params,
                REFRESH_MODELS_TIMEOUT,
            )
            .await
        {
            Ok(result) => {
                if let (Some(catalog), Some(executable)) = (&self.models, result.executable) {
                    record_models_into_catalog(
                        catalog,
                        self.vendor,
                        &executable,
                        result.models,
                        result.harvest,
                    );
                } else if let (Some(catalog), Some(harvest_val)) = (&self.models, result.harvest) {
                    if let Ok(h) = serde_json::from_value::<MachineModelHarvest>(harvest_val) {
                        catalog.record_outcome(self.vendor, h.outcome, h.detail);
                    }
                }
                serde_json::from_value(result.outcome).unwrap_or(ModelHarvestOutcome::VendorError)
            }
            Err(_) => ModelHarvestOutcome::VendorError,
        };
        process.kill();
        outcome
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let spec = self.resolved_spec().map_err(AdapterError::Unavailable)?;
        let parsed_resume = match opts.arg_str("resume") {
            None => None,
            Some(raw) => match ResumeHandle::decode(raw) {
                Some(handle) => Some(handle),
                None if self.raw_resume_passthrough => None,
                None => {
                    return Err(AdapterError::BadRequest(format!(
                        "{raw:?} is not a provider worker resume handle (expected <format>:<token>)"
                    )));
                }
            },
        };
        let wreck = parsed_resume.as_ref().and_then(|handle| {
            self.wrecks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&handle.encode())
                .cloned()
        });
        let session_id = format!(
            "{}-{}-{}",
            self.id,
            std::process::id(),
            self.next_session.fetch_add(1, Ordering::SeqCst)
        );
        let (sink, events) = channel();
        // For `TrustedProvider`, keep the worker's inherited OS env equal to the daemon's ambient
        // env and forward `opts.env` in `StartParams.env` instead. That preserves the exact
        // distinction between ambient env (which `isolated_provider_account` strips via
        // `without_auth`) and per-session overrides (which drivers re-apply, pass to `forward_env`
        // for OS sandboxing, and send in Claude's host start frame).
        let empty_env = BTreeMap::new();
        let spawn_env = match spec.env_policy {
            WorkerEnvPolicy::TrustedProvider => &empty_env,
            WorkerEnvPolicy::Isolated => &opts.env,
        };
        let process = WorkerProcess::spawn(
            &spec,
            wreck.as_ref().map(|w| &w.pin),
            spawn_env,
            Some(opts.cwd.as_str()),
            &session_id,
            sink.clone(),
        )
        .await
        .map_err(Self::adapter_error)?;

        // Decide whether to invoke `session/resume` or pass raw `args.resume` to `session/start`.
        let use_resume_rpc = match &parsed_resume {
            Some(handle) => {
                if process.handshake().resume_formats.contains(&handle.format) {
                    true
                } else if self.raw_resume_passthrough {
                    false
                } else {
                    let _ = process.stop().await;
                    return Err(AdapterError::Other(format!(
                        "this provider worker ({} {}) cannot resume a session in format {:?}; it \
                         reads {:?}. Install a worker that supports that format",
                        process.handshake().worker.name,
                        process.handshake().worker.version,
                        handle.format,
                        process.handshake().resume_formats
                    )));
                }
            }
            None => false,
        };

        let (vendor_exit_tx, vendor_exit_rx) =
            tokio::sync::watch::channel::<Option<Result<(), String>>>(None);
        let session = Arc::new(WorkerSession {
            process: process.clone(),
            session_id: session_id.clone(),
            vendor: self.vendor,
            turn: Arc::new(StdMutex::new(None)),
            next_turn: AtomicU64::new(1),
            strict_turn_gate: self.strict_turn_gate,
            // Set before the resume request when recovering, so a worker that dies right after
            // answering still leaves a pinned record of this handle behind.
            resume_handle: StdMutex::new(if use_resume_rpc {
                parsed_resume.clone()
            } else {
                None
            }),
            vendor_session_id: StdMutex::new(None),
            session_scoped_requests: StdMutex::new(None),
            vendor_commands: StdMutex::new(Vec::new()),
            vendor_commands_rev: AtomicU64::new(0),
            vendor_exit_tx,
            vendor_exit_rx,
            models: self.models.clone(),
        });
        session.install_hooks(Arc::clone(&self.wrecks));

        let params = self.start_params(&opts, &session_id, use_resume_rpc);
        // A start that fails after the handshake must not leave the worker running: its pipe
        // readers hold the process, so dropping our handles alone would not end it.
        let refuse = |err: AdapterError| {
            session.process.kill();
            err
        };
        let handle = if use_resume_rpc {
            let handle = parsed_resume.expect("checked above");
            let in_flight = wreck.as_ref().and_then(|w| w.turn_in_flight.clone());
            let resumed: ResumeResult = process
                .request(
                    method::RESUME,
                    &ResumeParams {
                        start: params,
                        resume: handle.clone(),
                        in_flight_turn: in_flight.clone(),
                    },
                )
                .await
                .map_err(|err| refuse(call_error("resume", err)))?;
            {
                let mut wrecks = self
                    .wrecks
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if process.failure().is_none() {
                    wrecks.remove(&handle.encode());
                }
            }
            sink.emit(
                EventKind::Status,
                json!({
                    "phase": "recovered",
                    "resumeFormat": handle.format,
                    "inFlightTurn": resumed.in_flight_turn.as_ref().map(|r| json!({
                        "turnId": r.turn_id,
                        "fate": r.fate,
                    })).or_else(|| in_flight.map(|turn| json!({
                        "turnId": turn,
                        "fate": p::TurnFate::Unknown,
                    }))),
                    "replayed": false,
                }),
            );
            resumed.resume_handle.or(Some(handle))
        } else {
            let started: StartResult = process
                .request(method::START, &params)
                .await
                .map_err(|err| refuse(call_error("start", err)))?;
            started.resume_handle
        };
        if handle.is_some() {
            *session
                .resume_handle
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = handle;
        }
        let handshake = process.handshake();
        if !self.raw_resume_passthrough {
            sink.emit(
                EventKind::Status,
                json!({
                    "phase": "init",
                    "providerWorker": {
                        "name": handshake.worker.name,
                        "version": handshake.worker.version,
                        "protocolVersion": p::PROTOCOL_VERSION,
                        "sha256": process.pin().sha256,
                    },
                }),
            );
        }
        Ok((Box::new(SessionHandle(session)), events))
    }
}

fn call_error(what: &str, err: CallError) -> AdapterError {
    match err {
        CallError::Rpc(rpc) => AdapterError::Other(format!(
            "the provider worker refused {what}: {}",
            rpc.message
        )),
        other => AdapterError::Other(format!("the provider worker could not {what}: {other}")),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TurnInFlight {
    turn_id: String,
    acknowledged: bool,
}

#[derive(Debug)]
struct WorkerSession {
    process: WorkerProcess,
    session_id: String,
    vendor: Vendor,
    turn: Arc<StdMutex<Option<TurnInFlight>>>,
    next_turn: AtomicU64,
    strict_turn_gate: bool,
    resume_handle: StdMutex<Option<ResumeHandle>>,
    vendor_session_id: StdMutex<Option<String>>,
    /// When `Some`, the exact pending permission request ids that support `scope: session` (ACP).
    session_scoped_requests: StdMutex<Option<HashSet<String>>>,
    vendor_commands: StdMutex<Vec<SlashCommand>>,
    vendor_commands_rev: AtomicU64,
    vendor_exit_tx: tokio::sync::watch::Sender<Option<Result<(), String>>>,
    vendor_exit_rx: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
    models: Option<Arc<ModelCatalog>>,
}

/// A session nobody can reach any more takes its worker with it. Without this the pipe readers,
/// which hold the process, would keep an abandoned worker alive indefinitely.
impl Drop for WorkerSession {
    fn drop(&mut self) {
        if self.process.failure().is_none() {
            self.process.kill();
        }
    }
}

impl WorkerSession {
    fn install_hooks(self: &Arc<Self>, wrecks: Arc<StdMutex<HashMap<String, Wreck>>>) {
        let turn = Arc::clone(&self.turn);
        self.process
            .observe(Box::new(move |event: &NormalizedEvent| {
                if event.kind == EventKind::Status
                    && event
                        .data
                        .get("phase")
                        .and_then(Value::as_str)
                        .is_some_and(|phase| p::SETTLED_PHASES.contains(&phase))
                {
                    *turn
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                }
            }));

        let weak_notif = Arc::downgrade(self);
        self.process
            .on_notification(Box::new(move |method_name: &str, params: Value| {
                let Some(session) = weak_notif.upgrade() else {
                    return;
                };
                match method_name {
                    method::STATE => {
                        let Ok(state) = serde_json::from_value::<SessionStateParams>(params) else {
                            return;
                        };
                        if state.session_id != session.session_id {
                            return;
                        }
                        if let Some(id) = state.vendor_session_id {
                            *session
                                .vendor_session_id
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(id);
                        }
                        if let Some(handle) = state.resume_handle {
                            *session
                                .resume_handle
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(handle);
                        }
                        if let Some(ids) = state.session_scoped_request_ids {
                            *session
                                .session_scoped_requests
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                                Some(ids.into_iter().collect());
                        }
                    }
                    method::COMMANDS => {
                        let Ok(update) = serde_json::from_value::<SessionCommandsParams>(params)
                        else {
                            return;
                        };
                        if update.session_id != session.session_id {
                            return;
                        }
                        let parsed: Vec<SlashCommand> = update
                            .commands
                            .into_iter()
                            .filter_map(|v| serde_json::from_value(v).ok())
                            .collect();
                        *session
                            .vendor_commands
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = parsed;
                        session.vendor_commands_rev.fetch_add(1, Ordering::Release);
                    }
                    method::MODELS => {
                        let Ok(update) = serde_json::from_value::<SessionModelsParams>(params)
                        else {
                            return;
                        };
                        if update.session_id != session.session_id {
                            return;
                        }
                        if let Some(catalog) = &session.models {
                            record_models_into_catalog(
                                catalog,
                                session.vendor,
                                &update.executable,
                                update.models,
                                update.harvest,
                            );
                        }
                    }
                    method::VENDOR_EXITED => {
                        let Ok(exited) =
                            serde_json::from_value::<SessionVendorExitedParams>(params)
                        else {
                            return;
                        };
                        if exited.session_id != session.session_id {
                            return;
                        }
                        let result = if exited.ok {
                            Ok(())
                        } else {
                            Err(exited.error.unwrap_or_else(|| {
                                "the vendor process exited with an error".into()
                            }))
                        };
                        let _ = session.vendor_exit_tx.send(Some(result));
                    }
                    _ => {}
                }
            }));

        let weak = Arc::downgrade(self);
        let pin = self.process.pin().clone();
        self.process.on_failure(Box::new(
            move |failure: &WorkerFailure, sink: &EventSink| {
                let Some(session) = weak.upgrade() else {
                    sink.emit(EventKind::Error, failure_data(failure, None, None, &[]));
                    return;
                };
                // Fail any pending `wait_for_exit` closed on worker death.
                let _ = session.vendor_exit_tx.send(Some(Err(format!(
                    "provider worker disconnected before confirming vendor exit ({})",
                    failure.cause.describe()
                ))));
                let in_flight = session
                    .turn
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone();
                let handle = session
                    .resume_handle
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone();
                if let Some(handle) = &handle {
                    let mut wrecks = wrecks
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let turn_in_flight =
                        in_flight.as_ref().map(|t| t.turn_id.clone()).or_else(|| {
                            wrecks
                                .get(&handle.encode())
                                .and_then(|w| w.turn_in_flight.clone())
                        });
                    wrecks.insert(
                        handle.encode(),
                        Wreck {
                            pin: pin.clone(),
                            turn_in_flight,
                        },
                    );
                }
                sink.emit(
                    EventKind::Error,
                    failure_data(
                        failure,
                        in_flight.as_ref(),
                        handle.as_ref(),
                        &session.process.handshake().resume_formats,
                    ),
                );
            },
        ));
    }

    /// The executable on disk is still this session's generation. Refuses — and fails the session
    /// — when it was replaced in place.
    async fn check_pin(&self) -> Result<(), AdapterError> {
        let path = &self.process.pin().path;
        match WorkerPin::compute_async(path).await {
            Ok(found) if found.sha256 == self.process.pin().sha256 => Ok(()),
            found => {
                let now = found
                    .map(|f| f.short().to_owned())
                    .unwrap_or_else(|err| format!("unreadable ({err})"));
                let why = format!(
                    "the provider worker at {} was replaced in place while this session ran \
                     (pinned sha256 {}, now {now}); a live binding keeps the generation it started \
                     with, so this session refuses further turns. Stop it and start a new session \
                     to use the new worker",
                    path.display(),
                    self.process.pin().short()
                );
                self.process.fail(FailureCause::Protocol(why.clone()));
                Err(AdapterError::Other(why))
            }
        }
    }

    fn ensure_live(&self) -> Result<(), AdapterError> {
        match self.process.failure() {
            Some(failure) => Err(AdapterError::Other(format!(
                "this provider worker session has failed ({}); recover it explicitly with its \
                 resume handle — it is never replayed",
                failure.cause.describe()
            ))),
            None => Ok(()),
        }
    }

    fn refuse_unsupported(&self, cap: &p::Capability, name: &str) -> Result<(), AdapterError> {
        match cap.refusal() {
            None => Ok(()),
            Some(reason) => Err(AdapterError::Other(format!(
                "{name} is not supported by this provider worker: {reason}"
            ))),
        }
    }

    fn caps(&self) -> &p::WorkerCapabilities {
        &self.process.handshake().capabilities
    }

    fn session_params(&self) -> SessionParams {
        SessionParams {
            session_id: self.session_id.clone(),
        }
    }

    async fn unit(&self, name: &str, params: &impl serde::Serialize) -> Result<(), AdapterError> {
        self.ensure_live()?;
        self.process
            .request::<_, Value>(name, params)
            .await
            .map(|_| ())
            .map_err(|err| call_error(name, err))
    }

    async fn send_turn<P: serde::Serialize>(
        &self,
        rpc_method: &str,
        build_params: impl FnOnce(String) -> P,
    ) -> Result<(), AdapterError> {
        self.ensure_live()?;
        self.check_pin().await?;
        let turn_id = format!(
            "{}/turn-{}",
            self.session_id,
            self.next_turn.fetch_add(1, Ordering::SeqCst)
        );
        {
            let mut turn = self
                .turn
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.strict_turn_gate {
                if let Some(current) = turn.as_ref() {
                    return Err(AdapterError::Other(format!(
                        "a turn ({}) is still in flight on this provider worker session",
                        current.turn_id
                    )));
                }
            }
            *turn = Some(TurnInFlight {
                turn_id: turn_id.clone(),
                acknowledged: false,
            });
        }
        let params = build_params(turn_id.clone());
        let answered: Result<SendAck, CallError> = self.process.request(rpc_method, &params).await;
        let mut turn = self
            .turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match answered {
            Ok(ack) if ack.turn_id == turn_id => {
                if let Some(current) = turn.as_mut().filter(|t| t.turn_id == turn_id) {
                    current.acknowledged = true;
                }
                Ok(())
            }
            Ok(ack) => {
                drop(turn);
                let why = format!(
                    "the worker acknowledged turn {} for a send of turn {turn_id}",
                    ack.turn_id
                );
                self.process.fail(FailureCause::Protocol(why.clone()));
                Err(AdapterError::Other(why))
            }
            Err(CallError::Rpc(err)) => {
                if turn.as_ref().is_some_and(|t| t.turn_id == turn_id) {
                    *turn = None;
                }
                Err(AdapterError::Other(format!(
                    "the provider worker refused the turn: {}",
                    err.message
                )))
            }
            Err(other) => Err(AdapterError::Other(format!(
                "the provider worker could not take the turn: {other}"
            ))),
        }
    }
}

/// The `data` of the `error` event a worker failure produces.
fn failure_data(
    failure: &WorkerFailure,
    in_flight: Option<&TurnInFlight>,
    handle: Option<&ResumeHandle>,
    resume_formats: &[String],
) -> Value {
    let turn_sentence = match in_flight {
        Some(TurnInFlight {
            acknowledged: true, ..
        }) => " A turn the worker had accepted did not finish; it will not be resent.",
        Some(TurnInFlight {
            acknowledged: false,
            ..
        }) => {
            " A turn was being sent and may or may not have reached the agent; it will not be resent."
        }
        None => "",
    };
    let recovery = match handle {
        Some(handle) if resume_formats.contains(&handle.format) => "resume",
        _ => "unavailable",
    };
    let recovery_sentence = if recovery == "resume" {
        " Recover it by resuming with its resume handle."
    } else {
        " This worker cannot resume it."
    };
    let mut message = format!(
        "The provider worker failed: {}.{turn_sentence}{recovery_sentence}",
        failure.cause.describe()
    );
    if let Some(last) = failure.stderr_tail.last() {
        message.push_str(&format!(" Last worker log line: {last}"));
    }
    json!({
        "message": message,
        WORKER_FAILURE_KEY: {
            "cause": failure.cause.tag(),
            "exitCode": match failure.cause { FailureCause::Exited { code } => json!(code), _ => Value::Null },
            "turnInFlight": in_flight.map(|t| json!({ "turnId": t.turn_id, "acknowledged": t.acknowledged })),
            "recovery": recovery,
            "resumeHandle": handle.map(ResumeHandle::encode),
            "replayed": false,
        },
    })
}

fn idle_settles(current: Option<&TurnInFlight>, interrupted: Option<&String>) -> bool {
    current.is_some_and(|turn| turn.acknowledged && Some(&turn.turn_id) == interrupted)
}

/// The boxed session handed to the daemon.
#[derive(Debug)]
struct SessionHandle(Arc<WorkerSession>);

#[async_trait]
impl AgentSession for SessionHandle {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        let session_id = s.session_id.clone();
        let text = text.to_owned();
        s.send_turn(method::SEND, move |turn_id| p::SendParams {
            session_id,
            turn_id,
            text,
        })
        .await
    }

    async fn send_pngs(&self, text: &str, images: &[&[u8]]) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().send_pngs, "sendPngs")?;
        let encoded: Vec<String> = images
            .iter()
            .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
            .collect();
        let session_id = s.session_id.clone();
        let text = text.to_owned();
        s.send_turn(method::SEND_PNGS, move |turn_id| p::SendPngsParams {
            session_id,
            turn_id,
            text,
            images: encoded,
        })
        .await
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().respond_permission, "respondPermission")?;
        s.unit(
            method::RESPOND_PERMISSION,
            &p::RespondPermissionParams {
                session_id: s.session_id.clone(),
                request_id: request_id.to_owned(),
                allow,
                scope: match scope {
                    ApprovalScope::Once => p::ApprovalScope::Once,
                    ApprovalScope::Session => p::ApprovalScope::Session,
                },
                by: by.map(|d| p::Decider {
                    user_id: d.user_id.clone(),
                    name: d.name.clone(),
                }),
            },
        )
        .await
    }

    async fn answer_question(
        &self,
        request_id: &str,
        answer: &QuestionAnswer<'_>,
    ) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().answer_question, "answerQuestion")?;
        s.unit(
            method::ANSWER_QUESTION,
            &p::AnswerQuestionParams {
                session_id: s.session_id.clone(),
                request_id: request_id.to_owned(),
                answered: answer.answered,
                answers: answer
                    .answers
                    .iter()
                    .map(|item| p::AnswerItem {
                        question_id: item.question_id.to_owned(),
                        option_ids: item.option_ids.iter().map(|o| (*o).to_owned()).collect(),
                        other: item.other.map(str::to_owned),
                    })
                    .collect(),
                notes: answer.notes.map(str::to_owned),
            },
        )
        .await
    }

    fn can_compact(&self) -> bool {
        self.0.caps().compact.supported
    }

    fn can_read_quota(&self) -> bool {
        self.0.caps().read_quota.supported
    }

    async fn compact(&self) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().compact, "compact")?;
        s.unit(method::COMPACT, &s.session_params()).await
    }

    async fn read_quota(&self) -> Result<ProviderQuota, AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().read_quota, "readQuota")?;
        s.ensure_live()?;
        s.process
            .request(method::READ_QUOTA, &s.session_params())
            .await
            .map_err(|err| call_error("readQuota", err))
    }

    async fn refresh_mcp(&self) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().refresh_mcp, "refreshMcp")?;
        s.unit(method::REFRESH_MCP, &s.session_params()).await
    }

    fn supports(&self, capability: SessionCapability<'_>) -> bool {
        match capability {
            SessionCapability::SessionScopedApprovals { request_id } => {
                let per_request = self
                    .0
                    .session_scoped_requests
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(ids) = per_request.as_ref() {
                    return ids.contains(request_id);
                }
                self.session_scoped_approvals()
            }
            SessionCapability::Terminal => self.pty().is_some(),
        }
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        let s = &self.0;
        if s.process.failure().is_some() {
            return Ok(());
        }
        s.process
            .stop()
            .await
            .map_err(|err| call_error("stop", err))
    }

    async fn wait_for_exit(&self) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().wait_for_exit, "waitForExit")?;
        let mut rx = s.vendor_exit_rx.clone();
        loop {
            if let Some(result) = rx.borrow_and_update().clone() {
                return result.map_err(AdapterError::Other);
            }
            if rx.changed().await.is_err() {
                return Err(AdapterError::Other(
                    "provider worker channel closed without confirming vendor exit".into(),
                ));
            }
        }
    }

    fn session_scoped_approvals(&self) -> bool {
        self.0.caps().session_scoped_approvals
    }

    async fn set_model(&self, model: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().set_model, "setModel")?;
        s.unit(
            method::SET_MODEL,
            &p::SetModelParams {
                session_id: s.session_id.clone(),
                model: model.to_owned(),
            },
        )
        .await
    }

    async fn set_permission_mode(&self, mode: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().set_permission_mode, "setPermissionMode")?;
        s.unit(
            method::SET_PERMISSION_MODE,
            &p::SetPermissionModeParams {
                session_id: s.session_id.clone(),
                mode: mode.to_owned(),
            },
        )
        .await
    }

    async fn set_approvals_bypassed(&self, bypassed: bool) -> Result<(), AdapterError> {
        let s = &self.0;
        if !s.caps().set_approvals_bypassed.supported {
            return Ok(());
        }
        s.unit(
            method::SET_APPROVALS_BYPASSED,
            &p::SetApprovalsBypassedParams {
                session_id: s.session_id.clone(),
                bypassed,
            },
        )
        .await
    }

    async fn set_effort(&self, effort: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().set_effort, "setEffort")?;
        s.unit(
            method::SET_EFFORT,
            &p::SetEffortParams {
                session_id: s.session_id.clone(),
                effort: effort.to_owned(),
            },
        )
        .await
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().interrupt, "interrupt")?;
        s.ensure_live()?;
        let interrupted = s
            .turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map(|turn| turn.turn_id.clone());
        let result: p::InterruptResult = s
            .process
            .request(method::INTERRUPT, &s.session_params())
            .await
            .map_err(|err| call_error("interrupt", err))?;
        Ok(match result.outcome {
            p::InterruptOutcome::Confirmed => InterruptOutcome::Confirmed,
            p::InterruptOutcome::AlreadyIdle => {
                let mut turn = s
                    .turn
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if idle_settles(turn.as_ref(), interrupted.as_ref()) {
                    *turn = None;
                }
                InterruptOutcome::AlreadyIdle
            }
        })
    }

    fn can_steer(&self) -> bool {
        self.0.caps().steer.supported
    }

    async fn steer(&self, steer_id: &str, text: &str) -> Result<SteerOutcome, AdapterError> {
        let s = &self.0;
        if !s.caps().steer.supported {
            return Ok(SteerOutcome::NoTurn);
        }
        s.ensure_live()?;
        let result: p::SteerResult = s
            .process
            .request(
                method::STEER,
                &p::SteerParams {
                    session_id: s.session_id.clone(),
                    steer_id: steer_id.to_owned(),
                    text: text.to_owned(),
                },
            )
            .await
            .map_err(|err| call_error("steer", err))?;
        Ok(match result.outcome {
            p::SteerOutcome::Delivered => SteerOutcome::Delivered,
            p::SteerOutcome::Pending => SteerOutcome::Pending,
            p::SteerOutcome::NoTurn => SteerOutcome::NoTurn,
        })
    }

    async fn unsteer(&self, steer_id: &str) -> Result<bool, AdapterError> {
        let s = &self.0;
        if !s.caps().unsteer.supported {
            return Ok(false);
        }
        s.ensure_live()?;
        let result: p::UnsteerResult = s
            .process
            .request(
                method::UNSTEER,
                &p::UnsteerParams {
                    session_id: s.session_id.clone(),
                    steer_id: steer_id.to_owned(),
                },
            )
            .await
            .map_err(|err| call_error("unsteer", err))?;
        Ok(result.withdrawn)
    }

    async fn stop_all_subagents(&self) -> Result<usize, AdapterError> {
        let s = &self.0;
        if !s.caps().stop_all_subagents.supported {
            return Ok(0);
        }
        s.ensure_live()?;
        let result: p::StopAllSubagentsResult = s
            .process
            .request(method::STOP_ALL_SUBAGENTS, &s.session_params())
            .await
            .map_err(|err| call_error("stopAllSubagents", err))?;
        Ok(result.stopped)
    }

    async fn stop_subagent(&self, agent_id: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().stop_subagent, "stopSubagent")?;
        s.unit(
            method::STOP_SUBAGENT,
            &p::StopSubagentParams {
                session_id: s.session_id.clone(),
                agent_id: agent_id.to_owned(),
            },
        )
        .await
    }

    async fn background_subagent(&self, tool_call_id: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().background_subagent, "backgroundSubagent")?;
        s.unit(
            method::BACKGROUND_SUBAGENT,
            &p::BackgroundSubagentParams {
                session_id: s.session_id.clone(),
                tool_call_id: tool_call_id.to_owned(),
            },
        )
        .await
    }

    async fn send_subagent_input(&self, agent_id: &str, text: &str) -> Result<(), AdapterError> {
        let s = &self.0;
        s.refuse_unsupported(&s.caps().send_subagent_input, "sendSubagentInput")?;
        s.unit(
            method::SEND_SUBAGENT_INPUT,
            &p::SendSubagentInputParams {
                session_id: s.session_id.clone(),
                agent_id: agent_id.to_owned(),
                text: text.to_owned(),
            },
        )
        .await
    }

    fn vendor_session_id(&self) -> Option<String> {
        if let Some(id) = self
            .0
            .vendor_session_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        {
            return Some(id);
        }
        self.0
            .resume_handle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map(ResumeHandle::encode)
    }

    fn vendor_commands_snapshot(&self) -> (Vec<SlashCommand>, u64) {
        let commands = self
            .0
            .vendor_commands
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let rev = self.0.vendor_commands_rev.load(Ordering::Acquire);
        (commands, rev)
    }

    fn vendor_commands_revision(&self) -> u64 {
        self.0.vendor_commands_rev.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(id: &str, acknowledged: bool) -> TurnInFlight {
        TurnInFlight {
            turn_id: id.to_owned(),
            acknowledged,
        }
    }

    #[test]
    fn idle_settles_only_the_acknowledged_turn_the_interrupt_was_about() {
        let about = "s/turn-1".to_owned();
        assert!(idle_settles(Some(&turn("s/turn-1", true)), Some(&about)));
        assert!(!idle_settles(Some(&turn("s/turn-1", false)), Some(&about)));
        assert!(!idle_settles(Some(&turn("s/turn-2", true)), Some(&about)));
        assert!(!idle_settles(Some(&turn("s/turn-1", true)), None));
        assert!(!idle_settles(None, Some(&about)));
    }
}
