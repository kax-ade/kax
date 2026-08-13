import { EventEmitter } from "node:events";
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { type MachineAdvertisements } from "./advertisements.js";
import { buildApp } from "./app.js";
import type { HealthProbe } from "./health.js";
import { LOG_LEVEL_ENV } from "./logging.js";
import { InMemoryPresenceTracker, type PresenceTracker } from "./presence.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { ConsoleEmailTransport, SmtpEmailTransport, type EmailTransport } from "./email.js";
import { PrismaRelayStore } from "./store-prisma.js";
import { S3ArchiveStorage } from "./archive/s3.js";
import { sweepExpiredArchives, sweepUnconfirmedChunks } from "./archive/gc.js";

const PORT = Number(process.env.PORT ?? 8787);
const JWT_SECRET = process.env.RELAY_JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("[relay] RELAY_JWT_SECRET (>=32 chars) is required");
  process.exit(1);
}
const REQUIRE_EMAIL_VERIFICATION = process.env.REQUIRE_EMAIL_VERIFICATION === "true";
const ACCESS_TOKEN_TTL_SECONDS = Number(process.env.ACCESS_TOKEN_TTL ?? 3600);
const REFRESH_TOKEN_TTL_SECONDS = Number(process.env.REFRESH_TOKEN_TTL ?? 2_592_000);
const EMAIL_TRANSPORT = process.env.EMAIL_TRANSPORT ?? "console";
const EMAIL_FROM = process.env.EMAIL_FROM ?? "cadre-relay@localhost";
const WEB_BASE_URL = process.env.WEB_BASE_URL ?? `http://localhost:${PORT}`;
const WEB_ROOT = process.env.WEB_ROOT ?? new URL("../dist/web", import.meta.url).pathname;
// buildApp reports which of "bundle served" / "API only" happened, through the app
// logger, so the message lands in the same stream as everything else. It also reads
// RELAY_LOG_LEVEL itself: resolving it here and passing the result would strip the
// "that is not a level" complaint before anything could log it.

const prisma = new PrismaClient();
const store = new PrismaRelayStore(prisma);
let archive: S3ArchiveStorage | undefined;
const s3Endpoint = process.env.S3_ENDPOINT;
const s3AccessKey = process.env.S3_ACCESS_KEY_ID;
const s3Secret = process.env.S3_SECRET_ACCESS_KEY;
const s3Bucket = process.env.S3_BUCKET;
const s3Region = process.env.S3_REGION ?? "us-east-1";
const archiveTtl = Number(process.env.ARCHIVE_URL_TTL ?? 300);
if (s3AccessKey && s3Secret && s3Bucket) {
  archive = new S3ArchiveStorage({
    endpoint: s3Endpoint,
    region: s3Region,
    accessKeyId: s3AccessKey,
    secretAccessKey: s3Secret,
    bucket: s3Bucket,
    urlTtlSeconds: archiveTtl,
  });
  try {
    await archive.validate();
    console.log(`[relay] archive storage ready (bucket=${s3Bucket})`);
  } catch (err) {
    console.error("[relay] archive storage validation failed:", err);
    archive = undefined;
  }
}
const auth = new RelayAuth(new TextEncoder().encode(JWT_SECRET), ACCESS_TOKEN_TTL_SECONDS);
const email: EmailTransport = EMAIL_TRANSPORT === "smtp"
  ? new SmtpEmailTransport({ url: process.env.SMTP_URL, from: EMAIL_FROM })
  : new ConsoleEmailTransport();
const online = new Set<string>();
const advertisements: MachineAdvertisements = new Map();
const shareEvents = new EventEmitter();
const orgEvents = new EventEmitter();
const redisUrl = process.env.REDIS_URL;
let presence: PresenceTracker = new InMemoryPresenceTracker();
let adapterClients: [Redis, Redis] | undefined;
let redisProbe: HealthProbe | undefined;
if (redisUrl) {
  const pub = new Redis(redisUrl);
  presence = new RedisPresenceTracker(pub);
  adapterClients = [pub, pub.duplicate()];
  redisProbe = () => pub.ping();
}

const app = await buildApp({
  store,
  auth,
  email,
  requireEmailVerification: REQUIRE_EMAIL_VERIFICATION,
  accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
  refreshTokenTtlSeconds: REFRESH_TOKEN_TTL_SECONDS,
  webBaseUrl: WEB_BASE_URL,
  webRoot: WEB_ROOT,
  online,
  advertisements,
  presence,
  shareEvents,
  orgEvents,
  archive,
  bootstrapAdminPublicKey: process.env.CADRE_BOOTSTRAP_ADMIN_PUBKEY,
  inviteTtlMs: 15 * 60 * 1000,
  health: {
    // The cheapest statement that proves the pool can still reach the server; Prisma's
    // `$queryRaw` goes through the same connection every other route uses, so a probe
    // answering means the routes would too.
    postgres: () => prisma.$queryRaw`SELECT 1`,
    // Absent when REDIS_URL is unset - a single-node relay runs on in-memory presence,
    // and `GET /health` says `disabled` rather than inventing an `up`.
    redis: redisProbe,
  },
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
attachLive(io, { store, auth, online, advertisements, presence, shareEvents, orgEvents });

// Archive GC. Neither sweep had a caller, so unconfirmed chunks accumulated forever
// and archiveRetentionDays was inert however it was configured.
if (archive !== undefined) {
  const gcIntervalMs = Number(process.env.ARCHIVE_GC_INTERVAL_MS ?? 3_600_000);
  const unconfirmedTtlMs = Number(process.env.ARCHIVE_UNCONFIRMED_TTL_MS ?? 86_400_000);
  const sweep = async (): Promise<void> => {
    try {
      const chunks = await sweepUnconfirmedChunks(store, archive, { unconfirmedTtlMs });
      const archives = await sweepExpiredArchives(store, archive);
      if (chunks > 0 || archives > 0) {
        app.log.info(`archive gc: ${chunks} unconfirmed chunk(s), ${archives} expired archive(s)`);
      }
    } catch (err) {
      app.log.error({ err }, "archive gc failed");
    }
  };
  const timer = setInterval(() => { void sweep(); }, gcIntervalMs);
  timer.unref();
  void sweep();
}

await app.listen({ host: "0.0.0.0", port: PORT });
app.log.info(`listening on :${PORT} (log level ${app.log.level}, set ${LOG_LEVEL_ENV} to change)`);
