import { describe, it, expect } from "vitest";
import { Vendor, SessionId, Timestamp } from "./primitives.js";
import { ProjectId, WorktreeId } from "./primitives.js";

describe("Vendor", () => {
  it("accepts the three vendors CADRE drives", () => {
    expect(Vendor.parse("claude")).toBe("claude");
    expect(Vendor.parse("codex")).toBe("codex");
    // The ACP batch, D11: Gemini CLI alone, because it is the only agent with verified native
    // in-tree ACP support and therefore needs no Node bridge (D3).
    expect(Vendor.parse("gemini")).toBe("gemini");
  });

  it("rejects unknown vendors, because the enum is closed on purpose (D8)", () => {
    // Every new agent is a protocol change shipped to all peers. The compiler finding each
    // exhaustive switch site is the benefit that cost buys.
    expect(Vendor.safeParse("goose").success).toBe(false);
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

describe("vcs primitives", () => {
  it("ProjectId and WorktreeId accept non-empty strings and reject empty", () => {
    expect(ProjectId.parse("prj-1")).toBe("prj-1");
    expect(WorktreeId.parse("wt-1")).toBe("wt-1");
    expect(ProjectId.safeParse("").success).toBe(false);
    expect(WorktreeId.safeParse("").success).toBe(false);
  });
});
