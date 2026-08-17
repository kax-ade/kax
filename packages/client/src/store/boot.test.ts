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
  return { controller: { switchContext } as unknown as Controller, switchContext };
}

const account = {
  accountId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Me",
};

function withAccount(store: StoreApi<SessionState>) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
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

  it("restores a relay lastContextId with a matching account and its pinned workspace", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withAccount(store);
    store.getState().pinWorkspace({ accountId: account.accountId, workspaceId: "w-1" });
    store.getState().setActiveScope({ contextId: account.accountId });
    // A restart: a fresh store reads lastContextId back off localStorage.
    const restored = createSessionStore();
    expect(restored.getState().lastContextId).toBe(account.accountId);
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: account.accountId, workspaceId: "w-1" });
  });

  it("restores a relay lastContextId with no pin as a bare scope", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withAccount(store);
    store.getState().setActiveScope({ contextId: account.accountId });
    const restored = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: account.accountId });
  });

  /**
   * The upgrade path, end to end: a `cadre.settings` blob written before #194 keys everything by
   * relay url - the account has no `accountId`, the pin names a `relayUrl`, and `lastContextId` *is*
   * a relay url. Boot has to land on the same account and the same workspace the user left, so the
   * app they reopen is the app they closed. Migrating any one of the three in isolation would fail
   * here: an unmigrated `lastContextId` resolves to no account and falls through to the local
   * daemon, and an unmigrated pin drops the workspace from the restored scope.
   */
  it("restores a pre-#194 settings blob onto the account it used to name", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      relayAccounts: [{
        relayUrl: account.relayUrl,
        userId: account.userId,
        publicKey: account.publicKey,
        secretKey: account.secretKey,
        displayName: account.displayName,
      }],
      pinnedWorkspaces: [{ relayUrl: account.relayUrl, workspaceId: "w-1" }],
      lastContextId: account.relayUrl,
    }));
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: account.accountId, workspaceId: "w-1" });
  });

  it("falls back to local when the relay lastContextId has no persisted account", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withAccount(store);
    store.getState().setActiveScope({ contextId: account.accountId });
    store.getState().removeRelayAccount(account.accountId);
    const restored = createSessionStore();
    expect(restored.getState().lastContextId).toBe(account.accountId);
    expect(restored.getState().relayAccounts).toEqual([]);
    const { controller, switchContext } = stubController();

    await bootConnect(restored, controller, { hasLocalDaemon: true });

    expect(switchContext).toHaveBeenCalledWith({ contextId: "local" });
  });

  it("connects the first relay account on a target with no local daemon", async () => {
    const bootConnect = await loadBootConnect();
    const store = createSessionStore();
    withAccount(store);
    const { controller, switchContext } = stubController();

    await bootConnect(store, controller, { hasLocalDaemon: false });

    expect(switchContext).toHaveBeenCalledWith({ contextId: account.accountId });
  });

  it("does not connect anything on a target with no local daemon and no accounts", async () => {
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
