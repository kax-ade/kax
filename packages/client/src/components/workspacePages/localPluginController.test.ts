import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine, EngineBinaryFrame } from "../../engine/engine.js";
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
      else if (command.type === "machine.plugins.install") emit({ type: "machine.plugins.result", requestId, machineId: "this-machine", plugins: [], installed: { pluginId: "someone.hello", version: "1.0.0" } });
      else if (command.type === "machine.plugins.uninstall") emit({ type: "machine.plugins.result", requestId, machineId: "this-machine", plugins: [], broken: [{ directory: "stale/1.0.0", reason: "no manifest.json" }] });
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
    await local.controller.setMachinePluginEnabled("this-machine", "cadre.desktop-pet", false, "0.2.0");
    expect(engine.connect).toHaveBeenCalledWith(store.getState().daemonUrl, expect.any(Object));
    // Including the version the answer was about: the daemon refuses a stale one, so it has to
    // reach the wire rather than being dropped by the local connection's own builder.
    expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({
      type: "machine.plugins.setEnabled",
      machineId: "this-machine",
      enabled: false,
      answering: "0.2.0",
    }));
    expect(base.switchContext).not.toHaveBeenCalled();
    expect(store.getState().active).toEqual(active);
    await expect(local.controller.setMachinePluginEnabled("remote", "cadre.desktop-pet", true, "0.2.0")).rejects.toThrow("this machine");
    local.dispose();
    expect(engine.disconnect).toHaveBeenCalled();
  });

  /*
    A shared workspace's Store reaches this box through this connection only, so the package verbs
    have to travel it too -- a missing one falls through to the workspace controller, which cannot
    route a command for this machine at all.
  */
  it("adds and deletes packages on this box, answering in the controller's snapshot shape", async () => {
    const { engine, local } = harness();
    await local.load();
    const added = await local.controller.installMachinePlugin("this-machine", { kind: "url", url: "https://example.com/hello.tgz" });
    expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({
      type: "machine.plugins.install", machineId: "this-machine", source: { kind: "url", url: "https://example.com/hello.tgz" }, requestId: expect.any(String),
    }));
    // The id the Store records app-wide is the daemon's own answer, carried through unchanged.
    expect(added).toMatchObject({ plugins: [], broken: [], installing: [], installed: { pluginId: "someone.hello" } });
    const removed = await local.controller.uninstallMachinePlugin("this-machine", { directory: "stale/1.0.0" });
    const sent = engine.send.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(sent).toMatchObject({ type: "machine.plugins.uninstall", machineId: "this-machine", directory: "stale/1.0.0" });
    expect(sent).not.toHaveProperty("pluginId");
    expect(removed.broken).toEqual([{ directory: "stale/1.0.0", reason: "no manifest.json" }]);
    await expect(local.controller.installMachinePlugin("remote", { kind: "path", path: "/x.tgz" })).rejects.toThrow("this machine");
    local.dispose();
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

/**
 * #1007: this box's package files travel this connection too, so a shared workspace's Store can draw
 * a local package's icon without asking a relay that may not reach this computer.
 */
it("reads this box's package files over the local connection and refuses any other machine", async () => {
  const { engine, local } = harness();
  const binary = new Set<(frame: EngineBinaryFrame) => void>();
  Object.assign(engine, {
    canReceiveBinary: () => true,
    onBinary: (handler: (frame: EngineBinaryFrame) => void) => { binary.add(handler); return () => binary.delete(handler); },
  });
  await expect(local.assets.read("this-machine", "hello", "icon.svg")).rejects.toThrow("this machine");
  await local.load();
  const send = engine.send.getMockImplementation()!;
  engine.send.mockImplementation((command: ClientCommandMsg) => {
    if (command.type !== "machine.plugins.asset.read") return send(command);
    queueMicrotask(() => {
      for (const handler of binary) handler({
        header: { type: "plugin.asset.chunk", requestId: command.requestId, machineId: "this-machine", seq: 0, final: true },
        payload: new Uint8Array([7, 8]),
      } as unknown as EngineBinaryFrame);
    });
    return true;
  });
  expect(await local.assets.read("this-machine", "hello", "icon.svg")).toEqual(new Uint8Array([7, 8]));
  expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({ type: "machine.plugins.asset.read", machineId: "this-machine", pluginId: "hello", path: "icon.svg" }));
  await expect(local.assets.read("remote", "hello", "icon.svg")).rejects.toThrow("this machine");
  // One identity check per connection, not per read: load() already asked this one.
  expect(engine.send.mock.calls.filter(([command]) => command.type === "daemon.info")).toHaveLength(1);
  local.dispose();
  await expect(local.assets.read("this-machine", "hello", "icon.svg")).rejects.toThrow("closed");
});

/**
 * A reconnect dials `daemonUrl` afresh, and whatever answers there now stamps its chunks with the id
 * it was asked for -- so the reader's own machine check cannot tell another daemon from this one.
 * The connection has to say who it is before a byte of it is cached under this box's id.
 */
it("asks a reconnected daemon who it is before reading this box's package files from it", async () => {
  const { engine, local, emit } = harness();
  Object.assign(engine, { canReceiveBinary: () => true, onBinary: () => () => {} });
  await local.load();
  let disconnected = true;
  engine.status = () => disconnected ? "disconnected" : "connected";
  engine.connect.mockImplementation(async () => { disconnected = false; });
  engine.send.mockImplementation((command: ClientCommandMsg) => {
    if (command.type === "daemon.info") emit({ type: "daemon.info.result", machineId: "another-box", capabilities: [], startedAt: "2026-09-07T00:00:00Z" });
    return true;
  });
  await expect(local.assets.read("this-machine", "hello", "icon.svg")).rejects.toThrow("identity changed");
  expect(engine.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine.plugins.asset.read" }));
  local.dispose();
});

/**
 * While the loopback token is being read the engine still says `disconnected`; a second read in that
 * window used to start a second dial beside the first, and the first one's `daemon.info` answer then
 * "confirmed" a connection that never answered for itself.
 */
it("shares a reconnect still reading its token rather than dialling twice", async () => {
  const store = createSessionStore();
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  let status = "disconnected";
  const engine = {
    connect: vi.fn(async () => { status = "connected"; }), disconnect: vi.fn(async () => {}), status: () => status,
    onEvent: (handler: (event: DaemonEventMsg) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
    canReceiveBinary: () => true, onBinary: () => () => {},
    send: vi.fn((command: ClientCommandMsg) => {
      if (command.type === "daemon.info") {
        for (const handler of handlers) handler({ type: "daemon.info.result", machineId: "this-machine", capabilities: [], startedAt: "2026-09-07T00:00:00Z" } as unknown as DaemonEventMsg);
      }
      return true;
    }),
  };
  const tokens: Array<() => void> = [];
  const token = () => new Promise<string>((resolve) => { tokens.push(() => resolve("t")); });
  const local = createLocalPluginController(store, {} as Controller, engine as unknown as Engine, token);
  const loading = local.load();
  tokens.shift()!();
  await loading;
  status = "disconnected";
  void local.assets.read("this-machine", "hello", "a.svg").catch(() => {});
  void local.assets.read("this-machine", "hello", "b.svg").catch(() => {});
  await Promise.resolve();
  // One token lookup and one dial for both reads, not one each.
  expect(tokens).toHaveLength(1);
  tokens.shift()!();
  await vi.waitFor(() => expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({ type: "machine.plugins.asset.read", path: "b.svg" })));
  expect(engine.connect).toHaveBeenCalledTimes(2);
  local.dispose();
});

/** A shared dial is not a permanent one: a token lookup that never answers costs one deadline. */
it("dials afresh after a request timed out on a token lookup that never answered", async () => {
  vi.useFakeTimers();
  try {
    const store = createSessionStore();
    const handlers = new Set<(event: DaemonEventMsg) => void>();
    let status = "disconnected";
    const engine = {
      connect: vi.fn(async () => { status = "connected"; }), disconnect: vi.fn(async () => {}), status: () => status,
      onEvent: (handler: (event: DaemonEventMsg) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
      send: vi.fn((command: ClientCommandMsg) => {
        if (command.type === "daemon.info") {
          for (const handler of handlers) handler({ type: "daemon.info.result", machineId: "this-machine", capabilities: [], startedAt: "2026-09-07T00:00:00Z" } as unknown as DaemonEventMsg);
        }
        return true;
      }),
    };
    let lookups = 0;
    // The second lookup -- the first reconnect -- never answers; every other one does at once.
    const token = () => ++lookups === 2 ? new Promise<string>(() => {}) : Promise.resolve("t");
    const local = createLocalPluginController(store, {} as Controller, engine as unknown as Engine, token);
    await local.load();
    status = "disconnected";
    const stuck = local.load();
    const timedOut = expect(stuck).rejects.toThrow("did not respond");
    await vi.advanceTimersByTimeAsync(15_000);
    await timedOut;
    await local.load();
    expect(lookups).toBe(3);
    expect(engine.connect).toHaveBeenCalledTimes(2);
    local.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("fails a read still waiting on its reconnect when the Store closes", async () => {
  const { engine, local } = harness();
  Object.assign(engine, { canReceiveBinary: () => true, onBinary: () => () => {} });
  await local.load();
  engine.status = () => "disconnected";
  engine.connect.mockImplementation(() => new Promise<void>(() => {}));
  const read = local.assets.read("this-machine", "hello", "icon.svg");
  const rejected = expect(read).rejects.toThrow("closed");
  await Promise.resolve();
  local.dispose();
  await rejected;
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
      installMachinePlugin: vi.fn(async () => ({ plugins: [] })),
      uninstallMachinePlugin: vi.fn(async () => ({ plugins: [] })),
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
    await routed.setMachinePluginEnabled("this-machine", "pet", true, "1.0.0");
    await routed.readMachineNode("this-machine");
    await routed.readPluginConfig("this-machine", "pet");
    await routed.writePluginConfig("this-machine", "pet", {});
    await routed.installMachinePlugin("this-machine", { kind: "path", path: "/tmp/pet.tgz" });
    await routed.uninstallMachinePlugin("this-machine", { pluginId: "pet" });
    expect(local.readMachinePlugins).toHaveBeenCalledWith("this-machine");
    expect(local.setMachinePluginEnabled).toHaveBeenCalledWith("this-machine", "pet", true, "1.0.0");
    expect(local.readMachineNode).toHaveBeenCalledWith("this-machine");
    expect(local.readPluginConfig).toHaveBeenCalledWith("this-machine", "pet");
    expect(local.writePluginConfig).toHaveBeenCalledWith("this-machine", "pet", {}, undefined);
    expect(local.installMachinePlugin).toHaveBeenCalledWith("this-machine", { kind: "path", path: "/tmp/pet.tgz" });
    expect(local.uninstallMachinePlugin).toHaveBeenCalledWith("this-machine", { pluginId: "pet" });
    for (const method of ["readMachinePlugins", "setMachinePluginEnabled", "installMachinePlugin", "uninstallMachinePlugin", "readMachineNode", "readPluginConfig", "writePluginConfig"] as const) {
      expect(base[method]).not.toHaveBeenCalled();
    }

    await routed.readMachinePlugins("machine-studio");
    await routed.setMachinePluginEnabled("machine-studio", "pet", false, undefined);
    await routed.installMachinePlugin("machine-studio", { kind: "url", url: "https://example.com/p.tgz" });
    expect(base.installMachinePlugin).toHaveBeenCalledWith("machine-studio", { kind: "url", url: "https://example.com/p.tgz" });
    expect(base.readMachinePlugins).toHaveBeenCalledWith("machine-studio");
    expect(base.setMachinePluginEnabled).toHaveBeenCalledWith("machine-studio", "pet", false, undefined);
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
