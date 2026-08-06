import { describe, expect, it } from "vitest";
import {
  autostartIdentifier,
  autostartMechanism,
  launchAgentPlist,
  supervisionFor,
  systemdUnit,
  windowsTaskXml,
  type AutostartArtifactSpec,
} from "./autostart-artifacts.js";

/**
 * The three registration artefacts are pure functions over one spec, so their **exact** content is
 * reviewable here rather than by inspecting a machine. Every field that is load-bearing has a test
 * of its own below the exact-content assertions, so a future edit that drops one fails loudly
 * instead of quietly producing a task that dies after 72 hours or an agent nothing restarts.
 */
const windowsSpec: AutostartArtifactSpec = {
  identifier: "CADRE\\cadre-daemon",
  command: {
    // The starter, not `up`: Task Scheduler shows an interactive task's console window, so the
    // long-lived process must be the detached daemon the starter leaves behind.
    exe: "C:\\nvm4w\\nodejs\\node.exe",
    args: [
      "C:\\Program Files\\CADRE\\engine\\cadre.js", "daemon", "start",
      "--port", "7878", "--state-dir", "C:\\Users\\dev\\.cadre", "--wait", "3000",
    ],
    env: {},
  },
  workingDir: "C:\\Users\\dev\\.cadre",
  logDir: "C:\\Users\\dev\\.cadre\\logs",
  windowsUser: "HOST\\dev",
};

const unixSpec: AutostartArtifactSpec = {
  identifier: "dev.cadre.daemon",
  command: {
    exe: "/usr/local/bin/node",
    args: ["/opt/cadre/engine/cadre.js", "up", "--port", "7878", "--state-dir", "/home/dev/.cadre"],
    env: { CADRE_CONFIG_DIR: "/home/dev/.cadre", CADRE_STARTED_BY: "login" },
  },
  workingDir: "/home/dev/.cadre",
  logDir: "/home/dev/.cadre/logs",
  windowsUser: "",
};

describe("windowsTaskXml", () => {
  it("is the exact per-user logon task", () => {
    expect(windowsTaskXml(windowsSpec)).toBe(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>CADRE</Author>
    <Description>Starts the CADRE daemon at logon. Managed by \`cadre daemon enable\` / \`cadre daemon disable\`.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>HOST\\dev</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>HOST\\dev</UserId>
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
      <Command>C:\\nvm4w\\nodejs\\node.exe</Command>
      <Arguments>"C:\\Program Files\\CADRE\\engine\\cadre.js" daemon start --port 7878 --state-dir C:\\Users\\dev\\.cadre --wait 3000</Arguments>
      <WorkingDirectory>C:\\Users\\dev\\.cadre</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`);
  });

  it("lifts the 72-hour default execution limit, or the daemon would be killed after three days", () => {
    expect(windowsTaskXml(windowsSpec)).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
  });

  it("asks for no elevation and no stored password", () => {
    const xml = windowsTaskXml(windowsSpec);
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).not.toContain("Password");
    expect(xml).not.toContain("HighestAvailable");
  });

  it("refuses a second instance, because the state-dir lock would refuse it anyway", () => {
    expect(windowsTaskXml(windowsSpec)).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
  });

  it("retries a failed start, which is all Task Scheduler can usefully supervise here", () => {
    // The starter exits as soon as the daemon answers, so RestartOnFailure covers a start that
    // *dies* and nothing else. `supervisionFor` reports that honestly as "start-at-logon".
    expect(windowsTaskXml(windowsSpec)).toMatch(
      /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>3<\/Count>\s*<\/RestartOnFailure>/,
    );
    expect(supervisionFor("schtasks")).toBe("start-at-logon");
    expect(supervisionFor("launchd")).toBe("keepalive");
    expect(supervisionFor("systemd")).toBe("restart-on-failure");
    expect(supervisionFor("unsupported")).toBe("none");
  });

  it("escapes XML metacharacters in every interpolated field", () => {
    const xml = windowsTaskXml({
      ...windowsSpec,
      command: { ...windowsSpec.command, exe: "C:\\a&b\\node.exe", args: ["C:\\<x>\\cadre.js", "up"] },
      windowsUser: "HO<ST>\\d&v",
    });
    expect(xml).toContain("<Command>C:\\a&amp;b\\node.exe</Command>");
    expect(xml).toContain("<Arguments>C:\\&lt;x&gt;\\cadre.js up</Arguments>");
    expect(xml).toContain("<UserId>HO&lt;ST&gt;\\d&amp;v</UserId>");
  });

  it("quotes only the arguments that need it", () => {
    const xml = windowsTaskXml({
      ...windowsSpec,
      command: { ...windowsSpec.command, args: ["C:\\no-spaces\\cadre.js", "up", "--port", "7878"] },
    });
    expect(xml).toContain("<Arguments>C:\\no-spaces\\cadre.js up --port 7878</Arguments>");
  });
});

describe("launchAgentPlist", () => {
  it("is the exact KeepAlive LaunchAgent", () => {
    expect(launchAgentPlist(unixSpec)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.cadre.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/opt/cadre/engine/cadre.js</string>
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
`);
  });

  it("restarts a crash but honours a deliberate `cadre daemon stop`", () => {
    // KeepAlive { SuccessfulExit: false } == "restart unless it exited 0". `daemon.shutdown` exits 0
    // (§7.5), so a stop stays stopped instead of fighting launchd.
    const plist = launchAgentPlist(unixSpec);
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  });

  it("escapes XML metacharacters in arguments and environment", () => {
    const plist = launchAgentPlist({
      ...unixSpec,
      command: { exe: "/a&b/node", args: ["/x<y>/cadre.js"], env: { "A&B": "<v>" } },
    });
    expect(plist).toContain("<string>/a&amp;b/node</string>");
    expect(plist).toContain("<string>/x&lt;y&gt;/cadre.js</string>");
    expect(plist).toContain("<key>A&amp;B</key>");
    expect(plist).toContain("<string>&lt;v&gt;</string>");
  });
});

describe("systemdUnit", () => {
  it("is the exact user unit", () => {
    expect(systemdUnit({ ...unixSpec, identifier: "cadre-daemon" })).toBe(`[Unit]
Description=CADRE daemon (cadred)
Documentation=man:cadre(1)
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
ExecStart=/usr/local/bin/node /opt/cadre/engine/cadre.js up --port 7878 --state-dir /home/dev/.cadre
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
`);
  });

  it("supervises failures only, so a deliberate stop stays stopped", () => {
    expect(systemdUnit(unixSpec)).toContain("Restart=on-failure");
    expect(systemdUnit(unixSpec)).not.toContain("Restart=always");
  });

  it("quotes ExecStart arguments that contain whitespace, and escapes systemd specifiers", () => {
    const unit = systemdUnit({
      ...unixSpec,
      command: { exe: "/opt/my node/node", args: ["/opt/cadre 1/cadre.js", "up", "--tag", "100%"], env: {} },
    });
    expect(unit).toContain('ExecStart="/opt/my node/node" "/opt/cadre 1/cadre.js" up --tag 100%%');
  });

  it("wants default.target so `systemctl --user enable` has something to link into", () => {
    expect(systemdUnit(unixSpec)).toContain("WantedBy=default.target");
  });
});

describe("mechanism and identifier per platform", () => {
  it("maps each supported platform to its mechanism", () => {
    expect(autostartMechanism("win32")).toBe("schtasks");
    expect(autostartMechanism("darwin")).toBe("launchd");
    expect(autostartMechanism("linux")).toBe("systemd");
    expect(autostartMechanism("freebsd")).toBe("unsupported");
  });

  it("uses the platform's own naming convention", () => {
    expect(autostartIdentifier("win32")).toBe("CADRE\\cadre-daemon");
    expect(autostartIdentifier("darwin")).toBe("dev.cadre.daemon");
    expect(autostartIdentifier("linux")).toBe("cadre-daemon");
  });
});
