import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand/vanilla";
import { createSessionStore, type SessionState } from "./store.js";
import type { Controller } from "./controller.js";

/**
 * `bootConnect` guards against a second run with module-level state (§4.5), so every
 * test gets a freshly evaluated module.
 */
async function loadBootConnect() {
  vi.resetModules();
  const module = await import("./boot.js");
  return module.bootConnect;
}

function stubController() {
  const switchContext = vi.fn(async () => {});
  const preloadRelayWorkspaces = vi.fn(async () => {});
  return { controller: { switchContext, preloadRelayWorkspaces } as unknown as Controller, switchContext, preloadRelayWorkspaces };
}

const server = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Me",
};

function withServer(store: StoreApi<SessionState>) {
  // Joining a server is something only a window with remote workspaces switched on can do.
  store.getState().setRemoteFeaturesExperiment(true);
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
}

describe("bootConnect", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("connects the local context when there is no lastContextId", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledTimes(1);
    expect(switchContext).toHaveBeenCalledWith({ contextId: "local" });
  });

  it("preloads saved relay workspaces while opening Local", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    const { controller, switchContext, preloadRelayWorkspaces } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(preloadRelayWorkspaces).toHaveBeenCalledOnce();
    expect(switchContext).toHaveBeenCalledWith({ contextId: "local" });
  });

  it("does not preload relay workspaces when remote workspaces are disabled", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().setRemoteFeaturesExperiment(false);
    const { controller, preloadRelayWorkspaces } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(preloadRelayWorkspaces).not.toHaveBeenCalled();
  });

  it("restores a relay lastContextId with a matching server and its pinned workspace", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1" });
    store.getState().setActiveScope({ contextId: server.serverId });
    // A restart: a fresh store reads lastContextId back off localStorage.
    const restored = createSessionStore();
    expect(restored.getState().lastContextId).toBe(server.serverId);
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: server.serverId, workspaceId: "w-1" });
  });

  it("restores a relay lastContextId with no pin as a bare scope", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().setActiveScope({ contextId: server.serverId });
    const restored = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: server.serverId });
  });

  /**
   * Remote workspaces switched off (the desktop default): a window last left on a server opens on
   * this machine, because the rail no longer offers a way back from a server. The membership is kept,
   * so switching remote back on restores it.
   */
  it("opens on this machine, not the last server, while remote workspaces are off", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setRemoteFeaturesExperiment(false);
    const restored = createSessionStore();
    expect(restored.getState().lastContextId).toBe(server.serverId);
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledTimes(1);
    expect(switchContext).toHaveBeenCalledWith({ contextId: "local" });
    expect(restored.getState().servers).toHaveLength(1);
  });

  /**
   * The web build has no local daemon, so remote is all there is: the switch does not apply there.
   */
  it("restores the last server on the web whatever the switch says", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setRemoteFeaturesExperiment(false);
    const restored = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: false });

    expect(switchContext).toHaveBeenCalledWith({ contextId: server.serverId });
  });

  /**
   * The upgrade path, end to end: a `cadre.settings` blob written before #194 keys everything by
   * relay url - the server has no `serverId`, the pin names a `relayUrl`, and `lastContextId` *is*
   * a relay url. Boot has to land on the same server and the same workspace the user left, so the
   * app they reopen is the app they closed. Migrating any one of the three in isolation would fail
   * here: an unmigrated `lastContextId` resolves to no server and falls through to the local
   * daemon, and an unmigrated pin drops the workspace from the restored scope.
   */
  it("restores a pre-#194 settings blob onto the server it used to name", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [{
        relayUrl: server.relayUrl,
        userId: server.userId,
        publicKey: server.publicKey,
        secretKey: server.secretKey,
        displayName: server.displayName,
      }],
      pinnedWorkspaces: [{ relayUrl: server.relayUrl, workspaceId: "w-1" }],
      lastContextId: server.relayUrl,
      remoteFeaturesExperiment: true,
    }));
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: server.serverId, workspaceId: "w-1" });
  });

  it("falls back to local when the relay lastContextId has no persisted server", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().removeServer(server.serverId);
    const restored = createSessionStore();
    expect(restored.getState().lastContextId).toBe(server.serverId);
    expect(restored.getState().servers).toEqual([]);
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: "local" });
  });

  it("connects the first relay server on a target with no local daemon", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withServer(store);
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: false });

    expect(switchContext).toHaveBeenCalledWith({ contextId: server.serverId });
  });

  it("does not connect anything on a target with no local daemon and no servers", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: false });

    expect(switchContext).not.toHaveBeenCalled();
  });

  it("is a no-op on a second call", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });
    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledTimes(1);
  });
});
