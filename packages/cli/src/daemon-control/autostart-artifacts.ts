/**
 * The three OS-login registration artefacts (bundled-daemon design §11), as **pure functions over
 * one spec**. Nothing here touches a machine, so the exact bytes each platform gets are reviewable
 * in a unit test rather than by inspecting a registered task.
 *
 * The command they embed comes from {@link resolveEngineCommand} and nowhere else (§4.3), so a
 * compiled sidecar changes that one function and every artefact follows.
 *
 * **Supervision moves to the OS here, and it is not equal across platforms.** launchd `KeepAlive`
 * and systemd `Restart=on-failure` are real supervisors: they restart a crashed daemon promptly and
 * indefinitely (systemd within its start limit), because the daemon *is* the supervised process.
 *
 * Windows gets less, for a measured reason. Task Scheduler runs an interactive task's process with a
 * **visible console window** — and `<Hidden>true</Hidden>` does not suppress it, which was tested,
 * not assumed. A task whose action is `cadre up` would therefore park a console window in the user's
 * session that closing kills the daemon. So the Windows task runs the *starter*
 * (`cadre daemon start`), which detach-spawns a windowless daemon and exits. The consequence is
 * stated rather than hidden: Task Scheduler retries a failed **start** (3 attempts, a minute apart)
 * but supervises nothing afterwards, because the process it watches has already exited. §7.8 says so
 * out loud rather than implying parity.
 */
export type AutostartMechanism = "schtasks" | "launchd" | "systemd" | "unsupported";

/** What kind of restart guarantee the registered entry carries. Reported, never inferred by callers. */
export type AutostartSupervision = "keepalive" | "restart-on-failure" | "start-at-logon" | "none";

export interface AutostartCommand {
  /** Absolute. From {@link resolveEngineCommand}'s `exe`. */
  exe: string;
  args: string[];
  /**
   * The daemon's environment overrides. launchd and systemd carry these natively; Task Scheduler has
   * **no** environment element in its schema at any version, which is why the engine also takes
   * `--state-dir` on argv and why `CADRE_STARTED_BY` is the one override Windows cannot convey.
   */
  env: Record<string, string>;
}

export interface AutostartArtifactSpec {
  /** Task name, launchd `Label`, or systemd unit name without `.service`. */
  identifier: string;
  command: AutostartCommand;
  workingDir: string;
  /** launchd captures the child's stdio and needs somewhere to put it. */
  logDir: string;
  /** `DOMAIN\user` or `HOST\user`. The Windows trigger and principal must name a real account. */
  windowsUser: string;
}

export function autostartMechanism(platform: NodeJS.Platform): AutostartMechanism {
  if (platform === "win32") return "schtasks";
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return "unsupported";
}

export function supervisionFor(mechanism: AutostartMechanism): AutostartSupervision {
  if (mechanism === "launchd") return "keepalive";
  if (mechanism === "systemd") return "restart-on-failure";
  if (mechanism === "schtasks") return "start-at-logon";
  return "none";
}

/** Each platform's own naming convention, because each mechanism's tooling assumes its own shape. */
export function autostartIdentifier(platform: NodeJS.Platform): string {
  if (platform === "win32") return "CADRE\\cadre-daemon";
  if (platform === "darwin") return "dev.cadre.daemon";
  return "cadre-daemon";
}

/** Element **text**, which is all we interpolate — so `"` is left alone, as XML intends. */
function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * `<Arguments>` is one string that the task host hands to `CommandLineToArgvW`, so the quoting rules
 * are Windows', not a shell's. Quote only what needs it, and double interior backslashes only where
 * they precede the closing quote — the case that actually breaks (`"C:\dir\"` would escape it).
 */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export function windowsTaskXml(spec: AutostartArtifactSpec): string {
  const user = xml(spec.windowsUser);
  const args = spec.command.args.map(quoteWindowsArg).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>CADRE</Author>
    <Description>Starts the CADRE daemon at logon. Managed by \`cadre daemon enable\` / \`cadre daemon disable\`.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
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
      <Command>${xml(spec.command.exe)}</Command>
      <Arguments>${xml(args)}</Arguments>
      <WorkingDirectory>${xml(spec.workingDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

export function launchAgentPlist(spec: AutostartArtifactSpec): string {
  const programArguments = [spec.command.exe, ...spec.command.args]
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join("\n");
  const environment = Object.entries(spec.command.env)
    .map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.identifier)}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(spec.workingDir)}</string>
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
  <string>${xml(`${spec.logDir}/launchd.out.log`)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(`${spec.logDir}/launchd.err.log`)}</string>
</dict>
</plist>
`;
}

/**
 * systemd splits `ExecStart` on whitespace and expands `%` specifiers, so both have to be handled.
 * A quoted word keeps C-style escapes, which is why the backslash doubling is here too.
 */
export function quoteSystemdArg(arg: string): string {
  const specifierSafe = arg.replace(/%/g, "%%");
  if (arg.length > 0 && !/[\s"'\\]/.test(arg)) return specifierSafe;
  return `"${specifierSafe.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function systemdUnit(spec: AutostartArtifactSpec): string {
  const exec = [spec.command.exe, ...spec.command.args].map(quoteSystemdArg).join(" ");
  const environment = Object.entries(spec.command.env)
    .map(([key, value]) => `Environment=${key}=${value}`)
    .join("\n");
  // No Standard{Output,Error}= directive: the default is the journal, which rotates. Pointing them
  // at files would duplicate the daemon's own rotating log (§8.1) with nothing rotating them.
  return `[Unit]
Description=CADRE daemon (cadred)
Documentation=man:cadre(1)
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
ExecStart=${exec}
WorkingDirectory=${spec.workingDir}
${environment}
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillMode=mixed
SyslogIdentifier=cadred

[Install]
WantedBy=default.target
`;
}
