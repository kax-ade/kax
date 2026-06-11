-- CreateTable
CREATE TABLE "KeyGrant" (
    "machineId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL DEFAULT '',
    "granteeUserId" TEXT NOT NULL,
    "boxedKey" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "senderPublicKey" TEXT NOT NULL,

    CONSTRAINT "KeyGrant_pkey" PRIMARY KEY ("machineId","scope","sessionId","granteeUserId")
);

-- CreateIndex
CREATE INDEX "KeyGrant_machineId_granteeUserId_idx" ON "KeyGrant"("machineId", "granteeUserId");

-- CreateIndex
CREATE INDEX "Session_machineId_idx" ON "Session"("machineId");
