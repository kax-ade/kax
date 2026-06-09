import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg, Viewer } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { InMemoryContactChannel } from "./contact-channel.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
const APPROVER: Viewer = { userId: "humanlayer:alice@co", name: "Alice (Slack)" };
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function resolvedEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
}

// A manual timer harness so escalation fires deterministically.
function timerHarness() {
  const timers: Array<{ cb: () => void; canceled: boolean }> = [];
  const scheduleTimeout = (cb: () => void) => {
    const t = { cb, canceled: false };
    timers.push(t);
    return () => {
      t.canceled = true;
    };
  };
  const fire = () => {
    for (const t of timers) if (!t.canceled) t.cb();
  };
  return { scheduleTimeout, fire };
}

async function managerWithChannel(opts: { channel?: InMemoryContactChannel; scheduleTimeout?: (cb: () => void, ms: number) => () => void } = {}) {
  const fake = new FakeAdapter({ scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({
    registry,
    newId: () => "s-1",
    now: () => "2026-06-09T00:00:00.000Z",
    contactChannel: opts.channel,
    escalationGraceMs: 30_000,
    scheduleTimeout: opts.scheduleTimeout,
  });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } }, ctxFor("c-a", { userId: "u-a", name: "Alice" }));
  await flush();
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
});
