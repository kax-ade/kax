import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TransportServer, type SessionHost } from "@cadre/transport";
import {
  acquireDaemonLock,
  DaemonLockHeldError,
  readLockRecord,
  writeLockRecord,
  type AcquireLockOptions,
  type LockRecord,
} from "./lock.js";
import { lockPath } from "./paths.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-lock-"));
}

function options(stateDir: string, over: Partial<AcquireLockOptions> = {}): AcquireLockOptions {
  return {
    stateDir,
    port: 7878,
    nonce: "nonce-mine",
    token: "token-mine",
    startedAt: new Date().toISOString(),
    startedBy: "foreground",
    ...over,
  };
}

function holderRecord(over: Partial<LockRecord> = {}): LockRecord {
  return {
    schema: 1,
    pid: process.pid,
    port: 0,
    nonce: "nonce-holder",
    startedAt: new Date().toISOString(),
    startedBy: "foreground",
    token: "token-holder",
    ...over,
  };
}

/** A pid that is certainly not running: a child we spawned and waited for. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("spawn produced no pid");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

/** A real socket answering `daemon.info` with a chosen nonce — the handshake the lock relies on. */
async function fakeDaemon(nonce: string): Promise<number> {
  let server: TransportServer;
  const host: SessionHost = {
    handle(command, ctx) {
      if (command.type !== "daemon.info") return;
      ctx.reply({
        type: "daemon.info.result",
        pid: process.pid,
        port: server.port,
        url: `ws://127.0.0.1:${server.port}`,
        stateDir: "/tmp/state",
        logFile: "/tmp/state/logs/daemon.log",
        nonce,
        cadreVersion: "0.0.0",
        protocolVersion: "0.1.0",
        nodeVersion: process.version,
        startedBy: "foreground",
        startedAt: new Date().toISOString(),
        capabilities: [],
        bindings: [],
      });
    },
    onEvent() {
      return () => {};
    },
  };
  server = new TransportServer(host, { port: 0 });
  await server.start();
  cleanups.push(() => server.stop());
  return server.port;
}

describe("daemon.lock", () => {
  it("creates the lock with the live record and removes it on release", async () => {
    const stateDir = tempStateDir();
    const lock = await acquireDaemonLock(options(stateDir));

    const record = readLockRecord(stateDir);
    expect(record).toMatchObject({ schema: 1, pid: process.pid, port: 7878, nonce: "nonce-mine", token: "token-mine" });
    if (process.platform !== "win32") {
      expect(statSync(lockPath(stateDir)).mode & 0o777).toBe(0o600);
    }

    lock.release();
    expect(existsSync(lockPath(stateDir))).toBe(false);
  });

  it("records the actually bound port once the server is listening", async () => {
    const stateDir = tempStateDir();
    const lock = await acquireDaemonLock(options(stateDir, { port: 0 }));
    cleanups.push(() => lock.release());

    lock.setPort(41234);

    expect(readLockRecord(stateDir)?.port).toBe(41234);
    expect(lock.record.port).toBe(41234);
  });

  it("refuses when the holder answers daemon.info with the recorded nonce", async () => {
    const stateDir = tempStateDir();
    const port = await fakeDaemon("nonce-holder");
    // Deliberately older than the grace window: the handshake is then the *only* thing that can
    // classify this holder as live.
    writeLockRecord(stateDir, holderRecord({ port, startedAt: new Date(Date.now() - 60_000).toISOString() }));

    const error = await acquireDaemonLock(options(stateDir)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DaemonLockHeldError);
    const held = error as DaemonLockHeldError;
    expect(held.kind).toBe("state-dir-locked");
    expect(held.message).toContain(`pid ${process.pid}`);
    expect(held.message).toContain(`port ${port}`);
    expect(held.message).toContain(stateDir);
    expect(held.hint).toContain("cadre daemon stop");
    // The holder's record is untouched.
    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-holder");
  });

  it("reaps a lock whose recorded port answers with a different nonce", async () => {
    const stateDir = tempStateDir();
    // The pid-reuse-plus-port-reuse case: something CADRE-shaped is listening, but it is not the
    // daemon that wrote this lock. Trusting the pid (or the mere fact of a reply) would hang here.
    const port = await fakeDaemon("nonce-someone-else");
    writeLockRecord(stateDir, holderRecord({
      pid: process.pid,
      port,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    }));

    const lock = await acquireDaemonLock(options(stateDir));
    cleanups.push(() => lock.release());

    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-mine");
  });

  it("reaps the lock a crashed daemon left behind", async () => {
    const stateDir = tempStateDir();
    writeLockRecord(stateDir, holderRecord({ pid: await exitedPid(), port: 7878 }));

    const lock = await acquireDaemonLock(options(stateDir));
    cleanups.push(() => lock.release());

    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-mine");
  });

  it("reaps a lock whose pid is alive but is a different process", async () => {
    const stateDir = tempStateDir();
    // Our own pid is unquestionably alive, and nothing answers on the recorded port: the pid was
    // recycled. Older than the grace window, so it cannot be a daemon that is still booting.
    writeLockRecord(stateDir, holderRecord({
      pid: process.pid,
      port: 1,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    }));

    const lock = await acquireDaemonLock(options(stateDir));
    cleanups.push(() => lock.release());

    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-mine");
  });

  it("keeps a lock whose holder is alive and still inside the start-up grace window", async () => {
    const stateDir = tempStateDir();
    writeLockRecord(stateDir, holderRecord({ pid: process.pid, port: 1, startedAt: new Date().toISOString() }));

    await expect(acquireDaemonLock(options(stateDir))).rejects.toBeInstanceOf(DaemonLockHeldError);
    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-holder");
  });

  it("reaps an unparseable lock file", async () => {
    const stateDir = tempStateDir();
    writeLockRecord(stateDir, { garbage: true } as unknown as LockRecord);

    const lock = await acquireDaemonLock(options(stateDir));
    cleanups.push(() => lock.release());

    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-mine");
  });

  it("lets exactly one of two concurrent starters win", async () => {
    const stateDir = tempStateDir();

    const results = await Promise.allSettled([
      acquireDaemonLock(options(stateDir, { nonce: "a", port: 0 })),
      acquireDaemonLock(options(stateDir, { nonce: "b", port: 0 })),
    ]);

    const won = results.filter((result) => result.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const result of results) {
      if (result.status === "fulfilled") cleanups.push(() => result.value.release());
      else expect(result.reason).toBeInstanceOf(DaemonLockHeldError);
    }
  });

  it("refuses rather than looping when a racer claims the reaped lock", async () => {
    const stateDir = tempStateDir();
    writeLockRecord(stateDir, holderRecord({ pid: await exitedPid() }));

    const attempt = acquireDaemonLock(options(stateDir, {
      onStaleReaped: () => {
        writeLockRecord(stateDir, holderRecord({ nonce: "nonce-racer", pid: process.pid, port: 1 }));
      },
    }));

    await expect(attempt).rejects.toBeInstanceOf(DaemonLockHeldError);
    expect(readLockRecord(stateDir)?.nonce).toBe("nonce-racer");
  });

  it("never removes a successor's lock, and release is idempotent", async () => {
    const stateDir = tempStateDir();
    const first = await acquireDaemonLock(options(stateDir, { nonce: "first" }));
    first.release();
    const second = await acquireDaemonLock(options(stateDir, { nonce: "second" }));
    cleanups.push(() => second.release());

    first.release();

    expect(readLockRecord(stateDir)?.nonce).toBe("second");
  });
});
