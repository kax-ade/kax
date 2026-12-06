package registry

// §4.3's ten routes, plus the anonymous schema-capabilities read (#1103).
//
//	GET    /registry/v1/schema                                    accepted manifest schema capabilities
//	GET    /registry/v1/plugins                                   search
//	GET    /registry/v1/plugins/{id}                              the plugin and its versions
//	GET    /registry/v1/plugins/{id}/versions/{version}           the manifest and its assets
//	GET    /registry/v1/plugins/{id}/versions/{version}/download   302 to a presigned GET
//	GET    /registry/v1/plugins/{id}/icon                          302 to the latest icon
//	POST   /registry/v1/publishers                                 claim a namespace
//	GET    /registry/v1/publishers/mine                            the caller's namespaces
//	PUT    /registry/v1/plugins/{id}/versions/{version}            publish an archive
//	DELETE /registry/v1/plugins/{id}/versions/{version}            yank
//	DELETE /registry/v1/plugins/{id}                               unpublish
//
// Anything else under the prefix is 404 or 405 from `http.ServeMux`'s own handling, which is what an
// unmounted path on the relay does too.
//
// # Every handler is thin, and the reason is testability rather than taste
//
// The work is in store.go (SQL), publish.go (archives) and catalog.go (documents), each of which is
// tested without an HTTP server. What is left here is the seam: read the request, hold its values to
// a grammar, ask whether this caller may, call one method, choose a status. A handler that grew a
// query would be a query no store test covers.
//
// # Three properties this file is responsible for
//
//  1. **Refusals are byte-identical** across "no such plugin" and "not yours" (§4.3). There is one
//     `writeRefusal`, and every authorization failure and every missing row lands on it. See auth.go
//     for why the authority returns a bool rather than a reason.
//  2. **No path value reaches a query or an object key unchecked.** `http.ServeMux` unescapes a
//     wildcard before `PathValue` returns it, so `%2f` arrives as a separator; `validPluginID`,
//     `validPluginVersion` and `pluginPlatform` are what refuse it, before anything else runs.
//  3. **Nothing internal reaches a response body.** A store or object-store error is logged and
//     answered as a bare 500: a driver error quotes the connection string and an S3 error document
//     echoes the presigned URL, which carries `X-Amz-Credential`. health.go makes the same promise
//     about its body for the same reason.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// ---------------------------------------------------------------------------------------------
// Cache-Control
// ---------------------------------------------------------------------------------------------

// The anonymous reads are cacheable and they do not all deserve the same answer.
//
//   - A **search result and a version list** change with every publish, yank and unpublish, and are
//     what a person is looking at while they browse. A minute is long enough to absorb a Store page
//     that re-renders and short enough that a publisher who just yanked something does not have to
//     explain why it is still listed.
//   - A **published version's document** is very nearly immutable: the manifest can never change
//     (versions are immutable, which InsertVersion enforces) and the only thing that can move is the
//     `assets` array, when a second platform's build is published for the same version. So it is
//     cacheable for materially longer, but **not** `immutable` -- claiming that would strand a
//     `darwin-arm64` asset behind every cache that saw the `linux-x64`-only answer.
//   - The two **redirects** carry a presigned URL with a deadline of its own
//     (CADRE_REGISTRY_URL_TTL). A cache holding one hands out an expired URL, which fails at the
//     object store with an error nothing in this deployment can explain. `no-store`.
//   - Everything **per-caller or refused** is `no-store`: `/publishers/mine` is the caller's own
//     namespaces and must never reach a shared cache, and a cached 404 would outlive the publish
//     that fixes it.
const (
	// HTTPReadTimeout bounds the registry's request reads, including package uploads.
	HTTPReadTimeout = 10 * time.Minute

	publishWriteTimeout = HTTPReadTimeout + time.Minute

	searchCacheControl  = "public, max-age=60"
	versionCacheControl = "public, max-age=300"
	noStore             = "no-store"
)

// ---------------------------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------------------------

// The write bucket, which is a *second* limiter and not the one the binary wraps the whole mux in.
//
// `cmd/cadre-registry` already puts `ratelimit.New` in front of everything, so the anonymous reads
// are limited -- they are cheap, but a catalog search is still a gin index probe and a page of rows,
// and nothing about being anonymous makes it free. What that global bucket cannot express is that
// **the write routes are not comparable to the reads**:
//
//   - `PUT .../versions/{version}` reads up to 256 MiB, decompresses it in memory under a 512 MiB
//     cap, hashes it and writes two objects. A hundred of those inside a global window is a hundred
//     concurrent half-gigabyte allocations; a hundred searches is nothing.
//   - `POST /publishers` claims a name from a **global, permanent** namespace. It is cheap to serve
//     and expensive to be wrong about: an unlimited caller squats the registry's whole namespace in
//     a loop, and nothing in §4.3 releases a claimed name.
//
// Both therefore stand behind their own bucket, keyed by client address like the global one, and
// checked *before* the body is read. The two DELETEs are deliberately not on it: they are cheap,
// idempotent-shaped, and already gated on ownership, so the global bucket is the right ceiling.
const (
	// DefaultWriteMax and DefaultWriteWindow are the write bucket's default policy. Ten publishes a
	// minute is far above any human release cadence and far below what a 256 MiB body makes
	// expensive.
	DefaultWriteMax    = 10
	DefaultWriteWindow = time.Minute
)

// ---------------------------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------------------------

// RoutesConfig is what the ten routes need.
type RoutesConfig struct {
	// Store and Publications are the two layers below. Both required.
	Store        *Store
	Publications *Publications
	// Verifier is `internal/auth`'s. An interface rather than *auth.Verifier so a route test can
	// inject a principal without minting Ed25519 tokens -- the seam internal/relay's route tests
	// already use.
	Verifier auth.TokenVerifier
	// Trusted admits GitHub Actions OIDC tokens on the publish route, and only there (see
	// trusted_publishing.go). Nil keeps the publish route people-only.
	Trusted *TrustedPublishing

	// WriteLimit is the publish/claim bucket. Zero takes DefaultWriteMax/DefaultWriteWindow.
	WriteLimit ratelimit.Policy
	// Trust is the proxy posture the bucket's key is derived under, and it must be the **same** value
	// the binary hands `ratelimit.New`: two limiters disagreeing about whether to read
	// `X-Forwarded-For` would put one caller in two buckets.
	Trust ratelimit.Trust
	// MaxKeys bounds the bucket's map. Zero takes ratelimit's default.
	MaxKeys int
	// Now is the limiter's clock. Nil reads the wall clock; a test moves it instead of sleeping.
	Now func() time.Time

	// Logger receives the detail that never reaches a response body. Nil discards.
	Logger *log.Logger
}

type routes struct {
	store        *Store
	publications *Publications
	catalog      catalog
	authority    authority
	trusted      *TrustedPublishing
	writeLimit   *ratelimit.Limiter
	trust        ratelimit.Trust
	logger       *log.Logger
}

// Routes builds the handler `cmd/cadre-registry` mounts at RoutePrefix.
//
// Returns an `http.Handler` over a mux carrying the **full** paths, so the binary mounts it with
// `mux.Handle(RoutePrefix+"/", routes)` and no prefix is stripped -- `http.StripPrefix` would leave
// two spellings of every path in the tree, one of which no test covers.
func Routes(config RoutesConfig) http.Handler {
	if config.Store == nil || config.Publications == nil || config.Verifier == nil {
		panic("registry.Routes: a store, a publish path and a verifier are required")
	}
	policy := config.WriteLimit
	if policy.Max <= 0 {
		policy.Max = DefaultWriteMax
	}
	if policy.Window <= 0 {
		policy.Window = DefaultWriteWindow
	}
	logger := config.Logger
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}

	r := &routes{
		store:        config.Store,
		publications: config.Publications,
		catalog:      catalog{store: config.Store},
		authority:    authority{store: config.Store},
		trusted:      config.Trusted,
		writeLimit:   ratelimit.NewLimiter(policy, config.MaxKeys, config.Now),
		trust:        config.Trust,
		logger:       logger,
	}

	mux := http.NewServeMux()
	// Go 1.22 method+wildcard patterns. A pattern with no trailing slash matches that path exactly,
	// so `GET /registry/v1/plugins` cannot swallow `/registry/v1/plugins/x`.
	mux.HandleFunc("GET "+RoutePrefix+"/schema", r.schema)
	mux.HandleFunc("GET "+RoutePrefix+"/plugins", r.search)
	mux.HandleFunc("GET "+RoutePrefix+"/plugins/{id}", r.plugin)
	mux.HandleFunc("GET "+RoutePrefix+"/plugins/{id}/versions/{version}", r.version)
	mux.HandleFunc("GET "+RoutePrefix+"/plugins/{id}/versions/{version}/download", r.download)
	mux.HandleFunc("GET "+RoutePrefix+"/plugins/{id}/icon", r.icon)

	// The four routes behind the user gate. `auth.RequireUserFrom` refuses an anonymous caller, a
	// malformed credential and a machine token with one 401 body, and answers 503 rather than 401
	// when the revocation floor cannot be read -- see internal/auth/middleware.go.
	user := func(next http.HandlerFunc) http.Handler {
		return auth.RequireUserFrom(config.Verifier, next)
	}
	mux.Handle("POST "+RoutePrefix+"/publishers", user(r.limited(r.claimPublisher)))
	mux.Handle("GET "+RoutePrefix+"/publishers/mine", user(r.myPublishers))
	// The one route a trusted-publishing token may reach. It is the user gate plus a second door
	// for an RS256 token, not a looser version of the user gate: yank and unpublish below keep
	// `user` alone, so a workflow can add versions and never withdraw them.
	mux.Handle("PUT "+RoutePrefix+"/plugins/{id}/versions/{version}", r.publisherGate(user(r.limited(r.publish)), r.limited(r.publish)))
	mux.Handle("DELETE "+RoutePrefix+"/plugins/{id}/versions/{version}", user(r.yank))
	mux.Handle("DELETE "+RoutePrefix+"/plugins/{id}", user(r.unpublish))
	return mux
}

// ---------------------------------------------------------------------------------------------
// The anonymous reads
// ---------------------------------------------------------------------------------------------

func (r *routes) schema(w http.ResponseWriter, _ *http.Request) {
	info, err := ManifestSchemaCapabilities()
	if err != nil {
		r.fail(w, "reading the manifest schema", err)
		return
	}
	r.writeJSON(w, http.StatusOK, searchCacheControl, info)
}

func (r *routes) search(w http.ResponseWriter, request *http.Request) {
	query := request.URL.Query()
	limit := 0
	if raw := strings.TrimSpace(query.Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 {
			r.writeError(w, http.StatusBadRequest, "limit must be a positive number")
			return
		}
		// Clamped rather than refused above MaxSearchLimit, which is Search's own rule: a client
		// asking for too much wants a page and not an error.
		limit = parsed
	}
	page, err := r.catalog.page(request.Context(), SearchQuery{
		Text:   query.Get("q"),
		Cursor: strings.TrimSpace(query.Get("cursor")),
		Limit:  limit,
	})
	if errors.Is(err, ErrBadCursor) {
		r.writeError(w, http.StatusBadRequest, "that cursor is not one this registry issued")
		return
	}
	if err != nil {
		r.fail(w, "searching the catalog", err)
		return
	}
	r.writeJSON(w, http.StatusOK, searchCacheControl, page)
}

func (r *routes) plugin(w http.ResponseWriter, request *http.Request) {
	id, ok := r.pluginID(w, request)
	if !ok {
		return
	}
	detail, err := r.catalog.detail(request.Context(), id)
	if notFound(err) {
		r.writeRefusal(w)
		return
	}
	if err != nil {
		r.fail(w, "reading a plugin", err)
		return
	}
	r.writeJSON(w, http.StatusOK, searchCacheControl, detail)
}

func (r *routes) version(w http.ResponseWriter, request *http.Request) {
	id, version, ok := r.pluginVersion(w, request)
	if !ok {
		return
	}
	document, err := r.catalog.version(request.Context(), id, version)
	if notFound(err) {
		r.writeRefusal(w)
		return
	}
	if err != nil {
		r.fail(w, "reading a version", err)
		return
	}
	r.writeJSON(w, http.StatusOK, versionCacheControl, document)
}

// download answers §4.3's `302` to a presigned GET.
//
// `?platform=` defaults to `any`, which is the platform a package with no native code publishes
// under. A platform that is well formed but has no archive is 404 rather than a fallback to `any`:
// the *daemon* falls back (plan 3 Task 10), because only it knows whether a package with no build
// for this platform is installable, and a server-side fallback would hand a `win32-x64` caller a
// generic archive it never asked for.
func (r *routes) download(w http.ResponseWriter, request *http.Request) {
	id, version, ok := r.pluginVersion(w, request)
	if !ok {
		return
	}
	platform := strings.TrimSpace(request.URL.Query().Get("platform"))
	if platform == "" {
		platform = "any"
	}
	if !pluginPlatform.MatchString(platform) {
		r.writeError(w, http.StatusBadRequest, "that is not a platform this registry publishes for")
		return
	}
	assets, err := r.store.AssetsOf(request.Context(), id, version)
	if err != nil {
		r.fail(w, "listing a version's assets", err)
		return
	}
	for _, asset := range assets {
		if asset.Platform != platform {
			continue
		}
		target, err := r.publications.PresignGet(asset.ObjectKey)
		if err != nil {
			r.fail(w, "signing a download", err)
			return
		}
		r.redirect(w, target)
		return
	}
	// No asset, and no version at all, are one answer: both mean there is nothing to download, and
	// a client's next step is the same.
	r.writeRefusal(w)
}

func (r *routes) icon(w http.ResponseWriter, request *http.Request) {
	id, ok := r.pluginID(w, request)
	if !ok {
		return
	}
	key, err := r.catalog.iconKey(request.Context(), id)
	if notFound(err) {
		r.writeRefusal(w)
		return
	}
	if err != nil {
		r.fail(w, "reading an icon", err)
		return
	}
	target, err := r.publications.PresignGet(key)
	if err != nil {
		r.fail(w, "signing an icon", err)
		return
	}
	r.redirect(w, target)
}

// ---------------------------------------------------------------------------------------------
// Publishers
// ---------------------------------------------------------------------------------------------

// maxClaimBody bounds `POST /publishers`. A publisher name is at most 64 characters, so anything
// past this is a client sending something other than the one-key object this route documents.
const maxClaimBody = 4 << 10

func (r *routes) claimPublisher(w http.ResponseWriter, request *http.Request) {
	principal, ok := auth.PrincipalFrom(request.Context())
	if !ok {
		// Unreachable behind the gate; answered rather than assumed, because a handler that
		// proceeded here would compare ownership against "".
		r.writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	// MaxBytesReader rather than io.LimitReader, and a second Decode rather than one.
	//
	// Both were an independent review pass's finding, and both are the same mistake: a bound that
	// is only on *what the parser reads* is not a bound on the request. `io.LimitReader` truncates
	// silently, so an oversize body is refused for the wrong reason (a JSON object cut in half) or
	// -- when the object fits and megabytes of junk follow it -- not refused at all, because
	// `Decode` stops at the end of the first value and never looks at the rest. MaxBytesReader
	// refuses the read itself, and the trailing-data check makes the documented one-key object the
	// only body this route accepts.
	decoder := json.NewDecoder(http.MaxBytesReader(w, request.Body, maxClaimBody))
	if err := decoder.Decode(&body); err != nil {
		r.refuseClaimBody(w, err, "the body must be an object with a `name`")
		return
	}
	// Reading *past* the first value is the only way to learn there is nothing past it. `io.EOF` is
	// the success case; anything else is either a second value or a body that ran into the bound.
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		r.refuseClaimBody(w, err, "the body must be one object with a `name` and nothing after it")
		return
	}
	name := strings.TrimSpace(body.Name)
	if !validPublisherName(name) {
		r.writeError(w, http.StatusBadRequest,
			"a publisher name is 1-64 lower-case letters, digits and dashes, starting with a letter "+
				"or a digit -- it becomes the prefix of every plugin id you publish")
		return
	}
	publisher, err := r.store.ClaimPublisher(request.Context(), name, principal.ID)
	if errors.Is(err, ErrPublisherTaken) {
		r.writeError(w, http.StatusConflict, "that publisher name is already claimed")
		return
	}
	if err != nil {
		r.fail(w, "claiming a publisher", err)
		return
	}
	r.writeJSON(w, http.StatusCreated, noStore, PublisherResponse{
		Name: publisher.Name, CreatedAt: publisher.CreatedAt.UTC(),
	})
}

// refuseClaimBody answers a body this route will not read: `413` when it ran into maxClaimBody,
// `400` otherwise.
//
// The two are separated because they are different instructions to the client -- "send less" and
// "send something else" -- and because a truncated body reported as a syntax error is the exact
// confusion an independent review pass found in the first version of this handler. A `nil` error
// reaching here means the second Decode read a *second* value, which is a malformed body rather
// than an oversize one.
func (r *routes) refuseClaimBody(w http.ResponseWriter, err error, message string) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		r.writeError(w, http.StatusRequestEntityTooLarge,
			"the body must be an object with a `name` and nothing else")
		return
	}
	r.writeError(w, http.StatusBadRequest, message)
}

func (r *routes) myPublishers(w http.ResponseWriter, request *http.Request) {
	principal, ok := auth.PrincipalFrom(request.Context())
	if !ok {
		r.writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	publishers, err := r.store.PublishersOf(request.Context(), principal.ID)
	if err != nil {
		r.fail(w, "listing a caller's publishers", err)
		return
	}
	// Non-nil and empty, so a caller mapping over it answers `[]` rather than `null`.
	response := make([]PublisherResponse, 0, len(publishers))
	for _, publisher := range publishers {
		response = append(response, PublisherResponse{
			Name: publisher.Name, CreatedAt: publisher.CreatedAt.UTC(),
		})
	}
	r.writeJSON(w, http.StatusOK, noStore, response)
}

// ---------------------------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------------------------

// publishContentTypes is §4.3's `application/gzip` or `application/zip`, plus the two spellings a
// real client sends for the same bytes.
//
// The declared type does **not** decide how the archive is read -- `detectArchive` reads the magic
// number, because a Content-Type is metadata the uploader chose. This check exists so that a client
// posting a form, a JSON document or an HTML page gets `415` naming the problem rather than `422`
// saying its archive is neither a tarball nor a zip. An absent Content-Type is admitted: it is what
// a plain byte stream carries, and refusing it would be stricter than the spec.
var publishContentTypes = map[string]bool{
	"":                         true,
	"application/gzip":         true,
	"application/x-gzip":       true,
	"application/zip":          true,
	"application/octet-stream": true,
}

func (r *routes) publish(w http.ResponseWriter, request *http.Request) {
	// Exactly one of the two gates admitted this request: a person (auth.RequireUserFrom) or a
	// verified GitHub workflow (publisherGate).
	principal, isPerson := auth.PrincipalFrom(request.Context())
	workflow, isWorkflow := trustedIdentityFrom(request.Context())
	if !isPerson && !isWorkflow {
		r.writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	id, version, ok := r.pluginVersion(w, request)
	if !ok {
		return
	}
	platform := strings.TrimSpace(request.URL.Query().Get("platform"))
	if platform == "" {
		platform = "any"
	}
	if !pluginPlatform.MatchString(platform) {
		r.writeError(w, http.StatusBadRequest, "that is not a platform this registry publishes for")
		return
	}
	// Content type before authorization, deliberately: it is decidable from the request alone, so
	// answering it first tells a misconfigured client what is wrong without consulting the database.
	// It discloses nothing -- the answer is the same for every id.
	if media, _, _ := strings.Cut(request.Header.Get("Content-Type"), ";"); !publishContentTypes[strings.ToLower(strings.TrimSpace(media))] {
		r.writeError(w, http.StatusUnsupportedMediaType,
			"the body must be a gzip tarball or a zip archive")
		return
	}

	// Authorization **before the body is read**, so a caller with no claim on the namespace never
	// gets to hand this process 256 MiB.
	var allowed bool
	var err error
	ownerUserID := principal.ID
	publishedBy := principal.ID
	if isWorkflow {
		ownerUserID, err = r.authority.workflowPublisherOwner(request.Context(), r.trusted, workflow, id)
		allowed = ownerUserID != ""
		publishedBy = workflow.Actor()
	} else {
		allowed, err = r.authority.mayPublish(request.Context(), principal.ID, id)
	}
	if err != nil {
		r.fail(w, "authorizing a publish", err)
		return
	}
	if !allowed {
		r.writeRefusal(w)
		return
	}

	// net/http starts the server's write deadline at the headers. An authorized upload needs
	// time to read its body, store the package, and respond.
	deadline := time.Now().Add(publishWriteTimeout)
	if err := http.NewResponseController(w).SetWriteDeadline(deadline); err != nil && !errors.Is(err, http.ErrNotSupported) {
		r.fail(w, "setting the publish write deadline", err)
		return
	}

	// The body bound, twice. MaxBytesReader is what stops the server buffering more than the limit
	// and closes the connection on a client that keeps sending; readCapped inside Publish is what
	// makes the bound a property of publishing rather than of this handler. `+1` so the reader
	// yields the one byte past the cap that lets Publish report ErrArchiveTooLarge itself, instead of
	// a truncated read that would look like a corrupt archive.
	body := http.MaxBytesReader(w, request.Body, r.publications.MaxArchiveBytes+1)
	ctx, cancel := context.WithDeadline(request.Context(), deadline)
	defer cancel()
	result, err := r.publications.Publish(ctx, PublishRequest{
		PluginID:    id,
		Version:     version,
		Platform:    platform,
		PublishedBy: publishedBy,
		Archive:     body,
		ownerUserID: ownerUserID,
	})
	switch {
	case err == nil:
	case errors.Is(err, errPublisherErased):
		r.writeRefusal(w)
		return
	case errors.Is(err, ErrArchiveTooLarge):
		r.writeError(w, http.StatusRequestEntityTooLarge, err.Error())
		return
	case errors.Is(err, ErrVersionExists):
		r.writeError(w, http.StatusConflict,
			"that version already has an archive for that platform; versions are immutable, so "+
				"publish a new one")
		return
	case errors.Is(err, ErrArchiveRefused):
		// The message is the publisher's own archive described back to them -- a field path from
		// ValidateManifest, a file the manifest names and the archive lacks, a hostile entry's
		// truncated name. Nothing in it comes from this service's configuration.
		r.writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	default:
		r.fail(w, "publishing", err)
		return
	}

	r.writeJSON(w, http.StatusCreated, noStore, PublishedResponse{
		ID:          result.Asset.PluginID,
		Version:     result.Asset.Version,
		Platform:    result.Asset.Platform,
		SHA256:      result.Asset.SHA256,
		SizeBytes:   result.Asset.SizeBytes,
		URL:         downloadURL(result.Asset.PluginID, result.Asset.Version, result.Asset.Platform),
		PublishedAt: result.Version.PublishedAt.UTC(),
	})
}

// ---------------------------------------------------------------------------------------------
// Yank and unpublish
// ---------------------------------------------------------------------------------------------

func (r *routes) yank(w http.ResponseWriter, request *http.Request) {
	principal, ok := auth.PrincipalFrom(request.Context())
	if !ok {
		r.writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	id, version, ok := r.pluginVersion(w, request)
	if !ok {
		return
	}
	if !r.administers(w, request, principal.ID, id) {
		return
	}
	yankedAt, err := r.store.Yank(request.Context(), id, version)
	if notFound(err) {
		// Also the answer for a version that is already yanked -- see auth.go on why an owner gets
		// the same refusal as a stranger.
		r.writeRefusal(w)
		return
	}
	if err != nil {
		r.fail(w, "yanking a version", err)
		return
	}
	r.writeJSON(w, http.StatusOK, noStore, YankedResponse{
		ID: id, Version: version, YankedAt: yankedAt.UTC(),
	})
}

func (r *routes) unpublish(w http.ResponseWriter, request *http.Request) {
	principal, ok := auth.PrincipalFrom(request.Context())
	if !ok {
		r.writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	id, ok := r.pluginID(w, request)
	if !ok {
		return
	}
	if !r.administers(w, request, principal.ID, id) {
		return
	}
	unpublishedAt, err := r.store.Unpublish(request.Context(), id)
	if notFound(err) {
		r.writeRefusal(w)
		return
	}
	if err != nil {
		r.fail(w, "unpublishing a plugin", err)
		return
	}
	r.writeJSON(w, http.StatusOK, noStore, UnpublishedResponse{
		ID: id, UnpublishedAt: unpublishedAt.UTC(),
	})
}

// administers runs §4.3's owner-or-admin check and writes the refusal itself, so a handler cannot
// forget to.
func (r *routes) administers(w http.ResponseWriter, request *http.Request, userID, pluginID string) bool {
	allowed, err := r.authority.mayAdminister(request.Context(), userID, pluginID)
	if err != nil {
		r.fail(w, "authorizing a withdrawal", err)
		return false
	}
	if !allowed {
		r.writeRefusal(w)
		return false
	}
	return true
}

// ---------------------------------------------------------------------------------------------
// Path values
// ---------------------------------------------------------------------------------------------

// pluginID reads and validates `{id}`, writing the refusal itself.
//
// A malformed id is `400` and not the concealed `404`, and that is not a hole: the answer is decided
// by the string alone, so it is the same for every caller and every id, and it tells a publisher who
// typed an upper-case letter what is wrong instead of sending them to look for a missing package.
// What must be indistinguishable is "exists but is not yours" from "does not exist" -- both of which
// are `404` and neither of which this function can reach.
func (r *routes) pluginID(w http.ResponseWriter, request *http.Request) (string, bool) {
	id := request.PathValue("id")
	if !validPluginID(id) {
		r.writeError(w, http.StatusBadRequest,
			"a plugin id is `name` or `publisher.name`, in lower-case letters, digits and dashes")
		return "", false
	}
	return id, true
}

func (r *routes) pluginVersion(w http.ResponseWriter, request *http.Request) (string, string, bool) {
	id, ok := r.pluginID(w, request)
	if !ok {
		return "", "", false
	}
	version := request.PathValue("version")
	if !validPluginVersion(version) {
		r.writeError(w, http.StatusBadRequest,
			"a version is semver with no build metadata and no leading zeros (1.0.0, 1.0.0-rc.1)")
		return "", "", false
	}
	return id, version, true
}

// ---------------------------------------------------------------------------------------------
// The write bucket
// ---------------------------------------------------------------------------------------------

// publisherGate routes a publish to the verifier its token belongs to.
//
// An RS256 bearer goes to trusted publishing, when it is configured; everything else -- including
// an RS256 token on a registry with no mapping -- goes to the user gate, which refuses it as it
// refuses any token cadre-api did not sign. Choosing by the unverified header is safe because both
// sides then verify in full: this picks a verifier, it never admits a request.
//
// A token that fails verification gets the user gate's 401 body, byte for byte (`{"error":
// "unauthorized"}`), with no reason attached, so the two doors cannot be told apart by probing.
func (r *routes) publisherGate(people http.Handler, workflows http.HandlerFunc) http.Handler {
	if r.trusted == nil {
		return people
	}
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		header := request.Header.Get("Authorization")
		token := strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
		if !strings.HasPrefix(header, "Bearer ") || token == "" || !r.trusted.Claims(token) {
			people.ServeHTTP(w, request)
			return
		}
		identity, err := r.trusted.Verify(token)
		if err != nil {
			r.logger.Printf("registry: refused a trusted-publishing token: %v", err)
			r.writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		workflows(w, request.WithContext(withTrustedIdentity(request.Context(), identity)))
	})
}

type trustedIdentityKey struct{}

func withTrustedIdentity(ctx context.Context, id TrustedIdentity) context.Context {
	return context.WithValue(ctx, trustedIdentityKey{}, id)
}

func trustedIdentityFrom(ctx context.Context) (TrustedIdentity, bool) {
	id, ok := ctx.Value(trustedIdentityKey{}).(TrustedIdentity)
	return id, ok
}

// limited puts the write bucket in front of a handler.
//
// Inside the auth gate rather than outside it, which is the opposite of the global limiter's
// placement and is deliberate: the gate is cheap (a signature check) and this bucket is about the
// expensive work behind it, so an anonymous flood is refused by the 401 and never touches this map
// at all. Keyed by client address like the global one, so a shared bucket across a NAT is the same
// trade `ratelimit` already documents.
func (r *routes) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		decision := r.writeLimit.Take(ratelimit.ClientIP(request, r.trust))
		if !decision.Allowed {
			seconds := int(decision.RetryAfter.Seconds())
			if seconds < 1 {
				seconds = 1
			}
			w.Header().Set("Retry-After", strconv.Itoa(seconds))
			r.writeError(w, http.StatusTooManyRequests,
				"too many writes from this address; try again in "+strconv.Itoa(seconds)+"s")
			return
		}
		next(w, request)
	}
}

// ---------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------

func (r *routes) writeJSON(w http.ResponseWriter, status int, cacheControl string, body any) {
	// Marshalled before anything is written, so a marshalling failure is still a 500 rather than a
	// truncated 200. Every shape here is a struct of strings, numbers and one json.RawMessage that
	// came out of a jsonb column, so this cannot fail in practice.
	raw, err := json.Marshal(body)
	if err != nil {
		r.fail(w, "rendering a response", err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", cacheControl)
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

// writeRefusal is **the** refusal: "no such plugin", "not yours", "no such version", "already
// yanked" and "no archive for that platform" are all this, byte for byte.
//
// One function and one message, because the property §4.3 states is about bytes rather than about
// status codes: two handlers answering 404 with different bodies satisfy "both are 404" and still
// let a caller enumerate which plugin ids exist. Every header it sets is set here too, for the same
// reason -- a `Cache-Control` that differed between the two would be the same oracle.
func (r *routes) writeRefusal(w http.ResponseWriter) {
	r.writeError(w, http.StatusNotFound, "not found")
}

func (r *routes) writeError(w http.ResponseWriter, status int, message string) {
	raw, err := json.Marshal(errorResponse{Error: message})
	if err != nil {
		// A one-key object of a string this package wrote; unreachable.
		raw = []byte(`{"error":"not found"}`)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// A refusal must not outlive the publish that fixes it, and a 429 must not be served from a
	// cache to a caller whose window has since reset.
	w.Header().Set("Cache-Control", noStore)
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

// redirect answers the two `302` routes.
//
// `http.Redirect` is not used: it writes an HTML body naming the target, which here is a presigned
// URL carrying `X-Amz-Credential` and `X-Amz-Signature`. The header is the answer; there is no body.
func (r *routes) redirect(w http.ResponseWriter, target string) {
	w.Header().Set("Location", target)
	w.Header().Set("Cache-Control", noStore)
	w.WriteHeader(http.StatusFound)
}

// fail logs the detail and answers a bare 500.
//
// The error never reaches the body -- see the file header. It never reaches the log unredacted
// either by accident: `internal/db` passes every error it returns through `redactError`, and
// `relay.S3ArchiveStorage` strips the signature out of anything the object store echoed, so what is
// printed here is already what those two packages decided was safe.
func (r *routes) fail(w http.ResponseWriter, what string, err error) {
	r.logger.Printf("registry: %s: %v", what, err)
	r.writeError(w, http.StatusInternalServerError, "internal error")
}
