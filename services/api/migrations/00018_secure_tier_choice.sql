-- Record that an account *chose* secure tier, so a password sign-in cannot silently undo it (#872).
--
-- Secure tier is "no password wrap of the root" (00013), which is a derived property -- and that
-- is exactly what made it revertible. The client adopts normal tier on a root-holder's password
-- sign-in whenever no password wrap exists, which is right for an account that has never chosen
-- (every account predating 00013 is secure by accident) and wrong for one that switched to secure
-- on purpose: the next sign-in on any machine put the password wrap back, without a prompt. The
-- two states look identical in `UserRootWrap`, so the choice has to be stored.
--
-- `secureTierChosenAt` is set when the password wrap is deleted -- the switch to secure is the
-- only path that deletes it -- and cleared only by a password-wrap write that says it is the
-- user's explicit switch back. While it is set, the relay refuses any other password-wrap write,
-- so the guarantee holds against clients released before this migration too: their automatic
-- adoption is refused, and they already swallow that failure.
--
-- # The backfill, and which way it errs
--
-- An account that is secure today may have chosen it or never been offered the choice, and
-- nothing records which. The backfill marks every provisioned account with no password wrap as
-- having chosen secure tier. That errs in the direction that never weakens an account: one that
-- was secure only by default stays secure (as it has always been) instead of being moved to
-- normal tier at its next sign-in, and its owner can still switch in Settings. The other direction
-- would silently downgrade every user who had deliberately chosen secure tier, once more.

-- # Enforced by the database as well
--
-- The Go writer refuses the write before making it, which is where the 409 comes from. A trigger on
-- `UserRootWrap` refuses it too, so the guarantee also holds for a writer that predates this
-- migration -- an old replica still serving during a rolling deploy -- and for any write path added
-- later. The explicit switch back clears the flag *before* inserting, in the same transaction, so
-- it passes. Rolling this migration back removes both, and with them the protection: treat a
-- `goose down` past 00018 as a security change, not a routine reversal.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "secureTierChosenAt" TIMESTAMP(3);
-- +goose StatementEnd

-- +goose StatementBegin
UPDATE public."User" u
   SET "secureTierChosenAt" = CURRENT_TIMESTAMP
 WHERE u."recoveryPublicKey" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public."UserRootWrap" w WHERE w."userId" = u."id" AND w.kind = 'password');
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION secure_tier_choice_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'password' AND EXISTS (
    SELECT 1 FROM public."User" WHERE "id" = NEW."userId" AND "secureTierChosenAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'this account chose secure tier'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'secure_tier_chosen';
  END IF;
  RETURN NEW;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER "UserRootWrap_secure_tier_choice"
  BEFORE INSERT OR UPDATE ON public."UserRootWrap"
  FOR EACH ROW EXECUTE FUNCTION secure_tier_choice_guard();
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TRIGGER IF EXISTS "UserRootWrap_secure_tier_choice" ON public."UserRootWrap";
-- +goose StatementEnd

-- +goose StatementBegin
DROP FUNCTION IF EXISTS secure_tier_choice_guard();
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."User" DROP COLUMN IF EXISTS "secureTierChosenAt";
-- +goose StatementEnd
