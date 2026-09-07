import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../../engine/engine.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { createLocalPluginController } from "./localPluginController.js";

function harness() {
  const store = createSessionStore();
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const emit = (event: unknown) => { for (const handler of handlers) handler(event as DaemonEventMsg); };
  const engine = {
    connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), status: () => "connected",
    onEvent: (handler: (event: DaemonEventMsg) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
    send: vi.fn((command: ClientCommandMsg) => {
      const requestId = "requestId" in command ? command.requestId : undefined;
      if (command.type === "daemon.info") emit({ type: "daemon.info.result", machineId: "this-machine", capabilities: [], startedAt: "2026-09-07T00:00:00Z" });
      else if (command.type === "machine.plugins.read" || command.type === "machine.plugins.setEnabled") emit({ type: "machine.plugins.result", requestId, machineId: "this-machine", plugins: [] });
      return true;
    }),
  };
  const base = { switchContext: vi.fn() } as unknown as Controller;
  return { store, engine, base, emit, local: createLocalPluginController(store, base, engine as unknown as Engine) };
}

describe("independent local plugin connection", () => {
  it("connects to the configured local daemon without switching context and rejects remote targets", async () => {
    const { store, engine, base, local } = harness();
    const active = store.getState().active;
    await local.load();
    await local.controller.readMachinePlugins("this-machine");
    await local.controller.setMachinePluginEnabled("this-machine", "desktop-pet", false, true);
    expect(engine.connect).toHaveBeenCalledWith(store.getState().daemonUrl, expect.any(Object));
    expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({ type: "machine.plugins.setEnabled", machineId: "this-machine", enabled: false, installed: true }));
    expect(base.switchContext).not.toHaveBeenCalled();
    expect(store.getState().active).toEqual(active);
    await expect(local.controller.setMachinePluginEnabled("remote", "desktop-pet", true)).rejects.toThrow("this machine");
    local.dispose();
    expect(engine.disconnect).toHaveBeenCalled();
  });

  it("does not send a pending command after the page closes during connection", async () => {
    const { engine, local } = harness();
    let finish!: () => void;
    engine.connect.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const load = local.load();
    const rejected = expect(load).rejects.toThrow("closed");
    local.dispose();
    finish();
    await rejected;
    expect(engine.send).not.toHaveBeenCalled();
  });
});


it("applies local broadcasts in revision order without overwriting a shared machine with the same id", async () => {
  const { store, local, emit } = harness();
  await local.load();
  const remote = { machineId: "this-machine", name: "Unrelated remote", online: true, capabilities: [], lastSeenAt: "2026-09-07T00:00:00Z" };
  const { emptyContext } = await import("../../store/context.js");
  store.getState().upsertContext(emptyContext("relay", "shared"));
  store.getState().setActiveScope({ contextId: "shared" });
  store.getState().setMachines([remote]);
  const plugin = { manifest: { id: "pet", name: "Pet", version: "1", permissions: [], contributions: [] }, installed: true, enabled: false };
  emit({ type: "machine.plugins.result", machineId: "this-machine", revision: 5, plugins: [plugin] });
  emit({ type: "machine.plugins.result", machineId: "this-machine", revision: 4, plugins: [] });
  expect(store.getState().contexts.get("local")?.machines.get("this-machine")?.plugins).toEqual([plugin]);
  expect(store.getState().machines.get("this-machine")?.plugins).toBeUndefined();
  expect(store.getState().active.contextId).toBe("shared");
  local.dispose();
});

it("accepts a restarted daemon's lower revision after reconnecting", async () => {
  const { store, engine, local, emit } = harness();
  await local.load();
  emit({ type: "machine.plugins.result", machineId: "this-machine", revision: 10, plugins: [] });
  let disconnected = true;
  engine.status = () => disconnected ? "disconnected" : "connected";
  engine.connect.mockImplementation(async () => { disconnected = false; });
  await local.controller.readMachinePlugins("this-machine");
  const plugin = { manifest: { id: "pet", name: "Pet", version: "1", permissions: [], contributions: [] }, installed: true, enabled: true };
  emit({ type: "machine.plugins.result", machineId: "this-machine", revision: 1, plugins: [plugin] });
  expect(store.getState().contexts.get("local")?.machines.get("this-machine")?.plugins).toEqual([plugin]);
  local.dispose();
});
