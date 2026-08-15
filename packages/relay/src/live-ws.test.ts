/**
 * The raw-WebSocket ingress's own mechanics: handshake, close codes, framing rules, the size
 * ceiling. What it *decides* is `live-core.ts`'s and is tested against socket.io in
 * `live-parity.test.ts` — the two files divide along the same seam the code does.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_RELAY_FRAME_BYTES, MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import {
  attachRawWebSocketIngress, MAX_PENDING_HANDSHAKE_BYTES, MAX_PENDING_HANDSHAKE_MESSAGES,
  type RawWebSocketIngress,
} from "./live-ws.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";
import { RawWsClient } from "./raw-ws-client.js";
import { RELAY_WS_CLOSE, RELAY_WS_PATH } from "./ws-envelope.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

const settle = (ms = 100): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the raw WebSocket ingress", () => {
  let httpServer: HttpServer;
  let io: Server;
  let ingress: RawWebSocketIngress;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let url: string;
  let ownerId: string;
  let machineId: string;
  const clients: RawWsClient[] = [];

  const open = async (): Promise<RawWsClient> => {
    const client = await RawWsClient.open(url);
    clients.push(client);
    return client;
  };

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    const runtime = attachLive(io, {
      store, auth, online: new Set(), advertisements: new Map(), presence: new InMemoryPresenceTracker(),
    });
    ingress = attachRawWebSocketIngress(runtime, { server: httpServer, handshakeTimeoutMs: 300 });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    url = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}${RELAY_WS_PATH}`;
  });

  afterEach(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    await ingress.close();
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  describe("handshake", () => {
    it("accepts a valid token in the first message and answers ready with the principal", async () => {
      const client = await open();
      expect(await client.hello(await auth.issueToken({ kind: "user", id: ownerId }))).toEqual({
        kind: "user", id: ownerId,
      });
    });

    it("echoes the hello's correlation id, and omits it when there was none", async () => {
      const withId = await open();
      withId.send({ type: "hello", id: "abc", data: { token: await auth.issueToken({ kind: "user", id: ownerId }) } });
      expect((await withId.next("ready")).id).toBe("abc");

      const without = await open();
      without.send({ type: "hello", data: { token: await auth.issueToken({ kind: "user", id: ownerId }) } });
      expect((await without.next("ready")).id).toBeUndefined();
    });

    it("closes 4401 on a bad token, saying nothing else", async () => {
      const client = await open();
      client.send({ type: "hello", data: { token: "garbage" } });
      expect(await client.closed).toEqual({ code: RELAY_WS_CLOSE.UNAUTHORIZED, reason: "unauthorized" });
      expect(client.received).toEqual([]);
    });

    it.each([
      ["an absent token", { type: "hello", data: {} }],
      ["a non-string token", { type: "hello", data: { token: 7 } }],
      ["an empty token", { type: "hello", data: { token: "" } }],
    ])("closes 4401 on %s", async (_name, message) => {
      const client = await open();
      client.send(message as { type: string; data: unknown });
      expect((await client.closed).code).toBe(RELAY_WS_CLOSE.UNAUTHORIZED);
    });

    it.each([
      ["a message that is not a hello", '{"type":"room","data":{}}'],
      ["a message that is not JSON", "{"],
      ["a JSON array", '["hello",{}]'],
    ])("closes 4400 when the first message is %s", async (_name, raw) => {
      const client = await open();
      client.sendRaw(raw);
      expect((await client.closed).code).toBe(RELAY_WS_CLOSE.PROTOCOL);
    });

    it("closes 4408 when no hello arrives in time", async () => {
      const client = await open();
      expect((await client.closed).code).toBe(RELAY_WS_CLOSE.HANDSHAKE_TIMEOUT);
    });

    it("processes messages pipelined behind the hello, in order", async () => {
      const client = await open();
      // Both written in one tick, before `ready` can possibly have been received.
      client.send({ type: "hello", id: "h", data: { token: await auth.issueToken({ kind: "user", id: ownerId }) } });
      client.send({ type: "room", id: "r1", data: { type: "machine.join", machineId } });
      client.send({ type: "room", id: "r2", data: { type: "session.join", sessionId: "s-1" } });
      await client.next("ready", "h");
      expect((await client.next<{ ok: boolean }>("ack", "r1")).data).toEqual({ ok: true });
      expect((await client.next<{ ok: boolean }>("ack", "r2")).data).toEqual({ ok: true });
    });

    it("ignores a second hello rather than changing identity", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      const stranger = (await store.createUser("pk-stranger", "Stranger")).id;
      client.send({ type: "hello", id: "h2", data: { token: await auth.issueToken({ kind: "user", id: stranger }) } });
      await settle();
      expect(client.received.filter((m) => m.type === "ready")).toEqual([]);
      // Still the original principal's authorization: the owner may join, and only because it is
      // still the owner talking.
      expect(await client.room({ type: "machine.join", machineId }, "r")).toEqual({ ok: true });
    });
  });

  describe("framing", () => {
    it("closes 4400 on a binary message", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      client.sendRaw(new Uint8Array([1, 2, 3]));
      expect((await client.closed).code).toBe(RELAY_WS_CLOSE.PROTOCOL);
    });

    it.each([
      ["a malformed envelope", "{"],
      ["an unknown type", '{"type":"who.knows","data":{}}'],
      ["a well-framed message with a nonsense payload", '{"type":"frame","data":{"not":"a frame"}}'],
      ["a room request with an unparseable body", '{"type":"room","id":"x","data":{"type":"bogus"}}'],
    ])("stays open on %s", async (_name, raw) => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      client.sendRaw(raw);
      await settle();
      expect(await client.room({ type: "machine.join", machineId }, "still-here")).toEqual({ ok: true });
    });

    it("answers a room request only when it carried a correlation id", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      client.send({ type: "room", data: { type: "machine.join", machineId } });
      await settle();
      expect(client.received.filter((m) => m.type === "ack")).toEqual([]);
      // ...and the join still happened: the id governs the reply, not the work.
      expect(await client.room({ type: "session.join", sessionId: "s-1" }, "r")).toEqual({ ok: true });
    });

    /**
     * socket.io registers no `room` listener on an uplink socket, so there the ack never fires. A
     * correlation id cannot be left dangling the same way without leaking client state, so this
     * ingress answers the denial socket.io only ever implied. Recorded here because it is the one
     * place the two wires deliberately differ.
     */
    it("denies a room request from a machine principal instead of leaving it unanswered", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "machine", id: machineId }));
      expect(await client.room({ type: "machine.join", machineId }, "r")).toEqual({ ok: false });
    });
  });

  describe("the size ceiling", () => {
    it("closes 1009 on a message past the ceiling and keeps other connections", async () => {
      const survivor = await open();
      await survivor.hello(await auth.issueToken({ kind: "user", id: ownerId }));

      const fat = await open();
      await fat.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      fat.sendRaw("x".repeat(MAX_RELAY_SOCKET_MESSAGE_BYTES + 1));
      expect((await fat.closed).code).toBe(1009);

      expect(await survivor.room({ type: "machine.join", machineId }, "r")).toEqual({ ok: true });
    });

    it("carries a frame at the sender's full budget", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      await client.room({ type: "session.join", sessionId: "s-1" }, "r");
      const base = {
        type: "relay.frame" as const, scope: "session" as const, machineId, sessionId: "s-1", nonce: "n",
      };
      const padding = MAX_RELAY_FRAME_BYTES - JSON.stringify({ ...base, ciphertext: "" }).length;
      client.send({ type: "frame", data: { ...base, ciphertext: "x".repeat(padding) } });
      await settle();
      // Still open, i.e. the envelope did not push a legal frame past the ceiling.
      expect(await client.room({ type: "machine.join", machineId }, "r2")).toEqual({ ok: true });
    });
  });

  describe("routing", () => {
    it("only takes upgrades on its own path", async () => {
      const port = (httpServer.address() as { port: number }).port;
      const wrong = new WebSocket(`ws://127.0.0.1:${port}/not-the-relay`);
      const outcome = await new Promise<string>((resolve) => {
        wrong.once("open", () => resolve("opened"));
        wrong.once("error", () => resolve("refused"));
        wrong.once("close", () => resolve("closed"));
      });
      expect(outcome).not.toBe("opened");
      wrong.close();
    });

    it("leaves socket.io's own path alone", async () => {
      // The two ingresses share an HTTP server; socket.io must still complete its handshake.
      const port = (httpServer.address() as { port: number }).port;
      const eio = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
      const opened = await new Promise<boolean>((resolve) => {
        eio.once("open", () => resolve(true));
        eio.once("error", () => resolve(false));
        eio.once("close", () => resolve(false));
      });
      expect(opened).toBe(true);
      eio.close();
    });

    it("keeps one ingress per runtime rather than one per connection", async () => {
      const a = await open();
      const b = await open();
      await a.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      await b.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      expect(ingress.size).toBe(2);
    });

    it("reports and releases its connections", async () => {
      const client = await open();
      await client.hello(await auth.issueToken({ kind: "user", id: ownerId }));
      expect(ingress.size).toBe(1);
      client.close();
      await client.closed;
      await settle();
      expect(ingress.size).toBe(0);
    });
  });
});

/**
 * The window between `hello` and `ready`.
 *
 * A real handshake takes a token verification and two store reads, so a client that pipelines can
 * always land messages inside it — but *how many* land there depends on TCP framing, which is not
 * something a test should race. So the handshake is stalled deliberately, and the queue's two
 * properties are asserted against a known window rather than a lucky one.
 */
describe("the raw ingress while a handshake is in flight", () => {
  let httpServer: HttpServer;
  let io: Server;
  let ingress: RawWebSocketIngress;
  let url: string;
  let release: () => void;
  let fixture: { auth: RelayAuth; ownerId: string; machineId: string };
  const clients: RawWsClient[] = [];

  beforeEach(async () => {
    const store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const ownerId = admin!.id;
    const machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    fixture = { auth, ownerId, machineId };
    httpServer = createServer();
    io = new Server(httpServer);
    const runtime = attachLive(io, {
      store, auth, online: new Set(), advertisements: new Map(), presence: new InMemoryPresenceTracker(),
    });
    // The stall. `authenticate` is the whole handshake, so holding it open holds the window open.
    const real = runtime.core.authenticate;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    runtime.core.authenticate = async (token) => {
      await gate;
      return await real(token);
    };
    ingress = attachRawWebSocketIngress(runtime, { server: httpServer, handshakeTimeoutMs: 5_000 });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    url = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}${RELAY_WS_PATH}`;
  });

  afterEach(async () => {
    release();
    for (const client of clients) client.close();
    clients.length = 0;
    await ingress.close();
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  const open = async (): Promise<RawWsClient> => {
    const client = await RawWsClient.open(url);
    clients.push(client);
    return client;
  };

  it("queues everything sent before ready and replays it in order", async () => {
    const client = await open();
    client.send({ type: "hello", id: "h", data: { token: await fixture.auth.issueToken({ kind: "user", id: fixture.ownerId }) } });
    await settle(50);
    client.send({ type: "room", id: "r1", data: { type: "machine.join", machineId: fixture.machineId } });
    await settle(50);
    client.send({ type: "room", id: "r2", data: { type: "machine.join", machineId: "nope" } });
    await settle(50);
    expect(client.received).toEqual([]); // nothing answered yet: the handshake has not finished

    release();
    await client.next("ready", "h");
    expect((await client.next<{ ok: boolean }>("ack", "r1")).data).toEqual({ ok: true });
    expect((await client.next<{ ok: boolean }>("ack", "r2")).data).toEqual({ ok: false });
  });

  /**
   * A byte budget alone is not a bound: an empty frame costs zero bytes and one array entry, so
   * without a count limit an unauthenticated peer could queue as many as the handshake timeout
   * allowed. Found by review, not by the byte test above, which is exactly why both exist.
   */
  it("closes 4400 when the queue's message budget is overrun by zero-byte frames", async () => {
    const client = await open();
    client.send({ type: "hello", data: { token: await fixture.auth.issueToken({ kind: "user", id: fixture.ownerId }) } });
    await settle(50);
    for (let i = 0; i <= MAX_PENDING_HANDSHAKE_MESSAGES; i += 1) client.sendRaw("");
    expect((await client.closed).code).toBe(RELAY_WS_CLOSE.PROTOCOL);
  });

  it("closes 4400 when the queue's byte budget is overrun", async () => {
    const client = await open();
    client.send({ type: "hello", data: { token: await fixture.auth.issueToken({ kind: "user", id: fixture.ownerId }) } });
    await settle(50);
    // One message that is legal on the wire — well under `maxPayload` — but over what an
    // unauthenticated connection is allowed to make the relay hold.
    client.send({ type: "frame", data: { padding: "x".repeat(MAX_PENDING_HANDSHAKE_BYTES + 1) } });
    expect((await client.closed).code).toBe(RELAY_WS_CLOSE.PROTOCOL);
  });
});
