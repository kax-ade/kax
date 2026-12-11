//! Real Windows ConPTY tests using the shipped `kax` supervisor. These are compiled only on
//! Windows and execute there; cross-compilation or browser fixtures are not runtime evidence.
#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use kax_adapter::pty::shell::{spawn_shell_command_with_host, SpawnShellOptions};
use kax_adapter::pty::ShellHandle;

const HOST: &str = env!("CARGO_BIN_EXE_kax");

/// Serialize live Windows ConPTY + PowerShell tests so hosted 4-vCPU runners do not stall when
/// multiple `conhost.exe` + `powershell.exe` sessions contend simultaneously.
static CONPTY_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn powershell() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe")
}

fn quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "''"))
}

struct Running {
    handle: ShellHandle,
    output: Arc<Mutex<Vec<u8>>>,
    _subscription: kax_adapter::types::Subscription,
}
impl Running {
    fn start(cwd: &Path, shell: Option<String>, command: &str) -> Self {
        let options = SpawnShellOptions {
            cwd: cwd.to_string_lossy().into_owned(),
            cols: 100,
            rows: 30,
            shell,
            env: None,
        };
        Self::start_with_options(options, command)
    }
    fn start_with_options(options: SpawnShellOptions, command: &str) -> Self {
        let handle = spawn_shell_command_with_host(&options, command, Path::new(HOST)).unwrap();
        let output = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&output);
        let subscription = handle.channel().on_data(Box::new(move |data| {
            captured.lock().unwrap().extend_from_slice(data);
        }));
        Self {
            handle,
            output,
            _subscription: subscription,
        }
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.output.lock().unwrap()).into_owned()
    }
    async fn contains(&self, expected: &str) {
        tokio::time::timeout(Duration::from_secs(60), async {
            while !self.text().contains(expected) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("missing {expected:?}: {}", self.text()));
    }
    async fn exit(&self) -> u32 {
        let status = tokio::time::timeout(Duration::from_secs(60), self.handle.wait())
            .await
            .unwrap_or_else(|_| panic!("command/drain did not finish: {}", self.text()));
        assert!(!status.is_synthetic(), "{status:?}");
        status.exit_code
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        self.handle.close(true);
    }
}

#[tokio::test]
async fn powershell_preserves_exact_text_exit_code_cwd_and_final_output_after_a_large_drain() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let cwd_marker = "KAX-WORKING-DIRECTORY";
    std::fs::write(dir.path().join("cwd-proof.txt"), cwd_marker).unwrap();
    let command = "Get-Content -LiteralPath 'cwd-proof.txt'; Write-Output 'quotes & | > % ! 雪'; 1..10000 | ForEach-Object { Write-Output ('line:' + $_) }; Write-Output 'FINAL-DRAIN-MARKER'; exit 23";
    let run = Running::start(dir.path(), Some(powershell()), command);
    let code = run.exit().await;
    let text = run.text();
    assert_eq!(code, 23, "unexpected exit {code}; output:\n{text}");
    assert!(text.contains("quotes & | > % ! 雪"), "{text}");
    assert!(text.contains("FINAL-DRAIN-MARKER"));
    assert!(
        text.contains(cwd_marker),
        "PowerShell did not read the working directory fixture"
    );
    // A completed command must not become paused again while the console is being closed.
    assert!(!run.handle.channel().pause());
}

#[tokio::test]
async fn powershell_accepts_input_and_a_live_resize_through_the_same_pty() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let run = Running::start(dir.path(), Some(powershell()), "Write-Output 'INPUT-READY'; $line = [Console]::ReadLine(); Write-Output ('input:' + $line); exit 0");
    run.contains("INPUT-READY").await;
    assert!(run.handle.channel().resize(121, 41));
    assert_eq!(
        (run.handle.channel().cols(), run.handle.channel().rows()),
        (121, 41)
    );
    assert!(run.handle.channel().write(b"Kax-input\r"));
    assert_eq!(run.exit().await, 0);
    assert!(run.text().contains("input:Kax-input"));
}

#[tokio::test]
async fn installed_git_bash_or_system_fallback_runs_a_single_command() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let run = Running::start(dir.path(), None, "echo DEFAULT-SHELL-READY; exit 7");
    assert_eq!(run.exit().await, 7);
    assert!(run.text().contains("DEFAULT-SHELL-READY"));
    assert!(Path::new(&run.handle.shell).is_absolute());
}

#[tokio::test]
async fn git_bash_login_cwd_guard_preserves_the_bound_working_folder() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let candidates = [
        std::env::var_os("ProgramFiles").map(|root| PathBuf::from(root).join("Git/bin/bash.exe")),
        std::env::var_os("LOCALAPPDATA")
            .map(|root| PathBuf::from(root).join("Programs/Git/bin/bash.exe")),
    ];
    let Some(shell) = candidates.into_iter().flatten().find(|path| path.is_file()) else {
        eprintln!("SKIPPED Git Bash login cwd fixture: Git Bash is not installed");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let cwd = dir.path().join("project");
    std::fs::create_dir(&home).unwrap();
    std::fs::create_dir(&cwd).unwrap();
    std::fs::write(
        home.join(".bash_profile"),
        "printf '%s\\n' PROFILE-CWD-GUARD\nif [ -z \"$CHERE_INVOKING\" ]; then cd \"$HOME\"; fi\n",
    )
    .unwrap();
    let source = std::env::vars().collect();
    let mut env = kax_adapter::pty::shell::shell_child_env(
        &source,
        kax_adapter::path_search::Platform::Windows,
        "xterm-256color",
    );
    env.insert("HOME".into(), home.to_string_lossy().into_owned());
    let run = Running::start_with_options(
        SpawnShellOptions {
            cwd: cwd.to_string_lossy().into_owned(),
            cols: 100,
            rows: 30,
            shell: Some(shell.to_string_lossy().into_owned()),
            env: Some(env),
        },
        "pwd -W; exit 7",
    );
    assert_eq!(run.exit().await, 7);
    let text = run.text();
    assert!(text.contains("PROFILE-CWD-GUARD"), "{text}");
    assert!(
        text.contains(&cwd.to_string_lossy().replace('\\', "/")),
        "{text}"
    );
}

#[tokio::test]
async fn powershell_reports_its_shell_status_without_rewriting_native_commands() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let run = Running::start(dir.path(), Some(powershell()), "cmd.exe /c exit 23");
    assert_eq!(run.exit().await, 1);
    let explicit = Running::start(
        dir.path(),
        Some(powershell()),
        "cmd.exe /c exit 23; exit $LASTEXITCODE",
    );
    assert_eq!(explicit.exit().await, 23);
}

#[tokio::test]
async fn missing_shell_reports_its_startup_failure_through_the_real_console() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let absent = dir.path().join("not-installed").join("powershell.exe");
    let run = Running::start(
        dir.path(),
        Some(absent.to_string_lossy().into_owned()),
        "exit 0",
    );
    assert_eq!(run.exit().await, 1);
    assert!(
        run.text().contains("could not start reply command shell"),
        "supervisor diagnostics were lost: {}",
        run.text()
    );
}

fn descendant_command(dir: &Path, remain: bool) -> String {
    let pid = dir.join("descendant.pid");
    let ready = dir.join("descendant.ready");
    let script = format!("$PID | Set-Content -LiteralPath {}; 'ready' | Set-Content -LiteralPath {}; Start-Sleep -Seconds 90", quote(&pid), quote(&ready));
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("$child = Start-Process -FilePath {} -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','{}' -PassThru -WindowStyle Hidden; $deadline = [DateTime]::UtcNow.AddSeconds(45); while (!(Test-Path -LiteralPath {})) {{ if ([DateTime]::UtcNow -gt $deadline) {{ throw 'descendant startup timeout' }}; Start-Sleep -Milliseconds 10 }}; Write-Output 'TREE-READY'; {}", quote(Path::new(&powershell())), encoded, quote(&ready), if remain { "Start-Sleep -Seconds 90" } else { "exit 7" })
}

fn process_exists(pid: u32) -> bool {
    let output = kax_process::command(powershell()).args([
        "-NoLogo", "-NoProfile", "-Command",
        &format!("if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ exit 0 }} else {{ exit 1 }}"),
    ]).output().unwrap();
    output.status.success()
}

async fn descendant_gone(dir: &Path) {
    let pid: u32 = std::fs::read_to_string(dir.join("descendant.pid"))
        .unwrap()
        .trim()
        .trim_start_matches('\u{feff}')
        .parse()
        .unwrap();
    // Get-Process only inspects; the production kill uses held handles, never this numeric PID.
    let deadline = Instant::now() + Duration::from_secs(15);
    while process_exists(pid) {
        assert!(
            Instant::now() < deadline,
            "descendant {pid} survived job cleanup"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn stop_and_normal_completion_both_end_background_descendants() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    for remain in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let run = Running::start(
            dir.path(),
            Some(powershell()),
            &descendant_command(dir.path(), remain),
        );
        run.contains("TREE-READY").await;
        if remain {
            run.handle.close(false);
        }
        let code = run.exit().await;
        if !remain {
            assert_eq!(code, 7);
        }
        descendant_gone(dir.path()).await;
        // Duplicate Stop after completion is harmless and cannot signal a reused PID.
        run.handle.close(true);
    }
}

#[tokio::test]
async fn immediate_stop_cannot_launch_a_late_command() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    for _ in 0..5 {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("late.txt");
        let run = Running::start(
            dir.path(),
            Some(powershell()),
            &format!(
                "Start-Sleep -Seconds 2; 'unexpected' | Set-Content -LiteralPath {}",
                quote(&marker)
            ),
        );
        run.handle.close(false);
        run.exit().await;
        tokio::time::sleep(Duration::from_millis(2200)).await;
        assert!(
            !marker.exists(),
            "command escaped a Stop during supervisor startup"
        );
    }
}

#[tokio::test]
async fn parent_death_ends_a_live_reply_command_job() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("owner.log");
    let stdout_log = std::fs::File::create(&log_path).unwrap();
    let stderr_log = stdout_log.try_clone().unwrap();
    let mut owner = kax_process::command(std::env::current_exe().unwrap())
        .args(["--exact", "reply_owner_process_fixture", "--nocapture"])
        .env("KAX_REPLY_OWNER_FIXTURE", dir.path())
        .stdin(std::process::Stdio::null())
        .stdout(stdout_log)
        .stderr(stderr_log)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(60);
    while !dir.path().join("owner.ready").exists() {
        if let Some(status) = owner.try_wait().unwrap() {
            let log = std::fs::read_to_string(&log_path).unwrap_or_default();
            panic!(
                "owner fixture exited early with {status} (descendant.ready={}):\n{log}",
                dir.path().join("descendant.ready").exists()
            );
        }
        if Instant::now() >= deadline {
            let _ = owner.kill();
            let _ = owner.wait();
            let log = std::fs::read_to_string(&log_path).unwrap_or_default();
            panic!(
                "owner fixture did not start its real ConPTY child (descendant.ready={}):\n{log}",
                dir.path().join("descendant.ready").exists()
            );
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    owner.kill().unwrap();
    owner.wait().unwrap();
    descendant_gone(dir.path()).await;
}

#[test]
fn reply_owner_process_fixture() {
    let Some(dir) = std::env::var_os("KAX_REPLY_OWNER_FIXTURE") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let run = Running::start(&dir, Some(powershell()), &descendant_command(&dir, true));
        run.contains("TREE-READY").await;
        std::fs::write(dir.join("owner.ready"), b"ready").unwrap();
        tokio::time::sleep(Duration::from_secs(90)).await;
        panic!("the fixture should be killed by its owner");
    });
}

#[test]
fn invalid_parent_identity_refuses_before_starting_user_code() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("must-not-exist");
    let mut args = kax_process::reply_command::helper_args(
        &powershell(),
        &[
            "-NoProfile".into(),
            "-Command".into(),
            format!("'unexpected' | Set-Content -LiteralPath {}", quote(&marker)),
        ],
    )
    .unwrap();
    args[2] = "0".into(); // Correct parent PID, wrong creation time: a recycled identity must refuse.
    let output = kax_process::command(HOST)
        .args(args)
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("parent identity"));
    assert!(!marker.exists());
}

#[derive(Default)]
struct Wire(Mutex<Vec<kax_protocol::generated::DaemonEvent>>);
impl kax_transport::ReplyChannel for Wire {
    fn reply(&self, event: &kax_protocol::generated::DaemonEvent) {
        self.0.lock().unwrap().push(event.clone());
    }
}

#[tokio::test]
async fn real_windows_reply_service_reports_output_once_and_keeps_stopped_runs_stopped() {
    let _serial = CONPTY_TEST_LOCK.lock().await;
    use kax_protocol::generated::{ClientCommand, DaemonEvent, ReplyCommandInfoStatus, Role};
    use kax_shell::reply_commands::ReplyCommands;
    use kax_shell::{RealShellProcess, ShellAuthorizerDeps, ShellProcessRegistry};
    use kax_transport::{CallerIdentity, ReplyContext};

    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let wire = Arc::new(Wire::default());
    let ctx = Arc::new(ReplyContext::new(
        "windows-reply".into(),
        true,
        wire.clone(),
    ));
    ctx.set_identity(CallerIdentity {
        user_id: "owner".into(),
        name: "Owner".into(),
    });
    let reports = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&reports);
    let runs = ReplyCommands::with_spawn(
        ShellAuthorizerDeps {
            role_for: Arc::new(|_| Some(Role::Owner)),
            is_elevated: Arc::new(|| false),
        },
        kaxd::shell::shell_bytes_factory(Arc::new(kax_daemon::manager::TokioTimers)),
        Arc::new(move |_, _| Ok((cwd.clone(), 7))),
        Arc::new(move |info, epoch, output, _, identity| {
            assert_eq!(identity.user_id, "owner");
            assert_eq!(epoch, 7);
            recorded
                .lock()
                .unwrap()
                .push((info.run_id, info.exit_code, output));
        }),
        Arc::new(ShellProcessRegistry::new(dir.path().join("shells.json"))),
        Arc::new(|options, command| {
            let mut options = options.clone();
            options.shell = Some(powershell());
            RealShellProcess::spawn_command_with_host(&options, command, Path::new(HOST))
        }),
    );
    let send = |value: serde_json::Value| {
        let command: ClientCommand = serde_json::from_value(value).unwrap();
        assert!(runs.handle(&command, &ctx));
    };
    let command = "Write-Output 'SERVICE-FINAL-OUTPUT'; exit 19";
    send(
        serde_json::json!({"type":"reply.command.run","runId":"complete","sessionId":"session","sourceId":"reply:1","command":command}),
    );
    tokio::time::timeout(Duration::from_secs(60), async {
        while reports.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    {
        let reports = reports.lock().unwrap();
        assert_eq!(reports[0].0, "complete");
        assert_eq!(reports[0].1, Some(19));
        assert!(reports[0].2.contains("SERVICE-FINAL-OUTPUT"));
    }
    send(
        serde_json::json!({"type":"reply.command.run","runId":"complete","sessionId":"session","sourceId":"reply:1","command":command}),
    );
    send(serde_json::json!({"type":"reply.command.attach","runId":"complete"}));
    assert_eq!(
        reports.lock().unwrap().len(),
        1,
        "retry/status must not replay the command result"
    );

    send(
        serde_json::json!({"type":"reply.command.run","runId":"stopped","sessionId":"session","sourceId":"reply:2","command":"Write-Output 'STOP-READY'; Start-Sleep -Seconds 90"}),
    );
    send(serde_json::json!({"type":"reply.command.stop","runId":"stopped"}));
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if wire.0.lock().unwrap().iter().any(|event| matches!(event, DaemonEvent::ReplyCommandState(state) if state.run.run_id == "stopped" && state.run.exit_code.is_some() && state.run.status == ReplyCommandInfoStatus::Stopped)) { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    send(serde_json::json!({"type":"reply.command.attach","runId":"stopped"}));
    assert_eq!(
        reports.lock().unwrap().len(),
        1,
        "Stop must never submit a completion to the agent"
    );
    assert!(!wire.0.lock().unwrap().iter().any(
        |event| matches!(event, DaemonEvent::ReplyCommandError(error) if !error.message.is_empty())
    ));
    runs.stop_all();
}

const LIVE_SANDBOX_PROBE: &str = "KAX_TEST_LIVE_WINDOWS_SANDBOX";

fn discover_live_sandbox_runtime() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os(kax_process::sandbox::RUNTIME_ENV) {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    let relative = Path::new("packages")
        .join("claude-host")
        .join("node_modules")
        .join("@anthropic-ai")
        .join("sandbox-runtime")
        .join("dist")
        .join("cli.js");
    for ancestor in Path::new(env!("CARGO_MANIFEST_DIR")).ancestors() {
        let candidate = ancestor.join(&relative);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    // Worktrees share git common dir with the primary checkout where pnpm installed node_modules.
    let output = kax_process::command("git")
        .args(["rev-parse", "--git-common-dir"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .ok()?;
    if output.status.success() {
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let common = PathBuf::from(&raw);
        let common = if common.is_absolute() {
            common
        } else {
            Path::new(env!("CARGO_MANIFEST_DIR")).join(common)
        };
        if let Some(repo_root) = common.parent() {
            let candidate = repo_root.join(&relative);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn live_sandbox_ready(runtime: &Path) -> bool {
    let output = kax_process::command(HOST)
        .args(["sandbox", "status", "--json"])
        .env(kax_process::sandbox::MODE_ENV, "on")
        .env(kax_process::sandbox::RUNTIME_ENV, runtime)
        .output();
    let Ok(output) = output else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    serde_json::from_slice::<serde_json::Value>(&output.stdout)
        .ok()
        .and_then(|v| v["ready"].as_bool())
        .unwrap_or(false)
}

fn run_in_live_sandbox_subprocess(test_name: &str) -> bool {
    if std::env::var_os(LIVE_SANDBOX_PROBE).is_some() {
        return true;
    }
    let Some(runtime) = discover_live_sandbox_runtime() else {
        eprintln!("SKIPPED {test_name}: @anthropic-ai/sandbox-runtime is not installed");
        return false;
    };
    if !live_sandbox_ready(&runtime) {
        eprintln!(
            "SKIPPED {test_name}: Windows sandbox account or WFP filters are not provisioned on this machine"
        );
        return false;
    }
    let output = kax_process::command(std::env::current_exe().unwrap())
        .args(["--exact", test_name, "--nocapture"])
        .env(LIVE_SANDBOX_PROBE, "1")
        .env(kax_process::sandbox::MODE_ENV, "on")
        .env(kax_process::sandbox::RUNTIME_ENV, &runtime)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{test_name} failed under live Windows sandbox:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

#[test]
fn live_windows_sandbox_verifies_wfp_readiness_without_elevation() {
    if !run_in_live_sandbox_subprocess(
        "live_windows_sandbox_verifies_wfp_readiness_without_elevation",
    ) {
        return;
    }
    let status = kax_process::sandbox::status();
    assert!(status.enabled, "{status:?}");
    assert!(
        status.ready,
        "WFP behavioral verification failed: {status:?}"
    );
    assert_eq!(
        status.reason, None,
        "ready sandbox should not report a warning once WFP is behaviorally verified: {status:?}"
    );
}

#[tokio::test]
async fn live_windows_sandbox_reply_command_preserves_output_drain_input_resize_and_cleanup() {
    if !run_in_live_sandbox_subprocess(
        "live_windows_sandbox_reply_command_preserves_output_drain_input_resize_and_cleanup",
    ) {
        return;
    }
    // 1. Exact Unicode/quoting, cwd access, 10,000-line drain, and exact exit code 23.
    let dir = tempfile::tempdir().unwrap();
    let cwd_marker = "KAX-SANDBOX-CWD-PROOF";
    std::fs::write(dir.path().join("cwd-proof.txt"), cwd_marker).unwrap();
    let command = "Get-Content -LiteralPath 'cwd-proof.txt'; Write-Output 'quotes & | > % ! 雪'; 1..10000 | ForEach-Object { Write-Output ('line:' + $_) }; Write-Output 'FINAL-DRAIN-MARKER'; exit 23";
    let run = Running::start(dir.path(), Some(powershell()), command);
    let code = run.exit().await;
    let text = run.text();
    assert_eq!(code, 23, "unexpected exit {code}; output:\n{text}");
    assert!(text.contains("quotes & | > % ! 雪"), "{text}");
    assert!(
        text.contains("FINAL-DRAIN-MARKER"),
        "missing final drain marker"
    );
    assert!(text.contains(cwd_marker), "missing cwd proof: {text}");
    assert!(!run.handle.channel().pause());

    // 2. Interactive input and live resize through the in-sandbox ConPTY.
    let dir2 = tempfile::tempdir().unwrap();
    let interactive = Running::start(
        dir2.path(),
        Some(powershell()),
        "Write-Output 'INPUT-READY'; $line = [Console]::ReadLine(); Write-Output ('input:' + $line + ':dims=' + [Console]::WindowWidth + 'x' + [Console]::WindowHeight); exit 0",
    );
    interactive.contains("INPUT-READY").await;
    assert!(interactive.handle.channel().resize(121, 41));
    assert_eq!(
        (
            interactive.handle.channel().cols(),
            interactive.handle.channel().rows()
        ),
        (121, 41)
    );
    // Brief settle for the resize frame to cross the named pipe before PowerShell reads dims.
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(interactive.handle.channel().write(b"Kax-sandbox-input\r"));
    assert_eq!(interactive.exit().await, 0);
    let text2 = interactive.text();
    assert!(
        text2.contains("input:Kax-sandbox-input:dims=121x41"),
        "{text2:?}"
    );

    // 3. Stop and normal completion both terminate sandboxed background descendants.
    for remain in [true, false] {
        let dir3 = tempfile::tempdir().unwrap();
        let run3 = Running::start(
            dir3.path(),
            Some(powershell()),
            &descendant_command(dir3.path(), remain),
        );
        run3.contains("TREE-READY").await;
        if remain {
            run3.handle.close(false);
        }
        let code = run3.exit().await;
        if !remain {
            assert_eq!(code, 7);
        }
        descendant_gone(dir3.path()).await;
        run3.handle.close(true);
    }
}

#[tokio::test]
async fn live_windows_sandbox_parent_death_ends_reply_command_descendants() {
    let Some(runtime) = discover_live_sandbox_runtime() else {
        eprintln!(
            "SKIPPED live_windows_sandbox_parent_death_ends_reply_command_descendants: runtime not installed"
        );
        return;
    };
    if !live_sandbox_ready(&runtime) {
        eprintln!(
            "SKIPPED live_windows_sandbox_parent_death_ends_reply_command_descendants: Windows sandbox not ready"
        );
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let mut owner = kax_process::command(std::env::current_exe().unwrap())
        .args(["--exact", "reply_owner_process_fixture", "--nocapture"])
        .env("KAX_REPLY_OWNER_FIXTURE", dir.path())
        .env(kax_process::sandbox::MODE_ENV, "on")
        .env(kax_process::sandbox::RUNTIME_ENV, &runtime)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(45);
    while !dir.path().join("owner.ready").exists() {
        if Instant::now() >= deadline {
            let _ = owner.kill();
            let _ = owner.wait();
            panic!("sandboxed owner fixture did not start its real ConPTY child");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    owner.kill().unwrap();
    owner.wait().unwrap();
    descendant_gone(dir.path()).await;
}

#[tokio::test]
async fn live_windows_sandbox_enforces_workspace_egress_and_managed_account_isolation() {
    if !run_in_live_sandbox_subprocess(
        "live_windows_sandbox_enforces_workspace_egress_and_managed_account_isolation",
    ) {
        return;
    }
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let state_dir = tempfile::tempdir().unwrap();

    // Seed synthetic state dir with daemon.lock, one granted managed account, and one sibling account.
    std::env::set_var("KAX_CONFIG_DIR", state_dir.path());
    let granted_id = "01234567-89ab-4cde-8000-0123456789ab";
    let sibling_id = "fedcba98-7654-4321-8000-fedcba987654";
    let granted_home = state_dir
        .path()
        .join("provider-accounts")
        .join("claude")
        .join(granted_id);
    let sibling_home = state_dir
        .path()
        .join("provider-accounts")
        .join("claude")
        .join(sibling_id);
    std::fs::create_dir_all(&granted_home).unwrap();
    std::fs::create_dir_all(&sibling_home).unwrap();
    let daemon_lock = state_dir.path().join("daemon.lock");
    let index_json = state_dir
        .path()
        .join("provider-accounts")
        .join("index.json");
    std::fs::write(&daemon_lock, "TOP-SECRET-LOCK-TOKEN").unwrap();
    std::fs::write(&index_json, r#"{"accounts":[]}"#).unwrap();
    std::fs::write(granted_home.join("seed.txt"), "GRANTED-ACCOUNT-OK").unwrap();
    std::fs::write(sibling_home.join("secret.txt"), "SIBLING-ACCOUNT-SECRET").unwrap();

    // Bind a loopback listener outside srt-win's proxy port range (60080..=60089) to prove WFP egress blocking.
    let listener = loop {
        let candidate = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = candidate.local_addr().unwrap().port();
        if !(60080..=60089).contains(&port) {
            break candidate;
        }
    };
    let blocked_port = listener.local_addr().unwrap().port();

    let source = std::env::vars().collect();
    let mut env = kax_adapter::pty::shell::shell_child_env(
        &source,
        kax_adapter::path_search::Platform::Windows,
        "xterm-256color",
    );
    env.insert(
        "CLAUDE_CONFIG_DIR".into(),
        granted_home.to_string_lossy().into_owned(),
    );

    let cwd_file = workspace.path().join("allowed.txt");
    let outside_file = outside.path().join("escaped.txt");
    let granted_write = granted_home.join("refreshed.txt");
    let sibling_secret = sibling_home.join("secret.txt");
    let script = format!(
        concat!(
            "try {{ Set-Content -LiteralPath {cwd_file} -Value 'ok' -ErrorAction Stop; Write-Output 'CWD_WRITE=OK' }} catch {{ Write-Output 'CWD_WRITE=DENIED' }}; ",
            "try {{ Set-Content -LiteralPath {outside_file} -Value 'bad' -ErrorAction Stop; Write-Output 'OUTSIDE_WRITE=OK' }} catch {{ Write-Output 'OUTSIDE_WRITE=DENIED' }}; ",
            "try {{ $v = Get-Content -LiteralPath {lock_file} -ErrorAction Stop; Write-Output ('LOCK_READ=OK:' + $v) }} catch {{ Write-Output 'LOCK_READ=DENIED' }}; ",
            "try {{ $v = Get-Content -LiteralPath {sibling_file} -ErrorAction Stop; Write-Output ('SIBLING_READ=OK:' + $v) }} catch {{ Write-Output 'SIBLING_READ=DENIED' }}; ",
            "try {{ $v = Get-Content -LiteralPath {granted_seed} -ErrorAction Stop; Set-Content -LiteralPath {granted_write} -Value 'refreshed' -ErrorAction Stop; Write-Output ('GRANTED_RW=' + $v) }} catch {{ Write-Output ('GRANTED_RW=ERR:' + $_.Exception.Message) }}; ",
            "try {{ $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', {port}); $c.Close(); Write-Output 'EGRESS=CONNECTED' }} catch {{ Write-Output 'EGRESS=BLOCKED' }}; ",
            "exit 0"
        ),
        cwd_file = quote(&cwd_file),
        outside_file = quote(&outside_file),
        lock_file = quote(&daemon_lock),
        sibling_file = quote(&sibling_secret),
        granted_seed = quote(&granted_home.join("seed.txt")),
        granted_write = quote(&granted_write),
        port = blocked_port,
    );

    let run = Running::start_with_options(
        SpawnShellOptions {
            cwd: workspace.path().to_string_lossy().into_owned(),
            cols: 120,
            rows: 30,
            shell: Some(powershell()),
            env: Some(env),
        },
        &script,
    );
    let code = run.exit().await;
    drop(listener);
    let text = run.text();
    assert_eq!(code, 0, "unexpected exit {code}; output:\n{text}");
    assert!(text.contains("CWD_WRITE=OK"), "{text}");
    assert!(text.contains("OUTSIDE_WRITE=DENIED"), "{text}");
    assert!(!outside_file.exists(), "sandbox wrote outside workspace");
    assert!(text.contains("LOCK_READ=DENIED"), "{text}");
    assert!(
        !text.contains("TOP-SECRET-LOCK-TOKEN"),
        "daemon.lock leaked: {text}"
    );
    assert!(text.contains("SIBLING_READ=DENIED"), "{text}");
    assert!(
        !text.contains("SIBLING-ACCOUNT-SECRET"),
        "sibling managed account leaked: {text}"
    );
    assert!(text.contains("GRANTED_RW=GRANTED-ACCOUNT-OK"), "{text}");
    assert_eq!(
        std::fs::read_to_string(&granted_write).unwrap().trim(),
        "refreshed"
    );
    assert!(text.contains("EGRESS=BLOCKED"), "{text}");
}
