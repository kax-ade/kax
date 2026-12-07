//! `manager.test.ts`, ported — the authorization arithmetic, the caps, and the lifecycle.
//!
//! Everything here runs against a stand-in shell and a stand-in byte path, which is right for what
//! it tests: who may open a terminal, who may reach an existing one, and what happens to the
//! retained bytes when access is withdrawn are all decided before a single byte moves. The claims a
//! fake *cannot* make — a command runs, a resize reaches the child, closing reaps the descendants —
//! are `live_tests.rs`, and they need an operating system to agree.
//!
//! One shared ordered log runs through both fakes and the reply channel, because the ordering rule
//! in [`crate::bytes::ShellBytes::dispose`] is otherwise unobservable: "the flush happens before
//! anybody is told the terminal ended" is a statement about the sequence of two calls into two
//! different objects.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use cadre_adapter::types::{DataListener, PtyChannel, Subscription};
use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, Role, ShellAttach, ShellClaim, ShellClose,
    ShellClosedReason, ShellDetach, ShellInput, ShellList, ShellOpen, ShellPtyTarget, ShellResize,
    ShellSnapshot, ShellSnapshotCmd,
};
use cadre_transport::{CallerIdentity, ReplyChannel, ReplyContext};

use crate::authorizer::ShellRoleResolver;
use crate::bytes::{ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellProcess, ShellSink};
use crate::manager::{RetiredTerminal, ShellLimits, ShellManager};

// ------------------------------------------------------------------ //
// The shared ordered log
// ------------------------------------------------------------------ //

#[derive(Debug, Default)]
struct Log(Mutex<Vec<String>>);

impl Log {
    fn push(&self, entry: impl Into<String>) {
        self.0.lock().unwrap().push(entry.into());
    }

    fn entries(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }

    fn index_of(&self, needle: &str) -> Option<usize> {
        self.entries().iter().position(|e| e == needle)
    }
}

// ------------------------------------------------------------------ //
// Fakes
// ------------------------------------------------------------------ //

#[derive(Debug)]
struct NullChannel;

impl PtyChannel for NullChannel {
    fn cols(&self) -> u16 {
        80
    }
    fn rows(&self) -> u16 {
        24
    }
    fn pid(&self) -> u32 {
        4242
    }
    fn on_data(&self, _listener: DataListener) -> Subscription {
        Subscription::new(|| {})
    }
    fn write(&self, _data: &[u8]) -> bool {
        true
    }
}

struct FakeBytes {
    terminal_id: String,
    log: Arc<Log>,
    sinks: Mutex<BTreeMap<String, Arc<dyn ShellSink>>>,
    cols: AtomicU16,
    rows: AtomicU16,
    retained: AtomicU64,
    on_activity: Arc<dyn Fn(DaemonEvent) + Send + Sync>,
}

impl std::fmt::Debug for FakeBytes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeBytes")
            .field("terminal_id", &self.terminal_id)
            .finish_non_exhaustive()
    }
}

impl FakeBytes {
    /// Push one frame at every subscriber, the way a real byte path would.
    fn emit(&self, event: &DaemonEvent) {
        let sinks: Vec<Arc<dyn ShellSink>> = self
            .sinks
            .lock()
            .unwrap()
            .values()
            .map(Arc::clone)
            .collect();
        for sink in sinks {
            sink.send(event);
        }
    }

    fn emit_binary(&self) {
        let sinks: Vec<Arc<dyn ShellSink>> = self
            .sinks
            .lock()
            .unwrap()
            .values()
            .map(Arc::clone)
            .collect();
        let header = BinaryFrameHeader {
            r#type: "shell.output".to_string(),
            request_id: format!("shell:{}", self.terminal_id),
            cols: None,
            content_type: None,
            error: None,
            r#final: None,
            machine_id: None,
            rows: None,
            seq: Some(1),
            session_id: None,
            truncated: None,
        };
        for sink in sinks {
            sink.send_binary(&header, b"bytes");
        }
    }

    fn subscriber_count(&self) -> usize {
        self.sinks.lock().unwrap().len()
    }

    /// What one subscriber answered when *asked* whether it takes raw frames.
    ///
    /// A real [`ShellBytes`] (`cadred::shell::ShellBridge` over `PtyBridge`) builds the byte path
    /// only for a subscriber that says yes, and the fan-out underneath *prefers* that path wherever
    /// it exists — so a wrong answer here is not a missed optimisation, it is a viewer that receives
    /// frames it cannot decode and nothing it can.
    fn accepts_binary_of(&self, connection_id: &str) -> bool {
        self.sinks
            .lock()
            .unwrap()
            .get(connection_id)
            .expect("no such subscriber")
            .accepts_binary()
    }
}

impl ShellBytes for FakeBytes {
    fn attach(&self, connection_id: &str, sink: Arc<dyn ShellSink>) {
        self.log.push(format!("attach:{connection_id}"));
        self.sinks
            .lock()
            .unwrap()
            .insert(connection_id.to_string(), sink);
    }

    fn detach(&self, connection_id: &str) {
        self.log.push(format!("detach:{connection_id}"));
        self.sinks.lock().unwrap().remove(connection_id);
    }

    fn write(&self, data: &[u8]) {
        self.log
            .push(format!("write:{}", String::from_utf8_lossy(data)));
    }

    fn resize(&self, cols: u16, rows: u16) {
        self.log.push(format!("resize:{cols}x{rows}"));
        self.cols.store(cols, Ordering::SeqCst);
        self.rows.store(rows, Ordering::SeqCst);
    }

    fn snapshot(&self) -> DaemonEvent {
        DaemonEvent::ShellSnapshot(ShellSnapshot {
            r#type: ShellSnapshot::TYPE.to_string(),
            terminal_id: self.terminal_id.clone(),
            cols: i64::from(self.cols.load(Ordering::SeqCst)),
            rows: i64::from(self.rows.load(Ordering::SeqCst)),
            seq: 0,
            data_b64: String::new(),
            truncated: false,
        })
    }

    fn cols(&self) -> u16 {
        self.cols.load(Ordering::SeqCst)
    }

    fn rows(&self) -> u16 {
        self.rows.load(Ordering::SeqCst)
    }

    fn dispose(&self) {
        self.log.push("dispose");
    }

    fn clear_ring(&self) {
        self.log.push("clear_ring");
        self.retained.store(0, Ordering::SeqCst);
    }

    fn retained_bytes(&self) -> u64 {
        self.retained.load(Ordering::SeqCst)
    }
}

type ExitListener = Box<dyn FnOnce(i32) + Send>;

struct FakeProcess {
    pid: u32,
    shell: String,
    log: Arc<Log>,
    closes: Mutex<Vec<bool>>,
    exit: Mutex<Option<ExitListener>>,
}

impl std::fmt::Debug for FakeProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeProcess")
            .field("pid", &self.pid)
            .finish_non_exhaustive()
    }
}

impl ShellProcess for FakeProcess {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn shell(&self) -> &str {
        &self.shell
    }
    fn channel(&self) -> Arc<dyn PtyChannel> {
        Arc::new(NullChannel)
    }
    fn close(&self, force: bool) {
        self.log.push(format!("close:force={force}"));
        self.closes.lock().unwrap().push(force);
    }
    fn on_exit(&self, listener: Box<dyn FnOnce(i32) + Send>) {
        *self.exit.lock().unwrap() = Some(listener);
    }
}

struct Recorder {
    log: Arc<Log>,
    name: String,
    events: Mutex<Vec<DaemonEvent>>,
    binary: Mutex<Vec<Vec<u8>>>,
    raw: bool,
}

impl ReplyChannel for Recorder {
    fn reply(&self, event: &DaemonEvent) {
        self.log
            .push(format!("{}<-{}", self.name, event_name(event)));
        self.events.lock().unwrap().push(event.clone());
    }
    fn supports_binary(&self) -> bool {
        self.raw
    }
    fn raw_binary(&self) -> bool {
        self.raw
    }
    fn reply_binary(&self, _header: &BinaryFrameHeader, payload: &[u8]) {
        self.binary.lock().unwrap().push(payload.to_vec());
    }
}

fn event_name(event: &DaemonEvent) -> &'static str {
    match event {
        DaemonEvent::ShellOpened(_) => "shell.opened",
        DaemonEvent::ShellListResult(_) => "shell.list.result",
        DaemonEvent::ShellSnapshot(_) => "shell.snapshot",
        DaemonEvent::ShellOutput(_) => "shell.output",
        DaemonEvent::ShellActivity(_) => "shell.activity",
        DaemonEvent::ShellWriter(_) => "shell.writer",
        DaemonEvent::ShellClosed(_) => "shell.closed",
        DaemonEvent::ShellError(_) => "shell.error",
        _ => "other",
    }
}

// ------------------------------------------------------------------ //
// Harness
// ------------------------------------------------------------------ //

struct Connection {
    ctx: Arc<ReplyContext>,
    recorder: Arc<Recorder>,
}

impl Connection {
    fn events(&self) -> Vec<DaemonEvent> {
        self.recorder.events.lock().unwrap().clone()
    }

    fn names(&self) -> Vec<&'static str> {
        self.events().iter().map(event_name).collect()
    }

    fn errors(&self) -> Vec<String> {
        self.events()
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::ShellError(err) => Some(err.message.clone()),
                _ => None,
            })
            .collect()
    }

    fn opened_id(&self) -> String {
        self.events()
            .iter()
            .find_map(|e| match e {
                DaemonEvent::ShellOpened(o) => Some(o.terminal.terminal_id.clone()),
                _ => None,
            })
            .expect("no shell.opened; errors were: no terminal opened")
    }

    fn clear(&self) {
        self.recorder.events.lock().unwrap().clear();
    }
}

/// Test code run *inside* the spawn closure — that is, during `open`'s phase two, with the
/// manager's lock **not** held. It is the only way to make the concurrency the port has to survive
/// deterministic: a real race would need two threads and a sleep, and would then pass by luck.
type DuringSpawn = Arc<Mutex<Option<Box<dyn Fn() + Send + Sync>>>>;

struct Harness {
    manager: Arc<ShellManager>,
    log: Arc<Log>,
    /// Every byte path the factory has built, by terminal id.
    bytes: Arc<Mutex<BTreeMap<String, Arc<FakeBytes>>>>,
    processes: Arc<Mutex<Vec<Arc<FakeProcess>>>>,
    retired: Arc<Mutex<Vec<RetiredTerminal>>>,
    roles: Arc<Mutex<BTreeMap<String, Role>>>,
    spawn_fails: Arc<Mutex<bool>>,
    during_spawn: DuringSpawn,
    next: Arc<Mutex<u32>>,
}

impl Harness {
    fn new() -> Self {
        Self::with(ShellLimits::default(), cadre_fs::paths::Flavor::Windows)
    }

    fn with(limits: ShellLimits, flavor: cadre_fs::paths::Flavor) -> Self {
        let log = Arc::new(Log::default());
        let bytes_map: Arc<Mutex<BTreeMap<String, Arc<FakeBytes>>>> =
            Arc::new(Mutex::new(BTreeMap::new()));
        let processes: Arc<Mutex<Vec<Arc<FakeProcess>>>> = Arc::new(Mutex::new(Vec::new()));
        let retired: Arc<Mutex<Vec<RetiredTerminal>>> = Arc::new(Mutex::new(Vec::new()));
        // Everyone is an owner unless a test says otherwise; the roles table is what a test mutates
        // to withdraw a role underneath a live connection.
        let roles: Arc<Mutex<BTreeMap<String, Role>>> = Arc::new(Mutex::new(BTreeMap::new()));
        let spawn_fails = Arc::new(Mutex::new(false));
        let during_spawn: DuringSpawn = Arc::new(Mutex::new(None));
        let next = Arc::new(Mutex::new(0u32));

        let role_table = Arc::clone(&roles);
        let role_for: ShellRoleResolver = Arc::new(move |requester| {
            let table = role_table.lock().unwrap();
            requester
                .principal()
                .map(|p| table.get(p).copied().unwrap_or(Role::Owner))
        });

        let factory_log = Arc::clone(&log);
        let factory_map = Arc::clone(&bytes_map);
        let bytes: ShellBytesFactory = Arc::new(move |request: ShellBytesRequest| {
            let made = Arc::new(FakeBytes {
                terminal_id: request.terminal_id.clone(),
                log: Arc::clone(&factory_log),
                sinks: Mutex::new(BTreeMap::new()),
                cols: AtomicU16::new(80),
                rows: AtomicU16::new(24),
                retained: AtomicU64::new(1024),
                on_activity: request.on_activity,
            });
            factory_map
                .lock()
                .unwrap()
                .insert(request.terminal_id, Arc::clone(&made));
            made as Arc<dyn ShellBytes>
        });

        let spawn_log = Arc::clone(&log);
        let spawn_list = Arc::clone(&processes);
        let fails = Arc::clone(&spawn_fails);
        let hook = Arc::clone(&during_spawn);
        let spawn = Arc::new(move |options: &cadre_adapter::pty::SpawnShellOptions| {
            // Taken into a local **before** the `if let`, and taken rather than borrowed. Both
            // halves are load-bearing: a hook that fired on every spawn would recurse without bound
            // the moment a cap stopped refusing, and `if let Some(run) = hook.lock()…take()` holds
            // the guard for the whole block, so a hook that re-enters `open` would deadlock on this
            // mutex. Either one turns a mutation test's clean failure into a hang, and a hang is not
            // a signal.
            let hook_once = hook.lock().unwrap().take();
            if let Some(run) = hook_once {
                run();
            }
            if *fails.lock().unwrap() {
                return Err(std::io::Error::other("no such directory"));
            }
            spawn_log.push(format!("spawn:{}", options.cwd));
            let process = Arc::new(FakeProcess {
                pid: 1000 + u32::try_from(spawn_list.lock().unwrap().len()).unwrap(),
                shell: "cmd.exe".to_string(),
                log: Arc::clone(&spawn_log),
                closes: Mutex::new(Vec::new()),
                exit: Mutex::new(None),
            });
            spawn_list.lock().unwrap().push(Arc::clone(&process));
            Ok(process as Arc<dyn ShellProcess>)
        });

        let ids = Arc::clone(&next);
        let sink = Arc::clone(&retired);
        let manager = ShellManager::builder(role_for, bytes)
            .is_elevated(Arc::new(|| false))
            .spawn(spawn)
            .new_id(Arc::new(move || {
                let mut n = ids.lock().unwrap();
                *n += 1;
                format!("t{n}")
            }))
            .now(Arc::new(|| "2026-08-15T00:00:00.000Z".to_string()))
            .now_ms(Arc::new(|| 1_000_000))
            .default_cwd(Arc::new(|| r"C:\default".to_string()))
            .cwd_for_project(Arc::new(|id| {
                (id == "p1").then(|| r"C:\projects\p1".to_string())
            }))
            .limits(limits)
            .flavor(flavor)
            .on_retired(Arc::new(move |info| sink.lock().unwrap().push(info)))
            .build();

        Self {
            manager: Arc::new(manager),
            log,
            bytes: bytes_map,
            processes,
            retired,
            roles,
            spawn_fails,
            during_spawn,
            next,
        }
    }

    fn connection(&self, id: &str, user: &str, local: bool) -> Connection {
        self.connection_over(id, user, local, true)
    }

    /// `raw` is the transport's own answer to "do bytes cross this channel without being
    /// re-encoded?" — false for a relay hop, which base64s.
    fn connection_over(&self, id: &str, user: &str, local: bool, raw: bool) -> Connection {
        let recorder = Arc::new(Recorder {
            log: Arc::clone(&self.log),
            name: id.to_string(),
            events: Mutex::new(Vec::new()),
            binary: Mutex::new(Vec::new()),
            raw,
        });
        let ctx = Arc::new(ReplyContext::new(
            id.to_string(),
            local,
            Arc::clone(&recorder) as Arc<dyn ReplyChannel>,
        ));
        if !user.is_empty() {
            ctx.set_identity(CallerIdentity {
                user_id: user.to_string(),
                name: user.to_string(),
            });
        }
        Connection { ctx, recorder }
    }

    fn owner(&self, id: &str, user: &str) -> Connection {
        self.connection(id, user, true)
    }

    fn bytes_for(&self, terminal_id: &str) -> Arc<FakeBytes> {
        Arc::clone(
            self.bytes
                .lock()
                .unwrap()
                .get(terminal_id)
                .expect("no such byte path"),
        )
    }

    fn fire_exit(&self, index: usize, code: i32) {
        let listener = self.processes.lock().unwrap()[index]
            .exit
            .lock()
            .unwrap()
            .take();
        listener.expect("no exit listener registered")(code);
    }
}

// ------------------------------------------------------------------ //
// Command builders
// ------------------------------------------------------------------ //

fn target(terminal_id: &str) -> ShellPtyTarget {
    ShellPtyTarget {
        kind: ShellPtyTarget::KIND.to_string(),
        terminal_id: terminal_id.to_string(),
    }
}

fn open(cwd: Option<&str>, project: Option<&str>) -> ClientCommand {
    ClientCommand::ShellOpen(ShellOpen {
        r#type: ShellOpen::TYPE.to_string(),
        request_id: Some("r-1".to_string()),
        project_id: project.map(str::to_string),
        cwd: cwd.map(str::to_string),
        cols: None,
        rows: None,
    })
}

fn attach(terminal_id: &str, binary: bool) -> ClientCommand {
    ClientCommand::ShellAttach(ShellAttach {
        r#type: ShellAttach::TYPE.to_string(),
        target: target(terminal_id),
        binary: Some(binary),
    })
}

fn input(terminal_id: &str, data_b64: &str) -> ClientCommand {
    ClientCommand::ShellInput(ShellInput {
        r#type: ShellInput::TYPE.to_string(),
        target: target(terminal_id),
        data_b64: data_b64.to_string(),
    })
}

fn resize(terminal_id: &str, cols: i64, rows: i64) -> ClientCommand {
    ClientCommand::ShellResize(ShellResize {
        r#type: ShellResize::TYPE.to_string(),
        target: target(terminal_id),
        cols,
        rows,
    })
}

fn claim(terminal_id: &str) -> ClientCommand {
    ClientCommand::ShellClaim(ShellClaim {
        r#type: ShellClaim::TYPE.to_string(),
        target: target(terminal_id),
    })
}

fn close(terminal_id: &str) -> ClientCommand {
    ClientCommand::ShellClose(ShellClose {
        r#type: ShellClose::TYPE.to_string(),
        target: target(terminal_id),
    })
}

fn list() -> ClientCommand {
    ClientCommand::ShellList(ShellList {
        r#type: ShellList::TYPE.to_string(),
        request_id: Some("r-list".to_string()),
    })
}

// ------------------------------------------------------------------ //
// Authorization — every operation, not only open
// ------------------------------------------------------------------ //

#[test]
fn a_remote_owner_is_refused_every_shell_operation_and_never_becomes_a_viewer() {
    let h = Harness::new();
    let local = h.owner("c-local", "u1");
    h.manager.handle(&open(Some(r"C:\work"), None), &local.ctx);
    let terminal_id = local.opened_id();

    // Same principal, arriving over the relay. It is the *owner* of this machine, and that is
    // exactly the case §4 says role does not answer.
    let remote = h.connection("relay:m1:u1", "u1", false);
    for command in [
        open(Some(r"C:\work"), None),
        list(),
        attach(&terminal_id, false),
        input(&terminal_id, "aGk="),
        resize(&terminal_id, 100, 30),
        ClientCommand::ShellSnapshotCmd(ShellSnapshotCmd {
            r#type: ShellSnapshotCmd::TYPE.to_string(),
            target: target(&terminal_id),
        }),
        claim(&terminal_id),
        close(&terminal_id),
        ClientCommand::ShellDetach(ShellDetach {
            r#type: ShellDetach::TYPE.to_string(),
            target: target(&terminal_id),
        }),
    ] {
        assert!(
            h.manager.handle(&command, &remote.ctx),
            "the manager ignored a shell command"
        );
    }
    assert_eq!(
        remote.names(),
        vec!["shell.error"; 9],
        "an operation slipped past the locality check"
    );
    assert!(remote
        .errors()
        .iter()
        .all(|m| m.contains("did not come from this machine")));
    // Nothing it sent may have made it a broadcast recipient.
    assert_eq!(h.manager.count(), 1);
    h.manager.handle(&close(&terminal_id), &local.ctx);
    assert!(
        !remote.names().contains(&"shell.closed"),
        "a refused caller received a broadcast about somebody's terminal"
    );
}

#[test]
fn a_collaborator_cannot_open_a_terminal_and_is_told_so_without_learning_anything_else() {
    let h = Harness::new();
    h.roles
        .lock()
        .unwrap()
        .insert("u-collab".to_string(), Role::Collaborator);
    let c = h.owner("c1", "u-collab");
    h.manager.handle(&open(None, None), &c.ctx);
    assert_eq!(c.names(), vec!["shell.error"]);
    assert_eq!(
        c.errors()[0],
        "this caller's role does not permit a terminal on this machine"
    );
    assert_eq!(h.manager.count(), 0);
    assert!(
        h.log.entries().iter().all(|e| !e.starts_with("spawn:")),
        "a refusal spawned a shell"
    );
}

#[test]
fn one_owner_cannot_reach_another_owners_terminal_and_every_refusal_reads_the_same() {
    // Two principals, both owner-role, both local. A terminal id is an *address*, and §4 is
    // explicit that its randomness is not an authorization check.
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();

    let b = h.owner("c-b", "u-b");
    for command in [
        attach(&terminal_id, false),
        input(&terminal_id, "aGk="),
        resize(&terminal_id, 100, 30),
        claim(&terminal_id),
        ClientCommand::ShellSnapshotCmd(ShellSnapshotCmd {
            r#type: ShellSnapshotCmd::TYPE.to_string(),
            target: target(&terminal_id),
        }),
    ] {
        h.manager.handle(&command, &b.ctx);
    }
    assert_eq!(b.errors(), vec!["no such terminal"; 5]);

    // …and a terminal that never existed is indistinguishable from one that is not yours.
    b.clear();
    h.manager.handle(&attach("t-nonexistent", false), &b.ctx);
    assert_eq!(b.errors(), vec!["no such terminal"]);
}

#[test]
fn list_returns_only_this_principals_terminals() {
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    let b = h.owner("c-b", "u-b");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    h.manager.handle(&open(Some(r"C:\b"), None), &b.ctx);
    b.clear();
    h.manager.handle(&list(), &b.ctx);
    let DaemonEvent::ShellListResult(result) = &b.events()[0] else {
        panic!("not a list result")
    };
    assert_eq!(
        result.terminals.len(),
        1,
        "one owner saw another's terminal"
    );
    assert_eq!(result.terminals[0].cwd, r"C:\b");
}

#[test]
fn closing_someone_elses_terminal_is_acknowledged_rather_than_refused() {
    // Idempotency must not become an oracle: if "gone" and "not yours" answered differently, a
    // caller could enumerate the ids on this machine by watching which were acknowledged.
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();

    let b = h.owner("c-b", "u-b");
    h.manager.handle(&close(&terminal_id), &b.ctx);
    h.manager.handle(&close("t-never-existed"), &b.ctx);
    assert_eq!(b.names(), vec!["shell.closed", "shell.closed"]);
    assert!(b.errors().is_empty());
    // …and it did not actually close anything.
    assert_eq!(h.manager.count(), 1);
}

#[test]
fn a_withdrawn_role_stops_the_byte_stream_on_the_next_frame_not_on_the_next_command() {
    // §4 puts output delivery inside the authorization boundary. Checking only at attach would make
    // a revocation a delay.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&attach(&terminal_id, false), &c.ctx);
    let bytes = h.bytes_for(&terminal_id);

    c.clear();
    bytes.emit(&bytes.snapshot());
    assert_eq!(
        c.names(),
        vec!["shell.snapshot"],
        "an attached owner received nothing"
    );

    h.roles
        .lock()
        .unwrap()
        .insert("u1".to_string(), Role::Observer);
    c.clear();
    bytes.emit(&bytes.snapshot());
    assert!(
        c.names().is_empty(),
        "bytes reached a principal whose role was withdrawn"
    );
    // And the subscription is dropped rather than merely filtered, so the byte path stops doing
    // work for a viewer that will never be allowed another frame.
    assert_eq!(
        bytes.subscriber_count(),
        0,
        "the dead subscription was left in place"
    );
}

#[test]
fn the_binary_path_is_gated_by_the_same_check_as_the_text_path() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&attach(&terminal_id, true), &c.ctx);
    let bytes = h.bytes_for(&terminal_id);

    bytes.emit_binary();
    assert_eq!(c.recorder.binary.lock().unwrap().len(), 1);

    h.roles
        .lock()
        .unwrap()
        .insert("u1".to_string(), Role::Observer);
    bytes.emit_binary();
    assert_eq!(
        c.recorder.binary.lock().unwrap().len(),
        1,
        "raw frames outlived the role that authorized them"
    );
}

#[test]
fn a_client_that_did_not_ask_for_binary_gets_no_raw_frames_even_on_a_raw_transport() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&attach(&terminal_id, false), &c.ctx);
    h.bytes_for(&terminal_id).emit_binary();
    assert!(c.recorder.binary.lock().unwrap().is_empty());
}

/// The negotiation is **askable**, not merely enforced after the fact.
///
/// Dropping a frame the byte path should never have built is the cheap half. The half that matters
/// is that a byte path can *ask* first: a real `ShellBytes` decides per subscriber whether to build
/// a raw sender at all, and its fan-out prefers that sender wherever one exists. A sink that
/// answered `true` here while `send_binary` silently dropped everything would leave that viewer
/// receiving nothing at all — no raw frames, and no base64 ones either, because the fan-out believed
/// it had a byte path. So the answer has to be the same three-part decision `send_binary` enforces.
#[test]
fn a_subscriber_reports_whether_it_takes_raw_frames_so_a_byte_path_can_ask_before_building_one() {
    let h = Harness::new();
    let raw = h.owner("c-raw", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &raw.ctx);
    let terminal_id = raw.opened_id();
    h.manager.handle(&attach(&terminal_id, true), &raw.ctx);
    assert!(h.bytes_for(&terminal_id).accepts_binary_of("c-raw"));

    // Same client, same transport, no request for bytes.
    let text = h.owner("c-text", "u1");
    h.manager.handle(&attach(&terminal_id, false), &text.ctx);
    assert!(!h.bytes_for(&terminal_id).accepts_binary_of("c-text"));

    // Asked for bytes, but the channel re-encodes them — a relay hop. The client's wish is not the
    // deciding half, which is exactly the case a `wants_binary`-only answer would get wrong.
    let relayed = h.connection_over("c-relay", "u1", true, false);
    h.manager.handle(&attach(&terminal_id, true), &relayed.ctx);
    assert!(!h.bytes_for(&terminal_id).accepts_binary_of("c-relay"));
}

// ------------------------------------------------------------------ //
// The keyboard
// ------------------------------------------------------------------ //

#[test]
fn the_opener_holds_the_keyboard_and_a_second_view_must_claim_it() {
    let h = Harness::new();
    let a = h.owner("c-a", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();

    // A second *connection* of the same principal — a second window, which is the ordinary case.
    let b = h.owner("c-b", "u1");
    h.manager.handle(&attach(&terminal_id, false), &b.ctx);
    b.clear();
    h.manager.handle(&input(&terminal_id, "aGk="), &b.ctx);
    assert_eq!(
        b.errors(),
        vec!["another view holds this terminal's keyboard; claim it to take over"]
    );
    assert!(
        !h.log.entries().iter().any(|e| e.starts_with("write:")),
        "a view without the keyboard wrote to the shell"
    );

    a.clear();
    b.clear();
    h.manager.handle(&claim(&terminal_id), &b.ctx);
    // Both views are told, each from its own point of view — the whole reason this is a message.
    let writer_of = |c: &Connection| {
        c.events()
            .iter()
            .find_map(|e| match e {
                DaemonEvent::ShellWriter(w) => Some(w.controlling),
                _ => None,
            })
            .expect("no shell.writer")
    };
    assert!(
        writer_of(&b),
        "the claimant was not told it holds the keyboard"
    );
    assert!(
        !writer_of(&a),
        "the previous holder was not told it lost it"
    );

    h.manager.handle(&input(&terminal_id, "aGk="), &b.ctx);
    assert!(h.log.entries().contains(&"write:hi".to_string()));
}

#[test]
fn resize_follows_the_writer_and_tells_every_viewer_the_new_shape() {
    let h = Harness::new();
    let a = h.owner("c-a", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();
    let b = h.owner("c-b", "u1");
    h.manager.handle(&attach(&terminal_id, false), &b.ctx);

    b.clear();
    h.manager.handle(&resize(&terminal_id, 132, 43), &b.ctx);
    assert_eq!(
        b.errors(),
        vec!["another view holds this terminal's keyboard; claim it to take over"]
    );
    assert!(!h.log.entries().iter().any(|e| e.starts_with("resize:")));

    a.clear();
    b.clear();
    h.manager.handle(&resize(&terminal_id, 132, 43), &a.ctx);
    assert!(h.log.entries().contains(&"resize:132x43".to_string()));
    // Everyone watching, because the size is a property of the terminal and every other view is now
    // letterboxing against a screen that changed shape.
    assert!(a.names().contains(&"shell.snapshot"));
    assert!(b.names().contains(&"shell.snapshot"));
}

#[test]
fn geometry_outside_the_schemas_range_is_clamped_rather_than_allocated() {
    // The generated Rust types carry a bare `i64`; the zod schema's 1..=1000 bound is what stops a
    // caller choosing how large a screen buffer this daemon allocates.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager
        .handle(&resize(&terminal_id, i64::from(i32::MAX), -5), &c.ctx);
    assert!(
        h.log.entries().contains(&"resize:1000x1".to_string()),
        "{:?}",
        h.log.entries()
    );
}

#[test]
fn a_view_that_holds_no_keyboard_is_told_to_claim_one() {
    let h = Harness::new();
    let a = h.owner("c-a", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();
    // The holder disconnects; the keyboard is released rather than left held by a dead socket.
    h.manager.on_disconnect("c-a");

    let b = h.owner("c-b", "u1");
    h.manager.handle(&input(&terminal_id, "aGk="), &b.ctx);
    assert_eq!(
        b.errors(),
        vec!["no view holds this terminal's keyboard; claim it first"]
    );
}

#[test]
fn malformed_base64_is_refused_rather_than_delivered_as_different_bytes() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    c.clear();
    h.manager
        .handle(&input(&terminal_id, "not!base64!"), &c.ctx);
    assert_eq!(c.errors(), vec!["this terminal input is not valid base64"]);
    assert!(!h.log.entries().iter().any(|e| e.starts_with("write:")));
}

// ------------------------------------------------------------------ //
// Where a shell starts
// ------------------------------------------------------------------ //

#[test]
fn a_relative_cwd_is_refused_before_anything_is_spawned() {
    // The measured hole: `.` opens the shell in the daemon's own directory on both runtimes, while
    // `ShellInfo.cwd` reports `.` to every viewer. See `crate::cwd`.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some("."), None), &c.ctx);
    assert_eq!(c.names(), vec!["shell.error"]);
    assert!(c.errors()[0].contains("absolute path"), "{}", c.errors()[0]);
    assert!(
        !h.log.entries().iter().any(|e| e.starts_with("spawn:")),
        "a refused cwd spawned a shell"
    );
    assert_eq!(h.manager.count(), 0);
}

#[test]
fn the_cwd_rules_follow_the_injected_flavor_so_a_posix_path_is_not_judged_by_windows_rules() {
    let posix = Harness::with(ShellLimits::default(), cadre_fs::paths::Flavor::Posix);
    let c = posix.owner("c1", "u1");
    posix
        .manager
        .handle(&open(Some("/srv/project"), None), &c.ctx);
    assert_eq!(c.names(), vec!["shell.opened"]);
    // The same string is rooted-but-driveless on Windows, where it binds to the daemon's drive.
    let windows = Harness::new();
    let w = windows.owner("c1", "u1");
    windows
        .manager
        .handle(&open(Some("/srv/project"), None), &w.ctx);
    assert_eq!(w.names(), vec!["shell.error"]);
}

#[test]
fn a_project_that_this_daemon_does_not_have_is_refused_rather_than_counted() {
    // `projectId` is what the per-project cap counts against and it arrives from the client, so an
    // unchecked one is a cap a caller opts out of by inventing a project per terminal.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(None, Some("p-invented")), &c.ctx);
    assert_eq!(c.errors(), vec!["this daemon has no project p-invented"]);
    assert_eq!(h.manager.count(), 0);
}

#[test]
fn a_named_project_decides_the_cwd_when_the_caller_gives_none() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(None, Some("p1")), &c.ctx);
    let DaemonEvent::ShellOpened(opened) = &c.events()[0] else {
        panic!("not opened")
    };
    assert_eq!(opened.terminal.cwd, r"C:\projects\p1");
    assert_eq!(opened.terminal.project_id.as_deref(), Some("p1"));
    // …and with neither, the daemon's configured default.
    let c2 = h.owner("c2", "u1");
    h.manager.handle(&open(None, None), &c2.ctx);
    let DaemonEvent::ShellOpened(opened) = &c2.events()[0] else {
        panic!("not opened")
    };
    assert_eq!(opened.terminal.cwd, r"C:\default");
}

// ------------------------------------------------------------------ //
// Caps
// ------------------------------------------------------------------ //

#[test]
fn the_per_principal_cap_is_counted_not_estimated() {
    let h = Harness::with(
        ShellLimits {
            per_principal: 2,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    let c = h.owner("c1", "u1");
    for _ in 0..3 {
        h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    }
    assert_eq!(h.manager.count(), 2);
    assert_eq!(
        c.errors(),
        vec!["you already have 2 terminals open, which is the limit"]
    );
}

#[test]
fn the_per_project_cap_counts_across_principals_and_the_per_principal_one_does_not() {
    // §5 asks for a per-*project* cap; one that stopped at the caller's own terminals would be a
    // second per-principal cap wearing a project's name.
    let h = Harness::with(
        ShellLimits {
            per_project: 2,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    let a = h.owner("c-a", "u-a");
    let b = h.owner("c-b", "u-b");
    h.manager.handle(&open(None, Some("p1")), &a.ctx);
    h.manager.handle(&open(None, Some("p1")), &b.ctx);
    b.clear();
    h.manager.handle(&open(None, Some("p1")), &b.ctx);
    assert_eq!(
        b.errors(),
        vec!["this project already has 2 terminals open, which is the limit"]
    );
    // …while a terminal outside the project is unaffected.
    b.clear();
    h.manager.handle(&open(Some(r"C:\elsewhere"), None), &b.ctx);
    assert_eq!(b.names(), vec!["shell.opened"]);
}

#[test]
fn the_global_cap_is_the_one_that_is_not_redundant() {
    // Individually bounded rings are collectively unbounded, and a per-principal cap alone
    // multiplies by however many principals exist.
    let h = Harness::with(
        ShellLimits {
            global: 2,
            per_principal: 8,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    let a = h.owner("c-a", "u-a");
    let b = h.owner("c-b", "u-b");
    let c = h.owner("c-c", "u-c");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    h.manager.handle(&open(Some(r"C:\b"), None), &b.ctx);
    h.manager.handle(&open(Some(r"C:\c"), None), &c.ctx);
    assert_eq!(
        c.errors(),
        vec!["this daemon is already running 2 terminals, which is its limit"]
    );
}

#[test]
fn a_failing_open_still_costs_a_rate_token() {
    // The one case with no other bound: a caller whose every open fails adds nothing to the
    // terminal count, so no count cap ever engages.
    let h = Harness::with(
        ShellLimits {
            open_burst: 3,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    *h.spawn_fails.lock().unwrap() = true;
    let c = h.owner("c1", "u1");
    for _ in 0..4 {
        h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    }
    assert_eq!(h.manager.count(), 0);
    let errors = c.errors();
    assert_eq!(errors.len(), 4);
    assert!(
        errors[0].starts_with("could not start a terminal"),
        "{}",
        errors[0]
    );
    assert_eq!(
        errors[3],
        "too many terminals opened just now; wait a moment (limit 3 per 10s)"
    );
}

#[test]
fn a_refused_cwd_costs_a_rate_token_too() {
    // Same argument, one exit earlier: a refusal that costs nothing is a refusal a caller can
    // repeat as fast as the socket allows.
    let h = Harness::with(
        ShellLimits {
            open_burst: 2,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    let c = h.owner("c1", "u1");
    for _ in 0..3 {
        h.manager.handle(&open(Some("."), None), &c.ctx);
    }
    assert_eq!(
        c.errors()[2],
        "too many terminals opened just now; wait a moment (limit 2 per 10s)"
    );
}

// ------------------------------------------------------------------ //
// Lifecycle
// ------------------------------------------------------------------ //

#[test]
fn every_terminal_ends_the_same_way_and_the_flush_happens_before_anybody_is_told() {
    // The ordering rule `ShellBytes::dispose` states: a client may tear its panel down the instant
    // it sees `shell.closed`, so bytes that arrive afterwards land on a view that has gone.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&close(&terminal_id), &c.ctx);

    let dispose = h.log.index_of("dispose").expect("no dispose");
    let clear = h.log.index_of("clear_ring").expect("no clear_ring");
    let told = h.log.index_of("c1<-shell.closed").expect("nobody was told");
    assert!(
        dispose < told,
        "the pending batch was not flushed before shell.closed: {:?}",
        h.log.entries()
    );
    assert!(
        clear < told,
        "the ring was still live when the viewer was told: {:?}",
        h.log.entries()
    );
    assert_eq!(h.manager.count(), 0);
    assert_eq!(
        h.retired.lock().unwrap()[0].reason,
        ShellClosedReason::Closed
    );
    assert_eq!(
        h.retired.lock().unwrap()[0].retained_bytes,
        0,
        "the ring was not cleared"
    );
}

#[test]
fn a_shell_that_exits_on_its_own_reaps_exactly_the_way_an_explicit_close_does() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    c.clear();
    h.fire_exit(0, 3);
    let DaemonEvent::ShellClosed(closed) = &c.events()[0] else {
        panic!("not closed")
    };
    assert_eq!(closed.reason, ShellClosedReason::Exited);
    assert_eq!(closed.exit_code, Some(3));
    assert_eq!(h.manager.count(), 0);
    assert_eq!(h.retired.lock().unwrap()[0].retained_bytes, 0);
    assert!(h.log.contains_in_order("dispose", "c1<-shell.closed"));
}

#[test]
fn closing_twice_is_idempotent_and_the_process_is_killed_once() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&close(&terminal_id), &c.ctx);
    h.manager.handle(&close(&terminal_id), &c.ctx);
    assert_eq!(
        h.processes.lock().unwrap()[0].closes.lock().unwrap().len(),
        1
    );
    assert_eq!(
        h.retired.lock().unwrap().len(),
        1,
        "one terminal retired twice"
    );
}

#[test]
fn revoking_a_principal_takes_the_retained_output_with_it() {
    // §7: the ring is cleared on revocation as well as on close, or the next thing that principal
    // regains access to hands back the screen from before the revocation.
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    let b = h.owner("c-b", "u-b");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    h.manager.handle(&open(Some(r"C:\b"), None), &b.ctx);
    h.manager.revoke("u-a");
    assert_eq!(
        h.manager.count(),
        1,
        "revocation took somebody else's terminal too"
    );
    let retired = h.retired.lock().unwrap();
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].reason, ShellClosedReason::Revoked);
    assert_eq!(retired[0].retained_bytes, 0);
}

#[test]
fn a_disconnect_keeps_the_terminal_but_drops_the_subscription_and_the_keyboard() {
    // Ownership is by principal, and a panel must survive a reload; keying it by connection would
    // close the terminal on every window refresh.
    let h = Harness::new();
    let a = h.owner("c-a", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();
    h.manager.handle(&attach(&terminal_id, false), &a.ctx);
    let bytes = h.bytes_for(&terminal_id);
    assert_eq!(bytes.subscriber_count(), 1);

    h.manager.on_disconnect("c-a");
    assert_eq!(h.manager.count(), 1, "a reload closed the terminal");
    assert_eq!(
        bytes.subscriber_count(),
        0,
        "frames are still being built for a dead socket"
    );

    // The same principal comes back on a new connection and can take the keyboard.
    let b = h.owner("c-b", "u1");
    h.manager.handle(&claim(&terminal_id), &b.ctx);
    h.manager.handle(&input(&terminal_id, "aGk="), &b.ctx);
    assert!(h.log.entries().contains(&"write:hi".to_string()));
}

#[test]
fn stop_all_kills_every_shell_forcibly_and_refuses_new_ones() {
    // §5: all shells die with `cadred`. Forced, because the graceful path escalates on a timer and
    // a process about to exit cannot promise to still be here when it fires.
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    h.manager.handle(&open(Some(r"C:\b"), None), &c.ctx);
    c.clear();
    h.manager.stop_all();
    assert_eq!(h.manager.count(), 0);
    for process in h.processes.lock().unwrap().iter() {
        assert_eq!(
            *process.closes.lock().unwrap(),
            vec![true],
            "a shutdown close was not forced"
        );
    }
    assert_eq!(
        c.events()
            .iter()
            .filter(|e| matches!(e, DaemonEvent::ShellClosed(closed) if closed.reason == ShellClosedReason::DaemonStopping))
            .count(),
        2
    );
    c.clear();
    h.manager.handle(&open(Some(r"C:\c"), None), &c.ctx);
    assert_eq!(c.errors(), vec!["this daemon is shutting down"]);
}

#[test]
fn an_ordinary_close_is_not_forced() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    let terminal_id = c.opened_id();
    h.manager.handle(&close(&terminal_id), &c.ctx);
    assert_eq!(
        *h.processes.lock().unwrap()[0].closes.lock().unwrap(),
        vec![false]
    );
}

#[test]
fn a_terminal_id_is_never_reused() {
    // §7. The cheapest way to guarantee an id is never reused across principals is never to reuse
    // one at all.
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let first = a.opened_id();
    h.manager.handle(&close(&first), &a.ctx);
    let b = h.owner("c-b", "u-b");
    h.manager.handle(&open(Some(r"C:\b"), None), &b.ctx);
    assert_ne!(b.opened_id(), first);
    assert_eq!(*h.next.lock().unwrap(), 2);
}

#[test]
fn terminal_activity_reaches_the_owner_and_nobody_else() {
    // Straight to this terminal's authorized viewers, never through a global handler: that is the
    // fan-out that would put one principal's terminal activity on every connection.
    let h = Harness::new();
    let a = h.owner("c-a", "u-a");
    let b = h.owner("c-b", "u-b");
    h.manager.handle(&open(Some(r"C:\a"), None), &a.ctx);
    let terminal_id = a.opened_id();
    // `b` becomes a viewer by issuing any authorized command.
    h.manager.handle(&list(), &b.ctx);
    a.clear();
    b.clear();

    let bytes = h.bytes_for(&terminal_id);
    (bytes.on_activity)(DaemonEvent::ShellActivity(
        cadre_protocol::generated::ShellActivity {
            r#type: cadre_protocol::generated::ShellActivity::TYPE.to_string(),
            terminal_id: terminal_id.clone(),
            idle: true,
        },
    ));
    assert_eq!(a.names(), vec!["shell.activity"]);
    assert!(
        b.names().is_empty(),
        "another principal was told about this terminal"
    );
}

#[test]
fn a_non_shell_command_is_left_alone() {
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    let other = ClientCommand::ClientHello(cadre_protocol::generated::ClientHello {
        r#type: cadre_protocol::generated::ClientHello::TYPE.to_string(),
        name: "x".to_string(),
        user_id: "u1".to_string(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
    });
    assert!(!h.manager.handle(&other, &c.ctx));
    assert!(c.events().is_empty());
}

impl Log {
    fn contains_in_order(&self, first: &str, second: &str) -> bool {
        match (self.index_of(first), self.index_of(second)) {
            (Some(a), Some(b)) => a < b,
            _ => false,
        }
    }
}

// ------------------------------------------------------------------ //
// Concurrency — the part `manager.ts` gets for free and this does not
// ------------------------------------------------------------------ //

/// A byte path and a process, with no bookkeeping: for the three tests below that build their own
/// manager because they need a different `new_id` or a re-entrant factory.
fn plain_bytes() -> ShellBytesFactory {
    Arc::new(|request: ShellBytesRequest| {
        Arc::new(FakeBytes {
            terminal_id: request.terminal_id,
            log: Arc::new(Log::default()),
            sinks: Mutex::new(BTreeMap::new()),
            cols: AtomicU16::new(80),
            rows: AtomicU16::new(24),
            retained: AtomicU64::new(0),
            on_activity: request.on_activity,
        }) as Arc<dyn ShellBytes>
    })
}

type SpawnFn = Arc<
    dyn Fn(&cadre_adapter::pty::SpawnShellOptions) -> Result<Arc<dyn ShellProcess>, std::io::Error>
        + Send
        + Sync,
>;

fn counting_spawn(seen: &Arc<Mutex<Vec<Arc<FakeProcess>>>>) -> SpawnFn {
    let seen = Arc::clone(seen);
    Arc::new(move |_| {
        let process = Arc::new(FakeProcess {
            pid: 2000 + u32::try_from(seen.lock().unwrap().len()).unwrap(),
            shell: "cmd.exe".to_string(),
            log: Arc::new(Log::default()),
            closes: Mutex::new(Vec::new()),
            exit: Mutex::new(None),
        });
        seen.lock().unwrap().push(Arc::clone(&process));
        Ok(process as Arc<dyn ShellProcess>)
    })
}

#[test]
fn a_role_withdrawn_while_the_shell_was_starting_leaves_no_terminal_behind() {
    // The window a single-threaded original does not have: `principal_for` answers, the lock is
    // released for the spawn, and a `revoke` landing there finds nothing in `terminals` to retire.
    // Without phase four the shell would run forever, unreachable, holding a global-cap slot.
    let h = Harness::new();
    let roles = Arc::clone(&h.roles);
    *h.during_spawn.lock().unwrap() = Some(Box::new(move || {
        roles
            .lock()
            .unwrap()
            .insert("u1".to_string(), Role::Observer);
    }));
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);

    assert_eq!(
        h.manager.count(),
        0,
        "an orphan terminal survived the revocation"
    );
    assert_eq!(c.errors(), vec!["no such terminal"]);
    // Retired properly rather than merely forgotten: process killed, ring cleared, record removed.
    assert_eq!(
        *h.processes.lock().unwrap()[0].closes.lock().unwrap(),
        vec![false]
    );
    let retired = h.retired.lock().unwrap();
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].reason, ShellClosedReason::Revoked);
    assert_eq!(retired[0].retained_bytes, 0);
}

#[test]
fn a_shutdown_that_lands_while_a_shell_is_starting_still_kills_it() {
    // `stop_all` retires what is in `terminals`; a terminal inserted after the sweep would be one
    // the shutdown never saw, which is "all shells die with cadred" broken by a race.
    let h = Harness::new();
    let manager = Arc::downgrade(&h.manager);
    *h.during_spawn.lock().unwrap() = Some(Box::new(move || {
        if let Some(manager) = manager.upgrade() {
            manager.stop_all();
        }
    }));
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);

    assert_eq!(h.manager.count(), 0);
    assert_eq!(c.errors(), vec!["this daemon is shutting down"]);
    // Forced, like every other shutdown close — and it must not have been left running.
    assert_eq!(
        *h.processes.lock().unwrap()[0].closes.lock().unwrap(),
        vec![true]
    );
}

#[test]
fn the_manager_lock_is_not_held_while_the_byte_path_is_being_built() {
    /*
     * The deadlock this crate must not have. A byte path that reported activity synchronously from
     * inside the factory would call `broadcast_from` on this thread, which takes the same
     * non-reentrant mutex — so if `open` still held it, the daemon would stop here and never
     * return. Under a lock the assertion below is unreachable rather than false, so the work runs
     * on its own thread and the *timeout* is the assertion.
     */
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let reentrant: ShellBytesFactory = Arc::new(|request: ShellBytesRequest| {
            // Straight back into the manager, on this thread, before the factory has returned.
            (request.on_activity)(DaemonEvent::ShellActivity(
                cadre_protocol::generated::ShellActivity {
                    r#type: cadre_protocol::generated::ShellActivity::TYPE.to_string(),
                    terminal_id: request.terminal_id.clone(),
                    idle: false,
                },
            ));
            Arc::new(FakeBytes {
                terminal_id: request.terminal_id,
                log: Arc::new(Log::default()),
                sinks: Mutex::new(BTreeMap::new()),
                cols: AtomicU16::new(80),
                rows: AtomicU16::new(24),
                retained: AtomicU64::new(0),
                on_activity: request.on_activity,
            }) as Arc<dyn ShellBytes>
        });
        let seen = Arc::new(Mutex::new(Vec::new()));
        let manager = ShellManager::builder(Arc::new(|_| Some(Role::Owner)), reentrant)
            .is_elevated(Arc::new(|| false))
            .spawn(counting_spawn(&seen))
            .flavor(cadre_fs::paths::Flavor::Windows)
            .default_cwd(Arc::new(|| r"C:\default".to_string()))
            .build();
        let recorder = Arc::new(Recorder {
            log: Arc::new(Log::default()),
            name: "c1".to_string(),
            events: Mutex::new(Vec::new()),
            binary: Mutex::new(Vec::new()),
            raw: false,
        });
        let ctx = Arc::new(ReplyContext::new(
            "c1".to_string(),
            true,
            recorder as Arc<dyn ReplyChannel>,
        ));
        ctx.set_identity(CallerIdentity {
            user_id: "u1".to_string(),
            name: "u1".to_string(),
        });
        manager.handle(&open(Some(r"C:\a"), None), &ctx);
        let _ = tx.send(manager.count());
    });
    let opened = rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("open deadlocked: the lock was held across the byte-path factory");
    assert_eq!(opened, 1);
}

#[test]
fn a_terminal_id_that_is_already_in_use_is_refused_rather_than_inserted_over() {
    /*
     * `new_id` is injected, and `BTreeMap::insert` *replaces*. A collision would drop a live
     * terminal out of the map with its ring uncleared and its process unkilled — an orphan that no
     * longer counts against any cap. The default generator is a v4 UUID so this cannot happen by
     * chance, which is exactly why it needs a test rather than an argument.
     */
    let seen = Arc::new(Mutex::new(Vec::new()));
    let manager = ShellManager::builder(Arc::new(|_| Some(Role::Owner)), plain_bytes())
        .is_elevated(Arc::new(|| false))
        .spawn(counting_spawn(&seen))
        // Every call answers the same id.
        .new_id(Arc::new(|| "t-collide".to_string()))
        .flavor(cadre_fs::paths::Flavor::Windows)
        .default_cwd(Arc::new(|| r"C:\default".to_string()))
        .build();
    let h = Harness::new();
    let c = h.owner("c1", "u1");
    manager.handle(&open(Some(r"C:\a"), None), &c.ctx);
    assert_eq!(c.names(), vec!["shell.opened"]);
    c.clear();
    manager.handle(&open(Some(r"C:\b"), None), &c.ctx);
    assert_eq!(c.errors(), vec!["could not name a terminal; try again"]);
    assert_eq!(
        manager.count(),
        1,
        "a live terminal was replaced by a colliding id"
    );
    // …and the second open never reached a spawn, so there is no unreachable process.
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn a_reservation_counts_against_the_caps_while_the_shell_is_still_starting() {
    // Two opens racing for the last slot must not both see room. The second runs from inside the
    // first's spawn — that is, while the first holds a reservation and no terminal exists yet. It
    // can only run at all because the lock is not held there, which is the same property the
    // deadlock test asserts, applied to the caps.
    let h = Harness::with(
        ShellLimits {
            global: 1,
            ..ShellLimits::default()
        },
        cadre_fs::paths::Flavor::Windows,
    );
    let manager = Arc::downgrade(&h.manager);
    let refusals = Arc::new(Mutex::new(Vec::<String>::new()));
    let collected = Arc::clone(&refusals);
    *h.during_spawn.lock().unwrap() = Some(Box::new(move || {
        let Some(manager) = manager.upgrade() else {
            return;
        };
        struct Collect(Arc<Mutex<Vec<String>>>);
        impl ReplyChannel for Collect {
            fn reply(&self, event: &DaemonEvent) {
                if let DaemonEvent::ShellError(e) = event {
                    self.0.lock().unwrap().push(e.message.clone());
                }
            }
        }
        let ctx = Arc::new(ReplyContext::new(
            "c2".to_string(),
            true,
            Arc::new(Collect(Arc::clone(&collected))) as Arc<dyn ReplyChannel>,
        ));
        ctx.set_identity(CallerIdentity {
            user_id: "u2".to_string(),
            name: "u2".to_string(),
        });
        manager.handle(&open(Some(r"C:\b"), None), &ctx);
    }));
    let c = h.owner("c1", "u1");
    h.manager.handle(&open(Some(r"C:\a"), None), &c.ctx);

    assert_eq!(h.manager.count(), 1);
    assert_eq!(
        *refusals.lock().unwrap(),
        vec!["this daemon is already running 1 terminals, which is its limit"],
        "an in-flight open did not count against the global cap"
    );
}
