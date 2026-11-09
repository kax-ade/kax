use super::*;
use crate::{asset_studio::SessionWorkspaces, plugins::ServicePlugin};
use cadre_fs::{CallerIdentity, FsAuthorizer, FsRequester, FsRootGrant, FsRootKind};
use cadre_protocol::generated::DaemonEvent;

mod builds;

#[derive(Default)]
pub(super) struct Pause {
    entered: tokio::sync::Notify,
    proceed: tokio::sync::Notify,
}

pub(super) async fn pause(slot: &Mutex<Option<Arc<Pause>>>) {
    let barrier = slot.lock().unwrap().take();
    if let Some(barrier) = barrier {
        barrier.entered.notify_one();
        barrier.proceed.notified().await;
    }
}

struct Sessions(String);
impl SessionWorkspaces for Sessions {
    fn cwd_of(&self, _: &str) -> Option<String> {
        Some(self.0.clone())
    }
}
struct Caller {
    connection: String,
    identity: CallerIdentity,
    replies: Mutex<Vec<DaemonEvent>>,
}
impl Caller {
    fn owner(connection: &str) -> Self {
        Self {
            connection: connection.into(),
            identity: CallerIdentity {
                user_id: "ordinary-owner".into(),
                name: "Fixture".into(),
            },
            replies: Mutex::new(vec![]),
        }
    }
    fn native() -> Self {
        Self {
            identity: CallerIdentity {
                user_id: NATIVE_ID.into(),
                name: "Native fixture".into(),
            },
            ..Self::owner("native")
        }
    }
}
impl ReplyContext for Caller {
    fn connection_id(&self) -> &str {
        &self.connection
    }
    fn identity(&self) -> Option<&CallerIdentity> {
        Some(&self.identity)
    }
    fn reply(&self, event: DaemonEvent) {
        self.replies.lock().unwrap().push(event);
    }
}
struct Fixture {
    temp: tempfile::TempDir,
    root: std::path::PathBuf,
    role: Arc<Mutex<Option<Role>>>,
    router: Router,
    manager: cadre_daemon::SessionManager,
    owner: Caller,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir_in(std::env::temp_dir().canonicalize().unwrap()).unwrap();
        let root = temp.path().join("workspace");
        std::fs::create_dir_all(root.join("dist")).unwrap();
        std::fs::write(root.join("dist/index.html"), "<p>original game</p>").unwrap();
        let role = Arc::new(Mutex::new(Some(Role::Owner)));
        let fs = FsAuthorizer::new(
            {
                let root = root.clone();
                Arc::new(move || {
                    vec![FsRootGrant::new(
                        "project",
                        FsRootKind::Project,
                        root.to_string_lossy(),
                    )]
                })
            },
            {
                let role = role.clone();
                Arc::new(move |requester: &FsRequester| {
                    if requester.connection_id == "untrusted-native" {
                        Some(Role::Collaborator)
                    } else {
                        *role.lock().unwrap()
                    }
                })
            },
        );
        let adapter =
            cadre_daemon::testing::FakeAdapter::new(cadre_daemon::testing::FakeAdapterOptions {
                id: "fake".into(),
                keep_open: true,
                ..Default::default()
            });
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(adapter);
        let manager =
            cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(Arc::new(registry)));
        let router = Router::new(StudioAuthorizer::new(
            Arc::new(Sessions(root.to_string_lossy().into_owned())),
            Arc::new(fs),
        ))
        .with_writer_manager(manager.clone());
        router.set_enabled(true);
        Self {
            temp,
            root,
            role,
            router,
            manager,
            owner: Caller::owner("owner"),
        }
    }
    fn command(&self, method: &str, params: Value) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.into(),
            plugin_id: PLUGIN_ID.into(),
            contribution_id: "cadre.game-preview.editor".into(),
            instance_id: Some("pane".into()),
            context: PluginContextRef {
                machine_id: "machine".into(),
                session_id: Some("session".into()),
                workspace_path: None,
            },
            method: method.into(),
            params: Some(params),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
        }
    }
    async fn call(&self, caller: &Caller, method: &str, params: Value) -> StudioResult<Value> {
        let mut call = self.command(method, params);
        if caller.identity.user_id == NATIVE_ID {
            call.contribution_id = "cadre.game-preview.service".into();
        }
        let admission = Admission::new(self.router.0.clone(), caller.connection_id());
        self.router
            .answer(&call, caller, self.router.generation(), &admission)
            .await
    }
    async fn start(&self) -> Value {
        self.call(
            &self.owner,
            "run.start",
            json!({"directory":"dist","entry":"index.html"}),
        )
        .await
        .unwrap()
    }
    fn run(&self, result: &Value) -> Arc<Run> {
        self.router.0.runs.lock().unwrap()[result["run"]["id"].as_str().unwrap()].clone()
    }
}

fn source_snapshot(root: &std::path::Path, value: bool) -> Value {
    std::fs::create_dir_all(root.join("data")).unwrap();
    let bytes = br#"{"motion":{"values":{"grid":true}}}"#;
    std::fs::write(root.join("data/values.json"), bytes).unwrap();
    json!({"schemaRevision":"schema-1","lastSequence":0,"sourceValues":{"path":"data/values.json","version":values_file::hash(bytes)},"values":[{"kind":"boolean","id":"motion.grid","label":"Grid","value":value}]})
}

#[tokio::test]
async fn source_requires_native_attachment_and_explicit_preview_then_marks_capture_stale() {
    let fixture = Fixture::new();
    let snapshot = source_snapshot(&fixture.root, false);
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let native = Caller::native();
    let params = json!({"runId":run.id,"snapshot":snapshot});
    assert!(fixture
        .call(&fixture.owner, "values.prepare", params.clone())
        .await
        .is_err());
    assert!(fixture
        .call(&native, "values.prepare", params.clone())
        .await
        .is_err());
    fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    assert_eq!(
        fixture
            .call(
                &native,
                "values.save",
                json!({"runId":run.id,"snapshot":snapshot,"token":"missing"})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_PREVIEW_REQUIRED"
    );
    let preview = fixture
        .call(&native, "values.prepare", params)
        .await
        .unwrap();
    assert_eq!(preview["status"], "prepared");
    assert_eq!(
        preview["changes"],
        json!([{"id":"motion.grid","before":true,"after":false}])
    );
    assert_eq!(
        std::fs::read_to_string(fixture.root.join("data/values.json")).unwrap(),
        r#"{"motion":{"values":{"grid":true}}}"#
    );
    let saved = fixture
        .call(
            &native,
            "values.save",
            json!({"runId":run.id,"snapshot":snapshot,"token":preview["token"]}),
        )
        .await
        .unwrap();
    assert_eq!(saved["status"], "saved");
    assert_eq!(saved["stale"], true);
    assert!(run.stale.load(Ordering::SeqCst));
    assert_eq!(
        std::fs::read_to_string(fixture.root.join("data/values.json")).unwrap(),
        r#"{"motion":{"values":{"grid":false}}}"#
    );
    assert_eq!(
        fixture
            .call(
                &native,
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_STALE"
    );
    run.stop().await;
}

#[tokio::test]
async fn source_preview_is_single_use_binds_full_snapshot_and_refuses_writer_custody() {
    let fixture = Fixture::new();
    let snapshot = source_snapshot(&fixture.root, false);
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let native = Caller::native();
    fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    let exclusive = fixture
        .manager
        .exclusive_worktree(&fixture.root)
        .await
        .unwrap();
    assert_eq!(
        fixture
            .call(
                &native,
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_BUSY"
    );
    drop(exclusive);
    let preview = fixture
        .call(
            &native,
            "values.prepare",
            json!({"runId":run.id,"snapshot":snapshot}),
        )
        .await
        .unwrap();
    let mut changed = snapshot.clone();
    changed["values"][0]["value"] = json!(true);
    assert_eq!(
        fixture
            .call(
                &native,
                "values.save",
                json!({"runId":run.id,"snapshot":changed,"token":preview["token"]})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_PREVIEW_CHANGED"
    );
    assert_eq!(
        fixture
            .call(
                &native,
                "values.save",
                json!({"runId":run.id,"snapshot":snapshot,"token":preview["token"]})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_PREVIEW_REQUIRED"
    );
    let noop = fixture
        .call(
            &native,
            "values.prepare",
            json!({"runId":run.id,"snapshot":changed}),
        )
        .await
        .unwrap();
    assert_eq!(noop["status"], "unchanged");
    assert!(noop.get("token").is_none());
    assert!(!run.stale.load(Ordering::SeqCst));
    run.stop().await;
}

#[tokio::test]
async fn captures_refuse_protected_children_both_selected_and_recursively_included() {
    let fixture = Fixture::new();
    std::fs::create_dir(fixture.root.join("private")).unwrap();
    std::fs::write(fixture.root.join("private/index.html"), "secret").unwrap();
    std::fs::write(fixture.root.join("index.html"), "public").unwrap();
    for method in ["inspect", "run.start"] {
        for directory in ["private", "."] {
            assert!(fixture
                .call(
                    &fixture.owner,
                    method,
                    json!({"directory":directory,"entry":"index.html"})
                )
                .await
                .is_err());
            assert!(fixture.router.0.runs.lock().unwrap().is_empty());
        }
    }
    assert!(fixture
        .call(
            &fixture.owner,
            "inspect",
            json!({"directory":"dist","entry":"index.html"})
        )
        .await
        .is_ok());
}

#[tokio::test]
async fn public_inspection_start_poll_and_stop_never_disclose_the_bearer_origin() {
    let fixture = Fixture::new();
    let inspected = fixture
        .call(
            &fixture.owner,
            "inspect",
            json!({"directory":"dist","entry":"index.html"}),
        )
        .await
        .unwrap();
    assert_eq!(inspected["capture"]["files"], 1);
    assert!(fixture.router.0.runs.lock().unwrap().is_empty());
    let started = fixture.start().await;
    let id = started["run"]["id"].as_str().unwrap();
    let polled = fixture
        .call(&fixture.owner, "run.poll", json!({"runId":id}))
        .await
        .unwrap();
    let stopped = fixture
        .call(&fixture.owner, "run.stop", json!({"runId":id}))
        .await
        .unwrap();
    for reply in [inspected, started.clone(), polled, stopped.clone()] {
        let text = reply.to_string();
        assert!(
            !text.contains("127.0.0.1") && !text.contains("http:") && !text.contains("\"url\"")
        );
    }
    assert_eq!(stopped["run"]["state"], "stopped");
    assert!(!fixture.run(&started).active());
}

#[tokio::test]
async fn only_the_separate_native_transport_can_attach_and_renew_the_exact_run() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    for caller in [&fixture.owner, &Caller::owner("another-owner")] {
        assert!(fixture
            .call(caller, "run.attach", json!({"runId":run.id}))
            .await
            .is_err());
    }
    let native = Caller::native();
    let mut denied = Caller::native();
    denied.connection = "untrusted-native".into();
    assert!(fixture
        .call(&denied, "run.attach", json!({"runId":run.id}))
        .await
        .is_err());
    assert!(
        run.active(),
        "an unauthorized unbound caller cannot cancel the owner run"
    );
    assert!(fixture
        .call(&native, "run.renew", json!({"runId":run.id}))
        .await
        .is_err());
    let attached = fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    assert!(attached["url"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    let renewed = fixture
        .call(&native, "run.renew", json!({"runId":run.id}))
        .await
        .unwrap();
    assert!(renewed.get("url").is_none());
    let mut intruder = Caller::native();
    intruder.connection = "second-native".into();
    assert!(fixture
        .call(&intruder, "run.attach", json!({"runId":run.id}))
        .await
        .is_err());
    assert!(fixture
        .call(&intruder, "run.detach", json!({"runId":run.id}))
        .await
        .is_err());
    fixture
        .call(&native, "run.detach", json!({"runId":run.id}))
        .await
        .unwrap();
    assert!(!run.active());
}

#[tokio::test]
async fn native_attach_cannot_change_contribution_tab_context_or_owner_role() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let native = Caller::native();
    for change in ["contribution", "instance", "context"] {
        let mut call = fixture.command("run.attach", json!({"runId":run.id}));
        call.contribution_id = "cadre.game-preview.service".into();
        match change {
            "contribution" => call.contribution_id = "cadre.game-preview.editor".into(),
            "instance" => call.instance_id = Some("other-pane".into()),
            _ => call.context.session_id = Some("other-session".into()),
        }
        let admission = Admission::new(fixture.router.0.clone(), native.connection_id());
        assert!(
            fixture
                .router
                .answer(&call, &native, fixture.router.generation(), &admission)
                .await
                .is_err(),
            "{change}"
        );
    }
    *fixture.role.lock().unwrap() = Some(Role::Collaborator);
    assert!(fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .is_err());
    assert!(
        run.active(),
        "an unbound native caller cannot cancel the run"
    );
    assert!(fixture
        .call(&fixture.owner, "run.poll", json!({"runId":run.id}))
        .await
        .is_err());
    assert!(
        !run.active(),
        "the bound owner loses its run on permission loss"
    );
}

#[tokio::test]
async fn edits_mark_stale_but_keep_the_served_revision_and_require_explicit_reload() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let revision = started["run"]["capture"]["revision"].clone();
    std::fs::write(fixture.root.join("dist/index.html"), "<p>changed game</p>").unwrap();
    let changed = fixture
        .call(&fixture.owner, "run.poll", json!({"runId":run.id}))
        .await
        .unwrap();
    assert_eq!(changed["run"]["stale"], true);
    assert_eq!(changed["run"]["capture"]["revision"], revision);
    assert!(fixture
        .call(
            &fixture.owner,
            "run.start",
            json!({"directory":"dist","entry":"index.html"})
        )
        .await
        .is_err());
    fixture
        .call(&fixture.owner, "run.stop", json!({"runId":run.id}))
        .await
        .unwrap();
    let reloaded = fixture.start().await;
    assert_ne!(reloaded["run"]["capture"]["revision"], revision);
    assert_eq!(reloaded["run"]["stale"], false);
}

#[tokio::test]
async fn public_polls_cannot_keep_an_unobserved_preview_alive() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    for _ in 0..5 {
        tokio::time::sleep(Duration::from_millis(2100)).await;
        fixture
            .call(&fixture.owner, "run.poll", json!({"runId":run.id}))
            .await
            .unwrap();
    }
    assert!(
        !run.active(),
        "only an attached native host may renew the ten-second lease"
    );
}

#[tokio::test]
async fn root_substitution_and_permission_loss_cancel_instead_of_serving_new_files() {
    for replacement in [false, true] {
        let fixture = Fixture::new();
        let started = fixture.start().await;
        let run = fixture.run(&started);
        if replacement {
            std::fs::rename(&fixture.root, fixture.temp.path().join("old")).unwrap();
            std::fs::create_dir(&fixture.root).unwrap();
        } else {
            *fixture.role.lock().unwrap() = None;
        }
        assert!(fixture
            .call(&fixture.owner, "run.poll", json!({"runId":run.id}))
            .await
            .is_err());
        assert!(!run.active());
    }
}

#[tokio::test]
async fn permission_loss_while_starting_a_listener_prevents_publication() {
    for role in [None, Some(Role::Collaborator), Some(Role::Observer)] {
        let fixture = Fixture::new();
        let barrier = Arc::new(Pause::default());
        *fixture.router.0.after_listener.lock().unwrap() = Some(barrier.clone());
        let start = fixture.call(
            &fixture.owner,
            "run.start",
            json!({"directory":"dist","entry":"index.html"}),
        );
        let revoke = async {
            barrier.entered.notified().await;
            *fixture.role.lock().unwrap() = role;
            barrier.proceed.notify_one();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(start, revoke)
        })
        .await
        .expect("listener race fixture timed out");
        assert!(result.is_err(), "listener start must recheck its authority");
        assert!(fixture.router.0.runs.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn a_completed_source_check_cannot_publish_after_cancellation_or_revocation() {
    for interruption in ["disconnect", "disable", "role"] {
        let fixture = Fixture::new();
        let started = fixture.start().await;
        let run = fixture.run(&started);
        std::fs::write(fixture.root.join("dist/index.html"), "changed").unwrap();
        let barrier = Arc::new(Pause::default());
        *fixture.router.0.after_source.lock().unwrap() = Some(barrier.clone());
        let poll = fixture.call(&fixture.owner, "run.poll", json!({"runId":run.id}));
        let revoke = async {
            barrier.entered.notified().await;
            match interruption {
                "disconnect" => fixture.router.on_disconnect(fixture.owner.connection_id()),
                "disable" => fixture.router.set_enabled(false),
                "role" => *fixture.role.lock().unwrap() = None,
                _ => unreachable!(),
            }
            barrier.proceed.notify_one();
        };
        let (result, ()) =
            tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(poll, revoke) })
                .await
                .expect("source-check race fixture timed out");
        assert!(result.is_err(), "poll succeeded after {interruption}");
        assert!(!run.stale.load(Ordering::SeqCst), "late stale publication");
        assert!(!run.active(), "revoked preview must stop");
    }
}

#[tokio::test]
async fn stop_and_detach_do_not_report_success_after_disconnect_disable_or_revocation() {
    for method in ["run.stop", "run.detach"] {
        for interruption in ["disconnect", "disable", "role"] {
            let fixture = Fixture::new();
            let started = fixture.start().await;
            let run = fixture.run(&started);
            let native = Caller::native();
            fixture
                .call(&native, "run.attach", json!({"runId":run.id}))
                .await
                .unwrap();
            let caller = if method == "run.stop" {
                &fixture.owner
            } else {
                &native
            };
            let barrier = Arc::new(Pause::default());
            *fixture.router.0.after_stop.lock().unwrap() = Some(barrier.clone());
            let stop = fixture.call(caller, method, json!({"runId":run.id}));
            let revoke = async {
                barrier.entered.notified().await;
                match interruption {
                    "disconnect" => fixture.router.on_disconnect(caller.connection_id()),
                    "disable" => fixture.router.set_enabled(false),
                    "role" => *fixture.role.lock().unwrap() = None,
                    _ => unreachable!(),
                }
                barrier.proceed.notify_one();
            };
            let (result, ()) =
                tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(stop, revoke) })
                    .await
                    .expect("stop race fixture timed out");
            assert!(result.is_err(), "{method} succeeded after {interruption}");
            assert!(!run.active());
        }
    }
}

#[tokio::test]
async fn disconnect_disable_and_unpolled_admissions_cannot_publish_a_listener() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    fixture.router.on_disconnect(fixture.owner.connection_id());
    assert!(!run.active());
    let call = fixture.command(
        "run.start",
        json!({"directory":"dist","entry":"index.html"}),
    );
    let admission = Admission::new(fixture.router.0.clone(), "queued");
    fixture.router.on_disconnect("queued");
    assert!(fixture
        .router
        .answer(
            &call,
            &Caller::owner("queued"),
            fixture.router.generation(),
            &admission
        )
        .await
        .is_err());
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let generation = fixture.router.generation();
    fixture.router.set_enabled(false);
    fixture.router.set_enabled(true);
    assert!(!run.active());
    let admission = Admission::new(fixture.router.0.clone(), "queued-after-toggle");
    assert!(fixture
        .router
        .answer(&call, &fixture.owner, generation, &admission)
        .await
        .is_err());
}

#[tokio::test]
async fn the_actual_service_future_registers_before_poll_and_observes_cancellation() {
    let fixture = Fixture::new();
    let caller = Arc::new(Caller::owner("queued-socket"));
    let call = fixture.command(
        "run.start",
        json!({"directory":"dist","entry":"index.html"}),
    );
    let future =
        fixture
            .router
            .handle_authorized(call.clone(), caller.clone(), fixture.router.generation());
    assert_eq!(fixture.router.0.pending.lock().unwrap().len(), 1);
    fixture.router.on_disconnect(caller.connection_id());
    future.await;
    assert!(fixture.router.0.runs.lock().unwrap().is_empty());
    assert!(fixture.router.0.pending.lock().unwrap().is_empty());
    let cancel = Arc::new(tokio::sync::Notify::new());
    let future = fixture.router.handle_cancellable(
        call,
        caller.clone(),
        fixture.router.generation(),
        cancel.clone(),
    );
    // notify_one retains its permit even while the service future is unpolled.
    cancel.notify_one();
    future.await;
    assert!(fixture.router.0.runs.lock().unwrap().is_empty());
    assert!(fixture.router.0.pending.lock().unwrap().is_empty());
    let replies = caller.replies.lock().unwrap();
    assert_eq!(replies.len(), 2);
    assert!(serde_json::to_string(&replies[1])
        .unwrap()
        .contains("CANCELLED"));
}

#[tokio::test]
async fn bounded_jobs_refuse_excess_work_and_cancelled_copies_release_their_permit() {
    let fixture = Fixture::new();
    let permits = fixture
        .router
        .0
        .jobs
        .clone()
        .acquire_many_owned(2)
        .await
        .unwrap();
    let result = fixture
        .call(
            &fixture.owner,
            "inspect",
            json!({"directory":"dist","entry":"index.html"}),
        )
        .await;
    assert_eq!(result.unwrap_err().code, "PREVIEW_BUSY");
    drop(permits);
    let admission = Admission::new(fixture.router.0.clone(), "cancelled");
    let cancelled = admission.cancelled.clone();
    drop(admission);
    assert!(cancelled.load(Ordering::SeqCst));
    assert!(fixture.router.0.pending.lock().unwrap().is_empty());
    fixture
        .call(
            &fixture.owner,
            "inspect",
            json!({"directory":"dist","entry":"index.html"}),
        )
        .await
        .unwrap();
    assert_eq!(fixture.router.0.jobs.available_permits(), 2);
}

#[tokio::test]
async fn a_busy_authorization_budget_does_not_cancel_a_bound_preview() {
    let fixture = Fixture::new();
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let native = Caller::native();
    fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    let _permits = fixture
        .router
        .0
        .jobs
        .clone()
        .acquire_many_owned(2)
        .await
        .unwrap();
    for (caller, method) in [(&fixture.owner, "run.poll"), (&native, "run.renew")] {
        let error = fixture
            .call(caller, method, json!({"runId":run.id}))
            .await
            .unwrap_err();
        assert_eq!(error.code, "PREVIEW_BUSY");
        assert!(run.active(), "job saturation is not permission revocation");
    }
}

#[test]
fn queued_admissions_are_bounded_and_dropped_requests_release_the_slot() {
    let fixture = Fixture::new();
    let mut admissions: Vec<_> = (0..32)
        .map(|_| Admission::new(fixture.router.0.clone(), "owner"))
        .collect();
    assert_eq!(fixture.router.0.pending.lock().unwrap().len(), 32);
    assert!(admissions.iter().all(|admission| admission.check().is_ok()));
    assert_eq!(
        Admission::new(fixture.router.0.clone(), "excess")
            .check()
            .unwrap_err()
            .code,
        "PREVIEW_BUSY"
    );
    admissions.pop();
    assert!(Admission::new(fixture.router.0.clone(), "replacement")
        .check()
        .is_ok());
}

#[tokio::test]
async fn eight_active_runs_are_the_limit_and_stopping_one_releases_a_slot() {
    let fixture = Fixture::new();
    let mut first = None;
    for index in 0..9 {
        let mut call = fixture.command(
            "run.start",
            json!({"directory":"dist","entry":"index.html"}),
        );
        call.instance_id = Some(format!("pane-{index}"));
        let admission = Admission::new(fixture.router.0.clone(), fixture.owner.connection_id());
        let result = fixture
            .router
            .answer(
                &call,
                &fixture.owner,
                fixture.router.generation(),
                &admission,
            )
            .await;
        if index == 0 {
            first = Some(result.as_ref().unwrap()["run"]["id"].clone());
        }
        if index < 8 {
            assert!(result.is_ok(), "run {index}");
        } else {
            assert_eq!(result.unwrap_err().code, "RUN_LIMIT");
        }
    }
    let mut stop = fixture.command("run.stop", json!({"runId":first.unwrap()}));
    stop.instance_id = Some("pane-0".into());
    let admission = Admission::new(fixture.router.0.clone(), fixture.owner.connection_id());
    fixture
        .router
        .answer(
            &stop,
            &fixture.owner,
            fixture.router.generation(),
            &admission,
        )
        .await
        .unwrap();
    fixture.start().await;
    assert_eq!(fixture.router.0.runs.lock().unwrap().len(), 8);
}

#[tokio::test]
async fn relay_nonowners_and_outside_paths_cannot_capture() {
    let fixture = Fixture::new();
    let params = json!({"directory":"dist","entry":"index.html"});
    assert!(fixture
        .call(
            &Caller::owner("relay:machine:owner"),
            "inspect",
            params.clone()
        )
        .await
        .is_err());
    for role in [None, Some(Role::Observer), Some(Role::Collaborator)] {
        *fixture.role.lock().unwrap() = role;
        assert!(fixture
            .call(&fixture.owner, "inspect", params.clone())
            .await
            .is_err());
    }
    *fixture.role.lock().unwrap() = Some(Role::Owner);
    for directory in ["../", "/etc", "dist/../../"] {
        assert!(fixture
            .call(
                &fixture.owner,
                "inspect",
                json!({"directory":directory,"entry":"index.html"})
            )
            .await
            .is_err());
    }
}

#[tokio::test]
async fn source_cancellation_before_admission_never_writes_and_after_commit_keeps_stale_bookkeeping(
) {
    for after_commit in [false, true] {
        let fixture = Fixture::new();
        let snapshot = source_snapshot(&fixture.root, false);
        let started = fixture.start().await;
        let run = fixture.run(&started);
        let native = Arc::new(Caller::native());
        fixture
            .call(native.as_ref(), "run.attach", json!({"runId":run.id}))
            .await
            .unwrap();
        let preview = fixture
            .call(
                native.as_ref(),
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot}),
            )
            .await
            .unwrap();
        let barrier = Arc::new(Pause::default());
        *(if after_commit {
            &fixture.router.0.after_values_commit
        } else {
            &fixture.router.0.before_values_commit
        })
        .lock()
        .unwrap() = Some(barrier.clone());
        let mut call = fixture.command(
            "values.save",
            json!({"runId":run.id,"snapshot":snapshot,"token":preview["token"]}),
        );
        call.contribution_id = "cadre.game-preview.service".into();
        let cancel = Arc::new(tokio::sync::Notify::new());
        let future = fixture.router.handle_cancellable(
            call,
            native.clone(),
            fixture.router.generation(),
            cancel.clone(),
        );
        let task = tokio::spawn(future);
        barrier.entered.notified().await;
        assert!(fixture
            .manager
            .exclusive_worktree(&fixture.root)
            .await
            .is_err());
        cancel.notify_one();
        task.await.unwrap();
        assert!(serde_json::to_string(&*native.replies.lock().unwrap())
            .unwrap()
            .contains("VALUES_COMPLETION_UNKNOWN"));
        barrier.proceed.notify_one();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Ok(guard) = fixture.manager.exclusive_worktree(&fixture.root).await {
                    drop(guard);
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let bytes = std::fs::read_to_string(fixture.root.join("data/values.json")).unwrap();
        assert_eq!(bytes.contains("false"), after_commit);
        assert_eq!(run.stale.load(Ordering::SeqCst), after_commit);
        run.stop().await;
    }
}

#[tokio::test]
async fn a_live_native_agent_blocks_source_preview_until_observed_stop() {
    let fixture = Fixture::new();
    let snapshot = source_snapshot(&fixture.root, false);
    let started = fixture.start().await;
    let run = fixture.run(&started);
    let native = Caller::native();
    fixture
        .call(&native, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    let command=serde_json::from_value(json!({"type":"session.spawn","machineId":"machine","vendor":"claude","cwd":fixture.root.to_string_lossy(),"args":{"adapterId":"fake"}})).unwrap();
    fixture
        .manager
        .handle(command, &cadre_daemon::ReplyContext::direct())
        .await;
    let fences = fixture.manager.native_writer_fences();
    assert_eq!(fences.len(), 1);
    assert_eq!(
        fixture
            .call(
                &native,
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot})
            )
            .await
            .unwrap_err()
            .code,
        "VALUES_BUSY"
    );
    fixture
        .manager
        .stop_checked(&fences[0].session_id)
        .await
        .unwrap();
    assert_eq!(
        fixture
            .call(
                &native,
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot})
            )
            .await
            .unwrap()["status"],
        "prepared"
    );
    run.stop().await;
}

#[tokio::test]
async fn source_authorization_generation_and_connection_loss_do_not_publish_late_success() {
    for after_commit in [false, true] {
        for interruption in ["role", "generation", "disconnect"] {
            let fixture = Fixture::new();
            let snapshot = source_snapshot(&fixture.root, false);
            let started = fixture.start().await;
            let run = fixture.run(&started);
            let native = Caller::native();
            fixture
                .call(&native, "run.attach", json!({"runId":run.id}))
                .await
                .unwrap();
            let preview = fixture
                .call(
                    &native,
                    "values.prepare",
                    json!({"runId":run.id,"snapshot":snapshot}),
                )
                .await
                .unwrap();
            let barrier = Arc::new(Pause::default());
            *(if after_commit {
                &fixture.router.0.after_values_commit
            } else {
                &fixture.router.0.before_values_commit
            })
            .lock()
            .unwrap() = Some(barrier.clone());
            let save = fixture.call(
                &native,
                "values.save",
                json!({"runId":run.id,"snapshot":snapshot,"token":preview["token"]}),
            );
            let revoke = async {
                barrier.entered.notified().await;
                match interruption {
                    "role" => *fixture.role.lock().unwrap() = None,
                    "generation" => fixture.router.set_enabled(false),
                    _ => fixture.router.on_disconnect(native.connection_id()),
                };
                barrier.proceed.notify_one();
            };
            let (answer, ()) = tokio::join!(save, revoke);
            assert!(
                answer.is_err(),
                "{interruption} after_commit={after_commit}"
            );
            if after_commit {
                assert_eq!(answer.unwrap_err().code, "VALUES_COMPLETION_UNKNOWN");
            }
            assert_eq!(run.stale.load(Ordering::SeqCst), after_commit);
            assert_eq!(
                std::fs::read_to_string(fixture.root.join("data/values.json"))
                    .unwrap()
                    .contains("false"),
                after_commit
            );
            run.stop().await;
        }
    }
}

#[tokio::test]
async fn stopping_a_run_during_final_source_authorization_cannot_publish_success() {
    for save in [false, true] {
        let fixture = Fixture::new();
        let snapshot = source_snapshot(&fixture.root, false);
        let started = fixture.start().await;
        let run = fixture.run(&started);
        let native = Caller::native();
        fixture
            .call(&native, "run.attach", json!({"runId":run.id}))
            .await
            .unwrap();
        let preview = fixture
            .call(
                &native,
                "values.prepare",
                json!({"runId":run.id,"snapshot":snapshot}),
            )
            .await
            .unwrap();
        let barrier = Arc::new(Pause::default());
        *fixture.router.0.after_values_authorization.lock().unwrap() = Some(barrier.clone());
        let params = if save {
            json!({"runId":run.id,"snapshot":snapshot,"token":preview["token"]})
        } else {
            json!({"runId":run.id,"snapshot":snapshot})
        };
        let operation = fixture.call(
            &native,
            if save {
                "values.save"
            } else {
                "values.prepare"
            },
            params,
        );
        let stop = async {
            barrier.entered.notified().await;
            run.stop().await;
            barrier.proceed.notify_one();
        };
        let (answer, ()) = tokio::join!(operation, stop);
        assert!(answer.is_err());
        assert_eq!(run.stale.load(Ordering::SeqCst), save);
        assert!(run.prepared_values.lock().unwrap().is_none());
    }
}
