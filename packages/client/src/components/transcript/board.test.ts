import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { agentBoard, planProgress } from "./board.js";

const SESSION = "s-1";

function evt(
  seq: number,
  kind: SessionEventMsg["event"]["kind"],
  data: unknown,
  ts = `2026-08-21T10:00:${String(seq).padStart(2, "0")}Z`,
): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
}

const plan = (seq: number, entries: unknown) => evt(seq, "plan", { entries });
const task = (seq: number, id: string, description: string) =>
  evt(seq, "tool_call", { toolCallId: id, name: "Task", input: { description, subagent_type: "Explore" } });

describe("planProgress", () => {
  it("counts only completed entries", () => {
    expect(planProgress([{ status: "completed" }, { status: "in_progress" }, { status: "pending" }])).toEqual({
      done: 1,
      total: 3,
    });
  });
});

describe("agentBoard", () => {
  it("draws nothing for a session with no plan and no delegation", () => {
    expect(agentBoard([evt(1, "assistant_text", { text: "hi" })])).toEqual({ subagents: [] });
  });

  it("keeps the newest plan and discards the one it replaced", () => {
    // A `plan` is a replacement, never a delta (protocol `PlanData`).
    const board = agentBoard([
      plan(1, [{ content: "first", status: "pending", priority: "high" }]),
      plan(2, [
        { content: "one", status: "completed", priority: "high" },
        { content: "two", status: "in_progress", priority: "medium" },
      ]),
    ]);
    expect(board.plan).toEqual([
      { content: "one", status: "completed", priority: "high" },
      { content: "two", status: "in_progress", priority: "medium" },
    ]);
  });

  it("leaves the last good plan standing when a malformed one arrives", () => {
    // The tempting one-liner coerces `entries` to `[]`, which renders as "the agent cleared its
    // plan" — a lie told on behalf of a broken upstream event.
    const board = agentBoard([plan(1, [{ content: "one", status: "pending", priority: "medium" }]), plan(2, "nope")]);
    expect(board.plan).toEqual([{ content: "one", status: "pending", priority: "medium" }]);
  });

  it("treats an empty entries array as a plan that really was cleared", () => {
    const board = agentBoard([plan(1, [{ content: "one", status: "pending", priority: "medium" }]), plan(2, [])]);
    expect(board.plan).toEqual([]);
  });

  it("defaults a priority TodoWrite never carried", () => {
    const board = agentBoard([plan(1, [{ content: "one", status: "in_progress" }])]);
    expect(board.plan).toEqual([{ content: "one", status: "in_progress", priority: "medium" }]);
  });

  it("holds a delegation open until its result arrives, then marks it done", () => {
    const events = [evt(1, "user_message", { text: "go" }), task(2, "t-1", "audit the transport")];
    expect(agentBoard(events).subagents).toEqual([
      { toolCallId: "t-1", label: "audit the transport", status: "running", startedAt: "2026-08-21T10:00:02Z" },
    ]);

    const done = agentBoard([...events, evt(3, "tool_result", { toolCallId: "t-1", output: "found 2" })]);
    expect(done.subagents).toEqual([
      {
        toolCallId: "t-1",
        label: "audit the transport",
        status: "done",
        startedAt: "2026-08-21T10:00:02Z",
        endedAt: "2026-08-21T10:00:03Z",
      },
    ]);
  });

  it("marks a delegation that came back with an error as failed", () => {
    const board = agentBoard([task(1, "t-1", "audit"), evt(2, "tool_result", { toolCallId: "t-1", isError: true })]);
    expect(board.subagents[0]).toMatchObject({ status: "failed" });
  });

  it("labels a delegation by its subagent type when it described nothing", () => {
    const board = agentBoard([evt(1, "tool_call", { toolCallId: "t-1", name: "Task", input: { subagent_type: "Explore" } })]);
    expect(board.subagents[0]).toMatchObject({ label: "Explore" });
  });

  it("drops the previous turn's sub-agents but not its plan", () => {
    // The asymmetry is the point: a checklist outlives the turn that wrote it, and a `Task` from
    // the turn before is history the scrollback already holds.
    const board = agentBoard([
      plan(1, [{ content: "one", status: "in_progress", priority: "medium" }]),
      task(2, "t-1", "old work"),
      evt(3, "tool_result", { toolCallId: "t-1", output: "done" }),
      evt(4, "user_message", { text: "next" }),
    ]);
    expect(board.subagents).toEqual([]);
    expect(board.plan).toHaveLength(1);
  });

  it("ignores a delegation with no id, which no result could ever close", () => {
    const board = agentBoard([evt(1, "tool_call", { name: "Task", input: { description: "unpairable" } })]);
    expect(board.subagents).toEqual([]);
  });

  it("leaves an ordinary tool call off the board", () => {
    const board = agentBoard([evt(1, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } })]);
    expect(board.subagents).toEqual([]);
  });
});
