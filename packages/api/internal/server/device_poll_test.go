package server

import (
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
			h := newAccountHarness(t, "device_poll_"+testCase.name, harnessOptions{})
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
	h := newAccountHarness(t, "device_poll_unknown", harnessOptions{})

	body := h.poll(t, "a-device-code-nobody-ever-issued")
	if body.Status != "expired" {
		t.Errorf("an unknown device code answered %q, want \"expired\": folding it in with a "+
			"timed-out request is what stops this route reporting whether a code exists", body.Status)
	}
}

// Single use, end to end: the redemption that succeeded and the one that follows it.
func TestPollRedeemsAGrantExactlyOnce(t *testing.T) {
	h := newAccountHarness(t, "device_poll_single_use", harnessOptions{})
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
	h := newAccountHarness(t, "device_poll_keyless", harnessOptions{})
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
	h := newAccountHarness(t, "device_poll_reuse", harnessOptions{})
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
	h := newAccountHarness(t, "device_poll_stolen_key", harnessOptions{})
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
	h := newAccountHarness(t, "device_poll_bad_body", harnessOptions{})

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
	h := newAccountHarness(t, "device_poll_anonymous", harnessOptions{})
	userID := dbtest.SeedUser(t, h.dsn, "user-poll-7", "Poller", "poll7@example.com")
	fixture := seedApprovedRequest(t, h, userID)

	// No Authorization header at all.
	if body := h.poll(t, fixture.deviceCode); body.Status != "ok" {
		t.Errorf("an anonymous poll answered %q, want \"ok\": requiring a token here would make "+
			"the device-authorization flow need the credential it exists to issue", body.Status)
	}
}
