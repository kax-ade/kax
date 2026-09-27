package server

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func (h *orgHarness) scalar(t *testing.T, query string) int {
	t.Helper()
	conn, err := sql.Open("pgx", h.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var n int
	if err := conn.QueryRowContext(context.Background(), query).Scan(&n); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return n
}

// TestAnAccountCannotEnrolMoreMachinesThanTheQuota is #747's soft quota on machines per account:
// past it an enrolment is refused with 409 naming the limit, and -- because the whole route is one
// transaction -- the refusal spends nothing: the auth key's use count is where it was.
func TestAnAccountCannotEnrolMoreMachinesThanTheQuota(t *testing.T) {
	h := newOrgHarness(t, "org_machine_quota", orgHarnessOptions{maxMachines: 2})
	dbtest.SeedAuthKey(t, h.dsn, "k-many", hashBearerToken("key-many"), "w1", "u_owner", "member", "many",
		10, 0, time.Now().Add(time.Hour), nil)
	const ownedByOwner = `SELECT count(*) FROM public."Machine" WHERE "ownerUserId" = 'u_owner'`
	enrol := func(i int) *httptest.ResponseRecorder {
		return h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
			"authKey": "key-many", "publicKey": fmt.Sprintf("pk-quota-%d", i), "name": fmt.Sprintf("box %d", i),
		})
	}
	// The org fixture gives u_owner one machine already; the quota of 2 leaves room for one more.
	if start := h.scalar(t, ownedByOwner); start != 1 {
		t.Fatalf("the fixture gives u_owner %d machines; this test assumes 1", start)
	}
	for i := 1; i < 2; i++ {
		if got := enrol(i); got.Code != http.StatusOK {
			t.Fatalf("enrolment %d within the quota answered %d: %s", i, got.Code, got.Body.String())
		}
	}
	uses := h.scalar(t, `SELECT uses FROM public."AuthKey" WHERE "id" = 'k-many'`)

	got := enrol(99)
	if got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), "machine quota exceeded") ||
		!strings.Contains(got.Body.String(), `"limit":2`) {
		t.Fatalf("an enrolment past the quota answered %d %s, want 409 naming the limit", got.Code, got.Body.String())
	}
	if n := h.scalar(t, ownedByOwner); n != 2 {
		t.Fatalf("the account owns %d machines after a refused enrolment, want 2", n)
	}
	if n := h.scalar(t, `SELECT uses FROM public."AuthKey" WHERE "id" = 'k-many'`); n != uses {
		t.Fatalf("a refused enrolment spent the auth key (%d uses, want %d)", n, uses)
	}

	// Another account's quota is its own.
	dbtest.SeedAuthKey(t, h.dsn, "k-other", hashBearerToken("key-other"), "w2", "u_stranger", "member", "other",
		1, 0, time.Now().Add(time.Hour), nil)
	if got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
		"authKey": "key-other", "publicKey": "pk-stranger", "name": "theirs",
	}); got.Code != http.StatusOK {
		t.Fatalf("another account's enrolment answered %d: %s", got.Code, got.Body.String())
	}
}

// TestConcurrentEnrolmentsCannotBothTakeTheLastSlot: the count is taken under the owner's row lock,
// so of two enrolments racing for the last slot exactly one is admitted.
func TestConcurrentEnrolmentsCannotBothTakeTheLastSlot(t *testing.T) {
	// The fixture's one machine for u_owner plus one slot.
	h := newOrgHarness(t, "org_machine_quota_race", orgHarnessOptions{maxMachines: 2})
	// Two different keys by the same minter: spending one key locks only that key's row, so the
	// owner's row lock is the only thing that can serialise these two.
	for i := 0; i < 2; i++ {
		dbtest.SeedAuthKey(t, h.dsn, fmt.Sprintf("k-race-%d", i), hashBearerToken(fmt.Sprintf("key-race-%d", i)),
			"w1", "u_owner", "member", "race", 10, 0, time.Now().Add(time.Hour), nil)
	}
	codes := make(chan int, 2)
	start := make(chan struct{})
	for i := 0; i < 2; i++ {
		go func(i int) {
			<-start
			codes <- h.request(t, http.MethodPost, "/enroll/machine", "", map[string]string{
				"authKey": fmt.Sprintf("key-race-%d", i), "publicKey": fmt.Sprintf("pk-race-%d", i), "name": "racer",
			}).Code
		}(i)
	}
	close(start)
	got := map[int]int{}
	for i := 0; i < 2; i++ {
		got[<-codes]++
	}
	if got[http.StatusOK] != 1 || got[http.StatusConflict] != 1 {
		t.Fatalf("two enrolments racing for one slot answered %v, want one 200 and one 409", got)
	}
	if n := h.scalar(t, `SELECT count(*) FROM public."Machine" WHERE "ownerUserId" = 'u_owner'`); n != 2 {
		t.Fatalf("u_owner owns %d machines after the race, want 2", n)
	}
}

// TestTheQuotaIsChargedToTheRedeemer: with a signed-in redeemer the machine is theirs, so it is
// their quota that is spent -- not the key minter's, whose own quota a teammate's laptop must not
// use up.
func TestTheQuotaIsChargedToTheRedeemer(t *testing.T) {
	h := newOrgHarness(t, "org_machine_quota_redeemer", orgHarnessOptions{maxMachines: 1})
	dbtest.SeedAuthKey(t, h.dsn, "k-team", hashBearerToken("key-team"), "w1", "u_owner", "member", "team",
		10, 0, time.Now().Add(time.Hour), nil)
	// u_owner is already at the limit of 1 with the fixture's machine; a redeemer enrolling with
	// u_owner's key is not.
	got := h.request(t, http.MethodPost, "/enroll/machine", h.token(t, "u_stranger"), map[string]string{
		"authKey": "key-team", "publicKey": "pk-redeemed", "name": "teammate laptop",
	})
	if got.Code != http.StatusOK {
		t.Fatalf("a redeemer under their own quota was refused: %d %s", got.Code, got.Body.String())
	}
	if n := h.scalar(t, `SELECT count(*) FROM public."Machine" WHERE "ownerUserId" = 'u_stranger'`); n != 1 {
		t.Fatalf("the redeemed machine is not the redeemer's")
	}
}
