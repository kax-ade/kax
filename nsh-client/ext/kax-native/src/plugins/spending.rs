use kax_protocol::generated::{ClientCommand, PluginCall, PluginContextRef};
use serde_json::json;

/// Local Settings only. No relay, frame or session may set the destination.
pub fn command(
    machine: String,
    action: String,
    environment: String,
    value: String,
) -> Result<(String, ClientCommand), String> {
    let mut params = json!({});
    if machine.trim().is_empty()
        || environment.len() > 2048
        || (environment.is_empty() && action != "status")
    {
        return Err("Choose a local machine and environment.".into());
    }
    if !environment.is_empty() {
        params["environment"] = json!(environment);
    }
    match action.as_str() {
        "status" | "quote" if value.is_empty() => {}
        "confirm" if value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()) => {
            params["token"] = json!(value)
        }
        "disable" if uuid::Uuid::parse_str(&value).is_ok() => params["id"] = json!(value),
        _ => return Err("Invalid Gear Zero Settings request.".into()),
    };
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            context: PluginContextRef {
                machine_id: machine,
                session_id: None,
                workspace_path: None,
            },
            plugin_id: "kax.gear-zero-assets".into(),
            contribution_id: "kax.gear-zero-assets.editor".into(),
            instance_id: Some("kax-settings-auto-coins".into()),
            request_id: Some(id),
            method: format!("kax-plugin-bridge.gearZero.automatic.{action}"),
            params: Some(params),
        }),
    ))
}

#[test]
fn review_is_machine_only_and_requires_a_token_and_environment() {
    let request = |method: &str, server: &str, value: &str| {
        command("desktop".into(), method.into(), server.into(), value.into())
    };
    let (_, cmd) = request("status", "", "").unwrap();
    let wire = serde_json::to_value(cmd).unwrap();
    assert_eq!(wire["context"], json!({"machineId":"desktop"}));
    assert_eq!(wire["params"], json!({}));
    assert!(request("confirm", "https://gearzero.ai", "").is_err());
    assert!(request("confirm", "", "0123456789abcdef0123456789abcdef").is_err());
    assert!(request("purchase", "https://gearzero.ai", "").is_err());
}
