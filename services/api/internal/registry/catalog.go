package registry

// The catalog: §4.3's read shapes, and the reads that assemble them.
//
// # The JSON here is a contract, not a rendering
//
// Plan 3's Task 7 authors the zod types the client parses these documents through, so the field
// names and the optionality below are the specification of that work rather than an implementation
// detail of this one. `packages/protocol/fixtures/registry-catalog.json` is one worked example of
// each document; catalog_test.go holds these structs to it and Task 7's test holds the zod types to
// the same file. Neither side describes the contract on its own.
//
// Two conventions run through every struct, and both exist because zod distinguishes what Go's zero
// values do not:
//
//   - **Optional is omitted, never emptied.** A package with no description carries no
//     `description` key rather than `""`, and one with no icon file carries no `iconUrl` rather
//     than a URL that 404s. A client reading `""` as a URL fetches the page it is already on.
//   - **Every instant is UTC.** `time.Time` from a `timestamptz` carries whatever offset the
//     session had, so the renderings are normalised here; `Timestamp` in the protocol is an
//     ISO-8601 string with an offset, and one spelling is what makes a golden file possible.
//
// # Why `url` is a route and not a presigned URL
//
// §4.3 says the asset's `url` is the download route, and the reason is a lifetime mismatch: a
// presigned GET expires (CADRE_REGISTRY_URL_TTL, five minutes by default) while a catalog response
// is cacheable for longer than that and a client may hold one for longer still. So the catalog hands
// out a *stable* address, and the deadline lives entirely inside the redirect the download route
// answers -- which is `no-store` for exactly this reason.

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"time"
)

// ---------------------------------------------------------------------------------------------
// The wire shapes
// ---------------------------------------------------------------------------------------------

// PublisherResponse is one claimed namespace: the body of `POST /publishers` and one element of
// `GET /publishers/mine`.
type PublisherResponse struct {
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
}

// CatalogEngines is a manifest's `engines`, carried on a catalog row so the update check can decide
// compatibility without fetching the version document.
type CatalogEngines struct {
	Cadre string `json:"cadre"`
}

// CatalogLatest is the newest installable release of a plugin -- the version the *Get* button acts
// on. Absent from a detail response only when every version is yanked.
type CatalogLatest struct {
	Version     string         `json:"version"`
	Engines     CatalogEngines `json:"engines"`
	PublishedAt time.Time      `json:"publishedAt"`
}

// CatalogEntry is one row of the catalog list.
type CatalogEntry struct {
	ID          string `json:"id"`
	Publisher   string `json:"publisher"`
	DisplayName string `json:"displayName"`
	// Description is the manifest's, omitted when the package ships none.
	Description string `json:"description,omitempty"`
	// IconURL addresses `GET /plugins/{id}/icon`, and is omitted when the latest version ships no
	// icon file -- so a client renders the contribution-kind fallback rather than a broken image.
	IconURL string        `json:"iconUrl,omitempty"`
	Latest  CatalogLatest `json:"latest"`
}

// CatalogPage is one page of the catalog list. Entries is never null: a client mapping over it must
// not have to check.
type CatalogPage struct {
	Entries []CatalogEntry `json:"entries"`
	// NextCursor is absent on the last page, which is the only way to say "there is no more" that a
	// client cannot mistake for "start again".
	NextCursor string `json:"nextCursor,omitempty"`
}

// CatalogVersionSummary is one line of a plugin's version list.
type CatalogVersionSummary struct {
	Version     string         `json:"version"`
	Engines     CatalogEngines `json:"engines"`
	PublishedAt time.Time      `json:"publishedAt"`
}

// CatalogDetail is `GET /plugins/{id}`: the plugin, its publisher, and every non-yanked version.
type CatalogDetail struct {
	ID          string `json:"id"`
	Publisher   string `json:"publisher"`
	DisplayName string `json:"displayName"`
	Description string `json:"description,omitempty"`
	IconURL     string `json:"iconUrl,omitempty"`
	// Latest is absent when every version is yanked -- which is a plugin that is still addressable
	// by exact version and has nothing new to install.
	Latest   *CatalogLatest          `json:"latest,omitempty"`
	Versions []CatalogVersionSummary `json:"versions"`
}

// CatalogAsset is one platform's archive.
type CatalogAsset struct {
	Platform  string `json:"platform"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"sizeBytes"`
	// URL is the download route -- see the file header.
	URL string `json:"url"`
}

// CatalogVersion is `GET /plugins/{id}/versions/{version}`: the manifest exactly as it was
// published, and what there is to download.
type CatalogVersion struct {
	ID       string          `json:"id"`
	Version  string          `json:"version"`
	Manifest json.RawMessage `json:"manifest"`
	Assets   []CatalogAsset  `json:"assets"`
	// Yanked is on the wire because this route answers for a yanked version -- an existing install
	// resolves by exact version and must keep working -- and a client that is *choosing* a version
	// needs to know it is not being offered one that was withdrawn.
	Yanked      bool      `json:"yanked"`
	PublishedAt time.Time `json:"publishedAt"`
}

// PublishedResponse is what a successful `PUT` reports.
type PublishedResponse struct {
	ID          string    `json:"id"`
	Version     string    `json:"version"`
	Platform    string    `json:"platform"`
	SHA256      string    `json:"sha256"`
	SizeBytes   int64     `json:"sizeBytes"`
	URL         string    `json:"url"`
	PublishedAt time.Time `json:"publishedAt"`
}

// YankedResponse and UnpublishedResponse report *when*, because both verbs are idempotent-shaped
// and a publisher retrying one needs to see the timestamp that was recorded rather than a bare 204.
type YankedResponse struct {
	ID       string    `json:"id"`
	Version  string    `json:"version"`
	YankedAt time.Time `json:"yankedAt"`
}

type UnpublishedResponse struct {
	ID            string    `json:"id"`
	UnpublishedAt time.Time `json:"unpublishedAt"`
}

// errorResponse is every refusal's body, and it is deliberately the relay's two-key shape
// (`internal/relay`'s errorBody, `auth.writeJSONError`'s `{"error":...}`): the three services sit
// behind one origin under §3.2, so a client cannot tell which answered and must not have to parse
// two error vocabularies.
type errorResponse struct {
	Error string `json:"error"`
}

// ---------------------------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------------------------

// RoutePrefix is where every route in §4.3 lives, and it is a path rather than an origin.
//
// This service does not know the origin it is reached at -- Caddy terminates TLS and forwards
// `/registry/v1/*` to it -- so a URL it built from `Host` would be one an attacker sets. Every URL
// in a response body is therefore root-relative, which is correct both behind the proxy and when the
// binary is addressed directly, and the client joins it against the registry URL it was configured
// with.
const RoutePrefix = "/registry/v1"

// downloadURL addresses one platform's archive.
//
// Escaped even though nothing unescaped can reach it: `validPluginID` and `validPluginVersion` admit
// only `[a-z0-9.-]` and `pluginPlatform` only a fixed vocabulary, none of which escaping changes. It
// is here so that a later caller which forgets to validate produces a wrong URL rather than a
// crafted one.
func downloadURL(pluginID, version, platform string) string {
	return RoutePrefix + "/plugins/" + url.PathEscape(pluginID) + "/versions/" +
		url.PathEscape(version) + "/download?platform=" + url.QueryEscape(platform)
}

func iconURL(pluginID string) string {
	return RoutePrefix + "/plugins/" + url.PathEscape(pluginID) + "/icon"
}

// ---------------------------------------------------------------------------------------------
// Assembling the documents
// ---------------------------------------------------------------------------------------------

// catalog turns store rows into §4.3's documents. A value rather than a package-level function set,
// so the store it reads is the one the routes were built with.
type catalog struct{ store *Store }

// page is `GET /plugins?q=&cursor=&limit=`.
//
// Two queries, not one per row: Search returns the page's plugins and LatestVersions answers for all
// of them at once. A plugin whose latest version disappeared between the two -- yanked by its owner
// in the microseconds between the statements -- is dropped from the page rather than rendered with
// an empty version, which is a row whose *Get* button has nothing to install.
func (c catalog) page(ctx context.Context, query SearchQuery) (CatalogPage, error) {
	found, err := c.store.Search(ctx, query)
	if err != nil {
		return CatalogPage{}, err
	}
	ids := make([]string, 0, len(found.Plugins))
	for _, plugin := range found.Plugins {
		ids = append(ids, plugin.ID)
	}
	latest, err := c.store.LatestVersions(ctx, ids)
	if err != nil {
		return CatalogPage{}, err
	}

	page := CatalogPage{Entries: make([]CatalogEntry, 0, len(found.Plugins)),
		NextCursor: found.NextCursor}
	for _, plugin := range found.Plugins {
		version, ok := latest[plugin.ID]
		if !ok {
			continue
		}
		page.Entries = append(page.Entries, entryOf(plugin, version))
	}
	return page, nil
}

// detail is `GET /plugins/{id}`.
//
// The version list excludes yanked releases (§4.3) and `latest` is read from the same rows rather
// than from a second query, so the two halves of one response cannot disagree about what the newest
// version is.
func (c catalog) detail(ctx context.Context, pluginID string) (CatalogDetail, error) {
	plugin, err := c.store.FindPlugin(ctx, pluginID)
	if err != nil {
		return CatalogDetail{}, err
	}
	// An unpublished plugin is absent from the catalog, and "absent" has to mean the same thing here
	// as in the list -- otherwise the detail route is an oracle for what the list hides.
	if !plugin.Published() {
		return CatalogDetail{}, ErrNotFound
	}
	versions, err := c.store.VersionsOf(ctx, pluginID, false)
	if err != nil {
		return CatalogDetail{}, err
	}
	latest, err := c.store.LatestVersions(ctx, []string{pluginID})
	if err != nil {
		return CatalogDetail{}, err
	}

	detail := CatalogDetail{
		ID:          plugin.ID,
		Publisher:   plugin.PublisherName,
		DisplayName: plugin.DisplayName,
		Description: plugin.Description,
		Versions:    make([]CatalogVersionSummary, 0, len(versions)),
	}
	if newest, ok := latest[pluginID]; ok {
		summary := latestOf(newest)
		detail.Latest = &summary
		if catalogIconKey(newest) != "" {
			detail.IconURL = iconURL(plugin.ID)
		}
	}
	for _, version := range versions {
		detail.Versions = append(detail.Versions, CatalogVersionSummary{
			Version:     version.Version,
			Engines:     CatalogEngines{Cadre: version.EnginesCadre},
			PublishedAt: version.PublishedAt.UTC(),
		})
	}
	return detail, nil
}

// version is `GET /plugins/{id}/versions/{version}`.
//
// **Answers for a yanked version, and for a version of an unpublished plugin.** Both are deliberate
// and both are the same rule: this route is how an existing install resolves the release it pinned,
// so hiding either would break a machine that installed the package before it was withdrawn. What
// yanking and unpublishing hide is the *catalog* -- the list and the detail -- which is where a new
// install would find it. §4.3 defines unpublish *as* "every version yanked, plugin hidden", and
// defines yank as leaving existing installs untouched, so the two together are exactly this.
//
// An independent review pass read this as a disclosure -- an unpublished id answers `200` where an
// unknown one answers `404`, so a caller learns the id exists. That is true and is not a defect
// here, because **this registry has no private ids**: every plugin in it is public, §4 has no
// concept of one that is not, and the byte-identical-refusal rule §4.3 states is about the *write*
// routes, where "no such plugin" and "not yours" must be one answer. If a private-package feature
// ever lands, this route is the first thing that has to change, which is why the reasoning is
// written down rather than left implicit. TestRoutesAnUnpublishedPluginsPinnedVersionStillResolves
// is the assertion.
//
// The same pass noted that `versionCacheControl` lets a shared cache hold this document for five
// minutes after a yank, so `yanked` can read `false` for a version that has just been withdrawn.
// Also true, and accepted: a client chooses *which* version to install from the catalog (sixty
// seconds), not from here, so the cost is a daemon installing a version yanked in the last five
// minutes -- and the archive of a yanked version stays downloadable forever by design, so that is
// not a state the registry was protecting against in the first place.
func (c catalog) version(ctx context.Context, pluginID, version string) (CatalogVersion, error) {
	found, err := c.store.FindVersion(ctx, pluginID, version)
	if err != nil {
		return CatalogVersion{}, err
	}
	assets, err := c.store.AssetsOf(ctx, pluginID, version)
	if err != nil {
		return CatalogVersion{}, err
	}
	document := CatalogVersion{
		ID:          found.PluginID,
		Version:     found.Version,
		Manifest:    found.Manifest,
		Assets:      make([]CatalogAsset, 0, len(assets)),
		Yanked:      found.Yanked(),
		PublishedAt: found.PublishedAt.UTC(),
	}
	for _, asset := range assets {
		document.Assets = append(document.Assets, CatalogAsset{
			Platform:  asset.Platform,
			SHA256:    asset.SHA256,
			SizeBytes: asset.SizeBytes,
			URL:       downloadURL(pluginID, version, asset.Platform),
		})
	}
	return document, nil
}

// iconKey is the object key `GET /plugins/{id}/icon` redirects to, or ErrNotFound.
//
// The *latest* version's icon rather than any version's, so the catalog row shows the art a
// publisher last shipped. A plugin that is unpublished, has no installable version, or whose latest
// version has no supported icon file are all ErrNotFound: the client uses its usual fallback.
func (c catalog) iconKey(ctx context.Context, pluginID string) (string, error) {
	plugin, err := c.store.FindPlugin(ctx, pluginID)
	if err != nil {
		return "", err
	}
	if !plugin.Published() {
		return "", ErrNotFound
	}
	latest, err := c.store.LatestVersions(ctx, []string{pluginID})
	if err != nil {
		return "", err
	}
	version, ok := latest[pluginID]
	if !ok {
		return "", ErrNotFound
	}
	key := catalogIconKey(version)
	if key == "" {
		return "", ErrNotFound
	}
	return key, nil
}

// Older releases may still record SVG icons. Only the PNG key and media type used by current
// publishes are eligible for catalog listings or object-store redirects.
func catalogIconKey(version Version) string {
	if version.IconMediaType == "image/png" &&
		version.IconObjectKey == iconObjectKey(version.PluginID, version.Version, "icon.png") {
		return version.IconObjectKey
	}
	return ""
}

func entryOf(plugin Plugin, version Version) CatalogEntry {
	entry := CatalogEntry{
		ID:          plugin.ID,
		Publisher:   plugin.PublisherName,
		DisplayName: plugin.DisplayName,
		Description: plugin.Description,
		Latest:      latestOf(version),
	}
	if catalogIconKey(version) != "" {
		entry.IconURL = iconURL(plugin.ID)
	}
	return entry
}

func latestOf(version Version) CatalogLatest {
	return CatalogLatest{
		Version:     version.Version,
		Engines:     CatalogEngines{Cadre: version.EnginesCadre},
		PublishedAt: version.PublishedAt.UTC(),
	}
}

// notFound reports whether an error is the store's "no such row", which every read above turns into
// the same 404 the authorization refusals produce.
func notFound(err error) bool { return errors.Is(err, ErrNotFound) }
