import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KeyGrant, RelayFrame, SessionForkEvent, SessionRotateKeyEvent } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { canRead } from "./effective-role.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay forwarding", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let shareEvents: EventEmitter;
  let port: number;
  let machineId: string;
  let ownerId: string;
  let strangerId: string;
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

  const sessionFrame = (sessionId: string): RelayFrame => ({
    type: "relay.frame", scope: "session", machineId, sessionId, nonce: "n", ciphertext: "ct",
  });

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    shareEvents = new EventEmitter();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    strangerId = (await store.createUser("pk-stranger", "Stranger")).id;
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

  it("authorizes room joins for the owner and denies others uniformly", async () => {
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    expect(await joinRoom(owner, { type: "machine.join", machineId })).toEqual({ ok: true });
    expect(await joinRoom(owner, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
    expect(await joinRoom(owner, { type: "session.join", sessionId: "nope" })).toEqual({ ok: false });
    expect(await joinRoom(owner, { type: "bogus" })).toEqual({ ok: false });

    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    expect(await joinRoom(stranger, { type: "machine.join", machineId })).toEqual({ ok: false });
    expect(await joinRoom(stranger, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: false });
  });

  it("allows a workspace viewer to join a machine in that workspace", async () => {
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: ownerId });
    await store.setMachineWorkspace(machineId, workspace.id);
    const viewerId = (await store.createUser("pk-viewer", "Viewer")).id;
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: viewerId, role: "viewer" });

    const viewer = connect(await auth.issueToken({ kind: "user", id: viewerId }));
    await once(viewer, "connect");

    expect(await joinRoom(viewer, { type: "machine.join", machineId })).toEqual({ ok: true });
    expect(await joinRoom(viewer, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
  });

  it("denies a workspace non-member and does not add them to the machine room", async () => {
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: ownerId });
    await store.setMachineWorkspace(machineId, workspace.id);
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const nonMember = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(nonMember, "connect");
    const frames: unknown[] = [];
    nonMember.on("frame", (frame) => frames.push(frame));

    expect(await joinRoom(nonMember, { type: "machine.join", machineId })).toEqual({ ok: false });

    machine.emit("frame", { type: "relay.frame", scope: "machine", machineId, nonce: "n", ciphertext: "ct" });
    await settle();
    expect(frames).toHaveLength(0);
  });

  it("allows a direct machine share without workspace membership", async () => {
    const shareeId = (await store.createUser("pk-sharee", "Sharee")).id;
    await store.upsertShare(machineId, shareeId, "collaborator");

    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");

    expect(await joinRoom(sharee, { type: "machine.join", machineId })).toEqual({ ok: true });
    expect(await joinRoom(sharee, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
  });

  it("permits viewer roles through the canRead gate", () => {
    expect(canRead("viewer")).toBe(true);
  });

  it("broadcasts machine frames to room members only", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    const strangerFrames: unknown[] = [];
    stranger.on("frame", (frame) => strangerFrames.push(frame));

    const seen = once<RelayFrame>(owner, "frame");
    machine.emit("frame", sessionFrame("s-1"));
    expect((await seen).ciphertext).toBe("ct");
    await settle();
    expect(strangerFrames).toHaveLength(0);
  });

  it("forwards client frames to the machine uplink only when the client is in the room", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const received: RelayFrame[] = [];
    machine.on("frame", (frame: RelayFrame) => received.push(frame));

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    owner.emit("frame", sessionFrame("s-1")); // not joined yet -> dropped
    await settle();
    expect(received).toHaveLength(0);

    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    owner.emit("frame", sessionFrame("s-1"));
    await settle();
    expect(received).toHaveLength(1);

    await joinRoom(owner, { type: "machine.join", machineId });
    owner.emit("frame", { type: "relay.frame", scope: "machine", machineId, nonce: "n", ciphertext: "mc" });
    await settle();
    expect(received).toHaveLength(2);

    owner.emit("frame", { not: "a frame" });
    await settle();
    expect(received).toHaveLength(2);
  });

  it("drops machine frames that claim another machineId", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    const frames: unknown[] = [];
    owner.on("frame", (frame) => frames.push(frame));
    machine.emit("frame", { type: "relay.frame", scope: "machine", machineId: "someone-else", nonce: "n", ciphertext: "ct" });
    await settle();
    expect(frames).toHaveLength(0);
  });

  it("ingests uplink key grants and emits them to the grantee's sockets", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    const strangerGrants: unknown[] = [];
    stranger.on("key.grant", (grant) => strangerGrants.push(grant));

    const grant: KeyGrant = {
      scope: "machine", machineId, granteeUserId: ownerId,
      boxedKey: "bk", nonce: "n", senderPublicKey: "pk-m",
    };
    const seen = once<{ type: string; grant: KeyGrant }>(owner, "key.grant");
    machine.emit("uplink", { type: "uplink.key.grant", grant });
    expect((await seen).grant.boxedKey).toBe("bk");
    expect(await store.listKeyGrants(machineId, ownerId)).toHaveLength(1);
    await settle();
    expect(strangerGrants).toHaveLength(0);
  });

  it("ignores cross-machine key grants", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.key.grant",
      grant: { scope: "machine", machineId: "someone-else", granteeUserId: ownerId, boxedKey: "bk", nonce: "n", senderPublicKey: "pk" },
    });
    await settle();
    expect(await store.listKeyGrants("someone-else", ownerId)).toHaveLength(0);
  });

  it("forwards session.fork events to the target machine uplink", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const event: SessionForkEvent = {
      type: "session.fork",
      archiveSessionId: "s-archive",
      newSessionId: "s-new",
      parentSessionId: "s-archive",
      vendor: "claude",
      cwd: "C:\\repo",
      workspaceId: "w-1",
    };

    const seen = once<SessionForkEvent>(machine, "session.fork");
    shareEvents.emit("session.fork", { machineId, event });

    expect(await seen).toEqual(event);
  });

  it("forwards session.rotate-key events to the target machine uplink", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const event: SessionRotateKeyEvent = {
      type: "session.rotate-key",
      sessionId: "s-1",
      archiveId: "a-1",
      newKeyId: 1,
    };

    const seen = once<SessionRotateKeyEvent>(machine, "session.rotate-key");
    shareEvents.emit("session.rotate-key", { machineId, event });

    expect(await seen).toEqual(event);
  });
});
