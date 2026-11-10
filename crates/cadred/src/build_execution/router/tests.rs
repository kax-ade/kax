//! Synthetic native turns exercise the real journal/Git/check/landing scheduler. Separate tests
//! below exercise SessionManager attribution; neither category is a live-provider result.
use super::*;
use crate::build_execution::native::{Activity, Native};
use crate::build_runs;
use crate::plugins::ServicePlugin as _;
use cadre_daemon::{AdapterRegistry, Deps};
use cadre_fs::{CallerIdentity, FsAuthorizer, FsRootSources, RootSource};
use cadre_protocol::generated::{DaemonEvent, PluginContextRef};
use std::sync::atomic::AtomicUsize;

struct Wire {
    identity: CallerIdentity,
}
impl ReplyContext for Wire {
    fn connection_id(&self) -> &str {
        "local-build-test"
    }
    fn identity(&self) -> Option<&CallerIdentity> {
        Some(&self.identity)
    }
    fn reply(&self, _event: DaemonEvent) {}
}
#[derive(Default)]
struct Scripted {
    states: Arc<Mutex<HashMap<String, Activity>>>,
    starts: Mutex<Vec<(Uuid, TaskRole)>>,
    peak: AtomicUsize,
    keep_workers: AtomicBool,
    keep_reviews: AtomicBool,
    stop_error: AtomicBool,
    stop_delay_ms: AtomicUsize,
    escape: AtomicBool,
}
#[async_trait::async_trait]
impl Native for Scripted {
    async fn launch(
        &self,
        record: &Record,
        task: &Task,
        _prompt: &str,
        _ctx: Arc<dyn ReplyContext>,
        cancel: Arc<AtomicBool>,
        admit: crate::build_execution::native::Admission,
    ) -> Result<bool> {
        if cancel.load(Ordering::SeqCst) || !admit().await? {
            return Ok(false);
        }
        self.starts.lock().unwrap().push((task.id, task.role));
        let root = &task.thread.as_ref().unwrap().worktree;
        match task.role {
            TaskRole::Lead => std::fs::write(
                root.join(".cadre-build-plan.json"),
                serde_json::to_vec(&Plan {
                    summary: "Two disjoint required features".into(),
                    outcomes: vec!["Left feature".into(), "Right feature".into()],
                    parts: vec![part("left"), part("right")],
                })
                .unwrap(),
            )
            .unwrap(),
            TaskRole::Review => {
                let repairs=record.plan.as_ref().unwrap().parts.iter().filter(|part|!record.tasks.iter().any(|task|task.part.as_ref().is_some_and(|owned|owned.id==part.id)&&task.phase==TaskPhase::Integrated)).map(|part|RepairRequest{part_id:part.id.clone(),prompt:"Finish and commit the still-required part within its original ownership.".into()}).collect::<Vec<_>>();
                std::fs::write(
                    root.join(".cadre-build-review.json"),
                    serde_json::to_vec(&Review {
                        complete: repairs.is_empty(),
                        summary: "Inspected required parts against retained integration".into(),
                        repairs,
                    })
                    .unwrap(),
                )
                .unwrap();
            }
            TaskRole::Worker | TaskRole::Repair => {
                let file = format!("{}.txt", task.part.as_ref().unwrap().id);
                std::fs::write(root.join(&file), "implemented\n").unwrap();
                if self.escape.load(Ordering::SeqCst) {
                    std::fs::write(root.join("outside.txt"), "escape").unwrap();
                }
                git(root, &["add", "--all"]);
                git(
                    root,
                    &[
                        "-c",
                        "core.hooksPath=/dev/null",
                        "-c",
                        "commit.gpgSign=false",
                        "commit",
                        "--allow-empty",
                        "-m",
                        "implement part",
                    ],
                );
            }
        }
        let session = task.session_id.as_ref().unwrap().clone();
        let worker = matches!(task.role, TaskRole::Worker | TaskRole::Repair);
        let mut states = self.states.lock().unwrap();
        states.insert(
            session.clone(),
            if worker || (task.role == TaskRole::Review && self.keep_reviews.load(Ordering::SeqCst))
            {
                Activity::Running
            } else {
                Activity::Idle
            },
        );
        self.peak.fetch_max(
            states
                .values()
                .filter(|state| **state == Activity::Running)
                .count(),
            Ordering::SeqCst,
        );
        drop(states);
        if worker && !self.keep_workers.load(Ordering::SeqCst) {
            let states = self.states.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
                if let Some(state) = states.lock().unwrap().get_mut(&session) {
                    *state = Activity::Idle;
                }
            });
        }
        Ok(true)
    }
    async fn stop(&self, session: &str) -> Result<()> {
        tokio::time::sleep(std::time::Duration::from_millis(
            self.stop_delay_ms.load(Ordering::SeqCst) as u64,
        ))
        .await;
        if self.stop_error.load(Ordering::SeqCst) {
            return Err("synthetic unsettled native writer".into());
        }
        self.states.lock().unwrap().remove(session);
        Ok(())
    }
    fn activity(&self, session: &str) -> Activity {
        self.states
            .lock()
            .unwrap()
            .get(session)
            .cloned()
            .unwrap_or(Activity::Ended)
    }
}
fn part(id: &str) -> Part {
    Part {
        id: id.into(),
        title: format!("{id} feature"),
        prompt: format!("Implement {id} feature"),
        owns: vec![format!("{id}.txt")],
        outcomes: vec![if id == "left" {
            "Left feature"
        } else {
            "Right feature"
        }
        .into()],
    }
}
fn git(root: &std::path::Path, args: &[&str]) -> String {
    let result = cadre_process::command("git")
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().into()
}
pub(crate) struct Harness {
    _dir: tempfile::TempDir,
    pub(crate) root: PathBuf,
    pub(crate) router: Router,
    script: Arc<Scripted>,
    wire: Arc<Wire>,
}

#[tokio::test]
async fn native_report_joins_real_journal_check_and_guarded_landing_without_dispatching_again() {
    let h = Harness::new();
    let started = h.start().await;
    h.approve(started.id).await;
    let closed = h
        .wait(started.id, |record| record.phase == Phase::Closed)
        .await;
    h.retired(started.id).await;
    let launches = h.script.starts.lock().unwrap().len();
    let report = h
        .answer("run.report", json!({"id": started.id}))
        .await
        .unwrap();
    assert_eq!(report["source"], "native-execution");
    assert_eq!(report["custody"]["outcome"], "checked-and-landed");
    assert_eq!(report["record"]["landed"], closed.landed.unwrap());
    assert_eq!(report["landingReceiptMatches"], true);
    assert_eq!(report["requiredPartsIntegrated"], true);
    assert_eq!(report["custody"]["spendableMs"], 0);
    assert!(report["versions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["configuredChecksPassed"] == true));
    assert_eq!(h.script.starts.lock().unwrap().len(), launches);
    assert_eq!(h.router.writes("run.report"), Some(false));
}
impl Harness {
    async fn seed(&self) -> (Record, Arc<Services>, build_runs::Run) {
        let services = self.router.services().unwrap();
        let mut record = crate::build_execution::tests::record(&self.root);
        record.runtime = self.router.0.runtime;
        record.repository = coordinator::git::repository(&self.root).await.unwrap();
        record.origin_head = git(&self.root, &["rev-parse", "HEAD"]);
        record.phase = Phase::Preparing;
        record.plan = None;
        record.plan_accepted = false;
        let run = services
            .journal
            .reserve(build_runs::Admission {
                purpose: build_runs::Purpose::Build,
                operation_id: record.id,
                owner: record.owner.clone(),
                conversation_session_id: record.conversation.clone(),
                project_root: record.root.canonical.to_string_lossy().into_owned(),
                snapshot_sha256: "ab".repeat(32),
                limits: build_runs::Limits {
                    working_ms: record.request.total_ms,
                    wrap_ms: record.request.wrap_ms,
                    parallel_workers: record.request.parallel_workers,
                },
            })
            .unwrap();
        services.store.save(&record, None).unwrap();
        (record, services, run)
    }
    fn fresh_router(&self) -> Router {
        let project = self.root.to_string_lossy().to_string();
        let sources = FsRootSources::new()
            .projects(move || vec![RootSource::new("project", project.clone())])
            .build();
        let manager = self.router.0.manager.clone();
        let auth = StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            Arc::new(FsAuthorizer::new(sources, Arc::new(|_| Some(Role::Owner)))),
        );
        let router = Router::new(auth, manager, self.router.0.authority.clone());
        router.set_enabled(true);
        router
    }
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        git(&root, &["init", "-b", "main"]);
        git(&root, &["config", "user.name", "Build Test"]);
        git(&root, &["config", "user.email", "build@example.test"]);
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        git(&root, &["add", "base.txt"]);
        git(
            &root,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-m",
                "base",
            ],
        );
        let manager =
            cadre_daemon::SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
        let project = root.to_string_lossy().to_string();
        let sources = FsRootSources::new()
            .projects(move || vec![RootSource::new("project", project.clone())])
            .build();
        let auth = StudioAuthorizer::new(
            Arc::new(crate::asset_studio::ManagerSessions(manager.clone())),
            Arc::new(FsAuthorizer::new(sources, Arc::new(|_| Some(Role::Owner)))),
        );
        let router = Router::new(auth, manager, dir.path().join("config"));
        router.set_enabled(true);
        let initial = router.services().unwrap();
        let script = Arc::new(Scripted::default());
        let services = Arc::new(Services {
            store: initial.store.clone(),
            journal: initial.journal.clone(),
            coordinator: initial.coordinator.clone(),
            native: script.clone(),
        });
        *router.0.services.lock().unwrap() = Some(services);
        Self {
            _dir: dir,
            root,
            router,
            script,
            wire: Arc::new(Wire {
                identity: CallerIdentity {
                    user_id: "owner".into(),
                    name: "Build Owner".into(),
                },
            }),
        }
    }
    async fn answer(&self, method: &str, params: Value) -> StudioResult<Value> {
        self.router
            .answer(
                &PluginCall {
                    r#type: "plugin.call".into(),
                    request_id: Some(Uuid::new_v4().to_string()),
                    plugin_id: PLUGIN_ID.into(),
                    contribution_id: "cadre.game-build.execution-editor".into(),
                    instance_id: Some("test".into()),
                    context: PluginContextRef {
                        machine_id: "machine".into(),
                        session_id: None,
                        workspace_path: Some(self.root.to_string_lossy().into()),
                    },
                    method: method.into(),
                    params: Some(params),
                },
                self.wire.clone(),
                self.router.generation(),
            )
            .await
    }
    async fn start(&self) -> Record {
        self.start_with_landing(true).await
    }
    async fn start_with_landing(&self, automatic: bool) -> Record {
        self.start_with_check(automatic, "/usr/bin/true").await
    }
    async fn start_with_check(&self, automatic: bool, program: &str) -> Record {
        serde_json::from_value(self.answer("run.start",json!({"operationId":Uuid::new_v4(),"title":"Build two required features","prompt":"Implement both required features","vendor":"codex","model":null,"totalMs":60_000,"wrapMs":10_000,"parallelWorkers":2,"mode":"goal","automaticLanding":automatic,"checks":[{"id":"smoke","title":"Explicit owner check","program":program,"args":[],"timeoutMs":1000}]})).await.unwrap()).unwrap()
    }
    async fn wait(&self, id: Uuid, predicate: impl Fn(&Record) -> bool) -> Record {
        self.wait_within(id, predicate, 20).await
    }
    async fn wait_within(
        &self,
        id: Uuid,
        predicate: impl Fn(&Record) -> bool,
        seconds: u64,
    ) -> Record {
        let services = self.router.services().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(seconds), async {
            loop {
                let record = services.store.read(id).unwrap();
                if predicate(&record) {
                    return record;
                }
                assert_ne!(
                    record.phase,
                    Phase::RecoveryRequired,
                    "{}; events={:?}; custody={:?}",
                    record.message,
                    record.events,
                    self.router.custody(&services, &record)
                );
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap()
    }
    async fn retired(&self, id: Uuid) -> Arc<Services> {
        let services = self.router.services().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while self.router.0.actors.lock().unwrap().contains_key(&id)
                || Arc::strong_count(&services) > 2
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        services
    }
    async fn approve(&self, id: Uuid) -> Record {
        let record = self
            .wait(id, |record| record.phase == Phase::AwaitingPlan)
            .await;
        serde_json::from_value(
            self.answer("run.approve", json!({"id":id,"revision":record.revision}))
                .await
                .unwrap(),
        )
        .unwrap()
    }
}
#[tokio::test]
async fn wrap_with_failed_checks_cleanly_pauses_without_replaying_or_spinning() {
    let h = Harness::new();
    let record = h.start_with_check(false, "/usr/bin/false").await;
    h.approve(record.id).await;
    let waiting = h
        .wait(record.id, |record| {
            record.phase == Phase::Waiting && !record.evidence.is_empty()
        })
        .await;
    h.answer(
        "run.wrap",
        json!({"id":waiting.id,"revision":waiting.revision}),
    )
    .await
    .unwrap();
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    assert_eq!(paused.evidence.len(), waiting.evidence.len());
    assert!(paused.evidence.iter().all(|evidence| !evidence.passed()));
    assert!(paused.landed.is_none());
    let services = h.router.services().unwrap();
    let custody = h.router.custody(&services, &paused).unwrap();
    assert_eq!(custody.phase, build_runs::Phase::Paused);
    assert!(custody.spendable_ms() > 0);
}

#[tokio::test]
async fn accepted_stop_is_owned_on_both_sides_of_scheduler_retirement() {
    for late_phase in [None, Some(Phase::Stopping), Some(Phase::ReadyToLand)] {
        let stop_before_retirement = late_phase.is_some();
        let h = Harness::new();
        let (record, services, _) = h.seed().await;
        let cancel = Arc::new(AtomicBool::new(false));
        h.router
            .0
            .actors
            .lock()
            .unwrap()
            .insert(record.id, cancel.clone());
        if !stop_before_retirement {
            assert!(!h.router.retire_actor(&services, record.id).await);
        }
        h.answer(
            "run.stop",
            json!({"id":record.id,"revision":record.revision}),
        )
        .await
        .unwrap();
        if stop_before_retirement {
            h.router
                .mutate(&services, record.id, |record| {
                    record.phase = late_phase.unwrap();
                    record.event("Simulated scheduler publication racing accepted Stop")
                })
                .await
                .unwrap();
            // A drive turn has returned while Stop observed its still-owned slot. Retirement
            // must retain that slot and run settlement rather than leave durable Stopping.
            assert!(h.router.retire_actor(&services, record.id).await);
            assert!(h.router.0.actors.lock().unwrap().contains_key(&record.id));
            h.router
                .drive(
                    &services,
                    record.id,
                    h.wire.clone(),
                    h.router.generation(),
                    cancel,
                )
                .await
                .unwrap();
            assert!(!h.router.retire_actor(&services, record.id).await);
        }
        let paused = h
            .wait(record.id, |record| record.phase == Phase::Paused)
            .await;
        assert_eq!(
            h.router.custody(&services, &paused).unwrap().phase,
            build_runs::Phase::Paused
        );
    }
}

#[tokio::test]
async fn cancellation_during_check_preflight_prevents_even_a_spawn_attempt() {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-b", "main"]);
    git(
        dir.path(),
        &[
            "-c",
            "user.name=Build Test",
            "-c",
            "user.email=build@example.test",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "--allow-empty",
            "-m",
            "empty",
        ],
    );
    let commit = git(dir.path(), &["rev-parse", "HEAD"]);
    let barrier = coordinator::git::test_barriers::Barrier::install(dir.path(), 1);
    let check = Check {
        id: "never-spawn".into(),
        title: "Explicit nonexistent executable".into(),
        program: dir
            .path()
            .join("does-not-exist")
            .to_string_lossy()
            .into_owned(),
        args: vec![],
        timeout_ms: 1000,
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let observed = cancel.clone();
    let root = dir.path().to_owned();
    let pending = tokio::spawn(async move {
        crate::build_execution::checks::run(
            &root,
            &commit,
            &check,
            std::time::Duration::from_secs(5),
            observed,
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), barrier.reached())
        .await
        .unwrap();
    cancel.store(true, Ordering::SeqCst);
    barrier.release();
    // A spawn attempt would return the missing-executable error, even if killed immediately.
    assert_eq!(
        pending.await.unwrap().unwrap_err(),
        crate::build_execution::checks::STOPPED
    );
}

#[tokio::test]
async fn stop_before_first_native_dispatch_cleanly_pauses_the_reserved_build() {
    let h = Harness::new();
    let (record, services, _) = h.seed().await;
    h.answer(
        "run.stop",
        json!({"id":record.id,"revision":record.revision}),
    )
    .await
    .unwrap();
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    assert!(paused.tasks.is_empty());
    assert_eq!(
        h.router.custody(&services, &paused).unwrap().phase,
        build_runs::Phase::Paused
    );
    assert!(h.script.starts.lock().unwrap().is_empty());
    h.answer(
        "run.resume",
        json!({"id":paused.id,"revision":paused.revision}),
    )
    .await
    .unwrap();
    let planned = h
        .wait(paused.id, |record| record.phase == Phase::AwaitingPlan)
        .await;
    assert!(!planned.plan_accepted);
    h.answer(
        "run.stop",
        json!({"id":planned.id,"revision":planned.revision}),
    )
    .await
    .unwrap();
    h.wait(paused.id, |record| record.phase == Phase::Paused)
        .await;
}

#[tokio::test]
async fn wrap_cannot_supersede_a_stop_that_is_waiting_for_settlement() {
    let h = Harness::new();
    let (record, services, _) = h.seed().await;
    let stopping = h
        .router
        .mutate(&services, record.id, |record| {
            record.control = Control::Stop;
            record.phase = Phase::Stopping;
            record.event("Stop accepted before actor settlement")
        })
        .await
        .unwrap();
    assert!(h
        .answer(
            "run.wrap",
            json!({"id":stopping.id,"revision":stopping.revision})
        )
        .await
        .is_err());
    assert_eq!(
        services.store.read(stopping.id).unwrap().control,
        Control::Stop
    );
}

#[tokio::test]
async fn abandonment_inspects_git_before_releasing_custody_and_reconciles_a_closed_journal() {
    for already_closed in [false, true] {
        let h = Harness::new();
        let (record, services, run) = h.seed().await;
        let held = services
            .journal
            .change(run.fence(), build_runs::Change::Hold { active_ms: 0 })
            .unwrap();
        let record = h
            .router
            .mutate(&services, record.id, |record| {
                record.phase = Phase::RecoveryRequired;
                record.intent = Some(Intent {
                    id: Uuid::new_v4(),
                    kind: IntentKind::Land,
                    before: record.origin_head.clone(),
                    source: record.origin_head.clone(),
                    branch: record.origin_branch.clone(),
                    task_id: None,
                    check_id: None,
                });
                record.event("Interrupted landing retained for explicit reconciliation")
            })
            .await
            .unwrap();
        let params = json!({"id":record.id,"revision":record.revision,"confirmation":"I stopped every worker process for this project"});
        if already_closed {
            services
                .journal
                .abandon_interrupted_build(held.fence(), held.runtime_owner, vec![])
                .unwrap();
        } else {
            git(&h.root, &["checkout", "--detach", &record.origin_head]);
            assert!(h.answer("run.abandon", params.clone()).await.is_err());
            assert_eq!(
                h.router.custody(&services, &record).unwrap().phase,
                build_runs::Phase::RecoveryRequired
            );
            git(&h.root, &["symbolic-ref", "HEAD", &record.origin_branch]);
        }
        let abandoned: Record =
            serde_json::from_value(h.answer("run.abandon", params).await.unwrap()).unwrap();
        assert_eq!(abandoned.phase, Phase::Closed);
        assert_eq!(abandoned.worked_ms, abandoned.request.total_ms);
        assert_eq!(
            h.router.custody(&services, &abandoned).unwrap().outcome,
            Some(build_runs::Outcome::Abandoned)
        );
    }
}

#[tokio::test]
async fn restarted_conflict_requires_abandonment_until_custody_was_cleanly_paused() {
    for clean in [false, true] {
        let h = Harness::new();
        let (record, services, run) = h.seed().await;
        let run = services
            .journal
            .change(
                run.fence(),
                build_runs::Change::RecordSession {
                    session_id: "lead-before-restart".into(),
                    role: build_runs::SessionRole::Lead {},
                },
            )
            .unwrap();
        let run = services
            .journal
            .change(run.fence(), build_runs::Change::Activate)
            .unwrap();
        if clean {
            services
                .journal
                .change(run.fence(), build_runs::Change::Pause { active_ms: 1 })
                .unwrap();
        }
        h.router
            .mutate(&services, record.id, |record| {
                record.phase = Phase::Conflict;
                record.event("Conflict persisted before or after settlement")
            })
            .await
            .unwrap();
        drop(services);
        *h.router.0.services.lock().unwrap() = None;
        let restarted = h.fresh_router();
        let services = restarted.services().unwrap();
        let recovered = services.store.read(record.id).unwrap();
        assert_eq!(
            recovered.phase,
            if clean {
                Phase::Conflict
            } else {
                Phase::RecoveryRequired
            }
        );
    }
}

#[tokio::test]
async fn real_git_and_argv_checks_require_owner_plan_acceptance_and_exact_bundle_before_landing() {
    let h = Harness::new();
    let original = git(&h.root, &["rev-parse", "HEAD"]);
    let record = h.start().await;
    h.wait(record.id, |record| record.phase == Phase::AwaitingPlan)
        .await;
    assert!(h
        .script
        .starts
        .lock()
        .unwrap()
        .iter()
        .all(|(_, role)| *role == TaskRole::Lead));
    assert!(!h.root.join("left.txt").exists());
    h.approve(record.id).await;
    let closed = h
        .wait(record.id, |record| record.phase == Phase::Closed)
        .await;
    assert_ne!(closed.landed.as_deref(), Some(original.as_str()));
    let landed = closed.landed.as_ref().unwrap();
    assert!(closed.exact_checks_passed(landed));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), *landed);
    assert!(h.root.join("left.txt").exists() && h.root.join("right.txt").exists());
    assert!(h.script.peak.load(Ordering::SeqCst) <= 2);
    assert_eq!(h.script.peak.load(Ordering::SeqCst), 2);
    let journal = h.router.services().unwrap().journal.list().unwrap();
    assert_eq!(
        journal[0].outcome,
        Some(build_runs::Outcome::CheckedAndLanded)
    );
    assert_eq!(journal[0].sessions.len(), 4);
    assert!(journal[0]
        .sessions
        .values()
        .any(|role| matches!(role, build_runs::SessionRole::LeadTurn { .. })));
    let services = h.retired(closed.id).await;
    h.router.mutate(&services, closed.id, |record| {
        record.phase=Phase::ReadyToLand;
        record.landed=None;
        record.intent=Some(Intent { id:Uuid::new_v4(), kind:IntentKind::Land, before:record.origin_head.clone(), source:landed.clone(), branch:record.origin_branch.clone(), task_id:None, check_id:None });
        if let Some(landing) = record.integration.as_mut().and_then(|thread| thread.landing.as_mut()) { landing.applied=false; }
        record.event("Simulated crash after durable journal close but before execution receipt publication")
    }).await.unwrap();
    drop(services);
    *h.router.0.services.lock().unwrap() = None;
    let restarted = h.fresh_router();
    let observed = restarted.services().unwrap().store.read(closed.id).unwrap();
    assert_eq!(observed.phase, Phase::Closed);
    assert_eq!(observed.landed.as_ref(), Some(landed));
    assert!(observed.intent.is_none());
}
#[tokio::test]
async fn owner_approval_racing_clock_publication_resamples_before_worker_admission() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let reached = Arc::new(tokio::sync::Notify::new());
    let released = Arc::new(tokio::sync::Notify::new());
    *h.router.0.clock_boundary.lock().unwrap() =
        Some((Phase::AwaitingPlan, reached.clone(), released.clone()));
    let record = h.start().await;
    tokio::time::timeout(std::time::Duration::from_secs(10), reached.notified())
        .await
        .unwrap();
    h.approve(record.id).await;
    released.notify_one();
    let running = h
        .wait(record.id, |record| record.active_workers() == 2)
        .await;
    h.answer(
        "run.stop",
        json!({"id":running.id,"revision":running.revision}),
    )
    .await
    .unwrap();
    h.wait(record.id, |record| record.phase == Phase::Paused)
        .await;
}
#[tokio::test]
async fn manual_landing_rechecks_stop_and_elapsed_budget_after_a_blocked_preview() {
    const ELAPSED_BUDGET_MS: u64 = 10_000;
    for (case, status) in [
        ("stop", 1),
        ("ceiling", 1),
        ("branch", 1),
        ("stop", 3),
        ("ceiling", 3),
    ] {
        let h = Harness::new();
        let record = h.start_with_landing(false).await;
        h.approve(record.id).await;
        let ready = h
            .wait(record.id, |record| record.phase == Phase::ReadyToLand)
            .await;
        let services = h.router.services().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while h.router.0.actors.lock().unwrap().contains_key(&ready.id) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let ready = services.store.read(ready.id).unwrap();
        // Block the actual awaited status call without enabling disabled Git hooks.
        let barrier = coordinator::git::test_barriers::Barrier::install(&h.root, status);
        if case == "ceiling" {
            let run = h.router.custody(&services, &ready).unwrap();
            let run = services
                .journal
                .change(run.fence(), build_runs::Change::Resume)
                .unwrap();
            services
                .journal
                .change(
                    run.fence(),
                    build_runs::Change::Wait {
                        active_ms: run.spendable_ms() - ELAPSED_BUDGET_MS,
                        reason: build_runs::WaitReason::OwnerDecision,
                    },
                )
                .unwrap();
        }
        let router = h.router.clone();
        let wire = h.wire.clone();
        let copied = services.clone();
        let original = ready.clone();
        let pending = tokio::spawn(async move {
            router
                .control(
                    &copied,
                    original.clone(),
                    original.revision,
                    "run.land",
                    &json!({}),
                    wire,
                    router.generation(),
                )
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(15), barrier.reached())
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "landing {case}/{status} did not reach its status barrier; finished={}",
                    pending.is_finished()
                )
            });
        assert!(services.store.read(ready.id).unwrap().intent.is_some());
        if case == "stop" {
            h.answer("run.stop", json!({"id":ready.id,"revision":ready.revision}))
                .await
                .unwrap();
            h.wait(ready.id, |record| record.phase == Phase::Stopping)
                .await;
        } else if case == "ceiling" {
            tokio::time::sleep(std::time::Duration::from_millis(ELAPSED_BUDGET_MS + 100)).await;
        } else {
            git(
                &h.root,
                &["update-ref", "refs/heads/other", &ready.origin_head],
            );
            git(&h.root, &["symbolic-ref", "HEAD", "refs/heads/other"]);
        }
        barrier.release();
        let error = pending.await.unwrap().unwrap_err();
        assert!(
            error.contains(if case == "branch" {
                "original accepted landing"
            } else if status == 1 {
                "before the guarded Git landing"
            } else {
                "guarded Git mutation boundary"
            }),
            "{error}"
        );
        assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), ready.origin_head);
        assert!(services.store.read(ready.id).unwrap().landed.is_none());
    }
}
#[tokio::test]
async fn approval_shutdown_is_charged_and_wrap_accepts_a_clock_staled_revision() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start().await;
    h.approve(record.id).await;
    let running = h
        .wait(record.id, |record| {
            record
                .tasks
                .iter()
                .filter(|task| {
                    task.role == TaskRole::Worker
                        && task.phase == TaskPhase::Running
                        && task.input_accepted
                })
                .count()
                == 2
        })
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    h.answer(
        "run.wrap",
        json!({"id":running.id,"revision":running.revision}),
    )
    .await
    .unwrap();
    // A second run isolates approval shutdown from wrapping's different completion lane.
    h.answer(
        "run.stop",
        json!({"id":running.id,"revision":running.revision}),
    )
    .await
    .unwrap();
    h.wait(running.id, |record| record.phase == Phase::Paused)
        .await;
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    h.script.stop_delay_ms.store(250, Ordering::SeqCst);
    let record = h.start().await;
    h.approve(record.id).await;
    let running = h
        .wait(record.id, |record| {
            record
                .tasks
                .iter()
                .filter(|task| {
                    task.role == TaskRole::Worker
                        && task.phase == TaskPhase::Running
                        && task.input_accepted
                })
                .count()
                == 2
        })
        .await;
    for task in running
        .tasks
        .iter()
        .filter(|task| task.role == TaskRole::Worker)
    {
        h.script
            .states
            .lock()
            .unwrap()
            .insert(task.session_id.clone().unwrap(), Activity::Approval);
    }
    let services = h.router.services().unwrap();
    let before = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let run = h.router.custody(&services, &running).unwrap();
            if run.phase == build_runs::Phase::Waiting {
                break run.clock.worked_ms;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    h.answer(
        "run.stop",
        json!({"id":running.id,"revision":running.revision}),
    )
    .await
    .unwrap();
    let paused = h
        .wait(running.id, |record| record.phase == Phase::Paused)
        .await;
    assert!(
        paused.worked_ms >= before + 500,
        "shutdown after approval wait restored spendable time: before={before}, after={}",
        paused.worked_ms
    );
}
#[tokio::test]
async fn scope_escape_holds_committed_worker_work_and_never_lands_or_releases_custody() {
    let h = Harness::new();
    h.script.escape.store(true, Ordering::SeqCst);
    let original = git(&h.root, &["rev-parse", "HEAD"]);
    let record = h.start().await;
    h.approve(record.id).await;
    let services = h.router.services().unwrap();
    let held = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            let record = services.store.read(record.id).unwrap();
            if record.phase == Phase::RecoveryRequired {
                return record;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert!(held.message.contains("outside"));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), original);
    assert!(held.landed.is_none());
    assert!(held
        .tasks
        .iter()
        .filter_map(|task| task.thread.as_ref())
        .any(|thread| thread.worktree.join("outside.txt").exists()));
    assert_ne!(
        services.journal.list().unwrap()[0].phase,
        build_runs::Phase::Closed
    );
}
#[tokio::test]
async fn stop_settles_before_clean_pause_and_resume_uses_a_fresh_lead_receipt() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start().await;
    h.approve(record.id).await;
    let active = h
        .wait(record.id, |record| record.active_workers() > 0)
        .await;
    h.answer("run.stop", json!({"id":active.id,"revision":1}))
        .await
        .unwrap();
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    assert!(h.script.states.lock().unwrap().is_empty());
    assert!(paused.landed.is_none());
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while h.router.0.actors.lock().unwrap().contains_key(&record.id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let prior = h.script.starts.lock().unwrap().clone();
    h.script.keep_workers.store(false, Ordering::SeqCst);
    h.answer(
        "run.resume",
        json!({"id":paused.id,"revision":paused.revision}),
    )
    .await
    .unwrap();
    let closed = h
        .wait(record.id, |record| record.phase == Phase::Closed)
        .await;
    assert!(closed.landed.is_some());
    let starts = h.script.starts.lock().unwrap();
    assert_eq!(
        starts
            .iter()
            .filter(|(_, role)| matches!(role, TaskRole::Lead | TaskRole::Review))
            .count(),
        3
    );
    for (id, _) in &prior {
        assert_eq!(starts.iter().filter(|(next, _)| next == id).count(), 1);
    }
}

#[tokio::test]
async fn real_session_manager_attributes_exact_input_and_never_replays_a_native_identity() {
    use crate::build_execution::native::ManagerNative;
    use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
    use cadre_protocol::generated::Vendor;
    let h = Harness::new();
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "codex-app-server".into(),
        vendor: Some(Vendor::Codex),
        keep_open: true,
        ..Default::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter.clone());
    let manager = cadre_daemon::SessionManager::new(Deps::new(Arc::new(registry)));
    let events = Arc::new(Mutex::new(vec![]));
    let observed = events.clone();
    let _unsubscribe = manager.on_event(move |event| observed.lock().unwrap().push(event));
    let native = ManagerNative::new(manager);
    let services = h.router.services().unwrap();
    let record = super::super::tests::record(&h.root);
    let thread = services
        .coordinator
        .create(
            &h.root,
            crate::coordinator::Create {
                operation_id: Uuid::new_v4(),
                title: "Native attribution".into(),
                vendor: "codex".into(),
                model: None,
                prompt: "fixture".into(),
            },
        )
        .await
        .unwrap();
    let task = Task {
        id: thread.operation_id,
        role: TaskRole::Lead,
        instruction: "Attributable accepted input".into(),
        review_base: None,
        part: None,
        thread: Some(thread),
        session_id: Some(Uuid::new_v4().to_string()),
        phase: TaskPhase::Dispatching,
        input_accepted: false,
        error: None,
    };
    let admit: crate::build_execution::native::Admission =
        Arc::new(|| Box::pin(async { Ok(true) }));
    assert!(native
        .launch(
            &record,
            &task,
            &task.instruction,
            h.wire.clone(),
            Arc::new(AtomicBool::new(false)),
            admit.clone()
        )
        .await
        .unwrap());
    assert_eq!(adapter.live_agents().now, 1);
    assert_eq!(
        adapter.last_session().unwrap().sent(),
        std::slice::from_ref(&task.instruction)
    );
    assert!(events.lock().unwrap().iter().any(|event|matches!(event,DaemonEvent::SessionEvent(event) if event.event.data.as_ref().is_some_and(|data|data["pluginOrigin"]["pluginId"]==PLUGIN_ID))));
    assert!(native
        .launch(
            &record,
            &task,
            &task.instruction,
            h.wire.clone(),
            Arc::new(AtomicBool::new(false)),
            admit
        )
        .await
        .is_err());
    assert_eq!(adapter.last_session().unwrap().sent().len(), 1);
    native
        .stop(task.session_id.as_ref().unwrap())
        .await
        .unwrap();
    assert_eq!(adapter.live_agents().now, 0);
}

#[tokio::test]
async fn native_rechecks_admission_after_spawn_and_settles_before_refusing_input() {
    use crate::build_execution::native::ManagerNative;
    use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
    use cadre_protocol::generated::Vendor;
    for authorization_error in [false, true] {
        let h = Harness::new();
        let adapter = FakeAdapter::new(FakeAdapterOptions {
            id: "codex-app-server".into(),
            vendor: Some(Vendor::Codex),
            keep_open: true,
            ..Default::default()
        });
        let mut registry = AdapterRegistry::new();
        registry.register(adapter.clone());
        let native = ManagerNative::new(cadre_daemon::SessionManager::new(Deps::new(Arc::new(
            registry,
        ))));
        let services = h.router.services().unwrap();
        let record = super::super::tests::record(&h.root);
        let thread = services
            .coordinator
            .create(
                &h.root,
                crate::coordinator::Create {
                    operation_id: Uuid::new_v4(),
                    title: "Admission cutoff".into(),
                    vendor: "codex".into(),
                    model: None,
                    prompt: "fixture".into(),
                },
            )
            .await
            .unwrap();
        let task = Task {
            id: thread.operation_id,
            role: TaskRole::Lead,
            instruction: "Must never be sent".into(),
            review_base: None,
            part: None,
            thread: Some(thread),
            session_id: Some(Uuid::new_v4().to_string()),
            phase: TaskPhase::Dispatching,
            input_accepted: false,
            error: None,
        };
        let gates = Arc::new(AtomicUsize::new(0));
        let observed = gates.clone();
        let admit: crate::build_execution::native::Admission = Arc::new(move || {
            let first = observed.fetch_add(1, Ordering::SeqCst) == 0;
            Box::pin(async move {
                if first {
                    Ok(true)
                } else if authorization_error {
                    Err("Owner access revoked during spawn".into())
                } else {
                    Ok(false)
                }
            })
        });
        let result = native
            .launch(
                &record,
                &task,
                &task.instruction,
                h.wire.clone(),
                Arc::new(AtomicBool::new(false)),
                admit,
            )
            .await;
        if authorization_error {
            assert!(result.unwrap_err().contains("revoked"));
        } else {
            assert!(!result.unwrap());
        }
        assert_eq!(gates.load(Ordering::SeqCst), 2);
        assert!(adapter.last_session().unwrap().sent().is_empty());
        assert_eq!(adapter.live_agents().now, 0);
        assert_eq!(adapter.last_session().unwrap().stops(), 1);
    }
}

#[tokio::test]
async fn model_facing_service_cannot_accept_execution_or_change_owner_decisions() {
    let h = Harness::new();
    let result = h
        .router
        .answer(
            &PluginCall {
                r#type: "plugin.call".into(),
                request_id: Some(Uuid::new_v4().to_string()),
                plugin_id: PLUGIN_ID.into(),
                contribution_id: "cadre.game-build.execution-service".into(),
                instance_id: None,
                context: PluginContextRef {
                    machine_id: "machine".into(),
                    session_id: None,
                    workspace_path: Some(h.root.to_string_lossy().into()),
                },
                method: "run.start".into(),
                params: Some(json!({})),
            },
            h.wire.clone(),
            h.router.generation(),
        )
        .await
        .unwrap_err();
    assert!(result.message.contains("owner's interface"));
    assert!(h
        .router
        .services()
        .unwrap()
        .store
        .list()
        .unwrap()
        .is_empty());
    assert!(h
        .router
        .services()
        .unwrap()
        .journal
        .list()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn uncertain_stop_cannot_publish_a_clean_pause_or_reuse_remaining_budget() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start().await;
    h.approve(record.id).await;
    let active = h
        .wait(record.id, |record| {
            record.tasks.iter().any(|task| {
                matches!(task.role, TaskRole::Worker | TaskRole::Repair)
                    && task.phase == TaskPhase::Running
                    && task.input_accepted
            })
        })
        .await;
    h.script.stop_error.store(true, Ordering::SeqCst);
    h.answer(
        "run.stop",
        json!({"id":active.id,"revision":active.revision}),
    )
    .await
    .unwrap();
    let services = h.router.services().unwrap();
    let held = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let current = services.store.read(record.id).unwrap();
            if current.phase == Phase::RecoveryRequired {
                break current;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(held.message.contains("uncertain"));
    let run = &services.journal.list().unwrap()[0];
    assert_eq!(run.phase, build_runs::Phase::RecoveryRequired);
    assert_eq!(run.spendable_ms(), 0);
    assert_eq!(held.worked_ms, run.clock.worked_ms);
    assert!(h
        .answer("run.resume", json!({"id":held.id,"revision":held.revision}))
        .await
        .is_err());
    h.script.stop_error.store(false, Ordering::SeqCst);
    h.script.states.lock().unwrap().clear(); // Explicit synthetic cleanup; no real process exists.
}

#[tokio::test]
async fn known_merge_conflict_requires_explicit_exact_parent_seam_checked_repair_before_resume() {
    let h = Harness::new();
    let run = h.start().await;
    h.approve(run.id).await;
    let active = h.wait(run.id, |record| record.active_workers() > 0).await;
    let integration = &active.integration.as_ref().unwrap().worktree;
    // A competing integration edit forces a real add/add conflict; the product never asks a
    // native writer to modify this lane. This injects an adversarial Git state deliberately.
    std::fs::write(integration.join("left.txt"), "competing integration\n").unwrap();
    git(integration, &["add", "left.txt"]);
    git(
        integration,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "competing integration",
        ],
    );
    h.wait(run.id, |record| record.phase == Phase::Conflict)
        .await;
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while h.router.0.actors.lock().unwrap().contains_key(&run.id) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let services = h.router.services().unwrap();
    // Reconstruct the durable result of accepting Stop while the merge was running and then
    // publishing its real conflict. Clean settlement must keep the owner resolution route.
    h.router
        .mutate(&services, run.id, |record| {
            record.control = Control::Stop;
            record.event("Simulated accepted Stop racing actual merge-conflict publication")
        })
        .await
        .unwrap();
    h.router
        .drive(
            &services,
            run.id,
            h.wire.clone(),
            h.router.generation(),
            Arc::new(AtomicBool::new(true)),
        )
        .await
        .unwrap();
    assert!(!h.router.retire_actor(&services, run.id).await);
    let conflict = services.store.read(run.id).unwrap();
    assert!(h.script.states.lock().unwrap().is_empty());
    assert_eq!(
        services.journal.list().unwrap()[0].phase,
        build_runs::Phase::Paused
    );
    assert_eq!(conflict.phase, Phase::Conflict);
    assert!(conflict.landed.is_none());
    assert!(h
        .answer(
            "run.resume",
            json!({"id":run.id,"revision":conflict.revision})
        )
        .await
        .is_err());
    let intent = conflict.intent.as_ref().unwrap();
    assert_eq!(
        git(integration, &["rev-parse", "MERGE_HEAD"]),
        intent.source
    );
    assert!(h
        .answer(
            "run.resolve",
            json!({"id":run.id,"revision":conflict.revision})
        )
        .await
        .is_err());
    std::fs::write(integration.join("left.txt"), "resolved implementation\n").unwrap();
    std::fs::write(
        integration.join("base.txt"),
        "outside original worker ownership\n",
    )
    .unwrap();
    git(integration, &["add", "--all"]);
    git(
        integration,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "manual merge resolution",
        ],
    );
    let rejected = h
        .answer(
            "run.resolve",
            json!({"id":run.id,"revision":conflict.revision}),
        )
        .await
        .unwrap_err();
    assert!(rejected.message.contains("outside"));
    // Owner removes only the injected outside edit and amends the manual merge. No daemon
    // reset, merge retry, automatic repair, or rewriting of worker history is involved.
    git(
        integration,
        &[
            "restore",
            "--source=HEAD^1",
            "--staged",
            "--worktree",
            "--",
            "base.txt",
        ],
    );
    git(
        integration,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "--amend",
            "--no-edit",
        ],
    );
    let resolved: Record = serde_json::from_value(
        h.answer(
            "run.resolve",
            json!({"id":run.id,"revision":conflict.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(resolved.phase, Phase::Paused);
    assert!(resolved.intent.is_none());
    assert_eq!(resolved.worked_ms, conflict.worked_ms);
    h.answer(
        "run.resume",
        json!({"id":run.id,"revision":resolved.revision}),
    )
    .await
    .unwrap();
    let closed = h.wait(run.id, |record| record.phase == Phase::Closed).await;
    assert!(closed.landed.is_some());
    assert_eq!(
        std::fs::read_to_string(h.root.join("base.txt")).unwrap(),
        "base\n"
    );
    assert!(closed.exact_checks_passed(closed.landed.as_ref().unwrap()));
}

#[tokio::test]
async fn stop_before_plan_acceptance_preserves_owner_decision_after_fresh_lead_resume() {
    let h = Harness::new();
    let run = h.start().await;
    let proposed = h
        .wait(run.id, |record| record.phase == Phase::AwaitingPlan)
        .await;
    h.answer(
        "run.stop",
        json!({"id":run.id,"revision":proposed.revision}),
    )
    .await
    .unwrap();
    let paused = h.wait(run.id, |record| record.phase == Phase::Paused).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while h.router.0.actors.lock().unwrap().contains_key(&run.id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    h.answer(
        "run.resume",
        json!({"id":run.id,"revision":paused.revision}),
    )
    .await
    .unwrap();
    let proposed = h
        .wait(run.id, |record| record.phase == Phase::AwaitingPlan)
        .await;
    assert!(!proposed.plan_accepted);
    assert!(h
        .script
        .starts
        .lock()
        .unwrap()
        .iter()
        .all(|(_, role)| matches!(role, TaskRole::Lead | TaskRole::Review)));
    h.approve(run.id).await;
    assert!(h
        .wait(run.id, |record| record.phase == Phase::Closed)
        .await
        .landed
        .is_some());
}

#[tokio::test]
async fn resume_integrates_a_retained_completed_worker_before_the_fresh_lead() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start().await;
    h.approve(record.id).await;
    let active = h
        .wait(record.id, |record| record.active_workers() == 2)
        .await;
    let worker = active
        .tasks
        .iter()
        .find(|task| task.role == TaskRole::Worker)
        .unwrap();
    h.script.stop_delay_ms.store(300, Ordering::SeqCst);
    h.script
        .states
        .lock()
        .unwrap()
        .insert(worker.session_id.clone().unwrap(), Activity::Idle);
    h.wait(record.id, |record| {
        record
            .tasks
            .iter()
            .any(|task| task.phase == TaskPhase::Settling)
    })
    .await;
    h.answer(
        "run.stop",
        json!({"id":record.id,"revision":active.revision}),
    )
    .await
    .unwrap();
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    assert!(paused
        .tasks
        .iter()
        .any(|task| task.role == TaskRole::Worker && task.phase == TaskPhase::Completed));
    drop(h.retired(record.id).await);
    h.script.stop_delay_ms.store(0, Ordering::SeqCst);
    h.script.keep_workers.store(false, Ordering::SeqCst);
    h.answer(
        "run.resume",
        json!({"id":record.id,"revision":paused.revision}),
    )
    .await
    .unwrap();
    let closed = h
        .wait(record.id, |record| record.phase == Phase::Closed)
        .await;
    assert!(closed.landed.is_some());
    assert!(closed
        .tasks
        .iter()
        .any(|task| task.role == TaskRole::Repair && task.phase == TaskPhase::Integrated));
}

#[tokio::test]
async fn wrapped_pause_resume_keeps_wrap_and_never_admits_forbidden_repairs() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start_with_check(false, "/usr/bin/false").await;
    h.approve(record.id).await;
    let active = h
        .wait(record.id, |record| record.active_workers() == 2)
        .await;
    h.answer(
        "run.wrap",
        json!({"id":record.id,"revision":active.revision}),
    )
    .await
    .unwrap();
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    drop(h.retired(record.id).await);
    let starts = h.script.starts.lock().unwrap().len();
    h.script.keep_workers.store(false, Ordering::SeqCst);
    h.script.keep_reviews.store(true, Ordering::SeqCst);
    let resumed: Record = serde_json::from_value(
        h.answer(
            "run.resume",
            json!({"id":record.id,"revision":paused.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(resumed.control, Control::Wrap);
    let reviewing = h
        .wait(record.id, |record| {
            record
                .tasks
                .iter()
                .any(|task| task.role == TaskRole::Review && task.phase == TaskPhase::Running)
        })
        .await;
    let review = reviewing
        .tasks
        .iter()
        .find(|task| task.role == TaskRole::Review && task.phase == TaskPhase::Running)
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    let current = h.router.services().unwrap().store.read(record.id).unwrap();
    assert_eq!(
        current
            .tasks
            .iter()
            .find(|task| task.id == review.id)
            .unwrap()
            .phase,
        TaskPhase::Running,
        "Wrap interrupted its permitted fresh review"
    );
    assert_eq!(h.script.starts.lock().unwrap().len(), starts + 1);
    h.script
        .states
        .lock()
        .unwrap()
        .insert(review.session_id.clone().unwrap(), Activity::Idle);
    let paused = h
        .wait(record.id, |record| record.phase == Phase::Paused)
        .await;
    assert!(!paused.review.as_ref().unwrap().repairs.is_empty());
    assert_eq!(h.script.starts.lock().unwrap().len(), starts + 1);
    let services = h.router.services().unwrap();
    let run = h.router.custody(&services, &paused).unwrap();
    assert!(run.wrap_requested && run.spendable_ms() > 0);
    assert_eq!(run.phase, build_runs::Phase::Paused);
}

#[tokio::test]
async fn wrapped_manual_landing_wait_has_clean_recoverable_paused_custody() {
    let h = Harness::new();
    h.script.keep_workers.store(true, Ordering::SeqCst);
    let record = h.start_with_landing(false).await;
    h.approve(record.id).await;
    let active = h
        .wait(record.id, |record| record.active_workers() == 2)
        .await;
    h.answer(
        "run.wrap",
        json!({"id":record.id,"revision":active.revision}),
    )
    .await
    .unwrap();
    let ready = h
        .wait(record.id, |record| record.phase == Phase::ReadyToLand)
        .await;
    let services = h.retired(record.id).await;
    let run = h.router.custody(&services, &ready).unwrap();
    assert_eq!(run.phase, build_runs::Phase::Paused);
    assert!(!run.clock.uncertain && run.spendable_ms() > 0);
    drop(services);
    *h.router.0.services.lock().unwrap() = None;
    let restarted = h.fresh_router();
    let services = restarted.services().unwrap();
    let interrupted = services.store.read(record.id).unwrap();
    assert_eq!(interrupted.phase, Phase::Paused);
    let recovered = restarted
        .control(
            &services,
            interrupted.clone(),
            interrupted.revision,
            "run.recover",
            &json!({"confirmation":"I stopped every worker process for this project"}),
            h.wire.clone(),
            restarted.generation(),
        )
        .await
        .unwrap();
    let adopted = restarted.custody(&services, &recovered).unwrap();
    assert_eq!(adopted.clock.worked_ms, run.clock.worked_ms);
    assert_eq!(adopted.spendable_ms(), run.spendable_ms());
}

#[tokio::test]
async fn deadline_before_first_dispatch_charges_reserved_preparation_before_close() {
    let h = Harness::new();
    let (record, services, run) = h.seed().await;
    let run = services
        .journal
        .change(
            run.fence(),
            build_runs::Change::Pause {
                active_ms: record.request.total_ms - 2000,
            },
        )
        .unwrap();
    let run = services
        .journal
        .change(run.fence(), build_runs::Change::Resume)
        .unwrap();
    h.router
        .mutate(&services, record.id, |record| {
            record.worked_ms = run.clock.worked_ms;
            record.event("Retained measured preparation before resumed empty reservation")
        })
        .await
        .unwrap();
    let reached = Arc::new(tokio::sync::Notify::new());
    let released = Arc::new(tokio::sync::Notify::new());
    *h.router.0.clock_boundary.lock().unwrap() =
        Some((Phase::Preparing, reached.clone(), released.clone()));
    h.router
        .spawn_actor(
            services.clone(),
            record.id,
            h.wire.clone(),
            h.router.generation(),
        )
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), reached.notified())
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
    released.notify_one();
    let closed = h
        .wait(record.id, |record| record.phase == Phase::Closed)
        .await;
    let run = h.router.custody(&services, &closed).unwrap();
    assert!(closed.worked_ms >= closed.request.total_ms);
    assert_eq!(closed.worked_ms, run.clock.worked_ms);
    assert!(run.sessions.is_empty() && h.script.starts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn consented_nested_build_copies_files_and_holds_first_automatic_landing_for_owner() {
    let mut h = Harness::new();
    h.root = h.root.canonicalize().unwrap();
    let game = h.root.join("game");
    std::fs::create_dir(&game).unwrap();
    git(&game, &["init", "-b", "nested-main"]);
    git(&game, &["config", "user.name", "Nested Test"]);
    git(&game, &["config", "user.email", "nested@example.test"]);
    std::fs::write(game.join("index.html"), "committed nested game\n").unwrap();
    git(&game, &["add", "index.html"]);
    git(
        &game,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "game",
        ],
    );
    let nested_head = git(&game, &["rev-parse", "HEAD"]);
    git(&h.root, &["add", "game"]);
    git(
        &h.root,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "nested gitlink",
        ],
    );
    let original = git(&h.root, &["rev-parse", "HEAD"]);
    let g10 = coordinator::Coordinator::new(
        coordinator::Store::open(
            &h.router.0.authority.join("project-coordinator"),
            Uuid::new_v4(),
        )
        .unwrap(),
    );
    let snapshot = g10
        .nested()
        .review(&h.root, "owner", &|| Ok(()))
        .await
        .unwrap();
    g10.nested()
        .accept(&h.root, "owner", snapshot.id, &|| Ok(()))
        .await
        .unwrap();
    let record: Record = serde_json::from_value(h.answer("run.start", json!({"operationId":Uuid::new_v4(),"title":"Nested build","prompt":"Implement both required features","vendor":"codex","model":null,"totalMs":600_000,"wrapMs":60_000,"parallelWorkers":2,"mode":"goal","automaticLanding":true,"checks":[{"id":"nested-files","title":"Nested committed files present","program":"/bin/test","args":["-f","game/index.html"],"timeoutMs":1000}]})).await.unwrap()).unwrap();
    h.approve(record.id).await;
    let ready = h
        .wait_within(record.id, |r| r.phase == Phase::ReadyToLand, 120)
        .await;
    let services = h.retired(record.id).await;
    let ready = services.store.read(ready.id).unwrap();
    assert!(ready.request.automatic_landing);
    assert!(ready.exact_checks_passed(&git(
        &ready.integration.as_ref().unwrap().worktree,
        &["rev-parse", "HEAD"]
    )));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), original);
    assert_eq!(git(&game, &["rev-parse", "HEAD"]), nested_head);
    assert!(game.join(".git").exists());
    assert!(ready.landed.is_none());
    for task in &ready.tasks {
        assert_eq!(
            std::fs::read_to_string(
                task.thread
                    .as_ref()
                    .unwrap()
                    .worktree
                    .join("game/index.html")
            )
            .unwrap(),
            "committed nested game\n"
        );
        assert!(!task
            .thread
            .as_ref()
            .unwrap()
            .worktree
            .join("game/.git")
            .exists());
    }
    let landed: Record = serde_json::from_value(
        h.answer("run.land", json!({"id":ready.id,"revision":ready.revision}))
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(landed.landed.is_some());
    assert!(!game.join(".git").exists());
    assert!(game.join(".git.cadre-backup").exists());
    assert_eq!(
        g10.nested().inspect(&h.root).await.unwrap().classification,
        "candidate-installed"
    );
}

#[tokio::test]
async fn owner_stop_is_admitted_while_nested_conversion_authority_is_exclusive() {
    let h = Harness::new();
    let (record, services, _) = h.seed().await;
    let authority = services.coordinator.nested();
    let held = authority.hold_for_test(&h.root).unwrap();
    assert!(h
        .router
        .guard(&record, h.wire.as_ref(), h.router.generation())
        .await
        .unwrap_err()
        .contains("nested-repository operation"));
    let stopped: Record = serde_json::from_value(
        h.answer(
            "run.stop",
            json!({"id":record.id,"revision":record.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(stopped.control, Control::Stop);
    assert_eq!(stopped.phase, Phase::Stopping);
    drop(held);
    h.wait(record.id, |record| record.phase == Phase::Paused)
        .await;
}

async fn landing_repair_ready(h: &Harness) -> (Record, Arc<Services>) {
    let record = h.start_with_landing(false).await;
    h.approve(record.id).await;
    h.wait(record.id, |record| record.phase == Phase::ReadyToLand)
        .await;
    let services = h.retired(record.id).await;
    (services.store.read(record.id).unwrap(), services)
}
fn advance_project(h: &Harness, conflict: bool) -> String {
    std::fs::write(
        h.root.join(if conflict { "left.txt" } else { "owner.txt" }),
        "owner change\n",
    )
    .unwrap();
    git(&h.root, &["add", "--all"]);
    git(&h.root, &["commit", "-m", "owner advanced the game"]);
    git(&h.root, &["rev-parse", "HEAD"])
}
#[tokio::test]
async fn landing_repair_merges_newer_owner_work_then_requires_fresh_checks_and_explicit_landing() {
    let h = Harness::new();
    let (ready, services) = landing_repair_ready(&h).await;
    let starts_before_handoff = h.script.starts.lock().unwrap().len();
    let destination = advance_project(&h, false);
    let source = ready
        .integration
        .as_ref()
        .unwrap()
        .turns
        .last()
        .unwrap()
        .after
        .clone()
        .unwrap();
    assert!(h
        .answer("run.land", json!({"id":ready.id,"revision":ready.revision}))
        .await
        .is_err());
    let operation = Uuid::new_v4();
    let prepared: Record = serde_json::from_value(
        h.answer(
            "run.repair",
            json!({"id":ready.id,"revision":ready.revision,"operationId":operation}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let repair = prepared.landing_repairs.last().unwrap();
    assert_eq!(repair.stage, LandingRepairStage::Prepared);
    assert_eq!(repair.source, source);
    assert_eq!(repair.destination, destination);
    let path = repair.thread.as_ref().unwrap().worktree.clone();
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
    assert_eq!(
        std::fs::read_to_string(h.root.join("owner.txt")).unwrap(),
        "owner change\n"
    );
    assert!(!h.root.join("left.txt").exists());
    let count = services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .len();
    let retry: Record = serde_json::from_value(
        h.answer(
            "run.repair",
            json!({"id":ready.id,"revision":prepared.revision,"operationId":operation}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(retry.revision, prepared.revision);
    assert_eq!(
        services
            .coordinator
            .list(&h.root)
            .await
            .unwrap()
            .threads
            .len(),
        count
    );
    assert!(h
        .answer(
            "run.resume",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err());
    assert!(h
        .answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err());
    git(
        &path,
        &[
            "commit",
            "-m",
            "combine checked build with newer owner game",
        ],
    );
    let merged = git(&path, &["rev-parse", "HEAD"]);
    assert_eq!(
        git(&path, &["show", "-s", "--format=%P", "HEAD"]),
        format!("{destination} {source}")
    );
    let tree = git(&path, &["rev-parse", "HEAD^{tree}"]);
    let wrong_parent = git(
        &path,
        &[
            "commit-tree",
            &tree,
            "-p",
            &destination,
            "-m",
            "same files without checked source parent",
        ],
    );
    git(&path, &["update-ref", "HEAD", &wrong_parent, &merged]);
    assert!(
        h.answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err(),
        "same tree cannot replace the retained exact two-parent merge"
    );
    git(&path, &["update-ref", "HEAD", &merged, &wrong_parent]);
    std::fs::write(path.join("owner-uncommitted.txt"), "retain my work").unwrap();
    assert!(h
        .answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err());
    std::fs::remove_file(path.join("owner-uncommitted.txt")).unwrap();
    let accepted: Record = serde_json::from_value(
        h.answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(accepted.origin_head, ready.origin_head);
    assert_eq!(accepted.request, ready.request);
    assert_eq!(
        accepted.landing_repairs.last().unwrap().stage,
        LandingRepairStage::Accepted
    );
    assert!(accepted.review.is_none() && accepted.reviewed_commit.is_none());
    assert_eq!(
        h.script.starts.lock().unwrap().len(),
        starts_before_handoff,
        "preparation and acceptance must not launch a native model"
    );
    assert!(
        !accepted.exact_checks_passed(&merged),
        "old checks cannot establish the merged result"
    );
    assert!(h
        .answer(
            "run.land",
            json!({"id":ready.id,"revision":accepted.revision})
        )
        .await
        .is_err());
    drop(services);
    h.answer(
        "run.resume",
        json!({"id":ready.id,"revision":accepted.revision}),
    )
    .await
    .unwrap();
    h.wait(ready.id, |record| record.phase == Phase::ReadyToLand)
        .await;
    let services = h.retired(ready.id).await;
    let checked = services.store.read(ready.id).unwrap();
    assert!(checked.exact_checks_passed(&merged));
    assert_eq!(checked.reviewed_commit.as_ref(), Some(&merged));
    assert_eq!(
        git(&h.root, &["rev-parse", "HEAD"]),
        destination,
        "repair never inherits automatic landing consent"
    );
    let closed: Record = serde_json::from_value(
        h.answer(
            "run.land",
            json!({"id":ready.id,"revision":checked.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(closed.landed.as_ref(), Some(&merged));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), merged);
    for name in ["owner.txt", "left.txt", "right.txt"] {
        assert!(h.root.join(name).exists());
    }
}
#[tokio::test]
async fn landing_repair_retains_real_conflicts_and_refuses_a_changed_destination() {
    let h = Harness::new();
    let (ready, _) = landing_repair_ready(&h).await;
    let destination = advance_project(&h, true);
    let prepared: Record = serde_json::from_value(
        h.answer(
            "run.repair",
            json!({"id":ready.id,"revision":ready.revision,"operationId":Uuid::new_v4()}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let repair = prepared.landing_repairs.last().unwrap();
    let path = &repair.thread.as_ref().unwrap().worktree;
    assert!(std::fs::read_to_string(path.join("left.txt"))
        .unwrap()
        .contains("<<<<<<<"));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
    assert_eq!(
        std::fs::read_to_string(h.root.join("left.txt")).unwrap(),
        "owner change\n"
    );
    assert!(h
        .answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err());
    std::fs::write(path.join("left.txt"), "owner change\nimplemented\n").unwrap();
    git(path, &["add", "left.txt"]);
    git(path, &["commit", "-m", "resolve both contributions"]);
    let newer = advance_project(&h, false);
    assert_ne!(destination, newer);
    assert!(h
        .answer(
            "run.acceptRepair",
            json!({"id":ready.id,"revision":prepared.revision})
        )
        .await
        .is_err());
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), newer);
    assert!(path.exists());
}
#[tokio::test]
async fn landing_repair_refuses_external_git_programs_before_checkout_or_status() {
    let h = Harness::new();
    let (ready, services) = landing_repair_ready(&h).await;
    advance_project(&h, false);
    let count = services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .len();
    let sentinel = h._dir.path().join("driver-ran");
    git(
        &h.root,
        &[
            "config",
            "merge.cadre.driver",
            &format!("touch {}", sentinel.display()),
        ],
    );
    assert!(h
        .answer(
            "run.repair",
            json!({"id":ready.id,"revision":ready.revision,"operationId":Uuid::new_v4()})
        )
        .await
        .is_err());
    assert!(!sentinel.exists());
    assert!(services
        .store
        .read(ready.id)
        .unwrap()
        .landing_repairs
        .is_empty());
    assert_eq!(
        services
            .coordinator
            .list(&h.root)
            .await
            .unwrap()
            .threads
            .len(),
        count
    );
}
#[tokio::test]
async fn landing_delivery_receipt_records_checked_source_and_containing_project_separately() {
    let h = Harness::new();
    let (ready, services) = landing_repair_ready(&h).await;
    let source = ready
        .integration
        .as_ref()
        .unwrap()
        .turns
        .last()
        .unwrap()
        .after
        .as_ref()
        .unwrap()
        .clone();
    git(&h.root, &["merge", "--ff-only", &source]);
    let destination = advance_project(&h, false);
    let closed: Record = serde_json::from_value(
        h.answer(
            "run.observeLanding",
            json!({"id":ready.id,"revision":ready.revision}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(closed.phase, Phase::Closed);
    assert_eq!(closed.landed.as_ref(), Some(&source));
    assert_eq!(closed.observed_delivery.as_ref(), Some(&destination));
    assert!(!closed.exact_checks_passed(&destination));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
    assert_eq!(
        h.router.custody(&services, &closed).unwrap().outcome,
        Some(build_runs::Outcome::CheckedAndLanded)
    );
    // Crash after terminal journal save but before the final build-record save.
    let pending = h.router.mutate(&services, closed.id, |record| {
        record.phase = Phase::Paused;
        record.event("Exact checked source and containing project revision observed; terminal custody publication pending.")
    }).await.unwrap();
    drop(services);
    *h.router.0.services.lock().unwrap() = None;
    let restarted = h.fresh_router();
    let recovered = restarted
        .services()
        .unwrap()
        .store
        .read(pending.id)
        .unwrap();
    assert_eq!(recovered.phase, Phase::Closed);
    assert_eq!(recovered.landed.as_ref(), Some(&source));
    assert_eq!(recovered.observed_delivery.as_ref(), Some(&destination));
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
}

#[tokio::test]
async fn landing_repair_disable_at_creation_retains_the_operation_without_replaying_merge() {
    let h = Harness::new();
    let (ready, services) = landing_repair_ready(&h).await;
    let destination = advance_project(&h, false);
    let barrier = coordinator::git::test_barriers::Barrier::install_command(&h.root, "worktree", 1);
    let router = h.router.clone();
    let wire = h.wire.clone();
    let record = ready.clone();
    let active = services.clone();
    let operation = Uuid::new_v4();
    let task = tokio::spawn(async move {
        router
            .control(
                &active,
                record.clone(),
                record.revision,
                "run.repair",
                &json!({"operationId":operation}),
                wire,
                router.generation(),
            )
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), barrier.reached())
        .await
        .unwrap();
    h.router.set_enabled(false);
    barrier.release();
    assert!(task.await.unwrap().is_err());
    drop(barrier);
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
    let retained = services.store.read(ready.id).unwrap();
    assert_eq!(
        retained.landing_repairs.last().unwrap().stage,
        LandingRepairStage::Preparing
    );
    h.router.set_enabled(true);
    let count = services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .len();
    let retry: Record = serde_json::from_value(
        h.answer(
            "run.repair",
            json!({"id":ready.id,"revision":retained.revision,"operationId":operation}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(retry.revision, retained.revision);
    assert_eq!(
        services
            .coordinator
            .list(&h.root)
            .await
            .unwrap()
            .threads
            .len(),
        count
    );
    for thread in services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .iter()
        .filter(|thread| thread.operation_id == operation)
    {
        assert_eq!(git(&thread.worktree, &["rev-parse", "HEAD"]), destination);
        assert!(std::fs::read_to_string(thread.worktree.join("left.txt")).is_err());
    }
}

#[tokio::test]
async fn landing_repair_checkpoint_stop_restart_and_completed_checkpoint_retry() {
    let h = Harness::new();
    let (ready, services) = landing_repair_ready(&h).await;
    let destination = advance_project(&h, false);
    let prepared: Record = serde_json::from_value(
        h.answer(
            "run.repair",
            json!({"id":ready.id,"revision":ready.revision,"operationId":Uuid::new_v4()}),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let thread = prepared
        .landing_repairs
        .last()
        .unwrap()
        .thread
        .as_ref()
        .unwrap();
    git(
        &thread.worktree,
        &["commit", "-m", "owner completed exact merge"],
    );
    let merged = git(&thread.worktree, &["rev-parse", "HEAD"]);
    let barrier =
        coordinator::git::test_barriers::Barrier::install_command(&thread.worktree, "diff", 1);
    let router = h.router.clone();
    let wire = h.wire.clone();
    let record = prepared.clone();
    let active = services.clone();
    let task = tokio::spawn(async move {
        router
            .control(
                &active,
                record.clone(),
                record.revision,
                "run.acceptRepair",
                &json!({}),
                wire,
                router.generation(),
            )
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), barrier.reached())
        .await
        .unwrap();
    h.answer(
        "run.stop",
        json!({"id":ready.id,"revision":prepared.revision}),
    )
    .await
    .unwrap();
    barrier.release();
    assert!(task.await.unwrap().is_err());
    h.wait(ready.id, |record| record.phase == Phase::Paused)
        .await;
    drop(barrier);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while h.router.0.actors.lock().unwrap().contains_key(&ready.id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let accepting = services.store.read(ready.id).unwrap();
    assert_eq!(
        accepting.landing_repairs.last().unwrap().stage,
        LandingRepairStage::Accepting
    );
    assert_eq!(accepting.control, Control::Stop);
    assert_eq!(
        accepting.integration.as_ref().unwrap().id,
        ready.integration.as_ref().unwrap().id
    );
    assert_eq!(git(&h.root, &["rev-parse", "HEAD"]), destination);
    // A fresh explicit decision may verify an earlier settled Stop, but a second
    // Stop must still cancel that new actor at its own late mutation boundary.
    let first_interrupted = services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .into_iter()
        .find(|t| t.id == thread.id)
        .unwrap();
    assert_eq!(
        first_interrupted.phase,
        coordinator::Phase::Checkpointing,
        "Stop must withhold checkpoint completion"
    );
    assert_ne!(
        first_interrupted.turns.last().unwrap().after.as_ref(),
        Some(&merged)
    );
    let barrier =
        coordinator::git::test_barriers::Barrier::install_command(&thread.worktree, "diff", 1);
    let router = h.router.clone();
    let wire = h.wire.clone();
    let record = accepting.clone();
    let active = services.clone();
    let second = tokio::spawn(async move {
        router
            .control(
                &active,
                record.clone(),
                record.revision,
                "run.acceptRepair",
                &json!({}),
                wire,
                router.generation(),
            )
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), barrier.reached())
        .await
        .unwrap();
    h.answer(
        "run.stop",
        json!({"id":ready.id,"revision":accepting.revision}),
    )
    .await
    .unwrap();
    barrier.release();
    assert!(second.await.unwrap().is_err());
    drop(barrier);
    h.wait(ready.id, |record| record.phase == Phase::Paused)
        .await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while h.router.0.actors.lock().unwrap().contains_key(&ready.id) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        services
            .store
            .read(ready.id)
            .unwrap()
            .integration
            .as_ref()
            .unwrap()
            .id,
        ready.integration.as_ref().unwrap().id
    );
    let interrupted = services
        .coordinator
        .list(&h.root)
        .await
        .unwrap()
        .threads
        .into_iter()
        .find(|t| t.id == thread.id)
        .unwrap();
    assert_eq!(interrupted.phase, coordinator::Phase::Checkpointing);
    assert_ne!(
        interrupted.turns.last().unwrap().after.as_ref(),
        Some(&merged)
    );
    // Simulate the exact checkpoint having completed before a process lost adoption publication.
    let completed = services
        .coordinator
        .checkpoint(&h.root, thread.id, interrupted.revision, true)
        .await
        .unwrap();
    drop(services);
    *h.router.0.services.lock().unwrap() = None;
    let restarted = h.fresh_router();
    let restarted_services = restarted.services().unwrap();
    let pending = restarted_services.store.read(ready.id).unwrap();
    assert!(
        restarted
            .control(
                &restarted_services,
                pending.clone(),
                pending.revision,
                "run.acceptRepair",
                &json!({}),
                h.wire.clone(),
                restarted.generation()
            )
            .await
            .is_err(),
        "old-runtime pause needs explicit manual process reconciliation"
    );
    let recovered = restarted
        .control(
            &restarted_services,
            pending.clone(),
            pending.revision,
            "run.recover",
            &json!({"confirmation":"I stopped every worker process for this project"}),
            h.wire.clone(),
            restarted.generation(),
        )
        .await
        .unwrap();
    assert_eq!(recovered.control, Control::Stop);
    // Even explicit post-Stop acceptance cannot silently adopt intervening owner work.
    let newer = advance_project(&h, true);
    assert!(restarted
        .control(
            &restarted_services,
            recovered.clone(),
            recovered.revision,
            "run.acceptRepair",
            &json!({}),
            h.wire.clone(),
            restarted.generation()
        )
        .await
        .is_err());
    git(&h.root, &["update-ref", "HEAD", &destination, &newer]);
    // The fixture's advanced commit changed files; restore its exact recorded tree too.
    git(&h.root, &["read-tree", "--reset", "-u", &destination]);
    let accepted = restarted
        .control(
            &restarted_services,
            recovered.clone(),
            recovered.revision,
            "run.acceptRepair",
            &json!({}),
            h.wire.clone(),
            restarted.generation(),
        )
        .await
        .unwrap();
    assert_eq!(
        accepted.landing_repairs.last().unwrap().stage,
        LandingRepairStage::Accepted
    );
    assert_eq!(
        accepted.control,
        Control::Stop,
        "acceptance must not rearm native work"
    );
    assert_eq!(
        accepted.integration.as_ref().unwrap().revision,
        completed.revision,
        "explicit retry must reuse the exact completed checkpoint"
    );
    assert!(accepted.review.is_none() && accepted.reviewed_commit.is_none());
}
