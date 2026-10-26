package main

import (
	"github.com/AlayaGear/gear-cadre/services/api/internal/server"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/config"
)

// A public deployment running without verification says so on boot; every other shape is quiet.
func TestOnlyAnUnverifiedPublicDeploymentWarnsAtBoot(t *testing.T) {
	for _, tc := range []struct {
		deployment string
		verifying  bool
		warns      bool
	}{
		{config.DeploymentPublic, false, true},
		{config.DeploymentPublic, true, false},
		{config.DeploymentPrivate, false, false},
		{config.DeploymentPrivate, true, false},
	} {
		got := unverifiedPublicWarning(&config.Config{Deployment: tc.deployment, RequireEmailVerification: tc.verifying})
		if tc.warns != (got != "") {
			t.Errorf("%s verifying=%v: warning %q, want warns=%v", tc.deployment, tc.verifying, got, tc.warns)
		}
		if tc.warns && !strings.Contains(got, "public mode without email verification: no SMTP configured") {
			t.Errorf("the warning does not say what it is: %q", got)
		}
	}
}

// The boot line says whether device-key proof is enforced, and "required" only when it is.
func TestTheBootLineSaysWhetherKeyProofIsRequired(t *testing.T) {
	if got := describeKeyProof(&config.Config{RequireKeyProof: true}); got != "required" {
		t.Errorf("key proof required: described as %q", got)
	}
	if got := describeKeyProof(&config.Config{}); !strings.HasPrefix(got, "optional") {
		t.Errorf("key proof off: described as %q", got)
	}
}

// #995 §2: the enrolment switch and the legacy window are on the boot line too, separately.
func TestTheBootLineSaysWhetherAnEnrolmentProofIsRequired(t *testing.T) {
	if got := describeEnrollProof(&config.Config{RequireEnrollProof: true}); got != "required" {
		t.Errorf("enrolment proof required: described as %q", got)
	}
	if got := describeEnrollProof(&config.Config{RequireKeyProof: true}); !strings.HasPrefix(got, "optional") {
		t.Errorf("the device-key switch changed the enrolment posture: %q", got)
	}
	want := "accepted-and-logged"
	if server.LegacyKeyProofRefused() {
		want = "refused"
	}
	if got := describeLegacyKeyProof(); got != want {
		t.Errorf("legacy key proof: described as %q, want %q", got, want)
	}
}
