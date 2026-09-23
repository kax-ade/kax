import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../../engine/engine.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { createLocalPluginController, routePluginControllerByMachine } from "./localPluginController.js";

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
    await local.controller.setMachinePluginEnabled("this-machine", "desktop-pet", false);
    expect(engine.connect).toHaveBeenCalledWith(store.getState().daemonUrl, expect.any(Object));
    expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({ type: "machine.plugins.setEnabled", machineId: "this-machine", enabled: false }));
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
  const plugin = { manifest: { id: "pet", name: "Pet", version: "1", permissions: [], contributions: [] }, enabled: false };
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
  const plugin = { manifest: { id: "pet", name: "Pet", version: "1", permissions: [], contributions: [] }, enabled: true };
  emit({ type: "machine.plugins.result", machineId: "this-machine", revision: 1, plugins: [plugin] });
  expect(store.getState().contexts.get("local")?.machines.get("this-machine")?.plugins).toEqual([plugin]);
  local.dispose();
});

/**
 * The dispatcher the Plugin Store holds, which is what lets one page be about any machine.
 *
 * The `undefined` case is not a degenerate one: it is the window between the page mounting and the
 * bridge's `daemon.info` landing. Routing to the bridge there would hand it an id it has not
 * claimed yet and `requireLocal` would refuse the command, so "not this box *yet*" has to mean the
 * workspace's controller -- the same answer as "not this box at all".
 */
describe("routePluginControllerByMachine", () => {
  function controllers() {
    const make = () => ({
      readMachinePlugins: vi.fn(async () => ({ plugins: [] })),
      setMachinePluginEnabled: vi.fn(async () => ({ plugins: [] })),
      readMachineNode: vi.fn(async () => ({})),
      readPluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
      writePluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    }) as unknown as Controller;
    return { base: make(), local: make() };
  }

  it("sends this box's commands to the bridge and every other machine's to the workspace", async () => {
    const { base, local } = controllers();
    const routed = routePluginControllerByMachine(base, local, () => "this-machine");

    await routed.readMachinePlugins("this-machine");
    await routed.setMachinePluginEnabled("this-machine", "pet", true);
    await routed.readMachineNode("this-machine");
    await routed.readPluginConfig("this-machine", "pet");
    await routed.writePluginConfig("this-machine", "pet", {});
    expect(local.readMachinePlugins).toHaveBeenCalledWith("this-machine");
    expect(local.setMachinePluginEnabled).toHaveBeenCalledWith("this-machine", "pet", true);
    expect(local.readMachineNode).toHaveBeenCalledWith("this-machine");
    expect(local.readPluginConfig).toHaveBeenCalledWith("this-machine", "pet");
    expect(local.writePluginConfig).toHaveBeenCalledWith("this-machine", "pet", {}, undefined);
    for (const method of ["readMachinePlugins", "setMachinePluginEnabled", "readMachineNode", "readPluginConfig", "writePluginConfig"] as const) {
      expect(base[method]).not.toHaveBeenCalled();
    }

    await routed.readMachinePlugins("machine-studio");
    await routed.setMachinePluginEnabled("machine-studio", "pet", false);
    expect(base.readMachinePlugins).toHaveBeenCalledWith("machine-studio");
    expect(base.setMachinePluginEnabled).toHaveBeenCalledWith("machine-studio", "pet", false);
    expect(local.readMachinePlugins).toHaveBeenCalledTimes(1);
  });

  it("sends everything to the workspace before the bridge has claimed an id", async () => {
    const { base, local } = controllers();
    const routed = routePluginControllerByMachine(base, local, () => undefined);
    await routed.readMachinePlugins("this-machine");
    expect(base.readMachinePlugins).toHaveBeenCalledWith("this-machine");
    expect(local.readMachinePlugins).not.toHaveBeenCalled();
  });
});
