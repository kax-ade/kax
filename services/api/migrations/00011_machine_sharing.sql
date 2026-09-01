-- The sharing switch: whether a machine is on offer to anybody but its owner.
--
-- One boolean on the machine row, flipped by the machine's owner and by nobody else. It is
-- deliberately **not** a fifth value in the permission vocabulary: `MachineRolePolicy` answers "who
-- may do what here", which presupposes the machine is on offer at all, and this is the question
-- before it. A vocabulary that could spell "not shared" would invite a reader to union it with the
-- others the way the grid and an explicit grant union, and this does not union -- it gates. So it
-- sits above the role lattice as a precondition: while it is false, `rolelattice.Resolve` returns
-- `None` for everybody but the owner and never reads the grid, the share or the membership at all.
--
-- # Why there is no backfill, and what that costs on upgrade
--
-- The column defaults to `false` and this migration sets nothing, so **every machine already
-- enrolled goes dark for everyone but its owner** the moment the new derivation ships, until that
-- owner turns it on. That is a one-time revocation of workspace-inherited visibility and it is the
-- point of the change rather than a side effect of it -- the same choice `00007_machine_role_policy`
-- made for the grid, argued the same way. The alternative (`UPDATE ... SET shared = true WHERE
-- "workspaceId" IS NOT NULL`) would have preserved every existing exposure, which is precisely the
-- state the switch exists to let an owner end.
--
-- NOT NULL with a default rather than a nullable column, because there is no third state: a machine
-- whose owner has never touched the switch is not shared, and modelling that as NULL would put a
-- "nobody has said" arm into five read paths that have nothing useful to do with one.
--
-- # No index
--
-- The two reads that filter on it -- `ListMachinesForUser` in each service -- already scan a join
-- rooted at `Machine` and narrowed by `ownerUserId`/`Share.userId`/`WorkspaceMember.userId`, all of
-- them indexed. A boolean column has two distinct values, so an index on it could not narrow
-- anything those three have not already narrowed. Every other read of it is by primary key.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Machine"
    ADD COLUMN "shared" boolean DEFAULT false NOT NULL;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
ALTER TABLE public."Machine" DROP COLUMN IF EXISTS "shared";
-- +goose StatementEnd
