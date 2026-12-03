-- +goose Up
-- Restore code wraps for accounts provisioned before the writer updated both locations.
INSERT INTO public."UserRootWrap" ("userId", kind, wrap)
SELECT id, 'code', "recoveryCodeWrap"
  FROM public."User"
 WHERE "recoveryPublicKey" <> ''
   AND "recoveryCodeWrap" <> ''
ON CONFLICT ("userId", kind) DO NOTHING;

-- +goose Down
-- Repaired wraps cannot be distinguished from wraps written by the application.
SELECT 1;
