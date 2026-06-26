-- AlterTable
ALTER TABLE "SessionArchive" ADD COLUMN     "machineId" TEXT;

-- CreateIndex
CREATE INDEX "SessionArchive_machineId_idx" ON "SessionArchive"("machineId");
