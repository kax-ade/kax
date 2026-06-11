import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createRelayRegistry } from "./registry.js";

describe("relay registry client", () => {
  it("authenticates, lists machines, and forwards live registry events", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: "AAAA" }) };
      if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
      if (url.endsWith("/machines")) return {
        ok: true,
        json: async () => [{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString() }],
      };
      throw new Error(`unexpected ${url}`);
    });
    const socket = Object.assign(new EventEmitter(), { disconnect: vi.fn() });
    const events: Array<[string, unknown]> = [];
    const registry = createRelayRegistry({
      relayUrl: "http://relay.test",
      identity: { userId: "u-1", publicKey: "pk", secretKey: "A".repeat(88) },
      onMachines: (machines) => events.push(["machines", machines]),
      onRegistryEvent: (event) => events.push(["event", event]),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ioFactory: () => socket as never,
      signImpl: () => "sig",
    });
    await registry.start();
    expect(events[0]![0]).toBe("machines");
    socket.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });
    expect(events.some(([kind, payload]) => kind === "event" && (payload as { type: string }).type === "registry.machine.offline")).toBe(true);
    registry.stop();
    expect(socket.disconnect).toHaveBeenCalled();
  });
});
