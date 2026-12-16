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
    struct Link(Mutex<Vec<ClientCommand>>);

    impl SessionTransport for Link {
        fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
            Box::pin(async { Ok(()) })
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
