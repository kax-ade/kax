//! The fence for the terminal channel: bytes from a **real `claude`** reaching a client through
//! `pty.attach`, and a keystroke going back the other way through `pty.input`.
//!
//! # What only this test can establish
//!
//! Every other test of this channel drives a `FakePty` — a fake this repository wrote, whose
//! `on_data` fires when the test says so and whose `write` records a `Vec<u8>`. None of them can
//! prove the two claims the channel actually rests on:
//!
//! - that a **real PTY**'s read loop, on its own OS thread with no async runtime attached, can drive
//!   this bridge at all. The coalescing window is scheduled from inside `on_data`, and `tokio::spawn`
//!   from a plain thread panics with "there is no reactor running" — a defect no fake can produce,
//!   because a fake emits on the test's own runtime thread.
//! - that the snapshot a late joiner receives is a coherent prefix of what a **real TUI** wrote,
//!   rather than of what a test wrote.
//!
//! # Running it
//!
//! ```sh
//! CADRE_CLAUDE_PATH='C:\path\to\claude.exe' \
//!   cargo test -p cadre-daemon --test live_terminal -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d because it launches a real, authenticated CLI.
//!
//! # Not running it is a failure, not a pass
//!
//! Reaching the macro below means somebody asked for `--ignored`, so a missing binary is a request
//! that could not be served. Printing `SKIPPED` and returning still reports `ok`, which is the
//! failure mode this repository has been bitten by repeatedly. `CADRE_PTY_LIVE=skip` is the
//! deliberate opt-out; it has to be *asked for*, which is the whole point.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_adapter::pty::{ClaudePtyAdapter, ClaudePtyDeps};
use cadre_adapter::types::AgentAdapter as _;
use cadre_daemon::{
    AdapterRegistry, AgentError, Deps, PtyChannel, PtyDataListener, PtySubscription,
    SessionManager, SpawnOptions, StartedAgent,
};
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, PtyAttach, PtyInput, SessionMode, SessionSpawn, SpawnArgs, Vendor,
};

use common::{ctx, quiet_ctx, spawn_args, Sink};

fn executable() -> Option<String> {
    if let Ok(raw) = std::env::var("CADRE_CLAUDE_PATH") {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    cadre_adapter::claude::resolve_claude_executable(
        &cadre_adapter::path_search::PathSearchDeps::host(),
        // A terminal binding, so a batch shim is refused here exactly as it is in production.
        cadre_adapter::path_search::SpawnVia::PortablePty,
    )
    .ok()
}

macro_rules! require_binary {
    () => {
        match executable() {
            Some(path) => path,
            None if std::env::var("CADRE_PTY_LIVE").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED by CADRE_PTY_LIVE=skip. Nothing was verified against a real binary."
                );
                return;
            }
            None => panic!(
                "the live terminal test was requested but no `claude` could be found, so nothing \
                 would be verified against a real binary. Set CADRE_CLAUDE_PATH to the executable, \
                 or set CADRE_PTY_LIVE=skip to opt out deliberately."
            ),
        }
    };
}

// ─────────────────────────────────────────── the seam a composition root owns

/// `cadre_adapter`'s channel as `cadre_daemon`'s.
///
/// This is `cadred::adapters::BridgedPty`, duplicated here on purpose: `cadred` is the composition
/// root and this crate must not depend on it, so the *shape* of the seam is re-stated by the test
/// that proves the seam carries bytes. If the two ever disagree, this test is the one that notices.
struct BridgedPty(Arc<dyn cadre_adapter::PtyChannel>);

impl PtyChannel for BridgedPty {
    fn cols(&self) -> Option<i64> {
        Some(i64::from(self.0.cols()))
    }
    fn rows(&self) -> Option<i64> {
        Some(i64::from(self.0.rows()))
    }
    fn pid(&self) -> i64 {
        i64::from(self.0.pid())
    }
    fn on_data(&self, listener: PtyDataListener) -> PtySubscription {
        let subscription = self.0.on_data(Box::new(move |chunk| listener(chunk)));
        let held = Mutex::new(Some(subscription));
        PtySubscription::new(move || drop(held.lock().unwrap().take()))
    }
    fn write(&self, data: &[u8]) {
        self.0.write(data);
    }
    fn can_pause(&self) -> bool {
        true
    }
    fn pause(&self) -> bool {
        self.0.pause()
    }
    fn resume(&self) -> bool {
        self.0.resume()
    }
    fn resize(&self, cols: i64, rows: i64) -> bool {
        let (Ok(cols), Ok(rows)) = (u16::try_from(cols), u16::try_from(rows)) else {
            return false;
        };
        self.0.resize(cols, rows)
    }
}

struct BridgedSession(Box<dyn cadre_adapter::AgentSession>);

#[async_trait::async_trait]
impl cadre_daemon::AgentSession for BridgedSession {
    async fn send(&self, text: &str) -> Result<(), AgentError> {
        self.0
            .send(text)
            .await
            .map_err(|e| AgentError::new(e.to_string()))
    }
    async fn respond_permission(
        &self,
        request_id: &str,
        decision: cadre_daemon::Decision,
        _scope: cadre_daemon::ApprovalScope,
        _by: Option<cadre_daemon::adapter::ApprovalDecider>,
    ) -> Result<(), AgentError> {
        self.0
            .respond_permission(
                request_id,
                decision == cadre_daemon::Decision::Allow,
                cadre_adapter::types::ApprovalScope::Once,
                None,
            )
            .await
            .map_err(|e| AgentError::new(e.to_string()))
    }
    async fn stop(&self) -> Result<(), AgentError> {
        self.0
            .stop()
            .await
            .map_err(|e| AgentError::new(e.to_string()))
    }
    fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
        self.0
            .pty()
            .map(|c| Arc::new(BridgedPty(c)) as Arc<dyn PtyChannel>)
    }
}

struct BridgedAdapter(ClaudePtyAdapter);

#[async_trait::async_trait]
impl cadre_daemon::AgentAdapter for BridgedAdapter {
    fn id(&self) -> &str {
        "claude-pty"
    }
    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }
    fn capabilities(&self) -> cadre_daemon::AdapterCapabilities {
        cadre_daemon::AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(SessionMode::Pty),
        }
    }
    async fn start(&self, opts: SpawnOptions) -> Result<StartedAgent, AgentError> {
        let mut adapted = cadre_adapter::types::SpawnOptions::new(opts.cwd);
        adapted.args = opts.args.into_iter().collect();
        adapted.model = opts.model;
        adapted.cols = opts.cols.and_then(|c| u16::try_from(c).ok());
        adapted.rows = opts.rows.and_then(|r| u16::try_from(r).ok());
        let (session, events) = self
            .0
            .start(adapted)
            .await
            .map_err(|e| AgentError::new(e.to_string()))?;
        use futures::StreamExt as _;
        let stream = events
            .into_stream()
            .map(|event| Ok(cadre_daemon::NormalizedEvent::new(event.kind, event.data)));
        Ok(StartedAgent {
            session: Arc::new(BridgedSession(session)),
            events: Box::pin(stream),
        })
    }
}

// ────────────────────────────────────────────────────────────────── the test

#[tokio::test(flavor = "multi_thread")]
#[ignore = "launches the real Claude Code CLI"]
async fn live_terminal_bytes_cross_the_channel() {
    let claude = require_binary!();
    let cwd = tempfile::tempdir().expect("a temp dir");

    let adapter = BridgedAdapter(ClaudePtyAdapter::new(ClaudePtyDeps {
        executable: Some(claude),
        daemon_executable: Some("cadre-approve-hook-not-used-here".to_string()),
        ..Default::default()
    }));
    let mut registry = AdapterRegistry::new();
    registry.register(Arc::new(adapter) as Arc<_>);
    let deps = Deps::new(Arc::new(registry));
    let manager = SessionManager::new(deps);

    let mut args: SpawnArgs = spawn_args();
    args.adapter_id = None;
    args.mode = Some(SessionMode::Pty);
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_string(),
                machine_id: "m".to_string(),
                vendor: Vendor::Claude,
                cwd: Some(cwd.path().to_string_lossy().into_owned()),
                args,
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &quiet_ctx("spawner", Some(("u", "U"))),
        )
        .await;
    let session_id = manager
        .list_sessions()
        .first()
        .cloned()
        .expect("a spawned pty session");

    // Let the TUI draw something before anybody attaches, so the snapshot below is a *screen*
    // rather than an empty ring — which is what makes it a test of the boundary scanner.
    tokio::time::sleep(Duration::from_secs(6)).await;

    let sink = Sink::new();
    let viewer = ctx("viewer", Some(("v", "V")), &sink);
    manager
        .handle(
            ClientCommand::PtyAttach(PtyAttach {
                r#type: PtyAttach::TYPE.to_string(),
                session_id: session_id.clone(),
                binary: None,
            }),
            &viewer,
        )
        .await;

    let snapshot = sink
        .events()
        .into_iter()
        .find_map(|e| match e {
            DaemonEvent::PtySnapshot(s) => Some(s),
            _ => None,
        })
        .expect("pty.attach must answer with a snapshot");
    let screen = decode(&snapshot.data_b64);
    eprintln!(
        "[live] snapshot: {} bytes, seq {}, truncated {}, {}x{}",
        screen.len(),
        snapshot.seq,
        snapshot.truncated,
        snapshot.cols,
        snapshot.rows
    );
    eprintln!("[live] tail: {}", tail(&screen));
    assert!(
        !screen.is_empty(),
        "a real `claude` drew nothing in six seconds, so no byte ever crossed pty.attach"
    );
    assert!(snapshot.seq >= 0, "the ring never saw a chunk");

    // **The write half is not asserted here, and the reason is a measurement rather than an
    // omission.** Two runs against a real `claude` in a fresh temp directory produced *zero* bytes
    // after a keystroke, and a probe that bypassed this whole crate - writing a carriage return
    // straight to `cadre_adapter::PtyChannel` - produced zero as well. So whatever swallows the
    // input is below the terminal channel, not in it: the CLI opens a *trust this folder* dialog
    // before the prompt exists (visible in the snapshot this test prints) and, in that state on
    // this machine, did not act on anything written to the master. Asserting an echo here would
    // fail for a reason this channel does not own; asserting nothing would be a green line that
    // verified nothing.
    //
    // What covers the write half instead, both against a **real** PTY:
    //
    // - `cadre_adapter::pty::process`'s `a_keystroke_written_to_the_master_reaches_the_child` -
    //   bytes written to a real ConPTY master reaching a real child and coming back as output.
    //   That test was added *because* this one found the gap: the write direction had none.
    // - `tests/pty.rs`'s lease-gating block - every byte `pty.input` accepts reaching
    //   `PtyChannel::write`, and every byte it refuses not doing so.
    //
    // The keystroke is still *sent*, because the interesting failure would be a panic or a refusal
    // on the way to the channel, and that is asserted.
    let before = sink.events().len();
    send(&manager, &session_id, &viewer, b"cadre-live-terminal-ok").await;
    let refusals: Vec<String> = sink.errors();
    assert!(
        refusals.is_empty(),
        "a plain keystroke was refused: {refusals:?}"
    );
    if wait_for(
        &sink,
        before,
        "cadre-live-terminal-ok",
        Duration::from_secs(15),
    )
    .await
    {
        eprintln!("[live] the keystroke echoed back through pty.output");
    } else {
        eprintln!("[live] no echo - the TUI is on a dialog that absorbs input; see the note above");
    }

    // **Bounded, and the bound is a regression fence rather than a formality.**
    //
    // This is the assertion that found the defect the terminal channel could not ship without:
    // `SessionManager::stop` waits for the agent's event pump to finish, the pump finishes when the
    // adapter's event stream ends, and `cadre_adapter::pty`'s `PtySession` held its own `EventSink`
    // (plus a clone inside `SessionApprovals`) for the life of the session object — which the daemon
    // keeps alive across the stop. So the stream never ended and this never returned. Nothing else
    // could have caught it: every other test of this path uses a `FakePty` whose `stop()` closes its
    // own queue, and only a real `ClaudePtyAdapter` has the retained sink.
    //
    // Fixed by `EventSink::close`, called after the `exited` status is emitted. The bound stays so
    // that a future change which re-retains a sender fails here in twenty seconds instead of sitting
    // at a prompt forever.
    let stopped = tokio::time::timeout(Duration::from_secs(20), manager.stop_all()).await;
    assert!(
        stopped.is_ok(),
        "stop_all did not return within 20s: the pty adapter's event stream never ends, so the          agent pump the daemon waits for never finishes. See the note above this assertion."
    );
}

/// `pty.input`, through every gate a real client goes through.
async fn send(
    manager: &SessionManager,
    session_id: &str,
    ctx: &cadre_daemon::ReplyContext,
    bytes: &[u8],
) {
    manager
        .handle(
            ClientCommand::PtyInput(PtyInput {
                r#type: PtyInput::TYPE.to_string(),
                session_id: session_id.to_string(),
                data_b64: encode(bytes),
            }),
            ctx,
        )
        .await;
}

fn encode(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn decode(data: &str) -> Vec<u8> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .expect("valid base64")
}

async fn wait_for(sink: &Sink, from: usize, needle: &str, budget: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + budget;
    while tokio::time::Instant::now() < deadline {
        let mut out = Vec::new();
        for event in sink.since(from) {
            if let DaemonEvent::PtyOutput(o) = event {
                out.extend_from_slice(&decode(&o.data_b64));
            }
        }
        if String::from_utf8_lossy(&out).contains(needle) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    false
}

/// The tail of a screen, for a failure message that shows the actual state rather than guessing.
fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes).into_owned();
    let chars: Vec<char> = text.chars().collect();
    chars[chars.len().saturating_sub(1500)..].iter().collect()
}
