import { describe, it, expect } from "vitest";
import { EventKind, ApprovalResolvedData, PermissionWithdrawnData } from "./index.js";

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

/**
 * The withdrawal is a *different kind of statement* from a resolution, and the schema is what keeps
 * it one. An `approval_resolved` names a person; a `permission_withdrawn` exists precisely because
 * nobody decided, so it must never grow a field that could be read as one.
 */
describe("permission withdrawal schema", () => {
  it("EventKind includes permission_withdrawn", () => {
    expect(EventKind.options).toContain("permission_withdrawn");
  });

  it("parses a withdrawal for each cause it models", () => {
    for (const cause of ["expired", "session_ended", "rebound"]) {
      const data = { requestId: "r-1", cause, reason: "nobody answered" };
      expect(PermissionWithdrawnData.parse(data)).toEqual(data);
    }
  });

  it("rejects a cause it does not model, rather than passing it through as text", () => {
    expect(() => PermissionWithdrawnData.parse({ requestId: "r-1", cause: "vibes", reason: "x" })).toThrow();
  });

  /**
   * The load-bearing one. A withdrawal that carried `userId` / `name` / `decision` would be
   * indistinguishable from a decision in the archive - which is the exact defect this event was
   * added instead of a synthetic `approval_resolved` to avoid. Zod strips unknown keys, so what this
   * pins is that the parsed value can never *contain* an identity.
   */
  it("strips any identity smuggled into a withdrawal", () => {
    const parsed = PermissionWithdrawnData.parse({
      requestId: "r-1", cause: "expired", reason: "nobody answered",
      userId: "u-1", name: "Alice", decision: "allow",
    });
    expect(parsed).toEqual({ requestId: "r-1", cause: "expired", reason: "nobody answered" });
    expect(Object.keys(parsed).sort()).toEqual(["cause", "reason", "requestId"]);
  });
});
