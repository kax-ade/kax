import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { screenInUse } from "./ScreenControl.js";

const evt = (seq: number, kind: string, data: Record<string, unknown>): SessionEventMsg =>
  ({ type: "session.event", sessionId: "s-1", seq, ts: "2026-10-26T00:00:00Z", event: { kind, data } }) as unknown as SessionEventMsg;

describe("screenInUse", () => {
  it("names the computer-use call in flight, and nothing once it answers", () => {
    const call = evt(1, "tool_call", { toolCallId: "c1", name: "mcp__cua__click", input: { x: 1 } });
    expect(screenInUse([call])).toBe("click");
    expect(screenInUse([call, evt(2, "tool_result", { toolCallId: "c1", output: "ok" })])).toBeUndefined();
  });

  it("ignores every other tool", () => {
    expect(screenInUse([evt(1, "tool_call", { toolCallId: "c1", name: "mcp__cadre__x__y" })])).toBeUndefined();
    expect(screenInUse([evt(1, "tool_call", { toolCallId: "c1", name: "Bash" })])).toBeUndefined();
  });

  it("lets go when the turn ends, even with no result in the transcript", () => {
    const call = evt(1, "tool_call", { toolCallId: "c1", name: "mcp__cua__type_text" });
    expect(screenInUse([call, evt(2, "state_update", { state: "idle", stopReason: "cancelled" })])).toBeUndefined();
  });
});
