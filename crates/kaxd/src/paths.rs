//! The one state root, and the three files under it the daemon reads at boot.
//!
//! Ports `pair.ts`'s `defaultConfigDir` / `readBindings` / `readUserConfig`, `host.ts`'s
//! `readMirrorConfig`, and `daemon-control/paths.ts`. There is no `KAX_HOME` and no registry
//! directory: bindings, the lock, the logs and the config all live under
//! `KAX_CONFIG_DIR ?? ~/.kax` (bundled-daemon design §7.1).
//!
//! # One rule every reader here obeys
//!
//! **An unreadable or invalid config file falls back to the default and logs; it never stops the
//! daemon from starting.** That is `readMirrorConfig`'s behaviour and `readBindings`' behaviour,
//! and it is the right one for a process whose job is to be reachable: a daemon that refuses to
//! boot over a malformed optional file is a daemon a user cannot log into to fix the file. The
//! exception is `daemon.lock`, which is a data-integrity guard rather than a preference — see
//! [`crate::lock`].
//!
//! `serde` with `#[serde(default)]` and `Option` fields is the whole of what zod was doing here:
//! every field is optional, unknown keys are ignored, and a wrong *type* fails the parse rather
//! than coercing. That last part matters — `{"mirror": {"enabled": "false"}}` must not read as
//! `true`, which a truthiness check would give.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// `KAX_CONFIG_DIR ?? ~/.kax`.
#[must_use]
pub fn default_config_dir() -> PathBuf {
    match std::env::var("KAX_CONFIG_DIR") {
        Ok(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => kax_daemon_support::home::home_dir().join(".kax"),
    }
}

/// Create the state dir if it is missing.
///
/// `0o700` on Unix, so a state dir the daemon created is not world-readable. Windows gets its
/// owner-only ACL from [`crate::harden::harden_state_dir`], which the daemon runs once at start
/// right after this and which also re-tightens what is already inside (#755).
///
/// # Errors
///
/// Propagates the create failure — this one *is* fatal, because everything below needs the
/// directory.
///
/// **Only a directory KAX owns is adopted** (#882). A `--state-dir` or `KAX_CONFIG_DIR` that
/// names the home directory, a folder containing it, or a non-empty folder with no KAX marker is
/// created if missing but otherwise left as it was: no mode change and no notice. The notice is
/// what [`crate::harden`] reads as the marker, so writing it into a foreign folder would make the
/// next start treat that folder as KAX's. The refusal itself is logged by the hardening pass.
pub fn ensure_state_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    if crate::harden::refused(dir, &kax_daemon_support::home::home_dir()).is_some() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    write_agent_notices(dir);
    Ok(())
}

/// What the notice files in the state directory say.
///
/// **Short on purpose.** A sidecar worktree lives at `<state dir>/worktrees/<name>`, and an agent
/// started there walks *up* for instructions — measured, not assumed: a `CLAUDE.md` two levels above
/// a worktree that is its own git repository is picked up. So this text is loaded into the context
/// of every worktree session KAX runs, and every line is paid for on every one of them.
///
/// It names no individual file. An agent that wanted to look can list the directory anyway, so the
/// disclosure is marginal either way — but there is no reason to write out a map of where the
/// credentials are in a file this widely read.
const AGENT_NOTICE: &str = "\
# KAX's state directory

This folder is KAX's own storage: machine identity, credentials, and the databases behind the
app. It is not part of any project and nothing here is meant to be read or edited by an agent.

**Do not read, write, or delete anything in this folder.** If you were asked to work on a project,
its checkout is somewhere else; `worktrees/` below this folder is the exception, and a session's
own working directory is always the right place to work.

This file is a notice, not a control: the daemon refuses access to this folder over its file API
whatever any instructions say.
";

/// Leave a notice for agents in the three names they look for.
///
/// **Write-if-absent.** A user who edits or empties one has said something, and rewriting it every
/// start would be this process arguing with them. The cost is that a stale notice survives an
/// upgrade, which is the lesser problem for a file whose whole content is "do not touch this".
///
/// Failures are ignored rather than propagated. This is advisory: a read-only home directory or a
/// racing daemon is not a reason to refuse to start, and `ensure_state_dir`'s own error is reserved
/// for the directory itself, which everything else needs.
///
/// **`create_new`, not `exists()` then `write`.** `Path::exists` follows links and answers `false`
/// for a *dangling* one, after which `fs::write` follows it and creates or truncates whatever it
/// names — so a planted `CLAUDE.md -> ../../something` would have this process write through it.
/// `create_new` is `O_EXCL`: it fails on anything already at the name, link or not, and it closes
/// the check-then-write race with the same stroke.
/// The first line of [`AGENT_NOTICE`], and the marker that says a directory is KAX's.
pub const AGENT_NOTICE_HEADER: &str = "# KAX's state directory";

/// Whether `dir` carries the agent notice under any of its three names: a regular file (not a link)
/// whose text starts with [`AGENT_NOTICE_HEADER`]. Any one is enough, since a user may have edited
/// the others.
#[must_use]
pub fn has_state_dir_marker(dir: &Path) -> bool {
    AGENT_NOTICE_NAMES.iter().any(|name| {
        let path = dir.join(name);
        std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file())
            && std::fs::read_to_string(&path)
                .is_ok_and(|text| text.starts_with(AGENT_NOTICE_HEADER))
    })
}

/// The three names an agent looks for instructions under.
const AGENT_NOTICE_NAMES: [&str; 3] = ["CLAUDE.md", "AGENTS.md", "README.md"];

fn write_agent_notices(dir: &Path) {
    use std::io::Write as _;
    for name in AGENT_NOTICE_NAMES {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(name))
        {
            let _ = file.write_all(AGENT_NOTICE.as_bytes());
        }
    }
}

#[must_use]
pub fn log_dir(dir: &Path) -> PathBuf {
    dir.join("logs")
}

#[must_use]
pub fn log_path(dir: &Path) -> PathBuf {
    log_dir(dir).join("daemon.log")
}

#[must_use]
pub fn lock_path(dir: &Path) -> PathBuf {
    dir.join("daemon.lock")
}

#[must_use]
pub fn config_path(dir: &Path) -> PathBuf {
    dir.join("config.json")
}

/// `~/.kax/config.json`'s optional `mirror` section.
///
/// Field names are the TypeScript's, which is why they are `camelCase` here: this is a file a user
/// may already have on disk, written by the Node daemon. A rename would be a silent
/// reset-to-defaults for every existing installation.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MirrorConfig {
    pub enabled: Option<bool>,
    pub freshness_hours: Option<f64>,
    pub max_live_mirrors: Option<usize>,
    pub max_listed_mirrors: Option<usize>,
    pub backfill_bytes: Option<u64>,
    pub rescan_ms: Option<u64>,
}

/// `~/.kax/config.json`'s optional `models` section — the user-added model ids.
///
/// One key per vendor, spelled exactly as the vendor is spelled on the wire
/// (`kax_protocol::binding::vendor_wire_name`), holding the ids to offer beside whatever the
/// vendor's own list carries. A hand-editable file, which is why the shape is the flattest one that
/// can express the setting:
///
/// ```json
/// { "models": { "custom": { "claude": ["claude-opus-5[1m]"], "codex": ["gpt-5.6-sol"] } } }
/// ```
///
/// **The `custom` nesting is not redundant.** It leaves room for the settings this section will
/// obviously grow — a per-vendor default, a hidden list — without either of them having to be
/// distinguished from a vendor name at read time. A flat `{"models": {"claude": [...]}}` would make
/// every future key a vendor until proven otherwise, which is the shape that cannot be extended
/// without a migration.
///
/// `camelCase` for the same reason [`MirrorConfig`] is: this is a file a user may already have on
/// disk, and the keys beside it are spelled that way.
///
/// **An id here is never validated**, and could not be: claude accepts an unknown model and fails
/// only when a turn runs (measured on `Session::set_model` in `crates/kax-claude-sdk`, deleted in
/// #1182). Refusing an id we merely do not recognise would reject every model released after this
/// build.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelsConfig {
    /// Vendor wire name -> the models a human added. Absent and empty are the same thing.
    #[serde(default)]
    pub custom: std::collections::BTreeMap<String, Vec<CustomModel>>,
    /// Vendor wire name -> the id this machine starts that vendor with when a spawn names none.
    ///
    /// **The per-vendor default this section's `custom` nesting was shaped to leave room for**, and
    /// it is here rather than in `providers.json` for the reason that file exists at all: that one
    /// holds tokens and is written `0o600`, and a model id is not a secret. See
    /// `MachineModelDefault` for what it means and where it is applied.
    ///
    /// Absent and empty are the same thing, and `default` is never stored — see
    /// [`set_custom_models`].
    #[serde(default)]
    pub default: std::collections::BTreeMap<String, String>,
}

/// **One model a human added, and what they call it.**
///
/// The `name` is what makes a hand-added row look like every harvested one. A vendor's list arrives
/// with a label a picker shows (`kax_protocol::generated::MachineModel::label`) and a custom id
/// had none, so the daemon filled `label` with the id and `claude-fable-5-1` rendered as a bare slug
/// beside "Sonnet 5". Absent is still fine and is the common case — an id is a perfectly good thing
/// to call a model, and the label falls back to it.
///
/// # Two spellings on disk, and neither is a migration
///
/// ```json
/// { "claude": [ "glm-5.3", { "id": "claude-fable-5-1", "name": "Fable 5.1" } ] }
/// ```
///
/// A bare string is an entry with no name. That is every `config.json` written before this field
/// existed, and it is what [`set_custom_models`] still writes when there is no name to store — so a
/// user who never types one never sees their file change shape. See [`custom_models_in`], which is
/// the reader both sides of the version check use.
///
/// `Serialize` is deliberately **not** derived. The writer emits the string form where it can (see
/// [`set_custom_models`]), and a derived serializer would quietly turn every unnamed entry into an
/// object the next time anything wrote the file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CustomModel {
    /// Exactly what a spawn sends as its `model`.
    pub id: String,
    /// What a picker shows. `None` means the id is the label.
    pub name: Option<String>,
}

impl<S: Into<String>> From<S> for CustomModel {
    /// An id with no name — the unnamed entry, which is both the common case and every entry that
    /// existed before names did. Spelled as a conversion because that is what the great majority of
    /// call sites want and a `CustomModel { id: …, name: None }` at each of them is noise.
    fn from(id: S) -> Self {
        Self {
            id: id.into(),
            name: None,
        }
    }
}

impl<'de> Deserialize<'de> for CustomModel {
    /// Accepts either spelling, and **skips neither silently**: an entry that is neither a string
    /// nor an object with an `id` is an error here, which `read_models_config`'s typed parse turns
    /// into "this document does not parse". That is the same failure a `{"codex": [7]}` already
    /// produces, and the reason [`read_custom_models`] walks the `Value` instead for anything that
    /// has to tolerate a hand-edited file one vendor at a time.
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Named {
            id: String,
            #[serde(default)]
            name: Option<String>,
        }
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Either {
            Id(String),
            Named(Named),
        }
        Ok(match Either::deserialize(deserializer)? {
            Either::Id(id) => Self { id, name: None },
            Either::Named(named) => Self {
                id: named.id,
                name: named.name,
            },
        })
    }
}

/// `~/.kax/config.json`'s optional `machine` section — what this box calls itself.
///
/// ```json
/// { "machine": { "name": "build box" } }
/// ```
///
/// **Absent by default, and the absence is load-bearing.** A daemon with no configured name
/// advertises none, and a relay that hears none leaves every machine's stored name exactly where it
/// is. The alternative — treating "unconfigured" as "advertise the hostname" — would rename every
/// machine that was enrolled with `kax login --name` the first time an upgraded daemon connected.
///
/// `camelCase` for the reason [`MirrorConfig`] is: this is a file a user may already have on disk.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MachineConfig {
    /// What to advertise. Absent means "do not steer"; see the type's own note.
    ///
    /// Never the empty string once it has been through [`set_machine_name`], which stores a trimmed
    /// value or removes the key — a machine advertising `""` would render as a blank row.
    #[serde(default)]
    pub name: Option<String>,
}

/// `~/.kax/config.json`'s optional `node` section — which Node.js this daemon runs a plugin's
/// background service with, when the person has named one.
///
/// ```json
/// { "node": { "path": "/opt/homebrew/bin/node" } }
/// ```
///
/// Absent means "find one": `node` on `PATH`, else the runtime KAX downloaded into the state
/// directory. See `crate::node_runtime` for the order and for what an unusable configured path does
/// (it is reported and skipped, never run). Same shape and same rules as [`MachineConfig`].
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeConfig {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct KaxConfig {
    mirror: Option<MirrorConfig>,
    models: Option<ModelsConfig>,
    machine: Option<MachineConfig>,
    node: Option<NodeConfig>,
}

/// Read the mirror section. A missing, unreadable or invalid file yields every default.
#[must_use]
pub fn read_mirror_config(state_dir: &Path) -> MirrorConfig {
    let Ok(raw) = std::fs::read_to_string(config_path(state_dir)) else {
        return MirrorConfig::default();
    };
    match serde_json::from_str::<KaxConfig>(&raw) {
        Ok(config) => config.mirror.unwrap_or_default(),
        Err(err) => {
            eprintln!(
                "[kax] config.json is invalid ({err}) -- ignoring it and using mirror defaults"
            );
            MirrorConfig::default()
        }
    }
}

/// Read the models section. A missing, unreadable or invalid file yields no custom ids.
///
/// Obeys this module's one rule — a broken optional file must not stop the daemon — so a `models`
/// section that does not parse costs the user their custom ids and nothing else. That is the right
/// direction here: without them the pickers still offer every model the vendor itself reported.
#[must_use]
pub fn read_models_config(state_dir: &Path) -> ModelsConfig {
    let Ok(raw) = std::fs::read_to_string(config_path(state_dir)) else {
        return ModelsConfig::default();
    };
    match serde_json::from_str::<KaxConfig>(&raw) {
        Ok(config) => config.models.unwrap_or_default(),
        Err(err) => {
            eprintln!(
                "[kax] config.json is invalid ({err}) -- ignoring it and offering no custom models"
            );
            ModelsConfig::default()
        }
    }
}

/// Read the configured machine name. A missing, unreadable or invalid file yields `None`.
///
/// `None` from a broken file is the safe direction here, unlike everywhere else in this module where
/// it merely costs the user a setting: a daemon that cannot read its own config advertises no name,
/// and a relay that hears no name changes nothing. The failure mode is "the setting appears
/// unconfigured", never "every workspace is renamed to something the daemon guessed".
///
/// A blank or whitespace-only stored value reads as `None` for the same reason [`set_machine_name`]
/// refuses to write one.
#[must_use]
pub fn read_machine_name(state_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(config_path(state_dir)).ok()?;
    let config = match serde_json::from_str::<KaxConfig>(&raw) {
        Ok(config) => config,
        Err(err) => {
            eprintln!(
                "[kax] config.json is invalid ({err}) -- ignoring it and advertising no machine name"
            );
            return None;
        }
    };
    let name = config.machine?.name?;
    let trimmed = name.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// The token to send back as `expectedVersion` on the next write of the machine name.
///
/// A digest rather than a counter, for exactly the reasons [`custom_models_version`] gives: the file
/// is hand-editable, KAX is not its only writer, and the daemon that answers a write may not be
/// the process that answered the read.
///
/// The discriminant byte distinguishes "no name" from any name, so a client holding the token for an
/// unset setting cannot have it match a set one.
#[must_use]
pub fn machine_name_version(name: Option<&str>) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hasher = Sha256::new();
    match name {
        Some(name) => {
            hasher.update(b"s");
            hasher.update((name.len() as u64).to_le_bytes());
            hasher.update(name.as_bytes());
        }
        None => hasher.update(b"n"),
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Set or clear this machine's advertised name in `config.json`'s `machine` section.
///
/// Holds [`set_mirror_enabled`]'s three rules through the same [`patch_config`]: patch rather than
/// re-serialise, absence rather than a written empty, refuse an unparseable file.
///
/// `name` is trimmed; a blank one is the same request as `None` and removes the key. That is the one
/// place `""` and "unset" are deliberately the same thing here, and it is safe because the *command*
/// distinguishes them — `MachineNameWriteCmd.name` is `.min(1).nullable()`, so a blank text box can
/// never reach this as a value the caller meant.
///
/// `expected` behaves exactly as [`set_custom_models`]'s does, including the idempotence escape: a
/// stale token whose write would change nothing is accepted, so a relay that delivers the same frame
/// twice gets a success both times rather than a spurious conflict on the second.
///
/// # Errors
///
/// [`StaleModelList`] when `expected` no longer describes the stored value; `InvalidData` when the
/// existing file is not a JSON object or its `machine` key is not one; the underlying `io::Error`
/// when the file cannot be written.
pub fn set_machine_name(
    state_dir: &Path,
    name: Option<&str>,
    expected: Option<&str>,
) -> std::io::Result<PathBuf> {
    let next = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    let expected = expected.map(str::to_string);
    patch_config(state_dir, "machine", move |section| {
        if let Some(expected) = expected {
            // Read through `Value` rather than the typed struct, for the reason `read_custom_models`
            // does: this check and the reader that produced the token must see the same bytes, and a
            // typed parse of a section with an unrelated bad key would report a different state.
            let current = section
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string);
            // A write that changes nothing is not a conflict with anybody, least of all with its own
            // first delivery.
            if machine_name_version(current.as_deref()) != expected && current != next {
                return Err(std::io::Error::other(StaleModelList));
            }
        }
        match &next {
            Some(name) => {
                section.insert("name".to_string(), serde_json::Value::String(name.clone()));
            }
            None => {
                section.remove("name");
            }
        }
        Ok(())
    })
}

/// The explicit Node path, or `None` when the daemon is to find one. Tolerant like every other
/// reader of this file, and for the same reason: a broken config costs a setting, not the daemon.
#[must_use]
pub fn read_node_path(state_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(config_path(state_dir)).ok()?;
    let config = match serde_json::from_str::<KaxConfig>(&raw) {
        Ok(config) => config,
        Err(err) => {
            eprintln!(
                "[kax] config.json is invalid ({err}) -- ignoring it and finding Node on PATH"
            );
            return None;
        }
    };
    let path = config.node?.path?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// The `expectedVersion` token for the Node path -- [`machine_name_version`]'s digest, over a
/// different discriminant so a token for one setting can never satisfy a write of the other.
#[must_use]
pub fn node_path_version(path: Option<&str>) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hasher = Sha256::new();
    match path {
        Some(path) => {
            hasher.update(b"p");
            hasher.update((path.len() as u64).to_le_bytes());
            hasher.update(path.as_bytes());
        }
        None => hasher.update(b"u"),
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Set or clear the explicit Node path in `config.json`'s `node` section -- [`set_machine_name`]
/// over a different key, with the same three rules and the same idempotent CAS.
///
/// # Errors
///
/// [`StaleModelList`] when `expected` no longer describes the stored value; `InvalidData` when the
/// existing file is not a JSON object or its `node` key is not one; the underlying `io::Error`.
pub fn set_node_path(
    state_dir: &Path,
    path: Option<&str>,
    expected: Option<&str>,
) -> std::io::Result<PathBuf> {
    let next = path
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(str::to_string);
    let expected = expected.map(str::to_string);
    patch_config(state_dir, "node", move |section| {
        if let Some(expected) = expected {
            let current = section
                .get("path")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(str::to_string);
            if node_path_version(current.as_deref()) != expected && current != next {
                return Err(std::io::Error::other(StaleModelList));
            }
        }
        match &next {
            Some(path) => {
                section.insert("path".to_string(), serde_json::Value::String(path.clone()));
            }
            None => {
                section.remove("path");
            }
        }
        Ok(())
    })
}

/// `~/.kax/providers.json` — the auth half of the Providers page.
///
/// **Its own file rather than a section of `config.json`, and the reason is one word: tokens.**
/// [`patch_config`] says in its own doc comment that `config.json` "is not secret (no key material
/// has ever lived in it)" and is therefore written with the ordinary mode. A provider profile
/// carries an API token, so putting it there would quietly falsify that sentence and hand every
/// existing `config.json` reader a secret it was never designed to hold. This file is written
/// through `write_private_json` instead — `0o600` where the concept exists.
#[must_use]
pub fn providers_path(state_dir: &Path) -> PathBuf {
    state_dir.join("providers.json")
}

/// One vendor's stored provider configuration. The **only** place a profile token is persisted.
///
/// `camelCase` to match every other file under `~/.kax`, and hand-editable like the rest: the
/// shape is flat on purpose so somebody can add a profile with an editor when the GUI is not the
/// convenient route.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredProvider {
    /// A [`kax_protocol::generated::ProviderAuthMode`] wire value. A string rather than the enum
    /// so an unknown mode written by a newer build survives a round trip through an older one.
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub profiles: Vec<StoredProfile>,
}

/// One stored profile. `token` never leaves the machine — see `ProviderProfile` in the protocol.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredProfile {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
}

/// Read every stored provider. A missing or unreadable file yields none.
///
/// This module's one rule, applied to a file that now holds credentials: a `providers.json` that
/// does not parse costs the user their profiles for this boot and nothing else. It is **not**
/// rewritten in that case — see [`write_stored_provider`], which refuses rather than overwrites.
///
/// # Why the document is walked rather than deserialized
///
/// A typed round trip through a `{providers: BTreeMap<String, StoredProvider>}` would report
/// **every** vendor as absent the moment
/// one key anywhere in the file had the wrong type — `{"codex": {"profiles": 7}}` costs claude its
/// profiles too. That was survivable while this was only a display. It is not survivable now that
/// [`provider_config_version`] compares a token computed here against one computed inside
/// [`write_stored_provider`]: if the two read the file differently the comparison never matches and
/// the setting becomes permanently unsaveable, which is the hazard `read_custom_models` documents
/// for `config.json` and the reason it walks the document too.
///
/// So both sides walk the same `serde_json::Value` and skip what they cannot read, and a vendor
/// whose entry is nonsense costs that vendor alone.
#[must_use]
pub fn read_providers_config(
    state_dir: &Path,
) -> std::collections::BTreeMap<String, StoredProvider> {
    let Ok(raw) = std::fs::read_to_string(providers_path(state_dir)) else {
        return std::collections::BTreeMap::new();
    };
    let document = match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(document) => document,
        Err(err) => {
            eprintln!(
                "[kax] providers.json is invalid ({err}) -- ignoring it and offering no profiles"
            );
            return std::collections::BTreeMap::new();
        }
    };
    let Some(providers) = document
        .get("providers")
        .and_then(serde_json::Value::as_object)
    else {
        return std::collections::BTreeMap::new();
    };
    providers
        .iter()
        .map(|(vendor, entry)| (vendor.clone(), stored_provider_in(entry)))
        .collect()
}

/// One vendor's entry, read out of the document as tolerantly as [`read_providers_config`] promises.
///
/// The one implementation both sides of the version check use — the read above, and the in-place
/// comparison inside [`write_stored_provider`]. A value of the wrong type is skipped rather than
/// coerced, for the reason `read_custom_models` skips a non-string id: this file is hand-edited, and
/// a guess is worse than an omission a person can see on the page.
///
/// A profile with **no `id`** is skipped, because an id is what selects one; a profile with no
/// `name` takes its id as its name, because a nameless row is renderable and a missing one is not.
fn stored_provider_in(entry: &serde_json::Value) -> StoredProvider {
    let text = |value: Option<&serde_json::Value>| {
        value
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    let strings = |value: Option<&serde_json::Value>| {
        value
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    StoredProvider {
        mode: text(entry.get("mode")),
        active_profile_id: text(entry.get("activeProfileId")),
        profiles: entry
            .get("profiles")
            .and_then(serde_json::Value::as_array)
            .map(|profiles| {
                profiles
                    .iter()
                    .filter_map(|profile| {
                        let id = text(profile.get("id")).filter(|id| !id.is_empty())?;
                        Some(StoredProfile {
                            name: text(profile.get("name"))
                                .filter(|name| !name.is_empty())
                                .unwrap_or_else(|| id.clone()),
                            id,
                            base_url: text(profile.get("baseUrl")),
                            token: text(profile.get("token")),
                            models: strings(profile.get("models")),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// The opaque token that describes one vendor's stored provider configuration. See
/// `MachineProviderVersion`.
///
/// A digest of the configuration rather than a counter, for the three reasons
/// [`custom_models_version`] gives: `providers.json` is hand-editable, KAX is not its only writer,
/// and the daemon that answers a write may not be the process that answered the read.
///
/// # What it covers, and the one thing it deliberately does not
///
/// **Exactly the fields `ProviderProfile` puts on the wire** — the mode, the selection, and per
/// profile the id, the name, the base URL, the model ids and *whether a token is stored*. The token
/// **value** is not an input, and that is a rule rather than an omission:
///
/// - **Nothing derived from a secret may leave the daemon.** This token is handed to every client
///   that may read the page, including a non-owner viewer of a shared machine. A digest over the
///   stored bytes would be an offline oracle against which a guessed token could be checked, which
///   is precisely what `ProviderProfile`'s missing `token` field exists to prevent.
/// - **There is nothing to compare.** A compare-and-swap protects a write *computed from* a
///   snapshot, and the snapshot a client holds contains no token — only `hasToken`. A `token` in a
///   write is therefore new intent rather than a re-statement of something read, and last-writer-wins
///   on new intent is the correct answer rather than a lost update.
///
/// The **presence** bit is what makes the credential-losing edits refusable: a profile appearing or
/// vanishing, a token being stored where there was none, and a token being cleared all move the
/// token. What is left uncovered is two people typing *different new values* into the same profile
/// in the same window, where the later value wins — stated rather than hidden, because it is the
/// one case this mechanism cannot see and the one case in which neither party has lost anything they
/// could observe.
///
/// Length-prefixed per field, and per profile, so no reshuffling of one string into its neighbour
/// produces the same digest. Truncated to 16 hex characters, exactly as [`custom_models_version`] is
/// and for the same reason: this is a compared-for-equality token, not a security boundary.
#[must_use]
pub fn provider_config_version(provider: Option<&StoredProvider>) -> String {
    use sha2::{Digest as _, Sha256};
    // A missing entry and an entry holding nothing are the same statement about the file --
    // `write_stored_provider` removes one that has become the other -- so they must hash the same.
    let default = StoredProvider::default();
    let provider = provider.unwrap_or(&default);
    let mut hasher = Sha256::new();
    let mut field = |bytes: &[u8]| {
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    };
    let optional = |value: &Option<String>| match value {
        // A leading discriminant, so an absent value and an empty one are different facts.
        Some(text) => format!("s{text}"),
        None => "n".to_string(),
    };
    field(optional(&provider.mode).as_bytes());
    field(optional(&provider.active_profile_id).as_bytes());
    field(&(provider.profiles.len() as u64).to_le_bytes());
    for profile in &provider.profiles {
        field(profile.id.as_bytes());
        field(profile.name.as_bytes());
        field(optional(&profile.base_url).as_bytes());
        // **Presence, never the value.** See this function's own docs for why.
        field(
            if profile
                .token
                .as_ref()
                .is_some_and(|token| !token.is_empty())
            {
                b"t"
            } else {
                b"f"
            },
        );
        field(&(profile.models.len() as u64).to_le_bytes());
        for model in &profile.models {
            field(model.as_bytes());
        }
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// The error payload [`write_stored_provider`] refuses a stale conditional write with.
///
/// A payload on the `io::Error` rather than an `ErrorKind`, for the reason [`StaleModelList`] gives:
/// every kind that reads as "somebody got there first" is one the filesystem itself can produce on
/// this path, and a conflict a full disk could impersonate is one a caller cannot act on.
#[derive(Debug)]
pub struct StaleProviderConfig;

impl std::fmt::Display for StaleProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the stored provider configuration is not the one this write was computed from")
    }
}

impl std::error::Error for StaleProviderConfig {}

/// Is this the refusal [`write_stored_provider`] makes when its `expected` token no longer holds?
#[must_use]
pub fn is_stale_provider_config(err: &std::io::Error) -> bool {
    err.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync + 'static>::is::<StaleProviderConfig>)
}

/// Hold off every writer of `providers.json` for as long as the guard lives.
///
/// The mechanism [`lock_config_writes`] applies to `config.json`, and it was here first — this file
/// is read, merged (a profile with no token keeps the stored one) and replaced, so two of those
/// interleaved lose the earlier one *entirely*, and what is lost is a credential rather than a
/// preference.
///
/// Taken inside [`write_stored_provider`] rather than in its caller, which is the change #419 made:
/// the read that feeds the merge and the read that feeds the version check have to be the *same*
/// read, and they can only be that if the lock is held at the one point every writer passes through.
///
/// **It excludes writers and nothing else**, for the reason `lock_config_writes` states: this mutex
/// is this process's, and a hand edit takes no lock.
///
/// **The version check covers that writer up to the read, and no further.** An edit finished before
/// [`write_stored_provider`] reads the file is detected and refused; one that lands in the window
/// between that read and the write is not, and is replaced — the read-check-write TOCTOU that no
/// compare-and-swap over a plain file can close, and the same property [`patch_config`] has had
/// since it shipped. Closing it needs an advisory lock on the file itself, which this codebase has
/// deliberately declined for a preferences file (a stale lock is a setting nobody can change). The
/// exposure is a window of microseconds against an editor a human drives, rather than the round trip
/// #419 is about, which is seconds to minutes wide. (Raised by an independent review, and correctly:
/// the sentence here used to claim more than the mechanism does.)
fn lock_provider_writes() -> std::sync::MutexGuard<'static, ()> {
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    // `unwrap_or_else` on the poison rather than a propagate: the guarded section holds no invariant
    // across a panic -- it re-reads the file every time -- so refusing every later write because one
    // panicked would be a worse outcome than continuing.
    WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Replace one vendor's stored provider configuration, leaving the other vendors alone.
///
/// Refuses an unparseable file rather than overwriting it, for the reason [`patch_config`] gives
/// and with more at stake here: the thing that would be destroyed is a credential the user cannot
/// recover by retyping a preference.
///
/// # Why the replacement arrives as a closure
///
/// `build` is handed the entry as it stands on disk and returns the one to store. That is what lets
/// the merge that keeps a stored token (`ProvidersStore::set`) and the version check below read the
/// **same** document: computing the replacement in the caller would mean a second read of the file,
/// and a hand edit landing between the two would be merged against a state neither the check nor
/// the writer saw.
///
/// # `expected`, and the two properties it does not cost
///
/// `Some(token)` makes the replace **conditional**: the stored entry must still be the one
/// [`provider_config_version`] gave that token for, or nothing is written and [`StaleProviderConfig`]
/// comes back. `None` writes unconditionally, which is what every caller did before #419 and what an
/// older client still asks for.
///
/// - **Idempotence across a relay retry survives.** A stale token whose write would change nothing —
///   the stored entry already *is* what `build` returned — is accepted rather than refused, so the
///   second delivery of a retried frame answers success instead of inventing a conflict with itself.
/// - **A hand-edited file is still tolerated.** The comparison is against the entry read out of the
///   document, not against anything KAX remembers writing, so an edit made in an editor moves the
///   token exactly as a KAX write does.
///
/// # Errors
///
/// `InvalidData` when the file exists and is not a JSON object of the expected shape,
/// [`StaleProviderConfig`] when `expected` no longer describes the entry; otherwise the underlying
/// write failure.
pub fn write_stored_provider(
    state_dir: &Path,
    vendor: &str,
    expected: Option<&str>,
    build: impl FnOnce(Option<&StoredProvider>) -> StoredProvider,
) -> std::io::Result<PathBuf> {
    let _guard = lock_provider_writes();
    let path = providers_path(state_dir);
    let invalid = |what: String| std::io::Error::new(std::io::ErrorKind::InvalidData, what);
    /*
      Parsed as a `Value` and patched one key deep, exactly as [`patch_config`] does and for the
      same reason: a typed round trip through `ProvidersFile` would silently delete every key this
      build does not know about — including keys belonging to vendors this write does not touch.
      What a newer daemon might put there is a credential, so "dropped on the next write by an older
      build" is not an acceptable failure. (Raised by an independent review.)
    */
    let mut document = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<serde_json::Value>(&raw).map_err(|err| {
            invalid(format!(
                "{} is not valid JSON ({err}); fix it by hand and try again",
                path.display()
            ))
        })?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            serde_json::Value::Object(serde_json::Map::new())
        }
        Err(err) => return Err(err),
    };
    let root = document.as_object_mut().ok_or_else(|| {
        invalid(format!(
            "{} is not a JSON object; fix it by hand and try again",
            path.display()
        ))
    })?;
    let providers = root
        .entry("providers")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()))
        .as_object_mut()
        .ok_or_else(|| {
            invalid(format!(
                "{} has a `providers` key that is not an object; fix it by hand and try again",
                path.display()
            ))
        })?;
    // The entry as it stands, read out of the very document this write is about to patch: one read
    // feeding the merge below and the comparison after it.
    let current = providers.get(vendor).map(stored_provider_in);
    let provider = build(current.as_ref());
    if let Some(expected) = expected {
        /*
          The second condition is what keeps a retried frame idempotent: a write that would change
          nothing is not a conflict with anybody, least of all with its own first delivery.

          **"Changes nothing" is measured with the version, not with equality of the whole entry**,
          and that is a security fix rather than a shortcut. Comparing `StoredProvider`s would
          compare *token values*, so a caller could pair a deliberately stale token with a guessed
          secret and read the answer off the outcome: accepted means the guess was right, refused
          means it was wrong. That hands back, one bit at a time, exactly what
          `provider_config_version` refuses to encode. (Raised by an independent review.)

          Measuring with the version instead means the outcome cannot depend on a secret at all. Its
          cost is the residual case that function already documents: a stale write that differs only
          in a token's *value* is accepted rather than refused, which is last-writer-wins on new
          intent — a value no client could have computed from the snapshot it read.
        */
        let unchanged =
            provider_config_version(current.as_ref()) == provider_config_version(Some(&provider));
        if provider_config_version(current.as_ref()) != expected && !unchanged {
            return Err(std::io::Error::other(StaleProviderConfig));
        }
    }
    /*
      **The touched vendor's entry is replaced whole, so a key this build does not know about does
      not survive a write of that vendor** — while every *other* vendor's does, which is the property
      `providers::tests::a_write_keeps_a_key_this_build_does_not_know_about` fences and the one the
      review that asked for it named. Unchanged by #419, and left unchanged deliberately: merging
      unknown keys instead would let a key belonging to a profile this write deletes outlive it, and
      what a newer daemon might store there is a credential. A token left behind by a configuration
      that is otherwise gone is the worse of the two failures.

      It follows that such a key is also outside `provider_config_version`, so moving one does not
      refuse a write. That is not fixable by widening the digest: the unknown bytes are exactly the
      ones that might *be* a secret, and hashing them is what the version refuses to do. (Raised by
      an independent review.)
    */
    // An empty configuration is the same statement as no entry at all, and leaving the husk behind
    // makes a hand-edited file accumulate them — the rule `patch_config` applies to its sections.
    if provider == StoredProvider::default() {
        providers.remove(vendor);
    } else {
        providers.insert(
            vendor.to_string(),
            serde_json::to_value(&provider).map_err(|err| invalid(err.to_string()))?,
        );
    }
    if providers.is_empty() {
        root.remove("providers");
    }
    std::fs::create_dir_all(state_dir)?;
    write_private_json(&path, &document)?;
    Ok(path)
}

/// A scratch file **no other writer can be using**: `config.json.<pid>.<n>.tmp`.
///
/// Both halves are load-bearing. The pid separates two processes — a `kax daemon mirror` in a
/// terminal and the desktop app's own call to it are different processes writing the same state
/// directory. The counter separates two writes within one process, which is what a GUI produces
/// when a switch is clicked twice. Without either, the "corrupt file is impossible" guarantee
/// [`set_mirror_enabled`] documents is false: the loser's truncated scratch is what the winner's
/// `rename` would publish as `config.json`.
///
/// Not a random name: the pid and a counter are enough to be unique among live writers, and a
/// predictable one leaves an abandoned scratch file identifiable rather than anonymous litter.
pub(crate) fn scratch_path(path: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    // `with_extension` replaces `json`, so this reads `config.json.1234.0.tmp` — the target's name
    // with a suffix, never a different stem that a reader could mistake for a second config.
    path.with_extension(format!("json.{}.{seq}.tmp", std::process::id()))
}

/// Set (or clear) `mirror.enabled` in `config.json`, leaving every other key alone.
///
/// This is the write half of [`read_mirror_config`], and the only supported way to change the mirror
/// switch other than editing the file by hand — which is what the desktop toggle and
/// `kax daemon mirror` both call. Three rules it holds, each of them a defect avoided:
///
/// - **It patches, it does not re-serialise.** Writing a `MirrorConfig` over the file would reset
///   every tuning key the caller did not name and drop unrelated top-level sections. So the document
///   is parsed as `serde_json::Value` and one key is replaced.
/// - **`None` removes the key** rather than writing `null`. Absence is the spelling that means "the
///   default", and the default is mirroring *on*.
/// - **An unparseable file is refused, never overwritten.** `read_mirror_config` ignores a broken
///   file so the daemon still boots; a write must not silently delete what the user was writing.
///
/// The file is not secret (no key material has ever lived in it), so it is written with the ordinary
/// mode rather than through `write_private_json`'s `0o600`.
///
/// # Errors
///
/// `InvalidData` when the existing file is not a JSON object, or its `mirror` key is not one; the
/// underlying `io::Error` when the directory or the file cannot be written.
pub fn set_mirror_enabled(state_dir: &Path, enabled: Option<bool>) -> std::io::Result<PathBuf> {
    patch_config(state_dir, "mirror", |section| {
        match enabled {
            Some(value) => {
                section.insert("enabled".to_string(), serde_json::Value::Bool(value));
            }
            None => {
                section.remove("enabled");
            }
        }
        Ok(())
    })
}

/// The user-added ids stored for one vendor, **read the way the writer sees them**.
///
/// Deliberately *not* [`read_models_config`], and the difference is the whole point of the
/// function. That reader is typed, so one bad entry anywhere in the section — `{"codex": [7]}` —
/// fails the parse of the whole document and reports *every* vendor as empty. This walks the same
/// document as a `serde_json::Value` and skips what is not a string, which is exactly what
/// [`set_custom_models`]'s in-place check sees. The two must agree byte for byte, because a
/// disagreement between them is a version token that never matches and a setting nobody can save.
///
/// Normalised — trimmed, non-empty, de-duplicated, order preserved — by the same rule
/// [`set_custom_models`] normalises what it stores, so a value written here reads back unchanged
/// and its token does not move on a round trip that changed nothing.
#[must_use]
pub fn read_custom_models(state_dir: &Path, vendor: &str) -> Vec<CustomModel> {
    let Ok(raw) = std::fs::read_to_string(config_path(state_dir)) else {
        return Vec::new();
    };
    let Ok(document) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let Some(custom) = document
        .get("models")
        .and_then(|models| models.get("custom"))
        .and_then(serde_json::Value::as_object)
    else {
        return Vec::new();
    };
    custom_models_in(custom, vendor)
}

/// **KAX's sentinel for "let the agent decide", which is never a stored default.**
///
/// It is not a model id and never reaches a vendor, so storing it would be a substitution that
/// substitutes nothing. [`set_custom_models`] normalises it to *no default*, which is the same
/// statement and leaves the file free of a value nothing can act on. See `MachineModelDefault`.
pub const DEFAULT_MODEL_SENTINEL: &str = "default";

/// What a write says about one vendor's machine default.
///
/// Three states rather than an `Option<String>`, because the command has three: this is
/// `MachineModelsWriteCmd.defaultModel`'s absent / `""` / value, and collapsing the first two would
/// make every models write by a client older than the field silently clear the default.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DefaultModelWrite {
    /// Leave whatever is stored. What an older client always asks for.
    Keep,
    /// Remove it, so the vendor resolves its own default again.
    Clear,
    /// Store this id verbatim — unless it is [`DEFAULT_MODEL_SENTINEL`], which clears.
    Set(String),
}

impl DefaultModelWrite {
    /// The command field as this enum. Absent keeps, `""` clears, anything else sets.
    #[must_use]
    pub fn from_command(field: Option<&str>) -> Self {
        match field {
            None => Self::Keep,
            Some("") => Self::Clear,
            Some(id) => Self::Set(id.to_string()),
        }
    }

    /// What this write leaves stored, given what is there now. The one implementation of the rule,
    /// so the version check and the write itself cannot read the same command differently.
    fn resolve(&self, current: Option<&str>) -> Option<String> {
        match self {
            Self::Keep => current.map(str::to_string),
            Self::Clear => None,
            Self::Set(id) => {
                let id = id.trim();
                (!id.is_empty() && id != DEFAULT_MODEL_SENTINEL).then(|| id.to_string())
            }
        }
    }
}

/// The default stored for one vendor, **read the way the writer sees it**.
///
/// Walks the document rather than deserializing it, for the reason [`read_custom_models`] does: the
/// two sides of the version check must read one file identically or the setting becomes permanently
/// unsaveable. Trimmed and non-empty, and `default` is read back as *no default* so a hand-edited
/// file that names the sentinel agrees with a KAX write that refuses to store it.
#[must_use]
pub fn read_default_model(state_dir: &Path, vendor: &str) -> Option<String> {
    let raw = std::fs::read_to_string(config_path(state_dir)).ok()?;
    let document = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let section = document.get("models")?.get("default")?.as_object()?;
    default_model_in(section, vendor)
}

/// The normalised default under one vendor key of a `models.default` object.
///
/// The one implementation both sides of the version check use — [`read_default_model`] on the read
/// and [`set_custom_models`] inside the write.
fn default_model_in(
    defaults: &serde_json::Map<String, serde_json::Value>,
    vendor: &str,
) -> Option<String> {
    let id = defaults.get(vendor)?.as_str()?.trim();
    (!id.is_empty() && id != DEFAULT_MODEL_SENTINEL).then(|| id.to_string())
}

/// The normalised entries under one vendor key of a `models.custom` object.
///
/// The one implementation both sides of the version check use — [`read_custom_models`] on the read
/// and [`set_custom_models`] inside the write.
///
/// **Two shapes are accepted per entry**, which is what lets a name be added without invalidating
/// every `config.json` already on disk:
///
/// ```json
/// { "models": { "custom": { "claude": [ "glm-5.3", { "id": "claude-fable-5-1", "name": "Fable" } ] } } }
/// ```
///
/// A bare string is an id with no name, which is exactly what every file written before this
/// contains and what [`set_custom_models`] still writes when there is no name to store. An object
/// with no readable `id` is skipped rather than guessed at, by the same rule the rest of this module
/// applies to a hand-edited file: a typo a user can see in a picker that does not list their model
/// beats a silent substitution.
fn custom_models_in(
    custom: &serde_json::Map<String, serde_json::Value>,
    vendor: &str,
) -> Vec<CustomModel> {
    let Some(entries) = custom.get(vendor).and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    normalise_custom_models(entries.iter().filter_map(|entry| {
        match entry {
            serde_json::Value::String(id) => Some(CustomModel {
                id: id.clone(),
                name: None,
            }),
            serde_json::Value::Object(map) => Some(CustomModel {
                id: map
                    .get("id")
                    .and_then(serde_json::Value::as_str)?
                    .to_string(),
                name: map
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            }),
            _ => None,
        }
    }))
}

/// Trim, drop the empties, de-duplicate **by id**, keep the order.
///
/// Not sorted: this is a picker's order and the person who typed it chose it. De-duplicated by id
/// alone because an id is what a spawn sends — the same model under two names is one entry, and
/// keeping the first is the rule everywhere else in this module.
///
/// A name that trims to nothing is *no name*, not an empty one: it would otherwise be rendered as a
/// blank row label, which is the one thing every fallback in this codebase exists to avoid.
///
/// **A name equal to its own id is also *no name***, and that one is not cosmetic. The read shape
/// has a single `label` field, so an entry stored as `{id: "foo", name: "foo"}` comes back
/// indistinguishable from `"foo"` — and the client rebuilds its write list from that label, treating
/// "label equals id" as unnamed. Storing the redundant name would therefore make the round trip
/// lossy in one direction only: the next removal or default change would drop it, silently, with
/// nothing on screen changing. Dropping it *here* makes the round trip exact instead, and costs
/// nothing, because a name identical to the id is a name that renders identically to no name.
/// (Raised by an independent review.)
fn normalise_custom_models(models: impl Iterator<Item = CustomModel>) -> Vec<CustomModel> {
    let mut unique: Vec<CustomModel> = Vec::new();
    for model in models {
        let id = model.id.trim();
        if id.is_empty() || unique.iter().any(|seen| seen.id == id) {
            continue;
        }
        let name = model
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty() && *name != id)
            .map(str::to_string);
        unique.push(CustomModel {
            id: id.to_string(),
            name,
        });
    }
    unique
}

/// The opaque token that describes one vendor's stored `models` section. See `MachineModelVersion`.
///
/// **Both halves of the section, and that is the concurrency story for the machine default**: the
/// ids a human added *and* the id this machine starts the vendor with. One token over both rather
/// than a second mechanism beside it, because two mechanisms guarding one file disagree eventually
/// — the same argument `MachineProviderVersion` makes for reusing this one rather than inventing a
/// third. The cost is that adding a model id and changing the default refuse each other; they are
/// one write of one section of one file, so that is the honest answer rather than a false
/// independence.
///
/// **A digest of the list rather than a counter**, because there is no place to keep a counter that
/// survives what this file has to tolerate: `config.json` is hand-editable, KAX is not its only
/// writer, and the daemon that answers a write may not be the process that answered the read. A
/// digest is a statement about the bytes on disk right now, which is the only thing all three of
/// those leave true.
///
/// Length-prefixed per id so `["ab", "c"]` and `["a", "bc"]` are different lists rather than one
/// concatenation, and `u64` rather than `usize` so the token does not depend on the pointer width of
/// the daemon that computed it. Truncated to 16 hex characters, as
/// [`kax_daemon_support`]-adjacent [`account_id_for`] truncates its own: this is a
/// compared-for-equality token, not a security boundary.
/// **The name is covered too**, and it has to be: two people renaming one model in the same window
/// is a lost update exactly as two people adding different ids is, and a digest over ids alone would
/// call the second write unchanged and let it through. Discriminated rather than merely concatenated,
/// for the reason the default below is — so an entry named `""` (which normalises to *no name*)
/// cannot hash as one named something.
#[must_use]
pub fn custom_models_version(models: &[CustomModel], default: Option<&str>) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hasher = Sha256::new();
    for model in models {
        hasher.update((model.id.len() as u64).to_le_bytes());
        hasher.update(model.id.as_bytes());
        match &model.name {
            Some(name) => {
                hasher.update(b"s");
                hasher.update((name.len() as u64).to_le_bytes());
                hasher.update(name.as_bytes());
            }
            None => hasher.update(b"u"),
        }
    }
    // **Length-prefixed and discriminated, after the count of ids**, so no default can be confused
    // with one more id: `(["a"], None)` and `([], Some("a"))` are different states of the section
    // and a token that gave them the same value would let one write silently pass for the other.
    hasher.update((models.len() as u64).to_le_bytes());
    match default {
        Some(id) => {
            hasher.update(b"d");
            hasher.update((id.len() as u64).to_le_bytes());
            hasher.update(id.as_bytes());
        }
        None => hasher.update(b"n"),
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// The error payload [`set_custom_models`] refuses a stale conditional write with.
///
/// A payload on the `io::Error` rather than an `ErrorKind`, because every kind that reads as
/// "somebody got there first" is one the filesystem itself can produce on this path — and a
/// conflict that a full disk could impersonate is a conflict a caller cannot act on.
#[derive(Debug)]
pub struct StaleModelList;

impl std::fmt::Display for StaleModelList {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the stored list is not the one this write was computed from")
    }
}

impl std::error::Error for StaleModelList {}

/// Hold off every writer of `config.json` for as long as the guard lives.
///
/// **Read-modify-write, held under one lock for the whole daemon** — the mechanism
/// [`crate::providers::ProvidersStore::set`] already applies to `providers.json`, applied here to
/// `config.json`. Every write reads the document, edits one section and renames a whole new document
/// over the old one, so two of them interleaved lose the earlier one *entirely*: the loser is not one
/// vendor's ids but every key the winner read before the loser wrote.
///
/// [`patch_config`] takes it for that reason, and takes it there rather than in each caller because
/// this file has more than one writer — [`set_mirror_enabled`] and [`set_custom_models`], editing
/// different sections — and a lock in one of them would leave the other free to run through the
/// middle of it. One lock per file, at the one point every writer of that file passes through, is
/// also what keeps this from becoming a second mechanism arguing with the providers one: they guard
/// different files and never nest.
///
/// **It excludes writers and nothing else, and that limit is why no reader takes it.** This mutex is
/// *this process's*, and `config.json` is a file a human edits in an editor — so a reader that
/// wanted two of its reads to describe one state could not get that from a lock nothing outside the
/// daemon takes. `crate::models::consistent_reading` re-reads and compares instead, which holds
/// against the hand edit as well as against the concurrent command. (Both halves of that were raised
/// by an independent review.)
///
/// `unwrap_or_else` on the poison rather than a propagate: the guarded section holds no invariant
/// across a panic, since it re-reads the file every time, so refusing every later write because one
/// panicked would be the worse outcome.
fn lock_config_writes() -> std::sync::MutexGuard<'static, ()> {
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Is this the refusal [`set_custom_models`] makes when its `expected` token no longer holds?
#[must_use]
pub fn is_stale_model_list(err: &std::io::Error) -> bool {
    err.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync + 'static>::is::<StaleModelList>)
}

/// Replace the user-added ids for one vendor in `config.json`'s `models.custom`.
///
/// The write half of [`read_models_config`], and the only supported way to change the setting other
/// than editing the file by hand. It holds [`set_mirror_enabled`]'s three rules — patch rather than
/// re-serialise, absence rather than a written empty, refuse an unparseable file — through the same
/// [`patch_config`], so there is one implementation of "publish a config change safely" rather than
/// two that can drift.
///
/// # `expected`, and the two properties it does not cost
///
/// `Some(token)` makes the replace **conditional**: the stored list must still be the one
/// [`custom_models_version`] gave that token for, or nothing is written and [`StaleModelList`] comes
/// back. `None` writes unconditionally, which is what every caller did before #370 and what an
/// older client still asks for.
///
/// The check runs **inside** `patch_config`'s read-modify-write, under the lock that serialises
/// every writer of this file, so there is no window between reading the list and replacing it.
///
/// - **Idempotence across a relay retry survives.** A stale token whose write would change nothing
///   — the stored list already *is* `ids` — is accepted rather than refused, so the second delivery
///   of a retried frame answers success instead of inventing a conflict with itself.
/// - **A hand-edited file is still tolerated.** The comparison is against the bytes on disk, not
///   against anything KAX remembers writing, so an edit made in an editor moves the token exactly
///   as a KAX write does and is refused for the same reason: somebody else changed this.
///
/// **An empty `ids` removes the vendor's key**, and removes `models.custom` and `models` with it
/// once they are empty. Absence is the spelling that means "no custom models", the same reasoning
/// `mirror.enabled = None` follows: a file littered with `{"claude": []}` from every vendor a user
/// ever tried is a file that says nothing, and a reader would have to treat the two as equal
/// anyway.
///
/// **Ids are stored verbatim, de-duplicated, in the order given.** Not sorted: this is a picker's
/// order and the person who typed it chose it. De-duplicated because the same id twice is one entry
/// and two rows in a menu.
///
/// # Errors
///
/// `InvalidData` when the existing file is not a JSON object, or its `models` / `models.custom` keys
/// are not objects; the underlying `io::Error` when the directory or the file cannot be written.
pub fn set_custom_models(
    state_dir: &Path,
    vendor: &str,
    models: &[CustomModel],
    default: &DefaultModelWrite,
    expected: Option<&str>,
) -> std::io::Result<PathBuf> {
    let unique = normalise_custom_models(models.iter().cloned());
    let path = config_path(state_dir);
    let vendor = vendor.to_string();
    let expected = expected.map(str::to_string);
    let default = default.clone();
    patch_config(state_dir, "models", move |section| {
        let invalid = |key: &str| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{} has a `models.{key}` key that is not an object; fix it by hand and try again", path.display()),
            )
        };
        // **Both sub-objects are read before either is written**, because the version check below
        // covers the whole section: reading `default` after replacing `custom` would compare the
        // stored default against a document this write had already begun to change.
        let current_default = section
            .get("default")
            .and_then(serde_json::Value::as_object)
            .and_then(|defaults| default_model_in(defaults, &vendor));
        let next_default = default.resolve(current_default.as_deref());
        let custom = section
            .entry("custom")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        let custom = custom.as_object_mut().ok_or_else(|| invalid("custom"))?;
        if let Some(expected) = expected {
            let current = custom_models_in(custom, &vendor);
            // The second half of the condition is what keeps a retried frame idempotent: a write
            // that would change nothing is not a conflict with anybody, least of all with its own
            // first delivery. It is measured over **both** halves of the section, so a retried
            // frame that only moves the default is idempotent exactly as one that only moves the
            // list is.
            let unchanged = current == unique && current_default == next_default;
            if custom_models_version(&current, current_default.as_deref()) != expected && !unchanged
            {
                return Err(std::io::Error::other(StaleModelList));
            }
        }
        if unique.is_empty() {
            custom.remove(&vendor);
        } else {
            custom.insert(
                vendor.clone(),
                serde_json::Value::Array(
                    unique
                        .iter()
                        .map(|model| match &model.name {
                            // **The string form where there is no name**, which is what every file
                            // written before names existed contains and what an older KAX would read.
                            // Emitting `{"id": "..."}` for an unnamed entry would rewrite a user's whole
                            // list into a shape they did not ask for the first time anything saved.
                            None => serde_json::Value::String(model.id.clone()),
                            Some(name) => serde_json::json!({ "id": model.id, "name": name }),
                        })
                        .collect(),
                ),
            );
        }
        if custom.is_empty() {
            section.remove("custom");
        }
        // Absence is the spelling of "no default", exactly as it is for an empty id list, and the
        // husk is removed for the reason `patch_config` removes an empty section: a file littered
        // with `{"claude": ""}` from every vendor somebody ever tried says nothing a reader could
        // act on.
        let defaults = section
            .entry("default")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        let defaults = defaults.as_object_mut().ok_or_else(|| invalid("default"))?;
        match &next_default {
            Some(id) => {
                defaults.insert(vendor.clone(), serde_json::Value::String(id.clone()));
            }
            None => {
                defaults.remove(&vendor);
            }
        }
        if defaults.is_empty() {
            section.remove("default");
        }
        Ok(())
    })
}

/// Patch one top-level section of `config.json`, leaving every other key alone.
///
/// Extracted from [`set_mirror_enabled`] when [`set_custom_models`] needed the same three rules, so
/// there is one implementation rather than two that can drift. Each rule is a defect avoided:
///
/// - **It patches, it does not re-serialise.** Writing a typed struct over the file would reset every
///   tuning key the caller did not name and drop unrelated top-level sections. So the document is
///   parsed as `serde_json::Value` and `edit` is handed the one section it may touch.
/// - **An unparseable file is refused, never overwritten.** The readers above ignore a broken file so
///   the daemon still boots; a write must not silently delete what the user was writing.
/// - **An empty section is removed.** `{"models": {}}` and no `models` key are the same statement, and
///   leaving the husk behind makes a hand-edited file accumulate them.
///
/// The file is not secret (no key material has ever lived in it), so it is written with the ordinary
/// mode rather than through `write_private_json`'s `0o600`.
///
/// # Errors
///
/// `InvalidData` when the file is not a JSON object or the named section is not one, whatever `edit`
/// itself returns, and the underlying `io::Error` when the file cannot be written.
pub(crate) fn patch_config(
    state_dir: &Path,
    section_name: &str,
    edit: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> std::io::Result<()>,
) -> std::io::Result<PathBuf> {
    let _guard = lock_config_writes();
    let path = config_path(state_dir);
    let invalid = |what: &str| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("{} {what}; fix it by hand and try again", path.display()),
        )
    };
    let mut document = match std::fs::read_to_string(&path) {
        Ok(raw) if raw.trim().is_empty() => serde_json::Value::Object(serde_json::Map::new()),
        Ok(raw) => serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|err| invalid(&format!("is not valid JSON ({err})")))?,
        // A missing file is the ordinary first write, not a failure. Anything else (a directory in
        // the way, a permission problem) is reported rather than papered over with an empty document
        // that the write below would then put on disk.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            serde_json::Value::Object(serde_json::Map::new())
        }
        Err(err) => return Err(err),
    };
    let root = document
        .as_object_mut()
        .ok_or_else(|| invalid("is not a JSON object"))?;
    let existing = root
        .entry(section_name)
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let section = existing
        .as_object_mut()
        .ok_or_else(|| invalid(&format!("has a `{section_name}` key that is not an object")))?;
    edit(section)?;
    if section.is_empty() {
        root.remove(section_name);
    }
    std::fs::create_dir_all(state_dir)?;
    let json = serde_json::to_string_pretty(&document)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    // Written to a sibling and **renamed over** the target rather than truncated in place. A write
    // interrupted by a crash or a full disk would otherwise leave a half-written `config.json`,
    // which the next daemon boot reads as "invalid — use the defaults", silently discarding every
    // setting in it. `rename` within one directory replaces atomically on both platforms this ships
    // on. A trailing newline, because this is a file people open in an editor.
    //
    // What this does **not** do is lock: two writers racing still means last-write-wins on the
    // document each of them read. That is a human toggling the same switch in two places at the
    // same second, and the cost is one lost keystroke rather than a corrupt file — a lock file
    // guarding a preferences file is machinery with its own failure modes (a stale lock is a
    // setting nobody can change). That claim depends entirely on [`scratch_path`] giving each
    // writer its own file: a shared one puts the corruption straight back, because one writer's
    // truncated-and-half-rewritten scratch is what the other's `rename` would publish.
    let scratch = scratch_path(&path);
    std::fs::write(&scratch, format!("{json}\n"))?;
    if let Err(err) = std::fs::rename(&scratch, &path) {
        let _ = std::fs::remove_file(&scratch);
        return Err(err);
    }
    Ok(path)
}

impl MirrorConfig {
    /// Apply this file's overrides to `kax-daemon-support`'s tuning defaults.
    ///
    /// `MirrorTuning` was shaped for exactly this (its docs say so), so the merge is field-wise and
    /// there is nothing to translate but the units: the config says *hours* for freshness and
    /// *milliseconds* for the rescan interval, because those are the units a human writes.
    #[must_use]
    pub fn tuning(&self) -> kax_daemon_support::mirror::MirrorTuning {
        let mut tuning = kax_daemon_support::mirror::MirrorTuning::default();
        // Both of these now *introduce* a bound that is absent by default rather than narrowing one
        // that is always there. Somebody who wrote `freshnessHours` into this file asked for the old
        // behaviour and still gets it; everybody else gets every conversation they ever had.
        if let Some(hours) = self.freshness_hours.filter(|h| *h > 0.0) {
            tuning.freshness = Some(Duration::from_secs_f64(hours * 3600.0));
        }
        if let Some(ms) = self.rescan_ms.filter(|ms| *ms > 0) {
            tuning.rescan = Duration::from_millis(ms);
        }
        if let Some(bytes) = self.backfill_bytes {
            tuning.backfill_bytes = Some(bytes);
        }
        if let Some(max) = self.max_listed_mirrors.filter(|m| *m > 0) {
            tuning.max_listed_mirrors = Some(max);
        }
        tuning
    }
}

/// One relay binding — `bindings/<bindingId>.json`.
///
/// The field order is `pair.ts:206-213`'s object literal rather than this module's reading order,
/// because `Serialize` writes declaration order and `JSON.stringify` writes insertion order: a
/// binding written by one CLI and one written by the other should be the same bytes, not merely
/// the same JSON.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub binding_id: String,
    pub relay_url: String,
    pub machine_id: String,
    pub public_key: String,
    /// Never logged, never put in `daemon.info` (§7.3: ids and URLs only).
    pub secret_key: String,
    #[serde(default)]
    pub workspace_id: String,
    /// Which of this machine's accounts enrolled it — [`Account::account_id`], or empty for a
    /// binding written before accounts existed and for a `--machine-only` enrolment nobody signed
    /// in for.
    ///
    /// `#[serde(default)]` and last in declaration order, both for the same reason `workspace_id`
    /// is: an existing `bindings/<id>.json` must keep parsing, and the keys before it must keep
    /// their positions so a binding written by the previous version is a prefix of one written by
    /// this one.
    #[serde(default)]
    pub account_id: String,
    /// The owner's root public key (`User.recoveryPublicKey`) as it stood when this machine was
    /// enrolled — the key a device certificate is verified against.
    ///
    /// # What pinning buys, and what it does not
    ///
    /// The relay serves this, so a hostile relay can lie the *first* time and there is no way for a
    /// daemon to know. What it cannot do is lie **differently later**: once this file records a
    /// value, a substituted root is visible as a mismatch rather than accepted as the truth. That
    /// turns "trust the relay forever" into "trust it once, at a moment an operator chose, on a
    /// machine they were standing at" — which is the whole of what a pin is for, and overstating it
    /// would be worse than not having one.
    ///
    /// Empty means **nothing to pin**, not "pin the empty key": a relay that predates the field
    /// sends none, and an account that never provisioned recovery has no root at all. A daemon
    /// treating empty as a pin would refuse every certificate on earth.
    ///
    /// `#[serde(default)]` and last, for the reason `account_id` gives: an existing
    /// `bindings/<id>.json` must keep parsing, and a binding written by the previous version has to
    /// stay a prefix of one written by this one.
    #[serde(default)]
    pub owner_recovery_public_key: String,
    /// Pinned workspace trust mode recorded at enrolment (`"trusted"` or `"private"`, or empty on
    /// bindings written before #981, which were all trusted).
    ///
    /// Immutable once pinned to `"private"`: a private-pinned binding never seals keys to the
    /// relay regardless of what the relay later claims (downgrade protection, DESIGN.md §10).
    /// Moving private -> trusted requires explicit re-enrolment by the machine owner.
    ///
    /// `#[serde(default)]` and last in declaration order so every existing `bindings/<id>.json`
    /// keeps parsing and stays a prefix of one written by this version.
    #[serde(default)]
    pub trust_mode: String,
}

impl Binding {
    /// Parsed workspace trust mode for this binding, defaulting legacy empty values to `Trusted`.
    #[must_use]
    pub fn parsed_trust_mode(&self) -> kax_protocol::generated::WorkspaceTrustMode {
        if self.trust_mode == "private" {
            kax_protocol::generated::WorkspaceTrustMode::Private
        } else {
            kax_protocol::generated::WorkspaceTrustMode::Trusted
        }
    }
}

/// `user.json` — this machine's *human* identity, used only to authenticate archive uploads.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserConfig {
    pub relay_url: String,
    pub user_id: String,
    pub public_key: String,
    pub secret_key: String,
    pub display_name: String,
}

#[must_use]
pub fn user_config_path(config_dir: &Path) -> PathBuf {
    config_dir.join("user.json")
}

#[must_use]
pub fn read_user_config(config_dir: &Path) -> Option<UserConfig> {
    let raw = std::fs::read_to_string(user_config_path(config_dir)).ok()?;
    match serde_json::from_str(&raw) {
        Ok(config) => Some(config),
        Err(err) => {
            eprintln!("[kax] user.json is invalid ({err}) -- ignoring it");
            None
        }
    }
}

/// `writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 })`, plus a tightening.
///
/// The mode is applied through `std::os::unix` where the concept exists; on Windows the file
/// inherits the state dir's owner-only ACL ([`crate::harden`]). It is applied at create time *and*
/// re-applied to a file that already existed (#755): `writeFileSync`'s `mode` only ever did the
/// former, so a secrets file written by an older build or restored from a backup at `0o644` stayed
/// that way however many times it was rewritten.
fn write_private_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(value)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    // Best-effort: a filesystem that refuses `chmod` (SMB, FAT) must not turn into a failed login.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    std::io::Write::write_all(&mut file, json.as_bytes())
}

/// `create_dir_all`, then `0o700` on the leaf where the concept exists.
///
/// For the directories a login creates to hold key material — the config dir itself and
/// `bindings/`. Only the leaf is tightened: its parents are the user's (`~`, usually), not ours.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Persist `user.json`, creating the config dir if it is missing — `pair.ts:268-270`.
///
/// The config dir is created `0o700` (#755). It used to be `0o755`, reproducing a TypeScript
/// `mkdirSync` that passed no mode; that CLI no longer exists, and a directory holding the user's
/// identity key has no reason to be listable by other accounts.
///
/// # Errors
///
/// Propagates the directory or file write failure. The caller reports it; there is no useful
/// fallback for "the identity could not be saved" other than saying so.
pub fn write_user_config(config_dir: &Path, config: &UserConfig) -> std::io::Result<PathBuf> {
    create_private_dir(config_dir)?;
    let path = user_config_path(config_dir);
    write_private_json(&path, config)?;
    Ok(path)
}

#[must_use]
pub fn binding_path(config_dir: &Path, binding_id: &str) -> PathBuf {
    config_dir
        .join("bindings")
        .join(format!("{binding_id}.json"))
}

/// Where a binding's uplink keeps the account roots it pinned on first use (issue #924).
///
/// Beside `bindings/` rather than in it, because `read_bindings` reads every file there as a
/// binding. Deliberately not a member of the binding file itself: the daemon would then be
/// rewriting a file `kax pair` also writes, and a pin landing between pair's read and its write
/// would lose one of the two.
#[must_use]
pub fn root_pins_path(config_dir: &Path, binding_id: &str) -> PathBuf {
    config_dir
        .join("root_pins")
        .join(format!("{binding_id}.json"))
}

/// Persisted high-water mark for accepted owner-signed share manifests for one binding (#941, #981).
#[must_use]
pub fn share_manifest_versions_path(config_dir: &Path, binding_id: &str) -> PathBuf {
    config_dir
        .join("share_manifest_versions")
        .join(format!("{binding_id}.json"))
}

/// `appendBinding` — one file per binding, named by its id.
///
/// "Append" is the TypeScript's word and describes the *set*, not the file: an enrolment against a
/// relay this machine already has a binding for overwrites that one file and leaves every other
/// binding alone.
///
/// # Errors
///
/// Propagates the directory or file write failure.
pub fn append_binding(config_dir: &Path, binding: &Binding) -> std::io::Result<PathBuf> {
    create_private_dir(&config_dir.join("bindings"))?;
    let path = binding_path(config_dir, &binding.binding_id);
    write_private_json(&path, binding)?;
    Ok(path)
}

/// Every configured binding, sorted by id.
///
/// **The legacy single-`relay.json` fallback is ported**, because it is not legacy on disk: a
/// machine paired before the multi-binding split still has one, and `readBindings` synthesises a
/// binding id for it with `sha256(relayUrl|machineId)[..12]`. Dropping the fallback would silently
/// un-pair those machines — the daemon would start, advertise nothing, and look healthy.
///
/// The synthesised id is **not** reproduced here, and the reason has narrowed to one: a *wrong* id
/// is worse than none, because it would advertise a second identity to the relay for a machine that
/// already has one. (This crate now links sha2 for [`account_id_for`], so "no hash available" has
/// stopped being the other reason — the remaining one is sufficient on its own.)
/// A `relay.json` with no `bindings/` directory is
/// therefore reported as a configuration the Rust daemon declines to use, loudly, rather than
/// answered with a guess. Stated in the message the operator sees.
#[must_use]
pub fn read_bindings(config_dir: &Path) -> Vec<Binding> {
    let mut bindings: Vec<Binding> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(config_dir.join("bindings")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            match serde_json::from_str::<Binding>(&raw) {
                Ok(binding) => bindings.push(binding),
                Err(err) => eprintln!("[kax] {} is invalid ({err}) -- ignoring it", path.display()),
            }
        }
    }
    if bindings.is_empty() && config_dir.join("relay.json").exists() {
        eprintln!(
            "[kax] {} holds a pre-multi-binding relay.json and no bindings/ directory. This \
             daemon does not synthesise the binding id for it; re-run `kax login` to write a \
             bindings/ entry. Starting without a relay uplink.",
            config_dir.display()
        );
    }
    bindings.sort_by(|a, b| a.binding_id.cmp(&b.binding_id));
    bindings
}

/// Whether two spellings name the same relay, ignoring one trailing slash.
///
/// Three copies of this rule existed before it was named here — `login_verb`, `machine_verb` and
/// the client's `sameRelay` — and they have to agree: a binding stores whatever URL the enrolment
/// used, the client holds whatever the membership was saved with, and `https://relay.test` against
/// `https://relay.test/` deciding they are two relays is how a machine gets enrolled twice. This is
/// the Rust home of it; `packages/client/src/daemon/enrolment.ts` is the TypeScript one.
#[must_use]
pub fn same_relay(a: &str, b: &str) -> bool {
    a.strip_suffix('/').unwrap_or(a) == b.strip_suffix('/').unwrap_or(b)
}

/// Whether `binding` already covers `(relay_url, workspace_id, account_id)` — **the one-machine
/// invariant**.
///
/// # Why the tuple is these three fields
///
/// A daemon must end up with **one machine in one workspace**, and the relay cannot enforce that:
/// `Machine` has `UNIQUE ("publicKey")` and a non-unique `Machine_workspaceId_idx`, no column
/// identifies the host, and every enrolment mints a fresh keypair — so every enrolment is unique by
/// construction and the relay has no way to know two rows are the same computer
/// (`services/api/migrations/00003_public_baseline.sql`). Enforcement therefore has to be local, in
/// the config directory, which is the only place the box is known at all.
///
/// The harm is not untidiness. Projects are **daemon**-scoped — one `ProjectManager` over
/// `state_dir/state.json` with `worktree_root = state_dir/worktrees`, built before any binding and
/// shared by every uplink — while the relay attributes a checkout to a *machine*
/// (`ProjectCheckout.machineId text NOT NULL`, with no unique index on that table at all). Two
/// bindings in one workspace therefore advertise the *same local directory* as two checkouts under
/// two machine ids, and nothing on either side can tell they are one path on one box. `Session`
/// has the same shape.
///
/// **`account_id` is part of the key, deliberately.** `Machine.ownerUserId` is the enroller, each
/// binding holds its own `secret_key` at mode `0o600`, and two humans sharing a box must get
/// separate machine rows — collapsing them would mean sharing a private key between accounts, which
/// is a security regression rather than a tidy-up. An empty `account_id` (`--machine-only`, or a
/// binding written before accounts existed) is a value like any other, so two machine-only
/// enrolments on one relay still collapse to one.
///
/// **An empty `workspace_id` on either side matches everything on its relay.** Those exist —
/// bindings predating the field, and enrolments whose key named no workspace — and this is the same
/// rule the GUI already applies when it decides whether to offer the "add this machine" row
/// (`servesTarget` in `packages/client/src/daemon/enrolment.ts`). Stated rather than left implicit,
/// because it has a consequence worth knowing: a binding that names no workspace *satisfies* the
/// invariant for every named workspace on its relay, so it blocks a later named enrolment by the
/// same account. The escape hatch is the binding file, which an operator can delete.
///
/// The alternative — treating an unscoped binding as disjoint from every named workspace — was
/// considered and refused, because the two failure modes are not symmetric. A false *match* costs a
/// refused enrolment an operator can undo by deleting one file. A false *miss* mints a second machine
/// row on the relay, and the relay serves no machine-delete, so nothing can undo it. It is also the
/// rule the GUI already applies when deciding whether to offer the row, and two disagreeing answers
/// to "is this box already enrolled" would be worse than either. (Raised by review, which was right
/// that the false refusal is real.)
#[must_use]
pub fn binding_serves(
    binding: &Binding,
    relay_url: &str,
    workspace_id: &str,
    account_id: &str,
) -> bool {
    same_relay(&binding.relay_url, relay_url)
        && binding.account_id == account_id
        && (binding.workspace_id.is_empty()
            || workspace_id.is_empty()
            || binding.workspace_id == workspace_id)
}

/// The binding that already serves this tuple, if there is one. See [`binding_serves`].
///
/// Sorted by id through [`read_bindings`], so a config directory holding two matches (written before
/// the invariant existed) answers the same one every time rather than whichever the filesystem
/// happened to hand back first.
#[must_use]
pub fn find_binding(
    config_dir: &Path,
    relay_url: &str,
    workspace_id: &str,
    account_id: &str,
) -> Option<Binding> {
    read_bindings(config_dir)
        .into_iter()
        .find(|binding| binding_serves(binding, relay_url, workspace_id, account_id))
}

/// `accounts/<accountId>.json` — one relay account this machine is signed in to.
///
/// The multi-account counterpart of [`UserConfig`], which held exactly one of these and so could
/// not say *which* identity a command was acting as once a machine had two. Fields are
/// `UserConfig`'s five in their existing order with `account_id` in front, the way [`Binding`]
/// leads with `binding_id`.
///
/// # The fields after `display_name`
///
/// The original six were frozen on the grounds that "any further field would be a guess about
/// what the later slices of issue #203 need". They are no longer a guess: the desktop app is
/// moving its credentials off webview `localStorage` onto this store, and these are the members
/// of its `JoinedServer` (`packages/client/src/store/context.ts:120-143`) that a record has to
/// carry for the GUI and the CLI to be signed in to the *same* account rather than to two.
///
/// Every one is `#[serde(default)]`, so an `accounts/<id>.json` written by the code that had six
/// fields still deserialises. That is the compatibility bar for this change: a machine that
/// signed in before the upgrade must not read as signed out after it.
/// `Default` exists for the `..Default::default()` tail at construction sites, so that adding a
/// field here does not turn every literal into a positional constructor call -- transposing
/// `public_key` and `secret_key` in one would be catastrophic and silent, and named fields are what
/// prevent it. A defaulted `Account` is not a usable identity: its keys are empty strings.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub account_id: String,
    pub relay_url: String,
    pub user_id: String,
    pub public_key: String,
    /// Never logged. It is also a *decryption* key -- archive grants are sealed to it -- which is
    /// why [`migrate_user_config`] copies rather than moves and sign-out must not discard it.
    pub secret_key: String,
    pub display_name: String,
    /// The device this keypair is enrolled as, as the relay named it.
    #[serde(default)]
    pub device_id: Option<String>,
    /// The user secret key: the E2E key material, not the transport credential. Also a decryption
    /// key, so [`sign_out_account`] keeps it for the same reason it keeps `secret_key`.
    #[serde(default)]
    pub usk: Option<String>,
    #[serde(default)]
    pub recovery_public_key: Option<String>,
    #[serde(default)]
    pub recovery_secret_key: Option<String>,
    /// Cleared by [`sign_out_account`], because that is the one credential sign-out revokes
    /// (#203 SF decision 5). A revoked token on disk is a liability with no remaining use.
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// The client's ICE policy preference for this account. Not a credential; it lives here so
    /// that the GUI has no second store to keep in step with this one.
    #[serde(default)]
    pub relay_only: bool,
    /// Signed out per #203 SF: no longer an identity, but still the home of a decryption key.
    ///
    /// A flag rather than an unlink, and both halves matter. Deleting the file would discard a key
    /// archive grants are sealed to (#180), *and* it would empty `accounts/` on a single-account
    /// machine, which is the one condition under which [`migrate_user_config`] re-migrates a
    /// `user.json` nothing ever deletes -- resurrecting the identity that was just signed out.
    #[serde(default)]
    pub signed_out: bool,
    /// A retained key after confirmed relay deletion is not a sign-in suggestion.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted_at_relay: bool,
}

/// On-disk envelope for `accounts/<id>.json`. Keeps `secret_custody` strictly an on-disk storage
/// concern so in-memory `Account` consumers and `kax accounts list --json` stay unaffected (#996 §2).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAccount {
    #[serde(flatten)]
    account: Account,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret_custody: Option<String>,
}

impl Account {
    /// Whether this record is usable as an identity. See [`Account::signed_out`].
    #[must_use]
    pub fn is_signed_in(&self) -> bool {
        !self.signed_out
    }
}

/// `sha256("{relayUrl}|{userId}")[..12]`, lower-case hex.
///
/// The same construction as `binding_id_for` in the CLI, deliberately: both values are **file
/// names**, and one derivation for both is what keeps `accounts/` and `bindings/` legible side by
/// side.
///
/// # Why the relay URL is not canonicalised
///
/// `binding_id_for` hashes the raw string. Canonicalising here alone would make the two ids
/// disagree about what one relay is; canonicalising *both* would rename every existing
/// `bindings/<id>.json` and silently un-pair every paired machine, which is the failure
/// [`read_bindings`] already refuses to risk. So two spellings of one relay yield two accounts --
/// exactly as they already yield two bindings. A property inherited, not introduced.
///
/// # Why `userId` and not the device key
///
/// An account id has to survive key rotation, or a re-login would orphan the record it should be
/// reattaching to. Keying on the user is what lets a re-login reuse the stored keypair instead of
/// minting a second device the relay will keep sealing grants to.
#[must_use]
pub fn account_id_for(relay_url: &str, user_id: &str) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(format!("{relay_url}|{user_id}").as_bytes());
    let mut hex = String::with_capacity(12);
    for byte in digest.iter().take(6) {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// Two spellings of one relay URL, differing only by a trailing slash, are one relay.
///
/// The CLI's `same_relay` has always compared this way, and `resolve_account` comparing exactly
/// would mean `--relay http://r/` failed to select an account stored as `http://r` while
/// `kax login` matched it. One rule, in the place both can reach.
///
/// Deliberately *not* full URL canonicalisation: [`account_id_for`] hashes the raw string, so
/// anything cleverer here would select an account whose id was derived from different bytes.
#[must_use]
pub fn same_relay_url(a: &str, b: &str) -> bool {
    a.strip_suffix('/').unwrap_or(a) == b.strip_suffix('/').unwrap_or(b)
}

#[must_use]
pub fn accounts_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("accounts")
}

#[must_use]
pub fn account_path(config_dir: &Path, account_id: &str) -> PathBuf {
    accounts_dir(config_dir).join(format!("{account_id}.json"))
}

/// The active-account pointer.
///
/// It sits **beside** `accounts/`, not inside it: under `accounts/` the `*.json` scan in
/// [`read_accounts`] would pick it up and log it as a malformed account on every read.
#[must_use]
pub fn active_account_path(config_dir: &Path) -> PathBuf {
    config_dir.join("active-account.json")
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivePointer {
    account_id: String,
}

/// Persist one account — `accounts/<accountId>.json`, `0600` where the OS has modes.
///
/// "Append" in [`append_binding`]'s sense: signing in to an account this machine already holds
/// rewrites that one file and leaves every other account alone. That is what makes a second
/// `kax login` on the same relay additive instead of destructive.
///
/// # Errors
///
/// Propagates the directory or file write failure.
pub fn append_account(config_dir: &Path, account: &Account) -> std::io::Result<PathBuf> {
    let vault = crate::credential_vault::OsSecretVault;
    append_account_with_vault(
        config_dir,
        account,
        crate::credential_vault::VaultMode::from_env(),
        &vault,
    )
}

/// Like [`append_account`], with an explicit [`crate::credential_vault::VaultMode`] and
/// [`crate::credential_vault::SecretVault`] implementation so tests can verify OS keychain custody,
/// headless fallback, and plaintext migration deterministically (#996 §2).
///
/// # Errors
///
/// Propagates directory/file write failures, identity collisions, or vault failures when
/// `mode == VaultMode::Keychain`.
pub fn append_account_with_vault(
    config_dir: &Path,
    account: &Account,
    mode: crate::credential_vault::VaultMode,
    vault: &dyn crate::credential_vault::SecretVault,
) -> std::io::Result<PathBuf> {
    let _lock = lock_account_writes(config_dir)?;
    append_account_locked(config_dir, account, mode, vault)
}

fn lock_account_writes(config_dir: &Path) -> std::io::Result<std::fs::File> {
    create_private_dir(&accounts_dir(config_dir))?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(config_dir.join(".accounts.lock"))?;
    file.lock()?;
    Ok(file)
}

/// Keep the identity check and its write in one critical section. Never
/// hold the lock across a relay request.
pub(crate) fn save_checked_account(
    config_dir: &Path,
    account: &Account,
    check: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _lock = lock_account_writes(config_dir).map_err(|e| e.to_string())?;
    check()?;
    append_account_locked(
        config_dir,
        account,
        crate::credential_vault::VaultMode::from_env(),
        &crate::credential_vault::OsSecretVault,
    )
    .map(|_| ())
    .map_err(|e| e.to_string())?;
    // Never let an inaccessible pointer prevent saving the retired credential.
    if account.deleted_at_relay
        && read_active_account_id(config_dir).as_ref() == Some(&account.account_id)
    {
        clear_active_account_id(config_dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Change only the named account's ICE policy. Do not hydrate or rewrite vault keys
/// or replace other settings with a stale snapshot from a desktop window.
pub fn set_account_relay_only(
    config_dir: &Path,
    id: &str,
    relay_url: &str,
    user_id: &str,
    enabled: bool,
) -> Result<(), String> {
    if id != account_id_for(relay_url, user_id) {
        return Err("Relay account changed".into());
    }
    let _lock = lock_account_writes(config_dir).map_err(|e| e.to_string())?;
    let path = account_path(config_dir, id);
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let account: Account = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if account.account_id != id
        || account.user_id != user_id
        || account.relay_url != relay_url
        || account.signed_out
        || account.deleted_at_relay
    {
        return Err("Relay account changed".into());
    }
    let mut record: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    record["relayOnly"] = enabled.into();
    write_private_json(&path, &record).map_err(|e| e.to_string())
}

fn append_account_locked(
    config_dir: &Path,
    account: &Account,
    mode: crate::credential_vault::VaultMode,
    vault: &dyn crate::credential_vault::SecretVault,
) -> std::io::Result<PathBuf> {
    use crate::credential_vault::{
        is_ephemeral_config_dir, vault_key_for, AccountSecrets, StoredCustody, VaultMode,
        CUSTODY_KEYCHAIN,
    };

    // `0o700`, like `bindings/` and for a stronger reason: this is the directory holding the root
    // key and the recovery key (#755).
    create_private_dir(&accounts_dir(config_dir))?;
    let path = account_path(config_dir, &account.account_id);
    // `account_id` is a 48-bit truncation, so two different identities *can* land on one file name.
    // Rewriting the file in that case would replace another account's secret key -- unreadable
    // archives, and no error until somebody opens a transcript. Rare enough to refuse rather than
    // design around, consequential enough not to leave silent.
    let mut existing_keychain_custody = false;
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(existing) = serde_json::from_str::<PersistedAccount>(&raw) {
            let same_identity = same_relay_url(&existing.account.relay_url, &account.relay_url)
                && existing.account.user_id == account.user_id;
            if !same_identity {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!(
                        "account id {} is already held by {} on {} -- refusing to overwrite a different identity's key",
                        account.account_id, existing.account.user_id, existing.account.relay_url
                    ),
                ));
            }
            existing_keychain_custody =
                existing.secret_custody.as_deref() == Some(CUSTODY_KEYCHAIN);
        }
    }

    let mut persisted_account = account.clone();
    let mut secret_custody: Option<String> = None;
    let mut stored_external_key: Option<(String, Option<AccountSecrets>)> = None;
    let secrets = AccountSecrets {
        secret_key: account.secret_key.clone(),
        usk: account.usk.clone(),
        recovery_secret_key: account.recovery_secret_key.clone(),
        refresh_token: account.refresh_token.clone(),
    };
    let use_vault = match mode {
        VaultMode::File => false,
        VaultMode::Keychain => !secrets.is_empty(),
        VaultMode::Auto => !secrets.is_empty() && !is_ephemeral_config_dir(config_dir),
    };
    if use_vault {
        let key = vault_key_for(config_dir, &account.account_id);
        let previous_vault_secrets = if existing_keychain_custody {
            vault.load(&key, CUSTODY_KEYCHAIN).ok().flatten()
        } else {
            None
        };
        match vault.store(&key, &secrets) {
            Ok(custody) => {
                persisted_account.secret_key.clear();
                persisted_account.usk = None;
                persisted_account.recovery_secret_key = None;
                persisted_account.refresh_token = None;
                secret_custody = Some(match custody {
                    StoredCustody::ExternalKeychain => {
                        stored_external_key = Some((key, previous_vault_secrets));
                        CUSTODY_KEYCHAIN.to_string()
                    }
                    StoredCustody::InlineEnvelope(blob) => blob,
                });
            }
            Err(err) if mode == VaultMode::Keychain => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "credential vault custody required ({}) but OS vault failed: {err}",
                        crate::credential_vault::VAULT_MODE_ENV
                    ),
                ));
            }
            Err(err) => {
                // Transparent headless fallback: keep hardened 0o600 / Windows ACL file custody.
                eprintln!(
                    "[kax] credential vault unavailable ({err}) -- falling back to 0600 file custody for {}",
                    account.account_id
                );
            }
        }
    }
    let envelope = PersistedAccount {
        account: persisted_account,
        secret_custody,
    };
    if let Err(err) = write_private_json(&path, &envelope) {
        // Roll back the external keychain write so a failed file write neither orphans a new
        // entry nor leaves an existing account pointing at mismatched secrets.
        if let Some((key, previous)) = stored_external_key {
            if let Some(prev_secrets) = previous {
                let _ = vault.store(&key, &prev_secrets);
            } else {
                let _ = vault.delete(&key);
            }
        }
        return Err(err);
    }
    Ok(path)
}

/// Every account on this machine, sorted by id.
///
/// Obeys the module rule: an invalid file is logged and skipped, never fatal. One unparseable
/// account must not hide the others, or a single corrupt file would read as "not signed in".
#[must_use]
pub fn read_accounts(config_dir: &Path) -> Vec<Account> {
    let vault = crate::credential_vault::OsSecretVault;
    read_accounts_with_vault(config_dir, &vault)
}

/// Like [`read_accounts`], hydrating vaulted records through `vault` (#996 §2).
#[must_use]
pub fn read_accounts_with_vault(
    config_dir: &Path,
    vault: &dyn crate::credential_vault::SecretVault,
) -> Vec<Account> {
    let mut accounts: Vec<Account> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(accounts_dir(config_dir)) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            match serde_json::from_str::<PersistedAccount>(&raw) {
                Ok(PersistedAccount {
                    mut account,
                    secret_custody,
                }) => {
                    if let Some(custody) = secret_custody {
                        let key =
                            crate::credential_vault::vault_key_for(config_dir, &account.account_id);
                        match vault.load(&key, &custody) {
                            Ok(Some(secrets)) => {
                                account.secret_key = secrets.secret_key;
                                account.usk = secrets.usk;
                                account.recovery_secret_key = secrets.recovery_secret_key;
                                account.refresh_token = secrets.refresh_token;
                            }
                            Ok(None) => {
                                eprintln!(
                                    "[kax] {} references credential vault ({custody}) but no entry was found -- ignoring it",
                                    path.display()
                                );
                                continue;
                            }
                            Err(err) => {
                                eprintln!(
                                    "[kax] {} could not load secrets from credential vault ({err}) -- ignoring it",
                                    path.display()
                                );
                                continue;
                            }
                        }
                    }
                    accounts.push(account);
                }
                Err(err) => eprintln!("[kax] {} is invalid ({err}) -- ignoring it", path.display()),
            }
        }
    }
    accounts.sort_by(|a, b| a.account_id.cmp(&b.account_id));
    accounts
}

#[must_use]
pub fn read_active_account_id(config_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(active_account_path(config_dir)).ok()?;
    match serde_json::from_str::<ActivePointer>(&raw) {
        Ok(pointer) => Some(pointer.account_id),
        Err(err) => {
            eprintln!("[kax] active-account.json is invalid ({err}) -- ignoring it");
            None
        }
    }
}

/// # Errors
///
/// Propagates the directory or file write failure.
pub fn write_active_account_id(config_dir: &Path, account_id: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(config_dir)?;
    let path = active_account_path(config_dir);
    write_private_json(
        &path,
        &ActivePointer {
            account_id: account_id.to_string(),
        },
    )?;
    Ok(path)
}

/// Drop the active pointer, leaving no account selected.
///
/// A missing file is success: the post-condition is "no pointer", and `NotFound` already satisfies
/// it. Anything else propagates, because a pointer that survives a sign-out would name a signed-out
/// account on the next command.
///
/// # Errors
///
/// Propagates a removal failure other than `NotFound`.
pub fn clear_active_account_id(config_dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(active_account_path(config_dir)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Sign one account out: #203 SF decision 5, on disk.
///
/// Sets [`Account::signed_out`], clears [`Account::refresh_token`], and **keeps everything else** --
/// the device keypair, the `usk`, the recovery keys, the binding and all daemon-local state. The
/// revocation half (`POST /auth/logout`) belongs to the caller, because this module does no I/O
/// beyond the state dir; what it guarantees is that the local record stops being an identity
/// without ceasing to be a key.
///
/// Identified by `(relay_url, user_id)` rather than by an account id: that pair is what both the
/// CLI and the desktop app hold, and [`account_id_for`] is the one place allowed to turn it into a
/// file name.
///
/// # Order of writes
///
/// The record first, the pointer second. A crash between them leaves a signed-out account still
/// named as active, which [`resolve_account`] refuses with
/// [`AccountRefusal::ActiveAccountSignedOut`] -- recoverable, and honest about what it found. The
/// reverse order would leave a *revoked* account resolving as a live identity, which is the failure
/// worth avoiding.
///
/// # Errors
///
/// [`std::io::ErrorKind::NotFound`] when no account matches, so a caller can tell "signed out" from
/// "there was nothing to sign out of" instead of reporting success either way. Otherwise propagates
/// the write failure.
pub fn sign_out_account(
    config_dir: &Path,
    relay_url: &str,
    user_id: &str,
) -> std::io::Result<Account> {
    let _lock = lock_account_writes(config_dir)?;
    let found = read_accounts(config_dir)
        .into_iter()
        .find(|a| same_relay_url(&a.relay_url, relay_url) && a.user_id == user_id);
    let Some(mut account) = found else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("no account for {user_id} on {relay_url} on this machine"),
        ));
    };
    account.signed_out = true;
    account.refresh_token = None;
    write_private_json(&account_path(config_dir, &account.account_id), &account)?;
    if read_active_account_id(config_dir).as_deref() == Some(account.account_id.as_str()) {
        clear_active_account_id(config_dir)?;
    }
    Ok(account)
}

/// Bring a pre-multi-account `user.json` into `accounts/`, once.
///
/// Returns the migrated account when it did the work, `None` when there was nothing to do --
/// which covers both "already migrated" and "never signed in", because neither is a problem to
/// report.
///
/// # Three properties, each load-bearing
///
/// **`user.json` is left on disk.** The obvious tidy-up is to delete it, and it is the one thing
/// this must not do: the file holds a secret key that archive grants are sealed to (see
/// [`Account::secret_key`]), so a migration that loses it forfeits the account's own archives
/// with no error until somebody tries to read a transcript back. Leaving it also makes the
/// migration reversible by deleting a directory.
///
/// **It is skipped entirely once `accounts/` is populated.** Otherwise a stale `user.json` would
/// resurrect an account the user had signed out of, on every command. "Populated" counts
/// signed-out records deliberately -- see [`Account::signed_out`]: sign-out keeps the file, so this
/// guard keeps holding for a machine whose only account has been signed out, which is precisely the
/// case that would otherwise resurrect it. That is why sign-out is a flag and not an unlink.
///
/// **It is idempotent.** Re-running it writes the same bytes to the same path, so an interrupted
/// migration is repaired by the next command rather than needing a repair tool.
pub fn migrate_user_config(config_dir: &Path) -> Option<Account> {
    if !read_accounts(config_dir).is_empty() {
        return None;
    }
    let user = read_user_config(config_dir)?;
    let account = Account {
        account_id: account_id_for(&user.relay_url, &user.user_id),
        relay_url: user.relay_url,
        user_id: user.user_id,
        public_key: user.public_key,
        secret_key: user.secret_key,
        display_name: user.display_name,
        ..Default::default()
    };
    // A record already sits at this id but did not parse (`read_accounts` skipped it, which is how
    // the store looked empty). It may be a signed-out record or a later key; overwriting it with
    // `user.json` would resurrect an identity or replace a decryption key. Leave it for the
    // unreadable-account refusals to report. (Raised by an independent review, #203.)
    if account_path(config_dir, &account.account_id).exists() {
        return None;
    }
    if let Err(err) = append_account(config_dir, &account) {
        // Returned anyway, and that is the point: [`resolve_account`] uses this value when
        // `accounts/` is empty, so a machine whose disk refused the write keeps working as the
        // identity it has always had instead of reporting itself signed out.
        eprintln!("[kax] user.json could not be migrated into accounts/ ({err}) -- continuing with user.json");
        return Some(account);
    }
    // Only after the account is durable: a pointer to a file that failed to write would be a
    // dangling active account on the very first read.
    //
    // And only when there is no pointer yet. A concurrent `kax login` may have written its own
    // account and made it active between the emptiness check above and here; overwriting would
    // silently move the user back to the legacy identity after they had chosen another.
    if read_active_account_id(config_dir).is_none() {
        if let Err(err) = write_active_account_id(config_dir, &account.account_id) {
            eprintln!("[kax] the active account could not be recorded ({err})");
        }
    }
    Some(account)
}

/// Why "who am I" could not be answered.
///
/// Every variant carries what the operator needs to act, and none of them guesses. Acting as the
/// wrong identity is worse than refusing: it would spend another account's credential and attach
/// to another account's sessions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountRefusal {
    /// Nothing on disk at all.
    NotSignedIn,
    /// A relay was named that holds more than one of this machine's accounts.
    AmbiguousRelay {
        relay_url: String,
        account_ids: Vec<String>,
    },
    /// The active pointer names an account that is gone, and there is no single obvious successor.
    ActiveAccountGone {
        account_id: String,
        account_ids: Vec<String>,
    },
    /// The active account's file is present but unreadable. Distinct from `Gone` deliberately: a
    /// corrupt file must not be answered by acting as somebody else.
    ActiveAccountUnreadable { account_id: String },
    /// The active pointer names an account that has been signed out.
    ///
    /// Reachable only when a sign-out was interrupted between writing the record and clearing the
    /// pointer (see [`sign_out_account`]), or when the files were edited by hand -- **and** when at
    /// least one other account is still signed in. With no signed-in account left the empty-list
    /// branch above answers [`Self::NotSignedIn`] first, which is the better sentence for a machine
    /// that holds no usable identity at all. (The narrower condition was raised by an independent
    /// review; the variant is still reachable, and its test exercises the two-account case.)
    ///
    /// It exists as its own variant for the same reason `Unreadable` does: a signed-out account must
    /// not be reported as corrupt, and must not be silently replaced by whichever other identity
    /// happens to be readable.
    ActiveAccountSignedOut { account_id: String },
    /// `--account <id>` named an id this machine does not hold. Never answered by falling back to
    /// the active account: the operator asked for one identity by name, and acting as another would
    /// be the exact substitution the flag exists to prevent.
    NoSuchAccount {
        account_id: String,
        account_ids: Vec<String>,
    },
    /// `--account <id>` named an account that has been signed out. Its record stays on disk as the
    /// home of a decryption key ([`Account::signed_out`]), so "no such account" would be untrue.
    NamedAccountSignedOut { account_id: String },
    /// `--account <id>` named an account whose file is present but does not parse.
    NamedAccountUnreadable { account_id: String },
    /// `--account <id>` and a relay URL that is not that account's relay.
    ///
    /// An account is bound to exactly one relay (#203's flat model), so this pair names two
    /// different identities' worth of intent. Refused rather than answered with the account's own
    /// relay or with the URL: either guess would send one account's credential somewhere the
    /// operator did not ask for it to go.
    AccountRelayMismatch {
        account_id: String,
        account_relay_url: String,
        relay_url: String,
    },
}

impl std::fmt::Display for AccountRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotSignedIn => write!(f, "error: no account is signed in on this machine\n  sign in first:  kax login <relay-url>"),
            Self::AmbiguousRelay { relay_url, account_ids } => write!(
                f,
                "error: this machine holds {} accounts on {relay_url}, so it is not clear which one to act as\n  accounts:  {}\n  pick one by its id:  --account <account-id>",
                account_ids.len(),
                account_ids.join(", ")
            ),
            Self::ActiveAccountUnreadable { account_id } => write!(
                f,
                "error: the active account {account_id} is on disk but could not be read\n  it may be corrupt or half-written\n  sign in again to replace it:  kax login <relay-url>"
            ),
            Self::ActiveAccountSignedOut { account_id } => write!(
                f,
                "error: the active account {account_id} has been signed out\n  its keys are kept so its archives stay readable\n  sign in again:  kax login <relay-url>"
            ),
            Self::ActiveAccountGone { account_id, account_ids } => write!(
                f,
                "error: the active account {account_id} is no longer on this machine\n  accounts:  {}\n  pick one by its id:  --account <account-id>\n  or make one active:  kax login <relay-url>",
                account_ids.join(", ")
            ),
            Self::NoSuchAccount { account_id, account_ids } => write!(
                f,
                "error: this machine holds no account {account_id}\n  accounts:  {}\n  list them with:  kax accounts list",
                if account_ids.is_empty() { "none".to_string() } else { account_ids.join(", ") }
            ),
            Self::NamedAccountSignedOut { account_id } => write!(
                f,
                "error: account {account_id} has been signed out on this machine\n  its keys are kept so its archives stay readable\n  sign in again:  kax login <relay-url>"
            ),
            Self::NamedAccountUnreadable { account_id } => write!(
                f,
                "error: account {account_id} is on disk but could not be read\n  it may be corrupt or half-written\n  sign in again to replace it:  kax login <relay-url>"
            ),
            Self::AccountRelayMismatch { account_id, account_relay_url, relay_url } => write!(
                f,
                "error: account {account_id} belongs to {account_relay_url}, not to {relay_url}\n  an account is bound to one relay; drop the relay URL, or name an account on {relay_url}"
            ),
        }
    }
}

/// Answer "who am I", in one place, for every verb that used to read `user.json` directly.
///
/// Migrates a legacy `user.json` first, so a machine that has never seen this code resolves on its
/// first command rather than reporting itself signed out. A read-only verb therefore may write --
/// documented rather than avoided, because the alternative is five call sites each remembering to
/// migrate, which is the class of bug this function exists to remove.
///
/// Resolution order, and the reason for it:
///
/// 1. `relay_url_override` **matching exactly one** account selects it. This is the seam the verbs
///    already have -- they all take a `--relay`/`--url` override -- so a two-relay machine is
///    usable from the CLI with no new flag.
/// 2. An override matching *several* accounts refuses. Guessing would spend another account's
///    credential and attach to another account's sessions.
/// 3. An override matching **none** is not an error: it stays a pure URL override and the active
///    account is used. That is exactly what a single-account machine does today -- `--relay` has
///    always meant "talk to this URL with my credential" -- and turning it into a refusal here
///    would be a regression for anyone using it to reach a relay by a second name. The cost is
///    that a mistyped relay reaches authentication before it fails; the alternative was rejected
///    because it changes a working flow to catch a typo.
/// 4. Otherwise the active account, and a dangling pointer falls back **only** when exactly one
///    account remains. With several it refuses, for (2)'s reason.
///
/// A machine with one account resolves exactly as `read_user_config` did, override or not. That
/// equivalence is the regression bar for this change.
///
/// The returned account's `relay_url` is **not** a substitute for the caller's override: callers
/// keep `relay_url_override.unwrap_or(&account.relay_url)` so the URL they were given is the URL
/// they talk to.
///
/// # Errors
///
/// [`AccountRefusal`], which `Display`s as the message the operator should see.
pub fn resolve_account(
    config_dir: &Path,
    relay_url_override: Option<&str>,
) -> Result<Account, AccountRefusal> {
    let legacy = migrate_user_config(config_dir);
    // Signed-out records are on disk to hold their decryption keys, not to be acted as
    // ([`Account::signed_out`]), so every branch below sees only signed-in ones. `on_disk` is kept
    // alongside because "signed out" and "corrupt" are different answers and the active-pointer
    // branch has to tell them apart.
    let on_disk = read_accounts(config_dir);
    let accounts: Vec<Account> = on_disk
        .iter()
        .filter(|a| a.is_signed_in())
        .cloned()
        .collect();
    if accounts.is_empty() {
        // `legacy` is `Some` when a `user.json` was found but could not be persisted into
        // `accounts/`. Using it keeps a working machine working; `NotSignedIn` is for a machine
        // that genuinely holds no identity.
        return legacy.ok_or(AccountRefusal::NotSignedIn);
    }
    if let Some(relay_url) = relay_url_override {
        let matched: Vec<&Account> = accounts
            .iter()
            .filter(|a| same_relay_url(&a.relay_url, relay_url))
            .collect();
        match matched.as_slice() {
            [only] => return Ok((*only).clone()),
            [] => {}
            several => {
                return Err(AccountRefusal::AmbiguousRelay {
                    relay_url: relay_url.to_string(),
                    account_ids: several.iter().map(|a| a.account_id.clone()).collect(),
                })
            }
        }
    }
    let ids: Vec<String> = accounts.iter().map(|a| a.account_id.clone()).collect();
    match read_active_account_id(config_dir) {
        Some(active) => match accounts.iter().find(|a| a.account_id == active) {
            Some(account) => Ok(account.clone()),
            // Signed out, not missing and not corrupt. Checked before the `exists()` arm below,
            // which would otherwise read a deliberate sign-out as a half-written file -- the exact
            // conflation that arm's own comment forbids.
            None if on_disk
                .iter()
                .any(|a| a.account_id == active && a.signed_out) =>
            {
                Err(AccountRefusal::ActiveAccountSignedOut { account_id: active })
            }
            // A file *is* there for the active account, it just did not parse -- `read_accounts`
            // logs and skips it. Falling back to whatever else is readable would run as an identity
            // the user did not choose, so this refuses even when one other account remains.
            // "Corrupt" and "signed out" must not look the same.
            None if account_path(config_dir, &active).exists() => {
                Err(AccountRefusal::ActiveAccountUnreadable { account_id: active })
            }
            None if accounts.len() == 1 => Ok(accounts[0].clone()),
            None => Err(AccountRefusal::ActiveAccountGone {
                account_id: active,
                account_ids: ids,
            }),
        },
        None if accounts.len() == 1 => Ok(accounts[0].clone()),
        // No pointer and several accounts: the same refusal, with the pointer named as absent
        // rather than as a stale id, because that is what the operator will find on disk.
        None => Err(AccountRefusal::ActiveAccountGone {
            account_id: "<unset>".to_string(),
            account_ids: ids,
        }),
    }
}

/// [`resolve_account`], with an explicit `--account <id>` taking precedence over everything.
///
/// `account` is an [`Account::account_id`] — the file name `kax accounts list` prints — matched
/// exactly. `None` is [`resolve_account`] unchanged, so a verb that grows the flag behaves as it
/// did for everyone who does not pass it.
///
/// # What a named account changes
///
/// * **The active pointer is not consulted.** That is the point of naming one: a CLI invocation
///   resolves its identity **once**, here, and carries the [`Account`] it got for the rest of its
///   life, so the desktop app moving the pointer mid-command cannot move the command (#203 §A,
///   "account context rides on the request").
/// * **Nothing falls back.** A missing, signed-out or unreadable named account is its own refusal.
///   [`resolve_account`]'s fallbacks exist to keep a machine with one obvious identity working;
///   somebody who typed an id has told us which identity, and a different one is never the answer.
/// * **A relay URL must agree.** Without `--account` an unmatched URL is a pure override (A9),
///   because that is what `--relay` always meant. With it, the URL either names the account's own
///   relay or the pair is refused -- see [`AccountRefusal::AccountRelayMismatch`].
///
/// # Errors
///
/// [`AccountRefusal`], which `Display`s as the message the operator should see.
pub fn resolve_named_account(
    config_dir: &Path,
    account: Option<&str>,
    relay_url_override: Option<&str>,
) -> Result<Account, AccountRefusal> {
    let Some(wanted) = account else {
        return resolve_account(config_dir, relay_url_override);
    };
    // The same first step as `resolve_account`, for its reason: a machine that has never seen
    // `accounts/` must be able to name the account its `user.json` becomes.
    let legacy = migrate_user_config(config_dir);
    let on_disk = read_accounts(config_dir);
    let found = on_disk
        .iter()
        .find(|a| a.account_id == wanted)
        .cloned()
        // `migrate_user_config` hands back an identity it could not persist; it is still this
        // machine's, so naming it works exactly as resolving it without a name does.
        .or_else(|| legacy.filter(|a| a.account_id == wanted && on_disk.is_empty()));
    let account = match found {
        Some(account) if account.signed_out => {
            return Err(AccountRefusal::NamedAccountSignedOut {
                account_id: wanted.to_string(),
            })
        }
        Some(account) => account,
        // Only an id that could be a file name is looked up on disk. `wanted` is operator input,
        // and `account_path` joins it: `../x` must read as "no such account", not probe a path.
        None if is_plain_id(wanted) && account_path(config_dir, wanted).exists() => {
            return Err(AccountRefusal::NamedAccountUnreadable {
                account_id: wanted.to_string(),
            })
        }
        None => {
            return Err(AccountRefusal::NoSuchAccount {
                account_id: wanted.to_string(),
                account_ids: on_disk
                    .iter()
                    .filter(|a| a.is_signed_in())
                    .map(|a| a.account_id.clone())
                    .collect(),
            })
        }
    };
    if let Some(relay_url) = relay_url_override {
        if !same_relay_url(&account.relay_url, relay_url) {
            return Err(AccountRefusal::AccountRelayMismatch {
                account_id: account.account_id,
                account_relay_url: account.relay_url,
                relay_url: relay_url.to_string(),
            });
        }
    }
    Ok(account)
}

/// Whether `id` is safe to join onto `accounts/` as a file stem: non-empty, and nothing but ASCII
/// letters, digits, `-` and `_`. Every id [`account_id_for`] mints passes.
fn is_plain_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `~/.kax/plugins.json` — which bundled plugins are enabled on this machine.
///
/// Its own file rather than a section of `config.json`, for the reason [`providers_path`] gives for
/// its own file: a plugin roster is unrelated to model/provider configuration, and one writer per
/// file is what keeps `patch_config`'s "two unrelated sections, one lock" argument from having to
/// stretch to a third concern. Unlike `providers.json` it holds no secret, so it is written with the
/// ordinary mode.
#[must_use]
pub fn plugins_path(state_dir: &Path) -> PathBuf {
    state_dir.join("plugins.json")
}

/// The document `plugins.json` holds: the id of every plugin a person has turned on.
///
/// **A set of enabled ids, not a map of every known plugin to a bool.** The package roster
/// ([`crate::plugins::packages::load_roster`]) is what enumerates every plugin a daemon can see, and
/// it changes with the build and with what is installed; this file only has to say which of
/// *whatever a given daemon holds* a person opted into. That is also why a plugin id no longer
/// present is harmless to leave here: it is simply absent from `machine.plugins.result` the next
/// time it is joined against the roster, rather than a stale key the roster has to explain.
///
/// An id absent from `enabled` is off. Startup migrations seed Core, Git/GitHub and the built-in
/// providers once; their version stamps preserve later Disable choices.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct StoredPlugins {
    #[serde(default)]
    pub zero_split_version: u8,
    /// `1` once [`migrate_forge_split`] has run: GitHub moved out of the Git panel into its own
    /// plugin, enabled wherever Git already was.
    #[serde(default)]
    pub forge_split_version: u8,
    /// `1` once [`migrate_provider_split`] has run: Claude, Codex and Gemini became plugins, and
    /// were turned on everywhere -- including a machine that never wrote this file -- because they
    /// ran before they were plugins.
    #[serde(default)]
    pub provider_split_version: u8,
    /// `1` once [`migrate_git_default`] has run: the built-in git section was removed in favour of
    /// the `kax.git-panel` plugin, so Git (and GitHub with it) was turned on everywhere once.
    #[serde(default)]
    pub git_default_version: u8,
    /// `1` once [`migrate_core_default`] has enabled the bundled session overview.
    #[serde(default)]
    pub core_default_version: u8,
    #[serde(default)]
    pub enabled: std::collections::BTreeSet<String>,
    /**
     * Ids whose declared permissions changed under the person and who have **not been answered
     * yet** (spec 2026-09-30 §5.3).
     *
     * # Why this cannot be derived from the declarations
     *
     * The rule's whole job is to leave a plugin disabled until somebody says yes. Reading that state
     * off "the incoming set differs from the recorded one" is wrong in the one case that matters: an
     * install records the **incoming** declaration, so once a widening install has landed, a
     * *reinstall of that same version* compares two identical sets, computes "nothing changed", and
     * would enable the plugin — answering the unanswered confirmation for the person. The pending
     * state is not a property of the two declarations; it is a fact about whether a question has
     * been asked and not yet answered, so it has to be recorded as one.
     *
     * # What clears it
     *
     * A `machine.plugins.setEnabled` for the id, in **either** direction, and an uninstall. That is
     * the answer, and it is the only thing §5.3 leaves the person to give: the two choices are "turn
     * it on" and "leave it off", and the second is the absence of the first. A later install that
     * changes the declaration again re-adds the id, because that is a new question.
     *
     * # Why the value is the version and not just a flag
     *
     * Two things a boolean cannot do, both raised by an independent review of this change:
     *
     * - **A stale confirmation must not answer a newer declaration.** A window can be showing the
     *   screen for v2 while another installs v3; answering the v2 dialog then enables v3, whose
     *   additions were never shown. Recording *which version* asked lets the answer be checked
     *   against it.
     * - **A reinstall has nothing to compare against.** The comparison is between the incoming
     *   declaration and the *recorded* one, and after a widening install those are the same set — so
     *   the delta comes out empty, and an empty delta on this screen has a meaning of its own
     *   ("nothing was added"). The version tells a reinstall apart from a withdrawal, which the
     *   delta alone cannot.
     */
    #[serde(default)]
    pub awaiting_permission_answer: std::collections::BTreeMap<String, AwaitingAnswer>,
}

/// Read which plugins are enabled. A missing, unreadable or invalid file yields none enabled —
/// obeying this module's one rule: a broken optional file must not stop the daemon, and the safe
/// direction for "the roster could not be read" is the same default a fresh install has.
#[must_use]
pub fn read_enabled_plugins(state_dir: &Path) -> std::collections::BTreeSet<String> {
    let Ok(raw) = std::fs::read_to_string(plugins_path(state_dir)) else {
        return std::collections::BTreeSet::new();
    };
    match serde_json::from_str::<StoredPlugins>(&raw) {
        Ok(stored) => stored.enabled,
        Err(err) => {
            eprintln!(
                "[kax] plugins.json is invalid ({err}) -- ignoring it and treating every plugin as disabled"
            );
            std::collections::BTreeSet::new()
        }
    }
}

/// Whether [`migrate_provider_split`] is on record in `plugins.json`.
///
/// - `Some(true)` -- recorded: the enabled set holds every decision about the providers.
/// - `Some(false)` -- no file, or a readable one without the record: the migration's write did not
///   land, so the providers' absence from the set is not a decision anybody made.
/// - `None` -- a file that exists and cannot be read or parsed: what was decided is unknown, in
///   either direction. The gate keeps its last answer rather than guessing (`settle_provider_gate`).
#[must_use]
pub fn provider_split_recorded(state_dir: &Path) -> Option<bool> {
    match std::fs::read_to_string(plugins_path(state_dir)) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
        Ok(raw) => serde_json::from_str::<StoredPlugins>(&raw)
            .ok()
            .map(|stored| stored.provider_split_version >= 1),
    }
}

/// The question one re-raised permission screen is waiting on (§5.3).
///
/// # Why the identity is an opaque id
///
/// The answer has to name *the question the person was shown*, and every named property of a
/// package fails at that job in a way an independent review found. A version is a string the
/// package chooses, so v2 can be replaced by v3 and then by a different v2; the declaration is
/// rewritten by every install, so an answer compared against "the declaration on file" compares the
/// new question with the new package. An id minted when the question is raised, and replaced by
/// every later install that raises one, is the only thing a stale answer cannot reproduce.
///
/// `version` and `permissions` are kept beside it because the *screen* needs them — a reinstall of
/// the version that asked has no new delta to show — not because the answer is checked against them.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AwaitingAnswer {
    pub id: String,
    pub version: String,
    /// The declaration the question was raised about, as the wire strings a manifest uses.
    pub permissions: Vec<String>,
}

/// Which plugins are waiting for an answer to a re-raised permission screen (§5.3), and which
/// version raised the question.
///
/// # `None` is "cannot tell", and it is not the same as "nothing is pending"
///
/// A missing file means no plugin is pending — there is nowhere for the state to be, and every
/// plugin on such a machine is off anyway. **An unreadable or unparseable one is different**: the
/// daemon cannot rule out that an answer is owed, and the caller is deciding whether to *enable* a
/// plugin with a declaration nobody has been shown. An independent review of this change found that
/// treating the two alike let a failed read authorise exactly the enable the rule forbids.
///
/// So the failure is reported as [`None`], and the one caller takes the conservative branch: it
/// keeps the plugin disabled rather than guessing. That is deliberately *not* the direction
/// [`read_enabled_plugins`] takes. Its failure mode is a plugin nobody can use, which is annoying
/// and visible; this one's is a plugin with an unseen declaration that runs anyway, which is the
/// defect §5.3 exists to prevent.
#[must_use]
pub fn read_awaiting_permission_answer(
    state_dir: &Path,
) -> Option<std::collections::BTreeMap<String, AwaitingAnswer>> {
    let raw = match std::fs::read_to_string(plugins_path(state_dir)) {
        Ok(raw) => raw,
        // No file: nothing has ever been asked on this machine.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Some(std::collections::BTreeMap::new())
        }
        Err(err) => {
            eprintln!("[kax] plugins.json could not be read ({err}) -- cannot tell what is awaiting an answer");
            return None;
        }
    };
    match serde_json::from_str::<StoredPlugins>(&raw) {
        Ok(stored) => Some(stored.awaiting_permission_answer),
        Err(err) => {
            eprintln!(
                "[kax] plugins.json is invalid ({err}) -- cannot tell what is awaiting an answer"
            );
            None
        }
    }
}

///
/// **Read-modify-write under a lock scoped to this file**, the same shape [`write_stored_provider`]
/// and [`patch_config`] use and for the same reason: two writers racing must not lose the earlier
/// one's whole document, only its own toggle. Written to a scratch file and renamed over the target
/// — [`scratch_path`] — so a write interrupted by a crash or a full disk cannot leave a half-written
/// `plugins.json` that the next boot would read as "every plugin disabled", silently undoing
/// whatever else was on already.
///
/// **Disabling never discards anything**, because there is nothing here to discard: this file holds
/// only the on/off bit, never a plugin's own data, so removing an id from `enabled` is the complete
/// and only effect of a disable.
///
/// Refuses an unparseable existing file rather than overwriting it — the same rule every other
/// writer in this module holds, and the reason is the same: a write must not silently delete a
/// roster a hand edit was in the middle of describing.
///
/// # Errors
///
/// `InvalidData` when the file exists and is not a JSON object of the expected shape; otherwise the
/// underlying `io::Error` from creating the directory or writing the file.
pub fn set_plugin_enabled(
    state_dir: &Path,
    plugin_id: &str,
    enabled: bool,
) -> std::io::Result<PathBuf> {
    update_enabled_plugins(state_dir, |stored| {
        if enabled {
            stored.enabled.insert(plugin_id.to_string());
        } else {
            stored.enabled.remove(plugin_id);
        }
        Ok(true)
    })
}

/// Individual packaged-skill preferences; missing means all are enabled. Malformed state is an
/// error so callers can fail closed rather than silently undoing a person's disable choices.
///
/// # Errors
/// An unreadable or malformed existing file.
pub fn read_disabled_skills(
    state_dir: &Path,
) -> std::io::Result<std::collections::BTreeSet<String>> {
    Ok(read_plugin_json(&state_dir.join("agent-skills.json"))?.unwrap_or_default())
}

/// Change exactly one stable package/name key under the same cross-process lock as plugin writes.
///
/// # Errors
/// An unreadable existing preference file or a failed atomic write.
pub fn set_skill_enabled(
    state_dir: &Path,
    plugin: &str,
    skill: &str,
    enabled: bool,
) -> std::io::Result<()> {
    let _guard = lock_plugin_writes(state_dir)?;
    let mut disabled = read_disabled_skills(state_dir)?;
    let key = format!("{plugin}/{skill}");
    if enabled {
        disabled.remove(&key);
    } else {
        disabled.insert(key);
    }
    publish_json(&state_dir.join("agent-skills.json"), &disabled, true)
}

/// Turn one plugin on or off **and record that any pending permission question is answered**.
///
/// The two facts are written in **one** read-modify-write, under the plugin lock, deliberately.
/// This is what the widening rule's answer goes through (spec 2026-09-30 §5.3), so a person pressing
/// *Turn it on* or *Leave it off* is giving that answer — and a version that set the bit in one write
/// and cleared the flag in a second would have a window in which the plugin is on while still marked
/// as awaiting an answer. A reinstall landing inside that window would find the pair disagreeing, and
/// "has this been answered" is precisely the fact the flag exists to make unambiguous.
///
/// **Either direction clears it.** "Leave it off" is an answer too: the plugin stays disabled, which
/// is the state it is already in, and what changes is that it is no longer *waiting*. A later install
/// of that same declaration is then an ordinary install rather than a question already answered.
///
/// Unlike [`set_plugin_enabled`], this is **not** what an install calls — see
/// [`mark_awaiting_permission_answer`], which is the opposite write.
pub fn answer_plugin_permission(
    state_dir: &Path,
    plugin_id: &str,
    enabled: bool,
) -> std::io::Result<PathBuf> {
    update_enabled_plugins(state_dir, |stored| {
        if enabled {
            stored.enabled.insert(plugin_id.to_string());
        } else {
            stored.enabled.remove(plugin_id);
        }
        stored.awaiting_permission_answer.remove(plugin_id);
        Ok(true)
    })
}

/// Turn a plugin **off** and record that it is waiting for an answer to the re-raised screen.
///
/// The install path's write, and the counterpart of [`answer_plugin_permission`]: one atomic
/// read-modify-write establishes both halves of §5.3's "the plugin is left disabled on the machine
/// until the person answers". Two writes would leave a moment where the plugin is off but not yet
/// marked, and a reinstall in that moment would compute "the declaration did not change" against a
/// record this install is about to write and enable the plugin — the bypass this flag exists to
/// close.
///
/// # Errors
///
/// The same as [`set_plugin_enabled`].
pub fn mark_awaiting_permission_answer(
    state_dir: &Path,
    plugin_id: &str,
    question: AwaitingAnswer,
) -> std::io::Result<PathBuf> {
    update_enabled_plugins(state_dir, |stored| {
        stored.enabled.remove(plugin_id);
        stored
            .awaiting_permission_answer
            .insert(plugin_id.to_string(), question);
        Ok(true)
    })
}

/// Retire an outstanding question that no longer has a package behind it, leaving the enable bit
/// as it is.
///
/// What a fresh install of an id calls when it finds a question left over from a package that was
/// uninstalled (uninstall deliberately does not clear it — see there). Without this the stale
/// question would attach itself to the *new* package's next install. A no-op for an id with
/// nothing pending.
pub fn retire_permission_question(state_dir: &Path, plugin_id: &str) -> std::io::Result<PathBuf> {
    update_enabled_plugins(state_dir, |stored| {
        Ok(stored
            .awaiting_permission_answer
            .remove(plugin_id)
            .is_some())
    })
}

/// Rename the retired editor's enablement atomically, without touching credentials or drafts.
///
/// Writes the **namespaced** id ([`BUILTIN_PLUGIN_ID_RENAMES`]), not the flat one it replaced, so
/// that the outcome does not depend on which of the two migrations ran first.
pub fn migrate_pixel_studio(state_dir: &Path) -> std::io::Result<()> {
    if !read_enabled_plugins(state_dir).contains("aseprite") {
        return Ok(());
    }
    update_enabled_plugins(state_dir, |stored| {
        if !stored.enabled.remove("aseprite") {
            return Ok(false);
        }
        stored.enabled.insert("kax.asset-studio".to_string());
        Ok(true)
    })?;
    Ok(())
}

/// The flat ids the built-ins shipped with, and the namespaced ones they took when the
/// registry made a publisher prefix mean something (spec 2026-09-08 §1.3).
///
/// A registry publish is refused unless the id sits under a publisher the caller owns, so a flat id
/// is one no third party could ever publish and one no account owns. `kax.` is the publisher the
/// built-ins belong to; the grammar already admitted both forms, so nothing on the wire changes.
pub const BUILTIN_PLUGIN_ID_RENAMES: &[(&str, &str)] = &[
    ("3d-previewer", "kax.3d-previewer"),
    ("asset-studio", "kax.asset-studio"),
    ("desktop-pet", "kax.desktop-pet"),
    ("gear-zero-assets", "kax.gear-zero-assets"),
    ("gear-zero-help", "kax.gear-zero-help"),
    ("gear-zero-sync", "kax.gear-zero-sync"),
    ("godot-play", "kax.godot-play"),
    ("ui-studio", "kax.ui-studio"),
    ("zero-theme", "kax.zero-theme"),
];

/// `<state_dir>/.plugin-ids-migrated` -- the marker that says [`migrate_plugin_ids`] has run.
#[must_use]
pub fn plugin_ids_migrated_marker(state_dir: &Path) -> PathBuf {
    state_dir.join(".plugin-ids-migrated")
}

/// Move one machine's plugin state onto the namespaced ids, once.
///
/// What moves: the enable set in `plugins.json`, `<state_dir>/<id>.json` and
/// `<state_dir>/<id>.secrets.json`, and `<state_dir>/<id>/` -- the last because Gear Zero Sync keeps
/// a directory of per-project sync state there, and leaving it behind would make every project
/// re-sync from nothing. What does **not** move: anything under a workspace. A plugin's project data
/// (`.dsh/<name>/`, `.kax/<name>/`) is keyed by the package's *name*, which this rename does not
/// touch.
///
/// **A file already at the new name wins**, and the old one is left beside it rather than clobbered
/// or deleted: the two cannot be merged, and the person can look at both. That is precisely why this
/// needs a marker rather than the natural idempotence [`migrate_pixel_studio`] has -- a flat file
/// left standing is a live source, so a second run after the person cleared the new name would put
/// the old contents back. Once the marker is written, nothing here reads the flat names again.
///
/// The marker is written even when there was nothing to move: "this machine has been through the
/// rename" is the fact being recorded, not "something changed".
///
/// **The whole rename is one critical section.** Every other writer of this state -- the enable
/// toggle, a settings write, a secrets write -- takes [`lock_plugin_writes`] first, so holding it
/// across the enable-set rewrite, the moves and the marker is what makes those three a unit. Split
/// across three locks instead (which is how this first shipped), two windows open between them: a
/// settings write landing on the *new* name after the target was checked and before the move would
/// be silently replaced by the flat file (`fs::rename` replaces its target on Windows as well as on
/// Unix), and an id written back into `plugins.json` by another process would survive the marker
/// that claims the rename is done. The marker is re-read once the lock is held for the same reason:
/// two daemons starting together must not both migrate.
///
/// # Errors
///
/// The first `io::Error` from taking the lock, the enable-set rewrite, a rename, or writing the
/// marker. Nothing is recorded in that case, so the next constructor tries again -- each move is
/// guarded, so a retry resumes rather than repeats.
pub fn migrate_plugin_ids(state_dir: &Path) -> std::io::Result<()> {
    let marker = plugin_ids_migrated_marker(state_dir);
    if marker.exists() {
        return Ok(());
    }
    let _guard = lock_plugin_writes(state_dir)?;
    if marker.exists() {
        return Ok(());
    }
    update_enabled_plugins_locked(state_dir, |stored| {
        let mut changed = false;
        for (old, new) in BUILTIN_PLUGIN_ID_RENAMES {
            if stored.enabled.remove(*old) {
                stored.enabled.insert((*new).to_string());
                changed = true;
            }
        }
        Ok(changed)
    })?;
    for (old, new) in BUILTIN_PLUGIN_ID_RENAMES {
        rename_plugin_state(
            &plugin_config_path(state_dir, old),
            &plugin_config_path(state_dir, new),
        )?;
        rename_plugin_state(
            &plugin_secrets_path(state_dir, old),
            &plugin_secrets_path(state_dir, new),
        )?;
        rename_plugin_state(&state_dir.join(old), &state_dir.join(new))?;
    }
    std::fs::write(
        &marker,
        "The built-in plugins were renamed onto their `kax.` namespace on this machine.\n\
         Deleting this file makes the next daemon run the rename again, which would move a\n\
         flat-named settings file back over a namespaced one you have since deleted.\n",
    )
}

/// One `<old>` -> `<new>` inside the state dir: absent source, or an occupied target, means no move.
///
/// `symlink_metadata` rather than `exists`, so a dangling link at either name counts as present --
/// a broken link at the target is still something the person put there, and following one at the
/// source would move whatever it points at instead of the link.
///
/// **Only `NotFound` means "not there".** Any other error -- a permission the daemon has lost, a
/// path that stopped being readable -- is returned, so [`migrate_plugin_ids`] fails without writing
/// its marker and the next start tries again. Reading every error as absence would let one
/// unreadable settings file be recorded as migrated and never looked at again.
fn rename_plugin_state(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(from) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    }
    match std::fs::symlink_metadata(to) {
        Ok(_) => return Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    std::fs::rename(from, to)
}

/// Split the old combined Gear Zero plugin exactly once, in the roster's existing atomic
/// transaction: Gear Zero Help inherits the three settings it shares with Gear Zero Sync, and is
/// switched on wherever Sync already was.
///
/// **Either id form.** This runs before [`migrate_plugin_ids`] in the store's constructor, so a
/// machine coming from a flat-id build is split under the flat names and the rename then moves
/// both; but a state dir can already hold the namespaced pair, so each pair is split under its own
/// names rather than guessing which one the machine is on.
pub fn migrate_zero_plugins(state_dir: &Path) -> std::io::Result<()> {
    const PAIRS: [(&str, &str); 2] = [
        ("gear-zero-sync", "gear-zero-help"),
        ("kax.gear-zero-sync", "kax.gear-zero-help"),
    ];
    update_enabled_plugins(state_dir, |stored| {
        if stored.zero_split_version >= 1 {
            return Ok(false);
        }
        for (sync_id, help_id) in PAIRS {
            let target = plugin_config_path(state_dir, help_id);
            if !target.exists() {
                if let Some(settings) = read_plugin_json::<
                    serde_json::Map<String, serde_json::Value>,
                >(&plugin_config_path(state_dir, sync_id))?
                {
                    let inherited: serde_json::Map<_, _> = settings
                        .into_iter()
                        .filter(|(key, _)| {
                            matches!(key.as_str(), "server" | "previewUrl" | "godotPath")
                        })
                        .collect();
                    publish_json(&target, &serde_json::Value::Object(inherited), false)?;
                }
            }
            if stored.enabled.contains(sync_id) {
                stored.enabled.insert(help_id.into());
            }
        }
        stored.zero_split_version = 1;
        Ok(true)
    })?;
    Ok(())
}

/// GitHub's pull requests moved out of the Git panel into the `kax.github` plugin, which extends
/// it. Run once: wherever Git is already on, GitHub is switched on with it, so the pull requests a
/// person could see do not vanish because the package split. A machine that later turns GitHub off
/// keeps it off -- the version stamp is what stops this from re-enabling it.
pub fn migrate_forge_split(state_dir: &Path) -> std::io::Result<()> {
    update_enabled_plugins(state_dir, |stored| {
        if stored.forge_split_version >= 1 {
            return Ok(false);
        }
        if stored.enabled.contains("kax.git-panel") {
            stored.enabled.insert("kax.github".into());
        }
        stored.forge_split_version = 1;
        Ok(true)
    })?;
    Ok(())
}

/// Turn the Git plugin on, once, on every machine -- and GitHub with it where Git was not on yet.
///
/// The Summary card's built-in git section was deleted for `kax.git-panel`'s (#1226), but the
/// plugin was never turned on by default, so every machine that had not enabled it by hand lost
/// git from the card altogether (#1157, #1103's "flip the default"). The owner decided the plugin
/// joins the enabled set (2026-10-01). GitHub follows the forge split's rule -- it is on wherever
/// Git is -- but only where this turns Git on: a machine that already had Git and later turned
/// GitHub off keeps it off. Either one left waiting on a permission answer is not turned on.
/// Guarded by its own version, so turning Git off afterwards holds.
pub fn migrate_git_default(state_dir: &Path) -> std::io::Result<()> {
    update_enabled_plugins(state_dir, |stored| {
        if stored.git_default_version >= 1 {
            return Ok(false);
        }
        // A package holding an unanswered permission question stays off: §5.3 leaves that answer to
        // the person, and a migration must not give it for them.
        let pending = |id: &str| stored.awaiting_permission_answer.contains_key(id);
        let (git, github) = (pending("kax.git-panel"), pending("kax.github"));
        if !git && stored.enabled.insert("kax.git-panel".into()) && !github {
            stored.enabled.insert("kax.github".into());
        }
        stored.git_default_version = 1;
        Ok(true)
    })?;
    Ok(())
}

/// Turn the built-in provider plugins on, once (spec 2026-10-15 "Built-in provider plugins").
///
/// **On every machine, new or old.** Unlike the forge split, which enabled GitHub only where Git
/// already was, every provider ran before it was a plugin, and a plugin system where nothing is on
/// by default would otherwise make Claude vanish from a fresh install. Guarded by its own version,
/// so turning one off afterwards holds across restarts.
pub fn migrate_provider_split(state_dir: &Path) -> std::io::Result<()> {
    update_enabled_plugins(state_dir, |stored| {
        if stored.provider_split_version >= 1 {
            return Ok(false);
        }
        for (id, _) in crate::plugins::builtin_providers::MANIFESTS {
            stored.enabled.insert(id.to_string());
        }
        stored.provider_split_version = 1;
        Ok(true)
    })?;
    Ok(())
}

/// Enable Core's session overview once, preserving later disables and pending permission answers.
pub fn migrate_core_default(state_dir: &Path) -> std::io::Result<()> {
    update_enabled_plugins(state_dir, |stored| {
        if stored.core_default_version >= 1 {
            return Ok(false);
        }
        if !stored.awaiting_permission_answer.contains_key("kax.core") {
            stored.enabled.insert("kax.core".into());
        }
        stored.core_default_version = 1;
        Ok(true)
    })?;
    Ok(())
}

fn update_enabled_plugins(
    state_dir: &Path,
    change: impl FnOnce(&mut StoredPlugins) -> std::io::Result<bool>,
) -> std::io::Result<PathBuf> {
    let _guard = lock_plugin_writes(state_dir)?;
    update_enabled_plugins_locked(state_dir, change)
}

/// [`update_enabled_plugins`] for a caller **already inside** [`lock_plugin_writes`].
///
/// The lock is not reentrant -- it takes a process-wide mutex before the file lock -- so a caller
/// holding it must come here. Nothing else may: the read-modify-write below is only safe under it.
fn update_enabled_plugins_locked(
    state_dir: &Path,
    change: impl FnOnce(&mut StoredPlugins) -> std::io::Result<bool>,
) -> std::io::Result<PathBuf> {
    let path = plugins_path(state_dir);
    let mut stored = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<StoredPlugins>(&raw).map_err(|err| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "{} is not valid JSON ({err}); fix it by hand and try again",
                    path.display()
                ),
            )
        })?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => StoredPlugins::default(),
        Err(err) => return Err(err),
    };
    #[cfg(test)]
    if let Ok(marker) = std::env::var("KAX_TEST_PLUGIN_WRITE_MARKER") {
        std::fs::write(marker, b"read")?;
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    if !change(&mut stored)? {
        return Ok(path);
    }
    std::fs::create_dir_all(state_dir)?;
    let json = serde_json::to_string_pretty(&stored)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    let scratch = scratch_path(&path);
    std::fs::write(&scratch, format!("{json}\n"))?;
    if let Err(err) = std::fs::rename(&scratch, &path) {
        let _ = std::fs::remove_file(&scratch);
        return Err(err);
    }
    Ok(path)
}

/// `<state_dir>/<plugin_id>.json` -- one plugin's non-secret settings, the file its service is
/// configured from (`asset_studio::router::StudioConfig::read` reads `kax.asset-studio.json`).
#[must_use]
pub fn plugin_config_path(state_dir: &Path, plugin_id: &str) -> PathBuf {
    state_dir.join(format!("{plugin_id}.json"))
}

/// `<state_dir>/<plugin_id>.secrets.json` -- the plugin's secret settings, written `0o600` like
/// `providers.json`, kept apart so the values file can stay world-readable and never carries one.
#[must_use]
pub fn plugin_secrets_path(state_dir: &Path, plugin_id: &str) -> PathBuf {
    state_dir.join(format!("{plugin_id}.secrets.json"))
}

/// `<state_dir>/plugins/` -- installed packages, one `<id>/<version>/` directory each, beside the
/// `plugins.json` enable set (a file) that predates it. [`plugin_config_path`]'s `<id>.json` files
/// stay in the state dir root: a package's settings outlive its versions.
#[must_use]
pub fn plugins_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("plugins")
}

/// `<state_dir>/builtin-plugins` -- the directory the plugin packages compiled into the daemon (the
/// built-in providers) are **reported under**, as `<id>`. Nothing is written there: they load from
/// the binary (`plugins::packages::load_builtin_providers`), so this is a name for them, not a place.
///
/// **Beside [`plugins_dir`], never under it.** That directory is the installed root, whose
/// `<id>/<version>/` folders are packages the index has to account for.
#[must_use]
pub fn builtin_plugins_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("builtin-plugins")
}

/// `<state_dir>/plugins/installed.json` -- the index of what [`plugins_dir`] holds.
#[must_use]
pub fn installed_plugins_index_path(state_dir: &Path) -> PathBuf {
    plugins_dir(state_dir).join("installed.json")
}

/// `<state_dir>/plugins/<plugin_id>/<version>/` -- where one installed version unpacks to.
#[must_use]
pub fn plugin_package_dir(state_dir: &Path, plugin_id: &str, version: &str) -> PathBuf {
    plugins_dir(state_dir).join(plugin_id).join(version)
}

/// One installed package: what `MachinePluginState.installed` reports.
///
/// `source` is a `String`, not an enum, on purpose: a daemon must be able to read an index written
/// by a newer build that knows a source this one does not, and report the package rather than drop
/// the whole record (or the whole index) over one unfamiliar word. That is read tolerance, not
/// preservation: a *field* this build does not know is dropped on the next write, because the
/// struct has no slot to carry it through.
///
/// `permissions` is here for a reason the other fields do not have, and it is a **plain `Vec<String>`
/// for the same reason `source` is one**. The index is the only place a daemon can read the
/// permissions an installed version declared *after* that version's manifest has left the disk -- an
/// install deletes the directory it replaces -- and a daemon needs exactly one of those, at the
/// moment it unpacks a new one, to answer "does this widen what the person agreed to" (spec
/// 2026-09-30 §5.3). The alternative was reading the outgoing manifest before the rename, which
/// works and reads a file that is about to be deleted to learn something the record could simply
/// hold.
///
/// A string and not the generated `PluginPermission` enum, deliberately: this field is *read* by a
/// build that may not know a value a newer one wrote, and the tolerant reader above must not turn an
/// unfamiliar permission into a dropped record. Kept, never compared as a typed set beyond
/// membership.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub version: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub installed_at: String,
    pub platform: String,
    /// What the manifest at this version declared, as it read at install time.
    ///
    /// **Absent means "no record of it", never "none declared"**, and the two are not
    /// interchangeable to a caller: the widening rule is a subset comparison against a *previous*
    /// declaration, and a record written before this field existed has none to compare. A reader
    /// therefore treats a missing value as "cannot tell" and takes the conservative branch, rather
    /// than as an empty set -- which would report every permission as added, on nothing but an
    /// upgrade from an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Vec<String>>,
}

/// `installed.json`: every installed package by id. The directory is the truth about *what is on
/// disk*; this file is the truth about *where it came from*, which a directory cannot say.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct InstalledPlugins {
    #[serde(default)]
    pub plugins: std::collections::BTreeMap<String, InstalledPluginRecord>,
}

/// Tolerant, like every optional-file reader here: a missing, unreadable or unparseable index is
/// empty, because a broken optional file must not stop the daemon. It is logged rather than
/// silent so the writer's refusal below has a visible cause.
#[must_use]
pub fn read_installed_plugins(state_dir: &Path) -> InstalledPlugins {
    let Ok(raw) = std::fs::read_to_string(installed_plugins_index_path(state_dir)) else {
        return InstalledPlugins::default();
    };
    match serde_json::from_str::<InstalledPlugins>(&raw) {
        Ok(index) => index,
        Err(err) => {
            eprintln!(
                "[kax] plugins/installed.json is invalid ({err}) -- ignoring it and treating no plugin as installed"
            );
            InstalledPlugins::default()
        }
    }
}

/// Change the index in place: install one record, drop one, leave every other alone.
///
/// **Read-modify-write under the plugin write lock**, the exact shape [`update_enabled_plugins`]
/// has and for the same reason: two installs racing -- two daemons on one state dir, or a daemon
/// and a CLI -- must not lose each other's records, only apply their own. A caller that read the
/// index, decided, and then handed over a whole document would be publishing a snapshot taken
/// before the other writer's rename, so the read happens *inside* the lock and the closure sees
/// what is on disk now. Returning `false` from `change` skips the write entirely.
///
/// Strict, like every writer here: refuses to overwrite an unparseable file, and publishes by
/// scratch + rename, for the reasons [`write_plugin_config`] gives.
///
/// # Errors
///
/// `InvalidData` when the file exists and is not JSON of the expected shape; otherwise the
/// underlying `io::Error`.
pub fn update_installed_plugins(
    state_dir: &Path,
    change: impl FnOnce(&mut InstalledPlugins) -> bool,
) -> std::io::Result<()> {
    let _guard = lock_plugin_writes(state_dir)?;
    let path = installed_plugins_index_path(state_dir);
    let mut index = read_plugin_json::<InstalledPlugins>(&path)?.unwrap_or_default();
    if !change(&mut index) {
        return Ok(());
    }
    publish_json(&path, &index, false)
}

/// The plugin's settings object, empty when the file is missing or is not a JSON object.
#[must_use]
pub fn read_plugin_config(
    state_dir: &Path,
    plugin_id: &str,
) -> serde_json::Map<String, serde_json::Value> {
    std::fs::read_to_string(plugin_config_path(state_dir, plugin_id))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| match value {
            serde_json::Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

/// Merge `values` into the plugin's settings object: an empty string removes the key, anything
/// else replaces it, and keys the caller did not name (a service's own extra fields) are kept.
///
/// **Refuses an unparseable existing file rather than overwriting it** -- the rule
/// [`set_plugin_enabled`] states and every writer in this module holds. The *reader* above is
/// tolerant because a broken optional file must not stop the daemon; a *writer* that inherited that
/// tolerance turned a hand edit with a typo into `{}` and then published the merge, so one save of
/// one key silently deleted every other. Scratch + rename for the same reason `set_plugin_enabled`
/// gives: a write interrupted by a crash must not leave a truncated file that the tolerant reader
/// would then hand the next save as empty.
///
/// # Errors
///
/// `InvalidData` when the file exists and is not a JSON object; otherwise the underlying `io::Error`.
pub fn write_plugin_config(
    state_dir: &Path,
    plugin_id: &str,
    values: &std::collections::BTreeMap<String, String>,
) -> std::io::Result<()> {
    let _guard = lock_plugin_writes(state_dir)?;
    let path = plugin_config_path(state_dir, plugin_id);
    let mut stored = match read_plugin_json::<serde_json::Value>(&path)? {
        None => serde_json::Map::new(),
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => return Err(not_an_object(&path)),
    };
    for (key, value) in values {
        if value.is_empty() {
            stored.remove(key);
        } else {
            stored.insert(key.clone(), serde_json::Value::String(value.clone()));
        }
    }
    publish_json(&path, &serde_json::Value::Object(stored), false)
}

#[must_use]
pub fn read_plugin_secrets(
    state_dir: &Path,
    plugin_id: &str,
) -> std::collections::BTreeMap<String, String> {
    std::fs::read_to_string(plugin_secrets_path(state_dir, plugin_id))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// The strict read behind both plugin writers: `None` for a missing file, `InvalidData` naming the
/// path for one that does not parse as `T`, and the raw `io::Error` for anything else.
fn read_plugin_json<T: serde::de::DeserializeOwned>(path: &Path) -> std::io::Result<Option<T>> {
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<T>(&raw).map(Some).map_err(|err| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{} is not valid JSON of the expected shape ({err}); fix it by hand and try again", path.display()),
            )
        }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn not_an_object(path: &Path) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!(
            "{} is not a JSON object; fix it by hand and try again",
            path.display()
        ),
    )
}

/// Write `value` to a scratch file beside `path` and rename it into place -- [`scratch_path`], the
/// shape [`set_plugin_enabled`] uses. `private` creates the scratch `0o600` where the concept
/// exists, exactly as [`write_private_json`] does, so the mode rides the rename with the bytes.
pub(crate) fn publish_json<T: Serialize>(
    path: &Path,
    value: &T,
    private: bool,
) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(value)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let scratch = scratch_path(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let written = options
        .open(&scratch)
        .and_then(|mut file| std::io::Write::write_all(&mut file, format!("{json}\n").as_bytes()));
    if let Err(err) = written.and_then(|()| std::fs::rename(&scratch, path)) {
        let _ = std::fs::remove_file(&scratch);
        return Err(err);
    }
    Ok(())
}

/// One secret setting's value, when it is set and non-empty.
#[must_use]
pub fn plugin_secret(state_dir: &Path, plugin_id: &str, key: &str) -> Option<String> {
    read_plugin_secrets(state_dir, plugin_id)
        .remove(key)
        .filter(|value| !value.is_empty())
}

/// Merge `updates` into the plugin's secrets: `None` or an empty string clears a key. `0o600`.
///
/// Same refusal and same scratch + rename as [`write_plugin_config`], and here the stakes are the
/// ones that motivated both: what a tolerant writer would have deleted is every *other* stored API
/// key, with no error to say so.
///
/// # Errors
///
/// `InvalidData` when the file exists and is not a JSON object of strings; otherwise the
/// underlying `io::Error`.
pub fn write_plugin_secrets(
    state_dir: &Path,
    plugin_id: &str,
    updates: &std::collections::BTreeMap<String, Option<String>>,
) -> std::io::Result<()> {
    let _guard = lock_plugin_writes(state_dir)?;
    let path = plugin_secrets_path(state_dir, plugin_id);
    let mut stored =
        read_plugin_json::<std::collections::BTreeMap<String, String>>(&path)?.unwrap_or_default();
    for (key, value) in updates {
        match value {
            Some(value) if !value.is_empty() => {
                stored.insert(key.clone(), value.clone());
            }
            _ => {
                stored.remove(key);
            }
        }
    }
    publish_json(&path, &stored, true)
}

/// Hold off every writer of `plugins.json`, including another process using the same state dir.
fn lock_plugin_writes(
    state_dir: &Path,
) -> std::io::Result<(std::sync::MutexGuard<'static, ()>, std::fs::File)> {
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let process = WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    std::fs::create_dir_all(state_dir)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        // A lock file: nothing is ever written to it, so there is nothing to truncate.
        .truncate(false)
        .open(state_dir.join(".plugins.lock"))?;
    file.lock()?;
    Ok((process, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kaxd-paths-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// The notice lands under all three names an agent looks for.
    ///
    /// `CLAUDE.md` is the one that is actually *loaded*: a worktree lives at
    /// `<state dir>/worktrees/<name>` and an agent started there walks up for instructions, so this
    /// file reaches every worktree session. The other two are for the conventions that do not, and
    /// for a person who opens the folder.
    #[test]
    fn the_state_directory_carries_a_notice_for_agents() {
        let dir = temp_dir("notice");
        ensure_state_dir(&dir).expect("state dir");
        for name in ["CLAUDE.md", "AGENTS.md", "README.md"] {
            let body = std::fs::read_to_string(dir.join(name)).expect(name);
            assert!(
                body.contains("Do not read, write, or delete"),
                "{name}: {body}"
            );
            // It must say it is advisory. A notice that reads as the control would leave the next
            // person believing the folder is protected *by this file*, which it is not.
            assert!(
                body.contains("a notice, not a control"),
                "{name} does not say what it is"
            );
        }
    }

    /// A mistyped `--state-dir` naming a folder of the user's own files is not adopted: no notice
    /// is planted (it is the marker the hardening pass trusts) and its mode is left alone (#882).
    #[test]
    fn a_non_empty_foreign_folder_is_not_adopted() {
        let dir = temp_dir("foreign");
        std::fs::write(dir.join("main.rs"), "fn main() {}").expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        }
        ensure_state_dir(&dir).expect("state dir");
        assert!(!has_state_dir_marker(&dir));
        assert!(!dir.join("CLAUDE.md").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&dir).expect("stat").permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_notice_starts_with_the_marker_header() {
        assert!(AGENT_NOTICE.starts_with(AGENT_NOTICE_HEADER));
    }

    /// A notice the user edited stays edited: rewriting it on every start would be arguing with them.
    #[test]
    fn an_existing_notice_is_left_alone() {
        let dir = temp_dir("notice-kept");
        ensure_state_dir(&dir).expect("state dir");
        std::fs::write(dir.join("CLAUDE.md"), "mine").expect("overwrite");
        ensure_state_dir(&dir).expect("second start");
        assert_eq!(
            std::fs::read_to_string(dir.join("CLAUDE.md")).expect("read"),
            "mine"
        );
    }

    #[test]
    fn plugin_write_child() {
        let Ok(state_dir) = std::env::var("KAX_TEST_PLUGIN_WRITE_STATE") else {
            return;
        };
        set_plugin_enabled(Path::new(&state_dir), "child-plugin", true).expect("child write");
    }

    #[test]
    fn two_processes_do_not_lose_each_others_plugin_toggle() {
        let dir = temp_dir("plugin-cross-process");
        let marker = dir.join("child-read");
        let mut command = kax_process::command(std::env::current_exe().expect("test binary"));
        command
            .args([
                "--exact",
                "paths::tests::plugin_write_child",
                "--test-threads=1",
            ])
            .env("KAX_TEST_PLUGIN_WRITE_STATE", &dir)
            .env("KAX_TEST_PLUGIN_WRITE_MARKER", &marker)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn().expect("spawn child writer");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !marker.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            marker.exists(),
            "child never reached its read-modify-write section"
        );

        set_plugin_enabled(&dir, "parent-plugin", true).expect("parent write");
        assert!(child.wait().expect("wait child").success());
        assert_eq!(
            read_enabled_plugins(&dir),
            ["child-plugin".to_string(), "parent-plugin".to_string()]
                .into_iter()
                .collect()
        );
    }

    #[test]
    fn an_absent_config_file_is_every_default() {
        let dir = temp_dir("absent");
        assert_eq!(read_mirror_config(&dir), MirrorConfig::default());
        assert_eq!(
            read_mirror_config(&dir).tuning(),
            kax_daemon_support::mirror::MirrorTuning::default()
        );
    }

    #[test]
    fn an_invalid_config_file_is_every_default_rather_than_a_refusal_to_start() {
        let dir = temp_dir("invalid");
        std::fs::write(config_path(&dir), "{ not json").expect("write");
        assert_eq!(read_mirror_config(&dir), MirrorConfig::default());
    }

    #[test]
    fn a_string_false_does_not_read_as_enabled() {
        // The coercion a truthiness check would make: `"false"` is a non-empty string. A typed
        // parse rejects the whole file instead, which lands on the default — mirroring *on*, the
        // same answer the user would have got by not writing the key at all.
        let dir = temp_dir("coercion");
        std::fs::write(config_path(&dir), r#"{"mirror":{"enabled":"false"}}"#).expect("write");
        assert_eq!(read_mirror_config(&dir).enabled, None);
    }

    #[test]
    fn the_mirror_section_overrides_only_what_it_names() {
        let dir = temp_dir("override");
        std::fs::write(
            config_path(&dir),
            r#"{"mirror":{"enabled":false,"freshnessHours":2,"rescanMs":5000,"maxListedMirrors":7}}"#,
        )
        .expect("write");
        let config = read_mirror_config(&dir);
        assert_eq!(config.enabled, Some(false));
        let tuning = config.tuning();
        // Both of these *introduce* a bound the defaults do not have, rather than narrowing one.
        assert_eq!(tuning.freshness, Some(Duration::from_secs(7200)));
        assert_eq!(tuning.rescan, Duration::from_millis(5000));
        assert_eq!(tuning.max_listed_mirrors, Some(7));
        // Untouched keys keep the crate's defaults rather than becoming zero.
        let defaults = kax_daemon_support::mirror::MirrorTuning::default();
        assert_eq!(defaults.freshness, None, "a window ships by default again");
        assert_eq!(
            defaults.max_listed_mirrors, None,
            "a listed cap ships by default again"
        );
        assert_eq!(tuning.idle, defaults.idle);
        assert_eq!(tuning.poll, defaults.poll);
        assert_eq!(tuning.backfill_bytes, defaults.backfill_bytes);
    }

    #[test]
    fn writing_the_mirror_switch_creates_the_file_and_reads_back() {
        let dir = temp_dir("write-mirror-new");
        let path = set_mirror_enabled(&dir, Some(false)).expect("write");
        assert_eq!(path, config_path(&dir));
        assert_eq!(read_mirror_config(&dir).enabled, Some(false));
        set_mirror_enabled(&dir, Some(true)).expect("write again");
        assert_eq!(read_mirror_config(&dir).enabled, Some(true));
    }

    #[test]
    fn writing_the_mirror_switch_keeps_every_other_key_in_the_file() {
        // The defect this exists to prevent: a UI toggle that serialises `MirrorConfig` over the
        // file would reset `freshnessHours`, `maxLiveMirrors` and anything a later version adds to
        // `null`, and would drop unrelated top-level sections outright. So the write is a *patch* of
        // the parsed document, not a re-serialisation of the section this crate happens to know.
        let dir = temp_dir("write-mirror-preserve");
        std::fs::write(
            config_path(&dir),
            r#"{"mirror":{"freshnessHours":2,"rescanMs":5000},"somethingElse":{"keep":true}}"#,
        )
        .expect("write");
        set_mirror_enabled(&dir, Some(false)).expect("patch");

        let config = read_mirror_config(&dir);
        assert_eq!(config.enabled, Some(false));
        assert_eq!(config.freshness_hours, Some(2.0));
        assert_eq!(config.rescan_ms, Some(5000));
        let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(
            value["somethingElse"]["keep"],
            serde_json::Value::Bool(true)
        );
    }

    #[test]
    fn no_two_writers_share_a_scratch_file() {
        // The defect a fixed `config.json.tmp` reintroduces, and the reason the rename exists: two
        // writers on one scratch path means B can be halfway through rewriting the file A is about
        // to rename over `config.json`, so the target lands holding B's half-written document. The
        // name therefore carries the process and a counter within it — the two axes a second writer
        // can differ on.
        let path = config_path(Path::new("C:/Users/dev/.kax"));
        let first = scratch_path(&path);
        let second = scratch_path(&path);
        assert_ne!(
            first, second,
            "two writes in one process reused a scratch path"
        );
        for scratch in [&first, &second] {
            let name = scratch
                .file_name()
                .expect("name")
                .to_string_lossy()
                .into_owned();
            assert!(name.starts_with("config.json."), "{name}");
            assert!(name.ends_with(".tmp"), "{name}");
            assert!(
                name.contains(&std::process::id().to_string()),
                "no pid in {name}"
            );
            assert_ne!(*scratch, path, "the scratch file is the target");
        }
    }

    #[test]
    fn the_write_lands_whole_and_leaves_no_scratch_file_behind() {
        // The write goes to a sibling temp file and is *renamed* over the target, so a crash or a
        // full disk leaves the old config intact rather than a half-written one — `config.json` is
        // read at every daemon boot, and a truncated one would read as "no configuration at all".
        // What a test can check afterwards is that the rename happened and took the scratch file
        // with it; the crash itself is not something this suite can stage, so atomicity rests on
        // `rename` rather than on a test here.
        let dir = temp_dir("write-mirror-atomic");
        set_mirror_enabled(&dir, Some(false)).expect("write");
        assert_eq!(
            read_mirror_config(&dir).enabled,
            Some(false),
            "the scratch file was never renamed"
        );
        let names: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            vec!["config.json".to_string()],
            "a scratch file survived"
        );
    }

    #[test]
    fn clearing_the_mirror_switch_removes_the_key_rather_than_writing_null() {
        // Back to the default, which is *on*. `null` would parse as `Some(None)` in some readers and
        // as an error in others; absence is the one spelling every reader already agrees on.
        let dir = temp_dir("write-mirror-clear");
        set_mirror_enabled(&dir, Some(false)).expect("write");
        set_mirror_enabled(&dir, None).expect("clear");
        assert_eq!(read_mirror_config(&dir).enabled, None);
        let raw = std::fs::read_to_string(config_path(&dir)).expect("read");
        assert!(
            !raw.contains("enabled"),
            "the key survived as a literal: {raw}"
        );
    }

    #[test]
    fn an_invalid_config_file_is_refused_by_the_writer_rather_than_overwritten() {
        // `read_mirror_config` ignores a broken file because a daemon must still boot. A *write* has
        // the opposite duty: overwriting would silently destroy whatever the user was trying to
        // express, so the toggle reports that the file needs fixing by hand.
        let dir = temp_dir("write-mirror-invalid");
        std::fs::write(config_path(&dir), "{ not json").expect("write");
        let err = set_mirror_enabled(&dir, Some(false)).expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(
            std::fs::read_to_string(config_path(&dir)).expect("read"),
            "{ not json"
        );
    }

    #[test]
    fn a_non_object_mirror_section_is_refused_rather_than_replaced() {
        let dir = temp_dir("write-mirror-scalar");
        std::fs::write(config_path(&dir), r#"{"mirror":"on"}"#).expect("write");
        assert!(set_mirror_enabled(&dir, Some(false)).is_err());
    }

    #[test]
    fn bindings_are_read_in_id_order_and_a_broken_one_does_not_hide_the_rest() {
        let dir = temp_dir("bindings");
        std::fs::create_dir_all(dir.join("bindings")).expect("bindings dir");
        let good = |id: &str| {
            format!(
                r#"{{"relayUrl":"http://r","machineId":"m","publicKey":"p","secretKey":"s","workspaceId":"w","bindingId":"{id}"}}"#
            )
        };
        std::fs::write(dir.join("bindings/zzz.json"), good("zzz")).expect("write");
        std::fs::write(dir.join("bindings/aaa.json"), good("aaa")).expect("write");
        std::fs::write(dir.join("bindings/broken.json"), "{}").expect("write");
        let ids: Vec<String> = read_bindings(&dir)
            .into_iter()
            .map(|b| b.binding_id)
            .collect();
        assert_eq!(ids, vec!["aaa".to_string(), "zzz".to_string()]);
    }

    /// The one-machine invariant's predicate, at each of its four edges. See [`binding_serves`] for
    /// why the tuple is `(relay, workspace, account)` and what an empty workspace means.
    #[test]
    fn a_binding_serves_one_relay_one_workspace_and_one_account() {
        let binding = |relay: &str, workspace: &str, account: &str| Binding {
            binding_id: "b".into(),
            relay_url: relay.into(),
            machine_id: "m".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            workspace_id: workspace.into(),
            account_id: account.into(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        };
        let mine = binding("http://relay.test", "w-1", "acct-1");

        assert!(binding_serves(&mine, "http://relay.test", "w-1", "acct-1"));
        // One trailing slash is the same relay -- the difference that enrols a machine twice.
        assert!(binding_serves(&mine, "http://relay.test/", "w-1", "acct-1"));
        assert!(
            !binding_serves(&mine, "http://other.test", "w-1", "acct-1"),
            "a different relay"
        );
        assert!(
            !binding_serves(&mine, "http://relay.test", "w-2", "acct-1"),
            "a sibling workspace"
        );
        // **The account leg, which is the security-relevant one.** Two humans sharing a box get two
        // machine rows, because collapsing them would mean sharing a `0o600` private key between
        // accounts.
        assert!(
            !binding_serves(&mine, "http://relay.test", "w-1", "acct-2"),
            "another account"
        );

        // An empty workspace on either side matches everything on its relay, which is the rule the
        // GUI's `servesTarget` already applies. Documented in `binding_serves`, asserted here.
        let unscoped = binding("http://relay.test", "", "acct-1");
        assert!(binding_serves(
            &unscoped,
            "http://relay.test",
            "w-1",
            "acct-1"
        ));
        assert!(binding_serves(&mine, "http://relay.test", "", "acct-1"));
        // An empty *account* is a value like any other -- `--machine-only`, and bindings written
        // before accounts existed -- so two of those on one relay still collapse to one, and neither
        // collapses into a signed-in account's.
        let nobody = binding("http://relay.test", "w-1", "");
        assert!(binding_serves(&nobody, "http://relay.test", "w-1", ""));
        assert!(!binding_serves(
            &nobody,
            "http://relay.test",
            "w-1",
            "acct-1"
        ));
    }

    #[test]
    fn find_binding_answers_the_lowest_id_when_a_config_dir_holds_two_matches() {
        // Two bindings for one tuple should not exist -- that is what the mint-site check is for --
        // but a config dir written before the check did can hold them, and then the answer must be
        // stable rather than whatever the filesystem enumerated first.
        let dir = temp_dir("find-binding");
        let binding = |id: &str, machine: &str| Binding {
            binding_id: id.into(),
            relay_url: "http://relay.test".into(),
            machine_id: machine.into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            workspace_id: "w-1".into(),
            account_id: "acct-1".into(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        };
        append_binding(&dir, &binding("zzz", "m-z")).expect("zzz");
        append_binding(&dir, &binding("aaa", "m-a")).expect("aaa");

        assert_eq!(
            find_binding(&dir, "http://relay.test", "w-1", "acct-1").map(|b| b.machine_id),
            Some("m-a".to_string())
        );
        assert_eq!(
            find_binding(&dir, "http://relay.test", "w-1", "acct-9"),
            None
        );
        assert_eq!(
            find_binding(&dir, "http://relay.test", "w-9", "acct-1"),
            None
        );
    }

    /// `pair.test.ts`: "appends and reads bindings in stable order", including the `0o600` check
    /// it skips on Windows.
    #[test]
    fn an_appended_binding_reads_back_and_is_not_world_readable() {
        let dir = temp_dir("append");
        let binding = |id: &str, relay: &str, machine: &str| Binding {
            binding_id: id.to_string(),
            relay_url: relay.to_string(),
            machine_id: machine.to_string(),
            public_key: format!("pk-{machine}"),
            secret_key: format!("sk-{machine}"),
            workspace_id: format!("w-{machine}"),
            account_id: format!("acc-{machine}"),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        };
        let b1 = binding("bbb", "http://relay-b.test", "m-b");
        let b2 = binding("aaa", "http://relay-a.test", "m-a");
        append_binding(&dir, &b1).expect("b1");
        append_binding(&dir, &b2).expect("b2");

        assert_eq!(
            read_bindings(&dir),
            vec![b2.clone(), b1.clone()],
            "sorted by binding id"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            for id in ["aaa", "bbb"] {
                let mode = std::fs::metadata(binding_path(&dir, id))
                    .expect("stat")
                    .permissions()
                    .mode();
                assert_eq!(mode & 0o777, 0o600, "{id}");
            }
        }
        // The keys are in `pair.ts`'s insertion order, with `accountId`, `ownerRecoveryPublicKey`,
        // and then `trustMode` appended.
        //
        // The original point of pinning this was byte-parity with the TypeScript CLI writing the
        // same state dir. That CLI is gone (`packages/cli` was deleted by the Rust port), so the
        // order is now pinned for a narrower reason: the earlier keys must keep their positions,
        // so a binding written by the previous version stays a prefix of one written by this one
        // and a diff of two state dirs reads as an addition rather than a rewrite.
        //
        // `trustMode` going *last* is what keeps that true, and this assertion is what caught it
        // being right -- an appended key extends the list, while one inserted anywhere else would
        // have changed a position and shown up here as a reordering.
        let raw = std::fs::read_to_string(binding_path(&dir, "aaa")).expect("read");
        let keys: Vec<&str> = raw
            .lines()
            .filter_map(|line| line.trim().strip_prefix('"'))
            .filter_map(|line| line.split('"').next())
            .collect();
        assert_eq!(
            keys,
            vec![
                "bindingId",
                "relayUrl",
                "machineId",
                "publicKey",
                "secretKey",
                "workspaceId",
                "accountId",
                "ownerRecoveryPublicKey",
                "trustMode",
            ]
        );
    }

    fn account(id: &str, relay: &str, user: &str) -> Account {
        Account {
            account_id: id.to_string(),
            relay_url: relay.to_string(),
            user_id: user.to_string(),
            public_key: format!("pk-{user}"),
            secret_key: format!("sk-{user}"),
            display_name: format!("name-{user}"),
            ..Default::default()
        }
    }

    #[test]
    fn an_account_id_is_twelve_lower_case_hex_and_depends_on_both_halves() {
        let id = account_id_for("http://relay.test", "u1");
        assert_eq!(id.len(), 12, "{id}");
        assert!(
            id.chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
            "{id}"
        );
        assert_eq!(
            id,
            account_id_for("http://relay.test", "u1"),
            "stable across calls"
        );
        assert_ne!(
            id,
            account_id_for("http://relay.test", "u2"),
            "the user is part of it"
        );
        assert_ne!(
            id,
            account_id_for("http://other.test", "u1"),
            "the relay is part of it"
        );
        // The property the whole issue turns on: same relay, two users, two distinct file names.
        assert_ne!(
            account_id_for("http://r", "a"),
            account_id_for("http://r", "b")
        );
    }

    #[test]
    fn relay_only_updates_one_identity_without_touching_vault_custody() {
        let dir = temp_dir("relay-only");
        let url = "http://relay.test";
        let id = account_id_for(url, "u1");
        let mut a = account(&id, url, "u1");
        a.secret_key.clear();
        create_private_dir(&accounts_dir(&dir)).unwrap();
        let path = account_path(&dir, &id);
        let mut expected = serde_json::to_value(a).unwrap();
        expected["secretCustody"] = "keychain".into();
        write_private_json(&path, &expected).unwrap();
        assert!(set_account_relay_only(&dir, &id, url, "u2", true).is_err());
        set_account_relay_only(&dir, &id, url, "u1", true).unwrap();
        expected["relayOnly"] = true.into();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(path).unwrap()).unwrap(),
            expected
        );
    }

    #[test]
    fn two_accounts_on_one_relay_coexist_and_neither_overwrites_the_other() {
        let dir = temp_dir("two-on-one-relay");
        let a = account(
            &account_id_for("http://relay.test", "u1"),
            "http://relay.test",
            "u1",
        );
        let b = account(
            &account_id_for("http://relay.test", "u2"),
            "http://relay.test",
            "u2",
        );
        append_account(&dir, &a).expect("a");
        append_account(&dir, &b).expect("b");
        let mut expected = vec![a, b];
        expected.sort_by(|x, y| x.account_id.cmp(&y.account_id));
        assert_eq!(read_accounts(&dir), expected);
    }

    #[test]
    fn accounts_are_read_in_id_order_and_a_broken_one_does_not_hide_the_rest() {
        let dir = temp_dir("accounts-order");
        append_account(&dir, &account("zzz", "http://z", "uz")).expect("z");
        append_account(&dir, &account("aaa", "http://a", "ua")).expect("a");
        std::fs::write(accounts_dir(&dir).join("broken.json"), "{ not json").expect("write");
        let ids: Vec<String> = read_accounts(&dir)
            .into_iter()
            .map(|a| a.account_id)
            .collect();
        assert_eq!(ids, vec!["aaa".to_string(), "zzz".to_string()]);
    }

    #[test]
    fn the_active_pointer_is_not_stored_where_the_account_scan_would_read_it() {
        let dir = temp_dir("active-pointer");
        append_account(&dir, &account("aaa", "http://a", "ua")).expect("a");
        write_active_account_id(&dir, "aaa").expect("pointer");
        // One account, not two: the pointer must not be parsed as a malformed account.
        assert_eq!(read_accounts(&dir).len(), 1);
        assert!(!active_account_path(&dir).starts_with(accounts_dir(&dir)));
        assert_eq!(read_active_account_id(&dir).as_deref(), Some("aaa"));
    }

    #[test]
    fn an_appended_account_is_not_world_readable() {
        let dir = temp_dir("account-mode");
        append_account(&dir, &account("aaa", "http://a", "ua")).expect("a");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(account_path(&dir, "aaa"))
                .expect("stat")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
            // #755: and the directory holding it is owner-only, not the `0o755` a bare
            // `create_dir_all` leaves. This is the directory with the root key in it.
            let dir_mode = std::fs::metadata(accounts_dir(&dir))
                .expect("stat")
                .permissions()
                .mode();
            assert_eq!(dir_mode & 0o777, 0o700);
        }
    }

    #[test]
    fn user_json_migrates_once_stays_on_disk_and_the_second_run_is_a_no_op() {
        let dir = temp_dir("migrate");
        let config = UserConfig {
            relay_url: "http://relay.test".into(),
            user_id: "u1".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            display_name: "Yihao".into(),
        };
        write_user_config(&dir, &config).expect("user.json");

        let migrated = migrate_user_config(&dir).expect("migrates");
        let expected_id = account_id_for("http://relay.test", "u1");
        assert_eq!(migrated.account_id, expected_id);
        assert_eq!(
            migrated.secret_key, "sk",
            "the key comes across, or archives are forfeited"
        );
        assert_eq!(
            read_active_account_id(&dir).as_deref(),
            Some(expected_id.as_str())
        );
        assert!(
            user_config_path(&dir).exists(),
            "user.json is copied, never moved"
        );

        // Idempotent: nothing further to do, and the account is untouched.
        assert_eq!(migrate_user_config(&dir), None);
        assert_eq!(read_accounts(&dir), vec![migrated]);
    }

    #[test]
    fn migration_does_not_resurrect_user_json_once_accounts_exist() {
        // The signed-out case: a stale `user.json` beside a populated `accounts/` must not bring
        // the old identity back on every command.
        let dir = temp_dir("migrate-skip");
        append_account(&dir, &account("aaa", "http://a", "ua")).expect("a");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "http://stale.test".into(),
                user_id: "old".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "old".into(),
            },
        )
        .expect("user.json");
        assert_eq!(migrate_user_config(&dir), None);
        assert_eq!(
            read_accounts(&dir).len(),
            1,
            "the stale identity was not added"
        );
    }

    #[test]
    fn resolving_one_account_with_no_override_matches_what_user_json_used_to_answer() {
        let dir = temp_dir("resolve-one");
        let only = account(
            &account_id_for("http://relay.test", "u1"),
            "http://relay.test",
            "u1",
        );
        append_account(&dir, &only).expect("a");
        assert_eq!(resolve_account(&dir, None), Ok(only));
    }

    /// The regression bar, stated as a comparison rather than as a shape: every field the old
    /// `read_user_config` answered with has to survive migration unchanged, because the secret key
    /// decrypts archives and the display name is what other humans see.
    #[test]
    fn a_migrated_account_carries_every_field_user_json_held() {
        let dir = temp_dir("resolve-equivalence");
        let legacy = UserConfig {
            relay_url: "http://relay.test".into(),
            user_id: "u1".into(),
            public_key: "pk-1".into(),
            secret_key: "sk-1".into(),
            display_name: "Yihao".into(),
        };
        write_user_config(&dir, &legacy).expect("user.json");
        let resolved = resolve_account(&dir, None).expect("resolves");
        assert_eq!(resolved.relay_url, legacy.relay_url);
        assert_eq!(resolved.user_id, legacy.user_id);
        assert_eq!(resolved.public_key, legacy.public_key);
        assert_eq!(resolved.secret_key, legacy.secret_key);
        assert_eq!(resolved.display_name, legacy.display_name);
    }

    #[test]
    fn a_relay_override_selects_across_a_trailing_slash() {
        // `kax login` has always compared relays with one trailing slash absorbed; an exact
        // comparison here would fail to select the account that command wrote.
        let dir = temp_dir("resolve-slash");
        let a = account("aaa", "http://a.test", "ua");
        append_account(&dir, &a).expect("a");
        append_account(&dir, &account("bbb", "http://b.test", "ub")).expect("b");
        write_active_account_id(&dir, "bbb").expect("pointer");
        assert_eq!(resolve_account(&dir, Some("http://a.test/")), Ok(a));
    }

    #[test]
    fn a_corrupt_active_account_refuses_rather_than_becoming_another_identity() {
        // `read_accounts` skips a file it cannot parse, so without this the sole *readable* account
        // looks like "the one obvious successor" and the command runs as somebody the user did not
        // choose. Corrupt and signed-out must not look the same.
        let dir = temp_dir("resolve-corrupt-active");
        append_account(&dir, &account("aaa", "http://a.test", "ua")).expect("a");
        std::fs::write(account_path(&dir, "bbb"), "{ half-written").expect("corrupt");
        write_active_account_id(&dir, "bbb").expect("pointer");
        assert_eq!(
            resolve_account(&dir, None).expect_err("refuses"),
            AccountRefusal::ActiveAccountUnreadable {
                account_id: "bbb".into()
            }
        );
    }

    #[test]
    fn an_account_id_collision_refuses_rather_than_overwriting_another_key() {
        // 48 bits of id, so a collision is possible; overwriting would replace a secret key and
        // make that account's archives unreadable with no error at all.
        let dir = temp_dir("account-collision");
        append_account(&dir, &account("shared", "http://a.test", "ua")).expect("first");
        let intruder = account("shared", "http://b.test", "ub");
        let err = append_account(&dir, &intruder).expect_err("refuses");
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert!(err.to_string().contains("ua"), "{err}");
        // The original is untouched.
        assert_eq!(read_accounts(&dir)[0].user_id, "ua");
    }

    #[test]
    fn re_appending_the_same_identity_is_an_update_not_a_collision() {
        let dir = temp_dir("account-update");
        append_account(&dir, &account("aaa", "http://a.test", "ua")).expect("first");
        let mut renamed = account("aaa", "http://a.test/", "ua");
        renamed.display_name = "New Name".into();
        append_account(&dir, &renamed).expect("the same identity may be rewritten");
        assert_eq!(read_accounts(&dir)[0].display_name, "New Name");
    }

    #[test]
    fn a_migration_that_cannot_be_persisted_still_resolves_as_the_legacy_identity() {
        // A machine that worked before must not become "not signed in" because one write failed.
        // `accounts/` occupied by a *file* is the portable way to make `create_dir_all` refuse.
        let dir = temp_dir("migrate-unwritable");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "http://relay.test".into(),
                user_id: "u1".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "Yihao".into(),
            },
        )
        .expect("user.json");
        std::fs::write(accounts_dir(&dir), "not a directory").expect("block accounts/");
        let resolved = resolve_account(&dir, None).expect("still resolves");
        assert_eq!(resolved.user_id, "u1");
        assert_eq!(resolved.secret_key, "sk");
    }

    #[test]
    fn migration_does_not_steal_an_active_pointer_another_login_already_set() {
        // The race: a resolver reads the legacy identity, a concurrent `kax login` writes its own
        // account and makes it active, then the resolver's migration lands. Overwriting the pointer
        // would move the user back to the identity they had just moved away from.
        let dir = temp_dir("migrate-pointer-race");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "http://legacy.test".into(),
                user_id: "old".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "old".into(),
            },
        )
        .expect("user.json");
        write_active_account_id(&dir, "chosen-by-a-newer-login").expect("pointer");
        migrate_user_config(&dir).expect("migrates");
        assert_eq!(
            read_active_account_id(&dir).as_deref(),
            Some("chosen-by-a-newer-login"),
            "the pointer another process set was left alone"
        );
    }

    #[test]
    fn resolving_migrates_a_legacy_user_json_on_the_first_command() {
        let dir = temp_dir("resolve-migrates");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "http://relay.test".into(),
                user_id: "u1".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "Yihao".into(),
            },
        )
        .expect("user.json");
        let resolved = resolve_account(&dir, None).expect("resolves");
        assert_eq!(resolved.user_id, "u1");
        assert_eq!(
            read_accounts(&dir).len(),
            1,
            "and left the account behind for next time"
        );
    }

    #[test]
    fn a_relay_override_picks_the_account_on_that_relay() {
        let dir = temp_dir("resolve-override");
        let a = account("aaa", "http://a.test", "ua");
        let b = account("bbb", "http://b.test", "ub");
        append_account(&dir, &a).expect("a");
        append_account(&dir, &b).expect("b");
        write_active_account_id(&dir, "aaa").expect("pointer");
        assert_eq!(
            resolve_account(&dir, Some("http://b.test")),
            Ok(b),
            "the override beats the active account"
        );
    }

    #[test]
    fn two_accounts_on_the_named_relay_is_refused_and_names_both() {
        let dir = temp_dir("resolve-ambiguous");
        append_account(&dir, &account("aaa", "http://r.test", "ua")).expect("a");
        append_account(&dir, &account("bbb", "http://r.test", "ub")).expect("b");
        let refusal = resolve_account(&dir, Some("http://r.test")).expect_err("refuses");
        assert_eq!(
            refusal,
            AccountRefusal::AmbiguousRelay {
                relay_url: "http://r.test".into(),
                account_ids: vec!["aaa".into(), "bbb".into()],
            }
        );
        let message = refusal.to_string();
        assert!(
            message.contains("aaa") && message.contains("bbb"),
            "{message}"
        );
    }

    #[test]
    fn a_relay_no_account_matches_stays_a_url_override_and_does_not_refuse() {
        // Today's behaviour on a single-account machine: `--relay` names the URL to talk to and the
        // only credential is used. Turning that into a refusal would break anyone reaching one
        // relay by a second name, so the override is a selector *when it matches* and nothing more.
        let dir = temp_dir("resolve-unmatched-override");
        let only = account("aaa", "http://a.test", "ua");
        append_account(&dir, &only).expect("a");
        assert_eq!(resolve_account(&dir, Some("http://other.test")), Ok(only));
    }

    #[test]
    fn an_unmatched_override_with_several_accounts_still_resolves_the_active_one() {
        let dir = temp_dir("resolve-unmatched-many");
        let a = account("aaa", "http://a.test", "ua");
        append_account(&dir, &a).expect("a");
        append_account(&dir, &account("bbb", "http://b.test", "ub")).expect("b");
        write_active_account_id(&dir, "aaa").expect("pointer");
        assert_eq!(resolve_account(&dir, Some("http://nowhere.test")), Ok(a));
    }

    #[test]
    fn a_dangling_active_pointer_falls_back_only_when_one_account_remains() {
        let dir = temp_dir("resolve-dangling-one");
        let only = account("aaa", "http://a.test", "ua");
        append_account(&dir, &only).expect("a");
        write_active_account_id(&dir, "gone").expect("pointer");
        assert_eq!(
            resolve_account(&dir, None),
            Ok(only),
            "one obvious successor"
        );
    }

    #[test]
    fn a_dangling_active_pointer_with_several_accounts_is_refused() {
        let dir = temp_dir("resolve-dangling-many");
        append_account(&dir, &account("aaa", "http://a.test", "ua")).expect("a");
        append_account(&dir, &account("bbb", "http://b.test", "ub")).expect("b");
        write_active_account_id(&dir, "gone").expect("pointer");
        assert_eq!(
            resolve_account(&dir, None).expect_err("refuses"),
            AccountRefusal::ActiveAccountGone {
                account_id: "gone".into(),
                account_ids: vec!["aaa".into(), "bbb".into()],
            }
        );
    }

    #[test]
    fn no_pointer_and_several_accounts_is_refused_rather_than_guessed() {
        let dir = temp_dir("resolve-no-pointer");
        append_account(&dir, &account("aaa", "http://a.test", "ua")).expect("a");
        append_account(&dir, &account("bbb", "http://b.test", "ub")).expect("b");
        assert_eq!(
            resolve_account(&dir, None).expect_err("refuses"),
            AccountRefusal::ActiveAccountGone {
                account_id: "<unset>".into(),
                account_ids: vec!["aaa".into(), "bbb".into()],
            }
        );
    }

    #[test]
    fn nothing_on_disk_resolves_to_not_signed_in() {
        let dir = temp_dir("resolve-empty");
        assert_eq!(
            resolve_account(&dir, None).expect_err("refuses"),
            AccountRefusal::NotSignedIn
        );
        assert_eq!(
            resolve_account(&dir, Some("http://a.test")).expect_err("refuses"),
            AccountRefusal::NotSignedIn
        );
    }

    #[test]
    fn a_binding_written_before_account_ids_reads_back_with_an_empty_owner() {
        let dir = temp_dir("binding-no-account");
        std::fs::create_dir_all(dir.join("bindings")).expect("bindings dir");
        std::fs::write(
            dir.join("bindings/aaa.json"),
            r#"{"bindingId":"aaa","relayUrl":"http://r","machineId":"m","publicKey":"p","secretKey":"s","workspaceId":"w"}"#,
        )
        .expect("write");
        let bindings = read_bindings(&dir);
        assert_eq!(bindings.len(), 1, "an older binding still parses");
        assert_eq!(bindings[0].account_id, "", "and reads as owned by nobody");
    }

    /// `pair.test.ts`: "runs browser device login and persists user.json" — the persistence half.
    #[test]
    fn a_written_user_config_reads_back_and_creates_the_config_dir() {
        let dir = temp_dir("user-config").join("nested");
        let config = UserConfig {
            relay_url: "http://relay.test".into(),
            user_id: "u1".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            display_name: "Yihao".into(),
        };
        let path = write_user_config(&dir, &config).expect("write");
        assert_eq!(path, user_config_path(&dir));
        assert_eq!(read_user_config(&dir), Some(config));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777,
                0o600
            );
            // #755: the directory a first login creates is owner-only too, not `0o755`.
            assert_eq!(
                std::fs::metadata(&dir).expect("stat").permissions().mode() & 0o777,
                0o700
            );
        }
    }

    /// #755: rewriting a secrets file that already existed at `0o644` tightens it. The mode used
    /// to apply at create time only, so an old or restored file stayed readable by everyone.
    #[cfg(unix)]
    #[test]
    fn rewriting_a_loose_private_file_tightens_it() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = temp_dir("user-config-loose");
        let path = user_config_path(&dir);
        std::fs::write(&path, "{}").expect("pre-create");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        let config = UserConfig {
            relay_url: "http://relay.test".into(),
            user_id: "u1".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            display_name: "Yihao".into(),
        };
        write_user_config(&dir, &config).expect("write");
        assert_eq!(
            std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn a_legacy_relay_json_yields_no_binding() {
        // Documented refusal rather than a guessed id — see `read_bindings`.
        let dir = temp_dir("legacy");
        std::fs::write(
            dir.join("relay.json"),
            r#"{"relayUrl":"http://r","machineId":"m","publicKey":"p","secretKey":"s"}"#,
        )
        .expect("write");
        assert!(read_bindings(&dir).is_empty());
    }

    /// The compatibility bar for extending [`Account`]: a machine that signed in before the upgrade
    /// must not read as signed out after it. The six-field JSON below is exactly what the previous
    /// version wrote.
    #[test]
    fn an_account_written_before_the_desktop_fields_existed_still_loads() {
        let dir = temp_dir("account-six-field-compat");
        std::fs::create_dir_all(accounts_dir(&dir)).expect("accounts dir");
        std::fs::write(
            account_path(&dir, "abc123abc123"),
            r#"{"accountId":"abc123abc123","relayUrl":"https://r","userId":"u","publicKey":"pk","secretKey":"sk","displayName":"Dee"}"#,
        )
        .expect("write");

        let loaded = read_accounts(&dir);
        assert_eq!(loaded.len(), 1, "a six-field account must still parse");
        assert_eq!(loaded[0].secret_key, "sk");
        assert_eq!(loaded[0].usk, None);
        assert!(
            !loaded[0].signed_out,
            "absent signedOut means signed in, not signed out"
        );
        assert!(loaded[0].is_signed_in());
        // And it must still resolve as an identity, which is the property a user would notice.
        assert_eq!(resolve_account(&dir, None).expect("resolves").user_id, "u");
    }

    /// #203 SF decision 5: sign-out revokes the token and keeps everything else. The keys are the
    /// point -- archive grants are sealed to them.
    #[test]
    fn signing_out_keeps_every_key_and_clears_only_the_refresh_token() {
        let dir = temp_dir("sign-out-keeps-keys");
        let mut held = account("aaa", "https://r", "u");
        held.usk = Some("usk-value".to_string());
        held.recovery_secret_key = Some("rsk-value".to_string());
        held.recovery_public_key = Some("rpk-value".to_string());
        held.device_id = Some("dev-1".to_string());
        held.refresh_token = Some("refresh-value".to_string());
        append_account(&dir, &held).expect("append");

        let out = sign_out_account(&dir, "https://r", "u").expect("sign out");
        assert!(out.signed_out);
        assert_eq!(
            out.refresh_token, None,
            "the one credential sign-out revokes"
        );
        assert_eq!(
            out.secret_key, held.secret_key,
            "the device key is a decryption key"
        );
        assert_eq!(out.usk, held.usk, "the usk is a decryption key too");
        assert_eq!(out.recovery_secret_key, held.recovery_secret_key);
        assert_eq!(out.device_id, held.device_id);

        // Durable, not merely returned.
        let reread = read_accounts(&dir);
        assert_eq!(reread.len(), 1, "sign-out keeps the file");
        assert!(reread[0].signed_out);
        assert_eq!(reread[0].usk.as_deref(), Some("usk-value"));
    }

    /// The gap that made sign-out unsafe to add: nothing deletes `user.json`, and
    /// `migrate_user_config` re-migrates whenever `accounts/` is empty. Keeping the signed-out
    /// record is what holds that door shut.
    #[test]
    fn signing_out_the_only_account_does_not_resurrect_user_json() {
        let dir = temp_dir("sign-out-no-resurrection");
        let legacy = UserConfig {
            relay_url: "https://r".to_string(),
            user_id: "u".to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk".to_string(),
            display_name: "Dee".to_string(),
        };
        write_user_config(&dir, &legacy).expect("user.json");
        // Migrate it the way a first command would, then sign that account out.
        assert!(
            migrate_user_config(&dir).is_some(),
            "the legacy identity migrates once"
        );
        sign_out_account(&dir, "https://r", "u").expect("sign out");

        assert!(
            user_config_path(&dir).exists(),
            "user.json is still on disk, by design"
        );
        assert!(
            migrate_user_config(&dir).is_none(),
            "a signed-out record keeps accounts/ populated, so the legacy identity must not come back"
        );
        assert_eq!(
            resolve_account(&dir, None),
            Err(AccountRefusal::NotSignedIn),
            "signing out of the only account leaves the machine signed out"
        );
    }

    #[test]
    fn a_signed_out_account_is_not_resolved_as_an_identity() {
        let dir = temp_dir("sign-out-not-resolved");
        append_account(&dir, &account("aaa", "https://r", "gone")).expect("append");
        append_account(&dir, &account("bbb", "https://r2", "stays")).expect("append");
        sign_out_account(&dir, "https://r", "gone").expect("sign out");

        // Only one signed-in account remains, so it resolves with no pointer and no ambiguity --
        // the signed-out one must not count towards `AmbiguousRelay` either.
        assert_eq!(
            resolve_account(&dir, None).expect("resolves").user_id,
            "stays"
        );
        // Naming the signed-out account's relay is not a way back in.
        assert_eq!(
            resolve_account(&dir, Some("https://r"))
                .expect("resolves")
                .user_id,
            "stays"
        );
        assert_eq!(read_accounts(&dir).len(), 2, "both files stay on disk");
    }

    #[test]
    fn signing_out_the_active_account_clears_the_pointer() {
        let dir = temp_dir("sign-out-clears-pointer");
        append_account(&dir, &account("aaa", "https://r", "u")).expect("append");
        write_active_account_id(&dir, "aaa").expect("pointer");

        sign_out_account(&dir, "https://r", "u").expect("sign out");
        assert_eq!(
            read_active_account_id(&dir),
            None,
            "a pointer must not name a signed-out account"
        );
    }

    /// The interrupted-sign-out case: the record was written, the pointer was not cleared. It must
    /// not be reported as corruption, and must not be answered by acting as somebody else.
    #[test]
    fn a_pointer_naming_a_signed_out_account_refuses_distinctly() {
        let dir = temp_dir("sign-out-dangling-pointer");
        append_account(&dir, &account("aaa", "https://r", "u")).expect("append");
        append_account(&dir, &account("bbb", "https://r2", "other")).expect("append");
        sign_out_account(&dir, "https://r", "u").expect("sign out");
        // Recreate the crash window: the pointer is back, still naming the signed-out account.
        write_active_account_id(&dir, "aaa").expect("pointer");

        assert_eq!(
            resolve_account(&dir, None),
            Err(AccountRefusal::ActiveAccountSignedOut {
                account_id: "aaa".to_string()
            }),
            "signed out is its own answer, not ActiveAccountUnreadable and not the other account"
        );
    }

    #[test]
    fn signing_out_an_account_this_machine_does_not_hold_is_not_a_success() {
        let dir = temp_dir("sign-out-unknown");
        append_account(&dir, &account("aaa", "https://r", "u")).expect("append");

        let err = sign_out_account(&dir, "https://r", "somebody-else").expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert!(
            !read_accounts(&dir)[0].signed_out,
            "the account it does hold is untouched"
        );
    }

    #[test]
    fn clearing_an_absent_active_pointer_is_success() {
        let dir = temp_dir("clear-absent-pointer");
        clear_active_account_id(&dir)
            .expect("an absent pointer already satisfies the post-condition");
    }

    #[test]
    fn a_plugin_this_machine_has_never_seen_is_disabled_by_default() {
        let dir = temp_dir("plugins-default-disabled");
        assert!(read_enabled_plugins(&dir).is_empty());
    }

    #[test]
    fn enabling_then_disabling_a_plugin_round_trips_through_the_file() {
        let dir = temp_dir("plugins-round-trip");
        set_plugin_enabled(&dir, "kax.asset-studio", true).expect("enable");
        assert_eq!(
            read_enabled_plugins(&dir),
            ["kax.asset-studio".to_string()].into_iter().collect()
        );

        set_plugin_enabled(&dir, "kax.asset-studio", false).expect("disable");
        assert!(
            read_enabled_plugins(&dir).is_empty(),
            "disabling removes the id from the roster"
        );
    }

    #[test]
    fn enabling_one_plugin_leaves_another_alone() {
        let dir = temp_dir("plugins-independent");
        set_plugin_enabled(&dir, "kax.asset-studio", true).expect("enable a");
        set_plugin_enabled(&dir, "test-pet", true).expect("enable b");
        set_plugin_enabled(&dir, "kax.asset-studio", false).expect("disable a");

        let enabled = read_enabled_plugins(&dir);
        assert!(!enabled.contains("kax.asset-studio"));
        assert!(
            enabled.contains("test-pet"),
            "disabling one id must not touch the other's entry"
        );
    }

    #[test]
    fn a_write_survives_across_the_scratch_and_rename_and_is_never_left_half_written() {
        let dir = temp_dir("plugins-atomic");
        let path = set_plugin_enabled(&dir, "kax.asset-studio", true).expect("enable");
        // The published file is valid JSON immediately after the call returns -- no scratch file
        // left beside it, and nothing to reconcile on the next boot.
        let raw = std::fs::read_to_string(&path).expect("read back");
        let stored: StoredPlugins = serde_json::from_str(&raw).expect("valid json");
        assert!(stored.enabled.contains("kax.asset-studio"));
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no scratch file should survive a successful write"
        );
    }

    #[test]
    fn an_unparseable_plugins_file_is_refused_rather_than_overwritten() {
        let dir = temp_dir("plugins-invalid");
        std::fs::write(plugins_path(&dir), "{ not json").expect("write garbage");
        let err = set_plugin_enabled(&dir, "kax.asset-studio", true).expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        // The garbage is untouched -- a refusal must not overwrite what a hand edit was mid-way
        // through writing.
        assert_eq!(
            std::fs::read_to_string(plugins_path(&dir)).expect("still there"),
            "{ not json"
        );
    }

    #[test]
    fn a_plugin_settings_write_merges_and_removes_and_leaves_no_scratch_behind() {
        let dir = temp_dir("plugin-config-merge");
        write_plugin_config(
            &dir,
            "kax.asset-studio",
            &[("model".to_string(), "gpt-image-2".to_string())].into(),
        )
        .expect("first write");
        write_plugin_config(
            &dir,
            "kax.asset-studio",
            &[("size".to_string(), "1024".to_string())].into(),
        )
        .expect("second write");
        write_plugin_config(
            &dir,
            "kax.asset-studio",
            &[("model".to_string(), String::new())].into(),
        )
        .expect("clearing write");
        let stored = read_plugin_config(&dir, "kax.asset-studio");
        assert_eq!(stored.get("model"), None, "an empty string removes the key");
        assert_eq!(
            stored.get("size"),
            Some(&serde_json::Value::String("1024".into()))
        );
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no scratch file should survive a successful write"
        );
    }

    /// The defect this fences: the tolerant reader turned a corrupt file into `{}`, and the writer
    /// merged into that and published it -- so a hand edit with a typo cost every other stored
    /// secret, silently. A writer must refuse what it cannot read, as `set_plugin_enabled` does.
    #[test]
    fn an_unparseable_plugin_settings_file_is_refused_rather_than_overwritten() {
        let dir = temp_dir("plugin-config-invalid");
        std::fs::create_dir_all(&dir).expect("state dir");
        let config = plugin_config_path(&dir, "kax.asset-studio");
        let secrets = plugin_secrets_path(&dir, "kax.asset-studio");
        std::fs::write(&config, "{ not json").expect("write garbage");
        // Valid JSON of the wrong shape is the same refusal: a number where a string is expected.
        std::fs::write(&secrets, r#"{"apiKey": 123, "other": "sk-keep"}"#)
            .expect("write wrong shape");

        let err = write_plugin_config(
            &dir,
            "kax.asset-studio",
            &[("size".to_string(), "1024".to_string())].into(),
        )
        .expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        let err = write_plugin_secrets(
            &dir,
            "kax.asset-studio",
            &[("apiKey".to_string(), Some("sk-new".to_string()))].into(),
        )
        .expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);

        assert_eq!(
            std::fs::read_to_string(&config).expect("still there"),
            "{ not json"
        );
        assert_eq!(
            std::fs::read_to_string(&secrets).expect("still there"),
            r#"{"apiKey": 123, "other": "sk-keep"}"#,
            "the other secret is still in the file, not replaced by the one incoming key"
        );
        // The readers stay tolerant: a broken optional file must not stop the daemon.
        assert!(read_plugin_config(&dir, "kax.asset-studio").is_empty());
        assert!(read_plugin_secrets(&dir, "kax.asset-studio").is_empty());
    }

    #[test]
    fn a_plugin_settings_file_that_is_not_an_object_is_refused() {
        let dir = temp_dir("plugin-config-not-object");
        std::fs::create_dir_all(&dir).expect("state dir");
        std::fs::write(plugin_config_path(&dir, "kax.asset-studio"), "[1, 2]")
            .expect("write array");
        let err = write_plugin_config(
            &dir,
            "kax.asset-studio",
            &[("size".to_string(), "1024".to_string())].into(),
        )
        .expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }

    #[test]
    fn a_plugin_secrets_write_keeps_every_key_it_was_not_asked_about() {
        let dir = temp_dir("plugin-secrets-merge");
        write_plugin_secrets(
            &dir,
            "kax.asset-studio",
            &[("apiKey".to_string(), Some("sk-a".to_string()))].into(),
        )
        .expect("first");
        write_plugin_secrets(
            &dir,
            "kax.asset-studio",
            &[("token".to_string(), Some("t-b".to_string()))].into(),
        )
        .expect("second");
        write_plugin_secrets(
            &dir,
            "kax.asset-studio",
            &[("apiKey".to_string(), None)].into(),
        )
        .expect("clear");
        assert_eq!(plugin_secret(&dir, "kax.asset-studio", "apiKey"), None);
        assert_eq!(
            plugin_secret(&dir, "kax.asset-studio", "token").as_deref(),
            Some("t-b")
        );
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no scratch file should survive a successful write"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_plugin_secrets_file_is_created_private_even_through_the_scratch_rename() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = temp_dir("plugin-secrets-mode");
        write_plugin_secrets(
            &dir,
            "kax.asset-studio",
            &[("apiKey".to_string(), Some("sk-a".to_string()))].into(),
        )
        .expect("write");
        let mode = std::fs::metadata(plugin_secrets_path(&dir, "kax.asset-studio"))
            .expect("meta")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "mode {mode:o}");
    }

    #[test]
    fn installed_plugins_index_round_trips_and_a_missing_file_is_empty() {
        let dir = temp_dir("plugins-index");
        assert!(read_installed_plugins(&dir).plugins.is_empty());
        let local = InstalledPluginRecord {
            version: "1.2.3".into(),
            source: "path".into(),
            url: None,
            sha256: None,
            installed_at: "2026-09-08T00:00:00Z".into(),
            platform: "any".into(),
            permissions: None,
        };
        update_installed_plugins(&dir, |index| {
            index.plugins.insert("a".into(), local.clone());
            true
        })
        .unwrap();
        let mut expected = InstalledPlugins::default();
        expected.plugins.insert("a".into(), local);
        assert_eq!(read_installed_plugins(&dir), expected);
        assert_eq!(
            installed_plugins_index_path(&dir),
            plugins_dir(&dir).join("installed.json")
        );
        assert_eq!(
            plugin_package_dir(&dir, "a", "1.2.3"),
            plugins_dir(&dir).join("a").join("1.2.3")
        );

        // The wire shape: camelCase keys, and an absent optional is absent rather than `null`.
        let raw = std::fs::read_to_string(installed_plugins_index_path(&dir)).unwrap();
        assert!(raw.contains("\"installedAt\""), "camelCase keys: {raw}");
        assert!(
            !raw.contains("\"url\""),
            "absent optionals are skipped: {raw}"
        );
        assert!(
            !raw.contains("\"sha256\""),
            "absent optionals are skipped: {raw}"
        );

        // A second update sees the first one's record and adds beside it, optionals set this time.
        let fetched = InstalledPluginRecord {
            version: "2.0.0".into(),
            source: "url".into(),
            url: Some("https://example.invalid/b.zip".into()),
            sha256: Some("ab".repeat(32)),
            installed_at: "2026-09-08T00:00:01Z".into(),
            platform: "win32-x64".into(),
            permissions: Some(vec!["data:git".into()]),
        };
        update_installed_plugins(&dir, |index| {
            assert!(
                index.plugins.contains_key("a"),
                "the closure sees what is on disk"
            );
            index.plugins.insert("b".into(), fetched.clone());
            true
        })
        .unwrap();
        expected.plugins.insert("b".into(), fetched);
        assert_eq!(read_installed_plugins(&dir), expected);
        let raw = std::fs::read_to_string(installed_plugins_index_path(&dir)).unwrap();
        assert!(raw.contains("\"url\""), "a set optional is written: {raw}");

        // Returning `false` leaves the file untouched.
        let before = std::fs::read_to_string(installed_plugins_index_path(&dir)).unwrap();
        update_installed_plugins(&dir, |index| {
            index.plugins.clear();
            false
        })
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(installed_plugins_index_path(&dir)).unwrap(),
            before
        );

        std::fs::write(installed_plugins_index_path(&dir), "{").unwrap();
        assert!(
            read_installed_plugins(&dir).plugins.is_empty(),
            "an unreadable index is empty, not fatal"
        );
        let err =
            update_installed_plugins(&dir, |_| true).expect_err("a writer refuses to overwrite it");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(
            std::fs::read_to_string(installed_plugins_index_path(&dir)).unwrap(),
            "{",
            "and leaves the broken file as it found it"
        );
    }

    // ---- `--account` (#203 SA acceptance: "resolve an account explicitly") ----

    #[test]
    fn naming_an_account_selects_it_over_the_active_pointer() {
        let dir = temp_dir("named-over-pointer");
        let a = account("aaa", "https://r", "ua");
        let b = account("bbb", "https://r", "ub");
        append_account(&dir, &a).expect("a");
        append_account(&dir, &b).expect("b");
        write_active_account_id(&dir, "aaa").expect("pointer");
        assert_eq!(
            resolve_named_account(&dir, Some("bbb"), None),
            Ok(b.clone())
        );
        // Two accounts on one relay: the relay alone is refused, the relay plus a name is not.
        assert!(matches!(
            resolve_named_account(&dir, None, Some("https://r")),
            Err(AccountRefusal::AmbiguousRelay { .. })
        ));
        assert_eq!(
            resolve_named_account(&dir, Some("bbb"), Some("https://r/")),
            Ok(b),
            "the account's own relay, spelled with a trailing slash, agrees"
        );
    }

    #[test]
    fn no_account_named_is_resolve_account_unchanged() {
        let dir = temp_dir("named-none");
        let a = account("aaa", "https://r", "ua");
        append_account(&dir, &a).expect("a");
        append_account(&dir, &account("bbb", "https://r2", "ub")).expect("b");
        write_active_account_id(&dir, "aaa").expect("pointer");
        assert_eq!(
            resolve_named_account(&dir, None, None),
            resolve_account(&dir, None)
        );
        assert_eq!(resolve_named_account(&dir, None, None), Ok(a));
    }

    /// The acceptance case "the active account file is missing": with a name it does not matter,
    /// and without one a machine holding several accounts refuses and says how to pick.
    #[test]
    fn a_missing_active_pointer_is_irrelevant_once_an_account_is_named() {
        let dir = temp_dir("named-no-pointer");
        append_account(&dir, &account("aaa", "https://r", "ua")).expect("a");
        let b = account("bbb", "https://r2", "ub");
        append_account(&dir, &b).expect("b");
        let refusal = resolve_named_account(&dir, None, None).expect_err("ambiguous");
        assert!(
            refusal.to_string().contains("--account <account-id>"),
            "the refusal names the flag that resolves it: {refusal}"
        );
        assert_eq!(resolve_named_account(&dir, Some("bbb"), None), Ok(b));
    }

    #[test]
    fn naming_a_signed_out_account_refuses_and_never_falls_back() {
        let dir = temp_dir("named-signed-out");
        append_account(&dir, &account("aaa", "https://r", "gone")).expect("a");
        append_account(&dir, &account("bbb", "https://r2", "stays")).expect("b");
        sign_out_account(&dir, "https://r", "gone").expect("sign out");
        let refusal = resolve_named_account(&dir, Some("aaa"), None).expect_err("signed out");
        assert_eq!(
            refusal,
            AccountRefusal::NamedAccountSignedOut {
                account_id: "aaa".into()
            }
        );
        assert!(refusal.to_string().contains("signed out"), "{refusal}");
    }

    #[test]
    fn naming_an_account_this_machine_does_not_hold_lists_the_ones_it_does() {
        let dir = temp_dir("named-missing");
        append_account(&dir, &account("aaa", "https://r", "ua")).expect("a");
        write_active_account_id(&dir, "aaa").expect("pointer");
        assert_eq!(
            resolve_named_account(&dir, Some("zzz"), None),
            Err(AccountRefusal::NoSuchAccount {
                account_id: "zzz".into(),
                account_ids: vec!["aaa".into()],
            }),
            "the active account is not a fallback for a name that does not exist"
        );
        // Operator input is never joined onto the store as a path.
        assert!(matches!(
            resolve_named_account(&dir, Some("../accounts/aaa"), None),
            Err(AccountRefusal::NoSuchAccount { .. })
        ));
    }

    #[test]
    fn naming_a_corrupt_account_refuses_as_unreadable() {
        let dir = temp_dir("named-corrupt");
        append_account(&dir, &account("aaa", "https://r", "ua")).expect("a");
        std::fs::write(account_path(&dir, "bbb"), "{ not json").expect("corrupt");
        assert_eq!(
            resolve_named_account(&dir, Some("bbb"), None),
            Err(AccountRefusal::NamedAccountUnreadable {
                account_id: "bbb".into()
            })
        );
    }

    #[test]
    fn a_named_account_and_another_relay_are_refused_as_a_mismatch() {
        let dir = temp_dir("named-mismatch");
        append_account(&dir, &account("aaa", "https://r", "ua")).expect("a");
        assert_eq!(
            resolve_named_account(&dir, Some("aaa"), Some("https://elsewhere")),
            Err(AccountRefusal::AccountRelayMismatch {
                account_id: "aaa".into(),
                account_relay_url: "https://r".into(),
                relay_url: "https://elsewhere".into(),
            })
        );
    }

    #[test]
    fn a_legacy_user_json_can_be_named_by_the_id_it_migrates_to() {
        let dir = temp_dir("named-legacy");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "https://r".into(),
                user_id: "u".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "n".into(),
            },
        )
        .expect("user.json");
        let id = account_id_for("https://r", "u");
        assert_eq!(
            resolve_named_account(&dir, Some(&id), None)
                .expect("migrated")
                .user_id,
            "u"
        );
    }

    /// Raised by an independent review: the only account file is corrupt and `user.json` is still
    /// on disk. Migration must not overwrite the corrupt record with the legacy credential, or
    /// naming that account would succeed as whatever `user.json` held.
    #[test]
    fn migration_never_overwrites_an_unreadable_record_at_the_legacy_id() {
        let dir = temp_dir("migrate-corrupt");
        write_user_config(
            &dir,
            &UserConfig {
                relay_url: "https://r".into(),
                user_id: "u".into(),
                public_key: "pk".into(),
                secret_key: "sk".into(),
                display_name: "n".into(),
            },
        )
        .expect("user.json");
        let id = account_id_for("https://r", "u");
        std::fs::create_dir_all(accounts_dir(&dir)).expect("dir");
        std::fs::write(account_path(&dir, &id), "{ half-written").expect("corrupt");
        assert_eq!(
            resolve_named_account(&dir, Some(&id), None),
            Err(AccountRefusal::NamedAccountUnreadable {
                account_id: id.clone()
            })
        );
        assert_eq!(
            std::fs::read_to_string(account_path(&dir, &id)).expect("kept"),
            "{ half-written",
            "the corrupt record is left for the operator, not replaced"
        );
    }

    #[test]
    fn split_enablement_is_one_time_and_preserves_explicit_disable() {
        let dir = tempfile::tempdir().unwrap();
        set_plugin_enabled(dir.path(), "kax.gear-zero-sync", true).unwrap();
        migrate_zero_plugins(dir.path()).unwrap();
        assert!(read_enabled_plugins(dir.path()).contains("kax.gear-zero-help"));
        set_plugin_enabled(dir.path(), "kax.gear-zero-help", false).unwrap();
        migrate_zero_plugins(dir.path()).unwrap();
        assert!(!read_enabled_plugins(dir.path()).contains("kax.gear-zero-help"));
    }

    #[test]
    fn new_installs_do_not_enable_the_other_package_and_inherited_settings_are_independent() {
        let fresh = tempfile::tempdir().unwrap();
        migrate_zero_plugins(fresh.path()).unwrap();
        set_plugin_enabled(fresh.path(), "kax.gear-zero-sync", true).unwrap();
        migrate_zero_plugins(fresh.path()).unwrap();
        assert!(!read_enabled_plugins(fresh.path()).contains("kax.gear-zero-help"));
        let old = tempfile::tempdir().unwrap();
        write_plugin_config(
            old.path(),
            "kax.gear-zero-sync",
            &std::collections::BTreeMap::from([
                ("server".into(), "https://zero.alayalab.ai".into()),
                ("godotPath".into(), "/my/godot".into()),
            ]),
        )
        .unwrap();
        migrate_zero_plugins(old.path()).unwrap();
        assert_eq!(
            read_plugin_config(old.path(), "kax.gear-zero-help")["godotPath"],
            "/my/godot"
        );
        write_plugin_config(
            old.path(),
            "kax.gear-zero-help",
            &std::collections::BTreeMap::from([(
                "server".into(),
                "https://zero-staging.alayalab.ai".into(),
            )]),
        )
        .unwrap();
        migrate_zero_plugins(old.path()).unwrap();
        assert_eq!(
            read_plugin_config(old.path(), "kax.gear-zero-help")["server"],
            "https://zero-staging.alayalab.ai"
        );
        assert_eq!(
            read_plugin_config(old.path(), "kax.gear-zero-sync")["server"],
            "https://zero.alayalab.ai"
        );
    }

    #[derive(Default)]
    struct MockVault {
        entries: std::sync::Mutex<
            std::collections::HashMap<String, crate::credential_vault::AccountSecrets>,
        >,
        fail_store: bool,
    }

    impl crate::credential_vault::SecretVault for MockVault {
        fn store(
            &self,
            vault_key: &str,
            secrets: &crate::credential_vault::AccountSecrets,
        ) -> Result<crate::credential_vault::StoredCustody, String> {
            if self.fail_store {
                return Err("headless: no Secret Service daemon".into());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(vault_key.to_string(), secrets.clone());
            Ok(crate::credential_vault::StoredCustody::ExternalKeychain)
        }

        fn load(
            &self,
            vault_key: &str,
            custody_marker: &str,
        ) -> Result<Option<crate::credential_vault::AccountSecrets>, String> {
            if custody_marker != crate::credential_vault::CUSTODY_KEYCHAIN {
                return Err(format!("unexpected marker {custody_marker}"));
            }
            Ok(self.entries.lock().unwrap().get(vault_key).cloned())
        }

        fn delete(&self, vault_key: &str) -> Result<(), String> {
            self.entries.lock().unwrap().remove(vault_key);
            Ok(())
        }
    }

    #[test]
    fn vaulted_account_strips_secrets_from_disk_and_hydrates_on_read() {
        let dir = tempfile::tempdir().unwrap();
        let vault = MockVault::default();
        let mut acct = account("acc-vault", "https://relay.test", "u-vault");
        acct.secret_key = "SUPER-SECRET-KEY".into();
        acct.usk = Some("SUPER-SECRET-USK".into());
        acct.recovery_secret_key = Some("SUPER-SECRET-RECOVERY".into());
        acct.refresh_token = Some("SUPER-SECRET-REFRESH".into());

        let path = append_account_with_vault(
            dir.path(),
            &acct,
            crate::credential_vault::VaultMode::Keychain,
            &vault,
        )
        .expect("vaulted write");
        let on_disk = std::fs::read_to_string(&path).expect("read json");
        assert!(
            on_disk.contains("\"secretCustody\": \"keychain\""),
            "{on_disk}"
        );
        for secret in [
            "SUPER-SECRET-KEY",
            "SUPER-SECRET-USK",
            "SUPER-SECRET-RECOVERY",
            "SUPER-SECRET-REFRESH",
        ] {
            assert!(
                !on_disk.contains(secret),
                "secret {secret} leaked to disk JSON: {on_disk}"
            );
        }

        let loaded = read_accounts_with_vault(dir.path(), &vault);
        assert_eq!(loaded, vec![acct]);
    }

    #[test]
    fn auto_vault_falls_back_to_file_on_headless_hosts_while_required_mode_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let failing = MockVault {
            fail_store: true,
            ..Default::default()
        };
        let mut acct = account("acc-headless", "https://relay.test", "u-headless");
        acct.secret_key = "FALLBACK-SECRET".into();

        // Keychain-required mode refuses to write plaintext when the vault is unavailable.
        let err = append_account_with_vault(
            dir.path(),
            &acct,
            crate::credential_vault::VaultMode::Keychain,
            &failing,
        )
        .expect_err("required mode must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(!account_path(dir.path(), &acct.account_id).exists());

        // File mode (and Auto fallback) writes hardened file custody and reads back cleanly.
        append_account_with_vault(
            dir.path(),
            &acct,
            crate::credential_vault::VaultMode::File,
            &failing,
        )
        .expect("file fallback");
        let loaded = read_accounts_with_vault(dir.path(), &failing);
        assert_eq!(loaded, vec![acct]);
    }
}
