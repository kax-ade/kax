package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

/*
`POST /enroll/machine` and the two device-authorization routes.

These three are the credential-flow half of the 31 (matrix class 10): each one turns a bearer
secret into an identity, and each one's preconditions live in a store statement rather than in the
handler that reads them. What is asserted here is mostly *what the request did to the database*,
because every interesting failure mode -- a single-use key spent twice, a membership rewritten by
whoever held a token, a code burned by being refused -- is a 200 that did the wrong thing.
*/

// --- POST /enroll/machine -----------------------------------------------------------------------

// TestEnrolmentAdmitsAnonymousAndAttributesToTheKeysMinter is the headless case: a box with no
// human on it and no identity until this call gives it one.
//
// The machine is attributed to `authKey.createdByUserId`, and `membership` is null -- there is
// nobody to make a member. The null is not an omission a client can ignore: it is how the CLI
// learns that the machine joined and the person did not.
func TestEnrolmentAdmitsAnonymousAndAttributesToTheKeysMinter(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_anonymous", orgHarnessOptions{})

	got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-one", "publicKey": "pk-new", "name": "headless",
	})
	if got.Code != http.StatusOK {
		t.Fatalf("an anonymous enrolment answered %d: %s", got.Code, got.Body.String())
	}
	response := decodeJSON[enrollMachineResponse](t, got)
	if response.OwnerUserID != "u_owner" {
		t.Errorf("the machine is attributed to %q, want the key's minter u_owner", response.OwnerUserID)
	}
	if response.WorkspaceID != "w1" || response.Role != "member" {
		t.Errorf("the response reports workspace %q at role %q, want w1/member",
			response.WorkspaceID, response.Role)
	}
	if response.Membership != nil {
		t.Errorf("an anonymous enrolment granted a membership: %+v", response.Membership)
	}
}

// TestEnrolmentAttributesToTheRedeemerAndJoinsThem is issue #51: the same credential that puts the
// machine in the workspace puts the person who redeemed it there too.
//
// Attribution following the redeemer is what makes it work at all -- `EffectiveRole` grants a
// machine's owner `owner` over it, which is what makes the teammate's `cadre ps` show the laptop
// they just enrolled.
func TestEnrolmentAttributesToTheRedeemerAndJoinsThem(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_redeemer", orgHarnessOptions{})
	h.events.taken()

	got := h.request(t, http.MethodPost, "/enroll/machine", h.token(t, "u_stranger"),
		map[string]string{"authKey": "key-one", "publicKey": "pk-new", "name": "laptop"})
	if got.Code != http.StatusOK {
		t.Fatalf("the enrolment answered %d: %s", got.Code, got.Body.String())
	}
	response := decodeJSON[enrollMachineResponse](t, got)
	if response.OwnerUserID != "u_stranger" {
		t.Errorf("the machine is attributed to %q, want the redeemer u_stranger", response.OwnerUserID)
	}
	if response.Membership == nil || response.Membership.UserID != "u_stranger" ||
		response.Membership.Role != "member" {
		t.Fatalf("the redeemer's membership is %+v, want u_stranger at member", response.Membership)
	}
	events := h.events.taken()
	if len(events) != 1 || events[0] != "org:member.changed:w1:u_stranger" {
		t.Fatalf("the enrolment emitted %v, want one member.changed for the redeemer -- the live "+
			"layer re-derives their visibility rooms from it", events)
	}
}

// TestEnrolmentNeverRewritesAnExistingMembership is the second of the three bounds.
//
// A `viewer` key handed to the workspace owner must not demote them, and a stale `admin` key must
// not re-promote somebody who was demoted. Role changes are a manager's act, not a bearer secret's.
func TestEnrolmentNeverRewritesAnExistingMembership(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_no_rewrite", orgHarnessOptions{})
	dbtest.SeedAuthKey(t, h.dsn, "k_viewer", hashBearerToken("key-viewer"), "w1", "u_owner",
		"viewer", "viewer key", 1, 0, time.Now().Add(time.Hour), nil)

	got := h.request(t, http.MethodPost, "/enroll/machine", h.token(t, "u_owner"),
		map[string]string{"authKey": "key-viewer", "publicKey": "pk-new", "name": "laptop"})
	if got.Code != http.StatusOK {
		t.Fatalf("the enrolment answered %d: %s", got.Code, got.Body.String())
	}
	response := decodeJSON[enrollMachineResponse](t, got)
	if response.Role != "viewer" {
		t.Errorf("the response reports the key's role as %q, want viewer", response.Role)
	}
	if response.Membership == nil || response.Membership.Role != "owner" {
		t.Fatalf("the redeemer now holds %+v, want the owner role they already had -- a viewer "+
			"key demoted the workspace owner", response.Membership)
	}
}

// TestAnOwnerKeyEnrolsTheMachineAndGrantsNothing is the redeemable-role re-check at redemption.
//
// `RedeemableRole` refuses `owner` at mint time, so this row can only exist from before that bound
// or from a database an attacker can write to -- which is exactly why a mint-time bound alone is
// not a bound. The machine still enrols; the membership does not happen, and `membership: null` is
// how the caller learns it.
func TestAnOwnerKeyEnrolsTheMachineAndGrantsNothing(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_owner_key", orgHarnessOptions{})
	dbtest.SeedAuthKey(t, h.dsn, "k_owner", hashBearerToken("key-owner"), "w1", "u_owner",
		"owner", "owner key", 1, 0, time.Now().Add(time.Hour), nil)

	got := h.request(t, http.MethodPost, "/enroll/machine", h.token(t, "u_stranger"),
		map[string]string{"authKey": "key-owner", "publicKey": "pk-new", "name": "laptop"})
	if got.Code != http.StatusOK {
		t.Fatalf("the enrolment answered %d: %s", got.Code, got.Body.String())
	}
	response := decodeJSON[enrollMachineResponse](t, got)
	if response.Membership != nil {
		t.Fatalf("an owner-roled key granted %+v, want no membership at all", response.Membership)
	}
	if response.MachineID == "" {
		t.Fatal("the machine did not enrol; the bound is on the membership, not on the enrolment")
	}
}

// TestEnrolmentFailsClosedOnAPresentButUnusableCredential is the third bound and the one that is
// easiest to lose in a port.
//
// Anonymous is admitted, but a request that carries an `authorization` header which is *not* a
// valid user token is refused outright rather than degraded to an anonymous enrolment. A machine
// token or an expired one silently spending a single-use key is unrecoverable once the key is
// spent.
//
// The refusal is also the concealing 401: a caller cannot learn from it whether the header was
// understood, only that it was not accepted.
func TestEnrolmentFailsClosedOnAPresentButUnusableCredential(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_failclosed", orgHarnessOptions{})
	body := map[string]string{"authKey": "key-one", "publicKey": "pk-new", "name": "laptop"}

	cases := map[string]string{
		"a machine token":     "Bearer " + h.machineToken(t, "m1"),
		"a garbage token":     "Bearer not-a-token",
		"a non-Bearer scheme": "Basic " + h.token(t, "u_owner"),
		"an empty Bearer":     "Bearer ",
	}
	for name, header := range cases {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/enroll/machine",
				strings.NewReader(`{"authKey":"key-one","publicKey":"pk-new","name":"laptop"}`))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("Authorization", header)
			recorder := httptest.NewRecorder()
			h.handler.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusUnauthorized {
				t.Fatalf("%s answered %d, want 401: %s", name, recorder.Code, recorder.Body.String())
			}
		})
	}
	// And the key is still unspent: a refused request must not consume the credential.
	if uses := h.authKeyUses(t, "k1"); uses != 0 {
		t.Fatalf("a refused enrolment spent %d uses of the key", uses)
	}
	// The same body with no header at all still works, which is what proves the refusals above
	// were about the header rather than about the request.
	if got := h.request(t, http.MethodPost, "/enroll/machine", "", body); got.Code != http.StatusOK {
		t.Fatalf("an anonymous enrolment answered %d: %s", got.Code, got.Body.String())
	}
}

// TestADuplicatePublicKeyDoesNotSpendTheAuthKey asserts the property the relay's ordering rule
// exists to produce: a refused re-enrolment leaves the key unspent.
//
// Over there the property *is* the order -- validate (400), refuse a duplicate (409), spend, create
// -- because the steps are separate awaits and a 409 after the increment burns a single-use key for
// good. Here the whole route is one transaction, so the rollback provides it and swapping the two
// checks changes nothing observable. The assertion is therefore on the database rather than on the
// sequence, which is the thing a client can actually be harmed by.
func TestADuplicatePublicKeyDoesNotSpendTheAuthKey(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_duplicate", orgHarnessOptions{})

	got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		// pk-m1 is m1's, already enrolled.
		"authKey": "key-one", "publicKey": "pk-m1", "name": "again",
	})
	if got.Code != http.StatusConflict {
		t.Fatalf("re-enrolling a known public key answered %d, want 409: %s", got.Code, got.Body.String())
	}
	if uses := h.authKeyUses(t, "k1"); uses != 0 {
		t.Fatalf("the refused re-enrolment spent %d uses; the key is now unusable", uses)
	}
}

// TestAnUnusableAuthKeyIsOneAnswer covers the four states that make a key unredeemable. All four
// are `400 invalid auth key`, so a caller cannot probe which hashes are real.
func TestAnUnusableAuthKeyIsOneAnswer(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_bad_keys", orgHarnessOptions{})
	past := time.Now().Add(-time.Hour)
	revoked := time.Now().Add(-time.Minute)
	dbtest.SeedAuthKey(t, h.dsn, "k_expired", hashBearerToken("key-expired"), "w1", "u_owner",
		"member", "expired", 1, 0, past, nil)
	dbtest.SeedAuthKey(t, h.dsn, "k_revoked", hashBearerToken("key-revoked"), "w1", "u_owner",
		"member", "revoked", 1, 0, time.Now().Add(time.Hour), &revoked)
	dbtest.SeedAuthKey(t, h.dsn, "k_spent", hashBearerToken("key-spent"), "w1", "u_owner",
		"member", "spent", 1, 1, time.Now().Add(time.Hour), nil)

	first := ""
	for _, key := range []string{"nosuchkey", "key-expired", "key-revoked", "key-spent"} {
		got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
			"authKey": key, "publicKey": "pk-" + key, "name": "laptop",
		})
		if got.Code != http.StatusBadRequest {
			t.Fatalf("%q answered %d, want 400: %s", key, got.Code, got.Body.String())
		}
		if first == "" {
			first = got.Body.String()
			continue
		}
		if got.Body.String() != first {
			t.Fatalf("%q answered %s where an unknown key answered %s -- the four states are "+
				"distinguishable", key, got.Body.String(), first)
		}
	}
}

// TestASingleUseKeyEnrolsExactlyOneMachine is the property `incrementAuthKeyUses` exists for.
//
// The relay's own doc records the defect this replaced: a read-then-write let two concurrent
// enrolments both observe `uses = 0` and both write `uses = 1`, so "single-use" held only for
// callers who arrived one at a time. Asserted sequentially here -- the concurrent case is
// internal/org's (TestIncrementAuthKeyUses...), where the transaction is reachable directly.
func TestASingleUseKeyEnrolsExactlyOneMachine(t *testing.T) {
	h := newOrgHarness(t, "org_enrol_single_use", orgHarnessOptions{})

	if got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-one", "publicKey": "pk-first", "name": "first",
	}); got.Code != http.StatusOK {
		t.Fatalf("the first enrolment answered %d: %s", got.Code, got.Body.String())
	}
	if got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-one", "publicKey": "pk-second", "name": "second",
	}); got.Code != http.StatusBadRequest {
		t.Fatalf("the second enrolment answered %d, want 400: %s", got.Code, got.Body.String())
	}
}

func (h *orgHarness) authKeyUses(t *testing.T, keyID string) int {
	t.Helper()
	var uses int
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "uses" FROM public."AuthKey" WHERE "id" = $1`, keyID).Scan(&uses); err != nil {
		t.Fatalf("reading the auth key's uses: %v", err)
	}
	return uses
}
