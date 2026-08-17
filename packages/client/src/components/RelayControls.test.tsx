import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { createSessionStore } from "../store/store.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";
import { AppProvider } from "../react/context.js";
import { RelayControls } from "./RelayControls.js";
import type { Controller } from "../store/controller.js";

function noopController(overrides: Partial<Controller> = {}): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(),
    sendInput: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    openShell: vi.fn(),
    listShells: vi.fn(),
    shellAttach: vi.fn(() => () => {}),
    shellResync: vi.fn(),
    sendShellInput: vi.fn(),
    resizeShell: vi.fn(),
    claimShell: vi.fn(),
    closeShell: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
    ...overrides,
  };
}

function renderWith(
  store: ReturnType<typeof createSessionStore>,
  controller: Partial<Controller> = {},
  props: { fetchImpl?: typeof fetch } = {},
) {
  return render(
    <AppProvider value={{ store, controller: noopController(controller) }}>
      <RelayControls {...props} />
    </AppProvider>,
  );
}

function activateRelayAccount(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.accountId });
}

describe("RelayControls", () => {
  beforeEach(() => localStorage.clear());

  // The join form POSTed to `/enroll/user`, a route the relay does not serve (user invite codes
  // were retired; `POST /invites` answers 410 for `kind: "user"`). Every submit could only ever
  // produce `enroll failed (404)`, so the form is gone rather than merely re-pointed: sign-in is
  // the rail's device flow, the app's single relay entry point (local-mode UX design, D6).
  it("offers no invite-code join form, and makes no request, with no active relay account", async () => {
    const store = createSessionStore();
    const doFetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    renderWith(store, {}, { fetchImpl: doFetch as unknown as typeof fetch });
    fireEvent.click(screen.getByRole("button", { name: /relay/i }));

    expect(screen.queryByPlaceholderText(/invite code/i)).toBeNull();
    expect(screen.queryByPlaceholderText(/relay url/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /^join$/i })).toBeNull();
    // Nothing in this state may reach the relay: the point of the fix is that no doomed
    // request is issued at all.
    expect(doFetch).not.toHaveBeenCalled();
    expect(selectActiveRelayAccount(store.getState())).toBeUndefined();
  });

  it("points a signed-out user at the rail's sign in", async () => {
    const store = createSessionStore();
    renderWith(store);
    fireEvent.click(screen.getByRole("button", { name: /relay/i }));
    expect(screen.getByText(/not signed in to a relay/i)).toBeDefined();
    expect(screen.getByText(/sign in from the foot of the sidebar/i)).toBeDefined();
  });

  // `RelayControls` is mounted whenever *any* account exists (`ConnectionBar`), but acts on the
  // *active* one. Viewing the local context is therefore a no-active-account state in which
  // "sign in" would be wrong advice - the user is already signed in.
  it("tells a signed-in user on a non-relay workspace to switch workspaces", async () => {
    const store = createSessionStore();
    store.getState().addRelayAccount({
      accountId: "http://relay.test#u-1",
      relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y",
    });
    renderWith(store);
    fireEvent.click(screen.getByRole("button", { name: /relay/i }));
    expect(screen.getByText(/pick or add one in the sidebar/i)).toBeDefined();
    // They are already signed in; repeating the rail's sign-in advice here would be its own lie.
    expect(screen.queryByText(/sign in/i)).toBeNull();
  });

  /**
   * Signing out of the *active* relay leaves its context behind - `removeRelayAccount` drops the
   * account and its pins but not `contexts` - so `selectActiveRelayAccount` misses while
   * `relayAccounts` is still non-empty. `AppShell`'s login gate covers only the editor pane, so
   * this popover is still on screen and still has to say something true.
   */
  it("keeps its advice true when the active relay context outlives its account", async () => {
    const store = createSessionStore();
    const kept: PersistedRelayAccount = {
      accountId: "http://kept.test#u-1",
      relayUrl: "http://kept.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Kept",
    };
    const signedOut: PersistedRelayAccount = {
      accountId: "http://gone.test#u-2",
      relayUrl: "http://gone.test", userId: "u-2", publicKey: "pk2", secretKey: "sk2", displayName: "Gone",
    };
    store.getState().addRelayAccount(kept);
    activateRelayAccount(store, signedOut);
    store.getState().removeRelayAccount(signedOut.accountId);

    // Precondition: a relay context is active, its account is gone, another account survives.
    expect(store.getState().contexts.get(signedOut.accountId)?.kind).toBe("relay");
    expect(selectActiveRelayAccount(store.getState())).toBeUndefined();

    renderWith(store);
    fireEvent.click(screen.getByRole("button", { name: /relay/i }));
    expect(screen.getByText(/pick or add one in the sidebar/i)).toBeDefined();
    expect(screen.queryByPlaceholderText(/invite code/i)).toBeNull();
  });

  it("shows the machine roster, capability chips, and connects fanout", async () => {
    const store = createSessionStore();
    activateRelayAccount(store, {
      accountId: "http://relay.test#u-1",
      relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y",
    });
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString(), capabilities: ["claude"] },
      { machineId: "m-2", name: "laptop", online: false, lastSeenAt: new Date().toISOString(), capabilities: ["codex"] },
    ]);
    const connectRelayFanout = vi.fn(async () => {});
    renderWith(store, { connectRelayFanout });
    fireEvent.click(screen.getByText(/relay/i));
    expect(screen.getByText(/dev-box/)).toBeDefined();
    expect(screen.getByText(/laptop/)).toBeDefined();
    expect(screen.getByText("claude")).toBeDefined();
    expect(screen.getByText("codex")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(connectRelayFanout).toHaveBeenCalled();
  });

  it("toggles the share panel for a machine", async () => {
    const kp = generateSigningKeyPair();
    const store = createSessionStore();
    activateRelayAccount(store, {
      accountId: "http://relay.test#u-1",
      relayUrl: "http://relay.test", userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: "Y",
    });
    store.getState().setMachines([{ machineId: "m-1", name: "box", online: true, lastSeenAt: new Date().toISOString(), capabilities: [] }]);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) return { ok: true, status: 200, json: async () => ({ challengeId: "c", nonce: b64(new Uint8Array(32)) }) };
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "t" }) };
      return { ok: true, status: 200, json: async () => [] };
    }) as unknown as typeof fetch;
    renderWith(store, {}, { fetchImpl });
    fireEvent.click(screen.getByText(/relay/i));
    fireEvent.click(screen.getByTitle(/share box/i)); // per-machine share toggle
    await screen.findByText(/no other enrolled users/i); // panel rendered
    fireEvent.click(screen.getByTitle(/share box/i));
    expect(screen.queryByText(/no other enrolled users/i)).toBeNull(); // toggled closed
  });
});
