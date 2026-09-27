-- The address-reclaim link (#880).
--
-- Somebody who registers an address they do not own holds it, unconfirmed, until its confirmation
-- link expires. The owner of the address can end that early: they ask for a reclaim link, it is
-- mailed to the address, and following it replaces the unconfirmed account with one that has the
-- owner's own password. Only an *unconfirmed* account can be replaced this way; a confirmed one is
-- never touched.
--
-- # Keyed by the address, not by an account
--
-- A reclaim link names an address. The account holding it when the link is mailed may be gone when
-- it is followed (expired and swept, say) or may be a different unconfirmed account by then. What
-- the link proves is control of the mailbox, and that is a property of the address.
--
-- # The same token shape as EmailVerification
--
-- sha256(token), base64url, unpadded, of 32 random bytes; only the hash is stored, and a row is
-- stamped when spent rather than deleted. `createdAt` is what the per-address cap counts.
--
-- # Cleanup
--
-- Rows are short-lived (an hour). Each new link deletes the expired ones in the same transaction,
-- which is the AltchaSolution arrangement (00005) and for its reason: the table holds at most an
-- hour of links, which is not worth a scheduled job.
--
-- # timestamp(3) without time zone
--
-- Like every other expiry column here (see 00005). Every comparison binds an instant from Go,
-- already UTC.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE public."EmailReclaim" (
    "tokenHash" text NOT NULL,
    "email" text NOT NULL,
    "createdAt" timestamp(3) without time zone NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "consumedAt" timestamp(3) without time zone
);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."EmailReclaim"
    ADD CONSTRAINT "EmailReclaim_pkey" PRIMARY KEY ("tokenHash");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "EmailReclaim_email_createdAt_idx" ON public."EmailReclaim" USING btree ("email", "createdAt");
-- +goose StatementEnd

-- +goose StatementBegin
CREATE INDEX "EmailReclaim_expiresAt_idx" ON public."EmailReclaim" USING btree ("expiresAt");
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."EmailReclaim";
-- +goose StatementEnd
