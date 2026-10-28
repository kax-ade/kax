import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg, ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { seedSession, seedTranscript } from "../scenarios/seed.js";
import { SessionHeader } from "./SessionHeader.js";
import * as problems from "../workbench/problems.js";
import { resetWorkspacePage } from "./workspacePages/route.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";

/**
 * `registerPluginEditor()` reaches for the VS Code service graph, which this file never stands
 * up -- the same reason every other workbench-touching component test in this codebase mocks its
 * one seam rather than trying to boot a real editor part. `open` is the one method the header
 * calls; asserting its arguments is the whole of what this file can prove about the click, and the
 * pane/bridge behaviour it triggers is `pluginPane.test.ts` / `pluginBridge.test.ts`'s job.
 */
const pluginEditorOpen = vi.fn(async () => {});
vi.mock("../workbench/pluginPane.js", () => ({
  registerPluginEditor: async () => ({ open: pluginEditorOpen, dispose: () => {} }),
}));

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
    setLoopStatus: vi.fn(() => true),
    setGoal: vi.fn(() => true),
    setGoalStatus: vi.fn(() => true),
    setLoop: vi.fn(() => true),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    removeQueued: vi.fn(),
    clearQueued: vi.fn(),
    flushQueued: vi.fn(),
    decide: vi.fn(),

    answerQuestion: vi.fn(),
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

function assetStudioPlugin(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "cadre.asset-studio",
      engines: { cadre: "*" },
      name: "Asset Studio",
      version: "0.1.0",
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
      ],
    },
    enabled,
  };
}

const plainSession: SessionSummary = {
  sessionId: "s-plugin",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/notes",
  name: "Notes",
  status: "running",
  startedAt: "2026-06-09T10:00:00Z",
  lastSeq: 0,
  state: "alive" as const,
};

/** The conversation the Discard cases act on: running, in the feature worktree. */
const featureSession: SessionSummary = {
  sessionId: "s-d",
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

describe("SessionHeader", () => {
  it("repairs a Codex control title without renaming the session merely by viewing it", () => {
    const store = createSessionStore();
    const controller = makeController();
    const raw = '<codex_internal_context source="goal"><objective>fix the settings panel</objective>Continue working.</codex_internal_context>';
    const session: SessionSummary = {
      sessionId: "s-control", machineId: "local", vendor: "codex", cwd: "/tmp",
      name: raw.slice(0, 50), title: raw.slice(0, 50), status: "running",
      startedAt: "2026-10-06T09:00:00Z", lastSeq: 0, state: "alive",
    };
    seedTranscript(store, session.sessionId, [{ kind: "user_message", data: { text: raw } }]);
    render(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);
    const input = screen.getByLabelText(/session name/i) as HTMLInputElement;
    expect(input.value).toBe("fix the settings panel");
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(controller.renameSession).not.toHaveBeenCalled();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "my session name" } });
    fireEvent.blur(input);
    expect(controller.renameSession).toHaveBeenCalledWith(session.sessionId, "my session name");
  });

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
    expect(input.className.split(/\s+/)).toEqual(expect.arrayContaining(["text-base", "font-semibold"]));
    fireEvent.change(input, { target: { value: "Refactor scheduler" } });
    fireEvent.blur(input);
    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Refactor scheduler");
  });

  it("picks up a repaired title on untouched blur when the transcript loaded while focused", async () => {
    const store = createSessionStore();
    const controller = makeController();
    const raw = '<codex_internal_context source="goal"><objective>fix the settings panel</objective>Continue working.</codex_internal_context>';
    const session: SessionSummary = { ...plainSession, vendor: "codex", name: raw.slice(0, 50), title: raw.slice(0, 50) };
    render(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);
    const input = screen.getByLabelText(/session name/i) as HTMLInputElement;
    const placeholder = input.value;
    await userEvent.setup().click(input);
    act(() => seedTranscript(store, session.sessionId, [{ kind: "user_message", data: { text: raw } }]));
    expect(input.value).toBe(placeholder);
    fireEvent.blur(input);
    expect(input.value).toBe("fix the settings panel");
    expect(controller.renameSession).not.toHaveBeenCalled();
  });

  it("preserves a custom Codex name that starts with the control marker", () => {
    const store = createSessionStore();
    const controller = makeController();
    const session: SessionSummary = {
      ...plainSession, vendor: "codex", name: "<codex_internal_context> parser notes", title: "fix the parser",
    };
    render(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);
    expect((screen.getByLabelText(/session name/i) as HTMLInputElement).value).toBe(session.name);
  });

  /*
    The store's name does not overwrite the field while it is being edited.

    It used to be synced on every `session.name` change, so a rename arriving from another client (or
    any daemon echo) mid-edit replaced the half-typed draft and threw the caret to the end.
  */
  describe("while the name is being edited", () => {
    const base: SessionSummary = {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/tmp", name: "session-second",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const,
    };
    function mount() {
      const store = createSessionStore();
      const controller = makeController();
      const view = render(<AppProvider value={{ store, controller }}><SessionHeader session={base} /></AppProvider>);
      const rerender = (session: SessionSummary) =>
        view.rerender(<AppProvider value={{ store, controller }}><SessionHeader session={session} /></AppProvider>);
      return { controller, rerender, input: screen.getByLabelText(/session name/i) as HTMLInputElement };
    }

    it("keeps a mid-string draft and its caret when the name changes underneath it", async () => {
      const user = userEvent.setup();
      const { controller, rerender, input } = mount();
      await user.click(input);
      await user.keyboard("{End}{ArrowLeft>7/}-new");
      expect(input.value).toBe("session-new-second");
      expect(input.selectionStart).toBe("session-new".length);

      rerender({ ...base, name: "renamed-elsewhere" });
      expect(input.value).toBe("session-new-second");
      expect(input.selectionStart).toBe("session-new".length);

      // Committed the way people commit: Enter blurs the field.
      await user.keyboard("er{Enter}");
      expect(input.value).toBe("session-newer-second");
      expect(controller.renameSession).toHaveBeenCalledWith("s-1", "session-newer-second");
    });

    // An untouched field's blur used to compare the stale name against the new one and send it back.
    it("does not commit the stale name over a rename that arrived while it was focused", async () => {
      const user = userEvent.setup();
      const { controller, rerender, input } = mount();
      await user.click(input);
      rerender({ ...base, name: "renamed-elsewhere" });
      expect(input.value).toBe("session-second");
      fireEvent.blur(input);
      expect(controller.renameSession).not.toHaveBeenCalled();
      expect(input.value).toBe("renamed-elsewhere");
    });

    // The same, when the only edit was whitespace the commit would have trimmed away.
    it("treats a whitespace-only edit as untouched", async () => {
      const user = userEvent.setup();
      const { controller, rerender, input } = mount();
      await user.click(input);
      await user.keyboard("{End}  ");
      rerender({ ...base, name: "renamed-elsewhere" });
      fireEvent.blur(input);
      expect(controller.renameSession).not.toHaveBeenCalled();
      expect(input.value).toBe("renamed-elsewhere");
    });

    it("keeps this client's pending rename when refocused before the daemon echo", async () => {
      const user = userEvent.setup();
      const { controller, input } = mount();
      await user.click(input);
      fireEvent.change(input, { target: { value: "my pending name" } });
      await user.tab();
      expect(controller.renameSession).toHaveBeenCalledOnce();
      await user.click(input);
      await user.tab();
      expect(input.value).toBe("my pending name");
      expect(controller.renameSession).toHaveBeenCalledOnce();
    });

    // The guard is per session: a draft does not follow the header into another conversation, and a
    // field that stays focused across the switch is guarded for the new one.
    it("drops the draft on a switch to another session, and guards the new one while focused", async () => {
      const user = userEvent.setup();
      const { controller, rerender, input } = mount();
      await user.click(input);
      await user.keyboard("-draft");
      rerender({ ...base, sessionId: "s-2", name: "other-session" });
      expect(input.value).toBe("other-session");
      expect(document.activeElement).toBe(input);

      await user.keyboard("{End}-2");
      rerender({ ...base, sessionId: "s-2", name: "renamed-elsewhere" });
      expect(input.value).toBe("other-session-2");
      fireEvent.blur(input);
      expect(controller.renameSession).toHaveBeenCalledTimes(1);
      expect(controller.renameSession).toHaveBeenCalledWith("s-2", "other-session-2");
    });
  });

  /*
    The vendor is not restated here, and that is a deletion worth pinning.

    This row is the session's *title bar* in buddy mode - portaled into the strip the editor tabs used
    to fill - so everything on it is paid for in the width the name gets to be read in. "claude" was
    the one item there that answered a question nobody was asking twice: the composer's model picker
    names a model only one vendor has, the terminal note names the vendor outright, and the chat list
    marks each row. A ten-pixel label repeating all three was noise beside the one control the strip
    exists for.

    Asserted as an absence, which only works because the fixture's vendor string appears nowhere else
    in the rendered row.
  */
  it("does not restate the vendor beside the name", () => {
    const store = createSessionStore();
    seedGit(store);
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
    render(
      <AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>,
    );

    expect((screen.getByLabelText(/session name/i) as HTMLInputElement).value).toBe("feat/x");
    expect(screen.queryByText("claude")).toBeNull();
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

  /**
   * **A refused Discard is said out loud** (#1138, raised by an independent review).
   *
   * `removeWorktree` answers with a promise now, and its rejection is the daemon's own reason — a chat
   * still running in the checkout, uncommitted changes, a connection that is down. Unhandled, that is
   * a rejection the packaged app swallows entirely (there is no console), so the button would appear
   * to do nothing. The assertion is on the *reported problem*, which is the surface a reader sees.
   */
  it("reports a refused Discard rather than swallowing it", async () => {
    const store = createSessionStore();
    seedGit(store);
    const controller = makeController();
    (controller.removeWorktree as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("a session is running in this worktree (1 running); stop it before removing the worktree"),
    );
    const report = vi.spyOn(problems, "reportWorkbenchProblem").mockReturnValue("id");
    render(
      <AppProvider value={{ store, controller }}>
        <SessionHeader session={featureSession} />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^discard$/i }));

    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "The worktree was not removed",
        // The daemon's own sentence, passed through rather than reworded: it names the condition (a
        // running session) the reader has to clear before this can succeed.
        "a session is running in this worktree (1 running); stop it before removing the worktree",
      ),
    );
    report.mockRestore();
  });

  /*
   * #998: the row cannot wrap - buddy mode portals it into a 40px strip - so on a narrow one the
   * worktree actions move into the "…" menu instead of crushing the title. jsdom lays nothing out,
   * so the width is stubbed; the case above is the unmeasured (inline) half.
   */
  it("folds Merge / Discard / Open Review into the menu on a narrow row", async () => {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      { width: 400, height: 32, top: 0, left: 0, right: 400, bottom: 32, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
    );
    try {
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

      expect(screen.queryByRole("button", { name: /^merge$/i })).toBeNull();
      expect(screen.queryByRole("button", { name: /^discard$/i })).toBeNull();
      expect(screen.queryByRole("button", { name: /^open review$/i })).toBeNull();

      const user = userEvent.setup();
      for (const [id, spy] of [
        ["session-header-merge", controller.mergeWorktree],
        ["session-header-discard", controller.removeWorktree],
        ["session-header-open-review", controller.openReview],
      ] as const) {
        await user.click(screen.getByTestId("session-header-more"));
        await user.click(await screen.findByTestId(id));
        expect(spy).toHaveBeenCalledWith("w-x");
      }
    } finally {
      rect.mockRestore();
    }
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

  /*
    No Done on the header. Filing a conversation lives on its sidebar row (the hover archive button
    and the row menu), un-filing on the Archived page, and sending into a filed chat un-files it -
    so the header's toggle and its undo strip were a second copy of a verb that has its homes.
  */
  it("offers no Done or Not done, whatever the session's state", () => {
    for (const done of [false, true]) {
      const { unmount } = render(
        <AppProvider value={{ store: createSessionStore(), controller: makeController() }}>
          <SessionHeader session={{ ...plainSession, done }} />
        </AppProvider>,
      );
      expect(screen.queryByRole("button", { name: /^(not )?done$/i })).toBeNull();
      unmount();
    }
  });

  /*
    Who else is watching, and *where* on the row it sits.

    Position is the assertion rather than mere presence, because the placement is the feature. In
    buddy mode `titleBarSlot` portals this header into the editor group's `.tabs-and-actions-container`,
    so the last child of the header is what lands immediately left of that group's Split Editor and
    overflow actions - which is the spot the request named. A version of this that appended the faces
    anywhere else would still render them and would still be wrong.
  */
  it("puts the viewers' faces last on the row, so they land beside the group's actions", () => {
    const store = createSessionStore();
    seedGit(store);
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner" },
        { userId: "u-2", name: "Bob", role: "collaborator" },
      ],
    });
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
    const { container } = render(
      <AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>,
    );

    const faces = screen.getByRole("status", { name: "viewers" });
    expect(faces.textContent).toContain("Viewing: Alice, Bob");
    expect(container.firstElementChild?.lastElementChild).toBe(faces);
  });

  /* A solo session gets no gap: the component self-hides, so the header needs no guard of its own. */
  it("shows nothing where the faces go when nobody else is watching", () => {
    const store = createSessionStore();
    seedGit(store);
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
    render(<AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>);

    expect(screen.queryByRole("status", { name: "viewers" })).toBeNull();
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

describe("SessionHeader - plugins menu", () => {
  function mountWith(plugins: MachinePluginStateMsg[] | undefined) {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "studio-box", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" }]);
    if (plugins) store.getState().setMachinePlugins("m-1", plugins);
    store.getState().setPluginInstalled("cadre.asset-studio", true);
    // The header belongs to a chat the store knows; opening a plugin re-checks that after the pane registers.
    seedSession(store, plainSession);
    render(<AppProvider value={{ store, controller: makeController() }}><SessionHeader session={plainSession} /></AppProvider>);
    return userEvent.setup();
  }

  afterEach(() => {
    resetWorkspacePage();
  });

  it.each([undefined, [assetStudioPlugin(false)], [assetStudioPlugin(true)]])("does not expose a plugin selector for roster %s", (plugins) => {
    mountWith(plugins);
    expect(screen.queryByRole("button", { name: "Plugins" })).toBeNull();
  });
});

/**
 * The Close button (#975). It closes the *view*: the header only reports the press, and it is the
 * pane that owns the tab. Nothing here may reach the controller's session verbs.
 */
describe("SessionHeader close", () => {
  const session: SessionSummary = {
    sessionId: "s-close",
    machineId: "local",
    vendor: "claude",
    cwd: "/repo",
    name: "Keep running",
    status: "running",
    startedAt: "2026-06-09T10:00:00Z",
    lastSeq: 0,
    state: "alive",
  };

  it("offers Close only where there is a tab to close", () => {
    const store = createSessionStore();
    const { unmount } = render(
      <AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} /></AppProvider>,
    );
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    unmount();
  });

  /*
    Hoisted into the window's top strip (buddy mode), the row's right end is beside the window's own
    close, so the chat's close is a "…" menu item there instead of a second `x`.
  */
  it("moves Close into the menu when the row is the window's top strip", async () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ ...store.getState().keybindings, closeSession: "Ctrl+w" });
    const onClose = vi.fn();
    render(
      <AppProvider value={{ store, controller: makeController() }}><SessionHeader session={session} onClose={onClose} hoisted /></AppProvider>,
    );
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const item = await screen.findByRole("menuitem", { name: /Close chat/ });
    expect(item.textContent).toContain("Ctrl+W");
    await user.click(item);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports the press, names the chord, and leaves the session alone", async () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ ...store.getState().keybindings, closeSession: "Ctrl+w" });
    const controller = makeController();
    const onClose = vi.fn();
    render(
      <AppProvider value={{ store, controller }}><SessionHeader session={session} onClose={onClose} /></AppProvider>,
    );
    const close = screen.getByRole("button", { name: "Close" });
    // No tooltip, like every close button (owner, 2026-10-28); the chord is in the overflow menu.
    expect(tooltipLabel(close)).toBeNull();
    // The 24px target the design system asks of an icon-only control.
    expect(close.className.split(/\s+/)).toEqual(expect.arrayContaining(["h-6", "w-6"]));
    await userEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(controller.setSessionDone).not.toHaveBeenCalled();
    expect(controller.detach).not.toHaveBeenCalled();
  });
});
