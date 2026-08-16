-- The `public` baseline: the 23 tables `cadre-api` inherits from the relay's 23 Prisma
-- migrations, collapsed into one CREATE (spec 2026-08-16-delete-the-typescript-relay §8).
--
-- # Every identifier here is qualified `public."Name"`, and that is the inverse of the rule
-- # migrations 00001 and 00002 follow
--
-- Those two are deliberately **unqualified**, because the migrating connection's `search_path`
-- is the single schema `cadre-api` owns (internal/db.open) and an unqualified CREATE therefore
-- cannot land in `public` -- the schema Prisma diffs. This file has the opposite job: it *is*
-- Prisma's schema, taken over. With `public` absent from the search path, an unqualified
-- `CREATE TABLE "User"` here would land in `api` and every `public."User"` in internal/ would
-- raise 42P01 against a database whose migrations reported success. So the qualification is not
-- style: it is the only thing putting these tables where the code looks for them, and the drift
-- test (internal/dbtest/baseline_test.go) runs the whole migration set with `search_path=api`
-- precisely so that a forgotten `public.` shows up as a missing table rather than passing.
--
-- # Transcribed, not rewritten
--
-- The DDL below is `pg_dump`'s output for `migrations/testdata/prisma-reference.sql` verbatim,
-- minus the three tables of §2.4 and plus goose's markers. Quoted PascalCase names and
-- `timestamp(3) without time zone` are preserved exactly: every query in internal/ spells
-- `public."User"."createdAt"`, and Prisma's `@db.Timestamp(3)` millisecond precision decides what
-- a round-trip returns. Renaming to snake_case or widening a timestamp would be a rewrite of the
-- callers disguised as a migration.
--
-- # What is deliberately absent
--
-- Three of the reference's 26 tables are not created, all dead code (§2.4):
--
--   * `AuthorizationFloor`      -- TypeScript-only; Go reads `api.authorization_epoch`
--                                  (internal/auth/floor.go:23).
--   * `LifecycleOutboxCursor`   -- TypeScript-only consumer cursor; Go is not that consumer.
--   * `Invite`                  -- backs `POST /invites`, a permanent 410 tombstone
--                                  (packages/relay/src/app.ts:1478). Its one foreign key,
--                                  `Invite_createdByUserId_fkey` -> `User`, goes with the table,
--                                  which is why this file has 23 foreign keys and the reference
--                                  has 24. No other constraint referenced any of the three.
--
-- Totals: 23 tables, 23 primary keys, 34 indexes, 23 foreign keys, 1 extension. The allow-list in
-- internal/dbtest/baseline_test.go names those three tables and nothing else, so any other
-- difference from the reference fails a test rather than being discovered in production.
--
-- # What this file broke the moment it existed, measured rather than expected
--
-- Nothing about the schema, and three things about everything that assumed `public` was somebody
-- else's. All three followed from the collapse being half done, not from the DDL below, and all
-- three were loud -- 42P07 naming the table -- rather than silent. Two are since resolved and are
-- kept here because the reasoning is what makes the third readable:
--
--   1. **`cadre-api` can no longer boot against a Prisma-populated database.** Applying this to
--      the development database, which still holds the relay's 26 tables, raises 42P07 on the
--      first CREATE. That is the intended direction: §5 step 6 proves the baseline on a *newly
--      created* database and step 11 re-seeds, because with no production data there is no
--      reason to make a running system cross a schema boundary. It is stated here because
--      "migrations are idempotent" is otherwise a reasonable thing to assume of a boot path.
--      **Still true, and permanent.**
--   2. **The "goose creates nothing in public" fence failed by construction.** It is what made
--      migrations 00001 and 00002's unqualified DDL safe, and this file is the deliberate
--      exception to it. *Resolved:* the fence now applies up to 00002 only and is named
--      `internal/db.TestUnqualifiedMigrationsCreateNothingInPublic`, which keeps the original
--      property exactly rather than widening it with an allow-list of this file's 23 tables.
--   3. **140 tests across internal/{db,accounts,recovery,server} failed with 42P07.** They called
--      `dbtest.Create*Tables` -- transcribed fixture DDL -- into `public` and *then*
--      `db.Migrate()`, so this baseline collided with tables the fixture had already created.
--      *Resolved:* `dbtest.Create*Tables` now runs these migrations instead
--      (internal/dbtest/migrate.go), so the fixture DDL is gone and the second migration is a
--      no-op. That was one seam, not a rewrite of eight packages' test setup.

-- +goose Up

-- pgcrypto lives in `public` in the reference and is installed the same way here. `IF NOT EXISTS`
-- is pg_dump's own form and it is what makes this statement safe on a database that already has
-- it -- pgcrypto is trusted since Postgres 13, so a database owner may create it without
-- superuser.
-- +goose StatementBegin
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
-- +goose StatementEnd

-- --- tables ------------------------------------------------------------------------------

-- +goose StatementBegin
CREATE TABLE public."ArchiveChunk" (
    "archiveId" text NOT NULL,
    index integer NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL,
    "objectKey" text NOT NULL,
    nonce text DEFAULT ''::text NOT NULL,
    size integer DEFAULT 0 NOT NULL,
    confirmed boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "confirmedAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."ArchiveKeyWrap" (
    "archiveId" text NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL,
    recipient text NOT NULL,
    boxed text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."AuthKey" (
    id text NOT NULL,
    "tokenHash" text NOT NULL,
    "workspaceId" text NOT NULL,
    "createdByUserId" text NOT NULL,
    role text NOT NULL,
    name text NOT NULL,
    "maxUses" integer DEFAULT 1 NOT NULL,
    uses integer DEFAULT 0 NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."Device" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "publicKey" text NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "revokedAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."DeviceAuthRequest" (
    id text NOT NULL,
    "deviceCodeHash" text NOT NULL,
    "userCode" text NOT NULL,
    status text NOT NULL,
    "deviceKind" text NOT NULL,
    "devicePublicKey" text,
    "userId" text,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."EmailVerification" (
    "tokenHash" text NOT NULL,
    "userId" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "consumedAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."KeyGrant" (
    "machineId" text NOT NULL,
    scope text NOT NULL,
    "sessionId" text DEFAULT ''::text NOT NULL,
    "granteeUserId" text NOT NULL,
    "boxedKey" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "granteeDeviceId" text DEFAULT ''::text NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."Machine" (
    id text NOT NULL,
    "publicKey" text NOT NULL,
    name text NOT NULL,
    "ownerUserId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "workspaceId" text,
    "fenceEpoch" integer DEFAULT 0 NOT NULL,
    "fenceWriterId" text,
    "fenceClaimedAt" timestamp(3) without time zone,
    "fenceConflictCount" integer DEFAULT 0 NOT NULL,
    "fenceConflictAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."MachineFence" (
    "machineId" text NOT NULL,
    "fenceEpoch" integer DEFAULT 0 NOT NULL,
    "fenceWriterId" text,
    "fenceClaimedAt" timestamp(3) without time zone,
    "fenceConflictCount" integer DEFAULT 0 NOT NULL,
    "fenceConflictAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."OrgRecoveryShare" (
    id text NOT NULL,
    "workspaceId" text NOT NULL,
    "adminDeviceId" text NOT NULL,
    threshold integer NOT NULL,
    "totalShares" integer NOT NULL,
    "sealedShare" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "orgRecoveryPublicKey" text
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."ProjectCheckout" (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "machineId" text NOT NULL,
    path text NOT NULL,
    "daemonProjectId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."RecoveryShare" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "guardianDeviceId" text NOT NULL,
    threshold integer NOT NULL,
    "totalShares" integer NOT NULL,
    "sealedShare" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."RefreshToken" (
    "tokenHash" text NOT NULL,
    "userId" text NOT NULL,
    "deviceId" text,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."Session" (
    id text NOT NULL,
    "machineId" text NOT NULL,
    status text NOT NULL,
    "encryptedMeta" text NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "projectId" text,
    "checkoutId" text,
    state text DEFAULT 'occupied'::text NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."SessionArchive" (
    id text NOT NULL,
    "sessionId" text NOT NULL,
    "workspaceId" text NOT NULL,
    "ownerUserId" text NOT NULL,
    vendor text NOT NULL,
    status text NOT NULL,
    "chunkCount" integer DEFAULT 0 NOT NULL,
    "totalBytes" bigint DEFAULT 0 NOT NULL,
    "parentSessionId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "machineId" text,
    "currentKeyId" integer DEFAULT 0 NOT NULL,
    "lastRotationId" text
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."Share" (
    "machineId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."User" (
    id text NOT NULL,
    "displayName" text NOT NULL,
    "isAdmin" boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    email text,
    "emailVerifiedAt" timestamp(3) without time zone,
    "passwordHash" text,
    "recoveryCodeWrap" text,
    "recoveryPublicKey" text
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."UserRecoveryWrap" (
    "userId" text NOT NULL,
    "deviceId" text NOT NULL,
    boxed text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."Workspace" (
    id text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "archiveEnabled" boolean DEFAULT false NOT NULL,
    "archiveRetentionDays" integer DEFAULT 0 NOT NULL,
    "orgRecoveryPublicKey" text,
    "recoveryMode" text DEFAULT 'none'::text NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."WorkspaceInvite" (
    code text NOT NULL,
    "workspaceId" text NOT NULL,
    role text NOT NULL,
    "createdByUserId" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "usedByUserId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."WorkspaceMember" (
    "workspaceId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."WorkspaceProject" (
    id text NOT NULL,
    "workspaceId" text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE public."WorkspaceProjectMember" (
    "projectId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL
);
-- +goose StatementEnd

-- --- primary keys ------------------------------------------------------------------------
--
-- Kept as `ALTER TABLE ... ADD CONSTRAINT` rather than folded into the CREATEs above so that
-- this file stays a line-for-line transcription of the reference dump; the catalogs are
-- identical either way, which is why the drift test compares those and not the SQL text.

-- +goose StatementBegin
ALTER TABLE ONLY public."ArchiveChunk"
    ADD CONSTRAINT "ArchiveChunk_pkey" PRIMARY KEY ("archiveId", index);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ArchiveKeyWrap"
    ADD CONSTRAINT "ArchiveKeyWrap_pkey" PRIMARY KEY ("archiveId", "keyId", recipient);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."DeviceAuthRequest"
    ADD CONSTRAINT "DeviceAuthRequest_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."EmailVerification"
    ADD CONSTRAINT "EmailVerification_pkey" PRIMARY KEY ("tokenHash");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."KeyGrant"
    ADD CONSTRAINT "KeyGrant_pkey" PRIMARY KEY ("machineId", scope, "sessionId", "granteeUserId", "granteeDeviceId", "keyId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineFence"
    ADD CONSTRAINT "MachineFence_pkey" PRIMARY KEY ("machineId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."OrgRecoveryShare"
    ADD CONSTRAINT "OrgRecoveryShare_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."RecoveryShare"
    ADD CONSTRAINT "RecoveryShare_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."RefreshToken"
    ADD CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("tokenHash");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."SessionArchive"
    ADD CONSTRAINT "SessionArchive_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Share"
    ADD CONSTRAINT "Share_pkey" PRIMARY KEY ("machineId", "userId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."UserRecoveryWrap"
    ADD CONSTRAINT "UserRecoveryWrap_pkey" PRIMARY KEY ("userId", "deviceId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceInvite"
    ADD CONSTRAINT "WorkspaceInvite_pkey" PRIMARY KEY (code);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_pkey" PRIMARY KEY ("workspaceId", "userId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_pkey" PRIMARY KEY ("projectId", "userId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceProject"
    ADD CONSTRAINT "WorkspaceProject_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Workspace"
    ADD CONSTRAINT "Workspace_pkey" PRIMARY KEY (id);
-- +goose StatementEnd

-- --- indexes -----------------------------------------------------------------------------
--
-- All 34 survive: none of them was on a dropped table.

-- +goose StatementBegin
CREATE INDEX "ArchiveChunk_archiveId_confirmed_idx" ON public."ArchiveChunk" USING btree ("archiveId", confirmed);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "AuthKey_tokenHash_key" ON public."AuthKey" USING btree ("tokenHash");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "AuthKey_workspaceId_idx" ON public."AuthKey" USING btree ("workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "DeviceAuthRequest_deviceCodeHash_key" ON public."DeviceAuthRequest" USING btree ("deviceCodeHash");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "DeviceAuthRequest_userCode_idx" ON public."DeviceAuthRequest" USING btree ("userCode");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "DeviceAuthRequest_userCode_key" ON public."DeviceAuthRequest" USING btree ("userCode");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "Device_publicKey_key" ON public."Device" USING btree ("publicKey");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Device_userId_idx" ON public."Device" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "EmailVerification_userId_idx" ON public."EmailVerification" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "KeyGrant_machineId_granteeUserId_idx" ON public."KeyGrant" USING btree ("machineId", "granteeUserId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "Machine_publicKey_key" ON public."Machine" USING btree ("publicKey");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Machine_workspaceId_idx" ON public."Machine" USING btree ("workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "OrgRecoveryShare_adminDeviceId_idx" ON public."OrgRecoveryShare" USING btree ("adminDeviceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "OrgRecoveryShare_workspaceId_idx" ON public."OrgRecoveryShare" USING btree ("workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "ProjectCheckout_machineId_idx" ON public."ProjectCheckout" USING btree ("machineId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "ProjectCheckout_projectId_idx" ON public."ProjectCheckout" USING btree ("projectId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "RecoveryShare_guardianDeviceId_idx" ON public."RecoveryShare" USING btree ("guardianDeviceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "RecoveryShare_userId_idx" ON public."RecoveryShare" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "RefreshToken_userId_idx" ON public."RefreshToken" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "SessionArchive_machineId_idx" ON public."SessionArchive" USING btree ("machineId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "SessionArchive_ownerUserId_idx" ON public."SessionArchive" USING btree ("ownerUserId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "SessionArchive_sessionId_key" ON public."SessionArchive" USING btree ("sessionId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "SessionArchive_workspaceId_idx" ON public."SessionArchive" USING btree ("workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Session_checkoutId_idx" ON public."Session" USING btree ("checkoutId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Session_machineId_idx" ON public."Session" USING btree ("machineId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Session_projectId_idx" ON public."Session" USING btree ("projectId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Share_machineId_idx" ON public."Share" USING btree ("machineId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "Share_userId_idx" ON public."Share" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "UserRecoveryWrap_userId_idx" ON public."UserRecoveryWrap" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "User_email_key" ON public."User" USING btree (email);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "WorkspaceInvite_workspaceId_idx" ON public."WorkspaceInvite" USING btree ("workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "WorkspaceMember_userId_idx" ON public."WorkspaceMember" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "WorkspaceProjectMember_userId_idx" ON public."WorkspaceProjectMember" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "WorkspaceProject_workspaceId_idx" ON public."WorkspaceProject" USING btree ("workspaceId");
-- +goose StatementEnd

-- --- foreign keys ------------------------------------------------------------------------
--
-- 23 of the reference's 24. The referential actions are part of each constraint and are
-- transcribed with it: `ON DELETE CASCADE` and `ON DELETE RESTRICT` disagree about what
-- deleting the parent row does, and `ON DELETE SET NULL` is how a machine survives its
-- workspace.

-- +goose StatementBegin
ALTER TABLE ONLY public."ArchiveChunk"
    ADD CONSTRAINT "ArchiveChunk_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES public."SessionArchive"(id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ArchiveKeyWrap"
    ADD CONSTRAINT "ArchiveKeyWrap_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES public."SessionArchive"(id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."EmailVerification"
    ADD CONSTRAINT "EmailVerification_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineFence"
    ADD CONSTRAINT "MachineFence_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE SET NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."RefreshToken"
    ADD CONSTRAINT "RefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."SessionArchive"
    ADD CONSTRAINT "SessionArchive_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES public."ProjectCheckout"(id) ON UPDATE CASCADE ON DELETE SET NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE SET NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."UserRecoveryWrap"
    ADD CONSTRAINT "UserRecoveryWrap_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceInvite"
    ADD CONSTRAINT "WorkspaceInvite_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."WorkspaceProject"
    ADD CONSTRAINT "WorkspaceProject_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- PostgreSQL database dump complete
--
-- +goose StatementEnd

-- +goose Down

-- Reverse dependency order: a table is dropped only once nothing that references it is left, so
-- no `CASCADE` is needed and a missing edge in this ordering fails loudly (2BP01) instead of
-- silently taking a foreign key with it.

-- +goose StatementBegin
DROP TABLE public."ArchiveChunk";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."ArchiveKeyWrap";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."AuthKey";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."Device";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."DeviceAuthRequest";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."EmailVerification";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."KeyGrant";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."MachineFence";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."OrgRecoveryShare";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."RecoveryShare";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."RefreshToken";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."Session";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."Share";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."UserRecoveryWrap";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."WorkspaceInvite";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."WorkspaceMember";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."WorkspaceProjectMember";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."ProjectCheckout";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."SessionArchive";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."Machine";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."WorkspaceProject";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."User";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE public."Workspace";
-- +goose StatementEnd

-- Last, and asymmetric on purpose: `CREATE EXTENSION IF NOT EXISTS` above may have found pgcrypto
-- already installed, in which case this drops something this migration did not create. That is
-- the right trade for a baseline whose Down exists to return a *development* database to empty --
-- and `RESTRICT` (the default) refuses if anything still depends on it.
-- +goose StatementBegin
DROP EXTENSION IF EXISTS pgcrypto;
-- +goose StatementEnd
