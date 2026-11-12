//! `cadre_exec` (bundled-daemon design §10.2): run the engine's own CLI, attached, with a timeout.
//!
//! **All the logic lives in TypeScript.** Every verb in §7.9 is short-lived and speaks `--json`, so
//! one command covers all of them and this file stays a process runner with an allowlist. §10.2 calls
//! that deliberate: if the Rust engine port (spec #3) ever wins, this file and
//! `spawn.ts`/`engine.ts` are the only deletions.
//!
//! Note what this does **not** do: it never starts a daemon itself. `cadre daemon start` is the
//! short-lived attached process that performs the detached spawn and exits (§7.4, D5), so the daemon
//! is never a child of the GUI and outlives it (D3).

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

pub const DEFAULT_TIMEOUT_MS: u64 = 15_000;
/// A ceiling on what the webview may ask for, so a compromised page cannot pin a process forever.
pub const MAX_TIMEOUT_MS: u64 = 120_000;
const POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    /// `None` when the child was killed by a signal or by the timeout below.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// `true` when the deadline expired and the child was killed. The caller renders a timeout rather
    /// than trying to parse a truncated `--json` body.
    pub timed_out: bool,
}

/// Persist the output of the elevated sandbox commands so a failed setup remains diagnosable after
/// the one-shot UAC process closes. This is deliberately separate from the daemon log: setup runs
/// in the desktop client's CLI child and can fail before a daemon is involved.
pub fn record_sandbox_log(
    state_dir: &Path,
    args: &[String],
    result: &ExecResult,
) -> Result<(), String> {
    if args.first().map(String::as_str) != Some("sandbox")
        || !matches!(args.get(1).map(String::as_str), Some("setup" | "uninstall"))
    {
        return Ok(());
    }
    let logs_dir = state_dir.join("logs");
    std::fs::create_dir_all(&logs_dir)
        .map_err(|err| format!("could not create sandbox log directory: {err}"))?;
    let path = logs_dir.join("sandbox.log");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|err| format!("could not open sandbox log: {err}"))?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    writeln!(file, "=== {timestamp} cadre sandbox {} ===", args[1])
        .map_err(|err| err.to_string())?;
    if !result.stdout.is_empty() {
        file.write_all(result.stdout.as_bytes())
            .map_err(|err| err.to_string())?;
        if !result.stdout.ends_with('\n') {
            writeln!(file).map_err(|err| err.to_string())?;
        }
    }
    if !result.stderr.is_empty() {
        writeln!(file, "[stderr]").map_err(|err| err.to_string())?;
        file.write_all(result.stderr.as_bytes())
            .map_err(|err| err.to_string())?;
        if !result.stderr.ends_with('\n') {
            writeln!(file).map_err(|err| err.to_string())?;
        }
    }
    writeln!(
        file,
        "exitCode={:?} timedOut={}",
        result.code, result.timed_out
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

/// Record failures that happen before the CLI child can produce an [`ExecResult`], such as a
/// missing executable or a process creation refusal.
pub fn record_sandbox_error(state_dir: &Path, args: &[String], error: &str) -> Result<(), String> {
    if args.first().map(String::as_str) != Some("sandbox")
        || !matches!(args.get(1).map(String::as_str), Some("setup" | "uninstall"))
    {
        return Ok(());
    }
    let logs_dir = state_dir.join("logs");
    std::fs::create_dir_all(&logs_dir)
        .map_err(|err| format!("could not create sandbox log directory: {err}"))?;
    let path = logs_dir.join("sandbox.log");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|err| format!("could not open sandbox log: {err}"))?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    writeln!(file, "=== {timestamp} cadre sandbox {} ===", args[1])
        .map_err(|err| err.to_string())?;
    writeln!(file, "[desktop error] {error}").map_err(|err| err.to_string())?;
    Ok(())
}

/// Run `node <engine> <args…>` and collect its output.
///
/// `env_overrides` carries `CADRE_ENGINE` (§13.1: the resolved dev-or-bundled entry). The rest of the
/// environment is **inherited**, which is what makes `CADRE_CONFIG_DIR=… pnpm tauri dev` give a fully
/// isolated state dir — the same mechanism the tests use.
pub fn run_engine(
    exe: &Path,
    args: &[String],
    env_overrides: &[(OsString, OsString)],
    timeout: Duration,
) -> Result<ExecResult, String> {
    run_engine_with_stdin(exe, args, env_overrides, timeout, None)
}

/// [`run_engine`], optionally writing `stdin_payload` to the child's stdin and closing it.
///
/// # Why anything needs stdin here
///
/// `cadre accounts upsert` takes an account as JSON on stdin rather than as an argument, because the
/// payload carries a secret key, a `usk` and a recovery key, and a command line is readable by every
/// other process on the machine (`ps`, `Get-CimInstance Win32_Process`). Passing it here is what
/// keeps the credential off the process table.
///
/// The pipe is written on its own thread and dropped when the write finishes. Inline writing would
/// deadlock the same way the output side already does: a payload larger than the pipe buffer blocks
/// the parent while the child is blocked writing output nobody is draining yet.
pub fn run_engine_with_stdin(
    exe: &Path,
    args: &[String],
    env_overrides: &[(OsString, OsString)],
    timeout: Duration,
    stdin_payload: Option<String>,
) -> Result<ExecResult, String> {
    let mut command = Command::new(exe);
    command
        .args(args)
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in env_overrides {
        command.env(key, value);
    }
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: this is an attached, piped child of a GUI process, and a console window
        // flashing on every 10 s status poll would be intolerable (§16 risk 5).
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }

    let mut child = command
        .spawn()
        .map_err(|err| format!("could not run the engine ({}): {err}", exe.display()))?;

    // Written on a thread and closed by the drop, for the reason above. A child that exited before
    // reading -- a rejected verb, say -- makes this a broken pipe rather than an error worth
    // surfacing: the exit code and stderr already say what happened, and reporting the write failure
    // instead would replace the child's own diagnosis with a symptom of it.
    if let Some(payload) = stdin_payload {
        if let Some(mut pipe) = child.stdin.take() {
            std::thread::spawn(move || {
                let _ = std::io::Write::write_all(&mut pipe, payload.as_bytes());
            });
        }
    }

    // Drained on threads rather than after `wait()`: a child that fills a 64 KiB pipe buffer while
    // the parent waits for exit deadlocks, and `cadre daemon logs --lines 200` is easily that large.
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stdout_reader = std::thread::spawn(move || read_all(&mut stdout_pipe));
    let stderr_reader = std::thread::spawn(move || read_all(&mut stderr_pipe));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(err) => return Err(format!("could not wait for the engine: {err}")),
        }
        if Instant::now() >= deadline {
            timed_out = true;
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(POLL_INTERVAL);
    };

    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    Ok(ExecResult {
        code: status.and_then(|status| status.code()),
        stdout,
        stderr,
        timed_out,
    })
}

fn read_all<R: Read>(pipe: &mut Option<R>) -> String {
    let Some(pipe) = pipe.as_mut() else {
        return String::new();
    };
    let mut buffer = Vec::new();
    let _ = pipe.read_to_end(&mut buffer);
    String::from_utf8_lossy(&buffer).into_owned()
}

/// Clamp a webview-supplied timeout. `0` means "use the default" so the TS side can omit it.
pub fn clamp_timeout(timeout_ms: u64) -> Duration {
    let ms = if timeout_ms == 0 {
        DEFAULT_TIMEOUT_MS
    } else {
        timeout_ms.min(MAX_TIMEOUT_MS)
    };
    Duration::from_millis(ms)
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_timeout, record_sandbox_error, record_sandbox_log, run_engine, ExecResult,
        DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS,
    };
    use std::path::Path;
    use std::time::Duration;

    #[test]
    fn clamps_the_timeout_the_webview_asks_for() {
        assert_eq!(clamp_timeout(0), Duration::from_millis(DEFAULT_TIMEOUT_MS));
        assert_eq!(clamp_timeout(500), Duration::from_millis(500));
        assert_eq!(
            clamp_timeout(u64::MAX),
            Duration::from_millis(MAX_TIMEOUT_MS)
        );
    }

    #[test]
    fn reports_a_missing_executable_as_an_error_rather_than_panicking() {
        let err = run_engine(
            Path::new("definitely-not-an-executable-cadre-test"),
            &[],
            &[],
            Duration::from_millis(500),
        )
        .unwrap_err();
        assert!(
            err.contains("could not run the engine"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn records_sandbox_command_output_under_the_state_directory() {
        let state = std::env::temp_dir().join(format!("cadre-exec-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&state);
        std::fs::create_dir_all(&state).unwrap();
        record_sandbox_log(
            &state,
            &["sandbox".into(), "setup".into()],
            &ExecResult {
                code: Some(0),
                stdout: "Installed.\n".into(),
                stderr: String::new(),
                timed_out: false,
            },
        )
        .unwrap();
        let log = std::fs::read_to_string(state.join("logs").join("sandbox.log")).unwrap();
        assert!(log.contains("cadre sandbox setup"));
        assert!(log.contains("Installed."));
        record_sandbox_error(
            &state,
            &["sandbox".into(), "setup".into()],
            "could not spawn helper",
        )
        .unwrap();
        let log = std::fs::read_to_string(state.join("logs").join("sandbox.log")).unwrap();
        assert!(log.contains("could not spawn helper"));
        let _ = std::fs::remove_dir_all(state);
    }
}
