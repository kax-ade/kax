//! `cadre uninstall` — take CADRE off this machine without leaving anything running (#750).
//!
//! Removing the desktop app leaves three things behind on purpose, each for a reason that is right
//! while the app is installed and wrong once the user is leaving:
//!
//! 1. **The detached daemon keeps running.** It survives app replacement by design (see
//!    `packages/client/src-tauri/installer.nsh`), so an uninstall that only deletes files leaves a
//!    process serving from a binary that is gone.
//! 2. **The login auto-start entry stays registered** (launchd, systemd `--user`, Task Scheduler),
//!    so the next logon tries to start a daemon from a path that no longer exists.
//! 3. **`~/.cadre` stays**, with the keys in it. That one is kept by default even here: those keys
//!    decrypt the user's end-to-end-encrypted archives, and deleting them is the one step nobody
//!    can undo. `--purge` deletes it, after a confirmation that names what will be destroyed.
//!
//! # Only what belongs to *this* state directory
//!
//! Both guards exist because `--state-dir` makes several installations per user possible, and an
//! uninstall of one must not reach into another:
//!
//! - **Stop** only the daemon this state directory's `daemon.lock` names, on the port the lock
//!   records, and only if the daemon answering there presents the lock's nonce. `cadre stop` falls
//!   back to the default port when there is no lock; doing that here would stop whichever
//!   installation happened to own that port. Where nothing answers as ours but the lock's pid is
//!   still alive, that is a failure, not "not running": it may be our daemon, hung, with these
//!   files open.
//! - **Remove auto-start** only when the registered command's `--state-dir` is this one. The
//!   registration's identifier is per-platform rather than per-state-directory, so without the
//!   check an uninstall of a scratch state directory would delete the real one's login entry.
//!
//! # A purge asks first, and deletes last
//!
//! Every check and the confirmation run before any step, so a refusal or a "no" changes nothing.
//! The deletion runs after the daemon's process has *exited* (not merely closed its port), and
//! never after an earlier step failed.
//!
//! # What this cannot remove: relay-side records
//!
//! The relay keeps this machine's record and one device record per signed-in account. They hold
//! names and public keys, never session content, and there is no machine-deletion route to call. A
//! purge does make the one existing relay call that applies: it revokes each account's refresh
//! token (`POST /auth/logout`, the same call `cadre logout` makes) before the token is deleted.
//! Everything else is documented in `docs/uninstall.md` rather than invented here.

use std::io::IsTerminal as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use cadre_daemon_support::liveness::{DefaultProcessProbe, ProcessProbe};
use clap::Args;

use crate::autostart::artifacts::Mechanism;
use crate::autostart::{
    autostart_state, disable_autostart, AutostartHost, AutostartOptions, RealHost,
};
use crate::control::{self, DaemonStatus, DaemonTarget, StatusOptions, StopGate, StopOptions};
use crate::errors::Failure;

/// What a person types to confirm `--purge`. A word rather than `y`, because the step destroys keys.
pub const CONFIRM_WORD: &str = "delete";

/// The first line of the notice every daemon start writes into its state directory
/// (`cadred::paths::ensure_state_dir`). The most CADRE-specific marker a directory can carry.
const NOTICE_HEADER: &str = "# CADRE's state directory";

/// Set in a **debug** build to skip the auto-start step, so the integration tests never query or
/// touch the login entry of the machine running them. Ignored in release builds.
pub const TEST_SKIP_AUTOSTART_ENV: &str = "CADRE_TEST_SKIP_AUTOSTART";

/// How long a stopped daemon's process is given to exit before a purge gives up on it.
const EXIT_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug, Args)]
pub struct UninstallArgs {
    /// Also delete the state directory (`~/.cadre`): this machine's keys, credentials, databases
    /// and logs. Asks for confirmation first unless `--yes` is given.
    #[arg(long)]
    pub purge: bool,
    /// Do not ask for confirmation — for scripts and installers.
    #[arg(long)]
    pub yes: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
}

fn pid_alive(pid: u32) -> bool {
    DefaultProcessProbe::new().is_alive(i64::from(pid))
}

// ---------------------------------------------------------------------------------- step: stop

#[derive(Debug, PartialEq, Eq)]
pub enum StopStep {
    /// No `daemon.lock` in this state directory, or the lock names a process that has exited.
    NotRunning,
    Stopped {
        pid: Option<i64>,
    },
    /// A different daemon (another nonce) answers on the lock's port — not ours to stop.
    NotOurs {
        port: u16,
    },
    Failed(String),
}

/// Why the lock's process could not be dealt with, when it is alive and did not answer as ours.
fn live_but_unanswering(state_dir: &Path, pid: u32, what: &str) -> StopStep {
    StopStep::Failed(format!(
        "daemon.lock names pid {pid}, which is still running but {what}. If that process is CADRE's \
         daemon, end it and run this again; if it is not, delete {} and run this again.",
        cadred::paths::lock_path(state_dir).display()
    ))
}

/// Stop the daemon this state directory's lock names — and only that one.
///
/// The lock's pid is checked wherever the daemon did not answer as ours: a process that is alive
/// but not listening, or not answering `daemon.info`, may be our daemon hung or mid-shutdown with
/// these files open, so it is reported as a failure (which blocks a purge) rather than as "not
/// running".
async fn stop_this_daemon(state_dir: &Path) -> StopStep {
    let Some(lock) = cadred::lock::read_lock_record(state_dir) else {
        return StopStep::NotRunning;
    };
    if lock.port == 0 {
        // Written before the server binds. A dead pid is a crash before binding: a stale lock.
        return if pid_alive(lock.pid) {
            live_but_unanswering(state_dir, lock.pid, "has not bound a port yet")
        } else {
            StopStep::NotRunning
        };
    }
    let target = DaemonTarget {
        state_dir: Some(state_dir.to_path_buf()),
        url: None,
        port: Some(lock.port),
    };
    let gate = StopGate {
        observed_nonces: None,
        unrestricted: true,
    };
    let status = control::daemon_status(&StatusOptions {
        target: target.clone(),
        gate: gate.clone(),
        ..Default::default()
    })
    .await;
    match status {
        Ok(DaemonStatus::Running {
            nonce_matches_lock: false,
            ..
        }) => {
            return StopStep::NotOurs { port: lock.port };
        }
        Ok(DaemonStatus::Running { .. } | DaemonStatus::Starting { .. }) => {}
        Ok(DaemonStatus::Stopped { .. }) => {
            return if pid_alive(lock.pid) {
                live_but_unanswering(
                    state_dir,
                    lock.pid,
                    &format!("is not listening on port {}", lock.port),
                )
            } else {
                StopStep::NotRunning
            };
        }
        Ok(_) => {
            // Something holds the port without answering as a CADRE daemon (§7.7).
            return if pid_alive(lock.pid) {
                live_but_unanswering(
                    state_dir,
                    lock.pid,
                    &format!("port {} is not answering as a CADRE daemon", lock.port),
                )
            } else {
                StopStep::NotOurs { port: lock.port }
            };
        }
        Err(failure) => return StopStep::Failed(failure.message),
    }
    match control::stop_daemon(&StopOptions {
        target,
        timeout_ms: None,
        force: false,
        gate,
        info_timeout_ms: None,
    })
    .await
    {
        Ok(result) if result.stopped => StopStep::Stopped { pid: result.pid },
        Ok(_) => StopStep::NotRunning,
        Err(failure) => StopStep::Failed(failure.message),
    }
}

/// Wait for `pid` to exit. `stop_daemon` returns once the port closes, which is before the process
/// has finished closing its database and log.
fn wait_for_exit(pid: u32, within: Duration) -> bool {
    let deadline = std::time::Instant::now() + within;
    while pid_alive(pid) {
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

// ----------------------------------------------------------------------------- step: autostart

#[derive(Debug, PartialEq, Eq)]
pub enum AutostartStep {
    Removed {
        mechanism: String,
        identifier: String,
    },
    NotRegistered,
    /// Registered, but for another state directory — left alone.
    OtherStateDir(String),
    Unsupported,
    Failed(String),
}

/// The `--state-dir` a registered command carries, if any.
fn registered_state_dir(args: &[String]) -> Option<&str> {
    args.iter()
        .position(|arg| arg == "--state-dir")
        .and_then(|at| args.get(at + 1))
        .map(String::as_str)
}

/// Whether two spellings name one directory: canonically when both exist, else lexically with
/// trailing separators dropped (and case folded on Windows, whose filesystems ignore it).
fn same_dir(a: &str, b: &str) -> bool {
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        return ca == cb;
    }
    let trim = |s: &str| s.trim_end_matches(['/', '\\']).to_string();
    let (a, b) = (trim(a), trim(b));
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

/// Remove the login auto-start entry, if it belongs to `state_dir`.
///
/// "Belongs" is read from the `--state-dir` the entry's command carries, which every entry this CLI
/// writes has. When the command cannot be read back, an artifact file naming this directory is
/// enough. Anything else without one — hand-edited, say — is attributed to the default `~/.cadre`,
/// so only an uninstall of that directory (`is_default`) removes it.
///
/// Registered-but-disabled entries count: a disabled Scheduled Task, or a systemd unit file that is
/// present but not enabled, is still something the product left behind.
pub async fn remove_autostart_for<H: AutostartHost>(
    host: &H,
    state_dir: &str,
    is_default: bool,
) -> AutostartStep {
    let options = AutostartOptions {
        state_dir: Some(state_dir.to_string()),
        port: None,
        mirror: None,
        identifier: None,
    };
    let state = autostart_state(host, &options).await;
    if state.mechanism == Mechanism::Unsupported {
        return AutostartStep::Unsupported;
    }
    let artifact_exists = state
        .artifact
        .as_deref()
        .is_some_and(|path| host.file_exists(path));
    if !state.enabled && state.registered.is_none() && state.warnings.is_empty() && !artifact_exists
    {
        return AutostartStep::NotRegistered;
    }
    // When the command could not be read back (a unit file systemd does not report as enabled), the
    // artifact itself still says which state directory it was written for.
    let artifact_names_us = state
        .artifact
        .as_deref()
        .and_then(|path| host.read_file(path))
        .is_some_and(|text| text.contains(state_dir));
    match state
        .registered
        .as_ref()
        .and_then(|r| registered_state_dir(&r.args))
    {
        Some(owner) if !same_dir(owner, state_dir) => {
            return AutostartStep::OtherStateDir(owner.to_string());
        }
        Some(_) => {}
        None if !is_default && !artifact_names_us => {
            return AutostartStep::OtherStateDir("the default state directory (~/.cadre)".into());
        }
        None => {}
    }
    match disable_autostart(host, &options).await {
        Ok(state) => AutostartStep::Removed {
            mechanism: state.mechanism.copy().to_string(),
            identifier: state.identifier,
        },
        Err(Failure { message, .. }) => AutostartStep::Failed(message),
    }
}

// --------------------------------------------------------------------------------- step: purge

fn has_notice(dir: &Path) -> bool {
    ["README.md", "CLAUDE.md", "AGENTS.md"].iter().any(|name| {
        std::fs::read_to_string(dir.join(name)).is_ok_and(|text| text.starts_with(NOTICE_HEADER))
    })
}

/// Why `dir` must not be deleted, or `None` when it is recognisably a CADRE state directory.
///
/// `CADRE_CONFIG_DIR` and `--state-dir` are caller-supplied, so a typo could point a recursive
/// delete anywhere. Refused: a symlink (deleting it would remove the link and keep the keys it
/// points at, while reporting them destroyed), the filesystem root, the home directory or anything
/// containing it, and any directory without a marker only CADRE writes — the daemon's lock or
/// database, the agent notice, or an account or binding file that parses. Generic names such as
/// `config.json` or `logs/` are deliberately not enough: an ordinary project has those.
#[must_use]
pub fn purge_refusal(dir: &Path, home: &Path) -> Option<String> {
    if std::fs::symlink_metadata(dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Some(format!(
            "{} is a symlink; deleting it would leave the keys it points at. Pass the real \
             directory with --state-dir",
            dir.display()
        ));
    }
    if dir.parent().is_none() {
        return Some(format!("{} is a filesystem root", dir.display()));
    }
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if home.starts_with(&canonical) {
        return Some(format!(
            "{} is your home directory or contains it",
            dir.display()
        ));
    }
    let marked = dir.join("daemon.lock").is_file()
        || dir.join("cadre.db").is_file()
        || has_notice(dir)
        || !cadred::paths::read_accounts(dir).is_empty()
        || !cadred::paths::read_bindings(dir).is_empty();
    if !marked {
        return Some(format!(
            "{} does not look like a CADRE state directory (no daemon.lock, cadre.db, agent notice, \
             account or binding in it)",
            dir.display()
        ));
    }
    None
}

/// One line per key the purge will destroy, naming whose it is. Never the key itself.
#[must_use]
pub fn key_inventory(dir: &Path) -> Vec<String> {
    let mut lines = Vec::new();
    for account in cadred::paths::read_accounts(dir) {
        let mut keys = vec!["device signing key"];
        if account.usk.as_deref().is_some_and(|k| !k.is_empty()) {
            keys.push("user secret key (usk)");
        }
        if account
            .recovery_secret_key
            .as_deref()
            .is_some_and(|k| !k.is_empty())
        {
            keys.push("recovery secret key");
        }
        if account
            .refresh_token
            .as_deref()
            .is_some_and(|k| !k.is_empty())
        {
            keys.push("refresh token");
        }
        let name = if account.display_name.is_empty() {
            account.user_id.clone()
        } else {
            format!("{} ({})", account.display_name, account.user_id)
        };
        lines.push(format!(
            "account {name} on {}: {}",
            account.relay_url,
            keys.join(", ")
        ));
    }
    for binding in cadred::paths::read_bindings(dir) {
        lines.push(format!(
            "machine {} on {}: machine signing key",
            binding.machine_id, binding.relay_url
        ));
    }
    if let Some(user) = cadred::paths::read_user_config(dir) {
        lines.push(format!(
            "legacy identity {} on {}: signing key",
            user.user_id, user.relay_url
        ));
    }
    lines
}

/// What the confirmation prompt says before anything is deleted.
#[must_use]
pub fn purge_warning(dir: &Path, inventory: &[String]) -> Vec<String> {
    let mut lines = vec![format!(
        "--purge deletes {} and everything in it: keys, credentials, the session database and logs.",
        dir.display()
    )];
    if inventory.is_empty() {
        lines.push("It holds no account or machine keys.".to_string());
    } else {
        lines.push("These keys will be destroyed:".to_string());
        lines.extend(inventory.iter().map(|line| format!("  - {line}")));
        lines.push(
            "Archives end-to-end encrypted to these keys become unreadable from this machine for \
             good. Only another device still signed in to the account, or a recovery key you saved \
             elsewhere, can read them afterwards."
                .to_string(),
        );
    }
    lines
}

#[derive(Debug, PartialEq, Eq)]
pub enum Confirmation {
    Confirmed,
    Declined,
    /// No terminal to ask on and no `--yes`.
    CannotAsk,
}

/// Ask on the terminal, unless `yes` already answered.
pub fn confirm_purge(
    yes: bool,
    interactive: bool,
    input: &mut dyn std::io::BufRead,
    prompt: &mut dyn std::io::Write,
) -> Confirmation {
    if yes {
        return Confirmation::Confirmed;
    }
    if !interactive {
        return Confirmation::CannotAsk;
    }
    let _ = write!(prompt, "Type `{CONFIRM_WORD}` to delete it: ");
    let _ = prompt.flush();
    let mut answer = String::new();
    if input.read_line(&mut answer).is_err() {
        return Confirmation::Declined;
    }
    if answer.trim() == CONFIRM_WORD {
        Confirmation::Confirmed
    } else {
        Confirmation::Declined
    }
}

/// Revoke each signed-in account's refresh token at its own relay, before the token is deleted.
async fn revoke_refresh_tokens(dir: &Path) -> Vec<String> {
    use crate::verbs::logout_verb::{revoke_refresh_token, Revocation};
    let http = cadred::http::DaemonHttpTransport::default();
    let mut lines = Vec::new();
    for account in cadred::paths::read_accounts(dir) {
        let Some(token) = account.refresh_token.as_deref().filter(|t| !t.is_empty()) else {
            continue;
        };
        // The account's own relay only: a refresh token posted anywhere else is handed to a server
        // with no business seeing it (see `logout_verb::run_logout`).
        match revoke_refresh_token(&http, &account.relay_url, Some(token)).await {
            Revocation::Revoked => lines.push(format!(
                "revoked the refresh token for {} on {}",
                account.user_id, account.relay_url
            )),
            Revocation::Failed(err) => lines.push(format!(
                "warning: the relay would not revoke the refresh token for {} ({err}); it is \
                 deleted from this machine regardless",
                account.user_id
            )),
            Revocation::NothingToRevoke => {}
        }
    }
    lines
}

/// Delete the state directory, retrying briefly: on Windows a just-exited process's handles can
/// outlive it by a moment.
fn remove_state_dir(dir: &Path) -> std::io::Result<()> {
    let mut last = Ok(());
    for _ in 0..10 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => last = Err(err),
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    last
}

/// Everything a purge checks and asks **before** any step runs, so a refusal or a "no" leaves the
/// machine exactly as it was — daemon running, auto-start registered.
fn prepare_purge(state_dir: &Path, yes: bool) -> Result<bool, u8> {
    if !state_dir.exists() {
        println!(
            "state: {} does not exist; nothing to delete",
            state_dir.display()
        );
        return Ok(false);
    }
    let home = cadre_daemon_support::home::home_dir();
    if let Some(reason) = purge_refusal(state_dir, &home) {
        eprintln!(
            "error: refusing to delete {}: {reason}",
            state_dir.display()
        );
        return Err(crate::errors::EXIT_OTHER);
    }
    for line in purge_warning(state_dir, &key_inventory(state_dir)) {
        println!("{line}");
    }
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    match confirm_purge(
        yes,
        interactive,
        &mut std::io::stdin().lock(),
        &mut std::io::stdout(),
    ) {
        Confirmation::Confirmed => Ok(true),
        Confirmation::Declined => {
            println!(
                "nothing changed: kept {}, and the daemon and auto-start as they were",
                state_dir.display()
            );
            Err(crate::errors::EXIT_OTHER)
        }
        Confirmation::CannotAsk => {
            eprintln!(
                "error: --purge needs confirmation; run it in a terminal, or add --yes to confirm \
                 in advance. Nothing was changed."
            );
            Err(crate::errors::EXIT_OTHER)
        }
    }
}

// ------------------------------------------------------------------------------------ the verb

/// The relay-side note every run ends with.
pub const RELAY_NOTE: &str = "The relay still holds this machine's record and a device record per \
account (names and public keys, never session content). Neither the app nor the CLI can remove \
them yet; ask the relay operator. See docs/uninstall.md.";

pub async fn run_uninstall(args: &UninstallArgs) -> u8 {
    let state_dir = args
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    let purge = if args.purge {
        match prepare_purge(&state_dir, args.yes) {
            Ok(purge) => purge,
            Err(code) => return code,
        }
    } else {
        false
    };
    if purge {
        // Before the stop, so a slow relay does not widen the window between the stop and the
        // delete, and while the token still exists to send.
        for line in revoke_refresh_tokens(&state_dir).await {
            println!("{line}");
        }
    }

    let mut failed = false;
    let lock_pid = cadred::lock::read_lock_record(&state_dir).map(|lock| lock.pid);
    match stop_this_daemon(&state_dir).await {
        StopStep::NotRunning => println!("daemon: none running for {}", state_dir.display()),
        StopStep::Stopped { pid } => println!(
            "daemon: stopped (pid {})",
            pid.map_or_else(|| "unknown".to_string(), |pid| pid.to_string())
        ),
        StopStep::NotOurs { port } => println!(
            "daemon: port {port} is served by something other than this state directory's daemon; \
             left alone"
        ),
        StopStep::Failed(message) => {
            eprintln!("error: the daemon could not be stopped: {message}");
            failed = true;
        }
    }

    if TEST_SKIP_AUTOSTART_PERMITTED && std::env::var_os(TEST_SKIP_AUTOSTART_ENV).is_some() {
        println!("autostart: skipped ({TEST_SKIP_AUTOSTART_ENV})");
    } else {
        let home = cadre_daemon_support::home::home_dir();
        let dir = state_dir.to_string_lossy();
        let is_default = same_dir(&dir, &home.join(".cadre").to_string_lossy());
        match remove_autostart_for(&RealHost::detect(), &dir, is_default).await {
            AutostartStep::Removed {
                mechanism,
                identifier,
            } => {
                println!("autostart: removed ({mechanism} {identifier})");
            }
            AutostartStep::NotRegistered => println!("autostart: none registered"),
            AutostartStep::OtherStateDir(other) => {
                println!("autostart: the registered entry belongs to {other}; kept");
            }
            AutostartStep::Unsupported => println!("autostart: not available on this platform"),
            AutostartStep::Failed(message) => {
                eprintln!("error: the login auto-start entry could not be removed: {message}");
                failed = true;
            }
        }
    }

    if purge {
        if failed {
            // A daemon that could not be stopped still has these files open.
            eprintln!(
                "error: not deleting {} while the steps above failed",
                state_dir.display()
            );
            return crate::errors::EXIT_OTHER;
        }
        if let Some(pid) = lock_pid {
            if !wait_for_exit(pid, EXIT_WAIT) {
                eprintln!(
                    "error: not deleting {}: pid {pid} (named by its daemon.lock) is still running",
                    state_dir.display()
                );
                return crate::errors::EXIT_OTHER;
            }
        }
        if let Err(err) = remove_state_dir(&state_dir) {
            eprintln!(
                "error: {} could not be fully deleted: {err}",
                state_dir.display()
            );
            return crate::errors::EXIT_OTHER;
        }
        println!("state: deleted {}", state_dir.display());
    } else if state_dir.exists() {
        println!(
            "state: kept {} (keys and credentials). `cadre uninstall --purge` deletes it.",
            state_dir.display()
        );
    }

    println!("{RELAY_NOTE}");
    if failed {
        crate::errors::EXIT_OTHER
    } else {
        crate::errors::EXIT_OK
    }
}

/// Whether [`TEST_SKIP_AUTOSTART_ENV`] can take effect in this build.
pub const TEST_SKIP_AUTOSTART_PERMITTED: bool = cfg!(debug_assertions);

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-uninstall-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn purge_refuses_a_root_a_home_and_a_directory_that_is_not_a_state_dir() {
        let home = temp_dir("home");
        assert!(purge_refusal(Path::new("/"), &home).is_some());
        assert!(purge_refusal(&home, &home)
            .unwrap()
            .contains("home directory"));
        // An ancestor of home is refused for the same reason.
        assert!(purge_refusal(home.parent().expect("parent"), &home).is_some());
        let stranger = temp_dir("stranger");
        std::fs::write(stranger.join("notes.txt"), "mine").expect("write");
        assert!(purge_refusal(&stranger, &home)
            .unwrap()
            .contains("does not look like"));
        // Names an ordinary project also has are not enough.
        let project = temp_dir("project");
        std::fs::write(project.join("config.json"), "{}").expect("write");
        std::fs::create_dir_all(project.join("logs")).expect("logs");
        std::fs::create_dir_all(project.join("accounts")).expect("accounts");
        assert!(purge_refusal(&project, &home)
            .unwrap()
            .contains("does not look like"));
        // Each CADRE-only marker is.
        for marker in ["daemon.lock", "cadre.db"] {
            let state = temp_dir("state");
            std::fs::write(state.join(marker), "x").expect("write");
            assert_eq!(purge_refusal(&state, &home), None, "{marker}");
        }
        let noticed = temp_dir("notice");
        std::fs::write(
            noticed.join("README.md"),
            format!("{NOTICE_HEADER}\n\nbody"),
        )
        .expect("write");
        assert_eq!(purge_refusal(&noticed, &home), None);
    }

    #[cfg(unix)]
    #[test]
    fn purge_refuses_a_symlinked_state_dir_whose_target_would_survive() {
        let home = temp_dir("home-link");
        let real = temp_dir("real");
        std::fs::write(real.join("daemon.lock"), "x").expect("write");
        let link = temp_dir("links").join("cadre");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        assert!(purge_refusal(&link, &home).unwrap().contains("symlink"));
    }

    #[test]
    fn the_inventory_names_whose_keys_they_are_and_never_prints_a_key() {
        let dir = temp_dir("inventory");
        std::fs::create_dir_all(dir.join("accounts")).expect("accounts");
        std::fs::write(
            dir.join("accounts/a1.json"),
            serde_json::json!({
                "accountId": "a1", "relayUrl": "https://relay.example", "userId": "u-dee",
                "publicKey": "pk", "secretKey": "SECRET-DEVICE-KEY", "displayName": "Dee",
                "usk": "SECRET-USK", "recoverySecretKey": "SECRET-RECOVERY",
                "refreshToken": "SECRET-REFRESH"
            })
            .to_string(),
        )
        .expect("account");
        let inventory = key_inventory(&dir);
        let text = purge_warning(&dir, &inventory).join("\n");
        assert!(
            text.contains("account Dee (u-dee) on https://relay.example"),
            "{text}"
        );
        assert!(text.contains("user secret key (usk)"), "{text}");
        assert!(text.contains("recovery secret key"), "{text}");
        assert!(text.contains("unreadable"), "{text}");
        assert!(
            !text.contains("SECRET-"),
            "a key leaked into the prompt: {text}"
        );
    }

    #[test]
    fn purge_confirmation_needs_the_word_or_yes_and_refuses_without_a_terminal() {
        let mut sink = Vec::new();
        let ask = |answer: &str, interactive: bool, sink: &mut Vec<u8>| {
            confirm_purge(false, interactive, &mut answer.as_bytes(), sink)
        };
        assert_eq!(ask("delete\n", true, &mut sink), Confirmation::Confirmed);
        assert_eq!(ask("y\n", true, &mut sink), Confirmation::Declined);
        assert_eq!(ask("", true, &mut sink), Confirmation::Declined);
        assert_eq!(ask("delete\n", false, &mut sink), Confirmation::CannotAsk);
        assert_eq!(
            confirm_purge(true, false, &mut "".as_bytes(), &mut sink),
            Confirmation::Confirmed
        );
        assert!(String::from_utf8_lossy(&sink).contains("Type `delete`"));
    }

    fn enable_on(host: &crate::autostart::tests::FakeHost, state_dir: &str) {
        let options = AutostartOptions {
            state_dir: Some(state_dir.to_string()),
            port: Some(7878),
            mirror: None,
            identifier: None,
        };
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(crate::autostart::enable_autostart(host, &options))
            .expect("enable");
    }

    fn remove_on(host: &crate::autostart::tests::FakeHost, state_dir: &str) -> AutostartStep {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(remove_autostart_for(host, state_dir, false))
    }

    #[test]
    fn autostart_is_removed_only_for_its_own_state_dir_on_every_platform() {
        for (platform, ours, other) in [
            ("macos", "/home/dev/.cadre", "/home/dev/scratch"),
            ("linux", "/home/dev/.cadre", "/home/dev/scratch"),
            (
                "windows",
                "C:\\Users\\dev\\.cadre",
                "C:\\Users\\dev\\scratch",
            ),
        ] {
            let os = crate::autostart::tests::fake_os();
            let host = crate::autostart::tests::fake_host(platform, &os);
            assert_eq!(
                remove_on(&host, ours),
                AutostartStep::NotRegistered,
                "{platform}"
            );

            enable_on(&host, ours);
            // Another installation's uninstall must not take this one's login entry.
            assert_eq!(
                remove_on(&host, other),
                AutostartStep::OtherStateDir(ours.to_string()),
                "{platform}"
            );
            assert!(
                matches!(remove_on(&host, ours), AutostartStep::Removed { .. }),
                "{platform}"
            );
            assert_eq!(
                remove_on(&host, ours),
                AutostartStep::NotRegistered,
                "{platform}"
            );
        }
    }

    #[test]
    fn a_registered_but_disabled_entry_is_still_removed() {
        // systemd: the unit file is there, `is-enabled` says no. Still ours, still left behind.
        let os = crate::autostart::tests::fake_os();
        let host = crate::autostart::tests::fake_host("linux", &os);
        enable_on(&host, "/home/dev/.cadre");
        os.enabled.borrow_mut().clear();
        assert!(matches!(
            remove_on(&host, "/home/dev/.cadre"),
            AutostartStep::Removed { .. }
        ));
        assert!(
            !os.files
                .borrow()
                .keys()
                .any(|path| path.ends_with("cadre-daemon.service")),
            "the unit file survived: {:?}",
            os.files.borrow().keys().collect::<Vec<_>>()
        );
    }

    #[test]
    fn an_entry_with_no_state_dir_is_removed_only_by_the_default_state_dirs_uninstall() {
        let os = crate::autostart::tests::fake_os();
        let host = crate::autostart::tests::fake_host("macos", &os);
        enable_on(&host, "/home/dev/.cadre");
        // Rewrite the registration as a hand-edited plist with no `--state-dir` in its arguments.
        let plist = os
            .files
            .borrow()
            .iter()
            .find(|(path, _)| path.ends_with(".plist"))
            .map(|(path, text)| (path.clone(), text.clone()))
            .expect("plist");
        let edited = plist
            .1
            .replace("<string>--state-dir</string>", "<string>--quiet</string>");
        os.files.borrow_mut().insert(plist.0, edited);

        assert!(matches!(
            remove_on(&host, "/home/dev/scratch"),
            AutostartStep::OtherStateDir(_)
        ));
        let removed = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(remove_autostart_for(&host, "/home/dev/.cadre", true));
        assert!(
            matches!(removed, AutostartStep::Removed { .. }),
            "{removed:?}"
        );
    }

    #[test]
    fn same_dir_ignores_a_trailing_separator() {
        assert!(same_dir("/nowhere/x/.cadre/", "/nowhere/x/.cadre"));
        assert!(!same_dir("/nowhere/x/.cadre", "/nowhere/y/.cadre"));
    }

    #[test]
    fn registered_state_dir_reads_the_flag_value() {
        let args: Vec<String> = ["up", "--port", "1", "--state-dir", "/x/.cadre"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        assert_eq!(registered_state_dir(&args), Some("/x/.cadre"));
        assert_eq!(registered_state_dir(&args[..3]), None);
    }
}
