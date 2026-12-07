//! `pty/shell.ts` — a plain shell in a PTY.
//!
//! Separate from [`super::process::spawn_pty`] because three of its decisions are the opposite of
//! an agent binding's, and each of them is a security decision rather than a convenience:
//!
//! - the **environment is built, not inherited** (§4);
//! - the process **group** is killed, with escalation, so a detached descendant cannot outlive the
//!   terminal (§5);
//! - the terminal **resizes**, so the child is told about it.

use std::sync::Arc;
use std::time::Duration;

use crate::path_search::Platform;
use crate::types::PtyChannel;

/// Environment variables a shell is given, by exact name.
///
/// **An allowlist, not a denylist, and that is the whole point of §4.** `cadred` holds relay secret
/// keys, archive bearer tokens, the loopback capability token and whatever API credentials the user
/// exported before starting it. A denylist is a list of the secrets somebody thought of; the next
/// integration adds one nobody updates it for, and it lands in a shell that prints its own
/// environment on request. An allowlist fails the other way: a missing variable is a shell that
/// cannot find something, which is visible and fixable, rather than a credential that leaked, which
/// is neither.
///
/// What is here is what a shell needs to *be a shell*: where to find programs, who it is, where its
/// home and scratch space are, and how to render text. Notably absent:
///
/// - `NODE_OPTIONS`, `NODE_PATH` — a shell that launched `node` would run whatever they name, which
///   is arbitrary code execution handed to anything the shell starts. **Kept on the list even
///   though this daemon has no Node**: the *shell* can still start one, and the reason the entry
///   was dangerous was never about the daemon's own runtime.
/// - every `CADRE_*` — the daemon's own configuration, including the state directory whose
///   `daemon.lock` carries the loopback token. A shell that reads it can open a connection claiming
///   to be the UI, which defeats every check in §4. **This now also covers
///   [`super::approval_hook::APPROVAL_TOKEN_ENV`]**, which a gated agent binding puts in its own
///   child's environment — a shell must not inherit one session's approval token.
/// - `*_API_KEY`, `*_TOKEN`, `SSH_AUTH_SOCK`, `AWS_*`, and everything else not named below, by
///   construction rather than by enumeration.
///
/// A shell can of course *read* files this user owns, credentials included — §4 is explicit that
/// against a same-user adversary a shell adds no capability. What this prevents is the accident:
/// material that was only ever in `cadred`'s memory being handed to a child that prints it.
pub const SHELL_ENV_ALLOWLIST: &[&str] = &[
    // POSIX. `TMPDIR` is not optional on macOS: it names a per-user directory that is *not* `/tmp`,
    // and a shell without it hands every tool that scratches to disk a location the user does not
    // own. `TERMINFO` / `TERMINFO_DIRS` matter where the terminfo database is not in a system
    // default — NixOS and Homebrew both do this — and without them `xterm-256color` is unresolvable
    // and every curses program refuses to start.
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "DISPLAY",
    "TMPDIR",
    "TERMINFO",
    "TERMINFO_DIRS",
    // Windows. `SystemRoot` is not optional: process creation fails with error 87 without it, so a
    // "clean" environment on win32 is a guaranteed spawn failure rather than a neutral default.
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
];

/// The child's complete environment.
///
/// Case-insensitive matching **on win32 only**, and the asymmetry is the point. There, `Path` and
/// `PATH` are the same variable — a process started from `cmd` has one spelling, one started from
/// PowerShell has the other — so a case-sensitive allowlist would drop it from one of them and
/// produce a shell with no `PATH`, which looks like a broken installation rather than a policy
/// decision. On POSIX they are *different variables*: `Path` is not `PATH`, and folding case there
/// would widen the allowlist to names nobody put on it and then rewrite them under a name they
/// never had. An allowlist that admits entries it does not name is not an allowlist.
///
/// `TERM` is *set* rather than forwarded. It describes the emulator at the far end of this byte
/// stream, which is CADRE's xterm.js, not whatever terminal happened to start the daemon.
#[must_use]
pub fn shell_child_env(
    source: &std::collections::BTreeMap<String, String>,
    platform: Platform,
    term: &str,
) -> std::collections::BTreeMap<String, String> {
    let fold = platform == Platform::Windows;
    let allowed: std::collections::BTreeSet<String> = SHELL_ENV_ALLOWLIST
        .iter()
        .map(|name| {
            if fold {
                name.to_lowercase()
            } else {
                (*name).to_string()
            }
        })
        .collect();
    // Collected by the name the allowlist matched **on**, not by the spelling the source used —
    // issue #148's S8. Keying the output by the source spelling is what `shellChildEnv` did, and it
    // contradicted the sentence above it: a block carrying both `Path` and `PATH` folds to one
    // allowlist entry, matched twice, and forwarded *both*, so the child's environment held two
    // entries for one variable and which one it read was undefined. Win32 allows such a pair — the
    // `SetEnvironmentVariable` API folds case, but `CreateProcess` copies whatever block it is
    // handed — and `std::env::vars()` reports the two as distinct keys.
    //
    // First spelling wins, which is deterministic (`source` is ordered) and is also what the OS
    // does: `GetEnvironmentVariable` answers with the first case-insensitive match in the block.
    let mut chosen: std::collections::BTreeMap<String, (&String, &String)> =
        std::collections::BTreeMap::new();
    for (name, value) in source {
        let key = if fold {
            name.to_lowercase()
        } else {
            name.clone()
        };
        if !allowed.contains(&key) {
            continue;
        }
        // The spelling the OS gave us is kept, which on win32 is the whole reason the fold exists —
        // and off win32 the match was exact, so the source's spelling *is* the allowlist's.
        chosen.entry(key).or_insert((name, value));
    }
    let mut out = std::collections::BTreeMap::new();
    for (_, (name, value)) in chosen {
        out.insert(name.clone(), value.clone());
    }
    out.insert("TERM".to_string(), term.to_string());
    out
}

/// The program a plain terminal starts, per platform.
#[must_use]
pub fn default_shell_for(
    platform: Platform,
    env: &std::collections::BTreeMap<String, String>,
) -> String {
    if platform == Platform::Windows {
        return env
            .get("ComSpec")
            .cloned()
            .unwrap_or_else(|| "cmd.exe".to_string());
    }
    env.get("SHELL")
        .cloned()
        .unwrap_or_else(|| "/bin/sh".to_string())
}

/// Is this process running with administrative privileges?
///
/// §4: elevated `cadred` is **refused** rather than handled. A shell inherits the daemon's token,
/// so an elevated daemon turns "open a terminal" into "open an administrator terminal", and the
/// controls above it are about *who* may open one — none of them are about what it can then do to
/// the machine. Declining to run at all is the only answer that does not require inventing a
/// privilege-dropping story CADRE does not have.
///
/// The probe differs by platform and so does its failure mode, deliberately. On POSIX `uid == 0` is
/// exact — read here from the ownership of `/proc/self` where it exists, and otherwise from a file
/// this process creates, because `geteuid` is `unsafe` and this crate does not link libc (see
/// `Cargo.toml`). On Windows there is no such number, so this reads directories that only an
/// elevated token can enumerate.
///
/// **The polarity is a decision, and the obvious-looking alternative is wrong.** "An inconclusive
/// probe must refuse" sounds like the safe default and is not: on Windows the *inconclusive* result
/// and the *ordinary* result are the same event — an unelevated user's read of an admin-only
/// directory fails, which is exactly what "not elevated" looks like. Refusing on failure would
/// refuse the feature for every non-administrator on the platform, i.e. for everybody it is meant
/// for. So a failure reads as "not elevated", and the residual risk is a *missed refusal* on a
/// machine whose ACLs have been loosened — a machine where the shell was going to be elevated
/// anyway and where every other guard is equally unavailable.
///
/// Two locations rather than one, so a single re-ACLed directory does not silence the probe. Both
/// are administrators-only in a default install: `System32\config` holds the registry hives, and
/// `System32\LogFiles\WMI` is writable only by SYSTEM and Administrators.
const WIN32_ADMIN_ONLY: [&[&str]; 2] = [&["System32", "config"], &["System32", "LogFiles", "WMI"]];

#[must_use]
pub fn is_elevated(
    platform: Platform,
    env: &std::collections::BTreeMap<String, String>,
    list_dir: &dyn Fn(&std::path::Path) -> bool,
) -> bool {
    if platform != Platform::Windows {
        #[cfg(unix)]
        {
            return rustix::process::geteuid().is_root();
        }
        #[cfg(not(unix))]
        {
            return false;
        }
    }
    // `C:\Windows` rather than nothing when the variable is absent: an environment without
    // `SystemRoot` is unusual, and answering "not elevated" without even looking would be the one
    // case where the probe declines to run rather than running and failing.
    let root = env
        .get("SystemRoot")
        .or_else(|| env.get("windir"))
        .cloned()
        .unwrap_or_else(|| "C:\\Windows".to_string());
    for parts in WIN32_ADMIN_ONLY {
        let mut path = std::path::PathBuf::from(&root);
        for part in parts {
            path.push(part);
        }
        if list_dir(&path) {
            return true;
        }
    }
    false
}

/// The real-filesystem probe for [`is_elevated`].
#[must_use]
pub fn can_list_dir(path: &std::path::Path) -> bool {
    std::fs::read_dir(path).is_ok()
}

/// How long the process group has to exit on the polite signal before it is killed outright.
///
/// 2 s: long enough for a shell to run its exit traps and for a foreground program to save and
/// quit, short enough that closing a panel feels like closing a panel. The escalation is not
/// optional — without it "close" is a request the child may decline, and §5's contract is that a
/// shell's descendants do not outlive it.
pub const SHELL_KILL_GRACE_MS: u64 = 2_000;

/// Kill a whole process tree.
///
/// **Signalling the pty child alone is not enough on POSIX, and that is the defect this exists to
/// avoid.** A `sleep` or a dev server started from the terminal keeps running with its parent gone,
/// which is precisely the "detached descendant survives `shell.close`" §5 forbids. The pty child is
/// a session leader, so the negative pid names its group and one signal reaches every descendant
/// that has not deliberately left it.
///
/// On **win32** there are no process groups in that sense, so `taskkill /T` walks the parent chain
/// instead; `/F` is the escalation. node-pty already reaped the tree there by walking
/// `getConsoleProcessList`; `portable-pty` does not, so on Windows this call is now the *only*
/// thing that reaches a descendant — which makes it more load-bearing here than in the TypeScript,
/// not less.
///
/// **`kill(1)` rather than `libc::kill`.** This crate is `#![forbid(unsafe_code)]` (see
/// `Cargo.toml`), and the Windows half already shells out. One shape for both platforms is worth
/// more than saving a `fork` on a path that runs once per terminal close.
/// What a tree kill is allowed to signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KillTarget {
    /// The whole process group (`-pid`), because this pid leads it.
    Group,
    /// This process alone, because it leads no group - so `-pid` would name a group that is either
    /// absent or **somebody else's**.
    ProcessOnly,
    /// Nothing at all.
    Nothing,
}

/// Decide what a pid may be signalled with, given the process group it reports.
///
/// **A pid is not a licence to signal a group, and that assumption cost three CI runners.** This
/// used to escalate unconditionally: `kill -KILL -<pid>` with `pid == 0` as the only guard, on the
/// reasoning that a pty child is a session leader and therefore leads its own group. That holds for
/// a live child this process just spawned. It does not hold for a **stale** pid, and
/// `ShellProcessRegistry::reconcile` hands over exactly those - pids read back from a state file and
/// matched only by program *name*. Once a pid has been recycled (easy inside one boot: `pid_max` is
/// commonly 32768 and a test run spawns thousands of processes), `-<pid>` names whatever group now
/// owns that id. A recycled interactive `bash` is normally a group leader, so the signal took its
/// whole job - which on a CI runner is the runner.
///
/// So the group is signalled only where the kernel confirms this pid *is* the leader. Everything
/// else falls back to the single process, which is the smallest thing that can be wrong.
///
/// `0` and `1` are refused outright: to `kill(2)` those mean "my own process group" and "every
/// process I am permitted to signal". Neither can ever be a pty child, and both are unrecoverable
/// when a stale record reaches here - `1` would take the whole machine's worth of the user's
/// processes with it.
#[must_use]
pub fn kill_target(pid: u32, pgid: Option<u32>) -> KillTarget {
    if pid == 0 || pid == 1 {
        return KillTarget::Nothing;
    }
    match pgid {
        // The kernel says this pid leads its group, so the group is ours to end.
        Some(group) if group == pid => KillTarget::Group,
        // It leads no group. The descendants this was reaching for are in somebody else's group, and
        // leaking a child is the lesser failure by a wide margin.
        Some(_) => KillTarget::ProcessOnly,
        // Unanswerable - the process is already gone, or `ps` is missing. Not an invitation to guess:
        // a group kill on an unverified pid is the exact move being retired here.
        None => KillTarget::ProcessOnly,
    }
}

/// Windows has no process groups in this sense, so `taskkill /T` walks the parent chain instead and
/// the only decision left is whether the pid is one we may touch at all.
#[must_use]
fn windows_kill_target(pid: u32) -> KillTarget {
    if pid == 0 || pid == 1 {
        KillTarget::Nothing
    } else {
        KillTarget::Group
    }
}

/// The process group a pid belongs to, or `None` when that cannot be established.
///
/// `ps` rather than `libc::getpgid` for the reason the kill itself shells out: this crate is
/// `#![forbid(unsafe_code)]` and links no libc. One extra `fork` on a path that runs once per
/// terminal close is worth the guarantee it buys.
///
/// A blank or unparseable answer is `None`, which the caller reads as "do not signal a group".
#[cfg(not(windows))]
fn pgid_of(pid: u32) -> Option<u32> {
    let out = cadre_process::command("ps")
        .args(["-o", "pgid=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .lines()
        .next()?
        .trim()
        .parse()
        .ok()
}

#[cfg(windows)]
fn pgid_of(_pid: u32) -> Option<u32> {
    None
}

fn posix_kill_args(pid: u32, signal_group: bool, force: bool) -> [String; 3] {
    [
        if force { "-KILL" } else { "-TERM" }.to_string(),
        // `--` is load-bearing on Linux (`procps-ng 4.0.4`, Ubuntu 24.04): without it,
        // `kill -KILL -<pid>` parses the negative process-group id as an option and kills
        // unrelated processes in the container/session instead of `-<pid>`.
        "--".to_string(),
        if signal_group {
            format!("-{pid}")
        } else {
            pid.to_string()
        },
    ]
}

pub fn kill_process_tree(pid: u32, force: bool) {
    let target = if cfg!(windows) {
        windows_kill_target(pid)
    } else {
        kill_target(pid, pgid_of(pid))
    };
    let signal_group = match target {
        KillTarget::Nothing => return,
        KillTarget::Group => true,
        KillTarget::ProcessOnly => false,
    };
    let mut command = if cfg!(windows) {
        let mut c = cadre_process::command("taskkill");
        c.arg("/pid").arg(pid.to_string()).arg("/T");
        if force {
            c.arg("/F");
        }
        c
    } else {
        let mut c = cadre_process::command("kill");
        // The negative pid names the group - **only when this pid leads one.** See `kill_target`.
        c.args(posix_kill_args(pid, signal_group, force));
        c
    };
    // Output discarded, status ignored: "the group is already gone" is the outcome asked for, and a
    // group that never existed (a fake channel in a test) is the same non-event. `status()` rather
    // than `spawn()` because this runs from `close()` and from daemon shutdown, where returning
    // before the kill has been *issued* would let the process outlive the daemon.
    let _ = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[derive(Clone, Debug)]
pub struct SpawnShellOptions {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// Overrides the platform default. Resolved by the caller; **never taken from a client.**
    pub shell: Option<String>,
    pub env: Option<std::collections::BTreeMap<String, String>>,
}

/// A running shell terminal.
#[derive(Debug)]
pub struct ShellHandle {
    pty: super::process::PtyHandle,
    /// The program that was launched, for a panel title.
    pub shell: String,
    pub pid: u32,
    closed: std::sync::atomic::AtomicBool,
    command_reader: Option<tokio::sync::watch::Receiver<bool>>,
}

impl ShellHandle {
    #[must_use]
    pub fn channel(&self) -> Arc<dyn PtyChannel> {
        self.pty.channel()
    }

    /// Resolves when the shell exits.
    pub async fn wait(&self) -> super::process::PtyExit {
        let exit = self.pty.wait().await;
        if let Some(reader) = &self.command_reader {
            let mut reader = reader.clone();
            let _ = reader.wait_for(|done| *done).await;
        }
        exit
    }

    /// Kill the shell **and everything under it**, escalating if it does not go.
    ///
    /// Idempotent: closing a terminal that has already exited is the ordinary path, not a failure.
    ///
    /// `force` skips the polite signal and the grace period, and exists for exactly one caller: the
    /// daemon shutting down. The escalation is a **timer**, and a process that is about to exit
    /// cannot promise to still be running when it fires — so a graceful close issued from a
    /// shutdown sweep degrades to "TERM, and then nothing", which is precisely the TERM-resistant
    /// descendant §5 says must not survive. There is also nothing to be polite about: the daemon is
    /// going away, so waiting two seconds for a shell to run its exit traps buys the user nothing
    /// they will see.
    pub fn close(&self, force: bool) {
        if self.closed.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        if self.command_reader.is_some() {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            self.pty.kill_command_group();
            #[cfg(windows)]
            self.pty.kill(); // Held supervisor handle; its job ends the whole command tree.
            return;
        }
        // Two channels, deliberately. Killing the pty child releases the master and the console
        // handles, which is what stops the daemon holding descriptors for a terminal nobody is
        // watching; the tree kill is what reaches the children the pty layer does not signal.
        kill_process_tree(self.pid, force);
        self.pty.kill();
        if force {
            // A forced close has already done what the escalation would do, synchronously.
            return;
        }
        let pid = self.pid;
        let mut exit = self.pty.exit_watch();
        tokio::spawn(async move {
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(SHELL_KILL_GRACE_MS)) => {
                    kill_process_tree(pid, true);
                }
                _ = exit.changed() => {}
            }
        });
    }
}

/// Launch a shell.
///
/// # Errors
///
/// A PTY that could not be allocated, or a shell that could not be started.
pub fn spawn_shell(options: &SpawnShellOptions) -> Result<ShellHandle, std::io::Error> {
    spawn_shell_args(options, Vec::new(), None)
}

/// Execute an explicitly requested single shell command, with the ordinary shell environment and tree cleanup.
///
/// # Errors
/// Returns an error when the PTY or shell cannot start.
pub fn spawn_shell_command(
    options: &SpawnShellOptions,
    command: &str,
) -> Result<ShellHandle, std::io::Error> {
    let host = if cfg!(windows) {
        std::env::current_exe()?
    } else {
        std::path::PathBuf::new()
    };
    spawn_shell_command_with_host(options, command, &host)
}

/// Like [`spawn_shell_command`], with the native Cadre executable explicitly supplied by an
/// embedder. On Windows this executable must implement the reply-command supervisor dispatch.
/// This host choice is internal, never accepted from a client request.
///
/// # Errors
/// Returns shell selection, supervisor or PTY startup errors.
pub fn spawn_shell_command_with_host(
    options: &SpawnShellOptions,
    command: &str,
    host: &std::path::Path,
) -> Result<ShellHandle, std::io::Error> {
    let env = std::env::vars().collect();
    let (shell, args) = super::reply_shell::command_shell(
        Platform::host(),
        &env,
        options.shell.as_deref(),
        command,
        &|path| std::path::Path::new(path).is_file(),
    )?;
    let mut selected = options.clone();
    selected.shell = Some(shell);
    spawn_shell_args(&selected, args, Some(host))
}

fn spawn_shell_args(
    options: &SpawnShellOptions,
    args: Vec<String>,
    _command_host: Option<&std::path::Path>,
) -> Result<ShellHandle, std::io::Error> {
    let platform = Platform::host();
    let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
    let shell = options
        .shell
        .clone()
        .unwrap_or_else(|| default_shell_for(platform, &env));
    let child_env = options
        .env
        .clone()
        .unwrap_or_else(|| shell_child_env(&env, platform, "xterm-256color"));
    #[cfg(windows)]
    let child_env = {
        let mut child_env = child_env;
        if _command_host.is_some() {
            // Git Bash login profiles use this host-owned flag to preserve the bound cwd.
            child_env.insert("CHERE_INVOKING".into(), "1".into());
        }
        child_env
    };
    let command_reader = if args.is_empty() {
        None
    } else {
        Some(tokio::sync::watch::channel(false))
    };
    let reader_sink = command_reader.as_ref().map(|(sender, _)| {
        let sender = sender.clone();
        super::process::ReaderEndSink::new(move |_| {
            let _ = sender.send(true);
        })
    });
    #[cfg(windows)]
    let (file, args, sandbox_broker) = if let Some(host) = _command_host {
        if cadre_process::sandbox::enabled() {
            // Under the Windows sandbox, the outer broker watches the daemon's lifetime and the
            // inner executor owns the ConPTY and kill-on-close child job; wrapping again with
            // `--cadre-reply-command` would fail `OpenProcess` across the `srt-sandbox` boundary.
            (shell.clone(), args, Some(host))
        } else {
            let host = host.to_str().ok_or_else(|| {
                std::io::Error::other("reply command supervisor path is not Unicode")
            })?;
            (
                host.to_owned(),
                cadre_process::reply_command::helper_args(&shell, &args)?,
                None,
            )
        }
    } else {
        (shell.clone(), args, None)
    };
    #[cfg(not(windows))]
    let file = shell.clone();
    let pty_options = super::process::SpawnPtyOptions {
        file,
        args,
        cwd: options.cwd.clone(),
        cols: options.cols,
        rows: options.rows,
        env: Some(child_env),
        term: None,
        // Interactive shells keep their existing byte-only lifecycle. Reply commands also await
        // this drain notification: child exit alone can race the reader's final chunk.
        on_reader_end: reader_sink,
    };
    #[cfg(windows)]
    let pty = if command_reader.is_some() {
        super::process::spawn_command_pty_with_broker(&pty_options, sandbox_broker)?
    } else {
        super::process::spawn_pty(&pty_options)?
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let pty = if command_reader.is_some() {
        super::process::spawn_command_pty(&pty_options)?
    } else {
        super::process::spawn_pty(&pty_options)?
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    let pty = super::process::spawn_pty(&pty_options)?;
    let pid = pty.channel().pid();
    Ok(ShellHandle {
        pty,
        shell,
        pid,
        closed: std::sync::atomic::AtomicBool::new(false),
        command_reader: command_reader.map(|(_, reader)| reader),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of(pairs: &[(&str, &str)]) -> std::collections::BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    /// **The boundary that took out three CI runners.**
    ///
    /// A tree kill used to spell itself `kill -KILL -<pid>` for any pid but `0`, on the reasoning
    /// that a pty child leads its own group. `reconcile` then handed it pids recovered from a state
    /// file and matched only by program name, so a recycled `bash` - a group leader, and on a CI box
    /// the runner's own job - was signalled as a group and took everything with it.
    #[test]
    fn only_a_group_leader_may_be_signalled_as_a_group() {
        // The kernel confirms the pid leads its group: this is the case the escalation was written
        // for, and it stays.
        assert_eq!(kill_target(4242, Some(4242)), KillTarget::Group);
        // Alive, but somebody else leads its group. The descendants are not ours to end.
        assert_eq!(kill_target(4242, Some(1)), KillTarget::ProcessOnly);
        assert_eq!(kill_target(4242, Some(4200)), KillTarget::ProcessOnly);
        // Unanswerable. Not a licence to guess - guessing is what this replaces.
        assert_eq!(kill_target(4242, None), KillTarget::ProcessOnly);
    }

    /// `0` is "my own process group" and `1` is "every process I may signal" (`kill(2)`). Neither can
    /// be a pty child, and either would be unrecoverable from a stale record.
    #[test]
    fn the_two_pids_that_mean_everything_are_refused_outright() {
        for pgid in [None, Some(0), Some(1), Some(4242)] {
            assert_eq!(
                kill_target(0, pgid),
                KillTarget::Nothing,
                "pid 0 with pgid {pgid:?}"
            );
            assert_eq!(
                kill_target(1, pgid),
                KillTarget::Nothing,
                "pid 1 with pgid {pgid:?}"
            );
        }
    }

    /// The real machine, as a sanity check on `pgid_of`: this test process is signalable and its
    /// reported group is a real one, so a *live* pid still resolves rather than silently degrading
    /// every kill to `ProcessOnly`.
    #[cfg(not(windows))]
    #[test]
    fn a_live_pid_reports_a_group() {
        let me = std::process::id();
        let group = pgid_of(me).expect("ps reports a process group for a live pid");
        assert!(group > 0, "a real pgid is positive, got {group}");
        // And the decision is coherent with it either way: leader -> Group, otherwise ProcessOnly.
        let expected = if group == me {
            KillTarget::Group
        } else {
            KillTarget::ProcessOnly
        };
        assert_eq!(kill_target(me, Some(group)), expected);
    }

    /// A pid that cannot exist reports no group, so nothing is escalated on its behalf.
    #[cfg(not(windows))]
    #[test]
    fn a_dead_pid_reports_no_group_and_is_not_escalated() {
        // Above `pid_max` on every configuration, so it can never be live.
        assert_eq!(pgid_of(u32::MAX), None);
        assert_eq!(kill_target(u32::MAX, None), KillTarget::ProcessOnly);
    }

    #[test]
    fn a_secret_the_daemon_holds_never_reaches_the_shell() {
        // The whole point of §4. Named individually because each of these is a real credential the
        // daemon has held at some point, and a denylist is a list of the ones somebody thought of.
        let source = env_of(&[
            ("PATH", "/usr/bin"),
            ("CADRE_RELAY_SECRET", "shhh"),
            ("CADRE_APPROVAL_TOKEN", "a-live-session-token"),
            ("ANTHROPIC_API_KEY", "sk-x"),
            ("AWS_SECRET_ACCESS_KEY", "y"),
            ("SSH_AUTH_SOCK", "/tmp/agent"),
            ("NODE_OPTIONS", "--require /tmp/evil.js"),
        ]);
        let out = shell_child_env(&source, Platform::Posix, "xterm-256color");
        assert_eq!(out.get("PATH").map(String::as_str), Some("/usr/bin"));
        for leaked in [
            "CADRE_RELAY_SECRET",
            "CADRE_APPROVAL_TOKEN",
            "ANTHROPIC_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "SSH_AUTH_SOCK",
            "NODE_OPTIONS",
        ] {
            assert!(!out.contains_key(leaked), "{leaked} reached the shell");
        }
    }

    #[test]
    fn windows_folds_path_case_and_posix_does_not() {
        // On win32 `Path` and `PATH` are one variable; dropping it from one spelling produces a
        // shell with no PATH, which looks like a broken install rather than a policy decision.
        let windows = shell_child_env(
            &env_of(&[("Path", r"C:\Windows"), ("SystemRoot", r"C:\Windows")]),
            Platform::Windows,
            "xterm-256color",
        );
        assert_eq!(windows.get("Path").map(String::as_str), Some(r"C:\Windows"));

        // On POSIX they are *different variables*, and folding would admit a name nobody put on the
        // allowlist.
        let posix = shell_child_env(
            &env_of(&[("Path", "/evil")]),
            Platform::Posix,
            "xterm-256color",
        );
        assert!(!posix.contains_key("Path"));
        assert!(!posix.contains_key("PATH"));
    }

    #[test]
    fn term_is_set_rather_than_forwarded() {
        // It describes the emulator at the far end of the byte stream, not whatever terminal
        // started the daemon.
        let out = shell_child_env(
            &env_of(&[("TERM", "dumb"), ("PATH", "/usr/bin")]),
            Platform::Posix,
            "xterm-256color",
        );
        assert_eq!(out.get("TERM").map(String::as_str), Some("xterm-256color"));
    }

    #[test]
    fn system_root_survives_because_without_it_a_windows_spawn_fails_outright() {
        let out = shell_child_env(
            &env_of(&[("SystemRoot", r"C:\Windows")]),
            Platform::Windows,
            "xterm-256color",
        );
        assert!(
            out.contains_key("SystemRoot"),
            "error 87 is a guaranteed spawn failure"
        );
    }

    #[test]
    fn the_default_shell_follows_the_platform_and_the_environment() {
        assert_eq!(
            default_shell_for(Platform::Windows, &env_of(&[("ComSpec", r"C:\W\cmd.exe")])),
            r"C:\W\cmd.exe"
        );
        assert_eq!(
            default_shell_for(Platform::Windows, &env_of(&[])),
            "cmd.exe"
        );
        assert_eq!(
            default_shell_for(Platform::Posix, &env_of(&[("SHELL", "/bin/zsh")])),
            "/bin/zsh"
        );
        assert_eq!(default_shell_for(Platform::Posix, &env_of(&[])), "/bin/sh");
    }

    #[test]
    fn an_inconclusive_windows_elevation_probe_reads_as_not_elevated() {
        // The polarity decision. Refusing on a failed read would refuse the feature for every
        // non-administrator on the platform — i.e. for everybody it is meant for.
        let env = env_of(&[("SystemRoot", r"C:\Windows")]);
        assert!(!is_elevated(Platform::Windows, &env, &|_| false));
        assert!(is_elevated(Platform::Windows, &env, &|_| true));
    }

    #[test]
    fn the_windows_probe_looks_in_two_places_so_one_re_acled_directory_does_not_silence_it() {
        let env = env_of(&[("SystemRoot", r"C:\Windows")]);
        let second_only = |path: &std::path::Path| path.to_string_lossy().contains("WMI");
        assert!(is_elevated(Platform::Windows, &env, &second_only));
    }

    #[test]
    fn posix_kill_args_terminates_options_before_negative_pgid() {
        assert_eq!(posix_kill_args(4242, true, true), ["-KILL", "--", "-4242"]);
        assert_eq!(posix_kill_args(4242, true, false), ["-TERM", "--", "-4242"]);
        assert_eq!(posix_kill_args(4242, false, true), ["-KILL", "--", "4242"]);
    }

    #[tokio::test]
    async fn a_shell_starts_and_closing_it_ends_it() {
        let handle = spawn_shell(&SpawnShellOptions {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
            shell: None,
            env: None,
        })
        .expect("a shell");
        assert!(handle.pid > 0);
        handle.close(true);
        // Idempotent: closing a terminal that already ended is the ordinary path.
        handle.close(true);
        let _ = tokio::time::timeout(Duration::from_secs(30), handle.wait()).await;
    }
}
