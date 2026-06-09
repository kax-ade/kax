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

async function managerWithSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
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
