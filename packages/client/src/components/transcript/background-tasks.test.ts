import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { backgroundTasks, pluginJobOf, toolAnswer } from "./background-tasks.js";

/** #1387: which background tasks a chat has, and where each stands. */

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const MIN = 60_000;
const STALL = 10 * MIN;

let seq = 0;
function ev(kind: string, data: unknown, ms = 0): SessionEventMsg {
  seq += 1;
  return { type: "session.event", sessionId: "s1", seq, ts: at(ms), event: { kind, data } } as SessionEventMsg;
}

const GEN = "mcp__cadre__asset_studio__generate_image";
const POLL = "mcp__cadre__asset_studio__operation_status";
const claudeOutput = (value: unknown) => JSON.stringify([{ type: "text", text: JSON.stringify(value, null, 2) }]);
const op = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "op-1", kind: "create", status, prompt: "a knight, idle pose", createdAt: at(0), ...extra,
});
function tool(id: string, name: string, output: unknown, ms = 0): SessionEventMsg[] {
  return [
    ev("tool_call", { toolCallId: id, name, input: {} }, ms),
    ev("tool_result", { toolCallId: id, output, isError: false }, ms),
  ];
}

describe("toolAnswer / pluginJobOf", () => {
  it("reads an answer in Claude's string shape and in Codex's result object", () => {
    expect(toolAnswer(claudeOutput({ id: "a" }))).toEqual({ id: "a" });
    expect(toolAnswer({ content: [], structuredContent: { id: "b" } })).toEqual({ id: "b" });
    expect(toolAnswer({ content: [{ type: "text", text: "{\"id\":\"c\"}" }] })).toEqual({ id: "c" });
    expect(toolAnswer("plain words")).toBeUndefined();
    expect(toolAnswer("{not json")).toBeUndefined();
  });

  it("is a job only with an id and a status it knows, and maps the plugin's words", () => {
    expect(pluginJobOf(claudeOutput({ id: "x" }))).toBeUndefined();
    expect(pluginJobOf(claudeOutput({ status: "running" }))).toBeUndefined();
    expect(pluginJobOf(claudeOutput({ id: "x", status: "exploded" }))).toBeUndefined();
    expect(pluginJobOf(claudeOutput({ id: "x", status: "completed" }))?.status).toBe("done");
    expect(pluginJobOf(claudeOutput({ id: "x", status: "interrupted" }))?.status).toBe("failed");
    expect(pluginJobOf(claudeOutput({ id: "x", status: "failed", error: { message: "no credit" } }))?.error).toBe("no credit");
  });
});

describe("backgroundTasks", () => {
  it("follows an image generation from queued through running to done", () => {
    const start = tool("c1", GEN, claudeOutput(op("queued")));
    expect(backgroundTasks(start, T0, STALL).map((task) => [task.kind, task.status, task.label])).toEqual([
      ["job", "queued", "a knight, idle pose"],
    ]);
    const running = [...start, ...tool("c2", POLL, claudeOutput(op("running", { startedAt: at(5_000), prompt: undefined })), 6_000)];
    // The poll's answer carries no prompt: the label the start gave is kept.
    expect(backgroundTasks(running, T0 + 6_000, STALL).map((task) => [task.status, task.label, task.startedAt])).toEqual([
      ["running", "a knight, idle pose", at(5_000)],
    ]);
    const done = [...running, ...tool("c3", POLL, claudeOutput(op("completed", { startedAt: at(5_000), finishedAt: at(40_000) })), 41_000)];
    expect(backgroundTasks(done, T0 + 60_000, STALL).map((task) => [task.status, task.endedAt])).toEqual([["done", at(40_000)]]);
  });

  it("calls a job stuck when nothing has been heard of it for the threshold, not when it merely runs long", () => {
    const events = tool("c1", GEN, claudeOutput(op("running", { startedAt: at(0) })));
    expect(backgroundTasks(events, T0 + STALL - 1, STALL)[0]?.status).toBe("running");
    expect(backgroundTasks(events, T0 + STALL, STALL)).toEqual([
      expect.objectContaining({ status: "stuck", heardAt: at(0), startedAt: at(0) }),
    ]);
    expect(backgroundTasks(events, T0 + 60 * MIN, 0)[0]?.status).toBe("running");
    // Polled every few minutes for an hour: an hour-long build, running.
    const polled = [...events];
    for (let minute = 5; minute <= 60; minute += 5) polled.push(...tool(`p${minute}`, POLL, claudeOutput(op("running", { startedAt: at(0) })), minute * MIN));
    expect(backgroundTasks(polled, T0 + 61 * MIN, STALL)[0]?.status).toBe("running");
  });

  it("reads an Unreal run, at the top of a start answer and under `run` in a status answer", () => {
    const BUILD = "mcp__cadre__unreal_build__build";
    const STATUS = "mcp__cadre__unreal_build__build_status";
    const run = (state: string, extra: Record<string, unknown> = {}) => ({ id: "run-1", kind: "build", label: "Build MyGameEditor", state, createdAt: at(0), ...extra });
    const start = tool("b1", BUILD, claudeOutput(run("starting")));
    expect(backgroundTasks(start, T0, STALL).map((task) => [task.status, task.label])).toEqual([["queued", "Build MyGameEditor"]]);
    const hung = [...start, ...tool("b2", STATUS, claudeOutput({ run: run("unresponsive"), errors: 0, warnings: 0 }), MIN)];
    expect(backgroundTasks(hung, T0 + MIN, STALL)[0]?.status).toBe("stuck");
    const ok = [...hung, ...tool("b3", STATUS, claudeOutput({ run: run("succeeded", { finishedAt: at(2 * MIN) }), errors: 0 }), 2 * MIN)];
    expect(backgroundTasks(ok, T0 + 3 * MIN, STALL).map((task) => [task.status, task.endedAt])).toEqual([["done", at(2 * MIN)]]);
    const lost = tool("b4", STATUS, claudeOutput({ run: run("lost", { id: "run-2", error: "The runner is gone." }) }));
    expect(backgroundTasks(lost, T0, STALL).map((task) => [task.status, task.error])).toEqual([["failed", "The runner is gone."]]);
  });

  it("lists a failure with its reason, and ignores answers from tools that are not plugin tools", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("failed", { error: { message: "provider said no" } }))),
      ...tool("c2", "Bash", claudeOutput(op("running", { id: "not-a-job" }))),
      ev("tool_call", { toolCallId: "c3", name: GEN, input: {} }),
      ev("tool_result", { toolCallId: "c3", output: claudeOutput(op("running", { id: "errored" })), isError: true }),
    ];
    expect(backgroundTasks(events, T0, STALL).map((task) => [task.key, task.status, task.error])).toEqual([
      ["job:asset_studio:op-1", "failed", "provider said no"],
    ]);
  });

  it("lists background shells beside jobs, unsettled first", () => {
    const events = [
      ...tool("j1", GEN, claudeOutput(op("completed", { id: "done-job" })), 0),
      ev("tool_call", { toolCallId: "b1", name: "Bash", input: { command: "npm run dev", description: "Start the dev server" } }, 1_000),
      ev("tool_result", { toolCallId: "b1", output: "started", backgroundTaskId: "task-1" }, 1_000),
    ];
    expect(backgroundTasks(events, T0 + 2_000, STALL).map((task) => [task.kind, task.status, task.label])).toEqual([
      ["shell", "running", "Start the dev server"],
      ["job", "done", "a knight, idle pose"],
    ]);
  });

  it("forgets settled jobs at the next message and keeps the ones still going", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("completed", { id: "a" }))),
      ...tool("c2", GEN, claudeOutput(op("running", { id: "b" }))),
      ev("user_message", { text: "is it done?" }, 1_000),
    ];
    expect(backgroundTasks(events, T0 + 2_000, STALL).map((task) => task.key)).toEqual(["job:asset_studio:b"]);
    // And a poll after the message still finds the tool name, from the new call.
    const later = [...events, ...tool("c3", POLL, claudeOutput(op("completed", { id: "b" })), 3_000)];
    expect(backgroundTasks(later, T0 + 4_000, STALL).map((task) => [task.key, task.status])).toEqual([["job:asset_studio:b", "done"]]);
  });

  it("drops a job that was already stuck when the person wrote, and lists it again when asked about", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("running", { id: "abandoned" })), 0),
      ...tool("c2", GEN, claudeOutput(op("running", { id: "fresh" })), 25 * MIN),
      ev("user_message", { text: "is it done?" }, 30 * MIN),
    ];
    expect(backgroundTasks(events, T0 + 31 * MIN, STALL).map((task) => task.key)).toEqual(["job:asset_studio:fresh"]);
    // With the threshold off nothing is ever stuck, so both carry over.
    expect(backgroundTasks(events, T0 + 31 * MIN, 0).map((task) => task.key)).toEqual(["job:asset_studio:abandoned", "job:asset_studio:fresh"]);
    const asked = [...events, ...tool("c3", POLL, claudeOutput(op("completed", { id: "abandoned" })), 31 * MIN)];
    expect(backgroundTasks(asked, T0 + 32 * MIN, STALL).map((task) => [task.key, task.status])).toEqual([
      ["job:asset_studio:fresh", "running"],
      ["job:asset_studio:abandoned", "done"],
    ]);
  });

  it("reads an answer that lands after a message the person sent while the call was out", () => {
    const events = [
      ev("tool_call", { toolCallId: "c1", name: GEN, input: {} }, 0),
      ev("user_message", { text: "also make it blue" }, 1_000),
      ev("tool_result", { toolCallId: "c1", output: claudeOutput(op("queued")), isError: false }, 2_000),
    ];
    expect(backgroundTasks(events, T0 + 3_000, STALL).map((task) => [task.key, task.status])).toEqual([["job:asset_studio:op-1", "queued"]]);
  });

  it("keeps two plugins' jobs apart when they use the same id", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("running", { id: "1" }))),
      ...tool("c2", "mcp__cadre__unreal_build__build", claudeOutput({ id: "1", state: "succeeded", label: "Build" })),
    ];
    expect(backgroundTasks(events, T0, STALL).map((task) => [task.key, task.status])).toEqual([
      ["job:asset_studio:1", "running"],
      ["job:unreal_build:1", "done"],
    ]);
  });

  it("keeps the start time an earlier answer gave when a later one leaves it out", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("queued")), 0),
      ...tool("c2", POLL, claudeOutput(op("running", { startedAt: at(5 * MIN) })), 5 * MIN),
      ...tool("c3", POLL, claudeOutput({ id: "op-1", status: "running" }), 6 * MIN),
    ];
    expect(backgroundTasks(events, T0 + 7 * MIN, STALL).map((task) => [task.startedAt, task.label])).toEqual([[at(5 * MIN), "a knight, idle pose"]]);
  });

  it("keeps a re-listed job's label and start after a message dropped it", () => {
    const events = [
      ...tool("c1", GEN, claudeOutput(op("running", { startedAt: at(0) })), 0),
      ev("user_message", { text: "is it done?" }, 30 * MIN),
      ...tool("c2", POLL, claudeOutput({ id: "op-1", status: "running" }), 31 * MIN),
    ];
    expect(backgroundTasks(events, T0 + 31 * MIN, STALL).map((task) => [task.label, task.startedAt])).toEqual([["a knight, idle pose", at(0)]]);
  });

  it("ignores a subagent's own plugin calls", () => {
    const events = [
      { ...ev("tool_call", { toolCallId: "c1", name: GEN, input: {}, subagentId: "sa" }) },
      { ...ev("tool_result", { toolCallId: "c1", output: claudeOutput(op("running")), isError: false, subagentId: "sa" }) },
    ];
    expect(backgroundTasks(events, T0, STALL)).toEqual([]);
  });
});
