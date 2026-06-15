import { describe, expect, it } from "vitest";
import { formatLease } from "./turn.js";

describe("formatLease", () => {
  it("formats the UTC hour and minute from an ISO timestamp", () => {
    expect(formatLease("2026-06-15T09:35:00.000Z")).toBe("09:35");
    expect(formatLease("2026-06-15T18:07:00.000Z")).toBe("18:07");
  });

  it("does not use local timezone formatting", () => {
    expect(formatLease("2026-06-15T23:05:00.000Z")).toBe("23:05");
  });
});
