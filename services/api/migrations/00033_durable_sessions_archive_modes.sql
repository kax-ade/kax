-- Durable sessions: archive modes (`raw` vs `encrypted`), per-chunk/projection fence epoch,
-- encoding marker and SHA-256 digest, per-workspace archive byte quota, and per-mint archive
-- audit log (issue #169).
--
-- # Why `ArchiveChunk.fenceEpoch` and `ArchiveChunk.encoding` are bound on the row
--
-- A writer's lease check happens before registration, and a workspace can flip `raw -> encrypted`
-- while an upload is in flight. Persisting the admitting `fenceEpoch` (#156 1c.1) and the bound
-- `encoding` (#169 §4.1) on the chunk/projection row at registration and comparing both inside
-- the confirmation transaction closes both race windows without touching object storage.
--
-- # Why `ArchiveAuditEvent` has no cascading FK on `SessionArchive`
--
-- An archive deletion (`archive.delete`) and retention expiry must leave behind the audit trail
-- of who minted presigned GETs and who deleted the archive.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Workspace"
    ADD COLUMN IF NOT EXISTS "archiveMode" text NOT NULL DEFAULT 'encrypted',
    ADD COLUMN IF NOT EXISTS "archiveQuotaBytes" bigint NOT NULL DEFAULT 0;
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'Workspace_archiveMode_check'
    ) THEN
        ALTER TABLE public."Workspace"
            ADD CONSTRAINT "Workspace_archiveMode_check"
            CHECK ("archiveMode" IN ('raw', 'encrypted'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'Workspace_archiveQuotaBytes_check'
    ) THEN
        ALTER TABLE public."Workspace"
            ADD CONSTRAINT "Workspace_archiveQuotaBytes_check"
            CHECK ("archiveQuotaBytes" >= 0);
    END IF;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."ArchiveChunk"
    ADD COLUMN IF NOT EXISTS "fenceEpoch" integer,
    ADD COLUMN IF NOT EXISTS "encoding" text NOT NULL DEFAULT 'sealed',
    ADD COLUMN IF NOT EXISTS "sha256" text NOT NULL DEFAULT '';
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ArchiveChunk_encoding_check'
    ) THEN
        ALTER TABLE public."ArchiveChunk"
            ADD CONSTRAINT "ArchiveChunk_encoding_check"
            CHECK ("encoding" IN ('raw', 'sealed'));
    END IF;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "ArchiveChunk_unconfirmed_createdAt_idx"
    ON public."ArchiveChunk" ("createdAt")
    WHERE "confirmed" = false;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."ArchiveProjection"
    ADD COLUMN IF NOT EXISTS "fenceEpoch" integer,
    ADD COLUMN IF NOT EXISTS "encoding" text NOT NULL DEFAULT 'sealed',
    ADD COLUMN IF NOT EXISTS "sha256" text NOT NULL DEFAULT '';
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ArchiveProjection_encoding_check'
    ) THEN
        ALTER TABLE public."ArchiveProjection"
            ADD CONSTRAINT "ArchiveProjection_encoding_check"
            CHECK ("encoding" IN ('raw', 'sealed'));
    END IF;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."ArchiveAuditEvent" (
    id text NOT NULL,
    "workspaceId" text NOT NULL,
    "archiveId" text,
    "sessionId" text NOT NULL,
    "actorUserId" text NOT NULL,
    action text NOT NULL,
    encoding text NOT NULL DEFAULT '',
    "chunkCount" integer NOT NULL DEFAULT 0,
    "ttlSeconds" integer NOT NULL DEFAULT 0,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "ArchiveAuditEvent_pkey" PRIMARY KEY (id)
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "ArchiveAuditEvent_workspaceId_createdAt_idx"
    ON public."ArchiveAuditEvent" ("workspaceId", "createdAt" DESC);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "ArchiveAuditEvent_sessionId_createdAt_idx"
    ON public."ArchiveAuditEvent" ("sessionId", "createdAt" DESC);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."ArchiveAuditEvent";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."ArchiveProjection"
    DROP CONSTRAINT IF EXISTS "ArchiveProjection_encoding_check",
    DROP COLUMN IF EXISTS "sha256",
    DROP COLUMN IF EXISTS "encoding",
    DROP COLUMN IF EXISTS "fenceEpoch";
-- +goose StatementEnd

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ArchiveChunk_unconfirmed_createdAt_idx";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."ArchiveChunk"
    DROP CONSTRAINT IF EXISTS "ArchiveChunk_encoding_check",
    DROP COLUMN IF EXISTS "sha256",
    DROP COLUMN IF EXISTS "encoding",
    DROP COLUMN IF EXISTS "fenceEpoch";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
    DROP CONSTRAINT IF EXISTS "Workspace_archiveQuotaBytes_check",
    DROP CONSTRAINT IF EXISTS "Workspace_archiveMode_check",
    DROP COLUMN IF EXISTS "archiveQuotaBytes",
    DROP COLUMN IF EXISTS "archiveMode";
-- +goose StatementEnd
