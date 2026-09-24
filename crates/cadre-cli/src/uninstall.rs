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
//!   installation happened to own that port.
//! - **Remove auto-start** only when the registered command's `--state-dir` is this one. The
//!   registration's identifier is per-platform rather than per-state-directory, so without the
//!   check an uninstall of a scratch state directory would delete the real one's login entry.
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

use clap::Args;

use crate::autostart::artifacts::Mechanism;
use crate::autostart::{
    autostart_state, disable_autostart, AutostartHost, AutostartOptions, RealHost,
};
use crate::control::{self, DaemonStatus, DaemonTarget, StatusOptions, StopGate, StopOptions};
use crate::errors::Failure;

/// What a person types to confirm `--purge`. A word rather than `y`, because the step destroys keys.
pub const CONFIRM_WORD: &str = "delete";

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

// ---------------------------------------------------------------------------------- step 1: stop

#[derive(Debug, PartialEq, Eq)]
pub enum StopStep {
    /// No `daemon.lock` in this state directory, or the lock names a daemon that is not running.
    NotRunning,
    Stopped {
        pid: Option<i64>,
    },
    /// The lock names a port, and something else answers there — not ours to stop.
    NotOurs {
        port: u16,
    },
    Failed(String),
}

async fn stop_this_daemon(state_dir: &Path) -> StopStep {
    let Some(lock) = cadred::lock::read_lock_record(state_dir) else {
        return StopStep::NotRunning;
    };
    if lock.port == 0 {
        // The lock is written before the server binds; a daemon caught here is mid-start.
        return StopStep::Failed(
            "the daemon is still starting; wait a moment and run `cadre uninstall` again".into(),
        );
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
    match control::daemon_status(&StatusOptions {
        target: target.clone(),
        gate: gate.clone(),
        ..Default::default()
    })
    .await
    {
        Ok(DaemonStatus::Running {
            nonce_matches_lock: false,
            ..
        }) => return StopStep::NotOurs { port: lock.port },
        Ok(DaemonStatus::Running { .. } | DaemonStatus::Starting { .. }) => {}
        Ok(DaemonStatus::Stopped { .. }) => return StopStep::NotRunning,
        Ok(status) => {
            // Something that is not a CADRE daemon holds the port (§7.7).
            if status.as_failure().is_some() {
                return StopStep::NotOurs { port: lock.port };
            }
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

// ----------------------------------------------------------------------------- step 2: autostart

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

fn same_dir(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Remove the login auto-start entry, if it belongs to `state_dir`.
pub async fn remove_autostart_for<H: AutostartHost>(host: &H, state_dir: &str) -> AutostartStep {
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
    if !state.enabled {
        return AutostartStep::NotRegistered;
    }
    // An entry whose command cannot be read back is removed rather than guarded: every entry this
    // CLI writes carries `--state-dir`, so an unreadable one is damaged, and a damaged login entry
    // for a product being uninstalled is exactly what should go.
    if let Some(registered) = state
        .registered
        .as_ref()
        .and_then(|r| registered_state_dir(&r.args))
    {
        if !same_dir(registered, state_dir) {
            return AutostartStep::OtherStateDir(registered.to_string());
        }
    }
    match disable_autostart(host, &options).await {
        Ok(state) => AutostartStep::Removed {
            mechanism: state.mechanism.copy().to_string(),
            identifier: state.identifier,
        },
        Err(Failure { message, .. }) => AutostartStep::Failed(message),
    }
}

// --------------------------------------------------------------------------------- step 3: purge

/// Why `dir` must not be deleted, or `None` when it looks like a CADRE state directory.
///
/// `CADRE_CONFIG_DIR` and `--state-dir` are caller-supplied, so a typo could point a recursive
/// delete at a home directory. Refuse anything that is the filesystem root, the home directory or
/// an ancestor of it, and anything carrying none of the files a state directory has.
#[must_use]
pub fn purge_refusal(dir: &Path, home: &Path) -> Option<String> {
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
    const MARKERS: [&str; 8] = [
        "daemon.lock",
        "config.json",
        "cadre.db",
        "accounts",
        "bindings",
        "user.json",
        "logs",
        "active-account.json",
    ];
    if !MARKERS.iter().any(|marker| dir.join(marker).exists()) {
        return Some(format!(
            "{} does not look like a CADRE state directory (none of {} is in it)",
            dir.display(),
            MARKERS.join(", ")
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
    let http = cadred::http::DaemonHttpTransport::default();
    let mut lines = Vec::new();
    for account in cadred::paths::read_accounts(dir) {
        let Some(token) = account.refresh_token.as_deref().filter(|t| !t.is_empty()) else {
            continue;
        };
        // The account's own relay only: a refresh token posted anywhere else is handed to a server
        // with no business seeing it (see `logout_verb::run_logout`).
        let outcome =
            crate::verbs::logout_verb::revoke_refresh_token(&http, &account.relay_url, Some(token))
                .await;
        lines.push(match outcome {
            crate::verbs::logout_verb::Revocation::Revoked => {
                format!("revoked the refresh token for {} on {}", account.user_id, account.relay_url)
            }
            crate::verbs::logout_verb::Revocation::Failed(err) => format!(
                "warning: the relay would not revoke the refresh token for {} ({err}); it is deleted \
                 from this machine regardless",
                account.user_id
            ),
            crate::verbs::logout_verb::Revocation::NothingToRevoke => continue,
        });
    }
    lines
}

/// Delete the state directory, retrying briefly: on Windows a just-stopped daemon's handles can
/// outlive its exit by a moment.
fn remove_state_dir(dir: &Path) -> std::io::Result<()> {
    let mut last = Ok(());
    for _ in 0..5 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => last = Err(err),
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    last
}

// ------------------------------------------------------------------------------------ the verb

/// The relay-side note every run ends with.
pub const RELAY_NOTE: &str = "The relay still holds this machine's record and a device record per \
account (names and public keys, never session content). There is no self-service removal for them \
yet; ask the relay operator. See docs/uninstall.md.";

pub async fn run_uninstall(args: &UninstallArgs) -> u8 {
    let state_dir = args
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    let mut failed = false;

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

    let host = RealHost::detect();
    match remove_autostart_for(&host, &state_dir.to_string_lossy()).await {
        AutostartStep::Removed {
            mechanism,
            identifier,
        } => {
            println!("autostart: removed ({mechanism} {identifier})");
        }
        AutostartStep::NotRegistered => println!("autostart: none registered"),
        AutostartStep::OtherStateDir(other) => {
            println!("autostart: the registered entry is for {other}; left alone");
        }
        AutostartStep::Unsupported => println!("autostart: not available on this platform"),
        AutostartStep::Failed(message) => {
            eprintln!("error: the login auto-start entry could not be removed: {message}");
            failed = true;
        }
    }

    if args.purge {
        match purge(&state_dir, args.yes, failed).await {
            Ok(()) => {}
            Err(code) => return code,
        }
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

async fn purge(state_dir: &Path, yes: bool, earlier_failure: bool) -> Result<(), u8> {
    if !state_dir.exists() {
        println!(
            "state: {} does not exist; nothing to delete",
            state_dir.display()
        );
        return Ok(());
    }
    if earlier_failure {
        // A daemon that could not be stopped still has these files open, and would rewrite some.
        eprintln!(
            "error: not deleting {} while the steps above failed",
            state_dir.display()
        );
        return Err(crate::errors::EXIT_OTHER);
    }
    let home = cadre_daemon_support::home::home_dir();
    if let Some(reason) = purge_refusal(state_dir, &home) {
        eprintln!(
            "error: refusing to delete {}: {reason}",
            state_dir.display()
        );
        return Err(crate::errors::EXIT_OTHER);
    }
    let inventory = key_inventory(state_dir);
    for line in purge_warning(state_dir, &inventory) {
        println!("{line}");
    }
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let confirmation = confirm_purge(
        yes,
        interactive,
        &mut std::io::stdin().lock(),
        &mut std::io::stdout(),
    );
    match confirmation {
        Confirmation::Confirmed => {}
        Confirmation::Declined => {
            println!("state: kept {}", state_dir.display());
            return Err(crate::errors::EXIT_OTHER);
        }
        Confirmation::CannotAsk => {
            eprintln!(
                "error: --purge needs confirmation; run it in a terminal, or add --yes to confirm \
                 in advance"
            );
            return Err(crate::errors::EXIT_OTHER);
        }
    }
    for line in revoke_refresh_tokens(state_dir).await {
        println!("{line}");
    }
    if let Err(err) = remove_state_dir(state_dir) {
        eprintln!("error: {} could not be deleted: {err}", state_dir.display());
        return Err(crate::errors::EXIT_OTHER);
    }
    println!("state: deleted {}", state_dir.display());
    Ok(())
}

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
        let state = temp_dir("state");
        std::fs::write(state.join("config.json"), "{}").expect("write");
        assert_eq!(purge_refusal(&state, &home), None);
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
            .block_on(remove_autostart_for(host, state_dir))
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
    fn registered_state_dir_reads_the_flag_value() {
        let args: Vec<String> = ["up", "--port", "1", "--state-dir", "/x/.cadre"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        assert_eq!(registered_state_dir(&args), Some("/x/.cadre"));
        assert_eq!(registered_state_dir(&args[..3]), None);
    }
}
