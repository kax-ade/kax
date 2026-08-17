import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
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

describe("external presence injection (0c)", () => {
  it("rebroadcasts injected relay presence to event handlers", async () => {
    const { mgr, out } = await managerWithSession();
    const msg = {
      type: "presence" as const, sessionId: "s-1",
      viewers: [{ userId: "u-remote", name: "Remote", verified: true }],
    };
    mgr.emitExternalPresence(msg);
    expect(out).toContainEqual(msg);
  });

  it("lists local presence snapshots for attached sessions", async () => {
    const { mgr } = await managerWithSession();
    expect(mgr.listLocalPresence()).toEqual([]); // no attachments yet
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(mgr.listLocalPresence()).toEqual([
      { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Alice", role: "collaborator" }] },
    ]);
  });
});
