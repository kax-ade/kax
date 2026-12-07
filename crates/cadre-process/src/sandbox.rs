//! The OS boundary for agent-originated children.
//!
//! Ordinary helper processes still use [`crate::command`]. Agent processes use
//! [`tokio_command`] or [`command`] from this module, which launches the bundled
//! Anthropic Sandbox Runtime around the requested executable. The runtime applies
//! filesystem, credential and network restrictions to the whole child process tree.
//!
//! The daemon sets `CADRE_SANDBOX=on` for product launches. `CADRE_SANDBOX=off`
//! is an explicit escape hatch for local diagnostics and test doubles; it is never
//! selected automatically when the daemon has opted in.

use std::ffi::OsStr;
use std::io;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use serde_json::json;

#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;
#[cfg(windows)]
pub use windows::{dispatch_helper, ProcessKiller};

pub const MODE_ENV: &str = "CADRE_SANDBOX";
pub const RUNTIME_ENV: &str = "CADRE_SANDBOX_RUNTIME";
pub const NODE_ENV: &str = "CADRE_SANDBOX_NODE";

/// Framed stdin tags for the Windows in-sandbox ConPTY bridge (`--cadre-sandbox-exec --pty`).
pub const PTY_FRAME_DATA: u8 = 0x00;
pub const PTY_FRAME_RESIZE: u8 = 0x01;
pub const PTY_FRAME_EOF: u8 = 0x02;

/// Encode raw terminal input bytes into one or more framed PTY data packets.
pub fn encode_pty_data(data: &[u8], out: &mut Vec<u8>) {
    const CHUNK_SIZE: usize = 65_536;
    if data.is_empty() {
        return;
    }
    for chunk in data.chunks(CHUNK_SIZE) {
        out.push(PTY_FRAME_DATA);
        let len = u32::try_from(chunk.len()).expect("chunk size fits in u32");
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(chunk);
    }
}

/// Encode a live ConPTY resize frame (`cols`, `rows` in little-endian).
#[must_use]
pub fn encode_pty_resize(cols: u16, rows: u16) -> [u8; 5] {
    let c = cols.to_le_bytes();
    let r = rows.to_le_bytes();
    [PTY_FRAME_RESIZE, c[0], c[1], r[0], r[1]]
}

/// Encode an end-of-broker-input frame. On Windows ConPTY, this stops the executor's input frame
/// reader without prematurely closing ConPTY's input pipe (which would cause `conhost.exe` to
/// synthesize `STATUS_CONTROL_C_EXIT` before the child finishes).
#[must_use]
pub const fn encode_pty_eof() -> [u8; 1] {
    [PTY_FRAME_EOF]
}

pub type NodeResolver = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

static NODE_RESOLVER: OnceLock<RwLock<Option<NodeResolver>>> = OnceLock::new();

/// The command line that starts one sandboxed child. Keeping this as argv rather than a shell
/// string matters on Windows, where the runtime deliberately requires `shell: false`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandParts {
    pub program: PathBuf,
    pub args: Vec<std::ffi::OsString>,
}

static SETTINGS_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static SCRATCH_SEQUENCE: AtomicU64 = AtomicU64::new(0);
const SCRATCH_RETENTION: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Policy {
    pub cwd: Option<PathBuf>,
    pub allow_write: Vec<PathBuf>,
    pub allow_read: Vec<PathBuf>,
    pub deny_read: Vec<PathBuf>,
    pub deny_write: Vec<PathBuf>,
    pub allowed_domains: Vec<String>,
    pub forward_env: Vec<String>,
    scratch_dir: Option<PathBuf>,
}

impl Policy {
    #[must_use]
    pub fn for_cwd(cwd: Option<&Path>) -> Self {
        let state_dirs = state_dirs();
        let cwd = cwd.map(security_path);
        let scratch_dir = sandbox_scratch_dir();
        let cwd_in_worktree = cwd_in_worktree(cwd.as_deref(), &state_dirs);
        let mut deny_read = credential_paths();
        deny_read.extend(state_dirs.iter().cloned());
        let mut deny_write = credential_paths();
        // A worktree under the state directory is itself a valid write root. The allowWrite root
        // is narrower than the state directory, so it does not need the parent denyWrite stamp.
        if !cwd_in_worktree {
            deny_write.extend(state_dirs.iter().cloned());
        }
        let mut allow_read = Vec::new();
        if let Some(cwd) = cwd.as_deref().filter(|_| cwd_in_worktree) {
            allow_read.push(cwd.to_path_buf());
        }
        let allow_write = cwd
            .as_deref()
            .filter(|path| writable_root(path))
            .map(Path::to_path_buf)
            .into_iter()
            .collect();
        let mut policy = Self {
            cwd,
            allow_write,
            allow_read,
            deny_read,
            deny_write,
            allowed_domains: configured_domains(),
            forward_env: Vec::new(),
            scratch_dir: Some(scratch_dir.clone()),
        };
        if !policy
            .allow_write
            .iter()
            .any(|path| path_equal(path, &scratch_dir))
        {
            policy.allow_write.push(scratch_dir);
        }
        policy
    }

    /// Grant read and write access to a single validated CADRE-managed native provider account
    /// home (`<state_dir>/provider-accounts/{claude|codex}/<uuid>`) while keeping the rest of
    /// `<state_dir>` (daemon lock, config, account index, pins, quota, and sibling accounts)
    /// denied. Returns `true` only when `home` passed strict custody validation and was granted.
    pub fn allow_managed_provider_home(&mut self, home: &Path) -> bool {
        let state_dirs = state_dirs();
        self.allow_managed_provider_home_in(home, &state_dirs)
    }

    /// Inspect `CLAUDE_CONFIG_DIR` and `CODEX_HOME` in `env` and grant any validated CADRE-managed
    /// native provider account home found there. Ambient homes outside `<state_dir>/provider-accounts`
    /// are left untouched.
    pub fn allow_managed_homes_from_env<'a, I>(&mut self, env: I) -> bool
    where
        I: IntoIterator<Item = (&'a str, &'a str)>,
    {
        let mut granted = false;
        for (key, value) in env {
            if value.is_empty() {
                continue;
            }
            if (key.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR")
                || key.eq_ignore_ascii_case("CODEX_HOME"))
                && self.allow_managed_provider_home(Path::new(value))
            {
                granted = true;
            }
        }
        granted
    }

    fn allow_managed_provider_home_in(&mut self, home: &Path, state_dirs: &[PathBuf]) -> bool {
        let Some((state_dir, accounts_root, canonical)) =
            validated_managed_provider_home(home, state_dirs)
        else {
            return false;
        };
        if !self.allow_read.iter().any(|p| path_equal(p, &canonical)) {
            self.allow_read.push(canonical.clone());
        }
        if !self.allow_write.iter().any(|p| path_equal(p, &canonical)) {
            self.allow_write.push(canonical);
        }
        // In the sandbox runtime, `denyWrite` overrides `allowWrite`, while writes outside
        // `allowWrite` are already default-deny. Drop the parent `state_dir` stamp from
        // `deny_write` (just like `cwd_in_worktree`), keep `state_dir` in `deny_read`, and pin
        // custody metadata files/trees in `deny_write` as defense-in-depth.
        self.deny_write.retain(|p| !path_equal(p, &state_dir));
        for protected in ["index.json", ".lock", "pins", "quota"] {
            let path = accounts_root.join(protected);
            if !self.deny_write.iter().any(|p| path_equal(p, &path)) {
                self.deny_write.push(path);
            }
        }
        true
    }

    fn settings(&self) -> serde_json::Value {
        json!({
            "cadre": {
                "forwardEnv": self.forward_env,
                "credentialHosts": std::env::var("CADRE_SANDBOX_CREDENTIAL_HOSTS").ok(),
            },
            "network": {
                "allowedDomains": self.allowed_domains,
                "deniedDomains": [],
            },
            "filesystem": {
                "denyRead": self.deny_read,
                "allowRead": self.allow_read,
                "allowWrite": self.allow_write,
                "denyWrite": self.deny_write
            }
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub enabled: bool,
    pub runtime: Option<PathBuf>,
    pub node: Option<PathBuf>,
    pub ready: bool,
    pub reason: Option<String>,
}

impl Status {
    #[must_use]
    pub fn as_json(&self) -> serde_json::Value {
        json!({
            "enabled": self.enabled,
            "runtime": self.runtime.as_ref().map(|p| p.to_string_lossy()),
            "node": self.node.as_ref().map(|p| p.to_string_lossy()),
            "ready": self.ready,
            "reason": self.reason,
            "windowsSetupRequired": cfg!(windows) && self.enabled && !self.ready
        })
    }
}

#[must_use]
pub fn enabled() -> bool {
    matches!(std::env::var(MODE_ENV).as_deref(), Ok("on" | "1" | "true"))
}

/// Supply the daemon's configured or managed Node runtime to the sandbox wrapper. The runtime is
/// itself a Node program, so using only the daemon's inherited PATH would break installations that
/// selected a Node executable in Settings or downloaded the managed runtime.
pub fn set_node_resolver(resolver: NodeResolver) {
    let slot = NODE_RESOLVER.get_or_init(|| RwLock::new(None));
    *slot
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(resolver);
}

fn runtime_paths() -> Result<(PathBuf, PathBuf), String> {
    let runtime = std::env::var_os(RUNTIME_ENV)
        .map(PathBuf::from)
        .or_else(discover_runtime)
        .ok_or_else(|| {
            format!(
                "CADRE's process sandbox is enabled, but the sandbox runtime was not found; set {RUNTIME_ENV} or reinstall the desktop app"
            )
        })?;
    if !runtime.is_file() {
        return Err(format!(
            "CADRE's process sandbox runtime is missing: {}",
            runtime.display()
        ));
    }
    let node = if let Some(node) = std::env::var_os(NODE_ENV) {
        PathBuf::from(node)
    } else if let Some(resolver) = NODE_RESOLVER
        .get()
        .and_then(|slot| slot.read().ok().and_then(|guard| guard.clone()))
    {
        resolver()?
    } else {
        PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" })
    };
    Ok((runtime, node))
}

fn discover_runtime() -> Option<PathBuf> {
    let relative = Path::new("packages")
        .join("claude-host")
        .join("node_modules")
        .join("@anthropic-ai")
        .join("sandbox-runtime")
        .join("dist")
        .join("cli.js");
    let from_manifest = option_env!("CARGO_MANIFEST_DIR").and_then(|dir| {
        Path::new(dir).ancestors().find_map(|ancestor| {
            let candidate = ancestor.join(&relative);
            candidate.is_file().then_some(candidate)
        })
    });
    from_manifest.or_else(|| {
        std::env::current_exe().ok().and_then(|exe| {
            exe.ancestors().find_map(|ancestor| {
                let candidate = ancestor.join(&relative);
                candidate.is_file().then_some(candidate)
            })
        })
    })
}

#[must_use]
pub fn status() -> Status {
    let enabled = enabled();
    if !enabled {
        return Status {
            enabled,
            runtime: None,
            node: None,
            ready: true,
            reason: Some("sandbox disabled by CADRE_SANDBOX".into()),
        };
    }
    match runtime_paths() {
        Ok((runtime, node)) => {
            let (ready, reason) = windows_readiness(&runtime, false);
            Status {
                enabled,
                runtime: Some(runtime),
                node: Some(node),
                ready,
                reason,
            }
        }
        Err(reason) => Status {
            enabled,
            runtime: None,
            node: None,
            ready: false,
            reason: Some(reason),
        },
    }
}

#[cfg(windows)]
static WFP_VERIFY_CACHE: OnceLock<std::sync::Mutex<Option<(PathBuf, std::time::Instant)>>> =
    OnceLock::new();

#[cfg(windows)]
fn clear_wfp_verify_cache() {
    if let Some(cache) = WFP_VERIFY_CACHE.get() {
        if let Ok(mut guard) = cache.lock() {
            *guard = None;
        }
    }
}

#[cfg(windows)]
fn windows_readiness(runtime: &Path, allow_cache: bool) -> (bool, Option<String>) {
    use std::os::windows::process::CommandExt as _;

    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let Some(package_root) = runtime.parent().and_then(Path::parent) else {
        return (
            false,
            Some("the bundled sandbox runtime has no package root".into()),
        );
    };
    let helper = package_root
        .join("vendor")
        .join("srt-win")
        .join(arch)
        .join("srt-win.exe");
    let mut command = crate::command(&helper);
    command.creation_flags(0x0800_0000);
    let output = match command.arg("status").output() {
        Ok(output) => output,
        Err(err) => {
            return (
                false,
                Some(format!(
                    "could not inspect the Windows sandbox setup: {err}"
                )),
            )
        }
    };
    if !output.status.success() {
        return (
            false,
            Some(String::from_utf8_lossy(&output.stderr).trim().to_string()),
        );
    }
    let value: serde_json::Value = match serde_json::from_slice(&output.stdout) {
        Ok(value) => value,
        Err(err) => {
            return (
                false,
                Some(format!("invalid Windows sandbox status: {err}")),
            )
        }
    };
    let user_ready = value["user"]["user"]["exists"].as_bool().unwrap_or(false)
        && value["user"]["cred_present"].as_bool().unwrap_or(false);
    let wfp = value["wfp"]["state"].as_str().unwrap_or("unknown");
    let wfp_verified =
        (user_ready && wfp == "cannot-read").then(|| verify_windows_wfp(&helper, allow_cache));
    sandbox_readiness(user_ready, wfp, wfp_verified)
}

#[cfg(windows)]
fn verify_windows_wfp(helper: &Path, allow_cache: bool) -> Result<bool, String> {
    use std::os::windows::process::CommandExt as _;
    use std::time::{Duration, Instant};

    const CACHE_TTL: Duration = Duration::from_secs(60);

    let key = security_path(helper);
    let cache = WFP_VERIFY_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if allow_cache {
        if let Ok(guard) = cache.lock() {
            if let Some((cached_path, verified_at)) = guard.as_ref() {
                if path_equal(cached_path, &key) && verified_at.elapsed() < CACHE_TTL {
                    return Ok(true);
                }
            }
        }
    }

    // Hold an ephemeral loopback listener outside srt-win's proxy port range (60080..=60089)
    // so an unblocked probe actually connects instead of failing with ECONNREFUSED.
    let mut listener = None;
    for _ in 0..8 {
        let candidate = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|err| format!("could not bind loopback WFP probe listener: {err}"))?;
        let port = candidate
            .local_addr()
            .map_err(|err| format!("could not read WFP probe port: {err}"))?
            .port();
        if !(60080..=60089).contains(&port) {
            listener = Some((candidate, port));
            break;
        }
    }
    let (_listener, port) = listener.ok_or_else(|| {
        "could not allocate a loopback probe port outside the sandbox proxy range".to_string()
    })?;

    let mut command = crate::command(helper);
    command.creation_flags(0x0800_0000);
    let output = command
        .args([
            "wfp",
            "verify",
            "--write-restricted-token",
            "--target",
            &format!("127.0.0.1:{port}"),
        ])
        .output()
        .map_err(|err| format!("could not verify Windows sandbox network filters: {err}"))?;

    let verified =
        parse_wfp_verify_output(output.status.success(), &output.stdout, &output.stderr)?;
    if verified {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((key, Instant::now()));
        }
    }
    Ok(verified)
}

#[cfg(any(windows, test))]
fn parse_wfp_verify_output(success: bool, stdout: &[u8], stderr: &[u8]) -> Result<bool, String> {
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(stdout) {
        let egress = value["egress_probe"].as_str();
        if success && egress == Some("blocked") {
            return Ok(true);
        }
        if matches!(egress, Some("connected" | "allowed" | "unblocked")) {
            return Ok(false);
        }
        if !success {
            let detail = value["error"]
                .as_str()
                .or(egress)
                .map(str::to_owned)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| String::from_utf8_lossy(stderr).trim().to_string());
            if detail.is_empty() {
                return Ok(false);
            }
            return Err(detail);
        }
        return Ok(false);
    }
    if !success {
        let detail = String::from_utf8_lossy(stderr).trim().to_string();
        if detail.is_empty() {
            return Ok(false);
        }
        return Err(detail);
    }
    Err("invalid Windows sandbox WFP verification output".into())
}

#[cfg(any(windows, test))]
fn sandbox_readiness(
    user_ready: bool,
    wfp_state: &str,
    wfp_verified: Option<Result<bool, String>>,
) -> (bool, Option<String>) {
    if user_ready && wfp_state == "cannot-read" {
        return match wfp_verified {
            Some(Ok(true)) => (true, None),
            Some(Ok(false)) => (
                false,
                Some(
                    "Windows sandbox network filters are not active; use `cadre sandbox setup` once"
                        .into(),
                ),
            ),
            Some(Err(detail)) => (
                false,
                Some(format!(
                    "Windows sandbox network filter verification failed ({detail}); use `cadre sandbox setup` once"
                )),
            ),
            None => (
                false,
                Some("Windows sandbox network filters could not be verified; use `cadre sandbox setup` once".into()),
            ),
        };
    }
    if sandbox_network_ready(user_ready, wfp_state) {
        return (true, None);
    }
    (
        false,
        Some("Windows sandbox setup is required; use `cadre sandbox setup` once".into()),
    )
}

#[cfg(any(windows, test))]
fn sandbox_network_ready(user_ready: bool, wfp_state: &str) -> bool {
    user_ready && wfp_state == "installed"
}

#[cfg(not(windows))]
fn windows_readiness(_runtime: &Path, _allow_cache: bool) -> (bool, Option<String>) {
    (true, None)
}

pub fn command(
    program: impl AsRef<OsStr>,
    policy: Policy,
) -> Result<std::process::Command, io::Error> {
    let parts = command_parts(program, policy).map_err(io::Error::other)?;
    let mut command = crate::command(parts.program);
    command.args(parts.args);
    Ok(command)
}

pub fn tokio_command(
    program: impl AsRef<OsStr>,
    policy: Policy,
) -> Result<tokio::process::Command, io::Error> {
    command(program, policy).map(tokio::process::Command::from)
}

/// Build the runtime argv without choosing a process API. PTY callers use this because
/// `portable-pty` owns its own command builder.
pub fn command_parts(program: impl AsRef<OsStr>, policy: Policy) -> Result<CommandParts, String> {
    command_parts_inner(program, policy, None, false, None)
}

/// Build the runtime argv for a sandboxed PTY session. On Windows this runs an in-sandbox ConPTY
/// inside `srt-sandbox` bridged over the broker's piped stdio, with an optional parent-lifetime
/// watcher on the broker for reply commands.
pub fn command_parts_pty(
    program: impl AsRef<OsStr>,
    policy: Policy,
    cols: u16,
    rows: u16,
    watch_parent: bool,
    broker_override: Option<&Path>,
) -> Result<CommandParts, String> {
    command_parts_inner(
        program,
        policy,
        Some((cols.max(1), rows.max(1))),
        watch_parent,
        broker_override,
    )
}

fn command_parts_inner(
    program: impl AsRef<OsStr>,
    policy: Policy,
    pty_size: Option<(u16, u16)>,
    watch_parent: bool,
    broker_override: Option<&Path>,
) -> Result<CommandParts, String> {
    #[cfg(not(windows))]
    let _ = (pty_size, watch_parent, broker_override);
    if !enabled() {
        return Ok(CommandParts {
            program: PathBuf::from(program.as_ref()),
            args: Vec::new(),
        });
    }
    let (runtime, node) = runtime_paths()?;
    let runtime = absolute_location(&runtime);
    validate_runtime_location(&runtime, &policy)?;
    let node = validate_launch_program(&node, &policy)?;
    #[cfg(windows)]
    let broker_candidate = match broker_override {
        Some(path) => path.to_path_buf(),
        None => std::env::current_exe().map_err(|err| err.to_string())?,
    };
    #[cfg(windows)]
    let broker = validate_launch_program(&broker_candidate, &policy)?;
    let mut policy = policy;
    let scratch_dir = policy
        .scratch_dir
        .clone()
        .unwrap_or_else(sandbox_scratch_dir);
    if !policy.allow_write.iter().any(|path| path == &scratch_dir) {
        policy.allow_write.push(scratch_dir.clone());
    }
    ensure_private_scratch_dir(&scratch_dir).map_err(|err| err.to_string())?;
    #[cfg(windows)]
    {
        let policy_broker = security_path(&broker);
        if !is_windows_system_path(&policy_broker)
            && !policy
                .allow_read
                .iter()
                .any(|path| path_equal(path, &policy_broker))
        {
            policy.allow_read.push(policy_broker);
        }
    }
    let program = Path::new(program.as_ref());
    let policy_program = security_path(program);
    if program.is_absolute()
        && !is_windows_system_path(&policy_program)
        && !credential_paths()
            .iter()
            .any(|root| path_starts_with(&policy_program, root))
        && !policy
            .allow_read
            .iter()
            .any(|path| path_equal(path, &policy_program))
    {
        // The wrapped command must be readable even when the selected Node or provider binary is
        // managed under CADRE's state directory. Credential roots remain denied explicitly, and
        // Windows system/Program Files roots are already readable by BUILTIN\Users without
        // calling SetNamedSecurityInfoW (which fails with ACCESS_DENIED when non-elevated).
        policy.allow_read.push(policy_program);
    }
    #[cfg(windows)]
    {
        let (ready, reason) = windows_readiness(&runtime, true);
        if !ready {
            return Err(reason.unwrap_or_else(|| "Windows sandbox setup is required".into()));
        }
    }
    let settings = write_settings(&policy).map_err(|err| err.to_string())?;
    #[cfg(windows)]
    let args = {
        let mut args: Vec<std::ffi::OsString> = vec!["--cadre-sandbox-broker".into()];
        if watch_parent {
            let (pid, born) =
                crate::reply_command::current_process_identity().map_err(|err| err.to_string())?;
            args.push("--parent".into());
            args.push(pid.to_string().into());
            args.push(born.to_string().into());
        }
        args.push(node.into_os_string());
        args.push("--input-type=module".into());
        args.push("--eval".into());
        args.push(
            concat!(
                include_str!("windows-sandbox.mjs"),
                "\nawait main(process.argv.slice(1));"
            )
            .into(),
        );
        args.push("--".into());
        if let Some((cols, rows)) = pty_size {
            args.push("--pty".into());
            args.push(format!("{cols}x{rows}").into());
        }
        args.push(runtime.into_os_string());
        args.push(settings.into_os_string());
        args.push(broker.clone().into_os_string());
        args.push(program.as_os_str().to_os_string());
        args
    };
    #[cfg(not(windows))]
    let args = vec![
        runtime.into_os_string(),
        "--settings".into(),
        settings.into_os_string(),
        "--".into(),
        program.as_os_str().to_os_string(),
    ];
    Ok(CommandParts {
        #[cfg(windows)]
        program: broker,
        #[cfg(not(windows))]
        program: node,
        args,
    })
}

fn write_settings(policy: &Policy) -> Result<PathBuf, io::Error> {
    let dir = sandbox_settings_dir();
    ensure_private_dir(&dir)?;
    cleanup_settings(&dir);
    let mut policy = policy.clone();
    policy
        .allow_read
        .retain(|path| !path_starts_with(path, &dir));
    policy.deny_read.push(dir.clone());
    policy.deny_write.push(dir.clone());
    #[cfg(windows)]
    refine_windows_settings_policy(&mut policy);
    let bytes = serde_json::to_vec(&policy.settings()).map_err(io::Error::other)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    for attempt in 0..16 {
        let id = SETTINGS_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(
            "settings-{}-{now}-{id}-{attempt}.json",
            std::process::id()
        ));
        let mut file = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        file.write_all(&bytes)?;
        return Ok(path);
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a unique sandbox policy file",
    ))
}

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn sandbox_settings_dir() -> PathBuf {
    state_dirs()
        .into_iter()
        .next()
        .map(|state| state.join("sandbox-settings"))
        .unwrap_or_else(|| {
            security_path(&std::env::temp_dir())
                .join(format!("cadre-sandbox-{}", std::process::id()))
        })
}

fn sandbox_scratch_dir() -> PathBuf {
    let sequence = SCRATCH_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    absolute_location(&std::env::temp_dir().join(format!(
        "cadre-sandbox-{}-{now}-{sequence}",
        std::process::id()
    )))
}

fn ensure_private_scratch_dir(dir: &Path) -> Result<(), io::Error> {
    if let Some(parent) = dir.parent() {
        cleanup_stale_scratch_dirs(parent);
    }
    match std::fs::symlink_metadata(dir) {
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!(
                    "sandbox scratch directory already exists: {}",
                    dir.display()
                ),
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::create_dir(dir)?;
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    Ok(())
}

fn cleanup_stale_scratch_dirs(parent: &Path) {
    let cutoff = std::time::SystemTime::now()
        .checked_sub(SCRATCH_RETENTION)
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|name| name.to_str());
        if !name.is_some_and(|name| name.starts_with("cadre-sandbox-")) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let old = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .map(|modified| modified < cutoff)
            .unwrap_or(false);
        if !old {
            continue;
        }
        let Some(pid) = name
            .and_then(|name| name.strip_prefix("cadre-sandbox-"))
            .and_then(|name| name.split('-').next())
            .and_then(|pid| pid.parse::<u32>().ok())
        else {
            continue;
        };
        if process_is_running(pid) {
            continue;
        }
        if metadata.file_type().is_symlink() {
            let _ = std::fs::remove_file(path);
        } else if metadata.is_dir() {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

fn process_is_running(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    let pid = pid.to_string();
    #[cfg(windows)]
    let output = crate::command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output();
    #[cfg(unix)]
    let output = crate::command("ps")
        .args(["-p", &pid, "-o", "pid="])
        .output();
    match output {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .any(|value| value == pid),
        // Unix `ps` uses an empty-stderr nonzero status for a confirmed missing PID. Any
        // diagnostic means that liveness is unknown and cleanup must preserve the directory.
        Ok(output) if output.stderr.is_empty() => false,
        Ok(_) => true,
        Err(_) => true,
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), io::Error> {
    std::fs::create_dir_all(dir)?;
    let metadata = std::fs::symlink_metadata(dir)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "sandbox policy directory is not a private directory: {}",
                dir.display()
            ),
        ));
    }
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    Ok(())
}

fn cleanup_settings(dir: &Path) {
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(60 * 60))
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.file_type().is_file()
            || !path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("settings-"))
        {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .map(|modified| modified < cutoff)
            .unwrap_or(false);
        if old {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn configured_domains() -> Vec<String> {
    if let Ok(raw) = std::env::var("CADRE_SANDBOX_ALLOWED_DOMAINS") {
        let domains: Vec<_> = raw
            .split(',')
            .map(str::trim)
            .filter(|domain| !domain.is_empty())
            .map(str::to_owned)
            .collect();
        if !domains.is_empty() {
            return domains;
        }
    }
    [
        "api.anthropic.com",
        "api.openai.com",
        "generativelanguage.googleapis.com",
        "cloudcode-pa.googleapis.com",
        "daily-cloudcode-pa.googleapis.com",
        "oauth2.googleapis.com",
        "accounts.google.com",
        "www.googleapis.com",
        "github.com",
        "*.github.com",
        "registry.npmjs.org",
        "*.npmjs.org",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn credential_paths() -> Vec<PathBuf> {
    let home =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    let Some(home) = home else { return Vec::new() };
    [
        ".ssh",
        ".aws",
        ".azure",
        ".config/gcloud",
        ".kube",
        ".gnupg",
        ".netrc",
        ".git-credentials",
        ".docker/config.json",
        ".npmrc",
    ]
    .into_iter()
    .map(|relative| security_path(&home.join(relative)))
    .collect()
}

fn state_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(config) = std::env::var_os("CADRE_CONFIG_DIR") {
        dirs.push(security_path(&PathBuf::from(config)));
    }
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        dirs.push(security_path(&PathBuf::from(home).join(".cadre")));
    }
    dirs.sort();
    dirs.dedup();
    dirs
}

fn writable_root(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let path = lexical_path(path);
    if path.parent().is_none() {
        return false;
    }
    if let Some(home) =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
    {
        let home = security_path(&home);
        if path_equal(&path, &home) || path_starts_with(&home, &path) {
            return false;
        }
    }
    false_if_system_root(&path)
}

fn is_windows_system_path(path: &Path) -> bool {
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
    #[cfg(windows)]
    {
        [
            std::env::var_os("SystemRoot").map(PathBuf::from),
            std::env::var_os("windir").map(PathBuf::from),
            std::env::var_os("ProgramFiles").map(PathBuf::from),
            std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
            std::env::var_os("ProgramW6432").map(PathBuf::from),
            std::env::var_os("ProgramData").map(PathBuf::from),
        ]
        .into_iter()
        .flatten()
        .map(|root| security_path(&root))
        .any(|root| path_starts_with(path, &root))
    }
}

fn false_if_system_root(path: &Path) -> bool {
    let mut system = Vec::new();
    if cfg!(windows) {
        system.extend([
            std::env::var_os("SystemRoot").map(PathBuf::from),
            std::env::var_os("windir").map(PathBuf::from),
            std::env::var_os("ProgramFiles").map(PathBuf::from),
            std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
            std::env::var_os("ProgramData").map(PathBuf::from),
            std::env::var_os("PUBLIC").map(PathBuf::from),
        ]);
    } else {
        system.extend([
            Some(PathBuf::from("/bin")),
            Some(PathBuf::from("/boot")),
            Some(PathBuf::from("/dev")),
            Some(PathBuf::from("/etc")),
            Some(PathBuf::from("/home")),
            Some(PathBuf::from("/lib")),
            Some(PathBuf::from("/opt")),
            Some(PathBuf::from("/root")),
            Some(PathBuf::from("/sys")),
            Some(PathBuf::from("/tmp")),
            Some(PathBuf::from("/usr")),
            Some(PathBuf::from("/var")),
        ]);
    }
    !system
        .into_iter()
        .flatten()
        .map(|root| lexical_path(&root))
        .any(|root| path_equal(&root, path))
}

fn lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            component => out.push(component.as_os_str()),
        }
    }
    out
}

fn security_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut resolved = PathBuf::new();
    // Resolve each existing prefix before consuming a later `..`: a symlink changes which
    // parent the OS means. Missing suffixes can still be classified without lexicalizing first.
    for component in absolute.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                resolved.pop();
            }
            component => {
                resolved.push(component.as_os_str());
                if matches!(component, std::path::Component::Normal(_)) {
                    if let Ok(canonical) = std::fs::canonicalize(&resolved) {
                        resolved = normalized_security_path(canonical);
                    }
                }
            }
        }
    }
    resolved
}

fn validate_runtime_location(runtime: &Path, policy: &Policy) -> Result<(), String> {
    let package = runtime
        .parent()
        .and_then(Path::parent)
        .ok_or("sandbox runtime has no package root")?;
    let mut pending = vec![absolute_location(package)];
    let mut visited = std::collections::BTreeSet::new();
    while let Some(package) = pending.pop() {
        validate_trusted_path(&package, policy)?;
        let canonical = security_path(&package);
        if !visited.insert(canonical.clone()) {
            continue;
        }
        if visited.len() > 1024 {
            return Err("sandbox runtime dependency graph is too large".into());
        }
        validate_package_links(&canonical, policy)?;
        let manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(canonical.join("package.json"))
                .map_err(|err| format!("could not inspect sandbox runtime package: {err}"))?,
        )
        .map_err(|err| format!("invalid sandbox runtime package: {err}"))?;
        for (field, optional) in [("dependencies", false), ("optionalDependencies", true)] {
            for name in manifest[field]
                .as_object()
                .into_iter()
                .flat_map(|deps| deps.keys())
            {
                if name.split('/').any(|part| {
                    part.is_empty() || part == "." || part == ".." || part.contains('\\')
                }) {
                    return Err("invalid sandbox runtime dependency name".into());
                }
                let mut found = None;
                for ancestor in canonical.ancestors() {
                    let modules = ancestor.join("node_modules");
                    // Even an earlier search location must stay trusted: adding a dependency
                    // there would shadow the copy that Node currently resolves farther away.
                    validate_trusted_path(&modules, policy)?;
                    let candidate = modules.join(name);
                    validate_trusted_path(&candidate, policy)?;
                    for extension in [".js", ".json", ".node"] {
                        let mut file = candidate.as_os_str().to_os_string();
                        file.push(extension);
                        let file = PathBuf::from(file);
                        validate_trusted_path(&file, policy)?;
                        if file.is_file() {
                            return Err(format!(
                                "sandbox runtime dependency requires a package manifest: {}",
                                file.display()
                            ));
                        }
                    }
                    if candidate.join("package.json").is_file() {
                        found = Some(candidate);
                        break;
                    }
                    if candidate.exists() {
                        return Err(format!(
                            "sandbox runtime dependency requires a package manifest: {}",
                            candidate.display()
                        ));
                    }
                }
                match found {
                    Some(path) => pending.push(path),
                    None if optional => {}
                    None => return Err(format!("sandbox runtime dependency is missing: {name}")),
                }
            }
        }
    }
    Ok(())
}

fn absolute_location(path: &Path) -> PathBuf {
    if path.is_absolute() {
        normalized_security_path(path.to_path_buf())
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    }
}

fn validate_trusted_path(path: &Path, policy: &Policy) -> Result<(), String> {
    let mut pending = vec![absolute_location(path)];
    let mut visited = std::collections::BTreeSet::new();
    while let Some(requested) = pending.pop() {
        if !visited.insert(requested.clone()) {
            continue;
        }
        if visited.len() > 128 {
            return Err("sandbox runtime has too many path aliases".into());
        }
        let canonical = security_path(&requested);
        for write in &policy.allow_write {
            let write = security_path(write);
            if let Some(root) = [&requested, &canonical]
                .into_iter()
                .find(|root| path_starts_with(root, &write) || path_starts_with(&write, root))
            {
                return Err(format!("sandbox runtime installation overlaps a writable sandbox root: {}; install the runtime and its dependencies outside workspace and temporary-directory grants", root.display()));
            }
        }
        // Preserve intermediate link locations as well as the final target. A chain may pass
        // through a replaceable workspace link before ending back in the trusted installation.
        for ancestor in requested.ancestors() {
            if let Ok(target) = std::fs::read_link(ancestor) {
                pending.push(if target.is_absolute() {
                    normalized_security_path(target)
                } else {
                    ancestor
                        .parent()
                        .unwrap_or_else(|| Path::new(""))
                        .join(target)
                });
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn path_starts_with(path: &Path, root: &Path) -> bool {
    windows::path_starts_with(path, root)
}

#[cfg(not(windows))]
fn path_starts_with(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

#[cfg(windows)]
fn path_equal(path: &Path, root: &Path) -> bool {
    path_starts_with(path, root) && path_starts_with(root, path)
}

#[cfg(not(windows))]
fn path_equal(path: &Path, root: &Path) -> bool {
    path == root
}

fn validate_package_links(package: &Path, policy: &Policy) -> Result<(), String> {
    let mut pending = vec![package.to_path_buf()];
    let mut visited = std::collections::BTreeSet::new();
    while let Some(dir) = pending.pop() {
        let canonical = security_path(&dir);
        if !visited.insert(canonical) {
            continue;
        }
        if visited.len() > 10_000 {
            return Err("sandbox runtime package tree is too large".into());
        }
        for entry in std::fs::read_dir(&dir).map_err(|err| err.to_string())? {
            let entry = entry.map_err(|err| err.to_string())?;
            let path = entry.path();
            if std::fs::symlink_metadata(&path)
                .map_err(|err| err.to_string())?
                .file_type()
                .is_symlink()
            {
                validate_trusted_path(&path, policy)?;
            }
            if path.is_dir() {
                pending.push(path);
            }
        }
    }
    Ok(())
}

fn validate_launch_program(program: &Path, policy: &Policy) -> Result<PathBuf, String> {
    let path = if program.is_absolute() || program.components().count() > 1 {
        absolute_location(program)
    } else {
        std::env::var_os("PATH")
            .into_iter()
            .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
            .map(|dir| dir.join(program))
            .find(|path| path.is_file())
            .ok_or_else(|| {
                format!(
                    "sandbox Node executable was not found: {}",
                    program.display()
                )
            })?
    };
    let path = absolute_location(&path);
    validate_trusted_path(&path, policy)?;
    Ok(path)
}

#[cfg(windows)]
fn normalized_security_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{rest}"));
    }
    text.strip_prefix("\\\\?\\")
        .map(PathBuf::from)
        .unwrap_or(path)
}

#[cfg(not(windows))]
fn normalized_security_path(path: PathBuf) -> PathBuf {
    path
}

/// On Windows, `srt-win acl grant --persistent` adds an inheritable `(OI)(CI)(DENY)(DC)` ACE on
/// every `denyRead`/`denyWrite` target's **parent directory**, which causes `SetNamedSecurityInfoW`
/// to synchronously walk the entire parent tree. Passing a direct child of `%USERPROFILE%`,
/// `%TEMP%`, or a drive root therefore triggers a multi-minute NTFS walk across millions of user
/// files on every launch and teardown.
///
/// Under `srt-win --write-restricted-token`:
/// - Writes are already default-deny everywhere outside `allowWrite`, so `denyWrite` entries
///   outside `allowWrite` add no protection and only cause spurious placeholders / parent walks.
/// - Reads under `%USERPROFILE%` (including `%TEMP%`) are already denied/ungranted by default
///   except for explicit `allowRead`/`allowWrite` grants and `srt-win`'s curated dev-tool profile
///   grant (which excludes credential roots and leaves `.cadre` and `%TEMP%` ungranted).
/// - For any `denyRead` directory outside `%USERPROFILE%` whose parent is a drive root (e.g.
///   `D:\cadre-state` where `BUILTIN\Users` may hold `RX`), expand one level to its existing
///   immediate children so `srt-win` stamps the state directory itself rather than `D:\`.
#[cfg(any(windows, test))]
fn refine_windows_settings_policy_with_roots(
    policy: &mut Policy,
    user_profile: Option<&Path>,
    temp_dirs: &[PathBuf],
) {
    // 1. Keep only `deny_write` entries that actually lie at or beneath an `allow_write` root.
    let allow_write = policy.allow_write.clone();
    policy
        .deny_write
        .retain(|path| allow_write.iter().any(|root| path_starts_with(path, root)));

    // 2. Filter/refine `deny_read` so we never stamp `(OI)(CI)(DENY)(DC)` onto `%USERPROFILE%`,
    //    `%TEMP%`, or a drive root while preserving deny coverage everywhere `srt-sandbox` could
    //    otherwise read (paths beneath a session grant, or paths outside `%USERPROFILE%`).
    let mut refined_read = Vec::with_capacity(policy.deny_read.len());
    for path in std::mem::take(&mut policy.deny_read) {
        let under_session_grant = policy
            .allow_read
            .iter()
            .chain(policy.allow_write.iter())
            .any(|grant| path_starts_with(&path, grant));
        if under_session_grant {
            refined_read.push(path);
            continue;
        }
        let under_user_profile =
            user_profile.is_some_and(|profile| path_starts_with(&path, profile));
        let under_temp = temp_dirs.iter().any(|temp| path_starts_with(&path, temp));
        if under_user_profile || under_temp {
            // Already denied or ungranted by `srt-win`'s profile isolation; omit from per-session
            // `denyRead` so `srt-win` does not stamp `%USERPROFILE%` or `%TEMP%`.
            continue;
        }
        let parent_is_drive_root = path
            .parent()
            .is_some_and(|parent| parent.parent().is_none());
        if parent_is_drive_root {
            if path.is_dir() {
                if let Ok(entries) = std::fs::read_dir(&path) {
                    for entry in entries.flatten() {
                        let child = security_path(&entry.path());
                        let contains_grant = policy
                            .allow_read
                            .iter()
                            .chain(policy.allow_write.iter())
                            .any(|grant| path_starts_with(grant, &child));
                        if !contains_grant {
                            refined_read.push(child);
                        }
                    }
                }
            }
            // Never pass a direct drive-root child (existing or missing) to `srt-win`'s denyRead:
            // stamping `FILE_DELETE_CHILD` on `C:\` / `D:\` walks the entire volume.
            continue;
        }
        refined_read.push(path);
    }
    policy.deny_read = refined_read;
}

#[cfg(windows)]
fn refine_windows_settings_policy(policy: &mut Policy) {
    let user_profile = std::env::var_os("USERPROFILE").map(|v| security_path(Path::new(&v)));
    let mut temp_dirs = vec![security_path(&std::env::temp_dir())];
    for key in ["TEMP", "TMP"] {
        if let Some(val) = std::env::var_os(key) {
            let p = security_path(Path::new(&val));
            if !temp_dirs.iter().any(|existing| path_equal(existing, &p)) {
                temp_dirs.push(p);
            }
        }
    }
    refine_windows_settings_policy_with_roots(policy, user_profile.as_deref(), &temp_dirs);
}

fn cwd_in_worktree(cwd: Option<&Path>, state_dirs: &[PathBuf]) -> bool {
    let Some(cwd) = cwd else {
        return false;
    };
    let cwd = security_path(cwd);
    state_dirs.iter().any(|state| {
        let worktrees = security_path(&state.join("worktrees"));
        path_starts_with(&cwd, &worktrees)
    })
}

fn is_real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_managed_account_uuid(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, byte) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if *byte != b'-' {
                return false;
            }
        } else if !matches!(*byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

/// Validate that `home` is an exact, non-symlink `<state_dir>/provider-accounts/{claude|codex}/<uuid>`
/// directory belonging to one of CADRE's configured `state_dirs`.
fn validated_managed_provider_home(
    home: &Path,
    state_dirs: &[PathBuf],
) -> Option<(PathBuf, PathBuf, PathBuf)> {
    if !home.is_absolute()
        || home
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        || !is_real_directory(home)
    {
        return None;
    }
    let vendor_dir = home.parent()?;
    let accounts_dir = vendor_dir.parent()?;
    if !is_real_directory(vendor_dir) || !is_real_directory(accounts_dir) {
        return None;
    }
    let canonical = security_path(home);
    if credential_paths()
        .iter()
        .any(|root| path_starts_with(&canonical, root))
    {
        return None;
    }
    for state_dir in state_dirs {
        let state_canonical = security_path(state_dir);
        if !is_real_directory(&state_canonical) {
            continue;
        }
        let accounts_root = security_path(&state_canonical.join("provider-accounts"));
        if !is_real_directory(&accounts_root) || !path_starts_with(&canonical, &accounts_root) {
            continue;
        }
        let prefix_len = accounts_root.components().count();
        let rest: Vec<_> = canonical.components().skip(prefix_len).collect();
        if rest.len() != 2 {
            continue;
        }
        let (std::path::Component::Normal(vendor), std::path::Component::Normal(id)) =
            (rest[0], rest[1])
        else {
            continue;
        };
        let (Some(vendor), Some(id)) = (vendor.to_str(), id.to_str()) else {
            continue;
        };
        if matches!(vendor, "claude" | "codex") && is_managed_account_uuid(id) {
            return Some((state_canonical, accounts_root, canonical));
        }
    }
    None
}

#[cfg(windows)]
pub fn install_windows() -> Result<(), String> {
    manage_windows("windows-install")
}

#[cfg(windows)]
pub fn uninstall_windows() -> Result<(), String> {
    manage_windows("windows-uninstall")
}

#[cfg(windows)]
fn manage_windows(action: &str) -> Result<(), String> {
    clear_wfp_verify_cache();
    let (runtime, node) = runtime_paths()?;
    // The native helper owns the UAC prompt. Direct argv preserves paths containing spaces.
    let status = crate::command(node)
        .arg(runtime)
        .arg(action)
        .status()
        .map_err(|err| format!("could not open Windows sandbox {action}: {err}"))?;
    clear_wfp_verify_cache();
    status
        .success()
        .then_some(())
        .ok_or_else(|| format!("Windows sandbox {action} exited with {status}"))
}

#[cfg(not(windows))]
pub fn install_windows() -> Result<(), String> {
    Err("Windows sandbox setup is only available on Windows".into())
}

#[cfg(not(windows))]
pub fn uninstall_windows() -> Result<(), String> {
    Err("Windows sandbox removal is only available on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::{configured_domains, cwd_in_worktree, Policy};

    #[test]
    fn the_default_policy_grants_the_workspace_and_denies_credential_roots() {
        let cwd = if cfg!(windows) {
            std::path::PathBuf::from(r"C:\workspace\project")
        } else {
            std::path::PathBuf::from("/workspace/project")
        };
        let policy = Policy::for_cwd(Some(&cwd));
        assert!(policy.allow_write.iter().any(|path| path == &cwd));
        assert!(policy.deny_read.iter().any(|path| path.ends_with(".ssh")));
        assert!(policy.deny_write.iter().any(|path| path.ends_with(".ssh")));
        assert!(!configured_domains().is_empty());
    }

    #[test]
    fn the_sandbox_uses_a_private_scratch_root_instead_of_global_temp() {
        let value = Policy::for_cwd(None).settings();
        let writes = value["filesystem"]["allowWrite"].as_array().unwrap();
        let temp = super::security_path(&std::env::temp_dir());
        assert!(writes.iter().any(|path| {
            path.as_str()
                .is_some_and(|path| path.contains("cadre-sandbox-"))
        }));
        assert!(!writes
            .iter()
            .any(|path| path == temp.to_string_lossy().as_ref()));
    }

    #[test]
    fn scratch_root_creation_rejects_existing_paths_and_substitutions() {
        let root = test_root("scratch-root");
        let existing = root.join("existing");
        std::fs::create_dir(&existing).unwrap();
        assert!(super::ensure_private_scratch_dir(&existing).is_err());
        let target = root.join("target");
        std::fs::create_dir(&target).unwrap();
        let link = root.join("link");
        directory_link(&target, &link);
        assert!(super::ensure_private_scratch_dir(&link).is_err());
        let fresh = root.join("fresh");
        super::ensure_private_scratch_dir(&fresh).unwrap();
        assert!(fresh.is_dir());
        assert!(super::ensure_private_scratch_dir(&fresh).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn scratch_cleanup_liveness_distinguishes_current_and_dead_processes() {
        assert!(super::process_is_running(std::process::id()));
        let mut child = crate::command(std::env::current_exe().expect("test binary"))
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("spawn test child");
        let pid = child.id();
        assert!(child.wait().expect("wait for test child").success());
        drop(child);
        assert!(!super::process_is_running(pid));
    }

    #[test]
    fn unreadable_network_filter_state_requires_behavioral_wfp_verification() {
        assert_eq!(
            super::sandbox_readiness(true, "installed", None),
            (true, None)
        );
        assert_eq!(
            super::sandbox_readiness(true, "cannot-read", Some(Ok(true))),
            (true, None)
        );
        let unblocked = super::sandbox_readiness(true, "cannot-read", Some(Ok(false)));
        assert!(!unblocked.0);
        assert!(unblocked
            .1
            .as_deref()
            .is_some_and(|msg| msg.contains("network filters are not active")));
        let errored =
            super::sandbox_readiness(true, "cannot-read", Some(Err("wfp probe failed".into())));
        assert!(!errored.0);
        assert!(errored
            .1
            .as_deref()
            .is_some_and(|msg| msg.contains("wfp probe failed")));
        assert!(!super::sandbox_readiness(true, "cannot-read", None).0);
        assert!(!super::sandbox_readiness(true, "unknown", None).0);
        assert!(!super::sandbox_readiness(false, "installed", None).0);
    }

    #[test]
    fn wfp_verify_output_parsing_fails_closed() {
        let ok = br#"{"egress_probe":"blocked","low_integrity_probe":"blocked"}"#;
        assert_eq!(super::parse_wfp_verify_output(true, ok, b""), Ok(true));
        let connected = br#"{"egress_probe":"connected"}"#;
        assert_eq!(
            super::parse_wfp_verify_output(false, connected, b""),
            Ok(false)
        );
        assert_eq!(
            super::parse_wfp_verify_output(true, connected, b""),
            Ok(false)
        );
        assert!(super::parse_wfp_verify_output(false, b"{}", b"wfp error").is_err());
        assert!(super::parse_wfp_verify_output(true, b"not json", b"").is_err());
    }

    #[test]
    fn pty_frame_encoding_preserves_chunks_resize_and_eof() {
        let mut buf = Vec::new();
        super::encode_pty_data(&vec![0x41; 70_000], &mut buf);
        assert_eq!(buf[0], super::PTY_FRAME_DATA);
        assert_eq!(u32::from_le_bytes(buf[1..5].try_into().unwrap()), 65_536);
        let second = 5 + 65_536;
        assert_eq!(buf[second], super::PTY_FRAME_DATA);
        assert_eq!(
            u32::from_le_bytes(buf[second + 1..second + 5].try_into().unwrap()),
            70_000 - 65_536
        );
        assert_eq!(
            super::encode_pty_resize(121, 41),
            [super::PTY_FRAME_RESIZE, 121, 0, 41, 0]
        );
        assert_eq!(super::encode_pty_eof(), [super::PTY_FRAME_EOF]);
    }

    #[test]
    fn managed_provider_home_carves_out_only_one_validated_uuid_directory() {
        let root = test_root("managed-home");
        let state = root.join("state");
        let id = "01234567-89ab-4cde-8000-0123456789ab";
        let sibling_id = "fedcba98-7654-4321-8000-fedcba987654";
        let home = state.join("provider-accounts").join("claude").join(id);
        let sibling = state
            .join("provider-accounts")
            .join("claude")
            .join(sibling_id);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();

        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let mut policy = Policy {
            cwd: Some(workspace.clone()),
            allow_write: vec![workspace],
            allow_read: Vec::new(),
            deny_read: vec![state.clone()],
            deny_write: vec![state.clone()],
            allowed_domains: Vec::new(),
            forward_env: Vec::new(),
            scratch_dir: None,
        };
        assert!(policy.allow_managed_provider_home_in(&home, std::slice::from_ref(&state)));
        assert!(policy
            .allow_read
            .iter()
            .any(|p| super::path_equal(p, &home)));
        assert!(policy
            .allow_write
            .iter()
            .any(|p| super::path_equal(p, &home)));
        // Sibling account and parent state dir stay denied for read, and metadata stays denied for write.
        assert!(policy
            .deny_read
            .iter()
            .any(|p| super::path_equal(p, &state)));
        assert!(!policy
            .allow_read
            .iter()
            .any(|p| super::path_equal(p, &sibling)));
        assert!(!policy
            .allow_write
            .iter()
            .any(|p| super::path_equal(p, &sibling)));
        assert!(!policy
            .deny_write
            .iter()
            .any(|p| super::path_equal(p, &state)));
        assert!(policy
            .deny_write
            .iter()
            .any(|p| super::path_equal(p, &state.join("provider-accounts/index.json"))));

        // Reject invalid IDs, unknown vendors, nested subdirs, foreign state dirs, and symlinks.
        let bad_vendor = state.join("provider-accounts").join("gemini").join(id);
        let bad_id = state
            .join("provider-accounts")
            .join("claude")
            .join("not-a-uuid");
        let nested = home.join("child");
        let foreign = root
            .join("other-state")
            .join("provider-accounts")
            .join("claude")
            .join(id);
        for dir in [&bad_vendor, &bad_id, &nested, &foreign] {
            std::fs::create_dir_all(dir).unwrap();
            let mut p = Policy::default();
            assert!(
                !p.allow_managed_provider_home_in(dir, std::slice::from_ref(&state)),
                "must reject {}",
                dir.display()
            );
        }
        let symlink_id = "11111111-2222-4333-8444-555555555555";
        let link = state
            .join("provider-accounts")
            .join("claude")
            .join(symlink_id);
        directory_link(&root, &link);
        let mut p = Policy::default();
        assert!(!p.allow_managed_provider_home_in(&link, std::slice::from_ref(&state)));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_settings_refinement_avoids_broad_parent_stamps_while_keeping_effective_denies() {
        let root = test_root("win-refine");
        let profile = root.join("profile");
        let temp = root.join("temp");
        let external = root.join("external-state");
        let workspace = root.join("workspace");
        let nested_secret = workspace.join(".secret");
        std::fs::create_dir_all(profile.join(".ssh")).unwrap();
        std::fs::create_dir_all(profile.join(".cadre")).unwrap();
        std::fs::create_dir_all(temp.join("state")).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        std::fs::create_dir_all(&nested_secret).unwrap();

        let mut policy = Policy {
            cwd: Some(workspace.clone()),
            allow_write: vec![workspace.clone()],
            allow_read: Vec::new(),
            deny_read: vec![
                profile.join(".ssh"),
                profile.join(".cadre"),
                temp.join("state"),
                external.clone(),
                nested_secret.clone(),
            ],
            deny_write: vec![
                profile.join(".ssh"),
                profile.join(".cadre"),
                nested_secret.clone(),
            ],
            allowed_domains: Vec::new(),
            forward_env: Vec::new(),
            scratch_dir: None,
        };
        super::refine_windows_settings_policy_with_roots(
            &mut policy,
            Some(&profile),
            std::slice::from_ref(&temp),
        );
        // Paths under user profile / temp are dropped from per-session ACL stamps.
        assert!(!policy.deny_read.iter().any(|p| p == &profile.join(".ssh")));
        assert!(!policy
            .deny_read
            .iter()
            .any(|p| p == &profile.join(".cadre")));
        assert!(!policy.deny_read.iter().any(|p| p == &temp.join("state")));
        // External paths outside profile/temp AND paths inside a session grant remain denied.
        assert!(policy.deny_read.iter().any(|p| p == &external));
        assert!(policy.deny_read.iter().any(|p| p == &nested_secret));
        // Only deny_write entries beneath allow_write remain.
        assert_eq!(policy.deny_write, vec![nested_secret]);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_policy_json_is_structured() {
        let policy = Policy::for_cwd(Some(std::path::Path::new("/workspace/project")));
        let value = policy.settings();
        assert!(value["filesystem"]["allowWrite"].is_array());
        assert!(value["filesystem"]["allowRead"].is_array());
        assert!(value["network"]["allowedDomains"].is_array());
        assert!(value["network"].get("strictAllowlist").is_none());
    }

    #[test]
    fn an_unspecified_cwd_does_not_grant_the_daemons_working_directory() {
        let value = Policy::for_cwd(None).settings();
        let writes = value["filesystem"]["allowWrite"].as_array().unwrap();
        assert!(!writes.iter().any(|path| path == "."));
    }

    #[test]
    fn a_rejected_root_cwd_is_not_reintroduced_into_the_write_policy() {
        let root = if cfg!(windows) {
            std::path::PathBuf::from("C:\\")
        } else {
            std::path::PathBuf::from("/")
        };
        let value = Policy::for_cwd(Some(&root)).settings();
        let writes = value["filesystem"]["allowWrite"].as_array().unwrap();
        assert!(!writes.iter().any(|path| {
            path.as_str()
                .is_some_and(|path| path == root.to_string_lossy())
        }));
    }

    #[test]
    fn parent_segments_cannot_turn_a_state_sibling_into_a_worktree() {
        let state = if cfg!(windows) {
            std::path::PathBuf::from(r"C:\cadre-state")
        } else {
            std::path::PathBuf::from("/cadre-state")
        };
        let cwd = state.join("worktrees").join("..").join("secrets");
        assert!(!cwd_in_worktree(Some(&cwd), std::slice::from_ref(&state)));
    }

    #[test]
    fn runtime_installations_inside_writable_roots_are_refused() {
        let root = test_root("runtime-location");
        let runtime = root.join("node_modules/runtime/dist/cli.js");
        std::fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        std::fs::write(
            runtime
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("package.json"),
            "{}",
        )
        .unwrap();
        let policy = Policy {
            allow_write: vec![root.clone()],
            ..Policy::default()
        };
        assert!(super::validate_runtime_location(&runtime, &policy).is_err());
        let policy = Policy {
            allow_write: vec![root.join("project")],
            ..Policy::default()
        };
        assert!(super::validate_runtime_location(&runtime, &policy).is_ok());
        std::fs::remove_dir_all(root).unwrap();
    }

    fn test_root(label: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "cadre-{label}-{}-{}",
            std::process::id(),
            super::SETTINGS_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap();
        super::security_path(&root)
    }

    fn directory_link(target: &std::path::Path, link: &std::path::Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        assert!(crate::command("node.exe")
            .args([
                "-e",
                "require('fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
            ])
            .arg(target)
            .arg(link)
            .status()
            .unwrap()
            .success());
    }

    #[test]
    fn runtime_aliases_and_dependency_targets_must_both_be_trusted() {
        let root = test_root("runtime-links");
        let workspace = root.join("workspace");
        let package = root.join("runtime");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(package.join("dist")).unwrap();
        std::fs::write(package.join("package.json"), "{}").unwrap();
        directory_link(&package, &workspace.join("runtime-link"));
        let policy = Policy {
            allow_write: vec![workspace.clone()],
            ..Policy::default()
        };
        assert!(super::validate_runtime_location(
            &workspace.join("runtime-link/dist/cli.js"),
            &policy
        )
        .is_err());
        let bridge = root.join("trusted-looking-link");
        directory_link(&workspace.join("runtime-link"), &bridge);
        assert!(super::validate_runtime_location(&bridge.join("dist/cli.js"), &policy).is_err());
        #[cfg(windows)]
        assert!(super::validate_runtime_location(
            &std::path::PathBuf::from(
                workspace
                    .join("runtime-link/dist/cli.js")
                    .to_string_lossy()
                    .to_uppercase()
            ),
            &policy
        )
        .is_err());
        let dependency = workspace.join("dependency");
        std::fs::create_dir(&dependency).unwrap();
        std::fs::write(dependency.join("package.json"), "{}").unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{"dependencies":{"fixture":"1"}}"#,
        )
        .unwrap();
        std::fs::create_dir(package.join("node_modules")).unwrap();
        directory_link(&dependency, &package.join("node_modules/fixture"));
        assert!(super::validate_runtime_location(&package.join("dist/cli.js"), &policy).is_err());
        // Node also resolves a linked index.js without a manifest before a farther copy.
        std::fs::remove_file(dependency.join("package.json")).unwrap();
        std::fs::write(dependency.join("index.js"), "module.exports = {};").unwrap();
        let fallback = root.join("node_modules/fixture");
        std::fs::create_dir_all(&fallback).unwrap();
        std::fs::write(fallback.join("package.json"), "{}").unwrap();
        let sibling_layout = root.join("installation/node_modules/runtime");
        std::fs::create_dir_all(sibling_layout.join("dist")).unwrap();
        std::fs::write(
            sibling_layout.join("package.json"),
            r#"{"dependencies":{"fixture":"1"}}"#,
        )
        .unwrap();
        directory_link(&dependency, &root.join("installation/node_modules/fixture"));
        assert!(
            super::validate_runtime_location(&sibling_layout.join("dist/cli.js"), &policy).is_err()
        );
        // An otherwise trusted executable can also be replaced through a writable alias.
        let executable = package.join("node.exe");
        std::fs::write(&executable, "fixture").unwrap();
        assert!(
            super::validate_launch_program(&workspace.join("runtime-link/node.exe"), &policy)
                .is_err()
        );
        assert!(super::validate_launch_program(&executable, &policy).is_ok());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_followed_by_parent_segments_keeps_os_resolution() {
        let root =
            std::env::temp_dir().join(format!("cadre-security-parent-{}", std::process::id()));
        let target = root.join("elsewhere/project");
        std::fs::create_dir_all(&target).unwrap();
        let root = std::fs::canonicalize(&root).unwrap();
        let target = root.join("elsewhere/project");
        let link = root.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(
            super::security_path(&link.join("../missing/state")),
            root.join("elsewhere/missing/state")
        );
        std::fs::remove_file(&link).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_symlink_prefixes_are_resolved_before_classification() {
        use super::security_path;
        let root =
            std::env::temp_dir().join(format!("cadre-process-sandbox-test-{}", std::process::id()));
        let target = root.join("target");
        let link = root.join("link");
        std::fs::create_dir_all(&target).unwrap();
        let target = std::fs::canonicalize(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let resolved = security_path(&link.join("child"));
        assert!(resolved.starts_with(&target));
        let _ = std::fs::remove_file(&link);
        let _ = std::fs::remove_dir_all(&root);
    }
}
