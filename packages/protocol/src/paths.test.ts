import { describe, it, expect } from "vitest";
import {
  PathStyle, PathStyleField, assertUnderRoot, inferPathStyle, isUnderRoot, normalizePath,
  pathStyleForPlatform, usesWindowsPaths,
} from "./index.js";

describe("normalizePath", () => {
  it("converts backslashes and collapses . and duplicate separators", () => {
    expect(normalizePath("C:\\a\\.\\b\\\\c")).toBe("C:/a/b/c");
    expect(normalizePath("/a/./b//c/")).toBe("/a/b/c");
  });
  it("resolves .. against earlier segments", () => {
    expect(normalizePath("/a/b/../c")).toBe("/a/c");
    expect(normalizePath("/a/b/../../c")).toBe("/c");
  });
  it("keeps leading .. rather than silently dropping an escape", () => {
    expect(normalizePath("../x")).toBe("../x");
    expect(normalizePath("../../x")).toBe("../../x");
  });
  it("preserves the drive letter and absoluteness", () => {
    expect(normalizePath("C:/a")).toBe("C:/a");
    expect(normalizePath("a/b")).toBe("a/b");
  });
  it("retains a UNC server and share when simplifying the rest of the path", () => {
    expect(normalizePath("\\\\server\\share\\src\\..\\file.txt")).toBe("//server/share/file.txt");
    expect(normalizePath("//server/share/")).toBe("//server/share");
    expect(normalizePath("//server/share/..")).toBe("//server/share");
  });
  it("bounds absolute paths at their root while preserving drive-relative parents", () => {
    expect(normalizePath("/../home")).toBe("/home");
    expect(normalizePath("C:/../work")).toBe("C:/work");
    expect(normalizePath("C:../work")).toBe("C:../work");
    expect(normalizePath("//srv/data", "posix")).toBe("/srv/data");
  });
});

describe("isUnderRoot", () => {
  it("accepts the root itself and anything beneath it", () => {
    expect(isUnderRoot("/srv/project", "/srv/project")).toBe(true);
    expect(isUnderRoot("/srv/project", "/srv/project/src/a.ts")).toBe(true);
    expect(isUnderRoot("/srv/project/", "/srv/project/src")).toBe(true);
  });
  it("rejects a sibling that merely shares a prefix", () => {
    expect(isUnderRoot("/srv/project", "/srv/project-secrets/x")).toBe(false);
  });
  it("rejects a .. escape however it is spelled", () => {
    expect(isUnderRoot("/srv/project", "/srv/project/../secret")).toBe(false);
    expect(isUnderRoot("/srv/project", "/srv/project/a/../../secret")).toBe(false);
    expect(isUnderRoot("C:\\srv\\project", "C:\\srv\\project\\..\\secret")).toBe(false);
  });
  it("treats separators as interchangeable", () => {
    expect(isUnderRoot("C:\\srv\\project", "C:/srv/project/src/a.ts")).toBe(true);
  });
  it("keeps UNC shares distinct from each other and from the POSIX root", () => {
    expect(isUnderRoot("\\\\server\\share", "//server/share/notes.txt")).toBe(true);
    expect(isUnderRoot("//server/share", "//server/shared/notes.txt")).toBe(false);
    expect(isUnderRoot("/", "//server/share/notes.txt")).toBe(false);
  });
});

describe("assertUnderRoot", () => {
  it("returns the normalised path when contained", () => {
    expect(assertUnderRoot("/srv/p", "/srv/p/./a/../b")).toBe("/srv/p/b");
  });
  it("throws when it escapes", () => {
    expect(() => assertUnderRoot("/srv/p", "/srv/p/../q")).toThrow(/escapes root/);
  });
});

describe("PathStyle", () => {
  it("names the two path rules and nothing else", () => {
    expect(PathStyle.parse("windows")).toBe("windows");
    expect(PathStyle.parse("posix")).toBe("posix");
    expect(PathStyle.safeParse("darwin").success).toBe(false);
  });

  it("degrades a style it does not recognise to unknown rather than failing the message", () => {
    // New daemon, old client: an enum member added later must not take the whole `MachineInfo` down
    // with it. `.catch(undefined)` is what keeps the additive rule true in that direction.
    expect(PathStyleField.parse(undefined)).toBeUndefined();
    expect(PathStyleField.parse("windows")).toBe("windows");
    expect(PathStyleField.parse("vms")).toBeUndefined();
  });

  it("maps a Node platform onto a rule, not onto an OS family", () => {
    expect(pathStyleForPlatform("win32")).toBe("windows");
    expect(pathStyleForPlatform("linux")).toBe("posix");
    // macOS is `posix` on purpose: a case-insensitive *volume* is not a case-insensitive *syntax*,
    // and folding would let /srv/Root/secret pass a root check for /srv/root.
    expect(pathStyleForPlatform("darwin")).toBe("posix");
  });
});

describe("inferPathStyle", () => {
  it("reads the evidence a POSIX absolute path cannot carry", () => {
    expect(inferPathStyle("C:/work/cadre")).toBe("windows");
    expect(inferPathStyle("c:\\work\\cadre")).toBe("windows");
    expect(inferPathStyle("\\\\server\\share")).toBe("windows");
    expect(inferPathStyle("//server/share")).toBe("windows");
    expect(inferPathStyle("/home/me/proj")).toBe("posix");
    expect(inferPathStyle("")).toBe("posix");
  });
});

describe("usesWindowsPaths", () => {
  it("prefers what the machine said", () => {
    // The whole point: a machine that says `posix` is read as posix even by a client on Windows,
    // and one that says `windows` is read as Windows even by a client on Linux.
    expect(usesWindowsPaths("posix", "/home/me")).toBe(false);
    expect(usesWindowsPaths("windows", "C:/work")).toBe(true);
    // Stated over inferred, even where the two disagree: `/c:` is an ordinary directory on a
    // machine that told us it is posix.
    expect(usesWindowsPaths("posix", "C:/work")).toBe(false);
  });

  it("falls back to the path's own shape when the machine did not say", () => {
    expect(usesWindowsPaths(undefined, "C:/work/cadre")).toBe(true);
    expect(usesWindowsPaths(undefined, "/home/me/proj")).toBe(false);
  });
});
