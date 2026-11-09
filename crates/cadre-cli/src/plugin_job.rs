//! Native owner of sleep prevention for an explicitly started detached plugin runner.
//! The runner keeps its existing cancellation/result protocol. No provider call is retried.
use std::{
    ffi::OsString,
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    process::{ExitCode, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const FLAG: &str = "--plugin-job-runner";
const MAX_HOLD: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY: Duration = Duration::from_secs(60);

/// Early dispatch only: a malformed helper invocation must not start a daemon or a second job.
pub fn dispatch(args: impl IntoIterator<Item = OsString>) -> Option<ExitCode> {
    let args: Vec<_> = args.into_iter().collect();
    if args.get(1).is_none_or(|arg| arg != FLAG) {
        return None;
    }
    if args.len() != 5 {
        eprintln!("cadre: invalid plugin runner invocation");
        return Some(ExitCode::from(2));
    }
    let node = PathBuf::from(&args[2]);
    let script = PathBuf::from(&args[3]);
    let dir = PathBuf::from(&args[4]);
    if !node.is_absolute()
        || !script.is_absolute()
        || !dir.is_absolute()
        || !node.is_file()
        || !script.is_file()
        || !dir.is_dir()
    {
        eprintln!("cadre: plugin runner paths must name existing absolute files and directory");
        return Some(ExitCode::from(2));
    }
    Some(match run(&node, &script, &dir) {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("cadre: plugin runner failed: {error}");
            ExitCode::from(1)
        }
    })
}

fn record(dir: &Path, state: &str, warning: Option<&str>) -> std::io::Result<()> {
    let updated = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let payload = serde_json::to_vec(
        &serde_json::json!({"schema":1,"state":state,"warning":warning,"updatedAt":updated}),
    )?;
    // Exclusive temporary file + platform replacement keeps readers from observing a partial
    // payload. No token, command, workspace path, provider output or arbitrary error text is
    // recorded.
    let temporary = dir.join(format!(
        ".sleep-prevention-{}-{updated}.tmp",
        std::process::id()
    ));
    let written = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(&payload)?;
        replace_status(&temporary, &dir.join("sleep-prevention.json"))
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

fn replace_status(temporary: &Path, destination: &Path) -> std::io::Result<()> {
    match std::fs::rename(temporary, destination) {
        Ok(()) => Ok(()),
        Err(_error) if destination.is_file() => {
            std::fs::remove_file(destination)?;
            std::fs::rename(temporary, destination).map_err(|replacement| {
                std::io::Error::new(
                    replacement.kind(),
                    format!("could not replace status file after removing the old payload: {replacement}"),
                )
            })
        }
        Err(error) => Err(error),
    }
}

fn run(node: &Path, script: &Path, dir: &Path) -> Result<u8, String> {
    let mut command = cadre_process::command(node);
    command
        .arg(script)
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().map_err(|_| "the runner could not start")?;
    let disabled = std::env::var("CADRE_KEEP_AWAKE").as_deref() == Ok("0");
    let started = Instant::now();
    let mut retry = started;
    let mut last_record = started - Duration::from_secs(5);
    let mut guard = None;
    let mut state = if disabled { "disabled" } else { "unavailable" };
    let mut warning = None;
    let mut warned_storage = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                drop(guard);
                let _ = record(dir, "released", warning);
                return Ok(status
                    .code()
                    .and_then(|code| u8::try_from(code).ok())
                    .unwrap_or(1));
            }
            Ok(None) => {}
            Err(_) => {
                // Do not start another runner or kill an unverified PID on a wait error.
                drop(guard);
                let _ = record(dir, "unavailable", Some("Runner status is unavailable; sleep prevention was released. Check the existing run before retrying."));
                return Err("the owned runner could not be observed".into());
            }
        }
        let now = Instant::now();
        if !disabled && now.duration_since(started) >= MAX_HOLD {
            if state != "limit" {
                guard = None;
                state = "limit";
                warning = Some("The six-hour sleep-prevention limit was reached. Work continues; the machine may sleep.");
            }
        } else if !disabled && now >= retry {
            let result = match guard.as_mut() {
                Some(guard) => check(guard),
                None => acquire().map(|held| {
                    guard = Some(held);
                }),
            };
            match result {
                Ok(()) => {
                    state = "held";
                    warning = None;
                }
                Err(_) => {
                    guard = None;
                    state = "unavailable";
                    warning = Some(
                        "Sleep prevention is unavailable. Work continues; the machine may sleep.",
                    );
                }
            }
            retry = now + RETRY;
        }
        if now.duration_since(last_record) >= Duration::from_secs(5) {
            if record(dir, state, warning).is_err() && !warned_storage {
                eprintln!("cadre: plugin sleep-prevention status could not be recorded");
                warned_storage = true;
            }
            last_record = now;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
type Inhibitor = cadre_daemon_support::power::SleepInhibitor;
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
type Inhibitor = ();
fn acquire() -> Result<Inhibitor, String> {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        Inhibitor::acquire()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        Err("unsupported operating system".into())
    }
}
fn check(guard: &mut Inhibitor) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        guard.check()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = guard;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn only_an_exact_early_helper_invocation_is_dispatched() {
        assert!(dispatch(["cadre", "status"].map(OsString::from)).is_none());
        assert_eq!(
            dispatch(["cadre", FLAG].map(OsString::from)),
            Some(ExitCode::from(2))
        );
        assert!(dispatch(["cadre", "up", FLAG].map(OsString::from)).is_none());
    }
    #[test]
    fn incomplete_or_relative_paths_cannot_start_a_runner() {
        assert_eq!(
            dispatch(["cadre", FLAG, "node", "runner.mjs", "."].map(OsString::from)),
            Some(ExitCode::from(2))
        );
    }

    #[test]
    fn status_record_replaces_an_existing_payload() {
        let dir =
            std::env::temp_dir().join(format!("cadre plugin status-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        record(&dir, "held", None).unwrap();
        record(&dir, "released", Some("done")).unwrap();
        let status: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join("sleep-prevention.json")).unwrap()).unwrap();
        assert_eq!(status["state"], "released");
        assert_eq!(status["warning"], "done");
        fs::remove_dir_all(dir).unwrap();
    }
}
