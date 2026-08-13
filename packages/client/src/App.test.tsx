import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";

function noopController(): Controller {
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
    attach: vi.fn(),
    detach: vi.fn(),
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
  };
}

describe("App mount", () => {
  /**
   * The shell's own chrome, and the two boxes the workbench parts attach into.
   *
   * The dock assertion is gone with the dock. Its replacement is deliberately a
   * *box* assertion rather than a content one: in jsdom there is no workbench -
   * `isWorkbenchStarted()` is false, so `WorkbenchPart` renders an empty wrapper
   * and never imports the service graph. Whether those boxes are non-zero and
   * actually filled is asserted in `e2e/workbench.spec.ts`, which is the only
   * place that can see pixels.
   */
  it("renders the shell with the connection bar and both workbench part slots", () => {
    const { container } = render(
      <AppProvider value={{ store: createSessionStore(), controller: noopController() }}><App /></AppProvider>,
    );
    expect(screen.getByText("Connect")).toBeDefined();
    expect(container.querySelector("[data-workbench-part='sidebar']")).not.toBeNull();
    expect(container.querySelector("[data-workbench-part='editor']")).not.toBeNull();
  });

  it("shows the active session's project in the switcher above the sidebar", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "m-1", change: "created",
      summary: { sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const },
    });
    store.getState().setActiveSession("m-1");
    render(<AppProvider value={{ store, controller: noopController() }}><App /></AppProvider>);
    // The switcher stays ours and stays above the sidebar part - the one place a
    // path belongs. The file tree that used to repeat it is VS Code's now.
    expect(screen.getAllByText("/proj").length).toBeGreaterThan(0);
  });
});
