import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SpawnFlow } from "./SpawnFlow.js";

function makeController(): Controller {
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
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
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

const gitProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "/repo",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const plainProject: ProjectInfo = {
  projectId: "p-2",
  machineId: "m-1",
  name: "notes",
  path: "/notes",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none",
      branches: false,
      aheadBehind: false,
      merge: false,
      fileStatus: false,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

const wt: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "main",
  path: "/repo",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-24T08:00:00Z",
};

describe("SpawnFlow (VCS project)", () => {
  it("spawns into a new worktree from the project's defaultRef by default", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-1", base: "main" },
      "claude",
      {},
      "m-1",
    );
  });

  it("spawns into an existing worktree when selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);

    await user.click(screen.getByLabelText(/run in/i));
    await user.click(await screen.findByText("main (primary)"));
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "worktree.existing", worktreeId: "w-1" }, "claude", {}, "m-1");
  });
});

describe("SpawnFlow (plain project)", () => {
  it("spawns at the project root (no worktree level)", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={plainProject} onClose={vi.fn()} /></AppProvider>);

    expect(screen.queryByLabelText(/run in/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {}, "m-1");
  });
});
