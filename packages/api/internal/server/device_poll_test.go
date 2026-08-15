package server

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

/*
`POST /auth/device/poll`: the one identity write an ordinary deployment loses at the bump.

`/auth/device/start` and `/auth/device/approve` touch only `DeviceAuthRequest`, which is not in
the `identity` table group and does not flip -- so before this route moved, a CLI login reached
"approved" and could never collect its token, because the redemption writes a `Device` and a
`RefreshToken` and both are fenced.

The tests below are the relay's state machine (`app.ts:520`), case by case, plus the two
properties that are this service's rather than the relay's: the refusal before the bump, and the
fact that a refusal writes nothing.
*/

// pollBody is the relay's discriminated union flattened. Every field but `status` is optional,
// which is what distinguishes `{"status":"ok",...}` from the three bare-status answers.
type pollBody struct {
	Status       string `json:"status"`
	Token        string `json:"token"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	DeviceID     string `json:"deviceId"`
}

// deviceCodeFixture is one seeded device-authorization request plus the raw device code a client
// would hold. The row stores only the hash, so a test that wants to poll has to keep the
// pre-image.
type deviceCodeFixture struct {
	requestID  string
	deviceCode string
	userID     string
	publicKey  string
}

// seedApprovedRequest puts a request in the state `/auth/device/approve` leaves behind: approved
// by a real account, carrying a device public key, not yet expired.
func seedApprovedRequest(t *testing.T, h *accountHarness, userID string) deviceCodeFixture {
	t.Helper()
	return seedRequest(t, h, requestSpec{
		status: "approved", userID: userID, publicKey: "cli-device-key",
		expiresAt: time.Now().Add(10 * time.Minute),
	})
}

type requestSpec struct {
	status    string
	userID    string
	publicKey string
	kind      string
	expiresAt time.Time
}

func seedRequest(t *testing.T, h *accountHarness, spec requestSpec) deviceCodeFixture {
	t.Helper()
	// A distinct code per call, because `deviceCodeHash` and `userCode` are both unique.
	deviceCode := "device-code-" + t.Name() + "-" + spec.status
	kind := spec.kind
	if kind == "" {
		kind = "cli"
	}
	id := "dar-" + hashBearerToken(deviceCode)[:16]
	dbtest.SeedDeviceAuthRequest(t, h.dsn, id, hashBearerToken(deviceCode),
		"user-code-"+id, spec.status, kind, spec.publicKey, spec.userID, spec.expiresAt)
	return deviceCodeFixture{
		requestID: id, deviceCode: deviceCode, userID: spec.userID, publicKey: spec.publicKey,
	}
}

func (h *accountHarness) poll(t *testing.T, deviceCode string) *pollBody {
	t.Helper()
	recorder := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": deviceCode})
	if recorder.Code != http.StatusOK {
		t.Fatalf("poll answered %d, want 200: %s", recorder.Code, recorder.Body.String())
	}
	var body pollBody
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("poll body is not JSON (%v): %s", err, recorder.Body.String())
	}
	return &body
}

func (h *accountHarness) requestStatus(t *testing.T, id string) string {
	t.Helper()
	var status string
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "status" FROM public."DeviceAuthRequest" WHERE "id" = $1`, id).Scan(&status); err != nil {
		t.Fatalf("reading the request status: %v", err)
	}
	return status
}

func (h *accountHarness) countDevices(t *testing.T) int {
	t.Helper()
	return h.count(t, `SELECT count(*) FROM public."Device"`)
}

func (h *accountHarness) countRefreshTokens(t *testing.T) int {
	t.Helper()
	return h.count(t, `SELECT count(*) FROM public."RefreshToken"`)
}

func (h *accountHarness) count(t *testing.T, query string) int {
	t.Helper()
	var count int
	if err := h.database.Reader.QueryRowContext(h.ctx, query).Scan(&count); err != nil {
		t.Fatalf("counting (%s): %v", query, err)
	}
	return count
}

// --- the headline -------------------------------------------------------------------------------

// The acceptance test for this slice: a CLI login that cannot complete before the bump and does
// after it, with nothing written in between.
//
// This is the whole of why the route had to move. `/auth/device/approve` is not fenced, so
// before the bump the flow gets all the way to a row saying "approved" and then stops: the
// redemption writes a `Device` and a `RefreshToken`, the relay is no longer the holder, and
// `cadre-api` did not serve the route. The user sees a browser that says "approved" and a
// terminal that never returns.
func TestTheCutoverTurnsARefusedPollIntoADeviceLogin(t *testing.T) {
	h := newAccountHarness(t, "device_poll_cutover", harnessOptions{generation: 2})
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-1", "Poller", "poll@example.com")
	fixture := seedApprovedRequest(t, h, userID)

	// 1. Refused. The generation row says 1, held by `cadre-relay`; this process claims 2.
	refused := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": fixture.deviceCode})
	if refused.Code != http.StatusNotImplemented {
		t.Fatalf("before the cutover the poll answered %d, want 501: %s",
			refused.Code, refused.Body.String())
	}

	// 2. And it wrote nothing -- including the consumption, which is the one that would have
	// destroyed the request. A refusal that consumed the row would leave the user's approved
	// login permanently unredeemable, and the relay could not serve it either.
	if got := h.requestStatus(t, fixture.requestID); got != "approved" {
		t.Errorf("a refused poll left the request %q, want it still %q: the refusal must happen "+
			"before anything is read or written, or a pre-flip poll destroys the grant", got, "approved")
	}
	if devices := h.countDevices(t); devices != 0 {
		t.Errorf("a refused poll created %d devices, want 0", devices)
	}
	if tokens := h.countRefreshTokens(t); tokens != 0 {
		t.Errorf("a refused poll created %d refresh tokens, want 0", tokens)
	}

	// 3. The operator bumps. Nothing about the running server is rebuilt.
	h.cutover(t)

	// 4. Served.
	body := h.poll(t, fixture.deviceCode)
	if body.Status != "ok" {
		t.Fatalf("after the cutover the poll answered status %q, want \"ok\"", body.Status)
	}
	if body.UserID != userID {
		t.Errorf("poll returned userId %q, want %q", body.UserID, userID)
	}
	if body.RefreshToken == "" {
		t.Error("poll returned no refresh token, so the CLI cannot rotate")
	}
	if body.DeviceID == "" {
		t.Error("poll returned no deviceId although the request carried a device public key")
	}

	// The token is one the Go relay admits -- the far side of the seam.
	principal, err := h.relayVerifier(t).Verify(h.ctx, body.Token)
	if err != nil {
		t.Fatalf("the Go relay rejects the token this route minted: %v", err)
	}
	if principal.ID != userID {
		t.Errorf("the relay reads the token as %q, want %q", principal.ID, userID)
	}

	// The row shape, not just the response: a device bound to the approver, and a refresh token
	// bound to that device.
	var deviceUser, deviceKind, devicePublicKey string
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "userId", "kind", "publicKey" FROM public."Device" WHERE "id" = $1`,
		body.DeviceID).Scan(&deviceUser, &deviceKind, &devicePublicKey); err != nil {
		t.Fatalf("reading the created device: %v", err)
	}
	if deviceUser != userID || devicePublicKey != fixture.publicKey || deviceKind != "cli" {
		t.Errorf("created device is (user %q, key %q, kind %q), want (%q, %q, %q): the kind comes "+
			"from the request row, not from the poll",
			deviceUser, devicePublicKey, deviceKind, userID, fixture.publicKey, "cli")
	}

	var tokenUser string
	var tokenDevice sql.NullString
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "userId", "deviceId" FROM public."RefreshToken" WHERE "tokenHash" = $1`,
		hashBearerToken(body.RefreshToken)).Scan(&tokenUser, &tokenDevice); err != nil {
		t.Fatalf("reading the created refresh token: %v", err)
	}
	if tokenUser != userID {
		t.Errorf("the refresh token belongs to %q, want %q", tokenUser, userID)
	}
	if !tokenDevice.Valid || tokenDevice.String != body.DeviceID {
		t.Errorf("the refresh token is bound to device %v, want %q -- a device login whose token "+
			"is unbound cannot be revoked by revoking the device", tokenDevice, body.DeviceID)
	}

	// And the grant is spent.
	if got := h.requestStatus(t, fixture.requestID); got != "consumed" {
		t.Errorf("after a successful poll the request is %q, want %q", got, "consumed")
	}
}

// The mutation on the gate. Remove the generation assertion from the poll's write and this goes
// red: an unconfigured deployment and a configured-but-not-yet-flipped one must be
// indistinguishable, byte for byte, or a caller can tell which stage of a cutover a deployment
// is in by polling with a device code it invented.
func TestARefusedPollIsByteIdenticalToAnUnservedRoute(t *testing.T) {
	ahead := newAccountHarness(t, "device_poll_ahead", harnessOptions{generation: 2})
	unserved := newAccountHarness(t, "device_poll_unserved", harnessOptions{})

	userID := dbtest.SeedUser(t, ahead.dsn, "user-poll-2", "Poller", "poll2@example.com")
	fixture := seedApprovedRequest(t, ahead, userID)

	before := ahead.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": fixture.deviceCode})
	// The same *valid* device code has no meaning on the unserved deployment; that is the point.
	// Both answers must be the identical 501 regardless of what the body would have matched.
	none := unserved.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": fixture.deviceCode})

	if before.Code != http.StatusNotImplemented || none.Code != http.StatusNotImplemented {
		t.Fatalf("statuses were %d (configured, pre-flip) and %d (unconfigured), want 501 and 501",
			before.Code, none.Code)
	}
	if before.Body.String() != none.Body.String() {
		t.Errorf("a pre-flip refusal and an unserved route answer different bodies:\n  %s\n  %s\n"+
			"They must be identical, or the response is a probe for where a deployment is in its cutover.",
			before.Body.String(), none.Body.String())
	}
}

// --- the relay's state machine ------------------------------------------------------------------

// Each case is one branch of `app.ts:520`, and every one of them is **200 with a status string**
// rather than an HTTP error. That is the device-authorization grant's shape (RFC 8628): the
// client polls on an interval and reads the body, so "not yet" and "no" are successful responses.
func TestPollReproducesTheRelaysStateMachine(t *testing.T) {
	for _, testCase := range []struct {
		name   string
		spec   requestSpec
		want   string
		reason string
	}{
		{
			name: "pending", want: "authorization_pending",
			spec:   requestSpec{status: "pending", expiresAt: time.Now().Add(10 * time.Minute)},
			reason: "nobody has approved it yet, and the CLI must keep polling",
		},
		{
			name: "denied", want: "denied",
			spec:   requestSpec{status: "denied", expiresAt: time.Now().Add(10 * time.Minute)},
			reason: "a terminal answer: the user refused, and the CLI must stop",
		},
		{
			name: "approved but expired", want: "expired",
			spec: requestSpec{
				status: "approved", userID: "user-expired", publicKey: "k-expired",
				expiresAt: time.Now().Add(-time.Second),
			},
			reason: "`expiresAt <= now` is checked before the status, so an approval that timed " +
				"out is expired rather than redeemable",
		},
		{
			name: "already consumed", want: "authorization_pending",
			spec: requestSpec{
				status: "consumed", userID: "user-consumed", publicKey: "k-consumed",
				expiresAt: time.Now().Add(10 * time.Minute),
			},
			reason: "the relay's final `return` catches every status that is not denied or " +
				"approved, so a spent grant reads as pending rather than as an error -- which is " +
				"what keeps a redemption single-use without telling a second caller it lost a race",
		},
		{
			name: "approved with no approver", want: "expired",
			spec: requestSpec{
				status: "approved", publicKey: "k-nouser",
				expiresAt: time.Now().Add(10 * time.Minute),
			},
			reason: "`consumed.userId === undefined` is the relay's own guard: a row marked " +
				"approved with a NULL userId names nobody to issue a token for",
		},
		{
			name: "a status outside the vocabulary", want: "authorization_pending",
			spec: requestSpec{
				status: "revoked", userID: "user-odd", publicKey: "k-odd",
				expiresAt: time.Now().Add(10 * time.Minute),
			},
			reason: "the column is bare text with no CHECK, and anything that is not exactly " +
				"\"approved\" must not be redeemable",
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			h := newAccountHarness(t, "device_poll_"+testCase.name, harnessOptions{generation: 2})
			h.cutover(t)
			if testCase.spec.userID != "" {
				dbtest.SeedUser(t, h.dsn, testCase.spec.userID, "Somebody", testCase.spec.userID+"@example.com")
			}
			fixture := seedRequest(t, h, testCase.spec)

			body := h.poll(t, fixture.deviceCode)
			if body.Status != testCase.want {
				t.Errorf("poll answered %q, want %q: %s", body.Status, testCase.want, testCase.reason)
			}
			if body.Token != "" || body.RefreshToken != "" {
				t.Errorf("a %q answer carried a token, which no non-ok answer may", body.Status)
			}
			if devices := h.countDevices(t); devices != 0 {
				t.Errorf("a %q answer created %d devices, want 0", body.Status, devices)
			}
			if tokens := h.countRefreshTokens(t); tokens != 0 {
				t.Errorf("a %q answer created %d refresh tokens, want 0", body.Status, tokens)
			}
		})
	}
}

// An unknown device code is `expired`, not `denied` and not a 404.
//
// The relay folds "no such row" and "the row timed out" into one answer, and that is worth
// keeping rather than tidying: a distinct answer for "no such code" turns this unauthenticated
// route into an oracle for whether a device code is live.
func TestPollTreatsAnUnknownDeviceCodeAsExpired(t *testing.T) {
	h := newAccountHarness(t, "device_poll_unknown", harnessOptions{generation: 2})
	h.cutover(t)

	body := h.poll(t, "a-device-code-nobody-ever-issued")
	if body.Status != "expired" {
		t.Errorf("an unknown device code answered %q, want \"expired\": folding it in with a "+
			"timed-out request is what stops this route reporting whether a code exists", body.Status)
	}
}

// Single use, end to end: the redemption that succeeded and the one that follows it.
func TestPollRedeemsAGrantExactlyOnce(t *testing.T) {
	h := newAccountHarness(t, "device_poll_single_use", harnessOptions{generation: 2})
	h.cutover(t)
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-3", "Poller", "poll3@example.com")
	fixture := seedApprovedRequest(t, h, userID)

	first := h.poll(t, fixture.deviceCode)
	if first.Status != "ok" {
		t.Fatalf("the first poll answered %q, want \"ok\"", first.Status)
	}

	second := h.poll(t, fixture.deviceCode)
	if second.Status != "authorization_pending" {
		t.Errorf("the second poll answered %q, want \"authorization_pending\"", second.Status)
	}
	if second.Token != "" || second.RefreshToken != "" {
		t.Error("the second poll issued credentials: a device code redeemed twice is two live " +
			"sessions from one approval, and the second one nobody approved")
	}
	if tokens := h.countRefreshTokens(t); tokens != 1 {
		t.Errorf("%d refresh tokens exist after two polls, want 1", tokens)
	}
	if devices := h.countDevices(t); devices != 1 {
		t.Errorf("%d devices exist after two polls, want 1", devices)
	}
}

// A request that carried no device public key: a token, and no device at all.
//
// `/auth/device/start` makes `devicePublicKey` optional, so this is a real flow rather than a
// degenerate one -- and the response must **omit** `deviceId` rather than send it empty, because
// the relay's spread (`...(deviceId !== undefined ? {deviceId} : {})`) omits it and a client
// reading `"deviceId" in body` would see a device that does not exist.
func TestPollWithoutADeviceKeyIssuesATokenBoundToNoDevice(t *testing.T) {
	h := newAccountHarness(t, "device_poll_keyless", harnessOptions{generation: 2})
	h.cutover(t)
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-4", "Poller", "poll4@example.com")
	fixture := seedRequest(t, h, requestSpec{
		status: "approved", userID: userID, expiresAt: time.Now().Add(10 * time.Minute),
	})

	recorder := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": fixture.deviceCode})
	if recorder.Code != http.StatusOK {
		t.Fatalf("poll answered %d: %s", recorder.Code, recorder.Body.String())
	}
	var raw map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &raw); err != nil {
		t.Fatalf("poll body is not JSON (%v): %s", err, recorder.Body.String())
	}
	if raw["status"] != "ok" {
		t.Fatalf("poll answered %v, want \"ok\"", raw["status"])
	}
	if _, present := raw["deviceId"]; present {
		t.Errorf("the response carries a deviceId key (%v) for a request with no device public "+
			"key; the relay omits the field entirely", raw["deviceId"])
	}
	if devices := h.countDevices(t); devices != 0 {
		t.Errorf("%d devices were created for a request carrying no public key, want 0", devices)
	}
	if tokens := h.countRefreshTokens(t); tokens != 1 {
		t.Errorf("%d refresh tokens, want 1", tokens)
	}
}

// Re-authorising a device the caller already has enrolled binds to the existing row rather than
// creating a second one.
//
// `findDeviceByPublicKey` filters on `revokedAt IS NULL` and the relay compares `existing.userId
// === consumed.userId`, so this branch is "my own live device": a CLI that was enrolled, logged
// out, and is logging in again with the same key.
func TestPollReusesTheApproversExistingDevice(t *testing.T) {
	h := newAccountHarness(t, "device_poll_reuse", harnessOptions{generation: 2})
	h.cutover(t)
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-5", "Poller", "poll5@example.com")
	dbtest.SeedDevice(t, h.dsn, "existing-device", userID, "cli-device-key", "cli", "laptop", false)
	fixture := seedApprovedRequest(t, h, userID)

	body := h.poll(t, fixture.deviceCode)
	if body.Status != "ok" {
		t.Fatalf("poll answered %q, want \"ok\"", body.Status)
	}
	if body.DeviceID != "existing-device" {
		t.Errorf("poll bound the login to device %q, want the existing %q", body.DeviceID, "existing-device")
	}
	if devices := h.countDevices(t); devices != 1 {
		t.Errorf("%d devices exist, want 1: re-authorising an enrolled key must not enrol it twice", devices)
	}
}

// A device public key held by **somebody else's** live device.
//
// The relay reaches `createDevice` here, the unique index refuses it, Prisma raises P2002 and
// Fastify answers 500. That is reproduced rather than improved for the reason stated on the
// route: this route's vocabulary has no "conflict", and answering `denied` would tell the user
// that somebody refused their login, which is a lie they would then go and chase.
//
// What is **not** reproduced is the relay's side effect. Over there the consumption committed in
// its own transaction before the insert failed, so the grant is destroyed by a request that
// returned an error; here the whole poll is one transaction and the 500 rolls the consumption
// back.
func TestPollRefusesADeviceKeyHeldBySomebodyElse(t *testing.T) {
	h := newAccountHarness(t, "device_poll_stolen_key", harnessOptions{generation: 2})
	h.cutover(t)
	owner := dbtest.SeedUser(t, h.dsn, "user-poll-6a", "Owner", "poll6a@example.com")
	approver := dbtest.SeedUser(t, h.dsn, "user-poll-6b", "Approver", "poll6b@example.com")
	dbtest.SeedDevice(t, h.dsn, "owners-device", owner, "cli-device-key", "cli", "laptop", false)
	fixture := seedApprovedRequest(t, h, approver)

	recorder := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": fixture.deviceCode})
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("poll answered %d, want 500: %s", recorder.Code, recorder.Body.String())
	}
	if tokens := h.countRefreshTokens(t); tokens != 0 {
		t.Errorf("%d refresh tokens were issued for a poll that failed, want 0", tokens)
	}
	if got := h.requestStatus(t, fixture.requestID); got != "approved" {
		t.Errorf("the failed poll left the request %q, want it still %q -- the whole route is one "+
			"transaction, so a failure must not spend the grant", got, "approved")
	}
	if devices := h.countDevices(t); devices != 1 {
		t.Errorf("%d devices exist, want 1: no device may be created for a key somebody else holds", devices)
	}
}

// --- validation ---------------------------------------------------------------------------------

// `DeviceAuthPollRequest` is `z.object({ deviceCode: z.string().min(1) })`.
func TestPollRejectsAMalformedBody(t *testing.T) {
	h := newAccountHarness(t, "device_poll_bad_body", harnessOptions{generation: 2})
	h.cutover(t)

	for name, body := range map[string]any{
		"no device code":    map[string]string{},
		"empty device code": map[string]string{"deviceCode": ""},
		"wrong type":        map[string]any{"deviceCode": 7},
		"not an object":     []string{"nope"},
	} {
		t.Run(name, func(t *testing.T) {
			recorder := h.post(t, "/auth/device/poll", "", body)
			if recorder.Code != http.StatusBadRequest {
				t.Errorf("answered %d, want 400: %s", recorder.Code, recorder.Body.String())
			}
		})
	}
}

// The route is unauthenticated, and must stay so: the caller is a CLI that has no token yet --
// getting one is the point of the flow.
func TestPollNeedsNoBearerToken(t *testing.T) {
	h := newAccountHarness(t, "device_poll_anonymous", harnessOptions{generation: 2})
	h.cutover(t)
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-7", "Poller", "poll7@example.com")
	fixture := seedApprovedRequest(t, h, userID)

	// No Authorization header at all.
	if body := h.poll(t, fixture.deviceCode); body.Status != "ok" {
		t.Errorf("an anonymous poll answered %q, want \"ok\": requiring a token here would make "+
			"the device-authorization flow need the credential it exists to issue", body.Status)
	}
}
