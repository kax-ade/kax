//! Restart Codex's shared local app-server daemon through its own CLI supervisor.

use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::Duration;

use cadre_adapter::codex::{codex_app_server_env, resolve_codex_app_server_command};
use cadre_adapter::path_search::{PathSearchDeps, Platform};
use cadre_protocol::generated::{
    DaemonEvent, MachineCodexDaemonRestartCmd, MachineCodexDaemonResult,
};
use tokio::io::{AsyncRead, AsyncReadExt as _};

const RESTART_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_STDERR_BYTES: usize = 8192;
const STDERR_AFTER_EXIT: Duration = Duration::from_millis(200);

/// Both loopback and relay hosts call this; the latter admits only the machine owner.
pub async fn restart(
    cmd: &MachineCodexDaemonRestartCmd,
    may_write: bool,
    now: &(dyn Fn() -> String + Send + Sync),
) -> DaemonEvent {
    if !may_write {
        return crate::models::refusal(
            "only the machine's owner can restart its Codex app-server daemon",
            Some(cmd.request_id.clone()),
            now,
        );
    }
    let result = async {
        let resolved = resolve_codex_app_server_command(&PathSearchDeps::host())?;
        let env = codex_app_server_env(
            &resolved.path_dirs,
            &std::env::vars().collect(),
            Platform::host(),
            &BTreeMap::new(),
        );
        let mut command = tokio::process::Command::new(&resolved.command);
        if let Some(env) = env {
            command.envs(env);
        }
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        run_restart(command, RESTART_TIMEOUT).await
    }
    .await;
    match result {
        Ok(()) => DaemonEvent::MachineCodexDaemonResult(MachineCodexDaemonResult {
            r#type: MachineCodexDaemonResult::TYPE.to_string(),
            machine_id: cmd.machine_id.clone(),
            request_id: cmd.request_id.clone(),
        }),
        Err(err) => crate::models::refusal(
            &format!("Codex app-server daemon could not be restarted: {err}"),
            Some(cmd.request_id.clone()),
            now,
        ),
    }
}

async fn run_restart(
    mut command: tokio::process::Command,
    deadline: Duration,
) -> Result<(), String> {
    // Use the vendor's supervisor; killing processes by name could stop unrelated sessions.
    command
        .args(["app-server", "daemon", "restart"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|err| err.to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "the Codex CLI was started without a stderr pipe".to_string())?;
    let mut retained = Vec::with_capacity(MAX_STDERR_BYTES);
    // A persistent daemon may inherit stderr; its open pipe must not hide the supervisor's exit.
    let status = async {
        let drain = read_bounded(stderr, &mut retained);
        tokio::pin!(drain);
        let (status, drained) = tokio::time::timeout(deadline, async {
            tokio::select! {
                status = child.wait() => Ok::<_, std::io::Error>((status?, false)),
                drained = &mut drain => {
                    drained?;
                    Ok((child.wait().await?, true))
                }
            }
        })
        .await
        .map_err(|_| {
            "Codex CLI did not finish within 30 seconds; daemon may still be restarting."
                .to_string()
        })?
        .map_err(|err| err.to_string())?;
        if !drained {
            if let Ok(drained) = tokio::time::timeout(STDERR_AFTER_EXIT, &mut drain).await {
                drained.map_err(|err| err.to_string())?;
            }
        }
        Ok::<_, String>(status)
    }
    .await;
    let detail = String::from_utf8_lossy(&retained);
    let detail: String = detail.trim().chars().take(4096).collect();
    let status = status.map_err(|error| {
        if detail.is_empty() {
            error
        } else {
            format!("{error}\n{detail}")
        }
    })?;
    if status.success() {
        return Ok(());
    }
    Err(if detail.is_empty() {
        format!("the Codex CLI exited with {status}")
    } else {
        detail
    })
}

async fn read_bounded(
    mut stderr: impl AsyncRead + Unpin,
    retained: &mut Vec<u8>,
) -> std::io::Result<()> {
    let mut chunk = [0_u8; 2048];
    loop {
        let read = stderr.read(&mut chunk).await?;
        if read == 0 {
            return Ok(());
        }
        let keep = read.min(MAX_STDERR_BYTES - retained.len());
        retained.extend_from_slice(&chunk[..keep]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_observer_is_refused_before_a_cli_is_started() {
        let cmd = MachineCodexDaemonRestartCmd {
            r#type: MachineCodexDaemonRestartCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            request_id: "restart-1".to_string(),
        };
        let event = restart(&cmd, false, &|| "now".to_string()).await;
        let value = serde_json::to_value(event).unwrap();
        assert_eq!(value["requestId"], "restart-1");
        assert!(value.to_string().contains("only the machine's owner"));
    }

    #[cfg(unix)]
    fn script(body: &str) -> (std::path::PathBuf, tokio::process::Command) {
        use std::os::unix::fs::PermissionsExt as _;
        let path =
            std::env::temp_dir().join(format!("cadre-codex-restart-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Run by `sh`, not exec'd: a sibling test forking while this file was open for writing
        // holds that descriptor until its own exec, and Linux refuses to exec a file open for
        // writing (ETXTBSY, "Text file busy"). `sh` only reads it, and still sees the arguments
        // `run_restart` appends as `$*`, with the script's path as `$0`.
        let mut command = tokio::process::Command::new("/bin/sh");
        command.arg(&path);
        (path, command)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restart_uses_the_selected_program_and_the_vendor_supervisor() {
        let (path, command) = script("test \"$*\" = 'app-server daemon restart'");
        assert_eq!(run_restart(command, RESTART_TIMEOUT).await, Ok(()));
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unsupported_cli_and_spawn_errors_are_reported() {
        let (path, command) = script("echo 'unrecognized subcommand daemon' >&2; exit 2");
        assert_eq!(
            run_restart(command, RESTART_TIMEOUT).await,
            Err("unrecognized subcommand daemon".to_string())
        );
        std::fs::remove_file(&path).unwrap();
        assert!(
            run_restart(tokio::process::Command::new(path), RESTART_TIMEOUT)
                .await
                .is_err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_hung_cli_is_bounded() {
        let (path, command) = script("echo 'startup diagnostic' >&2; exec sleep 20");
        let error = run_restart(command, Duration::from_secs(5))
            .await
            .unwrap_err();
        std::fs::remove_file(path).unwrap();
        assert!(error.contains("daemon may still be restarting"));
        assert!(error.contains("startup diagnostic"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn noisy_stderr_is_drained_with_a_bounded_diagnostic() {
        let noisy = vec![b'x'; MAX_STDERR_BYTES * 64];
        let mut retained = Vec::new();
        read_bounded(&noisy[..], &mut retained).await.unwrap();
        assert_eq!(retained.len(), MAX_STDERR_BYTES);
        assert!(retained.iter().all(|byte| *byte == b'x'));

        let (path, command) = script(
            "i=0; while [ $i -lt 4096 ]; do printf 'failure detail repeated to fill the pipe\\n' >&2; i=$((i + 1)); done; exit 2",
        );
        let diagnostic = run_restart(command, RESTART_TIMEOUT).await.unwrap_err();
        assert_eq!(diagnostic.chars().count(), 4096);
        assert!(diagnostic.starts_with("failure detail repeated to fill the pipe"));
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_inherited_stderr_pipe_does_not_delay_the_supervisor_result_or_kill_the_daemon() {
        for exit in [0, 2] {
            let (path, command) = script(&format!(
                "sleep 20 >&2 &\nprintf '%s' \"$!\" > \"${{0}}.pid\"\necho 'supervisor diagnostic' >&2\nexit {exit}"
            ));
            let result = run_restart(command, Duration::from_secs(5)).await;
            let pid_file = path.with_extension("pid");
            let pid = std::fs::read_to_string(&pid_file)
                .unwrap_or_else(|err| panic!("{pid_file:?}: {err}; supervisor result: {result:?}"));
            let alive = std::process::Command::new("kill")
                .args(["-0", pid.trim()])
                .status()
                .unwrap()
                .success();
            // Stop only the child this test created, after observing that restart left it alive.
            let _ = std::process::Command::new("kill").arg(pid.trim()).status();
            std::fs::remove_file(path).unwrap();
            std::fs::remove_file(pid_file).unwrap();
            assert!(
                alive,
                "the persistent daemon must survive the supervisor's exit"
            );
            assert_eq!(
                result,
                if exit == 0 {
                    Ok(())
                } else {
                    Err("supervisor diagnostic".to_string())
                }
            );
        }
    }
}
