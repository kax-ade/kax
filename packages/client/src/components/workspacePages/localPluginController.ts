import type { StoreApi } from "zustand/vanilla";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { createEngine, type Engine } from "../../engine/engine.js";
import type { SessionState } from "../../store/store.js";
import type { Controller, MachinePluginsSnapshot } from "../../store/controller.js";
import { localHello, resolveLoopbackToken, type LoopbackCredentials, type LoopbackTokenSource } from "../../daemon/loopbackToken.js";
import { createEnginePluginAssetSource } from "../../plugins/pluginAssetClient.js";
import type { PluginAssetSource } from "../../workbench/pluginAssets.js";

/**
 * How long an install may take on this connection: a URL install downloads on the daemon's link and
 * then unpacks, so the ordinary 15 s answer deadline would reject a healthy one as a timeout. The
 * controller's own install deadline, for the same reason (`ControllerOptions.installTimeoutMs`).
 */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** A local control connection that never replaces the workspace's session transport. */
export function createLocalPluginController(
  store: StoreApi<SessionState>,
  base: Controller,
  engine: Engine = createEngine(),
  /** Where the loopback token comes from (#746); `base` already has one, and this cannot reach it. */
  loopbackToken?: LoopbackTokenSource,
) {
  let connection: Promise<void> | undefined;
  /** The connection whose daemon has answered `daemon.info` as {@link machineId}: see `assets`. */
  let confirmed: Promise<void> | undefined;
  let machineId: string | undefined;
  let sequence = 0;
  let applied = 0;
  let revision = -1;
  let disposed = false;
  const cancel = new Set<() => void>();
  const engineAssets = createEnginePluginAssetSource(engine);
  /** {@link connection} while it has not settled yet. */
  let dialing: Promise<void> | undefined;
  /** Bumped by every dial and by {@link abandonDial}: a dial whose number is not current is stale. */
  let dialGeneration = 0;
  /**
   * The loopback connection, dialled on first use and again after it dropped.
   *
   * A dial still in progress is shared, not replaced: while the loopback token is being read the
   * engine still reports `disconnected`, and treating that as a drop would start a second dial
   * beside the first -- two connections whose answers the caller could no longer tell apart, which
   * is what let `assets` confirm one connection on the strength of the other's `daemon.info`.
   *
   * Shared, but not for ever: a request that times out still waiting on the dial abandons it
   * ({@link abandonDial}), so a token lookup that never answers costs one deadline rather than
   * every command this page makes afterwards.
   */
  function connect(): Promise<void> {
    const state = store.getState();
    if (engine.status() === "disconnected" && dialing === undefined) { connection = undefined; revision = -1; applied = 0; }
    if (connection === undefined) {
      const url = state.daemonUrl;
      /*
        The token is read before the dial so the hello can carry it - this is a plain direct dial
        of the local daemon, and the token is required by default (#746).

        Connected synchronously when there is no source to ask (a browser tab: `loopbackToken` is
        undefined), so `engine.connect` is on the wire before this function returns, exactly as it
        was when the token did not exist. With a source, the dial is deferred by that read - and
        the page may close in the meantime, so the state is re-checked before dialling rather than
        connecting to something the user has walked away from.
      */
      const generation = ++dialGeneration;
      const dial = (credentials: LoopbackCredentials | undefined) => {
        if (disposed) throw new Error("Plugin Store closed");
        // Abandoned while its token was being read: a newer dial owns the engine now.
        if (generation !== dialGeneration) throw new Error("This machine did not respond. Try again.");
        return engine.connect(url, {
          handshake: () => localHello({ userId: state.userId, name: state.name }, credentials),
          bootNonce: () => credentials?.bootNonce,
        });
      };
      const next = loopbackToken === undefined
        ? dial(undefined)
        : resolveLoopbackToken(loopbackToken, url).then(dial);
      connection = next;
      dialing = next;
      const settled = () => { if (dialing === next) dialing = undefined; };
      next.then(settled, settled);
    }
    return connection;
  }
  /** Give up on `attempt` if it is still the dial in progress, so the next caller dials afresh. */
  function abandonDial(attempt: Promise<void> | undefined) {
    // Only while the engine has not been reached: once `engine.connect` is under way the engine
    // owns the attempt, and a second dial beside it is the very thing `dialing` exists to prevent.
    if (attempt === undefined || dialing !== attempt || engine.status() !== "disconnected") return;
    dialing = undefined;
    dialGeneration += 1;
    if (connection === attempt) connection = undefined;
  }
  function request<T extends DaemonEventMsg["type"]>(command: ClientCommandMsg, type: T, timeoutMs = 15_000): Promise<Extract<DaemonEventMsg, { type: T }>> {
    if (disposed) return Promise.reject(new Error("Plugin Store closed"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const requestId = `local-plugins-${++sequence}`;
      const finish = (error?: Error, event?: DaemonEventMsg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); unsubscribe(); cancel.delete(abort);
        if (error) reject(error); else resolve(event as Extract<DaemonEventMsg, { type: T }>);
      };
      const abort = () => finish(new Error("Plugin Store closed"));
      const unsubscribe = engine.onEvent((event) => {
        if (type === "daemon.info.result" && event.type === type) { finish(undefined, event); return; }
        if (!("requestId" in event) || event.requestId !== requestId) return;
        if (event.type === "session.event" && event.event.kind === "error") finish(new Error(String((event.event.data as { message?: unknown }).message ?? "The daemon refused the change.")));
        else if (event.type === type) finish(undefined, event);
      });
      let used: Promise<void> | undefined;
      const timer = setTimeout(() => {
        abandonDial(used);
        finish(new Error("This machine did not respond. Try again."));
      }, timeoutMs);
      cancel.add(abort);
      used = connect();
      void used.then(() => {
        if (disposed || settled) return;
        if (!engine.send({ ...command, requestId } as ClientCommandMsg)) finish(new Error("Could not reach this machine."));
      }).catch((error: unknown) => { if (connection === used) connection = undefined; finish(error instanceof Error ? error : new Error(String(error))); });
    });
  }
  async function requireLocal(id: string) {
    if (!machineId || id !== machineId) throw new Error("Plugins can only be managed on this machine.");
    const info = await request({ type: "daemon.info" }, "daemon.info.result");
    if (info.machineId !== id) throw new Error("The local engine identity changed. Reopen Plugin Store.");
    confirmed = connection;
  }
  function applyRoster(result: Extract<DaemonEventMsg, { type: "machine.plugins.result" }>, seq: number) {
    if (disposed || !machineId || (result.machineId !== undefined && result.machineId !== machineId)) return;
    if (result.revision !== undefined) {
      if (result.revision < revision) return;
      revision = result.revision;
    } else if (seq <= applied) return;
    applied = Math.max(seq, applied);
    store.getState().seedInstalledPlugins(result.plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id));
    store.getState().setMachinePlugins(machineId, result.plugins, {
      supportsProjectContext: result.supportsProjectContext,
      supportedLevels: result.supportedLevels,
      broken: result.broken ?? [],
      unreadable: result.unreadable ?? [],
      installing: result.installing ?? [],
    }, "local");
  }
  const unsubscribeBroadcast = engine.onEvent((event) => {
    if (event.type === "machine.plugins.result" && event.requestId === undefined && event.revision !== undefined) applyRoster(event, ++sequence);
  });
  async function roster(command: ClientCommandMsg, timeoutMs?: number): Promise<MachinePluginsSnapshot> {
    const seq = sequence + 1;
    const result = await request(command, "machine.plugins.result", timeoutMs);
    if (result.machineId !== undefined && result.machineId !== machineId) throw new Error("Unexpected plugin machine.");
    applyRoster(result, seq);
    // The controller's snapshot shape (`settlePlugins`): `broken` and `installing` collapse "none
    // reported" to none, and `installed` is kept only as the daemon sent it -- it is how the Store
    // learns which id an add put there.
    return {
      plugins: result.plugins,
      supportsProjectContext: result.supportsProjectContext,
      supportedLevels: result.supportedLevels,
      broken: result.broken ?? [],
      unreadable: result.unreadable ?? [],
      installing: result.installing ?? [],
      installed: result.installed,
    };
  }
  return {
    async load() {
      const info = await request({ type: "daemon.info" }, "daemon.info.result");
      if (!info.machineId) throw new Error("Update the local engine to manage plugins from a shared workspace.");
      const id = info.machineId;
      machineId = id;
      confirmed = connection;
      const previous = store.getState().contexts.get("local")?.machines.get(id);
      store.getState().setMachines([{ ...previous, machineId: id, name: previous?.name ?? "This machine", online: true, capabilities: info.capabilities, lastSeenAt: info.startedAt }], "local");
    },
    dispose() { disposed = true; unsubscribeBroadcast(); for (const abort of [...cancel]) abort(); void engine.disconnect(); },
    /**
     * Which machine this connection turned out to be, or `undefined` before {@link load} lands.
     *
     * {@link routePluginControllerByMachine} asks this rather than the store's
     * `selectLocalMachineId`, and the difference is a real window rather than a style choice: it is
     * the same value `requireLocal` enforces against, so a command can never be handed to this
     * connection while the store already names a local machine and the handshake has not answered.
     */
    machineId: () => machineId,
    /**
     * This box's package files, over this connection -- for `routePluginAssetsForMachine`, so a
     * local package's icon is not asked of a workspace engine that may not reach this computer
     * (#1007).
     *
     * The same identity check as {@link requireLocal}, but once per connection rather than once per
     * read: a reconnect is a fresh dial of `daemonUrl`, which may be another daemon by now, and a
     * daemon stamps its chunks with the id it was *asked* for -- so the chunk reader's machine
     * check cannot catch that, and another box's bytes would be cached under this one's id. Going
     * through `request` also puts the dial under its deadline and under `dispose`, which a bare
     * `await connect()` here would not.
     */
    assets: {
      async read(id, pluginId, path) {
        if (disposed) throw new Error("Plugin Store closed");
        if (!machineId || id !== machineId) throw new Error("Plugin files can only be read from this machine here.");
        const current = () => connection !== undefined && connection === confirmed && engine.status() !== "disconnected";
        // Bounded: a connection replaced while its answer was in flight is asked again, but a link
        // that keeps dropping fails the read rather than looping.
        for (let attempt = 0; attempt < 3 && !current(); attempt += 1) {
          // The connection this check is about -- the one `request` below will use, since a dial in
          // progress is shared -- confirmed only if it is still the current one when the answer lands.
          const asked = connect();
          asked.catch(() => {}); // `request` reports a failed dial; this handle is only an identity.
          const info = await request({ type: "daemon.info" }, "daemon.info.result");
          if (info.machineId !== id) throw new Error("The local engine identity changed. Reopen Plugin Store.");
          if (connection === asked) confirmed = asked;
        }
        if (disposed) throw new Error("Plugin Store closed");
        if (!current()) throw new Error("This machine's connection kept changing. Try again.");
        return engineAssets.read(id, pluginId, path);
      },
    } satisfies PluginAssetSource,
    controller: {
      ...base,
      async readMachinePlugins(id) { await requireLocal(id); return roster({ type: "machine.plugins.read", machineId: id }); },
      async setMachinePluginEnabled(id, pluginId, enabled, answering) {
        await requireLocal(id);
        return roster({
          type: "machine.plugins.setEnabled",
          machineId: id,
          pluginId,
          enabled,
          ...(answering === undefined ? {} : { answering }),
        });
      },
      async installMachinePlugin(id, source) {
        await requireLocal(id);
        // `request` stamps the `requestId` it correlates on, as it does for every command here.
        return roster({ type: "machine.plugins.install", machineId: id, source } as ClientCommandMsg, INSTALL_TIMEOUT_MS);
      },
      async uninstallMachinePlugin(id, target) {
        await requireLocal(id);
        return roster({
          type: "machine.plugins.uninstall",
          machineId: id,
          // Exactly one of the two, spread for the reason the controller spreads it (`validateUninstall`).
          ...("pluginId" in target ? { pluginId: target.pluginId } : { directory: target.directory }),
        } as ClientCommandMsg);
      },
      async readMachineNode(id) {
        await requireLocal(id);
        const result = await request({ type: "machine.node.read", machineId: id }, "machine.node.result");
        store.getState().setMachineNodeRuntime(id, result.resolution);
        return result;
      },
      async readPluginConfig(id, pluginId) {
        await requireLocal(id); return request({ type: "machine.plugins.config.read", machineId: id, pluginId }, "machine.plugins.config.result");
      },
      async writePluginConfig(id, pluginId, values, secrets) {
        await requireLocal(id); return request({ type: "machine.plugins.config.write", machineId: id, pluginId, values: { ...values }, ...(secrets === undefined ? {} : { secrets: { ...secrets } }) }, "machine.plugins.config.result");
      },
    } satisfies Controller,
  };
}

/**
 * One controller over two connections, chosen per machine.
 *
 * The Plugin Store may be about any machine the reader can see, but only *this box* is reachable
 * through the independent connection above -- `requireLocal` refuses every other id by design, and
 * that refusal is what keeps a local broadcast from overwriting a relay's roster for a machine
 * that happens to share an id. So the page holds both and dispatches on the machine each command
 * names: this connection for this computer, the workspace's own controller for anything the active
 * context lists.
 *
 * **Without this the Store's two jobs are mutually exclusive**, which is the whole of #682. #643
 * gave the page a local connection so plugins here could be managed from a shared workspace, and
 * did it by handing that connection to the entire page -- which pinned every command to this box
 * and left a session on a remote machine with no way to open an editor at all.
 */
export function routePluginControllerByMachine(
  base: Controller,
  local: Controller,
  localMachineId: () => string | undefined,
): Controller {
  // The seven below are every machine-addressed plugin command the Store issues. An eighth added to
  // `Controller` and called from that page would fall through the spread to `base` and quietly stop
  // working for this box -- there is no type that enforces the list, so extend it here as well.
  const on = (machineId: string) => (machineId === localMachineId() ? local : base);
  return {
    ...base,
    readMachinePlugins: (machineId) => on(machineId).readMachinePlugins(machineId),
    setMachinePluginEnabled: (machineId, pluginId, enabled, answering) => on(machineId).setMachinePluginEnabled(machineId, pluginId, enabled, answering),
    installMachinePlugin: (machineId, source) => on(machineId).installMachinePlugin(machineId, source),
    uninstallMachinePlugin: (machineId, target) => on(machineId).uninstallMachinePlugin(machineId, target),
    readMachineNode: (machineId) => on(machineId).readMachineNode(machineId),
    readPluginConfig: (machineId, pluginId) => on(machineId).readPluginConfig(machineId, pluginId),
    writePluginConfig: (machineId, pluginId, values, secrets) => on(machineId).writePluginConfig(machineId, pluginId, values, secrets),
  } satisfies Controller;
}
