import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { liveSubagents } from "../../store/subagents.js";
import { sessionBoard, summarySubagents } from "./summaryModel.js";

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
    const [row] = summarySubagents(sessionBoard(events), [], liveSubagents(events));
    expect(row).toMatchObject({ name: "Count the files", status: "running", activity: "Bash", tokens: 4200 });
    expect(row!.endedAt, "the launch's result is not its end").toBeUndefined();
  });

  it("draws a stopped agent as failed, as the board draws a killed task", () => {
    const events = [
      evt(1, "tool_call", { toolCallId: "toolu_1", name: "Agent", input: { description: "d" } }),
      evt(2, "subagent", { subagentId: "aaa", toolCallId: "toolu_1", status: "cancelled" }),
    ];
    expect(summarySubagents(sessionBoard(events), [], liveSubagents(events))[0]!.status).toBe("failed");
  });
});
