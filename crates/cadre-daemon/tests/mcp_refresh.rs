//! `session.mcp.refresh`, and the restart that stands behind it.
//!
//! The two halves of one feature and they are tested together on purpose: the refresh is only
//! defensible because the refusal it gives on a vendor that cannot be asked twice names something a
//! person can actually do, and the restart is only reachable because `restart: true` is priced.
//! Split across two files, a change that broke the link — a refusal naming a restart that no longer
//! restarts — would leave both files green.
//!
//! Asserted against `FakeSession::mcp_refreshes()`, which is the only witness to whether the vendor
//! was really asked. Every reply here is checked on the *sender's* sink rather than the broadcast
//! one, because a refusal that reached the session's stream would mark a session that is working.

mod common;

use cadre_protocol::generated::{
    ClientCommand, RebindTarget, RebindTier, Role, RoleGrant, SessionMcpRefresh, SessionRebind,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

const SESSION: &str = "s-1";

fn refresh(user: &str) -> ClientCommand {
    ClientCommand::SessionMcpRefresh(SessionMcpRefresh {
        r#type: SessionMcpRefresh::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: user.to_string(),
    })
}

/// A harness whose sessions can — or cannot — be asked for their roster again.
async fn harness(can_refresh_mcp: bool) -> Harness {
    let h = Harness::build(HarnessOptions {
        can_refresh_mcp,
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.out.clear();
    h
}

#[tokio::test]
async fn asks_the_vendor_again_when_the_vendor_can_be_asked() {
    let h = harness(true).await;
    let replies = Sink::new();

    h.manager
        .handle(refresh("u-1"), &ctx("c-1", Some(("u-1", "Ann")), &replies))
        .await;

    assert_eq!(
        h.adapter
            .last_session()
            .expect("one session")
            .mcp_refreshes(),
        1
    );
    assert_eq!(replies.errors(), Vec::<String>::new());
    // Nothing is claimed on the session's own stream: the roster arrives as the `mcp_status` the
    // adapter emits, not as a reply this command invented.
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

/// The claude case, and the reason the panel offers a restart beside the refresh.
///
/// The count is the real assertion. A daemon that answered this from the roster it already held
/// would satisfy any assertion about *events*, because the event it sent would be indistinguishable
/// from a fresh one — only "was the vendor asked" separates the two, and the answer must be no.
#[tokio::test]
async fn refuses_a_vendor_that_reports_its_roster_once_and_names_the_remedy() {
    let h = harness(false).await;
    let replies = Sink::new();

    h.manager
        .handle(refresh("u-1"), &ctx("c-1", Some(("u-1", "Ann")), &replies))
        .await;

    let text = replies.error_text();
    assert!(text.contains("cannot be asked again"), "{text}");
    assert!(
        text.contains("restart"),
        "the refusal must name what would work: {text}"
    );
    assert_eq!(
        h.out.errors(),
        Vec::<String>::new(),
        "a refusal must not mark the transcript"
    );
    h.manager.stop_all().await;
}

/// A re-query mutates nothing, and is still refused for an observer.
///
/// The line is drawn at "makes CADRE talk to somebody else's agent": the request lands on another
/// person's process and the answer is broadcast to everyone watching.
#[tokio::test]
async fn refuses_an_observer_and_does_not_ask_the_agent() {
    let h = harness(true).await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: SESSION.to_string(),
                user_id: "obs".to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    let replies = Sink::new();

    h.manager
        .handle(refresh("obs"), &ctx("c-2", Some(("obs", "Obs")), &replies))
        .await;

    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );
    assert_eq!(
        h.adapter
            .last_session()
            .expect("one session")
            .mcp_refreshes(),
        0
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_an_unknown_session() {
    let h = harness(true).await;
    let replies = Sink::new();

    h.manager
        .handle(
            ClientCommand::SessionMcpRefresh(SessionMcpRefresh {
                r#type: SessionMcpRefresh::TYPE.to_string(),
                session_id: "no-such-session".to_string(),
                user_id: "u-1".to_string(),
            }),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;

    assert!(
        replies.error_text().contains("unknown session"),
        "{}",
        replies.error_text()
    );
    h.manager.stop_all().await;
}

/// A vendor that was asked and could not answer — a `mcpServerStatus/list` that timed out.
///
/// Distinguished from the refusal above by the count: the agent was reached, so the honest report
/// is the vendor's failure rather than "this vendor cannot be asked".
#[tokio::test]
async fn reports_a_vendor_that_was_asked_and_failed() {
    let h = harness(true).await;
    let agent = h.adapter.last_session().expect("one session");
    agent.fail_refresh_mcp("codex did not answer mcpServerStatus/list in time");
    let replies = Sink::new();

    h.manager
        .handle(refresh("u-1"), &ctx("c-1", Some(("u-1", "Ann")), &replies))
        .await;

    assert_eq!(agent.mcp_refreshes(), 1, "the agent was reached");
    let text = replies.error_text();
    assert!(text.contains("could not refresh the MCP servers"), "{text}");
    assert!(
        text.contains("did not answer"),
        "the vendor's own words survive: {text}"
    );
    h.manager.stop_all().await;
}

/// The restart the refusal points at: a target that changes nothing and still starts a process.
///
/// Two starts from one spawn is the whole assertion — before `restart`, a rebind onto the binding a
/// session already had was priced `null` and returned without doing anything, so the remedy the
/// refusal names would have been a button that did nothing at all.
#[tokio::test]
async fn a_restart_rebind_starts_the_agent_again_on_the_same_binding() {
    let h = harness(false).await;
    let before = h.manager.binding_of(SESSION).expect("a live binding");
    let conversation = h
        .manager
        .conversation_id_of(SESSION)
        .expect("a conversation");

    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: SESSION.to_string(),
                to: RebindTarget {
                    profile_id: None,
                    restart: Some(true),
                    vendor: None,
                    mode: None,
                    model: None,
                    permission_mode: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    assert_eq!(h.adapter.starts().len(), 2, "the process was started again");
    // The conversation did not move: that is what makes this a restart rather than a new session,
    // and it is what lets the MCP panel promise the transcript survives.
    assert_eq!(
        h.manager.conversation_id_of(SESSION).as_deref(),
        Some(conversation.as_str())
    );
    assert_eq!(
        h.manager.binding_of(SESSION).map(|b| b.mode),
        Some(before.mode)
    );
    assert_eq!(
        h.manager.binding_of(SESSION).and_then(|b| b.model),
        before.model
    );
    h.manager.stop_all().await;
}

/// The consent rule, which is the reason `restart` is a tier and not a flag on the refresh command.
///
/// A caller that has not told its user "this restarts the agent" has not sent `acceptTier: "T1"`,
/// and the daemon refuses rather than performing it — §4.2's "a restart is never silent", enforced
/// server-side so a UI cannot get it wrong.
#[tokio::test]
async fn refuses_a_restart_the_caller_did_not_accept() {
    let h = harness(false).await;
    let replies = Sink::new();

    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: SESSION.to_string(),
                to: RebindTarget {
                    profile_id: None,
                    restart: Some(true),
                    vendor: None,
                    mode: None,
                    model: None,
                    permission_mode: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                },
                accept_tier: RebindTier::T0,
                interrupt: false,
            }),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    h.settle().await;

    assert_eq!(h.adapter.starts().len(), 1, "nothing was restarted");
    assert!(
        !replies.error_text().is_empty(),
        "the refusal has to say so"
    );
    h.manager.stop_all().await;
}
