import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay live layer", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let online: Set<string>;
  let capabilities: Map<string, import("@cadre/protocol").Vendor[]>;
  let port: number;
  let adminId: string;
  let machineId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const registryEvent = <T>(sock: Socket, predicate: (event: T) => boolean): Promise<T> =>
    new Promise((resolve) => {
      const handler = (event: T) => {
        if (!predicate(event)) return;
        sock.off("registry", handler);
        resolve(event);
      };
      sock.on("registry", handler);
    });

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    online = new Set();
    capabilities = new Map();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    adminId = admin!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", admin!.id)).id;
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online, capabilities, presence: new InMemoryPresenceTracker() });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("rejects connections without a valid token", async () => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token: "garbage" }, transports: ["websocket"] });
    sockets.push(sock);
    const err = await new Promise<Error>((resolve) => sock.once("connect_error", resolve));
    expect(err.message).toBe("unauthorized");
  });

  it("marks a machine online, ingests its hello snapshot, and notifies clients", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    expect(await onlineEvent).toEqual({
      type: "registry.machine.online",
      machine: { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(String), capabilities: [] },
    });
    const upsertEvent = once<{ type: string; session: { sessionId: string } }>(client, "registry");
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId, class: "app-managed", status: "running",
        encryptedMeta: "blob", updatedAt: new Date().toISOString(),
      }],
    });
    const upsert = await upsertEvent;
    expect(upsert.type).toBe("registry.session.upsert");
    expect(upsert.session.sessionId).toBe("s-1");
    expect(online.has(machineId)).toBe(true);
    expect(await store.listSessions(machineId)).toHaveLength(1);
  });

  it("stores hello capabilities and re-broadcasts machine online with them", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    expect((await initialOnline).machine.capabilities).toEqual([]);

    const refreshedOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude", "codex"] });
    expect(await refreshedOnline).toEqual({
      type: "registry.machine.online",
      machine: { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(String), capabilities: ["claude", "codex"] },
    });
    expect(capabilities.get(machineId)).toEqual(["claude", "codex"]);
  });

  it("defaults missing hello capabilities to an empty list", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    await initialOnline;

    const refreshedOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [] });
    expect((await refreshedOnline).machine.capabilities).toEqual([]);
    expect(capabilities.get(machineId)).toEqual([]);
  });

  it("ignores cross-machine advertisements", async () => {
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const machine = connect(machineToken);
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.session.upsert",
      session: {
        sessionId: "s-evil", machineId: "someone-else", class: "app-managed",
        status: "running", encryptedMeta: "x", updatedAt: new Date().toISOString(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.listSessions("someone-else")).toHaveLength(0);
  });

  it("ingests only own sessions from a mixed hello", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    await onlineEvent;
    const upsertEvent = once<unknown>(client, "registry");
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [
        {
          sessionId: "s-own", machineId, class: "app-managed", status: "running",
          encryptedMeta: "own", updatedAt: new Date().toISOString(),
        },
        {
          sessionId: "s-foreign", machineId: "someone-else", class: "app-managed",
          status: "running", encryptedMeta: "foreign", updatedAt: new Date().toISOString(),
        },
      ],
    });
    await upsertEvent;
    expect(await store.listSessions(machineId)).toHaveLength(1);
    expect(await store.listSessions("someone-else")).toHaveLength(0);
  });

  it("ignores removal of foreign sessions", async () => {
    const foreignMachineId = (await store.createMachine("pk-foreign", "foreign-box", adminId)).id;
    await store.upsertSession({
      sessionId: "s-foreign", machineId: foreignMachineId, class: "app-managed",
      status: "running", encryptedMeta: "foreign", updatedAt: new Date().toISOString(),
    });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const machine = connect(machineToken);
    await once(machine, "connect");
    machine.emit("uplink", { type: "uplink.session.removed", sessionId: "s-foreign" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.listSessions(foreignMachineId)).toHaveLength(1);
  });

  it("broadcasts machine.offline on disconnect", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    await onlineEvent;
    const offlineEvent = once<{ type: string; machineId: string }>(client, "registry");
    machine.disconnect();
    const offline = await offlineEvent;
    expect(offline).toEqual({ type: "registry.machine.offline", machineId });
    expect(online.has(machineId)).toBe(false);
  });
});
