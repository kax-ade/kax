-- Registry fan-out scoping: shares must be readable by grantee, not only by machine.
--
-- `Share`'s primary key is `(machineId, userId)`, so a `WHERE "userId" = $1` predicate has no
-- usable index prefix. Until now nothing asked that question -- shares were read one machine at a
-- time by `effectiveRole`. Scoping the registry broadcast makes every user socket ask it exactly
-- once at connect ("which machines am I explicitly shared, so I know which rooms to join"), which
-- without this index is a sequential scan per connection.
--
-- Additive only: an index, no column or constraint change, so a rollback is a DROP INDEX.

-- CreateIndex
CREATE INDEX "Share_userId_idx" ON "Share"("userId");
