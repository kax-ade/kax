import { describe, it, expect } from "vitest";
import { EventKind, McpServerStatus, McpStatusData } from "./index.js";
import { openEnumMembers } from "./open-enum.js";

/**
 * The roster is a *replacement*, and its vocabulary is claude's — the two decisions that let a
 * client fold the array with no reconciliation and let codex's per-server notifications be folded
 * by its adapter rather than by every reader.
 */
describe("mcp_status schema", () => {
  it("EventKind includes mcp_status", () => {
    expect(EventKind.options).toContain("mcp_status");
  });

  it("models the five states claude reports, so codex's four map onto them without loss", () => {
    expect(openEnumMembers(McpServerStatus)).toEqual([
      "pending",
      "connected",
      "failed",
      "needs-auth",
      "disabled",
    ]);
  });

  it("parses a roster with the optional fields present and absent", () => {
    const data = {
      servers: [
        { name: "weather", status: "connected", origin: "session", tools: 3 },
        { name: "docs", status: "failed", origin: "vendor", error: "program not found" },
        { name: "later", status: "pending" },
      ],
    };
    expect(McpStatusData.parse(data)).toEqual(data);
  });

  it("degrades a status it has never heard of rather than dropping the roster", () => {
    const parsed = McpStatusData.parse({ servers: [{ name: "x", status: "hibernating" }] });
    expect(parsed.servers[0]?.status).toBe("hibernating");
  });

  it("an empty roster is a statement, and parses", () => {
    expect(McpStatusData.parse({ servers: [] })).toEqual({ servers: [] });
  });

  it("rejects a server with no name", () => {
    expect(() => McpStatusData.parse({ servers: [{ status: "connected" }] })).toThrow();
  });
});
