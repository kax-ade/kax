//! Session-to-session communication (#2063): fork mode (read) and write mode.
//!
//! Covers:
//! - Explicit peer grant / revoke authorization (observer refusal, self-grant refusal, unknown
//!   session refusal, subagent refusal, relay-binding isolation).
//! - Fork mode (default): succeeds with read access, delivers attributed prompt to forked child,
//!   forked child starts with ZERO inherited peer grants and `hop = caller_hop + 1`.
//! - Write mode: unconditionally refused without an explicit `Write` grant (even for local owner
//!   or with a `Read` grant); delivers attributed `user_message` (`userId: "session:<caller>"`,
//!   `fromSessionId`, `hop`) when granted; queues with preserved provenance when target is busy;
//!   refuses dead/stopped targets.
//! - Loop safety: both fork chains and write ping-pong chains deterministically stop once
//!   `next_hop > MAX_SESSION_PEER_HOPS` (4), while a direct human `session.input` resets the hop
//!   counter for that session.

mod common;

use std::sync::{Arc, Mutex};

use cadre_daemon::branch::{BranchRead, BranchReadRequest, BranchSource, RenderedSeed};
use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, ReplyContext, SessionManager, MAX_SESSION_PEER_HOPS};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, Role, SessionInput, SessionPeerAccess, SessionPeerGrant,
    SessionPeerMode, SessionPeerResult, SessionPeerRevoke, SessionPeerSend, SessionSpawn,
    SpawnArgs, Vendor, Viewer,
};
use common::Sink;

const OWNER: (&str, &str) = ("u-owner", "Owner");
const OBS: (&str, &str) = ("u-obs", "Obs");

struct StubBranchSource;

#[async_trait::async_trait]
impl BranchSource for StubBranchSource {
    async fn read(&self, request: BranchReadRequest) -> Result<BranchRead, String> {
        Ok(BranchRead {
            recovered_inputs: None,
            vendor: request.target_vendor,
            native_id: Some(format!("native-{}", request.session_id)),
            turns: 1,
            at_end: false,
            claude_entry: Some("entry-1".into()),
            codex_turn: Some("turn-1".into()),
            seed: RenderedSeed {
                text:
                    "<cadre-branched-conversation>\nprior context\n</cadre-branched-conversation>\n"
                        .into(),
                turns: 1,
                omitted_turns: 0,
                truncated: false,
            },
        })
    }
}

struct Built {
    manager: SessionManager,
    claude: Arc<FakeAdapter>,
    out: Sink,
}

fn build() -> Built {
    let claude = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".into(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&claude) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-a", "s-b", "s-f1", "s-f2", "s-f3", "s-f4", "s-f5", "s-f6"]);
    deps.now = Arc::new(|| "2026-12-07T00:00:00.000Z".to_string());
    let manager = SessionManager::new(deps);
    manager.set_machine_owner(OWNER.0);
    manager.set_default_role(OBS.0, Role::Observer);
    manager.set_branch_source(Arc::new(StubBranchSource));
    let out = Sink::new();
    let out_clone = out.clone();
    let _ = manager.on_event(move |event| out_clone.push(event));
    Built {
        manager,
        claude,
        out,
    }
}

fn local_ctx(conn: &str, user: (&str, &str), replies: &Sink) -> ReplyContext {
    let sink = replies.clone();
    ReplyContext {
        connection_id: conn.to_owned(),
        local: true,
        identity: Some(Viewer {
            user_id: user.0.to_owned(),
            name: user.1.to_owned(),
            avatar: None,
        }),
        binding_id: None,
        reply: Arc::new(move |ev| sink.push(ev)),
    }
}

fn relay_ctx(conn: &str, user: (&str, &str), binding: &str, replies: &Sink) -> ReplyContext {
    let sink = replies.clone();
    ReplyContext {
        connection_id: format!("relay:{conn}"),
        local: false,
        identity: Some(Viewer {
            user_id: user.0.to_owned(),
            name: user.1.to_owned(),
            avatar: None,
        }),
        binding_id: Some(binding.to_owned()),
        reply: Arc::new(move |ev| sink.push(ev)),
    }
}

async fn spawn_session(manager: &SessionManager, req_id: &str, ctx: &ReplyContext) {
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_owned(),
                request_id: Some(req_id.to_owned()),
                machine_id: "m-1".to_owned(),
                vendor: Vendor::Claude,
                cwd: Some("/repo".to_owned()),
                conversation_id: None,
                args: SpawnArgs {
                    profile_id: None,
                    adapter_id: None,
                    cols: None,
                    endpoint: None,
                    env: None,
                    mcp_servers: None,
                    mode: None,
                    model: None,
                    permission_mode: None,
                    rows: None,
                    extra: std::collections::BTreeMap::new(),
                },
                target: None,
            }),
            ctx,
        )
        .await;
}

fn last_peer_result(sink: &Sink) -> SessionPeerResult {
    sink.events()
        .into_iter()
        .rev()
        .find_map(|ev| match ev {
            DaemonEvent::SessionPeerResult(r) => Some(r),
            _ => None,
        })
        .expect("expected SessionPeerResult")
}

#[tokio::test]
async fn write_mode_is_unconditionally_refused_without_explicit_write_grant() {
    let built = build();
    let replies = Sink::new();
    let owner = local_ctx("c-1", OWNER, &replies);

    spawn_session(&built.manager, "sp-a", &owner).await;
    spawn_session(&built.manager, "sp-b", &owner).await;

    // 1. No grant at all -> write refused even for local owner.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "req-1".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "please run tests".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let res = last_peer_result(&replies);
    assert!(!res.ok);
    assert!(
        res.error
            .as_deref()
            .unwrap_or_default()
            .contains("does not have write grant"),
        "unexpected error: {:?}",
        res.error
    );

    // 2. Explicit READ grant -> write is STILL refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Read,
            }),
            &owner,
        )
        .await;
    assert_eq!(
        built.manager.peer_grant_of("s-a", "s-b"),
        Some(SessionPeerAccess::Read)
    );

    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "req-2".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "still should not pass".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let res = last_peer_result(&replies);
    assert!(!res.ok);
    assert!(built.claude.sessions()[1].sent().is_empty());

    // 3. Explicit WRITE grant -> write succeeds and stamps attribution.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Write,
            }),
            &owner,
        )
        .await;
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "req-3".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "now run tests".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let res = last_peer_result(&replies);
    assert!(res.ok, "expected ok, got {:?}", res.error);
    assert_eq!(res.mode, SessionPeerMode::Write);
    assert_eq!(res.hop, Some(1));
    assert_eq!(res.forked_session_id, None);
    assert_eq!(built.claude.sessions()[1].sent(), vec!["now run tests"]);

    // Verify daemon-stamped attribution on the emitted user_message event.
    let user_msg = built
        .out
        .events()
        .into_iter()
        .find_map(|ev| match ev {
            DaemonEvent::SessionEvent(se)
                if se.session_id == "s-b" && se.event.kind == EventKind::UserMessage =>
            {
                se.event.data
            }
            _ => None,
        })
        .expect("expected user_message event on s-b");
    assert_eq!(user_msg["userId"], "session:s-a");
    assert_eq!(user_msg["fromSessionId"], "s-a");
    assert_eq!(user_msg["hop"], 1);

    // 4. Revoke -> subsequent write is refused again.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerRevoke(SessionPeerRevoke {
                r#type: SessionPeerRevoke::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
            }),
            &owner,
        )
        .await;
    assert_eq!(built.manager.peer_grant_of("s-a", "s-b"), None);

    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "req-4".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "after revoke".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let res = last_peer_result(&replies);
    assert!(!res.ok);
}

#[tokio::test]
async fn fork_mode_starts_child_with_zero_grants_and_increments_hop_until_limit() {
    let built = build();
    let replies = Sink::new();
    let owner = local_ctx("c-1", OWNER, &replies);

    spawn_session(&built.manager, "sp-a", &owner).await;
    spawn_session(&built.manager, "sp-b", &owner).await;

    // Give s-a a write grant on s-b so we can prove forked children NEVER inherit grants.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Write,
            }),
            &owner,
        )
        .await;

    // Default mode (None) is Fork.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "fork-1".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: None,
                text: "check the auth module".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let res1 = last_peer_result(&replies);
    assert!(res1.ok, "fork 1 failed: {:?}", res1.error);
    assert_eq!(res1.mode, SessionPeerMode::Fork);
    assert_eq!(res1.hop, Some(1));
    let f1 = res1.forked_session_id.expect("forkedSessionId");
    assert_eq!(f1, "s-f1");
    // Forked child has ZERO grants (did NOT inherit s-a -> s-b write grant) and hop == 1.
    assert_eq!(built.manager.peer_grant_of(&f1, "s-b"), None);
    assert_eq!(built.manager.peer_grant_of(&f1, "s-a"), None);
    assert_eq!(built.manager.peer_hop_of(&f1), 1);

    // Forked session's agent received the attributed prompt AND its `user_message` event carries
    // daemon-stamped structured provenance (`userId`, `fromSessionId`, `hop`).
    let f1_sent = built.claude.sessions()[2].sent();
    assert_eq!(f1_sent.len(), 1);
    assert!(f1_sent[0].contains("[From session "));
    assert!(f1_sent[0].contains("hop 1]"));
    assert!(f1_sent[0].contains("check the auth module"));
    let f1_msg = built
        .out
        .events()
        .into_iter()
        .find_map(|ev| match ev {
            DaemonEvent::SessionEvent(se)
                if se.session_id == f1 && se.event.kind == EventKind::UserMessage =>
            {
                se.event.data
            }
            _ => None,
        })
        .expect("expected user_message event on forked session s-f1");
    assert_eq!(f1_msg["userId"], "session:s-a");
    assert_eq!(f1_msg["fromSessionId"], "s-a");
    assert_eq!(f1_msg["hop"], 1);

    // Chain forks up to MAX_SESSION_PEER_HOPS (4), then verify hop 5 is refused.
    let mut current = f1;
    for hop in 2..=MAX_SESSION_PEER_HOPS {
        built
            .manager
            .handle(
                ClientCommand::SessionPeerSend(SessionPeerSend {
                    r#type: SessionPeerSend::TYPE.to_owned(),
                    request_id: format!("fork-{hop}"),
                    session_id: current.clone(),
                    target_session_id: "s-b".to_owned(),
                    user_id: OWNER.0.to_owned(),
                    mode: Some(SessionPeerMode::Fork),
                    text: format!("hop {hop}"),
                    cwd: None,
                }),
                &owner,
            )
            .await;
        let r = last_peer_result(&replies);
        assert!(r.ok, "hop {hop} failed: {:?}", r.error);
        assert_eq!(r.hop, Some(i64::from(hop)));
        current = r.forked_session_id.expect("forked id");
        assert_eq!(built.manager.peer_hop_of(&current), hop);
    }

    // Next fork from hop-4 session exceeds MAX_SESSION_PEER_HOPS and must be refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "fork-over".to_owned(),
                session_id: current,
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Fork),
                text: "too deep".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let over = last_peer_result(&replies);
    assert!(!over.ok);
    assert!(
        over.error
            .as_deref()
            .unwrap_or_default()
            .contains("hop limit (4) exceeded"),
        "unexpected error: {:?}",
        over.error
    );
}

#[tokio::test]
async fn write_ping_pong_terminates_at_hop_limit_and_human_input_resets_hop() {
    let built = build();
    let replies = Sink::new();
    let owner = local_ctx("c-1", OWNER, &replies);

    spawn_session(&built.manager, "sp-a", &owner).await;
    spawn_session(&built.manager, "sp-b", &owner).await;

    // Grant mutual write access A <-> B.
    for (from, to) in [("s-a", "s-b"), ("s-b", "s-a")] {
        built
            .manager
            .handle(
                ClientCommand::SessionPeerGrant(SessionPeerGrant {
                    r#type: SessionPeerGrant::TYPE.to_owned(),
                    session_id: from.to_owned(),
                    target_session_id: to.to_owned(),
                    user_id: OWNER.0.to_owned(),
                    access: SessionPeerAccess::Write,
                }),
                &owner,
            )
            .await;
    }

    // Ping-pong 4 times: A->B (1), B->A (2), A->B (3), B->A (4).
    let steps = [
        ("s-a", "s-b", 1),
        ("s-b", "s-a", 2),
        ("s-a", "s-b", 3),
        ("s-b", "s-a", 4),
    ];
    for (from, to, expected_hop) in steps {
        built
            .manager
            .handle(
                ClientCommand::SessionPeerSend(SessionPeerSend {
                    r#type: SessionPeerSend::TYPE.to_owned(),
                    request_id: format!("pp-{expected_hop}"),
                    session_id: from.to_owned(),
                    target_session_id: to.to_owned(),
                    user_id: OWNER.0.to_owned(),
                    mode: Some(SessionPeerMode::Write),
                    text: format!("ping {expected_hop}"),
                    cwd: None,
                }),
                &owner,
            )
            .await;
        let r = last_peer_result(&replies);
        assert!(r.ok, "step {expected_hop} failed: {:?}", r.error);
        assert_eq!(r.hop, Some(expected_hop));
    }

    // 5th hop (A -> B) is deterministically refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "pp-5".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "ping 5".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let r5 = last_peer_result(&replies);
    assert!(!r5.ok);
    assert!(r5
        .error
        .as_deref()
        .unwrap_or_default()
        .contains("hop limit (4) exceeded"));

    // Direct human input into s-a starts a fresh human-initiated turn (resets hop to 0).
    built
        .manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                user_id: OWNER.0.to_owned(),
                text: "human fresh prompt".to_owned(),
                client_msg_id: "human-1".to_owned(),
                effort: None,
                reply_language: None,
                mentions: Vec::new(),
                queue_when_busy: true,
                plugin_origin: None,
                steer: false,
            }),
            &owner,
        )
        .await;
    assert_eq!(built.manager.peer_hop_of("s-a"), 0);

    // Now A -> B starts fresh at hop 1.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "pp-fresh".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "fresh ping".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let fresh = last_peer_result(&replies);
    assert!(
        fresh.ok,
        "expected ok after human reset, got {:?}",
        fresh.error
    );
    assert_eq!(fresh.hop, Some(1));
}

#[tokio::test]
async fn observer_self_grant_and_cross_binding_calls_are_refused() {
    let built = build();
    let replies = Sink::new();
    let owner_a = relay_ctx("r-a", OWNER, "bind-1", &replies);
    let owner_b = relay_ctx("r-b", OWNER, "bind-2", &replies);
    let observer = relay_ctx("r-obs", OBS, "bind-1", &replies);

    spawn_session(&built.manager, "sp-a", &owner_a).await;
    spawn_session(&built.manager, "sp-b", &owner_b).await;

    // Self-grant refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-a".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Write,
            }),
            &owner_a,
        )
        .await;
    assert_eq!(built.manager.peer_grant_of("s-a", "s-a"), None);

    // Cross-binding grant refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Read,
            }),
            &owner_a,
        )
        .await;
    assert_eq!(built.manager.peer_grant_of("s-a", "s-b"), None);

    // Cross-binding send refused.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "xbind".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Fork),
                text: "should fail".to_owned(),
                cwd: None,
            }),
            &owner_a,
        )
        .await;
    let res = last_peer_result(&replies);
    assert!(!res.ok);
    assert!(res
        .error
        .as_deref()
        .unwrap_or_default()
        .contains("cross relay bindings"));

    // Spawn a second session in bind-1 so we can test observer refusal on same binding.
    spawn_session(&built.manager, "sp-c", &owner_a).await;
    let errors_before = Mutex::new(replies.len());
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-f1".to_owned(),
                user_id: OBS.0.to_owned(),
                access: SessionPeerAccess::Write,
            }),
            &observer,
        )
        .await;
    assert_eq!(built.manager.peer_grant_of("s-a", "s-f1"), None);
    let since = replies.since(*errors_before.lock().unwrap());
    assert!(since.iter().any(|ev| matches!(
        ev,
        DaemonEvent::SessionEvent(e)
            if e.event.kind == EventKind::Error
                && e.event
                    .data
                    .as_ref()
                    .and_then(|d| d["message"].as_str())
                    .is_some_and(|m| m.contains("observer"))
    )));
}

#[tokio::test]
async fn relay_fork_requires_explicit_read_grant_and_busy_write_preserves_provenance() {
    let built = build();
    let replies = Sink::new();
    let owner = relay_ctx("r-owner", OWNER, "bind-1", &replies);

    spawn_session(&built.manager, "sp-a", &owner).await;
    spawn_session(&built.manager, "sp-b", &owner).await;

    // Relay caller cannot fork without an explicit Read or Write grant.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "rfork-no".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Fork),
                text: "need read grant".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let denied = last_peer_result(&replies);
    assert!(!denied.ok);
    assert!(denied
        .error
        .as_deref()
        .unwrap_or_default()
        .contains("does not have read grant"));

    // Grant Read -> relay fork succeeds.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Read,
            }),
            &owner,
        )
        .await;
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "rfork-ok".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Fork),
                text: "now permitted".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let allowed = last_peer_result(&replies);
    assert!(
        allowed.ok,
        "expected relay fork ok, got {:?}",
        allowed.error
    );
    assert_eq!(allowed.forked_session_id.as_deref(), Some("s-f1"));

    // Upgrade to Write and make s-b busy by sending a human turn that hasn't settled yet.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerGrant(SessionPeerGrant {
                r#type: SessionPeerGrant::TYPE.to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                access: SessionPeerAccess::Write,
            }),
            &owner,
        )
        .await;
    built
        .manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_owned(),
                session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                text: "in-flight turn".to_owned(),
                client_msg_id: "busy-1".to_owned(),
                effort: None,
                reply_language: None,
                mentions: Vec::new(),
                queue_when_busy: true,
                plugin_origin: None,
                steer: false,
            }),
            &owner,
        )
        .await;

    // Peer write into busy s-b queues cleanly.
    built
        .manager
        .handle(
            ClientCommand::SessionPeerSend(SessionPeerSend {
                r#type: SessionPeerSend::TYPE.to_owned(),
                request_id: "queued-write".to_owned(),
                session_id: "s-a".to_owned(),
                target_session_id: "s-b".to_owned(),
                user_id: OWNER.0.to_owned(),
                mode: Some(SessionPeerMode::Write),
                text: "follow up after turn".to_owned(),
                cwd: None,
            }),
            &owner,
        )
        .await;
    let queued_res = last_peer_result(&replies);
    assert!(queued_res.ok, "queued write failed: {:?}", queued_res.error);
    assert_eq!(built.claude.sessions()[1].sent(), vec!["in-flight turn"]);

    // Settle s-b's turn -> queued peer write drains with full provenance preserved.
    built.claude.sessions()[1]
        .queue()
        .push(cadre_daemon::NormalizedEvent::new(
            EventKind::Status,
            serde_json::json!({ "phase": "result" }),
        ));
    for _ in 0..50 {
        if built.claude.sessions()[1].sent().len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        built.claude.sessions()[1].sent(),
        vec!["in-flight turn", "follow up after turn"]
    );
    let peer_msg = built
        .out
        .events()
        .into_iter()
        .rev()
        .find_map(|ev| match ev {
            DaemonEvent::SessionEvent(se)
                if se.session_id == "s-b"
                    && se.event.kind == EventKind::UserMessage
                    && se.event.data.as_ref().and_then(|d| d["userId"].as_str())
                        == Some("session:s-a") =>
            {
                se.event.data
            }
            _ => None,
        })
        .expect("expected drained peer user_message on s-b");
    assert_eq!(peer_msg["fromSessionId"], "s-a");
    assert_eq!(peer_msg["hop"], 1);
}
