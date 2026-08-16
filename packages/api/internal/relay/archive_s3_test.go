package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

// The object key and the presigner.
//
// Two things are asserted here and they are not equally interesting. The key shape is the security
// fix and is asserted on its own; the signature is asserted structurally against a fixed clock, and
// then *for real* against a live MinIO in TestPresignedURLsRoundTripThroughRealObjectStorage --
// which is the only oracle that can say a signature verifies, since checking it against a second
// implementation of the same algorithm written by the same author proves nothing.

func fixedClock(stamp string) func() time.Time {
	moment, err := time.Parse(time.RFC3339, stamp)
	if err != nil {
		panic(err)
	}
	return func() time.Time { return moment }
}

func testStorage(t *testing.T, endpoint string) *S3ArchiveStorage {
	t.Helper()
	storage, err := NewS3ArchiveStorage(ArchiveS3Config{
		Endpoint: endpoint, Region: "us-east-1",
		AccessKeyID: "AKIAIOSFODNN7EXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		Bucket: "cadre-archives", URLTTLSeconds: 300,
		Now: fixedClock("2026-08-15T10:00:00Z"),
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}
	return storage
}

// The headline property of the key, in isolation from everything that produces one.
//
// A chunk registered under fence epoch 1 and the *same* chunk registered under epoch 2 must not
// share an address. Without that, a presigned PUT issued to a writer that later lost the lease
// stays valid and addresses exactly the object the new writer will write -- so the fenced writer
// overwrites the current writer's ciphertext, and rejecting its later `confirm` does not undo the
// object write.
func TestTheChunkObjectKeyCarriesTheFenceEpoch(t *testing.T) {
	at := func(epoch *int) string {
		return chunkObjectKey(ChunkObjectKeyInput{
			WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 0, Index: 0, FenceEpoch: epoch,
		})
	}

	first, second := at(pointer(1)), at(pointer(2))
	if first == second {
		t.Fatalf("two fence epochs produced one address: %q", first)
	}
	if first != "ws/ws-1/sess/s-1/0-e1-0.bin" {
		t.Errorf("epoch 1 addressed %q", first)
	}
	if second != "ws/ws-1/sess/s-1/0-e2-0.bin" {
		t.Errorf("epoch 2 addressed %q", second)
	}

	// The pre-F1 shape, kept for the two cases where no fence resolves. Objects already uploaded
	// under it must stay addressable, which is why this is not back-filled with `e0-`.
	legacy := at(nil)
	if legacy != "ws/ws-1/sess/s-1/0-0.bin" {
		t.Errorf("an archive with no resolvable fence addressed %q", legacy)
	}
	if legacy == first {
		t.Errorf("the legacy shape collided with epoch 1")
	}

	// The key epoch and the chunk index are still in the address: a rotation and the next chunk
	// each get their own object, as they did before the fence epoch existed.
	rotated := chunkObjectKey(ChunkObjectKeyInput{
		WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 3, Index: 7, FenceEpoch: pointer(2),
	})
	if rotated != "ws/ws-1/sess/s-1/3-e2-7.bin" {
		t.Errorf("a rotated archive's seventh chunk addressed %q", rotated)
	}
}

func TestPresignedURLsCarrySigV4QueryAuthentication(t *testing.T) {
	storage := testStorage(t, "http://127.0.0.1:9000")
	raw, err := storage.PresignPut("ws/ws-1/sess/s-1/0-e1-0.bin")
	if err != nil {
		t.Fatalf("PresignPut: %v", err)
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("the presigned URL is not a URL: %v", err)
	}
	if parsed.Path != "/cadre-archives/ws/ws-1/sess/s-1/0-e1-0.bin" {
		// Path style, forced. Virtual-host addressing needs DNS per bucket, which MinIO in the dev
		// stack does not have, and a signature computed for one style does not verify under the
		// other.
		t.Errorf("the URL addresses %q rather than the bucket path", parsed.Path)
	}
	query := parsed.Query()
	for name, want := range map[string]string{
		"X-Amz-Algorithm":     "AWS4-HMAC-SHA256",
		"X-Amz-Credential":    "AKIAIOSFODNN7EXAMPLE/20260815/us-east-1/s3/aws4_request",
		"X-Amz-Date":          "20260815T100000Z",
		"X-Amz-Expires":       "300",
		"X-Amz-SignedHeaders": "host",
	} {
		if query.Get(name) != want {
			t.Errorf("%s = %q, want %q", name, query.Get(name), want)
		}
	}
	signature := query.Get("X-Amz-Signature")
	if len(signature) != 64 {
		t.Errorf("X-Amz-Signature = %q, want 64 hex characters", signature)
	}
	if _, err := hex.DecodeString(signature); err != nil {
		t.Errorf("X-Amz-Signature is not hex: %v", err)
	}

	// The method is signed, so a PUT URL is not a GET URL. If it were, one route's capability
	// would be the other's: a reader handed a `getUrl` could overwrite the chunk.
	get, err := storage.PresignGet("ws/ws-1/sess/s-1/0-e1-0.bin")
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	if signatureOf(t, get) == signature {
		t.Errorf("a GET and a PUT of one key signed identically")
	}

	// And the key is signed, so the epoch in it is not decoration: the URL minted for `-e1-` does
	// not authorise `-e2-`.
	other, err := storage.PresignPut("ws/ws-1/sess/s-1/0-e2-0.bin")
	if err != nil {
		t.Fatalf("PresignPut: %v", err)
	}
	if signatureOf(t, other) == signature {
		t.Errorf("two object keys signed identically")
	}
}

func signatureOf(t *testing.T, raw string) string {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("the presigned URL is not a URL: %v", err)
	}
	return parsed.Query().Get("X-Amz-Signature")
}

// SigV4's UriEncode, which `url.PathEscape` is not: it leaves `$&+,:;=?@` alone, and a key
// containing any of them would then be signed as one string and fetched as another.
func TestURIEncodeFollowsSigV4(t *testing.T) {
	for input, want := range map[string]string{
		"plain-key_1.bin": "plain-key_1.bin",
		"a b":             "a%20b",
		"a+b":             "a%2Bb",
		"a=b":             "a%3Db",
		"a:b":             "a%3Ab",
		"a~b":             "a~b",
		"a/b":             "a%2Fb",
	} {
		if got := uriEncode(input); got != want {
			t.Errorf("uriEncode(%q) = %q, want %q", input, got, want)
		}
	}
	// A path keeps its separators and encodes each segment.
	if got := uriEncodePath("ws/a b/sess/c+d/0-e1-0.bin"); got != "ws/a%20b/sess/c%2Bd/0-e1-0.bin" {
		t.Errorf("uriEncodePath = %q", got)
	}
}

func TestTheStorageConfigurationIsValidated(t *testing.T) {
	base := ArchiveS3Config{
		Region: "us-east-1", AccessKeyID: "key", SecretAccessKey: "secret",
		Bucket: "bucket", URLTTLSeconds: 300,
	}
	for name, mutate := range map[string]func(*ArchiveS3Config){
		"no region":     func(c *ArchiveS3Config) { c.Region = "" },
		"no access key": func(c *ArchiveS3Config) { c.AccessKeyID = "" },
		"no secret":     func(c *ArchiveS3Config) { c.SecretAccessKey = "" },
		"no bucket":     func(c *ArchiveS3Config) { c.Bucket = "" },
		"a zero TTL":    func(c *ArchiveS3Config) { c.URLTTLSeconds = 0 },
		// Past SigV4's seven-day ceiling the object store refuses the URL, which is worse than a
		// configuration error: it is minted, handed out, and fails at the peer.
		"a TTL past the ceiling": func(c *ArchiveS3Config) { c.URLTTLSeconds = maxPresignTTLSeconds + 1 },
		"a non-HTTP endpoint":    func(c *ArchiveS3Config) { c.Endpoint = "s3://bucket" },
	} {
		config := base
		mutate(&config)
		if _, err := NewS3ArchiveStorage(config); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}

	// An empty endpoint resolves AWS S3 proper rather than failing, which is the deployment shape
	// that has no `S3_ENDPOINT` at all.
	storage, err := NewS3ArchiveStorage(base)
	if err != nil {
		t.Fatalf("the default endpoint was refused: %v", err)
	}
	raw, err := storage.PresignGet("k")
	if err != nil || !strings.HasPrefix(raw, "https://s3.us-east-1.amazonaws.com/bucket/k?") {
		t.Errorf("the default endpoint minted %q (%v)", raw, err)
	}

	// An empty key would address the bucket, which is a LIST-shaped capability rather than the
	// one-object one every route here means to grant.
	if _, err := storage.PresignPut(""); err == nil {
		t.Errorf("an empty object key was presigned")
	}
}

// The only oracle that can say a signature *verifies*: a real object store.
//
// # Why this is worth a network round trip
//
// Everything above checks that the URL has the right *shape*, and a shape is exactly what an
// incorrect SigV4 implementation also has. A signature is either accepted by S3 or it is not, and
// nothing in this repository can answer that question except S3 -- so this PUTs bytes through a
// minted URL and GETs them back through another.
//
// It runs against the dev stack's MinIO when `CADRE_ARCHIVE_S3_TEST=1` and skips otherwise, so
// `go test ./...` on a machine with no object store still passes. The bucket is **created and
// dropped by this test** and its name carries a per-run random suffix: no bucket another service is
// using is read, written or removed.
//
// The bucket's own create and delete are signed by presignRaw below rather than by
// S3ArchiveStorage, because no *route* ever addresses a bucket and PresignPut refuses an empty key
// on purpose. presignRaw calls the same four primitives the production presigner calls, so a bug in
// any of them fails this test at the bucket step rather than being hidden by a second client.
func TestPresignedURLsRoundTripThroughRealObjectStorage(t *testing.T) {
	if os.Getenv("CADRE_ARCHIVE_S3_TEST") != "1" {
		t.Skip("CADRE_ARCHIVE_S3_TEST is not 1, so the object-store round trip is skipped. Set it " +
			"with S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY to run it against a MinIO; " +
			"the bucket it uses is created and dropped by the test.")
	}
	endpoint := strings.TrimSuffix(envOrDefault("S3_ENDPOINT", "http://127.0.0.1:9000"), "/")
	region := envOrDefault("S3_REGION", "us-east-1")
	accessKey := envOrDefault("S3_ACCESS_KEY_ID", "")
	secret := envOrDefault("S3_SECRET_ACCESS_KEY", "")
	if accessKey == "" || secret == "" {
		t.Skip("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required for the round trip")
	}

	suffix := make([]byte, 6)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatalf("cannot name a throwaway bucket: %v", err)
	}
	bucket := "cadre-go-archive-test-" + hex.EncodeToString(suffix)
	objectKey := chunkObjectKey(ChunkObjectKeyInput{
		WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 0, Index: 0, FenceEpoch: pointer(1),
	})

	client := &http.Client{Timeout: 15 * time.Second}
	raw := func(method, path string) string {
		return presignRaw(t, method, endpoint, region, accessKey, secret, path)
	}
	do := func(method, target string, body []byte) (int, []byte) {
		t.Helper()
		var reader io.Reader
		if body != nil {
			reader = bytes.NewReader(body)
		}
		request, err := http.NewRequest(method, target, reader)
		if err != nil {
			t.Fatalf("building a %s: %v", method, err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatalf("%s: %v", method, err)
		}
		defer func() { _ = response.Body.Close() }()
		payload, _ := io.ReadAll(response.Body)
		return response.StatusCode, payload
	}

	if status, body := do(http.MethodPut, raw(http.MethodPut, bucket), nil); status != http.StatusOK {
		t.Fatalf("the object store refused a presigned bucket create with %d: %s. This is the "+
			"signature under test, not the bucket: a valid signature answers 200 here.", status, body)
	}
	t.Cleanup(func() {
		// Objects first: S3 refuses to delete a bucket that is not empty.
		_, _ = do(http.MethodDelete, raw(http.MethodDelete, bucket+"/"+objectKey), nil)
		if status, body := do(http.MethodDelete, raw(http.MethodDelete, bucket), nil); status >= 300 {
			t.Logf("leaked the throwaway bucket %s (%d): %s", bucket, status, body)
		}
	})

	storage, err := NewS3ArchiveStorage(ArchiveS3Config{
		Endpoint: endpoint, Region: region, AccessKeyID: accessKey,
		SecretAccessKey: secret, Bucket: bucket, URLTTLSeconds: 300,
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}

	ctx := context.Background()
	payload := []byte("ciphertext the relay never sees")
	putURL, err := storage.PresignPut(objectKey)
	if err != nil {
		t.Fatalf("PresignPut: %v", err)
	}
	if status, body := do(http.MethodPut, putURL, payload); status != http.StatusOK {
		t.Fatalf("the object store refused the presigned PUT with %d: %s", status, body)
	}

	getURL, err := storage.PresignGet(objectKey)
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	status, downloaded := do(http.MethodGet, getURL, nil)
	if status != http.StatusOK {
		t.Fatalf("the object store refused the presigned GET with %d: %s", status, downloaded)
	}
	if !bytes.Equal(downloaded, payload) {
		t.Fatalf("the round trip returned %q, want %q", downloaded, payload)
	}

	// The epoch in the key is an address, not a label: the URL minted for epoch 1 does not reach
	// the object epoch 2 would write, so a fenced writer holding a still-valid PUT cannot overwrite
	// the holder's chunk. Asserted against the live store, which is the only thing that can say a
	// GET missed.
	otherEpoch, err := storage.PresignGet(chunkObjectKey(ChunkObjectKeyInput{
		WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 0, Index: 0, FenceEpoch: pointer(2),
	}))
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	if status, _ := do(http.MethodGet, otherEpoch, nil); status != http.StatusNotFound {
		t.Fatalf("epoch 2's address answered %d; the two epochs share an object", status)
	}

	// The GC sweep's half, proved against the same live store rather than against a fake.
	//
	// Two properties, and the second is the one that cannot be reasoned out: deleting a key that
	// is there removes it, and deleting a key that is **not** there is a *success*. The sweep's
	// whole recovery story rests on the second -- a second pass re-deletes objects a first pass
	// already removed, so "already gone" has to be indistinguishable from "deleted" or every retry
	// would report a failure and hold the row hostage forever. Which status an object store
	// actually answers for a missing key (S3 says 204, some gateways say 404) is a fact about the
	// store, not about this code, which is why it is asserted here.
	if err := storage.DeleteObject(ctx, objectKey); err != nil {
		t.Fatalf("DeleteObject: %v", err)
	}
	if status, _ := do(http.MethodGet, getURL, nil); status != http.StatusNotFound {
		t.Fatalf("the object survived DeleteObject: a GET answered %d", status)
	}
	if err := storage.DeleteObject(ctx, objectKey); err != nil {
		t.Fatalf("re-deleting an object that is already gone reported %v; a retry must be a "+
			"success or the sweep can never finish", err)
	}
	if err := storage.DeleteObject(ctx, "ws-1/never/existed.bin"); err != nil {
		t.Fatalf("deleting a key that never existed reported %v", err)
	}
}

func envOrDefault(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

// presignRaw signs an arbitrary path, for the bucket-level requests no route mints.
//
// The same four primitives the production presigner uses, called in the same order. Written out
// rather than reached through S3ArchiveStorage because that type refuses an empty object key, and
// that refusal is behaviour under test above.
func presignRaw(t *testing.T, method, endpoint, region, accessKey, secret, path string) string {
	t.Helper()
	parsed, err := url.Parse(endpoint)
	if err != nil {
		t.Fatalf("the endpoint is not a URL: %v", err)
	}
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	scope := now.Format("20060102") + "/" + region + "/s3/aws4_request"
	canonicalURI := strings.TrimSuffix(parsed.Path, "/") + "/" + uriEncodePath(path)
	query := canonicalQueryString(map[string]string{
		"X-Amz-Algorithm":     "AWS4-HMAC-SHA256",
		"X-Amz-Credential":    accessKey + "/" + scope,
		"X-Amz-Date":          amzDate,
		"X-Amz-Expires":       "300",
		"X-Amz-SignedHeaders": "host",
	})
	canonicalRequest := strings.Join([]string{
		method, canonicalURI, query, "host:" + parsed.Host + "\n", "host", "UNSIGNED-PAYLOAD",
	}, "\n")
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256", amzDate, scope, hexSHA256([]byte(canonicalRequest)),
	}, "\n")
	signature := hex.EncodeToString(hmacSHA256(
		signingKey(secret, now.Format("20060102"), region, "s3"), []byte(stringToSign)))
	return parsed.Scheme + "://" + parsed.Host + canonicalURI + "?" + query + "&X-Amz-Signature=" + signature
}

// The seam the *routes* hold cannot destroy an object, and that is a property rather than an
// accident.
//
// # What changed when the GC sweep landed, and what did not
//
// This test used to fence the whole service: `deleteObject` had no port at all, so no code path in
// this binary could destroy ciphertext. That is no longer true -- `S3ArchiveStorage.DeleteObject`
// exists, because archive_gc.go needs it -- and the fence has been narrowed rather than deleted,
// to the thing it was actually protecting.
//
// The capability now lives on the concrete type and is reachable only through
// `relay.ArchiveObjectDeleter`, which exactly one value in the process is handed: the sweeper. What
// this test still guarantees is that **no route can reach it**. `ArchiveStorage` is what
// archiveDeps carries and what all nine handlers see, and a handler that wanted to delete an object
// would have to be given a different value than the one it has -- which is a change to the wiring,
// not a one-line call.
//
// Removing this is a decision about the archive plane's ownership, not a refactor.
func TestTheObjectStoreSeamCannotDeleteObjects(t *testing.T) {
	storageType := reflect.TypeOf((*ArchiveStorage)(nil)).Elem()

	allowed := map[string]bool{
		"PresignPut": true, "PresignGet": true, "URLTTLSeconds": true, "ObjectKeyFor": true,
	}
	for i := 0; i < storageType.NumMethod(); i++ {
		name := storageType.Method(i).Name
		if !allowed[name] {
			t.Errorf("ArchiveStorage grew the method %q. This interface is what the nine archive "+
				"routes hold: it mints URLs and nothing else, the relay never handles payload "+
				"bytes, and no handler has ever had a reason to destroy ciphertext. The GC "+
				"sweep's deleter is relay.ArchiveObjectDeleter and is deliberately a separate "+
				"seam -- put %q there if it destroys anything, or add it here with a reason.",
				name, name)
		}
		for _, forbidden := range []string{"Delete", "Remove", "Purge", "Destroy", "Expire"} {
			if strings.HasPrefix(name, forbidden) {
				t.Errorf("ArchiveStorage.%s looks like a deleter (prefix %q)", name, forbidden)
			}
		}
	}
}
