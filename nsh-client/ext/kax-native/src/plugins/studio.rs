use kax_protocol::generated::{ClientCommand, PluginCall, PluginContextRef};
use kax_transport::SessionTransport;
use serde_json::Value;

const PLUGIN: &str = "kax.ui-studio";

pub async fn document(
    client: &dyn SessionTransport,
    remote: bool,
    machine: String,
) -> Option<String> {
    let bytes = super::icons::read_asset(
        client,
        remote,
        machine,
        PLUGIN.into(),
        "frame/ui-studio.editor.html".into(),
    )
    .await?;
    String::from_utf8(bytes).ok()
}

// The frame supplies only a method and its payload. The registered directory
// and machine come from the native tab, never the message.
pub fn read(
    machine: String,
    root: String,
    method: String,
    payload: String,
) -> Result<(String, ClientCommand), String> {
    if machine.is_empty()
        || root.trim().is_empty()
        || payload.len() > 256 * 1024
        || !matches!(
            method.as_str(),
            "status"
                | "project.discover"
                | "scene.list"
                | "scene.open"
                | "scene.preview"
                | "layout.list"
                | "layout.open"
                | "layout.head"
                | "layout.captureStatus"
                | "asset.list"
                | "asset.thumbnail"
                | "design.suggest"
                | "design.open"
                | "design.preview"
                | "design.lint"
                | "design.verify"
                | "context.list"
        )
    {
        return Err("This UI Studio operation is unavailable.".into());
    }
    let params: Value = serde_json::from_str(&payload).map_err(|_| "Invalid UI Studio request.")?;
    if !params.is_object() {
        return Err("Invalid UI Studio request.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            context: PluginContextRef {
                machine_id: machine,
                session_id: None,
                workspace_path: Some(root),
            },
            contribution_id: "kax.ui-studio.service".into(),
            plugin_id: PLUGIN.into(),
            method,
            request_id: Some(id),
            params: Some(params),
            instance_id: None,
        }),
    ))
}

#[test]
fn studio_reads_stay_bound_to_the_host_target() {
    let request = |method: &str| read("laptop".into(), "/game".into(), method.into(), "{}".into());
    let (id, cmd) = request("scene.list").unwrap();
    let wire = serde_json::to_value(cmd).unwrap();
    assert_eq!(wire["requestId"], id);
    assert_eq!(wire["context"]["workspacePath"], "/game");
    assert_eq!(wire["context"]["machineId"], "laptop");
    assert_eq!(wire["pluginId"], PLUGIN);
    for method in [
        "host.sendAgent",
        "layout.save",
        "layout.startCapture",
        "design.export",
        "unknown",
    ] {
        assert!(request(method).is_err());
    }
}
