import { describe, it, expect, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * Computer use's controller half: the `machine.computerUse.*` commands, which file every answer on
 * the machine row -- broadcasts included, so a second window's page follows the first's change.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn((_command: any) => true),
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

function harness() {
  const engine = makeEngine();
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "m-1", online: true, capabilities: ["claude"], lastSeenAt: "2026-10-26T00:00:00.000Z" },
  ]);
  const controller = createController(store, engine as any, {});
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

const RESOLUTION = {
  driver: { path: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", version: "0.38.0" },
  error: null,
  managedVersion: "0.38.0",
  installPath: "/Applications/CuaDriver.app",
  unsupported: null,
  permissions: null,
};

describe("controller computer use", () => {
  it("writes, resolves on the matching result, and files it on the machine row", async () => {
    const { controller, engine, sent, store } = harness();
    const write = controller.writeMachineComputerUse("m-1", false);
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "machine.computerUse.write", machineId: "m-1", enabled: false });
    engine.emit({ type: "machine.computerUse.result", machineId: "m-1", requestId: cmd.requestId, resolution: RESOLUTION, enabled: false, installing: false, active: false });
    await expect(write).resolves.toMatchObject({ enabled: false, active: false });
    expect(store.getState().machines.get("m-1")?.computerUse?.enabled).toBe(false);
  });

  it("files another window's broadcast, which settles nobody", () => {
    const { engine, store } = harness();
    engine.emit({ type: "machine.computerUse.result", machineId: "m-1", resolution: RESOLUTION, enabled: true, installing: false, active: true });
    expect(store.getState().machines.get("m-1")?.computerUse?.active).toBe(true);
  });

  it("never lets a slow read put back the state a later write replaced", async () => {
    const { controller, engine, store } = harness();
    const read = controller.readMachineComputerUse("m-1");
    const readCmd = engine.send.mock.calls.at(-1)?.[0];
    const write = controller.writeMachineComputerUse("m-1", false);
    const writeCmd = engine.send.mock.calls.at(-1)?.[0];
    // The write lands first, then its broadcast, then the read that was sent before it.
    engine.emit({ type: "machine.computerUse.result", machineId: "m-1", requestId: writeCmd.requestId, resolution: RESOLUTION, enabled: false, installing: false, active: false });
    engine.emit({ type: "machine.computerUse.result", machineId: "m-1", resolution: RESOLUTION, enabled: false, installing: false, active: false });
    engine.emit({ type: "machine.computerUse.result", machineId: "m-1", requestId: readCmd.requestId, resolution: RESOLUTION, enabled: true, installing: false, active: true });
    await write;
    await expect(read).resolves.toMatchObject({ enabled: true });
    expect(store.getState().machines.get("m-1")?.computerUse?.enabled).toBe(false);
  });

  it("rejects on the daemon's refusal", async () => {
    const { controller, engine, sent } = harness();
    const install = controller.installMachineComputerUse("m-1");
    const cmd = sent();
    engine.emit({
      type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-10-26T00:00:00.000Z", requestId: cmd.requestId,
      event: { kind: "error", data: { message: "only the machine's owner can install its computer use" } },
    });
    await expect(install).rejects.toThrow(/only the machine's owner/);
  });
});
