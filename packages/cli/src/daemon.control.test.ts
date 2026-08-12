import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonEventMsg, DaemonInfoResultMsg } from "@cadre/protocol";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import { TransportClient, type SessionHost } from "@cadre/transport";
import { startDaemon, type DaemonHandle } from "./daemon.js";
import { LOGIN_STARTED_BY } from "./daemon-control/autostart.js";
import { canStopDaemon } from "./daemon-control/control.js";
import { DaemonLockHeldError, readLockRecord } from "./daemon-control/lock.js";
import { lockPath, logPath } from "./daemon-control/paths.js";

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };
const running: DaemonHandle[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
});

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-control-"));
}

async function start(stateDir: string, over: Parameters<typeof startDaemon>[0] = {}): Promise<DaemonHandle> {
  const handle = await startDaemon({ port: 0, host: fakeHost, stateDir, lock: true, ...over });
  running.push(handle);
  return handle;
}

interface Exchange {
  events: DaemonEventMsg[];
  close(): Promise<void>;
  send(command: Parameters<TransportClient["send"]>[0]): void;
}

async function connect(url: string, hello: { token?: string } = {}): Promise<Exchange> {
  const client = new TransportClient(url);
  const events: DaemonEventMsg[] = [];
  client.onEvent((event) => events.push(event));
  await client.connect();
  client.send({ type: "client.hello", userId: "tester", name: "tester", ...hello });
  return { events, close: () => client.close(), send: (command) => client.send(command) };
}

async function waitFor<T extends DaemonEventMsg["type"]>(
  exchange: Exchange,
  type: T,
  timeoutMs = 2_000,
): Promise<Extract<DaemonEventMsg, { type: T }>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = exchange.events.find((event) => event.type === type);
    if (hit) return hit as Extract<DaemonEventMsg, { type: T }>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${type}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("daemon control surface", () => {
  it("answers daemon.info from the daemon's own composition root", async () => {
    const stateDir = tempStateDir();
    const handle = await start(stateDir);

    const exchange = await connect(`ws://127.0.0.1:${handle.port}`);
    exchange.send({ type: "daemon.info" });
    const info: DaemonInfoResultMsg = await waitFor(exchange, "daemon.info.result");
    await exchange.close();

    const record = readLockRecord(stateDir);
    expect(info).toMatchObject({
      pid: process.pid,
      port: handle.port,
      url: `ws://127.0.0.1:${handle.port}`,
      stateDir,
      logFile: logPath(stateDir),
      nonce: record?.nonce,
      protocolVersion: PROTOCOL_VERSION,
      nodeVersion: process.version,
      startedBy: "foreground",
      capabilities: [],
      bindings: [],
    });
    // An injected host has no adapter registry to ask, so the daemon says **nothing** about modes
    // rather than sending `adapters: []` — which on the wire means "this machine can execute no mode
    // at all" (see `MachineCapability`). The relay uplink omits it under the same rule, and a daemon
    // must not describe itself one way locally and another way remotely.
    expect("adapters" in info).toBe(false);
    expect(record?.port).toBe(handle.port);
    expect(Date.parse(info.startedAt)).not.toBeNaN();
    expect(info.cadreVersion.length).toBeGreaterThan(0);
  });

  it("labels itself from CADRE_STARTED_BY", async () => {
    const stateDir = tempStateDir();
    process.env.CADRE_STARTED_BY = "app";
    try {
      const handle = await start(stateDir);
      expect(handle.info().startedBy).toBe("app");
      expect(readLockRecord(stateDir)?.startedBy).toBe("app");
    } finally {
      delete process.env.CADRE_STARTED_BY;
    }
  });

  /**
   * §11's login label now travels as itself. It used to narrow to `foreground`, because the protocol
   * enum was closed and the change that added auto-start did not own it — a safe narrowing, since
   * `foreground` is refused unconditionally, but it reported the wrong reason. `login` says *why* a
   * client must not offer Stop: an OS supervisor puts the daemon straight back, so `cadre daemon
   * disable` is the only thing that holds.
   */
  it("emits login on the wire and still refuses to be stopped by a client", async () => {
    const stateDir = tempStateDir();
    process.env.CADRE_STARTED_BY = LOGIN_STARTED_BY;
    try {
      const handle = await start(stateDir);
      expect(handle.info().startedBy).toBe("login");
      // Refused even though this session started it and therefore observed the nonce.
      expect(canStopDaemon(
        { startedBy: handle.info().startedBy, nonce: handle.info().nonce },
        { observedNonces: [handle.info().nonce] },
      )).toBe(false);
    } finally {
      delete process.env.CADRE_STARTED_BY;
    }
  });

  it("still narrows a genuinely unrepresentable CADRE_STARTED_BY rather than emitting it", async () => {
    const stateDir = tempStateDir();
    process.env.CADRE_STARTED_BY = "systemd";
    try {
      const handle = await start(stateDir);
      expect(handle.info().startedBy).toBe("foreground");
    } finally {
      delete process.env.CADRE_STARTED_BY;
    }
  });

  it("answers daemon.info without a token but withholds session commands until one arrives", async () => {
    const stateDir = tempStateDir();
    const handle = await start(stateDir, { requireToken: true });
    const token = readLockRecord(stateDir)?.token;
    expect(token).toBeTypeOf("string");

    const anonymous = new TransportClient(`ws://127.0.0.1:${handle.port}`);
    const seen: DaemonEventMsg[] = [];
    anonymous.onEvent((event) => seen.push(event));
    await anonymous.connect();
    // No client.hello at all: daemon.info still answers, session.list does not.
    anonymous.send({ type: "daemon.info" });
    anonymous.send({ type: "session.list" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await anonymous.close();

    expect(seen.map((event) => event.type)).toEqual(["daemon.info.result"]);
  });

  it("acks daemon.shutdown, resolves the shutdown request, and releases the lock on stop", async () => {
    const stateDir = tempStateDir();
    const handle = await start(stateDir);
    expect(existsSync(lockPath(stateDir))).toBe(true);

    const exchange = await connect(`ws://127.0.0.1:${handle.port}`);
    exchange.send({ type: "daemon.shutdown" });
    const ack = await waitFor(exchange, "daemon.shutdown.ack");
    expect(ack.accepted).toBe(true);
    await handle.shutdownRequested;
    await exchange.close();

    await handle.stop();
    running.length = 0;
    expect(existsSync(lockPath(stateDir))).toBe(false);
  });

  it("refuses a second daemon on the same state dir with the holder's pid and port", async () => {
    const stateDir = tempStateDir();
    const handle = await start(stateDir);

    const error = await startDaemon({ port: 0, host: fakeHost, stateDir, lock: true }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DaemonLockHeldError);
    expect((error as DaemonLockHeldError).message).toContain(`port ${handle.port}`);
    expect((error as DaemonLockHeldError).message).toContain(`pid ${process.pid}`);
    // The live daemon keeps its lock.
    expect(readLockRecord(stateDir)?.nonce).toBe(handle.info().nonce);
  });

  it("releases its own lock when the port turns out to be taken", async () => {
    const held = tempStateDir();
    const first = await start(held);
    const fresh = tempStateDir();

    // A different state dir, so the lock is free — but the port is not. EADDRINUSE must not leave a
    // lock behind, or the next start would have to reap it.
    const error = await startDaemon({ port: first.port, host: fakeHost, stateDir: fresh, lock: true })
      .catch((err: unknown) => err);

    expect((error as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
    expect(existsSync(lockPath(fresh))).toBe(false);
  });

  it("takes no lock unless asked, so tests and embedded daemons stay unaffected", async () => {
    const stateDir = tempStateDir();
    const handle = await startDaemon({ port: 0, host: fakeHost, stateDir });
    running.push(handle);

    expect(existsSync(lockPath(stateDir))).toBe(false);
    expect(handle.info().port).toBe(handle.port);
  });
});
