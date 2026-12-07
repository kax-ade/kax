-- Request origin metadata on DeviceAuthRequest for phone-approved sign-in (#140).
--
-- Records the resolved client IP (`requestedFrom`) and bounded User-Agent (`userAgent`) observed
-- when `POST /auth/device/start` created the request, so an already-signed-in phone can show
-- what is being approved and from where before calling `/auth/device/approve` or `/auth/device/deny`.
-- Both columns are nullable so pre-existing rows and requests without a User-Agent need no backfill.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."DeviceAuthRequest"
    ADD COLUMN IF NOT EXISTS "requestedFrom" text,
    ADD COLUMN IF NOT EXISTS "userAgent" text;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
ALTER TABLE public."DeviceAuthRequest"
    DROP COLUMN IF EXISTS "userAgent",
    DROP COLUMN IF EXISTS "requestedFrom";
-- +goose StatementEnd
