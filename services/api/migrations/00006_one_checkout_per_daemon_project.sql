-- One folder, one project -- as an invariant rather than a convention (#368).
--
-- "A folder belongs to exactly one project" was enforced in three places, and only one of them
-- could keep the promise. The daemon can: `ProjectRegistry::add` is idempotent per
-- `(machine, path)` with the check and the insert in one critical section, and one daemon owns one
-- machine's registry (`crates/cadre-daemon-support/src/projects/registry.rs`). The client cannot:
-- `folderClaims.ts` compares against a store snapshot, so two clients racing both see `free`. And
-- the relay could not either: org checkouts live here, any client may write them, and
-- `CreateCheckout`'s predicate only asserts that the machine and the project share a workspace --
-- it never mentions `path`.
--
-- # Why the index is on `daemonProjectId` and not on `path`
--
-- Because the daemon already guarantees one daemon project per `(machine, path)`,
-- `daemonProjectId` **is** a unique proxy for "this folder on this machine", and a narrower key
-- than the pair it stands for. A `("machineId", "path")` index would additionally have to decide
-- what counts as the same path -- trailing separators, case on Windows and macOS, `C:` versus `c:`,
-- a symlinked repository root -- and would decide it differently from the daemon, which compares
-- the canonical `detect.root` the provider reported. Two normalisations of one rule is worse than
-- one, so this leans on the daemon's.
--
-- # The predicate is not optional
--
-- `daemonProjectId` is nullable and legitimately NULL: a checkout can exist here for a folder the
-- machine has not registered yet -- filed on the relay by another member, or by this member from
-- another device -- and `packages/client/src/components/addFolder.ts` treats exactly that state as
-- "add the daemon side" rather than as a conflict. A total unique index would refuse the second
-- such checkout in a workspace and break the ordinary case. A partial one lets every NULL through
-- and constrains only the rows that name a folder.
--
-- (Postgres would let *many* NULLs through a total unique index too, since NULL is never equal to
-- NULL. The predicate is still what states the intent, and it keeps the index off the rows it can
-- say nothing about.)
--
-- # De-duplicating first: keep the oldest, drop the rest
--
-- The index cannot be created while a duplicate exists, so the migration removes them, on the
-- repo owner's decision (#368): the oldest checkout for a `daemonProjectId` survives and every
-- later one is deleted.
--
-- **"Oldest" needs two columns, not one.** `createdAt` is `timestamp(3) DEFAULT
-- CURRENT_TIMESTAMP`, and `CURRENT_TIMESTAMP` is the *transaction's* start time -- so two
-- checkouts written in one transaction carry the identical value, and millisecond truncation makes
-- a tie likely even across transactions. `ORDER BY "createdAt"` alone therefore has no defined
-- winner, and a de-duplication with no defined winner is one that can delete a different row on
-- the primary than it did on the staging database. The row comparison
-- `(older."createdAt", older."id") < (c."createdAt", c."id")` breaks every tie with the primary
-- key, which is unique and NOT NULL, so exactly one row survives each group and which one is a
-- function of the data alone.
--
-- Note what this does *not* claim: `id` is a cuid, so its ordering is not a second clock. It is
-- used only as a tiebreak, where any total order does.
--
-- # What the DELETE takes with it
--
-- `Session_checkoutId_fkey` is `ON DELETE SET NULL` (00003, and §10.1.2 point 2 of the migration
-- spec flags this class), so a session pointing at a deleted duplicate keeps its row and loses
-- `checkoutId`. It keeps `projectId`, which is a separate column, and the surviving checkout for
-- the same folder is still there to be re-attached. That is the cost of the owner's decision and
-- it is bounded: only rows that were already ambiguous can be affected.
--
-- # There is no Down for the deletion
--
-- Down drops the index and nothing else. A reverted migration cannot restore rows it deleted, and
-- pretending otherwise -- by writing them to a side table first -- would leave a table nobody
-- reads carrying checkout paths forever. Dropping the index restores the *schema* to what 00005
-- left, which is the whole of what a Down can honestly promise here.

-- +goose Up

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

-- +goose Down

-- +goose StatementBegin
DROP INDEX IF EXISTS public."ProjectCheckout_daemonProjectId_key";
-- +goose StatementEnd
