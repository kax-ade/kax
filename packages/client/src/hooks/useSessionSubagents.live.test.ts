import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { joinSessionSubagents } from "./useSessionSubagents.js";

/** #1034: the adapter's live `subagent` snapshots fill the list every subagent surface reads. */

const PARENT = "s-parent";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: PARENT, seq, ts: `2026-09-28T10:00:0${seq}Z`, event: { kind, data } };
}

const spawn = evt(1, "tool_call", {
  toolCallId: "toolu_1",
  name: "Agent",
  input: { description: "Count the files", subagent_type: "Explore", prompt: "count", run_in_background: true },
});

function report(seq: number, extra: Record<string, unknown>): SessionEventMsg {
  return evt(seq, "subagent", { subagentId: "aaa", toolCallId: "toolu_1", status: "running", ...extra });
}

describe("joinSessionSubagents with live reports", () => {
  it("takes activity, tokens, status and the agent id from the newest report", () => {
    const events = [
      evt(0, "user_message", { text: "go" }),
      spawn,
      report(2, { totalTokens: 900, lastToolName: "Bash" }),
      report(3, { totalTokens: 1200, summary: "Reading src/app.ts" }),
    ];
    const [run] = joinSessionSubagents(PARENT, events, [], new Map());
    expect(run).toMatchObject({ status: "running", activity: "Reading src/app.ts", tokens: 1200, agentId: "aaa" });
    const launched = joinSessionSubagents(
      PARENT,
      [spawn, evt(2, "tool_result", { toolCallId: "toolu_1", output: "launched" }), report(3, {})],
      [],
      new Map(),
    );
    expect(launched[0]!.endedAt, "still running by the report").toBeUndefined();
  });

  it("says a stopped agent was cancelled, and keeps the parsed status for a state it cannot draw", () => {
    const stopped = joinSessionSubagents(PARENT, [spawn, report(2, { status: "cancelled" })], [], new Map());
    expect(stopped[0]!.status).toBe("cancelled");
    const odd = joinSessionSubagents(PARENT, [spawn, report(2, { status: "hibernating" })], [], new Map());
    expect(odd[0]!.status).not.toBe("hibernating");
  });
});
