package relay

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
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
}

// ArchiveStorage is the object store as the archive routes see it.
//
// Deliberately narrower than `s3.ts`'s interface: `deleteObject` and `validate` are absent because
// their only callers are the GC sweep and the startup bucket probe, and neither is in this slice.
// See archive_routes.go's note on gc.ts.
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
	return "ws/" + in.WorkspaceID + "/sess/" + in.SessionID + "/" +
		strconv.Itoa(in.KeyID) + "-" + epoch + strconv.Itoa(in.Index) + ".bin"
}

// ArchiveS3Config is `ArchiveS3Config` from s3.ts, plus an injectable clock.
type ArchiveS3Config struct {
	// Endpoint is the base URL of the object store (`http://minio:9000`). Empty means AWS S3
	// proper, addressed as `https://s3.<region>.amazonaws.com`.
	Endpoint        string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	Bucket          string
	URLTTLSeconds   int
	// Now defaults to time.Now. A signature is a function of the minute it was made in, so a test
	// that cannot fix the clock can only assert that a URL "looks signed".
	Now func() time.Time
}

// S3ArchiveStorage presigns against one bucket. Safe for concurrent use: every field is read-only
// after construction and nothing is cached.
//
// Path style is forced, exactly as `s3.ts` sets `forcePathStyle: true`. Virtual-host addressing
// (`https://<bucket>.<host>/`) needs DNS per bucket, which MinIO in the dev stack does not have,
// and a signature computed for one addressing style does not verify under the other.
type S3ArchiveStorage struct {
	cfg  ArchiveS3Config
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
	return &S3ArchiveStorage{
		cfg:    cfg,
		host:   parsed.Host,
		scheme: parsed.Scheme,
		// EscapedPath, not Path: an endpoint carrying a percent-encoded path prefix
		// (`https://gateway/proxy%20s3`) parses into a *decoded* Path, and signing a canonical URI
		// with a literal space in it while the request line carries `%20` produces a signature the
		// object store refuses. Found by an independent review.
		basePath: strings.TrimSuffix(parsed.EscapedPath(), "/"),
	}, nil
}

// maxPresignTTLSeconds is SigV4's own ceiling on `X-Amz-Expires`: seven days.
const maxPresignTTLSeconds = 7 * 24 * 60 * 60

func (s *S3ArchiveStorage) URLTTLSeconds() int { return s.cfg.URLTTLSeconds }

func (s *S3ArchiveStorage) ObjectKeyFor(in ChunkObjectKeyInput) string { return chunkObjectKey(in) }

func (s *S3ArchiveStorage) PresignPut(objectKey string) (string, error) {
	return s.presign("PUT", objectKey)
}

func (s *S3ArchiveStorage) PresignGet(objectKey string) (string, error) {
	return s.presign("GET", objectKey)
}

// presign builds a SigV4 query-authenticated URL for one object.
//
// `UNSIGNED-PAYLOAD` is the payload hash, which is what makes a presigned PUT usable at all: the
// signer does not have the body and could not hash it. The object store checks the signature over
// the request line, the host and the query, so what a URL authorises is a *method on one key* --
// not a body, which is why a leaked PUT URL can overwrite that key and why the epoch in
// chunkObjectKey matters.
func (s *S3ArchiveStorage) presign(method, objectKey string) (string, error) {
	if objectKey == "" {
		// Would sign a URL addressing the bucket itself. Never legitimate here and worth refusing
		// rather than minting, because a LIST-shaped URL handed to a daemon is a much broader
		// capability than the one route meant to grant.
		return "", errors.New("relay: refusing to presign an empty object key")
	}
	now := s.cfg.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	scope := dateStamp + "/" + s.cfg.Region + "/s3/aws4_request"

	canonicalURI := s.basePath + "/" + uriEncodePath(s.cfg.Bucket) + "/" + uriEncodePath(objectKey)

	query := map[string]string{
		"X-Amz-Algorithm":     "AWS4-HMAC-SHA256",
		"X-Amz-Credential":    s.cfg.AccessKeyID + "/" + scope,
		"X-Amz-Date":          amzDate,
		"X-Amz-Expires":       strconv.Itoa(s.cfg.URLTTLSeconds),
		"X-Amz-SignedHeaders": "host",
	}
	canonicalQuery := canonicalQueryString(query)

	canonicalRequest := strings.Join([]string{
		method,
		canonicalURI,
		canonicalQuery,
		"host:" + s.host + "\n",
		"host",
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

	return s.scheme + "://" + s.host + canonicalURI + "?" + canonicalQuery +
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
