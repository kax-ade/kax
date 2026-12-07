package relay

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The archive plane's object store seam, ported from `packages/relay/src/archive/s3.ts`.
//
// # The relay never handles payload bytes
//
// Nothing in this file reads or writes a chunk. It mints *presigned URLs* and hands them to the
// caller, who talks to the object store directly. That is the property the whole archive design
// rests on -- the relay stores ciphertext addresses, never ciphertext -- and it is why the
// interface below has no Put and no Get, only two functions that return strings.
//
// # Why there is no S3 SDK here
//
// A dependency was available for this and was not taken. Query-string SigV4 is a *generator*: its
// inputs are this service's own configuration (bucket, region, credentials) and an object key this
// service computed, never a peer's bytes, and its output is checked by the object store rather
// than trusted by it. That is the opposite of the argument go.mod makes for `coder/websocket`,
// where the inputs are an unauthenticated peer's frames and the code is a parser. What the SDK
// would have bought is 15 modules on go.sum to build a string this file builds in 60 lines; what
// it would have cost is the ability to say what this binary links.
//
// The correctness is not asserted on that reasoning. Checking this signer against a second signer
// written by the same author proves nothing, so the oracle is a **real object store**:
// `TestPresignedURLsRoundTripThroughRealObjectStorage` creates a throwaway bucket, PUTs bytes
// through a minted URL and GETs them back, all with signatures this file produced. A signature this
// file gets wrong fails there rather than at an operator's restore.

// ChunkObjectKeyInput is everything a chunk's address is derived from.
type ChunkObjectKeyInput struct {
	WorkspaceID string
	SessionID   string
	KeyID       int
	Index       int
	// FenceEpoch is the fence epoch of the writer the relay admitted this registration from. Nil
	// only where no fence resolves (see checkWriterLease's two fail-open paths), which keeps the
	// pre-F1 key shape for archives that have no writer lease to be superseded by.
	FenceEpoch *int
	// Projection addresses a portable-transcript revision rather than a chunk: Index is then the
	// revision. A distinct `p` prefix, so the two families can never name one object, and so the
	// orphan audit can tell them apart from the key alone.
	Projection bool
}

// ArchiveStorage is the object store as the archive routes see it.
//
// Deliberately narrower than `s3.ts`'s interface: `deleteObject`, `listObjects` and `getObject`
// are absent on purpose (#169 §D Q7), so nothing reachable through this seam can read or destroy
// bucket payloads.
type ArchiveStorage interface {
	// PresignPut mints a URL a writer may PUT one object to, valid for URLTTLSeconds.
	PresignPut(objectKey string) (string, error)
	// PresignGet mints a URL a reader may GET one object from, valid for URLTTLSeconds.
	PresignGet(objectKey string) (string, error)
	// URLTTLSeconds is how long a minted URL lives, reported to the caller so it can plan.
	URLTTLSeconds() int
	// ObjectKeyFor builds the canonical address of a chunk.
	ObjectKeyFor(in ChunkObjectKeyInput) string
}

// PresignGetOptions customizes a presigned GET minted for `/archives/{id}/contents` (#169 §D Q3).
type PresignGetOptions struct {
	// TTLSeconds overrides the storage's default TTL when > 0 (used to enforce the lowered raw
	// presigned-GET ceiling).
	TTLSeconds int
	// ResponseCacheControl sets S3's `response-cache-control` query override when non-empty.
	ResponseCacheControl string
}

// archiveRawPresigner is an optional capability implemented by S3ArchiveStorage to mint GET URLs
// with a lowered raw TTL ceiling and `response-cache-control` without widening ArchiveStorage for
// every test mock.
type archiveRawPresigner interface {
	PresignGetWithOptions(objectKey string, opts PresignGetOptions) (string, int, error)
	RawURLTTLSeconds() int
}

// archiveSSEHeaders is an optional capability implemented by S3ArchiveStorage when SSE-S3 or
// SSE-KMS headers are signed into presigned PUTs (#169 §D Q2).
type archiveSSEHeaders interface {
	PutHeaders() map[string]string
}

// chunkObjectKey is the one place a chunk's object key is spelled.
//
// # The epoch segment is a security fix, not a namespacing convenience
//
// A presigned PUT stays valid for its whole TTL whatever the writer lease does afterwards. Without
// the epoch, a superseded writer and the current holder computed the *same* key for
// `(sessionId, keyId, index)`, so the loser's late upload landed on exactly the object the winner's
// confirmed row points at. Refusing the loser's `confirm` does not undo an object write, and the
// relay never reads ciphertext, so the corruption would surface only at restore. With the epoch the
// loser addresses `…-e1-0.bin` while the holder owns `…-e2-0.bin` and the two cannot collide.
//
// The no-epoch shape is kept rather than back-filled with a zero: archives that predate F1, and
// those whose lease check fails open, already have objects at the old address, and a key shape that
// changed underneath them would leave uploaded ciphertext unaddressable. Reads never recompute a
// key -- they use `ArchiveChunk.objectKey` from the row -- which is what makes both shapes readable
// at once.
func chunkObjectKey(in ChunkObjectKeyInput) string {
	epoch := ""
	if in.FenceEpoch != nil {
		epoch = "e" + strconv.Itoa(*in.FenceEpoch) + "-"
	}
	family := ""
	if in.Projection {
		family = "p"
	}
	return "ws/" + in.WorkspaceID + "/sess/" + in.SessionID + "/" + family +
		strconv.Itoa(in.KeyID) + "-" + epoch + strconv.Itoa(in.Index) + ".bin"
}

// ArchiveS3Config is `ArchiveS3Config` from s3.ts, plus an injectable clock.
type ArchiveS3Config struct {
	// Endpoint is the base URL of the object store (`http://garage:3900`). Empty means AWS S3
	// proper, addressed as `https://s3.<region>.amazonaws.com`.
	Endpoint string
	// PublicEndpoint is the origin a *client* reaches the object store at (`https://relay.example.com`,
	// fronted by an edge that forwards `/<bucket>/*` to Endpoint unchanged). Empty means Endpoint.
	//
	// It only changes URLs this process hands to someone else -- PresignGet and PresignPut. Every
	// request this process sends itself (PresignPutInternal, DeleteObject, ListObjects) keeps
	// Endpoint. SigV4 signs the Host and the path, so a URL cannot be minted for one origin and
	// rewritten to another afterwards; it has to be signed for the one the client will dial, which
	// is also why this must be a bare origin: a path prefix here would be a path the edge rewrites
	// and the signature covers.
	PublicEndpoint  string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	Bucket          string
	URLTTLSeconds   int
	// RawURLTTLSeconds is the presigned GET TTL for `raw` (plaintext) archive chunks (#169
	// decision 2). Capped at maxRawPresignTTLSeconds (300s). Zero defaults to
	// min(URLTTLSeconds, DefaultArchiveRawURLTTL).
	RawURLTTLSeconds int
	// SSEAlgorithm enables server-side encryption headers on presigned PUTs (`AES256` or
	// `aws:kms`, #169 §D Q2). Empty disables SSE headers (e.g. for Garage in local compose).
	SSEAlgorithm string
	// SSEKMSKeyID optionally names the KMS key when SSEAlgorithm == "aws:kms".
	SSEKMSKeyID string
	// Now defaults to time.Now. A signature is a function of the minute it was made in, so a test
	// that cannot fix the clock can only assert that a URL "looks signed".
	Now func() time.Time
}

// S3ArchiveStorage presigns against one bucket. Safe for concurrent use: every field is read-only
// after construction and nothing is cached.
//
// Path style is forced, exactly as `s3.ts` sets `forcePathStyle: true`. Virtual-host addressing
// (`https://<bucket>.<host>/`) needs DNS per bucket, which the bundled Garage in the compose stack does not have,
// and a signature computed for one addressing style does not verify under the other.
type S3ArchiveStorage struct {
	cfg ArchiveS3Config
	// internal is Endpoint's origin: where this process sends its own requests.
	internal s3Origin
	// public is what a URL handed to a client is signed for: PublicEndpoint's origin, or internal.
	public s3Origin
}

// s3Origin is one endpoint, resolved.
type s3Origin struct {
	host string
	// scheme and basePath come from the endpoint, so an endpoint carrying a path prefix
	// (`https://gateway/s3`) signs the prefix into the canonical URI rather than dropping it.
	scheme   string
	basePath string
}

// NewS3ArchiveStorage validates the configuration and resolves the endpoint.
//
// A misconfiguration fails here rather than at the first archive write, which is the difference
// between a deploy that does not start and a transcript that silently does not persist.
func NewS3ArchiveStorage(cfg ArchiveS3Config) (*S3ArchiveStorage, error) {
	switch {
	case cfg.Region == "":
		return nil, errors.New("relay: archive storage needs a region")
	case cfg.AccessKeyID == "":
		return nil, errors.New("relay: archive storage needs an access key id")
	case cfg.SecretAccessKey == "":
		return nil, errors.New("relay: archive storage needs a secret access key")
	case cfg.Bucket == "":
		return nil, errors.New("relay: archive storage needs a bucket")
	case cfg.URLTTLSeconds <= 0:
		return nil, errors.New("relay: archive storage needs a positive URL TTL")
	case cfg.URLTTLSeconds > maxPresignTTLSeconds:
		// SigV4 refuses anything past seven days, and a URL the store will reject is worse than a
		// configuration error: it is minted, handed out, and fails at the peer.
		return nil, errors.New("relay: an archive URL TTL may not exceed " +
			strconv.Itoa(maxPresignTTLSeconds) + " seconds (SigV4's ceiling)")
	case cfg.RawURLTTLSeconds < 0:
		return nil, errors.New("relay: a raw archive URL TTL must be positive")
	case cfg.RawURLTTLSeconds > maxRawPresignTTLSeconds:
		return nil, errors.New("relay: a raw archive URL TTL may not exceed " +
			strconv.Itoa(maxRawPresignTTLSeconds) + " seconds")
	case cfg.SSEAlgorithm != "" && cfg.SSEAlgorithm != "AES256" && cfg.SSEAlgorithm != "aws:kms":
		return nil, errors.New("relay: unsupported archive SSE algorithm (expected AES256 or aws:kms)")
	case cfg.SSEKMSKeyID != "" && cfg.SSEAlgorithm != "aws:kms":
		return nil, errors.New("relay: archive SSE KMS key id requires SSE algorithm aws:kms")
	}
	if cfg.RawURLTTLSeconds == 0 {
		cfg.RawURLTTLSeconds = DefaultArchiveRawURLTTL
		if cfg.URLTTLSeconds < cfg.RawURLTTLSeconds {
			cfg.RawURLTTLSeconds = cfg.URLTTLSeconds
		}
	}

	endpoint := cfg.Endpoint
	if endpoint == "" {
		// The `aws` partition only. Other partitions use another DNS suffix -- `cn-north-1` is
		// `s3.cn-north-1.amazonaws.com.cn` -- and the TypeScript relay gets those right because it
		// carries the AWS SDK's endpoint resolver, which is a data table this file is not going to
		// reproduce. A deployment outside `aws` must set S3_ENDPOINT explicitly; that is a stated
		// limitation rather than a silent one, and the startup line prints the endpoint it resolved.
		endpoint = "https://s3." + cfg.Region + ".amazonaws.com"
	}
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return nil, errors.New("relay: the archive storage endpoint is not a URL")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, errors.New("relay: the archive storage endpoint must be http:// or https://")
	}
	if parsed.Host == "" {
		return nil, errors.New("relay: the archive storage endpoint names no host")
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	internal := s3Origin{
		host:   parsed.Host,
		scheme: parsed.Scheme,
		// EscapedPath, not Path: an endpoint carrying a percent-encoded path prefix
		// (`https://gateway/proxy%20s3`) parses into a *decoded* Path, and signing a canonical URI
		// with a literal space in it while the request line carries `%20` produces a signature the
		// object store refuses. Found by an independent review.
		basePath: strings.TrimSuffix(parsed.EscapedPath(), "/"),
	}
	public := internal
	if cfg.PublicEndpoint != "" {
		origin, err := publicOrigin(cfg.PublicEndpoint)
		if err != nil {
			return nil, err
		}
		public = origin
	}
	return &S3ArchiveStorage{cfg: cfg, internal: internal, public: public}, nil
}

// publicOrigin resolves PublicEndpoint, which must be a bare http(s) origin.
//
// The messages name the setting and never the value, for the reason the registry's endpoint check
// gives: a URL typed with a credential in it would otherwise be quoted into a log.
func publicOrigin(endpoint string) (s3Origin, error) {
	parsed, err := url.Parse(endpoint)
	switch {
	case err != nil:
		return s3Origin{}, errors.New("relay: the public archive storage endpoint is not a URL")
	case parsed.Scheme != "http" && parsed.Scheme != "https":
		return s3Origin{}, errors.New("relay: the public archive storage endpoint must be http:// or https://")
	case parsed.Host == "":
		return s3Origin{}, errors.New("relay: the public archive storage endpoint names no host")
	case parsed.User != nil:
		return s3Origin{}, errors.New("relay: the public archive storage endpoint must not carry credentials")
	case parsed.RawQuery != "" || parsed.Fragment != "" || strings.TrimSuffix(parsed.EscapedPath(), "/") != "":
		// No path prefix: the edge forwards `/<bucket>/<key>` to the object store as it arrived, and
		// SigV4 signs that path, so a prefix would be a rewrite the signature cannot survive.
		return s3Origin{}, errors.New("relay: the public archive storage endpoint must be a bare origin, " +
			"with no path, query or fragment")
	}
	return s3Origin{host: CanonicalAuthority(parsed), scheme: parsed.Scheme}, nil
}

// CanonicalAuthority is the Host a client sends for u: the host in lower case, an IP literal in
// its canonical form, and the port dropped when it is the scheme's default.
//
// A SigV4 presign signs the `host:` line, and the client that follows the URL sends the authority
// as *it* normalises it. So `https://relay.example.com:443` signed as typed is a signature over
// `relay.example.com:443` that a browser -- which sends `relay.example.com` -- presents to a store
// that recomputes it over what arrived, and the store answers SignatureDoesNotMatch. Signing the
// normal form is what makes the typed spelling irrelevant. Found by an independent review.
func CanonicalAuthority(u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	}
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	if port == "" {
		if strings.Contains(host, ":") {
			return "[" + host + "]"
		}
		return host
	}
	return net.JoinHostPort(host, port)
}

// maxPresignTTLSeconds is SigV4's own ceiling on `X-Amz-Expires`: seven days.
const maxPresignTTLSeconds = 7 * 24 * 60 * 60

// DefaultArchiveRawURLTTL and maxRawPresignTTLSeconds enforce #169's lowered presigned-GET TTL
// ceiling for plaintext (`raw`) chunks, which are bearer credentials for readable transcripts.
const (
	DefaultArchiveRawURLTTL = 60
	maxRawPresignTTLSeconds = 300
)

func (s *S3ArchiveStorage) URLTTLSeconds() int { return s.cfg.URLTTLSeconds }

func (s *S3ArchiveStorage) RawURLTTLSeconds() int { return s.cfg.RawURLTTLSeconds }

// PutHeaders returns the extra HTTP headers a daemon must attach when uploading via PresignPut
// (such as SSE-S3 / SSE-KMS headers). Returns nil when SSE is not configured.
func (s *S3ArchiveStorage) PutHeaders() map[string]string {
	if s.cfg.SSEAlgorithm == "" {
		return nil
	}
	headers := map[string]string{
		"x-amz-server-side-encryption": s.cfg.SSEAlgorithm,
	}
	if s.cfg.SSEKMSKeyID != "" {
		headers["x-amz-server-side-encryption-aws-kms-key-id"] = s.cfg.SSEKMSKeyID
	}
	return headers
}

func (s *S3ArchiveStorage) ObjectKeyFor(in ChunkObjectKeyInput) string { return chunkObjectKey(in) }

// PresignPut mints a PUT URL for a client to follow, signed for the public endpoint.
func (s *S3ArchiveStorage) PresignPut(objectKey string) (string, error) {
	return s.presignWithHeaders(s.public, "PUT", objectKey, s.cfg.URLTTLSeconds, nil, s.PutHeaders())
}

// PresignGet mints a GET URL for a client to follow, signed for the public endpoint.
func (s *S3ArchiveStorage) PresignGet(objectKey string) (string, error) {
	return s.presign(s.public, "GET", objectKey)
}

// PresignGetWithOptions mints a GET URL with an explicit TTL override and optional
// `response-cache-control` query parameter (#169 §D Q3).
func (s *S3ArchiveStorage) PresignGetWithOptions(objectKey string, opts PresignGetOptions) (string, int, error) {
	if objectKey == "" {
		return "", 0, errors.New("relay: refusing to presign an empty object key")
	}
	ttl := opts.TTLSeconds
	if ttl <= 0 {
		ttl = s.cfg.URLTTLSeconds
	}
	if ttl > maxPresignTTLSeconds {
		return "", 0, errors.New("relay: presigned GET TTL exceeds SigV4 ceiling")
	}
	var extra map[string]string
	if opts.ResponseCacheControl != "" {
		extra = map[string]string{"response-cache-control": opts.ResponseCacheControl}
	}
	signed, err := s.presignPathWithOptions(
		s.public, "GET", "/"+uriEncodePath(s.cfg.Bucket)+"/"+uriEncodePath(objectKey),
		ttl, extra, nil,
	)
	if err != nil {
		return "", 0, err
	}
	return signed, ttl, nil
}

// ProbeBucket checks reachability and credentials against the configured archive bucket using a
// signed HEAD request (HeadBucket), which does not require `s3:ListBucket` permission.
func (s *S3ArchiveStorage) ProbeBucket(ctx context.Context) error {
	target, err := s.presignPathWithOptions(s.internal, http.MethodHead, "/"+uriEncodePath(s.cfg.Bucket), 60, nil, nil)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, target, nil)
	if err != nil {
		return fmt.Errorf("relay: building bucket health probe: %w", err)
	}
	res, err := deleteClient.Do(req)
	if err != nil {
		return errors.New("relay: archive bucket health probe failed: object store unreachable")
	}
	defer func() { _ = res.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("relay: archive bucket health probe returned HTTP %d", res.StatusCode)
}

// PresignPutInternal mints a PUT URL this process sends itself, signed for the internal endpoint.
//
// The registry writes archives it has validated through this, so its own write never leaves the
// compose network for the public edge -- or depends on that edge being routed at all.
func (s *S3ArchiveStorage) PresignPutInternal(objectKey string) (string, error) {
	return s.presignWithHeaders(s.internal, "PUT", objectKey, s.cfg.URLTTLSeconds, nil, s.PutHeaders())
}

// archiveDeleteTimeout bounds one object deletion.
//
// The sweep already carries a per-item budget, so this is the inner bound that keeps a single hung
// TCP connection from consuming the whole of it; a DELETE against a healthy object store is one
// round trip.
const archiveDeleteTimeout = 15 * time.Second

// deleteClient is the one HTTP client every deletion uses.
//
// A package-level client rather than one per call, because `http.Client`'s value is its connection
// pool: a fresh client per object would open and discard a TCP (and TLS) connection per chunk,
// which on an archive with a thousand chunks is a thousand handshakes. Safe for concurrent use.
var deleteClient = &http.Client{Timeout: archiveDeleteTimeout}

// DeleteObject destroys one object, and is the only method on this type that destroys anything.
//
// # It is not on ArchiveStorage, and that is the point
//
// ArchiveStorage is the seam the nine archive routes hold, and it mints URLs and nothing else --
// TestTheObjectStoreSeamCannotDeleteObjects fails if it ever grows a deleter. The capability lives
// here, on the concrete type, and is reached only through relay.ArchiveObjectDeleter, which only
// the GC sweep is handed. A route that wanted to delete an object would have to be given a
// different value than the one it has.
//
// # Presign-and-send, rather than a second signer
//
// The request is a DELETE against a URL this file's own SigV4 presigner produced. That is not a
// shortcut: it means the deletion path exercises exactly the signer that
// TestPresignedURLsRoundTripThroughRealObjectStorage proves against a live object store, instead of a
// second signing code path whose only oracle would be the first one.
//
// # A missing key is a success
//
// S3 answers 204 to a DELETE of a key that is not there and some gateways answer 404; both are
// reported as success, and so is any other 2xx. This is load-bearing rather than lenient: the
// sweep's recovery story is that a second pass re-deletes objects a first pass already removed --
// after a crash, or after the other relay's sweep got there first -- so "already gone" has to be
// indistinguishable from "deleted" or every retry would report a failure and hold the row hostage
// forever. `s3.ts`'s caller reaches the same place by swallowing every error; this distinguishes
// "gone" from "the object store is refusing", which is the difference between a sweep that has
// finished and one that must be retried.
func (s *S3ArchiveStorage) DeleteObject(ctx context.Context, objectKey string) error {
	target, err := s.presign(s.internal, http.MethodDelete, objectKey)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, target, nil)
	if err != nil {
		// The URL came out of presign, so this is unreachable short of a signer bug. The object
		// key is in the message and the signed URL is not: the query carries a credential id.
		return fmt.Errorf("relay: building the deletion of archive object %q: %w", objectKey, err)
	}
	response, err := deleteClient.Do(request)
	if err != nil {
		// url.Error embeds the request URL, which is the *signed* one. Replaced rather than
		// wrapped, the same rule DatabaseURL follows everywhere else in this service.
		return fmt.Errorf("relay: deleting archive object %q: the object store could not be reached", objectKey)
	}
	defer func() { _ = response.Body.Close() }()
	// Drained before closing so the connection returns to the pool rather than being torn down;
	// a DELETE's body is an error document at most. Bounded, because an unbounded read of an
	// error page is an unbounded allocation driven by the peer.
	body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))

	switch {
	case response.StatusCode >= 200 && response.StatusCode < 300:
		return nil
	case response.StatusCode == http.StatusNotFound:
		return nil
	default:
		// The status and a bounded, redacted excerpt: an operator debugging a stuck sweep needs to
		// tell "403, the credentials cannot delete" from "503, try later", and neither is derivable
		// from the code alone. See safeExcerpt for what is stripped and why quoting a peer's error
		// document verbatim was a leak.
		return fmt.Errorf("relay: deleting archive object %q: the object store answered %d: %s",
			objectKey, response.StatusCode, s.safeExcerpt(body))
	}
}

// credentialQueryParameter matches the query parameters of a presigned URL that must never be
// logged: the access key id and the signature itself.
//
// Terminated on the characters that end a value in a URL, an XML attribute or an HTML page, because
// what is being scanned is a *peer's* document rather than a URL this code parsed.
var credentialQueryParameter = regexp.MustCompile(
	`(?i)X-Amz-(?:Credential|Signature|Security-Token)=[^&\s"'<>]*`)

// safeExcerpt bounds and redacts an object store's error document before it reaches an error.
//
// # Why a peer's error body cannot be quoted verbatim
//
// The body is worth keeping: "403, the credentials cannot list" and "503, try later" are the same
// status class to this code and completely different to an operator, and only the store can tell
// them apart. But a gateway in front of S3 -- nginx, a corporate proxy, an object store behind a load
// balancer -- routinely echoes the request URI it refused, and that URI is the *presigned* one. Its
// query carries `X-Amz-Credential` (which contains the access key id) and `X-Amz-Signature`. These
// errors are printed straight to the relay log, so an unredacted excerpt writes both into a file
// that outlives the request.
//
// So: the parameters are stripped by pattern, and the configured access key id is replaced
// wherever else it appears, on the assumption that a document echoing it once may echo it twice.
// Found by an independent review of the listing path; the deletion path had had the same shape
// since it was written.
func (s *S3ArchiveStorage) safeExcerpt(body []byte) string {
	excerpt := strings.TrimSpace(string(body))
	if len(excerpt) > archiveErrorExcerptLimit {
		excerpt = excerpt[:archiveErrorExcerptLimit]
	}
	excerpt = credentialQueryParameter.ReplaceAllString(excerpt, "[redacted]")
	// Guarded: NewS3ArchiveStorage refuses an empty access key, and ReplaceAll of an empty string
	// would splice the marker between every character.
	if s.cfg.AccessKeyID != "" {
		excerpt = strings.ReplaceAll(excerpt, s.cfg.AccessKeyID, "[redacted]")
	}
	return excerpt
}

// archiveErrorExcerptLimit bounds how much of a peer's error document reaches a log line.
const archiveErrorExcerptLimit = 512

// archiveListMaxKeys is how many keys one page of a bucket listing asks for. S3's own ceiling.
const archiveListMaxKeys = 1000

// archiveListTimeout bounds one page of a listing. Longer than a delete's: a thousand keys is a
// bigger answer than a 204.
const archiveListTimeout = 60 * time.Second

// listClient is the one HTTP client every listing page uses, for deleteClient's reason: the value
// of an `http.Client` is its connection pool, and a bucket of a million keys is a thousand pages.
var listClient = &http.Client{Timeout: archiveListTimeout}

// listBucketResult is ListObjectsV2's answer, in the fields the audit reads.
//
// Namespace-agnostic on purpose: `xml:"Contents"` matches whatever namespace the store declares,
// and AWS, Garage and the various gateways do not agree on it. The fields not read -- ETag,
// StorageClass, Owner -- are dropped rather than parsed.
type listBucketResult struct {
	IsTruncated           bool   `xml:"IsTruncated"`
	NextContinuationToken string `xml:"NextContinuationToken"`
	Contents              []struct {
		Key          string    `xml:"Key"`
		LastModified time.Time `xml:"LastModified"`
		Size         int64     `xml:"Size"`
	} `xml:"Contents"`
}

// ListObjects enumerates one page of the bucket, and is the only method on this type that can see
// an object it was not told the key of.
//
// # It is not on ArchiveStorage either, and for a second reason
//
// DeleteObject is off that interface because no route has a reason to destroy ciphertext. This is
// off it because no route has a reason to *enumerate* one: a LIST over the bucket is every
// workspace's chunk addresses at once, which is a strictly broader capability than the
// one-object URLs the nine handlers mint. It is reached only through relay.ArchiveObjectLister,
// which exactly one caller is handed -- the orphan audit in archive_orphans.go, which reports and
// never deletes.
//
// # A listing is a signed GET on the bucket, not on a key
//
// The canonical URI is the bucket alone and the query -- `list-type`, `prefix`,
// `continuation-token`, `max-keys` -- is inside the signature beside the `X-Amz-*` parameters. That
// is a different canonical request from every other URL this file mints, which is why
// TestPresignedURLsRoundTripThroughRealObjectStorage lists a real bucket: a fake server answers the
// same XML however the request was signed.
//
// A truncated page with no continuation token is an **error** rather than an end. Treating it as
// the last page would hand the caller a partial bucket that looks complete, and a diff computed
// from a partial bucket is not a diff.
func (s *S3ArchiveStorage) ListObjects(ctx context.Context, prefix, cursor string) (ArchiveObjectPage, error) {
	extra := map[string]string{
		"list-type": "2",
		"max-keys":  strconv.Itoa(archiveListMaxKeys),
	}
	if prefix != "" {
		extra["prefix"] = prefix
	}
	if cursor != "" {
		extra["continuation-token"] = cursor
	}
	target, err := s.presignPath(s.internal, http.MethodGet, "/"+uriEncodePath(s.cfg.Bucket), extra)
	if err != nil {
		return ArchiveObjectPage{}, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return ArchiveObjectPage{}, fmt.Errorf("relay: building a listing of bucket %q: %w", s.cfg.Bucket, err)
	}
	response, err := listClient.Do(request)
	if err != nil {
		// The signed URL carries a credential id, and url.Error embeds it. Replaced rather than
		// wrapped, the same rule DeleteObject and DatabaseURL follow.
		return ArchiveObjectPage{}, fmt.Errorf("relay: listing bucket %q: the object store could not be reached", s.cfg.Bucket)
	}
	defer func() { _ = response.Body.Close() }()

	// Bounded: a page of a thousand keys is well under this, and an unbounded read is an
	// unbounded allocation driven by the peer.
	body, err := io.ReadAll(io.LimitReader(response.Body, 8<<20))
	if err != nil {
		return ArchiveObjectPage{}, fmt.Errorf("relay: listing bucket %q: reading the answer failed", s.cfg.Bucket)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return ArchiveObjectPage{}, fmt.Errorf("relay: listing bucket %q: the object store answered %d: %s",
			s.cfg.Bucket, response.StatusCode, s.safeExcerpt(body))
	}

	var parsed listBucketResult
	if err := xml.Unmarshal(body, &parsed); err != nil {
		return ArchiveObjectPage{}, fmt.Errorf("relay: listing bucket %q: the answer is not a ListBucketResult: %w",
			s.cfg.Bucket, err)
	}
	page := ArchiveObjectPage{Objects: make([]ArchiveObject, 0, len(parsed.Contents))}
	for _, entry := range parsed.Contents {
		page.Objects = append(page.Objects, ArchiveObject{
			Key: entry.Key, Size: entry.Size, LastModified: entry.LastModified.UTC(),
		})
	}
	if parsed.IsTruncated {
		if parsed.NextContinuationToken == "" {
			return ArchiveObjectPage{}, fmt.Errorf("relay: listing bucket %q: the object store reported "+
				"more keys but gave no continuation token, so the listing cannot be completed", s.cfg.Bucket)
		}
		page.NextCursor = parsed.NextContinuationToken
	}
	return page, nil
}

// presign builds a SigV4 query-authenticated URL for one object.
//
// `UNSIGNED-PAYLOAD` is the payload hash, which is what makes a presigned PUT usable at all: the
// signer does not have the body and could not hash it. The object store checks the signature over
// the request line, the host and the query, so what a URL authorises is a *method on one key* --
// not a body, which is why a leaked PUT URL can overwrite that key and why the epoch in
// chunkObjectKey matters.
func (s *S3ArchiveStorage) presign(origin s3Origin, method, objectKey string) (string, error) {
	if objectKey == "" {
		// Would sign a URL addressing the bucket itself. Never legitimate here and worth refusing
		// rather than minting, because a LIST-shaped URL handed to a daemon is a much broader
		// capability than the one route meant to grant.
		return "", errors.New("relay: refusing to presign an empty object key")
	}
	return s.presignPath(origin, method, "/"+uriEncodePath(s.cfg.Bucket)+"/"+uriEncodePath(objectKey), nil)
}

func (s *S3ArchiveStorage) presignWithHeaders(origin s3Origin, method, objectKey string, ttl int, extra, headers map[string]string) (string, error) {
	if objectKey == "" {
		return "", errors.New("relay: refusing to presign an empty object key")
	}
	return s.presignPathWithOptions(origin, method, "/"+uriEncodePath(s.cfg.Bucket)+"/"+uriEncodePath(objectKey), ttl, extra, headers)
}

// presignPath is presign's engine: one already-encoded path under the endpoint, plus any query
// parameters that must be inside the signature.
//
// Split out for ListObjects, which addresses the bucket rather than a key and carries four query
// parameters of its own. `extra` is merged with the `X-Amz-*` set before the canonical query is
// built, so a listing parameter is signed exactly like a credential is -- SigV4 sorts the whole
// query by encoded name, and a parameter left outside would be sent but not signed.
func (s *S3ArchiveStorage) presignPath(origin s3Origin, method, encodedPath string, extra map[string]string) (string, error) {
	return s.presignPathWithOptions(origin, method, encodedPath, s.cfg.URLTTLSeconds, extra, nil)
}

func (s *S3ArchiveStorage) presignPathWithOptions(
	origin s3Origin,
	method, encodedPath string,
	ttl int,
	extra, extraHeaders map[string]string,
) (string, error) {
	now := s.cfg.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	scope := dateStamp + "/" + s.cfg.Region + "/s3/aws4_request"

	canonicalURI := origin.basePath + encodedPath

	// Build sorted canonical headers (`host` plus any extra signed headers such as SSE).
	headerMap := map[string]string{"host": origin.host}
	for name, value := range extraHeaders {
		lower := strings.ToLower(strings.TrimSpace(name))
		if lower == "" || lower == "host" {
			continue
		}
		headerMap[lower] = strings.TrimSpace(value)
	}
	headerNames := make([]string, 0, len(headerMap))
	for name := range headerMap {
		headerNames = append(headerNames, name)
	}
	sort.Strings(headerNames)
	var canonicalHeaders strings.Builder
	for _, name := range headerNames {
		canonicalHeaders.WriteString(name)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(headerMap[name])
		canonicalHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(headerNames, ";")

	query := map[string]string{
		"X-Amz-Algorithm":     "AWS4-HMAC-SHA256",
		"X-Amz-Credential":    s.cfg.AccessKeyID + "/" + scope,
		"X-Amz-Date":          amzDate,
		"X-Amz-Expires":       strconv.Itoa(ttl),
		"X-Amz-SignedHeaders": signedHeaders,
	}
	for name, value := range extra {
		if strings.HasPrefix(name, "X-Amz-") {
			// An `extra` that shadowed a credential parameter would sign one request and send
			// another. Refused rather than silently overwritten.
			return "", errors.New("relay: refusing to presign a request whose caller set " + name)
		}
		query[name] = value
	}
	canonicalQuery := canonicalQueryString(query)

	canonicalRequest := strings.Join([]string{
		method,
		canonicalURI,
		canonicalQuery,
		canonicalHeaders.String(),
		signedHeaders,
		"UNSIGNED-PAYLOAD",
	}, "\n")

	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hexSHA256([]byte(canonicalRequest)),
	}, "\n")

	signature := hex.EncodeToString(hmacSHA256(
		signingKey(s.cfg.SecretAccessKey, dateStamp, s.cfg.Region, "s3"), []byte(stringToSign)))

	return origin.scheme + "://" + origin.host + canonicalURI + "?" + canonicalQuery +
		"&X-Amz-Signature=" + signature, nil
}

// signingKey derives SigV4's per-day, per-region, per-service key.
func signingKey(secret, dateStamp, region, service string) []byte {
	key := hmacSHA256([]byte("AWS4"+secret), []byte(dateStamp))
	key = hmacSHA256(key, []byte(region))
	key = hmacSHA256(key, []byte(service))
	return hmacSHA256(key, []byte("aws4_request"))
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func hexSHA256(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// canonicalQueryString sorts the parameters by name and encodes both halves.
//
// Sorted by the *encoded* name, which is what SigV4 specifies. Every name here is ASCII and
// encodes to itself, so the distinction is invisible today and is written correctly anyway: a
// parameter added later that encodes differently would otherwise sort into the wrong place and
// produce a signature that verifies nowhere.
func canonicalQueryString(params map[string]string) string {
	encoded := make([]string, 0, len(params))
	for name, value := range params {
		encoded = append(encoded, uriEncode(name)+"="+uriEncode(value))
	}
	sort.Strings(encoded)
	return strings.Join(encoded, "&")
}

// uriEncodePath encodes a path, keeping `/` as a separator.
//
// S3's canonical URI encodes each segment but not the slashes between them. `url.PathEscape` is not
// usable here: it leaves `$&+,:;=?@` unescaped, and SigV4's rule is RFC 3986 unreserved characters
// only. A key containing any of them would sign one string and be fetched under another.
func uriEncodePath(path string) string {
	segments := strings.Split(path, "/")
	for i, segment := range segments {
		segments[i] = uriEncode(segment)
	}
	return strings.Join(segments, "/")
}

// uriEncode is SigV4's UriEncode: unreserved characters verbatim, everything else percent-encoded
// with **upper-case** hex. The case is load-bearing -- the canonical request is compared as a
// string, so `%2f` and `%2F` are different requests.
func uriEncode(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9',
			c == '-', c == '_', c == '.', c == '~':
			out.WriteByte(c)
		default:
			out.WriteByte('%')
			out.WriteByte(upperHex[c>>4])
			out.WriteByte(upperHex[c&0x0f])
		}
	}
	return out.String()
}

const upperHex = "0123456789ABCDEF"
