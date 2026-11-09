//! Real PTY tests of reply-command ordering and authorization, with an injected session target.
#![cfg(not(windows))]
use cadre_protocol::generated::{ClientCommand, DaemonEvent, Role};
use cadre_shell::reply_commands::ReplyCommands;
use cadre_shell::{RealShellProcess, ShellAuthorizerDeps, ShellProcessRegistry};
use cadre_transport::{CallerIdentity, ReplyChannel, ReplyContext};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

type EventHook = Arc<dyn Fn(&DaemonEvent) + Send + Sync>;
#[derive(Default)]
struct Wire(Mutex<Vec<DaemonEvent>>, Mutex<Option<EventHook>>);
impl ReplyChannel for Wire {
    fn reply(&self, e: &DaemonEvent) {
        self.0.lock().unwrap().push(e.clone());
        let hook = self.1.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook(e);
        }
    }
}
struct Rig {
    runs: ReplyCommands,
    ctx: Arc<ReplyContext>,
    wire: Arc<Wire>,
    reports: Arc<Mutex<Vec<(i64, String)>>>,
    spawns: Arc<AtomicUsize>,
    dir: std::path::PathBuf,
}
impl Rig {
    fn new(local: bool, role: Role, elevated: bool) -> Self {
        Self::with_resolution_identity(local, role, elevated, false)
    }
    fn with_resolution_identity(
        local: bool,
        role: Role,
        elevated: bool,
        change_identity: bool,
    ) -> Self {
        Self::with_resolution_action(local, role, elevated, change_identity, Arc::new(|| {}))
    }
    fn with_resolution_action(
        local: bool,
        role: Role,
        elevated: bool,
        change_identity: bool,
        action: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let wire = Arc::new(Wire::default());
        let ctx = Arc::new(ReplyContext::new("connection".into(), local, wire.clone()));
        ctx.set_identity(CallerIdentity {
            user_id: "owner".into(),
            name: "Owner".into(),
        });
        let reports = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&reports);
        let spawns = Arc::new(AtomicUsize::new(0));
        let spawned = Arc::clone(&spawns);
        let dir =
            std::env::temp_dir().join(format!("cadre-reply-command-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let resolving_ctx = Arc::clone(&ctx);
        let runs = ReplyCommands::with_spawn(
            ShellAuthorizerDeps {
                role_for: Arc::new(move |_| Some(role)),
                is_elevated: Arc::new(move || elevated),
            },
            crate::shell::shell_bytes_factory(Arc::new(cadre_daemon::manager::TokioTimers)),
            Arc::new(move |sid, _user| {
                action();
                if change_identity {
                    resolving_ctx.set_identity(CallerIdentity {
                        user_id: "other".into(),
                        name: "Other".into(),
                    });
                }
                if sid == "session" {
                    Ok((cwd.clone(), 7))
                } else {
                    Err("unknown session".into())
                }
            }),
            Arc::new(move |info, epoch, output, _, identity| {
                assert_eq!(identity.user_id, "owner");
                assert_eq!(epoch, 7);
                collected
                    .lock()
                    .unwrap()
                    .push((info.exit_code.unwrap(), output));
            }),
            Arc::new(ShellProcessRegistry::new(dir.join("shells.json"))),
            Arc::new(move |options, command| {
                spawned.fetch_add(1, Ordering::SeqCst);
                RealShellProcess::spawn_command(options, command)
            }),
        );
        Self {
            runs,
            ctx,
            wire,
            reports,
            spawns,
            dir,
        }
    }
    fn send(&self, value: serde_json::Value) {
        let command: ClientCommand = serde_json::from_value(value).unwrap();
        assert!(self.runs.handle(&command, &self.ctx));
    }
    fn start(&self, id: &str, command: &str) {
        self.send(serde_json::json!({"type":"reply.command.run","runId":id,"sessionId":"session","sourceId":"message:1","command":command}));
    }
    fn errors(&self) -> Vec<String> {
        self.wire
            .0
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| {
                if let DaemonEvent::ReplyCommandError(e) = e {
                    Some(e.message.clone())
                } else {
                    None
                }
            })
            .collect()
    }
    async fn finished(&self, id: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if self.wire.0.lock().unwrap().iter().any(|e| matches!(e, DaemonEvent::ReplyCommandState(s) if s.run.run_id == id && s.run.exit_code.is_some())) { return; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("command should finish");
    }
}
impl Drop for Rig {
    fn drop(&mut self) {
        self.runs.stop_all();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn fast_exit_retains_output_status_and_submits_once_even_after_retry() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "printf 'fast-λ'; exit 7");
    r.finished("r").await;
    r.start("r", "printf 'fast-λ'; exit 7");
    r.send(serde_json::json!({"type":"reply.command.attach","runId":"r"}));
    assert!(r.errors().is_empty(), "{:?}", r.errors());
    assert_eq!(r.spawns.load(Ordering::SeqCst), 1);
    assert_eq!(*r.reports.lock().unwrap(), vec![(7, "fast-λ".into())]);
    let events = r.wire.0.lock().unwrap();
    assert!(matches!(&events[0], DaemonEvent::ReplyCommandState(s) if s.run.exit_code.is_none()));
    assert!(matches!(events.last(), Some(DaemonEvent::ShellSnapshot(s)) if !s.data_b64.is_empty()));
}
#[tokio::test]
async fn explicit_stop_kills_command_group_and_does_not_submit_a_result() {
    let r = Rig::new(true, Role::Owner, false);
    let command = "sleep 60 & echo $! > child.pid; wait";
    r.start("r", command);
    tokio::time::timeout(Duration::from_secs(3), async {
        while !r.dir.join("child.pid").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let child: u32 = std::fs::read_to_string(r.dir.join("child.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    r.send(serde_json::json!({"type":"reply.command.stop","runId":"r"}));
    r.finished("r").await;
    assert!(r.reports.lock().unwrap().is_empty());
    let state = cadre_process::command("ps")
        .args(["-p", &child.to_string(), "-o", "stat="])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&state.stdout);
    assert!(
        state.trim().is_empty() || state.trim().starts_with('Z'),
        "descendant still running: {state}"
    );
    r.start("r", command);
    assert_eq!(r.spawns.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn run_ids_cannot_be_reused_for_different_commands_or_sessions() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "exit 0");
    r.finished("r").await;
    r.start("r", "touch never");
    assert_eq!(r.spawns.load(Ordering::SeqCst), 1);
    assert!(r.errors().iter().any(|e| e.contains("already in use")));
    assert!(!r.dir.join("never").exists());
}
#[tokio::test]
async fn every_command_is_denied_for_remote_owners_observers_and_elevated_daemons() {
    for (local, role, elevated) in [
        (false, Role::Owner, false),
        (true, Role::Observer, false),
        (true, Role::Collaborator, false),
        (true, Role::Owner, true),
    ] {
        let r = Rig::new(local, role, elevated);
        r.start("r", "exit 0");
        for action in ["attach", "stop", "detach"] {
            r.send(serde_json::json!({"type":format!("reply.command.{action}"),"runId":"r"}));
        }
        assert_eq!(r.errors().len(), 4);
        assert_eq!(r.spawns.load(Ordering::SeqCst), 0);
    }
}
#[tokio::test]
async fn unknown_session_and_multiline_commands_never_spawn() {
    let r = Rig::new(true, Role::Owner, false);
    r.send(serde_json::json!({"type":"reply.command.run","runId":"r","sessionId":"unknown","sourceId":"m","command":"exit 0"}));
    r.start("r", "echo one\necho two");
    assert_eq!(r.errors().len(), 2);
    assert_eq!(r.spawns.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn another_principal_cannot_read_or_stop_a_run_and_revoke_clears_it() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "sleep 60");
    r.ctx.set_identity(CallerIdentity {
        user_id: "other".into(),
        name: "Other".into(),
    });
    r.send(serde_json::json!({"type":"reply.command.attach","runId":"r"}));
    r.send(serde_json::json!({"type":"reply.command.stop","runId":"r"}));
    assert_eq!(
        r.errors(),
        vec!["no such reply command", "no such reply command"]
    );
    r.runs.revoke("owner");
    assert!(r.reports.lock().unwrap().is_empty());
}
#[tokio::test]
async fn concurrent_limit_is_reserved_before_spawning() {
    let r = Rig::new(true, Role::Owner, false);
    for n in 0..5 {
        r.start(&format!("r{n}"), "sleep 60");
    }
    assert_eq!(r.spawns.load(Ordering::SeqCst), 4);
    assert!(r.errors().iter().any(|e| e.contains("limit reached")));
}

#[tokio::test]
async fn large_output_retains_a_bounded_screen_and_the_final_bytes() {
    let r = Rig::new(true, Role::Owner, false);
    r.start(
        "r",
        "awk 'BEGIN { for (i=0;i<400000;i++) printf \"x\"; printf \"TAIL\" }'",
    );
    r.finished("r").await;
    let reports = r.reports.lock().unwrap();
    assert_eq!(reports.len(), 1);
    assert!(reports[0].1.ends_with("TAIL"));
    assert!(reports[0].1.len() <= 262144 + 4096);
}

#[tokio::test]
async fn revocation_keeps_run_ids_retired_after_access_returns() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "printf once");
    r.finished("r").await;
    r.runs.revoke("owner");
    r.start("r", "printf once");
    assert_eq!(r.spawns.load(Ordering::SeqCst), 1);
    assert_eq!(r.reports.lock().unwrap().len(), 1);
    assert!(r.errors().iter().any(|e| e.contains("retired")));
}

#[tokio::test]
async fn authorization_changed_during_resolution_prevents_process_launch() {
    let r = Rig::with_resolution_identity(true, Role::Owner, false, true);
    r.start("r", "touch never");
    assert_eq!(r.spawns.load(Ordering::SeqCst), 0);
    assert!(!r.dir.join("never").exists());
    assert!(r
        .errors()
        .iter()
        .any(|e| e.contains("authorization changed")));
    assert!(r.reports.lock().unwrap().is_empty());
}

#[tokio::test]
async fn revoke_during_resolution_cancels_the_inflight_run_even_if_role_is_unchanged() {
    let manager = Arc::new(std::sync::OnceLock::<ReplyCommands>::new());
    let revoking = Arc::clone(&manager);
    let r = Rig::with_resolution_action(
        true,
        Role::Owner,
        false,
        false,
        Arc::new(move || revoking.get().unwrap().revoke("owner")),
    );
    assert!(manager.set(r.runs.clone()).is_ok());
    r.start("r", "touch never");
    assert_eq!(r.spawns.load(Ordering::SeqCst), 0);
    assert!(!r.dir.join("never").exists());
    assert!(r
        .errors()
        .iter()
        .any(|e| e.contains("revoked during target resolution")));
}

#[tokio::test]
async fn shell_exit_and_stop_clean_up_same_group_background_children() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "sh -c 'trap \"\" HUP; echo ready > ready; sleep 60' & echo $! > child.pid; while [ ! -f ready ]; do :; done; exit 7");
    tokio::time::timeout(Duration::from_secs(3), async {
        while !r.dir.join("ready").exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    })
    .await
    .unwrap();
    let child: u32 = std::fs::read_to_string(r.dir.join("child.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // macOS revokes the slave on the session leader's exit, so the reader may already have
    // drained and natural cleanup run. Linux can retain the terminal until the child exits.
    let stopping = r.reports.lock().unwrap().is_empty();
    if stopping {
        r.send(serde_json::json!({"type":"reply.command.stop","runId":"r"}));
    }
    r.finished("r").await;
    let state = cadre_process::command("ps")
        .args(["-p", &child.to_string(), "-o", "stat="])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&state.stdout);
    assert!(
        state.trim().is_empty() || state.trim().starts_with('Z'),
        "child alive: {state}"
    );
    assert_eq!(r.reports.lock().unwrap().len(), usize::from(!stopping));
}

#[tokio::test]
async fn a_command_that_closes_its_terminal_can_still_be_stopped() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "exec </dev/null >/dev/null 2>&1; sleep 60");
    r.send(serde_json::json!({"type":"reply.command.stop","runId":"r"}));
    r.finished("r").await;
    assert!(r.reports.lock().unwrap().is_empty());
}

#[tokio::test]
async fn revoke_during_final_snapshot_delivery_suppresses_result_reporting() {
    let r = Rig::new(true, Role::Owner, false);
    r.start("r", "sleep 0.1; printf final");
    let runs = r.runs.clone();
    let revoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let did_revoke = Arc::clone(&revoked);
    *r.wire.1.lock().unwrap() = Some(Arc::new(move |event| {
        if matches!(event, DaemonEvent::ShellSnapshot(_)) {
            did_revoke.store(true, Ordering::SeqCst);
            runs.revoke("owner");
        }
    }));
    r.finished("r").await;
    assert!(revoked.load(Ordering::SeqCst));
    assert!(r.reports.lock().unwrap().is_empty());
}
