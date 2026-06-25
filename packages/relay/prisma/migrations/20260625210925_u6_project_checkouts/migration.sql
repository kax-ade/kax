-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "checkoutId" TEXT;

-- CreateTable
CREATE TABLE "ProjectCheckout" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "daemonProjectId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectCheckout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProjectCheckout_projectId_idx" ON "ProjectCheckout"("projectId");

-- CreateIndex
CREATE INDEX "ProjectCheckout_machineId_idx" ON "ProjectCheckout"("machineId");

-- CreateIndex
CREATE INDEX "Session_checkoutId_idx" ON "Session"("checkoutId");

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "ProjectCheckout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectCheckout" ADD CONSTRAINT "ProjectCheckout_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "WorkspaceProject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectCheckout" ADD CONSTRAINT "ProjectCheckout_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
