-- The plugin registry's baseline: the four tables of the plugin-packages design §4.2, plus the
-- indexes §4.3's routes need.
--
-- Every identifier here is **unqualified**, for the reason `cadre-api`'s migration 00001 states
-- at length: the connection applying these has `search_path` set to the single schema this
-- service owns (CADRE_REGISTRY_DB_SCHEMA, no default), so an unqualified CREATE lands there and
-- cannot land in `public` -- the schema Prisma diffs. `internal/db/migratefs_test.go` asserts
-- that directly for this set rather than trusting the convention.
--
-- Nothing here references `public`, which is the same standing rule the api schema follows: a
-- cross-schema foreign key into `public` is silently cascade-dropped by a Prisma reset, so the
-- table survives without its constraint and nothing reports the missing guarantee. Admin
-- (`public."User"."isAdmin"`) is therefore *read* by the service through its api-schema pool and
-- never joined to from here. No extensions either -- see the search index below, which is the one
-- place that was tempting.
--
-- What is deliberately **not** in the DDL: the rule that a plugin id is prefixed by its
-- publisher's name. It is real (§4.2: "publisher.name is the id prefix") and it could be a CHECK
-- on `plugin`, but this schema has exactly one writer, so a CHECK would only duplicate the
-- ownership check §4.3 already requires on every publish and add a second place to change. The
-- api schema's constraints are belt-and-braces because a *second* service writes those tables;
-- that argument does not transfer.
--
-- Also not here, and a known gap rather than an omission: the object key of a version's icon
-- file, which §4.1 stores at `plugins/<id>/<version>/icon.<ext>` and §4.3 serves from
-- `GET /plugins/{id}/icon`. §4.2's table list has no column for it. Whichever task first needs to
-- *find* that object adds it in a follow-up migration; inventing a column here would be guessing
-- at the shape.

-- +goose Up

-- ---------------------------------------------------------------------------------------
-- publisher -- the namespace, and who owns it
-- ---------------------------------------------------------------------------------------
--
-- +goose StatementBegin
CREATE TABLE publisher (
  -- The namespace. This is the prefix of every plugin id the owner may publish, so it is the
  -- primary key rather than a surrogate: there is nothing to say about a publisher except its
  -- name, and a second key would let two rows claim one namespace.
  name TEXT PRIMARY KEY,

  -- The `cadre-api` user id that claimed it, as verified from the bearer token. A text id from
  -- another schema, held as a plain value: see the header on why there is no foreign key into
  -- `public."User"`.
  owner_user_id TEXT NOT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT publisher_name_nonempty CHECK (name <> ''),
  CONSTRAINT publisher_owner_nonempty CHECK (owner_user_id <> '')
);
-- +goose StatementEnd

-- Case-insensitive uniqueness, which the primary key does not give.
--
-- `Cadre` beside `cadre` would be two accounts owning one namespace: a publisher name is the
-- prefix of every plugin id it owns, and `PluginId` (packages/protocol/src/plugins.ts:20) admits
-- lower case only -- so both publishers' plugins would have to spell the prefix identically and
-- the ids would collide, with the second publisher's `Cadre.thing` unrepresentable and its
-- `cadre.thing` landing in the first's namespace.
--
-- Enforced here rather than by lower-casing on the way in, because the two are not the same
-- promise: normalising is something the claim route can forget, and this schema outlives any
-- particular version of that route. It does not *replace* validating the name against
-- `PluginId`'s grammar -- an upper-case name should be refused with a message, not accepted and
-- silently shadowed -- it makes the collision impossible when that check is missing or wrong.
-- +goose StatementBegin
CREATE UNIQUE INDEX publisher_name_lower_key ON publisher (lower(name));
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- plugin -- one row per published package id
-- ---------------------------------------------------------------------------------------
--
-- +goose StatementBegin
CREATE TABLE plugin (
  -- The manifest's own id (`publisher.name`), not a surrogate. It is what every route path
  -- carries and what every install records, so a generated key would be a join for nothing.
  id TEXT PRIMARY KEY,

  publisher_name TEXT NOT NULL REFERENCES publisher (name),

  -- The manifest's `name`, denormalised out of the JSONB so the catalog list and its search
  -- index do not have to read every version's manifest to render one row.
  display_name TEXT NOT NULL,
  description TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Unpublish (§4.3's `DELETE /plugins/{id}`) sets this and yanks every version. A timestamp
  -- rather than a delete: existing installs keep resolving by exact version, and an id that was
  -- once published can never be re-claimed by someone else, which a deleted row would allow.
  unpublished_at TIMESTAMPTZ,

  CONSTRAINT plugin_id_nonempty CHECK (id <> ''),
  CONSTRAINT plugin_display_name_nonempty CHECK (display_name <> ''),
  -- NULL means "no description"; the empty string would be a second spelling of the same thing,
  -- and the two sort and render differently.
  CONSTRAINT plugin_description_nonempty CHECK (description IS NULL OR description <> '')
);
-- +goose StatementEnd

-- The publisher's own plugin list, and the reverse side of the foreign key above -- Postgres
-- indexes the referenced column, never the referencing one, so without this an unpublish or a
-- publisher lookup is a sequential scan of every plugin in the registry.
-- +goose StatementBegin
CREATE INDEX plugin_publisher_name_idx ON plugin (publisher_name);
-- +goose StatementEnd

-- The `?q=` index, and the one decision here that needed a choice made.
--
-- **`gin` over `to_tsvector`, not `pg_trgm`.** Both were available on the development server
-- (`pg_trgm` 1.6, not installed); the deciding argument is that `pg_trgm` needs
-- `CREATE EXTENSION`, and an extension is a *schema-scoped object created by a superuser*. Into
-- `public` it would be exactly the Prisma drift this schema separation exists to prevent, and the
-- fence in `internal/db/migratefs_test.go` refuses it by name. Into the registry's own schema it
-- would work, but it would make this migration require a privilege the registry's deployed role
-- may not have -- a boot that fails on DDL, at the one moment nobody is watching. `to_tsvector`
-- is in `pg_catalog` and needs nothing.
--
-- The cost, recorded rather than discovered: a tsvector matches whole lexemes, so `?q=` is
-- prefix search at best (`to_tsquery('simple', 'stud:*')`) and cannot match mid-word the way
-- `%stud%` would under a trigram index. For a catalog of package names that is the right trade;
-- if it stops being, `pg_trgm` in the owned schema is the follow-up, with the privilege question
-- answered first.
--
-- `'simple'`, not `'english'`: package names and short descriptions are not prose, and the
-- English stemmer would fold `studios` into `studio` and drop `a`, `the` and `of` as stop words
-- -- which is wrong for a name like `The Editor`. `simple` lower-cases and splits, nothing more.
--
-- The config is cast to `regconfig` explicitly because that is what makes the expression
-- indexable: the two-argument `to_tsvector(regconfig, text)` is IMMUTABLE, while the one-argument
-- form reads `default_text_search_config` at runtime and is only STABLE, so Postgres refuses it
-- in an index.
-- +goose StatementBegin
CREATE INDEX plugin_search_idx ON plugin
  USING gin (to_tsvector('simple'::regconfig, display_name || ' ' || coalesce(description, '')));
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- plugin_version -- immutable, one row per (plugin, version)
-- ---------------------------------------------------------------------------------------
--
-- +goose StatementBegin
CREATE TABLE plugin_version (
  plugin_id TEXT NOT NULL REFERENCES plugin (id),

  -- The semver string as the manifest spells it, which is what a client asks for by name and
  -- what a lockfile records. Not usable for *ordering* -- see version_sort.
  version TEXT NOT NULL,

  -- The sortable key, written by the service from `version`.
  --
  -- # Why the text column alone is not enough
  --
  -- `ORDER BY version` is lexical, so `1.0.10` sorts **below** `1.0.9`: the comparison reaches
  -- the `1` of `10` and the `9` of `9` and stops, and `'1' < '9'`. The registry's whole
  -- latest-version answer -- the catalog row, the update check, the `?platform=` download of the
  -- newest build -- would then serve 1.0.9 as the newest release of a plugin that is on 1.0.10.
  -- Every other order is wrong too: `published_at` disagrees with semver the moment a patch to an
  -- older line ships after a new minor, which is what a maintenance branch *is*.
  --
  -- # Why a column rather than a comparison in Go
  --
  -- Ordering in Go means fetching every version of every plugin the query touches, which for a
  -- catalog page is the whole table; and `LIMIT`/cursor pagination cannot be expressed at all
  -- over an order the database does not know. So the key is stored, indexed, and compared in SQL.
  --
  -- # The shape
  --
  -- `<major>.<minor>.<patch>` each zero-padded to ten digits, then a tail:
  --
  --   * `~` (0x7E) when there is no prerelease
  --   * `-` (0x2D) followed by the normalised prerelease when there is one
  --
  -- so `1.0.0-rc.1` sorts below `1.0.0`, which is semver's rule and the reverse of what the
  -- version text does. Each prerelease identifier is prefixed `0` when it is numeric (and then
  -- zero-padded to ten digits, so eleven characters in all) and `1` when it is alphanumeric,
  -- because semver orders numeric identifiers below alphanumeric ones; identifiers are joined
  -- with `,`, so a shorter set of fields is a prefix of a longer one and sorts below it, which is
  -- semver's rule again. `1.0.0-rc.1` is therefore
  -- `0000000001.0000000000.0000000000-1rc,00000000001`.
  --
  -- Ten digits because semver's components are unbounded integers in principle and 2^32 needs
  -- ten; a component wider than that is refused by the service, not truncated here.
  --
  -- # Why `,` joins the identifiers and not `.`
  --
  -- Because `.` is byte 46 and `-` is byte 45, and `-` is a legal character *inside* a semver
  -- identifier. With `.` as the separator, `1.0.0-a.b` encodes to `1a.1b` and `1.0.0-a-b` to
  -- `1a-b`, and `1a-b` < `1a.1b` -- so the registry would report `a-b` as the earlier
  -- prerelease when semver §11.4 makes it the later one (first identifier `a` vs `a-b`, and `a`
  -- is a prefix). Any separator below byte 45 fixes it; `,` (44) is the one chosen. Found by an
  -- independent review pass, which flagged the constraint below as too loose and then asserted
  -- the opposite of this -- that hyphens inside identifiers preserve the ordering. They do not;
  -- the counterexample above is measured, and TestVersionSortOrdersAHyphenatedIdentifier keeps
  -- it.
  --
  -- # COLLATE "C"
  --
  -- Not decoration. The scheme above depends on `'-' < '~'` and on a prefix sorting below its
  -- extension, which are properties of **byte** order. A linguistic collation (`en_US.utf8`) may
  -- ignore punctuation at the primary level, which would make `1.0.0-rc.1` and `1.0.0` compare
  -- equal on everything that matters and leave the tie broken arbitrarily. Pinning the collation
  -- on the column pins it for the index too, so the ordering cannot change with the database's
  -- locale.
  --
  -- The pin is asserted against the catalogue (TestVersionSortPinsTheCollation) rather than
  -- through an ORDER BY, because an ORDER BY cannot see it: the development server's own
  -- collation already sorts bytes, so removing `COLLATE "C"` leaves every ordering test green.
  -- Measured -- the mutation was run.
  version_sort TEXT COLLATE "C" NOT NULL,

  -- The whole validated manifest, so the version detail route answers from one row and a client
  -- sees exactly the bytes that were validated at publish time. JSONB rather than columns
  -- because the manifest's own schema evolves additively (packages/protocol), and a column per
  -- field would make every additive protocol change a migration here.
  manifest JSONB NOT NULL,

  -- `manifest.engines.cadre`, denormalised for the same reason display_name is: the update check
  -- filters on it across every candidate version, and reading the JSONB to do that defeats any
  -- index.
  engines_cadre TEXT NOT NULL,

  -- The `cadre-api` user id that published it. Kept even after the publisher's ownership changes,
  -- because it is a record of who did the thing, not of who may do it now.
  published_by TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Yank (§4.3's `DELETE /plugins/{id}/versions/{version}`): hidden from search and from the
  -- plugin's version list, still downloadable by exact version so existing installs are
  -- untouched. A timestamp for the same reason unpublished_at is one.
  yanked_at TIMESTAMPTZ,

  -- Immutability is the primary key: a published (plugin, version) is never updated, only
  -- superseded. §4.3's `409` on a re-publish is this constraint reached through the service.
  PRIMARY KEY (plugin_id, version),

  CONSTRAINT plugin_version_version_nonempty CHECK (version <> ''),
  CONSTRAINT plugin_version_engines_nonempty CHECK (engines_cadre <> ''),
  CONSTRAINT plugin_version_published_by_nonempty CHECK (published_by <> ''),
  CONSTRAINT plugin_version_manifest_is_object CHECK (jsonb_typeof(manifest) = 'object'),

  -- The grammar of the sort key, enforced because the *service* writes it: a service that forgot
  -- to normalise would write the version text, which is precisely the unsortable value this
  -- column exists to replace, and nothing would notice until a catalog row named the wrong
  -- release.
  --
  -- The **canonical** grammar, not a loose shape. A first version admitted any
  -- `-[0-9A-Za-z.-]+` tail, which let two encodings of the same identifier coexist -- `-01` and
  -- `-00000000001` both look like the numeric identifier `1` and sort a page apart -- and an
  -- independent review pass called that out. So each identifier is spelled out: `0` plus exactly
  -- ten digits when numeric, `1` plus the identifier itself when alphanumeric, joined by `,`.
  -- An unpadded, doubly-separated or wrongly-prefixed tail is refused rather than stored and
  -- mis-sorted.
  --
  -- What it still does not check: that the key is the correct key *for this row's version*.
  -- Nothing short of parsing semver in SQL could, and that belongs in the service and is tested
  -- there.
  CONSTRAINT plugin_version_sort_shape CHECK (
    version_sort ~ '^[0-9]{10}[.][0-9]{10}[.][0-9]{10}([~]|-(0[0-9]{10}|1[0-9A-Za-z-]+)([,](0[0-9]{10}|1[0-9A-Za-z-]+))*)$'
  )
);
-- +goose StatementEnd

-- The latest-version access path: newest first within one plugin, by semver.
-- +goose StatementBegin
CREATE INDEX plugin_version_sort_idx ON plugin_version (plugin_id, version_sort DESC);
-- +goose StatementEnd

-- The recency access path, which is a different question from the one above and is asked by the
-- plugin detail route ("what shipped, and when").
-- +goose StatementBegin
CREATE INDEX plugin_version_published_at_idx ON plugin_version (plugin_id, published_at DESC);
-- +goose StatementEnd

-- ---------------------------------------------------------------------------------------
-- plugin_asset -- one archive per (plugin, version, platform)
-- ---------------------------------------------------------------------------------------
--
-- +goose StatementBegin
CREATE TABLE plugin_asset (
  plugin_id TEXT NOT NULL,
  version   TEXT NOT NULL,

  -- `any` for a platform-independent package, or an `os-cpu` string. Not CHECK-enumerated, for
  -- the reason `cadre-api`'s lifecycle_event.event_type records: the vocabulary grows with the
  -- platforms CADRE builds for, and an enumerating CHECK would make adding one a migration that
  -- must land before the code.
  platform TEXT NOT NULL,

  -- The S3 key: `plugins/<id>/<version>/<platform>.tgz` (§4.1). Stored rather than recomputed so
  -- that changing the key layout does not orphan every object already written.
  object_key TEXT NOT NULL,

  -- What the daemon verifies the download against, computed over the archive bytes at publish
  -- time. This is the integrity chain's root as far as an installing machine is concerned, which
  -- is why it is a column and not something read back out of the object store.
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,

  PRIMARY KEY (plugin_id, version, platform),

  -- The composite key, so an asset cannot exist for a version that does not. Not `ON DELETE
  -- CASCADE`: nothing deletes a version row (yank is a timestamp), so a cascade would only
  -- describe a path that must not exist.
  CONSTRAINT plugin_asset_version_fkey
    FOREIGN KEY (plugin_id, version) REFERENCES plugin_version (plugin_id, version),

  CONSTRAINT plugin_asset_platform_nonempty CHECK (platform <> ''),
  CONSTRAINT plugin_asset_object_key_nonempty CHECK (object_key <> ''),
  -- Lower-case hex, 64 characters. A sha256 that is the wrong length or the wrong case is a
  -- digest an installing daemon will compare and never match, so it is refused at the write.
  CONSTRAINT plugin_asset_sha256_hex CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- Zero bytes is not an archive.
  CONSTRAINT plugin_asset_size_positive CHECK (size_bytes > 0)
);
-- +goose StatementEnd

-- +goose Down

-- Dropped in dependency order: assets reference versions, versions reference plugins, plugins
-- reference publishers. The indexes go with their tables.
-- +goose StatementBegin
DROP TABLE plugin_asset;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE plugin_version;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE plugin;
-- +goose StatementEnd

-- +goose StatementBegin
DROP TABLE publisher;
-- +goose StatementEnd
