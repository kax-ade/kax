use super::*;
use std::os::unix::fs::PermissionsExt;

impl Fixture {
    fn build_tool(&self, script: &str) {
        let tools = self.temp.path().join("tools");
        std::fs::create_dir_all(&tools).unwrap();
        let executable = tools.join("npm");
        std::fs::write(&executable, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(
            self.root.join("package.json"),
            r#"{"scripts":{"build":"fixture build"}}"#,
        )
        .unwrap();
        *self.router.0.build_path.lock().unwrap() = Some(tools.into_os_string());
    }
    async fn prepare_build(&self) -> Value {
        self.call(
            &self.owner,
            "build.prepare",
            json!({"directory":"dist","entry":"index.html"}),
        )
        .await
        .unwrap()
    }
    async fn native_build(&self, quote: &Value) -> Value {
        self.call(
            &Caller::native(),
            "build.start",
            json!({"runId":quote["token"]}),
        )
        .await
        .unwrap()
    }
    fn build_job(&self, quote: &Value) -> Arc<crate::web_preview::package_build::Job> {
        self.router.0.builds.lock().unwrap().jobs[quote["token"].as_str().unwrap()].clone()
    }
    async fn build_terminal(&self, quote: &Value) -> Value {
        tokio::time::timeout(Duration::from_secs(5), self.wait_for_build_terminal(quote))
            .await
            .unwrap()
    }
    async fn wait_for_build_terminal(&self, quote: &Value) -> Value {
        loop {
            let answer = self
                .call(&self.owner, "build.poll", json!({"buildId":quote["token"]}))
                .await
                .unwrap();
            if ["ready", "failed", "cancelled", "uncertain"]
                .contains(&answer["build"]["state"].as_str().unwrap())
            {
                return answer;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    async fn build_entered(&self) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !self.root.join("entered").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn build_inspection_runs_nothing_and_only_native_owner_can_consume_its_quote_once() {
    let fixture = Fixture::new();
    fixture.build_tool("echo entered > entered; echo '<p>new built game</p>' > dist/index.html");
    let quote = fixture.prepare_build().await;
    assert_eq!(quote["plan"]["command"], "npm run build");
    assert_eq!(quote["plan"]["script"], "fixture build");
    assert!(!fixture.root.join("entered").exists());
    assert_eq!(
        fixture
            .call(
                &fixture.owner,
                "build.start",
                json!({"runId":quote["token"]})
            )
            .await
            .unwrap_err()
            .denial
            .as_deref(),
        Some("native-required")
    );
    let mut untrusted = Caller::native();
    untrusted.connection = "untrusted-native".into();
    assert!(fixture
        .call(&untrusted, "build.start", json!({"runId":quote["token"]}))
        .await
        .is_err());
    let mut other = fixture.command("build.start", json!({"runId":quote["token"]}));
    other.contribution_id = "cadre.game-preview.service".into();
    other.instance_id = Some("another-tab".into());
    let admission = Admission::new(fixture.router.0.clone(), "native");
    assert!(fixture
        .router
        .answer(
            &other,
            &Caller::native(),
            fixture.router.generation(),
            &admission
        )
        .await
        .is_err());
    fixture.native_build(&quote).await;
    assert_eq!(
        fixture.build_terminal(&quote).await["build"]["state"],
        "ready"
    );
    assert!(fixture
        .call(
            &Caller::native(),
            "build.start",
            json!({"runId":quote["token"]})
        )
        .await
        .is_err());
}

#[tokio::test]
async fn cancellation_cannot_be_overwritten_by_ready_finalization() {
    let fixture = Fixture::new();
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    assert_eq!(
        fixture.build_terminal(&quote).await["build"]["state"],
        "ready"
    );
    let job = fixture.build_job(&quote);
    let capture = job.progress.lock().unwrap().capture.take().unwrap();
    job.cancel();
    // Model cancellation after the worker's last lifecycle check but before
    // it stores a successful capture. Finalization must check under its lock.
    job.finish("ready", None, Some(0), Some(capture));
    {
        let progress = job.progress.lock().unwrap();
        assert_eq!(progress.state, "cancelled");
        assert!(progress.capture.is_none());
    }

    let fixture = Fixture::new();
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    fixture.build_terminal(&quote).await;
    let job = fixture.build_job(&quote);
    // A ready build has no remaining worker to clean its private capture.
    job.cancel();
    let progress = job.progress.lock().unwrap();
    assert_eq!(progress.state, "cancelled");
    assert!(progress.capture.is_none());
}

#[tokio::test]
async fn build_holds_writer_fence_through_capture_and_publishes_the_frozen_success_only() {
    struct ReleaseCapture(Arc<Pause>);
    impl Drop for ReleaseCapture {
        fn drop(&mut self) {
            self.0.proceed.notify_one();
        }
    }

    let fixture = Fixture::new();
    let old = fixture.start().await;
    let old_run = fixture.run(&old);
    fixture.build_tool("echo entered > entered; echo '<p>frozen built game</p>' > dist/index.html");
    let quote = fixture.prepare_build().await;
    let barrier = Arc::new(Pause::default());
    let release_capture = ReleaseCapture(barrier.clone());
    *fixture.router.0.before_build_capture.lock().unwrap() = Some(barrier.clone());
    fixture.native_build(&quote).await;
    let capture = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::select! {
            () = barrier.entered.notified() => Ok(()),
            terminal = fixture.wait_for_build_terminal(&quote) => {
                Err(format!("the build finished before capture: {}", terminal["build"]))
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err("the build did not reach the capture barrier".to_owned()));
    if let Err(error) = capture {
        drop(release_capture);
        let terminal = tokio::time::timeout(
            Duration::from_secs(5),
            fixture.wait_for_build_terminal(&quote),
        )
        .await;
        panic!("{error}; build after barrier release: {terminal:?}");
    }
    let preview_active = old_run.active();
    let writer_blocked = fixture
        .manager
        .exclusive_worktree(&fixture.root)
        .await
        .is_err();
    let exit_observed = fixture
        .build_job(&quote)
        .exit_observed
        .load(Ordering::SeqCst);
    // Always release the blocking fixture before assertions, including during
    // guard falsification, so a failed assertion cannot strand runtime teardown.
    drop(release_capture);
    let terminal = fixture.build_terminal(&quote).await;
    assert!(preview_active);
    assert!(writer_blocked);
    assert!(exit_observed);
    assert_eq!(terminal["build"]["state"], "ready");
    assert!(fixture
        .manager
        .exclusive_worktree(&fixture.root)
        .await
        .is_ok());
    assert!(old_run.active());
    std::fs::write(
        fixture.root.join("dist/index.html"),
        "<p>later uncaptured edit</p>",
    )
    .unwrap();
    let answer = fixture
        .call(
            &fixture.owner,
            "build.finish",
            json!({"buildId":quote["token"],"replaceRunId":old_run.id}),
        )
        .await
        .unwrap();
    assert!(!old_run.active());
    assert_ne!(answer["run"]["id"], quote["token"]);
    let run = fixture.run(&answer);
    let url = run
        .preview
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .url()
        .to_owned();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let url = url::Url::parse(&url).unwrap();
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", url.port().unwrap()))
        .await
        .unwrap();
    socket
        .write_all(
            format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                url.path(),
                url.port().unwrap()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), socket.read_to_end(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    let response = String::from_utf8_lossy(&bytes);
    assert!(response.contains("frozen built game"));
    assert!(!response.contains("later uncaptured edit"));
    run.stop().await;
}

#[tokio::test]
async fn build_refuses_manifest_lock_tool_changes_and_live_writer_before_execution() {
    for change in ["manifest", "lock", "tool", "writer"] {
        let fixture = Fixture::new();
        fixture.build_tool("echo entered > entered; exit 0");
        let quote = fixture.prepare_build().await;
        let fence = if change == "writer" {
            Some(
                fixture
                    .manager
                    .exclusive_worktree(&fixture.root)
                    .await
                    .unwrap(),
            )
        } else {
            None
        };
        match change {
            "manifest" => std::fs::write(
                fixture.root.join("package.json"),
                r#"{"scripts":{"build":"changed"}}"#,
            )
            .unwrap(),
            "lock" => std::fs::write(fixture.root.join("package-lock.json"), "changed").unwrap(),
            "tool" => std::fs::write(
                fixture.temp.path().join("tools/npm"),
                "#!/bin/sh\necho unexpected > entered\n",
            )
            .unwrap(),
            _ => {}
        }
        fixture.native_build(&quote).await;
        assert_eq!(
            fixture.build_terminal(&quote).await["build"]["state"],
            "failed",
            "{change}"
        );
        assert!(!fixture.root.join("entered").exists(), "{change}");
        drop(fence);
    }
}

#[tokio::test]
async fn failed_or_unsafe_output_build_keeps_the_original_player() {
    for script in [
        "echo failure >&2; exit 12",
        "/bin/rm dist/index.html; /bin/ln -s /etc/passwd dist/index.html; exit 0",
    ] {
        let fixture = Fixture::new();
        let old = fixture.start().await;
        let old_run = fixture.run(&old);
        fixture.build_tool(script);
        let quote = fixture.prepare_build().await;
        fixture.native_build(&quote).await;
        let terminal = fixture.build_terminal(&quote).await;
        assert_eq!(terminal["build"]["state"], "failed");
        assert!(old_run.active());
        assert!(fixture
            .call(
                &fixture.owner,
                "build.finish",
                json!({"buildId":quote["token"],"replaceRunId":old_run.id})
            )
            .await
            .is_err());
        assert!(old_run.active());
        old_run.stop().await;
    }
}

#[tokio::test]
async fn cancel_disconnect_disable_and_role_loss_reap_before_releasing_build_custody() {
    for reason in ["cancel", "disconnect", "disable", "role"] {
        let fixture = Fixture::new();
        fixture
            .build_tool("echo entered > entered; (/bin/sleep 1; echo late > late) & /bin/sleep 30");
        let quote = fixture.prepare_build().await;
        fixture.native_build(&quote).await;
        fixture.build_entered().await;
        let job = fixture.build_job(&quote);
        assert!(fixture
            .manager
            .exclusive_worktree(&fixture.root)
            .await
            .is_err());
        match reason {
            "cancel" => {
                fixture
                    .call(
                        &fixture.owner,
                        "build.cancel",
                        json!({"buildId":quote["token"]}),
                    )
                    .await
                    .unwrap();
            }
            "disconnect" => fixture.router.on_disconnect("owner"),
            "disable" => fixture.router.set_enabled(false),
            "role" => *fixture.role.lock().unwrap() = Some(Role::Collaborator),
            _ => unreachable!(),
        }
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Ok(fence) = fixture.manager.exclusive_worktree(&fixture.root).await {
                    drop(fence);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(job.exit_observed.load(Ordering::SeqCst), "{reason}");
        assert_eq!(job.progress.lock().unwrap().state, "cancelled", "{reason}");
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert!(!fixture.root.join("late").exists(), "{reason}");
    }
}

#[tokio::test]
async fn stale_finish_after_listener_creation_cannot_replace_the_old_player() {
    let fixture = Arc::new(Fixture::new());
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let old = fixture.start().await;
    let old_run = fixture.run(&old);
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    assert_eq!(
        fixture.build_terminal(&quote).await["build"]["state"],
        "ready"
    );
    let barrier = Arc::new(Pause::default());
    *fixture.router.0.after_listener.lock().unwrap() = Some(barrier.clone());
    let task_fixture = fixture.clone();
    let old_id = old_run.id.clone();
    let token = quote["token"].clone();
    let task = tokio::spawn(async move {
        task_fixture
            .call(
                &task_fixture.owner,
                "build.finish",
                json!({"buildId":token,"replaceRunId":old_id}),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), barrier.entered.notified())
        .await
        .unwrap();
    fixture
        .call(
            &fixture.owner,
            "build.cancel",
            json!({"buildId":quote["token"]}),
        )
        .await
        .unwrap();
    barrier.proceed.notify_one();
    assert!(task.await.unwrap().is_err());
    assert!(old_run.active());
    old_run.stop().await;
}

#[tokio::test]
async fn concurrent_finish_cannot_finalize_another_publication_and_late_cancel_stops_its_run() {
    let fixture = Arc::new(Fixture::new());
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let old = fixture.start().await;
    let old_run = fixture.run(&old);
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    fixture.build_terminal(&quote).await;
    let barrier = Arc::new(Pause::default());
    *fixture.router.0.after_listener.lock().unwrap() = Some(barrier.clone());
    let task_fixture = fixture.clone();
    let token = quote["token"].clone();
    let old_id = old_run.id.clone();
    let task = tokio::spawn(async move {
        task_fixture
            .call(
                &task_fixture.owner,
                "build.finish",
                json!({"buildId":token,"replaceRunId":old_id}),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), barrier.entered.notified())
        .await
        .unwrap();
    assert!(fixture
        .call(
            &fixture.owner,
            "build.finish",
            json!({"buildId":quote["token"],"replaceRunId":old_run.id})
        )
        .await
        .is_err());
    assert_eq!(
        fixture.build_job(&quote).progress.lock().unwrap().state,
        "publishing"
    );
    assert!(fixture
        .build_job(&quote)
        .progress
        .lock()
        .unwrap()
        .finished
        .is_none());
    fixture.router.0.builds.lock().unwrap().prune();
    assert!(fixture
        .router
        .0
        .builds
        .lock()
        .unwrap()
        .jobs
        .contains_key(quote["token"].as_str().unwrap()));
    barrier.proceed.notify_one();
    let published = task.await.unwrap().unwrap();
    let run = fixture.run(&published);
    assert!(run.active());
    fixture
        .call(
            &fixture.owner,
            "build.cancel",
            json!({"buildId":quote["token"]}),
        )
        .await
        .unwrap();
    assert!(!run.active());
}

#[tokio::test]
async fn finish_refuses_a_changed_player_without_stopping_its_replacement() {
    let fixture = Fixture::new();
    let old = fixture.start().await;
    let old_run = fixture.run(&old);
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    fixture.build_terminal(&quote).await;
    old_run.stop().await;
    let replacement = fixture.start().await;
    let replacement = fixture.run(&replacement);
    let error = fixture
        .call(
            &fixture.owner,
            "build.finish",
            json!({
                "buildId":quote["token"],"replaceRunId":old_run.id
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "BUILD_PLAYER_CHANGED");
    assert!(replacement.active());
    replacement.stop().await;
}

#[tokio::test]
async fn dropped_finish_has_terminal_cleanup_and_preserves_the_previous_player() {
    let fixture = Arc::new(Fixture::new());
    fixture.build_tool("echo '<p>built game</p>' > dist/index.html");
    let old = fixture.start().await;
    let old_run = fixture.run(&old);
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    fixture.build_terminal(&quote).await;
    let barrier = Arc::new(Pause::default());
    *fixture.router.0.after_listener.lock().unwrap() = Some(barrier.clone());
    let task_fixture = fixture.clone();
    let token = quote["token"].clone();
    let old_id = old_run.id.clone();
    let task = tokio::spawn(async move {
        task_fixture
            .call(
                &task_fixture.owner,
                "build.finish",
                json!({"buildId":token,"replaceRunId":old_id}),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), barrier.entered.notified())
        .await
        .unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        fixture.build_job(&quote).progress.lock().unwrap().state,
        "failed"
    );
    assert!(old_run.active());
    old_run.stop().await;
}

#[tokio::test]
async fn quote_registry_is_bounded_expired_and_cancelled_quotes_cannot_execute() {
    let fixture = Fixture::new();
    fixture.build_tool("echo unexpected > entered");
    let quote = fixture.prepare_build().await;
    fixture
        .call(
            &fixture.owner,
            "build.cancel",
            json!({"buildId":quote["token"]}),
        )
        .await
        .unwrap();
    assert!(fixture
        .call(
            &Caller::native(),
            "build.start",
            json!({"runId":quote["token"]})
        )
        .await
        .is_err());
    for _ in 0..16 {
        fixture.prepare_build().await;
    }
    assert_eq!(
        fixture
            .call(
                &fixture.owner,
                "build.prepare",
                json!({"directory":"dist","entry":"index.html"})
            )
            .await
            .unwrap_err()
            .code,
        "BUILD_BUSY"
    );
    {
        let mut registry = fixture.router.0.builds.lock().unwrap();
        for quote in registry.quotes.values_mut() {
            quote.created = Instant::now() - Duration::from_secs(61);
        }
    }
    fixture.prepare_build().await;
    assert_eq!(fixture.router.0.builds.lock().unwrap().quotes.len(), 1);
    assert!(!fixture.root.join("entered").exists());
}

#[tokio::test]
#[ignore = "requires the installed frontend Vite and a local Node/npm; exercised explicitly"]
async fn native_build_installed_vite_fixture() {
    let fixture = Fixture::new();
    let vite = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/client/node_modules/vite/bin/vite.js")
        .canonicalize()
        .expect("install frontend dependencies before the explicit Vite proof");
    assert!(!vite.to_string_lossy().contains('\''));
    let package = json!({"scripts":{"build":format!("node '{}' build",vite.display())}});
    std::fs::write(
        fixture.root.join("package.json"),
        serde_json::to_vec(&package).unwrap(),
    )
    .unwrap();
    std::fs::write(
        fixture.root.join("vite.config.mjs"),
        "export default {base: './'};\n",
    )
    .unwrap();
    std::fs::write(
        fixture.root.join("index.html"),
        "<div id='app'></div><script type='module' src='/main.ts'></script>",
    )
    .unwrap();
    std::fs::write(fixture.root.join("main.ts"),"const value: number = 41; document.getElementById('app')!.textContent = `Built TypeScript ${value + 1}`;").unwrap();
    let quote = fixture.prepare_build().await;
    fixture.native_build(&quote).await;
    let terminal = fixture.build_terminal(&quote).await;
    assert_eq!(terminal["build"]["state"], "ready", "{terminal}");
    let published = fixture
        .call(
            &fixture.owner,
            "build.finish",
            json!({"buildId":quote["token"],"replaceRunId":null}),
        )
        .await
        .unwrap();
    let run = fixture.run(&published);
    assert!(run.info.files >= 2);
    let html = std::fs::read_to_string(fixture.root.join("dist/index.html")).unwrap();
    assert!(html.contains("./assets/"));
    run.stop().await;
}
