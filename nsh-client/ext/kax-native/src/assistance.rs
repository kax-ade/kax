use kax_protocol::generated::{
    ClientCommand, MachinePromptEnhancementReadCmd, MachinePromptEnhancementWriteCmd,
    PromptEnhanceCancelCmd, PromptEnhanceCmd, PromptEnhanceCmdPurpose, PromptEnhancementSettings,
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Action {
    machine_id: String,
    draft: Option<String>,
    context: Option<String>,
    purpose: Option<PromptEnhanceCmdPurpose>,
    version: Option<String>,
    settings: Option<PromptEnhancementSettings>,
    cancel: Option<String>,
}

pub(crate) fn command(raw: &str) -> Result<(String, ClientCommand), String> {
    let action: Action = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let machine_id = action.machine_id;
    if machine_id.is_empty() {
        return Err("Choose a machine first".into());
    }
    let id = format!("prompt-{}", uuid::Uuid::new_v4());
    let cmd = match (action.draft, action.settings, action.cancel) {
        (Some(draft), None, None) if !draft.trim().is_empty() => {
            ClientCommand::PromptEnhanceCmd(PromptEnhanceCmd {
                context: action.context,
                draft,
                expected_settings_version: action.version,
                machine_id,
                purpose: action.purpose,
                request_id: id.clone(),
                r#type: PromptEnhanceCmd::TYPE.into(),
            })
        }
        (None, Some(settings), None) if action.version.is_some() => {
            ClientCommand::MachinePromptEnhancementWriteCmd(MachinePromptEnhancementWriteCmd {
                expected_version: action.version,
                machine_id,
                request_id: Some(id.clone()),
                settings,
                r#type: MachinePromptEnhancementWriteCmd::TYPE.into(),
            })
        }
        (None, None, Some(request_id)) => {
            let cmd = ClientCommand::PromptEnhanceCancelCmd(PromptEnhanceCancelCmd {
                machine_id,
                request_id: request_id.clone(),
                r#type: PromptEnhanceCancelCmd::TYPE.into(),
            });
            return Ok((request_id, cmd));
        }
        (None, None, None) => {
            ClientCommand::MachinePromptEnhancementReadCmd(MachinePromptEnhancementReadCmd {
                machine_id,
                request_id: Some(id.clone()),
                r#type: MachinePromptEnhancementReadCmd::TYPE.into(),
            })
        }
        _ => return Err("Invalid prompt action".into()),
    };
    Ok((id, cmd))
}

#[test]
fn plan_and_cancellation_use_the_same_request_and_machine() {
    let (id, plan) = command(r#"{"machineId":"a","purpose":"plan","draft":"work","version":"v1"}"#).unwrap();
    let (_, cancel) = command(&serde_json::json!({"machineId":"a","cancel":id}).to_string()).unwrap();
    for command in [plan, cancel] {
        let value = serde_json::to_value(command).unwrap();
        assert_eq!(value["machineId"], "a");
        assert_eq!(value["requestId"], id);
    }
    assert!(command(r#"{"machineId":"a","settings":{"enabled":true}}"#).is_err());
}
