//! Real Windows ConPTY tests using the shipped `cadre` supervisor. These are compiled only on
//! Windows and execute there; cross-compilation or browser fixtures are not runtime evidence.
#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cadre_adapter::pty::shell::{spawn_shell_command_with_host, SpawnShellOptions};
use cadre_adapter::pty::ShellHandle;

const HOST: &str = env!("CARGO_BIN_EXE_cadre");

fn powershell() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe")
}

fn normalize_windows_path(value: &str) -> String {
    let value = value
        .split('\x1b')
        .next()
        .unwrap_or(value)
        .trim()
        .trim_matches(['\"', '\'']);
    let value = value.strip_prefix(r"\\?\").unwrap_or(value);
    value.replace('/', "\\").to_ascii_lowercase()
}

fn quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "''"))
}

struct Running {
    handle: ShellHandle,
    output: Arc<Mutex<Vec<u8>>>,
    _subscription: cadre_adapter::types::Subscription,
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
        tokio::time::timeout(Duration::from_secs(30), async {
            while !self.text().contains(expected) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("missing {expected:?}: {}", self.text()));
    }
    async fn exit(&self) -> u32 {
        let status = tokio::time::timeout(Duration::from_secs(30), self.handle.wait())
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
    let dir = tempfile::tempdir().unwrap();
    let command = "Write-Output ('cwd:' + (Get-Location).Path); Write-Output 'quotes & | > % ! 雪'; 1..10000 | ForEach-Object { Write-Output ('line:' + $_) }; Write-Output 'FINAL-DRAIN-MARKER'; exit 23";
    let run = Running::start(dir.path(), Some(powershell()), command);
    assert_eq!(run.exit().await, 23);
    let text = run.text();
    assert!(text.contains("quotes & | > % ! 雪"), "{text}");
    assert!(text.contains("FINAL-DRAIN-MARKER"));
    let actual_cwd = text
        .lines()
        .find_map(|line| line.split_once("cwd:").map(|(_, path)| path))
        .unwrap_or_else(|| panic!("missing cwd marker: {text}"));
    let expected_cwd =
        std::fs::canonicalize(dir.path()).unwrap_or_else(|_| dir.path().to_path_buf());
    assert_eq!(
        normalize_windows_path(actual_cwd),
        normalize_windows_path(&expected_cwd.to_string_lossy()),
        "PowerShell reported a different bound working directory: {text}"
    );
    // A completed command must not become paused again while the console is being closed.
    assert!(!run.handle.channel().pause());
}

#[tokio::test]
async fn powershell_accepts_input_and_a_live_resize_through_the_same_pty() {
    let dir = tempfile::tempdir().unwrap();
    let run = Running::start(dir.path(), Some(powershell()), "Write-Output 'INPUT-READY'; $line = [Console]::ReadLine(); Write-Output ('input:' + $line); exit 0");
    run.contains("INPUT-READY").await;
    assert!(run.handle.channel().resize(121, 41));
    assert_eq!(
        (run.handle.channel().cols(), run.handle.channel().rows()),
        (121, 41)
    );
    assert!(run.handle.channel().write(b"Cadre-input\r"));
    assert_eq!(run.exit().await, 0);
    assert!(run.text().contains("input:Cadre-input"));
}

#[tokio::test]
async fn installed_git_bash_or_system_fallback_runs_a_single_command() {
    let dir = tempfile::tempdir().unwrap();
    let run = Running::start(dir.path(), None, "echo DEFAULT-SHELL-READY; exit 7");
    assert_eq!(run.exit().await, 7);
    assert!(run.text().contains("DEFAULT-SHELL-READY"));
    assert!(Path::new(&run.handle.shell).is_absolute());
}

#[tokio::test]
async fn git_bash_login_cwd_guard_preserves_the_bound_working_folder() {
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
    let mut env = cadre_adapter::pty::shell::shell_child_env(
        &source,
        cadre_adapter::path_search::Platform::Windows,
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
    format!("$child = Start-Process -FilePath {} -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','{}' -PassThru -WindowStyle Hidden; $deadline = [DateTime]::UtcNow.AddSeconds(20); while (!(Test-Path -LiteralPath {})) {{ if ([DateTime]::UtcNow -gt $deadline) {{ throw 'descendant startup timeout' }}; Start-Sleep -Milliseconds 10 }}; Write-Output 'TREE-READY'; {}", quote(Path::new(&powershell())), encoded, quote(&ready), if remain { "Start-Sleep -Seconds 90" } else { "exit 7" })
}

fn process_exists(pid: u32) -> bool {
    let output = cadre_process::command(powershell()).args([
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
    let dir = tempfile::tempdir().unwrap();
    let mut owner = cadre_process::command(std::env::current_exe().unwrap())
        .args(["--exact", "reply_owner_process_fixture", "--nocapture"])
        .env("CADRE_REPLY_OWNER_FIXTURE", dir.path())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !dir.path().join("owner.ready").exists() {
        if Instant::now() >= deadline {
            let _ = owner.kill();
            let _ = owner.wait();
            panic!("owner fixture did not start its real ConPTY child");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    owner.kill().unwrap();
    owner.wait().unwrap();
    descendant_gone(dir.path()).await;
}

#[test]
fn reply_owner_process_fixture() {
    let Some(dir) = std::env::var_os("CADRE_REPLY_OWNER_FIXTURE") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let runtime = tokio::runtime::Runtime::new().unwrap();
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
    let mut args = cadre_process::reply_command::helper_args(
        &powershell(),
        &[
            "-NoProfile".into(),
            "-Command".into(),
            format!("'unexpected' | Set-Content -LiteralPath {}", quote(&marker)),
        ],
    )
    .unwrap();
    args[2] = "0".into(); // Correct parent PID, wrong creation time: a recycled identity must refuse.
    let output = cadre_process::command(HOST)
        .args(args)
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("parent identity"));
    assert!(!marker.exists());
}

#[derive(Default)]
struct Wire(Mutex<Vec<cadre_protocol::generated::DaemonEvent>>);
impl cadre_transport::ReplyChannel for Wire {
    fn reply(&self, event: &cadre_protocol::generated::DaemonEvent) {
        self.0.lock().unwrap().push(event.clone());
    }
}

#[tokio::test]
async fn real_windows_reply_service_reports_output_once_and_keeps_stopped_runs_stopped() {
    use cadre_protocol::generated::{ClientCommand, DaemonEvent, ReplyCommandInfoStatus, Role};
    use cadre_shell::reply_commands::ReplyCommands;
    use cadre_shell::{RealShellProcess, ShellAuthorizerDeps, ShellProcessRegistry};
    use cadre_transport::{CallerIdentity, ReplyContext};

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
        cadred::shell::shell_bytes_factory(Arc::new(cadre_daemon::manager::TokioTimers)),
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
    tokio::time::timeout(Duration::from_secs(30), async {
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
