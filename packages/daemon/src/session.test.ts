import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "./adapter/index.js";
import type { AgentSession, NormalizedEvent } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { approxBytes, Session } from "./session.js";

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

describe("Session replay buffer", () => {
  function fakeAgent(events: NormalizedEvent[]): { agent: AgentSession; queue: AsyncEventQueue<NormalizedEvent> } {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    for (const e of events) queue.push(e);
    const agent: AgentSession = {
      events: queue,
      async send() {},
      async respondPermission() {},
      async stop() { queue.close(); },
    };
    return { agent, queue };
  }

  const flushBuffer = () => new Promise((r) => setTimeout(r, 10));

  it("buffers emitted events and replays them in seq order from fromSeq", async () => {
    const { agent, queue } = fakeAgent([
      { kind: "assistant_text", data: { text: "a" } },
      { kind: "assistant_text", data: { text: "b" } },
    ]);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferLimit: 100 });
    session.begin();
    await flushBuffer();
    queue.close();
    await flushBuffer();

    const all = session.buffered(0);
    expect(all.map((e) => e.seq)).toEqual([0, 1, 2]); // status(0) + two texts
    expect(session.buffered(2).map((e) => e.seq)).toEqual([2]);
  });

  it("drops oldest events beyond bufferLimit", async () => {
    const events: NormalizedEvent[] = Array.from({ length: 5 }, (_v, i) => ({
      kind: "assistant_text" as const,
      data: { text: String(i) },
    }));
    const { agent, queue } = fakeAgent(events);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferLimit: 3 });
    session.begin();
    await flushBuffer();
    queue.close();
    await flushBuffer();

    const buffered = session.buffered(0);
    expect(buffered).toHaveLength(3);
    // 6 events total (status + 5 texts), seqs 0..5; only last 3 kept: 3,4,5
    expect(buffered.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it("invokes onClose with 'ended' when the agent stream completes", async () => {
    const { agent, queue } = fakeAgent([]);
    const closes: Array<{ id: string; status: string }> = [];
    const session = new Session("s-1", agent, () => {}, () => "T", {
      onClose: (id, status) => closes.push({ id, status }),
    });
    session.begin();
    queue.close();
    await flushBuffer();
    expect(closes).toEqual([{ id: "s-1", status: "ended" }]);
  });
});

describe("Session replay ring byte cap", () => {
  function fakeAgent(events: NormalizedEvent[]): { agent: AgentSession; queue: AsyncEventQueue<NormalizedEvent> } {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    for (const e of events) queue.push(e);
    const agent: AgentSession = {
      events: queue,
      async send() {},
      async respondPermission() {},
      async stop() { queue.close(); },
    };
    return { agent, queue };
  }
  const flushBuffer = () => new Promise((r) => setTimeout(r, 10));

  it("evicts oldest events once the byte cap is reached, with the count cap untouched", async () => {
    const mib = 1024 * 1024;
    const events: NormalizedEvent[] = Array.from({ length: 5 }, (_v, i) => ({
      kind: "transcript_line" as const,
      data: { raw: `${i}`.padEnd(mib, "x") },
    }));
    const { agent, queue } = fakeAgent(events);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferBytesLimit: 4 * mib });
    session.begin();
    await flushBuffer();
    queue.close();
    await flushBuffer();

    // 6 events emitted (status + 5 × ~1MiB) and the 1000-event count cap is nowhere
    // near reached, yet only the newest that fit in 4MiB survive.
    expect(session.lastSeq).toBe(5);
    expect(session.buffered(0).map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it("keeps a single event larger than the whole cap so replay is never empty", async () => {
    const { agent, queue } = fakeAgent([
      { kind: "transcript_line", data: { raw: "y".repeat(2048) } },
    ]);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferBytesLimit: 512 });
    session.begin();
    await flushBuffer();
    queue.close();
    await flushBuffer();
    expect(session.buffered(0).map((e) => e.seq)).toEqual([1]);
  });

  it("continues seq numbering from startSeq without re-announcing spawned", async () => {
    const { agent, queue } = fakeAgent([{ kind: "assistant_text", data: { text: "resumed" } }]);
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T", { startSeq: 7 });
    session.begin();
    await flushBuffer();
    queue.close();
    await flushBuffer();

    expect(out.map((e) => (e.type === "session.event" ? `${e.seq}:${e.event.kind}` : e.type))).toEqual([
      "7:assistant_text",
    ]);
    expect(session.buffered(7).map((e) => e.seq)).toEqual([7]);
    expect(session.buffered(8)).toEqual([]);
  });
});

describe("approxBytes", () => {
  it("sums string lengths and charges a flat cost per scalar", () => {
    expect(approxBytes({ text: "abcdefghij" }, 1000)).toBe(14); // 4 (key) + 10
    expect(approxBytes({ a: 1, b: true, c: null }, 1000)).toBe(3 + 3 * 16);
  });

  it("charges the over-budget cost for a payload deeper than the walk budget", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 40; i += 1) deep = { nested: deep };
    expect(approxBytes(deep, 4096)).toBe(4096);
  });

  it("charges the over-budget cost for a payload wider than the node budget", () => {
    expect(approxBytes(Array.from({ length: 5000 }, () => 1), 4096)).toBe(4096);
  });
});

describe("Session.emitApprovalResolved", () => {
  it("emits an attributed approval_resolved event with its own seq and buffers it", async () => {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    const agent: AgentSession = {
      events: queue,
      async send() {},
      async respondPermission() {},
      async stop() { queue.close(); },
    };
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T");
    session.begin(); // status seq 0
    session.emitApprovalResolved({ requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" });
    queue.close();

    const ev = out.find((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
    expect(ev).toEqual({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "approval_resolved", data: { requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" } },
    });
    expect(session.buffered(1).some((e) => e.event.kind === "approval_resolved")).toBe(true);
  });
});

describe("Session.emitUserMessage", () => {
  it("emits an attributed user_message event with its own seq and buffers it", async () => {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    const agent: AgentSession = {
      events: queue,
      async send() {},
      async respondPermission() {},
      async stop() { queue.close(); },
    };
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T");
    session.begin(); // emits status seq 0
    session.emitUserMessage("u-1", "Alice", "hello");
    queue.close();

    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um).toEqual({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "user_message", data: { userId: "u-1", name: "Alice", text: "hello" } },
    });
    // It is in the replay buffer for late-joiners.
    expect(session.buffered(1).some((e) => e.event.kind === "user_message")).toBe(true);
  });
});
