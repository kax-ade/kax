use kax_protocol::generated::{ClientCommand, MachineNameReadCmd, MachineNameWriteCmd};

pub fn command(
    machine_id: String,
    name: Option<String>,
    version: Option<String>,
) -> Result<(String, ClientCommand), String> {
    if machine_id.is_empty() {
        return Err("A machine is required.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = Some(id.clone());
    let cmd = match version {
        None if name.is_none() => ClientCommand::MachineNameReadCmd(MachineNameReadCmd {
            r#type: MachineNameReadCmd::TYPE.into(),
            machine_id,
            request_id,
        }),
        Some(token) if !token.is_empty() => ClientCommand::MachineNameWriteCmd(MachineNameWriteCmd {
            r#type: MachineNameWriteCmd::TYPE.into(),
            machine_id,
            request_id,
            name: name.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()),
            expected_version: Some(token),
        }),
        _ => return Err("Read the machine name before saving.".into()),
    };
    Ok((id, cmd))
}

#[test]
fn reset_is_a_versioned_write_and_never_an_unconditional_read() {
    assert!(command("a".into(), Some("new".into()), None).is_err());
    let (id, cmd) = command("a".into(), Some(" ".into()), Some("v1".into())).unwrap();
    let body = serde_json::to_value(cmd).unwrap();
    assert_eq!(body["type"], "machine.name.write");
    assert_eq!(body["requestId"], id);
    assert_eq!(body["machineId"], "a");
    assert_eq!(body["expectedVersion"], "v1");
    assert!(body.get("name").unwrap().is_null());
}
