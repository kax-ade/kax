import { createServer, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionHost } from "@cadre/transport";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type DaemonHandle } from "../daemon.js";
import {
  canStopDaemon,
  daemonStatus,
  readDaemonLogs,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
  type StartResult,
} from "./control.js";
import { allocatePort } from "../port-helpers.js";
import { writeDaemonErrorFile } from "./error-file.js";
import { DaemonControlError, DaemonStartError } from "./errors.js";
import { readLockRecord, writeLockRecord, type LockRecord } from "./lock.js";
import { logPath } from "./paths.js";
import { resolvePortOwner } from "./probe.js";
import { spawnDetachedEngine } from "./spawn.js";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures");

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };
const running: DaemonHandle[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-ctl-"));
}

async function startReal(over: Parameters<typeof startDaemon>[0] = {}): Promise<{ handle: DaemonHandle; stateDir: string; url: string }> {
  const stateDir = over.stateDir ?? tempStateDir();
  const handle = await startDaemon({ port: 0, host: fakeHost, lock: true, ...over, stateDir });
  running.push(handle);
  return { handle, stateDir, url: `ws://127.0.0.1:${handle.port}` };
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


/** A detached start of one of the §13.2 item 5 fixtures, through the real spawn path. */
async function startFixture(
  fixture: string,
  over: Partial<Parameters<typeof startDaemonDetached>[0]> & { delayMs?: number } = {},
): Promise<Awaited<ReturnType<typeof startDaemonDetached>>> {
  const stateDir = over.stateDir ?? tempStateDir();
  const port = over.port ?? (await allocatePort());
  const { delayMs, ...rest } = over;
  return track(startDaemonDetached({
    stateDir,
    port,
    waitMs: 6_000,
    pollIntervalMs: 100,
    ...rest,
    env: {
      ...process.env,
      CADRE_ENGINE: join(FIXTURES, fixture),
      CADRE_NODE: process.execPath,
      ...(delayMs === undefined ? {} : { CADRE_FIXTURE_DELAY_MS: String(delayMs) }),
    },
  }));
}

/** Teardown for a child whose pid the test never learns, e.g. because the start rejected. */
function trackPortOwner(port: number): void {
  cleanups.push(async () => {
    const owner = await resolvePortOwner(port);
    if (owner === null) return;
    try {
      process.kill(owner.pid);
    } catch {
      // Already gone.
    }
  });
}

/**
 * Register every detached child for teardown. A test that returns early, or a stop that a later
 * assertion never reaches, would otherwise leave a real process holding a real port behind.
 */
async function track(pending: Promise<StartResult>): Promise<StartResult> {
  const started = await pending.catch((err: unknown) => {
    throw err;
  });
  const pid = started.pid;
  if (pid !== undefined) {
    cleanups.push(async () => {
      try {
        process.kill(pid);
      } catch {
        // Already stopped by the test, which is the normal case.
      }
    });
  }
  return started;
}

describe("canStopDaemon (§7.5 — adopt-never-kill, enforced in the library)", () => {
  it("refuses a foreground daemon outright, whatever nonces the session holds", () => {
    expect(canStopDaemon({ startedBy: "foreground", nonce: "n1" }, { observedNonces: ["n1"] })).toBe(false);
  });

  it("refuses an app/cli daemon whose boot this session did not observe", () => {
    expect(canStopDaemon({ startedBy: "app", nonce: "n2" }, { observedNonces: ["n1"] })).toBe(false);
    expect(canStopDaemon({ startedBy: "cli", nonce: "n2" }, {})).toBe(false);
  });

  it("allows an app/cli daemon this session started", () => {
    expect(canStopDaemon({ startedBy: "app", nonce: "n1" }, { observedNonces: ["n1"] })).toBe(true);
    expect(canStopDaemon({ startedBy: "cli", nonce: "n1" }, { observedNonces: ["n1"] })).toBe(true);
  });

  it("allows anything when the caller is a user in a terminal (`cadre daemon stop`)", () => {
    expect(canStopDaemon({ startedBy: "foreground", nonce: "n9" }, { unrestricted: true })).toBe(true);
  });
});

describe("daemonStatus", () => {
  it("reports stopped, with canStart, when nothing answers", async () => {
    const status = await daemonStatus({ stateDir: tempStateDir(), url: `ws://127.0.0.1:${await allocatePort()}` });
    expect(status).toMatchObject({ state: "stopped" });
    if (status.state !== "stopped") return;
    expect(typeof status.canStart).toBe("boolean");
  });

  it("reports running with canStop false for an adopted foreground daemon (D3)", async () => {
    const { handle, stateDir, url } = await startReal();

    const status = await daemonStatus({ stateDir, url });

    expect(status.state).toBe("running");
    if (status.state !== "running") return;
    expect(status.info.pid).toBe(process.pid);
    expect(status.info.startedBy).toBe("foreground");
    expect(status.canStop).toBe(false);
    expect(status.nonceMatchesLock).toBe(true);
    expect(status.token).toBe(readLockRecord(stateDir)?.token);
    expect(status.info.port).toBe(handle.port);
  });

  it("reports canStop true when the caller is unrestricted, as the CLI is", async () => {
    const { stateDir, url } = await startReal();
    const status = await daemonStatus({ stateDir, url, gate: { unrestricted: true } });
    expect(status.state === "running" && status.canStop).toBe(true);
  });

  it("reports failed/port-in-use for a listener that is not a cadred (§7.7)", async () => {
    const port = await startDeafListener();
    const status = await daemonStatus({ stateDir: tempStateDir(), url: `ws://127.0.0.1:${port}`, infoTimeoutMs: 500 });

    expect(status).toMatchObject({ state: "failed", kind: "port-in-use" });
    if (status.state !== "failed") return;
    expect(status.reason).toContain(String(port));
  });
});

describe("startDaemonDetached (§7.4)", () => {
  it("refuses with already-running when a daemon already answers, and starts nothing", async () => {
    const { handle, stateDir, url } = await startReal();

    const err = await startDaemonDetached({ stateDir, url, waitMs: 2_000 }).catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("already-running");
    expect((err as DaemonStartError).exitCode).toBe(3);
    expect((err as DaemonStartError).message).toContain(`pid ${process.pid}`);
    expect((err as DaemonStartError).message).toContain(`port ${handle.port}`);
  });

  it("refuses with port-in-use, and never rebinds, when the port is held by something else", async () => {
    const port = await startDeafListener();

    const err = await startDaemonDetached({
      stateDir: tempStateDir(),
      port,
      waitMs: 2_000,
      infoTimeoutMs: 500,
    }).catch((caught: unknown) => caught);

    expect((err as DaemonStartError).kind).toBe("port-in-use");
    expect((err as DaemonStartError).exitCode).toBe(4);
    expect((err as DaemonStartError).details.conflict?.pid).toBe(process.pid);
  }, 20_000);

  it("surfaces the runtime failure before spawning anything", async () => {
    const err = await startDaemonDetached({
      stateDir: tempStateDir(),
      port: await allocatePort(),
      env: { PATH: "", CADRE_ENGINE: join(FIXTURES, "deaf.mjs") },
      wellKnown: [],
    }).catch((caught: unknown) => caught);

    expect((err as DaemonStartError).kind).toBe("node-missing");
    expect((err as DaemonStartError).exitCode).toBe(5);
  });

  it("reads daemon.error.json when the detached child dies before answering (§8.4)", async () => {
    const err = await startFixture("exit-5.mjs").catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("node-too-old");
    expect((err as DaemonStartError).exitCode).toBe(5);
    expect((err as DaemonStartError).details.logTail).toContain("fixture: refusing to start");
  }, 20_000);

  it("falls back to crash-on-start with the log tail when the child left no report", async () => {
    const err = await startFixture("exit-bare.mjs").catch((caught: unknown) => caught);

    expect((err as DaemonStartError).kind).toBe("crash-on-start");
    expect((err as DaemonStartError).message).toMatch(/exited \(code 7\)/);
    expect((err as DaemonStartError).details.logTail?.join("\n")).toContain("fixture: dying without a report");
  }, 20_000);

  it("clears a stale daemon.error.json so a fresh failure is never mistaken for an old one", async () => {
    const stateDir = tempStateDir();
    writeDaemonErrorFile(stateDir, {
      kind: "node-missing",
      message: "an old failure",
      hint: "stale",
      logTail: [],
    });

    const err = await startFixture("exit-bare.mjs", { stateDir }).catch((caught: unknown) => caught);

    expect((err as DaemonStartError).kind).toBe("crash-on-start");
    expect((err as DaemonStartError).message).not.toContain("an old failure");
  }, 20_000);

  it("reports `starting`, not a failure, when --wait elapses while the child is still coming up", async () => {
    const result = await startFixture("slow-start.mjs", { waitMs: 700, delayMs: 5_000 });

    expect(result.status).toMatchObject({ state: "starting" });
    expect(result.pid).toBeGreaterThan(0);
    if (result.pid !== undefined) cleanups.push(async () => { try { process.kill(result.pid as number); } catch { /* gone */ } });
  }, 20_000);

  it("reports port-in-use, not `starting`, when the wait elapses against a port that never speaks", async () => {
    // The child binds the port and stays silent, so P1 succeeds and P2 never will. Returning
    // `starting` here would hide a permanent failure behind a hopeful state.
    //
    // The start *rejects*, so `track()` never sees a pid: the teardown has to find the child by the
    // port it is holding instead. (A real engine either binds and speaks or exits; `startDaemon`
    // deliberately does not kill a child that has not answered yet, because it may still be coming
    // up — that is the `starting` case.)
    const port = await allocatePort();
    trackPortOwner(port);
    const err = await startFixture("deaf.mjs", { port, waitMs: 900, infoTimeoutMs: 400 })
      .catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("port-in-use");
    expect((err as DaemonStartError).exitCode).toBe(4);
  }, 30_000);

  it("does not claim a daemon it did not spawn, even when one appears on the URL mid-poll (D3)", async () => {
    const stateDir = tempStateDir();
    const port = await allocatePort();

    // A foreground daemon that binds the port 1.5 s from now, spawned *outside* the control layer so
    // its arrival races the poll rather than being noticed by a preflight probe.
    const squatter = spawnDetachedEngine(
      {
        exe: process.execPath,
        args: [join(FIXTURES, "slow-start.mjs"), "up", "--port", String(port)],
        env: { CADRE_CONFIG_DIR: stateDir, CADRE_STARTED_BY: "foreground", CADRE_FIXTURE_DELAY_MS: "1500" },
      },
      { cwd: stateDir },
    );
    cleanups.push(async () => {
      if (squatter.pid === undefined) return;
      try {
        process.kill(squatter.pid);
      } catch {
        // Already stopped.
      }
    });

    // Our own child binds nothing at all, so the only thing the poll can ever see is the squatter.
    const result = await startFixture("sleeper.mjs", { stateDir, port, waitMs: 8_000 });

    expect(result.status.state).toBe("running");
    if (result.status.state !== "running") return;
    expect(result.status.info.pid).toBe(squatter.pid);
    expect(result.status.info.pid).not.toBe(result.pid);
    // The whole point: an adopted foreground daemon is not stoppable, and starting *something* must
    // not launder it into "mine".
    expect(result.status.canStop).toBe(false);
    const err = await stopDaemon({ stateDir, url: `ws://127.0.0.1:${port}` }).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(DaemonControlError);
    expect((err as DaemonControlError).kind).toBe("not-stoppable");
  }, 40_000);

  it("adopts nothing and reports running once the probe answers", async () => {
    const port = await allocatePort();
    const result = await startFixture("slow-start.mjs", { port, waitMs: 20_000 });

    expect(result.status.state).toBe("running");
    if (result.status.state !== "running") return;
    expect(result.status.info.port).toBe(port);
    expect(result.status.info.startedBy).toBe("cli");
    // The nonce this session observed at start is what later makes Stop legal (§7.5).
    expect(result.status.canStop).toBe(true);

    await stopDaemon({ stateDir: result.status.info.stateDir, url: result.status.url, gate: { unrestricted: true } });
  }, 30_000);
});

describe("stopDaemon (§7.5)", () => {
  it("rejects without sending daemon.shutdown for a foreground daemon (D3)", async () => {
    const { handle, stateDir, url } = await startReal();

    const err = await stopDaemon({ stateDir, url }).catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(DaemonControlError);
    expect((err as DaemonControlError).kind).toBe("not-stoppable");
    expect((err as DaemonControlError).message).toContain("started from a terminal");
    expect((err as DaemonControlError).message).toContain(`pid ${process.pid}`);
    // Proof it was never asked to stop: it is still serving.
    const after = await daemonStatus({ stateDir, url });
    expect(after.state).toBe("running");
    expect(handle.info().nonce).toBe(readLockRecord(stateDir)?.nonce);
  });

  it("rejects for an app-started daemon whose nonce this session did not observe", async () => {
    const { stateDir, url } = await startReal({ startedBy: "app" });

    const err = await stopDaemon({ stateDir, url, gate: { observedNonces: ["someone-elses-boot"] } })
      .catch((caught: unknown) => caught);

    expect((err as DaemonControlError).kind).toBe("not-stoppable");
    const after = await daemonStatus({ stateDir, url });
    expect(after.state).toBe("running");
  });

  it("stops a running daemon gracefully when the caller is unrestricted", async () => {
    const port = await allocatePort();
    const started = await startFixture("slow-start.mjs", { port, waitMs: 20_000 });
    expect(started.status.state).toBe("running");
    const stateDir = started.status.state === "running" ? started.status.info.stateDir : "";

    const result = await stopDaemon({ stateDir, url: `ws://127.0.0.1:${port}`, gate: { unrestricted: true } });

    expect(result).toMatchObject({ stopped: true, method: "shutdown" });
    await expect(daemonStatus({ stateDir, url: `ws://127.0.0.1:${port}` })).resolves.toMatchObject({ state: "stopped" });
  }, 30_000);

  it("force-kills a daemon whose socket is unreachable but whose lock pid is alive", async () => {
    const stateDir = tempStateDir();
    // A live process that is not a daemon, recorded as the lock holder: the §7.5 fallback case.
    const sleeper = await startFixture("sleeper.mjs", { stateDir, waitMs: 300 }).catch(() => null);
    const pid = sleeper?.pid;
    expect(pid).toBeGreaterThan(0);
    const record: LockRecord = {
      schema: 1,
      pid: pid as number,
      port: await allocatePort(),
      nonce: "sleeper-nonce",
      startedAt: new Date().toISOString(),
      startedBy: "cli",
      token: "t",
    };
    writeLockRecord(stateDir, record);

    const result = await stopDaemon({
      stateDir,
      url: `ws://127.0.0.1:${record.port}`,
      gate: { unrestricted: true },
      timeoutMs: 4_000,
    });

    expect(result).toMatchObject({ stopped: true, method: "force", pid });
    await new Promise((tick) => setTimeout(tick, 300));
    expect(pidAlive(pid as number)).toBe(false);
  }, 30_000);

  it("is a no-op, not an error, when nothing is running", async () => {
    const result = await stopDaemon({ stateDir: tempStateDir(), url: `ws://127.0.0.1:${await allocatePort()}` });
    expect(result).toMatchObject({ stopped: false, method: "none", reason: "not-running" });
  });

  it("refuses to kill a port held by something that is not a cadred", async () => {
    const port = await startDeafListener();
    const err = await stopDaemon({
      stateDir: tempStateDir(),
      url: `ws://127.0.0.1:${port}`,
      infoTimeoutMs: 500,
      gate: { unrestricted: true },
    }).catch((caught: unknown) => caught);

    expect((err as DaemonStartError).kind).toBe("port-in-use");
  });
});

describe("restartDaemon (§7.5)", () => {
  it("stops the old daemon, waits for the port to free, and starts a new one", async () => {
    const port = await allocatePort();
    const started = await startFixture("slow-start.mjs", { port, waitMs: 20_000 });
    const before = started.status.state === "running" ? started.status.info.nonce : "";
    const stateDir = started.status.state === "running" ? started.status.info.stateDir : "";

    const result = await track(restartDaemon({
      stateDir,
      port,
      waitMs: 20_000,
      pollIntervalMs: 100,
      gate: { unrestricted: true },
      env: { ...process.env, CADRE_ENGINE: join(FIXTURES, "slow-start.mjs"), CADRE_NODE: process.execPath },
    }));

    expect(result.status.state).toBe("running");
    if (result.status.state !== "running") return;
    expect(result.status.info.nonce).not.toBe(before);

    await stopDaemon({ stateDir, url: `ws://127.0.0.1:${port}`, gate: { unrestricted: true } });
  }, 60_000);
});

describe("readDaemonLogs (§8.3)", () => {
  it("returns the last N lines and the file it read", () => {
    const stateDir = tempStateDir();
    const file = logPath(stateDir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${["one", "two", "three", "four"].join("\n")}\n`);

    expect(readDaemonLogs({ stateDir, lines: 2 })).toEqual({ file, lines: ["three", "four"] });
    expect(readDaemonLogs({ stateDir }).lines).toHaveLength(4);
    // `--lines 0` means "no backlog", which is what makes `--lines 0 --follow` useful. `slice(-0)`
    // would quietly dump the whole file instead.
    expect(readDaemonLogs({ stateDir, lines: 0 }).lines).toEqual([]);
  });

  it("reports an absent log as empty rather than throwing", () => {
    const stateDir = tempStateDir();
    expect(readDaemonLogs({ stateDir })).toEqual({ file: logPath(stateDir), lines: [] });
    expect(existsSync(logPath(stateDir))).toBe(false);
  });
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a daemon started at login", () => {
  const origin = { startedBy: "login" as const, nonce: "n-login" };

  // Refused even when this session observed the nonce: the point is not authority but futility —
  // a supervisor restarts it, so a UI offering Stop would promise something that does not hold.
  it("is never stoppable by a client, even with its nonce observed", () => {
    expect(canStopDaemon(origin, { observedNonces: ["n-login"] })).toBe(false);
  });

  it("still yields to an explicit terminal order", () => {
    expect(canStopDaemon(origin, { unrestricted: true })).toBe(true);
  });
});
