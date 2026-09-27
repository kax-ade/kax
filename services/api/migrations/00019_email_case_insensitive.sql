-- One address, one account, whatever its case (#880).
--
-- `User_email_key` is a plain unique index on the column, so `CEO@example.com` and
-- `ceo@example.com` were two accounts: a look-alike an attacker could register beside the real
-- one. The service now lower-cases an address before it stores or compares it
-- (accounts.NormalizeEmail); this migration brings the existing rows into line and makes the
-- database hold the rule.
--
-- # Existing rows: normalised, unless that would merge two accounts
--
-- Every address is lower-cased **except** where two or more accounts share it up to case. Those
-- are left exactly as they are -- which of them is the address's owner, and what becomes of the
-- other, is not something a migration can decide, and merging accounts would move one person's
-- sessions, machines and archives to another. They are reported instead: a WARNING here, and on
-- every start of cadre-api (identity.EmailCaseCollisions, by account id -- addresses are personal
-- data). Login and registration treat such an address as ambiguous: an exact spelling still
-- reaches its own account, any other spelling reaches neither, and nobody can register it again.
--
-- # The index
--
-- `User_email_lower_key` is unique on `lower("email")`. When collisions exist it excludes the
-- colliding rows by id -- a literal list, which a partial-index predicate may hold -- so the rest
-- of the table is still covered and the migration does not fail on data only an operator can
-- fix. Once they are resolved, recreating the index without the predicate restores full cover.
-- Until then the excluded rows' addresses are guarded by the service rather than the index:
-- registration compares case-insensitively and refuses any address one of them holds, but a raw
-- insert of such an address would not be refused. That gap is limited to addresses already in a
-- reported collision, and is the price of not refusing to migrate over data only a person can fix.
-- A plain index on the same expression serves the case-insensitive lookups either way.

-- +goose Up

-- +goose StatementBegin
UPDATE public."User" u
   SET "email" = lower(u."email")
 WHERE u."email" <> lower(u."email")
   AND NOT EXISTS (
     SELECT 1 FROM public."User" o WHERE o."id" <> u."id" AND lower(o."email") = lower(u."email")
   );
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "User_email_lower_idx" ON public."User" (lower("email"));
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
DECLARE
  colliding text;
  collisions int;
BEGIN
  SELECT string_agg(quote_literal(u."id"), ', ' ORDER BY u."id"), count(*)
    INTO colliding, collisions
    FROM public."User" u
   WHERE u."email" IS NOT NULL
     AND EXISTS (SELECT 1 FROM public."User" o WHERE o."id" <> u."id" AND lower(o."email") = lower(u."email"));
  IF colliding IS NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX "User_email_lower_key" ON public."User" (lower("email"))';
  ELSE
    RAISE WARNING 'cadre #880: % accounts share an email address with another account up to case. They are left unchanged and excluded from "User_email_lower_key" until an operator resolves them: %', collisions, colliding;
    EXECUTE 'CREATE UNIQUE INDEX "User_email_lower_key" ON public."User" (lower("email")) WHERE "id" NOT IN (' || colliding || ')';
  END IF;
END
$$;
-- +goose StatementEnd

-- +goose Down

-- The lower-casing is not undone: the original spellings are not kept. So a rollback to a binary
-- from before #880, which matched addresses exactly, leaves every account whose address was
-- normalised reachable only by its lower-case spelling. Users who type another case must be told
-- to use lower case until the roll-forward; nothing else about those accounts changes.

-- +goose StatementBegin
DROP INDEX IF EXISTS public."User_email_lower_key";
-- +goose StatementEnd

-- +goose StatementBegin
DROP INDEX IF EXISTS public."User_email_lower_idx";
-- +goose StatementEnd
