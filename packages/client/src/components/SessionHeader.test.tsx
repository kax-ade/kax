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
    setSessionDone: vi.fn(() => true),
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

  describe("the Done gesture", () => {
    /** A conversation nothing is running, which is the ordinary case for filing one. */
    function ended(over: Partial<SessionSummary> = {}): SessionSummary {
      return {
        sessionId: "s-done",
        machineId: "local",
        vendor: "claude",
        cwd: "/repo",
        name: "Trim the manifest",
        status: "ended",
        startedAt: "2026-06-09T10:00:00Z",
        lastSeq: 4,
        state: "dead" as const,
        ...over,
      };
    }

    it("sends session.setDone true from Done, and shows the inverse label once it is done", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>);

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", true);

      // The summary the daemon broadcasts back is what flips the label; the button states a value
      // rather than toggling one, so the already-done session offers the way out.
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );
      expect(screen.getByRole("button", { name: /^not done$/i })).toBeDefined();
    });

    it("sends session.setDone false from a done session", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^not done$/i }));
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", false);
    });

    /**
     * D3: the daemon refuses this through `refuse_observer`, so the pane says so before the click
     * rather than after. `aria-disabled` rather than `disabled` (the `DraftAttachments` idiom): the
     * button keeps its focus stop, so the explanation reaches a keyboard reader too.
     */
    it("blocks Done for an observer, with a reason", () => {
      const controller = makeController();
      const store = createSessionStore();
      store.getState().setUserId("u-me");
      store.getState().applyEvent({
        type: "presence",
        sessionId: "s-done",
        viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
      });
      render(<AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>);

      const button = screen.getByRole("button", { name: /^done$/i });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      const describedBy = button.getAttribute("aria-describedby");
      expect(document.getElementById(describedBy ?? "")?.textContent).toMatch(/only a collaborator/i);

      fireEvent.click(button);
      expect(controller.setSessionDone).not.toHaveBeenCalled();
    });

    /** D4: filing something that is actively writing to the repo hides work in progress. */
    it("blocks Done while the session is running, with a reason", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ status: "running", state: "alive" })} />
        </AppProvider>,
      );

      const button = screen.getByRole("button", { name: /^done$/i });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      const describedBy = button.getAttribute("aria-describedby");
      expect(document.getElementById(describedBy ?? "")?.textContent).toMatch(/still running/i);

      fireEvent.click(button);
      expect(controller.setSessionDone).not.toHaveBeenCalled();
    });

    /**
     * The other direction is **not** blocked while it runs: un-marking is the recovery path for a
     * filed conversation that got awakened, and the daemon allows it.
     */
    it("still offers the way out of done on a running session", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ status: "running", state: "alive", done: true })} />
        </AppProvider>,
      );

      const button = screen.getByRole("button", { name: /^not done$/i });
      expect(button.getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(button);
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", false);
    });

    /** D8: undo, not a confirm dialog. The undo sends the inverse of what was asked for. */
    it("offers an undo that sends the inverse", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>);

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(screen.getByRole("status").textContent).toMatch(/filed as done/i);

      fireEvent.click(screen.getByRole("button", { name: /^undo$/i }));
      expect(controller.setSessionDone).toHaveBeenNthCalledWith(2, "s-done", false);
      // Spent, not re-armed: a second offer worded the other way round is not what "undo" means.
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });

    /**
     * A command that never left the client changed nothing, so there is nothing to undo. Offering
     * one would invite a click that reverses something that never happened.
     */
    it("offers no undo for a command that was not delivered", () => {
      const controller = makeController();
      (controller.setSessionDone as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
      const store = createSessionStore();
      render(<AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>);

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", true);
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });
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
