import { EventEmitter } from "node:events";
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { InMemoryPresenceTracker, type PresenceTracker } from "./presence.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { PrismaRelayStore } from "./store-prisma.js";

const PORT = Number(process.env.PORT ?? 8787);
const JWT_SECRET = process.env.RELAY_JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("[relay] RELAY_JWT_SECRET (>=32 chars) is required");
  process.exit(1);
}

const store = new PrismaRelayStore(new PrismaClient());
const auth = new RelayAuth(new TextEncoder().encode(JWT_SECRET));
const online = new Set<string>();
const capabilities = new Map<string, import("@cadre/protocol").Vendor[]>();
const shareEvents = new EventEmitter();
const redisUrl = process.env.REDIS_URL;
let presence: PresenceTracker = new InMemoryPresenceTracker();
let adapterClients: [Redis, Redis] | undefined;
if (redisUrl) {
  const pub = new Redis(redisUrl);
  presence = new RedisPresenceTracker(pub);
  adapterClients = [pub, pub.duplicate()];
}

const app = await buildApp({
  store,
  auth,
  online,
  capabilities,
  presence,
  shareEvents,
  bootstrapAdminPublicKey: process.env.CADRE_BOOTSTRAP_ADMIN_PUBKEY,
  inviteTtlMs: 15 * 60 * 1000,
  iceConfig: {
    stunUrl: process.env.STUN_URL,
    turnUrl: process.env.TURN_URL,
    turnTlsUrl: process.env.TURN_TLS_URL,
    turnSecret: process.env.TURN_SECRET,
    turnTtlSeconds: process.env.TURN_TTL_SECONDS ? Number(process.env.TURN_TTL_SECONDS) : undefined,
  },
});

await app.ready();
const io = new Server(app.server, { transports: ["websocket", "polling"] });
if (adapterClients) io.adapter(createAdapter(adapterClients[0], adapterClients[1]));
attachLive(io, { store, auth, online, capabilities, presence, shareEvents });

await app.listen({ host: "0.0.0.0", port: PORT });
console.log(`[relay] listening on :${PORT}`);
