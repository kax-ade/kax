//! The three OS-login registration artefacts, as **pure functions over one spec** — a port of
//! `packages/cli/src/daemon-control/autostart-artifacts.ts`.
//!
//! Nothing here touches a machine, so the exact bytes each platform gets are reviewable in a unit
//! test rather than by inspecting a registered task. Its TypeScript original's tests assert the
//! *whole* artefact byte for byte; so do these, for the same reason: a future edit that drops one
//! field would otherwise quietly produce a task that dies after 72 hours or an agent nothing
//! restarts.
//!
//! # Supervision moves to the OS here, and it is not equal across platforms
//!
//! launchd `KeepAlive` and systemd `Restart=on-failure` are real supervisors: they restart a crashed
//! daemon promptly and indefinitely (systemd within its start limit), because the daemon *is* the
//! supervised process.
//!
//! Windows gets less, for a measured reason recorded by the original: Task Scheduler runs an
//! interactive task's process with a **visible console window**, and `<Hidden>true</Hidden>` does not
//! suppress it. A task whose action is `cadre up` would therefore park a console window in the user's
//! session that closing kills the daemon. So the Windows task runs the *starter*
//! (`cadre daemon start`), which detach-spawns a windowless daemon and exits. Task Scheduler then
//! retries a failed **start** (3 attempts, a minute apart) and supervises nothing afterwards, because
//! the process it watches has already exited. [`supervision_for`] reports that honestly rather than
//! implying parity.
//!
//! # No regex, no XML library
//!
//! This crate has neither dependency, and the port note
//! (`docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §"`cadre daemon enable|disable`")
//! asks for exactly that: "a real XML/plist library would accept and reject different inputs than
//! these regexes do". The escaping, quoting and tokenizing below are hand-written to match the
//! JavaScript character for character, and their tests are the original's.

use std::fmt;

/// The target platform an artefact is written *for*, which is not always the one writing it.
///
/// The TypeScript threads `NodeJS.Platform` through every function so a test can generate a macOS
/// plist on a Windows machine; that seam is what makes three platforms reviewable from one dev box,
/// and it is reproduced rather than replaced by `cfg!(windows)`.
///
/// The spellings are Rust's (`windows`/`macos`/`linux`), not Node's (`win32`/`darwin`/`linux`),
/// because they come from [`std::env::consts::OS`] and appear in user-facing copy. The only place
/// that is observable is the "not implemented for X" message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Platform {
    Windows,
    MacOs,
    Linux,
    Other(String),
}

impl Platform {
    /// The platform this process is running on.
    #[must_use]
    pub fn host() -> Self {
        Self::named(std::env::consts::OS)
    }

    #[must_use]
    pub fn named(name: &str) -> Self {
        match name {
            "windows" => Self::Windows,
            "macos" => Self::MacOs,
            "linux" => Self::Linux,
            other => Self::Other(other.to_string()),
        }
    }

    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Self::Windows => "windows",
            Self::MacOs => "macos",
            Self::Linux => "linux",
            Self::Other(name) => name,
        }
    }

    /// `std::path` follows the *host's* separator, and these artefacts are per-target-platform — so
    /// paths are built as strings with the target's separator, exactly as `joinFor` does.
    #[must_use]
    pub fn separator(&self) -> char {
        if matches!(self, Self::Windows) {
            '\\'
        } else {
            '/'
        }
    }

    #[must_use]
    pub fn join(&self, parts: &[&str]) -> String {
        parts.join(&self.separator().to_string())
    }
}

impl fmt::Display for Platform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Mechanism {
    #[serde(rename = "schtasks")]
    Schtasks,
    #[serde(rename = "launchd")]
    Launchd,
    #[serde(rename = "systemd")]
    Systemd,
    #[serde(rename = "unsupported")]
    Unsupported,
}

impl Mechanism {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Schtasks => "schtasks",
            Self::Launchd => "launchd",
            Self::Systemd => "systemd",
            Self::Unsupported => "unsupported",
        }
    }

    /// The noun the human copy uses for this mechanism (`cli.ts`'s `MECHANISM_COPY`).
    #[must_use]
    pub fn copy(self) -> &'static str {
        match self {
            Self::Schtasks => "scheduled task",
            Self::Launchd => "launch agent",
            Self::Systemd => "systemd --user unit",
            Self::Unsupported => "unsupported",
        }
    }
}

impl fmt::Display for Mechanism {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What kind of restart guarantee the registered entry carries. Reported, never inferred by callers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Supervision {
    #[serde(rename = "keepalive")]
    Keepalive,
    #[serde(rename = "restart-on-failure")]
    RestartOnFailure,
    #[serde(rename = "start-at-logon")]
    StartAtLogon,
    #[serde(rename = "none")]
    None,
}

impl Supervision {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Keepalive => "keepalive",
            Self::RestartOnFailure => "restart-on-failure",
            Self::StartAtLogon => "start-at-logon",
            Self::None => "none",
        }
    }

    /// How much the mechanism actually promises (`cli.ts`'s `SUPERVISION_COPY`). Refuses to imply
    /// parity between the three.
    #[must_use]
    pub fn copy(self) -> &'static str {
        match self {
            Self::Keepalive => "launchd KeepAlive restarts it if it crashes",
            Self::RestartOnFailure => "systemd Restart=on-failure restarts it if it crashes",
            Self::StartAtLogon => {
                "Task Scheduler starts it at logon and retries a failed start, but nothing restarts \
                 it if it dies later — weaker than launchd or systemd"
            }
            Self::None => "nothing restarts it",
        }
    }
}

/// The command a registration runs.
///
/// `env` is an ordered list rather than a map because both the plist and the unit file **render** it,
/// and a `HashMap`'s iteration order would make the artefact bytes non-deterministic — which is
/// exactly what the byte-exact tests exist to pin. JavaScript's object insertion order gave the
/// original this for free.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactCommand {
    /// Absolute. This binary's own path — see [`crate::exe`].
    pub exe: String,
    pub args: Vec<String>,
    /// The daemon's environment overrides. launchd and systemd carry these natively; Task Scheduler
    /// has **no** environment element in its schema at any version, which is why the command also
    /// takes `--state-dir` on argv and why `CADRE_STARTED_BY` is the one override Windows cannot
    /// convey.
    pub env: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactSpec {
    /// Task name, launchd `Label`, or systemd unit name without `.service`.
    pub identifier: String,
    pub command: ArtifactCommand,
    pub working_dir: String,
    /// launchd captures the child's stdio and needs somewhere to put it.
    pub log_dir: String,
    /// `DOMAIN\user` or `HOST\user`. The Windows trigger and principal must name a real account.
    pub windows_user: String,
}

#[must_use]
pub fn autostart_mechanism(platform: &Platform) -> Mechanism {
    match platform {
        Platform::Windows => Mechanism::Schtasks,
        Platform::MacOs => Mechanism::Launchd,
        Platform::Linux => Mechanism::Systemd,
        Platform::Other(_) => Mechanism::Unsupported,
    }
}

#[must_use]
pub fn supervision_for(mechanism: Mechanism) -> Supervision {
    match mechanism {
        Mechanism::Launchd => Supervision::Keepalive,
        Mechanism::Systemd => Supervision::RestartOnFailure,
        Mechanism::Schtasks => Supervision::StartAtLogon,
        Mechanism::Unsupported => Supervision::None,
    }
}

/// Each platform's own naming convention, because each mechanism's tooling assumes its own shape.
#[must_use]
pub fn autostart_identifier(platform: &Platform) -> String {
    match platform {
        Platform::Windows => "CADRE\\cadre-daemon".to_string(),
        Platform::MacOs => "dev.cadre.daemon".to_string(),
        _ => "cadre-daemon".to_string(),
    }
}

/// JavaScript's `\s`, which is **not** [`char::is_whitespace`].
///
/// `\s` is `[\f\n\r\t\v\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;
/// Rust's `is_whitespace` is the Unicode `White_Space` property, which omits `\u{feff}` and adds
/// `\u{85}`. Both tokenizers below split on this and both quoters test it, so the two definitions
/// disagreeing would change how an argument is split — cheap to get exactly right, so it is.
pub(super) fn is_js_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{c}'
            | '\u{a}'
            | '\u{d}'
            | '\u{9}'
            | '\u{b}'
            | '\u{20}'
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// Element **text**, which is all we interpolate — so `"` is left alone, as XML intends.
fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The inverse, for reading a registration back out of the mechanism that stored it.
///
/// The order matters and is the original's: `&amp;` last, so `&amp;lt;` round-trips to `&lt;`
/// rather than to `<`.
#[must_use]
pub fn unxml(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// `<Arguments>` is one string that the task host hands to `CommandLineToArgvW`, so the quoting
/// rules are Windows', not a shell's. Quote only what needs it, and double interior backslashes only
/// where they precede the closing quote — the case that actually breaks (`"C:\dir\"` would escape
/// it).
#[must_use]
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|ch| is_js_space(ch) || ch == '"') {
        return arg.to_string();
    }
    // `.replace(/(\\*)"/g, '$1$1\\"')` then `.replace(/(\\+)$/, "$1$1")`, as one scan: a run of
    // backslashes is doubled when a quote or the end of the string follows it, and left alone
    // otherwise.
    let mut escaped = String::with_capacity(arg.len() + 2);
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..backslashes * 2 {
                    escaped.push('\\');
                }
                escaped.push_str("\\\"");
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    escaped.push('\\');
                }
                backslashes = 0;
                escaped.push(ch);
            }
        }
    }
    for _ in 0..backslashes * 2 {
        escaped.push('\\');
    }
    format!("\"{escaped}\"")
}

#[must_use]
pub fn windows_task_xml(spec: &ArtifactSpec) -> String {
    let user = xml(&spec.windows_user);
    let args = spec
        .command
        .args
        .iter()
        .map(|arg| quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>CADRE</Author>
    <Description>Starts the CADRE daemon at logon. Managed by `cadre daemon enable` / `cadre daemon disable`.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{command}</Command>
      <Arguments>{arguments}</Arguments>
      <WorkingDirectory>{working_dir}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"#,
        user = user,
        command = xml(&spec.command.exe),
        arguments = xml(&args),
        working_dir = xml(&spec.working_dir),
    )
}

#[must_use]
pub fn launch_agent_plist(spec: &ArtifactSpec) -> String {
    let program_arguments = std::iter::once(&spec.command.exe)
        .chain(spec.command.args.iter())
        .map(|arg| format!("    <string>{}</string>", xml(arg)))
        .collect::<Vec<_>>()
        .join("\n");
    let environment = spec
        .command
        .env
        .iter()
        .map(|(key, value)| {
            format!(
                "    <key>{}</key>\n    <string>{}</string>",
                xml(key),
                xml(value)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{program_arguments}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
{environment}
  </dict>
  <key>WorkingDirectory</key>
  <string>{working_dir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>{out_log}</string>
  <key>StandardErrorPath</key>
  <string>{err_log}</string>
</dict>
</plist>
"#,
        label = xml(&spec.identifier),
        program_arguments = program_arguments,
        environment = environment,
        working_dir = xml(&spec.working_dir),
        out_log = xml(&format!("{}/launchd.out.log", spec.log_dir)),
        err_log = xml(&format!("{}/launchd.err.log", spec.log_dir)),
    )
}

/// systemd splits `ExecStart` on whitespace and expands `%` specifiers, so both have to be handled.
/// A quoted word keeps C-style escapes, which is why the backslash doubling is here too.
#[must_use]
pub fn quote_systemd_arg(arg: &str) -> String {
    // `%` is systemd's *specifier* escape and `$` is its *variable* one, and quoting stops
    // neither: systemd expands `${HOME}` inside a quoted argument just as happily as outside it.
    // A state directory literally named `/tmp/${HOME}` would otherwise reach the daemon as some
    // other path entirely — and `parse_systemd_exec` would still report the text that was written,
    // so the CLI would show a command that is not the one running.
    let specifier_safe = arg.replace('%', "%%").replace('$', "$$");
    // The *unescaped* argument decides whether quoting is needed; the escaped one is what gets
    // quoted. Testing `specifier_safe` instead would be identical today and wrong the moment the
    // escape table grows.
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|ch| is_js_space(ch) || ch == '"' || ch == '\'' || ch == '\\')
    {
        return specifier_safe;
    }
    format!(
        "\"{}\"",
        specifier_safe.replace('\\', "\\\\").replace('"', "\\\"")
    )
}

#[must_use]
pub fn systemd_unit(spec: &ArtifactSpec) -> String {
    let exec = std::iter::once(&spec.command.exe)
        .chain(spec.command.args.iter())
        .map(|arg| quote_systemd_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    let environment = spec
        .command
        .env
        .iter()
        .map(|(key, value)| format!("Environment={key}={value}"))
        .collect::<Vec<_>>()
        .join("\n");
    // No Standard{Output,Error}= directive: the default is the journal, which rotates. Pointing them
    // at files would duplicate the daemon's own rotating log with nothing rotating them.
    format!(
        r"[Unit]
Description=CADRE daemon (cadred)
Documentation=man:cadre(1)
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
ExecStart={exec}
WorkingDirectory={working_dir}
{environment}
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillMode=mixed
SyslogIdentifier=cadred

[Install]
WantedBy=default.target
",
        exec = exec,
        working_dir = spec.working_dir,
        environment = environment,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows_spec() -> ArtifactSpec {
        ArtifactSpec {
            identifier: "CADRE\\cadre-daemon".into(),
            command: ArtifactCommand {
                // The starter, not `up`: Task Scheduler shows an interactive task's console window,
                // so the long-lived process must be the detached daemon the starter leaves behind.
                exe: "C:\\Program Files\\CADRE\\cadre.exe".into(),
                args: [
                    "daemon",
                    "start",
                    "--port",
                    "7878",
                    "--state-dir",
                    "C:\\Users\\dev\\.cadre",
                    "--wait",
                    "3000",
                ]
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
                env: vec![],
            },
            working_dir: "C:\\Users\\dev\\.cadre".into(),
            log_dir: "C:\\Users\\dev\\.cadre\\logs".into(),
            windows_user: "HOST\\dev".into(),
        }
    }

    fn unix_spec() -> ArtifactSpec {
        ArtifactSpec {
            identifier: "dev.cadre.daemon".into(),
            command: ArtifactCommand {
                exe: "/usr/local/bin/cadre".into(),
                args: ["up", "--port", "7878", "--state-dir", "/home/dev/.cadre"]
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
                env: vec![
                    ("CADRE_CONFIG_DIR".into(), "/home/dev/.cadre".into()),
                    ("CADRE_STARTED_BY".into(), "login".into()),
                ],
            },
            working_dir: "/home/dev/.cadre".into(),
            log_dir: "/home/dev/.cadre/logs".into(),
            windows_user: String::new(),
        }
    }

    #[test]
    fn the_windows_task_is_the_exact_per_user_logon_task() {
        assert_eq!(
            windows_task_xml(&windows_spec()),
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>CADRE</Author>
    <Description>Starts the CADRE daemon at logon. Managed by `cadre daemon enable` / `cadre daemon disable`.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>HOST\dev</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>HOST\dev</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>C:\Program Files\CADRE\cadre.exe</Command>
      <Arguments>daemon start --port 7878 --state-dir C:\Users\dev\.cadre --wait 3000</Arguments>
      <WorkingDirectory>C:\Users\dev\.cadre</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"#
        );
    }

    #[test]
    fn the_task_lifts_the_72_hour_default_execution_limit() {
        // Without this the daemon would be killed after three days.
        assert!(windows_task_xml(&windows_spec())
            .contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
    }

    #[test]
    fn the_task_asks_for_no_elevation_and_no_stored_password() {
        let task = windows_task_xml(&windows_spec());
        assert!(task.contains("<RunLevel>LeastPrivilege</RunLevel>"));
        assert!(task.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(!task.contains("Password"));
        assert!(!task.contains("HighestAvailable"));
    }

    #[test]
    fn the_task_refuses_a_second_instance_because_the_state_dir_lock_would_anyway() {
        assert!(windows_task_xml(&windows_spec())
            .contains("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
    }

    #[test]
    fn the_task_retries_a_failed_start_which_is_all_task_scheduler_can_usefully_supervise() {
        // The starter exits as soon as the daemon answers, so RestartOnFailure covers a start that
        // *dies* and nothing else. `supervision_for` reports that honestly as "start-at-logon".
        let task = windows_task_xml(&windows_spec());
        assert!(task.contains(
            "<RestartOnFailure>\n      <Interval>PT1M</Interval>\n      <Count>3</Count>\n    </RestartOnFailure>"
        ));
        assert_eq!(
            supervision_for(Mechanism::Schtasks),
            Supervision::StartAtLogon
        );
        assert_eq!(supervision_for(Mechanism::Launchd), Supervision::Keepalive);
        assert_eq!(
            supervision_for(Mechanism::Systemd),
            Supervision::RestartOnFailure
        );
        assert_eq!(supervision_for(Mechanism::Unsupported), Supervision::None);
    }

    #[test]
    fn the_task_escapes_xml_metacharacters_in_every_interpolated_field() {
        let mut spec = windows_spec();
        spec.command.exe = "C:\\a&b\\cadre.exe".into();
        spec.command.args = vec!["<x>".into(), "up".into()];
        spec.windows_user = "HO<ST>\\d&v".into();
        let task = windows_task_xml(&spec);
        assert!(task.contains("<Command>C:\\a&amp;b\\cadre.exe</Command>"));
        assert!(task.contains("<Arguments>&lt;x&gt; up</Arguments>"));
        assert!(task.contains("<UserId>HO&lt;ST&gt;\\d&amp;v</UserId>"));
    }

    #[test]
    fn the_task_quotes_only_the_arguments_that_need_it() {
        let mut spec = windows_spec();
        spec.command.args = ["up", "--port", "7878", "--state-dir", "C:\\no-spaces"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        assert!(windows_task_xml(&spec)
            .contains("<Arguments>up --port 7878 --state-dir C:\\no-spaces</Arguments>"));
        let mut spaced = windows_spec();
        spaced.command.args = vec!["C:\\Program Files\\x".into()];
        assert!(
            windows_task_xml(&spaced).contains(r#"<Arguments>"C:\Program Files\x"</Arguments>"#)
        );
    }

    #[test]
    fn windows_quoting_doubles_a_trailing_backslash_run_and_escapes_interior_quotes() {
        // `"C:\dir\"` would escape the closing quote and swallow the next argument.
        assert_eq!(quote_windows_arg("C:\\a b\\"), r#""C:\a b\\""#);
        assert_eq!(quote_windows_arg("a \"b\""), r#""a \"b\"""#);
        assert_eq!(quote_windows_arg("plain"), "plain");
        // The empty argument still has to appear on the command line, so it is quoted.
        assert_eq!(quote_windows_arg(""), "\"\"");
    }

    #[test]
    fn the_launch_agent_is_the_exact_keepalive_plist() {
        assert_eq!(
            launch_agent_plist(&unix_spec()),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.cadre.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/cadre</string>
    <string>up</string>
    <string>--port</string>
    <string>7878</string>
    <string>--state-dir</string>
    <string>/home/dev/.cadre</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CADRE_CONFIG_DIR</key>
    <string>/home/dev/.cadre</string>
    <key>CADRE_STARTED_BY</key>
    <string>login</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>/home/dev/.cadre</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>/home/dev/.cadre/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>/home/dev/.cadre/logs/launchd.err.log</string>
</dict>
</plist>
"#
        );
    }

    #[test]
    fn the_launch_agent_restarts_a_crash_but_honours_a_deliberate_stop() {
        // KeepAlive { SuccessfulExit: false } == "restart unless it exited 0". `daemon.shutdown`
        // exits 0, so a stop stays stopped instead of fighting launchd.
        let plist = launch_agent_plist(&unix_spec());
        assert!(plist.contains("<key>KeepAlive</key>"));
        assert!(plist.contains(
            "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>"
        ));
    }

    #[test]
    fn the_launch_agent_escapes_xml_metacharacters_in_arguments_and_environment() {
        let mut spec = unix_spec();
        spec.command.exe = "/a&b/cadre".into();
        spec.command.args = vec!["/x<y>/arg".into()];
        spec.command.env = vec![("A&B".into(), "<v>".into())];
        let plist = launch_agent_plist(&spec);
        assert!(plist.contains("<string>/a&amp;b/cadre</string>"));
        assert!(plist.contains("<string>/x&lt;y&gt;/arg</string>"));
        assert!(plist.contains("<key>A&amp;B</key>"));
        assert!(plist.contains("<string>&lt;v&gt;</string>"));
    }

    #[test]
    fn the_systemd_unit_is_the_exact_user_unit() {
        let mut spec = unix_spec();
        spec.identifier = "cadre-daemon".into();
        assert_eq!(
            systemd_unit(&spec),
            r"[Unit]
Description=CADRE daemon (cadred)
Documentation=man:cadre(1)
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
ExecStart=/usr/local/bin/cadre up --port 7878 --state-dir /home/dev/.cadre
WorkingDirectory=/home/dev/.cadre
Environment=CADRE_CONFIG_DIR=/home/dev/.cadre
Environment=CADRE_STARTED_BY=login
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillMode=mixed
SyslogIdentifier=cadred

[Install]
WantedBy=default.target
"
        );
    }

    #[test]
    fn the_systemd_unit_supervises_failures_only_so_a_deliberate_stop_stays_stopped() {
        assert!(systemd_unit(&unix_spec()).contains("Restart=on-failure"));
        assert!(!systemd_unit(&unix_spec()).contains("Restart=always"));
    }

    #[test]
    fn the_systemd_unit_quotes_whitespace_and_escapes_specifiers() {
        let mut spec = unix_spec();
        spec.command.exe = "/opt/my cadre/cadre".into();
        spec.command.args = vec![
            "/opt/cadre 1/x".into(),
            "up".into(),
            "--tag".into(),
            "100%".into(),
        ];
        spec.command.env = vec![];
        assert!(systemd_unit(&spec)
            .contains(r#"ExecStart="/opt/my cadre/cadre" "/opt/cadre 1/x" up --tag 100%%"#));
    }

    #[test]
    fn the_systemd_unit_wants_default_target_so_enable_has_something_to_link_into() {
        assert!(systemd_unit(&unix_spec()).contains("WantedBy=default.target"));
    }

    #[test]
    fn each_supported_platform_maps_to_its_mechanism_and_naming_convention() {
        assert_eq!(autostart_mechanism(&Platform::Windows), Mechanism::Schtasks);
        assert_eq!(autostart_mechanism(&Platform::MacOs), Mechanism::Launchd);
        assert_eq!(autostart_mechanism(&Platform::Linux), Mechanism::Systemd);
        assert_eq!(
            autostart_mechanism(&Platform::named("freebsd")),
            Mechanism::Unsupported
        );
        assert_eq!(
            autostart_identifier(&Platform::Windows),
            "CADRE\\cadre-daemon"
        );
        assert_eq!(autostart_identifier(&Platform::MacOs), "dev.cadre.daemon");
        assert_eq!(autostart_identifier(&Platform::Linux), "cadre-daemon");
    }

    #[test]
    fn unxml_reverses_xml_without_double_decoding() {
        assert_eq!(unxml("a &lt;b&gt; &amp; c"), "a <b> & c");
        // `&amp;lt;` is an escaped `&lt;`, not an escaped `<`. Decoding `&amp;` first would produce
        // `<` and lose a level.
        assert_eq!(unxml(&xml("&lt;")), "&lt;");
    }
}
