//! Local desktop sandbox operations. Never resolve a binary from PATH or a project directory.
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Mutex, TryLockError};

use crate::desktop_exec::{clamp_timeout, record_sandbox_error, record_sandbox_log, run_engine};

static MUTATION: Mutex<()> = Mutex::new(());

pub(crate) fn binary() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .ok_or("Could not locate the development checkout.")?;
        Ok(root.join("crates/target/debug/kax.exe"))
    }
    #[cfg(not(debug_assertions))]
    {
        std::env::current_exe()
            .map(|exe| exe.with_file_name("kax.exe"))
            .map_err(|err| err.to_string())
    }
}

fn arguments(action: &str) -> Result<Vec<String>, String> {
    let args: &[&str] = match action {
        "status" => &["sandbox", "status", "--json"],
        "setup" => &["sandbox", "setup"],
        "uninstall" => &["sandbox", "uninstall"],
        _ => return Err("Unknown sandbox operation.".into()),
    };
    Ok(args.iter().map(|arg| (*arg).to_owned()).collect())
}

fn preview(mut input: impl Read + Seek) -> std::io::Result<String> {
    const LIMIT: u64 = 128 * 1024;
    let start = input.seek(SeekFrom::End(0))?.saturating_sub(LIMIT);
    input.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    input.take(LIMIT).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[test]
fn log_preview_keeps_the_latest_failure_after_invalid_bytes() {
    let mut bytes = vec![0; 200000];
    bytes.extend_from_slice(b"\xff failure");
    let log = preview(std::io::Cursor::new(bytes)).unwrap();
    assert!(log.len() < 150000);
    assert!(log.ends_with(" failure"));
}

pub fn run(action: &str) -> Result<String, String> {
    if !cfg!(windows) {
        return Err("Agent process sandbox controls require Windows.".into());
    }
    let state = crate::resolve_state_dir(None);
    if action == "logs" {
        return match std::fs::File::open(state.join("logs/sandbox.log")).and_then(preview) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            result => result.map_err(|err| err.to_string()),
        };
    }

    let args = arguments(action)?;
    let _guard = if action == "status" {
        None
    } else {
        Some(match MUTATION.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(err)) => err.into_inner(),
            Err(TryLockError::WouldBlock) => return Err("Sandbox setup is already running.".into()),
        })
    };
    let exe = binary()?;
    let mut env = vec![("KAX_SANDBOX".into(), "on".into())];
    let runtime = exe.with_file_name("sandbox-runtime").join("dist/cli.js");
    if !cfg!(debug_assertions) && runtime.is_file() {
        env.push(("KAX_SANDBOX_RUNTIME".into(), runtime.into_os_string()));
    }
    let timeout = clamp_timeout(if action == "status" { 0 } else { 180_000 });
    let result = run_engine(&exe, &args, &env, timeout).inspect_err(|err| {
        let _ = record_sandbox_error(&state, &args, err);
    })?;
    let _ = record_sandbox_log(&state, &args, &result);
    if result.timed_out {
        return Err(format!("Sandbox {action} timed out."));
    }
    if result.code != Some(0) {
        let message = [result.stderr.trim(), result.stdout.trim()]
            .into_iter()
            .find(|s| !s.is_empty());
        return Err(message
            .map(str::to_string)
            .unwrap_or_else(|| format!("Sandbox {action} failed.")));
    }
    if action == "status" {
        return Ok(result.stdout);
    }
    Ok([result.stdout.trim(), result.stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n"))
}

#[test]
fn desktop_exposes_only_the_three_fixed_cli_invocations() {
    assert_eq!(
        arguments("status").unwrap(),
        ["sandbox", "status", "--json"]
    );
    assert_eq!(arguments("setup").unwrap(), ["sandbox", "setup"]);
    assert_eq!(arguments("uninstall").unwrap(), ["sandbox", "uninstall"]);
    for invalid in ["", "logs", "setup --force", "daemon", "remove"] {
        assert!(arguments(invalid).is_err());
    }
}
