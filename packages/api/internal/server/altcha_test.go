package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/altcha"
)

const testAltchaKey = "an-altcha-hmac-key-of-at-least-32-bytes"

// solveAltcha is the client's half: hash the salt against each candidate until the digest
// matches, then hand back the base64 payload. What packages/client's worker does, in six lines.
func solveAltcha(t *testing.T, challenge altcha.Challenge) string {
	t.Helper()
	for n := int64(0); n <= challenge.MaxNumber; n++ {
		sum := sha256.Sum256([]byte(challenge.Salt + strconv.FormatInt(n, 10)))
		if hex.EncodeToString(sum[:]) != challenge.Challenge {
			continue
		}
		payload, err := json.Marshal(map[string]any{
			"algorithm": challenge.Algorithm,
			"challenge": challenge.Challenge,
			"number":    n,
			"salt":      challenge.Salt,
			"signature": challenge.Signature,
		})
		if err != nil {
			t.Fatalf("marshalling the solution: %v", err)
		}
		return base64.StdEncoding.EncodeToString(payload)
	}
	t.Fatalf("no solution at or below %d", challenge.MaxNumber)
	return ""
}

func fetchAltchaChallenge(t *testing.T, h *accountHarness) altcha.Challenge {
	t.Helper()
	response := get(t, h.handler, "/auth/altcha/challenge")
	if response.Code != http.StatusOK {
		t.Fatalf("GET /auth/altcha/challenge: status %d, want 200", response.Code)
	}
	var challenge altcha.Challenge
	if err := json.Unmarshal(response.Body.Bytes(), &challenge); err != nil {
		t.Fatalf("unmarshalling the challenge: %v", err)
	}
	return challenge
}

func registerWithProof(email, altchaPayload string) map[string]string {
	body := map[string]string{"email": email, "password": "correct-horse", "displayName": "A"}
	if altchaPayload != "" {
		body["altcha"] = altchaPayload
	}
	return body
}

// The happy path, and the assertion that matters most in it: solving once works.
func TestRegisterAcceptsASolvedAltcha(t *testing.T) {
	h := newAccountHarness(t, "altcha_ok", harnessOptions{altchaKey: testAltchaKey})
	solved := solveAltcha(t, fetchAltchaChallenge(t, h))

	response := h.post(t, "/auth/register", "", registerWithProof("a@example.com", solved))
	if response.Code != http.StatusOK {
		t.Fatalf("status %d, want 200: %s", response.Code, response.Body.String())
	}
}

// The reason the AltchaSolution table exists. Without single-use, an attacker solves one
// challenge and registers with it until the salt expires -- which is the whole attack the
// proof of work is priced against.
func TestRegisterRefusesAReplayedAltcha(t *testing.T) {
	h := newAccountHarness(t, "altcha_replay", harnessOptions{altchaKey: testAltchaKey})
	solved := solveAltcha(t, fetchAltchaChallenge(t, h))

	if code := h.post(t, "/auth/register", "", registerWithProof("first@example.com", solved)).Code; code != http.StatusOK {
		t.Fatalf("the first registration: status %d, want 200", code)
	}

	response := h.post(t, "/auth/register", "", registerWithProof("second@example.com", solved))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("the replay: status %d, want 400", response.Code)
	}
	if got := errorField(t, response.Body.Bytes()); got != "altcha expired" {
		t.Errorf("error %q, want \"altcha expired\" -- replay and staleness share one answer", got)
	}
}

// A rollback must not spend the solution. A user whose first attempt collided with a taken
// address should be able to correct the address, not solve a second puzzle.
func TestAFailedRegistrationDoesNotBurnTheAltcha(t *testing.T) {
	h := newAccountHarness(t, "altcha_rollback", harnessOptions{altchaKey: testAltchaKey})
	solved := solveAltcha(t, fetchAltchaChallenge(t, h))

	// Seed the collision, then spend the proof against it.
	if code := h.post(t, "/auth/register", "", registerWithProof("taken@example.com", solveAltcha(t, fetchAltchaChallenge(t, h)))).Code; code != http.StatusOK {
		t.Fatalf("seeding the taken address: status %d, want 200", code)
	}
	if code := h.post(t, "/auth/register", "", registerWithProof("taken@example.com", solved)).Code; code != http.StatusConflict {
		t.Fatalf("the colliding registration: status %d, want 409", code)
	}

	// Same proof, a free address. The 409 rolled the consumption back with everything else.
	if code := h.post(t, "/auth/register", "", registerWithProof("free@example.com", solved)).Code; code != http.StatusOK {
		t.Fatalf("reusing the proof after a rolled-back attempt: status %d, want 200", code)
	}

	// ...and the run that *succeeded* did spend it. Without this the test passes with
	// consumption removed altogether: a taken address 409s and a free one succeeds whether or
	// not anything is being recorded, so the assertions above are about the 409 rather than
	// about the rollback.
	if code := h.post(t, "/auth/register", "", registerWithProof("third@example.com", solved)).Code; code != http.StatusBadRequest {
		t.Fatalf("a third use of the proof: status %d, want 400 -- the successful run must consume it", code)
	}
}

func TestRegisterRefusesAMissingOrWrongAltcha(t *testing.T) {
	forged, err := altcha.NewChallengeFor([]byte("a-different-key-of-at-least-32-bytes!!"), 1000, time.Now().Add(10*time.Minute))
	if err != nil {
		t.Fatalf("building a foreign challenge: %v", err)
	}

	for name, testCase := range map[string]struct{ payload, want string }{
		"absent":           {"", "altcha required"},
		"not a payload":    {"!!!!", "altcha invalid"},
		"signed elsewhere": {"", "altcha invalid"},
		"unsolved":         {"", "altcha invalid"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newAccountHarness(t, "altcha_bad_"+sanitise(name), harnessOptions{altchaKey: testAltchaKey})
			payload := testCase.payload
			switch name {
			case "signed elsewhere":
				payload = solveAltcha(t, forged)
			case "unsolved":
				// A genuine challenge with a number that does not produce its digest.
				challenge := fetchAltchaChallenge(t, h)
				raw, err := json.Marshal(map[string]any{
					"algorithm": challenge.Algorithm, "challenge": challenge.Challenge,
					"number": challenge.MaxNumber + 1, "salt": challenge.Salt,
					"signature": challenge.Signature,
				})
				if err != nil {
					t.Fatalf("marshalling: %v", err)
				}
				payload = base64.StdEncoding.EncodeToString(raw)
			}

			response := h.post(t, "/auth/register", "", registerWithProof("x@example.com", payload))
			if response.Code != http.StatusBadRequest {
				t.Fatalf("status %d, want 400", response.Code)
			}
			if got := errorField(t, response.Body.Bytes()); got != testCase.want {
				t.Errorf("error %q, want %q", got, testCase.want)
			}
		})
	}
}

// The opt-out deployment: no key, no challenge route, and registration is one request. This is
// what every other test in this file runs as, asserted once so that turning the gate on cannot
// silently become the default.
func TestWithoutAKeyTheChallengeIsWithdrawnAndRegisterAsksForNoProof(t *testing.T) {
	h := newAccountHarness(t, "altcha_off", harnessOptions{})

	if code := get(t, h.handler, "/auth/altcha/challenge").Code; code != http.StatusNotImplemented {
		t.Errorf("GET /auth/altcha/challenge: status %d, want 501", code)
	}
	if code := h.post(t, "/auth/register", "", registerWithProof("a@example.com", "")).Code; code != http.StatusOK {
		t.Errorf("register without a proof: status %d, want 200", code)
	}
}

// A proof sent to a relay that has since dropped its key is ignored rather than refused: the
// client did nothing wrong and telling it "invalid" would send it to fetch a challenge from a
// route that is no longer served.
func TestWithoutAKeyAnOfferedProofIsIgnored(t *testing.T) {
	h := newAccountHarness(t, "altcha_off_offered", harnessOptions{})
	if code := h.post(t, "/auth/register", "", registerWithProof("a@example.com", "whatever")).Code; code != http.StatusOK {
		t.Errorf("register with an unwanted proof: status %d, want 200", code)
	}
}

func TestTheChallengeIsNeverCached(t *testing.T) {
	h := newAccountHarness(t, "altcha_nostore", harnessOptions{altchaKey: testAltchaKey})
	response := get(t, h.handler, "/auth/altcha/challenge")
	// A cached challenge is one whose solution a second reader has already spent, and that
	// user's registration fails with a replay they cannot act on.
	if got := response.Header().Get("Cache-Control"); got != "no-store, private" {
		t.Errorf("Cache-Control %q, want \"no-store, private\"", got)
	}
}

func TestEachChallengeIsFresh(t *testing.T) {
	h := newAccountHarness(t, "altcha_fresh", harnessOptions{altchaKey: testAltchaKey})
	first, second := fetchAltchaChallenge(t, h), fetchAltchaChallenge(t, h)
	if first.Salt == second.Salt {
		t.Error("two challenges shared a salt; the single-use table would refuse the second solver")
	}
}

func errorField(t *testing.T, body []byte) string {
	t.Helper()
	var decoded struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("unmarshalling the error body %q: %v", body, err)
	}
	return decoded.Error
}

func sanitise(name string) string {
	out := make([]rune, 0, len(name))
	for _, r := range name {
		if r == ' ' {
			out = append(out, '_')
			continue
		}
		out = append(out, r)
	}
	return string(out)
}
