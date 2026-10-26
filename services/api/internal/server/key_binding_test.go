package server

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// bindingSigner is a key pair that signs either the bare nonce (sign-in, and pre-#995 binding
// proofs) or the key-binding transcript for a purpose (#995 §2).
type bindingSigner struct {
	public  string
	private ed25519.PrivateKey
}

func newBindingSigner(t *testing.T) bindingSigner {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return bindingSigner{public: base64.StdEncoding.EncodeToString(public), private: private}
}

func (s bindingSigner) bare(t *testing.T, nonce string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(nonce)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(ed25519.Sign(s.private, raw))
}

func (s bindingSigner) binding(purpose, nonce string) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(s.private,
		[]byte(challenge.KeyBindingTranscript(purpose, s.public, nonce))))
}

func (h *accountHarness) issue(t *testing.T, publicKey string) (id, nonce string) {
	t.Helper()
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": publicKey}), http.StatusOK)
	return issued.ChallengeID, issued.Nonce
}

// Acceptance (#995 §2): a valid binding proof is refused by `POST /auth/verify`.
func TestABindingProofCannotSignIn(t *testing.T) {
	h := newAccountHarness(t, "acct_binding_not_signin", harnessOptions{})
	logged := h.registerAndLogin(t, "binder@example.com")
	key := newBindingSigner(t)

	id, nonce := h.issue(t, key.public)
	if got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": key.public, "kind": "desktop", "name": "laptop",
		"proof": map[string]string{"challengeId": id, "signature": key.binding(challenge.PurposeDeviceRegister, nonce)},
	}); got.Code != http.StatusOK {
		t.Fatalf("registering with a transcript proof answered %d %s", got.Code, got.Body.String())
	}

	id, nonce = h.issue(t, key.public)
	got := h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": id, "signature": key.binding(challenge.PurposeDeviceRegister, nonce),
	})
	if got.Code != http.StatusUnauthorized {
		t.Errorf("a binding proof presented as a sign-in answered %d, want 401", got.Code)
	}
	// The baseline: the same device does sign in with a bare-nonce signature.
	if got := h.verifyResponse(t, key.public, func(n string) string { return key.bare(t, n) }); got.Code != http.StatusOK {
		t.Errorf("a sign-in signature answered %d, want 200: %s", got.Code, got.Body.String())
	}
}

// Acceptance (#995 §2): once the window closes, a sign-in signature is refused as a binding proof,
// on both device-binding routes.
func TestASignInSignatureIsRefusedAsABindingProofOnceTheWindowCloses(t *testing.T) {
	h := newAccountHarness(t, "acct_binding_window_closed", harnessOptions{refuseLegacyKeyProof: true})
	logged := h.registerAndLogin(t, "strict-binder@example.com")
	key := newBindingSigner(t)

	id, nonce := h.issue(t, key.public)
	got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": key.public, "kind": "desktop", "name": "laptop",
		"proof": map[string]string{"challengeId": id, "signature": key.bare(t, nonce)},
	})
	if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "key proof invalid") {
		t.Errorf("a bare-nonce proof on /auth/devices answered %d %s, want 400 key proof invalid", got.Code, got.Body.String())
	}
	id, nonce = h.issue(t, key.public)
	got = h.post(t, "/auth/device/start", "", map[string]any{
		"deviceKind": "cli", "devicePublicKey": key.public,
		"proof": map[string]string{"challengeId": id, "signature": key.bare(t, nonce)},
	})
	if got.Code != http.StatusBadRequest {
		t.Errorf("a bare-nonce proof on /auth/device/start answered %d, want 400", got.Code)
	}
	// A proof for one route does not bind on another.
	id, nonce = h.issue(t, key.public)
	got = h.post(t, "/auth/device/start", "", map[string]any{
		"deviceKind": "cli", "devicePublicKey": key.public,
		"proof": map[string]string{"challengeId": id, "signature": key.binding(challenge.PurposeDeviceRegister, nonce)},
	})
	if got.Code != http.StatusBadRequest {
		t.Errorf("a device-register proof on /auth/device/start answered %d, want 400", got.Code)
	}
	id, nonce = h.issue(t, key.public)
	got = h.post(t, "/auth/device/start", "", map[string]any{
		"deviceKind": "cli", "devicePublicKey": key.public,
		"proof": map[string]string{"challengeId": id, "signature": key.binding(challenge.PurposeDeviceStart, nonce)},
	})
	if got.Code != http.StatusOK {
		t.Errorf("a device-start transcript proof answered %d %s, want 200", got.Code, got.Body.String())
	}
}

// Acceptance (#995 §2): old clients keep working while the window is open, and each bare-nonce
// proof is logged.
func TestAnOldClientsBareProofIsAcceptedAndLoggedDuringTheWindow(t *testing.T) {
	h := newAccountHarness(t, "acct_binding_window_open", harnessOptions{requireKeyProof: true})
	logged := h.registerAndLogin(t, "old-client@example.com")
	key := newBindingSigner(t)

	id, nonce := h.issue(t, key.public)
	got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": key.public, "kind": "desktop", "name": "laptop",
		"proof": map[string]string{"challengeId": id, "signature": key.bare(t, nonce)},
	})
	if got.Code != http.StatusOK {
		t.Fatalf("a pre-#995 client's bare proof answered %d %s, want 200", got.Code, got.Body.String())
	}
	if logs := h.logs.raw(); !strings.Contains(logs, "legacy key proof accepted") || !strings.Contains(logs, "device-register") {
		t.Errorf("the legacy proof was not logged with its route: %s", logs)
	}
}

func (h *orgHarness) enrollProof(t *testing.T, key bindingSigner, sign func(nonce string) string) map[string]string {
	t.Helper()
	issued, err := h.challenges.Create(key.public)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{"challengeId": issued.ChallengeID, "signature": sign(issued.Nonce)}
}

// Acceptance (#995 §2): `POST /enroll/machine` verifies a proof when one is sent.
func TestEnrolmentChecksAProofThatIsSent(t *testing.T) {
	h := newOrgHarness(t, "org_enroll_proof_sent", orgHarnessOptions{})
	dbtest.SeedAuthKey(t, h.dsn, "k-1", hashBearerToken("key-1"), "w1", "u_owner", "member", "one",
		10, 0, time.Now().Add(time.Hour), nil)
	key, other := newBindingSigner(t), newBindingSigner(t)
	enrol := func(proof any) *http.Response {
		body := map[string]any{"authKey": "key-1", "publicKey": key.public, "name": "box"}
		if proof != nil {
			body["proof"] = proof
		}
		return h.request(t, http.MethodPost, "/enroll/machine", "", body).Result()
	}
	bad := map[string]map[string]string{
		"a bare-nonce signature": h.enrollProof(t, key, func(n string) string { return key.bare(t, n) }),
		"a device-register proof": h.enrollProof(t, key, func(n string) string {
			return key.binding(challenge.PurposeDeviceRegister, n)
		}),
		"another key's signature": h.enrollProof(t, key, func(n string) string {
			return other.binding(challenge.PurposeEnrollMachine, n)
		}),
	}
	for what, proof := range bad {
		if got := enrol(proof); got.StatusCode != http.StatusBadRequest {
			t.Errorf("%s answered %d, want 400", what, got.StatusCode)
		}
	}
	if n := h.scalar(t, `SELECT uses FROM public."AuthKey" WHERE id = 'k-1'`); n != 0 {
		t.Errorf("a refused proof spent the auth key (%d uses)", n)
	}
	good := h.enrollProof(t, key, func(n string) string { return key.binding(challenge.PurposeEnrollMachine, n) })
	if got := enrol(good); got.StatusCode != http.StatusOK {
		t.Fatalf("a valid enrolment proof answered %d", got.StatusCode)
	}
}

// Acceptance (#995 §2): a missing proof is refused when the deployment requires one, and accepted
// when it does not (every client before #995 sends none).
func TestEnrolmentRefusesAMissingProofOnlyWhenRequired(t *testing.T) {
	for _, required := range []bool{false, true} {
		name := "org_enroll_proof_optional"
		if required {
			name = "org_enroll_proof_required"
		}
		h := newOrgHarness(t, name, orgHarnessOptions{requireEnrollProof: required})
		dbtest.SeedAuthKey(t, h.dsn, "k-1", hashBearerToken("key-1"), "w1", "u_owner", "member", "one",
			10, 0, time.Now().Add(time.Hour), nil)
		key := newBindingSigner(t)
		got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]any{
			"authKey": "key-1", "publicKey": key.public, "name": "box",
		})
		switch {
		case required && (got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "key proof required")):
			t.Errorf("required: an enrolment without a proof answered %d %s, want 400 key proof required", got.Code, got.Body.String())
		case !required && got.Code != http.StatusOK:
			t.Errorf("optional: an enrolment without a proof answered %d %s, want 200", got.Code, got.Body.String())
		}
		if required {
			proof := h.enrollProof(t, key, func(n string) string { return key.binding(challenge.PurposeEnrollMachine, n) })
			got = h.request(t, http.MethodPost, "/enroll/machine", "", map[string]any{
				"authKey": "key-1", "publicKey": key.public, "name": "box", "proof": proof,
			})
			if got.Code != http.StatusOK {
				t.Errorf("required: an enrolment with a proof answered %d %s", got.Code, got.Body.String())
			}
		}
	}
}

func TestTheWindowClosesWhenTheFloorReachesTheFirstBuildThatSendsTheTranscript(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{{"0.2.18", "0.3.0", false}, {"0.3.0", "0.3.0", true}, {"0.3.1", "0.3.0", true}, {"0.2.99", "0.3.0", false}, {"1.0.0", "0.3.0", true}} {
		if got := versionAtLeast(c.a, c.b); got != c.want {
			t.Errorf("versionAtLeast(%s, %s) = %v", c.a, c.b, got)
		}
	}
	if LegacyKeyProofRefused() != versionAtLeast(MinClientVersion, KeyBindingProofSince) {
		t.Error("LegacyKeyProofRefused does not follow the floor")
	}
}

// Review of #995 §2: with no challenge store wired, a proof that is sent cannot be checked and is
// refused, a missing one is refused only when required, and in no case is the auth key spent.
func TestEnrolmentWithNoChallengeStore(t *testing.T) {
	for _, required := range []bool{false, true} {
		name := "org_enroll_no_store_optional"
		if required {
			name = "org_enroll_no_store_required"
		}
		h := newOrgHarness(t, name, orgHarnessOptions{noChallenges: true, requireEnrollProof: required})
		dbtest.SeedAuthKey(t, h.dsn, "k-1", hashBearerToken("key-1"), "w1", "u_owner", "member", "one",
			10, 0, time.Now().Add(time.Hour), nil)
		key := newBindingSigner(t)
		// A proof from a store the routes do not hold: it cannot be checked here, so it is refused.
		proof := h.enrollProof(t, key, func(n string) string { return key.binding(challenge.PurposeEnrollMachine, n) })
		got := h.request(t, http.MethodPost, "/enroll/machine", "", map[string]any{
			"authKey": "key-1", "publicKey": key.public, "name": "box", "proof": proof,
		})
		if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "key proof invalid") {
			t.Errorf("required=%v: a proof with no store answered %d %s, want 400 key proof invalid", required, got.Code, got.Body.String())
		}
		if n := h.scalar(t, `SELECT uses FROM public."AuthKey" WHERE id = 'k-1'`); n != 0 {
			t.Errorf("required=%v: a refused proof spent the auth key", required)
		}
		got = h.request(t, http.MethodPost, "/enroll/machine", "", map[string]any{
			"authKey": "key-1", "publicKey": key.public, "name": "box",
		})
		want := http.StatusOK
		if required {
			want = http.StatusBadRequest
		}
		if got.Code != want {
			t.Errorf("required=%v: no proof and no store answered %d, want %d", required, got.Code, want)
		}
	}
}
