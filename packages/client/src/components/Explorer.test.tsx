import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { Explorer } from "./Explorer.js";

const testPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  localDaemon: null,
  async getAppVersion() {
    return "test";
  },
  themeReader() {
    return null;
  },
  async exportTheme() {},
  async createLocalFileSystem() {
    return {
      readDir: vi.fn(async () => [{ name: "README.md", path: "/x/README.md", isDir: false }]),
      readFile: vi.fn(async () => ""),
      writeFile: vi.fn(async () => {}),
      stat: vi.fn(async () => ({ size: 0, isDir: false })),
    };
  },
  openExternal() {},
};

function noopController(): Controller {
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
  name: "x",
  path: "/x",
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

const wt: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "main",
  path: "/x",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-09T10:00:00Z",
};

const session: SessionSummary = {
  sessionId: "s-1",
  machineId: "local",
  vendor: "claude",
  cwd: "/x",
  name: "main",
  status: "running",
  startedAt: "2026-06-09T10:00:00Z",
  lastSeq: 0,
  class: "app-managed",
  projectId: "p-1",
  worktreeId: "w-1",
};

describe("Explorer", () => {
  it("decorates a modified file when capabilities.fileStatus is on", async () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "w-1",
      status: { state: "dirty", changedFiles: 1 },
      files: [{ path: "/x/README.md", status: "modified" }],
    });

    render(
      <PlatformProvider value={testPlatform}>
        <AppProvider value={{ store, controller: noopController() }}>
          <Explorer session={session} dock={null} />
        </AppProvider>
      </PlatformProvider>,
    );

    expect(await screen.findByText("README.md")).toBeDefined();
    expect(screen.getByLabelText(/modified.*README\.md/i)).toBeDefined();
  });

  it("omits decorations for plain (non-VCS) projects", async () => {
    const plain: ProjectInfo = {
      ...gitProject,
      projectId: "p-2",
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
    };
    const plainSession: SessionSummary = { ...session, sessionId: "s-2", projectId: "p-2", worktreeId: undefined };
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plain] });

    render(
      <PlatformProvider value={testPlatform}>
        <AppProvider value={{ store, controller: noopController() }}>
          <Explorer session={plainSession} dock={null} />
        </AppProvider>
      </PlatformProvider>,
    );

    expect(await screen.findByText("README.md")).toBeDefined();
    expect(screen.queryByLabelText(/modified/i)).toBeNull();
  });

  it("survives a worktree.lifecycle:removed event without crashing", async () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: { ...session, sessionId: "s-1" },
    });
    const { rerender } = render(
      <PlatformProvider value={testPlatform}>
        <AppProvider value={{ store, controller: noopController() }}>
          <Explorer session={session} dock={null} />
        </AppProvider>
      </PlatformProvider>,
    );
    expect(await screen.findByText("README.md")).toBeDefined();

    store.getState().applyEvent({ type: "worktree.lifecycle", change: "removed", worktree: wt });

    rerender(
      <PlatformProvider value={testPlatform}>
        <AppProvider value={{ store, controller: noopController() }}>
          <Explorer session={session} dock={null} />
        </AppProvider>
      </PlatformProvider>,
    );
    expect(screen.queryByText(/README\.md/)).toBeDefined();
  });
});
