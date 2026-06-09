import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg, PresenceMsg } from "@cadre/protocol";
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
function presenceFor(out: DaemonEventMsg[]): PresenceMsg[] {
  return out.filter((e): e is PresenceMsg => e.type === "presence");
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

describe("SessionManager presence", () => {
  it("emits presence with both viewers when two connections attach", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(presenceFor(out).at(-1)).toEqual({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice", role: "collaborator" }, { userId: "u-2", name: "Bob", role: "collaborator" }],
    });
  });

  it("de-duplicates viewers by userId across connections", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-1", name: "Alice" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice", role: "collaborator" }]);
  });

  it("drops a viewer on session.detach", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    mgr.handle({ type: "session.detach", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice", role: "collaborator" }]);
  });

  it("drops all of a connection's viewers on disconnect", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    mgr.onDisconnect("c-1");
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-2", name: "Bob", role: "collaborator" }]);
  });
});

describe("SessionManager attribution", () => {
  it("emits a user_message event using ctx identity before forwarding to the agent", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-1" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um?.type === "session.event" && um.event.data).toEqual({ userId: "u-1", name: "Alice", text: "hi" });
  });

  it("falls back to the command userId as the name when no identity is present", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-9", text: "yo", clientMsgId: "m-2" },
      ctxFor("c-9"),
    );
    await flush();
    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um?.type === "session.event" && um.event.data).toEqual({ userId: "u-9", name: "u-9", text: "yo" });
  });
});
