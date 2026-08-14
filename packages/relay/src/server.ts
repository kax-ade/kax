import { EventEmitter } from "node:events";
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { type MachineAdvertisements } from "./advertisements.js";
import { buildApp } from "./app.js";
import { loadRelayConfig, RelayConfigError, type RelayConfig } from "./config.js";
import type { HealthProbe } from "./health.js";
import { LOG_LEVEL_ENV } from "./logging.js";
import { InMemoryPresenceTracker, type PresenceTracker } from "./presence.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { createJwksResolver, RelayAuth } from "./auth.js";
import { attachLive, RELAY_SOCKET_OPTIONS } from "./live.js";
import { ConsoleEmailTransport, SmtpEmailTransport, type EmailTransport } from "./email.js";
import { PrismaRelayStore } from "./store-prisma.js";
import { S3ArchiveStorage } from "./archive/s3.js";
import { sweepExpiredArchives, sweepUnconfirmedChunks } from "./archive/gc.js";

// One env read for the whole process (issue #4): every variable is validated here, and
// a relay whose configured mode is missing a value it needs refuses to start instead of
// booting into a silently broken onboarding flow. See config.ts for the rules.
// RELAY_LOG_LEVEL is deliberately not among them - buildApp reads it itself, so its
// "that is not a level" complaint reaches the log rather than being resolved away here.
let config: RelayConfig;
try {
  config = loadRelayConfig(process.env, {
    defaultWebRoot: new URL("../dist/web", import.meta.url).pathname,
  });
} catch (err) {
  console.error(`[relay] ${err instanceof RelayConfigError ? err.message : String(err)}`);
  process.exit(1);
}

const PORT = config.port;
const prisma = new PrismaClient();
const store = new PrismaRelayStore(prisma);
let archive: S3ArchiveStorage | undefined;
if (config.archive) {
  archive = new S3ArchiveStorage({
    endpoint: config.archive.endpoint,
    region: config.archive.region,
    accessKeyId: config.archive.accessKeyId,
    secretAccessKey: config.archive.secretAccessKey,
    bucket: config.archive.bucket,
    urlTtlSeconds: config.archive.urlTtlSeconds,
  });
  try {
    await archive.validate();
    console.log(`[relay] archive storage ready (bucket=${config.archive.bucket})`);
  } catch (err) {
    console.error("[relay] archive storage validation failed:", err);
    archive = undefined;
  }
}
// Verification of tokens the relay did not mint (architecture §4.1). With no JWKS URL
// configured this is exactly the HS256-only verifier the relay has always been: the
// asymmetric path is not constructed, so there is nothing for an EdDSA-labelled token to
// reach. Configured, it opens a second pinned path while HS256 keeps working, which is the
// order that avoids rejecting every token the moment `cadre-api` starts signing.
const jwks = config.tokens.jwksUrl ? createJwksResolver({ url: config.tokens.jwksUrl }) : undefined;
// (the `undefined` is challengeTtlMs, left at the class default)
const auth = new RelayAuth(new TextEncoder().encode(config.jwtSecret), config.accessTokenTtlSeconds, undefined, {
  jwks,
  issuer: config.tokens.issuer,
  userAudience: config.tokens.userAudience,
  machineAudience: config.tokens.uplinkAudience,
  acceptHs256: config.tokens.acceptHs256,
});
if (jwks) {
  console.log(
    `[relay] EdDSA token verification enabled (jwks=${config.tokens.jwksUrl}, iss=${config.tokens.issuer}, ` +
      `hs256=${config.tokens.acceptHs256 ? "accepted" : "retired"})`,
  );
}
const email: EmailTransport = config.emailTransport === "smtp"
  ? new SmtpEmailTransport({ url: config.smtpUrl, from: config.emailFrom })
  : new ConsoleEmailTransport();
const online = new Set<string>();
const advertisements: MachineAdvertisements = new Map();
const shareEvents = new EventEmitter();
const orgEvents = new EventEmitter();
const redisUrl = config.redisUrl;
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
  requireEmailVerification: config.requireEmailVerification,
  accessTokenTtlSeconds: config.accessTokenTtlSeconds,
  refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
  webBaseUrl: config.webBaseUrl,
  webRoot: config.webRoot,
  trustProxy: config.trustProxy,
  online,
  advertisements,
  presence,
  shareEvents,
  orgEvents,
  archive,
  bootstrapAdminPublicKey: config.bootstrapAdminPublicKey,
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
  iceConfig: config.ice,
});

await app.ready();
const io = new Server(app.server, RELAY_SOCKET_OPTIONS);
if (adapterClients) io.adapter(createAdapter(adapterClients[0], adapterClients[1]));
attachLive(io, { store, auth, online, advertisements, presence, shareEvents, orgEvents });

// Archive GC. Neither sweep had a caller, so unconfirmed chunks accumulated forever
// and archiveRetentionDays was inert however it was configured.
// (`config.archive` is retested only to narrow the type: `archive` exists exactly when
// it does, but the compiler cannot see that through the validate() failure path above.)
if (archive !== undefined && config.archive !== undefined) {
  const { gcIntervalMs, unconfirmedTtlMs } = config.archive;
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
