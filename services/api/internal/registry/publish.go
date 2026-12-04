package registry

// Publish: take an uploaded archive, prove it is a package this registry should serve, and store
// it -- or store nothing at all.
//
// # The order is the whole design
//
// Read the body under a bound; detect the format from its bytes; unpack it in memory under a
// second bound; find and validate `manifest.json`; check it agrees with the route's `{id}` and
// `{version}`; check every file the manifest names is in the archive; check it does not contradict
// a manifest already published for this version. Only then are bytes written, and only after the
// bytes are written is a row.
//
// Every step before the write can refuse, and a refusal at any of them leaves the object store and
// the database exactly as they were -- §4.3's "a refused publish stores nothing", which
// publish_test.go asserts in both halves for every refusal rather than trusting this sentence.
//
// The two writes are ordered, and the order is recoverable in one direction only:
//
//   - Object first, row second. A row whose object is missing is a download that answers 500 to
//     every daemon that resolves it, and nothing in the schema records that the object was never
//     written -- so a failure between the two must not be able to produce one.
//   - If the row then fails, the object is deleted. An object with no row is invisible to every
//     route; it is a leak that no query can find and no sweep looks for, so it is cleaned up here,
//     at the one moment its key is still known.
//
// # What this refuses that `internal/registry/store.go` cannot
//
// InsertVersion's doc hands this path one obligation it cannot discharge itself: the store holds a
// manifest as opaque JSONB, so the only comparison available to it is byte equality, which would
// refuse a legitimate second-platform build whose manifest was merely re-serialised. Deciding
// whether two manifests describe one release means parsing them, which happens exactly once, here.
// See sameManifest.
//
// # The unpacker is the Go twin of crates/cadred/src/plugins/unpack.rs
//
// It refuses the same things for the same reasons, because a hostile entry one language rejects and
// the other accepts is a hole neither call site can see: `..`, an absolute name, a drive prefix, a
// backslash (a separator on Windows and an ordinary character on Unix, so an archive carrying one
// means two different trees on two platforms), a name that is not valid UTF-8, anything that is not
// a file or a directory, and more bytes than the caller allowed. Two differences are deliberate and
// named where they are made: this side has no filename, so detectArchive has no extension fallback;
// and this side unpacks into a map rather than onto a disk, so there is no LinkPolicy::Create --
// nothing the registry serves needs a symlink.

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// ---------------------------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------------------------

const (
	// MaxArchiveBytes is §4.3's ceiling on an uploaded body.
	//
	// Applied here as well as by the route's http.MaxBytesReader, and the duplication is the point:
	// the bound is a property of publishing, not of one HTTP handler, so a second caller (a test, a
	// future backfill) cannot reach the unpacker without it.
	MaxArchiveBytes int64 = 256 << 20

	// MaxUnpackedBytes bounds what those bytes may expand to, which is a different number: a gzip
	// of zeroes is small and a zip bomb is smaller. 512 MiB is unpack.rs's MAX_UNPACKED_BYTES, kept
	// equal on purpose -- a package this registry accepted and the daemon refused to unpack would
	// be one nobody could install.
	//
	// The cost of holding it in memory is real and is bounded by the rate limiter §4.3 puts on
	// publish rather than by a smaller cap here: unpacking to a temporary directory would trade
	// that for a disk the container does not have and a cleanup path that must survive a crash.
	MaxUnpackedBytes int64 = 512 << 20

	// MaxIconBytes keeps an icon from becoming an unbounded object-store payload. SVG is refused
	// below because the registry's public object redirect cannot guarantee a restrictive CSP for
	// every configured S3_PUBLIC_ENDPOINT.
	MaxIconBytes int = 256 << 10

	// MaxArchiveEntries bounds how many members an archive may declare, which neither byte cap
	// reaches. A zip's central directory is read whole by `zip.NewReader` before any entry is
	// decompressed, and it allocates a `zip.File` -- header, name, comment -- per record; a record
	// is ~46 bytes plus the name, so a 256 MiB upload can declare millions of them and cost
	// hundreds of megabytes of headers before `MaxUnpackedBytes` is consulted even once. A tar is
	// streamed and so has no such cliff, but a tar of a million empty files fills the same map, and
	// one number applied to both formats is easier to reason about than two postures. Raised by an
	// independent review pass.
	//
	// 4096 is far above any real package: the largest bundled one declares under 200 files, and a
	// service's hoisted `node_modules` -- the only thing here with a big file count -- is packed as
	// a directory tree, not as one entry per transitive dependency.
	MaxArchiveEntries = 4096
)

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

var (
	// ErrArchiveTooLarge is the body bound. Separate from ErrArchiveRefused because §4.3 answers
	// `413` here and `422` there, and because it is the one refusal a caller can fix by publishing
	// a smaller archive rather than a different one.
	ErrArchiveTooLarge = errors.New("that archive is larger than this registry accepts")

	// ErrArchiveRefused is every "this is not a publishable package" refusal: an unreadable
	// archive, a hostile entry, a manifest the schema rejects, a manifest that disagrees with the
	// route, a file the manifest names and the archive lacks.
	//
	// One sentinel rather than one per cause, because every caller is a handler choosing a status
	// code and they all choose the same one; the *cause* is in the message, which is written for
	// the publisher who has to fix it. Where the cause is a manifest failure the wrapped
	// *ManifestError is still reachable with errors.As, so a handler can put the failing field in
	// the body without re-parsing a sentence.
	ErrArchiveRefused = errors.New("that archive is not a publishable package")
)

func refuse(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrArchiveRefused, fmt.Sprintf(format, args...))
}

// ---------------------------------------------------------------------------------------------
// The object store seam
// ---------------------------------------------------------------------------------------------

// objectStore is what the publish path needs of an object store, and nothing else.
//
// Narrow on purpose, the way relay.ArchiveStorage is: this is the only place in the registry that
// *writes* objects, so the capability to write and to delete lives behind an interface a test can
// implement in twenty lines, and a route that wanted either would have to be handed a different
// value than the one it has.
//
// Unexported because nothing outside this package implements it except through NewS3ObjectStore --
// the adapter below, which is what the binary wires.
type objectStore interface {
	// Put writes body at key. Overwrites, as S3 does; the publish path never calls it for a key it
	// has not first established is free to write.
	Put(ctx context.Context, key string, body []byte, contentType string) error
	// PresignGet mints the URL §4.3's download and icon routes redirect to.
	PresignGet(key string) (string, error)
	// DeleteObject removes one object. Reached only from the failure path below.
	DeleteObject(ctx context.Context, key string) error
}

// S3ObjectStore adapts the relay's SigV4 signer to the seam above.
//
// §4.1: the registry *writes* objects -- unlike the relay, it has to read an archive to validate it
// -- by presigning a PUT and sending the bytes itself. That is the same presign-and-send shape
// relay.S3ArchiveStorage.DeleteObject already uses, and for the same reason: the write path then
// exercises exactly the signer a live-object-store test proves, rather than a second signing code path
// whose only oracle would be the first one.
type S3ObjectStore struct {
	storage *relay.S3ArchiveStorage
	client  *http.Client
}

var _ objectStore = (*S3ObjectStore)(nil)

// NewS3ObjectStore wraps the relay's presigner.
//
// The HTTP client carries no Timeout, deliberately, and the request's context is the whole bound
// instead: a fixed client timeout is a cap on *the whole upload*, so a 256 MiB archive over a slow
// link would be cut off at a duration nobody chose with the object half written. The relay's
// deletion client can carry one because a DELETE is a single round trip.
func NewS3ObjectStore(storage *relay.S3ArchiveStorage) *S3ObjectStore {
	if storage == nil {
		panic("registry.NewS3ObjectStore: a signer is required")
	}
	return &S3ObjectStore{storage: storage, client: &http.Client{}}
}

func (s *S3ObjectStore) Put(ctx context.Context, key string, body []byte, contentType string) error {
	// Internal: this is the registry's own write, and must not route through the public edge.
	target, err := s.storage.PresignPutInternal(key)
	if err != nil {
		return fmt.Errorf("registry: signing the write of %q: %w", key, err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, target, bytes.NewReader(body))
	if err != nil {
		// Unreachable short of a signer bug. The key is in the message and the signed URL is not:
		// its query carries a credential id.
		return fmt.Errorf("registry: building the write of %q: %w", key, err)
	}
	// Sent unsigned, which is legitimate: presignPath signs `host` alone, so a header outside
	// SignedHeaders is carried but not covered by the signature.
	request.Header.Set("Content-Type", contentType)
	request.ContentLength = int64(len(body))

	response, err := s.client.Do(request)
	if err != nil {
		// url.Error embeds the request URL, which is the signed one. Replaced rather than wrapped,
		// the rule every other message in this deployment follows.
		return fmt.Errorf("registry: writing %q: the object store could not be reached", key)
	}
	defer func() { _ = response.Body.Close() }()
	// Drained bounded, so the connection returns to the pool and an error document cannot become an
	// unbounded allocation driven by the peer.
	detail, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("registry: writing %q: the object store answered %d: %s",
		key, response.StatusCode, withoutSigningParameters(strings.TrimSpace(string(detail))))
}

// signingParameter matches a SigV4 query parameter and everything up to the next delimiter.
//
// Case-insensitive because an error document is the peer's prose, not a canonical request.
var signingParameter = regexp.MustCompile(`(?i)X-Amz-(?:Credential|Signature|Security-Token)=[^&\s"'<]*`)

// withoutSigningParameters redacts a presigned URL's credential material out of an object store's
// error document before it reaches a log line.
//
// The document is the *peer's* text, so what it contains is the peer's choice: the two lines above
// go out of their way to keep the signed URL out of the transport-error path, and then this one
// took whatever the store echoed back. An S3-compatible implementation that quotes the offending
// request -- the store's `Resource`, or an `AuthorizationQueryParametersError` naming the parameter it
// disliked -- puts `X-Amz-Credential` and `X-Amz-Signature` into an operator's log, where they last
// as long as the log does. Raised by an independent review pass.
//
// The status and the rest of the document survive, because they are the diagnostic; only the
// credential material goes.
func withoutSigningParameters(detail string) string {
	return signingParameter.ReplaceAllStringFunc(detail, func(match string) string {
		name, _, _ := strings.Cut(match, "=")
		return name + "=REDACTED"
	})
}

func (s *S3ObjectStore) PresignGet(key string) (string, error) { return s.storage.PresignGet(key) }

func (s *S3ObjectStore) DeleteObject(ctx context.Context, key string) error {
	return s.storage.DeleteObject(ctx, key)
}

// ---------------------------------------------------------------------------------------------
// The publish path
// ---------------------------------------------------------------------------------------------

// PublishRequest is one `PUT /registry/v1/plugins/{id}/versions/{version}?platform=`.
//
// The archive is a reader rather than a []byte so the byte bound is applied by the thing that reads
// it: taking a slice would mean the caller had already allocated whatever it was sent.
type PublishRequest struct {
	// PluginID and Version are the route's, not the manifest's. The manifest is checked against
	// them, which is also what makes them safe to build an object key from: an id or a version that
	// reached the key had to equal a value the emitted schema admitted.
	PluginID string
	Version  string
	// Platform is `any` or an `os-cpu` string, and is validated here rather than trusted from the
	// query string -- it is the third component of an object key.
	Platform string
	// PublishedBy identifies the person or workflow that made the request.
	PublishedBy string
	Archive     io.Reader
	ownerUserID string
}

var errPublisherErased = errors.New("registry: the publisher's owner was erased")

// PublishResult is what was stored, for the response §4.3 renders.
type PublishResult struct {
	// Version is the row as the database holds it, which for a second platform of an existing
	// version is the *first* publish's metadata: versions are immutable.
	Version Version
	Asset   Asset
}

// Publications is the publish path, over one store and one object store.
type Publications struct {
	store   *Store
	objects objectStore

	// The two bounds, as fields rather than constants, so a test can inject a small one instead of
	// building a 256 MiB fixture. Set to the constants above by NewPublications.
	MaxArchiveBytes  int64
	MaxUnpackedBytes int64
}

func NewPublications(store *Store, objects objectStore) *Publications {
	if store == nil || objects == nil {
		panic("registry.NewPublications: a store and an object store are required")
	}
	return &Publications{
		store:            store,
		objects:          objects,
		MaxArchiveBytes:  MaxArchiveBytes,
		MaxUnpackedBytes: MaxUnpackedBytes,
	}
}

// PresignGet mints the URL §4.3's download and icon routes redirect to.
//
// On Publications rather than exposing the object store itself, so the routes hold **one** seam
// rather than two -- and so that the capability a route gets is exactly "sign a read of a key I
// found in the database". A route holding the objectStore interface would also hold Put and
// DeleteObject, which nothing in §4.3's read path has any business being able to call.
func (p *Publications) PresignGet(key string) (string, error) { return p.objects.PresignGet(key) }

// pluginPlatform is `PluginPlatform`'s grammar (packages/protocol/src/plugins.ts), applied to the
// `?platform=` query value because it becomes the file name of an object key. The route validates
// it too; this is the check that cannot be forgotten by a route added later.
var pluginPlatform = regexp.MustCompile(`^(?:any|(?:win32|darwin|linux)-(?:x64|arm64))$`)

// Publish validates an archive and stores it, or stores nothing.
//
// # Errors
//
//   - ErrArchiveTooLarge -- the body is over MaxArchiveBytes (`413`).
//   - ErrArchiveRefused -- the archive is not a publishable package (`422`). Wraps a
//     *ManifestError when the manifest itself is what failed.
//   - ErrVersionExists -- this `(id, version, platform)` already has an archive (`409`). Versions
//     are immutable; a publisher who wants to change something publishes a new version.
//   - anything else -- the object store or the database failed, and the caller answers `500`.
func (p *Publications) Publish(ctx context.Context, in PublishRequest) (PublishResult, error) {
	if strings.TrimSpace(in.PluginID) == "" || strings.TrimSpace(in.Version) == "" {
		return PublishResult{}, fmt.Errorf("registry: publishing needs a plugin id and a version")
	}
	if strings.TrimSpace(in.PublishedBy) == "" {
		return PublishResult{}, fmt.Errorf("registry: publishing %s@%s needs a publisher",
			in.PluginID, in.Version)
	}
	if in.ownerUserID == "" {
		return PublishResult{}, errPublisherErased
	}
	if !pluginPlatform.MatchString(in.Platform) {
		return PublishResult{}, refuse("%q is not a platform this registry publishes for", in.Platform)
	}
	// The sort key, computed here for its *refusal* rather than for its value -- InsertVersion
	// computes it again, and this call is thrown away.
	//
	// `PluginVersion`'s grammar is open-ended where `version_sort` is not: `10000000000.0.0` and
	// `1.0.0-12345678901` are well-formed semver under 64 characters, so the route admits them, and
	// versionSort then refuses anything past componentDigits. Without this line that refusal
	// arrived from InsertVersion as a plain error, which the route's default branch turns into
	// `500 internal error` -- a publisher told nothing, an operator's log filled with a service
	// error that was really a client's input, and the archive stored and swept back out again on
	// the way. Raised by an independent review pass. It is 422 because the version is *valid* and
	// merely wider than this registry can order, which is not the same as malformed.
	if _, err := versionSort(in.Version); err != nil {
		return PublishResult{}, refuse("%q cannot be ordered by this registry: %v", in.Version, err)
	}
	// §4.2: a plugin id is prefixed by its publisher's name. The `plugin.publisher_name` foreign
	// key is written from this, so an id with no namespace has no publisher to hang off -- which is
	// a refusal rather than a foreign-key violation nobody could read.
	publisher, ok := publisherOf(in.PluginID)
	if !ok {
		return PublishResult{}, refuse("%q has no publisher namespace, so nothing can own it",
			in.PluginID)
	}

	archive, err := readCapped(in.Archive, p.MaxArchiveBytes)
	if err != nil {
		return PublishResult{}, err
	}
	kind, ok := detectArchive(archive)
	if !ok {
		return PublishResult{}, refuse(
			"the body is neither a gzip tarball nor a zip, whatever it was uploaded as")
	}
	files, err := unpackInMemory(archive, kind, p.MaxUnpackedBytes)
	if err != nil {
		return PublishResult{}, err
	}

	raw, ok := files[manifestFileName]
	if !ok {
		return PublishResult{}, refuse("there is no %s at the archive's root", manifestFileName)
	}
	if err := ValidateManifest(raw); err != nil {
		// Both wrapped: errors.Is finds the sentinel a handler branches on, errors.As finds the
		// *ManifestError whose Path names the field a publisher has to fix.
		return PublishResult{}, fmt.Errorf("%w: %w", ErrArchiveRefused, err)
	}
	manifest, err := readManifest(raw)
	if err != nil {
		return PublishResult{}, err
	}
	if manifest.ID != in.PluginID {
		return PublishResult{}, refuse("the manifest publishes %q and this is %q", manifest.ID,
			in.PluginID)
	}
	if manifest.Version != in.Version {
		return PublishResult{}, refuse("the manifest publishes version %q and this is %q",
			manifest.Version, in.Version)
	}
	if err := checkNamedFiles(manifest, files); err != nil {
		return PublishResult{}, err
	}

	icon := discoverIcon(files)
	if len(icon.body) > MaxIconBytes {
		return PublishResult{}, refuse("%s exceeds the %d-byte icon limit", icon.name, MaxIconBytes)
	}
	if icon.mediaType == "image/svg+xml" {
		return PublishResult{}, refuse("SVG icons are not accepted; publish a PNG icon instead")
	}

	tx, err := p.store.beginPublication(ctx, in.ownerUserID)
	if err != nil {
		return PublishResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	// Immutability and the cross-platform manifest check, both *before* anything is stored -- which
	// is what makes a refused re-publish leave the first publish's objects and rows untouched.
	switch existing, err := findVersion(ctx, tx, in.PluginID, in.Version); {
	case err == nil:
		if !sameManifest(existing.Manifest, raw) {
			return PublishResult{}, refuse(
				"%s@%s was published with a different manifest; a version is immutable, so a second "+
					"platform must carry the same one", in.PluginID, in.Version)
		}
		assets, err := assetsOf(ctx, tx, in.PluginID, in.Version)
		if err != nil {
			return PublishResult{}, err
		}
		for _, asset := range assets {
			if asset.Platform == in.Platform {
				return PublishResult{}, fmt.Errorf("%w: %s@%s for %s", ErrVersionExists,
					in.PluginID, in.Version, in.Platform)
			}
		}
		// The release already has whatever icon its first publish carried, and the version row is
		// immutable, so a second platform's icon would be an object no row names. Not written.
		icon = packageIcon{}
	case errors.Is(err, ErrNotFound):
	default:
		return PublishResult{}, err
	}

	// ---- Nothing above this line has stored anything. ----

	// Keys are recorded *before* the write, not after it, so a Put that fails is still cleaned up.
	// An error from an object store does not mean the object is absent -- a connection lost after
	// the store committed the upload reports a failure for an object that exists -- and a delete of
	// a key that was never written is a no-op there (S3 answers 204 or 404 and
	// relay.S3ArchiveStorage.DeleteObject reports both as success). So attempting one costs a round
	// trip on a path that has already failed, and not attempting one leaks an object nothing can
	// find. Found by an independent review pass.
	written := []string{}
	archiveKey := archiveObjectKey(in.PluginID, in.Version, in.Platform)
	written = append(written, archiveKey)
	if err := p.objects.Put(ctx, archiveKey, archive, kind.contentType()); err != nil {
		return PublishResult{}, p.discard(ctx, written, err)
	}

	iconKey := ""
	if icon.name != "" {
		iconKey = iconObjectKey(in.PluginID, in.Version, icon.name)
		written = append(written, iconKey)
		if err := p.objects.Put(ctx, iconKey, icon.body, icon.mediaType); err != nil {
			return PublishResult{}, p.discard(ctx, written, err)
		}
	}

	if _, err := upsertPlugin(ctx, tx, NewPlugin{
		ID:            in.PluginID,
		PublisherName: publisher,
		DisplayName:   manifest.Name,
		Description:   manifest.Description,
	}); err != nil {
		return PublishResult{}, p.discard(ctx, written, err)
	}

	asset := NewAsset{
		Platform:  in.Platform,
		ObjectKey: archiveKey,
		SHA256:    sha256Of(archive),
		SizeBytes: int64(len(archive)),
	}
	// ErrVersionExists can still arrive here, from a publish that raced the read above. That is the
	// backstop rather than the check: it is the database's own primary key, so it is the one answer
	// that cannot be wrong, and it arrives after the objects are written -- which is why they are
	// discarded on every error from this call and not only on an unexpected one.
	version, err := insertVersion(ctx, tx, NewVersion{
		PluginID:      in.PluginID,
		Version:       in.Version,
		Manifest:      raw,
		EnginesCadre:  manifest.Engines.Cadre,
		PublishedBy:   in.PublishedBy,
		IconObjectKey: iconKey,
		IconMediaType: icon.mediaType,
		Asset:         asset,
	})
	if err != nil {
		if !discardable(err) {
			return PublishResult{}, err
		}
		return PublishResult{}, p.discard(ctx, written, err)
	}
	if err := tx.Commit(); err != nil {
		// A lost commit response can mean the release committed. Keep its objects in that case.
		return PublishResult{}, fmt.Errorf("registry: committing publication: %w", err)
	}

	return PublishResult{Version: version, Asset: Asset{
		PluginID:  in.PluginID,
		Version:   in.Version,
		Platform:  asset.Platform,
		ObjectKey: asset.ObjectKey,
		SHA256:    asset.SHA256,
		SizeBytes: asset.SizeBytes,
	}}, nil
}

// discardable reports whether the objects written for a failed publish are this publish's to
// remove.
//
// They are, except when the failure is ErrVersionExists arriving from InsertVersion. That can only
// happen when another publish of the same `(id, version, platform)` committed between this one's
// pre-check and its insert -- so the key both of them wrote is the key the *surviving* row names,
// and deleting it would turn a losing publisher's 409 into a permanent 404 for everybody: the
// version is immutable, so no later publish could ever replace the object. Found by an independent
// review pass.
//
// What this does not fix, and cannot from here: in that same race the loser's bytes may be the ones
// left at the key, while the winner's row records the winner's digest -- so a download verifies its
// sha256 and refuses, which is a broken release rather than a silently wrong one. Closing it needs
// a conditional create (`If-None-Match: *`) or a lock taken across the object write and the row
// insert, neither of which the presigning seam offers today.
func discardable(err error) bool { return !errors.Is(err, ErrVersionExists) }

// discard removes objects written for a publish whose row then failed, and returns the failure.
//
// A deletion that itself fails is joined onto the returned error rather than swallowed: the object
// is then genuinely orphaned, and the only place that fact can still be recorded is the log line
// the caller writes. errors.Join keeps errors.Is working on the original, so a handler still sees
// ErrVersionExists.
// discardBudget bounds the detached cleanup below. Short, because it runs after the publish has
// already failed and the caller is waiting on it.
const discardBudget = 15 * time.Second

func (p *Publications) discard(ctx context.Context, keys []string, cause error) error {
	// **Detached from the request.** The commonest way to reach this function is a failure that
	// happens *because* the client went away, and `request.Context()` is already cancelled by then
	// -- so a DeleteObject on it returns instantly without issuing anything, and the bytes stay in
	// the bucket at a key no row points at. That is the one way "a refused publish stores nothing"
	// could be false, and it was: raised by an independent review pass. WithoutCancel keeps the
	// context's values (deadlines the pool reads, tracing) and drops only the cancellation.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), discardBudget)
	defer cancel()
	for _, key := range keys {
		if err := p.objects.DeleteObject(ctx, key); err != nil {
			cause = errors.Join(cause, fmt.Errorf(
				"registry: %q was stored for a publish that failed and could not be removed: %w",
				key, err))
		}
	}
	return cause
}

// publisherOf is the namespace of a plugin id: everything before the dot. `false` when there is
// none -- `PluginId` still admits a bare name (plan 1), and the registry does not.
func publisherOf(id string) (string, bool) {
	name, _, found := strings.Cut(id, ".")
	if !found || name == "" {
		return "", false
	}
	return name, true
}

func readCapped(from io.Reader, limit int64) ([]byte, error) {
	if from == nil {
		return nil, refuse("there is no archive in this request")
	}
	// limit+1, so the bound is decided by a byte that exists rather than by a read that stopped
	// exactly at the cap and might have had more behind it.
	body, err := io.ReadAll(io.LimitReader(from, limit+1))
	if err != nil {
		return nil, fmt.Errorf("registry: reading the uploaded archive: %w", err)
	}
	if int64(len(body)) > limit {
		return nil, fmt.Errorf("%w: the limit is %d bytes", ErrArchiveTooLarge, limit)
	}
	if len(body) == 0 {
		return nil, refuse("the uploaded archive is empty")
	}
	return body, nil
}

func sha256Of(body []byte) string {
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}

// ---------------------------------------------------------------------------------------------
// Object keys
// ---------------------------------------------------------------------------------------------

// §4.1's layout. The id and version reaching these have been proved equal to the manifest's, and
// the manifest was validated against `PluginId`/`PluginVersion`, neither of which admits a `/` or a
// `.` path segment; the platform is held to pluginPlatform above. So no component of a key can
// carry a separator, which is what keeps a publish from addressing another plugin's prefix.
func archiveObjectKey(pluginID, version, platform string) string {
	// `.tgz` whatever the upload's format, which is what §4.1 pins. It is a name, not a claim: the
	// daemon detects the format from the bytes (`ArchiveKind::detect` reads the magic first and the
	// extension only after), and the object's Content-Type is set from the detected format.
	return "plugins/" + pluginID + "/" + version + "/" + platform + ".tgz"
}

func iconObjectKey(pluginID, version, name string) string {
	return "plugins/" + pluginID + "/" + version + "/" + name
}

// ---------------------------------------------------------------------------------------------
// The manifest, as this path reads it
// ---------------------------------------------------------------------------------------------

const manifestFileName = "manifest.json"

// publishedManifest is the part of a manifest this path *uses*, and it is deliberately not a
// description of one.
//
// manifest_schema.go's header explains why a Go struct must not be the registry's idea of what a
// manifest is: it would be a second description of a contract authored in zod, and a second
// description drifts. This struct decides nothing -- ValidateManifest has already accepted the
// document by the time it is unmarshalled -- it reads the six values the row and the file checks
// need. A field the protocol adds later is ignored here rather than refused, which is the same
// permissiveness the schema artifact itself has.
type publishedManifest struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
	Engines     struct {
		Cadre string `json:"cadre"`
	} `json:"engines"`
	Contributions []struct {
		Kind    string  `json:"kind"`
		ID      string  `json:"id"`
		Entry   *string `json:"entry"`
		Runtime *string `json:"runtime"`
		Methods *[]struct {
			Name string `json:"name"`
		} `json:"methods"`
		Target   *string `json:"target"`
		Handler  *string `json:"handler"`
		Version  *string `json:"version"`
		Provider *struct {
			ProviderID string `json:"providerId"`
			Drivers    []struct {
				ID      string  `json:"id"`
				Kind    string  `json:"kind"`
				Enabled bool    `json:"enabled"`
				Runtime *string `json:"runtime"`
				Entry   *string `json:"entry"`
			} `json:"drivers"`
		} `json:"provider"`
	} `json:"contributions"`
	Requires map[string]string `json:"requires"`
	Skills   []struct {
		Name string `json:"name"`
	} `json:"skills"`
	Prompts []struct {
		Name string `json:"name"`
	} `json:"prompts"`
}

func readManifest(raw []byte) (publishedManifest, error) {
	var manifest publishedManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		// Unreachable: ValidateManifest parsed the same bytes. Reported rather than ignored, so a
		// future caller that reordered the two is not left with a zero-valued manifest.
		return publishedManifest{}, refuse("%s could not be read: %v", manifestFileName, err)
	}
	return manifest, nil
}

// checkNamedFiles holds the archive to the manifest, and the manifest to the daemon's load rules.
//
// The list is `crates/cadred/src/plugins/packages.rs::validate_package`'s, applied here for the
// reason the registry validates anything: a package that no daemon can load is one that must not be
// installable from the catalog. The node-service sentences are `validatePluginManifest`'s own, word
// for word, so a publisher who meets one here and again in the Plugin Store is reading one rule.
//
// The theme contribution names no file, and neither does `icon` -- which is `{ glyph, tone }`, two
// names into art the client bundles, and never a path. The icon *file* is discovered below.
func checkNamedFiles(manifest publishedManifest, files map[string][]byte) error {
	if err := checkComposition(manifest); err != nil {
		return err
	}
	var named []string
	var nativeBins []string
	services := 0
	for index, contribution := range manifest.Contributions {
		where := fmt.Sprintf("contributions[%d] (%s)", index, contribution.ID)
		switch contribution.Kind {
		// Every kind that names a frame document. A `panelSection` or a `panelView` left out is a
		// package the registry publishes and a daemon then refuses to load -- the exact mismatch
		// this function exists to prevent.
		case "editor", "widget", "panelSection", "panelView":
			if contribution.Entry != nil {
				named = append(named, *contribution.Entry)
			}
		case "agentProvider":
			if contribution.Provider != nil {
				for _, driver := range contribution.Provider.Drivers {
					if driver.Runtime != nil && *driver.Runtime == "native" && driver.Entry != nil {
						nativeBins = append(nativeBins, *driver.Entry)
					}
				}
			}
		case "service":
			services++
			if services > 1 {
				return refuse("%s: a package declares at most one service", where)
			}
			if contribution.Runtime == nil || *contribution.Runtime == "node" {
				if contribution.Entry == nil {
					return refuse("%s: a node service must name its entry under service/", where)
				}
				if contribution.Methods == nil {
					return refuse("%s: a node service must list the methods the router may admit",
						where)
				}
			}
			if contribution.Entry != nil {
				named = append(named, *contribution.Entry)
			}
		}
	}
	for _, relative := range named {
		// A map lookup, not a path join: a name that could reach outside the package cannot be
		// resolved here at all, because nothing here touches a filesystem. `PluginEntry` and
		// `PluginServiceEntry` pin the grammar in the schema that already accepted this manifest.
		if _, ok := files[relative]; !ok {
			return refuse("%s is missing from the package", relative)
		}
	}
	for _, relative := range nativeBins {
		// Platform archives carry either `bin/<name>` (macOS/Linux) or `bin/<name>.exe` (Windows).
		_, hasPosix := files[relative]
		_, hasWin := files[relative+".exe"]
		if !hasPosix && !hasWin {
			return refuse("%s is missing from the package", relative)
		}
	}
	return checkAgentFiles(manifest, files)
}

// The bounds `crates/cadred/src/plugins/packages.rs::check_agent_skills` holds a skill and a prompt
// to, held here too so the catalog never carries a package a daemon refuses.
const (
	skillFileLimit  = 64
	skillByteLimit  = 1 << 20
	promptByteLimit = 32 << 10
)

// checkAgentFiles holds `skills` and `prompts` to the daemon's load rules, sentence for sentence.
// Their files are fixed by convention (`skills/<name>/SKILL.md`, `prompts/<name>.md`), and the
// schema already pinned each name to lowercase words joined by `-`, so nothing here can name a path
// outside the package.
func checkAgentFiles(manifest publishedManifest, files map[string][]byte) error {
	seen := map[string]bool{}
	for _, skill := range manifest.Skills {
		if seen[skill.Name] {
			return refuse("skills %s: a name is used twice in this package", skill.Name)
		}
		seen[skill.Name] = true
		dir := "skills/" + skill.Name + "/"
		count, size := 0, 0
		for path, body := range files {
			if strings.HasPrefix(path, dir) {
				count++
				size += len(body)
			}
		}
		if count > skillFileLimit || size > skillByteLimit {
			return refuse("skills %s: a skill holds at most %d files and %d bytes", skill.Name,
				skillFileLimit, skillByteLimit)
		}
		body, ok := files[dir+"SKILL.md"]
		if !ok {
			return refuse("%sSKILL.md is missing from the package", dir)
		}
		if !utf8.Valid(body) {
			return refuse("%sSKILL.md is not UTF-8 text", dir)
		}
		if problem := skillProblem(string(body)); problem != "" {
			return refuse("%sSKILL.md %s", dir, problem)
		}
	}
	seen = map[string]bool{}
	for _, prompt := range manifest.Prompts {
		if seen[prompt.Name] {
			return refuse("prompts %s: a name is used twice in this package", prompt.Name)
		}
		seen[prompt.Name] = true
		path := "prompts/" + prompt.Name + ".md"
		body, ok := files[path]
		if !ok {
			return refuse("%s is missing from the package", path)
		}
		if len(body) > promptByteLimit || !utf8.Valid(body) || strings.TrimSpace(string(body)) == "" {
			return refuse("%s must be UTF-8 text, not empty, at most %d bytes", path, promptByteLimit)
		}
		// Rust's `char::is_control`: the C0 and C1 ranges and DEL, less the three a text keeps.
		if strings.ContainsFunc(string(body), func(r rune) bool {
			return (r < 0x20 || (r >= 0x7f && r <= 0x9f)) && r != '\n' && r != '\t' && r != '\r'
		}) {
			return refuse("%s may not hold control characters", path)
		}
	}
	return nil
}

// skillFields is the front matter a plugin skill may carry: the Agent Skills standard's descriptive
// fields. Anything else -- `hooks`, `allowed-tools` and the rest of Claude's extensions -- can run a
// command or approve a tool around CADRE, so it is refused rather than passed on.
var skillFields = []string{"name", "description", "license", "compatibility", "metadata"}

// skillProblem is `packages.rs::skill_problem`, sentence for sentence: what is wrong with a
// `SKILL.md`, or "" when nothing is. Front matter is a `---` line, top-level `key:` lines (an
// indented line belongs to the key above it), and a closing `---` line.
//
// Stricter than a YAML reader where the two could differ, as the Rust side explains: LF and CRLF
// are the only line breaks, and the closing line is exactly `---`.
func skillProblem(text string) string {
	if strings.Contains(text, "!`") {
		return "may not run a shell command (!`)"
	}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	if strings.ContainsAny(text, "\r\u0085\u2028\u2029") {
		return "may break lines only with LF or CRLF"
	}
	lines := strings.Split(text, "\n")
	if lines[0] != "---" {
		return "must open with front matter carrying a description"
	}
	described := false
	for _, line := range lines[1:] {
		if line == "---" {
			if !described {
				return "must open with front matter carrying a description"
			}
			return ""
		}
		if line == "" || line[0] == ' ' || line[0] == '\t' || line[0] == '#' {
			continue
		}
		key, value, _ := strings.Cut(line, ":")
		key = strings.TrimSpace(key)
		if !slices.Contains(skillFields, key) {
			return fmt.Sprintf("front matter may hold only %s, not %s",
				strings.Join(skillFields, ", "), key)
		}
		if key == "description" && strings.TrimSpace(value) != "" {
			described = true
		}
	}
	return "must open with front matter carrying a description"
}

// ownedBy is the daemon's `extensions::owned_by`: a point is `<plugin id>.<one segment>`.
func ownedBy(name, pluginID string) bool {
	rest, ok := strings.CutPrefix(name, pluginID+".")
	return ok && rest != "" && !strings.Contains(rest, ".")
}

// agentProviderRangeAdmits matches `contractRangeAdmits` in `plugins.ts` and
// `agent_provider_range_admits` in `packages.rs` for `cadre.agentProvider` 1.0.0.
func agentProviderRangeAdmits(rangeText string) bool {
	parseTriple := func(text string) (uint64, uint64, uint64, bool) {
		parts := strings.Split(text, ".")
		if len(parts) != 3 {
			return 0, 0, 0, false
		}
		var nums [3]uint64
		for i, part := range parts {
			if len(part) == 0 || len(part) > 15 {
				return 0, 0, 0, false
			}
			var n uint64
			for j := 0; j < len(part); j++ {
				if part[j] < '0' || part[j] > '9' {
					return 0, 0, 0, false
				}
				n = n*10 + uint64(part[j]-'0')
			}
			nums[i] = n
		}
		return nums[0], nums[1], nums[2], true
	}
	cmp := func(a0, a1, a2, b0, b1, b2 uint64) int {
		if a0 != b0 {
			if a0 < b0 {
				return -1
			}
			return 1
		}
		if a1 != b1 {
			if a1 < b1 {
				return -1
			}
			return 1
		}
		if a2 != b2 {
			if a2 < b2 {
				return -1
			}
			return 1
		}
		return 0
	}
	trimmed := strings.TrimSpace(rangeText)
	if rest, ok := strings.CutPrefix(trimmed, "^"); ok {
		maj, min, pat, ok := parseTriple(rest)
		if !ok {
			return false
		}
		var cMaj, cMin, cPat uint64
		switch {
		case maj > 0:
			cMaj = maj + 1
		case min > 0:
			cMin = min + 1
		default:
			cPat = pat + 1
		}
		return cmp(1, 0, 0, maj, min, pat) >= 0 && cmp(1, 0, 0, cMaj, cMin, cPat) < 0
	}
	if rest, ok := strings.CutPrefix(trimmed, ">="); ok {
		maj, min, pat, ok := parseTriple(rest)
		return ok && cmp(1, 0, 0, maj, min, pat) >= 0
	}
	return false
}

// nativeDriverEntry mirrors ProviderDriverEntry in packages/protocol/src/providers.ts and
// is_native_driver_entry in crates/cadred/src/plugins/packages.rs (`bin/<single-safe-segment>`).
var nativeDriverEntry = regexp.MustCompile(`^bin/[A-Za-z0-9._-]+$`)

func isNativeDriverEntry(entry string) bool {
	if !nativeDriverEntry.MatchString(entry) {
		return false
	}
	name := strings.TrimPrefix(entry, "bin/")
	return name != "." && name != ".."
}

// semverRange is the grammar Rust's `semver::VersionReq` accepts: comma-separated comparators,
// each an optional operator and a partial version whose missing or wildcard parts are `*`/`x`/`X`,
// or a bare `*`. Held here so a range the daemon would refuse is refused at publish instead.
var semverRange = regexp.MustCompile(`^\s*(?:\*|(?:=|>=|<=|>|<|~|\^)?\s*(?:0|[1-9]\d*|[*xX])(?:\.(?:0|[1-9]\d*|[*xX])(?:\.(?:0|[1-9]\d*|[*xX])(?:-[0-9A-Za-z.-]+)?)?)?)(?:\s*,\s*(?:\*|(?:=|>=|<=|>|<|~|\^)?\s*(?:0|[1-9]\d*|[*xX])(?:\.(?:0|[1-9]\d*|[*xX])(?:\.(?:0|[1-9]\d*|[*xX])(?:-[0-9A-Za-z.-]+)?)?)?))*\s*$`)

// checkComposition holds `requires`, extension points and extensions to the daemon's load rules
// (`crates/cadred/src/plugins/packages.rs::check_package`), sentence for sentence, so a package the
// catalog accepts is one a daemon will load.
func checkComposition(manifest publishedManifest) error {
	for id, rangeText := range manifest.Requires {
		if id == manifest.ID || !pluginID.MatchString(id) {
			return refuse("requires %q is not another plugin's id", id)
		}
		if !semverRange.MatchString(rangeText) {
			return refuse("requires %q: %q is not a semver range", id, rangeText)
		}
	}
	var methods []string
	for _, contribution := range manifest.Contributions {
		if contribution.Kind == "service" && contribution.Methods != nil {
			for _, method := range *contribution.Methods {
				methods = append(methods, method.Name)
			}
		}
	}
	providers := 0
	for index, contribution := range manifest.Contributions {
		where := fmt.Sprintf("contributions[%d] (%s)", index, contribution.ID)
		switch contribution.Kind {
		case "agentProvider":
			providers++
			if providers > 1 {
				return refuse("a package provides at most one agentProvider")
			}
			if contribution.Provider == nil {
				return refuse("%s: missing provider descriptor", where)
			}
			providerID := contribution.Provider.ProviderID
			isBuiltin := slices.Contains([]string{"claude", "codex", "gemini"}, providerID)
			if isBuiltin {
				if manifest.ID != "cadre."+providerID {
					return refuse("%s: the built-in provider %s can only be declared by cadre.%s", where, providerID, providerID)
				}
			} else if !strings.HasPrefix(providerID, manifest.ID+".") {
				return refuse("%s: a provider id must be namespaced under its plugin, as %s.<name>", where, manifest.ID)
			}
			if contribution.Version == nil || !agentProviderRangeAdmits(*contribution.Version) {
				version := ""
				if contribution.Version != nil {
					version = *contribution.Version
				}
				return refuse("%s: %s does not admit cadre.agentProvider 1.0.0", where, version)
			}
			for _, driver := range contribution.Provider.Drivers {
				runtime := "daemon"
				if driver.Runtime != nil {
					runtime = *driver.Runtime
				}
				if runtime == "native" {
					if driver.Entry == nil {
						return refuse("%s: native driver %q must name its entry under bin/", where, driver.ID)
					}
					if !isNativeDriverEntry(*driver.Entry) {
						return refuse("%s: native driver %q entry %q is not a valid path under bin/", where, driver.ID, *driver.Entry)
					}
				} else {
					if driver.Entry != nil {
						return refuse("%s: daemon driver %q must not name a native entry", where, driver.ID)
					}
					if !isBuiltin && driver.Kind == "session" && driver.Enabled {
						return refuse("%s: third-party session driver %q must use runtime \"native\"", where, driver.ID)
					}
				}
			}
		case "extensionPoint":
			if !ownedBy(contribution.ID, manifest.ID) {
				return refuse("%s: an extension point must be named under %s", where, manifest.ID)
			}
		case "extension":
			if contribution.Version == nil || !semverRange.MatchString(*contribution.Version) {
				version := ""
				if contribution.Version != nil {
					version = *contribution.Version
				}
				return refuse("%s: %q is not a semver range", where, version)
			}
			if contribution.Target != nil && ownedBy(*contribution.Target, manifest.ID) {
				return refuse("%s: a plugin cannot extend its own point %s", where, *contribution.Target)
			}
			if contribution.Handler == nil || !slices.Contains(methods, *contribution.Handler) {
				handler := ""
				if contribution.Handler != nil {
					handler = *contribution.Handler
				}
				return refuse("%s: handler %q is not a method of this package's service", where, handler)
			}
		}
	}
	return nil
}

// sameManifest reports whether two manifests describe one release.
//
// **Parsed, never byte-compared.** The store's InsertVersion doc states the obligation and the
// reason: the second platform's archive is a separate build, so its manifest may have been
// re-serialised with different key order, indentation or escaping, and refusing that would refuse a
// legitimate publish. It is also not even the same bytes on the way back -- the stored copy has been
// through JSONB, which reorders keys and drops whitespace by itself.
//
// So both sides are unmarshalled into `any` and compared structurally. That comparison is stable
// because it is the same transform applied to both: object key order, whitespace, escaping and a
// duplicate key's resolution all normalise, and nothing else does. Two documents compare equal here
// only if they would compare equal to any JSON reader -- with one nameable exception, numbers
// beyond float64's exact range, which `encoding/json` widens on both sides identically and which no
// field of a manifest carries.
func sameManifest(stored, incoming []byte) bool {
	var a, b any
	if err := json.Unmarshal(stored, &a); err != nil {
		return false
	}
	if err := json.Unmarshal(incoming, &b); err != nil {
		return false
	}
	return reflect.DeepEqual(a, b)
}

// ---------------------------------------------------------------------------------------------
// The icon
// ---------------------------------------------------------------------------------------------

type packageIcon struct {
	name      string
	mediaType string
	body      []byte
}

// discoverIcon finds the icon file at the package root, or reports none.
//
// **Discovered, not declared**: a manifest's `icon` is `{ glyph, tone }` and names no file, so the
// only way a package can have an icon is by shipping one -- which also means a manifest cannot claim
// a file that is not there. `icon.svg` before `icon.png`, the order
// `packages.rs::discovered_icon_file` probes in, so the daemon and the registry pick the same file
// out of a package carrying both.
func discoverIcon(files map[string][]byte) packageIcon {
	for _, candidate := range []packageIcon{
		{name: "icon.svg", mediaType: "image/svg+xml"},
		{name: "icon.png", mediaType: "image/png"},
	} {
		if body, ok := files[candidate.name]; ok && len(body) > 0 {
			candidate.body = body
			return candidate
		}
	}
	return packageIcon{}
}

// ---------------------------------------------------------------------------------------------
// The unpacker -- the Go twin of crates/cadred/src/plugins/unpack.rs
// ---------------------------------------------------------------------------------------------

type archiveKind int

const (
	archiveTarGz archiveKind = iota + 1
	archiveZip
)

func (k archiveKind) contentType() string {
	if k == archiveZip {
		return "application/zip"
	}
	return "application/gzip"
}

// detectArchive reads what the bytes are.
//
// The bytes and *only* the bytes: ArchiveKind::detect falls back to the file extension, and this
// side has no file name to fall back to -- the upload's Content-Type is metadata the caller chose,
// while these two magic numbers are what the decoder has to parse. So a body declared
// `application/zip` whose bytes are gzip is read as a tarball, which is the same precedence the
// daemon applies when the two disagree.
func detectArchive(head []byte) (archiveKind, bool) {
	switch {
	case len(head) >= 2 && head[0] == 0x1f && head[1] == 0x8b:
		return archiveTarGz, true
	case len(head) >= 2 && head[0] == 'P' && head[1] == 'K':
		return archiveZip, true
	}
	return 0, false
}

// unpackInMemory reads every file out of an archive, refusing anything that could not be a package.
//
// Returns the files by their `/`-separated path relative to the archive root. Directory entries
// produce nothing: this side has no filesystem to create them on, and every consumer addresses a
// file by its whole path.
func unpackInMemory(raw []byte, kind archiveKind, cap int64) (map[string][]byte, error) {
	if kind == archiveZip {
		return unpackZip(raw, cap)
	}
	return unpackTarGz(raw, cap)
}

// errOverCap is cappedReader's refusal, mapped to overCap by whoever was reading through it.
var errOverCap = errors.New("registry: the decompressed stream is over the cap")

// cappedReader bounds what a decompressor may *produce*, as opposed to what it hands back.
//
// The per-entry accounting below counts file bodies, which is what unpack.rs counts -- and file
// bodies are not the whole of what a gzip stream can expand to. An archive of nothing but tar
// headers (512 bytes each, no content) expands without limit while `written` stays at zero, and
// every one of those headers becomes a map key held in memory. So the cap is applied to the gzip
// output itself, which bounds headers, padding, PAX records and bodies together. Found by an
// independent review pass.
//
// The consequence for symmetry with the daemon, stated rather than left to be discovered: this
// counts a few hundred bytes of framing that unpack.rs does not, so an archive within that distance
// of the cap is refused here and accepted there. At 512 MiB against packages measured in megabytes
// that is not a case; refusing slightly early is in any event the safe direction, since the archive
// is refused rather than the install broken.
//
// The budget is cap+1 so that a stream of exactly cap bytes still reaches its EOF: the reader must
// be able to answer one read past the last byte.
type cappedReader struct {
	from      io.Reader
	remaining int64
}

func (c *cappedReader) Read(p []byte) (int, error) {
	if c.remaining <= 0 {
		return 0, errOverCap
	}
	if int64(len(p)) > c.remaining {
		p = p[:c.remaining]
	}
	n, err := c.from.Read(p)
	c.remaining -= int64(n)
	return n, err
}

func unpackTarGz(raw []byte, cap int64) (map[string][]byte, error) {
	decompressed, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, refuse("the archive could not be read: %v", err)
	}
	defer func() { _ = decompressed.Close() }()

	reader := tar.NewReader(&cappedReader{from: decompressed, remaining: cap + 1})
	files := map[string][]byte{}
	seenNames := map[string]string{}
	var written int64
	var entryCount int
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return files, nil
		}
		if errors.Is(err, errOverCap) {
			return nil, overCap(cap)
		}
		if err != nil {
			return nil, refuse("the archive could not be read: %v", err)
		}
		// Counted per header rather than per stored file, so a tar of a million directories is
		// bounded too. See MaxArchiveEntries.
		entryCount++
		if entryCount > MaxArchiveEntries {
			return nil, refuse("the archive declares more than %d entries", MaxArchiveEntries)
		}
		name := header.Name
		switch header.Typeflag {
		case tar.TypeReg, tar.TypeDir:
		default:
			// A symlink, a hard link, a device node and a FIFO are all ways to reach a file the
			// archive does not contain, and a package needs none of them.
			return nil, refuse(`"%s" is %s, and a package holds only files and directories`,
				safeName(name), describeTarEntry(header.Typeflag))
		}
		relative, err := entryPath(name)
		if err != nil {
			return nil, err
		}
		if previous, exists := seenNames[strings.ToLower(relative)]; exists {
			return nil, refuse(`archive entries %q and %q collide`, safeName(previous), safeName(name))
		}
		seenNames[strings.ToLower(relative)] = name
		if header.Typeflag == tar.TypeDir {
			continue
		}
		remaining := cap - written
		// The declared size is checked first, so a bomb is refused before it is decompressed, and
		// what the decompressor actually produced is checked below -- unpack.rs's two-sided count.
		if header.Size > remaining {
			return nil, overCap(cap)
		}
		body, err := readEntry(reader, remaining, name)
		if errors.Is(err, errOverCap) {
			return nil, overCap(cap)
		}
		if err != nil {
			return nil, err
		}
		if int64(len(body)) > remaining {
			return nil, overCap(cap)
		}
		written += int64(len(body))
		files[relative] = body
	}
}

func unpackZip(raw []byte, cap int64) (map[string][]byte, error) {
	archive, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return nil, refuse("the archive could not be read: %v", err)
	}
	if len(archive.File) > MaxArchiveEntries {
		return nil, refuse("the archive declares %d entries, and the limit is %d",
			len(archive.File), MaxArchiveEntries)
	}

	files := map[string][]byte{}
	seen := map[string]string{}
	var written int64
	for _, entry := range archive.File {
		name := entry.Name
		mode := entry.Mode()
		// `Mode` decodes the external attributes a Unix creator wrote, which is where a zip keeps
		// the symlink bit -- the same field unpack.rs reads through `unix_mode`.
		if irregular := mode & (fs.ModeSymlink | fs.ModeDevice | fs.ModeNamedPipe |
			fs.ModeSocket | fs.ModeCharDevice | fs.ModeIrregular); irregular != 0 {
			return nil, refuse(`"%s" is %s, and a package holds only files and directories`,
				safeName(name), describeZipMode(irregular))
		}
		relative, err := entryPath(name)
		if err != nil {
			return nil, err
		}
		if previous, exists := seen[strings.ToLower(relative)]; exists {
			return nil, refuse(`archive entries %q and %q collide`, safeName(previous), safeName(name))
		}
		seen[strings.ToLower(relative)] = name
		if entry.FileInfo().IsDir() {
			continue
		}
		remaining := cap - written
		if entry.UncompressedSize64 > uint64(remaining) {
			return nil, overCap(cap)
		}
		opened, err := entry.Open()
		if err != nil {
			return nil, refuse(`"%s" could not be read: %v`, safeName(name), err)
		}
		body, err := readEntry(opened, remaining, name)
		_ = opened.Close()
		if err != nil {
			return nil, err
		}
		if int64(len(body)) > remaining {
			return nil, overCap(cap)
		}
		written += int64(len(body))
		files[relative] = body
	}
	return files, nil
}

// readEntry reads one member, refusing rather than overrunning what is left of the cap. Reads
// remaining+1 so an entry that exactly fills the cap is kept and one byte more is caught -- the
// caller compares the length.
func readEntry(from io.Reader, remaining int64, name string) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(from, remaining+1))
	if err != nil {
		if errors.Is(err, errOverCap) {
			// The stream cap fired inside the body read; the caller turns this into overCap.
			return nil, err
		}
		return nil, refuse(`"%s" could not be read: %v`, safeName(name), err)
	}
	return body, nil
}

// entryPath is the entry's path relative to the package root, or a refusal naming it.
//
// unpack.rs's `inside`, transcribed:
//
//   - a backslash anywhere is refused, because it is a separator on Windows and an ordinary
//     character on Unix, so one archive would mean two trees;
//   - `..` is refused wherever it appears, `.` is dropped (`./x` is how GNU tar spells a name in the
//     archive root);
//   - a leading `/` and a `C:` drive prefix are refused as the absolute names they are.
//
// Two differences from the Rust, both making this side no more permissive: the drive prefix is
// matched by this function rather than by the host's path parser, so it is refused on Linux too
// (`Path::components` reads `C:` as an ordinary directory name there, and unpack.rs refuses that
// spelling only on Windows); and the name must be valid UTF-8, which the Rust checks for tar and
// gets for free in a zip.
//
// A name with no ordinary component left -- `./`, or `/` -- is refused rather than treated as the
// root, which is `inside` returning None. It is the one refusal here that is arguably too strict for
// both languages, since `tar -c .` emits exactly such an entry; kept identical rather than fixed on
// one side, because an archive this registry accepted and the daemon refused would be a package
// nobody could install.
func entryPath(name string) (string, error) {
	if !utf8.ValidString(name) {
		// The name is not echoed: it is not printable, and it reaches a response body and a log.
		return "", refuse("an archive entry's name is not valid UTF-8")
	}
	if strings.ContainsRune(name, '\\') || strings.HasPrefix(name, "/") || hasDrivePrefix(name) {
		return "", escapes(name)
	}
	var kept []string
	for _, part := range strings.Split(name, "/") {
		switch part {
		case "", ".":
			continue
		case "..":
			return "", escapes(name)
		}
		kept = append(kept, part)
	}
	if len(kept) == 0 {
		return "", escapes(name)
	}
	return strings.Join(kept, "/"), nil
}

func hasDrivePrefix(name string) bool {
	return len(name) >= 2 && name[1] == ':' &&
		(name[0] >= 'a' && name[0] <= 'z' || name[0] >= 'A' && name[0] <= 'Z')
}

func escapes(name string) error {
	return refuse(`"%s": an archive entry may not name a path outside the package`, safeName(name))
}

func overCap(cap int64) error {
	return refuse("the archive unpacks to more than the %d bytes allowed", cap)
}

// safeName bounds what an entry name may contribute to a message: the name is the publisher's
// bytes, and the message goes into a response body and into this service's logs.
//
// Cut by walking the string rather than by `[]rune(name)[:limit]`, which would materialise a
// four-bytes-per-rune copy of *the whole name* before throwing almost all of it away -- a name is
// drawn from the decompressed stream, so that is an allocation the uploader chooses the size of.
// Found by an independent review pass. The walk cuts on a rune boundary for the same reason the
// rune conversion did: a multi-byte character split at the cut becomes replacement bytes in a
// response body.
func safeName(name string) string {
	const limit = 200
	if len(name) <= limit {
		// Bytes, so this is a cheap pre-test: a string of at most `limit` bytes is at most `limit`
		// runes.
		return name
	}
	count := 0
	for at := range name {
		if count == limit {
			return name[:at] + "..."
		}
		count++
	}
	return name
}

func describeTarEntry(flag byte) string {
	switch flag {
	case tar.TypeSymlink:
		return "a symlink"
	case tar.TypeLink:
		return "a hard link"
	case tar.TypeChar, tar.TypeBlock:
		return "a device node"
	case tar.TypeFifo:
		return "a FIFO"
	default:
		return "not a file or a directory"
	}
}

func describeZipMode(mode fs.FileMode) string {
	switch {
	case mode&fs.ModeSymlink != 0:
		return "a symlink"
	case mode&(fs.ModeDevice|fs.ModeCharDevice) != 0:
		return "a device node"
	case mode&fs.ModeNamedPipe != 0:
		return "a FIFO"
	case mode&fs.ModeSocket != 0:
		return "a socket"
	default:
		return "not a file or a directory"
	}
}
