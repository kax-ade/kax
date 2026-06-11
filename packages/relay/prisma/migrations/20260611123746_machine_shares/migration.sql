-- CreateTable
CREATE TABLE "Share" (
    "machineId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Share_pkey" PRIMARY KEY ("machineId","userId")
);

-- CreateIndex
CREATE INDEX "Share_machineId_idx" ON "Share"("machineId");
