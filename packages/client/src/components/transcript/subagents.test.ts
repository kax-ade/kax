import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { sessionSubagents, subagentDurationMs, subagentName, withSubagentSessions } from "./subagents.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "p", seq, ts: `2026-09-28T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}
const prompt = (seq: number) => evt(seq, "user_message", { text: "go" });
const agent = (seq: number, id: string, input: Record<string, unknown>) => evt(seq, "tool_call", { toolCallId: id, name: "Agent", input });
const result = (seq: number, id: string, extra: Record<string, unknown> = {}) => evt(seq, "tool_result", { toolCallId: id, output: "ok", ...extra });
const notice = (seq: number, task: Record<string, unknown>) => evt(seq, "status", { phase: "task_notification", task });

describe("sessionSubagents", () => {
  it("reads a synchronous Claude delegation: type, description, brief, completion and child id", () => {
    const [run] = sessionSubagents([
      prompt(0),
      agent(1, "toolu_a", { description: "Map the UI", subagent_type: "Explore", prompt: "Find every panel.\nThen report." }),
      result(9, "toolu_a", { agentId: "abc" }),
    ]);
    expect(run).toMatchObject({
      toolCallId: "toolu_a", agentType: "Explore", description: "Map the UI", prompt: "Find every panel.\nThen report.",
      status: "completed", agentId: "abc", turn: 0, startedAt: "2026-09-28T10:00:01Z", endedAt: "2026-09-28T10:00:09Z",
    });
    expect(subagentDurationMs(run!)).toBe(8_000);
    expect(subagentName(run!)).toBe("Explore");
  });

  it("tells a failure from a cancellation", () => {
    const runs = sessionSubagents([
      prompt(0),
      agent(1, "a", { description: "breaks" }),
      agent(2, "b", { description: "stopped" }),
      result(3, "a", { isError: true, output: "boom" }),
      result(4, "b", { isError: true, output: "[Request interrupted by user for tool use]" }),
    ]);
    expect(runs.map((run) => run.status)).toEqual(["failed", "cancelled"]);
  });

  it("keeps an async launch running until its notification, and reads `killed` as cancelled", () => {
    const launched = [
      prompt(0),
      agent(1, "a", { description: "one" }),
      result(2, "a", { async: true, agentId: "x1" }),
      agent(3, "b", { description: "two" }),
      result(4, "b", { async: true, agentId: "x2" }),
    ];
    expect(sessionSubagents(launched).map((run) => run.status)).toEqual(["running", "running"]);
    const ended = sessionSubagents([
      ...launched,
      prompt(5),
      notice(6, { toolUseId: "a", status: "completed" }),
      // No call id: joined on the task id, which for an agent is its agent id.
      notice(7, { taskId: "x2", status: "killed" }),
    ]);
    expect(ended.map((run) => [run.status, run.turn])).toEqual([["completed", 0], ["cancelled", 0]]);
  });

  it("closes an open synchronous call when its turn is cancelled, but not an async child", () => {
    const runs = sessionSubagents([
      prompt(0),
      agent(1, "sync", { description: "sync" }),
      agent(2, "bg", { description: "bg" }),
      result(3, "bg", { async: true }),
      evt(4, "state_update", { state: "idle", stopReason: "cancelled" }),
    ]);
    expect(runs.map((run) => run.status)).toEqual(["cancelled", "running"]);
  });

  it("reads a Codex spawn: the nickname names it, the brief describes it, close_agent ends it", () => {
    const events = [
      prompt(0),
      evt(1, "tool_call", { toolCallId: "c1", name: "spawn_agent", input: { agent_type: "worker", message: "Write the migration.\nKeep it additive." } }),
      evt(2, "tool_result", { toolCallId: "c1", output: '{"agent_id":"019e","nickname":"Franklin"}\n' }),
    ];
    const [running] = sessionSubagents(events);
    expect(running).toMatchObject({ status: "running", agentId: "019e", nickname: "Franklin", description: "Write the migration.", agentType: "worker" });
    expect(subagentName(running!)).toBe("Franklin");
    const [closed] = sessionSubagents([...events, evt(3, "tool_call", { toolCallId: "c2", name: "close_agent", input: { target: "019e" } })]);
    expect(closed!.status).toBe("completed");
  });

  it("is not scoped to the current turn: every turn's delegations are kept, with their turn", () => {
    const runs = sessionSubagents([
      agent(0, "headless", { description: "before any prompt" }),
      prompt(1),
      agent(2, "t0", { description: "first turn" }),
      result(3, "t0"),
      prompt(4),
      agent(5, "t1", { description: "second turn" }),
    ]);
    expect(runs.map((run) => [run.toolCallId, run.turn])).toEqual([["headless", -1], ["t0", 0], ["t1", 1]]);
  });

  it("keeps a live SDK background launch running: its result carries no `async`, only the sentence", () => {
    const [run] = sessionSubagents([
      prompt(0),
      agent(1, "a", { description: "bg" }),
      result(2, "a", { output: "Async agent launched successfully.\nagentId: x1 (internal ID)" }),
    ]);
    expect(run).toMatchObject({ status: "running", detached: true });
    // No notification the client can parse on that path: the child's own session ending closes it.
    const child = { sessionId: "agent-x1", parentToolCallId: "a" };
    expect(withSubagentSessions([run!], [{ ...child, status: "running" }])[0]!.status).toBe("running");
    expect(withSubagentSessions([run!], [{ ...child, status: "ended" }])[0]).toMatchObject({ status: "completed" });
    expect(withSubagentSessions([run!], [{ ...child, status: "ended" }])[0]!.endedAt).toBeUndefined();
    // The child's last write, when the daemon reports it, is the end the duration stops at.
    expect(withSubagentSessions([run!], [{ ...child, status: "ended", modifiedAt: "2026-09-28T10:05:00Z" }])[0]!.endedAt).toBe("2026-09-28T10:05:00Z");
  });

  it("reopens a Codex child whose close_agent failed", () => {
    const [run] = sessionSubagents([
      prompt(0),
      evt(1, "tool_call", { toolCallId: "c1", name: "spawn_agent", input: { message: "work" } }),
      evt(2, "tool_result", { toolCallId: "c1", output: '{"agent_id":"019e"}' }),
      evt(3, "tool_call", { toolCallId: "close1", name: "close_agent", input: { target: "019e" } }),
      evt(4, "tool_result", { toolCallId: "close1", output: "no such agent", isError: true }),
    ]);
    expect(run!.status).toBe("running");
    expect(run!.endedAt).toBeUndefined();
  });

  it("does not reopen a finished Codex child when a second close of it fails", () => {
    const [run] = sessionSubagents([
      prompt(0),
      evt(1, "tool_call", { toolCallId: "c1", name: "spawn_agent", input: { message: "work" } }),
      evt(2, "tool_result", { toolCallId: "c1", output: '{"agent_id":"019e"}' }),
      evt(3, "tool_call", { toolCallId: "close1", name: "close_agent", input: { target: "019e" } }),
      evt(4, "tool_result", { toolCallId: "close1", output: "closed" }),
      evt(5, "tool_call", { toolCallId: "close2", name: "close_agent", input: { target: "019e" } }),
      evt(6, "tool_result", { toolCallId: "close2", output: "no such agent", isError: true }),
    ]);
    expect(run).toMatchObject({ status: "completed", endedAt: "2026-09-28T10:00:03Z" });
  });

  it("stamps each run with its turn's start, so a round can find it by its prompt", () => {
    const runs = sessionSubagents([prompt(0), agent(1, "a", { description: "x" }), prompt(2), agent(3, "b", { description: "y" })]);
    expect(runs.map((run) => run.turnStartedAt)).toEqual(["2026-09-28T10:00:00Z", "2026-09-28T10:00:02Z"]);
  });

  it("skips a subagent's own delegation, tagged into the parent's stream: its child is not ours", () => {
    const runs = sessionSubagents([
      prompt(0),
      agent(1, "mine", { description: "direct child" }),
      evt(2, "tool_call", { toolCallId: "nested", name: "Agent", input: { description: "grandchild" }, subagentId: "abc" }),
    ]);
    expect(runs.map((run) => run.toolCallId)).toEqual(["mine"]);
  });
});
