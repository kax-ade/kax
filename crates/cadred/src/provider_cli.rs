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
//! # What the confirmation binds
//!
//! The plan is what the person saw, and the update acts on **that** and nothing else. The update
//! command carries the plan's command and process list back: a command that has changed since (the
//! executable setting was edited) is refused, a listed process is signalled only while its pid,
//! executable and start time all still match -- a pid the OS has handed to another program is left
//! alone -- and a process that started after the confirmation is reported rather than closed. Only
//! one update per vendor runs at a time on the machine, so a second window cannot end the first
//! one's update command, which is itself a process of the CLI it is updating.
//!
//! # Order
//!
//! CADRE's own sessions are stopped first, through the manager, so each ends recorded rather than
//! as a crashed agent. Then every remaining process is asked to exit, and anything still running a
//! few seconds later is killed. Only then does the update run, so the binary it replaces is not
//! busy. Processes that survive (another user's, which this user cannot signal) are reported, and
//! the update still runs: they are named in the reply rather than silently left on the old build.

use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_daemon::SessionManager;
use cadre_protocol::generated::{
    DaemonEvent, MachineProviderCliOutput, MachineProviderCliPlan, MachineProviderCliPlanCmd,
    MachineProviderCliUpdateCmd, MachineProviderCliUpdated, ProviderCliProcess, Vendor,
};
use tokio::io::{AsyncRead, AsyncReadExt as _};

/// How long the vendor's update command may take. It downloads a release, so this is generous.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(600);
/// How long the update command's output is still read after the command itself has exited.
const OUTPUT_DRAIN: Duration = Duration::from_secs(2);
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
        let target = match self
            .target(cmd.vendor, may_write)
            .and_then(|target| refuse_while_updating(cmd.vendor).map(|()| target))
        {
            Ok(target) => target,
            Err(why) => return crate::models::refusal(&why, request_id, &*self.now),
        };
        let sessions = self.manager.executing_for(cmd.vendor);
        DaemonEvent::MachineProviderCliPlan(MachineProviderCliPlan {
            r#type: MachineProviderCliPlan::TYPE.to_string(),
            machine_id: cmd.machine_id.clone(),
            request_id: cmd.request_id.clone(),
            vendor: cmd.vendor,
            command: target.argv(),
            processes: self.cli_processes(cmd.vendor, &target.executable),
            sessions: sessions.len() as i64,
            session_ids: sessions,
        })
    }

    /// `machine.providerCli.update`: stop, end, update -- bound to the confirmed plan. See the
    /// module header for the order and for what the confirmation binds.
    ///
    /// `on_output` receives the update command's output as it is written, as
    /// `machine.providerCli.output` events for the caller to send ahead of the final answer.
    pub async fn update(
        &self,
        cmd: &MachineProviderCliUpdateCmd,
        may_write: bool,
        on_output: &(dyn Fn(DaemonEvent) + Send + Sync),
    ) -> DaemonEvent {
        let request_id = Some(cmd.request_id.clone());
        let refuse = |why: String| crate::models::refusal(&why, request_id.clone(), &*self.now);
        let target = match self.target(cmd.vendor, may_write) {
            Ok(target) => target,
            Err(why) => return refuse(why),
        };
        let label = cadre_protocol::providers::descriptor(cmd.vendor).label;
        if target.argv() != cmd.command {
            return refuse(format!(
                "the {label} update command changed after it was confirmed; check again before updating"
            ));
        }
        let Some(_running) = UpdateGuard::take(cmd.vendor) else {
            return refuse(format!(
                "an update of {label} is already running on this machine"
            ));
        };
        // **No chat of this vendor resumes until the update is over (#1371).** The chats stopped
        // below stay resting rather than retired, so a message typed into one would otherwise
        // start the old binary mid-update. Held until this function returns, whichever way.
        let _resting = VendorUpdateMark::begin(&self.manager, cmd.vendor);
        // The confirmed chats only: one started after the plan was never shown, so it keeps running
        // (its process then appears below as unconfirmed rather than being closed).
        let sessions = match self
            .manager
            .stop_sessions(cmd.vendor, &cmd.session_ids)
            .await
        {
            Ok(sessions) => sessions,
            Err(why) => return refuse(format!("could not stop Cadre's {label} sessions: {why}")),
        };
        // Read again *after* CADRE's own sessions have stopped: what is still running now is what
        // has to be closed. Each confirmed process is matched on pid, executable and start time.
        let now_running = self.cli_processes(cmd.vendor, &target.executable);
        let (confirmed, unconfirmed): (Vec<_>, Vec<_>) = now_running
            .into_iter()
            .partition(|now| cmd.processes.iter().any(|seen| same_process(seen, now)));
        let (ended, survivors) = end_processes(&confirmed).await;
        let forward = |text: String| {
            on_output(DaemonEvent::MachineProviderCliOutput(
                MachineProviderCliOutput {
                    r#type: MachineProviderCliOutput::TYPE.to_string(),
                    machine_id: cmd.machine_id.clone(),
                    request_id: cmd.request_id.clone(),
                    vendor: cmd.vendor,
                    text,
                },
            ));
        };
        match run_update(&target.executable, &target.args, UPDATE_TIMEOUT, &forward).await {
            Ok(output) => DaemonEvent::MachineProviderCliUpdated(MachineProviderCliUpdated {
                r#type: MachineProviderCliUpdated::TYPE.to_string(),
                machine_id: cmd.machine_id.clone(),
                request_id: cmd.request_id.clone(),
                vendor: cmd.vendor,
                sessions: sessions as i64,
                ended: ended as i64,
                survivors,
                unconfirmed,
                output,
            }),
            Err(why) => refuse(format!("{label} could not be updated: {why}")),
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
        if let Some(reason) = self.manager.provider_refusal(vendor) {
            return Err(reason);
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

    /// Every running process of `vendor`'s CLI, this daemon excluded: by name (see
    /// [`is_cli_process`]), or because it is the very executable the update will replace, whatever
    /// that file is called.
    fn cli_processes(&self, vendor: Vendor, resolved: &str) -> Vec<ProviderCliProcess> {
        let command = cli_command(vendor);
        let own = i64::from(std::process::id());
        let resolved = std::fs::canonicalize(resolved).ok();
        let mut found: Vec<ProviderCliProcess> = (self.processes)()
            .into_iter()
            .filter(|(pid, path)| {
                *pid != own
                    && (is_cli_process(command, ships_helpers(vendor), path)
                        || resolved.as_deref().is_some_and(|resolved| {
                            std::fs::canonicalize(path).ok().as_deref() == Some(resolved)
                        }))
            })
            .map(|(pid, executable)| ProviderCliProcess {
                pid,
                executable,
                start_token: cadre_daemon_support::liveness::start_token(pid),
                cwd: cadre_daemon_support::liveness::cwd_of(pid),
            })
            .collect();
        found.sort_by_key(|process| process.pid);
        found
    }
}

/// The vendors with an update running on this machine, across every surface: the local socket and
/// each relay binding hold their own [`ProviderCliUpdater`], so the guard cannot live on one.
static UPDATING: Mutex<Option<HashSet<Vendor>>> = Mutex::new(None);

/// Held for the length of one update; releases its vendor on drop, panics and early returns
/// included.
struct UpdateGuard(Vendor);

impl UpdateGuard {
    fn take(vendor: Vendor) -> Option<Self> {
        let mut updating = UPDATING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // `then`, not `then_some`: an eagerly built guard for a vendor already held would be dropped
        // here, under this lock -- deadlocking on it, and otherwise *releasing the holder's claim*.
        updating
            .get_or_insert_with(HashSet::new)
            .insert(vendor)
            .then(|| Self(vendor))
    }
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        let mut updating = UPDATING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(set) = updating.as_mut() {
            set.remove(&self.0);
        }
    }
}

/// Holds [`SessionManager::begin_vendor_update`] for one update, releasing it on drop -- early
/// returns and panics included, so a failed update never leaves a vendor's chats unresumable.
struct VendorUpdateMark {
    manager: SessionManager,
    vendor: Vendor,
}

impl VendorUpdateMark {
    fn begin(manager: &SessionManager, vendor: Vendor) -> Self {
        manager.begin_vendor_update(vendor);
        Self {
            manager: manager.clone(),
            vendor,
        }
    }
}

impl Drop for VendorUpdateMark {
    fn drop(&mut self) {
        self.manager.end_vendor_update(self.vendor);
    }
}

/// A plan asked for while an update runs would list that update's own command as a process to close.
fn refuse_while_updating(vendor: Vendor) -> Result<(), String> {
    let updating = UPDATING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if updating.as_ref().is_some_and(|set| set.contains(&vendor)) {
        return Err(format!(
            "an update of {} is already running on this machine",
            cadre_protocol::providers::descriptor(vendor).label
        ));
    }
    Ok(())
}

/// Whether `now` is the process `seen` described: same pid and executable, and the same start time
/// wherever both readings have one. A pid alone can have been handed to another program.
fn same_process(seen: &ProviderCliProcess, now: &ProviderCliProcess) -> bool {
    // Both start times are required: without one the pid cannot be told apart from a later process
    // given the same pid, and an identity that cannot be verified is never one that gets closed.
    seen.pid == now.pid
        && seen.executable == now.executable
        && seen.start_token.is_some()
        && seen.start_token == now.start_token
}

/// Whether `process` is still that process: running, under the same executable and start time.
/// Asked before every signal, so the pid of one that exited in between is never signalled.
fn still_the_same(process: &ProviderCliProcess) -> bool {
    use cadre_daemon_support::liveness::{executable_of, is_running, start_token};
    // The executable too, re-read each time: an `exec` keeps both the pid and the start time, so a
    // confirmed process that has since become another program must not be signalled as itself.
    is_running(process.pid)
        && process.start_token.is_some()
        && start_token(process.pid) == process.start_token
        && executable_of(process.pid).as_deref() == Some(process.executable.as_str())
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

/// Whether a vendor's CLI starts helper executables beside itself. Codex does
/// (`codex-code-mode-host`, `codex-windows-sandbox-setup`); Claude ships none, so for it a
/// `claude-…` file is never taken for part of the CLI.
fn ships_helpers(vendor: Vendor) -> bool {
    vendor == Vendor::Codex
}

/// The file name a vendor's CLI is installed under: the descriptor's executable name.
fn cli_command(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "agy",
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
/// - **A helper beside the CLI**, for a vendor that ships them (`helpers`): a file named
///   `command-…` in a directory whose `command` is a **regular file**, as in Codex's release
///   directory, where `codex-code-mode-host` sits beside `codex`. Not a link: a shared `bin`
///   directory holds the CLI as a link to its install, and an unrelated tool beside that link (a
///   `codex-something` installed into the same `bin`) is not part of it.
///
/// Never an application bundle (`Claude.app` is the desktop app, not the CLI), nor the Windows
/// desktop app's `AnthropicClaude` install.
#[must_use]
pub fn is_cli_process(command: &str, helpers: bool, path: &str) -> bool {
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
    let regular_file = |candidate: std::path::PathBuf| {
        std::fs::symlink_metadata(candidate).is_ok_and(|meta| meta.file_type().is_file())
    };
    helpers
        && has_prefix
        && Path::new(path).parent().is_some_and(|dir| {
            regular_file(dir.join(command)) || regular_file(dir.join(format!("{command}.exe")))
        })
}

/// Ask every process to exit, then kill whatever is still running after [`EXIT_GRACE`]. Returns how
/// many are gone and the ones that are not.
async fn end_processes(processes: &[ProviderCliProcess]) -> (usize, Vec<ProviderCliProcess>) {
    use cadre_daemon_support::liveness::terminate;
    for process in processes.iter().filter(|p| still_the_same(p)) {
        let _ = terminate(process.pid, false);
    }
    let still = |set: &[ProviderCliProcess]| -> Vec<ProviderCliProcess> {
        set.iter().filter(|p| still_the_same(p)).cloned().collect()
    };
    let mut remaining = wait_for_exit(processes, EXIT_GRACE, still).await;
    if !remaining.is_empty() {
        // Re-checked per process at the moment of the kill, not only at the end of the wait: a
        // process can exit and its pid be reused in between.
        for process in remaining.iter().filter(|p| still_the_same(p)) {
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

/// Read `stream` to its end, sending each non-blank line to `tx` as soon as it is complete.
///
/// A line ends at `\n` **or** `\r`: an updater redrawing a progress bar in place writes `\r`
/// and no `\n` until it finishes, so splitting on `\n` alone would show nothing until then. Bytes
/// are decoded a whole line at a time, so a character split across two reads stays whole. Each
/// line is sent newline-terminated; a last line with no terminator is sent at the end.
async fn pump_lines(
    mut stream: impl AsyncRead + Unpin,
    tx: tokio::sync::mpsc::UnboundedSender<String>,
) -> std::io::Result<()> {
    let send = |bytes: &[u8]| {
        let line = String::from_utf8_lossy(bytes);
        if !line.trim().is_empty() {
            // A closed receiver means the run already timed out; the rest is moot.
            let _ = tx.send(format!("{line}\n"));
        }
    };
    let mut pending = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            send(&pending);
            return Ok(());
        }
        pending.extend_from_slice(&chunk[..read]);
        while let Some(end) = pending.iter().position(|&b| b == b'\n' || b == b'\r') {
            send(&pending[..end]);
            pending.drain(..=end);
        }
    }
}

/// Run the update command, handing each line of its output to `on_output` as it is written, and
/// return the combined output, or why it failed.
///
/// Both streams are read line by line ([`pump_lines`]) and forwarded in arrival order, interleaved
/// as a terminal would show them.
async fn run_update(
    executable: &str,
    args: &[String],
    deadline: Duration,
    on_output: &(dyn Fn(String) + Send + Sync),
) -> Result<String, String> {
    let mut command = cadre_process::tokio_command(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|err| err.to_string())?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err("the update command was started without its output pipes".into());
    };
    let (lines_tx, mut lines_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    // A `JoinSet` aborts what it still holds when dropped: on a timeout, or when the updater left a
    // helper behind that inherited the pipes and keeps them open, the readers go with the run.
    let mut pumps = tokio::task::JoinSet::new();
    pumps.spawn(pump_lines(stdout, lines_tx.clone()));
    pumps.spawn(pump_lines(stderr, lines_tx));
    let run = async {
        let mut all = String::new();
        let mut take = |line: String| {
            on_output(line.clone());
            all.push_str(&line);
        };
        // Until the command exits, everything it writes is shown.
        let status = loop {
            tokio::select! {
                line = lines_rx.recv() => match line {
                    Some(line) => take(line),
                    None => break child.wait().await?,
                },
                status = child.wait() => break status?,
            }
        };
        // Then what is still in the pipes, but not for ever: the write end can outlive the command,
        // held by a helper it left running or leaked into an unrelated process spawned at the same
        // moment, and that holder's exit is not the update's.
        let drained = tokio::time::timeout(OUTPUT_DRAIN, async {
            while let Some(line) = lines_rx.recv().await {
                take(line);
            }
        })
        .await
        .is_ok();
        if drained {
            // A stream that failed rather than ended fails the run, as reading it whole once did.
            while let Some(pumped) = pumps.join_next().await {
                pumped.map_err(std::io::Error::other)??;
            }
        }
        Ok::<_, std::io::Error>((status, all))
    };
    let (status, all) = tokio::time::timeout(deadline, run)
        .await
        .map_err(|_| {
            format!(
                "the update did not finish within {} seconds",
                deadline.as_secs()
            )
        })?
        .map_err(|err| err.to_string())?;
    let text = bounded(all.trim());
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
    #[cfg(unix)]
    use cadre_protocol::generated::ProviderExecutable;

    /// Claude, with its helper rule read from `ships_helpers` as `cli_processes` reads it.
    fn cli(path: &str) -> bool {
        is_cli_process("claude", ships_helpers(Vendor::Claude), path)
    }

    #[test]
    fn the_cli_is_recognised_by_its_executable_and_nothing_else_is() {
        assert!(cli("/usr/local/bin/claude"));
        assert!(is_cli_process(
            "codex",
            true,
            "/Users/u/.codex/packages/standalone/releases/0.162.1/bin/codex"
        ));
        // Claude's native installer runs a file named for the release.
        assert!(cli("/Users/u/.local/share/claude/versions/2.1.280"));
        assert!(!is_cli_process(
            "codex",
            true,
            "/Users/u/.local/share/claude/versions/2.1.280"
        ));
        // The desktop apps are not the CLI.
        assert!(!cli("/Applications/Claude.app/Contents/MacOS/Claude"));
        assert!(!cli(
            r"C:\Users\u\AppData\Local\AnthropicClaude\app-1.0\claude.exe"
        ));
        // A command line that mentions the CLI is not the CLI.
        assert!(!cli("/usr/bin/node"));
        assert!(!cli("/opt/tools/claudeish"));
        assert!(!cli(""));
        // On Unix the comparison is exact: `Claude` is a different file.
        if !cfg!(windows) {
            assert!(!cli("/opt/Claude"));
        }
    }

    /// A helper is part of the CLI only for a vendor that ships helpers, and only beside the CLI's
    /// own file -- never beside a link to it in a shared `bin`, where an unrelated tool sharing the
    /// prefix may also have been installed.
    #[cfg(unix)]
    #[test]
    fn a_helper_counts_only_beside_the_cli_file_of_a_vendor_that_ships_them() {
        let release = tempfile::tempdir().expect("tempdir");
        let helper = release.path().join("codex-code-mode-host");
        std::fs::write(&helper, b"").expect("write");
        let helper = helper.display().to_string();
        assert!(
            !is_cli_process("codex", true, &helper),
            "no codex beside it"
        );
        std::fs::write(release.path().join("codex"), b"").expect("write");
        assert!(is_cli_process("codex", true, &helper));
        assert!(
            !is_cli_process("codex", false, &helper),
            "a vendor that ships no helpers"
        );

        // A shared `bin`: the CLI is a link, and the tool beside it is somebody else's.
        let bin = tempfile::tempdir().expect("tempdir");
        std::os::unix::fs::symlink(release.path().join("codex"), bin.path().join("codex"))
            .expect("link");
        let monitor = bin.path().join("codex-monitor");
        std::fs::write(&monitor, b"").expect("write");
        assert!(!is_cli_process(
            "codex",
            true,
            &monitor.display().to_string()
        ));
        // And Claude never has helpers: `claude-monitor` beside `claude` is left alone.
        std::fs::write(bin.path().join("claude"), b"").expect("write");
        let claude_tool = bin.path().join("claude-monitor");
        std::fs::write(&claude_tool, b"").expect("write");
        assert!(!cli(&claude_tool.display().to_string()));
    }

    /// A progress line ending in `\r` is sent while the updater is still running, not when it
    /// next writes a `\n` or exits; a `\r\n` is one line break; a character split across two
    /// reads arrives whole; and a last line with no terminator is not lost.
    #[tokio::test]
    async fn pump_sends_each_line_as_it_completes() {
        use tokio::io::AsyncWriteExt as _;
        let (mut writer, reader) = tokio::io::duplex(64);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let pump = tokio::spawn(pump_lines(reader, tx));
        writer.write_all(b"Downloading 10%\r").await.expect("write");
        let first = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await;
        assert_eq!(
            first.expect("sent before the stream ends").as_deref(),
            Some("Downloading 10%\n")
        );
        writer.write_all(b"Done\r\n\xc3").await.expect("write");
        writer
            .write_all(b"\xa9t\xc3\xa9\n\ntail")
            .await
            .expect("write");
        drop(writer);
        pump.await.expect("join").expect("read");
        let mut rest = Vec::new();
        while let Some(line) = rx.recv().await {
            rest.push(line);
        }
        assert_eq!(rest, ["Done\n", "\u{e9}t\u{e9}\n", "tail\n"]);
    }

    /// An updater that exits but leaves a helper holding its output open is done when it exits:
    /// its output is in, and the helper's lifetime is not the update's.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_update_ends_with_its_command_not_with_whoever_holds_its_pipes() {
        let started = std::time::Instant::now();
        let output = run_update(
            "/bin/sh",
            &["-c".into(), "echo updated; sleep 30 & exit 0".into()],
            Duration::from_secs(60),
            &|_| {},
        )
        .await;
        assert_eq!(output.as_deref(), Ok("updated"));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "waited {:?} for the helper",
            started.elapsed()
        );
    }

    const SLEEPER: &str = "CADRE_PROVIDER_CLI_TEST_SLEEPER";

    /// Taken by every test that plans or updates: the one-update-per-vendor guard is process-wide
    /// (it has to be -- see `UPDATING`), and a plan is refused while it is held, so two of these
    /// tests in parallel would refuse each other.
    #[cfg(unix)]
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// Not a test: the body each fake CLI process runs. Ignored, and inert without its variable.
    #[test]
    #[ignore = "run only as the fake CLI process"]
    fn sleeper() {
        if std::env::var(SLEEPER).as_deref() == Ok("wait-for-parent") {
            std::fs::write("sleeper-ready", b"").expect("signal sleeper readiness");
            std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink())
                .expect("wait for parent");
        } else if std::env::var_os(SLEEPER).is_some() {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    /// A temp dir holding a fake CLI binary and an update script, and an updater that sees only the
    /// processes started from that dir -- so the machine's own `claude` and `codex`, including the
    /// session running these tests, are never listed or touched.
    #[cfg(unix)]
    struct Fixture {
        dir: tempfile::TempDir,
        cli: std::path::PathBuf,
        script: String,
        updater: ProviderCliUpdater,
    }

    /// Retry `ExecutableFileBusy` briefly when spawning a freshly copied test executable:
    /// on Linux, a sibling test thread's concurrent `fork` can inherit the copy's write descriptor
    /// until `exec` closes it.
    #[cfg(unix)]
    async fn spawn_retrying_busy(command: &mut std::process::Command) -> std::process::Child {
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            match command.spawn() {
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy
                        && std::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                result => break result.expect("spawn"),
            }
        }
    }

    #[cfg(unix)]
    impl Fixture {
        /// The fake CLI is **this test binary**, copied under the CLI's name and run as `sleeper`.
        /// Not a copy of `/bin/sleep`: macOS kills a platform binary copied out of its system
        /// location at launch (exit 137), so such a "CLI" was dead from the start and an ordering
        /// assertion once passed with the update run first.
        fn new() -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let cli = dir.path().join("claude");
            std::fs::copy(std::env::current_exe().expect("test binary"), &cli).expect("copy");
            let script = dir.path().join("updater.sh");
            let marker = dir.path().join("ran-after");
            let pids = dir.path().join("pids");
            std::fs::write(
                &script,
                format!(
                    "#!/bin/sh\n\
                     # Records whether any listed CLI was still running when the update ran.\n\
                     state=free\n\
                     for pid in $(cat '{pids}' 2>/dev/null); do kill -0 $pid 2>/dev/null && state=busy; done\n\
                     echo $state > '{marker}'\n\
                     echo \"updated via $1\"\n",
                    pids = pids.display(),
                    marker = marker.display(),
                ),
            )
            .expect("write script");
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .expect("chmod");
            let script = script.display().to_string();
            let reported = script.clone();
            let executables: crate::models::ProviderExecutables = Arc::new(move || {
                vec![(
                    Vendor::Claude,
                    serde_json::from_value::<ProviderExecutable>(
                        serde_json::json!({ "path": reported }),
                    )
                    .expect("an executable report"),
                )]
            });
            // Canonical, because the OS names the running file by its real path: macOS's temp dir
            // is `/var/…`, a link to `/private/var/…`.
            let root = std::fs::canonicalize(dir.path())
                .expect("canonical")
                .display()
                .to_string();
            let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
                crate::adapters::create_adapter_registry(),
            )));
            let updater =
                ProviderCliUpdater::new(manager, executables, Arc::new(|| "t".to_owned()))
                    .with_processes(Arc::new(move || {
                        cadre_daemon_support::liveness::running_executables()
                            .into_iter()
                            .filter(|(_, path)| path.starts_with(&root))
                            .collect()
                    }));
            Self {
                dir,
                cli,
                script,
                updater,
            }
        }

        /// Start one fake CLI process, wait until the OS lists it, and reap it the moment it exits
        /// (as a real parent does) -- an unreaped child stays a zombie that `kill -0` still finds.
        async fn spawn(&self) -> (i64, std::thread::JoinHandle<std::process::ExitStatus>) {
            let mut command = cadre_process::command(&self.cli);
            command
                .current_dir(self.dir.path())
                .args(["--exact", "provider_cli::tests::sleeper", "--ignored"])
                .env(SLEEPER, "1")
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut child = spawn_retrying_busy(&mut command).await;
            let pid = i64::from(child.id());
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
            let mut pids =
                std::fs::read_to_string(self.dir.path().join("pids")).unwrap_or_default();
            pids.push_str(&format!("{pid}\n"));
            std::fs::write(self.dir.path().join("pids"), pids).expect("pids");
            (pid, std::thread::spawn(move || child.wait().expect("wait")))
        }

        fn plan(&self, may_write: bool) -> DaemonEvent {
            self.updater.plan(
                &MachineProviderCliPlanCmd {
                    r#type: MachineProviderCliPlanCmd::TYPE.to_string(),
                    machine_id: "m".into(),
                    request_id: "r1".into(),
                    vendor: Vendor::Claude,
                },
                may_write,
            )
        }

        fn confirmed(&self) -> MachineProviderCliPlan {
            match self.plan(true) {
                DaemonEvent::MachineProviderCliPlan(plan) => plan,
                other => panic!("a plan, not {other:?}"),
            }
        }

        async fn update(&self, plan: &MachineProviderCliPlan, may_write: bool) -> DaemonEvent {
            self.updater
                .update(
                    &MachineProviderCliUpdateCmd {
                        r#type: MachineProviderCliUpdateCmd::TYPE.to_string(),
                        machine_id: "m".into(),
                        request_id: "r2".into(),
                        vendor: Vendor::Claude,
                        command: plan.command.clone(),
                        processes: plan.processes.clone(),
                        session_ids: plan.session_ids.clone(),
                    },
                    may_write,
                    &|_| {},
                )
                .await
        }

        fn ran_after(&self) -> Option<String> {
            std::fs::read_to_string(self.dir.path().join("ran-after"))
                .ok()
                .map(|s| s.trim().to_owned())
        }
    }

    fn refusal_text(event: &DaemonEvent) -> String {
        match event {
            DaemonEvent::SessionEvent(refused) => refused
                .event
                .data
                .as_ref()
                .and_then(|d| d["message"].as_str())
                .unwrap_or("")
                .to_owned(),
            other => panic!("a refusal, not {other:?}"),
        }
    }

    /// The confirmed CLI processes are ended, and only then does the update command run.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_update_ends_the_confirmed_processes_and_then_runs_the_update_command() {
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let (pid, exited) = fixture.spawn().await;
        let plan = fixture.confirmed();
        assert_eq!(
            plan.command,
            vec![fixture.script.clone(), "update".to_owned()]
        );
        assert_eq!(
            plan.processes.iter().map(|p| p.pid).collect::<Vec<_>>(),
            vec![pid]
        );
        assert!(
            plan.processes[0].start_token.is_some(),
            "a start token to match it by"
        );
        // The fake CLI was started in the fixture's dir, and that is the directory the row shows.
        assert_eq!(
            plan.processes[0]
                .cwd
                .as_deref()
                .map(std::path::PathBuf::from),
            Some(std::fs::canonicalize(fixture.dir.path()).expect("canonical")),
        );
        assert!(!exited.is_finished(), "a plan ends nothing");

        // The command's output arrives as it is written, ahead of the final answer.
        let streamed = std::sync::Mutex::new(Vec::<String>::new());
        let answer = fixture
            .updater
            .update(
                &MachineProviderCliUpdateCmd {
                    r#type: MachineProviderCliUpdateCmd::TYPE.to_string(),
                    machine_id: "m".into(),
                    request_id: "r2".into(),
                    vendor: Vendor::Claude,
                    command: plan.command.clone(),
                    processes: plan.processes.clone(),
                    session_ids: plan.session_ids.clone(),
                },
                true,
                &|event| {
                    if let DaemonEvent::MachineProviderCliOutput(out) = event {
                        assert_eq!(out.request_id, "r2");
                        streamed.lock().unwrap().push(out.text);
                    }
                },
            )
            .await;
        assert_eq!(
            streamed.into_inner().unwrap(),
            vec!["updated via update\n".to_owned()]
        );
        let DaemonEvent::MachineProviderCliUpdated(done) = answer else {
            panic!("an update");
        };
        assert_eq!(
            (done.ended, done.survivors.len(), done.unconfirmed.len()),
            (1, 0, 0)
        );
        assert_eq!(done.output, "updated via update");
        // Bounded rather than immediate: the kernel stops reporting the process a moment before the
        // reaper thread's `wait` returns.
        let reaped = std::time::Instant::now() + Duration::from_secs(2);
        while !exited.is_finished() {
            assert!(std::time::Instant::now() < reaped, "the CLI was not ended");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            fixture.ran_after().as_deref(),
            Some("free"),
            "the update ran only after the CLI had exited"
        );
    }

    /// A process that started after the confirmation was never shown, so it is reported and left
    /// running -- the confirmation is what may be closed, not whatever is found later.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_started_after_the_confirmation_is_reported_not_closed() {
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let plan = fixture.confirmed();
        assert!(plan.processes.is_empty());

        // The child confirms it entered the sleeper and stays alive until this test drops stdin.
        let mut command = cadre_process::command(&fixture.cli);
        command
            .current_dir(fixture.dir.path())
            .args(["--exact", "provider_cli::tests::sleeper", "--ignored"])
            .env(SLEEPER, "wait-for-parent")
            .stdin(Stdio::piped())
            .stdout(Stdio::null());
        let mut child = spawn_retrying_busy(&mut command).await;
        let pid = i64::from(child.id());
        // This pipe also closes during unwinding, letting the waiter reap the child on failure.
        let stdin = child.stdin.take().expect("sleeper stdin");
        let exited = std::thread::spawn(move || child.wait().expect("wait for sleeper"));
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                assert!(
                    !exited.is_finished(),
                    "the sleeper exited before it was listed"
                );
                if fixture.dir.path().join("sleeper-ready").is_file()
                    && fixture
                        .confirmed()
                        .processes
                        .iter()
                        .any(|process| process.pid == pid)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the sleeper never became ready and visible");
        std::fs::write(fixture.dir.path().join("pids"), format!("{pid}\n")).expect("pids");

        let DaemonEvent::MachineProviderCliUpdated(done) = fixture.update(&plan, true).await else {
            panic!("an update");
        };
        assert_eq!(done.ended, 0);
        assert_eq!(
            done.unconfirmed.iter().map(|p| p.pid).collect::<Vec<_>>(),
            vec![pid]
        );
        assert!(
            !exited.is_finished(),
            "the unconfirmed child has not exited"
        );
        assert!(
            cadre_daemon_support::liveness::is_running(pid),
            "an unseen process is not closed"
        );
        assert_eq!(fixture.ran_after().as_deref(), Some("busy"));
        drop(stdin);
        assert!(exited.join().expect("join sleeper reaper").success());
    }

    /// A listed pid whose start time no longer matches is not the process that was confirmed -- the
    /// pid may have been handed to another program -- so it is not signalled.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_confirmed_pid_with_another_start_time_is_not_signalled() {
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let (pid, exited) = fixture.spawn().await;
        let mut plan = fixture.confirmed();
        plan.processes[0].start_token = Some("0.000000".to_owned());
        let DaemonEvent::MachineProviderCliUpdated(done) = fixture.update(&plan, true).await else {
            panic!("an update");
        };
        assert_eq!(done.ended, 0);
        assert_eq!(
            done.unconfirmed.iter().map(|p| p.pid).collect::<Vec<_>>(),
            vec![pid]
        );
        assert!(
            !exited.is_finished(),
            "a mismatched start time is a different process"
        );
        let _ = cadre_daemon_support::liveness::terminate(pid, true);
    }

    /// A confirmed entry without a start time cannot be verified against pid reuse, so it is not
    /// closed even though its pid and executable match.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_confirmed_process_without_a_start_time_is_not_closed() {
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let (pid, exited) = fixture.spawn().await;
        let mut plan = fixture.confirmed();
        plan.processes[0].start_token = None;
        let DaemonEvent::MachineProviderCliUpdated(done) = fixture.update(&plan, true).await else {
            panic!("an update");
        };
        assert_eq!(done.ended, 0);
        assert!(
            !exited.is_finished(),
            "an unverifiable identity is never closed"
        );
        let _ = cadre_daemon_support::liveness::terminate(pid, true);
    }

    /// The update the person confirmed is the one that runs: a changed command is refused, a
    /// non-owner is refused, and a second update while one runs is refused -- in each case before
    /// anything is closed.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_update_is_refused_before_it_closes_anything() {
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let (pid, exited) = fixture.spawn().await;
        let plan = fixture.confirmed();

        assert!(refusal_text(&fixture.plan(false)).contains("only the machine's owner"));
        assert!(
            refusal_text(&fixture.update(&plan, false).await).contains("only the machine's owner")
        );

        let mut changed = plan.clone();
        changed.command = vec!["/somewhere/else/claude".to_owned(), "update".to_owned()];
        assert!(refusal_text(&fixture.update(&changed, true).await)
            .contains("changed after it was confirmed"));

        let held = UpdateGuard::take(Vendor::Claude).expect("no update running yet");
        assert!(refusal_text(&fixture.update(&plan, true).await).contains("already running"));
        assert!(refusal_text(&fixture.plan(true)).contains("already running"));
        drop(held);

        assert!(
            !exited.is_finished(),
            "nothing was closed by a refused update"
        );
        assert_eq!(fixture.ran_after(), None, "and no update ran");
        let _ = cadre_daemon_support::liveness::terminate(pid, true);
    }

    /// The executable the update replaces is that CLI's process whatever its file is called -- a
    /// configured `/opt/tools/claude-2.1` is still the binary being updated.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_resolved_executable_counts_whatever_it_is_called() {
        // A plan is refused while another test holds the update guard, so this one waits its turn.
        let _serial = SERIAL.lock().await;
        let fixture = Fixture::new();
        let renamed = fixture.dir.path().join("agent-2.1");
        std::fs::rename(&fixture.cli, &renamed).expect("rename");
        std::fs::rename(&fixture.script, fixture.dir.path().join("updater-real.sh")).expect("move");
        // The resolved executable is now `agent-2.1` itself, and its update is a shell builtin.
        let reported = renamed.display().to_string();
        let executables: crate::models::ProviderExecutables = Arc::new(move || {
            vec![(
                Vendor::Claude,
                serde_json::from_value::<ProviderExecutable>(
                    serde_json::json!({ "path": reported }),
                )
                .expect("an executable report"),
            )]
        });
        let root = std::fs::canonicalize(fixture.dir.path())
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
        let mut command = cadre_process::command(&renamed);
        command
            .args(["--exact", "provider_cli::tests::sleeper", "--ignored"])
            .env(SLEEPER, "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = spawn_retrying_busy(&mut command).await;
        let pid = i64::from(child.id());
        let started = std::time::Instant::now();
        let plan = loop {
            let DaemonEvent::MachineProviderCliPlan(plan) = updater.plan(
                &MachineProviderCliPlanCmd {
                    r#type: MachineProviderCliPlanCmd::TYPE.to_string(),
                    machine_id: "m".into(),
                    request_id: "r".into(),
                    vendor: Vendor::Claude,
                },
                true,
            ) else {
                panic!("a plan");
            };
            if !plan.processes.is_empty() || started.elapsed() > Duration::from_secs(10) {
                break plan;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(
            plan.processes.iter().map(|p| p.pid).collect::<Vec<_>>(),
            vec![pid]
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Before each signal the process must still be what was confirmed -- its start time *and* its
    /// executable re-read now, since an `exec` keeps the pid and the start time.
    #[test]
    fn a_process_is_the_same_only_with_its_start_time_and_executable() {
        use cadre_daemon_support::liveness::{executable_of, start_token};
        let pid = i64::from(std::process::id());
        let me = ProviderCliProcess {
            pid,
            executable: executable_of(pid).expect("this process's executable"),
            start_token: start_token(pid),
            cwd: None,
        };
        assert!(still_the_same(&me));
        assert!(!still_the_same(&ProviderCliProcess {
            executable: "/bin/other".into(),
            ..me.clone()
        }));
        assert!(!still_the_same(&ProviderCliProcess {
            start_token: Some("0".into()),
            ..me.clone()
        }));
        assert!(!still_the_same(&ProviderCliProcess {
            start_token: None,
            ..me
        }));
    }

    #[test]
    fn antigravity_plans_its_update_command_when_executable_is_known() {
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
        assert!(refusal_text(&updater.plan(&cmd, true)).contains("could not find Antigravity"));
    }

    #[test]
    fn long_output_keeps_its_tail() {
        let text = format!("{}END", "x".repeat(MAX_OUTPUT_BYTES * 2));
        let kept = bounded(&text);
        assert!(kept.ends_with("END"));
        assert!(kept.len() <= MAX_OUTPUT_BYTES + "…".len());
    }
}
