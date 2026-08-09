import { describe, expect, it } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { setWorktreeRoots, worktreeRootEntries, worktreeRootFor } from "./explorerActions.js";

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
