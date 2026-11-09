//! Which agent providers this machine's plugins have turned off (spec 2026-10-15 "Built-in provider
//! plugins").
//!
//! Claude, Codex and Gemini are plugin packages (`cadre.claude`, …), and a provider runs here only
//! while an **enabled, unblocked** package provides it. This module holds that answer where the
//! adapter registry can read it cheaply: [`crate::plugins::PluginsShared`] recomputes it whenever
//! plugin state settles (an enable, a disable, an install) and every
//! [`crate::adapters::BridgedAdapter`] consults it in two places:
//!
//! - `probe()` reports a turned-off vendor **unavailable**, with the sentence below as its reason.
//!   That removes it from `capabilities` and puts it in `unavailable`, which every spawn picker
//!   already honours, so no client needed a new rule to grey it out.
//! - `start()` refuses with the same sentence, which covers a spawn from any surface and the resume
//!   of a dormant chat. The manager also refuses writes to existing conversations and stops their
//!   agents while retaining CADRE history. Discovery and tailers pause until the plugin is enabled.
//!
//! A gate nobody has computed yet turns nothing off, so a registry built without plugins -- every
//! test, every host but the daemon's -- behaves exactly as before.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;

use cadre_protocol::generated::{PluginContribution, Vendor};

use crate::plugins::packages::Roster;

/// The vendors turned off on this machine, each with the sentence a refusal says.
#[derive(Debug)]
pub struct ProviderGate {
    /// `None` until the first answer: nothing is turned off, and a caller can tell "never computed"
    /// from "computed, everything on" (`has_answer`).
    off: RwLock<Option<Vec<(Vendor, String)>>>,
    changes: tokio::sync::watch::Sender<u64>,
}

impl Default for ProviderGate {
    fn default() -> Self {
        Self {
            off: RwLock::new(None),
            changes: tokio::sync::watch::channel(0).0,
        }
    }
}

impl ProviderGate {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Why `vendor` cannot start a session here, or `None` when it may.
    #[must_use]
    pub fn turned_off(&self, vendor: Vendor) -> Option<String> {
        let off = self
            .off
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        reason_for(off.as_deref().unwrap_or_default(), vendor).map(str::to_owned)
    }

    /// Whether an answer has ever been set -- what a refresh that cannot read the plugin state asks
    /// before deciding to keep the last one rather than guess.
    #[must_use]
    pub fn has_answer(&self) -> bool {
        self.off
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    /// Replace the answer with one computed from the current plugin state.
    pub fn set(&self, off: Vec<(Vendor, String)>) {
        let mut current = self
            .off
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if current.as_ref() == Some(&off) {
            return;
        }
        *current = Some(off);
        self.changes.send_modify(|revision| *revision += 1);
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changes.subscribe()
    }
}

/// `vendor`'s sentence in a [`compute`] answer. A list rather than a map because `Vendor` is not
/// `Ord`, and there are three of them.
#[must_use]
pub fn reason_for(off: &[(Vendor, String)], vendor: Vendor) -> Option<&str> {
    off.iter()
        .find(|(turned_off, _)| *turned_off == vendor)
        .map(|(_, reason)| reason.as_str())
}

/// Every built-in vendor no enabled, unblocked package provides, with why.
///
/// `blocked` is [`crate::plugins::extensions::blocked_reasons`] over the same roster and `enabled`.
/// Three cases, told apart because a person fixes each differently: the package is off (turn it
/// on), it is on but blocked (the reasons say what it waits for), or no package loaded at all
/// (Plugins lists why under Broken).
#[must_use]
pub fn compute(
    roster: &Roster,
    enabled: &BTreeSet<String>,
    blocked: &BTreeMap<String, Vec<String>>,
) -> Vec<(Vendor, String)> {
    let mut off = Vec::new();
    for vendor in cadre_protocol::binding::VENDORS {
        let provider_id = cadre_protocol::binding::vendor_wire_name(vendor);
        let label = cadre_protocol::providers::descriptor(vendor).label;
        let providers: Vec<&str> = roster
            .packages
            .values()
            .filter(|package| {
                package.manifest.contributions.iter().any(|contribution| {
                    matches!(
                        contribution,
                        PluginContribution::PluginContributionAgentProvider(c)
                            if c.provider.provider_id == provider_id
                    )
                })
            })
            .map(|package| package.manifest.id.as_str())
            .collect();
        if providers
            .iter()
            .any(|id| enabled.contains(*id) && !blocked.contains_key(*id))
        {
            continue;
        }
        let reason = if let Some(reasons) = providers.iter().find_map(|id| blocked.get(*id)) {
            format!("{label} cannot run here: {}", reasons.join(" "))
        } else if providers.is_empty() {
            format!(
                "{label}'s plugin did not load on this machine, so {label} chats cannot start \
                 here. Plugins lists why under Broken."
            )
        } else {
            format!(
                "{label} is turned off in this machine's Plugins. Turn the {label} plugin on to \
                 start {label} chats here."
            )
        };
        off.push((vendor, reason));
    }
    off
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::packages::LoadedPackage;
    use cadre_protocol::generated::PluginManifest;

    fn roster_of(ids: &[&str]) -> Roster {
        let mut roster = Roster::default();
        for (id, bytes) in crate::plugins::builtin_providers::MANIFESTS {
            if ids.contains(&id) {
                let manifest: PluginManifest = serde_json::from_str(bytes).expect("manifest");
                roster.packages.insert(
                    id.to_string(),
                    LoadedPackage::for_tests(manifest, std::path::PathBuf::from(id)),
                );
            }
        }
        roster
    }

    fn enabled(ids: &[&str]) -> BTreeSet<String> {
        ids.iter().map(|id| (*id).to_string()).collect()
    }

    #[tokio::test]
    async fn a_mirror_opening_during_disablement_stays_deferred() {
        use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
        use cadre_daemon::{AdapterRegistry, AgentAdapter, Deps, ReplyContext, SessionManager};
        use cadre_protocol::generated::{ClientCommand, SessionStatus};
        use std::sync::Arc;
        let gate = Arc::new(ProviderGate::new());
        let adapter = FakeAdapter::new(FakeAdapterOptions {
            keep_open: true,
            ..Default::default()
        });
        let mut deps = Deps::new(Arc::new(AdapterRegistry::new()));
        let read = gate.clone();
        deps.provider_refusal = Some(Arc::new(move |vendor| read.turned_off(vendor)));
        let manager = SessionManager::new(deps);
        manager.register_deferred_mirror(
            "opening",
            "local",
            Vendor::Claude,
            "/repo",
            Arc::new(move |_| {
                let gate = gate.clone();
                let adapter = adapter.clone();
                Box::pin(async move {
                    let started = adapter.start(Default::default()).await?;
                    gate.set(vec![(Vendor::Claude, "off".into())]);
                    Ok(started)
                })
            }),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Ended,
        );
        manager
            .handle(
                serde_json::from_value::<ClientCommand>(serde_json::json!({
                    "type": "session.attach", "sessionId": "opening", "fromSeq": 0
                }))
                .unwrap(),
                &ReplyContext::direct(),
            )
            .await;
        assert!(
            manager.is_deferred_mirror("opening"),
            "an in-flight factory restarted a disabled mirror"
        );
        manager.stop_all().await;
    }

    #[tokio::test]
    async fn disabled_providers_stop_existing_work_and_keep_cadre_history_readable() {
        use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
        use cadre_daemon::{AdapterRegistry, Deps, ReplyContext, SessionManager};
        use cadre_protocol::generated::{ClientCommand, SessionState};
        use std::sync::{Arc, Mutex};
        for vendor in cadre_protocol::binding::VENDORS {
            let gate = Arc::new(ProviderGate::new());
            let adapter = FakeAdapter::new(FakeAdapterOptions {
                id: "fake".into(),
                vendor: Some(vendor),
                vendor_session_id: Some("native-session".into()),
                keep_open: true,
                ..Default::default()
            });
            let mut registry = AdapterRegistry::new();
            registry.register(adapter.clone());
            let mut deps = Deps::new(Arc::new(registry));
            let read = gate.clone();
            deps.provider_refusal = Some(Arc::new(move |vendor| read.turned_off(vendor)));
            let manager = SessionManager::new(deps);
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = seen.clone();
            let ctx = ReplyContext {
                reply: Arc::new(move |event| sink.lock().unwrap().push(event)),
                ..ReplyContext::direct()
            };
            let command = |value| serde_json::from_value::<ClientCommand>(value).expect("command");
            manager.handle(command(serde_json::json!({"type":"session.spawn", "machineId":"m1", "vendor":vendor, "cwd":"/repo", "args":{"adapterId":"fake"}})), &ctx).await;
            let id = manager.list_sessions().pop().expect("spawned");
            manager.handle(command(serde_json::json!({"type":"session.input", "sessionId":id, "text":"saved history", "clientMsgId":"first", "userId":"u1"})), &ctx).await;
            gate.set(vec![(vendor, "provider plugin is off".into())]);
            manager.settle_provider_plugins().await;
            assert_eq!(
                manager.state_of(&id),
                SessionState::Dead,
                "{vendor:?} still executes"
            );
            assert_eq!(manager.list_sessions(), vec![id.clone()]);
            seen.lock().unwrap().clear();
            manager
                .handle(
                    command(
                        serde_json::json!({"type":"session.attach", "sessionId":id, "fromSeq":0}),
                    ),
                    &ctx,
                )
                .await;
            assert!(serde_json::to_string(&*seen.lock().unwrap())
                .unwrap()
                .contains("saved history"));
            manager.handle(command(serde_json::json!({"type":"session.input", "sessionId":id, "text":"must not run", "clientMsgId":"off", "userId":"u1"})), &ctx).await;
            assert_eq!(
                adapter.starts().len(),
                1,
                "disabled input resumed the provider"
            );
            assert!(serde_json::to_string(&*seen.lock().unwrap())
                .unwrap()
                .contains("provider plugin is off"));
            gate.set(vec![]);
            manager.handle(command(serde_json::json!({"type":"session.input", "sessionId":id, "text":"enabled again", "clientMsgId":"on", "userId":"u1"})), &ctx).await;
            assert_eq!(
                adapter.starts().len(),
                2,
                "{vendor:?}: {}",
                serde_json::to_string(&*seen.lock().unwrap()).unwrap()
            );
            manager.stop_all().await;
        }
    }

    #[test]
    fn a_provider_runs_only_while_an_enabled_package_provides_it() {
        let all = ["cadre.claude", "cadre.codex", "cadre.gemini"];
        assert!(compute(&roster_of(&all), &enabled(&all), &BTreeMap::new()).is_empty());

        let off = compute(
            &roster_of(&all),
            &enabled(&["cadre.codex", "cadre.gemini"]),
            &BTreeMap::new(),
        );
        assert_eq!(
            reason_for(&off, Vendor::Claude),
            Some(
                "Claude is turned off in this machine's Plugins. Turn the Claude plugin on to \
                 start Claude chats here."
            )
        );
        assert_eq!(off.len(), 1, "only Claude is off: {off:?}");
    }

    #[test]
    fn a_blocked_or_missing_package_says_so() {
        let blocked =
            BTreeMap::from([("cadre.codex".to_string(), vec!["It needs X.".to_string()])]);
        let off = compute(
            &roster_of(&["cadre.codex"]),
            &enabled(&["cadre.codex"]),
            &blocked,
        );
        assert_eq!(
            reason_for(&off, Vendor::Codex),
            Some("Codex cannot run here: It needs X.")
        );
        assert!(
            reason_for(&off, Vendor::Claude).is_some_and(|reason| reason.contains("did not load"))
        );
    }

    /// The whole path, as the daemon composes it: a `machine.plugins.setEnabled` turning the Claude
    /// plugin off makes the gated Claude adapter unavailable with the sentence and refuses a start;
    /// turning it back on lifts the gate. Nothing restarts in between. (Whether a start then
    /// succeeds is a question about a real `claude`, which no unit test has.)
    #[tokio::test]
    async fn turning_the_plugin_off_turns_the_adapter_off() {
        use cadre_protocol::generated::{ClientCommand, MachinePluginsSetEnabledCmd};
        use std::sync::Arc;

        let state = tempfile::tempdir().expect("tempdir");
        let registry = Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        let gate = Arc::new(ProviderGate::new());
        let shared = crate::plugins::PluginsShared::with_roots(
            crate::plugins::packages::PackageRoots::discover_for_tests(state.path()),
            manager,
        )
        .with_provider_gate(Arc::clone(&gate));
        // The adapter a spawn naming no driver resolves to, out of the registry the daemon builds --
        // so the gate's attachment in `create_adapter_registry_with` is what is under test, not a
        // `.with_gate` fitted here by hand.
        let claude = crate::adapters::create_adapter_registry_with(
            None,
            None,
            Some(Arc::clone(&gate)),
            None,
            None,
        )
        .resolve(Vendor::Claude, None)
        .expect("a Claude driver");
        assert_eq!(gate.turned_off(Vendor::Claude), None, "on by default");

        let set = |enabled: bool| {
            ClientCommand::MachinePluginsSetEnabledCmd(MachinePluginsSetEnabledCmd {
                skill: None,
                r#type: "machine.plugins.setEnabled".to_string(),
                machine_id: "m-1".to_string(),
                plugin_id: "cadre.claude".to_string(),
                enabled,
                answering: None,
                request_id: Some("r".to_string()),
            })
        };
        let now = || "2026-10-15T00:00:00Z".to_string();
        shared
            .answer_roster(true, &now, &set(false))
            .expect("answered");
        let reason = gate.turned_off(Vendor::Claude).expect("Claude is off");
        assert!(reason.starts_with("Claude is turned off"), "{reason}");
        assert_eq!(gate.turned_off(Vendor::Codex), None, "only Claude");
        assert!(matches!(
            claude.probe(),
            Some(cadre_daemon::AdapterAvailability::Unavailable(ref why)) if *why == reason
        ));
        let refused = claude
            .start(cadre_daemon::SpawnOptions::default())
            .await
            .err()
            .expect("a start is refused");
        assert_eq!(refused.to_string(), reason);

        shared
            .answer_roster(true, &now, &set(true))
            .expect("answered");
        assert_eq!(gate.turned_off(Vendor::Claude), None, "on again");
        assert!(!matches!(
            claude.probe(),
            Some(cadre_daemon::AdapterAvailability::Unavailable(ref why)) if why.contains("turned off")
        ));
    }

    fn shared_over(
        state: &std::path::Path,
        gate: &std::sync::Arc<ProviderGate>,
    ) -> crate::plugins::PluginsShared {
        let registry = std::sync::Arc::new(crate::adapters::create_adapter_registry());
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
        crate::plugins::PluginsShared::with_roots(
            crate::plugins::packages::PackageRoots::discover_for_tests(state),
            manager,
        )
        .with_provider_gate(std::sync::Arc::clone(gate))
    }

    /// A `plugins.json` the migration cannot write -- here an invalid one, which every write refuses
    /// -- leaves the providers missing from the enabled set. On a daemon's first read the gate opens
    /// anyway, because nobody turned them off: it *computed* that answer, rather than never having
    /// been asked, which is why `has_answer` is checked too.
    #[test]
    fn a_migration_that_could_not_land_leaves_every_provider_on() {
        let state = tempfile::tempdir().expect("tempdir");
        std::fs::write(state.path().join("plugins.json"), "{ not json").expect("corrupt");
        let gate = std::sync::Arc::new(ProviderGate::new());
        let _shared = shared_over(state.path(), &gate);
        assert_eq!(crate::paths::provider_split_recorded(state.path()), None);
        assert!(gate.has_answer(), "the gate was computed, not left unasked");
        for vendor in cadre_protocol::binding::VENDORS {
            assert_eq!(gate.turned_off(vendor), None, "{vendor:?}");
        }
    }

    /// The other direction: a provider somebody turned off stays off when `plugins.json` later
    /// becomes unreadable. What was decided is unknown then, so the gate keeps its last answer.
    #[test]
    fn an_unreadable_plugins_json_keeps_a_provider_that_was_turned_off_off() {
        use cadre_protocol::generated::{ClientCommand, MachinePluginsSetEnabledCmd};
        let state = tempfile::tempdir().expect("tempdir");
        let gate = std::sync::Arc::new(ProviderGate::new());
        let shared = shared_over(state.path(), &gate);
        shared
            .answer_roster(
                true,
                &|| "2026-10-15T00:00:00Z".to_string(),
                &ClientCommand::MachinePluginsSetEnabledCmd(MachinePluginsSetEnabledCmd {
                    skill: None,
                    r#type: "machine.plugins.setEnabled".to_string(),
                    machine_id: "m-1".to_string(),
                    plugin_id: "cadre.claude".to_string(),
                    enabled: false,
                    answering: None,
                    request_id: Some("r".to_string()),
                }),
            )
            .expect("answered");
        assert!(gate.turned_off(Vendor::Claude).is_some());
        std::fs::write(state.path().join("plugins.json"), "{ not json").expect("corrupt");
        shared.settle_services();
        assert!(
            gate.turned_off(Vendor::Claude).is_some(),
            "Claude stays off"
        );
        assert_eq!(gate.turned_off(Vendor::Codex), None, "Codex stays on");
    }

    #[test]
    fn an_uncomputed_gate_turns_nothing_off() {
        let gate = ProviderGate::new();
        assert!(!gate.has_answer());
        assert_eq!(gate.turned_off(Vendor::Claude), None);
        gate.set(vec![(Vendor::Claude, "off".to_string())]);
        assert_eq!(gate.turned_off(Vendor::Claude).as_deref(), Some("off"));
        assert_eq!(gate.turned_off(Vendor::Codex), None);
    }
}
