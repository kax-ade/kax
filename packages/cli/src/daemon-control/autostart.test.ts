import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LOGIN_STARTED_BY,
  autostartArtifactPath,
  autostartState,
  disableAutostart,
  enableAutostart,
  type AutostartExecResult,
  type AutostartHost,
} from "./autostart.js";
import { launchAgentPlist, systemdUnit, windowsTaskXml } from "./autostart-artifacts.js";
import { DaemonControlError } from "./errors.js";

/**
 * The shell-outs are behind {@link AutostartHost}, so these tests exercise the real orchestration —
 * argv, artefact content, idempotency, state read-back — while registering nothing on the machine
 * running them. One real end-to-end `schtasks` registration is done by hand (see the report), under
 * a distinct task name, and removed again; it is deliberately not a test, because a test that
 * mutates the developer's Task Scheduler is a test nobody can run twice.
 */
interface FakeOs {
  files: Map<string, string>;
  /** Windows: task name -> registered XML. */
  tasks: Map<string, string>;
  /** launchd: labels currently bootstrapped into the GUI domain. */
  loaded: Set<string>;
  /** systemd: units with a `default.target.wants` symlink. */
  enabled: Set<string>;
  linger: Set<string>;
  calls: string[];
  /** Per-argv0 failure injection: `{ schtasks: { code: 1, stderr: "Access is denied." } }`. */
  fail: Record<string, AutostartExecResult>;
}

function fakeOs(): FakeOs {
  return {
    files: new Map(),
    tasks: new Map(),
    loaded: new Set(),
    enabled: new Set(),
    linger: new Set(),
    calls: [],
    fail: {},
  };
}

/**
 * `resolveEngineCommand` really runs, so the engine entry has to be a real file (it refuses a
 * `CADRE_ENGINE` that does not exist) and the state dir has to be somewhere `runtime.json` may be
 * written. Node itself stays fictional: `validate` is injected, so nothing is ever spawned.
 */
const TMP = mkdtempSync(join(tmpdir(), "cadre-autostart-"));
const STATE_DIR = join(TMP, "state");
const ENGINE = join(TMP, "cadre.js");
writeFileSync(ENGINE, "// engine stand-in\n");
const NODE = process.platform === "win32" ? "C:\\nodes\\node.exe" : "/nodes/bin/node";

function ok(stdout = ""): AutostartExecResult {
  return { code: 0, stdout, stderr: "" };
}

function fakeHost(platform: NodeJS.Platform, os: FakeOs): AutostartHost {
  const missing: AutostartExecResult = { code: 1, stdout: "", stderr: "not found" };
  return {
    platform,
    home: platform === "win32" ? "C:\\Users\\dev" : "/home/dev",
    user: "dev",
    windowsUser: "HOST\\dev",
    uid: 501,
    readFile: (path) => os.files.get(path) ?? null,
    writeFile: (path, content) => {
      os.files.set(path, content);
    },
    removeFile: (path) => {
      os.files.delete(path);
    },
    // The runtime and the engine exist on this virtual machine unless a test says otherwise.
    fileExists: (path) => path === NODE || path === ENGINE || os.files.has(path),
    ensureDir: () => {},
    async exec(exe, args) {
      os.calls.push([exe, ...args].join(" "));
      const injected = os.fail[exe];
      if (injected !== undefined) return injected;
      if (exe === "schtasks") {
        const name = args[args.indexOf("/TN") + 1] ?? "";
        if (args[0] === "/Create") {
          const xmlPath = args[args.indexOf("/XML") + 1] ?? "";
          const content = os.files.get(xmlPath);
          if (content === undefined) return { code: 1, stdout: "", stderr: "XML file not found" };
          os.tasks.set(name, content);
          return ok("SUCCESS");
        }
        if (args[0] === "/Query") {
          const xml = os.tasks.get(name);
          return xml === undefined ? { code: 1, stdout: "", stderr: "The system cannot find the file specified." } : ok(xml);
        }
        if (args[0] === "/Delete") {
          return os.tasks.delete(name) ? ok("SUCCESS") : { code: 1, stdout: "", stderr: "The system cannot find the file specified." };
        }
      }
      if (exe === "launchctl") {
        const label = (args[1] ?? "").split("/").pop() ?? "";
        if (args[0] === "bootstrap") {
          const plist = args[2] ?? "";
          if (!os.files.has(plist)) return { code: 1, stdout: "", stderr: "no such file" };
          os.loaded.add((os.files.get(plist)?.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/) ?? [])[1] ?? "");
          return ok();
        }
        if (args[0] === "bootout") return os.loaded.delete(label) ? ok() : missing;
        if (args[0] === "print") return os.loaded.has(label) ? ok(`${label} = {}`) : missing;
      }
      if (exe === "systemctl") {
        const unit = args[args.length - 1] ?? "";
        if (args[1] === "daemon-reload") return ok();
        if (args[1] === "enable") {
          if (!os.files.has(`/home/dev/.config/systemd/user/${unit}`)) return { code: 1, stdout: "", stderr: "No such file" };
          os.enabled.add(unit);
          return ok();
        }
        if (args[1] === "disable") return os.enabled.delete(unit) ? ok() : missing;
        if (args[1] === "is-enabled") {
          return os.enabled.has(unit) ? ok("enabled\n") : { code: 1, stdout: "disabled\n", stderr: "" };
        }
      }
      if (exe === "loginctl") {
        if (args[0] === "enable-linger") {
          os.linger.add(args[1] ?? "");
          return ok();
        }
        if (args[0] === "show-user") return ok(`Linger=${os.linger.has(args[1] ?? "") ? "yes" : "no"}\n`);
      }
      return missing;
    },
  };
}

function options(platform: NodeJS.Platform, os: FakeOs) {
  return {
    host: fakeHost(platform, os),
    stateDir: STATE_DIR,
    port: 7878,
    // Keep the engine seam honest: the command really does come from resolveEngineCommand(), with
    // only Node discovery and the engine entry stubbed so the test does not depend on this machine.
    env: { CADRE_NODE: NODE, CADRE_ENGINE: ENGINE } as NodeJS.ProcessEnv,
    validate: (path: string) => (path === NODE ? { version: "v22.11.0", major: 22 } : null),
  };
}

describe("enableAutostart on Windows", () => {
  let os: FakeOs;
  beforeEach(() => {
    os = fakeOs();
  });

  it("registers one per-user logon task carrying resolveEngineCommand()'s argv", async () => {
    const state = await enableAutostart(options("win32", os));

    expect(state).toMatchObject({
      enabled: true,
      mechanism: "schtasks",
      identifier: "CADRE\\cadre-daemon",
      supervision: "start-at-logon",
    });
    expect(os.tasks.size).toBe(1);
    const stored = os.tasks.get("CADRE\\cadre-daemon") ?? "";
    // `schtasks /Create /XML` reads Unicode; the BOM is what stops a profile path with an accent in
    // it from being misread, so it is part of the artefact rather than incidental.
    expect(stored.codePointAt(0)).toBe(0xfeff);
    const xml = stored.slice(1);
    expect(xml).toContain(`<Command>${NODE}</Command>`);
    // The *starter*, so the long-lived daemon is the windowless detached child rather than the
    // task's own console process (see AutostartMechanism's note; measured, not assumed).
    expect(xml).toContain(`<Arguments>${ENGINE} daemon start --port 7878 --state-dir ${STATE_DIR} --wait 3000</Arguments>`);
    expect(xml).toBe(windowsTaskXml({
      identifier: "CADRE\\cadre-daemon",
      command: {
        exe: NODE,
        args: [ENGINE, "daemon", "start", "--port", "7878", "--state-dir", STATE_DIR, "--wait", "3000"],
        env: {},
      },
      workingDir: STATE_DIR,
      logDir: `${STATE_DIR}\\logs`,
      windowsUser: "HOST\\dev",
    }));
    // /F is what makes /Create idempotent rather than an error on the second run.
    expect(os.calls.some((call) => call.startsWith("schtasks /Create") && call.includes("/F"))).toBe(true);
  });

  it("needs no elevation: nothing runs an elevated shell, and the task asks for LeastPrivilege", async () => {
    await enableAutostart(options("win32", os));
    for (const call of os.calls) {
      expect(call).not.toMatch(/runas|powershell|Start-Process|\/RU\s+SYSTEM/i);
    }
    expect(os.tasks.get("CADRE\\cadre-daemon")).toContain("<RunLevel>LeastPrivilege</RunLevel>");
  });

  it("is idempotent — enabling twice leaves exactly one task", async () => {
    const first = await enableAutostart(options("win32", os));
    const second = await enableAutostart(options("win32", os));
    expect(os.tasks.size).toBe(1);
    expect(second).toEqual(first);
  });

  it("reports an access-denied registration as a failure rather than silently doing nothing", async () => {
    os.fail.schtasks = { code: 1, stdout: "", stderr: "ERROR: Access is denied." };
    await expect(enableAutostart(options("win32", os))).rejects.toBeInstanceOf(DaemonControlError);
    await expect(enableAutostart(options("win32", os))).rejects.toThrow(/Access is denied/);
  });

  it("stops claiming enabled once the task is removed out of band", async () => {
    await enableAutostart(options("win32", os));
    expect((await autostartState(options("win32", os))).enabled).toBe(true);

    os.tasks.delete("CADRE\\cadre-daemon"); // someone opened Task Scheduler and pressed Delete
    const state = await autostartState(options("win32", os));
    expect(state.enabled).toBe(false);
    // The generated XML still sitting in the state dir must not be mistaken for a registration.
    expect(os.files.has(autostartArtifactPath({ platform: "win32", stateDir: STATE_DIR, home: "C:\\Users\\dev" }))).toBe(true);
  });

  it("warns when the Node the task points at has moved", async () => {
    await enableAutostart(options("win32", os));
    const state = await autostartState({
      ...options("win32", os),
      // The recorded exe is checked against the filesystem, not against a fresh resolution: a
      // version-manager shim that repoints leaves a task whose <Command> no longer exists.
      host: { ...fakeHost("win32", os), fileExists: (path) => path === ENGINE || os.files.has(path) },
    });
    expect(state.enabled).toBe(true);
    expect(state.warnings.join(" ")).toContain(NODE);
    expect(state.warnings.join(" ")).toMatch(/cadre daemon enable/);
  });

  it("reads the registered command back from the OS rather than remembering it", async () => {
    await enableAutostart(options("win32", os));
    const state = await autostartState(options("win32", os));
    expect(state.registered).toEqual({
      exe: NODE,
      args: [ENGINE, "daemon", "start", "--port", "7878", "--state-dir", STATE_DIR, "--wait", "3000"],
    });
  });
});

describe("disableAutostart", () => {
  it("removes the task and the generated artefact", async () => {
    const os = fakeOs();
    await enableAutostart(options("win32", os));
    const state = await disableAutostart(options("win32", os));
    expect(state.enabled).toBe(false);
    expect(os.tasks.size).toBe(0);
    expect(os.files.size).toBe(0);
  });

  it("succeeds quietly when nothing was ever enabled", async () => {
    const os = fakeOs();
    const state = await disableAutostart(options("win32", os));
    expect(state).toMatchObject({ enabled: false, mechanism: "schtasks" });
    expect(state.warnings).toEqual([]);
  });

  it("is idempotent across platforms", async () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const os = fakeOs();
      await enableAutostart(options(platform, os));
      await disableAutostart(options(platform, os));
      const second = await disableAutostart(options(platform, os));
      expect(second.enabled).toBe(false);
      expect(second.warnings).toEqual([]);
    }
  });
});

describe("enableAutostart on macOS", () => {
  it("writes a KeepAlive LaunchAgent under ~/Library/LaunchAgents and bootstraps it", async () => {
    const os = fakeOs();
    const state = await enableAutostart(options("darwin", os));

    const plistPath = "/home/dev/Library/LaunchAgents/dev.cadre.daemon.plist";
    expect(state).toMatchObject({
      enabled: true,
      mechanism: "launchd",
      identifier: "dev.cadre.daemon",
      supervision: "keepalive",
      artifact: plistPath,
    });
    expect(os.files.get(plistPath)).toBe(launchAgentPlist({
      identifier: "dev.cadre.daemon",
      command: {
        exe: NODE,
        args: [ENGINE, "up", "--port", "7878", "--state-dir", STATE_DIR],
        env: { CADRE_CONFIG_DIR: STATE_DIR, CADRE_STARTED_BY: LOGIN_STARTED_BY },
      },
      workingDir: STATE_DIR,
      logDir: `${STATE_DIR}/logs`,
      windowsUser: "HOST\\dev",
    }));
    expect(os.loaded.has("dev.cadre.daemon")).toBe(true);
    // bootout before bootstrap, so re-enabling replaces a loaded agent instead of erroring.
    expect(os.calls).toEqual(expect.arrayContaining([
      "launchctl bootout gui/501/dev.cadre.daemon",
      "launchctl bootstrap gui/501 /home/dev/Library/LaunchAgents/dev.cadre.daemon.plist",
    ]));
  });

  it("is idempotent and keeps exactly one agent", async () => {
    const os = fakeOs();
    await enableAutostart(options("darwin", os));
    await enableAutostart(options("darwin", os));
    expect([...os.files.keys()].filter((path) => path.endsWith(".plist"))).toHaveLength(1);
    expect(os.loaded.size).toBe(1);
  });

  it("reports disabled once the plist is deleted out of band", async () => {
    const os = fakeOs();
    await enableAutostart(options("darwin", os));
    os.files.delete("/home/dev/Library/LaunchAgents/dev.cadre.daemon.plist");
    expect((await autostartState(options("darwin", os))).enabled).toBe(false);
  });
});

describe("enableAutostart on Linux", () => {
  it("writes a user unit, enables it, and enables lingering", async () => {
    const os = fakeOs();
    const state = await enableAutostart(options("linux", os));

    const unitPath = "/home/dev/.config/systemd/user/cadre-daemon.service";
    expect(state).toMatchObject({
      enabled: true,
      mechanism: "systemd",
      identifier: "cadre-daemon",
      supervision: "restart-on-failure",
      artifact: unitPath,
      linger: true,
    });
    expect(os.files.get(unitPath)).toBe(systemdUnit({
      identifier: "cadre-daemon",
      command: {
        exe: NODE,
        args: [ENGINE, "up", "--port", "7878", "--state-dir", STATE_DIR],
        env: { CADRE_CONFIG_DIR: STATE_DIR, CADRE_STARTED_BY: LOGIN_STARTED_BY },
      },
      workingDir: STATE_DIR,
      logDir: `${STATE_DIR}/logs`,
      windowsUser: "HOST\\dev",
    }));
    expect(os.calls).toEqual(expect.arrayContaining([
      "systemctl --user daemon-reload",
      "systemctl --user enable cadre-daemon.service",
      "loginctl enable-linger dev",
    ]));
    expect(state.warnings).toEqual([]);
  });

  it("keeps the unit but warns explicitly when lingering could not be enabled", async () => {
    const os = fakeOs();
    os.fail.loginctl = { code: 1, stdout: "", stderr: "Failed to enable linger: Interactive authentication required." };
    const state = await enableAutostart(options("linux", os));

    expect(state.enabled).toBe(true);
    expect(state.linger).toBe(false);
    const warning = state.warnings.join(" ");
    // Without linger the unit dies with the last session, which defeats the point of enabling it.
    expect(warning).toContain("loginctl enable-linger dev");
    expect(warning).toMatch(/last .* session/i);
  });

  it("is idempotent", async () => {
    const os = fakeOs();
    const first = await enableAutostart(options("linux", os));
    const second = await enableAutostart(options("linux", os));
    expect(second).toEqual(first);
    expect(os.enabled.size).toBe(1);
    expect([...os.files.keys()].filter((path) => path.endsWith(".service"))).toHaveLength(1);
  });

  it("reports disabled when the unit file was removed but the symlink survived", async () => {
    const os = fakeOs();
    await enableAutostart(options("linux", os));
    os.files.delete("/home/dev/.config/systemd/user/cadre-daemon.service");
    const state = await autostartState(options("linux", os));
    expect(state.enabled).toBe(false);
  });

  it("reports disabled when the unit file survived but it is no longer enabled", async () => {
    const os = fakeOs();
    await enableAutostart(options("linux", os));
    os.enabled.clear();
    const state = await autostartState(options("linux", os));
    expect(state.enabled).toBe(false);
  });
});

describe("unsupported platforms", () => {
  it("refuse to pretend", async () => {
    const os = fakeOs();
    await expect(enableAutostart(options("freebsd", os))).rejects.toThrow(/login auto-start/i);
    const state = await autostartState(options("freebsd", os));
    expect(state).toMatchObject({ enabled: false, mechanism: "unsupported", supervision: "none" });
  });
});

describe("the login origin label", () => {
  it("is `login`, which is neither `cli` nor `foreground`", () => {
    expect(LOGIN_STARTED_BY).toBe("login");
  });

  it("is carried in the artefact environment on every mechanism that has one", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const os = fakeOs();
      await enableAutostart(options(platform, os));
      const artefact = [...os.files.values()].join("\n");
      expect(artefact).toContain(LOGIN_STARTED_BY);
    }
  });
});
