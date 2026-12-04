package registry

// Every SQL statement this service runs, behind one type.
//
// # The shape, and why it is one type
//
// `internal/relay` splits its database access into two types over two pools, because §10.1 gave it
// a read set and a write set whose difference is the whole safety argument there. This service is
// not in that position: it *owns* every table it writes, and the one table it reads from somebody
// else's schema is `public."User"."isAdmin"`. So one Store, with the split expressed where it
// actually exists -- in the two pool fields below -- rather than in two types that would only ever
// be constructed together.
//
// The pools come from one `db.Open`, which is `cmd/cadre-registry`'s "one pool, not two" decision
// reached one layer down: `Writer`'s `search_path` is the schema this service owns, so every
// statement below naming `publisher`, `plugin`, `plugin_version` or `plugin_asset` is unqualified
// and lands there; `public."User"` is written out in full, and a schema-qualified read never
// consults `search_path`, so it does not matter which pool serves it. It is served by `Reader`
// anyway -- the pool `internal/db` opens with `default_transaction_read_only=on` -- for the reason
// `internal/relay`'s IdentityReader gives: this service has no business writing to another
// service's identity table, and the cheapest way to keep it that way is to hold a handle that
// Postgres refuses writes on.
//
// # What is *not* here
//
// No HTTP, no object store, no archive handling: a method takes a context and values and returns
// values and an error. §4.3's routes (Task 6) and the publish path (Task 5) compose these.
//
// # Immutability, in two places
//
// A published `(plugin, version)` is never rewritten, only superseded -- so InsertVersion's version
// row is `ON CONFLICT DO NOTHING` and its asset row is the thing that reports `ErrVersionExists`.
// Yank and Unpublish are timestamps rather than deletes, and neither touches `plugin_asset`: an
// existing install resolves by exact version and must keep working, which is asserted directly in
// store_test.go rather than left to the SQL to imply.

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

// The errors a caller branches on.
//
// Sentinels rather than typed errors carrying the offending value, because every caller is an HTTP
// handler choosing a status code: §4.3 answers `409` to both of these and nothing else needs to
// know more than which one it was. They are wrapped with `%w` into a message naming the value, so
// the detail is in the log line without being in the type.
var (
	// ErrPublisherTaken is ClaimPublisher's refusal: the name already exists, or exists in another
	// case. Case matters because `publisher.name` is the prefix of every plugin id it owns and
	// `PluginId` admits lower case only, so `Cadre` beside `cadre` would be two accounts owning one
	// namespace -- refused by `publisher_name_lower_key` in the baseline migration.
	ErrPublisherTaken = errors.New("that publisher name is already claimed")

	// ErrVersionExists is InsertVersion's refusal: this `(plugin, version, platform)` already has an
	// asset. Versions are immutable; a publisher who wants to change something publishes a new one.
	ErrVersionExists = errors.New("that version already has an asset for that platform")

	// ErrNotFound is the refusal of the two verbs that address an existing row -- Yank and
	// Unpublish. A caller that turns it into a `404` and a caller that turns it into the
	// byte-identical "not yours" refusal (§4.3) both need to be able to tell it apart from a
	// database failure, which is the only reason it is a sentinel.
	ErrNotFound = errors.New("no such row")

	// ErrBadCursor is Search's refusal of a `?cursor=` this registry did not issue.
	//
	// A sentinel for one reason: §4.3's search route has to answer `400` to it and `500` to a
	// database failure, and without something to branch on a truncated cursor would be reported as
	// this service being broken. decodeCursor's own doc argues why a bad cursor is refused at all
	// rather than silently restarting at page one.
	ErrBadCursor = errors.New("that cursor is not one this registry issued")
)

// Store is every query the registry runs.
type Store struct {
	// writer serves this service's own four tables. `search_path` is the owned schema, so the
	// statements are unqualified.
	writer *sql.DB
	// reader serves `public."User"` and nothing else. Read-only at the server
	// (`default_transaction_read_only=on`), which is why the admin read goes through it rather
	// than through the pool that is allowed to write.
	reader *sql.DB
}

// NewStore builds the store over the one `*db.DB` this service opens.
//
// Takes the whole handle and does the pairing itself, the way `relay.NewPostgresStores` does: a
// constructor taking two `*sql.DB` would let a call site hand the writer to the admin read, and the
// only symptom would be that a defence nobody can see stopped applying.
func NewStore(database *db.DB) *Store {
	if database == nil {
		panic("registry.NewStore: a *db.DB is required")
	}
	return &Store{writer: database.Writer, reader: database.Reader}
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

// Publisher is one claimed namespace.
type Publisher struct {
	Name string
	// OwnerUserID is erasedAccount for a reserved namespace whose owner was erased.
	OwnerUserID string
	CreatedAt   time.Time
}

// Plugin is one published package id, without its versions.
type Plugin struct {
	ID            string
	PublisherName string
	DisplayName   string
	// Description is "" when the column is NULL. The column refuses the empty string precisely so
	// that the two are not two spellings of one state in the database; they are one state here
	// because Go has no third option that a JSON response would render differently.
	Description   string
	CreatedAt     time.Time
	UnpublishedAt *time.Time
}

// Published reports whether the plugin is visible to a catalog reader.
func (p Plugin) Published() bool { return p.UnpublishedAt == nil }

// Version is one immutable release of a plugin.
type Version struct {
	PluginID string
	Version  string
	// VersionSort is the key the ordering is done on, carried out of the store so a test can
	// assert what was written rather than only what came back in order.
	VersionSort string
	// Manifest is the validated manifest exactly as it was published.
	Manifest     json.RawMessage
	EnginesCadre string
	PublishedBy  string
	PublishedAt  time.Time
	YankedAt     *time.Time
	// IconObjectKey and IconMediaType are the object store key and Content-Type of the icon file
	// found at this release's package root, or "" when the package shipped none. Discovered by the
	// publish path from the archive, never declared by the manifest -- see migration 00002. The
	// two are set or empty together, which the column CHECK enforces.
	IconObjectKey string
	IconMediaType string
}

// Yanked reports whether the version is hidden from new installs.
func (v Version) Yanked() bool { return v.YankedAt != nil }

// Prerelease reports whether this version's sort key encodes a semver prerelease.
//
// Read off the key rather than off the version text, so there is one parser: `versionSort` already
// decided the question when it chose the tail.
func (v Version) Prerelease() bool { return !strings.HasSuffix(v.VersionSort, releaseTail) }

// NewPlugin is UpsertPlugin's input.
type NewPlugin struct {
	ID            string
	PublisherName string
	DisplayName   string
	// Description "" is stored as NULL.
	Description string
}

// NewVersion is InsertVersion's input: the version row and the one asset that comes with it.
//
// One struct rather than two calls, because a version with no asset is not a thing §4.3 can
// produce -- a publish is an archive -- and two calls would be two chances to write the first
// without the second.
type NewVersion struct {
	PluginID     string
	Version      string
	Manifest     json.RawMessage
	EnginesCadre string
	PublishedBy  string
	// IconObjectKey and IconMediaType are "" for a package with no icon file; both are stored as
	// NULL then. Carried on the version rather than on the asset because an icon belongs to the
	// release, not to one platform's archive (migration 00002).
	IconObjectKey string
	IconMediaType string
	Asset         NewAsset
}

// NewAsset is one archive for one platform.
type NewAsset struct {
	// Platform is `any` or an `os-cpu` string.
	Platform  string
	ObjectKey string
	// SHA256 is lower-case hex, 64 characters; the column refuses anything else.
	SHA256    string
	SizeBytes int64
}

// Asset is a stored archive.
type Asset struct {
	PluginID  string
	Version   string
	Platform  string
	ObjectKey string
	SHA256    string
	SizeBytes int64
}

// ---------------------------------------------------------------------------------------------
// Publishers
// ---------------------------------------------------------------------------------------------

// ClaimPublisher inserts a publisher name for a user, or reports ErrPublisherTaken.
//
// `ON CONFLICT DO NOTHING` with no conflict target, so it arbitrates over *every* unique index on
// the table -- the primary key on `name` and `publisher_name_lower_key` on `lower(name)`. Naming
// one of them would have made the case-insensitive collision arrive as a raw 23505 instead, which
// a route would turn into a 500. The empty `RETURNING` is what says the row was already there:
// DO NOTHING suppresses the row, so no row means taken.
//
// Taken by the caller themselves is also ErrPublisherTaken. §4.3 says `409` when taken and does
// not distinguish, and a re-claim that quietly succeeded would be a route that answers `201` for a
// name it did not create.
//
// The name's *grammar* is not checked here. It belongs to the route, which has to refuse an
// upper-case or malformed name with a message naming the field; this layer's job is that the
// collision is impossible when that check is missing or wrong, which is the index's argument in
// the baseline migration. Empty is refused, because otherwise it arrives as a CHECK violation that
// nothing can read.
func (s *Store) ClaimPublisher(ctx context.Context, name, ownerUserID string) (Publisher, error) {
	if strings.TrimSpace(name) == "" {
		return Publisher{}, fmt.Errorf("registry: a publisher name is required")
	}
	if strings.TrimSpace(ownerUserID) == "" {
		return Publisher{}, fmt.Errorf("registry: claiming %q needs an owner", name)
	}

	var publisher Publisher
	err := s.writer.QueryRowContext(ctx,
		`INSERT INTO publisher (name, owner_user_id) VALUES ($1, $2)
		 ON CONFLICT DO NOTHING
		 RETURNING name, owner_user_id, created_at`,
		name, ownerUserID,
	).Scan(&publisher.Name, &publisher.OwnerUserID, &publisher.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Publisher{}, fmt.Errorf("%w: %q", ErrPublisherTaken, name)
	}
	if err != nil {
		return Publisher{}, fmt.Errorf("registry: claiming publisher %q: %w", name, err)
	}
	return publisher, nil
}

// PublishersOf lists the names a user owns, in name order.
//
// Ordered so a response is stable between calls; there is no pagination because §4.3's
// `/publishers/mine` is a whole answer and a person owns a handful of namespaces, not a page of
// them.
func (s *Store) PublishersOf(ctx context.Context, userID string) ([]Publisher, error) {
	rows, err := s.writer.QueryContext(ctx,
		`SELECT name, owner_user_id, created_at FROM publisher
		  WHERE owner_user_id = $1 ORDER BY name`, userID)
	if err != nil {
		return nil, fmt.Errorf("registry: listing publishers of %q: %w", userID, err)
	}
	defer func() { _ = rows.Close() }()

	// Non-nil and empty, so a caller marshalling this answers `[]` rather than `null`.
	publishers := []Publisher{}
	for rows.Next() {
		var publisher Publisher
		if err := rows.Scan(&publisher.Name, &publisher.OwnerUserID, &publisher.CreatedAt); err != nil {
			return nil, fmt.Errorf("registry: listing publishers of %q: %w", userID, err)
		}
		publishers = append(publishers, publisher)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("registry: listing publishers of %q: %w", userID, err)
	}
	return publishers, nil
}

// FindPublisher reads one publisher, or ErrNotFound.
//
// By exact name, not by `lower(name)`: the index makes a second case unreachable, so an exact
// match is a complete answer and a case-folding lookup would only invite a route to accept a name
// spelled in a case `PluginId` cannot represent.
func (s *Store) FindPublisher(ctx context.Context, name string) (Publisher, error) {
	var publisher Publisher
	err := s.writer.QueryRowContext(ctx,
		`SELECT name, owner_user_id, created_at FROM publisher WHERE name = $1`, name,
	).Scan(&publisher.Name, &publisher.OwnerUserID, &publisher.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Publisher{}, fmt.Errorf("%w: publisher %q", ErrNotFound, name)
	}
	if err != nil {
		return Publisher{}, fmt.Errorf("registry: reading publisher %q: %w", name, err)
	}
	return publisher, nil
}

func accountExists(ctx context.Context, queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, userID string) (bool, error) {
	var exists bool
	err := queryer.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM public."User" WHERE "id" = $1)`, userID).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("registry: checking publisher owner: %w", err)
	}
	return exists, nil
}

// beginPublication checks the owner while holding the same lock and connection used to commit
// the release. A disconnected transaction loses both the lock and the ability to publish.
func (s *Store) beginPublication(ctx context.Context, userID string) (*sql.Tx, error) {
	tx, err := s.writer.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	err = lifecycle.LockPublishingOwner(ctx, tx, userID, false)
	if err == nil {
		var exists bool
		exists, err = accountExists(ctx, tx, userID)
		if err == nil && exists {
			return tx, nil
		}
		if err == nil {
			err = errPublisherErased
		}
	}
	_ = tx.Rollback()
	return nil, err
}

type registryQueries interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// ---------------------------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------------------------

// UpsertPlugin creates the plugin row a version hangs off, or refreshes its rendered fields.
//
// # What an upsert may change, and what it may not
//
// `display_name` and `description` come from the manifest of whatever version is being published,
// so they move with it -- the catalog row renders the newest name, not the one the id was created
// with. `publisher_name` does **not**: the publisher is the id's own prefix, so a change would mean
// the row no longer describes its id, and `EXCLUDED.publisher_name` is deliberately absent from
// the SET list rather than assigned the same value.
//
// # It also un-hides an unpublished plugin
//
// `unpublished_at` is cleared. §4.3 has a route that hides a plugin and none that reveals it, so
// without this an unpublish would be permanent and a publisher's only recovery would be a new id --
// while every version they published stays downloadable by exact version, which is the opposite of
// what "hidden" is supposed to mean. Publishing a new version is the deliberate act that says the
// plugin is back; nothing else clears it. Asserted in store_test.go, because it is the one part of
// this method that is a decision rather than a mechanic.
func (s *Store) UpsertPlugin(ctx context.Context, in NewPlugin) (Plugin, error) {
	return upsertPlugin(ctx, s.writer, in)
}

func upsertPlugin(ctx context.Context, queries registryQueries, in NewPlugin) (Plugin, error) {
	var (
		plugin        Plugin
		description   sql.NullString
		unpublishedAt sql.NullTime
	)
	err := queries.QueryRowContext(ctx,
		`INSERT INTO plugin (id, publisher_name, display_name, description)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (id) DO UPDATE SET
		   display_name = EXCLUDED.display_name,
		   description = EXCLUDED.description,
		   unpublished_at = NULL
		 RETURNING id, publisher_name, display_name, description, created_at, unpublished_at`,
		in.ID, in.PublisherName, in.DisplayName, nullableText(in.Description),
	).Scan(&plugin.ID, &plugin.PublisherName, &plugin.DisplayName, &description,
		&plugin.CreatedAt, &unpublishedAt)
	if err != nil {
		return Plugin{}, fmt.Errorf("registry: upserting plugin %q: %w", in.ID, err)
	}
	plugin.Description = description.String
	plugin.UnpublishedAt = timePointer(unpublishedAt)
	return plugin, nil
}

// FindPlugin reads one plugin row, or ErrNotFound. Unpublished plugins are returned; deciding
// whether a caller may see one is the route's job, and a route that could not read the row could
// not tell "hidden" from "never existed".
func (s *Store) FindPlugin(ctx context.Context, id string) (Plugin, error) {
	var (
		plugin        Plugin
		description   sql.NullString
		unpublishedAt sql.NullTime
	)
	err := s.writer.QueryRowContext(ctx,
		`SELECT id, publisher_name, display_name, description, created_at, unpublished_at
		   FROM plugin WHERE id = $1`, id,
	).Scan(&plugin.ID, &plugin.PublisherName, &plugin.DisplayName, &description,
		&plugin.CreatedAt, &unpublishedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Plugin{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	if err != nil {
		return Plugin{}, fmt.Errorf("registry: reading plugin %q: %w", id, err)
	}
	plugin.Description = description.String
	plugin.UnpublishedAt = timePointer(unpublishedAt)
	return plugin, nil
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

// InsertVersion writes a version and its first asset, or reports ErrVersionExists.
//
// # Why the two rows are one transaction
//
// A version row with no asset is a version §4.3 would list and answer `GET .../versions/{version}`
// for, with an empty `assets` array -- a release nobody can install. It is not reachable through
// this method, because both inserts commit together or neither does.
//
// # Where ErrVersionExists comes from
//
// From `plugin_asset`, not from `plugin_version`. Republishing `1.2.0` for a *second* platform is
// legitimate and common (`darwin-arm64` after `linux-x64`), so the version row's conflict is
// `DO NOTHING` and the asset's primary key `(plugin_id, version, platform)` is what refuses the
// second archive for a platform that already has one. That is exactly §4.3's `409`.
//
// # The manifest of an existing version wins
//
// When the version row is already there, `DO NOTHING` keeps the manifest, `engines_cadre` and
// `published_by` that were recorded the first time, and the returned Version carries *those*, not
// what was passed in. Versions are immutable, so the second publish's metadata is not stored.
//
// **This layer deliberately does not compare them**, which an independent review pass raised and
// which is a real gap with an owner. The store holds the manifest as opaque JSONB, so the only
// comparison available to it is byte equality -- and that would refuse a perfectly legitimate
// second platform build whose manifest was merely re-serialised with different key order or
// whitespace. Deciding whether two manifests describe one release means parsing them, which happens
// exactly once, in the publish path (Task 5), and that is where the refusal belongs. What must not
// happen is that nobody does it: a second archive whose manifest disagrees with the first is a
// publisher's bug, and if Task 5 does not catch it the registry will serve one release's metadata
// with another's bytes. Nothing is silently *overwritten* here either way, which is the property
// this layer is responsible for.
func (s *Store) InsertVersion(ctx context.Context, in NewVersion) (Version, error) {
	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: %w", in.PluginID, in.Version, err)
	}
	// Rollback after a successful Commit is a no-op that returns sql.ErrTxDone, so this is the
	// whole error path in one line rather than one at each return.
	defer func() { _ = tx.Rollback() }()
	version, err := insertVersion(ctx, tx, in)
	if err != nil {
		return Version{}, err
	}
	if err := tx.Commit(); err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: %w", in.PluginID, in.Version, err)
	}
	return version, nil
}

func insertVersion(ctx context.Context, tx *sql.Tx, in NewVersion) (Version, error) {
	sortKey, err := versionSort(in.Version)
	if err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: %w", in.PluginID, in.Version, err)
	}
	if len(in.Manifest) == 0 {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: a manifest is required",
			in.PluginID, in.Version)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO plugin_version
		   (plugin_id, version, version_sort, manifest, engines_cadre, published_by,
		    icon_object_key, icon_media_type)
		 VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
		 ON CONFLICT (plugin_id, version) DO NOTHING`,
		in.PluginID, in.Version, sortKey, string(in.Manifest), in.EnginesCadre, in.PublishedBy,
		nullableText(in.IconObjectKey), nullableText(in.IconMediaType),
	); err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: %w", in.PluginID, in.Version, err)
	}

	// Read back inside the transaction, so the returned row is the one the asset is attached to
	// whether this call wrote it or an earlier one did.
	version, err := scanVersion(tx.QueryRowContext(ctx,
		versionSelect+` WHERE plugin_id = $1 AND version = $2`, in.PluginID, in.Version))
	if err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s: %w", in.PluginID, in.Version, err)
	}

	var storedKey string
	err = tx.QueryRowContext(ctx,
		`INSERT INTO plugin_asset (plugin_id, version, platform, object_key, sha256, size_bytes)
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT DO NOTHING
		 RETURNING object_key`,
		in.PluginID, in.Version, in.Asset.Platform, in.Asset.ObjectKey, in.Asset.SHA256,
		in.Asset.SizeBytes,
	).Scan(&storedKey)
	if errors.Is(err, sql.ErrNoRows) {
		return Version{}, fmt.Errorf("%w: %s@%s for %s", ErrVersionExists, in.PluginID, in.Version,
			in.Asset.Platform)
	}
	if err != nil {
		return Version{}, fmt.Errorf("registry: publishing %s@%s for %s: %w", in.PluginID,
			in.Version, in.Asset.Platform, err)
	}

	return version, nil
}

// versionSelect is the column list every version read shares, so a column added to Version is
// added in one place and scanVersion is the only thing that has to agree with it.
const versionSelect = `SELECT plugin_id, version, version_sort, manifest, engines_cadre,
	published_by, published_at, yanked_at, icon_object_key, icon_media_type FROM plugin_version`

type rowScanner interface{ Scan(dest ...any) error }

func scanVersion(row rowScanner) (Version, error) {
	var (
		version   Version
		manifest  []byte
		yankedAt  sql.NullTime
		iconKey   sql.NullString
		iconMedia sql.NullString
	)
	if err := row.Scan(&version.PluginID, &version.Version, &version.VersionSort, &manifest,
		&version.EnginesCadre, &version.PublishedBy, &version.PublishedAt, &yankedAt,
		&iconKey, &iconMedia); err != nil {
		return Version{}, err
	}
	version.Manifest = json.RawMessage(manifest)
	version.YankedAt = timePointer(yankedAt)
	version.IconObjectKey = iconKey.String
	version.IconMediaType = iconMedia.String
	return version, nil
}

// LatestVersions answers "what is the newest installable release of each of these plugins", by
// semver.
//
// # Ordered by version_sort, never by published_at and never by the version text
//
// The version text is lexical, so it puts `1.0.10` below `1.0.9`; `published_at` disagrees with
// semver the moment a patch to an older line ships after a new minor, which is what a maintenance
// branch *is*. The baseline migration's comment on `version_sort` is the long form of this, and
// TestStoreLatestVersionsPrefersTenOverNine is what keeps it true through this method.
//
// # The prerelease decision
//
// **A prerelease is latest only when there is no release at all.** The plan left this open, so:
//
//   - A prerelease must not become "latest" while a release exists, because this answer feeds the
//     catalog row and the update check. Publishing `2.0.0-rc.1` would otherwise offer a release
//     candidate to every installed user of `1.9.0` -- with no way for them to opt out, since the
//     Store's answer is the only version the *Get* button knows about.
//   - It must be latest when there is nothing else, because a plugin whose only release is
//     `0.1.0-beta.1` would otherwise have no latest version, and a catalog row with no version is
//     one nothing can install: a plugin would have to ship a stable release before it could be
//     seen at all.
//
// Expressed in the ORDER BY rather than in Go, so `LIMIT`/`DISTINCT ON` still applies: releases
// sort ahead of prereleases (`version_sort LIKE '%~'` is true only for a release -- `~` appears
// nowhere else in the grammar the CHECK pins), and within each group the sort key decides.
//
// # What counts as installable
//
// Not yanked, **and** carrying at least one asset. The second half is not reachable through
// InsertVersion, which writes the version and its first archive in one transaction -- but the
// schema permits an assetless version row, and "latest" is the answer the *Get* button acts on, so
// a version with nothing to download must not be it. Found by an independent review pass.
//
// A plugin with no installable version is simply absent from the map. A caller must treat "absent"
// and "unknown plugin" the same way, which §4.3 already does: both are invisible in the catalog.
//
// # The tie-breaker
//
// Two versions can share a sort key, because semver §10 excludes build metadata from precedence and
// so does the key: `1.0.0` and `1.0.0+build.7` are two rows with one `version_sort`. Without a
// final ordering column `DISTINCT ON` would pick between them arbitrarily -- a different manifest
// from one request to the next, for no reason a caller could see. `version DESC` is not a
// *meaningful* order between them (semver says they have equal precedence, so there is no right
// answer) and is not trying to be; it is a total order over the tied rows, which is what makes the
// answer reproducible. Also found by an independent review pass.
func (s *Store) LatestVersions(ctx context.Context, pluginIDs []string) (map[string]Version, error) {
	latest := make(map[string]Version, len(pluginIDs))
	if len(pluginIDs) == 0 {
		return latest, nil
	}

	// `= ANY($1)` over a `text[]` rather than a generated `IN (...)`, so the statement text is the
	// same however many ids a page carries and Postgres plans it once. pgx's stdlib driver takes a
	// []string for a text[] parameter directly.
	rows, err := s.writer.QueryContext(ctx,
		`SELECT DISTINCT ON (plugin_id) plugin_id, version, version_sort, manifest, engines_cadre,
		        published_by, published_at, yanked_at, icon_object_key, icon_media_type
		   FROM plugin_version
		  WHERE plugin_id = ANY($1) AND yanked_at IS NULL
		    AND EXISTS (SELECT 1 FROM plugin_asset a
		                 WHERE a.plugin_id = plugin_version.plugin_id
		                   AND a.version = plugin_version.version)
		  ORDER BY plugin_id, (version_sort LIKE '%~') DESC, version_sort DESC, version DESC`,
		pluginIDs)
	if err != nil {
		return nil, fmt.Errorf("registry: reading the latest version of %d plugins: %w",
			len(pluginIDs), err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		version, err := scanVersion(rows)
		if err != nil {
			return nil, fmt.Errorf("registry: reading the latest version of %d plugins: %w",
				len(pluginIDs), err)
		}
		latest[version.PluginID] = version
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("registry: reading the latest version of %d plugins: %w",
			len(pluginIDs), err)
	}
	return latest, nil
}

// VersionsOf lists a plugin's versions newest first, optionally including yanked ones.
//
// The flag exists because §4.3 asks the question both ways: `GET /plugins/{id}` lists the
// non-yanked versions, and an owner's own tooling needs to see that a yank happened rather than
// that a version vanished.
//
// This one lists what *exists* rather than what is installable, so an assetless version is included
// where LatestVersions would skip it: a version list that hid a row would make a publisher's
// half-finished publish invisible instead of visible and empty. `version DESC` closes the order for
// the same reason LatestVersions carries it -- build metadata ties the sort key, and an
// unreproducible list order is a diff nobody can read.
func (s *Store) VersionsOf(ctx context.Context, pluginID string, includeYanked bool) ([]Version, error) {
	query := versionSelect + ` WHERE plugin_id = $1`
	if !includeYanked {
		query += ` AND yanked_at IS NULL`
	}
	query += ` ORDER BY version_sort DESC, version DESC`

	rows, err := s.writer.QueryContext(ctx, query, pluginID)
	if err != nil {
		return nil, fmt.Errorf("registry: listing versions of %q: %w", pluginID, err)
	}
	defer func() { _ = rows.Close() }()

	versions := []Version{}
	for rows.Next() {
		version, err := scanVersion(rows)
		if err != nil {
			return nil, fmt.Errorf("registry: listing versions of %q: %w", pluginID, err)
		}
		versions = append(versions, version)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("registry: listing versions of %q: %w", pluginID, err)
	}
	return versions, nil
}

// FindVersion reads one version by exact `(plugin, version)`, yanked or not.
//
// Yanked ones included on purpose: §4.3's download route answers a yanked version by exact version
// so existing installs keep working, and this is the read it answers from.
func (s *Store) FindVersion(ctx context.Context, pluginID, version string) (Version, error) {
	return findVersion(ctx, s.writer, pluginID, version)
}

func findVersion(ctx context.Context, queries registryQueries, pluginID, version string) (Version, error) {
	found, err := scanVersion(queries.QueryRowContext(ctx,
		versionSelect+` WHERE plugin_id = $1 AND version = $2`, pluginID, version))
	if errors.Is(err, sql.ErrNoRows) {
		return Version{}, fmt.Errorf("%w: %s@%s", ErrNotFound, pluginID, version)
	}
	if err != nil {
		return Version{}, fmt.Errorf("registry: reading %s@%s: %w", pluginID, version, err)
	}
	return found, nil
}

// AssetsOf lists the archives of one version, in platform order.
func (s *Store) AssetsOf(ctx context.Context, pluginID, version string) ([]Asset, error) {
	return assetsOf(ctx, s.writer, pluginID, version)
}

func assetsOf(ctx context.Context, queries registryQueries, pluginID, version string) ([]Asset, error) {
	rows, err := queries.QueryContext(ctx,
		`SELECT plugin_id, version, platform, object_key, sha256, size_bytes
		   FROM plugin_asset WHERE plugin_id = $1 AND version = $2 ORDER BY platform`,
		pluginID, version)
	if err != nil {
		return nil, fmt.Errorf("registry: listing assets of %s@%s: %w", pluginID, version, err)
	}
	defer func() { _ = rows.Close() }()

	assets := []Asset{}
	for rows.Next() {
		var asset Asset
		if err := rows.Scan(&asset.PluginID, &asset.Version, &asset.Platform, &asset.ObjectKey,
			&asset.SHA256, &asset.SizeBytes); err != nil {
			return nil, fmt.Errorf("registry: listing assets of %s@%s: %w", pluginID, version, err)
		}
		assets = append(assets, asset)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("registry: listing assets of %s@%s: %w", pluginID, version, err)
	}
	return assets, nil
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

// SearchQuery is what `GET /registry/v1/plugins?q=&cursor=&limit=` carries.
type SearchQuery struct {
	// Text is the raw `?q=`. Empty lists everything visible.
	Text string
	// Cursor is an opaque value from a previous page's NextCursor. Empty starts at the beginning.
	Cursor string
	// Limit is the page size. Zero or negative takes DefaultSearchLimit; anything above
	// MaxSearchLimit is clamped rather than refused, because a client asking for too much wants a
	// page and not an error.
	Limit int
}

// SearchPage is one page of catalog rows.
type SearchPage struct {
	Plugins []Plugin
	// NextCursor is empty on the last page. Set only when a further row was actually seen, so the
	// last page is the last page rather than the one before an empty one.
	NextCursor string
}

const (
	// DefaultSearchLimit is the page size a caller that names none gets.
	DefaultSearchLimit = 20
	// MaxSearchLimit bounds what a caller may ask for in one request.
	MaxSearchLimit = 100
	// maxSearchTerms bounds how many lexemes one `?q=` becomes, so a pathological query cannot
	// build an unbounded tsquery.
	maxSearchTerms = 8
)

// Search returns one page of visible plugins matching `q`, and a cursor for the next.
//
// # What is visible
//
// A plugin is in the catalog when it is not unpublished **and** has at least one version that is
// not yanked **and carries an archive**. The last two halves are the ones that are easy to miss:
// yanking every version of a plugin leaves the plugin row published and its versions all hidden,
// and an assetless version row is a release with nothing behind it -- either way, without this
// EXISTS the catalog offers a row whose *Get* button has nothing to install. The join onto
// plugin_asset was added by an independent review pass, which pointed out that the schema permits
// an assetless version even though InsertVersion's transaction does not.
//
// # Matching
//
// Against the same expression the `plugin_search_idx` gin index is built on -- `to_tsvector` over
// the display name and the description -- so the index is usable rather than decorative. Every
// term becomes a prefix match (`stud:*`), because a catalog search box is a typeahead and a user
// who has typed "stud" means "studio". Terms are `AND`ed: adding a word narrows.
//
// The `?q=` is reduced to alphanumeric runs before it is handed to `to_tsquery`, which is not an
// injection defence -- it is a bind parameter -- but a robustness one: `to_tsquery` raises a
// syntax error on `&`, `!`, `(` and a bare `:`, so a user typing `c++` would otherwise get a 500
// from a search box.
//
// # The cursor
//
// Keyset, on `plugin.id`, and **opaque**: base64 of a versioned prefix plus the id, so no caller
// comes to depend on the cursor being an id and a later change of key can refuse an old cursor by
// its prefix instead of decoding it as one.
//
// Opaque is *not* unforgeable, and an earlier version of this comment implied it was -- corrected
// by an independent review pass. Base64 is an encoding, so anyone can build `p1:<any id>` and start
// a page anywhere. That is deliberately fine: `GET /registry/v1/plugins` is anonymous and lists
// public rows, so a forged cursor reaches nothing a caller could not reach by paging normally, and
// signing it would add a key to configure and rotate in exchange for protecting nothing.
//
// An offset would be the thing this is not -- a row inserted between two pages shifts every
// subsequent offset by one, so a client paginating a live catalog sees one row twice and skips
// none, or skips one and sees none twice, depending which side of the cursor the insert landed.
// A key cannot: a row before the cursor is already past, a row after it has not been reached, and
// neither is affected by how many rows exist. TestStoreSearchPaginatesStablyAcrossAnInsert is
// that property, asserted by inserting mid-pagination.
//
// Ordering by `id` rather than by relevance, deliberately: `ts_rank` is not stable across an
// insert (it reads corpus statistics), so a relevance-ordered keyset cursor would reintroduce
// exactly the defect the cursor exists to prevent. Relevance ordering needs a snapshot, which is a
// different design and not one §4.3 asks for.
func (s *Store) Search(ctx context.Context, q SearchQuery) (SearchPage, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	if limit > MaxSearchLimit {
		limit = MaxSearchLimit
	}

	after, err := decodeCursor(q.Cursor)
	if err != nil {
		return SearchPage{}, err
	}

	// Built rather than one statement with `($1 = '' OR ...)`, because SQL's OR is not specified
	// to short-circuit: the empty-query case would still probe the index with an empty tsquery on
	// every row, and Postgres would emit a "text-search query doesn't contain lexemes" notice for
	// each one.
	var (
		where = []string{
			`unpublished_at IS NULL`,
			`EXISTS (SELECT 1 FROM plugin_version v
			           JOIN plugin_asset a ON a.plugin_id = v.plugin_id AND a.version = v.version
			          WHERE v.plugin_id = plugin.id AND v.yanked_at IS NULL)`,
		}
		args []any
	)
	if terms := tsQuery(q.Text); terms != "" {
		args = append(args, terms)
		where = append(where, fmt.Sprintf(
			`to_tsvector('simple'::regconfig, display_name || ' ' || coalesce(description, ''))`+
				` @@ to_tsquery('simple'::regconfig, $%d)`, len(args)))
	}
	if after != "" {
		args = append(args, after)
		where = append(where, fmt.Sprintf(`id > $%d`, len(args)))
	}
	// One more than the page, so "is there a next page" is answered by a row that exists rather
	// than by a count that would need a second statement.
	args = append(args, limit+1)

	rows, err := s.writer.QueryContext(ctx,
		`SELECT id, publisher_name, display_name, description, created_at, unpublished_at
		   FROM plugin WHERE `+strings.Join(where, " AND ")+
			fmt.Sprintf(` ORDER BY id LIMIT $%d`, len(args)),
		args...)
	if err != nil {
		return SearchPage{}, fmt.Errorf("registry: searching the catalog: %w", err)
	}
	defer func() { _ = rows.Close() }()

	page := SearchPage{Plugins: []Plugin{}}
	for rows.Next() {
		var (
			plugin        Plugin
			description   sql.NullString
			unpublishedAt sql.NullTime
		)
		if err := rows.Scan(&plugin.ID, &plugin.PublisherName, &plugin.DisplayName, &description,
			&plugin.CreatedAt, &unpublishedAt); err != nil {
			return SearchPage{}, fmt.Errorf("registry: searching the catalog: %w", err)
		}
		plugin.Description = description.String
		plugin.UnpublishedAt = timePointer(unpublishedAt)
		page.Plugins = append(page.Plugins, plugin)
	}
	if err := rows.Err(); err != nil {
		return SearchPage{}, fmt.Errorf("registry: searching the catalog: %w", err)
	}

	if len(page.Plugins) > limit {
		page.Plugins = page.Plugins[:limit]
		page.NextCursor = encodeCursor(page.Plugins[len(page.Plugins)-1].ID)
	}
	return page, nil
}

// cursorPrefix versions the cursor's payload, so a later change of key can refuse an old cursor
// by name instead of decoding it as an id.
const cursorPrefix = "p1:"

func encodeCursor(id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(cursorPrefix + id))
}

// decodeCursor turns an opaque cursor back into the id it was made from.
//
// A malformed cursor is an error rather than a silent restart from the beginning: a client that
// truncated its cursor would otherwise re-read page one forever and look like it was working.
//
// The prefix check is a *format* check, not an authentication one -- see Search on why a forged
// cursor over an anonymous list of public rows is not worth a signature.
func decodeCursor(cursor string) (string, error) {
	if cursor == "" {
		return "", nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", fmt.Errorf("registry: %w", ErrBadCursor)
	}
	payload := string(raw)
	if !strings.HasPrefix(payload, cursorPrefix) {
		return "", fmt.Errorf("registry: %w", ErrBadCursor)
	}
	id := strings.TrimPrefix(payload, cursorPrefix)
	if id == "" {
		return "", fmt.Errorf("registry: %w", ErrBadCursor)
	}
	return id, nil
}

// tsQuery reduces a raw `?q=` to an ANDed prefix query, or "" when there is nothing to match on.
//
// The split keeps letters and digits **in any script**, not `[a-z0-9]`: an ASCII-only filter would
// reduce a search for a plugin named in Chinese or with an accent to no terms at all, and a query
// with no terms matches everything -- so the search box would silently stop filtering rather than
// find nothing, which is the worse of the two failures. What is dropped is every tsquery operator
// (`&`, `|`, `!`, `(`, `)`, `:`, `<`, `>`), none of which is a letter or a digit in any script.
func tsQuery(raw string) string {
	terms := strings.FieldsFunc(strings.ToLower(raw), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
	if len(terms) == 0 {
		return ""
	}
	if len(terms) > maxSearchTerms {
		terms = terms[:maxSearchTerms]
	}
	for i, term := range terms {
		terms[i] = term + ":*"
	}
	return strings.Join(terms, " & ")
}

// ---------------------------------------------------------------------------------------------
// Yank and unpublish
// ---------------------------------------------------------------------------------------------

// Yank hides one version from new installs, leaving every asset in place.
//
// `WHERE yanked_at IS NULL` so a second yank is a no-op that reports ErrNotFound rather than
// moving the timestamp: when a version was hidden is a fact about the incident, and a retried
// request must not rewrite it.
//
// **Nothing is deleted.** The archive stays in the object store and its `plugin_asset` row stays
// in the database, because §4.3's download route answers a yanked version by exact version and an
// existing install has to keep working. TestStoreYankLeavesTheAssetsInPlace is that promise.
func (s *Store) Yank(ctx context.Context, pluginID, version string) (time.Time, error) {
	var yankedAt time.Time
	err := s.writer.QueryRowContext(ctx,
		`UPDATE plugin_version SET yanked_at = now()
		  WHERE plugin_id = $1 AND version = $2 AND yanked_at IS NULL
		 RETURNING yanked_at`, pluginID, version).Scan(&yankedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, fmt.Errorf("%w: no unyanked %s@%s", ErrNotFound, pluginID, version)
	}
	if err != nil {
		return time.Time{}, fmt.Errorf("registry: yanking %s@%s: %w", pluginID, version, err)
	}
	return yankedAt, nil
}

// Unpublish hides a plugin and yanks every version it has, leaving every asset in place.
//
// Both halves in one transaction, because a plugin hidden with live versions and a plugin visible
// with every version yanked are each a half-done unpublish that a route would report as success.
//
// Idempotent in the half that matters: the plugin row must not already be unpublished (a second
// call is ErrNotFound, so a retry cannot move the timestamp), while the versions are yanked
// `WHERE yanked_at IS NULL`, so a version yanked individually beforehand keeps its own earlier
// timestamp instead of being restamped with the unpublish.
func (s *Store) Unpublish(ctx context.Context, pluginID string) (time.Time, error) {
	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return time.Time{}, fmt.Errorf("registry: unpublishing %q: %w", pluginID, err)
	}
	defer func() { _ = tx.Rollback() }()

	var unpublishedAt time.Time
	err = tx.QueryRowContext(ctx,
		`UPDATE plugin SET unpublished_at = now()
		  WHERE id = $1 AND unpublished_at IS NULL
		 RETURNING unpublished_at`, pluginID).Scan(&unpublishedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, fmt.Errorf("%w: no published plugin %q", ErrNotFound, pluginID)
	}
	if err != nil {
		return time.Time{}, fmt.Errorf("registry: unpublishing %q: %w", pluginID, err)
	}

	if _, err := tx.ExecContext(ctx,
		`UPDATE plugin_version SET yanked_at = now()
		  WHERE plugin_id = $1 AND yanked_at IS NULL`, pluginID); err != nil {
		return time.Time{}, fmt.Errorf("registry: unpublishing %q: %w", pluginID, err)
	}

	if err := tx.Commit(); err != nil {
		return time.Time{}, fmt.Errorf("registry: unpublishing %q: %w", pluginID, err)
	}
	return unpublishedAt, nil
}

// ---------------------------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------------------------

// IsAdmin reads `public."User"."isAdmin"` -- §4.2's admin flag, and the first Go route in this
// repo to consult that column.
//
// # Qualified, quoted, and on the read-only pool
//
// `internal/relay`'s treatment of an api-schema table, for its reasons: Prisma generates PascalCase
// tables and camelCase columns, and Postgres folds unquoted identifiers to lower case, so
// `FROM public.User` fails and `SELECT isAdmin` reports a column that does not exist. `public` is
// written out rather than left to `search_path`, which for this service names the registry's own
// schema and deliberately does not contain `public` -- so a qualified read is the only kind that
// works here, and it is also the kind that cannot be affected by the schema this service owns.
//
// The pool is `internal/db`'s Reader, whose sessions run `default_transaction_read_only=on`. This
// service has no business writing another service's identity table; holding the handle that
// Postgres refuses writes on is cheaper than remembering not to.
//
// # A user with no row is not an admin
//
// Fail-closed. The caller is authenticated, so the row normally exists; a missing one means the
// account was deleted between the token being minted and this read, and the answer that grants no
// privilege is the right one. It is deliberately not an error: an authorization check that returns
// an error on a deleted user would make a route answer `500` where it means `403`.
func (s *Store) IsAdmin(ctx context.Context, userID string) (bool, error) {
	var isAdmin bool
	err := s.reader.QueryRowContext(ctx,
		`SELECT "isAdmin" FROM public."User" WHERE "id" = $1`, userID).Scan(&isAdmin)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("registry: reading the admin flag of %q: %w", userID, err)
	}
	return isAdmin, nil
}

// ---------------------------------------------------------------------------------------------
// The sort key
// ---------------------------------------------------------------------------------------------

// The grammar of `plugin_version.version_sort`, which this service writes and the column's CHECK
// refuses anything else for. The long argument for each piece is in the baseline migration; what
// is here is what the encoder has to satisfy.
const (
	// componentDigits is the zero-padded width of major, minor and patch. Ten, because semver's
	// components are unbounded integers in principle and 2^32 needs ten digits; wider is refused
	// rather than truncated, since truncating would sort a version below one it is above.
	componentDigits = 10
	// releaseTail marks "no prerelease". `~` is 0x7E, above every character a prerelease tail can
	// start with, so a release sorts above every prerelease of the same triple -- semver's rule and
	// the reverse of what the version text does.
	releaseTail = "~"
	// prereleaseTail introduces a prerelease. `-` is 0x2D, below `~`.
	prereleaseTail = "-"
	// identifierSeparator joins prerelease identifiers. A comma (0x2C) and not a dot (0x2E),
	// because `-` (0x2D) is legal *inside* an identifier and sits between them: with a dot,
	// `1.0.0-a-b` would sort below `1.0.0-a.b` and semver §11.4 says the opposite.
	identifierSeparator = ","
	// numericIdentifier and alphanumericIdentifier prefix each identifier, because semver orders
	// every numeric identifier below every alphanumeric one.
	numericIdentifier      = "0"
	alphanumericIdentifier = "1"
)

// versionSort encodes a semver string as the sortable key `plugin_version.version_sort` holds.
//
// Refuses rather than normalises: a version this cannot encode is one the registry cannot order,
// and storing it with a made-up key would put a release in the wrong place in the catalog rather
// than reporting a bad publish. Build metadata is accepted and **dropped**, because semver §10
// excludes it from precedence -- two builds of one release therefore share a key, which is correct
// and is why the column carries no unique index.
func versionSort(version string) (string, error) {
	if version == "" {
		return "", errors.New("a version is required")
	}

	rest := version
	// Build metadata first: it may contain `-`, so splitting the prerelease off before it would
	// take `1.0.0+build-1` apart in the wrong place.
	if plus := strings.IndexByte(rest, '+'); plus >= 0 {
		build := rest[plus+1:]
		rest = rest[:plus]
		if err := checkDotSeparatedIdentifiers(build); err != nil {
			return "", fmt.Errorf("%q has unusable build metadata: %w", version, err)
		}
	}

	prerelease := ""
	// The core is three runs of digits, so the first `-` in what is left can only be the
	// prerelease separator, however many more the prerelease itself contains.
	if dash := strings.IndexByte(rest, '-'); dash >= 0 {
		prerelease = rest[dash+1:]
		rest = rest[:dash]
		if prerelease == "" {
			return "", fmt.Errorf("%q ends in a `-` with no prerelease after it", version)
		}
	}

	components := strings.Split(rest, ".")
	if len(components) != 3 {
		return "", fmt.Errorf("%q is not major.minor.patch", version)
	}
	var key strings.Builder
	for i, component := range components {
		padded, err := padNumeric(component)
		if err != nil {
			return "", fmt.Errorf("%q: %w", version, err)
		}
		if i > 0 {
			key.WriteByte('.')
		}
		key.WriteString(padded)
	}

	if prerelease == "" {
		key.WriteString(releaseTail)
		return key.String(), nil
	}

	key.WriteString(prereleaseTail)
	for i, identifier := range strings.Split(prerelease, ".") {
		if i > 0 {
			key.WriteString(identifierSeparator)
		}
		encoded, err := encodeIdentifier(identifier)
		if err != nil {
			return "", fmt.Errorf("%q: %w", version, err)
		}
		key.WriteString(encoded)
	}
	return key.String(), nil
}

// encodeIdentifier encodes one prerelease identifier.
//
// Numeric identifiers -- all digits -- are prefixed `0` and zero-padded, so they compare as
// numbers and sort below every alphanumeric identifier, which is prefixed `1` and kept verbatim.
// `0a` is alphanumeric, not numeric: semver's rule is "digits only", and its leading-zero refusal
// applies to numeric identifiers alone.
func encodeIdentifier(identifier string) (string, error) {
	if identifier == "" {
		return "", errors.New("has an empty prerelease identifier")
	}
	if allDigits(identifier) {
		padded, err := padNumeric(identifier)
		if err != nil {
			return "", fmt.Errorf("prerelease identifier %q: %w", identifier, err)
		}
		return numericIdentifier + padded, nil
	}
	for _, r := range identifier {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
			return "", fmt.Errorf("prerelease identifier %q has a character semver does not allow",
				identifier)
		}
	}
	return alphanumericIdentifier + identifier, nil
}

// padNumeric checks a semver numeric value and zero-pads it to componentDigits.
//
// The leading-zero refusal is semver's own (§2, §9): `01` and `1` would otherwise be two spellings
// of one value, and the CHECK's canonical grammar exists to stop exactly that pair sorting a page
// apart.
func padNumeric(value string) (string, error) {
	if value == "" {
		return "", errors.New("has an empty numeric component")
	}
	if !allDigits(value) {
		return "", fmt.Errorf("%q is not a number", value)
	}
	if len(value) > 1 && value[0] == '0' {
		return "", fmt.Errorf("%q has a leading zero, which semver does not allow", value)
	}
	if len(value) > componentDigits {
		return "", fmt.Errorf("%q has more than %d digits, which this registry cannot order",
			value, componentDigits)
	}
	return strings.Repeat("0", componentDigits-len(value)) + value, nil
}

// checkDotSeparatedIdentifiers validates build metadata, which is dropped from the key but must
// still be well formed: accepting `1.0.0+` would mean accepting a version string no other tool
// parses.
func checkDotSeparatedIdentifiers(raw string) error {
	if raw == "" {
		return errors.New("build metadata is empty")
	}
	for _, identifier := range strings.Split(raw, ".") {
		if identifier == "" {
			return errors.New("build metadata has an empty identifier")
		}
		for _, r := range identifier {
			if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
				return fmt.Errorf("build metadata %q has a character semver does not allow", raw)
			}
		}
	}
	return nil
}

func allDigits(value string) bool {
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return value != ""
}

// ---------------------------------------------------------------------------------------------
// Small conversions
// ---------------------------------------------------------------------------------------------

// nullableText maps "" onto NULL, which is the distinction `plugin_description_nonempty` insists
// on: the column refuses the empty string so that "no description" has one spelling.
func nullableText(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func timePointer(value sql.NullTime) *time.Time {
	if !value.Valid {
		return nil
	}
	at := value.Time
	return &at
}
