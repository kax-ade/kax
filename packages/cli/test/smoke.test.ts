import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonEventMsg, DaemonInfoResultMsg } from "@cadre/protocol";
import { killProcessTree } from "@cadre/adapter";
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

/**
 * Reap every engine this file started, **and everything under it**.
 *
 * Two changes, and only one of them is the leak that was actually reproducible here — said plainly
 * rather than left for the next person to re-measure:
 *
 * 1. **Registration happens before the readiness wait** (see {@link startEngine}). A record pushed
 *    only on success meant a start that never announced a port was never reaped at all, and that
 *    process then outlived the whole vitest run holding a state dir. This is the leak with evidence.
 * 2. **`killProcessTree` rather than `child.kill` alone.** On POSIX `process.kill(pid)` signals the
 *    leader and nothing under it, which is the case its own doc-comment in
 *    `@cadre/adapter/pty/shell.ts` was written for. On **win32 this is defence rather than a
 *    repair**: measured on Node 26 / Windows 11, terminating a spawned engine already took its
 *    ordinary child with it (`tasklist` showed both gone), so a non-detached descendant does not in
 *    fact survive `child.kill` here. What does survive is a **detached** one — which is exactly what
 *    `startDaemonDetached` creates, and why the detach test below reaps through the same function.
 *
 * `killProcessTree` is reused rather than re-derived: it is the same question `ShellHandle.close`
 * answers (process group on POSIX, `taskkill /T` on Windows), and a second copy in a test harness is
 * the copy that stops matching the first — the detach test below used to spell both branches inline.
 *
 * A named function rather than an inline `afterEach` body so a test can invoke the cleanup and then
 * assert on its effect, which is the only way "the harness does not leak" becomes a claim with
 * evidence instead of a comment.
 */
function reapDaemons(): void {
  for (const daemon of daemons) {
    if (daemon.child.exitCode !== null) continue;
    const pid = daemon.child.pid;
    if (pid !== undefined) killProcessTree(pid, "SIGKILL", true);
    daemon.child.kill("SIGKILL");
  }
  daemons.length = 0;
}

afterEach(reapDaemons);

async function startEngine(target: string, options: { readyMs?: number } = {}): Promise<Daemon> {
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
    // Its own process group, so `killProcessTree`'s `kill(-pid)` names the engine and its children
    // rather than falling back to the single process. Win32 has no groups in that sense and reaps
    // via `taskkill /T` instead, so this is a POSIX-only need — but it is set unconditionally
    // because a platform-conditional spawn option is one where the branch nobody runs is the branch
    // that rots. `unref` is deliberately *not* called: the harness still waits for `exit`.
    detached: process.platform !== "win32",
  });
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => resolveExit(code));
  });
  const daemon: Daemon = { child, port: 0, stateDir, stdout, stderr, exited };
  // **Registered before the readiness wait, not after it.** Every failure below throws, and a record
  // pushed only on success meant the one child most likely to be stuck — the one that never
  // announced a port — was the one nothing ever killed.
  daemons.push(daemon);
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => stdout.push(chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));

  const deadline = Date.now() + (options.readyMs ?? 30_000);
  for (;;) {
    const listening = /cadre daemon listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stdout.join(""));
    if (listening) {
      daemon.port = Number(listening[1]);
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
      // One implementation of "kill a tree", shared with the daemon's own shell teardown. The two
      // branches this used to spell inline are exactly what `killProcessTree` is.
      if (daemonPid !== undefined && pidAlive(daemonPid)) killProcessTree(daemonPid, "SIGKILL", true);
    }
  }, 120_000);
});

/**
 * The harness's own contract: **nothing it starts outlives it**, including the children of what it
 * started (§13.2). Asserted rather than assumed, because the leak this closes is invisible from
 * inside a passing run — a green suite and a machine accumulating one orphaned daemon per failed
 * start look identical until a later run collides with one.
 *
 * The fake engine stands in for the case that actually leaked: a start that never announces a port.
 * A real daemon that fails that way is rare and environmental; a script that does it on purpose is
 * the same shape and takes a second and a half.
 */
describe("the harness reaps what it starts", () => {
  it("kills an engine that never became ready, and its children", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-smoke-stuck-"));
    const fakeEngine = join(dir, "never-ready.mjs");
    writeFileSync(
      fakeEngine,
      [
        "import { spawn } from \"node:child_process\";",
        // A grandchild of the harness: what `child.kill` cannot reach and a tree kill can.
        "const child = spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\"], { stdio: \"ignore\" });",
        "process.stdout.write(`descendant ${child.pid}\\n`);",
        // Never prints the readiness banner, so `startEngine` gives up on its deadline.
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    await expect(startEngine(fakeEngine, { readyMs: 1_500 })).rejects.toThrow(/never listened/);
    // Registered despite the failure. This is the assertion the fix turns green: a record that was
    // never pushed is a process nothing can reap, whatever the reaper does.
    const stuck = daemons.at(-1);
    expect(stuck?.child.pid).toBeGreaterThan(0);
    const enginePid = stuck?.child.pid as number;
    const descendantPid = Number(/descendant (\d+)/.exec(stuck?.stdout.join("") ?? "")?.[1]);
    expect(descendantPid).toBeGreaterThan(0);
    expect(pidAlive(descendantPid)).toBe(true);

    reapDaemons();

    await waitUntilGone(enginePid);
    await waitUntilGone(descendantPid);
  }, 60_000);
});

/** A terminated process's pid can linger for a moment on win32, so this polls rather than asserts once. */
async function waitUntilGone(pid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (pidAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} was still running 10s after the reap`);
    await new Promise((tick) => setTimeout(tick, 100));
  }
}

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
