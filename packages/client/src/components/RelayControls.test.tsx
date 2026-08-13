import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  store.getState().setActiveScope({ contextId: account.relayUrl });
}

describe("RelayControls", () => {
  beforeEach(() => localStorage.clear());

  it("shows the login form when no relay user is configured and enrolls on submit", async () => {
    const store = createSessionStore();
    const enroll = vi.fn(async () => ({ ok: true, json: async () => ({ userId: "u-9" }) }));
    renderWith(store, {}, { fetchImpl: enroll as unknown as typeof fetch });
    fireEvent.click(screen.getByText(/relay/i));
    fireEvent.change(screen.getByPlaceholderText(/relay url/i), { target: { value: "http://relay.test" } });
    fireEvent.change(screen.getByPlaceholderText(/invite code/i), { target: { value: "AB12CD34EF" } });
    fireEvent.change(screen.getByPlaceholderText(/display name/i), { target: { value: "Yihao" } });
    fireEvent.click(screen.getByText(/^join$/i));
    await waitFor(() => expect(selectActiveRelayAccount(store.getState())?.userId).toBe("u-9"));
    expect(enroll).toHaveBeenCalledWith(
      "http://relay.test/enroll/user",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("shows the machine roster, capability chips, and connects fanout", async () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y" });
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
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: "Y" });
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
