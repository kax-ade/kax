-- Profile pictures: three columns on `public."User"`, all of them nullable together.
--
-- # Why the bytes are in Postgres and not in object storage
--
-- The archive plane already stores blobs, and deliberately never touches their bytes: `archive_s3.go`
-- mints presigned URLs and the relay "stores ciphertext addresses, never ciphertext". Object storage
-- is also *optional* there, gated by `ArchiveRoutes.requireStorage`.
--
-- An avatar is the opposite case on all three counts. It is a few kilobytes rather than a session's
-- worth of events, it is **not** end-to-end encrypted (a face is not a transcript), and it has to
-- render on every deployment including the Postgres-only local dev server, which has no S3 at all.
-- So the row holds it. The archive rule is about keeping plaintext session content away from the
-- server, not a blanket ban on bytes in a column.
--
-- The size is bounded twice on purpose: the route caps the request body (`io.LimitReader`, with a one-byte overflow probe), and
-- the check below caps what can reach the table whatever route grows next. A `bytea` with no ceiling
-- is a 1 GB row waiting for the first person who uploads a RAW file.
--
-- # All three or none
--
-- `avatarData` without `avatarMime` is bytes nothing can label a `Content-Type` for; either without
-- `avatarVersion` is a picture no roster can name and therefore no client can fetch. One spelling of
-- "no picture" is easier to keep right than three, so the constraint enforces it rather than trusting
-- every future writer to set the trio.
--
-- # The version is content-addressed, and that is what makes the GET cacheable
--
-- `avatarVersion` is the hex SHA-256 of `avatarData`, minted by the route. It rides on every
-- `PresenceViewer`, so a client composes `GET /users/{id}/avatar?v=<version>` and may cache the
-- answer immutably: the URL changes exactly when the picture does. A serial counter would have done
-- for that, but re-uploading the same file would then invalidate every cached copy for nothing.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."User"
    ADD COLUMN IF NOT EXISTS "avatarData" bytea,
    ADD COLUMN IF NOT EXISTS "avatarMime" text,
    ADD COLUMN IF NOT EXISTS "avatarVersion" text;
-- +goose StatementEnd

-- +goose StatementBegin
-- All three, and all three *usable*. NULL-vs-NOT-NULL alone would still admit bytes beside
-- `avatarMime = ''`, which the route would serve with a blank `Content-Type`, and
-- `avatarVersion = ''`, whose `ETag: ""` matches every conditional request while naming a picture no
-- presence roster can publish. Empty `bytea` is refused for the same reason: it is a 0-byte image.
ALTER TABLE public."User"
    ADD CONSTRAINT "User_avatar_all_or_none" CHECK (
        ("avatarData" IS NULL AND "avatarMime" IS NULL AND "avatarVersion" IS NULL)
     OR (
            "avatarData" IS NOT NULL AND "avatarMime" IS NOT NULL AND "avatarVersion" IS NOT NULL
        -- The IS NOT NULL conjuncts above are load-bearing, not decoration: `length(NULL)` is NULL,
        -- and a CHECK that evaluates to NULL *passes*. Without them, bytes beside a NULL mime would
        -- satisfy this branch by being unknown rather than by being valid.
        AND octet_length("avatarData") > 0
        AND length("avatarMime") > 0
        AND length("avatarVersion") > 0
        )
    );
-- +goose StatementEnd

-- +goose StatementBegin
-- 262144 bytes = the 256 KiB the route accepts. Kept in step with `maxAvatarBytes` in
-- internal/server/avatar.go; a request over the route's cap is refused before it reaches here, so
-- this only ever fires for a writer that bypassed the route.
ALTER TABLE public."User"
    ADD CONSTRAINT "User_avatarData_size" CHECK (
        "avatarData" IS NULL OR octet_length("avatarData") <= 262144
    );
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
ALTER TABLE public."User"
    DROP CONSTRAINT IF EXISTS "User_avatarData_size",
    DROP CONSTRAINT IF EXISTS "User_avatar_all_or_none";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."User"
    DROP COLUMN IF EXISTS "avatarVersion",
    DROP COLUMN IF EXISTS "avatarMime",
    DROP COLUMN IF EXISTS "avatarData";
-- +goose StatementEnd
