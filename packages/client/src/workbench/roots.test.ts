import { describe, expect, it } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { basename, explorerRoots } from "./roots.js";

/**
 * The rule the Explorer's tree is built from, tested where it is a pure function.
 *
 * Everything downstream of this - registering the roots, naming the folders,
 * relabelling one in place - is VS Code plumbing and is gated in
 * `e2e/workbench.spec.ts` against the real services. What lives here is the part
 * with judgement in it: which directories are roots at all, and what they are
 * called.
 */

function project(over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "C:/work/cadre",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
    ...over,
  };
}

function worktree(over: Partial<WorktreeInfo> & Pick<WorktreeInfo, "worktreeId" | "ref" | "path">): WorktreeInfo {
  return {
    projectId: "p-1",
    isPrimary: false,
    status: { state: "clean", changedFiles: 0 },
    lastActivityAt: "2026-06-15T09:00:00.000Z",
    ...over,
  };
}

const MAIN = worktree({ worktreeId: "wt-main", ref: "main", path: "C:/work/cadre", isPrimary: true });
const FEATURE = worktree({ worktreeId: "wt-x", ref: "feat/x", path: "C:/work/cadre-x" });

describe("explorerRoots", () => {
  it("gives a project with no worktree list a root under its plain name", () => {
    expect(explorerRoots({ projects: [project()], worktrees: new Map(), sessions: [] })).toEqual([
      { machineId: "m-1", path: "C:/work/cadre", label: "cadre" },
    ]);
  });

  // The label is where the project/worktree relationship lives, because VS Code roots are flat and
  // `~/.cadre/worktrees` is outside the project directory - so nesting is not available at all.
  it("labels each worktree root 'project (ref)', primary first", () => {
    expect(
      explorerRoots({
        projects: [project()],
        worktrees: new Map([["p-1", [FEATURE, MAIN]]]),
        sessions: [],
      }),
    ).toEqual([
      { machineId: "m-1", path: "C:/work/cadre", label: "cadre (main)" },
      { machineId: "m-1", path: "C:/work/cadre-x", label: "cadre (feat/x)" },
    ]);
  });

  // The absence the old rule produced: nothing running in the primary checkout meant no root for it.
  it("shows the primary checkout with nothing running in it", () => {
    const roots = explorerRoots({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN, FEATURE]]]),
      sessions: [{ machineId: "m-1", cwd: "C:/work/cadre-x" }],
    });
    expect(roots.map((root) => root.label)).toEqual(["cadre (main)", "cadre (feat/x)"]);
  });

  it("adds nothing for a session inside a project root", () => {
    const roots = explorerRoots({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN]]]),
      sessions: [
        { machineId: "m-1", cwd: "C:/work/cadre" },
        { machineId: "m-1", cwd: "C:/work/cadre/packages/client" },
      ],
    });
    expect(roots).toEqual([{ machineId: "m-1", path: "C:/work/cadre", label: "cadre (main)" }]);
  });

  /**
   * The deliberate choice: an extra root is explainable, a session whose files the tree simply
   * cannot show is not - and a machine whose sessions were all discovered on disk has no
   * registered project at all.
   */
  it("gives a session outside every project a root named after its directory", () => {
    const roots = explorerRoots({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN]]]),
      sessions: [{ machineId: "m-1", cwd: "D:/scratch/api" }],
    });
    expect(roots.at(-1)).toEqual({ machineId: "m-1", path: "D:/scratch/api", label: "api" });
  });

  it("folds a nested session into the shallower session root above it", () => {
    const roots = explorerRoots({
      projects: [],
      worktrees: new Map(),
      sessions: [
        { machineId: "m-1", cwd: "D:/scratch/api/src" },
        { machineId: "m-1", cwd: "D:/scratch/api" },
      ],
    });
    expect(roots).toEqual([{ machineId: "m-1", path: "D:/scratch/api", label: "api" }]);
  });

  // Multi-machine is CADRE's normal case, so two roots that would answer to the same name are
  // named apart. Only the ambiguous ones: a single-machine user never sees a machine they did
  // not ask about.
  it("qualifies a label by machine only when two roots would share it", () => {
    const roots = explorerRoots({
      projects: [project(), project({ projectId: "p-2", machineId: "m-2" }), project({ projectId: "p-3", name: "zeta", path: "C:/work/zeta" })],
      worktrees: new Map(),
      sessions: [],
      machineNames: new Map([["m-1", "Studio"], ["m-2", "Laptop"]]),
    });
    expect(roots).toEqual([
      { machineId: "m-1", path: "C:/work/cadre", label: "cadre · Studio" },
      { machineId: "m-2", path: "C:/work/cadre", label: "cadre · Laptop" },
      { machineId: "m-1", path: "C:/work/zeta", label: "zeta" },
    ]);
  });

  it("falls back to the machine id when nothing names the machine", () => {
    const roots = explorerRoots({
      projects: [project(), project({ projectId: "p-2", machineId: "m-2" })],
      worktrees: new Map(),
      sessions: [],
    });
    expect(roots.map((root) => root.label)).toEqual(["cadre · m-1", "cadre · m-2"]);
  });

  // `fsProvider`'s single case-folding policy: folding everywhere would merge two different
  // checkouts on a case-sensitive filesystem, and the second tree would never appear.
  it("folds path case only when told the machine is Windows", () => {
    const input = {
      projects: [project(), project({ projectId: "p-2", path: "C:/Work/Cadre", name: "Cadre" })],
      worktrees: new Map(),
      sessions: [],
    };
    expect(explorerRoots({ ...input, windows: true })).toHaveLength(1);
    expect(explorerRoots({ ...input, windows: false })).toHaveLength(2);
  });

  it("normalizes paths and drops the ones that normalize to nothing", () => {
    const roots = explorerRoots({
      projects: [project({ path: "C:\\work\\cadre\\packages\\.." })],
      worktrees: new Map(),
      sessions: [{ machineId: "m-1", cwd: "" }, { machineId: "", cwd: "D:/x" }],
    });
    expect(roots).toEqual([{ machineId: "m-1", path: "C:/work/cadre", label: "cadre" }]);
  });

  it("orders projects by name so the tree does not depend on arrival order", () => {
    const roots = explorerRoots({
      projects: [project({ projectId: "p-2", name: "zeta", path: "C:/work/zeta" }), project()],
      worktrees: new Map(),
      sessions: [],
    });
    expect(roots.map((root) => root.label)).toEqual(["cadre", "zeta"]);
  });

  it("never lets a project root be displaced by a session in the same directory", () => {
    const roots = explorerRoots({
      projects: [project()],
      worktrees: new Map([["p-1", [MAIN]]]),
      sessions: [{ machineId: "m-1", cwd: "C:/work/cadre" }],
    });
    expect(roots).toEqual([{ machineId: "m-1", path: "C:/work/cadre", label: "cadre (main)" }]);
  });
});

describe("basename", () => {
  it("names a directory by its last segment, and a drive root by the drive", () => {
    expect(basename("C:/work/cadre")).toBe("cadre");
    expect(basename("C:/work/cadre/")).toBe("cadre");
    expect(basename("/srv/app")).toBe("app");
    expect(basename("C:/")).toBe("C:");
  });
});
