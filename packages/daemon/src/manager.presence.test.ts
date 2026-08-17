import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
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
  // `keepOpen`: these tests are about a *running* session. An agent that exits leaves the
  // conversation `dead`, and writing to a dead one awakens it rather than delivering - a
  // different path, tested where it belongs.
  const fake = new FakeAdapter({ scripted: [], keepOpen: true });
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

  // The identity presence renders is a copy taken at attach time, so a rename had to be plumbed
  // through rather than read live.
  it("re-announces an attached connection under its new name on a repeat client.hello", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "client.hello", userId: "u-1", name: "Alice Cooper" }, ctxFor("c-1", { userId: "u-1", name: "Alice Cooper" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice Cooper", role: "collaborator" }]);
  });

  it("says nothing for a hello that changes nothing, or for an unattached connection", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    const before = presenceFor(out).length;
    mgr.handle({ type: "client.hello", userId: "u-1", name: "Alice" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "client.hello", userId: "u-7", name: "Nobody" }, ctxFor("c-7", { userId: "u-7", name: "Nobody" }));
    expect(presenceFor(out).length).toBe(before);
  });
});

/**
 * A relay attach registers a daemon-side connection the daemon can never see close, so the relay has
 * to say so. Without this the viewer is a permanent ghost — and, worse, keeps the daemon believing
 * somebody is watching, which is the condition that suppresses out-of-band escalation.
 */
describe("SessionManager relay viewer departure", () => {
  const RELAY_CONN = "relay:m-1:u-remote";

  it("drops the viewer and re-announces presence", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor(RELAY_CONN, { userId: "u-remote", name: "Remote" }));
    expect(presenceFor(out).at(-1)?.viewers).toHaveLength(2);
    mgr.releaseRelayViewer(RELAY_CONN, "s-1");
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice", role: "collaborator" }]);
  });

  it("releases the turn the departing viewer was holding", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor(RELAY_CONN, { userId: "u-remote", name: "Remote" }));
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor(RELAY_CONN, { userId: "u-remote", name: "Remote" }));
    expect(out.filter((e) => e.type === "turn").at(-1)?.holder).not.toBeNull();
    mgr.releaseRelayViewer(RELAY_CONN, "s-1");
    expect(out.filter((e) => e.type === "turn").at(-1)?.holder).toBeNull();
  });

  it("ignores a departure for a session the connection was not attached to", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor(RELAY_CONN, { userId: "u-remote", name: "Remote" }));
    const before = presenceFor(out).length;
    mgr.releaseRelayViewer(RELAY_CONN, "other");
    expect(presenceFor(out).length).toBe(before);
    expect(presenceFor(out).at(-1)?.viewers).toHaveLength(1);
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
