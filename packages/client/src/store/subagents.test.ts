import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { isSubagent, isSubagentEvent, subagentsOf, topLevelSessions } from "./subagents.js";
import type { SessionEventMsg } from "@cadre/protocol";

function session(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "/repo",
    name: sessionId,
    status: "running",
    startedAt: "2026-09-02T10:00:00Z",
    lastSeq: -1,
    state: "alive",
    ...extra,
  };
}

describe("subagents", () => {
  const parent = session("s-parent");
  const older = session("s-older", { parentSessionId: "s-parent", startedAt: "2026-09-02T10:01:00Z" });
  const newer = session("s-newer", { parentSessionId: "s-parent", startedAt: "2026-09-02T10:05:00Z", vendor: "codex" });
  const unrelated = session("s-other", { parentSessionId: "s-elsewhere" });

  it("knows a subagent by the parent it names", () => {
    expect(isSubagent(parent)).toBe(false);
    expect(isSubagent(older)).toBe(true);
  });

  it("lists one session's children oldest first and nobody else's", () => {
    const list = subagentsOf([unrelated, newer, parent, older], "s-parent");
    expect(list.map((s) => s.sessionId)).toEqual(["s-older", "s-newer"]);
    expect(subagentsOf([parent, unrelated], "s-parent")).toEqual([]);
  });

  it("breaks a startedAt tie by id so the order is stable", () => {
    const a = session("s-a", { parentSessionId: "p" });
    const b = session("s-b", { parentSessionId: "p" });
    expect(subagentsOf([b, a], "p").map((s) => s.sessionId)).toEqual(["s-a", "s-b"]);
  });

  it("keeps a child out of the top level only while its parent is listed", () => {
    const top = topLevelSessions([parent, older, newer, unrelated]);
    // `unrelated` names a parent this roster does not hold, so hiding it would leave no door to it.
    expect(top.map((s) => s.sessionId)).toEqual(["s-parent", "s-other"]);
  });
});

describe("isSubagentEvent (#1033)", () => {
  const ev = (kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg => ({
    type: "session.event",
    sessionId: "s-1",
    seq: 1,
    ts: "2026-09-28T10:00:00Z",
    event: { kind, data },
  });
  it("marks a subagent's work, and never a question somebody has to answer", () => {
    expect(isSubagentEvent(ev("tool_call", { toolCallId: "x", subagentId: "c-1" }))).toBe(true);
    expect(isSubagentEvent(ev("tool_call", { toolCallId: "x" }))).toBe(false);
    for (const kind of ["permission_request", "approval_resolved", "permission_withdrawn", "agent_question", "question_answered"] as const) {
      expect(isSubagentEvent(ev(kind, { requestId: "r", subagentId: "c-1" }))).toBe(false);
    }
  });
});
