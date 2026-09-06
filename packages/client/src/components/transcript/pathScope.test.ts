import { describe, expect, it } from "vitest";
import { classifyPath, containingFolder, resolveFilePath, type ScopeContext } from "./pathScope.js";

const POSIX: ScopeContext = {
  cwd: "/work/cadre",
  roots: [
    { kind: "project", path: "/work/cadre" },
    { kind: "worktree", path: "/home/me/.cadre/worktrees/feat-a" },
  ],
  pathStyle: "posix",
};

describe("resolveFilePath", () => {
  it("joins a relative path onto the session cwd", () => {
    expect(resolveFilePath({ path: "src/App.tsx" }, POSIX)).toBe("/work/cadre/src/App.tsx");
  });

  it("leaves an absolute path alone, normalized", () => {
    expect(resolveFilePath({ path: "/etc/hosts" }, POSIX)).toBe("/etc/hosts");
    expect(resolveFilePath({ path: "C:\\work\\a.ts" }, POSIX)).toBe("C:/work/a.ts");
  });

  it("collapses a climb that stays inside the base", () => {
    expect(resolveFilePath({ path: "../cadre/src/App.tsx" }, POSIX)).toBe("/work/cadre/src/App.tsx");
  });

  it("refuses a relative path when there is no cwd to resolve it against", () => {
    expect(resolveFilePath({ path: "src/App.tsx" }, { ...POSIX, cwd: "" })).toBeUndefined();
  });

  it("refuses a climb that escapes its own base rather than guessing", () => {
    expect(resolveFilePath({ path: "../../../../etc/hosts" }, { ...POSIX, cwd: "/work" }))
      .toBeUndefined();
  });
});

describe("classifyPath", () => {
  it("calls a file under the cwd `cwd`", () => {
    expect(classifyPath("/work/cadre/src/App.tsx", POSIX)).toBe("cwd");
  });

  it("calls a file in a sibling worktree `worktree`", () => {
    expect(classifyPath("/home/me/.cadre/worktrees/feat-a/src/App.tsx", POSIX)).toBe("worktree");
  });

  it("calls a file in another project checkout `project`", () => {
    const context: ScopeContext = {
      ...POSIX,
      cwd: "/home/me/.cadre/worktrees/feat-a",
      roots: [{ kind: "project", path: "/work/cadre" }],
    };
    expect(classifyPath("/work/cadre/README.md", context)).toBe("project");
  });

  it("calls anything else `outside`", () => {
    expect(classifyPath("/etc/hosts", POSIX)).toBe("outside");
    expect(classifyPath("/tmp/scratch/report.md", POSIX)).toBe("outside");
  });

  it("prefers the nearest root when they nest", () => {
    const nested: ScopeContext = {
      cwd: "/work/cadre/packages/client",
      roots: [{ kind: "project", path: "/work/cadre" }],
      pathStyle: "posix",
    };
    expect(classifyPath("/work/cadre/packages/client/src/App.tsx", nested)).toBe("cwd");
    expect(classifyPath("/work/cadre/README.md", nested)).toBe("project");
  });

  it("folds case on a windows machine and not on a posix one", () => {
    const windows: ScopeContext = { cwd: "C:/Work/Cadre", roots: [], pathStyle: "windows" };
    expect(classifyPath("c:/work/cadre/src/App.tsx", windows)).toBe("cwd");

    const posix: ScopeContext = { cwd: "/work/Cadre", roots: [], pathStyle: "posix" };
    expect(classifyPath("/work/cadre/src/App.tsx", posix)).toBe("outside");
  });

  it("has no scope at all when the session has no cwd and no roots", () => {
    expect(classifyPath("/work/cadre/src/App.tsx", { cwd: "", roots: [] })).toBe("outside");
  });
});

describe("containingFolder", () => {
  it("names the folder a file is in", () => {
    expect(containingFolder("/work/cadre/src/App.tsx")).toBe("/work/cadre/src");
    expect(containingFolder("C:\\work\\a.ts")).toBe("C:/work");
  });

  it("keeps the slash on a root", () => {
    expect(containingFolder("/hosts")).toBe("/");
    expect(containingFolder("C:/a.ts")).toBe("C:/");
  });
});
