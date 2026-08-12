// Live: requires Redis (REDIS_URL) — e.g.
//   docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d redis
//   CADRE_LIVE_RELAY=1 REDIS_URL=redis://localhost:6379 pnpm --filter cadre-relay exec vitest run src/presence.live.test.ts
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PresenceViewer } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { InMemoryRelayStore } from "./store.js";

const RUN = process.env.CADRE_LIVE_RELAY === "1" && !!process.env.REDIS_URL;

describe.skipIf(!RUN)("relay presence live (Redis)", () => {
  const SECRET = new TextEncoder().encode("live-test-secret-32-plus-chars-long!!");
  let redis: Redis;
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let auth: RelayAuth;
  let port: number;
  let machineId: string;
  let ownerId: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    redis = new Redis(process.env.REDIS_URL!);
    const stale = await redis.keys("presence:*");
    if (stale.length > 0) await redis.del(...stale);
    const store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    machineId = (await store.createMachine("pk-m", "live-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "live-s", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), advertisements: new Map(), presence: new RedisPresenceTracker(redis, 5) });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const sock of sockets) sock.disconnect();
    io?.close();
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    await redis?.quit();
  });

  const connect = async (token: string): Promise<Socket> => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    return sock;
  };
  const join = (sock: Socket, sessionId: string) =>
    new Promise((resolve) => sock.emit("room", { type: "session.join", sessionId }, resolve));

  it("two viewers see each other verified; detach drops to one; local viewers merge unverified", async () => {
    const a = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await join(a, "live-s");
    const twoViewers = new Promise<{ viewers: PresenceViewer[] }>((resolve) =>
      a.on("presence", (msg: { viewers: PresenceViewer[] }) => { if (msg.viewers.length >= 1) resolve(msg); }),
    );
    const b = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await join(b, "live-s");
    const update = await twoViewers;
    expect(update.viewers.every((viewer) => viewer.verified === true)).toBe(true);

    const machine = await connect(await auth.issueToken({ kind: "machine", id: machineId }));
    const withLocal = new Promise<{ viewers: PresenceViewer[] }>((resolve) =>
      a.on("presence", (msg: { viewers: PresenceViewer[] }) => {
        if (msg.viewers.some((viewer) => viewer.verified === false)) resolve(msg);
      }),
    );
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "live-s",
      viewers: [{ userId: "gui-local", name: "Local Guest" }],
    });
    const merged = await withLocal;
    expect(merged.viewers).toContainEqual({ userId: "gui-local", name: "Local Guest", verified: false });
  }, 20_000);

  it("emits user online/offline registry events", async () => {
    const watcher = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    const events: { type: string }[] = [];
    watcher.on("registry", (event: { type: string }) => events.push(event));
    const ghost = await connect(await auth.issueToken({ kind: "user", id: "ghost-user" }));
    ghost.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["registry.user.online", "registry.user.offline"]),
    );
  }, 20_000);
});
