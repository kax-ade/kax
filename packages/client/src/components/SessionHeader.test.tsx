import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg, ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { seedSession } from "../scenarios/seed.js";
import { SessionHeader } from "./SessionHeader.js";
import * as problems from "../workbench/problems.js";
import { resetWorkspacePage } from "./workspacePages/route.js";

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
      // Done is not folded: its refusal reason and undo strip have nowhere to go in a menu.
      expect(screen.getByRole("button", { name: /^done$/i })).toBeDefined();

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
      const { rerender } = render(
        <AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", true);

      // `rerender`, not a second `render`: mounting another header would leave the first one on
      // screen unchanged, and the assertion below would pass on the new copy while proving nothing
      // about whether this header reacts to a summary at all.
      //
      // The summary the daemon broadcasts back is what flips the label; the button states a value
      // rather than toggling one, so the already-done session offers the way out.
      rerender(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );
      expect(screen.getAllByRole("button", { name: /^not done$/i })).toHaveLength(1);
      expect(screen.queryByRole("button", { name: /^done$/i })).toBeNull();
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

      const button = screen.getByRole<HTMLButtonElement>("button", { name: /^done$/i });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      // And **not** natively disabled, which is the whole reason for the idiom: a `disabled` button
      // leaves the tab order, so the sentence below would be reachable by pointer and nothing else.
      expect(button.disabled).toBe(false);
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

      const button = screen.getByRole<HTMLButtonElement>("button", { name: /^done$/i });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.disabled).toBe(false);
      const describedBy = button.getAttribute("aria-describedby");
      expect(document.getElementById(describedBy ?? "")?.textContent).toMatch(/still running/i);

      fireEvent.click(button);
      expect(controller.setSessionDone).not.toHaveBeenCalled();
    });

    /*
      D3 applies to both directions, and D4's "clearing is always allowed" does not overrule it: that
      exemption is about *liveness*, not permission. Un-filing somebody else's session is a write to
      shared state exactly as filing it is, so the pane must not offer an observer the way out either
      — the daemon would refuse it (`an_observer_cannot_clear_a_flag_either`).
    */
    it("blocks the way out of done for an observer too", () => {
      const controller = makeController();
      const store = createSessionStore();
      store.getState().setUserId("u-me");
      store.getState().applyEvent({
        type: "presence",
        sessionId: "s-done",
        viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
      });
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );

      const button = screen.getByRole<HTMLButtonElement>("button", { name: /not done/i });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(button);
      expect(controller.setSessionDone).not.toHaveBeenCalled();
    });

    /*
      The case the gate was corrected for (spec D4), and the one the test above cannot see: that one
      sets `status: "running"` *and* `state: "alive"`, so it passes under either predicate.

      `status` says the conversation is ongoing and stays `running` for a long time whether or not
      anything is executing it, so keying on it blocked Done on very nearly every session. `state` is
      the "what is running this now" axis, and `dead` is the ordinary resting state of a healthy
      conversation somebody will resume tomorrow.
    */
    it("offers Done for a resting session whose status is still running", () => {
      const controller = makeController();
      const store = createSessionStore();
      render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ status: "running", state: "dead" })} />
        </AppProvider>,
      );

      const button = screen.getByRole<HTMLButtonElement>("button", { name: /^done$/i });
      expect(button.getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(button);
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", true);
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

    /**
     * D8: undo, not a confirm dialog. The undo sends the inverse of what was asked for.
     *
     * And it arrives only once the daemon's summary says the change happened. The strip claims an
     * outcome ("Filed as done"), and a click is only a request: `session.setDone` can still be
     * refused after the client predicted it would not be, and the refusal lands in the transcript -
     * so posting the strip on delivery would be announcing the opposite of what the reader is about
     * to read.
     */
    it("offers an undo once the summary confirms, and it sends the inverse", () => {
      const controller = makeController();
      const store = createSessionStore();
      const { rerender } = render(
        <AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();

      rerender(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );
      expect(screen.getByRole("status").textContent).toMatch(/filed as done/i);

      fireEvent.click(screen.getByRole("button", { name: /^undo$/i }));
      expect(controller.setSessionDone).toHaveBeenNthCalledWith(2, "s-done", false);
      // Spent, not re-armed: a second offer worded the other way round is not what "undo" means.
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });

    /**
     * A command that never left the client changed nothing, so there is nothing to undo - even when
     * the flag then goes true, which is precisely the case that matters: it went true because
     * *somebody else* filed the session, and offering this reader an undo for another viewer's act
     * would be handing them a button that reverses work they never touched.
     */
    it("offers no undo for a command that was not delivered", () => {
      const controller = makeController();
      (controller.setSessionDone as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
      const store = createSessionStore();
      const { rerender } = render(
        <AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(controller.setSessionDone).toHaveBeenCalledWith("s-done", true);
      rerender(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ done: true })} />
        </AppProvider>,
      );
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });

    /**
     * The pane switching conversations must not carry the offer across. The header is handed a
     * `session` prop, so the new one renders *before* any effect could clear local state - and an
     * undo pressed in that window would have addressed whatever was now on screen.
     */
    it("does not offer another session's undo", () => {
      const controller = makeController();
      const store = createSessionStore();
      const { rerender } = render(
        <AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      // A different conversation, which happens to already be done - so the confirmation test alone
      // would be satisfied and only the id comparison can catch this.
      rerender(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ sessionId: "s-other", done: true })} />
        </AppProvider>,
      );

      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });

    /**
     * An undo the daemon would refuse is worse than no undo: the session can be awakened inside the
     * window, and the same prediction the button makes applies to reversing it. Here the reader
     * un-filed a running session (allowed), and putting it back would be refused (D4) - so the offer
     * is withdrawn rather than shown as a control that cannot work.
     */
    it("withdraws the undo when the inverse would be refused", () => {
      const controller = makeController();
      const store = createSessionStore();
      const running = { status: "running" as const, state: "alive" as const };
      const { rerender } = render(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ ...running, done: true })} />
        </AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /^not done$/i }));
      rerender(
        <AppProvider value={{ store, controller }}>
          <SessionHeader session={ended({ ...running, done: false })} />
        </AppProvider>,
      );

      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    });

    /** The offer expires. A permanent Undo beside a permanent toggle is two controls for one verb. */
    it("expires the undo", () => {
      vi.useFakeTimers();
      try {
        const controller = makeController();
        const store = createSessionStore();
        const { rerender } = render(
          <AppProvider value={{ store, controller }}><SessionHeader session={ended()} /></AppProvider>,
        );

        fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
        rerender(
          <AppProvider value={{ store, controller }}>
            <SessionHeader session={ended({ done: true })} />
          </AppProvider>,
        );
        expect(screen.getByRole("button", { name: /^undo$/i })).toBeDefined();

        act(() => { vi.advanceTimersByTime(13_000); });
        expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
        // The control itself still reverses the gesture, for as long as anybody wants.
        expect(screen.getByRole("button", { name: /^not done$/i })).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });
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

  it("reports the press, names the chord, and leaves the session alone", async () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ ...store.getState().keybindings, closeSession: "Ctrl+w" });
    const controller = makeController();
    const onClose = vi.fn();
    render(
      <AppProvider value={{ store, controller }}><SessionHeader session={session} onClose={onClose} /></AppProvider>,
    );
    const close = screen.getByRole("button", { name: "Close" });
    expect(close.getAttribute("title")).toBe("Close (Ctrl+W). The chat keeps running and stays in the sidebar.");
    // The 24px target the design system asks of an icon-only control.
    expect(close.className.split(/\s+/)).toEqual(expect.arrayContaining(["h-6", "w-6"]));
    await userEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(controller.setSessionDone).not.toHaveBeenCalled();
    expect(controller.detach).not.toHaveBeenCalled();
  });
});
