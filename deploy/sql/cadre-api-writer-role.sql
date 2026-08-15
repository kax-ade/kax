-- The write privileges `cadre-api` needs after the identity table group is handed to it, and
-- the read privilege `cadre-relay` needs on the generation row that performs the handoff.
--
-- Companion to `cadre-api-reader-role.sql`, which grants SELECT only. That file is what lets
-- `cadre-api` serve the recovery *read* routes; on its own, every write after a cutover fails
-- with SQLSTATE 42501 -- authorised by the generation row and forbidden by Postgres.
--
-- Apply as a Postgres superuser, or as the owner of the tables below with CREATEROLE:
--
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/cadre-api-writer-role.sql
--
-- CREATEROLE is enough on every ordinary run. It is **not** enough to *correct* a
-- `cadre_api_writer` that somebody left SUPERUSER, REPLICATION or BYPASSRLS: PostgreSQL reserves
-- those three attributes to a superuser, measured on 17.10 -- a CREATEROLE owner gets
-- `permission denied to alter role`. So the attribute reset below runs only when an attribute is
-- actually wrong, and when one is, this file demands a superuser and says so rather than
-- silently converging on a role that bypasses every privilege check granted here.
-- (`cadre-api-reader-role.sql` has the same statement and an unconditional version of it; its
-- header's claim about CREATEROLE is optimistic for the same reason.)
--
-- Idempotent and safe to re-run. **Re-run it after any `prisma migrate reset` and after any
-- relay migration that recreates a table below** -- see "When to re-run".
--
-- Everything the reader file says about *why this is a file an operator applies and not a goose
-- migration* applies here unchanged and is not repeated: those migrations run on every boot and
-- would fail on a database Prisma has not touched, they would put `CREATE ROLE` on the runtime
-- credential's path, and a migration runs once where this needs to run again. Two things are
-- specific to this file and are the reason it exists separately:
--
--   * **A grant is not a cross-schema reference.** It creates no object in `api` -- it is an ACL
--     entry on the relay's table plus a `pg_shdepend` row -- so a Prisma reset cannot silently
--     cascade it away. It *does* go with the table when the table is dropped and recreated,
--     which `TestGrantsDoNotSurviveTheRelayRecreatingATable` measures.
--   * **Write privileges are not a cutover.** Holding them changes nothing until the generation
--     row names `cadre-api`, because every write asserts that row first (see
--     `packages/api/internal/writergen`). That is what makes it safe -- necessary, even -- to
--     apply this file long before the bump.
--
--
-- ============================================================================================
-- ORDERING. This is the part that turns a routine cutover into an outage if it is got wrong.
-- ============================================================================================
--
-- **The grant lands before the bump.** In full, §10.1's sequence with this file in it:
--
--   1. apply `cadre-api-reader-role.sql`   -- cadre-api can read
--   2. apply *this* file                   -- cadre-api may write; cadre-relay may assert
--   3. deploy the relay that asserts the generation (it is refused by nothing yet: it still
--      holds generation 1)
--   4. deploy `cadre-api` configured for the generation the bump will produce; watch it refuse
--      every write with the `ahead` verdict, which is the designed pre-flip state
--   5. **bump** the generation to `cadre-api`
--   6. flip the route
--
-- Steps 1-4 are all reversible and none of them changes who writes. Only step 5 does.
--
-- Doing 5 before 2 produces the worst version of this failure: a service the database says is
-- the writer, permitted to do nothing, while the relay -- correctly -- refuses every identity
-- write because it is no longer the holder. Nobody can write the account tables, and the fix
-- requires a superuser, at 3am.
--
-- Step 2 before step 3 matters for a different reason, and it is measured rather than assumed:
-- `to_regclass('api.writer_generation')` **raises 42501 rather than answering NULL** when the
-- schema exists and the calling role has no USAGE on it (PostgreSQL 17.10). So a relay that
-- asserts against a schema it cannot see fails *every* identity write, from the moment
-- `cadre-api` first creates that schema -- which is long before any cutover.
--
--
-- ============================================================================================
-- What this does NOT unblock, and it is not a privilege problem
-- ============================================================================================
--
-- The `identity` table group flips **atomically**: after the bump, `cadre-relay` is refused on
-- every write to `User`, `Device`, `RefreshToken`, `UserRecoveryWrap`, `RecoveryShare` and
-- `OrgRecoveryShare`. `cadre-api` today serves only the six *recovery* write routes. So
-- registration, device enrolment and **token refresh** -- `createRefreshToken`, which every
-- login performs -- would be refused by the relay and unimplemented by `cadre-api`.
--
-- No grant fixes that; it is a migration that is not finished. It is stated here because this
-- file is what an operator reads immediately before a cutover, and because the fence is what
-- made the gap visible: before the relay asserted, a bump would have left the relay writing
-- happily and produced two writers instead of an obvious refusal. **Do not perform step 5 until
-- `cadre-api` serves the rest of the identity write surface.**

BEGIN;

-- --------------------------------------------------------------------------------------------
-- The one thing to edit
-- --------------------------------------------------------------------------------------------
--
-- The login role the *relay* connects as, which needs to read the generation row. It is
-- deployment-specific -- there is no convention this file could assume -- so it is named once,
-- here, and every statement below reads it from this setting.
--
-- A custom GUC rather than a psql variable so this file works through anything that can send
-- SQL, and `SET LOCAL` so it reverts with this transaction rather than leaking onto the next
-- borrower of a pooled connection.
SET LOCAL cadre.relay_role = 'cadre';

-- If CADRE_API_DB_SCHEMA is not `api`, change this too. A schema name cannot be a parameter, so
-- the value is read from here by the statements that need it.
SET LOCAL cadre.api_schema = 'api';

-- A wrong role name must fail here rather than silently granting nothing: a relay that cannot
-- read the generation row refuses every identity write, and it would do so from the moment
-- `cadre-api` is deployed, with nothing connecting the outage to this file.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_setting('cadre.relay_role')) THEN
    RAISE EXCEPTION 'no role named %: set cadre.relay_role at the top of this file to the login '
                    'role the relay connects as', current_setting('cadre.relay_role');
  END IF;
  IF to_regnamespace(current_setting('cadre.api_schema')) IS NULL THEN
    RAISE EXCEPTION 'no schema named %: set cadre.api_schema to CADRE_API_DB_SCHEMA. Apply this '
                    'file after cadre-api has created its schema, and before the bump',
                    current_setting('cadre.api_schema');
  END IF;
END
$$;

-- --------------------------------------------------------------------------------------------
-- The role
-- --------------------------------------------------------------------------------------------
--
-- NOLOGIN, for the reason the reader file gives: this is a *group* role holding privileges, not
-- an account. The operator grants the existing `cadre-api` login role membership of it, so the
-- password stays in the deployment's secret store and never in this committed file.
--
-- The same login role is a member of `cadre_api_reader`, and that is deliberate rather than
-- redundant: `cadre-api` opens two pools over one credential (`db.DB.Reader` and `db.DB.Writer`,
-- distinguished by `default_transaction_read_only`), so the credential's privileges are the
-- union. The split into two group roles is what keeps *which* privilege came from where
-- auditable, and what lets an operator revoke the write half in one statement.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cadre_api_writer') THEN
    CREATE ROLE cadre_api_writer NOLOGIN;
  END IF;
END
$$;

-- Re-asserted, not left to the CREATE above. Same finding as the reader file: a
-- `cadre_api_writer` that already exists keeps whatever attributes it had, and one left
-- SUPERUSER by a hurried incident or a restored dump bypasses every check below while
-- `information_schema` still shows a tidy list.
--
-- Issued only when something is actually wrong, which is what lets a CREATEROLE owner run this
-- file at all: `ALTER ROLE ... NOSUPERUSER` is refused for anyone who is not a superuser, even
-- when the role is *already* NOSUPERUSER and the statement would change nothing. Checking first
-- means the common path needs no superuser and the one path that does gets Postgres's own
-- `permission denied to alter role` -- which is the correct place to stop, because the
-- alternative is a `cadre_api_writer` with SUPERUSER and a script that reported success.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'cadre_api_writer'
       AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole
            OR rolreplication OR rolbypassrls OR NOT rolinherit)
  ) THEN
    ALTER ROLE cadre_api_writer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
  END IF;
END
$$;

-- Memberships are privileges too, and additive: one write-capable parent undoes this file's
-- whole point of being narrow. This role is managed entirely here and holds none.
DO $$
DECLARE
  parent TEXT;
BEGIN
  FOR parent IN
    SELECT g.rolname
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'cadre_api_writer'
  LOOP
    EXECUTE format('REVOKE %I FROM cadre_api_writer', parent);
  END LOOP;
END
$$;

-- Re-runnable means "converges", not "adds". Revoking first is what makes a *removal* from the
-- list below take effect on the next run; without it, a table dropped from this file would keep
-- its grant forever and the file would stop describing reality.
--
-- **Every schema, not the two this file grants in.** Raised in review, and the case is real: the
-- footer says to re-run after changing CADRE_API_DB_SCHEMA, and a revoke scoped to the *new*
-- schema name leaves every privilege granted under the old one standing, invisibly, forever.
-- Since this role is created and owned entirely here and is granted nothing anywhere else, the
-- converging move is to strip it everywhere first and then grant what this file names -- which
-- also makes the run independent of what any previous run's settings were.
DO $$
DECLARE
  target TEXT;
BEGIN
  FOR target IN
    SELECT nspname FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
  LOOP
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM cadre_api_writer', target);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM cadre_api_writer', target);
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA %I FROM cadre_api_writer', target);
    EXECUTE format('REVOKE ALL PRIVILEGES ON SCHEMA %I FROM cadre_api_writer', target);
  END LOOP;
END
$$;

-- --------------------------------------------------------------------------------------------
-- The relay's tables: the exact verbs, on the exact tables
-- --------------------------------------------------------------------------------------------
--
-- **No `GRANT ... ON ALL TABLES`, and no `ALTER DEFAULT PRIVILEGES`.** Both would be less work
-- and both are refused here, for the reason the reader file states and which matters more on
-- the write side: `ALL TABLES` would hand `cadre-api` write access to every table the relay
-- ever adds -- `KeyGrant`, `SessionArchive`, `ArchiveChunk`, `Machine` -- and default privileges
-- would do it silently, at creation time, for tables nobody has designed the ownership of yet.
--
-- The verbs are per table rather than a blanket INSERT/UPDATE/DELETE, and this list is the
-- complete statement of what `internal/recovery`'s write path issues. The consequence, stated
-- rather than discovered: **a new write in `cadre-api` fails with `permission denied` until this
-- file is updated and re-run.** That is the intended behaviour, and a loud 42501 in a staging
-- deploy is the cheapest possible way to be told that the write surface grew.
--
-- USAGE on the schema is required before any table privilege has effect. It is granted by
-- `cadre-api-reader-role.sql` to the reader role; granted again here because a role's privileges
-- must not depend on which of two group roles a login happens to hold.
GRANT USAGE ON SCHEMA public TO cadre_api_writer;

-- `Session.SetUserRecoveryKey` writes `recoveryPublicKey` / `recoveryCodeWrap`, and nothing else
-- on this table -- so the grant names those two columns and not the table.
--
-- Column-level, raised in review, and it is worth more than tidiness: a table-level UPDATE would
-- let `cadre-api` rewrite `email`, `passwordHash` and `isAdmin` on every account, which is an
-- account-takeover surface for a service whose entire write path here is two opaque blobs.
--
-- It still covers `Session.HasRecoveryKey`, which reads `WHERE "id" = $1 FOR UPDATE`: a
-- row-locking clause requires UPDATE on *at least one column*, not on the table, measured on
-- PostgreSQL 17.10. No INSERT and no DELETE either: `cadre-api` creates no accounts and deletes
-- none.
GRANT UPDATE ("recoveryPublicKey", "recoveryCodeWrap") ON TABLE public."User" TO cadre_api_writer;

-- `Session.UpsertUserRecoveryWrap`: INSERT ... ON CONFLICT DO UPDATE, which needs both verbs.
-- No DELETE -- a wrap is replaced, never removed.
GRANT INSERT, UPDATE ON TABLE public."UserRecoveryWrap" TO cadre_api_writer;

-- `Session.ReplaceRecoveryShares`: delete the quorum, insert the new one. Never updated in
-- place, because a quorum half-replaced cannot be reconstructed by either half.
GRANT INSERT, DELETE ON TABLE public."RecoveryShare" TO cadre_api_writer;

-- `Session.ProvisionOrgRecovery` / `ClearOrgRecovery` set `recoveryMode` and
-- `orgRecoveryPublicKey`, and again only those. `Workspace` is not an identity table, but it is
-- written by the same two routes in the same transaction, so it is here -- with `name`,
-- `archiveEnabled` and `archiveRetentionDays` left out of reach.
GRANT UPDATE ("recoveryMode", "orgRecoveryPublicKey") ON TABLE public."Workspace" TO cadre_api_writer;

-- The org quorum, same delete-then-insert shape as the guardian one.
GRANT INSERT, DELETE ON TABLE public."OrgRecoveryShare" TO cadre_api_writer;

-- Deliberately absent, and this is the list to check against when the write surface grows:
-- `Device` and `RefreshToken`. They are in the `identity` table group and they flip with it, but
-- `cadre-api` has no code that writes them -- see "What this does NOT unblock" above. Granting
-- ahead of the code would make the eventual gap silent instead of a 42501 nobody can miss.

-- --------------------------------------------------------------------------------------------
-- The generation row itself
-- --------------------------------------------------------------------------------------------
--
-- Both services need SELECT, and -- this is the surprise -- both need some form of **UPDATE**,
-- including the one that never writes the row:
--
--   * `cadre-api` reads it with `SELECT ... FOR SHARE` in every write transaction and writes
--     `generation`, `holder` and `updated_at` in `Store.Bump`;
--   * `cadre-relay` reads it with `SELECT ... FOR SHARE` in every write transaction and writes
--     nothing at all.
--
-- **A row-locking clause requires UPDATE privilege**, measured on PostgreSQL 17.10: with SELECT
-- alone `SELECT ... FOR SHARE` fails `permission denied for table writer_generation`, SELECT +
-- DELETE fails too, and `FOR KEY SHARE` is refused on SELECT alone as well -- there is no weaker
-- lock that would do. A locking read is therefore impossible for a role that holds no UPDATE.
--
-- The relay's UPDATE is narrowed to `updated_at`, which is the whole point: UPDATE on *at least
-- one column* is enough to take the lock (measured), so granting the one column nobody's
-- correctness depends on buys the lock and nothing else. A relay holding this cannot bump itself
-- -- `UPDATE ... SET generation = 99, holder = 'cadre-relay'` is refused with 42501, checked --
-- so the ACL is a real second layer here rather than a formality it would have been under a
-- table-level grant.
--
-- It is a *second* layer and not the mechanism. §10.1's guarantee -- a writer that has been
-- bumped away cannot commit -- comes from the assertion living inside the write's transaction,
-- and would hold even if this grant were wider. The relay's code issues no UPDATE against this
-- table at all: `packages/relay/src/writer-generation.ts` builds one statement and it is a
-- locking read.
DO $$
DECLARE
  api_schema TEXT := current_setting('cadre.api_schema');
  relay_role TEXT := current_setting('cadre.relay_role');
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO cadre_api_writer', api_schema);
  EXECUTE format('GRANT SELECT, UPDATE ON TABLE %I.writer_generation TO cadre_api_writer', api_schema);

  -- The relay reads the same row from its own login role. Granted directly rather than through a
  -- group role, because the relay is not otherwise a member of anything this repository manages
  -- and inventing a `cadre_relay_*` group here would claim ownership of a role this file does
  -- not create.
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', api_schema, relay_role);
  EXECUTE format('GRANT SELECT, UPDATE (updated_at) ON TABLE %I.writer_generation TO %I',
                 api_schema, relay_role);
END
$$;

COMMIT;

-- --------------------------------------------------------------------------------------------
-- Granting the membership
-- --------------------------------------------------------------------------------------------
--
-- Not done here, because this file does not know the login role's name and must not invent one:
--
--     GRANT cadre_api_writer TO <the cadre-api login role>;
--
-- The *relay's* grants are direct, to the role named at the top of this file, and are the one
-- thing here that does not converge on its own: changing `cadre.relay_role` grants the new role
-- and leaves the old one holding the generation row. Raised in review. Revoking a role this file
-- did not create is not something it will do unasked, so do it by hand when the relay's account
-- changes:
--
--     REVOKE ALL ON <api schema>.writer_generation FROM <the old relay login role>;
--     REVOKE USAGE ON SCHEMA <api schema> FROM <the old relay login role>;
--
-- Revoking it is the fastest available rollback of the write half, and it leaves the reads
-- working:
--
--     REVOKE cadre_api_writer FROM <the cadre-api login role>;
--
-- That is *not* a substitute for bumping the generation back. It makes `cadre-api` fail its
-- writes with 42501 rather than refuse them cleanly, and the relay stays fenced out because the
-- generation row still names `cadre-api`. Roll a cutover back with a bump; use this to contain
-- an incident.
--
--
-- --------------------------------------------------------------------------------------------
-- When to re-run
-- --------------------------------------------------------------------------------------------
--
--   * after `prisma migrate reset`, or anything else that drops and recreates a relay table
--     (privileges are stored on the table and go with it);
--   * after `cadre-api` grows a write this file does not name;
--   * after changing CADRE_API_DB_SCHEMA, or the relay's login role;
--   * after a restore from a backup taken before the roles existed.
--
-- Verify with:
--
--     SELECT grantee, table_schema, table_name, privilege_type
--       FROM information_schema.table_privileges
--      WHERE grantee IN ('cadre_api_writer', 'cadre_api_reader')
--      ORDER BY grantee, table_schema, table_name, privilege_type;
--
-- Expect exactly: every `cadre_api_reader` row SELECT; `cadre_api_writer` holding INSERT+UPDATE
-- on `UserRecoveryWrap`, INSERT+DELETE on `RecoveryShare` and `OrgRecoveryShare`, and
-- SELECT+UPDATE on `writer_generation`. `User` and `Workspace` appear here as UPDATE, but the
-- privilege is *column-level*, which this view cannot show -- see the next query.
--
-- Column-level grants, including the relay's, which the query above does not cover at all:
--
--     SELECT grantee, table_schema, table_name, column_name, privilege_type
--       FROM information_schema.column_privileges
--      WHERE grantee NOT IN ('PUBLIC')
--        AND table_name IN ('User', 'Workspace', 'writer_generation')
--      ORDER BY grantee, table_name, column_name;
--
-- Expect `cadre_api_writer` on `User` limited to `recoveryPublicKey` / `recoveryCodeWrap`, on
-- `Workspace` limited to `recoveryMode` / `orgRecoveryPublicKey`, and the relay's login role
-- holding UPDATE on `writer_generation.updated_at` and on no other column of it. A relay role
-- holding UPDATE on `generation` or `holder` can bump itself.
--
-- Anything else means something granted more than these two files do -- including a grant to
-- `PUBLIC`, which both files deliberately leave alone and which the reader file explains how to
-- check.
