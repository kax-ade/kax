-- One folder, one project -- *within a workspace* (narrowing #368/00006).
--
-- 00006 made "a folder belongs to exactly one project" an invariant, keyed on `daemonProjectId`
-- because the daemon already guarantees one daemon project per `(machine, path)`. That reasoning
-- still holds and this migration keeps it. What it got wrong was the *scope*: the index was global,
-- so one folder could be filed in exactly one project **anywhere**, across every workspace on the
-- relay.
--
-- # Why the global scope was too strong
--
-- It forbade two different things, and only one of them is a problem:
--
--  1. **The same folder in two projects of one workspace.** Genuinely broken, and the reason to
--     keep an index at all. `session-list.ts`'s `indexOrg` builds `byPath` as a `Map` keyed on the
--     normalized path, so two projects claiming one path means one silently wins and a folder's
--     sessions appear under whichever that was. The client cannot resolve it: there is no rule to
--     apply, only two equally valid claims.
--
--  2. **The same folder in two different workspaces.** Not a problem, and useful. A contractor is a
--     member of their own workspace and a client's; two teams share a monorepo; somebody keeps a
--     personal workspace beside a shared one. It is one directory on their own machine and it is
--     legitimately relevant to both. And the client already handles it *by construction*: `indexOrg`
--     indexes only the **active** workspace's projects, so two workspaces' checkouts of one path
--     never meet in `byPath` and nothing has to choose between them.
--
-- Under the global index, case 2 was answered with "Move this folder?" -- taking it out of the other
-- workspace -- which is the app taking a position on how someone files their own directory.
--
-- # Why this is not a confidentiality change
--
-- Reachable from the role lattice rather than assumed: **the machine layer is terminal**
-- (`internal/rolelattice/lattice.go`, corner 1). Access to a machine, and therefore to the sessions
-- running on it, is the per-machine role grid unioned with an explicit share, with ownership checked
-- first -- it does not fall through to the project or workspace layers. So filing a folder under a
-- second project grants nobody anything they could not already reach; it changes where the folder is
-- *listed*, not who may see it.
--
-- # Why a denormalised `workspaceId`, and why it cannot drift
--
-- The pair that must be unique is `(daemonProjectId, workspace)`, and the workspace is not on this
-- row -- it is reached through `projectId -> WorkspaceProject."workspaceId"`. Postgres cannot build
-- a unique index across a join, so the column has to be here.
--
-- A denormalised column that can disagree with its source is a bug waiting to be written, so it is
-- not left to application code or a trigger: a **composite foreign key** on
-- `("projectId", "workspaceId")` referencing `WorkspaceProject (id, "workspaceId")` makes the pair
-- itself the thing Postgres checks. A checkout whose `workspaceId` is not its project's workspace
-- cannot be inserted, and `ON UPDATE CASCADE` means a project moved between workspaces drags its
-- checkouts with it rather than stranding them. The existing single-column FK stays: it is what
-- carries `ON DELETE RESTRICT` for the project, and the two do not conflict.
--
-- Referencing a non-primary-key pair needs that pair to be unique, hence the index on
-- `WorkspaceProject (id, "workspaceId")`. It is unique for free -- `id` is already the primary key --
-- and exists only so the FK has something to point at.
--
-- # The Down deletes rows, and says so
--
-- Going back to a global index means the rows this migration exists to permit cannot survive it.
-- Down therefore re-runs 00006's de-duplication -- oldest wins, `(createdAt, id)` to break the tie
-- that millisecond truncation makes likely -- before recreating the global index. Anything filed in
-- a second workspace after this migration is deleted on the way down. That is stated rather than
-- hidden, and it is why Down is not a safe routine operation here.

-- # What this assumes about deployment, because it is not an online migration
--
-- Raised by an independent review, and true: `workspaceId` becomes NOT NULL in the same transaction
-- that adds it, so a *previous* `cadre-api` -- whose `CreateCheckout` does not write the column --
-- would fail against this schema. The backfill, the NOT NULL scan, the foreign key validation and
-- the index build also all happen under the `ACCESS EXCLUSIVE` lock the first `ALTER TABLE` takes.
--
-- Both are fine **here**, and only here, for a reason worth writing down rather than re-deriving:
-- migrations run inside `cadre-api`, *before it listens*, and `cadre-relay` does not migrate at all
-- (deploy/README.md, "Migrations"). There is one migrating process, it is not serving while it
-- migrates, and compose recreates it rather than running two versions side by side -- so there is no
-- window in which an old writer meets this schema, and no traffic to block. `ProjectCheckout` holds
-- one row per (project, machine, folder), so the scans are small besides.
--
-- **If that ever changes** -- a rolling deploy, or a second writer -- this migration has to be split:
-- nullable column, deploy writers that populate it, backfill, then constraints and
-- `CREATE INDEX CONCURRENTLY` outside a transaction, and only then drop the old index. 00006 has the
-- same property and the same reason.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."ProjectCheckout" ADD COLUMN "workspaceId" text;
-- +goose StatementEnd

-- +goose StatementBegin
UPDATE public."ProjectCheckout" c
   SET "workspaceId" = p."workspaceId"
  FROM public."WorkspaceProject" p
 WHERE p."id" = c."projectId";
-- +goose StatementEnd

-- Every row resolves: `projectId` is NOT NULL and carries a foreign key to `WorkspaceProject`, so
-- the UPDATE above cannot have left one behind. NOT NULL is the assertion of that.
-- +goose StatementBegin
ALTER TABLE public."ProjectCheckout" ALTER COLUMN "workspaceId" SET NOT NULL;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "WorkspaceProject_id_workspaceId_key"
    ON public."WorkspaceProject" USING btree (id, "workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_projectId_workspaceId_fkey"
    FOREIGN KEY ("projectId", "workspaceId")
    REFERENCES public."WorkspaceProject" (id, "workspaceId")
    ON UPDATE CASCADE ON DELETE RESTRICT;
-- +goose StatementEnd

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ProjectCheckout_daemonProjectId_key";
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "ProjectCheckout_daemonProjectId_workspaceId_key"
    ON public."ProjectCheckout" USING btree ("daemonProjectId", "workspaceId")
 WHERE "daemonProjectId" IS NOT NULL;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ProjectCheckout_daemonProjectId_workspaceId_key";
-- +goose StatementEnd

-- The rows a global index cannot hold. Same rule as 00006: oldest survives, primary key breaks the
-- tie, so which row wins is a function of the data and not of the plan.
-- +goose StatementBegin
DELETE FROM public."ProjectCheckout" c
      USING public."ProjectCheckout" older
      WHERE c."daemonProjectId" IS NOT NULL
        AND older."daemonProjectId" = c."daemonProjectId"
        AND (older."createdAt", older."id") < (c."createdAt", c."id");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE UNIQUE INDEX "ProjectCheckout_daemonProjectId_key"
    ON public."ProjectCheckout" USING btree ("daemonProjectId")
 WHERE "daemonProjectId" IS NOT NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."ProjectCheckout"
    DROP CONSTRAINT IF EXISTS "ProjectCheckout_projectId_workspaceId_fkey";
-- +goose StatementEnd

-- +goose StatementBegin
DROP INDEX IF EXISTS public."WorkspaceProject_id_workspaceId_key";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."ProjectCheckout" DROP COLUMN IF EXISTS "workspaceId";
-- +goose StatementEnd
