import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "@cadre/adapter";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { Session } from "./session.js";

const throwingAgent: AgentSession = {
  events: { async *[Symbol.asyncIterator]() { throw new Error("stream boom"); } },
  async send() {},
  async respondPermission() {},
  async stop() {},
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function fakeAgentSession() {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  const sent: string[] = [];
  const decisions: string[] = [];
  let stopped = false;
  const agent: AgentSession = {
    events: queue,
    async send(text) { sent.push(text); },
    async respondPermission(requestId, decision) { decisions.push(`${requestId}:${decision}`); },
    async stop() { stopped = true; queue.close(); },
  };
  return { queue, sent, decisions, agent, isStopped: () => stopped };
}

describe("Session", () => {
  it("emits a spawned status first, then wraps adapter events with seq/ts", async () => {
    const { queue, agent } = fakeAgentSession();
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T0");
    session.begin();
    queue.push({ kind: "assistant_text", data: { text: "hi" } });
    queue.push({ kind: "status", data: { phase: "result" } });
    queue.close();
    await flush();

    expect(out).toEqual([
      { type: "session.event", sessionId: "s-1", seq: 0, ts: "T0", event: { kind: "status", data: { phase: "spawned" } } },
      { type: "session.event", sessionId: "s-1", seq: 1, ts: "T0", event: { kind: "assistant_text", data: { text: "hi" } } },
      { type: "session.event", sessionId: "s-1", seq: 2, ts: "T0", event: { kind: "status", data: { phase: "result" } } },
    ]);
  });

  it("delegates send, respondPermission, and stop to the agent session", async () => {
    const { agent, sent, decisions, isStopped } = fakeAgentSession();
    const session = new Session("s-2", agent, () => {}, () => "T");
    session.begin();
    await session.send("hello");
    await session.respondPermission("r-1", "allow", "once");
    await session.stop();
    expect(sent).toEqual(["hello"]);
    expect(decisions).toEqual(["r-1:allow"]);
    expect(isStopped()).toBe(true);
  });

  it("emits an error event when the adapter event stream throws", async () => {
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-3", throwingAgent, (e) => out.push(e), () => "T0");
    session.begin();
    await flush();
    expect(out).toEqual([
      { type: "session.event", sessionId: "s-3", seq: 0, ts: "T0", event: { kind: "status", data: { phase: "spawned" } } },
      { type: "session.event", sessionId: "s-3", seq: 1, ts: "T0", event: { kind: "error", data: { message: "stream boom" } } },
    ]);
  });
});
