import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSessionStore, DEFAULT_INSTALLED_PLUGINS } from "./store.js";
import { createController, LOCAL_MACHINE } from "./controller.js";
import { hasMachinePlugins, machinePlugin, resetPluginRegistry } from "../workbench/pluginRegistry.js";
import { emptyContext } from "./context.js";

/**
 * `machine.plugins.read` / `.setEnabled`, the pair the Plugin Store uses to edit a
 * plugin's enable state through. Mirrors `controller.models.test.ts`: same pending-map shape, same
 * correlation and cleanup rules, checked here for the plugin roster specifically rather than
 * assumed from the models suite passing.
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

function harness(options: { fsTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

function machineRow(machineId: string) {
  return { machineId, name: machineId, online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" };
}

/** Every `machine.plugins.read` this engine has been handed, oldest first. */
function pluginReads(engine: ReturnType<typeof makeEngine>) {
  return (engine.send.mock.calls as unknown as any[][])
    .map((call) => call[0])
    .filter((cmd) => cmd?.type === "machine.plugins.read");
}

/** A connected store holding `ids` as ordinary (non-local) online machines. */
function seedConnected(store: ReturnType<typeof createSessionStore>, ...ids: string[]) {
  store.getState().setMachines(ids.map(machineRow));
  store.getState().setConnection("connected");
}

const ASSET_STUDIO_MANIFEST = {
  id: "cadre.asset-studio",
  name: "Asset Studio",
  version: "0.1.0",
  permissions: ["network", "storage"] as const,
  contributions: [
    { kind: "editor" as const, id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js" },
  ],
};

describe("controller machine.plugins.config", () => {
  it("reads a plugin's settings over the config command and resolves on the matching result", async () => {
    const { engine, controller, sent, store } = harness();
    seedConnected(store, LOCAL_MACHINE.machineId);
    const pending = controller.readPluginConfig(LOCAL_MACHINE.machineId, "cadre.asset-studio");
    const command = sent();
    expect(command).toMatchObject({ type: "machine.plugins.config.read", machineId: LOCAL_MACHINE.machineId, pluginId: "cadre.asset-studio" });
    engine.emit({
      type: "machine.plugins.config.result",
      machineId: LOCAL_MACHINE.machineId,
      pluginId: "cadre.asset-studio",
      requestId: command.requestId,
      values: { provider: "openai-compatible", model: "gpt-image-1" },
      secretsSet: ["apiKey"],
    });
    await expect(pending).resolves.toEqual({ values: { provider: "openai-compatible", model: "gpt-image-1" }, secretsSet: ["apiKey"] });
  });

  it("carries the values the daemon detected for a setting (#1384)", async () => {
    const { engine, controller, sent, store } = harness();
    seedConnected(store, LOCAL_MACHINE.machineId);
    const pending = controller.readPluginConfig(LOCAL_MACHINE.machineId, "cadre.ui-studio");
    const godot = "C:\\Users\\ann\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GodotEngine.GodotEngine_x\\Godot_v4.7-stable_win64.exe";
    engine.emit({
      type: "machine.plugins.config.result",
      machineId: LOCAL_MACHINE.machineId,
      pluginId: "cadre.ui-studio",
      requestId: sent().requestId,
      values: {},
      secretsSet: [],
      detected: { godotPath: [godot] },
    });
    await expect(pending).resolves.toEqual({ values: {}, secretsSet: [], detected: { godotPath: [godot] } });
  });

  it("writes values and secrets as one command, and rejects on the daemon's refusal", async () => {
    const { engine, controller, sent, store } = harness();
    seedConnected(store, LOCAL_MACHINE.machineId);
    const pending = controller.writePluginConfig(LOCAL_MACHINE.machineId, "cadre.asset-studio", { model: "m" }, { apiKey: "sk-1", other: null });
    const command = sent();
    expect(command).toMatchObject({
      type: "machine.plugins.config.write",
      machineId: LOCAL_MACHINE.machineId,
      pluginId: "cadre.asset-studio",
      values: { model: "m" },
      secrets: { apiKey: "sk-1", other: null },
    });
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-09-03T00:00:00.000Z",
      requestId: command.requestId,
      event: { kind: "error", data: { message: "only the machine's owner can change a plugin's settings" } },
    });
    await expect(pending).rejects.toThrow(/owner/);
  });

  it("rejects a config result that names another plugin", async () => {
    const { engine, controller, sent, store } = harness();
    seedConnected(store, LOCAL_MACHINE.machineId);
    const pending = controller.readPluginConfig(LOCAL_MACHINE.machineId, "cadre.asset-studio");
    engine.emit({
      type: "machine.plugins.config.result",
      machineId: LOCAL_MACHINE.machineId,
      pluginId: "cadre.desktop-pet",
      requestId: sent().requestId,
      values: {},
      secretsSet: [],
    });
    await expect(pending).rejects.toThrow(/desktop-pet/);
  });
});

describe("controller machine.plugins", () => {
  /**
   * The plugin system's v1 fence was here: a relay context refused every plugin command before it
   * reached the transport. The fence is down -- the daemon answers these under the caller's share
   * role and the transport addresses them by machine -- so a relay context asks like a local one.
   */
  it("asks a remote machine for its roster and its settings in a relay context", async () => {
    const { controller, engine, store } = harness();
    store.getState().upsertContext(emptyContext("relay", "relay-1"));
    store.getState().setActiveScope({ contextId: "relay-1" });
    store.getState().setMachines([machineRow("m-1")]);
    store.getState().setConnection("connected");

    // The roster subscription asked on its own the moment the machine was online and connected.
    const automatic = pluginReads(engine);
    expect(automatic.map((cmd) => cmd.machineId)).toEqual(["m-1"]);

    const write = controller.setMachinePluginEnabled("m-1", "cadre.asset-studio", true);
    const cmd = engine.send.mock.calls.map((call: unknown[]) => call[0] as any).find((c) => c.type === "machine.plugins.setEnabled");
    expect(cmd).toMatchObject({ machineId: "m-1", pluginId: "cadre.asset-studio", enabled: true });
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: cmd.requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await expect(write).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }], broken: [], unreadable: [], installing: [] });
    expect(store.getState().machines.get("m-1")!.plugins).toEqual([{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }]);
  });


  it("reads a machine's plugin roster over the command and resolves on the matching result", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.readMachinePlugins("m-1");
    const cmd = sent();
    expect(cmd.type).toBe("machine.plugins.read");
    expect(cmd.machineId).toBe("m-1");
    expect(typeof cmd.requestId).toBe("string");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: cmd.requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    // No `broken` on the wire -- a daemon that predates the package loader -- reads as none broken.
    await expect(p).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }], broken: [], unreadable: [], installing: [] });
  });

  it("carries the directories the daemon could not load onto the machine row, and none when the result omits them", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    // Root-relative, as the daemon reports it: the roster never carries an absolute path.
    const broken = [{ directory: "sprite-tools/0.4.0", reason: "manifest.json: invalid JSON at line 3" }];

    const read = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
      broken,
    });
    await expect(read).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }], broken, unreadable: [], installing: [] });
    expect(store.getState().machines.get("m-1")!.pluginsBroken).toEqual(broken);

    // The next result names nothing broken: the row says so rather than keeping the old list.
    const again = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    await again;
    expect(store.getState().machines.get("m-1")!.pluginsBroken).toEqual([]);
  });

  /**
   * The reader's half, riding the same result as the daemon's: what the tolerant decoder could not
   * read reaches the machine row beside `pluginsBroken`, and -- the case that proves it is state and
   * not a leak -- is cleared by a later roster that could be read whole, rather than lingering as a
   * card for a package that has since been fixed.
   */
  it("carries the entries the reader could not read onto the machine row, and clears them when a later read is clean", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    const unreadable = [{ pluginId: "cadre.timeline", name: "Timeline", reason: "unknown-contribution" as const }];

    const read = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
      unreadable,
    });
    await expect(read).resolves.toMatchObject({ unreadable });
    expect(store.getState().machines.get("m-1")!.pluginsUnreadable).toEqual(unreadable);

    const again = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    await again;
    expect(store.getState().machines.get("m-1")!.pluginsUnreadable).toEqual([]);
  });

  /**
   * The package layer: files on a machine, which is a different question from upstream's app-wide
   * `installedPlugins` record and from the daemon's per-machine enable bit. Only the shape of what
   * goes on the wire is checked here -- what the Store does with the answer is the Store's test.
   */
  describe("install and uninstall", () => {
    it("sends an archive path as the install source and resolves with the roster afterwards", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const install = controller.installMachinePlugin("m-1", { kind: "path", path: "C:\\Users\\ann\\hello-frame-1.0.0.tgz" });
      const cmd = sent();
      expect(cmd).toMatchObject({
        type: "machine.plugins.install",
        machineId: "m-1",
        source: { kind: "path", path: "C:\\Users\\ann\\hello-frame-1.0.0.tgz" },
      });
      expect(typeof cmd.requestId).toBe("string");
      engine.emit({
        type: "machine.plugins.result",
        machineId: "m-1",
        requestId: cmd.requestId,
        plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
      });
      await expect(install).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }], broken: [], unreadable: [], installing: [] });
    });

    it("sends a URL install with the URL as typed, userinfo and query included", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const url = "https://dee:secret@example.com/hello-frame-1.0.0.tgz?token=abc";
      const install = controller.installMachinePlugin("m-1", { kind: "url", url });
      expect(sent()).toMatchObject({ type: "machine.plugins.install", machineId: "m-1", source: { kind: "url", url } });
      engine.emit({ type: "machine.plugins.result", machineId: "m-1", requestId: sent().requestId, plugins: [] });
      await expect(install).resolves.toMatchObject({ plugins: [] });
    });

    /**
     * The 15-minute deadline is the point of this one. An install downloads and unpacks on the
     * *daemon's* link, so a client running on `fsTimeoutMs` would reject a healthy install as a
     * timeout: at the ordinary deadline the promise is still pending, and it only rejects at its own.
     */
    it("waits far longer than an ordinary file read before giving up on an install", async () => {
      vi.useFakeTimers();
      try {
        const { controller, store } = harness({ fsTimeoutMs: 1_000 });
        store.getState().setMachines([machineRow("m-1")]);
        const install = controller.installMachinePlugin("m-1", { kind: "url", url: "https://example.com/p.tgz" });
        const settled = vi.fn();
        void install.then(settled, settled);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(settled).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await expect(install).rejects.toThrow(/machine\.plugins\.install m-1 timeout/);
      } finally {
        vi.useRealTimers();
      }
    });

    /** The daemon's refusal is the correlator's rejection, never a resolve with the old roster. */
    it("rejects an install the daemon refused rather than swallowing it", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const install = controller.installMachinePlugin("m-1", { kind: "path", path: "/tmp/p.tgz" });
      engine.emit({
        type: "session.event",
        sessionId: "vcs",
        seq: -1,
        ts: "2026-09-09T00:00:00.000Z",
        requestId: sent().requestId,
        event: { kind: "error", data: { message: "only the machine's owner can install a plugin" } },
      });
      await expect(install).rejects.toThrow(/only the machine's owner can install a plugin/);
    });

    it("uninstalls by plugin id, naming nothing else", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const gone = controller.uninstallMachinePlugin("m-1", { pluginId: "hello-frame" });
      const cmd = sent();
      expect(cmd).toMatchObject({ type: "machine.plugins.uninstall", machineId: "m-1", pluginId: "hello-frame" });
      // Exactly one of the two, which is the command's own rule: an explicit `directory: undefined`
      // would serialise as `null` and fail the daemon's parse.
      expect("directory" in cmd).toBe(false);
      engine.emit({ type: "machine.plugins.result", machineId: "m-1", requestId: cmd.requestId, plugins: [] });
      await expect(gone).resolves.toEqual({ plugins: [], broken: [], unreadable: [], installing: [] });
    });

    /** How a *Not loaded* row is removed: it has no id to name it by, only its root-relative directory. */
    it("uninstalls by root-relative directory, naming nothing else", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const gone = controller.uninstallMachinePlugin("m-1", { directory: "hello-frame/1.0.0" });
      const cmd = sent();
      expect(cmd).toMatchObject({ type: "machine.plugins.uninstall", machineId: "m-1", directory: "hello-frame/1.0.0" });
      expect("pluginId" in cmd).toBe(false);
      engine.emit({ type: "machine.plugins.result", machineId: "m-1", requestId: cmd.requestId, plugins: [] });
      await expect(gone).resolves.toMatchObject({ plugins: [] });
    });

    it("rejects an uninstall the daemon refused rather than swallowing it", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const gone = controller.uninstallMachinePlugin("m-1", { directory: "hello-frame/1.0.0" });
      engine.emit({
        type: "session.event",
        sessionId: "vcs",
        seq: -1,
        ts: "2026-09-09T00:00:00.000Z",
        requestId: sent().requestId,
        event: { kind: "error", data: { message: "hello-frame/1.0.0 is a recorded install; uninstall it by id instead" } },
      });
      await expect(gone).rejects.toThrow(/uninstall it by id instead/);
    });

    /**
     * `installing` lands on the row, and leaves it again. A spinner that outlived its install would
     * be a plugin no one could ever act on again, so the *second* half is the half worth checking.
     */
    it("carries the ids with an install in flight onto the machine row, and clears them", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);

      const read = controller.readMachinePlugins("m-1");
      engine.emit({
        type: "machine.plugins.result",
        machineId: "m-1",
        requestId: sent().requestId,
        plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
        installing: ["hello-frame"],
      });
      await expect(read).resolves.toMatchObject({ installing: ["hello-frame"] });
      expect(store.getState().machines.get("m-1")!.pluginsInstalling).toEqual(["hello-frame"]);

      const again = controller.readMachinePlugins("m-1");
      engine.emit({
        type: "machine.plugins.result",
        machineId: "m-1",
        requestId: sent().requestId,
        plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
      });
      await again;
      expect(store.getState().machines.get("m-1")!.pluginsInstalling).toEqual([]);
    });

    /**
     * And it goes away with the roster. A connection that drops mid-install would otherwise leave a
     * spinner turning against an install nothing can report the end of.
     */
    it("strips the installing ids when the machine's plugins are cleared", async () => {
      const { controller, engine, sent, store } = harness();
      store.getState().setMachines([machineRow("m-1")]);
      const read = controller.readMachinePlugins("m-1");
      engine.emit({
        type: "machine.plugins.result",
        machineId: "m-1",
        requestId: sent().requestId,
        plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
        installing: ["hello-frame"],
      });
      await read;

      store.getState().clearMachinePlugins("m-1");
      expect("pluginsInstalling" in store.getState().machines.get("m-1")!).toBe(false);

      // The same is true of the whole-connection clear, which is the path a disconnect takes.
      const second = controller.readMachinePlugins("m-1");
      engine.emit({
        type: "machine.plugins.result",
        machineId: "m-1",
        requestId: sent().requestId,
        plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
        installing: ["hello-frame"],
      });
      await second;
      store.getState().clearAllMachinePlugins();
      expect("pluginsInstalling" in store.getState().machines.get("m-1")!).toBe(false);
    });
  });

  it("seeds the app-wide installed set from the first roster, and never again", async () => {
    // A store reads the document the last test's store wrote; this one must start unrecorded.
    globalThis.localStorage?.removeItem("cadre.settings");
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    expect(store.getState().installedPlugins).toBeUndefined();
    let p = controller.readMachinePlugins("m-1");
    engine.emit({ type: "machine.plugins.result", machineId: "m-1", requestId: sent().requestId, revision: 1,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }, { manifest: { ...ASSET_STUDIO_MANIFEST, id: "other" }, enabled: false }] });
    await p;
    // What the machine had enabled, after the fresh-install defaults (#752).
    expect(store.getState().installedPlugins).toEqual([...DEFAULT_INSTALLED_PLUGINS, "cadre.asset-studio"]);
    // A later roster with more enabled does not widen the recorded answer: that is the Store's job now.
    p = controller.readMachinePlugins("m-1");
    engine.emit({ type: "machine.plugins.result", machineId: "m-1", requestId: sent().requestId, revision: 2,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }, { manifest: { ...ASSET_STUDIO_MANIFEST, id: "other" }, enabled: true }] });
    await p;
    expect(store.getState().installedPlugins).toEqual([...DEFAULT_INSTALLED_PLUGINS, "cadre.asset-studio"]);
  });

  it("writes the answer onto the machine's roster row, so the session header can see it turn on", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);

    const p = controller.setMachinePluginEnabled("m-1", "cadre.asset-studio", true);
    const cmd = sent();
    expect(cmd.type).toBe("machine.plugins.setEnabled");
    expect(cmd.machineId).toBe("m-1");
    expect(cmd.pluginId).toBe("cadre.asset-studio");
    expect(cmd.enabled).toBe(true);
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: cmd.requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await p;

    expect(store.getState().machines.get("m-1")!.plugins).toEqual([
      { manifest: ASSET_STUDIO_MANIFEST, enabled: true },
    ]);
    // Only the machine that answered is updated.
    expect("plugins" in store.getState().machines.get("m-2")!).toBe(false);
  });

  it("applies an unsolicited roster broadcast from another local window", () => {
    const { engine, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);

    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-2",
      revision: 4,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });

    expect(store.getState().machines.get("m-2")!.plugins).toEqual([
      { manifest: ASSET_STUDIO_MANIFEST, enabled: false },
    ]);
    expect(machinePlugin("m-2", "cadre.asset-studio")?.enabled).toBe(false);
    expect("plugins" in store.getState().machines.get("m-1")!).toBe(false);
  });

  it("forgets store and workbench plugin authority when the connection is disconnected", async () => {
    const { controller, engine, store } = harness();
    store.getState().upsertContext(emptyContext("relay", "relay-1"));
    store.getState().setActiveScope({ contextId: "relay-1" });
    store.getState().setMachines([machineRow("m-1")]);
    store.getState().setConnection("connected");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 1,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    expect(store.getState().machines.get("m-1")?.plugins).toHaveLength(1);
    expect(hasMachinePlugins("m-1")).toBe(true);

    await controller.disconnect();

    expect(store.getState().machines.has("m-1")).toBe(true);
    expect("plugins" in store.getState().machines.get("m-1")!).toBe(false);
    expect(hasMachinePlugins("m-1")).toBe(false);
  });

  it("orders another window's broadcast against this window's in-flight write by daemon revision", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    const write = controller.setMachinePluginEnabled("m-1", "cadre.asset-studio", true);
    const requestId = sent().requestId;

    // Another window's older write is delivered first. Its global revision, not this controller's
    // local issue counter, is the only order that can compare these two operations.
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 6,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 7,
      requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });

    await write;
    expect(machinePlugin("m-1", "cadre.asset-studio")?.enabled).toBe(true);

    // A delayed copy of the older broadcast cannot roll the final roster back.
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 6,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    expect(machinePlugin("m-1", "cadre.asset-studio")?.enabled).toBe(true);
  });

  it("accepts revision zero after reconnecting to a restarted daemon", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);

    const beforeRestart = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 7,
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await beforeRestart;
    expect(machinePlugin("m-1", "cadre.asset-studio")?.enabled).toBe(true);

    await controller.disconnect();
    store.getState().setMachines([machineRow("m-1")]);
    store.getState().setConnection("connected");

    const afterRestart = controller.readMachinePlugins("m-1");
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 0,
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    await afterRestart;

    expect(machinePlugin("m-1", "cadre.asset-studio")?.enabled).toBe(false);
    expect(store.getState().machines.get("m-1")!.plugins).toEqual([
      { manifest: ASSET_STUDIO_MANIFEST, enabled: false },
    ]);
  });

  it("rejects a correlated roster that names a different machine", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);
    const read = controller.readMachinePlugins("m-1");

    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-2",
      requestId: sent().requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });

    await expect(read).rejects.toThrow(/named m-2, expected m-1/);
    expect("plugins" in store.getState().machines.get("m-1")!).toBe(false);
    expect("plugins" in store.getState().machines.get("m-2")!).toBe(false);
  });

  it("does not let a read that lands late overwrite a newer write", async () => {
    const { controller, engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    const requestIdOf = (index: number) => (engine.send.mock.calls[index] as unknown as any[])[0].requestId;

    const read = controller.readMachinePlugins("m-1");
    const write = controller.setMachinePluginEnabled("m-1", "cadre.asset-studio", true);

    engine.emit({
      type: "machine.plugins.result",
      requestId: requestIdOf(1),
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    engine.emit({
      type: "machine.plugins.result",
      requestId: requestIdOf(0),
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    await Promise.all([read, write]);

    expect(store.getState().machines.get("m-1")!.plugins).toEqual([
      { manifest: ASSET_STUDIO_MANIFEST, enabled: true },
    ]);
    await expect(read).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }], broken: [], unreadable: [], installing: [] });
  });

  it("leaves the roster alone when a result answers nothing this client asked", async () => {
    const { engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    engine.emit({ type: "machine.plugins.result", requestId: "not-ours", plugins: [] });
    expect("plugins" in store.getState().machines.get("m-1")!).toBe(false);
  });

  it("times out rather than hanging when nothing answers", async () => {
    vi.useFakeTimers();
    try {
      const { controller } = harness({ fsTimeoutMs: 50 });
      const p = controller.readMachinePlugins("m-1");
      vi.advanceTimersByTime(100);
      await expect(p).rejects.toThrow(/machine\.plugins\.read m-1 timeout/);
    } finally { vi.useRealTimers(); }
  });

  it("rejects at once when the command could not leave", async () => {
    const { controller, engine } = harness();
    engine.send.mockReturnValue(false);
    await expect(controller.readMachinePlugins("m-1")).rejects.toThrow(/no connection/);
  });

  it("rejects with the daemon's sentence when a setEnabled is refused", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.setMachinePluginEnabled("m-1", "no-such-plugin", true);
    const requestId = sent().requestId;
    // `crates/cadred/src/plugins.rs` answers an unknown id, or a non-owner write, with an error on
    // the `vcs` sentinel carrying the command's id rather than a result.
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-08-21T00:00:00.000Z",
      requestId,
      event: { kind: "error", data: { message: "\"no-such-plugin\" is not a plugin this machine has" } },
    });
    await expect(p).rejects.toThrow(/not a plugin this machine has/);
  });

  it("does not let a refused plugins write cancel a pending folder registration", async () => {
    vi.useFakeTimers();
    try {
      const { controller, engine } = harness({ fsTimeoutMs: 50 });
      const add = controller.addDaemonProject("m-1", "/p");
      const addId = (engine.send.mock.calls.at(-1) as unknown as any[])[0].requestId;
      const write = controller.setMachinePluginEnabled("m-1", "cadre.asset-studio", true);
      const writeId = (engine.send.mock.calls.at(-1) as unknown as any[])[0].requestId;
      engine.emit({
        type: "session.event",
        sessionId: "vcs",
        seq: -1,
        ts: "",
        requestId: writeId,
        event: { kind: "error", data: { message: "owner only" } },
      });
      await expect(write).rejects.toThrow(/owner only/);
      engine.emit({
        type: "project.lifecycle",
        change: "added",
        requestId: addId,
        project: {
          projectId: "p-1",
          machineId: "m-1",
          name: "p",
          path: "/p",
          vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
          defaultRef: "main",
          health: "ok",
        },
      });
      await expect(add).resolves.toMatchObject({ projectId: "p-1" });
    } finally { vi.useRealTimers(); }
  });
});

/**
 * The roster the workbench reads is not fetched by the page that displays it -- it is fetched
 * automatically, once per machine per connection, off a store subscription. These cover the wiring
 * rather than the command: who is asked, who is *not*, and what the phase map does with an answer
 * that never comes. See `reconcileMachinePlugins` for why the trigger is the machine row.
 */
describe("controller automatic plugin roster", () => {
  beforeEach(() => {
    // Module-level state shared by every controller in the process; a roster left by the previous
    // case would make `hasMachinePlugins` answer for a machine this one never asked about.
    resetPluginRegistry();
  });

  it("waits for daemon.info.result before asking the local machine, then asks once, under the id it was told", () => {
    const { engine, store } = harness();
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    // The seed row still claims `"local"`, which is a placeholder until the daemon states its id.
    expect(pluginReads(engine)).toHaveLength(0);

    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });

    const reads = pluginReads(engine);
    expect(reads).toHaveLength(1);
    expect(reads[0].machineId).toBe("m-local");
  });

  it("asks under the seed id when the daemon is too old to state one, on the result that settles it", () => {
    const { engine, store } = harness();
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    expect(pluginReads(engine)).toHaveLength(0);

    // No `machineId`: a daemon that predates the field, whose id really is `"local"`. The row is
    // rewritten in place under the same id, so the read has to be issued by the reconciliation that
    // write triggers -- which is why the flag is set *before* it and not after.
    engine.emit({ type: "daemon.info.result", capabilities: [] });

    const reads = pluginReads(engine);
    expect(reads).toHaveLength(1);
    expect(reads[0].machineId).toBe("local");
  });

  it("asks once however many store updates and repeated results follow", async () => {
    const { engine, store } = harness();
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });
    const requestId = pluginReads(engine)[0].requestId;

    // Still `pending`: more rows, more results, more unrelated traffic.
    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });
    store.getState().setConnection("connected");
    store.getState().setMachines([{ ...LOCAL_MACHINE, machineId: "m-local" }], "local");
    expect(pluginReads(engine)).toHaveLength(1);

    engine.emit({
      type: "machine.plugins.result",
      requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await Promise.resolve();

    // And now `known`, which is just as quiet.
    store.getState().setConnection("connected");
    store.getState().setMachines([{ ...LOCAL_MACHINE, machineId: "m-local" }], "local");
    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });
    expect(pluginReads(engine)).toHaveLength(1);
    expect(machinePlugin("m-local", "cadre.asset-studio")?.enabled).toBe(true);
  });

  it("hands an explicit read the request already in flight rather than issuing a second", async () => {
    const { controller, engine, store } = harness();
    seedConnected(store, "m-1");
    expect(pluginReads(engine)).toHaveLength(1);

    const explicit = controller.readMachinePlugins("m-1");
    expect(pluginReads(engine)).toHaveLength(1);

    engine.emit({
      type: "machine.plugins.result",
      requestId: pluginReads(engine)[0].requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    await expect(explicit).resolves.toEqual({ plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }], broken: [], unreadable: [], installing: [] });

    // A roster already known is still re-read on demand: Settings asking again is a refresh.
    void controller.readMachinePlugins("m-1").catch(() => {});
    expect(pluginReads(engine)).toHaveLength(2);
  });

  it("holds a timed-out read as failed rather than re-asking on every store update, and re-asks when the machine returns", async () => {
    vi.useFakeTimers();
    try {
      const { engine, store } = harness({ fsTimeoutMs: 50 });
      seedConnected(store, "m-1");
      expect(pluginReads(engine)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(100);
      // Fifty notifications is what a transcript looks like; none of them may become a command.
      for (let i = 0; i < 50; i++) store.getState().setConnection("connected");
      expect(pluginReads(engine)).toHaveLength(1);

      // The machine going away forgets the failure, and its return is the edge that asks again.
      store.getState().setMachines([{ ...machineRow("m-1"), online: false }]);
      expect(pluginReads(engine)).toHaveLength(1);
      store.getState().setMachines([machineRow("m-1")]);
      expect(pluginReads(engine)).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not storm when the command cannot leave, and asks again on the next connection", async () => {
    const { controller, engine, store } = harness();
    engine.send.mockReturnValue(false);
    seedConnected(store, "m-1");
    expect(pluginReads(engine)).toHaveLength(1);

    await Promise.resolve();
    for (let i = 0; i < 50; i++) store.getState().setConnection("connected");
    expect(pluginReads(engine)).toHaveLength(1);

    // A deliberate disconnect forgets every roster and every failure, so the redial starts clean.
    engine.send.mockReturnValue(true);
    await controller.disconnect();
    expect(pluginReads(engine)).toHaveLength(1);
    seedConnected(store, "m-1");
    expect(pluginReads(engine)).toHaveLength(2);
  });

  it("does not re-read a known roster on the socket being disconnected, then reads once on reconnect", async () => {
    const { controller, engine, store } = harness();
    seedConnected(store, "m-1");
    const first = pluginReads(engine)[0];
    engine.emit({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: first.requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await Promise.resolve();
    expect(hasMachinePlugins("m-1")).toBe(true);

    await controller.disconnect();

    expect(pluginReads(engine)).toHaveLength(1);
    expect(hasMachinePlugins("m-1")).toBe(false);
    seedConnected(store, "m-1");
    expect(pluginReads(engine)).toHaveLength(2);
  });

  it("forgets the local daemon's settled id on a disconnect, so the redial waits for daemon.info again", async () => {
    const { controller, engine, store } = harness();
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });
    expect(pluginReads(engine)).toHaveLength(1);

    await controller.disconnect();

    // The redial seeds the placeholder row again. Nothing may be asked under it: the id this
    // connection will report has not been stated yet, and the last one belonged to the socket
    // that was handed back.
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    expect(pluginReads(engine)).toHaveLength(1);

    engine.emit({ type: "daemon.info.result", machineId: "m-local", capabilities: [] });
    const reads = pluginReads(engine);
    expect(reads).toHaveLength(2);
    expect(reads[1].machineId).toBe("m-local");
  });

  it("holds a refused read as failed too, without re-asking", async () => {
    const { engine, store } = harness();
    seedConnected(store, "m-1");
    const requestId = pluginReads(engine)[0].requestId;
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-08-21T00:00:00.000Z",
      requestId,
      event: { kind: "error", data: { message: "plugins are not available on this machine" } },
    });
    await Promise.resolve();

    for (let i = 0; i < 50; i++) store.getState().setConnection("connected");
    expect(pluginReads(engine)).toHaveLength(1);
    expect(hasMachinePlugins("m-1")).toBe(false);
  });

  it("reads each machine on its own and settles both into the store and the workbench registry", async () => {
    const { engine, store } = harness();
    seedConnected(store, "m-1", "m-2");

    const reads = pluginReads(engine);
    expect(reads.map((cmd) => cmd.machineId)).toEqual(["m-1", "m-2"]);

    engine.emit({
      type: "machine.plugins.result",
      requestId: reads[1].requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }],
    });
    engine.emit({
      type: "machine.plugins.result",
      requestId: reads[0].requestId,
      plugins: [{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }],
    });
    await Promise.resolve();

    expect(store.getState().machines.get("m-1")!.plugins).toEqual([{ manifest: ASSET_STUDIO_MANIFEST, enabled: true }]);
    expect(store.getState().machines.get("m-2")!.plugins).toEqual([{ manifest: ASSET_STUDIO_MANIFEST, enabled: false }]);
    expect(machinePlugin("m-1", "cadre.asset-studio")?.enabled).toBe(true);
    expect(machinePlugin("m-2", "cadre.asset-studio")?.enabled).toBe(false);

    // Both are `known`, so neither is asked again by the flood of updates the results themselves made.
    expect(pluginReads(engine)).toHaveLength(2);
  });
});

describe("toggling a provider plugin", () => {
  const infoAsks = (engine: ReturnType<typeof makeEngine>) =>
    (engine.send.mock.calls as unknown as any[][]).filter((call) => call[0]?.type === "daemon.info").length;

  const plugin = (id: string, enabled: boolean) => ({ manifest: { ...ASSET_STUDIO_MANIFEST, id }, enabled });
  const ON = [plugin("cadre.claude", true), plugin("cadre.codex", true), plugin("cadre.asset-studio", true)];

  it("retains the loaded roster when a provider toggle refreshes daemon info", () => {
    const { engine, store } = harness();
    store.getState().setMachines([{ ...LOCAL_MACHINE }], "local");
    store.getState().setConnection("connected");
    engine.emit({ type: "daemon.info.result", machineId: "local", capabilities: ["claude", "codex"] });
    const plugins = [plugin("cadre.claude", true), plugin("cadre.codex", false)];
    engine.emit({ type: "machine.plugins.result", machineId: "local", revision: 1, requestId: pluginReads(engine)[0].requestId, plugins });
    engine.emit({ type: "daemon.info.result", machineId: "local", capabilities: ["claude"], unavailable: [{ vendor: "codex", reason: "Disabled" }] });
    expect(store.getState().machines.get("local")?.plugins).toEqual(plugins);
    expect(store.getState().machines.get("local")?.capabilities).toEqual(["claude"]);
    engine.emit({ type: "daemon.info.result", machineId: "local", capabilities: ["claude", "codex"] });
    expect(store.getState().machines.get("local")?.plugins).toEqual(plugins);
    expect(store.getState().machines.get("local")?.unavailable).toBeUndefined();
  });

  /**
   * How many `daemon.info` asks one roster broadcast causes, on a window that already held `ON`. The
   * broadcast is uncorrelated -- the copy every window receives when *any* of them, the CLI or a
   * collaborator changes the roster -- which is the case a toggle-site re-ask would have missed.
   */
  // `null` for "no roster held yet", not `undefined`: an explicit `undefined` would take the default.
  function broadcast(after: ReturnType<typeof plugin>[], relay = false, held: ReturnType<typeof plugin>[] | null = ON) {
    const { engine, store } = harness();
    if (relay) {
      store.getState().upsertContext(emptyContext("relay", "relay-1"));
      store.getState().setActiveScope({ contextId: "relay-1" });
    }
    seedConnected(store, LOCAL_MACHINE.machineId);
    if (held !== null) store.getState().setMachinePlugins(LOCAL_MACHINE.machineId, held as any);
    const before = infoAsks(engine);
    engine.emit({ type: "machine.plugins.result", machineId: LOCAL_MACHINE.machineId, plugins: after });
    return infoAsks(engine) - before;
  }

  /**
   * The pickers read what a machine can run from `daemon.info`, so a roster turning Claude off has
   * to re-ask it -- otherwise Claude stays offered until the next reconnect and every pick of it is
   * refused.
   */
  it("re-asks the local daemon what it can run when a provider is switched, in any window", () => {
    expect(broadcast([plugin("cadre.claude", false), plugin("cadre.codex", true), plugin("cadre.asset-studio", true)])).toBe(1);
    // Another plugin's switch, or the same roster again, changes nothing a picker reads.
    expect(broadcast([plugin("cadre.claude", true), plugin("cadre.codex", true), plugin("cadre.asset-studio", false)])).toBe(0);
    expect(broadcast(ON)).toBe(0);
    // A relay machine's capabilities come with its hello; `daemon.info` is the local daemon's.
    expect(broadcast([plugin("cadre.claude", false), plugin("cadre.codex", true)], true)).toBe(0);
  });

  /**
   * A window's first roster has nothing to compare with, and the connect's own `daemon.info` may
   * predate somebody turning a provider off -- so a first roster with a provider off re-asks, and one
   * with every provider on (or none at all, from a daemon older than provider plugins) does not.
   */
  it("re-asks on a window's first roster only when it has a provider off", () => {
    expect(broadcast([plugin("cadre.claude", false), plugin("cadre.codex", true)], false, null)).toBe(1);
    expect(broadcast(ON, false, null)).toBe(0);
    expect(broadcast([plugin("cadre.asset-studio", false)], false, null)).toBe(0);
  });
});
