-- CreateTable
CREATE TABLE "RecoveryShare" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "guardianDeviceId" TEXT NOT NULL,
    "threshold" INTEGER NOT NULL,
    "totalShares" INTEGER NOT NULL,
    "sealedShare" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "senderPublicKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecoveryShare_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgRecoveryShare" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "adminDeviceId" TEXT NOT NULL,
    "threshold" INTEGER NOT NULL,
    "totalShares" INTEGER NOT NULL,
    "sealedShare" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "senderPublicKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgRecoveryShare_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RecoveryShare_userId_idx" ON "RecoveryShare"("userId");

-- CreateIndex
CREATE INDEX "RecoveryShare_guardianDeviceId_idx" ON "RecoveryShare"("guardianDeviceId");

-- CreateIndex
CREATE INDEX "OrgRecoveryShare_workspaceId_idx" ON "OrgRecoveryShare"("workspaceId");

-- CreateIndex
CREATE INDEX "OrgRecoveryShare_adminDeviceId_idx" ON "OrgRecoveryShare"("adminDeviceId");
