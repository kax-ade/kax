package relay

import (
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

/*
Device certificates on the directory read.

The relay's whole job with a certificate is to hand back exactly the bytes it was given. It cannot
verify one -- the signing key is the user's root and this service never receives it -- so the only
properties worth testing are that the bytes survive the round trip unaltered, and that a device
without one is distinguishable from a device carrying a literal `null`.

# Mutation log

| mutation | test that went red |
|---|---|
| `json_strip_nulls` dropped from `directoryUserColumns` | `TestAnUncertifiedDeviceCarriesNoCertificate` |
| the `::json` cast dropped from `d."cert"` | `TestACertificateSurvivesTheDirectoryJoinVerbatim` |
*/

// The canonical body is stored verbatim and must come back byte-identical: a verifier hashes
// exactly what the issuer hashed, so any re-spacing or re-ordering here fails every signature in
// the fleet for a reason that looks like a bad key.
func TestACertificateSurvivesTheDirectoryJoinVerbatim(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "device_cert_roundtrip")
	dbtest.SeedUser(t, dsn, "u-1", "One", "")
	dbtest.SeedDevice(t, dsn, "d-1", "u-1", "pk-1", "desktop", "one", false)

	const body = `{"userId":"u-1","deviceId":"d-1","devicePublicKey":"pk-1","upk":"UPK","issuedAt":"2026-09-08T12:00:00.000Z"}`
	execRelayFixture(t, dsn,
		`UPDATE public."Device" SET "cert" = $2, "certSig" = $3 WHERE "id" = $1`,
		"d-1", body, "SIG")

	user, err := store.FindUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if len(user.Devices) != 1 {
		t.Fatalf("%d devices, want 1", len(user.Devices))
	}
	if got := string(user.Devices[0].Cert); got != body {
		// Compared as text rather than as decoded JSON, deliberately: two documents that decode
		// equal can hash differently, and hashing is what a certificate is for.
		t.Errorf("cert\n got %s\nwant %s", got, body)
	}
	if user.Devices[0].Sig != "SIG" {
		t.Errorf("sig %q, want SIG", user.Devices[0].Sig)
	}
}

/*
An uncertified device carries *nothing*, not a certificate whose value is `null`.

Without `json_strip_nulls`, `json_build_object` emits `"cert": null`, which decodes into a
`json.RawMessage` holding the four bytes `null` -- non-empty, so `omitempty` keeps it, and the wire
carries `"cert": null` against a schema that types the field optional. A daemon would then see a
present-but-unusable certificate where the truth is that this device has none, and "uncertified"
and "malformed" are answers with different responses.
*/
func TestAnUncertifiedDeviceCarriesNoCertificate(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "device_cert_absent")
	dbtest.SeedUser(t, dsn, "u-1", "One", "")
	dbtest.SeedDevice(t, dsn, "d-1", "u-1", "pk-1", "desktop", "one", false)

	user, err := store.FindUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if len(user.Devices) != 1 {
		t.Fatalf("%d devices, want 1", len(user.Devices))
	}
	if user.Devices[0].Cert != nil {
		t.Errorf("cert %q, want nil: an absent certificate must not arrive as the literal null",
			string(user.Devices[0].Cert))
	}
	if user.Devices[0].Sig != "" {
		t.Errorf("sig %q, want empty", user.Devices[0].Sig)
	}
}

// The root a certificate verifies against travels with the owner, so a daemon has something to pin.
// Empty rather than an error for an account that never provisioned recovery: that is a real state,
// and a daemon reads it as "nothing to pin" rather than as an empty pin every certificate fails.
func TestTheOwnerCarriesTheRootPublicKey(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "device_cert_upk")
	dbtest.SeedUser(t, dsn, "u-1", "One", "")
	dbtest.SeedDevice(t, dsn, "d-1", "u-1", "pk-1", "desktop", "one", false)
	dbtest.SeedUser(t, dsn, "u-2", "Two", "")
	dbtest.SeedDevice(t, dsn, "d-2", "u-2", "pk-2", "desktop", "two", false)
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", "UPK-1", "WRAP")

	provisioned, err := store.FindUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if provisioned.RootPublicKey != "UPK-1" {
		t.Errorf("root %q, want UPK-1", provisioned.RootPublicKey)
	}

	bare, err := store.FindUser(ctx, "u-2")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if bare.RootPublicKey != "" {
		t.Errorf("root %q, want empty for an account with no recovery key", bare.RootPublicKey)
	}
}
