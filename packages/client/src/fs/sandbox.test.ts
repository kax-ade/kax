import { describe, it, expect } from "vitest";
import { assertUnderRoot, isUnderRoot, normalize } from "./sandbox.js";

describe("sandbox", () => {
  const root = "/home/u/proj";

  it("accepts the root and descendants", () => {
    expect(assertUnderRoot(root, "/home/u/proj")).toBe("/home/u/proj");
    expect(assertUnderRoot(root, "/home/u/proj/src/index.ts")).toBe("/home/u/proj/src/index.ts");
  });

  it("normalizes . and redundant separators", () => {
    expect(assertUnderRoot(root, "/home/u/proj/./src//a.ts")).toBe("/home/u/proj/src/a.ts");
  });

  it("rejects parent-escape and outside paths", () => {
    expect(() => assertUnderRoot(root, "/home/u/proj/../secret")).toThrow();
    expect(() => assertUnderRoot(root, "/etc/passwd")).toThrow();
    expect(isUnderRoot(root, "/home/u/other")).toBe(false);
  });

  it("handles windows-style separators by normalizing to forward slashes", () => {
    expect(assertUnderRoot("C:/u/proj", "C:\\u\\proj\\src\\a.ts")).toBe("C:/u/proj/src/a.ts");
    expect(() => assertUnderRoot("C:/u/proj", "C:\\u\\evil")).toThrow();
  });
  it("uses the shared normalization for network shares and relative paths", () => {
    expect(assertUnderRoot("\\\\office\\shared", "//office/shared/drafts/../plan.txt"))
      .toBe("//office/shared/plan.txt");
    expect(normalize("C:/../work")).toBe("C:/work");
    expect(normalize("../work")).toBe("../work");
  });
});

describe("normalize", () => {
  it("converts backslashes to forward slashes", () => {
    expect(normalize("C:\\Users\\a\\b.ts")).toBe("C:/Users/a/b.ts");
  });

  it("resolves . and .. segments", () => {
    expect(normalize("/a/b/../c/./d.ts")).toBe("/a/c/d.ts");
  });

  it("is idempotent", () => {
    expect(normalize(normalize("C:\\a\\..\\b"))).toBe(normalize("C:\\a\\..\\b"));
  });
});
