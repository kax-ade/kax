import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, RegistryEvent } from "@cadre/protocol";
import { createRelayRegistry, type RelayRegistryOptions } from "./registry.js";

const identity = { userId: "u-1", publicKey: "pk", secretKey: "A".repeat(88) };
const machineRow = {
  machineId: "m-1",
  name: "dev-box",
  online: true,
  lastSeenAt: "2026-01-01T00:00:00.000Z",
};

type Recorded = { url: string; init?: RequestInit };

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.[name];
}

function bodyOf(init: RequestInit | undefined): unknown {
  return init?.body === undefined ? undefined : JSON.parse(String(init.body));
}

/** Fake relay + socket wiring; `overrides` tweak individual responses per test. */
function harness(overrides: {
  challenge?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
  verify?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
  machines?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
} = {}) {
  const requests: Recorded[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (url.endsWith("/auth/challenge")) {
      return overrides.challenge?.() ?? { ok: true, status: 200, json: async () => ({ challengeId: "c", nonce: "AAAA" }) };
    }
    if (url.endsWith("/auth/verify")) {
      return (
        overrides.verify?.() ??
        { ok: true, status: 200, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) }
      );
    }
    if (url.endsWith("/machines")) {
      return overrides.machines?.() ?? { ok: true, status: 200, json: async () => [machineRow] };
    }
    throw new Error(`unexpected ${url}`);
  });
  const socket = Object.assign(new EventEmitter(), { disconnect: vi.fn() });
  const socketFactory = vi.fn((_url: string, _getToken: () => Promise<string>) => socket as never);
  const signImpl = vi.fn((nonceB64: string) => `sig(${nonceB64})`);
  const machineBatches: MachineInfo[][] = [];
  const registryEvents: RegistryEvent[] = [];
  const registry = createRelayRegistry({
    relayUrl: "http://relay.test",
    identity,
    onMachines: (machines) => machineBatches.push(machines),
    onRegistryEvent: (event) => registryEvents.push(event),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    socketFactory: socketFactory as unknown as RelayRegistryOptions["socketFactory"],
    signImpl,
  });
  const requestTo = (suffix: string) => requests.find((entry) => entry.url.endsWith(suffix));
  return { registry, requests, requestTo, socket, socketFactory, signImpl, machineBatches, registryEvents };
}

describe("relay registry client", () => {
  it("posts its public key, signs the returned nonce, and bears the issued token", async () => {
    const h = harness();

    await h.registry.start();

    const challenge = h.requestTo("/auth/challenge");
    expect(challenge?.url).toBe("http://relay.test/auth/challenge");
    expect(challenge?.init?.method).toBe("POST");
    expect(bodyOf(challenge?.init)).toEqual({ publicKey: identity.publicKey });

    // The signature must cover the nonce the relay just issued, made with our secret key.
    expect(h.signImpl).toHaveBeenCalledWith("AAAA", identity.secretKey);
    const verify = h.requestTo("/auth/verify");
    expect(verify?.url).toBe("http://relay.test/auth/verify");
    expect(verify?.init?.method).toBe("POST");
    expect(bodyOf(verify?.init)).toEqual({ challengeId: "c", signature: "sig(AAAA)" });

    const machines = h.requestTo("/machines");
    expect(machines?.url).toBe("http://relay.test/machines");
    expect(headerOf(machines?.init, "authorization")).toBe("Bearer tok");

    // The socket is handed the relay origin and a *minting function*, not a token: on the raw
    // protocol the credential rides the `hello` envelope, and a connection that outlives its first
    // token has to be able to mint another. The security property asserted here is unchanged —
    // what reaches the socket is the token this exchange issued.
    expect(h.socketFactory).toHaveBeenCalledWith("http://relay.test", expect.any(Function));
    const getToken = h.socketFactory.mock.calls[0]![1] as unknown as () => Promise<string>;
    await expect(getToken()).resolves.toBe("tok");
  });

  it("re-mints a token per attempt after spending the one the machine list used", async () => {
    const h = harness();
    await h.registry.start();
    const getToken = h.socketFactory.mock.calls[0]![1] as unknown as () => Promise<string>;

    const challengesBefore = h.requests.filter((entry) => entry.url.endsWith("/auth/challenge")).length;
    await getToken(); // the first call spends the already-minted token: no new exchange
    expect(h.requests.filter((entry) => entry.url.endsWith("/auth/challenge"))).toHaveLength(challengesBefore);

    // Every attempt after that authenticates again, which is what lets a reconnect outlive the
    // lifetime of the token the app started with.
    await expect(getToken()).resolves.toBe("tok");
    expect(h.requests.filter((entry) => entry.url.endsWith("/auth/challenge")).length).toBe(challengesBefore + 1);
  });

  it("delivers the parsed machine list to onMachines", async () => {
    const h = harness();

    await h.registry.start();

    expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
  });

  it("drops machine rows that fail schema validation", async () => {
    const h = harness({
      machines: () => ({ ok: true, status: 200, json: async () => [machineRow, { machineId: "m-2" }] }),
    });

    await h.registry.start();

    expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
  });

  it("forwards valid registry events and ignores malformed ones", async () => {
    const h = harness();
    await h.registry.start();

    h.socket.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });
    h.socket.emit("registry", { type: "not.a.registry.event" });

    expect(h.registryEvents).toEqual([{ type: "registry.machine.offline", machineId: "m-1" }]);
  });

  it("disconnects the socket on stop", async () => {
    const h = harness();
    await h.registry.start();

    h.registry.stop();

    expect(h.socket.disconnect).toHaveBeenCalled();
  });

  it("reports a failed challenge with its status and opens no socket", async () => {
    const h = harness({ challenge: () => ({ ok: false, status: 503, json: async () => ({}) }) });

    await expect(h.registry.start()).rejects.toThrow(/relay challenge failed: 503/);
    expect(h.socketFactory).not.toHaveBeenCalled();
    expect(h.requestTo("/machines")).toBeUndefined();
  });

  it("reports a rejected signature with its status and opens no socket", async () => {
    const h = harness({ verify: () => ({ ok: false, status: 401, json: async () => ({}) }) });

    await expect(h.registry.start()).rejects.toThrow(/relay auth failed: 401/);
    expect(h.socketFactory).not.toHaveBeenCalled();
    expect(h.requestTo("/machines")).toBeUndefined();
  });
});
