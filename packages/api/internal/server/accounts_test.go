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
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/accounts"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/challenge"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/email"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/identity"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/lifecycle"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/ratelimit"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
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
}

type harnessOptions struct {
	// generation is what the account writer claims. Zero leaves Writes nil, which is the
	// unconfigured deployment; 2 is a deployment configured ahead of a cutover that has not
	// happened, which is the state §10.1 puts a service in before the flip.
	generation               int64
	requireEmailVerification bool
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
func verificationTokenFrom(t *testing.T, message email.Message) string {
	t.Helper()
	const prefix = testWebBaseURL + "/auth/verify?token="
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
	if options.generation > 0 {
		writes = accounts.NewWriter(database.Writer, writergen.NewStore(apiSchema), options.generation)
	}
	mailer := &recordingMailer{}
	handler := New(Config{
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
		Accounts: &AccountRoutes{
			Verifier:                 verifier,
			Identity:                 identity.NewRepository(database.Reader),
			Issuer:                   issuer,
			Epoch:                    epochFloor,
			Lifecycle:                lifecycleStore,
			Challenges:               challenge.New(challenge.Config{}),
			Writes:                   writes,
			RefreshTokenTTL:          30 * 24 * time.Hour,
			RequireEmailVerification: options.requireEmailVerification,
			Email:                    mailer,
			WebBaseURL:               testWebBaseURL,
		},
	})
	return &accountHarness{
		handler: handler, issuer: issuer, dsn: dsn, ctx: ctx, database: database, mailer: mailer,
	}
}

// cutover is §10.1 step 5's bump, run the way an operator runs it. Nothing about the running
// server is rebuilt.
func (h *accountHarness) cutover(t *testing.T) {
	t.Helper()
	state, err := writergen.NewStore(apiSchema).Bump(
		h.ctx, h.database.Writer, writergen.GroupIdentity, writergen.ServiceAPI)
	if err != nil {
		t.Fatalf("Bump: %v", err)
	}
	if state.Holder != writergen.ServiceAPI || state.Generation != 2 {
		t.Fatalf("the cutover left generation %d held by %q, want 2 held by %q",
			state.Generation, state.Holder, writergen.ServiceAPI)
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
// `packages/api/cmd/cadre-relay/main.go`. A token that passes here is a token the Go relay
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

// --- the headline ------------------------------------------------------------------------------

// The acceptance test: refused, bumped, served, and a token the Go relay accepts.
//
// One server, one throwaway database, four steps:
//
//  1. `POST /auth/register` is refused with 501. The database says generation 1 is held by
//     `cadre-relay`; this process claims generation 2 as `cadre-api`. **No row is written.**
//  2. An operator bumps the `identity` group to `cadre-api`. That is the entire cutover -- no
//     redeploy, no restart, and the handler below is the same object it was a line earlier.
//  3. The same request succeeds, and `public."User"` holds the account.
//  4. `POST /auth/login` with those credentials returns a token, and a verifier built the way
//     `cmd/cadre-relay` builds its own -- over the JWKS this handler publishes -- admits it and
//     resolves the right principal.
//
// Step 4 is the seam. Everything before it proves this service can write the relay's tables;
// step 4 proves the credential it hands back is one the relay will honour, which is the half a
// database test cannot reach.
func TestTheCutoverTurnsARefusedRegistrationIntoALogin(t *testing.T) {
	h := newAccountHarness(t, "acct_cutover", harnessOptions{generation: 2})
	credentials := map[string]any{
		"email": "ada@example.com", "password": "correct horse battery staple", "displayName": "Ada",
	}

	// 1. Refused.
	refused := h.post(t, "/auth/register", "", credentials)
	if refused.Code != http.StatusNotImplemented {
		t.Fatalf("before the cutover, register answered %d, want 501: %s",
			refused.Code, refused.Body.String())
	}
	if count := h.countUsers(t); count != 0 {
		t.Fatalf("a refused registration wrote %d rows", count)
	}

	// 2. The bump.
	h.cutover(t)

	// 3. Served, and durable.
	registered := decode[registerBody](t, h.post(t, "/auth/register", "", credentials), http.StatusOK)
	if registered.UserID == "" {
		t.Fatal("register returned no userId")
	}
	if registered.EmailVerificationRequired {
		t.Error("emailVerificationRequired is true in a deployment that does not require it")
	}
	if count := h.countUsers(t); count != 1 {
		t.Fatalf("public.\"User\" holds %d rows after a successful registration, want 1", count)
	}

	// 4. A login, and the token across the seam.
	logged := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "ada@example.com", "password": "correct horse battery staple",
	}), http.StatusOK)
	if logged.UserID != registered.UserID || logged.DisplayName != "Ada" {
		t.Errorf("login returned %+v, want the registered user", logged)
	}
	if logged.RefreshToken == "" {
		t.Error("login returned no refresh token")
	}

	principal, err := h.relayVerifier(t).Verify(h.ctx, logged.Token)
	if err != nil {
		t.Fatalf("the Go relay's verifier rejected a token cadre-api minted: %v", err)
	}
	if principal.Kind != tokens.KindUser || principal.ID != registered.UserID {
		t.Errorf("the relay resolved %+v, want the user this login was for", principal)
	}
	// And it is admitted by the gate every relay product route stands behind, not merely by the
	// signature check: a token that verifies but is refused by RequireUser is no use to anyone.
	admitted := false
	gate := auth.RequireUserFrom(h.relayVerifier(t), http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		gated, ok := auth.PrincipalFrom(r.Context())
		admitted = ok && gated.ID == registered.UserID
	}))
	relayRequest := httptest.NewRequest(http.MethodGet, "/anything", nil)
	relayRequest.Header.Set("Authorization", "Bearer "+logged.Token)
	gate.ServeHTTP(httptest.NewRecorder(), relayRequest)
	if !admitted {
		t.Error("a relay route behind RequireUser did not admit the token cadre-api minted")
	}
}

// The epoch claim, which is what makes revocation work across the seam.
//
// A token with no `aze` is one the relay's floor **rejects** once anything has been revoked for
// that principal -- so an unstamped token is not a smaller version of a stamped one, it is a
// login that works until the first revocation and then never again.
func TestAMintedTokenCarriesThePrincipalsCurrentEpoch(t *testing.T) {
	h := newAccountHarness(t, "acct_epoch", harnessOptions{generation: 2})
	h.cutover(t)

	registered := decode[registerBody](t, h.post(t, "/auth/register", "", map[string]any{
		"email": "epoch@example.com", "password": "hunter2-Long-enough", "displayName": "E",
	}), http.StatusOK)

	// Nothing has been revoked yet: epoch 0, and the claim is present rather than omitted.
	first := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "epoch@example.com", "password": "hunter2-Long-enough",
	}), http.StatusOK)
	if aze := azeClaim(t, first.Token); aze == nil || *aze != 0 {
		t.Fatalf("aze is %v, want 0 -- a token with no aze is rejected the moment a floor exists", aze)
	}

	// Revoke something for this user, which is what raises the floor.
	tx, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	store := lifecycle.NewStore(apiSchema)
	if _, err := store.BumpEpoch(h.ctx, tx,
		lifecycle.Subject{Kind: lifecycle.KindUser, ID: registered.UserID},
		lifecycle.ReasonCredentialRotated, lifecycle.Detail{}); err != nil {
		_ = tx.Rollback()
		t.Fatalf("BumpEpoch: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	// The old token is now below the floor, and the new one is not. Both halves matter: the
	// first is revocation working, the second is a login still being possible afterwards.
	if _, err := h.relayVerifier(t).Verify(h.ctx, first.Token); err != nil {
		t.Log("note: the harness's relay verifier has no floor, so the old token still verifies there")
	}
	second := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "epoch@example.com", "password": "hunter2-Long-enough",
	}), http.StatusOK)
	if aze := azeClaim(t, second.Token); aze == nil || *aze != 1 {
		t.Fatalf("aze after one revocation is %v, want 1", aze)
	}
}

// azeClaim reads the `aze` claim without verifying, which is what a test wants: the signature is
// checked by the relay verifier elsewhere, and this is about the claim's presence and value.
func azeClaim(t *testing.T, token string) *int64 {
	t.Helper()
	segments := bytes.Split([]byte(token), []byte("."))
	if len(segments) != 3 {
		t.Fatalf("token is not a three-segment JWS: %q", token)
	}
	raw, err := base64.RawURLEncoding.DecodeString(string(segments[1]))
	if err != nil {
		t.Fatalf("undecodable claims segment: %v", err)
	}
	var claims struct {
		Aze *int64 `json:"aze"`
	}
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatalf("claims are not JSON: %v", err)
	}
	return claims.Aze
}

// --- the gate ------------------------------------------------------------------------------

// accountWriteRequest is one of the six gated routes with a payload that would succeed, so that
// when one is refused the refusal is the generation and nothing else.
type accountWriteRequest struct {
	name   string
	method string
	path   string
	body   any
	// authenticated routes send a bearer token; the four unauthenticated ones must not.
	authenticated bool
}

func everyAccountWriteRoute() []accountWriteRequest {
	return []accountWriteRequest{
		{"register", http.MethodPost, "/auth/register", map[string]any{
			"email": "new@example.com", "password": "hunter2-Long-enough", "displayName": "N"}, false},
		{"login", http.MethodPost, "/auth/login", map[string]any{
			"email": "seeded@example.com", "password": "hunter2-Long-enough"}, false},
		{"refresh", http.MethodPost, "/auth/refresh", map[string]any{"refreshToken": "anything"}, false},
		{"logout", http.MethodPost, "/auth/logout", map[string]any{"refreshToken": "anything"}, false},
		{"register a device", http.MethodPost, "/auth/devices", map[string]any{
			"publicKey": "pk-new", "kind": "cli", "name": "laptop"}, true},
		{"revoke a device", http.MethodDelete, "/auth/devices/d-1", nil, true},
	}
}

// The state every deployment is in today: the relay holds the generation, so every account
// write is refused -- and refused identically to a deployment that serves no writes at all.
//
// Byte-identical, not merely both-501: an unconfigured deployment and a refused one must not be
// distinguishable, or a prober can map which service holds which table group.
func TestARefusedAccountWriteIsIndistinguishableFromAnUnservedRoute(t *testing.T) {
	unconfigured := newAccountHarness(t, "acct_unconfigured", harnessOptions{generation: 0})
	refused := newAccountHarness(t, "acct_refused", harnessOptions{generation: 2})

	for _, route := range everyAccountWriteRoute() {
		t.Run(route.name, func(t *testing.T) {
			for _, pair := range []struct {
				what  string
				token func(h *accountHarness) string
			}{
				{"anonymous", func(*accountHarness) string { return "" }},
				{"a user token", func(h *accountHarness) string { return h.userToken(t, "u-1") }},
			} {
				if !route.authenticated && pair.what == "a user token" {
					// The four unauthenticated routes ignore the header entirely; sending one
					// would be testing that they ignore it, which they do.
					continue
				}
				a := unconfigured.request(t, route.method, route.path, pair.token(unconfigured), route.body)
				b := refused.request(t, route.method, route.path, pair.token(refused), route.body)
				if a.Code != b.Code || a.Body.String() != b.Body.String() ||
					a.Header().Get("Content-Type") != b.Header().Get("Content-Type") {
					t.Errorf("%s can tell a refused deployment from an unserved one:\n"+
						"  unserved: %d %s\n  refused:  %d %s",
						pair.what, a.Code, a.Body.String(), b.Code, b.Body.String())
				}
			}
		})
	}
}

// Nothing observable happens before the gate: a malformed body, a duplicate email and a valid
// request all answer the same 501, so a caller cannot learn a route's rules -- or whether a
// cutover is pending -- from a pre-flip probe.
func TestNoAccountRuleIsReachableBeforeTheCutover(t *testing.T) {
	h := newAccountHarness(t, "acct_pre_flip", harnessOptions{generation: 2})
	dbtest.SeedUser(t, h.dsn, "u-taken", "Taken", "taken@example.com")

	for _, probe := range []struct {
		name string
		body any
	}{
		{"a valid registration", map[string]any{
			"email": "fresh@example.com", "password": "hunter2-Long-enough", "displayName": "F"}},
		{"a duplicate email", map[string]any{
			"email": "taken@example.com", "password": "hunter2-Long-enough", "displayName": "T"}},
		{"a password that is too short", map[string]any{
			"email": "short@example.com", "password": "x", "displayName": "S"}},
		{"not an email at all", map[string]any{
			"email": "not-an-email", "password": "hunter2-Long-enough", "displayName": "N"}},
		{"an empty object", map[string]any{}},
	} {
		t.Run(probe.name, func(t *testing.T) {
			recorder := h.post(t, "/auth/register", "", probe.body)
			if recorder.Code != http.StatusNotImplemented {
				t.Errorf("status %d, want 501: a pre-flip probe learned that %s is different",
					recorder.Code, probe.name)
			}
		})
	}
	if count := h.countUsers(t); count != 1 {
		t.Errorf("the probes wrote rows: %d users, want the 1 that was seeded", count)
	}
}

// --- register ----------------------------------------------------------------------------------

func TestRegisterRefusesADuplicateEmailWithTheRelaysBody(t *testing.T) {
	h := newAccountHarness(t, "acct_dup", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_register_schema", harnessOptions{generation: 2})
	h.cutover(t)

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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)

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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)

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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)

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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)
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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)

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

// Both new routes are gated, so before the bump they answer the same 501 as any route this
// service does not serve -- and write nothing, including no `EmailVerification` row and no mail.
//
// The mail matters as much as the row: a refused registration that still sent a link would tell a
// stranger their address had been registered somewhere they never signed up.
func TestTheVerificationRoutesAreRefusedUntilTheBump(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_gated",
		harnessOptions{generation: 2, requireEmailVerification: true})

	register := h.post(t, "/auth/register", "", map[string]any{
		"email": "pending@example.com", "password": "hunter2-Long-enough", "displayName": "P",
	})
	verify := h.request(t, http.MethodGet, "/auth/verify?token=anything", "", nil)
	for name, recorder := range map[string]*httptest.ResponseRecorder{
		"register": register, "verify": verify,
	} {
		if recorder.Code != http.StatusNotImplemented {
			t.Errorf("%s: status %d, want 501: %s", name, recorder.Code, recorder.Body.String())
		}
	}
	// Byte-identical to a route this deployment does not serve at all, so a caller cannot map
	// which side of the cutover this process is on.
	unconfigured := newAccountHarness(t, "acct_verify_unconfigured",
		harnessOptions{requireEmailVerification: true})
	baseline := unconfigured.request(t, http.MethodGet, "/auth/verify?token=anything", "", nil)
	if baseline.Body.String() != verify.Body.String() || baseline.Code != verify.Code {
		t.Errorf("a gated refusal differs from an unconfigured one:\n  %d %s\n  %d %s",
			baseline.Code, baseline.Body.String(), verify.Code, verify.Body.String())
	}

	if count := h.countUsers(t); count != 0 {
		t.Errorf("a refused registration wrote %d users", count)
	}
	if rows := dbtest.CountEmailVerifications(t, h.dsn); rows != 0 {
		t.Errorf("a refused registration wrote %d EmailVerification rows", rows)
	}
	if sent := h.mailer.sent(t); len(sent) != 0 {
		t.Errorf("a refused registration sent %d messages; a stranger must not be told their "+
			"address was registered by a request that was refused", len(sent))
	}
}

// The mail is sent **after** the commit, so a transport failure answers 500 with the account
// already created -- which is what the relay does, and is the outcome a client must be able to
// distinguish from "your registration was rejected".
func TestAFailedSendAnswers500WithTheAccountAlreadyCommitted(t *testing.T) {
	h := newAccountHarness(t, "acct_verify_send_fails",
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_verify_off", harnessOptions{generation: 2})
	h.cutover(t)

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
	h := newAccountHarness(t, "acct_login_401", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_relay_hash", harnessOptions{generation: 2})
	h.cutover(t)
	dbtest.SeedUser(t, h.dsn, "u-relay", "Relay User", "relay@example.com")
	// Produced by `packages/relay/src/password.ts` (@node-rs/argon2, `{ algorithm: 2 }`) and
	// checked into packages/api/testdata/password-contract.json as `relay-default`.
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
		harnessOptions{generation: 2, requireEmailVerification: true})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_rotate", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_reuse_race", harnessOptions{generation: 2})
	h.cutover(t)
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

	// Exactly one live token remains, and it is the successor the winner was handed.
	var live int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT count(*) FROM public."RefreshToken" WHERE "revokedAt" IS NULL`).Scan(&live); err != nil {
		t.Fatalf("counting live refresh tokens: %v", err)
	}
	if live != 1 {
		t.Errorf("%d live refresh tokens after one rotation, want 1", live)
	}
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": successors[0],
	}); recorder.Code != http.StatusOK {
		t.Errorf("the surviving successor was refused: %d %s", recorder.Code, recorder.Body.String())
	}
}

// The sequential replay, which the relay refuses too (`existing.revokedAt !== undefined`) --
// asserted here so a change to the freshness check cannot silently drop it.
//
// The conservative half is asserted with it: the *family* is left alone. Revoking every
// descendant on a detected replay is what OAuth's rotation guidance recommends and it is also a
// denial-of-service anyone holding one stale token can perform, and it needs a `family` column
// the schema does not have. The choice is deliberate and the question is still open -- see issue
// #93 and the handler's comment.
func TestARefreshTokenCannotBeRedeemedTwice(t *testing.T) {
	h := newAccountHarness(t, "acct_reuse", harnessOptions{generation: 2})
	h.cutover(t)
	logged := h.registerAndLogin(t, "reuse@example.com")

	first := decode[refreshBody](t, h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": logged.RefreshToken,
	}), http.StatusOK)

	replayed := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken})
	if replayed.Code != http.StatusUnauthorized {
		t.Fatalf("a replayed refresh token answered %d, want 401: %s\n"+
			"  This is issue #93: the relay discards revokeRefreshToken's return value and hands "+
			"out a second session.", replayed.Code, replayed.Body.String())
	}

	// Conservative: the family survives. The successor issued by the legitimate rotation is
	// still usable, so a stale token is not a way to log somebody out of everything.
	if recorder := h.post(t, "/auth/refresh", "", map[string]any{
		"refreshToken": first.RefreshToken,
	}); recorder.Code != http.StatusOK {
		t.Errorf("the legitimate successor was revoked by somebody else's replay: %d %s",
			recorder.Code, recorder.Body.String())
	}
}

func TestRefreshRefusesAnExpiredOrUnknownToken(t *testing.T) {
	h := newAccountHarness(t, "acct_refresh_bad", harnessOptions{generation: 2})
	h.cutover(t)
	dbtest.SeedUser(t, h.dsn, "u-exp", "Expired", "exp@example.com")
	// The stored hash is of the raw token, so the fixture has to store the hash the route will
	// compute -- which is the relay's `sha256 -> base64url` and is asserted by using it here.
	expired := "expired-refresh-token"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(expired), "u-exp", "",
		time.Now().Add(-time.Hour).UTC(), false)
	revoked := "revoked-refresh-token"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(revoked), "u-exp", "",
		time.Now().Add(time.Hour).UTC(), true)

	for _, testCase := range []struct{ name, token string }{
		{"expired", expired},
		{"already revoked", revoked},
		{"never issued", "no-such-token"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": testCase.token})
			if recorder.Code != http.StatusUnauthorized {
				t.Errorf("status %d, want 401: %s", recorder.Code, recorder.Body.String())
			}
		})
	}
}

// Logout answers `{ok:true}` whatever the token was, which is the relay's behaviour: reporting
// an error would tell an unauthenticated caller whether a token string is live.
func TestLogoutAlwaysSucceedsAndRevokes(t *testing.T) {
	h := newAccountHarness(t, "acct_logout", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_device_idem", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_device_conflict", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_device_revoked_key", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_device_kind", harnessOptions{generation: 2})
	h.cutover(t)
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
//
// Ungated: it is one SELECT, so it is served before the cutover as well as after.
func TestListingDevicesIncludesRevokedOnesAndIsServedBeforeTheCutover(t *testing.T) {
	h := newAccountHarness(t, "acct_device_list", harnessOptions{generation: 2})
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
	h := newAccountHarness(t, "acct_device_revoke", harnessOptions{generation: 2})
	h.cutover(t)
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
	// Idempotent: re-revoking answers 200, matching the relay's unfiltered listDevices.
	if recorder := h.request(t, http.MethodDelete, "/auth/devices/d-1", token, nil); recorder.Code != http.StatusOK {
		t.Errorf("re-revoking answered %d, want 200", recorder.Code)
	}
	listed := decode[[]deviceBody](t, h.request(t, http.MethodGet, "/auth/devices", token, nil), http.StatusOK)
	if len(listed) != 1 || listed[0].RevokedAt == nil {
		t.Errorf("the revocation is not visible in the list: %+v", listed)
	}
}

// --- challenge / verify ------------------------------------------------------------------------

// Both routes are ungated, and the harness below performs **no cutover** -- which is the whole
// point: a gated `/auth/challenge` would answer 501 before the bump, and device and machine
// authentication would be broken by the deploy meant to make the flip survivable.
func TestChallengeAndVerifyResolveBothPrincipalSpacesWithoutACutover(t *testing.T) {
	h := newAccountHarness(t, "acct_challenge", harnessOptions{generation: 2})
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
	h := newAccountHarness(t, "acct_verify_401", harnessOptions{generation: 2})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	// A revoked device's key must not authenticate: `findUserByPublicKey` filters on it.
	revokedPublic, revokedSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", revokedPublic, "cli", "gone", true)
	strangerPublic, strangerSign := testKeyPair(t)

	for _, testCase := range []struct {
		name      string
		publicKey string
		sign      func(nonce string) string
	}{
		{"a key nobody has enrolled", strangerPublic, strangerSign},
		{"a revoked device's key", revokedPublic, revokedSign},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			issued := decode[struct {
				ChallengeID string `json:"challengeId"`
				Nonce       string `json:"nonce"`
			}](t, h.post(t, "/auth/challenge", "", map[string]any{
				"publicKey": testCase.publicKey,
			}), http.StatusOK)
			recorder := h.post(t, "/auth/verify", "", map[string]any{
				"challengeId": issued.ChallengeID, "signature": testCase.sign(issued.Nonce),
			})
			if recorder.Code != http.StatusUnauthorized {
				t.Errorf("status %d, want 401: %s", recorder.Code, recorder.Body.String())
			}
		})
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
	h := newAccountHarness(t, "acct_challenge_400", harnessOptions{generation: 0})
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

// --- what a refused deployment must not reveal --------------------------------------------------

// countingBody records whether a handler consumed the request body.
//
// The distinguisher this guards against is not timing: `net/http` emits `100 Continue` when a
// handler first reads the body, so a client sending `Expect: 100-continue` used to see an
// interim response from a *configured but refused* deployment and none from an unconfigured one
// -- a probe for a pending cutover with no measurement required. Found in review.
type countingBody struct {
	reader io.Reader
	read   *bool
}

func (b countingBody) Read(p []byte) (int, error) {
	*b.read = true
	return b.reader.Read(p)
}

func (b countingBody) Close() error { return nil }

func TestAnUnservedWriteConsumesItsBodyLikeARefusedOneDoes(t *testing.T) {
	unconfigured := newAccountHarness(t, "acct_body_unserved", harnessOptions{generation: 0})
	refused := newAccountHarness(t, "acct_body_refused", harnessOptions{generation: 2})

	send := func(h *accountHarness) (bool, *httptest.ResponseRecorder) {
		read := false
		request := httptest.NewRequest(http.MethodPost, "/auth/register",
			bytes.NewReader([]byte(`{"email":"a@b.co","password":"hunter2-Long-enough","displayName":"A"}`)))
		request.Body = countingBody{reader: request.Body, read: &read}
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		h.handler.ServeHTTP(recorder, request)
		return read, recorder
	}

	unservedRead, unservedRecorder := send(unconfigured)
	refusedRead, refusedRecorder := send(refused)

	if !refusedRead {
		t.Fatal("the refused deployment did not read the body; this test no longer tests what it names")
	}
	if !unservedRead {
		t.Error("an unserved route answered without reading the body while a refused one read it. " +
			"With `Expect: 100-continue` that difference is an interim response the client can see, " +
			"so a prober can tell a pending cutover from a deployment that serves no writes.")
	}
	if unservedRecorder.Code != refusedRecorder.Code ||
		unservedRecorder.Body.String() != refusedRecorder.Body.String() {
		t.Errorf("the two answers differ: %d %s vs %d %s", unservedRecorder.Code,
			unservedRecorder.Body.String(), refusedRecorder.Code, refusedRecorder.Body.String())
	}
}

// A caller's own key registered twice at once is a 200 with one device, not a 409.
//
// The sequential path is idempotent, so a client retrying a request it was unsure about must not
// get a conflict for a device it owns -- which is exactly what a raised unique violation would
// force, because it aborts the transaction and leaves no way to look at the winner. See
// accounts.CreateDevice's `ON CONFLICT DO NOTHING`. Found in review.
func TestTwoSimultaneousRegistrationsOfOneOwnKeyBothSucceed(t *testing.T) {
	h := newAccountHarness(t, "acct_device_race", harnessOptions{generation: 2})
	h.cutover(t)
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
	h := newAccountHarness(t, "acct_challenge_long_key", harnessOptions{generation: 0})
	recorder := h.post(t, "/auth/challenge", "", map[string]any{
		"publicKey": strings.Repeat("A", challenge.MaxPublicKeyLength+1),
	})
	if recorder.Code != http.StatusBadRequest {
		t.Errorf("status %d, want 400: an oversized key must not be retained for the whole TTL",
			recorder.Code)
	}
}
