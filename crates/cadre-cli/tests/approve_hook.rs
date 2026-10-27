//! Does `cadre --approve-hook` satisfy the contract `cadre-adapter` builds hook commands against?
//!
//! This is the only test in the workspace that can answer that, and it has to run the **real
//! binary**: `ClaudePtyAdapter` writes `"<current_exe>" --approve-hook` into `--settings`, so the
//! claim under test is a claim about an executable, not about a function. Calling
//! `should_run_approval_shim` from a unit test would prove the flag parses and nothing about
//! whether `main` dispatches on it — which is exactly the bug that would ship a broken gate.
//!
//! It moved here with `main.rs`: the hook is whatever `current_exe()` names, and after the port's
//! PR 1 that executable is `cadre`, not `cadred`. Cargo publishes the path as `CARGO_BIN_EXE_cadre`.
//!
//! The four cases are the four the gate's fail-closed contract rests on:
//!
//! 1. a reachable gate that allows → exit **0**, the gate's own JSON on **stdout**;
//! 2. no endpoint configured → exit **2**, a refusal on **stderr**, nothing on stdout;
//! 3. the flag anywhere but first → **not** the shim;
//! 4. the flag first but not alone → **not** the shim either, which is new in the CLI and is the
//!    stricter check the port design required.
//!
//! Case 2 is the important one. Every failure mode of this program has to land on exit 2, because
//! `PreToolUse` treats anything else — including exit 1, which is Rust's default for a panic — as a
//! hook that *failed*, and a failed hook hands the decision back to the CLI, which under
//! `bypassPermissions` runs the tool.

use std::io::{Read as _, Write as _};
use std::process::Stdio;

/// The payload Claude Code sends a `PreToolUse` hook, reduced to what the shim forwards.
const HOOK_PAYLOAD: &str =
    r#"{"session_id":"s1","tool_name":"Bash","tool_input":{"command":"ls"}}"#;

/// A gate that answers one request with `response`, and hands back what it was sent.
fn fake_gate(response: &'static str) -> (u16, std::thread::JoinHandle<String>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let handle = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().expect("accept");
        let mut seen = Vec::new();
        let mut buffer = [0u8; 4096];
        // Read until the body has arrived. The shim sends `content-length` and then the payload,
        // so the terminator plus a non-empty tail is enough for this fixture.
        loop {
            let read = socket.read(&mut buffer).expect("read");
            seen.extend_from_slice(&buffer[..read]);
            if read == 0 {
                break;
            }
            if let Some(index) = seen.windows(4).position(|w| w == b"\r\n\r\n") {
                if seen.len() > index + 4 {
                    break;
                }
            }
        }
        socket.write_all(response.as_bytes()).expect("write");
        let _ = socket.flush();
        drop(socket);
        String::from_utf8_lossy(&seen).into_owned()
    });
    (port, handle)
}

fn run_shim(env: &[(&str, String)], stdin: &str) -> (i32, String, String) {
    let mut command = cadre_process::command(env!("CARGO_BIN_EXE_cadre"));
    command
        .arg("--approve-hook")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Cleared, not merely overridden: a developer machine with a stale `CADRE_APPROVAL_URL`
    // exported would otherwise make the "no endpoint" case pass for the wrong reason.
    command.env_remove("CADRE_APPROVAL_URL");
    command.env_remove("CADRE_APPROVAL_TOKEN");
    command.env_remove("CADRE_APPROVAL_TIMEOUT_MS");
    for (key, value) in env {
        command.env(key, value);
    }
    let mut child = command.spawn().expect("spawn cadre");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(stdin.as_bytes())
        .expect("write payload");
    let output = child.wait_with_output().expect("wait");
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn an_allowing_gate_is_forwarded_verbatim_on_stdout_with_exit_zero() {
    let decision = r#"{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"Ada approved"}}"#;
    let response: &'static str = Box::leak(
        format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{decision}",
            decision.len()
        )
        .into_boxed_str(),
    );
    let (port, server) = fake_gate(response);
    let (code, stdout, stderr) = run_shim(
        &[
            (
                "CADRE_APPROVAL_URL",
                format!("http://127.0.0.1:{port}/approve"),
            ),
            ("CADRE_APPROVAL_TOKEN", "tok".to_string()),
            ("CADRE_APPROVAL_TIMEOUT_MS", "5000".to_string()),
        ],
        HOOK_PAYLOAD,
    );
    assert_eq!(code, 0, "stderr: {stderr}");
    assert_eq!(
        stdout, decision,
        "the decision must reach stdout byte for byte"
    );
    let request = server.join().expect("gate");
    // The token rides a header, never the command line — the whole reason `APPROVAL_TOKEN_ENV`
    // exists (a process command line is world-readable; an environment block is not).
    assert!(request.contains("x-cadre-approval-token: tok"), "{request}");
    assert!(
        request.contains(HOOK_PAYLOAD),
        "the hook payload did not reach the gate: {request}"
    );
}

#[test]
fn a_session_with_no_endpoint_exits_two_with_a_refusal_on_stderr() {
    let (code, stdout, stderr) = run_shim(&[], HOOK_PAYLOAD);
    assert_eq!(
        code, 2,
        "every failure must be exit 2; anything else is fail-open"
    );
    assert!(stdout.is_empty(), "stdout must stay clean: {stdout}");
    assert!(stderr.contains("CADRE refused this tool call"), "{stderr}");
}

#[test]
fn an_unreachable_gate_exits_two_rather_than_letting_the_call_through() {
    // A daemon that died. Port 1 on loopback refuses a connection immediately on both platforms.
    let (code, stdout, stderr) = run_shim(
        &[
            (
                "CADRE_APPROVAL_URL",
                "http://127.0.0.1:1/approve".to_string(),
            ),
            ("CADRE_APPROVAL_TOKEN", "tok".to_string()),
            ("CADRE_APPROVAL_TIMEOUT_MS", "3000".to_string()),
        ],
        HOOK_PAYLOAD,
    );
    assert_eq!(code, 2);
    assert!(stdout.is_empty(), "{stdout}");
    assert!(stderr.contains("CADRE refused this tool call"), "{stderr}");
}

/// Every line below must exit **2 as a usage refusal** rather than as the shim's own refusal, and
/// must do so *without reading stdin* — a shim invocation blocks until a payload arrives, so a
/// wrongly-accepted line is a `cadre` that hangs.
fn refuses_as_usage(args: &[&str]) {
    let output = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args(args)
        // Null rather than piped: if the dispatch were wrong, the shim would read EOF and refuse
        // instead of blocking, which is the failure mode this has to be able to observe.
        .stdin(Stdio::null())
        .output()
        .expect("spawn cadre");
    assert_eq!(
        output.status.code(),
        Some(2),
        "expected the usage refusal for {args:?}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    // Specifically *not* the shim's refusal, which would mean the flag was honoured when it should
    // not have been.
    assert!(
        !stderr.contains("CADRE refused this tool call"),
        "{args:?}: {stderr}"
    );
    assert!(
        String::from_utf8_lossy(&output.stdout).is_empty(),
        "{args:?}"
    );
}

#[test]
fn the_flag_is_only_the_shim_as_the_first_argument() {
    // `should_run_approval_shim` uses `nth(1)` so a stray `--approve-hook` among a daemon's own
    // arguments cannot turn a daemon launch into a shim reading stdin forever. Asserted through the
    // binary, because the property that matters is what `main` does with argv.
    refuses_as_usage(&["--no-mirror", "--approve-hook"]);
    refuses_as_usage(&["up", "--approve-hook"]);
    refuses_as_usage(&["daemon", "status", "--approve-hook"]);
}

#[test]
fn the_flag_first_but_not_alone_is_not_the_shim_either() {
    // The check the port design required PR 1 to add: `should_run_approval_shim` accepts these
    // (the flag *is* `nth(1)`), and accepting them would turn a CLI call into a process reading a
    // hook payload from stdin. The adapter never writes such a line — it writes exactly
    // `"<exe>" --approve-hook` — so nothing legitimate is lost by refusing them.
    refuses_as_usage(&["--approve-hook", "status"]);
    refuses_as_usage(&["--approve-hook", "--json"]);
    refuses_as_usage(&["--approve-hook", "--approve-hook"]);
}
