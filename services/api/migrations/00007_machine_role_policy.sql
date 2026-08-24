-- The per-machine role grid: what each workspace role may do on one machine.
--
-- Machine access has always been inherited from workspace membership, through a mapping nobody
-- could see or change: `computeMachineShares` seeds every member of the machine's workspace, and
-- `toDaemonShareRole` sends `viewer` to `observer` and *everything else* to `collaborator`. So a
-- plain workspace `member` held write access -- send input, approve permission prompts, run
-- commands -- on every machine in the workspace, granted by whoever administers the workspace
-- rather than by whoever owns the host. `POST /machines/{id}/shares` is machine-owner-only
-- precisely because that is serious, and its own comment concedes the workspace path routes around
-- it: "a workspace admin who wants that can grant themselves a workspace-derived role instead".
--
-- This table is that mapping, made per-machine and owner-controlled.
--
-- # Why the table is sparse, and what an absent row means
--
-- An absent row means the default, which is `owner: write, admin: write, member: read,
-- viewer: read` -- held in Go (`internal/relay/policy.go`) and nowhere else, because a default
-- duplicated between a schema and a resolver is a default that will disagree with itself. So there
-- is deliberately **no backfill**: this migration creates an empty table, and every existing
-- machine changes behaviour the moment the new derivation ships, from `member: write` to
-- `member: read`. That is a one-time revocation of inherited write for plain workspace members. It
-- is the point of the change rather than a side effect of it, and a Go test asserts the old
-- expectation is gone rather than letting it lapse quietly.
--
-- A write stores all four rows even where they equal the default, so the pane shows what the owner
-- chose rather than what it inferred.
--
-- # Why CHECK constraints here when `Share.role` has none
--
-- `public."Share"` stores its role as free `text`, which is why three separate read paths have to
-- be total over every string, and why `rolelattice.ShareToRole` documents "a string the vocabulary
-- does not contain" as reachable rather than theoretical. That is a property worth not repeating: a
-- new table has no legacy rows, so the corruption class is closed at the schema instead of being
-- defended against in three places. The Go reads stay total anyway -- an unrecognised value reads
-- as `none`, the restrictive direction -- because a CHECK constrains this database and not a
-- replica restored from somewhere else.
--
-- # Why a real foreign key, and why CASCADE
--
-- `public."Share"` has no foreign keys at all -- a primary key and two indexes, nothing else -- so
-- its rows already outlive the machines they name. Not a precedent worth copying.
--
-- `ON DELETE CASCADE` is the odd one out among Machine's referents (`MachineFence`,
-- `ProjectCheckout` and `Session` are all `RESTRICT`) and it is the right one here: a session or a
-- checkout is history and deserves to block a delete, whereas a policy row is meaningless without
-- its machine. In practice it never fires -- there is no machine-delete route, and those three
-- RESTRICTs would refuse one anyway -- so this is about what the row *means*, not about a delete
-- anybody expects.
--
-- The primary key's leading column is "machineId", so the by-machine lookup needs no second index.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE public."MachineRolePolicy" (
    "machineId" text NOT NULL,
    "workspaceRole" text NOT NULL,
    permission text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineRolePolicy"
    ADD CONSTRAINT "MachineRolePolicy_pkey" PRIMARY KEY ("machineId", "workspaceRole");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineRolePolicy"
    ADD CONSTRAINT "MachineRolePolicy_workspaceRole_check"
    CHECK ("workspaceRole" IN ('owner', 'admin', 'member', 'viewer'));
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineRolePolicy"
    ADD CONSTRAINT "MachineRolePolicy_permission_check"
    CHECK (permission IN ('none', 'read', 'write'));
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."MachineRolePolicy"
    ADD CONSTRAINT "MachineRolePolicy_machineId_fkey" FOREIGN KEY ("machineId")
    REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."MachineRolePolicy";
-- +goose StatementEnd
