import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { decodeDaemonEvent } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("SessionManager protocol round-trip", () => {
  it("all emitted DaemonEventMsgs pass decodeDaemonEvent with the real clock", async () => {
    const fake = new FakeAdapter({
      scripted: [{ kind: "assistant_text", data: { text: "hello" } }],
    });
    const registry = new AdapterRegistry();
    registry.register(fake);

    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({
      registry,
      newId: () => "proto-test-session",
      // now is intentionally left as the default (real clock) to exercise ISO datetime validation
    });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({
      type: "session.spawn",
      machineId: "m",
      vendor: "claude",
      cwd: "/x",
      args: { adapterId: "fake" },
    });
    await flush();

    expect(out.length).toBeGreaterThan(0);
    for (const event of out) {
      const result = decodeDaemonEvent(event);
      expect(result.success, `decodeDaemonEvent failed for ${JSON.stringify(event)}`).toBe(true);
    }
  });
});
