import { describe, expect, it } from "vitest";
import { formatBytes } from "./idleWorktrees.js";

describe("formatBytes", () => {
  it("says sizes in decimal units, one decimal under ten", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(1_200_000_000)).toBe("1.2 GB");
    expect(formatBytes(340_000_000)).toBe("340 MB");
    expect(formatBytes(5_000_000_000_000_000)).toBe("5000 TB");
  });
});
