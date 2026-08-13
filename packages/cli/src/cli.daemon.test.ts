import { createServer, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncEventQueue } from "@cadre/adapter";
import type { AdapterAvailability, AgentAdapter } from "@cadre/adapter";
import { AdapterRegistry } from "cadred";
import type { DaemonInfoResultMsg, Vendor } from "@cadre/protocol";
import type { SessionHost } from "@cadre/transport";
import { afterEach, describe, expect, it } from "vitest";
import { main, parseCliArgs, type CliIo } from "./cli.js";
import { startDaemon, type DaemonHandle } from "./daemon.js";
import { startDaemonDetached, type StartResult } from "./daemon-control/control.js";
import { logPath } from "./daemon-control/paths.js";
import { allocatePort } from "./port-helpers.js";

/**
 * The §7.9 CLI surface: five verbs, `--json` on every one, and a machine-readable
 * `{ "error": { kind, message, hint } }` with a documented exit code on every failure.
 */
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
const prevConfigDir = process.env.CADRE_CONFIG_DIR;
const prevEngine = process.env.CADRE_ENGINE;

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };

/** An adapter that spawns nothing and answers a fixed availability — a machine, as data. */
function fakeAdapter(id: string, vendor: Vendor, availability: AdapterAvailability): AgentAdapter {
  return {
    id,
    vendor,
    capabilities: { interactiveApprovals: true },
    probe: () => availability,
    start: () => { throw new Error("not spawned in this test"); },
  };
}

const running: DaemonHandle[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
  while (cleanups.length > 0) await cleanups.pop()?.();
  if (prevConfigDir === undefined) delete process.env.CADRE_CONFIG_DIR;
  else process.env.CADRE_CONFIG_DIR = prevConfigDir;
  if (prevEngine === undefined) delete process.env.CADRE_ENGINE;
  else process.env.CADRE_ENGINE = prevEngine;
});

interface Capture {
  io: CliIo;
  out: string[];
  err: string[];
  json(): unknown;
  errJson(): { error: { kind: string; message: string; hint: string } };
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      input: new AsyncEventQueue<string>(),
      userId: "u",
      name: "cli",
      waitForShutdown: () => Promise.resolve(),
    },
    json: () => JSON.parse(out.join("\n")),
    errJson: () => JSON.parse(err.join("\n")) as { error: { kind: string; message: string; hint: string } },
  };
}

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-cli-"));
  process.env.CADRE_CONFIG_DIR = dir;
  return dir;
}


async function startDeafListener(): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return address.port;
}

async function startReal(stateDir: string, over: Parameters<typeof startDaemon>[0] = {}): Promise<DaemonHandle> {
  const handle = await startDaemon({ port: 0, host: fakeHost, lock: true, ...over, stateDir });
  running.push(handle);
  return handle;
}

/**
 * A daemon in a *separate* process, via the fake-daemon fixture. Stop tests must never target the
 * in-process daemon: the CLI is unrestricted and would force-kill the test runner's own pid.
 */
async function startFixtureDaemon(options: {
  stateDir: string;
  port: number;
  startedBy: "app" | "cli" | "foreground";
}): Promise<StartResult> {
  process.env.CADRE_ENGINE = join(FIXTURES, "slow-start.mjs");
  process.env.CADRE_NODE = process.execPath;
  const started = await startDaemonDetached({
    stateDir: options.stateDir,
    port: options.port,
    startedBy: options.startedBy,
    waitMs: 20_000,
    pollIntervalMs: 100,
  });
  trackPid(started.pid);
  return started;
}

/** Every detached child gets a teardown kill: a test that returns early must not leak a process. */
function trackPid(pid: number | undefined): void {
  if (pid === undefined) return;
  cleanups.push(async () => {
    try {
      process.kill(pid);
    } catch {
      // Already stopped by the test, which is the normal case.
    }
  });
}

describe("parseCliArgs — cadre daemon", () => {
  it("parses the five verbs with their defaults", () => {
    expect(parseCliArgs(["daemon", "status"])).toEqual({ cmd: "daemon", verb: "status", json: false, force: false, follow: false });
    expect(parseCliArgs(["daemon", "start"])).toMatchObject({ cmd: "daemon", verb: "start" });
    expect(parseCliArgs(["daemon", "stop"])).toMatchObject({ verb: "stop" });
    expect(parseCliArgs(["daemon", "restart"])).toMatchObject({ verb: "restart" });
    expect(parseCliArgs(["daemon", "logs"])).toMatchObject({ verb: "logs" });
  });

  it("parses the flags each verb owns", () => {
    expect(parseCliArgs(["daemon", "start", "--port", "7999", "--wait", "3000", "--no-mirror", "--json"]))
      .toMatchObject({ verb: "start", port: 7999, wait: 3_000, mirror: false, json: true });
    expect(parseCliArgs(["daemon", "stop", "--timeout", "500", "--force"]))
      .toMatchObject({ verb: "stop", timeout: 500, force: true });
    expect(parseCliArgs(["daemon", "logs", "--lines", "5", "--follow"]))
      .toMatchObject({ verb: "logs", lines: 5, follow: true });
  });

  it("rejects an unknown verb and a missing one with usage", () => {
    expect(parseCliArgs(["daemon"]).cmd).toBe("error");
    expect(parseCliArgs(["daemon", "frobnicate"]).cmd).toBe("error");
    expect(parseCliArgs(["daemon", "status", "--nope"]).cmd).toBe("error");
  });

  it("exits 2 on usage, as §7.9 requires", async () => {
    const io = capture();
    await expect(main(["daemon", "frobnicate"], io.io)).resolves.toBe(2);
    expect(io.err.join("\n")).toContain("cadre daemon");
  });
});

describe("cadre daemon status", () => {
  it("reports a stopped daemon as JSON and exits 0", async () => {
    tempStateDir();
    const port = await allocatePort();
    const io = capture();

    await expect(main(["daemon", "status", "--port", String(port), "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toMatchObject({ state: "stopped", url: `ws://127.0.0.1:${port}`, canStart: true });
  });

  it("reports a stopped daemon in human copy that says what to do next", async () => {
    tempStateDir();
    const io = capture();
    await expect(main(["daemon", "status", "--port", String(await allocatePort())], io.io)).resolves.toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("stopped");
    expect(text).toContain("cadre daemon start");
  });

  it("reports a running daemon's pid, port, origin and log file from daemon.info", async () => {
    const stateDir = tempStateDir();
    const handle = await startReal(stateDir);
    const io = capture();

    await expect(main(["daemon", "status", "--port", String(handle.port), "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toMatchObject({
      state: "running",
      canStop: false,
      info: { pid: process.pid, port: handle.port, startedBy: "foreground", logFile: logPath(stateDir) },
    });

    const human = capture();
    await main(["daemon", "status", "--port", String(handle.port)], human.io);
    const text = human.out.join("\n");
    expect(text).toContain(`pid ${process.pid}`);
    expect(text).toContain(`port ${handle.port}`);
    expect(text).toContain("started from a terminal");
    expect(text).toContain(logPath(stateDir));
  });

  /**
   * The line a teammate reads when a spawn fails. It used to print the *registered adapters* —
   * `vendors claude, codex` on a machine with neither CLI installed — which tells the reader the
   * vendor is fine and sends them looking elsewhere.
   */
  it("reports a vendor this machine cannot launch as missing, with the reason", async () => {
    const stateDir = tempStateDir();
    const registry = new AdapterRegistry();
    registry.register(fakeAdapter("claude", "claude", { available: true }));
    registry.register(fakeAdapter("codex-app-server", "codex", {
      available: false,
      reason: "Codex CLI was not found on PATH (looked for codex). Install Codex, or set CADRE_CODEX_PATH.",
    }));
    const handle = await startDaemon({ port: 0, lock: true, stateDir, adapterRegistry: registry });
    running.push(handle);

    const io = capture();
    await expect(main(["daemon", "status", "--port", String(handle.port), "--json"], io.io)).resolves.toBe(0);
    const status = io.json() as { info: DaemonInfoResultMsg };
    expect(status.info.capabilities).toEqual(["claude"]);
    expect(status.info.unavailable).toEqual([{
      vendor: "codex",
      reason: "Codex CLI was not found on PATH (looked for codex). Install Codex, or set CADRE_CODEX_PATH.",
    }]);
    // …and the mode advertisement agrees: nothing is offered for a vendor that cannot run.
    expect(status.info.adapters).toEqual([{ vendor: "claude", mode: "sdk" }]);

    const human = capture();
    await main(["daemon", "status", "--port", String(handle.port)], human.io);
    const text = human.out.join("\n");
    expect(text).toContain("vendors    claude");
    expect(text).toContain("missing    codex");
    expect(text).toContain("CADRE_CODEX_PATH");
  });

  it("exits 4 with the port-in-use error shape when the port is held by something else", async () => {
    tempStateDir();
    const port = await startDeafListener();
    const io = capture();

    await expect(main(["daemon", "status", "--port", String(port), "--json"], io.io)).resolves.toBe(4);
    expect(io.errJson().error).toMatchObject({ kind: "port-in-use" });
    expect(io.errJson().error.message).toContain(String(port));
  }, 20_000);
});

describe("cadre daemon start", () => {
  it("exits 3 with already-running when a daemon answers", async () => {
    const stateDir = tempStateDir();
    const handle = await startReal(stateDir);
    const io = capture();

    await expect(main(["daemon", "start", "--port", String(handle.port), "--json"], io.io)).resolves.toBe(3);
    expect(io.errJson().error).toMatchObject({ kind: "already-running" });
    expect(io.errJson().error.message).toContain(`pid ${process.pid}`);
  });

  // Driven through `CADRE_NODE` rather than by emptying `PATH`, because emptying `PATH` does not
  // actually leave the search with nothing to find: `wellKnownNodePaths()` still offers
  // `/usr/bin/node` and `/usr/local/bin/node` on Linux, and CI has one there. The old shape only
  // reached `node-missing` on a machine whose Node lives somewhere the well-known list does not
  // name - true of a Windows nvm4w install, false of every Linux runner - so it asserted the
  // developer's install layout, not the code, and timed out the first time CI ran it on ubuntu.
  //
  // `CADRE_NODE` is the one candidate whose failure is fatal instead of skipped (engine.ts §4.2),
  // so pointing it at something that cannot answer `--version` reaches the same failure on every
  // platform. The *search*-exhausted route to the same error is covered portably by
  // `control.test.ts > surfaces the runtime failure before spawning anything`, which owns the
  // `wellKnown: []` seam this end-to-end surface has no way to reach.
  it("exits 5 with node-missing when the configured runtime is not a usable node", async () => {
    const stateDir = tempStateDir();
    process.env.CADRE_ENGINE = join(FIXTURES, "deaf.mjs");
    const io = capture();
    const prevNode = process.env.CADRE_NODE;
    process.env.CADRE_NODE = join(stateDir, "not-a-node-executable");
    try {
      await expect(main(["daemon", "start", "--port", String(await allocatePort()), "--json"], io.io)).resolves.toBe(5);
    } finally {
      if (prevNode === undefined) delete process.env.CADRE_NODE;
      else process.env.CADRE_NODE = prevNode;
    }
    expect(io.errJson().error.kind).toBe("node-missing");
    expect(io.errJson().error.message).toContain("CADRE_NODE");
  });

  it("starts a detached daemon and prints daemon.info as JSON", async () => {
    tempStateDir();
    process.env.CADRE_ENGINE = join(FIXTURES, "slow-start.mjs");
    process.env.CADRE_NODE = process.execPath;
    const port = await allocatePort();
    const io = capture();

    await expect(main(["daemon", "start", "--port", String(port), "--wait", "15000", "--json"], io.io)).resolves.toBe(0);
    const result = io.json() as { state: string; info: { port: number; startedBy: string } };
    expect(result).toMatchObject({ state: "running", info: { port, startedBy: "cli" } });

    const stopped = capture();
    await expect(main(["daemon", "stop", "--port", String(port), "--json"], stopped.io)).resolves.toBe(0);
    expect(stopped.json()).toMatchObject({ stopped: true, method: "shutdown" });
  }, 40_000);

  it("reports crash-on-start with the log tail when the engine dies (§8.4)", async () => {
    tempStateDir();
    process.env.CADRE_ENGINE = join(FIXTURES, "exit-bare.mjs");
    process.env.CADRE_NODE = process.execPath;
    const io = capture();

    await expect(main(["daemon", "start", "--port", String(await allocatePort()), "--json"], io.io)).resolves.toBe(1);
    const failure = JSON.parse(io.err.join("\n")) as { error: { kind: string; logTail?: string[] } };
    expect(failure.error.kind).toBe("crash-on-start");
    expect(failure.error.logTail?.join("\n")).toContain("dying without a report");
  }, 30_000);

  it("prints the log tail as human copy too, not a stack trace", async () => {
    tempStateDir();
    process.env.CADRE_ENGINE = join(FIXTURES, "exit-bare.mjs");
    process.env.CADRE_NODE = process.execPath;
    const io = capture();

    await expect(main(["daemon", "start", "--port", String(await allocatePort())], io.io)).resolves.toBe(1);
    const text = io.err.join("\n");
    expect(text).toContain("error: the engine started and then exited (code 7)");
    expect(text).toContain("hint:");
    expect(text).toContain("dying without a report");
    expect(text).not.toContain("at Object.");
  }, 30_000);
});

describe("cadre daemon stop", () => {
  /**
   * §7.5: the **CLI is unrestricted** — a user in a terminal issuing an explicit order may stop a
   * daemon they did not start, including a `foreground` one. The adopt-never-kill gate binds the
   * *app*, and is enforced in the control library (`canStopDaemon`, exercised in control.test.ts).
   */
  it("stops a foreground daemon it did not start, because a terminal order is unrestricted", async () => {
    const stateDir = tempStateDir();
    const port = await allocatePort();
    const started = await startFixtureDaemon({ stateDir, port, startedBy: "foreground" });
    expect(started.status.state).toBe("running");
    const io = capture();

    await expect(main(["daemon", "stop", "--port", String(port), "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toMatchObject({ stopped: true, method: "shutdown" });
  }, 40_000);

  it("skips the graceful path with --force", async () => {
    const stateDir = tempStateDir();
    const port = await allocatePort();
    await startFixtureDaemon({ stateDir, port, startedBy: "cli" });
    const io = capture();

    await expect(main(["daemon", "stop", "--port", String(port), "--force", "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toMatchObject({ stopped: true, method: "force" });
  }, 40_000);

  it("is a no-op with exit 0 when nothing is running", async () => {
    tempStateDir();
    const io = capture();
    await expect(main(["daemon", "stop", "--port", String(await allocatePort()), "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toMatchObject({ stopped: false, reason: "not-running" });
  });

  it("refuses to touch a port held by something that is not a cadred", async () => {
    tempStateDir();
    const port = await startDeafListener();
    const io = capture();

    await expect(main(["daemon", "stop", "--port", String(port), "--json"], io.io)).resolves.toBe(4);
    expect(io.errJson().error.kind).toBe("port-in-use");
  }, 20_000);
});

describe("cadre daemon logs", () => {
  it("prints the last --lines lines", async () => {
    const stateDir = tempStateDir();
    mkdirSync(dirname(logPath(stateDir)), { recursive: true });
    writeFileSync(logPath(stateDir), `${["a", "b", "c"].join("\n")}\n`);
    const io = capture();

    await expect(main(["daemon", "logs", "--lines", "2"], io.io)).resolves.toBe(0);
    expect(io.out).toEqual(["b", "c"]);
  });

  it("reports an absent log as an empty tail, with the path, rather than failing", async () => {
    const stateDir = tempStateDir();
    const io = capture();

    await expect(main(["daemon", "logs", "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toEqual({ file: logPath(stateDir), lines: [] });
  });
});

describe("cadre daemon restart", () => {
  it("replaces the running daemon with a fresh boot", async () => {
    const stateDir = tempStateDir();
    const port = await allocatePort();
    const started = await startFixtureDaemon({ stateDir, port, startedBy: "cli" });
    const before = started.status.state === "running" ? started.status.info.nonce : "";
    const io = capture();

    await expect(main(["daemon", "restart", "--port", String(port), "--json"], io.io)).resolves.toBe(0);
    const result = io.json() as { state: string; info: { nonce: string; pid: number } };
    expect(result.state).toBe("running");
    expect(result.info.nonce).not.toBe(before);
    trackPid(result.info.pid);

    await main(["daemon", "stop", "--port", String(port)], capture().io);
  }, 60_000);

  it("starts a daemon when none is running, rather than failing on the stop half", async () => {
    tempStateDir();
    process.env.CADRE_ENGINE = join(FIXTURES, "slow-start.mjs");
    process.env.CADRE_NODE = process.execPath;
    const port = await allocatePort();
    const io = capture();

    await expect(main(["daemon", "restart", "--port", String(port), "--wait", "15000", "--json"], io.io)).resolves.toBe(0);
    const result = io.json() as { state: string; info: { pid: number } };
    expect(result.state).toBe("running");
    trackPid(result.info.pid);

    await main(["daemon", "stop", "--port", String(port)], capture().io);
  }, 60_000);
});

/**
 * §11's two verbs. These deliberately do **not** register anything: `enable` is the one path that
 * mutates the machine, and a test that installs a Scheduled Task on the developer's account is a
 * test nobody can run twice. The registration itself is covered against a fake host in
 * `daemon-control/autostart.test.ts`, plus one hand-run end-to-end check under a throwaway task
 * name (see the change's report). What is checked here is the surface: parsing, the shape `--json`
 * emits, and that `status` reports auto-start read-only.
 */
describe("cadre daemon enable/disable", () => {
  it("parses the two verbs and their flags", () => {
    expect(parseCliArgs(["daemon", "enable"])).toMatchObject({ cmd: "daemon", verb: "enable" });
    expect(parseCliArgs(["daemon", "enable", "--port", "7999", "--no-mirror", "--json"]))
      .toMatchObject({ verb: "enable", port: 7999, mirror: false, json: true });
    expect(parseCliArgs(["daemon", "disable", "--json"])).toMatchObject({ verb: "disable", json: true });
  });

  it("reports login auto-start in `status --json`, read from the OS", async () => {
    tempStateDir();
    const port = await allocatePort();
    const io = capture();

    await expect(main(["daemon", "status", "--port", String(port), "--json"], io.io)).resolves.toBe(0);
    const status = io.json() as { autostart: { enabled: boolean; mechanism: string; identifier: string; supervision: string } };
    expect(typeof status.autostart.enabled).toBe("boolean");
    expect(status.autostart.mechanism).toBe(
      process.platform === "win32" ? "schtasks" : process.platform === "darwin" ? "launchd" : process.platform === "linux" ? "systemd" : "unsupported",
    );
    expect(status.autostart.identifier.length).toBeGreaterThan(0);
  }, 30_000);

  it("says so in the human copy, and names the remedy when it is off", async () => {
    tempStateDir();
    const io = capture();
    await expect(main(["daemon", "status", "--port", String(await allocatePort())], io.io)).resolves.toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("autostart");
    // A machine with auto-start already on would say "enabled" instead; both are accurate answers.
    expect(text).toMatch(/autostart\s+(disabled|enabled|unavailable)/);
  }, 30_000);

  it("mentions both verbs and the absence of admin rights in usage", async () => {
    const io = capture();
    await main(["daemon", "frobnicate"], io.io);
    const usage = io.err.join("\n");
    expect(usage).toContain("cadre daemon enable");
    expect(usage).toContain("cadre daemon disable");
    expect(usage).toContain("No administrator rights are needed");
  });
});

describe("--state-dir", () => {
  it("is the argv spelling of CADRE_CONFIG_DIR, so a login entry can pin the state dir", () => {
    expect(parseCliArgs(["up", "--state-dir", "/srv/cadre", "--port", "7900"]))
      .toEqual({ cmd: "up", port: 7900, mirror: true, stateDir: "/srv/cadre" });
    expect(parseCliArgs(["up"])).toEqual({ cmd: "up", port: 7878, mirror: true });
  });

  it("is accepted by the daemon verbs too, because the Windows login task runs `daemon start`", () => {
    expect(parseCliArgs(["daemon", "start", "--state-dir", "/srv/cadre", "--wait", "3000"]))
      .toMatchObject({ cmd: "daemon", verb: "start", stateDir: "/srv/cadre", wait: 3_000 });
  });

  it("actually redirects the state dir a daemon verb reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-statedir-"));
    // Point CADRE_CONFIG_DIR somewhere else entirely, so only --state-dir can produce this answer.
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-elsewhere-"));
    const io = capture();

    await expect(main(["daemon", "logs", "--state-dir", dir, "--json"], io.io)).resolves.toBe(0);
    expect(io.json()).toEqual({ file: logPath(dir), lines: [] });
  });
});
