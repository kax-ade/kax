use kax_protocol::generated::{
    ClientCommand, MachinePluginsConfigReadCmd, MachinePluginsConfigWriteCmd,
};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    ReadConfig {
        plugin_id: String,
    },
    WriteConfig {
        plugin_id: String,
        values: BTreeMap<String, String>,
        secrets: Option<BTreeMap<String, Option<String>>>,
    },
}

impl Action {
    pub(super) fn command(
        self,
        machine_id: String,
        request_id: String,
    ) -> Result<ClientCommand, String> {
        let request_id = Some(request_id);
        match self {
            Self::ReadConfig { plugin_id } => Ok(ClientCommand::MachinePluginsConfigReadCmd(
                MachinePluginsConfigReadCmd {
                    machine_id,
                    plugin_id,
                    request_id,
                    r#type: MachinePluginsConfigReadCmd::TYPE.into(),
                },
            )),
            Self::WriteConfig {
                plugin_id,
                values,
                secrets,
            } => {
                if values.values().any(|v| v.encode_utf16().count() > 2000)
                    || secrets
                        .iter()
                        .flat_map(|s| s.values().flatten())
                        .any(|v| v.encode_utf16().count() > 4000)
                {
                    return Err("Plugin setting is too long.".into());
                }
                Ok(ClientCommand::MachinePluginsConfigWriteCmd(
                    MachinePluginsConfigWriteCmd {
                        machine_id,
                        plugin_id,
                        request_id,
                        values,
                        secrets,
                        r#type: MachinePluginsConfigWriteCmd::TYPE.into(),
                    },
                ))
            }
        }
    }
}

#[test]
fn config_routes_and_explicit_secret_clear_survive_serialization() {
    let (id, cmd) = super::command(
        "desk".into(),
        r#"{"action":"readConfig","pluginId":"demo.play"}"#,
        true,
    )
    .unwrap();
    let read = serde_json::to_value(cmd).unwrap();
    assert_eq!(read["type"], "machine.plugins.config.read");
    assert_eq!(read["requestId"], id);
    let (_,cmd)=super::command("worker".into(),r#"{"action":"writeConfig","pluginId":"demo.play","values":{"provider":"retired"},"secrets":{"token":null}}"#,false).unwrap();
    let write = serde_json::to_value(cmd).unwrap();
    assert_eq!(write["type"], "machine.plugins.config.write");
    assert_eq!(write["machineId"], "worker");
    assert_eq!(write["secrets"], serde_json::json!({"token":null}));
}
