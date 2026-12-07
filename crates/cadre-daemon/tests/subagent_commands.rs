//! `session.subagent.stop` and `session.subagent.background` (#1034): the rights of stopping the
//! session, through the same gate, and a refusal that reaches only the sender.

mod common;

use cadre_protocol::generated::{
    ClientCommand, Role, RoleGrant, SessionSubagentBackground, SessionSubagentInput,
    SessionSubagentStop,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

const SESSION: &str = "s-1";

fn stop(user: &str, agent: &str) -> ClientCommand {
    ClientCommand::SessionSubagentStop(SessionSubagentStop {
        r#type: SessionSubagentStop::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: user.to_string(),
        subagent_id: agent.to_string(),
    })
}

fn background(user: &str, call: &str) -> ClientCommand {
    ClientCommand::SessionSubagentBackground(SessionSubagentBackground {
        r#type: SessionSubagentBackground::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: user.to_string(),
        tool_call_id: call.to_string(),
    })
}

fn input(user: &str, agent: &str, text: &str) -> ClientCommand {
    ClientCommand::SessionSubagentInput(SessionSubagentInput {
        r#type: SessionSubagentInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: user.to_string(),
        subagent_id: agent.to_string(),
        text: text.to_string(),
    })
}

async fn live() -> Harness {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    h.out.clear();
    h
}

#[tokio::test]
async fn a_writer_stops_one_agent_and_backgrounds_another() {
    let h = live().await;
    let replies = Sink::new();
    let who = ctx("c-1", Some(("u-1", "Ann")), &replies);
    h.manager.handle(stop("u-1", "a-1"), &who).await;
    h.manager.handle(background("u-1", "toolu_2"), &who).await;
    h.manager
        .handle(input("u-1", "a-3", "check the edge case"), &who)
        .await;
    assert_eq!(replies.error_text(), "");
    let agent = h.adapter.last_session().expect("one session");
    assert_eq!(
        agent.subagent_calls(),
        [
            "stop:a-1",
            "background:toolu_2",
            "input:a-3:check the edge case"
        ]
    );
    assert_eq!(
        agent.interrupts(),
        0,
        "one agent's Stop is not the session's"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn an_observer_may_do_neither() {
    let h = live().await;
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
    let who = ctx("c-2", Some(("obs", "Obs")), &replies);
    h.manager.handle(stop("obs", "a-1"), &who).await;
    h.manager.handle(background("obs", "toolu_2"), &who).await;
    h.manager
        .handle(input("obs", "a-1", "please stop"), &who)
        .await;
    assert_eq!(
        replies
            .error_text()
            .matches("observer role is read-only")
            .count(),
        3,
        "{}",
        replies.error_text()
    );
    assert!(h
        .adapter
        .last_session()
        .unwrap()
        .subagent_calls()
        .is_empty());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_vendor_refusal_reaches_the_sender_and_marks_nothing() {
    let h = live().await;
    h.adapter
        .last_session()
        .unwrap()
        .fail_subagent_calls("no such agent");
    let replies = Sink::new();
    h.manager
        .handle(
            stop("u-1", "a-9"),
            &ctx("c-1", Some(("u-1", "Ann")), &replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("could not stop subagent a-9: no such agent"));
    assert_eq!(
        h.out.errors(),
        Vec::<String>::new(),
        "not the transcript's news"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn an_unknown_session_is_answered() {
    let h = live().await;
    let replies = Sink::new();
    let mut command = stop("u-1", "a-1");
    if let ClientCommand::SessionSubagentStop(c) = &mut command {
        c.session_id = "nope".to_string();
    }
    h.manager
        .handle(command, &ctx("c-1", Some(("u-1", "Ann")), &replies))
        .await;
    assert!(replies.error_text().contains("unknown session nope"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn subagent_input_rejects_blank_text_and_surfaces_vendor_refusal_to_sender() {
    let h = live().await;
    let replies = Sink::new();
    let who = ctx("c-1", Some(("u-1", "Ann")), &replies);
    h.manager
        .handle(input("u-1", "a-1", "   \n\t "), &who)
        .await;
    assert!(
        replies
            .error_text()
            .contains("subagent message cannot be empty"),
        "{}",
        replies.error_text()
    );
    assert!(h
        .adapter
        .last_session()
        .unwrap()
        .subagent_calls()
        .is_empty());

    h.adapter
        .last_session()
        .unwrap()
        .fail_subagent_calls("direct input unsupported under multi-agent v2");
    let refusal = Sink::new();
    h.manager
        .handle(
            input("u-1", "a-1", "follow up"),
            &ctx("c-1", Some(("u-1", "Ann")), &refusal),
        )
        .await;
    assert!(
        refusal.error_text().contains(
            "could not message subagent a-1: direct input unsupported under multi-agent v2"
        ),
        "{}",
        refusal.error_text()
    );
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn subagent_input_refuses_when_parent_session_is_dead() {
    let h = live().await;
    h.adapter.last_session().unwrap().queue().close();
    for _ in 0..50 {
        let replies = Sink::new();
        h.manager
            .handle(
                input("u-1", "a-1", "are you still there?"),
                &ctx("c-1", Some(("u-1", "Ann")), &replies),
            )
            .await;
        if replies
            .error_text()
            .contains("the session is not running, so it has no subagents to message")
        {
            h.manager.stop_all().await;
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("parent session never transitioned to dead after event queue closed");
}
