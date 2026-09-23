-- Where a version's icon file lives in the object store.
--
-- The gap 00001 recorded and declined to guess at: §4.1 stores a package's icon at
-- `plugins/<id>/<version>/icon.<ext>` and §4.3 serves `GET /plugins/{id}/icon` from it, but §4.2's
-- table list has no column naming the object -- so the route had nothing to look the key up in.
-- The publish path (`publish.go`) is the task that first needs to *find* that object, which is the
-- condition 00001 set for adding it.
--
-- # On plugin_version, not plugin_asset
--
-- An icon is not a platform. `plugin_asset` is keyed `(plugin_id, version, platform)` and every row
-- is one installable archive; an icon belongs to the *release*, is the same picture whichever
-- platform a person installs, and is served to a catalog reader who has chosen no platform at all.
-- A row in plugin_asset would have to invent a platform value for it, and then every query that
-- lists "the archives of this version" would have to remember to exclude it.
--
-- # Nullable, and null together
--
-- A package's icon file is *discovered* rather than declared -- a manifest's `icon` field is
-- `{ glyph, tone }`, two names into art the client bundles, and never a file name -- so a package
-- may simply not have one, and `/icon` answers 404 for it. Both columns are therefore nullable, and
-- the CHECK below makes them null or set *together*: a key with no media type is an object the icon
-- route cannot send a Content-Type for, and a media type with no key names nothing at all.
--
-- The media type is deliberately **not** enumerated by a CHECK, in contrast with `sha256`'s hex
-- constraint next door. The pairing above is an invariant of this schema; the set of icon formats is
-- `PluginIconFile`'s (`icon.svg`, `icon.png`) and belongs to the protocol, which is where it is
-- already closed -- an enumerating CHECK here would make adding a third format a migration that must
-- land before the code, for a value no query filters on.
--
-- Like 00001, every identifier is unqualified: the connection applying this has `search_path` set to
-- the schema this service owns.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE plugin_version
  ADD COLUMN icon_object_key TEXT,
  ADD COLUMN icon_media_type TEXT,
  ADD CONSTRAINT plugin_version_icon_pair
    CHECK ((icon_object_key IS NULL) = (icon_media_type IS NULL)),
  ADD CONSTRAINT plugin_version_icon_object_key_nonempty
    CHECK (icon_object_key IS NULL OR icon_object_key <> ''),
  ADD CONSTRAINT plugin_version_icon_media_type_nonempty
    CHECK (icon_media_type IS NULL OR icon_media_type <> '');
-- +goose StatementEnd

-- +goose Down

-- The constraints go with the columns.
-- +goose StatementBegin
ALTER TABLE plugin_version
  DROP COLUMN icon_object_key,
  DROP COLUMN icon_media_type;
-- +goose StatementEnd
