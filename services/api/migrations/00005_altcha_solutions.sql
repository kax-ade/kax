-- Make an altcha proof of work single-use.
--
-- The verification in internal/altcha is stateless by construction: a solved payload is a
-- signed challenge plus a number that hashes to it, and nothing about checking that changes
-- when it is checked twice. So without this table an attacker solves one challenge and
-- registers with it for the whole ten-minute window, which is the entire attack the proof of
-- work exists to make expensive.
--
-- # Why the salt, hashed
--
-- The salt is the challenge's identity: it is freshly random per challenge, it is an input to
-- the digest, and the digest is what the signature covers -- so two payloads sharing a salt
-- are two submissions of one challenge. Storing SHA-256 of it rather than the salt itself is
-- not protecting a secret (a salt is public by the time it is submitted); it is keeping the
-- table uniformly sized and leaving nothing in it that can be replayed against anything else.
--
-- # Why there is no cleanup job
--
-- Rows are inserted only inside the register transaction, so a row exists only because a
-- registration *committed*. Every commit that adds one also deletes every expired one, in the
-- same statement pair. The table therefore holds the last ten minutes of successful
-- registrations, plus -- if registrations stop entirely and forever -- whatever was live at
-- the last one. That residue is bounded by a rate-limited endpoint's throughput over ten
-- minutes and is two short columns wide, which is not a size worth a scheduled job.
--
-- Note the ordering that reasoning depends on, which internal/accounts states again at the
-- call site: the DELETE runs *before* the INSERT. A 23505 aborts the transaction, and nothing
-- further can run on it, so a cleanup placed after the insert would never execute on exactly
-- the replay path that proves the table is working.
--
-- # timestamp(3) without time zone
--
-- Matching every other expiry column in this schema (see 00003_public_baseline.sql, which
-- says the Prisma-built types are preserved exactly). `timestamptz` would be the better type
-- in a vacuum, and choosing it here would make this the one table whose expiry comparisons
-- read differently from `EmailVerification`, `WorkspaceInvite`, `AuthKey` and
-- `DeviceAuthRequest`. The session-timezone hazard that usually argues for `timestamptz` does
-- not arise: no query in internal/ compares one of these columns against `now()`. Every one
-- passes the instant from Go as a parameter, already `.UTC()`, and this table's queries do the
-- same.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE public."AltchaSolution" (
    "saltHash" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."AltchaSolution"
    ADD CONSTRAINT "AltchaSolution_pkey" PRIMARY KEY ("saltHash");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "AltchaSolution_expiresAt_idx" ON public."AltchaSolution" USING btree ("expiresAt");
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."AltchaSolution";
-- +goose StatementEnd
