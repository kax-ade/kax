import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}

describe("SessionManager spawn", () => {
  it("spawns via the resolved adapter and emits spawned + wrapped events", async () => {
    const fake = new FakeAdapter({ scripted: [{ kind: "assistant_text", data: { text: "hi" } }] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();

    const sessionEvents = out.filter((e) => e.type === "session.event");
    expect(sessionEvents).toEqual([
      { type: "session.event", sessionId: "s-1", seq: 0, ts: "T", event: { kind: "status", data: { phase: "spawned" } } },
      { type: "session.event", sessionId: "s-1", seq: 1, ts: "T", event: { kind: "assistant_text", data: { text: "hi" } } },
    ]);
    expect(mgr.listSessions()).toEqual(["s-1"]);
  });

  it("emits an error event when no adapter resolves", async () => {
    const registry = new AdapterRegistry();
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["err-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();

    expect(out).toEqual([
      { type: "session.event", sessionId: "err-1", seq: 0, ts: "T", event: { kind: "error", data: { message: "no adapter for vendor codex (id codex-app-server)" } } },
    ]);
    expect(mgr.listSessions()).toEqual([]);
  });

  it("stops delivering after unsubscribe", async () => {
    const fake = new FakeAdapter({ scripted: [] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    const unsubscribe = mgr.onEvent((e) => out.push(e));
    unsubscribe();
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    expect(out).toEqual([]);
  });
});
