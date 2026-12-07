-- Per-user roaming scope selection memory (#2064).
--
-- Stores one small JSON snapshot per user (capped at 64 KiB, <= 64 projects, <= 64 machines,
-- <= 256 sessions) with millisecond `updatedAt` lineage for optimistic concurrency (`baseUpdatedAt`
-- -> 409). Local scopes never leave the device. Cleaned up automatically on account deletion via
-- `ON DELETE CASCADE`.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."UserSelectionMemory" (
    "userId" text NOT NULL,
    "version" integer DEFAULT 1 NOT NULL,
    "state" jsonb NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "UserSelectionMemory_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "UserSelectionMemory_version_positive" CHECK ("version" >= 1),
    CONSTRAINT "UserSelectionMemory_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES public."User"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."UserSelectionMemory";
-- +goose StatementEnd
