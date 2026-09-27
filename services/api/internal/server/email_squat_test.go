package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

const squatPassword = "hunter2-Long-enough"

func (h *accountHarness) register(t *testing.T, email string) *registerBody {
	t.Helper()
	got := h.post(t, "/auth/register", "", map[string]any{"email": email, "password": squatPassword, "displayName": "X"})
	if got.Code != http.StatusOK {
		return nil
	}
	body := decode[registerBody](t, got, http.StatusOK)
	return &body
}

// #880: an address is one account whatever its case. It is stored lower-cased, a second
// registration in another case is the 409 the first spelling gets, and login finds it by any case.
func TestAnEmailIsOneAccountWhateverItsCase(t *testing.T) {
	h := newAccountHarness(t, "acct_email_case", harnessOptions{})
	first := h.register(t, "CEO@Victim.Example")
	if first == nil {
		t.Fatal("registering the address failed")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "email" = 'ceo@victim.example'`); n != 1 {
		t.Errorf("the address was not stored lower-cased")
	}
	if got := h.post(t, "/auth/register", "", map[string]any{
		"email": "ceo@victim.example", "password": squatPassword, "displayName": "Look-alike",
	}); got.Code != http.StatusConflict {
		t.Errorf("a look-alike registration in another case answered %d, want 409", got.Code)
	}
	if got := h.post(t, "/auth/login", "", map[string]any{"email": "Ceo@VICTIM.example", "password": squatPassword}); got.Code != http.StatusOK {
		t.Errorf("login in another case answered %d, want 200", got.Code)
	}
}

// #880: an unconfirmed sign-up no longer holds an address forever. While its link can still be
// followed it keeps the address (releasing it then would let a squatter's link reach the owner at
// the moment they expect one); once the link has expired, the next registration takes it over.
func TestAnExpiredUnverifiedSignUpGivesItsAddressUp(t *testing.T) {
	h := newAccountHarness(t, "acct_email_squat", harnessOptions{requireEmailVerification: true})
	squat := h.register(t, "owner@victim.example")
	if squat == nil {
		t.Fatal("the squatting registration failed")
	}
	// Pending: the link can still be followed, so the address stays with it.
	h.registerRefused(t, "Owner@victim.example")
	// Back-dated past the TTL but with its link still live: still pending, by the link's own expiry.
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "createdAt" = now() - interval '25 hours' WHERE "id" = $1`, squat.UserID); err != nil {
		t.Fatal(err)
	}
	h.registerRefused(t, "owner@victim.example")

	expire(t, h, squat.UserID)
	owner := h.register(t, "owner@victim.example")
	if owner == nil {
		t.Fatal("the address's owner still could not register once the squatter's link had expired")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, squat.UserID); n != 0 {
		t.Error("the expired sign-up is still there beside the new one")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE lower("email") = 'owner@victim.example'`); n != 1 {
		t.Errorf("%d accounts hold the address, want 1", n)
	}
}

// An unverified account that nonetheless owns something -- here a device -- is not deleted to
// free its address: every RESTRICT foreign key refuses the delete, and the address stays taken.
func TestAnExpiredUnverifiedSignUpThatOwnsSomethingKeepsItsAddress(t *testing.T) {
	h := newAccountHarness(t, "acct_email_squat_owns", harnessOptions{requireEmailVerification: true})
	squat := h.register(t, "held@victim.example")
	if squat == nil {
		t.Fatal("registration failed")
	}
	dbtest.SeedDevice(t, h.dsn, "d-held", squat.UserID, "pk-held", "cli", "laptop", false)
	expire(t, h, squat.UserID)

	h.registerRefused(t, "held@victim.example")
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, squat.UserID); n != 1 {
		t.Error("the account that owns a device is gone")
	}
}

// An expired sign-up's pending device sign-in goes with it, rather than being left naming an account
// that no longer exists: DeviceAuthRequest has no foreign key to refuse the delete.
func TestAnExpiredSignUpTakesItsDeviceSignInsWithIt(t *testing.T) {
	h := newAccountHarness(t, "acct_email_squat_dar", harnessOptions{requireEmailVerification: true})
	squat := h.register(t, "dar@victim.example")
	if squat == nil {
		t.Fatal("registration failed")
	}
	dbtest.SeedDeviceAuthRequest(t, h.dsn, "dar-expired", "dar-expired-hash", "EXPIREDC", "approved", "cli", "",
		squat.UserID, time.Now().Add(time.Hour))
	expire(t, h, squat.UserID)
	if h.register(t, "dar@victim.example") == nil {
		t.Fatal("the address was not released")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."DeviceAuthRequest" WHERE "userId" = $1`, squat.UserID); n != 0 {
		t.Error("the released account's device sign-in was left behind")
	}
}

// The sweep expires what registration would release, and nothing else.
func TestTheSweepRemovesOnlyExpiredUnverifiedSignUpsThatOwnNothing(t *testing.T) {
	h := newAccountHarness(t, "acct_email_sweep", harnessOptions{requireEmailVerification: true})
	expired := h.register(t, "expired@example.com")
	pending := h.register(t, "pending@example.com")
	owning := h.register(t, "owning@example.com")
	if expired == nil || pending == nil || owning == nil {
		t.Fatal("registration failed")
	}
	dbtest.SeedUser(t, h.dsn, "u-verified", "Verified", "verified@example.com")
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "emailVerifiedAt" = now() WHERE "id" = 'u-verified'`); err != nil {
		t.Fatal(err)
	}
	withRoot := h.register(t, "root@example.com")
	if withRoot == nil {
		t.Fatal("registration failed")
	}
	dbtest.SetUserRecoveryKey(t, h.dsn, withRoot.UserID, "UPK", "WRAP")
	dbtest.SeedDevice(t, h.dsn, "d-owning", owning.UserID, "pk-owning", "cli", "laptop", false)
	for _, id := range []string{expired.UserID, owning.UserID, "u-verified", withRoot.UserID} {
		expire(t, h, id)
	}

	deleted, err := accounts.SweepExpiredUnverified(h.ctx, accounts.NewWriter(h.database.Writer), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 1 {
		t.Errorf("the sweep deleted %d accounts, want 1", deleted)
	}
	for id, want := range map[string]int{expired.UserID: 0, pending.UserID: 1, owning.UserID: 1, "u-verified": 1, withRoot.UserID: 1} {
		if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, id); n != want {
			t.Errorf("account %s: %d rows after the sweep, want %d", id, n, want)
		}
	}
}

// expire does to an account what a day's wait would: its creation is back-dated past the TTL and
// its confirmation link lapses (stored, like every expiry here, as a UTC instant).
func expire(t *testing.T, h *accountHarness, userID string) {
	t.Helper()
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "createdAt" = now() - interval '25 hours' WHERE "id" = $1`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."EmailVerification" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 hour' WHERE "userId" = $1`,
		userID); err != nil {
		t.Fatal(err)
	}
}

// registerRefused asserts the address is refused as taken: exactly 409, not any failure.
func (h *accountHarness) registerRefused(t *testing.T, email string) {
	t.Helper()
	got := h.post(t, "/auth/register", "", map[string]any{"email": email, "password": squatPassword, "displayName": "X"})
	if got.Code != http.StatusConflict {
		t.Errorf("registering %q answered %d, want 409: %s", email, got.Code, got.Body.String())
	}
}
