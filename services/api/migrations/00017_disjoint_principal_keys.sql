-- Keep device keys and machine keys disjoint (#871).
--
-- `POST /auth/verify` resolves a signed challenge by looking the key up as a device and then as a
-- machine, and until now nothing stopped one key from being in both tables: `Device_publicKey_key`
-- and `Machine_publicKey_key` are each unique only within their own table. A machine's public key
-- is not a secret -- every grantee of a key grant receives it -- so an account could register it as
-- one of its own devices, after which the machine's signature resolved to that account and the
-- machine could never obtain a machine token again.
--
-- # A trigger on both tables, serialised per key
--
-- Each route now checks the other table before it writes, but a check in each write path is exactly
-- the arrangement that let this happen: it holds only for the paths someone remembered. So the rule
-- lives here, where every insert into either table meets it -- the device routes, the device-flow
-- poll, the bootstrap seed, machine enrolment, and anything written later.
--
-- A plain "does the other table have it" check is racy under READ COMMITTED: a device insert and a
-- machine insert of the same key, in two transactions, would each look, each see nothing, and both
-- commit. So the trigger first takes a transaction-scoped advisory lock derived from the key. Both
-- tables' triggers take the same lock for the same key, so the second writer waits for the first to
-- finish and then -- the check being a fresh statement -- sees the committed row. A hash collision
-- between two different keys costs only a moment of unnecessary waiting.
--
-- That argument holds only under READ COMMITTED, where each statement takes a fresh snapshot. Under
-- REPEATABLE READ or SERIALIZABLE the snapshot is the transaction's first statement's, taken before
-- the lock wait, so the second writer would check a stale view and both could commit. Nothing in
-- the service writes these tables at another level; the trigger refuses to run under one rather than
-- let a future caller (or a changed `default_transaction_isolation`) reopen the race silently.
--
-- The refusal is SQLSTATE 23505 naming `principal_public_key_disjoint`, so the service maps it to
-- the same 409 a same-table collision already answers.
--
-- # Existing rows are not rewritten
--
-- A key already present in both tables is left as it is: which row is the legitimate one is not
-- something a migration can know, and revoking or deleting either would be a silent change to an
-- account. The service refuses such a key at `/auth/verify` (it fails closed rather than choosing,
-- whether or not the device is revoked), and reports every such pair at startup -- comparing decoded
-- keys, so two spellings of one key are caught too -- so an operator can resolve them. Resolving one
-- means deleting a row: revoking the device leaves it in the table, and the key still fails closed.

-- +goose Up

-- +goose StatementBegin
CREATE FUNCTION principal_public_key_disjoint() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'principal key writes must run under READ COMMITTED, not %', current_setting('transaction_isolation')
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cadre.principal_public_key:' || NEW."publicKey", 0));
  IF TG_TABLE_NAME = 'Device' THEN
    IF EXISTS (SELECT 1 FROM public."Machine" WHERE "publicKey" = NEW."publicKey") THEN
      RAISE EXCEPTION 'this public key is enrolled as a machine'
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'principal_public_key_disjoint';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM public."Device" WHERE "publicKey" = NEW."publicKey") THEN
      RAISE EXCEPTION 'this public key is registered as a device'
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'principal_public_key_disjoint';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER "Device_publicKey_disjoint"
  BEFORE INSERT OR UPDATE OF "publicKey" ON public."Device"
  FOR EACH ROW EXECUTE FUNCTION principal_public_key_disjoint();
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER "Machine_publicKey_disjoint"
  BEFORE INSERT OR UPDATE OF "publicKey" ON public."Machine"
  FOR EACH ROW EXECUTE FUNCTION principal_public_key_disjoint();
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TRIGGER IF EXISTS "Machine_publicKey_disjoint" ON public."Machine";
-- +goose StatementEnd

-- +goose StatementBegin
DROP TRIGGER IF EXISTS "Device_publicKey_disjoint" ON public."Device";
-- +goose StatementEnd

-- +goose StatementBegin
DROP FUNCTION IF EXISTS principal_public_key_disjoint();
-- +goose StatementEnd
