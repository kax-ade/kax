import { EventEmitter } from "node:events";
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { type MachineAdvertisements } from "./advertisements.js";
import { buildApp } from "./app.js";
import { loadRelayConfig, RelayConfigError, type RelayConfig } from "./config.js";
import type { HealthProbe, OutboxHealth } from "./health.js";
import { LOG_LEVEL_ENV } from "./logging.js";
import { InMemoryPresenceTracker, type PresenceTracker } from "./presence.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { createJwksResolver, NO_EPOCH_FLOOR, RelayAuth } from "./auth.js";
import { LifecycleOutboxConsumer, outboxIsPresent } from "./lifecycle-outbox.js";
import { attachLive, RELAY_SOCKET_OPTIONS } from "./live.js";
import { attachRawWebSocketIngress } from "./live-ws.js";
import { ConsoleEmailTransport, SmtpEmailTransport, type EmailTransport } from "./email.js";
import { PrismaRelayStore } from "./store-prisma.js";
import { S3ArchiveStorage } from "./archive/s3.js";
import { sweepExpiredArchives, sweepUnconfirmedChunks } from "./archive/gc.js";
import { locateWriterGeneration, misconfiguredSchemaProblem } from "./writer-generation.js";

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
// The writer generation (§10.1) is not optional and has no dormant mode: every identity write
// asserts it, and a deployment with no `api` schema takes the assertion's absent branch and
// behaves exactly as it always did. See writer-generation.ts.
const store = new PrismaRelayStore(prisma, config.identityWriter);
{
  // The misconfiguration check belongs here and not on the write path: a schema name matching
  // nothing looks exactly like "cadre-api was never introduced", and the cheapest place to tell
  // those apart is once, at boot, in front of an operator.
  const location = await locateWriterGeneration(prisma, config.identityWriter.schema);
  const problem = misconfiguredSchemaProblem(location, config.identityWriter.schema);
  if (problem !== null) {
    console.error(`[relay] ${problem}`);
    process.exit(1);
  }
  console.log(
    location.configured
      ? `[relay] identity writer generation: asserting ${config.identityWriter.schema}.writer_generation, ` +
        `claiming generation ${config.identityWriter.generation} as cadre-relay`
      : "[relay] identity writer generation: no writer_generation table in this database, so the " +
        "assertion is a no-op and identity writes behave as they always have",
  );
}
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

// Revocation (architecture §4.3).
//
// Unset `CADRE_API_OUTBOX_SCHEMA` and `outbox` stays undefined: the relay verifies tokens
// exactly as it did before this file learned the word "epoch", and nothing here runs.
//
// Set, there are two states, and the difference between them is *polling*, not the floor:
//
//   - The outbox table is there. The consumer hydrates its floor and its cursor, catches up on
//     the backlog before the server listens, and then polls.
//   - The outbox table is not there — a `cadre-api` that has not migrated, or a schema typo.
//     The consumer still hydrates and the floor it already learned **stays in force**; it just
//     never polls. On a fresh deployment the floor table is empty, so this is byte for byte
//     today's behaviour, which is what "ships dormant" asks for. On a relay that had been
//     consuming, discarding the floor instead would silently re-admit every principal revoked
//     before the restart, which is the one outcome this whole spec exists to prevent.
//
// A probe that *errors* is neither state: that is a database the relay cannot read, and
// starting anyway would mean either refusing every token or silently enforcing nothing. It
// refuses to start, in the same spirit as config validation.
let outbox: LifecycleOutboxConsumer | undefined;
let outboxPolls = false;
if (config.apiOutbox) {
  const { schema, consumer, pollIntervalMs } = config.apiOutbox;
  try {
    outboxPolls = await outboxIsPresent(prisma, schema);
  } catch (err) {
    console.error(
      `[relay] cannot probe the lifecycle outbox in schema "${schema}": ${String(err)}. ` +
        "Revocation would be silently inert, so the relay is refusing to start.",
    );
    process.exit(1);
  }
  outbox = new LifecycleOutboxConsumer({
    db: prisma,
    schema,
    consumer,
    pollIntervalMs,
    log: (line) => console.warn(line),
  });
  // Before anything is served. The floor throws until it is hydrated and `checkToken` turns a
  // throw into a rejection, so serving first would refuse every token for as long as the load
  // took.
  try {
    await outbox.hydrate();
  } catch (err) {
    console.error(`[relay] cannot hydrate the authorization floor from schema "${schema}": ${String(err)}`);
    process.exit(1);
  }
  if (outboxPolls) {
    console.log(
      `[relay] lifecycle outbox consumer enabled (schema=${schema}, consumer=${consumer}, ` +
        `poll=${pollIntervalMs}ms, resuming after ${outbox.position().commitId}:${outbox.position().seq})`,
    );
  } else {
    console.warn(
      `[relay] lifecycle outbox: "${schema}".lifecycle_event does not exist, so no new revocations will be ` +
        "learned. The floor already recorded stays enforced. Run cadre-api's migrations, or unset " +
        "CADRE_API_OUTBOX_SCHEMA.",
    );
  }
}

// (the `undefined` is challengeTtlMs, left at the class default)
const auth = new RelayAuth(new TextEncoder().encode(config.jwtSecret), config.accessTokenTtlSeconds, undefined, {
  jwks,
  issuer: config.tokens.issuer,
  userAudience: config.tokens.userAudience,
  machineAudience: config.tokens.uplinkAudience,
  acceptHs256: config.tokens.acceptHs256,
  // NO_EPOCH_FLOOR is the same object `RelayAuth` defaults to, named here so the dormant case
  // is visible at the call site rather than implied by an absent option.
  epochFloor: outbox?.floor ?? NO_EPOCH_FLOOR,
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
    // Only when the consumer is actually polling. A poll outage does not fail authorization
    // closed (that would make a Postgres blip a total outage), so a stalled stream would
    // otherwise be entirely invisible: the relay keeps serving on the floors it already has and
    // simply stops learning new revocations. Omitted - not `disabled` - when the feature is
    // unconfigured, so a dormant relay's body is byte for byte what it was before.
    ...(outbox && outboxPolls
      ? {
          outbox: (): OutboxHealth => {
            const status = outbox.status();
            if (status.cursorOvertaken) return "overtaken";
            return status.stale ? "stale" : "ok";
          },
        }
      : {}),
  },
  iceConfig: config.ice,
});

await app.ready();
const io = new Server(app.server, RELAY_SOCKET_OPTIONS);
if (adapterClients) io.adapter(createAdapter(adapterClients[0], adapterClients[1]));
const live = attachLive(io, { store, auth, online, advertisements, presence, shareEvents, orgEvents });

// The second wire (architecture §8.3). Same runtime, so both ingresses share one set of rooms and
// one authorization implementation; see `live-hub.ts`. Off unless asked for - `config.rawWebSocket`
// explains why the default is off, and the warning below is the part an operator has to read.
if (config.rawWebSocket) {
  const raw = attachRawWebSocketIngress(live, {
    server: app.server,
    onError: (err) => app.log.warn({ err }, "raw websocket ingress"),
  });
  app.log.info(`raw websocket ingress serving ${raw.path} alongside socket.io`);
  if (redisUrl) {
    app.log.warn(
      `raw websocket ingress: its rooms are per-process, and REDIS_URL is set. socket.io spans ` +
        `nodes through the Redis adapter; this ingress does not. On more than one node a raw ` +
        `client can miss frames from a machine on another node, and a revocation may not reach it. ` +
        `Serve ${raw.path} from a single node until cross-node fan-out lands.`,
    );
  }
}

// The second half of §4.3: a raised floor drops the principal's live sockets. Installed after
// socket.io exists and before the first poll, which is why this is here and not next to
// `hydrate()` - a consumer that polled before the handler was set would advance its cursor past
// a revocation whose sockets nobody dropped.
if (outbox && outboxPolls) {
  const consumer = outbox;
  // The runtime's, not `live.ts`'s `io`-taking one: a raised floor has to drop the principal's
  // connections on *both* ingresses, and an `io`-scoped call cannot see the raw ones.
  consumer.revocationHandler = (event) =>
    live.disconnectPrincipal({ kind: event.principalKind, id: event.principalId }, event.epoch, event);
  // A readiness barrier, and the reason it is awaited rather than left to the first tick:
  // hydration restores the floor as of the *cursor*, not as of now. Every bump written while
  // this relay was down is still in the backlog, so listening first means accepting tokens -
  // and completing handshakes - that a poll one second later would refuse. A failure here is
  // logged rather than fatal: the floor is already hydrated and enforced, and the poll retries.
  try {
    await consumer.drain();
  } catch (err) {
    console.warn(`[relay] lifecycle outbox: could not catch up before listening: ${String(err)}`);
  }
  consumer.start();
}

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
