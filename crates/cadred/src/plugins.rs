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

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MachinePluginState, MachinePluginsConfigResult, MachinePluginsResult, PluginManifest, PluginSettingField, PluginSettingFieldKind, SessionEvent, SessionEventEvent,
};

use crate::host::VCS_SESSION_ID;

/// Every plugin this build ships, regardless of whether it is enabled on any machine.
///
/// Five today. Each manifest is the versioned package's own `manifest.json`, embedded at build
/// time so the daemon and the bundle it ships beside cannot describe the plugin differently. The
/// Desktop Pet contributes only a `widget`, the Zero theme only a `theme`, and Asset Viewer 3D an
/// `editor` the page feeds from its own filesystem seam: the client hosts all three entirely in the
/// page and never sends a `plugin.call` for any of them, so their roster entries are the whole of
/// what the daemon knows about them. Embedding the theme here is also what proves, at
/// `cargo test` time, that the manifest deserialises into the generated `PluginContributionTheme`.
/// Asset Studio and Godot Design each contribute an `editor` and a `service`, and each has a
/// router (`crate::asset_studio`, `crate::godot_ui_design`) that answers its `plugin.call`s.
#[must_use]
pub fn bundled_manifests() -> Vec<PluginManifest> {
    vec![asset_studio_manifest(), desktop_pet_manifest(), zero_theme_manifest(), godot_ui_design_manifest(), asset_viewer_manifest()]
}

const ASSET_STUDIO_MANIFEST: &str = include_str!("../../../plugins/asset-studio/manifest.json");
const DESKTOP_PET_MANIFEST: &str = include_str!("../../../plugins/desktop-pet/manifest.json");
const ZERO_THEME_MANIFEST: &str = include_str!("../../../plugins/zero-theme/manifest.json");
const GODOT_UI_DESIGN_MANIFEST: &str = include_str!("../../../plugins/godot-ui-design/manifest.json");
const ASSET_VIEWER_MANIFEST: &str = include_str!("../../../plugins/asset-viewer-3d/manifest.json");

fn asset_studio_manifest() -> PluginManifest {
    serde_json::from_str(ASSET_STUDIO_MANIFEST).expect("plugins/asset-studio/manifest.json is a PluginManifest")
}

fn godot_ui_design_manifest() -> PluginManifest {
    serde_json::from_str(GODOT_UI_DESIGN_MANIFEST).expect("plugins/godot-ui-design/manifest.json is a PluginManifest")
}

fn desktop_pet_manifest() -> PluginManifest {
    serde_json::from_str(DESKTOP_PET_MANIFEST).expect("plugins/desktop-pet/manifest.json is a PluginManifest")
}

fn zero_theme_manifest() -> PluginManifest {
    serde_json::from_str(ZERO_THEME_MANIFEST).expect("plugins/zero-theme/manifest.json is a PluginManifest")
}

fn asset_viewer_manifest() -> PluginManifest {
    serde_json::from_str(ASSET_VIEWER_MANIFEST).expect("plugins/asset-viewer-3d/manifest.json is a PluginManifest")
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

    /// The settings `plugin_id`'s manifest declares, or the unknown-plugin error.
    fn settings_of(&self, plugin_id: &str) -> std::io::Result<Vec<PluginSettingField>> {
        bundled_manifests()
            .into_iter()
            .find(|manifest| manifest.id == plugin_id)
            .map(|manifest| manifest.settings.unwrap_or_default())
            .ok_or_else(|| std::io::Error::other(UnknownPlugin(plugin_id.to_string())))
    }

    /// One plugin's configured values (declared non-secret settings only) and the names of the
    /// secret settings that are set. A secret's value never leaves this function.
    pub fn read_config(&self, plugin_id: &str) -> std::io::Result<PluginConfigView> {
        let fields = self.settings_of(plugin_id)?;
        let stored = crate::paths::read_plugin_config(&self.state_dir, plugin_id);
        let secrets = crate::paths::read_plugin_secrets(&self.state_dir, plugin_id);
        let mut view = PluginConfigView::default();
        for field in fields {
            if field.kind == PluginSettingFieldKind::Secret {
                if secrets.get(&field.key).is_some_and(|value| !value.is_empty()) {
                    view.secrets_set.push(field.key);
                }
            } else if let Some(value) = stored.get(&field.key) {
                let text = match value {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                view.values.insert(field.key, text);
            }
        }
        Ok(view)
    }

    /// Write declared settings. Every key is checked against the manifest first -- an undeclared
    /// key, a secret sent as a value, or a `select` value outside its options is refused before
    /// anything is written -- so the files only ever hold what the GUI can show.
    pub fn write_config(
        &self,
        plugin_id: &str,
        values: &BTreeMap<String, String>,
        secrets: Option<&BTreeMap<String, Option<String>>>,
    ) -> std::io::Result<()> {
        let fields = self.settings_of(plugin_id)?;
        let invalid = |message: String| std::io::Error::new(std::io::ErrorKind::InvalidInput, message);
        for (key, value) in values {
            let Some(field) = fields.iter().find(|field| &field.key == key) else {
                return Err(invalid(format!("{plugin_id} declares no setting \"{key}\"")));
            };
            if field.kind == PluginSettingFieldKind::Secret {
                return Err(invalid(format!("\"{key}\" is a secret setting and is written as one")));
            }
            if field.kind == PluginSettingFieldKind::Select && !value.is_empty() {
                let allowed = field.options.as_deref().unwrap_or_default();
                if !allowed.iter().any(|option| &option.value == value) {
                    return Err(invalid(format!("\"{value}\" is not one of the choices for \"{key}\"")));
                }
            }
        }
        for key in secrets.into_iter().flat_map(BTreeMap::keys) {
            let Some(field) = fields.iter().find(|field| &field.key == key) else {
                return Err(invalid(format!("{plugin_id} declares no setting \"{key}\"")));
            };
            if field.kind != PluginSettingFieldKind::Secret {
                return Err(invalid(format!("\"{key}\" is not a secret setting")));
            }
        }
        crate::paths::write_plugin_config(&self.state_dir, plugin_id, values)?;
        if let Some(secrets) = secrets {
            crate::paths::write_plugin_secrets(&self.state_dir, plugin_id, secrets)?;
        }
        Ok(())
    }
}

/// What `machine.plugins.config.result` carries: see [`PluginsStore::read_config`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginConfigView {
    pub values: BTreeMap<String, String>,
    pub secrets_set: Vec<String>,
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
        ClientCommand::MachinePluginsConfigReadCmd(cmd) => Some(config_result(
            store,
            &cmd.machine_id,
            &cmd.plugin_id,
            cmd.request_id.clone(),
            now,
        )),
        ClientCommand::MachinePluginsConfigWriteCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can change a plugin's settings",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.write_config(&cmd.plugin_id, &cmd.values, cmd.secrets.as_ref()) {
                Ok(()) => Some(config_result(store, &cmd.machine_id, &cmd.plugin_id, cmd.request_id.clone(), now)),
                Err(err) if is_unknown_plugin(&err) || err.kind() == std::io::ErrorKind::InvalidInput => {
                    Some(error(&err.to_string(), cmd.request_id.clone(), now))
                }
                Err(err) => Some(error(
                    &format!("this plugin's settings could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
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

fn config_result(
    store: &PluginsStore,
    machine_id: &str,
    plugin_id: &str,
    request_id: Option<String>,
    now: &dyn Fn() -> String,
) -> DaemonEvent {
    match store.read_config(plugin_id) {
        Ok(view) => DaemonEvent::MachinePluginsConfigResult(MachinePluginsConfigResult {
            r#type: MachinePluginsConfigResult::TYPE.to_string(),
            machine_id: machine_id.to_string(),
            plugin_id: plugin_id.to_string(),
            request_id,
            values: view.values,
            secrets_set: view.secrets_set,
        }),
        Err(err) => error(&err.to_string(), request_id, now),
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

    fn config_read_cmd(plugin_id: &str) -> ClientCommand {
        ClientCommand::MachinePluginsConfigReadCmd(cadre_protocol::generated::MachinePluginsConfigReadCmd {
            r#type: cadre_protocol::generated::MachinePluginsConfigReadCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            plugin_id: plugin_id.to_string(),
            request_id: Some("r-c".to_string()),
        })
    }

    fn config_write_cmd(
        plugin_id: &str,
        values: &[(&str, &str)],
        secrets: Option<&[(&str, Option<&str>)]>,
    ) -> ClientCommand {
        ClientCommand::MachinePluginsConfigWriteCmd(cadre_protocol::generated::MachinePluginsConfigWriteCmd {
            r#type: cadre_protocol::generated::MachinePluginsConfigWriteCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            plugin_id: plugin_id.to_string(),
            request_id: Some("r-w".to_string()),
            values: values.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect(),
            secrets: secrets.map(|pairs| {
                pairs.iter().map(|(k, v)| ((*k).to_string(), v.map(str::to_string))).collect()
            }),
        })
    }

    fn config_of(event: DaemonEvent) -> cadre_protocol::generated::MachinePluginsConfigResult {
        match event {
            DaemonEvent::MachinePluginsConfigResult(result) => result,
            other => panic!("expected a config result, got {other:?}"),
        }
    }

    fn error_message(event: DaemonEvent) -> String {
        match event {
            DaemonEvent::SessionEvent(event) => event.event.data.expect("data")["message"].as_str().expect("message").to_string(),
            other => panic!("expected an error, got {other:?}"),
        }
    }

    #[test]
    fn config_write_then_read_reports_values_and_secret_names_but_never_the_secret() {
        let dir = temp_dir("config-round-trip");
        let store = PluginsStore::new(&dir);
        let written = config_of(
            answer(
                &store,
                true,
                &now,
                &config_write_cmd(
                    "asset-studio",
                    &[("provider", "openai-compatible"), ("baseUrl", "https://api.example/v1"), ("model", "gpt-image-1")],
                    Some(&[("apiKey", Some("sk-secret"))]),
                ),
            )
            .expect("answered"),
        );
        assert_eq!(written.values["provider"], "openai-compatible");
        assert_eq!(written.values["model"], "gpt-image-1");
        assert_eq!(written.secrets_set, vec!["apiKey".to_string()]);
        assert!(!serde_json::to_string(&written).expect("json").contains("sk-secret"));

        // A read (no permit needed) reports the same state; only the correlation id differs.
        let read = config_of(answer(&store, false, &now, &config_read_cmd("asset-studio")).expect("answered"));
        assert_eq!((read.values, read.secrets_set), (written.values.clone(), written.secrets_set.clone()));
        // On disk: the values file the service reads, and the secret apart from it.
        let values_file = std::fs::read_to_string(dir.join("asset-studio.json")).expect("values file");
        assert!(values_file.contains("gpt-image-1") && !values_file.contains("sk-secret"));
        assert_eq!(crate::paths::plugin_secret(&dir, "asset-studio", "apiKey").as_deref(), Some("sk-secret"));

        // Clearing: an empty value drops the key, a null secret drops the secret; unmentioned keys stay.
        let cleared = config_of(
            answer(&store, true, &now, &config_write_cmd("asset-studio", &[("model", "")], Some(&[("apiKey", None)])))
                .expect("answered"),
        );
        assert!(!cleared.values.contains_key("model"));
        assert_eq!(cleared.values["provider"], "openai-compatible");
        assert!(cleared.secrets_set.is_empty());
        assert_eq!(crate::paths::plugin_secret(&dir, "asset-studio", "apiKey"), None);
    }

    #[test]
    fn config_write_refuses_undeclared_keys_secrets_as_values_and_unknown_choices() {
        let store = PluginsStore::new(temp_dir("config-refusals"));
        let undeclared = error_message(
            answer(&store, true, &now, &config_write_cmd("asset-studio", &[("bogus", "x")], None)).expect("answered"),
        );
        assert!(undeclared.contains("bogus"), "{undeclared}");
        let leaked = error_message(
            answer(&store, true, &now, &config_write_cmd("asset-studio", &[("apiKey", "sk")], None)).expect("answered"),
        );
        assert!(leaked.contains("secret"), "{leaked}");
        let choice = error_message(
            answer(&store, true, &now, &config_write_cmd("asset-studio", &[("provider", "dall-e")], None)).expect("answered"),
        );
        assert!(choice.contains("dall-e"), "{choice}");
        let unknown = error_message(
            answer(&store, true, &now, &config_write_cmd("no-such-plugin", &[], None)).expect("answered"),
        );
        assert!(unknown.contains("no-such-plugin"), "{unknown}");
        assert!(!store.state_dir().join("asset-studio.json").exists());
    }

    #[test]
    fn config_write_without_permit_is_refused_and_nothing_is_stored() {
        let store = PluginsStore::new(temp_dir("config-no-permit"));
        let message = error_message(
            answer(&store, false, &now, &config_write_cmd("asset-studio", &[("model", "m")], None)).expect("answered"),
        );
        assert!(message.contains("owner"), "{message}");
        assert!(!store.state_dir().join("asset-studio.json").exists());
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

    /// Asset Viewer 3D is the fourth bundled plugin: one `editor`, no permissions, no service. The
    /// daemon's whole part in it is this roster entry, so this is where the manifest is proved to
    /// deserialise and to start disabled like every other plugin.
    #[test]
    fn the_asset_viewer_is_bundled_disabled_and_declares_one_editor() {
        let store = PluginsStore::new(temp_dir("asset-viewer-bundled"));
        let viewer = store
            .list()
            .into_iter()
            .find(|s| s.manifest.id == "asset-viewer-3d")
            .expect("asset-viewer-3d is bundled");
        assert!(!viewer.enabled);
        assert!(viewer.manifest.permissions.is_empty());
        assert_eq!(viewer.manifest.contributions.len(), 1);
        let cadre_protocol::generated::PluginContribution::PluginContributionEditor(editor) = &viewer.manifest.contributions[0] else {
            panic!("asset-viewer-3d contributes an editor");
        };
        assert_eq!(editor.id.as_str(), "asset-viewer-3d.editor");
        assert_eq!(editor.title.as_str(), "Asset Viewer 3D");
        assert_eq!(editor.entry.as_str(), "asset-viewer-3d.html");
        store.set_enabled("asset-viewer-3d", true).expect("enable the viewer");
        assert!(is_enabled(store.state_dir(), "asset-viewer-3d"));
    }

    /// The Zero theme is the third bundled plugin and the first `theme` contribution. Deserialising
    /// its manifest through the generated `PluginContributionTheme` is the daemon's whole part in it,
    /// and this is where that is proved: a manifest field the schema does not know, or a colour that
    /// is not a hex literal, fails here rather than in a client that never sees the roster.
    #[test]
    fn the_zero_theme_is_bundled_disabled_and_declares_one_theme_contribution() {
        let manifests = bundled_manifests();
        assert_eq!(manifests.len(), 5, "asset-studio, desktop-pet, zero-theme, godot-ui-design and asset-viewer-3d");
        let store = PluginsStore::new(temp_dir("zero-theme-bundled"));
        let zero = store
            .list()
            .into_iter()
            .find(|s| s.manifest.id == "zero-theme")
            .expect("zero-theme is bundled");
        assert!(!zero.enabled);
        assert!(zero.manifest.permissions.is_empty());
        assert_eq!(zero.manifest.contributions.len(), 1);
        use cadre_protocol::generated::PluginContribution;
        let PluginContribution::PluginContributionTheme(theme) = &zero.manifest.contributions[0] else {
            panic!("the Zero theme's one contribution is a theme");
        };
        assert_eq!(theme.id, "zero-theme.zero");
        assert_eq!(theme.light.bg, "#f0eee9");
        assert_eq!(theme.dark.bg, "#1a1a1a");
        assert_eq!(theme.radius, "12px");
        let surface = theme.surface.as_ref().expect("the Zero theme opts into pop surfaces");
        assert_eq!(surface.border_width.as_deref(), Some("2px"));
        assert_eq!(surface.pop_shadow.as_deref(), Some("4px"));
        assert_eq!(theme.fonts.as_ref().and_then(|f| f.body.as_deref()), Some("Space Grotesk"));
        store.set_enabled("zero-theme", true).expect("enable the theme");
        assert!(is_enabled(store.state_dir(), "zero-theme"));
    }

    /// Godot Design is the fourth bundled plugin and the second with a `service`: an editor tab whose
    /// calls the daemon routes to a supervised Node child (`crate::godot_ui_design`). Its two settings
    /// are what the Plugin Store renders and what the service is handed as `config`.
    #[test]
    fn godot_design_is_bundled_disabled_with_an_editor_a_service_and_two_settings() {
        let store = PluginsStore::new(temp_dir("godot-bundled"));
        let godot = store
            .list()
            .into_iter()
            .find(|s| s.manifest.id == "godot-ui-design")
            .expect("godot-ui-design is bundled");
        assert!(!godot.enabled);
        assert_eq!(godot.manifest.contributions.len(), 2);
        let keys: Vec<&str> = godot.manifest.settings.as_deref().unwrap_or_default().iter().map(|f| f.key.as_str()).collect();
        assert_eq!(keys, ["godotPath", "renderTimeoutMs"]);
        store
            .write_config("godot-ui-design", &[("godotPath".to_string(), "/opt/godot".to_string())].into_iter().collect(), None)
            .expect("a declared text setting is accepted");
        assert_eq!(
            crate::paths::read_plugin_config(store.state_dir(), "godot-ui-design")["godotPath"],
            serde_json::Value::String("/opt/godot".into())
        );
        store.set_enabled("godot-ui-design", true).expect("enable the plugin");
        assert!(is_enabled(store.state_dir(), "godot-ui-design"));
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
