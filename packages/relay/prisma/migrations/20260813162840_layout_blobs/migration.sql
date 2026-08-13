-- CreateTable
CREATE TABLE "LayoutBlob" (
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LayoutBlob_pkey" PRIMARY KEY ("userId","workspaceId","projectId")
);

-- CreateIndex
CREATE INDEX "LayoutBlob_workspaceId_idx" ON "LayoutBlob"("workspaceId");
