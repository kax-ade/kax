-- The SELECT-only role `cadre-api` reads the relay's tables through.
--
-- Apply as a Postgres superuser (or as the owner of the tables below, with CREATEROLE):
--
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/cadre-api-reader-role.sql
--
-- Idempotent and safe to re-run. **Re-run it after any `prisma migrate reset` and after any
-- relay migration that adds a table `cadre-api` must read** -- see "When to re-run" below.
--
--
-- ============================================================================================
-- Why this is a file an operator applies, and not a goose migration
-- ============================================================================================
--
-- The obvious home for this is `packages/api/migrations/`, alongside the other DDL this
-- service owns. It is the wrong home, for three reasons, each of which turns into an outage:
--
--  1. **Those migrations run on every boot** (`db.Migrate`, called unconditionally from
--     main.go). A `GRANT ... ON public."User"` fails when that table does not exist -- which is
--     every fresh database, every test database, and any environment where the relay's Prisma
--     migrations have not run yet. `cadre-api` would fail to start because of a table another
--     service owns.
--  2. **They require no special privilege today.** `CREATE ROLE` requires CREATEROLE or
--     superuser, and a GRANT requires ownership of the target. Putting either on the boot path
--     means the service's ordinary runtime credential needs privileges it should not have, or
--     the boot fails.
--  3. **A migration runs once; this needs to run again.** goose records a version and will not
--     re-apply it. A `prisma migrate reset` drops and recreates the relay's tables, and a
--     table's privileges are stored on the table -- so the grants go with it and the recorded
--     migration will not bring them back. There is a regression test for exactly this
--     (`TestGrantsDoNotSurviveTheRelayRecreatingATable`).
--
-- The related standing rule -- *`api` DDL must not reference `public`, because a Prisma reset
-- silently cascade-drops cross-schema references* -- is a different hazard and, for a GRANT,
-- does **not** apply. A GRANT creates no object in `api`: it is an ACL entry on the *relay's*
-- table (`pg_class.relacl`) plus a `pg_shdepend` row tying the role to it. So there is nothing
-- in `api` for a reset to cascade into, and the failure mode inverts. A cascade-dropped foreign
-- key leaves the `api` table standing with its guarantee silently gone; a dropped grant leaves
-- the role standing with its privilege gone, and the very next query says
-- `permission denied for table User`. Loud beats silent -- which is the whole reason this is a
-- re-runnable script and not a one-shot migration.
--
--
-- ============================================================================================
-- What this buys over what is already there
-- ============================================================================================
--
-- `cadre-api` already refuses to write these tables twice: its recovery/identity repositories
-- have no write path (asserted by reflection over their method sets), and their pool runs
-- `default_transaction_read_only=on`. Neither is a capability boundary. The first is protected
-- by code review; the second is *session state*, so anything holding that pool can undo it with
-- `SET default_transaction_read_only = off`, and it says nothing about temporary objects or a
-- VOLATILE function's side effects.
--
-- Privileges are the boundary. Connected as a member of this role, a write is refused by the
-- server with SQLSTATE 42501 whatever the session settings say, and there is no statement the
-- session can issue to grant itself more.
--
--
-- ============================================================================================
-- Deliberately NOT `GRANT SELECT ON ALL TABLES`, and no ALTER DEFAULT PRIVILEGES
-- ============================================================================================
--
-- Both would be less work and both are refused here. The table list below is the *complete*
-- statement of what `cadre-api` reads from the relay, and keeping it explicit is what makes
-- that statement checkable: `ALL TABLES` would silently extend read access to every table the
-- relay ever adds -- `KeyGrant`, `SessionArchive`, `ArchiveChunk` -- which is the opposite of
-- the ownership boundary this whole migration exists to draw.
--
-- The consequence, stated rather than discovered: **when the relay adds a table `cadre-api`
-- needs, the read fails with `permission denied` until this file is updated and re-run.** That
-- is the intended behaviour. A new relay table becoming readable by another service without
-- anyone deciding so is the failure this trades against, and a loud `permission denied` in a
-- staging deploy is the cheapest possible way to be told.

BEGIN;

-- --------------------------------------------------------------------------------------------
-- The role
-- --------------------------------------------------------------------------------------------
--
-- NOLOGIN, and that is the design: this is a *group* role holding privileges, not an account.
-- The operator creates the login role separately (see deploy/README.md) and grants it
-- membership, so the password lives in the deployment's secret store and never in this file --
-- which is committed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cadre_api_reader') THEN
    CREATE ROLE cadre_api_reader NOLOGIN;
  END IF;
END
$$;

-- The attributes are re-asserted **unconditionally**, not left to the CREATE above.
--
-- Found in review, and it matters: `CREATE ROLE ... NOLOGIN` runs only when the role is absent,
-- so a `cadre_api_reader` that already exists keeps whatever it had. A role left SUPERUSER --
-- from a hurried incident, a restored dump, or a name collision -- bypasses every privilege
-- check below while `information_schema` still shows a tidy list of SELECTs. The script would
-- claim to converge and would not.
ALTER ROLE cadre_api_reader
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;

-- Memberships are privileges too, and they are additive: membership in one write-capable role
-- undoes this whole file. This role exists for exactly one purpose and is managed entirely by
-- this script, so it holds no memberships at all.
--
-- (Membership *of* this role -- the login account created by the operator -- is granted the
-- other way round and is untouched by this.)
DO $$
DECLARE
  parent TEXT;
BEGIN
  FOR parent IN
    SELECT g.rolname
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'cadre_api_reader'
  LOOP
    EXECUTE format('REVOKE %I FROM cadre_api_reader', parent);
  END LOOP;
END
$$;

-- Re-runnable means "converges", not "adds". Revoking first is what makes a *removal* from the
-- table list below take effect on the next run: without it, a table dropped from this file
-- would keep its grant forever, and the file would stop describing reality.
--
-- Both schemas, not just `public`. Another review finding, and measured: a table-level
-- `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public` *does* take column-level grants in that
-- schema with it (checked against `information_schema.column_privileges`), but it reaches
-- nothing outside `public` -- so a stray grant on `api.lifecycle_event` or `api.writer_generation`
-- would have survived every re-run of this file.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM cadre_api_reader;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA api FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA api FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA api FROM cadre_api_reader;
REVOKE ALL PRIVILEGES ON SCHEMA api FROM cadre_api_reader;

-- --------------------------------------------------------------------------------------------
-- The relay's tables: SELECT and nothing else
-- --------------------------------------------------------------------------------------------
--
-- USAGE on the schema is required before any table privilege has effect; it conveys no access
-- to anything not named below.
GRANT USAGE ON SCHEMA public TO cadre_api_reader;

-- Identity (internal/identity): the account tables.
GRANT SELECT ON TABLE
  public."User",
  public."Device",
  public."RefreshToken"
TO cadre_api_reader;

-- `GET /auth/verify?token=` resolves a confirmation token to the account it confirms, on the
-- *write* pool -- which draws its SELECT from this role, since the writer file grants none on
-- `public`. The consume statement's WHERE clause reads `tokenHash`, `consumedAt` and `expiresAt`
-- and its RETURNING reads `userId`, so without this the route answers 500 to every confirmation
-- link in a verifying deployment.
--
-- SELECT only. The INSERT and the single-column UPDATE that spends a token are granted in
-- `cadre-api-writer-role.sql`; nothing here may write this table.
GRANT SELECT ON TABLE public."EmailVerification" TO cadre_api_reader;

-- `POST /auth/device/poll` resolves a device code to the request row it names, on the write
-- pool -- which draws its SELECT from this role, since the writer file grants none on `public`.
-- Without this the poll answers 500 to every CLI login the moment the route flips.
--
-- SELECT only. The consumption is an UPDATE of `status` alone and is granted in
-- `cadre-api-writer-role.sql`; nothing here may write this table.
--
-- Note that `DeviceAuthRequest` is **not** in the `identity` table group and does not flip with
-- it: `/auth/device/start` and `/auth/device/approve` stay the relay's and keep writing this same
-- table after the bump. Both services writing one table is exactly what the writer generation
-- exists to prevent, and it is safe here only because the columns are disjoint -- the relay
-- inserts requests and moves them to `approved`/`denied`, and `cadre-api` only ever moves an
-- `approved` row to `consumed`, in one conditional statement under a row lock.
GRANT SELECT ON TABLE public."DeviceAuthRequest" TO cadre_api_reader;

-- `POST /auth/verify` resolves a signed challenge to a principal, and a public key that is not a
-- device's may still be a *machine's* -- that second lookup is the whole of how a machine
-- authenticates. Without this grant the route answers 401 to every uplink, which is an outage
-- that looks like a credential problem on every machine at once.
--
-- SELECT on the table and no more: `Machine` is not in the `identity` table group and does not
-- flip with it, so `cadre-api` reading it is a read across a boundary the relay still owns
-- entirely.
GRANT SELECT ON TABLE public."Machine" TO cadre_api_reader;

-- Personal recovery (internal/recovery): the wraps and the guardian shares. `User` above also
-- carries `recoveryPublicKey` / `recoveryCodeWrap`.
GRANT SELECT ON TABLE
  public."UserRecoveryWrap",
  public."RecoveryShare"
TO cadre_api_reader;

-- Org recovery, and the workspace membership its authorization gate reads. `WorkspaceMember` is
-- the whole of `effectiveRole` for a workspace-scoped check -- see
-- recovery.Repository.WorkspaceRole for why that reduction holds.
GRANT SELECT ON TABLE
  public."OrgRecoveryShare",
  public."Workspace",
  public."WorkspaceMember"
TO cadre_api_reader;

-- --------------------------------------------------------------------------------------------
-- The one grant outside `public`
-- --------------------------------------------------------------------------------------------
--
-- The same pool that reads the tables above also reads `authorization_epoch` -- §4.3's
-- revocation floor, which `internal/auth` consults on every authenticated request. It lives in
-- the schema `cadre-api` owns, so this is a grant to itself rather than across the boundary,
-- but without it the role cannot serve a single request and "SELECT on the relay's tables" would
-- be a role that cannot run the service.
--
-- SELECT only, and on that one table: the reader must not see `lifecycle_event`,
-- `resource_tombstone` or `writer_generation`, none of which it reads.
--
-- **If CADRE_API_DB_SCHEMA is not `api`, change the two lines below.** The schema name is
-- configuration and static SQL cannot carry a variable; a wrong name here fails loudly on the
-- first authenticated request rather than silently.
GRANT USAGE ON SCHEMA api TO cadre_api_reader;
GRANT SELECT ON TABLE api.authorization_epoch TO cadre_api_reader;

COMMIT;

-- --------------------------------------------------------------------------------------------
-- When to re-run
-- --------------------------------------------------------------------------------------------
--
--   * after `prisma migrate reset`, or anything else that drops and recreates a relay table
--     (the grants are stored on the table and go with it);
--   * after a relay migration adds a table `cadre-api` must read (add it above first);
--   * after changing CADRE_API_DB_SCHEMA;
--   * after a restore from a backup taken before the role existed.
--
-- Verify with:
--
--     SELECT table_name, privilege_type
--       FROM information_schema.table_privileges
--      WHERE grantee = 'cadre_api_reader'
--      ORDER BY table_schema, table_name;
--
-- Every row must say SELECT. Anything else means something granted more than this file does.
--
--
-- ============================================================================================
-- What this file cannot do for you
-- ============================================================================================
--
-- Postgres privileges are **additive**: a role holds what it was granted, plus what any role it
-- belongs to was granted, plus what was granted to `PUBLIC`. This script normalises the first
-- two -- it owns this role outright and strips its memberships above -- but it deliberately
-- does not touch `PUBLIC`, because revoking there would hit the relay and every other account
-- on the database, which is not a change a `cadre-api` script gets to make.
--
-- So on a cluster where somebody has granted write privileges to `PUBLIC`, this role inherits
-- them and the boundary is not what it says on the tin. That is a pre-existing misconfiguration
-- rather than something introduced here, and it is checkable:
--
--     SELECT table_schema, table_name, privilege_type
--       FROM information_schema.table_privileges
--      WHERE grantee = 'PUBLIC' AND privilege_type <> 'SELECT';
--
-- Expect no rows. The same reasoning applies to `SECURITY DEFINER` functions executable by
-- `PUBLIC`, which run with their owner's privileges regardless of the caller's.
