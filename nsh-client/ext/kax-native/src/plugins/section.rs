//! Session summary frames see only their package's HTML and their own
//! service. The daemon authorizes the caller and routes the service method.
use kax_protocol::generated::{ClientCommand, PluginCall};
use kax_transport::SessionTransport;
use regex::Regex;
use std::sync::LazyLock;

fn valid(plugin: &str, entry: &str) -> bool {
    static PLUGIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,63})?$").unwrap()
    });
    static ENTRY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^frame/[A-Za-z0-9._-]+\.html$").unwrap());
    PLUGIN.is_match(plugin) && ENTRY.is_match(entry)
}

pub async fn document(
    client: &dyn SessionTransport,
    remote: bool,
    machine: String,
    plugin: String,
    entry: String,
) -> Option<String> {
    if machine.is_empty() || !valid(&plugin, &entry) {
        return None;
    }
    let bytes = super::icons::read_asset(client, remote, machine, plugin, entry).await?;
    String::from_utf8(bytes).ok()
}

pub fn command(raw: &str) -> Result<(String, ClientCommand), String> {
    const INVALID: &str = "Invalid Summary request";
    if raw.len() > 256 * 1024 {
        return Err(INVALID.into());
    }
    let mut call: PluginCall = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if call.r#type != PluginCall::TYPE
        || call.instance_id.as_deref().is_none_or(str::is_empty)
        || call.context.machine_id.is_empty()
        || call.plugin_id.is_empty()
        || call.contribution_id.is_empty()
        || call.method.is_empty()
        || call.method.starts_with("kax-plugin-bridge.")
        || call.request_id.is_some()
    {
        return Err(INVALID.into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    call.request_id = Some(id.clone());
    Ok((id, ClientCommand::PluginCall(call)))
}

#[test]
fn section_requires_a_package_frame_and_fresh_request() {
    assert!(valid("example.tasks", "frame/task.summary.html"));
    for path in [
        "frame/../task.html",
        "service/task.mjs",
        "frame/x.html?src",
        "frame/x\\y.html",
    ] {
        assert!(!valid("example.tasks", path));
    }
    let mut req = serde_json::json!({"type":"plugin.call","context":{"machineId":"host","sessionId":"chat"},
      "pluginId":"example.tasks","contributionId":"example.tasks.info","instanceId":"frame","method":"status"});
    let (id, cmd) = command(&req.to_string()).unwrap();
    let wire = serde_json::to_value(cmd).unwrap();
    assert_eq!(wire["requestId"], id);
    assert_eq!(wire["context"]["sessionId"], "chat");
    req["requestId"] = "stale".into();
    assert!(command(&req.to_string()).is_err());
}
