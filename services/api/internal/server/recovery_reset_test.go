package server

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/recovery"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

func TestDecodeResetRecoveryRequestRequiresConfirmAndValidFields(t *testing.T) {
	// Valid minimal reset request.
	req, err := decodeResetRecoveryRequest([]byte(`{
		"recoveryPublicKey":"rpk-new",
		"recoveryCodeWrap":"rcw-new",
		"confirmReset":true
	}`))
	if err != nil || !req.valid() {
		t.Fatalf("expected valid reset request, got req=%+v err=%v", req, err)
	}
	if req.KeepCurrentDeviceID != "" || len(req.DeviceWraps) != 0 {
		t.Fatalf("unexpected optional fields: %+v", req)
	}

	// Valid request keeping current device with a wrap.
	req, err = decodeResetRecoveryRequest([]byte(`{
		"recoveryPublicKey":"rpk-new",
		"recoveryCodeWrap":"rcw-new",
		"confirmReset":true,
		"keepCurrentDeviceId":"dev-1",
		"deviceWraps":[{"deviceId":"dev-1","boxed":"b","nonce":"n","senderPublicKey":"spk"}]
	}`))
	if err != nil || !req.valid() || req.KeepCurrentDeviceID != "dev-1" || len(req.DeviceWraps) != 1 {
		t.Fatalf("expected valid reset request with device wrap, got req=%+v err=%v", req, err)
	}

	// Refused cases: missing/false confirmReset, empty key/wrap, explicit null deviceWraps, case variant.
	invalid := []struct {
		name string
		raw  string
	}{
		{"confirmReset false", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","confirmReset":false}`},
		{"confirmReset absent", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw"}`},
		{"empty key", `{"recoveryPublicKey":"","recoveryCodeWrap":"rcw","confirmReset":true}`},
		{"empty wrap", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"","confirmReset":true}`},
		{"null deviceWraps", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","confirmReset":true,"deviceWraps":null}`},
		{"case variant confirmReset", `{"recoveryPublicKey":"rpk","recoveryCodeWrap":"rcw","CONFIRMRESET":true}`},
	}
	for _, tc := range invalid {
		got, err := decodeResetRecoveryRequest([]byte(tc.raw))
		if err == nil && got.valid() {
			t.Errorf("%s: expected refusal, got valid %+v", tc.name, got)
		}
	}
}

func TestResetRouteIsInWriteRoutePatternsAndLifecycleSupportsArchiveTombstone(t *testing.T) {
	found := false
	for _, pattern := range writeRoutePatterns {
		if pattern == "POST /auth/recovery/reset" {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("POST /auth/recovery/reset missing from writeRoutePatterns (would 404 when Writes == nil)")
	}
	if lifecycle.KindSessionArchive.IsPrincipal() {
		t.Fatal("KindSessionArchive must not be a principal")
	}
	if recovery.ArchiveUnopenableMessage == "" {
		t.Fatal("ArchiveUnopenableMessage must be non-empty")
	}
}

func TestValidateKeepCurrentDeviceRequiresMatchingAuthenticatedDevice(t *testing.T) {
	devPrincipal := auth.Principal{Kind: tokens.KindUser, ID: "u-1", DeviceID: "dev-1"}
	if err := validateKeepCurrentDevice(devPrincipal, ""); err != nil {
		t.Fatalf("empty keepCurrentDeviceId should be allowed: %v", err)
	}
	if err := validateKeepCurrentDevice(devPrincipal, "dev-1"); err != nil {
		t.Fatalf("matching authenticated device should be allowed: %v", err)
	}
	if err := validateKeepCurrentDevice(devPrincipal, "dev-other"); !errors.Is(err, errRouteForbidden) {
		t.Fatalf("mismatched keepCurrentDeviceId must be forbidden, got %v", err)
	}

	passwordPrincipal := auth.Principal{Kind: tokens.KindUser, ID: "u-1", DeviceID: ""}
	if err := validateKeepCurrentDevice(passwordPrincipal, "dev-1"); !errors.Is(err, errRouteForbidden) {
		t.Fatalf("password token without bound DeviceID must not keep an arbitrary device, got %v", err)
	}
}

func TestResetAccountRecoveryFailsClosedWithoutLifecycleStore(t *testing.T) {
	var session recovery.Session
	_, err := session.ResetAccountRecovery(context.Background(), nil, "u-1", "rpk", "rcw", "", nil)
	if !errors.Is(err, recovery.ErrLifecycleRequired) {
		t.Fatalf("expected ErrLifecycleRequired when lifecycle store is nil, got %v", err)
	}
}
