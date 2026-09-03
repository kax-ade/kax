//! The plugin registry and enable-state store.
//!
//! # What a plugin is here
//!
//! A **bundled** manifest — [`bundled_manifests`] — describes what a plugin contributes and what
//! it needs; this module never installs one from anywhere else, because there is no download path
//! yet. What *this* module owns is the other half: whether each bundled plugin is switched on for
//! one machine, persisted in `~/.cadre/plugins.json` (`crate::paths::set_plugin_enabled`) and
//! **disabled by default**, the same way a fresh `config.json` advertises no custom models.
//!
//! # Why a command at all, mirroring `crate::models`
//!
//! `plugins.json` is read fresh on every local ask rather than cached, and answered through a
//! command rather than edited by the GUI directly.
//!
//! [`answer`] has the same shape as [`crate::models::answer`] on purpose — a pure function of a
//! store, a write permit and a command, returning the event to send rather than sending it — so it
//! is used by the local [`crate::host::DaemonHost`]. v1 does not route plugin settings remotely.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MachinePluginState, MachinePluginsResult, PluginManifest,
    SessionEvent, SessionEventEvent,
};

use crate::host::VCS_SESSION_ID;

/// Every plugin this build ships, regardless of whether it is enabled on any machine.
///
/// Two today. Each manifest is the versioned package's own `manifest.json`, embedded at build time
/// so the daemon and the bundle it ships beside cannot describe the plugin differently. The Desktop
/// Pet contributes only a `widget`: the client hosts it entirely in the page and never sends a
/// `plugin.call` for it, so this roster entry is the whole of what the daemon knows about it.
#[must_use]
pub fn bundled_manifests() -> Vec<PluginManifest> {
    vec![asset_studio_manifest(), desktop_pet_manifest()]
}

const ASSET_STUDIO_MANIFEST: &str = include_str!("../../../plugins/asset-studio/manifest.json");
const DESKTOP_PET_MANIFEST: &str = include_str!("../../../plugins/desktop-pet/manifest.json");

fn asset_studio_manifest() -> PluginManifest {
    serde_json::from_str(ASSET_STUDIO_MANIFEST).expect("plugins/asset-studio/manifest.json is a PluginManifest")
}

fn desktop_pet_manifest() -> PluginManifest {
    serde_json::from_str(DESKTOP_PET_MANIFEST).expect("plugins/desktop-pet/manifest.json is a PluginManifest")
}

#[derive(Debug)]
pub struct PluginsStore {
    state_dir: PathBuf,
}

impl PluginsStore {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
        }
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    /// Every bundled plugin, each joined with whether this machine has it enabled.
    #[must_use]
    pub fn list(&self) -> Vec<MachinePluginState> {
        let enabled = crate::paths::read_enabled_plugins(&self.state_dir);
        bundled_manifests()
            .into_iter()
            .map(|manifest| {
                let is_enabled = enabled.contains(&manifest.id);
                MachinePluginState {
                    manifest,
                    enabled: is_enabled,
                }
            })
            .collect()
    }

    /// Turn one plugin on or off.
    ///
    /// # Errors
    ///
    /// [`UnknownPlugin`] when `plugin_id` names no manifest in [`bundled_manifests`] — a roster
    /// entry for a plugin this build cannot join against anything is not a state worth storing, and
    /// a client toggling a stale id from a page that has not refreshed deserves to be told rather
    /// than have the toggle silently accepted and then never show up. Otherwise whatever
    /// `crate::paths::set_plugin_enabled` reports.
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> std::io::Result<()> {
        if !known_plugin_ids().contains(plugin_id) {
            return Err(std::io::Error::other(UnknownPlugin(plugin_id.to_string())));
        }
        crate::paths::set_plugin_enabled(&self.state_dir, plugin_id, enabled)?;
        Ok(())
    }
}

/// Is one bundled plugin turned on for this machine, right now?
///
/// The **one** reading of `plugins.json` every gate goes through — the local host's plugin branch,
/// and the Asset Studio router. A second transcription
/// of `read_enabled_plugins(..).contains(..)` is a second answer to "is this plugin on", and the
/// failure it produces is the silent one: a surface that refuses a call while still handing the
/// plugin's secret to every process it launches.
///
/// Read per call rather than cached, which is [`PluginsStore`]'s own rule, and **fail-closed** for
/// a file that cannot be read or parsed — that is `read_enabled_plugins`' direction, inherited here
/// rather than restated.
#[must_use]
pub fn is_enabled(state_dir: &Path, plugin_id: &str) -> bool {
    crate::paths::read_enabled_plugins(state_dir).contains(plugin_id)
}

fn known_plugin_ids() -> BTreeSet<String> {
    bundled_manifests()
        .into_iter()
        .map(|manifest| manifest.id)
        .collect()
}

/// The refusal [`PluginsStore::set_enabled`] makes for an id no bundled manifest has.
///
/// A payload on the `io::Error` rather than an `ErrorKind`, the same reason `StaleModelList` and
/// `StaleProviderConfig` are: this is a refusal a caller can act on (stop offering the toggle),
/// and folding it into a generic "could not save" would erase that.
#[derive(Debug)]
pub struct UnknownPlugin(pub String);

impl std::fmt::Display for UnknownPlugin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "\"{}\" is not a plugin this machine has", self.0)
    }
}

impl std::error::Error for UnknownPlugin {}

/// Is this the refusal [`PluginsStore::set_enabled`] makes for an id it does not recognise?
#[must_use]
pub fn is_unknown_plugin(err: &std::io::Error) -> bool {
    err.get_ref()
        .is_some_and(<dyn std::error::Error + Send + Sync + 'static>::is::<UnknownPlugin>)
}

/// The answer to one `machine.plugins.*` command, or `None` when it is not one of them.
///
/// Same shape as [`crate::models::answer`], used by the local [`DaemonHost`].
///
/// **A refused or failed write is answered, never dropped** — the same rule `crate::models::answer`
/// states, for the identical failure mode: a refusal the caller cannot see reads as a daemon that
/// does not know the command, and the client sits on its deadline instead of learning why.
///
/// [`DaemonHost`]: crate::host::DaemonHost
#[must_use]
pub fn answer(
    store: &PluginsStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachinePluginsReadCmd(cmd) => Some(result(
            store,
            cmd.machine_id.clone(),
            cmd.request_id.clone(),
        )),
        ClientCommand::MachinePluginsSetEnabledCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can turn a plugin on or off",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.set_enabled(&cmd.plugin_id, cmd.enabled) {
                // The state *after* the write, so a client never has to re-read to learn what it
                // now has -- the same guarantee `machine.models.result` gives after a write.
                Ok(()) => Some(result(
                    store,
                    cmd.machine_id.clone(),
                    cmd.request_id.clone(),
                )),
                Err(err) if is_unknown_plugin(&err) => {
                    Some(error(&err.to_string(), cmd.request_id.clone(), now))
                }
                Err(err) => Some(error(
                    &format!("this machine's plugin state could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

fn result(store: &PluginsStore, machine_id: String, request_id: Option<String>) -> DaemonEvent {
    DaemonEvent::MachinePluginsResult(MachinePluginsResult {
        r#type: MachinePluginsResult::TYPE.to_string(),
        machine_id: Some(machine_id),
        request_id,
        revision: None,
        plugins: store.list(),
    })
}

/// See `crate::models::error` — the same out-of-band `session.event{kind: error}` channel, reused
/// here rather than copied into a second sentinel: `"vcs"` is already the id every client
/// recognises as "not a session you can attach to", and a second one for plugins would be a second
/// thing every client has to learn.
fn error(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent {
            kind: EventKind::Error,
            data: Some(serde_json::json!({ "message": message })),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cadred-plugins-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn now() -> String {
        "2026-09-02T00:00:00.000Z".to_string()
    }

    fn read_cmd(machine_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsReadCmd(cadre_protocol::generated::MachinePluginsReadCmd {
            r#type: cadre_protocol::generated::MachinePluginsReadCmd::TYPE.to_string(),
            machine_id: machine_id.to_string(),
            request_id: Some("r-1".to_string()),
        })
    }

    fn set_enabled_cmd(machine_id: &str, plugin_id: &str, enabled: bool) -> ClientCommand {
        ClientCommand::MachinePluginsSetEnabledCmd(
            cadre_protocol::generated::MachinePluginsSetEnabledCmd {
                r#type: cadre_protocol::generated::MachinePluginsSetEnabledCmd::TYPE.to_string(),
                machine_id: machine_id.to_string(),
                plugin_id: plugin_id.to_string(),
                enabled,
                request_id: Some("r-1".to_string()),
            },
        )
    }

    #[test]
    fn a_fresh_machine_reports_every_bundled_plugin_disabled() {
        let store = PluginsStore::new(temp_dir("fresh"));
        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        assert!(
            !result.plugins.is_empty(),
            "the bundled registry is not empty"
        );
        assert!(result.plugins.iter().all(|state| !state.enabled));
        assert!(result
            .plugins
            .iter()
            .any(|state| state.manifest.id == "asset-studio"));
    }

    #[test]
    fn set_enabled_true_then_a_read_reports_it_enabled() {
        let store = PluginsStore::new(temp_dir("enable-then-read"));
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "asset-studio", true),
        )
        .expect("answered");
        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        let asset_studio = result
            .plugins
            .iter()
            .find(|s| s.manifest.id == "asset-studio")
            .unwrap();
        assert!(asset_studio.enabled);
    }

    /// Disabling must not remove the plugin from the roster the next read reports -- only flip its
    /// bit -- which is the "disabling retains data" requirement made concrete for the one piece of
    /// data this module holds: the manifest itself, still advertised and still `enabled: false`.
    #[test]
    fn disabling_a_plugin_still_advertises_its_manifest() {
        let store = PluginsStore::new(temp_dir("disable-retains"));
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "asset-studio", true),
        )
        .expect("enable");
        answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "asset-studio", false),
        )
        .expect("disable");

        let event = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = event else {
            panic!("wrong event")
        };
        let asset_studio = result
            .plugins
            .iter()
            .find(|s| s.manifest.id == "asset-studio")
            .unwrap();
        assert!(!asset_studio.enabled);
        assert_eq!(asset_studio.manifest.contributions.len(), 2);
    }

    /// The pet ships beside Asset Studio, off by default like everything else, and with the one
    /// contribution the client hosts for it. A duplicate id would make `set_enabled` ambiguous.
    #[test]
    fn the_desktop_pet_is_bundled_disabled_and_every_bundled_id_is_distinct() {
        let manifests = bundled_manifests();
        let ids: BTreeSet<&str> = manifests.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids.len(), manifests.len(), "bundled plugin ids repeat");
        let store = PluginsStore::new(temp_dir("pet-bundled"));
        let pet = store
            .list()
            .into_iter()
            .find(|s| s.manifest.id == "desktop-pet")
            .expect("desktop-pet is bundled");
        assert!(!pet.enabled);
        assert!(pet.manifest.permissions.is_empty());
        assert_eq!(pet.manifest.contributions.len(), 1);
        store.set_enabled("desktop-pet", true).expect("enable the pet");
        assert!(is_enabled(store.state_dir(), "desktop-pet"));
    }

    #[test]
    fn an_unknown_plugin_id_is_answered_with_an_error_rather_than_silently_accepted() {
        let store = PluginsStore::new(temp_dir("unknown-id"));
        let event = answer(
            &store,
            true,
            &now,
            &set_enabled_cmd("m-1", "no-such-plugin", true),
        )
        .expect("answered");
        let DaemonEvent::SessionEvent(event) = event else {
            panic!("wrong event")
        };
        assert_eq!(event.event.kind, EventKind::Error);
    }

    #[test]
    fn without_write_permit_a_set_enabled_is_refused_and_nothing_is_stored() {
        let store = PluginsStore::new(temp_dir("no-write-permit"));
        let event = answer(
            &store,
            false,
            &now,
            &set_enabled_cmd("m-1", "asset-studio", true),
        )
        .expect("answered");
        let DaemonEvent::SessionEvent(event) = event else {
            panic!("wrong event")
        };
        assert_eq!(event.event.kind, EventKind::Error);

        let read = answer(&store, true, &now, &read_cmd("m-1")).expect("answered");
        let DaemonEvent::MachinePluginsResult(result) = read else {
            panic!("wrong event")
        };
        assert!(
            result.plugins.iter().all(|state| !state.enabled),
            "the refused write must not land"
        );
    }

    /// Asset Studio v1 declares exactly its visible editor and supervised service.
    #[test]
    fn the_asset_studio_manifest_declares_only_editor_and_service() {
        use cadre_protocol::generated::PluginContribution;
        let manifest = asset_studio_manifest();
        assert_eq!(manifest.id, crate::asset_studio::router::ASSET_STUDIO_PLUGIN_ID);
        let ids: Vec<&str> = manifest
            .contributions
            .iter()
            .map(|contribution| match contribution {
                PluginContribution::PluginContributionEditor(c) => c.id.as_str(),
                PluginContribution::PluginContributionService(c) => c.id.as_str(),
                other => panic!("unexpected contribution {other:?}"),
            })
            .collect();
        assert_eq!(ids, crate::asset_studio::router::CONTRIBUTIONS.iter().rev().copied().collect::<Vec<_>>());
    }

    #[test]
    fn an_unrelated_command_is_not_answered() {
        let store = PluginsStore::new(temp_dir("unrelated"));
        let cmd = ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        });
        assert!(answer(&store, true, &now, &cmd).is_none());
    }
}
