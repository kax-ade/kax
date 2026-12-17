use super::*;
use kax_protocol::generated::{MachineModelsReadCmd, ProjectListCmd};
use std::collections::HashSet;

/// Initial connection and later roster refreshes must bootstrap the same data.
/// The pool sends session.list on each successful dial, but does not fetch the
/// model catalog or registered folders. Plugin reads wait for UI publication.
pub(super) async fn reconcile(pool: &Arc<MultiMachineTransport>, machines: &[MachineInfo]) {
    let online: HashSet<_> = machines
        .iter()
        .filter(|m| m.online)
        .map(|m| m.machine_id.as_str())
        .collect();
    let existing = pool.connected_machines();
    for id in &existing {
        if !online.contains(id.as_str()) {
            pool.remove_machine(id);
        }
    }
    // A failed dial never joined connected_machines. Forget its error and
    // backoff too when the registry stops reporting the machine online.
    for failure in pool.machine_dial_failures() {
        if !online.contains(failure.machine_id.as_str()) {
            pool.remove_machine(&failure.machine_id);
        }
    }
    // Keep explicit refresh for surviving connections. New dials below get
    // their own list from add_machine, so don't broadcast a duplicate to them.
    if existing.iter().any(|id| online.contains(id.as_str())) {
        pool.send(&ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
    }
    for machine in machines.iter().filter(|m| m.online) {
        let id = &machine.machine_id;
        // add_machine is idempotent. Repeat the read even for a surviving
        // link: its first request can precede the machine key grant.
        pool.add_machine(id).await;
        pool.send(&ClientCommand::MachineModelsReadCmd(MachineModelsReadCmd {
            machine_id: id.clone(),
            request_id: None,
            r#type: MachineModelsReadCmd::TYPE.to_owned(),
        }));
    }
    pool.send(&ClientCommand::ProjectListCmd(ProjectListCmd {
        r#type: ProjectListCmd::TYPE.to_owned(),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_transport::{ClientError, host::EventHandler, session_transport::BoxFuture};

    #[derive(Default)]
    struct Link(Mutex<Vec<ClientCommand>>, bool);

    impl SessionTransport for Link {
        fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
            Box::pin(async move {
                tokio::task::yield_now().await;
                if self.1 {
                    return Err(ClientError::Timeout {
                        url: "test".into(),
                        timeout_ms: 1,
                    });
                }
                Ok(())
            })
        }
        fn send(&self, command: &ClientCommand) {
            self.0.lock().unwrap().push(command.clone());
        }
        fn on_event(&self, _: EventHandler) -> Subscription {
            Subscription::noop()
        }
        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }
    }

    fn machine(id: &str, online: bool) -> MachineInfo {
        serde_json::from_value(serde_json::json!({
            "machineId":id, "name":id, "online":online, "lastSeenAt":"2026-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn draft_dispatch_rejects_a_missing_host_without_falling_back_to_another_checkout() {
        let west = Arc::new(Link::default());
        let east = Arc::new(Link::default());
        let (w, e) = (west.clone(), east.clone());
        let pool = MultiMachineTransport::new(MultiMachineTransportOptions::new(move |id| {
            if id == "west" { w.clone() } else { e.clone() }
        }));
        let draft = r#"{"machineId":"east","projectId":"shared","vendor":"codex","checkoutId":"second","orgProjectId":"org"}"#;
        reconcile(&pool, &[machine("west", true), machine("east", true)]).await;
        pool.remove_machine("east");
        assert!(dispatch_draft(&pool, draft).is_err());
        let dial = pool.add_machine("east");
        tokio::pin!(dial);
        tokio::select! {
            biased;
            _ = &mut dial => panic!("dial must yield before it becomes ready"),
            _ = std::future::ready(()) => assert!(dispatch_draft(&pool, draft).is_err()),
        }
        dial.await;
        let request = dispatch_draft(&pool, draft).unwrap();
        let spawns = |link: &Link| {
            link.0
                .lock()
                .unwrap()
                .iter()
                .filter_map(|cmd| match cmd {
                    ClientCommand::SessionSpawn(s) => Some(s.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert!(spawns(&west).is_empty());
        let sent = spawns(&east);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].request_id.as_ref(), Some(&request));
        assert_eq!(sent[0].args.extra["checkoutId"], "second");
    }

    #[tokio::test]
    async fn returning_machine_does_not_inherit_a_failed_dial() {
        let first = std::sync::atomic::AtomicBool::new(true);
        let mut options = MultiMachineTransportOptions::new(move |id| {
            let refuse = id == "east" && first.swap(false, std::sync::atomic::Ordering::Relaxed);
            Arc::new(Link(Mutex::default(), refuse))
        });
        options.now = Some(Arc::new(|| 1000));
        let pool = MultiMachineTransport::new(options);
        let roster = |online| [machine("west", true), machine("east", online)];
        reconcile(&pool, &roster(true)).await;
        assert!(pool.machine_dial_failure("east").is_some());
        reconcile(&pool, &roster(true)).await;
        assert_eq!(pool.connected_machines(), ["west"]);
        reconcile(&pool, &roster(false)).await;
        assert!(pool.machine_dial_failure("east").is_none());
        reconcile(&pool, &roster(true)).await;
        assert_eq!(pool.connected_machines(), ["east", "west"]);
    }

    #[tokio::test]
    async fn returning_machine_gets_its_own_models_and_projects() {
        let west = Arc::new(Link::default());
        let east = Arc::new(Link::default());
        let (w, e) = (west.clone(), east.clone());
        let pool = MultiMachineTransport::new(MultiMachineTransportOptions::new(move |id| {
            if id == "west" { w.clone() } else { e.clone() }
        }));
        let roster = |online| [machine("west", true), machine("east", online)];
        reconcile(&pool, &roster(true)).await;
        east.0.lock().unwrap().clear();
        reconcile(&pool, &roster(false)).await;
        assert!(east.0.lock().unwrap().is_empty());
        west.0.lock().unwrap().clear();
        reconcile(&pool, &roster(true)).await;
        for (id, link) in [("east", east), ("west", west)] {
            let commands = link.0.lock().unwrap();
            assert!(
                !commands
                    .iter()
                    .any(|c| matches!(c, ClientCommand::MachinePluginsReadCmd(_)))
            );
            assert!(
                commands
                    .iter()
                    .any(|c| matches!(c, ClientCommand::SessionList(_)))
            );
            assert!(
                commands
                    .iter()
                    .any(|c| matches!(c, ClientCommand::ProjectListCmd(_)))
            );
            let models: Vec<_> = commands
                .iter()
                .filter_map(|c| match c {
                    ClientCommand::MachineModelsReadCmd(cmd) => Some(cmd.machine_id.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(models, [id]);
        }
    }
}
