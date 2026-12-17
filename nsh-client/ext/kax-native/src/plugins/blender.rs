use kax_protocol::generated::{ClientCommand, PluginCall, PluginContextRef};
use serde_json::Value;

pub fn command(
    machine: String,
    session: String,
    root: String,
    method: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    if machine.is_empty() || session.is_empty() || root.trim().is_empty() || raw.len() > 40960 {
        return Err("Invalid Blender save action.".into());
    }
    // No arbitrary program execution or caller-selected plugin/contribution.
    // One catalogue chunk holds up to 24 KiB, base64 encoded.
    let (plugin, contribution) = match method.as_str() {
        "blender.editor.saves"
        | "blender.history"
        | "blender.editor.dismissSave"
        | "blender.editor.closeSave"
        | "blender.program.discover"
        | "blender.editor.export"
        | "blender.cancel"
        | "blender.restore"
        | "blender.page"
        | "blender.importing"
        | "blender.importEnded"
        | "blender.imported"
        | "blender.bindIntent"
        | "blender.bindingEnded" => ("kax.3d-previewer", "kax.3d-previewer.editor"),
        "model.read"
        | "model.replace"
        | "catalogue.import.begin"
        | "catalogue.import.chunk"
        | "catalogue.import.finish"
        | "catalogue.import.discard" => ("kax.game-design", "kax.game-design.assets"),
        _ => return Err("Invalid Blender save action.".into()),
    };
    let params: Value = serde_json::from_str(&raw).map_err(|_| "Invalid Blender save request.")?;
    if !params.is_object() {
        return Err("Invalid Blender save request.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: plugin.into(),
            contribution_id: contribution.into(),
            instance_id: Some(format!("blender-saves:{session}")),
            context: PluginContextRef {
                machine_id: machine,
                session_id: Some(session),
                workspace_path: Some(root),
            },
            method,
            params: Some(params),
            request_id: Some(id),
        }),
    ))
}

#[test]
fn save_cards_use_fixed_services_only() {
    let request = |method: &str| {
        command(
            "desk".into(),
            "game".into(),
            "/repo".into(),
            method.into(),
            "{}".into(),
        )
    };
    assert!(request("blender.editor.saves").is_ok());
    let (_, ClientCommand::PluginCall(call)) = request("model.read").unwrap() else {
        panic!("expected a Game Design call");
    };
    assert_eq!(call.plugin_id, "kax.game-design");
    assert_eq!(call.instance_id.as_deref(), Some("blender-saves:game"));
    assert!(request("blender.program.select").is_err());
    assert!(request("blender.run").is_err());
    assert!(request("blender.putBack").is_err());
}
