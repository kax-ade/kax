//! `manager.rebind.test.ts` and `manager.binding.test.ts`, case for case.
//!
//! One divergence runs through the whole file and is worth stating once. The TypeScript's
//! `mgr.handle(...)` returns before the work is done and every test then `await flush()`; here
//! `handle` awaits everything it starts (see `manager.rs`). So the sequential cases assert
//! immediately, and the *concurrency* case has to create concurrency on purpose with
//! `tokio::join!` — three sequential `handle().await`s would be genuinely sequential and would
//! prove nothing about invariant I1.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, NormalizedEvent, ReplyContext, SessionManager};
use cadre_daemon_support::conversation::store::{
    ArtifactRecord, ConversationError, ConversationRecord, ConversationStore, NewConversation,
};
use cadre_protocol::generated::{
    BindingChangedData, BindingSpec, ClientCommand, EventKind, McpServerConfig,
    McpServerConfigStdio, PermissionDecision, PermissionDecisionDecision, PermissionDecisionScope,
    RebindActor, RebindTarget, RebindTier, RoleGrant, SessionAttach, SessionMode, SessionOccupant,
    SessionOccupantKind, SessionRebind, SessionSetModel, SessionSpawn, SessionState,
    SessionSummary, SpawnArgs, TurnAcquire, Vendor,
};
use common::{ctx, Sink};
use serde_json::{json, Value};

const T: &str = "2026-06-09T00:00:00.000Z";

// --------------------------------------------------------------- a memory store

/// `memoryStore()` in the TypeScript: enough of a [`ConversationStore`] to watch the binding
/// lineage, and nothing else.
#[derive(Default)]
struct MemoryStore {
    rows: Mutex<Vec<(String, BindingSpec, Option<String>)>>,
}

impl MemoryStore {
    /// `(endpoint, is_ended)` per row of one conversation, in the order they were opened.
    fn rows_for(&self, conversation_id: &str) -> Vec<(Option<String>, bool)> {
        self.rows
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _, _)| id == conversation_id)
            .map(|(_, spec, ended)| (spec.endpoint.clone(), ended.is_some()))
            .collect()
    }
}

#[async_trait::async_trait]
impl ConversationStore for MemoryStore {
    async fn create_conversation(&self, _record: NewConversation) -> Result<(), ConversationError> {
        Ok(())
    }
    async fn get_conversation(
        &self,
        _id: &str,
    ) -> Result<Option<ConversationRecord>, ConversationError> {
        Ok(None)
    }
    async fn record_artifact(&self, _artifact: ArtifactRecord) -> Result<(), ConversationError> {
        Ok(())
    }
    async fn artifacts_for(
        &self,
        _conversation_id: &str,
    ) -> Result<Vec<ArtifactRecord>, ConversationError> {
        Ok(Vec::new())
    }
    async fn conversation_for_native_id(
        &self,
        _native_session_id: &str,
    ) -> Result<Option<String>, ConversationError> {
        Ok(None)
    }
    async fn open_binding(
        &self,
        conversation_id: &str,
        binding: BindingSpec,
        at: &str,
    ) -> Result<(), ConversationError> {
        let mut rows = self.rows.lock().unwrap();
        for (id, _, ended) in rows.iter_mut() {
            if id == conversation_id && ended.is_none() {
                *ended = Some(at.to_string());
            }
        }
        rows.push((conversation_id.to_string(), binding, None));
        Ok(())
    }
    async fn close_binding(
        &self,
        conversation_id: &str,
        at: &str,
    ) -> Result<(), ConversationError> {
        for (id, _, ended) in self.rows.lock().unwrap().iter_mut() {
            if id == conversation_id && ended.is_none() {
                *ended = Some(at.to_string());
            }
        }
        Ok(())
    }
    async fn live_binding(
        &self,
        conversation_id: &str,
    ) -> Result<Option<BindingSpec>, ConversationError> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .iter()
            .find(|(id, _, ended)| id == conversation_id && ended.is_none())
            .map(|(_, spec, _)| spec.clone()))
    }
    async fn binding_history(
        &self,
        _conversation_id: &str,
    ) -> Result<Vec<cadre_daemon_support::conversation::store::BindingRecord>, ConversationError>
    {
        Ok(Vec::new())
    }
    async fn close(&self) -> Result<(), ConversationError> {
        Ok(())
    }
}

// -------------------------------------------------------------------- harness

struct Harness {
    manager: SessionManager,
    out: Sink,
    adapter: Arc<FakeAdapter>,
    store: Arc<MemoryStore>,
    ctx: ReplyContext,
}

impl Harness {
    fn summary(&self) -> SessionSummary {
        self.manager
            .list_session_summaries()
            .into_iter()
            .next()
            .expect("one session")
    }

    fn binding_events(&self) -> Vec<BindingChangedData> {
        self.out
            .session_events(EventKind::BindingChanged)
            .into_iter()
            .map(|e| {
                serde_json::from_value(e.event.data.expect("binding_changed carries data"))
                    .expect("binding_changed parses as BindingChangedData")
            })
            .collect()
    }

    /// The machine-readable half of every refusal so far — `SessionErrorData.denied`.
    fn denied_reasons(&self) -> Vec<Option<String>> {
        self.out
            .session_events(EventKind::Error)
            .into_iter()
            .map(|e| {
                e.event
                    .data
                    .and_then(|d| d.get("denied").and_then(Value::as_str).map(str::to_string))
            })
            .collect()
    }

    /// Seqs of everything in the numbered stream, in emission order. Out-of-band refusals (seq -1)
    /// are excluded: they never enter the stream, so they cannot collide with it.
    fn stream_seqs(&self) -> Vec<i64> {
        self.out
            .events()
            .into_iter()
            .filter_map(|e| match e {
                cadre_protocol::generated::DaemonEvent::SessionEvent(s) if s.seq >= 0 => {
                    Some(s.seq)
                }
                _ => None,
            })
            .collect()
    }

    fn session_event_kinds(&self) -> Vec<EventKind> {
        self.out
            .events()
            .into_iter()
            .filter_map(|e| match e {
                cadre_protocol::generated::DaemonEvent::SessionEvent(s) => Some(s.event.kind),
                _ => None,
            })
            .collect()
    }
}

fn adapter_options() -> FakeAdapterOptions {
    FakeAdapterOptions {
        id: "rec".to_string(),
        keep_open: true,
        can_set_model: true,
        vendor_session_id: Some("native-1".to_string()),
        ..FakeAdapterOptions::default()
    }
}

fn args_with(f: impl FnOnce(&mut SpawnArgs)) -> SpawnArgs {
    let mut args = SpawnArgs {
        permission_mode: None,
        profile_id: None,
        adapter_id: Some("rec".to_string()),
        cols: None,
        endpoint: None,
        env: None,
        mcp_servers: None,
        mode: None,
        model: None,
        rows: None,
        extra: BTreeMap::new(),
    };
    f(&mut args);
    args
}

/// A manager with `adapter` registered, one session spawned as `u`, and everything collected.
async fn spawn_with(options: FakeAdapterOptions, args: SpawnArgs) -> Harness {
    let vendor = options.vendor.unwrap_or(Vendor::Claude);
    let adapter = FakeAdapter::new(options);
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let store = Arc::new(MemoryStore::default());
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.conversations = Some(store.clone());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let owner = ctx("conn", Some(("u", "U")), &out);
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor,
                cwd: Some("/x".to_string()),
                args,
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &owner,
        )
        .await;
    Harness {
        manager,
        out,
        adapter,
        store,
        ctx: owner,
    }
}

async fn spawn_default() -> Harness {
    spawn_with(adapter_options(), args_with(|_| {})).await
}

fn rebind(to: RebindTarget, accept: RebindTier, interrupt: bool) -> ClientCommand {
    ClientCommand::SessionRebind(SessionRebind {
        r#type: SessionRebind::TYPE.to_string(),
        session_id: "s-1".to_string(),
        to,
        accept_tier: accept,
        interrupt,
    })
}

fn target() -> RebindTarget {
    RebindTarget {
        permission_mode: None,
        profile_id: None,
        vendor: None,
        mode: None,
        model: None,
        endpoint: None,
        mcp_servers: None,
        cols: None,
        rows: None,
        restart: None,
    }
}

fn to_proxy() -> ClientCommand {
    rebind(
        RebindTarget {
            endpoint: Some("https://proxy.test".to_string()),
            ..target()
        },
        RebindTier::T1,
        false,
    )
}

fn set_model(model: &str) -> ClientCommand {
    ClientCommand::SessionSetModel(SessionSetModel {
        r#type: SessionSetModel::TYPE.to_string(),
        session_id: "s-1".to_string(),
        model: model.to_string(),
    })
}

fn stdio(command: &str, root: &str) -> McpServerConfig {
    McpServerConfig::Stdio(McpServerConfigStdio {
        command: command.to_string(),
        args: Some(vec!["--root".to_string(), root.to_string()]),
        env: None,
        r#type: None,
    })
}

fn sdk_binding() -> BindingSpec {
    BindingSpec {
        permission_mode: None,
        vendor: Vendor::Claude,
        mode: SessionMode::Sdk,
        model: None,
        profile_id: None,
        endpoint: None,
        mcp: None,
        cols: None,
        rows: None,
    }
}

// ------------------------------------------------ spawn splits typed binding args

#[tokio::test]
async fn hands_the_adapter_model_env_and_mcp_servers_as_typed_options_rather_than_raw_args() {
    let h = spawn_with(
        adapter_options(),
        args_with(|args| {
            args.model = Some("opus".to_string());
            args.env = Some(BTreeMap::from([("MY_VAR".to_string(), "1".to_string())]));
            args.mcp_servers = Some(BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))]));
        }),
    )
    .await;
    let start = &h.adapter.starts()[0];
    assert_eq!(start.model.as_deref(), Some("opus"));
    assert_eq!(
        start.env,
        BTreeMap::from([("MY_VAR".to_string(), "1".to_string())])
    );
    assert_eq!(
        start.mcp_servers,
        BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))])
    );
    // The typed keys are consumed, not forwarded twice.
    assert!(!start.args.contains_key("model"));
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn materialises_endpoint_into_the_variable_the_vendor_reads_and_records_it_on_the_binding() {
    let h = spawn_with(
        adapter_options(),
        args_with(|args| args.endpoint = Some("https://proxy.test".to_string())),
    )
    .await;
    assert_eq!(
        h.adapter.starts()[0].env,
        BTreeMap::from([(
            "ANTHROPIC_BASE_URL".to_string(),
            "https://proxy.test".to_string()
        )])
    );
    assert_eq!(
        h.manager.binding_of("s-1"),
        Some(BindingSpec {
            endpoint: Some("https://proxy.test".to_string()),
            ..sdk_binding()
        })
    );
    assert_eq!(h.summary().endpoint.as_deref(), Some("https://proxy.test"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_the_typed_endpoint_beat_a_hand_written_env_of_the_same_name() {
    // The recorded binding must not be able to disagree with the process actually running.
    let h = spawn_with(
        adapter_options(),
        args_with(|args| {
            args.endpoint = Some("https://typed.test".to_string());
            args.env = Some(BTreeMap::from([(
                "ANTHROPIC_BASE_URL".to_string(),
                "https://raw.test".to_string(),
            )]));
        }),
    )
    .await;
    assert_eq!(
        h.adapter.starts()[0]
            .env
            .get("ANTHROPIC_BASE_URL")
            .map(String::as_str),
        Some("https://typed.test")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn puts_the_conversation_and_its_live_binding_on_the_summary() {
    let h = spawn_with(
        adapter_options(),
        args_with(|args| args.model = Some("opus".to_string())),
    )
    .await;
    let summary = h.summary();
    assert_eq!(summary.conversation_id.as_deref(), Some("c-1"));
    assert_eq!(summary.mode, Some(SessionMode::Sdk));
    assert_eq!(summary.model.as_deref(), Some("opus"));
    h.manager.stop_all().await;
}

// ------------------------------------------------------ T0 rebind — model in place

#[tokio::test]
async fn changes_the_model_without_restarting_and_records_it_in_the_normalized_log() {
    let h = spawn_default().await;
    let seq_before = h.summary().last_seq;

    h.manager.handle(set_model("opus"), &h.ctx).await;

    assert_eq!(h.adapter.starts().len(), 1, "no restart");
    assert_eq!(h.adapter.sessions()[0].models(), vec!["opus".to_string()]);
    assert_eq!(
        h.binding_events(),
        vec![BindingChangedData {
            conversation_id: "c-1".to_string(),
            tier: RebindTier::T0,
            from: sdk_binding(),
            to: BindingSpec {
                model: Some("opus".to_string()),
                ..sdk_binding()
            },
            restarted: false,
            lost: Vec::new(),
            // The harness context is `Some(("u", "U"))`, which is what a connection that sent
            // `client.hello` looks like — and over the relay, what the relay stamped.
            by: Some(RebindActor {
                user_id: "u".to_string(),
                name: "U".to_string()
            }),
        }]
    );
    // Continuous seq: the event lands on the same stream, one after the last.
    assert_eq!(h.summary().last_seq, seq_before + 1);
    assert_eq!(h.summary().model.as_deref(), Some("opus"));
    h.manager.stop_all().await;
}

/// **A rebind nobody identified themselves for names nobody — it does not name `anonymous`.**
///
/// [`identity_of`] exists to give every command *some* caller, and its fallback is
/// `anon-<connId>` / `"anonymous"`. That is the right answer for a role check and the wrong one
/// here: `by` is read straight into a sentence a person sees, and "anonymous switched the model to
/// opus" claims an actor where there is none. So this path reads `ctx.identity` directly and leaves
/// the field absent instead, which is the same shape every archive written before `by` existed has.
///
/// Reachable in production two ways: a local socket that never sent `client.hello`, and
/// [`ReplyContext::direct`], which is what the daemon's own internal callers use.
#[tokio::test]
async fn a_rebind_by_an_unidentified_connection_names_nobody() {
    let h = spawn_default().await;
    let anonymous = ctx("conn-anon", None, &h.out);

    h.manager.handle(set_model("opus"), &anonymous).await;

    let events = h.binding_events();
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(
        events[0].by, None,
        "an unidentified caller is unattributed, not `anonymous`"
    );
    h.manager.stop_all().await;
}

/// **The actor follows the connection, so two callers of the same session are told apart.**
///
/// Deliberately *not* claiming to test relay stamping, which is not this file's to test and is not
/// what this change touches: `senderUserId` → `ctx.identity` lives in `cadre-forwarder`, is covered
/// there (`tests/channel.rs`, `tests/live_relay.rs`, which assert the relay overwrites whatever the
/// sender put in the field), and this code only *consumes* the result. A copy of those assertions
/// here would be testing the forwarder through a keyhole.
///
/// What is this file's to prove is the seam: the event is attributed from the context the command
/// arrived on and from nothing else, which is what makes a relay-stamped identity reach the
/// transcript unaltered. Two connections, two rebinds, two different names on the two events — a
/// build that read the actor from anywhere else could not produce that.
///
/// Note also what `set_model` does *not* carry: `SessionSetModel` is `{ sessionId, model }`, so
/// unlike `session.input` there is no self-declared `userId` on the command for `identity_of`'s
/// asserted-id fallback to reach even if this path had used it.
#[tokio::test]
async fn the_actor_follows_the_connection_the_command_arrived_on() {
    let h = spawn_default().await;
    let ada = ctx("conn-ada", Some(("u-ada", "Ada")), &h.out);
    let bo = ctx("conn-bo", Some(("u-bo", "Bo")), &h.out);

    h.manager.handle(set_model("opus"), &ada).await;
    h.manager.handle(set_model("haiku"), &bo).await;

    assert_eq!(
        h.binding_events()
            .into_iter()
            .map(|e| e.by)
            .collect::<Vec<_>>(),
        vec![
            Some(RebindActor {
                user_id: "u-ada".to_string(),
                name: "Ada".to_string()
            }),
            Some(RebindActor {
                user_id: "u-bo".to_string(),
                name: "Bo".to_string()
            }),
        ]
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_rather_than_restarting_when_the_agent_cannot_change_model_in_place() {
    // The portability ledger's degradation, made visible: a T0 that cannot happen is a *reported*
    // T1, never a silent process restart.
    let h = spawn_with(
        FakeAdapterOptions {
            can_set_model: false,
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;

    h.manager.handle(set_model("opus"), &h.ctx).await;

    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("costs T1 (restarts the agent process)"),
        "{}",
        h.out.error_text()
    );
    assert_eq!(h.manager.binding_of("s-1").and_then(|b| b.model), None);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn treats_a_rebind_that_changes_nothing_as_a_no_op_not_an_error() {
    let h = spawn_with(
        adapter_options(),
        args_with(|args| args.model = Some("opus".to_string())),
    )
    .await;
    h.manager.handle(set_model("opus"), &h.ctx).await;
    assert_eq!(h.out.errors(), Vec::<String>::new());
    assert_eq!(h.binding_events(), Vec::new());
    h.manager.stop_all().await;
}

// ------------------------------------------------------ T1 rebind — native resume

#[tokio::test]
async fn refuses_a_restart_the_caller_has_not_accepted() {
    let h = spawn_default().await;

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    endpoint: Some("https://proxy.test".to_string()),
                    ..target()
                },
                RebindTier::T0,
                false,
            ),
            &h.ctx,
        )
        .await;

    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("above the accepted T0; resend session.rebind with acceptTier \"T1\""),
        "{}",
        h.out.error_text()
    );
    assert_eq!(h.manager.binding_of("s-1").and_then(|b| b.endpoint), None);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn restarts_the_agent_resumes_in_place_and_keeps_the_conversation_continuous() {
    let h = spawn_default().await;
    let seq_before = h.summary().last_seq;

    h.manager.handle(to_proxy(), &h.ctx).await;

    assert_eq!(h.adapter.starts().len(), 2);
    // Resume in place, never forkSession: §3.3 measured that forking discards undo history.
    let relaunch = &h.adapter.starts()[1];
    assert_eq!(relaunch.args.get("resume"), Some(&json!("native-1")));
    assert!(!relaunch.args.contains_key("forkSession"));
    assert_eq!(h.manager.conversation_id_of("s-1").as_deref(), Some("c-1"));
    assert_eq!(h.summary().endpoint.as_deref(), Some("https://proxy.test"));
    // Seq continues across the restart rather than resetting.
    assert!(h.summary().last_seq > seq_before);
    assert_eq!(
        h.binding_events(),
        vec![BindingChangedData {
            conversation_id: "c-1".to_string(),
            tier: RebindTier::T1,
            from: sdk_binding(),
            to: BindingSpec {
                endpoint: Some("https://proxy.test".to_string()),
                ..sdk_binding()
            },
            restarted: true,
            lost: Vec::new(),
            by: Some(RebindActor {
                user_id: "u".to_string(),
                name: "U".to_string()
            }),
        }]
    );
    // No two events may share a seq. The announcement is the *new* session's first event, so
    // computing its start seq before emitting it on the old one would collide here.
    let seqs = h.stream_seqs();
    let mut unique = seqs.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), seqs.len(), "duplicate seq in {seqs:?}");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn switching_provider_profiles_restarts_in_place_and_keeps_the_conversation() {
    let h = spawn_with(
        adapter_options(),
        args_with(|args| args.profile_id = Some("work".to_string())),
    )
    .await;
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    profile_id: Some("personal".to_string()),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;

    assert_eq!(h.adapter.starts().len(), 2);
    let relaunch = &h.adapter.starts()[1];
    assert_eq!(relaunch.args.get("profileId"), Some(&json!("personal")));
    assert_eq!(relaunch.args.get("resume"), Some(&json!("native-1")));
    assert!(!relaunch.args.contains_key("forkSession"));
    assert_eq!(h.summary().profile_id.as_deref(), Some("personal"));
    assert_eq!(h.manager.conversation_id_of("s-1").as_deref(), Some("c-1"));
    let events = h.binding_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].tier, RebindTier::T1);
    assert!(events[0].restarted);
    h.manager.stop_all().await;
}

/// **A rebind kills the process holding every open question, and no client could tell.**
///
/// A `tool_use_id` belongs to the CLI invocation that minted it, so the replacement process has
/// never heard of one — a decision made after the restart can reach nothing at all.
#[tokio::test]
async fn withdraws_every_open_permission_request_when_the_conversation_is_rebound() {
    let h = spawn_with(
        FakeAdapterOptions {
            scripted: vec![NormalizedEvent::new(
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            )],
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    // Let the scripted request reach the ledger before the rebind arrives.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    h.manager.handle(to_proxy(), &h.ctx).await;

    let withdrawn = h.out.session_events(EventKind::PermissionWithdrawn);
    assert_eq!(
        withdrawn
            .iter()
            .map(|e| e.event.data.clone().unwrap())
            .collect::<Vec<_>>(),
        vec![json!({
            "requestId": "r-1",
            "cause": "rebound",
            "reason": "the conversation was rebound, so the process holding this call was replaced",
        })]
    );
    // On the outgoing session's stream, **before** the announcement of the binding that replaced
    // it — a withdrawal stamped after `binding_changed` would read as the new binding's business.
    let changed = h.out.session_events(EventKind::BindingChanged);
    assert!(
        withdrawn[0].seq < changed[0].seq,
        "{} !< {}",
        withdrawn[0].seq,
        changed[0].seq
    );

    // ...and the ledger went with it: a click that arrives now is refused rather than recorded.
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::PermissionDecision(PermissionDecision {
                r#type: PermissionDecision::TYPE.to_string(),
                session_id: "s-1".to_string(),
                request_id: "r-1".to_string(),
                user_id: "u".to_string(),
                decision: PermissionDecisionDecision::Allow,
                scope: PermissionDecisionScope::Once,
            }),
            &ctx("conn", Some(("u", "U")), &replies),
        )
        .await;
    assert!(
        replies
            .error_text()
            .contains("no permission request r-1 is awaiting a decision"),
        "{}",
        replies.error_text()
    );
    assert_eq!(h.out.session_events(EventKind::ApprovalResolved).len(), 0);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn carries_the_replay_buffer_across_the_restart_announcement_included() {
    // §4.2 requires a rebind to survive replay-on-attach, not merely reach whoever was watching.
    //
    // **The marker is what makes this test bite**, and it was measured: asserting only that the
    // replay contains a `status` and a `binding_changed` passed against a manager that dropped the
    // ring entirely, because the *replacement* session emits a `spawned` status of its own when it
    // starts from seq 0. Only an event that could not have been re-emitted tells the two apart.
    let h = spawn_with(
        FakeAdapterOptions {
            scripted: vec![NormalizedEvent::new(
                EventKind::Status,
                json!({ "phase": "before-the-rebind" }),
            )],
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    h.manager.handle(to_proxy(), &h.ctx).await;

    let replayed = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &ctx("late", Some(("late", "Late")), &replayed),
        )
        .await;
    let events: Vec<(EventKind, Value)> = replayed
        .events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionEvent(s) => {
                Some((s.event.kind, s.event.data.unwrap_or(Value::Null)))
            }
            _ => None,
        })
        .collect();
    assert!(
        events.iter().any(|(kind, data)| *kind == EventKind::Status
            && data.get("phase") == Some(&json!("before-the-rebind"))),
        "{events:?}"
    );
    assert!(
        events
            .iter()
            .any(|(kind, _)| *kind == EventKind::BindingChanged),
        "{events:?}"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn does_not_announce_the_conversation_as_ended_while_its_process_is_being_replaced() {
    let h = spawn_default().await;
    h.manager.handle(to_proxy(), &h.ctx).await;
    assert!(!h.out.lifecycle_changes().contains(&"ended".to_string()));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn carries_the_new_endpoint_into_the_restarted_process() {
    let h = spawn_default().await;
    h.manager.handle(to_proxy(), &h.ctx).await;
    assert_eq!(
        h.adapter.starts()[1].env,
        BTreeMap::from([(
            "ANTHROPIC_BASE_URL".to_string(),
            "https://proxy.test".to_string()
        )])
    );
    assert_eq!(
        h.manager
            .binding_of("s-1")
            .and_then(|b| b.endpoint)
            .as_deref(),
        Some("https://proxy.test")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn gives_the_agent_the_endpoints_credentials_but_never_the_roster() {
    // An endpoint is a URL a user typed. `SessionSummary` reaches every viewer of a shared machine
    // and `binding_changed` is archived, so neither may carry what the subprocess needs.
    let h = spawn_default().await;

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    endpoint: Some("https://key:secret@proxy.test/v1?token=abc".to_string()),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;

    assert_eq!(
        h.adapter.starts()[1]
            .env
            .get("ANTHROPIC_BASE_URL")
            .map(String::as_str),
        Some("https://key:secret@proxy.test/v1?token=abc")
    );
    assert_eq!(
        h.summary().endpoint.as_deref(),
        Some("https://proxy.test/v1")
    );
    let announced = serde_json::to_string(&h.binding_events()).unwrap();
    assert!(!announced.contains("secret"), "{announced}");
    assert!(!announced.contains("token=abc"), "{announced}");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn closes_the_old_binding_row_and_opens_the_new_one() {
    let h = spawn_default().await;
    h.manager.handle(to_proxy(), &h.ctx).await;
    assert_eq!(
        h.store.rows_for("c-1"),
        vec![
            (None, true),
            (Some("https://proxy.test".to_string()), false)
        ]
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn serializes_concurrent_rebinds_so_only_one_binding_is_ever_live() {
    let h = spawn_default().await;
    let other = rebind(
        RebindTarget {
            endpoint: Some("https://other.test".to_string()),
            ..target()
        },
        RebindTier::T1,
        false,
    );

    // Genuinely concurrent — see the module header for why this is `join!` and not three awaits.
    tokio::join!(
        h.manager.handle(to_proxy(), &h.ctx),
        h.manager.handle(other, &h.ctx),
        h.manager.handle(to_proxy(), &h.ctx),
    );

    // Two live agents for one conversation is the corruption §2.1 calls I1 — two processes with the
    // same `--session-id` writing the same transcript in the same cwd.
    assert_eq!(h.adapter.live_agents().peak, 1);
    // Each request recomputed its tier against the binding the previous one produced, rather than
    // all three racing off the binding they happened to observe first. Without serialization every
    // `from` would read `sdk` with no endpoint.
    assert_eq!(
        h.binding_events()
            .into_iter()
            .map(|e| (e.from.endpoint, e.to.endpoint))
            .collect::<Vec<_>>(),
        vec![
            (None, Some("https://proxy.test".to_string())),
            (
                Some("https://proxy.test".to_string()),
                Some("https://other.test".to_string())
            ),
            (
                Some("https://other.test".to_string()),
                Some("https://proxy.test".to_string())
            ),
        ]
    );
    assert_eq!(
        h.store
            .rows_for("c-1")
            .iter()
            .filter(|(_, ended)| !ended)
            .count(),
        1
    );
    assert_eq!(
        h.manager
            .binding_of("s-1")
            .and_then(|b| b.endpoint)
            .as_deref(),
        Some("https://proxy.test")
    );
    assert_eq!(h.adapter.starts().len(), 4);
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn reports_the_conversation_as_errored_when_the_new_binding_will_not_start() {
    let h = spawn_default().await;
    h.adapter.set_start_error(Some("no such model"));

    h.manager.handle(to_proxy(), &h.ctx).await;

    assert_eq!(
        h.adapter.sessions().len(),
        1,
        "the failed start produced no agent"
    );
    assert!(
        h.out.error_text().contains("rebind failed: no such model"),
        "{}",
        h.out.error_text()
    );
    // Retired through the normal path rather than left as a ghost: a conversation with no binding
    // and no session used to be unreachable by `stop` forever.
    assert_eq!(h.manager.list_session_summaries(), Vec::new());
    assert_eq!(h.manager.conversation_id_of("s-1"), None);
    h.adapter.set_start_error(None);
    h.manager.stop_all().await;
}

/// **A failed rebind does not reset the conversation's numbering.**
///
/// The rebind takes the outgoing session out of the map before it knows the new binding will
/// start. When the start fails, the cleanup finds neither a session nor a mirror, so where the
/// stream had got to lived only in a local - and the next registration under that id (discovery
/// adopting the transcript again) began at 0, under seqs a client already holds and drops.
#[tokio::test]
async fn a_failed_rebind_keeps_the_ids_numbering_for_the_next_registration() {
    let h = spawn_default().await;
    let session = h.adapter.sessions().pop().expect("the spawned session");
    for line in ["one", "two", "three"] {
        session.queue().push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": line }),
        ));
    }
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let reached = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionEvent(s) if s.session_id == "s-1" => {
                Some(s.seq)
            }
            _ => None,
        })
        .max()
        .expect("the session streamed");
    h.adapter.set_start_error(Some("no such model"));
    h.manager.handle(to_proxy(), &h.ctx).await;
    assert_eq!(h.manager.list_session_summaries(), Vec::new(), "retired");
    h.adapter.set_start_error(None);
    h.out.clear();

    // Discovery adopts the transcript again, and somebody opens it.
    let adapter = h.adapter.clone();
    h.manager.register_deferred_mirror(
        "s-1",
        "local",
        Vendor::Claude,
        "/x",
        Arc::new(move |_offset| {
            let adapter = adapter.clone();
            Box::pin(async move {
                cadre_daemon::AgentAdapter::start(
                    adapter.as_ref(),
                    cadre_daemon::SpawnOptions::default(),
                )
                .await
            })
        }),
        None,
        None,
        None,
        None,
        None,
        cadre_protocol::generated::SessionStatus::Running,
    );
    h.manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &h.ctx,
        )
        .await;
    let tailer = h.adapter.sessions().pop().expect("the mirror's tailer");
    tailer.queue().push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "four" }),
    ));
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let after: Vec<i64> = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            cadre_protocol::generated::DaemonEvent::SessionEvent(s)
                if s.session_id == "s-1" && s.seq >= 0 =>
            {
                Some(s.seq)
            }
            _ => None,
        })
        .collect();
    assert!(!after.is_empty(), "the re-adopted mirror streamed nothing");
    assert!(
        after.iter().all(|seq| *seq > reached),
        "the re-adopted conversation reused seqs (reached {reached}, then emitted {after:?})"
    );
    h.manager.stop_all().await;
}

// -------------------------------------------------------------------- rebind rules

#[tokio::test]
async fn blocks_a_rebind_while_someone_holds_the_turn_and_proceeds_when_told_to_interrupt() {
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &h.ctx,
        )
        .await;

    h.manager.handle(to_proxy(), &h.ctx).await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("requires an idle conversation; U holds the turn"),
        "{}",
        h.out.error_text()
    );

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    endpoint: Some("https://proxy.test".to_string()),
                    ..target()
                },
                RebindTier::T1,
                true,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 2);
    h.manager.stop_all().await;
}

/// **An interrupted turn used to leave its questions on screen forever.**
///
/// A T1 rebind sweeps them, because the process holding them is replaced. A T0 leaves the process
/// running and only stops the *turn* — so nothing swept, the daemon's ledger kept the id, and every
/// attached client went on rendering an actionable Allow / Deny for a call that had been cancelled.
/// Clicking it reached an agent that had abandoned the turn.
///
/// `cancelled` rather than `session_ended`: the CLI is alive and the conversation continues, and
/// saying the session ended would be a false statement in the archive as well as on screen.
#[tokio::test]
async fn withdraws_every_open_permission_request_when_a_turn_is_interrupted() {
    let h = spawn_with(
        FakeAdapterOptions {
            scripted: vec![NormalizedEvent::new(
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            )],
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    // Let the scripted request reach the ledger before the interrupt arrives.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &h.ctx,
        )
        .await;

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    model: Some("opus".to_string()),
                    ..target()
                },
                RebindTier::T0,
                true,
            ),
            &h.ctx,
        )
        .await;

    assert_eq!(h.adapter.sessions()[0].interrupts(), 1);
    let withdrawn = h.out.session_events(EventKind::PermissionWithdrawn);
    assert_eq!(
        withdrawn
            .iter()
            .map(|e| e.event.data.clone().unwrap())
            .collect::<Vec<_>>(),
        vec![json!({
            "requestId": "r-1",
            "cause": "cancelled",
            "reason": "the turn holding this call was interrupted",
        })]
    );

    // ...and the ledger went with it, so a click that arrives now is refused rather than recorded
    // against a turn nobody is running.
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::PermissionDecision(PermissionDecision {
                r#type: PermissionDecision::TYPE.to_string(),
                session_id: "s-1".to_string(),
                request_id: "r-1".to_string(),
                user_id: "u".to_string(),
                decision: PermissionDecisionDecision::Allow,
                scope: PermissionDecisionScope::Once,
            }),
            &ctx("conn", Some(("u", "U")), &replies),
        )
        .await;
    assert!(
        replies
            .error_text()
            .contains("no permission request r-1 is awaiting a decision"),
        "{}",
        replies.error_text()
    );
    assert_eq!(h.out.session_events(EventKind::ApprovalResolved).len(), 0);

    // One settle, not two. The withdrawal and the interrupt describe the same moment and carry the
    // same reason, so whichever the machine sees second moves nothing.
    let settled: Vec<_> = h
        .out
        .session_events(EventKind::StateUpdate)
        .into_iter()
        .filter(|e| {
            e.event
                .data
                .as_ref()
                .is_some_and(|d| d["state"] == json!("idle"))
        })
        .collect();
    assert_eq!(
        settled
            .iter()
            .map(|e| e.event.data.clone().unwrap())
            .collect::<Vec<Value>>(),
        vec![json!({ "state": "idle", "stopReason": "cancelled" })]
    );
    // And it lands **before** the withdrawals it causes, as `stop`'s does: a client learns the
    // work stopped, and then that the questions it was holding went with it.
    assert!(
        settled[0].seq < withdrawn[0].seq,
        "{} !< {}",
        settled[0].seq,
        withdrawn[0].seq
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn interrupts_the_turn_in_flight_on_a_t0_which_leaves_the_process_running() {
    // T1 gets this free — stopping the agent interrupts on its way out. Without it here,
    // `interrupt` would release the lease and change the model under a turn nobody stopped.
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &h.ctx,
        )
        .await;

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    model: Some("opus".to_string()),
                    ..target()
                },
                RebindTier::T0,
                true,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.sessions()[0].interrupts(), 1);
    assert_eq!(
        h.manager.binding_of("s-1").and_then(|b| b.model).as_deref(),
        Some("opus")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn issue_646_a_failed_interrupt_does_not_change_the_model() {
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &h.ctx,
        )
        .await;
    let agent = &h.adapter.sessions()[0];
    agent.fail_interrupt("interrupt refused");
    let previous = h.manager.binding_of("s-1").and_then(|b| b.model);
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    model: Some("opus".to_string()),
                    ..target()
                },
                RebindTier::T0,
                true,
            ),
            &h.ctx,
        )
        .await;
    assert!(h
        .out
        .errors()
        .iter()
        .any(|s| s.contains("interrupt refused")));
    assert_eq!(h.manager.binding_of("s-1").and_then(|b| b.model), previous);
    assert!(agent.models().is_empty());
    h.manager.stop_all().await;
}

/// **The lease the planner dropped comes back when the interrupt it was dropped for is refused.**
///
/// A T0 that interrupts a turn releases the lease on the strength of that interrupt, so that the
/// in-place model change does not land under a turn nobody stopped (§4.2). When the adapter
/// reports the interrupt did not happen, the premise is gone and the lease has to be restored —
/// otherwise the conversation is left reading idle with a turn still running, and the *next*
/// rebind sees an idle session and moves the model underneath it. That is exactly the corruption
/// the interrupt requirement exists to prevent, reached by way of the refusal.
///
/// Both halves are asserted: the lease is genuinely held again (not merely that a `turn` event
/// was broadcast, which a stateless reading could produce on its own), and the broadcast says so,
/// because the planner already told every viewer `holder: null` on its way out.
#[tokio::test]
async fn issue_646_a_refused_interrupt_puts_the_turn_lease_back() {
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::TurnAcquire(TurnAcquire {
                r#type: TurnAcquire::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &h.ctx,
        )
        .await;
    let agent = &h.adapter.sessions()[0];
    agent.fail_interrupt("interrupt refused");
    h.out.clear();

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    model: Some("opus".to_string()),
                    ..target()
                },
                RebindTier::T0,
                true,
            ),
            &h.ctx,
        )
        .await;

    assert!(
        h.out
            .errors()
            .iter()
            .any(|s| s.contains("interrupt refused")),
        "the refusal is still reported: {:?}",
        h.out.errors()
    );
    assert_eq!(
        h.out
            .turns()
            .last()
            .and_then(|t| t.holder.as_ref())
            .map(|v| v.name.as_str()),
        Some("U"),
        "every viewer is told the turn is held again, not just left idle: {:?}",
        h.out.turns()
    );
    // The lease is **really** held, not merely re-announced: a second rebind that does not offer
    // an interrupt is refused for the reason it gives a busy conversation. `turns()` above could
    // be satisfied by a broadcast that said `holder` with nothing behind it.
    h.out.clear();
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    model: Some("sonnet".to_string()),
                    ..target()
                },
                RebindTier::T0,
                false,
            ),
            &h.ctx,
        )
        .await;
    assert!(
        h.out
            .errors()
            .iter()
            .any(|s| s.contains("requires an idle conversation")),
        "the lease is held again, so an un-interrupted rebind is refused as busy: {:?}",
        h.out.errors()
    );
    assert!(
        h.adapter.sessions()[0].models().is_empty(),
        "and nothing reached the agent on that second attempt"
    );
    h.manager.stop_all().await;
}

/// A discovered conversation carries **no mode at all**: nothing of CADRE's is executing it, so
/// there is no binding, so there is nothing to name.
#[tokio::test]
async fn gives_a_discovered_conversation_no_binding_mode() {
    let manager = SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "found-1",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );
    let summary = manager.list_session_summaries().into_iter().next().unwrap();
    assert_eq!(summary.mode, None);
    assert_eq!(summary.state, SessionState::Dead);
    manager.stop_all().await;
}

/// Rebinding an **occupied** conversation is refused, and the refusal names the process — the escape
/// from one is a take-over that stops it, not a rebind that would put a second writer on the
/// transcript.
#[tokio::test]
async fn refuses_to_rebind_a_conversation_another_process_is_running() {
    let mut deps = Deps::new(Arc::new(AdapterRegistry::new()));
    deps.liveness = Some(cadre_daemon::testing::FixedProbe::reporting(Some(
        SessionOccupant {
            kind: SessionOccupantKind::Process,
            process_name: None,
            pid: Some(4821),
            cwd: Some("/x".to_string()),
            detail: None,
            proc_start: None,
        },
    )));
    let manager = SessionManager::new(deps);
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "held-1",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );
    assert_eq!(
        manager
            .list_session_summaries()
            .into_iter()
            .next()
            .unwrap()
            .state,
        SessionState::Occupied
    );

    let replies = Sink::new();
    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "held-1".to_string(),
                to: RebindTarget {
                    mode: Some(SessionMode::Sdk),
                    ..target()
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &ctx("conn", Some(("u", "U")), &replies),
        )
        .await;
    assert!(
        replies.error_text().contains("pid 4821"),
        "{}",
        replies.error_text()
    );
    manager.stop_all().await;
}

#[tokio::test]
async fn refuses_an_observer_whose_role_is_read_only() {
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "obs".to_string(),
                role: cadre_protocol::generated::Role::Observer,
            }),
            &h.ctx,
        )
        .await;

    let replies = Sink::new();
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    mode: Some(SessionMode::Pty),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &ctx("c2", Some(("obs", "Obs")), &replies),
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        replies.error_text().contains("observer role is read-only"),
        "{}",
        replies.error_text()
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_mode_no_adapter_on_this_daemon_can_execute() {
    // Restarting the sdk adapter while recording `acp` would make the summary and the durable
    // binding row disagree with the process actually running.
    //
    // `acp` rather than `pty` since D9: Claude has no `acp` row, so the refusal is the product's,
    // and the per-daemon arm is reached by naming a mode the *vendor* can run that this daemon
    // did not register — which for Claude is nothing at all now, so this asserts the product arm.
    let h = spawn_default().await;
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    mode: Some(SessionMode::Acp),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out.error_text().contains("no acp adapter for claude"),
        "{}",
        h.out.error_text()
    );
    assert_eq!(
        h.denied_reasons(),
        vec![Some("vendor-has-no-adapter".to_string())]
    );
    assert_eq!(
        h.manager.binding_of("s-1").map(|b| b.mode),
        Some(SessionMode::Sdk)
    );
    h.manager.stop_all().await;
}

/// The terminal gap the liveness design §7 says "must be reported, not hidden".
///
/// **Since D9 this is a Preview gate rather than a per-vendor gap**, and the refusal changed with
/// it: no vendor has a `pty` row, so the answer no longer varies by vendor and no longer promises
/// that another machine might differ. What must survive is the *shape* — a boundary of the
/// product, naming what the conversation can be instead, and not blaming this daemon.
#[tokio::test]
async fn refuses_a_codex_terminal_as_a_boundary_of_cadre_not_as_a_missing_adapter() {
    let h = spawn_with(
        FakeAdapterOptions {
            id: "codex-app-server".to_string(),
            vendor: Some(Vendor::Codex),
            ..adapter_options()
        },
        args_with(|args| args.adapter_id = Some("codex-app-server".to_string())),
    )
    .await;
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    mode: Some(SessionMode::Pty),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;

    assert_eq!(h.adapter.starts().len(), 1);
    let message = h.out.error_text();
    assert!(
        message.contains("gated off for the CADRE Preview"),
        "{message}"
    );
    // Says what it *can* be instead, so the answer is not only a wall.
    assert!(message.contains("chat (sdk) binding"), "{message}");
    // And does not blame the daemon for something no daemon has.
    assert!(!message.contains("on this daemon"), "{message}");
    assert_eq!(
        h.denied_reasons(),
        vec![Some("vendor-has-no-adapter".to_string())]
    );
    assert_eq!(
        h.manager.binding_of("s-1").map(|b| b.mode),
        Some(SessionMode::Sdk)
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn takes_its_mode_from_the_adapter_that_is_actually_running() {
    // Defaulting the binding to `sdk` whatever the resolved adapter was produced a session running
    // one thing and recording another. So the rebind here is a *no-op*: the conversation is already
    // in the mode it is being asked to move to.
    let h = spawn_with(
        FakeAdapterOptions {
            mode: Some(SessionMode::Pty),
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    assert_eq!(
        h.manager.binding_of("s-1").map(|b| b.mode),
        Some(SessionMode::Pty)
    );
    assert_eq!(h.summary().mode, Some(SessionMode::Pty));
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    mode: Some(SessionMode::Pty),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_to_resume_a_codex_thread_whose_native_id_is_not_known_yet() {
    // Claude's transcript stem is the CADRE session id by construction, so the fallback is exact.
    // Codex names its rollout after a runtime thread id; guessing would resume nothing, or
    // something else — after the old process has already been stopped.
    let h = spawn_with(
        FakeAdapterOptions {
            id: "codex-app-server".to_string(),
            vendor: Some(Vendor::Codex),
            vendor_session_id: None,
            ..adapter_options()
        },
        args_with(|args| args.adapter_id = Some("codex-app-server".to_string())),
    )
    .await;
    h.manager.handle(to_proxy(), &h.ctx).await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("cannot resume: no codex session id is known yet"),
        "{}",
        h.out.error_text()
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_second_live_binding_for_a_conversation_it_is_already_executing() {
    let h = spawn_default().await;
    h.manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_string()),
                args: args_with(|_| {}),
                conversation_id: Some("c-1".to_string()),
                request_id: None,
                target: None,
            }),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("conversation c-1 already has a live binding (session s-1)"),
        "{}",
        h.out.error_text()
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn charges_t1_for_an_mcp_server_whose_config_changed_under_an_unchanged_name() {
    // Name comparison alone would call this unchanged and run nothing — a rewritten command or
    // credential needs the restart just as much as a renamed server does.
    let h = spawn_with(
        adapter_options(),
        args_with(|args| {
            args.mcp_servers = Some(BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))]));
        }),
    )
    .await;
    let to = || RebindTarget {
        mcp_servers: Some(BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/b"))])),
        ..target()
    };

    h.manager
        .handle(rebind(to(), RebindTier::T0, false), &h.ctx)
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out.error_text().contains("costs T1"),
        "{}",
        h.out.error_text()
    );

    h.manager
        .handle(rebind(to(), RebindTier::T1, false), &h.ctx)
        .await;
    assert_eq!(h.adapter.starts().len(), 2);
    assert_eq!(
        h.adapter.starts()[1].mcp_servers,
        BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/b"))])
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn charges_nothing_for_resending_the_mcp_servers_already_running() {
    // The daemon holds the live configs, so it can tell "same servers, same configs" from "same
    // names, different configs". Without handing them to the tier calculation, both would be T1 and
    // a UI that re-sends its state would restart the agent for nothing.
    let servers = BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))]);
    let h = spawn_with(
        adapter_options(),
        args_with(|args| args.mcp_servers = Some(servers.clone())),
    )
    .await;

    h.manager
        .handle(
            rebind(
                RebindTarget {
                    mcp_servers: Some(servers),
                    ..target()
                },
                RebindTier::T0,
                false,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert_eq!(h.out.errors(), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_cross_vendor_rebind_which_is_t2_and_not_implemented_yet() {
    let h = spawn_default().await;
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    vendor: Some(Vendor::Codex),
                    ..target()
                },
                RebindTier::T3,
                false,
            ),
            &h.ctx,
        )
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(
        h.out
            .error_text()
            .contains("tier T2 (vendor change) is not implemented"),
        "{}",
        h.out.error_text()
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn answers_an_unknown_session_on_the_requesting_connection_only() {
    let h = spawn_default().await;
    let replies = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "nope".to_string(),
                to: RebindTarget {
                    mode: Some(SessionMode::Pty),
                    ..target()
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &ctx("c2", Some(("u", "U")), &replies),
        )
        .await;
    assert!(
        replies.error_text().contains("unknown session nope"),
        "{}",
        replies.error_text()
    );
    // Replied, never broadcast: one connection's mistake is not the roster's business.
    assert!(
        !h.out.error_text().contains("unknown session nope"),
        "{}",
        h.out.error_text()
    );
    h.manager.stop_all().await;
}

/// Awakening a conversation this daemon already knows keeps its **durable id**.
///
/// `stop` retires the conversation row on its way out, so the id has to be read before it and
/// carried through — otherwise the awakened conversation surfaces under a fresh `conversationId`,
/// its binding lineage forks in two, and the new binding row is opened against a conversation the
/// store has never been told about.
#[tokio::test]
async fn awakening_a_dead_conversation_keeps_its_durable_id() {
    let h = spawn_with(
        FakeAdapterOptions {
            keep_open: false,
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(h.manager.state_of("s-1"), SessionState::Dead);
    assert_eq!(h.manager.conversation_id_of("s-1").as_deref(), Some("c-1"));

    h.manager
        .handle(
            ClientCommand::SessionInput(cadre_protocol::generated::SessionInput {
                r#type: cadre_protocol::generated::SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u".to_string(),
                text: "carry on".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &h.ctx,
        )
        .await;

    // The id generator hands out "c-1" once and then `extra-N`, so a minted id is visible as a
    // different value rather than as an indistinguishable duplicate.
    assert_eq!(h.manager.conversation_id_of("s-1").as_deref(), Some("c-1"));
    assert_eq!(h.summary().conversation_id.as_deref(), Some("c-1"));
    // One lineage, not two: the awakening closed the old row and opened the next under the same
    // conversation.
    assert_eq!(h.store.rows_for("c-1").len(), 2);
    assert_eq!(
        h.store
            .rows_for("c-1")
            .iter()
            .filter(|(_, ended)| !ended)
            .count(),
        1
    );
    h.manager.stop_all().await;
}

/// The same rule for a conversation **CADRE started** and which has since exited.
///
/// Its sibling above covers a *discovered* one. Both are worth pinning because they reached the
/// answer down different routes and only one of them was ever right by construction: a discovered
/// conversation matched an explicit `Dead` arm, while this one fell past it into the `known` check,
/// whose `state.sessions` lookup answers about the *agent*. That made the outcome depend on whether
/// the corpse was still in the map — `set_model` against an exited agent, reported as success, or
/// `unknown session` about a conversation plainly on the roster. Neither is a model change, and
/// both are silent: a targeted `reply_error` correlates with nothing in `sentText`, so no
/// send-failure notice is written and the picker just snaps back.
///
/// One arm, keyed on the conversation resting rather than on who started it, answers both.
#[tokio::test]
async fn a_model_chosen_on_a_conversation_cadre_started_survives_until_it_resumes() {
    let h = spawn_with(
        FakeAdapterOptions {
            keep_open: false,
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        h.manager.state_of("s-1"),
        SessionState::Dead,
        "the fixture is not resting"
    );

    h.manager
        .handle(
            ClientCommand::SessionSetModel(cadre_protocol::generated::SessionSetModel {
                r#type: cadre_protocol::generated::SessionSetModel::TYPE.to_string(),
                session_id: "s-1".to_string(),
                model: "claude-opus-5".to_string(),
            }),
            &h.ctx,
        )
        .await;

    assert!(
        !h.out.error_text().contains("unknown session"),
        "the daemon denied the conversation exists: {}",
        h.out.error_text()
    );
    assert_eq!(
        h.summary().model.as_deref(),
        Some("claude-opus-5"),
        "the conversation does not report the model that was chosen"
    );
    assert_eq!(
        h.manager.state_of("s-1"),
        SessionState::Dead,
        "choosing a model restarted the agent; the composer promises the *send* does that"
    );
    h.manager.stop_all().await;
}

/// The second write intent (§4): a `session.rebind` against a discovered conversation is a request
/// to *start* a binding, not to change one, so it awakens into the mode asked for.
///
/// It is also the branch that deadlocks if the rebind gate is waited on reentrantly — `awaken` calls
/// `stop`, and `stop` waits for in-flight rebinds. The `timeout` is what turns that from a hung
/// suite into a failing test.
#[tokio::test]
async fn a_rebind_of_a_discovered_conversation_awakens_it_into_the_mode_asked_for() {
    let adapter = FakeAdapter::new(adapter_options());
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "found-1",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );
    assert_eq!(manager.state_of("found-1"), SessionState::Dead);

    let caller = ctx("conn", Some(("u", "U")), &out);
    let rebound = manager.handle(
        ClientCommand::SessionRebind(SessionRebind {
            r#type: SessionRebind::TYPE.to_string(),
            session_id: "found-1".to_string(),
            to: RebindTarget {
                mode: Some(SessionMode::Sdk),
                ..target()
            },
            accept_tier: RebindTier::T1,
            interrupt: false,
        }),
        &caller,
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), rebound)
        .await
        .expect("the rebind returns rather than waiting on its own gate");

    assert_eq!(manager.state_of("found-1"), SessionState::Alive);
    // Resumed in place at the same id — never a fork, never a second roster entry.
    assert_eq!(adapter.starts().len(), 1);
    assert_eq!(
        adapter.starts()[0].args.get("resume"),
        Some(&json!("found-1"))
    );
    assert_eq!(manager.list_session_summaries().len(), 1);
    manager.stop_all().await;
}

/// A resting mirror cannot select a model; its next message may still awaken the original.
#[tokio::test]
async fn a_resting_claude_mirror_refuses_model_changes_before_awakening() {
    mirrored_model_changes_are_refused(Vendor::Claude, true).await;
}

#[tokio::test]
async fn a_resting_codex_mirror_refuses_model_changes_before_awakening() {
    mirrored_model_changes_are_refused(Vendor::Codex, false).await;
}

async fn mirrored_model_changes_are_refused(vendor: Vendor, can_set_model: bool) {
    let model = if vendor == Vendor::Codex {
        "gpt-5-mini"
    } else {
        "opus"
    };
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        vendor: Some(vendor),
        can_set_model,
        ..adapter_options()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "found-2",
        "m",
        vendor,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );
    assert_eq!(manager.state_of("found-2"), SessionState::Dead);

    let caller = ctx("conn", Some(("u", "U")), &out);
    manager
        .handle(
            ClientCommand::SessionSetModel(SessionSetModel {
                r#type: SessionSetModel::TYPE.to_string(),
                session_id: "found-2".to_string(),
                model: model.to_string(),
            }),
            &caller,
        )
        .await;

    assert_eq!(
        manager.state_of("found-2"),
        SessionState::Dead,
        "choosing a model started a vendor process; a dropdown must not do that"
    );
    assert_eq!(
        adapter.starts().len(),
        0,
        "nothing should have been launched by the pick"
    );
    assert_eq!(
        manager.list_session_summaries()[0].model.as_deref(),
        None,
        "a mirrored conversation keeps its original model"
    );

    assert!(out
        .error_text()
        .contains("mirrored sessions cannot change model"));
    // Sending may still awaken the conversation with its original binding.
    manager
        .handle(
            ClientCommand::SessionInput(cadre_protocol::generated::SessionInput {
                r#type: cadre_protocol::generated::SessionInput::TYPE.to_string(),
                session_id: "found-2".to_string(),
                user_id: "u".to_string(),
                text: "carry on".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &caller,
        )
        .await;

    assert_eq!(manager.state_of("found-2"), SessionState::Alive);
    assert_eq!(adapter.starts().len(), 1);
    assert_eq!(
        adapter.starts()[0].model.as_deref(),
        None,
        "the refused selection does not reach the awakened agent"
    );
    assert_eq!(
        manager.binding_of("found-2").and_then(|b| b.model),
        None,
        "the original binding is preserved"
    );
    manager.stop_all().await;
}

/// #149 C6, the rest of the target — because a fix that only carried `model` would still drop four
/// fields, and a test that only asserts `model` cannot tell the two apart.
///
/// One rebind into the terminal view carrying everything a `RebindTarget` can say, asserted on the
/// `SpawnOptions` the adapter was actually handed and on the binding the roster then reports.
/// `endpoint` is checked as the *env var the vendor reads*, which is the only form in which it
/// reaches the process, and `cols`/`rows` are checked because a terminal asked for at a size and
/// started at another is a redraw the user sees.
#[tokio::test]
async fn awakening_a_discovered_conversation_carries_the_whole_binding_not_only_the_mode() {
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        mode: Some(SessionMode::Pty),
        ..adapter_options()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "found-4",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );
    assert_eq!(manager.state_of("found-4"), SessionState::Dead);

    let caller = ctx("conn", Some(("u", "U")), &out);
    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "found-4".to_string(),
                to: RebindTarget {
                    permission_mode: None,
                    profile_id: None,
                    mode: Some(SessionMode::Pty),
                    model: None,
                    endpoint: Some("https://proxy.test".to_string()),
                    mcp_servers: Some(BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))])),
                    cols: Some(120),
                    rows: Some(40),
                    vendor: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &caller,
        )
        .await;

    assert_eq!(manager.state_of("found-4"), SessionState::Alive);
    let start = &adapter.starts()[0];
    assert_eq!(start.model.as_deref(), None, "mirror model is unchanged");
    assert_eq!(
        start.env,
        BTreeMap::from([(
            "ANTHROPIC_BASE_URL".to_string(),
            "https://proxy.test".to_string()
        )]),
        "endpoint, materialised into the variable the vendor reads"
    );
    assert_eq!(
        start.mcp_servers,
        BTreeMap::from([("fs".to_string(), stdio("mcp-fs", "/a"))]),
        "mcpServers"
    );
    assert_eq!(
        (start.cols, start.rows),
        (Some(120), Some(40)),
        "the size asked for"
    );
    assert_eq!(
        manager.binding_of("found-4"),
        Some(BindingSpec {
            permission_mode: None,
            vendor: Vendor::Claude,
            mode: SessionMode::Pty,
            model: None,
            profile_id: None,
            endpoint: Some("https://proxy.test".to_string()),
            mcp: Some(vec!["fs".to_string()]),
            cols: Some(120),
            rows: Some(40),
        }),
        "and the recorded binding describes the process that is running"
    );
    assert_eq!(out.errors(), Vec::<String>::new());
    manager.stop_all().await;
}

/// The one field an awakening cannot honour is refused, not dropped (#149 C6).
///
/// A discovered conversation's vendor is decided by the transcript on disk, so there is no honest
/// way to wake a Claude transcript as Codex — and the *bound* path already refuses a vendor change
/// as tier T3. Answering "done" and starting Claude anyway is the same defect as the wrong model,
/// one field over.
#[tokio::test]
async fn refuses_to_awaken_a_discovered_conversation_under_a_different_vendor() {
    let adapter = FakeAdapter::new(adapter_options());
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "found-3",
        "m",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );

    let caller = ctx("conn", Some(("u", "U")), &out);
    manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "found-3".to_string(),
                to: RebindTarget {
                    vendor: Some(Vendor::Codex),
                    ..target()
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &caller,
        )
        .await;

    assert_eq!(
        manager.state_of("found-3"),
        SessionState::Dead,
        "nothing was started"
    );
    assert_eq!(adapter.starts().len(), 0);
    assert!(
        out.errors()
            .iter()
            .any(|m| m.contains("its vendor is fixed by the transcript")),
        "the caller has to be told, not answered with a success: {:?}",
        out.errors()
    );
    manager.stop_all().await;
}

// ------------------------------------------------------ manager.binding.test.ts

#[tokio::test]
async fn lists_a_managed_session_only_for_its_owning_binding() {
    let adapter = FakeAdapter::new(adapter_options());
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let owner = ReplyContext {
        connection_id: "relay-b1".to_string(),
        identity: None,
        binding_id: Some("b1".to_string()),
        local: false,
        reply: Arc::new(|_| {}),
    };
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_string()),
                args: args_with(|_| {}),
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &owner,
        )
        .await;

    assert_eq!(
        manager
            .list_session_summaries_for("b1")
            .into_iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>(),
        vec!["s-1".to_string()]
    );
    assert_eq!(manager.list_session_summaries_for("b2"), Vec::new());
    // The O(1) form the relay forwarder asks per event must agree with the list, row for row.
    assert!(manager.session_is_listed_for("b1", "s-1"));
    assert!(!manager.session_is_listed_for("b2", "s-1"));
    assert!(!manager.session_is_listed_for("b1", "nobody"));
    manager.stop("s-1").await;
}

#[tokio::test]
async fn a_binding_cannot_attach_to_another_bindings_session() {
    let adapter = FakeAdapter::new(adapter_options());
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| T.to_string());
    let manager = SessionManager::new(deps);
    let owner = ReplyContext {
        connection_id: "relay-b1".to_string(),
        identity: None,
        binding_id: Some("b1".to_string()),
        local: false,
        reply: Arc::new(|_| {}),
    };
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_string()),
                args: args_with(|_| {}),
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &owner,
        )
        .await;

    let replies = Sink::new();
    let attacker = ReplyContext {
        connection_id: "relay-b2".to_string(),
        identity: None,
        binding_id: Some("b2".to_string()),
        local: false,
        reply: Arc::new({
            let replies = replies.clone();
            move |event| replies.push(event)
        }),
    };
    manager
        .handle(
            ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &attacker,
        )
        .await;

    assert!(replies.error_text().contains("unknown session s-1"));
    assert!(!manager.session_is_listed_for("b2", "s-1"));
    manager.stop("s-1").await;
}

#[tokio::test]
async fn lists_an_adopted_mirror_only_for_its_owning_binding() {
    let manager = SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "mirror-1",
        "local",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        Some("b2".to_string()),
    );

    assert_eq!(manager.list_session_summaries_for("b1"), Vec::new());
    assert_eq!(
        manager
            .list_session_summaries_for("b2")
            .into_iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>(),
        vec!["mirror-1".to_string()]
    );
    assert!(!manager.session_is_listed_for("b1", "mirror-1"));
    assert!(manager.session_is_listed_for("b2", "mirror-1"));
    manager.stop_all().await;
}

#[tokio::test]
async fn keeps_untagged_sessions_in_the_full_list_but_out_of_binding_lists() {
    let manager = SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
    let queue = cadre_daemon::testing::EventQueue::new();
    manager.adopt(
        "local-1",
        "local",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        None,
        None,
    );

    assert_eq!(
        manager
            .list_session_summaries()
            .into_iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>(),
        vec!["local-1".to_string()]
    );
    assert_eq!(manager.list_session_summaries_for("b1"), Vec::new());
    assert_eq!(manager.list_session_summaries_for("b2"), Vec::new());
    manager.stop_all().await;
}

/// Not in the TypeScript suite, and the reason it is here is a hang that was *measured*: `stop` (and
/// a T1) wait for the event pump to record the session's end, and a waiter that arrived after the
/// pump had already finished used to park forever on a `Notify` that would never fire again.
#[tokio::test]
async fn stopping_a_session_whose_agent_already_exited_returns() {
    let h = spawn_with(
        FakeAdapterOptions {
            keep_open: false,
            ..adapter_options()
        },
        args_with(|_| {}),
    )
    .await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    // Without a pump gate that is registered when the pump starts and closed when it ends, this
    // never returns and the test times out rather than failing.
    tokio::time::timeout(std::time::Duration::from_secs(5), h.manager.stop("s-1"))
        .await
        .expect("stop returns for an agent that has already exited");
    assert_eq!(h.manager.list_session_summaries(), Vec::new());
}

/// The seq stream is what the whole "one conversation, one history" property rests on; the fact that
/// nothing here is emitted while the state lock is held is what makes a re-entrant handler safe.
/// Both are asserted elsewhere; this pins the third property a rebind needs — no session event is
/// ever delivered with a `binding_changed` seq that a later event reuses.
#[tokio::test]
async fn a_second_rebind_continues_the_seq_stream_of_the_first() {
    let h = spawn_default().await;
    h.manager.handle(to_proxy(), &h.ctx).await;
    h.manager
        .handle(
            rebind(
                RebindTarget {
                    endpoint: Some("https://other.test".to_string()),
                    ..target()
                },
                RebindTier::T1,
                false,
            ),
            &h.ctx,
        )
        .await;
    let seqs = h.stream_seqs();
    assert_eq!(seqs, (0..seqs.len() as i64).collect::<Vec<_>>(), "{seqs:?}");
    assert_eq!(
        h.session_event_kinds()
            .into_iter()
            .filter(|k| *k == EventKind::BindingChanged)
            .count(),
        2
    );
    h.manager.stop_all().await;
}
