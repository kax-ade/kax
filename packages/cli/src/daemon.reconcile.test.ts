import { connect } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionHost } from "@cadre/transport";
import { AdapterRegistry, SessionManager, type ConversationStore, type LiveSessionRecord } from "cadred";
import { startDaemon, type DaemonHandle } from "./daemon.js";
import { allocatePort } from "./port-helpers.js";

/**
 * Boot-time reconciliation of §2.2's `live_session` table — that it runs **at all** on every path,
 * and that it runs **before the port answers**.
 *
 * Both were untestable and one was broken. `startDaemon` read the manager it had built itself, so a
 * caller supplying `options.host` — the desktop app, an embedder, the wrapper's own end-to-end
 * tests — got a daemon whose guard against a PTY surviving a previous daemon was simply never
 * populated: invariant I1 across a restart stopped holding, with no symptom until two CLIs were
 * writing one transcript. And the ordering was asserted in a comment and nowhere else, because the
 * conversation store could not be injected through this entry point, so nothing could seed a row to
 * observe. A comment is not a fence; the second half of this file is.
 */

const running: DaemonHandle[] = [];
const prevConfigDir = process.env.CADRE_CONFIG_DIR;

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
  if (prevConfigDir === undefined) delete process.env.CADRE_CONFIG_DIR;
  else process.env.CADRE_CONFIG_DIR = prevConfigDir;
});

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-reconcile-"));
  process.env.CADRE_CONFIG_DIR = dir;
  return dir;
}

/** A store that answers `liveSessions`, so reconciliation has something to reconcile. */
function liveSessionStore(rows: LiveSessionRecord[]): ConversationStore & { live: Map<string, LiveSessionRecord> } {
  const live = new Map(rows.map((row) => [row.nativeSessionId, row] as const));
  return {
    live,
    async createConversation() {},
    async getConversation() { return null; },
    async recordArtifact() {},
    async artifactsFor() { return []; },
    async conversationForNativeId() { return null; },
    async openBinding() {},
    async closeBinding() {},
    async liveBinding() { return null; },
    async bindingHistory() { return []; },
    async close() {},
    async recordLiveSession(record) { live.set(record.nativeSessionId, record); },
    async clearLiveSession(nativeSessionId) { live.delete(nativeSessionId); },
    async liveSessions() { return [...live.values()]; },
  };
}

const DEAD_ROW: LiveSessionRecord = { nativeSessionId: "dead-1", pid: 4321, cwd: "/gone", startedAt: "2020-01-01T00:00:00.000Z" };

async function start(options: Parameters<typeof startDaemon>[0]): Promise<DaemonHandle> {
  const handle = await startDaemon(options);
  running.push(handle);
  return handle;
}

describe("startDaemon reconciles live_session on every path", () => {
  it("reconciles a host the caller supplied, which it used to skip entirely", async () => {
    // The defect, stated as a test: `manager` is only assigned when this function builds the host,
    // so reading it meant an embedder's own `SessionManager` reconciled nothing.
    const store = liveSessionStore([DEAD_ROW]);
    const manager = new SessionManager({
      registry: new AdapterRegistry(), conversations: store, isProcessAlive: () => false,
    });
    await start({ port: 0, host: manager, stateDir: tempStateDir() });
    // The row is *gone*, not merely unread: reaping it is what stops the table growing into a
    // register of claims nobody checks.
    expect([...store.live.keys()]).toEqual([]);
  });

  it("arms the restart guard, so the very first spawn is judged against a full table", async () => {
    // The consequence, not the mechanism — and asserted *without* calling `reconcileLiveSessions`
    // here. An earlier draft did call it, which made the test pass whether or not `startDaemon` had:
    // the row survives either way and the test's own call armed the guard it then checked. What only
    // startup reconciliation can produce is a spawn being refused with no other help.
    const store = liveSessionStore([{ ...DEAD_ROW, nativeSessionId: "alive-1", startedAt: new Date().toISOString() }]);
    const registry = new AdapterRegistry();
    registry.register({
      id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
      async start() { throw new Error("the guard should have refused this before any adapter ran"); },
    });
    const manager = new SessionManager({ registry, conversations: store, isProcessAlive: () => true });
    const errors: string[] = [];
    manager.onEvent((event) => {
      if (event.type === "session.event" && event.event.kind === "error") {
        errors.push(String((event.event.data as { message?: unknown }).message ?? ""));
      }
    });
    await start({ port: 0, host: manager, stateDir: tempStateDir() });

    manager.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { resume: "alive-1" } },
      { connectionId: "c", identity: { userId: "u", name: "U" }, reply: () => {} },
    );
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(errors.join()).toMatch(/still being run by pid/);
    expect([...store.live.keys()]).toEqual(["alive-1"]);
  });

  it("reconciles the host it builds itself, through an injected store", async () => {
    // The testability half: the store is now reachable through this entry point, so the internally
    // built path can be observed without a real SQLite file or a real surviving process.
    const store = liveSessionStore([DEAD_ROW]);
    await start({ port: 0, stateDir: tempStateDir(), conversations: store });
    expect([...store.live.keys()]).toEqual([]);
  });

  it("serves anyway when reconciliation throws, because metadata must not stop a daemon", async () => {
    const store = liveSessionStore([DEAD_ROW]);
    store.liveSessions = async () => { throw new Error("database is locked"); };
    const manager = new SessionManager({ registry: new AdapterRegistry(), conversations: store });
    const handle = await start({ port: 0, host: manager, stateDir: tempStateDir() });
    expect(handle.port).toBeGreaterThan(0);
  });

  it("does nothing for a host that is not a session manager, rather than failing to boot", async () => {
    const bare: SessionHost = { handle() {}, onEvent() { return () => {}; } };
    const handle = await start({ port: 0, host: bare, stateDir: tempStateDir() });
    expect(handle.port).toBeGreaterThan(0);
  });
});

describe("reconciliation happens before the port answers", () => {
  it("has not started listening while reconciliation is still running", async () => {
    // The ordering the comment claimed, now observed. Run *after* `server.start()` there would be a
    // window in which the very first `session.spawn` is judged against an empty table — precisely
    // the spawn most likely to be the resume of whatever the dead daemon was running.
    //
    // The probe is a real TCP connect on the daemon's own port, from inside a reconciliation that
    // blocks until the test releases it. Refused means nothing is listening yet. A port stolen by an
    // unrelated process would make `server.start()` fail with EADDRINUSE, so the race that could
    // make this test lie makes it error instead.
    const port = await allocatePort();
    let releaseReconcile: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { releaseReconcile = resolve; });
    let listeningDuringReconcile: boolean | undefined;
    let reconcileEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => { reconcileEntered = resolve; });

    const host: SessionHost & { reconcileLiveSessions: () => Promise<LiveSessionRecord[]> } = {
      handle() {},
      onEvent() { return () => {}; },
      async reconcileLiveSessions() {
        listeningDuringReconcile = await isListening(port);
        reconcileEntered?.();
        await held;
        return [];
      },
    };

    const booting = start({ port, host, stateDir: tempStateDir() });
    await entered;
    expect(listeningDuringReconcile).toBe(false);
    // And once released, the port does come up — so the assertion above is about ordering rather
    // than about a daemon that never listened at all.
    releaseReconcile?.();
    const handle = await booting;
    expect(handle.port).toBe(port);
    expect(await isListening(port)).toBe(true);
  }, 30_000);
});

/** Is anything accepting connections on this loopback port right now? */
function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const settle = (answer: boolean): void => { socket.destroy(); resolve(answer); };
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
    socket.setTimeout(2_000, () => settle(false));
  });
}
