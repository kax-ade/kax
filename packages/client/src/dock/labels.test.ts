import { describe, it, expect } from "vitest";
import { fileTabLabels } from "./labels.js";

describe("fileTabLabels", () => {
  it("uses the basename when unique", () => {
    const l = fileTabLabels(["/a/foo.ts", "/a/bar.ts"]);
    expect(l.get("/a/foo.ts")).toBe("foo.ts");
    expect(l.get("/a/bar.ts")).toBe("bar.ts");
  });
  it("disambiguates duplicate basenames with the minimal parent segments", () => {
    const l = fileTabLabels(["/proj/src/index.ts", "/proj/lib/index.ts"]);
    expect(l.get("/proj/src/index.ts")).toBe("src/index.ts");
    expect(l.get("/proj/lib/index.ts")).toBe("lib/index.ts");
  });
  it("extends further when parents also clash", () => {
    const l = fileTabLabels(["/proj/x/a/index.ts", "/proj/y/a/index.ts"]);
    expect(l.get("/proj/x/a/index.ts")).toBe("x/a/index.ts");
    expect(l.get("/proj/y/a/index.ts")).toBe("y/a/index.ts");
  });
  it("keeps a non-duplicated basename as basename even when others duplicate", () => {
    const l = fileTabLabels(["/a/index.ts", "/b/index.ts", "/c/readme.md"]);
    expect(l.get("/c/readme.md")).toBe("readme.md");
    expect(l.get("/a/index.ts")).toBe("a/index.ts");
  });
});
