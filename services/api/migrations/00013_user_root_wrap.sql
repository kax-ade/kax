-- Several independent wraps of one unchanged root key, replacing the single `recoveryCodeWrap`.
--
-- # What a root wrap is
--
-- A user's root key (the `usk`, whose public half is `User."recoveryPublicKey"`) is what opens
-- every `ArchiveKeyWrap` that user owns. It is never stored in the clear server-side; it is stored
-- *wrapped* under a key derived from a passphrase the server never receives. Until now there was
-- exactly one such wrap and exactly one passphrase kind: the recovery code, in
-- `User."recoveryCodeWrap"`.
--
-- # Why a table rather than a second column
--
-- One column forces a false choice. An account can have a recovery code *or* a password-derived
-- wrap, never both, so enabling the convenient one means deleting the durable one -- and the
-- deletion is unrecoverable, because a root wrap is the only copy of the root the server has.
-- Two columns would fix that arity and nothing else: the set of passphrase kinds is open (a
-- hardware-backed wrap and an exported key file are both wanted), and each new kind would be
-- another migration and another nullable column that every reader has to know about.
--
-- A row per `(userId, kind)` makes "add a wrap" and "drop a wrap" ordinary writes, and makes the
-- account's security tier a *derived* property rather than a stored flag -- see below.
--
-- # `recoveryPublicKey` is deliberately not touched
--
-- Adding, removing or re-sealing a wrap changes only how the root is *reached*, never the root
-- itself, so `recoveryPublicKey` stays byte-identical and every `ArchiveKeyWrap`,
-- `UserRecoveryWrap` and `RecoveryShare` sealed to it stays valid. That is the whole reason this
-- design is affordable: a password change or a tier switch costs one row, not a re-encryption pass
-- over every archive. `SetUserRecoveryKey` remains the only writer of that column, and
-- provisioning remains its only caller.
--
-- # Why the old column is kept, and read through
--
-- `recoveryCodeWrap` is backfilled into `kind = 'code'` here and **left in place**. It currently
-- holds the only copy of some users' root, so dropping it in the same release that starts writing
-- the new table would make a rollback lose key material rather than lose a feature. The column is
-- dropped in a later migration, once the table has been the source of truth for a release.
--
-- Consequence worth stating: for one release two places can answer "what is this user's code
-- wrap", and they must not disagree. The writers are therefore paired -- a code-wrap write updates
-- both -- and the reader prefers the table. See `recovery.RootWraps`.
--
-- # The tier is derived, not stored
--
--   secure = this user has NO wrap of kind 'password'
--
-- i.e. the tier is exactly the answer to "can the password reach the root". A stored
-- `securityMode` column beside these rows could contradict them, and the contradiction would be
-- a security claim that is false -- an account advertising "secure" while a password wrap sits in
-- the table. There is nothing to keep in step if the wraps *are* the answer.
--
-- # No cascade from `User`, deliberately
--
-- `ON DELETE CASCADE` is right here and is the same choice `UserRecoveryWrap` makes: a wrap is
-- meaningless without the user whose root it wraps, and leaving orphans would keep ciphertext of a
-- deleted account's key material.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE public."UserRootWrap" (
    "userId" text NOT NULL,
    kind text NOT NULL,
    wrap text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."UserRootWrap"
    ADD CONSTRAINT "UserRootWrap_pkey" PRIMARY KEY ("userId", kind);
-- +goose StatementEnd

-- +goose StatementBegin
-- Closed set: an unknown kind is a wrap nothing knows how to open, and a typo'd kind would read
-- as "this user has no password wrap" -- which is the tier claim above, silently wrong.
ALTER TABLE ONLY public."UserRootWrap"
    ADD CONSTRAINT "UserRootWrap_kind_check" CHECK (kind IN ('password', 'code'));
-- +goose StatementEnd

-- +goose StatementBegin
-- An empty wrap is worse than a missing one: it satisfies "a wrap exists" for the tier check and
-- for any `IS NOT NULL` provisioned test, while opening to nothing.
ALTER TABLE ONLY public."UserRootWrap"
    ADD CONSTRAINT "UserRootWrap_wrap_nonempty" CHECK (length(wrap) > 0);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."UserRootWrap"
    ADD CONSTRAINT "UserRootWrap_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose StatementBegin
-- Backfill, not a move: the source column is left as written. `WHERE ... IS NOT NULL` skips the
-- half-provisioned rows that `userKeyProvisioned` already treats as unprovisioned, so this cannot
-- invent a wrap for an account that has no root.
INSERT INTO public."UserRootWrap" ("userId", kind, wrap)
SELECT id, 'code', "recoveryCodeWrap"
  FROM public."User"
 WHERE "recoveryCodeWrap" IS NOT NULL
   AND length("recoveryCodeWrap") > 0
   AND "recoveryPublicKey" IS NOT NULL
ON CONFLICT ("userId", kind) DO NOTHING;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
-- Dropping the table loses only wraps added *since* this migration -- which for `kind = 'code'` is
-- nothing, the writers being paired, so every account keeps a working recovery code and rolling
-- back costs it the password wrap and nothing else.
--
-- **That claim is only true because a `code` wrap cannot be deleted.** An earlier version of this
-- note said the same thing while `DELETE /auth/recovery/root-wrap/code` existed, and it was false
-- for exactly the accounts that had used it: add a password wrap, delete the code wrap (permitted,
-- one wrap remained), then roll back, and the account has no reachable root at all. Raised in
-- review. `Session.DeleteRootWrap` now refuses any kind but `password`, which is what makes this
-- down-migration lossless rather than merely usually-lossless. Lifting that refusal and dropping
-- the legacy column belong to the same later change.
DROP TABLE IF EXISTS public."UserRootWrap";
-- +goose StatementEnd
