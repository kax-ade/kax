import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { joinSessionSubagents } from "../../hooks/useSessionSubagents.js";
import { summarySubagents } from "./summaryModel.js";

/** The rows as the card builds them: `useSessionSubagents`' list, which folds the live reports. */
const rowsOf = (events: readonly SessionEventMsg[]) => summarySubagents(joinSessionSubagents("s-1", events, [], new Map()), []);

/** #1034: the Summary card's activity and token columns, and a background agent's live status. */

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: `2026-09-28T10:00:0${seq}Z`, event: { kind, data } };
}

describe("summarySubagents with live reports", () => {
  it("fills activity and tokens, and keeps a backgrounded agent running after its call returned", () => {
    const events = [
      evt(1, "tool_call", { toolCallId: "toolu_1", name: "Agent", input: { description: "Count the files" } }),
      // A background launch answers at once; the board alone would close the row here.
      evt(2, "tool_result", { toolCallId: "toolu_1", output: "launched" }),
      evt(3, "subagent", {
        subagentId: "aaa",
        toolCallId: "toolu_1",
        status: "running",
        totalTokens: 4200,
        lastToolName: "Bash",
      }),
    ];
    const [row] = rowsOf(events);
    expect(row).toMatchObject({ name: "Count the files", status: "running", activity: "Bash", tokens: 4200 });
    expect(row!.endedAt, "the launch's result is not its end").toBeUndefined();
  });

  it("draws a stopped agent as cancelled, from its live report", () => {
    const events = [
      evt(1, "tool_call", { toolCallId: "toolu_1", name: "Agent", input: { description: "d" } }),
      evt(2, "subagent", { subagentId: "aaa", toolCallId: "toolu_1", status: "cancelled" }),
    ];
    expect(rowsOf(events)[0]!.status).toBe("cancelled");
  });

  it("leaves activity to the card's own readout when the report names none", () => {
    const events = [
      evt(1, "tool_call", { toolCallId: "toolu_1", name: "Agent", input: { description: "d" } }),
      evt(2, "subagent", { subagentId: "aaa", toolCallId: "toolu_1", status: "running", totalTokens: 10 }),
    ];
    const roster = [{ sessionId: "agent-aaa", machineId: "m", vendor: "claude", cwd: "/r", name: "", status: "running", startedAt: "2026-09-28T10:00:00Z", lastSeq: -1, state: "dead", parentSessionId: "s-1", parentToolCallId: "toolu_1" }] as never[];
    const child = [evt(1, "tool_call", { toolCallId: "x", name: "Read", input: { file_path: "/r/a.ts" } })];
    const [row] = summarySubagents(joinSessionSubagents("s-1", events, roster, new Map([["agent-aaa", child]])), []);
    expect(row!.activity).toBeUndefined();
    expect(row!.tokens).toBe(10);
  });
});
