import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ORG_PROJECT_PREFIX, type ProjectEntry } from "../session-list.js";
import { ProjectEditPanel } from "./ProjectSettingsPage.js";
import { EnvironmentCheckPanel } from "../home/EnvironmentCheckPanel.js";

/**
 * The Worktrees page (#1138), as a user meets it: what it lists, what it offers when, and what it
 * does with a refusal.
 *
 * The daemon half of this feature is tested against real git (`cadre-daemon-support`); what can only
 * be tested here is the *decisions*: that a non-repository says so instead of drawing an empty list,
 * that an observer is not offered a control the daemon would refuse, that a missing checkout offers
 * only its removal, and — the one that matters most — that the remove confirmation asks a second,
 * narrower question when there are uncommitted files and sends `force` only if the reader answers it.
 */

const PROJECT: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

function entry(isolation: ProjectInfo["vcs"]["capabilities"]["isolation"] = "worktree"): ProjectEntry {
  return {
    key: `${ORG_PROJECT_PREFIX}op-1`,
    name: "cadre",
    path: "/work/cadre",
    kind: "registered",
    sessionCount: 0,
    checkouts: [{ project: { ...PROJECT, vcs: { ...PROJECT.vcs, capabilities: { ...PROJECT.vcs.capabilities, isolation } } } }],
    health: "ok",
  };
}

function worktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    worktreeId: "wt-1",
    projectId: "p-1",
    ref: "feat/one",
    path: "/home/u/.cadre/worktrees/cadre/feat-one",
    isPrimary: false,
    status: { state: "clean", changedFiles: 0 },
    ...overrides,
  };
}

/** The three controller calls this page makes, so a case can assert on the command and its flags. */
function stubController(overrides: Partial<Controller> = {}): Controller {
  return {
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(async () => worktree()),
    removeWorktree: vi.fn(async () => worktree()),
    openReview: vi.fn(),
    ...overrides,
  } as unknown as Controller;
}

function mount(
  options: {
    worktrees?: WorktreeInfo[];
    isolation?: ProjectInfo["vcs"]["capabilities"]["isolation"];
    controller?: Controller;
    permission?: "read" | "write" | "none";
    /** A session in `wt-1`, for the in-use and review paths. */
    sessionWorktreeId?: string;
  } = {},
) {
  const store = createSessionStore();
  // The local context: no relay, so `machineAccess` is absent and the page is writable, which is the
  // state three of the four cases below are about. An observer writes the map explicitly.
  store.getState().setActiveScope({ contextId: "local" });
  const list = options.worktrees ?? [worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" })];
  store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: PROJECT });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: list });
  if (options.permission !== undefined) {
    store.getState().setMachineAccess([{ machineId: "m-1", permission: options.permission }]);
  }
  if (options.sessionWorktreeId !== undefined) {
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: {
        sessionId: "s-1",
        machineId: "m-1",
        vendor: "claude",
        cwd: list.find((w) => w.worktreeId === options.sessionWorktreeId)?.path ?? "/work/cadre",
        name: "A chat",
        projectId: "p-1",
        worktreeId: options.sessionWorktreeId,
        status: "running",
        state: "alive",
        startedAt: "2026-10-01T00:00:00.000Z",
        lastSeq: 0,
      },
    });
  }
  const controller = options.controller ?? stubController();
  const view = render(
    <AppProvider value={{ store, controller }}>
      <ProjectEditPanel entry={entry(options.isolation)} machineId="m-1" machineName={undefined} section="worktrees" onSection={() => {}} />
    </AppProvider>,
  );
  return { store, controller, view };
}

/** The row for one ref, which is what every assertion below is scoped to. */
function row(ref: string): HTMLElement {
  const heading = screen.getByText(ref);
  const li = heading.closest("li");
  if (li === null) throw new Error(`no row for ${ref}`);
  return li;
}

describe("WorktreesSection", () => {
  it("lists a project's worktrees and asks the daemon for a fresh listing on open", async () => {
    const { controller } = mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1", ref: "feat/one" }),
      ],
    });

    expect(screen.getByText("feat/one")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    // The path, so a reader can tell two checkouts apart, and the state.
    expect(within(row("feat/one")).getByText("/home/u/.cadre/worktrees/cadre/feat-one")).toBeTruthy();
    expect(within(row("feat/one")).getByText("clean")).toBeTruthy();
    // A listing is a read of the disk, so the page asks for one rather than trusting the map.
    await waitFor(() => expect(controller.listWorktrees).toHaveBeenCalledWith("p-1"));
  });

  it("names the count of uncommitted files rather than only colouring the row", () => {
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1", status: { state: "dirty", changedFiles: 3 } }),
      ],
    });

    expect(within(row("feat/one")).getByText("3 uncommitted files")).toBeTruthy();
  });

  it("says a chat is running in a worktree", () => {
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
      sessionWorktreeId: "wt-1",
    });

    expect(within(row("feat/one")).getByText("a chat is running here")).toBeTruthy();
  });

  /*
    The empty state, which is the one screen a reader meets before they know what a worktree is. The
    sentence is the feature here, so it is asserted rather than the absence of rows.
  */
  it("explains what a worktree is when the repository has none", () => {
    mount({ worktrees: [worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" })] });

    expect(screen.getByText("This repository has no linked worktrees yet.")).toBeTruthy();
    expect(screen.getByText(/A worktree is a second checkout of this repository/)).toBeTruthy();
  });

  /*
    A folder that is not a repository must say so rather than draw an empty list: "no worktrees" is a
    claim about a repository, and this is not one.
  */
  it("says a folder that cannot isolate has no worktrees at all", () => {
    mount({ isolation: "none" });

    expect(screen.getByText(/not a repository CADRE can isolate/)).toBeTruthy();
    expect(screen.queryByText("This repository has no linked worktrees yet.")).toBeNull();
    // And no list, no creation.
    expect(screen.queryByLabelText("new worktree")).toBeNull();
  });

  /*
    The main checkout is listed — it is what the others are compared against — and it can never be
    removed. Asserted as the *absence of the control* rather than a disabled one, which is the rule the
    daemon also enforces (`cannot remove primary worktree`).
  */
  it("lists the main checkout and offers no removal for it", () => {
    mount();

    expect(within(row("main")).getByText("main checkout")).toBeTruthy();
    expect(within(row("main")).queryByLabelText(/^remove the worktree/)).toBeNull();
  });

  /*
    A directory deleted outside CADRE is still a row — it has to be, or it can never be cleaned up —
    and it offers only the removal: nothing can run in a directory that is not there.
  */
  it("marks a checkout whose directory is gone and offers only its removal", () => {
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-gone", ref: "feat/abandoned", missing: true }),
      ],
    });

    expect(within(row("feat/abandoned")).getByText("missing on disk")).toBeTruthy();
    expect(within(row("feat/abandoned")).queryByLabelText(/start a chat/)).toBeNull();
    expect(within(row("feat/abandoned")).getByLabelText(/remove the worktree record/)).toBeTruthy();
  });

  /*
    **#867, at the UI.** An observer may read this page and change nothing on it, so the three actions
    that change something are absent — not disabled, and not offered-then-refused.
  */
  it("hides the actions a role cannot perform, and says why", async () => {
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
      permission: "read",
    });

    expect(screen.queryByLabelText("new worktree")).toBeNull();
    expect(within(row("feat/one")).queryByLabelText(/^remove the worktree/)).toBeNull();
    expect(within(row("feat/one")).queryByLabelText(/start a chat/)).toBeNull();
    // The list is still readable — an observer may look, which is what the daemon allows too.
    expect(screen.getByText("feat/one")).toBeTruthy();
    // And the page says why there are no controls, rather than leaving a reader to guess.
    expect(screen.getByText(/owner or a collaborator/)).toBeTruthy();
  });

  it("creates a worktree with the typed branch and the default base", async () => {
    const create = vi.fn(async () => worktree({ ref: "feat/new" }));
    mount({
      worktrees: [worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" })],
      controller: stubController({ createWorktree: create }),
    });

    await userEvent.click(screen.getByLabelText("new worktree"));
    await userEvent.type(screen.getByLabelText("new worktree branch name"), "feat/new");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));

    // `main` is the project's reported default branch, so an empty base means exactly that — the same
    // value the composer's worktree control sends.
    await waitFor(() => expect(create).toHaveBeenCalledWith("p-1", "feat/new", "main"));
    expect(await screen.findByText(/Created feat\/new at/)).toBeTruthy();
  });

  /*
    **A name git will refuse is answered under the field, before anything is sent.** Reaching the
    daemon for `a..b` would spend a round trip to learn what the characters already say, and the reader
    would be looking at a notice somewhere else on the page when the answer came back.
  */
  it("refuses a name git cannot accept without asking the daemon", async () => {
    const create = vi.fn(async () => worktree());
    mount({
      worktrees: [worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" })],
      controller: stubController({ createWorktree: create }),
    });

    await userEvent.click(screen.getByLabelText("new worktree"));
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(screen.getByLabelText("new worktree branch name"), "a..b");

    expect(screen.getByText(/cannot contain ".."/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  /*
    The daemon's refusal, routed back to the field that caused it. This is the half that could not be
    decided in the browser — whether the name is free depends on the repository — so it is a round
    trip, and the sentence has to land in the dialog rather than in a notice behind it.
  */
  it("shows a refused branch name under the field", async () => {
    const create = vi.fn(async () => {
      throw new Error("git worktree add failed: fatal: a branch named 'taken' already exists");
    });
    mount({
      worktrees: [worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" })],
      controller: stubController({ createWorktree: create }),
    });

    await userEvent.click(screen.getByLabelText("new worktree"));
    await userEvent.type(screen.getByLabelText("new worktree branch name"), "taken");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByText(/already exists in another worktree/)).toBeTruthy();
    // The dialog stays open with the name still in it: retyping is the one thing the reader would owe.
    expect((screen.getByLabelText("new worktree branch name") as HTMLInputElement).value).toBe("taken");
  });

  /*
    **The confirmation states what is lost, and the branch is a separate decision from the folder.**
    Removing a checkout deletes it; the branch only goes if somebody says so, and the sentence on the
    checkbox says what that costs.
  */
  it("removes a clean worktree without touching its branch unless asked", async () => {
    const remove = vi.fn(async () => worktree());
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
      controller: stubController({ removeWorktree: remove }),
    });

    await userEvent.click(within(row("feat/one")).getByLabelText(/^remove the worktree /));
    expect(screen.getByText(/Anything you have not committed in it is gone/)).toBeTruthy();
    expect(screen.getByText(/A deleted branch is gone unless it was merged or pushed/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove worktree" }));

    // No `force`: a clean checkout needs none, and sending one would be consent nobody gave.
    await waitFor(() => expect(remove).toHaveBeenCalledWith("wt-1", false, false));
    expect(await screen.findByText(/Removed feat\/one/)).toBeTruthy();
  });

  it("passes deleteRef when the reader ticks the branch", async () => {
    const remove = vi.fn(async () => worktree());
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
      controller: stubController({ removeWorktree: remove }),
    });

    await userEvent.click(within(row("feat/one")).getByLabelText(/^remove the worktree /));
    await userEvent.click(screen.getByLabelText(/Also delete the branch/));
    await userEvent.click(screen.getByRole("button", { name: "Remove worktree" }));

    await waitFor(() => expect(remove).toHaveBeenCalledWith("wt-1", true, false));
  });

  /*
    **The dirty case: a second, narrower question.** Agreeing to remove a folder is not agreeing to
    destroy the files inside it, so the uncommitted work is named and `force` is sent only when the
    reader presses the button that says so.
  */
  it("asks again before deleting uncommitted files, and forces only when told", async () => {
    const remove = vi.fn(async () => worktree());
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1", status: { state: "dirty", changedFiles: 3 } }),
      ],
      controller: stubController({ removeWorktree: remove }),
    });

    await userEvent.click(within(row("feat/one")).getByLabelText(/^remove the worktree /));
    // Named, with the count, because "some files" is not something a reader can weigh.
    expect(screen.getByText("It has 3 uncommitted files, which will be deleted.")).toBeTruthy();
    // The plain Remove is *not* what is offered: this dialog has one affirmative and it is the forced
    // one, so a reader cannot delete the files by pressing the same button they pressed last time.
    expect(screen.queryByRole("button", { name: "Remove worktree" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Delete the files and remove" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("wt-1", false, true));
  });

  /*
    A refusal from the daemon — a live session in the checkout — is shown as it arrived. The dialog
    cannot know about the session, and paraphrasing the reason would be inventing one.
  */
  it("shows the daemon's refusal to remove, verbatim", async () => {
    const remove = vi.fn(async () => {
      throw new Error("a session is running in this worktree (1 running); stop it before removing the worktree");
    });
    mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
      controller: stubController({ removeWorktree: remove }),
    });

    await userEvent.click(within(row("feat/one")).getByLabelText(/^remove the worktree /));
    await userEvent.click(screen.getByRole("button", { name: "Remove worktree" }));

    // Scoped to the dialog: the sentence names the worktree by ref, and the row behind it says the
    // same words about the same checkout, so an unscoped query finds two.
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/a session is running in this worktree/)).toBeTruthy();
  });

  /*
    "Review changes" needs a conversation to own the tab, and says so rather than opening an empty
    panel. The `worktree.openReview` command is the daemon's validation of the id either way.
  */
  it("says a review needs a chat when no session is using the worktree", async () => {
    const { controller } = mount({
      worktrees: [
        worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" }),
        worktree({ worktreeId: "wt-1" }),
      ],
    });

    await userEvent.click(within(row("feat/one")).getByLabelText(/view the uncommitted changes/));

    expect(await screen.findByText(/Start a chat here first/)).toBeTruthy();
    expect(controller.openReview).not.toHaveBeenCalled();
  });
});

/*
  #1385: the daemon's `idle` verdict, drawn as "can be discarded", and the batch cleanup that removes
  only through `worktree.remove{onlyIfIdle}` after a confirmation.
*/
describe("idle worktrees", () => {
  const MAIN = worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" });

  it("marks an idle worktree as discardable and offers the cleanup with its count", () => {
    mount({ worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true }), worktree({ worktreeId: "wt-2", ref: "feat/two", path: "/w/two" })] });

    expect(within(row("feat/one")).getByText("idle — can be discarded")).toBeTruthy();
    expect(within(row("feat/two")).queryByText("idle — can be discarded")).toBeNull();
    expect(screen.getByRole("button", { name: /Clean up idle \(1\)/ })).toBeTruthy();
  });

  it("withdraws the verdict when the checkout changes or a chat starts in it", async () => {
    const busy = mount({ worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true })], sessionWorktreeId: "wt-1" });
    expect(within(row("feat/one")).queryByText("idle — can be discarded")).toBeNull();
    busy.view.unmount();

    const { store } = mount({ worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true })] });
    expect(within(row("feat/one")).getByText("idle — can be discarded")).toBeTruthy();
    act(() => store.getState().applyEvent({ type: "worktree.status", worktreeId: "wt-1", status: { state: "dirty", changedFiles: 1 } }));
    await waitFor(() => expect(within(row("feat/one")).queryByText("idle — can be discarded")).toBeNull());
    // Committed: clean again, but the new commit was never judged, so the verdict stays withdrawn.
    act(() => store.getState().applyEvent({ type: "worktree.status", worktreeId: "wt-1", status: { state: "clean", changedFiles: 0 } }));
    expect(within(row("feat/one")).queryByText("idle — can be discarded")).toBeNull();
    expect(screen.queryByRole("button", { name: /Clean up idle/ })).toBeNull();
  });

  it("measures on open, confirms before removing, and removes only with onlyIfIdle", async () => {
    const user = userEvent.setup();
    const removeWorktree = vi.fn(async (id: string) => {
      if (id === "wt-2") throw new Error("not removed, because it is no longer idle: the worktree has 1 uncommitted change: x.txt");
      return worktree({ worktreeId: id });
    });
    const controller = stubController({ removeWorktree } as Partial<Controller>);
    mount({
      controller,
      worktrees: [
        MAIN,
        worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true, diskBytes: 1_200_000_000 }),
        worktree({ worktreeId: "wt-2", ref: "feat/two", path: "/w/two", idle: true, diskBytes: 300_000_000 }),
      ],
    });

    await user.click(screen.getByRole("button", { name: /Clean up idle \(2\)/ }));
    expect(controller.listWorktrees).toHaveBeenCalledWith("p-1", { sizes: true });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("1.2 GB")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: /Remove 2 \(1\.5 GB\)/ }));
    // A confirmation, and nothing removed yet.
    expect(within(dialog).getByText(/Delete 2 worktree folders, freeing 1\.5 GB/)).toBeTruthy();
    expect(removeWorktree).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Delete 2" }));
    await waitFor(() => expect(removeWorktree).toHaveBeenCalledTimes(2));
    expect(removeWorktree).toHaveBeenCalledWith("wt-1", true, false, { onlyIfIdle: true });
    expect(removeWorktree).toHaveBeenCalledWith("wt-2", true, false, { onlyIfIdle: true });
    // The refusal is shown on its row.
    expect(await within(dialog).findByText(/no longer idle/)).toBeTruthy();
  });

  it("leaves out a worktree the reader unticks", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    mount({
      controller,
      worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true }), worktree({ worktreeId: "wt-2", ref: "feat/two", path: "/w/two", idle: true })],
    });
    await user.click(screen.getByRole("button", { name: /Clean up idle \(2\)/ }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByLabelText("remove the worktree feat/two"));
    await user.click(within(dialog).getByLabelText(/Also delete their branches/));
    await user.click(within(dialog).getByRole("button", { name: /Remove 1/ }));
    await user.click(within(dialog).getByRole("button", { name: "Delete 1" }));
    await waitFor(() => expect(controller.removeWorktree).toHaveBeenCalledTimes(1));
    expect(controller.removeWorktree).toHaveBeenCalledWith("wt-1", false, false, { onlyIfIdle: true });
  });

  it("keeps a measured size across a plain listing while the row stays idle", () => {
    const { store } = mount({ worktrees: [MAIN, worktree({ worktreeId: "wt-1", idle: true, diskBytes: 42 })] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [MAIN, worktree({ worktreeId: "wt-1", idle: true })] });
    expect(store.getState().worktrees.get("p-1")?.[1]?.diskBytes).toBe(42);
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [MAIN, worktree({ worktreeId: "wt-1" })] });
    expect(store.getState().worktrees.get("p-1")?.[1]?.diskBytes).toBeUndefined();
  });
});

describe("idle worktree cleanup, held state", () => {
  const MAIN = worktree({ worktreeId: "wt-main", ref: "main", isPrimary: true, path: "/work/cadre" });

  it("removes exactly the batch that was confirmed, not a row that arrived during the confirmation", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store } = mount({ controller, worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true })] });
    await user.click(screen.getByRole("button", { name: /Clean up idle \(1\)/ }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /Remove 1/ }));
    act(() => store.getState().applyEvent({
      type: "worktree.list.result",
      projectId: "p-1",
      worktrees: [MAIN, worktree({ worktreeId: "wt-1", ref: "feat/one", idle: true }), worktree({ worktreeId: "wt-2", ref: "feat/two", path: "/w/two", idle: true })],
    }));
    await user.click(within(dialog).getByRole("button", { name: "Delete 1" }));
    await waitFor(() => expect(controller.removeWorktree).toHaveBeenCalledTimes(1));
    expect(controller.removeWorktree).toHaveBeenCalledWith("wt-1", true, false, { onlyIfIdle: true });
  });

  it("keeps Home's cleanup open after the finding that opened it goes away", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setActiveScope({ contextId: "local" });
    store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: PROJECT });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [MAIN, worktree({ worktreeId: "wt-1", idle: true })] });
    const controller = stubController();
    const props = { machine: { machineId: "m-1", name: "Studio" }, checking: false, pending: false, onRedetect: () => {}, onRetest: () => {} };
    const finding = { id: "idle-worktrees", severity: "info" as const, message: "idleWorktrees" as const, params: { count: "1" }, fix: { kind: "reviewIdleWorktrees" as const } };
    const view = render(
      <AppProvider value={{ store, controller }}>
        <EnvironmentCheckPanel findings={[finding]} {...props} />
      </AppProvider>,
    );
    await user.click(screen.getByTestId("environment-fix-idle-worktrees"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <EnvironmentCheckPanel findings={[]} {...props} />
      </AppProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
