-- AlterTable
ALTER TABLE "Machine" ADD COLUMN     "fenceEpoch" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "fenceWriterId" TEXT,
ADD COLUMN     "fenceClaimedAt" TIMESTAMP(3),
ADD COLUMN     "fenceConflictCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "fenceConflictAt" TIMESTAMP(3);
