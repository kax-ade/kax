//! `shell.*`, wired — and the **byte-path seam** `cadre-shell` deliberately left open.
//!
//! # Why the adapter is here and not in either crate
//!
//! `cadre_shell::bytes::ShellBytes` is a trait with no implementation, and its header says why: the
//! coalescing window, the backpressure policy and the ring's byte-and-age bound are *shared with the
//! agent PTY path*, so a copy inside a shell-only crate would fork three mechanisms whose whole
//! value is that there is one of each. `cadre_daemon::pty::PtyBridge` is that one implementation.
//!
//! The two crates cannot see each other, and both refuse the edge on purpose: `cadre-daemon`'s
//! manifest keeps the arbitration core free of vendor and feature crates (it declares its own
//! `PtyChannel` rather than depend on `cadre-adapter`), and `cadre-shell` depends on
//! `cadre-adapter`/`cadre-transport` and not on the session state machine. Adding either edge to
//! join them would be a bigger change than the join. So the adapter is here, in the one crate that
//! already holds both — the same place, and the same reason, as [`crate::adapters::BridgedAdapter`]
//! and `daemon.rs`'s `BridgedLiveness`. `lib.rs` calls this class of defect a *seam mismatch*, and
//! it is the only defect class a composition root is uniquely able to see.
//!
//! # This file used to translate, and no longer does
//!
//! It once rewrote every bridge message on the way out — `pty.output` into `shell.output`, and a
//! binary header's `sessionId` off — because `PtyBridge` carried only the agent shape. It does not
//! any more: `cadre_daemon::pty::PtyTarget` is the kinded target the TypeScript original always had,
//! so the bridge spells its own messages and this file constructs it with
//! [`PtyTarget::shell`](cadre_daemon::pty::PtyTarget::shell) and adapts nothing but *shapes* —
//! `ShellSink` to `PtySubscriber`, `u16` geometry to `i64`. The two rewrite functions and the
//! `ShellSubscriber` that used them are gone, along with the standing risk that a future bridge
//! message had no shell spelling here.
//!
//! What remains is a genuine adapter, and the two contracts it has to get right are:
//!
//! 1. **`ShellSink` is asked whether it accepts bytes, and only then given a byte path.**
//!    `PtySubscriber::send_binary` is an `Option` and the bridge *prefers* the byte path wherever
//!    one exists, so handing it an unconditional sender would leave every text-only viewer receiving
//!    nothing at all, silently. `ShellSink::accepts_binary` is what makes the question answerable;
//!    `a_text_only_viewer_receives_shell_output_rather_than_silence` and
//!    `a_binary_viewer_receives_a_raw_frame_the_transport_will_actually_carry` are the two fences,
//!    and they have to pass *together* — either alone is satisfiable by getting the other wrong.
//! 2. **`snapshot()` flushes**, which is what [`ShellBytes::snapshot`] asks of an implementation and
//!    what `PtyBridge::snapshot` deliberately does not do on its own (a refused `pty.resize` answers
//!    with the screen as it is rather than forcing a frame out of the coalescer). So the flush is
//!    asked for explicitly, through `PtyBridge::flush_pending`. Without it `ShellManager::resize`
//!    would broadcast a screen missing whatever the 8 ms window was holding, and every viewer would
//!    render one frame stale until the delta landed on top of it.
//!
//! # What is *not* translated, because it is genuinely the same
//!
//! The ring's **age bound** is set here to [`DEFAULT_SHELL_RING_AGE_MS`], which is the one bridge
//! option that differs between the two kinds and is already spelled out in `cadre-daemon`: a shell's
//! retained output routinely contains secrets a person printed, and a byte bound alone retains them
//! for as long as the terminal stays quiet — which for a shell is most of the time.

use std::sync::Arc;

use cadre_daemon::manager::Timers;
use cadre_daemon::pty::{
    BinarySender, PtyBridge, PtyBridgeOptions, PtySubscriber, PtyTarget, DEFAULT_SHELL_RING_AGE_MS,
};
use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::ProjectManager;
use cadre_fs::local_owner_role_resolver;
use cadre_protocol::generated::DaemonEvent;
use cadre_shell::bytes::{ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellSink};
use cadre_shell::{ShellManager, ShellProcessRegistry};

/// [`PtyBridge`] wearing [`ShellBytes`].
///
/// Holds no terminal id of its own: the bridge's [`PtyTarget`] is the single place a shell's
/// addressing lives, and a copy here would be a second one to keep in step.
#[derive(Debug)]
pub struct ShellBridge {
    bridge: Arc<PtyBridge>,
}

impl ShellBridge {
    /// Build the bridge as well as wrap it, so that **an agent-kinded one is unconstructible here**.
    ///
    /// Taking a ready `Arc<PtyBridge>` was the obvious signature and it is the wrong one: an
    /// independent review pointed out that `PtyBridge::new("t-1", …)` compiles and yields an *agent*
    /// bridge (that is what `From<&str> for PtyTarget` means), so a `ShellBridge` wrapped around one
    /// would emit `pty.output` naming a session that does not exist — and nothing in the type would
    /// say so. Kinding here instead makes the mistake unrepresentable rather than documented, which
    /// is the same argument `PtyTarget` itself rests on.
    #[must_use]
    pub fn new(
        terminal_id: impl Into<String>,
        channel: Arc<dyn cadre_daemon::PtyChannel>,
        options: PtyBridgeOptions,
    ) -> Self {
        Self {
            bridge: PtyBridge::new(PtyTarget::shell(terminal_id), channel, options),
        }
    }
}

impl ShellBytes for ShellBridge {
    fn attach(&self, connection_id: &str, sink: Arc<dyn ShellSink>) {
        let text = Arc::clone(&sink);
        let raw = Arc::clone(&sink);
        let backlog = Arc::clone(&sink);
        self.bridge.attach(
            connection_id,
            PtySubscriber {
                send: Arc::new(move |event| text.send(&event)),
                // **Asked, never assumed.** The bridge prefers this path wherever it exists, so a
                // sender handed over unconditionally would make every text-only viewer silent.
                send_binary: sink.accepts_binary().then(|| {
                    Arc::new(move |header, payload: Vec<u8>| raw.send_binary(&header, &payload))
                        as BinarySender
                }),
                // `0` for a channel that cannot say, which is what `backlog_of` already substitutes
                // for an absent probe — so this is the same policy, not a stricter one.
                buffered_bytes: Some(Arc::new(move || backlog.buffered_bytes().unwrap_or(0))),
            },
        );
    }

    fn detach(&self, connection_id: &str) {
        self.bridge.detach(connection_id);
    }

    fn write(&self, data: &[u8]) {
        self.bridge.write(data);
    }

    fn resize(&self, cols: u16, rows: u16) {
        // The bridge answers whether the channel actually resized. `ShellBytes::resize` returns
        // nothing, so the answer is dropped here rather than at the manager — and dropping it is
        // right for a shell: `ShellManager::resize` broadcasts the snapshot afterwards, which
        // reports the size the terminal *has*, so a channel that declined the resize is described
        // accurately without a second code path.
        let _ = self.bridge.resize(i64::from(cols), i64::from(rows));
    }

    fn snapshot(&self) -> DaemonEvent {
        // The flush the trait asks for, asked for explicitly — see the module header. It delivers
        // the pending batch to the subscribers that exist now *and* puts it in the ring, so the
        // snapshot below repeats a screen they have already seen rather than adding bytes they have
        // not: the double-delivery hazard is not reopened.
        self.bridge.flush_pending();
        self.bridge.snapshot()
    }

    fn cols(&self) -> u16 {
        clamp_axis(self.bridge.cols())
    }

    fn rows(&self) -> u16 {
        clamp_axis(self.bridge.rows())
    }

    fn dispose(&self) {
        // Flushes first, which is the ordering rule `ShellBytes::dispose` states and the manager
        // depends on: for a shell the pending batch is usually the last line of the command that
        // just ended, and a client may tear its panel down the instant it sees `shell.closed`.
        // `PtyBridge::dispose` flushes *before* setting its disposed flag, precisely so the flush is
        // not refused by its own guard — the two contracts already agree.
        self.bridge.dispose();
    }

    fn clear_ring(&self) {
        self.bridge.clear_ring();
    }

    fn retained_bytes(&self) -> u64 {
        self.bridge.retained_bytes() as u64
    }
}

/// A bridge dimension as a terminal one. Never `0`: `PtyBridge` already substitutes 80x24 for a
/// channel with no size, and a `0` would describe a terminal one column wide.
fn clamp_axis(value: i64) -> u16 {
    u16::try_from(value.clamp(1, i64::from(u16::MAX))).unwrap_or(u16::MAX)
}

/// Build one terminal's byte path: a real [`PtyBridge`] over the shell's PTY.
///
/// `timers` is the manager's own injected scheduler, so a shell's coalescing window and a session's
/// run on the same clock — two schedulers would be two answers to "how long may a burst accumulate".
#[must_use]
pub fn shell_bytes_factory(timers: Arc<dyn Timers>) -> ShellBytesFactory {
    bytes_factory(timers, Some(DEFAULT_SHELL_RING_AGE_MS))
}

fn bytes_factory(timers: Arc<dyn Timers>, max_age: Option<i64>) -> ShellBytesFactory {
    Arc::new(move |request: ShellBytesRequest| {
        let mut options = PtyBridgeOptions::new(Arc::clone(&timers));
        // The one option that differs between an agent binding and a shell, and it is `cadre-daemon`'s
        // own constant rather than a number chosen here: a shell's ring holds whatever somebody
        // printed, and a byte bound alone retains it for as long as the terminal stays quiet.
        options.ring_max_age_ms = max_age;
        // Handed straight through — not wrapped, not rebuilt. The two are the *same* type
        // (`Arc<dyn Fn(DaemonEvent)>`) now that the bridge's edge is kinded: it has already spelled
        // this a `shell.activity` addressed to this terminal, so there is nothing left to do to it.
        options.on_activity = Some(request.on_activity);
        // `BridgedPty` is `crate::adapters`', not a second copy: the adapter crate's `PtyChannel`
        // speaks `u16` because that is what a ConPTY window is and the daemon's speaks `i64` because
        // that is what JSON gives, and this is the same seam an agent's terminal already crosses.
        let channel = Arc::new(crate::adapters::BridgedPty::new(request.channel));
        // Kinded inside `ShellBridge::new`, which is the only way to build one — see its comment.
        Arc::new(ShellBridge::new(request.terminal_id, channel, options)) as Arc<dyn ShellBytes>
    })
}

/// The daemon's `shell.*` handler.
///
/// The role resolver is deliberately the **same** one the filesystem uses, and deliberately **not**
/// the locality check: `ShellManager` requires both an owner-role principal *and* a server-verified
/// local transport (`ReplyContext::local`, set from the accepted socket), so a relay principal that
/// has been shared this machine as `owner` still cannot open a terminal on it. Two facts, two
/// sources — the share table here, the peer address there.
#[must_use]
pub fn create_shell_manager(
    projects: &Arc<ProjectManager>,
    manager: &SessionManager,
    state_dir: &std::path::Path,
    timers: Arc<dyn Timers>,
) -> ShellManager {
    // **One rule, one implementation.** `cadre_fs::local_owner_role_resolver` is the rule — a
    // non-relay connection is this machine's own user and gets `owner`, a relay principal gets
    // whatever the share table says and nothing by default — and `cadre-shell` spells a requester
    // differently (it carries `local`, which the filesystem authorizer has no use for and the shell
    // authorizer checks separately). Re-typing the rule for the second shape is how the two would
    // eventually disagree about who a stranger is, so the shape is converted and the rule is called.
    let role_for: cadre_shell::ShellRoleResolver = {
        let manager = manager.clone();
        let rule = local_owner_role_resolver(move |user_id| manager.machine_role_for(user_id));
        Arc::new(move |requester: &cadre_shell::ShellRequester| {
            rule(&cadre_fs::FsRequester {
                connection_id: requester.connection_id.clone(),
                identity: requester
                    .identity
                    .as_ref()
                    .map(|id| cadre_fs::CallerIdentity {
                        user_id: id.user_id.clone(),
                        name: id.name.clone(),
                    }),
            })
        })
    };
    let cwd_for_project = {
        let projects = Arc::clone(projects);
        move |project_id: &str| {
            projects
                .list_projects()
                .into_iter()
                .find(|p| p.project_id == project_id)
                .map(|p| p.path)
        }
    };
    let registry = Arc::new(ShellProcessRegistry::new(state_dir.join("shells.json")));
    let auth = cadre_shell::ShellAuthorizerDeps {
        role_for: Arc::clone(&role_for),
        is_elevated: Arc::new(|| {
            static HOST_IS_ELEVATED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
            *HOST_IS_ELEVATED.get_or_init(|| {
                cadre_adapter::pty::is_elevated(
                    cadre_adapter::path_search::Platform::host(),
                    &std::env::vars().collect(),
                    &cadre_adapter::pty::shell::can_list_dir,
                )
            })
        }),
    };
    let resolve = {
        let manager = manager.clone();
        Arc::new(move |id: &str, user: &str| manager.reply_command_target(id, user))
    };
    let report = {
        let manager = manager.clone();
        Arc::new(
            move |info: cadre_protocol::generated::ReplyCommandInfo,
                  epoch: u64,
                  output: String,
                  ctx: Arc<cadre_transport::ReplyContext>,
                  identity: cadre_transport::CallerIdentity| {
                let manager = manager.clone();
                tokio::spawn(async move {
                    // Keep the tail bounded independently of the terminal's screen ring.
                    let tail: String = output
                        .chars()
                        .rev()
                        .take(16384)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    let text = format!(
                        "Command result (explicitly run by the user):\n{}",
                        serde_json::json!({
                            "command": info.command, "cwd": info.cwd, "exitCode": info.exit_code,
                            "outputTail": tail, "outputIsRetainedTail": true, "outputCharacterLimit": 16384,
                        })
                    );
                    let for_reply = Arc::clone(&ctx);
                    let identity = Some(cadre_protocol::generated::Viewer {
                        user_id: identity.user_id,
                        name: identity.name,
                        avatar: None,
                    });
                    let reply = cadre_daemon::ReplyContext {
                        connection_id: ctx.connection_id().into(),
                        identity,
                        binding_id: None,
                        local: true,
                        reply: Arc::new(move |event| for_reply.reply(&event)),
                    };
                    manager
                        .submit_reply_command_result(
                            &info.session_id,
                            &info.run_id,
                            epoch,
                            text,
                            &reply,
                        )
                        .await;
                });
            },
        )
    };
    let commands = cadre_shell::reply_commands::ReplyCommands::new(
        auth,
        bytes_factory(Arc::clone(&timers), None),
        resolve,
        report,
        Arc::clone(&registry),
    );
    let shells = ShellManager::builder(role_for, shell_bytes_factory(timers))
        .cwd_for_project(Arc::new(cwd_for_project))
        // Where a terminal opened from a menu bar starts everywhere else. `ShellManager`'s own
        // default is the daemon's working directory, which is `cadre up`'s cwd — a directory the
        // person who opened the panel has no reason to expect.
        .default_cwd(Arc::new(|| {
            cadre_daemon_support::home::home_dir()
                .to_string_lossy()
                .into_owned()
        }))
        .registry(registry)
        .build();
    shells.set_reply_commands(commands);
    shells
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::types::{DataListener, PtyChannel, Subscription};
    use cadre_protocol::generated::BinaryFrameHeader;
    use std::sync::Mutex;

    /// A PTY that is a pipe: whatever a test writes into it arrives at the bridge.
    #[derive(Default)]
    struct FakePty {
        listeners: Mutex<Vec<Arc<DataListener>>>,
        written: Mutex<Vec<u8>>,
        size: Mutex<(u16, u16)>,
    }

    // `cadre_adapter::PtyChannel` requires `Debug` and `cadre_daemon::PtyChannel` does not — one
    // more place the two shapes differ, and the reason `BridgedPty` exists at all.
    impl std::fmt::Debug for FakePty {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("FakePty")
                .field("size", &*self.size.lock().unwrap())
                .finish()
        }
    }

    impl FakePty {
        fn emit(&self, chunk: &[u8]) {
            let listeners: Vec<Arc<DataListener>> = self
                .listeners
                .lock()
                .unwrap()
                .iter()
                .map(Arc::clone)
                .collect();
            for listener in listeners {
                listener(chunk);
            }
        }
    }

    impl PtyChannel for FakePty {
        fn cols(&self) -> u16 {
            self.size.lock().unwrap().0
        }
        fn rows(&self) -> u16 {
            self.size.lock().unwrap().1
        }
        fn pid(&self) -> u32 {
            4242
        }
        fn on_data(&self, listener: DataListener) -> Subscription {
            self.listeners.lock().unwrap().push(Arc::new(listener));
            Subscription::new(|| {})
        }
        fn write(&self, data: &[u8]) -> bool {
            self.written.lock().unwrap().extend_from_slice(data);
            true
        }
        fn resize(&self, cols: u16, rows: u16) -> bool {
            *self.size.lock().unwrap() = (cols, rows);
            true
        }
    }

    /// One connection's inbox. `accepts_binary` is the negotiation `ShellManager::attach` performs
    /// and stores in `AuthorizedSink::raw` — a `false` here is the shape every reply channel has
    /// unless it asked for bytes *and* the transport carries them raw.
    #[derive(Default)]
    struct Viewer {
        accepts_binary: bool,
        seen: Mutex<Vec<DaemonEvent>>,
        raw: Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>,
    }

    impl Viewer {
        fn text_only() -> Arc<Self> {
            Arc::new(Self::default())
        }
        fn binary() -> Arc<Self> {
            Arc::new(Self {
                accepts_binary: true,
                ..Self::default()
            })
        }
    }

    impl ShellSink for Viewer {
        fn send(&self, event: &DaemonEvent) {
            self.seen.lock().unwrap().push(event.clone());
        }
        fn accepts_binary(&self) -> bool {
            self.accepts_binary
        }
        // Recorded unconditionally, on purpose: a bridge that sent a frame to a sink that said `no`
        // must be caught here rather than absorbed by a guard this test wrote.
        fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
            self.raw
                .lock()
                .unwrap()
                .push((header.clone(), payload.to_vec()));
        }
    }

    fn bridge_over(pty: &Arc<FakePty>, terminal_id: &str) -> Arc<dyn ShellBytes> {
        let (tx, _rx) = std::sync::mpsc::channel::<DaemonEvent>();
        let tx = Mutex::new(tx);
        shell_bytes_factory(Arc::new(cadre_daemon::manager::TokioTimers))(ShellBytesRequest {
            terminal_id: terminal_id.to_string(),
            channel: Arc::clone(pty) as Arc<dyn PtyChannel>,
            on_activity: Arc::new(move |event| {
                let _ = tx.lock().unwrap().send(event);
            }),
        })
    }

    /// **The seam, end to end**: bytes written to a real `PtyBridge` reach a shell subscriber as
    /// `shell.output` addressed to a terminal — not as `pty.output` addressed to a session.
    ///
    /// A client branches on `type` before it reads anything else, so a `pty.output` on this stream
    /// is a terminal that renders nothing at all.
    #[tokio::test]
    async fn a_text_only_viewer_receives_shell_output_rather_than_silence() {
        let pty = Arc::new(FakePty::default());
        let bytes = bridge_over(&pty, "t-1");
        let sink = Viewer::text_only();
        bytes.attach("c1", Arc::clone(&sink) as Arc<dyn ShellSink>);
        pty.emit(b"hello\r\n");

        let seen = sink.seen.lock().unwrap();
        let names: Vec<&str> = seen.iter().map(event_name).collect();
        // Attach hands back the screen and the current activity edge before any delta.
        assert_eq!(
            names,
            vec!["shell.snapshot", "shell.activity", "shell.output"],
            "{names:?}"
        );
        let DaemonEvent::ShellOutput(output) = seen.last().expect("an output frame") else {
            panic!("{:?}", seen.last())
        };
        assert_eq!(output.terminal_id, "t-1");
        assert_eq!(
            base64_decode(&output.data_b64),
            b"hello\r\n",
            "the payload must cross the seam unchanged"
        );
        // …and nothing went out as a raw frame, which is what *would* happen if `attach` handed the
        // bridge a `send_binary` without asking: the bridge prefers the byte path wherever one
        // exists, so this viewer would receive nothing it can render.
        assert!(sink.raw.lock().unwrap().is_empty());
    }

    /// **The other half of the same negotiation**, and the two must pass together: a viewer that
    /// *did* negotiate bytes gets a raw frame the transport will actually carry.
    ///
    /// Either assertion alone is satisfiable by getting the other wrong — `send_binary: None` for
    /// everybody passes the text-only fence and fails this one; an unconditional sender passes this
    /// one and makes the text-only viewer silent.
    ///
    /// The header is checked against `cadre-transport`'s **real** schema rather than field by field,
    /// because the rule that matters is not a rename: `BinaryFrameHeader` refuses a `sessionId` on
    /// any `shell.`-typed frame, so a frame that kept one is dropped by the decoder at the far end —
    /// a terminal that renders nothing, with nothing logged anywhere.
    #[tokio::test]
    async fn a_binary_viewer_receives_a_raw_frame_the_transport_will_actually_carry() {
        let pty = Arc::new(FakePty::default());
        let bytes = bridge_over(&pty, "t-4");
        let sink = Viewer::binary();
        bytes.attach("c1", Arc::clone(&sink) as Arc<dyn ShellSink>);
        pty.emit(b"hello\r\n");

        let raw = sink.raw.lock().unwrap();
        // The snapshot at attach, then the delta — one stream, one requestId.
        let types: Vec<&str> = raw.iter().map(|(h, _)| h.r#type.as_str()).collect();
        assert_eq!(types, vec!["shell.snapshot", "shell.output"], "{types:?}");
        let (header, payload) = raw.last().expect("an output frame");
        assert_eq!(
            payload, b"hello\r\n",
            "the payload must cross raw, not base64"
        );
        assert_eq!(header.request_id, "shell:t-4");
        assert_eq!(header.session_id, None);
        // Accepted by the transport's own header check, which is the thing that would otherwise drop
        // it. Round-tripped through the envelope because that is the path `from_binary_envelope`
        // guards and it runs the same rules.
        assert!(
            cadre_transport::from_binary_envelope(cadre_transport::to_binary_envelope(
                header.clone(),
                payload
            ))
            .is_some(),
            "the frame must satisfy the binary-frame schema: {header:?}"
        );
        assert!(
            cadre_transport::from_binary_envelope(cadre_transport::to_binary_envelope(
                BinaryFrameHeader {
                    session_id: Some("t-4".into()),
                    ..header.clone()
                },
                payload
            ))
            .is_none(),
            "…and it would not have, with a session id left on"
        );
        // Nothing *encoded* on the text path: paying base64 for a subscriber that took the bytes is
        // exactly what the byte path avoids. The activity edge still rides it — there is no binary
        // spelling of a state change.
        let names: Vec<&str> = sink.seen.lock().unwrap().iter().map(event_name).collect();
        assert_eq!(names, vec!["shell.activity"], "{names:?}");
    }

    /// The snapshot is the screen, addressed to the terminal, with the geometry the channel has.
    #[tokio::test]
    async fn a_snapshot_is_a_shell_snapshot_carrying_the_live_geometry() {
        let pty = Arc::new(FakePty::default());
        *pty.size.lock().unwrap() = (120, 40);
        let bytes = bridge_over(&pty, "t-2");
        pty.emit(b"screen");
        assert_eq!((bytes.cols(), bytes.rows()), (120, 40));
        let DaemonEvent::ShellSnapshot(snapshot) = bytes.snapshot() else {
            panic!("a shell's snapshot must be a shell.snapshot")
        };
        assert_eq!(snapshot.terminal_id, "t-2");
        assert_eq!((snapshot.cols, snapshot.rows), (120, 40));
        assert_eq!(base64_decode(&snapshot.data_b64), b"screen");

        // Geometry is **read** rather than cached: a viewer that captured it at open would
        // letterbox every later frame against a size the child no longer has.
        bytes.resize(80, 24);
        assert_eq!((bytes.cols(), bytes.rows()), (80, 24));
        assert_eq!(*pty.size.lock().unwrap(), (80, 24));
    }

    /// `dispose` flushes, and `clear_ring` is what makes §7's "cleared on close" checkable.
    #[tokio::test]
    async fn dispose_flushes_and_the_ring_can_be_emptied() {
        let pty = Arc::new(FakePty::default());
        let bytes = bridge_over(&pty, "t-3");
        pty.emit(b"first");
        assert_eq!(bytes.retained_bytes(), 5);
        bytes.clear_ring();
        assert_eq!(
            bytes.retained_bytes(),
            0,
            "the retained window must be readable as a number"
        );
        bytes.dispose();
    }

    /// `ShellBytes::snapshot` must flush the coalescing window, which `PtyBridge::snapshot` does not
    /// do on its own — see the module header.
    ///
    /// `ShellManager::resize` reads this and broadcasts it. Without the flush a batch held by the
    /// 8 ms window is not in the ring, so every viewer is handed a screen missing the most recent
    /// bytes and renders one frame stale until the delta lands on top of it.
    #[tokio::test]
    async fn a_snapshot_flushes_the_window_so_a_resize_cannot_broadcast_a_stale_screen() {
        let pty = Arc::new(FakePty::default());
        let bytes = bridge_over(&pty, "t-5");
        let sink = Viewer::text_only();
        bytes.attach("c1", Arc::clone(&sink) as Arc<dyn ShellSink>);
        // The first chunk goes out immediately and opens the window; the second is held in it.
        pty.emit(b"first");
        pty.emit(b"held by the window");
        let DaemonEvent::ShellSnapshot(snapshot) = bytes.snapshot() else {
            panic!("a shell's snapshot must be a shell.snapshot")
        };
        let screen = String::from_utf8(base64_decode(&snapshot.data_b64)).expect("utf-8");
        assert!(screen.contains("held by the window"), "{screen:?}");
        // The flush *delivered* as well as retained, which is why the snapshot may contain the batch
        // without double-delivering it: this viewer had already seen it.
        let names: Vec<&str> = sink.seen.lock().unwrap().iter().map(event_name).collect();
        assert_eq!(
            names,
            vec![
                "shell.snapshot",
                "shell.activity",
                "shell.output",
                "shell.output"
            ],
            "{names:?}"
        );
    }

    fn event_name(event: &DaemonEvent) -> &'static str {
        match event {
            DaemonEvent::ShellOutput(_) => "shell.output",
            DaemonEvent::ShellSnapshot(_) => "shell.snapshot",
            DaemonEvent::ShellActivity(_) => "shell.activity",
            DaemonEvent::ShellError(_) => "shell.error",
            DaemonEvent::PtyOutput(_) => "pty.output",
            DaemonEvent::PtySnapshot(_) => "pty.snapshot",
            DaemonEvent::PtyActivity(_) => "pty.activity",
            _ => "other",
        }
    }

    fn base64_decode(text: &str) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .expect("base64")
    }

    /* ---------------------------------------------------------------- *
     * The composed authorizer: which refusal a real caller can hear
     * ---------------------------------------------------------------- */

    /// Everything one connection was told, and nothing else.
    #[derive(Default)]
    struct Wire(Mutex<Vec<DaemonEvent>>);

    impl cadre_transport::ReplyChannel for Wire {
        fn reply(&self, event: &DaemonEvent) {
            self.0.lock().unwrap().push(event.clone());
        }
    }

    impl Wire {
        /// The refusal messages, or the empty list if the caller was allowed.
        fn refusals(&self) -> Vec<String> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    DaemonEvent::ShellError(err) => Some(err.message.clone()),
                    _ => None,
                })
                .collect()
        }

        fn allowed(&self) -> bool {
            self.0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, DaemonEvent::ShellListResult(_)))
        }
    }

    /// `shell.list` from one connection, described by the two facts the authorizer separates.
    ///
    /// `shell.list` rather than `shell.open` on purpose: every operation consults
    /// [`cadre_shell::authorize_shell`] (that is §4's rule, and the reason `open` alone would be an
    /// approval bypass), so this reads the decision without spawning a process.
    fn ask(
        shells: &cadre_shell::ShellManager,
        connection_id: &str,
        user_id: &str,
        local: bool,
    ) -> Arc<Wire> {
        let wire = Arc::new(Wire::default());
        let ctx = Arc::new(cadre_transport::ReplyContext::new(
            connection_id.to_string(),
            local,
            Arc::clone(&wire) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        ctx.set_identity(cadre_transport::CallerIdentity {
            user_id: user_id.to_string(),
            name: user_id.to_string(),
        });
        assert!(
            shells.handle(
                &cadre_protocol::generated::ClientCommand::ShellList(
                    cadre_protocol::generated::ShellList {
                        r#type: cadre_protocol::generated::ShellList::TYPE.to_string(),
                        request_id: Some("r-1".to_string()),
                    }
                ),
                &ctx,
            ),
            "the shell manager declined to answer shell.list"
        );
        wire
    }

    /// **Which refusal each kind of caller actually hears from the daemon as composed here** — and
    /// therefore why the `role` refusal is not reachable over any transport this daemon answers.
    ///
    /// Issue #212 proposed recovering the deleted GUI test with a relay-authenticated client holding
    /// a share role below `owner`. This is the measurement that says what that client would hear,
    /// and it is **not** the role refusal: `authorize_shell` checks locality *before* role, every
    /// relay caller's server-measured `local` is false, so the relay principal is refused
    /// `not-local` and the role branch is never reached. Meanwhile the only caller whose role the
    /// share table is consulted for is one with a `relay:` connection id — an id only the relay
    /// path mints — so a loopback caller is `owner` whatever the share table says.
    ///
    /// The two facts together make the pair unsatisfiable in production: `role` needs a caller that
    /// is *both* server-verified local *and* relay-namespaced, and nothing can be both. (`shell.*`
    /// is not even routed over a relay binding — see `crate::host`'s header — which is the second
    /// independent reason.) So the role refusal lives in `cadre-shell`'s own tests, where the
    /// resolver is injected, and no end-to-end suite can provoke it.
    #[tokio::test]
    async fn a_relay_caller_is_refused_for_locality_and_a_local_one_is_owner_whatever_the_share_says(
    ) {
        let state_dir = std::env::temp_dir().join(format!(
            "cadred-shell-role-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&state_dir).expect("temp state dir");
        let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let projects = Arc::new(ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::new(cadre_vcs::VcsRegistry::new()),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    state_dir.join("state.json"),
                )),
                worktree_root: Some(state_dir.join("worktrees")),
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ));
        let shells = create_shell_manager(
            &projects,
            &manager,
            &state_dir,
            Arc::new(cadre_daemon::manager::TokioTimers),
        );

        // Measured once, up front, because it decides what *every* call below can observe. The
        // authorizer checks elevation before locality and role on purpose (see
        // `elevation_is_checked_first_because_it_is_the_only_reason_safe_to_state_to_anyone` in
        // `cadre-shell`), so on an elevated daemon - which is what GitHub's hosted Windows runner
        // is - all three callers hear "elevated" and the locality and role refusals are
        // unreachable. Those orderings are proven with an injected probe in `cadre-shell`'s own
        // tests; this composed test can only assert what the machine it runs on lets it see.
        let elevated = cadre_adapter::pty::is_elevated(
            cadre_adapter::path_search::Platform::host(),
            &std::env::vars().collect(),
            &cadre_adapter::pty::shell::can_list_dir,
        );
        let elevation_refusal =
            vec!["cadred is running elevated, so it will not open a terminal".to_string()];

        // The share table says this user is a collaborator on this machine — the very grant the
        // deleted test stood in for.
        manager.set_default_role("u-collab", cadre_protocol::generated::Role::Collaborator);

        // Over a loopback socket that grant is not consulted at all: the connection id is the
        // transport server's uuid, so `local_owner_role_resolver` answers `owner`. This is the
        // sentence "a local test connection is an owner by construction", as an assertion.
        let local = ask(
            &shells,
            "9f1c8f3e-0d2b-4a44-9a1e-2c0a5f6b7c8d",
            "u-collab",
            true,
        );
        // Whatever the machine, the one refusal that must never appear is the *locality* one: that
        // is this half of the claim, and it is what a role-or-locality regression would produce.
        assert!(
            !local
                .refusals()
                .iter()
                .any(|refusal| refusal.contains("local-only")),
            "a loopback caller was refused for locality: {:?}",
            local.refusals()
        );
        // `allowed()` only when the daemon is not elevated. An elevated `cadred` refuses every
        // terminal outright - a shell would inherit the elevation - and that is a fact about the
        // machine rather than about the rule measured here, so demanding `allowed()` fails on an
        // administrator's shell for a reason the test is not about. CI runs elevated, which is how
        // this shipped red. `tests/compose.rs` already draws the same distinction the same way.
        if elevated {
            // Both halves, because `all` over an empty list is vacuously true: an elevated daemon
            // that *allowed* the terminal would otherwise slip through the branch meant to tolerate
            // it. `compose.rs` panics on the same mismatch for the same reason.
            assert!(
                !local.allowed(),
                "an elevated daemon must refuse a terminal, not open one"
            );
            assert!(
                local
                    .refusals()
                    .iter()
                    .all(|refusal| refusal.to_lowercase().contains("elevat")),
                "an elevated daemon must refuse for that reason and no other: {:?}",
                local.refusals()
            );
        } else {
            assert!(
                local.allowed(),
                "a loopback collaborator was refused: {:?}",
                local.refusals()
            );
        }

        // The caller issue #212 proposed building a relay for, in its production shape. It is
        // refused — for **locality**, which is a different message from the one the deleted test
        // asserted, so a relay e2e would not have restored that test's claim.
        let relay = ask(&shells, "relay:m1:u-collab", "u-collab", false);
        assert_eq!(
            relay.refusals(),
            if elevated {
                elevation_refusal.clone()
            } else {
                vec![
                    "terminals are local-only in this release: this connection did not come from this machine"
                        .to_string()
                ]
            }
        );

        // The role rule *is* wired to the share table — this is the shape that proves it, and it is
        // also the shape no transport can produce: a `relay:` id whose socket the server measured as
        // local. Asserted so that a future resolver that stopped consulting the table (or dropped
        // the identity on the way through `create_shell_manager`'s conversion) is caught here rather
        // than silently granting every relay principal `owner`.
        let impossible = ask(&shells, "relay:m1:u-collab", "u-collab", true);
        assert_eq!(
            impossible.refusals(),
            if elevated {
                elevation_refusal
            } else {
                vec!["this caller's role does not permit a terminal on this machine".to_string()]
            }
        );

        let _ = std::fs::remove_dir_all(&state_dir);
    }
}
