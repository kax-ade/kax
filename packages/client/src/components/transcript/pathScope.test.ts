import { describe, expect, it } from "vitest";
import {
  classifyPath,
  containingFolder,
  resolveCandidates,
  resolveFilePath,
  type ScopeContext,
} from "./pathScope.js";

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

  it("resolves parent navigation within the filesystem root", () => {
    expect(resolveFilePath({ path: "../cadre/src/App.tsx" }, POSIX)).toBe("/work/cadre/src/App.tsx");
    expect(resolveFilePath({ path: "../shared/a.ts" }, POSIX)).toBe("/work/shared/a.ts");
    expect(resolveFilePath({ path: "C://work/.." }, POSIX)).toBe("C:/");
    expect(resolveFilePath({ path: "/c:/../etc/hosts" }, POSIX)).toBe("/etc/hosts");
  });

  it("refuses a relative path when there is no cwd to resolve it against", () => {
    expect(resolveFilePath({ path: "src/App.tsx" }, { ...POSIX, cwd: "" })).toBeUndefined();
  });

  it("refuses a relative path that climbs above the filesystem root", () => {
    expect(resolveFilePath({ path: "../../../../etc/hosts" }, { ...POSIX, cwd: "/work" }))
      .toBeUndefined();
  });

  it.each(["/work/../../etc/hosts", "C:\\..\\a.ts", "C://../a.ts"])(
    "refuses an absolute path that climbs above its root: %s",
    (path) => {
      expect(resolveFilePath({ path }, POSIX)).toBeUndefined();
      expect(resolveCandidates({ path }, POSIX)).toEqual([]);
    },
  );
});

/**
 * The list a real check iterates.
 *
 * A reading problem needs more than one answer: the writer may be in a subdirectory of the project
 * (`from src/a.ts, see b.ts`) and the file may be at the project root, and this client cannot ask
 * which. So it asks the machine about each in turn, and the order is what it tries first.
 */
describe("resolveCandidates", () => {
  it("returns the one absolute path, and nothing else, for an absolute reference", () => {
    expect(resolveCandidates({ path: "/etc/hosts" }, POSIX)).toEqual(["/etc/hosts"]);
  });

  it("tries the cwd first, then every root, and de-duplicates", () => {
    // `POSIX.cwd` is also `POSIX.roots[0].path`, so the worktree is the only additional candidate.
    expect(resolveCandidates({ path: "src/App.tsx" }, POSIX)).toEqual([
      "/work/cadre/src/App.tsx",
      "/home/me/.cadre/worktrees/feat-a/src/App.tsx",
    ]);
  });

  it("drops only the candidates that climb above their filesystem root", () => {
    // From /work/cadre, two parent segments reach /, while a third would climb above it.
    const context: ScopeContext = {
      cwd: "/work/cadre",
      roots: [{ kind: "worktree", path: "/home/me/.cadre/worktrees/feat-a" }],
    };
    expect(resolveCandidates({ path: "../../../etc/hosts" }, context)).toEqual([
      "/home/me/etc/hosts",
    ]);
    expect(resolveCandidates({ path: "../../etc/hosts" }, context)).toEqual([
      "/etc/hosts",
      "/home/me/.cadre/etc/hosts",
    ]);
  });

  it("has nothing to offer a relative path when there is no cwd and no root", () => {
    expect(resolveCandidates({ path: "src/App.tsx" }, { cwd: "", roots: [] })).toEqual([]);
  });

  /**
   * `~` used to be refused outright — "nothing in this client knows the machine's home directory".
   * That stopped being true when the provider started reading `fs.roots`, and these pin the two
   * halves of the rule: a home-relative path resolves **against the machine's home and nowhere
   * else** (not against cwd, which would be a guess), and with no home learned yet there is simply
   * no candidate, so the path renders as prose.
   */
  it("resolves a home-relative path against the machine's home", () => {
    const withHome: ScopeContext = { ...POSIX, home: "/home/me" };
    expect(resolveCandidates({ path: "~/.cadre/config.json" }, withHome)).toEqual([
      "/home/me/.cadre/config.json",
    ]);
    // A windows spelling of the same thing.
    expect(resolveCandidates({ path: "~\\.cadre\\config.json" }, { ...withHome, home: "C:/Users/me" }))
      .toEqual(["C:/Users/me/.cadre/config.json"]);
  });

  it("offers nothing for a home-relative path when the home is not known yet", () => {
    expect(resolveCandidates({ path: "~/.cadre/config.json" }, POSIX)).toEqual([]);
    expect(resolveCandidates({ path: "~/.cadre/config.json" }, { ...POSIX, home: "" })).toEqual([]);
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

describe("UNC paths", () => {
  const windows = { cwd: "C:/work", roots: [], pathStyle: "windows" as const };

  it("refuses a UNC path rather than resolving it to a folder at the drive root", () => {
    expect(resolveFilePath({ path: "\\\\fileserver\\share\\a.png" }, windows)).toBeUndefined();
    expect(resolveFilePath({ path: "//fileserver/share/a.png" }, windows)).toBeUndefined();
    expect(resolveCandidates({ path: "\\\\fileserver\\share\\a.png" }, windows)).toEqual([]);
  });

  it("refuses a relative path under a UNC working directory", () => {
    const share = { cwd: "\\\\fileserver\\share\\game", roots: [], pathStyle: "windows" as const };
    expect(resolveFilePath({ path: "art/a.png" }, share)).toBeUndefined();
  });

  it("still resolves both drive spellings", () => {
    expect(resolveFilePath({ path: "C:\\work\\.tools\\a.png" }, windows)).toBe("C:/work/.tools/a.png");
    expect(resolveFilePath({ path: "C:/work/.tools/a.png" }, windows)).toBe("C:/work/.tools/a.png");
    expect(resolveFilePath({ path: ".tools\\a.png" }, windows)).toBe("C:/work/.tools/a.png");
  });
});
