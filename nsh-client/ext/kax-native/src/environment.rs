use kax_protocol::generated::{
    ClientCommand, MachineEnvironmentCheckCmd, MachineEnvironmentFixCmd, MachineEnvironmentUndoCmd,
};

// Only expose the three local Home operations, with fresh IDs for each attempt.
// Deserialize the protocol command itself so a missing expectedBefore cannot
// silently become approval to change an absent value.
pub fn command(machine: String, raw: &str) -> Result<(String, ClientCommand), String> {
    let mut body: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let action = body.get_mut("action").ok_or("Missing action")?.take();
    let id = format!("env-{}", uuid::Uuid::new_v4());
    let cmd = match action.as_str() {
        Some("check") => ClientCommand::MachineEnvironmentCheckCmd(MachineEnvironmentCheckCmd {
            machine_id: machine,
            request_id: id.clone(),
            r#type: MachineEnvironmentCheckCmd::TYPE.into(),
        }),
        Some("fix") => {
            body["type"] = MachineEnvironmentFixCmd::TYPE.into();
            body["machineId"] = machine.into();
            body["requestId"] = id.clone().into();
            ClientCommand::MachineEnvironmentFixCmd(
                serde_json::from_value(body).map_err(|e| e.to_string())?,
            )
        }
        Some("undo") => ClientCommand::MachineEnvironmentUndoCmd(MachineEnvironmentUndoCmd {
            machine_id: machine,
            request_id: id.clone(),
            r#type: MachineEnvironmentUndoCmd::TYPE.into(),
            undo: serde_json::from_value(body["undo"].take()).map_err(|e| e.to_string())?,
        }),
        _ => return Err("Unsupported environment action".into()),
    };
    Ok((id, cmd))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn expected_value_must_be_explicit_and_caller_cannot_redirect_the_edit() {
        let mut body = json!({"action":"fix","machineId":"other","requestId":"reuse",
            "edit":{"target":"codex-config","action":"remove-key","path":["ignored"]}});
        assert!(command("home".into(), &body.to_string()).is_err());
        for expected in [json!(null), json!("false")] {
            body["expectedBefore"] = expected.clone();
            let (id, cmd) = command("home".into(), &body.to_string()).unwrap();
            let wire = serde_json::to_value(cmd).unwrap();
            assert_eq!(wire["machineId"], "home");
            assert_eq!(wire["requestId"], id);
            assert_ne!(id, "reuse");
            assert_eq!(wire["expectedBefore"], expected);
        }
    }
}
