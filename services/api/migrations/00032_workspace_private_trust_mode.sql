-- Ship private (zero-trust, end-to-end encrypted) workspaces and owner-signed share manifests
-- (issues #981, #941; DESIGN.md §10).
--
-- 1. Widen `Workspace."trustMode"` from `trusted`-only to `('trusted', 'private')`.
-- 2. Prevent a `private` workspace from being marked `visibility = 'public'` at the database layer.
-- 3. Make `Workspace."trustMode"` immutable on UPDATE via trigger so no write path or compromised
--    replica can silently downgrade a `private` workspace to `trusted` (or flip `trusted` in place).
-- 4. Create `public."MachineShareManifest"` to store one owner-root-signed share-list manifest per
--    machine with a monotonic version number; deleting the machine cascades the manifest.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP CONSTRAINT IF EXISTS "Workspace_trustMode_trusted_only";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD CONSTRAINT "Workspace_trustMode_valid" CHECK ("trustMode" IN ('trusted', 'private'));
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD CONSTRAINT "Workspace_private_not_public" CHECK (NOT ("trustMode" = 'private' AND "visibility" = 'public'));
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.prevent_workspace_trust_mode_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW."trustMode" IS DISTINCT FROM OLD."trustMode" THEN
        RAISE EXCEPTION 'Workspace.trustMode is immutable (% -> %)', OLD."trustMode", NEW."trustMode"
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TRIGGER IF EXISTS "Workspace_trustMode_immutable" ON public."Workspace";
CREATE TRIGGER "Workspace_trustMode_immutable"
    BEFORE UPDATE ON public."Workspace"
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_workspace_trust_mode_change();
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."MachineShareManifest" (
    "machineId" text NOT NULL,
    "version" bigint NOT NULL,
    "manifestJson" text NOT NULL,
    "signature" text NOT NULL,
    "ownerUpk" text NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "MachineShareManifest_pkey" PRIMARY KEY ("machineId"),
    CONSTRAINT "MachineShareManifest_version_positive" CHECK ("version" >= 1),
    CONSTRAINT "MachineShareManifest_machineId_fkey" FOREIGN KEY ("machineId")
        REFERENCES public."Machine"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."MachineShareManifest";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TRIGGER IF EXISTS "Workspace_trustMode_immutable" ON public."Workspace";
DROP FUNCTION IF EXISTS public.prevent_workspace_trust_mode_change();
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP CONSTRAINT IF EXISTS "Workspace_private_not_public";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP CONSTRAINT IF EXISTS "Workspace_trustMode_valid";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD CONSTRAINT "Workspace_trustMode_trusted_only" CHECK ("trustMode" = 'trusted');
-- +goose StatementEnd
