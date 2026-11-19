//! Native subagents: the agent's own children, adopted by discovery as read-only sessions linked to
//! their parent (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.1-2.2).
//!
//! The daemon's whole contribution is three rules, and each is one test here: a child mirror carries
//! its parent (resolved from a native id to a session id when the parent is CADRE's own), every
//! route that would execute a child - awaken, take-over, input into a dead session - is refused with
//! the sentence that says where to steer, and a child is otherwise a mirror like any other.

mod common;

use cadre_daemon::{AgentAdapter, MirrorParent, SpawnOptions};
use cadre_protocol::generated::SessionStatus;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionInput, SessionLifecycleChange, SessionSummary,
    SessionTakeover, Vendor,
};
use common::{ctx, Harness, HarnessOptions};

const ALICE: (&str, &str) = ("u-a", "Alice");

fn mirror_factory(
    adapter: std::sync::Arc<cadre_daemon::testing::FakeAdapter>,
) -> cadre_daemon::MirrorFactory {
    std::sync::Arc::new(move |_offset| {
        let adapter = adapter.clone();
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

/// What discovery does for a transcript it located: register a deferred mirror, with or without a
/// parent. The ids are the shapes the locators produce - a Claude child is `agent-<agentId>`, a Codex
/// child is its own thread uuid.
fn register(h: &Harness, session_id: &str, vendor: Vendor, parent: Option<MirrorParent>) {
    h.manager.register_deferred_mirror(
        session_id,
        "local",
        vendor,
        "/repo",
        mirror_factory(h.adapter.clone()),
        Some(session_id.to_string()),
        None,
        None,
        None,
        parent,
        SessionStatus::Running,
    );
}

/// `common::spawn_command`, for Codex: the parent has to be the child's vendor for the link to hold.
fn codex_spawn() -> ClientCommand {
    match common::spawn_command() {
        ClientCommand::SessionSpawn(mut spawn) => {
            spawn.vendor = Vendor::Codex;
            ClientCommand::SessionSpawn(spawn)
        }
        other => other,
    }
}

fn listed(h: &Harness, session_id: &str) -> SessionSummary {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == session_id)
        .expect("listed")
}

fn created(h: &Harness, session_id: &str) -> SessionSummary {
    h.out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionLifecycle(l)
                if l.session_id == session_id && l.change == SessionLifecycleChange::Created =>
            {
                Some(l.summary)
            }
            _ => None,
        })
        .next_back()
        .expect("a created lifecycle")
}

fn takeover(session_id: &str) -> ClientCommand {
    ClientCommand::SessionTakeover(SessionTakeover {
        r#type: SessionTakeover::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: ALICE.0.to_string(),
        client_msg_id: "c-1".to_string(),
        force: false,
        kill: false,
    })
}

fn input(session_id: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: ALICE.0.to_string(),
        text: "please also check the tests".to_string(),
        client_msg_id: "m-1".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

#[tokio::test]
async fn a_claude_child_carries_its_parent_and_the_call_that_started_it() {
    let h = Harness::build(HarnessOptions::default());
    register(&h, "751251ea-f9d5", Vendor::Claude, None);
    register(
        &h,
        "agent-ac56136c1a1f86095",
        Vendor::Claude,
        Some(MirrorParent {
            native_id: "751251ea-f9d5".into(),
            tool_call_id: Some("toolu_01HhCM".into()),
            subagent_path: None,
        }),
    );

    let child = created(&h, "agent-ac56136c1a1f86095");
    // A Claude child names its parent's Claude session id, which is the mirror parent's session id.
    assert_eq!(child.parent_session_id.as_deref(), Some("751251ea-f9d5"));
    assert_eq!(child.parent_tool_call_id.as_deref(), Some("toolu_01HhCM"));
    assert_eq!(
        listed(&h, "agent-ac56136c1a1f86095")
            .parent_session_id
            .as_deref(),
        Some("751251ea-f9d5")
    );
    // The parent is not itself a child.
    assert_eq!(created(&h, "751251ea-f9d5").parent_session_id, None);
}

/// A Codex child names a *thread* id. A CADRE-spawned Codex session has a session id of its own and
/// the thread id on its live agent, so the child is filed under the session, not under an id the
/// roster does not list.
#[tokio::test]
async fn a_codex_child_of_a_cadre_spawned_parent_resolves_to_the_parents_session_id() {
    use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
    use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
    use common::Sink;

    // The fake adapter reports this as the thread id Codex minted for the spawned session.
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        vendor: Some(Vendor::Codex),
        vendor_session_id: Some("019ed046-2634-79a1-b736-265fc47c7168".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(std::sync::Arc::new(registry));
    deps.new_id = seq_ids(&["s-cadre"]);
    deps.now = std::sync::Arc::new(|| common::T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    manager
        .handle(codex_spawn(), &ctx("conn", Some(ALICE), &out))
        .await;
    let parent = manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-cadre");
    assert!(
        parent.is_some(),
        "the parent is listed under CADRE's id, not the thread's"
    );

    manager.register_deferred_mirror(
        "019ed048-1212-75e2-b6b0-7417d7c26b7f",
        "local",
        Vendor::Codex,
        "/repo",
        mirror_factory(adapter),
        Some("019ed048-1212-75e2-b6b0-7417d7c26b7f".to_string()),
        None,
        None,
        None,
        Some(MirrorParent {
            native_id: "019ed046-2634-79a1-b736-265fc47c7168".into(),
            tool_call_id: None,
            subagent_path: None,
        }),
        SessionStatus::Running,
    );

    let child = manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "019ed048-1212-75e2-b6b0-7417d7c26b7f")
        .expect("the child is listed");
    assert_eq!(child.parent_session_id.as_deref(), Some("s-cadre"));
    assert_eq!(child.parent_tool_call_id, None);
    manager.stop_all().await;
}

/// A parent nothing here knows resolves to itself: a mirror parent's session id *is* its native id.
#[tokio::test]
async fn an_unknown_parent_id_is_kept_as_given() {
    let h = Harness::build(HarnessOptions::default());
    register(
        &h,
        "child-1",
        Vendor::Codex,
        Some(MirrorParent {
            native_id: "t-parent".into(),
            tool_call_id: None,
            subagent_path: None,
        }),
    );
    assert_eq!(
        listed(&h, "child-1").parent_session_id.as_deref(),
        Some("t-parent")
    );
}

/// …and the resolution follows the roster rather than the moment of registration: a child adopted
/// before its CADRE-spawned parent lists under the thread id until the parent registers, and under
/// the parent's session id from then on. (Raised by an independent review.)
#[tokio::test]
async fn a_child_adopted_before_its_parent_is_re_filed_when_the_parent_registers() {
    use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
    use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
    use common::Sink;

    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        vendor: Some(Vendor::Codex),
        vendor_session_id: Some("t-parent".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(std::sync::Arc::new(registry));
    deps.new_id = seq_ids(&["s-cadre"]);
    deps.now = std::sync::Arc::new(|| common::T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));

    // The child first, naming a thread nothing lists yet.
    manager.register_deferred_mirror(
        "t-child",
        "local",
        Vendor::Codex,
        "/repo",
        mirror_factory(adapter.clone()),
        Some("t-child".to_string()),
        None,
        None,
        None,
        Some(MirrorParent {
            native_id: "t-parent".into(),
            tool_call_id: None,
            subagent_path: None,
        }),
        SessionStatus::Running,
    );
    let child = |m: &SessionManager| {
        m.list_session_summaries()
            .into_iter()
            .find(|s| s.session_id == "t-child")
            .unwrap()
    };
    assert_eq!(
        child(&manager).parent_session_id.as_deref(),
        Some("t-parent")
    );

    // Then the parent, whose live agent reports that thread id.
    manager
        .handle(codex_spawn(), &ctx("conn", Some(ALICE), &out))
        .await;
    assert_eq!(
        child(&manager).parent_session_id.as_deref(),
        Some("s-cadre"),
        "re-filed on the next emit"
    );
    manager.stop_all().await;
}

/// Every route that would execute a child ends in `awaken`, and `awaken` refuses a child by name -
/// for a native vendor too, which the take-over gate beside it would have let through.
#[tokio::test]
async fn a_child_cannot_be_taken_over_or_written_to() {
    let h = Harness::build(HarnessOptions::default());
    register(&h, "p-1", Vendor::Claude, None);
    register(
        &h,
        "agent-x",
        Vendor::Claude,
        Some(MirrorParent {
            native_id: "p-1".into(),
            tool_call_id: None,
            subagent_path: None,
        }),
    );
    let owner = ctx("conn", Some(ALICE), &h.out);
    h.out.clear();

    h.manager.handle(takeover("agent-x"), &owner).await;
    let refusals = h.out.errors();
    assert_eq!(refusals.len(), 1, "{refusals:?}");
    assert!(refusals[0].contains("subagent"), "{refusals:?}");
    assert!(
        refusals[0].contains("parent chat"),
        "the refusal says where to steer: {refusals:?}"
    );
    assert_eq!(h.adapter.starts().len(), 0, "nothing was started");

    h.out.clear();
    h.manager.handle(input("agent-x"), &owner).await;
    assert!(
        h.out.errors().iter().any(|e| e.contains("subagent")),
        "{:?}",
        h.out.errors()
    );
    assert_eq!(h.adapter.starts().len(), 0);

    // The parent, a mirror like any other, is still adoptable - the gate is on the child alone.
    h.out.clear();
    h.manager.handle(takeover("p-1"), &owner).await;
    assert!(
        !h.out.errors().iter().any(|e| e.contains("subagent")),
        "{:?}",
        h.out.errors()
    );
}
