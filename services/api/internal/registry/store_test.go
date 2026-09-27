package registry

// The store's tests, against a real Postgres.
//
// # These fail rather than skip, where a database is required
//
// Every assertion below is about SQL written in the same change, so a skip would report `ok` for
// queries nobody ever ran -- the failure mode that has already cost this repo a bad merge. They
// still skip on a machine with no database (`go test ./...` must pass there, dbtest's package rule),
// and *fail* in the CI job that sets dbtest.EnvRequireDatabase. requireDatabaseURL is `internal/db/migratefs_test.go`'s guard,
// and like that one it must be called *before* dbtest.FreshDatabase, whose own RequireDSN would
// reach the skip first.
//
// # Row counts, not only returned values
//
// A count is what separates a query that did nothing from one that did the right thing: an
// InsertVersion that silently wrote no asset, a Yank that deleted the archive, an upsert that
// inserted a second row -- each of those can return a perfectly plausible value. So every mutating
// test asserts what is in the table afterwards.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	registrymigrations "github.com/AlayaGear/gear-cadre/services/api/migrations/registry"
)

// requireDatabaseURL fails -- it does not skip -- when there is no Postgres configured. See the
// file header, and internal/db/migratefs_test.go's copy of the same guard.
func requireDatabaseURL(t *testing.T) {
	t.Helper()
	// These assert SQL added in the same change: skipped on a machine without Postgres, like every
	// other DB test, but a failure in the CI job that sets dbtest.EnvRequireDatabase.
	dbtest.RequireDSNWhereRequired(t)
}

// storeSchema is the schema the registry owns in these tests. Any name but `public`; `registry` is
// what the deployment uses.
const storeSchema = "registry"

type storeFixture struct {
	store    *Store
	database *db.DB
	dsn      string
	ctx      context.Context
}

// openStore brings up a throwaway database with the registry's migrations applied.
func openStore(t *testing.T, name string) *storeFixture {
	t.Helper()
	requireDatabaseURL(t)
	dsn := dbtest.FreshDatabase(t, name)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: storeSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })

	if err := database.MigrateFS(ctx, registrymigrations.FS, GooseTableName); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}
	return &storeFixture{store: NewStore(database), database: database, dsn: dsn, ctx: ctx}
}

// openStoreWithIdentity is openStore plus `cadre-api`'s own migrations, which is where
// `public."User"` comes from. Only IsAdmin needs it, and it is a separate helper rather than the
// default because bringing 23 tables up costs a second per test that does not read them.
func openStoreWithIdentity(t *testing.T, name string) *storeFixture {
	t.Helper()
	requireDatabaseURL(t)
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: storeSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.MigrateFS(ctx, registrymigrations.FS, GooseTableName); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}
	return &storeFixture{store: NewStore(database), database: database, dsn: dsn, ctx: ctx}
}

// count runs `SELECT count(*)` over one of the registry's own tables, optionally filtered.
//
// Unqualified, which is the pool's `search_path` doing its job: if a migration ever landed these
// tables in `public` instead, this would count nothing and every test would say so.
func (f *storeFixture) count(t *testing.T, table, where string, args ...any) int {
	t.Helper()
	query := "SELECT count(*) FROM " + table
	if where != "" {
		query += " WHERE " + where
	}
	var rows int
	if err := f.database.Writer.QueryRowContext(f.ctx, query, args...).Scan(&rows); err != nil {
		t.Fatalf("counting %s: %v", table, err)
	}
	return rows
}

// storedSortKey reads what the service actually wrote, rather than what it returned.
func (f *storeFixture) storedSortKey(t *testing.T, pluginID, version string) string {
	t.Helper()
	var key string
	if err := f.database.Writer.QueryRowContext(f.ctx,
		`SELECT version_sort FROM plugin_version WHERE plugin_id = $1 AND version = $2`,
		pluginID, version).Scan(&key); err != nil {
		t.Fatalf("reading version_sort of %s@%s: %v", pluginID, version, err)
	}
	return key
}

// seedPlugin claims the publisher (idempotently) and upserts the plugin.
func (f *storeFixture) seedPlugin(t *testing.T, id, publisher, displayName, description string) Plugin {
	t.Helper()
	if _, err := f.store.ClaimPublisher(f.ctx, publisher, "user_seed"); err != nil &&
		!errors.Is(err, ErrPublisherTaken) {
		t.Fatalf("ClaimPublisher(%q): %v", publisher, err)
	}
	plugin, err := f.store.UpsertPlugin(f.ctx, NewPlugin{
		ID: id, PublisherName: publisher, DisplayName: displayName, Description: description,
	})
	if err != nil {
		t.Fatalf("UpsertPlugin(%q): %v", id, err)
	}
	return plugin
}

// seedVersion publishes one version with one asset.
func (f *storeFixture) seedVersion(t *testing.T, pluginID, version, platform string) Version {
	t.Helper()
	stored, err := f.store.InsertVersion(f.ctx, newVersionFor(pluginID, version, platform))
	if err != nil {
		t.Fatalf("InsertVersion(%s@%s, %s): %v", pluginID, version, platform, err)
	}
	return stored
}

func newVersionFor(pluginID, version, platform string) NewVersion {
	digest := sha256.Sum256([]byte(pluginID + "@" + version + "/" + platform))
	return NewVersion{
		PluginID:     pluginID,
		Version:      version,
		Manifest:     json.RawMessage(fmt.Sprintf(`{"id":%q,"version":%q}`, pluginID, version)),
		EnginesCadre: ">=0.1.0",
		PublishedBy:  "user_seed",
		Asset: NewAsset{
			Platform:  platform,
			ObjectKey: fmt.Sprintf("plugins/%s/%s/%s.tgz", pluginID, version, platform),
			SHA256:    hex.EncodeToString(digest[:]),
			SizeBytes: 1024,
		},
	}
}

func pluginIDs(plugins []Plugin) []string {
	ids := make([]string, 0, len(plugins))
	for _, plugin := range plugins {
		ids = append(ids, plugin.ID)
	}
	return ids
}

// ---------------------------------------------------------------------------------------------
// Publishers
// ---------------------------------------------------------------------------------------------

// A duplicate must be *distinguishable*, not merely refused: §4.3 answers `409` here and `500`
// for anything else, so a route that could only see "an error" would report the wrong one.
func TestStoreClaimPublisherRefusesADuplicateInEitherCase(t *testing.T) {
	f := openStore(t, "registry_store_claim")

	claimed, err := f.store.ClaimPublisher(f.ctx, "cadre", "user_1")
	if err != nil {
		t.Fatalf("ClaimPublisher: %v", err)
	}
	if claimed.Name != "cadre" || claimed.OwnerUserID != "user_1" {
		t.Errorf("claimed %+v, want name cadre owned by user_1", claimed)
	}
	if claimed.CreatedAt.IsZero() {
		t.Error("created_at came back zero; the column has a default and is selected back")
	}

	_, err = f.store.ClaimPublisher(f.ctx, "cadre", "user_2")
	if !errors.Is(err, ErrPublisherTaken) {
		t.Errorf("re-claiming an exact name gave %v, want ErrPublisherTaken", err)
	}

	// The case-insensitive half, which the primary key alone does not give. `Cadre` beside `cadre`
	// would be two accounts owning one namespace.
	_, err = f.store.ClaimPublisher(f.ctx, "Cadre", "user_2")
	if !errors.Is(err, ErrPublisherTaken) {
		t.Errorf("claiming \"Cadre\" beside \"cadre\" gave %v, want ErrPublisherTaken", err)
	}
	// Distinguishable in both directions: a caller branching on ErrPublisherTaken must not also
	// match the store's other sentinel.
	if errors.Is(err, ErrNotFound) {
		t.Error("ErrPublisherTaken also matches ErrNotFound, so a route cannot tell them apart")
	}

	// The count a skipped test could not produce, and the one a swallowed conflict would fail.
	if rows := f.count(t, "publisher", ""); rows != 1 {
		t.Errorf("publisher holds %d rows, want 1", rows)
	}
	// The row that is there is still user_1's: a conflict must not reassign an existing namespace.
	if rows := f.count(t, "publisher", "owner_user_id = $1", "user_1"); rows != 1 {
		t.Errorf("publisher rows owned by user_1: %d, want 1", rows)
	}
}

func TestStorePublishersOfListsTheCallersNames(t *testing.T) {
	f := openStore(t, "registry_store_publishers_of")

	for _, claim := range []struct{ name, owner string }{
		{"cadre", "user_1"}, {"acme", "user_1"}, {"other", "user_2"},
	} {
		if _, err := f.store.ClaimPublisher(f.ctx, claim.name, claim.owner); err != nil {
			t.Fatalf("ClaimPublisher(%q): %v", claim.name, err)
		}
	}

	mine, err := f.store.PublishersOf(f.ctx, "user_1")
	if err != nil {
		t.Fatalf("PublishersOf: %v", err)
	}
	var names []string
	for _, publisher := range mine {
		names = append(names, publisher.Name)
	}
	if strings.Join(names, ",") != "acme,cadre" {
		t.Errorf("PublishersOf(user_1) = %v, want [acme cadre] in name order", names)
	}

	theirs, err := f.store.PublishersOf(f.ctx, "user_2")
	if err != nil {
		t.Fatalf("PublishersOf: %v", err)
	}
	if len(theirs) != 1 || theirs[0].Name != "other" {
		t.Errorf("PublishersOf(user_2) = %v, want just [other]", theirs)
	}

	// A stranger gets an empty list, not nil: the route marshals this and `[]` is the answer, not
	// `null`.
	none, err := f.store.PublishersOf(f.ctx, "user_nobody")
	if err != nil {
		t.Fatalf("PublishersOf: %v", err)
	}
	if none == nil || len(none) != 0 {
		t.Errorf("PublishersOf(a stranger) = %#v, want an empty non-nil slice", none)
	}

	if rows := f.count(t, "publisher", ""); rows != 3 {
		t.Errorf("publisher holds %d rows, want 3", rows)
	}
}

// ---------------------------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------------------------

func TestStoreUpsertPluginCreatesThenRefreshesOneRow(t *testing.T) {
	f := openStore(t, "registry_store_upsert")

	created := f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	if created.Description != "" || created.UnpublishedAt != nil {
		t.Errorf("created %+v, want an empty description and a published plugin", created)
	}
	// "" is stored as NULL rather than as the empty string, which the column's CHECK requires.
	if rows := f.count(t, "plugin", "description IS NULL"); rows != 1 {
		t.Errorf("plugins with a NULL description: %d, want 1", rows)
	}

	updated := f.seedPlugin(t, "cadre.demo", "cadre", "Demo Studio", "Draws things")
	if updated.DisplayName != "Demo Studio" || updated.Description != "Draws things" {
		t.Errorf("updated %+v, want the newer manifest's name and description", updated)
	}
	if !updated.CreatedAt.Equal(created.CreatedAt) {
		t.Errorf("created_at moved from %v to %v; an upsert must not re-create the row",
			created.CreatedAt, updated.CreatedAt)
	}
	if updated.PublisherName != "cadre" {
		t.Errorf("publisher_name is %q after an upsert, want cadre", updated.PublisherName)
	}

	// One row, not two: the count that separates an upsert from an insert that happened to work.
	if rows := f.count(t, "plugin", ""); rows != 1 {
		t.Errorf("plugin holds %d rows, want 1", rows)
	}
}

// Publishing a new version to an unpublished plugin brings it back. §4.3 has a route that hides a
// plugin and none that reveals it, so without this an unpublish would be permanent.
func TestStoreUpsertPluginRepublishesAnUnpublishedPlugin(t *testing.T) {
	f := openStore(t, "registry_store_republish")

	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	if _, err := f.store.Unpublish(f.ctx, "cadre.demo"); err != nil {
		t.Fatalf("Unpublish: %v", err)
	}

	back := f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	if back.UnpublishedAt != nil {
		t.Errorf("unpublished_at is %v after a fresh publish, want NULL", back.UnpublishedAt)
	}
	if rows := f.count(t, "plugin", "unpublished_at IS NULL"); rows != 1 {
		t.Errorf("published plugins: %d, want 1", rows)
	}
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

// The service is the writer of version_sort, so this is the assertion that it wrote the encoding
// the column's CHECK and the ordering both depend on -- read back out of the table rather than
// taken from the returned struct.
func TestStoreInsertVersionWritesTheSortKey(t *testing.T) {
	f := openStore(t, "registry_store_sort_key")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")

	stored := f.seedVersion(t, "cadre.demo", "1.0.10", "any")
	const want = "0000000001.0000000000.0000000010~"
	if stored.VersionSort != want {
		t.Errorf("InsertVersion returned version_sort %q, want %q", stored.VersionSort, want)
	}
	if key := f.storedSortKey(t, "cadre.demo", "1.0.10"); key != want {
		t.Errorf("the stored version_sort is %q, want %q", key, want)
	}
	if stored.PublishedAt.IsZero() {
		t.Error("published_at came back zero")
	}
	if stored.Yanked() {
		t.Error("a freshly published version is yanked")
	}
	if stored.Prerelease() {
		t.Error("1.0.10 reads as a prerelease")
	}

	prerelease := f.seedVersion(t, "cadre.demo", "1.0.10-rc.1", "any")
	// The example the baseline migration spells out, so the two cannot drift apart silently.
	const wantPrerelease = "0000000001.0000000000.0000000010-1rc,00000000001"
	if prerelease.VersionSort != wantPrerelease {
		t.Errorf("version_sort of 1.0.10-rc.1 is %q, want %q", prerelease.VersionSort, wantPrerelease)
	}
	if !prerelease.Prerelease() {
		t.Error("1.0.10-rc.1 does not read as a prerelease")
	}

	if rows := f.count(t, "plugin_version", ""); rows != 2 {
		t.Errorf("plugin_version holds %d rows, want 2", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 2 {
		t.Errorf("plugin_asset holds %d rows, want 2", rows)
	}
}

// §4.3's `409`: a version is immutable, so a second archive for a platform that already has one is
// refused -- while a *different* platform of the same version is exactly how a multi-platform
// package is published.
func TestStoreInsertVersionRefusesASecondArchiveForOnePlatform(t *testing.T) {
	f := openStore(t, "registry_store_immutable")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")

	_, err := f.store.InsertVersion(f.ctx, newVersionFor("cadre.demo", "1.0.0", "any"))
	if !errors.Is(err, ErrVersionExists) {
		t.Errorf("re-publishing (plugin, version, platform) gave %v, want ErrVersionExists", err)
	}
	if errors.Is(err, ErrNotFound) {
		t.Error("ErrVersionExists also matches ErrNotFound, so a route cannot tell them apart")
	}

	// The second platform of one release: legitimate, and the reason the refusal hangs off
	// plugin_asset rather than off plugin_version.
	if _, err := f.store.InsertVersion(f.ctx,
		newVersionFor("cadre.demo", "1.0.0", "linux-x64")); err != nil {
		t.Fatalf("publishing a second platform of 1.0.0: %v", err)
	}

	if rows := f.count(t, "plugin_version", ""); rows != 1 {
		t.Errorf("plugin_version holds %d rows, want 1: two platforms are one version", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 2 {
		t.Errorf("plugin_asset holds %d rows, want 2", rows)
	}
	// The refused publish wrote nothing, including no half of the transaction.
	if rows := f.count(t, "plugin_asset", "platform = $1", "any"); rows != 1 {
		t.Errorf("assets for platform `any`: %d, want 1", rows)
	}
}

// A version the service cannot order must not reach the table at all -- with a made-up key it
// would sit in the wrong place in every catalog answer, silently.
func TestStoreInsertVersionRefusesAVersionItCannotOrder(t *testing.T) {
	f := openStore(t, "registry_store_bad_version")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")

	for _, bad := range []struct{ version, why string }{
		{"1.0", "not major.minor.patch"},
		{"1.0.0.0", "four components"},
		{"v1.0.0", "a leading v"},
		{"1.0.0-", "a dash with no prerelease"},
		{"01.0.0", "a leading zero in a component"},
		{"1.0.0-01", "a leading zero in a numeric identifier"},
		{"1.0.0-a..b", "an empty prerelease identifier"},
		{"1.0.0-a_b", "a character semver does not allow"},
		{"1.0.0+", "empty build metadata"},
		{"12345678901.0.0", "a component wider than the key can hold"},
		{"", "no version at all"},
	} {
		if _, err := f.store.InsertVersion(f.ctx,
			newVersionFor("cadre.demo", bad.version, "any")); err == nil {
			t.Errorf("InsertVersion accepted %q (%s)", bad.version, bad.why)
		}
	}

	if rows := f.count(t, "plugin_version", ""); rows != 0 {
		t.Errorf("plugin_version holds %d rows, want 0", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 0 {
		t.Errorf("plugin_asset holds %d rows, want 0", rows)
	}
}

// The test the whole version_sort column exists for.
//
// 1.0.10 is published **before** 1.0.9, so `published_at` ordering would answer 1.0.9 and lexical
// ordering on the version text would too. Only a semver order gets this right.
func TestStoreLatestVersionsPrefersTenOverNine(t *testing.T) {
	f := openStore(t, "registry_store_latest_ten")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")

	f.seedVersion(t, "cadre.demo", "1.0.10", "any")
	f.seedVersion(t, "cadre.demo", "1.0.9", "any")

	latest, err := f.store.LatestVersions(f.ctx, []string{"cadre.demo"})
	if err != nil {
		t.Fatalf("LatestVersions: %v", err)
	}
	if got := latest["cadre.demo"].Version; got != "1.0.10" {
		t.Errorf("latest is %q, want 1.0.10; %q means the ordering is lexical or by published_at",
			got, got)
	}

	// The failure mode, asserted directly so the comparison is on the record: publishing order and
	// text order both say 1.0.9, and this is the fixture that makes that true.
	var newestByText, newestByTime string
	if err := f.database.Writer.QueryRowContext(f.ctx,
		`SELECT version FROM plugin_version ORDER BY version COLLATE "C" DESC LIMIT 1`).
		Scan(&newestByText); err != nil {
		t.Fatalf("ordering by the version text: %v", err)
	}
	if err := f.database.Writer.QueryRowContext(f.ctx,
		`SELECT version FROM plugin_version ORDER BY published_at DESC, version DESC LIMIT 1`).
		Scan(&newestByTime); err != nil {
		t.Fatalf("ordering by published_at: %v", err)
	}
	if newestByText != "1.0.9" || newestByTime != "1.0.9" {
		t.Errorf("the fixture no longer distinguishes the orderings (text=%q, time=%q); it must "+
			"be one where both wrong answers are 1.0.9", newestByText, newestByTime)
	}

	if rows := f.count(t, "plugin_version", ""); rows != 2 {
		t.Errorf("plugin_version holds %d rows, want 2", rows)
	}
}

// The prerelease decision, and the yank exclusion, in one place.
//
// A prerelease is latest only when there is no release at all: publishing 2.0.0-rc.1 must not
// offer a release candidate to every installed user, and a plugin whose only release is a beta
// must still have something the catalog can show.
func TestStoreLatestVersionsSkipsYankedAndPrefersAReleaseOverAPrerelease(t *testing.T) {
	f := openStore(t, "registry_store_latest_rules")

	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	f.seedVersion(t, "cadre.demo", "1.1.0", "any")
	f.seedVersion(t, "cadre.demo", "2.0.0-rc.1", "any")

	f.seedPlugin(t, "cadre.beta", "cadre", "Beta", "")
	f.seedVersion(t, "cadre.beta", "0.1.0-beta.1", "any")

	f.seedPlugin(t, "cadre.gone", "cadre", "Gone", "")
	f.seedVersion(t, "cadre.gone", "1.0.0", "any")
	if _, err := f.store.Yank(f.ctx, "cadre.gone", "1.0.0"); err != nil {
		t.Fatalf("Yank: %v", err)
	}

	ids := []string{"cadre.demo", "cadre.beta", "cadre.gone", "cadre.missing"}
	latest, err := f.store.LatestVersions(f.ctx, ids)
	if err != nil {
		t.Fatalf("LatestVersions: %v", err)
	}

	if got := latest["cadre.demo"].Version; got != "1.1.0" {
		t.Errorf("latest of cadre.demo is %q, want 1.1.0: 2.0.0-rc.1 is a prerelease and a "+
			"release exists", got)
	}
	if got := latest["cadre.beta"].Version; got != "0.1.0-beta.1" {
		t.Errorf("latest of cadre.beta is %q, want 0.1.0-beta.1: a prerelease is latest when "+
			"there is nothing else", got)
	}
	if _, ok := latest["cadre.gone"]; ok {
		t.Error("a plugin whose only version is yanked has a latest version")
	}
	if _, ok := latest["cadre.missing"]; ok {
		t.Error("an id with no rows produced a latest version")
	}
	if len(latest) != 2 {
		t.Errorf("LatestVersions returned %d entries, want 2", len(latest))
	}

	// The yank hid a version; it did not remove one.
	if rows := f.count(t, "plugin_version", ""); rows != 5 {
		t.Errorf("plugin_version holds %d rows, want 5", rows)
	}
	if rows := f.count(t, "plugin_version", "yanked_at IS NOT NULL"); rows != 1 {
		t.Errorf("yanked versions: %d, want 1", rows)
	}

	// Now yank the release line too, and the prerelease becomes the answer -- the fallback, and
	// the proof that the ORDER BY prefers rather than filters.
	for _, version := range []string{"1.0.0", "1.1.0"} {
		if _, err := f.store.Yank(f.ctx, "cadre.demo", version); err != nil {
			t.Fatalf("Yank(%s): %v", version, err)
		}
	}
	latest, err = f.store.LatestVersions(f.ctx, []string{"cadre.demo"})
	if err != nil {
		t.Fatalf("LatestVersions: %v", err)
	}
	if got := latest["cadre.demo"].Version; got != "2.0.0-rc.1" {
		t.Errorf("with both releases yanked the latest is %q, want 2.0.0-rc.1", got)
	}
}

// A version with no archive is not installable, so it is not what the catalog calls "latest" and
// the plugin holding only such versions is not in the catalog at all.
//
// Unreachable through InsertVersion, whose transaction writes the version and its first archive
// together -- so the row is made here the only way it can arise, by hand. Found by an independent
// review pass, which pointed out that the schema permits what the writer does not.
func TestStoreAnAssetlessVersionIsNotInstallable(t *testing.T) {
	f := openStore(t, "registry_store_assetless")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo Studio", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	f.seedPlugin(t, "cadre.empty", "cadre", "Empty Studio", "")

	for _, pluginID := range []string{"cadre.demo", "cadre.empty"} {
		if _, err := f.database.Writer.ExecContext(f.ctx,
			`INSERT INTO plugin_version (plugin_id, version, version_sort, manifest, engines_cadre,
			   published_by)
			 VALUES ($1, '2.0.0', '0000000002.0000000000.0000000000~', '{}'::jsonb, '*', 'user_1')`,
			pluginID); err != nil {
			t.Fatalf("seeding an assetless version of %s: %v", pluginID, err)
		}
	}

	latest, err := f.store.LatestVersions(f.ctx, []string{"cadre.demo", "cadre.empty"})
	if err != nil {
		t.Fatalf("LatestVersions: %v", err)
	}
	if got := latest["cadre.demo"].Version; got != "1.0.0" {
		t.Errorf("latest of cadre.demo is %q, want 1.0.0: 2.0.0 has no archive behind it", got)
	}
	if _, ok := latest["cadre.empty"]; ok {
		t.Error("a plugin whose only version has no archive has a latest version")
	}

	page, err := f.store.Search(f.ctx, SearchQuery{Text: "studio"})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if got := pluginIDs(page.Plugins); len(got) != 1 || got[0] != "cadre.demo" {
		t.Errorf("Search = %v, want just [cadre.demo]", got)
	}

	// The version list is the other question and answers it the other way: it says what exists, so
	// a publisher can see the row rather than wonder where it went.
	versions, err := f.store.VersionsOf(f.ctx, "cadre.empty", false)
	if err != nil {
		t.Fatalf("VersionsOf: %v", err)
	}
	if len(versions) != 1 || versions[0].Version != "2.0.0" {
		t.Errorf("VersionsOf(cadre.empty) = %v, want the assetless 2.0.0", versions)
	}

	if rows := f.count(t, "plugin_version", ""); rows != 3 {
		t.Errorf("plugin_version holds %d rows, want 3", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 1 {
		t.Errorf("plugin_asset holds %d rows, want 1", rows)
	}
}

// Build metadata is excluded from semver precedence and therefore from the sort key, so two rows
// can tie. The answer must still be the same one every time.
func TestStoreLatestVersionsBreaksASortKeyTieDeterministically(t *testing.T) {
	f := openStore(t, "registry_store_build_metadata")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0+build.1", "any")
	f.seedVersion(t, "cadre.demo", "1.0.0+build.2", "any")

	// Two rows, one key: the tie this is about.
	var keys int
	if err := f.database.Writer.QueryRowContext(f.ctx,
		`SELECT count(DISTINCT version_sort) FROM plugin_version`).Scan(&keys); err != nil {
		t.Fatalf("counting distinct sort keys: %v", err)
	}
	if keys != 1 || f.count(t, "plugin_version", "") != 2 {
		t.Fatalf("the fixture is not a tie: %d rows over %d distinct sort keys",
			f.count(t, "plugin_version", ""), keys)
	}

	first, err := f.store.LatestVersions(f.ctx, []string{"cadre.demo"})
	if err != nil {
		t.Fatalf("LatestVersions: %v", err)
	}
	// Asserted against the tie-breaker the ORDER BY names, so the answer is reproducible rather
	// than merely repeated: `version DESC` picks build.2.
	if got := first["cadre.demo"].Version; got != "1.0.0+build.2" {
		t.Errorf("latest is %q, want 1.0.0+build.2 -- the tie-breaker is `version DESC`", got)
	}
	for i := 0; i < 3; i++ {
		again, err := f.store.LatestVersions(f.ctx, []string{"cadre.demo"})
		if err != nil {
			t.Fatalf("LatestVersions: %v", err)
		}
		if again["cadre.demo"].Version != first["cadre.demo"].Version {
			t.Fatalf("LatestVersions answered %q then %q for one tie",
				first["cadre.demo"].Version, again["cadre.demo"].Version)
		}
	}

	versions, err := f.store.VersionsOf(f.ctx, "cadre.demo", false)
	if err != nil {
		t.Fatalf("VersionsOf: %v", err)
	}
	if len(versions) != 2 || versions[0].Version != "1.0.0+build.2" {
		t.Errorf("VersionsOf = %v, want both rows with build.2 first", versions)
	}
}

func TestStoreVersionsOfHidesYankedUnlessAsked(t *testing.T) {
	f := openStore(t, "registry_store_versions_of")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	f.seedVersion(t, "cadre.demo", "1.0.10", "any")
	f.seedVersion(t, "cadre.demo", "1.0.9", "any")
	if _, err := f.store.Yank(f.ctx, "cadre.demo", "1.0.9"); err != nil {
		t.Fatalf("Yank: %v", err)
	}

	visible, err := f.store.VersionsOf(f.ctx, "cadre.demo", false)
	if err != nil {
		t.Fatalf("VersionsOf: %v", err)
	}
	var versions []string
	for _, version := range visible {
		versions = append(versions, version.Version)
	}
	// Newest first, by semver: 1.0.10 above 1.0.0, with 1.0.9 yanked out.
	if strings.Join(versions, ",") != "1.0.10,1.0.0" {
		t.Errorf("VersionsOf = %v, want [1.0.10 1.0.0] newest first", versions)
	}

	all, err := f.store.VersionsOf(f.ctx, "cadre.demo", true)
	if err != nil {
		t.Fatalf("VersionsOf(includeYanked): %v", err)
	}
	if len(all) != 3 {
		t.Errorf("VersionsOf(includeYanked) returned %d versions, want 3", len(all))
	}
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

func TestStoreSearchMatchesNameAndDescription(t *testing.T) {
	f := openStore(t, "registry_store_search_match")

	f.seedPlugin(t, "cadre.asset-studio", "cadre", "Asset Studio", "Draw and edit 2d art")
	f.seedVersion(t, "cadre.asset-studio", "1.0.0", "any")
	f.seedPlugin(t, "cadre.zero-theme", "cadre", "Zero Theme", "A dark theme for the app")
	f.seedVersion(t, "cadre.zero-theme", "1.0.0", "any")
	// A name outside ASCII. An `[a-z0-9]` filter would reduce this query to no terms, and a query
	// with no terms matches *everything* -- so the search box would quietly stop filtering.
	f.seedPlugin(t, "cadre.kanji", "cadre", "資産ビューア", "日本語の説明")
	f.seedVersion(t, "cadre.kanji", "1.0.0", "any")

	for _, probe := range []struct {
		q    string
		want string
		why  string
	}{
		{"studio", "cadre.asset-studio", "a whole word of the display name"},
		{"stud", "cadre.asset-studio", "a prefix: a catalog search box is a typeahead"},
		{"dark", "cadre.zero-theme", "a word of the description, not of the name"},
		{"asset studio", "cadre.asset-studio", "two terms, ANDed"},
		{"資産ビューア", "cadre.kanji", "a name outside ASCII still narrows the list"},
	} {
		page, err := f.store.Search(f.ctx, SearchQuery{Text: probe.q})
		if err != nil {
			t.Fatalf("Search(%q): %v", probe.q, err)
		}
		if got := pluginIDs(page.Plugins); len(got) != 1 || got[0] != probe.want {
			t.Errorf("Search(%q) = %v, want [%s] (%s)", probe.q, got, probe.want, probe.why)
		}
	}

	all, err := f.store.Search(f.ctx, SearchQuery{})
	if err != nil {
		t.Fatalf("Search(empty): %v", err)
	}
	if len(all.Plugins) != 3 {
		t.Errorf("Search with no query returned %d plugins, want 3", len(all.Plugins))
	}
	if all.NextCursor != "" {
		t.Errorf("a page holding every row carries a next cursor (%q)", all.NextCursor)
	}

	// Punctuation a user types into a search box must not reach to_tsquery as syntax: `&`, `!`,
	// `(` and a bare `:` are all operators there, and a raw one is a 500 from a search box.
	for _, hostile := range []string{"c++", "a & b", "!", "(", "studio:", "  "} {
		if _, err := f.store.Search(f.ctx, SearchQuery{Text: hostile}); err != nil {
			t.Errorf("Search(%q) failed: %v", hostile, err)
		}
	}
}

func TestStoreSearchExcludesUnpublishedAndYankedOnlyPlugins(t *testing.T) {
	f := openStore(t, "registry_store_search_visibility")

	f.seedPlugin(t, "cadre.visible", "cadre", "Visible Studio", "")
	f.seedVersion(t, "cadre.visible", "1.0.0", "any")

	f.seedPlugin(t, "cadre.hidden", "cadre", "Hidden Studio", "")
	f.seedVersion(t, "cadre.hidden", "1.0.0", "any")
	if _, err := f.store.Unpublish(f.ctx, "cadre.hidden"); err != nil {
		t.Fatalf("Unpublish: %v", err)
	}

	// Published, but every version yanked: the row that an EXISTS-less query would offer with
	// nothing behind the *Get* button.
	f.seedPlugin(t, "cadre.yanked", "cadre", "Yanked Studio", "")
	f.seedVersion(t, "cadre.yanked", "1.0.0", "any")
	if _, err := f.store.Yank(f.ctx, "cadre.yanked", "1.0.0"); err != nil {
		t.Fatalf("Yank: %v", err)
	}

	// A plugin with no version at all, which is not reachable through InsertVersion but is through
	// UpsertPlugin, and would be a catalog row with no latest version.
	f.seedPlugin(t, "cadre.empty", "cadre", "Empty Studio", "")

	page, err := f.store.Search(f.ctx, SearchQuery{Text: "studio"})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if got := pluginIDs(page.Plugins); len(got) != 1 || got[0] != "cadre.visible" {
		t.Errorf("Search = %v, want just [cadre.visible]", got)
	}

	// Hidden, not deleted: all four rows and all three archives are still there.
	if rows := f.count(t, "plugin", ""); rows != 4 {
		t.Errorf("plugin holds %d rows, want 4", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 3 {
		t.Errorf("plugin_asset holds %d rows, want 3", rows)
	}
}

// The cursor is a key, not an offset, and this is the difference.
//
// Two rows are inserted mid-pagination: one *before* the cursor and one after. An offset would
// report `cadre.b` twice (every subsequent offset shifts by the row inserted behind it); a keyset
// cursor cannot, because "after cadre.b" does not depend on how many rows precede it.
func TestStoreSearchPaginatesStablyAcrossAnInsert(t *testing.T) {
	f := openStore(t, "registry_store_search_pagination")

	original := []string{"cadre.a", "cadre.b", "cadre.c", "cadre.d", "cadre.e"}
	for _, id := range original {
		f.seedPlugin(t, id, "cadre", "Plugin "+id, "")
		f.seedVersion(t, id, "1.0.0", "any")
	}

	first, err := f.store.Search(f.ctx, SearchQuery{Limit: 2})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if got := pluginIDs(first.Plugins); strings.Join(got, ",") != "cadre.a,cadre.b" {
		t.Fatalf("page 1 = %v, want [cadre.a cadre.b]", got)
	}
	if first.NextCursor == "" {
		t.Fatal("page 1 carries no cursor with three rows left")
	}
	// Opaque: not the id, and not something a client could have constructed.
	if first.NextCursor == "cadre.b" || strings.Contains(first.NextCursor, "cadre") {
		t.Errorf("the cursor %q is the raw key; §4.3's cursor is opaque", first.NextCursor)
	}

	// The insert that breaks an offset. `cadre.aa` sorts *behind* the cursor, so an offset-based
	// page 2 would start one row too early and repeat `cadre.b`.
	for _, id := range []string{"cadre.aa", "cadre.bb"} {
		f.seedPlugin(t, id, "cadre", "Plugin "+id, "")
		f.seedVersion(t, id, "1.0.0", "any")
	}

	seen := map[string]int{}
	for _, plugin := range first.Plugins {
		seen[plugin.ID]++
	}
	cursor := first.NextCursor
	for page := 2; cursor != "" && page < 10; page++ {
		next, err := f.store.Search(f.ctx, SearchQuery{Limit: 2, Cursor: cursor})
		if err != nil {
			t.Fatalf("Search(page %d): %v", page, err)
		}
		if len(next.Plugins) == 0 {
			t.Fatalf("page %d is empty but a cursor was issued for it", page)
		}
		for _, plugin := range next.Plugins {
			seen[plugin.ID]++
		}
		cursor = next.NextCursor
	}

	for id, times := range seen {
		if times != 1 {
			t.Errorf("%s was seen %d times across the pages, want exactly 1", id, times)
		}
	}
	for _, id := range original {
		if seen[id] == 0 {
			t.Errorf("%s was skipped: it existed before pagination started", id)
		}
	}
	if rows := f.count(t, "plugin", ""); rows != 7 {
		t.Errorf("plugin holds %d rows, want 7", rows)
	}
}

func TestStoreSearchRefusesACursorItDidNotIssue(t *testing.T) {
	f := openStore(t, "registry_store_search_cursor")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")

	for _, bad := range []string{"cadre.demo", "!!!not base64!!!", "AAAA"} {
		_, err := f.store.Search(f.ctx, SearchQuery{Cursor: bad})
		if err == nil {
			t.Errorf("Search accepted the cursor %q; a client that truncated its cursor would "+
				"silently re-read page one forever", bad)
			continue
		}
		// The sentinel, not just an error: §4.3's search route answers `400` to a bad cursor and
		// `500` to a database failure, and with nothing to branch on a truncated cursor would be
		// reported as this service being broken.
		if !errors.Is(err, ErrBadCursor) {
			t.Errorf("Search(%q) refused with %v, which is not ErrBadCursor -- the route cannot "+
				"tell it from a database failure", bad, err)
		}
	}
}

// The clamp needs more rows than the ceiling, or it cannot fail.
//
// A first version of this test seeded three plugins and asserted three came back, which a Search
// that ignored MaxSearchLimit entirely would also have passed -- an assertion about a bound, taken
// where the bound is not reached. Found by an independent review pass. So: more rows than the
// ceiling, and the exact page size asserted for both the too-large and the unset case.
func TestStoreSearchClampsTheLimit(t *testing.T) {
	f := openStore(t, "registry_store_search_limit")
	const seeded = MaxSearchLimit + 5
	f.seedManyPlugins(t, seeded)

	for _, probe := range []struct {
		limit int
		want  int
		why   string
	}{
		{MaxSearchLimit * 10, MaxSearchLimit, "a limit above the ceiling is clamped, not refused"},
		{0, DefaultSearchLimit, "an unset limit takes the default"},
		{-5, DefaultSearchLimit, "a negative limit takes the default, not an empty page"},
		{7, 7, "a limit inside the bounds is honoured exactly"},
	} {
		page, err := f.store.Search(f.ctx, SearchQuery{Limit: probe.limit})
		if err != nil {
			t.Fatalf("Search(limit %d): %v", probe.limit, err)
		}
		if len(page.Plugins) != probe.want {
			t.Errorf("Search(limit %d) returned %d plugins, want %d (%s)",
				probe.limit, len(page.Plugins), probe.want, probe.why)
		}
		if page.NextCursor == "" {
			t.Errorf("Search(limit %d) issued no cursor with %d rows behind it",
				probe.limit, seeded-probe.want)
		}
	}

	if rows := f.count(t, "plugin", ""); rows != seeded {
		t.Errorf("plugin holds %d rows, want %d", rows, seeded)
	}
}

// seedManyPlugins inserts n complete, installable plugins in three statements.
//
// Raw SQL rather than n round trips through the store: this is a fixture for a page-size bound, and
// 105 plugins published one at a time is 315 statements for an assertion about arithmetic. The ids
// are zero-padded so their text order is their numeric order, which is what the cursor walks.
func (f *storeFixture) seedManyPlugins(t *testing.T, n int) {
	t.Helper()
	if _, err := f.store.ClaimPublisher(f.ctx, "cadre", "user_seed"); err != nil &&
		!errors.Is(err, ErrPublisherTaken) {
		t.Fatalf("ClaimPublisher: %v", err)
	}
	for _, statement := range []string{
		`INSERT INTO plugin (id, publisher_name, display_name)
		 SELECT 'cadre.p' || to_char(i, 'FM000'), 'cadre', 'Plugin ' || i
		   FROM generate_series(1, $1) AS i`,
		`INSERT INTO plugin_version (plugin_id, version, version_sort, manifest, engines_cadre,
		   published_by)
		 SELECT 'cadre.p' || to_char(i, 'FM000'), '1.0.0',
		        '0000000001.0000000000.0000000000~', '{}'::jsonb, '*', 'user_seed'
		   FROM generate_series(1, $1) AS i`,
		// md5 twice is 64 lower-case hex characters, which is what the sha256 CHECK requires.
		`INSERT INTO plugin_asset (plugin_id, version, platform, object_key, sha256, size_bytes)
		 SELECT 'cadre.p' || to_char(i, 'FM000'), '1.0.0', 'any',
		        'plugins/p' || i || '/1.0.0/any.tgz',
		        md5(i::text) || md5(i::text || 'x'), 1024
		   FROM generate_series(1, $1) AS i`,
	} {
		if _, err := f.database.Writer.ExecContext(f.ctx, statement, n); err != nil {
			t.Fatalf("seeding %d plugins: %v", n, err)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Yank and unpublish
// ---------------------------------------------------------------------------------------------

// The promise an existing install depends on: a yank hides a version and **deletes nothing**.
func TestStoreYankLeavesTheAssetsInPlace(t *testing.T) {
	f := openStore(t, "registry_store_yank")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	f.seedVersion(t, "cadre.demo", "1.0.0", "linux-x64")

	before := f.count(t, "plugin_asset", "")
	if before != 2 {
		t.Fatalf("plugin_asset holds %d rows before the yank, want 2", before)
	}

	yankedAt, err := f.store.Yank(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("Yank: %v", err)
	}
	if yankedAt.IsZero() {
		t.Error("Yank returned a zero timestamp")
	}

	if rows := f.count(t, "plugin_asset", ""); rows != before {
		t.Errorf("plugin_asset holds %d rows after the yank, want %d: a yanked version stays "+
			"downloadable by exact version, so its archives must survive", rows, before)
	}
	if rows := f.count(t, "plugin_version", "yanked_at IS NOT NULL"); rows != 1 {
		t.Errorf("yanked versions: %d, want 1", rows)
	}

	// Still readable by exact version, which is what §4.3's download route answers from.
	found, err := f.store.FindVersion(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("FindVersion after a yank: %v", err)
	}
	if !found.Yanked() {
		t.Error("the version does not report itself yanked")
	}
	assets, err := f.store.AssetsOf(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("AssetsOf: %v", err)
	}
	if len(assets) != 2 {
		t.Errorf("AssetsOf returned %d assets after the yank, want 2", len(assets))
	}

	// A second yank is refused rather than restamping: when a version was pulled is a fact about
	// the incident, and a retried request must not rewrite it.
	if _, err := f.store.Yank(f.ctx, "cadre.demo", "1.0.0"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a second yank gave %v, want ErrNotFound", err)
	}
	again, err := f.store.FindVersion(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("FindVersion: %v", err)
	}
	if !again.YankedAt.Equal(*found.YankedAt) {
		t.Errorf("yanked_at moved from %v to %v on a second yank", *found.YankedAt, *again.YankedAt)
	}

	if _, err := f.store.Yank(f.ctx, "cadre.demo", "9.9.9"); !errors.Is(err, ErrNotFound) {
		t.Errorf("yanking a version that does not exist gave %v, want ErrNotFound", err)
	}
}

func TestStoreUnpublishYanksEveryVersionAndKeepsTheAssets(t *testing.T) {
	f := openStore(t, "registry_store_unpublish")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")
	f.seedVersion(t, "cadre.demo", "1.0.0", "any")
	f.seedVersion(t, "cadre.demo", "1.1.0", "any")
	f.seedVersion(t, "cadre.demo", "1.2.0", "any")

	// One version yanked beforehand, so the unpublish has an earlier timestamp it must not move.
	earlier, err := f.store.Yank(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("Yank: %v", err)
	}

	unpublishedAt, err := f.store.Unpublish(f.ctx, "cadre.demo")
	if err != nil {
		t.Fatalf("Unpublish: %v", err)
	}
	if unpublishedAt.IsZero() {
		t.Error("Unpublish returned a zero timestamp")
	}

	if rows := f.count(t, "plugin", "unpublished_at IS NOT NULL"); rows != 1 {
		t.Errorf("unpublished plugins: %d, want 1", rows)
	}
	if rows := f.count(t, "plugin_version", "yanked_at IS NOT NULL"); rows != 3 {
		t.Errorf("yanked versions: %d, want 3: unpublish yanks every one", rows)
	}
	// Nothing was deleted: three versions, three archives.
	if rows := f.count(t, "plugin_version", ""); rows != 3 {
		t.Errorf("plugin_version holds %d rows, want 3", rows)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 3 {
		t.Errorf("plugin_asset holds %d rows, want 3: an existing install must keep working", rows)
	}

	// The pre-existing yank keeps its own timestamp.
	first, err := f.store.FindVersion(f.ctx, "cadre.demo", "1.0.0")
	if err != nil {
		t.Fatalf("FindVersion: %v", err)
	}
	if !first.YankedAt.Equal(earlier) {
		t.Errorf("the version yanked before the unpublish was restamped from %v to %v",
			earlier, *first.YankedAt)
	}

	if _, err := f.store.Unpublish(f.ctx, "cadre.demo"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a second unpublish gave %v, want ErrNotFound", err)
	}
	if _, err := f.store.Unpublish(f.ctx, "cadre.nothing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("unpublishing a plugin that does not exist gave %v, want ErrNotFound", err)
	}
}

// ---------------------------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------------------------

// §4.2's admin flag, read from another service's schema: qualified, quoted, and on the read-only
// pool -- `internal/relay`'s treatment of an api-schema table.
func TestStoreIsAdminReadsThePublicUserColumn(t *testing.T) {
	f := openStoreWithIdentity(t, "registry_store_is_admin")

	seedUser(t, f.dsn, "user_admin", true)
	seedUser(t, f.dsn, "user_plain", false)

	for _, probe := range []struct {
		userID string
		want   bool
		why    string
	}{
		{"user_admin", true, `"isAdmin" is true`},
		{"user_plain", false, `"isAdmin" is false`},
		{"user_nobody", false, "a deleted account grants nothing, and is not an error"},
	} {
		got, err := f.store.IsAdmin(f.ctx, probe.userID)
		if err != nil {
			t.Fatalf("IsAdmin(%q): %v", probe.userID, err)
		}
		if got != probe.want {
			t.Errorf("IsAdmin(%q) = %v, want %v (%s)", probe.userID, got, probe.want, probe.why)
		}
	}

	// The count a skipped test could not produce -- and the one that says the read is against
	// `public."User"` rather than against nothing.
	var users int
	if err := f.database.Writer.QueryRowContext(f.ctx,
		`SELECT count(*) FROM public."User"`).Scan(&users); err != nil {
		t.Fatalf(`counting public."User": %v`, err)
	}
	if users != 2 {
		t.Errorf(`public."User" holds %d rows, want 2`, users)
	}
}

// seedUser inserts one user with a chosen admin flag.
//
// Its own connection rather than the store's pools, for `internal/dbtest`'s reason: the reader is
// read-only by construction and the writer's `search_path` names the registry's schema, and
// neither should be relaxed to let a fixture write. dbtest.SeedUser exists but hard-codes
// `"isAdmin" = false`, which is the one column this test is about.
func seedUser(t *testing.T, dsn, id string, admin bool) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "displayName", "isAdmin") VALUES ($1, $2, $3)`,
		id, id, admin); err != nil {
		t.Fatalf("cannot seed user %q: %v", id, err)
	}
}

// ---------------------------------------------------------------------------------------------
// The sort key, on its own
// ---------------------------------------------------------------------------------------------

// The encoder, checked against the grammar the baseline migration's CHECK pins -- including the
// worked example that migration spells out, so the two cannot drift apart in silence.
func TestVersionSortEncodesTheCanonicalKey(t *testing.T) {
	const head = "0000000001.0000000000.0000000000"
	for _, c := range []struct{ version, want string }{
		{"1.0.0", head + "~"},
		{"1.0.0-rc.1", head + "-1rc,00000000001"},
		{"1.0.0-1", head + "-00000000001"},
		{"1.0.0-0a", head + "-10a"},
		{"1.0.0-a-b", head + "-1a-b"},
		{"1.0.0-a.b", head + "-1a,1b"},
		{"1.0.0+build.7", head + "~"},
		{"1.0.0-rc.1+build.7", head + "-1rc,00000000001"},
		{"0.0.0", "0000000000.0000000000.0000000000~"},
		{"1.0.10", "0000000001.0000000000.0000000010~"},
		{"9999999999.0.0", "9999999999.0000000000.0000000000~"},
	} {
		got, err := versionSort(c.version)
		if err != nil {
			t.Errorf("versionSort(%q): %v", c.version, err)
			continue
		}
		if got != c.want {
			t.Errorf("versionSort(%q) = %q, want %q", c.version, got, c.want)
		}
	}
}

// The properties the ordering rests on, asserted on the keys themselves so a failure names the
// rule rather than a query result.
func TestVersionSortOrdersLikeSemver(t *testing.T) {
	// Ascending, by semver §11. Each neighbour pair must be strictly increasing as bytes, which is
	// what `COLLATE "C"` makes the column compare by.
	ascending := []string{
		"1.0.0-1", "1.0.0-2", "1.0.0-11", "1.0.0-a", "1.0.0-a.b", "1.0.0-a-b", "1.0.0-b",
		"1.0.0-rc.1", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.9", "1.0.10", "1.1.0", "2.0.0",
	}
	keys := make([]string, len(ascending))
	for i, version := range ascending {
		key, err := versionSort(version)
		if err != nil {
			t.Fatalf("versionSort(%q): %v", version, err)
		}
		keys[i] = key
	}
	for i := 1; i < len(keys); i++ {
		if !(keys[i-1] < keys[i]) {
			t.Errorf("%s (%s) does not sort below %s (%s)",
				ascending[i-1], keys[i-1], ascending[i], keys[i])
		}
	}
}

// Every key the encoder produces must satisfy the column's CHECK, and the CHECK is the only thing
// standing between a service that forgot to normalise and a catalog naming the wrong release. The
// two are written in different languages, so they are compared against each other rather than each
// against a comment.
func TestVersionSortAgreesWithTheColumnCheck(t *testing.T) {
	f := openStore(t, "registry_store_sort_check")
	f.seedPlugin(t, "cadre.demo", "cadre", "Demo", "")

	versions := []string{
		"0.0.0", "1.0.0", "1.0.10", "1.0.0-rc.1", "1.0.0-1", "1.0.0-0a", "1.0.0-a-b", "1.0.0-a.b",
		"1.0.0--", "1.0.0+build.7", "9999999999.9999999999.9999999999", "1.2.3-alpha.beta.11",
	}
	for _, version := range versions {
		key, err := versionSort(version)
		if err != nil {
			t.Fatalf("versionSort(%q): %v", version, err)
		}
		if _, err := f.database.Writer.ExecContext(f.ctx,
			`INSERT INTO plugin_version (plugin_id, version, version_sort, manifest, engines_cadre,
			   published_by)
			 VALUES ('cadre.demo', $1, $2, '{}'::jsonb, '*', 'user_1')`, version, key); err != nil {
			t.Errorf("the column refused versionSort(%q) = %q: %v", version, key, err)
		}
	}
	if rows := f.count(t, "plugin_version", ""); rows != len(versions) {
		t.Errorf("plugin_version holds %d rows, want %d", rows, len(versions))
	}
}
