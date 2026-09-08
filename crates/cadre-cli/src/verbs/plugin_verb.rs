//! `cadre plugin pack | install | list` — the developer's route into the package installer.
//!
//! A plugin is a directory: `manifest.json`, `frame/<contribution>.html`, an optional `service/`
//! and an optional `icon.svg`/`icon.png`. The daemon can already install one from an archive, a
//! directory or a URL, and the Plugin Store can drive it; what was missing is a command line, which
//! is what somebody writing a plugin actually has.
//!
//! # Nothing here re-decides what a package is
//!
//! `pack` validates through the **daemon's own** [`read_manifest`] and [`validate_package`], and its
//! archive is read back by the daemon's own `unpack_archive` in the tests below. A second opinion
//! about what a package may contain would surface as an install refused a hop away from the mistake:
//! `cadre plugin pack` would say yes and `cadre plugin install` would say no, about one directory.
//!
//! # `install` and `list` reuse the connect-send-correlate shape, they do not invent one
//!
//! [`super::session_client::run_session`] is the pattern: `connect()`, then a `client.hello` with no
//! token, then the command, and a reply picked out of `on_event` by the `requestId` that was sent.
//! [`crate::probe::request_daemon_info`] is the same three steps around a one-shot channel. [`Link`]
//! below is that shape with the channel widened to every event, because an install needs **two**
//! correlated exchanges on one connection (see [`installed_package`]) and a refusal arrives as a
//! different message type than a success.
//!
//! # `--machine` is accepted and refused, not accepted and ignored
//!
//! Installing on a *remote* machine needs the relay plumbing the registry plan brings. The flag is
//! declared so that a person who reaches for it is told when it will work; silently installing on
//! the local machine instead would put code somewhere nobody asked for.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, MachinePluginState,
    MachinePluginsInstallCmd, MachinePluginsReadCmd, MachinePluginsResult, PluginInstallRequest,
    PluginInstallSource, PluginInstallSourcePath, PluginInstallSourceUrl, PluginManifest,
};
use cadre_transport::{TransportClient, TransportClientOptions};
use cadred::plugins::packages::{read_manifest, validate_package};

use super::spawn_verb::{report_error, DEFAULT_DAEMON_URL};
use crate::cli::{PluginInstallArgs, PluginListArgs, PluginPackArgs};
use crate::errors::EXIT_OK;

/// How long a roster read is given. The daemon answers one off two directory listings.
const READ_TIMEOUT_MS: u64 = 15_000;

/// How long an install is given. A URL install downloads on the daemon's link and then unpacks, so
/// this is minutes rather than seconds — `controller.ts` widens its own deadline for the same
/// command and for the same reason.
const INSTALL_TIMEOUT_MS: u64 = 300_000;

/// What this caller calls itself in a `client.hello` and in the daemon's log.
const CLIENT_NAME: &str = "cadre-plugin";

/// The `machineId` every `machine.plugins.*` command carries. On the local socket it is echoed back
/// and nothing checks it — the person is at the keyboard of the machine they are talking to — so
/// this names the surface rather than pretending to know an id the CLI has not been told.
const LOCAL_MACHINE_ID: &str = "local";

/// The sentence `--machine` is refused with, for both verbs.
fn remote_refusal(machine: &str) -> String {
    format!(
        "--machine {machine} is not available yet: installing and listing plugins on another \
         machine arrives with the plugin registry. Run this on that machine for now."
    )
}

// ---------------------------------------------------------------------------------------------
// pack
// ---------------------------------------------------------------------------------------------

/// What [`pack_package`] wrote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Packed {
    pub path: PathBuf,
    /// Lower-case hex of the sha256 of the file's bytes — what a registry entry and an install by
    /// URL will pin, so it is printed rather than left for the person to compute.
    pub sha256: String,
}

/// Validate `dir` as a package and write it out as a gzipped tarball.
///
/// # Errors
///
/// Whatever [`read_manifest`] or [`validate_package`] refused, prefixed by the directory so a typo
/// in the path is distinguishable from a defect in the package; or the archive could not be written.
pub fn pack_package(dir: &Path, out: Option<&Path>) -> Result<Packed, String> {
    let named = |reason: String| format!("{}: {reason}", dir.display());
    let manifest = read_manifest(&dir.join("manifest.json")).map_err(named)?;
    // The daemon's own rule, run here: a package it would refuse must not be packable, or the
    // refusal arrives later and further from the mistake that caused it.
    validate_package(dir, &manifest).map_err(named)?;

    let path = match out {
        Some(out) => out.to_path_buf(),
        None => PathBuf::from(default_archive_name(&manifest)?),
    };
    let bytes = tar_gz(&package_files(dir)?);
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("{} could not be created: {err}", parent.display()))?;
    }
    std::fs::write(&path, &bytes)
        .map_err(|err| format!("{} could not be written: {err}", path.display()))?;
    Ok(Packed { path, sha256: sha256_hex(&bytes) })
}

/// `<id>-<version>.tgz`.
///
/// [`validate_package`] has already held the `id` to the `PluginId` grammar, which is one plain path
/// segment. Nothing has held the **version** to anything yet: the daemon's version check lives
/// behind the installer's private `is_version` and runs a hop later. So the one property this needs —
/// that the name it composes is a file name and not a path — is checked here, rather than
/// reimplemented as a second semver validator that could disagree with the daemon's.
fn default_archive_name(manifest: &PluginManifest) -> Result<String, String> {
    let mut components = Path::new(&manifest.version).components();
    let plain = matches!((components.next(), components.next()), (Some(Component::Normal(_)), None))
        && !manifest.version.contains(['/', '\\']);
    if !plain {
        return Err(format!(
            "version {:?} is not a name a file can take — pass --out",
            manifest.version
        ));
    }
    Ok(format!("{}-{}.tgz", manifest.id, manifest.version))
}

/// Every file under `dir`, `/`-separated and relative to it, in a stable order.
///
/// Files only: `unpack_archive` creates an entry's parents, so a directory entry would add nothing
/// the unpacked tree does not already have. Sorted at each level so two packs of one directory
/// produce the same bytes.
///
/// **A link is refused, never followed**, which is the same rule
/// `cadred::plugins::unpack::unpack_archive` applies to an archive *entry* -- and the two have to
/// agree, or `pack` produces archives the daemon then refuses. Following one would be worse than
/// inconsistent: `is_dir()` and `fs::read` both resolve a link, so a `frame/notes -> ~/.ssh/id_ed25519`
/// planted by a build script or a dependency would put those bytes inside an archive the author then
/// publishes, and a link to any ancestor would recurse until the stack ran out. Nothing a package
/// needs is behind a link.
fn package_files(dir: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) -> Result<(), String> {
        let failed = |err: std::io::Error| format!("{} could not be read: {err}", dir.display());
        let mut entries: Vec<PathBuf> =
            std::fs::read_dir(dir).map_err(failed)?.flatten().map(|entry| entry.path()).collect();
        entries.sort();
        for entry in entries {
            let Some(name) = entry.file_name().map(|name| name.to_string_lossy().into_owned()) else {
                continue;
            };
            let name = format!("{prefix}{name}");
            // `symlink_metadata`, so this is the entry itself rather than whatever it points at --
            // and it is asked *before* `is_dir()`, which would resolve the link and hide it. On
            // Windows a junction is a reparse point and reports as a link here too, which is the
            // answer wanted: it is a redirection out of the package like any other.
            let kind = std::fs::symlink_metadata(&entry)
                .map_err(|err| format!("{} could not be read: {err}", entry.display()))?
                .file_type();
            if kind.is_symlink() {
                return Err(format!("{name} is a link; a plugin package holds only files and directories"));
            }
            if kind.is_dir() {
                walk(&entry, &format!("{name}/"), out)?;
            } else if kind.is_file() {
                let bytes = std::fs::read(&entry)
                    .map_err(|err| format!("{} could not be read: {err}", entry.display()))?;
                out.push((name, bytes));
            } else {
                return Err(format!("{name} is not a file; a plugin package holds only files and directories"));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out)?;
    Ok(out)
}

/// The same writer shape the daemon's own fixtures use: one GNU header per file, mode `0o644`.
fn tar_gz(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut builder =
        tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default()));
    for (name, contents) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o644);
        // Infallible in practice: every name is a `/`-joined relative path with no `..`, which is
        // the only shape `tar`'s writer refuses. `expect` rather than a `?` that would oblige every
        // caller to handle a case the walk above cannot produce.
        builder
            .append_data(&mut header, name, contents.as_slice())
            .expect("a relative package path is a tar entry name");
    }
    builder.into_inner().expect("the tar writer finishes").finish().expect("the gzip writer finishes")
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn run_pack(args: &PluginPackArgs) -> u8 {
    match pack_package(&args.dir, args.out.as_deref()) {
        Ok(packed) => {
            println!("packed {}", packed.path.display());
            println!("sha256 {}", packed.sha256);
            EXIT_OK
        }
        Err(message) => report_error(&message),
    }
}

// ---------------------------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------------------------

/// What the argument to `cadre plugin install` means on the wire.
///
/// An `http(s)` argument is a `url` source the daemon downloads; anything else is a `path` source,
/// **made absolute here**. The daemon resolves nothing on the caller's behalf — it is a different
/// process with a different working directory, and over a relay a different machine — so a relative
/// path sent as-is would be read against the daemon's cwd and refused as missing, or worse, found.
///
/// # Errors
///
/// This process has no working directory to resolve a relative path against.
pub fn install_source(argument: &str) -> Result<PluginInstallRequest, String> {
    let lower = argument.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(PluginInstallRequest::PluginInstallSourceUrl(PluginInstallSourceUrl {
            kind: PluginInstallSourceUrl::KIND.to_string(),
            url: argument.to_string(),
        }));
    }
    let path = Path::new(argument);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|err| {
                format!("{argument} is a relative path and this process has no working directory to resolve it against: {err}")
            })?
            .join(path)
    };
    Ok(PluginInstallRequest::PluginInstallSourcePath(PluginInstallSourcePath {
        kind: PluginInstallSourcePath::KIND.to_string(),
        path: absolute.to_string_lossy().into_owned(),
    }))
}

/// Which package an install put there, by comparing the roster before with the roster after.
///
/// `machine.plugins.result` carries the **whole roster** rather than the one package — an install's
/// answer is the new state of the machine, which is what every other reader of it wants — so the id
/// and version this verb prints are found by difference.
///
/// The key is `(version, installedAt, source)`: a *re*install of the identical version moves the
/// stamp even when nothing else does, and a bundled package's stamp is the daemon's start time,
/// which is the same in both reads because both went to the same daemon. So the ordinary case is
/// exactly one candidate. Two would mean another window installed something in the same breath; the
/// newest stamp wins and then the lowest id, so the answer is deterministic rather than whichever
/// order the reply happened to arrive in.
///
/// A roster where **nothing** moved falls back to every package that was installed rather than
/// shipped, under the same ordering: a daemon whose clock is too coarse to distinguish two installs
/// of one version should still name that version rather than nothing at all.
#[must_use]
pub fn installed_package(
    before: &[MachinePluginState],
    after: &[MachinePluginState],
) -> Option<(String, String)> {
    let stamp = |state: &MachinePluginState| {
        state
            .installed
            .as_ref()
            .map(|installed| (installed.version.clone(), installed.installed_at.clone(), installed.source))
    };
    let was: BTreeMap<&str, _> =
        before.iter().map(|state| (state.manifest.id.as_str(), stamp(state))).collect();
    let mut candidates: Vec<&MachinePluginState> = after
        .iter()
        .filter(|state| was.get(state.manifest.id.as_str()) != Some(&stamp(state)))
        .collect();
    if candidates.is_empty() {
        candidates = after
            .iter()
            .filter(|state| {
                state.installed.as_ref().is_some_and(|installed| installed.source != PluginInstallSource::Bundled)
            })
            .collect();
    }
    candidates.sort_by(|a, b| {
        let at = |state: &MachinePluginState| {
            state.installed.as_ref().map(|installed| installed.installed_at.clone()).unwrap_or_default()
        };
        at(b).cmp(&at(a)).then_with(|| a.manifest.id.cmp(&b.manifest.id))
    });
    candidates.first().map(|state| {
        let version = state
            .installed
            .as_ref()
            .map_or_else(|| state.manifest.version.clone(), |installed| installed.version.clone());
        (state.manifest.id.clone(), version)
    })
}

pub async fn run_install(args: &PluginInstallArgs) -> u8 {
    if let Some(machine) = args.machine.as_deref() {
        return report_error(&remote_refusal(machine));
    }
    let source = match install_source(&args.source) {
        Ok(source) => source,
        Err(message) => return report_error(&message),
    };
    let url = args.url.as_deref().unwrap_or(DEFAULT_DAEMON_URL);
    let mut link = match Link::open(url).await {
        Ok(link) => link,
        Err(message) => return report_error(&message),
    };
    // The roster *before*, on the same connection, so the reply's whole-roster answer can be
    // narrowed to the package that appeared. A read that fails is not fatal: an empty `before`
    // leaves `installed_package` with its fallback, which is a worse name rather than no install.
    let before = link.roster(READ_TIMEOUT_MS).await.map(|result| result.plugins).unwrap_or_default();
    let installed = link
        .send_awaiting(
            |request_id| {
                ClientCommand::MachinePluginsInstallCmd(MachinePluginsInstallCmd {
                    r#type: MachinePluginsInstallCmd::TYPE.to_string(),
                    machine_id: LOCAL_MACHINE_ID.to_string(),
                    request_id,
                    source: source.clone(),
                })
            },
            INSTALL_TIMEOUT_MS,
        )
        .await;
    link.close().await;
    match installed {
        Ok(result) => {
            match installed_package(&before, &result.plugins) {
                Some((id, version)) => println!("installed {id} {version}"),
                // A successful install cannot produce a roster with no installed package in it.
                // Said rather than guessed: printing a name the reply does not carry would be worse
                // than admitting it did not carry one.
                None => println!("installed, but the roster names no installed package"),
            }
            EXIT_OK
        }
        Err(message) => report_error(&message),
    }
}

// ---------------------------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------------------------

/// One row per plugin — id, version, source, enabled — sorted by id, in columns wide enough for
/// the widest value so the fields line up when a person reads several.
#[must_use]
pub fn format_roster(plugins: &[MachinePluginState]) -> Vec<String> {
    let mut rows: Vec<[String; 4]> = plugins
        .iter()
        .map(|state| {
            let installed = state.installed.as_ref();
            [
                state.manifest.id.clone(),
                installed.map_or_else(|| state.manifest.version.clone(), |i| i.version.clone()),
                installed.map_or("unknown", |i| source_name(i.source)).to_string(),
                if state.enabled { "enabled" } else { "disabled" }.to_string(),
            ]
        })
        .collect();
    rows.sort();
    let widths: Vec<usize> = (0..3)
        .map(|column| rows.iter().map(|row| row[column].chars().count()).max().unwrap_or(0))
        .collect();
    rows.iter()
        .map(|row| {
            let mut line = String::new();
            for (column, value) in row.iter().enumerate() {
                if column == row.len() - 1 {
                    line.push_str(value);
                } else {
                    line.push_str(&format!("{value:<width$}  ", width = widths[column]));
                }
            }
            line
        })
        .collect()
}

/// The wire spelling of an install source, as `PluginInstallSource` serialises it.
fn source_name(source: PluginInstallSource) -> &'static str {
    match source {
        PluginInstallSource::Bundled => "bundled",
        PluginInstallSource::Registry => "registry",
        PluginInstallSource::Url => "url",
        PluginInstallSource::Path => "path",
    }
}

pub async fn run_list(args: &PluginListArgs) -> u8 {
    if let Some(machine) = args.machine.as_deref() {
        return report_error(&remote_refusal(machine));
    }
    let url = args.url.as_deref().unwrap_or(DEFAULT_DAEMON_URL);
    let mut link = match Link::open(url).await {
        Ok(link) => link,
        Err(message) => return report_error(&message),
    };
    let roster = link.roster(READ_TIMEOUT_MS).await;
    link.close().await;
    match roster {
        Ok(result) => {
            if result.plugins.is_empty() {
                println!("no plugin packages on this machine");
            }
            for line in format_roster(&result.plugins) {
                println!("{line}");
            }
            EXIT_OK
        }
        Err(message) => report_error(&message),
    }
}

// ---------------------------------------------------------------------------------------------
// the connection
// ---------------------------------------------------------------------------------------------

/// One connection to the local daemon, with every event it sends queued for correlation.
///
/// [`super::session_client::run_session`]'s three steps — `connect`, a tokenless `client.hello`,
/// then commands — with the difference an install forces: the reply may be a
/// `machine.plugins.result` **or** an out-of-band `session.event{kind: error}` carrying the
/// refusal's sentence, and an install needs two exchanges on one connection. A one-shot channel per
/// message type (`probe::request_daemon_info`) cannot express either, so the handler forwards
/// everything and the correlation happens where the `requestId` is known.
struct Link {
    client: TransportClient,
    /// Owned rather than behind a lock, which is what makes every awaiting method take `&mut self`:
    /// a `std::sync::Mutex` guard held across the `recv().await` below is the `await_holding_lock`
    /// hazard, and an async mutex would be a second synchronisation primitive for a queue exactly
    /// one caller reads.
    events: tokio::sync::mpsc::UnboundedReceiver<DaemonEvent>,
    /// Dropping this unsubscribes, so it is held for the connection's life rather than discarded.
    _subscription: cadre_transport::host::Subscription,
}

impl Link {
    async fn open(url: &str) -> Result<Self, String> {
        let client = TransportClient::new(
            url.to_string(),
            TransportClientOptions { connect_timeout_ms: READ_TIMEOUT_MS },
        );
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let subscription = client.on_event(Arc::new(move |event: &DaemonEvent| {
            let _ = tx.send(event.clone());
        }));
        client
            .connect()
            .await
            .map_err(|err| format!("no daemon answered at {url}: {err}. Is `cadre daemon start` running?"))?;
        // No token, as every other client verb sends none: the loopback token is opt-in
        // (`CADRE_REQUIRE_TOKEN`) and `session_client` does the same.
        client.send(&ClientCommand::ClientHello(ClientHello {
            name: CLIENT_NAME.to_string(),
            protocol_version: None,
            token: None,
            r#type: ClientHello::TYPE.to_string(),
            user_id: CLIENT_NAME.to_string(),
        }));
        Ok(Self { client, events: rx, _subscription: subscription })
    }

    async fn roster(&mut self, timeout_ms: u64) -> Result<MachinePluginsResult, String> {
        self.send_awaiting(
            |request_id| {
                ClientCommand::MachinePluginsReadCmd(MachinePluginsReadCmd {
                    r#type: MachinePluginsReadCmd::TYPE.to_string(),
                    machine_id: LOCAL_MACHINE_ID.to_string(),
                    request_id: Some(request_id),
                })
            },
            timeout_ms,
        )
        .await
    }

    /// Send one command and return the roster it was answered with.
    ///
    /// # Errors
    ///
    /// The daemon's own refusal sentence, or that nothing arrived before the deadline. Both are
    /// what a person reads, so neither is decorated with a code.
    async fn send_awaiting(
        &mut self,
        command: impl FnOnce(String) -> ClientCommand,
        timeout_ms: u64,
    ) -> Result<MachinePluginsResult, String> {
        let request_id = mint_request_id();
        self.client.send(&command(request_id.clone()));
        let events = &mut self.events;
        let waited = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
            loop {
                match events.recv().await {
                    // The reply, correlated. An uncorrelated copy is the broadcast every *other*
                    // client gets when a roster changes, and filing it as this request's answer is
                    // how one window's install would settle another's wait.
                    Some(DaemonEvent::MachinePluginsResult(result))
                        if result.request_id.as_deref() == Some(request_id.as_str()) =>
                    {
                        return Some(Ok(result))
                    }
                    // A refusal: `session.event{kind: error}` on the out-of-band `vcs` session, with
                    // this request's id and the daemon's sentence in `data.message`.
                    Some(DaemonEvent::SessionEvent(event))
                        if event.event.kind == EventKind::Error
                            && event.request_id.as_deref() == Some(request_id.as_str()) =>
                    {
                        return Some(Err(message_of(&event)))
                    }
                    Some(_) => {}
                    // The connection closed with nothing for us.
                    None => return None,
                }
            }
        })
        .await;
        match waited {
            Ok(Some(answer)) => answer,
            Ok(None) => Err("the daemon closed the connection before it answered".to_string()),
            Err(_) => Err(format!("the daemon did not answer within {timeout_ms}ms")),
        }
    }

    async fn close(&self) {
        self.client.close().await;
    }
}

/// The sentence a refusal carries, or a stand-in naming the shape rather than nothing at all.
fn message_of(event: &cadre_protocol::generated::SessionEvent) -> String {
    event
        .event
        .data
        .as_ref()
        .and_then(|data| data.get("message"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("the daemon refused without saying why")
        .to_string()
}

/// A fresh id per command. See [`super::run_wrapper`]'s own minter for why a v4 UUID rather than the
/// TypeScript's `Math.random()` string; the `plugin-` prefix is what a daemon log reader sees.
fn mint_request_id() -> String {
    format!("plugin-{}", uuid::Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;

    use cadre_protocol::generated::PluginInstalled;
    use cadred::plugins::unpack::{unpack_archive, ArchiveKind, MAX_UNPACKED_BYTES};

    /// The daemon's own fixture package: the smallest real one, a manifest, one editor frame and an
    /// icon nothing declares.
    fn fixture_package() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../cadred/tests/fixtures/plugin-packages/hello-frame")
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-cli-plugin-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// Every path under `root`, relative and `/`-separated, with its bytes.
    fn tree(root: &Path) -> BTreeMap<String, Vec<u8>> {
        fn walk(dir: &Path, prefix: &str, found: &mut BTreeMap<String, Vec<u8>>) {
            let mut entries: Vec<PathBuf> =
                std::fs::read_dir(dir).unwrap().flatten().map(|entry| entry.path()).collect();
            entries.sort();
            for entry in entries {
                let name = format!("{prefix}{}", entry.file_name().unwrap().to_string_lossy());
                if entry.is_dir() {
                    walk(&entry, &format!("{name}/"), found);
                } else {
                    found.insert(name, std::fs::read(&entry).unwrap());
                }
            }
        }
        let mut found = BTreeMap::new();
        walk(root, "", &mut found);
        found
    }

    /// A copy of the fixture package, so a case may break it without touching the fixture.
    fn copy_fixture(into: &Path) {
        for (name, bytes) in tree(&fixture_package()) {
            let target = name.split('/').fold(into.to_path_buf(), |path, part| path.join(part));
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, bytes).unwrap();
        }
    }

    /// The whole point of `pack`: what it writes is what the daemon's unpacker reads, byte for byte.
    /// A packer with its own idea of an entry name would produce an archive that installs to a
    /// different tree — or to none.
    #[test]
    fn the_fixture_packs_and_the_archive_round_trips_through_the_daemons_unpacker() {
        let scratch = temp("round-trip");
        let out = scratch.join("hello.tgz");

        let packed = pack_package(&fixture_package(), Some(&out)).expect("packs");

        assert_eq!(packed.path, out);
        let unpacked = scratch.join("unpacked");
        let bytes = std::fs::read(&out).expect("the archive is on disk");
        unpack_archive(&bytes, ArchiveKind::TarGz, &unpacked, MAX_UNPACKED_BYTES)
            .expect("the daemon's unpacker reads it");
        assert_eq!(tree(&unpacked), tree(&fixture_package()), "the same tree came back out");
        // And the daemon detects the format off the bytes rather than off the name we chose.
        assert_eq!(ArchiveKind::detect(&out, &bytes), Some(ArchiveKind::TarGz));
    }

    /// The default name, and the printed digest, are both facts about the file on disk.
    #[test]
    fn the_default_name_is_id_dash_version_and_the_printed_sha256_is_the_files_own() {
        let scratch = temp("default-name");
        let package = scratch.join("pkg");
        copy_fixture(&package);

        let packed = pack_package(&package, Some(&scratch.join("hello-frame-1.0.0.tgz"))).expect("packs");

        assert_eq!(packed.path.file_name().unwrap(), "hello-frame-1.0.0.tgz");
        let on_disk = sha256_hex(&std::fs::read(&packed.path).expect("read back"));
        assert_eq!(packed.sha256, on_disk, "the digest names the bytes that were written");
        assert_eq!(packed.sha256.len(), 64, "lower-case hex of a sha256: {}", packed.sha256);
        assert!(packed.sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

        // The name is composed from the manifest rather than from the directory it sat in.
        let manifest = read_manifest(&package.join("manifest.json")).expect("manifest");
        assert_eq!(default_archive_name(&manifest).expect("name"), "hello-frame-1.0.0.tgz");
    }

    /// A package the daemon would refuse must not be packable. The frame document its manifest
    /// names is gone, so the refusal has to name it — that sentence is the whole diagnosis.
    #[test]
    fn a_directory_missing_a_file_its_manifest_names_is_refused_by_that_name() {
        let scratch = temp("missing-frame");
        let package = scratch.join("pkg");
        copy_fixture(&package);
        std::fs::remove_file(package.join("frame").join("hello-frame.editor.html")).expect("remove");

        let refused = pack_package(&package, Some(&scratch.join("out.tgz"))).expect_err("refused");

        assert!(refused.contains("frame/hello-frame.editor.html"), "{refused}");
        assert!(refused.contains("is missing from the package"), "{refused}");
        assert!(!scratch.join("out.tgz").exists(), "nothing was written for a refused package");
    }

    /// A **link** inside the package is refused rather than followed.
    ///
    /// Following one puts bytes from outside the package into an archive the author then publishes:
    /// `is_dir()` and `fs::read` both resolve a link, so `frame/notes -> <somewhere private>` would
    /// ship that file's contents, and a link to any ancestor would recurse until the stack ran out.
    /// It is also the rule the daemon's unpacker already applies to an archive *entry*, so a `pack`
    /// that followed links would emit archives the daemon refuses to install.
    ///
    /// Planted as a **junction** on Windows, which needs no privilege -- unlike a symlink, whose
    /// `SeCreateSymbolicLinkPrivilege` a normal account does not have. `symlink_metadata` reports a
    /// junction as a link, which is the answer wanted: it is a redirection out of the package.
    #[test]
    fn a_link_inside_the_package_is_refused_rather_than_followed() {
        let scratch = temp("packed-link");
        let package = scratch.join("pkg");
        copy_fixture(&package);
        let outside = scratch.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"not the package's").unwrap();
        let link = package.join("frame").join("borrowed");

        #[cfg(windows)]
        let planted = {
            use std::os::windows::process::CommandExt as _;
            let mut mklink = std::process::Command::new("cmd");
            mklink.args(["/c", "mklink", "/J"]).arg(&link).arg(&outside);
            // `CREATE_NO_WINDOW`: a test has no more business flashing a console than the CLI does.
            mklink.creation_flags(0x0800_0000);
            mklink.output().map(|made| made.status.success() && link.exists()).unwrap_or(false)
        };
        #[cfg(unix)]
        let planted = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(not(any(windows, unix)))]
        let planted = false;

        assert!(planted, "the case needs a link on disk to say anything");
        let refused = pack_package(&package, Some(&scratch.join("out.tgz"))).expect_err("refused");
        assert!(refused.contains("frame/borrowed"), "the refusal names the entry: {refused}");
        assert!(refused.contains("link"), "{refused}");
        assert!(!scratch.join("out.tgz").exists(), "and nothing was written");
        assert_eq!(std::fs::read(outside.join("secret.txt")).unwrap(), b"not the package's");
    }

    /// And a directory that is not a package at all is refused before anything is walked.
    #[test]
    fn a_directory_with_no_manifest_is_refused_naming_the_directory_and_the_file() {
        let scratch = temp("no-manifest");
        let refused = pack_package(&scratch, None).expect_err("refused");
        assert!(refused.contains("manifest.json"), "{refused}");
        assert!(refused.contains(&scratch.display().to_string()), "{refused}");
    }

    /// A version that is a path would have the default name write outside the working directory.
    #[test]
    fn a_version_that_is_not_a_file_name_refuses_the_default_name_rather_than_composing_one() {
        for version in ["../../evil", "1.0.0/x", "..", "", "a\\b"] {
            let manifest: PluginManifest = serde_json::from_value(serde_json::json!({
                "id": "p", "name": "P", "version": version,
                "engines": { "cadre": "*" }, "permissions": [], "contributions": []
            }))
            .expect("manifest");
            assert!(default_archive_name(&manifest).is_err(), "{version:?} must not name a file");
        }
    }

    /// **The daemon resolves nothing on the caller's behalf**: it is another process with another
    /// working directory. A relative argument therefore leaves here absolute.
    #[test]
    fn a_relative_path_is_made_absolute_before_it_is_sent() {
        let PluginInstallRequest::PluginInstallSourcePath(source) =
            install_source("dist/hello-frame-1.0.0.tgz").expect("a path source")
        else {
            panic!("a non-url argument is a path source");
        };
        let sent = Path::new(&source.path);
        assert!(sent.is_absolute(), "a relative path reached the daemon: {}", source.path);
        assert_eq!(
            sent,
            std::env::current_dir().expect("a cwd").join("dist").join("hello-frame-1.0.0.tgz")
        );
        assert_eq!(source.kind, "path");
    }

    /// An absolute path is sent as it was given: it is already the caller's own answer.
    #[test]
    fn an_absolute_path_is_sent_unchanged() {
        let given = std::env::current_dir().expect("a cwd").join("pkg.tgz");
        let PluginInstallRequest::PluginInstallSourcePath(source) =
            install_source(&given.to_string_lossy()).expect("a path source")
        else {
            panic!("a path source")
        };
        assert_eq!(Path::new(&source.path), given);
    }

    /// `http(s)` is a `url` source, whatever its case, and everything else is a path — including a
    /// `file://` argument, which the daemon has no downloader for and which is a path on this disk.
    #[test]
    fn an_http_argument_is_a_url_source_and_anything_else_is_a_path() {
        for url in ["https://h.test/p.tgz", "HTTP://h.test/p.tgz", "http://h.test/p.tgz"] {
            let PluginInstallRequest::PluginInstallSourceUrl(source) =
                install_source(url).expect("a url source")
            else {
                panic!("{url} must be a url source")
            };
            assert_eq!(source.url, url, "the url travels verbatim, case and all");
            assert_eq!(source.kind, "url");
        }
        for path in ["./p.tgz", "p.tgz", "file:///tmp/p.tgz", "httpish.tgz"] {
            assert!(
                matches!(install_source(path), Ok(PluginInstallRequest::PluginInstallSourcePath(_))),
                "{path} must be a path source"
            );
        }
    }

    fn state(id: &str, version: &str, source: PluginInstallSource, at: &str, enabled: bool) -> MachinePluginState {
        MachinePluginState {
            enabled,
            icon_file: None,
            installed: Some(PluginInstalled {
                installed_at: at.to_string(),
                platform: "any".to_string(),
                sha256: None,
                source,
                url: None,
                version: version.to_string(),
            }),
            shadowed: None,
            manifest: serde_json::from_value(serde_json::json!({
                "id": id, "name": id, "version": version,
                "engines": { "cadre": "*" }, "permissions": [], "contributions": []
            }))
            .expect("manifest"),
        }
    }

    /// The reply is the whole roster, so the package that arrived is the one the two reads disagree
    /// about — and a bundled neighbour that did not move must not be mistaken for it.
    #[test]
    fn the_installed_package_is_the_one_the_two_rosters_disagree_about() {
        let bundled = state("asset-studio", "0.1.0", PluginInstallSource::Bundled, "boot", true);
        let before = [bundled.clone()];
        let after = [
            bundled.clone(),
            state("hello-frame", "1.0.0", PluginInstallSource::Path, "2026-09-09T00:00:00Z", true),
        ];
        assert_eq!(
            installed_package(&before, &after),
            Some(("hello-frame".to_string(), "1.0.0".to_string()))
        );
    }

    /// A reinstall of the identical version changes no version and no source — only the stamp. That
    /// is why the stamp is in the key.
    #[test]
    fn a_reinstall_of_the_same_version_is_still_named_because_the_stamp_moved() {
        let before =
            [state("hello-frame", "1.0.0", PluginInstallSource::Path, "2026-09-09T00:00:00Z", true)];
        let after =
            [state("hello-frame", "1.0.0", PluginInstallSource::Path, "2026-09-09T00:00:01Z", true)];
        assert_eq!(
            installed_package(&before, &after),
            Some(("hello-frame".to_string(), "1.0.0".to_string()))
        );
    }

    /// Two candidates mean somebody else installed something in the same breath. The newest stamp
    /// wins, deterministically — never whichever the reply happened to list first.
    #[test]
    fn the_newest_stamp_wins_when_two_packages_moved_at_once() {
        let after = [
            state("later", "1.0.0", PluginInstallSource::Path, "2026-09-09T00:00:02Z", true),
            state("earlier", "1.0.0", PluginInstallSource::Url, "2026-09-09T00:00:01Z", true),
        ];
        assert_eq!(
            installed_package(&[], &after),
            Some(("later".to_string(), "1.0.0".to_string()))
        );
        // Reversed input, same answer.
        let reversed = [after[1].clone(), after[0].clone()];
        assert_eq!(
            installed_package(&[], &reversed),
            Some(("later".to_string(), "1.0.0".to_string()))
        );
    }

    /// Nothing moved at all: fall back to what is installed rather than to what shipped, so the
    /// answer is still a package the person put there.
    #[test]
    fn an_unchanged_roster_falls_back_to_an_installed_package_and_never_to_a_bundled_one() {
        let roster = [
            state("asset-studio", "0.1.0", PluginInstallSource::Bundled, "zzz-boot", true),
            state("hello-frame", "1.0.0", PluginInstallSource::Path, "2026-09-09T00:00:00Z", true),
        ];
        assert_eq!(
            installed_package(&roster, &roster),
            Some(("hello-frame".to_string(), "1.0.0".to_string())),
            "the bundled entry has the later stamp and must still lose"
        );
        assert_eq!(installed_package(&[], &[]), None);
    }

    /// Four columns, sorted by id, aligned. `enabled` is a word rather than a bit because a row is
    /// read out loud.
    #[test]
    fn the_listing_is_four_columns_sorted_by_id() {
        let rows = format_roster(&[
            state("hello-frame", "1.0.0", PluginInstallSource::Path, "t", false),
            state("asset-studio", "0.1.0", PluginInstallSource::Bundled, "t", true),
        ]);
        assert_eq!(
            rows,
            [
                "asset-studio  0.1.0  bundled  enabled".to_string(),
                "hello-frame   1.0.0  path     disabled".to_string(),
            ]
        );
        assert!(format_roster(&[]).is_empty());
    }

    /// The four wire spellings, pinned: the column is what a person pastes back into a bug report,
    /// and it must read the same as the field it came from.
    #[test]
    fn the_source_column_is_the_wires_own_spelling() {
        for source in [
            PluginInstallSource::Bundled,
            PluginInstallSource::Registry,
            PluginInstallSource::Url,
            PluginInstallSource::Path,
        ] {
            let wire = serde_json::to_value(source).expect("serialises");
            assert_eq!(wire.as_str(), Some(source_name(source)));
        }
    }

    /// `--machine` says when it will work rather than doing something else in the meantime.
    #[test]
    fn the_remote_refusal_names_the_machine_and_the_registry() {
        let refusal = remote_refusal("m-1");
        assert!(refusal.contains("m-1"), "{refusal}");
        assert!(refusal.contains("registry"), "{refusal}");
    }

    /// A minted id is unique per command: two commands on one connection are correlated apart.
    #[test]
    fn each_request_gets_its_own_id() {
        let first = mint_request_id();
        assert!(first.starts_with("plugin-"), "{first}");
        assert_ne!(first, mint_request_id());
    }
}
