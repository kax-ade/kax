import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { DaemonEventMsg, SessionEventMsg, Viewer } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { InMemoryContactChannel } from "./contact-channel.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
const APPROVER: Viewer = { userId: "humanlayer:alice@co", name: "Alice (Slack)" };
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function resolvedEvents(out: DaemonEventMsg[]): SessionEventMsg[] {
  return out.filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "approval_resolved");
}

/**
 * A manual timer harness so escalation fires deterministically.
 *
 * Each timer fires **at most once**, and `fire()` only fires the ones that already existed when it
 * was called. Both properties model `setTimeout`, and both matter: the escalation callback schedules
 * a further timer (the channel deadline), so a harness that re-fired or cascaded would make one
 * `fire()` collapse the grace period *and* the channel deadline into the same instant, and every
 * escalation test would then see its channel time out instead of answering.
 */
function timerHarness() {
  const timers: Array<{ cb: () => void; canceled: boolean; fired: boolean }> = [];
  const scheduleTimeout = (cb: () => void) => {
    const t = { cb, canceled: false, fired: false };
    timers.push(t);
    return () => {
      t.canceled = true;
    };
  };
  const fire = () => {
    for (const t of [...timers]) {
      if (t.canceled || t.fired) continue;
      t.fired = true;
      t.cb();
    }
  };
  return { scheduleTimeout, fire };
}

async function managerWithChannel(opts: {
  channel?: InMemoryContactChannel;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  adapter?: FakeAdapter;
  sessionIds?: string[];
} = {}) {
  const fake = opts.adapter
    // `keepOpen`: these tests escalate and answer this request, which needs an agent that is still
    // there. A closed stream withdraws it instead (see `FakeAdapterOptions.keepOpen`).
    ?? new FakeAdapter({ scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }], keepOpen: true });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const ids = opts.sessionIds ?? ["s-1"];
  let next = 0;
  const mgr = new SessionManager({
    registry,
    newId: () => ids[next++] ?? `extra-${next}`,
    now: () => "2026-06-09T00:00:00.000Z",
    contactChannel: opts.channel,
    escalationGraceMs: 30_000,
    scheduleTimeout: opts.scheduleTimeout,
  });
  mgr.onEvent((e) => out.push(e));
  for (let i = 0; i < ids.length; i += 1) {
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } }, ctxFor("c-a", { userId: "u-a", name: "Alice" }));
    await flush();
  }
  return { mgr, out };
}

describe("SessionManager escalation", () => {
  it("escalates an unviewed prompt after the grace timer and injects the channel decision", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr, out } = await managerWithChannel({ channel, scheduleTimeout });
    void mgr;
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(true);
    channel.answer("r-1", "allow", APPROVER);
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && (ev.event.data as { name: string; decision: string })).toMatchObject({ name: "Alice (Slack)", decision: "allow" });
  });

  it("does not escalate when a viewer is attached at fire time", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-b", { userId: "u-b", name: "Bob" }));
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
  });

  it("cancels escalation when an in-app decision resolves the request first", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    // In-app decision (3c) resolves r-1 before the grace timer fires.
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "allow", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
    expect(channel.canceled).toContain("r-1");
  });

  it("never escalates when no channel is configured", async () => {
    const { scheduleTimeout, fire } = timerHarness();
    const { out } = await managerWithChannel({ channel: undefined, scheduleTimeout });
    fire();
    await flush();
    expect(resolvedEvents(out).length).toBe(0);
  });

  it("does not escalate after the session is stopped", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    await mgr.stop("s-1");
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
  });

  it("escalates both sessions when two of them raise the same requestId", async () => {
    // Adapter requestIds are unique *within* a session. Keying escalations by requestId alone made
    // the second session's prompt look like a duplicate of the first and silently drop it.
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    await managerWithChannel({ channel, scheduleTimeout, sessionIds: ["s-1", "s-2"] });
    fire();
    await flush();
    expect(channel.requests.map((r) => r.sessionId).sort()).toEqual(["s-1", "s-2"]);
  });

  it("resolving one session's request leaves the other session's identically-named escalation armed", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout, sessionIds: ["s-1", "s-2"] });
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "allow", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    fire();
    await flush();
    // Only s-1's timer was cancelled; s-2's prompt is still nobody's business but the channel's.
    expect(channel.requests.map((r) => r.sessionId)).toEqual(["s-2"]);
  });

  it("gives up on a channel that never answers, and tells it to stop waiting", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { out } = await managerWithChannel({ channel, scheduleTimeout });
    fire(); // grace period elapses -> escalate, which arms the channel deadline
    await flush();
    expect(channel.wasRequested("r-1")).toBe(true);
    fire(); // channel deadline elapses with no answer
    await flush();
    expect(channel.canceled).toContain("r-1");
    // Nothing was decided on the channel's behalf: an unanswered prompt stays unanswered.
    expect(resolvedEvents(out)).toHaveLength(0);
  });

  it("recalls a channel prompt that has already gone out when someone decides in-app", async () => {
    // The escalation map entry is deleted the moment the grace timer fires, so by the time the channel
    // is actually waiting there is nothing in it. Guarding the channel's `cancel` on that entry meant
    // an in-app decision left a Slack prompt live — and answerable — for the whole channel deadline.
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr, out } = await managerWithChannel({ channel, scheduleTimeout });
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(true);

    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "deny", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    expect(channel.canceled).toContain("r-1");
    // And the in-app answer is the one on record — the channel's late reply cannot overwrite it.
    channel.answer("r-1", "allow", APPROVER);
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    const ev = resolvedEvents(out)[0];
    expect(ev?.type === "session.event" && (ev.event.data as { decision: string }).decision).toBe("deny");
  });

  it("cancels only the deciding session's channel prompt when two share a requestId", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr, out } = await managerWithChannel({ channel, scheduleTimeout, sessionIds: ["s-1", "s-2"] });
    fire();
    await flush();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "deny", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    // s-2's channel prompt was NOT recalled with s-1's: an answer to it still lands. Cancelling by
    // bare requestId would have settled both, losing s-2's approval entirely.
    channel.answer("r-1", "allow", APPROVER, "s-2");
    await flush();
    const bySession = resolvedEvents(out).map((e) => e.sessionId).sort();
    expect(bySession).toEqual(["s-1", "s-2"]);
  });

  it("survives a channel whose requestApproval rejects", async () => {
    const channel = {
      requests: [] as string[],
      requestApproval(ctx: { requestId: string }) {
        this.requests.push(ctx.requestId);
        return Promise.reject(new Error("channel exploded"));
      },
    };
    const { scheduleTimeout, fire } = timerHarness();
    const { out } = await managerWithChannel({ channel: channel as unknown as InMemoryContactChannel, scheduleTimeout });
    fire();
    await flush();
    expect(channel.requests).toEqual(["r-1"]);
    expect(resolvedEvents(out)).toHaveLength(0);
  });
});

describe("SessionManager decision rollback", () => {
  it("retracts the decision and re-opens the request when the agent refuses it", async () => {
    const adapter = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
      respondPermissionError: "app-server closed",
      keepOpen: true,
    });
    const { mgr, out } = await managerWithChannel({ adapter });
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "allow", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    // The optimistic claim went out...
    expect(resolvedEvents(out)).toHaveLength(1);
    // ...and was then retracted where it was made, rather than left standing.
    const correction = out.filter((e) => e.type === "session.event" && e.event.kind === "error").at(-1);
    expect(correction?.type === "session.event" && (correction.event.data as { message: string }).message)
      .toContain("permission r-1 was not applied (app-server closed); it is still pending");
    // And the request is decidable again — a rollback that only dropped the audit entry would have
    // left it permanently unanswerable, since a non-pending id is refused.
    out.length = 0;
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-b", decision: "deny", scope: "once" },
      ctxFor("c-b", { userId: "u-b", name: "Bob" }),
    );
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
  });

  it("puts the retraction in the session's numbered stream, after the claim it retracts", async () => {
    // The `approval_resolved` being retracted is in the replay ring and in the archive. A correction
    // stamped OUT_OF_BAND_SEQ would reach whoever was watching at the time and nobody else, leaving
    // every later reader — a reconnect, a replay, the archive — still told the permission was applied.
    const adapter = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
      respondPermissionError: "app-server closed",
      keepOpen: true,
    });
    const { mgr, out } = await managerWithChannel({ adapter });
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "allow", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    const claim = resolvedEvents(out).at(-1);
    const retraction = out.filter((e) => e.type === "session.event" && e.event.kind === "error").at(-1);
    expect(claim?.type === "session.event" && retraction?.type === "session.event"
      && retraction.seq > claim.seq).toBe(true);

    // The decisive part: a client attaching afterwards replays both, not just the false claim.
    const replayed: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 },
      { connectionId: "c-late", identity: { userId: "u-c", name: "Carol" }, reply: (e) => replayed.push(e) });
    await flush();
    const kinds = replayed.filter((e) => e.type === "session.event").map((e) => e.type === "session.event" ? e.event.kind : "");
    expect(kinds).toContain("approval_resolved");
    expect(kinds).toContain("error");
  });
});
