//! Which Node.js this daemon runs a plugin's background service with.
//!
//! CADRE ships no Node. Almost everyone who runs it already has one -- Claude Code needs it -- so
//! the runtime is *found*, in this order, and the first acceptable one wins:
//!
//! 1. **Configured.** `config.json`'s `node.path`, when the person named one in Settings. Reported
//!    with its probe outcome and skipped when it does not run or is too old -- never run blind,
//!    and never silently replaced by something else without the Settings page saying so.
//! 2. **System.** `node` on the daemon's `PATH`, plus the handful of directories a GUI-launched
//!    process on macOS does not have on it (Homebrew, `/usr/local/bin`, Volta, nvm's newest).
//! 3. **Managed.** The runtime [`NodeRuntimeStore::install`] downloaded into
//!    `<state_dir>/node/<dist>/` because the person clicked "Download" in Settings.
//!
//! The shape is Zed's `NodeRuntime` (`crates/node_runtime`): the same three sources, the same
//! `node --version` probe with a minimum major, the same "unavailable, and here is why" as a
//! first-class answer. The one deliberate difference is that Zed downloads on its own and this
//! does not: nothing here fetches anything a person did not ask for.
//!
//! Every candidate is **probed** -- run with `--version` under a deadline -- rather than trusted by
//! its file name, because a stale nvm shim, a Homebrew stub whose `libnode.dylib` was upgraded
//! away, or a half-extracted download all *look* like Node and none of them will run a service.
//! The probe is what turns "the file exists" into "this will work", and a probe failure is text
//! the Settings page can show.
//!
//! `CADRE_PLUGIN_NODE` short-circuits all of it. It is the dev/test override the supervisor's tests
//! use to point at a scripted stand-in, and nothing in the product sets it any more.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, MachineNodeResult, NodeRuntimeLocated, NodeRuntimeResolution,
    NodeRuntimeResolutionConfigured, NodeRuntimeSource,
};

use crate::http::{DaemonHttpTransport, DownloadLimits};
use crate::plugins::unpack::{unpack_archive_with, ArchiveKind, LinkPolicy, MAX_UNPACKED_BYTES};

/// The Node a download installs. Matches what `pack-sidecar.mjs` used to bundle, so a machine that
/// downloads gets exactly the runtime the Asset Studio service was tested against.
pub const MANAGED_VERSION: &str = "22.12.0";
/// The oldest major the service is known to run on. `sharp`'s prebuilt binding needs 18.17; 22 is
/// where the test matrix starts.
pub const MIN_MAJOR: u64 = 22;
/// How long a `node --version` may take before it is declared not to work. Generous for a cold
/// disk, tight enough that a wedged shim cannot hold `machine.node.read` for long.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a resolution is reused before the candidates are probed again. Long enough that a
/// service spawn and the Settings page reading a moment later share one round of probes; short
/// enough that a Node installed a minute ago is seen without a restart.
const CACHE_TTL: Duration = Duration::from_secs(30);
/// A Node archive is ~30 MiB; this is room for a future release, not for a mistaken URL.
const MAX_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;
const MAX_SHASUMS_BYTES: usize = 64 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DIST_BASE: &str = "https://nodejs.org/dist";

/// Run one candidate and report the version it printed, or why it could not be used.
///
/// A trait rather than a function so the resolution logic is testable without a Node on the test
/// machine -- and so the tests can say "this path is too old" or "this path hangs" by fiat.
pub trait Prober: Send + Sync {
    /// `Ok(version)` with the `v` stripped -- `22.12.0` -- or `Err(reason)`.
    fn probe(&self, path: &Path) -> Result<String, String>;
}

/// The real prober: `<path> --version`, under [`PROBE_TIMEOUT`], with no console window.
#[derive(Debug, Default)]
pub struct ProcessProber;

impl Prober for ProcessProber {
    fn probe(&self, path: &Path) -> Result<String, String> {
        let mut command = std::process::Command::new(path);
        command
            .arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW, for the reason `machine_name::probe_hostname` gives: this runs in
            // the daemon, which a GUI launch gives no console.
            use std::os::windows::process::CommandExt as _;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("could not run it: {err}"))?;
        let started = Instant::now();
        // `std::process` has no `wait_timeout`; poll rather than block, so a shim that hangs
        // cannot hang the resolution with it.
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if started.elapsed() >= PROBE_TIMEOUT => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "did not answer `--version` within {}s",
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
            return Err(format!("`--version` exited with {status}"));
        }
        parse_version(&stdout).ok_or_else(|| {
            format!(
                "`--version` printed {:?}, not a Node version",
                stdout.trim()
            )
        })
    }
}

/// `v22.12.0\n` -> `22.12.0`. Lenient about a missing `v` and trailing text; strict that it starts
/// with `MAJOR.MINOR.PATCH`.
#[must_use]
pub fn parse_version(printed: &str) -> Option<String> {
    let trimmed = printed.trim().trim_start_matches('v');
    let version: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let mut parts = version.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some(format!("{major}.{minor}.{patch}"))
}

fn major_of(version: &str) -> u64 {
    version
        .split('.')
        .next()
        .and_then(|major| major.parse().ok())
        .unwrap_or(0)
}

/// Probe, then apply the minimum: an old Node is a different sentence from a broken one.
fn acceptable(prober: &dyn Prober, path: &Path) -> Result<String, String> {
    let version = prober.probe(path)?;
    if major_of(&version) < MIN_MAJOR {
        return Err(format!(
            "is Node v{version}; v{MIN_MAJOR} or newer is needed"
        ));
    }
    Ok(version)
}

/// The directories `node` is looked for in beyond `PATH`, cheapest first.
///
/// These are the places a person's shell has on its `PATH` and a Finder- or Explorer-launched
/// process does not: Homebrew's two prefixes, the system prefix, Volta, and nvm -- whose `node` is
/// not on any `PATH` until a shell sources `nvm.sh`, so its newest installed version is scanned for.
pub fn extra_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ];
    if let Some(home) = home {
        dirs.push(home.join(".volta").join("bin"));
        if let Ok(entries) = std::fs::read_dir(home.join(".nvm").join("versions").join("node")) {
            let mut versions: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .collect();
            // `v22.12.0` sorts after `v20.9.0` textually only by luck of the major's width; sort by
            // the parsed version so the newest is tried first.
            versions.sort_by_key(|dir| {
                let name = dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let parsed = parse_version(&name).unwrap_or_default();
                let mut parts = parsed.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
                std::cmp::Reverse((
                    parts.next().unwrap_or(0),
                    parts.next().unwrap_or(0),
                    parts.next().unwrap_or(0),
                ))
            });
            dirs.extend(versions.into_iter().map(|dir| dir.join("bin")));
        }
        #[cfg(windows)]
        {
            // Volta and nvm-windows keep their shims under the profile; Node's own installer is
            // already on the machine `PATH`.
            dirs.push(home.join("AppData").join("Local").join("Volta").join("bin"));
        }
    }
    dirs
}

/// Every `node` executable the system lookup would try, in order, without probing any.
///
/// `extra` is the scan set beyond `PATH` -- [`extra_dirs`] in production. **A parameter rather than
/// a call**, because those directories are absolute and a few of them exist on most Unix machines:
/// a test that says "this machine has no Node" by handing over an empty `PATH` was still finding
/// `/usr/bin/node` wherever one happened to be installed. It passed on Windows and on a CI runner
/// with no system Node, and failed on the runner beside it -- a coin flip on which host in a
/// self-hosted pool took the job, which is not a property a test may have.
#[must_use]
pub fn system_candidates(path_var: Option<&std::ffi::OsStr>, extra: &[PathBuf]) -> Vec<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["node.exe", "node.cmd"]
    } else {
        &["node"]
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    let dirs = path_var
        .map(|value| std::env::split_paths(value).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .chain(extra.iter().cloned());
    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() && seen.insert(candidate.clone()) {
                out.push(candidate);
            }
        }
    }
    out
}

/// `(os, arch)` as nodejs.org spells them, or why this machine has no download.
fn dist_target() -> Result<(&'static str, &'static str), String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "win",
        other => return Err(format!("nodejs.org publishes no build for {other}")),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => return Err(format!("nodejs.org publishes no build for {other}")),
    };
    Ok((os, arch))
}

/// `node-v22.12.0-darwin-arm64` -- the directory nodejs.org's archive unpacks to, and the name the
/// managed install keeps so a person can see what it is.
#[must_use]
pub fn managed_dist_name(os: &str, arch: &str) -> String {
    format!("node-v{MANAGED_VERSION}-{os}-{arch}")
}

/// Where the managed install's `node` binary sits, given the install directory.
#[must_use]
pub fn managed_binary(install_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        install_dir.join("node.exe")
    } else {
        install_dir.join("bin").join("node")
    }
}

/// Fetches the two files an install needs. A trait so the install path is testable against a
/// served fixture rather than nodejs.org.
///
/// It has grown a second method because the **plugin registry redirects** and nodejs.org does not:
/// see [`Downloader::fetch_following_redirects`].
#[async_trait::async_trait]
pub trait Downloader: Send + Sync {
    async fn fetch(&self, url: &str, max_bytes: usize) -> std::io::Result<Vec<u8>>;

    /// The same `GET`, following a redirect chain rather than reporting the `3xx` as a failure.
    ///
    /// Two methods rather than one, and the split is on purpose. Every caller of [`Self::fetch`]
    /// addresses the bytes directly and a `3xx` there is a misconfiguration worth reporting; the
    /// registry's `…/versions/{v}/download` route answers `302` to a presigned object-store URL by
    /// design, because a presigned URL expires and must not sit inside a cacheable JSON document.
    /// Giving `fetch` the redirect would have made every existing caller start following one, which
    /// nothing asked for.
    ///
    /// # The default implementation, and why it is the right one for a fake
    ///
    /// It delegates to [`Self::fetch`], so an implementation that serves bytes for a URL -- every
    /// test double in this workspace -- needs no second answer to "what is at this URL". The
    /// redirect handling that a real chain needs lives in
    /// [`crate::http::DaemonHttpTransport::download_following_redirects`], which overrides this,
    /// and is tested there against a socket that really answers `302`.
    ///
    /// # Errors
    ///
    /// As [`Self::fetch`], plus whatever the implementation refuses about the chain itself.
    async fn fetch_following_redirects(
        &self,
        url: &str,
        max_bytes: usize,
    ) -> std::io::Result<Vec<u8>> {
        self.fetch(url, max_bytes).await
    }
}

#[async_trait::async_trait]
impl Downloader for DaemonHttpTransport {
    async fn fetch(&self, url: &str, max_bytes: usize) -> std::io::Result<Vec<u8>> {
        self.download(
            url,
            DownloadLimits {
                max_bytes,
                timeout: DOWNLOAD_TIMEOUT,
            },
        )
        .await
    }

    async fn fetch_following_redirects(
        &self,
        url: &str,
        max_bytes: usize,
    ) -> std::io::Result<Vec<u8>> {
        self.download_following_redirects(
            url,
            DownloadLimits {
                max_bytes,
                timeout: DOWNLOAD_TIMEOUT,
            },
        )
        .await
    }
}

/// The scan set beyond `PATH`, asked per resolve. See [`NodeRuntimeStore::extra_dirs`].
pub type ExtraDirs = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// One acceptable Node, and where it came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Located {
    pub path: PathBuf,
    pub version: String,
    pub source: NodeRuntimeSource,
}

impl Located {
    fn to_msg(&self) -> NodeRuntimeLocated {
        NodeRuntimeLocated {
            path: self.path.to_string_lossy().into_owned(),
            version: self.version.clone(),
            source: self.source,
        }
    }
}

/// What the store found, at each of the three places it looks.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Resolution {
    /// What a service spawn runs: the first acceptable of configured, system, managed.
    pub node: Option<Located>,
    /// The configured path and its probe outcome, when one is set.
    pub configured: Option<(PathBuf, Result<String, String>)>,
    pub system: Option<Located>,
    pub system_error: Option<String>,
    pub managed: Option<Located>,
}

impl Resolution {
    #[must_use]
    pub fn to_msg(&self) -> NodeRuntimeResolution {
        NodeRuntimeResolution {
            node: self.node.as_ref().map(Located::to_msg),
            configured: self.configured.as_ref().map(|(path, outcome)| {
                NodeRuntimeResolutionConfigured {
                    path: path.to_string_lossy().into_owned(),
                    version: outcome.as_ref().ok().cloned(),
                    error: outcome.as_ref().err().cloned(),
                }
            }),
            system: self.system.as_ref().map(Located::to_msg),
            system_error: self.system_error.clone(),
            managed: self.managed.as_ref().map(Located::to_msg),
            managed_version: MANAGED_VERSION.to_string(),
            minimum_major: MIN_MAJOR as i64,
        }
    }
}

/// The store: the state directory, the prober, the downloader, and a short-lived cache.
pub struct NodeRuntimeStore {
    state_dir: PathBuf,
    prober: Arc<dyn Prober>,
    downloader: Arc<dyn Downloader>,
    /// `PATH` and the home directory as this daemon sees them. Injected so a test can stage a
    /// directory of stand-ins without touching the process environment.
    path_var: Option<std::ffi::OsString>,
    /// Where else to look for `node` besides `PATH`, asked **per resolve**.
    ///
    /// A closure rather than a stored list, and the difference is not cosmetic: [`extra_dirs`] reads
    /// nvm's version directory, so a Node installed under nvm while the daemon runs must be visible
    /// without a restart. Snapshotting it at construction quietly took that away. (Raised by an
    /// independent review.)
    ///
    /// Injectable because those directories are absolute and a few of them exist on most Unix
    /// hosts -- see [`system_candidates`] for the test this cost.
    extra_dirs: ExtraDirs,
    cache: Mutex<Option<(Instant, Resolution)>>,
    installing: AtomicBool,
    /// Serialises installs; a second click while one runs waits for it rather than racing it.
    install_lock: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for NodeRuntimeStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeRuntimeStore")
            .field("state_dir", &self.state_dir)
            .finish_non_exhaustive()
    }
}

impl NodeRuntimeStore {
    /// The production store: real probes, the daemon's HTTP client, this process's environment.
    #[must_use]
    pub fn new(state_dir: &Path, http: Arc<DaemonHttpTransport>) -> Self {
        let home = cadre_daemon_support::home::home_dir();
        Self::with_parts(
            state_dir,
            Arc::new(ProcessProber),
            http,
            std::env::var_os("PATH"),
            Arc::new(move || extra_dirs(Some(&home))),
        )
    }

    #[must_use]
    pub fn with_parts(
        state_dir: &Path,
        prober: Arc<dyn Prober>,
        downloader: Arc<dyn Downloader>,
        path_var: Option<std::ffi::OsString>,
        extra_dirs: ExtraDirs,
    ) -> Self {
        Self {
            state_dir: state_dir.to_path_buf(),
            prober,
            downloader,
            path_var,
            extra_dirs,
            cache: Mutex::new(None),
            installing: AtomicBool::new(false),
            install_lock: tokio::sync::Mutex::new(()),
        }
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    /// `<state_dir>/node/` -- every managed install lives under here.
    #[must_use]
    pub fn managed_root(&self) -> PathBuf {
        self.state_dir.join("node")
    }

    /// Where this machine's managed install would be, or why there is no download for it.
    pub fn managed_dir(&self) -> Result<PathBuf, String> {
        let (os, arch) = dist_target()?;
        Ok(self.managed_root().join(managed_dist_name(os, arch)))
    }

    /// The Node a service should run right now, or `None` with the resolution saying why.
    ///
    /// Cached for [`CACHE_TTL`]; a write or an install clears the cache. `CADRE_PLUGIN_NODE` wins
    /// outright, unprobed -- it is the test override, and the tests point it at scripts.
    #[must_use]
    pub fn resolve(&self) -> Resolution {
        if let Some(over) = std::env::var_os("CADRE_PLUGIN_NODE") {
            let located = Located {
                path: PathBuf::from(over),
                version: "override".to_string(),
                source: NodeRuntimeSource::Configured,
            };
            return Resolution {
                node: Some(located),
                ..Resolution::default()
            };
        }
        if let Some((at, cached)) = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
        {
            if at.elapsed() < CACHE_TTL {
                return cached.clone();
            }
        }
        let fresh = self.resolve_uncached();
        *self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((Instant::now(), fresh.clone()));
        fresh
    }

    /// Forget the cached resolution, so the next `resolve` probes again.
    pub fn invalidate(&self) {
        *self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    fn resolve_uncached(&self) -> Resolution {
        let mut resolution = Resolution::default();
        let prober = &*self.prober;

        if let Some(path) = crate::paths::read_node_path(&self.state_dir) {
            let path = PathBuf::from(path);
            let outcome = acceptable(prober, &path);
            if let Ok(version) = &outcome {
                resolution.node = Some(Located {
                    path: path.clone(),
                    version: version.clone(),
                    source: NodeRuntimeSource::Configured,
                });
            }
            resolution.configured = Some((path, outcome));
        }

        // Every system candidate is tried until one is acceptable; the first failure is what is
        // reported when none is, because it is the one the person most likely meant.
        let mut first_error = None;
        let candidates = system_candidates(self.path_var.as_deref(), &(self.extra_dirs)());
        if candidates.is_empty() {
            first_error = Some("no `node` on PATH".to_string());
        }
        for candidate in candidates {
            match acceptable(prober, &candidate) {
                Ok(version) => {
                    resolution.system = Some(Located {
                        path: candidate,
                        version,
                        source: NodeRuntimeSource::System,
                    });
                    first_error = None;
                    break;
                }
                Err(reason) => {
                    first_error.get_or_insert(format!("{} {reason}", candidate.display()));
                }
            }
        }
        resolution.system_error = first_error;

        if let Ok(dir) = self.managed_dir() {
            let binary = managed_binary(&dir);
            if binary.is_file() {
                match acceptable(prober, &binary) {
                    Ok(version) => {
                        resolution.managed = Some(Located {
                            path: binary,
                            version,
                            source: NodeRuntimeSource::Managed,
                        });
                    }
                    Err(reason) => {
                        // A managed install that does not run is nobody's choice and nothing to keep:
                        // removing it is what lets the next Download start clean rather than probe
                        // the same broken files again.
                        eprintln!(
                            "[cadre] the managed Node at {} {reason}; removing it",
                            binary.display()
                        );
                        let _ = std::fs::remove_dir_all(&dir);
                    }
                }
            }
        }

        if resolution.node.is_none() {
            resolution.node = resolution
                .system
                .clone()
                .or_else(|| resolution.managed.clone());
        }
        resolution
    }

    /// Set or clear the configured path, then probe again.
    ///
    /// # Errors
    ///
    /// Whatever [`crate::paths::set_node_path`] returns.
    pub fn write(&self, path: Option<&str>, expected: Option<&str>) -> std::io::Result<()> {
        crate::paths::set_node_path(&self.state_dir, path, expected)?;
        self.invalidate();
        Ok(())
    }

    #[must_use]
    pub fn installing(&self) -> bool {
        self.installing.load(Ordering::SeqCst)
    }

    /// Download and install the managed Node, then probe again.
    ///
    /// Fetches the archive and `SHASUMS256.txt` from nodejs.org, checks the archive's digest against
    /// the line naming it, unpacks into a scratch directory beside the target, probes the unpacked
    /// binary, and only then renames the directory into place -- so an interrupted or corrupt
    /// download never leaves something at the managed path that a later resolve would find.
    ///
    /// # Errors
    ///
    /// The download, the digest mismatch, the unpack, or the probe, each as one sentence.
    pub async fn install(&self) -> std::io::Result<Located> {
        let _one_at_a_time = self.install_lock.lock().await;
        self.installing.store(true, Ordering::SeqCst);
        let outcome = self.install_inner().await;
        self.installing.store(false, Ordering::SeqCst);
        self.invalidate();
        outcome
    }

    async fn install_inner(&self) -> std::io::Result<Located> {
        let other = |what: String| std::io::Error::other(what);
        let (os, arch) = dist_target().map_err(other)?;
        let dist = managed_dist_name(os, arch);
        let archive_name = if os == "win" {
            format!("{dist}.zip")
        } else {
            format!("{dist}.tar.gz")
        };
        let base = format!("{DIST_BASE}/v{MANAGED_VERSION}");

        let sums = self
            .downloader
            .fetch(&format!("{base}/SHASUMS256.txt"), MAX_SHASUMS_BYTES)
            .await?;
        let expected = expected_digest(&String::from_utf8_lossy(&sums), &archive_name)
            .ok_or_else(|| other(format!("SHASUMS256.txt does not list {archive_name}")))?;
        let archive = self
            .downloader
            .fetch(&format!("{base}/{archive_name}"), MAX_ARCHIVE_BYTES)
            .await?;
        let actual = sha256_hex(&archive);
        if actual != expected {
            return Err(other(format!(
                "{archive_name} did not match its published SHA-256 (expected {expected}, got {actual}); nothing was installed"
            )));
        }

        let root = self.managed_root();
        let target = root.join(&dist);
        std::fs::create_dir_all(&root)?;
        let scratch = root.join(format!(
            ".unpack-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        let unpacked = tokio::task::spawn_blocking({
            let scratch = scratch.clone();
            let is_zip = os == "win";
            move || -> std::io::Result<()> {
                std::fs::create_dir_all(&scratch)?;
                if is_zip {
                    unpack_zip(&archive, &scratch)
                } else {
                    unpack_tar_gz(&archive, &scratch)
                }
            }
        })
        .await
        .map_err(|err| other(format!("unpacking panicked: {err}")))?;
        if let Err(err) = unpacked {
            let _ = std::fs::remove_dir_all(&scratch);
            return Err(err);
        }

        let staged = scratch.join(&dist);
        let binary = managed_binary(&staged);
        let version = match acceptable(&*self.prober, &binary) {
            Ok(version) => version,
            Err(reason) => {
                let _ = std::fs::remove_dir_all(&scratch);
                return Err(other(format!(
                    "the downloaded Node {reason}; nothing was installed"
                )));
            }
        };
        // Replace whatever was there: a broken install `resolve` has not yet swept, or an older one.
        if target.exists() {
            std::fs::remove_dir_all(&target)?;
        }
        std::fs::rename(&staged, &target)?;
        let _ = std::fs::remove_dir_all(&scratch);
        Ok(Located {
            path: managed_binary(&target),
            version,
            source: NodeRuntimeSource::Managed,
        })
    }
}

/// The digest `SHASUMS256.txt` publishes for `name`: lines are `<hex>  <file>`.
#[must_use]
pub fn expected_digest(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let digest = parts.next()?;
        let file = parts.next()?;
        (file == name && digest.len() == 64).then(|| digest.to_ascii_lowercase())
    })
}

#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest as _, Sha256};
    lower_hex(&Sha256::digest(bytes))
}

/// Lower-case, zero-padded hex of `bytes`: the same text `format!("{:x}", digest)` produced when
/// sha2 0.10's `GenericArray` output implemented `LowerHex`. sha2 0.11's `Array` does not, so the
/// digest call sites that relied on it come through here instead.
#[must_use]
pub fn lower_hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Unpack a `.tar.gz` into `into`, refusing any entry that would land outside it.
fn unpack_tar_gz(bytes: &[u8], into: &Path) -> std::io::Result<()> {
    unpack_managed(bytes, ArchiveKind::TarGz, into)
}

/// Unpack a `.zip` into `into`, refusing any entry that would land outside it.
fn unpack_zip(bytes: &[u8], into: &Path) -> std::io::Result<()> {
    unpack_managed(bytes, ArchiveKind::Zip, into)
}

/// Both of the above, through the daemon's one unpacker ([`crate::plugins::unpack`]).
///
/// There were two unpackers here before this call -- this one and the plugin installer's -- and the
/// refusals they disagreed on were a hole nobody could see from either call site. Consolidating them
/// was meant to unify the *refusals*, not to change what a Node install contains, so this asks for
/// [`LinkPolicy::Create`]: nodejs.org's Unix tarball ships `bin/npm` and `bin/npx` as relative
/// symlinks into `lib/node_modules/npm`, and a managed runtime without them is a Node with no npm --
/// a break that would surface long after this code, the first time anything pointed a tool at it.
/// The links are created only after their targets are proved to resolve inside the unpacked tree,
/// which is the property `tar`'s own `unpack` gave this caller and the reason it was safe.
///
/// A plugin package gets no such permission: [`unpack_archive`](crate::plugins::unpack::unpack_archive)
/// refuses every link, and only this call opts out.
fn unpack_managed(bytes: &[u8], kind: ArchiveKind, into: &Path) -> std::io::Result<()> {
    unpack_archive_with(bytes, kind, into, MAX_UNPACKED_BYTES, LinkPolicy::Create)
        .map(|_written| ())
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))
}

/// The one sentence the supervisor shows when nothing resolves.
pub const NOT_FOUND_MESSAGE: &str =
    "Node.js was not found. Choose or download one in Settings › Connection › Node runtime.";

/// The answer to one `machine.node.*` command, or `None` when it is not one of them -- the shape
/// `crate::machine_name::answer` has, for the reasons it gives. `install` is not answered here: it
/// is asynchronous and the host spawns it (see [`NodeRuntimeStore::install`]).
#[must_use]
pub fn answer(
    store: &NodeRuntimeStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachineNodeReadCmd(cmd) => {
            Some(result(store, &cmd.machine_id, cmd.request_id.clone()))
        }
        ClientCommand::MachineNodeWriteCmd(cmd) => {
            if !may_write {
                return Some(crate::models::refusal(
                    "only the machine's owner can choose its Node runtime",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.write(cmd.path.as_deref(), cmd.expected_version.as_deref()) {
                Ok(()) => Some(result(store, &cmd.machine_id, cmd.request_id.clone())),
                Err(err) if crate::paths::is_stale_model_list(&err) => Some(crate::models::refusal(
                    "this machine's Node path changed while you were editing it, so nothing was saved; \
                     the value on screen has been refreshed, so try again",
                    cmd.request_id.clone(),
                    now,
                )),
                Err(err) => Some(crate::models::refusal(
                    &format!("this machine's Node path could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

/// `machine.node.result` for the resolution as it stands.
#[must_use]
pub fn result(
    store: &NodeRuntimeStore,
    machine_id: &str,
    request_id: Option<String>,
) -> DaemonEvent {
    let resolution = store.resolve();
    let configured = crate::paths::read_node_path(store.state_dir());
    DaemonEvent::MachineNodeResult(MachineNodeResult {
        r#type: MachineNodeResult::TYPE.to_string(),
        machine_id: machine_id.to_string(),
        request_id,
        resolution: resolution.to_msg(),
        version: crate::paths::node_path_version(configured.as_deref()),
        installing: store.installing(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// The text these helpers produce is a wire format: asset digests, scene fingerprints and the
    /// `.sha256` files `cadre daemon` writes are compared against values the TypeScript and the
    /// release tooling computed, so it has to stay byte-identical across the sha2 0.11 bump. These
    /// are NIST's own vectors for "abc" and for the empty message.
    #[test]
    fn sha256_hex_and_lower_hex_keep_the_bytes_they_always_had() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(lower_hex(&[0x00, 0x0f, 0x10, 0xff]), "000f10ff");
        assert_eq!(lower_hex(&[]), "");
    }

    /// Answers by exact path: a version for a good one, an error for a bad one, and "could not run
    /// it" for anything unlisted -- which is what a file that is not Node gets in production too.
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
                .unwrap_or_else(|| Err("could not run it".to_string()))
        }
    }

    /// Serves whatever the test staged, by URL, and records what was asked for.
    struct FakeDownloader {
        files: Mutex<BTreeMap<String, Vec<u8>>>,
        asked: Mutex<Vec<String>>,
    }

    impl FakeDownloader {
        fn new(files: Vec<(String, Vec<u8>)>) -> Arc<Self> {
            Arc::new(Self {
                files: Mutex::new(files.into_iter().collect()),
                asked: Mutex::new(Vec::new()),
            })
        }
    }

    #[async_trait::async_trait]
    impl Downloader for FakeDownloader {
        async fn fetch(&self, url: &str, max_bytes: usize) -> std::io::Result<Vec<u8>> {
            self.asked.lock().unwrap().push(url.to_string());
            let files = self.files.lock().unwrap();
            let body = files
                .get(url)
                .ok_or_else(|| std::io::Error::other(format!("{url} answered HTTP 404")))?;
            if body.len() > max_bytes {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "too large",
                ));
            }
            Ok(body.clone())
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-node-runtime-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"#!/bin/sh\necho v22.12.0\n").unwrap();
    }

    fn node_name() -> &'static str {
        if cfg!(windows) {
            "node.exe"
        } else {
            "node"
        }
    }

    fn store(
        state: &Path,
        prober: Arc<dyn Prober>,
        downloader: Arc<dyn Downloader>,
        path_dirs: &[PathBuf],
    ) -> NodeRuntimeStore {
        let path_var = std::env::join_paths(path_dirs).ok();
        // No home: the extra directories are not part of what these tests stage.
        // No scan set beyond the `PATH` a case states: see `system_candidates`.
        NodeRuntimeStore::with_parts(state, prober, downloader, path_var, Arc::new(Vec::new))
    }

    /// The real prober against the real machine: whatever `node` this test host has on PATH must be
    /// read as a version, and a file that is not Node must be refused with a reason. Passes
    /// vacuously on a host with no Node -- and says so -- rather than pretending.
    #[test]
    fn the_process_prober_reads_a_real_node_and_refuses_a_text_file() {
        let candidates = system_candidates(std::env::var_os("PATH").as_deref(), &extra_dirs(None));
        match candidates.first() {
            Some(node) => {
                let version = ProcessProber
                    .probe(node)
                    .unwrap_or_else(|err| panic!("{}: {err}", node.display()));
                assert!(parse_version(&version).is_some(), "{version}");
            }
            None => eprintln!("no node on this host's PATH; the real probe is not exercised here"),
        }
        let dir = temp_dir("prober-text");
        let text = dir.join("not-node.txt");
        std::fs::write(&text, b"hello").unwrap();
        assert!(ProcessProber.probe(&text).is_err());
    }

    #[test]
    fn parses_what_node_prints() {
        assert_eq!(parse_version("v22.12.0\n").as_deref(), Some("22.12.0"));
        assert_eq!(parse_version("20.9.0").as_deref(), Some("20.9.0"));
        assert_eq!(
            parse_version("v24.11.0-nightly").as_deref(),
            Some("24.11.0")
        );
        assert_eq!(parse_version("node: command not found"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn reads_the_digest_for_exactly_the_named_archive() {
        let sums = "abc  node-v22.12.0-linux-x64.tar.gz\n\
                    0123456789abcdef0123456789abcdef0123456789abcdef0123456789ABCDEF  node-v22.12.0-win-x64.zip\n";
        assert_eq!(
            expected_digest(sums, "node-v22.12.0-win-x64.zip").as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            expected_digest(sums, "node-v22.12.0-linux-x64.tar.gz"),
            None,
            "a malformed digest is not a digest"
        );
        assert_eq!(
            expected_digest(sums, "node-v22.12.0-darwin-arm64.tar.gz"),
            None
        );
    }

    #[test]
    fn a_configured_path_wins_when_it_runs_and_is_new_enough() {
        let state = temp_dir("configured-wins");
        let bin = temp_dir("configured-wins-bin");
        let system = bin.join(node_name());
        touch(&system);
        let mine = state.join("my-node");
        touch(&mine);
        crate::paths::set_node_path(&state, Some(mine.to_str().unwrap()), None).unwrap();
        let prober = ScriptedProber::new(vec![
            (mine.clone(), Ok("23.1.0".to_string())),
            (system.clone(), Ok("22.12.0".to_string())),
        ]);
        let store = store(
            &state,
            prober,
            FakeDownloader::new(vec![]),
            std::slice::from_ref(&bin),
        );
        let resolution = store.resolve();
        assert_eq!(
            resolution.node.as_ref().map(|n| (&n.path, n.source)),
            Some((&mine, NodeRuntimeSource::Configured))
        );
        assert_eq!(
            resolution.configured,
            Some((mine, Ok("23.1.0".to_string())))
        );
        assert_eq!(resolution.system.as_ref().map(|n| &n.path), Some(&system));
        assert_eq!(resolution.system_error, None);
    }

    #[test]
    fn a_configured_path_that_does_not_run_is_reported_and_skipped_never_run() {
        let state = temp_dir("configured-broken");
        let bin = temp_dir("configured-broken-bin");
        let system = bin.join(node_name());
        touch(&system);
        let mine = state.join("stale-shim");
        crate::paths::set_node_path(&state, Some(mine.to_str().unwrap()), None).unwrap();
        let prober = ScriptedProber::new(vec![(system.clone(), Ok("22.12.0".to_string()))]);
        let store = store(&state, prober, FakeDownloader::new(vec![]), &[bin]);
        let resolution = store.resolve();
        // The system Node is what runs...
        assert_eq!(
            resolution.node.as_ref().map(|n| n.source),
            Some(NodeRuntimeSource::System)
        );
        // ...and the configured one is still reported, with why, so Settings can say so.
        assert_eq!(
            resolution.configured,
            Some((mine, Err("could not run it".to_string())))
        );
    }

    #[test]
    fn a_system_node_that_is_too_old_is_named_with_its_version_and_the_next_candidate_is_tried() {
        let state = temp_dir("system-old");
        let old_bin = temp_dir("system-old-a");
        let new_bin = temp_dir("system-old-b");
        let old = old_bin.join(node_name());
        let new = new_bin.join(node_name());
        touch(&old);
        touch(&new);
        let prober = ScriptedProber::new(vec![
            (old.clone(), Ok("18.20.4".to_string())),
            (new.clone(), Ok("22.12.0".to_string())),
        ]);
        let store = store(
            &state,
            prober,
            FakeDownloader::new(vec![]),
            &[old_bin.clone(), new_bin.clone()],
        );
        let resolution = store.resolve();
        assert_eq!(
            resolution.system.as_ref().map(|n| &n.path),
            Some(&new),
            "PATH order, first acceptable wins"
        );
        assert_eq!(resolution.system_error, None);

        // Only the old one on PATH: no node, and the sentence says which and why.
        let store = self::store(
            &state,
            ScriptedProber::new(vec![(old.clone(), Ok("18.20.4".to_string()))]),
            FakeDownloader::new(vec![]),
            &[old_bin],
        );
        let resolution = store.resolve();
        assert_eq!(resolution.node, None);
        assert_eq!(
            resolution.system_error.as_deref(),
            Some(format!("{} is Node v18.20.4; v22 or newer is needed", old.display()).as_str())
        );
    }

    #[test]
    fn nothing_anywhere_is_an_empty_resolution_with_a_reason() {
        let state = temp_dir("nothing");
        let empty = temp_dir("nothing-bin");
        let store = store(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            &[empty],
        );
        let resolution = store.resolve();
        assert_eq!(resolution.node, None);
        assert_eq!(
            resolution.system_error.as_deref(),
            Some("no `node` on PATH")
        );
        assert_eq!(resolution.configured, None);
        assert_eq!(resolution.managed, None);
    }

    /// The same machine, with a `node` in one of the directories the resolver scans **beyond**
    /// `PATH` -- `/usr/bin` on a Unix host that has one installed.
    ///
    /// This is the case that made the test above a coin flip across a self-hosted runner pool: it
    /// said "nothing anywhere" while the scan set still reached whatever the host had. Stated as a
    /// case of its own, both readings are now facts rather than accidents of the machine: an empty
    /// scan set finds nothing, and a populated one finds what is in it and reports why it is
    /// unusable.
    #[test]
    fn a_node_in_a_scanned_directory_beyond_path_is_found_and_reported() {
        let state = temp_dir("scanned-extra");
        let extra = temp_dir("scanned-extra-bin");
        let planted = extra.join(node_name());
        touch(&planted);
        // The prober knows nothing about it, exactly as it knows nothing of a host's own `node`.
        let store = store(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            &[],
        );
        assert_eq!(
            store.resolve().system_error.as_deref(),
            Some("no `node` on PATH"),
            "an empty scan set"
        );

        let with_extra = NodeRuntimeStore::with_parts(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            None,
            Arc::new(move || vec![extra.clone()]),
        );
        assert_eq!(
            with_extra.resolve().system_error.as_deref(),
            Some(format!("{} could not run it", planted.display()).as_str()),
        );
        assert_eq!(
            with_extra.resolve().node,
            None,
            "found is not the same as usable"
        );
    }

    /// The scan set is asked on **every** resolve, not snapshotted at construction.
    ///
    /// `extra_dirs` reads nvm's version directory, so a Node installed under nvm while the daemon
    /// runs has to become visible without a restart. An earlier version of this seam stored the
    /// list once and quietly took that away. (Raised by an independent review.)
    #[test]
    fn the_scan_set_beyond_path_is_asked_on_every_resolve() {
        let state = temp_dir("scan-per-resolve");
        let extra = temp_dir("scan-per-resolve-bin");
        let planted = extra.join(node_name());
        touch(&planted);
        /*
          The **set of directories** is what has to be asked again, not just their contents: what
          changes under a running daemon is a new version directory appearing under
          `~/.nvm/versions/node/`, which `extra_dirs` picks the newest of. So the closure answers
          from a cell this case moves -- a store that asked once would keep the empty answer for
          ever, however many times it re-scanned the directories it had.
        */
        let scan: Arc<Mutex<Vec<PathBuf>>> = Arc::new(Mutex::new(Vec::new()));
        let store = NodeRuntimeStore::with_parts(
            &state,
            ScriptedProber::new(vec![(planted.clone(), Ok("22.12.0".to_string()))]),
            FakeDownloader::new(Vec::new()),
            None,
            Arc::new({
                let scan = Arc::clone(&scan);
                move || scan.lock().unwrap().clone()
            }),
        );
        assert_eq!(store.resolve().node, None, "no directory to look in yet");

        // The directory arrives while the store is alive, as an `nvm install` makes one.
        scan.lock().unwrap().push(extra);
        store.invalidate();
        assert_eq!(
            store.resolve().node.map(|node| (node.path, node.source)),
            Some((planted, NodeRuntimeSource::System)),
        );
    }

    #[test]
    fn the_resolution_is_cached_until_a_write_invalidates_it() {
        let state = temp_dir("cache");
        let bin = temp_dir("cache-bin");
        let system = bin.join(node_name());
        touch(&system);
        let prober = ScriptedProber::new(vec![(system.clone(), Ok("22.12.0".to_string()))]);
        let store = store(
            &state,
            Arc::clone(&prober) as Arc<dyn Prober>,
            FakeDownloader::new(vec![]),
            &[bin],
        );
        assert_eq!(
            store.resolve().node.as_ref().map(|n| n.version.as_str()),
            Some("22.12.0")
        );
        // The world changes under the cache: not seen until something invalidates it.
        prober
            .0
            .lock()
            .unwrap()
            .insert(system.clone(), Ok("24.0.0".to_string()));
        assert_eq!(
            store.resolve().node.as_ref().map(|n| n.version.as_str()),
            Some("22.12.0")
        );
        store.write(None, None).unwrap();
        assert_eq!(
            store.resolve().node.as_ref().map(|n| n.version.as_str()),
            Some("24.0.0")
        );
    }

    #[test]
    fn a_broken_managed_install_is_swept_rather_than_kept() {
        let state = temp_dir("managed-broken");
        let dir = match NodeRuntimeStore::with_parts(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            None,
            Arc::new(Vec::new),
        )
        .managed_dir()
        {
            Ok(dir) => dir,
            Err(_) => return, // no download for this target: nothing to sweep
        };
        let binary = managed_binary(&dir);
        touch(&binary);
        let store = store(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            &[],
        );
        let resolution = store.resolve();
        assert_eq!(resolution.managed, None);
        assert!(!dir.exists(), "a managed Node that does not run is removed");
    }

    /// A tarball with `<dist>/bin/node` in it -- what nodejs.org's archive unpacks to.
    fn tar_gz_with(dist: &str, contents: &[u8]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append_data(&mut header, format!("{dist}/bin/node"), contents)
            .unwrap();
        builder.into_inner().unwrap().finish().unwrap()
    }

    #[cfg(windows)]
    fn zip_with(dist: &str, contents: &[u8]) -> Vec<u8> {
        use std::io::Write as _;
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        writer
            .start_file(
                format!("{dist}/node.exe"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        writer.write_all(contents).unwrap();
        writer.finish().unwrap().into_inner()
    }

    fn archive_for(os: &str, dist: &str, contents: &[u8]) -> (String, Vec<u8>) {
        #[cfg(windows)]
        if os == "win" {
            return (format!("{dist}.zip"), zip_with(dist, contents));
        }
        let _ = os;
        (format!("{dist}.tar.gz"), tar_gz_with(dist, contents))
    }

    #[tokio::test]
    async fn install_verifies_the_digest_unpacks_probes_and_only_then_renames_into_place() {
        let state = temp_dir("install");
        let Ok((os, arch)) = dist_target() else {
            return;
        };
        let dist = managed_dist_name(os, arch);
        let (archive_name, archive) = archive_for(os, &dist, b"fake node");
        let sums = format!("{}  {archive_name}\n", sha256_hex(&archive));
        let base = format!("{DIST_BASE}/v{MANAGED_VERSION}");
        let downloader = FakeDownloader::new(vec![
            (format!("{base}/SHASUMS256.txt"), sums.into_bytes()),
            (format!("{base}/{archive_name}"), archive),
        ]);
        let target = state.join("node").join(&dist);
        let binary = managed_binary(&target);
        // The prober is told about the *staged* path it will be asked about: `<root>/.unpack-*/<dist>/bin/node`.
        // A scripted prober keyed by exact path cannot know the scratch name, so accept by suffix.
        struct SuffixProber;
        impl Prober for SuffixProber {
            fn probe(&self, path: &Path) -> Result<String, String> {
                if path.ends_with(managed_binary(Path::new("x")).strip_prefix("x").unwrap())
                    && path.is_file()
                {
                    Ok("22.12.0".to_string())
                } else {
                    Err("could not run it".to_string())
                }
            }
        }
        let store = NodeRuntimeStore::with_parts(
            &state,
            Arc::new(SuffixProber),
            Arc::clone(&downloader) as Arc<dyn Downloader>,
            None,
            Arc::new(Vec::new),
        );

        let located = store.install().await.unwrap();
        assert_eq!(located.path, binary);
        assert_eq!(located.source, NodeRuntimeSource::Managed);
        assert!(binary.is_file());
        assert_eq!(std::fs::read(&binary).unwrap(), b"fake node");
        let leftovers: Vec<_> = std::fs::read_dir(state.join("node"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".unpack-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no scratch directory survives a successful install"
        );
        assert_eq!(
            downloader.asked.lock().unwrap().len(),
            2,
            "the sums, then the archive"
        );

        // And a resolve now finds it, as managed.
        let resolution = store.resolve();
        assert_eq!(resolution.managed.as_ref().map(|n| &n.path), Some(&binary));
        assert!(!store.installing());
    }

    #[tokio::test]
    async fn install_refuses_an_archive_whose_digest_does_not_match_and_installs_nothing() {
        let state = temp_dir("install-bad-digest");
        let Ok((os, arch)) = dist_target() else {
            return;
        };
        let dist = managed_dist_name(os, arch);
        let (archive_name, archive) = archive_for(os, &dist, b"tampered");
        let base = format!("{DIST_BASE}/v{MANAGED_VERSION}");
        let downloader = FakeDownloader::new(vec![
            (
                format!("{base}/SHASUMS256.txt"),
                format!("{}  {archive_name}\n", "0".repeat(64)).into_bytes(),
            ),
            (format!("{base}/{archive_name}"), archive),
        ]);
        let store = NodeRuntimeStore::with_parts(
            &state,
            ScriptedProber::new(vec![]),
            downloader,
            None,
            Arc::new(Vec::new),
        );
        let err = store.install().await.unwrap_err();
        assert!(
            err.to_string()
                .contains("did not match its published SHA-256"),
            "{err}"
        );
        assert!(!state.join("node").join(&dist).exists());
    }

    #[tokio::test]
    async fn install_refuses_a_download_that_does_not_run_and_installs_nothing() {
        let state = temp_dir("install-bad-binary");
        let Ok((os, arch)) = dist_target() else {
            return;
        };
        let dist = managed_dist_name(os, arch);
        let (archive_name, archive) = archive_for(os, &dist, b"not node");
        let sums = format!("{}  {archive_name}\n", sha256_hex(&archive));
        let base = format!("{DIST_BASE}/v{MANAGED_VERSION}");
        let downloader = FakeDownloader::new(vec![
            (format!("{base}/SHASUMS256.txt"), sums.into_bytes()),
            (format!("{base}/{archive_name}"), archive),
        ]);
        // Nothing is acceptable to this prober.
        let store = NodeRuntimeStore::with_parts(
            &state,
            ScriptedProber::new(vec![]),
            downloader,
            None,
            Arc::new(Vec::new),
        );
        let err = store.install().await.unwrap_err();
        assert!(
            err.to_string()
                .contains("the downloaded Node could not run it"),
            "{err}"
        );
        assert!(!state.join("node").join(&dist).exists());
        let leftovers: Vec<_> = std::fs::read_dir(state.join("node"))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftovers.is_empty(),
            "the scratch directory is removed on refusal"
        );
    }

    #[test]
    fn answers_read_and_write_and_refuses_a_stale_write() {
        let state = temp_dir("answer");
        let store = store(
            &state,
            ScriptedProber::new(vec![]),
            FakeDownloader::new(vec![]),
            &[],
        );
        let now = || "2026-09-04T00:00:00Z".to_string();
        let read =
            ClientCommand::MachineNodeReadCmd(cadre_protocol::generated::MachineNodeReadCmd {
                r#type: "machine.node.read".to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("r-1".to_string()),
            });
        let Some(DaemonEvent::MachineNodeResult(result)) = answer(&store, true, &now, &read) else {
            panic!("a read is answered")
        };
        assert_eq!(result.machine_id, "m-1");
        assert_eq!(result.request_id.as_deref(), Some("r-1"));
        assert_eq!(result.resolution.node, None);
        assert_eq!(result.resolution.managed_version, MANAGED_VERSION);
        let version = result.version;

        let write = |path: Option<&str>, expected: Option<&str>| {
            ClientCommand::MachineNodeWriteCmd(cadre_protocol::generated::MachineNodeWriteCmd {
                r#type: "machine.node.write".to_string(),
                machine_id: "m-1".to_string(),
                path: path.map(str::to_string),
                expected_version: expected.map(str::to_string),
                request_id: Some("r-2".to_string()),
            })
        };
        let Some(DaemonEvent::MachineNodeResult(written)) = answer(
            &store,
            true,
            &now,
            &write(Some("/opt/node"), Some(&version)),
        ) else {
            panic!()
        };
        assert_eq!(
            written
                .resolution
                .configured
                .as_ref()
                .map(|c| c.path.as_str()),
            Some("/opt/node")
        );
        assert_ne!(written.version, version);
        assert_eq!(
            crate::paths::read_node_path(&state).as_deref(),
            Some("/opt/node")
        );

        // The token from before the write no longer describes the file: refused, nothing changed.
        let Some(DaemonEvent::SessionEvent(refused)) = answer(
            &store,
            true,
            &now,
            &write(Some("/elsewhere"), Some(&version)),
        ) else {
            panic!()
        };
        assert!(refused.event.data.unwrap()["message"]
            .as_str()
            .unwrap()
            .contains("changed while you were editing"));
        assert_eq!(
            crate::paths::read_node_path(&state).as_deref(),
            Some("/opt/node")
        );

        // Not the owner: refused before anything is read or written.
        let Some(DaemonEvent::SessionEvent(refused)) =
            answer(&store, false, &now, &write(None, None))
        else {
            panic!()
        };
        assert!(refused.event.data.unwrap()["message"]
            .as_str()
            .unwrap()
            .contains("owner"));
        assert_eq!(
            crate::paths::read_node_path(&state).as_deref(),
            Some("/opt/node")
        );
    }
}
