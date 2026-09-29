//! Per-machine provider settings that are neither a credential nor a program choice — today one:
//! **Claude's live subagent progress summaries** (#1034).
//!
//! Stored in `config.json` under `providerSettings.<vendor>`, beside the executable choice and for
//! its reason: `providers.json` holds secrets only, and this is not one. Read per spawn, so a change
//! applies to the next session without a daemon restart.
//!
//! **Off unless the owner turns it on.** Each summary is a small forked model call per running
//! subagent about every 30 seconds, which is money the person did not otherwise spend. The spawn
//! bridge (`crate::adapters`) overwrites the spawn arg from this file on every Claude spawn — sets
//! it when on, removes it when off — so the machine owner's choice is the only one that counts,
//! whoever started the session.

use std::path::Path;

use cadre_protocol::generated::{ClientCommand, DaemonEvent, Vendor};
use serde_json::{json, Value};

use crate::providers::ProvidersStore;

const SECTION: &str = "providerSettings";
const PROGRESS_SUMMARIES: &str = "progressSummaries";

/// The spawn `args` key the Claude adapter reads (`cadre_adapter::claude`).
pub const PROGRESS_SUMMARIES_ARG: &str = "agentProgressSummaries";

/// Whether `vendor` supports the setting at all. A vendor that does not never carries it.
fn supports_progress_summaries(vendor: Vendor) -> bool {
    vendor == Vendor::Claude
}

/// Whether progress summaries are on for `vendor` on this machine. `false` for anything unreadable.
#[must_use]
pub fn progress_summaries(state_dir: &Path, vendor: Vendor) -> bool {
    if !supports_progress_summaries(vendor) {
        return false;
    }
    let raw = std::fs::read_to_string(crate::paths::config_path(state_dir)).unwrap_or_default();
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|doc| {
            doc.get(SECTION)?
                .get(cadre_protocol::binding::vendor_wire_name(vendor))?
                .get(PROGRESS_SUMMARIES)?
                .as_bool()
        })
        .unwrap_or(false)
}

/// The value `machine.providers.result` carries for `vendor`: `Some` only where it applies.
#[must_use]
pub fn describe(state_dir: &Path, vendor: Vendor) -> Option<bool> {
    supports_progress_summaries(vendor).then(|| progress_summaries(state_dir, vendor))
}

/// Store the setting. Off is stored by removing it, so `config.json` carries only what was turned on.
///
/// # Errors
///
/// `InvalidInput` for a vendor the setting does not apply to; otherwise whatever
/// [`crate::paths::patch_config`] reports.
pub fn write_progress_summaries(
    state_dir: &Path,
    vendor: Vendor,
    enabled: bool,
) -> std::io::Result<()> {
    let name = cadre_protocol::binding::vendor_wire_name(vendor);
    if !supports_progress_summaries(vendor) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("progress summaries are a Claude setting, not {name}'s"),
        ));
    }
    crate::paths::patch_config(state_dir, SECTION, move |section| {
        if enabled {
            let entry = section.entry(name).or_insert_with(|| json!({}));
            // A hand-edited entry that is not an object is refused, as `patch_config` refuses a
            // malformed section: reporting success for a write that changed nothing would leave
            // the switch off with no explanation.
            let Some(entry) = entry.as_object_mut() else {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "providerSettings.{name} in config.json is not an object; fix it by hand"
                    ),
                ));
            };
            entry.insert(PROGRESS_SUMMARIES.into(), Value::Bool(true));
        } else if let Some(entry) = section.get_mut(name).and_then(Value::as_object_mut) {
            entry.remove(PROGRESS_SUMMARIES);
            if entry.is_empty() {
                section.remove(name);
            }
        }
        Ok(())
    })?;
    Ok(())
}

/// `machine.providers.progressSummaries.write`, answered with the page's ordinary result. Owner
/// only, like every provider write.
pub fn answer(
    store: &ProvidersStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
    result: &dyn Fn(Option<String>) -> DaemonEvent,
) -> Option<DaemonEvent> {
    let ClientCommand::MachineProviderProgressSummariesWriteCmd(cmd) = command else {
        return None;
    };
    if !may_write {
        return Some(crate::models::refusal(
            "only the machine's owner can turn progress summaries on or off",
            cmd.request_id.clone(),
            now,
        ));
    }
    match write_progress_summaries(store.state_dir(), cmd.vendor, cmd.enabled) {
        Ok(()) => Some(result(cmd.request_id.clone())),
        Err(err) => Some(crate::models::refusal(
            &format!("the progress-summaries setting could not be saved: {err}"),
            cmd.request_id.clone(),
            now,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-provider-settings-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn off_by_default_on_when_written_and_off_again_leaves_nothing_behind() {
        let dir = temp_dir("roundtrip");
        assert!(!progress_summaries(&dir, Vendor::Claude));
        assert_eq!(describe(&dir, Vendor::Claude), Some(false));
        write_progress_summaries(&dir, Vendor::Claude, true).unwrap();
        assert!(progress_summaries(&dir, Vendor::Claude));
        write_progress_summaries(&dir, Vendor::Claude, false).unwrap();
        assert!(!progress_summaries(&dir, Vendor::Claude));
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).unwrap_or_default();
        assert!(!raw.contains(SECTION), "off is stored as nothing: {raw}");
    }

    #[test]
    fn a_vendor_it_does_not_apply_to_is_refused_and_never_described() {
        let dir = temp_dir("codex");
        assert!(write_progress_summaries(&dir, Vendor::Codex, true).is_err());
        assert_eq!(describe(&dir, Vendor::Codex), None);
        assert!(!progress_summaries(&dir, Vendor::Codex));
    }

    #[test]
    fn a_malformed_entry_is_refused_rather_than_ignored() {
        let dir = temp_dir("malformed");
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"providerSettings":{"claude":null}}"#,
        )
        .unwrap();
        assert!(write_progress_summaries(&dir, Vendor::Claude, true).is_err());
    }

    fn store(tag: &str) -> ProvidersStore {
        let dir = temp_dir(tag);
        ProvidersStore::with_home(dir.join("state"), dir.join("home"))
    }

    fn write_cmd(enabled: bool) -> ClientCommand {
        ClientCommand::MachineProviderProgressSummariesWriteCmd(
            cadre_protocol::generated::MachineProviderProgressSummariesWriteCmd {
                r#type: cadre_protocol::generated::MachineProviderProgressSummariesWriteCmd::TYPE
                    .to_string(),
                machine_id: "m-1".into(),
                vendor: Vendor::Claude,
                enabled,
                request_id: Some("r-1".into()),
            },
        )
    }

    #[test]
    fn only_the_owner_may_turn_it_on() {
        let store = store("roles");
        std::fs::create_dir_all(store.state_dir()).unwrap();
        let now = || "2026-09-28T00:00:00Z".to_string();
        let answered = |_: Option<String>| crate::models::refusal("RESULT", None, &now);
        let refused = answer(&store, false, &now, &write_cmd(true), &answered).expect("answered");
        assert!(format!("{refused:?}").contains("owner"), "{refused:?}");
        assert!(!progress_summaries(store.state_dir(), Vendor::Claude));
        answer(&store, true, &now, &write_cmd(true), &answered).expect("answered");
        assert!(progress_summaries(store.state_dir(), Vendor::Claude));
    }

    #[test]
    fn other_sections_of_the_config_survive_a_write() {
        let dir = temp_dir("keep");
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"models":{"default":{"claude":"opus"}}}"#,
        )
        .unwrap();
        write_progress_summaries(&dir, Vendor::Claude, true).unwrap();
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).unwrap();
        assert!(raw.contains("\"opus\""), "{raw}");
    }
}
