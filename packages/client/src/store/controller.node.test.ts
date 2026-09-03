import { describe, it, expect, vi } from "vitest";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * `machine.node.read` / `.write` / `.install`: the triple the Node runtime section edits through.
 * Mirrors `controller.plugins.test.ts` -- same pending-map shape, same correlation rules -- plus
 * the two things this family adds: every result, correlated or not, lands on the machine row the
 * Plugin Store reads, and the install waits on its own longer deadline.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(() => true),
    onEvent(fn: any) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) { for (const fn of [...handlers]) fn(e); },
  };
}

function harness(options: { fsTimeoutMs?: number; installTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

function machineRow(machineId: string) {
  return { machineId, name: machineId, online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" };
}

const NOTHING: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};
const MANAGED: NodeRuntimeResolutionMsg = {
  ...NOTHING,
  node: { path: "/state/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
  managed: { path: "/state/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
};

describe("controller machine.node", () => {
  it("reads over the command, resolves on the matching result, and writes it onto the machine row", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);
    const p = controller.readMachineNode("m-1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "machine.node.read", machineId: "m-1" });
    expect(typeof cmd.requestId).toBe("string");
    engine.emit({ type: "machine.node.result", machineId: "m-1", requestId: cmd.requestId, resolution: NOTHING, version: "v1", installing: false });
    await expect(p).resolves.toEqual({ resolution: NOTHING, version: "v1", installing: false });
    expect(store.getState().machines.get("m-1")!.nodeRuntime).toEqual(NOTHING);
    expect("nodeRuntime" in store.getState().machines.get("m-2")!).toBe(false);
  });

  it("carries the path and the token on a write, spelling a clear as null and omitting an absent token", () => {
    const { controller, sent } = harness();
    void controller.writeMachineNode("m-1", "/usr/local/bin/node", "v1").catch(() => undefined);
    expect(sent()).toMatchObject({ type: "machine.node.write", machineId: "m-1", path: "/usr/local/bin/node", expectedVersion: "v1" });
    void controller.writeMachineNode("m-1", null).catch(() => undefined);
    const cleared = sent();
    expect(cleared).toMatchObject({ type: "machine.node.write", path: null });
    expect("expectedVersion" in cleared).toBe(false);
  });

  it("updates the row from an uncorrelated broadcast, so another window's install shows here", () => {
    const { engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    engine.emit({ type: "machine.node.result", machineId: "m-1", resolution: MANAGED, version: "v2", installing: false });
    expect(store.getState().machines.get("m-1")!.nodeRuntime).toEqual(MANAGED);
  });

  it("rejects with the daemon's refusal, which rides the vcs error sentinel", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.installMachineNode("m-1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "machine.node.install", machineId: "m-1" });
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-09-04T00:00:00.000Z",
      requestId: cmd.requestId,
      event: { kind: "error", data: { message: "Node.js could not be installed: the archive did not match its published SHA-256" } },
    });
    await expect(p).rejects.toThrow(/did not match its published SHA-256/);
  });

  it("gives an install its own, longer deadline than a read", async () => {
    vi.useFakeTimers();
    try {
      const { controller } = harness({ fsTimeoutMs: 1_000, installTimeoutMs: 5_000 });
      const read = controller.readMachineNode("m-1");
      const install = controller.installMachineNode("m-1");
      let readSettled = false;
      let installSettled = false;
      void read.then(() => { readSettled = true; }, () => { readSettled = true; });
      void install.then(() => { installSettled = true; }, () => { installSettled = true; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readSettled).toBe(true);
      expect(installSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(installSettled).toBe(true);
      await expect(install).rejects.toThrow(/timeout/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the resolution with the roster when the connection's rosters are cleared", () => {
    const { engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    engine.emit({ type: "machine.node.result", machineId: "m-1", resolution: MANAGED, version: "v2", installing: false });
    store.getState().clearAllMachinePlugins();
    expect("nodeRuntime" in store.getState().machines.get("m-1")!).toBe(false);
  });
});
