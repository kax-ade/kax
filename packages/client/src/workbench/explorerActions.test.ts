import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import {
  pendingWorktreeDiscard,
  requestWorktreeDiscard,
  resetWorktreeDiscard,
  setWorktreeActionHost,
  setWorktreeRoots,
  subscribeToWorktreeDiscard,
  worktreeRootEntries,
  worktreeRootFor,
} from "./explorerActions.js";

/**
 * What the Explorer's context menu is allowed to offer on a root.
 *
 * The predicates are the retired Projects pane's, and they matter because they
 * are the difference between an action and an error: `WorktreeManager.remove`
 * rejects the primary checkout outright, and a provider with no merge capability
 * has no merge to run. Whether the *menu item* actually appears is a VS Code
 * `when` clause and is gated in `e2e/workbench.spec.ts`; what is testable here is
 * the set it is computed from.
 */

const GIT: ProjectInfo["vcs"]["capabilities"] = {
  isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false,
};

function project(over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "/work/cadre",
    vcs: { kind: "git", refKind: "branch", capabilities: GIT },
    defaultRef: "main",
    health: "ok",
    ...over,
  };
}

const MAIN: WorktreeInfo = {
  worktreeId: "wt-main", projectId: "p-1", ref: "main", path: "/work/cadre", isPrimary: true,
  status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-15T09:00:00.000Z",
};
const FEATURE: WorktreeInfo = {
  worktreeId: "wt-x", projectId: "p-1", ref: "feat/x", path: "/work/cadre-x", isPrimary: false,
  status: { state: "dirty", changedFiles: 2 }, lastActivityAt: "2026-06-15T09:20:00.000Z",
};

describe("worktreeRootEntries", () => {
  it("addresses each worktree by the same cadre:// URI the Explorer root has", () => {
    const entries = worktreeRootEntries({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN, FEATURE]]]),
    });
    expect(entries.map((entry) => entry.uri)).toEqual([
      "cadre://m-1/work/cadre",
      "cadre://m-1/work/cadre-x",
    ]);
  });

  it("never offers discard on the primary checkout", () => {
    const entries = worktreeRootEntries({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN, FEATURE]]]),
    });
    expect(entries.map((entry) => [entry.ref, entry.canDiscard])).toEqual([
      ["main", false],
      ["feat/x", true],
    ]);
  });

  it("offers no merge when the provider cannot merge", () => {
    const entries = worktreeRootEntries({
      projects: [project({ vcs: { kind: "none", refKind: "branch", capabilities: { ...GIT, merge: false } } })],
      worktrees: new Map([["p-1", [FEATURE]]]),
    });
    expect(entries[0]!.canMerge).toBe(false);
  });

  it("has nothing to offer for a project whose worktree list has not arrived", () => {
    expect(worktreeRootEntries({ projects: [project()], worktrees: new Map() })).toEqual([]);
  });
});

/**
 * Discard asks first.
 *
 * The command sat on an Explorer context menu and dispatched `worktree.remove` on the click: no
 * dialog, no undo, and one mis-aimed right-click away from throwing an agent's checkout off disk.
 * What is testable here is the request the command publishes and who is allowed to answer it; that a
 * *menu* click raises it at all is gated in `e2e/workbench-feedback.spec.ts`.
 */
describe("discarding a worktree", () => {
  afterEach(() => {
    resetWorktreeDiscard();
    setWorktreeActionHost(undefined);
  });

  const entry = worktreeRootEntries({ projects: [project()], worktrees: new Map([["p-1", [FEATURE]]]) })[0]!;

  it("dispatches nothing until the request is confirmed", () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });

    requestWorktreeDiscard(entry);

    expect(discard).not.toHaveBeenCalled();
    // Named by ref: two worktrees of one project are told apart by nothing else, so the prompt has
    // to be able to say which one was right-clicked.
    expect(pendingWorktreeDiscard()).toMatchObject({ worktreeId: "wt-x", ref: "feat/x" });
  });

  it("dispatches exactly once when it is", () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    requestWorktreeDiscard(entry);

    const pending = pendingWorktreeDiscard()!;
    pending.confirm();
    // A second click on a button that has already gone: the handle survives in the closure of a
    // render that has not been thrown away yet.
    pending.confirm();

    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith("wt-x");
    expect(pendingWorktreeDiscard()).toBeUndefined();
  });

  it("dispatches nothing when it is declined", () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    requestWorktreeDiscard(entry);

    pendingWorktreeDiscard()!.cancel();

    expect(discard).not.toHaveBeenCalled();
    expect(pendingWorktreeDiscard()).toBeUndefined();
  });

  /**
   * A superseded prompt is one nobody agreed to. Holding a stale handle and pressing its confirm must
   * not discard the worktree the reader is now being asked about - nor the one they walked away from.
   */
  it("never lets a superseded request discard anything", () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    requestWorktreeDiscard(entry);
    const stale = pendingWorktreeDiscard()!;

    requestWorktreeDiscard({ ...entry, worktreeId: "wt-y", ref: "feat/y" });
    stale.confirm();

    expect(discard).not.toHaveBeenCalled();
    expect(pendingWorktreeDiscard()?.worktreeId).toBe("wt-y");
  });

  /**
   * A prompt whose root has gone is withdrawn rather than left to be answered.
   *
   * The request holds a `worktreeId`, and that id means something only to the daemon it came from - so
   * a context switch with the dialog open would otherwise let a confirmation dispatch it at a
   * different machine's daemon. The same guard covers the plain cases: the project was removed, or
   * somebody else discarded the worktree while the reader was reading about it.
   */
  it("withdraws a prompt when its root leaves the tree", () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    setWorktreeRoots([entry]);
    requestWorktreeDiscard(entry);
    const stale = pendingWorktreeDiscard()!;

    setWorktreeRoots([]);

    expect(pendingWorktreeDiscard()).toBeUndefined();
    stale.confirm();
    expect(discard).not.toHaveBeenCalled();
  });

  it("leaves a prompt alone while its root is still there", () => {
    setWorktreeActionHost({ merge: vi.fn(), discard: vi.fn() });
    setWorktreeRoots([entry]);
    requestWorktreeDiscard(entry);

    // The roots are republished on every store update - a transcript line must not dismiss the prompt.
    setWorktreeRoots([entry]);

    expect(pendingWorktreeDiscard()?.worktreeId).toBe("wt-x");
  });

  it("tells its subscribers when a request appears and when it is answered", () => {
    setWorktreeActionHost({ merge: vi.fn(), discard: vi.fn() });
    const seen: (string | undefined)[] = [];
    const unsubscribe = subscribeToWorktreeDiscard(() => seen.push(pendingWorktreeDiscard()?.ref));

    requestWorktreeDiscard(entry);
    pendingWorktreeDiscard()!.cancel();
    unsubscribe();
    requestWorktreeDiscard(entry);

    expect(seen).toEqual(["feat/x", undefined]);
  });
});

describe("setWorktreeRoots", () => {
  // The commands resolve through this map rather than trusting the menu: a keybinding or the
  // command palette can invoke them with anything, and a merge at the wrong worktree is not a
  // recoverable mistake.
  it("is what the commands resolve a URI through, and forgets what it replaces", () => {
    setWorktreeRoots(worktreeRootEntries({ projects: [project()], worktrees: new Map([["p-1", [FEATURE]]]) }));
    expect(worktreeRootFor("cadre://m-1/work/cadre-x")?.worktreeId).toBe("wt-x");

    setWorktreeRoots([]);
    expect(worktreeRootFor("cadre://m-1/work/cadre-x")).toBeUndefined();
  });
});
