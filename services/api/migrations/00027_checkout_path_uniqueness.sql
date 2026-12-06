-- One folder, one checkout per (machine, path, workspace) (#203 §C).
--
-- Migration 00006/00008 enforces uniqueness on `("daemonProjectId", "workspaceId") WHERE
-- "daemonProjectId" IS NOT NULL`, which leaves checkouts with NULL `daemonProjectId` (or
-- differing `daemonProjectId`s written by a stale or bypassed daemon) free to duplicate the
-- exact same `("machineId", "path")` within one workspace.
--
-- Respecting 00008's deliberate cross-workspace allowance (`TestAFolderMayBeFiledInASecondWorkspace`),
-- this migration adds a per-workspace unique index on `("machineId", "path", "workspaceId")`.
--
-- # Pre-existing duplicates: safe rollout with preflight reporting
--
-- Following 00019's pattern (`User_email_lower_key`), a database that already holds duplicate
-- `("machineId", "path", "workspaceId")` rows must NOT fail migration on boot: which checkout row
-- to keep is an operator/user decision. Colliding row IDs are left unchanged, reported via
-- `RAISE WARNING` here and on every `cadre-api` startup (`org.Repository.CheckoutPathCollisions`),
-- and excluded from the unique index predicate so every non-colliding row is immediately guarded.
-- Service-level `org.Session.CreateCheckout` also refuses creating any additional duplicate on a
-- colliding `(machineId, path, workspaceId)` path.
--
-- Remediation: delete the unwanted duplicate checkout(s) via `DELETE /checkouts/{id}` (leaving one
-- row per `(machineId, path, workspaceId)`), then recreate `"ProjectCheckout_machineId_path_workspaceId_key"`
-- without the `WHERE` exclusion predicate.

-- +goose Up

-- +goose StatementBegin
CREATE INDEX "ProjectCheckout_machineId_path_workspaceId_idx"
    ON public."ProjectCheckout" USING btree ("machineId", "path", "workspaceId");
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
DECLARE
  excess text;
  excess_count int;
BEGIN
  -- Keep the oldest row `(createdAt, id)` of every colliding `(machineId, path, workspaceId)`
  -- group INSIDE the unique index and exclude only the excess duplicate rows. That preserves all
  -- pre-existing rows for operator resolution while ensuring even raw SQL inserts cannot create
  -- another duplicate on a colliding path.
  SELECT string_agg(quote_literal(c."id"), ', ' ORDER BY c."id"), count(*)
    INTO excess, excess_count
    FROM public."ProjectCheckout" c
   WHERE EXISTS (
     SELECT 1
       FROM public."ProjectCheckout" older
      WHERE older."machineId" = c."machineId"
        AND older."path" = c."path"
        AND older."workspaceId" = c."workspaceId"
        AND (older."createdAt", older."id") < (c."createdAt", c."id")
   );
  IF excess IS NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX "ProjectCheckout_machineId_path_workspaceId_key" '
         || 'ON public."ProjectCheckout" USING btree ("machineId", "path", "workspaceId")';
  ELSE
    RAISE WARNING 'cadre #203: % excess duplicate checkouts share (machineId, path, workspaceId) with an older checkout. They are left unchanged and excluded from "ProjectCheckout_machineId_path_workspaceId_key" until an operator resolves them (remediation: delete duplicate checkouts via DELETE /checkouts/{id} and recreate the unique index without WHERE): %', excess_count, excess;
    EXECUTE 'CREATE UNIQUE INDEX "ProjectCheckout_machineId_path_workspaceId_key" '
         || 'ON public."ProjectCheckout" USING btree ("machineId", "path", "workspaceId") '
         || 'WHERE "id" NOT IN (' || excess || ')';
  END IF;
END
$$;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ProjectCheckout_machineId_path_workspaceId_key";
-- +goose StatementEnd

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ProjectCheckout_machineId_path_workspaceId_idx";
-- +goose StatementEnd
