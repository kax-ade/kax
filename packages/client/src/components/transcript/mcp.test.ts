import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { mcpStatusOf, sortForDisplay, summarize } from "./mcp.js";

const SESSION = "s-1";

function evt(
  seq: number,
  kind: SessionEventMsg["event"]["kind"],
  data: unknown,
  ts = `2026-09-03T10:00:${String(seq).padStart(2, "0")}Z`,
): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
}

const roster = (seq: number, servers: unknown) => evt(seq, "mcp_status", { servers });

describe("mcpStatusOf", () => {
  it("is undefined for a session nothing has described, and not an empty roster", () => {
    expect(mcpStatusOf([evt(1, "status", { phase: "init" })])).toBeUndefined();
    // The vendor said "none" — that is a statement, and it is kept.
    expect(mcpStatusOf([roster(1, [])])).toEqual({ servers: [], seq: 1 });
  });

  it("keeps the newest roster whole: a replacement, not a merge", () => {
    const events = [
      roster(1, [
        { name: "weather", status: "pending", origin: "session" },
        { name: "docs", status: "pending", origin: "vendor" },
      ]),
      evt(2, "assistant_text", { text: "hi" }),
      roster(3, [{ name: "weather", status: "connected", origin: "session", tools: 3 }]),
    ];
    // `docs` is gone because the newest roster does not list it — not carried forward.
    expect(mcpStatusOf(events)).toEqual({
      servers: [{ name: "weather", status: "connected", origin: "session", tools: 3 }],
      seq: 3,
    });
  });

  /*
    The seq stays on the last *good* roster, which is the half that matters to a reader waiting on
    one: `McpPanel` clears its "checking…" when the seq moves, so a malformed answer moving it
    would report a refresh as answered by a roster that was thrown away.
  */
  it("ignores a malformed roster and leaves the last good one standing", () => {
    const good = roster(1, [{ name: "weather", status: "connected" }]);
    expect(mcpStatusOf([good, roster(2, "all of them")])).toEqual({
      servers: [{ name: "weather", status: "connected" }],
      seq: 1,
    });
    expect(mcpStatusOf([good, evt(3, "mcp_status", null)])).toEqual({
      servers: [{ name: "weather", status: "connected" }],
      seq: 1,
    });
  });

  it("drops a nameless row on its own, defaults a missing status to pending, and bounds text", () => {
    const status = mcpStatusOf([
      roster(1, [
        { status: "connected" },
        { name: "later" },
        { name: "broken", status: "failed", error: `x${"y".repeat(500)}`, tools: -1 },
        "not a row",
      ]),
    ]);
    expect(status?.servers.map((s) => s.name)).toEqual(["later", "broken"]);
    expect(status?.servers[0]?.status).toBe("pending");
    expect(status?.servers[1]?.error).toHaveLength(400);
    expect(status?.servers[1]?.tools).toBeUndefined();
  });

  it("carries a status it has never heard of rather than guessing", () => {
    const status = mcpStatusOf([roster(1, [{ name: "x", status: "hibernating" }])]);
    expect(status?.servers[0]?.status).toBe("hibernating");
  });
});

describe("summarize", () => {
  it("counts connected, broken (failed + needs-auth) and pending", () => {
    expect(
      summarize({
        servers: [
          { name: "a", status: "connected" },
          { name: "b", status: "connected" },
          { name: "c", status: "failed" },
          { name: "d", status: "needs-auth" },
          { name: "e", status: "pending" },
          { name: "f", status: "disabled" },
          { name: "g", status: "hibernating" },
        ],
      }),
    ).toEqual({ total: 7, connected: 2, broken: 2, pending: 1 });
  });
});

describe("sortForDisplay", () => {
  it("puts problems first, then pending, then connected, then disabled, by name within each", () => {
    const sorted = sortForDisplay([
      { name: "z", status: "connected" },
      { name: "b", status: "disabled" },
      { name: "a", status: "connected" },
      { name: "m", status: "needs-auth" },
      { name: "p", status: "pending" },
      { name: "f", status: "failed" },
      { name: "u", status: "hibernating" },
    ]);
    expect(sorted.map((s) => s.name)).toEqual(["f", "m", "p", "a", "z", "b", "u"]);
  });
});
