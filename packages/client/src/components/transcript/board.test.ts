import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { agentBoard, attachSubagentSessions, joinSubagents, planProgress, runningPlan, stripOwnsSubagentRow } from "./board.js";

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
    expect(agentBoard([evt(1, "assistant_text", { text: "hi" })])).toEqual({ subagents: [], shells: [] });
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

  /**
   * Current Claude launches `Agent` asynchronously: the result arrives the moment the child exists
   * (`async: true` on the event) and the child's real end is the `<task-notification>` naming the
   * call. The board used to read that launch as the child's completion.
   */
  it("keeps an async Agent running past its launch result, until the notification names the call", () => {
    const launch = [
      evt(1, "tool_call", { toolCallId: "toolu_01", name: "Agent", input: { description: "Survey the code", subagent_type: "Explore" } }),
      evt(2, "tool_result", { toolCallId: "toolu_01", output: "Async agent launched successfully.", isError: false, agentId: "a334a21d4d560465a", async: true }),
    ];
    const open = agentBoard(launch);
    expect(open.subagents).toMatchObject([{ status: "running", agentId: "a334a21d4d560465a" }]);
    expect(open.subagents[0]!.endedAt).toBeUndefined();

    const done = agentBoard([
      ...launch,
      evt(3, "status", { phase: "task_notification", detail: "<task-notification>…</task-notification>", task: { taskId: "a334a21d4d560465a", toolUseId: "toolu_01", status: "completed", summary: 'Agent "Survey the code" finished' } }),
    ]);
    expect(done.subagents).toMatchObject([{ status: "done" }]);
    expect(done.subagents[0]!.endedAt).toBe("2026-08-21T10:00:03Z");
  });

  /**
   * The corpus holds Agent notifications with no `<tool-use-id>` at all - `<task-id>`, `<status>`,
   * `<summary>` and nothing else. The task id of an agent *is* its agent id, which the launch result
   * named, so the row still closes. (Raised by an independent review.)
   */
  it("closes an async Agent on a notification that names only the task, by its agent id", () => {
    const board = agentBoard([
      evt(1, "tool_call", { toolCallId: "toolu_01", name: "Agent", input: { description: "Survey" } }),
      evt(2, "tool_result", { toolCallId: "toolu_01", output: "Async agent launched successfully.", agentId: "a451b4f420b11d83b", async: true }),
      evt(3, "status", { phase: "task_notification", detail: "…", task: { taskId: "a451b4f420b11d83b", status: "completed", summary: 'Agent "Survey" finished' } }),
    ]);
    expect(board.subagents).toMatchObject([{ status: "done", endedAt: "2026-08-21T10:00:03Z" }]);
  });

  /** A notification that names a call this board never saw closes nothing, whatever else it says. */
  it("does not fall back to the task id when the notification names an unknown call", () => {
    const board = agentBoard([
      evt(1, "tool_call", { toolCallId: "toolu_01", name: "Agent", input: { description: "Survey" } }),
      evt(2, "tool_result", { toolCallId: "toolu_01", output: "launched", agentId: "a1", async: true }),
      evt(3, "status", { phase: "task_notification", detail: "…", task: { taskId: "a1", toolUseId: "toolu_someone_else", status: "completed" } }),
    ]);
    expect(board.subagents).toMatchObject([{ status: "running" }]);
  });

  it("carries a running row over a new turn, and still drops a finished one", () => {
    // A child (or shell) that is still running when the person types is still running; what the
    // boundary forgets is finished work, which the scrollback already holds.
    const board = agentBoard([
      task(1, "t-old", "finished before"),
      evt(2, "tool_result", { toolCallId: "t-old", output: "done" }),
      task(3, "t-live", "still going"),
      evt(4, "user_message", { text: "carry on" }),
    ]);
    expect(board.subagents).toMatchObject([{ toolCallId: "t-live", status: "running" }]);
    // And the carried row still closes when its result arrives in the new turn.
    const closed = agentBoard([
      task(3, "t-live", "still going"),
      evt(4, "user_message", { text: "carry on" }),
      evt(5, "tool_result", { toolCallId: "t-live", output: "ok" }),
    ]);
    expect(closed.subagents).toMatchObject([{ toolCallId: "t-live", status: "done" }]);
  });
});

/**
 * A `Bash` call Claude runs in the background — or one moved there after its timeout — is a shell
 * row: opened by the result that names the task (`backgroundTaskId`), closed by the notification
 * that names the call. See `docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.4.
 */
describe("shell rows", () => {
  const bash = (seq: number, id: string, input: Record<string, unknown>) => evt(seq, "tool_call", { toolCallId: id, name: "Bash", input });
  const backgrounded = (seq: number, id: string, taskId: string) =>
    evt(seq, "tool_result", { toolCallId: id, output: `Command running in background with ID: ${taskId}.`, isError: false, backgroundTaskId: taskId });
  const notice = (seq: number, id: string, taskId: string, status: string, summary: string) =>
    evt(seq, "status", { phase: "task_notification", detail: "<task-notification>…</task-notification>", task: { taskId, toolUseId: id, status, summary } });

  it("opens a shell row on the result that names the task, from the call it remembers", () => {
    const board = agentBoard([
      bash(1, "toolu_b1", { command: "gh run watch 1 --exit-status", description: "Watch the CI run", run_in_background: true }),
      backgrounded(2, "toolu_b1", "bn0zrmlgx"),
    ]);
    expect(board.shells).toEqual([
      { toolCallId: "toolu_b1", taskId: "bn0zrmlgx", label: "Watch the CI run", command: "gh run watch 1 --exit-status", status: "running", startedAt: "2026-08-21T10:00:01Z" },
    ]);
  });

  it("closes it on the notification, with the exit code, and marks a failure", () => {
    const start = [bash(1, "toolu_b1", { command: "pnpm test", description: "Run the suite" }), backgrounded(2, "toolu_b1", "bn0zrmlgx")];
    const ok = agentBoard([...start, notice(3, "toolu_b1", "bn0zrmlgx", "completed", 'Background command "Run the suite" completed (exit code 0)')]);
    expect(ok.shells).toMatchObject([{ status: "done", exitCode: 0, endedAt: "2026-08-21T10:00:03Z" }]);

    const failed = agentBoard([...start, notice(3, "toolu_b1", "bn0zrmlgx", "failed", 'Background command "Run the suite" failed with exit code 1')]);
    expect(failed.shells).toMatchObject([{ status: "failed", exitCode: 1 }]);

    const killed = agentBoard([...start, notice(3, "toolu_b1", "bn0zrmlgx", "killed", 'Background command "Run the suite" was stopped')]);
    expect(killed.shells).toMatchObject([{ status: "failed" }]);
    expect(killed.shells[0]!.exitCode).toBeUndefined();
  });

  it("labels a shell by its command when the call described nothing", () => {
    const board = agentBoard([bash(1, "toolu_b1", { command: "cargo build\n2>&1" }), backgrounded(2, "toolu_b1", "a1")]);
    expect(board.shells[0]!.label).toBe("cargo build");
  });

  it("opens nothing for a foreground Bash that finished in time", () => {
    const board = agentBoard([
      bash(1, "toolu_b1", { command: "ls", description: "List files" }),
      evt(2, "tool_result", { toolCallId: "toolu_b1", output: "a\nb", isError: false }),
    ]);
    expect(board.shells).toEqual([]);
  });

  it("opens a row for a foreground Bash that was moved to the background after its timeout", () => {
    // The call never said `run_in_background`; the result is what says the command went on.
    const board = agentBoard([
      bash(1, "toolu_b1", { command: "pnpm test:e2e", description: "Run the e2e suite", timeout: 120000 }),
      evt(2, "tool_result", { toolCallId: "toolu_b1", output: "Command did not complete within its 120s timeout and was moved to the background (ID: bvxszv8i7).", isError: false, backgroundTaskId: "bvxszv8i7" }),
    ]);
    expect(board.shells).toMatchObject([{ taskId: "bvxszv8i7", label: "Run the e2e suite", status: "running" }]);
  });

  it("carries a running shell over a new turn and closes it there", () => {
    const board = agentBoard([
      bash(1, "toolu_b1", { command: "sleep 100", description: "Long job" }),
      backgrounded(2, "toolu_b1", "bn0zrmlgx"),
      evt(3, "user_message", { text: "meanwhile…" }),
      notice(4, "toolu_b1", "bn0zrmlgx", "completed", 'Background command "Long job" completed (exit code 0)'),
    ]);
    expect(board.shells).toMatchObject([{ status: "done", exitCode: 0 }]);
  });

  // A shell stopped with `TaskStop` gets no notification; the stop's result is its end.
  it("closes a shell the agent stopped, and only on a stop that worked", () => {
    const start = [bash(1, "toolu_b1", { command: "bash falsify.sh", description: "Falsify" }), backgrounded(2, "toolu_b1", "bh8v3jcad")];
    const stop = (seq: number, name: string, input: Record<string, unknown>) => evt(seq, "tool_call", { toolCallId: `toolu_s${seq}`, name, input });
    const stopped = agentBoard([
      ...start,
      stop(3, "TaskStop", { task_id: "bh8v3jcad" }),
      evt(4, "tool_result", { toolCallId: "toolu_s3", output: "Successfully stopped task: bh8v3jcad", isError: false }),
    ]);
    expect(stopped.shells).toMatchObject([{ status: "failed", endedAt: "2026-08-21T10:00:04Z" }]);

    const legacy = agentBoard([
      ...start,
      stop(3, "KillShell", { shell_id: "bh8v3jcad" }),
      evt(4, "tool_result", { toolCallId: "toolu_s3", output: "killed", isError: false }),
    ]);
    expect(legacy.shells).toMatchObject([{ status: "failed" }]);

    const refused = agentBoard([
      ...start,
      stop(3, "TaskStop", { task_id: "bh8v3jcad" }),
      evt(4, "tool_result", { toolCallId: "toolu_s3", output: "No task found", isError: true }),
    ]);
    expect(refused.shells).toMatchObject([{ status: "running" }]);

    const other = agentBoard([
      ...start,
      stop(3, "TaskStop", { task_id: "someone_else" }),
      evt(4, "tool_result", { toolCallId: "toolu_s3", output: "Successfully stopped task: someone_else", isError: false }),
    ]);
    expect(other.shells).toMatchObject([{ status: "running" }]);

    // Codex review: a message typed between the stop and its result must not lose the pair.
    const interrupted = agentBoard([
      ...start,
      stop(3, "TaskStop", { task_id: "bh8v3jcad" }),
      evt(4, "user_message", { text: "meanwhile…" }),
      evt(5, "tool_result", { toolCallId: "toolu_s3", output: "Successfully stopped task: bh8v3jcad", isError: false }),
    ]);
    expect(interrupted.shells).toMatchObject([{ status: "failed", endedAt: "2026-08-21T10:00:05Z" }]);
  });

  it("ignores a notification for a call it never saw", () => {
    const board = agentBoard([notice(1, "toolu_x", "zz", "completed", "Background command \"x\" completed (exit code 0)")]);
    expect(board).toEqual({ subagents: [], shells: [] });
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

  /**
   * The helper half of the boundary: `joinSubagents` - which is all the strip knows - selects
   * exactly the rows the predicate claims, so the board's filter and the strip's list cannot come
   * to disagree about which is which. That the two *sets* are disjoint is true by construction; what
   * this pins is which rows land on which side, and that the answer is the same one both callers
   * ask for. The rendered half is asserted where it renders, in `summary/SummaryCard.test.tsx`.
   */
  it("selects for the strip exactly the rows the board's filter drops", () => {
    const board = rows();
    const children = [
      { sessionId: "agent-aaa" },
      { sessionId: "agent-bbb", parentToolCallId: "toolu_b" },
      { sessionId: "ccc" },
    ];
    const kept = attachSubagentSessions(board.subagents, children).filter((row) => !stripOwnsSubagentRow(row));
    const strip = joinSubagents(board, children).filter((entry) => entry.running).map((entry) => entry.child.sessionId);

    expect(kept.map((row) => row.sessionId)).toEqual(["agent-aaa"]);
    expect(strip).toEqual(["agent-bbb", "ccc"]);
    expect(kept.filter((row) => row.sessionId !== undefined && strip.includes(row.sessionId))).toEqual([]);
  });
});

describe("agentBoard and a subagent's events (#1033)", () => {
  it("opens no row and no shell for a call a subagent made", () => {
    const tagged = (e: SessionEventMsg): SessionEventMsg => ({
      ...e,
      event: { ...e.event, data: { ...(e.event.data as object), subagentId: "c-1" } },
    });
    const board = agentBoard([
      tagged(task(1, "t-1", "nested explorer")),
      tagged(evt(2, "tool_call", { toolCallId: "b-1", name: "Bash", input: { command: "sleep 9", run_in_background: true } })),
    ]);
    expect(board).toEqual({ subagents: [], shells: [] });
  });

  it("tracks Antigravity invoke_subagent delegations and extracts conversationId", () => {
    const board = agentBoard([
      evt(1, "tool_call", {
        toolCallId: "agy-step-2",
        name: "invoke_subagent",
        input: { Role: "Codebase Researcher", TypeName: "research", Prompt: "Audit" },
      }),
      evt(2, "tool_result", {
        toolCallId: "agy-step-2",
        output: 'Created the following subagent:\n{\n  "conversationId": "26a80345-360a-4f80-b392-31d0de3dd2fd"\n}\nThe subagent will send you a message.',
        isError: false,
      }),
    ]);
    expect(board.subagents).toMatchObject([
      {
        toolCallId: "agy-step-2",
        label: "Codebase Researcher",
        status: "done",
        agentId: "26a80345-360a-4f80-b392-31d0de3dd2fd",
      },
    ]);
  });
});

describe("Antigravity update_steps fallback and runningPlan", () => {
  const updateSteps = (seq: number, steps: unknown) =>
    evt(seq, "tool_call", { toolCallId: `agy-${seq}`, name: "update_steps", input: { steps } });

  it("extracts a plan from unpromoted update_steps tool calls (array or JSON string)", () => {
    const board = agentBoard([
      updateSteps(1, [
        { title: "Inspect code", status: "done" },
        { title: "Implement fix", status: "in_progress" },
        { title: "Verify", status: "pending" },
        { title: "Optional", status: "skipped" },
      ]),
    ]);
    expect(board.plan).toEqual([
      { content: "Inspect code", status: "completed", priority: "medium" },
      { content: "Implement fix", status: "in_progress", priority: "medium" },
      { content: "Verify", status: "pending", priority: "medium" },
      { content: "Optional", status: "pending", priority: "medium" },
    ]);

    const fromString = agentBoard([
      updateSteps(2, JSON.stringify([{ title: "From string", status: "in_progress" }])),
    ]);
    expect(fromString.plan).toEqual([
      { content: "From string", status: "in_progress", priority: "medium" },
    ]);
  });

  it("leaves the last good plan standing on a malformed update_steps call, and honours an empty list", () => {
    const kept = agentBoard([
      updateSteps(1, [{ title: "Good step", status: "in_progress" }]),
      updateSteps(2, [{ title: "Keep?" }, { status: "pending" }]),
    ]);
    expect(kept.plan).toEqual([{ content: "Good step", status: "in_progress", priority: "medium" }]);

    const cleared = agentBoard([
      updateSteps(1, [{ title: "Good step", status: "in_progress" }]),
      updateSteps(2, []),
    ]);
    expect(cleared.plan).toEqual([]);
  });

  it("returns the current plan while running, including unfinished plans across turns", () => {
    expect(runningPlan([evt(1, "user_message", { text: "hi" })])).toBeUndefined();

    const active = runningPlan([
      evt(1, "user_message", { text: "fix it" }),
      plan(2, [
        { content: "Read files", status: "completed", priority: "medium" },
        { content: "Write patch", status: "in_progress", priority: "medium" },
      ]),
      evt(3, "user_message", { text: "continue" }),
    ]);
    expect(active).toEqual([
      { content: "Read files", status: "completed", priority: "medium" },
      { content: "Write patch", status: "in_progress", priority: "medium" },
    ]);
  });

  it("keeps a completed plan during the turn that finished it, and hides it on a later unrelated turn", () => {
    const sameTurn = runningPlan([
      evt(1, "user_message", { text: "ship it" }),
      plan(2, [
        { content: "Build", status: "completed", priority: "medium" },
        { content: "Test", status: "completed", priority: "medium" },
      ]),
    ]);
    expect(sameTurn).toHaveLength(2);

    const nextTurn = runningPlan([
      evt(1, "user_message", { text: "ship it" }),
      plan(2, [
        { content: "Build", status: "completed", priority: "medium" },
        { content: "Test", status: "completed", priority: "medium" },
      ]),
      evt(3, "user_message", { text: "now explain something else" }),
    ]);
    expect(nextTurn).toBeUndefined();
  });

  it("hides a cleared plan and ignores subagent plan updates", () => {
    expect(
      runningPlan([
        plan(1, [{ content: "One", status: "in_progress", priority: "medium" }]),
        plan(2, []),
      ]),
    ).toBeUndefined();

    const subagentPlan: SessionEventMsg = {
      ...plan(1, [{ content: "Subagent step", status: "in_progress", priority: "medium" }]),
      event: {
        kind: "plan",
        data: { entries: [{ content: "Subagent step", status: "in_progress", priority: "medium" }], subagentId: "child-1" },
      },
    };
    expect(runningPlan([subagentPlan])).toBeUndefined();
  });
});
