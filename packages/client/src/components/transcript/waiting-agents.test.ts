import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { backgroundAgents } from "./waiting-agents.js";

function evt(seq: number, data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq, ts: `2026-10-01T10:00:0${seq}Z`, event: { kind: "subagent", data } };
}

const status = (seq: number, phase: string): SessionEventMsg => ({
  type: "session.event", sessionId: "s", seq, ts: `2026-10-01T10:00:0${seq}Z`, event: { kind: "status", data: { phase } },
});

/** A report as the adapter writes it; `background` is what makes it the row's business. */
const report = (subagentId: string, extra: Record<string, unknown> = {}) => ({
  subagentId,
  status: "running",
  background: true,
  ...extra,
});

describe("backgroundAgents", () => {
  it("names the background agents still running, and nothing else", () => {
    const agents = backgroundAgents([
      evt(1, report("a", { name: "Godel", totalTokens: 1200, durationMs: 90_000, lastToolName: "Bash" })),
      evt(2, report("b", { status: "completed", name: "Tesla" })),
      // Foreground: the turn waited for it, so the session is not waiting on anything.
      evt(3, { subagentId: "c", status: "running", background: false, name: "Inline" }),
    ]);
    expect(agents.running.map((agent) => [agent.subagentId, agent.name, agent.tokens, agent.durationMs, agent.activity])).toEqual([
      ["a", "Godel", 1200, 90_000, "Bash"],
    ]);
    // The expansion keeps the finished ones too, so a row on its way out still has something to say.
    expect(agents.all.map((agent) => agent.subagentId)).toEqual(["a", "b"]);
  });

  it("keeps the newest report per agent: a report is a whole snapshot, not a delta", () => {
    const agents = backgroundAgents([
      evt(1, report("a", { name: "Godel", totalTokens: 10, lastToolName: "Read" })),
      evt(2, report("a", { name: "Godel", totalTokens: 900, lastToolName: "Edit", summary: "Editing the parser" })),
    ]);
    expect(agents.running[0]).toMatchObject({ tokens: 900, activity: "Editing the parser" });
  });

  it("draws nothing once every background agent has ended, and nothing for ambient housekeeping", () => {
    expect(backgroundAgents([evt(1, report("a", { status: "completed" }))])).toEqual({ running: [], all: [] });
    expect(backgroundAgents([evt(1, report("a", { ambient: true }))])).toEqual({ running: [], all: [] });
    expect(backgroundAgents([])).toEqual({ running: [], all: [] });
  });

  it("skips a report this build cannot read rather than guessing at it", () => {
    // `background` is not a boolean, so the whole report is unreadable and the agent is left out.
    const agents = backgroundAgents([evt(1, { subagentId: "a", status: "running", background: "yes" }), evt(2, report("b", { name: "Tesla" }))]);
    expect(agents.running.map((agent) => agent.subagentId)).toEqual(["b"]);
  });

  it("reads a status this build does not know as running: the session may still be waiting", () => {
    const agents = backgroundAgents([evt(1, report("a", { status: "thinking-hard" }))]);
    expect(agents.running.map((agent) => agent.subagentId)).toEqual(["a"]);
  });

  it("carries what a row needs to stop or open an agent, and lists a finished one beside them", () => {
    const agents = backgroundAgents([
      evt(1, report("a", { toolCallId: "toolu_1", canStop: true, name: "Godel" })),
      evt(2, report("b", { status: "cancelled", name: "Tesla" })),
    ]);
    expect(agents.running.map((agent) => agent.subagentId)).toEqual(["a"]);
    expect(agents.all.find((agent) => agent.subagentId === "a")).toMatchObject({ toolCallId: "toolu_1", canStop: true });
    expect(agents.all.find((agent) => agent.subagentId === "b")).toMatchObject({ status: "cancelled" });
  });

  it("drops an agent the newest report says is no longer the row's business", () => {
    // The vendor flips these mid-flight; a filter that only ever added would keep waiting for ever.
    const agents = backgroundAgents([
      evt(1, report("a", { name: "Godel" })),
      evt(2, { ...report("a"), ambient: true }),
    ]);
    expect(agents).toEqual({ running: [], all: [] });
    expect(backgroundAgents([evt(1, report("a")), evt(2, { subagentId: "a", status: "running", background: false })])).toEqual({ running: [], all: [] });
  });

  it("settles every agent when the session itself exits", () => {
    const agents = backgroundAgents([evt(1, report("a", { name: "Godel" })), status(2, "exited")]);
    expect(agents).toEqual({ running: [], all: [] });
    // A plain idle turn is not an exit: a background agent outlives the turn that spawned it.
    expect(backgroundAgents([evt(1, report("a")), status(2, "idle")]).running).toHaveLength(1);
  });
});
