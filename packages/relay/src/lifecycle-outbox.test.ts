import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { PrismaClient } from "@prisma/client";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTVerifyGetKey, type KeyLike } from "jose";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TOKEN_AUDIENCE, NO_EPOCH_FLOOR, RelayAuth } from "./auth.js";
import {
  LifecycleOutboxConsumer,
  MAX_PENDING_DISCONNECTS,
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
// Scripted-database cases
//
// These pin the consumer's *reactions to what the database says* — a malformed floor row, an
// epoch bump the schema should never have permitted, a backlog larger than a double can count.
// None of them is reachable through `internal/lifecycle` and the DDL it ships, which is exactly
// why they are scripted rather than inserted: the question is not "can this row exist today",
// it is "if one ever does — a relaxed CHECK, a restore, a psql session during an incident —
// does the relay fail closed or fail open". A guard that is only correct while the constraint
// that makes it unreachable stays in place is a guard with a hidden dependency.
// ---------------------------------------------------------------------------------------

interface ScriptedEventRow {
  seq: string;
  commit_id: string;
  event_type: string;
  subject_kind: string;
  subject_id: string;
  reason: string;
  epoch: string | null;
}

interface ScriptedFloorRow {
  principalKind: string | null;
  principalId: string | null;
  epoch: string | null;
}

/**
 * What the hydrate query projects for a row of `AuthorizationFloor` that really exists: the
 * marker is a constant inside the joined subquery, so it is non-NULL on every real row however
 * unreadable the rest of it is, and NULL only on rows the FULL OUTER JOIN invented.
 */
const realFloorRow = (row: ScriptedFloorRow): ScriptedFloorRow & { present: boolean } => ({ ...row, present: true });

const bumpRow = (seq: string, subjectId: string, epoch: string | null): ScriptedEventRow => ({
  seq,
  commit_id: "300",
  event_type: "authorization.epoch.bumped",
  subject_kind: "user",
  subject_id: subjectId,
  reason: "share.revoked",
  epoch,
});

/**
 * A database that answers the four statements this consumer issues, from a script.
 *
 * Dispatch is on the statement text because that is the only handle the {@link OutboxDatabase}
 * seam offers — and it is checked against the real statements rather than a paraphrase, so a
 * rewritten query fails these cases loudly instead of silently matching nothing.
 */
const scriptedDb = (script: {
  events?: ScriptedEventRow[];
  floors?: ScriptedFloorRow[];
  cursor?: string;
  counts?: { ready: bigint; withheld: bigint };
  failReads?: () => boolean;
}): { db: OutboxDatabase; state: { cursor?: string; cursorWrites: string[] } } => {
  const state: { cursor?: string; cursorWrites: string[] } = { cursor: script.cursor, cursorWrites: [] };
  const floors = new Map<string, bigint>();

  const writeCursor = (wanted: string, monotonic: boolean): string => {
    state.cursorWrites.push(wanted);
    if (!monotonic || state.cursor === undefined || positionBefore(parsePosition(state.cursor), parsePosition(wanted))) {
      state.cursor = wanted;
    }
    return state.cursor;
  };

  const db: OutboxDatabase = {
    $queryRawUnsafe: async <T = unknown,>(query: string, ...values: unknown[]): Promise<T> => {
      if (query.includes('FROM (SELECT "position"')) {
        const rows = script.floors ?? [];
        if (rows.length === 0) {
          // What the FULL OUTER JOIN yields for a cursor row with an empty floor table: every
          // column of the floor side NULL, including the presence marker.
          return (
            state.cursor === undefined
              ? []
              : [{ principalKind: null, principalId: null, epoch: null, present: null, position: state.cursor }]
          ) as T;
        }
        return rows.map((row, index) => ({
          ...realFloorRow(row),
          position: index === 0 ? (state.cursor ?? null) : null,
        })) as T;
      }
      if (query.includes("WITH mark AS")) {
        return [{ ready: script.counts?.ready ?? 0n, withheld: script.counts?.withheld ?? 0n, oldest: 0 }] as T;
      }
      if (query.includes("pg_snapshot_xmin")) {
        if (script.failReads?.()) throw new Error("connection reset by peer");
        const after = { commitId: BigInt(values[0] as string), seq: BigInt(values[1] as string) };
        return (script.events ?? []).filter((row) =>
          positionBefore(after, { commitId: BigInt(row.commit_id), seq: BigInt(row.seq) }),
        ) as T;
      }
      if (query.includes('INSERT INTO "AuthorizationFloor"')) {
        const key = `${values[0] as string}:${values[1] as string}`;
        const incoming = BigInt(values[2] as string);
        const held = floors.get(key);
        const next = held !== undefined && held > incoming ? held : incoming;
        floors.set(key, next);
        return [{ epoch: next.toString() }] as T;
      }
      if (query.includes('INSERT INTO "LifecycleOutboxCursor"')) {
        // The monotonic write, once it exists: it returns what the row ended up holding.
        return [{ position: writeCursor(values[1] as string, true) }] as T;
      }
      throw new Error(`scripted database: unexpected query ${query}`);
    },
    $executeRawUnsafe: async (query: string, ...values: unknown[]): Promise<number> => {
      if (query.includes('INSERT INTO "LifecycleOutboxCursor"')) {
        // Today's unconditional upsert.
        writeCursor(values[1] as string, false);
        return 1;
      }
      throw new Error(`scripted database: unexpected statement ${query}`);
    },
  };
  return { db, state };
};

const scriptedConsumer = (
  db: OutboxDatabase,
  overrides: Partial<{
    log: (line: string) => void;
    readLimit: number;
    staleAfterMs: number;
    pollIntervalMs: number;
    monotonicNow: () => number;
    consumer: string;
  }> = {},
): LifecycleOutboxConsumer =>
  new LifecycleOutboxConsumer({
    db,
    schema: "api",
    consumer: overrides.consumer ?? "cadre-relay@scripted",
    pollIntervalMs: overrides.pollIntervalMs ?? 10,
    log: overrides.log ?? (() => undefined),
    ...(overrides.readLimit === undefined ? {} : { readLimit: overrides.readLimit }),
    ...(overrides.staleAfterMs === undefined ? {} : { staleAfterMs: overrides.staleAfterMs }),
    ...(overrides.monotonicNow === undefined ? {} : { monotonicNow: overrides.monotonicNow }),
  });

describe("hydrating the durable floor", () => {
  /**
   * Review finding 9. `AuthorizationFloor` declares all three columns NOT NULL, so this row
   * cannot exist through Prisma — but the loop that skips it cannot tell a malformed row from
   * the join padding, and skipping is the **fail-open** reading: the principal it names ends up
   * with no floor, so every token it was revoked from verifies again. The stated rule is the
   * other way round (`auth.ts`: "a floor that is not a number is a broken store, not 'no
   * revocations'"), and this is the one place that rule was not applied.
   */
  it("refuses a floor row it cannot read, instead of reading it as 'nothing was revoked'", async () => {
    const { db } = scriptedDb({
      cursor: "7:1",
      floors: [
        { principalKind: "user", principalId: "u-readable", epoch: "3" },
        { principalKind: "user", principalId: "u-unreadable", epoch: null },
      ],
    });
    const consumer = scriptedConsumer(db);

    await expect(
      consumer.hydrate(),
      "a floor row with a NULL epoch was skipped rather than refused. The principal it names now " +
        "has no floor at all on this node, so every token its revocation was supposed to refuse " +
        "verifies again - an unusable floor must reject, not read as absence of revocation.",
    ).rejects.toThrow(/floor/i);

    // ...and the relay stays fail-closed behind it: an unhydrated floor refuses to answer at all.
    await expect(consumer.floor.floorFor({ kind: "user", id: "u-readable" })).rejects.toThrow(/hydrated/);
  });

  it("refuses a floor row missing its principal, for the same reason", async () => {
    const { db } = scriptedDb({
      cursor: "7:1",
      floors: [{ principalKind: null, principalId: "u-orphan", epoch: "3" }],
    });
    await expect(scriptedConsumer(db).hydrate()).rejects.toThrow(/floor/i);
  });

  /**
   * The case that makes "count the NULL columns" the wrong test, raised by the Codex pass on
   * this fix: a floor row whose every column is unreadable projects exactly what the FULL OUTER
   * JOIN's padding projects, and the two want opposite answers. So the query carries a presence
   * marker from inside the joined subquery, and the loop reads that instead of guessing.
   */
  it("refuses a floor row that is entirely unreadable, which padding is not", async () => {
    const { db } = scriptedDb({
      cursor: "7:1",
      floors: [{ principalKind: null, principalId: null, epoch: null }],
    });
    await expect(
      scriptedConsumer(db).hydrate(),
      "a floor row with every column NULL was mistaken for the join's own padding and skipped",
    ).rejects.toThrow(/floor/i);
  });

  /**
   * The negative control the finding turns on: the padding of a cursor row against an empty
   * floor table is the ordinary state of a fresh deployment. Refusing *that* would make the
   * consumer unable to start.
   */
  it("still reads an empty floor table as an empty floor", async () => {
    const { db } = scriptedDb({ cursor: "7:1", floors: [] });
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();
    expect(formatPosition(consumer.position())).toBe("7:1");
    expect(consumer.floorOf({ kind: "user", id: "u-nobody" })).toBeUndefined();
  });

  /**
   * Round-3 finding 1, and the assertion really is on the *message*, because the message was the
   * defect: the refusal above fails closed correctly, and then tells the operator to delete the
   * row because "it can be rebuilt from the outbox stream". It cannot, once the cursor is past
   * the bump that wrote it. `user:42` is bumped at 100:7, the cursor reaches 500:2, the row goes
   * unreadable; an operator who follows the message deletes the row, hydration then succeeds,
   * resumes at 500:2 and never replays 100:7 - and every token the revocation was supposed to
   * refuse verifies again. Guidance that reopens the fail-open the code just closed is worse
   * than no guidance, because it carries the code's authority.
   */
  it("does not offer a recovery that reopens the fail-open the refusal just closed", async () => {
    const { db } = scriptedDb({
      // The cursor is far past the bump that wrote this floor: replay will not revisit it.
      cursor: "500:2",
      floors: [{ principalKind: "user", principalId: "u-42", epoch: null }],
    });

    const message = await scriptedConsumer(db)
      .hydrate()
      .then(
        () => "",
        (err: unknown) => String(err),
      );
    expect(message).not.toBe("");

    expect(
      message,
      "the refusal claims the floor row can be rebuilt from the outbox stream. It cannot once the " +
        "cursor is past the event that wrote it - nothing re-reads a position the cursor has passed.",
    ).not.toMatch(/rebuilt from the outbox stream/i);
    expect(
      message,
      "the refusal offers deletion as a standalone remedy. Deleting the row past its bump leaves " +
        "the principal with no floor at all, which is the fail-open this refusal exists to prevent.",
    ).not.toMatch(/repair or delete/i);

    // What a safe recovery actually is: the authoritative epoch on the Go side, or a cursor
    // rewind that makes the replay the message currently assumes real.
    expect(message, "the refusal does not name the authoritative source of the epoch").toMatch(
      /authorization_epoch/,
    );
    expect(message, "the refusal does not mention rewinding the cursor").toMatch(/LifecycleOutboxCursor/);
    expect(message).toMatch(/replay/i);
  });

  /**
   * Round-3 finding 4. `hydrate()` never reset `hydrated`, so its own comment - "`hydrated` stays
   * false either way, which is what actually keeps `floorFor` failing closed" - was true only of
   * the first call. A second call that fails left `hydrated === true` with the floors from the
   * first still installed, so the seam that is supposed to fail closed would keep answering from
   * a snapshot it has just failed to refresh. No production path rehydrates today; this pins the
   * posture before one does.
   */
  it("stops answering from a stale floor when a later hydration fails", async () => {
    const { db } = scriptedDb({
      cursor: "7:1",
      floors: [{ principalKind: "user", principalId: "u-rehydrated", epoch: "3" }],
    });
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();
    expect(await consumer.floor.floorFor({ kind: "user", id: "u-rehydrated" })).toBe(3);

    const working = db.$queryRawUnsafe.bind(db);
    db.$queryRawUnsafe = (async <T,>(query: string, ...values: unknown[]): Promise<T> => {
      if (query.includes('FROM (SELECT "position"')) throw new Error("connection reset by peer");
      return await working<T>(query, ...values);
    }) as OutboxDatabase["$queryRawUnsafe"];

    await expect(consumer.hydrate()).rejects.toThrow(/connection reset/);
    await expect(
      consumer.floor.floorFor({ kind: "user", id: "u-rehydrated" }),
      "a failed rehydration left the previous floor in force and `hydrated` true, so the seam that " +
        "is documented to fail closed answers from a snapshot it could not refresh",
    ).rejects.toThrow(/hydrated/);
  });

  /**
   * The Codex pass on the finding-4 fix: "re-entrant" is a claim about *concurrent* calls too,
   * and clearing a boolean on entry does not make one. Two hydrations in flight each read their
   * own snapshot, and whichever *finishes* last installs - so a slow one that read an older
   * table can overwrite a newer floor with a lower one, which is the fail-open direction. The
   * install is therefore fenced by a generation, and a superseded hydration installs nothing.
   */
  it("does not let a slow hydration install a snapshot a newer one has replaced", async () => {
    const floors: ScriptedFloorRow[] = [{ principalKind: "user", principalId: "u-raced", epoch: "1" }];
    const { db } = scriptedDb({ cursor: "7:1", floors });
    const consumer = scriptedConsumer(db);

    let releaseSlow!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let reads = 0;
    const original = db.$queryRawUnsafe.bind(db);
    db.$queryRawUnsafe = (async <T,>(query: string, ...values: unknown[]): Promise<T> => {
      if (!query.includes('FROM (SELECT "position"')) return await original<T>(query, ...values);
      const mine = (reads += 1);
      // The snapshot is taken now; only the *return* is held, which is where the two calls
      // overlap on a real connection pool.
      const rows = await original<T>(query, ...values);
      if (mine === 1) await held;
      return rows;
    }) as OutboxDatabase["$queryRawUnsafe"];

    const slow = consumer.hydrate();
    // The floor rises in the table while the first hydration is still in flight, and a second
    // hydration reads and installs the new value.
    floors[0] = { principalKind: "user", principalId: "u-raced", epoch: "9" };
    await consumer.hydrate();
    expect(consumer.floorOf({ kind: "user", id: "u-raced" })).toBe(9);

    releaseSlow();
    await slow;
    expect(
      consumer.floorOf({ kind: "user", id: "u-raced" }),
      "a hydration that started earlier finished later and installed its stale snapshot, lowering " +
        "a floor that had already been raised - every token between the two epochs verifies again",
    ).toBe(9);
  });
});

describe("an epoch bump the consumer cannot act on", () => {
  /**
   * Review finding 5. `lifecycle_event_bump_has_epoch` and `lifecycle_event_epoch_positive`
   * make this row unreachable through the migration `cadre-api` ships today — which is an
   * argument about the *schema*, not about this consumer, and it expires the moment a future
   * migration relaxes a constraint, a restore loads data around one, or an incident repair
   * drops one. The consumer's own behaviour is what is tested here.
   *
   * Logging and continuing is the wrong default whatever the odds: the cursor moves past an
   * `authorization.epoch.bumped` the relay could not interpret, and that revocation can then
   * never take effect on this node - it will not be re-read. Failing the batch leaves the
   * cursor where it is, so the event is still there to be repaired and replayed; the cost is a
   * stalled stream, which `status()` and `/health` now surface (finding 4).
   */
  it("stops rather than advancing its cursor past a revocation it could not interpret", async () => {
    const { db, state } = scriptedDb({
      events: [bumpRow("1", "u-before", "1"), bumpRow("2", "u-unreadable", null), bumpRow("3", "u-after", "4")],
    });
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();

    await expect(
      consumer.drain(),
      "the consumer logged an uninterpretable authorization.epoch.bumped and carried on. Its " +
        "cursor is now past that event, so the revocation it announced can never take effect " +
        "on this node: nothing re-reads a position the cursor has passed.",
    ).rejects.toThrow(/epoch/i);

    expect(consumer.position(), "the cursor advanced past the event it could not act on").toEqual(OUTBOX_START);
    expect(state.cursorWrites).toEqual([]);
    // The events before it did apply, which is what makes the retry a redelivery rather than a
    // restart - and redelivery is already proven invisible.
    expect(consumer.floorOf({ kind: "user", id: "u-before" })).toBe(1);
    // The one after it did not: the batch stopped where it could no longer be trusted.
    expect(consumer.floorOf({ kind: "user", id: "u-after" })).toBeUndefined();
  });

  it("still reads past event types it does not recognise, which is the additive-evolution rule", async () => {
    const { db, state } = scriptedDb({
      events: [
        { ...bumpRow("1", "u-known", "1") },
        { ...bumpRow("2", "w-unknown", null), event_type: "resource.hibernated", subject_kind: "workspace" },
        { ...bumpRow("3", "u-later", "2") },
      ],
    });
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();
    await consumer.drain();
    expect(consumer.floorOf({ kind: "user", id: "u-known" })).toBe(1);
    expect(consumer.floorOf({ kind: "user", id: "u-later" })).toBe(2);
    expect(state.cursor).toBe("300:3");
  });
});

describe("the disconnects the consumer owes", () => {
  const revocations = (count: number): ScriptedEventRow[] =>
    Array.from({ length: count }, (_unused, index) => bumpRow(String(index + 1), `u-owed-${index}`, "1"));

  /**
   * Review finding 8. `pending` is keyed by principal, so it is bounded by the number of
   * distinct principals revoked while the handler is broken - which is not a bound, it is the
   * size of the user table. An unbounded map on a permanently failing handler is an OOM, and an
   * OOM drops *every* socket including the ones already served.
   *
   * The bound is therefore a lesser evil chosen deliberately: over the cap, the oldest debt is
   * evicted and named in the log. It is a fail-open for that one principal's live socket - its
   * *token* is still refused, because the floor is durable and was written before the queue was
   * ever touched.
   */
  it("bounds what it queues, and names the debt it gives up on", async () => {
    const lines: string[] = [];
    const { db } = scriptedDb({ events: revocations(MAX_PENDING_DISCONNECTS + 5) });
    const consumer = scriptedConsumer(db, { log: (line) => lines.push(line) });
    consumer.revocationHandler = () => {
      throw new Error("socket.io is unreachable");
    };
    await consumer.hydrate();
    await consumer.drain();

    expect(
      consumer.status().pendingDisconnects,
      "the queue of owed disconnects grows without bound while the handler is broken",
    ).toBe(MAX_PENDING_DISCONNECTS);
    expect(lines.join("\n")).toMatch(/u-owed-0/);
  });

  /**
   * The other half of finding 8: a handler that fails forever must not be called once per poll
   * forever. Backoff starts only after several consecutive total failures, because a *single*
   * failure retrying immediately is what the "retries a disconnect that failed" case relies on.
   */
  it("backs off a handler that keeps failing, but retries a single failure at once", async () => {
    const { db } = scriptedDb({ events: revocations(1) });
    let attempts = 0;
    let failing = true;
    const consumer = scriptedConsumer(db);
    consumer.revocationHandler = () => {
      attempts += 1;
      if (failing) throw new Error("socket.io is unreachable");
      return 1;
    };
    await consumer.hydrate();

    // One failure, then success on the very next poll: no backoff in the way.
    await consumer.drain();
    expect(attempts).toBe(1);
    failing = false;
    await consumer.drain();
    expect(attempts).toBe(2);

    // Now a handler that never recovers. After a few consecutive total failures the retries
    // stop landing on every poll.
    failing = true;
    const { db: second } = scriptedDb({ events: revocations(1).map((row) => ({ ...row, subject_id: "u-hopeless" })) });
    const stubborn = scriptedConsumer(second);
    let stubbornAttempts = 0;
    stubborn.revocationHandler = () => {
      stubbornAttempts += 1;
      throw new Error("socket.io is unreachable");
    };
    await stubborn.hydrate();
    for (let poll = 0; poll < 12; poll += 1) await stubborn.drain();
    expect(
      stubbornAttempts,
      "a permanently failing handler was called on every single poll; nothing backs off",
    ).toBeLessThan(12);
    expect(stubbornAttempts).toBeGreaterThan(0);
  });
});

describe("the consumer's own observability", () => {
  /**
   * Review finding 4. Failing closed on a poll outage would turn a Postgres blip into a total
   * authorization outage, so the stall stays - the floors already learned remain in force, which
   * is the fail-*safe* direction. What was missing is that nothing said the stream had stopped:
   * an idle stream and a dead one both read as "no events".
   */
  it("reports when its last successful poll was, so a stalled stream is visible", async () => {
    let broken = false;
    const { db } = scriptedDb({ events: [bumpRow("1", "u-observed", "1")], failReads: () => broken });
    const clock = { now: 5_000 };
    const consumer = scriptedConsumer(db, { staleAfterMs: 60_000, monotonicNow: () => clock.now });
    await consumer.hydrate();

    expect(consumer.status().lastSuccessfulPollAt).toBeUndefined();
    await consumer.drain();
    const healthy = consumer.status();
    // Reported in wall-clock millis, because that is what an operator correlates with their own
    // logs - while the window below is measured on the monotonic clock. See finding 3.
    expect(healthy.lastSuccessfulPollAt).toBeTypeOf("number");
    expect(healthy.lastSuccessfulPollAt!).toBeGreaterThan(1_600_000_000_000);
    expect(healthy.stale).toBe(false);

    // A failing poll does not move the mark, and past the budget the status says so.
    broken = true;
    await expect(consumer.drain()).rejects.toThrow();
    expect(consumer.status().lastSuccessfulPollAt).toBe(healthy.lastSuccessfulPollAt);
    expect(consumer.status(clock.now + 59_000).stale).toBe(false);
    expect(
      consumer.status(clock.now + 61_000).stale,
      "a consumer that has not completed a poll for longer than its budget still reports healthy",
    ).toBe(true);
  });

  /**
   * Review finding 11. `count(*)` is `bigint`; `Number()` on it rounds above 2^53. A backlog
   * that large is absurd, but the conversion is the only thing standing between an exact number
   * and a silently wrong one, and it costs nothing to not do it.
   */
  it("counts the backlog without rounding it", async () => {
    const { db } = scriptedDb({ counts: { ready: 9_007_199_254_740_993n, withheld: 9_007_199_254_740_995n } });
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();
    const lag = await consumer.lag();
    expect(lag.ready).toBe(9_007_199_254_740_993n);
    expect(lag.withheld).toBe(9_007_199_254_740_995n);
  });

  /**
   * The other half of the same point, raised by the Codex pass: a driver that hands back a
   * `number` has already rounded, and `BigInt()` on it would mint an exact-looking value holding
   * the wrong count. Refused rather than converted - a wrong number wearing an exact type is
   * worse than no number.
   */
  it("refuses a count a driver has already rounded rather than dressing it up as exact", async () => {
    const { db } = scriptedDb({});
    const consumer = scriptedConsumer(db);
    await consumer.hydrate();
    // Prisma returns BigInt for int8; this is what a different driver would produce.
    const rounded = Number("9007199254740993") as unknown as bigint;
    const original = db.$queryRawUnsafe.bind(db);
    db.$queryRawUnsafe = (async <T,>(query: string, ...values: unknown[]): Promise<T> =>
      query.includes("WITH mark AS")
        ? ([{ ready: rounded, withheld: 0n, oldest: 0 }] as T)
        : await original<T>(query, ...values)) as OutboxDatabase["$queryRawUnsafe"];
    await expect(consumer.lag()).rejects.toThrow(/exact integer/);
  });

  /**
   * The Codex pass on the finding-3 fix. `stale` is documented as "neither a poll nor hydration
   * has succeeded within the staleness budget", and the code read the poll mark with hydration
   * only as a *fallback* - so once any poll had completed, a later successful hydration could not
   * clear the alarm. A hydration reads the floor and the cursor in one snapshot, which is exactly
   * the "this node has read the stream's state" event the budget is about; the two marks are a
   * maximum, not a precedence.
   */
  it("counts a successful rehydration as a fresh read, which is what the status contract claims", async () => {
    const clock = { now: 1_000 };
    const { db } = scriptedDb({ cursor: "7:1", floors: [] });
    const consumer = scriptedConsumer(db, { staleAfterMs: 60_000, monotonicNow: () => clock.now });
    await consumer.hydrate();
    await consumer.drain();

    clock.now += 61_000;
    expect(consumer.status().stale).toBe(true);

    clock.now += 1_000;
    await consumer.hydrate();
    expect(
      consumer.status().stale,
      "a hydration that just re-read the floor and the cursor left the consumer reported as stale, " +
        "because the poll mark took precedence over the newer one",
    ).toBe(false);
  });

  /**
   * Round-3 finding 2. The cursor write detects one thing and one thing only: a write of ours
   * that came back holding a *higher* position. That is not "another process is consuming right
   * now", in either direction.
   *
   *   - False negative: two processes hydrated at the same cursor and consuming the same batch
   *     both write the same canonical position, so both see their own text come back and neither
   *     notices the other. They can run like that indefinitely.
   *   - Sticky: nothing clears the flag when the other process leaves, so the state outlives the
   *     condition a name like "competing writer" would promise.
   *
   * Neither is fixed by a better detector short of an owner and a fencing token on the row, which
   * this design deliberately does not take (see the file header on advisory locks). So the state
   * is named for what it actually observes, and this case pins both edges so the name cannot
   * drift back into a claim about the present.
   */
  it("reports an overtaking write it observed, not a competitor it is watching", async () => {
    const events: ScriptedEventRow[] = [bumpRow("1", "u-shared-a", "1")];
    const { db, state } = scriptedDb({ events });
    const first = scriptedConsumer(db, { consumer: "cadre-relay@shared" });
    const second = scriptedConsumer(db, { consumer: "cadre-relay@shared" });
    await first.hydrate();
    await second.hydrate();

    // Both consume the same event and write the same position. Nothing is overtaken, so nothing
    // is flagged - and two processes really are sharing one identity.
    await first.drain();
    await second.drain();
    expect(state.cursor).toBe("300:1");
    expect(first.status().cursorOvertaken).toBe(false);
    expect(
      second.status().cursorOvertaken,
      "a second process on the same identity was detected while it was writing equal positions - " +
        "which this detector cannot see, so the state must not be named as if it could",
    ).toBe(false);

    // Now the other process runs ahead, and our write does not take. That is what is detectable.
    state.cursor = "900:1";
    events.push(bumpRow("2", "u-shared-b", "1"));
    await second.drain();
    expect(second.status().cursorOvertaken, "an overtaken cursor write was not reported at all").toBe(true);

    // And it stays reported once the row is back under this process's control: the flag records
    // an observation, not a live condition. Deliberate - the durable cursor carried a position
    // this process never consumed to, and that is not undone by the other process exiting.
    state.cursor = "300:2";
    events.push(bumpRow("3", "u-shared-c", "1"));
    await second.drain();
    expect(state.cursor).toBe("300:3");
    expect(
      second.status().cursorOvertaken,
      "the observation was cleared by a later successful write, so the operator loses the only " +
        "record that this identity was shared",
    ).toBe(true);
  });

  /**
   * Round-3 finding 3. Both elapsed-time decisions in this class were `Date.now()` arithmetic,
   * and a wall clock steps backwards: an NTP correction, a VM restored from a snapshot, an
   * operator fixing a drifted host. Backwards, `now - lastKnownGood` goes negative, so a dead
   * consumer reports healthy until the clock catches up; and a backoff deadline stamped before
   * the step expires by the size of the step rather than by its own delay. Reporting keeps epoch
   * millis - an operator needs a wall-clock timestamp - but the *ages* come off a monotonic
   * source.
   */
  it("measures staleness and backoff on a clock that cannot run backwards", async () => {
    const clock = { now: 10_000 };
    const { db } = scriptedDb({ events: [bumpRow("1", "u-clock", "1")] });
    let attempts = 0;
    const consumer = scriptedConsumer(db, {
      staleAfterMs: 60_000,
      // Large enough that the armed backoff is the 60s ceiling, so nothing about this case
      // depends on how long it takes to run.
      pollIntervalMs: 60_000,
      monotonicNow: () => clock.now,
    });
    consumer.revocationHandler = () => {
      attempts += 1;
      throw new Error("socket.io is unreachable");
    };
    await consumer.hydrate();
    // Three consecutive total failures is what arms the deferral.
    for (let poll = 0; poll < 3; poll += 1) await consumer.drain();
    const armed = attempts;
    expect(armed).toBe(3);

    const wallClock = Date.now.bind(Date);
    const stepped = vi.spyOn(Date, "now").mockImplementation(() => wallClock() - 600_000);
    try {
      // Ten minutes of wall clock have just evaporated. Sixty-one seconds of real time then
      // pass, which is past the staleness budget, and no poll has completed in them.
      clock.now += 61_000;
      expect(
        consumer.status().stale,
        "a consumer that has not completed a poll for over its budget reports healthy because the " +
          "wall clock stepped backwards - the outage is invisible for as long as the step",
      ).toBe(true);

      // And past the deferral's own ceiling, the retry lands rather than waiting out the step.
      clock.now += 61_000;
      await consumer.drain();
      expect(
        attempts,
        "the 60s retry deferral was stretched by the size of the backwards step, because its " +
          "deadline was stamped in wall-clock time",
      ).toBeGreaterThan(armed);
    } finally {
      stepped.mockRestore();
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

    /**
     * Review finding 3, on the **retry** path rather than the direct one.
     *
     * The case above proves the rule holds when the disconnect fires inside the poll that
     * learned the bump. A queued disconnect is a longer window by construction: it survives a
     * failed handler and is retried on a later poll, by which time the principal has had every
     * opportunity to reconnect at the new epoch. So the same predicate has to hold there, and
     * the case above cannot tell you whether it does.
     */
    it("leaves a reconnected socket alone when a queued disconnect is retried later", async () => {
      const key = await edKeypair();
      const store = new InMemoryRelayStore();
      const user = await store.createUser("pk-pending", "Pending");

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
      // Fails the first time, so the disconnect is *queued* and the cursor moves past its event.
      let failing = true;
      consumer.revocationHandler = async (event) => {
        if (failing) throw new Error("socket.io is unreachable");
        return await disconnectPrincipal(io, { kind: event.principalKind, id: event.principalId }, event.epoch, event);
      };
      await new Promise<void>((resolve) => httpServer.listen(0, resolve));
      port = (httpServer.address() as { port: number }).port;

      const stale = ioc(`http://127.0.0.1:${port}`, {
        auth: { token: await apiToken(key, user.id, 0) },
        transports: ["websocket"],
      });
      clients.push(stale);
      await new Promise<void>((resolve) => stale.once("connect", () => resolve()));

      await bumpEpoch(prisma, { kind: "user", id: user.id });
      await drainUntil(consumer, () => consumer.floorOf({ kind: "user", id: user.id }) !== undefined);
      expect(consumer.floorOf({ kind: "user", id: user.id })).toBe(1);
      // The premise: nothing was dropped, because the handler threw. The debt is still owed.
      expect(stale.connected).toBe(true);

      // Only now does the principal reconnect, with a token the new floor accepts.
      const fresh = ioc(`http://127.0.0.1:${port}`, {
        auth: { token: await apiToken(key, user.id, 1) },
        transports: ["websocket"],
        forceNew: true,
      });
      clients.push(fresh);
      await new Promise<void>((resolve) => fresh.once("connect", () => resolve()));

      const staleDropped = new Promise<void>((resolve) => stale.once("disconnect", () => resolve()));
      failing = false;
      await consumer.drain();
      await staleDropped;

      expect(stale.connected).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        fresh.connected,
        "a retried disconnect swept a socket that had already reconnected at the new epoch. The " +
          "queued event carries only principal + epoch, so the retry must apply checkToken's own " +
          "predicate per socket exactly as the direct path does.",
      ).toBe(true);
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

  /**
   * Review finding 6: two relay processes sharing one consumer identity.
   *
   * config.ts documents that they must not, and nothing enforces it. `writeCursor` was an
   * unconditional upsert, so the process that is *behind* in the stream stamps its own lower
   * position over the one the process ahead persisted. On the next restart both hydrate from
   * that rewound cursor, so the events between are redelivered - which is safe - but the
   * reverse case is not: whichever process ran last owns the row, and each one's floor is a
   * floor with holes in it. A hole in a floor is a live socket that survives its own revocation.
   *
   * The cursor is therefore a monotone maximum, like the floor it feeds, and a write that does
   * not take effect is the signal that another process holds this identity.
   *
   * `read` is overridden so the position each drain persists is chosen by the test rather than
   * by the watermark: what is under test is the *write*, and how the stream happens to split
   * into batches is not this consumer's choice.
   */
  it("never rewinds a shared cursor, and reports the identity as contended", async () => {
    const lines: string[] = [];
    class Positioned extends LifecycleOutboxConsumer {
      rows: LifecycleEvent[] = [];
      override async read(): Promise<LifecycleEvent[]> {
        const batch = this.rows;
        this.rows = [];
        return batch;
      }
    }
    const node = (): Positioned =>
      new Positioned({
        db: prisma,
        schema: TEST_SCHEMA,
        consumer: "cadre-relay@contended",
        pollIntervalMs: 10,
        log: (line) => lines.push(line),
      });

    const ahead = node();
    await ahead.hydrate();
    ahead.rows = [
      {
        position: { commitId: 400n, seq: 9n },
        type: "authorization.epoch.bumped",
        subjectKind: "user",
        subjectId: "u-node-ahead",
        reason: "share.revoked",
        epoch: 4n,
      },
    ];
    await ahead.drain();
    expect(await cursorRow("cadre-relay@contended")).toBe("400:9");

    // A second process on the same identity, whose own stream position is behind.
    const behind = node();
    await behind.hydrate();
    behind.rows = [
      {
        position: { commitId: 400n, seq: 2n },
        type: "authorization.epoch.bumped",
        subjectKind: "user",
        subjectId: "u-node-behind",
        reason: "share.revoked",
        epoch: 1n,
      },
    ];
    await behind.drain();

    expect(
      await cursorRow("cadre-relay@contended"),
      "the process that is behind rewound the shared cursor to its own position. Every event " +
        "between the two is now the other process's alone: it consumed them, and after a restart " +
        "neither will read them again from this row.",
    ).toBe("400:9");
    expect(
      behind.status().cursorOvertaken,
      "nothing noticed that this process's cursor write had been overtaken under its own identity",
    ).toBe(true);
    expect(lines.join("\n")).toMatch(/cadre-relay@contended/);
    // The node that is genuinely ahead is not accused of being overtaken by itself.
    expect(ahead.status().cursorOvertaken).toBe(false);

    // A position equal to the stored one is not contention either - and a stored value that is
    // numerically equal but written differently is canonicalised rather than reported, which is
    // what `>=` in the upsert buys. Raised by the Codex pass on this fix.
    await prisma.$executeRawUnsafe(
      `UPDATE "LifecycleOutboxCursor" SET "position" = '0400:009' WHERE "consumer" = $1`,
      "cadre-relay@contended",
    );
    const equal = node();
    await equal.hydrate();
    equal.rows = [
      {
        position: { commitId: 400n, seq: 9n },
        type: "authorization.epoch.bumped",
        subjectKind: "user",
        subjectId: "u-node-level",
        reason: "share.revoked",
        epoch: 4n,
      },
    ];
    await equal.drain();
    expect(await cursorRow("cadre-relay@contended")).toBe("400:9");
    expect(
      equal.status().cursorOvertaken,
      "a cursor equal to the one already stored was reported as an overtaking write",
    ).toBe(false);
  }, 60_000);

  /**
   * Review finding 10. `start()` holds a `draining` guard so a slow poll cannot overlap the next
   * tick - but `drain()` is public, and `server.ts` calls it directly as its pre-listen catch-up
   * barrier. Two calls in flight read the same cursor, do the same work twice and persist their
   * positions in whatever order they finish, which is the same split-stream failure as finding 6
   * inside a single process. The guard belongs on `drain()` itself.
   */
  it("serialises concurrent drains instead of reading one cursor twice", async () => {
    let inFlight = 0;
    let peak = 0;
    class Overlapping extends LifecycleOutboxConsumer {
      override async read(after: OutboxPosition, limit?: number): Promise<LifecycleEvent[]> {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          // Wide enough that an unserialised second call is certain to overlap the first.
          await new Promise((resolve) => setTimeout(resolve, 40));
          return await super.read(after, limit);
        } finally {
          inFlight -= 1;
        }
      }
    }
    const consumer = new Overlapping({
      db: prisma,
      schema: TEST_SCHEMA,
      consumer: "cadre-relay@concurrent",
      pollIntervalMs: 10,
      log: () => undefined,
    });
    await consumer.hydrate();
    await bumpEpoch(prisma, { kind: "user", id: "u-concurrent" });

    await Promise.all([consumer.drain(), consumer.drain()]);

    expect(
      peak,
      "two drains ran at once and read the same cursor concurrently, so the same events were " +
        "applied twice and the two cursor writes landed in completion order rather than stream order",
    ).toBe(1);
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
