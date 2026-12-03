//! **A real shell, in a real PTY.** Port of `packages/daemon/src/shell/shell.live.test.ts`.
//!
//! Everything in `manager_tests.rs` runs against a `ShellProcess` stand-in, which is right for
//! authorization — that is arithmetic over identities and roles — and wrong for the three claims
//! that are only true if an operating system agrees:
//!
//! - a command typed into this thing runs and its output comes back;
//! - a resize reaches the child, so a program can see the new width;
//! - **closing it kills the descendants**, not just the shell. A fake PTY cannot fail that way, so
//!   a fake PTY cannot be evidence for it.
//!
//! # What the byte path is here, and why that is honest
//!
//! `LiveBytes` below is **not** a port of `PtyBridge`: there is no ring, no coalescing window and
//! no backpressure. It subscribes to the PTY and forwards each chunk as one `shell.output`. That is
//! deliberate — see [`crate::bytes`] for why the real bridge is not forked into this crate — and it
//! is sufficient for what these tests assert, because none of the three claims above is about
//! pacing. A test double that pretended to be a ring would be the more dangerous artifact: it would
//! look like coverage of a mechanism nobody has written yet.
//!
//! # Not gated on an environment variable
//!
//! Unlike the live *adapter* tests this costs no API call and needs nothing on `PATH` but the
//! platform's own shell. The descendant test additionally wants `node`, and **skips with a printed
//! note** if it is absent rather than passing quietly — a skip that looks like a pass is the
//! false-green this repository keeps finding.

use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cadre_adapter::types::PtyChannel;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, Role, ShellAttach, ShellClose, ShellInput, ShellOpen, ShellOutput,
    ShellPtyTarget, ShellResize, ShellSnapshot,
};
use cadre_transport::{CallerIdentity, ReplyChannel, ReplyContext};

use crate::bytes::{RealShellProcess, ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellSink};
use crate::manager::ShellManager;

struct LiveBytes {
    terminal_id: String,
    channel: Arc<dyn PtyChannel>,
    sinks: Mutex<Vec<(String, Arc<dyn ShellSink>)>>,
    seq: AtomicU64,
    cols: AtomicU16,
    rows: AtomicU16,
    /// Held only so the PTY subscription lives as long as this object does; dropping a
    /// `Subscription` unsubscribes.
    _subscription: Mutex<Option<cadre_adapter::types::Subscription>>,
}

impl std::fmt::Debug for LiveBytes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveBytes")
            .field("terminal_id", &self.terminal_id)
            .finish_non_exhaustive()
    }
}

impl ShellBytes for LiveBytes {
    fn attach(&self, connection_id: &str, sink: Arc<dyn ShellSink>) {
        let mut sinks = self.sinks.lock().unwrap();
        sinks.retain(|(id, _)| id != connection_id);
        sinks.push((connection_id.to_string(), sink));
    }
    fn detach(&self, connection_id: &str) {
        self.sinks
            .lock()
            .unwrap()
            .retain(|(id, _)| id != connection_id);
    }
    fn write(&self, data: &[u8]) {
        self.channel.write(data);
    }
    fn resize(&self, cols: u16, rows: u16) {
        self.channel.resize(cols, rows);
        self.cols.store(cols, Ordering::SeqCst);
        self.rows.store(rows, Ordering::SeqCst);
    }
    fn snapshot(&self) -> DaemonEvent {
        DaemonEvent::ShellSnapshot(ShellSnapshot {
            r#type: ShellSnapshot::TYPE.to_string(),
            terminal_id: self.terminal_id.clone(),
            cols: i64::from(self.channel.cols()),
            rows: i64::from(self.channel.rows()),
            seq: 0,
            data_b64: String::new(),
            truncated: false,
        })
    }
    fn cols(&self) -> u16 {
        self.channel.cols()
    }
    fn rows(&self) -> u16 {
        self.channel.rows()
    }
    fn dispose(&self) {
        self._subscription.lock().unwrap().take();
    }
    fn clear_ring(&self) {}
    fn retained_bytes(&self) -> u64 {
        0
    }
}

fn live_factory() -> ShellBytesFactory {
    Arc::new(|request: ShellBytesRequest| {
        let bytes = Arc::new(LiveBytes {
            terminal_id: request.terminal_id.clone(),
            channel: Arc::clone(&request.channel),
            sinks: Mutex::new(Vec::new()),
            seq: AtomicU64::new(0),
            cols: AtomicU16::new(request.channel.cols()),
            rows: AtomicU16::new(request.channel.rows()),
            _subscription: Mutex::new(None),
        });
        let weak = Arc::downgrade(&bytes);
        let terminal_id = request.terminal_id;
        let subscription = request.channel.on_data(Box::new(move |chunk| {
            let Some(bytes) = weak.upgrade() else { return };
            let event = DaemonEvent::ShellOutput(ShellOutput {
                r#type: ShellOutput::TYPE.to_string(),
                terminal_id: terminal_id.clone(),
                #[allow(clippy::cast_possible_wrap)]
                seq: bytes.seq.fetch_add(1, Ordering::SeqCst) as i64,
                data_b64: base64::engine::general_purpose::STANDARD.encode(chunk),
            });
            let sinks: Vec<Arc<dyn ShellSink>> = bytes
                .sinks
                .lock()
                .unwrap()
                .iter()
                .map(|(_, s)| Arc::clone(s))
                .collect();
            for sink in sinks {
                sink.send(&event);
            }
        }));
        *bytes._subscription.lock().unwrap() = Some(subscription);
        bytes as Arc<dyn ShellBytes>
    })
}

#[derive(Default)]
struct Screen(Mutex<String>);

impl ReplyChannel for Screen {
    fn reply(&self, event: &DaemonEvent) {
        // Snapshot and output are one stream: a snapshot is a byte prefix chosen to reproduce a
        // screen and the deltas follow it, so reading them in arrival order is what a terminal does.
        let b64 = match event {
            DaemonEvent::ShellOutput(o) => &o.data_b64,
            DaemonEvent::ShellSnapshot(s) => &s.data_b64,
            DaemonEvent::ShellError(e) => {
                self.0
                    .lock()
                    .unwrap()
                    .push_str(&format!("\n[shell.error] {}\n", e.message));
                return;
            }
            _ => return,
        };
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
            self.0
                .lock()
                .unwrap()
                .push_str(&String::from_utf8_lossy(&bytes));
        }
    }
}

fn target(terminal_id: &str) -> ShellPtyTarget {
    ShellPtyTarget {
        kind: ShellPtyTarget::KIND.to_string(),
        terminal_id: terminal_id.to_string(),
    }
}

/// `\r` is what a terminal sends for Return; `\n` alone leaves `cmd.exe` waiting.
fn line(text: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(format!("{text}\r"))
}

struct Live {
    manager: ShellManager,
    ctx: Arc<ReplyContext>,
    screen: Arc<Screen>,
    /// Where the crash registry writes, when one is wired in. Reading it is the only way a test can
    /// learn a live shell's pid: `ShellInfo` deliberately does not carry one.
    registry_path: Option<std::path::PathBuf>,
}

fn live() -> Live {
    build(None)
}

fn live_with_registry(dir: &std::path::Path) -> Live {
    build(Some(dir.join("shells.json")))
}

fn build(registry_path: Option<std::path::PathBuf>) -> Live {
    let screen = Arc::new(Screen::default());
    let ctx = Arc::new(ReplyContext::new(
        "ws-live".to_string(),
        true,
        Arc::clone(&screen) as Arc<dyn ReplyChannel>,
    ));
    ctx.set_identity(CallerIdentity {
        user_id: "u-live".to_string(),
        name: "live".to_string(),
    });
    let mut builder = ShellManager::builder(Arc::new(|_| Some(Role::Owner)), live_factory())
        .is_elevated(Arc::new(|| false))
        .spawn(Arc::new(RealShellProcess::spawn))
        .default_cwd(Arc::new(|| {
            std::env::temp_dir().to_string_lossy().into_owned()
        }));
    if let Some(path) = &registry_path {
        builder = builder.registry(Arc::new(crate::registry::ShellProcessRegistry::new(path)));
    }
    Live {
        manager: builder.build(),
        ctx,
        screen,
        registry_path,
    }
}

impl Live {
    fn open(&self, cwd: Option<String>) -> String {
        self.manager.handle(
            &ClientCommand::ShellOpen(ShellOpen {
                r#type: ShellOpen::TYPE.to_string(),
                request_id: Some("r-1".to_string()),
                project_id: None,
                cwd,
                cols: Some(100),
                rows: Some(30),
            }),
            &self.ctx,
        );
        // The id is not on the screen, so it is read back from the manager's own reply channel by
        // asking for the one thing a successful open produces.
        self.opened_id()
    }

    fn opened_id(&self) -> String {
        // `Screen` deliberately keeps no event log, so the id comes from `shell.list`, which is
        // itself an authorized operation and therefore also a check that the open really happened.
        let ids = Arc::new(Mutex::new(Vec::<String>::new()));
        struct Ids(Arc<Mutex<Vec<String>>>);
        impl ReplyChannel for Ids {
            fn reply(&self, event: &DaemonEvent) {
                if let DaemonEvent::ShellListResult(result) = event {
                    *self.0.lock().unwrap() = result
                        .terminals
                        .iter()
                        .map(|t| t.terminal_id.clone())
                        .collect();
                }
            }
        }
        let ctx = Arc::new(ReplyContext::new(
            "ws-live".to_string(),
            true,
            Arc::new(Ids(Arc::clone(&ids))) as Arc<dyn ReplyChannel>,
        ));
        ctx.set_identity(CallerIdentity {
            user_id: "u-live".to_string(),
            name: "live".to_string(),
        });
        self.manager.handle(
            &ClientCommand::ShellList(cadre_protocol::generated::ShellList {
                r#type: cadre_protocol::generated::ShellList::TYPE.to_string(),
                request_id: None,
            }),
            &ctx,
        );
        let found = ids.lock().unwrap().clone();
        assert_eq!(
            found.len(),
            1,
            "expected exactly one live terminal, screen was: {}",
            self.text()
        );
        found[0].clone()
    }

    fn send(&self, terminal_id: &str, text: &str) {
        self.manager.handle(
            &ClientCommand::ShellInput(ShellInput {
                r#type: ShellInput::TYPE.to_string(),
                target: target(terminal_id),
                data_b64: line(text),
            }),
            &self.ctx,
        );
    }

    fn attach(&self, terminal_id: &str) {
        self.manager.handle(
            &ClientCommand::ShellAttach(ShellAttach {
                r#type: ShellAttach::TYPE.to_string(),
                target: target(terminal_id),
                binary: Some(false),
            }),
            &self.ctx,
        );
    }

    fn text(&self) -> String {
        self.screen.0.lock().unwrap().clone()
    }

    fn wait_for(&self, check: impl Fn(&str) -> bool, ms: u64) -> bool {
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(ms) {
            if check(&self.text()) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }
}

fn alive(pid: u32) -> bool {
    crate::registry::default_is_alive(pid)
}

/// Is there a `node` to compute a marker with? A skip is **printed**, never silent: a skip that
/// looks like a pass is the false-green shape this repository keeps finding.
fn has_node() -> bool {
    cadre_process::command("node")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_shell_runs_a_command_gives_the_output_back_resizes_and_closes() {
    if !has_node() {
        println!("SKIPPED: `node` is not on PATH; nothing here can compute a marker");
        return;
    }
    let live = live();
    let dir = std::env::temp_dir().to_string_lossy().into_owned();
    let terminal_id = live.open(Some(dir));
    live.attach(&terminal_id);

    /*
     * A marker the *echo* of the command line cannot contain, which `echo CADRESHELLOK` would be:
     * a terminal echoes what is typed, so a literal string appears on screen whether or not
     * anything ran. The joined form exists only if a program computed it.
     *
     * The first attempt used `echo CADRE%NOTHING%SHELLOK`, on the theory that `cmd.exe` drops an
     * undefined variable. It does not — measured, it printed `CADRE%NOTHING%SHELLOK` verbatim — so
     * the marker would have had to be spelled differently per platform anyway. `node` computes it
     * identically on both, and the quoting works unchanged in `cmd.exe` and in a POSIX shell.
     */
    live.send(
        &terminal_id,
        r#"node -e "console.log('CADRE' + 'SHELL' + 'OK')""#,
    );
    assert!(
        live.wait_for(|screen| screen.contains("CADRESHELLOK"), 60_000),
        "the shell produced: {}",
        live.text()
    );

    // A resize the child can observe: `process.stdout.rows/columns` via node on Windows
    // (locale-independent, unlike `mode con` which localizes "Columns:" on non-English Windows)
    // and `stty size` elsewhere read the terminal's own geometry, which only changes if the
    // resize reached the pty.
    live.manager.handle(
        &ClientCommand::ShellResize(ShellResize {
            r#type: ShellResize::TYPE.to_string(),
            target: target(&terminal_id),
            cols: 132,
            rows: 43,
        }),
        &live.ctx,
    );
    let before = live.text().len();
    live.send(
        &terminal_id,
        if cfg!(windows) {
            r#"node -e "console.log('CADRE' + 'SIZE:' + process.stdout.rows + 'x' + process.stdout.columns)""#
        } else {
            "stty size"
        },
    );
    let saw = live.wait_for(
        |screen| {
            let fresh = &screen[before.min(screen.len())..];
            if cfg!(windows) {
                fresh.contains("CADRESIZE:43x132")
            } else {
                fresh.contains("43 132")
            }
        },
        30_000,
    );
    assert!(
        saw,
        "the resize did not reach the child; screen was: {}",
        live.text()
    );

    live.manager.handle(
        &ClientCommand::ShellClose(ShellClose {
            r#type: ShellClose::TYPE.to_string(),
            target: target(&terminal_id),
        }),
        &live.ctx,
    );
    assert_eq!(live.manager.count(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_real_shell_takes_its_descendants_with_it() {
    // The claim a fake PTY cannot make. A `node` started from the shell is a *grandchild* of the
    // pty process, which is exactly the population a plain `kill(pid)` leaves running — and on
    // Windows `portable-pty` does not reap the console process list the way node-pty did, so
    // `kill_process_tree` is the only thing that reaches it.
    if !has_node() {
        println!("SKIPPED: `node` is not on PATH, so no grandchild can be started");
        return;
    }
    let live = live();
    let terminal_id = live.open(None);
    live.attach(&terminal_id);

    // Prints its own pid and then refuses to exit. Same quoting in `cmd.exe` and in a POSIX shell.
    live.send(
        &terminal_id,
        r#"node -e "console.log('CHILD' + 'PID=' + process.pid); setInterval(function () {}, 1000)""#,
    );
    assert!(
        live.wait_for(|screen| screen.contains("CHILDPID="), 60_000),
        "the grandchild never started; screen was: {}",
        live.text()
    );
    let screen = live.text();
    let after = &screen[screen.find("CHILDPID=").unwrap() + "CHILDPID=".len()..];
    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
    let child_pid: u32 = digits.parse().expect("a pid");
    assert!(child_pid > 0);
    assert!(
        alive(child_pid),
        "the descendant should be running before the close"
    );

    live.manager.handle(
        &ClientCommand::ShellClose(ShellClose {
            r#type: ShellClose::TYPE.to_string(),
            target: target(&terminal_id),
        }),
        &live.ctx,
    );

    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(20) && alive(child_pid) {
        std::thread::sleep(Duration::from_millis(100));
    }
    let outlived = alive(child_pid);
    if outlived {
        // Belt and braces: a failed assertion must not leave a `node` running.
        cadre_adapter::pty::kill_process_tree(child_pid, true);
    }
    assert!(!outlived, "a descendant outlived shell.close");
}

#[tokio::test(flavor = "multi_thread")]
async fn real_shells_die_with_the_daemon_and_the_crash_record_goes_with_them() {
    // §5's contract end to end: the daemon records a real pid while the shell lives, kills it on
    // shutdown, and leaves nothing behind for the *next* daemon to reap.
    let dir = tempfile::tempdir().expect("a temp dir");
    let live = live_with_registry(dir.path());
    let terminal_id = live.open(None);

    let path = live.registry_path.clone().expect("a registry path");
    let records: Vec<crate::registry::ShellProcessRecord> =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("the registry file"))
            .expect("a record list");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].terminal_id, terminal_id);
    let pid = records[0].pid;
    assert!(pid > 0, "the daemon recorded no pid for a live shell");
    assert!(alive(pid), "the recorded pid is not a running process");

    live.manager.stop_all();
    assert_eq!(live.manager.count(), 0);
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(20) && alive(pid) {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!alive(pid), "a shell outlived the daemon that started it");
    // The record is removed as part of retiring, so a restart has nothing to reconcile.
    assert_eq!(
        std::fs::read_to_string(&path).expect("the registry file"),
        "[]"
    );

    // …and a shell opened after the daemon has begun stopping is refused rather than started.
    live.manager.handle(
        &ClientCommand::ShellOpen(ShellOpen {
            r#type: ShellOpen::TYPE.to_string(),
            request_id: None,
            project_id: None,
            cwd: None,
            cols: None,
            rows: None,
        }),
        &live.ctx,
    );
    assert_eq!(live.manager.count(), 0);
    assert!(
        live.text().contains("shutting down"),
        "screen was: {}",
        live.text()
    );
}
