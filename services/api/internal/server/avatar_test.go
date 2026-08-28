package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/identity"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/org"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
Profile pictures, end to end: two writes under /auth and one read under /users.

# Why this file mounts both route groups when no other file does

The feature is one round trip that crosses the prefix partition -- the upload is an identity
*write* and so belongs to the account routes, the download is a directory *read* and so belongs to
the org routes -- and the property worth asserting is that what one stored is what the other
serves. accountHarness has no Org and orgHarness has no Accounts, so a test split across them could
only assert each half against a fixture it wrote itself, which is exactly the assertion that cannot
fail when the two halves disagree.

# What is deliberately not here

There is no "user A cannot write user B's avatar" case in the authorization sense, because there is
no route that would let them try: the subject is always principal.ID and the path carries no id.
TestAnUploadTouchesOnlyTheCallersOwnRow asserts that shape from the outside instead -- A uploads, B
is still bare -- because "there is no parameter" is a claim about the routing table that a future
PUT /users/{id}/avatar would silently falsify.
*/

// --- fixtures -------------------------------------------------------------------------------

// pngBytes, jpegBytes and webpBytes are **real, decodable images**, and they have to be.
//
// They were headers-plus-junk until the route learned to bound an upload by its decoded size: the
// sniff is twelve bytes deep, but `checkAvatarDimensions` runs `image.DecodeConfig` behind it, and
// a fixture that is only a magic number is refused as unsupported -- correctly, since we should not
// hand undecodable bytes to other people's browsers either.
//
// That change went in with these fixtures unfixed and turned `main` red, because every test here is
// gated on `DATABASE_URL` and skips silently without one. A local `go test ./...` said `ok`.
//
// `payload` still only exists to make each fixture distinct in the round-trip assertions; it is
// mixed into a pixel rather than appended as trailing garbage, so the bytes stay a valid file.
func pngBytes(payload string) []byte {
	var buf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: distinguishing(payload), G: 0x20, B: 0x30, A: 0xFF})
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

func jpegBytes(payload string) []byte {
	var buf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: distinguishing(payload), G: 0x40, B: 0x50, A: 0xFF})
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

// minimalWebP is a 1x1 lossless WebP: `RIFF`, a length, `WEBP`, then a `VP8L` chunk.
//
// Hard-coded because `golang.org/x/image` decodes WebP and does not encode it, and because the
// split `RIFF????WEBP` signature is exactly what `sniffAvatarMime` checks two ranges for. Verified
// to decode: `image.DecodeConfig` reports `webp 1x1`.
var minimalWebP = []byte{
	0x52, 0x49, 0x46, 0x46, 0x1A, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
	0x56, 0x50, 0x38, 0x4C, 0x0D, 0x00, 0x00, 0x00, 0x2F, 0x00, 0x00, 0x00,
	0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xFE, 0x07, 0x00,
}

// webpBytes returns that image. The payload is ignored: a WebP cannot take trailing bytes and stay
// decodable, and no test needs two distinct WebPs.
func webpBytes(string) []byte {
	out := make([]byte, len(minimalWebP))
	copy(out, minimalWebP)
	return out
}

// distinguishing turns a fixture's payload into one byte, so two fixtures differ in their content
// hash (and therefore in the version token the round-trip assertions compare).
func distinguishing(payload string) uint8 {
	var sum uint8
	for i := 0; i < len(payload); i++ {
		sum += payload[i]
	}
	return sum | 0x01
}

// --- harness --------------------------------------------------------------------------------

type avatarHarness struct {
	handler  http.Handler
	issuer   *tokens.Issuer
	dsn      string
	ctx      context.Context
	database *db.DB
}

func newAvatarHarness(t *testing.T, name string, writesUnconfigured bool) *avatarHarness {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: apiSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	dbtest.SeedUser(t, dsn, "u_self", "Self", "self@example.test")
	dbtest.SeedUser(t, dsn, "u_other", "Other", "other@example.test")

	seed := sha256.Sum256([]byte("cadre-api avatar route test seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachineAud,
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("issuer: %v", err)
	}
	keys, err := auth.NewKeySet(signer.JWKS())
	if err != nil {
		t.Fatalf("key set: %v", err)
	}
	lifecycleStore := lifecycle.NewStore(apiSchema)
	epochFloor := auth.NewLifecycleFloor(lifecycleStore, database.Reader)
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachineAud,
		Floor: epochFloor,
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}

	var accountWrites *accounts.Writer
	if !writesUnconfigured {
		accountWrites = accounts.NewWriter(database.Writer)
	}
	handler := New(Config{
		Signer: signer,
		// Turned up for accountHarness's reason: every request arrives from httptest's single
		// 192.0.2.1, and these tables would otherwise be asserting the limiter.
		RateLimit: RateLimit{
			Global:     ratelimit.Policy{Max: 100_000, Window: time.Minute},
			Credential: ratelimit.Policy{Max: 100_000, Window: time.Minute},
		},
		Accounts: &AccountRoutes{
			Verifier:        verifier,
			Identity:        identity.NewRepository(database.Reader),
			Issuer:          issuer,
			Epoch:           epochFloor,
			Lifecycle:       lifecycleStore,
			Challenges:      challenge.New(challenge.Config{}),
			Writes:          accountWrites,
			RefreshTokenTTL: 30 * 24 * time.Hour,
			WebBaseURL:      testWebBaseURL,
		},
		Org: &OrgRoutes{
			Verifier:  verifier,
			Org:       org.NewRepository(database.Reader),
			Writes:    org.NewWriter(database.Writer),
			Events:    &recordingEvents{},
			InviteTTL: time.Hour,
		},
	})
	return &avatarHarness{handler: handler, issuer: issuer, dsn: dsn, ctx: ctx, database: database}
}

func (h *avatarHarness) token(t *testing.T, userID string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: userID})
	if err != nil {
		t.Fatalf("mint a user token: %v", err)
	}
	return token
}

// upload sends raw bytes under whatever Content-Type the caller names, which is the whole point:
// the label is an input the route is supposed to ignore.
func (h *avatarHarness) upload(t *testing.T, token string, body []byte, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodPut, "/auth/avatar", bytes.NewReader(body))
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	return h.send(t, request, token)
}

func (h *avatarHarness) send(t *testing.T, request *http.Request, token string) *httptest.ResponseRecorder {
	t.Helper()
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}

func (h *avatarHarness) fetch(t *testing.T, token, userID string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/users/"+userID+"/avatar", nil)
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	return h.send(t, request, token)
}

func (h *avatarHarness) remove(t *testing.T, token string) *httptest.ResponseRecorder {
	t.Helper()
	return h.send(t, httptest.NewRequest(http.MethodDelete, "/auth/avatar", nil), token)
}

// uploadedVersion asserts a 200 and returns the version the route minted.
func uploadedVersion(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()
	if recorder.Code != http.StatusOK {
		t.Fatalf("the upload answered %d, want 200: %s", recorder.Code, recorder.Body.String())
	}
	var body struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("the upload response is not {version} shaped (%v): %s", err, recorder.Body.String())
	}
	if body.Version == "" {
		t.Fatal("the upload answered 200 with no version, so a client has nothing to fetch by")
	}
	return body.Version
}

// quoted is the strong-ETag spelling of a version token.
func quoted(version string) string {
	return "\"" + version + "\""
}

// --- the round trip -------------------------------------------------------------------------

func TestAnAvatarRoundTripsFromUploadToDownload(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_round_trip", false)
	token := harness.token(t, "u_self")
	image := pngBytes("a picture of a self")

	version := uploadedVersion(t, harness.upload(t, token, image, "image/png"))

	// Content-addressed, so the version a client caches by is a fact about the bytes rather than
	// a counter only the server can explain.
	digest := sha256.Sum256(image)
	if want := hex.EncodeToString(digest[:]); version != want {
		t.Fatalf("the version is %q, want the SHA-256 of the bytes %q", version, want)
	}

	response := harness.fetch(t, token, "u_self", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("the download answered %d, want 200: %s", response.Code, response.Body.String())
	}
	if !bytes.Equal(response.Body.Bytes(), image) {
		t.Fatalf("the download served %d bytes, want the %d that were uploaded",
			response.Body.Len(), len(image))
	}
	if got := response.Header().Get("Content-Type"); got != "image/png" {
		t.Fatalf("Content-Type is %q, want image/png", got)
	}
	if got, want := response.Header().Get("ETag"), quoted(version); got != want {
		t.Fatalf("ETag is %q, want %q", got, want)
	}
	// `private`, not `public`: the response is Bearer-authenticated, and a shared cache holding
	// it would serve one caller's bytes from another caller's request.
	if got := response.Header().Get("Cache-Control"); !strings.HasPrefix(got, "private,") {
		t.Fatalf("Cache-Control is %q, want it to start with private,", got)
	}
	if got := response.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options is %q, want nosniff", got)
	}
}

func TestAnAvatarIsReadableByAnyAuthenticatedUser(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_read_by_other", false)
	uploadedVersion(t, harness.upload(t, harness.token(t, "u_self"), pngBytes("mine"), "image/png"))

	// Every route that hands out a user id hands out the display name beside it, so gating the
	// picture behind a lattice read would protect nothing and would put a query in front of every
	// <img>. See org.Repository.UserAvatar.
	response := harness.fetch(t, harness.token(t, "u_other"), "u_self", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("a second user reading the first user's avatar got %d, want 200: %s",
			response.Code, response.Body.String())
	}
}

func TestAnAvatarDownloadStillNeedsAToken(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_read_anon", false)
	uploadedVersion(t, harness.upload(t, harness.token(t, "u_self"), pngBytes("mine"), "image/png"))

	if response := harness.fetch(t, "", "u_self", nil); response.Code != http.StatusUnauthorized {
		t.Fatalf("an anonymous read answered %d, want 401: %s", response.Code, response.Body.String())
	}
}

// --- the bytes decide, not the label ----------------------------------------------------------

func TestAnAvatarIsSniffedFromItsBytesNotItsLabel(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_sniffing", false)
	token := harness.token(t, "u_self")

	cases := []struct {
		name string
		body []byte
		// declared is the Content-Type the caller claims, which the route must ignore.
		declared string
		status   int
		// stored is the Content-Type the download must answer with, on the accepted cases.
		stored string
	}{
		{
			// The case the feature exists to refuse. An HTML document accepted as image/png and
			// served back under a renderable Content-Type is stored XSS with an upload as its
			// vector, and the declared type is the only thing that would have said otherwise.
			name: "an HTML document calling itself a PNG", body: []byte("<html><script>alert(1)</script>"),
			declared: "image/png", status: http.StatusBadRequest,
		},
		{
			// An SVG *is* a document with script in it. It is excluded from the allow-list on
			// purpose, so it must fail even though it is a real image format.
			name: "an SVG", body: []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
			declared: "image/svg+xml", status: http.StatusBadRequest,
		},
		{
			// The mirror image: honest bytes, a wrong label. The bytes win, so this is stored as
			// the JPEG it is and served back as one.
			name: "a JPEG renamed to .png", body: jpegBytes("really a jpeg"),
			declared: "image/png", status: http.StatusOK, stored: "image/jpeg",
		},
		{
			name: "a PNG with no Content-Type at all", body: pngBytes("unlabelled"),
			declared: "", status: http.StatusOK, stored: "image/png",
		},
		{
			// The split RIFF????WEBP signature, which is why sniffAvatarMime checks two ranges
			// rather than one prefix.
			name: "a WebP", body: webpBytes("riff"),
			declared: "image/webp", status: http.StatusOK, stored: "image/webp",
		},
		{
			// Zero bytes take the format refusal rather than a third error: nothing is not a PNG.
			name: "an empty body", body: nil,
			declared: "image/png", status: http.StatusBadRequest,
		},
		{
			// Shorter than every signature. The length guard in sniffAvatarMime is what stops
			// this being a panic instead of a 400.
			name: "two bytes", body: []byte{0x89, 'P'},
			declared: "image/png", status: http.StatusBadRequest,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			response := harness.upload(t, token, testCase.body, testCase.declared)
			if response.Code != testCase.status {
				t.Fatalf("the upload answered %d, want %d: %s",
					response.Code, testCase.status, response.Body.String())
			}
			if testCase.stored == "" {
				return
			}
			download := harness.fetch(t, token, "u_self", nil)
			if got := download.Header().Get("Content-Type"); got != testCase.stored {
				t.Fatalf("it was served back as %q, want %q -- the declared type won",
					got, testCase.stored)
			}
		})
	}
}

func TestSniffAvatarMimeAnswersOnlyForTheThreeAllowedFormats(t *testing.T) {
	cases := []struct {
		name string
		body []byte
		want string
	}{
		{"PNG", pngBytes("x"), "image/png"},
		{"JPEG", jpegBytes("x"), "image/jpeg"},
		{"WebP", webpBytes("x"), "image/webp"},
		{"GIF", []byte("GIF89a...."), ""},
		{"BMP", []byte("BM........"), ""},
		{"SVG", []byte("<svg></svg>"), ""},
		{"HTML", []byte("<!DOCTYPE html>"), ""},
		{"empty", nil, ""},
		// RIFF with the wrong four-character code -- a WAV, not a WebP. The second range is what
		// tells them apart.
		{"a RIFF that is not a WebP", []byte("RIFF\x00\x00\x00\x00WAVE"), ""},
		{"RIFF truncated before the code", []byte("RIFF\x00\x00\x00\x00"), ""},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := sniffAvatarMime(testCase.body); got != testCase.want {
				t.Fatalf("sniffAvatarMime = %q, want %q", got, testCase.want)
			}
		})
	}
}

// pngOfExactly returns a real PNG padded with trailing bytes to exactly `size`.
//
// The two size-cap tests need a fixture of an exact length that is still a decodable image, and
// those are not in tension: `image.DecodeConfig` reads the IHDR at the front and stops, and the
// sniff reads eight bytes, so trailing padding after IEND changes the length without touching
// either. Encoding a *large* image instead would make the byte count depend on the compressor.
func pngOfExactly(t *testing.T, size int) []byte {
	t.Helper()
	base := pngBytes("cap")
	if len(base) > size {
		t.Fatalf("the base PNG is %d bytes, which already exceeds the %d wanted", len(base), size)
	}
	return append(base, make([]byte, size-len(base))...)
}

// --- the size cap ------------------------------------------------------------------------------

func TestAnOversizeAvatarIsRefusedWith413(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_too_large", false)
	token := harness.token(t, "u_self")

	// One byte over. 413 rather than 400 because the remedy differs and the client branches on
	// it: "your picture is too big" is a different sentence from "that is not an image".
	oversize := pngOfExactly(t, maxAvatarBytes+1)
	response := harness.upload(t, token, oversize, "image/png")
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("a %d-byte upload answered %d, want 413: %s",
			len(oversize), response.Code, response.Body.String())
	}
	// It must also not have been truncated into the row: refusing and storing the first 256 KiB
	// would be worse than either.
	if download := harness.fetch(t, token, "u_self", nil); download.Code != http.StatusNotFound {
		t.Fatalf("after the refusal the download answered %d, want 404 -- something was stored",
			download.Code)
	}
}

func TestAnAvatarExactlyAtTheCapIsAccepted(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_at_the_cap", false)
	token := harness.token(t, "u_self")

	// Exactly the cap, which is the boundary readAvatarBody's +1 read exists to get right, and
	// which the User_avatarData_size constraint must also admit -- an off-by-one between the two
	// would surface here as a 500 rather than a 200.
	atCap := pngOfExactly(t, maxAvatarBytes)
	if len(atCap) != maxAvatarBytes {
		t.Fatalf("the fixture is %d bytes, want exactly %d", len(atCap), maxAvatarBytes)
	}
	uploadedVersion(t, harness.upload(t, token, atCap, "image/png"))
}

// --- caching -----------------------------------------------------------------------------------

func TestAMatchingIfNoneMatchIsAnsweredWith304(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_conditional", false)
	token := harness.token(t, "u_self")
	version := uploadedVersion(t, harness.upload(t, token, pngBytes("cacheable"), "image/png"))
	etag := quoted(version)

	cases := []struct {
		name        string
		ifNoneMatch string
		status      int
	}{
		{"the exact tag", etag, http.StatusNotModified},
		{"a weak tag over the same value", "W/" + etag, http.StatusNotModified},
		{"a list containing it", quoted("other") + ", " + etag, http.StatusNotModified},
		{"the wildcard", "*", http.StatusNotModified},
		{"a stale tag", quoted("0000"), http.StatusOK},
		{"no header at all", "", http.StatusOK},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			headers := map[string]string{}
			if testCase.ifNoneMatch != "" {
				headers["If-None-Match"] = testCase.ifNoneMatch
			}
			response := harness.fetch(t, token, "u_self", headers)
			if response.Code != testCase.status {
				t.Fatalf("answered %d, want %d", response.Code, testCase.status)
			}
			// The tag has to come back on the 304 too, or a cache cannot refresh its entry.
			if got := response.Header().Get("ETag"); got != etag {
				t.Fatalf("ETag is %q, want %q", got, etag)
			}
			if testCase.status == http.StatusNotModified && response.Body.Len() != 0 {
				t.Fatalf("the 304 carried %d bytes of body", response.Body.Len())
			}
		})
	}
}

func TestMatchesETagFollowsTheHeaderGrammar(t *testing.T) {
	etag := quoted("abc")
	cases := []struct {
		header string
		want   bool
	}{
		{"", false},
		{"*", true},
		{quoted("abc"), true},
		{"W/" + quoted("abc"), true},
		{" " + quoted("abc") + " ", true},
		{quoted("abc") + ", " + quoted("def"), true},
		{quoted("def") + ", W/" + quoted("abc"), true},
		{quoted("def"), false},
		{quoted("ab"), false},
		{"abc", false},
	}
	for _, testCase := range cases {
		if got := matchesETag(testCase.header, etag); got != testCase.want {
			t.Fatalf("matchesETag(%q, %q) = %v, want %v", testCase.header, etag, got, testCase.want)
		}
	}
}

// --- the subject is always the caller ----------------------------------------------------------

func TestAnUploadTouchesOnlyTheCallersOwnRow(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_own_row", false)
	uploadedVersion(t, harness.upload(t, harness.token(t, "u_self"), pngBytes("mine"), "image/png"))

	other := harness.fetch(t, harness.token(t, "u_self"), "u_other", nil)
	if other.Code != http.StatusNotFound {
		t.Fatalf("the other user's avatar answered %d after somebody else uploaded, want 404: %s",
			other.Code, other.Body.String())
	}

	// And there is no route that would let a caller name a subject in the first place. If a
	// PUT /users/{id}/avatar is ever added, this is the assertion that has to be reconsidered
	// deliberately rather than the check that quietly stopped meaning anything.
	request := httptest.NewRequest(http.MethodPut, "/users/u_other/avatar",
		bytes.NewReader(pngBytes("theirs")))
	if response := harness.send(t, request, harness.token(t, "u_self")); response.Code < 400 {
		t.Fatalf("PUT /users/{id}/avatar answered %d -- a caller can name a subject", response.Code)
	}
}

// --- absence -----------------------------------------------------------------------------------

func TestAMissingAvatarIsIndistinguishableFromAMissingUser(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_absence", false)
	token := harness.token(t, "u_self")

	// A real user with no picture, and an id that is nobody. Byte-identical, so this route cannot
	// be used to enumerate accounts -- the same property TestTheRefusalsAreByteIdentical pins for
	// the org surface.
	bare := harness.fetch(t, token, "u_other", nil)
	unknown := harness.fetch(t, token, unknownID, nil)
	if bare.Code != http.StatusNotFound || unknown.Code != http.StatusNotFound {
		t.Fatalf("a user with no avatar answered %d and an unknown id answered %d, want 404 for both",
			bare.Code, unknown.Code)
	}
	if bare.Body.String() != unknown.Body.String() {
		t.Fatalf("the two 404s differ: %q vs %q -- the route is an account-existence oracle",
			bare.Body.String(), unknown.Body.String())
	}
}

func TestDeletingAnAvatarIsIdempotent(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_delete", false)
	token := harness.token(t, "u_self")

	// Before there is one. A delete that 404'd here would make a client that just wants the
	// person back on their initials handle an error it cannot act on.
	if response := harness.remove(t, token); response.Code != http.StatusOK {
		t.Fatalf("deleting a nonexistent avatar answered %d, want 200: %s",
			response.Code, response.Body.String())
	}

	uploadedVersion(t, harness.upload(t, token, pngBytes("temporary"), "image/png"))
	if response := harness.remove(t, token); response.Code != http.StatusOK {
		t.Fatalf("deleting answered %d, want 200: %s", response.Code, response.Body.String())
	}
	if response := harness.fetch(t, token, "u_self", nil); response.Code != http.StatusNotFound {
		t.Fatalf("after the delete the download answered %d, want 404", response.Code)
	}
	// And again, on the row that has just been cleared.
	if response := harness.remove(t, token); response.Code != http.StatusOK {
		t.Fatalf("the second delete answered %d, want 200", response.Code)
	}
}

func TestReuploadingTheSameBytesKeepsTheSameVersion(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_reupload", false)
	token := harness.token(t, "u_self")
	image := pngBytes("stable")

	first := uploadedVersion(t, harness.upload(t, token, image, "image/png"))
	second := uploadedVersion(t, harness.upload(t, token, image, "image/png"))
	if first != second {
		t.Fatalf("the same bytes minted %q then %q -- every cache in the path would refetch",
			first, second)
	}

	changed := uploadedVersion(t, harness.upload(t, token, pngBytes("different"), "image/png"))
	if changed == first {
		t.Fatal("different bytes minted the same version, so a client would keep the old picture")
	}
}

// --- the unconfigured deployment ---------------------------------------------------------------

func TestTheAvatarWritesAnswer501WhenThereIsNoWritePool(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_unconfigured", true)
	token := harness.token(t, "u_self")

	// Registered rather than left out, for registerAccountWrites' reason: a missing pattern would
	// answer 405, which is distinguishable from a deployment that does not serve the route at all.
	for _, response := range []*httptest.ResponseRecorder{
		harness.upload(t, token, pngBytes("nowhere to put it"), "image/png"),
		harness.remove(t, token),
	} {
		if response.Code != http.StatusNotImplemented {
			t.Fatalf("an avatar write answered %d, want 501: %s", response.Code, response.Body.String())
		}
	}

	// The refusal must not depend on the body being valid, or a caller could tell a withdrawn
	// write route from a real one by feeding it rubbish.
	response := harness.upload(t, token, []byte("<html>"), "image/png")
	if response.Code != http.StatusNotImplemented {
		t.Fatalf("a malformed upload answered %d, want the same 501: %s",
			response.Code, response.Body.String())
	}
}

// --- caching, which is the only thing the version parameter decides ----------------------------

// fetchAt is fetch with a query string, for the `?v=` cases.
//
// The versions these pass are hex or obviously-not-hex literals, so no escaping is needed and none
// is done: a helper that quietly encoded its argument would hide a route that failed to decode.
func (h *avatarHarness) fetchAt(t *testing.T, token, path string) *httptest.ResponseRecorder {
	t.Helper()
	return h.send(t, httptest.NewRequest(http.MethodGet, path, nil), token)
}

// `immutable` is answered only when the URL carries the version, and the bytes come out either way.
//
// The bug this pins down was a one-line unconditional header. `Cache-Control: private,
// max-age=31536000, immutable` is a promise that *this URL* will never mean different bytes, and the
// bare `/users/{id}/avatar` breaks it the moment somebody uploads a new picture: a browser that
// cached it serves last month's face for a year, out of its own HTTP cache, past every in-memory
// cache this client carefully invalidates. The one page that reads the route without a version is
// the person's own settings row -- the single surface that must never show a picture they have just
// replaced.
//
// A stale `?v=` is the third case and is not an error: the parameter is a cache key and never
// selects bytes, so the current picture is served under `no-cache`. That is what makes the parameter
// safe for a client to start sending before the server that reads it has shipped.
func TestTheImmutableCacheHeaderNeedsTheVersionInTheURL(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_cache_control", false)
	token := harness.token(t, "u_self")
	png := pngBytes("cache me")
	version := uploadedVersion(t, harness.upload(t, token, png, "image/png"))

	const immutable = "private, max-age=31536000, immutable"
	const revalidate = "private, no-cache"

	for _, probe := range []struct {
		what string
		path string
		want string
	}{
		{"the versioned URL", "/users/u_self/avatar?v=" + version, immutable},
		{"the bare URL", "/users/u_self/avatar", revalidate},
		{"a stale version", "/users/u_self/avatar?v=" + version[:len(version)-1] + "f", revalidate},
		{"an empty version", "/users/u_self/avatar?v=", revalidate},
		{"some other parameter", "/users/u_self/avatar?version=" + version, revalidate},
	} {
		recorder := harness.fetchAt(t, token, probe.path)
		if recorder.Code != http.StatusOK {
			t.Errorf("%s answered %d, want 200: %s", probe.what, recorder.Code, recorder.Body.String())
			continue
		}
		if got := recorder.Header().Get("Cache-Control"); got != probe.want {
			t.Errorf("%s: Cache-Control = %q, want %q", probe.what, got, probe.want)
		}
		// The ETag does not move with the parameter, and the bytes are the current ones however the
		// caller asked: the version is a freshness hint, never a selector.
		if got := recorder.Header().Get("ETag"); got != quoted(version) {
			t.Errorf("%s: ETag = %q, want %q", probe.what, got, quoted(version))
		}
		if !bytes.Equal(recorder.Body.Bytes(), png) {
			t.Errorf("%s served %d bytes, want the stored picture", probe.what, recorder.Body.Len())
		}
	}
}

// --- a bearer that outlived its account --------------------------------------------------------

// A token naming a user the table does not have is answered 401 by both writes, not 500.
//
// Reachable in production without any race: an access token stays valid for its own lifetime after
// the account it names is deleted. Both statements are `WHERE "id" = $1` and nothing else, so zero
// rows affected means exactly one thing -- no such user -- and answering 200 there would tell a
// client its picture was stored when the very next read 404s. 401 is the same answer revokeDevice
// gives for the same class of vanished subject; a 500 would claim the server broke.
//
// The bearer is minted for an id that was never seeded rather than by deleting a row, because that
// is the same state with no cascade to reason about.
func TestAWriteForAVanishedUserIsUnauthorizedRatherThanBroken(t *testing.T) {
	harness := newAvatarHarness(t, "avatar_no_such_user", false)
	ghost := harness.token(t, "u_ghost")

	upload := harness.upload(t, ghost, pngBytes("nobody"), "image/png")
	if upload.Code != http.StatusUnauthorized {
		t.Errorf("PUT for a vanished user answered %d, want 401: %s", upload.Code, upload.Body.String())
	}
	remove := harness.remove(t, ghost)
	if remove.Code != http.StatusUnauthorized {
		t.Errorf("DELETE for a vanished user answered %d, want 401: %s", remove.Code, remove.Body.String())
	}

	// The same requests from a real account still work, so the case above is not passing because the
	// harness rejects every token.
	real := harness.token(t, "u_self")
	uploadedVersion(t, harness.upload(t, real, pngBytes("somebody"), "image/png"))
	if got := harness.remove(t, real); got.Code != http.StatusOK {
		t.Errorf("DELETE for a real user answered %d, want 200: %s", got.Code, got.Body.String())
	}
}
