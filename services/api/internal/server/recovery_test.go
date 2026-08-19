package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/identity"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/recovery"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
The recovery read routes, against the relay's own tests.

Each test below names the relay test it mirrors. That naming is the point of the exercise: the
routes were *moved*, so "does this behave correctly" is the wrong default question and "does
this answer what the relay answers" is the right one -- except where a divergence has been
decided on the record, which is then the rule and is cited as such. Issue #97 (revoked devices)
is the one such divergence in this file. Where a rule was only visible in
`packages/relay/src/app.ts` or the two route files rather than in a test, the comment says so.

One behaviour is reproduced that looks like a bug and is not:

  - `GET /auth/recovery/shares/:userId` requires no relationship to the target user at all.
    Holding a device that a share was sealed to *is* the authorization, which is what a
    guardian scheme means.

One is deliberately **not** reproduced. The relay's guardian routes matched against all of the
caller's devices, revoked ones included, while `/auth/recovery/status` right above them filtered
explicitly. Issue #97 decided that divergence in favour of the filter, so the guardian routes
here exclude revoked devices and the tests below pin that at each site.
*/

const (
	testIssuer      = "cadre-api"
	testUserAud     = "cadre-relay"
	testMachineAud  = "cadre-relay-uplink"
	unauthorizedBdy = `{"error":"unauthorized"}`
)

// apiSchema is the schema `cadre-api` owns in these tests, and the one the lifecycle outbox lives
// in. Named rather than repeated, because the Store and the pool must agree.
const apiSchema = "api"

// recoveryHarness is a live mux over a real database, plus a token minter for it.
type recoveryHarness struct {
	handler http.Handler
	issuer  *tokens.Issuer
	dsn     string
	ctx     context.Context
	// database is exposed so the write tests can read back what a route committed through the
	// same pool the routes use.
	database *db.DB
}

// newRecoveryHarness builds the read-only wiring: no writer configured, which is the shape the
// seven mutating routes must answer 501 in. See newWritableHarness for the other one.
func newRecoveryHarness(t *testing.T, name string) *recoveryHarness {
	t.Helper()
	return newHarness(t, name, false)
}

// newHarness builds the mux over a real database. `configureWrites` wires the recovery write
// path; false leaves Writes nil.
func newHarness(t *testing.T, name string, configureWrites bool) *recoveryHarness {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: apiSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	seed := sha256.Sum256([]byte("cadre-api recovery route test seed v1"))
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
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachineAud,
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}

	var writes *recovery.Writer
	if configureWrites {
		writes = recovery.NewWriter(database.Writer)
	}
	handler := New(Config{
		Signer: signer,
		// Turned up for the reason accounts_test.go's harness gives: every request here comes from
		// `httptest`'s single address, and a table-driven case with more than a hundred of them
		// would be asserting the limiter instead of the route.
		RateLimit: RateLimit{Global: ratelimit.Policy{Max: 100_000, Window: time.Minute}},
		Recovery: &RecoveryRoutes{
			Verifier: verifier,
			Recovery: recovery.NewRepository(database.Reader),
			Identity: identity.NewRepository(database.Reader),
			Writes:   writes,
		},
	})
	return &recoveryHarness{handler: handler, issuer: issuer, dsn: dsn, ctx: ctx, database: database}
}

// token mints a bearer token for a principal of the given kind.
func (h *recoveryHarness) token(t *testing.T, kind tokens.Kind, id string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: kind, ID: id, KeyThumbprint: machineKeyThumbprint(t, kind),
	})
	if err != nil {
		t.Fatalf("mint a token: %v", err)
	}
	return token
}

// get issues an authenticated GET. An empty token sends no Authorization header at all.
func (h *recoveryHarness) get(t *testing.T, path, token string) *httptest.ResponseRecorder {
	t.Helper()
	return h.do(t, http.MethodGet, path, token)
}

func (h *recoveryHarness) do(t *testing.T, method, path, token string) *httptest.ResponseRecorder {
	t.Helper()
	return h.send(t, method, path, token, nil)
}

// send issues a request with an optional JSON body. A nil body sends none at all, which is what
// `DELETE /auth/recovery/shares` does.
func (h *recoveryHarness) send(t *testing.T, method, path, token string, body any) *httptest.ResponseRecorder {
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

// decode reads a JSON body, failing the test with the raw bytes when it is not JSON -- a 500
// with an HTML error page is otherwise reported as an inscrutable unmarshal error.
func decode[T any](t *testing.T, recorder *httptest.ResponseRecorder, want int) T {
	t.Helper()
	if recorder.Code != want {
		t.Fatalf("status %d, want %d: %s", recorder.Code, want, recorder.Body.String())
	}
	var body T
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("body is not the expected JSON (%v): %s", err, recorder.Body.String())
	}
	return body
}

type statusBody struct {
	Provisioned        bool     `json:"provisioned"`
	RecoveryPublicKey  *string  `json:"recoveryPublicKey"`
	DevicesMissingWrap []string `json:"devicesMissingWrap"`
}

type shareBody struct {
	ID               string `json:"id"`
	UserID           string `json:"userId"`
	GuardianDeviceID string `json:"guardianDeviceId"`
	Threshold        int    `json:"threshold"`
	TotalShares      int    `json:"totalShares"`
	SealedShare      string `json:"sealedShare"`
	Nonce            string `json:"nonce"`
	SenderPublicKey  string `json:"senderPublicKey"`
}

type orgShareBody struct {
	ID                   string  `json:"id"`
	WorkspaceID          string  `json:"workspaceId"`
	OrgRecoveryPublicKey *string `json:"orgRecoveryPublicKey"`
	AdminDeviceID        string  `json:"adminDeviceId"`
	Threshold            int     `json:"threshold"`
	TotalShares          int     `json:"totalShares"`
	SealedShare          string  `json:"sealedShare"`
	Nonce                string  `json:"nonce"`
	SenderPublicKey      string  `json:"senderPublicKey"`
}

func at(n int) time.Time {
	return time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC).Add(time.Duration(n) * time.Second)
}

// --- GET /auth/recovery/status ------------------------------------------------------------

// Mirrors app.test.ts "provisions once, reports status, serves code-wrap" (the status half)
// and "reports a sibling device missing its wrap, then fulfils it" (the reporting half).
func TestRecoveryStatusReportsProvisioningAndMissingWraps(t *testing.T) {
	h := newRecoveryHarness(t, "status")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "desktop", "D1", false)
	dbtest.SeedDevice(t, h.dsn, "d-2", "u-1", "pk-2", "cli", "D2", false)
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-1", "UPK", "WRAP")
	dbtest.SeedUserRecoveryWrap(t, h.dsn, "u-1", "d-1", "b1", "n1", "s1")

	body := decode[statusBody](t, h.get(t, "/auth/recovery/status", h.token(t, tokens.KindUser, "u-1")), 200)
	if !body.Provisioned {
		t.Error("provisioned is false for a provisioned account")
	}
	if body.RecoveryPublicKey == nil || *body.RecoveryPublicKey != "UPK" {
		t.Errorf("recoveryPublicKey %v", body.RecoveryPublicKey)
	}
	if len(body.DevicesMissingWrap) != 1 || body.DevicesMissingWrap[0] != "d-2" {
		t.Errorf("devicesMissingWrap %v, want [d-2]", body.DevicesMissingWrap)
	}
}

// `devicesMissingWrap` excludes revoked devices: without that, a user who revoked a laptop is
// told forever that it needs a wrap it can never receive.
//
// This is the site issue #97 made the rule for the other five. It was already the behaviour
// here, so this test does not change -- it is the fence the others were brought to.
func TestRecoveryStatusIgnoresRevokedDevices(t *testing.T) {
	h := newRecoveryHarness(t, "status_revoked")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedDevice(t, h.dsn, "d-live", "u-1", "pk-1", "desktop", "Live", false)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", "pk-2", "cli", "Revoked", true)
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-1", "UPK", "WRAP")

	body := decode[statusBody](t, h.get(t, "/auth/recovery/status", h.token(t, tokens.KindUser, "u-1")), 200)
	if len(body.DevicesMissingWrap) != 1 || body.DevicesMissingWrap[0] != "d-live" {
		t.Errorf("devicesMissingWrap %v, want the live device only", body.DevicesMissingWrap)
	}
}

// An un-provisioned account: `provisioned: false`, a *null* key, and an **empty** list --
// `key === null ? [] : ...`. The relay does not list every device as missing a wrap when there
// is no key to wrap.
func TestRecoveryStatusForAnUnprovisionedAccount(t *testing.T) {
	h := newRecoveryHarness(t, "status_unprovisioned")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "desktop", "D1", false)

	recorder := h.get(t, "/auth/recovery/status", h.token(t, tokens.KindUser, "u-1"))
	body := decode[statusBody](t, recorder, 200)
	if body.Provisioned {
		t.Error("provisioned is true for an account with no recovery key")
	}
	if body.RecoveryPublicKey != nil {
		t.Errorf("recoveryPublicKey %q, want null", *body.RecoveryPublicKey)
	}
	if len(body.DevicesMissingWrap) != 0 {
		t.Errorf("devicesMissingWrap %v, want []", body.DevicesMissingWrap)
	}
	// null, not absent: a client reading `recoveryPublicKey` must see the key explicitly
	// cleared rather than have to distinguish undefined from null.
	if !strings.Contains(recorder.Body.String(), `"recoveryPublicKey":null`) {
		t.Errorf("body omits the null key: %s", recorder.Body.String())
	}
	// `[]`, not `null`: a client mapping over the list must not have to null-check it.
	if !strings.Contains(recorder.Body.String(), `"devicesMissingWrap":[]`) {
		t.Errorf("body serialises the empty list as null: %s", recorder.Body.String())
	}
}

// --- GET /auth/recovery/code-wrap and /wrap/:deviceId --------------------------------------

// Mirrors app.test.ts "provisions once, reports status, serves code-wrap" (the code-wrap half).
func TestRecoveryCodeWrap(t *testing.T) {
	h := newRecoveryHarness(t, "code_wrap")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, h.dsn, "u-bare", "Bare", "")
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-1", "UPK", `{"salt":"s","nonce":"n","ciphertext":"c"}`)

	body := decode[map[string]string](t,
		h.get(t, "/auth/recovery/code-wrap", h.token(t, tokens.KindUser, "u-1")), 200)
	if body["recoveryPublicKey"] != "UPK" ||
		body["recoveryCodeWrap"] != `{"salt":"s","nonce":"n","ciphertext":"c"}` {
		t.Errorf("body %v", body)
	}

	// Un-provisioned is 404, not an empty document.
	if got := h.get(t, "/auth/recovery/code-wrap", h.token(t, tokens.KindUser, "u-bare")).Code; got != 404 {
		t.Errorf("status %d for an unprovisioned account, want 404", got)
	}
}

// Mirrors app.test.ts "reports a sibling device missing its wrap, then fulfils it" (the fetch
// half). The relay 404s when *either* the key or the wrap is missing, so both are checked.
func TestRecoveryWrapForDevice(t *testing.T) {
	h := newRecoveryHarness(t, "wrap_for_device")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, h.dsn, "u-nokey", "NoKey", "")
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-1", "UPK", "WRAP")
	dbtest.SeedUserRecoveryWrap(t, h.dsn, "u-1", "d-2", "b2", "n2", "ed1")
	// A wrap for a user who never provisioned a key: present in the table, but the route must
	// still 404 because there is no `recoveryPublicKey` to return alongside it.
	dbtest.SeedUserRecoveryWrap(t, h.dsn, "u-nokey", "d-9", "b9", "n9", "ed9")

	body := decode[map[string]string](t,
		h.get(t, "/auth/recovery/wrap/d-2", h.token(t, tokens.KindUser, "u-1")), 200)
	if body["recoveryPublicKey"] != "UPK" || body["boxed"] != "b2" ||
		body["nonce"] != "n2" || body["senderPublicKey"] != "ed1" {
		t.Errorf("body %v", body)
	}

	for _, tc := range []struct{ name, user, device string }{
		{"no wrap for that device", "u-1", "d-absent"},
		{"a wrap but no recovery key", "u-nokey", "d-9"},
		// The composite primary key is the scoping: another user's device id simply misses.
		{"another user's device", "u-nokey", "d-2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := h.get(t, "/auth/recovery/wrap/"+tc.device,
				h.token(t, tokens.KindUser, tc.user)).Code; got != 404 {
				t.Errorf("status %d, want 404", got)
			}
		})
	}
}

// --- GET /auth/recovery/shares -------------------------------------------------------------

// Mirrors recovery.routes.test.ts "provisions and lists the caller's guardian shares" -- the
// listing half, including that the order is the provisioning order.
func TestGuardianSharesListsTheCallersOwnShares(t *testing.T) {
	h := newRecoveryHarness(t, "shares_own")
	dbtest.SeedUser(t, h.dsn, "u-1", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-2", "Other", "")
	dbtest.SeedRecoveryShare(t, h.dsn, "s-1", "u-1", "d-1", 2, 3, "share-0", "nonce-0", "sender-0", at(1))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-2", "u-1", "d-2", 2, 3, "share-1", "nonce-1", "sender-1", at(2))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-3", "u-1", "d-3", 2, 3, "share-2", "nonce-2", "sender-2", at(3))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-x", "u-2", "d-9", 2, 2, "x", "x", "x", at(4))

	shares := decode[[]shareBody](t,
		h.get(t, "/auth/recovery/shares", h.token(t, tokens.KindUser, "u-1")), 200)
	if len(shares) != 3 {
		t.Fatalf("got %d shares, want the caller's three only", len(shares))
	}
	for index, want := range []string{"d-1", "d-2", "d-3"} {
		if shares[index].GuardianDeviceID != want {
			t.Errorf("share %d is %q, want %q", index, shares[index].GuardianDeviceID, want)
		}
		if shares[index].UserID != "u-1" || shares[index].Threshold != 2 || shares[index].TotalShares != 3 {
			t.Errorf("share %d: %+v", index, shares[index])
		}
	}
	if shares[0].SealedShare != "share-0" || shares[0].Nonce != "nonce-0" ||
		shares[0].SenderPublicKey != "sender-0" {
		t.Errorf("the sealed payload did not reach the response unchanged: %+v", shares[0])
	}
}

// A caller with no shares gets 200 and `[]` -- the relay returns the mapped list unguarded, so
// there is no 404 on this route.
func TestGuardianSharesEmptyListIs200(t *testing.T) {
	h := newRecoveryHarness(t, "shares_own_empty")
	dbtest.SeedUser(t, h.dsn, "u-1", "Owner", "")

	recorder := h.get(t, "/auth/recovery/shares", h.token(t, tokens.KindUser, "u-1"))
	if recorder.Code != 200 {
		t.Fatalf("status %d, want 200", recorder.Code)
	}
	if strings.TrimSpace(recorder.Body.String()) != "[]" {
		t.Errorf("body %q, want []", recorder.Body.String())
	}
}

// --- GET /auth/recovery/shares/:userId -----------------------------------------------------

// Mirrors recovery.routes.test.ts "lets a guardian fetch every share sealed to one of their
// devices": the caller gets exactly the shares whose guardianDeviceId is one of *their* device
// ids, and nothing else from the target user's quorum.
func TestGuardianFetchesSharesSealedToTheirDevices(t *testing.T) {
	h := newRecoveryHarness(t, "shares_guardian")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-guardian", "Guardian", "")
	dbtest.SeedDevice(t, h.dsn, "g-1", "u-guardian", "pk-g1", "desktop", "G1", false)
	dbtest.SeedDevice(t, h.dsn, "g-2", "u-guardian", "pk-g2", "cli", "G2", false)
	dbtest.SeedRecoveryShare(t, h.dsn, "s-1", "u-owner", "g-1", 2, 3, "a", "n", "k", at(1))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-2", "u-owner", "g-2", 2, 3, "b", "n", "k", at(2))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-3", "u-owner", "third-device", 2, 3, "c", "n", "k", at(3))

	shares := decode[[]shareBody](t,
		h.get(t, "/auth/recovery/shares/u-owner", h.token(t, tokens.KindUser, "u-guardian")), 200)
	if len(shares) != 2 {
		t.Fatalf("got %d shares, want the two sealed to the guardian's devices", len(shares))
	}
	got := shares[0].GuardianDeviceID + "," + shares[1].GuardianDeviceID
	if got != "g-1,g-2" {
		t.Errorf("guardian devices %q, want g-1,g-2", got)
	}
	for _, share := range shares {
		if share.GuardianDeviceID == "third-device" {
			t.Error("a share sealed to someone else's device was returned")
		}
	}
}

// Mirrors recovery.routes.test.ts "returns 404 when the caller owns no guardian device for the
// target user". 404 rather than 403: the caller is not forbidden, there is simply nothing held
// for them, and answering 403 would confirm the target has a quorum at all.
func TestGuardianFetchIs404ForAStranger(t *testing.T) {
	h := newRecoveryHarness(t, "shares_guardian_404")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-stranger", "Stranger", "")
	dbtest.SeedDevice(t, h.dsn, "s-dev", "u-stranger", "pk-s", "cli", "S", false)
	dbtest.SeedRecoveryShare(t, h.dsn, "s-1", "u-owner", "d-1", 2, 2, "a", "n", "k", at(1))
	dbtest.SeedRecoveryShare(t, h.dsn, "s-2", "u-owner", "d-2", 2, 2, "b", "n", "k", at(2))

	for _, tc := range []struct{ name, target string }{
		{"a user with a quorum the caller holds none of", "u-owner"},
		{"a user with no shares at all", "u-stranger"},
		{"a user that does not exist", "u-nobody"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := h.get(t, "/auth/recovery/shares/"+tc.target,
				h.token(t, tokens.KindUser, "u-stranger")).Code; got != 404 {
				t.Errorf("status %d, want 404", got)
			}
		})
	}
}

// A revoked device does not match (#97). Holding a device a share was sealed to is the whole
// of this route's authorization, so a revoked device that still matched would be a credential
// revocation did not withdraw -- the case the decision names as the reason to exclude
// everywhere. The share itself is untouched and a live device still fetches it.
func TestGuardianFetchIgnoresRevokedDevices(t *testing.T) {
	h := newRecoveryHarness(t, "shares_guardian_revoked")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-guardian", "Guardian", "")
	dbtest.SeedDevice(t, h.dsn, "g-dead", "u-guardian", "pk-g", "cli", "G", true)
	dbtest.SeedRecoveryShare(t, h.dsn, "s-1", "u-owner", "g-dead", 2, 2, "a", "n", "k", at(1))

	// 404, the same answer a stranger gets: the caller is told nothing about whether the target
	// has a quorum at all.
	if got := h.get(t, "/auth/recovery/shares/u-owner",
		h.token(t, tokens.KindUser, "u-guardian")).Code; got != 404 {
		t.Errorf("status %d, want 404: a revoked device must not unlock a guardian share (#97)", got)
	}

	// A live device of the same guardian still matches, so the filter is on revocation and not
	// on the guardian.
	dbtest.SeedDevice(t, h.dsn, "g-live", "u-guardian", "pk-g2", "cli", "G2", false)
	dbtest.SeedRecoveryShare(t, h.dsn, "s-2", "u-owner", "g-live", 2, 2, "b", "n", "k", at(2))
	if got := h.get(t, "/auth/recovery/shares/u-owner",
		h.token(t, tokens.KindUser, "u-guardian")).Code; got != 200 {
		t.Errorf("status %d, want 200 for a live guardian device", got)
	}
}

// --- GET /workspaces/:id/org-recovery/shares -----------------------------------------------

// Mirrors org-recovery.routes.test.ts "lets an admin provision the workspace org key and list
// shares" (the listing half), and "returns 403 across workspaces".
func TestOrgSharesAreAdminGated(t *testing.T) {
	h := newRecoveryHarness(t, "org_shares")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-admin", "Admin", "")
	dbtest.SeedUser(t, h.dsn, "u-member", "Member", "")
	dbtest.SeedUser(t, h.dsn, "u-viewer", "Viewer", "")
	dbtest.SeedUser(t, h.dsn, "u-outsider", "Outsider", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-admin", "admin")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-member", "member")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-viewer", "viewer")
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-1", "w-1", "OPK", "admin-1", 3, 3, "s0", "n0", "k0", at(1))
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-2", "w-1", "OPK", "admin-2", 3, 3, "s1", "n1", "k1", at(2))

	for _, user := range []string{"u-owner", "u-admin"} {
		shares := decode[[]orgShareBody](t,
			h.get(t, "/workspaces/w-1/org-recovery/shares", h.token(t, tokens.KindUser, user)), 200)
		if len(shares) != 2 || shares[0].AdminDeviceID != "admin-1" {
			t.Errorf("%s got %+v", user, shares)
		}
		if shares[0].WorkspaceID != "w-1" || shares[0].Threshold != 3 || shares[0].TotalShares != 3 {
			t.Errorf("%s got %+v", user, shares[0])
		}
	}

	// canManage is owner|admin. Everything else is 403 -- including a workspace the caller is
	// not in, and one that does not exist (effectiveRole returns null either way).
	for _, tc := range []struct{ name, user, workspace string }{
		{"a member", "u-member", "w-1"},
		{"a viewer", "u-viewer", "w-1"},
		{"a non-member", "u-outsider", "w-1"},
		{"another workspace", "u-owner", "w-absent"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := h.get(t, "/workspaces/"+tc.workspace+"/org-recovery/shares",
				h.token(t, tokens.KindUser, tc.user))
			if recorder.Code != 403 {
				t.Errorf("status %d, want 403", recorder.Code)
			}
			if strings.TrimSpace(recorder.Body.String()) != `{"error":"forbidden"}` {
				t.Errorf("body %q", recorder.Body.String())
			}
		})
	}
}

// A NULL `orgRecoveryPublicKey` (a share predating key generations) must be *omitted* from the
// response object, which is what `toOrgRecoveryShareInfo`'s conditional spread does. Sending
// `null` would be a different document, and the protocol schema types the field as optional
// rather than nullable.
func TestOrgSharesOmitANullGeneration(t *testing.T) {
	h := newRecoveryHarness(t, "org_shares_null_gen")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-owner", "owner")
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-old", "w-1", "", "admin-1", 2, 2, "s", "n", "k", at(1))
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-new", "w-1", "OPK", "admin-2", 2, 2, "s", "n", "k", at(2))

	recorder := h.get(t, "/workspaces/w-1/org-recovery/shares", h.token(t, tokens.KindUser, "u-owner"))
	var raw []map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &raw); err != nil {
		t.Fatalf("body: %v (%s)", err, recorder.Body.String())
	}
	if len(raw) != 2 {
		t.Fatalf("got %d shares", len(raw))
	}
	if _, present := raw[0]["orgRecoveryPublicKey"]; present {
		t.Errorf("a NULL generation was serialised rather than omitted: %v", raw[0])
	}
	if raw[1]["orgRecoveryPublicKey"] != "OPK" {
		t.Errorf("generation %v", raw[1]["orgRecoveryPublicKey"])
	}
	// Both generations are returned. Filtering to the current one would make the archives
	// wrapped to the superseded key permanently unrecoverable.
	if raw[0]["id"] != "o-old" {
		t.Errorf("the superseded generation is missing: %v", raw)
	}
}

// --- GET /workspaces/:id/org-recovery/shares/me --------------------------------------------

// Mirrors org-recovery.routes.test.ts "returns all org shares sealed to the caller's admin
// devices". Note this route is admin-gated *and* device-filtered: both checks apply.
func TestOrgSharesForMe(t *testing.T) {
	h := newRecoveryHarness(t, "org_shares_me")
	dbtest.SeedUser(t, h.dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, h.dsn, "u-admin", "Admin", "")
	dbtest.SeedUser(t, h.dsn, "u-member", "Member", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-admin", "admin")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-member", "member")
	dbtest.SeedDevice(t, h.dsn, "a-1", "u-admin", "pk-a1", "desktop", "A1", false)
	dbtest.SeedDevice(t, h.dsn, "a-2", "u-admin", "pk-a2", "cli", "A2", false)
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-1", "w-1", "OPK", "a-1", 3, 3, "s0", "n0", "k0", at(1))
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-2", "w-1", "OPK", "a-2", 3, 3, "s1", "n1", "k1", at(2))
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-3", "w-1", "OPK", "admin-3", 3, 3, "s2", "n2", "k2", at(3))

	shares := decode[[]orgShareBody](t,
		h.get(t, "/workspaces/w-1/org-recovery/shares/me", h.token(t, tokens.KindUser, "u-admin")), 200)
	if len(shares) != 2 || shares[0].AdminDeviceID != "a-1" || shares[1].AdminDeviceID != "a-2" {
		t.Errorf("shares %+v, want the two sealed to the caller's devices", shares)
	}

	// An admin holding none of the shares gets 404, not an empty list.
	if got := h.get(t, "/workspaces/w-1/org-recovery/shares/me",
		h.token(t, tokens.KindUser, "u-owner")).Code; got != 404 {
		t.Errorf("status %d for an admin with no sealed share, want 404", got)
	}
	// The admin gate runs first, so a member is 403 rather than 404 -- which matters, because
	// 404 would tell a member whether the workspace has an org key.
	if got := h.get(t, "/workspaces/w-1/org-recovery/shares/me",
		h.token(t, tokens.KindUser, "u-member")).Code; got != 403 {
		t.Errorf("status %d for a member, want 403", got)
	}
}

// The second of the two guardian-shaped filters, pinned separately from the first (#97): the
// helper they share is exactly the thing that could quietly start filtering for one route and
// not the other, which is the divergence the issue was filed about.
//
// An admin whose only sealed device is revoked gets 404 -- the answer an admin holding no share
// already gets, so the two remain indistinguishable.
func TestOrgSharesForMeIgnoresRevokedDevices(t *testing.T) {
	h := newRecoveryHarness(t, "org_shares_me_revoked")
	dbtest.SeedUser(t, h.dsn, "u-admin", "Admin", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-admin", "admin")
	dbtest.SeedDevice(t, h.dsn, "a-dead", "u-admin", "pk-ad", "cli", "AD", true)
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-1", "w-1", "OPK", "a-dead", 2, 2, "s0", "n0", "k0", at(1))

	if got := h.get(t, "/workspaces/w-1/org-recovery/shares/me",
		h.token(t, tokens.KindUser, "u-admin")).Code; got != 404 {
		t.Errorf("status %d, want 404: a revoked device must not unlock an org share (#97)", got)
	}

	// A live device of the same admin still matches: the filter is on revocation, not on the
	// admin, and the workspace's shares are otherwise untouched.
	dbtest.SeedDevice(t, h.dsn, "a-live", "u-admin", "pk-al", "cli", "AL", false)
	dbtest.SeedOrgRecoveryShare(t, h.dsn, "o-2", "w-1", "OPK", "a-live", 2, 2, "s1", "n1", "k1", at(2))
	shares := decode[[]orgShareBody](t, h.get(t, "/workspaces/w-1/org-recovery/shares/me",
		h.token(t, tokens.KindUser, "u-admin")), 200)
	if len(shares) != 1 || shares[0].AdminDeviceID != "a-live" {
		t.Errorf("shares %+v, want only the one sealed to the live device", shares)
	}
}

// --- authentication across the whole group -------------------------------------------------

// everyReadRoute is every GET this slice serves, so the two tests below cannot silently miss
// one that was added without a guard.
var everyReadRoute = []string{
	"/auth/recovery/status",
	"/auth/recovery/code-wrap",
	"/auth/recovery/wrap/d-1",
	"/auth/recovery/shares",
	"/auth/recovery/shares/u-1",
	"/workspaces/w-1/org-recovery/shares",
	"/workspaces/w-1/org-recovery/shares/me",
}

// Mirrors app.test.ts "401s without a user bearer token", applied to all seven routes.
func TestEveryRecoveryRouteRejectsAnAnonymousCaller(t *testing.T) {
	h := newRecoveryHarness(t, "anon")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")

	for _, route := range everyReadRoute {
		t.Run(route, func(t *testing.T) {
			recorder := h.get(t, route, "")
			if recorder.Code != 401 {
				t.Errorf("status %d, want 401", recorder.Code)
			}
			if strings.TrimSpace(recorder.Body.String()) != unauthorizedBdy {
				t.Errorf("body %q", recorder.Body.String())
			}
		})
	}
}

// §4.1's "by default": a machine token is a valid credential for the uplink and must not reach
// a product route. Asserted per route rather than once on the middleware, because the claim
// being made is about the *routes* -- that none of them was mounted without the guard.
func TestEveryRecoveryRouteRejectsAMachineToken(t *testing.T) {
	h := newRecoveryHarness(t, "machine")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	// The machine id is deliberately the same string as a real user id: if a route resolved
	// the principal without consulting `kind`, this token would read that user's recovery data.
	machineToken := h.token(t, tokens.KindMachine, "u-1")

	for _, route := range everyReadRoute {
		t.Run(route, func(t *testing.T) {
			recorder := h.get(t, route, machineToken)
			if recorder.Code != 401 {
				t.Errorf("status %d, want 401: a machine credential reached a product route", recorder.Code)
			}
		})
	}
}

// --- the routes this slice deliberately does not serve --------------------------------------

// The seven mutating routes answer 501 with a body no client could read as success, and the
// relay keeps serving them. 501 rather than 404, because 404 on `/auth/recovery/shares` is a
// meaningful answer on the *read* side of the same path and would be indistinguishable from
// "you have no shares".
func TestMutatingRecoveryRoutesAreNotServedHere(t *testing.T) {
	h := newRecoveryHarness(t, "not_served")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-1", "owner")
	token := h.token(t, tokens.KindUser, "u-1")

	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/auth/recovery/provision"},
		// The PUT matters most here of the seven: 404 is what the *GET* on this same path answers
		// for an un-provisioned account, so a deployment that left this route unregistered would be
		// telling a client "you have no recovery key" when it meant "this service does not write".
		{http.MethodPut, "/auth/recovery/code-wrap"},
		{http.MethodPost, "/auth/recovery/wrap"},
		{http.MethodPost, "/auth/recovery/shares"},
		{http.MethodDelete, "/auth/recovery/shares"},
		{http.MethodPost, "/workspaces/w-1/org-recovery"},
		{http.MethodDelete, "/workspaces/w-1/org-recovery"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			recorder := h.do(t, tc.method, tc.path, token)
			if recorder.Code != http.StatusNotImplemented {
				t.Fatalf("status %d, want 501", recorder.Code)
			}
			body := recorder.Body.String()
			// Nothing a client could mistake for success: no `ok`, no `true`.
			if strings.Contains(body, `"ok"`) || strings.Contains(body, "true") {
				t.Errorf("the body could be read as success: %s", body)
			}
			if !strings.Contains(body, "not served") {
				t.Errorf("the body does not say the route is not served here: %s", body)
			}
		})
	}
}

// And the refusal is real: nothing reached the database. Proven by reading the tables back
// after the six attempts above would have written to them.
func TestTheUnservedRoutesWriteNothing(t *testing.T) {
	h := newRecoveryHarness(t, "not_served_no_write")
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-1", "owner")
	token := h.token(t, tokens.KindUser, "u-1")

	// A provisioned account, so the refused rotation below has a wrap it could damage. The other
	// three routes are checked from an empty state, where "nothing was written" is the absence of a
	// row; this one is only meaningful against a row that already exists.
	dbtest.SeedUser(t, h.dsn, "u-prov", "Provisioned", "")
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-prov", "UPK", "WRAP-original")
	provisionedToken := h.token(t, tokens.KindUser, "u-prov")
	h.send(t, http.MethodPut, "/auth/recovery/code-wrap", provisionedToken,
		map[string]any{"recoveryCodeWrap": "WRAP-rotated"})
	if got := decode[map[string]string](t,
		h.get(t, "/auth/recovery/code-wrap", provisionedToken), 200); got["recoveryCodeWrap"] != "WRAP-original" {
		t.Errorf("recoveryCodeWrap is %q: a PUT to a route this service does not serve rotated a "+
			"recovery code, so the user's old code is dead and the new one was never shown to them",
			got["recoveryCodeWrap"])
	}

	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/auth/recovery/provision"},
		{http.MethodPost, "/auth/recovery/shares"},
		{http.MethodPost, "/workspaces/w-1/org-recovery"},
	} {
		h.do(t, tc.method, tc.path, token)
	}

	// The account is still un-provisioned and holds no shares.
	if got := h.get(t, "/auth/recovery/status", token); decode[statusBody](t, got, 200).Provisioned {
		t.Error("a POST to a route this service does not serve provisioned an account")
	}
	shares := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares", token), 200)
	if len(shares) != 0 {
		t.Errorf("shares were written: %+v", shares)
	}
	orgShares := decode[[]orgShareBody](t,
		h.get(t, "/workspaces/w-1/org-recovery/shares", token), 200)
	if len(orgShares) != 0 {
		t.Errorf("org shares were written: %+v", orgShares)
	}
}

// The recovery routes are opt-in. A deployment with no database configured must still serve
// health and the key set rather than panic at wire-up or 500 on every recovery path.
func TestRecoveryRoutesAreAbsentWhenNotConfigured(t *testing.T) {
	seed := sha256.Sum256([]byte("cadre-api recovery absent seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	handler := New(Config{Signer: signer})

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/auth/recovery/status", nil))
	if recorder.Code != http.StatusNotFound {
		t.Errorf("status %d, want 404 when the recovery routes are not configured", recorder.Code)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health", nil))
	if recorder.Code != http.StatusOK {
		t.Errorf("health is %d without a recovery configuration", recorder.Code)
	}
}

// sendRaw issues a request with a body given as literal JSON text, for the cases where the
// exact spelling is the thing under test -- `json.Marshal` would normalise `2.0` to `2` and the
// assertion would be vacuous.
func (h *recoveryHarness) sendRaw(t *testing.T, method, path, token, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}
