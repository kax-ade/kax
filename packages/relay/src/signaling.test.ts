import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay signaling (4a)", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let shareEvents: EventEmitter;
  let port: number;
  let machineId: string;
  let ownerId: string;
  let shareeId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const joinRoom = (sock: Socket, request: unknown): Promise<{ ok: boolean }> =>
    new Promise((resolve) => sock.emit("room", request, resolve));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    shareEvents = new EventEmitter();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    shareeId = (await store.createUser("pk-sharee", "Bob")).id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), advertisements: new Map(), presence: new InMemoryPresenceTracker(), shareEvents });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("forwards client signals to the machine uplink, stamping senderUserId", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const got: { senderUserId?: string; targetUserId?: string; peerId: string }[] = [];
    machine.on("signal", (s) => got.push(s));

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    owner.emit("signal", {
      type: "relay.signal", machineId, peerId: "p-1",
      senderUserId: "spoofed", targetUserId: "leak",
      body: { kind: "offer", sdp: "v=0" },
    });
    await settle();
    expect(got).toHaveLength(1);
    expect(got[0]!.senderUserId).toBe(ownerId); // relay-verified
    expect(got[0]!.targetUserId).toBeUndefined(); // stripped
    expect(got[0]!.peerId).toBe("p-1");
  });

  it("drops client signals from a sender not in the machine room", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const got: unknown[] = [];
    machine.on("signal", (s) => got.push(s));
    const stranger = connect(await auth.issueToken({ kind: "user", id: (await store.createUser("pk-z", "Z")).id }));
    await once(stranger, "connect");
    stranger.emit("signal", { type: "relay.signal", machineId, peerId: "p-x", body: { kind: "offer", sdp: "v=0" } });
    await settle();
    expect(got).toHaveLength(0);
  });

  it("routes machine answers to the targeted user only", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    await store.upsertShare(machineId, shareeId, "collaborator");
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "machine.join", machineId });

    const ownerSig: unknown[] = [];
    const shareeSig: unknown[] = [];
    owner.on("signal", (s) => ownerSig.push(s));
    sharee.on("signal", (s) => shareeSig.push(s));
    machine.emit("signal", {
      type: "relay.signal", machineId, peerId: "p-1", targetUserId: shareeId,
      body: { kind: "answer", sdp: "v=0" },
    });
    await settle();
    expect(shareeSig).toHaveLength(1);
    expect(ownerSig).toHaveLength(0);
  });

  it("drops machine signals for another machine id", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    const ownerSig: unknown[] = [];
    owner.on("signal", (s) => ownerSig.push(s));
    machine.emit("signal", { type: "relay.signal", machineId: "other", peerId: "p", targetUserId: ownerId, body: { kind: "answer", sdp: "v=0" } });
    await settle();
    expect(ownerSig).toHaveLength(0);
  });
});
