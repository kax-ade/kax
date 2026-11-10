//! Private, correlated machine-owner controls for native coding-provider accounts.
use std::path::Path;

use cadre_daemon::SessionManager;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, MachineProviderAccountsResult, ProviderAccount,
    ProviderAccountSelection, SessionState, Vendor,
};

use crate::provider_accounts::ProviderAccounts;

pub(crate) fn address(command: &ClientCommand) -> Option<(&str, &str)> {
    match command {
        ClientCommand::MachineProviderAccountsReadCmd(c) => Some((&c.machine_id, &c.request_id)),
        ClientCommand::MachineProviderAccountsCreateCmd(c) => Some((&c.machine_id, &c.request_id)),
        ClientCommand::MachineProviderAccountsSelectCmd(c) => Some((&c.machine_id, &c.request_id)),
        ClientCommand::MachineProviderAccountsRetireCmd(c) => Some((&c.machine_id, &c.request_id)),
        ClientCommand::MachineProviderAccountsQuotaCmd(c) => Some((&c.machine_id, &c.request_id)),
        _ => None,
    }
}

/// Both metadata reads and mutations require owner authority; never attach this result to a
/// public provider snapshot or broadcast it to other connections.
pub async fn answer(
    state_dir: &Path,
    manager: &SessionManager,
    owner: bool,
    now: &(dyn Fn() -> String + Send + Sync),
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    let (machine_id, request_id) = address(command)?;
    let refusal =
        |message: &str| crate::providers::probe_refusal(message, Some(request_id.into()), now);
    if !owner {
        let mut event =
            refusal("only this machine's owner may read or manage coding-provider accounts");
        if let DaemonEvent::SessionEvent(event) = &mut event {
            if let Some(serde_json::Value::Object(data)) = &mut event.event.data {
                data.insert("denied".into(), "native-account-owner-required".into());
            }
        }
        return Some(event);
    }
    let store = ProviderAccounts::new(state_dir);
    if let ClientCommand::MachineProviderAccountsQuotaCmd(c) = command {
        if let Err(message) = refresh_quota(&store, manager, c.vendor, &c.account_id).await {
            return Some(refusal(&message));
        }
    }
    let (machine_id, request_id, command) = (
        machine_id.to_owned(),
        request_id.to_owned(),
        command.clone(),
    );
    let result = store
        .blocking(move |store| {
            match &command {
                ClientCommand::MachineProviderAccountsCreateCmd(c) => {
                    store.create(c.vendor, &c.name)?;
                }
                ClientCommand::MachineProviderAccountsSelectCmd(c) => {
                    store.select(c.vendor, c.account_id.as_deref())?
                }
                ClientCommand::MachineProviderAccountsRetireCmd(c) => {
                    store.retire(c.vendor, &c.account_id)?
                }
                _ => {}
            }
            snapshot(&store, &machine_id, &request_id)
        })
        .await;
    Some(match result {
        Ok(result) => DaemonEvent::MachineProviderAccountsResult(result),
        Err(error) => refusal(&error.to_string()),
    })
}

async fn refresh_quota(
    store: &ProviderAccounts,
    manager: &SessionManager,
    vendor: Vendor,
    account_id: &str,
) -> Result<(), String> {
    let mut sessions = manager.list_sessions();
    sessions.sort();
    sessions.retain(|id| manager.state_of(id) == SessionState::Alive);
    let account_id = account_id.to_owned();
    let matching = store
        .blocking(move |store| {
            // Validate the requested account without opening vendor credentials.
            store.quota(vendor, &account_id)?;
            let mut matching = Vec::new();
            for id in sessions {
                if store.pinned_account(vendor, &id)?.as_deref() == Some(account_id.as_str()) {
                    matching.push(id);
                }
            }
            Ok(matching)
        })
        .await
        .map_err(|error| error.to_string())?;
    for id in matching {
        if manager.state_of(&id) == SessionState::Alive {
            // The bridge caches this result against its immutable launch account. The manager
            // verifies that the same session handle remains current before acknowledging refresh.
            manager.read_provider_quota(&id).await?;
            return Ok(());
        }
    }
    Err("quota is unavailable until this account has a running CADRE session; refreshing never starts a chat".into())
}

fn snapshot(
    store: &ProviderAccounts,
    machine_id: &str,
    request_id: &str,
) -> std::io::Result<MachineProviderAccountsResult> {
    let index = store.list()?;
    let accounts = index
        .accounts
        .into_iter()
        .map(|account| {
            Ok(ProviderAccount {
                last_quota: store.quota(account.vendor, &account.id)?,
                id: account.id,
                vendor: account.vendor,
                name: account.name,
                retired: account.retired,
                sealed: account.sealed,
                login_pending: account.login_pending,
            })
        })
        .collect::<std::io::Result<Vec<_>>>()?;
    Ok(MachineProviderAccountsResult {
        r#type: MachineProviderAccountsResult::TYPE.into(),
        machine_id: machine_id.into(),
        request_id: request_id.into(),
        revision: index.revision,
        accounts,
        selected: [Vendor::Claude, Vendor::Codex]
            .into_iter()
            .map(|vendor| ProviderAccountSelection {
                vendor,
                account_id: index
                    .selected
                    .get(cadre_protocol::binding::vendor_wire_name(vendor))
                    .cloned(),
            })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::Role;
    use std::sync::{Arc, Mutex};

    fn manager() -> SessionManager {
        SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            cadre_daemon::AdapterRegistry::new(),
        )))
    }
    fn command(kind: &str, extra: serde_json::Value) -> ClientCommand {
        let mut value = serde_json::json!({ "type": format!("machine.providerAccounts.{kind}"), "machineId": "m-1", "requestId": "r-1" });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }
    fn now() -> String {
        "2026-11-06T00:00:00Z".into()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn account_controls_contended_store_does_not_block_runtime_progress() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        ProviderAccounts::new(&state)
            .create(Vendor::Codex, "Work")
            .unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(state.join("provider-accounts/.lock"))
            .unwrap();
        lock.lock().unwrap();
        let released = Arc::new(AtomicBool::new(false));
        let observed = released.clone();
        let (release, waiting) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _ = waiting.recv_timeout(std::time::Duration::from_secs(2));
            drop(lock);
            observed.store(true, Ordering::SeqCst);
        });
        let read = tokio::spawn(async move {
            answer(
                &state,
                &manager(),
                true,
                &now,
                &command("read", serde_json::json!({})),
            )
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let progressed_while_locked = !released.load(Ordering::SeqCst);
        let _ = release.send(());
        assert!(read.await.unwrap().is_some());
        holder.join().unwrap();
        assert!(
            progressed_while_locked,
            "the metadata lock blocked the runtime worker"
        );
    }

    #[test]
    fn interrupted_accounts_remain_visible_for_retirement_and_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let store = ProviderAccounts::new(dir.path().join("state"));
        let account = store.create(Vendor::Claude, "Interrupted").unwrap();
        let interrupted = std::panic::catch_unwind(|| {
            let _ = store.login::<()>(Vendor::Claude, &account.id, |_| {
                panic!("synthetic interrupted login")
            });
        });
        assert!(interrupted.is_err());
        let result = snapshot(&store, "m-1", "r-1").unwrap();
        assert!(result.accounts[0].login_pending);
        assert!(result.accounts[0].last_quota.is_none());
        store.retire(Vendor::Claude, &account.id).unwrap();
        let result = snapshot(&store, "m-1", "r-2").unwrap();
        assert!(result.accounts[0].retired);
        assert!(result.accounts[0].login_pending);
    }

    #[tokio::test]
    async fn refusal_precedes_disk_access_and_quota_refresh_never_starts_an_agent() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("state");
        let manager = manager();
        let refused = answer(
            &dir,
            &manager,
            false,
            &now,
            &command("read", serde_json::json!({})),
        )
        .await
        .unwrap();
        assert!(matches!(refused, DaemonEvent::SessionEvent(_)));
        assert!(
            !dir.exists(),
            "private reads require ownership before touching the store"
        );
        let created = answer(
            &dir,
            &manager,
            true,
            &now,
            &command(
                "create",
                serde_json::json!({ "vendor": "codex", "name": "Work" }),
            ),
        )
        .await
        .unwrap();
        let DaemonEvent::MachineProviderAccountsResult(result) = created else {
            panic!("private result missing")
        };
        assert_eq!(result.machine_id, "m-1");
        assert_eq!(result.request_id, "r-1");
        assert_eq!(result.accounts.len(), 1);
        let unavailable = answer(
            &dir,
            &manager,
            true,
            &now,
            &command(
                "quota",
                serde_json::json!({ "vendor": "codex", "accountId": result.accounts[0].id }),
            ),
        )
        .await
        .unwrap();
        let serialized = serde_json::to_string(&unavailable).unwrap();
        assert!(serialized.contains("never starts a chat"), "{serialized}");
        assert!(manager.list_sessions().is_empty());
    }

    #[tokio::test]
    async fn quota_refresh_contacts_only_the_live_session_with_the_requested_immutable_pin() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct NativeQuota {
            queue: cadre_daemon::testing::EventQueue,
            calls: Arc<AtomicUsize>,
        }
        #[async_trait::async_trait]
        impl cadre_daemon::AgentSession for NativeQuota {
            async fn send(&self, _: &str) -> Result<(), cadre_daemon::AgentError> {
                panic!("quota must not send a prompt")
            }
            async fn respond_permission(
                &self,
                _: &str,
                _: cadre_daemon::Decision,
                _: cadre_daemon::ApprovalScope,
                _: Option<cadre_daemon::adapter::ApprovalDecider>,
            ) -> Result<(), cadre_daemon::AgentError> {
                unreachable!()
            }
            async fn stop(&self) -> Result<(), cadre_daemon::AgentError> {
                self.queue.close();
                Ok(())
            }
            fn can_read_quota(&self) -> bool {
                true
            }
            async fn read_quota(
                &self,
            ) -> Result<cadre_protocol::generated::ProviderQuota, cadre_daemon::AgentError>
            {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(serde_json::from_value(serde_json::json!({ "measuredAt": "2026-11-06T00:00:00Z", "available": true, "windows": [] })).unwrap())
            }
        }
        struct NativeAdapter {
            vendor: Vendor,
            sessions: Mutex<std::collections::VecDeque<Arc<NativeQuota>>>,
        }
        #[async_trait::async_trait]
        impl cadre_daemon::AgentAdapter for NativeAdapter {
            fn id(&self) -> &str {
                if self.vendor == Vendor::Claude {
                    "claude"
                } else {
                    "codex-app-server"
                }
            }
            fn vendor(&self) -> Vendor {
                self.vendor
            }
            fn capabilities(&self) -> cadre_daemon::AdapterCapabilities {
                cadre_daemon::AdapterCapabilities {
                    interactive_approvals: false,
                    mode: None,
                }
            }
            async fn start(
                &self,
                _: cadre_daemon::SpawnOptions,
            ) -> Result<cadre_daemon::StartedAgent, cadre_daemon::AgentError> {
                let agent = self
                    .sessions
                    .lock()
                    .unwrap()
                    .pop_front()
                    .expect("no quota refresh may start another agent");
                let events = agent.queue.take_stream();
                Ok(cadre_daemon::StartedAgent {
                    session: agent,
                    events,
                })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let store = ProviderAccounts::new(dir.path().join("state"));
        let a = store.create(Vendor::Codex, "A").unwrap();
        let b = store.create(Vendor::Codex, "B").unwrap();
        let c = store.create(Vendor::Claude, "C").unwrap();
        let calls_a = Arc::new(AtomicUsize::new(0));
        let calls_b = Arc::new(AtomicUsize::new(0));
        let calls_c = Arc::new(AtomicUsize::new(0));
        let native = |calls| {
            Arc::new(NativeQuota {
                queue: cadre_daemon::testing::EventQueue::new(),
                calls,
            })
        };
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(Arc::new(NativeAdapter {
            vendor: Vendor::Codex,
            sessions: Mutex::new(std::collections::VecDeque::from([
                native(calls_b.clone()),
                native(calls_a.clone()),
            ])),
        }));
        registry.register(Arc::new(NativeAdapter {
            vendor: Vendor::Claude,
            sessions: Mutex::new(std::collections::VecDeque::from([native(calls_c.clone())])),
        }));
        let mut deps = cadre_daemon::Deps::new(Arc::new(registry));
        deps.vendor_home = dir.path().to_path_buf();
        deps.new_id = cadre_daemon::testing::seq_ids(&["other-b", "other-vendor", "matching-a"]);
        let manager = SessionManager::new(deps);
        async fn spawn(manager: &SessionManager, vendor: Vendor, dir: &Path) {
            let command = serde_json::from_value(serde_json::json!({ "type": "session.spawn", "machineId": "m-1", "vendor": vendor, "cwd": dir, "args": {} })).unwrap();
            manager
                .handle(command, &cadre_daemon::ReplyContext::direct())
                .await;
        }
        store.select(Vendor::Codex, Some(&b.id)).unwrap();
        store
            .prepare(Vendor::Codex, "other-b", None, dir.path(), true, true)
            .unwrap();
        spawn(&manager, Vendor::Codex, dir.path()).await;
        store.select(Vendor::Claude, Some(&c.id)).unwrap();
        store
            .prepare(Vendor::Claude, "other-vendor", None, dir.path(), true, true)
            .unwrap();
        spawn(&manager, Vendor::Claude, dir.path()).await;
        assert_eq!(manager.state_of("other-b"), SessionState::Alive);
        assert_eq!(manager.state_of("other-vendor"), SessionState::Alive);
        assert!(refresh_quota(&store, &manager, Vendor::Codex, &a.id)
            .await
            .is_err());
        assert_eq!(calls_b.load(Ordering::SeqCst), 0);
        assert_eq!(calls_c.load(Ordering::SeqCst), 0);
        store.select(Vendor::Codex, Some(&a.id)).unwrap();
        store
            .prepare(Vendor::Codex, "matching-a", None, dir.path(), true, true)
            .unwrap();
        spawn(&manager, Vendor::Codex, dir.path()).await;
        assert_eq!(manager.state_of("matching-a"), SessionState::Alive);
        store.select(Vendor::Codex, Some(&b.id)).unwrap();
        refresh_quota(&store, &manager, Vendor::Codex, &a.id)
            .await
            .unwrap();
        assert_eq!(calls_a.load(Ordering::SeqCst), 1);
        assert_eq!(calls_b.load(Ordering::SeqCst), 0);
        assert_eq!(calls_c.load(Ordering::SeqCst), 0);
        assert_eq!(manager.list_sessions().len(), 3);
        manager.stop_all().await;
    }

    struct EmptyHost;
    impl cadre_forwarder::ForwarderHost for EmptyHost {
        fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
            vec![]
        }
        fn handle<'a>(
            &'a self,
            _: ClientCommand,
            _: &'a cadre_forwarder::Caller,
        ) -> futures::future::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
        fn subscribe_events(
            &self,
            _: cadre_transport::EventHandler,
        ) -> cadre_transport::Subscription {
            cadre_transport::Subscription::noop()
        }
    }
    #[tokio::test]
    async fn relay_accounts_reply_only_to_verified_machine_owner_and_never_broadcast() {
        use cadre_forwarder::ForwarderHost;
        let temp = tempfile::tempdir().unwrap();
        let manager = manager();
        manager.set_machine_owner("owner");
        manager.set_default_role("collab", Role::Collaborator);
        manager.set_default_role("observer", Role::Observer);
        let broadcasts = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&broadcasts);
        let _broadcast_subscription =
            manager.on_event(move |event| sink.lock().unwrap().push(event));
        let host = crate::models::RelayModelsHost::new(
            Arc::new(EmptyHost),
            Arc::new(crate::models::ModelsStore::new(temp.path().join("state"))),
            Arc::new(|| cadre_daemon::registry::AdapterAdvertisement {
                capabilities: vec![],
                adapters: vec![],
                unavailable: vec![],
                models: vec![],
                harvest: vec![],
            }),
            crate::projects::machine_role_resolver(&manager),
            Arc::new(now),
        )
        .with_provider_accounts(manager);
        for user in ["collab", "observer", "stranger", "owner"] {
            let replies = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&replies);
            let caller = cadre_forwarder::Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: format!("relay:m-1:{user}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: user.into(),
                        name: user.into(),
                        avatar: None,
                    }),
                    binding_id: None,
                    local: false,
                    reply: Arc::new(move |event| sink.lock().unwrap().push(event)),
                },
                Arc::new(|_, _| {}),
            );
            host.handle(command("read", serde_json::json!({})), &caller)
                .await;
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while replies.lock().unwrap().is_empty() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(replies.lock().unwrap().len(), 1);
            assert_eq!(
                matches!(
                    &replies.lock().unwrap()[0],
                    DaemonEvent::MachineProviderAccountsResult(_)
                ),
                user == "owner"
            );
            if user != "owner" {
                let event = serde_json::to_value(&replies.lock().unwrap()[0]).unwrap();
                assert_eq!(
                    event["event"]["data"]["denied"],
                    "native-account-owner-required"
                );
            }
            assert!(
                broadcasts.lock().unwrap().is_empty(),
                "private snapshots must never be broadcast"
            );
        }
    }
}
