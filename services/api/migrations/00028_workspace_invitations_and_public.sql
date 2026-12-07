-- Addressed workspace invitations, public workspaces, and join requests (#999 §1).
--
-- # Design decisions (owner, 2026-08-18)
--
--  1. Pending addressed invitations live in their own table (`public."WorkspaceInvitation"`),
--     never as a `status` column on `public."WorkspaceMember"`. Every authorization path joins
--     `WorkspaceMember`, so a single query that forgot to filter `status = 'active'` would grant
--     a role to someone who had not accepted.
--  2. `Workspace.visibility` defaults to `'private'` and is constrained to `'private' | 'public'`.
--     Existing workspaces remain private.
--  3. `WorkspaceJoinRequest` tracks open and decided requests so managers can review them and
--     re-requests after a denial can enforce a cooldown via `decidedAt`.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'private' NOT NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD CONSTRAINT "Workspace_visibility_check" CHECK ("visibility" IN ('private', 'public'));
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD COLUMN IF NOT EXISTS "description" text;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."WorkspaceInvitation" (
    "id" text NOT NULL,
    "workspaceId" text NOT NULL,
    "invitedUserId" text NOT NULL,
    "role" text NOT NULL,
    "invitedByUserId" text NOT NULL,
    "status" text DEFAULT 'pending' NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "decidedAt" timestamp(3) without time zone,
    CONSTRAINT "WorkspaceInvitation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkspaceInvitation_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'revoked')),
    CONSTRAINT "WorkspaceInvitation_workspaceId_fkey" FOREIGN KEY ("workspaceId")
        REFERENCES public."Workspace"("id") ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "WorkspaceInvitation_invitedUserId_fkey" FOREIGN KEY ("invitedUserId")
        REFERENCES public."User"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX IF NOT EXISTS "WorkspaceInvitation_pending_unique"
    ON public."WorkspaceInvitation" ("workspaceId", "invitedUserId")
    WHERE "status" = 'pending';
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "WorkspaceInvitation_invitedUserId_status_idx"
    ON public."WorkspaceInvitation" ("invitedUserId", "status", "createdAt" DESC);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."WorkspaceJoinRequest" (
    "id" text NOT NULL,
    "workspaceId" text NOT NULL,
    "userId" text NOT NULL,
    "status" text DEFAULT 'pending' NOT NULL,
    "message" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "decidedByUserId" text,
    "decidedAt" timestamp(3) without time zone,
    CONSTRAINT "WorkspaceJoinRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkspaceJoinRequest_status_check" CHECK ("status" IN ('pending', 'approved', 'denied')),
    CONSTRAINT "WorkspaceJoinRequest_workspaceId_fkey" FOREIGN KEY ("workspaceId")
        REFERENCES public."Workspace"("id") ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "WorkspaceJoinRequest_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES public."User"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX IF NOT EXISTS "WorkspaceJoinRequest_pending_unique"
    ON public."WorkspaceJoinRequest" ("workspaceId", "userId")
    WHERE "status" = 'pending';
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "WorkspaceJoinRequest_workspaceId_status_idx"
    ON public."WorkspaceJoinRequest" ("workspaceId", "status", "createdAt" ASC);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "WorkspaceJoinRequest_denied_cooldown_idx"
    ON public."WorkspaceJoinRequest" ("workspaceId", "userId", "decidedAt" DESC)
    WHERE "status" = 'denied';
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."WorkspaceJoinRequest";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE IF EXISTS public."WorkspaceInvitation";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP COLUMN IF EXISTS "description";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP CONSTRAINT IF EXISTS "Workspace_visibility_check";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP COLUMN IF EXISTS "visibility";
-- +goose StatementEnd
