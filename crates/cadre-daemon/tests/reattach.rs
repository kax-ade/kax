//! #1476: a CADRE chat and its vendor transcript, linked as soon as the agent names it, and
//! re-linked when an older daemon never did.
//!
//! # Mutation log
//!
//! | mutation | tests that went red |
//! |---|---|
//! | `track_native_id` not called from the pump | `a_chat_whose_cli_names_its_transcript_after_the_spawn…`, `a_named_chat_files_its_artifact_on_its_first_settled_turn` |
//! | `CaptureLoop::poke` a no-op | the same two |
//! | `attach_orphan_transcript` returns `None` | `a_transcript_an_older_daemon_never_filed_is_attached…` |
//! | the uniqueness check in `attach_orphan_transcript` removed | `two_chats_in_one_folder_at_that_moment…` |
//! | the binding-span check removed | `a_transcript_created_outside_every_binding…` |
//! | filed conversations dropped from the owner count | `a_chat_with_a_transcript_filed_still_counts…` |
//! | `track_native_id` never returning the mirror to retire | `a_mirror_discovery_listed_before…` |
//! | `register_deferred_mirror_with_origin` not asking `is_claimed` | `a_mirror_registered_after_the_agent_named…` |

mod common;

use std::sync::Arc;
use std::time::Duration;

use cadre_daemon::reattach::FoundTranscript;
use cadre_daemon::testing::{seq_ids, EventQueue, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, LocateTranscript, NormalizedEvent, SessionManager};
use cadre_daemon_support::conversation::store::{
    ConversationStore, NewConversation, SqliteConversationStore,
};
use cadre_daemon_support::conversation::vault::TranscriptVault;
use cadre_protocol::generated::{
    BindingSpec, ClientCommand, EventKind, SessionMode, SessionSpawn, SpawnArgs, Vendor,
};
use common::archive::TempDir;
use common::{quiet_ctx, spawn_args};
use serde_json::json;

/// A locator that knows the vendor's naming rule and nothing else: `<dir>/<id>.jsonl`, where the id
/// is the one the agent reported, else the session's own — the rule `VendorTranscripts` follows.
/// A fixed path would find a file for an id nobody knew, which is the failure this is about.
struct ById(std::path::PathBuf);

#[async_trait::async_trait]
impl LocateTranscript for ById {
    async fn locate(
        &self,
        _vendor: Vendor,
        session_id: &str,
        vendor_session_id: Option<&str>,
    ) -> Option<std::path::PathBuf> {
        let path = self
            .0
            .join(format!("{}.jsonl", vendor_session_id.unwrap_or(session_id)));
        path.exists().then_some(path)
    }
}

struct Chat {
    manager: SessionManager,
    store: Arc<SqliteConversationStore>,
    adapter: Arc<FakeAdapter>,
    dir: TempDir,
}

/// One manager with a real `cadre.db`, a vault, and a capture loop that never fires on its own —
/// so anything filed promptly was filed by the poke, not by the timer.
fn chat(vendor_session_id: Option<&str>) -> Chat {
    let dir = TempDir::new("cadre-1476");
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        keep_open: true,
        vendor_session_id: vendor_session_id.map(str::to_owned),
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<dyn cadre_daemon::AgentAdapter>);
    let store = Arc::new(SqliteConversationStore::new(dir.join("cadre.db")));
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.conversations = Some(Arc::clone(&store) as Arc<dyn ConversationStore>);
    deps.vault = Some(Arc::new(TranscriptVault::new(dir.join("vault"))));
    deps.locate_transcript = Some(Arc::new(ById(dir.join("projects"))));
    deps.capture_interval_ms = 1_000_000;
    std::fs::create_dir_all(dir.join("projects")).unwrap();
    std::fs::create_dir_all(dir.join("wt")).unwrap();
    Chat {
        manager: SessionManager::new(deps),
        store,
        adapter,
        dir,
    }
}

async fn spawn(chat: &Chat) {
    let args: SpawnArgs = spawn_args();
    chat.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some(chat.dir.join("wt").to_string_lossy().into_owned()),
                args,
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;
}

fn queue(chat: &Chat) -> EventQueue {
    chat.adapter.last_session().expect("spawned").queue()
}

/// Wait for the conversation a native id is filed under, up to two seconds.
async fn filed(store: &SqliteConversationStore, native: &str) -> Option<String> {
    for _ in 0..200 {
        if let Some(found) = store.conversation_for_native_id(native).await.unwrap() {
            return Some(found);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    None
}

/// **The UI-created chat of the report.** Its CLI chose the transcript's id itself and said so on
/// its first `system/init`; the daemon must follow it, claim it from discovery, and file the
/// `artifact` row then — not ten seconds later, and not never.
#[tokio::test]
async fn a_chat_whose_cli_names_its_transcript_after_the_spawn_is_filed_at_once() {
    let chat = chat(None);
    spawn(&chat).await;
    let session = chat.adapter.last_session().expect("spawned");
    assert!(!chat.manager.is_claimed("8d2344a8-cli-minted"));

    chat.dir.write(
        "projects/8d2344a8-cli-minted.jsonl",
        b"{\"type\":\"user\"}\n",
    );
    session.report_vendor_session_id("8d2344a8-cli-minted");
    queue(&chat).push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "init" }),
    ));

    assert_eq!(
        filed(&chat.store, "8d2344a8-cli-minted").await.as_deref(),
        Some("c-1"),
        "the chat's transcript was never filed under its conversation"
    );
    // Discovery will not list it a second time…
    assert!(chat.manager.is_claimed("8d2344a8-cli-minted"));
    // …and a history read or a provider switch looks for it under the id the CLI chose.
    let roster = chat.manager.search_roster();
    assert_eq!(
        roster[0].vendor_session_id.as_deref(),
        Some("8d2344a8-cli-minted")
    );
}

/// **The duplicate of the report, retired.** Discovery reached the transcript before the agent
/// named it and listed it as an outside conversation; once the agent names it, that row goes.
#[tokio::test]
async fn a_mirror_discovery_listed_before_the_agent_named_the_transcript_is_retired() {
    let chat = chat(None);
    spawn(&chat).await;
    let factory: cadre_daemon::MirrorFactory = Arc::new(|_| {
        Box::pin(async { Err(cadre_daemon::AgentError::new("not materialised here")) })
    });
    chat.manager.register_deferred_mirror(
        "8d2344a8-cli-minted",
        "m",
        Vendor::Claude,
        "/elsewhere",
        factory,
        None,
        None,
        None,
        None,
        None,
        cadre_protocol::generated::SessionStatus::Running,
    );
    let listed = |manager: &SessionManager| {
        manager
            .list_session_summaries()
            .into_iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>()
    };
    assert!(listed(&chat.manager).contains(&"8d2344a8-cli-minted".to_string()));

    chat.adapter
        .last_session()
        .expect("spawned")
        .report_vendor_session_id("8d2344a8-cli-minted");
    queue(&chat).push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "init" }),
    ));
    for _ in 0..200 {
        if !listed(&chat.manager).contains(&"8d2344a8-cli-minted".to_string()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(listed(&chat.manager), vec!["s-1".to_string()]);
}

/// The other ordering: discovery decided before the agent named the transcript, awaited, and
/// registers afterwards. The registration itself must refuse it, or nothing would ever retire it.
/// (Raised by an independent review.)
#[tokio::test]
async fn a_mirror_registered_after_the_agent_named_the_transcript_is_refused() {
    let chat = chat(None);
    spawn(&chat).await;
    chat.adapter
        .last_session()
        .expect("spawned")
        .report_vendor_session_id("8d2344a8-cli-minted");
    queue(&chat).push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "init" }),
    ));
    let factory: cadre_daemon::MirrorFactory = Arc::new(|_| {
        Box::pin(async { Err(cadre_daemon::AgentError::new("not materialised here")) })
    });
    chat.manager.register_deferred_mirror(
        "8d2344a8-cli-minted",
        "m",
        Vendor::Claude,
        "/elsewhere",
        factory,
        None,
        None,
        None,
        None,
        None,
        cadre_protocol::generated::SessionStatus::Running,
    );
    let listed: Vec<String> = chat
        .manager
        .list_session_summaries()
        .into_iter()
        .map(|s| s.session_id)
        .collect();
    assert_eq!(listed, vec!["s-1".to_string()]);
}

/// The fixed spawn: the transcript is named after the chat, so the id is known from the start —
/// but the file only exists once a turn has run. The first settled turn files it.
#[tokio::test]
async fn a_named_chat_files_its_artifact_on_its_first_settled_turn() {
    let chat = chat(Some("s-1"));
    spawn(&chat).await;
    chat.dir
        .write("projects/s-1.jsonl", b"{\"type\":\"user\"}\n");
    queue(&chat).push(NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result" }),
    ));
    assert_eq!(filed(&chat.store, "s-1").await.as_deref(), Some("c-1"));
}

// ───────────────────────────────────────────── the repair, after a restart

const WT: &str = r"C:\Users\ada\GameDesinger\.cadre\worktrees\fd187b79";

fn sdk() -> BindingSpec {
    BindingSpec {
        vendor: Vendor::Claude,
        mode: SessionMode::Sdk,
        model: None,
        profile_id: None,
        permission_mode: None,
        endpoint: None,
        mcp: None,
        cols: None,
        rows: None,
    }
}

/// A `cadre.db` an older daemon left behind: conversations that ran Claude, none of them filed.
async fn older_daemons_db(
    dir: &TempDir,
    rows: &[(&str, &str, &str)],
) -> Arc<SqliteConversationStore> {
    let store = Arc::new(SqliteConversationStore::new(dir.join("cadre.db")));
    for (id, cwd, started) in rows {
        store
            .create_conversation(NewConversation {
                id: (*id).into(),
                cwd: Some((*cwd).into()),
                at: (*started).into(),
                ..NewConversation::default()
            })
            .await
            .unwrap();
        store.open_binding(id, sdk(), started).await.unwrap();
    }
    store
}

/// A fresh daemon over that database — the restart after updating.
fn restarted(store: &Arc<SqliteConversationStore>) -> SessionManager {
    let mut deps = Deps::new(Arc::new(AdapterRegistry::new()));
    deps.conversations = Some(Arc::clone(store) as Arc<dyn ConversationStore>);
    SessionManager::new(deps)
}

fn ms(stamp: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(stamp)
        .unwrap()
        .timestamp_millis()
}

fn found<'a>(native: &'a str, cwd: &'a str, created: &str) -> FoundTranscript<'a> {
    FoundTranscript {
        vendor: Vendor::Claude,
        native_id: native,
        cwd,
        path: std::path::Path::new("/projects/x.jsonl"),
        created_ms: Some(ms(created)),
        machine_id: "m",
    }
}

/// **Existing duplicates reconcile on the next start.** The chat of the report: its worktree's
/// conversation has no transcript filed, and discovery finds one CADRE's host started there while
/// that chat was bound — spelled the way Claude records a Windows cwd, not the way CADRE does.
#[tokio::test]
async fn a_transcript_an_older_daemon_never_filed_is_attached_to_its_chat() {
    let dir = TempDir::new("cadre-1476-repair");
    let store = older_daemons_db(
        &dir,
        &[
            ("c0e3ccd6", WT, "2026-10-26T01:00:00.000Z"),
            (
                "other",
                r"C:\Users\ada\GameDesinger\.cadre\worktrees\09a3c126",
                "2026-10-26T01:00:00.000Z",
            ),
        ],
    )
    .await;
    let manager = restarted(&store);

    let claude_spelling = "c:/users/ada/gamedesinger/.cadre/worktrees/fd187b79/";
    assert_eq!(
        manager
            .attach_orphan_transcript(found(
                "8d2344a8",
                claude_spelling,
                "2026-10-26T01:02:00.000Z"
            ))
            .await
            .as_deref(),
        Some("c0e3ccd6")
    );
    assert_eq!(
        store
            .conversation_for_native_id("8d2344a8")
            .await
            .unwrap()
            .as_deref(),
        Some("c0e3ccd6")
    );
    // Once filed it is never moved, and a second sweep is a no-op.
    assert_eq!(
        manager
            .attach_orphan_transcript(found("8d2344a8", WT, "2026-10-26T01:02:00.000Z"))
            .await,
        None
    );
}

/// **Never merge two genuinely different sessions.** Two chats bound in one folder at the moment the
/// transcript was created: either could own it, so neither gets it.
#[tokio::test]
async fn two_chats_in_one_folder_at_that_moment_get_neither() {
    let dir = TempDir::new("cadre-1476-ambiguous");
    let project = r"C:\Users\ada\GameDesinger";
    let store = older_daemons_db(
        &dir,
        &[
            ("a", project, "2026-10-26T01:00:00.000Z"),
            ("b", project, "2026-10-26T01:01:00.000Z"),
        ],
    )
    .await;
    let manager = restarted(&store);
    assert_eq!(
        manager
            .attach_orphan_transcript(found("8d2344a8", project, "2026-10-26T01:05:00.000Z"))
            .await,
        None
    );
    assert_eq!(
        store.conversation_for_native_id("8d2344a8").await.unwrap(),
        None
    );
}

/// **A filed neighbour is still a possible owner.** A conversation that has one transcript filed
/// can write another (a `/clear`, a fork) that an older daemon never filed. Leaving it out of the
/// count would hand that transcript to the only *unfiled* chat bound in the folder at the time.
/// (Raised by an independent review.)
#[tokio::test]
async fn a_chat_with_a_transcript_filed_still_counts_as_a_possible_owner() {
    let dir = TempDir::new("cadre-1476-filed");
    let project = r"C:\Users\ada\GameDesinger";
    let store = older_daemons_db(
        &dir,
        &[
            ("filed", project, "2026-10-26T01:00:00.000Z"),
            ("unfiled", project, "2026-10-26T01:01:00.000Z"),
        ],
    )
    .await;
    store
        .record_artifact(cadre_daemon_support::conversation::store::ArtifactRecord {
            conversation_id: "filed".into(),
            vendor: Vendor::Claude,
            native_session_id: "first".into(),
            machine_id: "m".into(),
            path: "/projects/first.jsonl".into(),
            project_key: None,
            subpath: None,
            seq_from: None,
            seq_to: None,
            owned: true,
        })
        .await
        .unwrap();
    let manager = restarted(&store);
    assert_eq!(
        manager
            .attach_orphan_transcript(found("second", project, "2026-10-26T01:05:00.000Z"))
            .await,
        None
    );
    assert_eq!(
        store.conversation_for_native_id("second").await.unwrap(),
        None
    );
}

/// A transcript started before the chat was ever bound, or in another folder, is somebody else's.
#[tokio::test]
async fn a_transcript_created_outside_every_binding_or_elsewhere_is_left_alone() {
    let dir = TempDir::new("cadre-1476-outside");
    let store = older_daemons_db(&dir, &[("c0e3ccd6", WT, "2026-10-26T01:00:00.000Z")]).await;
    let manager = restarted(&store);
    assert_eq!(
        manager
            .attach_orphan_transcript(found("before", WT, "2026-10-25T23:00:00.000Z"))
            .await,
        None
    );
    assert_eq!(
        manager
            .attach_orphan_transcript(found(
                "elsewhere",
                r"C:\Users\ada\GameDesinger\.cadre\worktrees\09a3c126",
                "2026-10-26T01:02:00.000Z"
            ))
            .await,
        None
    );
    // No creation time on record: no evidence, no attachment.
    let mut undated = found("undated", WT, "2026-10-26T01:02:00.000Z");
    undated.created_ms = None;
    assert_eq!(manager.attach_orphan_transcript(undated).await, None);
    assert_eq!(
        store.conversation_for_native_id("before").await.unwrap(),
        None
    );
}

/// **The in-memory half.** A chat this daemon is running whose transcript discovery reached before
/// its capture pass did: claimed — so not listed — and filed under the chat's conversation, but only
/// where the transcript ran in the chat's folder.
#[tokio::test]
async fn a_claimed_transcript_is_filed_under_the_chat_that_owns_it() {
    let chat = chat(Some("s-1"));
    spawn(&chat).await;
    let cwd = chat.dir.join("wt").to_string_lossy().into_owned();
    let path = chat.dir.join("projects/s-1.jsonl");
    let elsewhere = FoundTranscript {
        vendor: Vendor::Claude,
        native_id: "s-1",
        cwd: "/not/the/chats/folder",
        path: &path,
        created_ms: None,
        machine_id: "m",
    };
    assert_eq!(
        chat.manager.attach_claimed_transcript(elsewhere).await,
        None
    );
    let here = FoundTranscript {
        cwd: &cwd,
        ..elsewhere
    };
    assert_eq!(
        chat.manager
            .attach_claimed_transcript(here)
            .await
            .as_deref(),
        Some("c-1")
    );
    assert_eq!(
        chat.store
            .conversation_for_native_id("s-1")
            .await
            .unwrap()
            .as_deref(),
        Some("c-1")
    );
}
