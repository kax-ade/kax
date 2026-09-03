import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { agentBoard, attachSubagentSessions, joinSubagents, planProgress } from "./board.js";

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

  /**
   * Claude Code 2.1.x calls the tool `Agent`; the board used to match `Task` alone and so missed every
   * delegation a current Claude makes. The transcript's result names the child, which is what makes
   * the row openable.
   */
  it("matches Claude's renamed Agent tool and reads the child it started off the result", () => {
    const board = agentBoard([
      evt(1, "tool_call", { toolCallId: "toolu_01", name: "Agent", input: { description: "Map the UI", subagent_type: "Explore", prompt: "…" } }),
      evt(2, "tool_result", { toolCallId: "toolu_01", output: "Here is the map.", isError: false, agentId: "ac56136c1a1f86095" }),
    ]);
    expect(board.subagents).toMatchObject([{ label: "Map the UI", status: "done", agentId: "ac56136c1a1f86095" }]);
  });

  /**
   * Codex's `spawn_agent` returns as soon as the child exists, so its result does not end the row;
   * `close_agent` does, and names the child rather than the call.
   */
  it("keeps a Codex child running past the spawn's result, until close_agent names it", () => {
    const spawn = evt(1, "tool_call", {
      toolCallId: "call_1", name: "spawn_agent",
      input: { agent_type: "worker", model: "gpt-5.5", message: "Write the migration for the parent column.\nDo not commit." },
    });
    // With the trailing newline the tool's output actually carries.
    const spawned = evt(2, "tool_result", { toolCallId: "call_1", output: '{"agent_id":"019ed048-1212","nickname":"Franklin"}\n', isError: false });
    const open = agentBoard([spawn, spawned]);
    expect(open.subagents).toMatchObject([{ label: "Write the migration for the parent column. Do not commit.", status: "running", agentId: "019ed048-1212" }]);
    expect(open.subagents[0]!.endedAt).toBeUndefined();

    const closed = agentBoard([spawn, spawned, evt(3, "tool_call", { toolCallId: "call_2", name: "close_agent", input: { target: "019ed048-1212" } })]);
    expect(closed.subagents).toMatchObject([{ status: "done" }]);
    expect(closed.subagents[0]!.endedAt).toBeDefined();
  });
});

describe("the join between rows and child sessions", () => {
  const rows = () => agentBoard([
    // Claude, mirrored: the result names the child.
    evt(1, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "A" } }),
    evt(2, "tool_result", { toolCallId: "toolu_a", output: "done", agentId: "aaa" }),
    // Claude, live SDK stream: the result names nothing; the child names the call.
    evt(3, "tool_call", { toolCallId: "toolu_b", name: "Agent", input: { description: "B" } }),
    // Codex: the spawn output names the child, which is its own session id.
    evt(4, "tool_call", { toolCallId: "call_c", name: "spawn_agent", input: { message: "C" } }),
    evt(5, "tool_result", { toolCallId: "call_c", output: '{"agent_id":"ccc","nickname":"Cal"}' }),
  ]);

  it("attaches each row to its child session, by the result's id or by the child's call", () => {
    const attached = attachSubagentSessions(rows().subagents, [
      { sessionId: "agent-aaa" },
      { sessionId: "agent-bbb", parentToolCallId: "toolu_b" },
      { sessionId: "ccc" },
      { sessionId: "agent-unrelated" },
    ]);
    expect(attached.map((row) => row.sessionId)).toEqual(["agent-aaa", "agent-bbb", "ccc"]);
  });

  it("leaves a row alone whose child the roster does not hold", () => {
    const attached = attachSubagentSessions(rows().subagents, []);
    expect(attached.every((row) => row.sessionId === undefined)).toBe(true);
  });

  it("says which children are running by the parent's own account", () => {
    const joined = joinSubagents(rows(), [
      { sessionId: "agent-aaa" },
      { sessionId: "agent-bbb", parentToolCallId: "toolu_b" },
      { sessionId: "ccc" },
      { sessionId: "agent-old" },
    ]);
    expect(joined.map(({ child, running }) => [child.sessionId, running])).toEqual([
      ["agent-aaa", false],
      ["agent-bbb", true],
      ["ccc", true],
      // No row for it in this turn: not running, whatever its summary says.
      ["agent-old", false],
    ]);
  });
});
