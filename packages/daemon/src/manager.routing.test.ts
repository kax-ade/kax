import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { OUT_OF_BAND_SEQ } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

async function spawnOne(
  scripted: ConstructorParameters<typeof FakeAdapter>[0]["scripted"] = [],
  // Off by default so the sessions here end as they always did; on for the one test that answers a
  // permission request, which needs the agent to still exist when the decision arrives.
  keepOpen = false,
) {
  const fake = new FakeAdapter({ scripted, keepOpen });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  let id = 0;
  const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { fake, mgr, out };
}

describe("SessionManager routing", () => {
  it("routes session.input to the adapter session", async () => {
    // `keepOpen`, because delivering to a session is only meaningful while one is running. A
    // conversation whose agent has exited is `dead`, and writing to a dead one awakens it - a
    // different path, tested where it belongs.
    const { fake, mgr } = await spawnOne([], true);
    mgr.handle({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hello", clientMsgId: "c-1" });
    await flush();
    expect(fake.sent).toEqual(["hello"]);
  });

  it("routes permission.decision to the adapter session", async () => {
    // The agent has to have *asked*: a decision only reaches the adapter for an outstanding request.
    const { fake, mgr } = await spawnOne([{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }], true);
    mgr.handle({ type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" });
    await flush();
    expect(fake.decisions).toEqual([{ requestId: "r-1", decision: "allow", scope: "once" }]);
  });

  it("emits an error event for input to an unknown session", async () => {
    const { mgr, out } = await spawnOne();
    out.length = 0; // drop the spawned status
    mgr.handle({ type: "session.input", sessionId: "ghost", userId: "u-1", text: "hi", clientMsgId: "c-2" });
    await flush();
    expect(out).toEqual([
      // OUT_OF_BAND_SEQ, not 0: a refusal has no position in the session's numbered stream.
      // `requestId` echoes the refused command's `clientMsgId`, which is what lets a client hand the
      // typed message back instead of leaving the reader to retype it from memory.
      {
        type: "session.event",
        sessionId: "ghost",
        seq: OUT_OF_BAND_SEQ,
        ts: "T",
        event: { kind: "error", data: { message: "unknown session ghost" } },
        requestId: "c-2",
      },
    ]);
  });

  it("keeps independent seq counters across two sessions", async () => {
    const fakeA = new FakeAdapter({ scripted: [{ kind: "assistant_text", data: { text: "a" } }] });
    const registry = new AdapterRegistry();
    registry.register(fakeA);
    const bySession: Record<string, number[]> = {};
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.onEvent((e) => {
      if (e.type === "session.event") (bySession[e.sessionId] ??= []).push(e.seq);
    });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    expect(bySession["s-1"]).toEqual([0, 1]);
    expect(bySession["s-2"]).toEqual([0, 1]);
  });
});
