import { describe, it, expect } from "vitest";
import { assertUnderRoot, isUnderRoot } from "./sandbox.js";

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
});
