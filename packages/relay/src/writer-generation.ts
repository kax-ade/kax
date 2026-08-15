/**
 * The relay's half of the database-enforced writer generation (§10.1).
 *
 * # Why this exists
 *
 * `packages/api/internal/writergen` already asserts a per-table-group generation row, inside the
 * caller's transaction, on every recovery write `cadre-api` performs. The relay did not, which
 * left the fence **half-installed**: after a cutover the old relay pods were stopped by
 * *routing* rather than by the *database*, and a routing flip is not a writer flip. A request
 * admitted before Caddy's route changed can commit after Go has started writing, and no
 * deployment ordering fixes that because the two services share neither a clock nor an
 * admission gate. The database is the only thing they share, so the relay has to assert too.
 *
 * This module is the assertion. `store-prisma.ts` runs it as the first statement of the
 * transaction that performs every identity-table write.
 *
 * # The whole thing is one statement, and that is deliberate
 *
 * {@link identityAssertion} builds a `DO` block rather than a `SELECT` the caller inspects,
 * because three properties collapse into one round trip that way:
 *
 *  1. **Absence is a branch, not an error.** `to_regclass` answers NULL for a schema or table
 *     that is not there, so a deployment with no `api` schema takes the `RETURN` and the
 *     transaction proceeds untouched. A bare `SELECT ... FROM api.writer_generation` would
 *     raise 42P01 instead, which *aborts the transaction*, which would turn "cadre-api was
 *     never introduced here" into "no identity write can ever commit". See "Absence versus
 *     staleness" below.
 *  2. **The lock is transactional.** `FOR SHARE` inside the block is held until the caller's
 *     transaction ends: measured, not assumed — with this block open, a concurrent
 *     `SELECT ... FOR UPDATE` (which is what `writergen.Store.Bump` takes) blocks until commit.
 *     Postgres only opens a subtransaction for a `BEGIN ... EXCEPTION` block, and there is no
 *     `EXCEPTION` clause here, so nothing releases the lock early. **Do not add one.**
 *  3. **A refusal aborts the transaction by construction.** `RAISE EXCEPTION` is the refusal, so
 *     the write cannot commit even if a caller swallows the rejected promise — the same
 *     database-enforced property `writergen.Store.poison` reconstructs by hand in Go, obtained
 *     here for free because the check and the abort are the same statement.
 *
 * `FOR SHARE` and not `FOR UPDATE`, for the reason `writergen.Store.AssertWriter` gives: share
 * locks are compatible with each other and conflict with the exclusive lock a bump takes, so
 * every writer at the current generation may hold the assertion at once and a bump still waits
 * for all of them. `FOR UPDATE` would funnel every identity write in the relay through one row.
 *
 * # Absence versus staleness, and why they cannot be confused
 *
 * This is the one distinction that decides whether the change is safe to ship. "The mechanism is
 * not installed" must behave exactly as the relay behaved before this file existed; "the
 * mechanism is installed and says somebody else owns these tables" must refuse. They are
 * separated by *control flow inside a single statement*, not by interpreting an error:
 *
 *   - absent  -> `RETURN`. Nothing is raised, nothing is logged, no lock is taken. There is no
 *                error value in existence for a caller to misclassify.
 *   - stale   -> `RAISE EXCEPTION ... USING ERRCODE = 'CADR1'`.
 *
 * So the two never meet on a shared code path, and neither one is inferred from a SQLSTATE that
 * something else could also produce. In particular there is **no `catch` that treats a database
 * error as absence**: an error from this statement is always a refusal to write, never a licence.
 *
 * The one thing absence is deliberately *not* inferred from is a missing row in a table that
 * exists. That is {@link WriterGenerationRefused} too — the table being there is proof the
 * mechanism is installed, and a group with no owner on record means nobody knows who may write
 * it. `writergen` fails closed on the same case for the same reason.
 *
 * # What the relay must be able to read
 *
 * `to_regclass` returns NULL for a schema that is not there, but it **raises 42501 for a schema
 * that is there and that this role has no `USAGE` on** — measured against PostgreSQL 17.10, and
 * not what one would guess from its "returns NULL rather than raising" documentation. So a
 * deployment where `cadre-api` owns `api` and the relay's role cannot see it fails *every*
 * identity write from the moment `cadre-api` is first deployed, before any cutover.
 *
 * That is fail-closed and loud, which is the right direction, but it is a live outage risk at
 * deploy time rather than at cutover time. {@link WriterGenerationUnreadable} exists to make it
 * self-explaining, and `deploy/sql/cadre-api-writer-role.sql` grants what is needed. The
 * ordering is: **grant, then deploy this relay, then bump**.
 *
 * What is needed is `USAGE` on the schema and **`SELECT` *and* `UPDATE`** on
 * `writer_generation` — also measured, and also not what one would guess. A row-locking clause
 * requires UPDATE privilege: with SELECT alone `SELECT ... FOR SHARE` fails
 * `permission denied`, SELECT + DELETE fails too, and `FOR KEY SHARE` is no weaker.
 *
 * State the consequence rather than leave it implied: **privileges cannot stop the relay
 * bumping its own generation.** They cannot, given the above. The property §10.1 asks for is
 * that a writer which *has been* bumped away cannot commit, and that comes from the assertion
 * living in the write's transaction, not from an ACL. The one statement this module builds is a
 * locking read; it issues no UPDATE against that table anywhere.
 *
 * # What the relay claims
 *
 * A generation and a holder, exactly as `recovery.NewWriter` does on the Go side, and for the
 * reasons stated there:
 *
 *   - the holder is pinned to `cadre-relay` and is not configurable, because this process cannot
 *     honestly claim to be `cadre-api` and a constructor that let it would turn the `foreign`
 *     verdict — the duplicate-writer alarm — into something a config typo could silence;
 *   - the generation is configuration and is **not read from the database**, because deriving it
 *     from the row the assertion is about to compare against makes the comparison a tautology,
 *     and would make `Store.Bump`'s "bump to the same holder to fence every in-flight writer of
 *     that service" decorative.
 *
 * It defaults to 1: the value migration `00001_writer_generation.sql` seeds, held by
 * `cadre-relay`. That is the true state of the world in every deployment that has not performed
 * a cutover, so the default is the shipped state rather than a guess. A deployment that has
 * handed the group to `cadre-api` and later hands it back (a bump to generation 3 naming
 * `cadre-relay`) must set `CADRE_RELAY_IDENTITY_WRITER_GENERATION=3` — a relay still claiming 1
 * is `stale` and is refused, which is the correct answer to "this pod was configured before the
 * handoff it is now on the far side of".
 */

/** The table group these tables belong to. Matches `writergen.GroupIdentity`. */
export const IDENTITY_TABLE_GROUP = "identity";

/** What the relay claims to be. Matches `writergen.ServiceRelay`; deliberately not configurable. */
export const RELAY_HOLDER = "cadre-relay";

/**
 * The SQLSTATE a refusal is raised with.
 *
 * Five characters of `[A-Z0-9]`, in class `CA`, which PostgreSQL itself does not use — checked
 * against Appendix A, whose classes are 00-58 plus `F0`, `HV`, `P0` and `XX`. Picking an unused
 * class is what makes {@link isWriterGenerationRefusal} exact rather than a guess: no server
 * error, no driver error and no other statement in this codebase can produce this code, so a
 * refusal is never mistaken for a database fault and — far more importantly — a database fault
 * is never mistaken for something benign.
 */
export const WRITER_GENERATION_REFUSED_SQLSTATE = "CADR1";

/** The schema `cadre-api` owns in a stock deployment (`CADRE_API_DB_SCHEMA`). */
export const DEFAULT_API_SCHEMA = "api";

/** The generation migration 00001 seeds for the identity group, held by `cadre-relay`. */
export const DEFAULT_IDENTITY_GENERATION = 1;

/** What this relay presents to the generation row. */
export interface IdentityWriterClaim {
  /** The schema holding `writer_generation`, e.g. `api`. Interpolated, so it is validated. */
  readonly schema: string;
  /** The generation this process believes it holds. Never read from the database. */
  readonly generation: number;
}

/** The claim of a deployment that has configured nothing: the state migration 00001 leaves. */
export const DEFAULT_IDENTITY_CLAIM: IdentityWriterClaim = {
  schema: DEFAULT_API_SCHEMA,
  generation: DEFAULT_IDENTITY_GENERATION,
};

/**
 * The relay is not the writer of the identity tables. Terminal for this process: nothing about
 * retrying changes the row, and §10.1's answer is that the traffic belongs at `cadre-api`.
 *
 * The transaction that raised this is already rolled back, so the accompanying write left no
 * row — that is the property the acceptance test asserts, and it comes from the refusal and the
 * write being the same transaction rather than from anything this class does.
 */
export class WriterGenerationRefused extends Error {
  override readonly name = "WriterGenerationRefused";
  /** The server's message and DETAIL: the verdict, and both sides of the comparison. */
  readonly detail: string;

  constructor(detail: string) {
    super(
      `the identity table group is not held by ${RELAY_HOLDER}: this relay is fenced out of ` +
        `every identity write until it holds the generation again. ${detail}`,
    );
    this.detail = detail;
  }
}

/**
 * The generation row exists but this relay cannot read it — almost always a missing `USAGE` on
 * the schema `cadre-api` owns, or a missing `SELECT` on `writer_generation`.
 *
 * Deliberately **not** a {@link WriterGenerationRefused} and deliberately not swallowed: a role
 * that cannot read the row does not know who owns the tables, and "cannot check" must never
 * become "may write". Treating 42501 as absence would make revoking one grant a way to switch
 * the whole fence off.
 */
export class WriterGenerationUnreadable extends Error {
  override readonly name = "WriterGenerationUnreadable";

  constructor(schema: string, sqlstate: string, detail: string) {
    // The remedy differs by cause, and a message that names the wrong one sends an incident
    // toward grants when the problem is a migration (raised in review). Both still fail closed.
    const remedy =
      sqlstate === "42501"
        ? `Grant the relay's database role USAGE on "${schema}" and SELECT, UPDATE on ` +
          `"${schema}".writer_generation (deploy/sql/cadre-api-writer-role.sql) — UPDATE because a ` +
          "row-locking clause requires it, measured; and it must land before cadre-api is " +
          "deployed, not before the cutover."
        : `The table resolved and then could not be read, so "${schema}".writer_generation was ` +
          "dropped or replaced underneath this transaction. Check what is migrating this schema " +
          "rather than reaching for a grant.";
    super(
      `cannot read the writer generation in schema "${schema}" (SQLSTATE ${sqlstate}), so this ` +
        `relay cannot establish whether it may write the identity tables, and refuses to. ` +
        `${remedy} ${detail}`,
    );
  }
}

/**
 * What may be interpolated as a schema name. The same rule `config.ts` applies to
 * `CADRE_API_OUTBOX_SCHEMA` and `cadre-api`'s own `internal/schema` applies to
 * `CADRE_API_DB_SCHEMA`, because it is the same value.
 */
const BARE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const MAX_IDENTIFIER_LENGTH = 63;

/**
 * Builds the assertion for one claim. Throws on a claim that cannot be expressed safely.
 *
 * Throws rather than returning a statement that would be skipped: an unusable schema name is a
 * configuration error, and the degraded mode on offer — "write without asserting" — is the exact
 * outcome this file exists to prevent. Callers build this once, at construction, so a bad value
 * fails a boot rather than a request.
 *
 * A schema name cannot be a bind parameter, so validating it *is* the injection defence; the
 * generation is interpolated for the same reason (a `DO` block is a utility statement and takes
 * no parameters at all), which is why it is range-checked rather than trusted to be a number.
 */
export function identityAssertion(claim: IdentityWriterClaim): string {
  const { schema, generation } = claim;
  if (!BARE_IDENTIFIER.test(schema) || schema.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(
      `writer generation: schema "${schema}" is not a lower-case bare identifier ` +
        `([a-z_][a-z0-9_]*, at most ${MAX_IDENTIFIER_LENGTH} chars); it is interpolated into the ` +
        `assertion because a schema name cannot be a bind parameter`,
    );
  }
  if (schema === "public") {
    // `public` is Prisma's. Pointing the assertion there would find no `writer_generation`, take
    // the absent branch, and leave a relay that reports itself fenced-capable while asserting
    // nothing at all.
    throw new Error(
      'writer generation: the schema must not be "public": that is the relay\'s own ' +
        "Prisma-managed schema, and writer_generation lives in the schema cadre-api migrates",
    );
  }
  if (!Number.isSafeInteger(generation) || generation < 1) {
    // Generation 0 is not a valid holder state — migration 00001 has a CHECK saying so — and a
    // non-integer would be interpolated as something Postgres reads as a different number.
    throw new Error(
      `writer generation: the claimed generation must be a positive integer, not ${generation}; ` +
        "generation 0 is not a valid holder state (see the CHECK in migration 00001)",
    );
  }

  const table = `${schema}.writer_generation`;
  return `DO $cadre_writer_generation$
DECLARE
  current_generation BIGINT;
  current_holder     TEXT;
BEGIN
  -- Absence of the mechanism is not a refusal. A deployment that has never run cadre-api has no
  -- such schema, and must keep writing exactly as it did before this assertion existed.
  IF to_regclass('${table}') IS NULL THEN
    RETURN;
  END IF;

  -- FOR SHARE: held for the caller's whole transaction, compatible with other writers at this
  -- generation, and conflicting with the FOR UPDATE a cutover takes. This is what makes the
  -- assertion transactional rather than a pre-check.
  SELECT generation, holder
    INTO current_generation, current_holder
    FROM ${table}
   WHERE table_group = '${IDENTITY_TABLE_GROUP}'
     FOR SHARE;

  IF NOT FOUND THEN
    -- The table exists, so the mechanism is installed; this group simply has no owner on
    -- record. Fail closed, as writergen.AssertWriter does: an absent row is not "no owner, so
    -- anyone may write".
    RAISE EXCEPTION 'writer generation: table group % has no row in ${table}', '${IDENTITY_TABLE_GROUP}'
      USING ERRCODE = '${WRITER_GENERATION_REFUSED_SQLSTATE}',
            DETAIL = 'the writer-generation table exists, so the mechanism is installed, but no service is recorded as owning this group';
  END IF;

  -- IS DISTINCT FROM, not <>. Found in review, and it is the difference between failing open
  -- and failing closed: SQL comparison with NULL yields NULL, PL/pgSQL treats a NULL IF
  -- condition as false, so a row holding (NULL, NULL) -- a restored dump, a view standing in
  -- for the table, a column whose NOT NULL drifted away -- would sail straight through an
  -- inequality test on both columns and authorise the write. A malformed row is a database
  -- nobody can vouch for, which is the one state that must never read as permission.
  IF current_generation IS DISTINCT FROM ${generation}
     OR current_holder IS DISTINCT FROM '${RELAY_HOLDER}' THEN
    -- The verdict vocabulary is writergen.Decide's, and the order is too: generation before
    -- holder, so a routine cutover reports 'stale' rather than sending an operator hunting a
    -- duplicate-writer incident. 'malformed' is this side's addition, for the NULLs writergen
    -- cannot see because Go scans them into non-nullable fields and errors first.
    RAISE EXCEPTION 'writer generation refused for table group %: %',
        '${IDENTITY_TABLE_GROUP}',
        CASE
          WHEN current_generation IS NULL OR current_holder IS NULL THEN 'malformed'
          WHEN ${generation} < current_generation THEN 'stale'
          WHEN ${generation} > current_generation THEN 'ahead'
          ELSE 'foreign'
        END
      USING ERRCODE = '${WRITER_GENERATION_REFUSED_SQLSTATE}',
            DETAIL = format(
              'claimed generation %s as %L, database holds generation %s held by %L',
              ${generation}, '${RELAY_HOLDER}', current_generation, current_holder);
  END IF;
END
$cadre_writer_generation$;`;
}

/** The narrow slice of a Prisma client or transaction this needs. */
export interface RawExecutor {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/** The narrow slice needed to look the mechanism up in the catalog at boot. */
export interface RawQuerier {
  $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * Where a `writer_generation` table exists in this database, and whether the configured schema
 * is one of them. For a boot-time check and a boot-time log line, never for a write decision.
 */
export interface MechanismLocation {
  /** Every schema in this database holding a table called `writer_generation`. */
  readonly schemas: readonly string[];
  /** Whether the configured schema is one of them. */
  readonly configured: boolean;
}

export const locateWriterGeneration = async (db: RawQuerier, schema: string): Promise<MechanismLocation> => {
  const rows = await db.$queryRawUnsafe<Array<{ schema: string }>>(
    `SELECT n.nspname AS schema
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'writer_generation' AND c.relkind = 'r'
      ORDER BY n.nspname`,
  );
  const schemas = rows.map((row) => row.schema);
  return { schemas, configured: schemas.includes(schema) };
};

/**
 * The one hole {@link identityAssertion} cannot close by itself, closed at boot.
 *
 * A schema name that matches nothing is indistinguishable, per-write, from a deployment where
 * `cadre-api` was never introduced: `to_regclass` answers NULL either way and the relay writes
 * unfenced. That is the price of permitting absence at all — and it is a *misconfiguration*, so
 * it belongs at startup, where an operator is looking, rather than being paid for on every
 * write.
 *
 * So: if a `writer_generation` table exists in this database and it is not in the configured
 * schema, this relay has been pointed at the wrong place, and the mechanism it would silently
 * skip is one somebody installed on purpose. Returns the message a caller should refuse to
 * start with, or null.
 *
 * Deliberately **not** a refusal when no such table exists anywhere: that is the legitimate
 * "never installed" case, and it is also the state during the seconds `cadre-api` first boots
 * and creates its schema before goose runs. Failing closed there would let a failed `cadre-api`
 * migration take the relay's identity writes down with it, and it would prevent no
 * two-writer situation at all — `writergen.AssertWriter` refuses `cadre-api` outright while the
 * row it reads does not exist.
 */
export const misconfiguredSchemaProblem = (location: MechanismLocation, schema: string): string | null => {
  if (location.configured || location.schemas.length === 0) return null;
  return (
    `the writer-generation mechanism is installed in this database (schema${location.schemas.length > 1 ? "s" : ""} ` +
    `${location.schemas.map((s) => `"${s}"`).join(", ")}) but this relay is configured to assert against ` +
    `"${schema}", where there is no writer_generation table. It would therefore write the identity ` +
    `tables without asserting anything, which is the two-writer hazard the mechanism exists to ` +
    `remove. Set CADRE_API_DB_SCHEMA to the schema cadre-api owns.`
  );
};

/**
 * A Prisma raw-query failure, reduced to the SQLSTATE and message it carries.
 *
 * Structural rather than `instanceof PrismaClientKnownRequestError` so this module does not
 * depend on the client, and so a test can drive every branch with a plain object.
 */
const rawErrorMeta = (error: unknown): { code: string; message: string } | null => {
  if (typeof error !== "object" || error === null) return null;
  const meta = (error as { meta?: unknown }).meta;
  if (typeof meta !== "object" || meta === null) return null;
  const code = (meta as { code?: unknown }).code;
  const message = (meta as { message?: unknown }).message;
  if (typeof code !== "string") return null;
  return { code, message: typeof message === "string" ? message : String(error) };
};

/** Whether an error is this relay being told it does not hold the identity generation. */
export const isWriterGenerationRefusal = (error: unknown): error is WriterGenerationRefused =>
  error instanceof WriterGenerationRefused;

/** SQLSTATEs that mean "the row is there and this role may not look at it". */
const UNREADABLE_SQLSTATES = new Set([
  "42501", // insufficient_privilege — no USAGE on the schema, or no SELECT on the table
  "3F000", // invalid_schema_name
  "42P01", // undefined_table: to_regclass saw it, the SELECT did not. A concurrent drop.
]);

/**
 * Runs the assertion on `executor`, which **must** be the transaction that will perform the
 * write. Passing a pooled client instead turns this into a pre-check on some other connection,
 * which permits exactly the race it exists to prevent — and is the mutation the DB-live test
 * `refuses a stale relay's identity write and leaves no row` is built to catch.
 *
 * Resolves when this relay may write, or when no generation mechanism is installed. Rejects
 * otherwise, with the caller's transaction already aborted by the server.
 */
export async function assertIdentityWriterGeneration(
  executor: RawExecutor,
  assertion: string,
  schema: string,
): Promise<void> {
  try {
    await executor.$executeRawUnsafe(assertion);
  } catch (error) {
    const raw = rawErrorMeta(error);
    if (raw?.code === WRITER_GENERATION_REFUSED_SQLSTATE) {
      throw new WriterGenerationRefused(raw.message);
    }
    if (raw !== null && UNREADABLE_SQLSTATES.has(raw.code)) {
      throw new WriterGenerationUnreadable(schema, raw.code, raw.message);
    }
    // A dead connection, a cancelled query, a pool timeout. Rethrown unchanged, and emphatically
    // not converted into a success: an assertion that did not run is an assertion that failed.
    throw error;
  }
}
