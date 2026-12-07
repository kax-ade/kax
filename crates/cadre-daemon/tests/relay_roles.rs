//! Issue #867: the machine-level share role gates every session write that arrives over the relay.
//!
//! The session-scoped gates are phrased `effective_role(..) == Observer`, and `effective_role`
//! answers `collaborator` for an id it has never heard of. That default is right for the machine's
//! own user on a loopback socket and wrong for a relay principal, whose access is whatever the
//! relay's lattice said (mirrored into `machine_role_for`). These tests pin both halves: a relay
//! observer, a relay stranger and a revoked user are refused; a relay collaborator and the machine's
//! owner are allowed, with launch-shaping spawn fields reserved to the owner.

mod common;

use cadre_protocol::generated::{ClientCommand, Role};
use common::{ctx, quiet_ctx, spawn_command, Harness, HarnessOptions, Sink};
use serde_json::json;

const OWNER: (&str, &str) = ("u-owner", "Owner");
const COLLAB: (&str, &str) = ("u-collab", "Collab");
const OBS: (&str, &str) = ("u-obs", "Obs");
const STRANGER: (&str, &str) = ("u-stranger", "Stranger");

const NOT_SHARED: &str = "this machine is not shared with you, so you cannot change anything on it";

fn relay(user: (&str, &str), sink: &Sink) -> cadre_daemon::ReplyContext {
    ctx(&format!("relay:m1:{}", user.0), Some(user), sink)
}

/// A harness whose machine is owned by `u-owner` and shared with a collaborator and an observer, as
/// the forwarder would leave it after `refresh_grantees`.
fn shared() -> Harness {
    let h = Harness::build(HarnessOptions {
        session_ids: vec!["s-1", "s-2", "s-3"],
        ..HarnessOptions::default()
    });
    h.manager.set_machine_owner(OWNER.0);
    h.manager.set_default_role(COLLAB.0, Role::Collaborator);
    h.manager.set_default_role(OBS.0, Role::Observer);
    h
}

fn spawn_with(args: serde_json::Value) -> ClientCommand {
    let ClientCommand::SessionSpawn(mut spawn) = spawn_command() else {
        unreachable!()
    };
    let mut merged = serde_json::to_value(&spawn.args).unwrap();
    for (key, value) in args.as_object().unwrap() {
        merged[key] = value.clone();
    }
    spawn.args = serde_json::from_value(merged).unwrap();
    ClientCommand::SessionSpawn(spawn)
}

// ------------------------------------------------------------------ spawn

#[tokio::test]
async fn a_relay_observer_cannot_start_an_agent() {
    let h = shared();
    let replies = Sink::new();
    h.manager
        .handle(spawn_command(), &relay(OBS, &replies))
        .await;
    assert!(h.adapter.starts().is_empty(), "adapter.start must not run");
    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );
    assert!(h.manager.list_sessions().is_empty());
}

/// No role is a refusal, never the `collaborator` default an unknown id gets session-side — and
/// the refusal answers the spawn by its `requestId`, as every other spawn refusal does.
#[tokio::test]
async fn a_relay_principal_with_no_role_cannot_start_an_agent() {
    let h = shared();
    let replies = Sink::new();
    let ClientCommand::SessionSpawn(mut spawn) = spawn_command() else {
        unreachable!()
    };
    spawn.request_id = Some("req-7".to_string());
    h.manager
        .handle(
            ClientCommand::SessionSpawn(spawn),
            &relay(STRANGER, &replies),
        )
        .await;
    assert!(h.adapter.starts().is_empty());
    assert!(
        replies.error_text().contains("cannot start an agent"),
        "{}",
        replies.error_text()
    );
    let answered: Vec<Option<String>> = replies
        .session_events(cadre_protocol::generated::EventKind::Error)
        .into_iter()
        .map(|event| event.request_id)
        .collect();
    assert_eq!(answered, vec![Some("req-7".to_string())]);
}

#[tokio::test]
async fn a_revoked_sharee_cannot_start_an_agent() {
    let h = shared();
    h.manager.revoke_default_role(COLLAB.0);
    let replies = Sink::new();
    h.manager
        .handle(spawn_command(), &relay(COLLAB, &replies))
        .await;
    assert!(h.adapter.starts().is_empty());
    assert!(replies.error_text().contains("not shared with you"));
}

/// An unstamped relay frame carries no identity, and therefore no role.
#[tokio::test]
async fn a_relay_context_without_an_identity_cannot_start_an_agent() {
    let h = shared();
    let replies = Sink::new();
    h.manager
        .handle(spawn_command(), &ctx("relay:m1", None, &replies))
        .await;
    assert!(h.adapter.starts().is_empty());
}

/// What the desktop app sends — a model, a permission mode, and the project the session is filed
/// under — is a collaborator's to send.
#[tokio::test]
async fn a_relay_collaborator_can_start_an_agent_with_what_the_desktop_app_sends() {
    let h = shared();
    let replies = Sink::new();
    h.manager
        .handle(
            spawn_with(json!({
                "model": "opus",
                "permissionMode": "bypass",
                "checkoutId": "co-1",
                "orgProjectId": "op-1",
            })),
            &relay(COLLAB, &replies),
        )
        .await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(h.adapter.starts().len(), 1);
}

#[tokio::test]
async fn launch_shaping_spawn_fields_are_refused_for_a_relay_collaborator() {
    for (field, args) in [
        ("args.env", json!({ "env": { "LD_PRELOAD": "/tmp/x.so" } })),
        (
            "args.mcpServers",
            json!({ "mcpServers": { "x": { "type": "stdio", "command": "/bin/sh", "args": [] } } }),
        ),
        (
            "args.endpoint",
            json!({ "endpoint": "https://elsewhere.test" }),
        ),
        ("args.profileId", json!({ "profileId": "owner-profile" })),
        ("args.cliArgs", json!({ "cliArgs": ["--verbose"] })),
        (
            "args.pathToClaudeCodeExecutable",
            json!({ "pathToClaudeCodeExecutable": "/tmp/evil" }),
        ),
    ] {
        let h = shared();
        let replies = Sink::new();
        h.manager
            .handle(spawn_with(args), &relay(COLLAB, &replies))
            .await;
        assert!(
            h.adapter.starts().is_empty(),
            "{field}: a collaborator's spawn must not start"
        );
        assert!(
            replies.error_text().contains(field),
            "{field}: the refusal names the field: {}",
            replies.error_text()
        );
    }
}

#[tokio::test]
async fn the_machine_owner_over_the_relay_may_set_launch_shaping_fields() {
    let h = shared();
    let replies = Sink::new();
    h.manager
        .handle(
            spawn_with(json!({
                "env": { "FOO": "1" },
                "endpoint": "https://proxy.test",
                "cliArgs": ["--verbose"],
            })),
            &relay(OWNER, &replies),
        )
        .await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(h.adapter.starts().len(), 1);
}

/// The loopback path is the machine's own user and is untouched: no share snapshot, no refusal.
#[tokio::test]
async fn a_local_connection_is_not_subject_to_the_relay_gate() {
    let h = Harness::build(HarnessOptions::default());
    let replies = Sink::new();
    h.manager
        .handle(
            spawn_with(json!({ "env": { "FOO": "1" } })),
            &ctx("c-local", Some(STRANGER), &replies),
        )
        .await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(h.adapter.starts().len(), 1);
}

// ------------------------------------------------- every other session write

/// One of each session write `SessionManager::handle` answers, against `s-1`.
fn session_writes() -> Vec<(&'static str, ClientCommand)> {
    let raw = [
        json!({ "type": "session.setModel", "sessionId": "s-1", "model": "opus" }),
        json!({ "type": "session.setPermissionMode", "sessionId": "s-1", "userId": "x", "mode": "plan" }),
        json!({ "type": "session.rebind", "sessionId": "s-1", "to": { "model": "opus" }, "acceptTier": "T1", "interrupt": false }),
        json!({ "type": "session.input", "sessionId": "s-1", "userId": "x", "text": "hi", "clientMsgId": "m-1" }),
        json!({ "type": "session.interrupt", "sessionId": "s-1", "userId": "x" }),
        json!({ "type": "session.mcp.refresh", "sessionId": "s-1", "userId": "x" }),
        json!({ "type": "session.queue.remove", "sessionId": "s-1", "userId": "x", "queuedId": "q-1" }),
        json!({ "type": "session.queue.clear", "sessionId": "s-1", "userId": "x" }),
        json!({ "type": "session.queue.flush", "sessionId": "s-1", "userId": "x" }),
        json!({ "type": "permission.decision", "sessionId": "s-1", "requestId": "r-1", "userId": "x", "decision": "allow", "scope": "once" }),
        json!({ "type": "question.answer", "sessionId": "s-1", "requestId": "r-1", "userId": "x", "outcome": "skipped", "answers": [] }),
        json!({ "type": "session.rename", "sessionId": "s-1", "name": "mine now" }),
        json!({ "type": "session.setDone", "sessionId": "s-1", "done": true }),
        json!({ "type": "session.keepCopy", "sessionId": "s-1" }),
        json!({ "type": "session.loop.set", "sessionId": "s-1", "prompt": "go", "schedule": { "mode": "interval", "everySeconds": 600 } }),
        json!({ "type": "session.loop.setStatus", "sessionId": "s-1", "status": "paused" }),
        json!({ "type": "session.takeover", "sessionId": "s-1", "userId": "x", "clientMsgId": "m-2", "force": true }),
        json!({ "type": "role.grant", "sessionId": "s-1", "userId": "u-stranger", "role": "owner" }),
        json!({ "type": "turn.acquire", "sessionId": "s-1" }),
        json!({ "type": "pty.input", "sessionId": "s-1", "dataB64": "aGk=" }),
        json!({ "type": "pty.resize", "sessionId": "s-1", "cols": 80, "rows": 24 }),
    ];
    raw.into_iter()
        .map(|value| {
            let name = value["type"].as_str().unwrap().to_string();
            let command: ClientCommand = serde_json::from_value(value)
                .unwrap_or_else(|e| panic!("{name} does not parse: {e}"));
            (Box::leak(name.into_boxed_str()) as &'static str, command)
        })
        .collect()
}

/// A relay principal the machine does not name is refused every session write at the door, with
/// one message — not whatever the collaborator default would have let through.
#[tokio::test]
async fn a_relay_principal_with_no_role_is_refused_every_session_write() {
    for (name, command) in session_writes() {
        let h = shared();
        h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
        h.out.clear();
        let replies = Sink::new();
        h.manager.handle(command, &relay(STRANGER, &replies)).await;
        assert_eq!(
            replies.errors(),
            vec![NOT_SHARED.to_string()],
            "{name}: a stranger must be refused by the relay gate"
        );
        assert!(
            h.adapter.last_session().unwrap().sent().is_empty(),
            "{name}: nothing reached the agent"
        );
        assert_eq!(h.adapter.starts().len(), 1, "{name}: nothing was started");
    }
}

/// The same list for a relay observer: each write is refused by a role gate (either the relay gate
/// or the session's own observer gate), and none reaches the agent.
#[tokio::test]
async fn a_relay_observer_is_refused_every_session_write() {
    for (name, command) in session_writes() {
        let h = shared();
        h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
        h.out.clear();
        let replies = Sink::new();
        h.manager.handle(command, &relay(OBS, &replies)).await;
        let text = format!("{} {}", replies.error_text(), h.out.error_text());
        // `session.setDone` refuses a *running* conversation before it asks who is asking, so on
        // this live session that precondition is the answer; its observer gate is the shared
        // `refuse_observer`, and the stranger case above proves the door in front of it.
        // Likewise `pty.*` stops at "no terminal" on an SDK session (`pty.resize` silently) before
        // its observer gate, which `tests/pty.rs` covers against a real terminal.
        let precondition = (name == "session.setDone" && text.contains("an agent is running"))
            || name.starts_with("pty.");
        assert!(
            text.contains("read-only") || text.contains("only the owner") || precondition,
            "{name}: an observer must be refused by a role gate, got: {text}"
        );
        assert!(
            h.adapter.last_session().unwrap().sent().is_empty(),
            "{name}: nothing reached the agent"
        );
        assert_eq!(
            h.adapter.last_session().unwrap().interrupts(),
            0,
            "{name}: nothing was interrupted"
        );
        assert_eq!(h.adapter.starts().len(), 1, "{name}: nothing was started");
    }
}

/// A relay collaborator still writes: the gate does not overreach.
#[tokio::test]
async fn a_relay_collaborator_can_still_send_input() {
    let h = shared();
    h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
    let replies = Sink::new();
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "session.input", "sessionId": "s-1", "userId": "x",
                "text": "hello", "clientMsgId": "m-1",
            }))
            .unwrap(),
            &relay(COLLAB, &replies),
        )
        .await;
    assert_eq!(replies.errors(), Vec::<String>::new());
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["hello".to_string()]
    );
}

// ------------------------------------------------------------------ rebind

#[tokio::test]
async fn a_relay_collaborator_cannot_rebind_a_session_onto_new_mcp_servers_endpoint_or_profile() {
    for to in [
        json!({ "endpoint": "https://elsewhere.test" }),
        json!({ "mcpServers": { "x": { "type": "stdio", "command": "/bin/sh", "args": [] } } }),
        json!({ "profileId": "owner-profile" }),
    ] {
        let h = shared();
        h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
        let replies = Sink::new();
        h.manager
            .handle(
                serde_json::from_value(json!({
                    "type": "session.rebind", "sessionId": "s-1", "to": to,
                    "acceptTier": "T1", "interrupt": true,
                }))
                .unwrap(),
                &relay(COLLAB, &replies),
            )
            .await;
        assert!(
            replies
                .error_text()
                .contains("only this machine's owner may change"),
            "{to}: {}",
            replies.error_text()
        );
        assert_eq!(h.adapter.starts().len(), 1, "{to}: no relaunch");
        assert_eq!(
            h.adapter.last_session().unwrap().stops(),
            0,
            "{to}: the running agent was not stopped"
        );
    }
}

#[tokio::test]
async fn the_machine_owner_over_the_relay_may_rebind_onto_a_new_endpoint() {
    let h = shared();
    h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
    let replies = Sink::new();
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "session.rebind", "sessionId": "s-1",
                "to": { "endpoint": "https://proxy.test" },
                "acceptTier": "T1", "interrupt": true,
            }))
            .unwrap(),
            &relay(OWNER, &replies),
        )
        .await;
    assert!(
        !replies.error_text().contains("only this machine's owner"),
        "{}",
        replies.error_text()
    );
    assert_eq!(h.adapter.starts().len(), 2, "the T1 relaunched");
}

// ------------------------------------------------------------------ awaken

/// Resuming a conversation nothing is running starts an agent, so it takes the spawn rule: a
/// per-session `collaborator` grant lets a machine observer type into a *live* session, but not
/// start one.
#[tokio::test]
async fn a_machine_observer_with_a_session_grant_cannot_awaken_a_dead_conversation() {
    let h = shared();
    let owner = quiet_ctx("c-local", Some(OWNER));
    h.spawn(&owner).await;
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "role.grant", "sessionId": "s-1", "userId": OBS.0, "role": "collaborator",
            }))
            .unwrap(),
            &owner,
        )
        .await;
    h.adapter.last_session().unwrap().queue().close();
    h.settle().await;
    assert_eq!(
        h.manager.state_of("s-1"),
        cadre_protocol::generated::SessionState::Dead,
        "precondition: the conversation is not running"
    );

    let replies = Sink::new();
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "session.input", "sessionId": "s-1", "userId": "x",
                "text": "wake up", "clientMsgId": "m-1",
            }))
            .unwrap(),
            &relay(OBS, &replies),
        )
        .await;
    h.settle().await;
    assert_eq!(h.adapter.starts().len(), 1, "no second agent was started");
    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );
}

// ------------------------------------------------------------------ restart and resting models

async fn grant_observer_collaborator_on_s1(h: &Harness, owner: &cadre_daemon::ReplyContext) {
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "role.grant", "sessionId": "s-1", "userId": OBS.0, "role": "collaborator",
            }))
            .unwrap(),
            owner,
        )
        .await;
}

/// A T1 restart starts a replacement process, so it takes the rule an awakening does: a
/// per-session grant lets a machine observer type into the running agent, not start another one.
#[tokio::test]
async fn a_machine_observer_with_a_session_grant_cannot_restart_the_agent() {
    let h = shared();
    let owner = quiet_ctx("c-local", Some(OWNER));
    h.spawn(&owner).await;
    grant_observer_collaborator_on_s1(&h, &owner).await;
    let restart = || -> ClientCommand {
        serde_json::from_value(json!({
            "type": "session.rebind", "sessionId": "s-1", "to": { "restart": true },
            "acceptTier": "T1", "interrupt": true,
        }))
        .unwrap()
    };

    let replies = Sink::new();
    h.manager.handle(restart(), &relay(OBS, &replies)).await;
    h.settle().await;
    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );
    assert_eq!(h.adapter.starts().len(), 1, "no replacement agent");
    assert_eq!(
        h.adapter.last_session().unwrap().stops(),
        0,
        "the running agent was not stopped"
    );

    // A machine collaborator may.
    let replies = Sink::new();
    h.manager.handle(restart(), &relay(COLLAB, &replies)).await;
    h.settle().await;
    assert_eq!(
        h.adapter.starts().len(),
        2,
        "the collaborator's T1 relaunched: {}",
        replies.error_text()
    );
}

/// Choosing a model for a resting conversation records it for whoever wakes it next, so it is a
/// write and an observer is refused it — before anything is recorded.
#[tokio::test]
async fn a_relay_observer_cannot_choose_the_model_of_a_resting_conversation() {
    let h = shared();
    h.spawn(&quiet_ctx("c-local", Some(OWNER))).await;
    h.adapter.last_session().unwrap().queue().close();
    h.settle().await;
    assert_eq!(
        h.manager.state_of("s-1"),
        cadre_protocol::generated::SessionState::Dead,
        "precondition: the conversation is resting"
    );
    let model_of = |h: &Harness| {
        h.manager
            .list_session_summaries()
            .into_iter()
            .find(|s| s.session_id == "s-1")
            .and_then(|s| s.model)
    };
    let before = model_of(&h);

    for command in [
        json!({ "type": "session.setModel", "sessionId": "s-1", "model": "chosen-by-observer" }),
        json!({
            "type": "session.rebind", "sessionId": "s-1",
            "to": { "model": "chosen-by-observer" }, "acceptTier": "T0", "interrupt": false,
        }),
    ] {
        let replies = Sink::new();
        h.manager
            .handle(
                serde_json::from_value(command.clone()).unwrap(),
                &relay(OBS, &replies),
            )
            .await;
        assert!(
            replies.error_text().contains("observer role is read-only"),
            "{command}: {}",
            replies.error_text()
        );
        assert_eq!(model_of(&h), before, "{command}: nothing was recorded");
    }

    // A collaborator's choice is still recorded.
    let replies = Sink::new();
    h.manager
        .handle(
            serde_json::from_value(json!({
                "type": "session.setModel", "sessionId": "s-1", "model": "chosen-by-collab",
            }))
            .unwrap(),
            &relay(COLLAB, &replies),
        )
        .await;
    assert_eq!(
        model_of(&h).as_deref(),
        Some("chosen-by-collab"),
        "{}",
        replies.error_text()
    );
}

#[tokio::test]
async fn native_account_authority_uses_trusted_context_despite_unrecognized_payload_fields() {
    for (user, expected) in [(OWNER, true), (COLLAB, false)] {
        let h = shared();
        let replies = Sink::new();
        let mut wire = serde_json::to_value(spawn_command()).unwrap();
        wire["userId"] = serde_json::json!(OWNER.0);
        let command: ClientCommand = serde_json::from_value(wire).unwrap();
        h.manager.handle(command, &relay(user, &replies)).await;
        let starts = h.adapter.starts();
        assert_eq!(starts.len(), 1, "{}", replies.error_text());
        assert_eq!(starts[0].native_account_authorized, expected);
        assert!(
            !starts[0].owner_local,
            "relay ownership must never grant local tools"
        );
        h.manager.stop_all().await;
    }
    let h = shared();
    h.manager
        .handle(spawn_command(), &cadre_daemon::ReplyContext::direct())
        .await;
    assert!(!h.adapter.starts()[0].native_account_authorized);
    h.manager.stop_all().await;

    let h = shared();
    let mut local_socket = quiet_ctx("local-socket", Some(OWNER));
    // Only the trusted host constructs this flag; it is never decoded from a command.
    local_socket.local = true;
    h.manager.handle(spawn_command(), &local_socket).await;
    assert!(h.adapter.starts()[0].native_account_authorized);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_managed_account_restart_is_refused_before_stopping_the_live_agent() {
    use cadre_daemon::{AdapterRegistry, AgentAdapter, AgentSession, Deps, SessionManager};
    use std::sync::Arc;
    struct ProtectedSession(Arc<dyn AgentSession>);
    #[async_trait::async_trait]
    impl AgentSession for ProtectedSession {
        async fn send(&self, text: &str) -> Result<(), cadre_daemon::AgentError> {
            self.0.send(text).await
        }
        async fn respond_permission(
            &self,
            id: &str,
            decision: cadre_daemon::Decision,
            scope: cadre_daemon::ApprovalScope,
            by: Option<cadre_daemon::adapter::ApprovalDecider>,
        ) -> Result<(), cadre_daemon::AgentError> {
            self.0.respond_permission(id, decision, scope, by).await
        }
        async fn stop(&self) -> Result<(), cadre_daemon::AgentError> {
            self.0.stop().await
        }
        async fn wait_for_exit(&self) -> Result<(), cadre_daemon::AgentError> {
            self.0.wait_for_exit().await
        }
        fn requires_native_account_owner(&self) -> bool {
            true
        }
    }
    struct ProtectedAdapter(Arc<cadre_daemon::testing::FakeAdapter>);
    #[async_trait::async_trait]
    impl AgentAdapter for ProtectedAdapter {
        fn id(&self) -> &str {
            self.0.id()
        }
        fn vendor(&self) -> cadre_protocol::generated::Vendor {
            self.0.vendor()
        }
        fn capabilities(&self) -> cadre_daemon::AdapterCapabilities {
            self.0.capabilities()
        }
        async fn start(
            &self,
            opts: cadre_daemon::SpawnOptions,
        ) -> Result<cadre_daemon::StartedAgent, cadre_daemon::AgentError> {
            let mut started = self.0.start(opts).await?;
            started.session = Arc::new(ProtectedSession(started.session));
            Ok(started)
        }
    }
    let adapter =
        cadre_daemon::testing::FakeAdapter::new(cadre_daemon::testing::FakeAdapterOptions {
            id: "fake".into(),
            keep_open: true,
            ..Default::default()
        });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::new(ProtectedAdapter(Arc::clone(&adapter))));
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = cadre_daemon::testing::seq_ids(&["s-1"]);
    let home = tempfile::tempdir().unwrap();
    deps.vendor_home = home.path().to_path_buf();
    let manager = SessionManager::new(deps);
    manager.set_machine_owner(OWNER.0);
    manager.set_default_role(COLLAB.0, Role::Collaborator);
    let replies = Sink::new();
    let mut local = ctx("local", Some(OWNER), &replies);
    local.local = true;
    manager.handle(spawn_command(), &local).await;
    let original = adapter.last_session().unwrap();
    let rebind: ClientCommand = serde_json::from_value(json!({ "type": "session.rebind", "sessionId": "s-1", "to": { "restart": true }, "acceptTier": "T1", "interrupt": true })).unwrap();
    manager
        .handle(rebind.clone(), &relay(COLLAB, &replies))
        .await;
    assert!(
        replies
            .error_text()
            .contains("owner may restart a protected"),
        "{}",
        replies.error_text()
    );
    assert_eq!(
        original.stops(),
        0,
        "a refusal must preserve the running session"
    );
    assert_eq!(adapter.starts().len(), 1);
    manager.handle(rebind, &relay(OWNER, &replies)).await;
    assert_eq!(adapter.starts().len(), 2);
    assert!(adapter.starts()[1].native_account_authorized);
    manager.stop_all().await;
}
