//! `MultiMachineTransport`: routing, attribution, the dial-failure window, and the close rule.
//!
//! # Every test here was watched failing first
//!
//! The mutation each test was run against, and the failure it produced. Recorded because this
//! repository has found six false-greens in a day — and because two attempted mutations here
//! *passed*, which is how the two tests below them came to exist at all.
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `a_command_is_routed_to_the_machine_it_names` | `SessionSpawn` falls into the broadcast arm | red |
//! | `a_session_event_teaches_the_pool_where_the_session_lives` | `forward` stops recording `sessionId` → machine | red |
//! | `local_only_commands_are_dropped_rather_than_broadcast` | the `shell.*` arm broadcasts instead of dropping | red |
//! | `an_inbound_binary_frame_is_stamped_with_the_pool_s_own_machine_id` | `forward_binary` trusts the header | red |
//! | `a_failed_dial_is_recorded_and_the_machine_is_not_redialled_inside_its_window` | the `retry_after` guard removed | red |
//! | `removing_a_machine_clears_its_dial_failure` | `remove_machine` keeps the window | red |
//! | `the_last_member_out_closes_the_pool` | `announce_close_if_empty` not called from `on_member_closed` | red |
//! | `an_empty_pool_that_never_had_a_member_is_not_closed` | `ever_had_member` set on every dial, as the TypeScript does | red |
//! | `a_pool_that_refills_and_empties_again_reports_the_second_outage` | `ever_had_member` never armed | red |
//! | `closing_the_pool_clears_and_announces_its_failures` | `close` forgets the failures instead of announcing them | red |
//! | `a_factory_panic_leaves_the_machine_available_for_retry` | reservation survives factory unwind | red |
//!
//! **A false green found and answered.** The first version of
//! `an_empty_pool_that_never_had_a_member_is_not_closed` asserted only that `connect()` announces
//! nothing, and it survived deleting the `ever_had_member` guard entirely — because nothing on that
//! path reaches the guard. Rewriting it around the *retry* case both made it sensitive and exposed a
//! real defect in `multi-machine.ts`; see the divergence comment in `add_machine`.

mod common;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use kax_forwarder::multi_machine::{
    MachineDialChange, MultiMachineTransport, MultiMachineTransportOptions,
};
use kax_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, SessionList, SessionListResult, SessionSpawn,
    ShellOpen,
};
use kax_transport::host::{BinaryFrameMessage, EventHandler, Subscription};
use kax_transport::session_transport::{
    BinaryHandler, BoxFuture, CloseHandler, SessionTransport, TransportCloseInfo,
};
use kax_transport::ClientError;

// ---------------------------------------------------------------------------------------------
// A pooled member that records rather than connects.
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct FakeInner {
    sent: Vec<ClientCommand>,
    binaries: Vec<(BinaryFrameHeader, Vec<u8>)>,
    events: Vec<(u64, EventHandler)>,
    binary_handlers: Vec<(u64, BinaryHandler)>,
    close_handlers: Vec<(u64, CloseHandler)>,
    next_id: u64,
    closed: bool,
}

struct FakeTransport {
    machine_id: String,
    refuses: bool,
    /// `false` makes this member report no inbound binary path, which is what a mixed pool needs.
    delivers_binary: bool,
    inner: Mutex<FakeInner>,
}

impl std::fmt::Debug for FakeTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeTransport")
            .field("machine_id", &self.machine_id)
            .finish_non_exhaustive()
    }
}

impl FakeTransport {
    fn new(machine_id: &str) -> Arc<Self> {
        Arc::new(Self {
            machine_id: machine_id.to_owned(),
            refuses: false,
            delivers_binary: true,
            inner: Mutex::new(FakeInner::default()),
        })
    }

    fn refusing(machine_id: &str) -> Arc<Self> {
        Arc::new(Self {
            machine_id: machine_id.to_owned(),
            refuses: true,
            delivers_binary: true,
            inner: Mutex::new(FakeInner::default()),
        })
    }

    fn sent(&self) -> Vec<ClientCommand> {
        self.inner.lock().expect("fake mutex").sent.clone()
    }

    fn emit(&self, event: &DaemonEvent) {
        let handlers: Vec<EventHandler> = self
            .inner
            .lock()
            .expect("fake mutex")
            .events
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(event);
        }
    }

    fn emit_binary(&self, frame: &BinaryFrameMessage) {
        let handlers: Vec<BinaryHandler> = self
            .inner
            .lock()
            .expect("fake mutex")
            .binary_handlers
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(frame);
        }
    }

    fn die(&self, reason: &str) {
        let handlers: Vec<CloseHandler> = self
            .inner
            .lock()
            .expect("fake mutex")
            .close_handlers
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        let info = TransportCloseInfo {
            code: None,
            reason: Some(reason.to_owned()),
        };
        for handler in handlers {
            handler(&info);
        }
    }
}

impl SessionTransport for FakeTransport {
    fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
        Box::pin(async move {
            if self.refuses {
                Err(ClientError::Timeout {
                    url: self.machine_id.clone(),
                    timeout_ms: 1,
                })
            } else {
                Ok(())
            }
        })
    }

    fn send(&self, command: &ClientCommand) {
        self.inner
            .lock()
            .expect("fake mutex")
            .sent
            .push(command.clone());
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        let mut inner = self.inner.lock().expect("fake mutex");
        inner.next_id += 1;
        let id = inner.next_id;
        inner.events.push((id, handler));
        Subscription::noop()
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.inner.lock().expect("fake mutex").closed = true;
        })
    }

    fn on_close(&self, handler: CloseHandler) -> Subscription {
        let mut inner = self.inner.lock().expect("fake mutex");
        inner.next_id += 1;
        let id = inner.next_id;
        inner.close_handlers.push((id, handler));
        Subscription::noop()
    }

    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        self.inner
            .lock()
            .expect("fake mutex")
            .binaries
            .push((header.clone(), payload.to_vec()));
        true
    }

    fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
        if !self.delivers_binary {
            return None;
        }
        let mut inner = self.inner.lock().expect("fake mutex");
        inner.next_id += 1;
        let id = inner.next_id;
        inner.binary_handlers.push((id, handler));
        Some(Subscription::noop())
    }
}

/// A pool over a fixed set of prebuilt members.
fn pool_over(members: Vec<Arc<FakeTransport>>) -> Arc<MultiMachineTransport> {
    let by_id: Vec<(String, Arc<FakeTransport>)> = members
        .into_iter()
        .map(|member| (member.machine_id.clone(), member))
        .collect();
    MultiMachineTransport::new(MultiMachineTransportOptions::new(
        move |machine_id: &str| {
            by_id
                .iter()
                .find(|(id, _)| id == machine_id)
                .map(|(_, member)| Arc::clone(member) as Arc<dyn SessionTransport>)
                .unwrap_or_else(|| panic!("the test asked for an unknown machine {machine_id}"))
        },
    ))
}

fn spawn_on(machine_id: &str) -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        args: kax_protocol::generated::SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some("/w".to_owned()),
        machine_id: machine_id.to_owned(),
        request_id: None,
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: kax_protocol::generated::Vendor::Claude,
    })
}

fn list_result_for(session_id: &str) -> DaemonEvent {
    DaemonEvent::SessionListResult(SessionListResult {
        r#type: SessionListResult::TYPE.to_owned(),
        sessions: vec![common::summary(session_id)],
    })
}

/// A `BinaryFrame` built through the codec, because its payload is a `Bytes` this crate does not
/// depend on directly.
fn binary_frame(header: BinaryFrameHeader, payload: &[u8]) -> BinaryFrameMessage {
    kax_transport::from_binary_envelope(kax_transport::to_binary_envelope(header, payload))
        .expect("a frame this test built decodes")
}

// ---------------------------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------------------------

/// A newer list from a different host can overwrite the route learned by session id.
/// An approval or question answer must still go only to the host that asked.
#[tokio::test]
async fn prompt_replies_are_pinned_even_when_another_machine_claims_the_session() {
    use kax_protocol::generated::{
        PermissionDecision, PermissionDecisionDecision, PermissionDecisionScope, QuestionAnswer,
        QuestionAnswerOutcome,
    };
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    a.emit(&list_result_for("chat"));
    b.emit(&list_result_for("chat"));
    let before_a = a.sent().len();
    let before_b = b.sent().len();
    let decision = PermissionDecision {
        decision: PermissionDecisionDecision::Allow,
        request_id: "approval".into(),
        scope: PermissionDecisionScope::Once,
        session_id: "chat".into(),
        r#type: PermissionDecision::TYPE.into(),
        user_id: "me".into(),
    };
    let answer = QuestionAnswer {
        answers: vec![],
        notes: Some("test".into()),
        outcome: QuestionAnswerOutcome::Answered,
        request_id: "question".into(),
        session_id: "chat".into(),
        r#type: QuestionAnswer::TYPE.into(),
        user_id: "me".into(),
    };
    assert!(pool.decide_permission_on("m-a", decision.clone()));
    assert!(pool.answer_question_on("m-a", answer.clone()));
    let input: kax_protocol::generated::SessionInput = serde_json::from_value(serde_json::json!({
        "type":"session.input","sessionId":"chat","userId":"me","text":"recovered","clientMsgId":"i"
    }))
    .unwrap();
    assert!(pool.send_input_on("m-a", input.clone()));
    let done = kax_protocol::generated::SessionSetDone {
        done: true,
        request_id: Some("file".into()),
        session_id: "chat".into(),
        r#type: "session.setDone".into(),
    };
    let rename = kax_protocol::generated::SessionRename {
        name: "New name".into(),
        request_id: Some("rename".into()),
        session_id: "chat".into(),
        r#type: "session.rename".into(),
    };
    assert!(pool.set_done_on("m-a", done.clone()));
    assert!(pool.rename_session_on("m-a", rename.clone()));
    let acquire = ClientCommand::TurnAcquire(kax_protocol::generated::TurnAcquire {
        session_id: "chat".into(),
        r#type: "turn.acquire".into(),
    });
    assert!(pool.keyboard_on("m-a", &acquire));
    assert!(!pool.keyboard_on("missing", &acquire));
    assert!(!pool.keyboard_on("m-a", &ClientCommand::SessionRename(rename.clone())));
    let release = ClientCommand::TurnRelease(kax_protocol::generated::TurnRelease {
        session_id: "chat".into(),
        r#type: "turn.release".into(),
    });
    let takeover = |force, kill| {
        ClientCommand::SessionTakeover(kax_protocol::generated::SessionTakeover {
            session_id: "chat".into(),
            client_msg_id: "confirm".into(),
            user_id: "me".into(),
            r#type: "session.takeover".into(),
            force,
            kill,
        })
    };
    assert!(pool.keyboard_on("m-a", &release));
    assert!(pool.keyboard_on("m-a", &takeover(true, false)));
    assert!(!pool.keyboard_on("m-a", &takeover(true, true)));
    assert!(!pool.keyboard_on("m-a", &takeover(false, false)));
    let keys = ClientCommand::PtyInput(kax_protocol::generated::PtyInput {
        data_b64: "eA==".into(),
        session_id: "chat".into(),
        r#type: "pty.input".into(),
    });
    assert!(pool.agent_terminal_on("m-a", &keys));
    assert!(!pool.agent_terminal_on("missing", &keys));
    assert!(!pool.agent_terminal_on("m-a", &takeover(true, false)));
    assert!(!pool.set_done_on("missing", done.clone()));
    assert!(!pool.rename_session_on("missing", rename.clone()));
    assert!(!pool.send_input_on("missing", input.clone()));
    assert!(!pool.decide_permission_on("missing", decision.clone()));
    assert!(!pool.answer_question_on("missing", answer.clone()));
    assert_eq!(b.sent().len(), before_b);
    assert_eq!(
        a.sent()[before_a..],
        [
            ClientCommand::PermissionDecision(decision),
            ClientCommand::QuestionAnswer(answer),
            ClientCommand::SessionInput(input),
            ClientCommand::SessionSetDone(done),
            ClientCommand::SessionRename(rename),
            acquire,
            release,
            takeover(true, false),
            keys,
        ]
    );
}

#[tokio::test]
async fn worktree_actions_are_pinned_even_for_identical_worktree_ids() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    let before_a = a.sent().len();
    let before_b = b.sent().len();
    for kind in ["worktree.merge", "worktree.remove", "worktree.openReview"] {
        let command: ClientCommand = serde_json::from_value(serde_json::json!({
            "type": kind, "worktreeId":"shared"
        }))
        .unwrap();
        assert!(pool.worktree_on("m-b", &command));
        assert!(!pool.worktree_on("offline", &command));
    }
    let list: ClientCommand = serde_json::from_value(serde_json::json!({
        "type":"worktree.list", "projectId":"project"
    }))
    .unwrap();
    assert!(pool.worktree_on("m-b", &list));
    let unrelated: ClientCommand = serde_json::from_value(serde_json::json!({
        "type":"project.remove", "projectId":"project"
    }))
    .unwrap();
    assert!(!pool.worktree_on("m-b", &unrelated));
    assert_eq!(a.sent().len(), before_a);
    assert_eq!(b.sent().len(), before_b + 4);
}

#[tokio::test]
async fn removing_a_registration_reaches_only_the_selected_machine() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    let before_a = a.sent().len();
    let before_b = b.sent().len();

    assert!(pool.remove_project_on("m-b", "project-1"));
    assert!(pool.reconnect_project_on("m-b", "project-1"));
    assert!(!pool.reconnect_project_on("missing", "project-1"));
    assert!(!pool.remove_project_on("missing", "project-1"));
    assert_eq!(a.sent().len(), before_a);
    assert_eq!(b.sent().len(), before_b + 2);
    assert!(matches!(
        b.sent().last(),
        Some(ClientCommand::ProjectReconnectCmd(cmd)) if cmd.project_id == "project-1"
    ));
    assert!(matches!(
        b.sent().get(before_b),
        Some(ClientCommand::ProjectRemoveCmd(cmd)) if cmd.project_id == "project-1"
    ));
}

/// The two-member pool is the point: with one member, "routed" and "broadcast" are the same
/// observation, which is how a routing bug survives a test suite.
#[tokio::test]
async fn a_command_is_routed_to_the_machine_it_names() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;

    let before_a = a.sent().len();
    let before_b = b.sent().len();
    pool.send(&spawn_on("m-b"));

    assert_eq!(
        a.sent().len(),
        before_a,
        "the unnamed machine received nothing"
    );
    assert_eq!(b.sent().len(), before_b + 1);

    // ...and a hello and a list really are for everybody: the pool has one identity, and it needs
    // every member's inventory before it can route anything by session id.
    let hello_and_list = a.sent()[..before_a].to_vec();
    assert!(hello_and_list
        .iter()
        .any(|command| matches!(command, ClientCommand::SessionList(_))));
    pool.send(&ClientCommand::SessionList(SessionList {
        r#type: SessionList::TYPE.to_owned(),
    }));
    assert_eq!(a.sent().len(), before_a + 1);
    assert_eq!(b.sent().len(), before_b + 2);
}

/// A session-scoped command follows whichever member announced that session.
#[tokio::test]
async fn a_session_scoped_command_follows_the_machine_that_announced_the_session() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    b.emit(&list_result_for("s-1"));

    let before_a = a.sent().len();
    let before_b = b.sent().len();
    pool.send(&ClientCommand::SessionAttach(
        kax_protocol::generated::SessionAttach {
            from_seq: 0,
            session_id: "s-1".to_owned(),
            r#type: kax_protocol::generated::SessionAttach::TYPE.to_owned(),
        },
    ));
    assert_eq!(a.sent().len(), before_a);
    assert_eq!(b.sent().len(), before_b + 1);

    // An unknown session has no route, and is dropped rather than broadcast: a `session.input`
    // fanned out would be typed into every session that happened to share the id.
    pool.send(&ClientCommand::SessionAttach(
        kax_protocol::generated::SessionAttach {
            from_seq: 0,
            session_id: "s-unknown".to_owned(),
            r#type: kax_protocol::generated::SessionAttach::TYPE.to_owned(),
        },
    ));
    assert_eq!(a.sent().len(), before_a);
    assert_eq!(b.sent().len(), before_b + 1);
}

/// A per-session event also teaches the pool where that session lives.
#[tokio::test]
async fn a_session_event_teaches_the_pool_where_the_session_lives() {
    let a = FakeTransport::new("m-a");
    let pool = pool_over(vec![Arc::clone(&a)]);
    pool.add_machine("m-a").await;
    // Any event carrying a top-level `sessionId` teaches the pool; `presence` is the cheapest.
    a.emit(&DaemonEvent::Presence(kax_protocol::generated::Presence {
        session_id: "s-evt".to_owned(),
        r#type: kax_protocol::generated::Presence::TYPE.to_owned(),
        viewers: Vec::new(),
    }));

    let before = a.sent().len();
    pool.send(&ClientCommand::SessionDetach(
        kax_protocol::generated::SessionDetach {
            session_id: "s-evt".to_owned(),
            r#type: kax_protocol::generated::SessionDetach::TYPE.to_owned(),
        },
    ));
    assert_eq!(a.sent().len(), before + 1);
}

/// `on_machine_event` names the machine the event **arrived from**, not the one its payload claims.
///
/// **Issue #177's second half.** `SessionSummary.machineId` is whatever the client that started the
/// session put in its `session.spawn`, and `kax spawn` sends the literal `"cli"` — so `kax ps`,
/// which grouped its roster on that field, filed every CLI-started session under a machine the relay
/// has never heard of and printed `(no sessions)` for the machine that was running one. The fixture
/// summary here says `m-local` while the pool heard it from `m-a`, which is the same disagreement in
/// miniature: a handler that read the payload would see `m-local` and this assertion would fail.
///
/// Attribution is delivered *with* the event rather than looked up afterwards, so there is no
/// "unknown machine" branch left to fall back to the payload — which is how the empty roster would
/// come back.
#[tokio::test]
async fn an_attributed_event_names_the_machine_it_arrived_from_not_the_one_it_claims() {
    let a = FakeTransport::new("m-a");
    let pool = pool_over(vec![Arc::clone(&a)]);
    pool.add_machine("m-a").await;

    let heard: Arc<std::sync::Mutex<Vec<(String, String)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&heard);
    let subscription = pool.on_machine_event(move |machine_id: &str, event: &DaemonEvent| {
        if let DaemonEvent::SessionListResult(result) = event {
            for summary in &result.sessions {
                sink.lock()
                    .expect("heard")
                    .push((machine_id.to_owned(), summary.machine_id.clone()));
            }
        }
    });

    a.emit(&list_result_for("s-1"));
    assert_eq!(
        heard.lock().expect("heard").clone(),
        vec![("m-a".to_owned(), "m-local".to_owned())],
        "the handler must be handed the pool's machine, while the payload keeps its own claim"
    );

    // And it unsubscribes, so a caller's roster does not keep filling after `ps` has printed.
    drop(subscription);
    a.emit(&list_result_for("s-2"));
    assert_eq!(heard.lock().expect("heard").len(), 1);
}

/// Local-only and daemon-control commands are dropped, not fanned out.
///
/// A plain shell terminal requires a server-verified *local* transport, so a `shell.open` over the
/// pool would spend a round trip per member to be refused by each of them; `daemon.shutdown` fanned
/// out would stop every remote daemon the user can see.
#[tokio::test]
async fn local_only_commands_are_dropped_rather_than_broadcast() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    let before_a = a.sent().len();
    let before_b = b.sent().len();

    pool.send(&ClientCommand::ShellOpen(ShellOpen {
        cols: None,
        cwd: None,
        project_id: None,
        request_id: None,
        rows: None,
        r#type: ShellOpen::TYPE.to_owned(),
    }));
    pool.send(&ClientCommand::DaemonShutdownCmd(
        kax_protocol::generated::DaemonShutdownCmd {
            r#type: kax_protocol::generated::DaemonShutdownCmd::TYPE.to_owned(),
        },
    ));

    assert_eq!(a.sent().len(), before_a);
    assert_eq!(b.sent().len(), before_b);
}

/// An inbound binary frame is stamped with the machine the subscription belongs to, overriding
/// whatever the header claimed.
///
/// Attribution is something the pool knows and the sender does not get a vote in: the relay
/// authenticates the *frame*, not this header field, so trusting it would let one machine label its
/// bytes as another's — and the caller reading one pooled `on_binary` subscription has nothing else
/// to go on.
#[tokio::test]
async fn an_inbound_binary_frame_is_stamped_with_the_pool_s_own_machine_id() {
    let a = FakeTransport::new("m-a");
    let pool = pool_over(vec![Arc::clone(&a)]);
    pool.add_machine("m-a").await;

    let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    let _subscription = pool.on_binary(Arc::new(move |frame: &BinaryFrameMessage| {
        sink.lock()
            .expect("seen mutex")
            .push(frame.header.machine_id.clone());
    }));

    a.emit_binary(&binary_frame(
        BinaryFrameHeader {
            cols: None,
            content_type: None,
            error: None,
            r#final: Some(true),
            machine_id: Some("m-somebody-else".to_owned()),
            request_id: "r".to_owned(),
            rows: None,
            seq: None,
            session_id: None,
            truncated: None,
            r#type: "fs.readFile.chunk".to_owned(),
        },
        b"x",
    ));

    assert_eq!(
        *seen.lock().expect("seen mutex"),
        vec![Some("m-a".to_owned())]
    );
}

/// An outbound bulk payload routes on the same rule the `binary.frame` text command does.
#[tokio::test]
async fn a_bulk_payload_routes_on_its_header() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;
    b.emit(&list_result_for("s-1"));

    let header = |machine: Option<&str>, session: Option<&str>| BinaryFrameHeader {
        cols: None,
        content_type: None,
        error: None,
        r#final: Some(true),
        machine_id: machine.map(str::to_owned),
        request_id: "r".to_owned(),
        rows: None,
        seq: None,
        session_id: session.map(str::to_owned),
        truncated: None,
        r#type: "fs.writeFile.chunk".to_owned(),
    };
    assert!(pool.send_binary(&header(Some("m-a"), None), b"x"));
    assert!(pool.send_binary(&header(None, Some("s-1")), b"y"));
    // Neither a machine nor a known session: no route, and `false` tells the caller to fall back.
    assert!(!pool.send_binary(&header(None, Some("s-unknown")), b"z"));
    assert!(!pool.send_binary(&header(None, None), b"z"));

    assert_eq!(a.inner.lock().expect("fake mutex").binaries.len(), 1);
    assert_eq!(b.inner.lock().expect("fake mutex").binaries.len(), 1);
}

/// The pool reports it can receive bulk payloads only when it has members and *all* of them can.
#[tokio::test]
async fn binary_capability_is_reported_conservatively() {
    let a = FakeTransport::new("m-a");
    let mixed = Arc::new(FakeTransport {
        machine_id: "m-b".to_owned(),
        refuses: false,
        delivers_binary: false,
        inner: Mutex::new(FakeInner::default()),
    });
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&mixed)]);

    // Empty: nothing can arrive, and answering `true` would hang a read that waits for content.
    assert_eq!(pool.can_receive_binary(), Some(false));
    pool.add_machine("m-a").await;
    assert_eq!(pool.can_receive_binary(), Some(true));
    pool.add_machine("m-b").await;
    assert_eq!(
        pool.can_receive_binary(),
        Some(false),
        "a mixed pool answers false"
    );
}

// ---------------------------------------------------------------------------------------------
// Dial failures
// ---------------------------------------------------------------------------------------------

/// A refused dial is recorded rather than raised, and the machine is not re-dialled inside its
/// window.
///
/// The reconciler runs on *every* store update, which includes every transcript line. Without the
/// window, one unreachable machine costs a fresh challenge/verify/socket attempt per line an agent
/// prints.
#[tokio::test]
async fn a_failed_dial_is_recorded_and_the_machine_is_not_redialled_inside_its_window() {
    let refusing = FakeTransport::refusing("m-down");
    let dialled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&dialled);
    let member = Arc::clone(&refusing);
    let now = Arc::new(Mutex::new(1_000u64));
    let clock = Arc::clone(&now);

    let mut options = MultiMachineTransportOptions::new(move |_machine_id: &str| {
        counter.fetch_add(1, Ordering::SeqCst);
        Arc::clone(&member) as Arc<dyn SessionTransport>
    });
    options.dial_backoff = Some((1_000, 30_000));
    options.now = Some(Arc::new(move || *clock.lock().expect("clock mutex")));
    let pool = MultiMachineTransport::new(options);

    let changes: Arc<Mutex<Vec<MachineDialChange>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&changes);
    let _subscription = pool.on_machine_dial_change(move |change| {
        sink.lock().expect("changes mutex").push(change.clone());
    });

    pool.add_machine("m-down").await;
    assert_eq!(dialled.load(Ordering::SeqCst), 1);
    let failure = pool
        .machine_dial_failure("m-down")
        .expect("a recorded failure");
    assert_eq!(failure.attempts, 1);
    assert_eq!(failure.retry_after, 2_000);
    assert!(
        pool.connected_machines().is_empty(),
        "a refused member is not in the pool"
    );
    assert_eq!(changes.lock().expect("changes mutex").len(), 1);

    // Inside the window: not dialled at all.
    *now.lock().expect("clock mutex") = 1_500;
    pool.add_machine("m-down").await;
    assert_eq!(
        dialled.load(Ordering::SeqCst),
        1,
        "no dial inside the backoff window"
    );
    assert_eq!(
        pool.machine_dial_failure("m-down")
            .expect("still failing")
            .attempts,
        1
    );

    // Past it: dialled again, and the window widens because the failures are consecutive.
    *now.lock().expect("clock mutex") = 2_000;
    pool.add_machine("m-down").await;
    assert_eq!(dialled.load(Ordering::SeqCst), 2);
    let widened = pool.machine_dial_failure("m-down").expect("still failing");
    assert_eq!(widened.attempts, 2);
    assert_eq!(widened.retry_after, 2_000 + 2_000);
}

/// Removing a machine clears what was held against it, so a machine that comes back is not made to
/// wait out a window it did not earn.
#[tokio::test]
async fn removing_a_machine_clears_its_dial_failure() {
    let refusing = FakeTransport::refusing("m-down");
    let member = Arc::clone(&refusing);
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions::new(
        move |_machine_id: &str| Arc::clone(&member) as Arc<dyn SessionTransport>,
    ));
    pool.add_machine("m-down").await;
    assert!(pool.machine_dial_failure("m-down").is_some());

    pool.remove_machine("m-down");
    assert!(pool.machine_dial_failure("m-down").is_none());
}

// ---------------------------------------------------------------------------------------------
// The close rule
// ---------------------------------------------------------------------------------------------

/// A member that dies leaves the pool, and the last one out reports the pool closed.
///
/// Not reported per machine: `SessionTransport` has one connection state and the engine has one
/// status, so a pool still reaching three of four machines is connected. What the engine must not be
/// told is that a pool reaching nothing is fine.
#[tokio::test]
async fn the_last_member_out_closes_the_pool() {
    let a = FakeTransport::new("m-a");
    let b = FakeTransport::new("m-b");
    let pool = pool_over(vec![Arc::clone(&a), Arc::clone(&b)]);
    let closed: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&closed);
    let _subscription = pool.on_close(Arc::new(move |info: &TransportCloseInfo| {
        sink.lock()
            .expect("closed mutex")
            .push(info.reason.clone().unwrap_or_default());
    }));

    pool.add_machine("m-a").await;
    pool.add_machine("m-b").await;

    a.die("daemon restarted");
    assert_eq!(pool.connected_machines(), vec!["m-b".to_owned()]);
    assert!(
        closed.lock().expect("closed mutex").is_empty(),
        "one live member is still a pool"
    );
    assert!(
        pool.machine_dial_failure("m-a").is_some(),
        "a member that died is as unreachable as one that never answered"
    );

    b.die("relay hung up");
    assert!(pool.connected_machines().is_empty());
    assert_eq!(
        closed.lock().expect("closed mutex").as_slice(),
        ["relay hung up".to_owned()]
    );
}

/// A pool that never had a member is *waiting*, not closed — and an emptying pool says so **once**
/// per outage, not once per failed dial.
///
/// Two claims, and the second is the one the `ever_had_member` flag actually carries. `connect()`
/// resolves before the reconciler has anything to add, so announcing there would mark a dead
/// connection on every boot. And the reconciler retries: without the re-arm, an unreachable machine
/// would raise a fresh "the pool reaches nothing" on every retry for as long as it stayed down,
/// which is the same alert repeated rather than a state a caller can render.
#[tokio::test]
async fn an_empty_pool_that_never_had_a_member_is_not_closed() {
    let refusing = FakeTransport::refusing("m-down");
    let member = Arc::clone(&refusing);
    let now = Arc::new(Mutex::new(1_000u64));
    let clock = Arc::clone(&now);
    let mut options = MultiMachineTransportOptions::new(move |_machine_id: &str| {
        Arc::clone(&member) as Arc<dyn SessionTransport>
    });
    options.dial_backoff = Some((1_000, 30_000));
    options.now = Some(Arc::new(move || *clock.lock().expect("clock mutex")));
    let pool = MultiMachineTransport::new(options);

    let announcements = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&announcements);
    let _subscription = pool.on_close(Arc::new(move |_info: &TransportCloseInfo| {
        counter.fetch_add(1, Ordering::SeqCst);
    }));

    pool.connect().await.expect("a pool connects trivially");
    assert_eq!(
        announcements.load(Ordering::SeqCst),
        0,
        "an empty pool at boot is not a closed one"
    );

    // The only member fails: the pool is now carrying nothing, and that is news exactly once.
    pool.add_machine("m-down").await;
    assert_eq!(announcements.load(Ordering::SeqCst), 1);

    // The reconciler retries past the window. Still down, still carrying nothing — and **not** news
    // a second time.
    *now.lock().expect("clock mutex") = 10_000;
    pool.add_machine("m-down").await;
    assert_eq!(
        announcements.load(Ordering::SeqCst),
        1,
        "one outage is one announcement, however many times it is retried"
    );
}

/// A pool that refills and empties again says so twice — two outages, two answers.
#[tokio::test]
async fn a_pool_that_refills_and_empties_again_reports_the_second_outage() {
    let a = FakeTransport::new("m-a");
    let pool = pool_over(vec![Arc::clone(&a)]);
    let announcements = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&announcements);
    let _subscription = pool.on_close(Arc::new(move |_info: &TransportCloseInfo| {
        counter.fetch_add(1, Ordering::SeqCst);
    }));

    pool.add_machine("m-a").await;
    a.die("first outage");
    assert_eq!(announcements.load(Ordering::SeqCst), 1);

    // The reconciler re-adds it. `remove_machine` clears the window it earned by dying.
    pool.remove_machine("m-a");
    pool.add_machine("m-a").await;
    assert_eq!(pool.connected_machines(), vec!["m-a".to_owned()]);
    a.die("second outage");
    assert_eq!(announcements.load(Ordering::SeqCst), 2);
}

/// `close()` clears the failure records and announces the clearing, so nothing stays marked
/// unreachable after the connection it belonged to is gone.
#[tokio::test]
async fn closing_the_pool_clears_and_announces_its_failures() {
    let refusing = FakeTransport::refusing("m-down");
    let member = Arc::clone(&refusing);
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions::new(
        move |_machine_id: &str| Arc::clone(&member) as Arc<dyn SessionTransport>,
    ));
    let changes: Arc<Mutex<Vec<MachineDialChange>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&changes);
    let _subscription = pool.on_machine_dial_change(move |change| {
        sink.lock().expect("changes mutex").push(change.clone());
    });

    pool.add_machine("m-down").await;
    assert_eq!(changes.lock().expect("changes mutex").len(), 1);

    pool.close().await;
    assert!(pool.machine_dial_failure("m-down").is_none());
    let announced = changes.lock().expect("changes mutex").clone();
    assert_eq!(announced.len(), 2);
    assert!(
        announced[1].failure.is_none(),
        "the clearing is announced, not merely applied"
    );

    // A closed pool stays closed: a reconciler still holding a reference must not repopulate it.
    pool.add_machine("m-down").await;
    assert!(pool.connected_machines().is_empty());
    assert!(pool.machine_dial_failure("m-down").is_none());
}

#[tokio::test]
async fn a_factory_panic_leaves_the_machine_available_for_retry() {
    let attempts = std::sync::atomic::AtomicUsize::new(0);
    let pool = MultiMachineTransport::new(MultiMachineTransportOptions::new(
        move |machine_id: &str| {
            assert_ne!(
                attempts.fetch_add(1, Ordering::Relaxed),
                0,
                "factory failed"
            );
            FakeTransport::new(machine_id) as Arc<dyn SessionTransport>
        },
    ));
    let first = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move { pool.add_machine("m-retry").await }
    });
    assert!(first.await.unwrap_err().is_panic());

    pool.add_machine("m-retry").await;
    assert_eq!(pool.connected_machines(), ["m-retry"]);
    pool.close().await;
}
