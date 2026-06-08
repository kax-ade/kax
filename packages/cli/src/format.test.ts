import { describe, it, expect } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { formatEvent } from "./format.js";

function ev(kind: string, data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq: 0, ts: "T", event: { kind: kind as never, data } };
}

describe("formatEvent", () => {
  it("renders each event kind to a line", () => {
    expect(formatEvent(ev("assistant_text", { text: "hello" }))).toBe("hello");
    expect(formatEvent(ev("tool_call", { name: "Bash" }))).toBe("⚙ Bash");
    expect(formatEvent(ev("tool_result", { toolCallId: "t-1" }))).toBe("✓ t-1");
    expect(formatEvent(ev("permission_request", { tool: "Bash" }))).toBe("? Bash");
    expect(formatEvent(ev("status", { phase: "spawned" }))).toBe("· spawned");
    expect(formatEvent(ev("error", { message: "boom" }))).toBe("✖ boom");
  });
});
