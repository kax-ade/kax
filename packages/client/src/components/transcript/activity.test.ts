import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { sessionActivity } from "./activity.js";

const SESSION = "s-1";

function evt(
  seq: number,
  kind: SessionEventMsg["event"]["kind"],
  data: unknown,
  ts = `2026-08-21T10:00:${String(seq).padStart(2, "0")}Z`,
): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
}

const running = (seq: number) => evt(seq, "state_update", { state: "running" });
const idle = (seq: number) => evt(seq, "state_update", { state: "idle", stopReason: "end_turn" });
const call = (seq: number, id: string, name: string, input: unknown) =>
  evt(seq, "tool_call", { toolCallId: id, name, input });
const result = (seq: number, id: string) => evt(seq, "tool_result", { toolCallId: id, output: "ok" });

describe("sessionActivity", () => {
  it("shows nothing at all when the session has never published a state", () => {
    // A mirrored conversation is exactly this: events, and no state edge, because re-reading a
    // transcript is not a running session. It must not render a strip that says otherwise.
    expect(sessionActivity([evt(1, "assistant_text", { text: "hi" })])).toEqual({ kind: "idle" });
  });

  it("shows nothing once the turn has settled", () => {
    expect(sessionActivity([running(1), evt(2, "assistant_text", { text: "hi" }), idle(3)])).toEqual({
      kind: "idle",
    });
  });

  it("names the verb and the target of the call in flight", () => {
    const activity = sessionActivity([
      evt(1, "user_message", { text: "go" }),
      running(2),
      call(3, "t-1", "Read", { file_path: "D:\\cadre\\packages\\client\\src\\convert.ts" }),
    ]);
    expect(activity).toEqual({
      kind: "running",
      since: "2026-08-21T10:00:02Z",
      verb: "reading",
      target: "convert.ts",
      toolCallId: "t-1",
    });
  });

  it("falls back to working once the call it was describing has returned", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "Read", { file_path: "a.ts" }), result(3, "t-1")]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("target");
  });

  it("reads a thought newer than the last result as thinking", () => {
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Read", { file_path: "a.ts" }),
      result(3, "t-1"),
      evt(4, "agent_thought_chunk", { text: "considering" }),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "thinking" });
  });

  it("keeps the older call when a newer one has already returned", () => {
    // Two calls, the newer settled: the strip must describe the one still outstanding rather than
    // the most recent `tool_call` event in the array.
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Bash", { command: "pnpm test --filter x" }),
      call(3, "t-2", "Read", { file_path: "a.ts" }),
      result(4, "t-2"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "running", target: "pnpm" });
  });

  it("retires both calls when a wire id was reused, rather than reporting a finished one", () => {
    // A `toolCallId` is not unique — `convert.ts` keeps a queue per id for that reason. Counting
    // results rather than collecting ids into a set is what keeps the second pairing possible;
    // with a set the two results cancel once and the older, finished call reads as in flight.
    const activity = sessionActivity([
      running(1),
      call(2, "dup", "Read", { file_path: "a.ts" }),
      call(3, "dup", "Read", { file_path: "b.ts" }),
      result(4, "dup"),
      result(5, "dup"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("target");
  });

  it("spends a reused id on the oldest call, so the newer one is the one still running", () => {
    // `convert.ts`'s `takeCall` picks oldest-first within each tier, so `call A, call B, result`
    // settles A and leaves B outstanding. Reading the same three events the other way round would
    // put the strip and the scrollback in disagreement about which call is in flight.
    const activity = sessionActivity([
      running(1),
      call(2, "dup", "Read", { file_path: "first.ts" }),
      call(3, "dup", "Read", { file_path: "second.ts" }),
      result(4, "dup"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "reading", target: "second.ts" });
  });

  it("degrades an unrecognised tool to its name rather than dropping it", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "mcp__weather__forecast", { city: "Oslo" })]);
    expect(activity).toMatchObject({ kind: "running", verb: "running", target: "mcp__weather__forecast" });
  });

  it("reports a session blocked on a person as requires_action", () => {
    const activity = sessionActivity([
      running(1),
      evt(2, "permission_request", { requestId: "r-1" }),
      evt(3, "state_update", { state: "requires_action" }),
    ]);
    expect(activity).toEqual({ kind: "requires_action", since: "2026-08-21T10:00:03Z" });
  });

  it("does not describe a call from the turn before this one", () => {
    // The scan stops at the prompt that opened the turn. Without that boundary the strip would
    // still be reading a file the previous turn opened and never closed.
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Read", { file_path: "old.ts" }),
      evt(3, "user_message", { text: "again" }),
      running(4),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
  });

  it("truncates a target long enough to push the composer off the line", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "Grep", { pattern: "x".repeat(200) })]);
    const target = (activity as { target?: string }).target ?? "";
    expect(target.length).toBe(40);
    expect(target.endsWith("…")).toBe(true);
  });
});
