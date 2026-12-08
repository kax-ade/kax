//! Plugin prompts on the wire: listed in a session's menu, and expanded before the agent sees them.
//!
//! The expansion itself (`$ARGUMENTS`, which prompts exist) is `cadred`'s and tested there. This is
//! the manager's half: that it asks, in every place it must, and uses the answer **before anything
//! else reads the text** -- the logged `user_message` and the agent's turn have to agree.

mod common;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, SessionAttach, SessionInput, SlashCommand,
    SlashCommandPlugin, SlashCommandSource,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions};
use serde_json::json;

const SESSION: &str = "s-1";
const ALICE: (&str, &str) = ("u-a", "Alice");

/// One prompt, `/demo:greet`, whose template is `Hello $ARGUMENTS.`, and a revision a test can move.
#[derive(Default)]
struct Prompts {
    revision: AtomicU64,
}

impl cadre_daemon::PluginPrompts for Prompts {
    fn commands(&self) -> Vec<SlashCommand> {
        vec![SlashCommand {
            name: "demo:greet".into(),
            source: SlashCommandSource::Vendor,
            description: Some("Greet someone".into()),
            argument_hint: Some("<name>".into()),
            refusal: None,
            plugin: Some(SlashCommandPlugin {
                id: "acme.demo".into(),
                name: "Demo".into(),
            }),
        }]
    }

    fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    fn expand(&self, text: &str) -> Option<String> {
        if text == "/demo:compact" {
            return Some("/compact".into());
        }
        let args = text.strip_prefix("/demo:greet")?;
        Some(format!("Hello {}.", args.trim()))
    }
}

async fn harness() -> (Harness, Arc<Prompts>) {
    let prompts = Arc::new(Prompts::default());
    let h = Harness::build(HarnessOptions {
        plugin_prompts: Some(Arc::clone(&prompts) as Arc<dyn cadre_daemon::PluginPrompts>),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    (h, prompts)
}

fn input(text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: SESSION.to_string(),
        user_id: ALICE.0.to_string(),
        text: text.to_string(),
        client_msg_id: "m-1".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn menus(h: &Harness) -> Vec<Vec<SlashCommand>> {
    h.out
        .events()
        .into_iter()
        .filter_map(|event| match event {
            DaemonEvent::SessionCommands(commands) => Some(commands.commands),
            _ => None,
        })
        .collect()
}

/// The agent is told the expansion, and the `user_message` the daemon logs says the same -- so the
/// transcript shows what the agent was actually asked, and a rebuild from the vendor's agrees.
#[tokio::test]
async fn a_prompt_reaches_the_agent_and_the_log_expanded() {
    let (h, _) = harness().await;
    h.manager
        .handle(input("/demo:greet Bob"), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    h.settle().await;
    assert_eq!(
        h.adapter.sessions()[0].sent(),
        vec!["Hello Bob.".to_string()]
    );
    let logged: Vec<String> = h
        .out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .filter_map(|event| {
            event
                .event
                .data
                .as_ref()
                .and_then(|data| data.get("text"))
                .and_then(|text| text.as_str())
                .map(String::from)
        })
        .collect();
    assert_eq!(logged, vec!["Hello Bob.".to_string()]);
}

/// Anything that is not a prompt goes to the agent exactly as typed.
#[tokio::test]
async fn any_other_text_is_sent_as_typed() {
    let (h, _) = harness().await;
    h.manager
        .handle(input("/doctor now"), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    h.settle().await;
    assert_eq!(
        h.adapter.sessions()[0].sent(),
        vec!["/doctor now".to_string()]
    );
}

/// Reserved compaction syntax is a refusal, never a model prompt or plugin expansion.
#[tokio::test]
async fn raw_compact_input_is_refused_with_its_client_message_id() {
    let (h, _) = harness().await;
    h.manager
        .handle(input("/compact now"), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    h.settle().await;
    assert!(h.adapter.sessions()[0].sent().is_empty());
    let errors = h.out.session_events(EventKind::Error);
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].request_id.as_deref(), Some("m-1"));
    assert!(h.out.error_text().contains("explicit session.context"));
}

#[tokio::test]
async fn plugin_expansion_cannot_turn_into_a_raw_compaction_prompt() {
    let (h, _) = harness().await;
    h.manager
        .handle(input("/demo:compact"), &ctx("c-a", Some(ALICE), &h.out))
        .await;
    h.settle().await;
    assert!(h.adapter.sessions()[0].sent().is_empty());
    assert!(h.out.error_text().contains("explicit session.context"));
    assert_eq!(
        h.out.session_events(EventKind::Error)[0]
            .request_id
            .as_deref(),
        Some("m-1")
    );
}

/// A message carrying mentions is not expanded: its mention offsets point into the text as typed,
/// and a moved `@Bob` would stop being one -- sending a message meant for Bob to the agent instead
/// of holding it for him.
#[tokio::test]
async fn a_message_with_mentions_is_not_expanded() {
    let (h, _) = harness().await;
    let ClientCommand::SessionInput(mut command) = input("/demo:greet @Bob") else {
        unreachable!()
    };
    command.mentions = vec![cadre_protocol::generated::MentionRef {
        user_id: "u-b".into(),
        name: "Bob".into(),
        start: 12,
        len: 4,
        relay_url: None,
    }];
    h.manager
        .handle(
            ClientCommand::SessionInput(command),
            &ctx("c-a", Some(ALICE), &h.out),
        )
        .await;
    h.settle().await;
    let logged: Vec<String> = h
        .out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .filter_map(|event| {
            event
                .event
                .data
                .as_ref()
                .and_then(|data| data.get("text"))
                .and_then(|text| text.as_str())
                .map(String::from)
        })
        .collect();
    assert_eq!(logged, vec!["/demo:greet @Bob".to_string()]);
}

/// Listed after CADRE's own commands, carrying its plugin, in what an attach is told.
#[tokio::test]
async fn an_attach_is_offered_the_prompts() {
    let (h, _) = harness().await;
    h.out.clear();
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: SESSION.to_string(),
                from_seq: 0,
            }),
            &ctx("c-a", Some(ALICE), &h.out),
        )
        .await;
    let menu = menus(&h).pop().expect("an advertisement");
    let prompt = menu
        .iter()
        .position(|command| command.name == "demo:greet")
        .expect("the prompt is offered");
    assert_eq!(prompt, 12, "after CADRE's twelve commands");
    assert_eq!(
        menu[prompt]
            .plugin
            .as_ref()
            .map(|plugin| plugin.name.as_str()),
        Some("Demo")
    );
}

/// A plugin turned on or off moves the prompts' revision, and the menu is sent again at the agent's
/// next event -- as a vendor re-advertising its own commands is.
#[tokio::test]
async fn a_moved_prompt_revision_resends_the_menu() {
    let (h, prompts) = harness().await;
    let agent = &h.adapter.sessions()[0];
    agent.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "a" }),
    ));
    h.settle().await;
    let before = menus(&h).len();

    agent.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "b" }),
    ));
    h.settle().await;
    assert_eq!(menus(&h).len(), before, "nothing changed, nothing is sent");

    prompts.revision.fetch_add(1, Ordering::SeqCst);
    agent.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "c" }),
    ));
    h.settle().await;
    assert_eq!(menus(&h).len(), before + 1, "the menu is sent again");
}
