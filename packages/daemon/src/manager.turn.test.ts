import { describe, it, expect } from "vitest";
import { AsyncEventQueue, FakeAdapter } from "@cadre/adapter";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg, TurnMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function turns(out: DaemonEventMsg[]): TurnMsg[] {
  return out.filter((e): e is TurnMsg => e.type === "turn");
}
function errorMessages(events: DaemonEventMsg[]): string[] {
  return events
    .filter((e) => e.type === "session.event" && e.event.kind === "error")
    .map((e) => (e.type === "session.event" ? (e.event.data as { message: string }).message : ""));
}

const OWNER = { connectionId: "c-owner", identity: { userId: "u-owner", name: "Owner" } };

async function managerWithSession(
  opts: { turnTimeoutMs?: number; now?: () => string; scheduleTimeout?: (cb: () => void, ms: number) => () => void } = {},
): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T", ...opts });
  mgr.onEvent((e) => out.push(e));
  // Spawned by an identified connection so the session has a real owner to grant roles with.
  mgr.handle(
    { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } },
    { ...OWNER, reply: () => {} },
  );
  await flush();
  return { mgr, out };
}

function readOnlyAgent(queue: AsyncEventQueue<NormalizedEvent>): AgentSession {
  return {
    events: queue,
    async send() { throw new Error("read-only"); },
    async respondPermission() { throw new Error("read-only"); },
    async stop() { queue.close(); },
  };
}

/** A human-started mirror, either materialised (`adopt`) or still deferred (no Session yet). */
async function managerWithMirror(opts: { deferred?: boolean } = {}): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
  const queue = new AsyncEventQueue<NormalizedEvent>();
  if (opts.deferred === true) {
    mgr.registerDeferredMirror({
      sessionId: "mirror-1", machineId: "local", vendor: "claude", cwd: "/x",
      factory: async () => readOnlyAgent(queue),
    });
  } else {
    mgr.adopt({ sessionId: "mirror-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(queue) });
  }
  await flush();
  const out: DaemonEventMsg[] = [];
  mgr.onEvent((e) => out.push(e));
  return { mgr, out };
}

describe("SessionManager turn", () => {
  it("emits a holder on acquire of a free session", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("does not steal: a different user's acquire re-emits the current holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("clears the holder on release by the holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "turn.release", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).toBeNull();
  });

  it("ignores release by a non-holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    const before = turns(out).length;
    mgr.handle({ type: "turn.release", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(turns(out).length).toBe(before);
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("auto-releases when the idle lease fires", async () => {
    let fire: (() => void) | undefined;
    const schedule = (cb: () => void) => {
      fire = cb;
      return () => {};
    };
    const { mgr, out } = await managerWithSession({ scheduleTimeout: schedule });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).not.toBeNull();
    fire?.();
    expect(turns(out).at(-1)?.holder).toBeNull();
  });

  it("the holder's input re-arms the lease", async () => {
    let arms = 0;
    const schedule = () => {
      arms++;
      return () => {};
    };
    const { mgr } = await managerWithSession({ scheduleTimeout: schedule });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(arms).toBe(1);
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-1" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    expect(arms).toBe(2);
  });

  it("releases the turn when the holding connection disconnects", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.onDisconnect("c-1");
    expect(turns(out).at(-1)?.holder).toBeNull();
  });

  it("replays the current turn to a connection attaching to a held session", async () => {
    const { mgr } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    const replies: DaemonEventMsg[] = [];
    const ctx: ReplyContext = { connectionId: "c-2", identity: { userId: "u-2", name: "Bob" }, reply: (e) => replies.push(e) };
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctx);
    expect(turns(replies).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("does not replay a turn to a connection attaching to a free session", async () => {
    const { mgr } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    const ctx: ReplyContext = { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) };
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctx);
    expect(turns(replies)).toHaveLength(0);
  });

  it("derives expiresAt from the injected clock, not the wall clock", async () => {
    const { mgr, out } = await managerWithSession({ now: () => "2026-01-01T00:00:00.000Z", turnTimeoutMs: 60_000 });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.expiresAt).toBe("2026-01-01T00:01:00.000Z");
  });
});

/**
 * The turn token is the precondition for writing to a PTY (§7.2 R3), so who may *take* it is a write
 * gate, not a cosmetic one — an observer or a mirror viewer holding it blocks everyone entitled to
 * write, and no later check re-examines whether they should have had it.
 */
describe("SessionManager turn gates", () => {
  it("refuses an observer's acquire and leaves the keyboard free", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    // The spawner is owner, so it can downgrade Bob.
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-2", role: "observer" }, { ...OWNER, reply: () => {} });
    mgr.handle(
      { type: "turn.acquire", sessionId: "s-1" },
      { connectionId: "c-2", identity: { userId: "u-2", name: "Bob" }, reply: (e) => replies.push(e) },
    );
    expect(errorMessages(replies)).toContain("observer role is read-only");
    expect(turns(out).at(-1)?.holder ?? null).toBeNull();
  });

  it("still lets a collaborator acquire", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-2", name: "Bob" });
  });

  it("refuses an acquire on a read-only (human-started) mirror", async () => {
    const { mgr, out } = await managerWithMirror();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "turn.acquire", sessionId: "mirror-1" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    expect(errorMessages(replies).join(" ")).toContain("read-only (human-started)");
    expect(turns(out)).toHaveLength(0);
  });

  it("refuses an acquire on a mirror that has not been materialised", async () => {
    // A deferred mirror has a summary but no Session, so a check that only asked `sessions.has`
    // would fall through this case with no refusal at all.
    const { mgr } = await managerWithMirror({ deferred: true });
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "turn.acquire", sessionId: "mirror-1" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    expect(errorMessages(replies).join(" ")).toContain("read-only (human-started)");
  });
});
