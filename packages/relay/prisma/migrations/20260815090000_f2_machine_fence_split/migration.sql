-- F2: split the F1 writer lease out of "Machine" (go-services-migration architecture
-- §5, §10.1.2). Expand only: "Machine"'s fence columns stay in place and become unread,
-- so this migration is revertible by pointing the code back at them. A later contract
-- migration drops them.
--
-- CUTOVER PRECONDITION: the backfill is a snapshot, and after it exactly one of the two
-- copies is being written. Pre-F2 relay code writes "Machine"; F2 code writes
-- "MachineFence". If both ran at once each would advance a mark the other never reads, and
-- two daemons could each be told they hold the lease -- the very thing F1 exists to stop.
-- Serializable does not help: the two transactions touch different rows in different
-- tables. The shipped deployment cannot hit this (deploy/docker-compose.yml runs a single
-- relay container, and `prisma migrate deploy && node dist/server.js` means the old process
-- is gone before this file runs), but a multi-node relay must be *replaced*, not rolled:
-- drain every old node before starting a new one. That constraint lasts only until the
-- fleet is uniform.
--
-- REVERTING: this file has no `down`, and reverting the code is not enough by itself --
-- claims taken after the cutover live only in "MachineFence", so pre-F2 code would read a
-- superseded epoch and re-admit a writer that had already lost the lease. Copy the marks
-- back first, then start the old code:
--
--   UPDATE "Machine" m
--      SET "fenceEpoch" = f."fenceEpoch", "fenceWriterId" = f."fenceWriterId",
--          "fenceClaimedAt" = f."fenceClaimedAt", "fenceConflictCount" = f."fenceConflictCount",
--          "fenceConflictAt" = f."fenceConflictAt"
--     FROM "MachineFence" f
--    WHERE f."machineId" = m."id" AND f."fenceEpoch" >= m."fenceEpoch";
--
-- The epoch guard makes that statement safe to run more than once: it only ever moves a
-- mark forward, so a re-run cannot hand a stale epoch back to a fenced writer.

-- CreateTable
CREATE TABLE "MachineFence" (
    "machineId" TEXT NOT NULL,
    "fenceEpoch" INTEGER NOT NULL DEFAULT 0,
    "fenceWriterId" TEXT,
    "fenceClaimedAt" TIMESTAMP(3),
    "fenceConflictCount" INTEGER NOT NULL DEFAULT 0,
    "fenceConflictAt" TIMESTAMP(3),

    CONSTRAINT "MachineFence_pkey" PRIMARY KEY ("machineId")
);

-- AddForeignKey
ALTER TABLE "MachineFence" ADD CONSTRAINT "MachineFence_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill every machine's lease, so no daemon loses the lease it holds across the deploy:
-- from here the new table is the authority, and a machine missing from it would read as
-- epoch 0 and re-admit a writer the relay had already fenced. Machines that never claimed
-- carry the column defaults (epoch 0, NULL writer, 0 conflicts), which copy across
-- unchanged and are indistinguishable from having no row at all.
INSERT INTO "MachineFence" ("machineId", "fenceEpoch", "fenceWriterId", "fenceClaimedAt", "fenceConflictCount", "fenceConflictAt")
SELECT "id", "fenceEpoch", "fenceWriterId", "fenceClaimedAt", "fenceConflictCount", "fenceConflictAt"
FROM "Machine"
ON CONFLICT ("machineId") DO NOTHING;
