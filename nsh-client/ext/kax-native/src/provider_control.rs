use kax_protocol::generated::{
    ClientCommand, MachineCodexDaemonRestartCmd, MachineProviderAccountsCreateCmd,
    MachineProviderAccountsQuotaCmd, MachineProviderAccountsReadCmd,
    MachineProviderAccountsRetireCmd, MachineProviderAccountsSelectCmd, Vendor,
};

pub fn command(
    machine_id: String,
    action: &str,
    vendor: &str,
    value: Option<String>,
) -> Result<(String, ClientCommand), String> {
    if machine_id.trim().is_empty() {
        return Err("Missing provider machine.".into());
    }
    let vendor = match vendor {
        "claude" => Vendor::Claude,
        "codex" => Vendor::Codex,
        _ => return Err("Unsupported provider.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = id.clone();
    let account = |value: String| {
        if uuid::Uuid::parse_str(&value).is_ok_and(|parsed| parsed.to_string() == value) {
            Ok(value)
        } else {
            Err("Invalid provider account.")
        }
    };
    let cmd = match (action, value) {
        ("read", None) => {
            ClientCommand::MachineProviderAccountsReadCmd(MachineProviderAccountsReadCmd {
                r#type: MachineProviderAccountsReadCmd::TYPE.into(),
                machine_id,
                request_id,
            })
        }
        ("create", Some(name))
            if !name.trim().is_empty() && name.trim().encode_utf16().count() <= 64 =>
        {
            ClientCommand::MachineProviderAccountsCreateCmd(MachineProviderAccountsCreateCmd {
                r#type: MachineProviderAccountsCreateCmd::TYPE.into(),
                machine_id,
                request_id,
                vendor,
                name: name.trim().into(),
            })
        }
        ("select", value) => {
            ClientCommand::MachineProviderAccountsSelectCmd(MachineProviderAccountsSelectCmd {
                r#type: MachineProviderAccountsSelectCmd::TYPE.into(),
                machine_id,
                request_id,
                vendor,
                account_id: value.map(account).transpose()?,
            })
        }
        ("retire", Some(value)) => {
            ClientCommand::MachineProviderAccountsRetireCmd(MachineProviderAccountsRetireCmd {
                r#type: MachineProviderAccountsRetireCmd::TYPE.into(),
                machine_id,
                request_id,
                vendor,
                account_id: account(value)?,
            })
        }
        ("quota", Some(value)) => {
            ClientCommand::MachineProviderAccountsQuotaCmd(MachineProviderAccountsQuotaCmd {
                r#type: MachineProviderAccountsQuotaCmd::TYPE.into(),
                machine_id,
                request_id,
                vendor,
                account_id: account(value)?,
            })
        }
        ("restart", None) if vendor == Vendor::Codex => {
            ClientCommand::MachineCodexDaemonRestartCmd(MachineCodexDaemonRestartCmd {
                r#type: MachineCodexDaemonRestartCmd::TYPE.into(),
                machine_id,
                request_id,
            })
        }
        _ => return Err("Invalid provider request.".into()),
    };
    Ok((id, cmd))
}

pub fn cli(
    machine_id: String,
    vendor: &str,
    confirmed: Option<String>,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{
        MachineProviderCliPlan, MachineProviderCliPlanCmd, MachineProviderCliUpdateCmd,
    };
    if machine_id.trim().is_empty() {
        return Err("Missing provider machine.".into());
    }
    let vendor = match vendor {
        "claude" => Vendor::Claude,
        "codex" => Vendor::Codex,
        _ => return Err("Unsupported provider updater.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = id.clone();
    let cmd = if let Some(raw) = confirmed {
        let plan: MachineProviderCliPlan =
            serde_json::from_str(&raw).map_err(|_| "Invalid update plan.")?;
        if plan.machine_id != machine_id
            || plan.vendor != vendor
            || plan.r#type != MachineProviderCliPlan::TYPE
            || plan.command.is_empty()
        {
            return Err("Update plan does not match the selected machine and provider.".into());
        }
        ClientCommand::MachineProviderCliUpdateCmd(MachineProviderCliUpdateCmd {
            r#type: MachineProviderCliUpdateCmd::TYPE.into(),
            request_id,
            machine_id,
            vendor,
            command: plan.command,
            processes: plan.processes,
            session_ids: plan.session_ids,
        })
    } else {
        ClientCommand::MachineProviderCliPlanCmd(MachineProviderCliPlanCmd {
            r#type: MachineProviderCliPlanCmd::TYPE.into(),
            request_id,
            machine_id,
            vendor,
        })
    };
    Ok((id, cmd))
}

#[test]
fn update_plan_is_scoped_to_its_provider_and_machine() {
    let plan=serde_json::json!({"type":"machine.providerCli.planned","requestId":"old","machineId":"desk","vendor":"codex",
        "sessions":1,"sessionIds":["chat"],"command":["codex","update"],"processes":[{"pid":17,"executable":"codex","startToken":"token"}]}).to_string();
    assert!(cli("other".into(), "codex", Some(plan.clone())).is_err());
    assert!(cli("desk".into(), "claude", Some(plan.clone())).is_err());
    let (id, cmd) = cli("desk".into(), "codex", Some(plan)).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["processes"][0]["startToken"], "token");
    assert_eq!(frame["sessionIds"][0], "chat");
    assert_eq!(frame["requestId"], id);
    assert_ne!(id, "old");
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum AuthAction {
    Probe,
    Discover {
        profile_id: String,
    },
    Summaries {
        enabled: bool,
    },
    Write {
        mode: kax_protocol::generated::ProviderAuthMode,
        active_profile_id: Option<String>,
        profiles: Vec<kax_protocol::generated::ProviderProfileInput>,
        expected_version: Option<String>,
    },
}

pub fn auth(
    machine_id: String,
    vendor: &str,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{
        MachineProviderModelsDiscoverCmd, MachineProviderProgressSummariesWriteCmd,
        MachineProvidersProbeCmd, MachineProvidersWriteCmd,
    };
    if machine_id.trim().is_empty() {
        return Err("Missing provider machine.".into());
    }
    let vendor = match vendor {
        "claude" => Vendor::Claude,
        "codex" => Vendor::Codex,
        "gemini" => Vendor::Gemini,
        _ => return Err("Unknown provider.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = Some(id.clone());
    // Deserialization errors may contain the submitted credential.
    let action: AuthAction =
        serde_json::from_str(&raw).map_err(|_| "Invalid authentication request.")?;
    let cmd = match action {
        AuthAction::Probe => ClientCommand::MachineProvidersProbeCmd(MachineProvidersProbeCmd {
            r#type: MachineProvidersProbeCmd::TYPE.into(),
            machine_id,
            request_id,
            vendors: Some(vec![vendor]),
            force: Some(true),
        }),
        AuthAction::Discover { profile_id } if !profile_id.trim().is_empty() => {
            ClientCommand::MachineProviderModelsDiscoverCmd(MachineProviderModelsDiscoverCmd {
                r#type: MachineProviderModelsDiscoverCmd::TYPE.into(),
                machine_id,
                request_id,
                vendor,
                profile_id,
            })
        }
        AuthAction::Summaries { enabled } if vendor == Vendor::Claude => {
            ClientCommand::MachineProviderProgressSummariesWriteCmd(
                MachineProviderProgressSummariesWriteCmd {
                    r#type: MachineProviderProgressSummariesWriteCmd::TYPE.into(),
                    machine_id,
                    request_id,
                    vendor,
                    enabled,
                },
            )
        }
        AuthAction::Write {
            mode,
            active_profile_id,
            profiles,
            expected_version,
        } => ClientCommand::MachineProvidersWriteCmd(MachineProvidersWriteCmd {
            r#type: MachineProvidersWriteCmd::TYPE.into(),
            machine_id,
            request_id,
            vendor,
            mode,
            profiles,
            active_profile_id,
            expected_version,
        }),
        _ => return Err("Unsupported provider action.".into()),
    };
    Ok((id, cmd))
}

#[test]
fn auth_probe_is_forced_and_scoped_and_profile_edits_do_not_clear_secrets() {
    let (_, cmd) = auth("desk".into(), "codex", r#"{"action":"probe"}"#.into()).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["vendors"], serde_json::json!(["codex"]));
    assert_eq!(frame["force"], true);
    let input = serde_json::json!({"action":"write","mode":"profile","activeProfileId":"work","expectedVersion":"v1",
        "profiles":[{"id":"work","name":"Work"},{"id":"new","name":"New","token":"dummy"}]});
    let (_, cmd) = auth("desk".into(), "claude", input.to_string()).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert!(frame["profiles"][0].get("token").is_none());
    assert_eq!(frame["profiles"][1]["token"], "dummy");
    assert_eq!(frame["expectedVersion"], "v1");
    assert_eq!(frame["activeProfileId"], "work");
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelEdit {
    models: Vec<kax_protocol::generated::CustomModelInput>,
    default_model: Option<String>,
    expected_version: Option<String>,
}

pub fn models(
    machine_id: String,
    vendor: &str,
    edit: Option<String>,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{MachineModelsRefreshCmd, MachineModelsWriteCmd};
    if machine_id.trim().is_empty() {
        return Err("Missing provider machine.".into());
    }
    let vendor = match vendor {
        "claude" => Vendor::Claude,
        "codex" => Vendor::Codex,
        "gemini" => Vendor::Gemini,
        _ => return Err("Unknown provider.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = Some(id.clone());
    let cmd = if let Some(raw) = edit {
        let edit: ModelEdit = serde_json::from_str(&raw).map_err(|_| "Invalid model list.")?;
        let ids = edit.models.iter().map(|row| row.id.clone()).collect();
        ClientCommand::MachineModelsWriteCmd(MachineModelsWriteCmd {
            r#type: MachineModelsWriteCmd::TYPE.into(),
            machine_id,
            request_id,
            vendor,
            ids,
            models: Some(edit.models),
            expected_version: edit.expected_version,
            default_model: edit.default_model,
        })
    } else {
        ClientCommand::MachineModelsRefreshCmd(MachineModelsRefreshCmd {
            r#type: MachineModelsRefreshCmd::TYPE.into(),
            machine_id,
            request_id,
            vendor: Some(vendor),
        })
    };
    Ok((id, cmd))
}

#[test]
fn model_edits_keep_labels_and_distinguish_clearing_from_preserving_a_default() {
    let write = |raw: &str| {
        serde_json::to_value(models("desk".into(), "claude", Some(raw.into())).unwrap().1).unwrap()
    };
    let keep = write(r#"{"models":[{"id":"a","name":"Alpha"}],"expectedVersion":"v"}"#);
    assert_eq!(keep["ids"][0], "a");
    assert_eq!(keep["models"][0]["name"], "Alpha");
    assert_eq!(keep["expectedVersion"], "v");
    assert!(keep.get("defaultModel").is_none());
    assert_eq!(
        write(r#"{"models":[],"defaultModel":""}"#)["defaultModel"],
        ""
    );
}

pub fn executable(
    machine_id: String,
    vendor: &str,
    method: &str,
    path: Option<String>,
    expected_version: Option<String>,
) -> Result<(String, ClientCommand), String> {
    use kax_protocol::generated::{MachineProviderExecutableWriteCmd, ProviderExecutableMethod};
    if machine_id.trim().is_empty() {
        return Err("Missing provider machine.".into());
    }
    let path = path.map(|value| value.trim().to_owned());
    let vendor = match vendor {
        "claude" => Vendor::Claude,
        "codex" => Vendor::Codex,
        "gemini" => Vendor::Gemini,
        _ => return Err("Unknown provider.".into()),
    };
    let method = match (method, path.as_deref()) {
        ("path", Some(value)) if !value.trim().is_empty() => ProviderExecutableMethod::Path,
        ("auto", None) => ProviderExecutableMethod::Auto,
        ("env", None) => ProviderExecutableMethod::Env,
        _ => return Err("Invalid executable choice.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::MachineProviderExecutableWriteCmd(MachineProviderExecutableWriteCmd {
            r#type: MachineProviderExecutableWriteCmd::TYPE.into(),
            request_id: Some(id),
            machine_id,
            vendor,
            method,
            path,
            expected_version,
        }),
    ))
}

#[test]
fn ambient_selection_omits_account_and_restart_only_targets_codex() {
    let call = |action, vendor, value| command("desk".into(), action, vendor, value);
    let (id, cmd) = call("select", "claude", None).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["machineId"], "desk");
    assert_eq!(frame["requestId"], id);
    assert!(frame.get("accountId").is_none());
    assert!(call("retire", "claude", None).is_err());
    assert!(call("quota", "claude", Some("wrong".into())).is_err());
    assert!(call("create", "claude", Some("  ".into())).is_err());
    assert!(call("restart", "claude", None).is_err());
    let (_, cmd) = call("restart", "codex", None).unwrap();
    assert_eq!(
        serde_json::to_value(cmd).unwrap()["type"],
        "machine.codexDaemon.restart"
    );
}
