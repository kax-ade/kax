-- The account root's signature over a device key, so "whose device is this" stops being the
-- relay's answer alone.
--
-- # What this closes
--
-- A daemon seals a key grant to a device public key it read from `GET /machines/:id/owner`. That
-- list comes from this table, so a relay that inserted a row of its own would be sealed the
-- session key by every daemon that trusted it -- and nothing in the protocol contradicted that.
--
-- A certificate is signed by the user's root (`User."recoveryPublicKey"`), whose secret half the
-- relay never receives. So the relay stores these, serves these, and cannot forge one.
--
-- # Two columns rather than one JSON blob
--
-- `cert` holds the canonical JSON body that was signed and `certSig` its detached signature. The
-- body is stored verbatim rather than reconstructed from the row, because a verifier has to hash
-- exactly the bytes the issuer hashed: rebuilding it from `id`/`publicKey`/`userId` would work
-- until the day one of those is re-encoded, re-ordered or trimmed somewhere in the stack, and then
-- every signature in the fleet fails at once for a reason nobody can see.
--
-- Neither column is validated here, matching every other key-material column in this schema: they
-- are client-side ciphertext and signatures the services cannot open, and a stricter writer would
-- refuse payloads a client already sends. See `internal/recovery`'s package doc.
--
-- # Both nullable, and absent means uncertified rather than invalid
--
-- Every device enrolled before this migration has neither, and there is no backfill possible --
-- only a device holding the account root can sign one, and the server does not hold it. So the
-- fleet is uncertified on the day this lands, and a consumer that treated absent as invalid would
-- stop sealing to every existing device at once. Daemons therefore warn before they refuse; the
-- flip to refusing belongs with the approval flow that gets the remaining devices certified.
--
-- # Why there is no constraint tying them together
--
-- A CHECK that both are set or neither would be correct and would buy nothing: a caller that can
-- write one can write both, the reader treats a half-populated row as uncertified anyway, and the
-- constraint would have to be dropped the moment a second signature format wants to live here.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Device"
    ADD COLUMN IF NOT EXISTS "cert" text;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Device"
    ADD COLUMN IF NOT EXISTS "certSig" text;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
-- Lossless in the sense that matters: a certificate is re-issuable by any device holding the root,
-- and holds no secret. Unlike a root wrap, losing one costs a signature rather than an account.
ALTER TABLE public."Device"
    DROP COLUMN IF EXISTS "certSig";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Device"
    DROP COLUMN IF EXISTS "cert";
-- +goose StatementEnd
