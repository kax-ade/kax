import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionHeader } from "./SessionHeader.js";

function makeController(): Controller {
  const fns = {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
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
  };
  return fns as unknown as Controller;
}

const gitProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "local",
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

const nonMerge: ProjectInfo = {
  ...gitProject,
  projectId: "p-nm",
  vcs: { ...gitProject.vcs, capabilities: { ...gitProject.vcs.capabilities, merge: false } },
};

const primary: WorktreeInfo = {
  worktreeId: "w-main",
  projectId: "p-1",
  ref: "main",
  path: "/repo",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-09T10:00:00Z",
};

const feature: WorktreeInfo = {
  worktreeId: "w-x",
  projectId: "p-1",
  ref: "feat/x",
  path: "/wt/feat-x",
  isPrimary: false,
  status: { state: "dirty", changedFiles: 1 },
  lastActivityAt: "2026-06-09T10:00:00Z",
};

function seedGit(store: ReturnType<typeof createSessionStore>) {
  store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [primary, feature] });
}

describe("SessionHeader", () => {
  it("renames the session inline on blur", () => {
    const store = createSessionStore();
    seedGit(store);
    const controller = makeController();
    const session: SessionSummary = {
      sessionId: "s-1",
      machineId: "local",
      vendor: "claude",
      cwd: "/wt/feat-x",
      name: "feat/x",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      projectId: "p-1",
      worktreeId: "w-x",
    };
    render(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);

    const input = screen.getByLabelText(/session name/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Refactor scheduler" } });
    fireEvent.blur(input);
    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Refactor scheduler");
  });

  it("Merge / Discard / Open Review buttons fire correctly on a feature worktree", () => {
    const store = createSessionStore();
    seedGit(store);
    const controller = makeController();
    const session: SessionSummary = {
      sessionId: "s-1",
      machineId: "local",
      vendor: "claude",
      cwd: "/wt/feat-x",
      name: "feat/x",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      projectId: "p-1",
      worktreeId: "w-x",
    };
    render(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);

    fireEvent.click(screen.getByRole("button", { name: /^merge$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^discard$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^open review$/i }));
    expect(controller.mergeWorktree).toHaveBeenCalledWith("w-x");
    expect(controller.removeWorktree).toHaveBeenCalledWith("w-x");
    expect(controller.openReview).toHaveBeenCalledWith("w-x");
  });

  it("Discard hidden on a primary worktree", () => {
    const store = createSessionStore();
    seedGit(store);
    const session: SessionSummary = {
      sessionId: "s-2",
      machineId: "local",
      vendor: "claude",
      cwd: "/repo",
      name: "main",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      projectId: "p-1",
      worktreeId: "w-main",
    };
    render(<AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>);

    expect(screen.queryByRole("button", { name: /^discard$/i })).toBeNull();
  });

  it("Merge button is absent when capabilities.merge is false", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [nonMerge] });
    store.getState().applyEvent({
      type: "worktree.list.result",
      projectId: "p-nm",
      worktrees: [{ ...feature, projectId: "p-nm" }],
    });
    const session: SessionSummary = {
      sessionId: "s-3",
      machineId: "local",
      vendor: "claude",
      cwd: "/wt/feat-x",
      name: "feat/x",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      projectId: "p-nm",
      worktreeId: "w-x",
    };
    render(<AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>);

    expect(screen.queryByRole("button", { name: /^merge$/i })).toBeNull();
  });

  it("renders only the session name when there is no project (plain folder session)", () => {
    const session: SessionSummary = {
      sessionId: "s-4",
      machineId: "local",
      vendor: "claude",
      cwd: "/notes",
      name: "Notes",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
    };
    render(<AppProvider value={{ store: createSessionStore(), controller: makeController() }}><SessionHeader session={session} /></AppProvider>);

    expect(screen.getByDisplayValue("Notes")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^merge$/i })).toBeNull();
  });
});
