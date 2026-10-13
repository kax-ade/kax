//! Updating a vendor's CLI in place: `machine.providerCli.plan` and `machine.providerCli.update`.
//!
//! The vendor's own update command (`claude update`, `codex update` -- the descriptor's `cliUpdate`)
//! replaces its binary where it is installed. Any process still running the old build keeps
//! running it, so an update that left them alive would be an update that had not taken effect --
//! and a Codex app-server left behind keeps serving every new CADRE session from the old build.
//! So the update ends **every** process of that CLI on the machine first, CADRE's own and the
//! rest (a terminal session, an IDE agent), after the person has seen the list and confirmed it.
//!
//! # What counts as the vendor's process
//!
//! Matched by the executable the OS names for the pid, never by a command line: an argument that
//! merely mentions `claude` is not a Claude process. See [`is_cli_process`] for the rule, and the
//! two shapes it has to accept -- Claude's native installer runs a file named for its *version*
//! (`~/.local/share/claude/versions/2.1.280`), and Codex starts helpers (`codex-code-mode-host`)
//! beside its own binary. What it cannot see is a CLI launched through an interpreter (an npm
//! install runs as `node`); that process names `node`, and is left alone.
//!
//! # Order
//!
//! CADRE's own sessions are stopped first, through the manager, so each ends recorded rather than
//! as a crashed agent. Then every remaining process is asked to exit, and anything still running a
//! few seconds later is killed. Only then does the update run, so the binary it replaces is not
//! busy. Processes that survive (another user's, which this user cannot signal) are reported, and
//! the update still runs: they are named in the reply rather than silently left on the old build.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use cadre_daemon::SessionManager;
use cadre_protocol::generated::{
    DaemonEvent, MachineProviderCliPlan, MachineProviderCliPlanCmd, MachineProviderCliUpdateCmd,
    MachineProviderCliUpdated, ProviderCliProcess, Vendor,
};
use tokio::io::AsyncReadExt as _;

/// How long the vendor's update command may take. It downloads a release, so this is generous.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(600);
/// How long processes asked to exit get before they are killed.
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// How long a killed process gets to disappear before it is reported as a survivor.
const KILL_GRACE: Duration = Duration::from_secs(2);
/// How much of the update command's output is kept for the reply.
const MAX_OUTPUT_BYTES: usize = 16 * 1024;

/// Every running process as `(pid, executable path)`.
pub type ProcessLister = Arc<dyn Fn() -> Vec<(i64, String)> + Send + Sync>;

/// Answers both commands for one daemon. Shared by the local socket and every relay binding.
pub struct ProviderCliUpdater {
    manager: SessionManager,
    executables: crate::models::ProviderExecutables,
    processes: ProcessLister,
    now: Arc<dyn Fn() -> String + Send + Sync>,
}

impl ProviderCliUpdater {
    pub fn new(
        manager: SessionManager,
        executables: crate::models::ProviderExecutables,
        now: Arc<dyn Fn() -> String + Send + Sync>,
    ) -> Self {
        Self {
            manager,
            executables,
            processes: Arc::new(cadre_daemon_support::liveness::running_executables),
            now,
        }
    }

    /// Replace the process lister, for tests that must not see (or end) the real machine's CLIs.
    #[must_use]
    pub fn with_processes(mut self, processes: ProcessLister) -> Self {
        self.processes = processes;
        self
    }

    /// `machine.providerCli.plan`: what an update would stop and run. Changes nothing.
    pub fn plan(&self, cmd: &MachineProviderCliPlanCmd, may_write: bool) -> DaemonEvent {
        let request_id = Some(cmd.request_id.clone());
        let target = match self.target(cmd.vendor, may_write) {
            Ok(target) => target,
            Err(why) => return crate::models::refusal(&why, request_id, &*self.now),
        };
        DaemonEvent::MachineProviderCliPlan(MachineProviderCliPlan {
            r#type: MachineProviderCliPlan::TYPE.to_string(),
            machine_id: cmd.machine_id.clone(),
            request_id: cmd.request_id.clone(),
            vendor: cmd.vendor,
            command: target.argv(),
            processes: self.cli_processes(cmd.vendor),
            sessions: self.manager.executing_for(cmd.vendor).len() as i64,
        })
    }

    /// `machine.providerCli.update`: stop, end, update. See the module header for the order.
    pub async fn update(&self, cmd: &MachineProviderCliUpdateCmd, may_write: bool) -> DaemonEvent {
        let request_id = Some(cmd.request_id.clone());
        let target = match self.target(cmd.vendor, may_write) {
            Ok(target) => target,
            Err(why) => return crate::models::refusal(&why, request_id, &*self.now),
        };
        let sessions = self.manager.stop_vendor(cmd.vendor).await;
        let running = self.cli_processes(cmd.vendor);
        let (ended, survivors) = end_processes(&running).await;
        match run_update(&target.executable, &target.args, UPDATE_TIMEOUT).await {
            Ok(output) => DaemonEvent::MachineProviderCliUpdated(MachineProviderCliUpdated {
                r#type: MachineProviderCliUpdated::TYPE.to_string(),
                machine_id: cmd.machine_id.clone(),
                request_id: cmd.request_id.clone(),
                vendor: cmd.vendor,
                sessions: sessions as i64,
                ended: ended as i64,
                survivors,
                output,
            }),
            Err(why) => crate::models::refusal(
                &format!(
                    "{} could not be updated: {why}",
                    cadre_protocol::providers::descriptor(cmd.vendor).label
                ),
                request_id,
                &*self.now,
            ),
        }
    }

    /// The executable and arguments the update runs, or why there are none.
    fn target(&self, vendor: Vendor, may_write: bool) -> Result<Target, String> {
        let descriptor = cadre_protocol::providers::descriptor(vendor);
        if !may_write {
            return Err(format!(
                "only the machine's owner can update {} on it",
                descriptor.label
            ));
        }
        if descriptor.cli_update.is_empty() {
            return Err(format!(
                "{} has no update command; install a newer version from its install page",
                descriptor.label
            ));
        }
        let executable = (self.executables)()
            .into_iter()
            .find(|(candidate, _)| *candidate == vendor)
            .and_then(|(_, found)| found.path)
            .ok_or_else(|| format!("CADRE could not find {} on this machine", descriptor.label))?;
        Ok(Target {
            executable,
            args: descriptor
                .cli_update
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect(),
        })
    }

    /// Every running process of `vendor`'s CLI, this daemon excluded.
    fn cli_processes(&self, vendor: Vendor) -> Vec<ProviderCliProcess> {
        let command = cli_command(vendor);
        let own = i64::from(std::process::id());
        let mut found: Vec<ProviderCliProcess> = (self.processes)()
            .into_iter()
            .filter(|(pid, path)| *pid != own && is_cli_process(command, path))
            .map(|(pid, executable)| ProviderCliProcess { pid, executable })
            .collect();
        found.sort_by_key(|process| process.pid);
        found
    }
}

struct Target {
    executable: String,
    args: Vec<String>,
}

impl Target {
    fn argv(&self) -> Vec<String> {
        std::iter::once(self.executable.clone())
            .chain(self.args.iter().cloned())
            .collect()
    }
}

/// The file name a vendor's CLI is installed under: the descriptor's executable name.
fn cli_command(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "gemini",
    }
}

/// Whether the executable at `path` is the `command` CLI (`claude`, `codex`) or a helper it ships.
///
/// Three shapes, all judged from the path alone so the rule can be tested without processes:
///
/// - **The CLI by name**: the file is `command` (`command.exe` on Windows).
/// - **Claude's native layout**: a file inside `…/claude/versions/`, which the installer names for
///   the release (`2.1.280`) and links `~/.local/bin/claude` to. Measured on this machine: the OS
///   reports that versioned path for a running `claude`, never the link.
/// - **A helper beside the CLI**: a file named `command-…` in a directory that also holds the CLI
///   itself, as Codex's `codex-code-mode-host` does. The sibling check is what keeps an unrelated
///   tool that only shares a prefix (a `claude-something` on `PATH`) out.
///
/// Never an application bundle (`Claude.app` is the desktop app, not the CLI), nor the Windows
/// desktop app's `AnthropicClaude` install.
#[must_use]
pub fn is_cli_process(command: &str, path: &str) -> bool {
    let path = path.strip_suffix(" (deleted)").unwrap_or(path);
    if path.contains(".app/Contents/") || path.to_ascii_lowercase().contains("anthropicclaude") {
        return false;
    }
    let parts: Vec<&str> = path.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let Some(file) = parts.last() else {
        return false;
    };
    let stem = file
        .strip_suffix(".exe")
        .or_else(|| file.strip_suffix(".EXE"))
        .unwrap_or(file);
    let same = |a: &str, b: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    if same(stem, command) {
        return true;
    }
    if parts.len() >= 3
        && same(parts[parts.len() - 2], "versions")
        && same(parts[parts.len() - 3], command)
    {
        return true;
    }
    let prefix = format!("{command}-");
    let has_prefix = if cfg!(windows) {
        stem.to_ascii_lowercase().starts_with(&prefix)
    } else {
        stem.starts_with(&prefix)
    };
    has_prefix
        && Path::new(path).parent().is_some_and(|dir| {
            dir.join(command).is_file() || dir.join(format!("{command}.exe")).is_file()
        })
}

/// Ask every process to exit, then kill whatever is still running after [`EXIT_GRACE`]. Returns how
/// many are gone and the ones that are not.
async fn end_processes(processes: &[ProviderCliProcess]) -> (usize, Vec<ProviderCliProcess>) {
    use cadre_daemon_support::liveness::{is_running, terminate};
    for process in processes {
        let _ = terminate(process.pid, false);
    }
    let still = |set: &[ProviderCliProcess]| -> Vec<ProviderCliProcess> {
        set.iter().filter(|p| is_running(p.pid)).cloned().collect()
    };
    let mut remaining = wait_for_exit(processes, EXIT_GRACE, still).await;
    if !remaining.is_empty() {
        for process in &remaining {
            let _ = terminate(process.pid, true);
        }
        remaining = wait_for_exit(&remaining, KILL_GRACE, still).await;
    }
    (processes.len() - remaining.len(), remaining)
}

async fn wait_for_exit(
    set: &[ProviderCliProcess],
    grace: Duration,
    still: impl Fn(&[ProviderCliProcess]) -> Vec<ProviderCliProcess>,
) -> Vec<ProviderCliProcess> {
    let deadline = tokio::time::Instant::now() + grace;
    loop {
        let remaining = still(set);
        if remaining.is_empty() || tokio::time::Instant::now() >= deadline {
            return remaining;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Run the update command and return its combined output, or why it failed.
async fn run_update(
    executable: &str,
    args: &[String],
    deadline: Duration,
) -> Result<String, String> {
    let mut command = tokio::process::Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|err| err.to_string())?;
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err("the update command was started without its output pipes".into());
    };
    let collect = async {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let (a, b) = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
        a.and(b)?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out, err))
    };
    let (status, out, err) = tokio::time::timeout(deadline, collect)
        .await
        .map_err(|_| {
            format!(
                "the update did not finish within {} seconds",
                deadline.as_secs()
            )
        })?
        .map_err(|err| err.to_string())?;
    let mut text = String::from_utf8_lossy(&out).into_owned();
    let err = String::from_utf8_lossy(&err);
    if !err.trim().is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&err);
    }
    let text = bounded(text.trim());
    if status.success() {
        Ok(text)
    } else if text.is_empty() {
        Err(format!("the update command exited with {status}"))
    } else {
        Err(text)
    }
}

/// The last [`MAX_OUTPUT_BYTES`] of `text`, on a character boundary: an update prints its result
/// last, so the tail is the part worth keeping.
fn bounded(text: &str) -> String {
    if text.len() <= MAX_OUTPUT_BYTES {
        return text.to_owned();
    }
    let mut start = text.len() - MAX_OUTPUT_BYTES;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cli_is_recognised_by_its_executable_and_nothing_else_is() {
        assert!(is_cli_process("claude", "/usr/local/bin/claude"));
        assert!(is_cli_process(
            "codex",
            "/Users/u/.codex/packages/standalone/releases/0.162.1/bin/codex"
        ));
        // Claude's native installer runs a file named for the release.
        assert!(is_cli_process(
            "claude",
            "/Users/u/.local/share/claude/versions/2.1.280"
        ));
        assert!(!is_cli_process(
            "codex",
            "/Users/u/.local/share/claude/versions/2.1.280"
        ));
        // The desktop apps are not the CLI.
        assert!(!is_cli_process(
            "claude",
            "/Applications/Claude.app/Contents/MacOS/Claude"
        ));
        assert!(!is_cli_process(
            "claude",
            r"C:\Users\u\AppData\Local\AnthropicClaude\app-1.0\claude.exe"
        ));
        // A command line that mentions the CLI is not the CLI.
        assert!(!is_cli_process("claude", "/usr/bin/node"));
        assert!(!is_cli_process("claude", "/opt/tools/claudeish"));
        assert!(!is_cli_process("claude", ""));
        // On Unix the comparison is exact: `Claude` is a different file.
        if !cfg!(windows) {
            assert!(!is_cli_process("claude", "/opt/Claude"));
        }
    }

    #[test]
    fn a_helper_counts_only_beside_the_cli_it_belongs_to() {
        let dir = tempfile::tempdir().expect("tempdir");
        let helper = dir.path().join("codex-code-mode-host");
        std::fs::write(&helper, b"").expect("write");
        let helper = helper.display().to_string();
        assert!(
            !is_cli_process("codex", &helper),
            "no codex beside it: an unrelated tool"
        );
        std::fs::write(dir.path().join("codex"), b"").expect("write");
        assert!(is_cli_process("codex", &helper));
    }

    /// A real process of the CLI is listed, ended, and the update command runs after it.
    ///
    /// The process list is limited to this test's temp dir, so the machine's own `claude` and
    /// `codex` -- including the session running these tests -- are never touched.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_update_ends_the_listed_processes_and_then_runs_the_update_command() {
        use cadre_protocol::generated::ProviderExecutable;
        let dir = tempfile::tempdir().expect("tempdir");
        // The fake CLI is **this test binary**, copied under the CLI's name and run as the ignored
        // `sleeper` below. Not a copy of `/bin/sleep`: macOS kills a platform binary copied out of
        // its system location at launch (exit 137), so that "CLI" was dead from the start and the
        // ordering assertion passed with the update run first.
        let cli = dir.path().join("claude");
        std::fs::copy(std::env::current_exe().expect("test binary"), &cli).expect("copy");
        let mut running = std::process::Command::new(&cli)
            .args(["--exact", "provider_cli::tests::sleeper", "--ignored"])
            .env(SLEEPER, "1")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn");
        let pid = i64::from(running.id());
        let started = std::time::Instant::now();
        while !cadre_daemon_support::liveness::running_executables()
            .iter()
            .any(|(listed, _)| *listed == pid)
        {
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "the fake CLI never started"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            running.try_wait().expect("try_wait").is_none(),
            "the fake CLI is running before anything is asked of it"
        );
        // Reaped the moment it exits, as a real parent does: an unreaped child stays a zombie, and
        // `kill -0` in the script below would see it as still running.
        let exited = std::thread::spawn(move || running.wait().expect("wait"));

        let updater_script = dir.path().join("updater.sh");
        let marker = dir.path().join("ran-after");
        std::fs::write(
            &updater_script,
            format!(
                "#!/bin/sh\n\
                 # Records whether the CLI was still running when the update ran.\n\
                 if kill -0 {pid} 2>/dev/null; then echo busy > '{marker}'; else echo free > '{marker}'; fi\n\
                 echo \"updated via $1\"\n",
                marker = marker.display(),
            ),
        )
        .expect("write script");
        std::fs::set_permissions(
            &updater_script,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .expect("chmod");

        let script = updater_script.display().to_string();
        let executables: crate::models::ProviderExecutables = Arc::new(move || {
            vec![(
                Vendor::Claude,
                serde_json::from_value::<ProviderExecutable>(serde_json::json!({ "path": script }))
                    .expect("an executable report"),
            )]
        });
        // Canonical, because the OS names the running file by its real path: macOS's temp dir is
        // `/var/…`, a link to `/private/var/…`.
        let root = std::fs::canonicalize(dir.path())
            .expect("canonical")
            .display()
            .to_string();
        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let updater = ProviderCliUpdater::new(manager, executables, Arc::new(|| "t".to_owned()))
            .with_processes(Arc::new(move || {
                cadre_daemon_support::liveness::running_executables()
                    .into_iter()
                    .filter(|(_, path)| path.starts_with(&root))
                    .collect()
            }));
        let plan_cmd = MachineProviderCliPlanCmd {
            r#type: MachineProviderCliPlanCmd::TYPE.to_string(),
            machine_id: "m".into(),
            request_id: "r1".into(),
            vendor: Vendor::Claude,
        };

        // Not the owner: refused, and nothing is touched.
        assert!(matches!(
            updater.plan(&plan_cmd, false),
            DaemonEvent::SessionEvent(_)
        ));

        let DaemonEvent::MachineProviderCliPlan(plan) = updater.plan(&plan_cmd, true) else {
            panic!("a plan");
        };
        assert_eq!(
            plan.command,
            vec![updater_script.display().to_string(), "update".to_owned()]
        );
        assert_eq!(
            plan.processes.iter().map(|p| p.pid).collect::<Vec<_>>(),
            vec![pid],
            "the running CLI is listed: {:?}",
            plan.processes
        );
        assert!(!exited.is_finished(), "a plan ends nothing");

        let update_cmd = MachineProviderCliUpdateCmd {
            r#type: MachineProviderCliUpdateCmd::TYPE.to_string(),
            machine_id: "m".into(),
            request_id: "r2".into(),
            vendor: Vendor::Claude,
        };
        let DaemonEvent::MachineProviderCliUpdated(done) = updater.update(&update_cmd, true).await
        else {
            panic!("an update");
        };
        assert_eq!(done.ended, 1);
        assert!(done.survivors.is_empty());
        assert_eq!(done.output, "updated via update");
        assert!(exited.is_finished(), "the CLI was ended");
        assert_eq!(
            std::fs::read_to_string(&marker).expect("marker").trim(),
            "free",
            "the update ran only after the CLI had exited"
        );
    }

    const SLEEPER: &str = "CADRE_PROVIDER_CLI_TEST_SLEEPER";

    /// Not a test: the body the fake CLI above runs. Ignored, and inert without its variable.
    #[test]
    #[ignore = "run only as the fake CLI process"]
    fn sleeper() {
        if std::env::var_os(SLEEPER).is_some() {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    #[test]
    fn a_vendor_with_no_update_command_is_refused() {
        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let updater =
            ProviderCliUpdater::new(manager, Arc::new(Vec::new), Arc::new(|| "t".to_owned()))
                .with_processes(Arc::new(Vec::new));
        let cmd = MachineProviderCliPlanCmd {
            r#type: MachineProviderCliPlanCmd::TYPE.to_string(),
            machine_id: "m".into(),
            request_id: "r".into(),
            vendor: Vendor::Gemini,
        };
        let DaemonEvent::SessionEvent(refused) = updater.plan(&cmd, true) else {
            panic!("a refusal");
        };
        let message = refused
            .event
            .data
            .as_ref()
            .and_then(|d| d["message"].as_str())
            .unwrap_or("");
        assert!(message.contains("no update command"), "{message}");
    }

    #[test]
    fn long_output_keeps_its_tail() {
        let text = format!("{}END", "x".repeat(MAX_OUTPUT_BYTES * 2));
        let kept = bounded(&text);
        assert!(kept.ends_with("END"));
        assert!(kept.len() <= MAX_OUTPUT_BYTES + "…".len());
    }
}
