import { describe, it, expect } from "vitest";
import { EventKind, ApprovalResolvedData } from "./index.js";

describe("phase 3c approval schemas", () => {
  it("EventKind includes approval_resolved", () => {
    expect(EventKind.options).toContain("approval_resolved");
  });

  it("parses a valid ApprovalResolvedData payload", () => {
    const data = { requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" };
    expect(ApprovalResolvedData.parse(data)).toEqual(data);
  });

  it("rejects an ApprovalResolvedData missing the decider name", () => {
    const bad = { requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" };
    expect(() => ApprovalResolvedData.parse(bad)).toThrow();
  });
});
