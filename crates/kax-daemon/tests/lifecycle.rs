//! `manager.lifecycle.test.ts`, plus the parts of `manager.spawn.test.ts` and
//! `manager.mirror.test.ts` this crate carries: spawn, the derived state, teardown, discovered
//! mirrors, and write-intent awakening.

mod common;

use std::sync::{Arc, Mutex};

use common::{ctx, quiet_ctx, spawn_args, spawn_command, Harness, HarnessOptions, Sink};
use kax_daemon::testing::{FakeAdapter, FakeAdapterOptions, FixedProbe, MutableProbe};
use kax_daemon::{AgentAdapter, NormalizedEvent, SpawnOptions};
use kax_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, SessionAttach, SessionInput, SessionMode,
    SessionOccupant, SessionOccupantKind, SessionRename, SessionSpawn, SessionState, SessionStatus,
    SessionTakeover, SpawnArgs, Vendor,
};
use serde_json::json;

fn attach(session_id: &str) -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: session_id.to_string(),
        from_seq: 0,
    })
}

fn input(session_id: &str, text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: session_id.to_string(),
        user_id: "u-1".to_string(),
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

// ------------------------------------------------- attaching to a session that is not here

/// **new.** An attach for a session this daemon does not have is refused *to the requester*, and the
/// refusal has to actually reach them.
///
/// Chased down from the far end: over a real relay, `kax attach` on a session id that the relay's
/// registry still lists but the machine no longer has wrote nothing to either stream and exited 0.
/// The daemon's side of that is this reply, and nothing pinned it — so the first question was whether
/// it is sent at all. It is, and this is the test that says so, which narrows the remaining silence
/// to the path between here and the client.
///
/// Replied, not broadcast: one connection's mistake is not news for every other client attached to
/// this daemon. The assertion checks both halves — the requester hears it, and the broadcast sink
/// does not.
#[tokio::test]
async fn an_attach_for_a_session_this_daemon_does_not_have_is_refused_to_the_asker() {
    let h = Harness::build(HarnessOptions::default());
    let asker = Sink::new();

    h.manager
        .handle(
            attach("s-not-here"),
            &ctx("c-1", Some(("u-1", "Ann")), &asker),
        )
        .await;

    assert_eq!(
        asker.errors(),
        vec!["unknown session s-not-here".to_string()],
        "the asker is told, in the daemon's own words"
    );
    assert!(
        h.out.errors().is_empty(),
        "and nobody else is: {:?}",
        h.out.errors()
    );
}

// ------------------------------------------------------------------ spawn

#[tokio::test]
async fn emits_created_then_ended_around_an_agent_that_exits() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![(EventKind::AssistantText, json!({ "text": "hi" }))],
        keep_open: false,
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    assert_eq!(
        h.out.lifecycle_changes(),
        vec!["created".to_string(), "ended".to_string()]
    );
}

/// A spawn announces itself before the agent's first event, and the summary it carries is derived
/// rather than stored: `alive` for exactly as long as the process runs.
#[tokio::test]
async fn a_spawned_session_reads_alive_and_carries_its_mode() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert_eq!(h.manager.state_of("s-1"), SessionState::Alive);
    let summary = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(summary.session_id, "s-1");
    assert_eq!(summary.state, SessionState::Alive);
    assert_eq!(summary.mode, Some(SessionMode::Sdk));
    assert_eq!(summary.tracked, Some(true));
    assert!(summary.conversation_id.is_some());
}

#[tokio::test]
async fn the_first_event_is_the_spawned_status() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let status = h.out.session_events(EventKind::Status).remove(0);
    assert_eq!(status.seq, 0);
    assert_eq!(status.event.data.unwrap(), json!({ "phase": "spawned" }));
}

/// A stream failure that carries a structured record reaches clients whole on the `error` event,
/// not as its sentence alone: a provider worker's `workerFailure` names the turn in flight and how
/// to resume, which is what a client needs to offer recovery.
#[tokio::test]
async fn a_stream_failure_carries_its_structured_record_onto_the_error_event() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let record = json!({ "turnInFlight": { "turnId": "s/turn-1", "acknowledged": true }, "recovery": "resume" });
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push_error_with_data("the worker failed", json!({ "workerFailure": record }));
    h.settle().await;
    let error = h
        .out
        .session_events(EventKind::Error)
        .pop()
        .expect("an error event");
    assert_eq!(
        error.event.data.unwrap(),
        json!({ "message": "the worker failed", "workerFailure": record })
    );
}

/// A CLI update stops the chats the person confirmed and no others: one started after the plan was
/// read was never shown, so it keeps running.
#[tokio::test]
async fn stopping_confirmed_sessions_leaves_a_later_one_running() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let confirmed = h
        .manager
        .executing_for(kax_protocol::generated::Vendor::Claude);
    assert_eq!(confirmed.len(), 1, "one running chat when the plan is read");

    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let running = h
        .manager
        .executing_for(kax_protocol::generated::Vendor::Claude);
    assert_eq!(running.len(), 2);

    let stopped = h
        .manager
        .stop_sessions(kax_protocol::generated::Vendor::Claude, &confirmed)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(stopped, 1);
    let left = h
        .manager
        .executing_for(kax_protocol::generated::Vendor::Claude);
    assert_eq!(left.len(), 1);
    assert!(
        !confirmed.contains(&left[0]),
        "the later chat is the one still running"
    );
}

/// **#1371.** A chat a CLI update ended is still a conversation: it stays on the roster, reads
/// `dead`, and the next message resumes it at the same id under the new build.
///
/// The update used to retire each confirmed chat outright, which dropped its summary. The pane the
/// reader still had open then answered every message with `unknown session <id>`, forever.
#[tokio::test]
async fn a_chat_a_cli_update_ended_resumes_on_the_next_message() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let confirmed = h.manager.executing_for(Vendor::Claude);
    assert_eq!(confirmed, vec!["s-1".to_string()]);

    let stopped = h
        .manager
        .stop_sessions(Vendor::Claude, &confirmed)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(stopped, 1);
    assert!(
        h.manager.executing_for(Vendor::Claude).is_empty(),
        "the update still ends the agent"
    );
    assert_eq!(
        h.manager.list_sessions(),
        vec!["s-1".to_string()],
        "the conversation is still on the roster"
    );
    assert_eq!(h.manager.state_of("s-1"), SessionState::Dead);

    let out = Sink::new();
    h.manager
        .handle(
            input("s-1", "carry on"),
            &ctx("c-1", Some(("u-1", "Alice")), &out),
        )
        .await;
    h.settle().await;

    assert!(
        !h.out.error_text().contains("unknown session")
            && !out.error_text().contains("unknown session"),
        "the daemon forgot the conversation: {} {}",
        h.out.error_text(),
        out.error_text()
    );
    assert_eq!(h.manager.state_of("s-1"), SessionState::Alive);
    assert_eq!(
        h.adapter.starts().len(),
        2,
        "the conversation was started again"
    );
    let resumed = h.adapter.starts().pop().unwrap();
    assert_eq!(
        resumed.args.get("resume").and_then(|v| v.as_str()),
        Some("s-1"),
        "resumed, not started fresh: {:?}",
        resumed.args
    );
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["carry on".to_string()]
    );
    assert_eq!(
        h.manager.list_sessions(),
        vec!["s-1".to_string()],
        "one entry, not a fork"
    );
}

/// **#1371 review.** While the CLI is being replaced, a message into a chat the update ended is
/// refused by name rather than resuming the old binary mid-update; once the update is over, the
/// same message resumes it.
#[tokio::test]
async fn a_chat_is_not_resumed_while_its_cli_is_being_updated() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let confirmed = h.manager.executing_for(Vendor::Claude);
    h.manager.begin_vendor_update(Vendor::Claude);
    h.manager
        .stop_sessions(Vendor::Claude, &confirmed)
        .await
        .unwrap();
    h.settle().await;

    let out = Sink::new();
    h.manager
        .handle(
            input("s-1", "too soon"),
            &ctx("c-1", Some(("u-1", "Alice")), &out),
        )
        .await;
    h.settle().await;
    assert_eq!(
        h.adapter.starts().len(),
        1,
        "nothing was started mid-update"
    );
    assert_eq!(h.manager.state_of("s-1"), SessionState::Dead);
    assert!(
        out.error_text()
            .contains("is being updated on this machine"),
        "the refusal says why: {}",
        out.error_text()
    );

    h.manager.end_vendor_update(Vendor::Claude);
    h.manager
        .handle(
            input("s-1", "now"),
            &ctx("c-1", Some(("u-1", "Alice")), &out),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("s-1"), SessionState::Alive);
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["now".to_string()]
    );
}

/// **#1371 review, second route.** A switch to the terminal on a chat the update ended is a rebind,
/// and for a conversation KAX started it reaches a relaunch without passing through `awaken`. It
/// is refused mid-update too.
#[tokio::test]
async fn a_chat_is_not_rebound_while_its_cli_is_being_updated() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let confirmed = h.manager.executing_for(Vendor::Claude);
    h.manager.begin_vendor_update(Vendor::Claude);
    h.manager
        .stop_sessions(Vendor::Claude, &confirmed)
        .await
        .unwrap();
    h.settle().await;

    let out = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionRebind(kax_protocol::generated::SessionRebind {
                r#type: kax_protocol::generated::SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: kax_protocol::generated::RebindTarget {
                    profile_id: None,
                    mode: Some(SessionMode::Pty),
                    permission_mode: None,
                    vendor: None,
                    model: None,
                    endpoint: None,
                    mcp_servers: None,
                    cols: None,
                    rows: None,
                    restart: None,
                },
                accept_tier: kax_protocol::generated::RebindTier::T1,
                interrupt: false,
            }),
            &ctx("c-1", Some(("u-1", "Alice")), &out),
        )
        .await;
    h.settle().await;
    assert_eq!(
        h.adapter.starts().len(),
        1,
        "nothing was started mid-update"
    );
    assert!(
        out.error_text()
            .contains("is being updated on this machine"),
        "the refusal says why: {}",
        out.error_text()
    );
    h.manager.end_vendor_update(Vendor::Claude);
}

/// The Codex half of #1371, which is the vendor the report came from. A Codex rollout is named
/// after a thread id the agent reports only once it is running, so resuming on KAX's session id
/// would resume nothing: the ended chat has to keep the thread id it learned and resume on that.
#[tokio::test]
async fn a_codex_chat_a_cli_update_ended_resumes_its_own_thread() {
    let codex = FakeAdapter::new(FakeAdapterOptions {
        id: "codex-app-server".into(),
        vendor: Some(Vendor::Codex),
        keep_open: true,
        vendor_session_id: Some("t-native".into()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = kax_daemon::AdapterRegistry::new();
    registry.register(Arc::clone(&codex) as Arc<_>);
    let mut deps = kax_daemon::Deps::new(Arc::new(registry));
    deps.new_id = kax_daemon::testing::seq_ids(&["s-codex"]);
    let manager = kax_daemon::SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let mut spawn = spawn_command();
    if let ClientCommand::SessionSpawn(cmd) = &mut spawn {
        cmd.vendor = Vendor::Codex;
        cmd.args.adapter_id = None;
    }
    manager
        .handle(spawn, &ctx("c-1", Some(("u-1", "Alice")), &out))
        .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    let confirmed = manager.executing_for(Vendor::Codex);
    assert_eq!(
        confirmed,
        vec!["s-codex".to_string()],
        "{}",
        out.error_text()
    );

    assert_eq!(
        manager
            .stop_sessions(Vendor::Codex, &confirmed)
            .await
            .unwrap(),
        1
    );
    assert_eq!(manager.state_of("s-codex"), SessionState::Dead);

    manager
        .handle(
            input("s-codex", "carry on"),
            &ctx("c-1", Some(("u-1", "Alice")), &out),
        )
        .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(
        !out.error_text().contains("unknown session"),
        "the daemon forgot the conversation: {}",
        out.error_text()
    );
    assert_eq!(
        manager.state_of("s-codex"),
        SessionState::Alive,
        "{}",
        out.error_text()
    );
    let resumed = codex.starts().pop().unwrap();
    assert_eq!(
        resumed.args.get("resumeThreadId").and_then(|v| v.as_str()),
        Some("t-native"),
        "resumed on the thread, not started fresh: {:?}",
        resumed.args
    );
    assert_eq!(
        codex.last_session().unwrap().sent(),
        vec!["carry on".to_string()]
    );
    manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_spawn_for_a_vendor_with_no_adapter() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Codex,
                cwd: Some("/x".to_string()),
                args: SpawnArgs {
                    adapter_id: None,
                    ..spawn_args()
                },
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &quiet_ctx("test", None),
        )
        .await;
    assert!(
        h.out.error_text().contains("no adapter for vendor codex"),
        "{}",
        h.out.error_text()
    );
    assert!(h.manager.list_sessions().is_empty());
}

/// A refusal carries the spawn's own `requestId`, because a pre-session refusal names a session
/// nobody has ever heard of. The id is minted before the first refusal for exactly this reason.
#[tokio::test]
async fn a_refused_spawn_answers_its_request_id() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: None,
                args: spawn_args(),
                conversation_id: None,
                request_id: Some("req-7".to_string()),
                target: None,
            }),
            &quiet_ctx("test", None),
        )
        .await;
    let error = h.out.session_events(EventKind::Error).pop().unwrap();
    assert_eq!(error.request_id.as_deref(), Some("req-7"));
    assert_eq!(error.seq, kax_daemon::manager::OUT_OF_BAND_SEQ);
}

/// And a *successful* spawn answers it exactly once, from the `created` lifecycle.
#[tokio::test]
async fn a_successful_spawn_answers_its_request_id_once() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_string()),
                args: spawn_args(),
                conversation_id: None,
                request_id: Some("req-9".to_string()),
                target: None,
            }),
            &quiet_ctx("test", None),
        )
        .await;
    let answered: Vec<Option<String>> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            kax_protocol::generated::DaemonEvent::SessionLifecycle(l) => Some(l.request_id),
            _ => None,
        })
        .collect();
    assert_eq!(answered, vec![Some("req-9".to_string())]);
}

/// Invariant I1: a caller may continue a conversation, but not run a second agent for one this
/// daemon is already executing.
#[tokio::test]
async fn refuses_a_second_binding_for_a_live_conversation() {
    let h = Harness::build(HarnessOptions {
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    let conversation_id = h
        .manager
        .list_session_summaries()
        .pop()
        .unwrap()
        .conversation_id
        .unwrap();
    h.out.clear();
    h.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_string()),
                args: spawn_args(),
                conversation_id: Some(conversation_id.clone()),
                request_id: None,
                target: None,
            }),
            &quiet_ctx("test", None),
        )
        .await;
    assert!(
        h.out
            .error_text()
            .contains("already has a live binding (session s-1)"),
        "{}",
        h.out.error_text()
    );
    assert_eq!(h.manager.list_sessions(), vec!["s-1".to_string()]);
}

// -------------------------------------------------------------- modifiedAt

/// The roster's "last worked on" for a session kaxd itself runs, published on the messages the
/// daemon already sends rather than broadcast per event.
#[tokio::test]
async fn advances_modified_at_with_each_event_and_never_walks_backwards() {
    let clock = Arc::new(Mutex::new("2026-06-15T09:00:00.000Z".to_string()));
    let reader = clock.clone();
    let h = Harness::build(HarnessOptions {
        now: Arc::new(move || reader.lock().unwrap().clone()),
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    let modified = || {
        h.manager
            .list_session_summaries()
            .pop()
            .unwrap()
            .modified_at
            .unwrap()
    };
    // Spawning is itself work, so a session with no events yet is dated, not left blank.
    assert_eq!(modified(), "2026-06-15T09:00:00.000Z");

    *clock.lock().unwrap() = "2026-06-15T09:04:00.000Z".to_string();
    h.manager
        .handle(
            input("s-1", "hi"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert_eq!(modified(), "2026-06-15T09:04:00.000Z");

    *clock.lock().unwrap() = "2026-06-15T09:09:00.000Z".to_string();
    h.manager
        .handle(
            input("s-1", "again"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert_eq!(modified(), "2026-06-15T09:09:00.000Z");

    // The daemon's clock is a wall clock and can step back under NTP; the row must not.
    *clock.lock().unwrap() = "2026-06-15T09:06:00.000Z".to_string();
    h.manager
        .handle(
            input("s-1", "after a clock step"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert_eq!(modified(), "2026-06-15T09:09:00.000Z");
    assert_eq!(
        h.manager.list_session_summaries().pop().unwrap().started_at,
        "2026-06-15T09:00:00.000Z"
    );
}

// ---------------------------------------------------------------- teardown

#[tokio::test]
async fn stop_tears_down_a_session_and_prunes_its_summary() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager.stop("s-1").await;
    assert_eq!(h.adapter.last_session().unwrap().stops(), 1);
    assert!(h.manager.list_sessions().is_empty());
    assert!(h.manager.list_session_summaries().is_empty());
}

#[tokio::test]
async fn stop_all_tears_down_every_session() {
    let h = Harness::build(HarnessOptions {
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert_eq!(h.manager.list_sessions().len(), 2);
    h.manager.stop_all().await;
    assert_eq!(
        h.adapter
            .sessions()
            .iter()
            .map(|s| s.stops())
            .sum::<usize>(),
        2
    );
    assert!(h.manager.list_sessions().is_empty());
    assert!(h.manager.list_session_summaries().is_empty());
}

// ------------------------------------------------- what stopping this daemon would destroy

/// `activeSessions` counts what is **running**, and the roster it is drawn from is mostly not.
///
/// This is the assertion that separates the field from `list_session_summaries().len()`, which is
/// the obvious simplification and is wrong: an `ended` conversation still has a summary, so the
/// roster length on a working machine is many times the number of live agent processes. The number
/// is rendered to a user immediately before they confirm a restart that kills every one of them, so
/// overstating it is not the safe direction — it trains the reader to disbelieve the warning.
#[tokio::test]
async fn active_sessions_counts_running_ones_not_the_whole_roster() {
    let h = Harness::build(HarnessOptions {
        session_ids: vec!["s-1", "s-2"],
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert_eq!(h.manager.active_session_count(), 2);

    h.manager.mark_status("s-1", SessionStatus::Ended);
    assert_eq!(
        h.manager.list_session_summaries().len(),
        2,
        "the ended session must still hold a summary, or this test proves nothing",
    );
    assert_eq!(h.manager.active_session_count(), 1);
}

/// A restart destroys the bindings **this daemon** executes and nothing else, so that is what the
/// count is a count of.
///
/// `status` alone cannot say it: a discovered conversation is `running` from the moment it is
/// listed, because the status describes the transcript's writer and not a process of ours. Counting
/// on it reports every `claude` and `codex` the user has open in a terminal as something the restart
/// would kill. Measured on the author's machine before this was fixed: "4 running sessions will be
/// stopped", all four of them mirrors nobody had taken over, and none of which a restart touches.
/// The awakened mirror at the end is the other half — once this daemon executes it, it counts.
#[tokio::test]
async fn active_sessions_excludes_conversations_this_daemon_does_not_execute() {
    let probe = MutableProbe::new(Some(process_occupant()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    let mirror = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(
        mirror.status,
        SessionStatus::Running,
        "a mirror must be listed as running, or this test proves nothing"
    );
    assert_eq!(mirror.state, SessionState::Occupied);
    assert_eq!(
        h.manager.active_session_count(),
        0,
        "somebody else's terminal is not ours to stop"
    );

    // Ours, beside theirs: only ours is counted.
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert_eq!(h.manager.active_session_count(), 1);

    // The occupant exits. Still not ours, still not counted.
    probe.set(None);
    h.manager.refresh_liveness().await;
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
    assert_eq!(h.manager.active_session_count(), 1);

    // Awakened here, so now a restart would kill it — and now it counts.
    h.manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
    assert_eq!(h.manager.active_session_count(), 2);
}

/// Nothing running is the state in which a restart is free, so it has to be reported exactly — a
/// prompt that says "1 session will be stopped" on an idle daemon is the same lie as one that says
/// zero on a busy one.
#[tokio::test]
async fn active_sessions_is_zero_on_an_idle_daemon() {
    let h = Harness::build(HarnessOptions::default());
    assert_eq!(h.manager.active_session_count(), 0);
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert_eq!(h.manager.active_session_count(), 1);
    h.manager.stop("s-1").await;
    assert_eq!(h.manager.active_session_count(), 0);
}

/// Retiring a conversation must take the derived axes with it. Leaving `origins: spawned` behind
/// would make a later rediscovery of the same transcript read `alive` on the strength of a session
/// that has ended.
#[tokio::test]
async fn stop_releases_the_origin_claim_on_the_session_id() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert!(h.manager.is_claimed("s-1"));
    h.manager.stop("s-1").await;
    assert!(!h.manager.is_claimed("s-1"));
}

#[tokio::test]
async fn stop_releases_the_turn_lease() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(kax_protocol::generated::TurnAcquire {
                r#type: kax_protocol::generated::TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.manager.stop("s-1").await;
    assert_eq!(
        h.timers.armed(),
        0,
        "the lease timer must not outlive the session"
    );
}

// ------------------------------------------------------------ list / attach

#[tokio::test]
async fn session_list_replies_to_the_requester_only() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionList(kax_protocol::generated::SessionList {
                r#type: kax_protocol::generated::SessionList::TYPE.to_string(),
            }),
            &ctx("test", None, &replies),
        )
        .await;
    let events = replies.events();
    assert_eq!(events.len(), 1);
    match &events[0] {
        kax_protocol::generated::DaemonEvent::SessionListResult(result) => {
            assert_eq!(result.sessions.len(), 1);
            assert_eq!(result.sessions[0].session_id, "s-1");
            assert_eq!(result.sessions[0].cwd, "/x");
            assert_eq!(result.sessions[0].machine_id, "m");
        }
        other => panic!("expected session.list.result, got {other:?}"),
    }
}

#[tokio::test]
async fn attach_replays_buffered_events_to_the_requester_only() {
    let h = Harness::build(HarnessOptions {
        scripted: vec![(EventKind::AssistantText, json!({ "text": "hi" }))],
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.settle().await;
    let replies = Sink::new();
    h.manager
        .handle(attach("s-1"), &ctx("test", None, &replies))
        .await;
    assert_eq!(replies.session_events(EventKind::AssistantText).len(), 1);
}

#[tokio::test]
async fn attach_to_an_unknown_session_answers_the_requester_alone() {
    let h = Harness::build(HarnessOptions::default());
    let replies = Sink::new();
    let broadcast_before = h.out.len();
    h.manager
        .handle(attach("nope"), &ctx("test", None, &replies))
        .await;
    assert!(replies.error_text().contains("unknown session nope"));
    assert_eq!(
        h.out.len(),
        broadcast_before,
        "a refusal must not reach every client"
    );
}

#[tokio::test]
async fn rename_publishes_the_new_name() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager
        .handle(
            ClientCommand::SessionRename(SessionRename {
                r#type: SessionRename::TYPE.to_string(),
                session_id: "s-1".to_string(),
                name: "the good one".to_string(),
                request_id: None,
            }),
            &quiet_ctx("test", None),
        )
        .await;
    assert_eq!(
        h.manager.list_session_summaries().pop().unwrap().name,
        "the good one"
    );
}

// ----------------------------------------------------------------- mirrors

fn factory(adapter: Arc<FakeAdapter>) -> kax_daemon::MirrorFactory {
    Arc::new(move |_offset| {
        let adapter = adapter.clone();
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

fn process_occupant() -> SessionOccupant {
    SessionOccupant {
        kind: SessionOccupantKind::Process,
        process_name: None,
        pid: Some(4821),
        cwd: Some("/x".to_string()),
        detail: None,
        proc_start: None,
    }
}

#[tokio::test]
async fn importable_folders_count_one_repository_without_publishing_unregistered_worktrees() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("Blue Sky");
    let sub = repo.join("src");
    let external = temp.path().join("linked");
    let gitdir = repo.join(".git").join("worktrees").join("linked");
    for folder in [&gitdir, &sub, &external] {
        std::fs::create_dir_all(folder).unwrap();
    }
    std::fs::write(gitdir.join("commondir"), "../..\n").unwrap();
    std::fs::write(
        external.join(".git"),
        format!("gitdir: {}\n", gitdir.display()),
    )
    .unwrap();
    let roots = Arc::new(Mutex::new(Vec::new()));
    let registry = roots.clone();
    let h = Harness::build(HarnessOptions {
        registered_folders: Some(Arc::new(move || registry.lock().unwrap().clone())),
        ..HarnessOptions::default()
    });
    for (id, cwd) in [("root", &repo), ("sub", &sub), ("linked", &external)] {
        h.manager.register_deferred_mirror(
            id,
            "local",
            Vendor::Claude,
            &cwd.to_string_lossy(),
            factory(h.adapter.clone()),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );
    }
    let folders = h.manager.importable_folders();
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0].path, repo.display().to_string());
    assert_eq!(folders[0].name, "Blue Sky");
    assert_eq!(folders[0].session_count, 3);
    let listed = || async {
        let replies = Sink::new();
        h.manager
            .handle(
                ClientCommand::SessionList(kax_protocol::generated::SessionList {
                    r#type: "session.list".into(),
                }),
                &ctx("desktop", None, &replies),
            )
            .await;
        let events = replies.events();
        let [DaemonEvent::SessionListResult(result)] = events.as_slice() else {
            panic!("expected session list");
        };
        let mut ids = result
            .sessions
            .iter()
            .map(|s| s.session_id.clone())
            .collect::<Vec<_>>();
        ids.sort();
        ids
    };
    assert!(listed().await.is_empty());
    assert!(h.manager.search_roster().is_empty());
    roots
        .lock()
        .unwrap()
        .push((repo.display().to_string(), "project".into()));
    assert!(h.manager.importable_folders().is_empty());
    assert_eq!(listed().await, ["root", "sub"]);
    assert_eq!(h.manager.search_roster().len(), 2);
    // The daemon adds known worktree paths with their existing project's id.
    roots
        .lock()
        .unwrap()
        .push((external.display().to_string(), "project".into()));
    assert_eq!(listed().await, ["linked", "root", "sub"]);
    assert_eq!(h.manager.search_roster().len(), 3);
}

#[tokio::test]
async fn only_registered_folders_are_listed() {
    let roots = Arc::new(Mutex::new(Vec::new()));
    let registry = roots.clone();
    let h = Harness::build(HarnessOptions {
        registered_folders: Some(Arc::new(move || registry.lock().unwrap().clone())),
        ..HarnessOptions::default()
    });
    for (id, cwd) in [
        ("private", "/work/other"),
        ("sibling", "/work/repotwo"),
        ("escape", "/work/repo/../other"),
        ("root", "/work/repo"),
        ("child", "/work/repo/src"),
    ] {
        h.manager.register_deferred_mirror(
            id,
            "local",
            Vendor::Claude,
            cwd,
            factory(h.adapter.clone()),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );
    }
    assert_eq!(h.manager.importable_folders().len(), 4);
    for (folders, expected) in [
        (vec![], vec![]),
        (
            vec![("/work/repo".to_string(), "p".to_string())],
            vec!["root", "child"],
        ),
        (vec![], vec![]),
    ] {
        *roots.lock().unwrap() = folders;
        let replies = Sink::new();
        h.manager
            .handle(
                ClientCommand::SessionList(kax_protocol::generated::SessionList {
                    r#type: "session.list".into(),
                }),
                &ctx("desktop", None, &replies),
            )
            .await;
        let events = replies.events();
        let [DaemonEvent::SessionListResult(result)] = events.as_slice() else {
            panic!("expected session list");
        };
        assert_eq!(
            result
                .sessions
                .iter()
                .map(|s| s.session_id.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(h.manager.search_roster().len(), expected.len());
        assert!(result
            .sessions
            .iter()
            .all(|s| s.project_id.as_deref() == Some("p")));
        assert_eq!(h.manager.importable_folders().len(), 4 - expected.len());
    }
}

#[tokio::test]
async fn mirror_updates_follow_the_current_registered_project() {
    let roots = Arc::new(Mutex::new(Vec::new()));
    let registry = roots.clone();
    let h = Harness::build(HarnessOptions {
        registered_folders: Some(Arc::new(move || registry.lock().unwrap().clone())),
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror",
        "local",
        Vendor::Claude,
        "/work/repo/src",
        factory(h.adapter.clone()),
        None,
        None,
        Some("2026-06-20T00:00:00.000Z".into()),
        None,
        None,
        SessionStatus::Running,
    );
    assert!(h.out.events().is_empty());
    for (minute, expected) in [(1, Some("first")), (2, Some("second")), (3, None)] {
        *roots.lock().unwrap() = expected
            .map(|id| ("/work/repo".to_string(), id.to_string()))
            .into_iter()
            .collect();
        h.out.clear();
        h.manager
            .mark_modified("mirror", &format!("2026-06-20T00:0{minute}:00.000Z"));
        let events = h.out.events();
        if let Some(id) = expected {
            let [DaemonEvent::SessionLifecycle(update)] = events.as_slice() else {
                panic!("expected a roster update");
            };
            assert_eq!(update.summary.project_id.as_deref(), Some(id));
            if minute == 1 {
                h.manager
                    .handle(attach("mirror"), &quiet_ctx("c-1", Some(("u-1", "Alice"))))
                    .await;
                assert!(!h.manager.is_deferred_mirror("mirror"));
            }
        } else {
            assert!(events.is_empty());
        }
        assert!(h.manager.list_session_summaries()[0].project_id.is_none());
    }
}

#[tokio::test]
async fn registered_project_is_stamped_on_spawn_without_gating_the_acknowledgement() {
    for registered in [true, false] {
        let h = Harness::build(HarnessOptions {
            registered_folders: Some(Arc::new(move || {
                if registered {
                    vec![("/work/repo".into(), "project".into())]
                } else {
                    Vec::new()
                }
            })),
            ..HarnessOptions::default()
        });
        let ClientCommand::SessionSpawn(mut spawn) = spawn_command() else {
            unreachable!()
        };
        spawn.cwd = Some("/work/repo/src".into());
        spawn.request_id = Some("request".into());
        h.manager
            .handle(ClientCommand::SessionSpawn(spawn), &quiet_ctx("c", None))
            .await;
        let ack = h
            .out
            .events()
            .into_iter()
            .find_map(|event| match event {
                DaemonEvent::SessionLifecycle(update) => Some(update),
                _ => None,
            })
            .expect("spawn acknowledged");
        assert_eq!(ack.request_id.as_deref(), Some("request"));
        assert_eq!(
            ack.summary.project_id.as_deref(),
            registered.then_some("project")
        );
    }
}

/// A deferred mirror is on the roster immediately and costs no tailer until the first attach.
#[tokio::test]
async fn a_deferred_mirror_is_listed_before_it_is_materialised() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    assert!(h.manager.is_deferred_mirror("mirror-1"));
    assert!(h.manager.list_sessions().is_empty(), "no tailer yet");
    let summary = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(summary.state, SessionState::Occupied);
    assert_eq!(summary.tracked, Some(false));
    // **No mode.** A conversation nothing of KAX's is executing has no binding.
    assert_eq!(summary.mode, None);
    assert_eq!(h.out.lifecycle_changes(), vec!["created".to_string()]);
}

/// A mirror is dated from its transcript, not from the moment the daemon happened to look.
///
/// Both halves matter, and the second is what a restart hits: on a machine with a day's worth of
/// finished transcripts, stamping `startedAt` with the discovery instant makes every mirror claim
/// to have started at the restart — and to have been *modified before it started*, which cannot
/// happen. Measured on a real two-machine rig before this was fixed: 20 of 24 mirrors reported
/// `modifiedAt` earlier than `startedAt`, all 24 within a millisecond of the restart.
#[tokio::test]
async fn a_mirror_is_dated_from_its_transcript_rather_than_from_being_found() {
    const CREATED: &str = "2026-06-13T09:00:00.000Z";
    const MODIFIED: &str = "2026-06-14T10:00:00.000Z";

    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        Some(MODIFIED.to_owned()),
        Some(CREATED.to_owned()),
        None,
        SessionStatus::Running,
    );

    let summary = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(
        summary.started_at, CREATED,
        "the transcript's creation time"
    );
    assert_eq!(summary.modified_at.as_deref(), Some(MODIFIED));
    assert!(
        summary.modified_at.as_deref().unwrap() >= summary.started_at.as_str(),
        "a session cannot be modified before it started: {:?}",
        summary
    );
}

/// The filesystem does not always record a creation time, so the fallback has to be the mtime and
/// not the clock: it is at least an instant the session demonstrably existed, and unlike `now` it
/// cannot land after the last write.
#[tokio::test]
async fn a_mirror_the_filesystem_cannot_date_falls_back_to_its_mtime() {
    const MODIFIED: &str = "2026-06-14T10:00:00.000Z";

    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        Some(MODIFIED.to_owned()),
        None,
        None,
        SessionStatus::Running,
    );

    let summary = h.manager.list_session_summaries().pop().unwrap();
    assert_eq!(summary.started_at, MODIFIED, "the mtime, not the clock");
    assert!(
        summary.modified_at.as_deref().unwrap() >= summary.started_at.as_str(),
        "the impossible ordering has to be impossible in the fallback too: {:?}",
        summary
    );
}

#[tokio::test]
async fn the_first_attach_materialises_the_tailer() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(
            attach("mirror-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert!(!h.manager.is_deferred_mirror("mirror-1"));
    assert_eq!(h.manager.list_sessions(), vec!["mirror-1".to_string()]);
    assert_eq!(h.adapter.sessions().len(), 1, "exactly one tailer");
}

/// Concurrent attaches produce exactly one tailer. Two would be two readers of one file, each
/// consuming seqs the other does not know about.
#[tokio::test]
async fn concurrent_attaches_produce_exactly_one_tailer() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    let alice = quiet_ctx("c-1", Some(("u-1", "Alice")));
    let bob = quiet_ctx("c-2", Some(("u-2", "Bob")));
    let a = h.manager.handle(attach("mirror-1"), &alice);
    let b = h.manager.handle(attach("mirror-1"), &bob);
    tokio::join!(a, b);
    assert_eq!(h.adapter.sessions().len(), 1);
}

/// An **origin** question: evicting a row discovery created is a cache decision, where retiring one
/// KAX spawned would end a session somebody is using.
#[tokio::test]
async fn drop_mirror_refuses_to_retire_a_spawned_session() {
    let h = Harness::build(HarnessOptions::default());
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    h.manager.drop_mirror("s-1").await;
    assert_eq!(h.manager.list_sessions(), vec!["s-1".to_string()]);
}

#[tokio::test]
async fn drop_mirror_retires_a_discovered_one() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager.drop_mirror("mirror-1").await;
    assert!(h.manager.list_session_summaries().is_empty());
    assert_eq!(
        h.out.lifecycle_changes(),
        vec!["created".to_string(), "ended".to_string()]
    );
}

/// The live-tailer cap is enforced across all vendors at once, and only unattached mirrors are
/// candidates: concurrency among *attached* ones is user-driven.
#[tokio::test]
async fn materialising_past_the_cap_evicts_the_least_recently_attached_unwatched_mirror() {
    let h = Harness::build(HarnessOptions {
        max_live_mirrors: 1,
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    for id in ["mirror-1", "mirror-2"] {
        h.manager.register_deferred_mirror(
            id,
            "local",
            Vendor::Claude,
            "/x",
            factory(h.adapter.clone()),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );
    }
    h.manager
        .handle(
            attach("mirror-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.manager
        .handle(
            kax_protocol::generated::ClientCommand::SessionDetach(
                kax_protocol::generated::SessionDetach {
                    r#type: kax_protocol::generated::SessionDetach::TYPE.to_string(),
                    session_id: "mirror-1".to_string(),
                },
            ),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.out.clear();
    h.manager
        .handle(attach("mirror-2"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    assert!(
        h.manager.is_deferred_mirror("mirror-1"),
        "the unwatched one went back to deferred"
    );
    assert_eq!(h.manager.list_sessions(), vec!["mirror-2".to_string()]);
    // Eviction is a cache decision: it emits nothing. A lifecycle change here would tell every
    // client a conversation ended when it merely stopped being watched.
    assert!(h.out.lifecycle_changes().is_empty());
    assert_eq!(
        h.manager.list_session_summaries().len(),
        2,
        "and both stay on the roster"
    );
}

/// A factory that speaks once and is silent afterwards — the real tailer, modelled.
///
/// The second and later calls are what a re-materialise really looks like: `evict_mirror` snapshots
/// the byte offset the tailer reached and hands it back, so the resumed tailer reads the file from
/// *past* everything it already emitted and produces nothing until the file grows. A test whose
/// factory replayed the transcript on every call would pass on the fresh emission and prove nothing
/// about the replay ring, which is the thing under test.
fn speaks_once(speaking: Arc<FakeAdapter>, silent: Arc<FakeAdapter>) -> kax_daemon::MirrorFactory {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    Arc::new(move |_offset| {
        let first = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
        let adapter = if first {
            speaking.clone()
        } else {
            silent.clone()
        };
        Box::pin(async move { adapter.start(SpawnOptions::default()).await })
    })
}

/// A silent tailer: it holds its stream open and says nothing, like one resumed at end-of-file.
fn silent_adapter() -> Arc<FakeAdapter> {
    FakeAdapter::new(FakeAdapterOptions {
        id: "silent-tail".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    })
}

/// **A mirror evicted for the live-tailer cap must still render when it is opened again.**
///
/// Reported as "many sessions are empty". Eviction is documented as a cache decision about the
/// *tailer*, and it was silently a decision about the conversation too: `evict_mirror` kept the seq
/// and the byte offset but threw the replay ring away, and `start_deferred_mirror` re-registered the
/// session with an empty seed. So the resumed tailer read the transcript from past everything it had
/// already emitted, into a buffer with nothing in it — and every later attach replayed nothing, for
/// good, while the summary still advertised a `lastSeq` for events no longer anywhere.
///
/// Measured on the reporter's own daemon before the fix: 42 of 76 listed sessions replayed zero
/// events, and the count *grew* with each pass over the roster, because looking at a session is what
/// evicts the one before it.
///
/// The assertion is deliberately made from a **fresh** sink: the connection that had already seen the
/// conversation resumes from its own highest seq and would be satisfied by nothing at all, so it
/// cannot tell a preserved ring from a lost one.
#[tokio::test]
async fn a_mirror_evicted_for_the_cap_still_replays_its_conversation_to_a_new_viewer() {
    let h = Harness::build(HarnessOptions {
        max_live_mirrors: 1,
        scripted: vec![(
            EventKind::UserMessage,
            json!({ "text": "started outside kax" }),
        )],
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    let silent = silent_adapter();
    for id in ["mirror-1", "mirror-2"] {
        h.manager.register_deferred_mirror(
            id,
            "local",
            Vendor::Claude,
            "/x",
            speaks_once(h.adapter.clone(), silent.clone()),
            None,
            None,
            None,
            None,
            None,
            SessionStatus::Running,
        );
    }

    // The broadcast sink, not the attaching connection's: a live event is published to every
    // subscriber, and only a *replay* is replied to one. This is the fixture check — the mirror
    // really did say something, so there is a conversation to lose.
    h.manager
        .handle(
            attach("mirror-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert!(
        !h.out.session_events(EventKind::UserMessage).is_empty(),
        "fixture: the mirror emitted nothing, so there is no replay to lose"
    );

    h.manager
        .handle(
            kax_protocol::generated::ClientCommand::SessionDetach(
                kax_protocol::generated::SessionDetach {
                    r#type: kax_protocol::generated::SessionDetach::TYPE.to_string(),
                    session_id: "mirror-1".to_string(),
                },
            ),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.manager
        .handle(attach("mirror-2"), &quiet_ctx("c-2", Some(("u-2", "Bob"))))
        .await;
    assert!(
        h.manager.is_deferred_mirror("mirror-1"),
        "fixture: mirror-1 was not evicted"
    );

    let reopened = Sink::new();
    h.manager
        .handle(
            attach("mirror-1"),
            &ctx("c-3", Some(("u-3", "Cara")), &reopened),
        )
        .await;
    h.settle().await;
    assert!(
        !reopened.session_events(EventKind::UserMessage).is_empty(),
        "an evicted mirror replayed nothing to a fresh viewer: the conversation renders empty"
    );
}

// -------------------------------------------------------- derived liveness

/// State is derived, which would make it *silent* without a refresh sweep: the process occupying a
/// discovered conversation exits and nothing tells anybody, so a roster keeps offering to stop a
/// process that is already gone.
#[tokio::test]
async fn refresh_liveness_broadcasts_an_occupied_to_dead_transition() {
    let probe = MutableProbe::new(Some(process_occupant()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Occupied);
    h.out.clear();
    probe.set(None);
    h.manager.refresh_liveness().await;
    assert_eq!(probe.refreshes(), 1);
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
    assert_eq!(h.out.lifecycle_changes(), vec!["created".to_string()]);
}

#[tokio::test]
async fn session_list_rechecks_occupancy_before_replying() {
    let probe = MutableProbe::new(Some(process_occupant()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Occupied);
    h.out.clear();
    probe.set(None);
    h.manager
        .handle(
            serde_json::from_value(json!({ "type": "session.list" })).unwrap(),
            &quiet_ctx("test", None),
        )
        .await;
    assert_eq!(probe.refreshes(), 1);
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
    assert_eq!(h.out.lifecycle_changes(), vec!["created".to_string()]);
}

#[tokio::test]
async fn refresh_liveness_says_nothing_when_nothing_changed() {
    let probe = MutableProbe::new(Some(process_occupant()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.out.clear();
    h.manager.refresh_liveness().await;
    assert!(h.out.lifecycle_changes().is_empty());
}

#[tokio::test]
async fn refresh_liveness_publishes_a_newly_available_process_version() {
    let mut occupant = process_occupant();
    occupant.process_name = Some("codex".into());
    let probe = MutableProbe::new(Some(occupant.clone()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Codex,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.out.clear();
    occupant.process_name = Some("codex 0.160.0".into());
    probe.set(Some(occupant));
    h.manager.refresh_liveness().await;
    assert_eq!(h.out.lifecycle_changes(), vec!["created".to_string()]);
    assert_eq!(
        h.manager.list_session_summaries()[0]
            .occupant
            .as_ref()
            .unwrap()
            .process_name
            .as_deref(),
        Some("codex 0.160.0")
    );
}

/// **No probe is no signal, and no signal reads `dead`.** The cautious-looking alternative would
/// make every discovered conversation permanently read-only, which is the old model's defect.
#[tokio::test]
async fn a_discovered_conversation_with_no_probe_reads_dead() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
}

// ------------------------------------------------------------ write intent

/// Sending the first message to a `dead` conversation *awakens* it and then delivers, in that order,
/// with no prompt. Awakening is a resume in place at the same id, so there is one entry and one
/// history — never a fork.
#[tokio::test]
async fn typing_into_a_dead_conversation_awakens_it_and_delivers() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
    h.manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
    assert_eq!(
        h.manager.list_sessions(),
        vec!["mirror-1".to_string()],
        "one entry, not a fork"
    );
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["hello".to_string()]
    );
    // The awakener becomes the owner of the conversation they resumed.
    assert!(h.manager.is_claimed("mirror-1"));
}

/// **An awakened mirror keeps numbering where the mirror left off.**
///
/// A client keys a transcript on the session id and drops an event whose `seq` it already holds as
/// a replay. The awakening stops the mirror and starts a managed session under the *same* id, and
/// that used to register from seq 0 again: every event of the resumed agent - the person's own
/// message, and the reply - collided with a mirror line the client had already shown, and was
/// discarded. Typing into a mirrored conversation then showed nothing at all.
#[tokio::test]
async fn an_awakened_mirror_numbers_its_events_past_the_mirrors() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    // Somebody reads the mirror, which materialises it and streams its history.
    h.manager
        .handle(
            attach("mirror-1"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    let tailer = h.adapter.last_session().expect("the mirror's tailer");
    for line in ["one", "two", "three"] {
        tailer.queue().push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": line }),
        ));
    }
    h.settle().await;
    let mirrored = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionEvent(s) if s.session_id == "mirror-1" => Some(s.seq),
            _ => None,
        })
        .max()
        .expect("the mirror streamed something");
    assert!(mirrored >= 2, "the mirror's three lines took seqs");
    h.out.clear();

    h.manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);

    let resumed: Vec<i64> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionEvent(s) if s.session_id == "mirror-1" => Some(s.seq),
            _ => None,
        })
        .filter(|seq| *seq >= 0)
        .collect();
    assert!(!resumed.is_empty(), "the awakened session emitted nothing");
    assert!(
        resumed.iter().all(|seq| *seq > mirrored),
        "the awakened session reused seqs the mirror had already used (mirror reached {mirrored}, \
         awakened emitted {resumed:?}), so a client drops them as replays"
    );
}

/// **A conversation whose worktree was removed carries on in its repository.**
///
/// Typing into it refused with "the folder ... no longer exists". A vendor resumes a conversation by
/// its id from any folder, so the conversation is not lost with the folder: it resumes in the
/// nearest folder that remains - the repository, for a removed `.claude/worktrees/<name>` - the
/// message is delivered, and the chat says where it now runs.
#[tokio::test]
async fn typing_into_a_conversation_whose_folder_is_gone_resumes_it_nearby() {
    let h = Harness::build(HarnessOptions::default());
    let repo = std::env::temp_dir().join(format!("kax-relocate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&repo);
    std::fs::create_dir_all(repo.join(".claude").join("worktrees")).unwrap();
    let worktree = repo
        .join(".claude")
        .join("worktrees")
        .join("local-project-delete");
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        &worktree.to_string_lossy(),
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;

    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
    let started = h.adapter.starts().pop().expect("the resumed agent");
    assert_eq!(
        started.cwd,
        repo.to_string_lossy(),
        "resumed in the repository"
    );
    assert_eq!(
        h.adapter.last_session().unwrap().sent(),
        vec!["hello".to_string()],
        "and the message was delivered"
    );
    let notices: Vec<_> = h
        .out
        .session_events(EventKind::Status)
        .into_iter()
        .filter(|e| {
            e.event.data.as_ref().and_then(|d| d.get("phase")) == Some(&json!("cwd_relocated"))
        })
        .collect();
    assert_eq!(notices.len(), 1, "the chat says it moved, once");
    let notice = notices.into_iter().next().unwrap();
    let message = notice.event.data.unwrap()["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(message.contains("local-project-delete"), "{message}");
    assert!(
        message.contains(&format!("continues in {}", repo.to_string_lossy())),
        "{message}"
    );
    assert!(
        h.out.errors().is_empty(),
        "nothing was refused: {:?}",
        h.out.errors()
    );
    let _ = std::fs::remove_dir_all(&repo);
}

/// **A relocated resume that still fails reports the launch's own error.**
///
/// A conversation whose folder is gone resumes in the nearest folder that remains (see
/// `typing_into_a_conversation_whose_folder_is_gone_resumes_it_nearby`). That folder exists, so a
/// launch that fails there for another reason must be reported as itself - not blamed on the folder
/// the conversation has already moved out of - and the lost message must still be said.
#[tokio::test]
async fn a_relocated_resume_that_fails_reports_the_launchs_own_error() {
    let failing = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        start_error: Some("No such file or directory (os error 2)".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = kax_daemon::AdapterRegistry::new();
    registry.register(failing.clone());
    let mut deps = kax_daemon::Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| common::T.to_string());
    let manager = kax_daemon::SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let started = failing.clone();
    // Under an ordinary parent, not straight under the temp dir: on Linux that is `/tmp`, which the
    // daemon rightly refuses to relocate into (too broad to grant), so the move would not happen and
    // this case would be testing the refusal instead.
    let parent = std::env::temp_dir().join(format!("kax-relocate-fail-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&parent);
    std::fs::create_dir_all(&parent).unwrap();
    let gone = parent.join("a-folder-that-was-removed");
    manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        &gone.to_string_lossy(),
        Arc::new(move |_offset| {
            let started = started.clone();
            Box::pin(async move { started.start(SpawnOptions::default()).await })
        }),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    let text = out.error_text();
    assert!(
        text.contains("No such file or directory (os error 2)"),
        "the launch's own error: {text}"
    );
    assert!(
        !text.contains("no longer exists"),
        "not blamed on the folder it already moved out of: {text}"
    );
    assert!(
        !out.events().iter().any(|e| matches!(e,
            DaemonEvent::SessionEvent(s) if s.event.data.as_ref().and_then(|d| d.get("phase")) == Some(&json!("cwd_relocated")))),
        "no notice for a move that did not happen"
    );
    assert!(
        text.contains("could not be resumed, so your message was not delivered"),
        "the lost message is still reported: {text}"
    );
}

/// **Exactly one awakening per message.** Without the retry flag a resumed agent that fails leaves
/// the conversation `dead` again, and the retry awakens a second time, which awakens a third,
/// unbounded — measured, it exhausted a test worker's heap.
#[tokio::test]
async fn an_awakening_that_does_not_take_reports_rather_than_looping() {
    let failing = FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        start_error: Some("resume refused".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = kax_daemon::AdapterRegistry::new();
    registry.register(failing.clone());
    let mut deps = kax_daemon::Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| common::T.to_string());
    let manager = kax_daemon::SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let started = failing.clone();
    manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        // A folder that exists: this case is about the launch failing, not about the folder.
        &std::env::temp_dir().to_string_lossy(),
        Arc::new(move |_offset| {
            let started = started.clone();
            Box::pin(async move { started.start(SpawnOptions::default()).await })
        }),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert!(
        out.error_text().contains("resume refused"),
        "the failure is reported: {}",
        out.error_text()
    );
    assert!(
        out.error_text()
            .contains("could not be resumed, so your message was not delivered"),
        "and so is the message that was lost: {}",
        out.error_text()
    );
    // Released, so discovery can list the transcript again rather than losing it forever to a
    // `taken_over` claim for a resume that failed once.
    assert!(!manager.is_claimed("mirror-1"));
}

async fn wait_until_dead(manager: &kax_daemon::SessionManager, session_id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while manager.state_of(session_id) != SessionState::Dead {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("session should settle to Dead");
}

/// A discovered Antigravity (`gemini`) conversation awakens in place on input, passes
/// `resumeThreadId` to the ACP adapter, records `SessionMode::Acp`, and can be resumed again
/// after stopping even though `session_id == native_id`.
#[tokio::test]
async fn a_discovered_gemini_conversation_awakens_in_place_and_can_resume_repeatedly() {
    let acp = FakeAdapter::new(FakeAdapterOptions {
        id: "gemini-acp".to_string(),
        vendor: Some(Vendor::Gemini),
        mode: Some(SessionMode::Acp),
        keep_open: true,
        vendor_session_id: Some("agy-conv-1".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = kax_daemon::AdapterRegistry::new();
    registry.register(Arc::clone(&acp) as Arc<dyn AgentAdapter>);
    let manager = kax_daemon::SessionManager::new(kax_daemon::Deps::new(Arc::new(registry)));

    manager.register_deferred_mirror(
        "agy-conv-1",
        "local",
        Vendor::Gemini,
        "/x",
        factory(Arc::clone(&acp)),
        None,
        None,
        None,
        Some("agy-conv-1".to_string()),
        None,
        SessionStatus::Ended,
    );
    let replies = Sink::new();
    manager
        .handle(
            input("agy-conv-1", "hello again"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(
        replies.errors().is_empty(),
        "unexpected error: {:?}",
        replies.errors()
    );
    assert_eq!(manager.state_of("agy-conv-1"), SessionState::Alive);
    assert_eq!(
        manager.binding_of("agy-conv-1").map(|b| b.mode),
        Some(SessionMode::Acp),
        "awakening a Gemini conversation must record acp mode, not sdk"
    );
    let starts = acp.starts();
    assert_eq!(starts.len(), 1);
    assert_eq!(
        starts[0]
            .args
            .get("resumeThreadId")
            .and_then(serde_json::Value::as_str),
        Some("agy-conv-1")
    );
    assert_eq!(starts[0].args.get("appDataDir"), None);

    // Simulate the awakened agent exiting naturally (dead, with origin == Spawned and
    // session_id == native_id), then resume it a second time.
    acp.sessions()[0].queue().close();
    wait_until_dead(&manager, "agy-conv-1").await;

    let replies2 = Sink::new();
    manager
        .handle(
            input("agy-conv-1", "third turn"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies2),
        )
        .await;
    assert!(
        replies2.errors().is_empty(),
        "second resume failed: {:?}",
        replies2.errors()
    );
    assert_eq!(manager.state_of("agy-conv-1"), SessionState::Alive);
    let starts = acp.starts();
    assert_eq!(starts.len(), 2);
    assert_eq!(
        starts[1]
            .args
            .get("resumeThreadId")
            .and_then(serde_json::Value::as_str),
        Some("agy-conv-1")
    );
}

/// An Antigravity IDE (`gemini-desktop`) conversation passes `appDataDir: "antigravity"` when
/// awakened — including on repeated resumptions — so `agy acp` reads `~/.gemini/antigravity`
/// instead of `antigravity-cli`.
#[tokio::test]
async fn a_discovered_antigravity_ide_conversation_passes_app_data_dir_on_awaken() {
    let acp = FakeAdapter::new(FakeAdapterOptions {
        id: "gemini-acp".to_string(),
        vendor: Some(Vendor::Gemini),
        mode: Some(SessionMode::Acp),
        keep_open: true,
        vendor_session_id: Some("ide-conv-1".to_string()),
        ..FakeAdapterOptions::default()
    });
    let mut registry = kax_daemon::AdapterRegistry::new();
    registry.register(Arc::clone(&acp) as Arc<dyn AgentAdapter>);
    let manager = kax_daemon::SessionManager::new(kax_daemon::Deps::new(Arc::new(registry)));

    manager.register_deferred_mirror_with_origin(
        "ide-conv-1",
        "local",
        Vendor::Gemini,
        "/x",
        factory(Arc::clone(&acp)),
        None,
        None,
        None,
        Some("ide-conv-1".to_string()),
        None,
        SessionStatus::Ended,
        Some(kax_daemon::MirrorSpawnOrigin {
            source: kax_protocol::generated::SessionSpawnSource::GeminiDesktop,
            detail: Some("antigravity".to_string()),
        }),
    );
    let replies = Sink::new();
    manager
        .handle(
            input("ide-conv-1", "resume ide chat"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(
        replies.errors().is_empty(),
        "unexpected error: {:?}",
        replies.errors()
    );
    let starts = acp.starts();
    assert_eq!(starts.len(), 1);
    assert_eq!(
        starts[0]
            .args
            .get("resumeThreadId")
            .and_then(serde_json::Value::as_str),
        Some("ide-conv-1")
    );
    assert_eq!(
        starts[0]
            .args
            .get("appDataDir")
            .and_then(serde_json::Value::as_str),
        Some("antigravity")
    );

    // Close the resumed IDE session and awaken a second time to verify `appDataDir` persists
    // after the conversation transitions from Discovered to Spawned.
    acp.sessions()[0].queue().close();
    wait_until_dead(&manager, "ide-conv-1").await;

    let replies2 = Sink::new();
    manager
        .handle(
            input("ide-conv-1", "resume ide chat again"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies2),
        )
        .await;
    assert!(
        replies2.errors().is_empty(),
        "second IDE resume failed: {:?}",
        replies2.errors()
    );
    let starts = acp.starts();
    assert_eq!(starts.len(), 2);
    assert_eq!(
        starts[1]
            .args
            .get("resumeThreadId")
            .and_then(serde_json::Value::as_str),
        Some("ide-conv-1")
    );
    assert_eq!(
        starts[1]
            .args
            .get("appDataDir")
            .and_then(serde_json::Value::as_str),
        Some("antigravity")
    );
}

/// An observer cannot awaken a conversation: resuming it is a write.
#[tokio::test]
async fn an_observer_cannot_awaken_a_dead_conversation() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .set_default_role("u-1", kax_protocol::generated::Role::Observer);
    let replies = Sink::new();
    h.manager
        .handle(
            input("mirror-1", "hello"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(replies
        .errors()
        .contains(&"observer role is read-only".to_string()));
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Dead);
}

/// **Issue #187.** An adapter that refuses to deliver a message says so to the person who typed it.
///
/// `session.input`'s last step was `let _ = agent.send(&text).await` -- the one `Result` on the
/// whole path from a keystroke to the agent, thrown away. Every refusal an adapter can raise
/// therefore ended the message in silence: the PTY adapter's own type-ahead cap documents itself
/// as "refused loudly, which is the whole subject of the defect this split fixed", and the daemon
/// unmade that. The session stays `running`, the agent process stays alive, history replay keeps
/// working, a sibling session is unaffected, and the sender sees nothing at all -- which is
/// exactly the shape issue #187 was reported in, and the reason it took four attaches over
/// twenty-five minutes to conclude anything.
///
/// The `clientMsgId` echo is half the fix rather than a detail: without it the client is told
/// something failed but not *which* message, so the draft it is holding cannot be handed back.
#[tokio::test]
async fn an_agent_that_refuses_a_message_does_not_swallow_it() {
    let h = Harness::build(HarnessOptions {
        send_error: Some("16 messages are already waiting to be typed into this terminal".into()),
        ..HarnessOptions::default()
    });
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Alice")))).await;
    let replies = Sink::new();
    h.manager
        .handle(
            input("s-1", "hello"),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;

    assert!(
        replies.error_text().contains("already waiting to be typed"),
        "the adapter's refusal must reach the sender: {}",
        replies.error_text()
    );
    let answered: Vec<Option<String>> = replies
        .session_events(EventKind::Error)
        .into_iter()
        .map(|event| event.request_id)
        .collect();
    assert!(
        answered.contains(&Some("m-1".to_string())),
        "the refusal must name the message it refused, or no draft can be handed back: {answered:?}"
    );
}

/// An `occupied` conversation is unwritable, and the refusal names the process so a client can offer
/// take-over rather than a shrug.
#[tokio::test]
async fn typing_into_an_occupied_conversation_is_refused_by_name() {
    let h = Harness::build(HarnessOptions {
        liveness: Some(FixedProbe::reporting(Some(process_occupant()))),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(
            input("mirror-1", "hello"),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    assert!(
        h.out.error_text().contains("pid 4821"),
        "{}",
        h.out.error_text()
    );
    assert!(h
        .out
        .error_text()
        .contains("taking it over will stop that process"));
}

/// §5(b): take-over of an occupied conversation stops the process first, and **refuses** if it will
/// not stop. `force` does not override this — it exists for interrupting a person, not for
/// escalating to a kill.
#[tokio::test]
async fn take_over_of_an_occupied_conversation_refuses_an_unstoppable_process() {
    let probe = FixedProbe::refusing(Some(process_occupant()), "pid 4821 is still writing");
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionTakeover(SessionTakeover {
                r#type: SessionTakeover::TYPE.to_string(),
                session_id: "mirror-1".to_string(),
                user_id: "u-1".to_string(),
                client_msg_id: "m".to_string(),
                force: true,
                kill: false,
            }),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert!(
        replies
            .error_text()
            .contains("take-over refused: pid 4821 is still writing"),
        "{}",
        replies.error_text()
    );
    assert_eq!(probe.stopped().len(), 1, "it asked");
    assert_eq!(
        h.manager.state_of("mirror-1"),
        SessionState::Occupied,
        "and did not awaken"
    );
}

#[tokio::test]
async fn take_over_of_an_occupied_conversation_stops_the_process_then_awakens() {
    let probe = MutableProbe::new(Some(process_occupant()));
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe.clone()),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .handle(
            ClientCommand::SessionTakeover(SessionTakeover {
                r#type: SessionTakeover::TYPE.to_string(),
                session_id: "mirror-1".to_string(),
                user_id: "u-1".to_string(),
                client_msg_id: "m".to_string(),
                force: false,
                kill: false,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
    assert_eq!(h.manager.list_sessions(), vec!["mirror-1".to_string()]);
}

fn takeover_cmd(client_msg_id: &str, kill: bool) -> ClientCommand {
    ClientCommand::SessionTakeover(SessionTakeover {
        r#type: SessionTakeover::TYPE.to_string(),
        session_id: "mirror-1".to_string(),
        user_id: "u-1".to_string(),
        client_msg_id: client_msg_id.to_string(),
        force: false,
        kill,
    })
}

fn occupied_harness(probe: Arc<FixedProbe>) -> Harness {
    let h = Harness::build(HarnessOptions {
        liveness: Some(probe),
        ..HarnessOptions::default()
    });
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h
}

/// The take-over refusals on `replies`, as `(takeover reason, requestId)`.
fn takeover_refusals(replies: &Sink) -> Vec<(Option<String>, Option<String>)> {
    replies
        .session_events(EventKind::Error)
        .into_iter()
        .map(|e| {
            let reason = e
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("takeover"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            (reason, e.request_id)
        })
        .collect()
}

/// Windows: a graceful stop can never be delivered. The refusal says a forced stop could end the
/// process (`stopFailed`) and answers the command that asked; a take-over with `kill` then stops it
/// and awakens the conversation.
#[tokio::test]
async fn a_graceful_stop_that_fails_is_forceable_and_kill_takes_over() {
    let probe = FixedProbe::refusing_gracefully(Some(process_occupant()), "cannot ask pid 4821");
    let h = occupied_harness(probe.clone());
    let replies = Sink::new();
    h.manager
        .handle(
            takeover_cmd("m-1", false),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert_eq!(
        takeover_refusals(&replies),
        vec![(Some("stopFailed".to_string()), Some("m-1".to_string()))]
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Occupied);

    h.manager
        .handle(
            takeover_cmd("m-2", true),
            &quiet_ctx("c-1", Some(("u-1", "Alice"))),
        )
        .await;
    h.settle().await;
    assert_eq!(probe.kills(), vec![false, true]);
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
}

/// A refusal a forced stop would only repeat carries no `takeover` reason, so no client offers one.
#[tokio::test]
async fn a_refusal_a_kill_would_repeat_is_not_offered_as_forceable() {
    let probe = FixedProbe::refusing(Some(process_occupant()), "pid 4821 runs other threads");
    let h = occupied_harness(probe.clone());
    let replies = Sink::new();
    h.manager
        .handle(
            takeover_cmd("m-1", true),
            &ctx("c-1", Some(("u-1", "Alice")), &replies),
        )
        .await;
    assert_eq!(
        takeover_refusals(&replies),
        vec![(None, Some("m-1".to_string()))]
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Occupied);
}

/// One stop per session at a time: a second take-over while the first is still waiting on the
/// process is refused `stopInProgress` without signalling it again, and the first still finishes.
#[tokio::test]
async fn a_second_take_over_while_one_is_stopping_is_refused() {
    let hold = Arc::new(tokio::sync::Semaphore::new(0));
    let probe = FixedProbe::holding(Some(process_occupant()), Arc::clone(&hold));
    let h = occupied_harness(probe.clone());
    let first = Sink::new();
    let second = Sink::new();
    let first_ctx = ctx("c-1", Some(("u-1", "Alice")), &first);
    let second_ctx = ctx("c-2", Some(("u-1", "Alice")), &second);
    // Bounded: a second take-over that is *not* refused waits on `hold` like the first, and with
    // nobody left to release it the defect would read as a hang rather than a failure.
    let both = async {
        tokio::join!(
            h.manager.handle(takeover_cmd("m-1", false), &first_ctx),
            async {
                while probe.stopped().is_empty() {
                    tokio::task::yield_now().await;
                }
                h.manager
                    .handle(takeover_cmd("m-2", true), &second_ctx)
                    .await;
                hold.add_permits(1);
            },
        )
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), both)
        .await
        .expect("the second take-over waited on the first one's stop instead of being refused");
    h.settle().await;
    assert_eq!(
        takeover_refusals(&second),
        vec![(Some("stopInProgress".to_string()), Some("m-2".to_string()))]
    );
    assert_eq!(
        probe.stopped().len(),
        1,
        "the second take-over signalled it again"
    );
    assert!(
        takeover_refusals(&first).is_empty(),
        "{}",
        first.error_text()
    );
    assert_eq!(h.manager.state_of("mirror-1"), SessionState::Alive);
}

// ------------------------------------------------------------ mark helpers

#[tokio::test]
async fn mark_status_flips_a_mirror_and_broadcasts_once() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.out.clear();
    h.manager.mark_status("mirror-1", SessionStatus::Ended);
    h.manager.mark_status("mirror-1", SessionStatus::Ended);
    assert_eq!(
        h.out.lifecycle_changes(),
        vec!["ended".to_string()],
        "a repeat says nothing"
    );
}

/// `mark_modified` is throttled, not silent: a broadcast per write would put the roster on the wire
/// at the rate an agent appends to a file, but saying nothing at all froze a live mirror's row at
/// whatever the last *other* roster push carried - in practice Claude's `ai-title` rewrite after each
/// human turn, so "2h ago" on a conversation that was answering right now. One refresh per
/// [`MODIFIED_ANNOUNCE_MS`] window of the transcript's own clock is the compromise.
#[tokio::test]
async fn mark_modified_announces_once_per_window() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:00.000Z");
    h.out.clear();

    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:20.000Z");
    assert!(
        h.out.events().is_empty(),
        "a write inside the same window rides the next push"
    );

    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:31.000Z");
    let pushed: Vec<_> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionLifecycle(l) => Some(l),
            _ => None,
        })
        .collect();
    assert_eq!(pushed.len(), 1, "crossing a window is one roster refresh");
    assert_eq!(
        pushed[0].summary.modified_at.as_deref(),
        Some("2026-06-20T00:00:31.000Z"),
        "and it carries the new value"
    );

    h.out.clear();
    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:31.000Z");
    assert!(
        h.out.events().is_empty(),
        "a value that does not advance says nothing"
    );

    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:20.000Z");
    assert!(h.out.events().is_empty(), "a stale write says nothing");
    assert_eq!(
        h.manager.list_session_summaries()[0].modified_at.as_deref(),
        Some("2026-06-20T00:00:31.000Z"),
        "a stale write does not walk the timestamp backwards"
    );
}

#[tokio::test]
async fn mark_modified_is_monotonic() {
    let h = Harness::build(HarnessOptions::default());
    h.manager.register_deferred_mirror(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        factory(h.adapter.clone()),
        None,
        None,
        None,
        None,
        None,
        SessionStatus::Running,
    );
    h.manager
        .mark_modified("mirror-1", "2026-06-20T00:00:00.000Z");
    assert_eq!(
        h.manager
            .list_session_summaries()
            .pop()
            .unwrap()
            .modified_at
            .unwrap(),
        "2026-06-20T00:00:00.000Z"
    );
    h.manager
        .mark_modified("mirror-1", "2026-06-01T00:00:00.000Z");
    assert_eq!(
        h.manager
            .list_session_summaries()
            .pop()
            .unwrap()
            .modified_at
            .unwrap(),
        "2026-06-20T00:00:00.000Z",
        "a stat racing a newer one cannot walk it backwards"
    );
}

#[tokio::test]
async fn checked_stop_reports_native_failure_and_never_relabels_it_as_settled() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        stop_error: Some("process still running".into()),
        ..HarnessOptions::default()
    });
    h.manager
        .handle(spawn_command(), &quiet_ctx("test", None))
        .await;
    assert!(h
        .manager
        .stop_checked("s-1")
        .await
        .unwrap_err()
        .contains("process still running"));
    assert_eq!(h.adapter.live_agents().now, 1);
    // Even a later roster/pump cleanup cannot convert this uncertain native stop into success.
    assert!(h.manager.stop_checked("s-1").await.is_err());
}

#[tokio::test]
async fn correlated_spawn_uses_the_normal_gates_and_checked_stop_observes_exit() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let ClientCommand::SessionSpawn(command) = spawn_command() else {
        unreachable!()
    };
    let receipt = h
        .manager
        .spawn_correlated(command, &quiet_ctx("test", None))
        .await
        .unwrap();
    assert_eq!(receipt, "s-1");
    assert_eq!(h.adapter.live_agents().now, 1);
    h.manager.stop_checked(&receipt).await.unwrap();
    assert_eq!(h.adapter.live_agents().now, 0);
    assert!(h.manager.list_session_summaries().is_empty());
}

#[tokio::test]
async fn pre_recorded_native_identity_is_single_use_and_reaches_the_ordinary_adapter() {
    let h = Harness::build(HarnessOptions {
        keep_open: true,
        ..HarnessOptions::default()
    });
    let ClientCommand::SessionSpawn(command) = spawn_command() else {
        unreachable!()
    };
    let id = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        h.manager
            .spawn_correlated_reserved(command.clone(), &quiet_ctx("test", None), id.clone())
            .await,
        Some(id.clone())
    );
    assert_eq!(h.manager.list_session_summaries()[0].session_id, id);
    assert!(h
        .manager
        .spawn_correlated_reserved(command.clone(), &quiet_ctx("test", None), id.clone())
        .await
        .is_none());
    assert_eq!(h.adapter.starts().len(), 1);
    h.manager.stop_checked(&id).await.unwrap();
    assert!(h
        .manager
        .spawn_correlated_reserved(command, &quiet_ctx("test", None), id)
        .await
        .is_none());
    assert_eq!(h.adapter.starts().len(), 1);
}
