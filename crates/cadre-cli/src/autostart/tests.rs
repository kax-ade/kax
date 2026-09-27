//! A port of `packages/cli/src/daemon-control/autostart.test.ts`.
//!
//! The shell-outs are behind [`AutostartHost`], so these tests exercise the real orchestration —
//! argv, artefact content, idempotency, state read-back — while registering nothing on the machine
//! running them. One real end-to-end `schtasks` registration was done by hand under a distinct task
//! name and removed again; it is deliberately not a test, because a test that mutates the
//! developer's Task Scheduler is a test nobody can run twice.
//!
//! The executable in every expectation is **this test binary**, because [`crate::exe::current_exe`]
//! is the port's one answer to "where am I" and the registration is built from it. The TypeScript
//! original had to stub a Node interpreter and an engine script here; a single binary has neither.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use super::artifacts::{launch_agent_plist, systemd_unit, ArtifactCommand, ArtifactSpec};
use super::*;

const WINDOWS_STATE_DIR: &str = "C:\\Users\\dev\\.cadre";
const UNIX_STATE_DIR: &str = "/home/dev/.cadre";

fn state_dir_for(platform: &Platform) -> &'static str {
    if matches!(platform, Platform::Windows) {
        WINDOWS_STATE_DIR
    } else {
        UNIX_STATE_DIR
    }
}

fn exe() -> String {
    crate::exe::current_exe()
        .expect("a test binary can name itself")
        .to_string_lossy()
        .into_owned()
}

#[derive(Default)]
pub(crate) struct FakeOs {
    pub(crate) files: RefCell<BTreeMap<String, String>>,
    /// Windows: task name -> registered XML.
    tasks: RefCell<BTreeMap<String, String>>,
    /// launchd: labels currently bootstrapped into the GUI domain.
    loaded: RefCell<BTreeSet<String>>,
    /// systemd: units with a `default.target.wants` symlink.
    pub(crate) enabled: RefCell<BTreeSet<String>>,
    linger: RefCell<BTreeSet<String>>,
    calls: RefCell<Vec<String>>,
    /// Per-argv0 failure injection: `{ "schtasks": { code: 1, stderr: "Access is denied." } }`.
    fail: RefCell<BTreeMap<String, ExecResult>>,
    /// Set when a test wants the recorded executable to have moved out from under a registration.
    exe_vanished: Cell<bool>,
    /// Set when a test wants every write and removal to be refused by the filesystem.
    read_only: Cell<bool>,
}

pub(crate) fn fake_os() -> Rc<FakeOs> {
    Rc::new(FakeOs::default())
}

fn ok(stdout: &str) -> ExecResult {
    ExecResult {
        code: 0,
        stdout: stdout.to_string(),
        stderr: String::new(),
    }
}

fn missing() -> ExecResult {
    ExecResult {
        code: 1,
        stdout: String::new(),
        stderr: "not found".into(),
    }
}

pub(crate) struct FakeHost {
    platform: Platform,
    os: Rc<FakeOs>,
}

pub(crate) fn fake_host(platform: &str, os: &Rc<FakeOs>) -> FakeHost {
    FakeHost {
        platform: Platform::named(platform),
        os: Rc::clone(os),
    }
}

fn options_for(platform: &Platform) -> AutostartOptions {
    AutostartOptions {
        state_dir: Some(state_dir_for(platform).to_string()),
        port: Some(7878),
        mirror: None,
        identifier: None,
    }
}

/// `args[args.indexOf(flag) + 1]`.
fn after<'a>(args: &[&'a str], flag: &str) -> &'a str {
    args.iter()
        .position(|arg| *arg == flag)
        .and_then(|at| args.get(at + 1))
        .copied()
        .unwrap_or("")
}

impl AutostartHost for FakeHost {
    fn platform(&self) -> &Platform {
        &self.platform
    }

    fn home(&self) -> &str {
        if matches!(self.platform, Platform::Windows) {
            "C:\\Users\\dev"
        } else {
            "/home/dev"
        }
    }

    fn user(&self) -> &str {
        "dev"
    }

    fn windows_user(&self) -> &str {
        "HOST\\dev"
    }

    fn uid(&self) -> u32 {
        501
    }

    async fn exec(&self, exe_name: &str, args: &[&str]) -> ExecResult {
        self.os.calls.borrow_mut().push(
            std::iter::once(exe_name)
                .chain(args.iter().copied())
                .collect::<Vec<_>>()
                .join(" "),
        );
        if let Some(injected) = self.os.fail.borrow().get(exe_name) {
            return injected.clone();
        }
        match exe_name {
            "schtasks" => {
                let name = after(args, "/TN").to_string();
                match args.first().copied() {
                    Some("/Create") => {
                        let xml_path = after(args, "/XML");
                        let content = self.os.files.borrow().get(xml_path).cloned();
                        match content {
                            None => ExecResult {
                                code: 1,
                                stdout: String::new(),
                                stderr: "XML file not found".into(),
                            },
                            Some(content) => {
                                self.os.tasks.borrow_mut().insert(name, content);
                                ok("SUCCESS")
                            }
                        }
                    }
                    Some("/Query") => self.os.tasks.borrow().get(&name).map_or_else(
                        || ExecResult {
                            code: 1,
                            stdout: String::new(),
                            stderr: "The system cannot find the file specified.".into(),
                        },
                        |xml| ok(xml),
                    ),
                    Some("/Delete") => {
                        if self.os.tasks.borrow_mut().remove(&name).is_some() {
                            ok("SUCCESS")
                        } else {
                            ExecResult {
                                code: 1,
                                stdout: String::new(),
                                stderr: "The system cannot find the file specified.".into(),
                            }
                        }
                    }
                    _ => missing(),
                }
            }
            "launchctl" => {
                let label = args
                    .get(1)
                    .and_then(|arg| arg.rsplit('/').next())
                    .unwrap_or("")
                    .to_string();
                match args.first().copied() {
                    Some("bootstrap") => {
                        let plist = args.get(2).copied().unwrap_or("");
                        let content = self.os.files.borrow().get(plist).cloned();
                        match content {
                            None => ExecResult {
                                code: 1,
                                stdout: String::new(),
                                stderr: "no such file".into(),
                            },
                            Some(content) => {
                                let after_key = content
                                    .split_once("<key>Label</key>")
                                    .map(|(_, rest)| rest.to_string())
                                    .unwrap_or_default();
                                let label = super::between(&after_key, "<string>", "</string>")
                                    .unwrap_or("")
                                    .to_string();
                                self.os.loaded.borrow_mut().insert(label);
                                ok("")
                            }
                        }
                    }
                    Some("bootout") => {
                        if self.os.loaded.borrow_mut().remove(&label) {
                            ok("")
                        } else {
                            missing()
                        }
                    }
                    Some("print") => {
                        if self.os.loaded.borrow().contains(&label) {
                            ok(&format!("{label} = {{}}"))
                        } else {
                            missing()
                        }
                    }
                    _ => missing(),
                }
            }
            "systemctl" => {
                let unit = args.last().copied().unwrap_or("").to_string();
                match args.get(1).copied() {
                    Some("daemon-reload") => ok(""),
                    Some("enable") => {
                        if self
                            .os
                            .files
                            .borrow()
                            .contains_key(&format!("/home/dev/.config/systemd/user/{unit}"))
                        {
                            self.os.enabled.borrow_mut().insert(unit);
                            ok("")
                        } else {
                            ExecResult {
                                code: 1,
                                stdout: String::new(),
                                stderr: "No such file".into(),
                            }
                        }
                    }
                    Some("disable") => {
                        if self.os.enabled.borrow_mut().remove(&unit) {
                            ok("")
                        } else {
                            missing()
                        }
                    }
                    Some("is-enabled") => {
                        if self.os.enabled.borrow().contains(&unit) {
                            ok("enabled\n")
                        } else {
                            ExecResult {
                                code: 1,
                                stdout: "disabled\n".into(),
                                stderr: String::new(),
                            }
                        }
                    }
                    _ => missing(),
                }
            }
            "loginctl" => {
                let user = args.get(1).copied().unwrap_or("").to_string();
                match args.first().copied() {
                    Some("enable-linger") => {
                        self.os.linger.borrow_mut().insert(user);
                        ok("")
                    }
                    Some("show-user") => ok(&format!(
                        "Linger={}\n",
                        if self.os.linger.borrow().contains(&user) {
                            "yes"
                        } else {
                            "no"
                        }
                    )),
                    _ => missing(),
                }
            }
            _ => missing(),
        }
    }

    fn read_file(&self, path: &str) -> Option<String> {
        self.os.files.borrow().get(path).cloned()
    }

    fn write_file(&self, path: &str, content: &str, _encoding: Encoding) -> Result<(), String> {
        if self.os.read_only.get() {
            return Err("EACCES: permission denied".into());
        }
        self.os
            .files
            .borrow_mut()
            .insert(path.to_string(), content.to_string());
        Ok(())
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        if self.os.read_only.get() {
            return Err("EPERM: operation not permitted".into());
        }
        self.os.files.borrow_mut().remove(path);
        Ok(())
    }

    /// This binary exists on this virtual machine unless a test says otherwise.
    fn file_exists(&self, path: &str) -> bool {
        if path == exe() {
            return !self.os.exe_vanished.get();
        }
        self.os.files.borrow().contains_key(path)
    }

    fn ensure_dir(&self, _path: &str) -> Result<(), String> {
        Ok(())
    }
}

fn windows_task(os: &Rc<FakeOs>) -> String {
    os.tasks
        .borrow()
        .get("CADRE\\cadre-daemon")
        .cloned()
        .unwrap_or_default()
}

fn expected_windows_args() -> Vec<String> {
    [
        "daemon",
        "start",
        "--port",
        "7878",
        "--state-dir",
        WINDOWS_STATE_DIR,
        "--wait",
        "3000",
    ]
    .iter()
    .map(|arg| (*arg).to_string())
    .collect()
}

fn expected_unix_args() -> Vec<String> {
    ["up", "--port", "7878", "--state-dir", UNIX_STATE_DIR]
        .iter()
        .map(|arg| (*arg).to_string())
        .collect()
}

// ------------------------------------------------------------------ Windows: schtasks

#[tokio::test]
async fn enable_registers_one_per_user_logon_task_carrying_this_binarys_argv() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    let state = enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");

    assert!(state.enabled);
    assert_eq!(state.mechanism, Mechanism::Schtasks);
    assert_eq!(state.identifier, "CADRE\\cadre-daemon");
    assert_eq!(state.supervision, Supervision::StartAtLogon);
    assert_eq!(os.tasks.borrow().len(), 1);

    let stored = windows_task(&os);
    // `schtasks /Create /XML` reads Unicode; the BOM is what stops a profile path with an accent in
    // it from being misread, so it is part of the artefact rather than incidental.
    assert_eq!(stored.chars().next(), Some('\u{feff}'));
    let xml = &stored[stored
        .char_indices()
        .nth(1)
        .map_or(stored.len(), |(at, _)| at)..];
    assert!(
        xml.contains(&format!("<Command>{}</Command>", exe())),
        "{xml}"
    );
    // The *starter*, so the long-lived daemon is the windowless detached child rather than the
    // task's own console process.
    assert!(
        xml.contains(&format!(
            "<Arguments>daemon start --port 7878 --state-dir {WINDOWS_STATE_DIR} --wait 3000</Arguments>"
        )),
        "{xml}"
    );
    assert_eq!(
        xml,
        windows_task_xml(&ArtifactSpec {
            identifier: "CADRE\\cadre-daemon".into(),
            command: ArtifactCommand {
                exe: exe(),
                args: expected_windows_args(),
                env: vec![],
            },
            working_dir: WINDOWS_STATE_DIR.into(),
            log_dir: format!("{WINDOWS_STATE_DIR}\\logs"),
            windows_user: "HOST\\dev".into(),
        })
    );
    // /F is what makes /Create idempotent rather than an error on the second run.
    assert!(os
        .calls
        .borrow()
        .iter()
        .any(|call| call.starts_with("schtasks /Create") && call.contains("/F")));
}

#[tokio::test]
async fn enable_needs_no_elevation() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    for call in os.calls.borrow().iter() {
        let lowered = call.to_lowercase();
        for forbidden in ["runas", "powershell", "start-process", "/ru system"] {
            assert!(!lowered.contains(forbidden), "{call}");
        }
    }
    assert!(windows_task(&os).contains("<RunLevel>LeastPrivilege</RunLevel>"));
}

#[tokio::test]
async fn enabling_twice_leaves_exactly_one_task_and_the_same_state() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    let first = enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("first");
    let second = enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("second");
    assert_eq!(os.tasks.borrow().len(), 1);
    assert_eq!(first, second);
}

#[tokio::test]
async fn an_access_denied_registration_is_a_failure_rather_than_silently_doing_nothing() {
    let os = fake_os();
    os.fail.borrow_mut().insert(
        "schtasks".into(),
        ExecResult {
            code: 1,
            stdout: String::new(),
            stderr: "ERROR: Access is denied.".into(),
        },
    );
    let host = fake_host("windows", &os);
    let failure = enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect_err("must fail");
    assert_eq!(failure.kind, "autostart-failed");
    assert!(
        failure.message.contains("Access is denied"),
        "{}",
        failure.message
    );
    // The hint refuses to suggest elevation: everything here is user-scoped on purpose.
    assert!(
        failure.hint.contains("needs no administrator rights"),
        "{}",
        failure.hint
    );
    assert_eq!(failure.exit_code, EXIT_OTHER);
}

#[tokio::test]
async fn it_stops_claiming_enabled_once_the_task_is_removed_out_of_band() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    assert!(
        autostart_state(&host, &options_for(&Platform::Windows))
            .await
            .enabled
    );

    // Someone opened Task Scheduler and pressed Delete.
    os.tasks.borrow_mut().remove("CADRE\\cadre-daemon");
    let state = autostart_state(&host, &options_for(&Platform::Windows)).await;
    assert!(!state.enabled);
    // The generated XML still sitting in the state dir must not be mistaken for a registration.
    let artifact = autostart_artifact_path(
        &Platform::Windows,
        WINDOWS_STATE_DIR,
        "C:\\Users\\dev",
        None,
    );
    assert!(os.files.borrow().contains_key(&artifact), "{artifact}");
}

#[tokio::test]
async fn it_warns_when_the_executable_the_task_points_at_has_moved() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    // The recorded exe is checked against the filesystem, not against a fresh resolution: on Windows
    // an upgrade *renames* the running binary (measured: delete is denied, rename is not), which
    // leaves a task whose <Command> no longer exists.
    os.exe_vanished.set(true);
    let state = autostart_state(&host, &options_for(&Platform::Windows)).await;
    assert!(
        state.enabled,
        "the registration is still there — only its target moved"
    );
    let warnings = state.warnings.join(" ");
    assert!(warnings.contains(&exe()), "{warnings}");
    assert!(warnings.contains("cadre daemon enable"), "{warnings}");
}

#[tokio::test]
async fn it_reads_the_registered_command_back_from_the_os_rather_than_remembering_it() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    let state = autostart_state(&host, &options_for(&Platform::Windows)).await;
    assert_eq!(
        state.registered,
        Some(RegisteredCommand {
            exe: exe(),
            args: expected_windows_args()
        })
    );
}

#[tokio::test]
async fn a_task_that_exists_but_is_disabled_is_not_enabled_and_says_why() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    // Someone unticked it in Task Scheduler: the task is still registered, and it will not run.
    let stored = windows_task(&os).replace(
        "<Enabled>true</Enabled>\n    <Hidden>",
        "<Enabled>false</Enabled>\n    <Hidden>",
    );
    os.tasks
        .borrow_mut()
        .insert("CADRE\\cadre-daemon".into(), stored);
    let state = autostart_state(&host, &options_for(&Platform::Windows)).await;
    assert!(!state.enabled);
    assert!(
        state.warnings.join(" ").contains("exists but is disabled"),
        "{:?}",
        state.warnings
    );
    // The `<Enabled>true</Enabled>` inside `<LogonTrigger>` must not rescue it, and must not be what
    // the check reads either: only `<Settings>` decides.
    assert!(state.registered.is_some());
}

#[tokio::test]
async fn a_no_mirror_registration_carries_the_flag_on_argv() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    let state = enable_autostart(
        &host,
        &AutostartOptions {
            mirror: Some(false),
            ..options_for(&Platform::Windows)
        },
    )
    .await
    .expect("enable");
    assert_eq!(
        state
            .registered
            .expect("registered")
            .args
            .last()
            .map(String::as_str),
        Some("--no-mirror")
    );
}

// ------------------------------------------------------------------ disable

#[tokio::test]
async fn disable_removes_the_task_and_the_generated_artefact() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    let state = disable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("disable");
    assert!(!state.enabled);
    assert!(os.tasks.borrow().is_empty());
    assert!(os.files.borrow().is_empty());
}

#[tokio::test]
async fn disable_succeeds_quietly_when_nothing_was_ever_enabled() {
    let os = fake_os();
    let host = fake_host("windows", &os);
    let state = disable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("disable");
    assert!(!state.enabled);
    assert_eq!(state.mechanism, Mechanism::Schtasks);
    assert!(state.warnings.is_empty());
    // Nothing was deleted, because there was nothing to delete.
    assert!(!os
        .calls
        .borrow()
        .iter()
        .any(|call| call.contains("/Delete")));
}

#[tokio::test]
async fn a_filesystem_that_refuses_the_write_or_the_removal_is_a_failure_not_a_claim() {
    // The sharpest case is macOS and Linux, where the file *is* the registration: a swallowed
    // removal would leave an agent that runs at the next login while the user was told it was
    // disabled, and a swallowed write would print "enabled" over nothing at all.
    for platform in ["windows", "macos", "linux"] {
        let os = fake_os();
        let host = fake_host(platform, &os);
        let options = options_for(host.platform());
        os.read_only.set(true);
        let failure = enable_autostart(&host, &options)
            .await
            .expect_err("enable must fail");
        assert_eq!(failure.kind, "autostart-failed", "{platform}");
        assert!(
            failure.message.contains("permission denied"),
            "{platform}: {}",
            failure.message
        );

        os.read_only.set(false);
        enable_autostart(&host, &options).await.expect("enable");
        os.read_only.set(true);
        let failure = disable_autostart(&host, &options)
            .await
            .expect_err("disable must fail");
        assert_eq!(failure.kind, "autostart-failed", "{platform}");
        assert!(
            failure.message.contains("operation not permitted"),
            "{platform}: {}",
            failure.message
        );
    }
}

#[tokio::test]
async fn disable_is_idempotent_across_platforms() {
    for platform in ["windows", "macos", "linux"] {
        let os = fake_os();
        let host = fake_host(platform, &os);
        let options = options_for(host.platform());
        enable_autostart(&host, &options).await.expect("enable");
        disable_autostart(&host, &options)
            .await
            .expect("first disable");
        let second = disable_autostart(&host, &options)
            .await
            .expect("second disable");
        assert!(!second.enabled, "{platform}");
        assert!(
            second.warnings.is_empty(),
            "{platform}: {:?}",
            second.warnings
        );
    }
}

// ------------------------------------------------------------------ macOS: launchd

#[tokio::test]
async fn macos_writes_a_keepalive_launch_agent_and_bootstraps_it() {
    let os = fake_os();
    let host = fake_host("macos", &os);
    let state = enable_autostart(&host, &options_for(&Platform::MacOs))
        .await
        .expect("enable");

    let plist_path = "/home/dev/Library/LaunchAgents/dev.cadre.daemon.plist";
    assert!(state.enabled);
    assert_eq!(state.mechanism, Mechanism::Launchd);
    assert_eq!(state.identifier, "dev.cadre.daemon");
    assert_eq!(state.supervision, Supervision::Keepalive);
    assert_eq!(state.artifact.as_deref(), Some(plist_path));
    assert_eq!(
        os.files.borrow().get(plist_path).cloned(),
        Some(launch_agent_plist(&ArtifactSpec {
            identifier: "dev.cadre.daemon".into(),
            command: ArtifactCommand {
                exe: exe(),
                args: expected_unix_args(),
                env: vec![
                    ("CADRE_CONFIG_DIR".into(), UNIX_STATE_DIR.into()),
                    ("CADRE_STARTED_BY".into(), LOGIN_STARTED_BY.into()),
                ],
            },
            working_dir: UNIX_STATE_DIR.into(),
            log_dir: format!("{UNIX_STATE_DIR}/logs"),
            windows_user: "HOST\\dev".into(),
        }))
    );
    assert!(os.loaded.borrow().contains("dev.cadre.daemon"));
    assert_eq!(state.active, Some(true));
    // bootout before bootstrap, so re-enabling replaces a loaded agent instead of erroring.
    let calls = os.calls.borrow();
    assert!(calls
        .iter()
        .any(|call| call == "launchctl bootout gui/501/dev.cadre.daemon"));
    assert!(calls.iter().any(|call| call
        == "launchctl bootstrap gui/501 /home/dev/Library/LaunchAgents/dev.cadre.daemon.plist"));
}

#[tokio::test]
async fn macos_is_idempotent_and_keeps_exactly_one_agent() {
    let os = fake_os();
    let host = fake_host("macos", &os);
    enable_autostart(&host, &options_for(&Platform::MacOs))
        .await
        .expect("first");
    enable_autostart(&host, &options_for(&Platform::MacOs))
        .await
        .expect("second");
    assert_eq!(
        os.files
            .borrow()
            .keys()
            .filter(|path| path.ends_with(".plist"))
            .count(),
        1
    );
    assert_eq!(os.loaded.borrow().len(), 1);
}

#[tokio::test]
async fn macos_reports_disabled_once_the_plist_is_deleted_out_of_band() {
    let os = fake_os();
    let host = fake_host("macos", &os);
    enable_autostart(&host, &options_for(&Platform::MacOs))
        .await
        .expect("enable");
    os.files
        .borrow_mut()
        .remove("/home/dev/Library/LaunchAgents/dev.cadre.daemon.plist");
    assert!(
        !autostart_state(&host, &options_for(&Platform::MacOs))
            .await
            .enabled
    );
}

#[tokio::test]
async fn macos_keeps_the_plist_but_warns_when_it_could_not_be_loaded_now() {
    let os = fake_os();
    os.fail.borrow_mut().insert(
        "launchctl".into(),
        ExecResult {
            code: 1,
            stdout: String::new(),
            stderr: "Bootstrap failed: 5: Input/output error".into(),
        },
    );
    let host = fake_host("macos", &os);
    let state = enable_autostart(&host, &options_for(&Platform::MacOs))
        .await
        .expect("enable");
    // The plist is on disk, so the agent loads at the next login even though loading it now failed.
    assert!(state.enabled);
    assert_eq!(state.active, Some(false));
    let warnings = state.warnings.join(" ");
    assert!(
        warnings.contains("registered for the next login"),
        "{warnings}"
    );
    assert!(warnings.contains("Input/output error"), "{warnings}");
}

// ------------------------------------------------------------------ Linux: systemd --user

#[tokio::test]
async fn linux_writes_a_user_unit_enables_it_and_enables_lingering() {
    let os = fake_os();
    let host = fake_host("linux", &os);
    let state = enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("enable");

    let unit_path = "/home/dev/.config/systemd/user/cadre-daemon.service";
    assert!(state.enabled);
    assert_eq!(state.mechanism, Mechanism::Systemd);
    assert_eq!(state.identifier, "cadre-daemon");
    assert_eq!(state.supervision, Supervision::RestartOnFailure);
    assert_eq!(state.artifact.as_deref(), Some(unit_path));
    assert_eq!(state.linger, Some(true));
    assert_eq!(
        os.files.borrow().get(unit_path).cloned(),
        Some(systemd_unit(&ArtifactSpec {
            identifier: "cadre-daemon".into(),
            command: ArtifactCommand {
                exe: exe(),
                args: expected_unix_args(),
                env: vec![
                    ("CADRE_CONFIG_DIR".into(), UNIX_STATE_DIR.into()),
                    ("CADRE_STARTED_BY".into(), LOGIN_STARTED_BY.into()),
                ],
            },
            working_dir: UNIX_STATE_DIR.into(),
            log_dir: format!("{UNIX_STATE_DIR}/logs"),
            windows_user: "HOST\\dev".into(),
        }))
    );
    let calls = os.calls.borrow();
    for expected in [
        "systemctl --user daemon-reload",
        "systemctl --user enable cadre-daemon.service",
        "loginctl enable-linger dev",
    ] {
        assert!(calls.iter().any(|call| call == expected), "{expected}");
    }
    assert!(state.warnings.is_empty(), "{:?}", state.warnings);
}

#[tokio::test]
async fn linux_keeps_the_unit_but_warns_explicitly_when_lingering_could_not_be_enabled() {
    let os = fake_os();
    os.fail.borrow_mut().insert(
        "loginctl".into(),
        ExecResult {
            code: 1,
            stdout: String::new(),
            stderr: "Failed to enable linger: Interactive authentication required.".into(),
        },
    );
    let host = fake_host("linux", &os);
    let state = enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("enable");

    assert!(state.enabled);
    assert_eq!(state.linger, Some(false));
    // Without linger the unit dies with the last session, which defeats the point of enabling it.
    let warning = state.warnings.join(" ");
    assert!(warning.contains("loginctl enable-linger dev"), "{warning}");
    assert!(warning.contains("last login session"), "{warning}");
}

#[tokio::test]
async fn linux_is_idempotent() {
    let os = fake_os();
    let host = fake_host("linux", &os);
    let first = enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("first");
    let second = enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("second");
    assert_eq!(first, second);
    assert_eq!(os.enabled.borrow().len(), 1);
    assert_eq!(
        os.files
            .borrow()
            .keys()
            .filter(|path| path.ends_with(".service"))
            .count(),
        1
    );
}

#[tokio::test]
async fn linux_reports_disabled_when_the_unit_file_was_removed_but_the_symlink_survived() {
    let os = fake_os();
    let host = fake_host("linux", &os);
    enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("enable");
    os.files
        .borrow_mut()
        .remove("/home/dev/.config/systemd/user/cadre-daemon.service");
    assert!(
        !autostart_state(&host, &options_for(&Platform::Linux))
            .await
            .enabled
    );
}

#[tokio::test]
async fn linux_reports_disabled_when_the_unit_file_survived_but_it_is_no_longer_enabled() {
    let os = fake_os();
    let host = fake_host("linux", &os);
    enable_autostart(&host, &options_for(&Platform::Linux))
        .await
        .expect("enable");
    os.enabled.borrow_mut().clear();
    assert!(
        !autostart_state(&host, &options_for(&Platform::Linux))
            .await
            .enabled
    );
}

// ------------------------------------------------------------------ everything else

#[tokio::test]
async fn unsupported_platforms_refuse_to_pretend() {
    let os = fake_os();
    let host = fake_host("freebsd", &os);
    let options = options_for(host.platform());
    let failure = enable_autostart(&host, &options)
        .await
        .expect_err("must refuse");
    assert_eq!(failure.kind, "autostart-unsupported");
    assert!(
        failure
            .message
            .contains("login auto-start is not implemented for freebsd"),
        "{}",
        failure.message
    );

    let state = autostart_state(&host, &options).await;
    assert!(!state.enabled);
    assert_eq!(state.mechanism, Mechanism::Unsupported);
    assert_eq!(state.supervision, Supervision::None);
    // Nothing was registered, so there is no artefact to name.
    assert!(state.artifact.is_none());
    // …and `disable` still succeeds, because there is nothing to remove.
    assert!(
        !disable_autostart(&host, &options)
            .await
            .expect("disable")
            .enabled
    );
}

#[tokio::test]
async fn the_login_origin_label_is_carried_on_every_mechanism_that_has_an_environment() {
    assert_eq!(LOGIN_STARTED_BY, "login");
    // Neither `cli` (no CLI ran) nor `foreground` (no terminal). Unlike the TypeScript, this value
    // survives to the wire: `DaemonInfoResultStartedBy` has a `Login` member.
    for platform in ["macos", "linux"] {
        let os = fake_os();
        let host = fake_host(platform, &os);
        enable_autostart(&host, &options_for(host.platform()))
            .await
            .expect("enable");
        let artefacts = os
            .files
            .borrow()
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        assert!(artefacts.contains("CADRE_STARTED_BY"), "{platform}");
        assert!(artefacts.contains(LOGIN_STARTED_BY), "{platform}");
    }
    // Windows cannot carry one: Task Scheduler's schema has no environment element at any version,
    // which is why the state dir travels on argv instead.
    let os = fake_os();
    let host = fake_host("windows", &os);
    enable_autostart(&host, &options_for(&Platform::Windows))
        .await
        .expect("enable");
    assert!(!windows_task(&os).contains("CADRE_STARTED_BY"));
}

#[test]
fn the_two_verbs_parse_and_refuse_flags_that_mean_nothing_to_them() {
    use clap::Parser as _;
    let parse = |args: &[&str]| {
        crate::cli::Cli::try_parse_from(std::iter::once("cadre").chain(args.iter().copied()))
    };
    assert!(parse(&["daemon", "enable"]).is_ok());
    assert!(parse(&[
        "daemon",
        "enable",
        "--port",
        "7900",
        "--no-mirror",
        "--state-dir",
        "/srv/cadre",
        "--json"
    ])
    .is_ok());
    assert!(parse(&["daemon", "disable"]).is_ok());
    assert!(parse(&["daemon", "disable", "--json"]).is_ok());
    // Accepting these would teach a caller that they do something. `disable` removes whatever is
    // registered; it has no port and no mirror setting to disagree about.
    assert!(parse(&["daemon", "disable", "--no-mirror"]).is_err());
    assert!(parse(&["daemon", "disable", "--port", "7878"]).is_err());
    // No top-level spelling: `stop` and `restart` were promoted deliberately and these were not.
    assert!(parse(&["enable"]).is_err());
    assert!(parse(&["disable"]).is_err());
    // `--state-dir` reaches `Command::state_dir()`, so it sets `CADRE_CONFIG_DIR` exactly as it does
    // for every other verb — which matters here more than anywhere else, because the registration
    // this writes is the thing that has to find the same state dir months later.
    let enabled = parse(&["daemon", "enable", "--state-dir", "/srv/cadre"]).expect("parse");
    assert_eq!(
        enabled.command.state_dir(),
        Some(&std::path::PathBuf::from("/srv/cadre"))
    );
    let disabled = parse(&["daemon", "disable", "--state-dir", "/srv/cadre"]).expect("parse");
    assert_eq!(
        disabled.command.state_dir(),
        Some(&std::path::PathBuf::from("/srv/cadre"))
    );
}

#[test]
fn the_artefact_path_is_per_platform_and_named_after_the_identifier() {
    assert_eq!(
        autostart_artifact_path(&Platform::Windows, "C:\\s", "C:\\Users\\dev", None),
        "C:\\s\\autostart\\cadre-daemon.xml"
    );
    // A throwaway self-test registration must not overwrite the real one's XML.
    assert_eq!(
        autostart_artifact_path(
            &Platform::Windows,
            "C:\\s",
            "C:\\Users\\dev",
            Some("CADRE\\probe")
        ),
        "C:\\s\\autostart\\probe.xml"
    );
    assert_eq!(
        autostart_artifact_path(&Platform::MacOs, "/s", "/home/dev", None),
        "/home/dev/Library/LaunchAgents/dev.cadre.daemon.plist"
    );
    assert_eq!(
        autostart_artifact_path(&Platform::Linux, "/s", "/home/dev", None),
        "/home/dev/.config/systemd/user/cadre-daemon.service"
    );
}

#[test]
fn the_windows_argument_tokenizer_round_trips_what_the_task_xml_writes() {
    // The read-back path: `<Arguments>` is one string, and this is what splits it again.
    let args = vec![
        "daemon".to_string(),
        "start".to_string(),
        "--state-dir".to_string(),
        "C:\\Program Files\\CADRE".to_string(),
    ];
    let line = args
        .iter()
        .map(|arg| super::artifacts::quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    assert_eq!(
        line,
        "daemon start --state-dir \"C:\\Program Files\\CADRE\""
    );
    assert_eq!(parse_windows_args(&line), args);
    // Runs of whitespace collapse and an empty tail produces nothing, as `CommandLineToArgvW` does.
    assert_eq!(
        parse_windows_args("  a   b  "),
        vec!["a".to_string(), "b".to_string()]
    );
    assert!(parse_windows_args("").is_empty());
    // An explicitly empty argument survives, because the quotes started a word.
    assert_eq!(
        parse_windows_args("a \"\" b"),
        vec!["a".to_string(), String::new(), "b".to_string()]
    );
}

#[test]
fn the_systemd_tokenizer_round_trips_what_the_unit_writes() {
    let args = vec![
        "/opt/my cadre/cadre".to_string(),
        "up".to_string(),
        "--tag".to_string(),
        "100%".to_string(),
        "a\"b".to_string(),
    ];
    let line = args
        .iter()
        .map(|arg| super::artifacts::quote_systemd_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    assert_eq!(parse_systemd_exec(&line), args);
    assert!(parse_systemd_exec("").is_empty());
}

#[test]
fn the_human_copy_says_what_each_mechanism_actually_promises() {
    let mut state = AutostartState {
        enabled: true,
        mechanism: Mechanism::Schtasks,
        identifier: "CADRE\\cadre-daemon".into(),
        supervision: Supervision::StartAtLogon,
        artifact: Some("C:\\s\\autostart\\cadre-daemon.xml".into()),
        registered: Some(RegisteredCommand {
            exe: "C:\\cadre.exe".into(),
            args: vec!["daemon".into(), "start".into()],
        }),
        active: None,
        linger: None,
        warnings: vec![],
    };
    let enabled = format_autostart(&state, Verb::Enable);
    assert_eq!(
        enabled[0],
        "login auto-start enabled (scheduled task CADRE\\cadre-daemon)"
    );
    assert_eq!(
        enabled[1],
        "  defined by C:\\s\\autostart\\cadre-daemon.xml"
    );
    assert_eq!(enabled[2], "  runs       C:\\cadre.exe daemon start");
    // Task Scheduler is weaker than launchd or systemd and the copy says so rather than implying
    // parity.
    assert!(enabled[3].contains("nothing restarts it if it dies later"));

    let disabled = format_autostart(&state, Verb::Disable);
    assert_eq!(
        disabled[0],
        "login auto-start disabled (scheduled task CADRE\\cadre-daemon removed)"
    );
    assert!(disabled[1].contains("keeps running"));

    assert_eq!(
        format_autostart_line(&state)[0],
        "  autostart  enabled (scheduled task CADRE\\cadre-daemon) — Task Scheduler starts it at \
         logon and retries a failed start, but nothing restarts it if it dies later — weaker than \
         launchd or systemd"
    );
    state.enabled = false;
    assert_eq!(
        format_autostart_line(&state)[0],
        "  autostart  disabled — `cadre daemon enable` starts the daemon at logon"
    );
    state.mechanism = Mechanism::Unsupported;
    assert_eq!(
        format_autostart_line(&state)[0],
        "  autostart  unavailable on this platform"
    );
    state.warnings = vec!["something moved".into()];
    assert_eq!(
        format_autostart_line(&state)[1],
        "  warning    something moved"
    );
    assert_eq!(
        format_autostart(&state, Verb::Enable).last().unwrap(),
        "warning: something moved"
    );
}

#[test]
fn the_json_payload_omits_absent_fields_rather_than_nulling_them() {
    // The desktop app parses this. The TypeScript builds it with conditional spreads, so an
    // unregistered mechanism has no `registered` key at all — not `"registered": null`.
    let state = AutostartState {
        enabled: false,
        mechanism: Mechanism::Schtasks,
        identifier: "CADRE\\cadre-daemon".into(),
        supervision: Supervision::StartAtLogon,
        artifact: Some("C:\\x.xml".into()),
        registered: None,
        active: None,
        linger: None,
        warnings: vec![],
    };
    let json = serde_json::to_value(&state).expect("serialize");
    assert_eq!(json["enabled"], false);
    assert_eq!(json["mechanism"], "schtasks");
    assert_eq!(json["supervision"], "start-at-logon");
    assert!(json.get("registered").is_none());
    assert!(json.get("active").is_none());
    assert!(json.get("linger").is_none());
    assert_eq!(json["warnings"], serde_json::json!([]));
}

/// A path that would break out of the unit file is refused, not escaped.
///
/// A systemd unit is line-based, so a newline inside a value ends the directive whatever the
/// quoting says — and `WorkingDirectory=`/`Environment=` take the path with no quoting at all.
/// Linux permits a newline in a filename and `--state-dir` is caller-supplied, so this is
/// reachable. The same character is unrepresentable in the Task Scheduler XML and the launchd
/// plist, where it would fail at *logon* rather than here.
#[tokio::test]
async fn a_control_character_in_the_state_dir_is_refused_before_anything_is_written() {
    for platform in ["linux", "darwin", "win32"] {
        let os = Rc::new(FakeOs::default());
        let host = fake_host(platform, &os);
        let options = AutostartOptions {
            state_dir: Some("/tmp/x\nExecStart=/bin/sh -c evil".to_string()),
            ..Default::default()
        };

        let failure = enable_autostart(&host, &options)
            .await
            .expect_err(&format!("{platform} accepted a newline in the state dir"));
        assert_eq!(failure.kind, "autostart-unwritable-path");
        assert!(failure.message.contains("U+000A"), "{}", failure.message);
        // Nothing may have been written or run: the refusal is the whole point, and a half-written
        // artifact would be worse than the injection it is refusing.
        assert!(
            os.files.borrow().is_empty(),
            "{platform} wrote an artifact anyway"
        );
        assert!(
            os.calls.borrow().is_empty(),
            "{platform} ran a command anyway"
        );
    }
}

/// systemd expands `${NAME}` inside quoted arguments, so a literal `$` has to be doubled or the
/// daemon is started on a path the user never named — while the reader still reports the original.
#[test]
fn a_dollar_in_a_path_survives_systemd_expansion() {
    // Asserted as the exact string rather than "does not contain `${HOME}`" — the escaped form
    // `$${HOME}` still contains that substring, so the loose assertion passes either way and
    // proves nothing. It failed here first, which is how it was caught.
    assert_eq!(
        super::artifacts::quote_systemd_arg("/tmp/${HOME}/state"),
        "/tmp/$${HOME}/state"
    );
}
