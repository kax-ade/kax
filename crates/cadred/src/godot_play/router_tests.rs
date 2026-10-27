//! Behavior checks against the real authorizer and owned fake Godot processes.
//! The fake speaks the real debugger framing; no user daemon or project is involved.
#![cfg(target_os = "macos")]

use super::*;
use crate::asset_studio::SessionWorkspaces;
use crate::plugins::ServicePlugin;
use cadre_fs::{FsAuthorizer, FsRequester, FsRootGrant, FsRootKind};
use cadre_protocol::generated::{DaemonEvent, PluginContextRef};
use std::process::Stdio;
use tempfile::TempDir;

const OWNER: &str = "test-owner";
const NATIVE: &str = "test-native";
const SESSION: &str = "test-session";
const INSTANCE: &str = "test-pane";

struct Sessions(String);
impl SessionWorkspaces for Sessions {
    fn cwd_of(&self, session: &str) -> Option<String> {
        (session == SESSION).then(|| self.0.clone())
    }
}

struct Caller<'a>(&'a str);
impl ReplyContext for Caller<'_> {
    fn connection_id(&self) -> &str {
        self.0
    }
    fn reply(&self, _: DaemonEvent) {
        panic!("answer returns the outcome directly");
    }
}

type Roles = Arc<Mutex<HashMap<String, Option<Role>>>>;

struct Harness {
    directory: TempDir,
    project: PathBuf,
    roles: Roles,
    roots: Arc<Mutex<Vec<FsRootGrant>>>,
    router: Router,
}

impl Harness {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let project = directory.path().join("project");
        let state = directory.path().join("state");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&state).unwrap();
        std::fs::write(
            project.join("project.godot"),
            "config_version=5\nconfig/name=\"Fake game\"\nrun/main_scene=\"res://main.tscn\"\n",
        )
        .unwrap();
        std::fs::write(project.join("main.tscn"), "[gd_scene format=3]\n").unwrap();
        let engine = directory.path().join("fake-godot");
        // Inspect one stable fixture before timing operations. Keeping its executable
        // path stable lets macOS reuse that first-launch check across test binaries.
        // Hard links preserve the warmed inode and each test's __file__ directory,
        // even when executable discovery canonicalizes its configured path.
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/godot_play/fixtures/fake_godot.py");
        static EXECUTABLE: std::sync::OnceLock<()> = std::sync::OnceLock::new();
        EXECUTABLE.get_or_init(|| {
            let output = cadre_process::command(&fixture)
                .arg("--fixture-warmup")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "fixture warm-up failed: {output:?}"
            );
        });
        std::fs::hard_link(fixture, &engine)
            .expect("test fixture and temp directory must share a filesystem");
        std::fs::write(
            directory.path().join("context.bin"),
            include_bytes!("codec_fixtures/context_message.bin"),
        )
        .unwrap();
        crate::paths::write_plugin_config(
            &state,
            PLUGIN_ID,
            &[("godotPath".into(), engine.to_string_lossy().into_owned())].into(),
        )
        .unwrap();

        let roles: Roles = Arc::new(Mutex::new(
            [
                (OWNER.into(), Some(Role::Owner)),
                (NATIVE.into(), Some(Role::Owner)),
                ("other-owner".into(), Some(Role::Owner)),
                ("collaborator".into(), Some(Role::Collaborator)),
                ("observer".into(), Some(Role::Observer)),
                ("no-role".into(), None),
                ("relay:machine:owner".into(), Some(Role::Owner)),
            ]
            .into(),
        ));
        let roots = Arc::new(Mutex::new(vec![FsRootGrant::new(
            "project",
            FsRootKind::Project,
            project.to_string_lossy(),
        )]));
        let fs = FsAuthorizer::new(
            {
                let roots = Arc::clone(&roots);
                Arc::new(move || roots.lock().unwrap().clone())
            },
            {
                let roles = Arc::clone(&roles);
                Arc::new(move |requester: &FsRequester| {
                    roles
                        .lock()
                        .unwrap()
                        .get(&requester.connection_id)
                        .copied()
                        .flatten()
                })
            },
        );
        let router = Router::new(
            StudioAuthorizer::new(
                Arc::new(Sessions(project.to_string_lossy().into_owned())),
                Arc::new(fs),
            ),
            state,
        );
        router.set_enabled(true);
        Self {
            directory,
            project,
            roles,
            roots,
            router,
        }
    }

    fn command(&self, method: &str, params: Value) -> PluginCall {
        PluginCall {
            r#type: PluginCall::TYPE.into(),
            context: PluginContextRef {
                machine_id: "test-machine".into(),
                session_id: Some(SESSION.into()),
                workspace_path: None,
            },
            plugin_id: PLUGIN_ID.into(),
            contribution_id: "cadre.godot-play.editor".into(),
            instance_id: Some(INSTANCE.into()),
            method: method.into(),
            params: Some(params),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
        }
    }

    async fn call(&self, caller: &str, method: &str, params: Value) -> StudioResult<Value> {
        self.router
            .answer(
                &self.command(method, params),
                &Caller(caller),
                self.router.generation(),
                None,
            )
            .await
    }

    fn project_context(&self) -> PluginContextRef {
        PluginContextRef {
            machine_id: "test-machine".into(),
            session_id: None,
            workspace_path: Some(self.project.to_string_lossy().into_owned()),
        }
    }

    async fn call_in(
        &self,
        context: &PluginContextRef,
        caller: &str,
        method: &str,
        params: Value,
    ) -> StudioResult<Value> {
        let mut call = self.command(method, params);
        call.context = context.clone();
        self.router
            .answer(&call, &Caller(caller), self.router.generation(), None)
            .await
    }

    async fn start(&self) -> Arc<Run> {
        let answer = self
            .call(OWNER, "run.start", json!({"projectId":"."}))
            .await
            .unwrap();
        let id = answer["run"]["id"].as_str().unwrap();
        self.router.0.runs.lock().unwrap().get(id).unwrap().clone()
    }

    async fn running(&self) -> Arc<Run> {
        let run = self.start().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let snapshot = run.snapshot();
                if snapshot["state"] == "running" {
                    break;
                }
                assert!(!run.finished(), "fake game failed: {snapshot}");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake game did not connect");
        run
    }

    async fn stopped(&self, run: &Run, timeout: Duration) {
        tokio::time::timeout(timeout, async {
            while !run.finished() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("owned Godot process did not stop");
        assert_eq!(run.snapshot()["state"], "stopped");
        for file in ["import.pid", "game.pid", "descendant.pid"] {
            if let Ok(pid) = std::fs::read_to_string(self.directory.path().join(file)) {
                let pid: u32 = pid.trim().parse().unwrap();
                tokio::time::timeout(Duration::from_secs(2), async {
                    while process_running(pid) {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap_or_else(|_| {
                    panic!("owned test subprocess {pid} ({file}) survived cleanup")
                });
            }
        }
    }

    fn never_probed(&self) {
        assert!(
            !self.directory.path().join("probed").exists(),
            "authorization must fail before starting the executable"
        );
        assert!(self.router.0.runs.lock().unwrap().is_empty());
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        // Failing a test must not leave its sleepers behind. These PID files are only
        // written by this fixture's owned children, never supplied by a request.
        self.router.set_enabled(false);
        for file in ["descendant.pid", "game.pid", "import.pid"] {
            if let Ok(pid) = std::fs::read_to_string(self.directory.path().join(file)) {
                if let Ok(pid) = pid.trim().parse::<u32>() {
                    let command = cadre_process::command("/bin/ps")
                        .args(["-p", &pid.to_string(), "-o", "command="])
                        .output();
                    if command.is_ok_and(|out| {
                        String::from_utf8_lossy(&out.stdout)
                            .contains(self.directory.path().to_string_lossy().as_ref())
                    }) {
                        let _ = cadre_process::command("/bin/kill")
                            .args(["-KILL", &pid.to_string()])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                }
            }
        }
    }
}

fn process_running(pid: u32) -> bool {
    let output = cadre_process::command("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "stat="])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&output.stdout);
    output.status.success() && !state.trim().is_empty() && !state.trim().starts_with('Z')
}

#[tokio::test]
async fn project_scope_lists_runs_and_hosts_a_game_without_a_session() {
    let harness = Harness::new();
    let context = harness.project_context();
    let projects = harness
        .call_in(&context, OWNER, "project.list", json!({}))
        .await
        .unwrap();
    assert_eq!(projects["projects"][0]["id"], ".");
    let scenes = harness
        .call_in(&context, OWNER, "scene.list", json!({"projectId":"."}))
        .await
        .unwrap();
    assert_eq!(scenes["scenes"][0]["path"], "res://main.tscn");
    let answer = harness
        .call_in(&context, OWNER, "run.start", json!({"projectId":"."}))
        .await
        .unwrap();
    let run = harness.router.0.runs.lock().unwrap()[answer["run"]["id"].as_str().unwrap()].clone();
    harness
        .call_in(&context, NATIVE, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while run.snapshot()["state"] != "running" {
            assert!(!run.finished(), "project game failed: {}", run.snapshot());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("project game did not publish its surface");
    let surface = harness
        .call_in(
            &context,
            NATIVE,
            "run.control",
            json!({"runId":run.id,"seq":1,"events":[]}),
        )
        .await
        .unwrap();
    assert!(surface["contextId"].as_u64().is_some_and(|id| id > 0));
    harness
        .call_in(&context, OWNER, "run.stop", json!({"runId":run.id}))
        .await
        .unwrap();
    harness.stopped(&run, Duration::from_secs(3)).await;
}

#[tokio::test]
async fn project_scope_does_not_let_a_session_run_change_machine_or_add_a_directory() {
    let harness = Harness::new();
    let run = harness.running().await;
    let original = harness
        .command("run.attach", json!({"runId":run.id}))
        .context;
    let mut other_machine = original.clone();
    other_machine.machine_id = "another-machine".into();
    let mut ambiguous = original;
    ambiguous.workspace_path = Some(harness.project.to_string_lossy().into_owned());
    for context in [other_machine, ambiguous] {
        assert!(
            harness
                .call_in(&context, NATIVE, "run.attach", json!({"runId":run.id}))
                .await
                .is_err(),
            "a run accepted a different or ambiguous scope: {context:?}"
        );
        assert!(!run.is_native(NATIVE));
    }
    harness
        .call(NATIVE, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    harness.router.on_disconnect(NATIVE);
    harness.stopped(&run, Duration::from_secs(3)).await;
}

#[tokio::test]
async fn project_scope_binds_the_exact_directory_and_revalidates_native_grants() {
    let harness = Harness::new();
    let context = harness.project_context();
    let answer = harness
        .call_in(&context, OWNER, "run.start", json!({"projectId":"."}))
        .await
        .unwrap();
    let run = harness.router.0.runs.lock().unwrap()[answer["run"]["id"].as_str().unwrap()].clone();
    let other = harness.directory.path().join("other-project");
    std::fs::create_dir(&other).unwrap();
    harness.roots.lock().unwrap().push(FsRootGrant::new(
        "other",
        FsRootKind::Project,
        other.to_string_lossy(),
    ));
    for directory in [
        other.to_string_lossy().into_owned(),
        format!("{}/.", harness.project.display()),
    ] {
        let mut changed = context.clone();
        changed.workspace_path = Some(directory);
        let error = harness
            .call_in(&changed, NATIVE, "run.attach", json!({"runId":run.id}))
            .await
            .unwrap_err();
        assert_eq!(error.denial.as_deref(), Some("wrong-instance"));
        assert!(!run.is_native(NATIVE));
    }
    // Changing from a project to a session that resolves to the same canonical
    // root is still a different identity, just as a different connection is.
    assert!(harness
        .call(NATIVE, "run.attach", json!({"runId":run.id}))
        .await
        .is_err());
    harness
        .call_in(&context, NATIVE, "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    harness.roots.lock().unwrap().clear();
    assert!(harness
        .call_in(&context, NATIVE, "run.surface", json!({"runId":run.id}))
        .await
        .is_err());
    harness.stopped(&run, Duration::from_secs(3)).await;
}

#[tokio::test]
async fn project_scope_rechecks_the_grant_after_a_slow_engine_probe() {
    let harness = Harness::new();
    std::fs::write(harness.directory.path().join("slow-probe"), "").unwrap();
    let mut command = harness.command("run.start", json!({"projectId":"."}));
    command.context = harness.project_context();
    let router = harness.router.clone();
    let pending = tokio::spawn(async move {
        router
            .answer(&command, &Caller(OWNER), router.generation(), None)
            .await
    });
    tokio::time::timeout(Duration::from_secs(6), async {
        while !harness.directory.path().join("probed").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("project call must reach executable probing");
    harness.roots.lock().unwrap().clear();
    std::fs::write(harness.directory.path().join("release-probe"), "").unwrap();
    assert!(pending.await.unwrap().is_err());
    assert!(harness.router.0.pending.lock().unwrap().is_empty());
    assert!(harness.router.0.runs.lock().unwrap().is_empty());
    for name in ["import.pid", "game.pid", "descendant.pid"] {
        assert!(!harness.directory.path().join(name).exists());
    }
}

#[tokio::test]
async fn rejects_relay_nonowners_missing_sessions_and_ungranted_workspaces_before_execution() {
    let harness = Harness::new();
    for (caller, denial) in [
        ("relay:machine:owner", "local-only"),
        ("collaborator", "owner-required"),
        ("observer", "read-only-role"),
        ("no-role", "no-role"),
    ] {
        let error = harness
            .call(caller, "run.start", json!({"projectId":"."}))
            .await
            .unwrap_err();
        assert_eq!(error.denial.as_deref(), Some(denial), "{caller}: {error:?}");
    }
    let mut command = harness.command("run.start", json!({"projectId":"."}));
    command.context.session_id = Some("unknown-session".into());
    let error = harness
        .router
        .answer(&command, &Caller(OWNER), harness.router.generation(), None)
        .await
        .unwrap_err();
    assert_eq!(error.denial.as_deref(), Some("session-unknown"));
    harness.roots.lock().unwrap().clear();
    assert!(harness
        .call(OWNER, "run.start", json!({"projectId":"."}))
        .await
        .is_err());
    harness.never_probed();
}

#[tokio::test]
async fn rejects_project_and_scene_escapes_and_does_not_read_symlinked_project_metadata() {
    let harness = Harness::new();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("private.tscn"), "[gd_scene]\n").unwrap();
    std::fs::write(
        outside.path().join("project.godot"),
        "config/name=\"OUTSIDE_SECRET\"\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(outside.path(), harness.project.join("escape")).unwrap();
    std::os::unix::fs::symlink(
        outside.path().join("private.tscn"),
        harness.project.join("escape.tscn"),
    )
    .unwrap();
    for project in ["../", "/tmp", "escape"] {
        assert!(
            harness
                .call(OWNER, "run.start", json!({"projectId":project}))
                .await
                .is_err(),
            "accepted {project}"
        );
    }
    assert!(harness
        .call(
            OWNER,
            "run.start",
            json!({"projectId":".","scenePath":"res://escape.tscn"})
        )
        .await
        .is_err());
    std::fs::remove_file(harness.project.join("project.godot")).unwrap();
    std::os::unix::fs::symlink(
        outside.path().join("project.godot"),
        harness.project.join("project.godot"),
    )
    .unwrap();
    if let Ok(value) = harness.call(OWNER, "project.list", json!({})).await {
        assert!(
            !value.to_string().contains("OUTSIDE_SECRET"),
            "discovery disclosed an ungranted file"
        );
    }
    assert!(harness
        .call(OWNER, "scene.list", json!({"projectId":"."}))
        .await
        .is_err());
    harness.never_probed();
}

#[tokio::test]
async fn starts_one_child_per_tab_and_stop_reaps_its_process_group() {
    let harness = Harness::new();
    let run = harness.running().await;
    assert_eq!(
        harness
            .call(OWNER, "run.start", json!({"projectId":"."}))
            .await
            .unwrap_err()
            .code,
        "ALREADY_RUNNING"
    );
    assert_eq!(harness.router.0.runs.lock().unwrap().len(), 1);
    let response = tokio::time::timeout(
        Duration::from_secs(4),
        harness.call(OWNER, "run.stop", json!({"runId":run.id})),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response["run"]["state"], "stopped");
    harness.stopped(&run, Duration::from_secs(1)).await;
    // Idempotent stop answers after the process has already been reaped.
    assert!(harness
        .call(OWNER, "run.stop", json!({"runId":run.id}))
        .await
        .is_ok());
}

#[tokio::test]
async fn disable_cancels_the_child_and_old_enable_generations_cannot_restart_it() {
    let harness = Harness::new();
    let run = harness.running().await;
    let generation = harness.router.generation();
    harness.router.set_enabled(false);
    harness.stopped(&run, Duration::from_secs(4)).await;
    harness.router.set_enabled(true);
    let command = harness.command("run.start", json!({"projectId":"."}));
    let error = harness
        .router
        .answer(&command, &Caller(OWNER), generation, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "PLUGIN_DISABLED");
    assert!(harness
        .call(NATIVE, "run.attach", json!({"runId":run.id}))
        .await
        .is_err());
}

#[tokio::test]
async fn native_attachment_is_exclusive_and_either_owning_connection_disconnect_stops_the_child() {
    for disconnected in [OWNER, NATIVE] {
        let harness = Harness::new();
        let run = harness.running().await;
        let surface = harness
            .call(NATIVE, "run.attach", json!({"runId":run.id}))
            .await
            .unwrap();
        assert_eq!(surface["contextId"], 1234567);
        assert!(harness
            .call("other-owner", "run.attach", json!({"runId":run.id}))
            .await
            .is_err());
        assert!(harness
            .call("other-owner", "run.surface", json!({"runId":run.id}))
            .await
            .is_err());
        assert!(harness
            .call(NATIVE, "run.poll", json!({"runId":run.id}))
            .await
            .is_err());
        harness.router.on_disconnect("unrelated-connection");
        assert!(!run.finished());
        harness.router.on_disconnect(disconnected);
        harness.stopped(&run, Duration::from_secs(4)).await;
    }
}

#[tokio::test]
async fn every_owner_and_native_call_revalidates_roles_and_workspace_grants() {
    for revoked in [OWNER, NATIVE, "workspace"] {
        let harness = Harness::new();
        let run = harness.running().await;
        harness
            .call(NATIVE, "run.attach", json!({"runId":run.id}))
            .await
            .unwrap();
        let (caller, method) = if revoked == NATIVE {
            (NATIVE, "run.surface")
        } else {
            (OWNER, "run.poll")
        };
        if revoked == "workspace" {
            harness.roots.lock().unwrap().clear();
        } else {
            harness
                .roles
                .lock()
                .unwrap()
                .insert(revoked.into(), Some(Role::Observer));
        }
        assert!(harness
            .call(caller, method, json!({"runId":run.id}))
            .await
            .is_err());
        harness.stopped(&run, Duration::from_secs(4)).await;
    }
}

#[tokio::test]
async fn stopping_during_import_kills_and_reaps_the_importer() {
    let harness = Harness::new();
    std::fs::write(harness.directory.path().join("hang-import"), "1").unwrap();
    let run = harness.start().await;
    tokio::time::timeout(Duration::from_secs(4), async {
        while !harness.directory.path().join("import.pid").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::timeout(
        Duration::from_secs(4),
        harness.call(OWNER, "run.stop", json!({"runId":run.id})),
    )
    .await
    .unwrap()
    .unwrap();
    harness.stopped(&run, Duration::from_secs(1)).await;
    assert!(!harness.directory.path().join("game.pid").exists());
}

#[tokio::test]
async fn orphaned_game_expires_without_a_ui_cleanup_message() {
    let harness = Harness::new();
    let run = harness.running().await;
    // Read snapshots directly: a run.poll would renew the production ten-second lease.
    harness.stopped(&run, Duration::from_secs(13)).await;
}

#[tokio::test]
async fn natural_exit_and_crash_reap_descendants_and_allow_a_fresh_run() {
    for code in [0, 7] {
        let harness = Harness::new();
        std::fs::write(
            harness.directory.path().join("exit-before-connect"),
            code.to_string(),
        )
        .unwrap();
        let run = harness.start().await;
        tokio::time::timeout(Duration::from_secs(4), async {
            while !run.finished() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            run.snapshot()["state"],
            if code == 0 { "exited" } else { "failed" }
        );
        assert_eq!(run.snapshot()["exitCode"], code);
        let descendant = std::fs::read_to_string(harness.directory.path().join("descendant.pid"))
            .unwrap()
            .parse::<u32>()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while process_running(descendant) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("natural exit left the owned descendant running");
        std::fs::remove_file(harness.directory.path().join("exit-before-connect")).unwrap();
        let next = harness.running().await;
        assert_ne!(next.id, run.id);
        harness
            .call(OWNER, "run.stop", json!({"runId":next.id}))
            .await
            .unwrap();
        harness.stopped(&next, Duration::from_secs(2)).await;
    }
}

#[tokio::test]
async fn debugger_eof_during_normal_exit_preserves_the_exit_status() {
    let harness = Harness::new();
    let run = harness.running().await;
    std::fs::write(harness.directory.path().join("exit-connected"), "0").unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        while !run.finished() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(run.snapshot()["state"], "exited");
    assert_eq!(run.snapshot()["exitCode"], 0);
}

#[tokio::test]
async fn a_disconnect_before_the_authorized_future_is_polled_prevents_execution() {
    struct Replies(Arc<Mutex<Vec<DaemonEvent>>>);
    impl ReplyContext for Replies {
        fn connection_id(&self) -> &str {
            OWNER
        }
        fn reply(&self, event: DaemonEvent) {
            self.0.lock().unwrap().push(event);
        }
    }
    let harness = Harness::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let future = harness.router.handle_authorized(
        harness.command("run.start", json!({"projectId":"."})),
        Arc::new(Replies(Arc::clone(&events))),
        harness.router.generation(),
    );
    harness.router.on_disconnect(OWNER);
    future.await;
    let replies = events.lock().unwrap();
    let [DaemonEvent::PluginResult(reply)] = replies.as_slice() else {
        panic!("expected one plugin result: {replies:?}");
    };
    let result = reply.result.as_ref().unwrap();
    assert_eq!(
        result["ok"], false,
        "a queued start must be refused after disconnect: {result}"
    );
    assert_eq!(result["error"]["code"], "CONNECTION_CLOSED");
    harness.never_probed();
}

#[tokio::test]
async fn review_regression_a_late_native_attach_cannot_bind_a_dead_connection() {
    struct Replies(Arc<Mutex<Vec<DaemonEvent>>>);
    impl ReplyContext for Replies {
        fn connection_id(&self) -> &str {
            NATIVE
        }
        fn reply(&self, event: DaemonEvent) {
            self.0.lock().unwrap().push(event);
        }
    }
    let harness = Harness::new();
    let run = harness.running().await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let future = harness.router.handle_authorized(
        harness.command("run.attach", json!({"runId":run.id})),
        Arc::new(Replies(Arc::clone(&events))),
        harness.router.generation(),
    );
    harness.router.on_disconnect(NATIVE);
    future.await;
    // A block rather than an explicit `drop`: clippy's `await_holding_lock` does not see a
    // `drop()` of the guard, and the guard must be gone before the `.await` below either way.
    {
        let replies = events.lock().unwrap();
        let [DaemonEvent::PluginResult(reply)] = replies.as_slice() else {
            panic!("expected one plugin result: {replies:?}");
        };
        let result = reply.result.as_ref().unwrap();
        assert_eq!(
            result["ok"], false,
            "a disconnected native attach must be refused: {result}"
        );
        assert!(
            !run.is_native(NATIVE),
            "the disconnected connection must never own the native surface"
        );
    }
    // A refused pending attach has acquired no surface. A new authorized native
    // connection can still host this owner-controlled game instead of being locked out.
    harness
        .call("other-owner", "run.attach", json!({"runId":run.id}))
        .await
        .unwrap();
    harness.router.on_disconnect("other-owner");
    harness.stopped(&run, Duration::from_secs(3)).await;
}

#[tokio::test]
async fn review_regression_surface_overflow_reaps_instead_of_dropping_release() {
    let harness = Harness::new();
    let capture =
        codec::encode_message("game_view:mouse_set_mode", &[codec::Variant::Int(2)], 1).unwrap();
    let release =
        codec::encode_message("game_view:mouse_set_mode", &[codec::Variant::Int(0)], 1).unwrap();
    let mut flood = capture.repeat(128);
    flood.extend(release);
    std::fs::write(harness.directory.path().join("surface-flood.bin"), flood).unwrap();
    let run = harness.start().await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !run.finished() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("overflow must terminate the game, not silently discard mouse release");
    assert_eq!(run.snapshot()["state"], "failed");
    assert!(run.snapshot()["error"].as_str().unwrap().contains("queue"));
    for file in ["game.pid", "descendant.pid"] {
        let pid = std::fs::read_to_string(harness.directory.path().join(file))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while process_running(pid) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("overflow left {file} alive"));
    }
}

#[tokio::test]
async fn review_regression_relative_engine_paths_are_resolved_before_project_chdir() {
    let harness = Harness::new();
    let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
    let engine = harness
        .directory
        .path()
        .join("fake-godot")
        .canonicalize()
        .unwrap();
    let parents = cwd
        .components()
        .filter(|component| matches!(component, std::path::Component::Normal(_)))
        .count();
    let relative = format!(
        "{}{}",
        "../".repeat(parents),
        engine.strip_prefix("/").unwrap().display()
    );
    assert!(!std::path::Path::new(&relative).is_absolute());
    crate::paths::write_plugin_config(
        &harness.router.0.state_dir,
        PLUGIN_ID,
        &[("godotPath".to_owned(), relative)].into(),
    )
    .unwrap();
    let status = harness.call(OWNER, "status", json!({})).await.unwrap();
    assert_eq!(status["available"], true, "{status}");
    let resolved = std::path::Path::new(status["executable"].as_str().unwrap());
    assert!(
        resolved.is_absolute(),
        "the probed executable must survive changing cwd: {status}"
    );
    assert_eq!(resolved, engine);
    let run = harness.running().await;
    run.stop().await;
    harness.stopped(&run, Duration::from_secs(3)).await;
}

#[tokio::test]
async fn review_regression_export_templates_are_refused_even_when_help_lists_editor() {
    let harness = Harness::new();
    std::fs::write(harness.directory.path().join("template-help"), "").unwrap();
    let status = harness.call(OWNER, "status", json!({})).await.unwrap();
    assert_eq!(
        status["available"], false,
        "the current-build legend must identify the editor: {status}"
    );
    assert!(harness
        .call(OWNER, "run.start", json!({"projectId":"."}))
        .await
        .is_err());
    assert!(harness.router.0.runs.lock().unwrap().is_empty());
    for file in ["import.pid", "game.pid", "descendant.pid"] {
        assert!(
            !harness.directory.path().join(file).exists(),
            "export template admission spawned {file}"
        );
    }
}

#[tokio::test]
async fn a_slow_engine_probe_cannot_start_after_disconnect_or_authorization_revocation() {
    for change in ["disconnect", "role", "workspace"] {
        let harness = Harness::new();
        std::fs::write(harness.directory.path().join("slow-probe"), "").unwrap();
        let router = harness.router.clone();
        let call = harness.command("run.start", json!({"projectId":"."}));
        let starting = tokio::spawn(async move {
            router
                .answer(&call, &Caller(OWNER), router.generation(), None)
                .await
        });
        let probing = tokio::time::timeout(Duration::from_secs(6), async {
            while !harness.directory.path().join("probed").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        if probing.is_err() {
            panic!(
                "fixture must enter version probing; outcome: {:?}",
                tokio::time::timeout(Duration::from_secs(1), starting).await
            );
        }
        match change {
            "disconnect" => harness.router.on_disconnect(OWNER),
            "role" => {
                harness
                    .roles
                    .lock()
                    .unwrap()
                    .insert(OWNER.into(), Some(Role::Observer));
            }
            "workspace" => harness.roots.lock().unwrap().clear(),
            _ => unreachable!(),
        }
        std::fs::write(harness.directory.path().join("release-probe"), "").unwrap();
        let result = tokio::time::timeout(Duration::from_secs(3), starting)
            .await
            .unwrap()
            .unwrap();
        assert!(
            result.is_err(),
            "{change} during version probe must refuse run.start: {result:?}"
        );
        assert!(
            harness.router.0.pending.lock().unwrap().is_empty(),
            "completed starts must release their pending cancellation slot"
        );
        assert!(
            harness.router.0.runs.lock().unwrap().is_empty(),
            "{change} must not leave a run"
        );
        for file in ["import.pid", "game.pid", "descendant.pid"] {
            assert!(
                !harness.directory.path().join(file).exists(),
                "{change} must not spawn {file}"
            );
        }
    }
}
