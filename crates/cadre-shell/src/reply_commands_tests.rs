use super::*;
use cadre_protocol::generated::{ReplyCommandStop, Role};
use cadre_transport::{CallerIdentity, ReplyChannel};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Wire;
impl ReplyChannel for Wire {
    fn reply(&self, _: &DaemonEvent) {}
}

fn rig(spawn: SpawnCommand) -> (ReplyCommands, Arc<ReplyContext>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let runs = ReplyCommands::with_spawn(
        ShellAuthorizerDeps {
            role_for: Arc::new(|_| Some(Role::Owner)),
            is_elevated: Arc::new(|| false),
        },
        Arc::new(|_| panic!("the injected spawn never returns a process")),
        Arc::new(move |_, _| Ok((cwd.clone(), 1))),
        Arc::new(|_, _, _, _, _| panic!("cancelled or failed runs must not report")),
        Arc::new(ShellProcessRegistry::new(dir.path().join("shells.json"))),
        spawn,
    );
    let ctx = Arc::new(ReplyContext::new("test".into(), true, Arc::new(Wire)));
    ctx.set_identity(CallerIdentity {
        user_id: "owner".into(),
        name: "Owner".into(),
    });
    (runs, ctx, dir)
}

fn start(runs: ReplyCommands, ctx: Arc<ReplyContext>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        runs.handle(
            &ClientCommand::ReplyCommandRun(ReplyCommandRun {
                r#type: ReplyCommandRun::TYPE.into(),
                run_id: "run".into(),
                session_id: "session".into(),
                source_id: "reply".into(),
                command: "echo hello".into(),
            }),
            &ctx,
        );
    })
}

fn stop(
    runs: ReplyCommands,
    ctx: Arc<ReplyContext>,
    ack: mpsc::Sender<()>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        runs.handle(
            &ClientCommand::ReplyCommandStop(ReplyCommandStop {
                r#type: ReplyCommandStop::TYPE.into(),
                run_id: "run".into(),
            }),
            &ctx,
        );
        ack.send(()).unwrap();
    })
}

fn wait_for(runs: &ReplyCommands, predicate: impl Fn(&Run) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if runs
            .0
            .state
            .lock()
            .unwrap()
            .runs
            .get("run")
            .is_some_and(&predicate)
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "reservation did not reach expected state"
        );
        std::thread::yield_now();
    }
}

#[test]
fn a_stopped_reservation_never_launches_after_the_gate_opens() {
    let spawns = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&spawns);
    let (runs, ctx, _dir) = rig(Arc::new(move |_, _| {
        count.fetch_add(1, Ordering::SeqCst);
        Err(std::io::Error::other("injected startup failure"))
    }));
    let gate = runs.0.launch_gate.lock().unwrap();
    let launching = start(runs.clone(), Arc::clone(&ctx));
    wait_for(&runs, |_| true);
    let (ack, received) = mpsc::channel();
    let stopping = stop(runs.clone(), ctx, ack);
    wait_for(&runs, |run| {
        run.info.status == ReplyCommandInfoStatus::Stopped
    });
    drop(gate);
    launching.join().unwrap();
    stopping.join().unwrap();
    received.recv().unwrap();
    assert_eq!(spawns.load(Ordering::SeqCst), 0);
    assert!(runs.0.state.lock().unwrap().runs["run"].finished);
}

#[test]
fn stop_does_not_acknowledge_while_a_process_is_still_being_spawned() {
    let (entered, spawning) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let released = Mutex::new(released);
    let (runs, ctx, _dir) = rig(Arc::new(move |_, _| {
        entered.send(()).unwrap();
        released.lock().unwrap().recv().unwrap();
        Err(std::io::Error::other("injected startup failure"))
    }));
    let launching = start(runs.clone(), Arc::clone(&ctx));
    spawning.recv_timeout(Duration::from_secs(5)).unwrap();
    let (ack, received) = mpsc::channel();
    let stopping = stop(runs.clone(), ctx, ack);
    wait_for(&runs, |run| {
        run.info.status == ReplyCommandInfoStatus::Stopped
    });
    let premature = received.recv_timeout(Duration::from_millis(50)).is_ok();
    release.send(()).unwrap();
    launching.join().unwrap();
    stopping.join().unwrap();
    assert!(
        !premature,
        "Stop returned before the pending launch completed"
    );
}
