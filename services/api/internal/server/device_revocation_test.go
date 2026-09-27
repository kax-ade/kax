package server

import (
	"context"
	"database/sql"
	"net/http"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// #869: revoking a device must end what that device holds -- its refresh tokens stop rotating,
// its access token stops authenticating at once rather than at its expiry -- and must leave the
// account's other device working.
func TestRevokingADeviceEndsItsTokensAndLeavesTheOthers(t *testing.T) {
	h := newAccountHarness(t, "acct_device_revoke_tokens", harnessOptions{})
	logged := h.registerAndLogin(t, "owner@example.com")

	stolenPublic, stolenSign := testKeyPair(t)
	keptPublic, keptSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-stolen", logged.UserID, stolenPublic, "desktop", "laptop", false)
	dbtest.SeedDevice(t, h.dsn, "d-kept", logged.UserID, keptPublic, "desktop", "desk", false)
	// A refresh token bound to the stolen device, as the device flow issues one.
	boundRefresh := "bound-refresh-token-for-the-stolen-device"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(boundRefresh), logged.UserID, "d-stolen",
		time.Now().Add(time.Hour), false)
	// And one bound to the device that is kept, which must survive.
	keptRefresh := "bound-refresh-token-for-the-kept-device"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(keptRefresh), logged.UserID, "d-kept",
		time.Now().Add(time.Hour), false)

	stolenToken := h.verifiedToken(t, stolenPublic, stolenSign)
	keptToken := h.verifiedToken(t, keptPublic, keptSign)
	if code := h.request(t, http.MethodGet, "/auth/devices", stolenToken, nil).Code; code != http.StatusOK {
		t.Fatalf("the device token does not authenticate before revocation (%d); the test would prove nothing", code)
	}

	// Revoked from the other device, as the owner of a stolen laptop would.
	if code := h.request(t, http.MethodDelete, "/auth/devices/d-stolen", keptToken, nil).Code; code != http.StatusOK {
		t.Fatalf("revoking the device answered %d", code)
	}

	if code := h.request(t, http.MethodGet, "/auth/devices", stolenToken, nil).Code; code != http.StatusUnauthorized {
		t.Errorf("the revoked device's access token still authenticates (%d), want 401", code)
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, stolenToken); err == nil {
		t.Errorf("the relay's verifier still admits the revoked device's token, so its socket could reconnect")
	}
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": boundRefresh}).Code; code != http.StatusUnauthorized {
		t.Errorf("the revoked device's refresh token still rotates (%d), want 401", code)
	}
	// The password sign-in's refresh token names no device, so it is the one a stolen laptop
	// holds from its own sign-in: it goes too.
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken}).Code; code != http.StatusUnauthorized {
		t.Errorf("the account's unbound refresh token still rotates after a device revocation (%d), want 401", code)
	}
	// Refused, and said so: 403 `device revoked` rather than the anonymous 401, so the device can
	// tell its user why (#203 §F). Still no token -- that is what `verifyWith`'s non-200 means.
	if code := h.verifyWith(t, stolenPublic, stolenSign); code != http.StatusForbidden {
		t.Errorf("the revoked device key answered %d, want 403 device revoked", code)
	}

	// The other device is untouched: its token, its refresh token and its key all still work.
	if code := h.request(t, http.MethodGet, "/auth/devices", keptToken, nil).Code; code != http.StatusOK {
		t.Errorf("the kept device's token stopped working (%d); revocation reached the wrong device", code)
	}
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": keptRefresh}).Code; code != http.StatusOK {
		t.Errorf("the kept device's refresh token stopped working (%d)", code)
	}
	if code := h.verifyWith(t, keptPublic, keptSign); code != http.StatusOK {
		t.Errorf("the kept device can no longer sign in (%d)", code)
	}
}

// Defence in depth: a refresh token bound to a device that is already revoked -- one that escaped
// the revocation, such as a row written before #869 -- does not rotate.
func TestARefreshTokenBoundToARevokedDeviceDoesNotRotate(t *testing.T) {
	h := newAccountHarness(t, "acct_refresh_revoked_device", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-gone", "u-1", "pk-gone", "cli", "old", true)
	raw := "refresh-token-that-escaped-its-device-revocation"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(raw), "u-1", "d-gone", time.Now().Add(time.Hour), false)

	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": raw}).Code; code != http.StatusUnauthorized {
		t.Errorf("a refresh token bound to a revoked device rotated (%d), want 401", code)
	}
}

// A device's epoch is also bumped by a suspension, which can be lifted. A device-bound token
// minted after the unsuspend must work; a revocation-only rule ("any device floor means revoked")
// would lock every device of an unsuspended account out for good.
func TestADeviceSignsInAgainAfterItsAccountIsUnsuspended(t *testing.T) {
	h := newAccountHarness(t, "acct_device_unsuspend", harnessOptions{})
	logged := h.registerAndLogin(t, "back@example.com")
	devicePublic, deviceSign := testKeyPair(t)
	dbtest.SeedDevice(t, h.dsn, "d-1", logged.UserID, devicePublic, "desktop", "laptop", false)
	before := h.verifiedToken(t, devicePublic, deviceSign)

	h.suspend(t, logged.UserID)
	h.unsuspend(t, logged.UserID)

	if code := h.request(t, http.MethodGet, "/auth/devices", before, nil).Code; code != http.StatusUnauthorized {
		t.Errorf("a device token from before the suspension works again (%d)", code)
	}
	after := h.verifiedToken(t, devicePublic, deviceSign)
	if code := h.request(t, http.MethodGet, "/auth/devices", after, nil).Code; code != http.StatusOK {
		t.Errorf("a device token minted after the unsuspend is refused (%d), want 200", code)
	}
}

// Review finding on #869: a rotation in flight when a device revocation starts must not leave
// its successor alive. The revocation's UPDATE is READ COMMITTED, so without a common first lock
// it skips a successor the rotation inserts before committing. This drives the routes' own
// transaction bodies (rotate, revokeOwnDevice) with the rotation held open after it has inserted
// its successor, and releases it only once the revocation is waiting on a lock.
func TestADeviceRevocationWaitsForARotationInFlightAndRevokesItsSuccessor(t *testing.T) {
	h := newAccountHarness(t, "acct_device_revoke_race", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "desktop", "laptop", false)
	raw := "unbound-refresh-token-being-rotated"
	dbtest.SeedRefreshToken(t, h.dsn, hashBearerToken(raw), "u-1", "", time.Now().Add(time.Hour), false)

	handlers := &accountWriteHandlers{routes: h.routes, log: h.routes.Logger}
	writer := accounts.NewWriter(h.database.Writer)
	rotating := make(chan refreshResponse, 1)
	release := make(chan struct{})
	rotated := make(chan error, 1)
	go func() {
		rotated <- writer.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
			response, err := handlers.rotate(ctx, s, raw)
			if err != nil {
				return err
			}
			rotating <- response
			<-release
			return nil
		})
	}()
	var successor refreshResponse
	select {
	case successor = <-rotating:
	case err := <-rotated:
		t.Fatalf("the rotation failed before it could be held open: %v", err)
	}

	revoked := make(chan error, 1)
	go func() {
		revoked <- writer.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
			return handlers.revokeOwnDevice(ctx, s, "u-1", "d-1")
		})
	}()
	h.waitForALockWaiter(t)
	close(release)
	if err := <-rotated; err != nil {
		t.Fatalf("rotation: %v", err)
	}
	if err := <-revoked; err != nil {
		t.Fatalf("revocation: %v", err)
	}
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": successor.RefreshToken}).Code; code != http.StatusUnauthorized {
		t.Errorf("the successor of a rotation in flight survived the device revocation (%d)", code)
	}
}

// Second review finding on #869: the revocation's account lock must not deadlock against a
// device-flow poll that re-authorises the same device. The poll holds the device row and then
// inserts a refresh token, whose foreign key takes FOR KEY SHARE on the account -- which an
// account lock taken FOR UPDATE would conflict with.
func TestADeviceRevocationDoesNotDeadlockAgainstAPollForTheSameDevice(t *testing.T) {
	h := newAccountHarness(t, "acct_device_revoke_poll", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedDevice(t, h.dsn, "d-1", "u-1", "pk-1", "desktop", "laptop", false)

	handlers := &accountWriteHandlers{routes: h.routes, log: h.routes.Logger}
	writer := accounts.NewWriter(h.database.Writer)
	holding := make(chan struct{})
	release := make(chan struct{})
	polled := make(chan error, 1)
	go func() {
		polled <- writer.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
			// What enrolPolledDevice does for a key its approver already holds: lock the device row.
			if _, err := s.LiveDeviceByPublicKey(ctx, "pk-1"); err != nil {
				return err
			}
			close(holding)
			<-release
			return s.CreateRefreshToken(ctx, accounts.NewRefreshToken{
				TokenHash: hashBearerToken("polled"), UserID: "u-1",
				DeviceID:  sql.NullString{String: "d-1", Valid: true},
				ExpiresAt: time.Now().Add(time.Hour),
			})
		})
	}()
	select {
	case <-holding:
	case err := <-polled:
		t.Fatalf("the poll failed before it held the device: %v", err)
	}
	revoked := make(chan error, 1)
	go func() {
		revoked <- writer.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
			return handlers.revokeOwnDevice(ctx, s, "u-1", "d-1")
		})
	}()
	h.waitForALockWaiter(t)
	close(release)
	if err := <-polled; err != nil {
		t.Errorf("the poll failed: %v", err)
	}
	if err := <-revoked; err != nil {
		t.Errorf("the revocation failed: %v", err)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."RefreshToken" WHERE "deviceId" = 'd-1' AND "revokedAt" IS NULL`); n != 0 {
		t.Errorf("%d refresh token(s) of the revoked device are still live", n)
	}
}

// waitForALockWaiter returns once some backend on this test's database is waiting on a lock, so a
// test knows the transaction it just started has reached the lock it is meant to queue on.
func (h *accountHarness) waitForALockWaiter(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var waiting int
		if err := h.database.Reader.QueryRowContext(h.ctx,
			`SELECT count(*) FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting); err != nil {
			t.Fatalf("pg_stat_activity: %v", err)
		}
		if waiting > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("no transaction ever waited on a lock; the test is not exercising the interleaving it names")
}
