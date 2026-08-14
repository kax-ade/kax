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
 *   - **The floor is a maximum.** `GREATEST(existing, incoming)` in Postgres, and the map takes
 *     whatever that returns rather than computing a maximum of its own. Applying an event twice
 *     computes the same maximum, so a redelivered batch leaves both the table and the map
 *     byte-identical to a single delivery.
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
 *
 * # Failing closed is the tie-breaker, and it is applied in three places
 *
 * Everywhere this file cannot interpret what it read, the choice is between *acting as though
 * nothing was revoked* and *refusing to proceed*. Only the second is safe, because the first is
 * indistinguishable from the healthy case and therefore silent:
 *
 *   - A floor row with a NULL column is refused by {@link LifecycleOutboxConsumer.hydrate},
 *     rather than skipped. Skipping means that principal has no floor at all on this node, so
 *     every token its revocation was supposed to refuse verifies again. (All-NULL is different:
 *     that is the `FULL OUTER JOIN` padding a cursor row against an empty floor table, which is
 *     the ordinary state of a fresh deployment.) The refusal's *message* is part of the fix and
 *     not decoration: the stream is replayable only **ahead** of the cursor, so a floor whose
 *     bump the cursor has already passed cannot be rebuilt from it, and telling an operator to
 *     delete the row would hand them a one-line reopening of this very fail-open — hydration
 *     would succeed, the relay would come up, and the principal would have no floor. The two
 *     recoveries that hold are restoring the epoch from `cadre-api`'s `authorization_epoch`
 *     (the source of truth, and restore-safe — see `lifecycle.go`) or deleting the row *paired
 *     with* a cursor rewind to before that principal's bump, which is what makes the replay
 *     real. Deletion is safe only in that pairing, so the message never offers it alone.
 *   - An `authorization.epoch.bumped` carrying no usable epoch **fails the batch**, so the
 *     cursor stays put. `lifecycle_event_bump_has_epoch` and `lifecycle_event_epoch_positive`
 *     make that row unreachable through the migration `cadre-api` ships — but that is a claim
 *     about a schema this file does not own and cannot check, and it expires the moment a
 *     migration relaxes a constraint, a restore loads data around one, or an incident repair
 *     drops one. Logging and continuing would move the cursor past an authorization event the
 *     relay could not interpret, and nothing re-reads a position the cursor has passed: the
 *     revocation would be lost, permanently, on this node. The cost of failing instead is a
 *     stalled stream — a poison pill nobody clears keeps every *later* revocation from landing —
 *     which is why {@link LifecycleOutboxConsumer.status} exists and why `/health` reports it.
 *     A stall is loud, recoverable and leaves the floors already learned in force; a skip is
 *     none of those.
 *   - A floor that is not a safe integer is installed as `NaN`, and `auth.ts` refuses a
 *     non-integer floor. See {@link epochAsNumber}.
 *
 * # The cursor is a maximum too, because nothing enforces one process per identity
 *
 * `config.ts` documents that two relay processes must not share a `CADRE_API_OUTBOX_CONSUMER`,
 * and documentation is not a mechanism. What sharing one actually costs is worth stating exactly,
 * because the obvious statement — "each consumes events the other never sees" — is not true of
 * this implementation and would misdirect an operator reading the alarm.
 *
 * While both are running, each polls from **its own in-memory cursor**, so each does see every
 * event. The damage is to the *durable* row: it holds the furthest either has reached, so it is
 * the pool's progress rather than any one process's, and a process that restarts resumes from a
 * position it never consumed to. The floors survive even that, for the same two reasons
 * redelivery is safe — the floor table is shared, every floor is durable *before* the cursor
 * advances past its event, and hydration reads floor and cursor in one snapshot, so a stored
 * position implies every floor below it is loadable. What is lost is the invariant those
 * arguments rest on: that every event is applied on every node. Today the only thing derived
 * from that invariant and not from the floor table is the disconnect queue, which a restart
 * moots anyway — so a shared identity is a latent hazard rather than a live fail-open, and the
 * next thing this consumer learns to derive per node is what makes it a live one.
 *
 * That floor-survives argument holds only for a writer that follows this protocol — floor first,
 * cursor second. A row moved forward **by hand** carries no such ordering, and a cursor pushed
 * past a bump nobody applied loses that revocation for good, which is why the log says so
 * separately rather than reassuring the operator about floors in every case.
 *
 * {@link LifecycleOutboxConsumer.writeCursor} therefore refuses to move the row backwards — the
 * same `GREATEST` shape as the floor — and records {@link OutboxStatus.cursorOvertaken} when its
 * own write does not take effect, which can only happen if something else wrote a higher position
 * under this name. That detects the asymmetric case only: two processes writing *equal* positions
 * are invisible to it, which is why the flag is named for the observation rather than for the
 * misconfiguration. It does not *repair* anything (nothing in one process can), but it turns a
 * silent misconfiguration into a `/health` degradation and a log line naming the identity. A
 * Postgres advisory lock, or a lease with an owner and a fencing token, would go further and
 * evict the loser; neither is taken here, because a lock held by a process that is wedged rather
 * than dead would stop the surviving relay from consuming at all — trading a detectable
 * misconfiguration for an undetectable outage.
 *
 * # What is *not* bounded, and why
 *
 * `AuthorizationFloor` grows by one row per principal that has ever had an
 * authorization-affecting change, and nothing prunes it. That is deliberate rather than
 * overlooked. A floor row is safe to delete only once no token issued before its bump can still
 * be presented — `bumpedAt + maxTokenLifetime + clockSkew` — and the relay does not know
 * `maxTokenLifetime`: the tokens carrying `aze` are minted by `cadre-api`, which sets their
 * `exp`, and the relay's own `accessTokenTtlSeconds` governs only the HS256 tokens this feature
 * forbids (`config.ts` requires `RELAY_ACCEPT_HS256=false`). Compacting on a lifetime the relay
 * cannot observe is a fail-open: delete too early and the principal has no floor, so a token
 * with no `aze` — or a stale one — verifies again. The row is two short strings and a bigint,
 * on the order of the user table, so the growth is affordable; retention belongs with the
 * service that owns the token lifetime, and is left to that spec. Meanwhile
 * {@link LifecycleOutboxConsumer.status} reports the in-memory floor count so the growth is at
 * least visible before it is a problem.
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
 * Drops the principal's live sockets that no longer clear the floor — judged socket by socket on
 * the epoch each authenticated with, not "everything in the room", because a client may already
 * have reconnected with a new token at the new epoch. Returns how many were dropped.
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
  /**
   * How long without a completed poll before {@link LifecycleOutboxConsumer.status} calls this
   * consumer stale. Defaults to ten poll intervals, floored at 30s, so a single slow or failed
   * poll is not an alarm but a stopped stream is.
   */
  staleAfterMs?: number;
  /**
   * The clock every *duration* in this class is measured on. Defaults to {@link monotonicMs}.
   *
   * Separate from `Date.now()` because the two answer different questions and only one of them
   * is safe here. An operator needs a wall-clock timestamp to correlate with their logs, so
   * {@link OutboxStatus.lastSuccessfulPollAt} stays epoch millis. But a wall clock steps
   * *backwards* — an NTP correction, a VM restored from a snapshot, a host whose drift is being
   * fixed — and both elapsed-time decisions here fail open when it does: a stale consumer
   * reports healthy until the clock catches up, and a retry deadline stamped before the step
   * waits out the step rather than its own delay. Ages and deadlines therefore come off a
   * source that only ever moves forward.
   *
   * Injected only by tests, which need to move it without waiting.
   */
  monotonicNow?: () => number;
}

/**
 * Milliseconds from an arbitrary origin that cannot run backwards.
 *
 * `performance.now()` is monotonic by specification and unaffected by system-clock changes,
 * which is the entire property being bought. The origin is meaningless, so these numbers are
 * only ever subtracted from each other and never reported.
 */
const monotonicMs = (): number => performance.now();

/**
 * The most disconnects this node will remember it owes.
 *
 * `pending` is keyed by principal, so it is bounded by the number of *distinct* principals
 * revoked while the handler is broken — which is not a bound, it is the size of the user table.
 * An unbounded map behind a permanently failing handler is an out-of-memory kill, and that drops
 * every socket the relay holds, not only the ones it owes.
 *
 * Over the cap the **oldest** debt is evicted and named in the log. That is a fail-open for one
 * principal's live socket and is chosen as the lesser evil deliberately: the debt is only ever
 * the socket close, never the revocation. The floor was written to the durable table before the
 * queue was touched, so that principal's *tokens* are already refused — including the one it
 * would need to reconnect. The eviction costs the remainder of one already-authenticated
 * session, where the alternative costs the process.
 */
export const MAX_PENDING_DISCONNECTS = 10_000;

/**
 * Consecutive flushes in which *every* queued disconnect failed before retries start backing off.
 *
 * Flushes rather than polls: a poll flushes once before it reads and once per batch it applies,
 * so a catch-up against a broken handler reaches the threshold within a single poll.
 *
 * Not 1: a single failure has to retry on the very next poll, because the ordinary case is a
 * transient one — that is what "retries a disconnect that failed" depends on, and delaying it
 * would leave a socket alive for no reason. Backoff is for the other shape, a handler that is
 * gone rather than busy, where retrying every principal on every poll is a hot loop that buys
 * nothing.
 */
const FLUSH_FAILURES_BEFORE_BACKOFF = 3;
/** Longest the retry of a failing handler is deferred. Well under the ~300s access-token TTL. */
const MAX_FLUSH_BACKOFF_MS = 60_000;

/** What an operator, or `GET /health`, can see about this consumer without a database round trip. */
export interface OutboxStatus {
  /**
   * When a poll last completed, in epoch millis. Undefined until the first one does.
   *
   * Wall clock, deliberately: this one is *reported*, and an operator correlates it with their
   * own logs. Every age computed from it uses the monotonic clock instead — see
   * {@link LifecycleOutboxOptions.monotonicNow}.
   */
  lastSuccessfulPollAt?: number;
  /**
   * True when neither a poll nor hydration has succeeded within the staleness budget.
   *
   * Advisory, never enforced: authorization deliberately does **not** fail closed on a poll
   * outage. Failing closed would turn a Postgres blip into a total authorization outage, where
   * stalling leaves every floor already learned in force — which is the fail-*safe* direction,
   * since a floor is only ever raised. What the stall does cost is *new* revocations, and this
   * flag is the only thing that says so: a stopped stream and an idle one both read as "no
   * events" from every other angle.
   */
  stale: boolean;
  /** The last poll's failure, for the operator's log. Cleared by the next success. */
  lastPollError?: string;
  /** Disconnects owed but not yet performed. See {@link MAX_PENDING_DISCONNECTS}. */
  pendingDisconnects: number;
  /** Principals this node holds a floor for. See the file header on retention. */
  floors: number;
  /**
   * True once one of this process's cursor writes came back holding a **higher** position than
   * it wrote — so something else has written the cursor for this consumer identity.
   *
   * Named for what it observes rather than for what an operator would like it to mean, because
   * it is weaker than "another process is consuming right now" at both edges:
   *
   *   - It **cannot see an equal write.** Two processes hydrated at the same cursor and reading
   *     the same batch write the same canonical position, each sees its own text come back, and
   *     neither is flagged. False here is therefore not evidence that this identity is
   *     unshared — only a lease with an owner and a fencing token on the row could offer that,
   *     and the file header explains why this design does not take one.
   *   - It **does not clear.** The flag is a record that an overtaking write happened, not a
   *     reading of the present: the durable cursor was left holding a position this process
   *     never consumed to, and the other process exiting does not undo that. It clears when the
   *     configuration is fixed and the process restarts.
   */
  cursorOvertaken: boolean;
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
 * An event the relay must act on and cannot interpret.
 *
 * Distinct from a transport failure because the two want different operator responses: a poll
 * that could not reach Postgres clears itself, and this one does not clear until somebody
 * repairs a row. Named so `status().lastPollError` and the poll log say which it is.
 */
export class MalformedLifecycleEventError extends Error {
  override readonly name = "MalformedLifecycleEventError";
}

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
  /**
   * Principals the revocation handler reported dropping at least one socket for. Not the number
   * whose floor rose: a raised floor with no live socket behind it counts nothing here.
   */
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
  /** Every duration in this class is measured on this. See {@link LifecycleOutboxOptions.monotonicNow}. */
  private readonly monotonicNow: () => number;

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
  /** Fences {@link hydrate} against itself: only the newest call may install. */
  private hydrations = 0;
  private timer?: NodeJS.Timeout;
  private draining = false;
  private readonly staleAfterMs: number;
  /** Serialises {@link drain}; see the guard there. */
  private drainChain: Promise<unknown> = Promise.resolve();
  /** Monotonic reading at hydration; seeds the staleness clock. */
  private hydratedAt?: number;
  /** Epoch millis of the last completed poll — reported, never used to compute an age. */
  private lastSuccessfulPollAt?: number;
  /** Monotonic reading of the same event, which is what staleness is measured from. */
  private lastPollAtMonotonic?: number;
  private lastPollError?: string;
  private cursorOvertaken = false;
  /** Consecutive flushes in which every queued disconnect failed. */
  private flushFailures = 0;
  /** Monotonic reading before which {@link flushPending} does not call the handler again. */
  private flushNotBefore = 0;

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
    this.staleAfterMs = options.staleAfterMs ?? Math.max(10 * options.pollIntervalMs, 30_000);
    this.monotonicNow = options.monotonicNow ?? monotonicMs;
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
   *
   * **Re-entrant, and fail-closed while it runs.** `hydrated` is cleared on entry rather than
   * only on success, so a call that fails cannot leave an earlier call's floor in force behind a
   * flag that says the map is current: `floorFor` throws — and `checkToken` turns that into a
   * rejection — from the moment a hydration starts until one succeeds. Nothing rehydrates at
   * runtime today, so the cost is theoretical and the alternative is not: a floor map that failed
   * to refresh, still being answered from, is exactly the "reads as though nothing was revoked"
   * shape the rest of this file refuses.
   *
   * Concurrent calls are fenced by a generation rather than serialised, because a boolean cleared
   * on entry says nothing about which snapshot wins. Two hydrations in flight each read their own,
   * and installing on completion order lets the one that started *earlier* land last — a floor
   * lowered to a value the table has already moved past, which is the fail-open direction. A
   * superseded hydration therefore installs nothing and leaves the newer floor alone.
   */
  async hydrate(): Promise<void> {
    // Before the query, not after it. See the doc comment: a failed refresh must not leave the
    // previous snapshot enforced under a flag that claims it is current.
    const generation = (this.hydrations += 1);
    this.hydrated = false;
    // `present` is a constant *inside* the joined subquery, so it is NULL on exactly the rows
    // the FULL OUTER JOIN invented and non-NULL on every real floor row. Without it, "the floor
    // columns are all NULL" is ambiguous between "there are no floor rows" and "there is a floor
    // row and none of it is readable" — and those two want opposite answers, so the query has to
    // distinguish them rather than the loop guessing from the column values.
    const rows = await this.db.$queryRawUnsafe<
      Array<{
        principalKind: string | null;
        principalId: string | null;
        epoch: string | null;
        present: boolean | null;
        position: string | null;
      }>
    >(
      `SELECT f."principalKind", f."principalId", f."epoch", f."present", c."position"
         FROM (SELECT "position" FROM "LifecycleOutboxCursor" WHERE "consumer" = $1) c
         FULL OUTER JOIN (
           SELECT "principalKind", "principalId", "epoch"::text AS "epoch", true AS "present"
             FROM "AuthorizationFloor"
         ) f ON true`,
      this.consumer,
    );
    // Built aside and installed only on success, so a refusal cannot leave half a floor behind
    // for a later `hydrate()` to find. (`hydrated` was cleared on entry, which is what actually
    // keeps `floorFor` failing closed; this is belt as well as braces.)
    const loaded = new Map<string, number>();
    let stored: string | undefined;
    for (const row of rows) {
      if (row.position !== null) stored = row.position;

      // The FULL OUTER JOIN padding its right side: a cursor row and an empty floor table, which
      // is the ordinary state of a fresh deployment and must not be refused.
      if (row.present === null) continue;

      // Past here there really is a floor row, so every column of it has to be readable. Each is
      // NOT NULL, so this is already impossible through Prisma — and skipping it anyway would be
      // the one fail-*open* reading in the file, because a principal with no floor is a
      // principal whose revoked tokens all verify again. See the file header.
      const missing: string[] = [];
      if (row.principalKind === null) missing.push('"principalKind"');
      if (row.principalId === null) missing.push('"principalId"');
      if (row.epoch === null) missing.push('"epoch"');
      if (missing.length > 0) {
        // The remedy is spelled out because the obvious one is unsafe, and an operator staring
        // at a relay that will not start reaches for the obvious one. Deleting the row makes
        // hydration succeed immediately, which looks like a fix and is a permanent fail-open:
        // the stream is only replayable *ahead* of the cursor, so a floor whose bump the cursor
        // has already passed is not rebuildable from it. See the file header.
        throw new Error(
          `lifecycle outbox: the authorization floor row for ${String(row.principalKind)}:` +
            `${String(row.principalId)} has NULL ${missing.join(", ")}. Refusing to hydrate: an unusable ` +
            'floor must reject, not read as "nothing was revoked for this principal". This relay stays ' +
            "unavailable until the row is recovered, and deleting it is not on its own a recovery: once " +
            "this consumer's cursor is past the bump that wrote the row, nothing replays that event, so " +
            "a deleted row leaves the principal with no floor at all and the tokens its revocation " +
            'refused verify again. Recover either by restoring "epoch" from cadre-api\'s ' +
            "authorization_epoch table, which is the source of truth for this principal and survives a " +
            "restore intact, or - with the relay stopped, since a running one would write the cursor " +
            'forward again - by deleting this row *and* rewinding this consumer\'s row in ' +
            "\"LifecycleOutboxCursor\" to a position before that principal's bump, which is what makes " +
            "the replay that rebuilds it real. The rewind is not optional: deleting alone is the fix " +
            "that looks like one.",
        );
      }
      loaded.set(`${row.principalKind!}:${row.principalId!}`, epochAsNumber(row.epoch!));
    }
    // A cursor that cannot be parsed is refused here rather than reset. Resuming from the
    // beginning would be a redelivery storm; resuming from zero *silently* would be worse.
    const resume = stored === undefined ? OUTBOX_START : parsePosition(stored);

    // A newer hydration has already installed a fresher snapshot: this one's is stale by
    // definition, and installing it would lower floors that have since risen. Returning without
    // touching `hydrated` is correct in both directions - the newer call set it if it succeeded,
    // and left it clear if it did not.
    if (generation !== this.hydrations) return;
    this.floors.clear();
    for (const [key, epoch] of loaded) this.floors.set(key, epoch);
    this.cursor = resume;
    this.hydratedAt = this.monotonicNow();
    this.hydrated = true;
  }

  /**
   * What this consumer can say about itself without touching the database.
   *
   * Exists because a stalled consumer is otherwise invisible: nothing in the relay's behaviour
   * distinguishes "no revocations happened" from "revocations have stopped arriving", and only
   * the second is an incident. `server.ts` hands this to `GET /health`, and `start()` reads it
   * every tick, logging a line for as long as it reports the stream stale.
   *
   * `now` is a reading of the **monotonic** clock, not of the wall clock, so the staleness
   * window can be tested without waiting for it and cannot be defeated by the system clock
   * stepping backwards. See {@link LifecycleOutboxOptions.monotonicNow}.
   */
  status(now = this.monotonicNow()): OutboxStatus {
    // Hydration seeds the clock: it is the last moment this node is known to have read the
    // stream's state. Without it a relay would report stale for its first poll interval.
    //
    // The *later* of the two, not the poll with hydration as a fallback. `stale` is documented
    // as "neither a poll nor hydration has succeeded within the budget", and a precedence rule
    // does not say that: a successful rehydration after a long-ago poll would still report a
    // stalled stream, which is the doc claiming a property the code did not have.
    const marks = [this.lastPollAtMonotonic, this.hydratedAt].filter((mark) => mark !== undefined);
    const lastKnownGood = marks.length === 0 ? undefined : Math.max(...marks);
    return {
      ...(this.lastSuccessfulPollAt === undefined ? {} : { lastSuccessfulPollAt: this.lastSuccessfulPollAt }),
      stale: lastKnownGood === undefined || now - lastKnownGood > this.staleAfterMs,
      ...(this.lastPollError === undefined ? {} : { lastPollError: this.lastPollError }),
      pendingDisconnects: this.pending.size,
      floors: this.floors.size,
      cursorOvertaken: this.cursorOvertaken,
    };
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
    // Serialised here rather than only in `start()`, because `drain()` is public and `server.ts`
    // calls it directly as its pre-listen catch-up barrier. Two calls in flight share one
    // `this.cursor`, so neither skips an event — they read the same batch and do its work twice.
    // What they do break is the cursor: the one that finishes last assigns its own, older,
    // position to `this.cursor` and re-reads from there, while `writeCursor`'s GREATEST refuses
    // to move the durable row back and hands it the higher position instead — so this process
    // raises {@link OutboxStatus.cursorOvertaken} against itself and logs a competing writer
    // that does not exist.
    //
    // Queued rather than coalesced: a caller that asked to drain wants the stream drained *as of
    // its call*, and handing it an already-running drain's result would answer a question it did
    // not ask. The chain absorbs failures so one rejected drain cannot wedge every later one,
    // while still rejecting for the caller that owns it.
    const run = this.drainChain.then(
      async () => await this.drainOnce(),
      async () => await this.drainOnce(),
    );
    this.drainChain = run.catch(() => undefined);
    return await run;
  }

  private async drainOnce(): Promise<DrainResult> {
    try {
      const result = await this.pollStream();
      // Both clocks, for their two different jobs: the wall clock is what an operator reads, the
      // monotonic one is what staleness is measured from.
      this.lastSuccessfulPollAt = Date.now();
      this.lastPollAtMonotonic = this.monotonicNow();
      this.lastPollError = undefined;
      return result;
    } catch (err) {
      // Recorded, not swallowed: the caller still sees the failure, and `status()` now says the
      // stream has stopped moving. Authorization deliberately does not fail closed on it — see
      // `OutboxStatus.stale`.
      this.lastPollError = String(err);
      throw err;
    }
  }

  private async pollStream(): Promise<DrainResult> {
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
   *
   * # Why the handshake cannot slip between the raise and the sweep
   *
   * `checkToken` reads this map and the sweep reads the rooms, and neither is atomic with the
   * other, so the question is whether a handshake can read the *old* floor (and be admitted) and
   * still not be in its room when the sweep runs. Review finding 2 says it can. It cannot, and
   * the reason is an ordering property rather than a lock, so it is written down here — if
   * either half is restructured, this is the argument that has to be rechecked.
   *
   * The map is raised on the line below, in the continuation of `await this.upsertFloor(...)` —
   * a real Postgres round trip. Reaching that continuation means the event loop reached its I/O
   * phase, and reaching the I/O phase means the microtask and `nextTick` queues were drained
   * first. Now take a handshake that read the old floor: `floorFor` is a plain map lookup behind
   * an `async`, and everything from its resolution to `socket.join("user:<id>")` is microtask and
   * `nextTick` work with no I/O in it — the rest of `checkToken`, socket.io's middleware
   * continuation and its one `process.nextTick`, then `attachLive`'s connection handler, which
   * joins synchronously for both principal kinds (`live.ts`, the `user:` join and the `uplink:`
   * join are both reached before anything is awaited). So that work has already completed by the
   * time this line runs. The socket is in its room *before* the floor rises, let alone before
   * `flushPending` calls `fetchSockets`.
   *
   * The converse ordering is the case the sweep was written for: a handshake that reads the map
   * after it rises is refused by `checkToken` outright.
   *
   * Two things this does not cover, both by design. A live socket on *another* node is dropped
   * by that node's own consumer, which applies every event to its own map and re-runs the same
   * argument locally. And an HTTP request in flight with a stale token completes — it is one
   * request, not standing access, and the next one is refused.
   */
  private async applyBatch(batch: readonly LifecycleEvent[]): Promise<void> {
    for (const event of batch) {
      // Everything that is not an epoch bump is read past. See the file header: the tombstone
      // events belong to §10.1.2's confirmer, and an unknown type is skipped rather than
      // refused so that a newer `cadre-api` can add one without a coordinated deploy.
      if (event.type !== EPOCH_BUMPED) continue;
      if (event.epoch === undefined || event.epoch <= 0n) {
        // Fails the batch, so the cursor stays behind this event and the next poll re-reads it.
        // The column's CHECKs make it unreachable through the migration `cadre-api` ships today
        // — but that is a claim about a schema this file neither owns nor verifies, and logging
        // and continuing would move the cursor past an authorization event nothing re-reads.
        // The full argument, including what the resulting stall costs, is in the file header.
        throw new MalformedLifecycleEventError(
          `lifecycle outbox: ${EPOCH_BUMPED} at ${formatPosition(event.position)} for ` +
            `${event.subjectKind}:${event.subjectId} carries epoch ${String(event.epoch)}, which is not a ` +
            "generation number. Refusing to advance the cursor past a revocation this relay cannot apply: " +
            `inspect it with SELECT * FROM ${this.events()} WHERE seq = ${event.position.seq}, then set its ` +
            "epoch to the one that principal actually holds, which is its row in " +
            `${this.schema}.authorization_epoch - a lower guess is a revocation that silently does not ` +
            "hold, since the floor is a maximum. Revocations after it are not landing until this is cleared.",
        );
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
      this.trimPending(key);
    }
  }

  /**
   * Keep {@link pending} under {@link MAX_PENDING_DISCONNECTS}, evicting the oldest debt first.
   *
   * `Map` iterates in insertion order and `set` on an existing key does not reorder it, so the
   * first entry is the longest-owed — the one whose socket is most likely already gone, and the
   * one whose principal has had the longest to notice it cannot get a new token.
   */
  private trimPending(justAdded: string): void {
    while (this.pending.size > MAX_PENDING_DISCONNECTS) {
      const oldest = this.pending.keys().next();
      // Cannot happen while size exceeds a positive cap; the guard is here so a future cap of 0
      // cannot turn this into an infinite loop.
      if (oldest.done === true) return;
      const evicted = oldest.value === justAdded ? justAdded : oldest.value;
      this.pending.delete(evicted);
      this.log(
        `[relay] lifecycle outbox: more than ${MAX_PENDING_DISCONNECTS} disconnects are owed and the ` +
          `revocation handler is not draining them, so ${evicted} will not be dropped. Its floor is ` +
          "durable, so its tokens are still refused - only the already-open socket survives. Check why " +
          "the handler is failing.",
      );
    }
  }

  /**
   * Attempt every queued disconnect, keeping the ones that failed.
   *
   * This is what keeps the cursor honest. The cursor may advance past an event whose socket was
   * not dropped — the floor is durable by then, so the *token* is already refused — but the
   * relay must not forget that it still owes the drop, because §2.4 measured that nothing else
   * ever revalidates a live socket. A failed handler is therefore retried rather than logged and
   * lost: on the very next poll, and once every queued disconnect has failed
   * {@link FLUSH_FAILURES_BEFORE_BACKOFF} flushes running, on the first poll past the backoff
   * deadline instead. Returns how many principals were actually dropped.
   */
  private async flushPending(): Promise<number> {
    if (this.pending.size === 0 || !this.revocationHandler) return 0;
    // A handler that is gone rather than busy would otherwise be called once per principal per
    // poll, forever. See FLUSH_FAILURES_BEFORE_BACKOFF for why this cannot start at the first
    // failure.
    if (this.monotonicNow() < this.flushNotBefore) return 0;
    let revoked = 0;
    let failures = 0;
    let successes = 0;
    for (const [key, event] of [...this.pending]) {
      try {
        const dropped = await this.revocationHandler(event);
        this.pending.delete(key);
        successes += 1;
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
        failures += 1;
        this.log(
          `[relay] lifecycle outbox: could not disconnect ${event.principalKind}:${event.principalId}, ` +
            `will retry: ${String(err)}`,
        );
      }
    }
    // Only a *total* failure counts. A flush where anything at all succeeded is a handler that
    // works, and backing it off would delay the disconnects it can still perform.
    if (failures > 0 && successes === 0) {
      this.flushFailures += 1;
      if (this.flushFailures >= FLUSH_FAILURES_BEFORE_BACKOFF) {
        const delay = Math.min(
          this.pollIntervalMs * 2 ** (this.flushFailures - FLUSH_FAILURES_BEFORE_BACKOFF + 1),
          MAX_FLUSH_BACKOFF_MS,
        );
        // Measured from the moment the flush *finished*, not from when it started. A fully
        // failed flush of a large queue can itself take longer than the delay, and scheduling
        // from the start would leave the deadline already expired on return — defeating the
        // backoff in exactly the case it exists for. On the monotonic clock, so a wall clock
        // that steps back ten minutes does not turn a 60s deferral into a ten-minute one.
        this.flushNotBefore = this.monotonicNow() + delay;
      }
    } else {
      this.flushFailures = 0;
      this.flushNotBefore = 0;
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

  /**
   * Persist the cursor, **forward only**, and notice when the write does not take.
   *
   * The same `GREATEST` shape as the floor, and for a related reason: nothing stops two relay
   * processes being configured with one `CADRE_API_OUTBOX_CONSUMER`, and an unconditional upsert
   * lets whichever of them is *behind* stamp its lower position over the other's. See the file
   * header for what that costs and why an advisory lock is not taken instead.
   *
   * The comparison is on the pair, not the text: `'400:9' < '400:2'` is false as a string only
   * by luck of digit count, and `xid8` is unsigned 64-bit, so `numeric` is the type that holds
   * both halves exactly. It is fed by `split_part` on a value this class is the only writer of
   * and always writes through {@link formatPosition}; a hand-edited cursor that is not a pair of
   * integers raises here rather than being silently reinterpreted, which is the same posture as
   * {@link parsePosition}.
   *
   * `>=` rather than `>`, which matters only for the detection below: writing an equal position
   * is a numeric no-op either way, but taking `EXCLUDED` on equality means the row ends up
   * holding this process's canonical text. Under `>` a hand-written `00400:09` would be kept,
   * come back differing from the `400:9` we wrote, and be reported as a competing writer — an
   * alarm pointing at the wrong problem entirely.
   *
   * `RETURNING` makes the detection free: the row can only come back holding something other
   * than what we wrote if it already held a *higher* position, and this process never writes
   * backwards, so that is another writer under our name.
   *
   * What that detection is **not** is a test for whether this identity is shared, which is why
   * {@link OutboxStatus.cursorOvertaken} is named after the observation instead of after the
   * misconfiguration. Two processes that hydrated at the same cursor and read the same batch
   * write the same canonical text, so each sees its own write come back and neither is flagged;
   * they can run under one identity indefinitely — each doing the whole stream's work, neither
   * owning the row it writes — with nothing here noticing. Detecting *that* needs an
   * owner and a fencing token in the row — a lease — and the trade-off above (a wedged holder
   * stopping the healthy relay from consuming at all) is the reason this design does not take
   * one. So the flag catches the asymmetric case only, and the symmetric one is left to the
   * operator giving each process a distinct identity.
   */
  private async writeCursor(position: OutboxPosition): Promise<void> {
    const wanted = formatPosition(position);
    const rows = await this.db.$queryRawUnsafe<Array<{ position: string }>>(
      `INSERT INTO "LifecycleOutboxCursor" ("consumer", "position", "updatedAt")
       VALUES ($1, $2, now())
       ON CONFLICT ("consumer") DO UPDATE
         SET "position" = CASE
               WHEN (split_part(EXCLUDED."position", ':', 1)::numeric,
                     split_part(EXCLUDED."position", ':', 2)::numeric)
                 >= (split_part("LifecycleOutboxCursor"."position", ':', 1)::numeric,
                     split_part("LifecycleOutboxCursor"."position", ':', 2)::numeric)
               THEN EXCLUDED."position"
               ELSE "LifecycleOutboxCursor"."position"
             END,
             "updatedAt" = now()
       RETURNING "position"`,
      this.consumer,
      wanted,
    );
    const stored = rows[0]?.position;
    if (stored === undefined) {
      throw new Error(`lifecycle outbox: the cursor write for "${this.consumer}" returned nothing`);
    }
    if (stored === wanted) return;
    // Rising edge only: this repeats on every poll while the clash lasts, and a line per poll
    // would bury the rest of the log. `status()` carries the standing state, and `/health`
    // reports it for as long as it holds.
    const first = !this.cursorOvertaken;
    this.cursorOvertaken = true;
    if (first) {
      this.log(
        `[relay] lifecycle outbox: the cursor for consumer "${this.consumer}" is at ${stored}, ahead of the ` +
          `${wanted} this process just consumed to, so something else writes this cursor - another relay ` +
          "process on the same CADRE_API_OUTBOX_CONSUMER, or a hand-edited row. The row now records the " +
          "furthest any writer has reached rather than this process's own progress, so after a restart " +
          "this node resumes past events it never applied. If the other writer is a consumer process, " +
          "the floors themselves survive that - the floor table is shared and every floor is durable " +
          "before that process advances the cursor past its event - and what is lost is the guarantee " +
          "that every event is seen on every node, which the disconnect half of revocation is built on. " +
          "If the row was moved by hand, not even that holds: a cursor pushed past a bump nobody applied " +
          "loses that revocation permanently. Give every relay process a distinct consumer identity, and " +
          "do not edit this row forward. The symmetric case - two processes writing equal positions - " +
          "cannot be detected here at all.",
      );
    }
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
  async lag(): Promise<{ ready: bigint; withheld: bigint; oldestWithheldMs: number }> {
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
    if (row === undefined) return { ready: 0n, withheld: 0n, oldestWithheldMs: 0 };
    // `count(*)` is `bigint` and stays one: `Number()` on it rounds above 2^53, which would be a
    // backlog reported as a slightly different backlog with nothing to say it had been rounded.
    // The age is genuinely a float (`EXTRACT(EPOCH ...)`) and stays a number.
    return {
      ready: asBigInt(row.ready),
      withheld: asBigInt(row.withheld),
      oldestWithheldMs: Math.round(Number(row.oldest) * 1000),
    };
  }

  /** Begin polling. Idempotent. */
  start(): void {
    if (this.timer !== undefined) return;
    const tick = (): void => {
      if (this.draining) return; // a slow drain must not overlap itself into duplicate work
      this.draining = true;
      // A poll that has not completed for longer than the budget: said once per tick, because it
      // is the only thing that distinguishes a stopped stream from an idle one and a single line
      // at the moment it started would be long gone by the time anyone looked.
      const status = this.status();
      if (status.stale) {
        this.log(
          `[relay] lifecycle outbox: no poll has completed for over ${Math.round(this.staleAfterMs / 1000)}s` +
            `${status.lastPollError === undefined ? "" : ` (last error: ${status.lastPollError})`}. ` +
            "Floors already learned stay enforced, so nothing is being wrongly accepted that was not " +
            "accepted before - but no *new* revocation is landing on this node until polling resumes.",
        );
      }
      void this.drain()
        .then(async () => {
          const { withheld, oldestWithheldMs } = await this.lag();
          if (withheld > 0n && oldestWithheldMs >= this.lagWarnMs) {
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

/**
 * A driver's idea of a `bigint` as an actual one.
 *
 * Prisma hands back `BigInt` for `int8` today, but the same query through a different driver
 * yields a string or a number, and `Number()` on any of them is where a count silently rounds.
 *
 * A `number` that has already lost precision is refused rather than converted: `BigInt(x)` on it
 * produces an exact-looking bigint holding the *rounded* value, which is the same silent wrong
 * answer wearing a type that says otherwise. Only bigint and decimal text can be trusted.
 */
const asBigInt = (value: bigint | string | number): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`lifecycle outbox: the driver returned ${value} for a count, which is not an exact integer`);
  }
  return BigInt(value);
};
