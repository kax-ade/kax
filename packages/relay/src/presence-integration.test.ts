import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PresenceViewer } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay presence", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let presence: InMemoryPresenceTracker;
  let port: number;
  let machineId: string;
  let ownerId: string;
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
    presence = new InMemoryPresenceTracker();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), advertisements: new Map(), presence });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("emits verified presence to the session room on join and leave", async () => {
    const a = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(a, "connect");
    await joinRoom(a, { type: "session.join", sessionId: "s-1" });

    const b = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(b, "connect");
    const seen = once<{ type: string; sessionId: string; viewers: PresenceViewer[] }>(a, "presence");
    await joinRoom(b, { type: "session.join", sessionId: "s-1" });
    const update = await seen;
    expect(update.sessionId).toBe("s-1");
    expect(update.viewers).toEqual([{ userId: ownerId, name: "Admin", verified: true }]); // deduped by userId

    const afterLeave = once<{ viewers: PresenceViewer[] }>(a, "presence");
    await joinRoom(b, { type: "session.leave", sessionId: "s-1" });
    expect((await afterLeave).viewers).toHaveLength(1); // a still viewing
  });

  it("clears a disconnecting socket's viewers and emits to the machine uplink too", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const uplinkPresence: { viewers: PresenceViewer[] }[] = [];
    machine.on("presence", (msg: { viewers: PresenceViewer[] }) => uplinkPresence.push(msg));

    const viewer = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(viewer, "connect");
    await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
    await settle();
    expect(uplinkPresence.at(-1)?.viewers).toHaveLength(1); // daemon learned about the remote viewer

    viewer.disconnect();
    await settle();
    expect(uplinkPresence.at(-1)?.viewers).toHaveLength(0);
    expect(await presence.listViewers("s-1")).toHaveLength(0);
  });

  /**
   * `addRelayViewer` counts and a departure decrements once per (socket, session), so a retried join
   * — which is what an attach retry loop produces — left a count no disconnect could ever undo.
   */
  it("counts a repeated session.join from one socket once", async () => {
    const viewer = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(viewer, "connect");
    await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
    await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
    await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
    await settle();
    expect(await presence.listViewers("s-1")).toHaveLength(1);

    viewer.disconnect();
    await settle();
    // The retries left nothing behind: without the idempotence guard the count stood at 3 and one
    // decrement left a ghost that only a Redis TTL could clear (and nothing at all in memory).
    expect(await presence.listViewers("s-1")).toHaveLength(0);
  });

  it("still counts two separate sockets for one user as two viewers", async () => {
    const a = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    const b = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(a, "connect");
    await once(b, "connect");
    await joinRoom(a, { type: "session.join", sessionId: "s-1" });
    await joinRoom(b, { type: "session.join", sessionId: "s-1" });
    await settle();
    a.disconnect();
    await settle();
    // Deduped by userId in the *rendered* list, but b is still watching, so the entry must survive.
    expect(await presence.listViewers("s-1")).toHaveLength(1);
    b.disconnect();
    await settle();
    expect(await presence.listViewers("s-1")).toHaveLength(0);
  });

  /**
   * The daemon keeps its own viewer registry and cannot see a relay socket close, so this signal is
   * the only thing that retires a relay viewer there — and a viewer left behind keeps the daemon
   * believing somebody is watching, which suppresses out-of-band escalation of a stuck prompt.
   */
  describe("viewer.left to the owning uplink", () => {
    it("is sent on session.leave and on disconnect, once each", async () => {
      const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
      await once(machine, "connect");
      const left: unknown[] = [];
      machine.on("viewer.left", (event: unknown) => left.push(event));

      const viewer = connect(await auth.issueToken({ kind: "user", id: ownerId }));
      await once(viewer, "connect");
      await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
      await settle();
      expect(left).toEqual([]);

      await joinRoom(viewer, { type: "session.leave", sessionId: "s-1" });
      await settle();
      expect(left).toEqual([{ type: "relay.viewer.left", machineId, sessionId: "s-1", userId: ownerId }]);

      // A second leave is a no-op, and the later disconnect has nothing left to report either.
      await joinRoom(viewer, { type: "session.leave", sessionId: "s-1" });
      viewer.disconnect();
      await settle();
      expect(left).toHaveLength(1);
    });

    /**
     * The daemon knows a relay viewer by one connection id per *user*, not per socket. So a
     * per-socket departure would retire the daemon's attachment — and release the turn it held —
     * while another tab of the same person is still watching.
     */
    it("waits for the user's last socket on that session", async () => {
      const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
      await once(machine, "connect");
      const left: unknown[] = [];
      machine.on("viewer.left", (event: unknown) => left.push(event));

      const a = connect(await auth.issueToken({ kind: "user", id: ownerId }));
      const b = connect(await auth.issueToken({ kind: "user", id: ownerId }));
      await once(a, "connect");
      await once(b, "connect");
      await joinRoom(a, { type: "session.join", sessionId: "s-1" });
      await joinRoom(b, { type: "session.join", sessionId: "s-1" });
      await settle();

      a.disconnect();
      await settle();
      expect(left).toEqual([]); // b is still watching

      b.disconnect();
      await settle();
      expect(left).toEqual([{ type: "relay.viewer.left", machineId, sessionId: "s-1", userId: ownerId }]);
    });

    it("is sent on a disconnect that never left explicitly", async () => {
      const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
      await once(machine, "connect");
      const left: unknown[] = [];
      machine.on("viewer.left", (event: unknown) => left.push(event));
      const viewer = connect(await auth.issueToken({ kind: "user", id: ownerId }));
      await once(viewer, "connect");
      await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
      await settle();
      viewer.disconnect();
      await settle();
      expect(left).toEqual([{ type: "relay.viewer.left", machineId, sessionId: "s-1", userId: ownerId }]);
    });
  });

  it("merges daemon-local viewers from uplink.presence and clears them on machine disconnect", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const watcher = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(watcher, "connect");
    await joinRoom(watcher, { type: "session.join", sessionId: "s-1" });

    const seen = once<{ viewers: PresenceViewer[] }>(watcher, "presence");
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "s-1",
      viewers: [{ userId: "gui-abc", name: "Local Guest" }],
    });
    const update = await seen;
    expect(update.viewers).toContainEqual({ userId: "gui-abc", name: "Local Guest", verified: false });
    expect(update.viewers).toContainEqual({ userId: ownerId, name: "Admin", verified: true });

    const cleared = once<{ viewers: PresenceViewer[] }>(watcher, "presence");
    machine.disconnect();
    expect((await cleared).viewers).toEqual([{ userId: ownerId, name: "Admin", verified: true }]);
  });

  it("ignores uplink.presence for sessions of other machines", async () => {
    await store.upsertSession({
      sessionId: "s-other", machineId: "other-machine", state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "s-other",
      viewers: [{ userId: "gui-abc", name: "Evil" }],
    });
    await settle();
    expect(await presence.listViewers("s-other")).toHaveLength(0);
  });

  /**
   * The 0/1 transition semantics — one event per user, not per socket.
   *
   * The watcher and the subject share a workspace here, and did not before: the case this used to
   * exercise was an *unrelated* user learning a stranger's presence, which was the unscoped
   * `broadcast()` defect rather than the transition contract this test is named for. The
   * second-tab-produces-nothing and last-socket-produces-offline assertions below are untouched;
   * only the reason the watcher is entitled to see them has been made explicit.
   */
  it("broadcasts user online/offline registry events on 0/1 transitions", async () => {
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: ownerId });
    const colleague = (await store.createUser("pk-s", "Colleague")).id;
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: colleague, role: "member" });

    const watcher = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(watcher, "connect");

    const onlineSeen = once<{ type: string; userId: string }>(watcher, "registry");
    const a = connect(await auth.issueToken({ kind: "user", id: colleague }));
    await once(a, "connect");
    expect(await onlineSeen).toEqual({ type: "registry.user.online", userId: colleague });

    const b = connect(await auth.issueToken({ kind: "user", id: colleague })); // second tab: no event
    await once(b, "connect");
    const events: unknown[] = [];
    watcher.on("registry", (event) => events.push(event));
    b.disconnect();
    await settle();
    expect(events).toHaveLength(0); // still one connection open
    const offlineSeen = once<{ type: string; userId: string }>(watcher, "registry");
    a.disconnect();
    expect(await offlineSeen).toEqual({ type: "registry.user.offline", userId: colleague });
  });
});
