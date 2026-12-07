//! One supervised worker process: spawn, pin, handshake, requests under deadlines, and the single
//! reader that turns stdout into the session's ordered event stream.
//!
//! # Failure is terminal and never a completion
//!
//! Anything that leaves the worker's state unknown — stdout closing without a requested stop, a
//! frame over the ceiling, a malformed or out-of-order message, a request that misses its deadline
//! — **fails** the connection exactly once. Failing answers every outstanding request with an
//! error, kills the child, and hands the failure to the session's `on_failure` hook, which is
//! what turns it into an `error` event that names the turn in flight. The event stream then
//! closes. Nothing in this module retries anything.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use cadre_adapter::queue::EventSink;
use cadre_adapter::types::NormalizedEvent;
use cadre_protocol::generated::EventKind;
use cadre_provider_ipc::frame::{read_frame, write_frame, FrameError, DEFAULT_MAX_FRAME_BYTES};
use cadre_provider_ipc::protocol::{
    code, method, EventParams, InitializeParams, InitializeResult, Peer, PROTOCOL_VERSION,
};
use cadre_provider_ipc::rpc::{Message, RpcError};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _};
use tokio::process::{Child, ChildStdin};
use tokio::sync::oneshot;

use crate::pin::WorkerPin;

/// The `data` key on the `error` event a worker failure produces. Only the supervisor writes it: a
/// worker's own events have it stripped, so a worker cannot forge its own failure.
pub const WORKER_FAILURE_KEY: &str = "workerFailure";

/// The sentence of a supervisor-produced worker failure, when `event` is one.
///
/// What `cadred`'s bridge turns into a stream **error**, so the daemon finishes the session as
/// `error` rather than `ended`: a worker that died is never a session that completed. Only the
/// supervisor can produce a match — [`WORKER_FAILURE_KEY`] is stripped from a worker's own events.
#[must_use]
pub fn worker_failure_message(event: &NormalizedEvent) -> Option<String> {
    if event.kind != EventKind::Error || event.data.get(WORKER_FAILURE_KEY).is_none() {
        return None;
    }
    Some(
        event
            .data
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("the provider worker failed")
            .to_owned(),
    )
}

/// How many stderr lines are remembered for a failure message.
const STDERR_TAIL_LINES: usize = 8;
/// The longest stderr line kept; longer ones are truncated, not buffered whole.
const STDERR_LINE_LIMIT: usize = 4 * 1024;

/// Deadlines and ceilings.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// From spawn to a valid `initialize` result.
    pub handshake_timeout: Duration,
    /// For every other request: write, then response.
    pub request_timeout: Duration,
    /// After `session/stop` answers, how long the child may take to exit before it is killed.
    pub exit_grace: Duration,
    /// The largest frame read or written.
    pub max_frame_bytes: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            handshake_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            exit_grace: Duration::from_secs(5),
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
        }
    }
}

/// Environment and launch policy for a worker process.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WorkerEnvPolicy {
    /// Strict third-party isolation: clears inherited daemon env to an allowlist and runs under
    /// `cadre_process::sandbox`.
    #[default]
    Isolated,
    /// First-party bundled/installed provider plugins (`cadre.claude`, `cadre.codex`,
    /// `cadre.gemini`): inherits the daemon environment cleanly (with per-session `env` overlaid)
    /// so vendor CLIs see user PATH, proxies, and auth configuration just as in-process drivers do.
    TrustedProvider,
}

/// How to launch a worker.
#[derive(Clone, Debug)]
pub struct WorkerSpec {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub limits: Limits,
    pub env_policy: WorkerEnvPolicy,
}

impl WorkerSpec {
    #[must_use]
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            args: Vec::new(),
            limits: Limits::default(),
            env_policy: WorkerEnvPolicy::Isolated,
        }
    }

    #[must_use]
    pub fn trusted(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            args: Vec::new(),
            limits: Limits::default(),
            env_policy: WorkerEnvPolicy::TrustedProvider,
        }
    }
}

/// What the worker said in its handshake.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Handshake {
    pub worker: Peer,
    pub capabilities: cadre_provider_ipc::protocol::WorkerCapabilities,
    pub resume_formats: Vec<String>,
}

/// Why a connection failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FailureCause {
    /// stdout closed (the process exited or closed it) without a requested stop.
    Exited { code: Option<i32> },
    /// A frame over the ceiling.
    Oversize { len: u64, limit: u32 },
    /// A message this protocol does not allow.
    Protocol(String),
    /// A request that was not answered in time.
    Deadline { method: String },
    /// Writing to the worker's stdin failed.
    Io(String),
}

impl FailureCause {
    #[must_use]
    pub fn tag(&self) -> &'static str {
        match self {
            Self::Exited { .. } => "exited",
            Self::Oversize { .. } => "oversize",
            Self::Protocol(_) => "protocol",
            Self::Deadline { .. } => "deadline",
            Self::Io(_) => "io",
        }
    }

    #[must_use]
    pub fn describe(&self) -> String {
        match self {
            Self::Exited { code: Some(code) } => format!("the worker exited with status {code}"),
            Self::Exited { code: None } => "the worker exited (no status available)".into(),
            Self::Oversize { len, limit } => {
                format!("the worker sent a {len}-byte frame, over the {limit}-byte limit")
            }
            Self::Protocol(why) => format!("the worker broke the protocol: {why}"),
            Self::Deadline { method } => format!("the worker did not answer {method} in time"),
            Self::Io(why) => format!("the worker could not be written to: {why}"),
        }
    }
}

/// A connection failure, with the last few stderr lines for context.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerFailure {
    pub cause: FailureCause,
    pub stderr_tail: Vec<String>,
}

/// Why a request did not produce a result.
#[derive(Debug)]
pub enum CallError {
    /// The worker answered with an error. The connection is fine.
    Rpc(RpcError),
    /// The connection has failed (now or earlier).
    Failed(WorkerFailure),
    /// The connection was closed by a requested stop.
    Closed,
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rpc(err) => write!(f, "{err}"),
            Self::Failed(failure) => f.write_str(&failure.cause.describe()),
            Self::Closed => f.write_str("the provider worker session has been stopped"),
        }
    }
}

/// Why a worker could not be started.
#[derive(Debug)]
pub enum SpawnError {
    /// The executable could not be hashed or launched.
    Launch(String),
    /// The executable's hash is not the pinned one.
    PinMismatch {
        expected: WorkerPin,
        found: WorkerPin,
    },
    /// The worker answered `initialize` with another protocol version, or refused ours.
    ProtocolVersion(String),
    /// The handshake failed for any other reason.
    Handshake(String),
}

impl std::fmt::Display for SpawnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Launch(why) | Self::ProtocolVersion(why) | Self::Handshake(why) => {
                f.write_str(why)
            }
            Self::PinMismatch { expected, found } => write!(
                f,
                "the provider worker at {} was replaced in place: this binding is pinned to \
                 sha256 {} but the file is now {}. A binding keeps the worker generation it \
                 started with; start a new session to use the new one",
                expected.path.display(),
                expected.short(),
                found.short()
            ),
        }
    }
}

/// Hook a session installs to hear about a failure, called exactly once, from whichever task
/// noticed it first, **before** the event stream closes.
pub type FailureHook = Box<dyn FnOnce(&WorkerFailure, &EventSink) + Send>;

/// Hook a session installs to observe each event before it is queued (for turn tracking).
pub type EventObserver = Box<dyn Fn(&NormalizedEvent) + Send + Sync>;

/// Hook a session installs to receive additive non-event notifications (`session/state`,
/// `session/commands`, `session/models`, `session/vendorExited`).
pub type NotificationObserver = Box<dyn Fn(&str, Value) + Send + Sync>;

struct Shared {
    session_id: String,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    /// One request at a time, in order — the SDK handles them that way too.
    call_lock: tokio::sync::Mutex<()>,
    pending: StdMutex<HashMap<u64, oneshot::Sender<Result<Value, CallError>>>>,
    next_id: AtomicU64,
    failure: StdMutex<Option<WorkerFailure>>,
    /// Set by a requested stop, so the EOF that follows is not a failure.
    stopping: AtomicBool,
    /// Set when the worker emits `session/ended`, so its stream closed cleanly.
    session_ended: AtomicBool,
    child: StdMutex<Option<Child>>,
    sink: EventSink,
    on_failure: StdMutex<Option<FailureHook>>,
    observer: StdMutex<Option<EventObserver>>,
    on_notification: StdMutex<Option<NotificationObserver>>,
    stderr_tail: StdMutex<VecDeque<String>>,
    limits: Limits,
}

impl Shared {
    fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .cloned()
            .collect()
    }

    fn current_failure(&self) -> Option<WorkerFailure> {
        self.failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Fail the connection, once. Later calls are no-ops.
    fn fail(&self, cause: FailureCause) {
        let failure = {
            let mut slot = self
                .failure
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if slot.is_some() {
                return;
            }
            let failure = WorkerFailure {
                cause,
                stderr_tail: self.stderr_tail(),
            };
            *slot = Some(failure.clone());
            failure
        };
        if let Some(child) = self
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_mut()
        {
            let _ = child.start_kill();
        }
        let waiters: Vec<_> = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
            .collect();
        for (_, waiter) in waiters {
            let _ = waiter.send(Err(CallError::Failed(failure.clone())));
        }
        let hook = self
            .on_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        // With no hook yet, the stream stays open: [`WorkerProcess::on_failure`] runs the hook it is
        // given and closes it then. Closing here would end the stream with no `error` event — which
        // the daemon would read as a session that simply finished.
        if let Some(hook) = hook {
            hook(&failure, &self.sink);
            self.sink.close();
        }
    }

    /// End after a requested stop: outstanding requests are told so, the stream closes.
    fn close_clean(&self) {
        let waiters: Vec<_> = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
            .collect();
        for (_, waiter) in waiters {
            let _ = waiter.send(Err(CallError::Closed));
        }
        self.sink.close();
    }
}

/// The variables a provider worker inherits from the daemon. Everything else is cleared before the
/// spec's own `env` is laid on top. Matched case-insensitively, because Windows names are.
const WORKER_ENV_NAMES: &[&str] = &[
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USER",
    "USERNAME",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "SYSTEMDRIVE",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
];

/// Whether a worker inherits the daemon's variable `name`.
fn worker_inherits(name: &str) -> bool {
    name.len() > 3
        && name
            .as_bytes()
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"LC_"))
        || WORKER_ENV_NAMES
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(name))
}

/// A running, handshaken worker.
#[derive(Clone)]
pub struct WorkerProcess {
    shared: Arc<Shared>,
    handshake: Handshake,
    pin: WorkerPin,
}

impl std::fmt::Debug for WorkerProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerProcess")
            .field("session_id", &self.shared.session_id)
            .field("worker", &self.handshake.worker)
            .field("pin", &self.pin)
            .finish_non_exhaustive()
    }
}

impl WorkerProcess {
    /// Hash the executable, refuse it if it is not `expected` (when given), spawn it, and run the
    /// handshake. The hash is taken again after the handshake, so a swap during spawn is refused
    /// rather than silently becoming this binding's generation.
    ///
    /// `env` is laid **over** the daemon's own environment.
    ///
    /// # Errors
    ///
    /// See [`SpawnError`].
    pub async fn spawn(
        spec: &WorkerSpec,
        expected: Option<&WorkerPin>,
        env: &BTreeMap<String, String>,
        cwd: Option<&str>,
        session_id: &str,
        sink: EventSink,
    ) -> Result<Self, SpawnError> {
        // **Resolved once, and the resolved path is what is hashed and launched.** A relative
        // `spec.executable` would otherwise be hashed against the daemon's own directory and
        // launched against the session's `cwd`, so the pinned file and the running file could be
        // two different programs. Absolute is unique, so the pin now names the bytes that run.
        let executable = if spec.executable.is_absolute() {
            spec.executable.clone()
        } else {
            match cwd.filter(|cwd| !cwd.is_empty()) {
                Some(cwd) => std::path::Path::new(cwd).join(&spec.executable),
                None => std::env::current_dir()
                    .map(|dir| dir.join(&spec.executable))
                    .unwrap_or_else(|_| spec.executable.clone()),
            }
        };
        let pin = WorkerPin::compute_async(&executable).await.map_err(|err| {
            SpawnError::Launch(format!(
                "the provider worker {} cannot be read: {err}",
                executable.display()
            ))
        })?;
        if let Some(expected) = expected {
            if expected.sha256 != pin.sha256 {
                return Err(SpawnError::PinMismatch {
                    expected: expected.clone(),
                    found: pin,
                });
            }
        }
        let mut command = match spec.env_policy {
            WorkerEnvPolicy::Isolated => {
                let mut policy = cadre_process::sandbox::Policy::for_cwd(
                    cwd.filter(|cwd| !cwd.is_empty()).map(std::path::Path::new),
                );
                policy.allow_managed_homes_from_env(
                    env.iter().map(|(k, v)| (k.as_str(), v.as_str())),
                );
                policy.forward_env = env.keys().cloned().collect();
                let mut cmd =
                    cadre_process::sandbox::tokio_command(&executable, policy).map_err(|err| {
                        SpawnError::Launch(format!(
                            "could not prepare the provider worker sandbox: {err}"
                        ))
                    })?;
                // **The daemon's environment, minus every inherited credential.** `env` was laid over the
                // whole environment, so starting CADRE from a shell that held an API key handed that key to
                // every configured worker. `env_clear` is what makes the list below an allowlist -- without
                // it every other variable (a key, a token) still reaches the worker.
                cmd.env_clear();
                for (key, value) in std::env::vars_os() {
                    if key.to_str().is_some_and(worker_inherits) {
                        cmd.env(key, value);
                    }
                }
                cmd
            }
            WorkerEnvPolicy::TrustedProvider => cadre_process::tokio_command(&executable),
        };
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW, as every long-lived child of a GUI-launched daemon.
            command.creation_flags(0x0800_0000);
        }
        command
            .args(&spec.args)
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = cwd.filter(|c| !c.is_empty()) {
            command.current_dir(cwd);
        }
        let mut child = command.spawn().map_err(|err| {
            SpawnError::Launch(format!(
                "the provider worker {} could not be started: {err}",
                spec.executable.display()
            ))
        })?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (Some(stdin), Some(stdout), Some(stderr)) = (stdin, stdout, stderr) else {
            let _ = child.start_kill();
            return Err(SpawnError::Launch(
                "the provider worker's stdio could not be captured".into(),
            ));
        };
        let worker_label = spec
            .executable
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "worker".into());
        let shared = Arc::new(Shared {
            session_id: session_id.to_owned(),
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            call_lock: tokio::sync::Mutex::new(()),
            pending: StdMutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            failure: StdMutex::new(None),
            stopping: AtomicBool::new(false),
            session_ended: AtomicBool::new(false),
            child: StdMutex::new(Some(child)),
            sink,
            on_failure: StdMutex::new(None),
            observer: StdMutex::new(None),
            on_notification: StdMutex::new(None),
            stderr_tail: StdMutex::new(VecDeque::new()),
            limits: spec.limits,
        });
        tokio::spawn(pump_stderr(Arc::clone(&shared), stderr, worker_label));
        tokio::spawn(pump_stdout(Arc::clone(&shared), stdout));

        let init = InitializeParams {
            protocol_version: PROTOCOL_VERSION,
            host: Peer {
                name: "cadred".into(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
        };
        let answered: Result<InitializeResult, CallError> = request_with(
            &shared,
            method::INITIALIZE,
            &init,
            spec.limits.handshake_timeout,
        )
        .await;
        let refuse = |shared: &Arc<Shared>| {
            shared.stopping.store(true, Ordering::SeqCst);
            if let Some(child) = shared
                .child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_mut()
            {
                let _ = child.start_kill();
            }
            shared.close_clean();
        };
        let result = match answered {
            Ok(result) => result,
            Err(CallError::Rpc(err)) if err.code == code::PROTOCOL_VERSION_UNSUPPORTED => {
                refuse(&shared);
                return Err(SpawnError::ProtocolVersion(format!(
                    "the provider worker refused protocol version {PROTOCOL_VERSION}: {}",
                    err.message
                )));
            }
            Err(err) => {
                refuse(&shared);
                return Err(SpawnError::Handshake(format!(
                    "the provider worker failed its handshake: {err}"
                )));
            }
        };
        if result.protocol_version != PROTOCOL_VERSION {
            refuse(&shared);
            return Err(SpawnError::ProtocolVersion(format!(
                "the provider worker {} {} speaks provider protocol version {}; this daemon \
                 speaks {PROTOCOL_VERSION}. Install a worker built for this CADRE",
                result.worker.name, result.worker.version, result.protocol_version
            )));
        }
        if let Some(name) = result.capabilities.unexplained_refusal() {
            refuse(&shared);
            return Err(SpawnError::Handshake(format!(
                "the provider worker declared {name} unsupported without a reason; every \
                 unsupported capability must say why"
            )));
        }
        if let Some(bad) = result
            .resume_formats
            .iter()
            .find(|f| !cadre_provider_ipc::protocol::is_valid_resume_format(f))
        {
            refuse(&shared);
            return Err(SpawnError::Handshake(format!(
                "the provider worker declared an invalid resume format {bad:?}"
            )));
        }
        // The **resolved** path, as the pre-spawn hash was: re-hashing the bare name here would
        // read a different file than the one that was launched whenever the name is relative.
        let after = WorkerPin::compute_async(&executable).await;
        if after.as_ref().map(|a| a.sha256 == pin.sha256).ok() != Some(true) {
            refuse(&shared);
            return match after {
                Ok(found) => Err(SpawnError::PinMismatch {
                    expected: pin,
                    found,
                }),
                Err(err) => Err(SpawnError::Launch(format!(
                    "the provider worker {} disappeared during its handshake: {err}",
                    executable.display()
                ))),
            };
        }
        Ok(Self {
            shared,
            handshake: Handshake {
                worker: result.worker,
                capabilities: result.capabilities,
                resume_formats: result.resume_formats,
            },
            pin,
        })
    }

    #[must_use]
    pub fn handshake(&self) -> &Handshake {
        &self.handshake
    }

    #[must_use]
    pub fn pin(&self) -> &WorkerPin {
        &self.pin
    }

    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.shared.session_id
    }

    /// The failure, once there is one.
    #[must_use]
    pub fn failure(&self) -> Option<WorkerFailure> {
        self.shared.current_failure()
    }

    /// Install the failure hook. If the connection already failed, it runs now. Either way the
    /// stream closes only **after** the hook has emitted, never before.
    pub fn on_failure(&self, hook: FailureHook) {
        if let Some(failure) = self.shared.current_failure() {
            hook(&failure, &self.shared.sink);
            self.shared.sink.close();
            return;
        }
        *self
            .shared
            .on_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(hook);
        // A failure that landed between the check and the store found no hook and left the stream
        // open for us. If the hook is still in its slot, nobody has run it yet.
        if let Some(failure) = self.shared.current_failure() {
            let hook = self
                .shared
                .on_failure
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(hook) = hook {
                hook(&failure, &self.shared.sink);
                self.shared.sink.close();
            }
        }
    }

    /// End the worker now, without the stop handshake: kill the child and close the stream. For a
    /// session that is being dropped or a start that was refused after the handshake — the pipe
    /// readers hold the process, so without this it would outlive every handle to it.
    pub fn kill(&self) {
        self.shared.stopping.store(true, Ordering::SeqCst);
        if let Some(child) = self
            .shared
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_mut()
        {
            let _ = child.start_kill();
        }
        self.shared.close_clean();
    }

    /// Install the event observer.
    pub fn observe(&self, observer: EventObserver) {
        *self
            .shared
            .observer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(observer);
    }

    /// Install the non-event notification observer (`session/state`, `session/commands`,
    /// `session/models`, `session/vendorExited`).
    pub fn on_notification(&self, observer: NotificationObserver) {
        *self
            .shared
            .on_notification
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(observer);
    }

    /// Fail the connection from outside (a session that found the executable replaced, say).
    pub fn fail(&self, cause: FailureCause) {
        self.shared.fail(cause);
    }

    /// One request under the configured deadline.
    ///
    /// # Errors
    ///
    /// See [`CallError`]. A missed deadline fails the connection.
    pub async fn request<P: Serialize, R: DeserializeOwned>(
        &self,
        name: &str,
        params: &P,
    ) -> Result<R, CallError> {
        request_with(
            &self.shared,
            name,
            params,
            self.shared.limits.request_timeout,
        )
        .await
    }

    /// One request with a custom deadline (e.g. `provider/refreshModels`).
    ///
    /// # Errors
    ///
    /// See [`CallError`]. A missed deadline fails the connection.
    pub async fn request_with_timeout<P: Serialize, R: DeserializeOwned>(
        &self,
        name: &str,
        params: &P,
        deadline: Duration,
    ) -> Result<R, CallError> {
        request_with(&self.shared, name, params, deadline).await
    }

    /// `session/stop`, then close stdin and let the worker exit; kill it after the grace period.
    /// The event stream closes cleanly — a requested stop is not a failure.
    ///
    /// # Errors
    ///
    /// The worker refused the stop. The process is ended either way.
    pub async fn stop(&self) -> Result<(), CallError> {
        if let Some(failure) = self.shared.current_failure() {
            return Err(CallError::Failed(failure));
        }
        let answered: Result<Value, CallError> = self
            .request(
                method::STOP,
                &cadre_provider_ipc::protocol::SessionParams {
                    session_id: self.shared.session_id.clone(),
                },
            )
            .await;
        self.shared.stopping.store(true, Ordering::SeqCst);
        // Closing stdin is the worker's signal to exit.
        self.shared.stdin.lock().await.take();
        let child = self
            .shared
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(mut child) = child {
            if tokio::time::timeout(self.shared.limits.exit_grace, child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
        }
        self.shared.close_clean();
        answered.map(|_| ())
    }
}

async fn request_with<P: Serialize, R: DeserializeOwned>(
    shared: &Arc<Shared>,
    name: &str,
    params: &P,
    deadline: Duration,
) -> Result<R, CallError> {
    let params = serde_json::to_value(params)
        .map_err(|err| CallError::Rpc(RpcError::internal(err.to_string())))?;
    /*
      **On its own task**, so a caller that drops this future cannot cancel the exchange half-way:
      a write abandoned mid-frame would corrupt the next request, a pending entry would leak, and
      the deadline that should fail an unanswered worker would be dropped with the future.
    */
    let task = tokio::spawn(exchange(
        Arc::clone(shared),
        name.to_owned(),
        params,
        deadline,
    ));
    let value = task.await.unwrap_or(Err(CallError::Closed))?;
    serde_json::from_value(value).map_err(|err| {
        let why = format!("the worker's answer to {name} was malformed: {err}");
        shared.fail(FailureCause::Protocol(why.clone()));
        CallError::Failed(shared.current_failure().unwrap_or(WorkerFailure {
            cause: FailureCause::Protocol(why),
            stderr_tail: Vec::new(),
        }))
    })
}

async fn exchange(
    shared: Arc<Shared>,
    name: String,
    params: Value,
    deadline: Duration,
) -> Result<Value, CallError> {
    let _turn = shared.call_lock.lock().await;
    if let Some(failure) = shared.current_failure() {
        return Err(CallError::Failed(failure));
    }
    if shared.stopping.load(Ordering::SeqCst) {
        return Err(CallError::Closed);
    }
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    shared
        .pending
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(id, tx);
    let bytes = Message::Request {
        id,
        method: name.clone(),
        params,
    }
    .encode();
    let failed = |shared: &Shared, cause: FailureCause| {
        shared.fail(cause.clone());
        CallError::Failed(shared.current_failure().unwrap_or(WorkerFailure {
            cause,
            stderr_tail: Vec::new(),
        }))
    };
    let round_trip = async {
        {
            let mut stdin = shared.stdin.lock().await;
            let Some(stdin) = stdin.as_mut() else {
                return Err(CallError::Closed);
            };
            if let Err(err) = write_frame(stdin, &bytes, shared.limits.max_frame_bytes).await {
                return Err(match err {
                    FrameError::Oversize { len, limit } => {
                        CallError::Rpc(RpcError::invalid_params(format!(
                            "the request is {len} bytes, over the {limit}-byte frame limit"
                        )))
                    }
                    other => failed(&shared, FailureCause::Io(other.to_string())),
                });
            }
        }
        rx.await.unwrap_or(Err(CallError::Closed))
    };
    let outcome = match tokio::time::timeout(deadline, round_trip).await {
        Ok(outcome) => outcome,
        Err(_) => Err(failed(
            &shared,
            FailureCause::Deadline {
                method: name.clone(),
            },
        )),
    };
    shared
        .pending
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id);
    outcome
}

/// stderr is logs: forwarded to the daemon's stderr with a prefix, the last few lines kept for a
/// failure message. Never parsed, and never able to reach the protocol stream.
async fn pump_stderr(shared: Arc<Shared>, stderr: tokio::process::ChildStderr, label: String) {
    let mut reader = tokio::io::BufReader::new(stderr);
    let mut line = Vec::new();
    loop {
        line.clear();
        // Bounded: read at most the limit (+1 to notice truncation) of one line.
        let mut limited = (&mut reader).take(STDERR_LINE_LIMIT as u64 + 1);
        match limited.read_until(b'\n', &mut line).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let complete = line.last() == Some(&b'\n');
        if !complete && line.len() > STDERR_LINE_LIMIT {
            // Discard the rest of an over-long line without buffering it: a worker writing an
            // endless line must not grow this process's memory.
            loop {
                let buf = match reader.fill_buf().await {
                    Ok([]) | Err(_) => break,
                    Ok(buf) => buf,
                };
                match buf.iter().position(|b| *b == b'\n') {
                    Some(at) => {
                        reader.consume(at + 1);
                        break;
                    }
                    None => {
                        let len = buf.len();
                        reader.consume(len);
                    }
                }
            }
            line.truncate(STDERR_LINE_LIMIT);
        }
        let text = String::from_utf8_lossy(&line).trim_end().to_owned();
        eprintln!("cadre-provider[{label}]: {text}");
        let mut tail = shared
            .stderr_tail
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if tail.len() == STDERR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(text);
    }
}

/// The single reader of stdout. Queue order is wire order because this is the only producer of
/// worker events.
async fn pump_stdout(shared: Arc<Shared>, mut stdout: tokio::process::ChildStdout) {
    let mut expected_seq: u64 = 0;
    loop {
        let frame = match read_frame(&mut stdout, shared.limits.max_frame_bytes).await {
            Ok(Some(frame)) => frame,
            Ok(None) | Err(FrameError::Truncated) | Err(FrameError::Io(_)) => {
                if shared.stopping.load(Ordering::SeqCst)
                    || shared.session_ended.load(Ordering::SeqCst)
                {
                    shared.close_clean();
                } else {
                    let code = exit_code(&shared).await;
                    shared.fail(FailureCause::Exited { code });
                }
                return;
            }
            Err(FrameError::Oversize { len, limit }) => {
                shared.fail(FailureCause::Oversize { len, limit });
                return;
            }
        };
        let message = match Message::decode(&frame) {
            Ok(message) => message,
            Err(why) => {
                shared.fail(FailureCause::Protocol(why));
                return;
            }
        };
        match message {
            Message::Response { id, outcome } => {
                let waiter = shared
                    .pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&id);
                match waiter {
                    Some(waiter) => {
                        let _ = waiter.send(outcome.map_err(CallError::Rpc));
                    }
                    None => {
                        shared.fail(FailureCause::Protocol(format!(
                            "a response to request {id}, which is not outstanding"
                        )));
                        return;
                    }
                }
            }
            Message::Notification { method: m, params } if m == method::EVENT => {
                let event: EventParams = match serde_json::from_value(params) {
                    Ok(event) => event,
                    Err(err) => {
                        shared.fail(FailureCause::Protocol(format!(
                            "a malformed session/event: {err}"
                        )));
                        return;
                    }
                };
                if event.session_id != shared.session_id {
                    shared.fail(FailureCause::Protocol(format!(
                        "an event for session {}, not {}",
                        event.session_id, shared.session_id
                    )));
                    return;
                }
                if event.seq != expected_seq {
                    shared.fail(FailureCause::Protocol(format!(
                        "event seq {} where {expected_seq} was next",
                        event.seq
                    )));
                    return;
                }
                expected_seq += 1;
                let Some(normalized) = normalize(event.event) else {
                    continue;
                };
                if let Some(observer) = shared
                    .observer
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .as_ref()
                {
                    observer(&normalized);
                }
                shared.sink.push(normalized);
            }
            Message::Notification { method: m, params } if m == method::ENDED => {
                if params.get("sessionId").and_then(Value::as_str)
                    == Some(shared.session_id.as_str())
                {
                    shared.session_ended.store(true, Ordering::SeqCst);
                    shared.sink.close();
                }
            }
            Message::Notification { method: m, params }
                if matches!(
                    m.as_str(),
                    method::STATE | method::COMMANDS | method::MODELS | method::VENDOR_EXITED
                ) =>
            {
                if let Some(observer) = shared
                    .on_notification
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .as_ref()
                {
                    observer(&m, params);
                }
            }
            Message::Notification { method: m, .. } => {
                // An unknown notification is a newer worker's additive message: ignored, logged.
                eprintln!("cadre-provider: ignored an unknown notification {m}");
            }
            Message::Request { method: m, .. } => {
                shared.fail(FailureCause::Protocol(format!(
                    "the worker sent a request ({m}); this protocol version has none"
                )));
                return;
            }
        }
    }
}

/// A wire event as the daemon's event, or `None` for a kind this build does not know (logged and
/// dropped rather than failing the session — the worker may be newer). The supervisor-owned
/// [`WORKER_FAILURE_KEY`] is removed from the data so a worker cannot forge a failure report.
fn normalize(event: cadre_provider_ipc::protocol::WireEvent) -> Option<NormalizedEvent> {
    let kind: EventKind = match serde_json::from_value(Value::String(event.kind.clone())) {
        Ok(kind) => kind,
        Err(_) => {
            eprintln!(
                "cadre-provider: dropped an event of unknown kind {:?}",
                event.kind
            );
            return None;
        }
    };
    let mut data = event.data;
    if let Value::Object(map) = &mut data {
        map.remove(WORKER_FAILURE_KEY);
    }
    Some(NormalizedEvent::new(kind, data).at(event.occurred_at))
}

async fn exit_code(shared: &Shared) -> Option<i32> {
    let child = shared
        .child
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    let mut child = child?;
    match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
        Ok(Ok(status)) => status.code(),
        _ => {
            let _ = child.start_kill();
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_worker_cannot_forge_the_failure_marker_or_an_unknown_kind() {
        let forged = normalize(cadre_provider_ipc::protocol::WireEvent {
            kind: "error".into(),
            data: serde_json::json!({ "message": "x", WORKER_FAILURE_KEY: { "cause": "exited" } }),
            occurred_at: None,
        })
        .expect("known kind");
        assert_eq!(forged.data, serde_json::json!({ "message": "x" }));
        assert!(normalize(cadre_provider_ipc::protocol::WireEvent {
            kind: "from_the_future".into(),
            data: Value::Null,
            occurred_at: None,
        })
        .is_none());
    }
}
