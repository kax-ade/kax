-- Replace `class` (who started the session -- a historical fact) with `state` (what is executing it
-- now). See docs/superpowers/specs/2026-08-12-session-liveness-model-design.md.
--
-- Existing rows are mapped rather than dropped, with the same rule the protocol's legacy decoder
-- uses: `status` is the only liveness a pre-liveness daemon reported, so it stands in for "its
-- process runs". Anything else lands on `occupied`, because a row that cannot say what is running
-- it must not be read as writable.
ALTER TABLE "Session" ADD COLUMN "state" TEXT NOT NULL DEFAULT 'occupied';

UPDATE "Session" SET "state" = CASE
  WHEN "status" <> 'running' THEN 'dead'
  WHEN "class" = 'human-started' THEN 'occupied'
  ELSE 'alive'
END;

ALTER TABLE "Session" DROP COLUMN "class";
