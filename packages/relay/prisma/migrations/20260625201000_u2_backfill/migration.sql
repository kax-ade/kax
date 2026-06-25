CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Backfill: User -> Device
INSERT INTO "Device" ("id", "userId", "publicKey", "kind", "name", "createdAt", "lastSeenAt")
SELECT
  'legacy_device_' || md5(u."id" || ':' || u."publicKey") AS "id",
  u."id" AS "userId",
  u."publicKey" AS "publicKey",
  'desktop' AS "kind",
  'legacy' AS "name",
  COALESCE(u."createdAt", now()),
  now()
FROM "User" u
WHERE NOT EXISTS (SELECT 1 FROM "Device" d WHERE d."publicKey" = u."publicKey");

-- Backfill: User -> placeholder email + unusable passwordHash + emailVerifiedAt
UPDATE "User"
SET "email" = COALESCE("email", "id" || '@local.invalid'),
    "passwordHash" = COALESCE("passwordHash", '$argon2id$v=19$m=65536,t=3,p=4$' || encode(gen_random_bytes(16), 'base64') || '$' || encode(gen_random_bytes(32), 'base64')),
    "emailVerifiedAt" = COALESCE("emailVerifiedAt", now());

-- Backfill: one Personal workspace per distinct machine owner; member = owner; bind every machine.
DO $$
DECLARE
  owner_row record;
  personal_workspace_id text;
BEGIN
  FOR owner_row IN SELECT DISTINCT "ownerUserId" AS user_id FROM "Machine" LOOP
    SELECT wm."workspaceId" INTO personal_workspace_id
    FROM "WorkspaceMember" wm
    JOIN "Workspace" w ON w."id" = wm."workspaceId"
    WHERE wm."userId" = owner_row.user_id AND wm."role" = 'owner' AND w."name" = 'Personal'
    ORDER BY w."createdAt", w."id"
    LIMIT 1;

    IF personal_workspace_id IS NULL THEN
      personal_workspace_id := 'personal_ws_' || md5(owner_row.user_id);

      INSERT INTO "Workspace" ("id", "name", "createdAt")
      VALUES (personal_workspace_id, 'Personal', now())
      ON CONFLICT ("id") DO NOTHING;

      INSERT INTO "WorkspaceMember" ("workspaceId", "userId", "role", "createdAt")
      VALUES (personal_workspace_id, owner_row.user_id, 'owner', now())
      ON CONFLICT ("workspaceId", "userId") DO NOTHING;
    END IF;

    UPDATE "Machine"
    SET "workspaceId" = personal_workspace_id
    WHERE "ownerUserId" = owner_row.user_id AND "workspaceId" IS NULL;
  END LOOP;
END $$;

-- KeyGrant.granteeDeviceId is already '' by default (set in T2). No backfill needed.

-- Finally, drop the legacy User.publicKey column.
ALTER TABLE "User" DROP COLUMN "publicKey";
