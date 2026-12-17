use kax_protocol::generated::{
    ClientCommand, MachineNodeInstallCmd, MachineNodeReadCmd, MachineNodeWriteCmd,
};

pub fn command(
    machine_id: String,
    action: String,
    path: Option<String>,
    version: Option<String>,
) -> Result<(String, ClientCommand), String> {
    if machine_id.trim().is_empty() {
        return Err("A machine is required.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let request_id = Some(id.clone());
    let cmd = match (action.as_str(), path, version) {
        ("read", None, None) => ClientCommand::MachineNodeReadCmd(MachineNodeReadCmd {
            r#type: MachineNodeReadCmd::TYPE.into(),
            machine_id,
            request_id,
        }),
        ("install", None, None) => ClientCommand::MachineNodeInstallCmd(MachineNodeInstallCmd {
            r#type: MachineNodeInstallCmd::TYPE.into(),
            machine_id,
            request_id,
        }),
        ("write", path, Some(token)) if !token.trim().is_empty() => {
            if path.as_ref().is_some_and(|p| p.trim().is_empty()) {
                return Err("Enter a Node.js executable path.".into());
            }
            ClientCommand::MachineNodeWriteCmd(MachineNodeWriteCmd {
                r#type: MachineNodeWriteCmd::TYPE.into(),
                machine_id,
                request_id,
                path,
                expected_version: Some(token),
            })
        }
        _ => return Err("Invalid Node.js runtime request.".into()),
    };
    Ok((id, cmd))
}

#[test]
fn only_explicit_versioned_reset_clears_node() {
    let write = |path, version| command("a".into(), "write".into(), path, version);
    assert!(write(None, None).is_err());
    assert!(write(Some(" ".into()), Some("v1".into())).is_err());
    assert!(write(Some("/bin/node".into()), Some("".into())).is_err());
    let (id, cmd) = write(None, Some("v1".into())).unwrap();
    let body = serde_json::to_value(cmd).unwrap();
    assert_eq!(body["type"], "machine.node.write");
    assert_eq!(body["requestId"], id);
    assert_eq!(body["machineId"], "a");
    assert_eq!(body["expectedVersion"], "v1");
    assert!(body.get("path").unwrap().is_null());
}
