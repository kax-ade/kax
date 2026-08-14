import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { PrismaClient } from "@prisma/client";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTVerifyGetKey, type KeyLike } from "jose";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TOKEN_AUDIENCE, NO_EPOCH_FLOOR, RelayAuth } from "./auth.js";
import {
  LifecycleOutboxConsumer,
  OUTBOX_START,
  formatPosition,
  outboxIsPresent,
  parsePosition,
  positionBefore,
  type LifecycleEvent,
  type OutboxDatabase,
  type OutboxPosition,
} from "./lifecycle-outbox.js";
import { attachLive, disconnectPrincipal } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";
import { resolveTestDatabase } from "./test-database.js";

/**
 * Spec 3C: the relay consumes `cadre-api`'s lifecycle outbox, so revocation works end to end
 * (go-services-migration architecture §4.3).
 *
 * Two halves existed and did nothing together: `auth.ts` could refuse a token below a floor,
 * and `internal/lifecycle` could write an epoch bump. Nothing carried one to the other, so
 * every principal had no floor and nothing was ever revoked. These cases are about the wire
 * between them, and the headline one asserts every link of it rather than the floor's value —
 * a test that only checks a number would pass against a consumer that revokes nobody.
 */

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");
const ISSUER = "cadre-api";

// A schema of our own, never `api`: these cases TRUNCATE and DROP it. The name carries `test`
// for the same reason every database this repo creates does — a leaked one is identifiable.
const TEST_SCHEMA = "api_outbox_relay_test";

interface Keypair {
  privateKey: KeyLike;
  jwk: JWK;
}

async function edKeypair(kid = "k-1"): Promise<Keypair> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" } };
}

function jwksFor(key: Keypair): JWTVerifyGetKey {
  return createLocalJWKSet({ keys: [key.jwk] });
}

/** A token `cadre-api` would mint: EdDSA, pinned issuer and audience, carrying `aze`. */
async function apiToken(key: Keypair, sub: string, aze: number, kind: "user" | "machine" = "user"): Promise<string> {
  return await new SignJWT({ kind, aze })
    .setProtectedHeader({ alg: "EdDSA", kid: key.jwk.kid as string })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience(DEFAULT_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key.privateKey);
}

// ---------------------------------------------------------------------------------------
// The cursor's representation
// ---------------------------------------------------------------------------------------

describe("outbox positions", () => {
  it("round-trips the same text Go's Position.String() writes", () => {
    expect(formatPosition({ commitId: 53814n, seq: 7n })).toBe("53814:7");
    expect(parsePosition("53814:7")).toEqual({ commitId: 53814n, seq: 7n });
    // Above 2^53: the reason both halves are bigint rather than number. A cursor that rounded
    // would resume in the wrong place, and `xid8` really is unsigned 64-bit.
    expect(parsePosition("18446744073709551615:9007199254740993")).toEqual({
      commitId: 18446744073709551615n,
      seq: 9007199254740993n,
    });
  });

  it("fails closed on a malformed cursor rather than silently restarting the stream", () => {
    // Returning OUTBOX_START here would replay the whole outbox with no message anywhere;
    // returning it *silently* is how a corrupted cursor becomes an unexplainable incident.
    for (const bad of ["", "12", "abc:1", "1:-2", "1:x", ":", "1:2:3"]) {
      expect(() => parsePosition(bad), bad).toThrow();
    }
  });

  it("orders by commit id first, then sequence", () => {
    expect(positionBefore({ commitId: 1n, seq: 9n }, { commitId: 2n, seq: 1n })).toBe(true);
    expect(positionBefore({ commitId: 2n, seq: 1n }, { commitId: 2n, seq: 2n })).toBe(true);
    expect(positionBefore({ commitId: 2n, seq: 2n }, { commitId: 2n, seq: 2n })).toBe(false);
    expect(positionBefore(OUTBOX_START, { commitId: 3n, seq: 1n })).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// 5. Dormant — the property that makes this deployable
// ---------------------------------------------------------------------------------------

describe("with no outbox configured", () => {
  /** A database that fails the test if the dormant relay touches it at all. */
  const refusingDb = (): OutboxDatabase => ({
    $queryRawUnsafe: async () => {
      throw new Error("the dormant relay queried the database");
    },
    $executeRawUnsafe: async () => {
      throw new Error("the dormant relay queried the database");
    },
  });

  it("verifies tokens exactly as it did before this file existed", async () => {
    const key = await edKeypair();
    // Built the way server.ts builds it when `config.apiOutbox` is undefined: the consumer is
    // never constructed, so `outbox?.floor ?? NO_EPOCH_FLOOR` resolves to NO_EPOCH_FLOOR.
    const auth = new RelayAuth(SECRET, 3600, 60_000, {
      jwks: jwksFor(key),
      issuer: ISSUER,
      epochFloor: NO_EPOCH_FLOOR,
    });

    // A token with no `aze` at all - which is every token the relay mints today - still passes.
    const minted = await auth.issueToken({ kind: "user", id: "u-dormant" });
    expect(await auth.checkToken(minted)).toEqual({ kind: "user", id: "u-dormant" });
    // And one carrying an epoch is accepted whatever the epoch is, because no floor exists.
    for (const aze of [0, 1, 99]) {
      expect(await auth.checkToken(await apiToken(key, "u-dormant", aze))).toEqual({
        kind: "user",
        id: "u-dormant",
        aze,
      });
    }
  });

  it("polls nothing: an unconstructed consumer issues no query", async () => {
    // The dormant path in server.ts is `if (config.apiOutbox)`, so the assertion is that the
    // guard is the only thing standing between "no config" and "no I/O". A consumer is built
    // here with a database that throws, and never started.
    const db = refusingDb();
    const consumer = new LifecycleOutboxConsumer({ db, schema: "api", consumer: "c", pollIntervalMs: 10 });
    // Not started and not hydrated: nothing has run.
    expect(consumer.position()).toEqual(OUTBOX_START);
    // And the floor fails closed rather than answering "nothing revoked" before hydration.
    await expect(consumer.floor.floorFor({ kind: "user", id: "u-1" })).rejects.toThrow(/hydrated/);
  });

  it("refuses a schema name that could not be interpolated safely", () => {
    for (const schema of ['api"; DROP SCHEMA public; --', "API", "1api", "api-1", ""]) {
      expect(
        () => new LifecycleOutboxConsumer({ db: refusingDb(), schema, consumer: "c", pollIntervalMs: 10 }),
        schema,
      ).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------------------
// The database-backed cases
// ---------------------------------------------------------------------------------------

const TEST_DB = resolveTestDatabase();
if (TEST_DB.skipReason !== undefined) {
  console.warn(`[relay tests] lifecycle outbox suites skipped: ${TEST_DB.skipReason}`);
}
const DB_URL = TEST_DB.url;

(DB_URL ? describe : describe.skip)("lifecycle outbox consumer (DB live)", () => {
  let prisma: PrismaClient;

  /**
   * `cadre-api`'s own DDL, read from the migration it ships rather than restated here.
   *
   * Restating it would let the two halves drift apart silently — the whole hazard this spec
   * exists to close is a schema one side believes in and the other does not. Goose wraps each
   * statement in Begin/End markers, which is also how they are separated for a driver that
   * sends one statement per round trip.
   */
  const apiDdl = (): string[] => {
    const sql = readFileSync(new URL("../../api/migrations/00002_lifecycle_outbox.sql", import.meta.url), "utf8");
    const up = sql.slice(sql.indexOf("-- +goose Up"), sql.indexOf("-- +goose Down"));
    const statements = [...up.matchAll(/-- \+goose StatementBegin([\s\S]*?)-- \+goose StatementEnd/g)].map((m) =>
      m[1]!.trim(),
    );
    if (statements.length < 4) throw new Error("the api lifecycle migration no longer parses into statements");
    return statements;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL! } } });
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await prisma.$executeRawUnsafe(`CREATE SCHEMA ${TEST_SCHEMA}`);
    // The migration's identifiers are unqualified by design (its own header explains why), so
    // it is applied the way goose applies it: with `search_path` pointing at the one schema.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${TEST_SCHEMA}`);
      for (const statement of apiDdl()) await tx.$executeRawUnsafe(statement);
    });
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // Only this spec's tables. The relay's own tables belong to other suites, and truncating
    // them here would make two suites destroy each other's fixtures.
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE ${TEST_SCHEMA}.tombstone_confirmation, ${TEST_SCHEMA}.resource_tombstone, ` +
        `${TEST_SCHEMA}.lifecycle_event, ${TEST_SCHEMA}.authorization_epoch RESTART IDENTITY CASCADE`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM "AuthorizationFloor"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "LifecycleOutboxCursor"`);
  });

  /** Anything that can run a statement: the pool, or one interactive transaction. */
  type Client = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

  /**
   * An epoch bump written exactly as `lifecycle.Store.BumpEpoch` writes it: the counter and the
   * event, in one transaction, with `commit_id` left to the column DEFAULT.
   *
   * This is `cadre-api`'s write path reproduced statement for statement rather than invoked,
   * because invoking it would mean running a Go binary from a vitest suite. What it must not do
   * is invent a shape — so the UPSERT is the same UPSERT (`epoch + 1` under the row lock, not a
   * read-modify-write) and the INSERT names the same columns, which is what makes the consumer
   * on the other side a test of the real contract.
   */
  const bumpEpoch = async (
    client: Client,
    subject: { kind: string; id: string },
    reason = "share.revoked",
  ): Promise<{ epoch: number; seq: bigint; commitId: bigint }> => {
    const bumped = await client.$queryRawUnsafe<Array<{ epoch: string }>>(
      `INSERT INTO ${TEST_SCHEMA}.authorization_epoch (principal_kind, principal_id, epoch)
       VALUES ($1, $2, 1)
       ON CONFLICT (principal_kind, principal_id)
       DO UPDATE SET epoch = ${TEST_SCHEMA}.authorization_epoch.epoch + 1, updated_at = now()
       RETURNING epoch::text AS epoch`,
      subject.kind,
      subject.id,
    );
    const epoch = Number(bumped[0]!.epoch);
    const appended = await client.$queryRawUnsafe<Array<{ seq: string; commit_id: string }>>(
      `INSERT INTO ${TEST_SCHEMA}.lifecycle_event (event_type, subject_kind, subject_id, reason, epoch, detail)
       VALUES ('authorization.epoch.bumped', $1, $2, $3, $4::bigint, '{}'::jsonb)
       RETURNING seq::text AS seq, commit_id::text AS commit_id`,
      subject.kind,
      subject.id,
      reason,
      String(epoch),
    );
    return { epoch, seq: BigInt(appended[0]!.seq), commitId: BigInt(appended[0]!.commit_id) };
  };

  /** A tombstone event, which the consumer must read past without acting on. */
  const tombstone = async (client: Client, subject: { kind: string; id: string }): Promise<void> => {
    await client.$executeRawUnsafe(
      `INSERT INTO ${TEST_SCHEMA}.lifecycle_event (event_type, subject_kind, subject_id, reason, detail)
       VALUES ('resource.tombstoned', $1, $2, 'deleted', '{}'::jsonb)`,
      subject.kind,
      subject.id,
    );
  };

  const consumerFor = async (
    overrides: { consumer?: string; onRevoke?: (kind: string, id: string, epoch: number) => void } = {},
  ): Promise<LifecycleOutboxConsumer> => {
    const consumer = new LifecycleOutboxConsumer({
      db: prisma,
      schema: TEST_SCHEMA,
      consumer: overrides.consumer ?? "cadre-relay@test",
      pollIntervalMs: 10,
      log: () => undefined,
    });
    if (overrides.onRevoke) {
      const onRevoke = overrides.onRevoke;
      consumer.revocationHandler = (event) => {
        onRevoke(event.principalKind, event.principalId, event.epoch);
        return 1;
      };
    }
    await consumer.hydrate();
    return consumer;
  };

  /**
   * Drain until `predicate` holds, or the deadline passes.
   *
   * Polling rather than a single drain, and the reason is not flakiness-insurance: the read's
   * watermark is **cluster-wide**, so any open write transaction anywhere on this Postgres
   * instance — including the development relay container sharing it — withholds committed
   * events until it ends. The Go suite polls for the same reason and says so.
   */
  const drainUntil = async (
    consumer: LifecycleOutboxConsumer,
    predicate: () => boolean,
    timeoutMs = 25_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await consumer.drain();
      if (predicate()) return;
      if (Date.now() > deadline) {
        // Say *why* before the caller's assertion fires on a value that never arrived. A stall
        // and an idle stream both look like "no events", so without this a withheld batch is
        // indistinguishable from a consumer bug — and the withholding transaction is usually
        // another test file on the same instance, not this one.
        const lag = await consumer.lag();
        console.warn(
          `[relay tests] drainUntil gave up after ${timeoutMs}ms: ready=${lag.ready}, withheld=${lag.withheld}, ` +
            `oldestWithheld=${lag.oldestWithheldMs}ms. A non-zero withheld count means some transaction on this ` +
            "Postgres instance is holding pg_snapshot_xmin back, and the events are late rather than lost.",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /**
   * Drain until `predicate` holds **and** nothing more is readable.
   *
   * Where a test asserts on the cursor or on the exact sequence of disconnects it has to run to
   * the end of the stream, because how the stream splits into batches is not this consumer's
   * choice: the watermark releases what has settled, so an unrelated open transaction elsewhere
   * on the instance decides whether four events arrive as one read or as three. Stopping at the
   * first satisfied predicate would make those assertions depend on that.
   */
  const drainToEnd = async (
    consumer: LifecycleOutboxConsumer,
    predicate: () => boolean,
    timeoutMs = 25_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await consumer.drain();
      if (predicate() && (await consumer.read(consumer.position())).length === 0) return;
      if (Date.now() > deadline) {
        const lag = await consumer.lag();
        console.warn(
          `[relay tests] drainToEnd gave up after ${timeoutMs}ms: ready=${lag.ready}, withheld=${lag.withheld}, ` +
            `oldestWithheld=${lag.oldestWithheldMs}ms (a non-zero withheld count is the cluster-wide watermark).`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const floorRow = async (kind: string, id: string): Promise<string | undefined> => {
    const rows = await prisma.$queryRawUnsafe<Array<{ epoch: string }>>(
      `SELECT "epoch"::text AS "epoch" FROM "AuthorizationFloor" WHERE "principalKind" = $1 AND "principalId" = $2`,
      kind,
      id,
    );
    return rows[0]?.epoch;
  };

  const cursorRow = async (name: string): Promise<string | undefined> => {
    const rows = await prisma.$queryRawUnsafe<Array<{ position: string }>>(
      `SELECT "position" FROM "LifecycleOutboxCursor" WHERE "consumer" = $1`,
      name,
    );
    return rows[0]?.position;
  };

  // -------------------------------------------------------------------------------------
  // 1. THE headline: revocation, end to end
  // -------------------------------------------------------------------------------------

  describe("end-to-end revocation (§4.3)", () => {
    let httpServer: ReturnType<typeof createServer>;
    let io: Server;
    let port: number;
    const clients: Socket[] = [];

    afterEach(async () => {
      for (const client of clients) client.disconnect();
      clients.length = 0;
      io?.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    /**
     * Every link of the chain, asserted separately, because any one of them can be broken
     * while the others still look healthy:
     *
     *   1. `cadre-api` writes an epoch bump into the outbox.
     *   2. The relay's consumer picks it up and raises its durable floor.
     *   3. A token minted at the **old** epoch is now refused — by `checkToken`, and by the
     *      socket handshake, which is where a reconnect would otherwise walk back in.
     *   4. The socket that was **already connected** is told why and dropped. Without this,
     *      an existing client keeps its access until it happens to reconnect, which §2.4
     *      measured can be never — the hole that made the earlier pub/sub design theatre.
     *
     * And one negative control: a token minted at the *new* epoch still works. Without it,
     * links 3 and 4 would also pass against a relay that had simply broken authentication.
     */
    it("bumps an epoch in cadre-api, and the relay refuses the old token and drops the live socket", async () => {
      const key = await edKeypair();
      const store = new InMemoryRelayStore();
      const user = await store.createUser("pk-revoked", "Revoked");

      const consumer = await consumerFor();
      const auth = new RelayAuth(SECRET, 3600, 60_000, {
        jwks: jwksFor(key),
        issuer: ISSUER,
        epochFloor: consumer.floor,
      });

      httpServer = createServer();
      io = new Server(httpServer);
      attachLive(io, {
        store,
        auth,
        online: new Set(),
        advertisements: new Map(),
        presence: new InMemoryPresenceTracker(),
      });
      consumer.revocationHandler = (event) =>
        disconnectPrincipal(io, { kind: event.principalKind, id: event.principalId }, event.epoch, event);
      await new Promise<void>((resolve) => httpServer.listen(0, resolve));
      port = (httpServer.address() as { port: number }).port;

      // The principal's epoch is 0, so this is a token minted before the revocation.
      const oldToken = await apiToken(key, user.id, 0);
      expect(await auth.checkToken(oldToken)).toEqual({ kind: "user", id: user.id, aze: 0 });

      const client = ioc(`http://127.0.0.1:${port}`, { auth: { token: oldToken }, transports: ["websocket"] });
      clients.push(client);
      await new Promise<void>((resolve) => client.once("connect", () => resolve()));
      expect(client.connected).toBe(true);

      // A hard promise on the *socket* half, registered before the bump so nothing is missed.
      const revoked = new Promise<{ reason: string; epoch: number }>((resolve) => client.once("revoked", resolve));
      const dropped = new Promise<void>((resolve) => client.once("disconnect", () => resolve()));

      // --- link 1: cadre-api writes the bump, atomically with its own change.
      const bump = await bumpEpoch(prisma, { kind: "user", id: user.id }, "share.revoked");
      expect(bump.epoch).toBe(1);

      // --- link 2: the consumer picks it up and the floor is durable, not just in memory.
      await drainUntil(consumer, () => consumer.floorOf({ kind: "user", id: user.id }) !== undefined);
      expect(consumer.floorOf({ kind: "user", id: user.id })).toBe(1);
      expect(await floorRow("user", user.id)).toBe("1");

      // --- link 3: the old token is refused, and so is a handshake carrying it.
      expect(await auth.checkToken(oldToken)).toBeNull();
      const rejected = await new Promise<string>((resolve) => {
        const late = ioc(`http://127.0.0.1:${port}`, { auth: { token: oldToken }, transports: ["websocket"] });
        clients.push(late);
        late.once("connect_error", (err: Error) => resolve(err.message));
        late.once("connect", () => resolve("connected"));
      });
      expect(rejected).toBe("unauthorized");

      // --- link 4: the socket that was already connected is told why, then dropped.
      const reason = await revoked;
      expect(reason).toMatchObject({ type: "authorization.revoked", principalId: user.id, epoch: 1, reason: "share.revoked" });
      await dropped;
      expect(client.connected).toBe(false);

      // --- the control: a token minted at the new epoch is still good, so the three
      // rejections above are about the epoch and not about a broken verifier.
      expect(await auth.checkToken(await apiToken(key, user.id, 1))).toEqual({ kind: "user", id: user.id, aze: 1 });
      // ...and an unrelated principal is untouched: a floor must not be global.
      expect(await auth.checkToken(await apiToken(key, "u-bystander", 0))).toEqual({
        kind: "user",
        id: "u-bystander",
        aze: 0,
      });
    }, 60_000);

    /** The same for an uplink, which lives in `uplink:<machineId>` rather than `user:<id>`. */
    it("drops a machine uplink when its own epoch is bumped", async () => {
      const store = new InMemoryRelayStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const machine = await store.createMachine("pk-machine", "box", owner.id);

      const consumer = await consumerFor();
      const auth = new RelayAuth(SECRET, 3600, 60_000, { epochFloor: consumer.floor });

      httpServer = createServer();
      io = new Server(httpServer);
      attachLive(io, {
        store,
        auth,
        online: new Set(),
        advertisements: new Map(),
        presence: new InMemoryPresenceTracker(),
      });
      consumer.revocationHandler = (event) =>
        disconnectPrincipal(io, { kind: event.principalKind, id: event.principalId }, event.epoch, event);
      await new Promise<void>((resolve) => httpServer.listen(0, resolve));
      port = (httpServer.address() as { port: number }).port;

      const uplink = ioc(`http://127.0.0.1:${port}`, {
        auth: { token: await auth.issueToken({ kind: "machine", id: machine.id }) },
        transports: ["websocket"],
      });
      clients.push(uplink);
      await new Promise<void>((resolve) => uplink.once("connect", () => resolve()));
      const dropped = new Promise<void>((resolve) => uplink.once("disconnect", () => resolve()));

      await bumpEpoch(prisma, { kind: "machine", id: machine.id }, "deleted");
      await drainUntil(consumer, () => consumer.floorOf({ kind: "machine", id: machine.id }) !== undefined);
      await dropped;
      expect(uplink.connected).toBe(false);
    }, 60_000);

    /**
     * The other side of the disconnect, and the one a "drop everything in the room" implementation
     * gets wrong.
     *
     * A floor is learned by polling, so there is a real window between `cadre-api` committing a
     * bump and this relay reading it — and a client can reconnect inside that window with a
     * **new** token at the **new** epoch. Dropping the whole room would kick a connection that
     * is entitled to be there, on every revocation, for every principal who reconnected
     * promptly. So the disconnect applies `checkToken`'s own predicate to the epoch each socket
     * authenticated with.
     */
    it("leaves a socket that already reconnected at the new epoch alone", async () => {
      const key = await edKeypair();
      const store = new InMemoryRelayStore();
      const user = await store.createUser("pk-fast", "Fast");

      const consumer = await consumerFor();
      const auth = new RelayAuth(SECRET, 3600, 60_000, {
        jwks: jwksFor(key),
        issuer: ISSUER,
        epochFloor: consumer.floor,
      });

      httpServer = createServer();
      io = new Server(httpServer);
      attachLive(io, {
        store,
        auth,
        online: new Set(),
        advertisements: new Map(),
        presence: new InMemoryPresenceTracker(),
      });
      consumer.revocationHandler = (event) =>
        disconnectPrincipal(io, { kind: event.principalKind, id: event.principalId }, event.epoch, event);
      await new Promise<void>((resolve) => httpServer.listen(0, resolve));
      port = (httpServer.address() as { port: number }).port;

      const stale = ioc(`http://127.0.0.1:${port}`, {
        auth: { token: await apiToken(key, user.id, 0) },
        transports: ["websocket"],
      });
      clients.push(stale);
      await new Promise<void>((resolve) => stale.once("connect", () => resolve()));

      // The bump commits, and the client reconnects with a token at the new epoch *before* this
      // relay has read the event.
      await bumpEpoch(prisma, { kind: "user", id: user.id });
      const fresh = ioc(`http://127.0.0.1:${port}`, {
        auth: { token: await apiToken(key, user.id, 1) },
        transports: ["websocket"],
        forceNew: true,
      });
      clients.push(fresh);
      await new Promise<void>((resolve) => fresh.once("connect", () => resolve()));

      const staleDropped = new Promise<void>((resolve) => stale.once("disconnect", () => resolve()));
      await drainUntil(consumer, () => consumer.floorOf({ kind: "user", id: user.id }) !== undefined);
      await staleDropped;

      expect(stale.connected).toBe(false);
      // Both sockets are in `user:<id>`. The one whose `aze` clears the new floor stays.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(fresh.connected).toBe(true);
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------
  // 2. The out-of-order-commit hazard
  // -------------------------------------------------------------------------------------

  describe("the out-of-order-commit hazard", () => {
    /**
     * The scenario from `lifecycle.TestAReaderNeverSkipsAnEventFromATransactionThatCommittedLate`,
     * run against this consumer.
     *
     * `BIGSERIAL` assigns at INSERT time, not at commit time. So:
     *
     *   1. Transaction A writes event A. It takes the lower `seq` and the lower `commit_id`,
     *      and does **not** commit.
     *   2. Transaction B writes event B and commits. B is visible; A is not.
     *   3. The consumer drains. This is the moment the hazard fires: a `WHERE seq > cursor`
     *      reader consumes B, persists B's sequence, and can never see A again.
     *   4. A commits, out of sequence order.
     *   5. The consumer drains again.
     *
     * The assertion is that A's revocation took effect. Not that step 3 returned nothing —
     * withholding is how *this* reader achieves it, and asserting the mechanism would fail a
     * correct reader built another way.
     */
    it("does not skip an event whose transaction committed late", async () => {
      const consumer = await consumerFor();

      let releaseA: () => void = () => undefined;
      const holdA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let seqA = 0n;
      const transactionA = prisma.$transaction(
        async (tx) => {
          seqA = (await bumpEpoch(tx, { kind: "machine", id: "m-late" })).seq;
          await holdA; // held open across steps 2 and 3
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      // Wait for A to have actually written, so it holds the lower sequence value.
      while (seqA === 0n) await new Promise((resolve) => setTimeout(resolve, 10));

      const bumpB = await prisma.$transaction(async (tx) => await bumpEpoch(tx, { kind: "machine", id: "m-early" }), {
        timeout: 30_000,
      });

      // The premise: A really did take the lower sequence, so a seq-only reader would have the
      // opportunity to skip it. Without this the test could pass for the wrong reason.
      expect(seqA, "A must hold the lower sequence value for this test to mean anything").toBeLessThan(bumpB.seq);

      // 3. The trap.
      await consumer.drain();

      // 4. A commits, out of sequence order.
      releaseA();
      await transactionA;

      // 5. Resume from the cursor stored at step 3. Both events, not just A's: A has the lower
      //    commit id, so a watermark that has passed A can still be withholding B if some third
      //    transaction opened between them and is still running. Waiting only for A would then
      //    assert on B before it was ever releasable.
      await drainUntil(
        consumer,
        () =>
          consumer.floorOf({ kind: "machine", id: "m-late" }) !== undefined &&
          consumer.floorOf({ kind: "machine", id: "m-early" }) !== undefined,
      );

      expect(
        consumer.floorOf({ kind: "machine", id: "m-late" }),
        `the consumer SKIPPED the event written first and committed last (seq ${seqA}), having consumed ` +
          `seq ${bumpB.seq} while it was still uncommitted and advanced its cursor past it. That machine's ` +
          "revocation can now never take effect. The read must filter by the commit-id watermark " +
          "(commit_id < pg_snapshot_xmin(pg_current_snapshot())), not by seq alone.",
      ).toBe(1);
      expect(consumer.floorOf({ kind: "machine", id: "m-early" })).toBe(1);
      // Both floors are durable, and the cursor is at or past both events.
      expect(await floorRow("machine", "m-late")).toBe("1");
      expect(await floorRow("machine", "m-early")).toBe("1");
    }, 60_000);

    /**
     * The hazard is a claim about Postgres, not about this file, so it is measured rather than
     * assumed — the same control Go's `TestSequenceOnlyReadingWouldSkipTheLateCommitter` runs.
     *
     * This subclass replaces only the watermark predicate with the naive `WHERE seq > cursor`.
     * If it ever stops skipping, Postgres has started assigning sequence values in commit order
     * and the watermark could be reconsidered. That is worth being told about.
     */
    it("would skip that event with a sequence-only read, which is why the watermark is there", async () => {
      class NaiveConsumer extends LifecycleOutboxConsumer {
        override async read(after: OutboxPosition, limit = 500): Promise<LifecycleEvent[]> {
          const rows = await prisma.$queryRawUnsafe<
            Array<{
              seq: string;
              commit_id: string;
              event_type: string;
              subject_kind: string;
              subject_id: string;
              reason: string;
              epoch: string | null;
            }>
          >(
            `SELECT seq::text AS seq, commit_id::text AS commit_id, event_type, subject_kind, subject_id,
                    reason, epoch::text AS epoch
               FROM ${TEST_SCHEMA}.lifecycle_event
              WHERE seq > $1::bigint
              ORDER BY seq
              LIMIT ${limit}`,
            after.seq.toString(),
          );
          return rows.map((row) => ({
            position: { commitId: BigInt(row.commit_id), seq: BigInt(row.seq) },
            type: row.event_type,
            subjectKind: row.subject_kind,
            subjectId: row.subject_id,
            reason: row.reason,
            ...(row.epoch === null ? {} : { epoch: BigInt(row.epoch) }),
          }));
        }
      }

      const naive = new NaiveConsumer({
        db: prisma,
        schema: TEST_SCHEMA,
        consumer: "naive@test",
        pollIntervalMs: 10,
        log: () => undefined,
      });
      await naive.hydrate();

      let releaseA: () => void = () => undefined;
      const holdA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let seqA = 0n;
      const transactionA = prisma.$transaction(
        async (tx) => {
          seqA = (await bumpEpoch(tx, { kind: "machine", id: "m-naive-late" })).seq;
          await holdA;
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      while (seqA === 0n) await new Promise((resolve) => setTimeout(resolve, 10));
      const bumpB = await prisma.$transaction(async (tx) => await bumpEpoch(tx, { kind: "machine", id: "m-naive-early" }), {
        timeout: 30_000,
      });
      expect(seqA).toBeLessThan(bumpB.seq);

      await naive.drain();
      // The naive reader consumed B while A was uncommitted, and its cursor is now past A.
      expect(naive.floorOf({ kind: "machine", id: "m-naive-early" })).toBe(1);
      expect(naive.floorOf({ kind: "machine", id: "m-naive-late" })).toBeUndefined();

      releaseA();
      await transactionA;

      await naive.drain();
      await naive.drain();
      expect(
        naive.floorOf({ kind: "machine", id: "m-naive-late" }),
        "a `WHERE seq > cursor` reader no longer skips the late committer; Postgres may have " +
          "started assigning sequence values in commit order, and the watermark could be reconsidered",
      ).toBeUndefined();
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------
  // 3. Idempotency
  // -------------------------------------------------------------------------------------

  it("changes nothing observable when the same events are replayed", async () => {
    const revocations: string[] = [];
    const consumer = await consumerFor({ onRevoke: (kind, id, epoch) => revocations.push(`${kind}:${id}@${epoch}`) });

    await bumpEpoch(prisma, { kind: "user", id: "u-replay" });
    await bumpEpoch(prisma, { kind: "user", id: "u-replay" });
    await bumpEpoch(prisma, { kind: "machine", id: "m-replay" });
    // A tombstone in the middle of the stream: it must be read past, not acted on, and must
    // not stop the cursor. Arrival order says nothing about tombstone state (a reap can precede
    // its own announcement), which is why nothing here infers any.
    await tombstone(prisma, { kind: "workspace", id: "w-replay" });

    await drainToEnd(consumer, () => consumer.floorOf({ kind: "machine", id: "m-replay" }) !== undefined);

    const after = {
      user: consumer.floorOf({ kind: "user", id: "u-replay" }),
      machine: consumer.floorOf({ kind: "machine", id: "m-replay" }),
      userRow: await floorRow("user", "u-replay"),
      machineRow: await floorRow("machine", "m-replay"),
      cursor: await cursorRow("cadre-relay@test"),
      revocations: [...revocations],
    };
    expect(after.user).toBe(2);
    expect(after.userRow).toBe("2");
    // The machine is revoked exactly once, and the user ends at the final floor. Not asserted as
    // an exact sequence: two bumps for one principal *within one batch* coalesce into a single
    // disconnect (the pending queue is keyed by principal), and whether they land in one batch
    // is the watermark's business, not this consumer's.
    expect(after.revocations.filter((entry) => entry.startsWith("machine:"))).toEqual(["machine:m-replay@1"]);
    expect(after.revocations.filter((entry) => entry.startsWith("user:")).at(-1)).toBe("user:u-replay@2");
    // The tombstone got no floor row of its own.
    expect(await floorRow("workspace", "w-replay")).toBeUndefined();

    // Redelivery, as a crash between the work and the cursor produces: rewind the persisted
    // cursor and let a freshly hydrated consumer of the same identity read it all again.
    await prisma.$executeRawUnsafe(`UPDATE "LifecycleOutboxCursor" SET "position" = '0:0' WHERE "consumer" = $1`,
      "cadre-relay@test");
    const replayed: string[] = [];
    const second = await consumerFor({ onRevoke: (kind, id, epoch) => replayed.push(`${kind}:${id}@${epoch}`) });
    expect(formatPosition(second.position())).toBe("0:0");
    await drainToEnd(second, () => positionBefore(OUTBOX_START, second.position()));

    expect(second.floorOf({ kind: "user", id: "u-replay" })).toBe(after.user);
    expect(second.floorOf({ kind: "machine", id: "m-replay" })).toBe(after.machine);
    expect(await floorRow("user", "u-replay")).toBe(after.userRow);
    expect(await floorRow("machine", "m-replay")).toBe(after.machineRow);
    expect(await cursorRow("cadre-relay@test")).toBe(after.cursor);
    // The observable difference redelivery could make is a spurious disconnect: by the time a
    // batch is replayed the principal may hold a *new* token at the new epoch, and dropping it
    // would be the consumer inventing a revocation. The floor did not rise, so nothing fired.
    expect(replayed).toEqual([]);
  }, 60_000);

  // -------------------------------------------------------------------------------------
  // 4. Cursor resumption
  // -------------------------------------------------------------------------------------

  it("resumes from the persisted cursor across a restart, and keeps the floor it learned", async () => {
    const first = await consumerFor();
    await bumpEpoch(prisma, { kind: "user", id: "u-resume" });
    await drainUntil(first, () => first.floorOf({ kind: "user", id: "u-resume" }) !== undefined);
    const stored = await cursorRow("cadre-relay@test");
    expect(stored).toBeDefined();
    first.stop();

    // Events written while the relay is down. A durable outbox exists precisely so these are
    // caught up rather than missed - which bare pub/sub could not do.
    await bumpEpoch(prisma, { kind: "user", id: "u-resume" });
    await bumpEpoch(prisma, { kind: "user", id: "u-late" });

    const restarted = await consumerFor();
    // Before it reads anything: the cursor came back, and so did the floor it had already
    // learned. If the floor lived only in memory, this would be undefined and every revocation
    // older than the cursor would have quietly lapsed at restart.
    expect(formatPosition(restarted.position())).toBe(stored);
    expect(restarted.floorOf({ kind: "user", id: "u-resume" })).toBe(1);
    // ...and hydration restores the floor as of the **cursor**, not as of now: the two bumps
    // written while it was down are not reflected yet. That is precisely why `server.ts` awaits
    // a drain before it listens - without that barrier the relay would spend its first poll
    // interval accepting tokens, and completing handshakes, that it is about to refuse.
    expect(restarted.floorOf({ kind: "user", id: "u-late" })).toBeUndefined();

    // It reads only what it had not seen: the two events after the cursor, and not the one it
    // already consumed. Polled rather than read once, because a single read is subject to the
    // cluster-wide watermark - an unrelated open transaction elsewhere on this instance
    // withholds a committed event, and asserting on one read would call that a missing event.
    let pending: string[] = [];
    const readDeadline = Date.now() + 25_000;
    do {
      pending = (await restarted.read(restarted.position())).map(
        (event) => `${event.subjectKind}:${event.subjectId}@${event.epoch}`,
      );
      if (pending.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } while (Date.now() < readDeadline);
    expect(pending).toEqual(["user:u-resume@2", "user:u-late@1"]);

    await drainUntil(restarted, () => restarted.floorOf({ kind: "user", id: "u-late" }) !== undefined);
    expect(restarted.floorOf({ kind: "user", id: "u-resume" })).toBe(2);
    expect(restarted.floorOf({ kind: "user", id: "u-late" })).toBe(1);
    expect(await cursorRow("cadre-relay@test")).not.toBe(stored);
  }, 60_000);

  it("gives each consumer identity its own cursor, so two relay nodes both see every event", async () => {
    const nodeA = await consumerFor({ consumer: "cadre-relay@node-a" });
    const nodeB = await consumerFor({ consumer: "cadre-relay@node-b" });
    await bumpEpoch(prisma, { kind: "user", id: "u-fanout" });

    await drainUntil(nodeA, () => nodeA.floorOf({ kind: "user", id: "u-fanout" }) !== undefined);
    // B has its own cursor, so A consuming the event did not consume it *for* B. A shared cursor
    // is what would leave B's live sockets surviving a revocation it never heard about.
    await drainUntil(nodeB, () => nodeB.floorOf({ kind: "user", id: "u-fanout" }) !== undefined);
    expect(nodeA.floorOf({ kind: "user", id: "u-fanout" })).toBe(1);
    expect(nodeB.floorOf({ kind: "user", id: "u-fanout" })).toBe(1);
    expect(await cursorRow("cadre-relay@node-a")).toBe(await cursorRow("cadre-relay@node-b"));
  }, 60_000);

  /**
   * A disconnect that fails must not be forgotten when the cursor moves past its event.
   *
   * The floor is durable by then, so the *token* is already refused - but §2.4 measured that
   * nothing revalidates a live socket, so a dropped disconnect is a session that keeps its
   * access indefinitely. Recomputing the rise on a later poll finds none (the floor is already
   * raised), so the retry has to be explicit.
   */
  it("retries a disconnect that failed, even after the cursor has moved past its event", async () => {
    let failing = true;
    const attempts: string[] = [];
    const consumer = await consumerFor();
    consumer.revocationHandler = (event) => {
      attempts.push(`${event.principalId}@${event.epoch}`);
      if (failing) throw new Error("socket.io is unreachable");
      return 1;
    };

    await bumpEpoch(prisma, { kind: "user", id: "u-retry" });
    await drainUntil(consumer, () => consumer.floorOf({ kind: "user", id: "u-retry" }) !== undefined);
    // The floor is in force and the cursor has advanced, even though nothing was dropped.
    expect(attempts).toEqual(["u-retry@1"]);
    expect(await floorRow("user", "u-retry")).toBe("1");
    const movedOn = await cursorRow("cadre-relay@test");
    expect(movedOn).toBeDefined();
    expect(movedOn).not.toBe("0:0");

    // A later poll with nothing new to read still owes the disconnect, and pays it.
    failing = false;
    await consumer.drain();
    expect(attempts).toEqual(["u-retry@1", "u-retry@1"]);
    // ...once. A satisfied debt is not retried forever.
    await consumer.drain();
    expect(attempts).toEqual(["u-retry@1", "u-retry@1"]);
  }, 60_000);

  /**
   * The floor is shared between relay processes and is a monotone maximum, so a node whose
   * stream position is behind must not install the lower number it just read over the higher
   * one the table already holds - it would spend the gap accepting tokens the durable floor
   * refuses.
   */
  it("installs the durable floor, not the epoch the event happened to carry", async () => {
    // This node hydrates with an empty floor...
    const consumer = await consumerFor({ consumer: "cadre-relay@behind" });
    // ...and only then does another node, further ahead in the same stream, record epoch 5.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "AuthorizationFloor" ("principalKind", "principalId", "epoch", "updatedAt")
       VALUES ('user', 'u-ahead', 5, now())`,
    );
    // This node's own stream has only reached epoch 1, so it applies an event carrying 1 to a
    // row that already says 5. Taking the event's number would leave it accepting `aze` 1-4.
    await bumpEpoch(prisma, { kind: "user", id: "u-ahead" });
    await drainUntil(consumer, () => consumer.floorOf({ kind: "user", id: "u-ahead" }) !== undefined);

    expect(consumer.floorOf({ kind: "user", id: "u-ahead" })).toBe(5);
    expect(await floorRow("user", "u-ahead")).toBe("5");
  }, 60_000);

  // -------------------------------------------------------------------------------------
  // Dormancy against a database where cadre-api has not migrated
  // -------------------------------------------------------------------------------------

  it("reports the outbox as absent when the schema or the table is not there", async () => {
    expect(await outboxIsPresent(prisma, TEST_SCHEMA)).toBe(true);
    expect(await outboxIsPresent(prisma, "api_never_migrated_test")).toBe(false);
    // `public` exists but holds no outbox: absence of the *table* is what matters.
    expect(await outboxIsPresent(prisma, "public")).toBe(false);
  });
});
