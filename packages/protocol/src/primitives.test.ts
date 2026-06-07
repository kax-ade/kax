import { describe, it, expect } from "vitest";
import { Vendor, SessionId, Timestamp } from "./primitives.js";

describe("Vendor", () => {
  it("accepts claude and codex", () => {
    expect(Vendor.parse("claude")).toBe("claude");
    expect(Vendor.parse("codex")).toBe("codex");
  });

  it("rejects unknown vendors", () => {
    expect(Vendor.safeParse("gemini").success).toBe(false);
  });
});

describe("SessionId", () => {
  it("rejects empty strings", () => {
    expect(SessionId.safeParse("").success).toBe(false);
    expect(SessionId.safeParse("s-1").success).toBe(true);
  });
});

describe("Timestamp", () => {
  it("accepts ISO 8601 and rejects junk", () => {
    expect(Timestamp.safeParse("2026-06-07T10:00:00Z").success).toBe(true);
    expect(Timestamp.safeParse("not-a-date").success).toBe(false);
  });
});
