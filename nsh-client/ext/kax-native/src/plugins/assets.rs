//! Project-only entry point for the local Gear Zero library.
use kax_protocol::generated::{ClientCommand, DaemonEvent, PluginCall, PluginContextRef};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const ID: &str = "kax.gear-zero-assets";

pub async fn document(
    client: &dyn kax_transport::SessionTransport,
    machine: String,
) -> Option<String> {
    let bytes = super::icons::read_asset(
        client,
        false,
        machine,
        ID.into(),
        "frame/gear-zero-assets.editor.html".into(),
    )
    .await?;
    String::from_utf8(bytes).ok()
}

pub fn command(
    machine: String,
    root: String,
    instance: String,
    method: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    // The package cannot invoke review methods by changing a frame message.
    if !matches!(
        method.as_str(),
        "view.open"
            | "view.reset"
            | "status"
            | "auth.start"
            | "auth.poll"
            | "auth.logout"
            | "wallet.read"
            | "wallet.ledger"
            | "assets.list"
            | "assets.search"
            | "assets.detail"
            | "assets.read"
            | "assets.import"
            | "assets.reveal"
            | "generation.allowance"
            | "generation.capabilities"
            | "generation.operations"
            | "generation.builds"
            | "generation.revoke"
    ) {
        return Err("Unavailable library operation".into());
    }
    scoped_command(machine, root, instance, method, raw)
}

// This channel is called only by the host review flow; never dispatch a frame
// method through it, even if it happens to name a real service operation.
pub fn review(
    machine: String,
    root: String,
    instance: String,
    method: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    if !matches!(
        method.as_str(),
        "purchase.quote" | "purchase.confirm" | "allowance.quote" | "allowance.confirm"
    ) {
        return Err("Invalid library review".into());
    }
    scoped_command(
        machine,
        root,
        instance,
        format!("kax-plugin-bridge.gearZero.{method}"),
        raw,
    )
}

fn scoped_command(
    machine: String,
    root: String,
    instance: String,
    method: String,
    raw: String,
) -> Result<(String, ClientCommand), String> {
    if machine.is_empty() || root.trim().is_empty() || instance.is_empty() || raw.len() > 24000 {
        return Err("Unavailable library operation".into());
    }
    let params: Value = serde_json::from_str(&raw).map_err(|_| "Invalid library request")?;
    if params["viewGeneration"]
        .as_u64()
        .is_none_or(|n| n > 9_007_199_254_740_991)
    {
        return Err("Invalid library view".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: ID.into(),
            contribution_id: format!("{ID}.editor"),
            instance_id: Some(instance),
            context: PluginContextRef {
                machine_id: machine,
                workspace_path: Some(root),
                session_id: None,
            },
            request_id: Some(id),
            params: Some(params),
            method,
        }),
    ))
}

// Only redeem a ticket returned by the service to the host. The sandboxed
// frame receives the resulting bytes and cannot submit its own download.
static CANCEL: std::sync::LazyLock<tokio::sync::broadcast::Sender<String>> =
    std::sync::LazyLock::new(|| tokio::sync::broadcast::channel(64).0);

pub fn cancel_previews(instance: &str) {
    let _ = CANCEL.send(instance.to_owned());
}

pub async fn preview(
    client: &dyn kax_transport::SessionTransport,
    machine: String,
    root: String,
    instance: String,
    ticket: String,
) -> Option<String> {
    let mut cancellations = CANCEL.subscribe();
    let download = download(client, machine, root, instance.clone(), ticket);
    tokio::pin!(download);
    loop {
        tokio::select! {
            data=&mut download=>return data,
            update=cancellations.recv()=> match update {
                Ok(id) if id!=instance=>continue,
                _=>return None,
            },
        }
    }
}

async fn download(
    client: &dyn kax_transport::SessionTransport,
    machine: String,
    root: String,
    instance: String,
    ticket: String,
) -> Option<String> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    let _permit = tokio::time::timeout(Duration::from_secs(10), SLOTS.acquire())
        .await
        .ok()?
        .ok()?;
    let ticket: Value = serde_json::from_str(&ticket).ok()?;
    let token = ticket["token"].as_str()?;
    let limit = usize::try_from(ticket["byteLength"].as_u64()?).ok()?;
    if limit > 32 * 1024 * 1024
        || token.len() != 32
        || !token.bytes().all(|b| b.is_ascii_hexdigit())
        || ticket["mime"].as_str()?.is_empty()
        || ticket["filename"].as_str()?.is_empty()
        || machine.is_empty()
        || instance.is_empty()
        || root.trim().is_empty()
    {
        return None;
    }
    let request = uuid::Uuid::new_v4().to_string();
    let id = request.clone();
    let host = machine.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let stream = Mutex::new((Some(tx), 0i64, Vec::new()));
    let _binary = client.on_binary(Arc::new(move |frame| {
        let h = &frame.header;
        if h.request_id != id || h.r#type != "plugin.asset-studio.download.chunk" {
            return;
        }
        let Ok(mut state) = stream.lock() else { return };
        let (sender, seq, bytes) = &mut *state;
        let Some(tx) = sender.take() else { return };
        if h.machine_id.as_ref() != Some(&host)
            || h.session_id.is_some()
            || h.error.is_some()
            || h.truncated == Some(true)
            || h.seq != Some(*seq)
            || bytes.len() + frame.payload.len() > limit
            || (frame.payload.is_empty() && h.r#final != Some(true))
        {
            return;
        }
        bytes.extend_from_slice(&frame.payload);
        *seq += 1;
        if h.r#final == Some(true) {
            if bytes.len() == limit {
                let _ = tx.send((std::mem::take(bytes), *seq));
            }
        } else {
            *sender = Some(tx);
        }
    }))?;
    let (tx, summary) = tokio::sync::oneshot::channel();
    let sender = Mutex::new(Some(tx));
    let id = request.clone();
    let host = machine.clone();
    let folder = root.clone();
    let editor = instance.clone();
    let _events = client.on_event(Arc::new(move |event| {
        let value = match event {
            DaemonEvent::PluginResult(m)
                if m.request_id.as_ref() == Some(&id)
                    && m.plugin_id == ID
                    && m.contribution_id == "kax.gear-zero-assets.editor"
                    && m.context.machine_id == host
                    && m.context.session_id.is_none()
                    && m.context.workspace_path.as_ref() == Some(&folder)
                    && m.instance_id.as_ref() == Some(&editor) =>
            {
                m.result.clone()
            }
            DaemonEvent::PluginError(m) if m.request_id.as_ref() == Some(&id) => None,
            _ => return,
        };
        if let Ok(mut guard) = sender.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(value);
            }
        }
    }));
    client.send(&ClientCommand::PluginCall(PluginCall {
        r#type: PluginCall::TYPE.into(),
        plugin_id: ID.into(),
        contribution_id: format!("{ID}.editor"),
        instance_id: Some(instance),
        context: PluginContextRef {
            machine_id: machine,
            workspace_path: Some(root),
            session_id: None,
        },
        request_id: Some(request),
        params: Some(serde_json::json!({"token":token})),
        method: "download".into(),
    }));
    tokio::time::timeout(Duration::from_secs(60), async {
        let answer = summary.await.ok()??;
        let data = &answer["value"];
        if answer["ok"] != true
            || ["filename", "mime", "byteLength"]
                .iter()
                .any(|k| data[*k] != ticket[*k])
        {
            return None;
        }
        if limit == 0 && data["chunks"] == 0 {
            return Some(String::new());
        }
        let (bytes, count) = rx.await.ok()?;
        (data["chunks"] == count).then(|| kax_transport::base64_encode(&bytes))
    })
    .await
    .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_transport::{
        ClientError, SessionTransport,
        host::{BinaryFrameMessage, EventHandler, Subscription},
        session_transport::{BinaryHandler, BoxFuture},
    };
    use serde_json::json;

    #[derive(Default)]
    struct Link {
        fault: &'static str,
        events: Mutex<Option<EventHandler>>,
        frames: Mutex<Option<BinaryHandler>>,
    }
    impl SessionTransport for Link {
        fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
            Box::pin(async { Ok(()) })
        }
        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }
        fn on_event(&self, h: EventHandler) -> Subscription {
            *self.events.lock().unwrap() = Some(h);
            Subscription::noop()
        }
        fn on_binary(&self, h: BinaryHandler) -> Option<Subscription> {
            *self.frames.lock().unwrap() = Some(h);
            Some(Subscription::noop())
        }
        fn send(&self, cmd: &ClientCommand) {
            let ClientCommand::PluginCall(c) = cmd else {
                panic!()
            };
            assert_eq!(c.method, "download");
            let len = if self.fault == "size" { 5 } else { 4 };
            let response = json!({"type":"plugin.result","requestId":c.request_id,"pluginId":c.plugin_id,
                "contributionId":c.contribution_id,"instanceId":c.instance_id,"context":c.context,
                "result":{"ok":true,"value":{"filename":"test","mime":"image/png","byteLength":len,"chunks":2}}});
            self.events.lock().unwrap().as_ref().unwrap()(
                &serde_json::from_value(response).unwrap(),
            );
            for i in 0..2 {
                let machine = if self.fault == "machine" {
                    "other"
                } else {
                    "desk"
                };
                let seq = if self.fault == "gap" { i * 2 } else { i };
                let header = json!({"type":"plugin.asset-studio.download.chunk","machineId":machine,
                    "requestId":c.request_id,"seq":seq,"final":i==1});
                self.frames.lock().unwrap().as_ref().unwrap()(&BinaryFrameMessage {
                    header: serde_json::from_value(header).unwrap(),
                    payload: vec![1, 2].into(),
                });
            }
        }
    }
    #[tokio::test]
    async fn asset_library_preview_validates_the_stream_even_after_a_result() {
        let ticket = json!({"token":"abcde123".repeat(4),"filename":"test","mime":"image/png","byteLength":4});
        for fault in ["", "machine", "gap", "size"] {
            let link = Link {
                fault,
                ..Default::default()
            };
            let data = preview(
                &link,
                "desk".into(),
                "/repo".into(),
                "editor".into(),
                ticket.to_string(),
            )
            .await;
            assert_eq!(data.as_deref(), (fault == "").then_some("AQIBAg=="));
        }
    }
}

#[test]
fn asset_library_binds_project_and_refuses_unreviewed_spending() {
    let call = |method: &str, raw: &str| {
        command(
            "desk".into(),
            "/repo".into(),
            "first".into(),
            method.into(),
            raw.into(),
        )
    };
    let valid = r#"{"viewGeneration":1}"#;
    let (_, ClientCommand::PluginCall(msg)) = call("assets.search", valid).unwrap() else {
        panic!()
    };
    assert_eq!(msg.context.workspace_path.as_deref(), Some("/repo"));
    assert!(msg.context.session_id.is_none());
    assert_eq!(msg.instance_id.as_deref(), Some("first"));
    for name in [
        "purchase.quote",
        "allowance.confirm",
        "kax-plugin-bridge.gearZero.allowance.confirm",
        "assets.purchase",
        "generation.grant",
        "kax-plugin-bridge.gearZero.purchase.confirm",
        "download",
        "task.start",
    ] {
        assert!(call(name, valid).is_err());
    }
    let host = |method: &str| {
        review(
            "desk".into(),
            "/repo".into(),
            "first".into(),
            method.into(),
            valid.into(),
        )
    };
    assert!(host("assets.search").is_err());
    let (_, ClientCommand::PluginCall(msg)) = host("purchase.quote").unwrap() else {
        panic!()
    };
    assert_eq!(msg.method, "kax-plugin-bridge.gearZero.purchase.quote");
    assert!(call("assets.import", "{}").is_err());
}
