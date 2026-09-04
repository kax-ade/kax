//! An Asset Studio `plugin.call` over a **relay or P2P** binding: refused, not forwarded.
//!
//! v1 is local-machine, current-session only (see `crate::asset_studio`'s module docs): there is no
//! remote invocation of the studio, so this decorator's entire job is to answer a `plugin.call`
//! addressed to this plugin with a `plugin.error` **before** it reaches [`Router`], [`authz`] or the
//! supervised service — no authorization is attempted, no capability is minted, no file is touched.
//! That is what "remote UI must show unavailable" means operationally: the refusal is unconditional
//! on this transport, not a role check that usually passes.
//!
//! Without this decorator, a `plugin.call` arriving over a relay binding would reach whatever
//! catch-all the composition's other hosts end in and be silently dropped — the same failure mode
//! `crate::projects::RelayProjectHost` and `crate::fs::RelayFsHost` were each written against, one
//! subsystem over: a client that gets no reply waits out its own deadline instead of being told no.
//!
//! Plugin settings are local-only too; the relay host does not answer their command pair.

use std::sync::Arc;

use cadre_forwarder::host::{BoxFuture, ForwarderHost};
use cadre_forwarder::Caller;
use cadre_protocol::generated::{ClientCommand, DaemonEvent, PluginError};

/// An Asset Studio `plugin.call` over a relay or P2P binding: refused unconditionally.
pub struct RelayAssetStudioHost {
    inner: Arc<dyn ForwarderHost>,
}

impl std::fmt::Debug for RelayAssetStudioHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayAssetStudioHost")
            .finish_non_exhaustive()
    }
}

impl RelayAssetStudioHost {
    /// Wrap a host so a studio call over its binding is refused rather than dropped.
    ///
    /// Takes no [`Router`] and no enabled-check: v1 has nothing for a remote caller to reach, so
    /// there is nothing here to route to and nothing here to settle. `_studio` and `_enabled`
    /// parameters some callers still pass are accepted and ignored, kept only so the composition
    /// root does not have to special-case this one host's constructor.
    #[must_use]
    pub fn new(inner: Arc<dyn ForwarderHost>) -> Self {
        Self { inner }
    }
}

/// Answered for every call this decorator refuses. Distinct from a domain refusal (a `plugin.result`
/// carrying an `AssetStudioError`) because there is no domain here to have refused — the call never
/// reached one.
const REMOTE_UNAVAILABLE: &str =
    "This plugin is only available on this machine's own local session.";

/// The plugins whose calls are refused over a relay: every one with a supervised `service`, since
/// that is the part v1 does not reach remotely. The page-hosted plugins (a widget, a theme) send
/// no `plugin.call` at all and so are not named here.
const LOCAL_ONLY_PLUGINS: [&str; 2] = [
    super::router::ASSET_STUDIO_PLUGIN_ID,
    crate::godot_ui_design::GODOT_UI_DESIGN_PLUGIN_ID,
];

impl ForwarderHost for RelayAssetStudioHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn subscribe_events(
        &self,
        handler: cadre_transport::host::EventHandler,
    ) -> cadre_transport::host::Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let ClientCommand::PluginCall(call) = &command {
                if LOCAL_ONLY_PLUGINS.contains(&call.plugin_id.as_str()) {
                    caller.reply(DaemonEvent::PluginError(PluginError {
                        r#type: PluginError::TYPE.to_string(),
                        request_id: call.request_id.clone(),
                        plugin_id: call.plugin_id.clone(),
                        contribution_id: call.contribution_id.clone(),
                        instance_id: call.instance_id.clone(),
                        context: call.context.clone(),
                        message: REMOTE_UNAVAILABLE.to_string(),
                    }));
                    return;
                }
            }
            self.inner.handle(command, caller).await;
        })
    }

    // Every defaulted method below is **forwarded**, not inherited — see `RelayFsHost`'s note on
    // the same pattern: a decorator that lets a defaulted body stand answers for a host that has a
    // real one, and the symptom is a subsystem that works locally and goes quiet over a relay.
    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{PluginCall, PluginContextRef, SessionSummary};
    use std::sync::Mutex;

    #[derive(Default)]
    struct RelayWire {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl RelayWire {
        fn caller(self: &Arc<Self>, user_id: &str) -> Caller {
            let events = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: format!("relay:b1:{user_id}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: user_id.to_string(),
                        name: user_id.to_string(),
                        avatar: None,
                    }),
                    binding_id: Some("b1".to_string()),
                    reply: Arc::new(move |event| events.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &cadre_protocol::generated::BinaryFrameHeader, _: &[u8]| {}),
            )
        }

        fn events(&self) -> Vec<DaemonEvent> {
            self.events.lock().unwrap().clone()
        }
    }

    #[derive(Default)]
    struct Passthrough {
        seen: Mutex<Vec<String>>,
    }

    impl std::fmt::Debug for Passthrough {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("Passthrough").finish_non_exhaustive()
        }
    }

    impl ForwarderHost for Passthrough {
        fn list_sessions(&self) -> Vec<SessionSummary> {
            Vec::new()
        }

        fn subscribe_events(
            &self,
            _: cadre_transport::host::EventHandler,
        ) -> cadre_transport::host::Subscription {
            cadre_transport::host::Subscription::noop()
        }

        fn handle<'a>(&'a self, command: ClientCommand, _: &'a Caller) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.seen.lock().unwrap().push(command_type(&command));
            })
        }
    }

    fn command_type(command: &ClientCommand) -> String {
        serde_json::to_value(command)
            .ok()
            .and_then(|value| {
                value
                    .get("type")
                    .and_then(|t| t.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default()
    }

    fn call(method: &str, params: serde_json::Value) -> ClientCommand {
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.to_string(),
            context: PluginContextRef {
                machine_id: "m1".to_string(),
                session_id: Some("sess-a".to_string()),
            },
            plugin_id: "asset-studio".to_string(),
            contribution_id: "asset-studio.editor".to_string(),
            instance_id: Some("tab-1".to_string()),
            method: method.to_string(),
            params: Some(params),
            request_id: Some("req-1".to_string()),
        })
    }

    #[tokio::test]
    async fn a_studio_call_over_a_relay_binding_is_refused_before_it_reaches_anything() {
        let inner = Arc::new(Passthrough::default());
        let host = RelayAssetStudioHost::new(Arc::clone(&inner) as Arc<dyn ForwarderHost>);
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("mate");

        host.handle(call("listProjects", serde_json::json!({})), &caller)
            .await;

        assert!(
            inner.seen.lock().unwrap().is_empty(),
            "a studio call must never reach the inner host, the router or the service"
        );
        match wire.events().first() {
            Some(DaemonEvent::PluginError(error)) => {
                assert_eq!(error.plugin_id, "asset-studio");
                assert_eq!(error.request_id.as_deref(), Some("req-1"));
                assert!(error.message.contains("local"), "{}", error.message);
            }
            other => panic!("the relay path answered {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_godot_design_call_over_a_relay_binding_is_refused_the_same_way() {
        let inner = Arc::new(Passthrough::default());
        let host = RelayAssetStudioHost::new(Arc::clone(&inner) as Arc<dyn ForwarderHost>);
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("mate");
        let ClientCommand::PluginCall(mut plugin_call) = call("status", serde_json::json!({})) else {
            panic!("a plugin call")
        };
        plugin_call.plugin_id = crate::godot_ui_design::GODOT_UI_DESIGN_PLUGIN_ID.to_string();
        plugin_call.contribution_id = crate::godot_ui_design::GODOT_UI_DESIGN_EDITOR_CONTRIBUTION.to_string();
        host.handle(ClientCommand::PluginCall(plugin_call), &caller).await;
        assert!(inner.seen.lock().unwrap().is_empty());
        match wire.events().first() {
            Some(DaemonEvent::PluginError(error)) => assert_eq!(error.plugin_id, "godot-ui-design"),
            other => panic!("the relay path answered {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_call_for_another_plugin_falls_through_to_the_inner_host() {
        let inner = Arc::new(Passthrough::default());
        let host = RelayAssetStudioHost::new(Arc::clone(&inner) as Arc<dyn ForwarderHost>);
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("mate");
        let ClientCommand::PluginCall(mut plugin_call) =
            call("listProjects", serde_json::json!({}))
        else {
            panic!("a plugin call")
        };
        plugin_call.plugin_id = "some-other-plugin".to_string();
        host.handle(ClientCommand::PluginCall(plugin_call), &caller)
            .await;
        assert_eq!(*inner.seen.lock().unwrap(), vec!["plugin.call".to_string()]);
        assert!(
            wire.events().is_empty(),
            "the decorator answered nothing of its own for a plugin it does not own"
        );
    }

    #[tokio::test]
    async fn everything_that_is_not_a_studio_call_still_reaches_the_inner_host() {
        let inner = Arc::new(Passthrough::default());
        let host = RelayAssetStudioHost::new(Arc::clone(&inner) as Arc<dyn ForwarderHost>);
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("mate");

        host.handle(
            ClientCommand::SessionList(cadre_protocol::generated::SessionList {
                r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
            }),
            &caller,
        )
        .await;
        assert_eq!(
            *inner.seen.lock().unwrap(),
            vec!["session.list".to_string()]
        );
        assert!(wire.events().is_empty());
    }
}
