-- Multi-use workspace invite links and per-redemption audit log (#999 §2).
--
-- Keeps `public."WorkspaceInvite"` (single-use, 15-minute TTL) intact for hand-over invites,
-- and adds a separate credential table for longer-lived, multi-use, revocable invite links with
-- per-user redemption tracking.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."WorkspaceInviteLink" (
    "id" text NOT NULL,
    "code" text NOT NULL,
    "workspaceId" text NOT NULL,
    "role" text NOT NULL,
    "createdByUserId" text NOT NULL,
    "maxUses" integer DEFAULT 0 NOT NULL,
    "useCount" integer DEFAULT 0 NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "WorkspaceInviteLink_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkspaceInviteLink_code_key" UNIQUE ("code"),
    CONSTRAINT "WorkspaceInviteLink_maxUses_nonnegative" CHECK ("maxUses" >= 0),
    CONSTRAINT "WorkspaceInviteLink_useCount_nonnegative" CHECK ("useCount" >= 0),
    CONSTRAINT "WorkspaceInviteLink_workspaceId_fkey" FOREIGN KEY ("workspaceId")
        REFERENCES public."Workspace"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "WorkspaceInviteLink_workspaceId_createdAt_idx"
    ON public."WorkspaceInviteLink" ("workspaceId", "createdAt" DESC);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS public."WorkspaceInviteLinkRedemption" (
    "id" text NOT NULL,
    "linkId" text NOT NULL,
    "userId" text NOT NULL,
    "redeemedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "WorkspaceInviteLinkRedemption_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkspaceInviteLinkRedemption_linkId_fkey" FOREIGN KEY ("linkId")
        REFERENCES public."WorkspaceInviteLink"("id") ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "WorkspaceInviteLinkRedemption_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES public."User"("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX IF NOT EXISTS "WorkspaceInviteLinkRedemption_linkId_redeemedAt_idx"
    ON public."WorkspaceInviteLinkRedemption" ("linkId", "redeemedAt" ASC);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."WorkspaceInviteLinkRedemption";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE IF EXISTS public."WorkspaceInviteLink";
-- +goose StatementEnd
