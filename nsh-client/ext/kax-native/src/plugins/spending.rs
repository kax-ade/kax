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

pub fn message(
    machine: String,
    session: String,
    root: String,
    action: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    if machine.is_empty() || session.is_empty() || root.is_empty() || raw.len() > 220000 {
        return Err("Invalid message destination.".into());
    }
    let data: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| "Invalid message request.")?;
    let text = |k: &str| data[k].as_str().unwrap_or("");
    let mut params = match action.as_str() {
        "status" => json!({}),
        "quote" if data["limit"].as_u64().is_some_and(|v| v <= 200) => {
            let mut payload = json!({"limit":data["limit"]});
            if !text("words").trim().is_empty()
                && !text("environment").is_empty()
                && text("words").chars().count() <= 200
            {
                payload["words"] = data["words"].clone();
            } else if data.get("words").is_none()
                && !text("text").trim().is_empty()
                && text("text").len() <= 32768
            {
                payload["text"] = data["text"].clone();
                if (!data["steer"].is_null() && !data["steer"].is_boolean())
                    || (!data["effort"].is_null() && !data["effort"].is_string())
                    || (!data["replyLanguage"].is_null() && !data["replyLanguage"].is_string())
                {
                    return Err("Invalid message options.".into());
                }
                crate::parse_effort(data["effort"].as_str().map(str::to_owned))?;
                crate::parse_reply_language(data["replyLanguage"].as_str().map(str::to_owned))?;
                for k in ["steer", "effort", "replyLanguage"] {
                    if !data[k].is_null() {
                        payload[k] = data[k].clone();
                    }
                }
            } else {
                return Err("Review up to 32 KiB of text or 200 quoted characters.".into());
            }
            payload
        }
        "confirm"
            if text("token").len() == 32
                && text("token")
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            json!({"token":data["token"]})
        }
        "revoke"
            if !text("environment").is_empty()
                && uuid::Uuid::parse_str(text("receiptId")).is_ok() =>
        {
            json!({"receiptId":data["receiptId"]})
        }
        _ => return Err("Invalid message coin request.".into()),
    };
    if !text("environment").is_empty() {
        params["environment"] = data["environment"].clone();
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: "kax.gear-zero-assets".into(),
            contribution_id: "kax.gear-zero-assets.editor".into(),
            instance_id: Some(format!("composer-{session}")),
            context: PluginContextRef {
                machine_id: machine,
                session_id: Some(session),
                workspace_path: Some(root),
            },
            request_id: Some(id),
            method: format!("kax-plugin-bridge.gearZero.message.{action}"),
            params: Some(params),
        }),
    ))
}

#[test]
fn message_review_restricts_budget_and_binds_the_exact_session() {
    let quote = |limit| {
        message(
            "desk".into(),
            "chat".into(),
            "/game".into(),
            "quote".into(),
            json!({"sessionId":"other","limit":limit,"text":"go","steer":true}).to_string(),
        )
    };
    assert!(quote(201).is_err());
    let (_, cmd) = quote(200).unwrap();
    let wire = serde_json::to_value(cmd).unwrap();
    assert_eq!(
        wire["context"],
        json!({"machineId":"desk","sessionId":"chat","workspacePath":"/game"})
    );
    assert_eq!(
        wire["params"],
        json!({"limit":200,"text":"go","steer":true})
    );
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
