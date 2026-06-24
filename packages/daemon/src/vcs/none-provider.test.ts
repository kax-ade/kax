import { describe, it, expect } from "vitest";
import { NoneProvider } from "./none-provider.js";

describe("NoneProvider", () => {
  const p = new NoneProvider();
  it("advertises no capabilities", () => {
    expect(p.kind).toBe("none");
    expect(p.capabilities.isolation).toBe("none");
    expect(p.capabilities.branches).toBe(false);
  });
  it("detectRoot always matches (fallback) with the path as root", async () => {
    expect(await p.detectRoot("/any/dir")).toEqual({ root: "/any/dir" });
  });
  it("reports a clean, empty status and no worktrees", async () => {
    expect(await p.status("/d")).toEqual({ state: "clean", changedFiles: 0 });
    expect(await p.listWorktrees("/d")).toEqual([]);
    expect(await p.fileStatuses("/d")).toEqual([]);
    expect(await p.health("/d")).toBe("ok");
  });
});
