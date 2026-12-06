package registry

// §4.3's ten routes, over a real Postgres, the real store and publish path, and the in-memory
// object store publish_test.go already carries.
//
// # What this file is responsible for that no lower test could be
//
// The store proves its SQL and the publish path proves its refusals; neither can prove that a
// *caller* is held to them. So the cases below are about the seam: which status a refusal becomes,
// which caller is admitted, what a response says, and -- the one that is a security property rather
// than a behaviour -- that two different refusals are the **same bytes**.
//
// # These fail rather than skip
//
// openRoutes is store_test.go's openStoreWithIdentity, so requireDatabaseURL applies for the reason
// that file gives: every assertion here runs against SQL and a schema added in this same change, and
// a skip would report `ok` for routes nobody ever called.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// ---------------------------------------------------------------------------------------------
// The verifier seam
// ---------------------------------------------------------------------------------------------

// tokenTextVerifier reads a principal out of the token text, the way internal/relay's route tests
// do (archive_routes_test.go:255-266). Minting real Ed25519 tokens here would test internal/auth a
// second time and would say nothing about these routes: what they need from a token is a user id
// and a kind, and both are what the middleware hands them.
//
//	"user:<id>"    a user principal
//	"machine:<id>" a machine principal, which every route here must refuse
//	anything else  auth.ErrRejected
type tokenTextVerifier struct{}

func (tokenTextVerifier) Verify(_ context.Context, token string) (auth.Principal, error) {
	if id, ok := strings.CutPrefix(token, "user:"); ok && id != "" {
		return auth.Principal{Kind: tokens.KindUser, ID: id}, nil
	}
	if id, ok := strings.CutPrefix(token, "machine:"); ok && id != "" {
		return auth.Principal{Kind: tokens.KindMachine, ID: id, KeyThumbprint: "thumb"}, nil
	}
	return auth.Principal{}, fmt.Errorf("%w: the fake verifier knows no %q", auth.ErrRejected, token)
}

// ---------------------------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------------------------

type routesFixture struct {
	*storeFixture
	objects      *fakeObjectStore
	publications *Publications
	server       *httptest.Server
	// now is the limiter's clock, moved rather than slept on.
	now time.Time
}

var routesFixtureSeq int

// openRoutes brings up the whole surface: the registry's migrations, `cadre-api`'s identity tables
// (IsAdmin reads `public."User"`), the fake object store and the mux.
//
// The write bucket is deliberately generous here, so that a case which publishes four times is
// testing publishing. The one case that is *about* the bucket asks for a tight one.
func openRoutes(t *testing.T, name string) *routesFixture {
	t.Helper()
	return openRoutesWithWriteLimit(t, name, ratelimit.Policy{Max: 200, Window: time.Minute})
}

func openRoutesWithWriteLimit(t *testing.T, name string, policy ratelimit.Policy) *routesFixture {
	t.Helper()
	routesFixtureSeq++
	store := openStoreWithIdentity(t, fmt.Sprintf("%s_%d", name, routesFixtureSeq))
	objects := newFakeObjectStore()

	f := &routesFixture{
		storeFixture: store,
		objects:      objects,
		publications: NewPublications(store.store, objects),
		now:          time.Date(2026, 9, 9, 12, 0, 0, 0, time.UTC),
	}
	handler := Routes(RoutesConfig{
		Store:        store.store,
		Publications: f.publications,
		Verifier:     tokenTextVerifier{},
		WriteLimit:   policy,
		Now:          func() time.Time { return f.now },
	})
	f.server = httptest.NewServer(handler)
	t.Cleanup(f.server.Close)
	return f
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

// response is what every case below asserts against: the three things a refusal-equality test has
// to compare, and nothing that would make two equal answers look different.
type response struct {
	status  int
	body    []byte
	headers http.Header
}

func (r response) text() string { return string(r.body) }

func (r response) decode(t *testing.T, into any) {
	t.Helper()
	if err := json.Unmarshal(r.body, into); err != nil {
		t.Fatalf("the body is not the JSON this route promises (%v): %s", err, r.text())
	}
}

// do sends one request. `token` is "" for an anonymous caller.
func (f *routesFixture) do(t *testing.T, method, path, token string, body []byte, contentType string) response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(f.ctx, method, f.server.URL+path, reader)
	if err != nil {
		t.Fatalf("building %s %s: %v", method, path, err)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	// Redirects are the answer on two routes, so they are never followed.
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	result, err := client.Do(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = result.Body.Close() }()
	raw, err := io.ReadAll(result.Body)
	if err != nil {
		t.Fatalf("reading %s %s: %v", method, path, err)
	}
	return response{status: result.StatusCode, body: raw, headers: result.Header.Clone()}
}

func (f *routesFixture) get(t *testing.T, path string) response {
	t.Helper()
	return f.do(t, http.MethodGet, path, "", nil, "")
}

// ---------------------------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------------------------

// seededPackage is what seedVersion published, so a test can assert against the same bytes.
type seededPackage struct {
	id       string
	version  string
	platform string
	archive  []byte
	sha256   string
}

// manifestFor is manifestFields() with the id, version and rendered fields moved, so a fixture can
// publish more than one plugin.
func manifestFor(id, version, name, description string, withIcon bool) map[string]any {
	fields := manifestFields()
	fields["id"] = id
	fields["version"] = version
	fields["name"] = name
	if description == "" {
		delete(fields, "description")
	} else {
		fields["description"] = description
	}
	contributions := fields["contributions"].([]any)
	contributions[0].(map[string]any)["id"] = id + ".editor"
	contributions[1].(map[string]any)["id"] = id + ".service"
	_ = withIcon
	return fields
}

// seed publishes one package through the real publish path.
func (f *routesFixture) seed(t *testing.T, id, version, name, description, platform, user string, withIcon bool) seededPackage {
	t.Helper()
	raw := manifestJSON(t, manifestFor(id, version, name, description, withIcon))
	entries := packageFiles(t, raw)
	if !withIcon {
		kept := entries[:0]
		for _, entry := range entries {
			if entry.name != "icon.png" {
				kept = append(kept, entry)
			}
		}
		entries = kept
	}
	archive := tarGz(t, entries)
	result, err := f.publications.Publish(f.ctx, PublishRequest{
		PluginID: id, Version: version, Platform: platform, PublishedBy: user,
		Archive: bytes.NewReader(archive), ownerUserID: user,
	})
	if err != nil {
		t.Fatalf("seeding %s@%s: %v", id, version, err)
	}
	return seededPackage{id: id, version: version, platform: platform, archive: archive,
		sha256: result.Asset.SHA256}
}

// claim gives a user a publisher namespace directly, which is what the route does.
func (f *routesFixture) claim(t *testing.T, name, user string) {
	t.Helper()
	if _, err := f.database.Writer.ExecContext(f.ctx, `INSERT INTO public."User" ("id", "displayName")
		VALUES ($1, $1) ON CONFLICT DO NOTHING`, user); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.ClaimPublisher(f.ctx, name, user); err != nil {
		t.Fatalf("ClaimPublisher(%q, %q): %v", name, user, err)
	}
}

func (f *routesFixture) seedAdmin(t *testing.T, id string, admin bool) {
	t.Helper()
	seedUser(t, f.dsn, id, admin)
}

// authority is the same value the routes hold, so auth_test.go asks the routes' own question rather
// than a second one spelled alike.
func (f *routesFixture) authority() authority { return authority{store: f.store} }

// ---------------------------------------------------------------------------------------------
// The anonymous reads
// ---------------------------------------------------------------------------------------------

func TestRoutesSearchListsTheLatestInstallableVersionOfEachPlugin(t *testing.T) {
	f := openRoutes(t, "registry_routes_search")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.9", "Widgets", "A box of widgets", "any", "user_acme", true)
	f.seed(t, "acme.widgets", "1.0.10", "Widgets", "A box of widgets", "any", "user_acme", true)
	f.seed(t, "acme.gadgets", "2.0.0", "Gadgets", "A box of gadgets", "any", "user_acme", false)
	// Yanked outright: present in the tables, absent from the catalog.
	f.seed(t, "acme.ghosts", "0.1.0", "Ghosts", "Not for sale", "any", "user_acme", false)
	if _, err := f.store.Yank(f.ctx, "acme.ghosts", "0.1.0"); err != nil {
		t.Fatalf("Yank: %v", err)
	}
	// Unpublished: likewise.
	f.seed(t, "acme.retired", "1.0.0", "Retired", "Gone", "any", "user_acme", false)
	if _, err := f.store.Unpublish(f.ctx, "acme.retired"); err != nil {
		t.Fatalf("Unpublish: %v", err)
	}

	got := f.get(t, RoutePrefix+"/plugins")
	if got.status != http.StatusOK {
		t.Fatalf("GET /plugins = %d, want 200: %s", got.status, got.text())
	}
	var page CatalogPage
	got.decode(t, &page)

	ids := map[string]CatalogEntry{}
	for _, entry := range page.Entries {
		ids[entry.ID] = entry
	}
	if len(ids) != 2 {
		t.Fatalf("the catalog lists %d plugins, want 2 (acme.widgets, acme.gadgets): %s", len(ids),
			got.text())
	}
	widgets, ok := ids["acme.widgets"]
	if !ok {
		t.Fatalf("acme.widgets is not in the catalog: %s", got.text())
	}
	// The ordering test that catches a lexical comparison: 1.0.10 is newer than 1.0.9.
	if widgets.Latest.Version != "1.0.10" {
		t.Errorf("latest of acme.widgets is %q, want 1.0.10 -- ordered lexically, not by semver",
			widgets.Latest.Version)
	}
	if widgets.Publisher != "acme" {
		t.Errorf("publisher is %q, want acme", widgets.Publisher)
	}
	if widgets.DisplayName != "Widgets" || widgets.Description != "A box of widgets" {
		t.Errorf("the rendered fields are %q/%q", widgets.DisplayName, widgets.Description)
	}
	if widgets.IconURL != RoutePrefix+"/plugins/acme.widgets/icon" {
		t.Errorf("iconUrl is %q", widgets.IconURL)
	}
	if widgets.Latest.Engines.Cadre == "" {
		t.Errorf("latest.engines.cadre is empty")
	}
	// A package with no icon file carries no iconUrl at all, rather than a URL that 404s.
	if gadgets := ids["acme.gadgets"]; gadgets.IconURL != "" {
		t.Errorf("acme.gadgets ships no icon and still advertises %q", gadgets.IconURL)
	}
	if _, listed := ids["acme.ghosts"]; listed {
		t.Errorf("a plugin whose only version is yanked is in the catalog")
	}
	if _, listed := ids["acme.retired"]; listed {
		t.Errorf("an unpublished plugin is in the catalog")
	}
}

func TestRoutesSearchMatchesAndPaginates(t *testing.T) {
	f := openRoutes(t, "registry_routes_search_page")
	f.claim(t, "acme", "user_acme")
	for _, name := range []string{"alpha", "beta", "gamma"} {
		f.seed(t, "acme."+name, "1.0.0", strings.ToUpper(name[:1])+name[1:]+" Studio",
			"the "+name+" tool", "any", "user_acme", false)
	}

	matched := f.get(t, RoutePrefix+"/plugins?q=gam")
	var page CatalogPage
	matched.decode(t, &page)
	if len(page.Entries) != 1 || page.Entries[0].ID != "acme.gamma" {
		t.Fatalf("?q=gam matched %d entries, want only acme.gamma: %s", len(page.Entries),
			matched.text())
	}

	first := f.get(t, RoutePrefix+"/plugins?limit=2")
	first.decode(t, &page)
	if len(page.Entries) != 2 || page.NextCursor == "" {
		t.Fatalf("?limit=2 returned %d entries and cursor %q", len(page.Entries), page.NextCursor)
	}
	seen := map[string]bool{}
	for _, entry := range page.Entries {
		seen[entry.ID] = true
	}
	second := f.get(t, RoutePrefix+"/plugins?limit=2&cursor="+page.NextCursor)
	var rest CatalogPage
	second.decode(t, &rest)
	if len(rest.Entries) != 1 || rest.NextCursor != "" {
		t.Fatalf("the second page has %d entries and cursor %q, want 1 and none", len(rest.Entries),
			rest.NextCursor)
	}
	if seen[rest.Entries[0].ID] {
		t.Errorf("%q was on both pages", rest.Entries[0].ID)
	}

	// A cursor this registry did not issue is a refusal rather than a silent restart at page one,
	// which is what would make a truncating client look like it was working.
	bad := f.get(t, RoutePrefix+"/plugins?cursor=not-a-cursor")
	if bad.status != http.StatusBadRequest {
		t.Errorf("a forged cursor answered %d, want 400: %s", bad.status, bad.text())
	}
}

func TestRoutesPluginDetailHidesYankedAndUnpublished(t *testing.T) {
	f := openRoutes(t, "registry_routes_detail")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box of widgets", "any", "user_acme", true)
	f.seed(t, "acme.widgets", "1.1.0", "Widgets", "A box of widgets", "any", "user_acme", true)
	if _, err := f.store.Yank(f.ctx, "acme.widgets", "1.0.0"); err != nil {
		t.Fatalf("Yank: %v", err)
	}

	got := f.get(t, RoutePrefix+"/plugins/acme.widgets")
	if got.status != http.StatusOK {
		t.Fatalf("GET /plugins/acme.widgets = %d: %s", got.status, got.text())
	}
	var detail CatalogDetail
	got.decode(t, &detail)
	if detail.Publisher != "acme" || detail.ID != "acme.widgets" {
		t.Errorf("detail names %q/%q", detail.ID, detail.Publisher)
	}
	if len(detail.Versions) != 1 || detail.Versions[0].Version != "1.1.0" {
		t.Fatalf("the version list is %v, want only 1.1.0 -- a yanked version is hidden here",
			detail.Versions)
	}
	if detail.Latest == nil || detail.Latest.Version != "1.1.0" {
		t.Errorf("latest is %v", detail.Latest)
	}

	if _, err := f.store.Unpublish(f.ctx, "acme.widgets"); err != nil {
		t.Fatalf("Unpublish: %v", err)
	}
	hidden := f.get(t, RoutePrefix+"/plugins/acme.widgets")
	if hidden.status != http.StatusNotFound {
		t.Errorf("an unpublished plugin's detail answered %d, want 404: %s", hidden.status,
			hidden.text())
	}
}

// The difference between a yank and a delete, asserted directly: an install that pinned the version
// keeps working.
func TestRoutesAYankedVersionStaysReadableAndDownloadableByExactVersion(t *testing.T) {
	f := openRoutes(t, "registry_routes_yank_pinned")
	f.claim(t, "acme", "user_acme")
	seeded := f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	f.seed(t, "acme.widgets", "1.1.0", "Widgets", "A box", "any", "user_acme", true)
	if _, err := f.store.Yank(f.ctx, "acme.widgets", "1.0.0"); err != nil {
		t.Fatalf("Yank: %v", err)
	}

	exact := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0")
	if exact.status != http.StatusOK {
		t.Fatalf("a yanked version's metadata answered %d, want 200 -- an existing install resolves "+
			"by exact version and must keep working: %s", exact.status, exact.text())
	}
	var version CatalogVersion
	exact.decode(t, &version)
	if !version.Yanked {
		t.Errorf("the response does not say the version is yanked")
	}
	if len(version.Assets) != 1 || version.Assets[0].SHA256 != seeded.sha256 {
		t.Fatalf("assets are %v, want the seeded archive's digest %s", version.Assets, seeded.sha256)
	}

	download := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download")
	if download.status != http.StatusFound {
		t.Fatalf("downloading a yanked version answered %d, want 302: %s", download.status,
			download.text())
	}
	if !strings.Contains(download.headers.Get("Location"), "plugins/acme.widgets/1.0.0/any.tgz") {
		t.Errorf("the redirect points at %q", download.headers.Get("Location"))
	}
}

// Unpublishing hides the plugin from the catalog and leaves every pinned install working, which is
// §4.3's own definition of it: "every version yanked, plugin hidden", where yanking is defined as
// leaving existing installs untouched.
//
// Written because an independent review pass read the `200` here as a disclosure -- an unpublished
// id answers where an unknown one 404s. catalog.version's doc has the argument for why that is the
// intended behaviour of a registry with no private ids; this is the assertion, so that a later
// change which "fixes" it has to say so out loud.
func TestRoutesAnUnpublishedPluginsPinnedVersionStillResolves(t *testing.T) {
	f := openRoutes(t, "registry_routes_unpublished_pinned")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	if _, err := f.store.Unpublish(f.ctx, "acme.widgets"); err != nil {
		t.Fatalf("Unpublish: %v", err)
	}

	// Hidden from everything a *new* install would find it through.
	page := f.get(t, RoutePrefix+"/plugins")
	var catalog CatalogPage
	page.decode(t, &catalog)
	if len(catalog.Entries) != 0 {
		t.Errorf("an unpublished plugin is in the catalog: %s", page.text())
	}
	if detail := f.get(t, RoutePrefix+"/plugins/acme.widgets"); detail.status != http.StatusNotFound {
		t.Errorf("an unpublished plugin's detail answered %d, want 404", detail.status)
	}
	if icon := f.get(t, RoutePrefix+"/plugins/acme.widgets/icon"); icon.status != http.StatusNotFound {
		t.Errorf("an unpublished plugin's icon answered %d, want 404", icon.status)
	}

	// Still resolvable and downloadable by the exact version an install pinned.
	exact := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0")
	if exact.status != http.StatusOK {
		t.Errorf("a pinned version of an unpublished plugin answered %d, want 200 -- unpublish is "+
			"defined as yanking every version, and a yank leaves existing installs working: %s",
			exact.status, exact.text())
	}
	var version CatalogVersion
	exact.decode(t, &version)
	if !version.Yanked {
		t.Errorf("the version does not report itself yanked after an unpublish")
	}
	download := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download")
	if download.status != http.StatusFound {
		t.Errorf("downloading a pinned version of an unpublished plugin answered %d, want 302",
			download.status)
	}
}

func TestRoutesVersionCarriesTheManifestAndItsAssets(t *testing.T) {
	f := openRoutes(t, "registry_routes_version")
	f.claim(t, "acme", "user_acme")
	seeded := f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)

	got := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0")
	var version CatalogVersion
	got.decode(t, &version)

	var manifest map[string]any
	if err := json.Unmarshal(version.Manifest, &manifest); err != nil {
		t.Fatalf("the manifest is not an object: %v", err)
	}
	if manifest["id"] != "acme.widgets" || manifest["version"] != "1.0.0" {
		t.Errorf("the manifest describes %v@%v", manifest["id"], manifest["version"])
	}
	if len(version.Assets) != 1 {
		t.Fatalf("assets = %v", version.Assets)
	}
	asset := version.Assets[0]
	if asset.Platform != "any" || asset.SHA256 != seeded.sha256 ||
		asset.SizeBytes != int64(len(seeded.archive)) {
		t.Errorf("asset = %+v, want any/%s/%d", asset, seeded.sha256, len(seeded.archive))
	}
	// §4.3: `url` is the download route, not a presigned URL -- a presigned one would expire inside
	// a cached catalog response.
	want := RoutePrefix + "/plugins/acme.widgets/versions/1.0.0/download?platform=any"
	if asset.URL != want {
		t.Errorf("asset url = %q, want %q", asset.URL, want)
	}

	missing := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/9.9.9")
	if missing.status != http.StatusNotFound {
		t.Errorf("an unpublished version answered %d, want 404", missing.status)
	}
}

func TestRoutesDownloadDefaultsToAnyAndRefusesAnotherPlatform(t *testing.T) {
	f := openRoutes(t, "registry_routes_download")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)

	implicit := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download")
	explicit := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download?platform=any")
	if implicit.status != http.StatusFound || explicit.status != http.StatusFound {
		t.Fatalf("download answered %d/%d, want 302/302", implicit.status, explicit.status)
	}
	if implicit.headers.Get("Location") != explicit.headers.Get("Location") {
		t.Errorf("?platform= does not default to `any`: %q vs %q", implicit.headers.Get("Location"),
			explicit.headers.Get("Location"))
	}
	// A presigned URL has a deadline, so nothing in front of this route may hold the redirect.
	if cache := implicit.headers.Get("Cache-Control"); cache != "no-store" {
		t.Errorf("the redirect is cacheable (%q); a presigned URL expires", cache)
	}

	other := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download?platform=linux-x64")
	if other.status != http.StatusNotFound {
		t.Errorf("a platform with no archive answered %d, want 404", other.status)
	}
	bad := f.get(t, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0/download?platform=../../etc")
	if bad.status != http.StatusBadRequest {
		t.Errorf("a platform outside the grammar answered %d, want 400", bad.status)
	}
}

func TestRoutesIconRedirectsToTheLatestVersionsIconOr404s(t *testing.T) {
	f := openRoutes(t, "registry_routes_icon")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	f.seed(t, "acme.plain", "1.0.0", "Plain", "No icon", "any", "user_acme", false)

	got := f.get(t, RoutePrefix+"/plugins/acme.widgets/icon")
	if got.status != http.StatusFound {
		t.Fatalf("the icon route answered %d, want 302: %s", got.status, got.text())
	}
	if !strings.Contains(got.headers.Get("Location"), "plugins/acme.widgets/1.0.0/icon.png") {
		t.Errorf("the icon redirect points at %q", got.headers.Get("Location"))
	}

	none := f.get(t, RoutePrefix+"/plugins/acme.plain/icon")
	if none.status != http.StatusNotFound {
		t.Errorf("a package with no icon answered %d, want 404", none.status)
	}
	unknown := f.get(t, RoutePrefix+"/plugins/acme.nothing/icon")
	if unknown.status != http.StatusNotFound {
		t.Errorf("an unknown plugin's icon answered %d, want 404", unknown.status)
	}
}

func TestRoutesTreatLegacyRegistryIconsAsAbsent(t *testing.T) {
	f := openRoutes(t, "registry_routes_legacy_icon")
	f.claim(t, "acme", "user_acme")
	const id, version = "acme.widgets", "1.0.1"
	f.seed(t, id, "1.0.0", "Widgets", "", "any", "user_acme", true)
	f.seed(t, id, version, "Widgets", "", "any", "user_acme", false)
	const base = RoutePrefix + "/plugins/" + id

	for _, icon := range []struct{ name, key, mediaType string }{
		{"legacy SVG", iconObjectKey(id, version, "icon.svg"), "image/svg+xml"},
		{"SVG key with PNG type", iconObjectKey(id, version, "icon.svg"), "image/png"},
		{"PNG key with SVG type", iconObjectKey(id, version, "icon.png"), "image/svg+xml"},
		{"PNG key from an older release", iconObjectKey(id, "1.0.0", "icon.png"), "image/png"},
	} {
		t.Run(icon.name, func(t *testing.T) {
			if _, err := f.database.Writer.ExecContext(f.ctx, `
				UPDATE plugin_version SET icon_object_key = $1, icon_media_type = $2
				WHERE plugin_id = $3 AND version = $4`,
				icon.key, icon.mediaType, id, version); err != nil {
				t.Fatal(err)
			}

			var page CatalogPage
			f.get(t, RoutePrefix+"/plugins").decode(t, &page)
			if len(page.Entries) != 1 || page.Entries[0].Latest.Version != version || page.Entries[0].IconURL != "" {
				t.Errorf("catalog entries = %+v, want the latest version with no icon URL", page.Entries)
			}
			var detail CatalogDetail
			f.get(t, base).decode(t, &detail)
			if detail.Latest == nil || detail.Latest.Version != version || detail.IconURL != "" {
				t.Errorf("plugin detail = %+v, want the latest version with no icon URL", detail)
			}
			if got := f.get(t, base+"/icon"); got.status != http.StatusNotFound || got.headers.Get("Location") != "" {
				t.Errorf("legacy icon status = %d, Location = %q, want 404 without a redirect", got.status, got.headers.Get("Location"))
			}
		})
	}
	if got := f.get(t, base+"/versions/"+version+"/download"); got.status != http.StatusFound {
		t.Errorf("archive download status = %d, want 302", got.status)
	}
}

// The anonymous GETs are cacheable and the two redirects are not, and they do not all deserve the
// same answer: a search result changes with every publish, a published version's metadata changes
// only when a second platform lands, and a redirect carries a deadline.
func TestRoutesCacheControlOnTheAnonymousReads(t *testing.T) {
	f := openRoutes(t, "registry_routes_cache")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)

	for _, c := range []struct{ path, want, why string }{
		{RoutePrefix + "/schema", searchCacheControl, "the embedded schema moves on a registry redeploy"},
		{RoutePrefix + "/plugins", searchCacheControl, "a search result is mutable"},
		{RoutePrefix + "/plugins/acme.widgets", searchCacheControl, "a version list is mutable"},
		{RoutePrefix + "/plugins/acme.widgets/versions/1.0.0", versionCacheControl,
			"a published version changes only when a second platform lands"},
		{RoutePrefix + "/plugins/acme.widgets/versions/1.0.0/download", "no-store",
			"a presigned URL expires"},
		{RoutePrefix + "/plugins/acme.widgets/icon", "no-store", "a presigned URL expires"},
	} {
		got := f.get(t, c.path)
		if cache := got.headers.Get("Cache-Control"); cache != c.want {
			t.Errorf("GET %s Cache-Control = %q, want %q (%s)", c.path, cache, c.want, c.why)
		}
	}

	// A per-caller answer must never reach a shared cache.
	mine := f.do(t, http.MethodGet, RoutePrefix+"/publishers/mine", "user:user_acme", nil, "")
	if cache := mine.headers.Get("Cache-Control"); cache != "no-store" {
		t.Errorf("/publishers/mine Cache-Control = %q, want no-store", cache)
	}
}

// ---------------------------------------------------------------------------------------------
// Publishers
// ---------------------------------------------------------------------------------------------

func TestRoutesClaimAPublisherName(t *testing.T) {
	f := openRoutes(t, "registry_routes_claim")

	claimed := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_acme",
		[]byte(`{"name":"acme"}`), "application/json")
	if claimed.status != http.StatusCreated {
		t.Fatalf("claiming answered %d, want 201: %s", claimed.status, claimed.text())
	}
	var publisher PublisherResponse
	claimed.decode(t, &publisher)
	if publisher.Name != "acme" || publisher.CreatedAt.IsZero() {
		t.Errorf("the claim returned %+v", publisher)
	}

	again := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_other",
		[]byte(`{"name":"acme"}`), "application/json")
	if again.status != http.StatusConflict {
		t.Errorf("a taken name answered %d, want 409: %s", again.status, again.text())
	}
	cased := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_other",
		[]byte(`{"name":"ACME"}`), "application/json")
	if cased.status != http.StatusBadRequest {
		t.Errorf("an upper-case name answered %d, want 400 -- a plugin id admits lower case only: %s",
			cased.status, cased.text())
	}
	dotted := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_other",
		[]byte(`{"name":"acme.widgets"}`), "application/json")
	if dotted.status != http.StatusBadRequest {
		t.Errorf("a dotted name answered %d, want 400 -- the dot separates the publisher from the "+
			"package: %s", dotted.status, dotted.text())
	}

	mine := f.do(t, http.MethodGet, RoutePrefix+"/publishers/mine", "user:user_acme", nil, "")
	if mine.status != http.StatusOK {
		t.Fatalf("/publishers/mine answered %d: %s", mine.status, mine.text())
	}
	var names []PublisherResponse
	mine.decode(t, &names)
	if len(names) != 1 || names[0].Name != "acme" {
		t.Errorf("/publishers/mine = %v", names)
	}
	empty := f.do(t, http.MethodGet, RoutePrefix+"/publishers/mine", "user:user_nobody", nil, "")
	if empty.text() != "[]" {
		t.Errorf("a user owning nothing gets %q, want []", empty.text())
	}
}

// A bound on what the JSON parser reads is not a bound on the request, which is what an independent
// review pass found: `Decode` stops at the end of the first value, so anything after it was neither
// read nor refused, and a truncating reader turns an oversize body into a syntax error rather than
// a size refusal.
func TestRoutesClaimRefusesTrailingDataAndAnOversizeBody(t *testing.T) {
	f := openRoutes(t, "registry_routes_claim_body")

	trailing := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_acme",
		[]byte(`{"name":"acme"}{"name":"stolen"}`), "application/json")
	if trailing.status != http.StatusBadRequest {
		t.Errorf("a body with a second object answered %d, want 400: %s", trailing.status,
			trailing.text())
	}

	padded := append([]byte(`{"name":"acme"}`), bytes.Repeat([]byte(" "), maxClaimBody+1)...)
	oversize := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_acme", padded,
		"application/json")
	if oversize.status != http.StatusRequestEntityTooLarge {
		t.Errorf("an oversize body answered %d, want 413: %s", oversize.status, oversize.text())
	}

	if rows := f.count(t, "publisher", ""); rows != 0 {
		t.Errorf("a refused claim wrote %d publisher row(s)", rows)
	}
	// The well-formed one still works, so the bound did not cost the route its own body.
	ok := f.do(t, http.MethodPost, RoutePrefix+"/publishers", "user:user_acme",
		[]byte(`{"name":"acme"}`), "application/json")
	if ok.status != http.StatusCreated {
		t.Errorf("a well-formed claim answered %d, want 201: %s", ok.status, ok.text())
	}
}

// ---------------------------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------------------------

func TestRoutesPublishStoresTheArchiveForItsOwner(t *testing.T) {
	f := openRoutes(t, "registry_routes_publish")
	f.claim(t, "acme", "user_acme")
	raw := manifestJSON(t, manifestFor("acme.widgets", "1.0.0", "Widgets", "A box", true))
	archive := tarGz(t, packageFiles(t, raw))

	got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0?platform=any",
		"user:user_acme", archive, "application/gzip")
	if got.status != http.StatusCreated {
		t.Fatalf("publishing answered %d, want 201: %s", got.status, got.text())
	}
	var published PublishedResponse
	got.decode(t, &published)
	if published.ID != "acme.widgets" || published.Version != "1.0.0" ||
		published.Platform != "any" || published.SizeBytes != int64(len(archive)) {
		t.Errorf("the publish response is %+v", published)
	}
	if len(published.SHA256) != 64 {
		t.Errorf("sha256 = %q", published.SHA256)
	}
	if rows := f.count(t, "plugin_asset", ""); rows != 1 {
		t.Errorf("plugin_asset holds %d rows, want 1", rows)
	}
	if keys := f.objects.keys(); len(keys) != 2 {
		t.Errorf("the object store holds %v, want the archive and the icon", keys)
	}

	// Immutability: the same (id, version, platform) again is 409, and nothing new is stored.
	again := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0?platform=any",
		"user:user_acme", archive, "application/gzip")
	if again.status != http.StatusConflict {
		t.Errorf("republishing answered %d, want 409: %s", again.status, again.text())
	}

	// A refused archive is 422 and names what was wrong, so a publisher can fix it.
	broken := tarGz(t, []archiveEntry{{name: "manifest.json", body: []byte(`{"id":"acme.widgets"}`)}})
	refused := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/2.0.0?platform=any",
		"user:user_acme", broken, "application/gzip")
	if refused.status != http.StatusUnprocessableEntity {
		t.Errorf("a malformed manifest answered %d, want 422: %s", refused.status, refused.text())
	}

	// The route's `{version}` decides, not the manifest's.
	mismatched := f.do(t, http.MethodPut,
		RoutePrefix+"/plugins/acme.widgets/versions/3.0.0?platform=any", "user:user_acme", archive,
		"application/gzip")
	if mismatched.status != http.StatusUnprocessableEntity {
		t.Errorf("a version mismatch answered %d, want 422: %s", mismatched.status, mismatched.text())
	}
}

type slowPublishBody struct {
	reader *bytes.Reader
	delay  time.Duration
}

func (r *slowPublishBody) Read(p []byte) (int, error) {
	time.Sleep(r.delay)
	r.delay = 0
	return r.reader.Read(p)
}

func TestRoutesPublishCanRespondAfterTheDefaultWriteDeadline(t *testing.T) {
	f := openRoutes(t, "registry_routes_publish_slow")
	f.claim(t, "acme", "user_acme")
	raw := manifestJSON(t, manifestFor("acme.widgets", "1.0.0", "Widgets", "A box", true))
	archive := tarGz(t, packageFiles(t, raw))
	const writeTimeout = 250 * time.Millisecond
	server := httptest.NewUnstartedServer(Routes(RoutesConfig{
		Store: f.store, Publications: f.publications, Verifier: tokenTextVerifier{},
	}))
	server.Config.WriteTimeout = writeTimeout
	server.Config.ReadTimeout = 5 * time.Second
	server.Start()
	t.Cleanup(server.Close)

	body := &slowPublishBody{reader: bytes.NewReader(archive), delay: 2 * writeTimeout}
	req, err := http.NewRequestWithContext(f.ctx, http.MethodPut,
		server.URL+RoutePrefix+"/plugins/acme.widgets/versions/1.0.0", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer user:user_acme")
	req.Header.Set("Content-Type", "application/gzip")
	req.ContentLength = int64(len(archive))
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("slow authorized publish answered %d, want 201", resp.StatusCode)
	}
}

func TestRoutesPublishRefusesAnOversizeArchive(t *testing.T) {
	f := openRoutes(t, "registry_routes_publish_large")
	f.claim(t, "acme", "user_acme")
	f.publications.MaxArchiveBytes = 64

	raw := manifestJSON(t, manifestFor("acme.widgets", "1.0.0", "Widgets", "A box", true))
	archive := tarGz(t, packageFiles(t, raw))
	got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0?platform=any",
		"user:user_acme", archive, "application/gzip")
	if got.status != http.StatusRequestEntityTooLarge {
		t.Errorf("an oversize archive answered %d, want 413: %s", got.status, got.text())
	}
	if keys := f.objects.keys(); len(keys) != 0 {
		t.Errorf("a refused publish stored %v", keys)
	}
}

// ---------------------------------------------------------------------------------------------
// The refusals
// ---------------------------------------------------------------------------------------------

// The security property of this whole file: a caller who is refused cannot tell *why*.
//
// "Both are 404" is satisfied by two handlers answering 404 with different bodies, and a caller who
// can tell two 404s apart can enumerate ids just as well as one reading the difference between 403
// and 404. So this asserts the bytes -- the discipline internal/server/org_test.go:26-45 states.
func TestRoutesTheRefusalsAreByteIdentical(t *testing.T) {
	f := openRoutes(t, "registry_routes_refusal_equality")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	raw := manifestJSON(t, manifestFor("acme.widgets", "2.0.0", "Widgets", "A box", true))
	archive := tarGz(t, packageFiles(t, raw))
	unknown := manifestJSON(t, manifestFor("nobody.widgets", "2.0.0", "Widgets", "A box", true))
	unknownArchive := tarGz(t, packageFiles(t, unknown))

	for _, c := range []struct {
		name           string
		notYours, none response
	}{
		{
			name: "PUT",
			notYours: f.do(t, http.MethodPut,
				RoutePrefix+"/plugins/acme.widgets/versions/2.0.0?platform=any", "user:user_mallory",
				archive, "application/gzip"),
			none: f.do(t, http.MethodPut,
				RoutePrefix+"/plugins/nobody.widgets/versions/2.0.0?platform=any", "user:user_mallory",
				unknownArchive, "application/gzip"),
		},
		{
			name: "DELETE version",
			notYours: f.do(t, http.MethodDelete,
				RoutePrefix+"/plugins/acme.widgets/versions/1.0.0", "user:user_mallory", nil, ""),
			none: f.do(t, http.MethodDelete,
				RoutePrefix+"/plugins/nobody.widgets/versions/1.0.0", "user:user_mallory", nil, ""),
		},
		{
			name: "DELETE plugin",
			notYours: f.do(t, http.MethodDelete, RoutePrefix+"/plugins/acme.widgets",
				"user:user_mallory", nil, ""),
			none: f.do(t, http.MethodDelete, RoutePrefix+"/plugins/nobody.widgets",
				"user:user_mallory", nil, ""),
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			if c.notYours.status != c.none.status {
				t.Fatalf(`"not yours" answered %d and "no such plugin" answered %d`,
					c.notYours.status, c.none.status)
			}
			if c.notYours.status != http.StatusNotFound {
				t.Fatalf("both answered %d, want 404", c.notYours.status)
			}
			if !bytes.Equal(c.notYours.body, c.none.body) {
				t.Fatalf(`the two refusals differ:
  "not yours":      %s
  "no such plugin": %s
A caller that can tell them apart can enumerate which plugin ids exist.`,
					c.notYours.text(), c.none.text())
			}
			for _, header := range []string{"Content-Type", "Cache-Control", "WWW-Authenticate"} {
				if a, b := c.notYours.headers.Get(header), c.none.headers.Get(header); a != b {
					t.Errorf("the two refusals differ on %s: %q vs %q", header, a, b)
				}
			}
		})
	}

	// Nothing was published by any of it.
	if rows := f.count(t, "plugin_version", ""); rows != 1 {
		t.Errorf("plugin_version holds %d rows, want the one seeded version", rows)
	}
}

func TestRoutesRefuseAnAnonymousOrMachineCallerOnEveryWrite(t *testing.T) {
	f := openRoutes(t, "registry_routes_anonymous")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)

	for _, c := range []struct{ method, path string }{
		{http.MethodPost, RoutePrefix + "/publishers"},
		{http.MethodGet, RoutePrefix + "/publishers/mine"},
		{http.MethodPut, RoutePrefix + "/plugins/acme.widgets/versions/2.0.0?platform=any"},
		{http.MethodDelete, RoutePrefix + "/plugins/acme.widgets/versions/1.0.0"},
		{http.MethodDelete, RoutePrefix + "/plugins/acme.widgets"},
	} {
		for _, token := range []string{"", "machine:m1", "not-a-token"} {
			got := f.do(t, c.method, c.path, token, []byte(`{"name":"acme"}`), "application/json")
			if got.status != http.StatusUnauthorized {
				t.Errorf("%s %s with token %q answered %d, want 401: %s", c.method, c.path, token,
					got.status, got.text())
			}
		}
	}
	if rows := f.count(t, "plugin_version", ""); rows != 1 {
		t.Errorf("an unauthenticated caller changed the database (%d version rows)", rows)
	}
}

// A path value is a string the caller chose, and it reaches a SQL parameter and an object key. The
// grammars are `PluginId` and `PluginVersion`; anything else is refused before either.
func TestRoutesRefuseAnIdOrVersionOutsideTheGrammar(t *testing.T) {
	f := openRoutes(t, "registry_routes_grammar")
	f.claim(t, "acme", "user_acme")

	for _, path := range []string{
		RoutePrefix + "/plugins/ACME.Widgets",
		RoutePrefix + "/plugins/acme.widgets%2f..%2fetc",
		RoutePrefix + "/plugins/acme.widgets/versions/not-a-version",
		RoutePrefix + "/plugins/acme.widgets/versions/1.0.0-",
		RoutePrefix + "/plugins/acme.widgets/versions/01.0.0",
		RoutePrefix + "/plugins/acme.widgets/versions/1.0.0/download",
	} {
		got := f.get(t, path)
		if got.status == http.StatusOK || got.status == http.StatusFound {
			t.Errorf("GET %s answered %d -- a value outside the grammar reached the query",
				path, got.status)
		}
	}
	// The one that is a grammar refusal rather than a missing row.
	malformed := f.get(t, RoutePrefix+"/plugins/ACME.Widgets")
	if malformed.status != http.StatusBadRequest {
		t.Errorf("a malformed id answered %d, want 400", malformed.status)
	}
}

// ---------------------------------------------------------------------------------------------
// Yank and unpublish
// ---------------------------------------------------------------------------------------------

func TestRoutesYankAndUnpublishByTheOwner(t *testing.T) {
	f := openRoutes(t, "registry_routes_yank")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	f.seed(t, "acme.widgets", "1.1.0", "Widgets", "A box", "any", "user_acme", true)

	yanked := f.do(t, http.MethodDelete, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0",
		"user:user_acme", nil, "")
	if yanked.status != http.StatusOK {
		t.Fatalf("yanking answered %d, want 200: %s", yanked.status, yanked.text())
	}
	var yank YankedResponse
	yanked.decode(t, &yank)
	if yank.Version != "1.0.0" || yank.YankedAt.IsZero() {
		t.Errorf("the yank response is %+v", yank)
	}
	// Nothing is deleted -- that is the whole difference from a delete.
	if rows := f.count(t, "plugin_asset", ""); rows != 2 {
		t.Errorf("yanking removed an asset row (%d left, want 2)", rows)
	}
	if keys := f.objects.keys(); len(keys) != 4 {
		t.Errorf("yanking removed an object (%v, want two archives and two icons)", keys)
	}

	unpublished := f.do(t, http.MethodDelete, RoutePrefix+"/plugins/acme.widgets", "user:user_acme",
		nil, "")
	if unpublished.status != http.StatusOK {
		t.Fatalf("unpublishing answered %d, want 200: %s", unpublished.status, unpublished.text())
	}
	page := f.get(t, RoutePrefix+"/plugins")
	var catalog CatalogPage
	page.decode(t, &catalog)
	if len(catalog.Entries) != 0 {
		t.Errorf("an unpublished plugin is still in the catalog: %s", page.text())
	}
	if rows := f.count(t, "plugin_version", "yanked_at IS NULL"); rows != 0 {
		t.Errorf("unpublishing left %d unyanked versions", rows)
	}
}

func TestRoutesAnAdminMayYankSomebodyElsesVersion(t *testing.T) {
	f := openRoutes(t, "registry_routes_admin")
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", true)
	f.seedAdmin(t, "user_admin", true)
	f.seedAdmin(t, "user_plain", false)

	allowed := f.do(t, http.MethodDelete, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0",
		"user:user_admin", nil, "")
	if allowed.status != http.StatusOK {
		t.Fatalf("an admin yanking answered %d, want 200: %s", allowed.status, allowed.text())
	}
	refused := f.do(t, http.MethodDelete, RoutePrefix+"/plugins/acme.widgets", "user:user_plain",
		nil, "")
	if refused.status != http.StatusNotFound {
		t.Errorf("a plain user unpublishing somebody else's plugin answered %d, want the concealed "+
			"404: %s", refused.status, refused.text())
	}
	if rows := f.count(t, "plugin", "unpublished_at IS NOT NULL"); rows != 0 {
		t.Errorf("a plain user unpublished somebody else's plugin")
	}
}

// ---------------------------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------------------------

// Publish is the expensive route -- it reads up to 256 MiB, decompresses it in memory and writes two
// objects -- so it carries a bucket of its own, tighter than the process-wide one the binary wraps
// the whole mux in.
func TestRoutesRateLimitPublishSeparatelyFromTheReads(t *testing.T) {
	f := openRoutesWithWriteLimit(t, "registry_routes_ratelimit",
		ratelimit.Policy{Max: 3, Window: time.Minute})
	f.claim(t, "acme", "user_acme")

	var last response
	for i := range 4 {
		version := fmt.Sprintf("1.0.%d", i)
		raw := manifestJSON(t, manifestFor("acme.widgets", version, "Widgets", "A box", true))
		last = f.do(t, http.MethodPut,
			RoutePrefix+"/plugins/acme.widgets/versions/"+version+"?platform=any", "user:user_acme",
			tarGz(t, packageFiles(t, raw)), "application/gzip")
		if i < 3 && last.status != http.StatusCreated {
			t.Fatalf("publish %d answered %d, want 201: %s", i, last.status, last.text())
		}
	}
	if last.status != http.StatusTooManyRequests {
		t.Fatalf("the fourth publish answered %d, want 429 (the bucket is 3 per minute): %s",
			last.status, last.text())
	}
	if last.headers.Get("Retry-After") == "" {
		t.Errorf("a 429 with no Retry-After tells a client nothing about when to come back")
	}
	// The reads are not on that bucket.
	for range 5 {
		if got := f.get(t, RoutePrefix+"/plugins"); got.status != http.StatusOK {
			t.Fatalf("a read was refused by the publish bucket: %d", got.status)
		}
	}
	// The window is a window: moving the clock past it lets the next publish through.
	f.now = f.now.Add(2 * time.Minute)
	raw := manifestJSON(t, manifestFor("acme.widgets", "2.0.0", "Widgets", "A box", true))
	after := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/2.0.0?platform=any",
		"user:user_acme", tarGz(t, packageFiles(t, raw)), "application/gzip")
	if after.status != http.StatusCreated {
		t.Errorf("the bucket did not refill: %d %s", after.status, after.text())
	}
}

// ---------------------------------------------------------------------------------------------
// Method and shape
// ---------------------------------------------------------------------------------------------

func TestRoutesRefuseAnUnsupportedContentTypeOnPublish(t *testing.T) {
	f := openRoutes(t, "registry_routes_content_type")
	f.claim(t, "acme", "user_acme")
	raw := manifestJSON(t, manifestFor("acme.widgets", "1.0.0", "Widgets", "A box", true))
	archive := tarGz(t, packageFiles(t, raw))

	got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0?platform=any",
		"user:user_acme", archive, "application/json")
	if got.status != http.StatusUnsupportedMediaType {
		t.Errorf("a JSON content type answered %d, want 415: %s", got.status, got.text())
	}
	if keys := f.objects.keys(); len(keys) != 0 {
		t.Errorf("a refused publish stored %v", keys)
	}
}

func TestRoutesAreNotMountedOnOtherMethods(t *testing.T) {
	f := openRoutes(t, "registry_routes_methods")
	got := f.do(t, http.MethodPost, RoutePrefix+"/plugins", "user:user_acme", []byte(`{}`),
		"application/json")
	if got.status != http.StatusMethodNotAllowed && got.status != http.StatusNotFound {
		t.Errorf("POST /plugins answered %d, want 405 or 404", got.status)
	}
	unknown := f.get(t, RoutePrefix+"/nothing-here")
	if unknown.status != http.StatusNotFound {
		t.Errorf("an unmounted path answered %d, want 404", unknown.status)
	}
}

// A store failure must not become a 200 with an empty page, and must not put the driver's message --
// which quotes the connection string -- into a response body.
func TestRoutesReportAStoreFailureAsA500WithNoDetail(t *testing.T) {
	f := openRoutes(t, "registry_routes_store_failure")
	if err := f.database.Close(); err != nil {
		t.Fatalf("closing the pool: %v", err)
	}
	got := f.get(t, RoutePrefix+"/plugins")
	if got.status != http.StatusInternalServerError {
		t.Fatalf("a dead database answered %d, want 500: %s", got.status, got.text())
	}
	if strings.Contains(got.text(), "postgres") || strings.Contains(got.text(), "password") {
		t.Errorf("the body carries driver detail: %s", got.text())
	}
}
