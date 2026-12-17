use kax_protocol::generated::{
    ClientCommand, PluginCall, PluginContextRef, PluginTurnOrigin, SessionInput,
};
use kax_transport::SessionTransport;
use serde_json::Value;

const PLUGIN: &str = "kax.ui-studio";

// Only the native approval dialog can supply a destination. Never accept a
// frame-supplied plugin identity or turn this into an ordinary composer send.
pub fn task(
    user_id: String,
    session_id: String,
    text: String,
    name: String,
    effort: Option<String>,
    language: Option<String>,
) -> Result<(String, ClientCommand), String> {
    if text.trim().is_empty() || text.len() > 65536 || session_id.is_empty() {
        return Err("Invalid UI Studio task.".into());
    }
    let id = format!("nsh-{}", uuid::Uuid::new_v4());
    let input = SessionInput {
        client_msg_id: id.clone(),
        effort: crate::parse_effort(effort)?,
        mentions: vec![],
        plugin_origin: Some(PluginTurnOrigin {
            plugin_id: PLUGIN.into(),
            contribution_id: Some("kax.ui-studio.editor".into()),
            name: Some(name),
        }),
        queue_when_busy: true,
        reply_language: crate::parse_reply_language(language)?,
        session_id,
        steer: false,
        text,
        r#type: SessionInput::TYPE.into(),
        user_id,
    };
    Ok((id, ClientCommand::SessionInput(input)))
}

#[test]
fn studio_turn_carries_attribution_and_verbatim_text() {
    let (_, command) = task(
        "me".into(),
        "chat".into(),
        "  task\n".into(),
        "Studio".into(),
        None,
        None,
    )
    .unwrap();
    let wire = serde_json::to_value(command).unwrap();
    assert_eq!(wire["pluginOrigin"]["pluginId"], PLUGIN);
    assert_eq!(
        wire["pluginOrigin"]["contributionId"],
        "kax.ui-studio.editor"
    );
    assert_eq!(wire["text"], "  task\n");
    assert_eq!(wire["sessionId"], "chat");
}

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
