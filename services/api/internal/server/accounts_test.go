package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The account routes: registration, login, refresh, logout, devices, challenge/verify.

TestTheCutoverTurnsARefusedRegistrationIntoALogin is the one to read first. It is the whole
slice in one function -- refused, bumped, served, and then a token carried across the seam into
a verifier built exactly the way the Go relay builds its own.

Everything else here is either a rule reproduced from `packages/relay/src/app.ts` or one of the
two places this service deliberately does *not* reproduce it: refresh-token reuse (issue #93)
and a device-key collision with a revoked device.
*/

// accountHarness is a live mux over a real database, plus the pieces a test needs to act as an
// operator (the bump) and as the relay (a verifier over the published JWKS).
type accountHarness struct {
	handler  http.Handler
	issuer   *tokens.Issuer
	dsn      string
	ctx      context.Context
	database *db.DB
	mailer   *recordingMailer
	// logs is what AccountRoutes.Logger wrote, as JSON lines.
	logs *logCapture
	// events records what `DELETE /auth/account` fans out.
	events *recordingEvents
	// routes is the configuration the handler was built with, for a test that drives a route's
	// transaction body directly.
	routes *AccountRoutes
}

// logCapture is an io.Writer for a JSON slog handler that a test can read back. Locked because
// the concurrent-redemption test logs from two goroutines.
type logCapture struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (c *logCapture) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.Write(p)
}

func (c *logCapture) raw() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.String()
}

// reuseLines returns the issue #95 audit records written so far.
func (c *logCapture) reuseLines(t *testing.T) []map[string]any {
	t.Helper()
	var found []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(c.raw()), "\n") {
		if line == "" {
			continue
		}
		var record map[string]any
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("a log line is not JSON: %q: %v", line, err)
		}
		if record["msg"] == "cadre-api: refresh token reuse refused" {
			found = append(found, record)
		}
	}
	return found
}

// assertOneReuseLine pins the audit line's shape: exactly one written after the first `since`
// reuse lines, at warn, naming the user and the device, and carrying nothing of the token --
// neither the raw value nor its lookup hash. `since` is how many reuse lines existed before the
// request under test, so a table of cases does not depend on its order.
func (h *accountHarness) assertOneReuseLine(t *testing.T, since int, userID, deviceID, rawToken string) {
	t.Helper()
	lines := h.logs.reuseLines(t)[since:]
	if len(lines) != 1 {
		t.Fatalf("%d refresh-token reuse log lines, want 1. Everything logged:\n%s",
			len(lines), h.logs.raw())
	}
	line := lines[0]
	if line["level"] != "WARN" {
		t.Errorf("reuse logged at %v, want WARN", line["level"])
	}
	if line["userId"] != userID {
		t.Errorf("reuse line userId = %v, want %q", line["userId"], userID)
	}
	if line["deviceId"] != deviceID {
		t.Errorf("reuse line deviceId = %v, want %q", line["deviceId"], deviceID)
	}
	familyID, ok := line["familyId"].(string)
	if !ok || familyID == "" {
		t.Errorf("reuse line familyId = %v, want a non-empty string", line["familyId"])
	}
	if familyID == rawToken || familyID == hashBearerToken(rawToken) {
		t.Errorf("reuse line familyId leaked token material")
	}
	if _, hasRevokedCount := line["familyRevoked"].(float64); !hasRevokedCount {
		t.Errorf("reuse line familyRevoked = %v, want a number", line["familyRevoked"])
	}
	h.assertTokenNotLogged(t, rawToken)
}

// assertTokenNotLogged checks the whole log, not just the reuse lines, for a refresh token or
// the hash it is stored and looked up by.
func (h *accountHarness) assertTokenNotLogged(t *testing.T, rawToken string) {
	t.Helper()
	for _, secret := range []string{rawToken, hashBearerToken(rawToken)} {
		if strings.Contains(h.logs.raw(), secret) {
			t.Errorf("the log carries the refresh token or its hash: %s", h.logs.raw())
		}
	}
}

type harnessOptions struct {
	clerk     *clerk.Client
	clerkOnly bool
	// writesUnconfigured leaves Writes nil, which is the deployment shape whose six mutating
	// routes are registered and answer 501 -- a service with no write pool at all.
	writesUnconfigured       bool
	requireEmailVerification bool
	// altchaKey turns the proof-of-work gate on. Empty is the opt-out deployment, which is
	// what every other test in this file runs as -- so a test that forgets to set this is
	// asserting the ungated route, not silently passing a gated one.
	altchaKey string
	// requireKeyProof turns on #871's mandatory device-key proof.
	requireKeyProof bool
	// refuseLegacyKeyProof closes #995 §2's compatibility window for bare-nonce binding proofs.
	refuseLegacyKeyProof bool
}

// recordingMailer is the mail transport the verifying harness sends through.
//
// A recorder rather than internal/email's console transport, because these tests assert on the
// *link* -- and the only place a link exists after a send is whatever the transport did with it.
// internal/email has its own tests for what each transport does with a message; this one exists
// to check what the route puts into one.
type recordingMailer struct {
	mu       sync.Mutex
	messages []email.Message
	// fail, when set, is returned instead of sending: the "the account committed and the mail did
	// not" path, which is a 500 with rows already in the database.
	fail error
}

func (m *recordingMailer) Send(_ context.Context, message email.Message) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.fail != nil {
		return m.fail
	}
	m.messages = append(m.messages, message)
	return nil
}

func (m *recordingMailer) sent(t *testing.T) []email.Message {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]email.Message(nil), m.messages...)
}

// only returns the single message sent, failing if there is not exactly one.
func (m *recordingMailer) only(t *testing.T) email.Message {
	t.Helper()
	sent := m.sent(t)
	if len(sent) != 1 {
		t.Fatalf("%d messages were sent, want exactly 1: %+v", len(sent), sent)
	}
	return sent[0]
}

// testWebBaseURL is the origin the confirmation link is built on, with no trailing slash --
// internal/config guarantees that shape, so the route may append to it directly.
const testWebBaseURL = "https://cadre.example"

// verificationTokenFrom pulls the raw token out of a link, which is the only place it exists:
// the route keeps a hash and mails the token.
//
// The prefix is the web app's `/verify` page, not the API's `GET /auth/verify`: a browser that
// opens the JSON route shows `{"ok":true}` and nothing else (#787). Every test that registers
// goes through here, so each one asserts the mailed URL.
func verificationTokenFrom(t *testing.T, message email.Message) string {
	t.Helper()
	const prefix = testWebBaseURL + "/verify?token="
	if !strings.HasPrefix(message.Text, prefix) {
		t.Fatalf("the mail body %q does not carry a %s link", message.Text, prefix)
	}
	return strings.TrimPrefix(message.Text, prefix)
}

func newAccountHarness(t *testing.T, name string, options harnessOptions) *accountHarness {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	// `Machine` is in the relay fixture and `POST /auth/verify` resolves it; the recovery
	// fixture is a prerequisite of that one (it owns `Workspace`).
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: apiSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	// Migration 00001 seeds `identity` at generation 1 held by `cadre-relay` -- the true state of
	// the world, and what makes a configured writer refuse.
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	seed := sha256.Sum256([]byte("cadre-api account route test seed v1"))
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

	var writes *accounts.Writer
	var erase *org.Writer
	if !options.writesUnconfigured {
		writes = accounts.NewWriter(database.Writer)
		erase = org.NewWriter(database.Writer)
	}
	mailer := &recordingMailer{}
	logs := &logCapture{}
	events := &recordingEvents{}
	accountRoutes := &AccountRoutes{
		Clerk:                    options.clerk,
		ClerkOnly:                options.clerkOnly,
		Verifier:                 verifier,
		Identity:                 identity.NewRepository(database.Reader),
		Issuer:                   issuer,
		Epoch:                    epochFloor,
		Lifecycle:                lifecycleStore,
		Challenges:               challenge.New(challenge.Config{}),
		Writes:                   writes,
		Erase:                    erase,
		Export:                   accountexport.New(database.Reader, apiSchema),
		Events:                   events,
		RefreshTokenTTL:          30 * 24 * time.Hour,
		RequireEmailVerification: options.requireEmailVerification,
		RequireKeyProof:          options.requireKeyProof,
		RefuseLegacyKeyProof:     options.refuseLegacyKeyProof,
		Email:                    mailer,
		WebBaseURL:               testWebBaseURL,
		AltchaHMACKey:            []byte(options.altchaKey),
		Logger:                   slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	handler := mustNew(t, Config{
		Signer: signer,
		// The limiter is deliberately turned up here rather than left at the production default.
		// Every request in this file arrives from `httptest`'s single 192.0.2.1, so a table of
		// twelve malformed-login cases would otherwise be twelve requests from one address against
		// a ten-a-minute credential bucket -- the suite would be asserting the limiter rather than
		// the route. What the limiter does with the real numbers is pinned in server_test.go and
		// exhaustively in internal/ratelimit; this harness is not the place to re-assert it.
		RateLimit: RateLimit{
			Global:     ratelimit.Policy{Max: 100_000, Window: time.Minute},
			Credential: ratelimit.Policy{Max: 100_000, Window: time.Minute},
		},
		Accounts: accountRoutes,
	})
	return &accountHarness{
		handler: handler, issuer: issuer, dsn: dsn, ctx: ctx, database: database, mailer: mailer,
		logs: logs, events: events, routes: accountRoutes,
	}
}

func (h *accountHarness) post(t *testing.T, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	return h.request(t, http.MethodPost, path, token, body)
}

func (h *accountHarness) request(t *testing.T, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("encoding the request body: %v", err)
		}
		reader = bytes.NewReader(encoded)
	}
	request := httptest.NewRequest(method, path, reader)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}

// userToken mints a bearer token directly, for the two authenticated device routes. The routes
// under test are the ones that *issue* tokens, so a test that had to log in first to test
// device registration would fail for two reasons at once.
func (h *accountHarness) userToken(t *testing.T, userID string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: userID})
	if err != nil {
		t.Fatalf("mint a token: %v", err)
	}
	return token
}

// relayVerifier builds the verifier **the Go relay builds**, over the JWKS this handler
// publishes -- fetched through the handler's own route rather than from the signer, so the
// document under test is the one a relay would actually retrieve.
//
// `auth.NewVerifier` is not a test double: it is the exact constructor in
// `services/api/cmd/cadre-relay/main.go`. A token that passes here is a token the Go relay
// admits, which is the far side of the seam this slice exists to close.
func (h *accountHarness) relayVerifier(t *testing.T) *auth.Verifier {
	t.Helper()
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/.well-known/jwks.json", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("the JWKS route answered %d: %s", recorder.Code, recorder.Body.String())
	}
	var published tokens.JWKS
	if err := json.Unmarshal(recorder.Body.Bytes(), &published); err != nil {
		t.Fatalf("the published JWKS is not JWKS-shaped (%v): %s", err, recorder.Body.String())
	}
	keys, err := auth.NewKeySet(published)
	if err != nil {
		t.Fatalf("a relay cannot build a key set from the published JWKS: %v", err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachineAud,
	})
	if err != nil {
		t.Fatalf("relay verifier: %v", err)
	}
	return verifier
}

func (h *accountHarness) countUsers(t *testing.T) int {
	t.Helper()
	var count int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT count(*) FROM public."User"`).Scan(&count); err != nil {
		t.Fatalf("counting users: %v", err)
	}
	return count
}

type registerBody struct {
	UserID                    string `json:"userId"`
	EmailVerificationRequired bool   `json:"emailVerificationRequired"`
}

type loginBody struct {
	Token        string `json:"token"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	DisplayName  string `json:"displayName"`
}

type refreshBody struct {
	Token        string `json:"token"`
	RefreshToken string `json:"refreshToken"`
}

type deviceBody struct {
	DeviceID   string  `json:"deviceId"`
	PublicKey  string  `json:"publicKey"`
	Kind       string  `json:"kind"`
	Name       string  `json:"name"`
	CreatedAt  string  `json:"createdAt"`
	LastSeenAt string  `json:"lastSeenAt"`
	RevokedAt  *string `json:"revokedAt"`
}

// --- register ----------------------------------------------------------------------------------

func TestRegisterRefusesADuplicateEmailWithTheRelaysBody(t *testing.T) {
	h := newAccountHarness(t, "acct_dup", harnessOptions{})
	body := map[string]any{
		"email": "dup@example.com", "password": "hunter2-Long-enough", "displayName": "D",
	}
	if recorder := h.post(t, "/auth/register", "", body); recorder.Code != http.StatusOK {
		t.Fatalf("the first registration answered %d: %s", recorder.Code, recorder.Body.String())
	}

	second := h.post(t, "/auth/register", "", body)
	if second.Code != http.StatusConflict {
		t.Fatalf("status %d, want 409: %s", second.Code, second.Body.String())
	}
	if got := second.Body.String(); got != `{"error":"email already registered"}` {
		t.Errorf("body %s, want the relay's EMAIL_ALREADY_REGISTERED", got)
	}
	if count := h.countUsers(t); count != 1 {
		t.Errorf("%d users, want 1", count)
	}
}

func TestRegisterValidatesTheProtocolSchema(t *testing.T) {
	h := newAccountHarness(t, "acct_register_schema", harnessOptions{})

	for _, testCase := range []struct {
		name string
		body any
	}{
		{"no email", map[string]any{"password": "hunter2-Long-enough", "displayName": "N"}},
		{"not an email", map[string]any{"email": "nope", "password": "hunter2-Long-enough", "displayName": "N"}},
		{"an email with a display name", map[string]any{
			"email": "Ada <ada@example.com>", "password": "hunter2-Long-enough", "displayName": "N"}},
		{"a seven-character password", map[string]any{
			"email": "a@example.com", "password": "1234567", "displayName": "N"}},
		{"an empty display name", map[string]any{
			"email": "a@example.com", "password": "hunter2-Long-enough", "displayName": ""}},
		{"no body at all", nil},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := h.post(t, "/auth/register", "", testCase.body)
			if recorder.Code != http.StatusBadRequest {
				t.Errorf("status %d, want 400: %s", recorder.Code, recorder.Body.String())
			}
		})
	}
	if count := h.countUsers(t); count != 0 {
		t.Errorf("a rejected registration wrote %d rows", count)
	}
}

// A deployment that requires email verification now creates an **unverified** account and mails
// the link, which is what the relay does. This route used to answer 501 here, because
// `cadre-api` had no mail transport and the only alternatives were to create verified accounts
// in a verifying deployment or unverifiable ones.
//
// Four things have to be true together, and each of them is a way this could be wrong while
// looking right: the account exists, it is **not** verified, a token row exists, and the link
// carries a token whose hash is that row's key.
func TestRegisterCreatesAnUnverifiedAccountAndMailsTheLinkWhenVerificationIsRequired(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_register",
		harnessOptions{requireEmailVerification: true})

	registered := decode[registerBody](t, h.post(t, "/auth/register", "", map[string]any{
		"email": "v@example.com", "password": "hunter2-Long-enough", "displayName": "V",
	}), http.StatusOK)
	if !registered.EmailVerificationRequired {
		t.Error("the response says no verification is required in a deployment that requires it")
	}
	if registered.UserID == "" {
		t.Fatal("no user id was returned")
	}

	// Unverified: the column is NULL, which is what `POST /auth/login` turns into its 403.
	if verifiedAt := dbtest.ReadUserEmailVerifiedAt(t, h.dsn, registered.UserID); verifiedAt.Valid {
		t.Errorf("the account was created already verified (emailVerifiedAt=%v). That is the "+
			"security regression the withdrawal of this route existed to prevent.", verifiedAt.Time)
	}
	if recorder := h.post(t, "/auth/login", "", map[string]any{
		"email": "v@example.com", "password": "hunter2-Long-enough",
	}); recorder.Code != http.StatusForbidden {
		t.Errorf("a freshly registered account could log in (%d); it must not until it confirms",
			recorder.Code)
	}

	// The link, and the row it names. `tokenHash` is `sha256(token)` base64url -- the same mint
	// and the same digest the relay uses, which is what lets a link mailed by one service be
	// clicked at the other.
	message := h.mailer.only(t)
	if message.To != "v@example.com" || message.Subject != "Verify your email" {
		t.Errorf("the mail is to=%q subject=%q, want the relay's", message.To, message.Subject)
	}
	token := verificationTokenFrom(t, message)
	// The whole body is the link, and the link is the web page on the configured origin (#787).
	// `GET /auth/verify` is the JSON route that page calls; a browser opening it sees raw JSON.
	if want := testWebBaseURL + "/verify?token=" + token; message.Text != want {
		t.Errorf("the mailed link is %q, want the web page %q", message.Text, want)
	}
	row := dbtest.ReadEmailVerification(t, h.dsn, hashBearerToken(token))
	if !row.Found {
		t.Fatal("no EmailVerification row is keyed by the hash of the mailed token, so the link " +
			"cannot ever be redeemed")
	}
	if row.UserID != registered.UserID {
		t.Errorf("the token confirms user %q, want the registered %q", row.UserID, registered.UserID)
	}
	if row.ConsumedAt.Valid {
		t.Error("a freshly issued token is already marked consumed")
	}
	// 24 hours, which is EMAIL_VERIFICATION_TTL_MS. Checked as a window rather than an instant
	// because the route reads its own clock.
	ttl := time.Until(row.ExpiresAt)
	if ttl < accounts.EmailVerificationTTL-time.Minute || ttl > accounts.EmailVerificationTTL+time.Minute {
		t.Errorf("the token expires in %s, want the relay's %s", ttl, accounts.EmailVerificationTTL)
	}
}

// Round trip: register, click, log in. The property the whole slice exists for.
func TestTheMailedLinkConfirmsTheAddressAndUnblocksLogin(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_roundtrip",
		harnessOptions{requireEmailVerification: true})

	registered := decode[registerBody](t, h.post(t, "/auth/register", "", map[string]any{
		"email": "round@example.com", "password": "hunter2-Long-enough", "displayName": "R",
	}), http.StatusOK)
	token := verificationTokenFrom(t, h.mailer.only(t))

	confirmed := h.request(t, http.MethodGet, "/auth/verify?token="+token, "", nil)
	if confirmed.Code != http.StatusOK {
		t.Fatalf("status %d, want 200: %s", confirmed.Code, confirmed.Body.String())
	}
	if got := confirmed.Body.String(); got != `{"ok":true}` {
		t.Errorf("body %s, want the relay's {ok:true}", got)
	}
	if verifiedAt := dbtest.ReadUserEmailVerifiedAt(t, h.dsn, registered.UserID); !verifiedAt.Valid {
		t.Error("the address is still unverified after the link was clicked")
	}
	if row := dbtest.ReadEmailVerification(t, h.dsn, hashBearerToken(token)); !row.ConsumedAt.Valid {
		t.Error("the token was not marked consumed, so the link is still live")
	}

	if recorder := h.post(t, "/auth/login", "", map[string]any{
		"email": "round@example.com", "password": "hunter2-Long-enough",
	}); recorder.Code != http.StatusOK {
		t.Errorf("login answered %d after a successful confirmation: %s",
			recorder.Code, recorder.Body.String())
	}
}

// Single-use, and the second click is answered exactly as an invented token would be.
//
// Both halves matter. A link that works twice is a credential that survives being forwarded,
// pasted into a chat or logged by a mail scanner; and a *distinguishable* second answer tells the
// holder of a leaked link that it was real, which is the account-existence oracle the relay's
// uniform body avoids.
func TestAConfirmationLinkIsSingleUseAndTheThreeFailuresAreIndistinguishable(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_single_use",
		harnessOptions{requireEmailVerification: true})

	registered := decode[registerBody](t, h.post(t, "/auth/register", "", map[string]any{
		"email": "once@example.com", "password": "hunter2-Long-enough", "displayName": "O",
	}), http.StatusOK)
	token := verificationTokenFrom(t, h.mailer.only(t))

	if first := h.request(t, http.MethodGet, "/auth/verify?token="+token, "", nil); first.Code != http.StatusOK {
		t.Fatalf("the first click answered %d: %s", first.Code, first.Body.String())
	}
	used := h.request(t, http.MethodGet, "/auth/verify?token="+token, "", nil)

	// An expired token, seeded directly: the route reads its own clock, so the only way to test
	// the boundary is to put a row on the far side of it.
	dbtest.SeedEmailVerification(t, h.dsn, hashBearerToken("expired-token"), registered.UserID,
		time.Now().Add(-time.Second), time.Time{})
	expired := h.request(t, http.MethodGet, "/auth/verify?token=expired-token", "", nil)
	unknown := h.request(t, http.MethodGet, "/auth/verify?token=never-issued", "", nil)

	for name, recorder := range map[string]*httptest.ResponseRecorder{
		"used": used, "expired": expired, "unknown": unknown,
	} {
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400: %s", name, recorder.Code, recorder.Body.String())
		}
		if got := recorder.Body.String(); got != `{"error":"invalid or expired token"}` {
			t.Errorf("%s: body %s, want the relay's INVALID_OR_EXPIRED_TOKEN", name, got)
		}
	}
	if used.Body.String() != unknown.Body.String() || expired.Body.String() != unknown.Body.String() {
		t.Error("the three failures are distinguishable, so a leaked link can be classified")
	}
	// The expired token is left unconsumed: a refusal must not spend a row it refused.
	if row := dbtest.ReadEmailVerification(t, h.dsn, hashBearerToken("expired-token")); row.ConsumedAt.Valid {
		t.Error("a refused expired token was marked consumed")
	}
}

// A token that expires exactly now is spent, matching `expiresAt.getTime() <= now`. The boundary
// is reproduced to the operator because a link arriving on it must be answered the same way by
// both services.
func TestAConfirmationLinkThatExpiresExactlyNowIsRefused(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_boundary",
		harnessOptions{requireEmailVerification: true})
	userID := dbtest.SeedUser(t, h.dsn, "u-boundary", "Boundary", "boundary@example.com")

	// Expiring a whisker ago rather than at an instant this test can name: the route reads
	// `time.Now()` itself, so "exactly now" is only expressible as "already, by the smallest
	// margin the column stores" -- Prisma's millisecond precision.
	dbtest.SeedEmailVerification(t, h.dsn, hashBearerToken("boundary-token"), userID,
		time.Now().Add(-time.Millisecond), time.Time{})

	recorder := h.request(t, http.MethodGet, "/auth/verify?token=boundary-token", "", nil)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400: %s", recorder.Code, recorder.Body.String())
	}
	if verifiedAt := dbtest.ReadUserEmailVerifiedAt(t, h.dsn, userID); verifiedAt.Valid {
		t.Error("an expired link confirmed the address")
	}
}

// The relay's 400 for a link with no token at all.
func TestVerifyRefusesARequestWithNoToken(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_no_token",
		harnessOptions{requireEmailVerification: true})

	for _, path := range []string{"/auth/verify", "/auth/verify?token="} {
		recorder := h.request(t, http.MethodGet, path, "", nil)
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400: %s", path, recorder.Code, recorder.Body.String())
		}
		if got := recorder.Body.String(); got != `{"error":"bad request"}` {
			t.Errorf("%s: body %s, want the relay's BAD_REQUEST", path, got)
		}
	}
}

// The mail is sent **after** the commit, so a transport failure answers 500 with the account
// already created -- which is what the relay does, and is the outcome a client must be able to
// distinguish from "your registration was rejected".
func TestAFailedSendAnswers500WithTheAccountAlreadyCommitted(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_send_fails",
		harnessOptions{requireEmailVerification: true})
	h.mailer.fail = errors.New("the mail server refused the connection")

	recorder := h.post(t, "/auth/register", "", map[string]any{
		"email": "unsent@example.com", "password": "hunter2-Long-enough", "displayName": "U",
	})
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status %d, want 500: %s", recorder.Code, recorder.Body.String())
	}
	// The rows are there. Not because that is desirable -- it is the relay's behaviour, and the
	// alternative (roll the account back) would mean holding an SMTP round trip inside the write
	// transaction, which blocks a cutover bump for as long as the mail server takes to answer.
	if count := h.countUsers(t); count != 1 {
		t.Errorf("%d accounts after a failed send, want the 1 that was committed before it", count)
	}
	if rows := dbtest.CountEmailVerifications(t, h.dsn); rows != 1 {
		t.Errorf("%d EmailVerification rows after a failed send, want 1", rows)
	}
	// And the message never reached anybody.
	if sent := h.mailer.sent(t); len(sent) != 0 {
		t.Errorf("%d messages were recorded despite the transport failing", len(sent))
	}
}

// The non-verifying deployment is unchanged: a verified account, no token row, no mail.
func TestRegisterSendsNoMailWhenVerificationIsNotRequired(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_off", harnessOptions{})

	registered := decode[registerBody](t, h.post(t, "/auth/register", "", map[string]any{
		"email": "plain@example.com", "password": "hunter2-Long-enough", "displayName": "P",
	}), http.StatusOK)
	if registered.EmailVerificationRequired {
		t.Error("the response claims verification is required in a deployment that does not")
	}
	if verifiedAt := dbtest.ReadUserEmailVerifiedAt(t, h.dsn, registered.UserID); !verifiedAt.Valid {
		t.Error("the account was created unverified in a deployment that does not verify, so " +
			"nobody can ever log into it")
	}
	if rows := dbtest.CountEmailVerifications(t, h.dsn); rows != 0 {
		t.Errorf("%d EmailVerification rows in a non-verifying deployment, want 0", rows)
	}
	if sent := h.mailer.sent(t); len(sent) != 0 {
		t.Errorf("%d messages were sent by a non-verifying registration", len(sent))
	}
}

// --- login ---------------------------------------------------------------------------------

// Three different failures, one answer. Splitting them turns this route into an
// account-existence oracle.
func TestLoginAnswers401ForEveryKindOfFailure(t *testing.T) {
	h := newAccountHarness(t, "acct_login_401", harnessOptions{})
	if recorder := h.post(t, "/auth/register", "", map[string]any{
		"email": "real@example.com", "password": "hunter2-Long-enough", "displayName": "R",
	}); recorder.Code != http.StatusOK {
		t.Fatalf("seeding a real account: %d %s", recorder.Code, recorder.Body.String())
	}
	// An account with no password at all -- machine enrolment or device auth creates these.
	dbtest.SeedUser(t, h.dsn, "u-nopass", "No Password", "nopass@example.com")

	for _, testCase := range []struct {
		name string
		body map[string]any
	}{
		{"no such account", map[string]any{"email": "ghost@example.com", "password": "hunter2-Long-enough"}},
		{"the wrong password", map[string]any{"email": "real@example.com", "password": "not-the-password"}},
		{"an account with no password", map[string]any{"email": "nopass@example.com", "password": "anything"}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := h.post(t, "/auth/login", "", testCase.body)
			if recorder.Code != http.StatusUnauthorized {
				t.Fatalf("status %d, want 401: %s", recorder.Code, recorder.Body.String())
			}
			if got := recorder.Body.String(); got != unauthorizedBdy {
				t.Errorf("body %s, want %s", got, unauthorizedBdy)
			}
		})
	}
}

// The relay's password rows are the ones this route has to verify against. This is the
// end-to-end version of internal/password's corpus: a hash `@node-rs/argon2` produced, sitting
// in the column, logged into through the route.
func TestLoginVerifiesAPasswordHashTheRelayWrote(t *testing.T) {
	h := newAccountHarness(t, "acct_relay_hash", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-relay", "Relay User", "relay@example.com")
	// Produced by `packages/relay/src/password.ts` (@node-rs/argon2, `{ algorithm: 2 }`) and
	// checked into services/api/testdata/password-contract.json as `relay-default`.
	const relayHash = `$argon2id$v=19$m=19456,t=2,p=1$Bm44qgS1Obp3Bx5JXpfBPA$Q6HRJgwa0OtQHbwMMnOLuGdj+ByrCgR1lOrdXeZpxl4`
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "passwordHash" = $1 WHERE "id" = 'u-relay'`, relayHash); err != nil {
		t.Fatalf("seeding the relay-produced hash: %v", err)
	}

	logged := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "relay@example.com", "password": "correct horse battery staple",
	}), http.StatusOK)
	if logged.UserID != "u-relay" {
		t.Errorf("logged in as %q, want u-relay", logged.UserID)
	}
	if recorder := h.post(t, "/auth/login", "", map[string]any{
		"email": "relay@example.com", "password": "correct horse battery stapl",
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("a near-miss password against a relay hash answered %d, want 401", recorder.Code)
	}
}

func TestLoginRefusesAnUnverifiedAddressWhenVerificationIsRequired(t *testing.T) {
	h := newAccountHarness(t, "acct_unverified",
		harnessOptions{requireEmailVerification: true})
	dbtest.SeedUser(t, h.dsn, "u-unver", "Unverified", "unver@example.com")
	// The hash of "correct horse battery staple", produced by the relay.
	const relayHash = `$argon2id$v=19$m=19456,t=2,p=1$Bm44qgS1Obp3Bx5JXpfBPA$Q6HRJgwa0OtQHbwMMnOLuGdj+ByrCgR1lOrdXeZpxl4`
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "passwordHash" = $1 WHERE "id" = 'u-unver'`, relayHash); err != nil {
		t.Fatalf("seeding a hash: %v", err)
	}

	recorder := h.post(t, "/auth/login", "", map[string]any{
		"email": "unver@example.com", "password": "correct horse battery staple",
	})
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status %d, want 403: %s", recorder.Code, recorder.Body.String())
	}
	if got := recorder.Body.String(); got != `{"error":"email not verified"}` {
		t.Errorf("body %s, want the relay's EMAIL_NOT_VERIFIED", got)
	}
	// The 403 is *after* the password check: a wrong password on an unverified account still
	// answers 401, or the route would tell an attacker which addresses exist.
	if wrong := h.post(t, "/auth/login", "", map[string]any{
		"email": "unver@example.com", "password": "wrong",
	}); wrong.Code != http.StatusUnauthorized {
		t.Errorf("a wrong password on an unverified account answered %d, want 401", wrong.Code)
	}
}

// --- refresh: issue #93 ------------------------------------------------------------------------

func TestRefreshRotatesTheTokenAndTheOldOneStopsWorking(t *testing.T) {
	h := newAccountHarness(t, "acct_rotate", harnessOptions{})
	logged := h.registerAndLogin(t, "rotate@example.com")

	rotated := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}), http.StatusOK)
	if rotated.RefreshToken == "" || rotated.RefreshToken == logged.RefreshToken {
		t.Fatalf("refresh returned %q; a rotation must produce a new token", rotated.RefreshToken)
	}
	if rotated.Token == "" {
		t.Error("refresh returned no access token")
	}
	// The successor works.
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": rotated.RefreshToken,
	}); recorder.Code != http.StatusOK {
		t.Errorf("the rotated token was refused: %d %s", recorder.Code, recorder.Body.String())
	}
}

// **Issue #93, the case that actually reaches it: two redemptions at once.**
//
// The sequential replay above is caught by a check the relay has too (`existing.revokedAt !==
// undefined`). #93 is a *race*: the relay reads the row through Prisma outside any transaction,
// takes no lock, and then discards `revokeRefreshToken`'s return value -- so two requests
// arriving together both read "not revoked", both pass, and both mint a successor. A stolen
// token redeemed alongside the legitimate one yields two live sessions and no signal.
//
// Exactly one of the two must succeed here. Which one is not specified: whichever transaction
// takes the row lock first wins, and the loser is a 401 either way.
//
// # Which defence is load-bearing, measured rather than assumed
//
// Two things make this hold, and a single-site mutation sweep says **either alone is enough**:
//
//   - `RefreshTokenByHash`'s `FOR UPDATE`: the second transaction blocks and then re-reads the
//     committed revocation, failing the freshness check.
//   - `RevokeRefreshTokenOnce`'s `WHERE "revokedAt" IS NULL` and the `if !revoked` branch that
//     reads its result: the UPDATE matches no row, and the request is refused.
//
// Deleting either one leaves this test green; deleting both turns it red with two 200s. Both
// stay, because each is the copy that still holds when the other's premise changes -- an
// isolation level other than READ COMMITTED, or a future caller that reads without locking.
// The relay has *neither*, which is why the same request pair produces two sessions there.
func TestTwoSimultaneousRedemptionsOfOneRefreshTokenYieldOneSession(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse_race", harnessOptions{})
	logged := h.registerAndLogin(t, "race@example.com")

	// The overlap is **forced**, not hoped for. Two goroutines released together do not reliably
	// interleave -- measured: the whole request is under a millisecond and one finishes before
	// the other's transaction opens, so the naive version of this test passes against code with
	// no defence at all. So a third transaction takes the row lock first, both requests are then
	// parked inside their own transactions, and the lock is released once both are certainly
	// there.
	blocker, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	presented := hashBearerToken(logged.RefreshToken)
	if _, err := blocker.ExecContext(h.ctx,
		`SELECT "userId" FROM public."RefreshToken" WHERE "tokenHash" = $1 FOR UPDATE`,
		presented); err != nil {
		_ = blocker.Rollback()
		t.Fatalf("taking the blocking lock: %v", err)
	}

	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() {
			results <- h.post(t, "/auth/refresh", "", map[string]any{
				"refreshToken": logged.RefreshToken,
			})
		}()
	}
	// Long enough for both requests to have opened a transaction and blocked on the row -- on
	// the read with the lock in place, on the UPDATE without it. Either way both are past the
	// freshness check's *read* when the blocker lets go, which is the interleaving #93 describes.
	time.Sleep(300 * time.Millisecond)
	if err := blocker.Rollback(); err != nil {
		t.Fatalf("releasing the blocking lock: %v", err)
	}

	statuses := []int{}
	successors := []string{}
	for range 2 {
		recorder := <-results
		statuses = append(statuses, recorder.Code)
		if recorder.Code == http.StatusOK {
			var body refreshBody
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("a 200 body is not a refresh response: %s", recorder.Body.String())
			}
			successors = append(successors, body.RefreshToken)
		}
	}
	if len(successors) != 1 {
		t.Fatalf("%d of two simultaneous redemptions succeeded (statuses %v), want exactly 1.\n"+
			"  This is issue #93: the relay reads the row outside any transaction, takes no lock, "+
			"and discards the revocation's result, so a stolen token redeemed alongside the "+
			"legitimate one produces a second live session.", len(successors), statuses)
	}

	// Under issue #95 (Option A), the losing concurrent request detected reuse of the rotated
	// token and revoked the entire family -- including the winner's successor -- so neither party
	// keeps a live rotation chain.
	var live int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT count(*) FROM public."RefreshToken" WHERE "revokedAt" IS NULL`).Scan(&live); err != nil {
		t.Fatalf("counting live refresh tokens: %v", err)
	}
	if live != 0 {
		t.Errorf("%d live refresh tokens after a concurrent replay, want 0 (family revoked)", live)
	}
	// The loser was a reuse, and issue #95 makes it both refused (family revoked) and noticed:
	// one line, not two, and not zero. A password-login token has no device binding, hence the
	// empty deviceId.
	h.assertOneReuseLine(t, 0, logged.UserID, "", logged.RefreshToken)
	if got := h.logs.reuseLines(t)[0]["familyRevoked"]; got != float64(1) {
		t.Errorf("concurrent replay familyRevoked = %v, want 1", got)
	}
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": successors[0],
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("the winner's successor survived a concurrent replay: %d %s", recorder.Code, recorder.Body.String())
	}
}

// The sequential replay (#93 + #95 Option A): replaying an already-rotated token returns 401,
// writes the audit line, and revokes every still-live descendant in that token's family so a
// thief who refreshed first is evicted too.
func TestARefreshTokenCannotBeRedeemedTwice(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse", harnessOptions{})
	logged := h.registerAndLogin(t, "reuse@example.com")

	first := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}), http.StatusOK)
	// An honest rotation is not a reuse.
	if lines := h.logs.reuseLines(t); len(lines) != 0 {
		t.Fatalf("a first redemption logged %d reuse lines: %v", len(lines), lines)
	}

	replayed := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken})
	if replayed.Code != http.StatusUnauthorized {
		t.Fatalf("a replayed refresh token answered %d, want 401: %s\n"+
			"  This is issue #93: the relay discards revokeRefreshToken's return value and hands "+
			"out a second session.", replayed.Code, replayed.Body.String())
	}
	// Issue #95: the replay is refused, the family is revoked, and it is noticed.
	h.assertOneReuseLine(t, 0, logged.UserID, "", logged.RefreshToken)
	if got := h.logs.reuseLines(t)[0]["familyRevoked"]; got != float64(1) {
		t.Errorf("first replay familyRevoked = %v, want 1", got)
	}

	// Issue #95 Option A: the successor issued by the first rotation was revoked with the family.
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": first.RefreshToken,
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("the successor survived a replay of its predecessor: %d %s",
			recorder.Code, recorder.Body.String())
	}
	// Replaying again once the family is already dead still answers 401 and logs familyRevoked=0.
	since := len(h.logs.reuseLines(t))
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("a second replay answered %d, want 401", recorder.Code)
	}
	h.assertOneReuseLine(t, since, logged.UserID, "", logged.RefreshToken)
	if got := h.logs.reuseLines(t)[since]["familyRevoked"]; got != float64(0) {
		t.Errorf("replay of an already-dead family logged familyRevoked = %v, want 0", got)
	}
}

// Issue #95 Option A across multiple hops and concurrent sessions: replaying the earliest ancestor
// revokes the latest descendant in that rotation chain, while a separate login of the same account
// (even unbound, with deviceId NULL) carries its own familyId and keeps working.
func TestRefreshReplayRevokesDeepChainAndLeavesOtherLoginsAlone(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse_family_isolation", harnessOptions{})
	sessionA := h.registerAndLogin(t, "multi@example.com")
	sessionB := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "multi@example.com", "password": "hunter2-Long-enough",
	}), http.StatusOK)

	hop2 := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": sessionA.RefreshToken,
	}), http.StatusOK)
	hop3 := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": hop2.RefreshToken,
	}), http.StatusOK)

	// Replay the original ancestor (two hops behind hop3).
	if rec := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": sessionA.RefreshToken,
	}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("ancestor replay answered %d, want 401", rec.Code)
	}
	h.assertOneReuseLine(t, 0, sessionA.UserID, "", sessionA.RefreshToken)
	if got := h.logs.reuseLines(t)[0]["familyRevoked"]; got != float64(1) {
		t.Errorf("ancestor replay familyRevoked = %v, want 1", got)
	}

	// hop3 (same family) is dead.
	if rec := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": hop3.RefreshToken,
	}); rec.Code != http.StatusUnauthorized {
		t.Errorf("descendant two hops down survived ancestor replay: %d %s", rec.Code, rec.Body.String())
	}

	// sessionB (same user, separate unbound login -> distinct familyId) is untouched.
	if rec := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": sessionB.RefreshToken,
	}); rec.Code != http.StatusOK {
		t.Errorf("a separate login session was revoked by another family's replay: %d %s",
			rec.Code, rec.Body.String())
	}
}

// Race 2 on #95 Option A: an in-flight rotation of RT2 -> RT3 must not escape a concurrent replay
// of RT1. Without LockAccountForRevocation in revokeRefreshFamily, the replay's READ COMMITTED
// UPDATE would miss uncommitted RT3 and leave it live after the rotation commits.
func TestRefreshReplayWaitsForInFlightDescendantRotationAndRevokesItsSuccessor(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse_inflight_race", harnessOptions{})
	logged := h.registerAndLogin(t, "inflight@example.com")
	rt2 := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}), http.StatusOK)

	handlers := &accountWriteHandlers{routes: h.routes, log: h.routes.Logger}
	writer := accounts.NewWriter(h.database.Writer)
	rotating := make(chan refreshResponse, 1)
	release := make(chan struct{})
	rotated := make(chan error, 1)
	go func() {
		rotated <- writer.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
			resp, err := handlers.rotate(ctx, s, rt2.RefreshToken)
			if err != nil {
				return err
			}
			rotating <- resp
			<-release
			return nil
		})
	}()
	var rt3 refreshResponse
	select {
	case rt3 = <-rotating:
	case err := <-rotated:
		t.Fatalf("in-flight rotation failed before it could be held open: %v", err)
	}

	// Replay RT1 while RT2 -> RT3 is open (holding FOR SHARE on User, RT3 uncommitted).
	replayed := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		replayed <- h.post(t, "/auth/refresh", "", map[string]any{
			"refreshToken": logged.RefreshToken,
		})
	}()
	h.waitForALockWaiter(t)
	close(release)

	if err := <-rotated; err != nil {
		t.Fatalf("in-flight rotation: %v", err)
	}
	rec := <-replayed
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("replay answered %d, want 401: %s", rec.Code, rec.Body.String())
	}
	// RT3 must have been revoked once the in-flight rotation committed.
	if rec := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": rt3.RefreshToken,
	}); rec.Code != http.StatusUnauthorized {
		t.Errorf("successor RT3 of an in-flight rotation survived concurrent ancestor replay: %d %s",
			rec.Code, rec.Body.String())
	}
}

// Deadlock regression test for #95 Option A: three simultaneous redemptions of the same live token
// all hold FOR SHARE on User before the winner commits; releasing tx 1 before running
// revokeRefreshFamily in tx 2 ensures the two losers do not deadlock upgrading FOR SHARE to
// FOR NO KEY UPDATE.
func TestThreeSimultaneousRedemptionsOfOneRefreshTokenDoNotDeadlock(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse_three_way", harnessOptions{})
	logged := h.registerAndLogin(t, "threeway@example.com")

	blocker, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	presented := hashBearerToken(logged.RefreshToken)
	if _, err := blocker.ExecContext(h.ctx,
		`SELECT "userId" FROM public."RefreshToken" WHERE "tokenHash" = $1 FOR UPDATE`,
		presented); err != nil {
		_ = blocker.Rollback()
		t.Fatalf("taking blocking lock: %v", err)
	}

	const racers = 3
	results := make(chan *httptest.ResponseRecorder, racers)
	for range racers {
		go func() {
			results <- h.post(t, "/auth/refresh", "", map[string]any{
				"refreshToken": logged.RefreshToken,
			})
		}()
	}
	time.Sleep(300 * time.Millisecond)
	if err := blocker.Rollback(); err != nil {
		t.Fatalf("releasing blocking lock: %v", err)
	}

	var okCount, unauthCount int
	var winner string
	for range racers {
		rec := <-results
		switch rec.Code {
		case http.StatusOK:
			okCount++
			var body refreshBody
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal 200 body: %v", err)
			}
			winner = body.RefreshToken
		case http.StatusUnauthorized:
			unauthCount++
		default:
			t.Errorf("unexpected status %d (deadlock or 500?): %s", rec.Code, rec.Body.String())
		}
	}
	if okCount != 1 || unauthCount != racers-1 {
		t.Fatalf("got %d 200s and %d 401s, want 1 and %d", okCount, unauthCount, racers-1)
	}
	if rec := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": winner,
	}); rec.Code != http.StatusUnauthorized {
		t.Errorf("winner's successor survived 3-way race: %d %s", rec.Code, rec.Body.String())
	}
}

func TestRefreshRefusesAnExpiredOrUnknownToken(t *testing.T) {
	h := newAccountHarness(t, "acct_refresh_bad", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-exp", "Expired", "exp@example.com")
	// The stored hash is of the raw token, so the fixture has to store the hash the route will
	// compute -- which is the relay's `sha256 -> base64url` and is asserted by using it here.
	expired := "expired-refresh-token"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(expired), "u-exp", "",
		time.Now().Add(-time.Hour).UTC(), false)
	// Bound to a device, so the reuse line's deviceId is asserted non-empty somewhere.
	dbtest.SeedDevice(t, h.dsn, "d-exp", "u-exp", "pk-exp", "desktop", "Laptop", false)
	revoked := "revoked-refresh-token"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(revoked), "u-exp", "d-exp",
		time.Now().Add(time.Hour).UTC(), true)
	// Spent *and* lapsed. Still a reuse: revocation is checked before expiry.
	revokedExpired := "revoked-and-expired-refresh-token"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(revokedExpired), "u-exp", "",
		time.Now().Add(-time.Hour).UTC(), true)

	// Issue #95: only the revoked token is a reuse. An expired or unknown token is an ordinary
	// 401 and must not log, or the audit line drowns in idle clients.
	for _, testCase := range []struct {
		name, token string
		reuse       bool
		deviceID    string
	}{
		{"expired", expired, false, ""},
		{"already revoked", revoked, true, "d-exp"},
		{"never issued", "no-such-token", false, ""},
		{"revoked and expired", revokedExpired, true, ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			since := len(h.logs.reuseLines(t))
			recorder := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": testCase.token})
			if recorder.Code != http.StatusUnauthorized {
				t.Errorf("status %d, want 401: %s", recorder.Code, recorder.Body.String())
			}
			if testCase.reuse {
				h.assertOneReuseLine(t, since, "u-exp", testCase.deviceID, testCase.token)
			} else if lines := h.logs.reuseLines(t)[since:]; len(lines) != 0 {
				t.Errorf("the %q case logged a reuse line: %v", testCase.name, lines)
			}
			h.assertTokenNotLogged(t, testCase.token)
		})
	}
}

// Logout answers `{ok:true}` whatever the token was, which is the relay's behaviour: reporting
// an error would tell an unauthenticated caller whether a token string is live.
func TestLogoutAlwaysSucceedsAndRevokes(t *testing.T) {
	h := newAccountHarness(t, "acct_logout", harnessOptions{})
	logged := h.registerAndLogin(t, "logout@example.com")

	for _, testCase := range []struct{ name, token string }{
		{"a live token", logged.RefreshToken},
		{"the same token again", logged.RefreshToken},
		{"a token that never existed", "never-issued"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := h.post(t, "/auth/logout", "", map[string]any{"refreshToken": testCase.token})
			if recorder.Code != http.StatusOK || recorder.Body.String() != `{"ok":true}` {
				t.Errorf("status %d body %s, want 200 {\"ok\":true}", recorder.Code, recorder.Body.String())
			}
		})
	}
	// And it actually revoked: the logged-out token cannot be refreshed.
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("a logged-out refresh token still refreshes: %d", recorder.Code)
	}
}

// registerAndLogin is the two-request preamble most of the refresh tests need.
func (h *accountHarness) registerAndLogin(t *testing.T, email string) loginBody {
	t.Helper()
	const passphrase = "hunter2-Long-enough"
	if recorder := h.post(t, "/auth/register", "", map[string]any{
		"email": email, "password": passphrase, "displayName": "Test",
	}); recorder.Code != http.StatusOK {
		t.Fatalf("register: %d %s", recorder.Code, recorder.Body.String())
	}
	return decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": email, "password": passphrase,
	}), http.StatusOK)
}

// --- devices -------------------------------------------------------------------------------

func TestRegisteringADeviceIsIdempotentForItsOwner(t *testing.T) {
	h := newAccountHarness(t, "acct_device_idem", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "Owner", "owner@example.com")
	token := h.userToken(t, "u-1")

	body := map[string]any{"publicKey": "pk-1", "kind": "desktop", "name": "laptop"}
	first := decode[deviceBody](t, h.post(t, "/auth/devices", token, body), http.StatusOK)
	if first.DeviceID == "" || first.Kind != "desktop" || first.Name != "laptop" {
		t.Fatalf("registered device is %+v", first)
	}
	if first.RevokedAt != nil {
		t.Error("a fresh device reports a revokedAt")
	}
	// `toISOString()`'s shape, which is what a client parses.
	if _, err := time.Parse("2006-01-02T15:04:05.000Z", first.CreatedAt); err != nil {
		t.Errorf("createdAt %q is not the shape toISOString() produces: %v", first.CreatedAt, err)
	}

	second := decode[deviceBody](t, h.post(t, "/auth/devices", token, body), http.StatusOK)
	if second.DeviceID != first.DeviceID {
		t.Errorf("re-registering one key produced a second device %q; a client's retry must be safe",
			second.DeviceID)
	}
}

func TestRegisteringSomebodyElsesDeviceKeyIs409(t *testing.T) {
	h := newAccountHarness(t, "acct_device_conflict", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedUser(t, h.dsn, "u-2", "Two", "two@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-taken", "cli", "theirs", false)

	recorder := h.post(t, "/auth/devices", h.userToken(t, "u-2"), map[string]any{
		"publicKey": "pk-taken", "kind": "cli", "name": "mine",
	})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status %d, want 409: %s", recorder.Code, recorder.Body.String())
	}
	if got := recorder.Body.String(); got != `{"error":"device key in use"}` {
		t.Errorf("body %s, want the relay's DEVICE_KEY_IN_USE", got)
	}
}

// The one place this service is deliberately kinder than the relay. `Device_publicKey_key` has
// no partial predicate, so re-enrolling a revoked device's key hits the unique index; the relay
// raises P2002 and answers 500, and this answers the 409 the same collision already produces on
// the live branch. See accounts.ErrPublicKeyInUse.
func TestReRegisteringARevokedDeviceKeyIs409RatherThan500(t *testing.T) {
	h := newAccountHarness(t, "acct_device_revoked_key", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-old", "u-1", "pk-old", "cli", "old", true)

	recorder := h.post(t, "/auth/devices", h.userToken(t, "u-1"), map[string]any{
		"publicKey": "pk-old", "kind": "cli", "name": "new",
	})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status %d, want 409: %s", recorder.Code, recorder.Body.String())
	}
}

func TestDeviceRegistrationValidatesTheKindEnum(t *testing.T) {
	h := newAccountHarness(t, "acct_device_kind", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	token := h.userToken(t, "u-1")

	for _, kind := range []string{"", "phone", "CLI", "desktop "} {
		recorder := h.post(t, "/auth/devices", token, map[string]any{
			"publicKey": "pk-" + kind, "kind": kind, "name": "n",
		})
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("kind %q answered %d, want 400: the column is bare text, so this validation "+
				"is the only thing keeping an invented kind out of it", kind, recorder.Code)
		}
	}
}

// The list is unfiltered, revoked devices included -- this is a management view, and a user who
// has just revoked a laptop needs to see that it is revoked rather than watch it vanish.
func TestListingDevicesIncludesRevokedOnes(t *testing.T) {
	h := newAccountHarness(t, "acct_device_list", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-live", "u-1", "pk-live", "web", "browser", false)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", "pk-dead", "cli", "gone", true)
	token := h.userToken(t, "u-1")

	// No cutover has been performed. A read route must not be gated by the writer generation.
	listed := decode[[]deviceBody](t, h.request(t, http.MethodGet, "/auth/devices", token, nil), http.StatusOK)
	if len(listed) != 2 {
		t.Fatalf("listed %d devices, want 2 (revoked ones included)", len(listed))
	}
	revoked := map[string]bool{}
	for _, device := range listed {
		revoked[device.DeviceID] = device.RevokedAt != nil
	}
	if revoked["d-live"] || !revoked["d-dead"] {
		t.Errorf("revocation is misreported: %+v", revoked)
	}

	// An anonymous caller is refused, and a user with no devices gets `[]` rather than `null`.
	if recorder := h.request(t, http.MethodGet, "/auth/devices", "", nil); recorder.Code != http.StatusUnauthorized {
		t.Errorf("an anonymous device list answered %d, want 401", recorder.Code)
	}
	dbtest.SeedUser(t, h.dsn, "u-2", "Two", "two@example.com")
	empty := h.request(t, http.MethodGet, "/auth/devices", h.userToken(t, "u-2"), nil)
	if empty.Body.String() != `[]` {
		t.Errorf("a user with no devices got %s, want []", empty.Body.String())
	}
}

// 401 for a device that does not exist *and* for one that belongs to somebody else, which is
// the relay's answer for both -- so a caller cannot enumerate device ids.
func TestRevokingADeviceRefusesAnythingNotTheCallersWith401(t *testing.T) {
	h := newAccountHarness(t, "acct_device_revoke", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedUser(t, h.dsn, "u-2", "Two", "two@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "cli", "mine", false)
	dbtest.SeedDevice(t, h.dsn, "d-2", "u-2", "pk-2", "cli", "theirs", false)
	token := h.userToken(t, "u-1")

	if recorder := h.request(t, http.MethodDelete, "/auth/devices/d-2", token, nil); recorder.Code != http.StatusUnauthorized {
		t.Errorf("revoking another user's device answered %d, want 401", recorder.Code)
	}
	if recorder := h.request(t, http.MethodDelete, "/auth/devices/d-missing", token, nil); recorder.Code != http.StatusUnauthorized {
		t.Errorf("revoking a device that does not exist answered %d, want 401", recorder.Code)
	}

	if recorder := h.request(t, http.MethodDelete, "/auth/devices/d-1", token, nil); recorder.Code != http.StatusOK {
		t.Fatalf("revoking the caller's own device answered %d: %s", recorder.Code, recorder.Body.String())
	}
	// **Not** idempotent, by decision (#97): a revoked device is no longer one of the caller's,
	// so re-revoking is refused exactly as revoking a stranger's device is. Keeping the two
	// answers identical is what stops the 401 from leaking which of the two happened.
	if recorder := h.request(t, http.MethodDelete, "/auth/devices/d-1", token, nil); recorder.Code != http.StatusUnauthorized {
		t.Errorf("re-revoking answered %d, want 401 (#97: a revoked device is not one of yours)", recorder.Code)
	}
	// The revocation is still *visible*: GET /auth/devices stays unfiltered, so excluding
	// revoked devices from the ownership checks costs the user no history.
	listed := decode[[]deviceBody](t, h.request(t, http.MethodGet, "/auth/devices", token, nil), http.StatusOK)
	if len(listed) != 1 || listed[0].RevokedAt == nil {
		t.Errorf("the revocation is not visible in the list: %+v", listed)
	}
}

// --- challenge / verify ------------------------------------------------------------------------

// Neither route writes, so neither goes through Writer.Do at all -- which is why a deployment
// with no write path configured still authenticates devices and machines.
func TestChallengeAndVerifyResolveBothPrincipalSpaces(t *testing.T) {
	h := newAccountHarness(t, "acct_challenge", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "Device Owner", "owner@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")

	devicePublic, deviceSign := testKeyPair(t)
	machinePublic, machineSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", devicePublic, "cli", "laptop", false)
	dbtest.SeedMachine(t, h.dsn, "m-1", machinePublic, "build box", "u-1", "w-1")

	for _, testCase := range []struct {
		name      string
		publicKey string
		sign      func(nonce string) string
		wantKind  string
		wantID    string
	}{
		{"a device resolves to its user", devicePublic, deviceSign, "user", "u-1"},
		{"a machine resolves to itself", machinePublic, machineSign, "machine", "m-1"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			issued := decode[struct {
				ChallengeID string `json:"challengeId"`
				Nonce       string `json:"nonce"`
			}](t, h.post(t, "/auth/challenge", "", map[string]any{
				"publicKey": testCase.publicKey,
			}), http.StatusOK)
			if issued.ChallengeID == "" || issued.Nonce == "" {
				t.Fatalf("challenge returned %+v", issued)
			}

			verified := decode[struct {
				Token     string `json:"token"`
				Principal struct {
					Kind string `json:"kind"`
					ID   string `json:"id"`
				} `json:"principal"`
			}](t, h.post(t, "/auth/verify", "", map[string]any{
				"challengeId": issued.ChallengeID, "signature": testCase.sign(issued.Nonce),
			}), http.StatusOK)
			if verified.Principal.Kind != testCase.wantKind || verified.Principal.ID != testCase.wantID {
				t.Errorf("resolved %+v, want %s/%s", verified.Principal, testCase.wantKind, testCase.wantID)
			}

			// The token crosses the seam, with the audience its kind requires -- a machine token
			// carrying the user audience would be a confused deputy on every relay product route.
			principal, err := h.relayVerifier(t).Verify(h.ctx, verified.Token)
			if err != nil {
				t.Fatalf("the relay's verifier rejected the token: %v", err)
			}
			if string(principal.Kind) != testCase.wantKind || principal.ID != testCase.wantID {
				t.Errorf("the relay resolved %+v", principal)
			}
		})
	}
}

func TestVerifyRefusesAnUnknownKeyAndAReplay(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_401", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	// A revoked device's key must not authenticate: `findUserByPublicKey` filters on it.
	revokedPublic, revokedSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", revokedPublic, "cli", "gone", true)
	strangerPublic, strangerSign := testKeyPair(t)

	for _, testCase := range []struct {
		name      string
		publicKey string
		sign      func(nonce string) string
		// What the refusal says. A revoked device is told so (#203 §F): only the holder of its
		// secret key can get this far, so the distinction leaks nothing to anyone else, and it is
		// what lets the desktop say "this device was signed out" instead of "sign-in failed".
		wantStatus int
		wantError  string
	}{
		{"a key nobody has enrolled", strangerPublic, strangerSign, http.StatusUnauthorized, "unauthorized"},
		{"a revoked device's key", revokedPublic, revokedSign, http.StatusForbidden, "device revoked"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			issued := decode[struct {
				ChallengeID string `json:"challengeId"`
				Nonce       string `json:"nonce"`
			}](t, h.post(t, "/auth/challenge", "", map[string]any{
				"publicKey": testCase.publicKey,
			}), http.StatusOK)
			refused := decode[struct {
				Error string  `json:"error"`
				Token *string `json:"token"`
			}](t, h.post(t, "/auth/verify", "", map[string]any{
				"challengeId": issued.ChallengeID, "signature": testCase.sign(issued.Nonce),
			}), testCase.wantStatus)
			if refused.Error != testCase.wantError || refused.Token != nil {
				t.Errorf("answered %+v, want error %q and no token", refused, testCase.wantError)
			}
		})
	}

	// A bad signature over a revoked device's key is still the anonymous 401: being told "revoked"
	// requires proving possession of the key, or the route would become an enrolment oracle.
	forged := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": revokedPublic}), http.StatusOK)
	if recorder := h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": forged.ChallengeID, "signature": strangerSign(forged.Nonce),
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("a forged signature over a revoked key answered %d, want 401: %s", recorder.Code, recorder.Body.String())
	}

	// A replay of a successful verification, which the challenge store refuses by consuming.
	devicePublic, deviceSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-live", "u-1", devicePublic, "cli", "laptop", false)
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": devicePublic}), http.StatusOK)
	signature := deviceSign(issued.Nonce)
	if recorder := h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": issued.ChallengeID, "signature": signature,
	}); recorder.Code != http.StatusOK {
		t.Fatalf("the first verification answered %d: %s", recorder.Code, recorder.Body.String())
	}
	if recorder := h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": issued.ChallengeID, "signature": signature,
	}); recorder.Code != http.StatusUnauthorized {
		t.Errorf("a replayed challenge answered %d, want 401", recorder.Code)
	}
}

func TestChallengeRefusesAnEmptyPublicKey(t *testing.T) {
	h := newAccountHarness(t, "acct_challenge_400", harnessOptions{writesUnconfigured: true})
	for _, body := range []any{map[string]any{}, map[string]any{"publicKey": ""}, nil} {
		if recorder := h.post(t, "/auth/challenge", "", body); recorder.Code != http.StatusBadRequest {
			t.Errorf("status %d, want 400 for body %v", recorder.Code, body)
		}
	}
}

// testKeyPair mints an Ed25519 pair encoded as `@cadre/crypto`'s `b64` encodes one: standard,
// padded base64. The signature is over the *decoded* nonce, matching `verifySignature`.
func testKeyPair(t *testing.T) (publicKey string, sign func(nonce string) string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return base64.StdEncoding.EncodeToString(public), func(nonce string) string {
		raw, err := base64.StdEncoding.DecodeString(nonce)
		if err != nil {
			t.Fatalf("the issued nonce is not standard base64: %v", err)
		}
		return base64.StdEncoding.EncodeToString(ed25519.Sign(private, raw))
	}
}

// --- the token-hash contract ---------------------------------------------------------------

// `RefreshToken.tokenHash` is the lookup key, and it is computed by whichever service is serving
// the route. A different digest or encoding here means every token issued before the cutover
// stops resolving after it.
//
// The expected value is `createHash("sha256").update("cadre").digest("base64url")` in Node,
// computed once and written down -- a Go reimplementation of the same expression would prove
// nothing.
func TestBearerTokenHashingMatchesTheRelaysDigest(t *testing.T) {
	const want = "mZ_ZDatFgCiRHb_p5OfsOws-82MIfveEUv7GEC-4MdY"
	if got := hashBearerToken("cadre"); got != want {
		t.Errorf("hashBearerToken(\"cadre\") = %q, want %q -- this is the primary key of "+
			"public.\"RefreshToken\", so a mismatch invalidates every token at the cutover", got, want)
	}
	// Unpadded base64url, like Node's digest encoding: a '=' or a '+' here would be a different
	// primary key for the same token.
	if len(want) != 43 {
		t.Fatal("the expected digest is not 43 characters, so it is not unpadded base64url of 32 bytes")
	}
}

// --- validation, cross-checked against zod ------------------------------------------------------

// The email verdicts below were **produced by the relay's own schema**, not reasoned about:
//
//	node -e "RegisterRequest.safeParse({email, password:'hunter2-Long-enough', displayName:'X'}).success"
//
// against `packages/protocol`'s zod (3.25.76 at the time of writing). `User.email` is the login
// key and carries a unique index, so an address one service will create and the other will not
// recognise is an account that breaks at a rollback rather than a validation nicety.
//
// Note two verdicts that look wrong and are zod's: `a@b-.co` is **accepted** (the regex's domain
// label may end in a hyphen) and `a@localhost` is **rejected** (it requires a dotted domain with
// a two-letter-or-longer final label). An earlier version of validEmail used `net/mail` and got
// both backwards; found in review.
func TestEmailValidationMatchesTheRelaysSchema(t *testing.T) {
	for _, testCase := range []struct {
		email string
		want  bool
	}{
		{"ada@example.com", true},
		{"a@b.co", true},
		{"ADA@EXAMPLE.COM", true},
		{"ada+tag@example.com", true},
		{"ada.lovelace@example.co.uk", true},
		{"o'brien@example.com", true},
		{"a_b@example.com", true},
		{"a-b@example.com", true},
		{"ada@sub.example.com", true},
		{"ada@x.museum", true},
		{"a@b-.co", true},
		{"a@localhost", false},
		{"a@b", false},
		{"a@b.c", false},
		{"a@b..co", false},
		{"a@-b.co", false},
		{".ada@example.com", false},
		{"ada..lovelace@example.com", false},
		{"ada.@example.com", false},
		{"@example.com", false},
		{"ada@", false},
		{"ada example@x.co", false},
		{"Ada <ada@example.com>", false},
		{`"ada"@example.com`, false},
		{"ada@[127.0.0.1]", false},
		{"ada@example.com ", false},
		{"ada@exa_mple.com", false},
		{"ada@example.123", false},
		{"a@b.co.", false},
		{"", false},
		{"ada@example.com\n", false},
	} {
		t.Run(testCase.email, func(t *testing.T) {
			if got := validEmail(testCase.email); got != testCase.want {
				t.Errorf("validEmail(%q) = %v, want %v (the relay's schema)", testCase.email, got, testCase.want)
			}
		})
	}
}

// zod's `.min(8)` counts UTF-16 code units, `len()` counts bytes. Counting bytes accepts
// passwords the relay refuses, which is a policy weakened by a port -- and an account created
// here that could not be created, or logged into, through the relay.
func TestPasswordLengthCountsWhatJavaScriptCounts(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		password string
		want     int
	}{
		{"ascii", "12345678", 8},
		{"three CJK characters are nine bytes", "密码密", 3},
		{"eight CJK characters", "密码密码密码密码", 8},
		{"an emoji is one rune and two code units", "🔐", 2},
		{"four emoji reach the minimum", "🔐🔐🔐🔐", 8},
		{"empty", "", 0},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			if got := jsLength(testCase.password); got != testCase.want {
				t.Errorf("jsLength(%q) = %d, want %d", testCase.password, got, testCase.want)
			}
		})
	}
	// The one that matters end to end: a three-character password the relay refuses.
	short := registerRequest{Email: "a@b.co", Password: "密码密", DisplayName: "X"}
	if short.valid() {
		t.Error("a three-character password was accepted; the relay's .min(8) refuses it")
	}
	long := registerRequest{Email: "a@b.co", Password: "密码密码密码密码", DisplayName: "X"}
	if !long.valid() {
		t.Error("an eight-character password was refused")
	}
}

// A caller's own key registered twice at once is a 200 with one device, not a 409.
//
// The sequential path is idempotent, so a client retrying a request it was unsure about must not
// get a conflict for a device it owns -- which is exactly what a raised unique violation would
// force, because it aborts the transaction and leaves no way to look at the winner. See
// accounts.CreateDevice's `ON CONFLICT DO NOTHING`. Found in review.
func TestTwoSimultaneousRegistrationsOfOneOwnKeyBothSucceed(t *testing.T) {
	h := newAccountHarness(t, "acct_device_race", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "Owner", "owner@example.com")
	token := h.userToken(t, "u-1")
	body := map[string]any{"publicKey": "pk-race", "kind": "desktop", "name": "laptop"}

	// Forced interleaving, as in the refresh race: both requests are parked inside their own
	// transactions before either can insert.
	blocker, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	// A row lock cannot be taken on a row that does not exist yet, so the two are serialised on
	// the *user* row instead -- enough to hold both transactions open past their device read.
	if _, err := blocker.ExecContext(h.ctx,
		`SELECT "id" FROM public."User" WHERE "id" = 'u-1' FOR UPDATE`); err != nil {
		_ = blocker.Rollback()
		t.Fatalf("taking the blocking lock: %v", err)
	}

	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { results <- h.post(t, "/auth/devices", token, body) }()
	}
	time.Sleep(200 * time.Millisecond)
	if err := blocker.Rollback(); err != nil {
		t.Fatalf("releasing the blocking lock: %v", err)
	}

	ids := map[string]bool{}
	for range 2 {
		recorder := <-results
		if recorder.Code != http.StatusOK {
			t.Fatalf("a concurrent registration of the caller's own key answered %d: %s\n"+
				"  The sequential path is idempotent, so a retry must not become a conflict.",
				recorder.Code, recorder.Body.String())
		}
		var device deviceBody
		if err := json.Unmarshal(recorder.Body.Bytes(), &device); err != nil {
			t.Fatalf("a 200 body is not a device: %s", recorder.Body.String())
		}
		ids[device.DeviceID] = true
	}
	if len(ids) != 1 {
		t.Errorf("two devices were created for one public key: %v", ids)
	}

	var rows int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT count(*) FROM public."Device" WHERE "publicKey" = 'pk-race'`).Scan(&rows); err != nil {
		t.Fatalf("counting devices: %v", err)
	}
	if rows != 1 {
		t.Errorf("%d device rows hold that key, want 1", rows)
	}
}

func TestChallengeRefusesAPublicKeyThatCannotBeOne(t *testing.T) {
	h := newAccountHarness(t, "acct_challenge_long_key", harnessOptions{writesUnconfigured: true})
	recorder := h.post(t, "/auth/challenge", "", map[string]any{
		"publicKey": strings.Repeat("A", challenge.MaxPublicKeyLength+1),
	})
	if recorder.Code != http.StatusBadRequest {
		t.Errorf("status %d, want 400: an oversized key must not be retained for the whole TTL",
			recorder.Code)
	}
}

// The mint's re-read (#869) catches a revocation that commits between the device lookup and the
// epoch read. Driven here by handing the mint the stale, un-revoked copy the first lookup would
// have held, while the row is already revoked: the answer must be the same `device revoked` 403
// that `verify` gives (#203 §F), not the anonymous 401, and no token.
func TestAMintRacingItsOwnRevocationIsToldTheDeviceWasRevoked(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_revoke_race", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	public, _ := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-racing", "u-1", public, "desktop", "laptop", true)

	stale := identity.Device{ID: "d-racing", UserID: "u-1", PublicKey: public}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/auth/verify", nil).WithContext(h.ctx)
	(&accountHandlers{routes: h.routes}).mintDeviceAndWrite(recorder, request, public, stale)

	refused := decode[struct {
		Error string  `json:"error"`
		Token *string `json:"token"`
	}](t, recorder, http.StatusForbidden)
	if refused.Error != "device revoked" || refused.Token != nil {
		t.Errorf("answered %+v, want device revoked and no token", refused)
	}
}
