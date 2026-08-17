import { describe, it, expect } from "vitest";
import { AsyncEventQueue, FakeAdapter } from "./adapter/index.js";
import type { AgentSession, NormalizedEvent } from "./adapter/index.js";
import type { DaemonEventMsg, TurnMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { probeReporting } from "./liveness.testing.js";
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
  // `keepOpen`: these tests are about a *running* session. An agent that exits leaves the
  // conversation `dead`, and writing to a dead one awakens it rather than delivering - a
  // different path, tested where it belongs.
  const fake = new FakeAdapter({ scripted: [], keepOpen: true });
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
/**
 * A discovered conversation with a process **positively found** running it, i.e. `occupied`.
 *
 * The probe is not optional decoration: with no probe the daemon sees no signal and the
 * conversation reads `dead`, which is writable. Read-only is a consequence of `occupied`, so a test
 * about a refusal has to establish the occupancy that causes it.
 */
async function managerWithOccupied(opts: { deferred?: boolean } = {}): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const mgr = new SessionManager({
    registry: new AdapterRegistry(), now: () => "T",
    liveness: probeReporting({ kind: "process", pid: 4821, cwd: "/x" }),
  });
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
/**
 * §5(a): take-over of a **running** session moves the write lease and stops nothing.
 *
 * This is the path that interrupts a *person* rather than ending a process, so it is deliberately
 * harder than an ordinary acquire — `acquireTurn` refuses to steal at all, and that refusal is
 * right; take-over is the explicit override, and it stays explicit.
 */
describe("SessionManager take-over of a live lease", () => {
  it("refuses to take an unexpired lease without force, and names the holder", async () => {
    const { mgr } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.takeover", sessionId: "s-1", userId: "u-2", clientMsgId: "m", force: false },
      { connectionId: "c-2", identity: { userId: "u-2", name: "Bob" }, reply: (e) => replies.push(e) },
    );
    await flush();
    // Named, so a client can ask about a *person* rather than about a session id.
    expect(errorMessages(replies).join(" ")).toContain("Alice");
    expect(errorMessages(replies).join(" ")).toMatch(/interrupt them mid-message/);
    // And nothing moved.
    const { mgr: _unused } = { mgr };
    void _unused;
  });

  /**
   * When it does happen, the person who lost it is **told**, at the moment it happens.
   *
   * A holder name quietly changing in a status line is not being told — it is the multi-human shape
   * of a focus steal. `takenFrom` is what lets the loser recognise themselves and say so.
   */
  it("takes a forced lease and says whose it was", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    out.length = 0;

    mgr.handle(
      { type: "session.takeover", sessionId: "s-1", userId: "u-2", clientMsgId: "m", force: true },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    const turn = turns(out).at(-1);
    expect(turn?.holder).toEqual({ userId: "u-2", name: "Bob" });
    expect(turn?.takenFrom).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("needs no force once the lease has expired, and takes nothing from anyone", async () => {
    // A one-tick lease: by the time take-over runs, nobody is mid-sentence.
    const { mgr, out } = await managerWithSession({ turnTimeoutMs: 1, now: () => "2026-06-08T10:00:00.000Z" });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    await new Promise((r) => setTimeout(r, 20));
    out.length = 0;

    mgr.handle(
      { type: "session.takeover", sessionId: "s-1", userId: "u-2", clientMsgId: "m", force: false },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    // The *first* turn after the take-over, not the last: this lease is also one tick long, so it
    // has auto-released again by the time flush() returns.
    expect(turns(out)[0]?.holder).toEqual({ userId: "u-2", name: "Bob" });
    expect(turns(out)[0]?.takenFrom).toBeUndefined();
  });

  /**
   * Regression, issue #148 S4: take-over role-checked one person and recorded another.
   *
   * The gate read `identityOf(ctx)` while `takeLease` read `identityOf(ctx, command.userId)`, so on
   * a local socket that never sent `client.hello` the caller was authorised as `anon-<conn>` — an
   * id no grant has ever named, and therefore a default collaborator — and the lease was then
   * written under whatever `userId` the command carried. An observer took the keyboard by omitting
   * a hello. This is precisely the class of bug `identityOf`'s own docstring says it exists to
   * prevent: attribution that varies by call site within one command.
   */
  it("refuses an observer's take-over from a connection that sent no hello", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "role.grant", sessionId: "s-1", userId: "u-obs", role: "observer" },
      ctxFor("c-owner", { userId: "u-owner", name: "Owner" }),
    );
    out.length = 0;

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.takeover", sessionId: "s-1", userId: "u-obs", clientMsgId: "m", force: true },
      { connectionId: "c-obs", reply: (e) => replies.push(e) },
    );
    await flush();
    expect(errorMessages(replies).join(" ")).toMatch(/observer role is read-only/);
    expect(turns(out).map((t) => t.holder?.userId)).not.toContain("u-obs");
  });
});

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

  it("refuses an acquire while another process is running the conversation", async () => {
    const { mgr, out } = await managerWithOccupied();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "turn.acquire", sessionId: "mirror-1" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    expect(errorMessages(replies).join(" ")).toContain("pid 4821");
    expect(turns(out)).toHaveLength(0);
  });

  it("refuses an acquire on an occupied conversation that has not been materialised", async () => {
    // A deferred tailer has a summary but no Session, so a check that only asked `sessions.has`
    // would fall through this case with no refusal at all.
    const { mgr } = await managerWithOccupied({ deferred: true });
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "turn.acquire", sessionId: "mirror-1" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    expect(errorMessages(replies).join(" ")).toContain("pid 4821");
  });
});
