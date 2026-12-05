-- Track refresh-token lineage (`familyId`) so a detected replay can revoke the entire rotation
-- chain rather than returning 401 while leaving a thief's successor alive (issue #95, Option A).
--
-- # The backfill and rolling-deploy default
--
-- `DEFAULT encode(public.gen_random_bytes(16), 'hex') NOT NULL` does two jobs:
--
--   1. Every pre-existing row is assigned its own distinct, opaque random family id. Because
--      `gen_random_bytes` is volatile, Postgres evaluates it per row when adding the column, so
--      no two legacy tokens share a family and the id is never derived from `tokenHash` (which is
--      the credential lookup key and must never reach a log line).
--   2. Once committed, an older replica during a rolling deploy whose INSERT omits `"familyId"`
--      still succeeds with a unique 1-token family rather than failing with 23502. (The
--      `ADD COLUMN` itself takes a brief `ACCESS EXCLUSIVE` table rewrite while evaluating the
--      volatile default, which is acceptable at the table's current size.)
--
-- # Why the non-empty check matters
--
-- An empty string `""` would collapse every buggy insert into a single cross-account family where
-- one replay revokes unrelated users' tokens. `RefreshToken_familyId_nonempty` makes that
-- impossible at the schema boundary, beside `CreateRefreshToken` minting a cuid when omitted.
--
-- # Why the index is partial
--
-- Both hot queries (`HasLiveTokensInFamily` and `RevokeRefreshTokenFamily`) filter
-- `WHERE "familyId" = $1 AND "revokedAt" IS NULL`. Indexing only live rows keeps historically
-- rotated tokens out of the index.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."RefreshToken"
  ADD COLUMN IF NOT EXISTS "familyId" text DEFAULT encode(public.gen_random_bytes(16), 'hex') NOT NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."RefreshToken"
  ADD CONSTRAINT "RefreshToken_familyId_nonempty" CHECK ("familyId" <> '');
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "RefreshToken_familyId_live_idx"
  ON public."RefreshToken" USING btree ("familyId")
  WHERE ("revokedAt" IS NULL);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP INDEX IF EXISTS public."RefreshToken_familyId_live_idx";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."RefreshToken" DROP CONSTRAINT IF EXISTS "RefreshToken_familyId_nonempty";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."RefreshToken" DROP COLUMN IF EXISTS "familyId";
-- +goose StatementEnd
