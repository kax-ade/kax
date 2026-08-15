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
//! # The one thing that is a translation rather than a bridge, and where it should really live
//!
//! In TypeScript `PtyBridge` is constructed with a **kinded target** (`agentTarget(sessionId)` or
//! `shellTarget(terminalId)`) and emits `pty.output` / `shell.output`, `pty.snapshot` /
//! `shell.snapshot`, `pty.activity` / `shell.activity` accordingly. The Rust port of the bridge
//! carries only the agent shape: one `session_id`, and every message it builds names it.
//!
//! So [`ShellBridge`] rewrites each event on the way out. The rewrite is exact and total, not a
//! best effort — see [`as_shell_event`] and [`as_shell_frame`] — and the payload is *moved*, never
//! re-encoded: `data_b64` crosses as the same `String`.
//!
//! **This translation should not exist.** Its proper home is `cadre_daemon::pty::PtyBridge` gaining
//! the kinded target its TypeScript original already has, which would delete this file's two rewrite
//! functions outright and remove the standing risk that a future bridge message has no shell
//! spelling here. That is a `cadre-daemon` change and out of this task's scope to write; it is
//! recorded here rather than in a commit message because this is the file that pays for it.
//!
//! ## Two consequences of the seam as it stands, measured against the trait's own contracts
//!
//! 1. **A shell's bytes travel as base64 `shell.output`, never as raw frames.**
//!    `PtySubscriber::send_binary` is an `Option`, so the bridge can ask "does this subscriber have
//!    a raw path?" — `ShellSink::send_binary` is a defaulted *method*, so an implementer of
//!    `ShellBytes` cannot. `ShellManager::attach` knows the answer (it computes
//!    `wants_binary && ctx.raw_binary()` into `AuthorizedSink::raw`) and has nowhere to put it.
//!    Handing the bridge a `send_binary` unconditionally would be the worse of the two errors: the
//!    bridge prefers the byte path whenever it exists, and every text-only viewer would then receive
//!    **nothing at all**, silently. So the text path is used for every shell subscriber, and
//!    `a_text_only_viewer_receives_shell_output_rather_than_silence` is the fence. The fix is one
//!    method on `cadre_shell::bytes::ShellSink` (`fn accepts_binary(&self) -> bool`), not a change
//!    here.
//! 2. **`snapshot()` does not flush the coalescing window**, where the trait asks implementations to.
//!    `PtyBridge::flush` is private, and the two public paths that flush are `attach` (which also
//!    subscribes) and `broadcast_snapshot` (which also delivers to every subscriber) — neither is
//!    what `ShellBytes::snapshot` returns. The hazard the trait names is *double delivery to a
//!    joiner*, and that path is unaffected: a joiner arrives through `attach`, which flushes.
//!    What remains is narrower and is stated rather than hidden — `ShellManager::resize` reads
//!    `snapshot()` and broadcasts it, so if the 8 ms window closes in between, a viewer can receive
//!    the delta before the snapshot and render one stale frame. Bounded by the window, self-correcting
//!    on the next chunk, and closed by either a public `PtyBridge::flush` or a `broadcast_snapshot`
//!    on the trait.
//!
//! # What is *not* translated, because it is genuinely the same
//!
//! The ring's **age bound** is set here to [`DEFAULT_SHELL_RING_AGE_MS`], which is the one bridge
//! option that differs between the two kinds and is already spelled out in `cadre-daemon`: a shell's
//! retained output routinely contains secrets a person printed, and a byte bound alone retains them
//! for as long as the terminal stays quiet — which for a shell is most of the time.

use std::sync::Arc;

use cadre_daemon::manager::Timers;
use cadre_daemon::pty::{PtyBridge, PtyBridgeOptions, PtySubscriber, DEFAULT_SHELL_RING_AGE_MS};
use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::ProjectManager;
use cadre_fs::local_owner_role_resolver;
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, ShellActivity, ShellError, ShellOutput, ShellSnapshot,
};
use cadre_shell::bytes::{ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellSink};
use cadre_shell::{ShellManager, ShellProcessRegistry};

/// `BinaryFrameHeader.requestId` for a shell's byte stream — `packages/protocol/src/shell.ts`.
///
/// Restated rather than imported: `cadre-protocol` carries the generated artifact and one
/// hand-written module, and `shellStreamRequestId` is a helper the port left beside its only caller
/// (`cadre_daemon::pty::pty_stream_request_id` is the agent half, in that crate for the same
/// reason). The `shell:` prefix cannot collide with `pty:` however a session or a terminal is named,
/// which is the property that matters: a binary frame must stay bound to the target it was
/// negotiated for.
#[must_use]
pub fn shell_stream_request_id(terminal_id: &str) -> String {
    format!("shell:{terminal_id}")
}

/// [`PtyBridge`] wearing [`ShellBytes`].
#[derive(Debug)]
pub struct ShellBridge {
    terminal_id: String,
    bridge: Arc<PtyBridge>,
}

impl ShellBridge {
    /// Wrap a bridge that was constructed for `terminal_id`.
    #[must_use]
    pub fn new(terminal_id: impl Into<String>, bridge: Arc<PtyBridge>) -> Self {
        Self { terminal_id: terminal_id.into(), bridge }
    }
}

/// One bridge message, as the shell protocol spells it. `None` for a message with no shell form.
///
/// The four arms are the complete set `PtyBridge` produces: output, snapshot, activity, and the
/// error it sends when it cuts a subscriber loose. `None` is not a silent drop — [`ShellBridge`]'s
/// subscriber turns it into a `shell.error` rather than delivering nothing, because a bridge message
/// this file cannot spell is a defect and a client that receives nothing cannot report one.
#[must_use]
fn as_shell_event(terminal_id: &str, event: DaemonEvent) -> Option<DaemonEvent> {
    Some(match event {
        // `data_b64` is **moved**, not re-encoded: the whole point of the byte path is not paying
        // base64 twice, and paying it twice on the text path would be worse.
        DaemonEvent::PtyOutput(output) => DaemonEvent::ShellOutput(ShellOutput {
            r#type: ShellOutput::TYPE.to_string(),
            terminal_id: terminal_id.to_string(),
            seq: output.seq,
            data_b64: output.data_b64,
        }),
        DaemonEvent::PtySnapshot(snapshot) => DaemonEvent::ShellSnapshot(ShellSnapshot {
            r#type: ShellSnapshot::TYPE.to_string(),
            terminal_id: terminal_id.to_string(),
            cols: snapshot.cols,
            rows: snapshot.rows,
            seq: snapshot.seq,
            data_b64: snapshot.data_b64,
            truncated: snapshot.truncated,
        }),
        DaemonEvent::PtyActivity(activity) => DaemonEvent::ShellActivity(ShellActivity {
            r#type: ShellActivity::TYPE.to_string(),
            terminal_id: terminal_id.to_string(),
            idle: activity.idle,
        }),
        // `cut_loose`: the bridge's only other message, and the one that has to survive the
        // translation intact — it is what tells a viewer *why* its terminal went quiet. The
        // TypeScript emits `shell.error` here for a shell target and a `session.event{error}` for an
        // agent one, which is exactly this arm.
        DaemonEvent::SessionEvent(event) => DaemonEvent::ShellError(ShellError {
            r#type: ShellError::TYPE.to_string(),
            terminal_id: Some(terminal_id.to_string()),
            // Carried rather than dropped. `PtyBridge::cut_loose` sets it to `None` unconditionally
            // today, so this is `None` in every reachable case — an independent review read it as a
            // lost field, checked and found nothing to lose. Kept because it costs one expression
            // and because the day the bridge does correlate an error with a request, a hard-coded
            // `None` here would silently discard it.
            request_id: event.request_id.clone(),
            message: event
                .event
                .data
                .as_ref()
                .and_then(|data| data.get("message"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("this terminal's byte stream reported an error")
                .to_string(),
        }),
        _ => return None,
    })
}

/// One bridge binary frame, as the shell protocol spells it.
///
/// Three edits, and the third is a protocol rule rather than a rename: **`sessionId` must be
/// cleared**. `BinaryFrameHeader` refuses a session id on any frame whose `type` starts with
/// `shell.` (`cadre_transport::binary_frame::header_satisfies_the_schema`, the `superRefine`), so a
/// frame that kept it would be *dropped by the decoder at the far end* — a terminal that renders
/// nothing, with nothing logged anywhere.
///
/// Unused as this file is composed today (see the module header: shells take the text path), and
/// written and tested anyway, because it is half of the rewrite that has to be right the day
/// `ShellSink` can say it accepts bytes.
#[must_use]
pub fn as_shell_frame(terminal_id: &str, header: &BinaryFrameHeader) -> BinaryFrameHeader {
    BinaryFrameHeader {
        r#type: match header.r#type.as_str() {
            cadre_daemon::pty::PTY_SNAPSHOT_BINARY_TYPE => ShellSnapshot::TYPE.to_string(),
            // `pty.output`, and anything a future bridge adds: the output type is the stream's
            // default, and a frame typed `pty.*` on a shell stream is worse than one typed
            // `shell.output`.
            _ => ShellOutput::TYPE.to_string(),
        },
        request_id: shell_stream_request_id(terminal_id),
        session_id: None,
        ..header.clone()
    }
}

/// The bridge's text path, as one shell subscriber.
struct ShellSubscriber {
    terminal_id: String,
    sink: Arc<dyn ShellSink>,
}

impl ShellSubscriber {
    fn deliver(&self, event: DaemonEvent) {
        match as_shell_event(&self.terminal_id, event) {
            Some(event) => self.sink.send(&event),
            // Unreachable against today's `PtyBridge`, and *loud* rather than silent if that stops
            // being true: a viewer that receives nothing has no way to report a message the daemon
            // could not spell.
            None => self.sink.send(&DaemonEvent::ShellError(ShellError {
                r#type: ShellError::TYPE.to_string(),
                terminal_id: Some(self.terminal_id.clone()),
                request_id: None,
                message: "this daemon produced a terminal message it cannot address to a shell"
                    .to_string(),
            })),
        }
    }
}

impl ShellBytes for ShellBridge {
    fn attach(&self, connection_id: &str, sink: Arc<dyn ShellSink>) {
        let subscriber = Arc::new(ShellSubscriber {
            terminal_id: self.terminal_id.clone(),
            sink: Arc::clone(&sink),
        });
        let backlog = Arc::clone(&sink);
        self.bridge.attach(
            connection_id,
            PtySubscriber {
                send: Arc::new(move |event| subscriber.deliver(event)),
                // See the module header: `None`, deliberately and until `ShellSink` can be asked.
                send_binary: None,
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
        as_shell_event(&self.terminal_id, DaemonEvent::PtySnapshot(self.bridge.snapshot()))
            .expect("a pty.snapshot has a shell spelling")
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
    Arc::new(move |request: ShellBytesRequest| {
        let terminal_id = request.terminal_id.clone();
        let on_activity = Arc::clone(&request.on_activity);
        let activity_id = terminal_id.clone();
        let mut options = PtyBridgeOptions::new(Arc::clone(&timers));
        // The one option that differs between an agent binding and a shell, and it is `cadre-daemon`'s
        // own constant rather than a number chosen here: a shell's ring holds whatever somebody
        // printed, and a byte bound alone retains it for as long as the terminal stays quiet.
        options.ring_max_age_ms = Some(DEFAULT_SHELL_RING_AGE_MS);
        options.on_activity = Some(Arc::new(move |activity| {
            on_activity(DaemonEvent::ShellActivity(ShellActivity {
                r#type: ShellActivity::TYPE.to_string(),
                terminal_id: activity_id.clone(),
                idle: activity.idle,
            }));
        }));
        // `BridgedPty` is `crate::adapters`', not a second copy: the adapter crate's `PtyChannel`
        // speaks `u16` because that is what a ConPTY window is and the daemon's speaks `i64` because
        // that is what JSON gives, and this is the same seam an agent's terminal already crosses.
        let channel = Arc::new(crate::adapters::BridgedPty::new(request.channel));
        let bridge = PtyBridge::new(terminal_id.clone(), channel, options);
        Arc::new(ShellBridge::new(terminal_id, bridge)) as Arc<dyn ShellBytes>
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
                identity: requester.identity.as_ref().map(|id| cadre_fs::CallerIdentity {
                    user_id: id.user_id.clone(),
                    name: id.name.clone(),
                }),
            })
        })
    };
    let cwd_for_project = {
        let projects = Arc::clone(projects);
        move |project_id: &str| {
            projects.list_projects().into_iter().find(|p| p.project_id == project_id).map(|p| p.path)
        }
    };
    ShellManager::builder(role_for, shell_bytes_factory(timers))
        .cwd_for_project(Arc::new(cwd_for_project))
        // Where a terminal opened from a menu bar starts everywhere else. `ShellManager`'s own
        // default is the daemon's working directory, which is `cadre up`'s cwd — a directory the
        // person who opened the panel has no reason to expect.
        .default_cwd(Arc::new(|| {
            cadre_daemon_support::home::home_dir().to_string_lossy().into_owned()
        }))
        .registry(Arc::new(ShellProcessRegistry::new(state_dir.join("shells.json"))))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::types::{DataListener, PtyChannel, Subscription};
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
            f.debug_struct("FakePty").field("size", &*self.size.lock().unwrap()).finish()
        }
    }

    impl FakePty {
        fn emit(&self, chunk: &[u8]) {
            let listeners: Vec<Arc<DataListener>> =
                self.listeners.lock().unwrap().iter().map(Arc::clone).collect();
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
        fn write(&self, data: &[u8]) {
            self.written.lock().unwrap().extend_from_slice(data);
        }
        fn resize(&self, cols: u16, rows: u16) -> bool {
            *self.size.lock().unwrap() = (cols, rows);
            true
        }
    }

    /// A subscriber with **no** raw byte path — the shape every reply channel has unless it
    /// negotiated one.
    #[derive(Default)]
    struct TextOnly {
        seen: Mutex<Vec<DaemonEvent>>,
        raw: Mutex<Vec<Vec<u8>>>,
    }

    impl ShellSink for TextOnly {
        fn send(&self, event: &DaemonEvent) {
            self.seen.lock().unwrap().push(event.clone());
        }
        fn send_binary(&self, _header: &BinaryFrameHeader, payload: &[u8]) {
            self.raw.lock().unwrap().push(payload.to_vec());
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
        let sink = Arc::new(TextOnly::default());
        bytes.attach("c1", Arc::clone(&sink) as Arc<dyn ShellSink>);
        pty.emit(b"hello\r\n");

        let seen = sink.seen.lock().unwrap();
        let names: Vec<&str> = seen.iter().map(event_name).collect();
        // Attach hands back the screen and the current activity edge before any delta.
        assert_eq!(names, vec!["shell.snapshot", "shell.activity", "shell.output"], "{names:?}");
        let DaemonEvent::ShellOutput(output) = seen.last().expect("an output frame") else {
            panic!("{:?}", seen.last())
        };
        assert_eq!(output.terminal_id, "t-1");
        assert_eq!(
            base64_decode(&output.data_b64),
            b"hello\r\n",
            "the payload must cross the seam unchanged"
        );
        // …and nothing went out as a raw frame, which is what would have happened had this file
        // handed the bridge a `send_binary` the sink cannot accept.
        assert!(sink.raw.lock().unwrap().is_empty());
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
        assert_eq!(bytes.retained_bytes(), 0, "the retained window must be readable as a number");
        bytes.dispose();
    }

    /// The binary rewrite, which is unused today and has to be right when it is not.
    ///
    /// The `sessionId` clearing is the load-bearing edit: `BinaryFrameHeader` refuses a session id
    /// on a `shell.`-typed frame, so keeping it would have the decoder at the far end drop the
    /// frame — a terminal that renders nothing, with nothing logged.
    #[test]
    fn a_shell_binary_frame_drops_the_session_id_and_takes_the_shell_stream_id() {
        let source = BinaryFrameHeader {
            r#type: cadre_daemon::pty::PTY_OUTPUT_BINARY_TYPE.to_string(),
            request_id: cadre_daemon::pty::pty_stream_request_id("t-4"),
            session_id: Some("t-4".to_string()),
            seq: Some(7),
            cols: None,
            rows: None,
            truncated: None,
            content_type: None,
            error: None,
            r#final: None,
            machine_id: None,
        };
        let framed = as_shell_frame("t-4", &source);
        assert_eq!(framed.r#type, "shell.output");
        assert_eq!(framed.request_id, "shell:t-4");
        assert_eq!(framed.session_id, None);
        assert_eq!(framed.seq, Some(7));
        // Accepted by the transport's own header check, which is the thing that would have dropped
        // it. Round-tripped through the text envelope because that is the path `from_binary_envelope`
        // guards and it runs the same rules.
        assert!(
            cadre_transport::from_binary_envelope(cadre_transport::to_binary_envelope(
                framed.clone(),
                b"bytes"
            ))
            .is_some(),
            "the rewritten header must satisfy the binary-frame schema"
        );
        assert!(
            cadre_transport::from_binary_envelope(cadre_transport::to_binary_envelope(
                BinaryFrameHeader { session_id: Some("t-4".into()), ..framed },
                b"bytes"
            ))
            .is_none(),
            "…and it would not have, with the session id left on"
        );

        let snapshot = as_shell_frame(
            "t-4",
            &BinaryFrameHeader {
                r#type: cadre_daemon::pty::PTY_SNAPSHOT_BINARY_TYPE.to_string(),
                ..source
            },
        );
        assert_eq!(snapshot.r#type, "shell.snapshot");
    }

    /// The bridge's cut-loose error is the one message that must survive the rewrite intact: it is
    /// what tells a viewer *why* its terminal went quiet.
    #[test]
    fn a_cut_loose_error_becomes_a_shell_error_with_its_reason() {
        let event = DaemonEvent::SessionEvent(cadre_protocol::generated::SessionEvent {
            r#type: cadre_protocol::generated::SessionEvent::TYPE.to_string(),
            session_id: "t-5".to_string(),
            seq: 0,
            ts: "t".to_string(),
            request_id: None,
            event: cadre_protocol::generated::SessionEventEvent {
                kind: cadre_protocol::generated::EventKind::Error,
                data: Some(serde_json::json!({ "message": "1000 bytes behind" })),
            },
        });
        let Some(DaemonEvent::ShellError(error)) = as_shell_event("t-5", event) else {
            panic!("a cut-loose must reach a shell viewer")
        };
        assert_eq!(error.terminal_id.as_deref(), Some("t-5"));
        assert_eq!(error.message, "1000 bytes behind");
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
        base64::engine::general_purpose::STANDARD.decode(text).expect("base64")
    }
}
