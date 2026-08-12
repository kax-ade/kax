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

describe("relay sharing (3R)", () => {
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

  it("lets sharees join rooms; strangers stay denied", async () => {
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    expect((await joinRoom(sharee, { type: "session.join", sessionId: "s-1" })).ok).toBe(false); // not shared yet

    await store.upsertShare(machineId, shareeId, "collaborator");
    expect((await joinRoom(sharee, { type: "session.join", sessionId: "s-1" })).ok).toBe(true);
    expect((await joinRoom(sharee, { type: "machine.join", machineId })).ok).toBe(true);

    const stranger = connect(await auth.issueToken({ kind: "user", id: (await store.createUser("pk-x", "Eve")).id }));
    await once(stranger, "connect");
    expect((await joinRoom(stranger, { type: "session.join", sessionId: "s-1" })).ok).toBe(false);
  });

  it("stamps senderUserId on client frames, overwriting spoofed values", async () => {
    await store.upsertShare(machineId, shareeId, "collaborator");
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const received: { senderUserId?: string; targetUserId?: string }[] = [];
    machine.on("frame", (frame: { senderUserId?: string; targetUserId?: string }) => received.push(frame));

    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "session.join", sessionId: "s-1" });
    sharee.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n", ciphertext: "c", senderUserId: "spoofed-owner", targetUserId: "smuggled",
    });
    await settle();
    expect(received).toHaveLength(1);
    expect(received[0]!.senderUserId).toBe(shareeId); // relay-verified, not the spoof
    expect(received[0]!.targetUserId).toBeUndefined(); // daemon-only field never arrives client-set
  });

  it("routes targetUserId frames to that user only", async () => {
    await store.upsertShare(machineId, shareeId, "collaborator");
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "session.join", sessionId: "s-1" });

    const ownerFrames: unknown[] = [];
    const shareeFrames: unknown[] = [];
    owner.on("frame", (frame) => ownerFrames.push(frame));
    sharee.on("frame", (frame) => shareeFrames.push(frame));

    machine.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n", ciphertext: "reply", targetUserId: shareeId,
    });
    machine.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n2", ciphertext: "broadcast",
    });
    await settle();
    expect(shareeFrames).toHaveLength(2); // targeted + broadcast
    expect(ownerFrames).toHaveLength(1); // broadcast only
  });

  it("pushes share events to the machine uplink", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const seen = once<{ userId: string; role: string }>(machine, "share");
    shareEvents.emit("share", {
      machineId, userId: shareeId, role: "observer", publicKey: "pk-sharee", displayName: "Bob",
    });
    expect(await seen).toMatchObject({ userId: shareeId, role: "observer" });
  });
});
