package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
`POST /auth/device/start` and `POST /auth/device/approve`: the two ends of the device flow that
`/auth/device/poll` sits between.

They are two of the 31 routes spec §3 moves, and their authorization is unusual enough to be worth
stating rather than testing by analogy:

  - **start is anonymous, and ignores an `Authorization` header rather than rejecting one.** That
    is the opposite of `POST /enroll/machine`'s rule, and it is right for the same reason: there is
    no credential being spent, only a pending row being created.
  - **approve admits any authenticated user, with no capability and no scope.** The approver's own
    id is what the device receives a token for. Nothing ties the approver to whoever started the
    flow -- that is what a device flow is -- so the only defence against a guessed `userCode` is
    its ~40 bits and the rate limiter this service puts in front of the route.

The status vocabulary is the other half: an unknown, expired or non-pending code is **400**, never
404, so the route is not an oracle for whether a code exists.
*/

func deviceAuthHarness(t *testing.T, name string) *accountHarness {
	t.Helper()
	h := newAccountHarness(t, name, harnessOptions{})
	return h
}

// TestDeviceStartIsAnonymousAndIgnoresACredential pins the admission rule and the response shape.
func TestDeviceStartIsAnonymousAndIgnoresACredential(t *testing.T) {
	h := deviceAuthHarness(t, "device_start")

	anonymous := h.post(t, "/auth/device/start", "", map[string]string{"deviceKind": "cli"})
	if anonymous.Code != http.StatusOK {
		t.Fatalf("an anonymous start answered %d: %s", anonymous.Code, anonymous.Body.String())
	}
	response := decodeJSON[deviceStartResponse](t, anonymous)
	if len(response.UserCode) != deviceAuthCodeLen {
		t.Errorf("the user code %q is %d characters, want %d", response.UserCode,
			len(response.UserCode), deviceAuthCodeLen)
	}
	if strings.ContainsAny(response.UserCode, "01IO") {
		t.Errorf("the user code %q contains a confusable character; the alphabet excludes 0/1/I/O",
			response.UserCode)
	}
	if response.VerificationURL != testWebBaseURL+"/device?user_code="+response.UserCode {
		t.Errorf("the verification url is %q, want the web base url plus the code",
			response.VerificationURL)
	}
	if response.Interval != deviceAuthInterval {
		t.Errorf("the poll interval is %d, want %d", response.Interval, deviceAuthInterval)
	}
	if response.DeviceCode == "" {
		t.Error("the response carries no device code, which is the only copy the client will get")
	}

	// A *present* header changes nothing here, unlike `POST /enroll/machine` where it is a 401.
	request := httptest.NewRequest(http.MethodPost, "/auth/device/start",
		strings.NewReader(`{"deviceKind":"cli"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer not-a-token")
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("a start carrying a bad credential answered %d, want 200 -- the header is "+
			"ignored, not rejected: %s", recorder.Code, recorder.Body.String())
	}
}

// TestDeviceStartRefusesAnInventedDeviceKind: `deviceKind` is the closed `DeviceKind` enum and the
// column is bare `text` with no CHECK, so this validation is the only thing keeping an invented
// kind out of the table -- and out of the `Device` row the poll later creates from it.
func TestDeviceStartRefusesAnInventedDeviceKind(t *testing.T) {
	h := deviceAuthHarness(t, "device_start_kind")

	for _, body := range []string{
		`{"deviceKind":"invented"}`,
		`{}`,
		`{"DEVICEKIND":"cli"}`,
		`{"deviceKind":"cli","devicePublicKey":null}`,
		`{"deviceKind":"cli","devicePublicKey":""}`,
	} {
		request := httptest.NewRequest(http.MethodPost, "/auth/device/start", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		h.handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("%s answered %d, want 400: %s", body, recorder.Code, recorder.Body.String())
		}
	}
}

// TestDeviceApproveAdmitsAnyUserAndBindsThem is the flow end to end: start, approve as somebody
// with no relationship to the starting device, poll, and receive a token **for the approver**.
func TestDeviceApproveAdmitsAnyUserAndBindsThem(t *testing.T) {
	h := deviceAuthHarness(t, "device_approve")
	dbtest.SeedUser(t, h.dsn, "u_approver", "Approver", "approver@example.test")

	started := decodeJSON[deviceStartResponse](t,
		h.post(t, "/auth/device/start", "", map[string]string{
			"deviceKind": "cli", "devicePublicKey": "cli-device-key",
		}))

	approved := h.post(t, "/auth/device/approve", h.userToken(t, "u_approver"),
		map[string]string{"userCode": started.UserCode})
	if approved.Code != http.StatusOK {
		t.Fatalf("the approval answered %d: %s", approved.Code, approved.Body.String())
	}

	polled := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": started.DeviceCode})
	if polled.Code != http.StatusOK {
		t.Fatalf("the poll answered %d: %s", polled.Code, polled.Body.String())
	}
	body := decodeJSON[pollBody](t, polled)
	if body.Status != "ok" {
		t.Fatalf("the poll reports %q, want ok: %s", body.Status, polled.Body.String())
	}
	if body.UserID != "u_approver" {
		t.Fatalf("the device received a token for %q, want the approver -- the approver's own id "+
			"is what is bound to the request", body.UserID)
	}
}

// TestDeviceApproveRefusesTheWrongPrincipalKind is the wrong-kind column: a machine token and an
// anonymous caller are both 401, and neither is distinguishable from the other.
func TestDeviceApproveRefusesTheWrongPrincipalKind(t *testing.T) {
	h := deviceAuthHarness(t, "device_approve_kind")
	started := decodeJSON[deviceStartResponse](t,
		h.post(t, "/auth/device/start", "", map[string]string{"deviceKind": "cli"}))
	body := map[string]string{"userCode": started.UserCode}

	anonymous := h.post(t, "/auth/device/approve", "", body)
	machine := h.post(t, "/auth/device/approve", h.machineTokenFor(t, "m-1"), body)
	for name, recorder := range map[string]*httptest.ResponseRecorder{
		"an anonymous approval": anonymous, "a machine token": machine,
	} {
		if recorder.Code != http.StatusUnauthorized {
			t.Fatalf("%s answered %d, want 401: %s", name, recorder.Code, recorder.Body.String())
		}
	}
	if anonymous.Body.String() != machine.Body.String() {
		t.Fatalf("the two refusals differ: %s vs %s", anonymous.Body.String(), machine.Body.String())
	}
}

// TestDeviceApproveAnswersOneStatusForEveryBadCode is the 400-never-404 rule.
//
// Unknown, expired, already-approved and denied all answer the same body, so a caller holding a
// guessed code learns nothing about whether it is real.
func TestDeviceApproveAnswersOneStatusForEveryBadCode(t *testing.T) {
	h := deviceAuthHarness(t, "device_approve_bad")
	token := h.userToken(t, "u_approver")
	dbtest.SeedUser(t, h.dsn, "u_approver", "Approver", "approver@example.test")

	dbtest.SeedDeviceAuthRequest(t, h.dsn, "r_expired", hashBearerToken("dc-expired"), "EXPIRED1",
		"pending", "cli", "", "", time.Now().Add(-time.Minute))
	dbtest.SeedDeviceAuthRequest(t, h.dsn, "r_approved", hashBearerToken("dc-approved"), "APPROVED",
		"approved", "cli", "", "", time.Now().Add(time.Hour))
	dbtest.SeedDeviceAuthRequest(t, h.dsn, "r_denied", hashBearerToken("dc-denied"), "DENIED12",
		"denied", "cli", "", "", time.Now().Add(time.Hour))

	first := ""
	for _, code := range []string{"NOSUCHCD", "EXPIRED1", "APPROVED", "DENIED12"} {
		got := h.post(t, "/auth/device/approve", token, map[string]string{"userCode": code})
		if got.Code != http.StatusBadRequest {
			t.Fatalf("%q answered %d, want 400: %s", code, got.Code, got.Body.String())
		}
		if first == "" {
			first = got.Body.String()
			continue
		}
		if got.Body.String() != first {
			t.Fatalf("%q answered %s where an unknown code answered %s -- the states are "+
				"distinguishable", code, got.Body.String(), first)
		}
	}
}

// machineTokenFor mints the credential `readUserPrincipal` refuses. The account harness has no
// such helper because none of its own routes admit a machine principal; this one exists to prove
// that `/auth/device/approve` does not either.
func (h *accountHarness) machineTokenFor(t *testing.T, machineID string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: tokens.KindMachine, ID: machineID,
		KeyThumbprint: machineKeyThumbprint(t, tokens.KindMachine),
	})
	if err != nil {
		t.Fatalf("mint a machine token: %v", err)
	}
	return token
}

// The deny route, and the reason it exists: issue #96.
//
// `denied` was wired through the store, the protocol (`DeviceAuthPollDenied`), the poll response
// and the desktop client, and no route could ever set it. A user shown "is this you?" could
// approve or walk away; saying *no* left the request pending until it expired, which is the one
// answer a device-authorization prompt most needs to give.
//
// Asserted end to end rather than at the store, because the store half already worked -- the whole
// defect was the missing hop between the button and it.
func TestDeviceDenyRefusesTheRequestAndThePollSaysSo(t *testing.T) {
	h := deviceAuthHarness(t, "device_deny")
	dbtest.SeedUser(t, h.dsn, "u_denier", "Denier", "denier@example.test")

	started := decodeJSON[deviceStartResponse](t,
		h.post(t, "/auth/device/start", "", map[string]string{
			"deviceKind": "cli", "devicePublicKey": "cli-device-key",
		}))

	denied := h.post(t, "/auth/device/deny", h.userToken(t, "u_denier"),
		map[string]string{"userCode": started.UserCode})
	if denied.Code != http.StatusOK {
		t.Fatalf("the denial answered %d: %s", denied.Code, denied.Body.String())
	}

	polled := h.post(t, "/auth/device/poll", "", map[string]string{"deviceCode": started.DeviceCode})
	if polled.Code != http.StatusOK {
		t.Fatalf("the poll answered %d: %s", polled.Code, polled.Body.String())
	}
	body := decodeJSON[pollBody](t, polled)
	if body.Status != "denied" {
		t.Fatalf("the poll reports %q, want denied: %s", body.Status, polled.Body.String())
	}

	// A denial is final: the same code cannot then be approved, and a second denial does not
	// re-decide it. Both refusals go through the `status = pending` predicate in the UPDATE.
	if again := h.post(t, "/auth/device/approve", h.userToken(t, "u_denier"),
		map[string]string{"userCode": started.UserCode}); again.Code != http.StatusBadRequest {
		t.Fatalf("approving a denied code answered %d, want 400: %s", again.Code, again.Body.String())
	}
	if again := h.post(t, "/auth/device/deny", h.userToken(t, "u_denier"),
		map[string]string{"userCode": started.UserCode}); again.Code != http.StatusBadRequest {
		t.Fatalf("denying twice answered %d, want 400: %s", again.Code, again.Body.String())
	}
}

// The wrong-kind column for deny, matching its twin above: deciding a device request is an account
// action, so an anonymous caller and a machine token are both 401 and indistinguishable.
func TestDeviceDenyRefusesTheWrongPrincipalKind(t *testing.T) {
	h := deviceAuthHarness(t, "device_deny_kind")
	started := decodeJSON[deviceStartResponse](t,
		h.post(t, "/auth/device/start", "", map[string]string{"deviceKind": "cli"}))
	body := map[string]string{"userCode": started.UserCode}

	anonymous := h.post(t, "/auth/device/deny", "", body)
	machine := h.post(t, "/auth/device/deny", h.machineTokenFor(t, "m-1"), body)
	for name, recorder := range map[string]*httptest.ResponseRecorder{
		"an anonymous denial": anonymous, "a machine token": machine,
	} {
		if recorder.Code != http.StatusUnauthorized {
			t.Fatalf("%s answered %d, want 401: %s", name, recorder.Code, recorder.Body.String())
		}
	}
	if anonymous.Body.String() != machine.Body.String() {
		t.Fatalf("the two refusals differ: %s vs %s", anonymous.Body.String(), machine.Body.String())
	}
}
