import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonEventMsg, DaemonInfoResultMsg } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";
import { readLockRecord } from "../src/daemon-control/lock.js";
import { lockPath, logPath } from "../src/daemon-control/paths.js";
import { requestDaemonInfo, tcpAccepting } from "../src/daemon-control/probe.js";

/**
 * The smoke harness (bundled-daemon design §3.3 item 3, §13.2 item 2): the built engine must start,
 * identify itself, gate session commands behind the loopback token, and exit 0 on `daemon.shutdown`.
 *
 * This is the test that would have failed on the `Dynamic require of "events"` bug, which no
 * source-level test could see: `pnpm test` imported TypeScript and passed while `dist/bin.js` could
 * not start at all.
 */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS = [
  { name: "dist/bin.js", path: join(PACKAGE_DIR, "dist", "bin.js") },
  // Produced by work item B7; skipped until it exists.
  { name: "dist-engine/cadre.js", path: join(PACKAGE_DIR, "dist-engine", "cadre.js") },
];

/** The detached-survival check runs once, against the built CLI. */
const TARGET_FOR_DETACH = { name: "dist/bin.js", path: join(PACKAGE_DIR, "dist", "bin.js") };

interface Daemon {
  child: ChildProcess;
  port: number;
  stateDir: string;
  stdout: string[];
  stderr: string[];
  exited: Promise<number | null>;
}

const daemons: Daemon[] = [];

afterEach(() => {
  for (const daemon of daemons) if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
  daemons.length = 0;
});

async function startEngine(target: string): Promise<Daemon> {
  const stateDir = mkdtempSync(join(tmpdir(), "cadre-smoke-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  // --no-mirror: the harness must not walk the developer's real ~/.claude and ~/.codex histories.
  const child = spawn(process.execPath, [target, "up", "--port", "0", "--no-mirror"], {
    env: {
      ...process.env,
      CADRE_CONFIG_DIR: stateDir,
      CADRE_STARTED_BY: "cli",
      CADRE_REQUIRE_TOKEN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => stdout.push(chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => resolveExit(code));
  });

  const deadline = Date.now() + 30_000;
  for (;;) {
    const listening = /cadre daemon listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stdout.join(""));
    if (listening) {
      const daemon: Daemon = { child, port: Number(listening[1]), stateDir, stdout, stderr, exited };
      daemons.push(daemon);
      return daemon;
    }
    if (child.exitCode !== null) {
      throw new Error(`engine exited ${child.exitCode} before listening: ${stdout.join("")}${stderr.join("")}`);
    }
    if (Date.now() > deadline) throw new Error(`engine never listened: ${stdout.join("")}${stderr.join("")}`);
    await new Promise((tick) => setTimeout(tick, 50));
  }
}

interface Exchange {
  events: DaemonEventMsg[];
  send(command: Parameters<TransportClient["send"]>[0]): void;
  close(): Promise<void>;
  waitFor<T extends DaemonEventMsg["type"]>(type: T, timeoutMs?: number): Promise<Extract<DaemonEventMsg, { type: T }>>;
}

async function dial(port: number, hello?: { token?: string }): Promise<Exchange> {
  const client = new TransportClient(`ws://127.0.0.1:${port}`);
  const events: DaemonEventMsg[] = [];
  client.onEvent((event) => events.push(event));
  await client.connect();
  if (hello !== undefined) client.send({ type: "client.hello", userId: "smoke", name: "smoke", ...hello });
  return {
    events,
    send: (command) => client.send(command),
    close: () => client.close(),
    async waitFor(type, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = events.find((event) => event.type === type);
        if (hit) return hit as never;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${type}`);
        await new Promise((tick) => setTimeout(tick, 20));
      }
    },
  };
}

describe.each(TARGETS)("built engine $name", ({ path }) => {
  const present = existsSync(path);

  it.skipIf(!present)("starts, identifies itself, gates commands, and exits 0 on daemon.shutdown", async () => {
    const daemon = await startEngine(path);

    // The lock records the *bound* port, not the requested `0` (§7.4, §7.6).
    const record = readLockRecord(daemon.stateDir);
    expect(existsSync(lockPath(daemon.stateDir))).toBe(true);
    expect(record).toMatchObject({ schema: 1, pid: daemon.child.pid, port: daemon.port, startedBy: "cli" });
    expect(record?.nonce.length).toBeGreaterThan(0);
    expect(record?.token.length).toBeGreaterThan(0);

    // daemon.info answers before authentication; a session command does not (§12.3).
    const anonymous = await dial(daemon.port);
    anonymous.send({ type: "daemon.info" });
    const info: DaemonInfoResultMsg = await anonymous.waitFor("daemon.info.result");
    anonymous.send({ type: "session.list" });
    await new Promise((tick) => setTimeout(tick, 300));
    expect(anonymous.events.map((event) => event.type)).toEqual(["daemon.info.result"]);
    await anonymous.close();

    expect(info).toMatchObject({
      pid: daemon.child.pid,
      port: daemon.port,
      url: `ws://127.0.0.1:${daemon.port}`,
      stateDir: daemon.stateDir,
      logFile: logPath(daemon.stateDir),
      nonce: record?.nonce,
      startedBy: "cli",
      bindings: [],
    });
    expect(info.nodeVersion).toBe(process.version);

    // The log file exists and carries the start banner (§8.2).
    const log = readFileSync(logPath(daemon.stateDir), "utf8");
    expect(log).toContain("=== start ===");
    expect(log).not.toContain(record?.token);

    const authenticated = await dial(daemon.port, { token: record?.token });
    authenticated.send({ type: "daemon.shutdown" });
    const ack = await authenticated.waitFor("daemon.shutdown.ack");
    expect(ack.accepted).toBe(true);
    await authenticated.close();

    await expect(daemon.exited).resolves.toBe(0);
    expect(existsSync(lockPath(daemon.stateDir))).toBe(false);
  });

  it.skipIf(!present)("refuses a second daemon on the same state directory with exit 9", async () => {
    const daemon = await startEngine(path);

    const second = spawn(process.execPath, [path, "up", "--port", "0", "--no-mirror"], {
      env: { ...process.env, CADRE_CONFIG_DIR: daemon.stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: string[] = [];
    second.stderr?.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
    const code = await new Promise<number | null>((resolveExit) => second.once("exit", resolveExit));

    expect(code).toBe(9);
    expect(stderr.join("")).toContain(`pid ${daemon.child.pid}`);
    expect(stderr.join("")).toContain(`port ${daemon.port}`);
    // The live daemon keeps its own lock, and the failure left a one-shot report behind (§8.4).
    expect(readLockRecord(daemon.stateDir)?.pid).toBe(daemon.child.pid);
    const report = JSON.parse(readFileSync(join(daemon.stateDir, "daemon.error.json"), "utf8")) as {
      kind: string;
      exitCode: number;
    };
    expect(report).toMatchObject({ kind: "state-dir-locked", exitCode: 9 });
  });
});

/**
 * §13.2 item 3, and the one requirement no unit test can stand in for: D3/D5 say the daemon
 * **outlives the process that started it**. An intermediate Node process detach-spawns the daemon
 * and exits; the daemon must still be answering afterwards.
 *
 * Run once, against the built CLI: this is a claim about the OS's process semantics, not about a
 * particular bundle.
 */
describe("a detached daemon (§7.4, D3/D5)", () => {
  const present = existsSync(TARGET_FOR_DETACH.path);

  it.skipIf(!present)("survives the process that started it, then stops on request", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cadre-detach-"));
    const port = await freePort();
    const starter = join(stateDir, "start-then-exit.mjs");
    writeFileSync(
      starter,
      [
        `const { startDaemonDetached } = await import(${JSON.stringify(pathToFileUrl(join(PACKAGE_DIR, "dist", "index.js")))});`,
        `const result = await startDaemonDetached({ stateDir: ${JSON.stringify(stateDir)}, port: ${port},`,
        `  mirror: false, startedBy: "cli", waitMs: 30_000, env: { ...process.env, CADRE_ENGINE: ${JSON.stringify(TARGET_FOR_DETACH.path)} } });`,
        "process.stdout.write(JSON.stringify(result));",
      ].join("\n"),
    );

    const started = spawnSync(process.execPath, [starter], { encoding: "utf8", timeout: 60_000 });
    expect(started.status, `${started.stdout}${started.stderr}`).toBe(0);
    const result = JSON.parse(started.stdout) as { status: { state: string; info?: { pid: number } }; pid: number };
    expect(result.status.state).toBe("running");
    const daemonPid = result.status.info?.pid;
    expect(daemonPid).toBeGreaterThan(0);
    // The starter is gone: spawnSync only returns once the process it ran has exited.
    expect(pidAlive(started.pid as number)).toBe(false);
    expect(daemonPid).not.toBe(started.pid);

    try {
      await new Promise((tick) => setTimeout(tick, 2_000));
      const info = await requestDaemonInfo(`ws://127.0.0.1:${port}`);
      expect(info?.pid).toBe(daemonPid);
      expect(info?.startedBy).toBe("cli");
      expect(pidAlive(daemonPid as number)).toBe(true);

      const record = readLockRecord(stateDir);
      expect(record).toMatchObject({ pid: daemonPid, port, startedBy: "cli" });

      // And it stops on request, from a third process that never started it — the CLI is
      // unrestricted (§7.5).
      const stopped = spawnSync(process.execPath, [TARGET_FOR_DETACH.path, "daemon", "stop", "--port", String(port), "--json"], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, CADRE_CONFIG_DIR: stateDir },
      });
      expect(stopped.status, `${stopped.stdout}${stopped.stderr}`).toBe(0);
      expect(JSON.parse(stopped.stdout)).toMatchObject({ stopped: true, method: "shutdown" });
      await expect(tcpAccepting("127.0.0.1", port, 500)).resolves.toBe(false);
      expect(existsSync(lockPath(stateDir))).toBe(false);
    } finally {
      if (daemonPid !== undefined && pidAlive(daemonPid)) {
        if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(daemonPid), "/T", "/F"]);
        else process.kill(daemonPid, "SIGKILL");
      }
    }
  }, 120_000);
});

function pathToFileUrl(path: string): string {
  return `file:///${path.replace(/\\/g, "/")}`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const { port } = address;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}
