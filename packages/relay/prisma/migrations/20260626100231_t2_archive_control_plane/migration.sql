-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "archiveEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "archiveRetentionDays" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "orgRecoveryPublicKey" TEXT,
ADD COLUMN     "recoveryMode" TEXT NOT NULL DEFAULT 'none';

-- CreateTable
CREATE TABLE "SessionArchive" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "totalBytes" BIGINT NOT NULL DEFAULT 0,
    "parentSessionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SessionArchive_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArchiveChunk" (
    "archiveId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "keyId" INTEGER NOT NULL DEFAULT 0,
    "objectKey" TEXT NOT NULL,
    "nonce" TEXT NOT NULL DEFAULT '',
    "size" INTEGER NOT NULL DEFAULT 0,
    "confirmed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "ArchiveChunk_pkey" PRIMARY KEY ("archiveId","index")
);

-- CreateTable
CREATE TABLE "ArchiveKeyWrap" (
    "archiveId" TEXT NOT NULL,
    "keyId" INTEGER NOT NULL DEFAULT 0,
    "recipient" TEXT NOT NULL,
    "boxed" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "senderPublicKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArchiveKeyWrap_pkey" PRIMARY KEY ("archiveId","keyId","recipient")
);

-- CreateIndex
CREATE UNIQUE INDEX "SessionArchive_sessionId_key" ON "SessionArchive"("sessionId");

-- CreateIndex
CREATE INDEX "SessionArchive_workspaceId_idx" ON "SessionArchive"("workspaceId");

-- CreateIndex
CREATE INDEX "SessionArchive_ownerUserId_idx" ON "SessionArchive"("ownerUserId");

-- CreateIndex
CREATE INDEX "ArchiveChunk_archiveId_confirmed_idx" ON "ArchiveChunk"("archiveId", "confirmed");

-- AddForeignKey
ALTER TABLE "SessionArchive" ADD CONSTRAINT "SessionArchive_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArchiveChunk" ADD CONSTRAINT "ArchiveChunk_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES "SessionArchive"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArchiveKeyWrap" ADD CONSTRAINT "ArchiveKeyWrap_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES "SessionArchive"("id") ON DELETE CASCADE ON UPDATE CASCADE;
