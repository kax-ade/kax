import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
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

async function managerWithSession(
  opts: { turnTimeoutMs?: number; scheduleTimeout?: (cb: () => void, ms: number) => () => void } = {},
): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T", ...opts });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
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
});
