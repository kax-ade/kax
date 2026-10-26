//! Computer use: the screen-and-input MCP server this daemon gives the sessions its owner starts.
//!
//! CADRE ships no driver. The server is trycua's MIT-licensed `cua-driver`
//! (<https://github.com/trycua/cua>), and it is **found or downloaded**, the way the Node runtime is
//! ([`crate::node_runtime`]): found where its own installer puts it, or downloaded once when a person
//! clicks Download in Settings. Nothing here fetches anything a person did not ask for.
//!
//! # Where it lives, and why macOS is different
//!
//! On macOS, Accessibility and Screen Recording are granted to an app, and `cua-driver mcp` hands its
//! work to `/Applications/CuaDriver.app` -- trycua's signed bundle -- so that the grants belong to that
//! app and survive both its updates and CADRE's. The path is the driver's own rule, not ours: its MCP
//! proxy launches that bundle by name and refuses to run without it. So a download installs the
//! bundle there, exactly as trycua's installer does, and a driver someone installed themselves is the
//! same driver. On Windows the driver owns its runtime in-process and lives under the state
//! directory.
//!
//! # On by default, and what "on" waits for
//!
//! `config.json`'s `computerUse.enabled` stores only the opt-out, so a machine whose owner never
//! visited the page gives its sessions computer use as soon as there is a driver. On macOS it also
//! waits for **setup** (`computerUse.setUp`): every session starts its MCP servers eagerly, and an
//! ungranted `CuaDriver.app` answers its first launch with a permission walkthrough -- which, left
//! to session start, would greet the person with a system dialog every time they opened a chat. Setup
//! is recorded when the person clicks "Grant access", or when the driver reports both grants itself.
//!
//! # Telemetry
//!
//! `cua-driver` sends content-free product telemetry by default. A driver CADRE installs has it
//! turned off once at install (`cua-driver telemetry disable`, persisted by the driver), and every
//! server CADRE starts carries `DO_NOT_TRACK=1` too -- which reaches the Windows runtime, though not
//! macOS's LaunchServices-started app, hence the persisted switch. A driver someone installed
//! themselves keeps the preference they gave it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cadre_protocol::generated::{
    ClientCommand, ComputerUseDriver, ComputerUsePermissionState, ComputerUsePermissions,
    ComputerUseResolution, DaemonEvent, MachineComputerUseResult, McpServerConfig,
    McpServerConfigStdio,
};
use serde_json::Value;

use crate::node_runtime::{sha256_hex, Downloader, Prober};
use crate::plugins::unpack::{unpack_archive_with, ArchiveKind, LinkPolicy, MAX_UNPACKED_BYTES};

/// The `cua-driver` a download installs. Pinned, with its digests below, so what a machine runs is
/// what this build was tested against; a newer one arrives with a CADRE release.
pub const MANAGED_VERSION: &str = "0.38.0";
/// The MCP server name sessions see: tools arrive as `mcp__cua__<tool>`.
///
/// **Not `computer-use`**, the obvious name: Claude Code reserves it for its own built-in computer
/// use and drops any other server so named -- "is a reserved MCP server name and was not loaded",
/// measured on claude 2.1.280 -- so a Claude session would silently have none of these tools.
pub const SERVER_NAME: &str = "cua";
const RELEASE_BASE: &str = "https://github.com/trycua/cua/releases/download";
/// The macOS archive is ~81 MiB and the Windows ones ~34; room for a release, not for a wrong URL.
const MAX_ARCHIVE_BYTES: usize = 160 * 1024 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const CACHE_TTL: Duration = Duration::from_secs(30);
const SECTION: &str = "computerUse";
const ENABLED: &str = "enabled";
const SET_UP: &str = "setUp";

/// The tools that only **look**: a session may call these without asking, whatever its permission
/// mode -- unless the call sets one of [`SIDE_EFFECT_ARGS`]. Everything else -- a click, a
/// keystroke, launching or killing an app, the clipboard -- asks unless the session is in
/// no-approval mode.
///
/// An allowlist, so a tool a newer driver adds asks until it is reviewed here. `clipboard_read` is
/// deliberately absent: the clipboard is where passwords pass through.
pub const READ_ONLY_TOOLS: &[&str] = &[
    "check_permissions",
    "get_accessibility_tree",
    "get_agent_cursor_state",
    "get_browser_state",
    "get_config",
    "get_cursor_position",
    "get_desktop_state",
    "get_guide",
    "get_recording_state",
    "get_screen_size",
    "get_session",
    "get_window_state",
    "health_report",
    "list_apps",
    "list_sessions",
    "list_windows",
    "verify_state",
    "zoom",
];

/// The arguments that turn a looking tool into one that does something, read off cua-driver
/// 0.38.0's schemas: `screenshot_out_file` (`get_desktop_state`, `get_window_state`) writes a file
/// wherever it names, and `check_permissions`'s `prompt` and `probe_direct_capture` raise system
/// dialogs. A call setting any of them asks like any other.
pub const SIDE_EFFECT_ARGS: &[&str] = &["screenshot_out_file", "prompt", "probe_direct_capture"];

/// The calls a session may make without asking. See [`READ_ONLY_TOOLS`].
#[must_use]
pub fn auto_allow() -> cadre_adapter::AutoAllow {
    let owned = |list: &[&str]| list.iter().map(|item| (*item).to_owned()).collect();
    cadre_adapter::AutoAllow {
        tools: owned(READ_ONLY_TOOLS),
        unless_args: owned(SIDE_EFFECT_ARGS),
    }
}

/// One platform's download: which archive, its pinned digest, what in it to keep, and where.
#[derive(Clone, Debug)]
pub struct Target {
    pub asset: String,
    pub sha256: String,
    /// The directory the archive unpacks to.
    pub top_dir: String,
    /// What inside `top_dir` is installed: the app bundle on macOS, `None` for the whole directory.
    pub payload: Option<String>,
    /// Where it is installed.
    pub install_path: PathBuf,
    /// The executable, relative to `install_path`.
    pub binary: PathBuf,
}

impl Target {
    #[must_use]
    pub fn executable(&self) -> PathBuf {
        self.install_path.join(&self.binary)
    }
}

/// This machine's download, or why there is none.
///
/// # Errors
///
/// A sentence naming the platform, for one with no download.
pub fn host_target(state_dir: &Path) -> Result<Target, String> {
    let dist = |suffix: &str| format!("cua-driver-rs-{MANAGED_VERSION}-{suffix}");
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => Ok(Target {
            asset: format!("{}.tar.gz", dist("darwin-universal")),
            sha256: "121cf20cafd2cfa69dd720e8967350c6406b22e558be6889de7a1ae3343b6d4b".into(),
            top_dir: dist("darwin-universal"),
            payload: Some("CuaDriver.app".into()),
            install_path: PathBuf::from("/Applications/CuaDriver.app"),
            binary: Path::new("Contents").join("MacOS").join("cua-driver"),
        }),
        ("windows", arch @ ("x86_64" | "aarch64")) => {
            let (suffix, sha256) = if arch == "x86_64" {
                (
                    "windows-x86_64",
                    "997f20114ad3db227a854e1e5a886234f76405b155f4af70605d4b7ca4a436a1",
                )
            } else {
                (
                    "windows-arm64",
                    "c442872360cbb819e288b9f30daa7e3d2693d5945495d1400bcd90af5bd16402",
                )
            };
            Ok(Target {
                asset: format!("{}.zip", dist(suffix)),
                sha256: sha256.into(),
                top_dir: dist(suffix),
                payload: None,
                install_path: state_dir.join("computer-use").join(dist(suffix)),
                binary: PathBuf::from("cua-driver.exe"),
            })
        }
        (os, arch) => Err(format!(
            "computer use is available on macOS and Windows; this machine is {os} on {arch}"
        )),
    }
}

/// `cua-driver 0.38.0` -> `0.38.0`.
#[must_use]
pub fn parse_version(printed: &str) -> Option<String> {
    let word = printed.split_whitespace().nth(1)?;
    let mut parts = word.split('.');
    let numeric = (0..3).all(|_| {
        parts
            .next()
            .is_some_and(|part| part.chars().next().is_some_and(|c| c.is_ascii_digit()))
    });
    (printed.starts_with("cua-driver ") && numeric).then(|| word.to_string())
}

/// The real prober: `<path> --version`, under [`PROBE_TIMEOUT`], with no console window.
#[derive(Debug, Default)]
pub struct DriverProber;

impl Prober for DriverProber {
    fn probe(&self, path: &Path) -> Result<String, String> {
        let stdout = run_bounded(path, &["--version"])?;
        parse_version(&stdout)
            .ok_or_else(|| format!("`--version` printed {:?}, not a cua-driver", stdout.trim()))
    }
}

/// Run `path args…` to completion under [`PROBE_TIMEOUT`] and return its stdout.
fn run_bounded(path: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = std::process::Command::new(path);
    command
        .args(args)
        .env("DO_NOT_TRACK", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        // CREATE_NO_WINDOW, as every probe this daemon runs from a GUI-launched process.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|err| format!("could not be run: {err}"))?;
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() > PROBE_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "did not answer within {}s",
                    PROBE_TIMEOUT.as_secs()
                ));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(err) => return Err(format!("could not wait for it: {err}")),
        }
    };
    let mut stdout = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = std::io::Read::read_to_string(&mut out, &mut stdout);
    }
    if !status.success() {
        return Err(format!("`{}` exited with {status}", args.join(" ")));
    }
    Ok(stdout)
}

/// The operating system's view of the driver: its grants, and how to ask for them. A trait so the
/// store's setup rule is testable without a Mac or a running `CuaDriver.app`.
pub trait Permissions: Send + Sync {
    /// The grants, or `None` on a platform with none to ask for.
    fn status(&self, driver: &Path) -> Option<ComputerUsePermissions>;
    /// Start the operating system's own request for them.
    ///
    /// # Errors
    ///
    /// Why the request could not be started.
    fn request(&self, driver: &Path) -> Result<(), String>;
}

/// The real one: `cua-driver permissions status --json` and `cua-driver permissions grant`.
#[derive(Debug, Default)]
pub struct DriverPermissions;

impl Permissions for DriverPermissions {
    fn status(&self, driver: &Path) -> Option<ComputerUsePermissions> {
        if !cfg!(target_os = "macos") {
            return None;
        }
        let unknown = ComputerUsePermissions {
            accessibility: ComputerUsePermissionState::Unknown,
            screen_recording: ComputerUsePermissionState::Unknown,
        };
        Some(
            run_bounded(driver, &["permissions", "status", "--json"])
                .ok()
                .and_then(|out| serde_json::from_str::<Value>(&out).ok())
                .map_or(unknown, |report| parse_permissions(&report)),
        )
    }

    fn request(&self, driver: &Path) -> Result<(), String> {
        // Detached and not waited for: it launches `CuaDriver.app` through LaunchServices, which
        // walks the person through System Settings at their own pace and then stays running.
        let mut command = std::process::Command::new(driver);
        command
            .args(["permissions", "grant"])
            .env("DO_NOT_TRACK", "1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|err| format!("{} could not be run: {err}", driver.display()))?;
        // Reaped off-thread so it never lingers as a zombie under the daemon.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

/// The driver's status report, as the two states this page shows.
///
/// It reports booleans only when its own background app answered; otherwise `status: "unknown"`
/// with no booleans, which is read as unknown rather than as "not granted".
#[must_use]
pub fn parse_permissions(report: &Value) -> ComputerUsePermissions {
    let state = |key: &str| match report.get(key).and_then(Value::as_bool) {
        Some(true) => ComputerUsePermissionState::Granted,
        Some(false) => ComputerUsePermissionState::Denied,
        None => ComputerUsePermissionState::Unknown,
    };
    ComputerUsePermissions {
        accessibility: state("accessibility"),
        screen_recording: state("screen_recording"),
    }
}

/// What the store found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Resolution {
    /// The driver's executable and version, when one is installed and runs.
    pub driver: Option<(PathBuf, String)>,
    pub error: Option<String>,
}

/// The store: where the driver is, whether the owner wants it, and the download.
pub struct ComputerUseStore {
    state_dir: PathBuf,
    target: Result<Target, String>,
    prober: Arc<dyn Prober>,
    permissions: Arc<dyn Permissions>,
    downloader: Arc<dyn Downloader>,
    /// Whether this platform needs the setup step before sessions get the server (macOS).
    needs_setup: bool,
    cache: Mutex<Option<(Instant, Resolution)>>,
    installing: AtomicBool,
    install_lock: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for ComputerUseStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ComputerUseStore")
            .field("state_dir", &self.state_dir)
            .finish_non_exhaustive()
    }
}

impl ComputerUseStore {
    /// The production store: this machine's target, real probes, the daemon's HTTP client.
    #[must_use]
    pub fn new(state_dir: &Path, downloader: Arc<dyn Downloader>) -> Self {
        Self::with_parts(
            state_dir,
            host_target(state_dir),
            Arc::new(DriverProber),
            Arc::new(DriverPermissions),
            downloader,
            cfg!(target_os = "macos"),
        )
    }

    #[must_use]
    pub fn with_parts(
        state_dir: &Path,
        target: Result<Target, String>,
        prober: Arc<dyn Prober>,
        permissions: Arc<dyn Permissions>,
        downloader: Arc<dyn Downloader>,
        needs_setup: bool,
    ) -> Self {
        Self {
            state_dir: state_dir.to_path_buf(),
            target,
            prober,
            permissions,
            downloader,
            needs_setup,
            cache: Mutex::new(None),
            installing: AtomicBool::new(false),
            install_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// The owner's switch: on unless `computerUse.enabled` is `false`.
    #[must_use]
    pub fn enabled(&self) -> bool {
        self.flag(ENABLED).unwrap_or(true)
    }

    /// Whether the macOS setup step is done (always, where there is none).
    #[must_use]
    pub fn set_up(&self) -> bool {
        !self.needs_setup || self.flag(SET_UP).unwrap_or(false)
    }

    fn flag(&self, key: &str) -> Option<bool> {
        let raw =
            std::fs::read_to_string(crate::paths::config_path(&self.state_dir)).unwrap_or_default();
        serde_json::from_str::<Value>(&raw)
            .ok()?
            .get(SECTION)?
            .get(key)?
            .as_bool()
    }

    /// Store a flag. `default` is not written: `config.json` carries only what differs from it.
    fn write_flag(&self, key: &'static str, value: bool, default: bool) -> std::io::Result<()> {
        crate::paths::patch_config(&self.state_dir, SECTION, move |section| {
            if value == default {
                section.remove(key);
            } else {
                section.insert(key.into(), Value::Bool(value));
            }
            Ok(())
        })?;
        Ok(())
    }

    /// Turn computer use on or off for the sessions started from now on.
    ///
    /// # Errors
    ///
    /// Whatever [`crate::paths::patch_config`] reports.
    pub fn write_enabled(&self, enabled: bool) -> std::io::Result<()> {
        self.write_flag(ENABLED, enabled, true)
    }

    /// The driver, probed, or why there is none. Cached for [`CACHE_TTL`].
    #[must_use]
    pub fn resolve(&self) -> Resolution {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, cached)) = cache.as_ref() {
            if at.elapsed() < CACHE_TTL {
                return cached.clone();
            }
        }
        let fresh = self.resolve_uncached();
        *cache = Some((Instant::now(), fresh.clone()));
        fresh
    }

    pub fn invalidate(&self) {
        *self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    fn resolve_uncached(&self) -> Resolution {
        let target = match &self.target {
            Ok(target) => target,
            Err(why) => {
                return Resolution {
                    driver: None,
                    error: Some(why.clone()),
                }
            }
        };
        let executable = target.executable();
        if !executable.is_file() {
            return Resolution {
                driver: None,
                error: Some("not installed".into()),
            };
        }
        match self.prober.probe(&executable) {
            Ok(version) => Resolution {
                driver: Some((executable, version)),
                error: None,
            },
            Err(reason) => Resolution {
                driver: None,
                error: Some(format!("{} {reason}", executable.display())),
            },
        }
    }

    /// The driver's grants. With `record`, also records setup the first time both are reported
    /// granted -- so a driver someone set up themselves needs no click here. Only the owner's read
    /// passes `record`: setup decides what the owner's sessions get, so a collaborator's look at the
    /// page must not change it.
    #[must_use]
    pub fn permissions(&self, record: bool) -> Option<ComputerUsePermissions> {
        let (driver, _) = self.resolve().driver?;
        let permissions = self.permissions.status(&driver)?;
        let granted = permissions.accessibility == ComputerUsePermissionState::Granted
            && permissions.screen_recording == ComputerUsePermissionState::Granted;
        if record && granted && !self.set_up() {
            let _ = self.write_flag(SET_UP, true, false);
        }
        Some(permissions)
    }

    /// Ask the operating system for the driver's grants, and count that as setup: from here on
    /// sessions are given the server, and the driver's own app handles any grant still missing.
    ///
    /// # Errors
    ///
    /// No driver, or the request could not be started.
    pub fn grant(&self) -> Result<(), String> {
        let (driver, _) = self
            .resolve()
            .driver
            .ok_or_else(|| "download the driver first".to_string())?;
        self.permissions.request(&driver)?;
        self.write_flag(SET_UP, true, false)
            .map_err(|err| format!("the request was made but could not be recorded: {err}"))
    }

    /// The MCP server a session started now should get, or `None` when it gets none: switched off,
    /// no driver, or (macOS) not set up yet.
    #[must_use]
    pub fn mcp_server(&self) -> Option<McpServerConfig> {
        if !self.enabled() || !self.set_up() {
            return None;
        }
        let (driver, _) = self.resolve().driver?;
        Some(McpServerConfig::Stdio(McpServerConfigStdio {
            command: driver.to_string_lossy().into_owned(),
            args: Some(vec!["mcp".into()]),
            env: Some(BTreeMap::from([("DO_NOT_TRACK".into(), "1".into())])),
            r#type: None,
        }))
    }

    #[must_use]
    pub fn installing(&self) -> bool {
        self.installing.load(Ordering::SeqCst)
    }

    /// Download and install the pinned driver.
    ///
    /// Fetches the archive, checks it against the digest **compiled into this build** (not one
    /// fetched beside it), unpacks into a scratch directory beside the target, probes the unpacked
    /// executable, and only then renames it into place -- so an interrupted or corrupt download
    /// never leaves anything at the install path.
    ///
    /// # Errors
    ///
    /// The platform, the download, the digest, the unpack, the probe or the rename, each as one
    /// sentence.
    pub async fn install(&self) -> std::io::Result<String> {
        let _one_at_a_time = self.install_lock.lock().await;
        self.installing.store(true, Ordering::SeqCst);
        let outcome = self.install_inner().await;
        self.installing.store(false, Ordering::SeqCst);
        self.invalidate();
        outcome
    }

    async fn install_inner(&self) -> std::io::Result<String> {
        let other = |what: String| std::io::Error::other(what);
        let target = self.target.clone().map_err(other)?;
        let url = format!(
            "{RELEASE_BASE}/cua-driver-rs-v{MANAGED_VERSION}/{}",
            target.asset
        );
        // GitHub answers a release asset with a redirect to its object store.
        let archive = self
            .downloader
            .fetch_following_redirects(&url, MAX_ARCHIVE_BYTES)
            .await?;
        let actual = sha256_hex(&archive);
        if actual != target.sha256 {
            return Err(other(format!(
                "{} did not match the SHA-256 this build pins (expected {}, got {actual}); nothing \
                 was installed",
                target.asset, target.sha256
            )));
        }

        // The scratch directory sits **beside** the install path so the final step is a rename on
        // one volume, never a copy that could be interrupted half-way.
        let parent = target
            .install_path
            .parent()
            .ok_or_else(|| other("the install path has no parent directory".into()))?
            .to_path_buf();
        std::fs::create_dir_all(&parent)
            .map_err(|err| other(format!("{} could not be created: {err}", parent.display())))?;
        let scratch = parent.join(format!(
            ".cadre-cua-driver-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        let kind = if target.asset.ends_with(".zip") {
            ArchiveKind::Zip
        } else {
            ArchiveKind::TarGz
        };
        let unpacked = tokio::task::spawn_blocking({
            let scratch = scratch.clone();
            move || -> std::io::Result<()> {
                std::fs::create_dir_all(&scratch)?;
                unpack_archive_with(
                    &archive,
                    kind,
                    &scratch,
                    MAX_UNPACKED_BYTES,
                    LinkPolicy::Create,
                )
                .map(|_written| ())
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))
            }
        })
        .await
        .map_err(|err| other(format!("unpacking panicked: {err}")))?;
        let cleanup = |err: std::io::Error| {
            let _ = std::fs::remove_dir_all(&scratch);
            err
        };
        if let Err(err) = unpacked {
            let denied = err.kind() == std::io::ErrorKind::PermissionDenied;
            return Err(cleanup(if denied {
                other(format!(
                    "{} is not writable by this user, so the driver could not be installed there",
                    parent.display()
                ))
            } else {
                err
            }));
        }

        // The probe and the processes run on the blocking pool: each can take seconds.
        let prober = Arc::clone(&self.prober);
        tokio::task::spawn_blocking(move || {
            promote(&*prober, &target, &scratch, &|from, to| {
                std::fs::rename(from, to)
            })
        })
        .await
        .map_err(|err| other(format!("installing panicked: {err}")))?
    }

    /// `machine.computerUse.result` for the store as it stands. Probes, so call it off the executor.
    /// `owner` says whether the asker may record setup (see [`Self::permissions`]).
    #[must_use]
    pub fn result(&self, machine_id: &str, request_id: Option<String>, owner: bool) -> DaemonEvent {
        let resolution = self.resolve();
        let (install_path, unsupported) = match &self.target {
            Ok(target) => (
                Some(target.install_path.to_string_lossy().into_owned()),
                None,
            ),
            Err(why) => (None, Some(why.clone())),
        };
        let permissions = self.permissions(owner);
        DaemonEvent::MachineComputerUseResult(MachineComputerUseResult {
            r#type: MachineComputerUseResult::TYPE.to_string(),
            machine_id: machine_id.to_string(),
            request_id,
            resolution: ComputerUseResolution {
                driver: resolution.driver.map(|(path, version)| ComputerUseDriver {
                    path: path.to_string_lossy().into_owned(),
                    version,
                }),
                error: resolution.error,
                managed_version: MANAGED_VERSION.to_string(),
                install_path,
                unsupported,
                permissions,
            },
            enabled: self.enabled(),
            installing: self.installing(),
            active: self.mcp_server().is_some(),
        })
    }
}

/// Probe the unpacked driver and put it at the install path, keeping whatever was there until the
/// new one is in place.
///
/// The old install is **renamed aside** into `scratch` -- the same volume, so a rename -- and
/// deleted only once the new one has taken its name. If that last rename fails the old one is put
/// back; if even that fails, the scratch directory is kept and the error says where the old app is,
/// rather than deleting the only copy. `rename` is injectable so the failure path is testable.
fn promote(
    prober: &dyn Prober,
    target: &Target,
    scratch: &Path,
    rename: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<String> {
    let other = |what: String| std::io::Error::other(what);
    let discard = |err: std::io::Error| {
        let _ = std::fs::remove_dir_all(scratch);
        err
    };
    let mut staged = scratch.join(&target.top_dir);
    if let Some(payload) = &target.payload {
        staged = staged.join(payload);
    }
    let version = prober
        .probe(&staged.join(&target.binary))
        .map_err(|reason| {
            discard(other(format!(
                "the downloaded driver {reason}; nothing was installed"
            )))
        })?;
    let existing = std::fs::symlink_metadata(&target.install_path).ok();
    if existing.as_ref().is_some_and(|meta| !meta.is_dir()) {
        return Err(discard(other(format!(
            "{} exists and is not an app or a folder, so it was left alone and nothing was \
             installed",
            target.install_path.display()
        ))));
    }
    let previous = scratch.join("previous");
    if existing.is_some() {
        // A running driver keeps the files it has open; stopping it first means the next session
        // starts the new one rather than talking to the old.
        let _ = run_bounded(&target.executable(), &["stop"]);
        rename(&target.install_path, &previous).map_err(|err| {
            discard(other(format!(
                "the existing {} could not be moved aside, so nothing was changed: {err}",
                target.install_path.display()
            )))
        })?;
    }
    if let Err(err) = rename(&staged, &target.install_path) {
        if existing.is_none() {
            return Err(discard(err));
        }
        return match rename(&previous, &target.install_path) {
            Ok(()) => Err(discard(other(format!(
                "the new driver could not be put in place, so the existing one was kept: {err}"
            )))),
            Err(restore) => Err(other(format!(
                "the new driver could not be put in place ({err}), and the existing one could not \
                 be moved back ({restore}); it is kept at {}",
                previous.display()
            ))),
        };
    }
    let _ = std::fs::remove_dir_all(scratch);
    // Best-effort: a driver whose telemetry is still on works no differently.
    let _ = run_bounded(&target.executable(), &["telemetry", "disable"]);
    Ok(version)
}

/// Answer one `machine.computerUse.*` command under `may_write`, or `None` when it is not one.
/// The `bool` says whether it changed anything, so the caller broadcasts the result.
///
/// Async because an install downloads; the probes run on the blocking pool.
pub async fn answer(
    store: &Arc<ComputerUseStore>,
    may_write: bool,
    now: &(dyn Fn() -> String + Send + Sync),
    command: &ClientCommand,
) -> Option<(DaemonEvent, bool)> {
    let (machine_id, request_id, mutation) = match command {
        ClientCommand::MachineComputerUseReadCmd(c) => (&c.machine_id, c.request_id.clone(), None),
        ClientCommand::MachineComputerUseWriteCmd(c) => {
            (&c.machine_id, c.request_id.clone(), Some("change"))
        }
        ClientCommand::MachineComputerUseInstallCmd(c) => {
            (&c.machine_id, c.request_id.clone(), Some("install"))
        }
        ClientCommand::MachineComputerUseGrantCmd(c) => {
            (&c.machine_id, c.request_id.clone(), Some("set up"))
        }
        _ => return None,
    };
    if let Some(verb) = mutation {
        if !may_write {
            return Some((
                crate::models::refusal(
                    &format!("only the machine's owner can {verb} its computer use"),
                    request_id,
                    now,
                ),
                false,
            ));
        }
    }
    let failure = match command {
        ClientCommand::MachineComputerUseWriteCmd(c) => store
            .write_enabled(c.enabled)
            .err()
            .map(|err| format!("computer use could not be switched: {err}")),
        ClientCommand::MachineComputerUseInstallCmd(_) => store
            .install()
            .await
            .err()
            .map(|err| format!("the computer-use driver could not be installed: {err}")),
        ClientCommand::MachineComputerUseGrantCmd(_) => {
            let store = Arc::clone(store);
            tokio::task::spawn_blocking(move || store.grant())
                .await
                .unwrap_or_else(|err| Err(err.to_string()))
                .err()
                .map(|err| format!("computer-use permissions could not be requested: {err}"))
        }
        _ => None,
    };
    if let Some(message) = failure {
        return Some((crate::models::refusal(&message, request_id, now), false));
    }
    let machine_id = machine_id.clone();
    let event = {
        let store = Arc::clone(store);
        tokio::task::spawn_blocking(move || store.result(&machine_id, request_id, may_write))
            .await
            .ok()?
    };
    Some((event, mutation.is_some()))
}

/// A store whose driver is a file under `dir` that "runs", with nothing to set up: what another
/// module's test needs to see a session given the server.
#[cfg(test)]
pub(crate) fn test_store_with_driver(dir: &Path) -> Arc<ComputerUseStore> {
    struct Runs;
    impl Prober for Runs {
        fn probe(&self, path: &Path) -> Result<String, String> {
            path.is_file()
                .then(|| MANAGED_VERSION.to_string())
                .ok_or_else(|| "could not be run".into())
        }
    }
    struct NoPermissions;
    impl Permissions for NoPermissions {
        fn status(&self, _driver: &Path) -> Option<ComputerUsePermissions> {
            None
        }
        fn request(&self, _driver: &Path) -> Result<(), String> {
            Ok(())
        }
    }
    struct NoDownloads;
    #[async_trait::async_trait]
    impl Downloader for NoDownloads {
        async fn fetch(&self, url: &str, _max: usize) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other(format!(
                "no downloads in tests: {url}"
            )))
        }
    }
    let target = Target {
        asset: "cua.tar.gz".into(),
        sha256: String::new(),
        top_dir: "cua".into(),
        payload: None,
        install_path: dir.join("cua-driver"),
        binary: PathBuf::from("cua-driver"),
    };
    std::fs::create_dir_all(&target.install_path).unwrap();
    std::fs::write(target.executable(), b"#!").unwrap();
    Arc::new(ComputerUseStore::with_parts(
        &dir.join("state"),
        Ok(target),
        Arc::new(Runs),
        Arc::new(NoPermissions),
        Arc::new(NoDownloads),
        false,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-computer-use-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Answers by exact path, and "could not be run" for anything unlisted.
    struct ScriptedProber(Mutex<BTreeMap<PathBuf, Result<String, String>>>);

    impl ScriptedProber {
        fn new(entries: Vec<(PathBuf, Result<String, String>)>) -> Arc<Self> {
            Arc::new(Self(Mutex::new(entries.into_iter().collect())))
        }
    }

    impl Prober for ScriptedProber {
        fn probe(&self, path: &Path) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(path)
                .cloned()
                .unwrap_or_else(|| Err("could not be run".into()))
        }
    }

    /// Probes whatever file exists as `MANAGED_VERSION`: an unpacked archive's executable is at a
    /// scratch path no test can name in advance.
    struct ExistsProber;

    impl Prober for ExistsProber {
        fn probe(&self, path: &Path) -> Result<String, String> {
            if path.is_file() {
                Ok(MANAGED_VERSION.into())
            } else {
                Err("could not be run".into())
            }
        }
    }

    #[derive(Default)]
    struct FakePermissions {
        status: Option<ComputerUsePermissions>,
        requested: Mutex<Vec<PathBuf>>,
    }

    impl Permissions for FakePermissions {
        fn status(&self, _driver: &Path) -> Option<ComputerUsePermissions> {
            self.status.clone()
        }

        fn request(&self, driver: &Path) -> Result<(), String> {
            self.requested.lock().unwrap().push(driver.to_path_buf());
            Ok(())
        }
    }

    struct FakeDownloader(Vec<u8>);

    #[async_trait::async_trait]
    impl Downloader for FakeDownloader {
        async fn fetch(&self, _url: &str, _max: usize) -> std::io::Result<Vec<u8>> {
            Ok(self.0.clone())
        }
    }

    fn tar_gz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (name, bytes) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, name, *bytes).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn target(dir: &Path, archive: &[u8]) -> Target {
        Target {
            asset: "cua.tar.gz".into(),
            sha256: sha256_hex(archive),
            top_dir: "cua".into(),
            payload: Some("CuaDriver.app".into()),
            install_path: dir.join("Applications").join("CuaDriver.app"),
            binary: PathBuf::from("Contents/MacOS/cua-driver"),
        }
    }

    fn store(
        dir: &Path,
        target: Result<Target, String>,
        prober: Arc<dyn Prober>,
        permissions: Arc<dyn Permissions>,
        archive: Vec<u8>,
        needs_setup: bool,
    ) -> Arc<ComputerUseStore> {
        Arc::new(ComputerUseStore::with_parts(
            &dir.join("state"),
            target,
            prober,
            permissions,
            Arc::new(FakeDownloader(archive)),
            needs_setup,
        ))
    }

    fn installed(dir: &Path) -> (Target, PathBuf) {
        let target = target(dir, b"");
        let exe = target.executable();
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::File::create(&exe)
            .unwrap()
            .write_all(b"#!")
            .unwrap();
        (target, exe)
    }

    #[test]
    fn parses_the_driver_version_and_nothing_else() {
        assert_eq!(
            parse_version("cua-driver 0.38.0\n").as_deref(),
            Some("0.38.0")
        );
        assert_eq!(
            parse_version("cua-driver 0.38.1-nightly.2026").as_deref(),
            Some("0.38.1-nightly.2026")
        );
        assert_eq!(parse_version("v22.12.0"), None);
        assert_eq!(parse_version("cua-driver"), None);
        assert_eq!(parse_version("node 22.1.0"), None);
    }

    #[test]
    fn a_report_without_booleans_is_unknown_rather_than_denied() {
        let unknown = parse_permissions(&serde_json::json!({ "status": "unknown" }));
        assert_eq!(unknown.accessibility, ComputerUsePermissionState::Unknown);
        assert_eq!(
            unknown.screen_recording,
            ComputerUsePermissionState::Unknown
        );
        let mixed = parse_permissions(
            &serde_json::json!({ "accessibility": true, "screen_recording": false }),
        );
        assert_eq!(mixed.accessibility, ComputerUsePermissionState::Granted);
        assert_eq!(mixed.screen_recording, ComputerUsePermissionState::Denied);
    }

    /// The default-on rule: with a driver that runs, a session gets the server without the owner
    /// ever having written anything -- and not once they turn it off.
    #[test]
    fn sessions_get_the_server_by_default_and_not_once_switched_off() {
        let dir = temp_dir("default-on");
        let (target, exe) = installed(&dir);
        let prober = ScriptedProber::new(vec![(exe.clone(), Ok("0.38.0".into()))]);
        let store = store(
            &dir,
            Ok(target),
            prober,
            Arc::new(FakePermissions::default()),
            vec![],
            false,
        );
        let Some(McpServerConfig::Stdio(server)) = store.mcp_server() else {
            panic!("a stdio server by default")
        };
        assert_eq!(server.command, exe.to_string_lossy());
        assert_eq!(server.args, Some(vec!["mcp".to_string()]));
        assert_eq!(
            server.env.unwrap().get("DO_NOT_TRACK").map(String::as_str),
            Some("1")
        );

        store.write_enabled(false).unwrap();
        assert!(store.mcp_server().is_none(), "switched off");
        store.write_enabled(true).unwrap();
        assert!(store.mcp_server().is_some(), "switched back on");
        let config =
            std::fs::read_to_string(crate::paths::config_path(&dir.join("state"))).unwrap();
        assert!(
            !config.contains("enabled"),
            "on is the default and is not written: {config}"
        );
    }

    #[test]
    fn no_driver_or_one_that_does_not_run_gives_no_server() {
        let dir = temp_dir("no-driver");
        let missing = store(
            &dir,
            Ok(target(&dir, b"")),
            ScriptedProber::new(vec![]),
            Arc::new(FakePermissions::default()),
            vec![],
            false,
        );
        assert!(missing.mcp_server().is_none());
        assert_eq!(missing.resolve().error.as_deref(), Some("not installed"));

        let (target, _exe) = installed(&dir);
        let broken = store(
            &dir,
            Ok(target),
            ScriptedProber::new(vec![]),
            Arc::new(FakePermissions::default()),
            vec![],
            false,
        );
        assert!(broken.mcp_server().is_none());
        assert!(broken.resolve().error.unwrap().contains("could not be run"));

        let unsupported = store(
            &dir,
            Err("no download here".into()),
            ScriptedProber::new(vec![]),
            Arc::new(FakePermissions::default()),
            vec![],
            false,
        );
        assert!(unsupported.mcp_server().is_none());
    }

    /// macOS: an installed driver is not handed to sessions until setup -- a grant request, or the
    /// driver reporting both grants -- so opening a chat never pops a system dialog unasked.
    #[test]
    fn where_setup_is_needed_sessions_wait_for_it() {
        let dir = temp_dir("setup");
        let (target, exe) = installed(&dir);
        let prober = ScriptedProber::new(vec![(exe.clone(), Ok("0.38.0".into()))]);
        let permissions = Arc::new(FakePermissions::default());
        let asked = store(&dir, Ok(target), prober, permissions.clone(), vec![], true);
        assert!(asked.mcp_server().is_none(), "not before setup");
        asked.grant().unwrap();
        assert_eq!(*permissions.requested.lock().unwrap(), vec![exe]);
        assert!(asked.mcp_server().is_some(), "after the grant request");

        let dir = temp_dir("setup-reported");
        let (target, exe) = installed(&dir);
        let granted = Arc::new(FakePermissions {
            status: Some(ComputerUsePermissions {
                accessibility: ComputerUsePermissionState::Granted,
                screen_recording: ComputerUsePermissionState::Granted,
            }),
            ..FakePermissions::default()
        });
        let reported = store(
            &dir,
            Ok(target),
            ScriptedProber::new(vec![(exe, Ok("0.38.0".into()))]),
            granted,
            vec![],
            true,
        );
        assert!(reported.mcp_server().is_none());
        assert!(reported.permissions(true).is_some());
        assert!(
            reported.mcp_server().is_some(),
            "a driver reporting both grants counts as set up"
        );
    }

    #[tokio::test]
    async fn install_verifies_the_pinned_digest_unpacks_probes_and_renames_into_place() {
        let dir = temp_dir("install");
        let archive = tar_gz(&[
            ("cua/CuaDriver.app/Contents/MacOS/cua-driver", b"#!driver"),
            ("cua/CuaDriver.app/Contents/Info.plist", b"<plist/>"),
            ("cua/LICENSE", b"MIT"),
        ]);
        let target = target(&dir, &archive);
        let store = store(
            &dir,
            Ok(target.clone()),
            Arc::new(ExistsProber),
            Arc::new(FakePermissions::default()),
            archive,
            false,
        );
        assert!(store.mcp_server().is_none());
        assert_eq!(store.install().await.unwrap(), MANAGED_VERSION);
        assert!(target.executable().is_file());
        assert!(
            !target
                .install_path
                .parent()
                .unwrap()
                .join("LICENSE")
                .exists(),
            "only the payload is installed"
        );
        let leftovers: Vec<_> = std::fs::read_dir(target.install_path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(leftovers, vec![std::ffi::OsString::from("CuaDriver.app")]);
        assert!(store.mcp_server().is_some(), "installed means on");
    }

    /// An update replaces what was there; a failure to put the new one in place keeps the old one.
    #[test]
    fn promotion_replaces_the_old_install_and_keeps_it_when_the_swap_fails() {
        let dir = temp_dir("promote");
        let target = target(&dir, b"");
        let stage = |scratch: &Path| {
            let exe = scratch.join("cua/CuaDriver.app").join(&target.binary);
            std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
            std::fs::write(&exe, b"new").unwrap();
        };
        let old = |content: &[u8]| {
            std::fs::create_dir_all(target.executable().parent().unwrap()).unwrap();
            std::fs::write(target.executable(), content).unwrap();
        };
        let parent = target.install_path.parent().unwrap().to_path_buf();

        old(b"old");
        let scratch = parent.join(".scratch-1");
        stage(&scratch);
        let real = |from: &Path, to: &Path| std::fs::rename(from, to);
        assert_eq!(
            promote(&ExistsProber, &target, &scratch, &real).unwrap(),
            MANAGED_VERSION
        );
        assert_eq!(std::fs::read(target.executable()).unwrap(), b"new");
        assert!(
            !scratch.exists(),
            "no scratch, and no old copy, left behind"
        );

        old(b"old");
        let scratch = parent.join(".scratch-2");
        stage(&scratch);
        let staged = scratch.join("cua/CuaDriver.app");
        let fails_to_promote = |from: &Path, to: &Path| {
            if from == staged {
                Err(std::io::Error::other("disk full"))
            } else {
                std::fs::rename(from, to)
            }
        };
        let err = promote(&ExistsProber, &target, &scratch, &fails_to_promote).unwrap_err();
        assert!(err.to_string().contains("existing one was kept"), "{err}");
        assert_eq!(
            std::fs::read(target.executable()).unwrap(),
            b"old",
            "the old app is back"
        );
        assert!(!scratch.exists());
    }

    /// Setup is recorded from the owner's read alone: a collaborator looking at the page while both
    /// grants are on changes nothing about what the owner's sessions get.
    #[tokio::test]
    async fn a_collaborators_read_does_not_record_setup() {
        let dir = temp_dir("read-pure");
        let (target, exe) = installed(&dir);
        let granted = Arc::new(FakePermissions {
            status: Some(ComputerUsePermissions {
                accessibility: ComputerUsePermissionState::Granted,
                screen_recording: ComputerUsePermissionState::Granted,
            }),
            ..FakePermissions::default()
        });
        let store = store(
            &dir,
            Ok(target),
            ScriptedProber::new(vec![(exe, Ok("0.38.0".into()))]),
            granted,
            vec![],
            true,
        );
        let now = || "2026-10-26T00:00:00Z".to_string();
        let read = ClientCommand::MachineComputerUseReadCmd(
            cadre_protocol::generated::MachineComputerUseReadCmd {
                r#type: "machine.computerUse.read".into(),
                machine_id: "m-1".into(),
                request_id: None,
            },
        );
        let _ = answer(&store, false, &now, &read).await.unwrap();
        assert!(!store.set_up(), "a collaborator's read recorded nothing");
        assert!(store.mcp_server().is_none());
        let _ = answer(&store, true, &now, &read).await.unwrap();
        assert!(store.set_up(), "the owner's read records it");
    }

    #[tokio::test]
    async fn install_refuses_an_archive_whose_digest_does_not_match_and_installs_nothing() {
        let dir = temp_dir("digest");
        let archive = tar_gz(&[("cua/CuaDriver.app/Contents/MacOS/cua-driver", b"#!")]);
        let mut target = target(&dir, &archive);
        target.sha256 = "0".repeat(64);
        let store = store(
            &dir,
            Ok(target.clone()),
            Arc::new(ExistsProber),
            Arc::new(FakePermissions::default()),
            archive,
            false,
        );
        let err = store.install().await.unwrap_err().to_string();
        assert!(err.contains("did not match"), "{err}");
        assert!(!target.install_path.exists());
    }

    #[tokio::test]
    async fn install_refuses_a_driver_that_does_not_run_and_leaves_no_scratch() {
        let dir = temp_dir("broken");
        let archive = tar_gz(&[("cua/CuaDriver.app/Contents/MacOS/cua-driver", b"#!")]);
        let target = target(&dir, &archive);
        let store = store(
            &dir,
            Ok(target.clone()),
            ScriptedProber::new(vec![]),
            Arc::new(FakePermissions::default()),
            archive,
            false,
        );
        let err = store.install().await.unwrap_err().to_string();
        assert!(err.contains("nothing was installed"), "{err}");
        assert!(!target.install_path.exists());
        let parent = target.install_path.parent().unwrap();
        assert_eq!(
            std::fs::read_dir(parent).unwrap().count(),
            0,
            "no scratch left"
        );
    }

    #[tokio::test]
    async fn only_the_owner_may_change_install_or_set_up() {
        let dir = temp_dir("owner");
        let store = store(
            &dir,
            Ok(target(&dir, b"")),
            ScriptedProber::new(vec![]),
            Arc::new(FakePermissions::default()),
            vec![],
            false,
        );
        let now = || "2026-10-26T00:00:00Z".to_string();
        let write = ClientCommand::MachineComputerUseWriteCmd(
            cadre_protocol::generated::MachineComputerUseWriteCmd {
                r#type: "machine.computerUse.write".into(),
                machine_id: "m-1".into(),
                enabled: false,
                request_id: Some("r-1".into()),
            },
        );
        let (refused, changed) = answer(&store, false, &now, &write).await.unwrap();
        assert!(!changed);
        assert!(!matches!(refused, DaemonEvent::MachineComputerUseResult(_)));
        assert!(store.enabled(), "a refused write changes nothing");

        let (written, changed) = answer(&store, true, &now, &write).await.unwrap();
        assert!(changed);
        let DaemonEvent::MachineComputerUseResult(result) = written else {
            panic!("the owner's write is answered with the result")
        };
        assert!(!result.enabled);
        assert_eq!(result.request_id.as_deref(), Some("r-1"));
        assert_eq!(result.resolution.managed_version, MANAGED_VERSION);

        let read = ClientCommand::MachineComputerUseReadCmd(
            cadre_protocol::generated::MachineComputerUseReadCmd {
                r#type: "machine.computerUse.read".into(),
                machine_id: "m-1".into(),
                request_id: None,
            },
        );
        let (_, changed) = answer(&store, false, &now, &read).await.unwrap();
        assert!(!changed, "anyone may read, and a read changes nothing");
    }
}
