use kax_protocol::generated::{
    ClientCommand, MachineComputerUseGrantCmd, MachineComputerUseInstallCmd,
    MachineComputerUseReadCmd, MachineComputerUseWriteCmd,
};

pub fn command(
    machine_id: String,
    action: String,
    enabled: Option<bool>,
) -> Result<(String, ClientCommand), String> {
    if machine_id.trim().is_empty() {
        return Err("A machine is required.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = Some(id.clone());
    let command = match (action.as_str(), enabled) {
        ("read", None) => ClientCommand::MachineComputerUseReadCmd(MachineComputerUseReadCmd {
            r#type: MachineComputerUseReadCmd::TYPE.into(),
            machine_id,
            request_id,
        }),
        ("write", Some(enabled)) => {
            ClientCommand::MachineComputerUseWriteCmd(MachineComputerUseWriteCmd {
                r#type: MachineComputerUseWriteCmd::TYPE.into(),
                machine_id,
                request_id,
                enabled,
            })
        }
        ("install", None) => {
            ClientCommand::MachineComputerUseInstallCmd(MachineComputerUseInstallCmd {
                r#type: MachineComputerUseInstallCmd::TYPE.into(),
                machine_id,
                request_id,
            })
        }
        ("grant", None) => ClientCommand::MachineComputerUseGrantCmd(MachineComputerUseGrantCmd {
            r#type: MachineComputerUseGrantCmd::TYPE.into(),
            machine_id,
            request_id,
        }),
        _ => return Err("Invalid computer use request.".into()),
    };
    Ok((id, command))
}

#[test]
fn require_an_explicit_switch_and_preserve_false_on_the_wire() {
    assert!(command("a".into(), "write".into(), None).is_err());
    assert!(command("a".into(), "read".into(), Some(true)).is_err());
    let (id, cmd) = command("a".into(), "write".into(), Some(false)).unwrap();
    let body = serde_json::to_value(cmd).unwrap();
    assert_eq!(body["type"], "machine.computerUse.write");
    assert_eq!(body["requestId"], id);
    assert_eq!(body["machineId"], "a");
    assert_eq!(body["enabled"], false);
}
