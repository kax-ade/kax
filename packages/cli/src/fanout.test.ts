import { describe, expect, it } from "vitest";
import { fetchMachines, resolveSessionMachine } from "./fanout.js";

const timestamp = "2026-06-14T00:00:00.000Z";

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe("fanout helpers", () => {
  it("fetches machines with bearer auth and defaults missing capabilities", async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers instanceof Headers ? init.headers.get("authorization") ?? undefined : (init?.headers as Record<string, string> | undefined)?.authorization });
      return response(200, [
        { machineId: "m-1", name: "alpha", online: true, lastSeenAt: timestamp },
        { machineId: "m-2", name: "beta", online: false, lastSeenAt: timestamp, capabilities: ["codex"] },
      ]);
    };

    await expect(fetchMachines("http://relay.test/", "tok", fetchImpl)).resolves.toEqual([
      { machineId: "m-1", name: "alpha", online: true, lastSeenAt: timestamp, capabilities: [] },
      { machineId: "m-2", name: "beta", online: false, lastSeenAt: timestamp, capabilities: ["codex"] },
    ]);
    expect(calls).toEqual([{ url: "http://relay.test/machines", auth: "Bearer tok" }]);
  });

  it("resolves a session owner by checking online machines before offline machines", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/machines")) {
        return response(200, [
          { machineId: "m-off", name: "offline", online: false, lastSeenAt: timestamp, capabilities: [] },
          { machineId: "m-on", name: "online", online: true, lastSeenAt: timestamp, capabilities: ["claude"] },
        ]);
      }
      if (String(url).endsWith("/machines/m-on/sessions")) {
        return response(200, [
          { sessionId: "s-target", machineId: "m-on", state: "alive" as const, status: "running", encryptedMeta: "opaque", updatedAt: timestamp },
        ]);
      }
      return response(200, []);
    };

    await expect(resolveSessionMachine("http://relay.test", "tok", "s-target", fetchImpl)).resolves.toBe("m-on");
    expect(calls).toEqual([
      "http://relay.test/machines",
      "http://relay.test/machines/m-on/sessions",
    ]);
  });

  it("returns null when no accessible machine owns the session", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/machines")) {
        return response(200, [
          { machineId: "m-a", name: "alpha", online: true, lastSeenAt: timestamp, capabilities: [] },
          { machineId: "m-b", name: "beta", online: false, lastSeenAt: timestamp, capabilities: [] },
        ]);
      }
      return response(200, []);
    };

    await expect(resolveSessionMachine("http://relay.test", "tok", "missing", fetchImpl)).resolves.toBeNull();
    expect(calls).toEqual([
      "http://relay.test/machines",
      "http://relay.test/machines/m-a/sessions",
      "http://relay.test/machines/m-b/sessions",
    ]);
  });

  it("throws on relay errors", async () => {
    const fetchImpl: typeof fetch = async () => response(500, { error: "nope" });
    await expect(fetchMachines("http://relay.test", "tok", fetchImpl)).rejects.toThrow("relay machines failed: 500");
  });
});
