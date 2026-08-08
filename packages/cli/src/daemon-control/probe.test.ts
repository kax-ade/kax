import { createServer, type Socket } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { SessionHost } from "@cadre/transport";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type DaemonHandle } from "../daemon.js";
import { allocatePort } from "../port-helpers.js";
import { readLockRecord } from "./lock.js";
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  parseDaemonUrl,
  probeDaemon,
  requestDaemonInfo,
  resolvePortOwner,
} from "./probe.js";

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };
const running: DaemonHandle[] = [];
const deaf: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
  while (deaf.length > 0) await deaf.pop()?.();
});

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-probe-"));
}

async function startReal(): Promise<{ handle: DaemonHandle; stateDir: string }> {
  const stateDir = tempStateDir();
  const handle = await startDaemon({ port: 0, host: fakeHost, stateDir, lock: true });
  running.push(handle);
  return { handle, stateDir };
}

/**
 * Accepts TCP and says nothing — the §7.7 "something that is not a cadred" case.
 *
 * Sockets are tracked and destroyed on teardown: a probe that gives up on the WebSocket upgrade
 * leaves the *server* side half-open, so `server.close()` alone would wait forever. (The client side
 * is clean — a process that probed a deaf port still exits promptly.)
 */
async function startDeafListener(): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  deaf.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return address.port;
}


describe("parseDaemonUrl", () => {
  it("splits host and port, defaulting the port to the one configured URL", () => {
    expect(parseDaemonUrl("ws://127.0.0.1:7878")).toEqual({ host: "127.0.0.1", port: 7878 });
    expect(parseDaemonUrl("ws://localhost")).toEqual({ host: "localhost", port: DEFAULT_DAEMON_PORT });
    expect(parseDaemonUrl(DEFAULT_DAEMON_URL)).toEqual({ host: "127.0.0.1", port: DEFAULT_DAEMON_PORT });
  });

  it("unwraps an IPv6 literal so a TCP connect can use it", () => {
    expect(parseDaemonUrl("ws://[::1]:7900")).toEqual({ host: "::1", port: 7900 });
  });

  it("rejects a URL it cannot act on rather than probing something unintended", () => {
    expect(() => parseDaemonUrl("not a url")).toThrow(/daemon url/i);
  });
});

describe("requestDaemonInfo against a deaf port", () => {
  it("gives up on a port that accepts TCP but never completes a WebSocket handshake", async () => {
    const port = await startDeafListener();
    const started = Date.now();

    // The connect() itself must be bounded: a deaf listener leaves the WS upgrade pending forever.
    await expect(requestDaemonInfo(`ws://127.0.0.1:${port}`, { timeoutMs: 400 })).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("probeDaemon — the §7.2 state machine", () => {
  it("¬P1 → stopped", async () => {
    const port = await allocatePort();
    await expect(probeDaemon({ url: `ws://127.0.0.1:${port}`, tcpTimeoutMs: 300 })).resolves.toEqual({
      state: "stopped",
      url: `ws://127.0.0.1:${port}`,
    });
  });

  it("P1 ∧ P2 → running, carrying daemon.info as the sole source of pid/port/log path", async () => {
    const { handle, stateDir } = await startReal();
    const record = readLockRecord(stateDir);

    const result = await probeDaemon({
      url: `ws://127.0.0.1:${handle.port}`,
      ...(record ? { expectedNonce: record.nonce, token: record.token } : {}),
    });

    expect(result.state).toBe("running");
    if (result.state !== "running") return;
    expect(result.info).toMatchObject({
      pid: process.pid,
      port: handle.port,
      startedBy: "foreground",
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(result.nonceMatchesLock).toBe(true);
    expect(result.skew).toBeUndefined();
  });

  it("P3 version skew is reported without refusing the connection", async () => {
    const { handle } = await startReal();

    const result = await probeDaemon({
      url: `ws://127.0.0.1:${handle.port}`,
      expectedProtocolVersion: "9.9.9",
    });

    expect(result.state).toBe("running");
    if (result.state !== "running") return;
    // Reported, with the verdict a real (versioned) client connection would get — 9.9.9 against
    // 0.1.0 differs in major, so `compatible: false` — but the probe itself still connected.
    expect(result.skew).toEqual({ expected: "9.9.9", actual: PROTOCOL_VERSION, compatible: false });
  });

  it("P3 reports a patch-only skew as compatible", async () => {
    const { handle } = await startReal();
    const patchAhead = PROTOCOL_VERSION.replace(/\.(\d+)$/, (_, patch: string) => `.${Number(patch) + 1}`);

    const result = await probeDaemon({
      url: `ws://127.0.0.1:${handle.port}`,
      expectedProtocolVersion: patchAhead,
    });

    expect(result.state).toBe("running");
    if (result.state !== "running") return;
    expect(result.skew).toEqual({ expected: patchAhead, actual: PROTOCOL_VERSION, compatible: true });
  });

  it("P3 nonce mismatch is reported, and still does not refuse the connection", async () => {
    const { handle } = await startReal();

    const result = await probeDaemon({ url: `ws://127.0.0.1:${handle.port}`, expectedNonce: "not-the-nonce" });

    expect(result.state).toBe("running");
    if (result.state !== "running") return;
    expect(result.nonceMatchesLock).toBe(false);
  });

  it("P1 ∧ ¬P2 → failed { kind: port-in-use }, never a rebind", async () => {
    const port = await startDeafListener();

    const result = await probeDaemon({ url: `ws://127.0.0.1:${port}`, infoTimeoutMs: 500 });

    expect(result.state).toBe("failed");
    if (result.state !== "failed") return;
    expect(result.kind).toBe("port-in-use");
    expect(result.reason).toContain(String(port));
    expect(result.hint).toMatch(/port/i);
  });

  it("names the offending pid and process when asked to resolve the conflict (§7.7)", async () => {
    const port = await startDeafListener();

    const result = await probeDaemon({ url: `ws://127.0.0.1:${port}`, infoTimeoutMs: 500, resolveConflict: true });

    expect(result.state).toBe("failed");
    if (result.state !== "failed") return;
    // The squatter is this very test process, so the expected pid is known exactly.
    expect(result.conflict?.pid).toBe(process.pid);
    expect(result.conflict?.processName.toLowerCase()).toContain("node");
    expect(result.reason).toContain(`pid ${process.pid}`);
  }, 20_000);
});

describe("resolvePortOwner (§7.7)", () => {
  it("finds this process behind a port it is listening on", async () => {
    const port = await startDeafListener();
    await expect(resolvePortOwner(port)).resolves.toMatchObject({ pid: process.pid, port });
  }, 20_000);

  it("returns null for a port nobody holds", async () => {
    await expect(resolvePortOwner(await allocatePort())).resolves.toBeNull();
  }, 20_000);
});
