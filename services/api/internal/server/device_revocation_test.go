package server

import (
	"net/http"
	"testing"
	"time"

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
	if code := h.verifyWith(t, stolenPublic, stolenSign); code != http.StatusUnauthorized {
		t.Errorf("the revoked device key still signs in (%d), want 401", code)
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
