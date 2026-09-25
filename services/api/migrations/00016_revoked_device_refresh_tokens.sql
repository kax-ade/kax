-- Revoke the refresh tokens that a device revocation should already have revoked (#869).
--
-- Until #869, revoking a device only stamped `Device."revokedAt"`: the device's refresh tokens
-- kept rotating, and so did the account's unbound ones -- the tokens a password sign-in issues,
-- which name no device, and which a stolen laptop holds from its own sign-in. The route now revokes
-- both in the revoking transaction. This applies the same rule, once, to every revocation that
-- happened before it:
--
--   - a live token bound to a revoked device, and
--   - a live unbound token of an account, **issued before** one of its devices was revoked.
--
-- The second is the conservative reading of "what the route would have revoked": a token issued
-- after the revocation was not held by the revoked device at the time and is left alone. Nothing a
-- client ships redeems a refresh token (the desktop and the CLI re-authenticate with their device
-- key), so a token revoked here costs a signed-in client nothing.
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
       AND EXISTS (
         SELECT 1 FROM public."Device" d
          WHERE d."userId" = rt."userId"
            AND d."revokedAt" IS NOT NULL
            AND d."revokedAt" >= rt."createdAt"
       )
     )
   );
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
SELECT 1;
-- +goose StatementEnd
