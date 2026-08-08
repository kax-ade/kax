import { describe, it, expect } from "vitest";
import { assertUnderRoot, isUnderRoot, normalizePath } from "./index.js";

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
});

describe("assertUnderRoot", () => {
  it("returns the normalised path when contained", () => {
    expect(assertUnderRoot("/srv/p", "/srv/p/./a/../b")).toBe("/srv/p/b");
  });
  it("throws when it escapes", () => {
    expect(() => assertUnderRoot("/srv/p", "/srv/p/../q")).toThrow(/escapes root/);
  });
});
