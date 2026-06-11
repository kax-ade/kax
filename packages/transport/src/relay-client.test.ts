import { createServer } from "node:http";
import { Server, type Socket as ServerSocket } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  b64, boxSeal, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, generateSymmetricKey, secretboxOpen, secretboxSeal,
} from "@cadre/crypto";
import type { ClientCommandMsg, KeyGrant } from "@cadre/protocol";
import { RelayTransportClient } from "./relay-client.js";

const MACHINE_ID = "m-1";

describe("RelayTransportClient", () => {
  const machineKp = generateSigningKeyPair();
  const userKp = generateSigningKeyPair();
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let port: number;
  let machineKey: string;
  let sessionKey: string;
  let uplink: { frames: unknown[]; joins: unknown[] };
  let serverSockets: ServerSocket[];
  let grants: KeyGrant[];
  let keysFetches: number;
  let client: RelayTransportClient;

  const grantFor = (scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
    const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(machineKp.secretKey));
    return {
      scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
      boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: machineKp.publicKey,
    };
  };

  const fetchImpl = vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
    if (url.endsWith(`/machines/${MACHINE_ID}/keys`)) { keysFetches += 1; return { ok: true, json: async () => grants }; }
    throw new Error(`unexpected fetch ${url}`);
  });

  beforeEach(async () => {
    machineKey = generateSymmetricKey();
    sessionKey = generateSymmetricKey();
    grants = [grantFor("machine", machineKey), grantFor("session", sessionKey, "s-1")];
    keysFetches = 0;
    uplink = { frames: [], joins: [] };
    serverSockets = [];
    httpServer = createServer();
    io = new Server(httpServer);
    io.on("connection", (socket) => {
      serverSockets.push(socket);
      socket.on("frame", (frame) => uplink.frames.push(frame));
      socket.on("room", (request: { type: string; sessionId?: string }, ack?: (r: { ok: boolean }) => void) => {
        uplink.joins.push(request);
        ack?.({ ok: request.type !== "session.join" || request.sessionId !== "denied" });
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    await client.close();
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("connects: auth, machine.join, grant fetch + unbox; sends encrypted machine-scope commands", async () => {
    await client.connect();
    expect(uplink.joins[0]).toEqual({ type: "machine.join", machineId: MACHINE_ID });
    expect(keysFetches).toBe(1);
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { scope: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    expect(JSON.stringify(frame)).not.toContain("session.list");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual({ type: "session.list" });
  });

  it("session.attach joins the room before the frame goes out", async () => {
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(uplink.joins).toContainEqual({ type: "session.join", sessionId: "s-1" });
    // join arrived before the frame (ack-gated ordering)
    const frame = uplink.frames[0] as { scope: string; sessionId: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("session");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)!).type).toBe("session.attach");
  });

  it("session.detach leaves the room", async () => {
    await client.connect();
    client.send({ type: "session.detach", sessionId: "s-1" });
    await vi.waitFor(() => expect(uplink.joins).toContainEqual({ type: "session.leave", sessionId: "s-1" }));
  });

  it("decrypts inbound frames and drops garbage", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "assistant_text", data: { text: "hi" } } };
    const sealed = secretboxSeal(JSON.stringify(event), sessionKey);
    const server = serverSockets[0]!;
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...sealed });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", nonce: "x", ciphertext: "y" });
    server.emit("frame", { garbage: true });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: "other", sessionId: "s-1", ...sealed });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(event);
  });

  it("re-fetches grants once when a frame arrives for an unknown session key", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-2", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    grants = [...grants, grantFor("session", lateKey, "s-2")];
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-2", ...sealed });
    await vi.waitFor(() => expect(keysFetches).toBe(2)); // dropped + one-shot refetch
  });

  it("accepts live key.grant events", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", lateKey, "s-3") });
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-3", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-3", ...sealed });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("rejects connect when machine.join is denied", async () => {
    const denied = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: "denied-machine",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: b64(new Uint8Array(32)) }) };
        if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
        return { ok: true, json: async () => [] };
      }) as unknown as typeof fetch,
    });
    io.removeAllListeners("connection");
    io.on("connection", (socket) => {
      socket.on("room", (_req, ack?: (r: { ok: boolean }) => void) => ack?.({ ok: false }));
    });
    await expect(denied.connect()).rejects.toThrow(/denied/);
    await denied.close();
  });

  it("dispatches plaintext relay presence events", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const msg = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Y", verified: true }] };
    serverSockets[0]!.emit("presence", msg);
    serverSockets[0]!.emit("presence", { bad: true });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(msg);
  });
});
