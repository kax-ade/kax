use kax_protocol::generated::{ClientCommand, PluginCall, PluginContextRef};
use kax_transport::SessionTransport;
use serde_json::Value;

const PLUGIN: &str = "kax.gear-zero-sync";

pub async fn document(client: &dyn SessionTransport, machine: String) -> Option<String> {
    let bytes = super::icons::read_asset(
        client,
        false,
        machine,
        PLUGIN.into(),
        "frame/gear-zero-sync.editor.html".into(),
    )
    .await?;
    String::from_utf8(bytes).ok()
}

/// Only the project-scoped Sync editor. Neither Arcade nor Assistant calls
/// are valid here, even if another service advertises the same method.
pub fn command(
    machine: String,
    root: String,
    instance: String,
    method: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    if machine.is_empty()
        || root.trim().is_empty()
        || instance.is_empty()
        || raw.len() > 1_100_000
        || !matches!(
            method.as_str(),
            "status"
                | "games.list"
                | "games.get"
                | "auth.start"
                | "auth.poll"
                | "auth.logout"
                | "project.inspect"
                | "project.excludedStats"
                | "project.directories"
                | "project.configure"
                | "project.bind"
                | "project.unbind"
                | "scope.confirm"
                | "task.start"
                | "task.poll"
                | "task.cancel"
                | "merge.apply"
                | "merge.undo"
                | "conflict.read"
                | "conflict.resolve"
                | "recover"
                | "open.room"
        )
    {
        return Err("Invalid Gear Zero Sync action.".into());
    }
    let params: Value = serde_json::from_str(&raw).map_err(|_| "Invalid sync request.")?;
    if !params.is_object() {
        return Err("Invalid sync request.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: PLUGIN.into(),
            contribution_id: "kax.gear-zero-sync.editor".into(),
            instance_id: Some(instance),
            context: PluginContextRef {
                machine_id: machine,
                session_id: None,
                workspace_path: Some(root),
            },
            method,
            params: Some(params),
            request_id: Some(id),
        }),
    ))
}

#[test]
fn sync_rejects_cross_contribution_methods() {
    let request = |method: &str| {
        command(
            "desk".into(),
            "/repo".into(),
            "frame".into(),
            method.into(),
            "{}".into(),
        )
    };
    assert!(request("task.poll").is_ok());
    for method in ["arcade.commit", "help.resume", "host.sendAgent"] {
        assert!(request(method).is_err());
    }
}
