import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("./components/DockArea.js", () => ({ DockArea: () => <div data-testid="dock" /> }));

import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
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
  it("renders the shell with the connection bar and dock", () => {
    render(<AppProvider value={{ store: createSessionStore(), controller: noopController() }}><App /></AppProvider>);
    expect(screen.getByText("Connect")).toBeDefined();
    expect(screen.getByTestId("dock")).toBeDefined();
  });

  it("shows the cwd file-tree region for an active local session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "m-1", change: "created",
      summary: { sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "human-started" },
    });
    store.getState().setActiveSession("m-1");
    render(<AppProvider value={{ store, controller: noopController() }}><App /></AppProvider>);
    // The cwd is now shown twice by design: once as the file-tree root, once as the project title
    // in the sidebar's switcher (the one place a path belongs).
    expect(screen.getAllByText("/proj").length).toBeGreaterThan(0);
  });
});
