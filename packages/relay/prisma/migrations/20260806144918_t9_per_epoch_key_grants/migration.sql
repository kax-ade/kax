/*
  Warnings:

  - The primary key for the `KeyGrant` table will be changed. If it partially fails, the table could be left without primary key constraint.

*/
-- AlterTable
ALTER TABLE "KeyGrant" DROP CONSTRAINT "KeyGrant_pkey",
ADD COLUMN     "keyId" INTEGER NOT NULL DEFAULT 0,
ADD CONSTRAINT "KeyGrant_pkey" PRIMARY KEY ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId");
