-- AlterTable
ALTER TABLE "User" ADD COLUMN     "recoveryCodeWrap" TEXT,
ADD COLUMN     "recoveryPublicKey" TEXT;

-- CreateTable
CREATE TABLE "UserRecoveryWrap" (
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "boxed" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "senderPublicKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserRecoveryWrap_pkey" PRIMARY KEY ("userId","deviceId")
);

-- CreateIndex
CREATE INDEX "UserRecoveryWrap_userId_idx" ON "UserRecoveryWrap"("userId");

-- AddForeignKey
ALTER TABLE "UserRecoveryWrap" ADD CONSTRAINT "UserRecoveryWrap_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
