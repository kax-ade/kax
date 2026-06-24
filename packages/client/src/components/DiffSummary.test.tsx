import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { DiffSummary } from "./DiffSummary.js";

function noop(): Controller {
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

describe("DiffSummary", () => {
  it("lists files with their status letters", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "w-1",
      status: { state: "dirty", changedFiles: 2 },
      files: [
        { path: "src/a.ts", status: "modified" },
        { path: "src/b.ts", status: "added" },
      ],
    });

    render(<AppProvider value={{ store, controller: noop() }}><DiffSummary worktreeId="w-1" /></AppProvider>);

    expect(screen.getByText(/src\/a\.ts/)).toBeDefined();
    expect(screen.getByLabelText(/modified src\/a\.ts/i)).toBeDefined();
    expect(screen.getByLabelText(/added src\/b\.ts/i)).toBeDefined();
  });

  it("shows a 'clean' note when no files are listed", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "w-1",
      status: { state: "clean", changedFiles: 0 },
      files: [],
    });

    render(<AppProvider value={{ store, controller: noop() }}><DiffSummary worktreeId="w-1" /></AppProvider>);

    expect(screen.getByText(/no changes/i)).toBeDefined();
  });
});
