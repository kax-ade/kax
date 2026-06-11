import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { buildApp } from "./app.js";
import { InMemoryPresenceTracker } from "./presence.js";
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
const presence = new InMemoryPresenceTracker();

const app = await buildApp({
  store,
  auth,
  online,
  presence,
  bootstrapAdminPublicKey: process.env.CADRE_BOOTSTRAP_ADMIN_PUBKEY,
  inviteTtlMs: 15 * 60 * 1000,
});

await app.ready();
const io = new Server(app.server, { transports: ["websocket", "polling"] });
attachLive(io, { store, auth, online, presence });

await app.listen({ host: "0.0.0.0", port: PORT });
console.log(`[relay] listening on :${PORT}`);
