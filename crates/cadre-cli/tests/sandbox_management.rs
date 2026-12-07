//! Exercise management dispatch without invoking UAC or changing the installed sandbox.

#[cfg(windows)]
#[test]
fn sandbox_management_preserves_runtime_paths_and_propagates_failure() {
    let runtime = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/sandbox runtime/cli.cjs");
    for verb in ["setup", "uninstall"] {
        for code in [0, 1, 2] {
            let output = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
                .args(["sandbox", verb])
                .env("CADRE_SANDBOX_RUNTIME", &runtime)
                .env("CADRE_SANDBOX_NODE", "node.exe")
                .env("CADRE_TEST_SANDBOX_EXIT", code.to_string())
                .output()
                .expect("run cadre against the inert Node fixture");
            let args: Vec<String> = serde_json::from_slice(&output.stdout)
                .unwrap_or_else(|err| panic!("{err}: {}", String::from_utf8_lossy(&output.stderr)));
            assert_eq!(
                args,
                [format!(
                    "windows-{}",
                    if verb == "setup" { "install" } else { verb }
                )]
            );
            assert_eq!(output.status.success(), code == 0, "{verb}: {code}");
            if code != 0 {
                assert!(String::from_utf8_lossy(&output.stderr).contains("exited with"));
            }
        }
    }
}

#[cfg(windows)]
#[test]
fn real_cli_broker_preserves_argv_environment_binary_stdin_and_exit_status() {
    check_broker(false);
    check_broker(true);
}

#[cfg(windows)]
fn check_broker(close_early: bool) {
    use std::io::{Read as _, Write as _};
    use std::process::Stdio;
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/sandbox runtime/cli.cjs");
    let temp = std::env::temp_dir().join(format!("cadre-broker-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&temp).unwrap();
    let settings = temp.join("settings.json");
    let pipe_file = temp.join("pipe.txt");
    let pipe_gate = temp.join("gate.txt");
    std::fs::write(
        &settings,
        r#"{"cadre":{"forwardEnv":["FIXTURE_SETTING","HTTPS_PROXY"]}}"#,
    )
    .unwrap();
    let args = [
        "",
        "a b",
        "one'two",
        "a\"b",
        "%PATH% & echo bad",
        "$x; `echo bad`",
        "line\nend",
    ];
    let script = r#"require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,windowsHide:true,stdio:['ignore','inherit','inherit']}).unref();process.stdout.write(JSON.stringify({args:process.argv.slice(1),setting:process.env.FIXTURE_SETTING,proxy:process.env.HTTPS_PROXY,bytes:[...require('fs').readFileSync(0)]}));process.exitCode=7"#;
    let mut command = cadre_process::command(env!("CARGO_BIN_EXE_cadre"));
    command.env_clear();
    for key in ["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .args([
            "--cadre-sandbox-broker",
            "node.exe",
            "--input-type=module",
            "--eval",
        ])
        .arg(concat!(
            include_str!("../../cadre-process/src/windows-sandbox.mjs"),
            "\nawait main(process.argv.slice(1));"
        ))
        .arg(fixture)
        .arg(settings)
        .arg(env!("CARGO_BIN_EXE_cadre"))
        .args(["node.exe", "-e", script])
        .args(args)
        .env("FIXTURE_SETTING", "a=b\nsecond line")
        .env("HTTPS_PROXY", "host proxy")
        .env("CADRE_TEST_SANDBOX_PIPE_FILE", &pipe_file)
        .env("CADRE_TEST_SANDBOX_PIPE_GATE", &pipe_gate)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&[0, 255, 10, 13, 128, 65])
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let pipe = loop {
        if let Ok(pipe) = std::fs::read_to_string(&pipe_file) {
            break pipe;
        }
        if std::time::Instant::now() > deadline || child.try_wait().unwrap().is_some() {
            let _ = child.kill();
            panic!("sandbox pipe fixture did not start");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    // An outsider connects first, before the legitimate inner executor even exists. It cannot
    // authenticate by learning a PID, pipe name, command line, or the shared sandbox account.
    let mut outside = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe)
        .unwrap();
    // Own the supervisor in a watchdog before any blocking peer I/O. Killing it closes its job
    // and releases both streams even if authentication or descendant cleanup regresses.
    let waiter = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            child.kill().unwrap();
        }
        child.wait_with_output().unwrap()
    });
    if close_early {
        drop(outside);
        std::fs::write(&pipe_gate, "continue").unwrap();
    } else {
        std::fs::write(&pipe_gate, "continue").unwrap();
        if let Err(error) = outside.write_all(&[b'0'; 64]) {
            assert!(
                matches!(error.raw_os_error(), Some(109 | 232 | 233)),
                "{error:?}"
            );
        }
        let mut intercepted = Vec::new();
        let result = outside.read_to_end(&mut intercepted);
        if let Err(error) = result {
            assert!(
                matches!(error.raw_os_error(), Some(109 | 232 | 233)),
                "{error:?}"
            );
        }
        assert!(
            intercepted.is_empty(),
            "an unrelated process read the private pipe"
        );
    }
    let output = waiter.join().unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["args"], serde_json::json!(args));
    assert_eq!(value["setting"], "a=b\nsecond line");
    assert_eq!(value["proxy"], "runtime proxy");
    assert_eq!(value["bytes"], serde_json::json!([0, 255, 10, 13, 128, 65]));
    std::fs::remove_dir_all(temp).unwrap();
}

#[cfg(windows)]
#[test]
fn real_cli_broker_pty_mode_handles_interactive_input_resize_and_exit_status() {
    use std::io::Write as _;
    use std::process::Stdio;
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/sandbox runtime/cli.cjs");
    let temp = std::env::temp_dir().join(format!("cadre-broker-pty-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&temp).unwrap();
    let settings = temp.join("settings.json");
    std::fs::write(&settings, r#"{"cadre":{"forwardEnv":["TERM"]}}"#).unwrap();
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let ps = format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut command = cadre_process::command(env!("CARGO_BIN_EXE_cadre"));
    command.env_clear();
    for key in ["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .args([
            "--cadre-sandbox-broker",
            "node.exe",
            "--input-type=module",
            "--eval",
        ])
        .arg(concat!(
            include_str!("../../cadre-process/src/windows-sandbox.mjs"),
            "\nawait main(process.argv.slice(1));"
        ))
        .args(["--", "--pty", "80x24"])
        .arg(fixture)
        .arg(settings)
        .arg(env!("CARGO_BIN_EXE_cadre"))
        .args([
            &ps,
            "-NoLogo",
            "-NoProfile",
            "-Command",
            "$line = [Console]::ReadLine(); Write-Output ('broker-pty:' + $line + ':' + [Console]::WindowWidth + 'x' + [Console]::WindowHeight); exit 17",
        ])
        .env("TERM", "xterm-256color")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(&cadre_process::sandbox::encode_pty_resize(113, 37))
        .unwrap();
    let mut frame = Vec::new();
    cadre_process::sandbox::encode_pty_data(b"hello-broker\r", &mut frame);
    stdin.write_all(&frame).unwrap();
    stdin
        .write_all(&cadre_process::sandbox::encode_pty_eof())
        .unwrap();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    std::fs::remove_dir_all(temp).unwrap();
    assert_eq!(
        output.status.code(),
        Some(17),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(
        text.contains("broker-pty:hello-broker:113x37"),
        "unexpected PTY output: {text:?}"
    );
}
