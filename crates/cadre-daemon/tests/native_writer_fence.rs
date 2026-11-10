//! Git custody follows native process evidence, including after the roster/pump has ended.
mod common;

use std::sync::Arc;

use cadre_protocol::generated::{ClientCommand, EventKind};
use common::{quiet_ctx, spawn_command, Harness, HarnessOptions};
use serde_json::json;

#[tokio::test]
async fn exclusive_custody_refuses_ordinary_spawn_and_releases_on_drop() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions::default());
    let exclusive = h.manager.exclusive_worktree(dir.path()).await.unwrap();
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert!(h.adapter.starts().is_empty());
    assert!(h.out.error_text().contains("Git custody"));
    drop(exclusive);
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_err());
    // Read whichever generated id owns the actual writer rather than depending on rejected IDs.
    for fence in h.manager.native_writer_fences() {
        h.manager.stop_checked(&fence.session_id).await.unwrap();
    }
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_ok());
}

#[tokio::test]
async fn ancestor_and_descendant_cwds_overlap_but_siblings_do_not() {
    let dir = tempfile::tempdir().unwrap();
    let child = dir.path().join("child");
    let sibling = dir.path().join("sibling");
    std::fs::create_dir(&child).unwrap();
    std::fs::create_dir(&sibling).unwrap();
    let h = Harness::build(HarnessOptions::default());
    h.spawn_in(&child, &quiet_ctx("owner", None)).await;
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_err());
    assert!(h.manager.exclusive_worktree(&sibling).await.is_ok());
    h.manager.stop_checked("s-1").await.unwrap();
    let exclusive = h.manager.exclusive_worktree(&child).await.unwrap();
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert_eq!(h.adapter.starts().len(), 1);
    drop(exclusive);
}

#[cfg(unix)]
#[tokio::test]
async fn symlink_alias_and_symlink_parent_resolution_share_custody() {
    let dir = tempfile::tempdir().unwrap();
    let actual = dir.path().join("actual");
    let nested = actual.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let alias = dir.path().join("alias");
    std::os::unix::fs::symlink(&nested, &alias).unwrap();
    let h = Harness::build(HarnessOptions::default());
    // Resolving `..` before resolving the symlink would fence the wrong directory.
    h.spawn_in(&alias.join(".."), &quiet_ctx("owner", None))
        .await;
    assert!(h.manager.exclusive_worktree(&actual).await.is_err());
    h.manager.stop_checked("s-1").await.unwrap();
    let exclusive = h.manager.exclusive_worktree(&actual).await.unwrap();
    h.spawn_in(&alias, &quiet_ctx("owner", None)).await;
    assert_eq!(h.adapter.starts().len(), 1);
    drop(exclusive);
}

#[tokio::test]
async fn event_pump_error_and_failed_stop_leave_an_inspectable_fence() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions {
        stop_error: Some("kill refused".into()),
        ..HarnessOptions::default()
    });
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    h.adapter
        .last_session()
        .unwrap()
        .queue()
        .push_error("reader ended");
    h.settle().await;
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_err());
    assert!(h
        .manager
        .stop_checked("s-1")
        .await
        .unwrap_err()
        .contains("kill refused"));
    assert_eq!(h.manager.native_writer_fences().len(), 1);
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_err());
    // A later actual fake exit is independent of its failed event pump.
    h.adapter.last_session().unwrap().queue().close();
    h.settle().await;
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_ok());
}

#[tokio::test]
async fn natural_exit_releases_without_an_explicit_stop() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions {
        keep_open: false,
        ..HarnessOptions::default()
    });
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert!(h.manager.native_writer_fences().is_empty());
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_ok());
}

#[tokio::test]
async fn new_destination_is_reserved_before_directory_creation() {
    let dir = tempfile::tempdir().unwrap();
    let destination = dir.path().join("future").join("worktree");
    let h = Harness::build(HarnessOptions::default());
    let exclusive = h.manager.exclusive_worktree(&destination).await.unwrap();
    std::fs::create_dir_all(&destination).unwrap();
    h.spawn_in(&destination, &quiet_ctx("owner", None)).await;
    assert!(h.adapter.starts().is_empty());
    drop(exclusive);
    h.spawn_in(&destination, &quiet_ctx("owner", None)).await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(h
        .manager
        .exclusive_worktree(&dir.path().join("missing/../another"))
        .await
        .is_err());
}

#[tokio::test]
async fn launch_error_without_a_process_receipt_retains_uncertainty() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions::default());
    h.adapter
        .set_start_error(Some("handshake failed after possible launch"));
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    let fence = h.manager.native_writer_fences().pop().unwrap();
    assert!(fence.status.contains("launch outcome uncertain"));
    let error = h.manager.exclusive_worktree(dir.path()).await.unwrap_err();
    assert!(error.contains(&format!("fence {} session", fence.id)));
    assert!(h.manager.retry_native_writer_exit(fence.id).await.is_err());
    assert!(
        h.manager.stop_checked(&fence.session_id).await.is_err(),
        "missing roster is not native exit evidence"
    );
}

#[tokio::test]
async fn rebind_never_relaunches_after_an_uncertain_stop() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions {
        stop_error: Some("kill refused".into()),
        vendor_session_id: Some("native-1".into()),
        ..HarnessOptions::default()
    });
    h.spawn_in(dir.path(), &quiet_ctx("owner", Some(("u", "Owner"))))
        .await;
    let command: ClientCommand = serde_json::from_value(json!({
        "type": "session.rebind", "sessionId": "s-1", "to": { "restart": true },
        "acceptTier": "T1", "interrupt": true
    }))
    .unwrap();
    h.manager
        .handle(command, &quiet_ctx("owner", Some(("u", "Owner"))))
        .await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert_eq!(
        h.manager.native_writer_fences().len(),
        1,
        "only the original writer holds custody"
    );
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_err());
}

#[tokio::test]
async fn awakening_while_exclusive_is_held_never_calls_the_adapter() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions {
        keep_open: false,
        ..HarnessOptions::default()
    });
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    let exclusive = h.manager.exclusive_worktree(dir.path()).await.unwrap();
    let command: ClientCommand = serde_json::from_value(json!({
        "type": "session.input", "sessionId": "s-1", "userId": "anon-owner",
        "text": "wake", "clientMsgId": "wake-1"
    }))
    .unwrap();
    h.manager.handle(command, &quiet_ctx("owner", None)).await;
    h.settle().await;
    assert_eq!(h.adapter.starts().len(), 1);
    assert!(h.out.session_events(EventKind::Error).iter().any(|event| {
        event
            .event
            .data
            .as_ref()
            .is_some_and(|data| data.to_string().contains("Git custody"))
    }));
    drop(exclusive);
}

#[tokio::test]
async fn unique_coordinator_admission_is_atomic_against_ordinary_writers() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions::default());
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    let mut command = match spawn_command() {
        ClientCommand::SessionSpawn(command) => command,
        _ => unreachable!(),
    };
    command.cwd = Some(dir.path().to_string_lossy().into_owned());
    assert!(h
        .manager
        .spawn_correlated_reserved_unique(
            command.clone(),
            &quiet_ctx("owner", None),
            uuid::Uuid::new_v4().to_string()
        )
        .await
        .is_none());
    assert_eq!(h.adapter.starts().len(), 1);
    h.manager.stop_checked("s-1").await.unwrap();
    let unique = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        h.manager
            .spawn_correlated_reserved_unique(command, &quiet_ctx("owner", None), unique.clone())
            .await,
        Some(unique.clone())
    );
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert_eq!(
        h.adapter.starts().len(),
        2,
        "ordinary writer cannot enter an admitted coordinator cwd"
    );
    h.manager.stop_checked(&unique).await.unwrap();
    h.spawn_in(dir.path(), &quiet_ctx("owner", None)).await;
    assert_eq!(h.adapter.starts().len(), 3);
}

#[tokio::test]
async fn unique_rebind_preserves_exclusion_through_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::build(HarnessOptions {
        vendor_session_id: Some("native-1".into()),
        ..HarnessOptions::default()
    });
    let mut command = match spawn_command() {
        ClientCommand::SessionSpawn(command) => command,
        _ => unreachable!(),
    };
    command.cwd = Some(dir.path().to_string_lossy().into_owned());
    let session = uuid::Uuid::new_v4().to_string();
    let owner = quiet_ctx("owner", Some(("u", "Owner")));
    assert_eq!(
        h.manager
            .spawn_correlated_reserved_unique(command, &owner, session.clone())
            .await,
        Some(session.clone())
    );
    let rebind: ClientCommand = serde_json::from_value(json!({
        "type": "session.rebind", "sessionId": session, "to": { "restart": true },
        "acceptTier": "T1", "interrupt": true
    }))
    .unwrap();
    h.manager.handle(rebind, &owner).await;
    assert_eq!(
        h.adapter.starts().len(),
        2,
        "unique writer can replace itself"
    );
    h.spawn_in(dir.path(), &owner).await;
    assert_eq!(
        h.adapter.starts().len(),
        2,
        "replacement inherits unique admission"
    );
    h.manager.stop_checked(&session).await.unwrap();
    assert!(h.manager.exclusive_worktree(dir.path()).await.is_ok());
}

// A child-backed adapter whose stop request and observed wait receipt can be separated.
#[cfg(unix)]
mod child {
    use super::*;
    use async_trait::async_trait;
    use cadre_daemon::adapter::{
        AgentError, AgentSession, ApprovalDecider, ApprovalScope, Decision, StartedAgent,
    };
    use cadre_daemon::testing::{seq_ids, EventQueue};
    use cadre_daemon::{
        AdapterCapabilities, AdapterRegistry, AgentAdapter, Deps, SessionManager, SpawnOptions,
    };
    use cadre_protocol::generated::Vendor;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    };
    use std::time::Duration;
    use tokio::sync::{watch, Notify};

    struct ChildSession {
        queue: EventQueue,
        kill: watch::Sender<bool>,
        exit: watch::Receiver<Option<Result<(), String>>>,
        unknown: AtomicBool,
        stop_error_after_exit: AtomicBool,
    }

    #[async_trait]
    impl AgentSession for ChildSession {
        async fn send(&self, _: &str) -> Result<(), AgentError> {
            Ok(())
        }
        async fn respond_permission(
            &self,
            _: &str,
            _: Decision,
            _: ApprovalScope,
            _: Option<ApprovalDecider>,
        ) -> Result<(), AgentError> {
            Ok(())
        }
        async fn stop(&self) -> Result<(), AgentError> {
            self.kill.send_replace(true);
            self.queue.close();
            if self.stop_error_after_exit.swap(false, Ordering::SeqCst) {
                self.wait_for_exit().await?;
                return Err(AgentError::new("kill reported error after actual exit"));
            }
            Ok(())
        }
        fn vendor_session_id(&self) -> Option<String> {
            Some("native-child-1".into())
        }
        async fn wait_for_exit(&self) -> Result<(), AgentError> {
            if self.unknown.load(Ordering::SeqCst) {
                return Err(AgentError::new("reaper outcome unavailable"));
            }
            let mut exit = self.exit.clone();
            loop {
                if let Some(result) = exit.borrow().clone() {
                    return result.map_err(AgentError::new);
                }
                exit.changed()
                    .await
                    .map_err(|_| AgentError::new("reaper lost"))?;
            }
        }
    }

    struct ChildAdapter {
        session: Mutex<Option<Arc<ChildSession>>>,
        permit_exit: Arc<Notify>,
        return_start: Arc<Notify>,
        stall_start: bool,
        unknown: bool,
    }

    #[async_trait]
    impl AgentAdapter for ChildAdapter {
        fn id(&self) -> &str {
            "fake"
        }
        fn vendor(&self) -> Vendor {
            Vendor::Claude
        }
        fn capabilities(&self) -> AdapterCapabilities {
            AdapterCapabilities::default()
        }
        async fn start(&self, _: SpawnOptions) -> Result<StartedAgent, AgentError> {
            let mut child = cadre_process::tokio_command("sh")
                .args(["-c", "exec sleep 30"])
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let (kill, mut killed) = watch::channel(false);
            let (status, exit) = watch::channel(None);
            let queue = EventQueue::new();
            let session = Arc::new(ChildSession {
                queue: queue.clone(),
                kill,
                exit,
                unknown: AtomicBool::new(self.unknown),
                stop_error_after_exit: AtomicBool::new(false),
            });
            *self.session.lock().unwrap() = Some(Arc::clone(&session));
            let permit = Arc::clone(&self.permit_exit);
            tokio::spawn(async move {
                let _ = killed.changed().await;
                permit.notified().await;
                let _ = child.start_kill();
                status.send_replace(Some(
                    child.wait().await.map(|_| ()).map_err(|e| e.to_string()),
                ));
            });
            if self.stall_start {
                self.return_start.notified().await;
            }
            Ok(StartedAgent {
                session,
                events: queue.take_stream(),
            })
        }
    }

    fn setup(stall_start: bool, unknown: bool) -> (SessionManager, Arc<ChildAdapter>) {
        let adapter = Arc::new(ChildAdapter {
            session: Mutex::new(None),
            permit_exit: Arc::new(Notify::new()),
            return_start: Arc::new(Notify::new()),
            stall_start,
            unknown,
        });
        let mut registry = AdapterRegistry::new();
        registry.register(adapter.clone());
        let mut deps = Deps::new(Arc::new(registry));
        deps.new_id = seq_ids(&["child-1"]);
        (SessionManager::new(deps), adapter)
    }

    async fn spawn(manager: &SessionManager, path: &std::path::Path) {
        let mut command = spawn_command();
        if let ClientCommand::SessionSpawn(spawn) = &mut command {
            spawn.cwd = Some(path.to_string_lossy().into_owned());
        }
        manager.handle(command, &quiet_ctx("owner", None)).await;
    }

    #[tokio::test]
    async fn accepted_kill_and_event_eof_do_not_release_a_live_child() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, adapter) = setup(false, false);
        spawn(&manager, dir.path()).await;
        let stopper = {
            let manager = manager.clone();
            tokio::spawn(async move { manager.stop_checked("child-1").await })
        };
        for _ in 0..40 {
            tokio::task::yield_now().await;
        }
        assert!(
            !stopper.is_finished(),
            "accepted stop must wait for the real child reaper"
        );
        assert!(manager.exclusive_worktree(dir.path()).await.is_err());
        assert_eq!(manager.native_writer_fences().len(), 1);
        adapter.permit_exit.notify_one();
        tokio::time::timeout(Duration::from_secs(5), stopper)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(manager.exclusive_worktree(dir.path()).await.is_ok());
    }

    #[tokio::test]
    async fn unknown_exit_is_inspectable_and_only_a_real_receipt_recovers_it() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, adapter) = setup(false, true);
        spawn(&manager, dir.path()).await;
        assert!(manager
            .stop_checked("child-1")
            .await
            .unwrap_err()
            .contains("uncertain"));
        assert!(manager.exclusive_worktree(dir.path()).await.is_err());
        let fence = manager.native_writer_fences().pop().unwrap();
        assert!(fence.status.contains("uncertain"));
        assert!(manager.retry_native_writer_exit(fence.id).await.is_err());
        adapter
            .session
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .unknown
            .store(false, Ordering::SeqCst);
        adapter.permit_exit.notify_one();
        tokio::time::timeout(
            Duration::from_secs(5),
            manager.retry_native_writer_exit(fence.id),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(manager.exclusive_worktree(dir.path()).await.is_ok());
        // A confirmed recovery must not leave the checked-stop path permanently uncertain.
        manager.stop_checked("child-1").await.unwrap();
    }

    #[tokio::test]
    async fn rebind_stop_error_after_actual_exit_does_not_leave_permanent_uncertainty() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, adapter) = setup(false, false);
        spawn(&manager, dir.path()).await;
        adapter
            .session
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .stop_error_after_exit
            .store(true, Ordering::SeqCst);
        adapter.permit_exit.notify_one();
        let rebind: ClientCommand = serde_json::from_value(json!({
            "type": "session.rebind", "sessionId": "child-1", "to": { "restart": true },
            "acceptTier": "T1", "interrupt": true
        }))
        .unwrap();
        manager.handle(rebind, &quiet_ctx("owner", None)).await;
        for _ in 0..30 {
            tokio::task::yield_now().await;
        }
        assert!(manager.native_writer_fences().is_empty());
        manager.stop_checked("child-1").await.unwrap();
        assert!(manager.exclusive_worktree(dir.path()).await.is_ok());
    }

    #[tokio::test]
    async fn cancelled_start_never_drops_custody_of_an_unreturned_child() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, adapter) = setup(true, false);
        let starter = {
            let manager = manager.clone();
            let path = dir.path().to_owned();
            tokio::spawn(async move { spawn(&manager, &path).await })
        };
        for _ in 0..100 {
            if adapter.session.lock().unwrap().is_some() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(adapter.session.lock().unwrap().is_some());
        starter.abort();
        let _ = starter.await;
        assert!(manager.exclusive_worktree(dir.path()).await.is_err());
        let fence = manager.native_writer_fences().pop().unwrap();
        assert!(manager
            .retry_native_writer_exit(fence.id)
            .await
            .unwrap_err()
            .contains("did not return"));
        // Cleanup does not forge a receipt for the abandoned launch.
        adapter
            .session
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .kill
            .send_replace(true);
        adapter.permit_exit.notify_one();
        assert!(manager.exclusive_worktree(dir.path()).await.is_err());
    }
}
