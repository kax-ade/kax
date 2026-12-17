package server

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kax-ade/kax/services/api/internal/dbtest"
	"github.com/kax-ade/kax/services/api/internal/tokens"
)

/*
The seven mutating recovery routes.

Most of this file is about a route *refusing*, because refusing is what these routes do in every
deployment that exists today: the relay holds generation 1 of the `identity` group and this
service holds none. The behavioural tests -- each one named for the relay test it mirrors -- run
against a harness that has performed the cutover in its own throwaway database, which is the only
place the transfer is ever performed.

TestTheCutoverTurnsARefusalIntoAWrite is the one to read first. It is the whole slice in one
function: the same request, refused; a generation bump; the same request, succeeding.
*/

// newWritableHarness builds the mux with the recovery write path configured.
func newWritableHarness(t *testing.T, name string) *recoveryHarness {
	t.Helper()
	return newHarness(t, name, true)
}

// --- payload builders ------------------------------------------------------------------------

func provisionBody(deviceWraps ...string) map[string]any {
	wraps := make([]map[string]any, 0, len(deviceWraps))
	for _, id := range deviceWraps {
		wraps = append(wraps, map[string]any{
			"deviceId": id, "boxed": "boxed-" + id, "nonce": "nonce-" + id, "senderPublicKey": "spk-" + id,
		})
	}
	return map[string]any{"recoveryPublicKey": "UPK", "recoveryCodeWrap": "WRAP", "deviceWraps": wraps}
}

func sharesBody(userID string, guardianDeviceIDs ...string) map[string]any {
	shares := make([]map[string]any, 0, len(guardianDeviceIDs))
	for _, id := range guardianDeviceIDs {
		shares = append(shares, map[string]any{
			"guardianDeviceId": id, "sealedShare": "sealed-" + id,
			"nonce": "nonce-" + id, "senderPublicKey": "spk-" + id,
		})
	}
	return map[string]any{
		"userId": userID, "threshold": 2, "totalShares": len(guardianDeviceIDs), "shares": shares,
	}
}

func orgBody(key string, adminDeviceIDs ...string) map[string]any {
	shares := make([]map[string]any, 0, len(adminDeviceIDs))
	for _, id := range adminDeviceIDs {
		shares = append(shares, map[string]any{
			"adminDeviceId": id, "sealedShare": "sealed-" + id,
			"nonce": "nonce-" + id, "senderPublicKey": "spk-" + id,
		})
	}
	return map[string]any{
		"orgRecoveryPublicKey": key, "threshold": 2, "totalShares": len(adminDeviceIDs), "shares": shares,
	}
}

// writeRequest is one of the seven routes with a payload that would succeed.
type writeRequest struct {
	name   string
	method string
	path   string
	body   any
}

// everyWriteRoute is a valid, authorized request to each of the seven -- so that when one of them
// is refused, the refusal is the generation and nothing else.
func everyWriteRoute() []writeRequest {
	return []writeRequest{
		{"provision", http.MethodPost, "/auth/recovery/provision", provisionBody("d-1")},
		{"replace the code wrap", http.MethodPut, "/auth/recovery/code-wrap", map[string]any{
			"recoveryCodeWrap": "WRAP-rotated"}},
		{"wrap", http.MethodPost, "/auth/recovery/wrap", map[string]any{
			"deviceId": "d-1", "boxed": "b", "nonce": "n", "senderPublicKey": "k"}},
		{"provision shares", http.MethodPost, "/auth/recovery/shares", sharesBody("u-1", "g-1", "g-2")},
		{"delete shares", http.MethodDelete, "/auth/recovery/shares", nil},
		{"provision org recovery", http.MethodPost, "/workspaces/w-1/org-recovery", orgBody("OPK", "a-1", "a-2")},
		{"clear org recovery", http.MethodDelete, "/workspaces/w-1/org-recovery", nil},
	}
}

// seedWriteFixtures gives every request in everyWriteRoute a world it would succeed in.
func seedWriteFixtures(t *testing.T, h *recoveryHarness) {
	t.Helper()
	dbtest.SeedUser(t, h.dsn, "u-1", "Ada", "")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "desktop", "D1", false)
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "u-1", "owner")
}

// --- who may reach a write at all ------------------------------------------------------------

// The write routes are behind RequireUser like every other recovery route, and a machine token is
// not a user token (§4.1).
//
// This is what is left of a section that also proved a *refused* write -- one this service did not
// hold the writer generation for -- was byte-identical to a route it did not serve, revealed
// nothing about its validation rules, and answered the same 401 either side of a cutover. Those
// three went with the fence: there is one writer now, so no deployment refuses, and a test whose
// setup cannot produce a refusal proves nothing by observing none.
func TestWriteRoutesRejectAnonymousAndMachineCallers(t *testing.T) {
	h := newWritableHarness(t, "write_auth")
	seedWriteFixtures(t, h)
	machineToken := h.token(t, tokens.KindMachine, "u-1")

	for _, route := range everyWriteRoute() {
		if got := h.send(t, route.method, route.path, "", route.body); got.Code != 401 {
			t.Errorf("%s %s anonymous: status %d, want 401", route.method, route.path, got.Code)
		}
		if got := h.send(t, route.method, route.path, machineToken, route.body); got.Code != 401 {
			t.Errorf("%s %s machine token: status %d, want 401: a machine credential "+
				"reached a product route", route.method, route.path, got.Code)
		}
	}
}

// --- the served routes, against the relay's rules -------------------------------------------

// Mirrors app.test.ts "provisions once, reports status, serves code-wrap": the second
// provisioning is 409 with the relay's own message.
func TestProvisionIsOnceOnly(t *testing.T) {
	h := newWritableHarness(t, "w_provision")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	first := h.send(t, http.MethodPost, "/auth/recovery/provision", token, provisionBody("d-1"))
	if first.Code != 200 {
		t.Fatalf("first provisioning: status %d %s", first.Code, first.Body.String())
	}
	status := decode[statusBody](t, h.get(t, "/auth/recovery/status", token), 200)
	if !status.Provisioned || status.RecoveryPublicKey == nil || *status.RecoveryPublicKey != "UPK" {
		t.Errorf("status after provisioning is %+v", status)
	}
	if len(status.DevicesMissingWrap) != 0 {
		t.Errorf("devices missing a wrap after provisioning: %v", status.DevicesMissingWrap)
	}

	second := h.send(t, http.MethodPost, "/auth/recovery/provision", token, provisionBody("d-1"))
	if second.Code != http.StatusConflict {
		t.Fatalf("second provisioning: status %d, want 409", second.Code)
	}
	if body := strings.TrimSpace(second.Body.String()); body != `{"error":"recovery already provisioned"}` {
		t.Errorf("body %q, want the relay's ALREADY_PROVISIONED", body)
	}
}

// A wrap naming a device the caller does not own is skipped, not rejected -- `continue` in
// app.ts, with the comment "only wrap own devices". The provisioning still succeeds.
func TestProvisionSkipsWrapsForDevicesTheCallerDoesNotOwn(t *testing.T) {
	h := newWritableHarness(t, "w_provision_foreign")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-2", "Grace", "")
	dbtest.SeedDevice(t, h.dsn, "d-other", "u-2", "pk-o", "cli", "O", false)
	token := h.token(t, tokens.KindUser, "u-1")

	got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		provisionBody("d-1", "d-other"))
	if got.Code != 200 {
		t.Fatalf("status %d, want 200: a foreign device wrap must be skipped, not rejected: %s",
			got.Code, got.Body.String())
	}
	// The caller's own device got its wrap...
	if h.get(t, "/auth/recovery/wrap/d-1", token).Code != 200 {
		t.Error("the caller's own device did not get a wrap")
	}
	// ...and no wrap was written under the caller's id for somebody else's device.
	if got := h.get(t, "/auth/recovery/wrap/d-other", token); got.Code != 404 {
		t.Errorf("status %d for a device the caller does not own, want 404", got.Code)
	}
}

// A wrap for the caller's own *revoked* device is skipped too (#97), by the same `continue` a
// foreign device takes: "own devices" excludes revoked ones everywhere.
//
// This is the discrepancy the issue named. Storing the wrap would produce a row
// `/auth/recovery/status` never reports as missing -- it filters revoked devices -- and that no
// live device can open, so a client could not reconcile what it sent with what it is told.
func TestProvisionSkipsWrapsForRevokedDevices(t *testing.T) {
	h := newWritableHarness(t, "w_provision_revoked")
	seedWriteFixtures(t, h)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", "pk-dead", "cli", "Dead", true)
	token := h.token(t, tokens.KindUser, "u-1")

	got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		provisionBody("d-1", "d-dead"))
	if got.Code != 200 {
		t.Fatalf("status %d, want 200: a revoked device's wrap is skipped, not rejected: %s",
			got.Code, got.Body.String())
	}
	if h.get(t, "/auth/recovery/wrap/d-1", token).Code != 200 {
		t.Error("the caller's live device did not get a wrap")
	}
	if got := h.get(t, "/auth/recovery/wrap/d-dead", token); got.Code != 404 {
		t.Errorf("status %d for a revoked device, want 404: no wrap should have been stored (#97)",
			got.Code)
	}
}

// --- PUT /auth/recovery/code-wrap -------------------------------------------------------------

func TestConditionalCodeWrapRequiresTheReviewedIdentityAndWrap(t *testing.T) {
	h := newWritableHarness(t, "w_cas")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")
	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token, provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provision: %d", got.Code)
	}
	const path = "/auth/recovery/code-wrap"
	current := func() string {
		return decode[map[string]string](t, h.get(t, path, token), 200)["recoveryCodeWrap"]
	}
	put := func(tag, replacement string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPut, path+"/conditional", strings.NewReader(`{"recoveryCodeWrap":"`+replacement+`"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		if tag != "" {
			req.Header.Set("If-Match", tag)
		}
		got := httptest.NewRecorder()
		h.handler.ServeHTTP(got, req)
		if got.Code != want {
			t.Fatalf("conditional replacement: status %d, want %d", got.Code, want)
		}
	}
	// SHA256("UPK" + NUL + "WRAP"), quoted as a strong entity tag.
	const reviewed = `"7a5ab8c76c5de0f0d37cd9b63f4ce6e77b1ba067aa8d90dcc85662d14a6d3997"`
	put("", "bad", 400)
	put("*", "bad", 412)
	put(reviewed, "winner", 204)
	put(reviewed, "stale", 412)
	if current() != "winner" {
		t.Fatal("stale update clobbered a concurrent rotation")
	}
}

//
// The one route in this group with no relay counterpart, so there is no mirrored test to name: what
// follows is the design's §2 and §7, not `app.test.ts`.

// The route's whole contract in one function: 204 with no body, the new wrap readable through the
// GET on the same path, and **`recoveryPublicKey` byte-identical** afterwards.
//
// That last assertion is the reason the route has this shape rather than a relaxed `provision`.
// Every archive epoch key is sealed to the public half, as is every other device's wrap and every
// guardian share, so a rotation that also wrote a public key would silently orphan every
// `ArchiveKeyWrap` the account owns. The device wrap is checked for the same reason: rotating a
// code re-seals the same secret, so a sibling device's wrap must still be there and still be the
// bytes it was.
func TestReplaceCodeWrapReplacesTheWrapAndNothingElse(t *testing.T) {
	h := newWritableHarness(t, "w_recodewrap")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}
	before := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200)
	deviceWrapBefore := decode[map[string]string](t, h.get(t, "/auth/recovery/wrap/d-1", token), 200)

	const rotated = `{"salt":"new-salt","nonce":"new-nonce","ciphertext":"new-ciphertext"}`
	got := h.send(t, http.MethodPut, "/auth/recovery/code-wrap", token,
		map[string]any{"recoveryCodeWrap": rotated})
	if got.Code != http.StatusNoContent {
		t.Fatalf("status %d, want 204: %s", got.Code, got.Body.String())
	}
	if body := got.Body.String(); body != "" {
		t.Errorf("204 carried a body: %q", body)
	}

	after := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200)
	if after["recoveryCodeWrap"] != rotated {
		t.Errorf("recoveryCodeWrap is %q, want the rotated wrap", after["recoveryCodeWrap"])
	}
	if after["recoveryPublicKey"] != before["recoveryPublicKey"] {
		t.Fatalf("recoveryPublicKey moved from %q to %q. Rotating a code must not touch the key: "+
			"every ArchiveKeyWrap, every other device's wrap and every guardian share is sealed to "+
			"it, and this write orphans all of them.",
			before["recoveryPublicKey"], after["recoveryPublicKey"])
	}
	deviceWrapAfter := decode[map[string]string](t, h.get(t, "/auth/recovery/wrap/d-1", token), 200)
	for _, field := range []string{"boxed", "nonce", "senderPublicKey"} {
		if deviceWrapAfter[field] != deviceWrapBefore[field] {
			t.Errorf("the device wrap's %s changed from %q to %q; the rotation re-sealed the same "+
				"secret and must leave sibling wraps alone",
				field, deviceWrapBefore[field], deviceWrapAfter[field])
		}
	}
	if status := decode[statusBody](t, h.get(t, "/auth/recovery/status", token), 200); !status.Provisioned ||
		len(status.DevicesMissingWrap) != 0 {
		t.Errorf("status after a rotation is %+v, want provisioned with no device missing a wrap", status)
	}

	// Rotating again is not a conflict -- unlike provisioning, this route is repeatable, which is
	// what makes "your new code failed to save, try again" a safe thing to tell a user.
	const twice = `{"salt":"newer","nonce":"newer","ciphertext":"newer"}`
	if got := h.send(t, http.MethodPut, "/auth/recovery/code-wrap", token,
		map[string]any{"recoveryCodeWrap": twice}); got.Code != http.StatusNoContent {
		t.Fatalf("a second rotation: status %d, want 204: %s", got.Code, got.Body.String())
	}
	if final := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200); final["recoveryCodeWrap"] != twice {
		t.Errorf("recoveryCodeWrap is %q after a second rotation", final["recoveryCodeWrap"])
	}
}

// 404 for an account with no recovery key to re-wrap, in both spellings of "no recovery key": never
// provisioned, and the half-provisioned row (a public key, a NULL wrap) that
// recovery.userKeyProvisioned defines as un-provisioned.
//
// The second case is the one a bare `WHERE "id" = $1` would get wrong, and getting it wrong is
// worse than a wrong status code: it would seal a code against a secret that no device wrap and no
// guardian share was ever built from, and then report success.
func TestReplaceCodeWrapIs404WithoutARecoveryKeyToReWrap(t *testing.T) {
	h := newWritableHarness(t, "w_recodewrap_404")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-half", "Half", "")
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-half", "UPK-half", "")

	for _, tc := range []struct{ name, user string }{
		{"never provisioned", "u-1"},
		{"a public key but no code wrap", "u-half"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := h.send(t, http.MethodPut, "/auth/recovery/code-wrap",
				h.token(t, tokens.KindUser, tc.user),
				map[string]any{"recoveryCodeWrap": "WRAP-rotated"})
			if got.Code != http.StatusNotFound {
				t.Fatalf("status %d, want 404: %s", got.Code, got.Body.String())
			}
			if body := strings.TrimSpace(got.Body.String()); body != `{"error":"not found"}` {
				t.Errorf("body %q, want the relay's not-found string", body)
			}
		})
	}

	// Nothing was written by either refusal. The half-provisioned row in particular must still be
	// half provisioned -- so the GET on this path still 404s, as it did before the PUT.
	var publicKey, codeWrap sql.NullString
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "recoveryPublicKey", "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`,
		"u-half").Scan(&publicKey, &codeWrap); err != nil {
		t.Fatalf("reading the half-provisioned row back: %v", err)
	}
	if publicKey.String != "UPK-half" || codeWrap.Valid {
		t.Errorf("the row is publicKey=%+v codeWrap=%+v, want UPK-half/NULL: a 404 wrote anyway",
			publicKey, codeWrap)
	}
	if got := h.get(t, "/auth/recovery/code-wrap", h.token(t, tokens.KindUser, "u-1")); got.Code != 404 {
		t.Errorf("GET status %d for the un-provisioned account, want 404: the PUT provisioned it", got.Code)
	}
}

// 400 for a body that is not `RecoveryCodeWrapReplaceRequest`, with the relay's error string.
//
// The case-variant rows are the ones a struct decode would fail. `{"RECOVERYCODEWRAP":...}` alone
// has no `recoveryCodeWrap` at all and must be refused rather than read as one; the shadowed pair
// is checked below, where the canonical spelling has to win. See decodebody_test.go.
func TestReplaceCodeWrapRejectsAMalformedBody(t *testing.T) {
	h := newWritableHarness(t, "w_recodewrap_400")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")
	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}
	original := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200)

	for _, tc := range []struct{ name, raw string }{
		{"an empty wrap", `{"recoveryCodeWrap":""}`},
		{"a missing wrap", `{}`},
		{"an explicit null", `{"recoveryCodeWrap":null}`},
		{"the member spelled only as a case variant", `{"RECOVERYCODEWRAP":"rotated"}`},
		{"a public key instead of a wrap", `{"recoveryPublicKey":"attacker-upk"}`},
		{"not an object", `"rotated"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := h.sendRaw(t, http.MethodPut, "/auth/recovery/code-wrap", token, tc.raw)
			if got.Code != http.StatusBadRequest {
				t.Fatalf("status %d, want 400: %s", got.Code, got.Body.String())
			}
			if body := strings.TrimSpace(got.Body.String()); body != `{"error":"bad request"}` {
				t.Errorf("body %q, want the relay's BAD_REQUEST", body)
			}
		})
	}

	// A bodyless PUT too: decodeBody does not run the decoder for one, so valid() is what refuses it.
	if got := h.send(t, http.MethodPut, "/auth/recovery/code-wrap", token, nil); got.Code != http.StatusBadRequest {
		t.Errorf("a bodyless PUT: status %d, want 400", got.Code)
	}

	// None of them changed anything.
	after := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200)
	if after["recoveryCodeWrap"] != original["recoveryCodeWrap"] ||
		after["recoveryPublicKey"] != original["recoveryPublicKey"] {
		t.Errorf("the key is %v after six refused requests, want %v", after, original)
	}
}

// A case variant beside the real member is stripped, and the **canonical** spelling is what gets
// written -- the divergence with an incident behind it (see internal/jsonx). Written as a route test
// rather than only a decoder one because what is at stake here is which string becomes the user's
// only way back into the account.
func TestReplaceCodeWrapWritesTheCanonicallySpelledMember(t *testing.T) {
	h := newWritableHarness(t, "w_recodewrap_shadow")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")
	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}

	// The correct spelling first, a shadowing variant second, plus a `recoveryPublicKey` this route
	// has no field for: zod strips both unknown keys and neither may reach the database.
	raw := `{"recoveryCodeWrap":"the-real-wrap","RECOVERYCODEWRAP":"the-shadow",` +
		`"recoveryPublicKey":"attacker-upk"}`
	if got := h.sendRaw(t, http.MethodPut, "/auth/recovery/code-wrap", token, raw); got.Code != http.StatusNoContent {
		t.Fatalf("status %d, want 204: an unknown key must be stripped, not rejected: %s",
			got.Code, got.Body.String())
	}
	after := decode[map[string]string](t, h.get(t, "/auth/recovery/code-wrap", token), 200)
	if after["recoveryCodeWrap"] != "the-real-wrap" {
		t.Errorf("recoveryCodeWrap is %q, want the-real-wrap -- a case variant shadowed the member",
			after["recoveryCodeWrap"])
	}
	if after["recoveryPublicKey"] != "UPK" {
		t.Errorf("recoveryPublicKey is %q, want UPK: a stripped key reached the database",
			after["recoveryPublicKey"])
	}
}

// Mirrors app.test.ts "reports a sibling device missing its wrap, then fulfils it".
func TestWrapFulfilsASiblingDevice(t *testing.T) {
	h := newWritableHarness(t, "w_wrap")
	seedWriteFixtures(t, h)
	dbtest.SeedDevice(t, h.dsn, "d-2", "u-1", "pk-2", "cli", "D2", false)
	token := h.token(t, tokens.KindUser, "u-1")

	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token, provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}
	status := decode[statusBody](t, h.get(t, "/auth/recovery/status", token), 200)
	if len(status.DevicesMissingWrap) != 1 || status.DevicesMissingWrap[0] != "d-2" {
		t.Fatalf("devicesMissingWrap is %v, want [d-2]", status.DevicesMissingWrap)
	}

	fulfil := h.send(t, http.MethodPost, "/auth/recovery/wrap", token, map[string]any{
		"deviceId": "d-2", "boxed": "b2", "nonce": "n2", "senderPublicKey": "k2"})
	if fulfil.Code != 200 {
		t.Fatalf("fulfilling the wrap: %d %s", fulfil.Code, fulfil.Body.String())
	}
	wrap := decode[map[string]string](t, h.get(t, "/auth/recovery/wrap/d-2", token), 200)
	if wrap["boxed"] != "b2" || wrap["nonce"] != "n2" || wrap["senderPublicKey"] != "k2" {
		t.Errorf("wrap is %v", wrap)
	}
	if after := decode[statusBody](t, h.get(t, "/auth/recovery/status", token), 200); len(after.DevicesMissingWrap) != 0 {
		t.Errorf("devicesMissingWrap is %v after fulfilment, want empty", after.DevicesMissingWrap)
	}
}

// A device the caller does not own is 400 -- not 403, and not 404. The relay does not
// distinguish "no such device" from "somebody else's device", so a probe cannot enumerate ids.
func TestWrapRefusesADeviceTheCallerDoesNotOwn(t *testing.T) {
	h := newWritableHarness(t, "w_wrap_foreign")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-2", "Grace", "")
	dbtest.SeedDevice(t, h.dsn, "d-other", "u-2", "pk-o", "cli", "O", false)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, deviceID := range []string{"d-other", "no-such-device"} {
		got := h.send(t, http.MethodPost, "/auth/recovery/wrap", token, map[string]any{
			"deviceId": deviceID, "boxed": "b", "nonce": "n", "senderPublicKey": "k"})
		if got.Code != http.StatusBadRequest {
			t.Errorf("device %q: status %d, want 400", deviceID, got.Code)
		}
	}
}

// The caller's own revoked device is refused the same way (#97), and with the same 400 -- so a
// revoked device stays indistinguishable from one that never existed, and no wrap is written
// that `/auth/recovery/status` would never mention.
func TestWrapRefusesARevokedDevice(t *testing.T) {
	h := newWritableHarness(t, "w_wrap_revoked")
	seedWriteFixtures(t, h)
	dbtest.SeedDevice(t, h.dsn, "d-dead", "u-1", "pk-dead", "cli", "Dead", true)
	token := h.token(t, tokens.KindUser, "u-1")

	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token, provisionBody("d-1")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}
	got := h.send(t, http.MethodPost, "/auth/recovery/wrap", token, map[string]any{
		"deviceId": "d-dead", "boxed": "b", "nonce": "n", "senderPublicKey": "k"})
	if got.Code != http.StatusBadRequest {
		t.Fatalf("status %d for the caller's revoked device, want 400 (#97)", got.Code)
	}
	if got := h.get(t, "/auth/recovery/wrap/d-dead", token); got.Code != 404 {
		t.Errorf("status %d, want 404: the refused wrap must not have been stored", got.Code)
	}
}

// Mirrors recovery.routes.test.ts "rejects provisioning shares for a different user".
func TestProvisionSharesIs403ForAnotherUser(t *testing.T) {
	h := newWritableHarness(t, "w_shares_403")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-2", "Grace", "")

	got := h.send(t, http.MethodPost, "/auth/recovery/shares",
		h.token(t, tokens.KindUser, "u-1"), sharesBody("u-2", "g-1", "g-2"))
	if got.Code != http.StatusForbidden {
		t.Fatalf("status %d, want 403", got.Code)
	}
	if body := strings.TrimSpace(got.Body.String()); body != `{"error":"forbidden"}` {
		t.Errorf("body %q", body)
	}
	// And nothing was written for either user.
	if shares := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares",
		h.token(t, tokens.KindUser, "u-2")), 200); len(shares) != 0 {
		t.Errorf("%d shares were written for the target user by a 403", len(shares))
	}
}

// The relay's order: the 403 on a mismatched `userId` is raised *before* the cross-field count
// checks, so a request that is wrong in both ways is 403 and not 400.
func TestProvisionSharesChecksOwnershipBeforeCounts(t *testing.T) {
	h := newWritableHarness(t, "w_shares_order")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-2", "Grace", "")

	// totalShares disagrees with the number of shares *and* the userId is somebody else's.
	body := sharesBody("u-2", "g-1", "g-2")
	body["totalShares"] = 3
	got := h.send(t, http.MethodPost, "/auth/recovery/shares", h.token(t, tokens.KindUser, "u-1"), body)
	if got.Code != http.StatusForbidden {
		t.Errorf("status %d, want 403: the relay checks ownership before the counts", got.Code)
	}
}

func TestProvisionSharesRejectsAnInconsistentQuorum(t *testing.T) {
	h := newWritableHarness(t, "w_shares_counts")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"threshold above totalShares", func() map[string]any {
			b := sharesBody("u-1", "g-1", "g-2")
			b["threshold"] = 3
			return b
		}()},
		{"totalShares disagrees with the list", func() map[string]any {
			b := sharesBody("u-1", "g-1", "g-2")
			b["totalShares"] = 3
			return b
		}()},
		{"fewer than two shares", map[string]any{
			"userId": "u-1", "threshold": 2, "totalShares": 2,
			"shares": []map[string]any{{"guardianDeviceId": "g-1", "sealedShare": "s", "nonce": "n", "senderPublicKey": "k"}},
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := h.send(t, http.MethodPost, "/auth/recovery/shares", token, tc.body); got.Code != 400 {
				t.Errorf("status %d, want 400: %s", got.Code, got.Body.String())
			}
		})
	}
}

// Mirrors recovery.routes.test.ts "re-provisioning replaces previous shares" and "deletes the
// caller's shares", including the guardian fetch in between.
func TestSharesAreReplacedThenDeleted(t *testing.T) {
	h := newWritableHarness(t, "w_shares_lifecycle")
	seedWriteFixtures(t, h)
	// A guardian holding one of the new devices, so the guardian read route is exercised
	// against rows this service wrote.
	dbtest.SeedUser(t, h.dsn, "guardian", "Grace", "")
	dbtest.SeedDevice(t, h.dsn, "new-1", "guardian", "pk-g", "cli", "G", false)
	token := h.token(t, tokens.KindUser, "u-1")

	if got := h.send(t, http.MethodPost, "/auth/recovery/shares", token,
		sharesBody("u-1", "old-1", "old-2")); got.Code != 200 {
		t.Fatalf("first provisioning: %d %s", got.Code, got.Body.String())
	}
	if got := h.send(t, http.MethodPost, "/auth/recovery/shares", token,
		sharesBody("u-1", "new-1", "new-2", "new-3")); got.Code != 200 {
		t.Fatalf("re-provisioning: %d %s", got.Code, got.Body.String())
	}

	shares := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares", token), 200)
	got := make([]string, 0, len(shares))
	for _, share := range shares {
		got = append(got, share.GuardianDeviceID)
	}
	if strings.Join(got, ",") != "new-1,new-2,new-3" {
		t.Fatalf("shares are %v, want the new quorum in provisioning order", got)
	}

	// The guardian can now fetch the share sealed to their device -- through the read route,
	// against a row the write route created.
	guardian := decode[[]shareBody](t,
		h.get(t, "/auth/recovery/shares/u-1", h.token(t, tokens.KindUser, "guardian")), 200)
	if len(guardian) != 1 || guardian[0].GuardianDeviceID != "new-1" {
		t.Errorf("the guardian fetched %+v, want the one share sealed to new-1", guardian)
	}

	del := h.send(t, http.MethodDelete, "/auth/recovery/shares", token, nil)
	if del.Code != 200 {
		t.Fatalf("delete: %d %s", del.Code, del.Body.String())
	}
	if body := strings.TrimSpace(del.Body.String()); body != `{"ok":true}` {
		t.Errorf("body %q", body)
	}
	if after := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares", token), 200); len(after) != 0 {
		t.Errorf("%d shares survived the delete", len(after))
	}
}

// Mirrors org-recovery.routes.test.ts "lets an admin provision the workspace org key and list
// shares" plus "clears the org key and all org recovery shares".
func TestOrgRecoveryProvisionAndClear(t *testing.T) {
	h := newWritableHarness(t, "w_org_lifecycle")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	if got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery", token,
		orgBody("OPK", "a-1", "a-2", "a-3")); got.Code != 200 {
		t.Fatalf("provisioning: %d %s", got.Code, got.Body.String())
	}
	shares := decode[[]orgShareBody](t, h.get(t, "/workspaces/w-1/org-recovery/shares", token), 200)
	if len(shares) != 3 {
		t.Fatalf("%d org shares, want 3", len(shares))
	}
	for i, share := range shares {
		if share.OrgRecoveryPublicKey == nil || *share.OrgRecoveryPublicKey != "OPK" {
			t.Errorf("share %d carries generation %v, want OPK", i, share.OrgRecoveryPublicKey)
		}
		if share.WorkspaceID != "w-1" || share.Threshold != 2 || share.TotalShares != 3 {
			t.Errorf("share %d is %+v", i, share)
		}
	}

	clear := h.send(t, http.MethodDelete, "/workspaces/w-1/org-recovery", token, nil)
	if clear.Code != 200 {
		t.Fatalf("clear: %d %s", clear.Code, clear.Body.String())
	}
	if after := decode[[]orgShareBody](t,
		h.get(t, "/workspaces/w-1/org-recovery/shares", token), 200); len(after) != 0 {
		t.Errorf("%d org shares survived the clear", len(after))
	}
}

// Re-provisioning keeps superseded generations, because archives stay wrapped to whichever key
// was current when they were written. This is the behaviour a read route depends on and a write
// route has to preserve.
func TestOrgRecoveryReProvisioningKeepsSupersededGenerations(t *testing.T) {
	h := newWritableHarness(t, "w_org_generations")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, key := range []string{"OPK-1", "OPK-2"} {
		if got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery", token,
			orgBody(key, "a-1", "a-2")); got.Code != 200 {
			t.Fatalf("provisioning %s: %d %s", key, got.Code, got.Body.String())
		}
	}
	shares := decode[[]orgShareBody](t, h.get(t, "/workspaces/w-1/org-recovery/shares", token), 200)
	generations := map[string]int{}
	for _, share := range shares {
		if share.OrgRecoveryPublicKey != nil {
			generations[*share.OrgRecoveryPublicKey]++
		}
	}
	if generations["OPK-1"] != 2 || generations["OPK-2"] != 2 {
		t.Errorf("generations are %v, want two shares each: the superseded quorum must survive, "+
			"or the archives wrapped to OPK-1 become unrecoverable", generations)
	}
}

// Mirrors org-recovery.routes.test.ts "rejects non-admin provisioning with 403" and "returns 403
// across workspaces", on the write routes.
func TestOrgRecoveryWritesAreAdminGated(t *testing.T) {
	h := newWritableHarness(t, "w_org_403")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "member", "Mem", "")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "member", "member")
	dbtest.SeedUser(t, h.dsn, "stranger", "Str", "")

	for _, tc := range []struct{ name, user string }{
		{"a member", "member"},
		{"a non-member", "stranger"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token := h.token(t, tokens.KindUser, tc.user)
			if got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery", token,
				orgBody("OPK", "a-1", "a-2")); got.Code != http.StatusForbidden {
				t.Errorf("provision: status %d, want 403", got.Code)
			}
			if got := h.send(t, http.MethodDelete, "/workspaces/w-1/org-recovery", token, nil); got.Code != http.StatusForbidden {
				t.Errorf("clear: status %d, want 403", got.Code)
			}
		})
	}

	// An admin may. `canManage` is owner|admin, and the allowlist is shared with the read routes.
	dbtest.SeedUser(t, h.dsn, "admin", "Adm", "")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "admin", "admin")
	if got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery",
		h.token(t, tokens.KindUser, "admin"), orgBody("OPK", "a-1", "a-2")); got.Code != 200 {
		t.Errorf("an admin was refused: %d %s", got.Code, got.Body.String())
	}
}

// The org routes check admin *before* they parse, which is the opposite order to the guardian
// route. A non-admin sending a malformed body gets 403 from the relay and must get 403 here.
func TestOrgRecoveryChecksAdminBeforeParsing(t *testing.T) {
	h := newWritableHarness(t, "w_org_order")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "member", "Mem", "")
	dbtest.SeedWorkspaceMember(t, h.dsn, "w-1", "member", "member")

	got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery",
		h.token(t, tokens.KindUser, "member"), map[string]any{"nonsense": true})
	if got.Code != http.StatusForbidden {
		t.Errorf("status %d, want 403: the relay gates on admin before it parses", got.Code)
	}
}

func TestOrgRecoveryRejectsAnInconsistentQuorum(t *testing.T) {
	h := newWritableHarness(t, "w_org_counts")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	body := orgBody("OPK", "a-1", "a-2")
	body["threshold"] = 5
	if got := h.send(t, http.MethodPost, "/workspaces/w-1/org-recovery", token, body); got.Code != 400 {
		t.Errorf("status %d, want 400", got.Code)
	}
}

// A payload that is not what the schema says is 400 with the relay's body, once this service is
// the writer. (Before the cutover the same request is 501 -- see
// TestARefusedWriteRevealsNothingAboutItsRules.)
func TestAMalformedBodyIs400OnceServed(t *testing.T) {
	h := newWritableHarness(t, "w_badrequest")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"not an object", http.MethodPost, "/auth/recovery/provision", "a bare string"},
		{"missing fields", http.MethodPost, "/auth/recovery/provision", map[string]any{"recoveryPublicKey": "UPK"}},
		{"an empty blob", http.MethodPost, "/auth/recovery/provision",
			map[string]any{"recoveryPublicKey": "UPK", "recoveryCodeWrap": ""}},
		{"a device wrap missing a nonce", http.MethodPost, "/auth/recovery/provision",
			map[string]any{"recoveryPublicKey": "UPK", "recoveryCodeWrap": "W",
				"deviceWraps": []map[string]any{{"deviceId": "d-1", "boxed": "b", "senderPublicKey": "k"}}}},
		{"no body at all", http.MethodPost, "/auth/recovery/wrap", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := h.send(t, tc.method, tc.path, token, tc.body)
			if got.Code != http.StatusBadRequest {
				t.Fatalf("status %d, want 400: %s", got.Code, got.Body.String())
			}
			if body := strings.TrimSpace(got.Body.String()); body != `{"error":"bad request"}` {
				t.Errorf("body %q, want the relay's BAD_REQUEST", body)
			}
		})
	}
}

// zod strips unknown keys rather than rejecting them, so a client one version ahead of this
// service must not be refused.
func TestUnknownFieldsAreIgnoredJustAsZodIgnoresThem(t *testing.T) {
	h := newWritableHarness(t, "w_unknown_fields")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	body := provisionBody("d-1")
	body["somethingAddedLater"] = map[string]any{"nested": true}
	if got := h.send(t, http.MethodPost, "/auth/recovery/provision", token, body); got.Code != 200 {
		t.Errorf("status %d, want 200: an unknown field was rejected, so a newer client cannot "+
			"talk to this service: %s", got.Code, got.Body.String())
	}
}

// `deviceWraps` is `.default([])`, so omitting it is valid and means none.
func TestProvisionWithoutDeviceWraps(t *testing.T) {
	h := newWritableHarness(t, "w_no_wraps")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	got := h.send(t, http.MethodPost, "/auth/recovery/provision", token,
		map[string]any{"recoveryPublicKey": "UPK", "recoveryCodeWrap": "WRAP"})
	if got.Code != 200 {
		t.Fatalf("status %d, want 200: deviceWraps defaults to []: %s", got.Code, got.Body.String())
	}
	status := decode[statusBody](t, h.get(t, "/auth/recovery/status", token), 200)
	if !status.Provisioned {
		t.Error("the account was not provisioned")
	}
	if len(status.DevicesMissingWrap) != 1 || status.DevicesMissingWrap[0] != "d-1" {
		t.Errorf("devicesMissingWrap is %v, want [d-1]", status.DevicesMissingWrap)
	}
}

// A rejected write leaves nothing behind, because the rule is evaluated inside the transaction
// the write would have used. A 403 raised after a partial write would otherwise commit half a
// quorum -- and half a quorum reconstructs nothing.
func TestARejectedWriteCommitsNothing(t *testing.T) {
	h := newWritableHarness(t, "w_rollback")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	// Establish a good quorum first, so the failure below has something to damage.
	if got := h.send(t, http.MethodPost, "/auth/recovery/shares", token,
		sharesBody("u-1", "g-1", "g-2")); got.Code != 200 {
		t.Fatalf("seeding a quorum: %d %s", got.Code, got.Body.String())
	}

	// A request that passes the schema and fails the cross-field check, which the relay raises
	// *after* the point a naive implementation would already have deleted the old quorum.
	bad := sharesBody("u-1", "g-9", "g-8")
	bad["totalShares"] = 5
	if got := h.send(t, http.MethodPost, "/auth/recovery/shares", token, bad); got.Code != 400 {
		t.Fatalf("status %d, want 400", got.Code)
	}

	shares := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares", token), 200)
	if len(shares) != 2 || shares[0].GuardianDeviceID != "g-1" {
		t.Errorf("shares are %+v, want the original quorum: a rejected write destroyed it", shares)
	}
}

// The counts must accept every JSON spelling of an integer, because zod does.
//
// `z.number().int()` sees JavaScript numbers: `2`, `2.0` and `2e0` are all the number 2 and all
// pass `Number.isInteger`. A Go `int` field refuses the last two outright, which would make this
// service reject a quorum the relay provisions -- and, because a parse failure is answered before
// the ownership check, would turn a 403 into a 400 for a request that is wrong in both ways.
func TestCountsAcceptEveryIntegerSpellingZodAccepts(t *testing.T) {
	h := newWritableHarness(t, "w_int_spellings")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, spelling := range []string{"2", "2.0", "2e0", "0.2e1"} {
		t.Run(spelling, func(t *testing.T) {
			raw := `{"userId":"u-1","threshold":` + spelling + `,"totalShares":` + spelling + `,` +
				`"shares":[{"guardianDeviceId":"g-1","sealedShare":"s","nonce":"n","senderPublicKey":"k"},` +
				`{"guardianDeviceId":"g-2","sealedShare":"s","nonce":"n","senderPublicKey":"k"}]}`
			got := h.sendRaw(t, http.MethodPost, "/auth/recovery/shares", token, raw)
			if got.Code != 200 {
				t.Fatalf("status %d for threshold %s, want 200: %s", got.Code, spelling, got.Body.String())
			}
			shares := decode[[]shareBody](t, h.get(t, "/auth/recovery/shares", token), 200)
			if len(shares) != 2 || shares[0].Threshold != 2 || shares[0].TotalShares != 2 {
				t.Errorf("stored %+v, want a 2-of-2 quorum", shares)
			}
		})
	}
}

// ...and still reject what zod rejects: a non-integer, and a value no `integer` column can hold.
func TestCountsRejectWhatZodRejects(t *testing.T) {
	h := newWritableHarness(t, "w_int_rejects")
	seedWriteFixtures(t, h)
	token := h.token(t, tokens.KindUser, "u-1")

	for _, spelling := range []string{"2.5", `"2"`, "null", "1e30"} {
		t.Run(spelling, func(t *testing.T) {
			raw := `{"userId":"u-1","threshold":` + spelling + `,"totalShares":2,` +
				`"shares":[{"guardianDeviceId":"g-1","sealedShare":"s","nonce":"n","senderPublicKey":"k"},` +
				`{"guardianDeviceId":"g-2","sealedShare":"s","nonce":"n","senderPublicKey":"k"}]}`
			if got := h.sendRaw(t, http.MethodPost, "/auth/recovery/shares", token, raw); got.Code != 400 {
				t.Errorf("status %d for threshold %s, want 400", got.Code, spelling)
			}
		})
	}
}

// The ordering consequence of the above, stated on its own: a request that is wrong in the
// counts *and* names another user must answer 403, because the relay checks ownership first.
// Before jsonInt this was a 400, since `threshold: 2.0` failed the Go decoder outright.
func TestAnIntegerSpellingDoesNotOvertakeTheOwnershipCheck(t *testing.T) {
	h := newWritableHarness(t, "w_int_order")
	seedWriteFixtures(t, h)
	dbtest.SeedUser(t, h.dsn, "u-2", "Grace", "")

	raw := `{"userId":"u-2","threshold":2.0,"totalShares":2,` +
		`"shares":[{"guardianDeviceId":"g-1","sealedShare":"s","nonce":"n","senderPublicKey":"k"},` +
		`{"guardianDeviceId":"g-2","sealedShare":"s","nonce":"n","senderPublicKey":"k"}]}`
	got := h.sendRaw(t, http.MethodPost, "/auth/recovery/shares", h.token(t, tokens.KindUser, "u-1"), raw)
	if got.Code != http.StatusForbidden {
		t.Errorf("status %d, want 403: a spelling the relay accepts must not overtake the "+
			"ownership check and answer 400", got.Code)
	}
}
