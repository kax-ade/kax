import { describe, expect, it } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@kax/protocol";
import { isTempPath, scopeTurnFiles, sessionCheckouts, type ScopeContext } from "./editScope.js";
import type { FileDiff } from "./fileEdits.js";

const file = (path: string): FileDiff => ({ path, change: "modified", binary: false, rewritten: false, added: 1, removed: 0, edits: [] });

const project = { projectId: "p-1", machineId: "m-1", name: "kax", path: "/work/kax" } as unknown as ProjectInfo;
const worktree = (path: string, isPrimary = false) => ({ worktreeId: path, projectId: "p-1", ref: "b", path, isPrimary }) as unknown as WorktreeInfo;
const worktrees = new Map([["p-1", [worktree("/work/kax", true), worktree("/work/kax/.claude/worktrees/fix-a"), worktree("/work/kax-sibling")]]]);
const inRepo: ScopeContext = { cwd: "/work/kax", repoRoot: "/work/kax", projects: [project], worktrees };

const shown = (context: ScopeContext, paths: string[]) => {
  const scope = scopeTurnFiles(paths.map(file), context);
  return {
    workspace: scope.workspace.map((entry) => [entry.checkout?.name, entry.display]),
    outside: scope.outside.map((entry) => [entry.display, entry.temp]),
    checkouts: scope.checkouts.map((checkout) => checkout.name),
    home: scope.home?.name,
  };
};

describe("scopeTurnFiles", () => {
  it("shows a file of the session's own checkout relative to it", () => {
    expect(shown(inRepo, ["/work/kax/src/a.ts"])).toEqual({ workspace: [["kax", "src/a.ts"]], outside: [], checkouts: ["kax"], home: "kax" });
  });

  it("strips a nested worktree's prefix and names the worktree instead", () => {
    const scope = shown(inRepo, ["/work/kax/.claude/worktrees/fix-a/crates/x.rs"]);
    expect(scope.workspace).toEqual([["fix-a", "crates/x.rs"]]);
    expect(scope.checkouts).toEqual(["fix-a"]);
    expect(scope.home).toBe("kax");
  });

  it("counts a sibling worktree as workspace, which no path prefix could", () => {
    expect(shown(inRepo, ["/work/kax-sibling/a.ts"]).workspace).toEqual([["kax-sibling", "a.ts"]]);
  });

  it("does not take a folder that merely shares a prefix for a checkout", () => {
    expect(shown(inRepo, ["/work/kax-other/a.ts"]).outside).toEqual([["/work/kax-other/a.ts", false]]);
  });

  it("keeps the checkouts apart when one turn edits more than one", () => {
    const scope = shown(inRepo, ["/work/kax/README.md", "/work/kax/.claude/worktrees/fix-a/README.md"]);
    expect(scope.workspace).toEqual([["kax", "README.md"], ["fix-a", "README.md"]]);
    expect(scope.checkouts).toEqual(["kax", "fix-a"]);
  });

  it("puts files outside the workspace last, temp ones after the rest", () => {
    const scope = shown(inRepo, ["/tmp/scratch.sh", "/Users/me/.zshrc", "/work/kax/a.ts", "/private/var/folders/xy/T/b.txt"]);
    expect(scope.workspace).toEqual([["kax", "a.ts"]]);
    expect(scope.outside).toEqual([["/Users/me/.zshrc", false], ["/tmp/scratch.sh", true], ["/private/var/folders/xy/T/b.txt", true]]);
  });

  it("treats a relative path as the session's own", () => {
    expect(shown(inRepo, ["src/a.ts"]).workspace).toEqual([["kax", "src/a.ts"]]);
  });

  it("judges a relative path by where it lands, not how it is written", () => {
    expect(shown(inRepo, ["../kax-other/x.ts", "./src/../lib/y.ts"])).toMatchObject({
      workspace: [["kax", "lib/y.ts"]],
      outside: [["/work/kax-other/x.ts", false]],
    });
    expect(shown(inRepo, ["../kax-sibling/z.ts"]).workspace).toEqual([["kax-sibling", "z.ts"]]);
    expect(shown({ cwd: "/", projects: [], worktrees: new Map() }, ["../../tmp/a.sh"]).outside).toEqual([["/tmp/a.sh", true]]);
  });

  it("shows a relative path from a subfolder session the way its absolute twin is shown", () => {
    const sub = { ...inRepo, cwd: "/work/kax/packages/client" };
    expect(shown(sub, ["src/a.ts", "/work/kax/packages/client/src/a.ts"]).workspace).toEqual([
      ["kax", "packages/client/src/a.ts"], ["kax", "packages/client/src/a.ts"],
    ]);
  });

  it("cuts the display where the match was, whatever the separators", () => {
    expect(shown(inRepo, ["/work/kax//src/a.ts"]).workspace).toEqual([["kax", "src/a.ts"]]);
    expect(shown({ cwd: "C:\\work\\\\kax\\", projects: [], worktrees: new Map() }, ["C:/work/kax/src/b.ts"]).workspace).toEqual([["kax", "src/b.ts"]]);
  });

  it("takes no worktrees from a project of another machine", () => {
    const elsewhere = { ...inRepo, cwd: "/work/kax", repoRoot: undefined, projectId: "p-1", projects: [] };
    expect(shown(elsewhere, ["/work/kax-sibling/a.ts"]).outside).toEqual([["/work/kax-sibling/a.ts", false]]);
  });

  it("puts a relative path outside when the session has no folder to resolve it against", () => {
    const scope = shown({ repoRoot: "/work/kax", projects: [], worktrees: new Map() }, ["src/a.ts", "/work/kax/b.ts"]);
    expect(scope.workspace).toEqual([["kax", "b.ts"]]);
    expect(scope.outside).toEqual([["src/a.ts", false]]);
  });

  it("keeps a session started in a subfolder in its repository's one checkout", () => {
    const scope = shown({ ...inRepo, cwd: "/work/kax/packages/client" }, ["/work/kax/packages/client/a.ts", "/work/kax/b.ts"]);
    expect(scope.workspace).toEqual([["kax", "packages/client/a.ts"], ["kax", "b.ts"]]);
    expect(scope.checkouts).toEqual(["kax"]);
  });

  it("falls back to the session's folder when it is in no project", () => {
    const scope = shown({ cwd: "/home/me/notes", projects: [], worktrees: new Map() }, ["/home/me/notes/todo.md", "/home/me/other.md"]);
    expect(scope.workspace).toEqual([["notes", "todo.md"]]);
    expect(scope.outside).toEqual([["/home/me/other.md", false]]);
  });

  it("matches Windows paths whatever their separators and case", () => {
    const context: ScopeContext = { cwd: "C:\\Work\\Kax", projects: [], worktrees: new Map() };
    expect(shown(context, ["c:/work/kax/src/a.ts"]).workspace).toEqual([["Kax", "src/a.ts"]]);
    expect(shown(context, ["C:\\Work\\Kax\\src\\b.ts"]).workspace).toEqual([["Kax", "src/b.ts"]]);
  });
});

describe("sessionCheckouts", () => {
  it("lists each folder once, the project's worktrees included", () => {
    expect(sessionCheckouts(inRepo).map((checkout) => checkout.root)).toEqual([
      "/work/kax", "/work/kax/.claude/worktrees/fix-a", "/work/kax-sibling",
    ]);
  });
});

describe("isTempPath", () => {
  it.each([
    ["/tmp/a", true],
    ["/private/tmp/a", true],
    ["/var/folders/x/T/a", true],
    ["/var/tmp/a", true],
    ["C:\\Users\\me\\AppData\\Local\\Temp\\a.ps1", true],
    ["C:/Windows/Temp/a", true],
    ["/tmpfiles/a", false],
    ["/work/tmp/a", false],
    ["/Users/me/a", false],
  ])("%s → %s", (path, temp) => {
    expect(isTempPath(path)).toBe(temp);
  });
});
