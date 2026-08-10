import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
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
function resolvedEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
}

function errorEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "error");
}

/**
 * A session whose agent has two outstanding permission requests, `r-1` and `r-2`.
 *
 * Scripted deliberately: a decision is only recorded for a request the agent actually raised, so a
 * harness that spawned an empty session would let every test below pass against a manager that
 * accepted any `requestId` at all — which is precisely the hole these tests are meant to fence.
 */
async function managerWithSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({
    scripted: [
      { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
      { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    ],
  });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { mgr, out };
}

describe("SessionManager approval attribution", () => {
  it("emits an attributed approval_resolved using ctx identity", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once",
    });
  });

  it("falls back to the command userId as the name when no identity is present", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-2", userId: "u-9", decision: "deny", scope: "once" },
      ctxFor("c-9"),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-2", userId: "u-9", name: "u-9", decision: "deny", scope: "once",
    });
  });
});

describe("SessionManager approval request validation", () => {
  it("refuses a decision for a requestId the agent never raised, and records no audit entry", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "made-up", userId: "u-1", decision: "allow", scope: "once" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    await flush();
    // No attributed audit record for a question nobody asked.
    expect(resolvedEvents(out)).toHaveLength(0);
    const refusal = errorEvents(replies).at(-1);
    expect(refusal?.type === "session.event" && (refusal.event.data as { message: string }).message)
      .toContain("no permission request made-up is awaiting a decision");
  });

  it("refuses a *second* decision on a resolved requestId silently (no error, no second audit entry)", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    const ctx: ReplyContext = { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) };
    const decide = { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" } as const;
    mgr.handle(decide, ctx);
    await flush();
    replies.length = 0;
    mgr.handle(decide, ctx);
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    // A double-click is not an error: the caller already saw the approval_resolved it is repeating.
    expect(errorEvents(replies)).toHaveLength(0);
  });

});

describe("SessionManager approval idempotency", () => {
  it("ignores a second decision for the same requestId (no duplicate approval_resolved)", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-2", decision: "deny", scope: "once" },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    const resolved = resolvedEvents(out);
    expect(resolved.length).toBe(1);
    expect(resolved[0]?.type === "session.event" && (resolved[0].event.data as { name: string }).name).toBe("Alice");
  });
});
