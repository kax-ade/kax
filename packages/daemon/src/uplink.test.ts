import { EventEmitter } from "node:events";
import nacl from "tweetnacl";
import { describe, expect, it, vi } from "vitest";
import { RelayUplink, summaryToRegistrySession } from "./uplink.js";
import type { SessionSummary } from "@cadre/protocol";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const SUMMARY: SessionSummary = {
  sessionId: "s-1", machineId: "m-local", vendor: "claude", cwd: "C:/work",
  status: "running", startedAt: "2026-06-10T12:00:00.000+00:00", lastSeq: 4, class: "app-managed",
};

function fakeRelay(machineId: string, kp: nacl.SignKeyPair) {
  const nonce = nacl.randomBytes(32);
  const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, json: async () => ({ challengeId: "c-1", nonce: b64(nonce) }) };
    }
    if (url.endsWith("/auth/verify")) {
      const { signature } = JSON.parse(init!.body!) as { signature: string };
      const valid = nacl.sign.detached.verify(nonce, new Uint8Array(Buffer.from(signature, "base64")), kp.publicKey);
      return valid
        ? { ok: true, json: async () => ({ token: "jwt-token", principal: { kind: "machine", id: machineId } }) }
        : { ok: false, status: 401, json: async () => ({ error: "unauthorized" }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const socket = new EventEmitter() as EventEmitter & {
    sent: unknown[]; connected: boolean; connect: () => unknown; disconnect: () => void;
  };
  socket.sent = [];
  socket.connected = false;
  socket.connect = () => { socket.connected = true; queueMicrotask(() => socket.emit("connect")); return socket; };
  socket.disconnect = () => { socket.connected = false; };
  const realEmit = socket.emit.bind(socket);
  socket.emit = ((event: string, payload?: unknown) => {
    if (event === "uplink") { socket.sent.push(payload); return true; }
    return realEmit(event, payload);
  }) as typeof socket.emit;
  return { fetchImpl, socket };
}

describe("summaryToRegistrySession", () => {
  it("maps SessionSummary to RegistrySession with opaque meta", () => {
    const reg = summaryToRegistrySession(SUMMARY, "m-relay-id");
    expect(reg.sessionId).toBe("s-1");
    expect(reg.machineId).toBe("m-relay-id"); // relay-assigned id, not the local one
    expect(reg.status).toBe("running");
    expect(reg.class).toBe("app-managed");
    expect(typeof reg.updatedAt).toBe("string"); // ISO per protocol Timestamp
    const meta = JSON.parse(Buffer.from(reg.encryptedMeta, "base64").toString());
    expect(meta).toEqual({ vendor: "claude", cwd: "C:/work" }); // placeholder blob; real E2E in 0b
  });
});

describe("RelayUplink", () => {
  it("authenticates and sends a hello snapshot on connect", async () => {
    const kp = nacl.sign.keyPair();
    const { fetchImpl, socket } = fakeRelay("m-relay-id", kp);
    const lifecycle = new EventEmitter();
    const uplink = new RelayUplink({
      relayUrl: "http://relay.test",
      machineId: "m-relay-id",
      secretKey: b64(kp.secretKey),
      publicKey: b64(kp.publicKey),
      listSessions: () => [SUMMARY],
      onLifecycle: (cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      socketFactory: () => socket as never,
    });
    await uplink.start();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(socket.sent).toHaveLength(1);
    const hello = socket.sent[0] as { type: string; sessions: { sessionId: string }[] };
    expect(hello.type).toBe("uplink.hello");
    expect(hello.sessions[0]!.sessionId).toBe("s-1");
  });

  it("forwards lifecycle deltas as upserts", async () => {
    const kp = nacl.sign.keyPair();
    const { fetchImpl, socket } = fakeRelay("m-relay-id", kp);
    const lifecycle = new EventEmitter();
    const uplink = new RelayUplink({
      relayUrl: "http://relay.test", machineId: "m-relay-id",
      secretKey: b64(kp.secretKey), publicKey: b64(kp.publicKey),
      listSessions: () => [],
      onLifecycle: (cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      socketFactory: () => socket as never,
    });
    await uplink.start();
    lifecycle.emit("event", { summary: SUMMARY });
    expect(socket.sent).toHaveLength(2); // hello + upsert
    const upsert = socket.sent[1] as { type: string; session: { sessionId: string; status: string } };
    expect(upsert.type).toBe("uplink.session.upsert");
    expect(upsert.session.status).toBe("running");
  });
});
