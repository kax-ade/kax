//! `session.branch` / `session.branchExport` (#1027): the daemon half of "Branch in new chat".
//!
//! The transcript read is a [`BranchSource`] double here — the cut and the seed are the adapter
//! crate's, tested there over real transcript lines — so these cases pin what the daemon decides:
//! both gates, the method, the fork's identity args, the first message, provenance, and that the
//! source is only ever read.
//!
//! # Mutation log
//!
//! | mutation | tests that went red |
//! |---|---|
//! | gate 1 (`may_read`) removed from `branch_export` | `a_stranger_cannot_export` |
//! | gate 1 removed from `branch` | *none*, and correctly: gate 2 refuses a stranger too, before any read — gate 1 there is the statement of intent, and the export is where it is load-bearing |
//! | `spawn_role_refusal` removed from `branch` | `an_observer_may_read_but_not_branch` |
//! | the Codex "in progress" condition dropped | `a_codex_branch_at_a_turn_still_running_is_seeded` |
//! | the fork args not merged in `spawn_inner` | `same_vendor_claude_forks_at_the_chain_entry`, `same_vendor_codex_forks_through_the_turn` |
//! | the cwd condition dropped from the Claude plan | `a_claude_branch_into_another_folder_is_seeded` |
//! | the fork args recorded as the conversation's args (review) | `a_rebind_resumes_the_branch_rather_than_forking_its_source_again` |
//! | the branch-key reservation removed from `spawn_inner` (review) | `a_spawn_naming_a_fork_key_is_refused` |
//! | the seed not restored when the first send is refused (review) | `a_refused_first_send_leaves_the_seed_for_the_next_message` |
//! | the seed not prepended in `input` | `another_vendor_is_seeded_…`, `without_a_follow_up_…` |
//! | `branched_from` not threaded into `StartParams` | six, every case that reads the provenance |

mod common;

use std::sync::{Arc, Mutex};

use cadre_daemon::branch::{
    Anchor, BranchRead, BranchReadRequest, BranchSource, RenderedSeed, Side, NO_FOLLOW_UP,
};
use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, ReplyContext, SessionManager};
use cadre_daemon_support::conversation::ConversationStore;
use cadre_daemon_support::session_meta::SessionMetaStore;
use cadre_protocol::generated::{
    BranchMethod, BranchPoint, BranchSeed, BranchSeqSpace, BranchSide, ClientCommand, DaemonEvent,
    EventKind, RebindTarget, RebindTier, Role, SessionBranch, SessionBranchExport, SessionInput,
    SessionRebind, SessionSpawn, SpawnArgs, Vendor,
};
use common::{ctx, Sink};
use serde_json::{json, Value};

const OWNER: (&str, &str) = ("u-owner", "Owner");
const OBS: (&str, &str) = ("u-obs", "Obs");
const STRANGER: (&str, &str) = ("u-stranger", "Stranger");
const SEED: &str = "<cadre-branched-conversation>\nsaid so far\n</cadre-branched-conversation>\n";

/// Answers every read with `read`, and remembers what it was asked.
struct FakeSource {
    read: Mutex<BranchRead>,
    asked: Mutex<Vec<BranchReadRequest>>,
    must_be_stopped: Mutex<Option<Arc<cadre_daemon::testing::FakeSession>>>,
}

#[async_trait::async_trait]
impl BranchSource for FakeSource {
    async fn read(&self, request: BranchReadRequest) -> Result<BranchRead, String> {
        if let Some(source) = self.must_be_stopped.lock().unwrap().as_ref() {
            assert!(source.stops() > 0, "history read before source stopped");
        }
        self.asked.lock().unwrap().push(request);
        Ok(self.read.lock().unwrap().clone())
    }
}

fn read_of(vendor: Vendor) -> BranchRead {
    BranchRead {
        recovered_inputs: None,
        vendor,
        native_id: Some(
            if vendor == Vendor::Claude {
                "s-src"
            } else {
                "t-src"
            }
            .into(),
        ),
        turns: 2,
        at_end: false,
        claude_entry: Some("uuid-7".into()),
        codex_turn: Some("turn-2".into()),
        seed: RenderedSeed {
            text: SEED.into(),
            turns: 2,
            omitted_turns: 0,
            truncated: false,
        },
    }
}

struct Built {
    manager: SessionManager,
    claude: Arc<FakeAdapter>,
    codex: Arc<FakeAdapter>,
    source: Arc<FakeSource>,
    out: Sink,
}

fn build(source_vendor: Vendor) -> Built {
    build_with(source_vendor, None)
}

fn build_with(source_vendor: Vendor, send_error: Option<&str>) -> Built {
    build_with_meta(source_vendor, send_error, None, false)
}

fn build_with_meta(
    source_vendor: Vendor,
    send_error: Option<&str>,
    store: Option<Arc<dyn SessionMetaStore>>,
    restored: bool,
) -> Built {
    let claude = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".into(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let codex = FakeAdapter::new(FakeAdapterOptions {
        id: "codex-app-server".into(),
        vendor: Some(Vendor::Codex),
        keep_open: true,
        send_error: send_error.map(str::to_owned),
        vendor_session_id: Some("t-native".into()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&claude) as Arc<_>);
    registry.register(Arc::clone(&codex) as Arc<_>);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = if restored {
        seq_ids(&["s-branch", "s-3", "s-4"])
    } else {
        seq_ids(&["s-src", "s-branch", "s-3", "s-4"])
    };
    deps.session_meta_store = store;
    deps.now = Arc::new(|| "2026-09-28T00:00:00.000Z".to_string());
    let manager = SessionManager::new(deps);
    manager.set_machine_owner(OWNER.0);
    manager.set_default_role(OBS.0, Role::Observer);
    let source = Arc::new(FakeSource {
        read: Mutex::new(read_of(source_vendor)),
        asked: Mutex::new(Vec::new()),
        must_be_stopped: Mutex::new(None),
    });
    manager.set_branch_source(Arc::clone(&source) as Arc<dyn BranchSource>);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Built {
        manager,
        claude,
        codex,
        source,
        out,
    }
}

fn local(sink: &Sink) -> ReplyContext {
    ctx("local-1", Some(OWNER), sink)
}

fn relay(user: (&str, &str), sink: &Sink) -> ReplyContext {
    ctx(&format!("relay:m:{}", user.0), Some(user), sink)
}

async fn spawn_source(b: &Built, vendor: Vendor) {
    spawn_at(b, vendor, "s-src", None).await;
}

async fn spawn_source_with_profile(b: &Built, vendor: Vendor, profile_id: &str) {
    spawn_at(b, vendor, "s-src", Some(profile_id)).await;
}

async fn spawn_at(b: &Built, vendor: Vendor, expected_id: &str, profile_id: Option<&str>) {
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.into(),
                machine_id: "m".into(),
                vendor,
                cwd: Some("/repo".into()),
                args: SpawnArgs {
                    profile_id: profile_id.map(str::to_owned),
                    adapter_id: None,
                    cols: None,
                    endpoint: None,
                    env: None,
                    mcp_servers: None,
                    mode: None,
                    model: Some("src-model".into()),
                    permission_mode: None,
                    rows: None,
                    extra: std::collections::BTreeMap::new(),
                },
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &local(&replies),
        )
        .await;
    assert!(
        b.manager.list_sessions().iter().any(|s| s == expected_id),
        "{} / {} / {:?}",
        replies.error_text(),
        b.out.error_text(),
        b.manager.list_sessions()
    );
}

fn branch(vendor: Vendor) -> SessionBranch {
    SessionBranch {
        at: Some(BranchPoint {
            seq: 0,
            side: BranchSide::Assistant,
            space: BranchSeqSpace::History,
        }),
        cwd: None,
        defer_input: None,
        provider_switch: None,
        rewind_request_id: None,
        follow_up: None,
        machine_id: "m".into(),
        model: None,
        request_id: "req-b".into(),
        seed: None,
        source_machine_id: None,
        source_session_id: "s-src".into(),
        r#type: SessionBranch::TYPE.into(),
        vendor,
    }
}

fn starts_of(adapter: &FakeAdapter) -> Vec<std::collections::BTreeMap<String, Value>> {
    adapter.starts().into_iter().map(|s| s.args).collect()
}

fn deferred_branch(vendor: Vendor) -> SessionBranch {
    let mut cmd = branch(vendor);
    cmd.defer_input = Some(true);
    cmd.cwd = Some("/repo".into());
    cmd.seed = Some(BranchSeed {
        text: SEED.into(),
        turns: 2,
        omitted_turns: 0,
        truncated: false,
        source_vendor: Vendor::Claude,
        source_model: None,
        source_title: None,
    });
    cmd
}

fn branched(b: &Built) -> cadre_protocol::generated::SessionSummary {
    b.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-branch")
        .expect("the branch started")
}

fn first_message(b: &Built) -> Value {
    b.out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .find(|e| e.session_id == "s-branch")
        .and_then(|e| e.event.data)
        .expect("the branch's first message")
}

#[tokio::test]
async fn same_vendor_claude_forks_at_the_chain_entry() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Claude)),
            &local(&replies),
        )
        .await;
    let starts = starts_of(&b.claude);
    assert_eq!(starts.len(), 2, "{}", replies.error_text());
    let args = &starts[1];
    assert_eq!(args.get("resume"), Some(&json!("s-src")));
    assert_eq!(args.get("forkSession"), Some(&json!(true)));
    assert_eq!(args.get("resumeSessionAt"), Some(&json!("uuid-7")));
    assert_eq!(args.get("sessionId"), Some(&json!("s-branch")));
    let summary = branched(&b);
    let origin = summary.branched_from.expect("provenance");
    assert_eq!(origin.method, BranchMethod::Fork);
    assert_eq!(origin.session_id, "s-src");
    assert_eq!(origin.turns, Some(2));
    // A native fork carries its history in the vendor's own file, so nothing is sent.
    assert!(b.claude.sessions()[1].sent().is_empty());
    // The source was only read: never sent to, never stopped, its own args untouched.
    assert!(b.claude.sessions()[0].sent().is_empty());
    assert!(!starts[0].contains_key("resume"));
}

#[tokio::test]
async fn same_vendor_branch_preserves_the_source_profile() {
    let b = build(Vendor::Claude);
    spawn_source_with_profile(&b, Vendor::Claude, "claude-work").await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Claude)),
            &local(&replies),
        )
        .await;
    let starts = starts_of(&b.claude);
    assert_eq!(starts.len(), 2, "{}", replies.error_text());
    assert_eq!(starts[0].get("profileId"), Some(&json!("claude-work")));
    assert_eq!(starts[1].get("profileId"), Some(&json!("claude-work")));
}

#[tokio::test]
async fn same_vendor_codex_forks_through_the_turn() {
    let b = build(Vendor::Codex);
    spawn_source(&b, Vendor::Codex).await;
    let replies = Sink::new();
    let mut cmd = branch(Vendor::Codex);
    cmd.follow_up = Some("and then?".into());
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&replies))
        .await;
    let starts = starts_of(&b.codex);
    assert_eq!(starts.len(), 2, "{}", replies.error_text());
    assert_eq!(starts[1].get("forkThreadId"), Some(&json!("t-src")));
    assert_eq!(starts[1].get("forkLastTurnId"), Some(&json!("turn-2")));
    // The follow-up is sent as typed, with no seed in front of it.
    assert_eq!(b.codex.sessions()[1].sent(), vec!["and then?".to_string()]);
    assert_eq!(
        branched(&b).branched_from.unwrap().method,
        BranchMethod::Fork
    );
}

#[tokio::test]
async fn a_codex_branch_at_a_turn_still_running_is_seeded() {
    let b = build(Vendor::Codex);
    spawn_source(&b, Vendor::Codex).await;
    // The source is mid-turn, and the cut is at its end: `thread/fork` cannot name that turn.
    b.source.read.lock().unwrap().at_end = true;
    b.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                client_msg_id: "c1".into(),
                mentions: Vec::new(),
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                session_id: "s-src".into(),
                text: "work".into(),
                r#type: SessionInput::TYPE.into(),
                user_id: OWNER.0.into(),
                effort: None,
                reply_language: None,
            }),
            &local(&Sink::new()),
        )
        .await;
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Codex)),
            &local(&Sink::new()),
        )
        .await;
    let starts = starts_of(&b.codex);
    assert_eq!(starts.len(), 2);
    assert!(!starts[1].contains_key("forkThreadId"), "{:?}", starts[1]);
    assert_eq!(
        branched(&b).branched_from.unwrap().method,
        BranchMethod::Seeded
    );
}

#[tokio::test]
async fn a_deferred_provider_fork_waits_for_input_and_prepends_the_frozen_seed_once() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let cmd = deferred_branch(Vendor::Codex);
    let reply = local(&Sink::new());
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &reply)
        .await;
    assert!(b.codex.sessions()[0].sent().is_empty());
    let target = branched(&b);
    assert_eq!(
        target.branched_from.as_ref().unwrap().request_id.as_deref(),
        Some("req-b")
    );
    let input = |id: &str, text: &str| SessionInput {
        client_msg_id: id.into(),
        mentions: Vec::new(),
        queue_when_busy: false,
        steer: false,
        session_id: target.session_id.clone(),
        text: text.into(),
        user_id: OWNER.0.into(),
        plugin_origin: None,
        r#type: SessionInput::TYPE.into(),
        effort: None,
        reply_language: None,
    };
    b.manager
        .handle(
            ClientCommand::SessionInput(input("first", "continue")),
            &reply,
        )
        .await;
    b.manager
        .handle(ClientCommand::SessionInput(input("second", "next")), &reply)
        .await;
    assert_eq!(
        b.codex.sessions()[0].sent(),
        vec![format!("{SEED}\ncontinue"), "next".into()]
    );
}

#[tokio::test]
async fn a_deferred_seed_survives_a_manager_restart_until_accepted() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteConversationStore::new(dir.path().join("cadre.db")));
    let b = build_with_meta(Vendor::Claude, None, Some(store.clone()), false);
    spawn_source(&b, Vendor::Claude).await;
    let cmd = deferred_branch(Vendor::Codex);
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    let target = branched(&b);
    let saved = store
        .load()
        .await
        .unwrap()
        .iter()
        .find(|row| row.session_id == target.session_id)
        .unwrap()
        .pending_branch_seed
        .clone()
        .unwrap();
    assert_eq!(serde_json::from_str::<Value>(&saved).unwrap()["text"], SEED);

    let next = build_with_meta(Vendor::Codex, None, Some(store.clone()), true);
    next.manager.hydrate_session_meta().await;
    assert!(next.codex.sessions().is_empty());
    let restored = next
        .manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == target.session_id)
        .unwrap();
    assert_eq!(
        restored.branched_from.unwrap().request_id.as_deref(),
        Some("req-b")
    );
    next.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                client_msg_id: "after-restart".into(),
                mentions: Vec::new(),
                queue_when_busy: false,
                steer: false,
                session_id: target.session_id,
                text: "Continue".into(),
                user_id: OWNER.0.into(),
                plugin_origin: None,
                r#type: SessionInput::TYPE.into(),
                effort: None,
                reply_language: None,
            }),
            &local(&Sink::new()),
        )
        .await;
    assert_eq!(
        next.codex.sessions()[0].sent(),
        vec![format!("{SEED}\nContinue")]
    );
    assert!(!starts_of(&next.codex)[0].contains_key("resumeThreadId"));
    assert!(store
        .load()
        .await
        .unwrap()
        .iter()
        .all(|row| row.pending_branch_seed.is_none()));
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_deferred_native_branch_is_refused_without_a_frozen_seed() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let mut cmd = branch(Vendor::Claude);
    cmd.defer_input = Some(true);
    let replies = Sink::new();
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&replies))
        .await;
    assert!(replies.error_text().contains("requires an exported seed"));
    assert_eq!(b.claude.sessions().len(), 1);
}

#[tokio::test]
async fn a_rejected_first_input_restarts_without_resuming_an_empty_native_thread() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteConversationStore::new(dir.path().join("cadre.db")));
    let b = build_with_meta(
        Vendor::Claude,
        Some("Not accepted"),
        Some(store.clone()),
        false,
    );
    spawn_source(&b, Vendor::Claude).await;
    b.manager
        .handle(
            ClientCommand::SessionBranch(deferred_branch(Vendor::Codex)),
            &local(&Sink::new()),
        )
        .await;
    let input = |id: &str| {
        ClientCommand::SessionInput(SessionInput {
            r#type: "session.input".into(),
            client_msg_id: id.into(),
            session_id: "s-branch".into(),
            text: "Continue".into(),
            user_id: OWNER.0.into(),
            mentions: Vec::new(),
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        })
    };
    b.manager
        .handle(input("rejected"), &local(&Sink::new()))
        .await;
    let next = build_with_meta(Vendor::Codex, None, Some(store.clone()), true);
    next.manager.hydrate_session_meta().await;
    next.manager
        .handle(input("retry"), &local(&Sink::new()))
        .await;
    assert_eq!(
        next.codex.sessions()[0].sent(),
        vec![format!("{SEED}\nContinue")]
    );
    assert!(!starts_of(&next.codex)[0].contains_key("resumeThreadId"));
    store.close().await.unwrap();
}

#[tokio::test]
async fn an_accepted_input_with_a_failed_recovery_save_preserves_the_native_thread() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    use cadre_daemon_support::session_meta::{SessionMetaRecord, SessionMetaStoreError};
    struct FailConsumed(Arc<SqliteConversationStore>);
    #[async_trait::async_trait]
    impl SessionMetaStore for FailConsumed {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            self.0.load().await
        }
        async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            if records
                .iter()
                .all(|record| record.pending_branch_seed.is_none())
            {
                return Err(SessionMetaStoreError::Store("disk full".into()));
            }
            self.0.save(records).await
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteConversationStore::new(dir.path().join("cadre.db")));
    let b = build_with_meta(
        Vendor::Claude,
        None,
        Some(Arc::new(FailConsumed(store.clone()))),
        false,
    );
    spawn_source(&b, Vendor::Claude).await;
    b.manager
        .handle(
            ClientCommand::SessionBranch(deferred_branch(Vendor::Codex)),
            &local(&Sink::new()),
        )
        .await;
    let input = |id: &str| {
        ClientCommand::SessionInput(SessionInput {
            r#type: "session.input".into(),
            client_msg_id: id.into(),
            session_id: "s-branch".into(),
            text: "Continue".into(),
            user_id: OWNER.0.into(),
            mentions: Vec::new(),
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        })
    };
    let replies = Sink::new();
    b.manager.handle(input("first"), &local(&replies)).await;
    assert!(replies.events().iter().any(|event| matches!(event,
        DaemonEvent::SessionInputAccepted(accepted) if accepted.client_msg_id == "first" && accepted.recovery_saved == Some(false))));
    assert_eq!(
        b.codex.sessions()[0].sent(),
        vec![format!("{SEED}\nContinue")]
    );
    let next = build_with_meta(Vendor::Codex, None, Some(store.clone()), true);
    next.manager.hydrate_session_meta().await;
    next.manager
        .handle(input("explicit-retry"), &local(&Sink::new()))
        .await;
    assert_eq!(
        starts_of(&next.codex)[0].get("resumeThreadId"),
        Some(&json!("t-native"))
    );
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_failed_deferred_seed_save_rolls_back_the_reservation() {
    use cadre_daemon_support::session_meta::{SessionMetaRecord, SessionMetaStoreError};
    struct Broken(Mutex<Vec<SessionMetaRecord>>);
    #[async_trait::async_trait]
    impl SessionMetaStore for Broken {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            Ok(Vec::new())
        }
        async fn save(&self, records: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            *self.0.lock().unwrap() = records.to_vec();
            Err(SessionMetaStoreError::Store("disk full".into()))
        }
    }
    let store = Arc::new(Broken(Mutex::new(Vec::new())));
    let b = build_with_meta(Vendor::Claude, None, Some(store.clone()), false);
    spawn_source(&b, Vendor::Claude).await;
    let cmd = deferred_branch(Vendor::Codex);
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    assert!(b.codex.sessions().is_empty());
    // A subsequent save must not publish a seed or provenance for the session that never started.
    b.manager
        .handle(
            ClientCommand::SessionRename(cadre_protocol::generated::SessionRename {
                r#type: "session.rename".into(),
                session_id: "s-src".into(),
                name: "Source".into(),
                request_id: None,
            }),
            &local(&Sink::new()),
        )
        .await;
    assert!(store
        .0
        .lock()
        .unwrap()
        .iter()
        .all(|record| record.session_id != "s-branch"));
}

#[tokio::test]
async fn another_vendor_is_seeded_with_the_follow_up_after_it() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let mut cmd = branch(Vendor::Codex);
    cmd.follow_up = Some("now in codex".into());
    cmd.model = Some("gpt-x".into());
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    let starts = starts_of(&b.codex);
    assert_eq!(starts.len(), 1);
    assert!(!starts[0].contains_key("forkThreadId"));
    assert!(!starts[0].contains_key("resume"));
    assert_eq!(
        b.codex.sessions()[0].sent(),
        vec![format!("{SEED}\nnow in codex")]
    );
    // The bubble is what the person typed; the carried conversation is behind the disclosure.
    let message = first_message(&b);
    assert_eq!(message["text"], json!("now in codex"));
    assert!(message["fullText"].as_str().unwrap().starts_with(SEED));
    assert_eq!(message["injected"][0]["kind"], json!("branch_context"));
    // The seed was budgeted for the target, not the source.
    let asked = b.source.asked.lock().unwrap().clone();
    assert_eq!(asked[0].target_vendor, Vendor::Codex);
    assert_eq!(asked[0].target_model.as_deref(), Some("gpt-x"));
    let origin = branched(&b).branched_from.unwrap();
    assert_eq!(
        (origin.method, origin.vendor),
        (BranchMethod::Seeded, Vendor::Claude)
    );
    assert_eq!(origin.model.as_deref(), Some("src-model"));
}

#[tokio::test]
async fn without_a_follow_up_the_model_is_told_to_wait() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    b.source.read.lock().unwrap().seed.truncated = true;
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Codex)),
            &local(&Sink::new()),
        )
        .await;
    let sent = b.codex.sessions()[0].sent();
    assert_eq!(sent.len(), 1);
    assert!(
        sent[0].starts_with(SEED) && sent[0].ends_with(NO_FOLLOW_UP),
        "{sent:?}"
    );
    assert_eq!(first_message(&b)["text"], json!(""));
    // The warning travels on the provenance.
    assert_eq!(branched(&b).branched_from.unwrap().truncated, Some(true));
}

#[tokio::test]
async fn a_claude_branch_into_another_folder_is_seeded() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let mut cmd = branch(Vendor::Claude);
    cmd.cwd = Some("/elsewhere".into());
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    let starts = starts_of(&b.claude);
    assert!(!starts[1].contains_key("resume"), "{:?}", starts[1]);
    assert_eq!(b.claude.sessions()[1].sent().len(), 1);
    assert_eq!(b.claude.starts()[1].cwd, "/elsewhere");
}

#[tokio::test]
async fn a_live_point_is_named_to_the_reader_by_its_prompt() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    b.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                client_msg_id: "c1".into(),
                mentions: Vec::new(),
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                session_id: "s-src".into(),
                text: "the  first ask".into(),
                r#type: SessionInput::TYPE.into(),
                user_id: OWNER.0.into(),
                effort: None,
                reply_language: None,
            }),
            &local(&Sink::new()),
        )
        .await;
    let prompt_seq = b
        .out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .find(|e| e.session_id == "s-src")
        .unwrap()
        .seq;
    let mut cmd = branch(Vendor::Claude);
    cmd.at = Some(BranchPoint {
        seq: prompt_seq,
        side: BranchSide::User,
        space: BranchSeqSpace::Live,
    });
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    let asked = b.source.asked.lock().unwrap().clone();
    assert_eq!(
        asked[0].anchor,
        Anchor::Prompt {
            text: "the first ask".into(),
            later_matches: 0,
            turns_after: Some(0),
            side: Side::User
        }
    );
}

#[tokio::test]
async fn a_stranger_cannot_branch_and_nothing_is_read() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Claude)),
            &relay(STRANGER, &replies),
        )
        .await;
    assert_eq!(b.claude.starts().len(), 1);
    assert!(
        b.source.asked.lock().unwrap().is_empty(),
        "the transcript was read"
    );
    assert!(
        replies.error_text().contains("not shared with you"),
        "{}",
        replies.error_text()
    );
    let answered: Vec<Option<String>> = replies
        .session_events(EventKind::Error)
        .into_iter()
        .map(|e| e.request_id)
        .collect();
    assert_eq!(answered, vec![Some("req-b".to_string())]);
    // Not addressed to the source, whose transcript a refused branch must not appear in.
    let addressed: Vec<String> = replies
        .session_events(EventKind::Error)
        .into_iter()
        .map(|e| e.session_id)
        .collect();
    assert_eq!(addressed, vec!["branch:req-b".to_string()]);
}

#[tokio::test]
async fn an_observer_may_read_but_not_branch() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Codex)),
            &relay(OBS, &replies),
        )
        .await;
    assert!(b.codex.starts().is_empty());
    assert!(b.source.asked.lock().unwrap().is_empty());
    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );

    // …and may export: reading is what an observer is for.
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranchExport(SessionBranchExport {
                at: None,
                machine_id: "m".into(),
                model: None,
                request_id: "req-x".into(),
                session_id: "s-src".into(),
                r#type: SessionBranchExport::TYPE.into(),
                vendor: Vendor::Codex,
            }),
            &relay(OBS, &replies),
        )
        .await;
    let result = replies
        .events()
        .into_iter()
        .find_map(|e| match e {
            DaemonEvent::SessionBranchExportResult(r) => Some(r),
            _ => None,
        })
        .expect("an export result");
    assert_eq!(result.error, None);
    assert_eq!(result.seed.unwrap().text, SEED);
}

#[tokio::test]
async fn a_stranger_cannot_export() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranchExport(SessionBranchExport {
                at: None,
                machine_id: "m".into(),
                model: None,
                request_id: "req-x".into(),
                session_id: "s-src".into(),
                r#type: SessionBranchExport::TYPE.into(),
                vendor: Vendor::Claude,
            }),
            &relay(STRANGER, &replies),
        )
        .await;
    let result = replies
        .events()
        .into_iter()
        .find_map(|e| match e {
            DaemonEvent::SessionBranchExportResult(r) => Some(r),
            _ => None,
        })
        .expect("an answer, not silence");
    assert!(result.seed.is_none());
    assert!(result.error.unwrap().contains("not shared"));
    assert!(b.source.asked.lock().unwrap().is_empty());
}

/// Cross-machine: the target never looks the source up, and the observer on the *target* is
/// still refused — the seed is text, not a grant.
#[tokio::test]
async fn a_seed_from_another_machine_is_spawned_under_the_targets_own_gate() {
    let b = build(Vendor::Claude);
    let mut cmd = branch(Vendor::Claude);
    cmd.source_session_id = "s-elsewhere".into();
    cmd.source_machine_id = Some("m-other".into());
    cmd.cwd = Some("/here".into());
    cmd.seed = Some(BranchSeed {
        omitted_turns: 3,
        source_model: None,
        source_title: Some("Over there".into()),
        source_vendor: Vendor::Codex,
        text: SEED.into(),
        truncated: true,
        turns: 9,
    });
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(cmd.clone()),
            &relay(OBS, &replies),
        )
        .await;
    assert!(b.claude.starts().is_empty());
    assert!(replies.error_text().contains("observer role is read-only"));

    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    assert!(b.source.asked.lock().unwrap().is_empty());
    let starts = starts_of(&b.claude);
    assert_eq!(starts.len(), 1);
    assert!(!starts[0].contains_key("resume"));
    let origin = b.manager.list_session_summaries()[0]
        .branched_from
        .clone()
        .unwrap();
    assert_eq!(origin.machine_id, "m-other");
    assert_eq!(origin.title.as_deref(), Some("Over there"));
    assert_eq!(origin.truncated, Some(true));
    assert_eq!(b.claude.sessions()[0].sent().len(), 1);
}

/// Codex review of #1027: the fork identity is this launch's alone. Recorded as the conversation's
/// args, a T1 rebind relaunched it and forked the **source** again, discarding the branch.
#[tokio::test]
async fn a_rebind_resumes_the_branch_rather_than_forking_its_source_again() {
    let b = build(Vendor::Codex);
    spawn_source(&b, Vendor::Codex).await;
    b.manager
        .handle(
            ClientCommand::SessionBranch(branch(Vendor::Codex)),
            &local(&Sink::new()),
        )
        .await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.into(),
                session_id: "s-branch".into(),
                to: RebindTarget {
                    permission_mode: None,
                    vendor: None,
                    mode: None,
                    model: Some("another".into()),
                    profile_id: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &local(&replies),
        )
        .await;
    let starts = starts_of(&b.codex);
    assert_eq!(
        starts.len(),
        3,
        "the rebind relaunched: {}",
        replies.error_text()
    );
    let relaunch = &starts[2];
    assert!(!relaunch.contains_key("forkThreadId"), "{relaunch:?}");
    assert!(!relaunch.contains_key("forkLastTurnId"), "{relaunch:?}");
    assert!(relaunch.contains_key("resumeThreadId"), "{relaunch:?}");
}

/// The cut keys are the branch's alone: a caller naming them on `session.spawn` is refused.
#[tokio::test]
async fn a_spawn_naming_a_fork_key_is_refused() {
    let b = build(Vendor::Codex);
    let replies = Sink::new();
    let mut extra = std::collections::BTreeMap::new();
    extra.insert("forkThreadId".to_string(), json!("t-someone-elses"));
    b.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.into(),
                machine_id: "m".into(),
                vendor: Vendor::Codex,
                cwd: Some("/repo".into()),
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
                    extra,
                },
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &local(&replies),
        )
        .await;
    assert!(b.codex.starts().is_empty());
    assert!(
        b.out.error_text().contains("only session.branch"),
        "{}",
        b.out.error_text()
    );
}

/// A refused first send does not lose the carried conversation: the next message carries it.
#[tokio::test]
async fn a_refused_first_send_leaves_the_seed_for_the_next_message() {
    let b = build_with(Vendor::Claude, Some("the agent refused it"));
    spawn_source(&b, Vendor::Claude).await;
    let mut cmd = branch(Vendor::Codex);
    cmd.follow_up = Some("first".into());
    b.manager
        .handle(ClientCommand::SessionBranch(cmd), &local(&Sink::new()))
        .await;
    b.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                client_msg_id: "c-next".into(),
                mentions: Vec::new(),
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                session_id: "s-branch".into(),
                text: "second".into(),
                r#type: SessionInput::TYPE.into(),
                user_id: OWNER.0.into(),
                effort: None,
                reply_language: None,
            }),
            &local(&Sink::new()),
        )
        .await;
    let logged: Vec<Value> = b
        .out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .filter(|e| e.session_id == "s-branch")
        .filter_map(|e| e.event.data)
        .collect();
    assert_eq!(logged.len(), 2, "{logged:?}");
    assert!(
        logged[1]["fullText"]
            .as_str()
            .unwrap_or_default()
            .starts_with(SEED),
        "{logged:?}"
    );
    assert_eq!(logged[1]["text"], json!("second"));
}

fn provider_switch() -> SessionBranch {
    let mut cmd = branch(Vendor::Codex);
    cmd.at = None;
    cmd.provider_switch = Some(true);
    cmd.defer_input = Some(true);
    cmd.model = Some("target-model".into());
    cmd
}

#[tokio::test]
async fn a_provider_switch_stops_then_reads_latest_history_and_locks_the_source() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    *b.source.must_be_stopped.lock().unwrap() = Some(b.claude.sessions()[0].clone());
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(provider_switch()),
            &local(&replies),
        )
        .await;
    assert!(replies.error_text().is_empty(), "{}", replies.error_text());
    let source = b
        .manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-src")
        .unwrap();
    assert_eq!(source.state, cadre_protocol::generated::SessionState::Dead);
    let suspension = source.suspension.unwrap();
    assert_eq!(
        suspension.reason,
        cadre_protocol::generated::SessionSummarySuspensionReason::ProviderSwitched
    );
    assert_eq!(suspension.target_session_id.as_deref(), Some("s-branch"));
    assert!(b.codex.sessions()[0].sent().is_empty());
    let asked = b.source.asked.lock().unwrap();
    assert!(matches!(asked.last().unwrap().anchor, Anchor::Latest));
    assert_eq!(
        asked.last().unwrap().target_model.as_deref(),
        Some("target-model")
    );
}

#[tokio::test]
async fn a_suspended_source_refuses_input_and_rebind_until_explicitly_resumed() {
    use cadre_protocol::generated::{SessionResume, SessionSetModel};
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    let ctx = local(&replies);
    b.manager
        .handle(ClientCommand::SessionBranch(provider_switch()), &ctx)
        .await;
    let input = SessionInput {
        client_msg_id: "try-send".into(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        session_id: "s-src".into(),
        text: "continue original".into(),
        user_id: OWNER.0.into(),
        plugin_origin: None,
        effort: None,
        reply_language: None,
        r#type: SessionInput::TYPE.into(),
    };
    b.manager
        .handle(ClientCommand::SessionInput(input.clone()), &ctx)
        .await;
    b.manager
        .handle(
            ClientCommand::SessionSetModel(SessionSetModel {
                session_id: "s-src".into(),
                model: "other".into(),
                r#type: SessionSetModel::TYPE.into(),
            }),
            &ctx,
        )
        .await;
    assert!(replies.error_text().contains("suspended"));
    assert_eq!(b.claude.starts().len(), 1);
    b.manager
        .handle(
            ClientCommand::SessionResume(SessionResume {
                session_id: "s-src".into(),
                client_msg_id: "resume".into(),
                r#type: SessionResume::TYPE.into(),
            }),
            &ctx,
        )
        .await;
    assert!(b
        .manager
        .list_session_summaries()
        .iter()
        .find(|s| s.session_id == "s-src")
        .unwrap()
        .suspension
        .is_none());
    assert_eq!(
        b.claude.starts().len(),
        1,
        "unlocking does not start a process"
    );
    b.manager
        .handle(ClientCommand::SessionInput(input), &ctx)
        .await;
    assert_eq!(
        b.claude.starts().len(),
        2,
        "next prompt resumes the original"
    );
    assert_eq!(
        b.codex.starts().len(),
        1,
        "the switched chat remains separate"
    );
}

#[tokio::test]
async fn a_provider_switch_is_idempotent_and_refuses_incompatible_source_options() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let ctx = local(&Sink::new());
    b.manager
        .handle(ClientCommand::SessionBranch(provider_switch()), &ctx)
        .await;
    b.manager
        .handle(ClientCommand::SessionBranch(provider_switch()), &ctx)
        .await;
    assert_eq!(b.codex.starts().len(), 1);
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    for kind in 0..4 {
        let mut cmd = provider_switch();
        match kind {
            0 => cmd.at = branch(Vendor::Codex).at,
            1 => cmd.vendor = Vendor::Claude,
            2 => cmd.seed = deferred_branch(Vendor::Codex).seed,
            _ => cmd.source_machine_id = Some("elsewhere".into()),
        }
        b.manager
            .handle(ClientCommand::SessionBranch(cmd), &ctx)
            .await;
    }
    assert!(b.codex.starts().is_empty());
    assert_eq!(b.claude.sessions()[0].stops(), 0);
}

#[tokio::test]
async fn source_suspension_and_target_relationship_survive_sqlite_reload() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteConversationStore::new(dir.path().join("cadre.db")));
    let b = build_with_meta(Vendor::Claude, None, Some(store.clone()), false);
    spawn_source(&b, Vendor::Claude).await;
    b.manager
        .handle(
            ClientCommand::SessionBranch(provider_switch()),
            &local(&Sink::new()),
        )
        .await;
    let rows = store.load().await.unwrap();
    let suspension: Value = serde_json::from_str(
        rows.iter()
            .find(|r| r.session_id == "s-src")
            .unwrap()
            .suspension
            .as_deref()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(suspension["targetSessionId"], "s-branch");
    let next = build_with_meta(Vendor::Claude, None, Some(store), false);
    next.manager.hydrate_session_meta().await;
    assert!(next
        .manager
        .list_session_summaries()
        .iter()
        .find(|s| s.session_id == "s-src")
        .unwrap()
        .suspension
        .is_some());
    // A restart must also enforce the barrier on re-registered rows.
    assert!(rows
        .iter()
        .find(|r| r.session_id == "s-branch")
        .unwrap()
        .branched_from
        .as_ref()
        .unwrap()
        .contains("s-src"));
}
#[tokio::test]
async fn provider_switch_and_resume_keep_the_source_safe_when_metadata_saving_fails() {
    use cadre_daemon_support::session_meta::{SessionMetaRecord, SessionMetaStoreError};
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Store {
        fail: AtomicBool,
        rows: Mutex<Vec<SessionMetaRecord>>,
    }
    #[async_trait::async_trait]
    impl SessionMetaStore for Store {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            Ok(self.rows.lock().unwrap().clone())
        }
        async fn save(&self, rows: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            if self.fail.load(Ordering::SeqCst) {
                return Err(SessionMetaStoreError::Store("disk full".into()));
            }
            *self.rows.lock().unwrap() = rows.to_vec();
            Ok(())
        }
    }
    let store = Arc::new(Store {
        fail: AtomicBool::new(false),
        rows: Mutex::new(Vec::new()),
    });
    let b = build_with_meta(Vendor::Claude, None, Some(store.clone()), false);
    spawn_source(&b, Vendor::Claude).await;
    store.fail.store(true, Ordering::SeqCst);
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(provider_switch()),
            &local(&replies),
        )
        .await;
    assert!(replies
        .error_text()
        .contains("could not save source suspension"));
    assert_eq!(b.claude.sessions()[0].stops(), 0);
    assert!(b.codex.starts().is_empty());
    assert!(b
        .manager
        .list_session_summaries()
        .iter()
        .find(|s| s.session_id == "s-src")
        .unwrap()
        .suspension
        .is_none());
    store.fail.store(false, Ordering::SeqCst);
    b.manager
        .handle(
            ClientCommand::SessionBranch(provider_switch()),
            &local(&replies),
        )
        .await;
    assert_eq!(b.codex.starts().len(), 1);
    store.fail.store(true, Ordering::SeqCst);
    b.manager
        .handle(
            ClientCommand::SessionResume(cadre_protocol::generated::SessionResume {
                session_id: "s-src".into(),
                client_msg_id: "resume".into(),
                r#type: "session.resume".into(),
            }),
            &local(&replies),
        )
        .await;
    assert!(replies.error_text().contains("could not save the resume"));
    assert!(b
        .manager
        .list_session_summaries()
        .iter()
        .find(|s| s.session_id == "s-src")
        .unwrap()
        .suspension
        .is_some());
    assert_eq!(b.claude.starts().len(), 1);
}

#[tokio::test]
async fn provider_switch_requires_write_access_to_the_source_even_with_machine_write_access() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    b.manager.set_default_role(STRANGER.0, Role::Collaborator);
    b.manager
        .handle(
            ClientCommand::RoleGrant(cadre_protocol::generated::RoleGrant {
                session_id: "s-src".into(),
                user_id: STRANGER.0.into(),
                role: Role::Observer,
                r#type: "role.grant".into(),
            }),
            &local(&Sink::new()),
        )
        .await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionBranch(provider_switch()),
            &relay(STRANGER, &replies),
        )
        .await;
    assert!(replies.error_text().contains("observer role is read-only"));
    assert_eq!(b.claude.sessions()[0].stops(), 0);
    assert!(b.codex.starts().is_empty());
}
#[tokio::test]
async fn a_suspended_codex_source_restores_its_cadre_identity_and_claims_its_native_thread() {
    use cadre_daemon_support::conversation::store::SqliteConversationStore;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteConversationStore::new(dir.path().join("cadre.db")));
    let b = build_with_meta(Vendor::Codex, None, Some(store.clone()), false);
    spawn_source(&b, Vendor::Codex).await;
    let mut command = provider_switch();
    command.vendor = Vendor::Claude;
    b.manager
        .handle(ClientCommand::SessionBranch(command), &local(&Sink::new()))
        .await;
    let next = build_with_meta(Vendor::Codex, None, Some(store), false);
    next.manager.hydrate_session_meta().await;
    assert!(
        next.manager.is_claimed("t-native"),
        "discovery must not register an unlocked duplicate"
    );
    let summary = next
        .manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-src")
        .unwrap();
    assert_eq!(summary.vendor, Vendor::Codex);
    assert_eq!(summary.state, cadre_protocol::generated::SessionState::Dead);
    assert_eq!(
        summary.suspension.unwrap().target_session_id.as_deref(),
        Some("s-branch")
    );
}

#[tokio::test]
async fn concurrent_duplicate_provider_switches_each_receive_the_same_created_session() {
    let b = build(Vendor::Claude);
    spawn_source(&b, Vendor::Claude).await;
    let left = Sink::new();
    let right = Sink::new();
    let left_ctx = local(&left);
    let right_ctx = local(&right);
    tokio::join!(
        b.manager
            .handle(ClientCommand::SessionBranch(provider_switch()), &left_ctx),
        b.manager
            .handle(ClientCommand::SessionBranch(provider_switch()), &right_ctx)
    );
    assert_eq!(b.codex.starts().len(), 1);
    assert!(left.error_text().is_empty(), "{}", left.error_text());
    assert!(right.error_text().is_empty(), "{}", right.error_text());
}

#[tokio::test]
async fn unreadable_suspension_metadata_prevents_implicit_resume() {
    use cadre_daemon_support::session_meta::{SessionMetaRecord, SessionMetaStoreError};
    struct Unreadable;
    #[async_trait::async_trait]
    impl SessionMetaStore for Unreadable {
        async fn load(&self) -> Result<Vec<SessionMetaRecord>, SessionMetaStoreError> {
            Err(SessionMetaStoreError::Store("unreadable metadata".into()))
        }
        async fn save(&self, _: &[SessionMetaRecord]) -> Result<(), SessionMetaStoreError> {
            Ok(())
        }
    }
    let b = build_with_meta(Vendor::Claude, None, Some(Arc::new(Unreadable)), false);
    b.manager.hydrate_session_meta().await;
    spawn_source(&b, Vendor::Claude).await;
    let replies = Sink::new();
    b.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                session_id: "s-src".into(),
                client_msg_id: "send".into(),
                user_id: OWNER.0.into(),
                text: "continue".into(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
                r#type: "session.input".into(),
            }),
            &local(&replies),
        )
        .await;
    assert!(replies.error_text().contains("suspended"));
    assert!(b.claude.sessions()[0].sent().is_empty());
}
