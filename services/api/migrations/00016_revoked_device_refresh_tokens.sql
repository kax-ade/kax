-- Revoke the refresh tokens that a device revocation should already have revoked (#869).
--
-- Until #869, revoking a device only stamped `Device."revokedAt"`: the device's refresh tokens
-- kept rotating, and so did the account's unbound ones -- the tokens a password sign-in issues,
-- which name no device, and which a stolen laptop holds from its own sign-in. The route now revokes
-- both in the revoking transaction. This applies the same rule, once, to every account that has
-- ever revoked a device:
--
--   - every live token bound to a revoked device, and
--   - every live unbound token of an account with a revoked device.
--
-- The second is deliberately not narrowed by date. Before the fix a revoked device could keep
-- *rotating* its unbound token, and each rotation writes a new row with a fresh `createdAt`, so the
-- token a thief holds today can post-date the revocation; there is no lineage column to trace it
-- back. Nothing a client ships redeems a refresh token (the desktop and the CLI re-authenticate
-- with their device key), so a token revoked here costs a signed-in client nothing.
--
-- Data only, and idempotent: running it twice revokes nothing the second time. There is no Down --
-- un-revoking a credential is not a rollback anyone should get by migrating down.

-- +goose Up

-- +goose StatementBegin
UPDATE public."RefreshToken" rt
   SET "revokedAt" = now()
 WHERE rt."revokedAt" IS NULL
   AND (
     rt."deviceId" IN (SELECT d."id" FROM public."Device" d WHERE d."revokedAt" IS NOT NULL)
     OR (
       rt."deviceId" IS NULL
       AND rt."userId" IN (SELECT d."userId" FROM public."Device" d WHERE d."revokedAt" IS NOT NULL)
     )
   );
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
SELECT 1;
-- +goose StatementEnd
