//! `manager.pty.test.ts` — the terminal channel's half: `pty.attach`, `pty.input`, `pty.resize`,
//! `pty.activity`, and §7.2 R3's keystroke arbitration.
//!
//! The other half of that file — spawning in `pty` mode, the size a rebind is priced against, the
//! reserved-flag fences and `live_session` — is already covered by `tests/spawn_fence.rs`,
//! `tests/durability.rs` and `tests/rebind.rs`. What is here is everything that needed the byte
//! stream to exist.
//!
//! # Two harness decisions, both load-bearing
//!
//! - **Coalescing is switched off** (`coalesce_ms: 0`). The window is unit-tested against a
//!   hand-driven clock in `pty/bridge_tests.rs`, where a 199-vs-200 ms assertion is possible; these
//!   tests are about *routing and authorization*, and leaving batching on would turn every one of
//!   them into a clock exercise whose failure mode is "the assertion ran a window too early".
//! - **The idle debounce is driven by `ManualTimers::fire`**, which fires everything armed. That is
//!   safe here only because no test that fires the clock is also holding a turn lease — the lease's
//!   own 60-second timer is in the same set. Stated because it is a trap for the next test added.

mod common;

use std::sync::Arc;

use cadre_daemon::pty::CURSOR_REQUEST_TTL_MS;
use cadre_daemon::testing::{seq_ids, ManualTimers};
use cadre_daemon::{
    AdapterRegistry, ConnectionChannel, Deps, PtyChannel, PtyTuning, ReplyContext, SessionManager,
};
use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, EventKind, PtyActivity, PtyAttach, PtyDetach,
    PtyInput, PtyOutput, PtyResize, PtySnapshot, RebindTarget, RebindTier, Role, RoleGrant,
    SessionAttach, SessionInput, SessionMode, SessionRebind, SessionSpawn, SpawnArgs, TurnRelease,
    Vendor,
};
use common::archive::PtyAdapter;
use common::{ctx, quiet_ctx, spawn_args, Sink};

const T: &str = "2026-06-09T00:00:00.000Z";
const ESC: &str = "\u{1b}";

// ───────────────────────────────────────────────────────────────────── harness

/// Binary frames one connection received.
type BinaryInbox = std::sync::Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>;

struct H {
    manager: SessionManager,
    adapter: Arc<PtyAdapter>,
    timers: Arc<ManualTimers>,
    /// Everything broadcast.
    out: Sink,
    /// One inbox per connection id, so "replied to the requester only" is checkable.
    sinks: std::sync::Mutex<Vec<(String, Sink)>>,
}

impl H {
    fn ctx_for(&self, connection_id: &str, user: &str) -> ReplyContext {
        let sink = Sink::new();
        self.sinks
            .lock()
            .unwrap()
            .push((connection_id.to_string(), sink.clone()));
        ctx(connection_id, Some((user, &user.to_uppercase())), &sink)
    }

    /// A connection that never sent `client.hello` — the only case in which a command's own
    /// `userId` is consulted at all. See `identity_of`.
    fn anon_ctx_for(&self, connection_id: &str) -> ReplyContext {
        let sink = Sink::new();
        self.sinks
            .lock()
            .unwrap()
            .push((connection_id.to_string(), sink.clone()));
        ctx(connection_id, None, &sink)
    }

    fn replies(&self, connection_id: &str) -> Vec<DaemonEvent> {
        self.sinks
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| id == connection_id)
            .flat_map(|(_, sink)| sink.events())
            .collect()
    }

    fn errors(&self, connection_id: &str) -> Vec<String> {
        self.replies(connection_id)
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::SessionEvent(s)
                    if s.event.kind == cadre_protocol::generated::EventKind::Error =>
                {
                    s.event
                        .data?
                        .get("message")
                        .and_then(|m| m.as_str())
                        .map(str::to_string)
                }
                _ => None,
            })
            .collect()
    }

    fn pty_frames(&self, connection_id: &str) -> Vec<String> {
        self.replies(connection_id)
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::PtySnapshot(_) => Some("pty.snapshot".to_string()),
                DaemonEvent::PtyOutput(_) => Some("pty.output".to_string()),
                DaemonEvent::PtyActivity(_) => Some("pty.activity".to_string()),
                _ => None,
            })
            .collect()
    }

    fn outputs(&self, connection_id: &str) -> Vec<PtyOutput> {
        self.replies(connection_id)
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::PtyOutput(o) => Some(o),
                _ => None,
            })
            .collect()
    }

    fn snapshots(&self, connection_id: &str) -> Vec<PtySnapshot> {
        self.replies(connection_id)
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::PtySnapshot(s) => Some(s),
                _ => None,
            })
            .collect()
    }

    fn activity(&self) -> Vec<PtyActivity> {
        self.out
            .events()
            .into_iter()
            .filter_map(|e| match e {
                DaemonEvent::PtyActivity(a) => Some(a),
                _ => None,
            })
            .collect()
    }
}

/// A manager with one `pty`-mode adapter and no coalescing. `with_pty: false` gives the same
/// manager over an adapter whose sessions have no terminal at all.
async fn harness(with_pty: bool) -> H {
    harness_refusing_sends(with_pty, None).await
}

/// The same harness over an adapter whose every `send` fails, armed **before** the spawn because a
/// session copies the setting when it starts.
async fn harness_refusing_sends(with_pty: bool, send_error: Option<&str>) -> H {
    harness_built(with_pty, send_error, None).await
}

async fn harness_built(
    with_pty: bool,
    send_error: Option<&str>,
    plugin_prompts: Option<Arc<dyn cadre_daemon::PluginPrompts>>,
) -> H {
    let adapter = if with_pty {
        PtyAdapter::new("claude-pty", 4242)
    } else {
        PtyAdapter::without_pty("claude")
    };
    if let Some(message) = send_error {
        adapter.refusing_sends(message);
    }
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::clone(&adapter) as Arc<_>);
    let timers = ManualTimers::new();
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.new_conversation_id = seq_ids(&["c-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.timers = Arc::clone(&timers) as Arc<_>;
    deps.pty = PtyTuning {
        coalesce_ms: Some(0),
        idle_debounce_ms: Some(10),
        ..PtyTuning::default()
    };
    deps.plugin_prompts = plugin_prompts;
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    let h = H {
        manager,
        adapter,
        timers,
        out,
        sinks: std::sync::Mutex::new(Vec::new()),
    };
    h.manager
        .handle(
            spawn(with_pty.then_some(SessionMode::Pty)),
            &quiet_ctx("spawner", Some(("u", "U"))),
        )
        .await;
    h.out.clear();
    h
}

fn spawn(mode: Option<SessionMode>) -> ClientCommand {
    let mut args: SpawnArgs = spawn_args();
    args.adapter_id = None;
    args.mode = mode;
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor: Vendor::Claude,
        cwd: Some("/work".to_string()),
        args,
        conversation_id: None,
        request_id: None,
        target: None,
    })
}

fn attach(binary: bool) -> ClientCommand {
    ClientCommand::PtyAttach(PtyAttach {
        r#type: PtyAttach::TYPE.to_string(),
        session_id: "s-1".to_string(),
        binary: binary.then_some(true),
    })
}

fn detach() -> ClientCommand {
    ClientCommand::PtyDetach(PtyDetach {
        r#type: PtyDetach::TYPE.to_string(),
        session_id: "s-1".to_string(),
    })
}

fn input(text: &str) -> ClientCommand {
    ClientCommand::PtyInput(PtyInput {
        r#type: PtyInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        data_b64: b64(text.as_bytes()),
    })
}

/// A `session.input`, which in `pty` mode is typed into the CLI rather than sent as a turn —
/// unless it carries a plugin origin, which this mode refuses. See the refusal tests below.
fn session_input(user: &str, text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: user.to_string(),
        text: text.to_string(),
        client_msg_id: "m-input".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn resize(cols: i64, rows: i64) -> ClientCommand {
    ClientCommand::PtyResize(PtyResize {
        r#type: PtyResize::TYPE.to_string(),
        session_id: "s-1".to_string(),
        cols,
        rows,
    })
}

fn session_attach() -> ClientCommand {
    ClientCommand::SessionAttach(SessionAttach {
        r#type: SessionAttach::TYPE.to_string(),
        session_id: "s-1".to_string(),
        from_seq: 0,
    })
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn from_b64(data: &str) -> String {
    use base64::Engine as _;
    String::from_utf8_lossy(
        &base64::engine::general_purpose::STANDARD
            .decode(data)
            .expect("valid base64"),
    )
    .into_owned()
}

// ─────────────────────────────────────────────── the terminal channel (§7.4)

#[tokio::test]
async fn answers_pty_attach_with_a_snapshot_carrying_the_bindings_size() {
    let h = harness(true).await;
    h.adapter.pty().emit(&format!("{ESC}[2Jhello"));
    let viewer = h.ctx_for("viewer", "v");

    h.manager.handle(attach(false), &viewer).await;

    let snapshot = h.snapshots("viewer").pop().expect("a snapshot");
    assert_eq!(
        (
            snapshot.cols,
            snapshot.rows,
            snapshot.seq,
            snapshot.truncated
        ),
        (100, 30, 0, false)
    );
    assert_eq!(from_b64(&snapshot.data_b64), format!("{ESC}[2Jhello"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn streams_later_output_only_to_connections_that_attached() {
    let h = harness(true).await;
    let viewer = h.ctx_for("viewer", "v");
    let chat = h.ctx_for("chat-only", "c");
    h.manager.handle(attach(false), &viewer).await;
    h.manager.handle(session_attach(), &chat).await;

    h.adapter.pty().emit("output");

    assert_eq!(
        h.pty_frames("viewer"),
        vec!["pty.snapshot", "pty.activity", "pty.output"]
    );
    assert_eq!(from_b64(&h.outputs("viewer")[0].data_b64), "output");
    // A chat view would otherwise receive escape sequences at the rate a TUI redraws. It gets the
    // activity edge and nothing else.
    assert_eq!(h.pty_frames("chat-only"), vec!["pty.activity"]);
    // And terminal bytes never enter the normalized log (I4), in *any* encoding: plaintext, base64,
    // or the numeric-array form a serialized byte slice takes. A leak into an existing event kind is
    // just as much a leak as a new `pty_output` one.
    let log: String = h
        .out
        .events()
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionEvent(s) => serde_json::to_string(&s.event).ok(),
            _ => None,
        })
        .collect();
    for form in ["output", &b64(b"output"), "111,117,116,112,117,116"] {
        assert!(
            !log.contains(form),
            "terminal bytes reached the normalized log as {form:?}: {log}"
        );
    }
    h.manager.stop_all().await;
}

#[tokio::test]
async fn stops_streaming_after_pty_detach_and_after_the_connection_drops() {
    let h = harness(true).await;
    let a = h.ctx_for("a", "alice");
    let b = h.ctx_for("b", "bob");
    h.manager.handle(attach(false), &a).await;
    h.manager.handle(attach(false), &b).await;
    h.manager.handle(detach(), &a).await;

    h.adapter.pty().emit("one");
    h.manager.on_disconnect("b");
    h.adapter.pty().emit("two");

    assert_eq!(h.outputs("a"), vec![]);
    assert_eq!(
        h.outputs("b")
            .into_iter()
            .map(|o| from_b64(&o.data_b64))
            .collect::<Vec<_>>(),
        vec!["one".to_string()]
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn numbers_output_frames_so_a_client_can_see_it_missed_one() {
    let h = harness(true).await;
    let viewer = h.ctx_for("viewer", "v");
    h.manager.handle(attach(false), &viewer).await;

    h.adapter.pty().emit("a");
    h.adapter.pty().emit("b");

    assert_eq!(h.snapshots("viewer")[0].seq, -1);
    assert_eq!(
        h.outputs("viewer")
            .into_iter()
            .map(|o| o.seq)
            .collect::<Vec<_>>(),
        vec![0, 1]
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_terminal_on_a_session_that_has_none() {
    let h = harness(false).await;
    let viewer = h.ctx_for("viewer", "v");

    h.manager.handle(attach(false), &viewer).await;
    h.manager.handle(input("x"), &viewer).await;

    assert_eq!(
        h.errors("viewer")
            .iter()
            .filter(|e| e.contains("has no terminal"))
            .count(),
        2,
        "{:?}",
        h.errors("viewer")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn replaces_the_terminal_on_a_rebind_rather_than_keeping_a_screen_that_is_gone() {
    let h = harness(true).await;
    let viewer = h.ctx_for("viewer", "v");
    h.manager.handle(attach(false), &viewer).await;
    h.adapter.pty().emit("from the first process");
    let first = h.adapter.pty();

    h.manager
        .handle(
            ClientCommand::SessionRebind(SessionRebind {
                r#type: SessionRebind::TYPE.to_string(),
                session_id: "s-1".to_string(),
                to: RebindTarget {
                    cols: Some(90),
                    rows: None,
                    model: None,
                    profile_id: None,
                    permission_mode: None,
                    vendor: None,
                    mode: None,
                    endpoint: None,
                    mcp_servers: None,
                    restart: None,
                },
                accept_tier: RebindTier::T1,
                interrupt: false,
            }),
            &quiet_ctx("conn", Some(("u", "U"))),
        )
        .await;

    // The old PTY's listener is gone, so its bytes reach nobody...
    assert_eq!(
        first.listener_count(),
        0,
        "the retired terminal still has a subscriber"
    );
    first.emit("stale bytes");
    assert!(
        !h.outputs("viewer")
            .iter()
            .any(|o| from_b64(&o.data_b64) == "stale bytes"),
        "a screen that no longer exists reached a viewer"
    );
    // ...and a re-attach snapshots the new terminal, which starts empty.
    let viewer2 = h.ctx_for("viewer2", "w");
    h.manager.handle(attach(false), &viewer2).await;
    let snapshot = h
        .snapshots("viewer2")
        .pop()
        .expect("a snapshot of the new terminal");
    assert_eq!(snapshot.seq, -1);
    assert_eq!(from_b64(&snapshot.data_b64), "");
    h.manager.stop_all().await;
}

// ───────────────────────────── pty.activity reaches a view that never asked

#[tokio::test]
async fn broadcasts_the_activity_edges_so_a_chat_only_connection_sees_them() {
    let h = harness(true).await;
    let chat = h.ctx_for("chat-only", "c");
    h.manager.handle(session_attach(), &chat).await;

    h.adapter.pty().emit("the agent is working");
    h.timers.fire();

    assert_eq!(
        h.activity().into_iter().map(|a| a.idle).collect::<Vec<_>>(),
        vec![false, true]
    );
    // And the chat view still received no terminal bytes — which is the whole point.
    assert_eq!(h.outputs("chat-only"), vec![]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn replays_the_current_activity_state_to_a_connection_that_attaches_mid_burst() {
    // The signal is an edge, so a client that connects while the terminal is already working would
    // otherwise render "idle" until the next transition contradicted it.
    let h = harness(true).await;
    h.adapter.pty().emit("already working");
    let late = h.ctx_for("late", "l");

    h.manager.handle(session_attach(), &late).await;

    let replayed: Vec<bool> = h
        .replies("late")
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::PtyActivity(a) => Some(a.idle),
            _ => None,
        })
        .collect();
    assert_eq!(replayed, vec![false]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn says_nothing_on_attach_for_a_session_that_has_no_terminal() {
    let h = harness(false).await;
    let chat = h.ctx_for("chat", "c");

    h.manager.handle(session_attach(), &chat).await;

    assert!(!h.pty_frames("chat").contains(&"pty.activity".to_string()));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn reports_idle_when_the_cli_exits_on_its_own_so_nothing_animates_a_dead_session() {
    // **The CLI exits without anybody calling `stop`** — a human typing `/exit`, or a crash. That is
    // the whole point of the test and the reason it does not use `stop_all`: `stop` disposes the
    // bridge too, so a version that ends the terminal only there would pass this assertion with the
    // teardown in `finish_session` deleted. Measured: it did, until this test stopped calling it.
    let h = harness(true).await;
    h.adapter.pty().emit("working");
    assert_eq!(
        h.activity().into_iter().map(|a| a.idle).collect::<Vec<_>>(),
        vec![false]
    );

    h.adapter.end();
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    assert_eq!(
        h.activity().into_iter().map(|a| a.idle).collect::<Vec<_>>(),
        vec![false, true],
        "a client that saw `idle: false` would animate a spinner for a session that has ended"
    );
    // And the terminal is really gone, not merely quiet: its bytes reach nobody.
    assert_eq!(h.adapter.pty().listener_count(), 0);
    h.manager.stop_all().await;
}

// ───────────────────── every byte write is lease-gated, server-side (§7.2 R3)

#[tokio::test]
async fn lets_the_first_writer_take_the_lease_and_keep_writing() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    h.manager.handle(input("ls"), &alice).await;
    h.manager.handle(input("\r"), &alice).await;

    assert_eq!(h.adapter.pty().written(), "ls\r");
    assert_eq!(h.errors("a"), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn rejects_a_hostile_second_writers_keystrokes_in_the_daemon() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");

    h.manager.handle(input("mine"), &alice).await;
    // A client that never acquired the turn, and would not be asking permission if it were hostile.
    h.manager.handle(input("rm -rf /"), &bob).await;

    assert_eq!(h.adapter.pty().written(), "mine");
    assert!(
        h.errors("b").join("").contains("ALICE holds the turn"),
        "{:?}",
        h.errors("b")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_the_lease_pass_to_the_other_writer_once_it_is_released() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");

    h.manager.handle(input("a"), &alice).await;
    h.manager
        .handle(
            ClientCommand::TurnRelease(TurnRelease {
                r#type: TurnRelease::TYPE.to_string(),
                session_id: "s-1".to_string(),
            }),
            &alice,
        )
        .await;
    h.manager.handle(input("b"), &bob).await;

    assert_eq!(h.adapter.pty().written(), "ab");
    h.manager.stop_all().await;
}

/// **A plugin's send into a terminal is refused rather than accepted unattributed (#1110).**
///
/// `pty` mode has nowhere to put the stamp, and the honest answer is to say so. A send here is a
/// byte write into the vendor's terminal, so the CLI reads it as keystrokes and whatever turn comes
/// back is the vendor's own — CADRE never sees a turn to attribute, and the tail-derived
/// `user_message` records only text, matched exactly. Carrying the claim anyway would put it on
/// whatever the tail next reported with the same text, which for a byte write is not reliably this
/// plugin's turn.
///
/// The product already assumes this: `hostInstall.ts`'s `acceptsPluginInput` keeps a plugin from
/// choosing a `pty` destination. But that is the *sending client's own view* of the session, so a
/// T1 rebind landing after the check would otherwise pass an attributed command through into a mode
/// that cannot express it. This is the daemon agreeing with the host rather than silently
/// disagreeing with it.
/// A plugin prompt is not expanded into a terminal: there a message is keystrokes, and a template's
/// line breaks would submit it a paragraph at a time. The command goes as typed; a chat session on
/// the same daemon expands it (`plugin_prompts.rs`).
#[tokio::test]
async fn a_plugin_prompt_is_typed_into_a_terminal_as_written() {
    struct Prompts;
    impl cadre_daemon::PluginPrompts for Prompts {
        fn commands(&self) -> Vec<cadre_protocol::generated::SlashCommand> {
            Vec::new()
        }
        fn revision(&self) -> u64 {
            0
        }
        fn expand(&self, _text: &str) -> Option<String> {
            Some("line one\nline two".to_string())
        }
    }
    let h = harness_built(true, None, Some(Arc::new(Prompts))).await;
    let alice = h.ctx_for("a", "alice");
    h.manager
        .handle(session_input("alice", "/demo:greet Bob"), &alice)
        .await;
    assert_eq!(h.adapter.sent(), vec!["/demo:greet Bob".to_string()]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_plugins_turn_rather_than_accepting_it_unattributed() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    let mut command = session_input("alice", "remember my name");
    if let ClientCommand::SessionInput(input) = &mut command {
        input.plugin_origin = Some(cadre_protocol::generated::PluginTurnOrigin {
            plugin_id: "cadre.example".to_string(),
            contribution_id: None,
            name: None,
        });
    }
    h.manager.handle(command, &alice).await;

    assert!(
        h.errors("a")
            .join("")
            .contains("plugin cannot send into a terminal"),
        "the refusal names itself: {:?}",
        h.errors("a")
    );

    /*
      **And it costs the person nothing.** The refusal is decided before the turn lease, so the
      keyboard is still free — which is the observable difference between refusing here and the
      other orderings. If this branch had taken the lease and then declined, this next send would be
      turned away with "alice holds the turn" instead of going through.
    */
    let bob = h.ctx_for("b", "bob");
    h.manager
        .handle(session_input("bob", "but mine works"), &bob)
        .await;
    assert_eq!(
        h.errors("b"),
        Vec::<String>::new(),
        "a refused plugin turn must not have taken the lease"
    );
    let holder = h
        .out
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .expect("the ordinary send took a turn");
    assert_eq!(holder.user_id, "bob");
    h.manager.stop_all().await;
}

/// **And the refusal consumes nothing on its way out (#1110 review).**
///
/// The refusal sits above the two `drain_*` calls on purpose. Below them, refusing a plugin's send
/// would take the session's pending held exchange — and any stranded send queue — and throw it away
/// with the turn it belonged to: the transcript would still show the held messages, but the next
/// honest send would no longer carry them to the agent, so a colleague's `@`-mention would silently
/// stop reaching the model. This asserts the exchange is still there afterwards.
#[tokio::test]
async fn a_refused_plugin_turn_leaves_a_held_exchange_for_the_next_send() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    // Bob has to exist before he can be mentioned; an attach is what registers him.
    h.manager
        .handle(session_attach(), &h.ctx_for("b", "bob"))
        .await;

    // A held @-mention: logged, withheld from the agent, and waiting for somebody to address it.
    let mut held = session_input("alice", "@bob did you see the schema change?");
    if let ClientCommand::SessionInput(input) = &mut held {
        input.mentions = vec![cadre_protocol::generated::MentionRef {
            user_id: "bob".to_string(),
            name: "bob".to_string(),
            relay_url: None,
            start: 0,
            len: 4,
        }];
    }
    h.manager.handle(held, &alice).await;
    h.out.clear();

    // The plugin's send is refused...
    let mut plugin = session_input("alice", "and this");
    if let ClientCommand::SessionInput(input) = &mut plugin {
        input.plugin_origin = Some(cadre_protocol::generated::PluginTurnOrigin {
            plugin_id: "cadre.example".to_string(),
            contribution_id: None,
            name: None,
        });
    }
    h.manager.handle(plugin, &alice).await;
    assert!(
        h.errors("a")
            .join("")
            .contains("plugin cannot send into a terminal"),
        "{:?}",
        h.errors("a")
    );

    // ...and the held exchange is still there for the next honest send to carry. Read from what the
    // daemon *asked the CLI to submit* rather than from the terminal, because that is the part this
    // double can see: **the real adapter writes the same text on to the terminal**
    // (`cadre-adapter/src/pty/adapter.rs`), while this double's `send` records it and stops. So
    // `sent()` covers the carry on both, and `written()` only on the real one.
    h.manager
        .handle(session_input("alice", "here is the answer"), &alice)
        .await;
    let sent = h.adapter.sent().join("\n");
    assert!(
        sent.contains("did you see the schema change?"),
        "the held exchange must still be carried: {sent:?}"
    );
    assert!(
        sent.contains("here is the answer"),
        "and the new message is delivered with it: {sent:?}"
    );
    h.manager.stop_all().await;
}

/// **An ordinary turn on the same binding is untouched**, so the refusal above is about the origin
/// and not about `pty` mode having stopped accepting input.
#[tokio::test]
async fn an_ordinary_turn_still_reaches_a_terminal() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    h.manager
        .handle(session_input("alice", "hello there"), &alice)
        .await;

    assert_eq!(h.errors("a"), Vec::<String>::new());
    let holder = h
        .out
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .expect("a turn");
    assert_eq!(holder.user_id, "alice");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_an_observers_keystrokes_which_is_what_makes_the_role_enforceable_here() {
    let h = harness(true).await;
    grant_observer(&h).await;
    let obs = h.ctx_for("o", "obs");

    h.manager.handle(input("nope"), &obs).await;

    assert_eq!(h.adapter.pty().written(), "");
    assert!(h
        .errors("o")
        .join("")
        .contains("observer role is read-only"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_an_observer_watch_the_terminal_read_only_is_exactly_watching() {
    let h = harness(true).await;
    grant_observer(&h).await;
    let obs = h.ctx_for("o", "obs");

    h.manager.handle(attach(false), &obs).await;
    h.adapter.pty().emit("visible");

    assert_eq!(h.outputs("o").len(), 1);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn gates_session_input_through_the_same_lease_in_pty_mode() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");
    h.manager.handle(input("typing"), &alice).await;

    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "bob".to_string(),
                text: "a turn from a GUI".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &bob,
        )
        .await;

    // `send()` in pty mode is a byte write; a second writer must go through the same arbiter.
    assert!(
        h.errors("b").join("").contains("holds the turn"),
        "{:?}",
        h.errors("b")
    );
    // ...and the refusal **names the message it refused**, or the reader is told "Alice holds the
    // turn" with their own words gone and nothing able to hand the draft back.
    let answered: Vec<Option<String>> = h
        .replies("b")
        .into_iter()
        .filter_map(|e| match e {
            DaemonEvent::SessionEvent(s)
                if s.event.kind == cadre_protocol::generated::EventKind::Error =>
            {
                Some(s.request_id)
            }
            _ => None,
        })
        .collect();
    assert_eq!(answered, vec![Some("m-1".to_string())]);
    h.manager.stop_all().await;
}

/// **Issue #148's C7: `session.input` is authorised as one person and must be *leased* as the same
/// one.**
///
/// The role check reads `identity_of(ctx, Some(command.userId))`; `claim_turn` used to re-derive
/// `identity_of(ctx, None)`. On a connection that never sent `client.hello` those are two different
/// people — the caller is authorised as `bob` and takes the lease as `anon-<conn>` — so the daemon
/// enforces a role against one id and records the keyboard against another. Harmless over the relay,
/// which stamps `ctx.identity` over both, and wrong on a local socket. It is also the class of bug
/// `identity_of`'s own docstring says it exists to prevent.
#[tokio::test]
async fn a_pty_send_holds_the_lease_as_the_person_the_role_check_authorised() {
    let h = harness(true).await;
    let anon = h.anon_ctx_for("b");

    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "bob".to_string(),
                text: "typed by bob".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &anon,
        )
        .await;

    assert_eq!(h.errors("b"), Vec::<String>::new());
    let holder = h
        .out
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .expect("a turn holder");
    assert_eq!(
        holder.user_id, "bob",
        "the lease names whoever the role check authorised, not a second identity"
    );
    h.manager.stop_all().await;
}

/// **The asserted `userId` is not a second, weaker door**, and this pins the decision behind C7's
/// fix rather than the fix itself.
///
/// An independent review read the change as new impersonation: an anonymous socket asserting `alice`
/// can now write while Alice holds the lease, where before `claim_turn` compared Alice against
/// `anon-<conn>` and refused. The refusal was incidental — the same inconsistency also let that
/// caller *take* a free lease as `anon-<conn>` while the text it wrote was attributed to Alice — and
/// it was not a boundary: on a local socket `client.hello` is self-asserted and
/// `cadre-transport/src/server.rs` writes `hello.userId` onto the context verbatim, gated only by the
/// loopback token. So both spellings of "I am Alice" must reach the same answer; a version where one
/// refuses and the other does not is the inconsistency C7 is about, wearing different clothes. Over
/// the relay neither applies: `ctx.identity` is stamped and wins, which
/// `roles.rs::a_self_declared_user_id_cannot_escape_the_role_check` pins.
#[tokio::test]
async fn the_asserted_user_id_grants_nothing_a_local_client_hello_does_not() {
    let h = harness(true).await;
    let send_as = |user: &str, msg: &str| {
        ClientCommand::SessionInput(SessionInput {
            r#type: SessionInput::TYPE.to_string(),
            session_id: "s-1".to_string(),
            user_id: user.to_string(),
            text: "hi".to_string(),
            client_msg_id: msg.to_string(),
            mentions: vec![],
            queue_when_busy: false,
            steer: false,
            plugin_origin: None,
            effort: None,
            reply_language: None,
        })
    };
    // Alice takes the lease by typing.
    h.manager
        .handle(input("typing"), &h.ctx_for("a", "alice"))
        .await;

    // A second connection that introduced *itself* as Alice.
    h.manager
        .handle(send_as("alice", "m-1"), &h.ctx_for("a2", "alice"))
        .await;
    assert_eq!(h.errors("a2"), Vec::<String>::new());
    // ...and one that only put her id in the payload. Same answer, which is the property.
    h.manager
        .handle(send_as("alice", "m-2"), &h.anon_ctx_for("a3"))
        .await;
    assert_eq!(h.errors("a3"), Vec::<String>::new());
    // Neither of them moved the lease off Alice.
    let holder = h
        .out
        .turns()
        .last()
        .and_then(|t| t.holder.clone())
        .expect("a turn holder");
    assert_eq!(holder.user_id, "alice");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn does_not_hand_the_keyboard_to_a_reader_whose_terminal_merely_answered_the_program() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");

    h.manager.handle(input(&format!("{ESC}[I")), &alice).await;

    // Delivered — the program asked for it, and a viewer that swallowed the answer would be a broken
    // terminal rather than a careful one.
    assert_eq!(h.adapter.pty().written(), format!("{ESC}[I"));
    // ...and nobody was announced as holding anything.
    assert_eq!(h.out.turns().len(), 0);
    // ...so the next person to actually type is not refused.
    h.manager.handle(input("x"), &bob).await;
    assert_eq!(h.errors("b"), Vec::<String>::new());
    assert_eq!(h.adapter.pty().written(), format!("{ESC}[Ix"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn does_not_hand_the_keyboard_to_a_reader_whose_terminal_answered_a_cursor_query() {
    // Issue #295, end to end. `claude` asks where the cursor is while drawing its TUI, xterm.js
    // answers on the viewer's behalf, and that answer used to take the 70-second lease from somebody
    // who had opened the terminal to *read* it.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");
    h.manager.handle(attach(false), &alice).await;

    h.adapter.pty().emit(&format!("drawing{ESC}[6n"));
    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &alice)
        .await;

    // Delivered — the program asked, and a viewer that swallowed the answer would be a broken
    // terminal rather than a careful one.
    assert_eq!(h.adapter.pty().written(), format!("{ESC}[1;1R"));
    assert_eq!(
        h.out.turns().len(),
        0,
        "answering the program took the keyboard"
    );
    // ...so the next person to actually type is not refused.
    h.manager.handle(input("x"), &bob).await;
    assert_eq!(h.errors("b"), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn still_claims_the_turn_for_a_modified_f3_press_nobody_asked_for() {
    // **The counterweight to the whole change, and the reason it is context rather than shape.**
    // `CSI 1;2R` is xterm's modified F3 as well as a cursor at row 1 column 2; admitting the shape
    // would have swallowed that key for everybody. With no query outstanding it is a keystroke, and
    // a keystroke claims the turn.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");
    h.manager.handle(attach(false), &alice).await;

    h.adapter
        .pty()
        .emit("a TUI that never asks where the cursor is");
    h.manager
        .handle(input(&format!("{ESC}[1;2R")), &alice)
        .await;

    assert_eq!(
        h.out.turns().len(),
        1,
        "modified F3 was swallowed instead of claiming the turn"
    );
    h.manager.handle(input("x"), &bob).await;
    assert!(
        h.errors("b").join("").contains("ALICE holds the turn"),
        "{:?}",
        h.errors("b")
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn admits_exactly_one_answer_per_query_and_the_second_claims_the_turn() {
    // One question, one answer. A second, unrequested one is ordinary input again — which is the
    // point rather than a shortcoming: with nothing outstanding, `CSI 1;2R` is far likelier to be
    // the key it also spells.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    h.manager.handle(attach(false), &alice).await;

    h.adapter.pty().emit(&format!("{ESC}[6n"));
    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &alice)
        .await;
    assert_eq!(h.out.turns().len(), 0);

    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &alice)
        .await;

    assert_eq!(
        h.out.turns().len(),
        1,
        "a second unrequested answer stayed lease-free"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_both_terminal_views_answer_the_one_query_they_were_both_handed() {
    // The multi-viewer case, which is the ordinary one here: one `ESC[6n` fanned out to two
    // terminals produces two answers, because each emulator answers the copy it was given. A single
    // shared count would let the second one take the lease.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");
    h.manager.handle(attach(false), &alice).await;
    h.manager.handle(attach(false), &bob).await;

    h.adapter.pty().emit(&format!("{ESC}[6n"));
    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &alice)
        .await;
    h.manager.handle(input(&format!("{ESC}[1;1R")), &bob).await;

    assert_eq!(
        h.out.turns().len(),
        0,
        "the second viewer's answer claimed the keyboard"
    );
    assert_eq!(h.errors("b"), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_an_unanswered_query_lapse_so_it_cannot_license_a_keypress_later() {
    // A query the emulator never answers must not disarm modified F3 for the life of the session.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    h.manager.handle(attach(false), &alice).await;

    h.adapter.pty().emit(&format!("{ESC}[6n"));
    // The deadline that was armed is the licence's, stated rather than inferred from the timer
    // firing — `fire` fires everything, so without this the assertion below would pass for a timer
    // this test knows nothing about.
    assert!(
        h.timers
            .delays()
            .contains(&std::time::Duration::from_millis(CURSOR_REQUEST_TTL_MS)),
        "{:?}",
        h.timers.delays()
    );
    h.timers.fire();

    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &alice)
        .await;

    assert_eq!(
        h.out.turns().len(),
        1,
        "an expired query still licensed an answer"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn does_not_let_an_observer_spend_the_query_a_reader_is_about_to_answer() {
    // An observer may watch the byte stream, so it is asked the same question everybody else is —
    // and it is refused the write regardless. What it must not be able to do is spend *somebody
    // else's* licence, which is why the ledger is per connection: a shared count would let a
    // read-only participant put the reader's answer back on the lease path, and #295 would be
    // reachable by anybody with read access.
    let h = harness(true).await;
    grant_observer(&h).await;
    let obs = h.ctx_for("o", "obs");
    let reader = h.ctx_for("r", "reader");
    h.manager.handle(attach(false), &obs).await;
    h.manager.handle(attach(false), &reader).await;

    h.adapter.pty().emit(&format!("{ESC}[6n"));
    h.manager.handle(input(&format!("{ESC}[1;1R")), &obs).await;
    assert!(h
        .errors("o")
        .join("")
        .contains("observer role is read-only"));

    h.manager
        .handle(input(&format!("{ESC}[1;1R")), &reader)
        .await;

    assert_eq!(
        h.out.turns().len(),
        0,
        "the observer's refused answer spent the reader's query"
    );
    assert_eq!(h.adapter.pty().written(), format!("{ESC}[1;1R"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn still_gates_a_keystroke_that_arrives_in_the_same_chunk_as_a_report() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");

    // The forgery the whole-chunk rule closes: a genuine report with a Return appended to it.
    h.manager.handle(input(&format!("{ESC}[I\r")), &alice).await;

    assert_eq!(h.out.turns().len(), 1);
    h.manager.handle(input(&format!("{ESC}[I\r")), &bob).await;
    assert!(h.errors("b").join("").contains("holds the turn"));
    assert_eq!(h.adapter.pty().written(), format!("{ESC}[I\r"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn keeps_an_observer_read_only_reports_included() {
    // That rule is about who may write, not about what counts as writing.
    let h = harness(true).await;
    grant_observer(&h).await;
    let obs = h.ctx_for("o", "obs");

    h.manager.handle(input(&format!("{ESC}[I")), &obs).await;

    assert_eq!(h.adapter.pty().written(), "");
    assert!(h
        .errors("o")
        .join("")
        .contains("observer role is read-only"));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn announces_the_holder_once_not_once_per_keystroke() {
    // **This is the property `claim_turn` exists for.** A `turn` broadcast per keystroke would put
    // the whole viewer roster on the wire at typing speed; the holder is announced when it changes,
    // and the expiry is refreshed silently underneath.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    for key in ["h", "e", "l", "l", "o"] {
        h.manager.handle(input(key), &alice).await;
    }

    assert_eq!(h.out.turns().len(), 1, "{:?}", h.out.turns());
    assert_eq!(h.adapter.pty().written(), "hello");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn renewing_the_lease_silently_still_pushes_the_expiry_out() {
    // The other half of the silence: quiet must not mean *inert*. A renewal that emitted nothing and
    // also armed nothing would let the lease lapse under somebody who is still typing.
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");

    h.manager.handle(input("h"), &alice).await;
    let armed_after_first = h.timers.armed();
    h.manager.handle(input("i"), &alice).await;

    // One armed lease timer, not two: the previous one was cancelled and a fresh one took its place.
    assert_eq!(h.timers.armed(), armed_after_first);
    // And the old one really was cancelled — firing everything must not drop a lease that was
    // renewed a moment ago.
    let bob = h.ctx_for("b", "bob");
    h.manager.handle(input("x"), &bob).await;
    assert!(h.errors("b").join("").contains("ALICE holds the turn"));
    h.manager.stop_all().await;
}

// ───────────────────────────────────────────────────────────────── pty.resize

#[tokio::test]
async fn resizes_the_child_and_records_the_size_it_actually_took() {
    let h = harness(true).await;
    let driver = h.ctx_for("d", "driver");

    h.manager.handle(resize(120, 40), &driver).await;

    assert_eq!(
        (h.adapter.pty().cols(), h.adapter.pty().rows()),
        (Some(120), Some(40))
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn tells_everyone_watching_so_a_viewer_stops_letterboxing_against_the_old_grid() {
    let h = harness(true).await;
    let watcher = h.ctx_for("w", "watcher");
    h.manager.handle(attach(false), &watcher).await;
    let driver = h.ctx_for("d", "driver");

    h.manager.handle(resize(120, 40), &driver).await;

    let latest = h.snapshots("w").pop().expect("a re-broadcast screen");
    assert_eq!((latest.cols, latest.rows), (120, 40));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn refuses_a_viewer_who_is_not_the_one_typing_and_hands_them_the_screen_as_it_is() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    h.manager.handle(input("typing"), &alice).await;
    let bob = h.ctx_for("b", "bob");

    h.manager.handle(resize(120, 40), &bob).await;

    // Nobody reflows a TUI under somebody mid-sentence.
    assert_eq!(
        (h.adapter.pty().cols(), h.adapter.pty().rows()),
        (Some(100), Some(30))
    );
    // No error — a client only sends this when it believes the rule holds — but not silence either:
    // it has already resized its own renderer, so it is handed the screen as it actually is.
    assert_eq!(h.errors("b"), Vec::<String>::new());
    let corrected = h.snapshots("b").pop().expect("the screen as it is");
    assert_eq!((corrected.cols, corrected.rows), (100, 30));
    h.manager.stop_all().await;
}

#[tokio::test]
async fn corrects_an_observer_the_same_way() {
    let h = harness(true).await;
    grant_observer(&h).await;
    let obs = h.ctx_for("o", "obs");

    h.manager.handle(resize(120, 40), &obs).await;

    assert_eq!(
        (h.adapter.pty().cols(), h.adapter.pty().rows()),
        (Some(100), Some(30))
    );
    assert_eq!(h.errors("o"), Vec::<String>::new());
    assert_eq!(h.snapshots("o").len(), 1);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn lets_the_lease_holder_resize_while_they_hold_it() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    h.manager.handle(input("typing"), &alice).await;

    h.manager.handle(resize(120, 40), &alice).await;

    assert_eq!(
        (h.adapter.pty().cols(), h.adapter.pty().rows()),
        (Some(120), Some(40))
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn does_not_claim_the_lease_so_opening_a_pane_never_takes_the_keyboard() {
    let h = harness(true).await;
    let watcher = h.ctx_for("w", "watcher");

    h.manager.handle(resize(120, 40), &watcher).await;

    assert_eq!(
        h.out.turns().len(),
        0,
        "fitting a terminal is not an act of typing"
    );
    // ...so the next person to actually type is not refused.
    let alice = h.ctx_for("a", "alice");
    h.manager.handle(input("x"), &alice).await;
    assert_eq!(h.errors("a"), Vec::<String>::new());
    h.manager.stop_all().await;
}

#[tokio::test]
async fn ignores_a_resize_for_a_session_with_no_terminal() {
    let h = harness(false).await;
    let driver = h.ctx_for("d", "driver");

    h.manager.handle(resize(120, 40), &driver).await;

    assert_eq!(h.replies("d").len(), 0);
    h.manager.stop_all().await;
}

// ───────────────────────────── the encoding is negotiated, never assumed

#[tokio::test]
async fn sends_bytes_when_the_client_asked_and_the_channel_carries_them_raw() {
    let h = harness(true).await;
    let frames: Arc<BinaryInbox> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&frames);
    h.manager.register_connection_channel(
        "bytes",
        ConnectionChannel {
            send_binary: Some(Arc::new(move |header, payload| {
                seen.lock().unwrap().push((header, payload));
            })),
            buffered_bytes: None,
        },
    );
    let viewer = h.ctx_for("bytes", "v");

    h.manager.handle(attach(true), &viewer).await;
    h.adapter.pty().emit("bytes on the wire");

    {
        let frames = frames.lock().unwrap();
        assert_eq!(frames.len(), 2, "a snapshot frame and an output frame");
        assert_eq!(frames[1].0.r#type, "pty.output");
        assert_eq!(frames[1].0.session_id.as_deref(), Some("s-1"));
        assert_eq!(String::from_utf8_lossy(&frames[1].1), "bytes on the wire");
    }
    // Nothing on the text path: paying for base64 as well is what the byte path exists to avoid.
    assert_eq!(h.outputs("bytes"), vec![]);
    h.manager.stop_all().await;
}

#[tokio::test]
async fn stays_on_base64_for_a_client_that_did_not_ask_even_on_a_channel_that_could() {
    let h = harness(true).await;
    let frames: Arc<std::sync::Mutex<usize>> = Arc::new(std::sync::Mutex::new(0));
    let seen = Arc::clone(&frames);
    h.manager.register_connection_channel(
        "text",
        ConnectionChannel {
            send_binary: Some(Arc::new(move |_, _| {
                *seen.lock().unwrap() += 1;
            })),
            buffered_bytes: None,
        },
    );
    let viewer = h.ctx_for("text", "v");

    h.manager.handle(attach(false), &viewer).await;
    h.adapter.pty().emit("base64 please");

    assert_eq!(*frames.lock().unwrap(), 0);
    assert_eq!(from_b64(&h.outputs("text")[0].data_b64), "base64 please");
    h.manager.stop_all().await;
}

#[tokio::test]
async fn stays_on_base64_when_the_connection_registered_no_raw_byte_path() {
    // This is the relay: its reply channel re-encodes a binary frame as base64 inside the sealed
    // envelope, so choosing bytes there buys a second wrapper around the same base64. It registers
    // no `send_binary`, which makes the rule structural rather than a boolean it could get wrong.
    let h = harness(true).await;
    let viewer = h.ctx_for("relay", "v");

    h.manager.handle(attach(true), &viewer).await;
    h.adapter.pty().emit("through the relay");

    assert_eq!(
        from_b64(&h.outputs("relay")[0].data_b64),
        "through the relay"
    );
    h.manager.stop_all().await;
}

#[tokio::test]
async fn a_registered_backlog_probe_is_what_makes_a_connection_pausable() {
    let h = harness(true).await;
    h.manager.register_connection_channel(
        "slow",
        ConnectionChannel {
            send_binary: None,
            buffered_bytes: Some(Arc::new(|| 4 * 1024 * 1024)),
        },
    );
    let slow = h.ctx_for("slow", "s");

    h.manager.handle(attach(false), &slow).await;
    h.adapter.pty().emit("a lot of output");

    assert!(
        h.adapter.pty().pauses() > 0,
        "a connection that reports a 4 MiB backlog must stop the child, not buffer without bound"
    );
    h.manager.stop_all().await;
}

/// **§7.2 R2 in the negative: a refused `send` says nothing in the log here, and must not.**
///
/// In `sdk` mode the daemon writes the `user_message` into the numbered stream before it calls
/// `send`, so a refusal has a numbered claim to correct and gets a numbered `error`
/// (`activity.rs::a_refused_send_settles_the_session_it_started_and_says_so_in_the_log`). R2
/// forbids that echo in `pty` mode — the tail is the sole writer — so here there is no claim, and
/// a correction would be the daemon asserting something about a turn it never logged.
///
/// The cost of getting this wrong is not cosmetic. The refusal a `pty` adapter actually raises is
/// its type-ahead cap, which is recoverable and arrives *while the agent is working*; an `error`
/// on the stream would settle a session whose turn is genuinely running, and the machine would say
/// `idle` under a CLI still producing output.
///
/// **What this does and does not fence, stated because the difference matters.** Every assertion
/// here also held before the `sdk` fix existed, so it does not fence that fix — it fences the
/// *guard*, which is the thing a later edit is likely to drop. It went red against the first
/// version of this change, which emitted unconditionally.
#[tokio::test]
async fn a_refused_send_puts_nothing_in_the_log_of_a_terminal_session() {
    let h = harness_refusing_sends(true, Some("16 messages are already waiting to be typed")).await;

    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "alice".to_string(),
                text: "hello".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &h.ctx_for("a", "alice"),
        )
        .await;

    // The sender is told, as #187 requires.
    assert!(
        h.errors("a")
            .iter()
            .any(|e| e.contains("already waiting to be typed")),
        "{:?}",
        h.errors("a")
    );
    // ...and nobody else is, because nothing was ever claimed on their behalf.
    let numbered: Vec<_> = h
        .out
        .session_events(EventKind::Error)
        .into_iter()
        .filter(|e| e.seq >= 0)
        .collect();
    assert!(
        numbered.is_empty(),
        "a pty refusal must not enter the numbered stream: {numbered:?}"
    );
    // ...so the lifecycle is untouched: no `user_message` started it and no error settled it.
    assert_eq!(h.out.session_events(EventKind::StateUpdate), Vec::new());
    h.manager.stop_all().await;
}

/// A refused terminal send un-parks the author it parked (#1503 review). Left parked, the next
/// identical turn the tail reports — here, the same words typed straight into the terminal — would
/// be stamped with the refused send's name and `clientMsgId`, telling its client it arrived.
#[tokio::test]
async fn a_refused_terminal_send_does_not_lend_its_id_to_a_later_identical_turn() {
    let h = harness_refusing_sends(true, Some("16 messages are already waiting to be typed")).await;
    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "alice".to_string(),
                text: "hello".to_string(),
                client_msg_id: "m-1".to_string(),
                mentions: vec![],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &h.ctx_for("a", "alice"),
        )
        .await;
    assert!(!h.errors("a").is_empty(), "fixture: the send was refused");

    h.adapter.push(cadre_daemon::NormalizedEvent::new(
        EventKind::UserMessage,
        serde_json::json!({ "text": "hello" }),
    ));
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    let logged = h.out.session_events(EventKind::UserMessage);
    assert_eq!(logged.len(), 1, "{logged:?}");
    let data = logged[0].event.data.clone().unwrap_or_default();
    assert_eq!(data.get("clientMsgId"), None, "{data}");
    assert_eq!(data.get("userId"), None, "{data}");
    h.manager.stop_all().await;
}

// ────────────────────────────────────────────────────────────────── helpers

async fn grant_observer(h: &H) {
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "obs".to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("owner", Some(("u", "U"))),
        )
        .await;
}

// ------------------------------------------------- writing un-files an archived conversation

/// File `s-1` as done, then bring its terminal back to life, so a send meets an archived *and*
/// running conversation. `done: true` needs the session `dead` (design D4), hence the round trip.
async fn file_then_wake(h: &H) {
    h.manager
        .mark_status("s-1", cadre_protocol::generated::SessionStatus::Ended);
    h.manager
        .handle(
            ClientCommand::SessionSetDone(cadre_protocol::generated::SessionSetDone {
                r#type: cadre_protocol::generated::SessionSetDone::TYPE.to_string(),
                session_id: "s-1".to_string(),
                done: true,
                request_id: None,
            }),
            &quiet_ctx("spawner", Some(("u", "U"))),
        )
        .await;
    h.manager
        .mark_status("s-1", cadre_protocol::generated::SessionStatus::Running);
    assert_eq!(filed(h), Some(true), "precondition: archived");
}

fn filed(h: &H) -> Option<bool> {
    h.manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-1")
        .and_then(|s| s.done)
}

/// A turn typed into the terminal is somebody continuing the conversation, so it leaves the archive.
#[tokio::test]
async fn a_terminal_turn_takes_an_archived_conversation_out_of_the_archive() {
    let h = harness(true).await;
    file_then_wake(&h).await;
    let alice = h.ctx_for("a", "alice");

    h.manager
        .handle(session_input("alice", "carry on"), &alice)
        .await;

    assert_eq!(h.errors("a"), Vec::<String>::new());
    assert_eq!(filed(&h), None, "the send un-archived it");
    h.manager.stop_all().await;
}

/// A plugin's turn on a terminal is refused, and a refused send is nobody continuing anything.
#[tokio::test]
async fn a_refused_plugin_turn_leaves_the_conversation_archived() {
    let h = harness(true).await;
    file_then_wake(&h).await;
    let alice = h.ctx_for("a", "alice");

    let mut command = session_input("alice", "remember my name");
    if let ClientCommand::SessionInput(input) = &mut command {
        input.plugin_origin = Some(cadre_protocol::generated::PluginTurnOrigin {
            plugin_id: "cadre.example".to_string(),
            contribution_id: None,
            name: None,
        });
    }
    h.manager.handle(command, &alice).await;

    assert!(h.errors("a").join("").contains("plugin cannot send"));
    assert_eq!(filed(&h), Some(true), "still archived");
    h.manager.stop_all().await;
}

/// The turn lease is the last refusal on this path: a second writer turned away by it has not
/// written anything, so the archive stays as it was.
#[tokio::test]
async fn a_send_the_lease_refuses_leaves_the_conversation_archived() {
    let h = harness(true).await;
    file_then_wake(&h).await;
    let alice = h.ctx_for("a", "alice");
    let bob = h.ctx_for("b", "bob");
    // Keystrokes take the lease without being a `session.input`, so the archive is untouched by them.
    h.manager.handle(input("typing"), &alice).await;
    assert_eq!(
        filed(&h),
        Some(true),
        "precondition: raw keystrokes do not un-archive"
    );

    h.manager
        .handle(session_input("bob", "a turn from a GUI"), &bob)
        .await;

    assert!(h.errors("b").join("").contains("holds the turn"));
    assert_eq!(filed(&h), Some(true), "still archived");
    h.manager.stop_all().await;
}

/// #1383 on a terminal: the reminder is typed **on the same line** as the message, since a newline
/// submits the prompt, and the mirror strips it back out of the transcript (`human_input.rs`).
#[tokio::test]
async fn a_pinned_reply_language_is_typed_on_the_messages_own_line() {
    let h = harness(true).await;
    let alice = h.ctx_for("a", "alice");
    let mut command = session_input("alice", "继续");
    if let ClientCommand::SessionInput(input) = &mut command {
        input.reply_language = Some("Simplified Chinese".to_string());
    }
    h.manager.handle(command, &alice).await;
    let sent = h.adapter.sent();
    assert_eq!(sent.len(), 1);
    assert!(
        sent[0].starts_with("继续 <reply-language>Reply in Simplified Chinese,"),
        "{}",
        sent[0]
    );
    assert!(
        !sent[0].contains('\n'),
        "a newline would submit the prompt early: {}",
        sent[0]
    );
    h.manager.stop_all().await;
}
