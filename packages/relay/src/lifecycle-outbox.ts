import type { EpochFloor, Principal } from "./auth.js";

/**
 * The relay's consumer of `cadre-api`'s lifecycle outbox, and the durable authorization floor
 * it feeds (go-services-migration architecture §4.3).
 *
 * Two halves were built separately and did nothing together. `auth.ts` has the floor seam —
 * a token whose `aze` is below the floor is rejected, and so is a token with no `aze` at all
 * once a floor exists — with `NO_EPOCH_FLOOR` wired in, so nothing was ever revoked.
 * `packages/api/internal/lifecycle` writes `authorization.epoch.bumped` into a transactional
 * outbox nobody read. This file is the wire between them.
 *
 * # The read has to be the commit-order read, not a sequence scan
 *
 * `BIGSERIAL` assigns at INSERT time, not at commit time, so a transaction holding seq 5 can
 * commit *after* one holding seq 6. A consumer doing `WHERE seq > cursor` reads 6 while 5 is
 * still uncommitted, persists 6 as its position, and **never sees 5**. The event is not late,
 * it is lost — and for §4.3 a lost event is a revocation that silently never takes effect.
 *
 * So {@link LifecycleOutboxConsumer.read} reproduces the Go store's predicate exactly:
 *
 * ```sql
 * WHERE commit_id < pg_snapshot_xmin(pg_current_snapshot())
 *   AND (commit_id, seq) > ($1::xid8, $2::bigint)
 * ORDER BY commit_id, seq
 * ```
 *
 * `pg_snapshot_xmin` is the lowest transaction id still running, so nothing at or above it is
 * settled and nothing below it can ever gain a new row. That watermark is what makes a
 * `(commit_id, seq)` cursor safe to persist. The cost — head-of-line blocking, cluster-wide —
 * is documented at length on `Store.Read` in `packages/api/internal/lifecycle/store.go`, and
 * it applies here with one extra edge: the relay shares this Postgres instance, so a long
 * relay transaction (`claimMachineFence` is `Serializable`) holds the watermark back and
 * delays revocations. {@link LifecycleOutboxConsumer.lag} exists so that shows up in the log
 * instead of looking like an idle stream.
 *
 * # Idempotency, stated once because at-least-once delivery is the contract
 *
 * A consumer's work and its cursor are two writes; a crash between them either redelivers
 * (cursor last) or loses (cursor first), and only redelivery is recoverable. So the cursor is
 * written **after** the work, always, and every action here is idempotent:
 *
 *   - **The floor is a maximum.** `GREATEST(existing, incoming)` in Postgres and `Math.max`
 *     in memory. Applying an event twice computes the same maximum, so a redelivered batch
 *     leaves both the table and the map byte-identical to a single delivery.
 *   - **The disconnect fires only on a rise.** A redelivered bump does not raise this node's
 *     in-memory floor, so nothing is dropped a second time. That matters beyond tidiness: by
 *     the time a batch is redelivered the principal may have reconnected with a *new* token at
 *     the new epoch, and re-acting on the old event would drop a socket that is entitled to be
 *     there.
 *   - **Everything else is ignored.** `resource.tombstoned` and `resource.reaped` are read past
 *     without inspection — reaping dependents is the confirmer half of §10.1.2 and not this
 *     spec — and an unrecognised event type is skipped rather than refused, which is the
 *     additive-evolution property §2.2 measured and the outbox schema deliberately preserves.
 *     Nothing here infers state from arrival order, which is required: a `resource.reaped` can
 *     legitimately arrive before the `resource.tombstoned` it completes.
 *
 * # The floor is per node, derived, and that is the simpler correct choice
 *
 * Each relay process keeps its own cursor and applies every event to its own in-memory map.
 * The alternative — one shared cursor with the nodes racing to consume from it — would mean a
 * node never seeing an event another node consumed, so its live sockets would survive a
 * revocation it never learned about. Deriving per node from a replayable stream costs one
 * cheap poll per node and removes that class of bug entirely; it is also exactly what §4.3
 * point 3 means by "the floor is reconstructable from the stream".
 *
 * The durable `AuthorizationFloor` table is nonetheless *shared* between nodes, which is safe
 * for the same reason redelivery is safe: it is a monotone maximum, so two writers can only
 * agree. It exists because the in-memory map alone would lose every floor below the cursor on
 * restart — the cursor says "already consumed", so a restarted node would never re-learn them,
 * and every revocation older than the cursor would quietly lapse.
 */

/** A cursor into the outbox: `(commit_id, seq)`, matching Go's `lifecycle.Position`. */
export interface OutboxPosition {
  readonly commitId: bigint;
  readonly seq: bigint;
}

/**
 * Before every real event: `xid8` counting starts at 3 and `seq` at 1, so a consumer that has
 * never run needs no special case (same reasoning as Go's `lifecycle.Start`).
 */
export const OUTBOX_START: OutboxPosition = { commitId: 0n, seq: 0n };

/** `<commitId>:<seq>`, byte-identical to what Go's `Position.String()` writes. */
export const formatPosition = (position: OutboxPosition): string => `${position.commitId}:${position.seq}`;

/**
 * The inverse of {@link formatPosition}.
 *
 * Throws on anything malformed rather than returning {@link OUTBOX_START}: silently restarting
 * from the beginning of the stream is a redelivery storm, and silently returning the zero value
 * is how a corrupted cursor becomes an outage nobody can explain.
 */
export const parsePosition = (text: string): OutboxPosition => {
  const separator = text.indexOf(":");
  if (separator === -1) throw new Error(`"${text}" is not an outbox position; want <commitId>:<seq>`);
  const commitText = text.slice(0, separator);
  const seqText = text.slice(separator + 1);
  if (!/^\d+$/.test(commitText) || !/^\d+$/.test(seqText)) {
    throw new Error(`outbox position "${text}" is not a pair of non-negative integers`);
  }
  return { commitId: BigInt(commitText), seq: BigInt(seqText) };
};

/** True when `a` is strictly earlier in the stream than `b`. */
export const positionBefore = (a: OutboxPosition, b: OutboxPosition): boolean =>
  a.commitId === b.commitId ? a.seq < b.seq : a.commitId < b.commitId;

/** One outbox row, narrowed to what the relay acts on. */
export interface LifecycleEvent {
  readonly position: OutboxPosition;
  readonly type: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly reason: string;
  /** The epoch the principal reached; only ever set on `authorization.epoch.bumped`. */
  readonly epoch?: bigint;
}

/** What the relay tells a principal whose access has just been withdrawn, before dropping it. */
export interface AuthorizationRevokedEvent {
  readonly type: "authorization.revoked";
  readonly principalKind: string;
  readonly principalId: string;
  /** The floor the relay now enforces. Any token below it is refused. */
  readonly epoch: number;
  readonly reason: string;
}

/**
 * Drops every live socket for a principal. Returns how many were dropped.
 *
 * Supplied by the caller rather than reached for here, so this file never imports socket.io:
 * `server.ts` passes {@link disconnectPrincipal} from `live.ts`, which owns the rooms.
 */
export type RevocationHandler = (event: AuthorizationRevokedEvent) => Promise<number> | number;

/**
 * The subset of `PrismaClient` this file uses.
 *
 * Narrow on purpose: the consumer reads a schema Prisma does not model (`api`, migrated by
 * goose) and writes two tables Prisma does, and both go through raw SQL for the same reason —
 * the read needs `pg_snapshot_xmin` and an `xid8` comparison, and the write needs `GREATEST`.
 * Neither is expressible in Prisma's query API. That is the "needs raw SQL" case, and it is
 * raw SQL on the relay's existing pool rather than a second driver.
 */
export interface OutboxDatabase {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export interface LifecycleOutboxOptions {
  db: OutboxDatabase;
  /** The schema `cadre-api` owns. Already validated as a bare identifier by config.ts. */
  schema: string;
  /** This consumer's identity, and therefore which cursor row is its own. */
  consumer: string;
  /** How often to poll. */
  pollIntervalMs: number;
  /** Rows per read. Bounded so a consumer that has been down for a day does not ask for a day. */
  readLimit?: number;
  /** Operator-visible sink; defaults to `console.warn`. */
  log?: (line: string) => void;
  /**
   * Warn when the oldest committed-but-withheld event has been waiting this long. Defaults to
   * 60s — well under §4.3's ~300s access-token TTL, which is how long a stale floor can keep
   * an already-issued token alive.
   */
  lagWarnMs?: number;
}

/** Same bounds and same reasons as Go's `DefaultReadLimit` / `MaxReadLimit`. */
const DEFAULT_READ_LIMIT = 500;
const MAX_READ_LIMIT = 5_000;
const DEFAULT_LAG_WARN_MS = 60_000;

/**
 * Clamp a read limit into the range the query will actually use.
 *
 * Applied at construction as well as at the call, so `drain`'s "a short batch means the end"
 * test compares against the number the query was given. A configured 10_000 that silently
 * became 5_000 would make every full batch look short, and the loop would stop one batch into
 * a catch-up and wait a whole poll interval for the next.
 */
const boundedLimit = (limit: number): number =>
  Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), MAX_READ_LIMIT)) : DEFAULT_READ_LIMIT;

const EPOCH_BUMPED = "authorization.epoch.bumped";

/**
 * A schema name is interpolated into every statement because an identifier cannot be a bind
 * parameter — the same arrangement, and the same reasoning, as `lifecycle.Store` in Go. It
 * arrives validated by config.ts; this is the second gate, so a caller constructing the
 * consumer directly cannot skip it.
 */
const BARE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const floorKey = (principal: Pick<Principal, "kind" | "id">): string => `${principal.kind}:${principal.id}`;

/**
 * Reports whether the outbox exists in this database.
 *
 * `to_regclass` answers NULL for a missing schema *and* for a missing table, which is exactly
 * the distinction the caller does not need: either way there is nothing to consume and the
 * relay must behave as it did before this file existed.
 */
export const outboxIsPresent = async (db: OutboxDatabase, schema: string): Promise<boolean> => {
  if (!BARE_IDENTIFIER.test(schema)) return false;
  const rows = await db.$queryRawUnsafe<Array<{ present: boolean }>>(
    `SELECT to_regclass($1) IS NOT NULL AS present`,
    `${schema}.lifecycle_event`,
  );
  return rows[0]?.present === true;
};

/** What one poll did, for logging and for tests that need to assert progress. */
export interface DrainResult {
  /** Events read and applied. */
  applied: number;
  /** Principals whose floor rose on this node, and were therefore disconnected. */
  revoked: number;
}

export class LifecycleOutboxConsumer {
  private readonly db: OutboxDatabase;
  private readonly schema: string;
  private readonly consumer: string;
  private readonly pollIntervalMs: number;
  private readonly readLimit: number;
  private readonly log: (line: string) => void;
  private readonly lagWarnMs: number;

  /** `kind:id` -> floor. Hydrated from the durable table, then raised by the stream. */
  private readonly floors = new Map<string, number>();
  /**
   * `kind:id` -> the disconnect this node owes but has not managed to perform.
   *
   * In memory rather than durable, deliberately: the only thing it protects is a live socket,
   * and a restart drops every socket this process holds. What it does protect against is the
   * case a restart does not clean up — a handler that threw, or a batch that failed part way
   * through — where the cursor moves on and nothing would ever recompute the rise.
   */
  private readonly pending = new Map<string, AuthorizationRevokedEvent>();
  private cursor: OutboxPosition = OUTBOX_START;
  private hydrated = false;
  private timer?: NodeJS.Timeout;
  private draining = false;

  /**
   * Set by `server.ts` once socket.io exists. Unset until then, which is safe because polling
   * does not begin until {@link start}, and `start` is called after the handler is installed.
   */
  revocationHandler?: RevocationHandler;

  constructor(options: LifecycleOutboxOptions) {
    if (!BARE_IDENTIFIER.test(options.schema)) {
      throw new Error(`lifecycle outbox: "${options.schema}" is not a bare schema identifier`);
    }
    if (options.consumer.trim() === "") throw new Error("lifecycle outbox: a consumer identity is required");
    this.db = options.db;
    this.schema = options.schema;
    this.consumer = options.consumer;
    this.pollIntervalMs = options.pollIntervalMs;
    this.readLimit = boundedLimit(options.readLimit ?? DEFAULT_READ_LIMIT);
    this.log = options.log ?? ((line) => console.warn(line));
    this.lagWarnMs = options.lagWarnMs ?? DEFAULT_LAG_WARN_MS;
  }

  private events(): string {
    return `"${this.schema}".lifecycle_event`;
  }

  /**
   * The floor this consumer has learned, as `auth.ts` consumes it.
   *
   * Reads the in-memory map rather than the table: `checkToken` runs on every HTTP request and
   * every socket handshake, and a Postgres round trip on that path would be a new dependency on
   * the connection path for a value that changes only when an event arrives.
   *
   * **Fails closed twice over**, matching the rules spec 2a pinned:
   *
   *   - Before hydration it throws. `checkToken` catches and returns null, so a relay whose
   *     floor is not yet loaded rejects tokens rather than accepting ones it cannot judge.
   *     `server.ts` hydrates before it listens, so the window is not reachable in production.
   *   - A floor that is not a safe integer is returned as-is (`NaN`), and `auth.ts` refuses a
   *     non-integer floor. A broken store must not read as "nothing has been revoked".
   */
  readonly floor: EpochFloor = {
    floorFor: async (principal) => {
      if (!this.hydrated) {
        throw new Error("lifecycle outbox: the authorization floor has not been hydrated yet");
      }
      return this.floors.get(floorKey(principal));
    },
  };

  /**
   * Load the durable floor and the cursor. Must complete before the relay serves traffic.
   *
   * The whole floor table is read into memory. It holds one row per principal that has ever
   * had an authorization-affecting change — the same order of magnitude as the user table, with
   * two small columns — and the alternative is a query per token check.
   *
   * Both reads happen in **one** statement, so the floor and the cursor come from a single
   * snapshot. Read separately they can straddle a write: a floor from before an event and a
   * cursor from after it, which is that event permanently skipped by this process. (That needs
   * a second writer on the same cursor row, which is a misconfiguration — but a consistency
   * bug reachable only by misconfiguration is still a consistency bug, and one statement costs
   * nothing.) Only the relay's own tables are touched, so this works — and the floor it loads
   * still applies — even when `cadre-api` has not created the outbox at all.
   */
  async hydrate(): Promise<void> {
    const rows = await this.db.$queryRawUnsafe<
      Array<{ principalKind: string | null; principalId: string | null; epoch: string | null; position: string | null }>
    >(
      `SELECT f."principalKind", f."principalId", f."epoch"::text AS "epoch", c."position"
         FROM (SELECT "position" FROM "LifecycleOutboxCursor" WHERE "consumer" = $1) c
         FULL OUTER JOIN "AuthorizationFloor" f ON true`,
      this.consumer,
    );
    this.floors.clear();
    let stored: string | undefined;
    for (const row of rows) {
      if (row.position !== null) stored = row.position;
      if (row.principalKind !== null && row.principalId !== null && row.epoch !== null) {
        this.floors.set(`${row.principalKind}:${row.principalId}`, epochAsNumber(row.epoch));
      }
    }
    // A cursor that cannot be parsed is refused here rather than reset. Resuming from the
    // beginning would be a redelivery storm; resuming from zero *silently* would be worse.
    this.cursor = stored === undefined ? OUTBOX_START : parsePosition(stored);
    this.hydrated = true;
  }

  /** Where this consumer will resume from. Exposed for tests and for operator logging. */
  position(): OutboxPosition {
    return this.cursor;
  }

  /** The floor this node currently enforces for a principal, or undefined. */
  floorOf(principal: Pick<Principal, "kind" | "id">): number | undefined {
    return this.floors.get(floorKey(principal));
  }

  /**
   * Read one batch, in commit order, from the persisted cursor.
   *
   * The predicate is Go's, character for character in its two load-bearing lines. `commit_id`
   * travels as text in both directions because `xid8` is an unsigned 64-bit type: it has no
   * exact `bigint` binding through the driver, and text plus an explicit cast is exact across
   * the whole range.
   */
  async read(after: OutboxPosition, limit = this.readLimit): Promise<LifecycleEvent[]> {
    const bounded = boundedLimit(limit);
    const rows = await this.db.$queryRawUnsafe<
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
         FROM ${this.events()}
        WHERE commit_id < pg_snapshot_xmin(pg_current_snapshot())
          AND (commit_id, seq) > ($1::xid8, $2::bigint)
        ORDER BY commit_id, seq
        LIMIT ${bounded}`,
      after.commitId.toString(),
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

  /**
   * One poll: read, apply, disconnect, then persist the cursor — in that order and no other.
   *
   * Loops until a short batch, so a consumer that has been down catches up in one tick rather
   * than one batch per interval.
   */
  async drain(): Promise<DrainResult> {
    if (!this.hydrated) throw new Error("lifecycle outbox: drain() before hydrate()");
    const result: DrainResult = { applied: 0, revoked: 0 };
    // Anything a previous poll raised but could not disconnect is retried first, before this
    // poll can move the cursor any further past it. See `pending`.
    result.revoked += await this.flushPending();
    for (;;) {
      const batch = await this.read(this.cursor);
      if (batch.length === 0) return result;

      // 1. The work, durably. Every bump in the batch is folded into the table under GREATEST
      //    before anything else happens, so a crash after this point redelivers into a state
      //    that already holds the floor.
      await this.applyBatch(batch);
      result.applied += batch.length;

      // 2. The other half of §4.3: "disconnecting live sockets for that principal". Awaited
      //    before the cursor moves, and anything that fails stays in `pending` rather than
      //    being forgotten when the cursor advances past its event.
      result.revoked += await this.flushPending();

      // 3. The cursor, last. Never before the work: a cursor written first turns a crash into
      //    a permanently missed revocation instead of a redelivery.
      const last = batch[batch.length - 1]!.position;
      await this.writeCursor(last);
      this.cursor = last;

      if (batch.length < this.readLimit) return result;
    }
  }

  /**
   * Fold one batch into the durable floor and the in-memory map, queueing the disconnects.
   *
   * A principal is queued when its floor **rises on this node**, which is what makes redelivery
   * invisible: a replayed event computes the same maximum, so nothing rises and nothing is
   * dropped.
   *
   * Three orderings here are load-bearing:
   *
   *   - The table is written **before** the map. If the write fails, memory must not claim a
   *     floor the database does not hold — hydration would read the lower value back on the
   *     next restart and the revocation would have quietly lapsed.
   *   - The map takes the value the database **returned**, not the one the event carried. Under
   *     `GREATEST` the durable row may already be higher (another node is ahead in the stream),
   *     and installing the lower incoming number would leave this node accepting tokens the
   *     durable floor already refuses.
   *   - The disconnect is queued in the same step, so a batch that fails half way through has
   *     already recorded what it owes. Recomputing the rises after a retry would find none —
   *     the map is already raised — and the sockets would never be dropped.
   */
  private async applyBatch(batch: readonly LifecycleEvent[]): Promise<void> {
    for (const event of batch) {
      // Everything that is not an epoch bump is read past. See the file header: the tombstone
      // events belong to §10.1.2's confirmer, and an unknown type is skipped rather than
      // refused so that a newer `cadre-api` can add one without a coordinated deploy.
      if (event.type !== EPOCH_BUMPED) continue;
      if (event.epoch === undefined || event.epoch <= 0n) {
        // The column's CHECK makes this unreachable through `internal/lifecycle`. Reported
        // rather than ignored, because a bump with no epoch would otherwise read as a floor of
        // zero — a revocation that raises nothing.
        this.log(
          `[relay] lifecycle outbox: ignoring ${EPOCH_BUMPED} at ${formatPosition(event.position)} with no epoch`,
        );
        continue;
      }
      const durable = epochAsNumber(await this.upsertFloor(event.subjectKind, event.subjectId, event.epoch));
      const key = `${event.subjectKind}:${event.subjectId}`;
      const previous = this.floors.get(key);
      // A floor that is not a safe integer always counts as a rise, so it replaces a usable one
      // rather than being discarded by the `>` comparison. `auth.ts` refuses a non-integer
      // floor, which is the fail-closed direction: a durable floor this process cannot
      // represent must not leave it enforcing a lower number it can.
      const rose = previous === undefined || Number.isNaN(durable) || durable > previous;
      if (!rose) continue;
      this.floors.set(key, durable);
      // Only a principal the relay can actually hold a socket for is queued. A `device` or
      // `workspace` subject still gets a floor row — the epoch outlives the principal, and a
      // later relay may authenticate devices — but it must not be routed at a room, since
      // `user:<id>` for a non-user kind is another principal's room.
      if (event.subjectKind !== "user" && event.subjectKind !== "machine") continue;
      this.pending.set(key, {
        type: "authorization.revoked",
        principalKind: event.subjectKind,
        principalId: event.subjectId,
        epoch: durable,
        reason: event.reason,
      });
    }
  }

  /**
   * Attempt every queued disconnect, keeping the ones that failed.
   *
   * This is what keeps the cursor honest. The cursor may advance past an event whose socket was
   * not dropped — the floor is durable by then, so the *token* is already refused — but the
   * relay must not forget that it still owes the drop, because §2.4 measured that nothing else
   * ever revalidates a live socket. A failed handler is therefore retried on every poll instead
   * of being logged and lost. Returns how many principals were actually dropped.
   */
  private async flushPending(): Promise<number> {
    if (this.pending.size === 0 || !this.revocationHandler) return 0;
    let revoked = 0;
    for (const [key, event] of [...this.pending]) {
      try {
        const dropped = await this.revocationHandler(event);
        this.pending.delete(key);
        if (dropped > 0) {
          revoked += 1;
          this.log(
            `[relay] revoked ${event.principalKind}:${event.principalId} at epoch ${event.epoch} ` +
              `(${event.reason}): dropped ${dropped} live socket(s)`,
          );
        }
      } catch (err) {
        // Kept, not dropped: retried next poll. The floor is already durable, so the failure
        // delays the socket close rather than the revocation itself.
        this.log(
          `[relay] lifecycle outbox: could not disconnect ${event.principalKind}:${event.principalId}, ` +
            `will retry: ${String(err)}`,
        );
      }
    }
    return revoked;
  }

  /**
   * `GREATEST`, so the floor is monotone whatever order events arrive in, and the resulting
   * durable epoch is returned so the caller installs what the database holds rather than what
   * the event said.
   */
  private async upsertFloor(kind: string, id: string, epoch: bigint): Promise<string> {
    const rows = await this.db.$queryRawUnsafe<Array<{ epoch: string }>>(
      `INSERT INTO "AuthorizationFloor" ("principalKind", "principalId", "epoch", "updatedAt")
       VALUES ($1, $2, $3::bigint, now())
       ON CONFLICT ("principalKind", "principalId")
       DO UPDATE SET "epoch" = GREATEST("AuthorizationFloor"."epoch", EXCLUDED."epoch"), "updatedAt" = now()
       RETURNING "epoch"::text AS "epoch"`,
      kind,
      id,
      epoch.toString(),
    );
    const returned = rows[0]?.epoch;
    if (returned === undefined) throw new Error(`lifecycle outbox: the floor upsert for ${kind}:${id} returned nothing`);
    return returned;
  }

  private async writeCursor(position: OutboxPosition): Promise<void> {
    await this.db.$executeRawUnsafe(
      `INSERT INTO "LifecycleOutboxCursor" ("consumer", "position", "updatedAt")
       VALUES ($1, $2, now())
       ON CONFLICT ("consumer") DO UPDATE SET "position" = EXCLUDED."position", "updatedAt" = now()`,
      this.consumer,
      formatPosition(position),
    );
  }

  /**
   * How far behind this consumer is, split into ordinary backlog and events the watermark is
   * withholding.
   *
   * Exists because a stalled stream and an idle stream both look like "no events": the read
   * returns nothing either way. An operator watching only for errors cannot tell that
   * revocations have stopped arriving, so {@link start} warns on the age of the oldest withheld
   * event — the number `Store.Lag` in Go says to alarm on.
   */
  async lag(): Promise<{ ready: number; withheld: number; oldestWithheldMs: number }> {
    const rows = await this.db.$queryRawUnsafe<Array<{ ready: bigint; withheld: bigint; oldest: number }>>(
      `WITH mark AS (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS watermark)
       SELECT count(e.seq) FILTER (WHERE e.commit_id <  mark.watermark) AS ready,
              count(e.seq) FILTER (WHERE e.commit_id >= mark.watermark) AS withheld,
              COALESCE(EXTRACT(EPOCH FROM (now() - min(e.recorded_at)
                       FILTER (WHERE e.commit_id >= mark.watermark))), 0)::float8 AS oldest
         FROM mark
         LEFT JOIN ${this.events()} e
           ON (e.commit_id, e.seq) > ($1::xid8, $2::bigint)
        GROUP BY mark.watermark`,
      this.cursor.commitId.toString(),
      this.cursor.seq.toString(),
    );
    const row = rows[0];
    if (row === undefined) return { ready: 0, withheld: 0, oldestWithheldMs: 0 };
    return {
      ready: Number(row.ready),
      withheld: Number(row.withheld),
      oldestWithheldMs: Math.round(Number(row.oldest) * 1000),
    };
  }

  /** Begin polling. Idempotent. */
  start(): void {
    if (this.timer !== undefined) return;
    const tick = (): void => {
      if (this.draining) return; // a slow drain must not overlap itself into duplicate work
      this.draining = true;
      void this.drain()
        .then(async () => {
          const { withheld, oldestWithheldMs } = await this.lag();
          if (withheld > 0 && oldestWithheldMs >= this.lagWarnMs) {
            this.log(
              `[relay] lifecycle outbox: ${withheld} committed event(s) withheld for ${Math.round(oldestWithheldMs / 1000)}s. ` +
                `Some transaction on this Postgres instance is holding pg_snapshot_xmin back; check ` +
                `pg_stat_activity for "idle in transaction", then pg_prepared_xacts. Revocations are late until it ends.`,
            );
          }
        })
        .catch((err: unknown) => {
          this.log(`[relay] lifecycle outbox: poll failed: ${String(err)}`);
        })
        .finally(() => {
          this.draining = false;
        });
    };
    this.timer = setInterval(tick, this.pollIntervalMs);
    this.timer.unref();
    tick();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * A stored epoch as the number `auth.ts` compares against.
 *
 * An epoch outside the safe-integer range becomes `NaN` rather than a rounded number, and
 * `auth.ts` refuses a floor that is not a safe integer. That is the fail-closed direction: a
 * rounded floor could be *lower* than the real one, which is a revocation that does not hold.
 */
const epochAsNumber = (text: string): number => {
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : Number.NaN;
};
